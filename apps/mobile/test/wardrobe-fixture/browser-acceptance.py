#!/usr/bin/env python3
"""Exercise the dedicated synthetic wardrobe UI against actual scoped local HTTP/SQLite.

Run only the special fixture web export, never the ordinary application bundle.
The test creates temporary synthetic owners, blocks every non-local request, and
does not use the user's browser/profile, simulator, account, photos or services.
"""
import argparse
import json
import os
import runpy
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from urllib.parse import urlsplit
from uuid import UUID

from playwright.sync_api import sync_playwright

from apps.api.fixtures.personal_wardrobe import PersonalWardrobeFixture
from apps.api.fixtures.personal_wardrobe_browser import serve_browser_fixture

offline = runpy.run_path(str(Path(__file__).parents[1] / "offline-ui-acceptance.py"))
TEST_INIT = offline["TEST_INIT"]
PREFIX = "/__wardrobe_fixture"


class FixtureOnlyProxy(BaseHTTPRequestHandler):
    """Chromium may ignore loopback bypass. Relay only the active synthetic origin.

    Never forward a caller-controlled host, use a proxy from the environment,
    follow a redirect, or allow CONNECT. The actual fixture HTTP listener still
    receives the exact scoped API request and independently validates it.
    """
    def setup(self):
        self.request.settimeout(3)
        super().setup()

    def log_message(self, *_):
        pass

    def reject(self):
        self.server.attempts.append((self.command, self.path))
        self.send_error(403, "No external access in fixture browser")

    def forward(self):
        parsed = urlsplit(self.path)
        origin = self.server.fixture_origin
        target = urlsplit(origin)
        if (
            not origin or parsed.scheme != "http" or parsed.netloc != target.netloc
            or target.hostname != "127.0.0.1" or not target.port
            or parsed.query or parsed.fragment or not parsed.path.startswith("/")
            or self.path != origin + parsed.path
        ):
            return self.reject()
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length < 0 or length > 65536 or self.headers.get("Transfer-Encoding"):
                return self.reject()
            body = self.rfile.read(length) if length else None
            headers = {"Host": target.netloc}
            for name in ("Content-Type", "Origin", "X-Fixture-View-Epoch"):
                if self.headers.get(name) is not None:
                    headers[name] = self.headers[name]
            conn = HTTPConnection("127.0.0.1", target.port, timeout=8)
            try:
                conn.request(self.command, parsed.path, body=body, headers=headers)
                response = conn.getresponse()
                data = response.read(16 * 1024 * 1024 + 1)
                if len(data) > 16 * 1024 * 1024:
                    return self.reject()
                self.send_response(response.status)
                for name in ("Content-Type", "Cache-Control", "X-Content-Type-Options",
                             "X-Fixture-View-Epoch"):
                    if response.getheader(name) is not None:
                        self.send_header(name, response.getheader(name))
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            finally:
                conn.close()
        except (ValueError, OSError):
            self.send_error(502, "Fixture relay unavailable")

    do_GET = do_POST = do_PUT = do_DELETE = forward
    do_CONNECT = do_HEAD = do_OPTIONS = do_PATCH = reject


def open_page(browser, proxy, endpoint, width, height, inject=True, invalid_epoch=False):
    proxy.fixture_origin = endpoint.base_url
    context = browser.new_context(
        viewport={"width": width, "height": height}, accept_downloads=False,
        permissions=[], service_workers="block",
    )
    context.add_init_script(TEST_INIT)
    if inject:
        injected = "not-a-view-epoch" if invalid_epoch else endpoint.epoch
        context.add_init_script(
            f"window.__wardrobeFixtureEpoch = {json.dumps(injected)};"
        )
    calls, blocked, errors, downloads, popups = [], [], [], [], []

    def gate(route):
        request = route.request
        parsed = urlsplit(request.url)
        if request.url.startswith(endpoint.base_url + "/"):
            if parsed.path.startswith(PREFIX + "/"):
                # Test capability and listener instance must remain inside relay.
                assert request.headers.get("x-fixture-view-epoch") == endpoint.epoch
                assert not any(
                    key.startswith("x-fixture-") and key != "x-fixture-view-epoch"
                    for key in request.headers
                )
                calls.append((request.method, parsed.path))
                route.continue_()
            elif request.method == "GET":
                route.continue_()
            else:
                blocked.append((request.method, parsed.path))
                route.abort()
        else:
            blocked.append((request.method, parsed.netloc))
            route.abort()

    context.route("**/*", gate)
    page = context.new_page()
    page.set_default_timeout(8000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("download", lambda download: downloads.append(download.suggested_filename))
    page.on("popup", lambda popup: popups.append(popup.url))
    page.goto(endpoint.base_url + "/")
    return context, page, calls, blocked, errors, downloads, popups


def button(page, name):
    return page.get_by_role("button", name=name, exact=True)


def text(page, value, exact=True):
    return page.get_by_text(value, exact=exact)


def click(page, name):
    control = button(page, name)
    control.focus()
    page.keyboard.press("Enter")


def loaded(page):
    text(page, "Fictional workspace restored from the scoped HTTP fixture.").wait_for()


def confirmed(page):
    text(page, "Fixture change confirmed by fresh HTTP readback.").wait_for()


def verify_fences(page, blocked, errors, downloads, popups):
    assert not (blocked or errors or downloads or popups)
    assert not any(page.evaluate("window.__offlineQA").values())
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), page.evaluate(
        "({width:innerWidth,scroll:document.documentElement.scrollWidth})"
    )
    assert page.evaluate("localStorage.length === 0 && sessionStorage.length === 0")


def check(browser, proxy, dist, width, height, screenshot_dir):
    with TemporaryDirectory(prefix="snaplist-wardrobe-ui-") as temp:
        with PersonalWardrobeFixture.create(Path(temp)) as repo:
            fixture_path = repo.fixture_path
            owner = repo.create_owner()
            other = repo.create_owner()
            with serve_browser_fixture(repo, owner, dist) as endpoint:
                # Missing or malformed public view epoch must not load or call.
                for inject, invalid_epoch in ((False, False), (True, True)):
                    ctx, page, calls, blocked, errors, downloads, popups = open_page(
                        browser, proxy, endpoint, width, height,
                        inject=inject, invalid_epoch=invalid_epoch,
                    )
                    try:
                        text(page, "Fixture workspace unavailable.", exact=False).wait_for()
                        assert not calls
                        verify_fences(page, blocked, errors, downloads, popups)
                    except Exception:
                        print(json.dumps({"fixture_gate_body": page.locator("body").inner_text(),
                                          "errors": errors, "blocked": blocked}, indent=2))
                        raise
                    finally:
                        ctx.close()

                ctx, page, calls, blocked, errors, downloads, popups = open_page(
                    browser, proxy, endpoint, width, height
                )
                try:
                    text(page, "Fictional wardrobe workspace").wait_for()
                    text(page, "Workspace not loaded. No stored record is shown.").wait_for()
                    assert not calls
                    click(page, "Load current fictional workspace")
                    loaded(page)
                    text(page, "0 saved fixture pieces · 0 available").wait_for()
                    text(page, "No profile stored.").wait_for()
                    click(page, "Save generated profile")
                    confirmed(page)
                    text(page, "Server profile revision: 1").wait_for()
                    for name, count in (
                        ("Fixture cream top", 1), ("Fixture navy trousers", 2),
                        ("Fixture black shoes", 3),
                    ):
                        click(page, f"Create {name}")
                        confirmed(page)
                        text(page, f"{count} saved fixture pieces · {count} available").wait_for()
                    text(page, "Restored look 1").wait_for()
                    text(page, "Fixture cream top · cream").wait_for()
                    first = repo.list_wardrobe(owner)
                    assert first["wardrobeRevision"] == 3 and len(first["items"]) == 3
                    top = next(item for item in first["items"] if item["category"] == "top")
                    # Browser reload has no local state; explicit HTTP read restores exact rows.
                    page.reload()
                    text(page, "Workspace not loaded. No stored record is shown.").wait_for()
                    assert text(page, "Restored look 1").count() == 0
                    click(page, "Load current fictional workspace")
                    loaded(page)
                    text(page, "3 saved fixture pieces · 3 available").wait_for()
                    text(page, "Restored look 1").wait_for()
                    assert repo.list_wardrobe(owner) == first
                    click(page, "Edit generated color: Fixture cream top")
                    confirmed(page)
                    text(page, "Fixture cream top · olive").wait_for()
                    current = repo.list_wardrobe(owner)
                    edited = next(item for item in current["items"] if item["category"] == "top")
                    assert edited["id"] == top["id"] and edited["revision"] == top["revision"] + 1
                    assert edited["color"] == "olive"
                    click(page, "Mark unavailable: Fixture cream top")
                    confirmed(page)
                    text(page, "No complete matching look from saved available pieces.").wait_for()
                    click(page, "Mark available: Fixture cream top")
                    confirmed(page)
                    text(page, "Restored look 1").wait_for()
                    if screenshot_dir:
                        text(page, "Looks from restored owned records").evaluate(
                            "el => el.scrollIntoView({block: 'start'})"
                        )
                        page.screenshot(path=str(screenshot_dir / f"fixture-wardrobe-{width}.png"))
                    click(page, "Delete Fixture navy trousers")
                    confirmed(page)
                    text(page, "2 saved fixture pieces · 2 available").wait_for()
                    text(page, "No complete matching look from saved available pieces.").wait_for()
                    exported = repo.export_owner(owner)
                    assert len(exported["tombstones"]) == 1 and len(exported["items"]) == 2
                    # Conflict caused by a synthetic concurrent fixture mutation. The UI's
                    # old revision cannot update; it clears the stale visible snapshot.
                    before = repo.list_wardrobe(owner)
                    item = next(row for row in before["items"] if row["category"] == "top")
                    payload = {key: value for key, value in item.items()
                               if key not in ("id", "revision")}
                    payload["color"] = "navy"
                    repo.update_item(owner, UUID(item["id"]), payload,
                                     expected_wardrobe_revision=before["wardrobeRevision"],
                                     expected_item_revision=item["revision"])
                    click(page, "Edit generated color: Fixture cream top")
                    text(page, "Current workspace is unavailable (conflict).",
                         exact=False).wait_for()
                    assert text(page, "Fixture cream top").count() == 0
                    click(page, "Load current fictional workspace")
                    loaded(page)
                    text(page, "top · navy · Available").wait_for()
                    click(page, "Clear generated profile")
                    confirmed(page)
                    text(page, "No profile stored.").wait_for()
                    page.reload()
                    click(page, "Load current fictional workspace")
                    loaded(page)
                    text(page, "2 saved fixture pieces · 2 available").wait_for()
                    text(page, "No profile stored.").wait_for()

                    # Rotated capability invalidates the old relay scope. No stale rows
                    # survive a failed explicit read; no write or cross-owner fallback.
                    repo.rotate_session(owner)
                    click(page, "Load current fictional workspace")
                    text(page, "Current workspace is unavailable (stale).", exact=False).wait_for()
                    assert text(page, "Fixture cream top").count() == 0
                    verify_fences(page, blocked, errors, downloads, popups)
                    methods = {method for method, _ in calls}
                    assert {"GET", "POST", "PUT", "DELETE"}.issubset(methods), methods
                except Exception:
                    print(json.dumps({"body": page.locator("body").inner_text()[:4000],
                                      "requests": calls, "errors": errors,
                                      "blocked": blocked}, indent=2))
                    raise
                finally:
                    ctx.close()
            with serve_browser_fixture(repo, other, dist) as endpoint:
                ctx, page, other_calls, blocked, errors, downloads, popups = open_page(
                    browser, proxy, endpoint, width, height
                )
                try:
                    click(page, "Load current fictional workspace")
                    loaded(page)
                    text(page, "0 saved fixture pieces · 0 available").wait_for()
                    text(page, "No profile stored.").wait_for()
                    assert text(page, "Fixture cream top").count() == 0
                    assert repo.list_wardrobe(other) == {"wardrobeRevision": 0, "items": []}
                    assert other_calls
                    verify_fences(page, blocked, errors, downloads, popups)
                finally:
                    ctx.close()
        assert not fixture_path.exists()
    return {
        "viewport": width,
        "explicit_fixture_gate": "PASS",
        "actual_http_crud_readback_reload": "PASS",
        "restored_owned_outfit_and_availability": "PASS",
        "conflict_clears_snapshot_and_scope_rotation": "PASS",
        "separate_owner_empty_and_fixture_cleanup": "PASS",
        "no_real_provider_or_browser_persistence": "PASS",
        "local_fixture_requests": len(calls) + len(other_calls),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", required=True, type=Path)
    parser.add_argument(
        "--chromium-executable", default=os.getenv("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    )
    parser.add_argument("--screenshots-dir", type=Path)
    args = parser.parse_args()
    dist = args.dist.resolve(strict=True)
    if not (dist / "index.html").is_file():
        raise SystemExit("Build the isolated fixture web export first.")
    if args.screenshots_dir:
        args.screenshots_dir.mkdir(parents=True, exist_ok=True)
    proxy = ThreadingHTTPServer(("127.0.0.1", 0), FixtureOnlyProxy)
    proxy.fixture_origin = ""
    proxy.attempts = []
    worker = Thread(target=proxy.serve_forever, daemon=True)
    worker.start()
    try:
        with sync_playwright() as pw:
            opts = {"executable_path": args.chromium_executable} if args.chromium_executable else {}
            browser = pw.chromium.launch(
                headless=True, **opts,
                proxy={"server": f"http://127.0.0.1:{proxy.server_port}", "bypass": "127.0.0.1"},
                args=["--disable-background-networking",
                      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
            )
            try:
                results = [check(browser, proxy, dist, w, h, args.screenshots_dir)
                           for w, h in ((1280, 900), (390, 844))]
            finally:
                browser.close()
        assert not proxy.attempts, proxy.attempts
        print(json.dumps({"results": results, "external_proxy_attempts": proxy.attempts,
                          "wardrobe_fixture_browser": "PASS"}, indent=2))
        return 0
    finally:
        proxy.shutdown()
        proxy.server_close()
        worker.join()


if __name__ == "__main__":
    raise SystemExit(main())
