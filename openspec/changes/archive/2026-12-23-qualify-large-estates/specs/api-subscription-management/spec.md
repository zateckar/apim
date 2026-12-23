## ADDED Requirements

### Requirement: Page subscriptions after authorization

Subscription reads SHALL preserve both parties’ visibility. Scheduled expiry SHALL select up to 128 due relationships per pass using both key age indexes.

#### Scenario: Page subscriptions after authorization

- WHEN a caller narrows the subscription list
- THEN the server SHALL apply scope and filters before paging in deterministic order and bound scheduled expiry work independently of warnings

#### Scenario: Continue after a subscription leaves the list

- WHEN a client supplies a limit and filters by one or more `products` identifiers
- THEN the server SHALL return only visible subscriptions for those products in descending creation time and ascending identifier order
- AND `cursor` and `nextCursor` SHALL return the same opaque continuation or both be null at the end
- AND continuing with unchanged filters SHALL include the following row even if the previous page's last subscription left the list
