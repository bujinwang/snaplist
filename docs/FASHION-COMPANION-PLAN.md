# SnapList — Fashion Companion engineering and acceptance plan

Product authority: [Fashion Companion PRD](FASHION-COMPANION-PRD.md). Isolation decision:
[ADR-012](ADR-012-fashion-companion-boundaries.md). This is staged engineering for the
full product; each increment has independently verifiable acceptance. It does not supersede
the existing seller release or grant production/live-provider permission.

## 1. Dependency sequence and file responsibilities

No scope is "done" until its behavior and failure modes have actual evidence. Paths below for
future persistent/API work are indicative until a reviewed contract defines them.

| Increment | Deliverables / boundaries | Acceptance / dependency |
|---|---|---|
| FC1 local wardrobe + Today + profile + gap domain | Pure local `apps/mobile/src/style/` types/engine; deterministic tests; accessible unconfigured-mode Style surface, explicit fictional sample vs manual test inputs, ephemeral state until persistence proof. Existing seller controls untouched; no actual products/providers or background jobs. | Unit tests for complete candidate IDs, category/weather/exclusions, order/uniqueness, invalid/empty input, unavailable item, unsupported preferences, gaps; browser test actual controls and empty/denial states, typecheck, existing seller test regression; no external requests. |
| FC2 personal wardrobe CRUD, asset entry and lifecycle | Partitioned personal storage and versioned lifecycle, manual entries first; explicit sample reset; account generation/subject fence; authorized photo/import only after privacy/identity review. Add separate adapters/storage contracts, migration only local disposable. | FC1; two owner/switch/race/removal tests, actor from trusted session, update invalidation and permission-denial fallback, export/delete scope and stale signed asset denial. Device local test with generated assets, no actual photos or permissions without consent. |
| FC3 full outfit planning, saved looks, worn feedback | Manual chosen context, forecast/calendar/notification adapters **only after approval**; swap/lock and re-rank; history, chosen timestamp/time zone, schedule and editable learning; incomplete looks honestly labeled. | FC2; fixtures for changes in activity/dress/date/weather, future and expired inputs, item availability changes, partial logging, profile reset, duplicate prevention, manual control, denied/wrong/no context fallback. Explicit authorization + provider verified evidence before external integration. |
| FC4 Shop Smarter | Distinct category evidence engine, budget/range/currency and wishlist/cadence UI; partner/catalog adapter only when approved, freshness/price/stock proof and disclosure. | FC3; offline no-product/no-gap and conflicting preference tests, actual product candidate validation only with approved sandbox, cadence snooze/off and no auto-checkout, no spend or merchant integration. |
| FC5 Discover & Travel | Editable user-selected style descriptors, culture/tradition and event preferences, travel capsule/packing; inspiration/preview/sharing adapters only with reviewed rights and consent. | FC3/FC4; opt-in/remove/reset tests, culture/creator unsupported behavior, no inferred demographic/appearance rules, multi-city dedup/checklist, sharing redaction/revocation, provider fidelity if approved. |
| FC6 Resell & Reuse bridge | Wardrobe wear stats, keep/repair/donate/sold transitions, explicit approved asset/attribute copy into separate seller draft; retain existing capture/review/export pipeline. | FC2/FC3; cross-account/invalid category/version tests, exactly-once bridge/retry, source retained, no implicit public sharing, submission/payment disabled, original export/usage/contract regression. |
| FC7 Release integration and operations | Reviewed personal identity/schema, data lifecycle and operational limits, permissions/notifications, accessibility, cost/quality evidence, merchant/affiliate/billing/legal controls; actual native/web end-to-end. | All prior increments; independent security, privacy, legal/provider approval, real service readiness verification, monitoring/rollback. No live deployment without separate go-ahead. |

## 2. Component and test boundaries

- **Domain (engine)**: pure TypeScript helpers, no IO. Input validation, deterministic
  filtering and ranking, output explanations; invalid inputs fail closed or produce labeled
  insufficiency. Unit test with explicit synthetic fixtures and exact expected IDs, not
  snapshots of marketing claims.
- **Client UX**: visible local-mode label, user controls for wardrobe/profile/context,
  readable labels, keyboard and screen reader support, no dependency on personal data or
  a purchase. New surfaces do not hide or replace existing Capture/Review/On-model/
  Export/Drafts. Verify real browser interaction in an isolated session, then separately
  authorized local device testing; JS/DOM success is not native-camera or delivery proof.
- **Storage/identity**: current account context/generation terminal fencing; test two
  distinct owners, old account read/write completion, active signed URL, dedupe/asset
  joins, unauthorized cross-owner key guesses, logout/re-login, retention, and delete.
  Use only disposable resources for migration and integration tests. Keep fixtures out
  of production and personal demo sessions.
- **Providers**: explicit opt-in integration boundary, validated input/output, provenance,
  timeouts/staleness, cost controls and honest failure UX; default no credentials/network.
  Confirm permission and scope for any real photo or personal context. No guessed product
  facts, no shop link if unverifiable, no unapproved fallback.
- **Seller bridge**: exact new owner-scoped record and copy provenance, validated schema
  mapping and explicit user confirmation for any live route. Seller jobs/exports/usage
  and current frozen contracts remain unchanged. No provider or billing authority.
- **Analytics**: existing seller event names remain frozen. Companion event proposal
  requires a reviewed separate/versioned schema and privacy minimization; first slice
  reports local unit/browser evidence, does not emit new seller events or log raw personal
  preference/context/photo data.

## 3. Minimum evidence matrix before claims

| Case | Expected machine- or user-observed result |
|---|---|
| Outfit incomplete / no available wardrobe | No false complete outfit; explain missing role/requirement; do not insert a product or seller stock |
| Duplicate ID, invalid values, nonfinite temperature or budget | Validate or safely reject; do not return duplicate or unavailable IDs, no fabricated recommendation |
| Cold/snow/rain vs warm/manual context | Correct conservative layer/footwear eligibility with known tags, abstain if no verified option; explain rule/limitation |
| Clothing archived, unavailable, in laundry / changed owner | Existing result marked stale or regenerated; cannot select stale item as owned/ready |
| Soft style preferences vs hard explicit exclusions and dress rules | Score/edit independently; hard constraints prevail, unsupported style/creator does not become a demographic rule |
| Budget, owned alternatives and shop off | Recommendations show gap rationale only when justified; no false live catalog, price or buying authority; suppress when disabled |
| User switches during asynchronous request | Old owner response discarded, no unintended stale save/export/delivery; exact actor check server-side |
| Preference consent revoke/reset, export/delete | Remove processing/access as promised; export only own selected data; derived results/caches invalidated; deletion verified not presumed |
| Data-source denial, timeout, stale or offline | User can switch to manual context; distinguish known data from simulated/unavailable; retain choices and no surprise call or charge |
| Existing seller flow | All previous offline/frozen-contract smoke and tests pass, disabled paid paths remain blocked |
| Accessibility and mobile | Focus/labels/touch targets, nonvisual reasons and clear states; actual target-device evidence separately from browser |
| Layered UX | Outfit, manual edit, history, shopping control, travel pack and explicit seller handoff all accessible from intended entry point as features land |

## 4. Measurement and release quality

All values **UNMEASURED** at plan creation; no fabricated adoption or effect size. Define a
privacy-minimized and separately versioned measurement contract before telemetry; record
denominators and selection bias, collect no sensitive preference values, location, calendar,
raw photos or names in aggregate analytics. A fixture pass is a correctness signal, not
a product-retention measure.

| Measure | Definition / evidence needed |
|---|---|
| Intake usability | Median/p90 active time from item capture or manual start to customer-confirmed record; report by method and separate manual review corrections |
| Recommendation correctness | Share of displayed complete looks satisfying exact availability, item uniqueness and reviewed hard constraints over a named diverse test set; critical violations must be zero in gate fixtures |
| Recommendation quality | Accepted/saved/worn among eligible presented owned looks and self-reported suitability; separate skipped, edited, incomplete and insufficient context; compare against a prespecified baseline |
| Daily and weekly usefulness | Active cohort days returning to Today, recorded wearing/feedback and wardrobe utilization; define cohort window and distinguish app open from use; opt-in and deletion honored |
| Shopping usefulness | Dismissed/saved useful gaps, matched owned outfits from explicit reasoning, no-purchase alternatives, and voluntary post-purchase feedback if authorized; not click or spend maximization |
| Trust/privacy | Access denial, cross-owner attempts refused, no stale account mutations, no unapproved provider requests or false product availability; track correctness incidents without raw sensitive data |
| Reliability/cost | p50/p90 end-to-end by operation, failure/retry rates, provider cost and quota only after approved integration, local fixture costs separately; cap and fail closed |
| Commerce and resale | Verified actual authorized link/export delivery events and user confirmation, never infer purchase/sale/revenue from recommendation/export |

Set product outcome thresholds after a representative opt-in baseline, not arbitrary
marketing numbers. Existing seller release metrics still apply to seller workflows.
Every increment records exact commit, test command, results, skipped/unmeasured portions
and outstanding gates. Synthetic/pure logic tests, actual device/browser verification and
actual provider evaluation are distinct evidence. See [QA](QA.md) and
[offline readiness](OFFLINE-MVP-READINESS.md) for the existing seller path.

## 5. Explicit launch holds

Before any connected real-customer release, complete identity and RLS/asset lifecycle
review, privacy/legal data retention and consent, security review, provider licensing and
authorization, measured quality/cost, account/notification unsubscribe, commerce disclosure,
billing/entitlement review, and user launch approval. No real data, provider calls, shopping,
payment, notifications, publication or production deployment during the local development
increments. No calendar/location/photo permission request as a shortcut to demonstrating UI.

## 6. Integrated local milestone and readiness boundary

The initial Style surface now supplies a complete **local test journey**, rather than a
seller-only MVP: manually entered wardrobe and profile, Today suggestions grounded in
owned available items and manual context, explicit choice/swap, dated wear logging and
date-range utilization, optional user-entered cost per recorded wear, and on-demand
shopping category gaps. An optional weekly/monthly foreground review uses user-entered
dates and exact-period acknowledgement/dismissal. Off by default, it does not schedule
notifications or fetch a clock, forecast, calendar, product, availability or price.
Unlogged days are not evidence of non-wear. Color swatches are metadata, not garment photos.

The routine work is covered by actual isolated desktop/mobile-width browser journeys,
including the unchanged seller flow, and pure domain tests. This is not native-device,
real-customer, notification-delivery or persistence evidence. Style entries and wear
history remain session-only; explicit fictional sample and manual entry reset each other.
No external service request is part of this development journey.

Two independent FC2/FC6 foundation contracts are added without wiring them into runtime:

- [Disposable personal wardrobe SQLite fixture](../apps/api/fixtures/README.md): owner
  capability, revision conflicts, lifecycle/tombstones, profile, export and rollback
  tested using generated data only. It is neither a mounted API nor a production
  database contract, and does not establish authentication, RLS or secure erase.
- `apps/mobile/src/style/wardrobeIntake.ts`: pure, mock-only, explicit selection and
  preview contract for a bounded seller-draft-to-personal-wardrobe intake. It is not
  connected to the historical seller draft queue; no implicit import or mutation,
  asset movement, background job or account access is enabled. The reverse wardrobe
  resale/export direction still requires its own reviewed contract.

Next gates: verify real identity/account separation and approved persistence lifecycle
(including wear history), then integrate scoped intake only through those reviewed
boundaries. Broader outfit planning and packing beyond the local event capsule,
reviewed inspiration sources, real context and wardrobe assets, reviewed product evidence,
scheduled delivery and commercial readiness remain separate work. All launch holds in §5 remain in effect.

### Discover and Travel local increment

The local Style surface now includes an editable session-only inspiration library:
explicit user-entered fictional reference traits and optional descriptive creator,
culture and tradition labels. A bounded match uses current owned and available
wardrobe metadata, the manually entered Today context and hard profile exclusions.
Each candidate shows matched/unmatched traits, and unsupported or unmatched inputs
abstain rather than fabricate a look. Labels are not identity or endorsement evidence.
The visual outfit board uses labeled color swatches and expandable matching rationale;
it is not a product image, actual garment photo, fit prediction or virtual try-on.

Travel supports multiple dated events (including multiple events on one day) with
manual event/activity/dress/weather context and explicit garment reuse preference.
Suggestions show per-event owned outfits or no-match reasons and a deduplicated list
of selected owned pieces. This bounded capsule heuristic is not a guarantee of
minimum luggage, complete packing, laundering, hygiene or real weather protection.
Travel and reference state reset with the local closet. Neither sends alerts, accesses
calendars or clocks, imports media, looks up creators or cultures, purchases products
or books travel. Actual local browser acceptance is separate from native-device and
real-user release evidence; identity, consent and persistence gates still apply.

### Optional fictional catalog evidence

Shop Smarter has a separate, off-by-default sample-only catalog panel. Explicitly
load the fictional closet and enable examples; manually enter an as-of date and
optional fictional size/region/brand/required or desired style criteria. The pure
example matcher recomputes current category gaps and budget, verifies exact owned
candidate IDs, filters duplicate IDs/owned metadata and excludes observations more
than 30 days old or future-dated relative to the supplied date. The panel shows
whole-cent example amounts and provenance, not verified products, actual size or
stock availability, fit, current prices, price quotes, retail links or a cart.
No examples are inserted into the owned wardrobe or used as outfit pieces. Manual
closets cannot enable this panel; disabling/resetting clears its criteria and date.
The existing on-demand category gaps and optional foreground cadence remain
independent. Real catalog providers, rights, suitability, pricing/stock accuracy,
commerce and scheduled delivery still require separate reviewed release gates.

### Scoped HTTP fixture vertical slice

A distinct browser-test entry under
[`apps/mobile/test/wardrobe-fixture`](../apps/mobile/test/wardrobe-fixture/README.md)
exercises the disposable personal wardrobe through actual loopback HTTP and SQLite.
Generated garment/profile controls require an explicit workspace load. Create,
edit, availability and delete operate on exact server-issued IDs and revisions;
the UI discards stale snapshots and confirms mutation receipts against a coherent
server readback. The same shared style engine previews only actual server-read
active owned items and the saved fictional profile. Browser reload starts
unloaded and an explicit read restores the fixture data. Synthetic concurrent
edits, rotated scope and separate owner boundaries fail closed.

This is a connected **test-only** persistence milestone, not persisted normal
Style data. The runner injects a public test view epoch, holds private fixture
capabilities server-side and creates/removes its own disposable database.
The normal app entry, seller routes, package main and provider configuration
remain unchanged; no test endpoint is mounted by production. Real authentication,
authorization/RLS, durable production schema and migration, privacy/consent,
retention/secure deletion, native-device and live-service verification are still
release holds.
