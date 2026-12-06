# Close Rust estate parity gaps

## Plan

- Use the Bun gateway behavior and the published OpenSpec as the compatibility baseline. Inventory
  validation artifacts, policy combinations, protocol handling, and exchange side effects beyond
  the 1,000-resource performance catalog.
- Add differential fixtures for missing behavior. Verify both successful and rejected exchanges,
  including the origin ledger for rejected requests and streamed bodies.
- Implement and qualify compatibility in the Rust data plane. Keep simple schemas on the existing
  allocation-conscious path. Apply structural, recursion, and shared buffering limits to the
  additional schema shapes too.
- Rerun the catalog in strict mode and record product behavior coverage separately from capacity.

## Contract and safety decisions

- Check consumer-facing validation issue paths, rules, issue order, limits and fault reasons in the differential suite.
- Use an independently budgeted RPC observation to classify an error beyond the access-log preview.
- Use the same private-request and cache-control eligibility rules in both gateways. Keep stripped subscription credentials out of cache keys and reuse entries under the authorized subscription identity.
- Apply SOAP response conversion to complete chunked and compressed origins. Replay original bytes when optional inspection or conversion exceeds its budget.
