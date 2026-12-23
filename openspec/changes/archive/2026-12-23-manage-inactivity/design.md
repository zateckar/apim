# Design

Keep the latest usage receipt time in core storage before acknowledging a gateway report. Project a suspension separately from approval and release state. Track the observation horizon from rollout, never infer months of silence from a short retention window. Send inactivity mail through the durable outbox and a configured authenticated relay. Measure grace from successful handoff. Store announced deadlines and recheck the episode under a write transaction.

## Review

Counting per product would hide an unused member. Counting subscription use per member would disable a working key. Withdrawing releases would lose gateway selections. Revocation would prevent recovery. A suspension overlay avoids both losses. A missing replica or lost admission record can look idle, so require coverage on the relevant targets. A stale browser must not delete an API after reactivation or a new warning. No automatic deletion or subscription termination.

## Review corrections

Checkpoint the intersection of fresh, drained reporting intervals per subject roughly every minute. A restart or retirement closes the current interval. Credit resumes from the next proven interval without double counting. Require a fresh matching projection for enforcement and start retention only after the suspended configuration is acknowledged. Bind administrator review to revision contents. Preserve earlier evidence at upgrades only where coverage can be verified.

## Dedicated evidence

Separate bounded admission journals from lossy traffic counters. Freeze one round for paged retry while new calls accumulate separately. Record server receipt time and preserve old target and product associations for delayed reports. Checkpoint healthy rounds independently of matching configuration. Gate transitions on fresh matching replicas and a post-grace round trip. Reverse safe late-use suspensions in the ingest transaction. Require explicit review of irrecoverable loss and explicit retirement of drained replicas. Upgrade from telemetry-based observation with a fresh baseline.
