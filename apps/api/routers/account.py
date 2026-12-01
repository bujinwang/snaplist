"""`POST /v1/account/merge` — the explicit, logged merge from ADR-003 §4.

Two ways an anonymous seller becomes a real account, and only one of them touches rows:

1. **In-place conversion** (ADR-003 §3). The seller signs up with email/Apple/Google and
   Supabase's `updateUser` turns the anonymous `auth.users` row into a permanent one. The
   `user_id` does not change, so items, jobs, assets and quota all stay put. **No API call,
   no row copying.** That is the common path and it needs nothing here.
2. **Genuine merge** (ADR-003 §4). The seller signs into an account that *already exists* —
   typically a returning seller who reinstalled. Now two `auth.users` rows own rows, and the
   anonymous one's work has to move. This route does that, once, explicitly.

Why the target identity comes from a header token, not the body
---------------------------------------------------------------
The request is authenticated as the *anonymous* caller. If the body named a target uuid, any
anonymous caller could merge their junk into a stranger's account, or worse, learn whether an
account exists by whether the merge "worked". So the target is proven the same way the caller
is: a second bearer token in `X-SnapList-Merge-Into`, verified by `resolve_merge_target`. The
two identities are then distinct by construction (a token cannot name itself), which is also
the DB's `merged_into <> user_id` CHECK.

What moves, and what deliberately does not
------------------------------------------
* Moves: `items`, `assets`, `jobs`, `usage_events`, `idempotency_keys` — every row's
  `user_id`. The anonymous row's free-tier consumption moves with them and is **not** credited
  back (ADR-003 §4): merging is not a way to reclaim quota.
* Does **not** move: `events.subject`. Analytics rows are append-only history (ADR-008) and
  `anon_<uuid>` is a fact about when the row was emitted. Reports join on the uuid suffix,
  which is unchanged; rewriting the prefix would rewrite history.

Idempotency and the response
----------------------------
A second merge of the same anonymous account returns the same target and `merged_items: 0` —
`profiles.merged_into` is the record, and `get_merge_target` is the idempotency signal, so a
retry after a dropped response cannot double-count. The response reports `items_moved` (this
call) and the resolved `merged_into`, and nothing else; there is no seller-facing data here.
"""

from __future__ import annotations

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict

from apps.api import errors, web
from apps.api.auth import Caller, current_caller, resolve_merge_target
from apps.api.repository import RepositoryError

router = APIRouter(prefix="/v1", tags=["account"])


class MergeResponse(BaseModel):
    """The outcome of a merge. A real wire shape, but not a frozen contract model."""

    model_config = ConfigDict(extra="forbid")

    #: The account the caller's rows now belong to. Equal to the target token's `sub`.
    merged_into: str
    #: Item rows re-pointed by *this* call. `0` on an idempotent replay.
    items_moved: int


@router.post(
    "/account/merge",
    response_model=MergeResponse,
    summary="Merge an anonymous account into an existing one (ADR-003)",
)
def merge_account(
    request: Request,
    caller: Caller = Depends(current_caller),
    target: Caller = Depends(resolve_merge_target),
) -> MergeResponse:
    if caller.user_id == target.user_id:
        raise errors.bad_request(
            "The merge target is the caller's own account. Signing up in place needs no "
            "merge — Supabase's `updateUser` converts the anonymous user without moving rows.",
            details={"reason": "merge_target_is_self"},
        )
    repository = web.repository_of(request)

    # Idempotency first: if this anonymous account already merged, return the recorded target
    # and move nothing. A retry (or a client that lost the first response) must not re-run the
    # UPDATEs, and the recorded target — not the freshly supplied token — is authoritative, so
    # a second merge cannot quietly redirect rows to a different account.
    already = repository.get_merge_target(caller.user_id)
    if already is not None:
        return MergeResponse(merged_into=str(already), items_moved=0)

    try:
        with repository.transaction():
            moved = repository.merge_anonymous_account(
                anonymous_user_id=caller.user_id, target_user_id=target.user_id
            )
    except RepositoryError as exc:
        raise errors.bad_request(str(exc), details={"reason": "merge_refused"}) from exc
    return MergeResponse(merged_into=str(target.user_id), items_moved=moved)
