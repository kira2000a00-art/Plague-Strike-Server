package agent

import (
 "context"
 "encoding/json"
 "net/http"
 "net/http/httptest"
 "os"
 "path/filepath"
 "strings"
 "testing"
 "time"
)

func testConfig()Config{return Config{APIBaseURL:"https://api.example.test",AgentCredential:"psza_"+strings.Repeat("A",43),CommunityServerID:"123e4567-e89b-42d3-a456-426614174000",SystemdUnit:"psz-dedicated-server.service"}}
func TestConfigRejectsUnsafeValues(t *testing.T){
 cases:=[]func(*Config){func(c *Config){c.APIBaseURL="http://api.example.test"},func(c *Config){c.APIBaseURL="https://user:pass@api.example.test"},func(c *Config){c.APIBaseURL="https://api.example.test/path"},func(c *Config){c.AgentCredential="bad"},func(c *Config){c.SystemdUnit="bad.service;id"}}
 for _,mutate:=range cases{c:=testConfig();mutate(&c);if c.Validate()==nil{t.Fatal("unsafe config accepted")}}
}
func TestConfigRejectsCommandsOutsideSudoersAllowlist(t *testing.T){c:=testConfig();c.SystemdUnit="another.service";if c.Validate()==nil{t.Fatal("unapproved unit accepted")};c=testConfig();c.SystemctlPath="/bin/sh";if c.Validate()==nil{t.Fatal("unapproved executable accepted")};c=testConfig();c.StatePath="/tmp/agent-state.json";if c.Validate()==nil{t.Fatal("unapproved state path accepted")}}
func TestConfigDefaults(t *testing.T){c:=testConfig();if e:=c.Validate();e!=nil{t.Fatal(e)};if c.HeartbeatSeconds!=15||c.PollSeconds!=3||c.StatePath!="/var/lib/psz-community-agent/state.json"{t.Fatalf("unexpected defaults: %+v",c)}}
func TestConfigRejectsInsecureFileMode(t *testing.T){p:=filepath.Join(t.TempDir(),"config.json");b,_:=json.Marshal(testConfig());if e:=os.WriteFile(p,b,0644);e!=nil{t.Fatal(e)};if _,e:=LoadConfig(p);e==nil{t.Fatal("world-readable config accepted")}}
func TestConfigAndStateRejectSymlinkFiles(t *testing.T) {
 dir := t.TempDir()
 configTarget := filepath.Join(dir, "config-target.json")
 configLink := filepath.Join(dir, "config-link.json")
 configBytes, err := json.Marshal(testConfig())
 if err != nil { t.Fatal(err) }
 if err := os.WriteFile(configTarget, configBytes, 0600); err != nil { t.Fatal(err) }
 if err := os.Symlink(configTarget, configLink); err != nil { t.Fatal(err) }
 if _, err := LoadConfig(configLink); err == nil {
  t.Fatal("symlinked config file accepted")
 }

 stateTarget := filepath.Join(dir, "state-target.json")
 stateLink := filepath.Join(dir, "state-link.json")
 if err := os.WriteFile(stateTarget, []byte("{}"), 0600); err != nil { t.Fatal(err) }
 if err := os.Symlink(stateTarget, stateLink); err != nil { t.Fatal(err) }
 if _, err := loadState(stateLink); err == nil {
  t.Fatal("symlinked state file accepted")
 }
}

func TestStateRejectsInsecureFileMode(t *testing.T) {
 p := filepath.Join(t.TempDir(), "state.json")
 if err := os.WriteFile(p, []byte("{}"), 0644); err != nil { t.Fatal(err) }
 if _, err := loadState(p); err == nil {
  t.Fatal("world-readable state file accepted")
 }
}

func TestStateIsAtomicAndPrivate(t *testing.T){
 p:=filepath.Join(t.TempDir(),"state","state.json");s:=State{Sequence:12,Generation:"123e4567-e89b-42d3-a456-426614174000",Completed:[]string{"cmd-1"}}
 if e:=saveState(p,s);e!=nil{t.Fatal(e)};got,e:=loadState(p);if e!=nil{t.Fatal(e)};if got.Sequence!=12||len(got.Completed)!=1{t.Fatalf("state mismatch: %+v",got)}
 fi,e:=os.Stat(p);if e!=nil{t.Fatal(e)};if fi.Mode().Perm()!=0600{t.Fatalf("mode %o",fi.Mode().Perm())}
}

func TestPendingCommandPhaseSurvivesAgentRestart(t *testing.T) {
 p:=filepath.Join(t.TempDir(),"state","state.json")
 s:=State{Sequence:7,Generation:"123e4567-e89b-42d3-a456-426614174000",Pending:&PendingCommand{
  Command:Command{CommandID:"123e4567-e89b-42d3-a456-426614174001",CommunityServerID:"123e4567-e89b-42d3-a456-426614174000",Operation:"server.restart",ExpiresAt:time.Date(2030,1,1,0,0,0,0,time.UTC),Parameters:map[string]any{},ProtocolVersion:1},
  Generation:"123e4567-e89b-42d3-a456-426614174000",Phase:"executing",
 }}
 if e:=saveState(p,s);e!=nil{t.Fatal(e)}
 got,e:=loadState(p);if e!=nil{t.Fatal(e)}
 if got.Pending==nil||got.Pending.Phase!="executing"||got.Pending.Command.Operation!="server.restart"{t.Fatalf("pending command not restored: %+v",got.Pending)}
}


type recoverySystemd struct { executeCalls int }
func (s *recoverySystemd) inspect(context.Context) (string, string, error) {
 return "running", "new-invocation", nil
}
func (s *recoverySystemd) execute(context.Context, string) error {
 s.executeCalls++
 return nil
}

func TestInterruptedExecutionIsFencedAfterServerRestart(t *testing.T) {
 const serverID = "123e4567-e89b-42d3-a456-426614174000"
 const commandID = "123e4567-e89b-42d3-a456-426614174001"
 const oldGeneration = "123e4567-e89b-42d3-a456-426614174002"
 var resultPayload map[string]any
 var heartbeatPayload map[string]any
 api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
  if r.Method != http.MethodPost { t.Errorf("method = %s, want POST", r.Method) }
  defer r.Body.Close()
  var payload map[string]any
  if err := json.NewDecoder(r.Body).Decode(&payload); err != nil { t.Errorf("decode request: %v", err); w.WriteHeader(http.StatusBadRequest); return }
  switch {
  case strings.HasSuffix(r.URL.Path, "/result"):
   resultPayload = payload
  case strings.HasSuffix(r.URL.Path, "/heartbeat"):
   heartbeatPayload = payload
  default:
   t.Errorf("unexpected API path %s", r.URL.Path)
   w.WriteHeader(http.StatusNotFound)
   return
  }
  w.WriteHeader(http.StatusOK)
 }))
 defer api.Close()

 systemd := &recoverySystemd{}
 statePath := filepath.Join(t.TempDir(), "state", "state.json")
 a := &Agent{
  cfg: Config{StatePath: statePath, CommunityServerID: serverID},
  client: &Client{base: api.URL, token: "test-token", http: api.Client()},
  systemd: systemd,
  state: State{
   Generation: oldGeneration,
   InvocationID: "old-invocation",
   Pending: &PendingCommand{
    Command: Command{CommandID: commandID, CommunityServerID: serverID, Operation: "server.restart", ProtocolVersion: 1},
    Generation: oldGeneration,
    Phase: "executing",
   },
  },
 }

 if err := a.processPending(context.Background()); err != nil { t.Fatalf("recover interrupted command: %v", err) }
 if systemd.executeCalls != 0 { t.Fatalf("interrupted operation executed again %d times", systemd.executeCalls) }
 if a.state.Pending != nil || !a.state.done(commandID) { t.Fatal("recovered command was not finalized in local journal") }
 if resultPayload != nil {
  t.Fatalf("stale command result was reported after server restart: %#v", resultPayload)
 }
 if heartbeatPayload["processGeneration"] == nil || heartbeatPayload["processGeneration"] == oldGeneration {
  t.Fatalf("heartbeat did not publish a new process generation: %#v", heartbeatPayload)
 }
}
