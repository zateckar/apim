## Implementation plan

1. Measure the current peak RSS through the first manifest and alternating four-replica report load, including durable acceptance, periodic flush and lost updates checks.
2. Stream ordered canonical fragments through SHA-256 and 4 MiB transfer parts. Preserve the full build as an independent render, use bounded exact-text operation reuse within a render and iterate route rows. Compare UTF-8 bytes, digests and peak RSS.
3. Record changed keys against complete baselines. Seal absolute counts before a flush or a negotiated read. Keep at most 32 transitions and 4 MiB decoded changes per cached environment. Preserve entry and decoded byte accounting, including new keys and decimal growth. Serve the full wire format to clients without a usable base.
4. Negotiate patch installation in Rust. Bind bytes to the base and result token. Reject ambiguity, corruption or a missing base before acknowledging reports. Keep quota floors monotone and discard invalid receipts. Update Lean and exercise a real gateway.
5. Measure both catalog sizes and the sustained workload, then run strict validation, type checks, tests and proofs.

## Critical review before implementation

- A patch of increments would double count a retransmission. Send absolute floors and preserve the gateway's max merge. A lagging replica needs every intervening change. A full fallback for a newcomer must preserve other replicas' paths to the same current totals.
- The journal is disposable. Invalidate on time reversal, expiry, an oversized batch or missing history. Check logical snapshot limits even when the response is tiny. Keep the durable inbox and watermark as authority.
- A JavaScript character boundary is not a byte boundary. Encode whole canonical fragments before splitting. Do not retain both a joined document and its parts. Keep verification and a full response for existing gateways. Require exact source equality for decoded operation reuse within each render. Render verification independently. Discard a freshly rendered route only after comparing its full canonical bytes with the candidate at the same position. Keep any difference for the normal digest check and fallback.
- Measure process high-water RSS before starting the gateway. Repeated definitions favor reuse. Report this limitation and changes in build latency alongside memory.
