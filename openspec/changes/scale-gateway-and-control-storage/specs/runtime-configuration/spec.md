## ADDED Requirements

### Requirement: Isolate metric storage and fence recovery

Telemetry failure SHALL leave configuration available, retention SHALL preserve verified recovery points and recovery inspection SHALL start no live workers.

#### Scenario: Isolate metric storage and fence recovery

- WHEN a deployment separates rollups, rotates snapshots or rehearses recovery
- THEN telemetry failure SHALL leave configuration available, retention SHALL preserve verified recovery points and recovery inspection SHALL start no live workers

#### Scenario: Upgrading an existing core database

- WHEN the server opens the rollup database
- THEN legacy absolute rows SHALL be copied in transactions of at most 1,000 before deleting those rows from core
- AND repeats SHALL preserve a newer destination sample
- AND an unavailable destination SHALL prevent telemetry acknowledgements without preventing configuration polls
- AND background writes SHALL use a separate worker with one in-flight batch and a pending ceiling of 100,000 series

#### Scenario: Protect recovery points and audit evidence

- WHEN a scheduled backup and any requested replica have passed their restore drills
- THEN each destination SHALL retain the configured number of present, recognized generations and SHALL exclude manual and replaced files from deletion
- AND recovery-only mode SHALL require only the snapshot and key, inspect a disposable copy and exit before loading authentication settings, acquiring the writer, accepting traffic or dispatching jobs
- AND independent audit export SHALL verify the complete file by rereading it and SHALL NOT overwrite a destination or remove core evidence
