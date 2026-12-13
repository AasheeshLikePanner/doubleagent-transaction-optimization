# Safety boundary

Pinned upstream: `c507d72b3ad07a1ac53881c129f16397108731b7`.

The stock transaction takes a world and Git refs snapshot inside the run lock, handles a request, and restores on rejection or exception. Loose Git objects and call bookkeeping are not part of the existing rollback boundary.

## Read path

Only the four source-reviewed GET route templates in `service._REVIEWED_READS` are candidates: repository metadata, issue list, individual issue and label list. The upstream REST matcher identifies the handler. The request must have no body, no Git service query and no alternate host. The imported GitHub and SDK source fingerprint must match the committed audit manifest. The bounded classification cache holds at most 8,192 entries.

The historical 76-route fixture audit is additional evidence, not an exhaustive proof for arbitrary inputs. Its 45 candidates are not the active fast path. Unknown routes and mismatched source use snapshots. The manifest is fixed evidence for the pinned source; running the audit does not authorize a new revision.

The read fast path retains the run lock, closed-run check, response adaptation, exception mapping and serialization check. Skipping rollback depends on the reviewed handlers not changing stock rollback state.

## All other requests

Delegate to upstream dispatch. A snapshot includes every Git-backed repository's refs. REST ref creation, update and deletion as well as Git pushes can move refs; previous request routing state must never determine current capture.

The world clone accepts only a tree of exact dict/list containers, string keys and primitive JSON types. Shared containers, cycles, subclasses and other objects fall back to deepcopy. Source mismatch also restores stock snapshot behavior.

## Evidence and limits

51 integration checks passed in [the independent Linux run](https://github.com/AasheeshLikePanner/doubleagent-transaction-optimization/actions/runs/49161538888). The regression suite invokes real upstream ref creation and deletion, injects a response-stage failure and checks world and physical Git refs afterwards. It also compares responses/world/refs with stock on a 60-operation sequence, checks run isolation, misleading POST query classification, clone semantics and conservative fallback.

This is not a proof that every possible query is safe, and it does not extend upstream rollback to Git objects, call logs or external effects. Do not widen the four-route set on the basis of HTTP method or a successful sample request alone.
