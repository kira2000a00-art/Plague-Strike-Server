import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";

const unitPath = new URL("../ops/systemd/psz-provider-worker.service", import.meta.url);
const envPath = new URL("../ops/systemd/provider-worker.env.example", import.meta.url);
const switchPath = new URL("./switch-provider-worker-release.sh", import.meta.url);
const apiUnitPath = new URL("../ops/systemd/psz-api.service", import.meta.url);
const apiEnvPath = new URL("../ops/systemd/api.env.example", import.meta.url);
const apiSwitchPath = new URL("./switch-api-release.sh", import.meta.url);
const unit = await readFile(unitPath, "utf8");
const env = await readFile(envPath, "utf8");
const releaseSwitch = await readFile(switchPath, "utf8");
const apiUnit = await readFile(apiUnitPath, "utf8");
const apiEnv = await readFile(apiEnvPath, "utf8");
const apiReleaseSwitch = await readFile(apiSwitchPath, "utf8");

// Parse both deployment scripts with Bash during CI; static text assertions alone do not catch syntax errors.
execFileSync("bash", ["-n"], { input: releaseSwitch, encoding: "utf8" });
execFileSync("bash", ["-n"], { input: apiReleaseSwitch, encoding: "utf8" });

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
  [/^DATABASE_SSL=true$/m, "example must keep PostgreSQL TLS enabled"],
  [/^PROVIDER_WORKER_ADAPTER_MODULE=\/opt\/plague-strike\/providers\/provider-adapter\.mjs$/m, "adapter path must match deployment documentation"],
]) requireLine(env, expression, message);
requireLine(unit, /^LoadCredential=DATABASE_URL:\/etc\/plague-strike\/credentials\/DATABASE_URL$/m,
  "provider worker must load DATABASE_URL through systemd credentials");
forbidLine(env, /^DATABASE_URL=/m, "database credentials must not be placed in the worker environment file");

forbidLine(env, /^DATABASE_SSL=false$/m, "TLS must not be disabled in the deployment example");
forbidLine(env, /^\s*(?:export\s+)?(?:AWS_SECRET_ACCESS_KEY|DATABASE_PASSWORD|PROVIDER_API_SECRET)=\s*[^#\s].+$/m,
  "example must not contain populated credentials");
forbidLine(unit, /^ExecStart=.*(?:tsx|src\/)/m, "production unit must run compiled JavaScript, not TypeScript source");

for (const [expression, message] of [
  [/^flock -n 9/m, "release switch must serialize concurrent deployments"],
  [/^\s*mv -Tf /m, "release switch must atomically replace the active symlink"],
  [/systemctl restart "\$SERVICE" && sleep 3 && systemctl is-active --quiet "\$SERVICE"/, "release switch must verify service activation"],
  [/attempting rollback/i, "release switch must attempt rollback after activation failure"],
  [/^RELEASE_ID="\$1"$/m, "release switch must consume a validated release identifier"],
]) requireLine(releaseSwitch, expression, message);

forbidLine(releaseSwitch, /npm (?:install|ci|update)/, "release switch must not mutate dependencies on the production host");

// The public API has a separate release root and service identity from the provider worker.
for (const [expression, message] of [
  [/^Type=simple$/m, "API service must use Type=simple"],
  [/^User=psz-api$/m, "API must run as the dedicated psz-api user"],
  [/^Group=psz-api$/m, "API must use the dedicated psz-api group"],
  [/^WorkingDirectory=\/opt\/plague-strike-api\/current$/m, "unexpected API release directory"],
  [/^EnvironmentFile=\/etc\/plague-strike\/api\.env$/m, "unexpected API environment file path"],
  [/^ExecStart=\/usr\/bin\/node \/opt\/plague-strike-api\/current\/dist\/server\.js$/m, "API must run the compiled server entry point"],
  [/^Restart=on-failure$/m, "API must restart after process failure"],
  [/^TimeoutStopSec=45s$/m, "API graceful-stop ceiling must remain explicit"],
  [/^KillSignal=SIGTERM$/m, "API must receive SIGTERM for graceful shutdown"],
  [/^UMask=0077$/m, "API service umask must restrict new files"],
  [/^NoNewPrivileges=true$/m, "API privilege escalation must be disabled"],
  [/^ProtectSystem=strict$/m, "API host filesystem must be read-only"],
  [/^ProtectHome=true$/m, "API home directories must be protected"],
  [/^RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6$/m, "unexpected API address-family policy"],
]) requireLine(apiUnit, expression, message);

for (const [expression, message] of [
  [/^PrivateTmp=true$/m, "API private temporary directory must remain enabled"],
  [/^PrivateDevices=true$/m, "API private device namespace must remain enabled"],
  [/^ProtectKernelTunables=true$/m, "API kernel tunables protection must remain enabled"],
  [/^ProtectKernelModules=true$/m, "API kernel modules protection must remain enabled"],
  [/^ProtectControlGroups=true$/m, "API control groups protection must remain enabled"],
  [/^RestrictSUIDSGID=true$/m, "API SUID/SGID restriction must remain enabled"],
  [/^LockPersonality=true$/m, "API personality locking must remain enabled"],
]) requireLine(apiUnit, expression, message);

for (const [expression, message] of [
  [/^HOST=127\.0\.0\.1$/m, "API example must bind to loopback by default"],
  [/^PORT=8080$/m, "API example must use the documented local listener port"],
  [/^DATABASE_SSL=true$/m, "API example must explicitly enable PostgreSQL TLS"],
  [/^PUBLIC_ORIGIN=https:\/\/api\.example\.com$/m, "API example must declare an exact HTTPS public origin"],
  [/^TRUSTED_PROXY_IPS=127\.0\.0\.1,::1$/m, "API example must document exact local proxy source addresses"],
  [/^STEAM_APP_ID=REPLACE_WITH_NUMERIC_STEAM_APP_ID$/m, "API example must keep the AppID as a placeholder"],
  [/^MATCHMAKER_SERVICE_KEY_ID=matchmaker-v1$/m, "API example must declare the required matchmaker service key ID"],
]) requireLine(apiEnv, expression, message);

for (const name of [
  "DATABASE_URL",
  "STEAM_PUBLISHER_API_KEY",
  "SESSION_BINDING_PEPPER",
  "CSRF_SECRET",
  "STEAM_RATE_LIMIT_PEPPER",
  "SESSION_RATE_LIMIT_PEPPER",
  "ACCOUNT_LINK_RATE_LIMIT_PEPPER",
  "COMMUNITY_AGENT_RATE_LIMIT_PEPPER",
  "ADMISSION_GRANT_PRIVATE_KEY_PEM",
  "ADMISSION_TOKEN_ENCRYPTION_KEY_BASE64",
  "MATCHMAKER_SERVICE_SECRET",
]) {
  requireLine(apiUnit, new RegExp("^LoadCredential=" + name + ":/etc/plague-strike/credentials/" + name + "$", "m"),
    "API unit must load " + name + " through systemd credentials");
  forbidLine(apiEnv, new RegExp("^" + name + "=", "m"),
    "API environment example must not place " + name + " in process environment");
}

forbidLine(apiEnv, /^DATABASE_SSL=false$/m, "API example must not disable PostgreSQL TLS");
forbidLine(apiEnv, /^\s*(?:export\s+)?(?:AWS_SECRET_ACCESS_KEY|DATABASE_PASSWORD|PROVIDER_API_SECRET)=\s*[^#\s].+$/m,
  "API example must not contain populated provider or database credentials");
forbidLine(apiUnit, /^ExecStart=.*(?:tsx|src\/)/m, "API production unit must run compiled JavaScript, not TypeScript source");


// The API release switch is distinct from the provider-worker switch and waits for
// application readiness (not merely a running systemd process).
for (const [expression, message] of [
  [/^ROOT="\/opt\/plague-strike-api"$/m, "API switch must use its own release root"],
  [/^SERVICE="psz-api\.service"$/m, "API switch must target only the API unit"],
  [/^LOCK="\/run\/lock\/psz-api-deploy\.lock"$/m, "API deployments must have a separate lock"],
  [/^HEALTH_URL="http:\/\/127\.0\.0\.1:8080\/health\/ready"$/m, "API switch must probe the local readiness endpoint"],
  [/^flock -n 9/m, "API release switch must serialize concurrent deployments"],
  [/^\s*mv -Tf /m, "API release switch must atomically replace the active symlink"],
  [/wait_until_ready/m, "API release switch must wait for application readiness"],
  [/attempting rollback/i, "API release switch must attempt rollback after readiness failure"],
  [/^RELEASE_ID="\$1"$/m, "API release switch must consume a validated release identifier"],
  [/dist\/server\.js/m, "API release switch must validate the compiled API entry point"],
  [/package-lock\.json/m, "API release switch must require the lockfile in each release"],
  [/node_modules\/pg/m, "API release switch must require the PostgreSQL runtime dependency"],
  [/migrations/m, "API release switch must require migration files in each release"],
  [/find.*-type l -print -quit/, "API release switch must reject symlinks in release trees"],
]) requireLine(apiReleaseSwitch, expression, message);
forbidLine(apiReleaseSwitch, /switch-provider-worker|psz-provider-worker/, "API release switch must not operate on the provider worker");
forbidLine(apiReleaseSwitch, /npm (?:install|ci|update)/, "API release switch must not mutate dependencies on the production host");


const workerUnits = [
  ["psz-matchmaking-worker.service", "matchmaking-worker.env", "matchmaking-worker-main.js", ["DATABASE_URL"]],
  ["psz-provider-provisioning-worker.service", "provider-provisioning-worker.env", "provider-provisioning-worker-main.js", ["DATABASE_URL", "SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64"]],
  ["psz-server-registration-worker.service", "server-registration-worker.env", "server-registration-worker-main.js", ["DATABASE_URL", "SERVER_ORCHESTRATOR_SERVICE_SECRET", "SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64"]],
  ["psz-server-process-bootstrap-worker.service", "server-process-bootstrap-worker.env", "server-process-bootstrap-worker-main.js", ["DATABASE_URL", "SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64"]],
];
for (const [filename, environmentFile, entryPoint, credentials] of workerUnits) {
  const source = await readFile(new URL("../ops/systemd/" + filename, import.meta.url), "utf8");
  requireLine(source, /^User=psz-worker$/m, filename + " must run as psz-worker");
  requireLine(source, new RegExp("^EnvironmentFile=/etc/plague-strike/" + environmentFile.replaceAll(".", "\\.") + "$", "m"),
    filename + " must use its dedicated environment file");
  requireLine(source, new RegExp("^ExecStart=/usr/bin/node /opt/plague-strike/current/dist/" + entryPoint.replaceAll(".", "\\.") + "$", "m"),
    filename + " must execute the compiled worker entry point");
  requireLine(source, /^Restart=on-failure$/m, filename + " must restart on failure");
  requireLine(source, /^KillSignal=SIGTERM$/m, filename + " must request graceful shutdown");
  requireLine(source, /^NoNewPrivileges=true$/m, filename + " must disable privilege escalation");
  requireLine(source, /^ProtectSystem=strict$/m, filename + " must use strict filesystem protection");
  for (const credential of credentials) {
    requireLine(source, new RegExp("^LoadCredential=" + credential + ":/etc/plague-strike/credentials/" + credential + "$", "m"),
      filename + " must load " + credential + " as a systemd credential");
  }
}

console.log("API and all worker deployment-template checks passed.");
