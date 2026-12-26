import { createServiceRequestSigner } from "./service-request-auth.js";
import type { ProvisionDedicatedServerCommand } from "./dedicated-server-registry.js";
import type { ServerRegistrationApi } from "./server-registration-worker.js";
import { ServerRegistrationError } from "./server-registration-worker.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function readBoundedJson(response: Response): Promise<unknown> {
  const declared = response.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > 8192)) {
    await response.body?.cancel().catch(() => undefined);
    throw new ServerRegistrationError("registration_invalid_response", true);
  }
  if (!response.body) throw new ServerRegistrationError("registration_invalid_response", true);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > 8192) {
        await reader.cancel().catch(() => undefined);
        throw new ServerRegistrationError("registration_invalid_response", true);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ServerRegistrationError) throw error;
    throw new ServerRegistrationError("registration_invalid_response", true);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new ServerRegistrationError("registration_invalid_response", true); }
}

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
      const cacheDirectives = (response.headers.get("cache-control") ?? "").toLowerCase().split(",").map(value => value.trim());
      if (!cacheDirectives.includes("no-store")) {
        await response.body?.cancel().catch(() => undefined);
        throw new ServerRegistrationError("registration_cache_policy_invalid", false);
      }
      if (response.status !== 200 && response.status !== 201) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 409) {
          throw new ServerRegistrationError("registration_conflict", false);
        }
        if (response.status >= 500 || response.status === 408 || response.status === 429) {
          throw new ServerRegistrationError("registration_api_unavailable", true);
        }
        throw new ServerRegistrationError("registration_rejected", false);
      }
      const payload = await readBoundedJson(response);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new ServerRegistrationError("registration_invalid_response", true);
      }
      const result = payload as Record<string, unknown>;
      if (typeof result.serverInstanceId !== "string" || !UUID.test(result.serverInstanceId) ||
          result.processGeneration !== 1 ||
          typeof result.status !== "string" ||
          !["provisioning", "starting", "ready", "allocated", "in_match", "draining", "unhealthy", "offline"].includes(result.status) ||
          Object.prototype.hasOwnProperty.call(result, "heartbeatToken") ||
          Object.prototype.hasOwnProperty.call(result, "admissionCredential")) {
        throw new ServerRegistrationError("registration_response_mismatch", false);
      }
      return result.serverInstanceId;
    },
  };
}
