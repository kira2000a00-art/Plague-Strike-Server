#pragma once

#include "CoreMinimal.h"

class FJsonObject;

enum class EPSZIdentityProvider : uint8
{
    Apple,
    Google,
    Steam
};

struct FPSZApiError
{
    int32 HttpStatus = 0;
    FString Code;
    bool bTransportFailure = false;
};

template <typename T>
struct TPSZApiResult
{
    bool bSuccess = false;
    T Value{};
    FPSZApiError Error;
};

struct FPSZLoginChallenge
{
    FString ChallengeId;
    FString Nonce;
    FString ExpiresAt;
};

struct FPSZLoginSession
{
    FString AccountId;
    FString Token;
    FString SessionId;
    FString ExpiresAt;
    bool bIsNewAccount = false;
};

struct FPSZAccountLinkChallenge
{
    FString ChallengeId;
    FString ChallengeToken;
    FString Provider;
    FString ProviderNonce;
    FString SteamTicketIdentity;
    FString ExpiresAt;
};

struct FPSZAccountLinkResult
{
    bool bLinked = false;
};

struct FPSZLinkedIdentity
{
    FString Provider;
    FString LinkedAt;
};

struct FPSZLinkedIdentityList
{
    TArray<FPSZLinkedIdentity> Identities;
};

struct FPSZAccountUnlinkResult
{
    bool bUnlinked = false;
};

using FPSZLoginChallengeCallback = TFunction<void(TPSZApiResult<FPSZLoginChallenge>&&)>;
using FPSZLoginSessionCallback = TFunction<void(TPSZApiResult<FPSZLoginSession>&&)>;
using FPSZAccountLinkChallengeCallback = TFunction<void(TPSZApiResult<FPSZAccountLinkChallenge>&&)>;
using FPSZAccountLinkCallback = TFunction<void(TPSZApiResult<FPSZAccountLinkResult>&&)>;
using FPSZLinkedIdentityListCallback = TFunction<void(TPSZApiResult<FPSZLinkedIdentityList>&&)>;
using FPSZAccountUnlinkCallback = TFunction<void(TPSZApiResult<FPSZAccountUnlinkResult>&&)>;

/**
 * Provider-neutral client for the PSZ HTTPS authentication API.
 *
 * This class deliberately does not implement native Apple/Google SDK calls
 * and never persists session credentials. The caller owns secure storage.
 */
class FPSZAuthApiClient final
{
public:
    explicit FPSZAuthApiClient(const FString& InApiBaseUrl);

    bool IsConfigured() const;

    // Native login calls: no Origin, Cookie, or Authorization headers.
    void RequestLoginChallenge(
        EPSZIdentityProvider Provider,
        FPSZLoginChallengeCallback Callback) const;

    void CompleteLogin(
        EPSZIdentityProvider Provider,
        const FString& ChallengeId,
        const FString& ProviderIdToken,
        FPSZLoginSessionCallback Callback) const;

    // PC Steamworks login: PlatformProof is a GetAuthTicketForWebApi ticket.
    void CompleteSteamLogin(
        const FString& SteamWebApiTicket,
        FPSZLoginSessionCallback Callback) const;

    // Linked-identity management requires the current authenticated PSZ session.
    void ListLinkedIdentities(
        const FString& SessionToken,
        FPSZLinkedIdentityListCallback Callback) const;

    void StartAccountLink(
        EPSZIdentityProvider Provider,
        const FString& SessionToken,
        FPSZAccountLinkChallengeCallback Callback) const;

    void CompleteAccountLink(
        EPSZIdentityProvider Provider,
        const FString& SessionToken,
        const FString& ChallengeId,
        const FString& ChallengeToken,
        const FString& ProviderProof,
        FPSZAccountLinkCallback Callback) const;

    void StartAccountUnlink(
        EPSZIdentityProvider Provider,
        const FString& SessionToken,
        FPSZAccountLinkChallengeCallback Callback) const;

    void CompleteAccountUnlink(
        EPSZIdentityProvider Provider,
        const FString& SessionToken,
        const FString& ChallengeId,
        const FString& ChallengeToken,
        const FString& ProviderProof,
        FPSZAccountUnlinkCallback Callback) const;

private:
    using FJsonHttpCallback = TFunction<void(
        int32 HttpStatus,
        bool bTransportSuccess,
        const TSharedPtr<FJsonObject>& Json)>;

    FString ApiBaseUrl;

    void SendJson(
        const FString& Path,
        const FString& Verb,
        const TSharedRef<FJsonObject>& Body,
        const FString& BearerToken,
        FJsonHttpCallback Callback) const;

    static FString ProviderToApiString(EPSZIdentityProvider Provider);
    static bool ReadString(
        const TSharedPtr<FJsonObject>& Json,
        const TCHAR* Field,
        FString& OutValue);
    static FString ReadErrorCode(const TSharedPtr<FJsonObject>& Json);
};
