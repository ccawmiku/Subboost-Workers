#!/usr/bin/env python3
"""Reuse the installed legacy sampler and forward one sample to one or both Workers."""

from concurrent.futures import ThreadPoolExecutor
import importlib.util
import json
from pathlib import Path
import re
import sys

from subboost_transport import MigrationError, json_body, request, split_url

HERE = Path(__file__).resolve().parent
SETTINGS = Path("/etc/vless-traffic-sub/subboost-information.json")
LEGACY_MODES = {"huanayun": "interface_duplex", "azure": "xray_quota"}
LEGACY_IDS = tuple(LEGACY_MODES)
RESOURCE_ID = r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
REPORT_PATH = re.compile(r"/api/information/v1/report/" + RESOURCE_ID)
REPORT_TOKEN = re.compile(r"[a-f0-9]{64}")
TOKEN = re.compile(r"[A-Za-z0-9_.~-]{20,200}")


def remaining_name(prefix, budget_bytes, used_bytes):
    whole, tenth = divmod(max(0, budget_bytes - used_bytes) // 100_000_000, 10)
    return f"此节点无效-{prefix}-剩余{whole}.{tenth}G"


def report_destination(url, token, *, loopback=False):
    parsed = split_url(url, loopback=loopback)
    if (parsed.query or not REPORT_PATH.fullmatch(parsed.path)
            or not isinstance(token, str) or not REPORT_TOKEN.fullmatch(token)):
        raise MigrationError("invalid_report_destination")
    return url, token


def report_node(url, token, node, *, loopback=False):
    url, token = report_destination(url, token, loopback=loopback)
    data, _ = request(url, "POST", body={"nodes": [node]}, headers={"Authorization": "Bearer " + token}, retry=True)
    response = json_body(data)
    if (not isinstance(response, dict) or response.get("updated") not in (0, 1)
            or response.get("unchanged") != 1 - response["updated"] or type(response.get("reportedAt")) is not int):
        raise MigrationError("invalid_report_confirmation")
    return response


def legacy_publish(config, snapshot):
    url = config["update_url"]
    token = config["update_token"]
    parsed = split_url(url)
    if parsed.path != "/update/" + config["node_id"] or parsed.query or not TOKEN.fullmatch(token):
        raise MigrationError("invalid_legacy_destination")
    request(url, "POST", body={key: snapshot[key] for key in ("epoch", "usedBytes", "sampledAt")},
            headers={"Authorization": "Bearer " + token}, retry=True)


def validate_settings(settings, config, snapshot=None):
    if (settings["version"] != 1 or settings["id"] not in LEGACY_IDS or settings["id"] != config["node_id"]
            or settings["mode"] not in ("dual", "subboost") or settings["epoch"] != config["epoch"]
            or config["mode"] != LEGACY_MODES[settings["id"]]
            or settings["budgetBytes"] != config["budget_bytes"]
            or settings["initialUsedBytes"] != config["initial_used_bytes"]):
        raise MigrationError("collector_definition_changed")
    name = remaining_name(settings["trafficNamePrefix"], settings["budgetBytes"], 0)
    if (len(name) > 120 or not settings["trafficNamePrefix"].strip()
            or any(ord(c) < 32 or ord(c) == 127 for c in name)):
        raise MigrationError("invalid_traffic_prefix")
    report_destination(settings["reportUrl"], settings["reportToken"])
    if snapshot is not None:
        if (snapshot.get("epoch") != settings["epoch"] or type(snapshot.get("usedBytes")) is not int
                or type(snapshot.get("sampledAt")) is not int or snapshot["sampledAt"] < settings["seedObservedAt"]
                or snapshot["usedBytes"] < settings["seedUsedBytes"]):
            raise MigrationError("collector_snapshot_regression")


def push(collector, config, settings):
    previous = json.loads(collector.STATE.read_text(encoding="utf-8"))
    validate_settings(settings, config, previous)
    snapshot = collector.sample(config)
    validate_settings(settings, config, snapshot)
    node = {
        "id": settings["id"],
        "name": remaining_name(settings["trafficNamePrefix"], settings["budgetBytes"], snapshot["usedBytes"]),
        "observedAt": snapshot["sampledAt"],
    }
    # Both endpoints receive the same accounting sample. Independent delivery keeps the
    # six-hour schedule and leaves either endpoint available if the other one is down.
    with ThreadPoolExecutor(max_workers=2) as executor:
        jobs = {"subboost": executor.submit(report_node, settings["reportUrl"], settings["reportToken"], node)}
        if settings["mode"] == "dual":
            jobs["legacy"] = executor.submit(legacy_publish, config, snapshot)
        results = {}
        for name, job in jobs.items():
            try:
                job.result()
                results[name] = "ok"
            except MigrationError as error:
                results[name] = str(error)
            except Exception:
                results[name] = "unexpected_error"
    print(json.dumps({"event": "traffic_push", "node": node["id"], "sampledAt": node["observedAt"],
                      "destinations": results}))
    return all(result == "ok" for result in results.values())


def original_collector(path):
    spec = importlib.util.spec_from_file_location("legacy_traffic_collector", path)
    collector = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(collector)
    return collector


def main():
    check = len(sys.argv) == 4 and sys.argv[1] == "--check"
    if not check and sys.argv[1:]:
        raise MigrationError("unexpected_arguments")
    collector = original_collector(Path(sys.argv[3]) if check else HERE / "collector.py")
    config = json.loads(collector.CONFIG.read_text(encoding="utf-8"))
    settings_path = Path(sys.argv[2]) if check else SETTINGS
    settings = json.loads(settings_path.read_text(encoding="utf-8"))
    if check:
        # Validate the deployed configuration and persisted state without sampling.
        validate_settings(settings, config, json.loads(collector.STATE.read_text(encoding="utf-8")))
        return True
    return push(collector, config, settings)


if __name__ == "__main__":
    try:
        raise SystemExit(0 if main() else 1)
    except MigrationError as error:
        print(json.dumps({"event": "traffic_push_failed", "reason": str(error)}))
        raise SystemExit(1)
    except Exception as error:
        print(json.dumps({"event": "traffic_push_failed", "type": type(error).__name__}))
        raise SystemExit(1)
