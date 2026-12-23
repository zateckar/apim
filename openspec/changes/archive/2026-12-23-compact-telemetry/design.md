## Decisions

Intern repeated keys and minute labels. Cluster absolute samples by window with a single primary tree and targeted lookup indexes. Encode only nonzero histogram counts. Preserve SQLite numeric precision. Copy legacy evidence in resumable batches with conflict protection. Keep the existing minute lifetime. Archive expired data only when explicitly configured, with a persistent expiry boundary. Bound SQLite pages independently of WAL and report pressure through existing partial-data handling.

## Verification

Compare dashboard and telemetry including previous windows and application scope, replay, upgrade and retention boundaries. Repeat the three-client hour and record database and WAL separately, reconciling bounded dashboard slices with clients.
