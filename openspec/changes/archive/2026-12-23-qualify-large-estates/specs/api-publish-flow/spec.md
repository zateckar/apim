## ADDED Requirements

### Requirement: Bound publication lookups

The portal SHALL check candidate names and browse active products without fetching the entire estate.

#### Scenario: Check a name and choose a product in a large workspace

- WHEN a publisher enters a valid API name
- THEN the wizard SHALL check for that name within the selected application across all versions using a case-insensitive lookup
- AND the new version dialog SHALL page and search active products owned by the application, keeping the chosen product available when browsing other pages
