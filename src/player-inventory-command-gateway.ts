import type { InventoryGrantOrigin, InventoryMutationResult, PostgresPlayerInventoryStore } from "./postgres-player-inventory-store.js";
import type { ServicePrincipal, ServiceRequestInput } from "./service-request-auth.js";
import type { createServiceRequestAuthenticator } from "./service-request-auth.js";

export interface InventoryPrincipalPolicy {
  actorKind: "system" | "admin";
  grantOrigins: readonly Exclude<InventoryGrantOrigin, "purchase">[];
  canRevoke: boolean;
}

type Command =
  | { operation: "grant"; idempotencyKey: string; accountId: string; cosmeticId: string;
      origin: Exclude<InventoryGrantOrigin, "purchase">; reasonCode: string }
  | { operation: "revoke"; idempotencyKey: string; accountId: string; itemInstanceId: string; reasonCode: string };

const COMMAND_PATH = "/internal/inventory/commands";
const ACCOUNT = /^[A-Za-z0-9._:-]{1,256}$/;
const COSMETIC = /^[a-z0-9][a-z0-9._-]{0,95}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KEY = /^[A-Za-z0-9._:-]{1,200}$/;
const REASON = /^[a-z][a-z0-9_]{0,63}$/;

function parse(body: string | Uint8Array): Command {
  const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  if (!bytes.byteLength || bytes.byteLength > 8192) throw new TypeError("Invalid body size.");
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError("Invalid command.");
  const v = value as Record<string, unknown>;
  const keys = Object.keys(v).sort();
  if (v.operation === "grant") {
    const expected = ["accountId", "cosmeticId", "idempotencyKey", "operation", "origin", "reasonCode"].sort();
    if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i]) ||
        typeof v.idempotencyKey !== "string" || !KEY.test(v.idempotencyKey) ||
        typeof v.accountId !== "string" || !ACCOUNT.test(v.accountId) ||
        typeof v.cosmeticId !== "string" || !COSMETIC.test(v.cosmeticId) ||
        (v.origin !== "reward" && v.origin !== "case" && v.origin !== "compensation") ||
        typeof v.reasonCode !== "string" || !REASON.test(v.reasonCode)) throw new TypeError("Invalid grant.");
    return { operation: "grant", idempotencyKey: v.idempotencyKey, accountId: v.accountId,
      cosmeticId: v.cosmeticId, origin: v.origin, reasonCode: v.reasonCode };
  }
  if (v.operation === "revoke") {
    const expected = ["accountId", "idempotencyKey", "itemInstanceId", "operation", "reasonCode"].sort();
    if (keys.length !== expected.length || keys.some((k, i) => k !== expected[i]) ||
        typeof v.idempotencyKey !== "string" || !KEY.test(v.idempotencyKey) ||
        typeof v.accountId !== "string" || !ACCOUNT.test(v.accountId) ||
        typeof v.itemInstanceId !== "string" || !UUID.test(v.itemInstanceId) ||
        typeof v.reasonCode !== "string" || !REASON.test(v.reasonCode)) throw new TypeError("Invalid revoke.");
    return { operation: "revoke", idempotencyKey: v.idempotencyKey, accountId: v.accountId,
      itemInstanceId: v.itemInstanceId, reasonCode: v.reasonCode };
  }
  // "purchase" is intentionally not a supported grant source until commerce
  // verification and refund/reconciliation are implemented.
  throw new TypeError("Unsupported operation.");
}

/** Internal-only gateway. Never expose it as a player-facing route. */
export function createPlayerInventoryCommandGateway(dependencies: {
  authenticator: ReturnType<typeof createServiceRequestAuthenticator>;
  store: Pick<PostgresPlayerInventoryStore, "grant" | "revoke">;
  principalPolicies: Readonly<Record<string, InventoryPrincipalPolicy>>;
}) {
  return {
    async execute(request: ServiceRequestInput):
      Promise<{ status: "completed"; result: InventoryMutationResult } |
        { status: "rejected"; reason: "invalid" | "expired" | "forbidden" | "replayed" | "unavailable" }> {
      if (request === null || typeof request !== "object" ||
          typeof request.method !== "string" || request.method.toUpperCase() !== "POST" ||
          request.path !== COMMAND_PATH) {
        return { status: "rejected", reason: "invalid" };
      }

      const auth = await dependencies.authenticator.authenticate(request, "inventory:command");
      if (auth.status !== "authenticated") return { status: "rejected", reason: auth.status };

      let command: Command;
      try {
        command = parse(request.body);
      } catch {
        return { status: "rejected", reason: "invalid" };
      }

      const principal: ServicePrincipal = auth.principal;
      if (!Object.hasOwn(dependencies.principalPolicies, principal.id)) {
        return { status: "rejected", reason: "forbidden" };
      }
      const policy = dependencies.principalPolicies[principal.id];
      if (!policy) return { status: "rejected", reason: "forbidden" };

      try {
        if (command.operation === "grant") {
          if (!principal.permissions.includes("inventory:grant:" + command.origin) ||
              !policy.grantOrigins.includes(command.origin)) return { status: "rejected", reason: "forbidden" };
          const result = await dependencies.store.grant({
            idempotencyKey: command.idempotencyKey, accountId: command.accountId,
            cosmeticId: command.cosmeticId, origin: command.origin, actorKind: policy.actorKind,
            actorId: principal.id, reasonCode: command.reasonCode,
          });
          return { status: "completed", result };
        }
        if (!policy.canRevoke || policy.actorKind !== "admin" ||
            !principal.permissions.includes("inventory:revoke")) {
          return { status: "rejected", reason: "forbidden" };
        }
        const result = await dependencies.store.revoke({
          idempotencyKey: command.idempotencyKey, accountId: command.accountId,
          itemInstanceId: command.itemInstanceId, actorKind: policy.actorKind,
          actorId: principal.id, reasonCode: command.reasonCode,
        });
        return { status: "completed", result };
      } catch {
        return { status: "rejected", reason: "unavailable" };
      }
    },
  };
}
