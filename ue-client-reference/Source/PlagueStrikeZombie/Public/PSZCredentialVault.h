#pragma once

#include "CoreMinimal.h"

/**
 * Platform-secure storage boundary for the PSZ bearer session.
 *
 * Concrete implementations must use iOS Keychain and Android Keystore-backed
 * native storage. PC storage must use an OS-protected credential facility.
 * Never implement this interface using SaveGame, config files, plain files,
 * registry strings, or unencrypted local preferences.
 */
class IPSZCredentialVault
{
public:
    virtual ~IPSZCredentialVault() = default;

    virtual bool StoreSessionToken(const FString& Token) = 0;
    virtual bool LoadSessionToken(FString& OutToken) const = 0;
    virtual bool ClearSessionToken() = 0;
};
