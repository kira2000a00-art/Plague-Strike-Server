from __future__ import annotations

import importlib.util
import os
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ENROLL_PATH = Path(__file__).with_name("enroll-community-agent.py")
ENROLL_SPEC = importlib.util.spec_from_file_location("community_agent_enrollment", ENROLL_PATH)
assert ENROLL_SPEC and ENROLL_SPEC.loader
enrollment = importlib.util.module_from_spec(ENROLL_SPEC)
ENROLL_SPEC.loader.exec_module(enrollment)

MODULE_PATH = Path(__file__).with_name("rotate-community-agent-credential.py")
SPEC = importlib.util.spec_from_file_location("credential_handoff", MODULE_PATH)
assert SPEC and SPEC.loader
handoff = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(handoff)


class CredentialHandoffTests(unittest.TestCase):
    def test_unit_name_is_exact_and_credential_source_must_match(self) -> None:
        good = subprocess.CompletedProcess([], 0, stdout=handoff.CREDENTIAL_SPEC, stderr="")
        with patch.object(handoff, "_run_systemctl", return_value=good):
            handoff._validate_unit("psz-community-agent.service")
        with self.assertRaises(handoff.HandoffError):
            handoff._validate_unit("--no-pager.service")
        wrong = subprocess.CompletedProcess([], 0, stdout="OTHER_TOKEN:/tmp/token", stderr="")
        with patch.object(handoff, "_run_systemctl", return_value=wrong):
            with self.assertRaises(handoff.HandoffError):
                handoff._validate_unit("psz-community-agent.service")

    def test_atomic_replace_writes_private_file(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            target = directory / "COMMUNITY_AGENT_TOKEN"
            with patch.object(handoff, "CREDENTIAL_DIR", directory), patch.object(handoff, "CREDENTIAL_PATH", target), patch.object(handoff.os, "fchown"):
                handoff._atomic_replace(b"new-token-value")
            self.assertEqual(target.read_bytes(), b"new-token-value")
            self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o400)
            self.assertFalse(any(p.name.startswith(".COMMUNITY_AGENT_TOKEN.") for p in directory.iterdir()))

    def test_failed_restart_restores_previous_credential(self) -> None:
        results = [
            subprocess.CompletedProcess([], 1, stdout="", stderr="failed"),
            subprocess.CompletedProcess([], 3, stdout="", stderr="inactive"),
            subprocess.CompletedProcess([], 0, stdout="", stderr=""),
        ]
        writes: list[bytes] = []
        with patch.object(handoff.os, "geteuid", return_value=0), patch.object(handoff, "_read_existing_credential", return_value=b"o" * 32), patch.object(handoff, "_validate_unit"), patch.object(handoff, "_atomic_replace", side_effect=lambda value: writes.append(value)), patch.object(handoff, "_run_systemctl", side_effect=results):
            with self.assertRaisesRegex(handoff.HandoffError, "previous credential was restored"):
                handoff.rotate("psz-community-agent.service", b"n" * 32)
        self.assertEqual(writes, [b"n" * 32, b"o" * 32])

    def test_systemctl_timeout_is_reported_as_failure_for_rollback(self) -> None:
        with patch.object(handoff.subprocess, "run", side_effect=subprocess.TimeoutExpired(["systemctl", "restart"], 75)):
            result = handoff._run_systemctl("restart", "psz-community-agent.service")
        self.assertEqual(result.returncode, 124)

    def test_enrollment_origin_requires_https_origin_only(self) -> None:
        self.assertEqual(enrollment.validate_api_origin("https://api.example.test/"), "https://api.example.test")
        for value in ("http://api.example.test", "https://api.example.test/path", "https://user@api.example.test", "https://api.example.test?x=1"):
            with self.subTest(value=value), self.assertRaises(enrollment.EnrollmentError):
                enrollment.validate_api_origin(value)

    def test_enrollment_response_requires_no_store_and_exact_schema(self) -> None:
        body = __import__("json").dumps({
            "communityServerId": "10000000-0000-4000-8000-000000000001",
            "credentialId": "20000000-0000-4000-8000-000000000002",
            "agentCredential": "psza_" + "a" * 43,
            "protocolVersion": 1,
        }).encode()
        headers = {"Cache-Control": "private, no-store"}
        self.assertEqual(enrollment.validate_enrollment_response(201, headers, body), "psza_" + "a" * 43)
        with self.assertRaises(enrollment.EnrollmentError):
            enrollment.validate_enrollment_response(201, {"Cache-Control": "private"}, body)
        with self.assertRaises(enrollment.EnrollmentError):
            enrollment.validate_enrollment_response(200, headers, body)
        invalid_protocol = body.replace(b'"protocolVersion": 1', b'"protocolVersion": true')
        with self.assertRaises(enrollment.EnrollmentError):
            enrollment.validate_enrollment_response(201, headers, invalid_protocol)
        with self.assertRaises(enrollment.EnrollmentError):
            enrollment.validate_enrollment_response(201, headers, body + b" " * 20000)

    def test_successful_restart_keeps_replacement(self) -> None:
        result = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        writes: list[bytes] = []
        with patch.object(handoff.os, "geteuid", return_value=0), patch.object(handoff, "_read_existing_credential", return_value=b"o" * 32), patch.object(handoff, "_validate_unit"), patch.object(handoff, "_atomic_replace", side_effect=lambda value: writes.append(value)), patch.object(handoff, "_run_systemctl", return_value=result):
            handoff.rotate("psz-community-agent.service", b"n" * 32)
        self.assertEqual(writes, [b"n" * 32])


if __name__ == "__main__":
    unittest.main()