#!/usr/bin/env python3
"""Actual built Expo web UI, synthetic-only, with strict local network isolation.

Requires existing Python Playwright and installed Chromium. No dependency
install, provider, device camera, actual account, clipboard or marketplace.
Default exit 1 if the UI attempts outbound traffic or known offline/a11y
gaps remain, even if the mock presentation journey itself succeeds.
"""

import argparse
import csv
import io
import json
import os
import re
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

from playwright.sync_api import sync_playwright


class QuietFiles(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


class DenyProxy(SimpleHTTPRequestHandler):
    """Network destination for every non-loopback browser request; never forwards."""

    def reject(self):
        self.server.attempts.append((self.command, self.path))
        self.send_error(403, "Offline acceptance: no outbound access")

    # Some Chromium/Playwright versions still send the exact local origin
    # through the configured proxy despite bypass. Serve that one origin's
    # static files locally; never open a connection or relay any request.
    def do_GET(self):
        parsed = urlsplit(self.path)
        if parsed.scheme == "http" and parsed.netloc == self.server.local_origin:
            self.path = parsed.path or "/"
            return super().do_GET()
        return self.reject()

    do_CONNECT = do_POST = do_HEAD = do_OPTIONS = do_PUT = do_PATCH = do_DELETE = reject

    def log_message(self, *_):
        pass


TEST_INIT = """
window.__offlineQA = { cameraCalls: 0, workerCalls: 0, clipboardCalls: 0, shareCalls: 0 };
if (window.Worker) {
  window.Worker = new Proxy(window.Worker, {
    construct(target, args) {
      window.__offlineQA.workerCalls++;
      return Reflect.construct(target, args);
    }
  });
}
if (navigator.mediaDevices) {
  Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
    configurable: true, value: async () => {
      window.__offlineQA.cameraCalls++;
      throw new DOMException("Offline QA does not allow a real camera", "NotAllowedError");
    }
  });
}
Object.defineProperty(navigator, "clipboard", {
  configurable: true, value: { writeText: async () => {
    window.__offlineQA.clipboardCalls++;
    throw new Error("Offline QA does not allow writing clipboard");
  } }
});
Object.defineProperty(navigator, "share", {
  configurable: true, value: async () => {
    window.__offlineQA.shareCalls++;
    throw new Error("Offline QA does not allow OS sharing");
  }
});
"""


def check(browser, base, width, height, screenshot_dir):
    context = browser.new_context(
        viewport={"width": width, "height": height},
        accept_downloads=False,
        permissions=[],
        service_workers="block",
    )
    context.add_init_script(TEST_INIT)
    outbound, page_errors, downloads, local_requests = [], [], [], []

    def gate(route):
        if route.request.url.startswith(base + "/"):
            local_requests.append(urlsplit(route.request.url).path)
            route.continue_()
        else:
            outbound.append(route.request.url)
            route.abort()

    context.route("**/*", gate)
    page = context.new_page()
    page.set_default_timeout(7000)
    page.on("pageerror", lambda error: page_errors.append(str(error)))
    page.on("download", lambda download: downloads.append(download.suggested_filename))

    def drafts():
        return page.evaluate("JSON.parse(localStorage.getItem('snaplist.drafts.v1') || '[]')")

    def ready(items):
        return [
            item for item in items if item["status"] == "done" and not item.get("blocked_by_quota")
        ]

    def click_tab(text):
        nav = page.get_by_role("button", name=re.compile(rf"^Open {re.escape(text)} screen"))
        nav.focus()
        page.keyboard.press("Enter")
        page.get_by_role("button", name=f"Open {text} screen (current)", exact=True).wait_for()

    def item_radio(index):
        return page.get_by_role("radio", name=re.compile(rf"^Select item {index}: "))

    def assert_demo_count(used):
        page.get_by_text(
            f"Local demo exports: {used} of 3 used. Simulation only.", exact=True
        ).wait_for()

    def capture():
        previous = len(drafts())
        shutter = page.get_by_role("button", name="Capture sample item", exact=True)
        shutter.focus()
        page.keyboard.press("Enter")
        page.wait_for_function(
            """previous => {
          const items = JSON.parse(localStorage.getItem('snaplist.drafts.v1') || '[]');
          const top = items[0];
          return items.length === previous + 1 && top &&
            (top.blocked_by_quota || top.status === 'failed' ||
             (top.status === 'done' && top.attributes));
        }""",
            arg=previous,
        )

    def preview_row():
        raw = page.get_by_text("Title,Description,", exact=False).inner_text()
        rows = list(csv.reader(io.StringIO(raw)))
        assert len(rows) == 2, rows
        return dict(zip(rows[0], rows[1], strict=True))

    try:
        page.goto(base + "/")
        page.get_by_text("mock · anon · Free", exact=True).wait_for()
        page.get_by_text("Web mock mode: Capture adds a sample item only.", exact=False).wait_for()
        assert drafts() == [], "Profile must be fresh and synthetic"
        page.get_by_role("button", name="Open Capture screen (current)", exact=True).wait_for()
        page.get_by_role("button", name="Capture sample item", exact=True).wait_for()
        # Capture uses actual built-in mock flow. Failed simulations are allowed:
        # they are deterministic per randomly generated local item ID, so a
        # bounded retry captures new fictional items, not a real photo.
        for _ in range(16):
            if len(ready(drafts())) >= 3:
                break
            capture()
        assert len(ready(drafts())) == 3, "Mock failed to create 3 completed demo items"
        for item in drafts():
            assert not item.get("source_uri") and not item.get("photo_sha256")
            if item["status"] == "done":
                assert item["attributes"]["model_version"] == "vlm:mock:1.0"
        page.get_by_text("Ready (demo)", exact=False).first.wait_for()

        # Three completed items reach the demo capture limit. Next sample
        # remains saved in local draft storage without processing.
        capture()
        page.get_by_text("You've reached your item limit", exact=True).wait_for()
        assert sum(bool(item.get("blocked_by_quota")) for item in drafts()) == 1
        assert len(ready(drafts())) == 3
        page.get_by_text("Maybe later", exact=True).click()

        # The direct Export tab must not silently select one of several items.
        click_tab("Export")
        page.get_by_text("Choose the item you want to export.", exact=True).wait_for()
        assert page.get_by_role("button", name="Simulate CSV export").is_disabled()
        page.get_by_text("Demo preview only.", exact=False).wait_for()
        assert_demo_count(0)
        item_group = page.get_by_role("radiogroup", name="Item to export")
        assert item_group.get_by_role("radio").count() == 3
        assert item_group.get_by_role("radio", checked=True).count() == 0
        assert item_radio(1).get_attribute("tabindex") == "0"
        assert item_radio(2).get_attribute("tabindex") == "-1"
        click_tab("Review")
        review_buttons = page.get_by_role("button", name="Export the item you are reviewing")
        assert review_buttons.count() == 3
        assert page.get_by_text("Original placeholder", exact=True).count() == 3
        assert page.get_by_text("Prettified placeholder", exact=True).count() == 3
        assert (
            page.get_by_role("img", name="Original image placeholder, color swatch only").count()
            == 3
        )
        assert (
            page.get_by_role("img", name="Prettified image placeholder, color swatch only").count()
            == 3
        )
        assert (
            page.get_by_text(
                "Demo color swatches only. No photo or generated image is shown.", exact=True
            ).count()
            == 3
        )
        original_ready = ready(drafts())
        target = original_ready[1]  # deliberately not item 1
        review_buttons.nth(1).click()  # genuine UI navigation, not state injection
        page.get_by_text("CSV preview", exact=True).wait_for()
        row = preview_row()
        expected_title = "{} {}".format(
            target["attributes"]["colors"][0], target["attributes"]["category"]
        )
        assert row["Title"] == expected_title
        assert row["Category"] == target["attributes"]["category"]
        assert row["Condition"] == target["attributes"]["condition"]
        assert item_radio(2).get_attribute("aria-checked") == "true"
        assert item_radio(1).get_attribute("aria-checked") == "false"
        assert item_radio(3).get_attribute("aria-checked") == "false"
        assert item_radio(2).get_attribute("tabindex") == "0"
        assert item_radio(1).get_attribute("tabindex") == "-1"
        marketplace_group = page.get_by_role("radiogroup", name="Marketplace")
        ebay = marketplace_group.get_by_role("radio", name="eBay")
        poshmark = marketplace_group.get_by_role("radio", name="Poshmark")
        assert ebay.get_attribute("aria-checked") == "true"
        assert ebay.get_attribute("tabindex") == "0"
        assert poshmark.get_attribute("tabindex") == "-1"
        poshmark.focus()
        page.keyboard.press("Space")
        assert poshmark.get_attribute("aria-checked") == "true"
        assert ebay.get_attribute("aria-checked") == "false"
        ebay.focus()
        page.keyboard.press("Enter")
        assert ebay.get_attribute("aria-checked") == "true"
        assert poshmark.get_attribute("aria-checked") == "false"
        page.keyboard.press("ArrowRight")
        assert poshmark.get_attribute("aria-checked") == "true"
        assert poshmark.evaluate("e => document.activeElement === e")
        page.keyboard.press("ArrowLeft")
        assert ebay.get_attribute("aria-checked") == "true"
        assert ebay.evaluate("e => document.activeElement === e")
        item_radio(1).focus()
        page.keyboard.press("Space")
        assert item_radio(1).get_attribute("aria-checked") == "true"
        assert item_radio(2).get_attribute("aria-checked") == "false"
        item_radio(2).focus()
        page.keyboard.press("Enter")
        assert item_radio(2).get_attribute("aria-checked") == "true"
        page.keyboard.press("ArrowRight")
        assert item_radio(3).get_attribute("aria-checked") == "true"
        page.keyboard.press("ArrowLeft")
        assert item_radio(2).get_attribute("aria-checked") == "true"
        assert item_radio(2).evaluate("e => document.activeElement === e")
        assert preview_row()["Title"] == expected_title

        # Use an actual keyboard action for the already accessible export CTA.
        button = page.get_by_role("button", name="Simulate CSV export")
        button.focus()
        page.keyboard.press("Enter")
        page.get_by_role("button", name="Demo complete. Simulate again").wait_for()
        page.get_by_text("No real file is written in mock mode", exact=False).wait_for()
        assert_demo_count(1)
        if screenshot_dir:
            page.screenshot(path=str(screenshot_dir / f"mock-export-{width}.png"))
        assert not downloads
        assert page.evaluate(
            "window.__offlineQA.clipboardCalls === 0 && window.__offlineQA.shareCalls === 0"
        )
        no_horizontal_overflow = page.evaluate(
            "document.documentElement.scrollWidth === innerWidth"
        )

        # Local demo quota persists across screen remount and browser reload.
        for used in (2, 3):
            page.get_by_role("button", name="Demo complete. Simulate again").click()
            page.get_by_role("button", name="Demo complete. Simulate again").wait_for()
            assert_demo_count(used)
        page.get_by_role("button", name="Demo complete. Simulate again").click()
        page.get_by_text("You've reached your export limit", exact=True).wait_for()
        page.get_by_text(
            "Demo limit only. No payment or subscription is created.", exact=True
        ).wait_for()
        assert_demo_count(3)
        assert page.get_by_role("button", name="Demo complete. Simulate again").count() == 0
        page.get_by_text("Maybe later", exact=True).click()
        click_tab("Drafts")
        page.get_by_text("1 quota-blocked", exact=True).wait_for()
        click_tab("Export")
        assert_demo_count(3)
        item_radio(2).click()
        page.get_by_role("button", name="Simulate CSV export").click()
        page.get_by_text("You've reached your export limit", exact=True).wait_for()
        assert_demo_count(3)
        assert page.get_by_role("button", name="Demo complete. Simulate again").count() == 0
        assert page.evaluate(
            "window.__offlineQA.clipboardCalls === 0 && window.__offlineQA.shareCalls === 0"
        )
        assert not downloads
        click_tab("Drafts")
        before = drafts()
        first_camera_activity = page.evaluate(
            "({camera: window.__offlineQA.cameraCalls, worker: window.__offlineQA.workerCalls})"
        )
        page.reload()
        page.get_by_text("mock · anon · Free", exact=True).wait_for()
        click_tab("Drafts")
        page.get_by_text("1 quota-blocked", exact=True).wait_for()
        assert {i["item_id"] for i in drafts()} == {i["item_id"] for i in before}
        assert len(ready(drafts())) == 3
        click_tab("Export")
        assert_demo_count(3)
        item_radio(2).click()
        page.get_by_role("button", name="Simulate CSV export").click()
        page.get_by_text("You've reached your export limit", exact=True).wait_for()
        assert_demo_count(3)
        assert page.get_by_role("button", name="Demo complete. Simulate again").count() == 0
        assert page.evaluate(
            "window.__offlineQA.clipboardCalls === 0 && window.__offlineQA.shareCalls === 0"
        )
        assert not downloads

        second_camera_activity = page.evaluate(
            "({camera: window.__offlineQA.cameraCalls, worker: window.__offlineQA.workerCalls})"
        )
        camera_activity = {
            key: first_camera_activity[key] + second_camera_activity[key]
            for key in ("camera", "worker")
        }
        known_errors = [
            error for error in page_errors if "jsQR.min.js" in error and "importScripts" in error
        ]
        unexpected_errors = [error for error in page_errors if error not in known_errors]
        assert not unexpected_errors, unexpected_errors
        gaps = []
        if known_errors:
            gaps.append(
                "Expo Camera web QR worker attempts an external CDN load in mock mode; blocked."
            )
        camera_chunk_requests = [path for path in local_requests if "LiveCameraBoundary-" in path]
        if any(camera_activity.values()) or camera_chunk_requests:
            gaps.append(
                "Explicit web mock mode loaded the live camera chunk, evaluated a worker "
                "or requested camera access."
            )
        if not no_horizontal_overflow:
            gaps.append("Page has horizontal overflow at this viewport.")
        return {
            "viewport": width,
            "mock_journey": "PASS",
            "draft_persistence": "PASS",
            "keyboard_navigation_and_export": "PASS",
            "selected_radio_states": "PASS",
            "placeholder_labels": "PASS",
            "persistent_demo_cap": "PASS",
            "gaps": gaps,
            "app_outbound_blocked": outbound,
            "blocked_worker_errors": len(known_errors),
            "camera_activity": camera_activity,
            "live_camera_chunk_requests": camera_chunk_requests,
            "offline_camera_boundary": "PASS"
            if not (
                outbound or page_errors or any(camera_activity.values()) or camera_chunk_requests
            )
            else "BLOCKED",
            "download_or_os_delivery": False,
        }
    except Exception:
        print(
            json.dumps(
                {
                    "viewport": width,
                    "body": page.locator("body").inner_text()[:2000],
                    "errors": page_errors,
                    "blocked": outbound,
                },
                indent=2,
            ),
            flush=True,
        )
        raise
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dist", required=True, type=Path, help="Local Expo web export directory")
    parser.add_argument(
        "--chromium-executable", default=os.getenv("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    )
    parser.add_argument(
        "--screenshots-dir", type=Path, help="Optional private local screenshot destination"
    )
    args = parser.parse_args()
    if not (args.dist / "index.html").is_file():
        raise SystemExit("Build the local offline Expo web export first.")
    if args.screenshots_dir:
        args.screenshots_dir.mkdir(parents=True, exist_ok=True)
    files = ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietFiles, directory=str(args.dist)))
    proxy = ThreadingHTTPServer(("127.0.0.1", 0), partial(DenyProxy, directory=str(args.dist)))
    proxy.local_origin = f"127.0.0.1:{files.server_port}"
    proxy.attempts = []
    workers = [Thread(target=server.serve_forever, daemon=True) for server in (files, proxy)]
    for worker in workers:
        worker.start()
    base = f"http://127.0.0.1:{files.server_port}"
    try:
        with sync_playwright() as pw:
            browsers = (
                {"executable_path": args.chromium_executable} if args.chromium_executable else {}
            )
            browser = pw.chromium.launch(
                headless=True,
                **browsers,
                proxy={"server": f"http://127.0.0.1:{proxy.server_port}", "bypass": "127.0.0.1"},
                args=[
                    "--disable-background-networking",
                    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
                ],
            )
            try:
                results = [
                    check(browser, base, width, height, args.screenshots_dir)
                    for width, height in [(1280, 900), (390, 844)]
                ]
            finally:
                browser.close()
        report = {
            "results": results,
            "external_proxy_attempts_blocked": proxy.attempts,
            "offline_camera_boundary": "PASS"
            if not proxy.attempts
            and all(row["offline_camera_boundary"] == "PASS" for row in results)
            else "BLOCKED",
            "strict_offline_release": "BLOCKED"
            if proxy.attempts or any(row["gaps"] or row["app_outbound_blocked"] for row in results)
            else "PASS",
        }
        print(json.dumps(report, indent=2))
        return 1 if report["strict_offline_release"] != "PASS" else 0
    finally:
        for server in (files, proxy):
            server.shutdown()
            server.server_close()
        for worker in workers:
            worker.join()


if __name__ == "__main__":
    raise SystemExit(main())
