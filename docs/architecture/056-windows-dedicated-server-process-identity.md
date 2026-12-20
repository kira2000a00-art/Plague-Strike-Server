# Windows Dedicated Server process identity contract

Status: architecture contract and release gate; no Windows Dedicated Server launcher is implemented by this repository.

## Purpose

The Windows Community Agent must control one fixed Windows service and report a process generation that identifies the actual Plague-Strike-Zombie Unreal Dedicated Server process. Windows service-object permissions and process-object permissions are separate security boundaries.

## Current implementation boundary

The Agent controls the fixed SCM service name `PlagueStrikeDedicatedServer`. Its production status reader uses `QueryServiceStatusEx` and treats the returned service PID as the target process PID. It opens that PID with `PROCESS_QUERY_LIMITED_INFORMATION`, reads the process creation timestamp, keeps the handle open across a second SCM status query, and checks that the original process object is still active.

Consequences:

- The SCM service PID must identify the actual UE Dedicated Server process.
- If the SCM service is a wrapper, supervisor, or launcher which starts UE as a child, the Agent currently observes the wrapper. It must not be deployed in that topology.
- The Agent-specific service SID needs `SERVICE_QUERY_STATUS`, `SERVICE_START`, and `SERVICE_STOP` on the SCM service object.
- Separately, the Agent-specific service SID needs `PROCESS_QUERY_LIMITED_INFORMATION` (0x1000) on the actual UE process object. The existing service-DACL helper does not grant this process right.
- A running SCM state plus a PID is not sufficient evidence of process identity. If process access or identity confirmation fails, the Agent must report an unknown/indeterminate observation and must not invent a generation.

## Permitted topology A — UE process is the SCM service process

This is the simplest compatible topology, but it is not yet proven feasible for the eventual Unreal Dedicated Server packaging and Windows service lifecycle.

Before adopting it, the server package must demonstrate that the actual UE process is registered and managed as the SCM service process, including correct start/stop behavior, shutdown handling, crash recovery, and service state reporting. A wrapper process is not equivalent.

The launcher/service implementation must establish a narrowly scoped process-object DACL for the Agent service SID without replacing the existing DACL or removing SYSTEM/Administrators/service-owner access. The only additional Agent right required by the current Agent is `PROCESS_QUERY_LIMITED_INFORMATION`. The implementation must read and preserve the existing security descriptor, reject unsafe or unsupported descriptor forms, apply the narrowly scoped ACE, and verify the resulting descriptor. Do not copy a guessed SDDL string or replace the DACL wholesale.

The process DACL must be in place before the Agent attempts process inspection. The service-object ACL helper remains a separate operation and must not be described as granting process access.

## Permitted topology B — wrapper plus authenticated local identity provider

If UE must run as a child of a wrapper service, the current SCM-PID implementation is incompatible. A future Agent change may instead consume a local identity-provider protocol, but this is not implemented or approved as a concrete transport yet.

Any such protocol must meet all of these requirements:

1. The identity provider is a trusted component installed under administrator-controlled paths and runs under a dedicated, documented Windows identity.
2. Local IPC access is restricted by an explicit security descriptor to the intended principals (at minimum SYSTEM, the trusted launcher identity, and the Agent service SID as required). No broad interactive-user access.
3. The provider reports the child PID and process creation time, plus a service/process generation identifier. It must not accept identity claims from the remote Backend.
4. The Agent validates the IPC peer identity and protocol version, bounds message size and time, rejects malformed/stale/replayed responses, and verifies the reported process by opening and retaining a process handle and comparing the creation time.
5. The launcher/provider handles child exit, restart, PID reuse, concurrent requests, shutdown, and stale IPC endpoints. A response for an old process generation must never be accepted as current.
6. Process-query access is granted only to the Agent service SID, using a safe DACL update that preserves existing rights. The provider must not grant process control, terminate, write, or memory access.
7. The protocol and failure behavior receive unit, Windows integration, ACL, restart, spoofing, replay, and race tests before production use.

A named pipe is a possible IPC mechanism, not a selected implementation. Do not implement it until its peer-authentication, ACL, lifetime, and generation semantics are specified and tested.

## Required invariants

- The Backend can request only the fixed supported lifecycle operations; it cannot submit a PID, executable path, service name, or arbitrary command line.
- The Agent never trusts a PID received from the network, a writable file, or an unauthenticated local client.
- A process generation changes when the authoritative process identity changes; a reused PID with a different creation time is a new generation.
- If identity is ambiguous, fail closed. Do not issue a success heartbeat with a fabricated identity.
- A command whose side effect may have occurred but cannot be authoritatively confirmed remains indeterminate and is never automatically replayed.
- Service-object ACL and process-object ACL are reviewed and tested independently.

## Release gates

The Windows Agent remains non-production-ready until all applicable items pass on a real supported Windows host:

- A concrete UE Dedicated Server service topology is implemented and documented.
- The SCM PID is proven to be the actual UE process, or topology B's authenticated local identity provider is implemented.
- The Agent service SID can query the actual UE process using only `PROCESS_QUERY_LIMITED_INFORMATION`.
- Existing process and service DACLs are preserved and resulting descriptors are verified.
- Start, stop, restart, crash, service restart, PID reuse, Agent restart, and ambiguous-result scenarios pass Windows runtime tests.
- End-to-end enrollment, heartbeat, command delivery, execution, result reporting, and revocation are tested against a real Backend deployment.

No claim of Windows runtime or UE integration success is made by this document.
