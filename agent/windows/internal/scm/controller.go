package scm

import (
	"context"
	"errors"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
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
		return "", fmt.Errorf("Windows service control operation failed")
	}
	return string(out), nil
}

func (c *Controller) Query(ctx context.Context) (string, error) {
	out, err := c.run(ctx, "query", DedicatedServerService)
	if err != nil {
		return "unknown", err
	}
	for _, line := range strings.Split(out, "\n") {
		fields := strings.Fields(strings.TrimSpace(line))
		if len(fields) >= 3 && strings.EqualFold(strings.TrimSuffix(fields[0], ":"), "STATE") {
			code := fields[1]
			if code == ":" && len(fields) >= 4 { code = fields[2] }
			switch code {
			case "1":
				return "stopped", nil
			case "2":
				return "starting", nil
			case "3":
				return "stopping", nil
			case "4":
				return "running", nil
			case "7":
				return "paused", nil
			default:
				return "unknown", nil
			}
		}
	}
	return "unknown", errors.New("SCM response did not contain a service state")
}

func (c *Controller) Start(ctx context.Context) error {
	_, err := c.run(ctx, "start", DedicatedServerService)
	return err
}

func (c *Controller) Stop(ctx context.Context) error {
	_, err := c.run(ctx, "stop", DedicatedServerService)
	return err
}

func (c *Controller) WaitForState(ctx context.Context, desired string, timeout time.Duration) error {
	deadline := time.NewTimer(timeout)
	defer deadline.Stop()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		state, err := c.Query(ctx)
		if err == nil && state == desired { return nil }
		select {
		case <-ctx.Done(): return ctx.Err()
		case <-deadline.C: return fmt.Errorf("Dedicated Server service did not reach %s state", desired)
		case <-ticker.C:
		}
	}
}
