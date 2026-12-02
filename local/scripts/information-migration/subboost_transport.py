"""Small HTTPS client for the migration and collector. Never forward credentials on redirects."""

import json
import time
import urllib.error
import urllib.parse
import urllib.request

MAX_JSON_BYTES = 2 * 1024 * 1024


class MigrationError(Exception):
    """Error messages contain operation names and statuses only."""


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request(url, method, *, body=None, headers=None, retry=False):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    fields = dict(headers or {})
    payload = None
    if body is not None:
        payload = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        fields["Content-Type"] = "application/json"
    req = urllib.request.Request(url, method=method, data=payload, headers=fields)
    attempts = 3 if retry else 1
    for attempt in range(attempts):
        try:
            with opener.open(req, timeout=18) as response:
                if response.status not in (200, 201, 204):
                    raise MigrationError(f"http_{response.status}")
                data = response.read(MAX_JSON_BYTES + 1)
                if len(data) > MAX_JSON_BYTES:
                    raise MigrationError("response_too_large")
                return data, response.headers
        except urllib.error.HTTPError as error:
            status = error.code
            error.close()
            if not retry or (status != 429 and status < 500) or attempt + 1 == attempts:
                raise MigrationError(f"http_{status}") from None
        except (OSError, TimeoutError, urllib.error.URLError):
            if attempt + 1 == attempts:
                raise MigrationError("connection_failed") from None
        time.sleep(2 ** (attempt + 1))
    raise MigrationError("connection_failed")


def split_url(value, *, loopback=False):
    if not isinstance(value, str) or value != value.strip() or any(ord(c) <= 32 for c in value):
        raise MigrationError("invalid_url")
    try:
        url = urllib.parse.urlsplit(value)
        url.port  # Validate malformed/out-of-range ports.
    except ValueError:
        raise MigrationError("invalid_url") from None
    local_http = loopback and url.scheme == "http" and url.hostname in {"127.0.0.1", "::1", "localhost"}
    if (url.scheme != "https" and not local_http) or not url.hostname or url.username or url.password or url.fragment:
        raise MigrationError("invalid_url")
    return url


def origin(value, *, loopback=False):
    url = split_url(value, loopback=loopback)
    if url.path not in ("", "/") or url.query:
        raise MigrationError("invalid_origin")
    return f"{url.scheme}://{url.netloc}"


def json_body(data):
    try:
        return json.loads(data)
    except (UnicodeError, ValueError):
        raise MigrationError("invalid_json_response") from None
