package main

import (
	"errors"
	"io"
	"os"
	"strings"
	"testing"
	"time"
)

type failingReader struct{}

func (failingReader) Read([]byte) (int, error) { return 0, errors.New("read failed") }

type blockingReader struct{ release chan struct{} }

func (r blockingReader) Read([]byte) (int, error) {
	<-r.release
	return 0, io.EOF
}

func TestReadPairingCodeFromPipeDoesNotChangeTerminalMode(t *testing.T) {
	called := false
	value, err := readPairingCode(strings.NewReader("pszp_example\n"), false, func(bool) error {
		called = true
		return nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	if value != "pszp_example" {
		t.Fatalf("value = %q, want trimmed pairing code", value)
	}
	if called {
		t.Fatal("non-interactive input unexpectedly changed terminal mode")
	}
}

func TestReadPairingCodeRestoresEchoAfterReadError(t *testing.T) {
	var transitions []bool
	setEcho := func(enabled bool) error {
		transitions = append(transitions, enabled)
		return nil
	}
	_, err := readPairingCode(failingReader{}, true, setEcho, nil)
	if err == nil {
		t.Fatal("expected read error")
	}
	if len(transitions) != 2 || transitions[0] || !transitions[1] {
		t.Fatalf("terminal transitions = %#v, want [false true]", transitions)
	}
}

func TestReadPairingCodeRestoresEchoAfterSignal(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	signals := make(chan os.Signal, 1)
	signals <- os.Interrupt
	var transitions []bool
	setEcho := func(enabled bool) error {
		transitions = append(transitions, enabled)
		return nil
	}

	_, err := readPairingCode(blockingReader{release: release}, true, setEcho, signals)
	if err == nil || !strings.Contains(err.Error(), "interrupted") {
		t.Fatalf("error = %v, want interrupted input", err)
	}
	if len(transitions) != 2 || transitions[0] || !transitions[1] {
		t.Fatalf("terminal transitions = %#v, want [false true]", transitions)
	}
}

func TestReadPairingCodeReportsEchoRestoreFailure(t *testing.T) {
	calls := 0
	setEcho := func(enabled bool) error {
		calls++
		if enabled {
			return errors.New("restore failed")
		}
		return nil
	}
	_, err := readPairingCode(strings.NewReader("code\n"), true, setEcho, nil)
	if err == nil || !strings.Contains(err.Error(), "restore terminal echo") {
		t.Fatalf("error = %v, want echo-restore failure", err)
	}
	if calls != 2 {
		t.Fatalf("setEcho calls = %d, want 2", calls)
	}
}

func TestReadPairingCodeRejectsMissingEchoController(t *testing.T) {
	_, err := readPairingCode(strings.NewReader("code\n"), true, nil, nil)
	if err == nil {
		t.Fatal("expected missing echo controller error")
	}
}

func TestReadPairingCodeHonorsEOFWithoutTrailingNewline(t *testing.T) {
	value, err := readPairingCode(strings.NewReader("pszp_code"), false, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if value != "pszp_code" {
		t.Fatalf("value = %q, want EOF-terminated code", value)
	}
}

func TestReadPairingCodeSignalDoesNotWaitForBlockedReader(t *testing.T) {
	release := make(chan struct{})
	signals := make(chan os.Signal, 1)
	signals <- os.Interrupt
	started := time.Now()
	_, err := readPairingCode(blockingReader{release: release}, false, nil, signals)
	if err == nil {
		t.Fatal("expected interruption")
	}
	if time.Since(started) > time.Second {
		t.Fatal("signal handling waited for blocked input")
	}
	close(release)
}
