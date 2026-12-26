import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { strict as assert } from "node:assert";

const unitPath = new URL("../ops/systemd/psz-provider-worker.service", import.meta.url);
const envPath = new URL("../ops/systemd/provider-worker.env.example", import.meta.url);
const switchPath = new URL("./switch-provider-worker-release.sh", import.meta.url);
const apiUnitPath = new URL("../ops/systemd/psz-api.service", import.meta.url);
const apiEnvPath = new URL("../ops/systemd/api.env.example", import.meta.url);
const apiDeploymentDocPath = new URL("../docs/architecture/049-api-linux-systemd-deployment.md", import.meta.url);
const apiSwitchPath = new URL("./switch-api-release.sh", import.meta.url);
const provisioningUnitPath = new URL("../ops/systemd/psz-provider-provisioning-worker.service", import.meta.url);
const provisioningEnvPath = new URL("../ops/systemd/provisioning-worker.env.example", import.meta.url);
const provisioningSwitchPath = new URL("./switch-provider-provisioning-worker-release.sh", import.meta.url);
const provisioningSwitchTestPath = new URL("./test-provider-provisioning-worker-release-switch.sh", import.meta.url);
const unit = await readFile(unitPath, "utf8");
const env = await readFile(envPath, "utf8");
const releaseSwitch = await readFile(switchPath, "utf8");
const deploymentDoc = await readFile(new URL("../docs/architecture/035-provider-worker-linux-systemd-deployment.md", import.meta.url), "utf8");
const apiUnit = await readFile(apiUnitPath, "utf8");
const apiEnv = await readFile(apiEnvPath, "utf8");
const apiDeploymentDoc = await readFile(apiDeploymentDocPath, "utf8");
const apiReleaseSwitch = await readFile(apiSwitchPath, "utf8");
const provisioningUnit = await readFile(provisioningUnitPath, "utf8");
const provisioningEnv = await readFile(provisioningEnvPath, "utf8");
const provisioningReleaseSwitch = await readFile(provisioningSwitchPath, "utf8");
const provisioningReleaseSwitchTest = await readFile(provisioningSwitchTestPath, "utf8");

// Parse both deployment scripts with Bash during CI; static text assertions alone do not catch syntax errors.
execFileSync("bash", ["-n"], { input: releaseSwitch, encoding: "utf8" });
execFileSync("bash", ["-n"], { input: apiReleaseSwitch, encoding: "utf8" });
execFileSync("bash", ["-n"], { input: provisioningReleaseSwitch, encoding: "utf8" });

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
  [/^\s*mv -Tf /m, "release switch must atomically replace the active symlink"],
  [/systemctl restart "\$SERVICE" && sleep 3 && systemctl is-active --quiet "\$SERVICE"/, "release switch must verify service activation"],
  [/attempting rollback/i, "release switch must attempt rollback after activation failure"],
  [/^RELEASE_ID="\$1"$/m, "release switch must consume a validated release identifier"],
]) requireLine(releaseSwitch, expression, message);

forbidLine(releaseSwitch, /npm (?:install|ci|update)/, "release switch must not mutate dependencies on the production host");

// The existing provider-operation unit must never be mistaken for the provisioning worker.
for (const [expression, message] of [
  [/Provisioning worker rollout ordering \(required\)/, "deployment guide must define provisioning-worker migration safety"],
  [/provider-operation-worker-main\.js/, "guide must identify the existing operation-worker entry point"],
  [/provider-provisioning-worker-main\.js/, "guide must identify the distinct provisioning-worker entry point"],
  [/does not stop or deploy the provisioning worker/, "guide must forbid treating the operation worker unit as provisioning-worker control"],
  [/no provisioning-worker process is deployed or running/, "migration procedure must require provisioning worker quiescence"],
  [/npm run migrate -- status/, "rollout must verify migration state"],
  [/Keep old and new provisioning-worker versions from running concurrently/, "mixed-version provisioning workers must be forbidden"],
]) requireLine(deploymentDoc, expression, message);

// Provisioning has its own service identity, release root, environment and compiled entry point.
for (const [expression, message] of [
  [/^Type=simple$/m, "provisioning worker must use Type=simple"],
  [/^User=psz-provisioning$/m, "provisioning worker must run as a dedicated account"],
  [/^Group=psz-provisioning$/m, "provisioning worker must use its dedicated group"],
  [/^WorkingDirectory=\/opt\/plague-strike-provisioning\/current$/m, "unexpected provisioning release root"],
  [/^EnvironmentFile=\/etc\/plague-strike\/provisioning-worker\.env$/m, "unexpected provisioning environment path"],
  [/^ExecStart=\/usr\/bin\/node \/opt\/plague-strike-provisioning\/current\/dist\/provider-provisioning-worker-main\.js$/m, "unit must start the provisioning worker entry point"],
  [/^TimeoutStopSec=360s$/m, "provisioning worker shutdown timeout must be explicit"],
  [/^KillSignal=SIGTERM$/m, "provisioning worker must receive SIGTERM"],
  [/^Restart=on-failure$/m, "provisioning worker must restart on failure"],
  [/^UMask=0077$/m, "provisioning worker umask must restrict new files"],
  [/^NoNewPrivileges=true$/m, "provisioning worker privilege escalation must be disabled"],
  [/^ProtectSystem=strict$/m, "provisioning worker host filesystem must be read-only"],
  [/^ProtectHome=true$/m, "provisioning worker home directories must be protected"],
  [/^RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6$/m, "unexpected provisioning worker address-family policy"],
  [/^SyslogIdentifier=psz-provider-provisioning-worker$/m, "provisioning worker journal identity must be distinct"],
]) requireLine(provisioningUnit, expression, message);

for (const [expression, message] of [
  [/^DATABASE_URL=postgresql:\/\//m, "provisioning environment must declare PostgreSQL"],
  [/^DATABASE_SSL=true$/m, "provisioning environment must enable PostgreSQL TLS"],
  [/^SERVER_REGISTRATION_ENCRYPTION_KEY_BASE64=REPLACE_WITH_CANONICAL_BASE64_32_BYTE_KEY$/m, "registration encryption key must remain a placeholder"],
  [/^PROVIDER_WORKER_ADAPTER_MODULE=\/opt\/plague-strike-provisioning\/providers\/provider-adapter\.mjs$/m, "provisioning adapter path must match its deployment root"],
]) requireLine(provisioningEnv, expression, message);
forbidLine(provisioningEnv, /^DATABASE_SSL=false$/m, "provisioning example must not disable PostgreSQL TLS");
forbidLine(provisioningEnv, /^\s*(?:export\s+)?(?:DATABASE_PASSWORD|PROVIDER_API_SECRET)=\s*[^#\s].+$/m,
  "provisioning example must not contain populated credentials");

for (const [expression, message] of [
  [/^ROOT="\/opt\/plague-strike-provisioning"$/m, "provisioning switch must use its own release root"],
  [/^SERVICE="psz-provider-provisioning-worker\.service"$/m, "provisioning switch must target its own service"],
  [/^LOCK="\/run\/lock\/psz-provider-provisioning-worker-deploy\.lock"$/m, "provisioning switch must use a separate deployment lock"],
  [/dist\/provider-provisioning-worker-main\.js/, "provisioning switch must validate its compiled entry point"],
  [/migrations\/062_provider_resource_may_exist_capacity_marker\.sql/, "provisioning release must contain migration 062"],
  [/find "\$RELEASE_DIR" -type l -print -quit/, "provisioning switch must reject symlinks in release trees"],
  [/^flock -n 9/m, "provisioning switch must serialize concurrent releases"],
  [/^\s*mv -Tf /m, "provisioning switch must atomically replace the active symlink"],
  [/attempting rollback/i, "provisioning switch must attempt rollback on activation failure"],
  [/realpath -e/, "provisioning rollback target must be resolved before reuse"],
  [/resolves outside the managed releases directory/, "provisioning switch must reject rollback targets outside its release root"],
  [/Previous release tree contains symlinks/, "provisioning switch must reject symlinks in the rollback release"],
  [/^RELEASE_ID="\$1"$/m, "provisioning switch must validate a release identifier"],
]) requireLine(provisioningReleaseSwitch, expression, message);
forbidLine(provisioningReleaseSwitch, /npm (?:install|ci|update)/, "provisioning switch must not mutate production dependencies");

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
  [/The base unit requires all eleven credential source files to exist\./, "API deployment guide must list all eleven required credentials"],
  [/Legacy-schema baseline rule/, "API migration guide must explain fail-closed legacy schema handling"],
]) requireLine(apiDeploymentDoc, expression, message);

for (const [expression, message] of [
  [/^HOST=127\.0\.0\.1$/m, "API example must bind to loopback by default"],
  [/^PORT=8080$/m, "API example must use the documented local listener port"],
  [/^DATABASE_SSL=true$/m, "API example must explicitly enable PostgreSQL TLS"],
  [/^PUBLIC_ORIGIN=https:\/\/api\.example\.com$/m, "API example must declare an exact HTTPS public origin"],
  [/^ALLOWED_ORIGINS=https:\/\/game\.example\.com,https:\/\/manager\.plague-strike-zombie\.com$/m, "API example must allow the game and Manager browser origins"],
  [/^STEAM_OPENID_MANAGER_ORIGIN=https:\/\/manager\.plague-strike-zombie\.com$/m, "API example must configure the Manager origin for Steam OpenID"],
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

// Keep the provisioning release-switch integration harness wired into the deployment test command.
for (const [expression, message] of [
  [/test:deployment.*test-api-release-switch\.sh.*test-provider-provisioning-worker-release-switch\.sh/s, "deployment test command must execute both API and provisioning release-switch integration suites"],
  [/MOCK_RESTART_MODE.*fail-first/, "provisioning integration suite must exercise rollback after candidate activation failure"],
  [/MOCK_RESTART_MODE.*fail-all/, "provisioning integration suite must exercise terminal activation and rollback failure"],
  [/escapes the managed releases directory/, "provisioning integration suite must reject an external current symlink"],
  [/damaged previous release/, "provisioning integration suite must reject an incomplete rollback target"],
  [/MOCK_FLOCK_FAIL/, "provisioning integration suite must cover deployment lock contention"],
]) requireLine(provisioningReleaseSwitchTest + "\n" + (await readFile(new URL("../package.json", import.meta.url), "utf8")), expression, message);

execFileSync("bash", ["-n"], { input: provisioningReleaseSwitchTest, encoding: "utf8" });

console.log("API, provider-operation and provider-provisioning worker deployment-template checks passed.");
