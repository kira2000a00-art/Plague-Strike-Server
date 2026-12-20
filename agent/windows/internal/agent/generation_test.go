package agent

import (
	"testing"

	"github.com/kira2000a00-art/Plague-Strike-Server/agent/windows/internal/scm"
)

func TestRefreshProcessGenerationResetsPIDAfterStop(t *testing.T) {
	state := State{ProcessID: 4242, Generation: "generation-before-stop"}

	if err := refreshProcessGeneration(&state, scm.Snapshot{State: "stopped"}); err != nil {
		t.Fatal(err)
	}
	if state.ProcessID != 0 {
		t.Fatalf("stopped service PID = %d, want 0", state.ProcessID)
	}

	if err := refreshProcessGeneration(&state, scm.Snapshot{State: "running", ProcessID: 4242}); err != nil {
		t.Fatal(err)
	}
	if state.ProcessID != 4242 {
		t.Fatalf("running service PID = %d, want 4242", state.ProcessID)
	}
	if state.Generation == "generation-before-stop" {
		t.Fatal("process generation was not rotated after stop/start with a reused PID")
	}
}

func TestRefreshProcessGenerationKeepsIdentityForSameRunningProcess(t *testing.T) {
	state := State{ProcessID: 4242, Generation: "stable-generation"}
	if err := refreshProcessGeneration(&state, scm.Snapshot{State: "running", ProcessID: 4242}); err != nil {
		t.Fatal(err)
	}
	if state.ProcessID != 4242 || state.Generation != "stable-generation" {
		t.Fatalf("same process identity changed: %#v", state)
	}
}

func TestBackendProcessStateMapsPausedToUnknown(t *testing.T) {
	if got := backendProcessState("paused"); got != "unknown" {
		t.Fatalf("paused backend state = %q, want unknown", got)
	}
}

func TestBackendProcessStatePreservesSupportedStates(t *testing.T) {
	for _, state := range []string{"stopped", "starting", "running", "stopping", "failed", "unknown"} {
		if got := backendProcessState(state); got != state {
			t.Errorf("backendProcessState(%q) = %q", state, got)
		}
	}
}
