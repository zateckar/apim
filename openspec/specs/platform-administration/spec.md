# platform-administration Specification

## Purpose

Define the estate's own controls: the directory of people and applications, the gateways and the
replicas behind them, and the audit trail over all of it. These are the screens in the sidebar's
Administration group.

## Requirements

### Requirement: Describe the records that are present

The platform SHALL describe the records that are present.

#### Scenario: The reader checks what the record represents

- GIVEN an application, gateway detail or integration list
- WHEN the reader checks what the record represents
- THEN the application SHALL label the combined activity and Kafka count and identify nonzero deletion blockers
- AND Gateway publication counts SHALL include all resource kinds under Resources published
- AND A missing gateway SHALL omit the serving description
- AND Log search SHALL explain why its direct reads have no entry in Recent exchanges.

### Requirement: Keep administration actions consistent with their prerequisites

The platform SHALL keep administration actions consistent with their prerequisites.

#### Scenario: A member sees an empty application directory

- GIVEN a non-administrator
- WHEN the directory has no applications
- THEN the empty state SHALL direct them to their memberships and SHALL NOT open application creation

#### Scenario: A different unmapped group is selected

- GIVEN an open application creation form
- WHEN another unmapped group is chosen
- THEN the form SHALL show that group's value rather than retain the previous group's draft

#### Scenario: An application is successfully deleted

- GIVEN an allowed deletion
- WHEN it completes
- THEN navigation SHALL open the Applications list as well as changing the address bar

#### Scenario: An administrator views their own account

- GIVEN the role controls
- WHEN they render for the signed-in administrator
- THEN self-demotion SHALL be disabled with its reason
- AND password reset inputs SHALL mask the draft password

#### Scenario: A change is made on an account's page

- GIVEN an administrator who sets a password, or changes something else, on the page of an account
- WHEN the change succeeds and the page reads the account again
- THEN the page SHALL stay as it is while it reads, and what it said of the change SHALL stay readable

#### Scenario: Directory or audit reads fail

- GIVEN an unsuccessful read
- WHEN the page renders
- THEN it SHALL show the failure without claiming the directory or audit is empty
- AND People and Applications SHALL withhold result counts while their reads are pending or failed

### Requirement: A member at an administration address is either shown the state or sent to their own

The portal SHALL restrict non-administrators to permitted views.

The Administration group is offered only to administrators. A member still reaches its addresses
through an old link or a typed address, and what they meet depends on whether the state behind the
screen explains something about their own APIs.

#### Scenario: A member deep-links into Trust, Global policy or Applications

- GIVEN a member who opens Trust, Global policy or Applications
- WHEN it renders
- THEN the current state the control plane lets them read SHALL be shown
- AND on Trust, where the list of authorities is an administrator's read, the tab SHALL say so rather than
  that the state is visible there
- AND every control SHALL be disabled with one sentence saying only a platform administrator can
  change it and that the current state is readable here
- AND the reason SHALL be that these explain why a member's own API behaves as it does — which
authorities its backend is checked against, which global rules every API follows, who owns what
- AND whoever wrote a row — an exception, a deny rule, a global rule, a downgrade — SHALL be shown
  by display name, resolved by the control plane, with the principal id only as a tooltip: a
  member cannot read the directory, so an id on these screens is one they cannot look up

#### Scenario: A name identifies an application outside the reader's memberships

- GIVEN an application shown in the directory, Trust or a dependency or impact view
- WHEN the reader is neither an administrator nor a member of it
- THEN the name SHALL remain readable without offering a restricted roster link
- AND a direct roster bookmark SHALL explain who can open it and offer the application directory without sending a forbidden roster request
- AND the directory's Yours label SHALL mean actual membership even for administrators

#### Scenario: A member deep-links into any other administration screen

- GIVEN a member who opens Gateways, one gateway's page, Gateway settings, External systems, People,
  one other person's account, Telemetry or Audit
- WHEN it renders
- THEN the screen SHALL say it is for administrators, and SHALL link to the open screen that
  answers a member's version of the question: Health Status for the gateway screens, the dashboard
  for traffic, Activity for what changed, and their own account for people
- AND it SHALL NOT render the screen's chrome around a refusal — "0 people", an empty chart and a
  `403` banner read as an estate with nothing in it rather than as a screen that is not theirs

#### Scenario: The Audit log is read

- GIVEN the audit trail
- WHEN it is requested
- THEN it SHALL be administrator-only
- AND it SHALL show who changed what, when, and what happened as a result

### Requirement: Manage people in one directory, whichever provider authenticated them

The platform SHALL manage people in one directory, whichever provider authenticated them.

#### Scenario: Sign-in guidance matches the provider

- GIVEN development sign-in without a password
- WHEN a member reads session advice or an administrator reads a profile
- THEN the portal SHALL NOT suggest changing a password or attribute the account to a directory
- AND session advice SHALL refer to sessions because one browser can hold successive sessions
- AND People SHALL describe local account creation only when enabled

#### Scenario: The People screen renders

- GIVEN an administrator
- WHEN People renders
- THEN every principal SHALL be listed with the provider that authenticates them, their display
  name, their role, whether they are disabled, their applications, and when they last signed in

#### Scenario: An administrator changes somebody's role or applications

- GIVEN a principal
- WHEN their role or memberships are changed
- THEN it SHALL take effect on that person's next request
- AND it SHALL be audited

#### Scenario: A membership came from the identity provider

- GIVEN a membership whose source is the identity provider's group claim
- WHEN it is revoked locally
- THEN the response SHALL explain that the directory will simply re-add it at the next claims
  refresh
- AND the portal SHALL show that explanation after the removal, rather than discarding the response
- AND the revocation SHALL not require a typed confirmation, because the button beside it grants it
  back

#### Scenario: A membership is removed in the portal

- GIVEN a membership on a person's page or on an application's page
- WHEN Remove is chosen
- THEN one dialog SHALL name the person and the application and say that they can no longer publish
  or change what it owns from their next request, with a single Remove and a Cancel
- AND when the membership came from an identity provider group, the dialog SHALL say before the
  click that it returns at the next claim refresh while they are still in that group
- AND both pages SHALL use the same dialog and the same request, so the two sides of a membership
  cannot describe it differently

#### Scenario: An administrator changes a role

- GIVEN a person's page
- WHEN the role controls render
- THEN only the change that applies SHALL be offered — "Make an administrator" for a member, "Make a
  member" for an administrator
- AND when a demotion leaves the person an administrator because the identity provider grants it,
  the response's explanation SHALL be shown beside the controls
- AND "Make an administrator" SHALL ask once in a dialog that states what the role reaches before it
  is applied, without a typed confirmation — it is undone by "Make a member", but it grants every
  application and the estate's controls in one click

#### Scenario: One person or one application is opened

- GIVEN a person's page or an application's page
- WHEN it has loaded
- THEN the page title SHALL be the person's display name or the application's name, rather than the
  route's generic "Person" or "Application"
- AND the page SHALL NOT draw its own link back to the list, because the shell's trail already does

#### Scenario: A member opens their own person page

- GIVEN a member who is not an administrator, at `/users/<their own id>`
- WHEN the page renders
- THEN the address SHALL be replaced by `/account`, their account page — who they are, their
  applications, where they are signed in — titled as that page and with no trail back to People
- AND it SHALL NOT show the administrator's controls for a person (role, memberships, sessions,
  password reset, disable), every one of which the server refuses them
- AND another person's page SHALL still say it is for administrators

#### Scenario: Somebody is signed out

- GIVEN a principal
- WHEN an administrator ends their sessions
- THEN every session SHALL be revoked
- AND it SHALL not require a typed confirmation, because it is a containment action rather than a
  deletion: nothing is lost and they can sign in again
- AND it SHALL still be asked once in a dialog naming the person and how many sessions end, because
  whatever is unsaved in those browsers is lost
- AND each session SHALL be listed by its browser, as the person's own account lists it, so the
  administrator can tell them apart

#### Scenario: The last administrator would be removed

- GIVEN exactly one enabled administrator, or an administrator acting on themselves
- WHEN a disable or demote is attempted
- THEN it SHALL be refused with `409`, not `403`
- AND the reason SHALL be that the caller *is* an administrator; there is simply no valid end state
  on the other side

### Requirement: Every owned thing belongs to exactly one application

The platform SHALL assign each owned object to one application.

#### Scenario: The Applications screen renders

- GIVEN an administrator
- WHEN Applications renders
- THEN every application SHALL be listed with its members, its LeanIX metadata when known, and what
  it owns — APIs, products, certificates and Kafka topics
- AND the loaded list SHALL be searchable by name, id and directory group, with a visible result count and a clear-search action when nothing matches
- AND creation SHALL be offered in the section header, and application detail SHALL show ownership counts separately from editable identity fields

#### Scenario: Membership is changed from the application's side

- GIVEN an application's page
- WHEN an administrator opens it
- THEN it SHALL list the members with how each got there, offer to remove each, and offer to add
  somebody by searching the directory by name, username or email — at least two characters, with
  disabled accounts and existing members left out of the results
- AND it SHALL use the same membership endpoints as the person's page
- AND for a member reading their own application, the add and remove controls SHALL be shown
  disabled, with the one sentence saying only a platform administrator can change who is in an
  application

#### Scenario: An application is created

- GIVEN an administrator
- WHEN they create an application
- THEN a LeanIX metadata lookup SHALL be emitted for it
- AND it SHALL be available in the application picker to its members

#### Scenario: An application is deleted

- GIVEN an application that still owns something
- WHEN deletion is attempted
- THEN it SHALL be refused, naming what it owns
- AND a permitted deletion SHALL go through the typed confirmation with the application's name typed
  back

### Requirement: A gateway is a named deployment; its replicas are an operational fact

The platform SHALL distinguish a named gateway from its running replicas.

#### Scenario: The Gateways screen renders

- GIVEN an administrator
- WHEN Gateways renders
- THEN each environment's gateways SHALL be listed with their name, label, public address,
  intranet address, and whether they are enforcing or paused
- AND gateways SHALL be ordered by name
- AND a gateway SHALL have no kind, class or category: its name and its label are what it is, and a
  taxonomy nothing reads is a field an administrator must fill in and cannot be told the meaning of
- AND each gateway SHALL be read, not edited, in place: its addresses (each with a copy button),
  how many APIs are published on it and how many of its replicas are answering; adding a gateway and
  editing one's addresses and locality SHALL each be a dialog opened by a button, because a page an
  administrator came to read was otherwise three editable boxes per gateway
- AND each gateway SHALL link to its own page (see *A gateway has a page of its own*), and the
  Gateways screen SHALL NOT list its replicas: they are minted, revoked and read there, so a replica
  table lives in one place rather than being drawn on two screens that can disagree
- AND an environment with no gateway SHALL be an empty state whose action adds one

### Requirement: A gateway has a page of its own

The portal SHALL provide a dedicated page for each gateway.

The gateway's page is `/gateways/:environment/:gateway`. It is one screen with the gateway's addresses,
replicas, settings and uptime, and the controls that belong to the gateway as a whole.

#### Scenario: A gateway's page renders

- GIVEN an administrator and a gateway in an environment
- WHEN its page renders
- THEN the page title SHALL identify the gateway and environment together
- AND the page head SHALL offer one compact Health Status link to the same environment's uptime without introductory prose or a duplicate link in empty uptime (D15)
- AND it SHALL show its internet and intranet addresses with copy buttons, its locality, and how
  many APIs are published on it
- AND it SHALL show whether its deployments are paused, with the pause or resume control
- AND it SHALL show the declared HTTP proxy limits from the gateway list as the gateway picker does
- AND it SHALL list its replicas as Health Status does (config digest, last seen, requests, TLS key
  exchange where the replica terminates TLS, and state with a refused config's reason inline), with
  a Revoke control on each live replica and a mint control
- AND it SHALL show the settings in force for this gateway, each with the layer it came from, and a
  link that opens Gateway settings on this gateway's layer
- AND it SHALL show this gateway's uptime strip for the last 24 hours, matched by its environment and
  name, or an empty state saying none has reported with a Refresh uptime action
- AND a failed uptime read SHALL offer a retry without claiming that no checks reported, and a failed replica
  read SHALL NOT claim that nothing serves the gateway

#### Scenario: A gateway's page reads the same data as the screens it summarises

- GIVEN a gateway's page and Health Status
- WHEN both show one gateway's replicas
- THEN they SHALL be drawn by the same component, so a replica's state, digest and refusal read the
  same on both
- AND the page SHALL add no endpoint: its addresses and counts come from the gateway list, its
  replicas from the environment's health, its settings from the gateway-settings model, and its strip
  from the synthetic history

#### Scenario: A gateway's page is for administrators, and is reached from the screens that describe it

- GIVEN a member who opens a gateway's page directly
- WHEN it renders
- THEN it SHALL say it is for administrators and link to Health Status, as the other administration
  screens do
- AND the page SHALL NOT be in the sidebar: it is reached from the Gateways list, from a gateway's
  section on Health Status, and from a gateway's name on Gateway settings
- AND the control plane SHALL refuse every change it makes on every request, as it does for the list

#### Scenario: A gateway's deployments are paused or resumed

- GIVEN a gateway
- WHEN an administrator pauses its deployments
- THEN a dialog SHALL first say that it keeps serving what it has, and that publishes, policy
  changes and promotions in its environment that include it are held until it is resumed and then
  continue on their own
- AND resuming SHALL be one click, because it is the safe direction: held changes go out and
  nothing stops
- AND an edit to the gateway that does not name `paused` SHALL leave it as it is when that edit is
  written, not as it was when the edit began — a label change whose body was still arriving when
  another administrator paused the gateway un-paused it, releasing everything the pause held
  (`formal/Formal/StaleWrite.lean`)

#### Scenario: A gateway's address is published

- GIVEN a gateway behind a reverse proxy
- WHEN its public address is set
- THEN that address SHALL be what every API URL the portal shows a consumer is built from
- AND a **replica's** address SHALL never be published
- AND the reason SHALL be that a consumer who learned one would be holding a URL that stops working
  the next time the fleet is resized

#### Scenario: A gateway is added or removed

- GIVEN an administrator
- WHEN a gateway is added to an environment
- THEN its name SHALL be unique within that environment and match the gateway name pattern
- AND removing one SHALL be refused while anything is published on it, naming what

#### Scenario: What a gateway enforces is changed

- GIVEN an administrator
- WHEN they change a gateway's concurrency ceilings, body cap, cache sizes, telemetry bounds or
  access log
- THEN they SHALL do it on the Gateway settings screen, for the fleet, one environment or that one
  gateway, and never by editing a container's environment
- AND the full requirements for that screen and its resolution are in `gateway-settings`

### Requirement: Mint an instance token once, show it once, and cap how many there are

The platform SHALL mint an instance token once, show it once, and cap how many there are.

#### Scenario: A replica's token is minted

- GIVEN an administrator and a gateway
- WHEN they mint an instance token
- THEN the token SHALL be shown **once** and stored only as a hash
- AND minting SHALL be administrator-only
- AND the portal SHALL name the replica and mint in a dialog, and show the token in that dialog
  with a copy button and a sentence saying it will not be shown again; closing the dialog SHALL be
  the point after which it is gone, rather than a banner that stays on the page for anybody who
  walks past
- AND when the gateway is at its ceiling the mint button SHALL be disabled with the reason beside it

#### Scenario: Too many instances are minted

- GIVEN a gateway that already has `MAX_INSTANCES_PER_TARGET` instances
- WHEN another is minted
- THEN it SHALL be refused, naming the bound
- AND the reason SHALL be that the telemetry row count stays arithmetic rather than a hope

#### Scenario: A token is revoked

- GIVEN an instance
- WHEN it is revoked
- THEN that instance SHALL stop serving at its next poll
- AND the revocation SHALL be audited
- AND in the portal it SHALL be a *Revoke…* button that opens a dialog holding the typed
  confirmation, open, with the replica's name to type back, because a revoked token cannot be
  un-revoked

#### Scenario: An instance's state is read

- GIVEN registered instances
- WHEN Health Status renders their detail
- THEN each SHALL show which configuration digest it has activated, when it was last seen, its
  process stats, and anything it has refused to activate — including a settings block its container
  cannot honour
- AND its chip, on Health Status and on a gateway's page alike, SHALL be **Revoked**, **Not reporting**,
  **Refused config**, **Catching up** or **Healthy**, worst first, with the underlying reason in the
  tooltip
- AND **Refused config** SHALL be distinct from **Catching up**, because a replica that refused its
  document keeps serving the last one and will not converge on its own, and "catching up" tells an
  administrator to wait for something that is not coming
- AND an instance not seen within `INSTANCE_STALE_AFTER_SEC` SHALL be stale

### Requirement: Inspect what a gateway would be served

The platform SHALL inspect what a gateway would be served.

#### Scenario: An environment's configuration is read

- GIVEN an administrator
- WHEN they read an environment's configuration document
- THEN it SHALL be the same document the gateways receive, including its digest
- AND any routes that could not be rendered SHALL be listed with the reason
- AND no plaintext subscription key SHALL appear in it

### Requirement: The estate's screens follow capability, not inventory

The platform SHALL base estate navigation on available capabilities.

#### Scenario: An estate has nothing configured yet

- GIVEN a fresh deployment
- WHEN the administration screens render
- THEN each SHALL be present with an empty state naming the next action — registering a gateway,
  minting a replica, adding a trust anchor
- AND no administration screen SHALL disappear because it has nothing in it yet

### Requirement: Make audit events easy to scan

The platform SHALL make audit events easy to scan.

#### Scenario: The audit table renders

- GIVEN recorded audit events
- WHEN Audit is opened
- THEN it SHALL show the newest events first, with date and time, actor, action, subject and outcome
- AND it SHALL request them 50 at a time and offer Load more while the log holds older events, saying how many are shown
- AND the actor and the subject SHALL be shown by name where the control plane can name them — a
  person, an API, an application, a product — linked to their screen where they have one, with the
  stored id beneath in monospace; a subject with no name SHALL be shown as stored
- AND the action SHALL be shown in words, with its code beneath in monospace; a code the screen does
  not name SHALL be shown in words made from the code itself
- AND the outcome SHALL be a status chip in words: Succeeded, Refused, Failed
- AND each nonempty detail SHALL be available through a View details disclosure rather than expanded JSON in every row
- AND loading SHALL show a skeleton, and an empty audit SHALL offer Refresh events
- AND Refresh events SHALL remain available above a populated table

#### Scenario: The audit is filtered on the server

- GIVEN an administrator filtering the audit
- WHEN they set an action, an actor, a date range or a search
- THEN the filter SHALL be applied by the control plane over the whole log, not over the events already loaded
- AND an action SHALL match its code exactly, or every code under a prefix when it ends in a dot (`subscription.`)
- AND an actor SHALL match a principal id, and a subject SHALL match a stored `kind:id` exactly
- AND a date range SHALL be inclusive at both ends, a bare date standing for the whole of that day in UTC
- AND a search SHALL match, without regard to case, the action, the actor, the subject, the outcome, and
  the display names of the actor and of the subject — and its wildcard characters SHALL be searched for, not obeyed
- AND a filter the control plane cannot read SHALL be refused with `400` naming the parameter
- AND when no filter is set and the log was read, the screen SHALL say it is showing the whole log
- AND a search with no matches SHALL say so and offer Clear filters

#### Scenario: The audit is paged without drifting

- GIVEN a reader paging through the audit
- WHEN a page is requested with the `nextCursor` of the one before
- THEN the page SHALL be the events strictly older than the last one already returned
- AND an event recorded while the reader pages SHALL NOT repeat or shift an event they have not yet seen
- AND events that share a timestamp SHALL each appear once
- AND the reason SHALL be that the audit is written constantly, so an offset would repeat or skip events as new ones arrive

#### Scenario: The audit is exported

- GIVEN an administrator with filters set
- WHEN Export CSV is chosen
- THEN the file SHALL hold every event the filters match, newest first, with the same columns the screen shows, the names beside the ids
- AND a cell that a spreadsheet would read as a formula SHALL be written as text
- AND when the filters match more than 5000 events the export SHALL be refused with `400` and SHALL NOT be cut short, and the screen SHALL say so rather than offer a partial file
- AND the export SHALL be administrator-only, enforced by the control plane on every request

### Requirement: Check directory and gateway drafts before submission

The platform SHALL check directory and gateway drafts before submission.

#### Scenario: A draft is edited

- GIVEN an application, local account, gateway or replica creation form
- WHEN its fields are edited
- THEN the portal SHALL check its known name format and loaded duplicates in the correct scope; gateway names are per environment and active replica names per gateway
- AND complete name lists SHALL be used for directory creation checks
- AND local account passwords SHALL be masked and validated against the advertised minimum length and the 200-character maximum
- AND optional email and gateway URL fields SHALL show syntax errors before saving

### Requirement: Open readiness for one environment

Gateways SHALL offer administrators an explicit readiness action per environment.

#### Scenario: An administrator opens readiness

- WHEN the action is selected
- THEN the inspection and rollout actions SHALL use that environment independently of the application dashboard selection

### Requirement: Commit fleet writes with their audit events

The mutation SHALL roll back and no token SHALL be returned.

#### Scenario: Commit fleet writes with their audit events

- WHEN an audit insert fails during replica or gateway administration
- THEN the mutation SHALL roll back and no token SHALL be returned

#### Scenario: Check gateway capacity

- WHEN an administrator reads the capacity endpoint for a target
- THEN the response SHALL include the current encoded document size, part count, budget and names of unrevoked replicas without confirmed chunk support
- AND the ordinary gateway list SHALL NOT force document rendering
- AND the response SHALL include the configured quota entry limit and separately identify unrevoked replicas without confirmed compressed quota support

### Requirement: Commit application directory edits atomically

Application writes SHALL preserve the prior directory and metadata on failure.

#### Scenario: A combined rename and remap conflicts

- WHEN a new application name is available but the requested source group is already taken
- THEN both original fields SHALL remain unchanged
- AND application creation, modification or deletion SHALL roll back associated metadata, membership and application writes on audit failure

#### Scenario: Part of a person's change is refused

- GIVEN one request that changes several of a person's fields
- WHEN any of them is refused
- THEN none of them SHALL be applied, and nothing SHALL be audited as done
