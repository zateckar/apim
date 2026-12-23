## ADDED Requirements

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

## MODIFIED Requirements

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
