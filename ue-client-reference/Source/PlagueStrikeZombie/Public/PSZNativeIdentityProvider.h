#pragma once

#include "CoreMinimal.h"
#include "PSZAuthApiClient.h"

/** Purpose is explicit because Apple and Google nonce input differs by flow. */
enum class EPSZNativeAuthPurpose : uint8
{
    FirstLogin,
    LinkToExistingAccount
};

struct FPSZNativeIdentityProof
{
    FString IdToken;
};

using FPSZNativeIdentityCallback =
    TFunction<void(bool bSuccess, FPSZNativeIdentityProof&& Proof, const FString& ErrorCode)>;

/**
 * Implemented by platform-specific native plugins.
 *
 * FirstLogin receives the raw PSZ login challenge nonce.
 * LinkToExistingAccount receives the already-derived providerNonce returned
 * by POST /v1/account-links/challenges.
 *
 * Provider adapters must apply the exact platform-specific nonce rules:
 * - Apple login: SHA-256/Base64URL(raw server nonce) in AuthenticationServices.
 * - Apple linking: providerNonce passed unchanged.
 * - Google login: raw server nonce passed to Credential Manager setNonce().
 * - Google linking: providerNonce passed unchanged to Credential Manager.
 *
 * The callback returns the signed ID token only. The common PSZ backend
 * completion request is still required before the player is authenticated.
 */
class IPSZNativeIdentityProvider
{
public:
    virtual ~IPSZNativeIdentityProvider() = default;

    virtual EPSZIdentityProvider GetProvider() const = 0;

    virtual void BeginLogin(
        const FString& RawServerChallengeNonce,
        FPSZNativeIdentityCallback Callback) = 0;

    virtual void BeginLink(
        const FString& ProviderNonce,
        FPSZNativeIdentityCallback Callback) = 0;

    virtual void Cancel() = 0;
};
