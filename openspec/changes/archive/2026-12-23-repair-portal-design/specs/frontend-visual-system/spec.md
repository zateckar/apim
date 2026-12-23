## ADDED Requirements

### Requirement: Preserve critical information across portal layouts

The portal SHALL keep identity, simulation context, operational evidence and consequences available at supported widths.

#### Scenario: An operator uses a narrow viewport

- WHEN the available width changes with navigation open or closed
- THEN the account link and header controls SHALL remain visible in their respective surfaces and focus SHALL follow the active layout
- AND the log and replica tables SHALL scroll within named, keyboard-accessible regions without moving their filters or headings
- AND the playground warning and blocking reasons SHALL wrap fully before the user sends a request
- AND the uptime strip SHALL keep all intervals visible and health messages, policy headers and action labels SHALL fit their panels

#### Scenario: A summary or list depends on an unread request

- WHEN the initial read is pending or a necessary read fails
- THEN the UI SHALL withhold counts and conclusions based on missing data, expose a failure with a retry action and retain independent evidence
