# api-policy-controls Specification

## Purpose

Define policy as a closed, declarative JSON vocabulary, written as rules on three levels — the
platform's, the environment's global rules and the API's own — and resolved into the one document a
gateway runs. See *Policy Vocabulary* in `openspec/project.md`.

## Requirements

### Requirement: Name the full population affected by global rules

The platform SHALL name the full population affected by global rules.

#### Scenario: An environment contains several resource kinds

- GIVEN REST, SOAP, MCP or A2A resources
- WHEN a reader checks counts, exceptions or validation downgrades
- THEN the screen SHALL refer to resources and SHALL report an empty downgrade list without claiming that every request was validated.

### Requirement: Invalidate a copy preview when its source changes

The platform SHALL invalidate a copy preview when its source changes.

#### Scenario: A different source environment is selected

- GIVEN a global-policy copy preview
- WHEN the source changes
- THEN the preview SHALL be cleared and applying SHALL require a new preview
- AND the source control SHALL be disabled while previewing or applying

#### Scenario: Policy data cannot be read

- GIVEN a loading or failed global-policy or downgrade read
- WHEN its page renders
- THEN it SHALL NOT claim there are zero policies or that no route is downgraded

#### Scenario: A copy is only asked about

- WHEN a copy between environments is sent with `dryRun: true`
- THEN the response SHALL say what the copy would write and nothing SHALL be written

### Requirement: Policy is a closed vocabulary, not a language

The platform SHALL restrict policies to the native vocabulary.

#### Scenario: A policy document is written

- GIVEN any policy write, on any level
- WHEN it is validated
- THEN every key SHALL be one of the twenty-four declared unit keys, or an
  `operations["<id>"].<unit>` key
- AND an unknown unit key or an unknown field within a unit SHALL be **rejected**, so nothing
  passes through unread
- AND there SHALL be no expressions, no XML, no request-sending unit, and no URL an owner writes
  that is ever fetched

#### Scenario: A reference is named

- GIVEN a unit naming an `issuerRef`, `credentialRef`, `tokenProviderRef` or `schemeRef`
- WHEN it is validated
- THEN a reference that resolves to something carrying a URL — `issuerRef`, `tokenProviderRef` —
  SHALL resolve through the administrator-registered integrations file, and a dangling one SHALL be
  a boot failure naming both the reference and where it is used
- AND a reference that is only a secret — `credentialRef`, `schemeRef` — SHALL resolve through that
  file **or** through the owning application's own credentials, per `app-credentials`
- AND no unit SHALL let an owner name a URL the gateway will call

#### Scenario: A unit is edited

- GIVEN any unit
- WHEN it is changed
- THEN the whole unit SHALL move as one piece
- AND half a unit SHALL never be merged, because half a `rateLimit` is not a `rateLimit` anyone
  wrote

### Requirement: Resolve policy rules by level, then by order

The platform SHALL resolve an API's policy from the rules of every level that apply to it: first what
the platform sets on the APIs it generates, then the environment's global rules, then the API's own.
A higher level SHALL win over a lower one. Within the global level a later rule SHALL win over an
earlier one. An operation's own settings are the API's rules and meet the global ones the same way.

#### Scenario: The effective document is computed

- GIVEN an environment's global rules, one API's own policies and an administrator's exceptions
- WHEN the effective document is computed
- THEN it SHALL be computed by **one function**, so a save, a promotion's plan, a preview, a screen and
  the configuration build cannot disagree about what an API's policy is
- AND the answer SHALL be the same for the same rules, and resolving it again SHALL change nothing
- AND the gateway SHALL be given the answer and never the levels

#### Scenario: Two rules touch different things

- GIVEN a global rule setting the header `X-User` and an API's own policy setting `X-Users`
- WHEN the policy is resolved
- THEN both SHALL apply, because rules meet only where they touch the same thing

#### Scenario: Two rules touch the same thing

- GIVEN a global rule setting the header `X-User` and an API's own policy setting `x-user`
- WHEN the policy is resolved
- THEN the global rule SHALL decide that header and the rest of the API's own header policy SHALL apply
- AND rules SHALL be compared by effect and not by spelling: header names in any case are one name,
  a value left out equals its default, and query names and JSON pointers are case-sensitive
- AND rules of different types SHALL meet too, where one header, credential or value is what both touch
- AND a template that reads what a global rule removes SHALL NOT pass it on under another name

#### Scenario: Two requirements stand together

- GIVEN rules that each require something: IP ranges, preconditions, scopes, validation, a token check
- WHEN they are resolved
- THEN all of them SHALL hold, and no lower rule SHALL weaken a higher one
- AND `auth.jwt` and `auth.introspection` on one bearer token SHALL both be checked

#### Scenario: Two limits stand together

- GIVEN a global rate limit or quota and an API's own with another period or scope
- WHEN they are resolved
- THEN both SHALL apply, each with its own counter (data-plane-gateway, "Apply several limits at once")
- AND of two with one period and scope, and of two timeouts, the stricter SHALL apply where the rule
  allows a stricter one

#### Scenario: CORS meets a header rule

- GIVEN a global CORS rule and another global rule that writes one CORS response header
- WHEN they are resolved
- THEN CORS SHALL stay and the later rule SHALL decide that header
- AND an API's own CORS that meets such a global header rule SHALL be overruled, because a preflight is
  answered before any header rule runs

#### Scenario: A global rule cannot run on one API

- GIVEN a global rule whose type does not fit an API's kind, or that needs something the API lacks
- WHEN the policy is resolved
- THEN the rule SHALL be left out on that API and named with the reason wherever the API's policy or
  the rule is shown
- AND a stored rule whose value can no longer be read SHALL be left out the same way, so one bad row
  cannot stop an environment's configuration

### Requirement: Let the administrator say what an owner may do about a global rule

Each global rule SHALL carry one of three settings: **fixed** (an owner cannot change what it
decides), **stricter** (an owner may only tighten it) or **replace** (an owner may use a value of their
own). Requirements and limits SHALL start as *stricter* and everything else as *fixed*.

#### Scenario: An owner's save meets a global rule

- GIVEN a caller who may edit the API
- WHEN a save would add or change a setting that a global rule decides — by any path: a unit write, a
  whole document, a publish or a copy between stages
- THEN it SHALL be refused, naming the setting, the rule, the environment and what the reader can do
- AND it SHALL never be stored and silently not run
- AND an administrator SHALL be held to the same rule with `409` rather than `403`, because a value
  stored under a rule that outranks it does nothing for them either; they have the exception

#### Scenario: An owner tightens a rule that allows it

- GIVEN a global timeout of 30 seconds that owners may make stricter
- WHEN an owner sets 10 seconds
- THEN 10 seconds SHALL apply on that API
- AND 60 seconds SHALL be refused, saying that only a stricter value is allowed

#### Scenario: An owner replaces a rule that allows it

- GIVEN a global rule that owners may replace
- WHEN an owner sets their own value
- THEN their value SHALL apply on that API, and the global one SHALL apply again when they remove it

#### Scenario: A save changes something else

- GIVEN an API with a setting that was overruled before — a rule was added after it, or a promotion
  carried it
- WHEN its owner saves a change to another part
- THEN the save SHALL be accepted, because only what a write moves is judged

#### Scenario: A save repeats a global rule

- GIVEN a save whose document contains a value with the effect a global rule already has here
- WHEN it is applied
- THEN that value SHALL NOT be stored as the API's own, so a later change of the rule reaches this API

#### Scenario: An owner tries to switch a global rule off

- GIVEN a `disabled` list naming a unit that only a global rule sets, or a policy that would make a
  global rule unable to run on the API
- WHEN it is saved
- THEN it SHALL be refused, because `disabled` switches off the API's own policies only

#### Scenario: The editor shows an API's policy

- GIVEN the Policies tab of a workspace
- WHEN it renders
- THEN the environment's global rules SHALL be listed apart from the API's own policies, each with its
  value here, whether it applies, and what an owner may do about it
- AND the editable document SHALL hold the API's own policies only
- AND an own policy that a global rule decides, wholly or in part, SHALL say so on its card, naming
  the rule and the part
- AND no unit SHALL be closed to an owner for any other reason than a global rule

### Requirement: Make an exception from a global rule for one API

An administrator SHALL be able to switch a global rule off, or give it another value, for one API in
one environment, with a reason.

#### Scenario: An exception is made

- GIVEN an administrator on an API's Policies tab
- WHEN they make an exception from a rule
- THEN a reason SHALL be required, and what the exception changes SHALL be shown before it is made
- AND the exception SHALL be stored apart from the API's own policy, so its owner can read it with its
  reason and author and cannot change it
- AND it SHALL NOT be promoted, copied or given to a new version of the API

#### Scenario: An exception ends

- GIVEN an exception
- WHEN an administrator ends it, or its rule is deleted
- THEN the global rule SHALL apply to the API as to every other, and the effect of ending it SHALL be
  shown first

### Requirement: Limit an operation's own settings to six units

An operation SHALL carry only the settings that make sense for one operation.

#### Scenario: A per-operation override is written

- GIVEN a per-operation key
- WHEN it is validated
- THEN its unit SHALL be one of `validate`, `rewrite`, `rateLimit`, `quota`, `timeoutMs`, `cache`
- AND the named operation SHALL exist in the resource's current operation index

### Requirement: Turning a policy off is not deleting it

The platform SHALL preserve the configuration of disabled policies.

#### Scenario: A unit is switched off

- GIVEN a configured unit
- WHEN it is disabled
- THEN its key SHALL be added to the document's reserved `disabled` list, and its configuration
  SHALL be kept
- AND re-enabling it SHALL restore the same values
- AND the unit's own card SHALL say it is switched off, and the form SHALL NOT count such units again below
  (ui-review D22)
- AND the reason SHALL be that an operator suppressing a rate limit during an incident wants the
  numbers back afterwards, and deleting the unit is how they get lost

#### Scenario: A disabled unit reaches the gateway

- GIVEN a document with disabled units
- WHEN the configuration document is built
- THEN the reserved key and every unit it names SHALL be subtracted first
- AND no gateway SHALL have to know the concept exists

#### Scenario: A disabled unit is counted or rendered

- GIVEN a screen showing the number of active units, or a cross-check over a document
- WHEN it computes
- THEN it SHALL read the same subtracted document the gateway sees, so "off" cannot mean one thing
  on a screen and another at the gateway

### Requirement: The gateway's base path is the gateway's, and comes off before the backend is called

The gateway SHALL strip the published base path before forwarding.

The route base path is the address this platform publishes an API at. The backend has its own base,
which is what `binding` holds. Concatenating both would send a backend a path built from the
gateway's naming convention — a domain, a sub-domain, an API name and a version segment — that it
has never served.

#### Scenario: An API carries no `rewrite` unit

- GIVEN a route with base path `/business-support/events/orders/v1` bound to `https://example/v2`
- WHEN `GET /business-support/events/orders/v1/pets` arrives and the policy has no `rewrite` unit
- THEN the backend SHALL be called at `https://example/v2/pets`
- AND the reason SHALL be that an API published without touching policy at all is the common case,
  and it SHALL work

#### Scenario: The base path is deliberately kept

- GIVEN the same route with `rewrite.stripBasePath` set to `false`
- WHEN the same request arrives
- THEN the backend SHALL be called at `https://example/v2/business-support/events/orders/v1/pets`
- AND this SHALL be the only way to get that, because it is useful only when the backend is mounted
  at the very path the gateway publishes

#### Scenario: A path template is rendered

- GIVEN `rewrite.path` set to a template over the matched operation's parameters
- WHEN the request matches that operation
- THEN the rendered path SHALL replace the relative path, and SHALL be appended to the base path
  only when `stripBasePath` is `false`

### Requirement: Produce to Kafka through the Confluent REST Proxy

The gateway SHALL use the Confluent REST Proxy contract.

#### Scenario: Handling a produce operation

- WHEN the shared proxy receives a batch
- THEN the gateway SHALL use the Confluent REST Proxy contract

`kafkaProduce` exists for the platform's shared Kafka proxy API, whose backend is a Confluent REST
Proxy. Per-topic APIs call that one route at `POST <base path>/topics/<topic>` with a JSON body,
and the gateway — not every caller — speaks the proxy's v3 produce contract: `POST
/v3/clusters/<clusterId>/topics/<topic>/records` with the record envelope
`{"value":{"type":"JSON","data":…}}`. Its value is `{ clusterId }`, and the stage's OAuth issuer
for topics whose writers authenticate with OAuth (`oauth: { issuerRef, audience?, principalClaim? }`):
the path, the method and the envelope are the proxy's contract rather than choices, the topic comes
from the called path, and no URL is written into the unit. It applies to `rest` APIs only, and it is
not overridable per operation. On the shared Kafka proxy's route the
configuration build adds the topics' writers (`writers`, kafka-rest-proxy, "The shared proxy
produces only for a topic's writers"), which nobody writes.

#### Scenario: The unit is validated

- GIVEN a `kafkaProduce` value
- WHEN it is validated
- THEN `clusterId` SHALL be required, 1–255 characters of letters, digits, `.`, `_` and `-`
- AND `oauth`, when present, SHALL name an issuer reference (an administrator's, as `auth.jwt`'s),
  with an optional list of audiences and an optional principal claim name
- AND any other field SHALL be refused, as in every unit — `writers` included, which only the
  configuration build writes
- AND on an API whose kind is not `rest` the document SHALL be refused, naming the unit and the kind

#### Scenario: It is attached beside `rewrite` or `transform`

- GIVEN a document carrying `kafkaProduce` and `rewrite`, `kafkaProduce` and an operation's own
  `operations["<id>"].rewrite`, or `kafkaProduce` and `transform`
- WHEN it is validated
- THEN it SHALL be refused, with a sentence saying that `kafkaProduce` owns the upstream path and body
- AND the reason SHALL be that two units writing the same upstream request cannot both apply, and
  refusing the pair is honest where silently ignoring one of them is not

#### Scenario: A record is produced

- GIVEN a route with `kafkaProduce.clusterId` `c1`, bound to `https://proxy.example/kafka`, whose
  matched operation is `POST /topics/{topic}`
- WHEN `POST <base path>/topics/orders` arrives with an `application/json` (or `+json`) body
- THEN request validation SHALL first run against the caller's body, as on any route
- AND the backend SHALL be called with `POST https://proxy.example/kafka/v3/clusters/c1/topics/orders/records`,
  `content-type: application/json`, and exactly `{"value":{"type":"JSON","data":<the body>}}`
- AND the topic SHALL be URL-encoded into the path, and the operation's own path and the base path
  SHALL play no part in the upstream path
- AND authentication, header rules, backend authentication, the client certificate, the timeout,
  retries, the circuit breaker and telemetry SHALL apply as on any route
- AND the proxy's response SHALL be returned unchanged — status, body and content type — subject to
  the usual response steps

#### Scenario: The body is not JSON

- GIVEN a `kafkaProduce` route
- WHEN the request's content type is neither `application/json` nor a `+json` type
- THEN it SHALL be refused with `415`, and nothing SHALL reach the backend
- AND the refusal SHALL say what the route accepts: "this route produces a JSON record, so it accepts
  application/json (got "<media type>")", with `nothing` where the request named no content type
- AND a request with an empty body SHALL be refused `400` with "the request body is not acceptable
  JSON: unexpected end of input"

#### Scenario: The body does not parse

- GIVEN a `kafkaProduce` route and a JSON content type
- WHEN the body is empty or does not parse as JSON within the route's limits
- THEN it SHALL be refused with `400`, and nothing SHALL reach the backend
- AND the body SHALL be read buffered, under the same size cap and buffer budget as any body the
  gateway reads whole

#### Scenario: The contract has no topic

- GIVEN a `kafkaProduce` route, and an operation of its contract that is not a `POST` with a `{topic}`
  path parameter, the record having nowhere to go
- WHEN the policy is written, or a definition is uploaded or published against a route carrying the
  unit
- THEN the write SHALL be refused, naming the operation and what it is, so the control plane never
  stores a route the gateway cannot write a record for
- AND a gateway handed such a document anyway SHALL NOT call the proxy for that operation: it SHALL
  answer `503` for it, because the fault is the route's and not the caller's
  (gateway-qualification, "A Kafka produce operation without a topic")

### Requirement: Edit policy as units, not as a document

The platform SHALL edit policy as units, not as a document.

#### Scenario: Global rules are inspected

- GIVEN an environment with global rules
- WHEN the Global policy page renders
- THEN they SHALL be listed in order, numbered, each with its value in the one-line summary the API
  workspace uses, whether it is on, what an owner may do, and who changed it last
- AND a rule SHALL say which of its parts a later rule decides, how many resources have a setting it
  overrules, and which are excused from it or cannot run it
- AND the page SHALL say what a global rule reaches and that the later of two rules decides
- AND a reader who may not change the rules SHALL see the controls disabled, with one sentence at the
  top of the page saying so, rather than hidden

#### Scenario: A global rule is written

- GIVEN an administrator adding or editing a rule
- WHEN its form opens
- THEN it SHALL be the API workspace's own form for that one unit, with what an owner may do beside it
- AND its credential and issuer pickers SHALL offer only the names an administrator registered,
  because no one application's credential can be a whole environment's
- AND the draft SHALL be checked before it can be sent — that it has the shape of the unit's default —
  and everything past that stays the control plane's to refuse
- AND an unsaved draft SHALL be guarded against navigating away, as the per-API editor is

#### Scenario: The global policy screen chooses its environment

- GIVEN the environment-scoped Global policy route
- WHEN it renders
- THEN it SHALL show the shell's selected environment and SHALL NOT draw an environment picker of
  its own

#### Scenario: The policy panel renders

- GIVEN a resource in an environment
- WHEN the policy panel opens
- THEN each part of the effective policy SHALL be traceable to **where it came from** — the API, a
  global rule or the platform
- AND each unit SHALL be edited through a structured form rather than a free-text document

#### Scenario: A unit is added

- GIVEN the add-unit picker
- WHEN it opens
- THEN the available units SHALL be grouped in gateway pipeline order — inbound, upstream,
  outbound — and each SHALL carry a description and a category icon
- AND each available row SHALL be a keyboard-accessible button that adds the unit to the local draft and opens its editor
- AND unavailable choices SHALL retain a visible explanation
- AND a unit already present SHALL remain in the attached list rather than be offered twice

#### Scenario: Header rules are edited

- GIVEN `headers.request` or `headers.response`
- WHEN its form opens
- THEN it SHALL offer a list of rules, each naming its action in the reader's words — remove,
  overwrite, append, set if missing — rather than exposing the document's four maps
- AND every one of the four actions SHALL be reachable from the form, so no part of the unit is
  editable only through the raw document
- AND a rule whose action takes no value SHALL NOT present an empty value control
- AND the order the gateway applies them in SHALL be stated once for the unit rather than implied
  by the order the rows were added
- AND the collapsed row's summary SHALL count every action present, not only two of them

#### Scenario: A duration is edited

- GIVEN a unit carrying a period, a window, a timeout or a lifetime — rate limit, quota, cache,
  introspection, CORS preflight, backend timeout, circuit breaker, concurrency retry, streaming
- WHEN its form renders
- THEN the duration SHALL be typed as an amount and a unit (seconds, minutes, hours, days; or
  milliseconds, seconds and minutes for a timeout), and stored as a whole number of the unit the
  vocabulary uses
- AND a stored value SHALL open in the largest unit it is a whole number of, so a month-long quota
  reads "30 days" rather than 2592000 in a box labelled seconds
- AND the collapsed row's summary SHALL use the same short units ("30d", "2h", "90s")

#### Scenario: A unit's note explains its arithmetic

- GIVEN a unit counted per gateway (rate limit, concurrency, circuit breaker) or across all of them
  (quota)
- WHEN its note renders
- THEN it SHALL say which, and the total with the number of gateways running, in the reader's
  words — "per gateway", "in total", "across all gateways" — without naming the configuration poll,
  the fleet or an instance
- AND a reference that names nothing registered SHALL say that every request through the route is
  refused until it does, and what to do — choose another, add a credential, or ask an administrator
  — without naming the file an administrator registers it in

#### Scenario: A unit is detached

- GIVEN one of an API's own policies
- WHEN it is removed
- THEN the global rules that apply there SHALL stay in force
- AND removing SHALL not go through a typed confirmation, because the same click attaches it again

#### Scenario: Policy is copied from another environment

- GIVEN a resource live in two environments
- WHEN `copy-from` is used
- THEN the difference SHALL be shown before it is applied, unit by unit
- AND global rules and exceptions SHALL NOT be copied with it
- AND a copied unit that a global rule of the **target** environment decides SHALL be refused by the
  same rule as any save, because the two environments' rules differ

### Requirement: Validate a policy document against the resource's kind

The platform SHALL validate a policy document against the resource's kind.

#### Scenario: A unit does not apply to the kind

- GIVEN an MCP or A2A resource
- WHEN a unit that only makes sense for a path-and-method API is attached
- THEN the write SHALL be refused, naming the unit and the kind

#### Scenario: A bound is exceeded

- GIVEN `timeoutMs` above `MAX_TIMEOUT_MS`, a pattern longer than `MAX_PATTERN_LENGTH`, or a
  pattern value above `PATTERN_VALUE_MAX_BYTES`
- WHEN it is validated
- THEN it SHALL be refused, naming the bound
- AND a per-route `validate` value above the environment's ceilings SHALL be clamped to them

#### Scenario: An address range is written

- GIVEN a policy unit that takes an address range
- WHEN the range is not `<ipv4>/<bits>` with plain decimal octets and a prefix length from 0 to 32
- THEN it SHALL be refused, so `10.0.0.1/` is not saved as a range that holds every address

### Requirement: Check the declared NGINX limits of each destination

The control plane SHALL check the active policy, with global rules and platform units resolved, against
each selected gateway's HTTP front as declared in `TARGETS_FILE` before accepting a publication,
configuration or promotion. It SHALL repeat the check on actual placements before activation.

#### Scenario: An active policy exceeds the HTTP front

- GIVEN a route with an explicit or default request body cap, route timeout or operation timeout
- WHEN the requested `validate.always.maxBodyBytes` before gateway clamping exceeds
  `client_max_body_size`, or `timeoutMs` exceeds `proxy_read_timeout` in milliseconds
- THEN the write SHALL be refused with the environment, gateway, policy field, value, directive and limit
- AND disabled units SHALL use the normal fallback and unselected gateways SHALL have no effect
- AND equal values SHALL be allowed and a direct gateway SHALL impose no NGINX limits

#### Scenario: A long stream is published

- GIVEN SSE or WebSocket passthrough
- WHEN an explicit `streamIdleTimeoutSec` exceeds `proxy_read_timeout`
- THEN the same refusal SHALL apply
- AND the editor SHALL suggest 240 seconds of idle time for a new streaming unit
- AND a missing idle setting SHALL leave the front's own idle limit in effect
- AND the stream lifetime and byte budget SHALL NOT be compared to idle time or request size
- AND client upload and proxy send timeouts SHALL be displayed separately since neither is a backend response deadline

#### Scenario: An existing placement changes policy

- GIVEN a placed API
- WHEN a unit edit, removal, copy or global change would leave an incompatible effective policy
- THEN the write SHALL be refused before changing the served policy

### Requirement: Never serve a route whose policy does not validate

The platform SHALL never serve a route whose policy does not validate.

#### Scenario: An effective document is invalid at build time

- GIVEN a route whose resolved document fails validation
- WHEN the configuration document is built
- THEN the route SHALL be omitted and an entry added to `errors[]` naming the resource and the
  reason
- AND the error SHALL be visible on the estate's screens rather than only in a log

### Requirement: Report the exceptions somebody has to decide about

The platform SHALL report the exceptions somebody has to decide about.

#### Scenario: Validation is downgraded

- GIVEN a `validate` unit whose `request` mode is set and is not blocking
- WHEN the downgrades report is read
- THEN that resource and environment SHALL be listed with the mode, who set it, when, and any
  recorded reason
- AND the reason SHALL be stated plainly: a non-blocking mode observes and never rejects, so an
  invalid request reaches the backend
- AND the same fact SHALL appear as an attention row for the owning application
- AND on the Global policy screen each mode SHALL be a status chip in words — Blocking, Warning only,
  Off — with who changed it and when, and the report SHALL be the selected environment's alone
- AND the fleet's validation counters SHALL be read on Telemetry (`dashboard-health`), not here
- AND an operation nothing can validate SHALL be listed apart with its own reason: the definition declares
  no schema for it, or it uses one outside the supported subset

#### Scenario: The governance report is read

- GIVEN an administrator
- WHEN they open the governance exceptions report
- THEN every unexpired, unrevoked TLS exception SHALL be listed with its resource, environment,
  backend, mode, reason, who created it and when it expires, ordered by expiry
- AND every exception from a global rule SHALL be listed with its rule, resource, environment, reason,
  who made it and when
- AND the report SHALL be administrator-only

### Requirement: Make any policy a global rule, and show what it changes first

An administrator SHALL be able to make a policy of any type a global rule of an environment, more than
one of a type, and to edit, move, switch off and remove any of them. Every new environment SHALL start
with a fixed rule that requires a subscription key, which is a rule like any other.

#### Scenario: A change is reviewed

- GIVEN an administrator adding, editing, moving, switching or removing a rule or an exception
- WHEN they ask for it
- THEN the control plane SHALL first answer what it would do, changing nothing, and the screen SHALL
  show it beside the button that makes the change: how many resources would run another policy, whose
  callers could call without a credential or would need another one, where the rule cannot run, which
  owner settings it overrules, and which rules a later one decides
- AND a move that changes nothing any resource runs SHALL be made without asking

#### Scenario: A change affects callers

- GIVEN a change that opens a resource, changes what its callers must present, or leaves a rule out
- WHEN it is sent without `confirm`
- THEN it SHALL be refused with `409`, `confirmable: true` and the same report
- AND it SHALL be made with `confirm`: the decision is the administrator's, and it is made knowingly
- AND removing the subscription-key rule SHALL name every resource that becomes open

#### Scenario: A change would take a resource out of service

- GIVEN a change that would leave a resource with a policy the gateway refuses
- WHEN it is sent, with or without `confirm`
- THEN it SHALL be refused, naming each resource and why

#### Scenario: A platform credential is sent to every backend

- GIVEN a global `backendAuth` rule
- WHEN it is reviewed
- THEN it SHALL be allowed, with a note that every backend receives the credential and that owners
  choose their backend's address, because security and compliance are the administrator's to weigh

#### Scenario: A rule names a credential

- GIVEN a global rule
- WHEN it names one application's own credential
- THEN it SHALL be refused, because a global rule reaches every application's APIs
- AND an exception MAY name a credential of the application that owns its API

#### Scenario: An overruled setting comes back

- GIVEN an API's own setting that a global rule overrules
- WHEN the rule is removed or switched off
- THEN the API's own setting SHALL apply again, because it was stored all along

#### Scenario: Rules are copied from another environment

- GIVEN global rules in two environments
- WHEN an administrator copies one environment's into the other
- THEN the changes SHALL be shown before they are applied
- AND rules only the target has, and every exception, SHALL be left alone

### Requirement: Convert existing global units

The upgrade SHALL turn each global unit into a global rule without changing what any API runs.

#### Scenario: An estate is upgraded

- GIVEN environments with global units and APIs with their own copies of them
- WHEN the database is migrated
- THEN a copy equal in effect SHALL be dropped, so the API follows the rule from then on
- AND a value that differs SHALL become an exception with a reason saying so
- AND an environment without a subscription-key rule SHALL get one, with an exception for each API that
  was open there
- AND every conversion SHALL be logged by API, environment and unit

### Requirement: Do not lose an unsaved policy edit

The platform SHALL do not lose an unsaved policy edit.

#### Scenario: The reader navigates away mid-edit

- GIVEN unsaved policy changes
- WHEN the reader navigates away
- THEN they SHALL be warned first
- AND the warning SHALL NOT use `confirm()`

#### Scenario: The panel is open in the background

- GIVEN the policy panel open
- WHEN time passes
- THEN it SHALL NOT silently refresh underneath the editor, which would discard what is being typed

### Requirement: Refuse a header name that belongs to the hop

The validator SHALL reject reserved transport headers.

#### Scenario: Checking transport headers

- WHEN a policy names a header
- THEN the validator SHALL reject reserved transport headers

A policy that names a header SHALL NOT name one of the hop's own framing or encoding headers, and the
control plane SHALL refuse the document when it does. The names are `Connection`, `Keep-Alive`, `TE`,
`Trailer`, `Transfer-Encoding`, `Upgrade`, `Content-Length`, `Content-Encoding`, `Host`,
`Proxy-Authenticate`, `Proxy-Authorization` and `Proxy-Connection`. Those describe the connection and
the body the gateway itself sends, and a rule that wrote one would let the backend read a different
message from the one this gateway validated. The same names are refused by the gateway, which is
the production one, so a publish cannot succeed and then be uncovered at activation.

The units that name a header are `headers.request` and `headers.response` (every action and `remove`),
`preconditions` (`deny.headers`), `auth.jwt` (`headerName`), `auth.subscriptionKey` (`name` when `in`
is `header`), `backendAuth` (`name` of an `api-key` in a header, and `dateHeader` of
`hmac-sa-key-lite`).

#### Scenario: A rule sets a framing header

- GIVEN a `headers.request` unit that sets `Transfer-Encoding` or removes `Connection`
- WHEN the document is validated
- THEN the refusal SHALL name the header and say it is a framing or encoding header
- AND the publish SHALL NOT succeed

#### Scenario: A rule names an end-to-end header

- GIVEN a rule naming `Content-Type`, `X-Request-Id` or any other end-to-end header
- WHEN the document is validated
- THEN it SHALL be accepted, because the backend reads those headers and the gateway forwards them

### Requirement: Refuse a passthrough combination the gateway cannot serve

The validator SHALL reject incompatible policy combinations.

#### Scenario: Checking stream compatibility

- WHEN a route enables passthrough
- THEN the validator SHALL reject incompatible policy combinations

A `passthrough` unit SHALL be refused, at write time and at activation, in the combinations that would
either never run or would run in a way no caller can rely on:

- `passthrough.websocket` on a `soap`, `mcp` or `a2a` API. An upgrade is a REST operation: the SOAP
  route never has a `GET` operation to upgrade, and on `mcp` and `a2a` nothing checks the messages after
  the upgrade against the declared operations.
- `passthrough.sse` or `passthrough.websocket` with a route-level `cache`, or with a per-operation
  `operations["<id>"].cache`. A cache hit replays a stored body in place of the live stream, and a
  cached non-stream answer on the same route would mask the stream for the whole TTL.
- `passthrough.sse` with response validation, and `passthrough.websocket` with request validation, set to
  `blocking` or `warning` by the route's `validate` or by one operation's `operations["<id>"].validate`. An
  event stream is never read whole and an upgraded connection has no complete message, so the check would
  be promised and never run. Request validation beside `passthrough.sse` runs, because the request is read
  before the stream starts.

The combinations that run are these, and SHALL NOT be refused:

- `passthrough.sse` on a `soap` API, whose response is then streamed unvalidated, as on a REST API. The
  request is still enveloped, matched to its operation and validated first.
- `passthrough.sse` on `mcp` and `a2a` APIs, which serve the server-to-client stream and streamed methods.

#### Scenario: A websocket passthrough on a SOAP, MCP or A2A API

- GIVEN a document with `passthrough.websocket` and an API of kind `soap`, `mcp` or `a2a`
- WHEN it is validated
- THEN the refusal SHALL say that only a REST API can be upgraded
- AND the same route SHALL be refused by the gateway as an unsupported stream policy combination

#### Scenario: A stream beside a cache

- GIVEN `passthrough.sse` or `passthrough.websocket` with a `cache` unit, route-level or on an operation
- WHEN it is validated
- THEN it SHALL be refused with "cache cannot be attached"

#### Scenario: A stream beside validation that would never read it

- GIVEN `passthrough.sse` with `response` validation, or `passthrough.websocket` with `request` validation,
  in `validate` or in `operations["<id>"].validate`, set to `blocking` or `warning`
- WHEN it is validated
- THEN it SHALL be refused, naming the unit that asks for the check
- AND a stored document that already has the combination SHALL be left out of the configuration and
  reported with the same reason, as any other invalid effective document is
- AND `passthrough.sse` beside `request` validation SHALL be accepted

### Requirement: Refuse two authentication units that no request can both satisfy

The validator SHALL reject mutually exclusive credentials.

#### Scenario: Checking credential compatibility

- WHEN more than one authentication unit applies
- THEN the validator SHALL reject mutually exclusive credentials

Every attached authentication unit SHALL pass for a request to be served, and a request carries one
`Authorization` value. `auth.basic` reads it as `Basic`; `auth.introspection` always reads it as a
bearer token, and `auth.jwt` does unless its `headerName` names another header. The effective
document SHALL therefore be refused when `auth.basic` is active beside `auth.introspection`, or beside
an `auth.jwt` whose `headerName` is absent or `Authorization` in any case — a route that would refuse
every caller while looking configured. `auth.jwt` and `auth.introspection` beside each other check one
bearer token twice and SHALL be accepted.

#### Scenario: Basic and a bearer unit share Authorization

- GIVEN `auth.basic` and either `auth.introspection` or an `auth.jwt` with no `headerName`
- WHEN the document is validated, on any write path or with the environment's global rules applied
- THEN it SHALL be refused, naming both units and the `Authorization` header

#### Scenario: The token has its own header

- GIVEN `auth.basic` beside `auth.jwt` whose `headerName` is `X-Token`
- WHEN the document is validated
- THEN it SHALL be accepted, and a caller sending both credentials SHALL pass both

#### Scenario: One of the pair is switched off

- GIVEN the pair, with one of them listed in `disabled`
- WHEN the document is validated
- THEN it SHALL be accepted, because only the active document runs

### Requirement: Say when a cache can never answer

The editor SHALL flag cache policies that cannot serve a hit.

The gateway bypasses its cache for an exchange carrying `Authorization` or a verified client
certificate, and for a subscription key it forwards (`data-plane-gateway`, "An exchange requires
private handling…"). A `cache` unit beside `auth.basic`, `auth.introspection`, `auth.jwt` on the
`Authorization` header, `auth.mtls`, or an `auth.subscriptionKey` with `forwardCredentials` therefore
never serves a hit.

#### Scenario: A cache beside a unit that makes every exchange private

- GIVEN a document with `cache` and one of those units
- WHEN it is linted
- THEN a warning SHALL say the cache will never answer and name the unit that makes it so
- AND the document SHALL still be accepted, as every lint finding is

### Requirement: Accept a transform that changes nothing

The validator SHALL accept the identity transform.

#### Scenario: Validating an empty transform

- WHEN no edits are configured
- THEN the validator SHALL accept the identity transform

A `transform` unit whose `request` and `response` are each absent or `none`, and which carries no
`reshape`, SHALL be accepted on every kind of API, and changes nothing: `{}` and `{"response":"none"}`
are as valid as the explicit form. The gateway reads only the response side, and only `soap-to-json`
and `reshape` do anything, so a no-op value never reaches it as a transform. `soap-to-json` on the response SHALL be accepted only on a `soap` API, and
any request-side value other than `none` SHALL be refused.

#### Scenario: A transform with no effect is published

- GIVEN a `transform` of `{}` on a `rest` API, or `{"request":"none","response":"none"}` on an `mcp` API
- WHEN the document is validated
- THEN it SHALL be accepted
- AND the gateway SHALL serve the route with no transform

### Requirement: Carry a migrated policy without code

The platform SHALL use native policy units.

#### Scenario: Representing migrated policy

- WHEN an upstream policy requires request or response edits
- THEN the platform SHALL use native policy units

The predecessor estate wrote policy as code over the request and response. What that code did in the
estate brought across is a short list, and each item SHALL have a declarative form in the closed
vocabulary rather than an expression language: a value read from a caller's header, a subscription
key sent as `Authorization: Bearer <key>`, an operation that calls its own backend path and query,
and a JSON answer cut down and stamped (the next requirement). A path parameter checked against a
pattern is not one of them: the OpenAPI `pattern` on the parameter is already enforced by request
validation, and answers 400 where the predecessor's code threw and answered 500.

#### Scenario: A policy value reads a caller's header

- GIVEN a policy string that renders templates — a `rewrite` query value, a `headers.request` or
  `headers.response` rule — containing `${header.<name>}`
- WHEN a request arrives
- THEN it SHALL render as the caller's header as it arrived, a repeated header's values joined with
  `", "`, and an absent header as the empty string
- AND `<name>` SHALL be an HTTP token, matched case-insensitively, or the document SHALL be refused
- AND a name in `FRAMING_HEADERS` (`content-length`, `content-encoding`, `connection`, `host` and
  the rest) SHALL be refused, because no policy may name a framing header and reading one is no
  different from writing it
- AND a name that is the credential an authentication unit consumes and strips (the subscription
  key's header, `Authorization` under `auth.basic`, `auth.jwt` or introspection) SHALL be refused
  with a sentence pointing at `forwardCredentials`, because copying a stripped credential to the
  backend under another name undoes the strip; with `forwardCredentials` it SHALL be accepted
- AND a gateway SHALL refuse the route the same way at activation, and copy the caller's headers
  only on a route whose policy names one

#### Scenario: A policy value reads the query the gateway forwards

- GIVEN a policy string that renders `${query.<name>}`, such as a `rewrite` query value
- WHEN a request arrives whose subscription key rides in the query, and `forwardCredentials` is off
- THEN the template SHALL read the query as the gateway forwards it, with the stripped key removed, so
  the key SHALL NOT be copied into the backend's query or any other rendered value (review 2026-12-11 §G2)

#### Scenario: A policy value reads the subscription key's query parameter

- GIVEN `auth.subscriptionKey` with `in: "query"` and `name: "<key>"`, and a policy string containing
  `${query.<key>}`
- WHEN the document is saved
- THEN it SHALL be refused, naming the unit, because the gateway takes that parameter out of the
  request before a template reads the query, so the reference would copy the key the strip removed
- AND with `forwardCredentials` on the key unit it SHALL be accepted, as it is for a header
- AND any other `${query.<name>}` SHALL be accepted, and the name SHALL be matched exactly, because
  query names are case-sensitive

#### Scenario: The subscription key is a Bearer token

- GIVEN `auth.subscriptionKey` with `in: "header"`, `name: "Authorization"` and `scheme: "Bearer"`
- WHEN a request carries `Authorization: Bearer <key>`, the scheme in any case
- THEN the key SHALL be what follows the scheme, and SHALL be checked as any subscription key is
- AND a header without the scheme, under another scheme, or with nothing after it SHALL be no key
  at all, and the 401 SHALL say the key goes in the header as `"Bearer <key>"`
- AND `scheme` SHALL be refused on a query-parameter key and SHALL accept no value but `Bearer`
- AND a document SHALL be refused when the subscription key and `auth.basic`, `auth.jwt` on
  `Authorization`, or introspection would all read `Authorization`
- AND `cache` beside it SHALL be warned about, because every accepted request carries the header
- AND the playground, the subscription's example and the marketplace listing SHALL show the header
  as `Bearer <key>`

#### Scenario: An operation calls its own backend path

- GIVEN a route `rewrite` and an `operations["token"].rewrite` with its own `path`,
  `copyUnmatchedParams: false` and `query.set` built from `${header.<name>}`
- WHEN a request matches `token`
- THEN the operation's `rewrite` SHALL replace the route's whole, not merge into it, so a field the
  operation omits takes the unit's default rather than the route's value
- AND an operation without its own SHALL keep the route's
- AND a per-operation `rewrite` beside `kafkaProduce` SHALL be refused, as the route's is

### Requirement: Reshape a JSON response

The gateway SHALL resolve edits using JSON Pointer.

#### Scenario: Editing a JSON response

- WHEN reshape is configured
- THEN the gateway SHALL resolve edits using JSON Pointer

`transform.reshape` edits a JSON answer by JSON Pointer (RFC 6901), in place of the predecessor's
code that picked one element out of an envelope, stamped constants into it, shortened a field and
renamed another. It is `{ onStatus?, select?, remove?, rename?, set?, truncate? }`, and its edits
SHALL run in that fixed order — `select`, `remove`, `rename`, `set`, `truncate` — every pointer after
`select` relative to what `select` chose. On a `soap` API it SHALL run after `soap-to-json`, so a
converted body can be reshaped.

#### Scenario: A vehicle lookup is cut down

- GIVEN `{"select":"/data/0","set":{"/brandId":"C"},"truncate":{"/country":2},"rename":{"/motorNumber":"motorNr"}}`
- WHEN a 2xx JSON answer `{"data":[{"vin":"TMB1","country":"CZE","motorNumber":"M-1"}, …]}` returns
- THEN the caller SHALL receive `{"vin":"TMB1","country":"CZ","motorNr":"M-1","brandId":"C"}`
- AND `truncate` SHALL count characters, not bytes
- AND the response's `Content-Length` SHALL be the new body's, and `Content-Encoding`, `ETag`,
  `Content-MD5` and `Content-Digest` SHALL be dropped, because they described the backend's body

#### Scenario: A reshape does not apply

- GIVEN a route with a reshape
- WHEN the status is not in `onStatus` (every 2xx when `onStatus` is absent), the body is not JSON,
  the body exceeds the inspection budget, or `select` names nothing
- THEN the answer SHALL go as it was read, and the gateway SHALL NOT answer a failure
- AND an edit whose target is absent SHALL change nothing
- AND a `rename` to a name the object already has SHALL replace that member
- AND the reason for the 2xx default SHALL be that an error body is the backend's account of a
  failure, not the contract being reshaped

#### Scenario: A reshape that cannot work is written

- GIVEN a reshape with neither `select` nor an edit, a pointer that is not empty and does not start
  with `/`, an edit naming the root, an empty new name, an `onStatus` outside 100–599, a truncation
  outside 0–1000000, or more than 64 edits
- WHEN the document is validated, or a gateway activates it
- THEN it SHALL be refused
- AND a reshape on a route that streams (`passthrough.websocket` or `passthrough.sse`) SHALL be
  refused, because a streamed answer is never read whole
- AND a reshape on a kind other than `rest` or `soap` SHALL be refused, because an RPC answer is the
  protocol's own envelope

### Requirement: The validate vocabulary holds only keys a gateway applies

A `validate` unit, at route or operation level, SHALL accept only the keys a gateway reads: `request`,
`response`, `downgradeReason`, `headers`, `body`, `always`, and `sample`. The three keys
`maxConcurrent`, `onSaturated` and `logEvents` were removed because neither gateway read them, and a
key that is accepted and ignored tells an owner a limit is in force when it is not.

#### Scenario: A removed validate key is refused

- GIVEN an operation-scoped or route-level `validate` unit carrying `maxConcurrent`, `onSaturated` or
  `logEvents`
- WHEN the unit is written or validated
- THEN it SHALL be refused naming the key as unknown, and the configuration document SHALL never carry it

#### Scenario: A stored removed key is stripped on upgrade

- GIVEN a stored `validate` unit, route-level or operation-scoped, carrying one of those keys
- WHEN the control plane starts the schema migration that removed them
- THEN the key SHALL be removed from the stored unit, and the route SHALL keep being served, so that
  upgrading does not drop a route from the configuration document
