package scm

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/sys/windows"
)

const DedicatedServerService = "PlagueStrikeDedicatedServer"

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
}

func New(scPath string, runner Runner) (*Controller, error) {
	if !filepath.IsAbs(scPath) || !strings.EqualFold(filepath.Base(scPath), "sc.exe") {
		return nil, errors.New("SCM executable must be an absolute path to sc.exe")
	}
	if runner == nil {
		runner = execRunner{}
	}
	return &Controller{scPath: filepath.Clean(scPath), runner: runner}, nil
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

func (c *Controller) Inspect(ctx context.Context) (Snapshot, error) {
	out, err := c.run(ctx, "queryex", DedicatedServerService)
	if err != nil {
		return Snapshot{State: "unknown"}, err
	}
	var snap Snapshot
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(strings.TrimSpace(line))
		if len(fields) >= 3 && strings.EqualFold(strings.TrimSuffix(fields[0], ":"), "STATE") {
			code := fields[1]
			if code == ":" && len(fields) >= 4 {
				code = fields[2]
			}
			switch code {
			case "1":
				snap.State = "stopped"
			case "2":
				snap.State = "starting"
			case "3":
				snap.State = "stopping"
			case "4":
				snap.State = "running"
			case "7":
				snap.State = "paused"
			default:
				return Snapshot{State: "unknown"}, fmt.Errorf("unsupported SCM service state code %q", code)
			}
		}
		if len(fields) >= 3 && strings.EqualFold(strings.TrimSuffix(fields[0], ":"), "PID") {
			value := fields[1]
			if value == ":" {
				value = fields[2]
			}
			var pid uint64
			if _, scanErr := fmt.Sscanf(value, "%d", &pid); scanErr == nil && pid <= 4294967295 {
				snap.ProcessID = uint32(pid)
			}
		}
	}
	if snap.State == "" {
		return snap, errors.New("SCM response did not contain a service state")
	}
	if snap.State == "running" {
		if snap.ProcessID == 0 {
			return Snapshot{State: "unknown"}, errors.New("running Dedicated Server service did not report a process ID")
		}
		creationTime, timeErr := processCreationTime(snap.ProcessID)
		if timeErr != nil {
			return Snapshot{State: "unknown"}, fmt.Errorf("inspect Dedicated Server process creation time: %w", timeErr)
		}
		snap.ProcessCreationTime = creationTime
	}
	return snap, nil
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
		return c.WaitForState(ctx, "running", 60*time.Second)
	}
	if state == "stopping" {
		if err := c.WaitForState(ctx, "stopped", 60*time.Second); err != nil {
			return err
		}
		return c.Start(ctx)
	}
	if state == "paused" {
		return errors.New("Dedicated Server service is paused; resume is not supported by this Agent")
	}
	_, commandErr := c.run(ctx, "start", DedicatedServerService)
	if commandErr == nil { return nil }
	// A concurrent controller may have started the service after preflight.
	observed, inspectErr := c.Query(ctx)
	if inspectErr == nil && observed == "running" { return nil }
	if inspectErr != nil {
		return fmt.Errorf("start command failed (%v); follow-up inspection failed: %w", commandErr, inspectErr)
	}
	return fmt.Errorf("start command failed; service state is %q: %w", observed, commandErr)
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
		return c.WaitForState(ctx, "stopped", 60*time.Second)
	}
	if state == "starting" {
		if err := c.WaitForState(ctx, "running", 60*time.Second); err != nil {
			return err
		}
		return c.Stop(ctx)
	}
	_, commandErr := c.run(ctx, "stop", DedicatedServerService)
	if commandErr == nil { return nil }
	// A concurrent controller may have stopped the service after preflight.
	observed, inspectErr := c.Query(ctx)
	if inspectErr == nil && observed == "stopped" { return nil }
	if inspectErr != nil {
		return fmt.Errorf("stop command failed (%v); follow-up inspection failed: %w", commandErr, inspectErr)
	}
	return fmt.Errorf("stop command failed; service state is %q: %w", observed, commandErr)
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
			return ctx.Err()
		case <-deadline.C:
			return fmt.Errorf("Dedicated Server service did not reach %s state", desired)
		case <-ticker.C:
		}
	}
}

func processCreationTime(pid uint32) (uint64, error) {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil { return 0, err }
	defer windows.CloseHandle(handle)
	var creation, exit, kernel, user windows.Filetime
	if err := windows.GetProcessTimes(handle, &creation, &exit, &kernel, &user); err != nil { return 0, err }
	return uint64(creation.HighDateTime)<<32 | uint64(creation.LowDateTime), nil
}
