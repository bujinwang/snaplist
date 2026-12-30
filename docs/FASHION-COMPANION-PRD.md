# SnapList — Fashion Companion product requirements (v2 direction)

**Status:** accepted product direction; requirements below are targets, not shipped features.
**Scope:** a full personal wardrobe and styling companion, with the existing seller workflow
preserved. Delivery is staged to verify each capability, not to redefine the intended product
as a limited resale MVP.

## 0. Document precedence

This is the product requirements authority for the **new personal fashion companion**.
[BRIEF.md](../BRIEF.md), [PRD.md](PRD.md), [PLAN.md](PLAN.md), and ADR-005 document the
historical seller product and still govern that unchanged flow. The v1 brief's exclusions
of a consumer stylist/wardrobe are superseded **only for the companion** by this direction.
Its technical requirements, frozen seller contracts, and trust constraints remain applicable.
No seller routes, item/job/export semantics, or pricing/entitlements are implicitly changed.
See [ADR-012](ADR-012-fashion-companion-boundaries.md) and
[Fashion Companion plan](FASHION-COMPANION-PLAN.md).

All product claims are currently `UNMEASURED` unless independently measured and explicitly
recorded. Research hypotheses are not a verified feature-popularity ranking or commercial
forecast. Offline fixtures establish behavior in that scope, not actual model quality, real
provider availability or suitability for launch.

## 1. Outcome and principles

Help customers make the most of what they own, choose a credible outfit for their actual day,
discover their personal style, and make considered purchase, reuse or resale decisions.

- **Own first.** An outfit is assembled from the customer's available, owned wardrobe.
  Suggestions do not require a purchase, and missing requirements are surfaced rather than
  silently filled with an item the customer does not own.
- **Personal, contextual, editable.** Customers decide which preferences, activities, event
  requirements, style influences and traditions matter. "AI" is not a substitute for
  predictable controls or manual choice.
- **Complete looks.** Tops/bottoms or a dress, weather-appropriate layers, shoes, and bags and
  accessories when appropriate. Partial looks are labeled as such; do not present one as a
  complete recommendation.
- **No automatic commerce.** Shopping recommendations are separate from today's wearable
  outfits; customers decide whether to save, buy, donate, repair, or prepare a listing.
- **Trustworthy and inclusive.** Respect explicit fit, comfort, accessibility, budget, dress
  code, and cultural/traditional preferences. Personalization is optional and nowhere assumes
  belief, ethnicity, gender, or nationality from appearance, name or location.
- **Private by default.** Clothing, photos, calendar details, location, preferences, and
  wearing history are not public profiles. Avoid collecting more detail than needed and
  provide controls for storage, personalization, sharing, and deletion.

## 2. Product surfaces

### F1 — My Wardrobe

- Import one item or a batch: manual entry, camera/library when separately authorized, and
  supported purchase/receipt imports only after integration and privacy review. Show
  recognized fields for confirmation, and retain editable attributes including category,
  color, fit, fabric, size label, style/occasion tags, season/layers, brand (when known), and
  optional care and purchase details. Never guess a measurement, product identifier or brand
  as fact.
- Include tops, bottoms, dresses/one-pieces, outerwear, footwear, bags and accessories. Allow
  user-defined groupings (home, work, different closets, seasonal rotation). Distinguish
  available, in laundry, unavailable, archived, lent, and disposed/sold states. Store a
  separate availability history as needed; do not permanently delete an item merely because
  it is unworn.
- Browse, search, filter, correct, duplicate only intentionally, and bulk manage. Detect
  likely duplicate photos or entries, prompt rather than silently merge. A customer with a
  handful of clothes can obtain useful results without cataloging an entire closet.
- A wardrobe record is for personal owned clothing and is distinct from seller stock or draft
  listings. Explicit import from an eligible personal asset is supported only through the
  bridge defined in ADR-012.
- **Acceptance:** item edit/archive/availability/undo affects current suggestions, no stale
  unavailable record can be selected, and one account/dataset cannot observe the other.

### F2 — Today: outfit planner and daily stylist

- Ask for or receive (with consent) a customer-selected date/time, time zone, local weather
  forecast with freshness, event/occasion, dress code, activities, indoor/outdoor exposure,
  transport, desired comfort/layers, and whether a bag or special gear is needed. Every
  automated source is optional with a manual alternative; no calendar or location
  permission is prerequisite for a basic outfit. Show the context used, source (manual or
  provider), and elapsed freshness. Never imply a sample is a live forecast.
- Generate a small ranked set of distinct, wearable outfits. Different combinations, not
  permutations of the same pieces. Show actual wardrobe item names, image when available,
  why the outfit matches the selected day, and which preferences were considered. Hard
  constraints (availability, explicit exclusions, user-required dress/gear/coverage and
  weather suitability) take precedence over preferences. Missing data may require
  confirmation or produce no appropriate complete outfit. Never promise protective or
  specialist clothing safety on guessed tags.
- Swap or lock an item, rerank compatible owned alternatives, choose/save an outfit, plan
  ahead, manually edit or make an outfit independently, and record worn/skip with one tap.
  Logging a partial outfit is allowed and remains explicitly partial; a skipped day is not a
  negative preference automatically. "Why this look?" should state specific reasons, not a
  fabricated confidence score.
- Optionally preview on a personal avatar with consent. A visual simulation is a styling
  aid, not proof of fit, color, size, weather resistance or body appearance; provide a
  non-photo alternative.
- Offer an opt-in morning or chosen-time suggestion, notification quiet hours, pause, time
  zone changes, and an understandable limit on persistence. Customer can change day context
  or frequency and stop notifications independently of account deletion.
- **Acceptance:** all displayed owned IDs are current and distinct; incompatible/not ready
  items cannot appear as usable; date, activity, explicit rules, rain/snow, temperature and
  manual overrides exercise different results. A winter or formal outfit with missing
  required pieces explains insufficiency; no purchase is presented as an owned piece.

### F3 — My Style: preferences and personal fashion profile

- Guided or direct settings: optional favorite colors, styles, fit/comfort/sizes, brands,
  preferred/avoided colors and garments, budget/range and currency, activity and lifestyle,
  local fashion preferences and style inspirations. Users can skip, edit or reset every
  input and distinguish strict requirements from soft preferences.
- Users may explicitly select traditions, cultural contexts, religious/modesty or dress
  preferences they wish to apply; they decide when these apply. A holiday/event can define
  clothing requirements without labeling the user's identity. No model may infer a protected
  attribute or a rule from a photo, face, name, address, location or observed wardrobe.
- Optional favorite public figures/creators or user-provided inspiration. Translate styles
  into neutral, editable descriptors (e.g., palette, silhouette, layering, accessory style)
  only from selected or licensed reference material. Do not imply endorsement, clone
  likenesses, fetch personal/private material or invent a style from a creator's name. Mark a
  selected influence as unsupported until a valid style description exists.
- Learn with explicit feedback (saved, worn, skipped, dismissed, incorrect), show and allow
  users to edit learned signals, control whether feedback affects recommendations, and
  reset them without losing the closet.
- **Acceptance:** unselected traits are neither inferred nor used; explicit changes alter
  allowed/soft rankings as intended; contradictory inputs are surfaced with a clear
  override or abstention. Preference reset clears derived signals as well as source inputs.

### F4 — Shop Smarter: periodic curated wardrobe gaps

- Default shopping is a separate user-invoked surface. With separate opt-in, generate a
  weekly/monthly or custom-cadence shortlist of categories with genuine wardrobe gaps,
  replacement needs or opportunities to reuse more owned clothing. Support disabling or
  snoozing shopping and negative feedback. Do not reward impulsive quantity.
- Explain gap evidence (missing coverage, category, upcoming event, recurring missing slot,
  compatible owned garments/outfits). A gap need not have a product available. Offer
  no-purchase alternatives such as use/repair/recombine an existing piece, borrow when
  customer chooses, or simply defer.
- Before recommending a retail item, require authorized product data with provenance,
  checked price/currency, region, stock/freshness, and size/fit uncertainty. Rank for
  compatibility, explicit preferences, budget, comfort and usefulness; disclose affiliate
  or sponsored status prominently. Compensation must not silently override fit or budget.
  Products may be new or second-hand, depending on preference.
- User can compare, save a wishlist, set an optional price alert, remove recommendations,
  or navigate to the verified merchant with explicit action. Do not create carts, place
  orders, submit payments or create merchant accounts without separate approval. Initial
  offline implementation surfaces category-level suggestions only (no fictional products,
  prices, stores or availability).
- **Acceptance:** available owned alternative suppresses a duplicate gap, and candidate
  products that cannot be substantiated are not shown as buyable. Budget/currency and
  explicit requirements are validated. Disabling shopping means no promotional notifications
  or commerce suggestions.

### F5 — Discover & Travel

- Use a customer's approved inspiration references and editable style descriptions to
  assemble a compatible owned look. Customer can save ideas for local fashion, festivals,
  activities and traditions without a public profile or social network. Unsupported
  preferences are transparent; no scraping or copying a person's likeness.
- Build a travel capsule from a customer-provided date range, destinations, anticipated
  activities, dress rules, forecast/manual climate inputs, packing limitations and laundry
  access. Produce proposed outfits and a deduplicated packing checklist that differentiates
  what is already owned, unavailable, and optional. Show uncertainty when availability and
  weather are unknown; allow manual overrides and checking off packed items.
- Optional look sharing and consultation/stylist workflows require explicit item-by-item
  or collection-level sharing, revocation where feasible, and clear recipient audience.
  Calendar, precise location, preferences and photos are not shared by default.
- **Acceptance:** multi-city or changed weather/dress plan updates only affected looks,
  checklist counts no duplicate entries without explicit quantity, and sharing contains
  only explicitly selected fields/assets.

### F6 — Resell & Reuse

- Wear history and inventory tools allow customers to find underused clothing, consider
  outfits, repair, retain, donate or prepare a seller listing. Wear counts and cost-per-wear
  calculations use recorded wears and customer-entered or verified cost, label unknowns, and
  do not diagnose neglect or prescribe disposal from incomplete data.
- User-controlled bridge copies eligible confirmed wardrobe attributes/assets into a separate
  seller draft, preserving provenance. Review seller listing facts before export. No
  automatic sale, publishing, checkout or reuse of private avatar/calendar/style profile
  in a listing. Existing seller photo-to-asset pipeline, review and export remain reachable.
- Keep, sold, donation, transfer and repair actions are deliberate; listing export does not
  establish a sale or change ownership. Availability changes only on explicit transition.
  User can undo a mistaken local action before irreversible deletion.
- **Acceptance:** creating a draft leaves personal record intact until chosen transition;
  seller-item ownership/asset isolation, honest export/delivery and disabled billing
  boundaries continue to pass existing tests.

## 3. Full product journeys and acceptance

| Journey | Required outcome |
|---|---|
| First closet setup | Start with minimal/empty preferences; import a few items or explicitly enter a sample workspace; get a useful outfit or precise insufficiency, not a forced signup or shopping wall. |
| Context tomorrow | Prepare tomorrow's weather, work meeting, commute, and evening activity; inspect and change context; get usable saved looks respecting chosen rules. |
| Feedback | Swap an owned piece, save and mark worn; update preference deliberately; archived/laundry item is never selectable again unless restored. |
| Personal culture/style | Select an applicable tradition and an inspiration style descriptor; compare before/after, understand what changed, disable and reset it. |
| Shop smarter | Find actual gaps; see why compatible, price/availability evidence if authorized, and an option not to buy; snooze shopping without losing the daily stylist. |
| Travel | Build and edit a capsule for changing climate/activities; checklist and outfits reuse current owned assets. |
| Wardrobe-to-seller | Select one owned item, confirm copy, inspect seller draft and choose an appropriate export; original wardrobe data remains private and unchanged. |
| Account lifecycle | Switch accounts including while reading/saving, export own data, revoke inputs and notifications, delete personal workspace; no other owner's data, cached results, or delayed request is exposed. |

## 4. Commercial/operational release constraints

Core organization and daily usefulness should remain usable independent of a purchase;
advanced styling/preview, additional services, and seller tools may have separate usage
limits eventually. Pricing, entitlement, paid service integrations, affiliate and
subscription treatment are **not specified or activated by this PRD**. Existing seller
entitlements and disabled payment controls remain intact. Never use a customer's financial,
identity, calendar, location or personal imagery for advertising without explicit, scoped
permission. Provide accessible mobile and desktop experiences (readable text, labels,
keyboard/focus, touch target, visual and nonvisual explanations).

A real customer release needs verified identity, server ownership and deletion tests;
secure storage/transport; data processing/retention review; actual provider authorization,
cost/accuracy and licensing review; notification consent; operational readiness; marketplace
and affiliate disclosure; billing/legal sign-off; and independent release validation. Until
then, use offline synthetic evidence or scoped manual test inputs only as described in ADR-012.
