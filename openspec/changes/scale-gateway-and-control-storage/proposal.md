# Scale gateway delivery and control-plane storage

## Why

The December 13 review reproduced missing placement acknowledgements, acknowledged but lost quota increments, partial administrative writes, masked telemetry and a 156 MiB full poll beyond a replica's 128 MiB limit. A healthy idle control plane also scans the estate twice per second.

## What Changes

- Make placement, quota and audit evidence reliable under failures.
- Bound recurring work and scope config invalidation.
- Negotiate verifiable segmented delivery, retain offline recovery and qualify ingress.
- Separate expendable traffic data, reduce revision storage and preserve evidence.
- Rotate verified snapshots, fence recovery and add a repeatable qualification gate.

## Impact

Bun, SQLite migrations, gateway protocol and Linux Rust runtime, nginx estate deployment, operations tooling, formal models and operator instructions change together. Roll forward with backups. No automatic production deployment or deletion of audit history.
