## ADDED Requirements

### Requirement: Protect client keepalive reuse during managed edge reloads

The managed TLS edge SHALL configure a one-second minimum client keepalive timeout on NGINX 1.27.4 or newer and keep upstream retries disabled.

#### Scenario: A replica leaves the active upstreams

- WHEN NGINX gracefully replaces the workers
- THEN the public listener SHALL allow recent keepalive sockets a grace period for reuse
- AND the independent membership probe SHALL check the new generation on a fresh connection
- AND the launcher SHALL continue to wait for active work and reports before stopping the gateway
