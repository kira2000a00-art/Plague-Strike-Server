#include "PSZAuthApiClient.h"

#include "Dom/JsonObject.h"
#include "HttpModule.h"
#include "Interfaces/IHttpRequest.h"
#include "Interfaces/IHttpResponse.h"
#include "Serialization/JsonReader.h"
#include "Serialization/JsonSerializer.h"

namespace
{
    bool SerializeJson(const TSharedRef<FJsonObject>& Object, FString& OutString)
    {
        TSharedRef<TJsonWriter<>> Writer = TJsonWriterFactory<>::Create(&OutString);
        return FJsonSerializer::Serialize(Object, Writer);
    }

    TSharedPtr<FJsonObject> ParseJson(const FString& Content)
    {
        TSharedPtr<FJsonObject> Parsed;
        const TSharedRef<TJsonReader<>> Reader = TJsonReaderFactory<>::Create(Content);
        if (!FJsonSerializer::Deserialize(Reader, Parsed) || !Parsed.IsValid())
        {
            return nullptr;
        }
        return Parsed;
    }

    TSharedRef<FJsonObject> MakeObject()
    {
        return MakeShared<FJsonObject>();
    }

    template <typename T>
    TPSZApiResult<T> MakeTransportError()
    {
        TPSZApiResult<T> Result;
        Result.Error.bTransportFailure = true;
        Result.Error.Code = TEXT("NETWORK_ERROR");
        return Result;
    }
}

FPSZAuthApiClient::FPSZAuthApiClient(const FString& InApiBaseUrl)
{
    ApiBaseUrl = InApiBaseUrl;
    while (ApiBaseUrl.EndsWith(TEXT("/")))
    {
        ApiBaseUrl.LeftChopInline(1);
    }

    // Native authentication must use HTTPS. Do not silently downgrade.
    if (!ApiBaseUrl.StartsWith(TEXT("https://"), ESearchCase::IgnoreCase))
    {
        ApiBaseUrl.Reset();
    }
}

bool FPSZAuthApiClient::IsConfigured() const
{
    return !ApiBaseUrl.IsEmpty();
}

FString FPSZAuthApiClient::ProviderToApiString(EPSZIdentityProvider Provider)
{
    switch (Provider)
    {
        case EPSZIdentityProvider::Apple: return TEXT("apple");
        case EPSZIdentityProvider::Google: return TEXT("google");
        case EPSZIdentityProvider::Steam: return TEXT("steam");
        default: return FString();
    }
}

bool FPSZAuthApiClient::ReadString(
    const TSharedPtr<FJsonObject>& Json,
    const TCHAR* Field,
    FString& OutValue)
{
    return Json.IsValid() && Json->TryGetStringField(Field, OutValue);
}

FString FPSZAuthApiClient::ReadErrorCode(const TSharedPtr<FJsonObject>& Json)
{
    FString ErrorCode;
    if (ReadString(Json, TEXT("error"), ErrorCode))
    {
        return ErrorCode;
    }
    return TEXT("UNEXPECTED_RESPONSE");
}

void FPSZAuthApiClient::SendJson(
    const FString& Path,
    const FString& Verb,
    const TSharedRef<FJsonObject>& Body,
    const FString& BearerToken,
    FJsonHttpCallback Callback) const
{
    if (!IsConfigured())
    {
        Callback(0, false, nullptr);
        return;
    }

    FString BodyString;
    const bool bHasBody = !Verb.Equals(TEXT("GET"), ESearchCase::IgnoreCase);
    if (bHasBody && !SerializeJson(Body, BodyString))
    {
        Callback(0, false, nullptr);
        return;
    }

    TSharedRef<IHttpRequest, ESPMode::ThreadSafe> Request =
        FHttpModule::Get().CreateRequest();

    Request->SetURL(ApiBaseUrl + Path);
    Request->SetVerb(Verb);
    Request->SetHeader(TEXT("Accept"), TEXT("application/json"));
    Request->SetHeader(TEXT("Cache-Control"), TEXT("no-store"));
    if (bHasBody)
    {
        Request->SetHeader(TEXT("Content-Type"), TEXT("application/json"));
        Request->SetContentAsString(BodyString);
    }
    Request->SetTimeout(15.0f);

    if (!BearerToken.IsEmpty())
    {
        Request->SetHeader(TEXT("Authorization"), TEXT("Bearer ") + BearerToken);
    }

    // No Origin or Cookie headers are added. Do not enable a cookie jar for
    // these native API calls.
    TSharedRef<FJsonHttpCallback, ESPMode::ThreadSafe> Completion =
        MakeShared<FJsonHttpCallback, ESPMode::ThreadSafe>(MoveTemp(Callback));

    Request->OnProcessRequestComplete().BindLambda(
        [Completion](FHttpRequestPtr CompletedRequest,
                     FHttpResponsePtr Response,
                     const bool bConnectedSuccessfully)
        {
            if (!bConnectedSuccessfully || !Response.IsValid())
            {
                (*Completion)(0, false, nullptr);
                return;
            }

            const int32 StatusCode = Response->GetResponseCode();
            const TSharedPtr<FJsonObject> Json = ParseJson(Response->GetContentAsString());
            (*Completion)(StatusCode, true, Json);
        });

    if (!Request->ProcessRequest())
    {
        (*Completion)(0, false, nullptr);
    }
}

void FPSZAuthApiClient::RequestLoginChallenge(
    EPSZIdentityProvider Provider,
    FPSZLoginChallengeCallback Callback) const
{
    const FString ProviderName = ProviderToApiString(Provider);
    if (ProviderName != TEXT("apple") && ProviderName != TEXT("google"))
    {
        TPSZApiResult<FPSZLoginChallenge> Result;
        Result.Error.Code = TEXT("UNSUPPORTED_LOGIN_PROVIDER");
        Callback(MoveTemp(Result));
        return;
    }

    const FString Path = TEXT("/v1/auth/") + ProviderName + TEXT("/challenge");
    SendJson(Path, TEXT("POST"), MakeObject(), FString(),
        [Callback = MoveTemp(Callback)](
            int32 Status, bool bTransport, const TSharedPtr<FJsonObject>& Json) mutable
        {
            TPSZApiResult<FPSZLoginChallenge> Result;
            Result.Error.HttpStatus = Status;
            Result.Error.bTransportFailure = !bTransport;

            if (bTransport && Status == 201 &&
                ReadString(Json, TEXT("challengeId"), Result.Value.ChallengeId) &&
                ReadString(Json, TEXT("nonce"), Result.Value.Nonce) &&
                ReadString(Json, TEXT("expiresAt"), Result.Value.ExpiresAt))
            {
                Result.bSuccess = true;
            }
            else
            {
                Result.Error.Code = bTransport ? ReadErrorCode(Json) : TEXT("NETWORK_ERROR");
            }
            Callback(MoveTemp(Result));
        });
}

void FPSZAuthApiClient::CompleteLogin(
    EPSZIdentityProvider Provider,
    const FString& ChallengeId,
    const FString& ProviderIdToken,
    FPSZLoginSessionCallback Callback) const
{
    const FString ProviderName = ProviderToApiString(Provider);
    if ((ProviderName != TEXT("apple") && ProviderName != TEXT("google")) ||
        ChallengeId.IsEmpty() || ProviderIdToken.IsEmpty())
    {
        TPSZApiResult<FPSZLoginSession> Result;
        Result.Error.Code = TEXT("INVALID_ARGUMENT");
        Callback(MoveTemp(Result));
        return;
    }

    TSharedRef<FJsonObject> Body = MakeObject();
    Body->SetStringField(TEXT("challengeId"), ChallengeId);
    Body->SetStringField(TEXT("idToken"), ProviderIdToken);

    SendJson(TEXT("/v1/auth/") + ProviderName, TEXT("POST"), Body, FString(),
        [Callback = MoveTemp(Callback)](
            int32 Status, bool bTransport, const TSharedPtr<FJsonObject>& Json) mutable
        {
            TPSZApiResult<FPSZLoginSession> Result;
            Result.Error.HttpStatus = Status;
            Result.Error.bTransportFailure = !bTransport;

            if (bTransport && Status == 200 &&
                ReadString(Json, TEXT("accountId"), Result.Value.AccountId) &&
                ReadString(Json, TEXT("token"), Result.Value.Token) &&
                ReadString(Json, TEXT("sessionId"), Result.Value.SessionId) &&
                ReadString(Json, TEXT("expiresAt"), Result.Value.ExpiresAt))
            {
                Json->TryGetBoolField(TEXT("isNewAccount"), Result.Value.bIsNewAccount);
                Result.bSuccess = true;
            }
            else
            {
                Result.Error.Code = bTransport ? ReadErrorCode(Json) : TEXT("NETWORK_ERROR");
            }
            Callback(MoveTemp(Result));
        });
}

void FPSZAuthApiClient::CompleteSteamLogin(
    const FString& SteamWebApiTicket,
    FPSZLoginSessionCallback Callback) const
{
    if (SteamWebApiTicket.IsEmpty() || SteamWebApiTicket.Len() > 12 * 1024)
    {
        TPSZApiResult<FPSZLoginSession> Result;
        Result.Error.Code = TEXT("INVALID_ARGUMENT");
        Callback(MoveTemp(Result));
        return;
    }

    TSharedRef<FJsonObject> Body = MakeObject();
    Body->SetStringField(TEXT("platformProof"), SteamWebApiTicket);

    SendJson(TEXT("/v1/auth/steam"), TEXT("POST"), Body, FString(),
        [Callback = MoveTemp(Callback)](
            int32 Status, bool bTransport, const TSharedPtr<FJsonObject>& Json) mutable
        {
            TPSZApiResult<FPSZLoginSession> Result;
            Result.Error.HttpStatus = Status;
            Result.Error.bTransportFailure = !bTransport;

            if (bTransport && Status == 200 &&
                ReadString(Json, TEXT("accountId"), Result.Value.AccountId) &&
                ReadString(Json, TEXT("token"), Result.Value.Token) &&
                ReadString(Json, TEXT("sessionId"), Result.Value.SessionId) &&
                ReadString(Json, TEXT("expiresAt"), Result.Value.ExpiresAt))
            {
                Json->TryGetBoolField(TEXT("isNewAccount"), Result.Value.bIsNewAccount);
                Result.bSuccess = true;
            }
            else
            {
                Result.Error.Code = bTransport ? ReadErrorCode(Json) : TEXT("NETWORK_ERROR");
            }
            Callback(MoveTemp(Result));
        });
}

void FPSZAuthApiClient::ListLinkedIdentities(
    const FString& SessionToken,
    FPSZLinkedIdentityListCallback Callback) const
{
    if (SessionToken.IsEmpty())
    {
        TPSZApiResult<FPSZLinkedIdentityList> Result;
        Result.Error.Code = TEXT("PSZ_SESSION_REQUIRED");
        Callback(MoveTemp(Result));
        return;
    }

    SendJson(TEXT("/v1/account-links"), TEXT("GET"), MakeObject(), SessionToken,
        [Callback = MoveTemp(Callback)](
            int32 Status, bool bTransport, const TSharedPtr<FJsonObject>& Json) mutable
        {
            TPSZApiResult<FPSZLinkedIdentityList> Result;
            Result.Error.HttpStatus = Status;
            Result.Error.bTransportFailure = !bTransport;

            const TArray<TSharedPtr<FJsonValue>>* Identities = nullptr;
            if (bTransport && Status == 200 && Json.IsValid() &&
                Json->TryGetArrayField(TEXT("identities"), Identities) && Identities)
            {
                for (const TSharedPtr<FJsonValue>& Value : *Identities)
                {
                    const TSharedPtr<FJsonObject> Identity = Value.IsValid() ? Value->AsObject() : nullptr;
                    FPSZLinkedIdentity Entry;
                    if (!ReadString(Identity, TEXT("provider"), Entry.Provider) ||
                        !ReadString(Identity, TEXT("linkedAt"), Entry.LinkedAt) ||
                        Entry.Provider.IsEmpty() || Entry.LinkedAt.IsEmpty())
                    {
                        Result.Error.Code = TEXT("UNEXPECTED_RESPONSE");
                        Callback(MoveTemp(Result));
                        return;
                    }
                    Result.Value.Identities.Add(MoveTemp(Entry));
                }
                Result.bSuccess = true;
            }
            else
            {
                Result.Error.Code = bTransport ? ReadErrorCode(Json) : TEXT("NETWORK_ERROR");
            }
            Callback(MoveTemp(Result));
        });
}

void FPSZAuthApiClient::StartAccountLink(
    EPSZIdentityProvider Provider,
    const FString& SessionToken,
    FPSZAccountLinkChallengeCallback Callback) const
{
    const FString ProviderName = ProviderToApiString(Provider);
    if (ProviderName.IsEmpty() || SessionToken.IsEmpty())
    {
        TPSZApiResult<FPSZAccountLinkChallenge> Result;
        Result.Error.Code = TEXT("INVALID_ARGUMENT");
        Callback(MoveTemp(Result));
        return;
    }

    TSharedRef<FJsonObject> Body = MakeObject();
    Body->SetStringField(TEXT("provider"), ProviderName);

    SendJson(TEXT("/v1/account-links/challenges"), TEXT("POST"), Body, SessionToken,
        [Callback = MoveTemp(Callback), ProviderName](
            int32 Status, bool bTransport, const TSharedPtr<FJsonObject>& Json) mutable
        {
            TPSZApiResult<FPSZAccountLinkChallenge> Result;
            Result.Error.HttpStatus = Status;
            Result.Error.bTransportFailure = !bTransport;

            if (bTransport && Status == 201 &&
                ReadString(Json, TEXT("challengeId"), Result.Value.ChallengeId) &&
                ReadString(Json, TEXT("challengeToken"), Result.Value.ChallengeToken) &&
                ReadString(Json, TEXT("provider"), Result.Value.Provider) &&
                ReadString(Json, TEXT("expiresAt"), Result.Value.ExpiresAt))
            {
                Json->TryGetStringField(TEXT("providerNonce"), Result.Value.ProviderNonce);
                Json->TryGetStringField(TEXT("steamTicketIdentity"), Result.Value.SteamTicketIdentity);
                Result.bSuccess = Result.Value.Provider == ProviderName;
                if (!Result.bSuccess)
                {
                    Result.Error.Code = TEXT("PROVIDER_MISMATCH");
                }
            }
            else
            {
                Result.Error.Code = bTransport ? ReadErrorCode(Json) : TEXT("NETWORK_ERROR");
            }
            Callback(MoveTemp(Result));
        });
}

void FPSZAuthApiClient::CompleteAccountLink(
    EPSZIdentityProvider Provider,
    const FString& SessionToken,
    const FString& ChallengeId,
    const FString& ChallengeToken,
    const FString& ProviderProof,
    FPSZAccountLinkCallback Callback) const
{
    const FString ProviderName = ProviderToApiString(Provider);
    if (ProviderName.IsEmpty() || SessionToken.IsEmpty() ||
        ChallengeId.IsEmpty() || ChallengeToken.IsEmpty() || ProviderProof.IsEmpty())
    {
        TPSZApiResult<FPSZAccountLinkResult> Result;
        Result.Error.Code = TEXT("INVALID_ARGUMENT");
        Callback(MoveTemp(Result));
        return;
    }

    TSharedRef<FJsonObject> Body = MakeObject();
    Body->SetStringField(TEXT("provider"), ProviderName);
    Body->SetStringField(TEXT("challengeToken"), ChallengeToken);
    Body->SetStringField(TEXT("platformProof"), ProviderProof);

    const FString Path = TEXT("/v1/account-links/challenges/") +
        ChallengeId + TEXT("/complete");

    SendJson(Path, TEXT("POST"), Body, SessionToken,
        [Callback = MoveTemp(Callback)](
            int32 Status, bool bTransport, const TSharedPtr<FJsonObject>& Json) mutable
        {
            TPSZApiResult<FPSZAccountLinkResult> Result;
            Result.Error.HttpStatus = Status;
            Result.Error.bTransportFailure = !bTransport;

            FString LinkStatus;
            if (bTransport && Status == 200 &&
                ReadString(Json, TEXT("status"), LinkStatus) &&
                LinkStatus == TEXT("linked"))
            {
                Result.bSuccess = true;
                Result.Value.bLinked = true;
            }
            else
            {
                Result.Error.Code = bTransport ? ReadErrorCode(Json) : TEXT("NETWORK_ERROR");
            }
            Callback(MoveTemp(Result));
        });
}


void FPSZAuthApiClient::StartAccountUnlink(
    EPSZIdentityProvider Provider,
    const FString& SessionToken,
    FPSZAccountLinkChallengeCallback Callback) const
{
    const FString ProviderName = ProviderToApiString(Provider);
    if (ProviderName.IsEmpty() || SessionToken.IsEmpty())
    {
        TPSZApiResult<FPSZAccountLinkChallenge> Result;
        Result.Error.Code = TEXT("INVALID_ARGUMENT");
        Callback(MoveTemp(Result));
        return;
    }

    TSharedRef<FJsonObject> Body = MakeObject();
    Body->SetStringField(TEXT("provider"), ProviderName);

    SendJson(TEXT("/v1/account-links/unlink-challenges"), TEXT("POST"), Body, SessionToken,
        [Callback = MoveTemp(Callback), ProviderName](
            int32 Status, bool bTransport, const TSharedPtr<FJsonObject>& Json) mutable
        {
            TPSZApiResult<FPSZAccountLinkChallenge> Result;
            Result.Error.HttpStatus = Status;
            Result.Error.bTransportFailure = !bTransport;

            if (bTransport && Status == 201 &&
                ReadString(Json, TEXT("challengeId"), Result.Value.ChallengeId) &&
                ReadString(Json, TEXT("challengeToken"), Result.Value.ChallengeToken) &&
                ReadString(Json, TEXT("provider"), Result.Value.Provider) &&
                ReadString(Json, TEXT("expiresAt"), Result.Value.ExpiresAt))
            {
                Json->TryGetStringField(TEXT("providerNonce"), Result.Value.ProviderNonce);
                Json->TryGetStringField(TEXT("steamTicketIdentity"), Result.Value.SteamTicketIdentity);
                Result.bSuccess = Result.Value.Provider == ProviderName;
                if (!Result.bSuccess)
                {
                    Result.Error.Code = TEXT("PROVIDER_MISMATCH");
                }
            }
            else
            {
                Result.Error.Code = bTransport ? ReadErrorCode(Json) : TEXT("NETWORK_ERROR");
            }
            Callback(MoveTemp(Result));
        });
}

void FPSZAuthApiClient::CompleteAccountUnlink(
    EPSZIdentityProvider Provider,
    const FString& SessionToken,
    const FString& ChallengeId,
    const FString& ChallengeToken,
    const FString& ProviderProof,
    FPSZAccountUnlinkCallback Callback) const
{
    const FString ProviderName = ProviderToApiString(Provider);
    if (ProviderName.IsEmpty() || SessionToken.IsEmpty() ||
        ChallengeId.IsEmpty() || ChallengeToken.IsEmpty() || ProviderProof.IsEmpty())
    {
        TPSZApiResult<FPSZAccountUnlinkResult> Result;
        Result.Error.Code = TEXT("INVALID_ARGUMENT");
        Callback(MoveTemp(Result));
        return;
    }

    TSharedRef<FJsonObject> Body = MakeObject();
    Body->SetStringField(TEXT("provider"), ProviderName);
    Body->SetStringField(TEXT("challengeToken"), ChallengeToken);
    Body->SetStringField(TEXT("platformProof"), ProviderProof);

    const FString Path = TEXT("/v1/account-links/unlink-challenges/") +
        ChallengeId + TEXT("/complete");

    SendJson(Path, TEXT("POST"), Body, SessionToken,
        [Callback = MoveTemp(Callback)](
            int32 Status, bool bTransport, const TSharedPtr<FJsonObject>& Json) mutable
        {
            TPSZApiResult<FPSZAccountUnlinkResult> Result;
            Result.Error.HttpStatus = Status;
            Result.Error.bTransportFailure = !bTransport;

            FString UnlinkStatus;
            if (bTransport && Status == 200 &&
                ReadString(Json, TEXT("status"), UnlinkStatus) &&
                UnlinkStatus == TEXT("unlinked"))
            {
                Result.bSuccess = true;
                Result.Value.bUnlinked = true;
            }
            else
            {
                Result.Error.Code = bTransport ? ReadErrorCode(Json) : TEXT("NETWORK_ERROR");
            }
            Callback(MoveTemp(Result));
        });
}
