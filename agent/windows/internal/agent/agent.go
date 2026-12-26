package agent
import("context";"errors";"fmt";"time";"github.com/kira2000a00-art/Plague-Strike-Server/agent/windows/internal/scm")
type serviceController interface { Inspect(context.Context) (scm.Snapshot, error); Start(context.Context) error; Stop(context.Context) error }
const serverClockMaxAgeMultiplier = 3
const commandExpirySafetyMargin = 2 * time.Second

type serverClock struct {
 serverTime time.Time
 receivedAt time.Time
}

func (c serverClock) now(maxAge time.Duration) (time.Time,error) {
 if c.serverTime.IsZero() || c.receivedAt.IsZero() { return time.Time{}, errors.New("trusted Backend time is unavailable") }
 elapsed:=time.Since(c.receivedAt)
 if elapsed<0 || elapsed>maxAge { return time.Time{}, errors.New("trusted Backend time is stale") }
 return c.serverTime.Add(elapsed),nil
}

type Agent struct{cfg Config;client *Client;controller serviceController;state State;clock serverClock}
func(a *Agent)serverNow()(time.Time,error){
 interval:=a.cfg.HeartbeatSeconds
 if interval<=0 { interval=15 }
 return a.clock.now(time.Duration(interval*serverClockMaxAgeMultiplier)*time.Second)
}
func(a *Agent)commandExpired(expiresAt time.Time)(bool,error){
 if expiresAt.IsZero(){return true,nil}
 now,err:=a.serverNow()
 if err!=nil{return false,err}
 return !now.Add(commandExpirySafetyMargin).Before(expiresAt),nil
}
func New(cfg Config)(*Agent,error){s,e:=loadState(cfg.StatePath);if e!=nil{return nil,e};c,e:=scm.New(cfg.SCPath,nil);if e!=nil{return nil,e};return &Agent{cfg: cfg, client: NewClient(cfg), controller: c, state: s}, nil}
func(a *Agent)save()error{return saveState(a.cfg.StatePath,a.state)}
func refreshProcessGeneration(state *State, snap scm.Snapshot) error {
	if snap.State == "running" && (snap.ProcessID == 0 || snap.ProcessCreationTime == 0) {
		return errors.New("running Dedicated Server process identity is incomplete")
	}
	if snap.State == "stopped" {
		state.ProcessID = 0
		state.ProcessCreationTime = 0
	}
	if snap.State == "running" && snap.ProcessID != 0 && snap.ProcessCreationTime != 0 && (snap.ProcessID != state.ProcessID || snap.ProcessCreationTime != state.ProcessCreationTime) {
		generation, err := newUUID()
		if err != nil {
			return err
		}
		state.Generation = generation
		state.ProcessID = snap.ProcessID
		state.ProcessCreationTime = snap.ProcessCreationTime
	}
	if state.Generation == "" {
		generation, err := newUUID()
		if err != nil {
			return err
		}
		state.Generation = generation
	}
	return nil
}

func backendProcessState(state string) string {
	if state == "paused" { return "unknown" }
	switch state { case "stopped", "starting", "running", "stopping", "failed", "unknown": return state; default: return "unknown" }
}

func(a *Agent)generation(ctx context.Context)(string,string,error){snap,e:=a.controller.Inspect(ctx);if e!=nil{return "unknown","",e};if e=refreshProcessGeneration(&a.state,snap);e!=nil{return "unknown","",e};return backendProcessState(snap.State),a.state.Generation,nil}
func(a *Agent)sendHeartbeat(ctx context.Context, processState, generation string) error {
 for attempt := 0; attempt < 2; attempt++ {
  if a.state.Sequence >= 9007199254740991 { return errors.New("heartbeat sequence reached the Backend safe-integer limit") }
  a.state.Sequence++
  if err := a.save(); err != nil { return err }
  serverTime, err := a.client.Heartbeat(ctx, Heartbeat{1, Version, generation, a.state.Sequence, processState})
  if err == nil {
   a.clock = serverClock{serverTime: serverTime, receivedAt: time.Now()}
   return nil
  }
  var statusErr *HTTPStatusError
  if attempt != 0 || !errors.As(err, &statusErr) || statusErr.Code != 409 ||
   statusErr.ErrorCode != "STALE_HEARTBEAT_SEQUENCE" || statusErr.LastAcceptedSequence == nil {
   return err
  }
  if *statusErr.LastAcceptedSequence < a.state.Sequence || *statusErr.LastAcceptedSequence >= 9007199254740991 {
   return errors.New("Backend returned an invalid last accepted heartbeat sequence")
  }
  a.state.Sequence = *statusErr.LastAcceptedSequence
  if err := a.save(); err != nil { return err }
 }
 return errors.New("heartbeat sequence resynchronization did not converge")
}
func(a *Agent)heartbeat(ctx context.Context)error{
 ps,g,e:=a.generation(ctx);if e!=nil{return e}
 return a.sendHeartbeat(ctx, ps, g)
}

// heartbeatPending refreshes Backend time without silently rebinding a pending
// command to a different process generation. A generation change must be
// reconciled before any pre-execution command phase can continue.
func(a *Agent)heartbeatPending(ctx context.Context)error{
 p:=a.state.Pending
 if p==nil{return nil}
 ps,g,e:=a.generation(ctx);if e!=nil{return e}
 if g != p.Generation {
  // A received delivery has not been acknowledged and can be released locally.
  // Accepted/running phases must report pre-execution expiry: Backend may
  // already have persisted running even when the local journal still says accepted.
  switch p.Phase {
  case "received":
   a.state.Pending = nil
   if e = a.save(); e != nil { return e }
   return a.heartbeat(ctx)
  case "accepted", "running":
   // Windows persists "executing" before asking Backend to acknowledge that
   // boundary, and performs no SCM side effect until that acknowledgement.
   // Therefore both durable phases are safe to expire against the original
   // delivery generation, even when the Dedicated Server generation changed.
   e = a.client.Result(ctx, p.Command.CommandID, p.Generation, "expired",
    "process_generation_changed",
    "Command was not executed because the Dedicated Server process generation changed before the execution boundary.")
   if e != nil && !isNotFound(e) { return e }
   a.state.Pending = nil
   if e = a.save(); e != nil { return e }
   return a.heartbeat(ctx)
  default:
   return errors.New("pending command process generation changed; reconciliation required")
  }
 }
 if e = a.save(); e != nil { return e }
 return a.sendHeartbeat(ctx, ps, g)
}
func (a *Agent) storePending(command Command, generation string) error {
	if a.state.Pending != nil {
		return errors.New("cannot replace an existing pending command")
	}
	if a.state.done(command.CommandID) {
		return errors.New("command is already present in the completion journal")
	}
	a.state.Pending = &Pending{Command: command, Generation: generation, Phase: "received"}
	if err := a.save(); err != nil {
		// Keep only a rejection transition in memory. A command whose durable
		// journal write failed must never fall through to execution.
		a.state.Pending.Phase = "rejected"
		a.state.Pending.Reason = "state_persistence_failed"
		return err
	}
	return nil
}

func (a *Agent) poll(ctx context.Context) error {
	if a.state.Pending != nil {
		return a.process(ctx)
	}
	_, generation, err := a.generation(ctx)
	if err != nil {
		return err
	}
	if err = a.save(); err != nil {
		return err
	}
	commands, err := a.client.Poll(ctx, generation)
	if err != nil {
		return err
	}
	for _, command := range commands {
		if !uuidRE.MatchString(command.CommandID) {
			return errors.New("backend returned an invalid command ID")
		}
		if a.state.done(command.CommandID) {
			err = a.client.Ack(ctx, command.CommandID, generation, "rejected", "duplicate_command_id")
			if err != nil && !isNotFound(err) {
				return err
			}
			continue
		}
		if err = a.storePending(command, generation); err != nil {
			return err
		}
		return a.process(ctx)
	}
	return nil
}
func(a *Agent)finishPending(ctx context.Context)error{
 p:=a.state.Pending
 if p==nil{return nil}
 if uuidRE.MatchString(p.Command.CommandID){a.state.mark(p.Command.CommandID)}
 a.state.Pending=nil
 if e:=a.save();e!=nil{return e}
 return a.heartbeat(ctx)
}
func(a *Agent)clear(ctx context.Context)error{return a.finishPending(ctx)}
func(a *Agent)process(ctx context.Context)error{p:=a.state.Pending;if p==nil{return nil};c,g:=p.Command,p.Generation
if p.Phase=="received"{reason:="";if !uuidRE.MatchString(c.CommandID){return a.finishPending(ctx)};expired,clockErr:=a.commandExpired(c.ExpiresAt);if clockErr!=nil{return clockErr};if expired{return a.finishPending(ctx)};if c.CommunityServerID!=a.cfg.CommunityServerID||c.ProtocolVersion!=1{reason="invalid_command"}else if len(c.Parameters)!=0{reason="unsupported_parameters"}else if c.Operation!="server.start"&&c.Operation!="server.stop"&&c.Operation!="server.restart"&&c.Operation!="server.status.refresh"{reason="unsupported_operation"};if reason!=""{p.Phase="rejected";p.Reason=reason;if e:=a.save();e!=nil{return e};return a.process(ctx)};if e:=a.client.Ack(ctx,c.CommandID,g,"accepted","");e!=nil{if isNotFound(e){return a.clear(ctx)};return e};p.Phase="accepted";if e:=a.save();e!=nil{return e};return a.process(ctx)}
if p.Phase=="rejected"{e:=a.client.Ack(ctx,c.CommandID,g,"rejected",p.Reason);if e!=nil&&!isNotFound(e){return e};return a.finishPending(ctx)}
if p.Phase=="accepted"{expired,clockErr:=a.commandExpired(c.ExpiresAt);if clockErr!=nil{return clockErr};if expired{e:=a.client.Result(ctx,c.CommandID,g,"expired","command_expired","Command expired before the durable execution boundary.");if e!=nil{if isNotFound(e){return a.clear(ctx)};return e};return a.finishPending(ctx)};if e:=a.client.Result(ctx,c.CommandID,g,"running","","");e!=nil{if isNotFound(e){return a.clear(ctx)};expired,clockErr=a.commandExpired(c.ExpiresAt);if clockErr!=nil{return clockErr};if expired{expiryErr:=a.client.Result(ctx,c.CommandID,g,"expired","command_expired","Command expired before the durable execution boundary.");if expiryErr!=nil{if isNotFound(expiryErr){return a.clear(ctx)};return expiryErr};return a.finishPending(ctx)};return e};p.Phase="running";if e:=a.save();e!=nil{return e};return a.process(ctx)}
if p.Phase=="running"{expired,clockErr:=a.commandExpired(c.ExpiresAt);if clockErr!=nil{return clockErr};if expired{e:=a.client.Result(ctx,c.CommandID,g,"expired","command_expired","Command expired before the durable execution boundary.");if e!=nil{if isNotFound(e){return a.clear(ctx)};return e};return a.finishPending(ctx)};p.Phase="executing";if e:=a.save();e!=nil{return e};if e:=a.client.Result(ctx,c.CommandID,g,"executing","","");e!=nil{if errors.Is(e,ErrDuplicateExecutionBoundary){p.Phase="failed";p.ErrorCode="execution_indeterminate";if saveErr:=a.save();saveErr!=nil{return saveErr};return a.process(ctx)};return e};var e error;switch c.Operation{case "server.start":e=a.controller.Start(ctx);case "server.stop":e=a.controller.Stop(ctx);case "server.restart":e=a.controller.Stop(ctx);if e==nil{e=a.controller.Start(ctx)};case "server.status.refresh":_,e=a.controller.Inspect(ctx)};if e!=nil{p.Phase="failed";if errors.Is(e,scm.ErrExecutionIndeterminate){p.ErrorCode="execution_indeterminate"}else{p.ErrorCode="windows_service_operation_failed"}}else{p.Phase="executed"};if e=a.save();e!=nil{return e};return a.process(ctx)}
if p.Phase=="executing"{p.Phase="failed";p.ErrorCode="execution_indeterminate";if e:=a.save();e!=nil{return e};return a.process(ctx)}
if p.Phase=="executed"||p.Phase=="failed"{if _,_,e:=a.generation(ctx);e!=nil{return e};if e:=a.save();e!=nil{return e};state,code,msg:="succeeded","completed","Windows service operation completed.";if p.Phase=="failed"{state="failed";code=p.ErrorCode;msg="Operation did not complete cleanly; inspect the server before retrying.";if p.ErrorCode=="execution_indeterminate"{state="execution_indeterminate"}};if e:=a.client.Result(ctx,c.CommandID,g,state,code,msg);e!=nil{if isNotFound(e)&&p.Phase=="failed"&&p.ErrorCode=="command_expired"{return a.clear(ctx)};return e};a.state.mark(c.CommandID);a.state.Pending=nil;if e:=a.save();e!=nil{return e};return a.heartbeat(ctx)}
return errors.New("unknown persisted command phase")}
func(a *Agent)Run(ctx context.Context)error{
 hb:=time.NewTicker(time.Duration(a.cfg.HeartbeatSeconds)*time.Second);defer hb.Stop()
 poll:=time.NewTicker(time.Duration(a.cfg.PollSeconds)*time.Second);defer poll.Stop()
 if a.state.Pending != nil {
  p := a.state.Pending
  var e error
  if p.Phase == "received" || p.Phase == "accepted" || p.Phase == "running" {
   e = a.heartbeatPending(ctx)
   if e == nil && a.state.Pending != nil { e = a.process(ctx) }
  } else {
   e = a.process(ctx)
  }
  if e != nil { fmt.Printf("pending command recovery failed: %v\n", e) }
 } else if e := a.heartbeat(ctx); e != nil {
  fmt.Printf("initial heartbeat failed; command execution is blocked until Backend time is refreshed: %v\n", e)
 }
 for{select{
 case <-ctx.Done():return nil
 case <-hb.C:
  var e error
  if a.state.Pending!=nil{
   p:=a.state.Pending
   if p.Phase=="received"||p.Phase=="accepted"||p.Phase=="running"{e=a.heartbeatPending(ctx)}
   if e==nil{e=a.process(ctx)}
  }else{e=a.heartbeat(ctx)}
  if e!=nil{fmt.Printf("heartbeat/recovery failed: %v\n",e)}
 case <-poll.C:
  if e:=a.poll(ctx);e!=nil{fmt.Printf("command poll/recovery failed: %v\n",e)}
 }}
}
