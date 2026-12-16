import { createServiceRequestSigner } from "./service-request-auth.js";
import type { ProvisionDedicatedServerCommand } from "./dedicated-server-registry.js";
import type { ServerRegistrationApi } from "./server-registration-worker.js";
import { ServerRegistrationError } from "./server-registration-worker.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createServerRegistrationHttpApi(config: {
  apiOrigin: string;
  keyId: string;
  secret: string;
  fetcher?: typeof fetch;
}): ServerRegistrationApi {
  let origin: URL;
  try { origin = new URL(config.apiOrigin); } catch { throw new TypeError("apiOrigin must be a valid HTTPS origin."); }
  if (origin.protocol !== "https:" || origin.origin !== config.apiOrigin || origin.pathname !== "/" ||
      origin.search || origin.hash || origin.username || origin.password) {
    throw new TypeError("apiOrigin must be an exact HTTPS origin.");
  }
  const fetcher = config.fetcher ?? fetch;
  const signer = createServiceRequestSigner({ keyId: config.keyId, secret: config.secret });
  const path = "/internal/servers/register";

  return {
    async registerServer(command: ProvisionDedicatedServerCommand, signal: AbortSignal): Promise<string> {
      const body = JSON.stringify(command);
      const signature = signer.sign({ method: "POST", path, body });
      let response: Response;
      try {
        response = await fetcher(new URL(path, origin), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-psz-service-key-id": signature.keyId,
            "x-psz-service-timestamp": signature.timestamp,
            "x-psz-service-nonce": signature.nonce,
            "x-psz-service-signature": signature.signature,
          },
          body,
          signal,
          redirect: "error",
          cache: "no-store",
        });
      } catch {
        throw new ServerRegistrationError("registration_transport_error", true);
      }
      if (response.status !== 200 && response.status !== 201) {
        if (response.status === 409) {
          throw new ServerRegistrationError("registration_conflict", false);
        }
        if (response.status >= 500 || response.status === 408 || response.status === 429) {
          throw new ServerRegistrationError("registration_api_unavailable", true);
        }
        throw new ServerRegistrationError("registration_rejected", false);
      }
      let payload: unknown;
      try { payload = await response.json(); } catch {
        throw new ServerRegistrationError("registration_invalid_response", true);
      }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new ServerRegistrationError("registration_invalid_response", true);
      }
      const result = payload as Record<string, unknown>;
      if (typeof result.serverInstanceId !== "string" || !UUID.test(result.serverInstanceId) ||
          result.processGeneration !== 1 ||
          typeof result.status !== "string" ||
          !["provisioning", "starting", "ready", "allocated", "in_match", "draining", "unhealthy", "offline"].includes(result.status) ||
          result.heartbeatToken !== command.heartbeatToken ||
          result.admissionCredential !== command.admissionCredential) {
        throw new ServerRegistrationError("registration_response_mismatch", false);
      }
      return result.serverInstanceId;
    },
  };
}
