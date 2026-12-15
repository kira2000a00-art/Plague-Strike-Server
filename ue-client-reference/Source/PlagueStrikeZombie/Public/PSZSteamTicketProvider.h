#pragma once

#include "CoreMinimal.h"

/**
 * PC-only Steamworks ticket provider.
 *
 * Implement with ISteamUser::GetAuthTicketForWebApi and the corresponding
 * asynchronous ticket callback. Do not fabricate a SteamID or submit an
 * arbitrary Steam ticket string as proof.
 */
class IPSZSteamTicketProvider
{
public:
    virtual ~IPSZSteamTicketProvider() = default;

    /** Obtain a ticket for the backend's /v1/auth/steam endpoint. */
    virtual void BeginSteamLoginTicket(
        TFunction<void(bool bSuccess, FString&& Ticket, const FString& ErrorCode)> Callback) = 0;

    /**
     * Obtain a ticket for linking to an already authenticated PSZ account.
     * Pass SteamTicketIdentity from the PSZ link challenge unchanged as the
     * GetAuthTicketForWebApi identity string.
     */
    virtual void BeginSteamLinkTicket(
        const FString& SteamTicketIdentity,
        TFunction<void(bool bSuccess, FString&& Ticket, const FString& ErrorCode)> Callback) = 0;

    virtual void CancelPendingTicket() = 0;
};
