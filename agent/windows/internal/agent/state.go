package agent
import("crypto/rand";"encoding/hex";"encoding/json";"errors";"os";"path/filepath";"strings")
type Pending struct{Command Command `json:"command"`;Generation string `json:"generation"`;Phase string `json:"phase"`;Reason string `json:"reason,omitempty"`;ErrorCode string `json:"errorCode,omitempty"`}
type State struct{Sequence uint64 `json:"sequence"`;Generation string `json:"processGeneration"`;Completed []string `json:"completedCommands"`;Pending *Pending `json:"pendingCommand,omitempty"`}
func newUUID()(string,error){b:=make([]byte,16);if _,e:=rand.Read(b);e!=nil{return "",e};b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;h:=hex.EncodeToString(b);return h[:8]+"-"+h[8:12]+"-"+h[12:16]+"-"+h[16:20]+"-"+h[20:],nil}
func loadState(p string)(State,error){var s State;b,e:=os.ReadFile(p);if errors.Is(e,os.ErrNotExist){return s,nil};if e!=nil{return s,e};if len(b)>128*1024{return s,errors.New("state file too large")};if e=json.Unmarshal(b,&s);e!=nil{return s,e};if len(s.Completed)>500{s.Completed=s.Completed[len(s.Completed)-500:]};return s,nil}
func saveState(p string,s State)error{if len(s.Completed)>500{s.Completed=s.Completed[len(s.Completed)-500:]};b,e:=json.Marshal(s);if e!=nil{return e};dir:=filepath.Dir(p);if e=os.MkdirAll(dir,0700);e!=nil{return e};f,e:=os.CreateTemp(dir,".state-*.tmp");if e!=nil{return e};tmp:=f.Name();defer os.Remove(tmp);if _,e=f.Write(b);e!=nil{f.Close();return e};if e=f.Sync();e!=nil{f.Close();return e};if e=f.Close();e!=nil{return e};return os.Rename(tmp,p)}
func(s State)done(id string)bool{for _,v:=range s.Completed{if strings.EqualFold(v,id){return true}};return false}
func(s *State)mark(id string){if s.done(id){return};s.Completed=append(s.Completed,id);if len(s.Completed)>500{s.Completed=s.Completed[len(s.Completed)-500:]}}
