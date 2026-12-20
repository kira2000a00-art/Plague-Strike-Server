# Research 011 — DTLS and secure UDP transport for UE 5.8

**Project:** Plague-Strike Zombie  
**Status:** Research only. No DTLS configuration or network code has been implemented or tested.

## Executive conclusion

Unreal Engine 5.8 includes a DTLS PacketHandler plugin, but Epic explicitly labels the feature **Experimental** and warns to use caution when shipping. It is therefore a research candidate, not an approved production dependency.

DTLS is the standards-based family designed to provide TLS-like channel security over UDP. RFC 9147 specifies DTLS 1.3, including handshake retransmission, anti-DoS return-routability cookies, and record sequence numbers. However, the UE 5.8 public API pages reviewed do not establish which DTLS protocol version the built-in plugin negotiates, which cipher suites it supports, how its certificates/PSKs are provisioned, or whether its configuration can be integrated with our Steam/EOS/backend admission model.

**Decision:** Do not implement a custom UDP key exchange. First inspect and test UE 5.8's experimental DTLS plugin in an isolated prototype when the engine environment is available. In parallel, retain AES-GCM PacketHandler as a lower-level encryption component candidate, but do not use it without a reviewed key-establishment mechanism.

## 1. UE 5.8 DTLS plugin

Epic's UE 5.8 Plugin Index describes `DTLSHandlerComponent` as a PacketHandler that performs DTLS encryption and decryption. The same page explicitly states: 'Experimental feature, but use caution when shipping with it.'

Official references:

- Plugin index and experimental warning: https://dev.epicgames.com/documentation/en-us/unreal-engine/API/PluginIndex/DTLSHandlerComponent
- Module API: https://dev.epicgames.com/documentation/en-us/unreal-engine/API/Plugins/DTLSHandlerComponent
- UE PacketHandler API: https://dev.epicgames.com/documentation/unreal-engine/API/Runtime/PacketHandler?application_version=5.8

The public API page confirms a runtime module and a `FDTLSHandlerComponentModule` implementation of `FPacketHandlerComponentModuleInterface`. It does not provide enough public detail to verify protocol version, certificate validation defaults, PSK behavior, client/server configuration, replay window behavior, or cross-platform Shipping support.

**Unverified:** Whether the UE 5.8 implementation is DTLS 1.2 or DTLS 1.3; whether its credentials can be provisioned per server instance; whether its handshake can bind to the already-authenticated player identity; whether it works reliably across Windows, Android, and iOS; and whether it is suitable for production matchmaking.

## 2. What DTLS provides

RFC 9147 (DTLS 1.3) is based on TLS 1.3 and adapts the handshake and record layer for datagrams:

- Handles packet loss, reordering, and handshake fragmentation/retransmission.
- Uses a cookie/return-routability mechanism to reduce spoofed-source UDP denial-of-service exposure.
- Protects records against eavesdropping, tampering, and forgery when peers authenticate correctly and keys are established correctly.
- Uses record sequence numbers and an anti-replay window to reject duplicate records within a DTLS association.

Important distinction: DTLS record anti-replay is not the same as one-time admission-grant consumption. It prevents replay of protected datagrams within a security association; it does not make a signed application join grant single-use across multiple server instances or sessions.

Standards references:

- RFC 9147: https://www.rfc-editor.org/rfc/rfc9147.html
- RFC 9325 TLS/DTLS deployment recommendations: https://www.rfc-editor.org/rfc/rfc9325.html

## 3. Candidate comparison

| Candidate | What it can provide | Main limitation / status |
|---|---|---|
| UE 5.8 DTLSHandlerComponent | DTLS encryption/decryption through PacketHandler | Explicitly Experimental; protocol version and credential model not verified |
| UE 5.8 AESGCMHandlerComponent | AES-256-GCM packet confidentiality and integrity after key installation | Does not itself establish peer identity or securely negotiate keys |
| UE legacy AESHandlerComponent | AES-256 ECB packet encryption | Not suitable for new security-sensitive traffic; Epic documents ECB structural leakage and warns against new use |
| Custom handshake / custom crypto | Could be made to fit the game protocol | Rejected as a design direction; high risk of cryptographic mistakes |

## 4. Admission architecture implications

Even if DTLS is selected, admission still needs the controls described in Research 009 and 010:

1. Authenticate the platform identity using the correct provider flow.
2. Validate a short-lived backend grant bound to canonical account, match, server instance, and reservation.
3. Atomically consume the grant identifier in a shared authoritative store.
4. Bind the authenticated DTLS peer/session to the validated admission result. A valid DTLS channel alone does not prove the player is entitled to join a particular match.
5. Fail closed if authentication, certificate/key validation, grant validation, replay storage, or the secure channel fails.

Server credentials must be unique or appropriately scoped and provisioned securely. Do not place a permanent shared private key or symmetric secret in a public client build. Do not treat possession of a server certificate or server-side EOS credentials as proof of player identity.

## 5. Prototype verification checklist (not yet performed)

- Identify the exact UE 5.8 source implementation and underlying DTLS library/version.
- Confirm negotiated DTLS version and cipher suites from runtime logs or packet capture.
- Verify server certificate/PSK validation behavior and reject-all failure defaults.
- Test invalid certificate, expired certificate, wrong hostname/identity, wrong PSK, and missing credential behavior.
- Test spoofed source addresses and handshake amplification/return-routability behavior.
- Test loss, duplication, reordering, fragmentation, reconnects, timeouts, and key rotation.
- Verify replayed DTLS records are rejected and confirm this does not replace the one-time grant store.
- Verify Windows Dedicated Server and Windows client first; then Android and iOS separately.
- Measure handshake latency, CPU cost, packet overhead, MTU impact, and behavior under packet loss.
- Confirm the plugin is permitted and supported for Shipping builds and determine Epic's current support status before release.

## 6. Current recommendation

Do not commit to the built-in UE DTLS plugin for production yet because Epic marks it Experimental and the public documentation does not answer the critical integration questions.

Do not replace DTLS with a hand-written AES-GCM handshake. The built-in AES-GCM PacketHandler is only a packet protection component; a separately reviewed key-establishment and peer-authentication protocol is still required.

Next concrete technical step, once UE 5.8 is available: create a disposable network-security test target and inspect the plugin source/configuration before integrating it into the game. No player-facing gameplay code needs to be changed for this evaluation.

## Sources

- Epic UE 5.8 DTLS Handler plugin index: https://dev.epicgames.com/documentation/en-us/unreal-engine/API/PluginIndex/DTLSHandlerComponent
- Epic UE 5.8 DTLS Handler API: https://dev.epicgames.com/documentation/en-us/unreal-engine/API/Plugins/DTLSHandlerComponent
- Epic UE 5.8 AES-GCM Handler API: https://dev.epicgames.com/documentation/unreal-engine/API/Plugins/AESGCMHandlerComponent/FAESGCMHandlerComponent
- RFC 9147 — DTLS 1.3: https://www.rfc-editor.org/rfc/rfc9147.html
- RFC 9325 — Recommendations for Secure Use of TLS and DTLS: https://www.rfc-editor.org/rfc/rfc9325.html

**Verification note:** This is based on official API documentation and published standards. The UE plugin source, actual negotiated protocol version, runtime behavior, and Shipping compatibility have not been verified in a UE 5.8 build.