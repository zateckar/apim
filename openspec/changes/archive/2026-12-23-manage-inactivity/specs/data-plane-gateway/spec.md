## ADDED Requirements

### Requirement: Carry dedicated usage on authenticated polls

A replica SHALL keep bounded coalesced usage independently of telemetry. Each poll SHALL carry a sequenced usage batch until the same sequence is acknowledged on a valid reply. The gateway SHALL journal pending admissions beside the configuration cache for process restarts and signal loss on overflow, journal authentication failure or storage failure. Neither a request nor a poll SHALL wait for the journal's disk, and an orderly shutdown SHALL give the journal a bounded time to be written.

#### Scenario: An oversized usage report is rejected

- WHEN the control plane rejects a usage report for exceeding the size limit
- THEN the gateway SHALL retry with a smaller page

#### Scenario: Renewing a stream and checking for idle subjects

- WHEN the gateway receives a usage check generation
- THEN a subsequent complete round SHALL include calls pending at that boundary and renew active exchanges
- AND a renewed exchange SHALL be journalled in every round it is renewed in, so a restart before the acknowledgement keeps its use
- AND calls made while awaiting acknowledgement SHALL remain pending
- AND a control plane without usage acknowledgements SHALL NOT clear pending evidence
