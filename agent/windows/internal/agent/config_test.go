package agent
import ("testing";"strings";"os";"path/filepath")
func validConfig()Config{return Config{APIBaseURL:"https://api.example.test",AgentCredential:"psza_"+strings.Repeat("A",43),CommunityServerID:"123e4567-e89b-42d3-a456-426614174000"}}
func TestConfigDefaultsAndValidation(t *testing.T){c:=validConfig();if err:=c.Validate();err!=nil{t.Fatal(err)};if c.ServiceName!="PlagueStrikeDedicatedServer"||c.StatePath!="C:\\ProgramData\\PlagueStrike\\Agent\\State\\state.json"||c.HeartbeatSeconds!=15||c.PollSeconds!=3{t.Fatalf("defaults not applied: %#v",c)}}
func TestConfigRejectsUnsafeValues(t *testing.T){cases:=[]func(*Config){func(c *Config){c.APIBaseURL="http://api.example.test"},func(c *Config){c.APIBaseURL="https://user@api.example.test"},func(c *Config){c.APIBaseURL="https://api.example.test?"},func(c *Config){c.APIBaseURL="https://api.example.test#"},func(c *Config){c.ServiceName="other-service"},func(c *Config){c.SCPath="C:\\Temp\\sc.exe"},func(c *Config){c.StatePath="C:\\Temp\\state.json"},func(c *Config){c.HeartbeatSeconds=1},func(c *Config){c.AgentCredential="bad"}};for i,mutate:=range cases{c:=validConfig();mutate(&c);if err:=c.Validate();err==nil{t.Fatalf("case %d unexpectedly accepted",i)}}}

func TestLoadConfigRejectsOversizedFile(t *testing.T) {
 path := filepath.Join(t.TempDir(), "config.json")
 content := `{"apiBaseUrl":"https://api.example.test","agentCredential":"psza_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","communityServerId":"123e4567-e89b-42d3-a456-426614174000"}` + strings.Repeat(" ", 64*1024)
 if err := os.WriteFile(path, []byte(content), 0600); err != nil { t.Fatal(err) }
 if _, err := LoadConfig(path); err == nil { t.Fatal("expected oversized config rejection") }
}
