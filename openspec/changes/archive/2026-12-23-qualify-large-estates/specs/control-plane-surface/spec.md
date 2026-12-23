## ADDED Requirements

### Requirement: Check the recovery budget on publication

Publication SHALL check the canonical UTF-8 bytes of the complete selected target document against 512 MiB in the release transaction. Management descriptions SHALL remain searchable.

#### Scenario: Check the recovery budget on publication

- WHEN a release is about to become current
- THEN the writer SHALL reject a selected target above the full document limit even if a small delta could deliver the edit, and SHALL omit descriptive operation summaries from gateway bindings
