package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"unsafe"
)

type pairingReadResult struct {
	value string
	err   error
}

// terminalEchoController captures the original terminal mode and returns a
// setter that always derives changes from that snapshot. Enabling echo thus
// restores the exact original local flags rather than assuming ECHO was on.
func terminalEchoController(file *os.File) (func(bool) error, error) {
	if file == nil {
		return nil, errors.New("terminal input is unavailable")
	}
	var original syscall.Termios
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, file.Fd(), uintptr(syscall.TCGETS), uintptr(unsafe.Pointer(&original)))
	if errno != 0 {
		return nil, fmt.Errorf("read terminal settings: %w", errno)
	}
	return func(enabled bool) error {
		updated := original
		if !enabled {
			updated.Lflag &^= syscall.ECHO
		}
		_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, file.Fd(), uintptr(syscall.TCSETS), uintptr(unsafe.Pointer(&updated)))
		if errno != 0 {
			return fmt.Errorf("update terminal settings: %w", errno)
		}
		return nil
	}, nil
}

// readPairingCode hides input only for an interactive terminal. A signal or
// read failure restores the captured terminal mode before returning.
func readPairingCode(input io.Reader, interactive bool, setEcho func(bool) error, signals <-chan os.Signal) (string, error) {
	if input == nil {
		return "", errors.New("pairing-code input is unavailable")
	}
	if interactive {
		if setEcho == nil {
			return "", errors.New("terminal echo controller is unavailable")
		}
		if err := setEcho(false); err != nil {
			return "", fmt.Errorf("disable terminal echo: %w", err)
		}
	}

	restore := func() error {
		if !interactive {
			return nil
		}
		if err := setEcho(true); err != nil {
			return fmt.Errorf("restore terminal echo: %w", err)
		}
		return nil
	}

	result := make(chan pairingReadResult, 1)
	go func() {
		line, err := bufio.NewReader(io.LimitReader(input, 256)).ReadString('\n')
		result <- pairingReadResult{value: line, err: err}
	}()

	select {
	case read := <-result:
		restoreErr := restore()
		if restoreErr != nil {
			return "", restoreErr
		}
		if read.err != nil && !errors.Is(read.err, io.EOF) {
			return "", errors.New("read pairing code")
		}
		return strings.TrimSpace(read.value), nil
	case <-signals:
		restoreErr := restore()
		if restoreErr != nil {
			return "", restoreErr
		}
		return "", errors.New("pairing-code input interrupted")
	}
}
