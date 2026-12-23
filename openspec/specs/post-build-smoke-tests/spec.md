# post-build-smoke-tests Specification

## Purpose

Define the Playwright smoke suite in `e2e/`: a **read-only** pass over a running stack that opens
every screen in a real browser and asserts that nothing threw. Behaviour that has to change
something belongs in `test/`, against a control plane the test owns.

## Requirements

### Requirement: Check the landed navigation context

The read-only suite SHALL check destination context and direct links where their kind is known.

#### Scenario: A reader follows a portal link

- GIVEN an alias, glossary fragment, stage link, invalid bookmark, restricted roster, mismatched workspace or proxy journey
- WHEN the browser opens the destination
- THEN checks SHALL cover the selected sidebar entry, parent trail and kind badge where applicable, including the absence of unrelated navigation
- AND the checks SHALL require no change to the estate

### Requirement: Exercise management changes in a disposable browser fixture

The isolated browser test SHALL start its own loopback server and temporary database, independent of the shared read-only smoke suite.

#### Scenario: A publisher, consumer and administrator use the integration map

- WHEN the disposable test runs against the built SPA
- THEN it SHALL exercise keyboard navigation, the publish wizard on a phone, switching contract kind, an owner migration announcement, workspace tab focus, an anonymous simulation and promotion scheduling and cancellation
- AND a consumer SHALL acknowledge the announcement and follow the successor subscription link without gaining access from the acknowledgement
- AND an administrator SHALL repair a missing metadata request, pause poll negotiation and roll it back
- AND a simulated Kafka form SHALL exercise grant isolation and write confirmation without contacting a broker
- AND a browser denied local storage SHALL still open the playground, change theme and log out
- AND it SHALL close the server and discard its database without delivering external events

### Requirement: Verify dependent choices and draft scope without changing the estate

The platform SHALL verify dependent choices and draft scope without changing the estate.

#### Scenario: Logical workflow regressions are checked

- GIVEN a running portal
- WHEN the logical workflow browser tests run
- THEN they SHALL check gateway-dependent URLs, invalidation of copy previews, inherited settings, context changes, approval scope and asynchronous search results
- AND any configuration request SHALL be intercepted with a test response before it reaches the estate


### Requirement: Verify list controls without changing the estate

The platform SHALL verify list controls without changing the estate.

#### Scenario: Page actions are checked

- GIVEN a running portal
- WHEN the page-action smoke tests run
- THEN they SHALL verify that application and audit search can recover from no matches, product creation can be opened and cancelled without saving, and Activity can switch between its filters
- AND they SHALL make no publishing, configuration, subscription or deletion requests

### Requirement: Check detail layouts as well as navigation pages

The platform SHALL check detail layouts as well as navigation pages.

#### Scenario: Workspace tabs render on a phone or desktop

- GIVEN a running estate with a published API
- WHEN the read-only browser suite visits every workspace tab at 390px and 1440px
- THEN the page SHALL fit the viewport without horizontal page scrolling
- AND History SHALL not repeat its operation list in a separate deployment-progress panel

#### Scenario: Empty catalog domains are disclosed

- GIVEN a catalog with populated and empty domains
- WHEN the browser suite opens the catalog
- THEN populated domains SHALL be immediately available, and empty domains SHALL be reachable by opening their disclosure

### Requirement: The suite runs against a stack that is already up

The platform SHALL run smoke tests against an existing stack.

#### Scenario: The suite starts

- GIVEN a running estate
- WHEN the suite runs
- THEN it SHALL point at `E2E_BASE_URL`, defaulting to `http://localhost:8080`
- AND it SHALL NOT start a server of its own
- AND the reason SHALL be that `scripts/stack.sh` already defines the estate

#### Scenario: The browser is not installed

- GIVEN a machine that has never run the suite
- WHEN it is run
- THEN the documented one-time browser install SHALL be required
- AND `CLAUDE.md` SHALL name both that command and the environment variables

### Requirement: The suite is read-only

The platform SHALL restrict smoke tests to read-only journeys.

#### Scenario: A test is written

- GIVEN any spec in `e2e/`
- WHEN it runs
- THEN it SHALL navigate and assert only
- AND nothing in it SHALL publish, promote, subscribe, rotate, revoke or delete
- AND the reason SHALL be that the stack it runs against is usually shared

#### Scenario: An editor is exercised

- GIVEN a spec that types into a form to prove the editor works
- WHEN it finishes
- THEN it SHALL leave the estate exactly as it found it, because no save is ever pressed

### Requirement: Sign in without the identity provider

The platform SHALL sign in without the identity provider.

#### Scenario: Global setup runs

- GIVEN the configured providers
- WHEN setup signs in
- THEN it SHALL use the development bypass or the local directory, whichever is configured
- AND `E2E_USER` and `E2E_PASSWORD` SHALL supply the local credential
- AND an estate configured for OIDC only SHALL be refused with a message saying so, rather than
  hanging on a provider's login page

#### Scenario: The session is reused

- GIVEN a successful sign-in
- WHEN the specs run
- THEN the saved storage state SHALL be reused, so each spec does not sign in again
- AND setup SHALL verify the state by loading the portal in a real browser and confirming who it is

### Requirement: Fail on a thrown render, not only on a missing element

The platform SHALL fail on a thrown render, not only on a missing element.

#### Scenario: A React tree throws during a fetch or a render

- GIVEN a page that leaves an empty panel behind
- WHEN the spec finishes
- THEN the collected page errors and console errors SHALL be asserted empty
- AND the reason SHALL be that nothing else the suite asserts would catch it, and a screenshot of an
  empty panel does not say why

#### Scenario: A subresource fails to load

- GIVEN Chromium reporting a missing favicon or an optional asset as a console error
- WHEN errors are collected
- THEN those SHALL be excluded
- AND the reason SHALL be that including them fired on every page while catching nothing, and a
  request the portal *made* and could not handle surfaces as a rendered error the specs assert on
  directly

### Requirement: Open every screen

The platform SHALL open every screen.

#### Scenario: The shell is exercised

- GIVEN the portal
- WHEN the shell spec runs
- THEN the sidebar SHALL be visible, and each navigable section SHALL be opened and asserted to
  render its title **and its one-line purpose**
- AND the sections SHALL be read from the rendered sidebar rather than listed in the spec, so a
  screen that leaves the shell makes this spec shorter instead of failing on an address nobody
  offers any more

#### Scenario: The API workspace is exercised

- GIVEN an API workspace
- WHEN the spec runs
- THEN **every** panel SHALL be clicked in turn, asserted active, and the content asserted non-empty
- AND the reason SHALL be that each panel is lazily rendered, so a broken import or a fetch that
  throws on one is invisible until somebody clicks it

#### Scenario: An address is written somewhere other than the sidebar

- GIVEN an address a screen links to rather than the sidebar — the publish wizard's route-table
  address, one subscription's own address
- WHEN the suite runs
- THEN it SHALL open each and assert the **title of the screen it expected to arrive at**
- AND the reason SHALL be that the failure mode looks like success: the link is there, the route
  exists, and the reader lands on a list with their id dropped, which reads as "there is nothing
  here" rather than as a broken link

#### Scenario: A user's first application publishes nothing

- GIVEN membership ordering that puts a consuming application first
- WHEN a spec needs an application that publishes
- THEN it SHALL intersect the user's applications with the estate's publishers and take the first
  match
- AND it SHALL skip with a stated reason only when there is genuinely nothing to look at
- AND taking `applications[0]` SHALL be treated as a defect, because it skips the spec on an estate
  with plenty to see

### Requirement: Assert what the portal actually renders

The platform SHALL assert what the portal actually renders.

#### Scenario: A screen's title is asserted

- GIVEN any screen
- WHEN it is asserted
- THEN the title SHALL be read from the shell's page head, which renders it from the route table

#### Scenario: The catalogue is asserted

- GIVEN the Catalog screen
- WHEN a listing is opened
- THEN it SHALL be the read-only listing, not the publisher's workspace

#### Scenario: The estate's health is asserted

- GIVEN Health Status
- WHEN it renders
- THEN a verdict per environment SHALL be present, and the component matrix SHALL be non-empty

#### Scenario: The notification surfaces are asserted

- GIVEN the bell and the Mail screen
- WHEN they are opened
- THEN both SHALL render without error, and the bell's popover SHALL close on Escape

### Requirement: Keep the suite alongside the other two

The platform SHALL keep the suite alongside the other two.

#### Scenario: The test layers are described

- GIVEN the repository
- WHEN the test commands are listed
- THEN `bun test` SHALL cover the control plane and `shared/`, `cargo test` the gateway, `bun run test:ui` the interface's
  decisions, and `bun run test:e2e` this suite
- AND the suite's output SHALL be written under the repository's own data directory rather than
  beside the source

### Requirement: Verify shared layouts at desktop, tablet and phone widths

The platform SHALL verify shared layouts at desktop, tablet and phone widths.

#### Scenario: A visual-system change ships

- GIVEN the navigation pages visible to the smoke user
- WHEN the layout suite runs
- THEN each SHALL render without page-level horizontal overflow at 390px, 820px and 1440px, in light and dark themes
- AND the suite SHALL check that mobile navigation closes with Escape and restores focus
- AND Telemetry SHALL be checked against the shell's selected environment
- AND each environment-scoped route SHALL be checked for exactly one screen selector
- AND the proxy workspace checks SHALL cover placement in loading, error, recovery and published states, keyboard reasons and return to the shell
- AND checks SHALL cover the version heading, first-stage publication action, single proxy creation entry and gateway Health Status destination
- AND workspace checks SHALL verify gateway-specific addresses, absence of a header URL, named icon actions and copying a Kafka URL without its method (D17, D18)
- AND workspace panel checks SHALL use accessible tab roles and selected state

#### Scenario: Invalid form drafts are tested without writing to the estate

- GIVEN a running portal
- WHEN the browser smoke suite exercises forms
- THEN it SHALL verify duplicate API names, numeric version formats, contextual resource types, taxonomy dependency resets, invalid product names and numeric gateway overrides
- AND it SHALL edit and abandon drafts without publishing, creating or saving objects

### Requirement: Exercise inactivity on disposable data

The Usage browser check SHALL use an isolated control plane and generated fixtures.

#### Scenario: The Usage journey runs

- WHEN the built portal opens Usage
- THEN the journey SHALL check subscription drill-down, deletion confirmation gating, owner recovery and narrow-screen layout without mutating a shared stack
