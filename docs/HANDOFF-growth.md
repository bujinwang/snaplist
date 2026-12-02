# SnapList — HANDOFF: growth (E7)

Owner: growth. This file records what E7 shipped, how it was verified, and what remains
unverified. Sources of truth it consumes: `docs/PLAN.md` (tickets), `docs/PRD.md` §3
(time budget), `docs/METRICS.md` (what is measured — nothing, yet),
`docs/ONBOARDING.md` §4.1 (banned seller-facing copy), `docs/APPSTORE-RISK.md`
(payment decision), `docs/EXPORT.md` (what export actually ships).

---

## E7-T5 — landing page (`apps/web`)

**Ticket:** `apps/web` landing page: offer, before/after pair, honest time claim, checkout
link. Files: `apps/web/**`.

**DoD (from `docs/PLAN.md`):** any time-saved claim cites `docs/METRICS.md` and carries its
`ASSUMPTION`/`UNVERIFIED` status; **no page may state `<2 min per item` as fact** — the honest
line is "about 8.5 minutes, most of it checking, not typing".

### What the page is

Static `apps/web/index.html` + `apps/web/package.json`. No build step, no framework, no new
dependency. Serve with:

```bash
python3 -m http.server 3000 --directory apps/web      # or: pnpm --filter web dev
```

### The verification (dependency-free)

`apps/web/check_claims.py` is a stdlib-only (`html.parser`, `re`, `pathlib`) static check. It
is the machine form of the DoD, so the honest line cannot drift while the page still looks
right:

```bash
python3 apps/web/check_claims.py
```

It fails (exit 1) if any of these is true:

1. the exact honest line `about 8.5 minutes, most of it checking, not typing` is absent
   (whitespace-normalised, so wrapping does not break it);
2. a banned per-item promise appears — `<2 min`, `2 minutes per item`, `under 2 minutes`,
   `list 30 items in an hour`, etc. — in **either** the entity-decoded visible text **or** the
   raw markup (so `&lt;2 min` cannot evade it);
3. the honest line is not labelled `ASSUMPTION` / `not measured` / `UNVERIFIED` near it;
4. fabricated social proof / dark-pattern copy appears (`join 10,000`, star ratings,
   `free forever`, `unlimited`, `offer ends`);
5. `app.snaplist.example` links exist but the page never calls them placeholders, or the page
   links directly to `checkout.stripe.com` (which would imply a live flow);
6. structural a11y regressions: not exactly one `<h1>`, an `<img>` without `alt`, an empty
   link, or a before/after diagram without an accessible name (`role="img"` + `aria-label`).

The check **does not** reproduce a banned phrase as a "we do not claim this" line — the page
words its disavowal without the literal — so the rule stays a plain substring search and
cannot be defeated by context. Comments (`<!-- -->`) are stripped before the scan, so source
comments may discuss the ban.

**Run, green (this commit):**

```
$ python3 apps/web/check_claims.py
E7-T5 landing-page claim check
page: .../apps/web/index.html
  ok   honest line present: "about 8.5 minutes, most of it checking, not typing"
  ok   no banned per-item time promise in page text
  ok   honest line is labelled ASSUMPTION / not measured
  ok   no fabricated social proof or dark-pattern copy
  ok   5 placeholder app link(s), disclosed as placeholders in text
  ok   exactly one <h1>
  ok   every <img> has alt text
  ok   no empty links
  ok   before/after diagram has an accessible name
RESULT: PASS (9 checks)
```

**Red was proven by mutation**, three ways, each reverted:
injecting `<2 min per item` as fact → FAIL on `banned time promise`;
injecting the entity-encoded `&lt;2 min` → FAIL on `<2 min`;
removing both copies of the honest line → FAIL on `missing honest line`.

The HTML also passes a stdlib tag-balance parse (`html.parser`): tags balanced, no
stray/unclosed elements.

### Claim-by-claim audit (before → after)

Every seller-facing time/quality claim, its source, and what changed. "Source" is the doc
that authorises the wording; where a claim was **not** authorised, it was removed or
labelled.

| # | Location | Before | After | Source / why |
|---|---|---|---|---|
| 1 | Hero | (no time claim) | Added the exact honest line: "about 8.5 minutes, most of it checking, not typing", labelled **ASSUMPTION — not measured** | `PRD §3.3` states this exact line as the v1 claim to make instead of `<2 min`; `PLAN.md` E7-T5 names it. The task requires it "where a seller looks for speed" — the hero is that place. |
| 2 | Honest claims | Honest line was absent; baseline "8–19 minutes" present | Added the honest line first, labelled ASSUMPTION; kept the 8–19 baseline, still labelled unverified | `PRD §0` + `§3.2` (baseline 19.5, BRIEF 8, both ASSUMPTION). |
| 3 | Honest claims | "We will not subtract it from your 8 minutes to manufacture a '&lt;2 min' claim" | "…from the ~8.5 minutes to manufacture a faster per-item promise — a two-minute item is a post-v1 aspiration, not a v1 claim" | Removes the banned literal entirely (so the static check can be a plain search) and stops calling the number "8" when the doc's v1 figure is 8.5. |
| 4 | Honest claims | p50 ≤ 35 s / p90 ≤ 60 s, labelled "chosen, not measured" | Unchanged | `METRICS.md §3.3` — correct as written. |
| 5 | Hero CTA note | "no account required to try" | "3 successful exports. The app is not live yet — these buttons are launch placeholders." | `ADR-003`: an **identity is required at first export**; "no account required" was false. `PRD US-6` says "no account **wall**" (you are not stopped *at the door*), not "no account ever". |
| 6 | Pricing · Free | "No card, no account to try" | "No card to try" | Same ADR-003 reason. `ONBOARDING §2` free tier is "no card, no account" for *trying*, but export needs identity; the shorter line cannot be read as "no account ever". |
| 7 | Pricing · Pro | "On-model renders (E4)" | "On-model renders (Pro)" | `E4` is an internal ticket id, not seller-facing. Pro/on-model is `BRIEF §35`, `PRD US-4`. |
| 8 | Pricing · all plan CTAs | `https://app.snaplist.example/checkout?plan=…` with a bare "Choose …" button | `/pricing?plan=…` link + visible "launch placeholder" pill, plus a paragraph: "do not take payment today" | Task item 3. `apps/api/routers/billing.py` `POST /v1/checkout` answers **501**; a `/checkout` URL implied a working Stripe session that does not exist. |
| 9 | Pricing · Stripe note | "Stripe Checkout hosts the payment form…" (present tense) | "…do not take payment today. When billing ships, Stripe Checkout will host…" | `APPSTORE-RISK §1.2` — Option A is **intended**, `UNVERIFIED`/`[COUNSEL]`, not live. |
| 10 | Hero + footer | (no placeholder disclosure) | Footer: "This is a pre-launch page. App and checkout links point at app.snaplist.example placeholders and do not take payment." | Task item 3; keeps the page honest about every `.example` link, not just checkout. |
| 11 | Before/after sub | "the parts of listing prep that eat the most time" | "the fiddly parts … that a phone photo alone cannot fix" | Unmeasured superlative. `METRICS.md` has zero measured values; removed the time claim, kept the true mechanism. |
| 12 | Asset pack sub | "Everything the app produces…" | "What the app produces… eBay gets a file; Poshmark and Vinted get copy-assist rows, not an upload." | `EXPORT.md` §3–4: Poshmark/Vinted are copy-assist, not bulk upload. |
| 13 | Nav "Export guide" → `EXPORT.md` | Dead link (`.md` not served from `apps/web`) | Nav points to `#pack`; footer names `docs/EXPORT.md` and `docs/METRICS.md` as repo docs, "neither is served on this site yet" | `apps/web` ships only `index.html`; a `.md` href is a 404. Honest reference beats a broken link. |
| 14 | Footer | (links to EXPORT.md/METRICS.md as if served) | Same, as `<span class="src">` doc references with the "not served" note | Same as 13. |

**Claims checked and left unchanged because they are accurate:** the `8–19 minutes` baseline
(`PRD §0`/`§3.2`, labelled unverified); "up to 10 keywords", "title ≤ 80 characters",
"eBay File Exchange CSV (header matches eBay's template)" (`EXPORT.md` §1, `CONTRACTS.md`);
"copy generator will not state a brand or fibre the photo did not support"
(`packages/shared/src/listing/copy.ts`, `EXPORT.md` §5); "you stay in control of price and
category" (`EXPORT.md` §1, §5); "$19 / 100 items", "$49 / 400 items", "≈ 19¢"
(`BRIEF §35`, `ONBOARDING §4`); "3 successful exports", "re-downloads free", "does not expire"
(`ONBOARDING §2`); "Poshmark & Vinted copy-assist (paste, not upload)" (`EXPORT.md` §3–4).

### Accessibility changes (only where deficient)

- Before/after diagram: `role="img"` + a descriptive `aria-label` on the container (the SVGs
  stay `aria-hidden`); the caption is now a `<figcaption id="ba-caption">` referenced by the
  slider's `aria-describedby`, so a screen-reader user hears it is a mock. Was: no accessible
  name at all.
- Honest box heading demoted `h2` → `h3` (it was a second `h2` inside a section that already
  has one, producing a skipped/flat outline). Section headings unchanged.
- Nav gained `aria-label="Primary"`.
- **Not changed:** the muted colour `#6b6b6b` is 4.72:1 on the paper background and 5.33:1 on
  white cards — both pass WCAG AA for normal text, so the palette was left alone rather than
  churned. No `<img>` elements exist (the diagram is inline SVG); nothing else needed `alt`.

### What is NOT verified

- **No screenshot.** This environment cannot render or capture the page, so the visual result
  (layout, the slider, the "launch placeholder" pill inside the buttons) is described, not
  shown. `E7-T5`'s acceptance command in `PLAN.md` asks for a rendered screenshot path; that
  step is still owed by whoever has a browser.
- The placeholder links resolve to `app.snaplist.example` by design; they are not tested for
  200 because there is nothing to serve yet.
- No claim on the page is measured. That is the point: `docs/METRICS.md` has zero measured
  values and the page now says so in the hero and in "Honest claims".
