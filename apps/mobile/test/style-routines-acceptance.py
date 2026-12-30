#!/usr/bin/env python3
"""Separate actual offline browser proof of explicit wear logs and manual shopping cadence.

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

    def date(value):
        fill("Review as-of day (YYYY-MM-DD)", value)

    def due(value):
        text(f"Review due: {value}").wait_for()
        btn("Mark due review reviewed").wait_for()
        btn("Dismiss due review").wait_for()

    def no_due_actions():
        assert btn("Mark due review reviewed").count() == 0
        assert btn("Dismiss due review").count() == 0

    def choose_cadence(value, first=None):
        btn(f"Review cadence: {value}").click()
        if first is not None:
            fill("First review day (YYYY-MM-DD)", first)
        btn("Apply review cadence").click()
        text(f"Active review cadence: {value}").wait_for()

    try:
        page.goto(base + "/")
        text("mock · anon · Free").wait_for()
        route("Style")
        text("Blank/manual test closet").wait_for()
        btn("Load fictional sample").click()
        text("Fictional sample closet").wait_for()
        btn("Choose look 1").click()
        fill("Wear day (YYYY-MM-DD)", "2026-02-30")
        btn("Log fictional wear").click()
        text("Choose a valid YYYY-MM-DD calendar day.").wait_for()
        assert text("This session’s test wear history").count() == 0
        fill("Wear day (YYYY-MM-DD)", "2026-01-08")
        btn("Log fictional wear").click()
        text("This session’s test wear history").wait_for()
        text("2026-01-08").wait_for()
        btn("Log fictional wear").click()
        text("A wear log already exists for this day; nothing was replaced.").wait_for()
        assert text("2026-01-08").count() == 1
        fill("Wear day (YYYY-MM-DD)", "2026-01-09")
        btn("Log fictional wear").click()
        text("2026-01-09").wait_for()

        tab("My Wardrobe")
        btn("Edit Cream knit").click()
        fill("Optional acquisition cost (CAD)", "19.999")
        text("Cost must be CAD 0–100,000", exact=False).wait_for()
        assert btn("Save item").is_disabled()
        fill("Optional acquisition cost (CAD)", "19.99")
        btn("Save item").click()
        text("Cream knit saved in this temporary test closet.").wait_for()
        fill("From day (YYYY-MM-DD)", "2026-01-31")
        fill("To day (YYYY-MM-DD)", "2026-01-01")
        text("Enter two valid dates in order", exact=False).wait_for()
        fill("From day (YYYY-MM-DD)", "2026-01-01")
        fill("To day (YYYY-MM-DD)", "2026-01-31")
        text("Wear insights · recorded only").wait_for()
        text("2 logged days · 12 recorded item wears").wait_for()
        text("3 current items without a recorded wear in this range").wait_for()
        text("Cost per recorded wear: CAD 10.00").wait_for()
        text("Cost per recorded wear: Unknown").first.wait_for()
        text("not actual wear frequency", exact=False).wait_for()
        text("An unlogged item is not evidence of non-use.", exact=False).wait_for()
        if screenshot_dir:
            text("Wear insights · recorded only").evaluate(
                "el => el.scrollIntoView({block: 'start'})"
            )
            page.screenshot(path=str(screenshot_dir / f"style-wear-{width}.png"))
        fill("From day (YYYY-MM-DD)", "2026-02-01")
        fill("To day (YYYY-MM-DD)", "2026-02-28")
        text("0 logged days · 0 recorded item wears").wait_for()
        text("9 current items without a recorded wear in this range").wait_for()
        assert text("Cost per recorded wear: CAD 10.00").count() == 0
        fill("From day (YYYY-MM-DD)", "2026-01-01")
        fill("To day (YYYY-MM-DD)", "2026-01-31")
        btn("Remove Cream knit").click()
        text("Cream knit · no longer in closet").wait_for()
        text("2 logged days · 12 recorded item wears").wait_for()
        assert text("Cost per recorded wear: CAD 10.00").count() == 0
        tab("Today")
        text("This session’s test wear history").wait_for()
        assert text("Cream knit +", exact=False).count() >= 1

        # Test an actual current wardrobe gap, not an invented shopping product.
        tab("My Wardrobe")
        btn("Mark unavailable: Navy rain jacket").click()
        btn("Mark unavailable: Olive insulated coat").click()
        tab("Shop Smarter")
        text("On-demand gap review").wait_for()
        text("Outerwear").wait_for()
        text("Active review cadence: off").wait_for()
        text("Review is off. No periodic review is shown.").wait_for()
        no_due_actions()
        date("2025-12-31")
        choose_cadence("weekly", "2026-01-01")
        text("Next review: 2026-01-01").wait_for()
        no_due_actions()
        date("2026-02-30")
        text("Enter a valid as-of day", exact=False).wait_for()
        no_due_actions()
        date("2026-01-08")
        due("2026-01-08")
        text("Due-period category gaps · 2026-01-08").wait_for()
        assert text("Outerwear").count() == 2
        text("Current category gaps for this due review; not products or alerts.").wait_for()
        if screenshot_dir:
            text("Optional foreground shopping review").evaluate(
                "el => el.scrollIntoView({block: 'start'})"
            )
            page.screenshot(path=str(screenshot_dir / f"style-cadence-{width}.png"))
        btn("Mark due review reviewed").click()
        text("Exact review period 2026-01-08 reviewed for this session only.").wait_for()
        text("Next review: 2026-01-15").wait_for()
        no_due_actions()
        assert text("Due-period category gaps · 2026-01-08").count() == 0
        assert text("Outerwear").count() == 1  # on-demand stays independent.
        btn("Apply review cadence").click()
        text("Existing cadence retained, including any review acknowledgement.").wait_for()
        text("Next review: 2026-01-15").wait_for()

        date("2026-01-15")
        due("2026-01-15")
        # Deliberately replace the schedule while the same date happens to be due.
        # The component carries an explicit rendered generation as well as dueOn;
        # this browser path demonstrates only the new current review is acted on.
        choose_cadence("monthly", "2026-01-15")
        due("2026-01-15")
        btn("Dismiss due review").click()
        text("Exact review period 2026-01-15 dismissed for this session only.").wait_for()
        text("Next review: 2026-02-15").wait_for()
        date("2026-01-14")
        text("Enter a valid as-of day", exact=False).wait_for()
        no_due_actions()
        choose_cadence("off")
        text("Review is off. No periodic review is shown.").wait_for()
        assert text("Outerwear").count() == 1

        tab("My Wardrobe")
        btn("Mark available: Navy rain jacket").click()
        btn("Mark available: Olive insulated coat").click()
        tab("Shop Smarter")
        date("2026-01-01")
        choose_cadence("monthly", "2026-01-01")
        due("2026-01-01")
        text("No validated gap or budget for this due review.", exact=False).wait_for()
        assert text("Due-period category gaps · 2026-01-01").count() == 0
        tab("Today")
        fill("Manual temperature (°C)", "-35")
        text("Extreme conditions not supported").wait_for()
        tab("Shop Smarter")
        text("Review due: 2026-01-01").wait_for()
        text("Complete supported weather, context and budget first.", exact=False).wait_for()
        no_due_actions()
        assert text("Due-period category gaps · 2026-01-01").count() == 0

        btn("Start blank test").click()
        text("Blank/manual test closet").wait_for()
        assert text("This session’s test wear history").count() == 0
        tab("Shop Smarter")
        text("Active review cadence: off").wait_for()
        no_due_actions()
        route("Capture")
        route("Style")
        text("Blank/manual test closet").wait_for()
        assert "2026-01-08" not in page.evaluate("JSON.stringify(localStorage)")
        assert "2026-01-15" not in page.evaluate("JSON.stringify(localStorage)")
        assert page.evaluate("document.documentElement.scrollWidth === innerWidth")
        activity = page.evaluate("window.__offlineQA")
        assert not any(activity.values()), activity
        assert not any("LiveCameraBoundary-" in path for path in local_requests)
        assert not (outbound or errors or downloads or popups)
        return {
            "viewport": width,
            "explicit_wear_invalid_duplicate_date": "PASS",
            "range_cost_unlogged_and_history_snapshot": "PASS",
            "on_demand_plus_foreground_cadence": "PASS",
            "exact_due_acknowledge_dismiss_and_roll_back": "PASS",
            "no_due_gap_and_unsupported_context": "PASS",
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
            "style_routines_offline_browser": "BLOCKED" if proxy.attempts else "PASS",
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
