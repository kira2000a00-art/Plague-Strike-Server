package scm

import (
	"context"
	"errors"
	"reflect"
	"testing"
)

type fakeRunner struct {
	output string
	err error
	path string
	args []string
}

func (f *fakeRunner) Run(_ context.Context, path string, args ...string) ([]byte, error) {
	f.path = path
	f.args = append([]string(nil), args...)
	return []byte(f.output), f.err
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
		r := &fakeRunner{output: "SERVICE_NAME: PlagueStrikeDedicatedServer\n        STATE              : " + tc.code + "  RUNNING"}
		c, err := New("C:\\Windows\\System32\\sc.exe", r)
		if err != nil { t.Fatal(err) }
		got, err := c.Query(context.Background())
		if err != nil || got != tc.want { t.Fatalf("code %s: got %q, err %v", tc.code, got, err) }
		if !reflect.DeepEqual(r.args, []string{"queryex", DedicatedServerService}) { t.Fatalf("unexpected args: %#v", r.args) }
	}
}

func TestStartAndStopUseOnlyFixedService(t *testing.T) {
	r := &fakeRunner{}
	c, _ := New("C:\\Windows\\System32\\sc.exe", r)
	if err := c.Start(context.Background()); err != nil { t.Fatal(err) }
	if !reflect.DeepEqual(r.args, []string{"start", DedicatedServerService}) { t.Fatalf("unexpected start args: %#v", r.args) }
	if err := c.Stop(context.Background()); err != nil { t.Fatal(err) }
	if !reflect.DeepEqual(r.args, []string{"stop", DedicatedServerService}) { t.Fatalf("unexpected stop args: %#v", r.args) }
}

func TestQueryRejectsMalformedAndFailedResponses(t *testing.T) {
	for _, r := range []*fakeRunner{{output: "no state here"}, {err: errors.New("failure")}} {
		c, _ := New("C:\\Windows\\System32\\sc.exe", r)
		if _, err := c.Query(context.Background()); err == nil { t.Fatal("expected query failure") }
	}
}

func TestInspectReadsProcessID(t *testing.T) {
	r := &fakeRunner{output:"SERVICE_NAME: PlagueStrikeDedicatedServer\n        STATE              : 4  RUNNING\n        PID                : 2468"}
	c,err:=New("C:\\Windows\\System32\\sc.exe",r);if err!=nil{t.Fatal(err)}
	s,err:=c.Inspect(context.Background());if err!=nil{t.Fatal(err)}
	if s.State!="running"||s.ProcessID!=2468{t.Fatalf("unexpected snapshot: %#v",s)}
	if !reflect.DeepEqual(r.args,[]string{"queryex",DedicatedServerService}){t.Fatalf("unexpected args: %#v",r.args)}
}
