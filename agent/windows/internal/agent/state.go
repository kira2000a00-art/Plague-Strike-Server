package agent

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

type Pending struct {
	Command    Command `json:"command"`
	Generation string  `json:"generation"`
	Phase      string  `json:"phase"`
	Reason     string  `json:"reason,omitempty"`
	ErrorCode  string  `json:"errorCode,omitempty"`
}

type State struct {
	Sequence   uint64    `json:"sequence"`
	ProcessID  uint32    `json:"processId"`
	ProcessCreationTime uint64 `json:"processCreationTime"`
	Generation string    `json:"processGeneration"`
	Completed  []string  `json:"completedCommands"`
	Pending    *Pending  `json:"pendingCommand,omitempty"`
}

func newUUID() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	b[6] = (b[6] & 15) | 64
	b[8] = (b[8] & 63) | 128
	h := hex.EncodeToString(b)
	return h[:8] + "-" + h[8:12] + "-" + h[12:16] + "-" + h[16:20] + "-" + h[20:], nil
}

func validateState(s State) error {
	if s.Generation != "" && !uuidRE.MatchString(s.Generation) {
		return errors.New("invalid persisted process generation")
	}
	if len(s.Completed) > 500 {
		return errors.New("completed command journal exceeds limit")
	}
	seen := make(map[string]struct{}, len(s.Completed))
	for _, id := range s.Completed {
		if !uuidRE.MatchString(id) {
			return errors.New("invalid completed command ID")
		}
		key := strings.ToLower(id)
		if _, exists := seen[key]; exists {
			return errors.New("duplicate completed command ID")
		}
		seen[key] = struct{}{}
	}
	if s.Pending == nil {
		return nil
	}
	p := s.Pending
	if !uuidRE.MatchString(p.Command.CommandID) || !uuidRE.MatchString(p.Generation) {
		return errors.New("invalid persisted pending command identity")
	}
	switch p.Phase {
	case "received", "accepted", "running", "executing", "executed", "failed", "rejected":
	default:
		return errors.New("invalid persisted command phase")
	}
	// A newly received command is deliberately journaled before validation.
	// Rejected commands may contain the unsupported input that caused rejection.
	// Only phases that can execute must satisfy the full command contract.
	if p.Phase != "received" && p.Phase != "rejected" {
		if !uuidRE.MatchString(p.Command.CommunityServerID) || p.Command.ProtocolVersion != 1 {
			return errors.New("invalid executable command identity")
		}
		switch p.Command.Operation {
		case "server.start", "server.stop", "server.restart", "server.status.refresh":
		default:
			return errors.New("unsupported persisted command operation")
		}
		if len(p.Command.Parameters) != 0 {
			return errors.New("persisted command contains unsupported parameters")
		}
	}
	if _, exists := seen[strings.ToLower(p.Command.CommandID)]; exists {
		return errors.New("pending command already exists in completion journal")
	}
	if len(p.Reason) > 128 || len(p.ErrorCode) > 128 {
		return errors.New("persisted command metadata exceeds limit")
	}
	return nil
}

func stateFileInfo(path string) error {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("state path must be a regular non-symlink file")
	}
	return nil
}

func loadState(path string) (State, error) {
	var state State
	if err := stateFileInfo(path); err != nil {
		return state, err
	}
	file, err := os.Open(path)
	if errors.Is(err, os.ErrNotExist) {
		return state, nil
	}
	if err != nil {
		return state, err
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 128*1024+1))
	if err != nil {
		return state, err
	}
	if len(data) > 128*1024 {
		return state, errors.New("state file too large")
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return state, errors.New("state file must contain exactly one JSON object")
	}
	// encoding/json treats null as a no-op for non-pointer scalar fields.
	// These fields are always emitted by saveState; accepting null would silently
	// reset sequence or process identity and could create a false process generation.
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &fields); err != nil {
		return state, fmt.Errorf("decode state fields: %w", err)
	}
	for key, value := range fields {
		// encoding/json matches struct field names case-insensitively, so apply
		// the same rule here rather than allowing alternate key casing to bypass
		// the null check. A null pendingCommand is equivalent to an omitted
		// optional pointer field and remains compatible with legacy state files.
		for _, name := range []string{"sequence", "processId", "processCreationTime", "processGeneration"} {
			if strings.EqualFold(key, name) && bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
				return state, fmt.Errorf("state field %q must not be null", name)
			}
		}
	}
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&state); err != nil {
		return State{}, fmt.Errorf("decode state file: %w", err)
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return State{}, errors.New("state file must contain exactly one JSON object")
	}
	if err := validateState(state); err != nil {
		return State{}, fmt.Errorf("validate state file: %w", err)
	}
	return state, nil
}

func saveState(path string, state State) error {
	if err := validateState(state); err != nil {
		return fmt.Errorf("refusing to persist invalid state: %w", err)
	}
	if err := stateFileInfo(path); err != nil {
		return err
	}
	data, err := json.Marshal(state)
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	file, err := os.CreateTemp(dir, ".state-*.tmp")
	if err != nil {
		return err
	}
	tmp := file.Name()
	defer os.Remove(tmp)
	if _, err := file.Write(data); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return err
	}
	if err := file.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		return fmt.Errorf("replace state file: %w", err)
	}
	return nil
}

func (s State) done(id string) bool {
	for _, value := range s.Completed {
		if strings.EqualFold(value, id) {
			return true
		}
	}
	return false
}

func (s *State) mark(id string) {
	if s.done(id) {
		return
	}
	s.Completed = append(s.Completed, id)
	if len(s.Completed) > 500 {
		s.Completed = s.Completed[len(s.Completed)-500:]
	}
}
