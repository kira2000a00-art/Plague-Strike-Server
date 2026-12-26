package agent

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

const maxEnrollmentResponseBytes = 64 << 10

var (
	pairingCodeRE  = regexp.MustCompile("^pszp_[A-Za-z0-9_-]{43}$")
	credentialIDRE = regexp.MustCompile("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$")
)

type enrollmentRequest struct {
	ProtocolVersion string `json:"protocolVersion"`
	PairingCode     string `json:"pairingCode"`
}

type enrollmentResponse struct {
	CommunityServerID string `json:"communityServerId"`
	CredentialID      string `json:"credentialId"`
	AgentCredential   string `json:"agentCredential"`
	ProtocolVersion   int    `json:"protocolVersion"`
}

// Enroll redeems a short-lived owner pairing code and writes the returned
// long-lived Agent credential into a new mode-0600 config file. It never
// overwrites an existing destination and never returns the credential.
func Enroll(ctx context.Context, apiBaseURL, pairingCode, outputPath string) (string, error) {
	return enrollWithClient(ctx, apiBaseURL, pairingCode, outputPath, nil)
}

func enrollWithClient(ctx context.Context, apiBaseURL, pairingCode, outputPath string, client *http.Client) (string, error) {
	if !pairingCodeRE.MatchString(pairingCode) {
		return "", errors.New("pairing code is invalid")
	}
	parsed, err := url.Parse(strings.TrimSpace(apiBaseURL))
	if err != nil || parsed == nil || parsed.Scheme != "https" || parsed.Host == "" ||
		parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" ||
		(parsed.Path != "" && parsed.Path != "/") {
		return "", errors.New("Backend URL must be an HTTPS origin")
	}
	if !filepath.IsAbs(outputPath) || filepath.Base(outputPath) == "." || filepath.Base(outputPath) == string(filepath.Separator) {
		return "", errors.New("output config path must be absolute")
	}
	prepared, err := prepareConfigFile(outputPath)
	if err != nil {
		return "", err
	}
	defer prepared.cleanup()
	if client == nil {
		client = &http.Client{
			Timeout: 15 * time.Second,
			Transport: &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12}},
			CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		}
	}

	body, err := json.Marshal(enrollmentRequest{ProtocolVersion: "1", PairingCode: pairingCode})
	if err != nil {
		return "", errors.New("could not encode enrollment request")
	}
	target := strings.TrimRight(parsed.String(), "/") + "/v1/community-agent/enroll"
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return "", errors.New("could not create enrollment request")
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Accept", "application/json")

	response, err := client.Do(request)
	if err != nil {
		return "", errors.New("Backend enrollment request failed")
	}
	defer response.Body.Close()
	responseBody, err := io.ReadAll(io.LimitReader(response.Body, maxEnrollmentResponseBytes+1))
	if err != nil || len(responseBody) > maxEnrollmentResponseBytes {
		return "", errors.New("Backend enrollment response is invalid or too large")
	}
	if response.StatusCode == http.StatusUnauthorized {
		return "", errors.New("pairing code is invalid, expired, or already used")
	}
	if response.StatusCode != http.StatusCreated {
		return "", fmt.Errorf("Backend enrollment returned HTTP %d", response.StatusCode)
	}

	var enrolled enrollmentResponse
	decoder := json.NewDecoder(bytes.NewReader(responseBody))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&enrolled); err != nil {
		return "", errors.New("Backend enrollment response has an invalid shape")
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return "", errors.New("Backend enrollment response must contain one JSON object")
	}
	if enrolled.ProtocolVersion != 1 ||
		!credentialIDRE.MatchString(enrolled.CommunityServerID) ||
		!credentialIDRE.MatchString(enrolled.CredentialID) ||
		!tokenRE.MatchString(enrolled.AgentCredential) {
		return "", errors.New("Backend enrollment response failed validation")
	}

	config := Config{
		APIBaseURL:        strings.TrimRight(parsed.String(), "/"),
		AgentCredential:   enrolled.AgentCredential,
		CommunityServerID: enrolled.CommunityServerID,
		SystemdUnit:       "psz-dedicated-server.service",
		SystemctlPath:     "/usr/bin/systemctl",
		SudoPath:          "/usr/bin/sudo",
		StatePath:         "/var/lib/psz-community-agent/state.json",
		HeartbeatSeconds:  15,
		PollSeconds:       3,
	}
	if err := config.Validate(); err != nil {
		return "", errors.New("generated Agent configuration failed validation")
	}
	if err := prepared.install(config); err != nil {
		return "", err
	}
	return enrolled.CommunityServerID, nil
}

type preparedConfigFile struct {
	directory string
	temporaryPath string
	temporary *os.File
	outputPath string
}

func prepareConfigFile(path string) (*preparedConfigFile, error) {
	directory := filepath.Clean(filepath.Dir(path))
	if err := os.MkdirAll(directory, 0700); err != nil {
		return nil, fmt.Errorf("create config directory: %w", err)
	}
	resolvedDirectory, err := filepath.EvalSymlinks(directory)
	if err != nil || resolvedDirectory != directory {
		return nil, errors.New("config directory path must not contain symlinks")
	}
	info, err := os.Lstat(directory)
	if err != nil {
		return nil, fmt.Errorf("inspect config directory: %w", err)
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 || !ok ||
		int(stat.Uid) != os.Geteuid() || info.Mode().Perm()&0022 != 0 {
		return nil, errors.New("config directory must be a real directory owned by the current user and not group/world writable")
	}
	if _, err := os.Lstat(path); err == nil {
		return nil, errors.New("output config already exists; refusing to overwrite it")
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, fmt.Errorf("inspect output config path: %w", err)
	}

	temporary, err := os.CreateTemp(directory, ".psz-agent-config-*.tmp")
	if err != nil {
		return nil, fmt.Errorf("create temporary config: %w", err)
	}
	if err := temporary.Chmod(0600); err != nil {
		_ = temporary.Close()
		_ = os.Remove(temporary.Name())
		return nil, fmt.Errorf("protect temporary config: %w", err)
	}
	return &preparedConfigFile{
		directory: directory,
		temporaryPath: temporary.Name(),
		temporary: temporary,
		outputPath: path,
	}, nil
}

func (p *preparedConfigFile) cleanup() {
	if p == nil {
		return
	}
	if p.temporary != nil {
		_ = p.temporary.Close()
	}
	if p.temporaryPath != "" {
		_ = os.Remove(p.temporaryPath)
	}
}

func (p *preparedConfigFile) install(config Config) error {
	encoded, err := json.MarshalIndent(config, "", "  ")
	if err != nil {
		return errors.New("could not encode Agent configuration")
	}
	if _, err := p.temporary.Write(append(encoded, '\\n')); err != nil {
		return fmt.Errorf("write temporary config: %w", err)
	}
	if err := p.temporary.Sync(); err != nil {
		return fmt.Errorf("sync temporary config: %w", err)
	}
	if err := p.temporary.Close(); err != nil {
		return fmt.Errorf("close temporary config: %w", err)
	}
	p.temporary = nil
	// A hard link provides atomic create-if-absent semantics. Rename would
	// replace an existing config or symlink, which is forbidden here.
	if err := os.Link(p.temporaryPath, p.outputPath); err != nil {
		if errors.Is(err, os.ErrExist) {
			return errors.New("output config already exists; refusing to overwrite it")
		}
		return fmt.Errorf("install protected config: %w", err)
	}
	if err := os.Remove(p.temporaryPath); err != nil {
		return fmt.Errorf("remove temporary config link: %w", err)
	}
	p.temporaryPath = ""
	dir, err := os.Open(p.directory)
	if err != nil {
		return fmt.Errorf("open config directory for sync: %w", err)
	}
	if err := dir.Sync(); err != nil {
		_ = dir.Close()
		return fmt.Errorf("sync config directory: %w", err)
	}
	if err := dir.Close(); err != nil {
		return fmt.Errorf("close config directory: %w", err)
	}
	return nil
}
