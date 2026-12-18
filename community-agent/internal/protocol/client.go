package protocol

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	maxResponseBytes = 64 << 10
	defaultTimeout   = 35 * time.Second
)

var (
	pairingCodePattern = regexp.MustCompile(`^pszp_[A-Za-z0-9_-]{43}package protocol

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	maxResponseBytes = 64 << 10
	defaultTimeout   = 35 * time.Second
)

)
	agentCredentialPattern = regexp.MustCompile(`^psza_[A-Za-z0-9_-]{43}package protocol

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	maxResponseBytes = 64 << 10
	defaultTimeout   = 35 * time.Second
)

)
	ErrInvalidBaseURL = errors.New("backend URL must be an HTTPS origin")
	ErrResponseTooBig = errors.New("backend response exceeds configured limit")
)

type APIError struct {
	StatusCode int
	ErrorCode  string
	Message    string
	RequestID  string
	RetryAfter time.Duration
}

func (e *APIError) Error() string {
	if e.ErrorCode == "" {
		return fmt.Sprintf("community backend returned HTTP %d", e.StatusCode)
	}
	return fmt.Sprintf("community backend returned HTTP %d (%s)", e.StatusCode, e.ErrorCode)
}

type Client struct {
	baseURL    *url.URL
	credential string
	httpClient *http.Client
}

type ClientOptions struct {
	Timeout time.Duration
}

func NewClient(baseURL, credential string, options ClientOptions) (*Client, error) {
	parsed, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil || parsed == nil || parsed.Scheme != "https" || parsed.Host == "" ||
		parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" ||
		(parsed.Path != "" && parsed.Path != "/") {
		return nil, ErrInvalidBaseURL
	}
	if credential != "" && !agentCredentialPattern.MatchString(credential) {
		return nil, errors.New("Agent credential is invalid")
	}
	timeout := options.Timeout
	if timeout == 0 {
		timeout = defaultTimeout
	}
	if timeout < time.Second || timeout > 2*time.Minute {
		return nil, errors.New("HTTP timeout must be between 1 second and 2 minutes")
	}

	transport := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           (&net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}).DialContext,
		TLSClientConfig:       &tls.Config{MinVersion: tls.VersionTLS12},
		TLSHandshakeTimeout:   5 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
		ExpectContinueTimeout: time.Second,
		ForceAttemptHTTP2:     true,
	}
	client := &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	return &Client{baseURL: parsed, credential: credential, httpClient: client}, nil
}

func (c *Client) Enroll(ctx context.Context, pairingCode string) (*EnrollmentResponse, error) {
	if !pairingCodePattern.MatchString(pairingCode) {
		return nil, errors.New("pairing code is invalid")
	}
	body := EnrollmentRequest{ProtocolVersion: "1", PairingCode: pairingCode}
	var response EnrollmentResponse
	if err := c.do(ctx, http.MethodPost, "/v1/community-agent/enroll", body, false, &response); err != nil {
		return nil, err
	}
	if response.ProtocolVersion != Version || response.CommunityServerID == "" ||
		response.CredentialID == "" || response.AgentCredential == "" ||
		response.HeartbeatIntervalSeconds < 1 || response.HeartbeatIntervalSeconds > 3600 {
		return nil, errors.New("backend returned an invalid enrollment response")
	}
	return &response, nil
}

func (c *Client) Heartbeat(ctx context.Context, request HeartbeatRequest) (*HeartbeatResponse, error) {
	if request.ProtocolVersion != Version {
		return nil, errors.New("unsupported protocol version")
	}
	var response HeartbeatResponse
	if err := c.do(ctx, http.MethodPost, "/v1/community-agent/heartbeat", request, true, &response); err != nil {
		return nil, err
	}
	if !response.Accepted || response.NextHeartbeatSeconds < 1 ||
		response.NextHeartbeatSeconds > 3600 || response.CommandPollAfterSeconds < 0 ||
		response.CommandPollAfterSeconds > 3600 {
		return nil, errors.New("backend returned an invalid heartbeat response")
	}
	return &response, nil
}

func (c *Client) Poll(ctx context.Context, request PollRequest) (*PollResponse, error) {
	if request.ProtocolVersion != Version || request.ProcessGeneration == "" {
		return nil, errors.New("poll request is invalid")
	}
	var response PollResponse
	if err := c.do(ctx, http.MethodPost, "/v1/community-agent/commands/poll", request, true, &response); err != nil {
		return nil, err
	}
	if len(response.Commands) > 1 {
		return nil, errors.New("backend returned more than one command in a poll response")
	}
	for _, command := range response.Commands {
		if command.ProtocolVersion != Version || command.CommandID == "" ||
			command.CommunityServerID == "" || command.IdempotencyKey == "" ||
			command.ExpiresAt.IsZero() || command.IssuedAt.IsZero() ||
			!command.ExpiresAt.After(command.IssuedAt) || !validCommandParameters(command.Operation, command.Parameters) {
			return nil, errors.New("backend returned an invalid or unsupported command")
		}
	}
	return &response, nil
}


func validCommandParameters(operation string, parameters map[string]any) bool {
	if parameters == nil {
		parameters = map[string]any{}
	}
	switch operation {
	case "server.start", "server.status.refresh":
		return len(parameters) == 0
	case "server.stop", "server.restart":
		if len(parameters) != 1 {
			return false
		}
		value, ok := parameters["gracefulTimeoutSeconds"]
		if !ok {
			return false
		}
		seconds, ok := value.(float64)
		return ok && seconds >= 1 && seconds <= 120 && seconds == float64(int(seconds))
	default:
		return false
	}
}

func (c *Client) Acknowledge(ctx context.Context, commandID string, request AckRequest) (*CommandResponse, error) {
	if commandID == "" || request.ProcessGeneration == "" ||
		(request.State != "accepted" && request.State != "rejected") {
		return nil, errors.New("acknowledgement request is invalid")
	}
	var response CommandResponse
	path := "/v1/community-agent/commands/" + url.PathEscape(commandID) + "/ack"
	if err := c.do(ctx, http.MethodPost, path, request, true, &response); err != nil {
		return nil, err
	}
	return &response, nil
}

func (c *Client) ReportResult(ctx context.Context, commandID string, request CommandResultRequest) (*CommandResponse, error) {
	if commandID == "" || request.ProcessGeneration == "" ||
		(request.State != "running" && request.State != "succeeded" && request.State != "failed") {
		return nil, errors.New("command result request is invalid")
	}
	var response CommandResponse
	path := "/v1/community-agent/commands/" + url.PathEscape(commandID) + "/result"
	if err := c.do(ctx, http.MethodPost, path, request, true, &response); err != nil {
		return nil, err
	}
	return &response, nil
}

func (c *Client) do(ctx context.Context, method, path string, payload any, authenticated bool, output any) error {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return errors.New("could not encode Agent request")
	}
	target := *c.baseURL
	target.Path = strings.TrimSuffix(target.Path, "/") + path
	request, err := http.NewRequestWithContext(ctx, method, target.String(), bytes.NewReader(encoded))
	if err != nil {
		return errors.New("could not create Agent request")
	}
	request.Header.Set("Content-Type", "application/json; charset=utf-8")
	request.Header.Set("Accept", "application/json")
	if authenticated {
		if c.credential == "" {
			return errors.New("Agent credential is not enrolled")
		}
		request.Header.Set("Authorization", "Bearer "+c.credential)
	}
	response, err := c.httpClient.Do(request)
	if err != nil {
		return errors.New("community backend request failed")
	}
	defer response.Body.Close()

	limited := io.LimitReader(response.Body, maxResponseBytes+1)
	body, err := io.ReadAll(limited)
	if err != nil {
		return errors.New("could not read community backend response")
	}
	if len(body) > maxResponseBytes {
		return ErrResponseTooBig
	}
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		apiError := &APIError{StatusCode: response.StatusCode}
		var parsed APIErrorBody
		if json.Unmarshal(body, &parsed) == nil {
			apiError.ErrorCode = parsed.ErrorCode
			apiError.Message = parsed.Message
			apiError.RequestID = parsed.RequestID
		}
		if seconds, parseErr := strconv.Atoi(response.Header.Get("Retry-After")); parseErr == nil && seconds > 0 {
			apiError.RetryAfter = time.Duration(seconds) * time.Second
		}
		return apiError
	}
	if output == nil {
		return nil
	}
	if err := json.Unmarshal(body, output); err != nil {
		return errors.New("community backend returned invalid JSON")
	}
	return nil
}
