## ADDED Requirements

### Requirement: Verify compact revision storage during recovery

Recovery SHALL verify revision readability on the isolated migrated copy before publishing a backup or replica.

#### Scenario: A database passes page checks with an unreadable revision

- WHEN a retained revision cannot be decoded, its normalized model or operation index has invalid JSON structure, or the original length disagrees with its recorded byte count
- THEN the drill SHALL fail without publishing the damaged copy or logging the payload
- AND successful rehearsal SHALL report the count of checked unpruned revisions, allowing legacy rows without a byte count and pending compilation without an index
