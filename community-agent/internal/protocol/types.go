package protocol

import "time"

const Version = 1

type EnrollmentRequest struct {
	ProtocolVersion string `json:"protocolVersion"`
	PairingCode     string `json:"pairingCode"`
}

type EnrollmentResponse struct {
	CommunityServerID       string `json:"communityServerId"`
	CredentialID             string `json:"credentialId"`
	AgentCredential          string `json:"agentCredential"`
	ProtocolVersion          int    `json:"protocolVersion"`
	HeartbeatIntervalSeconds int    `json:"heartbeatIntervalSeconds"`
}

type HeartbeatRequest struct {
	ProtocolVersion   int            `json:"protocolVersion"`
	AgentVersion      string         `json:"agentVersion"`
	ProcessGeneration string         `json:"processGeneration"`
	Sequence          uint64         `json:"sequence"`
	ServerProcessState string        `json:"serverProcessState"`
	ServerBuild       string         `json:"serverBuild,omitempty"`
	CurrentMap        string         `json:"currentMap,omitempty"`
	CurrentMode       string         `json:"currentMode,omitempty"`
	PlayerCount       *int           `json:"playerCount,omitempty"`
	Telemetry         *Telemetry     `json:"telemetry,omitempty"`
}

type Telemetry struct {
	CPUPercent    *float64 `json:"cpuPercent,omitempty"`
	MemoryBytes   *uint64  `json:"memoryBytes,omitempty"`
	DiskFreeBytes *uint64  `json:"diskFreeBytes,omitempty"`
}

type HeartbeatResponse struct {
	Accepted                 bool      `json:"accepted"`
	ServerTime               time.Time `json:"serverTime"`
	NextHeartbeatSeconds     int       `json:"nextHeartbeatSeconds"`
	CommandPollAfterSeconds int       `json:"commandPollAfterSeconds"`
}

type PollRequest struct {
	ProtocolVersion   int    `json:"protocolVersion"`
	ProcessGeneration string `json:"processGeneration"`
}

type Command struct {
	CommandID        string         `json:"commandId"`
	CommunityServerID string        `json:"communityServerId"`
	Operation        string         `json:"operation"`
	IssuedAt         time.Time      `json:"issuedAt"`
	ExpiresAt        time.Time      `json:"expiresAt"`
	IdempotencyKey   string         `json:"idempotencyKey"`
	Parameters       map[string]any `json:"parameters"`
	ProtocolVersion  int            `json:"protocolVersion"`
}

type PollResponse struct {
	Commands []Command `json:"commands"`
}

type AckRequest struct {
	ProcessGeneration string `json:"processGeneration"`
	State             string `json:"state"`
	ReasonCode        string `json:"reasonCode,omitempty"`
}

type CommandResultRequest struct {
	ProcessGeneration string     `json:"processGeneration"`
	State             string     `json:"state"`
	ResultCode        string     `json:"resultCode,omitempty"`
	SafeMessage       string     `json:"safeMessage,omitempty"`
	StartedAt         *time.Time `json:"startedAt,omitempty"`
	CompletedAt       *time.Time `json:"completedAt,omitempty"`
}

type CommandResponse struct {
	Status string `json:"status"`
}

type APIErrorBody struct {
	ErrorCode string `json:"errorCode"`
	Message   string `json:"message"`
	RequestID string `json:"requestId"`
}
