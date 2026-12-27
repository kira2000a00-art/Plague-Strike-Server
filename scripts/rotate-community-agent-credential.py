#!/usr/bin/env python3
"""Safely replace the Community Agent systemd credential and restart its exact unit.

The replacement token is read only from stdin. It is never accepted as an argument,
written to logs, or stored in a backup file.
"""
from __future__ import annotations

import argparse
import fcntl
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator

CREDENTIAL_DIR = Path("/etc/plague-strike/credentials")
CREDENTIAL_PATH = CREDENTIAL_DIR / "COMMUNITY_AGENT_TOKEN"
CREDENTIAL_SPEC = f"COMMUNITY_AGENT_TOKEN:{CREDENTIAL_PATH}"
UNIT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9:_.@-]*\.service$")
TOKEN_RE = re.compile(rb"^psza_[A-Za-z0-9_-]{43}$")
TEMP_NAME_RE = re.compile(r"^\.COMMUNITY_AGENT_TOKEN\.[a-z0-9_]{8}$")
LOCK_PATH = CREDENTIAL_DIR / ".COMMUNITY_AGENT_TOKEN.lock"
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


def _validate_credential_directory() -> None:
    parent_info = CREDENTIAL_DIR.parent.lstat()
    if not stat.S_ISDIR(parent_info.st_mode) or parent_info.st_uid != 0 or parent_info.st_mode & 0o022:
        raise HandoffError("credential parent must be a protected root-owned directory")
    directory_info = CREDENTIAL_DIR.lstat()
    if not stat.S_ISDIR(directory_info.st_mode) or directory_info.st_uid != 0:
        raise HandoffError("credential directory must be a root-owned real directory")
    if directory_info.st_mode & 0o022:
        raise HandoffError("credential directory must not be group/world writable")

@contextmanager
def _handoff_lock() -> Iterator[None]:
    _validate_credential_directory()
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
    fd = os.open(LOCK_PATH, flags, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid():
            raise HandoffError("handoff lock must be owned by the effective user")
        if info.st_mode & 0o077:
            raise HandoffError("handoff lock permissions must be 0600 or stricter")
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def _cleanup_stale_temporary_files() -> int:
    """Remove only validated temp files left by a prior, now-unlocked helper."""
    directory_fd = os.open(
        CREDENTIAL_DIR,
        os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0),
    )
    removed = 0
    try:
        for name in os.listdir(directory_fd):
            if not TEMP_NAME_RE.fullmatch(name):
                continue
            try:
                info = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if (
                not stat.S_ISREG(info.st_mode)
                or info.st_uid != os.geteuid()
                or info.st_mode & 0o077
                or info.st_size > 4096
            ):
                raise HandoffError("unsafe stale temporary credential path detected; manual inspection required")
            try:
                file_fd = os.open(
                    name,
                    os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0),
                    dir_fd=directory_fd,
                )
            except OSError as exc:
                raise HandoffError("stale temporary credential changed during validation") from exc
            try:
                opened = os.fstat(file_fd)
                if (
                    not stat.S_ISREG(opened.st_mode)
                    or opened.st_dev != info.st_dev
                    or opened.st_ino != info.st_ino
                    or opened.st_uid != os.geteuid()
                    or opened.st_mode & 0o077
                    or opened.st_size > 4096
                ):
                    raise HandoffError("stale temporary credential changed during validation")
            finally:
                os.close(file_fd)
            os.unlink(name, dir_fd=directory_fd)
            removed += 1
        return removed
    finally:
        os.close(directory_fd)


def _read_existing_credential() -> bytes:
    _validate_credential_directory()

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


def _wait_until_active(unit: str, stability_seconds: float = 2.0) -> bool:
    deadline = time.monotonic() + stability_seconds
    while True:
        active = _run_systemctl("is-active", "--quiet", unit)
        if active.returncode != 0:
            return False
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return True
        time.sleep(min(0.1, remaining))


def _validate_unit(unit: str) -> None:
    if not UNIT_RE.fullmatch(unit):
        raise HandoffError("unit must be an exact systemd .service unit name")

    result = _run_systemctl("show", "--property=LoadCredential", "--value", unit)
    if result.returncode != 0:
        raise HandoffError("systemd could not inspect the requested unit")
    configured = set(result.stdout.split())
    if "[unprintable]" in result.stdout:
        # Newer systemd versions redact LoadCredential in "show" output.
        # Inspect the merged unit text instead; never treat a redacted value
        # as proof that the expected credential source is configured.
        cat_result = _run_systemctl("cat", "--no-pager", unit)
        if cat_result.returncode != 0:
            raise HandoffError("systemd could not inspect the requested unit configuration")
        configured = set()
        in_service = False
        for raw_line in cat_result.stdout.splitlines():
            line = raw_line.strip()
            if not line or line.startswith(("#", ";")):
                continue
            if line.startswith("[") and line.endswith("]"):
                in_service = line == "[Service]"
                continue
            if not in_service or "=" not in line:
                continue
            key, value = line.split("=", 1)
            if key.strip() != "LoadCredential":
                continue
            entries = value.strip().split()
            if not entries:
                configured.clear()
            else:
                configured.update(entries)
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
    with _handoff_lock():
        _cleanup_stale_temporary_files()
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
        active = restarted.returncode == 0 and _wait_until_active(unit)
        if active:
            return

        # Restore the previous secret atomically, then attempt to recover the old Agent.
        _atomic_replace(previous)
        rollback = _run_systemctl("restart", unit)
        rollback_active = rollback.returncode == 0 and _wait_until_active(unit)
        if not rollback_active:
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
