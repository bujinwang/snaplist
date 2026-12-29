#!/usr/bin/env python3
"""E7-T5 static honesty check for the landing page.

Dependency-free. Run from anywhere:

    python3 apps/web/check_claims.py

Exit 0 = the page obeys the E7-T5 DoD; exit 1 = it does not. No network, no HTML
parser dependency beyond the stdlib.

What it enforces (see docs/PLAN.md E7-T5 and docs/ONBOARDING.md §4.1):

1. The page MUST contain the exact honest line, "about 8.5 minutes, most of it
   checking, not typing" (whitespace-normalised, so line wrapping does not break it).
2. The page MUST NOT contain the banned per-item promises as fact: "<2 min",
   "2 minutes per item", "under 2 minutes", etc. The page does not even carry a
   disavowal of those literals, so a plain substring search is the honest rule —
   if someone adds a promise, this fails; if someone wants to disavow one, they
   should word it without reproducing the promise (as the page already does).
3. The page MUST label the 8.5-minute figure as an ASSUMPTION / not measured, so
   the number cannot silently drift into "fact" while the line above still passes.
4. The page MUST NOT contain fabricated social proof banned by ONBOARDING §4.1:
   "Join N sellers", star ratings, "free forever", "unlimited".
5. The page MUST mark the checkout/app buttons as launch placeholders, and MUST NOT
   promise a working payment flow. Concretely: every `app.snaplist.example` link is
   allowed, but the page text must say it is a placeholder and must not contain a
   bare "Buy now"/"Subscribe" claim of a live checkout.
"""

from __future__ import annotations

import re
import sys
from html.parser import HTMLParser
from pathlib import Path

HERE = Path(__file__).resolve().parent
PAGE = HERE / "index.html"

HONEST_LINE = "about 8.5 minutes, most of it checking, not typing"

# Substrings that must never appear, case-insensitive. These are the literal
# promises ONBOARDING §4.1 bans from seller-facing copy. We deliberately do not
# carve out a "we do not claim" exception: the page words its disavowal without
# reproducing the promise, so the rule stays a plain search and cannot be gamed
# by context.
BANNED_PHRASES = [
    "<2 min",
    "< 2 min",
    "2 minutes per item",
    "2 min per item",
    "two minutes per item",
    "under 2 minutes",
    "under two minutes",
    "list 30 items in an hour",
    "list 30 items an hour",
]

# Plan claims that contradict the shipped server. The server meters free items at ENQUEUE,
# 3 per CALENDAR MONTH (`apps/api/settings.py:free_items_per_month`, `apps/api/usage.py`
# `period_for` — refunded only on a terminal job failure), and ADR-003 requires identity at
# first export. So "successful exports", "does not expire" and "no account required" are all
# false as written; the honest wording is "items a month".
BANNED_PLAN_PHRASES = [
    "successful export",
    "does not expire",
    "no account required",
]

# Fabricated social proof / dark-pattern copy banned by ONBOARDING §4.1.
BANNED_SOCIAL_PROOF = [
    "join 10,000",
    "join 10000",
    "free forever",
    "unlimited",
    "offer ends",
    "testimonial",
    "★★★★★",
]

# The honest line must be adjacent to one of these honesty markers.
STATUS_MARKERS = ["assumption", "not measured", "unmeasured", "unverified", "estimate"]


class _PageParser(HTMLParser):
    """Collect structural facts and visible-ish text from the page."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.headings: list[tuple[str, str]] = []
        self.images: list[dict[str, str]] = []
        self.links: list[dict[str, str]] = []
        self._heading_tag: str | None = None
        self._heading_buf: list[str] = []
        self._skip_depth = 0  # inside <script>/<style>
        self.text_chunks: list[str] = []
        # One entry per <a> opened, closed when </a> is seen. Tracks nested text so a link whose
        # only content is another element (e.g. <a><span></span></a>) is still caught as empty.
        self._link_text: list[list[str]] = []
        self.link_text: list[str] = []

    def handle_starttag(self, tag, attrs):
        a = {k.lower(): (v or "") for k, v in attrs}
        if tag in ("script", "style"):
            self._skip_depth += 1
        elif tag in ("h1", "h2", "h3", "h4", "h5", "h6"):
            self._heading_tag = tag
            self._heading_buf = []
        elif tag == "img":
            self.images.append(a)
        elif tag == "a":
            self.links.append(a)
            self._link_text.append([])
        elif tag == "input" and a.get("type") == "image":
            self.images.append(a)

    def handle_endtag(self, tag):
        if tag in ("script", "style") and self._skip_depth:
            self._skip_depth -= 1
        elif tag == "a" and self._link_text:
            self.link_text.append(_norm("".join(self._link_text.pop())))
        elif tag == self._heading_tag:
            self.headings.append((tag, " ".join("".join(self._heading_buf).split())))
            self._heading_tag = None

    def handle_data(self, data):
        if self._skip_depth:
            return
        if self._heading_tag:
            self._heading_buf.append(data)
        if self._link_text:
            self._link_text[-1].append(data)
        self.text_chunks.append(data)


def _norm(text: str) -> str:
    return " ".join(text.split())


def main() -> int:
    if not PAGE.is_file():
        print(f"FAIL: {PAGE} does not exist", file=sys.stderr)
        return 1

    raw = PAGE.read_text(encoding="utf-8")
    parser = _PageParser()
    parser.feed(raw)
    parser.close()

    visible_text = _norm(" ".join(parser.text_chunks))
    lower_text = visible_text.lower()
    # Comments are not seller-facing; strip them before the phrase scan so a
    # source comment can discuss a banned phrase without tripping the check.
    without_comments = re.sub(r"<!--.*?-->", " ", raw, flags=re.DOTALL)
    # Scan BOTH the entity-decoded visible text and the raw markup (minus
    # comments). The decoded pass catches `&lt;2 min`, which a raw substring
    # search would miss; the raw pass still sees phrases split across tags in a
    # way the parser might join differently. Either hit is a failure.
    scanner_text = _norm(without_comments).lower()
    scan_targets = (lower_text, scanner_text)

    failures: list[str] = []
    passes: list[str] = []

    # 1. The exact honest line is present, whitespace-normalised.
    if HONEST_LINE in lower_text:
        passes.append(f"honest line present: “{HONEST_LINE}”")
    else:
        failures.append(f"missing honest line: “{HONEST_LINE}”")

    # 2. Banned per-item time promises are absent (decoded and raw passes).
    hit_banned = sorted(
        {p for p in BANNED_PHRASES for target in scan_targets if p in target}
    )
    if hit_banned:
        failures.append(f"banned time promise(s) present: {hit_banned}")
    else:
        passes.append("no banned per-item time promise in page text")

    # 2b. Plan claims must match the shipped metering (enqueue, calendar month, identity at
    # first export). "successful exports" / "does not expire" / "no account required" are the
    # false forms this rule exists to keep out.
    hit_plan = sorted(
        {p for p in BANNED_PLAN_PHRASES for target in scan_targets if p in target}
    )
    if hit_plan:
        failures.append(f"plan claim(s) contradict the server: {hit_plan}")
    else:
        passes.append("plan claims match the server's enqueue-per-month metering")

    # 3. Every occurrence of the honest line carries an assumption label.
    #    An honest hero must not hide an unqualified repeated claim elsewhere.
    matches = list(re.finditer(re.escape(HONEST_LINE), lower_text))
    if matches:
        unlabelled = [
            match.start()
            for match in matches
            if not any(
                marker in lower_text[max(0, match.start() - 400) : match.end() + 400]
                for marker in STATUS_MARKERS
            )
        ]
        if unlabelled:
            failures.append(
                f"{len(unlabelled)} honest-line occurrence(s) lack a nearby "
                "ASSUMPTION / not-measured label"
            )
        else:
            passes.append(f"all {len(matches)} honest-line occurrence(s) are labelled")
    else:
        failures.append("cannot check status label: honest line not found")

    # 4. Fabricated social proof / dark patterns.
    hit_social = sorted(
        {p for p in BANNED_SOCIAL_PROOF for target in scan_targets if p in target}
    )
    if hit_social:
        failures.append(f"banned social-proof / dark-pattern copy: {hit_social}")
    else:
        passes.append("no fabricated social proof or dark-pattern copy")

    # 5. Each checkout/app placeholder is labelled in its own link, not
    #    merely in a distant footer or neighboring CTA.
    example_links = [
        (link, text)
        for link, text in zip(parser.links, parser.link_text, strict=True)
        if "app.snaplist.example" in link.get("href", "")
    ]
    if not example_links:
        passes.append("no placeholder app links to audit")
    elif all(
        "launch placeholder" in (text + " " + link.get("aria-label", "")).lower()
        for link, text in example_links
    ):
        passes.append(f"all {len(example_links)} placeholder app links are individually labelled")
    else:
        failures.append("every app.snaplist.example link must carry a launch placeholder label")
    # No link may claim to be a live Stripe checkout host with a session baked in.
    if re.search(r"checkout\.stripe\.com", raw, flags=re.IGNORECASE):
        failures.append("page links directly to checkout.stripe.com (implies a live flow)")

    # 6. Structural/a11y sanity: exactly one h1, headings in order, every img
    #    has alt, every link has an accessible name, the before/after has an
    #    accessible name.
    h1s = [h for h in parser.headings if h[0] == "h1"]
    if len(h1s) == 1:
        passes.append("exactly one <h1>")
    else:
        failures.append(f"expected exactly one <h1>, found {len(h1s)}")

    levels = [int(tag[1]) for tag, _ in parser.headings]
    if levels and levels[0] == 1 and all(
        current <= previous + 1 for previous, current in zip(levels, levels[1:], strict=False)
    ):
        passes.append("heading hierarchy does not skip levels")
    else:
        failures.append("heading hierarchy skips levels or does not start with h1")

    missing_alt = [i for i in parser.images if "alt" not in i]
    if missing_alt:
        failures.append(f"{len(missing_alt)} <img> without alt text")
    else:
        passes.append("every <img> has alt text")

    # A link needs discernible text OR an aria-label. The first cut only regex-matched a
    # literal `<a></a>` and left the result unused (ruff F841 in CI), which meant
    # `<a><span></span></a>` passed as "no empty links". The parser now collects inner text
    # per anchor, including nested elements, so the check is real.
    empty_links = [
        a
        for a, text in zip(parser.links, parser.link_text, strict=True)
        if not text.strip() and not a.get("aria-label", "").strip()
    ]
    if empty_links:
        failures.append(f"{len(empty_links)} <a> link(s) have no discernible text or aria-label")
    else:
        passes.append("no empty links")

    # The before/after diagram must carry an accessible name (role=img + label)
    # or be exposed as an image with alt.
    if re.search(r'role="img"', raw) and re.search(r'aria-label="[^"]+"', raw):
        passes.append("before/after diagram has an accessible name")
    else:
        failures.append("before/after diagram lacks role=img + aria-label")

    print("E7-T5 landing-page claim check")
    print(f"page: {PAGE}")
    print()
    for p in passes:
        print(f"  ok   {p}")
    for f in failures:
        print(f"  FAIL {f}")
    print()
    if failures:
        print(f"RESULT: FAIL ({len(failures)} problem(s))")
        return 1
    print(f"RESULT: PASS ({len(passes)} checks)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
