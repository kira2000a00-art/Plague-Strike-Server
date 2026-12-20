package scm

import (
	"context"
	"errors"
	"os"
	"strconv"
	"reflect"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

type fakeRunner struct {
	outputs []string
	errors  []error
	calls   [][]string
}

func (f *fakeRunner) Run(_ context.Context, path string, args ...string) ([]byte, error) {
	f.calls = append(f.calls, append([]string{path}, args...))
	i := len(f.calls) - 1
	var out string
	if i < len(f.outputs) { out = f.outputs[i] }
	var err error
	if i < len(f.errors) { err = f.errors[i] }
	return []byte(out), err
}

const scPath = "C:\\Windows\\System32\\sc.exe"

func stateOutput(code string) string {
	output := "SERVICE_NAME: PlagueStrikeDedicatedServer\n        STATE              : " + code + "  STATE"
	if code == "4" { output += "\n        PID                : " + strconv.Itoa(os.Getpid()) }
	return output
}

func TestNewRequiresAbsoluteSCExecutable(t *testing.T) {
	for _, path := range []string{"sc.exe", "C:\\Windows\\System32\\not-sc.exe"} {
		if _, err := New(path, &fakeRunner{}); err == nil {
			t.Fatalf("New(%q) unexpectedly succeeded", path)
		}
	}
}

func TestQueryMapsServiceStates(t *testing.T) {
	cases := []struct{ code, want string }{
		{"1", "stopped"}, {"2", "starting"}, {"3", "stopping"}, {"4", "running"}, {"7", "paused"},
	}
	for _, tc := range cases {
		r := &fakeRunner{outputs: []string{stateOutput(tc.code)}}
		c, err := New(scPath, r)
		if err != nil { t.Fatal(err) }
		got, err := c.Query(context.Background())
		if err != nil || got != tc.want { t.Fatalf("code %s: got %q, err %v", tc.code, got, err) }
		if !reflect.DeepEqual(r.calls[0][1:], []string{"queryex", DedicatedServerService}) {
			t.Fatalf("unexpected args: %#v", r.calls)
		}
	}
}

func TestStartAndStopWaitForTerminalServiceStates(t *testing.T) {
	r := &fakeRunner{outputs: []string{
		stateOutput("1"), "", stateOutput("4"),
		stateOutput("4"), "", stateOutput("1"),
	}}
	c, err := New(scPath, r)
	if err != nil { t.Fatal(err) }
	if err := c.Start(context.Background()); err != nil { t.Fatal(err) }
	if err := c.Stop(context.Background()); err != nil { t.Fatal(err) }
	want := [][]string{
		{scPath, "queryex", DedicatedServerService},
		{scPath, "start", DedicatedServerService},
		{scPath, "queryex", DedicatedServerService},
		{scPath, "queryex", DedicatedServerService},
		{scPath, "stop", DedicatedServerService},
		{scPath, "queryex", DedicatedServerService},
	}
	if !reflect.DeepEqual(r.calls, want) { t.Fatalf("calls mismatch:\n got %#v\nwant %#v", r.calls, want) }
}

func TestStartIsNoopWhenAlreadyRunning(t *testing.T) {
	r := &fakeRunner{outputs: []string{stateOutput("4")}}
	c, _ := New(scPath, r)
	if err := c.Start(context.Background()); err != nil { t.Fatal(err) }
	if len(r.calls) != 1 { t.Fatalf("expected query only, got %#v", r.calls) }
}

func TestStartFailsClosedWhenServiceIsPaused(t *testing.T) {
	r := &fakeRunner{outputs: []string{stateOutput("7")}}
	c, _ := New(scPath, r)
	if err := c.Start(context.Background()); err == nil {
		t.Fatal("start unexpectedly succeeded for a paused service")
	}
	if len(r.calls) != 1 {
		t.Fatalf("paused service should only be inspected, got %#v", r.calls)
	}
}

func TestStopIsNoopWhenAlreadyStopped(t *testing.T) {
	r := &fakeRunner{outputs: []string{stateOutput("1")}}
	c, _ := New(scPath, r)
	if err := c.Stop(context.Background()); err != nil { t.Fatal(err) }
	if len(r.calls) != 1 { t.Fatalf("expected query only, got %#v", r.calls) }
}

func TestStartAndStopFailClosedWhenInspectionFails(t *testing.T) {
	for _, operation := range []string{"start", "stop"} {
		r := &fakeRunner{errors: []error{errors.New("SCM unavailable")}}
		c, _ := New(scPath, r)
		var err error
		if operation == "start" { err = c.Start(context.Background()) } else { err = c.Stop(context.Background()) }
		if err == nil { t.Fatalf("%s unexpectedly succeeded", operation) }
		if len(r.calls) != 1 { t.Fatalf("%s issued command after failed inspection: %#v", operation, r.calls) }
	}
}

func TestStartWaitsWhenServiceIsAlreadyStarting(t *testing.T) {
	r := &fakeRunner{outputs: []string{stateOutput("2"), stateOutput("4")}}
	c, _ := New(scPath, r)
	if err := c.Start(context.Background()); err != nil { t.Fatal(err) }
	if len(r.calls) != 2 { t.Fatalf("expected two inspections and no start command, got %#v", r.calls) }
}

func TestStopWaitsWhenServiceIsAlreadyStopping(t *testing.T) {
	r := &fakeRunner{outputs: []string{stateOutput("3"), stateOutput("1")}}
	c, _ := New(scPath, r)
	if err := c.Stop(context.Background()); err != nil { t.Fatal(err) }
	if len(r.calls) != 2 { t.Fatalf("expected two inspections and no stop command, got %#v", r.calls) }
}

func TestStartTreatsConcurrentSuccessfulTransitionAsSuccess(t *testing.T) {
	r := &fakeRunner{
		outputs: []string{stateOutput("1"), "", stateOutput("4")},
		 errors: []error{nil, errors.New("service already running"), nil},
	}
	c, _ := New(scPath, r)
	if err := c.Start(context.Background()); err != nil { t.Fatal(err) }
	if len(r.calls) != 3 { t.Fatalf("expected preflight, start, and verification; got %#v", r.calls) }
}

func TestStopTreatsConcurrentSuccessfulTransitionAsSuccess(t *testing.T) {
	r := &fakeRunner{
		outputs: []string{stateOutput("4"), "", stateOutput("1")},
		errors: []error{nil, errors.New("service already stopped"), nil},
	}
	c, _ := New(scPath, r)
	if err := c.Stop(context.Background()); err != nil { t.Fatal(err) }
	if len(r.calls) != 3 { t.Fatalf("expected preflight, stop, and verification; got %#v", r.calls) }
}

func TestFailedTransitionWithUnconfirmedOutcomeIsIndeterminate(t *testing.T) {
	for _, tc := range []struct{ operation, initial, final string }{
		{"start", "1", "1"}, {"stop", "4", "4"},
	} {
		r := &fakeRunner{
			outputs: []string{stateOutput(tc.initial), "", stateOutput(tc.final)},
			errors: []error{nil, errors.New("SCM rejected transition"), nil},
		}
		c, _ := New(scPath, r)
		var err error
		if tc.operation == "start" { err = c.Start(context.Background()) } else { err = c.Stop(context.Background()) }
		if !errors.Is(err, ErrExecutionIndeterminate) {
			t.Fatalf("%s error = %v, want ErrExecutionIndeterminate", tc.operation, err)
		}
	}
}

func TestQueryRejectsMalformedAndFailedResponses(t *testing.T) {
	for _, r := range []*fakeRunner{{outputs: []string{"no state here"}}, {outputs: []string{stateOutput("99")}}, {errors: []error{errors.New("failure")}}} {
		c, _ := New(scPath, r)
		if _, err := c.Query(context.Background()); err == nil { t.Fatal("expected query failure") }
	}
}

func TestInspectReadsProcessID(t *testing.T) {
	pid := strconv.Itoa(os.Getpid())
	r := &fakeRunner{outputs: []string{"SERVICE_NAME: PlagueStrikeDedicatedServer\n        STATE              : 4  RUNNING\n        PID                : " + pid}}
	c, err := New(scPath, r)
	if err != nil { t.Fatal(err) }
	s, err := c.Inspect(context.Background())
	if err != nil { t.Fatal(err) }
	if s.State != "running" || s.ProcessID != uint32(os.Getpid()) || s.ProcessCreationTime == 0 { t.Fatalf("unexpected snapshot: %#v", s) }
	if !reflect.DeepEqual(r.calls[0][1:], []string{"queryex", DedicatedServerService}) { t.Fatalf("unexpected args: %#v", r.calls) }
}

func TestStartWaitsForStoppingServiceBeforeStarting(t *testing.T) {
	r := &fakeRunner{outputs: []string{
		stateOutput("3"), stateOutput("1"), stateOutput("1"), "", stateOutput("4"),
	}}
	c, _ := New(scPath, r)
	if err := c.Start(context.Background()); err != nil { t.Fatal(err) }
	want := [][]string{
		{scPath, "queryex", DedicatedServerService},
		{scPath, "queryex", DedicatedServerService},
		{scPath, "queryex", DedicatedServerService},
		{scPath, "start", DedicatedServerService},
		{scPath, "queryex", DedicatedServerService},
	}
	if !reflect.DeepEqual(r.calls, want) { t.Fatalf("calls mismatch: got %#v want %#v", r.calls, want) }
}

func TestStopWaitsForStartingServiceBeforeStopping(t *testing.T) {
	r := &fakeRunner{outputs: []string{
		stateOutput("2"), stateOutput("4"), stateOutput("4"), "", stateOutput("1"),
	}}
	c, _ := New(scPath, r)
	if err := c.Stop(context.Background()); err != nil { t.Fatal(err) }
	want := [][]string{
		{scPath, "queryex", DedicatedServerService},
		{scPath, "queryex", DedicatedServerService},
		{scPath, "queryex", DedicatedServerService},
		{scPath, "stop", DedicatedServerService},
		{scPath, "queryex", DedicatedServerService},
	}
	if !reflect.DeepEqual(r.calls, want) { t.Fatalf("calls mismatch: got %#v want %#v", r.calls, want) }
}

func TestProcessCreationTimeReadsCurrentProcess(t *testing.T) {
 creation, err := processCreationTime(uint32(os.Getpid()))
 if err != nil { t.Fatal(err) }
 if creation == 0 { t.Fatal("current process creation time is zero") }
}

func TestOpenProcessIdentityKeepsLiveProcessHandle(t *testing.T) {
 handle, creation, err := openProcessIdentity(uint32(os.Getpid()))
 if err != nil { t.Fatal(err) }
 defer windows.CloseHandle(handle)
 if creation == 0 { t.Fatal("current process creation time is zero") }
 var exitCode uint32
 if err := windows.GetExitCodeProcess(handle, &exitCode); err != nil { t.Fatal(err) }
 if exitCode != 259 { t.Fatalf("current process exit code = %d, want STILL_ACTIVE (259)", exitCode) }
}

func TestProcessCreationTimeRejectsMissingProcess(t *testing.T) {
 if _, err := processCreationTime(0); err == nil {
  t.Fatal("expected invalid process ID to fail")
 }
}


func TestStartAndStopWaitThroughPendingTransitions(t *testing.T) {
	r := &fakeRunner{outputs: []string{
		stateOutput("1"), "", stateOutput("2"), stateOutput("4"),
		stateOutput("4"), "", stateOutput("3"), stateOutput("1"),
	}}
	c, err := New(scPath, r)
	if err != nil { t.Fatal(err) }
	if err := c.Start(context.Background()); err != nil { t.Fatal(err) }
	if err := c.Stop(context.Background()); err != nil { t.Fatal(err) }
	if len(r.calls) != 8 {
		t.Fatalf("expected preflight, command, and two state polls per transition; got %#v", r.calls)
	}
	if got := r.calls[2][1]; got != "queryex" { t.Fatalf("start did not verify transition: %#v", r.calls) }
	if got := r.calls[3][1]; got != "queryex" { t.Fatalf("start did not wait for running: %#v", r.calls) }
	if got := r.calls[6][1]; got != "queryex" { t.Fatalf("stop did not verify transition: %#v", r.calls) }
	if got := r.calls[7][1]; got != "queryex" { t.Fatalf("stop did not wait for stopped: %#v", r.calls) }
}


func TestWaitForStateTimeoutIsIndeterminate(t *testing.T) {
	r := &fakeRunner{outputs: []string{stateOutput("2")}}
	c, _ := New(scPath, r)
	err := c.WaitForState(context.Background(), "running", 20*time.Millisecond)
	if !errors.Is(err, ErrExecutionIndeterminate) {
		t.Fatalf("timeout error = %v, want ErrExecutionIndeterminate", err)
	}
}

func TestStartFollowUpInspectionFailureIsIndeterminate(t *testing.T) {
	r := &fakeRunner{
		outputs: []string{stateOutput("1"), "", ""},
		errors: []error{nil, errors.New("SCM start failed"), errors.New("SCM query failed")},
	}
	c, _ := New(scPath, r)
	err := c.Start(context.Background())
	if !errors.Is(err, ErrExecutionIndeterminate) {
		t.Fatalf("start error = %v, want ErrExecutionIndeterminate", err)
	}
}

func TestStartTimeoutAfterAcceptedCommandIsIndeterminate(t *testing.T) {
	r := &fakeRunner{
		outputs: []string{stateOutput("1"), "", stateOutput("2"), stateOutput("2")},
	}
	c, _ := New(scPath, r)
	c.transitionTimeout = 20 * time.Millisecond
	err := c.Start(context.Background())
	if !errors.Is(err, ErrExecutionIndeterminate) {
		t.Fatalf("start error = %v, want ErrExecutionIndeterminate", err)
	}
}


func TestStopTimeoutAfterAcceptedCommandIsIndeterminate(t *testing.T) {
	r := &fakeRunner{
		outputs: []string{stateOutput("4"), "", stateOutput("3"), stateOutput("3")},
	}
	c, _ := New(scPath, r)
	c.transitionTimeout = 20 * time.Millisecond
	err := c.Stop(context.Background())
	if !errors.Is(err, ErrExecutionIndeterminate) {
		t.Fatalf("stop error = %v, want ErrExecutionIndeterminate", err)
	}
}
