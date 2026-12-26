#!/usr/bin/env python3
from __future__ import annotations

import os
import sys
import pwd
import grp
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("validate-dedicated-server-unit.py")
sys.path.insert(0, str(SCRIPT.parent))
from importlib.util import module_from_spec, spec_from_file_location

_spec = spec_from_file_location("psz_unit_validator", SCRIPT)
assert _spec and _spec.loader
_validator = module_from_spec(_spec)
_spec.loader.exec_module(_validator)


@unittest.skipUnless(os.geteuid() == 0, "run as root so fixture ownership matches a systemd host")
class DedicatedServerUnitValidatorTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp(prefix="psz-unit-validator-"))
        self.bin = self.root / "usr" / "local" / "bin"
        self.etc = self.root / "etc" / "psz-server"
        self.systemd = self.root / "etc" / "systemd" / "system"
        self.bin.mkdir(parents=True)
        self.etc.mkdir(parents=True)
        self.systemd.mkdir(parents=True)
        self.executable = self.bin / "psz-server"
        shutil.copy2("/usr/bin/true", self.executable)
        self.executable.chmod(0o755)
        self.config = self.etc / "server.json"
        self.config.write_text("{}", encoding="utf-8")
        self.env = self.etc / "server.env"
        self.env.write_text("PORT=27015\n", encoding="utf-8")
        self.unit = self.systemd / "psz-dedicated-server.service"
        self.unit.write_text("[Service]\nUser=psz-server\nGroup=psz-server\n", encoding="utf-8")
        self.props_file = self.root / "systemd-show.properties"
        self.tools = self.root / "tools"
        self.tools.mkdir()
        self.sudo_mock = self.tools / "sudo"
        self.sudo_mock.write_text("#!/bin/sh\nprintf 'User psz-server is not allowed to run sudo on test-host.\\n'\nexit 1\n", encoding="utf-8")
        self.sudo_mock.chmod(0o755)
        self.data_dir = self.root / "var" / "lib" / "psz-server"
        self.data_dir.mkdir(parents=True)
        server = pwd.getpwnam("psz-server")
        server_group = grp.getgrnam("psz-server")
        os.chown(self.data_dir, server.pw_uid, server_group.gr_gid)
        self.data_dir.chmod(0o750)
        self.unit_source = self.root / "unit-source.conf"
        self.unit_source.write_text(
            "[Service]\nExecStart=" + str(self.executable) + " --config " + str(self.config) + "\n",
            encoding="utf-8",
        )
        self.properties = self.make_properties()

    def tearDown(self) -> None:
        shutil.rmtree(self.root)

    def make_properties(self) -> dict[str, str]:
        return {
            "LoadState": "loaded",
            "FragmentPath": str(self.unit),
            "DropInPaths": "",
            "User": "psz-server",
            "Group": "psz-server",
            "ExecCondition": "",
            "ExecStart": f"{{ path={self.executable} ; argv[]={self.executable} --config {self.config} ; ignore_errors=no ; }}",
            "ExecStartPre": "",
            "ExecStartPost": "",
            "ExecReload": "",
            "ExecStop": "",
            "ExecStopPost": "",
            "EnvironmentFiles": f"{{ path={self.env} (ignore_errors=no) }}",
            "WorkingDirectory": str(self.data_dir),
            "ReadWritePaths": str(self.data_dir),
            "RuntimeDirectory": "",
            "StateDirectory": "",
            "CacheDirectory": "",
            "LogsDirectory": "",
            "ConfigurationDirectory": "",
            "SupplementaryGroups": "",
            "DynamicUser": "no",
            "PrivateUsers": "no",
            "RootDirectory": "",
            "RootImage": "",
            "BindPaths": "",
            "BindReadOnlyPaths": "",
            "TemporaryFileSystem": "",
            "MountAPIVFS": "no",
            "NoNewPrivileges": "yes",
            "ProtectSystem": "strict",
            "ProtectHome": "yes",
            "PrivateTmp": "yes",
            "ProtectKernelTunables": "yes",
            "ProtectKernelModules": "yes",
            "ProtectControlGroups": "yes",
            "LockPersonality": "yes",
            "MemoryDenyWriteExecute": "yes",
            "RestrictAddressFamilies": "AF_UNIX AF_INET AF_INET6",
            "CapabilityBoundingSet": "",
            "AmbientCapabilities": "",
            "RestrictSUIDSGID": "yes",
            "PermissionsStartOnly": "no",
            "UMask": "0077",
        }

    def run_validator(self, changes: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
        values = self.properties | (changes or {})
        self.props_file.write_text(
            "".join(f"{key}={value}\n" for key, value in values.items()), encoding="utf-8"
        )
        return subprocess.run(
            [
                "python3", str(SCRIPT), "--unit", "psz-dedicated-server.service",
                "--properties-file", str(self.props_file), "--unit-source-file", str(self.unit_source),
            ],
            text=True, capture_output=True, check=False,
            env={**os.environ, "PATH": f"{self.tools}:{os.environ['PATH']}"},
        )

    def assert_rejected(self, changes: dict[str, str], message: str) -> None:
        result = self.run_validator(changes)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(message, result.stderr)

    def test_systemd_version_contract(self) -> None:
        self.assertEqual(_validator.validate_systemd_version("systemd 249 (249.11-0ubuntu3)\n+PAM"), 249)
        self.assertEqual(_validator.validate_systemd_version("systemd 255 (255.4)\n+PAM"), 255)
        with self.assertRaises(_validator.ValidationError):
            _validator.validate_systemd_version("systemd 248 (248.3)")
        with self.assertRaises(_validator.ValidationError):
            _validator.validate_systemd_version("not systemd")

    def test_systemctl_show_requests_empty_properties(self) -> None:
        command = _validator.systemctl_show_command("psz-dedicated-server.service")
        self.assertEqual(command[0:3], ["systemctl", "show", "--all"])
        self.assertIn("--no-pager", command)
        self.assertEqual(command[-1], "psz-dedicated-server.service")

    def test_accepts_root_controlled_unprivileged_hardened_unit(self) -> None:
        result = self.run_validator()
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_rejects_root_or_agent_service_identity(self) -> None:
        self.assert_rejected({"User": "root"}, "User=psz-server")
        self.assert_rejected({"Group": "psz-agent"}, "User=psz-server")

    def test_rejects_missing_or_masked_unit(self) -> None:
        self.assert_rejected({"LoadState": "masked"}, "not loaded")

    def test_rejects_unowned_or_writable_unit_file(self) -> None:
        self.unit.chmod(0o664)
        self.assert_rejected({}, "group/world-writable")

    def test_rejects_writable_dropin(self) -> None:
        dropin = self.systemd / "psz-dedicated-server.service.d"
        dropin.mkdir()
        file = dropin / "override.conf"
        file.write_text("[Service]\n", encoding="utf-8")
        file.chmod(0o666)
        self.assert_rejected({"DropInPaths": str(file)}, "group/world-writable")

    def test_rejects_writable_executable(self) -> None:
        self.executable.chmod(0o775)
        self.assert_rejected({}, "group/world-writable")
        self.executable.chmod(0o4755)
        self.assert_rejected({}, "setuid/setgid")

    def test_rejects_symlink_executable(self) -> None:
        target = self.bin / "real-server"
        shutil.copy2("/usr/bin/true", target)
        target.chmod(0o755)
        self.executable.unlink()
        self.executable.symlink_to(target)
        self.assert_rejected({}, "symlink")

    def test_rejects_writable_environment_and_config_files(self) -> None:
        self.env.chmod(0o664)
        self.assert_rejected({}, "group/world-writable")
        self.env.chmod(0o600)
        self.config.chmod(0o666)
        self.assert_rejected({}, "group/world-writable")

    def test_rejects_missing_config_reference(self) -> None:
        missing = self.etc / "missing.json"
        command = f"{{ path={self.executable} ; argv[]={self.executable} --config {missing} ; ignore_errors=no ; }}"
        self.assert_rejected({"ExecStart": command}, "missing configuration file")

    def test_rejects_privileged_command_prefix(self) -> None:
        self.unit_source.write_text(
            "[Service]\nExecStart=+ " + str(self.executable) + "\n", encoding="utf-8"
        )
        self.assert_rejected({}, "privileged systemd command prefix")
        self.unit_source.write_text(
            "[Service]\nExecStart=!! " + str(self.executable) + "\n", encoding="utf-8"
        )
        self.assert_rejected({}, "privileged systemd command prefix")

    def test_rejects_extra_groups_and_unsafe_writable_paths(self) -> None:
        self.assert_rejected({"SupplementaryGroups": "psz-agent"}, "SupplementaryGroups")
        self.assert_rejected({"ReadWritePaths": "/"}, "invalid server directory path")
        wrong_owner = self.root / "wrong-owner"
        wrong_owner.mkdir()
        self.assert_rejected({"ReadWritePaths": str(wrong_owner)}, "owned by psz-server")
        self.assert_rejected({"DynamicUser": "yes"}, "DynamicUser")

    def test_rejects_sudo_privileges_and_unverifiable_sudo_state(self) -> None:
        self.sudo_mock.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        self.assert_rejected({}, "has sudo privileges")
        self.sudo_mock.write_text("#!/bin/sh\nprintf 'sudo database error\\n' >&2\nexit 1\n", encoding="utf-8")
        self.assert_rejected({}, "cannot prove that psz-server has no sudo privileges")

    def test_rejects_namespace_remapping(self) -> None:
        self.assert_rejected({"RootDirectory": "/srv/chroot"}, "RootDirectory")
        self.assert_rejected({"StateDirectory": "psz-server"}, "StateDirectory")
        self.assert_rejected({"PrivateUsers": "yes"}, "PrivateUsers")
        self.assert_rejected({"MountAPIVFS": "yes"}, "MountAPIVFS")

    def test_rejects_missing_hardening_or_capabilities(self) -> None:
        self.assert_rejected({"NoNewPrivileges": "no"}, "NoNewPrivileges")
        self.assert_rejected({"ProtectSystem": "full"}, "ProtectSystem")
        self.assert_rejected({"PermissionsStartOnly": "yes"}, "PermissionsStartOnly")
        self.assert_rejected({"CapabilityBoundingSet": "CAP_NET_BIND_SERVICE"}, "CapabilityBoundingSet")
        self.assert_rejected({"AmbientCapabilities": "CAP_NET_BIND_SERVICE"}, "AmbientCapabilities")
        self.assert_rejected({"RestrictAddressFamilies": "AF_UNIX AF_INET AF_NETLINK"}, "too broad")

    def test_rejects_unexpected_unit_name(self) -> None:
        result = subprocess.run(
            ["python3", str(SCRIPT), "--unit", "other.service", "--properties-file", "/dev/null"],
            text=True, capture_output=True, check=False,
        )
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("only the fixed unit", result.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
