# ADR-012 — Separate fashion companion domain and reversible delivery boundary

- **Status:** product scope and isolation decision accepted; new persistent/API contracts
  below are proposals requiring implementation and review, not an active service.
- **Date:** 2026-12-29
- **Affects:** new fashion companion only; v1 seller contracts and controls remain frozen.
- **Related:** [Fashion Companion PRD](FASHION-COMPANION-PRD.md),
  [plan](FASHION-COMPANION-PLAN.md), [ADR-003](ADR-003-anonymous-session.md),
  [ADR-005](ADR-005-v1-scope-and-billing.md), [CONTRACTS.md](CONTRACTS.md).

## Context and decision

SnapList has a seller-oriented asset/draft/export pipeline. A personal wardrobe is not
seller inventory: selecting a daily outfit must not expose seller stock, generate billable
work, modify a listing, or send a personal profile to a marketplace. Recommendation inputs
include optional private preferences, event context and style inspirations, which require
different policy from seller attributes. Keep separate namespaces and immutable boundary
semantics. Reuse the current stack and carefully reviewed image/assets components, not a
second production system. Do not activate providers or production accounts to test the first
slice.

```text
User-selected context + Style profile + Available owned wardrobe snapshot
  -> deterministic completeness / hard constraints
  -> explainable rank -> outfit plan, edits, feedback
  -> [separate, opt-in] category-level gap analysis -> product candidates (later)
Personal Wardrobe -- explicit reviewed copy of eligible assets/attributes --> Seller draft
                                  (no automatic transfer, export, billing, publication)
```

### Domain/entity boundary (proposed persistent model, not a wire schema)

| Record | Ownership and intent | Required lifecycle constraints |
|---|---|---|
| Personal wardrobe item | Stable wardrobe ID, owner, verified/correctable fields, source/provenance, availability | Owner only; version changes invalidate recommendations; archive/delete disposition distinct from sale |
| Personal asset reference | Owner-scoped reference to photo/derived content; explicit consent and provenance | Authorize access at read/write; reference-count or copy across bridge; private by default |
| Style profile / preferences | Owner; explicit selected tags, style descriptors, rules, exclusions, budget/currency and opt-ins | Distinguish hard vs soft and explicit vs learned; no inferred protected attributes; revision/reset |
| Context snapshot | Owner; intended date/time-zone, manual or authorized weather/event/activity/dress/gear inputs; freshness | No guessed current weather; minimal context, avoid retaining raw calendar/location; choose/purge |
| Outfit plan / feedback | Owner; immutable recommendation snapshot with item/wardrobe/profile/context revisions, ordered item references; explicit user saves/wear logs | Invalidated on item state/owner change; no inference from non-use alone; reproducible explanation/version |
| Shopping gap / candidate / alert | Owner; category gap evidence, compatibility, price/currency/availability provenance (real candidates only), alert opt-in | Never mark unowned product as owned; explicit dismissal/delete and consent revocation; no automatic order |
| Seller bridge audit | Source wardrobe ID, authorized destination seller draft ID, explicit action/version and eligible copied fields | Owner and both resource checks; idempotency; preserve source; seller job/publication/payment remain separately guarded |

API/storage implementation may introduce a separately versioned companion contract namespace only
with an ADR, ownership/isolation tests, and synchronized shared schemas if crossing the wire.
Do not add `shoe`/accessory/wardrobe enum values to existing seller contracts just to fit the
companion. Local companion categories have an explicit mapping (including footwear and bags);
unmapped or ambiguous categories require review before copying into seller attributes. Do not
redefine v1 SKU limits, usage analytics, job states, error enums, item IDs or billing.
No migration touching existing production data is authorized by this decision.

### Local/offline development

The first vertical increment is a local, unconfigured-app-only companion UI and pure rules
engine using explicit sample data or manually entered test values. Synthetic sample wardrobe is
separate, labeled, and read-only/resettable as appropriate; manually edited demo records do
not claim a real-user account or a live forecast, purchase catalog, external personalization,
provider model, or real storage. Start with in-memory state where safe persistence has not
been verified. Keep existing mobile Capture/Review/On-model/Export/Drafts routes and their
boundary behavior. Hide or disable companion path in configured live mode until real
persistence/auth integration is approved and independently verified. Preserve user-owned
demo and simulator state; tests use isolated worktrees and datasets.

Pure local inputs for the initial rule engine are explicit wardrobe category/name/color/
warmth/availability/style-occasion tags, selected profile colors/styles/exclusions/traditions/
favorite creators and budget, and selected occasion/activity/temperature/precipitation/dress
code. These are local TypeScript types, not v1 wire contracts; the exact tested source is
authoritative at implementation time. A selected tradition or creator name is never
automatically converted into an inferred restriction, attraction, ethnicity, or style
stereotype. The local result explains validated matching tags or unsupported inputs.
No item photos, weather lookup, calendar, gen-AI calls, notifications, authenticated data,
shopping/affiliate program, merchant or payment interactions are needed for this slice.
No synthetic product links or implied availability.

### Production and connected gates

1. **Identity**: preserve v1 verified owner semantics. Any future client-side persisted
   wardrobe/profile/result cache is partitioned by verified stable owner and generation;
   no raw auth token in cache key. Until identity is established, no shared owner cache.
   On sign-out/account change, clear visible owner state, cancel/fence pending loads and
   writes, reject stale responses, and require explicit account-merge policy; no silent
   transfer of wardrobe data from guest/demo/seller records. Verify two different owners,
   revoked/expired session, account switch races, export/delete and re-login.
2. **Server**: authorize exact owner on every read/create/update/delete/list/export/bridge and
   derived asset access. Subject comes from validated auth context, not untrusted client
   body. Use database constraints and RLS/service authorization, non-enumerable resource
   handles with explicit owner check, expiring signed URLs, deny cross-owner roles including
   indirect joins and audit records. Never treat resource IDs or anonymous client storage as
   proof of ownership. Isolate uploads and reject unsafe content; no sensitive details in
   error, logs, aggregate analytics or provider requests.
3. **Data lifecycle**: private by default; scoped sharing with verified destination and
   user choice, no default public profile. Document opt-in, data class, retention/reset/
   export/delete, backup and derived-cache lifecycle before any real storage. Account
   export includes own records and appropriate assets in controlled, documented format;
   deletion invalidates active lookup/links and queued work, then handles assets, indexes,
   preferences, feedback and backups according to reviewed retention. Explicitly record
   deletion progress; do not claim success before verified. Do not retain raw calendar
   entries, addresses, precise location, face/body imagery or sensitive style signals
   where minimized derived context suffices.
4. **Context and recommendations**: user-controlled weather location/date/time/weather/event
   preferences; request separately before real calendar, contacts, photos, location and
   notifications; opt-out/revoke independently. Any provider adapter needs verified
   evidence, schema and input validation, rate/cost budgets, staleness and failure handling;
   no fallback to fabricated results or another provider without approval. Do not send
   private information, identity/creator names or any personal image to an external model
   without checked purpose, scope, terms and permission; use local or synthetic tests
   first. No inferred protected traits; personal/cultural preference data is opt-in,
   editable and never required.
5. **Commerce**: no real purchase, cross-posting, affiliate enrollment, seller credentials,
   real payment/billing, subscription or live rollout until separate approval. Curated
   shopping gaps distinct from actual product candidates. Real partner/catalog data must
   link to checked region-specific products/stock/price and disclose sponsor/affiliate
   relationship. Notification suggestion cadence is opt-in; no purchase automation.
6. **Release**: verify contracts, tests, actual device/browser journeys, data lifecycle and
   security; validate model/provider and commerce accuracy and cost on approved realistic
   test inputs. Record source, scope and limitations. Existing seller-only real-service
   readiness gates and disabled billing are not superseded.

## Design consequences

Separate concept means a new wardrobe schema and explicit migration path if built later;
it avoids implicit seller/private-data mixing. A pure engine is testable without live data
or a model, inexpensive and auditable; subsequent AI may assist ranking/explanation but
cannot override validated ownership, availability, budget, context or explicit rules.
Treat sample data, deterministic proof and actual live-provider evaluations as different
claims. The user-facing full product is not complete until all planned journeys meet the
release gates; a passing first slice is not a launch.
