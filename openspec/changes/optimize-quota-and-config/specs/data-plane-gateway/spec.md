## ADDED Requirements

### Requirement: Advance fleet quotas from a verified receipt

The server SHALL send bounded absolute updates only when a live replica offers both `acceptsQuotaGzip` and `acceptsQuotaPatch` and presents a known unexpired base.

#### Scenario: An active replica reports new usage

- WHEN the server has every change since the held receipt
- THEN it MAY send `quotaPatch` with that `base`, a base64 `gzip` of a JSON array of absolute aggregates and a lowercase SHA-256 `checksum`, alongside a new `quotaSnapshot` receipt
- AND the checksum SHALL cover the UTF-8 base, LF, target receipt, LF and exact decoded JSON in that order. A patch receipt is opaque to the gateway. A full baseline retains the SHA-256 of its full decoded bytes
- AND the patch SHALL exclude a simultaneous full payload, include all intermediate updates in order and contain at most 4 MiB of decoded data
- AND the server SHALL enforce both the negotiated entry bound and the 64 MiB limit on the complete logical snapshot, even for a one-row update
- AND a consolidated or retransmitted report SHALL have the same effect as one durable acceptance

#### Scenario: The replica loses its base or misses changes

- WHEN the process restarts, a window expires, time moves backwards or the base is unavailable
- THEN the control plane SHALL offer a fresh full baseline or the existing small-array format, and signal incomplete totals when necessary
- AND a missing or wrong base, malformed payload or checksum mismatch SHALL prevent receipt reuse and fail closed for quota admission until a complete installation
- AND the gateway SHALL merge absolute counts by maximum within each window, retaining unreported local usage and withholding the receipt on incomplete installation
- AND a client without patch support SHALL continue to use full snapshots or legacy arrays
- AND the server SHALL retain at most 32 transitions and 4 MiB of decoded history per cached environment

## MODIFIED Requirements

### Requirement: Negotiate bounded fleet quota snapshots

The gateway SHALL accept bounded, verified fleet snapshots and refuse quota-dependent requests on incomplete installation.

#### Scenario: Negotiate bounded fleet quota snapshots

- WHEN a current replica polls with support for compressed quota snapshots
- THEN the server SHALL support 135,000 ordinary live counters in one environment, cap at 200,000 and 64 MiB decoded, and signal incomplete totals beyond either bound
- AND compact snapshots SHALL carry a gzip-compressed JSON array as base64 in `quotaGzip` and its lowercase SHA-256 over uncompressed bytes in `quotaSnapshot`. Small arrays may use the legacy encoding
- AND reuse SHALL require the same complete snapshot identifier held by that process. Restart and expiry SHALL require a fresh baseline. Changed counts SHALL require a fresh baseline or a verified patch from the held receipt
- AND legacy replies SHALL retain the array format and the 100,000-entry compatibility bound
- AND both encodings SHALL count escaped UTF-8 bytes toward the 64 MiB limit and withhold the payload on byte overflow
- AND malformed periods, window starts or missing identities SHALL prevent certification of a received batch
- AND at capacity the gateway SHALL reclaim closed windows without unreported admissions at the period boundary while retaining every live fleet count and unreported increment
