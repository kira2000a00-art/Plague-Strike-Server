#!/usr/bin/env python3
"""Fail-closed validation of the effective Dedicated Server systemd unit.

This validates the host unit before the Community Agent receives sudo permission
to start/stop/restart it. It never changes the unit or any referenced file.
"""
from __future__ import annotations

import argparse
import os
import pwd
import grp
import re
import shlex
import shutil
import stat
import subprocess
import sys
from pathlib import Path

UNIT = "psz-dedicated-server.service"
MIN_SYSTEMD_VERSION = 242  # RestrictSUIDSGID= was added in systemd 242.
PROPERTIES = (
    "LoadState", "FragmentPath", "DropInPaths", "User", "Group",
    "ExecCondition", "ExecStart", "ExecStartPre", "ExecStartPost", "ExecReload", "ExecStop", "ExecStopPost",
    "EnvironmentFiles", "WorkingDirectory", "ReadWritePaths", "RuntimeDirectory", "StateDirectory", "CacheDirectory", "LogsDirectory", "ConfigurationDirectory", "SupplementaryGroups", "DynamicUser", "PrivateUsers", "RootDirectory", "RootImage", "BindPaths", "BindReadOnlyPaths", "TemporaryFileSystem", "MountAPIVFS", "NoNewPrivileges", "ProtectSystem", "ProtectHome",
    "PrivateTmp", "ProtectKernelTunables", "ProtectKernelModules",
    "ProtectControlGroups", "LockPersonality", "MemoryDenyWriteExecute",
    "RestrictAddressFamilies", "CapabilityBoundingSet", "AmbientCapabilities",
    "RestrictSUIDSGID", "PermissionsStartOnly", "UMask",
)
COMMAND_PROPERTIES = ("ExecCondition", "ExecStart", "ExecStartPre", "ExecStartPost", "ExecReload", "ExecStop", "ExecStopPost")
CONFIG_SUFFIXES = (".ini", ".cfg", ".conf", ".json", ".yaml", ".yml", ".toml", ".env")


class ValidationError(Exception):
    pass


def fail(message: str) -> None:
    raise ValidationError(message)


def parse_properties(raw: str) -> dict[str, str]:
    result: dict[str, str] = {}
    for line in raw.splitlines():
        if "=" not in line:
            fail(f"malformed systemctl property output: {line!r}")
        key, value = line.split("=", 1)
        if key in result:
            fail(f"duplicate systemctl property: {key}")
        result[key] = value
    missing = sorted(set(PROPERTIES) - result.keys())
    if missing:
        fail("systemctl omitted required properties: " + ", ".join(missing))
    return result


def secure_root_path(raw_path: str, *, executable: bool = False) -> Path:
    if not raw_path.startswith("/") or "\x00" in raw_path:
        fail(f"expected an absolute path, got {raw_path!r}")
    path = Path(raw_path)
    parts = [Path("/")]
    current = Path("/")
    for part in path.parts[1:]:
        current = current / part
        parts.append(current)
    for component in parts[1:]:
        try:
            info = os.lstat(component)
        except FileNotFoundError:
            fail(f"referenced path does not exist: {component}")
        if stat.S_ISLNK(info.st_mode):
            fail(f"symlink in privileged path: {component}")
        if info.st_uid != 0:
            fail(f"privileged path component is not root-owned: {component}")
        writable = info.st_mode & (stat.S_IWGRP | stat.S_IWOTH)
        sticky_root_directory = stat.S_ISDIR(info.st_mode) and bool(info.st_mode & stat.S_ISVTX) and info.st_uid == 0
        if writable and not sticky_root_directory:
            fail(f"privileged path component is group/world-writable: {component}")
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        fail(f"referenced file does not exist: {path}")
    if not stat.S_ISREG(info.st_mode):
        fail(f"expected a regular file: {path}")
    if stat.S_ISREG(info.st_mode) and info.st_mode & (stat.S_ISUID | stat.S_ISGID):
        fail(f"setuid/setgid file is not permitted in the privileged path graph: {path}")
    if executable and not (info.st_mode & (stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)):
        fail(f"service command is not executable: {path}")
    return path


def command_blocks(value: str, property_name: str) -> list[tuple[str, str]]:
    if not value:
        return []
    blocks = re.findall(r"\{\s*path=(.*?)\s*;\s*argv\[\]=(.*?)\s*;(.*?)\}", value)
    if not blocks:
        fail(f"cannot safely parse effective {property_name}: {value!r}")
    parsed: list[tuple[str, str]] = []
    for command_path, argv, metadata in blocks:
        command_path = command_path.strip()
        argv = argv.strip()
        if not command_path.startswith("/"):
            fail(f"{property_name} contains a non-absolute command path: {command_path!r}")
        flags_match = re.search(r"\bflags=([^;}]*)", metadata)
        if flags_match and "privileged" in flags_match.group(1).split():
            fail(f"{property_name} uses a privileged systemd command prefix")
        parsed.append((command_path, argv))
    return parsed


def validate_command_arguments(argv: str, property_name: str) -> None:
    try:
        tokens = shlex.split(argv)
    except ValueError as exc:
        fail(f"cannot parse {property_name} arguments: {exc}")
    for token in tokens:
        candidate = token
        if "=" in token and token.split("=", 1)[0].startswith("-"):
            candidate = token.split("=", 1)[1]
        if not candidate.startswith("/"):
            continue
        path = Path(candidate)
        if path.exists() or path.is_symlink():
            info = os.lstat(path)
            if stat.S_ISLNK(info.st_mode):
                secure_root_path(candidate)
            if stat.S_ISREG(info.st_mode):
                secure_root_path(candidate)
        elif candidate.lower().endswith(CONFIG_SUFFIXES) or token.startswith(("--config=", "--config-file=", "--environment-file=")):
            fail(f"{property_name} references a missing configuration file: {candidate}")


def validate_server_account() -> tuple[int, int]:
    try:
        account = pwd.getpwnam("psz-server")
        group = grp.getgrnam("psz-server")
    except KeyError:
        fail("dedicated service account/group psz-server does not exist")
    if account.pw_uid == 0 or account.pw_gid == 0:
        fail("psz-server must not resolve to UID 0 or GID 0")
    if account.pw_gid != group.gr_gid:
        fail("psz-server primary group does not match the psz-server group")
    if account.pw_shell not in ("/usr/sbin/nologin", "/sbin/nologin"):
        fail("psz-server must use a non-login shell")
    try:
        agent = pwd.getpwnam("psz-agent")
    except KeyError:
        agent = None
    try:
        agent_group = grp.getgrnam("psz-agent")
    except KeyError:
        agent_group = None
    if agent is not None and agent.pw_uid == account.pw_uid:
        fail("psz-server and psz-agent must have distinct UIDs")
    if agent_group is not None and agent_group.gr_gid == group.gr_gid:
        fail("psz-server and psz-agent must have distinct primary groups")
    try:
        groups = set(os.getgrouplist("psz-server", account.pw_gid))
    except OSError as exc:
        fail(f"cannot inspect psz-server supplementary groups: {exc}")
    if groups != {account.pw_gid}:
        fail("psz-server must not have supplementary group memberships")
    if group.gr_mem:
        fail("psz-server group must not contain supplementary users")
    return account.pw_uid, account.pw_gid


def secure_server_directory(raw_path: str, server_uid: int, server_gid: int, *, writable: bool) -> None:
    if not raw_path.startswith("/") or raw_path == "/":
        fail(f"invalid server directory path: {raw_path!r}")
    path = Path(raw_path)
    current = Path("/")
    for part in path.parts[1:-1]:
        current = current / part
        try:
            info = os.lstat(current)
        except FileNotFoundError:
            fail(f"server directory parent does not exist: {current}")
        if stat.S_ISLNK(info.st_mode):
            fail(f"symlink in server directory path: {current}")
        sticky_root_directory = stat.S_ISDIR(info.st_mode) and bool(info.st_mode & stat.S_ISVTX) and info.st_uid == 0
        if info.st_uid != 0 or (info.st_mode & (stat.S_IWGRP | stat.S_IWOTH) and not sticky_root_directory):
            fail(f"server directory parent must be root-owned and not group/world-writable: {current}")
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        fail(f"server directory does not exist: {path}")
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISDIR(info.st_mode):
        fail(f"server path must be a real directory: {path}")
    if writable:
        if info.st_uid != server_uid or info.st_gid != server_gid:
            fail(f"ReadWritePaths entry must be owned by psz-server: {path}")
        if info.st_mode & stat.S_IWOTH:
            fail(f"ReadWritePaths entry must not be world-writable: {path}")
    elif info.st_uid not in (0, server_uid) or info.st_gid not in (0, server_gid):
        fail(f"WorkingDirectory must be owned by root or psz-server: {path}")
    if info.st_mode & stat.S_IWOTH:
        fail(f"server directory must not be world-writable: {path}")


def validate(raw: str, unit: str, unit_source: str = "") -> None:
    if unit != UNIT:
        fail(f"only the fixed unit {UNIT} is permitted")
    p = parse_properties(raw)
    if p["LoadState"] != "loaded":
        fail(f"unit is not loaded (LoadState={p['LoadState']!r})")
    if p["User"] != "psz-server" or p["Group"] != "psz-server":
        fail("Dedicated Server must run as User=psz-server and Group=psz-server")
    if p["DynamicUser"].lower() != "no":
        fail("DynamicUser must be disabled; use the pre-provisioned psz-server account")
    if p["PrivateUsers"].lower() != "no":
        fail("PrivateUsers must be disabled so host ownership checks remain meaningful")
    for key in ("RootDirectory", "RootImage", "BindPaths", "BindReadOnlyPaths", "TemporaryFileSystem"):
        if p[key].strip():
            fail(f"{key} is not permitted until its namespace/path effects are separately reviewed")
    for key in ("RuntimeDirectory", "StateDirectory", "CacheDirectory", "LogsDirectory", "ConfigurationDirectory"):
        if p[key].strip():
            fail(f"{key} is not permitted until its writable path is explicitly reviewed and declared in ReadWritePaths")
    if p["MountAPIVFS"].lower() != "no":
        fail("MountAPIVFS must be disabled until its namespace effects are separately reviewed")
    if p["SupplementaryGroups"].strip():
        fail("SupplementaryGroups must be empty")
    server_uid, server_gid = validate_server_account()
    sudo_path = shutil.which("sudo")
    if not sudo_path:
        fail("sudo is required to verify that psz-server has no sudo privileges")
    sudo_check = subprocess.run(
        [sudo_path, "-n", "-l", "-U", "psz-server"],
        check=False, text=True, capture_output=True,
    )
    if sudo_check.returncode == 0:
        fail("psz-server has sudo privileges; remove all sudoers grants for this account")
    sudo_message = (sudo_check.stdout + "\n" + sudo_check.stderr).lower()
    if "not allowed to run sudo" not in sudo_message:
        fail("cannot prove that psz-server has no sudo privileges: " + (sudo_message.strip() or "sudo returned an unexpected status"))

    if p["WorkingDirectory"]:
        secure_server_directory(p["WorkingDirectory"], server_uid, server_gid, writable=False)
    for writable_path in p["ReadWritePaths"].split():
        secure_server_directory(writable_path, server_uid, server_gid, writable=True)

    secure_root_path(p["FragmentPath"])
    for dropin in p["DropInPaths"].split():
        secure_root_path(dropin)

    if not p["ExecStart"]:
        fail("effective ExecStart is empty")
    for line in unit_source.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith(("#", ";")) or "=" not in stripped:
            continue
        directive, command = stripped.split("=", 1)
        if directive not in COMMAND_PROPERTIES or not command.strip():
            continue
        prefix_match = re.match(r"^[-@:+!]+", command.lstrip())
        if prefix_match and any(flag in prefix_match.group(0) for flag in ("+", "!")):
            fail(f"{directive} uses a privileged systemd command prefix")
    for name in COMMAND_PROPERTIES:
        for command_path, argv in command_blocks(p[name], name):
            secure_root_path(command_path, executable=True)
            validate_command_arguments(argv, name)

    environment_files = p["EnvironmentFiles"]
    for match in re.finditer(r"\{\s*path=(\S+)(?:\s+\([^)]*\))?\s*\}", environment_files):
        secure_root_path(match.group(1).strip())
    if environment_files and not re.search(r"\{\s*path=", environment_files):
        fail("cannot safely parse effective EnvironmentFiles")

    required = {
        "NoNewPrivileges": "yes",
        "ProtectSystem": "strict",
        "ProtectHome": "yes",
        "PrivateTmp": "yes",
        "ProtectKernelTunables": "yes",
        "ProtectKernelModules": "yes",
        "ProtectControlGroups": "yes",
        "LockPersonality": "yes",
        "MemoryDenyWriteExecute": "yes",
        "RestrictSUIDSGID": "yes",
        "PermissionsStartOnly": "no",
        "UMask": "0077",
    }
    for key, expected in required.items():
        if p[key].lower() != expected.lower():
            fail(f"{key} must be {expected!r}, got {p[key]!r}")
    allowed_families = {"AF_UNIX", "AF_INET", "AF_INET6"}
    families = set(p["RestrictAddressFamilies"].split())
    if not families or not families.issubset(allowed_families):
        fail(f"RestrictAddressFamilies is absent or too broad: {p['RestrictAddressFamilies']!r}")
    if p["CapabilityBoundingSet"].strip():
        fail("CapabilityBoundingSet must be empty; drop all Linux capabilities")
    if p["AmbientCapabilities"].strip():
        fail("AmbientCapabilities must be empty; do not grant ambient capabilities")


def validate_systemd_version(output: str) -> int:
    first_line = output.splitlines()[0] if output.splitlines() else ""
    match = re.match(r"^systemd\s+(\d+)(?:\s|$)", first_line)
    if not match:
        fail(f"cannot parse systemd version output: {first_line!r}")
    version = int(match.group(1))
    if version < MIN_SYSTEMD_VERSION:
        fail(f"systemd {MIN_SYSTEMD_VERSION}+ is required; found {version}")
    return version


def systemctl_show_command(unit: str) -> list[str]:
    return [
        "systemctl", "show", "--all", "--no-pager",
        *[f"--property={name}" for name in PROPERTIES],
        unit,
    ]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--unit", default=UNIT)
    parser.add_argument("--properties-file", help=argparse.SUPPRESS)
    parser.add_argument("--unit-source-file", help=argparse.SUPPRESS)
    args = parser.parse_args()
    try:
        if args.properties_file:
            raw = Path(args.properties_file).read_text(encoding="utf-8")
            unit_source = Path(args.unit_source_file).read_text(encoding="utf-8") if args.unit_source_file else ""
        else:
            version_result = subprocess.run(
                ["systemctl", "--version"], check=False, text=True, capture_output=True,
            )
            if version_result.returncode != 0:
                fail(f"systemctl --version failed: {version_result.stderr.strip() or version_result.returncode}")
            validate_systemd_version(version_result.stdout)
            command = systemctl_show_command(args.unit)
            completed = subprocess.run(command, check=False, text=True, capture_output=True)
            if completed.returncode != 0:
                fail(f"systemctl show failed: {completed.stderr.strip() or completed.returncode}")
            raw = completed.stdout
            cat = subprocess.run(["systemctl", "cat", args.unit], check=False, text=True, capture_output=True)
            if cat.returncode != 0:
                fail(f"systemctl cat failed: {cat.stderr.strip() or cat.returncode}")
            unit_source = cat.stdout
        validate(raw, args.unit, unit_source)
    except (OSError, ValidationError) as exc:
        print(f"ERROR: Dedicated Server unit security validation failed: {exc}", file=sys.stderr)
        return 1
    print(f"Dedicated Server unit {args.unit} passed the security preflight.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
