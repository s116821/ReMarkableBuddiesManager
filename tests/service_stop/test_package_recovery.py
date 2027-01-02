"""Synthetic stale and changed recovery evidence controls."""

from dataclasses import replace
import json
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "host"))
import resident_package_recovery as recovery
from resident_package_uninstall import released_files
from resident_package_replacement import ApprovedReplacement, observe_replaced


def installed_profile(firmware):
    layout = recovery.RESIDENT_PROFILES[firmware]
    return {
        "version": 6, "source_mode": "resident-installed-output-v1",
        "firmware": firmware, "kernel": layout["kernel"], "companion": layout["companion"],
        **{key: list(bytes.fromhex(layout[key])) for key in
           ("native_profile_sha256", "adapter_sha256", "stock_executable_sha256")},
    }


class PackageRecoveryTest(unittest.TestCase):
    def setUp(self):
        lease, profile = b"retained lease", b"{}"
        self.expected = recovery.Activation(
            "12345678-1234-1234-1234-123456789abc",
            "22345678-1234-1234-1234-123456789abc",
            recovery.sha256(lease), recovery.sha256(profile), "1" * 32, 10,
            recovery.RESIDENT_PROFILES["3.28.0.172"]["stock_executable_sha256"],
        )
        self.sample = recovery.PackageRecovery(None, float("inf"))
        self.sample.boot = Mock(return_value=self.expected.boot_id)
        self.sample.runtime = Mock()
        self.sample.protected = Mock(side_effect=lambda path, **_: profile if path == recovery.PROFILE else lease)
        self.sample.package_files = Mock(return_value=self.expected.layout)
        self.sample.read = Mock(return_value=b"")
        inactive = {"ActiveState": "inactive", "SubState": "dead", "MainPID": "0", "Result": "success"}
        self.states = {
            recovery.BUDDY: {**inactive, "InvocationID": self.expected.buddy_invocation},
            recovery.HELPER: {**inactive, "InvocationID": "2" * 32, "ExecMainCode": "1",
                              "ExecMainStatus": "0", "ExecMainStartTimestampMonotonic": "20",
                              "ExecMainExitTimestampMonotonic": "30"},
            recovery.STOCK: {"InvocationID": "3" * 32},
            recovery.SYNC: {"InvocationID": "4" * 32},
        }
        self.sample.service = Mock(side_effect=self.states.__getitem__)
        self.sample.vendor_process = Mock(side_effect=lambda state, *_: state["InvocationID"])

    def test_exact_recovered_lease_binds_vendor_invocations(self):
        result = self.sample.observe_recovery(self.expected)
        self.assertEqual(result["lease_sha256"], self.expected.lease_sha256)
        self.assertEqual(result["reader_invocation"], "3" * 32)
        self.assertEqual(result["sync_invocation"], "4" * 32)
        self.sample.package_files.assert_called_once_with({})

    def test_refuses_wrong_lease_digest(self):
        with self.assertRaises(ValueError):
            self.sample.observe_recovery(replace(self.expected, lease_sha256="0" * 64))

    def test_refuses_old_helper_success(self):
        self.states[recovery.HELPER]["ExecMainStartTimestampMonotonic"] = "9"
        with self.assertRaises(ValueError):
            self.sample.observe_recovery(self.expected)

    def test_disabled_recovery_uses_retained_invocations_after_reload(self):
        receipt = self.sample.observe_recovery(self.expected)
        self.states[recovery.BUDDY]["InvocationID"] = ""
        self.states[recovery.HELPER]["InvocationID"] = ""
        self.sample.observe_disabled_recovery(self.expected, receipt)
        self.states[recovery.STOCK]["InvocationID"] = "f" * 32
        with self.assertRaises(ValueError):
            self.sample.observe_disabled_recovery(self.expected, receipt)

    def test_package_file_rejects_digest_drift(self):
        sampler = recovery.PackageRecovery(None, float("inf"))
        stat = b"1:2:0:0:755:1:64:10:10\n"
        sampler.read = Mock(return_value=stat + f"{'a' * 64}  {recovery.APP}\n".encode() + stat)
        profile = dict(installed_profile("3.28.0.172"), app_sha256=[0] * 32)
        with self.assertRaises(ValueError):
            sampler.package_files(profile)
        sampler.read.assert_called_once()

    def test_qt_package_uses_one_layout_across_ownership_and_recovery(self):
        qt = installed_profile("3.29.2.1")
        old = installed_profile("3.28.0.172")
        layout = self.sample.bind_layout(qt)
        expected = replace(self.expected, stock_sha256=layout["stock_executable_sha256"])
        self.assertEqual(expected.layout, layout)
        plugin = f"{recovery.LIB}/qt-plugins/generic/libbuddyeditor.so"
        self.assertIn(plugin, recovery.owner_paths(layout))
        self.assertIn(plugin, released_files(layout))
        self.assertNotIn(f"{recovery.LIB}/libremarkable-resident.so", released_files(layout))
        self.assertNotIn(f"{recovery.LIB}/Dobby-LICENSE", released_files(layout))
        self.assertIn(f"{recovery.LIB}/Dobby-LICENSE", released_files(self.expected.layout))
        with self.assertRaises(ValueError):
            self.sample.bind_layout(old)
        for key in ("kernel", "companion", "adapter_sha256", "native_profile_sha256", "stock_executable_sha256"):
            with self.subTest(key=key), self.assertRaises(ValueError):
                recovery.resident_layout({**qt, key: old[key]})

        # Exercise the final replacement check with only host reads substituted.
        qt.update(app_sha256=[1] * 32, buddy_unit_sha256=[2] * 32, helper_unit_sha256=[3] * 32)
        profile = json.dumps(qt).encode()
        candidate = ApprovedReplacement("f" * 32, "1.2.4-r0", "a" * 64, "b" * 64)
        owner = f"remarkable-buddies-{candidate.version}"
        plan = {"ownership": {"database_sha256": "0" * 64}, "other_world_sha256": recovery.sha256(b"")}
        stock = {"reader_invocation": "3" * 32, "sync_invocation": "4" * 32}
        files = {path: (bytes(qt[key]).hex(), mode) for path, key, mode, _ in recovery.package_inventory(layout)}
        files[recovery.VELLUM_DB] = ("d" * 64, "644")
        files[recovery.VELLUM_APK] = (recovery.VELLUM_APK_SHA256, "755")

        def read(command, cap):
            if "info --who-owns" in command:
                self.assertIn(plugin, command)
                return "".join(f"{path} is owned by {owner}\n" for path in
                               command.split("--who-owns ")[1].split()).encode()
            if "sha256sum " in command:
                path = command.split("sha256sum ")[1].split()[0]
                digest, mode = files[path]
                stamp = f"1:2:0:0:{mode}:1:64:10:10\n"
                return (stamp + f"{digest}  {path}\n" + stamp).encode()
            if cap == 256:
                return b"0:0:755\n" * 7
            self.assertEqual(cap, 32)
            return b""

        sample = recovery.PackageRecovery(None, float("inf"))
        sample.boot, sample.vendor_process, sample.read = self.sample.boot, self.sample.vendor_process, read
        sample.service = lambda unit, **_: self.states[unit]
        sample.unit_file_state = {recovery.BUDDY: b"disabled\n", recovery.HELPER: b"static\n"}.__getitem__
        sample.protected = lambda path, **_: {
            recovery.PROFILE: profile, recovery.VELLUM_WORLD: b"remarkable-buddies=1.2.4-r0\n",
        }.get(path, b"retained lease")
        args = (sample, expected, stock, candidate, recovery.sha256(profile), plan)
        self.assertEqual(observe_replaced(*args)["ownership"]["package"], owner)
        sample.vendor_process.assert_called_with(
            self.states[recovery.SYNC], recovery.SYNC_EXE, layout["companion_executable_sha256"], 10)
        files[plugin] = (self.expected.layout["adapter_sha256"], "644")
        with self.assertRaises(ValueError):
            observe_replaced(*args)
