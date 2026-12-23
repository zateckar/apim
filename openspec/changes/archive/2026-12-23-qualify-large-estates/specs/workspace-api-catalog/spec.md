## ADDED Requirements

### Requirement: Page workspace families with relationships

Workspace pages SHALL preserve every eligible version of a selected family. Search SHALL keep stable document identifiers, phrase positions and facet tags without storing a second copy of operation text.

#### Scenario: Page workspace families with relationships

- WHEN a member requests a workspace page
- THEN the server SHALL select eligible families before pagination and include the matching product relationships for each returned version

#### Scenario: Select product members across multiple pages

- WHEN a publisher opens the product editor
- THEN the portal SHALL page the application's resources by name, version and identifier and retain selections across searches and pages
- AND a product read with `details=1` SHALL include each member's version, kind and Kafka topic so the portal can link to the member without loading the complete resource list
