package agent

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/kira2000a00-art/Plague-Strike-Server/agent/windows/internal/scm"
)

type recoveryController struct {
	inspectCalls int
	startCalls int
	stopCalls  int
	startErr   error
	stopErr    error
}

func (c *recoveryController) Inspect(context.Context) (scm.Snapshot, error) {
	c.inspectCalls++
	return scm.Snapshot{State: "running", ProcessID: 42, ProcessCreationTime: 200}, nil
}
func (c *recoveryController) Start(context.Context) error {
	c.startCalls++
	return c.startErr
}
func (c *recoveryController) Stop(context.Context) error {
	c.stopCalls++
	return c.stopErr
}
func (c *recoveryController) WaitForState(context.Context, string, time.Duration) error {
	return nil
}

func TestInterruptedExecutionIsReportedWithoutReplayAfterRestart(t *testing.T) {
	const serverID = "123e4567-e89b-42d3-a456-426614174000"
	const commandID = "123e4567-e89b-42d3-a456-426614174001"
	const oldGeneration = "123e4567-e89b-42d3-a456-426614174002"

	var resultPayload map[string]any
	var heartbeatPayload map[string]any
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			t.Errorf("method = %s, want POST", r.Method)
		}
		defer r.Body.Close()
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode request: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/result"):
			resultPayload = payload
			if payload["state"] == "executing" {
				_ = json.NewEncoder(w).Encode(map[string]string{"status": "accepted"})
				return
			}
		case r.URL.Path == "/v1/community-agent/heartbeat":
			heartbeatPayload = payload
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{\"accepted\":true,\"serverTime\":\"" + time.Now().UTC().Format(time.RFC3339Nano) + "\",\"nextHeartbeatSeconds\":15}"))
			return
		default:
			t.Errorf("unexpected API path %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer api.Close()

	controller := &recoveryController{}
	statePath := filepath.Join(t.TempDir(), "state", "state.json")
	interruptedState := State{
		Generation: oldGeneration,
		ProcessID:  41,
		ProcessCreationTime: 100,
		Pending: &Pending{
			Command: Command{
				CommandID: commandID,
				CommunityServerID: serverID,
				Operation: "server.restart",
				ProtocolVersion: 1,
			},
			Generation: oldGeneration,
			Phase: "executing",
		},
	}
	if err := saveState(statePath, interruptedState); err != nil {
		t.Fatalf("persist executing phase before simulated Agent crash: %v", err)
	}
	recoveredState, err := loadState(statePath)
	if err != nil {
		t.Fatalf("load executing phase after simulated Agent restart: %v", err)
	}
	if recoveredState.Pending == nil || recoveredState.Pending.Phase != "executing" {
		t.Fatalf("recovered phase = %#v, want executing", recoveredState.Pending)
	}
	a := &Agent{
		cfg: Config{
			APIBaseURL:        api.URL,
			AgentCredential:  "test-token",
			CommunityServerID: serverID,
			StatePath:         statePath,
		},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: controller,
		clock: serverClock{serverTime: time.Now(), receivedAt: time.Now()},
		state: recoveredState,
	}

	if err := a.process(context.Background()); err != nil {
		t.Fatalf("recover interrupted command: %v", err)
	}
	if controller.startCalls != 0 || controller.stopCalls != 0 {
		t.Fatalf("interrupted operation was replayed: start=%d stop=%d", controller.startCalls, controller.stopCalls)
	}
	if a.state.Pending != nil || !a.state.done(commandID) {
		t.Fatal("recovered command was not finalized in local journal")
	}
	if resultPayload["state"] != "execution_indeterminate" || resultPayload["resultCode"] != "execution_indeterminate" {
		t.Fatalf("unexpected recovery result: %#v", resultPayload)
	}
	if resultPayload["processGeneration"] != oldGeneration {
		t.Fatalf("result generation = %v, want original generation %s", resultPayload["processGeneration"], oldGeneration)
	}
	if heartbeatPayload["processGeneration"] == nil || heartbeatPayload["processGeneration"] == oldGeneration {
		t.Fatalf("heartbeat did not publish a new process generation: %#v", heartbeatPayload)
	}
}


func TestIndeterminateServiceTransitionMapsToExecutionIndeterminate(t *testing.T) {
	const serverID = "123e4567-e89b-42d3-a456-426614174010"
	const commandID = "123e4567-e89b-42d3-a456-426614174011"
	const generation = "123e4567-e89b-42d3-a456-426614174012"

	var resultPayload map[string]any
	var heartbeatPayload map[string]any
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer r.Body.Close()
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode request: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/result"):
			resultPayload = payload
			if payload["state"] == "executing" {
				_ = json.NewEncoder(w).Encode(map[string]string{"status": "accepted"})
				return
			}
		case r.URL.Path == "/v1/community-agent/heartbeat":
			heartbeatPayload = payload
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{\"accepted\":true,\"serverTime\":\"" + time.Now().UTC().Format(time.RFC3339Nano) + "\",\"nextHeartbeatSeconds\":15}"))
			return
		default:
			t.Errorf("unexpected API path %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer api.Close()

	controller := &recoveryController{startErr: scm.ErrExecutionIndeterminate}
	a := &Agent{
		cfg: Config{
			APIBaseURL: api.URL,
			AgentCredential: "test-token",
			CommunityServerID: serverID,
			StatePath: filepath.Join(t.TempDir(), "state", "state.json"),
		},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: controller,
		clock: serverClock{serverTime: time.Now(), receivedAt: time.Now()},
		state: State{
			Generation: generation,
			ProcessID: 41,
			ProcessCreationTime: 100,
			Pending: &Pending{
				Command: Command{
					CommandID: commandID,
					CommunityServerID: serverID,
					Operation: "server.start",
					ExpiresAt: time.Now().Add(time.Minute),
					ProtocolVersion: 1,
				},
				Generation: generation,
				Phase: "running",
			},
		},
	}

	if err := a.process(context.Background()); err != nil {
		t.Fatalf("process indeterminate transition: %v", err)
	}
	if controller.startCalls != 1 || controller.stopCalls != 0 {
		t.Fatalf("unexpected lifecycle calls: start=%d stop=%d", controller.startCalls, controller.stopCalls)
	}
	if resultPayload["state"] != "execution_indeterminate" || resultPayload["resultCode"] != "execution_indeterminate" {
		t.Fatalf("ambiguous transition was not reported as execution_indeterminate: %#v", resultPayload)
	}
	if a.state.Pending != nil || !a.state.done(commandID) {
		t.Fatal("indeterminate command was not finalized in local journal")
	}
	if heartbeatPayload["processGeneration"] == nil {
		t.Fatalf("heartbeat missing after terminal result: %#v", heartbeatPayload)
	}
}

func TestExpiredRunningCommandIsNotExecutedAfterRestart(t *testing.T) {
	const serverID = "123e4567-e89b-42d3-a456-426614174020"
	const commandID = "123e4567-e89b-42d3-a456-426614174021"
	const generation = "123e4567-e89b-42d3-a456-426614174022"

	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/result") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.URL.Path == "/v1/community-agent/heartbeat" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{\"accepted\":true,\"serverTime\":\"" + time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano) + "\",\"nextHeartbeatSeconds\":15}"))
			return
		}
		t.Errorf("unexpected API path %s", r.URL.Path)
		w.WriteHeader(http.StatusNotFound)
	}))
	defer api.Close()

	controller := &recoveryController{}
	a := &Agent{
		cfg: Config{
			APIBaseURL: api.URL, AgentCredential: "test-token",
			CommunityServerID: serverID,
			StatePath: filepath.Join(t.TempDir(), "state", "state.json"),
		},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: controller,
		clock: serverClock{serverTime: time.Now().Add(time.Minute), receivedAt: time.Now()},
		state: State{
			Generation: generation,
			ProcessID: 41,
			ProcessCreationTime: 100,
			Pending: &Pending{
				Command: Command{
					CommandID: commandID, CommunityServerID: serverID,
					Operation: "server.restart", ProtocolVersion: 1,
					ExpiresAt: time.Now().Add(-time.Minute),
				},
				Generation: generation,
				Phase: "running",
			},
		},
	}

	if err := a.process(context.Background()); err != nil {
		t.Fatalf("expired command with no side effect should be finalized after Backend 404: %v", err)
	}
	if controller.startCalls != 0 || controller.stopCalls != 0 {
		t.Fatalf("expired command was executed: start=%d stop=%d", controller.startCalls, controller.stopCalls)
	}
	if a.state.Pending != nil || !a.state.done(commandID) {
		t.Fatal("expired command without a side effect was not finalized locally")
	}
}



func TestResultConflictRetainsExecutedCommandWithoutReplay(t *testing.T) {
	const commandID = "123e4567-e89b-42d3-a456-426614174030"
	const serverID = "123e4567-e89b-42d3-a456-426614174031"
	const generation = "123e4567-e89b-42d3-a456-426614174032"

	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/result") {
			w.WriteHeader(http.StatusConflict)
			return
		}
		t.Errorf("unexpected API path %s", r.URL.Path)
		w.WriteHeader(http.StatusNotFound)
	}))
	defer api.Close()

	controller := &recoveryController{}
	a := &Agent{
		cfg: Config{
			APIBaseURL: api.URL,
			AgentCredential: "test-token",
			CommunityServerID: serverID,
			StatePath: filepath.Join(t.TempDir(), "state", "state.json"),
		},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: controller,
		state: State{
			Generation: generation,
			Pending: &Pending{
				Command: Command{
					CommandID: commandID,
					CommunityServerID: serverID,
					Operation: "server.restart",
					ProtocolVersion: 1,
				},
				Generation: generation,
				Phase: "executed",
			},
		},
	}

	for attempt := 0; attempt < 2; attempt++ {
		err := a.process(context.Background())
		var statusErr *HTTPStatusError
		if !errors.As(err, &statusErr) || statusErr.Code != http.StatusConflict {
			t.Fatalf("attempt %d: expected result 409, got %v", attempt+1, err)
		}
		if a.state.Pending == nil || a.state.Pending.Phase != "executed" || a.state.done(commandID) {
			t.Fatalf("attempt %d: conflict must preserve executed command for reconciliation", attempt+1)
		}
		if controller.startCalls != 0 || controller.stopCalls != 0 {
			t.Fatalf("attempt %d replayed service operation: start=%d stop=%d", attempt+1, controller.startCalls, controller.stopCalls)
		}
	}
}


func TestExecutedCommandNotFoundRetainsJournalWithoutReplay(t *testing.T) {
	const commandID = "123e4567-e89b-42d3-a456-426614174040"
	const serverID = "123e4567-e89b-42d3-a456-426614174041"
	const generation = "123e4567-e89b-42d3-a456-426614174042"

	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/result") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		t.Errorf("unexpected API path %s", r.URL.Path)
		w.WriteHeader(http.StatusNotFound)
	}))
	defer api.Close()

	controller := &recoveryController{}
	a := &Agent{
		cfg: Config{
			APIBaseURL: api.URL,
			AgentCredential: "test-token",
			CommunityServerID: serverID,
			StatePath: filepath.Join(t.TempDir(), "state", "state.json"),
		},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: controller,
		state: State{
			Generation: generation,
			Pending: &Pending{
				Command: Command{
					CommandID: commandID,
					CommunityServerID: serverID,
					Operation: "server.restart",
					ProtocolVersion: 1,
				},
				Generation: generation,
				Phase: "executed",
			},
		},
	}

	for attempt := 0; attempt < 2; attempt++ {
		err := a.process(context.Background())
		var statusErr *HTTPStatusError
		if !errors.As(err, &statusErr) || statusErr.Code != http.StatusNotFound {
			t.Fatalf("attempt %d: expected result 404, got %v", attempt+1, err)
		}
		if a.state.Pending == nil || a.state.Pending.Phase != "executed" || a.state.done(commandID) {
			t.Fatalf("attempt %d: missing result must preserve executed command for reconciliation", attempt+1)
		}
		if controller.startCalls != 0 || controller.stopCalls != 0 {
			t.Fatalf("attempt %d replayed service operation: start=%d stop=%d", attempt+1, controller.startCalls, controller.stopCalls)
		}
	}
}


func TestHeartbeatPendingRefreshesClockWithoutChangingCommandGeneration(t *testing.T) {
	const serverID = "123e4567-e89b-42d3-a456-426614174050"
	const generation = "123e4567-e89b-42d3-a456-426614174051"
	var heartbeatPayload map[string]any
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/community-agent/heartbeat" {
			t.Errorf("unexpected API path %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if err := json.NewDecoder(r.Body).Decode(&heartbeatPayload); err != nil {
			t.Errorf("decode heartbeat: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("{\"accepted\":true,\"serverTime\":\"" + time.Now().UTC().Format(time.RFC3339Nano) + "\",\"nextHeartbeatSeconds\":15}"))
	}))
	defer api.Close()

	a := &Agent{
		cfg: Config{
			APIBaseURL: api.URL, AgentCredential: "test-token",
			CommunityServerID: serverID,
			StatePath: filepath.Join(t.TempDir(), "state", "state.json"),
		},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: &recoveryController{},
		state: State{
			Generation: generation, ProcessID: 42, ProcessCreationTime: 200, Sequence: 4,
			Pending: &Pending{
				Command: Command{CommandID: "123e4567-e89b-42d3-a456-426614174052", CommunityServerID: serverID, Operation: "server.restart", ProtocolVersion: 1},
				Generation: generation, Phase: "running",
			},
		},
	}

	if err := a.heartbeatPending(context.Background()); err != nil {
		t.Fatalf("refresh pending heartbeat: %v", err)
	}
	if heartbeatPayload["processGeneration"] != generation {
		t.Fatalf("heartbeat generation = %v, want pending generation %s", heartbeatPayload["processGeneration"], generation)
	}
	if heartbeatPayload["sequence"] != float64(5) {
		t.Fatalf("heartbeat sequence = %v, want 5", heartbeatPayload["sequence"])
	}
	if a.clock.serverTime.IsZero() || a.clock.receivedAt.IsZero() {
		t.Fatal("successful heartbeat did not refresh trusted Backend clock")
	}
}

func TestHeartbeatPendingReconcilesPreExecutionCommandAfterProcessGenerationChange(t *testing.T) {
	const serverID = "123e4567-e89b-42d3-a456-426614174060"
	const oldGeneration = "123e4567-e89b-42d3-a456-426614174061"
	const commandID = "123e4567-e89b-42d3-a456-426614174062"

	for _, phase := range []string{"received", "accepted", "running"} {
		t.Run(phase, func(t *testing.T) {
			var heartbeat map[string]any
			var result map[string]any
			heartbeatRequests := 0
			resultRequests := 0
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch {
				case strings.HasSuffix(r.URL.Path, "/result"):
					resultRequests++
					if err := json.NewDecoder(r.Body).Decode(&result); err != nil {
						t.Errorf("decode result: %v", err)
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					w.WriteHeader(http.StatusOK)
				case r.URL.Path == "/v1/community-agent/heartbeat":
					heartbeatRequests++
					if err := json.NewDecoder(r.Body).Decode(&heartbeat); err != nil {
						t.Errorf("decode heartbeat: %v", err)
					}
					_ = json.NewEncoder(w).Encode(map[string]any{
						"accepted": true, "serverTime": time.Now().UTC().Format(time.RFC3339Nano),
					})
				default:
					t.Errorf("unexpected API path %s", r.URL.Path)
					http.NotFound(w, r)
				}
			}))
			defer api.Close()

			a := &Agent{
				cfg: Config{
					APIBaseURL: api.URL, AgentCredential: "test-token",
					CommunityServerID: serverID,
					StatePath: filepath.Join(t.TempDir(), "state", "state.json"),
				},
				client: &Client{base: api.URL, token: "test-token", http: api.Client()},
				controller: &recoveryController{},
				state: State{
					Generation: oldGeneration, ProcessID: 41, ProcessCreationTime: 100,
					Pending: &Pending{
						Command: Command{
							CommandID: commandID, CommunityServerID: serverID,
							Operation: "server.restart", ProtocolVersion: 1,
							ExpiresAt: time.Now().Add(time.Minute), Parameters: map[string]any{},
						},
						Generation: oldGeneration, Phase: phase,
					},
				},
			}

			if err := a.heartbeatPending(context.Background()); err != nil {
				t.Fatalf("heartbeatPending: %v", err)
			}
			if heartbeatRequests != 1 {
				t.Fatalf("heartbeat requests = %d, want 1", heartbeatRequests)
			}
			wantResultRequests := 0
			if phase == "accepted" || phase == "running" {
				wantResultRequests = 1
				if result["state"] != "expired" || result["resultCode"] != "process_generation_changed" {
					t.Fatalf("running phase reconciliation result = %#v", result)
				}
				if result["processGeneration"] != oldGeneration {
					t.Fatalf("result generation = %v, want original generation %s", result["processGeneration"], oldGeneration)
				}
			}
			if resultRequests != wantResultRequests {
				t.Fatalf("result requests = %d, want %d for phase %s", resultRequests, wantResultRequests, phase)
			}
			if a.state.Pending != nil {
				t.Fatal("pre-execution pending command was not released after generation change")
			}
			if a.state.done(commandID) {
				t.Fatal("released command was incorrectly marked completed")
			}
			if a.state.Generation == oldGeneration {
				t.Fatal("current process generation was not refreshed")
			}
			if heartbeat["processGeneration"] != a.state.Generation {
				t.Fatalf("heartbeat generation = %v, want %s", heartbeat["processGeneration"], a.state.Generation)
			}
		})
	}
}

func TestStatusRefreshInspectsServiceWithoutLifecycleMutation(t *testing.T) {
	const serverID = "123e4567-e89b-42d3-a456-426614174070"
	const commandID = "123e4567-e89b-42d3-a456-426614174071"
	const generation = "123e4567-e89b-42d3-a456-426614174072"
	var resultPayload map[string]any
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/result"):
			if err := json.NewDecoder(r.Body).Decode(&resultPayload); err != nil {
				t.Errorf("decode result: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if resultPayload["state"] == "executing" {
				_ = json.NewEncoder(w).Encode(map[string]string{"status": "accepted"})
				return
			}
		case r.URL.Path == "/v1/community-agent/heartbeat":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{\"accepted\":true,\"serverTime\":\"" + time.Now().UTC().Format(time.RFC3339Nano) + "\",\"nextHeartbeatSeconds\":15}"))
			return
		default:
			t.Errorf("unexpected API path %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer api.Close()

	controller := &recoveryController{}
	a := &Agent{
		cfg: Config{
			APIBaseURL: api.URL, AgentCredential: "test-token",
			CommunityServerID: serverID,
			StatePath: filepath.Join(t.TempDir(), "state", "state.json"),
		},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: controller,
		clock: serverClock{serverTime: time.Now(), receivedAt: time.Now()},
		state: State{
			Generation: generation, ProcessID: 42, ProcessCreationTime: 200,
			Pending: &Pending{
				Command: Command{
					CommandID: commandID, CommunityServerID: serverID,
					Operation: "server.status.refresh", ProtocolVersion: 1,
					ExpiresAt: time.Now().Add(time.Minute),
				},
				Generation: generation, Phase: "running",
			},
		},
	}

	if err := a.process(context.Background()); err != nil {
		t.Fatalf("process status refresh: %v", err)
	}
	if controller.inspectCalls < 2 {
		t.Fatalf("Inspect called %d times, want command inspection and terminal generation verification", controller.inspectCalls)
	}
	if controller.startCalls != 0 || controller.stopCalls != 0 {
		t.Fatalf("status refresh changed service lifecycle: start=%d stop=%d", controller.startCalls, controller.stopCalls)
	}
	if resultPayload["state"] != "succeeded" {
		t.Fatalf("status refresh result = %#v, want succeeded", resultPayload)
	}
	if a.state.Pending != nil || !a.state.done(commandID) {
		t.Fatal("status refresh command was not finalized in local journal")
	}
}


type failFirstResultTransport struct {
	base http.RoundTripper
	failed bool
}

func (rt *failFirstResultTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	if strings.HasSuffix(req.URL.Path, "/result") && req.GetBody != nil && !rt.failed {
		body, err := req.GetBody()
		if err != nil { return nil, err }
		data, err := io.ReadAll(body)
		_ = body.Close()
		if err != nil { return nil, err }
		var payload map[string]any
		if err := json.Unmarshal(data, &payload); err != nil { return nil, err }
		if payload["state"] == "succeeded" || payload["state"] == "failed" || payload["state"] == "execution_indeterminate" {
			rt.failed = true
			return nil, errors.New("simulated connection loss before terminal result response")
		}
	}
	return rt.base.RoundTrip(req)
}

func TestExecutedCommandSurvivesRestartAfterResultConnectionLossWithoutReplay(t *testing.T) {
	const serverID = "123e4567-e89b-42d3-a456-426614174080"
	const commandID = "123e4567-e89b-42d3-a456-426614174081"
	const generation = "123e4567-e89b-42d3-a456-426614174082"

	terminalResultDeliveries := 0
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/result"):
			var payload map[string]any
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
				t.Errorf("decode result: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			if state, _ := payload["state"].(string); state == "executing" {
				_ = json.NewEncoder(w).Encode(map[string]string{"status": "accepted"})
				return
			}
			if state, _ := payload["state"].(string); state == "succeeded" || state == "failed" || state == "execution_indeterminate" {
				terminalResultDeliveries++
			}
			w.WriteHeader(http.StatusOK)
		case r.URL.Path == "/v1/community-agent/heartbeat":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{\"accepted\":true,\"serverTime\":\"" + time.Now().UTC().Format(time.RFC3339Nano) + "\",\"nextHeartbeatSeconds\":15}"))
		default:
			t.Errorf("unexpected API path %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer api.Close()

	statePath := filepath.Join(t.TempDir(), "state", "state.json")
	controller := &recoveryController{}
	transport := &failFirstResultTransport{base: http.DefaultTransport}
	client := &Client{
		base: api.URL,
		token: "test-token",
		http: &http.Client{Transport: transport},
	}
	initial := State{
		Generation: generation,
		ProcessID: 41,
		ProcessCreationTime: 100,
		Pending: &Pending{
			Command: Command{
				CommandID: commandID,
				CommunityServerID: serverID,
				Operation: "server.restart",
				ProtocolVersion: 1,
				ExpiresAt: time.Now().Add(time.Minute),
			},
			Generation: generation,
			Phase: "running",
		},
	}
	if err := saveState(statePath, initial); err != nil {
		t.Fatalf("persist initial state: %v", err)
	}

	first := &Agent{
		cfg: Config{
			APIBaseURL: api.URL,
			AgentCredential: "test-token",
			CommunityServerID: serverID,
			StatePath: statePath,
		},
		client: client,
		controller: controller,
		clock: serverClock{serverTime: time.Now(), receivedAt: time.Now()},
		state: initial,
	}
	if err := first.process(context.Background()); err == nil {
		t.Fatal("expected simulated result transport failure")
	}
	if !transport.failed {
		t.Fatal("result transport failure was not injected")
	}
	if first.state.Pending == nil || first.state.Pending.Phase != "executed" {
		t.Fatalf("failed result delivery must retain executed phase, got %#v", first.state.Pending)
	}
	if controller.stopCalls != 1 || controller.startCalls != 1 {
		t.Fatalf("restart side effect calls = stop:%d start:%d, want one each", controller.stopCalls, controller.startCalls)
	}

	recoveredState, err := loadState(statePath)
	if err != nil {
		t.Fatalf("reload durable state after simulated restart: %v", err)
	}
	if recoveredState.Pending == nil || recoveredState.Pending.Phase != "executed" {
		t.Fatalf("reloaded phase = %#v, want executed", recoveredState.Pending)
	}
	second := &Agent{
		cfg: first.cfg,
		client: client,
		controller: controller,
		state: recoveredState,
	}
	if err := second.process(context.Background()); err != nil {
		t.Fatalf("retry result delivery after restart: %v", err)
	}
	if terminalResultDeliveries != 1 {
		t.Fatalf("Backend terminal result deliveries = %d, want exactly one successful delivery", terminalResultDeliveries)
	}
	if controller.stopCalls != 1 || controller.startCalls != 1 {
		t.Fatalf("service operation replayed after restart: stop=%d start=%d", controller.stopCalls, controller.startCalls)
	}
	if second.state.Pending != nil || !second.state.done(commandID) {
		t.Fatal("successfully acknowledged result was not finalized in durable journal")
	}
}


func TestRestartStopsAfterIndeterminateTransitionWithoutBlindContinuation(t *testing.T) {
	for _, tc := range []struct {
		name string
		stopErr error
		startErr error
		wantStops int
		wantStarts int
	}{
		{name: "stop outcome indeterminate", stopErr: scm.ErrExecutionIndeterminate, wantStops: 1, wantStarts: 0},
		{name: "start outcome indeterminate", startErr: scm.ErrExecutionIndeterminate, wantStops: 1, wantStarts: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const serverID = "123e4567-e89b-42d3-a456-426614174090"
			const commandID = "123e4567-e89b-42d3-a456-426614174091"
			const generation = "123e4567-e89b-42d3-a456-426614174092"
			var resultPayload map[string]any
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if strings.HasSuffix(r.URL.Path, "/result") {
					if err := json.NewDecoder(r.Body).Decode(&resultPayload); err != nil {
						t.Errorf("decode result: %v", err)
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					if resultPayload["state"] == "executing" {
						_ = json.NewEncoder(w).Encode(map[string]string{"status": "accepted"})
						return
					}
					w.WriteHeader(http.StatusOK)
					return
				}
				if r.URL.Path == "/v1/community-agent/heartbeat" {
					w.Header().Set("Content-Type", "application/json")
					_, _ = w.Write([]byte("{\"accepted\":true,\"serverTime\":\"" + time.Now().UTC().Format(time.RFC3339Nano) + "\",\"nextHeartbeatSeconds\":15}"))
					return
				}
				t.Errorf("unexpected API path %s", r.URL.Path)
				w.WriteHeader(http.StatusNotFound)
			}))
			defer api.Close()

			controller := &recoveryController{stopErr: tc.stopErr, startErr: tc.startErr}
			a := &Agent{
				cfg: Config{
					APIBaseURL: api.URL, AgentCredential: "test-token",
					CommunityServerID: serverID,
					StatePath: filepath.Join(t.TempDir(), "state", "state.json"),
				},
				client: &Client{base: api.URL, token: "test-token", http: api.Client()},
				controller: controller,
				clock: serverClock{serverTime: time.Now(), receivedAt: time.Now()},
				state: State{
					Generation: generation, ProcessID: 41, ProcessCreationTime: 100,
					Pending: &Pending{
						Command: Command{
							CommandID: commandID, CommunityServerID: serverID,
							Operation: "server.restart", ProtocolVersion: 1,
							ExpiresAt: time.Now().Add(time.Minute),
						},
						Generation: generation, Phase: "running",
					},
				},
			}
			if err := a.process(context.Background()); err != nil {
				t.Fatalf("process restart with indeterminate transition: %v", err)
			}
			if controller.stopCalls != tc.wantStops || controller.startCalls != tc.wantStarts {
				t.Fatalf("lifecycle calls stop=%d start=%d, want stop=%d start=%d",
					controller.stopCalls, controller.startCalls, tc.wantStops, tc.wantStarts)
			}
			if resultPayload["state"] != "execution_indeterminate" || resultPayload["resultCode"] != "execution_indeterminate" {
				t.Fatalf("restart result = %#v, want execution_indeterminate", resultPayload)
			}
			if a.state.Pending != nil || !a.state.done(commandID) {
				t.Fatal("indeterminate restart result was not finalized in local journal")
			}
		})
	}
}

func TestExpiredPreExecutionCommandIsClearedWithoutBackendMutation(t *testing.T) {
	const serverID = "123e4567-e89b-42d3-a456-426614174090"
	const generation = "123e4567-e89b-42d3-a456-426614174091"
	const commandID = "123e4567-e89b-42d3-a456-426614174092"

	for _, phase := range []string{"received", "accepted", "running"} {
		t.Run(phase, func(t *testing.T) {
			requests := 0
			resultRequests := 0
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests++
				if strings.HasSuffix(r.URL.Path, "/result") {
					resultRequests++
					w.WriteHeader(http.StatusOK)
					return
				}
				if r.URL.Path != "/v1/community-agent/heartbeat" {
					t.Errorf("unexpected expired-command request: %s", r.URL.Path)
					http.NotFound(w, r)
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"accepted": true, "serverTime": time.Now().UTC().Format(time.RFC3339Nano),
				})
			}))
			defer api.Close()

			controller := &recoveryController{}
			a := &Agent{
				cfg: Config{
					APIBaseURL: api.URL, AgentCredential: "test-token",
					CommunityServerID: serverID,
					StatePath: filepath.Join(t.TempDir(), "state", "state.json"),
				},
				client: &Client{base: api.URL, token: "test-token", http: api.Client()},
				controller: controller,
				state: State{
					Generation: generation, ProcessID: 42, ProcessCreationTime: 200,
					Pending: &Pending{
						Command: Command{
							CommandID: commandID, CommunityServerID: serverID,
							Operation: "server.restart", ProtocolVersion: 1,
							ExpiresAt: time.Now().Add(-time.Minute), Parameters: map[string]any{},
						},
						Generation: generation, Phase: phase,
					},
				},
				clock: serverClock{serverTime: time.Now(), receivedAt: time.Now()},
			}

			if err := a.process(context.Background()); err != nil {
				t.Fatalf("process expired command: %v", err)
			}
			if a.state.Pending != nil || !a.state.done(commandID) {
				t.Fatal("expired pre-execution command was not safely finalized locally")
			}
			if controller.startCalls != 0 || controller.stopCalls != 0 {
				t.Fatalf("expired command caused service mutation: starts=%d stops=%d", controller.startCalls, controller.stopCalls)
			}
			if requests != 1+resultRequests {
				t.Fatalf("Backend request accounting mismatch: total=%d result=%d", requests, resultRequests)
			}
			wantResults := 0
			if phase == "accepted" || phase == "running" { wantResults = 1 }
			if resultRequests != wantResults {
				t.Fatalf("expiry result requests = %d, want %d for phase %s", resultRequests, wantResults, phase)
			}
		})
	}
}



func TestAcceptedCommandExpiryAfterLostRunningAcknowledgementIsReported(t *testing.T) {
	const serverID = "123e4567-e89b-42d3-a456-426614174110"
	const commandID = "123e4567-e89b-42d3-a456-426614174111"
	const generation = "123e4567-e89b-42d3-a456-426614174112"
	var a *Agent
	var reported []string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/result") {
			var payload map[string]any
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
				t.Errorf("decode result: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			state, _ := payload["state"].(string)
			reported = append(reported, state)
			if state == "running" {
				// Simulate Backend expiry winning immediately after the Agent's
				// initial deadline check but before it receives the running ACK.
				a.clock = serverClock{serverTime: time.Now().Add(time.Minute), receivedAt: time.Now()}
				w.WriteHeader(http.StatusConflict)
				return
			}
			if state == "expired" {
				w.WriteHeader(http.StatusOK)
				return
			}
			t.Errorf("unexpected result state %q", state)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if r.URL.Path == "/v1/community-agent/heartbeat" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"accepted": true, "serverTime": time.Now().UTC().Format(time.RFC3339Nano),
			})
			return
		}
		t.Errorf("unexpected API path %s", r.URL.Path)
		w.WriteHeader(http.StatusNotFound)
	}))
	defer api.Close()

	controller := &recoveryController{}
	a = &Agent{
		cfg: Config{
			APIBaseURL: api.URL, AgentCredential: "test-token",
			CommunityServerID: serverID,
			StatePath: filepath.Join(t.TempDir(), "state", "state.json"),
		},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: controller,
		clock: serverClock{serverTime: time.Now(), receivedAt: time.Now()},
		state: State{
			Generation: generation, ProcessID: 42, ProcessCreationTime: 200,
			Pending: &Pending{
				Command: Command{
					CommandID: commandID, CommunityServerID: serverID,
					Operation: "server.restart", ProtocolVersion: 1,
					ExpiresAt: time.Now().Add(30 * time.Second),
				},
				Generation: generation, Phase: "accepted",
			},
		},
	}
	if err := a.process(context.Background()); err != nil {
		t.Fatalf("resolve expiry race: %v", err)
	}
	if len(reported) != 2 || reported[0] != "running" || reported[1] != "expired" {
		t.Fatalf("reported states = %#v, want [running expired]", reported)
	}
	if controller.startCalls != 0 || controller.stopCalls != 0 {
		t.Fatalf("expired pre-execution command mutated SCM: starts=%d stops=%d", controller.startCalls, controller.stopCalls)
	}
	if a.state.Pending != nil || !a.state.done(commandID) {
		t.Fatal("expired command was not finalized after explicit Backend expiry report")
	}
}

func TestLostRunningResponseRetriesIdempotentlyBeforeSCMMutation(t *testing.T) {
	const serverID = "123e4567-e89b-42d3-a456-426614174120"
	const commandID = "123e4567-e89b-42d3-a456-426614174121"
	const generation = "123e4567-e89b-42d3-a456-426614174122"
	runningReports := 0
	backendStatus := "accepted"
	var reported []string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/result") {
			var payload map[string]any
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
				t.Errorf("decode result: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			state, _ := payload["state"].(string)
			reported = append(reported, state)
			if state == "running" {
				runningReports++
				if backendStatus == "accepted" {
					// Commit the transition, then simulate losing its HTTP response.
					backendStatus = "running"
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				if backendStatus == "running" {
					// The retry is an idempotent duplicate of the committed transition.
					w.WriteHeader(http.StatusOK)
					return
				}
				t.Errorf("running retry observed Backend status %q", backendStatus)
				w.WriteHeader(http.StatusConflict)
				return
			}
			if state == "executing" && backendStatus == "running" {
				backendStatus = "executing"
				_ = json.NewEncoder(w).Encode(map[string]string{"status": "accepted"})
				return
			}
			if state == "succeeded" && backendStatus == "executing" {
				backendStatus = "succeeded"
				w.WriteHeader(http.StatusOK)
				return
			}
			if state == "executing" || state == "succeeded" {
				t.Errorf("unexpected transition %q from Backend status %q", state, backendStatus)
				w.WriteHeader(http.StatusConflict)
				return
			}
			t.Errorf("unexpected result state %q", state)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if r.URL.Path == "/v1/community-agent/heartbeat" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"accepted": true, "serverTime": time.Now().UTC().Format(time.RFC3339Nano),
			})
			return
		}
		t.Errorf("unexpected API path %s", r.URL.Path)
		w.WriteHeader(http.StatusNotFound)
	}))
	defer api.Close()

	controller := &recoveryController{}
	statePath := filepath.Join(t.TempDir(), "state", "state.json")
	initialState := State{
		Generation: generation, ProcessID: 42, ProcessCreationTime: 200,
		Pending: &Pending{
			Command: Command{
				CommandID: commandID, CommunityServerID: serverID,
				Operation: "server.start", ProtocolVersion: 1,
				ExpiresAt: time.Now().Add(time.Minute),
			},
			Generation: generation, Phase: "accepted",
		},
	}
	if err := saveState(statePath, initialState); err != nil {
		t.Fatalf("persist accepted command before simulated request: %v", err)
	}
	a := &Agent{
		cfg: Config{
			APIBaseURL: api.URL, AgentCredential: "test-token",
			CommunityServerID: serverID, StatePath: statePath,
		},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: controller,
		clock: serverClock{serverTime: time.Now(), receivedAt: time.Now()},
		state: initialState,
	}

	if err := a.process(context.Background()); err == nil {
		t.Fatal("first running report should simulate a lost Backend acknowledgement")
	}
	if a.state.Pending == nil || a.state.Pending.Phase != "accepted" {
		t.Fatalf("phase after lost running response = %#v, want accepted", a.state.Pending)
	}
	if controller.startCalls != 0 || controller.stopCalls != 0 {
		t.Fatalf("SCM mutated before running acknowledgement: starts=%d stops=%d", controller.startCalls, controller.stopCalls)
	}
	recoveredState, err := loadState(statePath)
	if err != nil {
		t.Fatalf("reload durable state after simulated Agent restart: %v", err)
	}
	if recoveredState.Pending == nil || recoveredState.Pending.Phase != "accepted" {
		t.Fatalf("persisted phase after lost running response = %#v, want accepted", recoveredState.Pending)
	}
	// Reconstruct the Agent from disk to model a process restart. The same
	// Backend has committed "running", but the first HTTP response was lost.
	a = &Agent{
		cfg: Config{
			APIBaseURL: api.URL, AgentCredential: "test-token",
			CommunityServerID: serverID, StatePath: statePath,
		},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: controller,
		clock: serverClock{serverTime: time.Now(), receivedAt: time.Now()},
		state: recoveredState,
	}

	if err := a.process(context.Background()); err != nil {
		t.Fatalf("retry after lost running response and Agent restart: %v", err)
	}
	if runningReports != 2 || len(reported) != 4 ||
		reported[0] != "running" || reported[1] != "running" ||
		reported[2] != "executing" || reported[3] != "succeeded" {
		t.Fatalf("reported states = %#v, running reports = %d", reported, runningReports)
	}
	if controller.startCalls != 1 || controller.stopCalls != 0 {
		t.Fatalf("SCM calls = start:%d stop:%d, want start:1 stop:0", controller.startCalls, controller.stopCalls)
	}
	if a.state.Pending != nil || !a.state.done(commandID) {
		t.Fatal("successfully completed command was not finalized locally")
	}
}

func TestExecutionBoundaryMustBeAcknowledgedBeforeSCMMutation(t *testing.T) {
	const serverID = "123e4567-e89b-42d3-a456-426614174100"
	const commandID = "123e4567-e89b-42d3-a456-426614174101"
	const generation = "123e4567-e89b-42d3-a456-426614174102"
	var reportedState string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/result") {
			var payload map[string]any
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
				t.Errorf("decode execution-boundary report: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			reportedState, _ = payload["state"].(string)
			w.WriteHeader(http.StatusConflict)
			return
		}
		t.Errorf("unexpected API path %s", r.URL.Path)
		w.WriteHeader(http.StatusNotFound)
	}))
	defer api.Close()

	controller := &recoveryController{}
	a := &Agent{
		cfg: Config{
			APIBaseURL: api.URL, AgentCredential: "test-token",
			CommunityServerID: serverID,
			StatePath: filepath.Join(t.TempDir(), "state", "state.json"),
		},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: controller,
		clock: serverClock{serverTime: time.Now(), receivedAt: time.Now()},
		state: State{
			Generation: generation,
			Pending: &Pending{
				Command: Command{
					CommandID: commandID, CommunityServerID: serverID,
					Operation: "server.restart", ProtocolVersion: 1,
					ExpiresAt: time.Now().Add(time.Minute),
				},
				Generation: generation, Phase: "running",
			},
		},
	}

	err := a.process(context.Background())
	var statusErr *HTTPStatusError
	if !errors.As(err, &statusErr) || statusErr.Code != http.StatusConflict {
		t.Fatalf("execution-boundary conflict = %v, want HTTP 409", err)
	}
	if reportedState != "executing" {
		t.Fatalf("reported state = %q, want executing", reportedState)
	}
	if controller.startCalls != 0 || controller.stopCalls != 0 {
		t.Fatalf("SCM was invoked without execution-boundary acknowledgement: starts=%d stops=%d",
			controller.startCalls, controller.stopCalls)
	}
	if a.state.Pending == nil || a.state.Pending.Phase != "executing" {
		t.Fatalf("durable execution boundary was not retained for conservative recovery: %#v", a.state.Pending)
	}
}


func TestAcceptedCommandReportsPreExecutionExpiryWhenProcessGenerationChanges(t *testing.T) {
	const serverID = "123e4567-e89b-42d3-a456-426614174040"
	const commandID = "123e4567-e89b-42d3-a456-426614174041"
	const oldGeneration = "123e4567-e89b-42d3-a456-426614174042"

	var resultPayload map[string]any
	var heartbeatPayload map[string]any
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer r.Body.Close()
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode request: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		switch {
		case strings.HasSuffix(r.URL.Path, "/result"):
			resultPayload = payload
			if payload["state"] == "executing" {
				_ = json.NewEncoder(w).Encode(map[string]string{"status": "accepted"})
				return
			}
			w.WriteHeader(http.StatusOK)
		case r.URL.Path == "/v1/community-agent/heartbeat":
			heartbeatPayload = payload
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{\"accepted\":true,\"serverTime\":\"" + time.Now().UTC().Format(time.RFC3339Nano) + "\",\"nextHeartbeatSeconds\":15}"))
		default:
			t.Errorf("unexpected API path %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer api.Close()

	controller := &recoveryController{}
	a := &Agent{
		cfg: Config{
			APIBaseURL: api.URL, AgentCredential: "test-token",
			CommunityServerID: serverID,
			StatePath: filepath.Join(t.TempDir(), "state", "state.json"),
		},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: controller,
		state: State{
			Generation: oldGeneration,
			ProcessID: 41,
			ProcessCreationTime: 100,
			Pending: &Pending{
				Command: Command{
					CommandID: commandID,
					CommunityServerID: serverID,
					Operation: "server.restart",
					ProtocolVersion: 1,
				},
				Generation: oldGeneration,
				Phase: "accepted",
			},
		},
	}

	if err := a.heartbeatPending(context.Background()); err != nil {
		t.Fatalf("reconcile accepted command after generation change: %v", err)
	}
	if resultPayload["state"] != "expired" || resultPayload["resultCode"] != "process_generation_changed" {
		t.Fatalf("expected explicit pre-execution expiry, got %#v", resultPayload)
	}
	if resultPayload["processGeneration"] != oldGeneration {
		t.Fatalf("expiry generation = %v, want original generation %s", resultPayload["processGeneration"], oldGeneration)
	}
	if controller.startCalls != 0 || controller.stopCalls != 0 {
		t.Fatalf("generation reconciliation executed a service operation: start=%d stop=%d", controller.startCalls, controller.stopCalls)
	}
	if a.state.Pending != nil {
		t.Fatal("pre-execution command was not cleared after Backend accepted expiry")
	}
	if heartbeatPayload["processGeneration"] == nil || heartbeatPayload["processGeneration"] == oldGeneration {
		t.Fatalf("heartbeat did not publish new process generation: %#v", heartbeatPayload)
	}
}


func TestHeartbeatResynchronizesRolledBackLocalSequenceWithoutChangingGeneration(t *testing.T) {
	const generation = "123e4567-e89b-42d3-a456-426614174150"
	var sequences []uint64
	requests := 0
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/community-agent/heartbeat" {
			t.Errorf("unexpected API path %s", r.URL.Path)
			http.NotFound(w, r)
			return
		}
		var payload Heartbeat
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode heartbeat: %v", err)
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		sequences = append(sequences, payload.Sequence)
		requests++
		w.Header().Set("Content-Type", "application/json")
		if requests == 1 {
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":"STALE_HEARTBEAT_SEQUENCE","lastAcceptedSequence":"77"}`))
			return
		}
		_, _ = w.Write([]byte(`{"accepted":true,"serverTime":"2030-01-02T03:04:05Z","nextHeartbeatSeconds":15}`))
	}))
	defer api.Close()

	statePath := filepath.Join(t.TempDir(), "state", "state.json")
	a := &Agent{
		cfg: Config{APIBaseURL: api.URL, AgentCredential: "test-token", StatePath: statePath},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: &recoveryController{},
		state: State{Generation: generation, ProcessID: 42, ProcessCreationTime: 200, Sequence: 2},
	}
	if err := a.heartbeat(context.Background()); err != nil {
		t.Fatalf("heartbeat recovery: %v", err)
	}
	if requests != 2 || len(sequences) != 2 || sequences[0] != 3 || sequences[1] != 78 {
		t.Fatalf("heartbeat sequences = %v, want [3 78]", sequences)
	}
	if a.state.Sequence != 78 || a.state.Generation != generation {
		t.Fatalf("recovered state = %#v; sequence must be 78 and generation unchanged", a.state)
	}
	persisted, err := loadState(statePath)
	if err != nil { t.Fatalf("load persisted state: %v", err) }
	if persisted.Sequence != 78 || persisted.Generation != generation {
		t.Fatalf("persisted state = %#v; resynchronized sequence was not durable", persisted)
	}
}


func TestHeartbeatPendingResynchronizesSequenceAndPreservesCommandJournal(t *testing.T) {
	const serverID = "123e4567-e89b-42d3-a456-426614174160"
	const generation = "123e4567-e89b-42d3-a456-426614174161"
	const commandID = "123e4567-e89b-42d3-a456-426614174162"
	const completedID = "123e4567-e89b-42d3-a456-426614174163"
	var sequences []uint64
	requests := 0
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/community-agent/heartbeat" {
			t.Errorf("unexpected API path %s", r.URL.Path)
			http.NotFound(w, r)
			return
		}
		var payload Heartbeat
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode heartbeat: %v", err)
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		sequences = append(sequences, payload.Sequence)
		requests++
		w.Header().Set("Content-Type", "application/json")
		if requests == 1 {
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte(`{"error":"STALE_HEARTBEAT_SEQUENCE","lastAcceptedSequence":"77"}`))
			return
		}
		_, _ = w.Write([]byte(`{"accepted":true,"serverTime":"2030-01-02T03:04:05Z","nextHeartbeatSeconds":15}`))
	}))
	defer api.Close()

	statePath := filepath.Join(t.TempDir(), "state", "state.json")
	pending := &Pending{
		Command: Command{CommandID: commandID, CommunityServerID: serverID, Operation: "server.restart", ProtocolVersion: 1},
		Generation: generation, Phase: "running",
	}
	a := &Agent{
		cfg: Config{APIBaseURL: api.URL, AgentCredential: "test-token", CommunityServerID: serverID, StatePath: statePath},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: &recoveryController{},
		state: State{Generation: generation, ProcessID: 42, ProcessCreationTime: 200, Sequence: 2, Completed: []string{completedID}, Pending: pending},
	}
	if err := a.heartbeatPending(context.Background()); err != nil {
		t.Fatalf("pending heartbeat recovery: %v", err)
	}
	if requests != 2 || len(sequences) != 2 || sequences[0] != 3 || sequences[1] != 78 {
		t.Fatalf("heartbeat sequences = %v, want [3 78]", sequences)
	}
	if a.state.Sequence != 78 || a.state.Generation != generation {
		t.Fatalf("recovered state = %#v; sequence must be 78 and generation unchanged", a.state)
	}
	if a.state.Pending == nil || a.state.Pending.Command.CommandID != commandID || a.state.Pending.Generation != generation || a.state.Pending.Phase != "running" {
		t.Fatalf("pending command changed during heartbeat recovery: %#v", a.state.Pending)
	}
	if len(a.state.Completed) != 1 || a.state.Completed[0] != completedID {
		t.Fatalf("completion journal changed during heartbeat recovery: %#v", a.state.Completed)
	}
	persisted, err := loadState(statePath)
	if err != nil {
		t.Fatalf("load persisted state: %v", err)
	}
	if persisted.Sequence != 78 || persisted.Pending == nil || persisted.Pending.Command.CommandID != commandID ||
		persisted.Pending.Generation != generation || persisted.Pending.Phase != "running" ||
		len(persisted.Completed) != 1 || persisted.Completed[0] != completedID {
		t.Fatalf("persisted recovery state did not preserve command journal: %#v", persisted)
	}
}


func TestHeartbeatPendingStopsAfterSecondStaleSequenceConflict(t *testing.T) {
	const serverID = "123e4567-e89b-42d3-a456-426614174170"
	const generation = "123e4567-e89b-42d3-a456-426614174171"
	const commandID = "123e4567-e89b-42d3-a456-426614174172"
	requests := 0
	var sequences []uint64
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests++
		var payload Heartbeat
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			t.Errorf("decode heartbeat: %v", err)
			http.Error(w, "bad request", http.StatusBadRequest)
			return
		}
		sequences = append(sequences, payload.Sequence)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusConflict)
		_, _ = w.Write([]byte(`{"error":"STALE_HEARTBEAT_SEQUENCE","lastAcceptedSequence":"77"}`))
	}))
	defer api.Close()

	statePath := filepath.Join(t.TempDir(), "state", "state.json")
	a := &Agent{
		cfg: Config{APIBaseURL: api.URL, AgentCredential: "test-token", CommunityServerID: serverID, StatePath: statePath},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: &recoveryController{},
		state: State{
			Generation: generation, ProcessID: 42, ProcessCreationTime: 200, Sequence: 2,
			Pending: &Pending{
				Command: Command{CommandID: commandID, CommunityServerID: serverID, Operation: "server.restart", ProtocolVersion: 1},
				Generation: generation, Phase: "running",
			},
		},
	}
	err := a.heartbeatPending(context.Background())
	if err == nil {
		t.Fatal("expected heartbeat recovery to stop after the second stale-sequence conflict")
	}
	if requests != 2 || len(sequences) != 2 || sequences[0] != 3 || sequences[1] != 78 {
		t.Fatalf("heartbeat requests=%d sequences=%v, want exactly two requests [3 78]", requests, sequences)
	}
	if a.state.Sequence != 78 || a.state.Generation != generation {
		t.Fatalf("state after bounded recovery = %#v", a.state)
	}
	if a.state.Pending == nil || a.state.Pending.Command.CommandID != commandID || a.state.Pending.Phase != "running" {
		t.Fatalf("pending command was not preserved after failed heartbeat: %#v", a.state.Pending)
	}
	persisted, loadErr := loadState(statePath)
	if loadErr != nil {
		t.Fatalf("load persisted state: %v", loadErr)
	}
	if persisted.Sequence != 78 || persisted.Pending == nil ||
		persisted.Pending.Command.CommandID != commandID || persisted.Pending.Phase != "running" {
		t.Fatalf("persisted state after bounded recovery = %#v", persisted)
	}
}


func TestHeartbeatPendingRejectsInvalidStaleSequenceHints(t *testing.T) {
	tests := []struct {
		name string
		body string
	}{
		{name: "server sequence behind attempted heartbeat", body: `{"error":"STALE_HEARTBEAT_SEQUENCE","lastAcceptedSequence":"2"}`},
		{name: "server sequence exceeds safe integer", body: `{"error":"STALE_HEARTBEAT_SEQUENCE","lastAcceptedSequence":"9007199254740991"}`},
		{name: "server sequence is not numeric", body: `{"error":"STALE_HEARTBEAT_SEQUENCE","lastAcceptedSequence":"not-a-number"}`},
		{name: "server sequence is missing", body: `{"error":"STALE_HEARTBEAT_SEQUENCE"}`},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			const serverID = "123e4567-e89b-42d3-a456-426614174180"
			const generation = "123e4567-e89b-42d3-a456-426614174181"
			const commandID = "123e4567-e89b-42d3-a456-426614174182"
			requests := 0
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				requests++
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusConflict)
				_, _ = w.Write([]byte(tt.body))
			}))
			defer api.Close()

			statePath := filepath.Join(t.TempDir(), "state", "state.json")
			a := &Agent{
				cfg: Config{APIBaseURL: api.URL, AgentCredential: "test-token", CommunityServerID: serverID, StatePath: statePath},
				client: &Client{base: api.URL, token: "test-token", http: api.Client()},
				controller: &recoveryController{},
				state: State{
					Generation: generation, ProcessID: 42, ProcessCreationTime: 200, Sequence: 2,
					Pending: &Pending{
						Command: Command{CommandID: commandID, CommunityServerID: serverID, Operation: "server.restart", ProtocolVersion: 1},
						Generation: generation, Phase: "running",
					},
				},
			}
			err := a.heartbeatPending(context.Background())
			if err == nil {
				t.Fatal("expected invalid stale-sequence hint to be rejected")
			}
			if requests != 1 {
				t.Fatalf("heartbeat requests = %d, want exactly one", requests)
			}
			if a.state.Sequence != 3 || a.state.Generation != generation {
				t.Fatalf("state after rejected hint = %#v; local attempted sequence must remain 3", a.state)
			}
			if a.state.Pending == nil || a.state.Pending.Command.CommandID != commandID || a.state.Pending.Phase != "running" {
				t.Fatalf("pending command changed after rejected hint: %#v", a.state.Pending)
			}
			persisted, loadErr := loadState(statePath)
			if loadErr != nil {
				t.Fatalf("load persisted state: %v", loadErr)
			}
			if persisted.Sequence != 3 || persisted.Pending == nil ||
				persisted.Pending.Command.CommandID != commandID || persisted.Pending.Phase != "running" {
				t.Fatalf("persisted state after rejected hint = %#v", persisted)
			}
		})
	}
}


func TestDuplicateExecutingBoundaryAfterStaleStateRestoreIsIndeterminateWithoutReplay(t *testing.T) {
	const serverID = "123e4567-e89b-42d3-a456-426614174090"
	const commandID = "123e4567-e89b-42d3-a456-426614174091"
	const generation = "123e4567-e89b-42d3-a456-426614174092"

	var resultStates []string
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/result"):
			var payload map[string]any
			if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
				t.Errorf("decode result: %v", err)
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			state, _ := payload["state"].(string)
			resultStates = append(resultStates, state)
			w.Header().Set("Content-Type", "application/json")
			if state == "executing" {
				// Backend already committed this boundary before the Agent
				// restored an older local journal snapshot.
				_, _ = w.Write([]byte(`{"status":"duplicate"}`))
				return
			}
			if state == "execution_indeterminate" {
				_, _ = w.Write([]byte(`{"status":"accepted"}`))
				return
			}
			t.Errorf("unexpected result state %q", state)
			w.WriteHeader(http.StatusConflict)
		case r.URL.Path == "/v1/community-agent/heartbeat":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte("{\"accepted\":true,\"serverTime\":\"" + time.Now().UTC().Format(time.RFC3339Nano) + "\",\"nextHeartbeatSeconds\":15}"))
		default:
			t.Errorf("unexpected API path %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer api.Close()

	controller := &recoveryController{}
	now := time.Now()
	a := &Agent{
		cfg: Config{
			APIBaseURL: api.URL, AgentCredential: "test-token",
			CommunityServerID: serverID,
			StatePath: filepath.Join(t.TempDir(), "state", "state.json"),
		},
		client: &Client{base: api.URL, token: "test-token", http: api.Client()},
		controller: controller,
		clock: serverClock{serverTime: now, receivedAt: now},
		state: State{
			Generation: generation, ProcessID: 42, ProcessCreationTime: 200,
			Pending: &Pending{
				Command: Command{
					CommandID: commandID, CommunityServerID: serverID,
					Operation: "server.restart", ProtocolVersion: 1,
					ExpiresAt: now.Add(time.Minute),
				},
				Generation: generation, Phase: "running",
			},
		},
	}

	if err := a.process(context.Background()); err != nil {
		t.Fatalf("recover stale running journal: %v", err)
	}
	if controller.startCalls != 0 || controller.stopCalls != 0 {
		t.Fatalf("duplicate execution boundary replayed SCM operation: start=%d stop=%d", controller.startCalls, controller.stopCalls)
	}
	if len(resultStates) != 2 || resultStates[0] != "executing" || resultStates[1] != "execution_indeterminate" {
		t.Fatalf("result states = %v, want [executing execution_indeterminate]", resultStates)
	}
	if a.state.Pending != nil || !a.state.done(commandID) {
		t.Fatal("indeterminate command was not finalized in the local journal")
	}
}
