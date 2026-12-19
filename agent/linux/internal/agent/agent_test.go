package agent

import (
 "encoding/json"
 "os"
 "path/filepath"
 "strings"
 "testing"
)

func testConfig()Config{return Config{APIBaseURL:"https://api.example.test",AgentCredential:"psza_"+strings.Repeat("A",43),CommunityServerID:"123e4567-e89b-42d3-a456-426614174000",SystemdUnit:"psz-dedicated-server.service"}}
func TestConfigRejectsUnsafeValues(t *testing.T){
 cases:=[]func(*Config){func(c *Config){c.APIBaseURL="http://api.example.test"},func(c *Config){c.APIBaseURL="https://user:pass@api.example.test"},func(c *Config){c.APIBaseURL="https://api.example.test/path"},func(c *Config){c.AgentCredential="bad"},func(c *Config){c.SystemdUnit="bad.service;id"}}
 for _,mutate:=range cases{c:=testConfig();mutate(&c);if c.Validate()==nil{t.Fatal("unsafe config accepted")}}
}
func TestConfigRejectsCommandsOutsideSudoersAllowlist(t *testing.T){c:=testConfig();c.SystemdUnit="another.service";if c.Validate()==nil{t.Fatal("unapproved unit accepted")};c=testConfig();c.SystemctlPath="/bin/sh";if c.Validate()==nil{t.Fatal("unapproved executable accepted")}}\nfunc TestConfigDefaults(t *testing.T){c:=testConfig();if e:=c.Validate();e!=nil{t.Fatal(e)};if c.HeartbeatSeconds!=15||c.PollSeconds!=3||c.StatePath!="/var/lib/psz-community-agent/state.json"{t.Fatalf("unexpected defaults: %+v",c)}}
func TestConfigRejectsInsecureFileMode(t *testing.T){p:=filepath.Join(t.TempDir(),"config.json");b,_:=json.Marshal(testConfig());if e:=os.WriteFile(p,b,0644);e!=nil{t.Fatal(e)};if _,e:=LoadConfig(p);e==nil{t.Fatal("world-readable config accepted")}}
func TestStateIsAtomicAndPrivate(t *testing.T){
 p:=filepath.Join(t.TempDir(),"state","state.json");s:=State{Sequence:12,Generation:"123e4567-e89b-42d3-a456-426614174000",Completed:[]string{"cmd-1"}}
 if e:=saveState(p,s);e!=nil{t.Fatal(e)};got,e:=loadState(p);if e!=nil{t.Fatal(e)};if got.Sequence!=12||len(got.Completed)!=1{t.Fatalf("state mismatch: %+v",got)}
 fi,e:=os.Stat(p);if e!=nil{t.Fatal(e)};if fi.Mode().Perm()!=0600{t.Fatalf("mode %o",fi.Mode().Perm())}
}
