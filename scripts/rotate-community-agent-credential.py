#!/usr/bin/env python3
"""Safely replace the Community Agent systemd credential and restart its exact unit.

The replacement token is read only from stdin. It is never accepted as an argument,
written to logs, or stored in a backup file.
"""
from __future__ import annotations

import argparse
import os
import re
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

CREDENTIAL_DIR = Path("/etc/plague-strike/credentials")
CREDENTIAL_PATH = CREDENTIAL_DIR / "COMMUNITY_AGENT_TOKEN"
CREDENTIAL_SPEC = f"COMMUNITY_AGENT_TOKEN:{CREDENTIAL_PATH}"
UNIT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9:_.@-]*\.service$")
TOKEN_RE = re.compile(rb"^psza_[A-Za-z0-9_-]{43}$")
COMMAND_TIMEOUT_SECONDS = 75


class HandoffError(Exception):
    pass


def _run_systemctl(*args: str) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            ["systemctl", *args],
            check=False,
            capture_output=True,
            text=True,
            timeout=COMMAND_TIMEOUT_SECONDS,
            env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C"},
        )
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(["systemctl", *args], 124, stdout="", stderr="")
    except OSError:
        return subprocess.CompletedProcess(["systemctl", *args], 127, stdout="", stderr="")


def _read_existing_credential() -> bytes:
    parent_info = CREDENTIAL_DIR.parent.lstat()
    if not stat.S_ISDIR(parent_info.st_mode) or parent_info.st_uid != 0 or parent_info.st_mode & 0o022:
        raise HandoffError("credential parent must be a protected root-owned directory")
    directory_info = CREDENTIAL_DIR.lstat()
    if not stat.S_ISDIR(directory_info.st_mode) or directory_info.st_uid != 0:
        raise HandoffError("credential directory must be a root-owned real directory")
    if directory_info.st_mode & 0o022:
        raise HandoffError("credential directory must not be group/world writable")

    fd = os.open(CREDENTIAL_PATH, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0:
            raise HandoffError("existing credential must be a root-owned regular file")
        if info.st_mode & 0o077:
            raise HandoffError("existing credential must not be accessible by group/other")
        chunks: list[bytes] = []
        total = 0
        while total <= 4096:
            chunk = os.read(fd, min(1024, 4097 - total))
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
        if total > 4096:
            raise HandoffError("existing credential has an invalid size")
        data = b"".join(chunks)
        if not TOKEN_RE.fullmatch(data):
            raise HandoffError("existing credential has an invalid format")
        return data
    finally:
        os.close(fd)


def _validate_unit(unit: str) -> None:
    if not UNIT_RE.fullmatch(unit):
        raise HandoffError("unit must be an exact systemd .service unit name")

    result = _run_systemctl("show", "--property=LoadCredential", "--value", unit)
    if result.returncode != 0:
        raise HandoffError("systemd could not inspect the requested unit")
    configured = set(result.stdout.split())
    if CREDENTIAL_SPEC not in configured:
        raise HandoffError(
            "requested unit does not load COMMUNITY_AGENT_TOKEN from the expected credential path"
        )


def _atomic_replace(data: bytes) -> None:
    if not CREDENTIAL_DIR.is_dir() or CREDENTIAL_DIR.is_symlink():
        raise HandoffError("credential directory changed during handoff")

    fd, temporary_name = tempfile.mkstemp(
        prefix=".COMMUNITY_AGENT_TOKEN.", dir=str(CREDENTIAL_DIR)
    )
    temporary_path = Path(temporary_name)
    try:
        os.fchown(fd, 0, 0)
        os.fchmod(fd, 0o400)
        view = memoryview(data)
        while view:
            written = os.write(fd, view)
            if written <= 0:
                raise OSError("credential write returned no progress")
            view = view[written:]
        os.fsync(fd)
        os.close(fd)
        fd = -1
        os.replace(temporary_path, CREDENTIAL_PATH)
        directory_fd = os.open(CREDENTIAL_DIR, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        if fd >= 0:
            os.close(fd)
        try:
            temporary_path.unlink()
        except FileNotFoundError:
            pass


def _read_new_token() -> bytes:
    if sys.stdin.isatty():
        raise HandoffError("provide the replacement token through a protected stdin pipe")
    token = sys.stdin.buffer.read(4097)
    if token.endswith(b"\n"):
        token = token[:-1]
    if not TOKEN_RE.fullmatch(token):
        raise HandoffError("stdin must contain one valid Community Agent bearer token")
    return token


def rotate(unit: str, token: bytes) -> None:
    if not TOKEN_RE.fullmatch(token):
        raise HandoffError("replacement credential has an invalid format")
    if os.geteuid() != 0:
        raise HandoffError("must run as root")
    previous = _read_existing_credential()
    _validate_unit(unit)

    try:
        _atomic_replace(token)
    except (OSError, HandoffError) as exc:
        try:
            _atomic_replace(previous)
        except (OSError, HandoffError):
            raise HandoffError("credential write failed and previous credential restoration also failed") from exc
        raise HandoffError("credential write failed; previous credential was restored") from exc
    restarted = _run_systemctl("restart", unit)
    active = _run_systemctl("is-active", "--quiet", unit)
    if restarted.returncode == 0 and active.returncode == 0:
        return

    # Restore the previous secret atomically, then attempt to recover the old Agent.
    _atomic_replace(previous)
    rollback = _run_systemctl("restart", unit)
    if rollback.returncode != 0:
        raise HandoffError(
            "new credential restart failed; previous credential was restored, "
            "but the rollback restart also failed"
        )
    raise HandoffError("new credential restart failed; previous credential was restored")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--unit",
        required=True,
        help="exact Agent systemd unit, normally psz-community-agent.service",
    )
    args = parser.parse_args()
    try:
        token = _read_new_token()
        rotate(args.unit, token)
    except HandoffError as exc:
        print(f"credential handoff failed: {exc}", file=sys.stderr)
        return 1
    except OSError:
        print("credential handoff failed: filesystem operation error", file=sys.stderr)
        return 1

    print("credential replaced atomically; requested Agent unit restarted and active")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
