# Go data plane qualification

## Why

Measure whether a native Go data plane improves request and response validation capacity, including SOAP exchanges whose bodies exceed the default gateway limits.

## Design

Use the existing control-plane poll and content-addressed artifacts. Keep immutable activation snapshots and bound each exchange's inspection memory. Compare real schema checks, status, complete bodies and busy-core usage behind the same ingress. Reject routes whose policies, schema constructs or trust settings the Go candidate cannot enforce. Keep Bun available during qualification.

## Acceptance

- Confirm what the earlier JSON baseline validated.
- Run matched Bun and Go JSON and WSDL-derived XSD validation at several arrival rates.
- Verify a 40 MiB SOAP upload and a gzip response with 20 MiB of decoded XML, including rejection cases and byte integrity.
- Exercise live config activation and report coverage gaps before considering fleet migration.
