from __future__ import annotations

import importlib.util
from contextlib import nullcontext
import sys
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
    def test_handoff_lock_serializes_and_uses_private_persistent_lock_file(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            lock_path = directory / ".COMMUNITY_AGENT_TOKEN.lock"
            with patch.object(handoff, "CREDENTIAL_DIR", directory), patch.object(
                handoff, "LOCK_PATH", lock_path
            ), patch.object(handoff, "_validate_credential_directory"):
                with handoff._handoff_lock():
                    self.assertTrue(lock_path.exists())
                    self.assertEqual(stat.S_IMODE(lock_path.stat().st_mode), 0o600)
                    child = (
                        "import fcntl, os, sys; "
                        "fd=os.open(sys.argv[1], os.O_RDWR); "
                        "exec('try:\\n fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)\\nexcept BlockingIOError:\\n sys.exit(0)\\nsys.exit(1)')"
                    )
                    blocked = subprocess.run(
                        [sys.executable, "-c", child, str(lock_path)],
                        capture_output=True,
                        check=False,
                    )
                    self.assertEqual(blocked.returncode, 0, blocked.stderr.decode(errors="replace"))
            self.assertTrue(lock_path.exists())

    def test_handoff_lock_rejects_symlink_lock_file(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            victim = directory / "victim"
            victim.write_text("do not touch")
            lock_path = directory / ".COMMUNITY_AGENT_TOKEN.lock"
            lock_path.symlink_to(victim)
            with patch.object(handoff, "CREDENTIAL_DIR", directory), patch.object(
                handoff, "LOCK_PATH", lock_path
            ), patch.object(handoff, "_validate_credential_directory"):
                with self.assertRaises(OSError):
                    with handoff._handoff_lock():
                        pass
            self.assertEqual(victim.read_text(), "do not touch")

    def test_stale_cleanup_removes_only_owned_private_temp_files(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            stale = directory / ".COMMUNITY_AGENT_TOKEN.abcdefgh"
            stale.write_bytes(b"psza_" + b"s" * 43)
            stale.chmod(0o400)
            unrelated = directory / ".COMMUNITY_AGENT_TOKEN.lock"
            unrelated.write_text("lock")
            arbitrary = directory / ".COMMUNITY_AGENT_TOKEN.notes"
            arbitrary.write_text("keep")
            with patch.object(handoff, "CREDENTIAL_DIR", directory):
                removed = handoff._cleanup_stale_temporary_files()
            self.assertEqual(removed, 1)
            self.assertFalse(stale.exists())
            self.assertTrue(unrelated.exists())
            self.assertTrue(arbitrary.exists())

    def test_stale_cleanup_fails_closed_on_permissive_file_and_symlink(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            permissive = directory / ".COMMUNITY_AGENT_TOKEN.abcdefgi"
            permissive.write_text("keep")
            permissive.chmod(0o644)
            symlink = directory / ".COMMUNITY_AGENT_TOKEN.abcdefgh"
            symlink.symlink_to(permissive)
            with patch.object(handoff, "CREDENTIAL_DIR", directory):
                with self.assertRaisesRegex(handoff.HandoffError, "unsafe stale temporary"):
                    handoff._cleanup_stale_temporary_files()
                permissive.unlink()
                with self.assertRaisesRegex(handoff.HandoffError, "unsafe stale temporary"):
                    handoff._cleanup_stale_temporary_files()
            self.assertTrue(symlink.is_symlink())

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

    def test_unit_validation_falls_back_when_systemd_redacts_load_credential(self) -> None:
        redacted = subprocess.CompletedProcess([], 0, stdout="LoadCredential=[unprintable]", stderr="")
        unit_config = subprocess.CompletedProcess(
            [], 0,
            stdout=(
                "# /etc/systemd/system/psz-community-agent.service\n"
                "[Unit]\nDescription=fixture\n"
                "[Service]\n"
                f"LoadCredential={handoff.CREDENTIAL_SPEC}\n"
            ),
            stderr="",
        )
        with patch.object(handoff, "_run_systemctl", side_effect=[redacted, unit_config]):
            handoff._validate_unit("psz-community-agent.service")

    def test_unit_validation_honors_empty_load_credential_reset(self) -> None:
        redacted = subprocess.CompletedProcess([], 0, stdout="LoadCredential=[unprintable]", stderr="")
        unit_config = subprocess.CompletedProcess(
            [], 0,
            stdout=(
                "[Service]\n"
                f"LoadCredential={handoff.CREDENTIAL_SPEC}\n"
                "LoadCredential=\n"
            ),
            stderr="",
        )
        with patch.object(handoff, "_run_systemctl", side_effect=[redacted, unit_config]):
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


    def test_atomic_replace_retries_partial_writes(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            target = directory / "COMMUNITY_AGENT_TOKEN"
            real_write = os.write

            def partial_write(fd: int, data) -> int:
                return real_write(fd, data[:3])

            with patch.object(handoff, "CREDENTIAL_DIR", directory), patch.object(
                handoff, "CREDENTIAL_PATH", target
            ), patch.object(handoff.os, "fchown"), patch.object(
                handoff.os, "write", side_effect=partial_write
            ):
                handoff._atomic_replace(b"psza_" + b"p" * 43)
            self.assertEqual(target.read_bytes(), b"psza_" + b"p" * 43)


    def test_atomic_replace_rejects_zero_progress_write_and_cleans_temp(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            target = directory / "COMMUNITY_AGENT_TOKEN"
            target.write_bytes(b"previous")
            with patch.object(handoff, "CREDENTIAL_DIR", directory), patch.object(
                handoff, "CREDENTIAL_PATH", target
            ), patch.object(handoff.os, "fchown"), patch.object(
                handoff.os, "write", return_value=0
            ):
                with self.assertRaisesRegex(OSError, "no progress"):
                    handoff._atomic_replace(b"psza_" + b"z" * 43)
            self.assertEqual(target.read_bytes(), b"previous")
            self.assertEqual([p.name for p in directory.iterdir()], ["COMMUNITY_AGENT_TOKEN"])

    def test_atomic_replace_interruption_during_write_cleans_temporary_file(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            target = directory / "COMMUNITY_AGENT_TOKEN"
            target.write_bytes(b"old-token-value")
            real_write = os.write
            calls = 0

            def interrupt_after_partial_write(fd: int, data) -> int:
                nonlocal calls
                calls += 1
                if calls == 1:
                    return real_write(fd, data[:4])
                raise KeyboardInterrupt()

            with patch.object(handoff, "CREDENTIAL_DIR", directory), patch.object(
                handoff, "CREDENTIAL_PATH", target
            ), patch.object(handoff.os, "fchown"), patch.object(
                handoff.os, "write", side_effect=interrupt_after_partial_write
            ):
                with self.assertRaises(KeyboardInterrupt):
                    handoff._atomic_replace(b"psza_" + b"q" * 43)
            self.assertEqual(target.read_bytes(), b"old-token-value")
            self.assertEqual([p.name for p in directory.iterdir()], ["COMMUNITY_AGENT_TOKEN"])

    def test_wait_until_active_rejects_a_service_that_exits_during_stabilization(self) -> None:
        active = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        failed = subprocess.CompletedProcess([], 3, stdout="", stderr="inactive")
        with patch.object(handoff, "_run_systemctl", side_effect=[active, failed]), patch.object(
            handoff.time, "monotonic", side_effect=[0.0, 0.1]
        ), patch.object(handoff.time, "sleep") as sleep:
            self.assertFalse(handoff._wait_until_active("psz-community-agent.service"))
        sleep.assert_called_once()

    def test_failed_restart_restores_previous_credential(self) -> None:
        results = [
            subprocess.CompletedProcess([], 1, stdout="", stderr="failed"),
            subprocess.CompletedProcess([], 0, stdout="", stderr=""),
        ]
        writes: list[bytes] = []
        with patch.object(handoff, "_handoff_lock", return_value=nullcontext()), patch.object(handoff, "_cleanup_stale_temporary_files", return_value=0), patch.object(handoff.os, "geteuid", return_value=0), patch.object(handoff, "_read_existing_credential", return_value=b"o" * 32), patch.object(handoff, "_validate_unit"), patch.object(handoff, "_atomic_replace", side_effect=lambda value: writes.append(value)), patch.object(handoff, "_run_systemctl", side_effect=results), patch.object(handoff, "_wait_until_active", return_value=True):
            with self.assertRaisesRegex(handoff.HandoffError, "previous credential was restored"):
                handoff.rotate("psz-community-agent.service", (b"psza_" + b"n" * 43))
        self.assertEqual(writes, [(b"psza_" + b"n" * 43), b"o" * 32])


    def test_failed_rollback_activation_is_reported(self) -> None:
        results = [
            subprocess.CompletedProcess([], 0, stdout="", stderr=""),
            subprocess.CompletedProcess([], 0, stdout="", stderr=""),
        ]
        writes: list[bytes] = []
        with patch.object(handoff, "_handoff_lock", return_value=nullcontext()), patch.object(handoff, "_cleanup_stale_temporary_files", return_value=0), patch.object(handoff.os, "geteuid", return_value=0), patch.object(handoff, "_read_existing_credential", return_value=b"o" * 32), patch.object(handoff, "_validate_unit"), patch.object(handoff, "_atomic_replace", side_effect=lambda value: writes.append(value)), patch.object(handoff, "_run_systemctl", side_effect=results), patch.object(handoff, "_wait_until_active", side_effect=[False, False]):
            with self.assertRaisesRegex(handoff.HandoffError, "rollback restart also failed"):
                handoff.rotate("psz-community-agent.service", (b"psza_" + b"n" * 43))
        self.assertEqual(writes, [(b"psza_" + b"n" * 43), b"o" * 32])


    def test_helper_rejects_malformed_bearer_token_before_touching_host(self) -> None:
        with patch.object(handoff, "_handoff_lock", return_value=nullcontext()), patch.object(handoff, "_cleanup_stale_temporary_files", return_value=0), patch.object(handoff.os, "geteuid", return_value=0), patch.object(
            handoff, "_read_existing_credential"
        ) as read_existing:
            with self.assertRaisesRegex(handoff.HandoffError, "invalid format"):
                handoff.rotate("psz-community-agent.service", b"not-a-token")
        read_existing.assert_not_called()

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


    def test_enrollment_posts_exact_contract_and_disables_redirects(self) -> None:
        import json

        pairing = "pszp_" + "c" * 43
        token = "psza_" + "d" * 43
        response_body = json.dumps({
            "communityServerId": "10000000-0000-4000-8000-000000000001",
            "credentialId": "20000000-0000-4000-8000-000000000002",
            "agentCredential": token,
            "protocolVersion": 1,
        }).encode()
        class FakeResponse:
            status = 201
            headers = {"Cache-Control": "no-store"}
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return None
            def read(self, limit):
                self.limit = limit
                return response_body

        class FakeOpener:
            def open(self, request, timeout):
                captured["request"] = request
                captured["timeout"] = timeout
                return FakeResponse()

        captured = {}
        with patch.object(enrollment.ssl, "create_default_context", return_value=object()), patch.object(
            enrollment.urllib.request, "build_opener",
            side_effect=lambda *handlers: (captured.update(handlers=handlers) or FakeOpener())
        ):
            self.assertEqual(enrollment.redeem("https://api.example.test", pairing), token)

        request = captured["request"]
        self.assertEqual(request.full_url, "https://api.example.test/v1/community-agent/enroll")
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(json.loads(request.data), {"protocolVersion": "1", "pairingCode": pairing})
        self.assertEqual(captured["timeout"], 20)
        self.assertTrue(any(isinstance(handler, enrollment.NoRedirect) for handler in captured["handlers"]))

    def test_enrollment_rejects_bad_pairing_code_before_network(self) -> None:
        with patch.object(enrollment.urllib.request, "build_opener") as build_opener:
            with self.assertRaises(enrollment.EnrollmentError):
                enrollment.redeem("https://api.example.test", "not-a-pairing-code")
            build_opener.assert_not_called()

    def test_handoff_passes_token_only_over_stdin(self) -> None:
        token = "psza_" + "e" * 43
        with patch.object(enrollment.os, "geteuid", return_value=0), patch.object(
            enrollment.subprocess, "run",
            return_value=subprocess.CompletedProcess([], 0, stdout=b"", stderr=b"")
        ) as run:
            enrollment.handoff(token, "psz-community-agent.service")
        args, kwargs = run.call_args
        self.assertNotIn(token, args[0])
        self.assertEqual(kwargs["input"], (token + "\n").encode("ascii"))
        self.assertEqual(args[0][-2:], ["--unit", "psz-community-agent.service"])


    def test_atomic_replace_failure_before_rename_preserves_old_file_and_cleans_temp(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            target = directory / "COMMUNITY_AGENT_TOKEN"
            target.write_bytes(b"old-token-value")
            target.chmod(0o400)
            with patch.object(handoff, "CREDENTIAL_DIR", directory), patch.object(handoff, "CREDENTIAL_PATH", target), patch.object(handoff.os, "fchown"), patch.object(
                handoff.os, "replace", side_effect=OSError("injected rename failure")
            ):
                with self.assertRaises(OSError):
                    handoff._atomic_replace(b"new-token-value")
            self.assertEqual(target.read_bytes(), b"old-token-value")
            self.assertEqual(
                [p.name for p in directory.iterdir()],
                ["COMMUNITY_AGENT_TOKEN"],
            )

    def test_directory_fsync_failure_after_rename_restores_previous_credential(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            target = directory / "COMMUNITY_AGENT_TOKEN"
            target.write_bytes(b"old-token-value")
            target.chmod(0o400)
            real_fsync = os.fsync
            calls = 0

            def fail_first_directory_fsync(fd: int) -> None:
                nonlocal calls
                calls += 1
                if calls == 2:
                    raise OSError("injected directory fsync failure")
                real_fsync(fd)

            with patch.object(handoff, "CREDENTIAL_DIR", directory), patch.object(handoff, "CREDENTIAL_PATH", target), patch.object(
                handoff, "_handoff_lock", return_value=nullcontext()
            ), patch.object(handoff.os, "fchown"), patch.object(handoff.os, "geteuid", return_value=0), patch.object(
                handoff, "_read_existing_credential", return_value=b"old-token-value"
            ), patch.object(handoff, "_validate_unit"), patch.object(
                handoff, "_run_systemctl"
            ) as systemctl, patch.object(handoff.os, "fsync", side_effect=fail_first_directory_fsync):
                with self.assertRaisesRegex(handoff.HandoffError, "previous credential was restored"):
                    handoff.rotate("psz-community-agent.service", b"psza_" + b"n" * 43)
            self.assertEqual(target.read_bytes(), b"old-token-value")
            systemctl.assert_not_called()
            self.assertEqual(
                [p.name for p in directory.iterdir()],
                ["COMMUNITY_AGENT_TOKEN"],
            )

    def test_failed_credential_write_attempts_restore_even_before_restart(self) -> None:
        writes: list[bytes] = []

        def write_then_fail(data: bytes) -> None:
            writes.append(data)
            if len(writes) == 1:
                raise OSError("injected write failure")

        with patch.object(handoff, "_handoff_lock", return_value=nullcontext()), patch.object(handoff, "_cleanup_stale_temporary_files", return_value=0), patch.object(handoff.os, "geteuid", return_value=0), patch.object(
            handoff, "_read_existing_credential", return_value=b"o" * 32
        ), patch.object(handoff, "_validate_unit"), patch.object(
            handoff, "_atomic_replace", side_effect=write_then_fail
        ), patch.object(handoff, "_run_systemctl") as systemctl:
            with self.assertRaisesRegex(handoff.HandoffError, "previous credential was restored"):
                handoff.rotate("psz-community-agent.service", (b"psza_" + b"n" * 43))
        self.assertEqual(writes, [(b"psza_" + b"n" * 43), b"o" * 32])
        systemctl.assert_not_called()

    def test_successful_restart_keeps_replacement(self) -> None:
        result = subprocess.CompletedProcess([], 0, stdout="", stderr="")
        writes: list[bytes] = []
        with patch.object(handoff, "_handoff_lock", return_value=nullcontext()), patch.object(handoff, "_cleanup_stale_temporary_files", return_value=0), patch.object(handoff.os, "geteuid", return_value=0), patch.object(handoff, "_read_existing_credential", return_value=b"o" * 32), patch.object(handoff, "_validate_unit"), patch.object(handoff, "_atomic_replace", side_effect=lambda value: writes.append(value)), patch.object(handoff, "_run_systemctl", return_value=result), patch.object(handoff, "_wait_until_active", return_value=True):
            handoff.rotate("psz-community-agent.service", (b"psza_" + b"n" * 43))
        self.assertEqual(writes, [(b"psza_" + b"n" * 43)])


    def _run_atomic_replace_crash_subprocess(self, crash_on_fsync: int, expected_target: bytes, expect_temp: bool) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            target = directory / "COMMUNITY_AGENT_TOKEN"
            target.write_bytes(b"old-token-value")
            target.chmod(0o400)
            child = r"""
import importlib.util
import os
import sys
from pathlib import Path

module_path, directory, crash_on = sys.argv[1], sys.argv[2], int(sys.argv[3])
spec = importlib.util.spec_from_file_location("crash_handoff", module_path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.CREDENTIAL_DIR = Path(directory)
module.CREDENTIAL_PATH = Path(directory) / "COMMUNITY_AGENT_TOKEN"
os.fchown = lambda fd, uid, gid: None
real_fsync = os.fsync
calls = 0

def crash_at_boundary(fd):
    global calls
    calls += 1
    if calls == crash_on:
        os._exit(77)
    real_fsync(fd)

os.fsync = crash_at_boundary
module._atomic_replace(b"psza_" + b"x" * 43)
"""
            result = subprocess.run(
                [sys.executable, "-c", child, str(MODULE_PATH), str(directory), str(crash_on_fsync)],
                capture_output=True,
                check=False,
            )
            self.assertEqual(result.returncode, 77, result.stderr.decode(errors="replace"))
            self.assertEqual(target.read_bytes(), expected_target)
            temporary_files = [p for p in directory.iterdir() if p.name.startswith(".COMMUNITY_AGENT_TOKEN.")]
            self.assertEqual(bool(temporary_files), expect_temp)
            if temporary_files:
                self.assertEqual(len(temporary_files), 1)
                self.assertEqual(stat.S_IMODE(temporary_files[0].stat().st_mode), 0o400)
                self.assertEqual(temporary_files[0].read_bytes(), b"psza_" + b"x" * 43)

    def test_process_exit_during_file_fsync_preserves_old_target_and_leaves_private_temp(self) -> None:
        self._run_atomic_replace_crash_subprocess(
            crash_on_fsync=1,
            expected_target=b"old-token-value",
            expect_temp=True,
        )

    def test_next_locked_handoff_removes_temp_left_by_abrupt_process_exit(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            target = directory / "COMMUNITY_AGENT_TOKEN"
            target.write_bytes(b"old-token-value")
            target.chmod(0o400)
            child = r"""
import importlib.util, os, sys
from pathlib import Path
module_path, directory = sys.argv[1], sys.argv[2]
spec = importlib.util.spec_from_file_location("crash_handoff", module_path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.CREDENTIAL_DIR = Path(directory)
module.CREDENTIAL_PATH = Path(directory) / "COMMUNITY_AGENT_TOKEN"
os.fchown = lambda fd, uid, gid: None
os.fsync = lambda fd: os._exit(77)
module._atomic_replace(b"psza_" + b"y" * 43)
"""
            crashed = subprocess.run(
                [sys.executable, "-c", child, str(MODULE_PATH), str(directory)],
                capture_output=True,
                check=False,
            )
            self.assertEqual(crashed.returncode, 77)
            leftovers = [p for p in directory.iterdir() if p.name.startswith(".COMMUNITY_AGENT_TOKEN.")]
            self.assertEqual(len(leftovers), 1)
            with patch.object(handoff, "CREDENTIAL_DIR", directory):
                self.assertEqual(handoff._cleanup_stale_temporary_files(), 1)
            self.assertFalse(leftovers[0].exists())
            self.assertEqual(target.read_bytes(), b"old-token-value")

    def test_process_exit_after_rename_before_directory_fsync_leaves_new_target_visible(self) -> None:
        self._run_atomic_replace_crash_subprocess(
            crash_on_fsync=2,
            expected_target=b"psza_" + b"x" * 43,
            expect_temp=False,
        )


if __name__ == "__main__":
    unittest.main()