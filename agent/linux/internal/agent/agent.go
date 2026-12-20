package agent

import (
 "bytes"
 "context"
 "crypto/rand"
 "crypto/tls"
 "encoding/hex"
 "encoding/json"
 "errors"
 "fmt"
 "io"
 "net/http"
 "net/url"
 "os"
 "os/exec"
 "path/filepath"
 "regexp"
 "strings"
 "syscall"
 "time"
)

const Version = "0.1.0"
var (
 tokenRE=regexp.MustCompile("^psza_[A-Za-z0-9_-]{43}$")
 uuidRE=regexp.MustCompile("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$")
 unitRE=regexp.MustCompile("^[A-Za-z0-9_.@:-]{1,128}\\.service$")
)

type Config struct {
 APIBaseURL string `json:"apiBaseUrl"`
 AgentCredential string `json:"agentCredential"`
 CommunityServerID string `json:"communityServerId"`
 SystemdUnit string `json:"systemdUnit"`
 SystemctlPath string `json:"systemctlPath"`
 SudoPath string `json:"sudoPath"`
 StatePath string `json:"statePath"`
 HeartbeatSeconds int `json:"heartbeatSeconds"`
 PollSeconds int `json:"pollSeconds"`
}
func LoadConfig(path string)(Config,error){
 var c Config
 fi,e:=os.Lstat(path); if e!=nil{return c,fmt.Errorf("inspect config: %w",e)}
 st,ok:=fi.Sys().(*syscall.Stat_t)
 if !fi.Mode().IsRegular()||fi.Mode()&os.ModeSymlink!=0||fi.Mode().Perm()!=0600||!ok||int(st.Uid)!=os.Getuid(){return c,errors.New("config must be a regular file owned by Agent user with mode 0600")}
 f,e:=os.Open(path);if e!=nil{return c,e};defer f.Close()
 d:=json.NewDecoder(f);d.DisallowUnknownFields()
 if e=d.Decode(&c);e!=nil{return c,fmt.Errorf("parse config: %w",e)}
 var extra any;if e=d.Decode(&extra);e!=io.EOF{return c,errors.New("config must contain one JSON object")}
 if e=c.Validate();e!=nil{return c,e};return c,nil
}
func(c *Config)Validate()error{
 u,e:=url.Parse(c.APIBaseURL)
 if e!=nil||u.Scheme!="https"||u.Host==""||u.User!=nil||u.RawQuery!=""||u.Fragment!=""||(u.Path!=""&&u.Path!="/"){return errors.New("apiBaseUrl must be an HTTPS origin")}
 if !tokenRE.MatchString(c.AgentCredential)||!uuidRE.MatchString(c.CommunityServerID){return errors.New("invalid Agent credential or community server ID")}
 if !unitRE.MatchString(c.SystemdUnit)||c.SystemdUnit!="psz-dedicated-server.service"{return errors.New("systemdUnit must match the fixed sudoers allowlist")}
 if c.SystemctlPath==""{c.SystemctlPath="/usr/bin/systemctl"};if c.SudoPath==""{c.SudoPath="/usr/bin/sudo"};if c.SystemctlPath!="/usr/bin/systemctl"||c.SudoPath!="/usr/bin/sudo"{return errors.New("systemctl and sudo paths are fixed by the installed sudoers policy")}
 if c.StatePath==""{c.StatePath="/var/lib/psz-community-agent/state.json"};if c.StatePath!="/var/lib/psz-community-agent/state.json"{return errors.New("statePath is fixed to the Agent service data directory")}
 if c.HeartbeatSeconds==0{c.HeartbeatSeconds=15};if c.PollSeconds==0{c.PollSeconds=3}
 if c.HeartbeatSeconds<10||c.HeartbeatSeconds>60||c.PollSeconds<2||c.PollSeconds>30{return errors.New("heartbeat or poll interval outside safe bounds")}
 return nil
}

type State struct{Sequence uint64 `json:"sequence"`;InvocationID string `json:"systemdInvocationId"`;Generation string `json:"processGeneration"`;Completed []string `json:"completedCommands"`;Pending *PendingCommand `json:"pendingCommand,omitempty"`}
func uuid() (string,error){b:=make([]byte,16);if _,e:=rand.Read(b);e!=nil{return "",e};b[6]=(b[6]&15)|64;b[8]=(b[8]&63)|128;h:=hex.EncodeToString(b);return h[:8]+"-"+h[8:12]+"-"+h[12:16]+"-"+h[16:20]+"-"+h[20:],nil}
func loadState(p string)(State,error){
 var s State;fi,e:=os.Lstat(p)
 if e==nil{st,ok:=fi.Sys().(*syscall.Stat_t);if !fi.Mode().IsRegular()||fi.Mode()&os.ModeSymlink!=0||fi.Mode().Perm()!=0600||!ok||int(st.Uid)!=os.Getuid(){return s,errors.New("unsafe state file permissions or owner")}}
 if e!=nil&&!errors.Is(e,os.ErrNotExist){return s,e};b,e:=os.ReadFile(p);if errors.Is(e,os.ErrNotExist){return s,nil};if e!=nil{return s,e};if len(b)>128*1024{return s,errors.New("state file too large")}
 if e=json.Unmarshal(b,&s);e!=nil{return s,e};if len(s.Completed)>500{s.Completed=s.Completed[len(s.Completed)-500:]};return s,nil
}
func saveState(p string,s State)error{
 if len(s.Completed)>500{s.Completed=s.Completed[len(s.Completed)-500:]};b,e:=json.Marshal(s);if e!=nil{return e}
 dir:=filepath.Dir(p);if e=os.MkdirAll(dir,0700);e!=nil{return e};f,e:=os.CreateTemp(dir,".state-*.tmp");if e!=nil{return e};tmp:=f.Name();defer os.Remove(tmp)
 if e=f.Chmod(0600);e!=nil{f.Close();return e};if _,e=f.Write(b);e!=nil{f.Close();return e};if e=f.Sync();e!=nil{f.Close();return e};if e=f.Close();e!=nil{return e}
 if e=os.Rename(tmp,p);e!=nil{return e}
 d,e:=os.Open(dir);if e!=nil{return fmt.Errorf("open state directory for sync: %w",e)}
 if e=d.Sync();e!=nil{_ = d.Close();return fmt.Errorf("sync state directory: %w",e)}
 if e=d.Close();e!=nil{return fmt.Errorf("close state directory: %w",e)}
 return nil
}
func(s State)done(id string)bool{for _,v:=range s.Completed{if strings.EqualFold(v,id){return true}};return false}
func(s *State)mark(id string){if s.done(id){return};s.Completed=append(s.Completed,id);if len(s.Completed)>500{s.Completed=s.Completed[len(s.Completed)-500:]}}

type Client struct{base,token string;http *http.Client}
func newClient(c Config)*Client{return &Client{strings.TrimRight(c.APIBaseURL,"/"),c.AgentCredential,&http.Client{Timeout:10*time.Second,Transport:&http.Transport{TLSClientConfig:&tls.Config{MinVersion:tls.VersionTLS12}},CheckRedirect:func(*http.Request,[]*http.Request)error{return http.ErrUseLastResponse}}}}
type HTTPStatusError struct{Code int}
func(e *HTTPStatusError)Error()string{return fmt.Sprintf("backend returned HTTP %d",e.Code)}
func terminalCommandError(err error)bool{var status *HTTPStatusError;return errors.As(err,&status)&&(status.Code==404||status.Code==409)}
func(c *Client)post(ctx context.Context,path string,in,out any)error{
 b,e:=json.Marshal(in);if e!=nil{return e};r,e:=http.NewRequestWithContext(ctx,"POST",c.base+path,bytes.NewReader(b));if e!=nil{return e}
 r.Header.Set("Content-Type","application/json");r.Header.Set("Authorization","Bearer "+c.token)
 resp,e:=c.http.Do(r);if e!=nil{return errors.New("backend request failed")};defer resp.Body.Close()
 data,e:=io.ReadAll(io.LimitReader(resp.Body,1024*1024+1));if e!=nil||len(data)>1024*1024{return errors.New("invalid or oversized backend response")}
 if resp.StatusCode<200||resp.StatusCode>=300{return &HTTPStatusError{Code:resp.StatusCode}}
 if out!=nil{if e=json.Unmarshal(data,out);e!=nil{return errors.New("invalid backend JSON")}};return nil
}
type Heartbeat struct{ProtocolVersion int `json:"protocolVersion"`;AgentVersion string `json:"agentVersion"`;ProcessGeneration string `json:"processGeneration"`;Sequence uint64 `json:"sequence"`;ServerProcessState string `json:"serverProcessState"`}
type Command struct{CommandID string `json:"commandId"`;CommunityServerID string `json:"communityServerId"`;Operation string `json:"operation"`;ExpiresAt time.Time `json:"expiresAt"`;Parameters map[string]any `json:"parameters"`;ProtocolVersion int `json:"protocolVersion"`}
type PendingCommand struct{Command Command `json:"command"`;Generation string `json:"generation"`;Phase string `json:"phase"`;ExpectedInvocationID string `json:"expectedInvocationId,omitempty"`;Reason string `json:"reason,omitempty"`;ErrorCode string `json:"errorCode,omitempty"`}
func(c *Client)heartbeat(ctx context.Context,h Heartbeat)error{return c.post(ctx,"/v1/community-agent/heartbeat",h,nil)}
func(c *Client)poll(ctx context.Context,g string)([]Command,error){var x struct{Commands []Command `json:"commands"`};e:=c.post(ctx,"/v1/community-agent/commands/poll",map[string]any{"protocolVersion":1,"processGeneration":g},&x);return x.Commands,e}
func(c *Client)ack(ctx context.Context,id,g,state,reason string)error{x:=map[string]any{"processGeneration":g,"state":state};if reason!=""{x["reasonCode"]=reason};return c.post(ctx,"/v1/community-agent/commands/"+id+"/ack",x,nil)}
func(c *Client)result(ctx context.Context,id,g,state,code,msg string)error{x:=map[string]any{"processGeneration":g,"state":state};if code!=""{x["resultCode"]=code};if msg!=""{x["safeMessage"]=msg};return c.post(ctx,"/v1/community-agent/commands/"+id+"/result",x,nil)}

type Systemd struct{cfg Config}
func(s Systemd)run(ctx context.Context,args ...string)(string,error){a:=append([]string{"-n",s.cfg.SystemctlPath},args...);cmd:=exec.CommandContext(ctx,s.cfg.SudoPath,a...);out,e:=cmd.Output();if e!=nil{return "",errors.New("systemd operation failed")};return strings.TrimSpace(string(out)),nil}
func(s Systemd)inspect(ctx context.Context)(string,string,error){
 active,e:=s.run(ctx,"show","-p","ActiveState","--value",s.cfg.SystemdUnit);if e!=nil{return "unknown","",e}
 inv,e:=s.run(ctx,"show","-p","InvocationID","--value",s.cfg.SystemdUnit);if e!=nil{return "unknown","",e}
 state:=map[string]string{"active":"running","activating":"starting","deactivating":"stopping","inactive":"stopped","failed":"failed"}[active];if state==""{state="unknown"};return state,inv,nil
}
func(s Systemd)execute(ctx context.Context,op string)error{if op!="server.start"&&op!="server.stop"&&op!="server.restart"{return errors.New("unsupported operation")};ctx,cancel:=context.WithTimeout(ctx,90*time.Second);defer cancel();_,e:=s.run(ctx,strings.TrimPrefix(op,"server."),s.cfg.SystemdUnit);return e}

type SystemdController interface{inspect(context.Context)(string,string,error);execute(context.Context,string)error}
type Agent struct{cfg Config;client *Client;systemd SystemdController;state State}
func New(c Config)(*Agent,error){s,e:=loadState(c.StatePath);if e!=nil{return nil,e};return &Agent{c,newClient(c),Systemd{c},s},nil}
func(a *Agent)save()error{return saveState(a.cfg.StatePath,a.state)}
func(a *Agent)generation(ctx context.Context)(string,string,error){
 ps,inv,e:=a.systemd.inspect(ctx);if e!=nil{return "unknown",a.state.Generation,e}
 if ps=="running"&&inv!=""&&inv!=a.state.InvocationID{g,x:=uuid();if x!=nil{return "unknown","",x};a.state.InvocationID=inv;a.state.Generation=g}
 if a.state.Generation==""{g,x:=uuid();if x!=nil{return "unknown","",x};a.state.Generation=g};return ps,a.state.Generation,nil
}
func(a *Agent)heartbeat(ctx context.Context)error{ps,g,e:=a.generation(ctx);if e!=nil{return e};a.state.Sequence++;if e=a.save();e!=nil{return e};return a.client.heartbeat(ctx,Heartbeat{1,Version,g,a.state.Sequence,ps})}
func(a *Agent)poll(ctx context.Context)error{
 if a.state.Pending!=nil{return a.processPending(ctx)}
 _,g,e:=a.generation(ctx);if e!=nil{return e};if e=a.save();e!=nil{return e}
 commands,e:=a.client.poll(ctx,g);if e!=nil{return e}
 for _,command:=range commands{
  if !uuidRE.MatchString(command.CommandID){return errors.New("backend returned an invalid command ID")}
  if a.state.done(command.CommandID){
   e=a.client.ack(ctx,command.CommandID,g,"rejected","duplicate_command_id")
   if e!=nil&&!terminalCommandError(e){return e}
   continue
  }
  if e=a.handle(ctx,command,g);e!=nil{return e}
  if a.state.Pending!=nil{return nil}
 }
 return nil
}
func(a *Agent)handle(ctx context.Context,c Command,g string)error{
 if a.state.Pending!=nil{return errors.New("another command is already pending")}
 a.state.Pending=&PendingCommand{Command:c,Generation:g,Phase:"received"}
 if e:=a.save();e!=nil{return e}
 return a.processPending(ctx)
}
func(a *Agent)finishPending(ctx context.Context)error{
 p:=a.state.Pending
 if p==nil{return nil}
 if uuidRE.MatchString(p.Command.CommandID){a.state.mark(p.Command.CommandID)}
 a.state.Pending=nil
 if e:=a.save();e!=nil{return e}
 return a.heartbeat(ctx)
}
func(a *Agent)discardPending(ctx context.Context)error{return a.finishPending(ctx)}
func(a *Agent)processPending(ctx context.Context)error{
 p:=a.state.Pending;if p==nil{return nil}
 // A completed start/restart may legitimately have changed InvocationID.
 // Recognize only the exact post-operation ID persisted with phase=executed.
 ownRestart:=false
 if p.Phase=="executed"&&p.ExpectedInvocationID!=""{
  ps,inv,e:=a.systemd.inspect(ctx);if e!=nil{return e}
  if ps=="running"&&inv==p.ExpectedInvocationID{
   ownRestart=true
   if a.state.InvocationID!=inv{
    g,x:=uuid();if x!=nil{return x}
    a.state.InvocationID=inv;a.state.Generation=g
    if e=a.save();e!=nil{return e}
   }
  }
 }
 // Any other invocation change fences the old command generation.
 if !ownRestart&&(p.Phase=="received"||p.Phase=="accepted"||p.Phase=="running"||p.Phase=="executing"||p.Phase=="executed"||p.Phase=="failed"||p.Phase=="rejected"){
  ps,currentGeneration,e:=a.generation(ctx);if e!=nil{return e}
  if p.Generation!=currentGeneration{
   if e=a.save();e!=nil{return e}
   a.state.Sequence++
   if e=a.save();e!=nil{return e}
   if e=a.client.heartbeat(ctx,Heartbeat{1,Version,currentGeneration,a.state.Sequence,ps});e!=nil{return e}
   a.state.mark(p.Command.CommandID)
   a.state.Pending=nil
   return a.save()
  }
 }
 c:=p.Command;g:=p.Generation
 if p.Phase=="received"{
  reason:=""
  if !uuidRE.MatchString(c.CommandID){return a.finishPending(ctx)}
  if c.ExpiresAt.IsZero()||time.Now().After(c.ExpiresAt){if uuidRE.MatchString(c.CommandID){e:=a.client.ack(ctx,c.CommandID,g,"rejected","invalid_or_expired");if e!=nil&&!terminalCommandError(e){return e}};return a.finishPending(ctx)}
  if !strings.EqualFold(c.CommunityServerID,a.cfg.CommunityServerID)||c.ProtocolVersion!=1{reason="invalid_command"}else if len(c.Parameters)!=0{reason="unsupported_parameters"}else if c.Operation!="server.start"&&c.Operation!="server.stop"&&c.Operation!="server.restart"&&c.Operation!="server.status.refresh"{reason="unsupported_operation"}
  if reason!=""{p.Phase="rejected";p.Reason=reason;if e:=a.save();e!=nil{return e};return a.processPending(ctx)}
  if e:=a.client.ack(ctx,c.CommandID,g,"accepted","");e!=nil{if terminalCommandError(e){return a.discardPending(ctx)};return e}
  p.Phase="accepted";if e:=a.save();e!=nil{return e};return a.processPending(ctx)
 }
 if p.Phase=="rejected"{
  if e:=a.client.ack(ctx,c.CommandID,g,"rejected",p.Reason);e!=nil{if terminalCommandError(e){return a.finishPending(ctx)};return e}
  return a.finishPending(ctx)
 }
 if p.Phase=="accepted"{
  if e:=a.client.result(ctx,c.CommandID,g,"running","","");e!=nil{if terminalCommandError(e){return a.discardPending(ctx)};return e}
  p.Phase="running";if e:=a.save();e!=nil{return e};return a.processPending(ctx)
 }
 if p.Phase=="running"{
  p.Phase="executing";if e:=a.save();e!=nil{return e}
  if c.Operation!="server.status.refresh"{if e:=a.systemd.execute(ctx,c.Operation);e!=nil{p.Phase="failed";p.ErrorCode="systemd_operation_failed";if saveErr:=a.save();saveErr!=nil{return saveErr};return a.processPending(ctx)}}
  // Persist the exact post-operation invocation with the executed phase.
  // This distinguishes our successful restart from a later external restart.
  if c.Operation=="server.start"||c.Operation=="server.restart"{
   ps,inv,inspectErr:=a.systemd.inspect(ctx);if inspectErr!=nil{return inspectErr}
   if ps=="running"&&inv!=""{p.ExpectedInvocationID=inv}
  }
  p.Phase="executed";if e:=a.save();e!=nil{return e};return a.processPending(ctx)
 }
 if p.Phase=="executing"{
  p.Phase="failed";p.ErrorCode="execution_indeterminate"
  if e:=a.save();e!=nil{return e};return a.processPending(ctx)
 }
 if p.Phase=="executed"||p.Phase=="failed"{
  if _,_,e:=a.generation(ctx);e!=nil{return e};if e:=a.save();e!=nil{return e}
  state,code,message:="succeeded","completed","Systemd operation completed."
  if p.Phase=="failed"{state="failed";code=p.ErrorCode;if code==""{code="operation_failed"};message="Operation did not complete cleanly; inspect the server before retrying."}
  if e:=a.client.result(ctx,c.CommandID,g,state,code,message);e!=nil{if terminalCommandError(e){return a.discardPending(ctx)};return e}
  a.state.mark(c.CommandID);a.state.Pending=nil
  if e:=a.save();e!=nil{return e}
  return a.heartbeat(ctx)
 }
 return errors.New("unknown persisted command phase")
}
func(a *Agent)Run(ctx context.Context)error{
 hb:=time.NewTicker(time.Duration(a.cfg.HeartbeatSeconds)*time.Second);defer hb.Stop()
 poll:=time.NewTicker(time.Duration(a.cfg.PollSeconds)*time.Second);defer poll.Stop()
 hadPending:=a.state.Pending!=nil
 if hadPending{if e:=a.processPending(ctx);e!=nil{fmt.Printf("pending command recovery failed: %v\n",e)}}
 if a.state.Pending==nil{if !hadPending{if e:=a.heartbeat(ctx);e!=nil{fmt.Printf("heartbeat failed: %v\n",e)}};if e:=a.poll(ctx);e!=nil{fmt.Printf("command poll failed: %v\n",e)}}
 for{select{
 case<-ctx.Done():return nil
 case<-hb.C:
  var e error;if a.state.Pending!=nil{e=a.processPending(ctx)}else{e=a.heartbeat(ctx)}
  if e!=nil{fmt.Printf("heartbeat/recovery failed: %v\n",e)}
 case<-poll.C:
  var e error;if a.state.Pending!=nil{e=a.processPending(ctx)}else{e=a.poll(ctx)}
  if e!=nil{fmt.Printf("command poll/recovery failed: %v\n",e)}
 }}
}
