package agent

import (
 "context"
 "errors"
 "encoding/json"
 "net/http"
 "net/http/httptest"
 "path/filepath"
 "strings"
 "sync"
 "testing"
 "time"
)

type fakeSystemd struct { mu sync.Mutex; state, invocation string; calls []string; executeErr error }
func(f *fakeSystemd)inspect(context.Context)(string,string,error){f.mu.Lock();defer f.mu.Unlock();return f.state,f.invocation,nil}
func(f *fakeSystemd)execute(_ context.Context,op string)error{f.mu.Lock();defer f.mu.Unlock();f.calls=append(f.calls,op);if op=="server.restart"{f.invocation="invocation-2";f.state="running"};if op=="server.start"{f.invocation="invocation-2";f.state="running"};if op=="server.stop"{f.state="stopped"};return f.executeErr}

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
   state:=body["state"].(string)
   resultStates=append(resultStates,state)
   if state=="executing"{w.Header().Set("Content-Type","application/json");_=json.NewEncoder(w).Encode(map[string]string{"status":"accepted"});return}
   w.WriteHeader(http.StatusOK)
  default:t.Errorf("unexpected API path %s",r.URL.Path);http.NotFound(w,r)
  }
 }))
 defer server.Close()
 cfg:=Config{APIBaseURL:server.URL,AgentCredential:"psza_"+strings.Repeat("A",43),CommunityServerID:serverID,StatePath:filepath.Join(t.TempDir(),"state","agent.json")}
 systemd:=&fakeSystemd{state:"running",invocation:"invocation-1"}
 a:=&Agent{cfg:cfg,client:newClient(cfg),systemd:systemd}
 if e:=a.poll(context.Background());e!=nil{t.Fatal(e)}
 if len(ackStates)!=1||ackStates[0]!="accepted"{t.Fatalf("ack states: %v",ackStates)}
 if len(resultStates)!=3||resultStates[0]!="running"||resultStates[1]!="executing"||resultStates[2]!="succeeded"{t.Fatalf("result states: %v",resultStates)}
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
 systemd:=&fakeSystemd{state:"running",invocation:"invocation-2"}
 a:=&Agent{cfg:cfg,client:newClient(cfg),systemd:systemd,state:State{Generation:oldGeneration,InvocationID:"invocation-1",Pending:&PendingCommand{
  Command:Command{CommandID:commandID,CommunityServerID:serverID,Operation:"server.restart",ExpiresAt:time.Now().Add(time.Minute),Parameters:map[string]any{},ProtocolVersion:1},
  Generation:oldGeneration,Phase:"executing",
 }}}
 if e:=a.processPending(context.Background());e!=nil{t.Fatal(e)}
 if len(systemd.calls)!=0{t.Fatalf("interrupted operation was re-executed: %v",systemd.calls)}
 if a.state.Pending!=nil{t.Fatal("interrupted pending command was not cleared")}
 if resultBody["state"]!="execution_indeterminate"||resultBody["resultCode"]!="execution_indeterminate"{t.Fatalf("unexpected recovery result: %#v",resultBody)}
}


  
func TestSystemdCommandErrorIsReportedAsExecutionIndeterminate(t *testing.T) {
 serverID := "123e4567-e89b-42d3-a456-426614174000"
 commandID := "123e4567-e89b-42d3-a456-426614174001"
 var resultBody map[string]any
 server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
  switch {
  case strings.HasSuffix(r.URL.Path, "/result"):
   _ = json.NewDecoder(r.Body).Decode(&resultBody)
   if resultBody["state"] == "executing" {
    w.Header().Set("Content-Type", "application/json")
    _ = json.NewEncoder(w).Encode(map[string]string{"status": "accepted"})
    return
   }
   w.WriteHeader(http.StatusOK)
  case r.URL.Path == "/v1/community-agent/heartbeat":
   w.WriteHeader(http.StatusOK)
  default:
   http.NotFound(w, r)
  }
 }))
 defer server.Close()
 cfg := Config{APIBaseURL: server.URL, AgentCredential: "psza_" + strings.Repeat("A", 43), CommunityServerID: serverID, StatePath: filepath.Join(t.TempDir(), "state", "agent.json")}
 systemd := &fakeSystemd{state: "running", invocation: "invocation-2", executeErr: errors.New("systemctl timed out after applying restart")}
 a := &Agent{cfg: cfg, client: newClient(cfg), systemd: systemd, state: State{
  Generation: "123e4567-e89b-42d3-a456-426614174002",
  Pending: &PendingCommand{
   Command: Command{CommandID: commandID, CommunityServerID: serverID, Operation: "server.restart", ExpiresAt: time.Now().Add(time.Minute), Parameters: map[string]any{}, ProtocolVersion: 1},
   Generation: "123e4567-e89b-42d3-a456-426614174002",
   Phase: "running",
  },
 }}
 if err := a.processPending(context.Background()); err != nil { t.Fatal(err) }
 if len(systemd.calls) != 1 { t.Fatalf("systemd calls = %v, want one attempted restart", systemd.calls) }
 if resultBody["state"] != "execution_indeterminate" || resultBody["resultCode"] != "execution_indeterminate" {
  t.Fatalf("ambiguous systemd error was not retained: %#v", resultBody)
 }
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
  state: State{Generation: "123e4567-e89b-42d3-a456-426614174002", Pending: &PendingCommand{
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
    // Backend already committed the boundary before an older local state.json was restored.
    _ = json.NewEncoder(w).Encode(map[string]string{"status": "duplicate"})
    return
   }
   if state == "execution_indeterminate" {
    _ = json.NewEncoder(w).Encode(map[string]string{"status": "accepted"})
    return
   }
   t.Errorf("unexpected result state %q", state)
   w.WriteHeader(http.StatusConflict)
  case strings.HasSuffix(r.URL.Path, "/heartbeat"):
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
     ExpiresAt: time.Now().Add(time.Minute),
     Parameters: map[string]any{},
     ProtocolVersion: 1,
    },
    Generation: generation,
    Phase: "running",
   },
  },
 }

 if err := a.processPending(context.Background()); err != nil {
  t.Fatalf("recover stale running journal: %v", err)
 }
 if len(systemd.calls) != 0 {
  t.Fatalf("duplicate execution boundary replayed systemd operation: %v", systemd.calls)
 }
 if len(resultStates) != 2 || resultStates[0] != "executing" || resultStates[1] != "execution_indeterminate" {
  t.Fatalf("result states = %v, want [executing execution_indeterminate]", resultStates)
 }
 if a.state.Pending != nil || !a.state.done(commandID) {
  t.Fatal("indeterminate command was not finalized in local journal")
 }
}
