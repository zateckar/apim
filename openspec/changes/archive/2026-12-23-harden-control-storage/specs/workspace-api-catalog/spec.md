## ADDED Requirements

### Requirement: Rank the eligible catalog before paging

The reader SHALL apply visibility and filters before the ranking limit and use stable identity ties.

#### Scenario: Rank the eligible catalog before paging

- WHEN a reader browses a catalog with 15,000 eligible versions
- THEN every eligible version SHALL be reachable through deterministic pages and active subscribers SHALL be counted once per application even across overlapping products
- AND a listing's sibling versions and the facet totals SHALL obey the same ownership, publication and unlisted visibility rules
- AND reindexing one resource SHALL replace its search entry and removing that resource SHALL also remove its search entry
- AND resource creation and metadata edits SHALL commit with their audit and search changes or leave the previous listing and ETag intact

## MODIFIED Requirements

### Requirement: Search, filter and sort the catalogue

The platform SHALL search, filter and sort the catalogue.

#### Scenario: A search is run

- GIVEN a query
- WHEN it is ranked
- THEN results SHALL be ranked by relevance by default, with `name`, `newest` and `popular` also
  offered
- AND filtering SHALL be available by kind, domain, tag, application and environment

#### Scenario: The catalog is scanned

- GIVEN a reader browsing or filtering the Catalog
- WHEN a result is rendered
- THEN the result SHALL present its name, kind, version, publisher, short summary and live environments
  in one compact row
- AND it SHALL identify a resource already subscribed, or one not yet in a product, so whatever is
  unmarked is available to subscribe to
- AND it SHALL offer one clear action to open the read-only listing, where the full contract and
  subscription action live
- AND the default browse view SHALL keep the domain grouping while a search, filter or explicit sort
  SHALL show one directly scannable result list
- AND publisher and tag filters SHALL be tucked behind one secondary filter disclosure so the common
  search and kind controls remain easy to find
- AND type and environment SHALL each be one segmented control with an "All" choice, and the
  environments SHALL be written `DEV`, `TEST`, `PROD`
- AND a card SHALL say "Subscribed" or "Not in a product" as a status chip, and nothing for the
  ordinary case — in a product, not yet subscribed — because a chip on nearly every card tells the
  reader nothing; a card only its owners can see SHALL say "Not published" the same way
- AND the title SHALL be the one link to the listing, with no second "View" control to the same
  address; a card with no summary SHALL omit the line rather than say "No summary provided", and a
  card SHALL show the publisher's icon only when it has one

#### Scenario: The result set is very large

- GIVEN more than 50,000 eligible candidates
- WHEN a search or facet read runs
- THEN it SHALL report truncation only on finding an extra eligible row after visibility and requested filters, with stable identity ties

#### Scenario: Results are paged

- GIVEN more results than `CATALOG_PAGE_SIZE`
- WHEN a page is returned
- THEN it SHALL carry `items`, `total`, `truncated` and a cursor for the next page
