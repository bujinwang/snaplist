#!/usr/bin/env python3
"""Actual offline browser proof of explicitly enabled fictional catalog examples.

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

    def no_example():
        assert text("Example amount:", exact=False).count() == 0
        assert text("Combined example amount:", exact=False).count() == 0

    def preview(name, amount):
        text(name).wait_for()
        text(f"Example amount: CAD {amount}").wait_for()
        text("Not an owned wardrobe item. Cannot be added to a look or purchased here.").wait_for()
        assert text("Fictional owned-metadata duplicate").count() == 0
        assert text("Fictional ambiguous duplicate A").count() == 0
        assert text("Fictional ambiguous duplicate B").count() == 0
        assert text("Fictional stale layer").count() == 0
        assert text("Fictional future layer").count() == 0

    try:
        page.goto(base + "/")
        text("mock · anon · Free").wait_for()
        route("Style")
        tab("Shop Smarter")
        text("No mock offers are matched against manual closets.", exact=False).wait_for()
        assert btn("Enable fictional catalog examples").count() == 0
        btn("Load fictional sample").click()
        tab("Shop Smarter")
        expect(btn("Enable fictional catalog examples")).to_have_attribute("aria-pressed", "false")
        assert page.get_by_role("textbox", name="Catalog as-of day (YYYY-MM-DD)").count() == 0
        btn("Enable fictional catalog examples").click()
        fill("Catalog as-of day (YYYY-MM-DD)", "2027-02-30")
        text("Enter a valid explicit catalog as-of day.").wait_for()
        fill("Catalog as-of day (YYYY-MM-DD)", "2027-01-08")
        text("No validated current category gap or budget for catalog examples.").wait_for()
        text("1 old · 1 future-dated fictional records excluded").wait_for()
        no_example()

        # Existing owned metadata duplicates remain unavailable candidates, not offers.
        tab("My Wardrobe")
        btn("Mark unavailable: Navy rain jacket").click()
        btn("Mark unavailable: Olive insulated coat").click()
        tab("Shop Smarter")
        preview("Fictional tan rain layer", "49.99")
        text("Combined example amount: CAD 49.99 (not a cart or quote)").wait_for()
        text("Gap ceiling: CAD 120.00 · not a verified price or stock").wait_for()
        text("Fixture-declared owned candidates (verify pairing)").wait_for()
        text("Fictional observed day: 2027-01-01 · Generated sample records").wait_for()
        text("Cream knit").last.wait_for()

        fill("Optional example size", "s")
        preview("Fictional olive travel layer", "65.50")
        fill("Optional example region", "us")
        preview("Fictional olive travel layer", "65.50")
        fill("Optional fictional brands (comma-separated)", "Fictional studio A")
        text("No eligible fictional example", exact=False).wait_for()
        no_example()
        fill("Optional fictional brands (comma-separated)", "Fictional studio B")
        fill("Required example styles (comma-separated)", "classic")
        text("No eligible fictional example", exact=False).wait_for()
        no_example()
        fill("Required example styles (comma-separated)", "waterproof")
        preview("Fictional olive travel layer", "65.50")
        fill("Optional example size", "")
        fill("Optional example region", "")
        fill("Optional fictional brands (comma-separated)", "")
        fill("Desired example styles (comma-separated)", "minimal")
        preview("Fictional olive travel layer", "65.50")
        fill("Desired example styles (comma-separated)", "classic")
        preview("Fictional tan rain layer", "49.99")
        fill("Required example styles (comma-separated)", "waterproof, waterproof")
        text("Invalid criteria metadata", exact=False).wait_for()
        no_example()
        fill("Required example styles (comma-separated)", "waterproof")
        preview("Fictional tan rain layer", "49.99")
        if screenshot_dir:
            text("Fictional tan rain layer").evaluate("el => el.scrollIntoView({block: 'start'})")
            page.screenshot(path=str(screenshot_dir / f"style-catalog-{width}.png"))

        # Explicit stale day, future exclusions, and budget changes.
        fill("Catalog as-of day (YYYY-MM-DD)", "2027-02-01")
        text("7 old · 1 future-dated fictional records excluded").wait_for()
        no_example()
        fill("Catalog as-of day (YYYY-MM-DD)", "2027-01-08")
        tab("My Style")
        fill("Test shopping budget (CAD)", "40")
        tab("Shop Smarter")
        text("No eligible fictional example", exact=False).wait_for()
        no_example()
        tab("My Style")
        fill("Test shopping budget (CAD)", "120")
        tab("My Wardrobe")
        btn("Mark available: Navy rain jacket").click()
        tab("Shop Smarter")
        text("No validated current category gap or budget for catalog examples.").wait_for()
        no_example()
        tab("Today")
        text("Navy rain jacket · navy").first.wait_for()
        assert text("Fictional tan rain layer", exact=False).count() == 0
        tab("Shop Smarter")
        btn("Disable fictional catalog examples").click()
        assert page.get_by_role("textbox", name="Catalog as-of day (YYYY-MM-DD)").count() == 0
        btn("Enable fictional catalog examples").click()
        expect(page.get_by_role("textbox", name="Catalog as-of day (YYYY-MM-DD)")).to_have_value("")
        btn("Start blank test").click()
        tab("Shop Smarter")
        assert btn("Enable fictional catalog examples").count() == 0
        text("No mock offers are matched against manual closets.", exact=False).wait_for()
        purchase_controls = page.get_by_role(
            "button", name=re.compile(r"Buy|Checkout|Purchase", re.I)
        )
        assert purchase_controls.count() == 0
        route("Capture")
        route("Style")
        text("Blank/manual test closet").wait_for()
        persisted = page.evaluate("JSON.stringify(localStorage)")
        assert "Fictional tan rain layer" not in persisted and "2027-01-08" not in persisted
        assert page.evaluate("document.documentElement.scrollWidth === innerWidth")
        activity = page.evaluate("window.__offlineQA")
        assert not any(activity.values()), activity
        assert not any("LiveCameraBoundary-" in path for path in local_requests)
        assert not (outbound or errors or downloads or popups)
        return {
            "viewport": width,
            "explicit_sample_only_opt_in": "PASS",
            "owned_gap_duplicate_exclusions": "PASS",
            "size_region_brand_required_desired_filters": "PASS",
            "manual_date_freshness_budget_no_gap": "PASS",
            "no_owned_insertion_purchase_or_storage": "PASS",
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
            "style_catalog_offline_browser": "BLOCKED" if proxy.attempts else "PASS",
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
