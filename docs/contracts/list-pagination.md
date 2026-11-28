# Public list continuation v1 — #131

This contract replaces complete-list responses and one-shot limits for the growing
lists below. It is a deliberate response-contract change: Easy Mode grants and
Recovery Attempts now use named envelopes instead of raw arrays. Other envelopes
retain their existing collection key and add `nextCursor`. All shipped consumers
are updated together; callers must follow continuation rather than assuming the
first response is complete. Single-resource reads, command receipts and SSE keep
their existing contracts.

| HTTP query (also through Web `/api`) | Collection key | Current authorization | Consumers |
| --- | --- | --- | --- |
| `/backups` | `backups` | `ListBackups` | Web backup list, direct HTTP |
| `/restores` | `restores` | `ListRestores` | Direct HTTP, acceptance |
| `/easy-mode-grants` | `grants` | `ListEasyModeGrants` | Web home and review security state |
| `/owner-action-requests` | `requests` | `GetOwnerActionRequest` | Hermes, direct HTTP |
| `/experiments/{id}/selections` | `selections` | `GetResultSelections` | Web Workflow gate |
| `/experiments/{id}/recommendations` | `recommendations` | `GetSelectionRecommendation` | Hermes |
| `/ingestion-requests/{id}/recovery-attempts` | `attempts` | `GetRecoveryAttempt` and current request ownership | Direct HTTP |
| `/experiments/{id}` | embedded `selections` | `GetExperiment` | Web review; other Experiment fields stay complete |
| `/manual-reviews/{id}` | embedded `judgments` | `GetManualReview` | Web manual review; protocol, item schedule and derived report stay complete |

The last two queries return the existing resource representation with a bounded
embedded collection and `nextCursor`. Continuation applies only to that collection;
clients retain the first resource representation and concatenate its collection
pages. Its other fields and derived report are live, not a frozen measurement.
Item presentation at `/manual-reviews/{id}/items/{itemId}` is a fixed item and
has no continuation. The two Experiment routes use different cursor contexts
because their authorization actions differ. No grant is added or broadened.
Telegram does not consume any affected list; its existing resource/event methods
stay unchanged. Repository complete-list methods used by domain calculations are
internal and retain complete semantics.

## Request and response

Optional `limit` is a decimal integer from 1 to 100, default 50. Send the same
limit on every continuation request. Optional `cursor` is an opaque, authenticated,
encrypted string. An omitted cursor starts a fresh walk. Empty, duplicate,
malformed or oversized cursor/limit parameters are invalid. Unsupported caller
ordering is rejected; the server order is fixed. Owner Action Requests additionally
support `status=PendingOwnerReview|Approved|Rejected`; changing or removing this
filter requires a fresh walk. Duplicate status parameters are invalid.

For example, `GET /backups?limit=50` returns
`{"backups":[...],"nextCursor":"opaque-token"}`. Continue with
`GET /backups?limit=50&cursor=opaque-token`. Empty and final pages have
`"nextCursor":null`; an empty list is successful. No total count is promised.
The in-process Platform Interface uses `{items,nextCursor}`; storage positions
never appear in public records or error messages.

Invalid size, expired/tampered cursor, wrong identity/resource/parent/filter/limit
or unsupported order returns HTTP 400 `invalid_page_request` with the same safe
message. Restart the walk. Normal authorization/ownership errors retain their
existing 401/403/404 behavior and take precedence over cursor parsing at the
Platform boundary. HTTP syntax validation may reject malformed query parameters
before domain authorization; it performs no list read. A cursor expires 24 hours
after the initial request; continuation does not extend it. The API derives a
separate AES-256-GCM pagination key from `PLATFORM_TOKEN_SECRET`; rotating that
secret invalidates outstanding cursors. No cursor carries usable credentials.

## Order, boundary and changing data

Order is descending **database admission**, with a unique monotonic ordinal as
the final and sole ordering key. Display timestamps do not define order: equal,
backdated and microsecond timestamps cannot cause a duplicate or an omission.
Migration 0067 assigns existing rows ordinals in `(created_at,id)` order once,
preserving chronological order and adding a unique tie-breaker for legacy rows. New rows use a table-owned PostgreSQL
sequence. Manual Judgments use their existing unique `sequence`. No OFFSET is
used and no internal sequence, table name or SQL appears in the cursor plaintext.

At the first page, a short transaction takes a SHARE table lock, drains earlier
writers, captures the maximum ordinal, reads at most `limit+1` rows and commits.
The lock can briefly delay writers; it never spans HTTP requests or model work.
Continuation is an indexed keyset read below the last returned ordinal, within
the captured upper bound. Every later insert is outside that walk, including one
with an older/equal display timestamp. The cursor does not require the previous
row to still exist. Primary keys and ordinals are unique; updates cannot move an
existing row in the seven migrated tables. Backup/restore already serializes
sequence columns exactly and resets owned sequences after import.

This freezes the admission range, not row contents or authorization. Each page
queries current rows, current filter matches, current session/grant/policy/channel
and existing resource ownership. Deleted rows disappear. Revoked Easy Mode grants
are returned as revoked audit records, never cached as active authority; deleted
Artifacts referenced by historical selections remain subject to current Artifact
access on consumption. Status changes may remove rows or introduce newly matching
rows within the range ahead of the current position. A row moved behind the
position by a filter change is not replayed. For rows that remain present and
matching, walking to null returns every row in range once. Refresh starts a new
range to observe insertions or a changed filter. Pagination is not a historical
MVCC snapshot, an authorization Grant or a model-quality claim.

## Arrays intentionally outside continuation

| Existing representation | Reason |
| --- | --- |
| Client capabilities, provider catalog, transcription model catalog | Finite configured action/provider/model registrations, not growing user history; their pinned Catalog Snapshot contract stays complete. |
| Operation/Workflow models, Trial schedule, ports, allowed actions, budgets, output manifests | One resource or a fixed admitted definition/schedule; paging would change execution semantics. |
| Collection memberships | Complete membership of one immutable Collection Revision. A new membership creates another revision; the existing revision/snapshot contract remains atomic. This is not a cross-revision history list. |
| Corpus Revision cases/materializations, measured Corpus Report anomalies/adjudications | Fixed revision or saved report; report judgments do not mutate the saved report. |
| Manual Review protocol/items and one-item presentation | Frozen protocol/sample/order; growing judgment history is paginated above. |
| Artifact Bundle members, recovery page reports, Document IR elements/regions/relations | Intrinsic ordered content of one immutable Artifact/report; splitting would change content validation. |
| Search results, Result Cache candidates and retention preview | Explicitly bounded ranked search/preview queries, not complete history enumeration. Retention preview keeps its existing 1–1000 bound and safety rules. |
| SSE Client Events | Existing resumable event stream; event sequence is independent of list continuation. |
| Durable command/replay results | Immutable response saved for that one command; existing idempotency bytes and historical snapshots are preserved. Live queries above provide current continuation. |

## Verification

`tests/acceptance/list-pagination.acceptance.ts` is imported by the canonical
integration suite. It uses real PostgreSQL and HTTP with small records and real
Web/Hermes consumers. Existing acceptance still exercises Artifact blocking,
identity boundaries, disclosure revocation, Backup/Restore and Manual Review
semantics. See the delivery review for exact
source/image/run receipts and actual results.
