# Make Rust the primary data plane

## Why

The secure mixed-load comparison found lower gateway CPU use and lower tail latency on validated
traffic with Rust. Existing deployments also need a path for contracts and policies that the Rust
gateway cannot yet enforce.

## Scope

- Publish the Rust gateway as a separate image and make it the default gateway Compose deployment.
  Keep the existing Bun image available through an explicit Compose file.
- Support hostname-verified HTTPS between a distributed Rust gateway and its control plane.
- Close REST gaps in path-template matching, HEAD selection, base-path rewriting, literal header
  rules, operation deadlines and validation overrides, JSON structural checks, and subscription keys.
- Report incomplete route coverage in readiness and refuse unsupported traffic before forwarding it.
- Retain Tokio, Hyper and rustls. The gateway already owns the configuration-driven routing and
  policy stages, and Actix Web would replace a tested HTTP server without implementing those stages.

## Verification

Exercise matching, auth, validation and config changes with Linux integration tests. Build the image
and check startup, identity, control-plane TLS and readiness.
