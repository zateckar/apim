# Layer policy rules by priority and resolve them by effect

Status: **accepted and implemented** on 23 December 2026.

## Why

An administrator needs to enforce rules across an environment while owners keep everything those rules do not touch. Today's merge works on whole units and gives the API's value priority, with separate checks to stop owners from using that. Reproduced on 23 December 2026:

- **An owner can get around a global rule on one operation.** With global `validate` set to blocking and `timeoutMs` at 5,000, an owner saved `operations["getA"].validate` as disabled and `operations["getA"].timeoutMs` as 200,000. Both were accepted and sent to the gateway. The owner checks compare API-wide units only.
- **A global rule blocks unrelated owner rules.** With a global rule removing `X-User`, an owner's rule removing `X-Other` is refused, because both are `headers.request`.
- **Equal rules count as different.** A key rule with `forwardCredentials: false` and one without it mean the same. An owner's publish is refused with 403 when the global rule spells it out.
- **The two planes disagree on header names.** The control plane accepts `X-User` and `X-user` in one `set`. The gateway refuses the pair, so the API is not served.
- **A promoted API can lose its key.** An API that relies on DEV's global key rule is open in TEST when TEST has none. The plan only warns.
- **Seven of the 24 units cannot be global at all.**

## What changes

- Rules are resolved by priority: platform, global, API. A higher level always keeps its effect, on an operation's existing settings too.
- Collisions are found by effect (which header, which limit), not by unit name or JSON text.
- An administrator can make any rule global, order global rules, and choose what owners may do about each one.
- Exceptions are granted by an administrator for one API in one environment, and are never promoted.
- The subscription key becomes an ordinary global rule, present in every environment from the start.
- The portal shows where each effective rule came from and which rules were overruled.

## Impact

Shared policy vocabulary, control plane, one SQLite migration, promotion, the configuration build, the gateway (several limits on one route), the policy screens, tests and specs. Capabilities: `api-policy-controls`, `api-publish-flow`, `api-versioning-and-stage`, `api-edit-properties`, `data-plane-gateway`, `incremental-config`.
