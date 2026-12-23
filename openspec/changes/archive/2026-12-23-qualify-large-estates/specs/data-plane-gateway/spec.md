## ADDED Requirements

### Requirement: Accelerate acknowledged quota backlogs

An acknowledged backlog SHALL use the existing 250 ms confirmation delay. Gauges SHALL include queued report rows, held telemetry series and the configured ceiling. Managed estate replicas SHALL stop new admissions after 120 seconds without confirmation. Replacement SHALL wait for observed NGINX drain and local readiness.

#### Scenario: Accelerate acknowledged quota backlogs

- WHEN a successful report acknowledgement leaves queued quota counters
- THEN the gateway SHALL schedule a short bounded follow-up poll and preserve sequence retry semantics

#### Scenario: An HTTP replica still owns a stream during replacement

- WHEN the managed estate launcher observes the replica excluded from NGINX
- THEN it SHALL keep the running process alive until private health shows zero active requests and streams and a subsequent control-plane observation of the same process reports no queued quota or held telemetry
- AND for older replicas without report gauges it SHALL wait at least one full minute after idle and warn that backlog verification is unavailable
- AND on timeout or a failed check it SHALL leave the replica drained and abort the replacement

#### Scenario: Estate containers check their own readiness

- WHEN the local estate overrides the default control-plane port or enables direct gateway TLS
- THEN its container probes SHALL use the actual loopback listeners and the TLS probe SHALL verify the endpoint using the estate CA
