# Design

## 1. Levels and priority

| Priority | Level | Written by | Scope |
|---|---|---|---|
| 1 | Platform | the portal itself | the Kafka APIs it generates, as today |
| 2 | Global | administrator | every API in one environment |
| 3 | API | owner | one API in one environment |

Between global and owner rules, global wins. An operation is not a level of its own: the six settings an owner can already give one operation stay as they are, nothing is added to them, and they meet global rules as the API's own do.

A level holds rules. Global can hold several rules of the same type, in an order the administrator sets. An API keeps one rule per type, so it cannot collide with itself. The resolver takes any number of levels, so a product level can be added later (section 9).

The gateway's pipeline order stays fixed. Order between rules decides only which one wins a collision, never when a stage runs: authentication must run before header edits whatever order the rules are listed in.

## 2. Comparing rules by effect

Before anything is compared, each rule is put into a normal form:

- defaults are filled in, so `forwardCredentials: false` equals leaving it out;
- header names are lower-cased, so `X-User` equals `X-user` and differs from `X-Users`;
- query parameter names and JSON Pointers stay case-sensitive, because backends treat them that way;
- lists whose order has no meaning are sorted, and IP ranges are reduced to their network.

Each rule type then declares its **effects**: what it touches, and how. Two rules collide only when they touch the same target. Effects are compared across types too, because different types can touch the same thing:

- `backendAuth` writing header `X-User` collides with a rule removing `X-User`;
- `cors` and `headers.response` can both write `Access-Control-Allow-Origin`: between global rules CORS keeps the rest and the later rule decides that header;
- Basic and JWT both read `Authorization` and no request can meet both, while JWT and introspection check one bearer token and both stand;
- a template reading `${header.X-User}` collides with a global rule removing `X-User`; otherwise an owner could pass the value on under another name.

A new rule type cannot be added to the registry without declaring its effects.

## 3. How rules combine

| Kind of effect | Rule types | Combined result |
|---|---|---|
| **Edit of a named target** | `headers.request`, `headers.response`, `rewrite.query`, `transform.reshape` | Different targets: all apply. Same target: the higher priority wins, then the later rule. Two appends to one header both apply. A pointer collides with its parents and children. |
| **Requirement** | `auth.*`, `ipAllow`, `preconditions`, `validate` | All must hold. IP ranges and certificate lists intersect, preconditions run global first, scopes add up, the stricter validation field wins. |
| **Limit** | `rateLimit`, `quota`, `concurrency`, `timeoutMs` | The stricter one applies. Limits with different periods or scopes are both enforced, each with its own counter. |
| **Single value** | `auth.subscriptionKey` location, `rewrite.path`, `transform.response`, `backendAuth`, `cache`, `retries`, `circuitBreaker`, `cors`, `passthrough`, `errorFormat`, `kafkaProduce` | One value: higher priority, then later rule. |

Within one header rule the present order stays (remove, set, append, set if missing). What one rule does to one header counts as a unit against other rules.

Two requirements that no request can meet, such as Basic and JWT both on `Authorization` or IP ranges with nothing in common, are refused when saved.

## 4. What an owner may do about a global rule

The administrator chooses one setting per global rule:

| Setting | An owner may |
|---|---|
| **Fixed** | not change the same target |
| **May be stricter** | tighten it, never loosen it: a shorter timeout, a lower limit, more required scopes |
| **May be replaced** | use their own value; the global one is then a default |

Requirements and limits start as *May be stricter*, everything else as *Fixed*. A stricter value leaves the administrator's requirement intact. In every setting an owner is free to touch other targets.

An owner's save that collides is refused, naming the global rule and the field. It is never dropped silently.

## 5. Exceptions

An administrator can switch a global rule off, or give it another value, for one API in one environment, with a reason. Exceptions are stored apart from the owner's rules, so an owner cannot edit one and promotion cannot carry one. Deleting the global rule deletes its exceptions. They appear in the governance report.

## 6. Any rule can be global

The allowlist goes. An administrator can make any of the 24 types global, and can remove any global rule. Before saving, a preview lists:

- APIs where the rule cannot work, such as a SOAP fault format on a REST API. The rule is skipped there and reported;
- owner rules it overrules. They stay stored and return if the global rule is removed;
- owner authentication it would overrule. The administrator has to confirm these, because it changes who can call the API;
- for a removal, what each API loses. Removing the subscription key names every API that becomes open.

Two cases carry a warning of their own:

- **`backendAuth`** sends a platform credential to every backend, and owners choose those addresses. An owner could collect the credential on their own server. It is allowed, with that note: security and compliance are the administrator's responsibility.
- **`rewrite.path` and `kafkaProduce`** depend on one API's operations, so they will apply to few APIs.

A global rule can name only administrator-registered credentials, never an application's own.

## 7. Subscription key

The key loses its special handling: no hidden default is written into each API, and no separate owner check exists. Every environment has a global key rule from the start, set to *Fixed*, and a new environment gets one too. New and promoted APIs inherit it. An administrator can change or remove it like any other rule.

## 8. Promotion

The destination's global rules always apply, and take priority. Only owner rules are carried. A carried rule that collides with the destination's global rules does not block the promotion: it is stored, overruled, and listed in the preview. Global rules and exceptions are never carried.

## 9. Not in this change

**Product rules.** An API can be in several products, so the product is known only once the caller's key is read. That needs the gateway to choose between resolved rule sets per request. The resolver leaves room for the level between global and API.

**Reordering pipeline stages**, and expressions in rules.

## 10. Implementation

- `shared/policy-effects.ts`: normal form, effects per type, comparison.
- A stored rule whose value can no longer be read is left out and named, so one bad row cannot stop an environment's configuration.
- `shared/policy-resolve.ts`: one pure function from ordered levels to the effective document, the origin of each effect and the list of overruled rules. Every save, promotion plan, preview, screen and configuration build calls it. It replaces `effectiveOver`, `globalUnitChanges` and the key check in `authorizePolicy`.
- Migration: `global_rule` (environment, position, type, value, owner setting) and `global_rule_exception`. `policy_entry` stays for owner rules.
- Gateway: a route and an operation accept a list of rate limits and quotas. Everything else arrives already resolved in today's format. A list is only sent where two limits of one type exist, so every gateway has to be upgraded before the first such pair is set. The document version stays 8.
- Portal: ordered global rules, the owner setting and the preview on **Global policy**; origin, overruled rules and exceptions on the API's policy tab.

**Migration of existing data.** Global units become global rules. An API's rule that equals the global one in effect is removed, so the API inherits it. A differing rule on the same target becomes an exception, so no API changes behaviour on upgrade. Environments without a key rule get one, and an API that is open there gets an exception. The migration logs every conversion.

## 11. Proving that combinations are safe

- **Every pair of types, in every pair of levels**: the higher level's effect is present in the result, or the save is refused.
- **Generated combinations** of random rules and orders: the result is the same every time, resolving it again changes nothing, and adding an owner rule never weakens a global one.
- **Both planes**: each resolved document from those tests compiles in the Rust gateway.
- **Real requests** for the collisions in section 2.
- **Every write path** (single rule, whole document, publish, promote, copy) for each problem listed in the proposal.
