## ADDED Requirements

### Requirement: Keep cold reads off the HTTP loop

File-backed servers SHALL validate committed projections against current epochs, secret files, time bounds and caller authority after asynchronous work.

#### Scenario: Keep cold reads off the HTTP loop

- WHEN a file-backed server projects a committed generation
- THEN it SHALL run rendering and verification outside the HTTP loop, share warm results and reject obsolete results before serving them
