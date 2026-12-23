## Decisions

Keep the minute samples authoritative. Summaries are derived, invalidate in the same writer transaction and can be rebuilt after a restart. Read the uncovered minutes at both ends of a range and any invalidated intervals directly. Apply current ownership before combining groups. Never add an archived hour to its original detail. Compare repeated TLS POSTs against unique origin receipts across NGINX versions with and without connection reuse.

## Risks

A new cache must respect the volume limit, avoid blocking configuration polls, and handle replay, expiry, ownership changes, old files and partial evidence. An interrupted POST cannot be retried safely from a transport error alone.
