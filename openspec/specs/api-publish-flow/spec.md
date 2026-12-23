# api-publish-flow Specification

## Purpose

Define how an API becomes a published thing: the three questions the wizard asks, what the control
plane refuses, and what one publish creates. See *Published Path Derivation*, *The Taxonomy* and
*Base Path Matching* in `openspec/project.md`.

## Requirements

### Requirement: Ask for each publication input once, where it is answered

The wizard SHALL state what an input needs beside that input, and SHALL NOT list the inputs of all three
steps above the stepper (ui-review D23): the list repeated the steps and the hints under their fields.

#### Scenario: A publisher answers a step

- **WHEN** a publisher opens a step of the wizard or edits an answer
- **THEN** each field SHALL carry its own rule, and the upload field SHALL name the document the chosen kind takes
- **AND** what is optional SHALL be marked at its field.

### Requirement: Ask the three publishing questions one at a time

The publish form SHALL be a three-step wizard: **Identify**, **Define**, **Route**. Each step's
label SHALL be one verb; a compound label is a step doing two things, which is what the third one
was before the product it asked for became automatic.

#### Scenario: The wizard opens

- GIVEN a member of an application
- WHEN they open the publish wizard
- THEN a stepper SHALL show all three steps, and the first SHALL be active
- AND steps beyond the furthest reachable one SHALL be **disabled rather than hidden**, so the
  shape of what is being asked is visible from the first screen

#### Scenario: A step is incomplete

- GIVEN a step whose answers are not yet sufficient
- WHEN it renders
- THEN the reason SHALL be shown as a sentence on the screen — "Still needed: …" — and the Next
  action SHALL be disabled
- AND it SHALL name the field, without repeating a rule the field already states under it
- AND the reason SHALL NOT live only in a disabled button's tooltip, which is a reason nobody can
  read on a phone

#### Scenario: Enter is pressed on a middle step

- GIVEN the wizard on any step but the last
- WHEN the form is submitted
- THEN it SHALL advance to the next step rather than publish
- AND the reason SHALL be that a form that submits from the middle is how somebody publishes an API
  they had not finished describing

#### Scenario: A completed step is revisited

- GIVEN a reachable earlier step
- WHEN the stepper entry or Back is used
- THEN it SHALL be opened with its answers intact
- AND going back SHALL always be allowed, because nothing is submitted until the last step

### Requirement: Ask for the address first

Step one SHALL ask only for what forms the published address.

#### Scenario: Step one is answered

- GIVEN the Identify step
- WHEN it renders
- THEN it SHALL ask for the API name, the type (visible `REST`/`SOAP` radio choices for APIs; fixed `MCP` or `A2A` when reached from those sections), the version, and the
  domain with its optional sub-domain
- AND a live preview of the resulting published path SHALL be shown once the identity fields are valid
- AND Identify SHALL show only the gateway-independent path, with no gateway hostnames, and explain
  that full URLs appear after choosing gateways in Route
- AND the step SHALL explain that the domain is the first segment of the address and the version
  the last, which is what makes the catalogue browsable and a URL legible without looking anything
  up

#### Scenario: Step one is validated

- GIVEN the Identify step
- WHEN it is checked
- THEN the name SHALL match `^[a-z0-9][a-z0-9-]{1,60}$` — "2–61 lowercase letters, digits or
  hyphens"
- AND the version SHALL match `^v[1-9][0-9]{0,30}$`
- AND a domain SHALL be required, with no "unclassified" escape, because a catalogue you cannot
  browse by domain is a list and one API without a domain makes the grouping incomplete

### Requirement: Take the definition from a paste, a file or a URL

The platform SHALL take the definition from a paste, a file or a URL.

#### Scenario: Step two is answered

- GIVEN the Define step
- WHEN it renders
- THEN it SHALL offer either "Upload or paste definition" or "Import from URL"
- AND the URL field SHALL be labelled **Discovery URL** for `mcp` and `a2a`, and **Definition URL**
  otherwise
- AND a pasted or uploaded definition SHALL be edited in the shared code editor
- AND the step SHALL also carry the description (as Markdown) and one optional documentation link

#### Scenario: A definition is imported from a URL

- GIVEN an import URL
- WHEN the control plane fetches it
- THEN the URL SHALL be checked against the denied ranges and the deny rules before any request is
  made
- AND a refused host SHALL produce a `400` naming what matched

#### Scenario: A definition is normalized

- GIVEN a Swagger 2.0, OpenAPI 3.0/3.1, WSDL 1.1, MCP manifest or A2A agent card
- WHEN it is imported
- THEN it SHALL be normalized into the single `ApiModel`, and everything downstream SHALL read that
  model rather than the upload
- AND the original format SHALL be recorded, so the source document can still be described

#### Scenario: A definition exceeds the cap

- GIVEN an upload larger than `MAX_SPEC_BYTES`
- WHEN it is submitted
- THEN it SHALL be refused

### Requirement: Refuse a definition whose own references do not resolve

The compiler SHALL require local references that resolve.

#### Scenario: Validating references

- WHEN a definition is imported or corrected
- THEN the compiler SHALL require local references that resolve

A definition is uploaded so the platform can route by it and validate against it. A reference that
points at nothing defeats the second half and says nothing about it: the schema cannot be compiled,
the operation is marked as having an unsupported schema, the gateway skips it, and the API
publishes with a `validate` unit reading `blocking` while every body goes through unchecked. The
contract is not less strict than intended — it cannot do the job it was uploaded for, and the
moment to say so is while somebody is still holding the file.

Self-contained therefore means **resolved**, not merely local, and it is one rule for both
dialects: an OpenAPI `$ref` and a WSDL's `message` and body `element` are the same promise.

#### Scenario: A `$ref` points outside the document

- GIVEN an uploaded OpenAPI or Swagger document carrying a `$ref` that is not a local pointer
- WHEN it is normalized
- THEN it SHALL be refused, naming the reference and where it sits
- AND the reason SHALL be that a remote `$ref` is an SSRF vector and an availability dependency on
  somebody else's web server at validation time

#### Scenario: A `$ref` points inside the document at nothing

- GIVEN a local `$ref` that resolves nowhere in the uploaded document
- WHEN it is normalized
- THEN it SHALL be refused, naming the pointer and saying that the operations using it would
  otherwise publish unvalidated
- AND resolution SHALL be RFC 6901 over the **whole** document, including array indices, because a
  reference into `paths` or into an `allOf` member is legal, and SHALL decode `%XX` as in any fragment
- AND a `$ref` inside an example, a default or an `x-` extension SHALL be read as data
- AND this SHALL apply to a definition corrected in place on an existing revision as well as to a
  first import

#### Scenario: A parameter, body, response, header or path is a reference

- GIVEN an OpenAPI or Swagger document whose operation names a shared parameter, request body, response,
  response header or path item by `$ref`
- WHEN it is normalized
- THEN the model SHALL carry what the reference stands for, exactly as if it had been written in place
- AND a `$ref` that leads back to itself SHALL be refused
- AND an operation's own parameter SHALL replace the path's of the same name and location, and its own
  `consumes` and `produces` SHALL replace the document's

#### Scenario: Two operations share an operationId

- GIVEN a document in which two operations declare the same `operationId`
- WHEN it is normalized
- THEN it SHALL be refused, naming both operations, because schemas are kept by `operationId` and one of
  the two would be validated against the other's
- AND operations without one SHALL each be given an id of their own, also where `/a-b` and `/a/b` would
  be written alike

#### Scenario: A WSDL names something it does not declare

- GIVEN an uploaded WSDL whose portType operation names an undeclared `message`, whose declared
  output message carries no element part, or whose input or output body element is not a global
  element of the inline schema set
- WHEN it is normalized
- THEN it SHALL be refused, naming the operation and the reference
- AND a WSDL carrying no inline schema at all SHALL still be accepted and validated as `no-schema`,
  because a contract that says nothing is not a contract that points at nothing

#### Scenario: The author is editing in the browser

- GIVEN the definition editor's local validation
- WHEN a `$ref` is external or resolves nowhere
- THEN it SHALL be reported against the document as an error, with the path to it, rather than only
  as a `400` after a failed save

### Requirement: Ask where it forwards, last

The platform SHALL ask where it forwards, last.

#### Scenario: Step three is answered

- GIVEN the Route step
- WHEN it renders
- THEN it SHALL ask for the backend URL in the first environment of the chain and which of the
  environment's gateways the API answers on
- AND full published URLs SHALL appear below the gateway selection, using only selected gateways'
  Internet and Intranet addresses, and SHALL update when the selection changes
- AND it SHALL NOT ask for a product

### Requirement: Give an API its own product unless told otherwise

The platform SHALL give an API its own product unless told otherwise.

#### Scenario: A publish names no product

- GIVEN a publish request with neither `productId` nor `productName`
- WHEN it is accepted
- THEN a product SHALL be created for this API, owned by the same application and named after the
  API, and the API SHALL be its first member
- AND the reason SHALL be that requiring one stopped every first publish to invent a bundle for a
  bundle of one, and the name people typed was the API's own
- AND the step SHALL say what will be created and where to bundle instead, rather than asking

#### Scenario: A second version of the same API is published

- GIVEN an API whose earlier version is already in one of this application's active products
- WHEN a later version is published naming no product
- THEN it SHALL join that same product rather than making another
- AND the reason SHALL be that two contracts for one business capability are one thing to subscribe
  to, and a consumer re-requesting access at every version increment would rightly ask why

#### Scenario: The API's name is already a product name

- GIVEN a product name that is taken, anywhere in the estate
- WHEN the automatic product is named
- THEN the application's own slug SHALL be appended, and a counter after that
- AND the publish SHALL NOT fail, because a failure on somebody else's naming is one the publisher
  can neither see nor fix

#### Scenario: A product is named explicitly

- GIVEN `productId` or `productName` on the request
- WHEN it is accepted
- THEN a chosen product SHALL be refused unless it is active and owned by the same application
- AND a new product name SHALL match the same pattern as an API name, and SHALL be refused with
  `409` if the name already exists
- AND the portal SHALL offer bundling on the Products screen rather than in the wizard, because it
  is the minority case and it is easier once the APIs exist

#### Scenario: Gateways are chosen

- GIVEN an environment with several gateways
- WHEN the selection is read
- THEN an absent selection SHALL mean **every** gateway the environment has, which is what
  publishing meant before an environment could hold more than one
- AND an explicitly **empty** selection SHALL be refused rather than quietly widened, because
  "published on no gateway" is an API with an address nobody can reach
- AND an environment with no gateway at all SHALL be refused with a message saying an administrator
  adds one on the Gateways screen

#### Scenario: Gateways are chosen for the environment being promoted into

- GIVEN a promotion into the next environment of the chain
- WHEN the promotion is composed
- THEN the destination environment's gateways SHALL be offered for selection, with a preview of the
  addresses the API will answer at there
- AND the selection SHALL default to the gateways it already answers on in that environment, and to
  all of them only when it is not there yet
- AND the reason SHALL be that a promotion is the first moment the API exists in the destination, so
  without the choice the only way to narrow it is to promote onto every gateway and then take some
  away — a window during which the API answers somewhere nobody chose
- AND gateway **names** SHALL travel, not ids, so a locality the destination does not have is
  refused by name rather than dropped

### Requirement: Derive the base path from the taxonomy, and refuse one outside it

The platform SHALL derive the base path from the taxonomy, and refuse one outside it.

#### Scenario: No base path is given

- GIVEN a domain, an optional sub-domain, a name and a version
- WHEN the base path is derived
- THEN it SHALL be `publishedPath({domain, subdomain, name, apiVersion})`
- AND the stored path SHALL NOT carry the version segment, which the gateway appends from the API's
  own `apiVersion`

#### Scenario: An explicit base path is given

- GIVEN a base path the publisher supplied
- WHEN it is validated
- THEN it SHALL be normalized, and it SHALL be under the domain's prefix — equal to it, or starting
  with it followed by `/`
- AND otherwise it SHALL be refused with a message naming the path, the prefix and the domain
- AND the reason SHALL be that two APIs in different domains could otherwise answer on the same URL
  and the catalogue's grouping would stop being a fact about the estate

#### Scenario: The address is already taken

- GIVEN an existing route with the same environment, host and base path
- WHEN a publish is attempted
- THEN it SHALL be refused, because `route` carries `UNIQUE(environment, host, base_path)`

### Requirement: Publish only into the first environment of the chain

The platform SHALL publish only into the first environment of the chain.

#### Scenario: A new API is published

- GIVEN any publish
- WHEN the target environment is decided
- THEN it SHALL be the first environment of `PROMOTION_CHAIN`, and the wizard SHALL say so on its
  final action
- AND reaching any later environment SHALL be a promotion, never a second publish

### Requirement: Show the HTTP front when choosing gateways

The platform SHALL expose the declared NGINX limits for each gateway in the gateway picker.

#### Scenario: A publisher reviews the destination

- GIVEN the gateway selection for publication, configuration or promotion
- WHEN the publisher reviews a gateway
- THEN the request size, upload, read and send timeouts or the absence of an NGINX HTTP front SHALL be visible
- AND promotion preview SHALL show the publisher any conflicts for the selected gateways as the selection changes

### Requirement: Carry the source's policy on promotion unit by unit

The platform SHALL carry the source's policy on promotion unit by unit.

#### Scenario: A promotion is composed

- GIVEN a promotion into a stage
- WHEN its policy is composed
- THEN it SHALL be the per-unit merge in `api-versioning-and-stage` ("Merge policy per unit on
  promotion, by where each target unit came from"), the same one the release plan applies, read
  against the stage's units **as they are at that moment**
- AND carried units SHALL be written `origin = 'seeded'` with the source named in `seeded_from_env`,
  and units set on the stage SHALL stay `'local'`
- AND the reason SHALL be that this path used to take the source's whole document, or keep the
  stage's whole document once it had one unit of its own, so a unit added upstream never arrived
  there and a removal upstream reached the stage by one path and not by the other

#### Scenario: The caller sends a document

- GIVEN a promotion whose request carries its own policy document
- WHEN it is applied
- THEN that document SHALL be the stage's own, and a unit in it SHALL be `'local'` unless it is a
  carried unit written back with its value unchanged

#### Scenario: The promotion sends a document

- GIVEN a promotion whose request carries a `policy`
- WHEN the promotion is composed
- THEN that document SHALL be used, and its units SHALL be `'local'`, because it was decided for the
  destination

### Requirement: Refuse a duplicate API within an application

The platform SHALL refuse a duplicate API within an application.

#### Scenario: The same name and version already exist

- GIVEN an application that already publishes `<name>` at `<version>`
- WHEN the same pair is published again
- THEN it SHALL be refused with `409` saying the API name and version already exist

#### Scenario: A definition names one thing twice

- GIVEN a WSDL binding that declares two operations of one name, or an MCP manifest that lists a tool twice
- WHEN it is read
- THEN it SHALL be refused naming the operation or tool, because a call and a policy select by that name
- AND an XSD type derived from itself, a type that is referenced and not declared, and a length or digits
  facet that is not a whole number SHALL be refused rather than compiled to a rule that checks nothing
- AND the order in which a schema declares its types SHALL NOT change what the compiled validator checks

### Requirement: Validate the backend before accepting it

The platform SHALL validate the backend before accepting it.

#### Scenario: A backend URL is given

- GIVEN a backend URL
- WHEN it is validated
- THEN it SHALL be checked against the denied ranges and the deny rules (`egress-governance`)
- AND an absent backend SHALL be refused with "backendUrl is required for `<ENVIRONMENT>`"

#### Scenario: A single URL and a pool are both accepted

- GIVEN `backendUrl`, or `pool` with a `rule`
- WHEN either is read
- THEN both SHALL land on the same reader, so a pool cannot mean one thing on publish and another
  on the properties form
- AND a single `backendUrl` SHALL become a one-member pool with the `failover` rule

#### Scenario: A client certificate is named

- GIVEN a `clientCertRef`
- WHEN it is validated
- THEN the certificate SHALL exist, belong to the same environment, be unexpired, belong to the
  API's own application, and be one the caller may use
- AND otherwise the publish SHALL be refused, naming which of those failed

### Requirement: Require a subscription key through the environment's global rule

The platform SHALL require a subscription key by a global rule of each environment, which every API
follows without storing anything of its own (api-policy-controls).

#### Scenario: An API is published with no policy

- GIVEN a publish that carries no policy document
- WHEN it is accepted
- THEN the API SHALL store no policy of its own, and the environment's global rules SHALL apply
- AND a subscription and its key SHALL therefore be needed to call it wherever the key rule is on

#### Scenario: An owner changes how the key is required

- GIVEN a caller who may edit the API, and an environment whose key rule is fixed
- WHEN any write would change, switch off or replace the key on the API
- THEN it SHALL be refused, naming the global rule, on every one of those paths
- AND the reason SHALL be that an open route is the one policy change whose blast radius is the
  whole internet, and the owner is exactly the person with a reason to want it

#### Scenario: An administrator opens one API

- GIVEN an administrator
- WHEN one API must be callable without a key
- THEN they SHALL make an exception from the key rule for it, with a reason, after seeing that it opens
  the API

#### Scenario: An owner saves something unrelated

- GIVEN a member saving a description, a backend or a gateway selection
- WHEN the document does not name `auth.subscriptionKey`
- THEN the save SHALL succeed and the key SHALL stay required, because it is not the API's to remove

### Requirement: Publish as one durable operation, all or nothing

The platform SHALL publish as one durable operation, all or nothing.

#### Scenario: A publish is accepted

- GIVEN a valid publish request with an `Idempotency-Key`
- WHEN it is accepted
- THEN in one transaction it SHALL create the resource, its first revision, its route, its gateway
  bindings, its backend binding, its policy and — when asked — its product
- AND an `operation` SHALL be queued and `202` returned
- AND the caller SHALL be returned to the API's workspace, where deployment progress is visible

#### Scenario: Any part fails

- GIVEN a publish where any step is refused
- WHEN it fails
- THEN nothing SHALL be written, because the whole publish is one transaction
- AND the refusal SHALL name what failed in the `detail` of a problem document

#### Scenario: The publish is retried

- GIVEN the same `Idempotency-Key` and the same request
- WHEN it arrives again
- THEN the original operation SHALL be returned and nothing duplicated

### Requirement: Preview exactly what a consumer will call

The platform SHALL preview exactly what a consumer will call.

#### Scenario: The preview renders

- GIVEN the chosen gateways and the derived path
- WHEN the preview renders
- THEN it SHALL show the published URL per gateway, composed from the gateway's public hostname and
  the derived path
- AND it SHALL be derived by the **same function** the control plane validates against, so what the
  preview says is what the gateway will answer on

### Requirement: Validate identity and URLs before leaving their step

The platform SHALL validate identity and URLs before leaving their step.

#### Scenario: A name is already in use

- GIVEN the new-resource wizard and its application's existing resources
- WHEN an existing name is entered, regardless of version
- THEN Next SHALL be disabled and the name field SHALL explain the conflict and link to its workspace for editing or creating a new version
- AND the check SHALL wait for the complete paginated resource list; a read failure SHALL offer Retry and prevent advancement
- AND the control plane SHALL continue to enforce name/version uniqueness for every caller, including the separate new-version workflow

#### Scenario: A field needs correction

- GIVEN an invalid name, version or HTTP URL on a publishing step
- WHEN the publisher tries to advance through Next or the stepper
- THEN that step SHALL remain incomplete and a visible correction SHALL be shown
- AND the version rule SHALL be shared with the control plane
- AND name and version errors SHALL be associated with their inputs for assistive technology
- AND the domain and optional sub-domain SHALL appear in one group, stating the prerequisite once beside the disabled sub-domain and explaining that changing the domain clears the selected sub-domain
- AND the definition-source alternatives SHALL remain visible as radio choices

### Requirement: Bound publication lookups

The portal SHALL check candidate names and browse active products without fetching the entire estate.

#### Scenario: Check a name and choose a product in a large workspace

- WHEN a publisher enters a valid API name
- THEN the wizard SHALL check for that name within the selected application across all versions using a case-insensitive lookup
- AND the new version dialog SHALL page and search active products owned by the application, keeping the chosen product available when browsing other pages
