#!/usr/bin/env python3
from __future__ import annotations

import os
import shutil
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).with_name("validate-dedicated-server-unit.py")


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
            "ExecStartPost": "",
            "ExecStartPre": "",
            "ExecReload": "",
            "ExecStop": "",
            "ExecStopPost": "",
            "ExecStartPre": "",
            "ExecStartPost": "",
            "ExecReload": "",
            "ExecStop": "",
            "EnvironmentFiles": f"{{ path={self.env} (ignore_errors=no) }}",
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
            "UMask": "0077",
        }

    def run_validator(self, changes: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
        values = self.properties | (changes or {})
        props_file = self.root / "systemd-show.properties"
        props_file.write_text("".join(f"{key}={value}\n" for key, value in values.items()), encoding="utf-8")
        return subprocess.run(
            ["python3", str(SCRIPT), "--unit", "psz-dedicated-server.service", "--properties-file", str(props_file), "--unit-source-file", str(unit_source)],
            text=True, capture_output=True, check=False,
        )

    def assert_rejected(self, changes: dict[str, str], message: str) -> None:
        result = self.run_validator(changes)
        self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertIn(message, result.stderr)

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
        command = f"{{ path={self.executable} ; argv[]={self.executable} --config {missing} ; flags= }}"
        self.assert_rejected({"ExecStart": command}, "missing configuration file")

    def test_rejects_privileged_command_prefix(self) -> None:
        unit_source = self.root / "unit-source.conf"
        unit_source.write_text("[Service]\\nExecStart=+ " + str(self.executable) + "\\n", encoding="utf-8")
        props_file = self.root / "systemd-show.properties"
        props_file.write_text("".join(f"{key}={value}\\n" for key, value in self.properties.items()), encoding="utf-8")
        result = subprocess.run(["python3", str(SCRIPT), "--properties-file", str(props_file), "--unit-source-file", str(unit_source)], text=True, capture_output=True, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("privileged systemd command prefix", result.stderr)

    def test_rejects_missing_hardening_or_capabilities(self) -> None:
        self.assert_rejected({"NoNewPrivileges": "no"}, "NoNewPrivileges")
        self.assert_rejected({"ProtectSystem": "full"}, "ProtectSystem")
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
