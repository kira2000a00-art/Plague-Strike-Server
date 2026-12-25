package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/kira2000a00-art/Plague-Strike-Server/agent/linux/internal/agent"
)

func main() {
	path := flag.String("config", "/etc/psz-community-agent/config.json", "Agent config file")
	checkConfig := flag.Bool("check-config", false, "Validate config and exit without starting the Agent")
	enroll := flag.Bool("enroll", false, "Redeem a one-time owner pairing code and create a protected config file")
	apiBaseURL := flag.String("api-base-url", "", "Backend HTTPS origin used with --enroll")
	outputConfig := flag.String("output-config", "/root/psz-agent-bootstrap/config.json", "New config path used with --enroll")
	flag.Parse()

	if *enroll {
		if *checkConfig {
			fail("choose either --enroll or --check-config")
		}
		if *apiBaseURL == "" {
			fail("--api-base-url is required with --enroll")
		}
		if flag.NArg() != 0 {
			fail("unexpected positional arguments")
		}
		fmt.Fprintln(os.Stdout, "Paste the one-time pairing code and press Enter. Do not pass it as a command-line argument.")
		reader := bufio.NewReader(io.LimitReader(os.Stdin, 256))
		pairingCode, err := reader.ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			fail("could not read pairing code")
		}
		pairingCode = strings.TrimSpace(pairingCode)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		serverID, err := agent.Enroll(ctx, *apiBaseURL, pairingCode, *outputConfig)
		if err != nil {
			fail("enrollment failed: " + err.Error())
		}
		fmt.Fprintf(os.Stdout, "Enrollment successful. Community server ID: %s\nProtected config created at: %s\n", serverID, *outputConfig)
		return
	}

	if *apiBaseURL != "" || *outputConfig != "/root/psz-agent-bootstrap/config.json" {
		fail("--api-base-url and --output-config can only be used with --enroll")
	}
	if flag.NArg() != 0 {
		fail("unexpected positional arguments")
	}
	cfg, err := agent.LoadConfig(*path)
	if err != nil {
		fail("configuration rejected: " + err.Error())
	}
	if *checkConfig {
		fmt.Fprintln(os.Stdout, "configuration valid")
		return
	}
	a, err := agent.New(cfg)
	if err != nil {
		fail("Agent initialization failed: " + err.Error())
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err = a.Run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, "Agent stopped:", err)
		os.Exit(1)
	}
}

func fail(message string) {
	fmt.Fprintln(os.Stderr, message)
	os.Exit(2)
}
