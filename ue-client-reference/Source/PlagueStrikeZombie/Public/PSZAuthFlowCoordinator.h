#pragma once

#include "CoreMinimal.h"
#include "PSZAuthApiClient.h"
#include "PSZCredentialVault.h"
#include "PSZNativeIdentityProvider.h"
#include "PSZSteamTicketProvider.h"

struct FPSZAuthFlowOutcome
{
    bool bSuccess = false;
    FString AccountId;
    FString ExpiresAt;
    bool bIsNewAccount = false;
    FPSZApiError Error;
};

struct FPSZAccountLinkFlowOutcome
{
    bool bSuccess = false;
    FPSZApiError Error;
};

using FPSZAuthFlowCallback = TFunction<void(FPSZAuthFlowOutcome&&)>;
using FPSZAccountLinkFlowCallback = TFunction<void(FPSZAccountLinkFlowOutcome&&)>;

/**
 * Provider-neutral flow coordinator used by the game layer.
 *
 * Construct it with the platform's identity provider, Steam ticket provider,
 * and secure credential vault. It sequences PSZ API calls and native proof
 * acquisition, but never verifies provider tokens locally.
 *
 * Create it with MakeShared so asynchronous callbacks can retain it safely.
 */
class FPSZAuthFlowCoordinator final
    : public TSharedFromThis<FPSZAuthFlowCoordinator, ESPMode::ThreadSafe>
{
public:
    FPSZAuthFlowCoordinator(
        TSharedRef<FPSZAuthApiClient, ESPMode::ThreadSafe> InApi,
        TSharedRef<IPSZCredentialVault, ESPMode::ThreadSafe> InVault,
        TSharedRef<IPSZNativeIdentityProvider, ESPMode::ThreadSafe> InMobileIdentity,
        TSharedRef<IPSZSteamTicketProvider, ESPMode::ThreadSafe> InSteamTickets);

    void LoginWithMobileProvider(
        EPSZIdentityProvider Provider,
        FPSZAuthFlowCallback Callback);

    void LoginWithSteam(FPSZAuthFlowCallback Callback);

    void LinkMobileProvider(
        EPSZIdentityProvider Provider,
        FPSZAccountLinkFlowCallback Callback);

    void LinkSteam(FPSZAccountLinkFlowCallback Callback);

    void ListLinkedIdentities(FPSZLinkedIdentityListCallback Callback);

    void UnlinkMobileProvider(
        EPSZIdentityProvider Provider,
        FPSZAccountLinkFlowCallback Callback);

    void UnlinkSteam(FPSZAccountLinkFlowCallback Callback);

    /** Clears this device's local token only; it does not revoke the server session. */
    bool ClearLocalSession();

private:
    TSharedRef<FPSZAuthApiClient, ESPMode::ThreadSafe> Api;
    TSharedRef<IPSZCredentialVault, ESPMode::ThreadSafe> Vault;
    TSharedRef<IPSZNativeIdentityProvider, ESPMode::ThreadSafe> MobileIdentity;
    TSharedRef<IPSZSteamTicketProvider, ESPMode::ThreadSafe> SteamTickets;

    void PersistLoginResult(
        TPSZApiResult<FPSZLoginSession>&& ApiResult,
        FPSZAuthFlowCallback Callback);

    void FinishLinkResult(
        TPSZApiResult<FPSZAccountLinkResult>&& ApiResult,
        FPSZAccountLinkFlowCallback Callback);

    void FinishUnlinkResult(
        TPSZApiResult<FPSZAccountUnlinkResult>&& ApiResult,
        FPSZAccountLinkFlowCallback Callback);
};
