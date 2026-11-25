#!/usr/bin/env python3
"""Loopback subscription relay for OpenWrt, with an explicit URL allowlist."""
import hashlib
import hmac
import ipaddress
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import re
import subprocess
import sys
from threading import BoundedSemaphore
from urllib.parse import urlsplit

MAX_RESPONSE = 512 * 1024
MAX_REQUEST = 2048
MAX_HEADERS = 8192
RESPONSE_HEADERS = (
    "subscription-userinfo", "profile-title", "profile-web-page-url", "profile-update-interval",
)
STATUS_MARKER = b"\nSUBBOOST_CURL_METADATA\n"


def require_curl_version():
    message = "Subscription relay requires curl and libcurl 8.4.0 or newer for download limits"
    try:
        version_output = subprocess.check_output(
            ["curl", "-q", "--version"], stderr=subprocess.DEVNULL, timeout=3,
        )
    except (OSError, subprocess.SubprocessError):
        raise SystemExit(message) from None

    first_line = version_output.partition(b"\n")[0]
    client = re.match(rb"curl (\d+)\.(\d+)\.(\d+)\b", first_line)
    library = re.search(rb"\blibcurl/(\d+)\.(\d+)\.(\d+)\b", first_line)
    if not all(version and tuple(map(int, version.groups())) >= (8, 4, 0) for version in (client, library)):
        raise SystemExit(message)


def curl(config, *options, timeout):
    return subprocess.run(
        ["curl", "-q", "--config", "-", "--silent", "--globoff", "--noproxy", "*",
         "--proto", "=https", *options],
        input="\n".join(f"{key} = {json.dumps(value)}" for key, value in config.items()).encode("utf-8"),
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout, check=False,
    )


def pull(url, host, addresses, user_agent, head):
    response = curl({
        "url": url,
        "resolve": f"{host}:443:{addresses}",
        "user-agent": user_agent,
        "header": "Accept: text/plain, application/yaml, application/x-yaml, */*;q=0.8",
        "write-out": "\nSUBBOOST_CURL_METADATA\n%{http_code}\n%{header_json}",
    }, "--max-time", "7", "--connect-timeout", "3", "--max-filesize", str(MAX_RESPONSE),
        timeout=8)
    if response.returncode == 63:
        return 413, b"", {}
    if response.returncode == 28:
        return 504, b"", {}
    if response.returncode:
        return 502, b"", {}
    body, marker, metadata = response.stdout.rpartition(STATUS_MARKER)
    if not marker or len(metadata) > MAX_HEADERS:
        return 502, b"", {}
    status, raw_headers = metadata.split(b"\n", 1)
    upstream = json.loads(raw_headers)
    if status in (b"401", b"403") or "challenge" in upstream.get("cf-mitigated", []):
        return 403, b"", {}
    if status != b"200":
        return 502, b"", {}
    if len(body) > MAX_RESPONSE:
        return 413, b"", {}
    headers = {name: upstream[name][0] for name in RESPONSE_HEADERS if upstream.get(name)}
    return 200, b"" if head else body, headers


class RelayServer(ThreadingHTTPServer):
    request_queue_size = 8
    slots = BoundedSemaphore(4)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()

    def get_request(self):
        request, client = super().get_request()
        request.settimeout(3)
        return request, client

    def handle_error(self, request, client_address):
        # Request data and upstream bodies are deliberately excluded from logs.
        pass


class RelayHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        pass

    def reply(self, status, body=b"", headers=None):
        self.send_response(status)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("X-SubBoost-Relay", "1")
        for key, value in (headers or {}).items():
            if isinstance(value, str) and re.fullmatch(r"[\x20-\x7e]{1,2048}", value):
                self.send_header(key, value)
        self.end_headers()
        if body:
            self.wfile.write(body)

    def do_POST(self):
        if self.path != "/fetch":
            self.reply(404)
            return
        token = self.headers.get("X-SubBoost-Relay-Token", "").encode("utf-8")
        if not hmac.compare_digest(token, self.server.secret):
            self.reply(401)
            return
        length = self.headers.get("Content-Length", "")
        if not length.isascii() or not length.isdecimal() or len(length) > 4 or not 0 < int(length) <= MAX_REQUEST:
            self.reply(400)
            return
        try:
            request = json.loads(self.rfile.read(int(length)))
            source = request.get("source")
            purpose = request.get("purpose")
            user_agent = request.get("userAgent")
            if (
                not isinstance(source, str) or not re.fullmatch(r"[a-f0-9]{64}", source) or
                purpose not in ("content", "userinfo") or not isinstance(user_agent, str) or
                not re.fullmatch(r"[\x20-\x7e]{1,256}", user_agent)
            ):
                raise ValueError("Invalid request")
        except (AttributeError, ValueError):
            self.reply(400)
            return
        target = self.server.sources.get(source)
        if not target:
            self.reply(404)
            return
        try:
            status, body, headers = pull(*target, user_agent, purpose == "userinfo")
        except subprocess.TimeoutExpired:
            status, body, headers = 504, b"", {}
        except (KeyError, TypeError, ValueError):
            status, body, headers = 502, b"", {}
        self.reply(status, body, headers)


def main(config_path):
    require_curl_version()
    with open(config_path, encoding="utf-8") as stream:
        config = json.load(stream)
    secret = config["secret"]
    if not re.fullmatch(r"[A-Za-z0-9_.-]{32,256}", secret):
        raise ValueError("Invalid relay credential")
    sources = {}
    for entry in config["sources"]:
        url = entry["url"]
        parsed = urlsplit(url)
        if (
            len(url) > 4096 or not re.fullmatch(r"[\x21-\x7e]+", url) or
            parsed.scheme != "https" or parsed.netloc != parsed.hostname or parsed.fragment or
            not re.fullmatch(r"(?:[a-z0-9-]+\.)+[a-z0-9-]+", parsed.hostname or "") or
            parsed.hostname.endswith((".local", ".localhost"))
        ):
            raise ValueError("Invalid allowlist target")
        addresses = [ipaddress.IPv4Address(value) for value in entry["addresses"]]
        if not addresses or any(not address.is_global or address.is_multicast for address in addresses):
            raise ValueError("Allowlist requires public IPv4 addresses")
        digest = hashlib.sha256(url.encode("utf-8")).hexdigest()
        sources[digest] = (url, parsed.hostname, ",".join(str(address) for address in addresses))
    server = RelayServer(("127.0.0.1", config["port"]), RelayHandler)
    server.secret = secret.encode("ascii")
    server.sources = sources
    if os.getuid() == 0:
        # Only startup reads the root-only configuration.
        os.setgroups([])
        os.setgid(config["gid"])
        os.setuid(config["uid"])
    server.serve_forever()


if __name__ == "__main__":
    try:
        main(sys.argv[1])
    except (IndexError, KeyError, OSError, TypeError, ValueError):
        sys.exit("Subscription relay failed to start")
