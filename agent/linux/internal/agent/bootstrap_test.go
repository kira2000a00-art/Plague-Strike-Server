package agent

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

const (
	testServerID     = "123e4567-e89b-42d3-a456-426614174000"
	testCredentialID = "123e4567-e89b-42d3-a456-426614174001"
)

var (
	testPairingCode = "pszp_" + strings.Repeat("B", 43)
	testAgentToken  = "psza_" + strings.Repeat("A", 43)
)

func TestEnrollRedeemsPairingCodeAndWritesPrivateConfig(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/v1/community-agent/enroll" {
			t.Errorf("unexpected enrollment request: %s %s", r.Method, r.URL.Path)
		}
		if r.Header.Get("Authorization") != "" {
			t.Errorf("enrollment must not send a bearer credential")
		}
		var request enrollmentRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Errorf("decode enrollment request: %v", err)
			return
		}
		if request.ProtocolVersion != "1" || request.PairingCode != testPairingCode {
			t.Errorf("unexpected enrollment body: %#v", request)
		}
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(enrollmentResponse{
			CommunityServerID: testServerID,
			CredentialID:      testCredentialID,
			AgentCredential:   testAgentToken,
			ProtocolVersion:   1,
		})
	}))
	defer server.Close()

	output := filepath.Join(t.TempDir(), "private", "config.json")
	serverID, err := enrollWithClient(context.Background(), server.URL, testPairingCode, output, server.Client())
	if err != nil {
		t.Fatal(err)
	}
	if serverID != testServerID {
		t.Fatalf("server ID = %q, want %q", serverID, testServerID)
	}
	info, err := os.Stat(output)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0600 {
		t.Fatalf("config mode = %o, want 0600", info.Mode().Perm())
	}
	config, err := LoadConfig(output)
	if err != nil {
		t.Fatal(err)
	}
	if config.AgentCredential != testAgentToken || config.CommunityServerID != testServerID {
		t.Fatalf("persisted config does not contain the enrollment result: %#v", config)
	}
}

func TestEnrollRejectsInvalidPairingCodeBeforeNetwork(t *testing.T) {
	output := filepath.Join(t.TempDir(), "config.json")
	_, err := enrollWithClient(context.Background(), "https://api.example.test", "not-a-pairing-code", output, nil)
	if err == nil || !strings.Contains(err.Error(), "pairing code is invalid") {
		t.Fatalf("error = %v, want invalid pairing code", err)
	}
	if _, statErr := os.Stat(output); !os.IsNotExist(statErr) {
		t.Fatalf("config unexpectedly exists after invalid code: %v", statErr)
	}
}

func TestEnrollRejectsHTTPBackendOrigin(t *testing.T) {
	_, err := enrollWithClient(context.Background(), "http://api.example.test", testPairingCode, filepath.Join(t.TempDir(), "config.json"), nil)
	if err == nil || !strings.Contains(err.Error(), "HTTPS origin") {
		t.Fatalf("error = %v, want HTTPS-origin rejection", err)
	}
}

func TestEnrollDoesNotOverwriteExistingConfigOrConsumePairingCode(t *testing.T) {
	requests := 0
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests++
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(enrollmentResponse{
			CommunityServerID: testServerID,
			CredentialID:      testCredentialID,
			AgentCredential:   testAgentToken,
			ProtocolVersion:   1,
		})
	}))
	defer server.Close()

	output := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(output, []byte("keep-existing-config"), 0600); err != nil {
		t.Fatal(err)
	}
	_, err := enrollWithClient(context.Background(), server.URL, testPairingCode, output, server.Client())
	if err == nil || !strings.Contains(err.Error(), "refusing to overwrite") {
		t.Fatalf("error = %v, want no-overwrite rejection", err)
	}
	content, readErr := os.ReadFile(output)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if string(content) != "keep-existing-config" {
		t.Fatalf("existing config was modified: %q", content)
	}
	if requests != 0 {
		t.Fatalf("Backend received %d request(s); existing destination must be rejected before consuming pairing code", requests)
	}
}

func TestEnrollRejectsInvalidBackendEnrollmentResponse(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusCreated)
		_, _ = w.Write([]byte(`{"communityServerId":"bad","credentialId":"bad","agentCredential":"secret","protocolVersion":1}`))
	}))
	defer server.Close()

	_, err := enrollWithClient(context.Background(), server.URL, testPairingCode, filepath.Join(t.TempDir(), "config.json"), server.Client())
	if err == nil || !strings.Contains(err.Error(), "failed validation") {
		t.Fatalf("error = %v, want enrollment-response validation failure", err)
	}
}

func TestEnrollReportsExpiredPairingCodeWithoutReadingSecretBody(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "PAIRING_CODE_INVALID_OR_EXPIRED", http.StatusUnauthorized)
	}))
	defer server.Close()

	_, err := enrollWithClient(context.Background(), server.URL, testPairingCode, filepath.Join(t.TempDir(), "config.json"), server.Client())
	if err == nil || !strings.Contains(err.Error(), "invalid, expired, or already used") {
		t.Fatalf("error = %v, want generic expired-pairing error", err)
	}
	if strings.Contains(err.Error(), "PAIRING_CODE_INVALID_OR_EXPIRED") {
		t.Fatal("error exposed raw Backend response")
	}
}

func TestEnrollRejectsSymlinkedConfigDirectory(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(enrollmentResponse{
			CommunityServerID: testServerID,
			CredentialID:      testCredentialID,
			AgentCredential:   testAgentToken,
			ProtocolVersion:   1,
		})
	}))
	defer server.Close()

	root := t.TempDir()
	target := filepath.Join(root, "target")
	if err := os.Mkdir(target, 0700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(root, "linked")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	output := filepath.Join(link, "config.json")
	_, err := enrollWithClient(context.Background(), server.URL, testPairingCode, output, server.Client())
	if err == nil || !strings.Contains(err.Error(), "must not contain symlinks") {
		t.Fatalf("error = %v, want symlink-directory rejection", err)
	}
	if _, statErr := os.Stat(filepath.Join(target, "config.json")); !os.IsNotExist(statErr) {
		t.Fatalf("config unexpectedly created through symlink: %v", statErr)
	}
}

func TestEnrollRejectsWorldWritableConfigDirectoryBeforeRedeemingPairingCode(t *testing.T) {
	requests := 0
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests++
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(enrollmentResponse{
			CommunityServerID: testServerID,
			CredentialID:      testCredentialID,
			AgentCredential:   testAgentToken,
			ProtocolVersion:   1,
		})
	}))
	defer server.Close()

	directory := filepath.Join(t.TempDir(), "shared")
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(directory, 0777); err != nil {
		t.Fatal(err)
	}
	_, err := enrollWithClient(context.Background(), server.URL, testPairingCode, filepath.Join(directory, "config.json"), server.Client())
	if err == nil || !strings.Contains(err.Error(), "not group/world writable") {
		t.Fatalf("error = %v, want writable-directory rejection", err)
	}
	if requests != 0 {
		t.Fatalf("Backend received %d request(s); unsafe destination must be rejected before consuming pairing code", requests)
	}
}
