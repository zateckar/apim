## ADDED Requirements

### Requirement: Count visible subscriptions before limiting the dashboard

The dashboard SHALL count every subscription in the selected scope and apply its active-state attention limit independently.

#### Scenario: An active subscription behind terminal history

- GIVEN one active subscription behind 220 newer revoked subscriptions for the same consumer
- WHEN the consumer reads the dashboard
- THEN the subscription list SHALL show 50 rows, report 171 more and still evaluate the active subscription for attention
