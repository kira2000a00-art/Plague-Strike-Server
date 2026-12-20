package agent

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testUUID(t *testing.T) string {
	t.Helper()
	id, err := newUUID()
	if err != nil { t.Fatal(err) }
	return id
}

func TestStateRoundTripAndCompletionBound(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	state := State{Sequence: 9, ProcessID: 2468, Generation: testUUID(t)}
	for i := 0; i < 510; i++ { state.mark(testUUID(t)) }
	if len(state.Completed) != 500 { t.Fatalf("journal size=%d", len(state.Completed)) }
	if err := saveState(path, state); err != nil { t.Fatal(err) }
	got, err := loadState(path)
	if err != nil { t.Fatal(err) }
	if got.Sequence != 9 || got.ProcessID != 2468 || got.Generation != state.Generation || len(got.Completed) != 500 {
		t.Fatalf("roundtrip mismatch: %#v", got)
	}
}

func TestSaveStateReplacesExistingFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	first := State{Sequence: 1, Generation: testUUID(t), Completed: []string{testUUID(t)}}
	if err := saveState(path, first); err != nil {
		t.Fatal(err)
	}
	second := State{Sequence: 2, Generation: testUUID(t), Completed: []string{testUUID(t)}}
	if err := saveState(path, second); err != nil {
		t.Fatalf("replace existing state: %v", err)
	}
	got, err := loadState(path)
	if err != nil {
		t.Fatal(err)
	}
	if got.Sequence != second.Sequence || got.Generation != second.Generation ||
		len(got.Completed) != 1 || got.Completed[0] != second.Completed[0] {
		t.Fatalf("replacement did not persist new state: got %#v, want %#v", got, second)
	}
}

func TestLoadStateRejectsNullIdentityFields(t *testing.T) {
	id := testUUID(t)
	base := `"processId":1,"processCreationTime":1,"processGeneration":"` + id + `","completedCommands":[]`
	cases := map[string]string{
		"sequence": `{"sequence":null,` + base + `}`,
		"processId": `{"sequence":1,"processId":null,"processCreationTime":1,"processGeneration":"` + id + `","completedCommands":[]}`,
		"processCreationTime": `{"sequence":1,"processId":1,"processCreationTime":null,"processGeneration":"` + id + `","completedCommands":[]}`,
		"processGeneration": `{"sequence":1,"processId":1,"processCreationTime":1,"processGeneration":null,"completedCommands":[]}`,
		"case-insensitive sequence": `{"Sequence":null,"processId":1,"processCreationTime":1,"processGeneration":"` + id + `","completedCommands":[]}`,
	}
	for name, content := range cases {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "state.json")
			if err := os.WriteFile(path, []byte(content), 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := loadState(path); err == nil {
				t.Fatal("expected null state field rejection")
			}
		})
	}
	// An optional nil pointer is serialized by saveState as an omitted field;
	// accepting explicit null preserves the same meaning for older state files.
	nullPending := `{"sequence":1,"processId":1,"processCreationTime":1,"processGeneration":"` + id + `","completedCommands":[],"pendingCommand":null}`
	path := filepath.Join(t.TempDir(), "state.json")
	if err := os.WriteFile(path, []byte(nullPending), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadState(path); err != nil {
		t.Fatalf("explicit null optional pending command should be accepted: %v", err)
	}
}

func TestLoadStateRejectsOversizedFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state.json")
	if err := os.WriteFile(path, make([]byte, 128*1024+1), 0600); err != nil { t.Fatal(err) }
	if _, err := loadState(path); err == nil { t.Fatal("expected size rejection") }
}

func TestLoadStateRejectsUnknownFieldsAndTrailingJSON(t *testing.T) {
	for name, content := range map[string]string{
		"unknown field": `{"sequence":1,"unexpected":true}`,
		"trailing value": `{"sequence":1} {}`,
		"truncated": `{"sequence":`,
		"null document": `null`,
		"array document": `[]`,
	} {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "state.json")
			if err := os.WriteFile(path, []byte(content), 0600); err != nil { t.Fatal(err) }
			if _, err := loadState(path); err == nil { t.Fatal("expected invalid state rejection") }
		})
	}
}

func TestLoadStateRejectsInvalidPendingPhaseAndOperation(t *testing.T) {
	id := testUUID(t)
	serverID := testUUID(t)
	generation := testUUID(t)
	for name, phaseAndOperation := range map[string][2]string{
		"unknown phase": {"mystery", "server.start"},
		"unknown operation": {"accepted", "powershell"},
	} {
		t.Run(name, func(t *testing.T) {
			state := State{Pending: &Pending{
				Command: Command{CommandID:id, CommunityServerID:serverID, Operation:phaseAndOperation[1], ProtocolVersion:1},
				Generation:generation, Phase:phaseAndOperation[0],
			}}
			if err := validateState(state); err == nil { t.Fatal("expected validation failure") }
		})
	}
}

func TestLoadStateRejectsInvalidOrDuplicateJournalIDs(t *testing.T) {
	id := testUUID(t)
	for name, ids := range map[string][]string{
		"invalid": {"not-a-uuid"},
		"duplicate": {id, strings.ToUpper(id)},
	} {
		t.Run(name, func(t *testing.T) {
			if err := validateState(State{Completed:ids}); err == nil { t.Fatal("expected validation failure") }
		})
	}
}

func TestLoadStateRejectsSymlink(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target.json")
	path := filepath.Join(dir, "state.json")
	if err := os.WriteFile(target, []byte(`{}`), 0600); err != nil { t.Fatal(err) }
	if err := os.Symlink(target, path); err != nil { t.Skipf("symlink unavailable: %v", err) }
	if _, err := loadState(path); err == nil { t.Fatal("expected symlink rejection") }
}

func TestStorePendingRejectsCompletedCommand(t *testing.T) {
	id := testUUID(t)
	agent := Agent{cfg: Config{StatePath: filepath.Join(t.TempDir(), "state.json")}, state: State{Completed: []string{id}}}
	err := agent.storePending(Command{CommandID:id}, testUUID(t))
	if err == nil { t.Fatal("expected completed command replay to be rejected") }
	if agent.state.Pending != nil { t.Fatal("rejected replay changed pending state") }
}

func TestStorePendingFailsClosedWhenPersistenceFails(t *testing.T) {
	dir := t.TempDir()
	blocker := filepath.Join(dir, "not-a-directory")
	if err := os.WriteFile(blocker, []byte("x"), 0600); err != nil { t.Fatal(err) }
	agent := Agent{cfg: Config{StatePath: filepath.Join(blocker, "state.json")}}
	command := Command{CommandID:testUUID(t), CommunityServerID:testUUID(t), Operation:"server.restart", ProtocolVersion:1}
	if err := agent.storePending(command, testUUID(t)); err == nil { t.Fatal("expected persistence failure") }
	if agent.state.Pending == nil || agent.state.Pending.Phase != "rejected" || agent.state.Pending.Reason != "state_persistence_failed" { t.Fatal("persistence failure did not leave a rejection-only transition in memory") }
}

func TestStateCanJournalUnsupportedCommandBeforeRejectingIt(t *testing.T) {
	command := Command{
		CommandID: testUUID(t), CommunityServerID: testUUID(t),
		Operation: "server.execute-arbitrary", ProtocolVersion: 1,
		Parameters: map[string]any{"input":"must-not-execute"},
	}
	for _, phase := range []string{"received", "rejected"} {
		if err := validateState(State{Pending:&Pending{Command:command, Generation:testUUID(t), Phase:phase}}); err != nil {
			t.Fatalf("phase %q must remain durably journalable for rejection: %v", phase, err)
		}
	}
	if err := validateState(State{Pending:&Pending{Command:command, Generation:testUUID(t), Phase:"executing"}}); err == nil {
		t.Fatal("unsupported command reached an executable phase")
	}
}


func TestHeartbeatUsesBackendProcessStateField(t *testing.T) {
 heartbeat := Heartbeat{ProtocolVersion: 1, AgentVersion: Version, ProcessGeneration: "123e4567-e89b-42d3-a456-426614174002", Sequence: 1, ServerProcessState: "running"}
 data, err := json.Marshal(heartbeat)
 if err != nil { t.Fatal(err) }
 var payload map[string]any
 if err := json.Unmarshal(data, &payload); err != nil { t.Fatal(err) }
 if payload["serverProcessState"] != "running" { t.Fatalf("processState field missing or wrong: %s", data) }
 if _, exists := payload["processState"]; exists { t.Fatalf("internal processState field must not be sent: %s", data) }
}
