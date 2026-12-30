#!/usr/bin/env python3
"""Actual offline browser proof of Discover and manually dated Travel planning.

Run a cached local Expo web export through Chromium. Uses the existing strict
local proxy, synthetic-only fixtures, no persistence of fashion data, no ambient
clock, notifications, providers, payment, real photo or account.
"""

import argparse
import json
import os
import re
import runpy
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

offline = runpy.run_path(str(Path(__file__).with_name("offline-ui-acceptance.py")))
QuietFiles = offline["QuietFiles"]
DenyProxy = offline["DenyProxy"]
TEST_INIT = offline["TEST_INIT"]


def check(browser, base, width, height, screenshot_dir):
    context = browser.new_context(
        viewport={"width": width, "height": height},
        accept_downloads=False,
        permissions=[],
        service_workers="block",
    )
    context.add_init_script(TEST_INIT)
    outbound, errors, local_requests, downloads, popups = [], [], [], [], []

    def gate(route):
        request = route.request
        if request.url.startswith(base + "/") and request.method == "GET":
            local_requests.append(urlsplit(request.url).path)
            route.continue_()
        else:
            outbound.append((request.method, request.url))
            route.abort()

    context.route("**/*", gate)
    page = context.new_page()
    page.set_default_timeout(7000)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("download", lambda download: downloads.append(download.suggested_filename))
    page.on("popup", lambda popup: popups.append(popup.url))

    def btn(name):
        return page.get_by_role("button", name=name, exact=True)

    def text(value, exact=True):
        return page.get_by_text(value, exact=exact)

    def fill(label, value):
        page.get_by_role("textbox", name=label, exact=True).fill(value)

    def tab(name):
        button = btn(name)
        button.focus()
        page.keyboard.press("Enter")
        expect(button).to_have_attribute("aria-pressed", "true")

    def route(name):
        button = page.get_by_role("button", name=re.compile(rf"^Open {re.escape(name)} screen"))
        button.focus()
        page.keyboard.press("Enter")
        btn(f"Open {name} screen (current)").wait_for()

    def save_event(day, occasion, temp="8", precipitation="rain"):
        fill("Travel day (YYYY-MM-DD)", day)
        fill("Travel occasion", occasion)
        fill("Travel manual temperature (°C)", temp)
        btn(f"Travel precipitation: {precipitation}").click()
        btn("Save travel event").click()

    try:
        page.goto(base + "/")
        text("mock · anon · Free").wait_for()
        route("Style")
        text("Blank/manual test closet").wait_for()
        btn("Load fictional sample").click()
        text("Fictional sample closet").wait_for()
        text("Cream knit · cream").first.wait_for()
        btn("Why this look?").first.click()
        text("Available, owned wardrobe items only", exact=False).first.wait_for()
        btn("Hide matching details").first.click()
        assert text("Available, owned wardrobe items only", exact=False).count() == 0
        tab("Discover")
        text("No style references yet. Add one below.").wait_for()
        fill("Reference title", "QA weekend board")
        fill("Optional creator label", "QA fictional star")
        fill("Optional culture label", "QA fictional culture")
        fill("Optional tradition label", "QA fictional tradition")
        expect(btn("Save reference")).to_be_disabled()
        fill("Reference colors (comma-separated)", "navy, navy")
        expect(btn("Save reference")).to_be_disabled()
        fill("Reference colors (comma-separated)", "navy, red")
        fill("Reference style traits (comma-separated)", "classic")
        fill("Reference occasions (comma-separated)", "dinner")
        btn("Reference category: Shoes").click()
        btn("Save reference").click()
        text("Reference look 1").wait_for()
        text("Matched entered traits:", exact=False).first.wait_for()
        text("Unmatched entered traits:", exact=False).first.wait_for()
        text("Black rain boots · black").first.wait_for()
        if screenshot_dir:
            text("Match an inspiration to owned looks").evaluate(
                "el => el.scrollIntoView({block: 'start'})"
            )
            page.screenshot(path=str(screenshot_dir / f"style-discover-{width}.png"))
        btn("Edit reference reference-1: QA weekend board").click()
        fill("Reference colors (comma-separated)", "red")
        fill("Reference style traits (comma-separated)", "")
        fill("Reference occasions (comma-separated)", "")
        btn("Reference category: Shoes").click()
        btn("Save reference").click()
        text("No matching reference look").wait_for()
        text("Unmatched entered traits: color: red").wait_for()
        btn("Remove reference reference-1: QA weekend board").click()
        text("No style references yet. Add one below.").wait_for()
        fill("Reference title", "QA session reset")
        fill("Reference colors (comma-separated)", "navy")
        btn("Save reference").click()
        text("Reference look 1").wait_for()
        tab("Today")
        fill("Manual temperature (°C)", "-35")
        tab("Discover")
        text("Check supported Today weather", exact=False).wait_for()
        assert text("Reference look 1").count() == 0
        tab("Today")
        fill("Manual temperature (°C)", "8")
        tab("Discover")
        text("Reference look 1").wait_for()
        tab("Travel")
        text("No travel events yet. Add one below.").wait_for()
        fill("Travel day (YYYY-MM-DD)", "2027-02-30")
        expect(btn("Save travel event")).to_be_disabled()
        fill("Travel day (YYYY-MM-DD)", "2027-02-01")
        fill("Travel manual temperature (°C)", "-35")
        expect(btn("Save travel event")).to_be_disabled()
        save_event("2027-02-01", "Dinner")
        text("6 unique pieces · 1 of 1 events matched").wait_for()
        save_event("2027-02-01", "Everyday")
        text("6 unique pieces · 1 of 2 events matched").wait_for()
        text("No matching look selected").wait_for()
        btn("Rewear garments: Allow reuse").click()
        text("6 unique pieces · 2 of 2 events matched").wait_for()
        if screenshot_dir:
            text("Suggested packing list").evaluate("el => el.scrollIntoView({block: 'start'})")
            page.screenshot(path=str(screenshot_dir / f"style-travel-{width}.png"))
        btn("Edit travel event event-2: 2027-02-01 · Everyday").click()
        fill("Travel occasion", "Formal dinner")
        fill("Travel dress code", "formal")
        btn("Save travel event").click()
        text("6 unique pieces · 1 of 2 events matched").wait_for()
        btn("Remove travel event event-2: 2027-02-01 · Formal dinner").click()
        text("6 unique pieces · 1 of 1 events matched").wait_for()
        tab("My Wardrobe")
        btn("Mark unavailable: Black rain boots").click()
        tab("Travel")
        text("0 unique pieces · 0 of 1 events matched").wait_for()
        text("No matching look selected").wait_for()

        btn("Start blank test").click()
        text("Blank/manual test closet").wait_for()
        tab("Discover")
        text("No style references yet. Add one below.").wait_for()
        tab("Travel")
        text("No travel events yet. Add one below.").wait_for()
        expect(btn("Rewear garments: No reuse")).to_have_attribute("aria-pressed", "true")
        route("Capture")
        route("Style")
        text("Blank/manual test closet").wait_for()
        persisted = page.evaluate("JSON.stringify(localStorage)")
        for marker in (
            "2027-02-01", "QA fictional star", "QA fictional tradition", "QA session reset"
        ):
            assert marker not in persisted
        assert page.evaluate("document.documentElement.scrollWidth === innerWidth")
        activity = page.evaluate("window.__offlineQA")
        assert not any(activity.values()), activity
        assert not any("LiveCameraBoundary-" in path for path in local_requests)
        assert not (outbound or errors or downloads or popups)
        return {
            "viewport": width,
            "metadata_board_and_expanded_reason": "PASS",
            "discover_own_traits_add_match_edit_remove_context_reset": "PASS",
            "travel_date_weather_validation": "PASS",
            "travel_multiple_events_rewear_capsule": "PASS",
            "travel_edit_remove_availability": "PASS",
            "session_reset_no_storage": "PASS",
            "camera_and_os_activity": activity,
            "outbound": outbound,
            "errors": errors,
            "downloads": downloads,
            "popups": popups,
        }
    except Exception:
        print(
            json.dumps(
                {
                    "viewport": width,
                    "body": page.locator("body").inner_text()[:4000],
                    "outbound": outbound,
                    "errors": errors,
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
    parser.add_argument("--dist", required=True, type=Path)
    parser.add_argument(
        "--chromium-executable", default=os.getenv("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    )
    parser.add_argument("--screenshots-dir", type=Path)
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
            opts = {"executable_path": args.chromium_executable} if args.chromium_executable else {}
            browser = pw.chromium.launch(
                headless=True,
                **opts,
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
            "style_discover_travel_offline_browser": "BLOCKED" if proxy.attempts else "PASS",
        }
        print(json.dumps(report, indent=2))
        return 1 if proxy.attempts else 0
    finally:
        for server in (files, proxy):
            server.shutdown()
            server.server_close()
        for worker in workers:
            worker.join()


if __name__ == "__main__":
    raise SystemExit(main())
