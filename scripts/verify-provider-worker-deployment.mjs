import { readFile } from "node:fs/promises";
import { strict as assert } from "node:assert";

const unitPath = new URL("../ops/systemd/psz-provider-worker.service", import.meta.url);
const envPath = new URL("../ops/systemd/provider-worker.env.example", import.meta.url);
const switchPath = new URL("./switch-provider-worker-release.sh", import.meta.url);
const unit = await readFile(unitPath, "utf8");
const env = await readFile(envPath, "utf8");
const releaseSwitch = await readFile(switchPath, "utf8");

function requireLine(source, expression, message) {
  assert.match(source, expression, message);
}

function forbidLine(source, expression, message) {
  assert.doesNotMatch(source, expression, message);
}

// Keep the unit aligned with the documented, root-owned deployment layout.
for (const [expression, message] of [
  [/^Type=simple$/m, "systemd service must use Type=simple"],
  [/^User=psz-worker$/m, "service must run as the dedicated psz-worker user"],
  [/^Group=psz-worker$/m, "service must use the dedicated psz-worker group"],
  [/^WorkingDirectory=\/opt\/plague-strike\/current$/m, "unexpected active-release working directory"],
  [/^EnvironmentFile=\/etc\/plague-strike\/provider-worker\.env$/m, "unexpected environment file path"],
  [/^ExecStart=\/usr\/bin\/node \/opt\/plague-strike\/current\/dist\/provider-operation-worker-main\.js$/m, "unexpected worker entry point"],
  [/^Restart=on-failure$/m, "worker must restart after failure"],
  [/^KillSignal=SIGTERM$/m, "worker must receive SIGTERM for graceful shutdown"],
  [/^UMask=0077$/m, "service umask must restrict newly created files"],
  [/^NoNewPrivileges=true$/m, "privilege escalation must be disabled"],
  [/^ProtectSystem=strict$/m, "host filesystem must be read-only to the service"],
  [/^ProtectHome=true$/m, "home directories must be protected"],
  [/^RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6$/m, "unexpected address-family policy"],
]) requireLine(unit, expression, message);

for (const [expression, message] of [
  [/^PrivateTmp=true$/m, "private temporary directory must remain enabled"],
  [/^PrivateDevices=true$/m, "private device namespace must remain enabled"],
  [/^ProtectKernelTunables=true$/m, "kernel tunables protection must remain enabled"],
  [/^ProtectKernelModules=true$/m, "kernel modules protection must remain enabled"],
  [/^ProtectControlGroups=true$/m, "control groups protection must remain enabled"],
  [/^RestrictSUIDSGID=true$/m, "SUID/SGID restriction must remain enabled"],
  [/^LockPersonality=true$/m, "personality locking must remain enabled"],
]) requireLine(unit, expression, message);

for (const [expression, message] of [
  [/^DATABASE_URL=postgresql:\/\//m, "example must declare a PostgreSQL DATABASE_URL"],
  [/^DATABASE_SSL=true$/m, "example must keep PostgreSQL TLS enabled"],
  [/^PROVIDER_WORKER_ADAPTER_MODULE=\/opt\/plague-strike\/providers\/provider-adapter\.mjs$/m, "adapter path must match deployment documentation"],
]) requireLine(env, expression, message);

forbidLine(env, /^DATABASE_SSL=false$/m, "TLS must not be disabled in the deployment example");
forbidLine(env, /^\s*(?:export\s+)?(?:AWS_SECRET_ACCESS_KEY|DATABASE_PASSWORD|PROVIDER_API_SECRET)=\s*[^#\s].+$/m,
  "example must not contain populated credentials");
forbidLine(unit, /^ExecStart=.*(?:tsx|src\/)/m, "production unit must run compiled JavaScript, not TypeScript source");

for (const [expression, message] of [
  [/^flock -n 9/m, "release switch must serialize concurrent deployments"],
  [/^mv -Tf /m, "release switch must atomically replace the active symlink"],
  [/^systemctl restart "\$SERVICE" && sleep 3 && systemctl is-active --quiet "\$SERVICE"$/m, "release switch must verify service activation"],
  [/attempting rollback/i, "release switch must attempt rollback after activation failure"],
  [/^RELEASE_ID="\$1"$/m, "release switch must consume a validated release identifier"],
]) requireLine(releaseSwitch, expression, message);

forbidLine(releaseSwitch, /npm (?:install|ci|update)/, "release switch must not mutate dependencies on the production host");

console.log("Provider worker deployment and release-switch checks passed.");
