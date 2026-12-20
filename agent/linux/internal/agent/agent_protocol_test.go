package agent

import (
 "context"
 "encoding/json"
 "net/http"
 "net/http/httptest"
 "path/filepath"
 "strings"
 "sync"
 "testing"
 "time"
)

type fakeSystemd struct { mu sync.Mutex; state, invocation string; calls []string }
func(f *fakeSystemd)inspect(context.Context)(string,string,error){f.mu.Lock();defer f.mu.Unlock();return f.state,f.invocation,nil}
func(f *fakeSystemd)execute(_ context.Context,op string)error{f.mu.Lock();defer f.mu.Unlock();f.calls=append(f.calls,op);if op=="server.restart"{f.invocation="invocation-2";f.state="running"};if op=="server.start"{f.invocation="invocation-2";f.state="running"};if op=="server.stop"{f.state="stopped"};return nil}

func TestAgentPollPersistsExecutesAndReportsCommand(t *testing.T){
 serverID:="123e4567-e89b-42d3-a456-426614174000"
 commandID:="123e4567-e89b-42d3-a456-426614174001"
 var mu sync.Mutex
 var ackStates,resultStates,heartbeatGenerations []string
 expires:=time.Now().Add(2*time.Minute).UTC()
 server:=httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){
  if r.Header.Get("Authorization")!="Bearer psza_"+strings.Repeat("A",43){t.Errorf("missing Agent bearer credential")}
  var body map[string]any
  if r.Method=="POST"{if e:=json.NewDecoder(r.Body).Decode(&body);e!=nil{t.Errorf("decode request: %v",e)}}
  mu.Lock();defer mu.Unlock()
  switch {
  case r.URL.Path=="/v1/community-agent/commands/poll":
   w.Header().Set("Content-Type","application/json")
   _=json.NewEncoder(w).Encode(map[string]any{"commands":[]any{map[string]any{"commandId":commandID,"communityServerId":serverID,"operation":"server.restart","expiresAt":expires.Format(time.RFC3339Nano),"parameters":map[string]any{},"protocolVersion":1}}})
  case r.URL.Path=="/v1/community-agent/heartbeat":
   heartbeatGenerations=append(heartbeatGenerations,body["processGeneration"].(string));w.WriteHeader(http.StatusOK)
  case strings.HasSuffix(r.URL.Path,"/ack"):
   ackStates=append(ackStates,body["state"].(string));w.WriteHeader(http.StatusOK)
  case strings.HasSuffix(r.URL.Path,"/result"):
   resultStates=append(resultStates,body["state"].(string));w.WriteHeader(http.StatusOK)
  default:t.Errorf("unexpected API path %s",r.URL.Path);http.NotFound(w,r)
  }
 }))
 defer server.Close()
 cfg:=Config{APIBaseURL:server.URL,AgentCredential:"psza_"+strings.Repeat("A",43),CommunityServerID:serverID,StatePath:filepath.Join(t.TempDir(),"state","agent.json")}
 systemd:=&fakeSystemd{state:"running",invocation:"invocation-1"}
 a:=&Agent{cfg:cfg,client:newClient(cfg),systemd:systemd}
 if e:=a.poll(context.Background());e!=nil{t.Fatal(e)}
 if len(ackStates)!=1||ackStates[0]!="accepted"{t.Fatalf("ack states: %v",ackStates)}
 if len(resultStates)!=2||resultStates[0]!="running"||resultStates[1]!="succeeded"{t.Fatalf("result states: %v",resultStates)}
 if len(systemd.calls)!=1||systemd.calls[0]!="server.restart"{t.Fatalf("systemd calls: %v",systemd.calls)}
 if a.state.Pending!=nil{t.Fatal("pending command was not cleared")}
 if len(heartbeatGenerations)!=1{t.Fatalf("heartbeat generations: %v",heartbeatGenerations)}
}

func TestAgentDoesNotRepeatCommandInterruptedDuringExecution(t *testing.T){
 serverID:="123e4567-e89b-42d3-a456-426614174000"
 commandID:="123e4567-e89b-42d3-a456-426614174001"
 var resultBody map[string]any
 server:=httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter,r *http.Request){
  if r.URL.Path=="/v1/community-agent/commands/"+commandID+"/result"{_ = json.NewDecoder(r.Body).Decode(&resultBody);w.WriteHeader(http.StatusOK);return}
  if r.URL.Path=="/v1/community-agent/heartbeat"{w.WriteHeader(http.StatusOK);return}
  http.NotFound(w,r)
 }))
 defer server.Close()
 cfg:=Config{APIBaseURL:server.URL,AgentCredential:"psza_"+strings.Repeat("A",43),CommunityServerID:serverID,StatePath:filepath.Join(t.TempDir(),"state","agent.json")}
 oldGeneration:="123e4567-e89b-42d3-a456-426614174002"
 systemd:=&fakeSystemd{state:"running",invocation:"invocation-1"}
 a:=&Agent{cfg:cfg,client:newClient(cfg),systemd:systemd,state:State{Generation:oldGeneration,InvocationID:"invocation-1",Pending:&PendingCommand{
  Command:Command{CommandID:commandID,CommunityServerID:serverID,Operation:"server.restart",ExpiresAt:time.Now().Add(time.Minute),Parameters:map[string]any{},ProtocolVersion:1},
  Generation:oldGeneration,Phase:"executing",
 }}}
 if e:=a.processPending(context.Background());e!=nil{t.Fatal(e)}
 if len(systemd.calls)!=0{t.Fatalf("interrupted operation was re-executed: %v",systemd.calls)}
 if a.state.Pending!=nil{t.Fatal("interrupted pending command was not cleared")}
 if resultBody["state"]!="failed"||resultBody["resultCode"]!="execution_indeterminate"{t.Fatalf("unexpected recovery result: %#v",resultBody)}
}


func TestGenerationRotatesOnlyWhenSystemdInvocationChanges(t *testing.T) {
 cfg := Config{StatePath: filepath.Join(t.TempDir(), "state", "agent.json")}
 systemd := &fakeSystemd{state: "running", invocation: "invocation-1"}
 a := &Agent{cfg: cfg, systemd: systemd}

 _, first, err := a.generation(context.Background())
 if err != nil { t.Fatal(err) }
 if !uuidRE.MatchString(first) { t.Fatalf("invalid initial generation %q", first) }

 _, same, err := a.generation(context.Background())
 if err != nil { t.Fatal(err) }
 if same != first { t.Fatal("generation changed while systemd invocation remained stable") }

 systemd.mu.Lock()
 systemd.state = "stopped"
 systemd.mu.Unlock()
 _, stopped, err := a.generation(context.Background())
 if err != nil { t.Fatal(err) }
 if stopped != first { t.Fatal("generation changed merely because the Dedicated Server stopped") }

 systemd.mu.Lock()
 systemd.state = "running"
 systemd.invocation = "invocation-2"
 systemd.mu.Unlock()
 _, restarted, err := a.generation(context.Background())
 if err != nil { t.Fatal(err) }
 if restarted == first || !uuidRE.MatchString(restarted) {
  t.Fatal("generation was not rotated after a new systemd invocation")
 }
}


func TestRejectedCommandIsJournaledAfterSuccessfulAck(t *testing.T) {
 serverID := "123e4567-e89b-42d3-a456-426614174000"
 commandID := "123e4567-e89b-42d3-a456-426614174001"
 var ackCount, heartbeatCount int
 server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
  switch {
  case strings.HasSuffix(r.URL.Path, "/ack"):
   ackCount++
   w.WriteHeader(http.StatusOK)
  case r.URL.Path == "/v1/community-agent/heartbeat":
   heartbeatCount++
   w.WriteHeader(http.StatusOK)
  default:
   http.NotFound(w, r)
  }
 }))
 defer server.Close()
 cfg := Config{
  APIBaseURL: server.URL,
  AgentCredential: "psza_" + strings.Repeat("A", 43),
  CommunityServerID: serverID,
  StatePath: filepath.Join(t.TempDir(), "state", "agent.json"),
 }
 systemd := &fakeSystemd{state: "running", invocation: "invocation-1"}
 a := &Agent{
  cfg: cfg,
  client: newClient(cfg),
  systemd: systemd,
  state: State{Generation: "123e4567-e89b-42d3-a456-426614174002", InvocationID: "invocation-1", Pending: &PendingCommand{
   Command: Command{CommandID: commandID, CommunityServerID: serverID, Operation: "unsupported.operation", ExpiresAt: time.Now().Add(time.Minute), Parameters: map[string]any{}, ProtocolVersion: 1},
   Generation: "123e4567-e89b-42d3-a456-426614174002",
   Phase: "rejected",
   Reason: "unsupported_operation",
  }},
 }
 if err := a.processPending(context.Background()); err != nil {
  t.Fatal(err)
 }
 if ackCount != 1 || heartbeatCount != 1 {
  t.Fatalf("expected one acknowledgement and one heartbeat; got ack=%d heartbeat=%d", ackCount, heartbeatCount)
 }
 if a.state.Pending != nil {
  t.Fatal("pending rejected command was not cleared")
 }
 if !a.state.done(commandID) {
  t.Fatal("successfully acknowledged rejected command was not added to completion journal")
 }
 persisted, err := loadState(cfg.StatePath)
 if err != nil {
  t.Fatal(err)
 }
 if !persisted.done(commandID) || persisted.Pending != nil {
  t.Fatalf("completion journal was not persisted: %#v", persisted)
 }
}


func TestAgentPollRejectsPreviouslyCompletedCommand(t *testing.T) {
 serverID := "123e4567-e89b-42d3-a456-426614174000"
 commandID := "123e4567-e89b-42d3-a456-426614174001"
 ackCount := 0
 server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
  switch {
  case r.URL.Path == "/v1/community-agent/commands/poll":
   _ = json.NewEncoder(w).Encode(map[string]any{"commands": []any{map[string]any{
    "commandId": commandID,
    "communityServerId": serverID,
    "operation": "server.restart",
    "expiresAt": time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano),
    "parameters": map[string]any{},
    "protocolVersion": 1,
   }}})
  case strings.HasSuffix(r.URL.Path, "/ack"):
   var body map[string]any
   _ = json.NewDecoder(r.Body).Decode(&body)
   if body["state"] != "rejected" || body["reasonCode"] != "duplicate_command_id" {
    t.Errorf("unexpected duplicate acknowledgement: %#v", body)
   }
   ackCount++
   w.WriteHeader(http.StatusOK)
  default:
   http.NotFound(w, r)
  }
 }))
 defer server.Close()
 cfg := Config{
  APIBaseURL: server.URL,
  AgentCredential: "psza_" + strings.Repeat("A", 43),
  CommunityServerID: serverID,
  StatePath: filepath.Join(t.TempDir(), "state", "agent.json"),
 }
 systemd := &fakeSystemd{state: "running", invocation: "invocation-1"}
 a := &Agent{
  cfg: cfg,
  client: newClient(cfg),
  systemd: systemd,
  state: State{Generation: "123e4567-e89b-42d3-a456-426614174002", Completed: []string{commandID}},
 }
 if err := a.poll(context.Background()); err != nil {
  t.Fatal(err)
 }
 if ackCount != 1 {
  t.Fatalf("expected one duplicate rejection ACK, got %d", ackCount)
 }
 if len(systemd.calls) != 0 {
  t.Fatalf("completed command was executed again: %v", systemd.calls)
 }
 if !a.state.done(commandID) {
  t.Fatal("existing completion journal entry was lost")
 }
}


func TestAgentRestartRejectsPreviouslyCompletedCommand(t *testing.T) {
 serverID := "123e4567-e89b-42d3-a456-426614174000"
 commandID := "123e4567-e89b-42d3-a456-426614174001"
 ackCount := 0
 server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
  switch {
  case r.URL.Path == "/v1/community-agent/commands/poll":
   _ = json.NewEncoder(w).Encode(map[string]any{"commands": []any{map[string]any{
    "commandId": commandID,
    "communityServerId": serverID,
    "operation": "server.restart",
    "expiresAt": time.Now().Add(time.Minute).UTC().Format(time.RFC3339Nano),
    "parameters": map[string]any{},
    "protocolVersion": 1,
   }}})
  case strings.HasSuffix(r.URL.Path, "/ack"):
   var body map[string]any
   _ = json.NewDecoder(r.Body).Decode(&body)
   if body["state"] != "rejected" || body["reasonCode"] != "duplicate_command_id" {
    t.Errorf("unexpected duplicate acknowledgement: %#v", body)
   }
   ackCount++
   w.WriteHeader(http.StatusOK)
  default:
   http.NotFound(w, r)
  }
 }))
 defer server.Close()

 cfg := Config{
  APIBaseURL: server.URL,
  AgentCredential: "psza_" + strings.Repeat("A", 43),
  CommunityServerID: serverID,
  StatePath: filepath.Join(t.TempDir(), "state", "agent.json"),
 }
 persisted := State{
  Generation: "123e4567-e89b-42d3-a456-426614174002",
  Completed: []string{commandID},
 }
 if err := saveState(cfg.StatePath, persisted); err != nil {
  t.Fatal(err)
 }

 // Constructing a new Agent reloads the completion journal from disk,
 // matching the process-restart recovery path.
 a, err := New(cfg)
 if err != nil {
  t.Fatal(err)
 }
 systemd := &fakeSystemd{state: "running", invocation: "invocation-1"}
 a.systemd = systemd

 if err := a.poll(context.Background()); err != nil {
  t.Fatal(err)
 }
 if ackCount != 1 {
  t.Fatalf("expected one duplicate rejection ACK after restart, got %d", ackCount)
 }
 if len(systemd.calls) != 0 {
  t.Fatalf("completed command was executed again after restart: %v", systemd.calls)
 }
 if !a.state.done(commandID) {
  t.Fatal("persisted completion journal entry was not loaded")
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


func TestAgentRetriesAcceptedAckAfterRestartWithoutRepeatingCommand(t *testing.T) {
 serverID := "123e4567-e89b-42d3-a456-426614174000"
 commandID := "123e4567-e89b-42d3-a456-426614174001"
 var mu sync.Mutex
 ackCount, pollCount, executionResults, duplicateAckResponses := 0, 0, 0, 0
 backendAckCommitted := false
 var ackGeneration string
 expires := time.Now().Add(2 * time.Minute).UTC()

 server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
  if r.Header.Get("Authorization") != "Bearer psza_"+strings.Repeat("A", 43) {
   t.Errorf("missing Agent bearer credential")
  }
  var body map[string]any
  if r.Method == http.MethodPost {
   if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
    t.Errorf("decode request: %v", err)
   }
  }

  mu.Lock()
  defer mu.Unlock()
  switch {
  case r.URL.Path == "/v1/community-agent/commands/poll":
   pollCount++
   _ = json.NewEncoder(w).Encode(map[string]any{"commands": []any{map[string]any{
    "commandId": commandID,
    "communityServerId": serverID,
    "operation": "server.restart",
    "expiresAt": expires.Format(time.RFC3339Nano),
    "parameters": map[string]any{},
    "protocolVersion": 1,
   }}})
  case strings.HasSuffix(r.URL.Path, "/ack"):
   if body["state"] != "accepted" {
    t.Errorf("unexpected ACK state: %#v", body)
   }
   if body["processGeneration"] == nil {
    t.Errorf("ACK omitted processGeneration: %#v", body)
   }
   if ackGeneration == "" {
    ackGeneration = body["processGeneration"].(string)
   } else if ackGeneration != body["processGeneration"] {
    t.Errorf("ACK generation changed across retry: %v", body["processGeneration"])
   }
   ackCount++
   if !backendAckCommitted {
    // Backend commits the ACK, but the response is lost before the Agent receives it.
    backendAckCommitted = true
    // Drop the TCP connection without an HTTP response to model a lost response.
    hijacker, ok := w.(http.Hijacker)
    if !ok {
     t.Errorf("HTTP test server does not support connection hijacking")
     return
    }
    conn, _, err := hijacker.Hijack()
    if err != nil {
     t.Errorf("hijack ACK connection: %v", err)
     return
    }
    _ = conn.Close()
    return
   }
   // The retry observes the already-committed state and receives the real API's duplicate response.
   duplicateAckResponses++
   w.Header().Set("Content-Type", "application/json")
   _ = json.NewEncoder(w).Encode(map[string]string{"status": "duplicate"})
  case strings.HasSuffix(r.URL.Path, "/result"):
   executionResults++
   w.WriteHeader(http.StatusOK)
  case r.URL.Path == "/v1/community-agent/heartbeat":
   w.WriteHeader(http.StatusOK)
  default:
   t.Errorf("unexpected API path %s", r.URL.Path)
   http.NotFound(w, r)
  }
 }))
 defer server.Close()

 cfg := Config{
  APIBaseURL: server.URL,
  AgentCredential: "psza_" + strings.Repeat("A", 43),
  CommunityServerID: serverID,
  StatePath: filepath.Join(t.TempDir(), "state", "agent.json"),
 }
 systemd := &fakeSystemd{state: "running", invocation: "invocation-1"}
 first := &Agent{cfg: cfg, client: newClient(cfg), systemd: systemd}
 if err := first.poll(context.Background()); err == nil {
  t.Fatal("expected the first ACK response to fail")
 }
 if first.state.Pending == nil || first.state.Pending.Phase != "received" {
  t.Fatalf("received command was not durably retained after ACK failure: %#v", first.state.Pending)
 }
 persisted, err := loadState(cfg.StatePath)
 if err != nil {
  t.Fatal(err)
 }
 if persisted.Pending == nil || persisted.Pending.Phase != "received" {
  t.Fatalf("received phase was not persisted: %#v", persisted.Pending)
 }

 // Recreate the Agent from disk to exercise an actual process restart.
 restarted, err := New(cfg)
 if err != nil {
  t.Fatal(err)
 }
 restarted.systemd = systemd
 if err := restarted.poll(context.Background()); err != nil {
  t.Fatal(err)
 }

 mu.Lock()
 defer mu.Unlock()
 if ackCount != 2 {
  t.Fatalf("expected the same accepted ACK to be retried once, got %d attempts", ackCount)
 }
 if !backendAckCommitted || duplicateAckResponses != 1 {
  t.Fatalf("expected Backend to retain the accepted ACK and return one duplicate response; committed=%v duplicate responses=%d", backendAckCommitted, duplicateAckResponses)
 }
 if pollCount != 1 {
  t.Fatalf("restart should recover the pending command without polling again, got %d polls", pollCount)
 }
 if executionResults != 2 {
  t.Fatalf("expected running and succeeded reports after ACK retry, got %d", executionResults)
 }
 if len(systemd.calls) != 1 || systemd.calls[0] != "server.restart" {
  t.Fatalf("command was not executed exactly once: %v", systemd.calls)
 }
 if restarted.state.Pending != nil || !restarted.state.done(commandID) {
  t.Fatalf("completed command was not journaled after recovery: %#v", restarted.state)
 }
}


func TestAgentDoesNotAcknowledgeReceivedCommandFromPreviousProcessGeneration(t *testing.T) {
 serverID := "123e4567-e89b-42d3-a456-426614174000"
 commandID := "123e4567-e89b-42d3-a456-426614174001"
 oldGeneration := "123e4567-e89b-42d3-a456-426614174002"
 var mu sync.Mutex
 ackCount, heartbeatCount := 0, 0
 var heartbeatGeneration string
 server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
  mu.Lock()
  defer mu.Unlock()
  switch {
  case r.URL.Path == "/v1/community-agent/heartbeat":
   var body map[string]any
   if err := json.NewDecoder(r.Body).Decode(&body); err != nil { t.Errorf("decode heartbeat: %v", err) }
   heartbeatCount++
   heartbeatGeneration = body["processGeneration"].(string)
   w.WriteHeader(http.StatusOK)
  case strings.HasSuffix(r.URL.Path, "/ack"):
   ackCount++
   w.WriteHeader(http.StatusOK)
  default:
   http.NotFound(w, r)
  }
 }))
 defer server.Close()
 cfg := Config{
  APIBaseURL: server.URL,
  AgentCredential: "psza_" + strings.Repeat("A", 43),
  CommunityServerID: serverID,
  StatePath: filepath.Join(t.TempDir(), "state", "agent.json"),
 }
 systemd := &fakeSystemd{state: "running", invocation: "invocation-after-restart"}
 a := &Agent{
  cfg: cfg,
  client: newClient(cfg),
  systemd: systemd,
  state: State{
   Generation: oldGeneration,
   InvocationID: "invocation-before-restart",
   Pending: &PendingCommand{
    Command: Command{
     CommandID: commandID,
     CommunityServerID: serverID,
     Operation: "server.restart",
     ExpiresAt: time.Now().Add(time.Minute),
     Parameters: map[string]any{},
     ProtocolVersion: 1,
    },
    Generation: oldGeneration,
    Phase: "received",
   },
  },
 }
 if err := a.processPending(context.Background()); err != nil { t.Fatal(err) }
 mu.Lock()
 defer mu.Unlock()
 if ackCount != 0 { t.Fatalf("stale command was acknowledged after process generation changed: %d ACKs", ackCount) }
 if heartbeatCount != 1 { t.Fatalf("expected one heartbeat to publish the new generation, got %d", heartbeatCount) }
 if heartbeatGeneration == oldGeneration || !uuidRE.MatchString(heartbeatGeneration) {
  t.Fatalf("heartbeat did not publish a newly generated process generation: %q", heartbeatGeneration)
 }
 if a.state.Pending != nil { t.Fatal("stale pending command was not discarded after generation change") }
 if !a.state.done(commandID) { t.Fatal("stale command ID was not journaled after safe discard") }
}


func TestAgentFencesAllPendingPhasesAfterServerProcessRestart(t *testing.T) {
 phases := []string{"accepted", "running", "executing", "rejected"}
 for _, phase := range phases {
  t.Run(phase, func(t *testing.T) {
   serverID := "123e4567-e89b-42d3-a456-426614174000"
   commandID := "123e4567-e89b-42d3-a456-426614174001"
   oldGeneration := "123e4567-e89b-42d3-a456-426614174002"
   var mu sync.Mutex
   heartbeatCount, mutationCount := 0, 0
   var heartbeatGeneration string
   server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
    mu.Lock()
    defer mu.Unlock()
    if r.URL.Path == "/v1/community-agent/heartbeat" {
     var body map[string]any
     if err := json.NewDecoder(r.Body).Decode(&body); err != nil { t.Errorf("decode heartbeat: %v", err) }
     heartbeatCount++
     heartbeatGeneration = body["processGeneration"].(string)
     w.WriteHeader(http.StatusOK)
     return
    }
    if strings.HasSuffix(r.URL.Path, "/ack") || strings.HasSuffix(r.URL.Path, "/result") {
     mutationCount++
     w.WriteHeader(http.StatusOK)
     return
    }
    http.NotFound(w, r)
   }))
   defer server.Close()
   cfg := Config{
    APIBaseURL: server.URL,
    AgentCredential: "psza_" + strings.Repeat("A", 43),
    CommunityServerID: serverID,
    StatePath: filepath.Join(t.TempDir(), "state", "agent.json"),
   }
   systemd := &fakeSystemd{state: "running", invocation: "invocation-after-restart"}
   a := &Agent{
    cfg: cfg,
    client: newClient(cfg),
    systemd: systemd,
    state: State{
     Generation: oldGeneration,
     InvocationID: "invocation-before-restart",
     Pending: &PendingCommand{
      Command: Command{
       CommandID: commandID,
       CommunityServerID: serverID,
       Operation: "server.restart",
       ExpiresAt: time.Now().Add(time.Minute),
       Parameters: map[string]any{},
       ProtocolVersion: 1,
      },
      Generation: oldGeneration,
      Phase: phase,
     },
    },
   }
   if err := a.processPending(context.Background()); err != nil { t.Fatal(err) }
   mu.Lock()
   defer mu.Unlock()
   if heartbeatCount != 1 { t.Fatalf("expected one generation-fencing heartbeat, got %d", heartbeatCount) }
   if heartbeatGeneration == oldGeneration || !uuidRE.MatchString(heartbeatGeneration) {
    t.Fatalf("heartbeat did not publish a new generation: %q", heartbeatGeneration)
   }
   if mutationCount != 0 { t.Fatalf("stale pending command caused %d ACK/result mutations", mutationCount) }
   if len(systemd.calls) != 0 { t.Fatalf("stale pending command executed systemd operation: %v", systemd.calls) }
   if a.state.Pending != nil { t.Fatal("stale pending command was not cleared") }
   if !a.state.done(commandID) { t.Fatal("stale command was not added to the completion journal") }
  })
 }
}


type invocationSequenceSystemd struct {
 mu sync.Mutex
 invocations []string
 inspectCalls int
 executeCalls int
}
func (s *invocationSequenceSystemd) inspect(context.Context) (string,string,error) {
 s.mu.Lock(); defer s.mu.Unlock()
 i:=s.inspectCalls
 s.inspectCalls++
 if i>=len(s.invocations) { i=len(s.invocations)-1 }
 return "running",s.invocations[i],nil
}
func (s *invocationSequenceSystemd) execute(context.Context,string) error {
 s.mu.Lock(); defer s.mu.Unlock()
 s.executeCalls++
 return nil
}

func TestAgentFencesExternalRestartAfterOwnRestartBeforeResult(t *testing.T) {
 const serverID="123e4567-e89b-42d3-a456-426614174000"
 const commandID="123e4567-e89b-42d3-a456-426614174001"
 var resultStates,heartbeatGenerations []string
 api:=httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter,r *http.Request) {
  var body map[string]any
  if r.Method==http.MethodPost { _=json.NewDecoder(r.Body).Decode(&body) }
  switch {
  case strings.HasSuffix(r.URL.Path,"/result"):
   resultStates=append(resultStates,body["state"].(string))
   w.WriteHeader(http.StatusOK)
  case r.URL.Path=="/v1/community-agent/heartbeat":
   heartbeatGenerations=append(heartbeatGenerations,body["processGeneration"].(string))
   w.WriteHeader(http.StatusOK)
  default:
   http.NotFound(w,r)
  }
 }))
 defer api.Close()
 cfg:=Config{APIBaseURL:api.URL,AgentCredential:"psza_"+strings.Repeat("A",43),CommunityServerID:serverID,StatePath:filepath.Join(t.TempDir(),"state","agent.json")}
 sd:=&invocationSequenceSystemd{invocations:[]string{"invocation-1","invocation-2","invocation-3"}}
 oldGeneration:="123e4567-e89b-42d3-a456-426614174002"
 a:=&Agent{cfg:cfg,client:newClient(cfg),systemd:sd,state:State{
  InvocationID:"invocation-1",Generation:oldGeneration,
  Pending:&PendingCommand{
   Command:Command{CommandID:commandID,CommunityServerID:serverID,Operation:"server.restart",ExpiresAt:time.Now().Add(time.Minute),Parameters:map[string]any{},ProtocolVersion:1},
   Generation:oldGeneration,Phase:"running",
  },
 }}
 if err:=a.processPending(context.Background());err!=nil{t.Fatal(err)}
 if sd.executeCalls!=1 {t.Fatalf("restart execution count=%d, want 1",sd.executeCalls)}
 if len(resultStates)!=0 {t.Fatalf("stale result was reported after external restart: %v",resultStates)}
 if len(heartbeatGenerations)!=1||heartbeatGenerations[0]==oldGeneration||!uuidRE.MatchString(heartbeatGenerations[0]) {
  t.Fatalf("new process generation was not published: %v",heartbeatGenerations)
 }
 if a.state.Pending!=nil||!a.state.done(commandID){t.Fatalf("stale pending command was not safely discarded: %#v",a.state)}
}


func TestAgentRecoversExecutedOwnRestartAfterProcessRestart(t *testing.T) {
 const serverID = "123e4567-e89b-42d3-a456-426614174000"
 const commandID = "123e4567-e89b-42d3-a456-426614174001"
 const oldGeneration = "123e4567-e89b-42d3-a456-426614174002"
 var mu sync.Mutex
 var resultStates, resultGenerations, heartbeatGenerations []string

 api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
  var body map[string]any
  if r.Method == http.MethodPost {
   if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
    t.Errorf("decode request: %v", err)
   }
  }
  mu.Lock()
  defer mu.Unlock()
  switch {
  case strings.HasSuffix(r.URL.Path, "/result"):
   resultStates = append(resultStates, body["state"].(string))
   resultGenerations = append(resultGenerations, body["processGeneration"].(string))
   w.WriteHeader(http.StatusOK)
  case r.URL.Path == "/v1/community-agent/heartbeat":
   heartbeatGenerations = append(heartbeatGenerations, body["processGeneration"].(string))
   w.WriteHeader(http.StatusOK)
  default:
   http.NotFound(w, r)
  }
 }))
 defer api.Close()

 cfg := Config{
  APIBaseURL: api.URL,
  AgentCredential: "psza_" + strings.Repeat("A", 43),
  CommunityServerID: serverID,
  StatePath: filepath.Join(t.TempDir(), "state", "agent.json"),
 }
 persisted := State{
  Generation: oldGeneration,
  InvocationID: "invocation-1",
  Pending: &PendingCommand{
   Command: Command{
    CommandID: commandID,
    CommunityServerID: serverID,
    Operation: "server.restart",
    ExpiresAt: time.Now().Add(time.Minute),
    Parameters: map[string]any{},
    ProtocolVersion: 1,
   },
   Generation: oldGeneration,
   Phase: "executed",
   ExpectedInvocationID: "invocation-2",
  },
 }
 if err := saveState(cfg.StatePath, persisted); err != nil {
  t.Fatal(err)
 }

 // New loads the exact persisted pending command as a fresh Agent process would.
 restarted, err := New(cfg)
 if err != nil {
  t.Fatal(err)
 }
 systemd := &fakeSystemd{state: "running", invocation: "invocation-2"}
 restarted.systemd = systemd
 if err := restarted.processPending(context.Background()); err != nil {
  t.Fatal(err)
 }

 mu.Lock()
 defer mu.Unlock()
 if len(resultStates) != 1 || resultStates[0] != "succeeded" {
  t.Fatalf("expected one successful terminal result after recovery, got %v", resultStates)
 }
 if len(resultGenerations) != 1 || resultGenerations[0] != oldGeneration {
  t.Fatalf("terminal result must retain the command's original generation %q, got %v", oldGeneration, resultGenerations)
 }
 if len(heartbeatGenerations) != 1 || heartbeatGenerations[0] == oldGeneration || !uuidRE.MatchString(heartbeatGenerations[0]) {
  t.Fatalf("recovered Agent did not publish a new process generation: %v", heartbeatGenerations)
 }
 if len(systemd.calls) != 0 {
  t.Fatalf("recovery repeated the already-completed restart: %v", systemd.calls)
 }
 if restarted.state.Pending != nil || !restarted.state.done(commandID) {
  t.Fatalf("recovered command was not durably completed: %#v", restarted.state)
 }
 saved, err := loadState(cfg.StatePath)
 if err != nil {
  t.Fatal(err)
 }
 if saved.Pending != nil || !saved.done(commandID) {
  t.Fatalf("completed command was not persisted after recovery: %#v", saved)
 }
}


func TestAgentRetriesCommittedResultAfterLostResponseWithoutRepeatingRestart(t *testing.T) {
 const serverID = "123e4567-e89b-42d3-a456-426614174000"
 const commandID = "123e4567-e89b-42d3-a456-426614174001"
 const oldGeneration = "123e4567-e89b-42d3-a456-426614174002"
 const newGeneration = "123e4567-e89b-42d3-a456-426614174003"
 var mu sync.Mutex
 resultAttempts, duplicateResults, heartbeatCount := 0, 0, 0
 var resultGeneration string
 backendResultCommitted := false

 api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
  var body map[string]any
  if r.Method == http.MethodPost {
   if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
    t.Errorf("decode request: %v", err)
   }
  }
  mu.Lock()
  defer mu.Unlock()
  switch {
  case strings.HasSuffix(r.URL.Path, "/result"):
   resultAttempts++
   resultGeneration = body["processGeneration"].(string)
   if !backendResultCommitted {
    backendResultCommitted = true
    hijacker, ok := w.(http.Hijacker)
    if !ok {
     t.Errorf("HTTP test server does not support connection hijacking")
     return
    }
    conn, _, err := hijacker.Hijack()
    if err != nil {
     t.Errorf("hijack result connection: %v", err)
     return
    }
    _ = conn.Close()
    return
   }
   duplicateResults++
   w.Header().Set("Content-Type", "application/json")
   _ = json.NewEncoder(w).Encode(map[string]string{"status": "duplicate"})
  case r.URL.Path == "/v1/community-agent/heartbeat":
   heartbeatCount++
   w.WriteHeader(http.StatusOK)
  default:
   t.Errorf("unexpected API path %s", r.URL.Path)
   http.NotFound(w, r)
  }
 }))
 defer api.Close()

 cfg := Config{
  APIBaseURL: api.URL,
  AgentCredential: "psza_" + strings.Repeat("A", 43),
  CommunityServerID: serverID,
  StatePath: filepath.Join(t.TempDir(), "state", "agent.json"),
 }
 persisted := State{
  Generation: newGeneration,
  InvocationID: "invocation-2",
  Pending: &PendingCommand{
   Command: Command{
    CommandID: commandID,
    CommunityServerID: serverID,
    Operation: "server.restart",
    ExpiresAt: time.Now().Add(time.Minute),
    Parameters: map[string]any{},
    ProtocolVersion: 1,
   },
   Generation: oldGeneration,
   Phase: "executed",
   ExpectedInvocationID: "invocation-2",
  },
 }
 if err := saveState(cfg.StatePath, persisted); err != nil {
  t.Fatal(err)
 }

 restarted, err := New(cfg)
 if err != nil {
  t.Fatal(err)
 }
 systemd := &fakeSystemd{state: "running", invocation: "invocation-2"}
 restarted.systemd = systemd

 if err := restarted.processPending(context.Background()); err == nil {
  t.Fatal("expected the first terminal-result response to be lost")
 }
 if restarted.state.Pending == nil || restarted.state.Pending.Phase != "executed" {
  t.Fatalf("executed command was not retained after lost result response: %#v", restarted.state.Pending)
 }
 if err := restarted.processPending(context.Background()); err != nil {
  t.Fatal(err)
 }

 mu.Lock()
 defer mu.Unlock()
 if resultAttempts != 2 || duplicateResults != 1 || !backendResultCommitted {
  t.Fatalf("expected one committed result and one duplicate retry; attempts=%d duplicates=%d committed=%v", resultAttempts, duplicateResults, backendResultCommitted)
 }
 if resultGeneration != oldGeneration {
  t.Fatalf("result retry did not retain original command generation %q: %q", oldGeneration, resultGeneration)
 }
 if heartbeatCount != 1 {
  t.Fatalf("expected one heartbeat after successful result retry, got %d", heartbeatCount)
 }
 if len(systemd.calls) != 0 {
  t.Fatalf("result retry repeated the completed restart: %v", systemd.calls)
 }
 if restarted.state.Pending != nil || !restarted.state.done(commandID) {
  t.Fatalf("command was not durably completed after duplicate result response: %#v", restarted.state)
 }
 saved, err := loadState(cfg.StatePath)
 if err != nil {
  t.Fatal(err)
 }
 if saved.Pending != nil || !saved.done(commandID) {
  t.Fatalf("completion journal was not persisted after result retry: %#v", saved)
 }
}


func TestAgentClearsExecutedPendingCommandAfterCredentialRevocation(t *testing.T) {
 serverID := "123e4567-e89b-42d3-a456-426614174000"
 commandID := "123e4567-e89b-42d3-a456-426614174001"
 resultAttempts := 0
 heartbeatCount := 0
 server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
  switch {
  case strings.HasSuffix(r.URL.Path, "/result"):
   resultAttempts++
   http.Error(w, "credential revoked", http.StatusNotFound)
  case r.URL.Path == "/v1/community-agent/heartbeat":
   heartbeatCount++
   w.WriteHeader(http.StatusOK)
  default:
   t.Errorf("unexpected API path %s", r.URL.Path)
   http.NotFound(w, r)
  }
 }))
 defer server.Close()

 cfg := Config{
  APIBaseURL: server.URL,
  AgentCredential: "psza_" + strings.Repeat("A", 43),
  CommunityServerID: serverID,
  StatePath: filepath.Join(t.TempDir(), "state", "agent.json"),
 }
 generation := "123e4567-e89b-42d3-a456-426614174002"
 systemd := &fakeSystemd{state: "running", invocation: "invocation-2"}
 a := &Agent{
  cfg: cfg,
  client: newClient(cfg),
  systemd: systemd,
  state: State{
   Generation: generation,
   InvocationID: "invocation-2",
   Pending: &PendingCommand{
    Command: Command{
     CommandID: commandID,
     CommunityServerID: serverID,
     Operation: "server.restart",
     ExpiresAt: time.Now().Add(time.Minute),
     Parameters: map[string]any{},
     ProtocolVersion: 1,
    },
    Generation: generation,
    Phase: "executed",
    ExpectedInvocationID: "invocation-2",
   },
  },
 }

 if err := a.processPending(context.Background()); err != nil {
  t.Fatal(err)
 }
 if resultAttempts != 1 {
  t.Fatalf("expected one terminal result attempt after credential revocation, got %d", resultAttempts)
 }
 if heartbeatCount != 1 {
  t.Fatalf("expected one heartbeat after discarding revoked command, got %d", heartbeatCount)
 }
 if a.state.Pending != nil {
  t.Fatalf("revoked command remained pending: %#v", a.state.Pending)
 }
 if !a.state.done(commandID) {
  t.Fatal("revoked command was not recorded in the local completion journal")
 }
 if len(systemd.calls) != 0 {
  t.Fatalf("revoked command was executed again: %v", systemd.calls)
 }
 persisted, err := loadState(cfg.StatePath)
 if err != nil {
  t.Fatal(err)
 }
 if persisted.Pending != nil || !persisted.done(commandID) {
  t.Fatalf("revoked command cleanup was not persisted: %#v", persisted)
 }
}


func TestAgentClearsExecutedPendingCommandAfterBackendConflict(t *testing.T) {
 serverID := "123e4567-e89b-42d3-a456-426614174000"
 commandID := "123e4567-e89b-42d3-a456-426614174001"
 resultAttempts := 0
 heartbeatAttempts := 0
 server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
  if strings.HasSuffix(r.URL.Path, "/result") {
   resultAttempts++
   http.Error(w, "command is already in a conflicting terminal state", http.StatusConflict)
   return
  }
  if strings.HasSuffix(r.URL.Path, "/heartbeat") {
   heartbeatAttempts++
   w.WriteHeader(http.StatusOK)
   _, _ = w.Write([]byte("{}"))
   return
  }
  t.Errorf("unexpected API path %s", r.URL.Path)
  http.NotFound(w, r)
 }))
 defer server.Close()

 cfg := Config{
  APIBaseURL: server.URL,
  AgentCredential: "psza_" + strings.Repeat("A", 43),
  CommunityServerID: serverID,
  StatePath: filepath.Join(t.TempDir(), "state", "agent.json"),
 }
 generation := "123e4567-e89b-42d3-a456-426614174002"
 systemd := &fakeSystemd{state: "running", invocation: "invocation-2"}
 a := &Agent{
  cfg: cfg,
  client: newClient(cfg),
  systemd: systemd,
  state: State{
   Generation: generation,
   InvocationID: "invocation-2",
   Pending: &PendingCommand{
    Command: Command{
     CommandID: commandID,
     CommunityServerID: serverID,
     Operation: "server.restart",
     ExpiresAt: time.Now().Add(time.Minute),
     Parameters: map[string]any{},
     ProtocolVersion: 1,
    },
    Generation: generation,
    Phase: "executed",
    ExpectedInvocationID: "invocation-2",
   },
  },
 }

 if err := a.processPending(context.Background()); err != nil {
  t.Fatal(err)
 }
 if resultAttempts != 1 {
  t.Fatalf("expected one terminal result attempt after Backend conflict, got %d", resultAttempts)
 }
 if heartbeatAttempts != 1 {
  t.Fatalf("expected one heartbeat after discarding conflicted command, got %d", heartbeatAttempts)
 }
 if a.state.Pending != nil || !a.state.done(commandID) {
  t.Fatalf("conflicted command was not cleared and journaled: %#v", a.state)
 }
 if len(systemd.calls) != 0 {
  t.Fatalf("conflicted command was executed again: %v", systemd.calls)
 }
 persisted, err := loadState(cfg.StatePath)
 if err != nil {
  t.Fatal(err)
 }
 if persisted.Pending != nil || !persisted.done(commandID) {
  t.Fatalf("conflict cleanup was not persisted: %#v", persisted)
 }
}


func TestAgentDoesNotExecuteAcceptedCommandAfterBackendExpiryConflict(t *testing.T) {
 serverID := "123e4567-e89b-42d3-a456-426614174000"
 commandID := "123e4567-e89b-42d3-a456-426614174001"
 resultAttempts := 0
 heartbeatAttempts := 0
 server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
  switch {
  case strings.HasSuffix(r.URL.Path, "/result"):
   resultAttempts++
   // The Backend has authoritatively expired the accepted command.
   http.Error(w, "command expired before execution could start", http.StatusConflict)
  case strings.HasSuffix(r.URL.Path, "/heartbeat"):
   heartbeatAttempts++
   w.WriteHeader(http.StatusOK)
   _, _ = w.Write([]byte("{}"))
  default:
   t.Errorf("unexpected API path %s", r.URL.Path)
   http.NotFound(w, r)
  }
 }))
 defer server.Close()

 cfg := Config{
  APIBaseURL: server.URL,
  AgentCredential: "psza_" + strings.Repeat("A", 43),
  CommunityServerID: serverID,
  StatePath: filepath.Join(t.TempDir(), "state", "agent.json"),
 }
 generation := "123e4567-e89b-42d3-a456-426614174002"
 systemd := &fakeSystemd{state: "running", invocation: "invocation-1"}
 a := &Agent{
  cfg: cfg,
  client: newClient(cfg),
  systemd: systemd,
  state: State{
   Generation: generation,
   InvocationID: "invocation-1",
   Pending: &PendingCommand{
    Command: Command{
     CommandID: commandID,
     CommunityServerID: serverID,
     Operation: "server.restart",
     ExpiresAt: time.Now().Add(-time.Minute),
     Parameters: map[string]any{},
     ProtocolVersion: 1,
    },
    Generation: generation,
    Phase: "accepted",
   },
  },
 }

 if err := a.processPending(context.Background()); err != nil {
  t.Fatal(err)
 }
 if resultAttempts != 1 {
  t.Fatalf("expected one Backend running-result attempt, got %d", resultAttempts)
 }
 if heartbeatAttempts != 1 {
  t.Fatalf("expected one heartbeat after clearing expired command, got %d", heartbeatAttempts)
 }
 if len(systemd.calls) != 0 {
  t.Fatalf("expired command was executed: %v", systemd.calls)
 }
 if a.state.Pending != nil || !a.state.done(commandID) {
  t.Fatalf("expired command was not cleared and journaled: %#v", a.state)
 }
 persisted, err := loadState(cfg.StatePath)
 if err != nil {
  t.Fatal(err)
 }
 if persisted.Pending != nil || !persisted.done(commandID) {
  t.Fatalf("expired command cleanup was not persisted: %#v", persisted)
 }
}
