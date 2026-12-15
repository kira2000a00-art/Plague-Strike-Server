#include "PSZAuthFlowCoordinator.h"

FPSZAuthFlowCoordinator::FPSZAuthFlowCoordinator(
    TSharedRef<FPSZAuthApiClient, ESPMode::ThreadSafe> InApi,
    TSharedRef<IPSZCredentialVault, ESPMode::ThreadSafe> InVault,
    TSharedRef<IPSZNativeIdentityProvider, ESPMode::ThreadSafe> InMobileIdentity,
    TSharedRef<IPSZSteamTicketProvider, ESPMode::ThreadSafe> InSteamTickets)
    : Api(MoveTemp(InApi))
    , Vault(MoveTemp(InVault))
    , MobileIdentity(MoveTemp(InMobileIdentity))
    , SteamTickets(MoveTemp(InSteamTickets))
{
}

void FPSZAuthFlowCoordinator::PersistLoginResult(
    TPSZApiResult<FPSZLoginSession>&& ApiResult,
    FPSZAuthFlowCallback Callback)
{
    FPSZAuthFlowOutcome Outcome;
    Outcome.Error = ApiResult.Error;

    if (!ApiResult.bSuccess)
    {
        Callback(MoveTemp(Outcome));
        return;
    }

    if (!Vault->StoreSessionToken(ApiResult.Value.Token))
    {
        Outcome.Error.Code = TEXT("SECURE_STORAGE_FAILED");
        Callback(MoveTemp(Outcome));
        return;
    }

    Outcome.bSuccess = true;
    Outcome.AccountId = ApiResult.Value.AccountId;
    Outcome.ExpiresAt = ApiResult.Value.ExpiresAt;
    Outcome.bIsNewAccount = ApiResult.Value.bIsNewAccount;
    Callback(MoveTemp(Outcome));
}

void FPSZAuthFlowCoordinator::FinishLinkResult(
    TPSZApiResult<FPSZAccountLinkResult>&& ApiResult,
    FPSZAccountLinkFlowCallback Callback)
{
    FPSZAccountLinkFlowOutcome Outcome;
    Outcome.bSuccess = ApiResult.bSuccess && ApiResult.Value.bLinked;
    Outcome.Error = MoveTemp(ApiResult.Error);
    Callback(MoveTemp(Outcome));
}

void FPSZAuthFlowCoordinator::LoginWithMobileProvider(
    EPSZIdentityProvider Provider,
    FPSZAuthFlowCallback Callback)
{
    if ((Provider != EPSZIdentityProvider::Apple &&
         Provider != EPSZIdentityProvider::Google) ||
        MobileIdentity->GetProvider() != Provider)
    {
        FPSZAuthFlowOutcome Outcome;
        Outcome.Error.Code = TEXT("MOBILE_PROVIDER_NOT_AVAILABLE");
        Callback(MoveTemp(Outcome));
        return;
    }

    const TSharedRef<FPSZAuthFlowCoordinator, ESPMode::ThreadSafe> Self = AsShared();

    Api->RequestLoginChallenge(Provider,
        [Self, Provider, Callback = MoveTemp(Callback)](
            TPSZApiResult<FPSZLoginChallenge>&& Challenge) mutable
        {
            if (!Challenge.bSuccess)
            {
                FPSZAuthFlowOutcome Outcome;
                Outcome.Error = MoveTemp(Challenge.Error);
                Callback(MoveTemp(Outcome));
                return;
            }

            Self->MobileIdentity->BeginLogin(
                Challenge.Value.Nonce,
                [Self, Provider, ChallengeId = Challenge.Value.ChallengeId,
                 Callback = MoveTemp(Callback)](
                    bool bProofSuccess,
                    FPSZNativeIdentityProof&& Proof,
                    const FString& ProofError) mutable
                {
                    if (!bProofSuccess || Proof.IdToken.IsEmpty())
                    {
                        FPSZAuthFlowOutcome Outcome;
                        Outcome.Error.Code = ProofError.IsEmpty()
                            ? TEXT("NATIVE_IDENTITY_CANCELLED")
                            : ProofError;
                        Callback(MoveTemp(Outcome));
                        return;
                    }

                    Self->Api->CompleteLogin(
                        Provider,
                        ChallengeId,
                        Proof.IdToken,
                        [Self, Callback = MoveTemp(Callback)](
                            TPSZApiResult<FPSZLoginSession>&& LoginResult) mutable
                        {
                            Self->PersistLoginResult(
                                MoveTemp(LoginResult),
                                MoveTemp(Callback));
                        });
                });
        });
}

void FPSZAuthFlowCoordinator::LoginWithSteam(FPSZAuthFlowCallback Callback)
{
    const TSharedRef<FPSZAuthFlowCoordinator, ESPMode::ThreadSafe> Self = AsShared();

    SteamTickets->BeginSteamLoginTicket(
        [Self, Callback = MoveTemp(Callback)](
            bool bTicketSuccess,
            FString&& Ticket,
            const FString& TicketError) mutable
        {
            if (!bTicketSuccess || Ticket.IsEmpty())
            {
                FPSZAuthFlowOutcome Outcome;
                Outcome.Error.Code = TicketError.IsEmpty()
                    ? TEXT("STEAM_TICKET_UNAVAILABLE")
                    : TicketError;
                Callback(MoveTemp(Outcome));
                return;
            }

            Self->Api->CompleteSteamLogin(
                Ticket,
                [Self, Callback = MoveTemp(Callback)](
                    TPSZApiResult<FPSZLoginSession>&& LoginResult) mutable
                {
                    Self->PersistLoginResult(
                        MoveTemp(LoginResult),
                        MoveTemp(Callback));
                });
        });
}

void FPSZAuthFlowCoordinator::LinkMobileProvider(
    EPSZIdentityProvider Provider,
    FPSZAccountLinkFlowCallback Callback)
{
    if ((Provider != EPSZIdentityProvider::Apple &&
         Provider != EPSZIdentityProvider::Google) ||
        MobileIdentity->GetProvider() != Provider)
    {
        FPSZAccountLinkFlowOutcome Outcome;
        Outcome.Error.Code = TEXT("MOBILE_PROVIDER_NOT_AVAILABLE");
        Callback(MoveTemp(Outcome));
        return;
    }

    FString SessionToken;
    if (!Vault->LoadSessionToken(SessionToken) || SessionToken.IsEmpty())
    {
        FPSZAccountLinkFlowOutcome Outcome;
        Outcome.Error.Code = TEXT("PSZ_SESSION_REQUIRED");
        Callback(MoveTemp(Outcome));
        return;
    }

    const TSharedRef<FPSZAuthFlowCoordinator, ESPMode::ThreadSafe> Self = AsShared();
    Api->StartAccountLink(
        Provider,
        SessionToken,
        [Self, Provider, SessionToken = MoveTemp(SessionToken),
         Callback = MoveTemp(Callback)](
            TPSZApiResult<FPSZAccountLinkChallenge>&& Challenge) mutable
        {
            if (!Challenge.bSuccess || Challenge.Value.ProviderNonce.IsEmpty())
            {
                FPSZAccountLinkFlowOutcome Outcome;
                Outcome.Error = MoveTemp(Challenge.Error);
                if (Outcome.Error.Code.IsEmpty())
                {
                    Outcome.Error.Code = TEXT("LINK_CHALLENGE_INVALID");
                }
                Callback(MoveTemp(Outcome));
                return;
            }

            const FString ChallengeId = Challenge.Value.ChallengeId;
            const FString ChallengeToken = Challenge.Value.ChallengeToken;

            Self->MobileIdentity->BeginLink(
                Challenge.Value.ProviderNonce,
                [Self, Provider, SessionToken = MoveTemp(SessionToken),
                 ChallengeId, ChallengeToken, Callback = MoveTemp(Callback)](
                    bool bProofSuccess,
                    FPSZNativeIdentityProof&& Proof,
                    const FString& ProofError) mutable
                {
                    if (!bProofSuccess || Proof.IdToken.IsEmpty())
                    {
                        FPSZAccountLinkFlowOutcome Outcome;
                        Outcome.Error.Code = ProofError.IsEmpty()
                            ? TEXT("NATIVE_IDENTITY_CANCELLED")
                            : ProofError;
                        Callback(MoveTemp(Outcome));
                        return;
                    }

                    Self->Api->CompleteAccountLink(
                        Provider,
                        SessionToken,
                        ChallengeId,
                        ChallengeToken,
                        Proof.IdToken,
                        [Self, Callback = MoveTemp(Callback)](
                            TPSZApiResult<FPSZAccountLinkResult>&& LinkResult) mutable
                        {
                            Self->FinishLinkResult(
                                MoveTemp(LinkResult),
                                MoveTemp(Callback));
                        });
                });
        });
}

void FPSZAuthFlowCoordinator::LinkSteam(FPSZAccountLinkFlowCallback Callback)
{
    FString SessionToken;
    if (!Vault->LoadSessionToken(SessionToken) || SessionToken.IsEmpty())
    {
        FPSZAccountLinkFlowOutcome Outcome;
        Outcome.Error.Code = TEXT("PSZ_SESSION_REQUIRED");
        Callback(MoveTemp(Outcome));
        return;
    }

    const TSharedRef<FPSZAuthFlowCoordinator, ESPMode::ThreadSafe> Self = AsShared();
    Api->StartAccountLink(
        EPSZIdentityProvider::Steam,
        SessionToken,
        [Self, SessionToken = MoveTemp(SessionToken),
         Callback = MoveTemp(Callback)](
            TPSZApiResult<FPSZAccountLinkChallenge>&& Challenge) mutable
        {
            if (!Challenge.bSuccess || Challenge.Value.SteamTicketIdentity.IsEmpty())
            {
                FPSZAccountLinkFlowOutcome Outcome;
                Outcome.Error = MoveTemp(Challenge.Error);
                if (Outcome.Error.Code.IsEmpty())
                {
                    Outcome.Error.Code = TEXT("STEAM_LINK_CHALLENGE_INVALID");
                }
                Callback(MoveTemp(Outcome));
                return;
            }

            const FString ChallengeId = Challenge.Value.ChallengeId;
            const FString ChallengeToken = Challenge.Value.ChallengeToken;

            Self->SteamTickets->BeginSteamLinkTicket(
                Challenge.Value.SteamTicketIdentity,
                [Self, SessionToken = MoveTemp(SessionToken), ChallengeId,
                 ChallengeToken, Callback = MoveTemp(Callback)](
                    bool bTicketSuccess,
                    FString&& Ticket,
                    const FString& TicketError) mutable
                {
                    if (!bTicketSuccess || Ticket.IsEmpty())
                    {
                        FPSZAccountLinkFlowOutcome Outcome;
                        Outcome.Error.Code = TicketError.IsEmpty()
                            ? TEXT("STEAM_TICKET_UNAVAILABLE")
                            : TicketError;
                        Callback(MoveTemp(Outcome));
                        return;
                    }

                    Self->Api->CompleteAccountLink(
                        EPSZIdentityProvider::Steam,
                        SessionToken,
                        ChallengeId,
                        ChallengeToken,
                        Ticket,
                        [Self, Callback = MoveTemp(Callback)](
                            TPSZApiResult<FPSZAccountLinkResult>&& LinkResult) mutable
                        {
                            Self->FinishLinkResult(
                                MoveTemp(LinkResult),
                                MoveTemp(Callback));
                        });
                });
        });
}

bool FPSZAuthFlowCoordinator::ClearLocalSession()
{
    // The current API does not expose server-side session revocation here.
    // This operation only removes the bearer token from this device's vault.
    return Vault->ClearSessionToken();
}


void FPSZAuthFlowCoordinator::FinishUnlinkResult(
    TPSZApiResult<FPSZAccountUnlinkResult>&& ApiResult,
    FPSZAccountLinkFlowCallback Callback)
{
    FPSZAccountLinkFlowOutcome Outcome;
    Outcome.bSuccess = ApiResult.bSuccess && ApiResult.Value.bUnlinked;
    Outcome.Error = MoveTemp(ApiResult.Error);
    Callback(MoveTemp(Outcome));
}

void FPSZAuthFlowCoordinator::ListLinkedIdentities(
    FPSZLinkedIdentityListCallback Callback)
{
    FString SessionToken;
    if (!Vault->LoadSessionToken(SessionToken) || SessionToken.IsEmpty())
    {
        TPSZApiResult<FPSZLinkedIdentityList> Result;
        Result.Error.Code = TEXT("PSZ_SESSION_REQUIRED");
        Callback(MoveTemp(Result));
        return;
    }
    Api->ListLinkedIdentities(SessionToken, MoveTemp(Callback));
}

void FPSZAuthFlowCoordinator::UnlinkMobileProvider(
    EPSZIdentityProvider Provider,
    FPSZAccountLinkFlowCallback Callback)
{
    if ((Provider != EPSZIdentityProvider::Apple &&
         Provider != EPSZIdentityProvider::Google) ||
        MobileIdentity->GetProvider() != Provider)
    {
        FPSZAccountLinkFlowOutcome Outcome;
        Outcome.Error.Code = TEXT("MOBILE_PROVIDER_NOT_AVAILABLE");
        Callback(MoveTemp(Outcome));
        return;
    }

    FString SessionToken;
    if (!Vault->LoadSessionToken(SessionToken) || SessionToken.IsEmpty())
    {
        FPSZAccountLinkFlowOutcome Outcome;
        Outcome.Error.Code = TEXT("PSZ_SESSION_REQUIRED");
        Callback(MoveTemp(Outcome));
        return;
    }

    const TSharedRef<FPSZAuthFlowCoordinator, ESPMode::ThreadSafe> Self = AsShared();
    Api->StartAccountUnlink(
        Provider,
        SessionToken,
        [Self, Provider, SessionToken = MoveTemp(SessionToken),
         Callback = MoveTemp(Callback)](
            TPSZApiResult<FPSZAccountLinkChallenge>&& Challenge) mutable
        {
            if (!Challenge.bSuccess || Challenge.Value.ProviderNonce.IsEmpty())
            {
                FPSZAccountLinkFlowOutcome Outcome;
                Outcome.Error = MoveTemp(Challenge.Error);
                if (Outcome.Error.Code.IsEmpty())
                {
                    Outcome.Error.Code = TEXT("UNLINK_CHALLENGE_INVALID");
                }
                Callback(MoveTemp(Outcome));
                return;
            }

            const FString ChallengeId = Challenge.Value.ChallengeId;
            const FString ChallengeToken = Challenge.Value.ChallengeToken;

            // Unlink requires a fresh provider authorization using the unlink
            // challenge nonce; a PSZ session by itself is not sufficient.
            Self->MobileIdentity->BeginLink(
                Challenge.Value.ProviderNonce,
                [Self, Provider, SessionToken = MoveTemp(SessionToken),
                 ChallengeId, ChallengeToken, Callback = MoveTemp(Callback)](
                    bool bProofSuccess,
                    FPSZNativeIdentityProof&& Proof,
                    const FString& ProofError) mutable
                {
                    if (!bProofSuccess || Proof.IdToken.IsEmpty())
                    {
                        FPSZAccountLinkFlowOutcome Outcome;
                        Outcome.Error.Code = ProofError.IsEmpty()
                            ? TEXT("NATIVE_IDENTITY_REAUTH_CANCELLED")
                            : ProofError;
                        Callback(MoveTemp(Outcome));
                        return;
                    }

                    Self->Api->CompleteAccountUnlink(
                        Provider,
                        SessionToken,
                        ChallengeId,
                        ChallengeToken,
                        Proof.IdToken,
                        [Self, Callback = MoveTemp(Callback)](
                            TPSZApiResult<FPSZAccountUnlinkResult>&& UnlinkResult) mutable
                        {
                            Self->FinishUnlinkResult(
                                MoveTemp(UnlinkResult),
                                MoveTemp(Callback));
                        });
                });
        });
}

void FPSZAuthFlowCoordinator::UnlinkSteam(
    FPSZAccountLinkFlowCallback Callback)
{
    FString SessionToken;
    if (!Vault->LoadSessionToken(SessionToken) || SessionToken.IsEmpty())
    {
        FPSZAccountLinkFlowOutcome Outcome;
        Outcome.Error.Code = TEXT("PSZ_SESSION_REQUIRED");
        Callback(MoveTemp(Outcome));
        return;
    }

    const TSharedRef<FPSZAuthFlowCoordinator, ESPMode::ThreadSafe> Self = AsShared();
    Api->StartAccountUnlink(
        EPSZIdentityProvider::Steam,
        SessionToken,
        [Self, SessionToken = MoveTemp(SessionToken),
         Callback = MoveTemp(Callback)](
            TPSZApiResult<FPSZAccountLinkChallenge>&& Challenge) mutable
        {
            if (!Challenge.bSuccess || Challenge.Value.SteamTicketIdentity.IsEmpty())
            {
                FPSZAccountLinkFlowOutcome Outcome;
                Outcome.Error = MoveTemp(Challenge.Error);
                if (Outcome.Error.Code.IsEmpty())
                {
                    Outcome.Error.Code = TEXT("STEAM_UNLINK_CHALLENGE_INVALID");
                }
                Callback(MoveTemp(Outcome));
                return;
            }

            const FString ChallengeId = Challenge.Value.ChallengeId;
            const FString ChallengeToken = Challenge.Value.ChallengeToken;

            Self->SteamTickets->BeginSteamLinkTicket(
                Challenge.Value.SteamTicketIdentity,
                [Self, SessionToken = MoveTemp(SessionToken), ChallengeId,
                 ChallengeToken, Callback = MoveTemp(Callback)](
                    bool bTicketSuccess,
                    FString&& Ticket,
                    const FString& TicketError) mutable
                {
                    if (!bTicketSuccess || Ticket.IsEmpty())
                    {
                        FPSZAccountLinkFlowOutcome Outcome;
                        Outcome.Error.Code = TicketError.IsEmpty()
                            ? TEXT("STEAM_TICKET_UNAVAILABLE")
                            : TicketError;
                        Callback(MoveTemp(Outcome));
                        return;
                    }

                    Self->Api->CompleteAccountUnlink(
                        EPSZIdentityProvider::Steam,
                        SessionToken,
                        ChallengeId,
                        ChallengeToken,
                        Ticket,
                        [Self, Callback = MoveTemp(Callback)](
                            TPSZApiResult<FPSZAccountUnlinkResult>&& UnlinkResult) mutable
                        {
                            Self->FinishUnlinkResult(
                                MoveTemp(UnlinkResult),
                                MoveTemp(Callback));
                        });
                });
        });
}
