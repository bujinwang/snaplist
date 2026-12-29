# SnapList distributed engineering kickoff

Status: 2026-12-29. This is a coordination record for the existing SnapList project, not a rewrite of its PRD, frozen contracts, or ten role prompts. Product owner retains release, spending and commercial decisions. Chief Architect / integration lead owns acceptance and reviewed merges.

## Starting baseline

- Master rebaselined to `9018a19` after the existing Stripe Checkout feature and quota cross-process race fixes; local checkout fast-forwarded without overriding existing edits.
- Existing PR [#79](https://github.com/bujinwang/snaplist/pull/79) (billing migration/Stripe price checks, head `aab27e9`) is open; previously green CI is not a new local verification. Independent review must occur before merge.
- `agents.json` and `prompts/00-lead.md` through `09-integrator.md` already define roles. They remain the authoritative work-scope templates; follow `BRIEF.md`, `docs/PLAN.md`, `docs/CONTRACTS.md` and `docs/QA.md`.
- SnapList is public. Never commit customer photos, credentials, API keys, provider tokens, private usage records or unapproved third-party data.

## Roles and independent ownership

| Intended tool / role | Scope | Isolation and acceptance |
|---|---|---|
| Chief Architect / Codex integration | Frozen contract, branch and integration review, dependencies and release | Do not rewrite architecture without ADR; reconcile all results honestly |
| WorkBuddy / PMO + product | `docs`, milestone/priority dashboard, unit economics and legal-review checklist | Source evidence, explicitly verified assumptions; no legal certification |
| Codex / backend | `apps/api`, `infra/migrations`, billing/quotas | PR #79 review first; no provider activation or production DB/deployment |
| Claude Code / mobile | `apps/mobile`, existing capture/review/export, offline drafts | Dedicated mobile worktree; prior Claude login issue means fallback must be labeled, not claimed as Claude |
| DSH / vision, then VTON | `packages/vision` | E1→E2→E3→E4 sequential; never two owners in same tree. Synthetic fixtures and clear stub/provider labels, no real model spend |
| Antigravity / web and independent UX | `apps/web`, read-only accessibility/claims and integration review | Separate worktree; actual Antigravity output verified before attribution; no actual checkout or external actions |
| Hermes / QA + eval | `evals`, independent local baseline and checks | Existing Hermes access may be unavailable; use named fallback and distinguish verified vs unmeasured |
| Growth / listing export | `packages/shared/src/marketplaces/` and copy only | eBay first; respect frozen schemas and mobile ownership of analytics |

Existing coding tools may use their already-configured accounts only; no new paid service or API setup. Record actual tool usage, not just intended assignments. Kickoff worktrees and tasks must not interfere with a pre-existing WorkBuddy checkout.

## First sprint

1. Review billing guard PR #79, run local checks against explicit synthetic fixtures; no Stripe request.
2. Independently verify the current baseline with `make contract lint test` and `make evals`. Empty telemetry is inconclusive, not a pass. Verify photo fixture → item/job → reviewed attributes → eBay CSV, explicitly labeled stub where appropriate.
3. Parallel mobile first-run/capture/review/export, one vision workstream, and web accessibility/claim review. Each has an isolated branch and acceptance evidence; no overlapping shared contracts or vision modules.
4. Prioritize one concrete defect per workstream; open focused PRs and perform independent review before merge. Do not submit to stores, deploy a backend or activate live Stripe/model APIs without owner approval.

## Gate

All work follows the existing honesty discipline: use exact commands and actual evidence; `MEASURED`, `ASSUMPTION` or `UNMEASURED` as defined. Maintain frozen contract parity; any change requires explicit ADR and synchronized code/version. A passing stub, unit test or empty telemetry is not evidence of real model quality, speed, cost, a successful production checkout or commercial readiness. Real image/model evaluations need approved dataset, privacy and cost review.
