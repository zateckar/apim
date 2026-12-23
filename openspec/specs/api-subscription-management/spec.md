# api-subscription-management Specification

## Purpose

Define products, subscriptions and keys: how a consumer asks for access, how a publisher grants it,
who may see a key, and what each side of the relationship is allowed to do to the other.

## Requirements

### Requirement: State the scope of a new product

The portal SHALL describe product membership as the scope of access.

#### Scenario: A publisher opens Create a product

- GIVEN a publisher choosing members
- WHEN the product form opens
- THEN it SHALL explain that a subscription covers all included resources in the requested environment without promising a single key

### Requirement: Preserve subscription context through renewal and inspection

The platform SHALL preserve subscription context through renewal and inspection.

#### Scenario: Its details, keys or repeat request are opened

- GIVEN a subscription in a product or application
- WHEN its details, keys or repeat request are opened
- THEN the product count SHALL identify its scope across environments
- AND A publisher SHALL see key ownership in the details
- AND A consumer’s keys dialog SHALL name the product and stage
- AND Subscribe again SHALL carry a known member, product and environment to the wizard, falling back to the Catalog without a member
- AND The wizard SHALL show the resource kind and entitlements SHALL cover all resource kinds.

### Requirement: Distinguish configured limits and known subscriptions from missing data

The platform SHALL distinguish configured limits and known subscriptions from missing data.

#### Scenario: Limits are reviewed

- GIVEN the subscription wizard's Review step
- WHEN effective policy is loading or unavailable
- THEN each limit SHALL say loading or unknown rather than absent
- AND loaded limits SHALL be described as this API's configured limits in the selected environment, not guarantees about other APIs in the product or gateway activation
- AND quota periods SHALL retain their exact duration, written in the largest unit that divides
  them exactly ("30 days", "90 seconds"), and per-instance rate limits SHALL say they are counted on
  each gateway instance separately

#### Scenario: A subscription request completes

- GIVEN a pending or activating subscription
- WHEN its completion panel renders
- THEN it SHALL show the selected environment's live published gateway addresses, with their networks and a copy button each, when available
- AND it SHALL NOT invent a hostname, scheme or credential header
- AND its primary action SHALL open the subscription, and calling guidance SHALL link to the
  consumer listing's Getting started tab

#### Scenario: Products are displayed before subscriptions load

- GIVEN a product whose subscriber list has not loaded or failed
- WHEN its card renders
- THEN the count SHALL be unavailable and SHALL NOT say nobody subscribes
- AND the API membership picker SHALL read the complete paginated resource list

### Requirement: Subscriptions are to products, never directly to an API

The platform SHALL bind subscriptions to products.

#### Scenario: A consumer wants to call an API

- GIVEN an API in the catalogue
- WHEN a subscription is created
- THEN it SHALL be against a **product** that contains that API
- AND an API not in any product SHALL show, on its listing, that it is not yet sold anywhere

#### Scenario: A control that starts a subscription is labelled

- GIVEN any control that starts a subscription, wherever it appears — a subscription list, an API's
  workspace, the playground, the catalogue listing
- WHEN it renders
- THEN it SHALL be named for the thing being created, **New subscription**, and SHALL NOT name the
  API as the thing subscribed to
- AND the reason SHALL be that "Subscribe to this API" states the one thing the model denies: the
  subscription is held against a product, which is what the wizard then asks the reader to choose
- AND a control that merely goes looking SHALL say what it will find — a product, not an API

#### Scenario: A product is defined

- GIVEN an owning application
- WHEN it creates a product
- THEN the product SHALL contain only that application's own APIs
- AND the product name SHALL be unique across the estate

#### Scenario: What is in a product is chosen

- GIVEN the owner editing or creating a product
- WHEN the membership control renders
- THEN it SHALL be a list of checkboxes, one per candidate API, with a count of how many are ticked
- AND it SHALL NOT be a `<select multiple>`
- AND the reason SHALL be that removing an API takes it away from every subscriber at the next
  gateway poll, while a multi-select clears its entire selection on any un-modified click, renders
  the selection in a grey that all but disappears when the control is not focused, and offers the
  reader nothing that distinguishes "this product is empty" from "I have just lost what was in it"

#### Scenario: Products are browsed before editing

- GIVEN the application's products
- WHEN the Products page renders
- THEN each product SHALL show links to its current APIs and its subscriptions
- AND its membership editor SHALL start collapsed under "Edit APIs in this product"
- AND collapsing the editor SHALL retain pending edits and indicate unsaved changes in its summary
- AND a Create a product control above the list SHALL reveal the creation form; cancellation or successful creation SHALL close it

#### Scenario: A product is deleted

- GIVEN a product with pending, activating, active or revoking subscriptions
- WHEN deletion is attempted
- THEN it SHALL be refused with `409` naming the count
- AND the reason SHALL explain the risk of unexplained 404s and require cancellation or revocation and confirmation first

#### Scenario: A product is deleted from the Products screen

- GIVEN a product on the owner's Products screen
- WHEN deletion is offered
- THEN it SHALL go through the typed confirmation with the product's name typed back
- AND while the product has any of these open subscriptions the control SHALL be disabled with the count and
  the same reason, rather than offered and then refused

### Requirement: A subscription is per environment and carries a purpose

The platform SHALL record the environment and purpose of each subscription.

#### Scenario: A subscription is created

- GIVEN a product, a consuming application and an environment
- WHEN the subscription is created
- THEN a purpose of 3 to 500 characters SHALL be required
- AND the response SHALL be `201` carrying the id, the product, the application, the environment,
  the state and the purpose
- AND a primary key SHALL be minted, encrypted at rest, and never returned by this call

#### Scenario: The wizard and the direct endpoint reach one function

- GIVEN the subscribe wizard, which posts with the product in the path, and the direct
  subscriptions endpoint
- WHEN either is used
- THEN both SHALL go through **one** function
- AND the reason SHALL be that two entry points must not drift on which lifecycle states are
  subscribable

#### Scenario: A subscription is wanted for the API already open

- GIVEN an API's workspace with its subscriptions panel showing
- WHEN the reader wants access to that API
- THEN the panel SHALL offer **New subscription** directly, both in its head and from its empty
  state, linking to the subscribe wizard for that API
- AND the wizard SHALL offer the products containing that API, so the API is never re-chosen
- AND the panel SHALL read its list again when it is shown, because the request lands as a row in it
- AND the reason SHALL be that the answer to "how do I get a key for this" was a trip to the
  catalogue to search for the thing already on screen — including for the API's own publisher, who
  needs a subscription like anybody else to call it

### Requirement: Approve access, except to your own product

The platform SHALL approve access, except to your own product.

#### Scenario: A consumer subscribes to somebody else's product

- GIVEN a consuming application different from the product's owner
- WHEN the subscription is created
- THEN its state SHALL be `pending`
- AND an approval request SHALL be raised with the publisher, carrying the purpose

#### Scenario: An application subscribes to its own product

- GIVEN a consuming application that owns the product
- WHEN the subscription is created
- THEN its state SHALL be `activating`, with the decision recorded as the requester's own
- AND a notification SHALL be emitted saying own-product access was approved

#### Scenario: A publisher decides

- GIVEN a pending request
- WHEN the publisher approves or rejects it
- THEN the decision, the deciding user and the time SHALL be recorded
- AND the consumer SHALL be notified either way, with the rejection distinguishable from the
  approval

#### Scenario: A retired product is subscribed to

- GIVEN a product whose lifecycle is `retired`
- WHEN a new subscription is attempted
- THEN it SHALL be refused
- AND existing subscriptions to it SHALL keep working
- AND the rule SHALL be defined at the **product**, because the subscription unit is a product and
  not an API

### Requirement: Show a subscription from the reader's own side

The platform SHALL show a subscription from the reader's own side.

#### Scenario: A subscription is listed

- GIVEN a subscription between two applications
- WHEN it is rendered for either of them
- THEN it SHALL carry `viewerIs` — `consumer`, `publisher` or `other`
- AND the reason SHALL be that the same subscription means "our application calls their product" to
  one side and "their application calls our product" to the other, and a list that did not say
  which is which would be a list of opaque rows

#### Scenario: A subscription list is read

- GIVEN any signed-in user
- WHEN they list subscriptions
- THEN they SHALL see the ones their applications hold, and the ones somebody holds against their
  applications' products
- AND never anybody else's
- AND in neither case any key material

#### Scenario: A subscription list is drawn

- GIVEN a list of subscriptions, on its own screen or on an API's workspace
- WHEN it renders
- THEN each subscription SHALL occupy one row whose product, state, holder and purpose read across
  it rather than one below another
- AND the purpose SHALL be the field that is clipped when there is no room, with the whole of it
  available on hover and on the subscription's own screen
- AND the product's name SHALL link to the subscription's own screen
- AND the holder SHALL be named only where it can be another application — on an API's workspace —
  and not on the Subscriptions screen, which lists the selected application's own
- AND ending an active subscription SHALL be worded *Revoke*, in the row and in its confirmation
- AND the reason SHALL be that a subscription is four short facts, and giving each of them its own
  line meant three of them filled a screen

#### Scenario: A subscription list is empty

- GIVEN a subscription list with nothing in it
- WHEN it renders
- THEN the empty state SHALL carry the action, and the panel's head SHALL carry none
- AND the reason SHALL be that the empty state is required to name a next step, so a head action
  beside it is a second control doing the one thing the screen has to offer

#### Scenario: A publisher's products are listed with their subscribers

- GIVEN the Products screen, with several products and their subscriber tables
- WHEN a product has no subscriptions
- THEN its count SHALL remain visible without a repeated empty subscriber section
- AND the count SHALL be of open subscriptions — `pending`, `activating`, `active` or `revoking` — as the
  delete control counts them, while the table lists the ended ones too

#### Scenario: A publisher reviews the queue

- WHEN a filtered stage has decisions but no pending requests
- THEN the pending heading SHALL show zero without a second empty message
- AND an entirely empty stage SHALL explain how to return to all requests

#### Scenario: Explain publisher permissions once

- GIVEN the Products screen, with several products and their subscriber tables
- WHEN the rule about what publishing entitles the owner to — that they may withdraw anybody's
  access but can never see or replace a consumer's keys — is stated
- THEN it SHALL be said **once** for the screen rather than under each product
- AND the reason SHALL be that it is one rule about the owner's position, not a fact about a
  particular product, and repeating it turned a screen of six products into six copies of the same
  paragraph

#### Scenario: One subscription is opened

- GIVEN a subscription named by its own address
- WHEN it renders
- THEN it SHALL be that subscription's own screen — its keys, what it may call, and what it has
  spent — rather than the list it belongs to
- AND the reason SHALL be that none of those three are on the list, so falling back to the list
  reads as "there is nothing here" to a reader who followed a link to a specific thing

#### Scenario: One subscription is named

- GIVEN a subscription's own screen that has loaded
- WHEN its head renders
- THEN the page title SHALL be its product and environment, as "orders in DEV"
- AND the header SHALL list its state, the application holding it, the purpose and when it was requested,
  and SHALL NOT repeat the product and the environment the title is made of (ui-review D22)

#### Scenario: What a subscription may call is shown

- GIVEN a subscription's own screen
- WHEN it renders
- THEN it SHALL list every API in the product, each linking to its catalogue listing, with whether
  it is live in the subscription's environment
- AND an API that cannot be read SHALL say so on its own line without hiding the others
- AND the reason SHALL be that the route's purpose promised "what it may call" and the screen did
  not show it, so a reader holding a key still had to go and find where it worked
- AND once the subscription is `revoked`, `rejected` or `cancelled` the panel SHALL name what it covered
  with no address, state or example, because it may call nothing (ui-review M)

### Requirement: Keys belong to the consumer alone

The platform SHALL reserve subscription keys for the consumer.

#### Scenario: A key is revealed

- GIVEN an `active` subscription
- WHEN the consuming application's member calls reveal
- THEN both keys SHALL be returned with `Cache-Control: no-store`
- AND the reveal SHALL be audited
- AND a subscription that is not yet active SHALL be refused with `409` saying keys are available
  only after access is active

#### Scenario: A publisher tries to reach a key

- GIVEN a member of the product's owning application
- WHEN they attempt to reveal or rotate the subscription's keys
- THEN it SHALL be refused
- AND the reason SHALL be that a publisher who could rotate another application's key could break
  their caller silently at a moment of their choosing, and would learn a credential that is not
  theirs

#### Scenario: A publisher ends the relationship

- GIVEN a member of the product's owning application
- WHEN they revoke the subscription
- THEN it SHALL be permitted
- AND their capabilities on the subscription SHALL be exactly `read` and `delete`
- AND the reason SHALL be that an abusive or compromised consumer is the publisher's problem, and
  needing to find an administrator to stop it makes the platform the bottleneck in exactly the
  moment it should not be

### Requirement: Rotate one key at a time

The platform SHALL rotate one key at a time.

#### Scenario: A key is rotated

- GIVEN an `active` subscription
- WHEN the consumer rotates
- THEN they SHALL name `primary` or `secondary`, and anything else SHALL be refused
- AND a new key SHALL be minted for that slot, the rotation time recorded, and the other slot left
  untouched
- AND the reason SHALL be that two slots are what makes a rotation possible without an outage
- AND rotating a subscription that is not active SHALL be refused with `409`

#### Scenario: A rotation is asked for in the portal

- GIVEN the panel that shows a subscription's keys
- WHEN rotation is offered there
- THEN it SHALL offer **both** slots, because the primary is the key every consumer was issued on
  day one and a portal that can only rotate the secondary can never replace it
- AND it SHALL ask for confirmation before rotating a slot that holds a key, naming what stops
  working
- AND minting a slot that is empty SHALL NOT ask, because nothing stops working
- AND the confirmation SHALL NOT require the object's name to be typed, because nothing is being
  deleted
- AND the panel SHALL state the sequence — rotate the idle slot, move the callers, then rotate the
  other — because doing it in the other order is an outage
- AND the controls SHALL read **Reveal**, **Rotate** and **Issue**, and the confirmation **Rotate
  primary key** (or secondary) beside **Cancel**
- AND a revealed or newly minted key SHALL have a copy button beside it
- AND while the subscription is not active the panel SHALL say, in words on the screen, that keys
  can be revealed, rotated or issued only while it is
- AND the reason SHALL be that rotation is irreversible and stops every caller holding the old key
  at once, and that this is the panel people open in order to *read* a key — so a single unguarded
  click sat beside the value they came for

#### Scenario: The same keys panel is reached two ways

- GIVEN the subscription's own screen and the subscriptions list's keys dialog
- WHEN either shows keys
- THEN both SHALL render the same component
- AND the reason SHALL be that they had drifted: one offered both rotations and the other only the
  secondary, and neither showed an age — so which capabilities a reader got depended on which
  screen they happened to open

#### Scenario: A key is read

- GIVEN the keys panel
- WHEN it is opened
- THEN no key material SHALL be fetched
- AND revealing SHALL be a deliberate action per subscription, because every reveal is audited
  against the reader's name and opening a screen is not asking

#### Scenario: A rotated key reaches the fleet

- GIVEN a rotation
- WHEN the environment's configuration document is next built
- THEN it SHALL carry the sha256 of each **active** key
- AND plaintext keys SHALL never leave the control plane

### Requirement: A key has an age, and it stops working when it is old enough

The platform SHALL enforce the configured key lifetime.

#### Scenario: Each slot is dated separately

- GIVEN a subscription with two keys
- WHEN either is minted or rotated
- THEN that slot's minting time SHALL be recorded, and the other slot's SHALL be left alone
- AND the reason SHALL be that one date for the pair answers "when was this subscription last
  touched" and was being read as "how old is this key" — which is exactly wrong after a secondary
  rotation, the move that leaves the primary old being the one that resets the only clock watching
  it

#### Scenario: A key passes the warning age

- GIVEN a key older than `SUBSCRIPTION_KEY_WARN_DAYS` (365 by default)
- WHEN the subscription is read
- THEN the slot SHALL report `ageing`, and the portal SHALL raise the `key-ageing` attention item
- AND the key SHALL keep working, because the gap between warning and expiry is the runway a
  consumer needs to coordinate a rotation with the teams that call them

#### Scenario: A key passes the expiry age

- GIVEN a key older than `SUBSCRIPTION_KEY_EXPIRE_DAYS` (600 by default)
- WHEN the expiry job next runs
- THEN that slot SHALL be marked expired, once, with one audit entry naming the slot and its age
- AND the slot SHALL leave the environment's configuration document, so the gateway refuses the key
  without ever having heard of an expiry
- AND the subscription SHALL remain in the document with its other keys, or with none, rather than
  being dropped from it — the entry is what telemetry, quota and the logs name the caller by, and
  dropping it would turn "this key is dead" into an anonymous `401`
- AND the portal SHALL raise the `key-expired` attention item as a blocker
- AND rotating the slot SHALL clear the mark, because the new key is not the old one
- AND a subscription that is not `active` SHALL be left alone, because its keys stopped mattering
  for another reason and an expiry date would claim they died of old age

#### Scenario: An administrator changes the policy

- GIVEN the two thresholds
- WHEN they are set through `SUBSCRIPTION_KEY_WARN_DAYS` and `SUBSCRIPTION_KEY_EXPIRE_DAYS`
- THEN the warning age SHALL be clamped to no more than the expiry age, because a warning nobody
  can act on before the key dies is not a warning

### Requirement: Revoking is final

The platform SHALL treat revocation as irreversible.

#### Scenario: A subscription is revoked

- GIVEN an active subscription
- WHEN it is revoked
- THEN its keys SHALL stop working once the fleet applies the next configuration
- AND it SHALL NOT be un-revokable — a new subscription is the way back
- AND the chip SHALL say so: "revoked — its keys no longer work, and it cannot be un-revoked"

#### Scenario: A request is withdrawn before it is decided

- GIVEN a `pending` subscription
- WHEN the consumer ends it
- THEN it SHALL become `cancelled` rather than `revoking`
- AND the portal SHALL say "cancel this request", not "withdraw access", because nothing was
  granted and so nothing is being taken away

### Requirement: Offer the actions the subscription's state actually has

The platform SHALL offer the actions the subscription's state actually has.

#### Scenario: A subscription is listed in any state

- GIVEN a subscription in one of the seven states
- WHEN its row is rendered
- THEN the row SHALL offer the actions that state permits, or say what is being waited on
- AND `pending` SHALL offer to cancel the request, `active` its keys and revocation, `activating`
  revocation and a note that the gateways have not started accepting the keys
- AND `revoking` SHALL say the gateways have not stopped accepting the keys yet, and offer nothing,
  because the request is already in flight
- AND the three terminal states SHALL offer to subscribe again and nothing else
- AND the reason SHALL be that the list rendered exactly one button — Revoke — for three states and
  nothing at all for the other four, so a row in a terminal state looked like one the portal had
  forgotten about

#### Scenario: Ending a subscription is offered when there is something to end

- GIVEN a subscription that is `revoking`
- WHEN its own screen offers to end it
- THEN the control SHALL be disabled, and SHALL say that the gateways still accept its keys
- AND it SHALL NOT say "already revoked" for a state that is not revoked

#### Scenario: The screen of a subscription that is over

- GIVEN a subscription that is `revoked`, `rejected` or `cancelled`
- WHEN its own screen renders
- THEN it SHALL show its state, its application and what it covered, and SHALL NOT show keys, limits or a
  control to end it
- AND the consuming side SHALL be offered Subscribe again, with the product and environment chosen, as
  the list offers it, while the product still holds a resource
- AND the reason SHALL be that the screen gave rotation advice for keys that do not work, under a
  disabled Revoke, and left out the one act that state permits (ui-review M)

### Requirement: Show a consumer what they have spent

The platform SHALL show a consumer what they have spent.

#### Scenario: Usage is read

- GIVEN an active subscription with a quota unit
- WHEN its usage is read
- THEN it SHALL show what has been used in the current window, against the limit, and when the
  window resets
- AND the limit SHALL be the `quota`, or the one of several, of the API's effective policy in that environment whose
  scope and period match the window, and SHALL be left out rather than guessed when none does
- AND usage and consumer dashboard alerts SHALL use the same limit, matching the active unit,
  membership, scope and period. Operation counters SHALL match their own override only.
  An ambiguous product limit or a removed unit SHALL yield no limit and no exhaustion warning.
- AND both reads SHALL exclude closed windows before selecting the newest 100 live counters
- AND each window SHALL name what it is counted for — the API by name and version, the whole product, or
  one operation — rather than an id, and a rate limit SHALL name its API the same way, because a product
  may hold two versions with different limits
- AND the figure SHALL be the aggregate across every gateway instance rather than one instance's count
- AND where a rate limit applies, the screen SHALL state that it is counted on each gateway
  instance separately, so the total across instances is that many times higher, rather than hide it
- AND the usage panel SHALL be shown to the consuming side only, because the usage endpoint answers
  nobody else

### Requirement: Show a consumer how to use the key

The platform SHALL show a consumer how to use the key.

#### Scenario: A subscription page renders

- GIVEN a subscription that is pending, activating or active, seen by the consuming side
- WHEN its page renders
- THEN for every API in the product it SHALL show each published gateway address in the
  subscription's environment with a copy button, where the key goes — the header or query
  parameter name — and a copyable example call against that address
- AND the key's place SHALL be read from the API's effective `auth.subscriptionKey` unit in that
  environment rather than assumed, and an API with no such unit SHALL be said to ask for no key and
  be given an example without one
- AND when the effective policy cannot be read, it SHALL say where the key goes is unknown and show
  no example, rather than one with a guessed header
- AND the example SHALL reference the key as `$SUBSCRIPTION_KEY` inside double quotes, so a shell
  expands it, and the panel SHALL say to set it to one of the keys above
- AND an API not released in the environment, or with no published address there, SHALL say so
  instead of offering a call

### Requirement: Offer meaningful creation and subscription choices

The platform SHALL offer meaningful creation and subscription choices.

#### Scenario: A draft is edited

- GIVEN a product creation or subscription form
- WHEN its fields are edited
- THEN product names SHALL be checked against the name pattern and complete estate product list before creation
- AND a single subscribable product SHALL be stated without a redundant picker
- AND purpose length SHALL gate submission

### Requirement: There is one subscribe flow

The platform SHALL use the same subscription flow at every entry point.

#### Scenario: Every control that starts a subscription opens the wizard

- GIVEN any control that starts a subscription for a resource — the Subscriptions screen, an API's
  subscriptions panel, the playground, the catalogue listing
- WHEN it is activated
- THEN it SHALL navigate to the subscribe wizard for that resource, carrying the environment the
  reader is looking at as `environment`
- AND it SHALL NOT open a dialog
- AND the reason SHALL be that a second dialog had no environment choice, no limits and different
  wording, so the same act was asked two ways and a reader who started it one way got a different
  form from one who started it the other

#### Scenario: A subscription is started with no resource chosen

- GIVEN the Subscriptions screen, which lists the selected application's own subscriptions
- WHEN the reader wants a new one
- THEN the control SHALL go to the Catalog, labelled for what it will find — a product — and SHALL
  NOT name an API
- AND the reason SHALL be that the resource is what the reader has not yet chosen, so the Catalog is
  where that choice is made

#### Scenario: The Subscriptions screen is searched and explained

- GIVEN the Subscriptions screen with at least one subscription in the environment
- WHEN it renders
- THEN it SHALL offer, as the predecessor did, a search over the product, the subscription id and
  the purpose, and a state filter of the states present; the environment is the shell's switcher
- AND the heading SHALL say how many of how many while a filter narrows the list, and a list the
  filters empty SHALL be an empty state whose action clears them
- AND a collapsed *How to use your subscription key* SHALL say to send the primary key in the header
  the API's subscription-key unit names (`X-Api-Key` unless its owner chose another), that keys
  work only in this environment, and the order to rotate them in, with an example call

#### Scenario: The wizard opens where the address asks

- GIVEN an address carrying `environment` and `product`
- WHEN the wizard opens
- THEN the environment SHALL be preselected when it is one of the portal's environments, and the
  session's environment otherwise
- AND the product SHALL be preselected when it contains the resource, and the first product
  otherwise
- AND the choice SHALL be made once, at mount, so a later change of address does not move it

#### Scenario: The submit button names the outcome

- GIVEN the wizard's form, with the consuming application and the resource's publisher
- WHEN the submit button renders
- THEN it SHALL read **Subscribe** when the consuming application is the publisher, because the
  subscription is granted at once
- AND it SHALL read **Request access** otherwise, because the publisher decides
- AND the reason SHALL be that a button reading "Subscribe" followed by a completion panel reading
  "Request sent" told the reader the act had been done when it had only been asked for

#### Scenario: A request is made

- GIVEN a subscription request that has been created
- WHEN the wizard shows its completion panel
- THEN the line naming the consuming application SHALL NOT render, because the request is no longer
  the reader's to change
- AND the panel SHALL say who decides and what happens next

### Requirement: Subscribe from Catalog for the selected application

The platform SHALL subscribe from Catalog for the selected application.

#### Scenario: A Catalog subscription is started

- GIVEN an application selected in the main menu that the user may act for
- WHEN the user subscribes from Catalog
- THEN the form SHALL use that application automatically and display its name
- AND one form SHALL show the environment choices and purpose field with a submit action labelled
  **Subscribe** or **Request access** as the outcome requires, without wizard steps
- AND the environment SHALL default to the current session environment, with unpublished environments disabled and submission blocked until a live environment is selected
- AND the environment choice SHALL be the portal's segmented control, each disabled environment
  carrying its reason as a line on the screen, and the reason the submit action is disabled
  SHALL be written beside it
- AND the page title SHALL read "New subscription for <resource>" once the resource has loaded
- AND a product picker SHALL appear only when there is more than one product
- AND product and effective limits SHALL be available in an expandable disclosure
- AND inputs SHALL be disabled while the request is being submitted
- AND the form SHALL offer neither an application picker nor application creation, including for administrators
- AND the submitted subscription SHALL name the selected application as its consumer

#### Scenario: No usable application is selected

- GIVEN no selected application the user may act for
- WHEN the Catalog subscription form opens
- THEN it SHALL prevent subscribing and direct the user to select an application in the main menu
- AND it SHALL offer an account link and explain that membership requires an administrator

### Requirement: Commit product and subscription decisions with their audit records

Management writes SHALL commit atomically with audit and durable delivery intent. Products SHALL remain present through withdrawal confirmation.

#### Scenario: Commit product and subscription decisions with their audit records

- WHEN the audit or durable notification write fails during member replacement, product deletion, rotation or withdrawal
- THEN the failed decision SHALL leave the original product, membership, credentials, subscription state, delivery intent and gateway projection intact

#### Scenario: An automatic key change fails

- WHEN a platform key rotates or a consumer key expires
- THEN the key mutation SHALL commit with its audit record and any expiry notification or roll back for retry
- AND distinct slots and newly minted keys on the same subscription SHALL receive independent expiry notifications

#### Scenario: An authorized subscription page

- WHEN a reader supplies a limit or cursor
- THEN the server SHALL page visible relationships in descending creation time with ID ties after checking both sides, and retain the whole visible list without paging parameters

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

### Requirement: Preserve an approved relationship during inactivity suspension

Suspension SHALL act independently of the seven approval and revocation states.

#### Scenario: An approved consumer has not used a product

- WHEN the consumer or publisher lists or inspects a suspended subscription
- THEN the state chip SHALL read Suspended and the consumer SHALL have a route to recovery in Usage
- AND the gateway projection SHALL omit that relationship across the environment while normal key expiry, rotation and revocation remain effective
- AND product eligibility for a new subscription SHALL exclude suspended APIs
- AND a later revocation SHALL supersede any recovery action
