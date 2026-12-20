package scm

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

const DedicatedServerService = "PlagueStrikeDedicatedServer"

var ErrExecutionIndeterminate = errors.New("Windows service transition outcome is indeterminate")

const defaultTransitionTimeout = 60 * time.Second

type Runner interface {
	Run(context.Context, string, ...string) ([]byte, error)
}

type execRunner struct{}

func (execRunner) Run(ctx context.Context, executable string, args ...string) ([]byte, error) {
	return exec.CommandContext(ctx, executable, args...).CombinedOutput()
}

type Controller struct {
	scPath string
	runner Runner
	statusReader statusReader
	transitionTimeout time.Duration
}

func New(scPath string, runner Runner) (*Controller, error) {
	if !filepath.IsAbs(scPath) || !strings.EqualFold(filepath.Base(scPath), "sc.exe") {
		return nil, errors.New("SCM executable must be an absolute path to sc.exe")
	}
	var reader statusReader = nativeStatusReader{}
	if runner == nil {
		runner = execRunner{}
	} else {
		// Injected runners are a test seam; production uses the locale-independent Win32 SCM API.
		reader = scCommandStatusReader{path: filepath.Clean(scPath), runner: runner}
	}
	return &Controller{scPath: filepath.Clean(scPath), runner: runner, statusReader: reader, transitionTimeout: defaultTransitionTimeout}, nil
}

func (c *Controller) run(ctx context.Context, args ...string) (string, error) {
	out, err := c.runner.Run(ctx, c.scPath, args...)
	if err != nil {
		return "", fmt.Errorf("Windows service control operation failed: %w", err)
	}
	return string(out), nil
}

type Snapshot struct {
	State                string
	ProcessID            uint32
	ProcessCreationTime  uint64
}

type statusReader interface {
 Inspect(context.Context, string) (Snapshot, error)
}

type nativeStatusReader struct{}

func (nativeStatusReader) Inspect(ctx context.Context, serviceName string) (Snapshot, error) {
 if err := ctx.Err(); err != nil { return Snapshot{State:"unknown"}, err }
 manager, err := windows.OpenSCManager(nil, nil, windows.SC_MANAGER_CONNECT)
 if err != nil { return Snapshot{State:"unknown"}, fmt.Errorf("open Service Control Manager: %w", err) }
 defer windows.CloseServiceHandle(manager)
 name, err := windows.UTF16PtrFromString(serviceName)
 if err != nil { return Snapshot{State:"unknown"}, err }
 service, err := windows.OpenService(manager, name, windows.SERVICE_QUERY_STATUS)
 if err != nil { return Snapshot{State:"unknown"}, fmt.Errorf("open Dedicated Server service for status: %w", err) }
 defer windows.CloseServiceHandle(service)
 var status windows.SERVICE_STATUS_PROCESS
 var needed uint32
 if err := windows.QueryServiceStatusEx(service, windows.SC_STATUS_PROCESS_INFO, (*byte)(unsafe.Pointer(&status)), uint32(unsafe.Sizeof(status)), &needed); err != nil {
  return Snapshot{State:"unknown"}, fmt.Errorf("query Dedicated Server service status: %w", err)
 }
 snap := Snapshot{ProcessID: status.ProcessId}
 switch status.CurrentState {
 case windows.SERVICE_STOPPED: snap.State = "stopped"
 case windows.SERVICE_START_PENDING: snap.State = "starting"
 case windows.SERVICE_STOP_PENDING: snap.State = "stopping"
 case windows.SERVICE_RUNNING: snap.State = "running"
 case windows.SERVICE_PAUSED: snap.State = "paused"
 default: return Snapshot{State:"unknown"}, fmt.Errorf("unsupported SCM service state code %d", status.CurrentState)
 }
 if snap.State == "running" {
  if snap.ProcessID == 0 { return Snapshot{State:"unknown"}, errors.New("running Dedicated Server service did not report a process ID") }
  // Keep the process object handle open across the second SCM query. If the
  // service exits and Windows reuses its PID during inspection, this handle
  // still refers to the original process object, not the replacement.
  processHandle, creationTime, timeErr := openProcessIdentity(snap.ProcessID)
  if timeErr != nil { return Snapshot{State:"unknown"}, fmt.Errorf("inspect Dedicated Server process creation time (requires PROCESS_QUERY_LIMITED_INFORMATION on the server process): %w", timeErr) }
  defer windows.CloseHandle(processHandle)
  var confirm windows.SERVICE_STATUS_PROCESS
  if err := windows.QueryServiceStatusEx(service, windows.SC_STATUS_PROCESS_INFO, (*byte)(unsafe.Pointer(&confirm)), uint32(unsafe.Sizeof(confirm)), &needed); err != nil {
   return Snapshot{State:"unknown"}, fmt.Errorf("confirm Dedicated Server process identity: %w", err)
  }
  if confirm.CurrentState != windows.SERVICE_RUNNING || confirm.ProcessId != snap.ProcessID {
   return Snapshot{State:"unknown"}, errors.New("Dedicated Server process changed during identity inspection")
  }
  // A matching PID is insufficient if the original process object has already
  // exited. Check the still-open handle rather than reopening the PID.
  var exitCode uint32
  if err := windows.GetExitCodeProcess(processHandle, &exitCode); err != nil {
   return Snapshot{State:"unknown"}, fmt.Errorf("confirm Dedicated Server process is still active: %w", err)
  }
  if exitCode != 259 { // STILL_ACTIVE
   return Snapshot{State:"unknown"}, errors.New("Dedicated Server process exited during identity inspection")
  }
  snap.ProcessCreationTime = creationTime
 }
 return snap, nil
}

type scCommandStatusReader struct { path string; runner Runner }

func (r scCommandStatusReader) Inspect(ctx context.Context, serviceName string) (Snapshot, error) {
 out, err := r.runner.Run(ctx, r.path, "queryex", serviceName)
 if err != nil { return Snapshot{State:"unknown"}, fmt.Errorf("Windows service control query failed: %w", err) }
 var snap Snapshot
 for _, line := range strings.Split(string(out), "\n") {
  fields := strings.Fields(strings.TrimSpace(line))
  if len(fields) >= 3 && strings.EqualFold(strings.TrimSuffix(fields[0], ":"), "STATE") {
   code := fields[1]; if code == ":" && len(fields) >= 4 { code = fields[2] }
   switch code { case "1": snap.State="stopped"; case "2": snap.State="starting"; case "3": snap.State="stopping"; case "4": snap.State="running"; case "7": snap.State="paused"; default: return Snapshot{State:"unknown"}, fmt.Errorf("unsupported SCM service state code %q", code) }
  }
  if len(fields) >= 3 && strings.EqualFold(strings.TrimSuffix(fields[0], ":"), "PID") {
   value:=fields[1]; if value==":" { value=fields[2] }; var pid uint64
   if _, scanErr:=fmt.Sscanf(value,"%d",&pid); scanErr==nil && pid<=4294967295 { snap.ProcessID=uint32(pid) }
  }
 }
 if snap.State=="" { return snap, errors.New("SCM response did not contain a service state") }
 if snap.State=="running" {
  if snap.ProcessID==0 { return Snapshot{State:"unknown"}, errors.New("running Dedicated Server service did not report a process ID") }
  creationTime, timeErr:=processCreationTime(snap.ProcessID); if timeErr!=nil { return Snapshot{State:"unknown"}, fmt.Errorf("inspect Dedicated Server process creation time: %w",timeErr) }; snap.ProcessCreationTime=creationTime
 }
 return snap,nil
}

func (c *Controller) Inspect(ctx context.Context) (Snapshot, error) {
 return c.statusReader.Inspect(ctx, DedicatedServerService)
}

func (c *Controller) Query(ctx context.Context) (string, error) {
	s, err := c.Inspect(ctx)
	return s.State, err
}

// Start is idempotent when the Dedicated Server is already running.
// A failed or ambiguous SCM inspection fails closed; it never issues a blind start.
func (c *Controller) Start(ctx context.Context) error {
	state, err := c.Query(ctx)
	if err != nil {
		return err
	}
	if state == "running" {
		return nil
	}
	if state == "starting" {
		return c.WaitForState(ctx, "running", c.transitionTimeout)
	}
	if state == "stopping" {
		if err := c.WaitForState(ctx, "stopped", c.transitionTimeout); err != nil {
			return err
		}
		return c.Start(ctx)
	}
	if state == "paused" {
		return errors.New("Dedicated Server service is paused; resume is not supported by this Agent")
	}
	_, commandErr := c.run(ctx, "start", DedicatedServerService)
	if commandErr == nil {
		return c.WaitForState(ctx, "running", c.transitionTimeout)
	}
	// A concurrent controller may have started the service after preflight.
	observed, inspectErr := c.Query(ctx)
	if inspectErr != nil {
		return fmt.Errorf("%w: start command failed (%v); follow-up inspection failed: %v", ErrExecutionIndeterminate, commandErr, inspectErr)
	}
	if observed == "running" {
		return nil
	}
	if observed == "starting" {
		return c.WaitForState(ctx, "running", c.transitionTimeout)
	}
	return fmt.Errorf("%w: start command failed; follow-up inspection observed service state %q: %v", ErrExecutionIndeterminate, observed, commandErr)
}

// Stop is idempotent when the Dedicated Server is already stopped.
// A failed or ambiguous SCM inspection fails closed; it never issues a blind stop.
func (c *Controller) Stop(ctx context.Context) error {
	state, err := c.Query(ctx)
	if err != nil {
		return err
	}
	if state == "stopped" {
		return nil
	}
	if state == "stopping" {
		return c.WaitForState(ctx, "stopped", c.transitionTimeout)
	}
	if state == "starting" {
		if err := c.WaitForState(ctx, "running", c.transitionTimeout); err != nil {
			return err
		}
		return c.Stop(ctx)
	}
	_, commandErr := c.run(ctx, "stop", DedicatedServerService)
	if commandErr == nil {
		return c.WaitForState(ctx, "stopped", c.transitionTimeout)
	}
	// A concurrent controller may have stopped the service after preflight.
	observed, inspectErr := c.Query(ctx)
	if inspectErr != nil {
		return fmt.Errorf("%w: stop command failed (%v); follow-up inspection failed: %v", ErrExecutionIndeterminate, commandErr, inspectErr)
	}
	if observed == "stopped" {
		return nil
	}
	if observed == "stopping" {
		return c.WaitForState(ctx, "stopped", c.transitionTimeout)
	}
	return fmt.Errorf("%w: stop command failed; follow-up inspection observed service state %q: %v", ErrExecutionIndeterminate, observed, commandErr)
}

func (c *Controller) WaitForState(ctx context.Context, desired string, timeout time.Duration) error {
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		state, err := c.Query(ctx)
		if err == nil && state == desired {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("%w: context ended before service reached %s: %v", ErrExecutionIndeterminate, desired, ctx.Err())
		case <-deadline.C:
			return fmt.Errorf("%w: Dedicated Server service did not reach %s state before timeout", ErrExecutionIndeterminate, desired)
		case <-ticker.C:
		}
	}
}

func openProcessIdentity(pid uint32) (windows.Handle, uint64, error) {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil { return 0, 0, err }
	var creation, exit, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(handle, &creation, &exit, &kernel, &user); err != nil {
		windows.CloseHandle(handle)
		return 0, 0, err
	}
	return handle, uint64(creation.HighDateTime)<<32 | uint64(creation.LowDateTime), nil
}

func processCreationTime(pid uint32) (uint64, error) {
	handle, creationTime, err := openProcessIdentity(pid)
	if err != nil { return 0, err }
	defer windows.CloseHandle(handle)
	return creationTime, nil
}
