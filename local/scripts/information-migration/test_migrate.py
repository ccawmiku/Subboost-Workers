import argparse
import base64
from contextlib import redirect_stdout
import hashlib
import io
import json
from pathlib import Path
import tempfile
import time
import types
import unittest
from unittest.mock import Mock, patch
import urllib.error
from urllib.parse import quote, urlencode

import migrate
import subboost_push
import subboost_transport

IDS = ("huanayun", "azure")
ORIGIN = "https://subboost.example.test"
SOURCE_IDS = {key: f"{index:08d}-0000-4000-8000-000000000000" for index, key in enumerate(IDS, 1)}
SUBSCRIPTION_ID = "00000003-0000-4000-8000-000000000000"
OLD_TOKEN = "l" * 43
NEW_TOKEN = "a" * 64
SUBSCRIPTION_URLS = {
    key: f"{ORIGIN}/api/information/v1/subscriptions/{SUBSCRIPTION_ID}/{key}?key=" + "b" * 64
    for key in ("provider", "config", "vless")
}
REPORT_ORIGIN = "https://reports.example.test"


def fixture():
    now = int(time.time() * 1000)
    manifest = {
        "hostname": "legacy.example.test", "subscription_token": OLD_TOKEN,
        "update_tokens": {key: OLD_TOKEN for key in IDS}, "namespace_id": "f" * 32,
        "definitions": {
            "huanayun": {"epoch": "manual-1", "trafficNamePrefix": "东京-示例B", "budgetBytes": 800_000_000_000,
                        "connection": {"uuid": "sensitive-uuid", "server": "sensitive-host"}},
            "azure": {"epoch": "manual-2", "trafficNamePrefix": "东京-示例A", "budgetBytes": 95_000_000_000},
        },
        "initial_used": {"huanayun": 164_560_000_000, "azure": 58_500_000},
    }
    snapshots = {
        "huanayun": {"epoch": "manual-1", "usedBytes": 164_560_000_030, "sampledAt": now - 13 * 3_600_000},
        "azure": {"epoch": "manual-2", "usedBytes": 1_500_000_000, "sampledAt": now - 1000},
    }
    return manifest, snapshots


class FakeAdmin:
    def __init__(self):
        self.sources = {}
        self.subscription = None
        self.mutation_count = 0
        self.disconnect_creation = True

    def call(self, path, body):
        if body is None:
            return {"sources": list(self.sources.values()), "reportOrigin": REPORT_ORIGIN,
                    "subscriptions": [self.subscription] if self.subscription else [], "origin": ORIGIN}
        self.mutation_count += 1
        if path == "/sources":
            key = body["note"].split(":")[-1]
            source_id = SOURCE_IDS[key]
            self.sources[source_id] = {"id": source_id, **body, "nodes": []}
            if self.disconnect_creation:
                self.disconnect_creation = False
                raise migrate.MigrationError("connection_failed")
            return {"id": source_id}
        if path.endswith("/import"):
            source_id = path.split("/")[2]
            node = body["nodes"][0]
            assert node["legacySlot"] == node["id"]
            self.sources[source_id]["nodes"] = [{
                **node, "stale": node["observedAt"] < int(time.time() * 1000) - 43_200_000,
            }]
            return {"updated": 1, "unchanged": 0, "reportedAt": int(time.time() * 1000)}
        if path == "/subscriptions":
            self.subscription = {"id": SUBSCRIPTION_ID, **body}
            return {"id": SUBSCRIPTION_ID}
        if path == f"/subscriptions/{SUBSCRIPTION_ID}/token":
            return {"token": "b" * 64, "urls": SUBSCRIPTION_URLS}
        if path.endswith("/token"):
            return {"token": NEW_TOKEN}
        raise AssertionError(path)

    def request(self, url, method, *, body=None, headers=None, **kwargs):
        if url.startswith(ORIGIN + migrate.ADMIN_PATH):
            assert headers["Origin"] == ORIGIN and headers["Cookie"].startswith("CF_Authorization=")
            response = self.call(url[len(ORIGIN + migrate.ADMIN_PATH):], body)
            return json.dumps(response).encode(), {}
        output = []
        lines = []
        for index, key in enumerate(IDS, 1):
            uuid = f"00000000-0000-4000-8000-00000000000{index}"
            name = self.sources[SOURCE_IDS[key]]["nodes"][0]["name"]
            proxy_path = f"/information-only/{uuid}"
            host = "subboost-information.invalid"
            output.append({
                "name": name, "type": "vless", "server": host, "port": 443, "uuid": uuid, "tls": True,
                "udp": False, "network": "ws", "servername": host,
                "ws-opts": {"path": proxy_path, "headers": {"Host": host}},
            })
            query = urlencode({"encryption": "none", "security": "tls", "type": "ws", "sni": host,
                               "host": host, "path": proxy_path})
            lines.append(f"vless://{uuid}@{host}:443?{query}#{quote(name)}")
        metadata = {"profile-update-interval": "6", "X-Information-Stale": "1"}
        if url == SUBSCRIPTION_URLS["vless"]:
            return base64.b64encode("\n".join(lines).encode()), metadata
        if url == SUBSCRIPTION_URLS["provider"]:
            return json.dumps({"proxies": output}).encode(), metadata
        if url == SUBSCRIPTION_URLS["config"]:
            return json.dumps({"proxies": output, "rules": ["MATCH,REJECT"],
                               "proxy-groups": [{"type": "select", "proxies": [p["name"] for p in output]}]}).encode(), metadata
        raise AssertionError("unknown subscription URL")


class MigrationTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.bundle = self.root / "bundle.json"
        self.receipt = self.root / "receipt.secret.json"
        self.session = self.root / "access.secret"
        self.session.write_text("header.payload.signature", encoding="utf-8")
        self.manifest, self.snapshots = fixture()

    def test_export_offline_preserves_original_rounding_state_and_order_excludes_secrets(self):
        self.manifest_path = self.root / "manifest.secret.json"
        migrate.save_json(self.manifest_path, self.manifest)
        for key, snapshot in self.snapshots.items():
            migrate.save_json(self.root / (key + ".json"), snapshot)
        with redirect_stdout(io.StringIO()):
            migrate.export_bundle(argparse.Namespace(manifest=self.manifest_path, kv_directory=self.root, output=self.bundle))
        result = migrate.validated_bundle(self.bundle)
        self.assertEqual([row["id"] for row in result["entries"]], list(IDS))
        self.assertEqual([row["name"] for row in result["entries"]],
                         ["此节点无效-东京-示例B-剩余635.4G", "此节点无效-东京-示例A-剩余93.5G"])
        for row in result["entries"]:
            self.assertEqual(row["epoch"], self.snapshots[row["id"]]["epoch"])
            self.assertEqual(row["usedBytes"], self.snapshots[row["id"]]["usedBytes"])
            self.assertEqual(row["observedAt"], self.snapshots[row["id"]]["sampledAt"])
            self.assertEqual(row["initialUsedBytes"], self.manifest["initial_used"][row["id"]])
            self.assertEqual(row["ttlSeconds"], 43_200)
        data = self.bundle.read_text()
        for secret in ("sensitive-uuid", "sensitive-host", OLD_TOKEN, "legacy.example.test"):
            self.assertNotIn(secret, data)
        self.assertEqual(self.bundle.stat().st_mode & 0o777, 0o600)

    def test_missing_epoch_regression_and_forged_data_fail_validation(self):
        with self.assertRaisesRegex(migrate.MigrationError, "epoch_mismatch"):
            migrate.build_bundle(self.manifest, {**self.snapshots, "azure": {**self.snapshots["azure"], "epoch": "other"}})
        with self.assertRaisesRegex(migrate.MigrationError, "invalid_counter"):
            migrate.build_bundle(self.manifest, {**self.snapshots, "azure": {**self.snapshots["azure"], "usedBytes": 0}})
        result = migrate.build_bundle(self.manifest, self.snapshots)
        result["entries"][0]["name"] = "incorrect"
        migrate.save_json(self.bundle, result)
        with self.assertRaisesRegex(migrate.MigrationError, "integrity_failed"):
            migrate.validated_bundle(self.bundle)
        result["sha256"] = migrate.checksum({k: v for k, v in result.items() if k != "sha256"})
        migrate.save_json(self.bundle, result, replace=True)
        with self.assertRaisesRegex(migrate.MigrationError, "structure_invalid"):
            migrate.validated_bundle(self.bundle)

    def test_import_dry_run_resume_and_format_verification(self):
        migrate.save_json(self.bundle, migrate.build_bundle(self.manifest, self.snapshots))
        args = argparse.Namespace(bundle=self.bundle, name="模拟流量", origin=ORIGIN, access_session=self.session,
                                  receipt=self.receipt, apply=False, legacy_state_directory=None, legacy_manifest=None)
        with redirect_stdout(io.StringIO()) as output, patch("migrate.request") as request:
            migrate.import_bundle(args)
            request.assert_not_called()
        self.assertIn("dry-run", output.getvalue())
        self.assertFalse(self.receipt.exists())
        args.apply = True
        server = FakeAdmin()
        with redirect_stdout(io.StringIO()) as output, patch("migrate.request", side_effect=server.request):
            with self.assertRaisesRegex(migrate.MigrationError, "connection_failed"):
                migrate.import_bundle(args)
            migrate.import_bundle(args)
            calls = server.mutation_count
            migrate.import_bundle(args)
            self.assertEqual(server.mutation_count, calls)
            migrate.verify_bundle(args)
        self.assertEqual(len(server.sources), 2)
        self.assertEqual(self.receipt.stat().st_mode & 0o777, 0o600)
        self.assertNotIn(NEW_TOKEN, output.getvalue())
        self.assertNotIn("key=", output.getvalue())
        self.assertEqual(server.subscription["entries"], [{"sourceId": SOURCE_IDS[key], "nodeId": key} for key in IDS])
        self.assertEqual(migrate.read_json(self.receipt)["sources"]["azure"]["reportUrl"],
                         f"{REPORT_ORIGIN}/api/information/v1/report/{SOURCE_IDS['azure']}")

    def test_collector_config_is_read_only_and_preserves_baseline(self):
        result = migrate.build_bundle(self.manifest, self.snapshots)
        migrate.save_json(self.bundle, result)
        record = {"reportUrl": f"{ORIGIN}/api/information/v1/report/{SOURCE_IDS['azure']}", "reportToken": NEW_TOKEN}
        migrate.save_json(self.receipt, {"sha256": result["sha256"], "sources": {"azure": record}})
        old_config, old_state = self.root / "original.json", self.root / "original-state.json"
        config = {"node_id": "azure", "epoch": "manual-2", "budget_bytes": 95_000_000_000, "mode": "xray_quota",
                  "initial_used_bytes": 58_500_000, "update_token": OLD_TOKEN}
        state = {**self.snapshots["azure"], "source": {"generation": "2026-11", "used": 120}, "resetsObserved": 2}
        migrate.save_json(old_config, config)
        migrate.save_json(old_state, state)
        contents = [hashlib.sha256(path.read_bytes()).digest() for path in (old_config, old_state)]
        args = argparse.Namespace(bundle=self.bundle, receipt=self.receipt, node="azure", mode="dual",
                                  legacy_config=old_config, legacy_state=old_state, output=None)
        with redirect_stdout(io.StringIO()) as output:
            migrate.collector_config(args)
            args.output = self.root / "collector-settings.secret.json"
            migrate.collector_config(args)
        self.assertNotIn(NEW_TOKEN, output.getvalue())
        self.assertEqual(contents, [hashlib.sha256(path.read_bytes()).digest() for path in (old_config, old_state)])
        self.assertEqual(args.output.stat().st_mode & 0o777, 0o600)
        self.assertNotIn(OLD_TOKEN, args.output.read_text())
        with self.assertRaisesRegex(migrate.MigrationError, "collector_definition_changed"), redirect_stdout(io.StringIO()):
            migrate.save_json(old_config, {**config, "initial_used_bytes": 0}, replace=True)
            migrate.collector_config(args)


class CollectorTests(unittest.TestCase):
    def test_same_persisted_sample_is_dual_published_and_new_only_is_safe(self):
        manifest, snapshots = fixture()
        entry = migrate.build_bundle(manifest, snapshots)["entries"][1]
        settings = {
            **entry, "version": 1, "mode": "dual", "seedObservedAt": entry["observedAt"], "seedUsedBytes": entry["usedBytes"],
            "reportUrl": f"{ORIGIN}/api/information/v1/report/{SOURCE_IDS['azure']}", "reportToken": NEW_TOKEN,
        }
        config = {"node_id": "azure", "epoch": entry["epoch"], "mode": "xray_quota",
                  "initial_used_bytes": entry["initialUsedBytes"], "budget_bytes": entry["budgetBytes"],
                  "update_url": "https://old.example.test/update/azure", "update_token": OLD_TOKEN}
        new_snapshot = {**snapshots["azure"], "usedBytes": 2_272_000_000, "sampledAt": entry["observedAt"] + 1000}
        persisted = Mock()
        persisted.read_text.return_value = json.dumps(snapshots["azure"])
        original = types.SimpleNamespace(sample=Mock(return_value=new_snapshot), STATE=persisted)
        with patch("subboost_push.report_node") as report, patch("subboost_push.legacy_publish") as legacy, redirect_stdout(io.StringIO()) as out:
            self.assertTrue(subboost_push.push(original, config, settings))
            original.sample.assert_called_once_with(config)
            report.assert_called_once_with(settings["reportUrl"], NEW_TOKEN,
                                           {"id": "azure", "name": "此节点无效-东京-示例A-剩余92.7G",
                                            "observedAt": new_snapshot["sampledAt"]})
            legacy.assert_called_once_with(config, new_snapshot)
            legacy.reset_mock()
            self.assertTrue(subboost_push.push(original, config, {**settings, "mode": "subboost"}))
            legacy.assert_not_called()
            report.side_effect = migrate.MigrationError("http_409")
            self.assertFalse(subboost_push.push(original, config, settings))
            legacy.assert_called_once_with(config, new_snapshot)
        self.assertNotIn(NEW_TOKEN, out.getvalue())
        original.sample.reset_mock()
        persisted.read_text.return_value = json.dumps({**snapshots["azure"], "usedBytes": 0})
        with self.assertRaisesRegex(migrate.MigrationError, "collector_snapshot_regression"):
            subboost_push.push(original, config, settings)
        original.sample.assert_not_called()

    def test_no_network_redirect_and_safe_error(self):
        opener = Mock()
        opener.open.side_effect = urllib.error.HTTPError(ORIGIN + "?key=" + NEW_TOKEN, 302, "redirect", {}, None)
        with patch("subboost_transport.urllib.request.build_opener", return_value=opener) as build:
            with self.assertRaisesRegex(migrate.MigrationError, "^http_302$"):
                subboost_transport.request(ORIGIN, "POST", body={}, headers={"Authorization": OLD_TOKEN}, retry=True)
        self.assertIsInstance(build.call_args.args[1], subboost_transport.NoRedirect)
        self.assertEqual(opener.open.call_count, 1)
        self.assertIsNone(subboost_transport.NoRedirect().redirect_request(None, None, 302, "", {}, ORIGIN))

    def test_legacy_truncation_and_over_budget_boundaries(self):
        self.assertEqual(subboost_push.remaining_name("A", 95_000_000_000, 1), "此节点无效-A-剩余94.9G")
        self.assertEqual(subboost_push.remaining_name("A", 95_000_000_000, 95_000_000_001), "此节点无效-A-剩余0.0G")


if __name__ == "__main__":
    unittest.main()
