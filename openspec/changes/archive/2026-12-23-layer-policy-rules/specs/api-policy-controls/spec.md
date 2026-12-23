## ADDED Requirements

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

## MODIFIED Requirements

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

### Requirement: Turning a policy off is not deleting it

The platform SHALL preserve the configuration of disabled policies.

#### Scenario: A unit is switched off

- GIVEN a configured unit
- WHEN it is disabled
- THEN its key SHALL be added to the document's reserved `disabled` list, and its configuration
  SHALL be kept
- AND re-enabling it SHALL restore the same values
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

#### Scenario: The governance report is read

- GIVEN an administrator
- WHEN they open the governance exceptions report
- THEN every unexpired, unrevoked TLS exception SHALL be listed with its resource, environment,
  backend, mode, reason, who created it and when it expires, ordered by expiry
- AND every exception from a global rule SHALL be listed with its rule, resource, environment, reason,
  who made it and when
- AND the report SHALL be administrator-only

## REMOVED Requirements

### Requirement: Merge two tiers by whole unit, with the resource winning

**Reason**: Global rules now come before an API's own policies, and meet them by effect.

### Requirement: Only an administrator may override a global unit, and nobody may remove one

**Reason**: Replaced by the owner setting of each rule and by exceptions.

### Requirement: Attach policy to a whole environment, and say what it affects

**Reason**: Any type can be global, and the effect is shown before the change.
