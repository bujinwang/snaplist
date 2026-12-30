#!/usr/bin/env python3
"""Actual offline, synthetic-only Style Companion browser journey.

Requires a previously built local Expo web export and cached Python Playwright /
Chromium. Does not install dependencies, access a simulator, use a real photo or
account, or contact a provider. Every non-local browser request is denied and
reported, with the same deny-proxy / camera fences as offline-ui-acceptance.py.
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

# Reuse the existing checked-in offline test's strict request and camera guards.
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
    outbound, page_errors, downloads, local_requests, popups = [], [], [], [], []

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
    page.on("pageerror", lambda error: page_errors.append(str(error)))
    page.on("download", lambda download: downloads.append(download.suggested_filename))
    page.on("popup", lambda popup: popups.append(popup.url))

    def button(name):
        return page.get_by_role("button", name=name, exact=True)

    def text(value, exact=True):
        return page.get_by_text(value, exact=exact)

    def fill(name, value):
        page.get_by_role("textbox", name=name, exact=True).fill(value)

    def click_route(name):
        candidate = page.get_by_role("button", name=re.compile(rf"^Open {re.escape(name)} screen"))
        candidate.focus()
        page.keyboard.press("Enter")
        button(f"Open {name} screen (current)").wait_for()

    def click_tab(name):
        candidate = button(name)
        candidate.focus()
        page.keyboard.press("Enter")
        expect(candidate).to_have_attribute("aria-pressed", "true")

    def drafts():
        return page.evaluate("JSON.parse(localStorage.getItem('snaplist.drafts.v1') || '[]')")

    def item(name, category, color, warmth, styles, occasions):
        fill("Item name", name)
        button(f"Category: {category}").click()
        fill("Item color", color)
        button(f"Warmth: {warmth}").click()
        fill("Style / practical tags", styles)
        fill("Occasion tags", occasions)
        button("Save item").click()
        text(f"{name} saved in this temporary test closet.").wait_for()

    def look_cards():
        return page.get_by_role("button", name=re.compile(r"^Choose look [1-3]$"))

    def assert_extreme():
        text("Extreme conditions not supported", exact=True).wait_for()
        assert look_cards().count() == 0

    try:
        page.goto(base + "/")
        text("mock · anon · Free").wait_for()
        button("Open Capture screen (current)").wait_for()
        text("Web mock mode: Capture adds a sample item only.", exact=False).wait_for()
        assert not drafts()
        # A real seller mock action provides an independent inventory record.
        # No need for a successful extraction: any test draft must remain isolated.
        button("Capture sample item").click()
        page.wait_for_function(
            """() => {
            const d = JSON.parse(localStorage.getItem('snaplist.drafts.v1') || '[]');
            return d.length === 1 && ['done','failed'].includes(d[0].status);
            }"""
        )
        seller_before = drafts()
        assert len(seller_before) == 1
        assert not seller_before[0].get("source_uri") and not seller_before[0].get("photo_sha256")

        click_route("Style")
        text("Blank/manual test closet").wait_for()
        text("No matching look yet").wait_for()
        assert look_cards().count() == 0
        text("Use fictional details only.", exact=False).wait_for()
        click_tab("My Wardrobe")
        text("0 pieces · 0 available").wait_for()

        # Typed entries are synthetic data; no actual account, camera or import.
        item("QA cream knit", "Top", "cream", "2 · warm", "classic", "everyday, casual")
        item(
            "QA charcoal trousers", "Bottom", "charcoal", "2 · warm", "classic", "everyday, casual"
        )
        item(
            "QA rain boots", "Shoes", "black", "2 · warm", "waterproof, walking", "everyday, casual"
        )
        text("3 pieces · 3 available").wait_for()
        click_tab("My Style")
        fill("Preferred colors (comma-separated)", "cream")
        fill("Preferred style tags (comma-separated)", "classic")
        fill("Chosen traditions / dress preferences", "QA fictional celebration")
        fill("Favorite style creators / stars", "QA fictional muse")
        fill("Test shopping budget (CAD)", "80")
        text("session-only.", exact=False).wait_for()
        button("View today's looks").click()
        fill("Manual temperature (°C)", "8")
        button("Precipitation: rain").click()
        text("No matching look yet").wait_for()
        assert look_cards().count() == 0

        # A real gap decision based on current metadata, not a purchase.
        click_tab("Shop Smarter")
        text("Find wardrobe gaps").wait_for()
        text("Your review budget: CAD 80.00").wait_for()
        text("Outerwear").wait_for()
        text("Owned wardrobe candidates (verify pairing)").wait_for()
        text("not catalog products or live prices", exact=False).wait_for()
        assert page.get_by_text(re.compile(r"\bWorks with these owned pieces\b")).count() == 0
        if screenshot_dir:
            text("Outerwear").evaluate("el => el.scrollIntoView({block: 'start'})")
            page.screenshot(path=str(screenshot_dir / f"style-gaps-{width}.png"))
        click_tab("My Wardrobe")
        item(
            "QA rain jacket",
            "Outerwear",
            "navy",
            "2 · warm",
            "waterproof, classic",
            "everyday, casual",
        )
        text("4 pieces · 4 available").wait_for()
        click_tab("Today")
        button("Choose look 1").wait_for()
        for phrase in (
            "QA cream knit · cream",
            "QA charcoal trousers · charcoal",
            "QA rain boots · black",
            "QA rain jacket · navy",
        ):
            text(phrase).first.wait_for()
        assert look_cards().count() >= 1
        button("Choose look 1").click()
        text("Look 1 · Chosen").wait_for()
        fill("Wear day (YYYY-MM-DD)", "2026-01-08")
        button("Log fictional wear").click()
        text("This session’s test wear history").wait_for()
        click_tab("My Wardrobe")
        button("Mark unavailable: QA rain jacket").click()
        text("4 pieces · 3 available").wait_for()
        click_tab("Today")
        text("No matching look yet").wait_for()
        assert look_cards().count() == 0
        click_tab("My Wardrobe")
        button("Edit QA rain jacket").click()
        fill("Item name", "QA edited rain jacket")
        button("Item availability").click()
        button("Save item").click()
        text("4 pieces · 4 available").wait_for()
        click_tab("Today")
        text("QA edited rain jacket · navy").first.wait_for()

        # Unsupported weather must not imply add more or a protective result.
        fill("Manual temperature (°C)", "-35")
        assert_extreme()
        assert button("Open My Wardrobe").count() == 0
        text("cannot verify protective clothing", exact=False).wait_for()
        click_tab("Shop Smarter")
        assert_extreme()
        text("No purchase guidance for these conditions.", exact=False).wait_for()
        click_tab("Today")
        fill("Manual temperature (°C)", "45")
        assert_extreme()

        # Explicit replacement by a fictional sample, never implicit import.
        button("Load fictional sample").click()
        text("Fictional sample closet").wait_for()
        text("Loaded a fictional example. Nothing was imported.").wait_for()
        button("Choose look 1").wait_for()
        assert look_cards().count() == 3
        assert page.get_by_text("QA edited rain jacket", exact=False).count() == 0
        for name in ("Cream knit · cream", "Black rain boots · black", "Navy rain jacket · navy"):
            text(name).first.wait_for()
        button("Choose look 1").click()
        swap = page.get_by_role("button", name=re.compile(r"^Swap "))
        swap.first.wait_for()
        swap.first.click()
        assert page.get_by_text(re.compile(r"^Look [23] · Chosen$")).count() == 1
        if screenshot_dir:
            text("Looks from the sample closet").evaluate(
                "el => el.scrollIntoView({block: 'start'})"
            )
            page.screenshot(path=str(screenshot_dir / f"style-today-{width}.png"))
        button("Start blank test").click()
        text("Blank/manual test closet").wait_for()
        text("No matching look yet").wait_for()
        click_tab("My Wardrobe")
        text("0 pieces · 0 available").wait_for()
        assert drafts() == seller_before

        click_route("Review")
        click_route("Export")
        click_route("Drafts")
        assert drafts() == seller_before
        click_route("Style")
        text("Blank/manual test closet").wait_for()
        click_tab("My Wardrobe")
        text("0 pieces · 0 available").wait_for()
        assert "QA fictional celebration" not in page.evaluate("JSON.stringify(localStorage)")
        assert "QA fictional muse" not in page.evaluate("JSON.stringify(localStorage)")
        assert "QA cream knit" not in page.evaluate("JSON.stringify(localStorage)")
        assert page.evaluate("document.documentElement.scrollWidth === innerWidth")
        camera_activity = page.evaluate("window.__offlineQA")
        assert not any(camera_activity.values()), camera_activity
        assert not any("LiveCameraBoundary-" in path for path in local_requests)
        assert not (outbound or page_errors or downloads or popups), (
            outbound,
            page_errors,
            downloads,
            popups,
        )
        return {
            "viewport": width,
            "blank_manual_sample": "PASS",
            "owned_weather_looks": "PASS",
            "choose_swap_log": "PASS",
            "laundry_edit": "PASS",
            "extreme_context": "PASS",
            "gap_planning_not_purchase": "PASS",
            "seller_draft_isolation": "PASS",
            "session_only_sensitive_preferences": "PASS",
            "camera_and_os_activity": camera_activity,
            "outbound": outbound,
            "errors": page_errors,
            "downloads": downloads,
            "popups": popups,
        }
    except Exception:
        print(
            json.dumps(
                {
                    "viewport": width,
                    "body": page.locator("body").inner_text()[:3000],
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
    parser.add_argument(
        "--dist", required=True, type=Path, help="Built local offline Expo web output"
    )
    parser.add_argument(
        "--chromium-executable", default=os.getenv("PLAYWRIGHT_CHROMIUM_EXECUTABLE")
    )
    parser.add_argument("--screenshots-dir", type=Path, help="Optional private synthetic evidence")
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
            launch_options = (
                {"executable_path": args.chromium_executable} if args.chromium_executable else {}
            )
            browser = pw.chromium.launch(
                headless=True,
                **launch_options,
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
            "style_companion_offline_browser": "BLOCKED" if proxy.attempts else "PASS",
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
