## 1. Correctness

- [x] 1.1 Model required placements and test empty, stale, blocked and removed targets.
- [x] 1.2 Make each fleet mutation and audit indivisible, inject write failures.
- [x] 1.3 Persist sequenced quota batches exactly once, bound reporting and test saturation, loss and restart.

## 2. Recurring work

- [x] 2.1 Index pending backfill, decisions, waiting subscriptions and due key slots. Measure idle work.
- [x] 2.2 Scope cache dependencies, reuse subscription projections, keep global invalidation and verify against full builds.

## 3. Delivery and recovery

- [x] 3.1 Add negotiated chunk manifest and authorized reads, encoded size accounting, bounded delta fallback and scoped asset membership.
- [x] 3.2 Implement Rust assembly, integrity and revocation handling, cache budgets and diagnostics. Update Lean and run Linux checks.
- [x] 3.3 Correct nginx forwarding, implement readiness-driven drain and document deployment limits.

## 4. Storage

- [x] 4.1 Separate rollups with resumable transfer, independent writer, bounded failure and retention. Verify recovery without metrics.
- [x] 4.2 Fix scoped queries and incomplete evidence reporting, including both trend periods.
- [x] 4.3 Compress revision sources, test correction, clone, export, retention and orphan cleanup. Add verified audit export.

## 5. Operations and qualification

- [x] 5.1 Add safe primary and replica rotation, recovery inspection, fencing and operator procedures.
- [x] 5.2 Automate the review estate, exercise both contract sizes and restore, capture timing and limits.
- [x] 5.3 Reconcile specs, migrations, protocol and formal models. Run strict OpenSpec, Lean, TypeScript, Bun, Rust, nginx and lifecycle checks. Record residual deployment boundaries.
