package protocol

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

func response(status int, body string, headers http.Header) *http.Response {
	if headers == nil {
		headers = make(http.Header)
	}
	return &http.Response{
		StatusCode: status,
		Header:     headers,
		Body:       io.NopCloser(strings.NewReader(body)),
		Request:    nil,
	}
}

func testClient(t *testing.T, credential string, transport roundTripFunc) *Client {
	t.Helper()
	client, err := NewClient("https://backend.example", credential, ClientOptions{Timeout: 3 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	client.httpClient.Transport = transport
	return client
}

func TestNewClientRequiresHTTPSOrigin(t *testing.T) {
	for _, baseURL := range []string{
		"http://backend.example",
		"https://",
		"https://user:pass@backend.example",
		"https://backend.example/path",
		"https://backend.example?token=x",
	} {
		if _, err := NewClient(baseURL, "", ClientOptions{}); !errors.Is(err, ErrInvalidBaseURL) {
			t.Fatalf("NewClient(%q) error = %v, want ErrInvalidBaseURL", baseURL, err)
		}
	}
}

func TestEnrollDoesNotSendBearerCredential(t *testing.T) {
	client := testClient(t, "", func(request *http.Request) (*http.Response, error) {
		if request.URL.Scheme != "https" || request.URL.Path != "/v1/community-agent/enroll" {
			t.Fatalf("unexpected request URL: %s", request.URL)
		}
		if request.Header.Get("Authorization") != "" {
			t.Fatal("enrollment must not send an Agent bearer credential")
		}
		var body EnrollmentRequest
		if err := json.NewDecoder(request.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body.ProtocolVersion != "1" || body.PairingCode != "pszp_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" {
			t.Fatalf("unexpected enrollment body: %#v", body)
		}
		return response(http.StatusCreated, `{
			"communityServerId":"11111111-1111-4111-8111-111111111111",
			"credentialId":"22222222-2222-4222-8222-222222222222",
			"agentCredential":"psza_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
			"protocolVersion":1,
			"heartbeatIntervalSeconds":15
		}`, nil), nil
	})
	result, err := client.Enroll(context.Background(), "pszp_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB")
	if err != nil {
		t.Fatal(err)
	}
	if result.HeartbeatIntervalSeconds != 15 || result.ProtocolVersion != Version {
		t.Fatalf("unexpected enrollment response: %#v", result)
	}
}

func TestAuthenticatedRequestUsesBearerAndExactHeartbeatPath(t *testing.T) {
	client := testClient(t, "psza_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", func(request *http.Request) (*http.Response, error) {
		if request.URL.Path != "/v1/community-agent/heartbeat" {
			t.Fatalf("unexpected path: %s", request.URL.Path)
		}
		if request.Header.Get("Authorization") != "Bearer psza_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" {
			t.Fatalf("unexpected Authorization header: %q", request.Header.Get("Authorization"))
		}
		return response(http.StatusOK, `{
			"accepted":true,
			"serverTime":"2026-12-18T12:00:00Z",
			"nextHeartbeatSeconds":15,
			"commandPollAfterSeconds":0
		}`, nil), nil
	})
	result, err := client.Heartbeat(context.Background(), HeartbeatRequest{
		ProtocolVersion: Version, AgentVersion: "0.1.0",
		ProcessGeneration: "33333333-3333-4333-8333-333333333333",
		Sequence: 1, ServerProcessState: "unknown",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !result.Accepted || result.NextHeartbeatSeconds != 15 {
		t.Fatalf("unexpected heartbeat response: %#v", result)
	}
}

func TestPollRejectsMoreThanOneCommand(t *testing.T) {
	client := testClient(t, "psza_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", func(request *http.Request) (*http.Response, error) {
		return response(http.StatusOK, `{"commands":[{},{}]}`, nil), nil
	})
	_, err := client.Poll(context.Background(), PollRequest{
		ProtocolVersion: Version,
		ProcessGeneration: "33333333-3333-4333-8333-333333333333",
	})
	if err == nil || !strings.Contains(err.Error(), "more than one command") {
		t.Fatalf("Poll error = %v, want multiple-command rejection", err)
	}
}

func TestAPIErrorIsStructuredAndRetryAfterIsParsed(t *testing.T) {
	headers := make(http.Header)
	headers.Set("Retry-After", "60")
	client := testClient(t, "psza_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", func(_ *http.Request) (*http.Response, error) {
		return response(http.StatusTooManyRequests,
			`{"errorCode":"RATE_LIMITED","message":"Slow down","requestId":"req-123"}`, headers), nil
	})
	_, err := client.Heartbeat(context.Background(), HeartbeatRequest{
		ProtocolVersion: Version, AgentVersion: "0.1.0",
		ProcessGeneration: "33333333-3333-4333-8333-333333333333",
		Sequence: 1, ServerProcessState: "unknown",
	})
	var apiError *APIError
	if !errors.As(err, &apiError) {
		t.Fatalf("error = %v, want *APIError", err)
	}
	if apiError.StatusCode != http.StatusTooManyRequests ||
		apiError.ErrorCode != "RATE_LIMITED" ||
		apiError.RequestID != "req-123" ||
		apiError.RetryAfter != 60*time.Second {
		t.Fatalf("unexpected API error: %#v", apiError)
	}
}

func TestResponseBodyIsBounded(t *testing.T) {
	client := testClient(t, "psza_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", func(_ *http.Request) (*http.Response, error) {
		return response(http.StatusOK, strings.Repeat("x", maxResponseBytes+1), nil), nil
	})
	_, err := client.Heartbeat(context.Background(), HeartbeatRequest{
		ProtocolVersion: Version, AgentVersion: "0.1.0",
		ProcessGeneration: "33333333-3333-4333-8333-333333333333",
		Sequence: 1, ServerProcessState: "unknown",
	})
	if !errors.Is(err, ErrResponseTooBig) {
		t.Fatalf("error = %v, want ErrResponseTooBig", err)
	}
}

func TestAuthenticatedCallRequiresEnrollment(t *testing.T) {
	client := testClient(t, "", func(_ *http.Request) (*http.Response, error) {
		t.Fatal("transport must not be called without an enrolled credential")
		return nil, nil
	})
	_, err := client.Poll(context.Background(), PollRequest{
		ProtocolVersion: Version,
		ProcessGeneration: "33333333-3333-4333-8333-333333333333",
	})
	if err == nil || !strings.Contains(err.Error(), "not enrolled") {
		t.Fatalf("Poll error = %v, want not-enrolled error", err)
	}
}


func TestPollRejectsUnsupportedOperationAndUnsafeParameters(t *testing.T) {
	cases := []string{
		`{"commands":[{"commandId":"44444444-4444-4444-8444-444444444444","communityServerId":"11111111-1111-4111-8111-111111111111","operation":"server.update","issuedAt":"2026-12-18T12:00:00Z","expiresAt":"2026-12-18T12:05:00Z","idempotencyKey":"k","parameters":{},"protocolVersion":1}]}`,
		`{"commands":[{"commandId":"44444444-4444-4444-8444-444444444444","communityServerId":"11111111-1111-4111-8111-111111111111","operation":"server.stop","issuedAt":"2026-12-18T12:00:00Z","expiresAt":"2026-12-18T12:05:00Z","idempotencyKey":"k","parameters":{"gracefulTimeoutSeconds":121},"protocolVersion":1}]}`,
		`{"commands":[{"commandId":"44444444-4444-4444-8444-444444444444","communityServerId":"11111111-1111-4111-8111-111111111111","operation":"server.start","issuedAt":"2026-12-18T12:00:00Z","expiresAt":"2026-12-18T12:05:00Z","idempotencyKey":"k","parameters":{"shell":"echo unsafe"},"protocolVersion":1}]}`,
	}
	for _, body := range cases {
		client := testClient(t, "psza_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", func(_ *http.Request) (*http.Response, error) {
			return response(http.StatusOK, body, nil), nil
		})
		_, err := client.Poll(context.Background(), PollRequest{
			ProtocolVersion: Version,
			ProcessGeneration: "33333333-3333-4333-8333-333333333333",
		})
		if err == nil {
			t.Fatalf("Poll accepted unsafe command response: %s", body)
		}
	}
}
