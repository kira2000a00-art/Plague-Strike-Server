#!/usr/bin/env python3
"""Redeem an owner-issued Community Agent rotation code and hand off its token."""
from __future__ import annotations

import argparse
import getpass
import json
import os
import re
import ssl
import subprocess
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ENROLL_PATH = "/v1/community-agent/enroll"
PAIRING_CODE_RE = re.compile(r"^pszp_[A-Za-z0-9_-]{43}$")
TOKEN_RE = re.compile(r"^psza_[A-Za-z0-9_-]{43}$")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.I)
MAX_RESPONSE_BYTES = 16 * 1024


class EnrollmentError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def validate_api_origin(value: str) -> str:
    try:
        parsed = urllib.parse.urlsplit(value)
        _ = parsed.port
    except ValueError as exc:
        raise EnrollmentError("API origin is invalid") from exc
    if (parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password or
            parsed.path not in ("", "/") or parsed.query or parsed.fragment):
        raise EnrollmentError("API origin must be an HTTPS origin without path, credentials, query, or fragment")
    return f"https://{parsed.netloc}"


def validate_enrollment_response(status: int, headers, body: bytes) -> str:
    if status != 201:
        raise EnrollmentError("enrollment was rejected; obtain a fresh owner-issued pairing code")
    cache_control = headers.get("Cache-Control", "")
    if "no-store" not in {part.strip().lower() for part in cache_control.split(",")} :
        raise EnrollmentError("server response did not include the required no-store cache policy")
    if len(body) > MAX_RESPONSE_BYTES:
        raise EnrollmentError("enrollment response exceeded the allowed size")
    try:
        value = json.loads(body)
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise EnrollmentError("server returned an invalid enrollment response") from exc
    expected = {"communityServerId", "credentialId", "agentCredential", "protocolVersion"}
    if not isinstance(value, dict) or set(value) != expected:
        raise EnrollmentError("server returned an unexpected enrollment response shape")
    if (type(value["protocolVersion"]) is not int or value["protocolVersion"] != 1 or
            not isinstance(value["communityServerId"], str) or not UUID_RE.fullmatch(value["communityServerId"]) or
            not isinstance(value["credentialId"], str) or not UUID_RE.fullmatch(value["credentialId"]) or
            not isinstance(value["agentCredential"], str) or not TOKEN_RE.fullmatch(value["agentCredential"])):
        raise EnrollmentError("server returned invalid enrollment fields")
    return value["agentCredential"]


def redeem(api_origin: str, pairing_code: str) -> str:
    if not PAIRING_CODE_RE.fullmatch(pairing_code):
        raise EnrollmentError("pairing code format is invalid")
    url = validate_api_origin(api_origin) + ENROLL_PATH
    payload = json.dumps({"protocolVersion": "1", "pairingCode": pairing_code}, separators=(",", ":")).encode("utf-8")
    request = urllib.request.Request(
        url, data=payload, method="POST",
        headers={"Accept": "application/json", "Content-Type": "application/json", "User-Agent": "psz-community-agent-enroller/1"},
    )
    context = ssl.create_default_context()
    opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=context), NoRedirect())
    try:
        with opener.open(request, timeout=20) as response:
            status = response.status
            headers = response.headers
            body = response.read(MAX_RESPONSE_BYTES + 1)
    except urllib.error.HTTPError as exc:
        # Do not read or print response bodies; they are not needed for recovery.
        raise EnrollmentError("enrollment request failed with HTTP status " + str(exc.code)) from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise EnrollmentError("enrollment request failed; check network and API origin") from None
    return validate_enrollment_response(status, headers, body)


def handoff(token: str, unit: str) -> None:
    helper = Path(__file__).with_name("rotate-community-agent-credential.py")
    if not helper.is_file():
        raise EnrollmentError("credential replacement helper is missing from this package")
    if os.geteuid() != 0:
        raise EnrollmentError("run this enrollment client as root so the credential handoff can execute without a second privilege prompt")
    try:
        result = subprocess.run(
            [sys.executable, str(helper), "--unit", unit],
            input=(token + "\n").encode("ascii"),
            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            timeout=100, check=False,
            env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C"},
        )
    except (OSError, subprocess.TimeoutExpired):
        raise EnrollmentError("credential handoff process could not be completed") from None
    if result.returncode != 0:
        raise EnrollmentError("server accepted the rotation, but local credential handoff failed; issue a new owner pairing code before retrying")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--api-origin", default=os.environ.get("PSZ_COMMUNITY_AGENT_API_ORIGIN"),
                        help="HTTPS API origin; defaults to PSZ_COMMUNITY_AGENT_API_ORIGIN")
    parser.add_argument("--unit", default="psz-community-agent.service",
                        help="exact Agent systemd unit name")
    args = parser.parse_args()
    try:
        if os.geteuid() != 0:
            raise EnrollmentError("run with root privileges; the pairing code will be entered without terminal echo")
        if not args.api_origin:
            raise EnrollmentError("provide --api-origin or PSZ_COMMUNITY_AGENT_API_ORIGIN")
        origin = validate_api_origin(args.api_origin)
        pairing_code = getpass.getpass("Owner-issued one-time pairing code: ").strip()
        if not PAIRING_CODE_RE.fullmatch(pairing_code):
            raise EnrollmentError("pairing code format is invalid")
        token = redeem(origin, pairing_code)
        # Never print, persist, or pass the bearer token in argv.
        handoff(token, args.unit)
    except EnrollmentError as exc:
        print("Community Agent enrollment failed: " + str(exc), file=sys.stderr)
        return 1
    except (EOFError, KeyboardInterrupt):
        print("Community Agent enrollment cancelled", file=sys.stderr)
        return 130
    print("Community Agent credential rotated; local unit restart completed. Verify backend heartbeat before considering the operation complete.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())