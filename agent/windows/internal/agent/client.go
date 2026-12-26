package agent
import("bytes";"context";"crypto/tls";"encoding/json";"errors";"fmt";"io";"net/http";"strings";"time";"strconv")
type Client struct{base,token string;http *http.Client}
func NewClient(c Config)*Client{return &Client{strings.TrimRight(c.APIBaseURL,"/"),c.AgentCredential,&http.Client{Timeout:10*time.Second,Transport:&http.Transport{TLSClientConfig:&tls.Config{MinVersion:tls.VersionTLS12}},CheckRedirect:func(*http.Request,[]*http.Request)error{return http.ErrUseLastResponse}}}}
type HTTPStatusError struct{Code int; ErrorCode string; LastAcceptedSequence *uint64}
func(e *HTTPStatusError)Error()string{return fmt.Sprintf("backend returned HTTP %d",e.Code)}
func isNotFound(err error) bool { var e *HTTPStatusError; return errors.As(err, &e) && e.Code == http.StatusNotFound }
func(c *Client)post(ctx context.Context,path string,in,out any)error{b,e:=json.Marshal(in);if e!=nil{return e};r,e:=http.NewRequestWithContext(ctx,"POST",c.base+path,bytes.NewReader(b));if e!=nil{return e};r.Header.Set("Content-Type","application/json");r.Header.Set("Authorization","Bearer "+c.token);resp,e:=c.http.Do(r);if e!=nil{return errors.New("backend request failed")};defer resp.Body.Close();data,e:=io.ReadAll(io.LimitReader(resp.Body,1024*1024+1));if e!=nil||len(data)>1024*1024{return errors.New("invalid or oversized backend response")};if resp.StatusCode<200||resp.StatusCode>=300{statusErr:=&HTTPStatusError{Code:resp.StatusCode};var body struct{Error string `json:"error"`;LastAcceptedSequence string `json:"lastAcceptedSequence"`};if json.Unmarshal(data,&body)==nil{statusErr.ErrorCode=body.Error;if body.LastAcceptedSequence!=""{if sequence,parseErr:=strconv.ParseUint(body.LastAcceptedSequence,10,64);parseErr==nil{statusErr.LastAcceptedSequence=&sequence}}};return statusErr};if out!=nil{if e=json.Unmarshal(data,out);e!=nil{return errors.New("invalid backend JSON")}};return nil}
type Heartbeat struct{ProtocolVersion int `json:"protocolVersion"`;AgentVersion string `json:"agentVersion"`;ProcessGeneration string `json:"processGeneration"`;Sequence uint64 `json:"sequence"`;ServerProcessState string `json:"serverProcessState"`}
type Command struct{CommandID string `json:"commandId"`;CommunityServerID string `json:"communityServerId"`;Operation string `json:"operation"`;ExpiresAt time.Time `json:"expiresAt"`;Parameters map[string]any `json:"parameters"`;ProtocolVersion int `json:"protocolVersion"`}
func(c *Client)Heartbeat(ctx context.Context,h Heartbeat)(time.Time,error){
 var response struct {
  Accepted bool `json:"accepted"`
  ServerTime time.Time `json:"serverTime"`
  NextHeartbeatSeconds int `json:"nextHeartbeatSeconds"`
 }
 if err:=c.post(ctx,"/v1/community-agent/heartbeat",h,&response);err!=nil{return time.Time{},err}
 if !response.Accepted || response.ServerTime.IsZero(){return time.Time{},errors.New("invalid heartbeat response")}
 return response.ServerTime,nil
}
func(c *Client)Poll(ctx context.Context,g string)([]Command,error){var x struct{Commands []Command `json:"commands"`};e:=c.post(ctx,"/v1/community-agent/commands/poll",map[string]any{"protocolVersion":1,"processGeneration":g},&x);return x.Commands,e}
func(c *Client)Ack(ctx context.Context,id,g,state,reason string)error{x:=map[string]any{"processGeneration":g,"state":state};if reason!=""{x["reasonCode"]=reason};return c.post(ctx,"/v1/community-agent/commands/"+id+"/ack",x,nil)}
var ErrDuplicateExecutionBoundary = errors.New("backend already recorded the execution boundary; automatic execution is unsafe")

func(c *Client)Result(ctx context.Context,id,g,state,code,msg string)error{
 x:=map[string]any{"processGeneration":g,"state":state}
 if code!=""{x["resultCode"]=code}
 if msg!=""{x["safeMessage"]=msg}
 if state!="executing"{return c.post(ctx,"/v1/community-agent/commands/"+id+"/result",x,nil)}
 var response struct{ Status string `json:"status"` }
 if err:=c.post(ctx,"/v1/community-agent/commands/"+id+"/result",x,&response);err!=nil{return err}
 if response.Status=="duplicate"{return ErrDuplicateExecutionBoundary}
 if response.Status!="accepted"{return errors.New("invalid execution-boundary response")}
 return nil
}
