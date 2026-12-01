#!/usr/bin/env python3
"""Export, import and verify vless-traffic-subscription information nodes."""

import argparse
import base64
import binascii
from contextlib import contextmanager
import hashlib
import json
import os
from datetime import datetime
from pathlib import Path
import re
import sys
import tempfile
import time
from urllib.parse import parse_qs, unquote, urlencode, urlsplit

from subboost_push import LEGACY_IDS, RESOURCE_ID, TOKEN, remaining_name, report_destination, validate_settings
from subboost_transport import MigrationError, json_body, origin, request, split_url

SAMPLE_TTL = 43_200
PROFILE_UPDATE_HOURS = 6
JSON_LIMIT = 2 * 1024 * 1024
ADMIN_PATH = "/api/information/admin"
HEX_ID = re.compile(r"[a-fA-F0-9]{32}")
SOURCE_ID = re.compile(RESOURCE_ID)
PLACEHOLDER_HOST = "subboost-information.invalid"


def checked_int(value, field, minimum=0, maximum=2**53 - 1):
    if type(value) is not int or not minimum <= value <= maximum:
        raise MigrationError("invalid_" + field)
    return value


def read_json(path):
    with path.open("rb") as stream:
        data = stream.read(JSON_LIMIT + 1)
    if len(data) > JSON_LIMIT:
        raise MigrationError("input_too_large")
    return json_body(data)


def save_json(path, value, *, replace=False):
    # Only receipt checkpoints replace an existing file. All outputs start private,
    # including the temporary file, so tokens never land in a world-readable file.
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        try:
            stream.write(json.dumps(value, indent=2, ensure_ascii=False).encode("utf-8") + b"\n")
            stream.flush()
            os.fsync(stream.fileno())
        except BaseException:
            temporary.unlink(missing_ok=True)
            raise
    try:
        if replace:
            os.replace(temporary, path)
        else:
            os.link(temporary, path)
    finally:
        temporary.unlink(missing_ok=True)


def checksum(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"),
                                     ensure_ascii=False).encode()).hexdigest()


def make_entry(manifest, key, snapshot, position):
    definition = manifest["definitions"][key]
    epoch = definition["epoch"]
    if not isinstance(epoch, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", epoch) or snapshot["epoch"] != epoch:
        raise MigrationError("snapshot_epoch_mismatch")
    prefix = definition["trafficNamePrefix"]
    budget = checked_int(definition["budgetBytes"], "budget", 1)
    initial = checked_int(manifest["initial_used"][key], "baseline")
    used = checked_int(snapshot["usedBytes"], "counter", initial)
    observed_at = checked_int(snapshot["sampledAt"], "sample_time", 1, int(time.time() * 1000) + 300_000)
    if not isinstance(prefix, str) or not prefix.strip() or prefix != prefix.strip() or any(
            ord(char) < 32 or 127 <= ord(char) <= 159 for char in prefix):
        raise MigrationError("invalid_traffic_prefix")
    name = remaining_name(prefix, budget, used)
    if len(remaining_name(prefix, budget, 0)) > 120 or len(prefix) > 80:
        raise MigrationError("invalid_traffic_prefix")
    return {
        "id": key, "order": position, "trafficNamePrefix": prefix, "name": name,
        "epoch": epoch, "budgetBytes": budget, "initialUsedBytes": initial,
        "usedBytes": used, "observedAt": observed_at, "ttlSeconds": SAMPLE_TTL,
    }


def build_bundle(manifest, snapshots):
    payload = {
        "version": 1,
        "profileUpdateHours": PROFILE_UPDATE_HOURS,
        "entries": [make_entry(manifest, key, snapshots[key], position)
                    for position, key in enumerate(LEGACY_IDS)],
    }
    return {**payload, "sha256": checksum(payload)}


def validated_bundle(path):
    bundle = read_json(path)
    payload = {key: bundle[key] for key in ("version", "profileUpdateHours", "entries")}
    if payload["version"] != 1 or payload["profileUpdateHours"] != PROFILE_UPDATE_HOURS or (
            bundle.get("sha256") != checksum(payload)):
        raise MigrationError("bundle_integrity_failed")
    entries = {entry["id"]: entry for entry in payload["entries"]}
    manifest = {"definitions": entries, "initial_used": {key: item["initialUsedBytes"] for key, item in entries.items()}}
    snapshots = {key: {**item, "sampledAt": item["observedAt"]} for key, item in entries.items()}
    if build_bundle(manifest, snapshots) != bundle:
        raise MigrationError("bundle_structure_invalid")
    return bundle


def api_token(path):
    token = path.read_text(encoding="utf-8").strip()
    if not TOKEN.fullmatch(token):
        raise MigrationError("invalid_token_file")
    return token


def kv_snapshot(account, namespace, token, key):
    if not HEX_ID.fullmatch(account) or not isinstance(namespace, str) or not HEX_ID.fullmatch(namespace):
        raise MigrationError("invalid_kv_identifiers")
    endpoint = (f"https://api.cloudflare.com/client/v4/accounts/{account}"
                f"/storage/kv/namespaces/{namespace}/values/node%3A{key}")
    data, _ = request(endpoint, "GET", headers={"Authorization": "Bearer " + token}, retry=True)
    return json_body(data)


def export_bundle(args):
    manifest = read_json(args.manifest)
    if args.kv_directory:
        snapshots = {key: read_json(args.kv_directory / (key + ".json")) for key in LEGACY_IDS}
    else:
        if not args.kv_token_file:
            raise MigrationError("kv_token_file_required")
        token = api_token(args.kv_token_file)
        snapshots = {key: kv_snapshot(args.account_id, manifest["namespace_id"], token, key)
                     for key in LEGACY_IDS}
    bundle = build_bundle(manifest, snapshots)
    save_json(args.output, bundle)
    print(json.dumps({"exported": list(LEGACY_IDS), "sha256": bundle["sha256"]}))


class Admin:
    def __init__(self, base, session):
        self.base = origin(base, loopback=True)
        self.headers = {"Origin": self.base}
        if session:
            self.headers["Cookie"] = "CF_Authorization=" + api_token_jwt(session)
        elif urlsplit(self.base).hostname not in {"localhost", "127.0.0.1", "::1"}:
            raise MigrationError("access_session_required")

    def call(self, path="", body=None):
        data, _ = request(self.base + ADMIN_PATH + path, "GET" if body is None else "POST",
                          body=body, headers=self.headers)
        return json_body(data)


def api_token_jwt(path):
    token = path.read_text(encoding="utf-8").strip()
    if len(token) > 16_384 or not re.fullmatch(r"[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", token):
        raise MigrationError("invalid_access_session_file")
    return token


def unique_match(items, field, value):
    matches = [item for item in items if item[field] == value]
    if len(matches) > 1:
        raise MigrationError("ambiguous_existing_migration")
    return matches[0] if matches else None


def checked_id(value):
    if not isinstance(value, str) or not SOURCE_ID.fullmatch(value):
        raise MigrationError("invalid_server_id")
    return value


def unique_subscription_name(name, bundle):
    return f"{name} [{bundle['sha256'][:12]}]"


@contextmanager
def import_lock(receipt):
    path = receipt.with_name(receipt.name + ".lock")
    try:
        descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        raise MigrationError("migration_receipt_locked") from None
    os.close(descriptor)
    try:
        yield
    finally:
        path.unlink()


def receipt_for(path, bundle, base, name):
    seed = {"version": 1, "sha256": bundle["sha256"], "origin": base,
            "subscriptionName": name, "sources": {}, "subscription": {}}
    if not path.exists():
        save_json(path, seed)
        return seed
    receipt = read_json(path)
    if any(receipt[key] != seed[key] for key in ("version", "sha256", "origin", "subscriptionName")):
        raise MigrationError("receipt_mismatch")
    return receipt


def restore_source(admin, entry, bundle, receipt_path, receipt):
    key = entry["id"]
    record = receipt["sources"].setdefault(key, {})
    current = admin.call()
    note = f"vless-traffic-subscription:{bundle['sha256']}:{key}"
    existing = unique_match(current["sources"], "note", note)
    if "id" in record and (not existing or existing["id"] != record["id"]):
        raise MigrationError("migration_source_missing")
    if existing:
        if existing["ttlSeconds"] != entry["ttlSeconds"]:
            raise MigrationError("migration_source_conflicts")
        source_id = checked_id(existing["id"])
    else:
        source_id = checked_id(admin.call("/sources", {
            "name": entry["trafficNamePrefix"], "note": note, "enabled": True, "ttlSeconds": entry["ttlSeconds"],
        })["id"])
    record["id"] = source_id
    save_json(receipt_path, receipt, replace=True)

    archived_node = {"id": key, "name": entry["name"], "observedAt": entry["observedAt"], "legacySlot": key}
    if not record.get("imported"):
        confirmation = admin.call(f"/sources/{source_id}/import", {"nodes": [archived_node]})
        if confirmation.get("updated", 0) + confirmation.get("unchanged", 0) != 1:
            raise MigrationError("invalid_import_confirmation")
        record["imported"] = True
        save_json(receipt_path, receipt, replace=True)
    if "reportToken" not in record:
        report_origin = origin(current["reportOrigin"] or admin.base, loopback=True)
        result = admin.call(f"/sources/{source_id}/token", {})
        url = f"{report_origin}/api/information/v1/report/{source_id}"
        _, token = report_destination(url, result["token"], loopback=True)
        record.update(reportUrl=url, reportToken=token)
        save_json(receipt_path, receipt, replace=True)
    return {"sourceId": source_id, "nodeId": key}


def restore_subscription(admin, entries, receipt_path, receipt):
    current = admin.call()
    record = receipt["subscription"]
    name = receipt["subscriptionName"]
    existing = unique_match(current["subscriptions"], "name", name)
    if "id" in record and (not existing or existing["id"] != record["id"]):
        raise MigrationError("migration_subscription_missing")
    if existing:
        if existing["entries"] != entries or existing["markStale"]:
            raise MigrationError("migration_subscription_conflicts")
        subscription_id = checked_id(existing["id"])
    else:
        subscription_id = checked_id(admin.call("/subscriptions", {
            "name": name, "markStale": False, "entries": entries,
        })["id"])
    record["id"] = subscription_id
    save_json(receipt_path, receipt, replace=True)
    if "urls" not in record:
        result = admin.call(f"/subscriptions/{subscription_id}/token", {})
        urls = result["urls"]
        for key in ("provider", "config", "vless"):
            split_url(urls[key], loopback=True)
        record["urls"] = urls
        save_json(receipt_path, receipt, replace=True)


def import_bundle(args):
    bundle = validated_bundle(args.bundle)
    name = unique_subscription_name(args.name, bundle)
    if not args.name.strip() or len(name) > 80:
        raise MigrationError("invalid_subscription_name")
    if not args.apply:
        print(json.dumps({"mode": "dry-run", "entries": bundle["entries"], "sha256": bundle["sha256"],
                          "subscriptionName": name}, ensure_ascii=False))
        return
    admin = Admin(args.origin, args.access_session)
    with import_lock(args.receipt):
        receipt = receipt_for(args.receipt, bundle, admin.base, name)
        entries = [restore_source(admin, entry, bundle, args.receipt, receipt) for entry in bundle["entries"]]
        restore_subscription(admin, entries, args.receipt, receipt)
    print(json.dumps({"imported": list(LEGACY_IDS), "sha256": bundle["sha256"]}))


def collector_config(args):
    bundle = validated_bundle(args.bundle)
    if args.mode not in ("dual", "subboost"):
        raise MigrationError("invalid_publish_mode")
    receipt = read_json(args.receipt)
    if receipt["sha256"] != bundle["sha256"]:
        raise MigrationError("receipt_mismatch")
    entry = next(entry for entry in bundle["entries"] if entry["id"] == args.node)
    record = receipt["sources"][args.node]
    settings = {
        "version": 1, "id": entry["id"], "mode": args.mode, "epoch": entry["epoch"],
        "trafficNamePrefix": entry["trafficNamePrefix"], "budgetBytes": entry["budgetBytes"],
        "initialUsedBytes": entry["initialUsedBytes"], "seedObservedAt": entry["observedAt"],
        "seedUsedBytes": entry["usedBytes"],
        "reportUrl": record["reportUrl"], "reportToken": record["reportToken"],
    }
    validate_settings(settings, read_json(args.legacy_config), read_json(args.legacy_state))
    if args.output:
        save_json(args.output, settings)
    print(json.dumps({"mode": args.mode, "node": args.node, "validated": True, "written": bool(args.output)}))


def legacy_status(path):
    manifest = read_json(path)
    url = origin("https://" + manifest["hostname"])
    key = manifest["subscription_token"]
    if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", key):
        raise MigrationError("invalid_legacy_subscription_token")
    data, headers = request(url + "/status?" + urlencode({"key": key}), "GET")
    status = json_body(data)
    if [item["id"] for item in status] != list(LEGACY_IDS):
        raise MigrationError("legacy_subscription_verification_failed")
    return (
        {item["id"]: {
            "name": item["name"],
            "observedAt": int(datetime.fromisoformat(item["sampledAt"].replace("Z", "+00:00")).timestamp() * 1000 + 0.5),
            "remainingBytes": item["remainingBytes"],
        } for item in status},
        headers.get("X-Traffic-Stale") == "1",
    )


def verify_subscription(urls, subscription_id, actual_names, stale):
    bodies = {}
    for key in ("provider", "config", "vless"):
        url = split_url(urls[key], loopback=True)
        if url.path != f"/api/information/v1/subscriptions/{subscription_id}/{key}":
            raise MigrationError("invalid_subscription_url")
        body, headers = request(url.geturl(), "GET")
        if (headers.get("profile-update-interval") != str(PROFILE_UPDATE_HOURS) or
                headers.get("X-Information-Stale") != str(int(stale))):
            raise MigrationError("subscription_header_verification_failed")
        bodies[key] = body

    uuids = [f"00000000-0000-4000-8000-00000000000{index}" for index in (1, 2)]
    proxies = [{
        "name": name, "type": "vless", "server": PLACEHOLDER_HOST, "port": 443, "uuid": uuid, "tls": True,
        "udp": False, "network": "ws", "servername": PLACEHOLDER_HOST,
        "ws-opts": {"path": f"/information-only/{uuid}", "headers": {"Host": PLACEHOLDER_HOST}},
    } for name, uuid in zip(actual_names, uuids)]
    provider, config = json_body(bodies["provider"]), json_body(bodies["config"])
    if (provider != {"proxies": proxies} or config["proxies"] != proxies or config["rules"] != ["MATCH,REJECT"]
            or len(config["proxy-groups"]) != 1 or config["proxy-groups"][0]["type"] != "select"
            or config["proxy-groups"][0]["proxies"] != actual_names):
        raise MigrationError("clash_subscription_verification_failed")

    try:
        decoded = base64.b64decode(bodies["vless"].strip(), validate=True).decode("utf-8")
        nodes = [urlsplit(line) for line in decoded.splitlines()]
        if len(nodes) != len(LEGACY_IDS):
            raise MigrationError("vless_subscription_verification_failed")
        for node, proxy in zip(nodes, proxies):
            if (node.scheme != "vless" or node.username != proxy["uuid"] or node.password is not None
                    or node.hostname != PLACEHOLDER_HOST or node.port != 443
                    or unquote(node.fragment) != proxy["name"] or parse_qs(node.query) != {
                        "encryption": ["none"], "security": ["tls"], "type": ["ws"],
                        "sni": [PLACEHOLDER_HOST], "host": [PLACEHOLDER_HOST], "path": [proxy["ws-opts"]["path"]],
                    }):
                raise MigrationError("vless_subscription_verification_failed")
    except (UnicodeError, ValueError, binascii.Error):
        raise MigrationError("vless_subscription_verification_failed") from None


def verify_bundle(args):
    bundle = validated_bundle(args.bundle)
    if not args.receipt:
        print(json.dumps({"bundle": "verified", "sha256": bundle["sha256"]}))
        return
    receipt = read_json(args.receipt)
    if receipt["sha256"] != bundle["sha256"]:
        raise MigrationError("receipt_mismatch")
    admin = Admin(receipt["origin"], args.access_session)
    current = admin.call()
    actual_names = []
    stale = False
    old_status, old_stale = legacy_status(args.legacy_manifest) if args.legacy_manifest else (None, False)
    for entry in bundle["entries"]:
        key = entry["id"]
        source = unique_match(current["sources"], "id", receipt["sources"][key]["id"])
        node = unique_match(source["nodes"], "id", key) if source else None
        if not node or not source["enabled"] or source["ttlSeconds"] != SAMPLE_TTL:
            raise MigrationError("imported_source_verification_failed")
        expected = entry
        if args.legacy_state_directory:
            state = read_json(args.legacy_state_directory / (key + ".json"))
            if (state["epoch"] != entry["epoch"] or state["usedBytes"] < entry["usedBytes"]
                    or state["sampledAt"] < entry["observedAt"]):
                raise MigrationError("collector_snapshot_regression")
            expected = {**entry, "name": remaining_name(entry["trafficNamePrefix"], entry["budgetBytes"], state["usedBytes"]),
                        "observedAt": state["sampledAt"]}
        elif old_status:
            if old_status[key]["observedAt"] < entry["observedAt"]:
                raise MigrationError("legacy_snapshot_regression")
            expected = old_status[key]
        if node["observedAt"] != expected["observedAt"] or node["name"] != expected["name"]:
            raise MigrationError("snapshot_verification_failed")
        actual_names.append(node["name"])
        stale |= node["stale"]
    if old_status and old_stale != stale:
        raise MigrationError("staleness_verification_failed")

    subscription = receipt["subscription"]
    verify_subscription(subscription["urls"], checked_id(subscription["id"]), actual_names, stale)
    print(json.dumps({"bundle": "verified", "sources": list(LEGACY_IDS), "subscription": "verified",
                      "sha256": bundle["sha256"]}))


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest="action", required=True)

    export = actions.add_parser("export")
    export.add_argument("--manifest", type=Path, required=True)
    snapshots = export.add_mutually_exclusive_group(required=True)
    snapshots.add_argument("--kv-directory", type=Path)
    snapshots.add_argument("--account-id")
    export.add_argument("--kv-token-file", type=Path)
    export.add_argument("--output", type=Path, required=True)
    export.set_defaults(run=export_bundle)

    restore = actions.add_parser("import")
    restore.add_argument("--bundle", type=Path, required=True)
    restore.add_argument("--origin")
    restore.add_argument("--access-session", type=Path)
    restore.add_argument("--receipt", type=Path)
    restore.add_argument("--name", default="VPS 流量")
    write_mode = restore.add_mutually_exclusive_group()
    write_mode.add_argument("--dry-run", action="store_true")
    write_mode.add_argument("--apply", action="store_true")
    restore.set_defaults(run=import_bundle)

    config = actions.add_parser("collector-config")
    config.add_argument("--bundle", type=Path, required=True)
    config.add_argument("--receipt", type=Path, required=True)
    config.add_argument("--node", choices=LEGACY_IDS, required=True)
    config.add_argument("--legacy-config", type=Path, required=True)
    config.add_argument("--legacy-state", type=Path, required=True)
    config.add_argument("--mode", choices=("dual", "subboost"), default="dual")
    config.add_argument("--output", type=Path, help="Path for new settings. Omit for read-only validation.")
    config.set_defaults(run=collector_config)

    verify = actions.add_parser("verify")
    verify.add_argument("--bundle", type=Path, required=True)
    verify.add_argument("--receipt", type=Path)
    verify.add_argument("--access-session", type=Path)
    live = verify.add_mutually_exclusive_group()
    live.add_argument("--legacy-state-directory", type=Path)
    live.add_argument("--legacy-manifest", type=Path)
    verify.set_defaults(run=verify_bundle)
    args = parser.parse_args()
    if args.action == "import" and args.apply and not (args.origin and args.receipt):
        parser.error("import --apply requires --origin and --receipt")
    return args


if __name__ == "__main__":
    try:
        opts = parse_args()
        opts.run(opts)
    except MigrationError as error:
        print(json.dumps({"error": str(error)}), file=sys.stderr)
        raise SystemExit(1)
    except (OSError, KeyError, TypeError, ValueError, AttributeError, StopIteration) as error:
        # JSON values, URLs and access tokens are never included in diagnostics.
        print(json.dumps({"error": "invalid_input_or_io", "type": type(error).__name__}), file=sys.stderr)
        raise SystemExit(1)
