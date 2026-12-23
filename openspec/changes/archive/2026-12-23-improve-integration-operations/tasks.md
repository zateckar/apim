## 1. Foundations
- [x] 1.1 Repair strict OpenSpec baseline, migration references and CI validation.
- [x] 1.2 Show minimum publication inputs, defaults, optional fields and progress without changing wizard gates.
- [x] 1.3 Add scoped management interfaces for application members and APIM administrators, including authorization tests and audited changes.
- [x] 1.4 Build environment-specific dependency queries and navigable graph and table, with separate traffic evidence.
- [x] 1.5 Connect impact and recent usage to promotion preview, owner notifications, scheduling and version choices.

## 2. Integration lifecycle
- [x] 2.1 Align resource and topic navigation, lifecycle language and correlated history across jobs, events, notifications and gateway convergence.
- [x] 2.2 Provide recorded decision explanations and side-effect-free Rust simulation with provenance.
- [x] 2.3 Track successors, retirement dates, acknowledgements, remaining traffic, warnings and approval-preserving migrations.
- [x] 2.4 Save parameterized playground collections with assertions, comparison, post-promotion and scheduled checks, including Kafka and write safeguards.
- [x] 2.5 Add centrally configurable quality scorecards and actionable findings.

## 3. Operations
- [x] 3.1 Share plan confirmation and validation for promotion and restore. Restore compatible operating limits under current policies and revocations.
- [x] 3.2 Periodically compare broker state, integration requests and gateway convergence with intent. Repair only missing requests with proven ownership.
- [x] 3.3 Verify snapshot replication and restore drills, local writer exclusion and automatic standby activation. Report recovery point age and measure recovery time.
- [x] 3.4 Gate upgrades on wire compatibility and adjacent-version overlap. Surface stale replicas, revocations and sensitive config age. Support pause and rollback.
- [x] 3.5 Report operational SLOs for requests, changes, integrations, telemetry and recovery.

## 4. Qualification and maintainability
- [x] 4.1 Gate CI and release on UI, formal, Rust, lifecycle, migration and compatibility checks. Promote the qualified image digests.
- [x] 4.2 Generate and verify shared contracts, consistency checks, policy properties, differential and model-based tests and supported migrations.
- [x] 4.3 Exercise disposable browser journeys and accessibility.
- [x] 4.4 Schedule load, endurance, recovery and fault exercises covering restarts, storage, clock, certificates, Kafka, lost ACKs, staleness and rolling churn.
- [x] 4.5 Split large Kafka, portal and request modules by responsibility.

## Qualification boundaries

- Run `bun run test/browser-journey.ts` after the UI build with Playwright Chromium installed. The fixture owns its database and simulates a gateway poll. The Linux lifecycle suite exercises the real Rust process behind NGINX.
- Saved REST checks replay GET and HEAD with sample path inputs. Kafka assertions run locally on explicit reads. Anonymous REST simulation leaves identity-dependent stages unresolved.
- Restore covers timeout, concurrency and circuit breaker settings. The current binding, security settings and access decisions remain authoritative.
- Standby activation requires the same local database and key. A second backup volume provides verified copies. Remote writer fencing, backup retention and site recovery objectives remain deployment responsibilities.
- Check the real broker and registry, external integrations, the scheduled endurance run and candidate promotion in a provisioned lab or CI before release. Local validation does not establish those results.
