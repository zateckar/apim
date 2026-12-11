import {
  activeDocument,
  parseAppCredentialRef,
  validateDocument,
  type DocumentOptions,
} from "../../shared/policy.ts";
import { isPlatformRef } from "../../shared/kafka-proxy.ts";
import type { DB } from "./db.ts";
import { credentialRefsIn } from "./credentials.ts";
import { effectiveOver, globalOverrideRefusal, globalUnitChanges, inheritedUnits } from "./globals.ts";

/**
 * The one place that decides whether a policy may be written, and what it serves once it is.
 *
 * Every path that changes what an API runs calls `authorizePolicy`: the full-document writer (a
 * publish, a configure, a promotion's carried policy), the per-unit writer and its deletion, and the
 * release planner. The config renderer checks the same thing it can check without an actor — which
 * application a credential belongs to — with `foreignCredentialRefs`. Before this module each path
 * had its own copy of the rules and they disagreed: the full-document writer compared stored key
 * settings while the gateway honours `disabled`; the unit writer did not look at the key at all; the
 * planner validated the API's rows without the environment's globals the gateway merges in (review
 * 2026-12-11 §P2, §P3).
 *
 * The rules, all judged on the **effective** document the gateway would be given — the environment's
 * globals merged under the API's own units, with `disabled` subtracted:
 *
 *  - an owner may not change whether the API requires a subscription key (§P2);
 *  - an owner may not override an environment-wide unit (`globalUnitChanges`);
 *  - a `platform:` reference is written only by the platform (`namesPlatformRef`);
 *  - a route names only its own application's credentials (§P1);
 *  - the effective document validates (`validateDocument`), so a rate limit the environment's
 *    subscription key satisfies is not refused for lacking one (§P3).
 */

export interface PolicyActor {
  isAdmin: boolean;
}

/**
 * What an API is published with when it has no policy of its own: a subscription key, required. The
 * requirement every owner's change is judged against when nothing is served yet. `operations.ts`
 * re-exports it, because the publish routes read it from there.
 */
export const DEFAULT_POLICY: Record<string, unknown> = {
  "auth.subscriptionKey": { in: "header", name: "X-Api-Key" },
};

export interface PolicyChange {
  /** The application that owns the API — the only one whose credentials its policy may name. */
  ownerApplicationId: string;
  environment: string;
  kind: string;
  operations: NonNullable<DocumentOptions["operations"]>;
  /** The units this write stores on the API, before the platform's are laid over them. */
  own: Record<string, unknown>;
  /** The units the platform manages on this API — forced over `own`, and no owner's change to refuse. */
  managed?: Record<string, unknown>;
  /**
   * The effective document the API serves now, or `null` when nothing is served yet. A null is judged
   * against `defaults`, because that is what a new API is published with.
   */
  served: Record<string, unknown> | null;
  /** What an API with no policy of its own is given — the baseline a new API's key is judged against. */
  defaults?: Record<string, unknown>;
}

/** A refusal names the status to answer with: 403 for who may change what, 400 for what is invalid. */
export interface PolicyRefusal {
  status: 400 | 403;
  detail: string;
}

const KEY = "auth.subscriptionKey";

/** The one thing about the key an owner must not change: whether the API requires one, and which. */
function keyRequirement(doc: Record<string, unknown>): string {
  return JSON.stringify(doc[KEY] ?? null);
}

/**
 * The first refusal for a write, or `null` when the write may stand. An actor who is an administrator
 * is not held to the owner rules, but the document still has to be one the gateway accepts — so the
 * planner calls this with `isAdmin: true` to get the validity and reference checks alone.
 */
export function authorizePolicy(db: DB, actor: PolicyActor, change: PolicyChange): PolicyRefusal | null {
  const { environment: env } = change;
  // The owner's own document, merged with the environment's globals and without the platform's units:
  // the owner's rules judge what the owner wrote, and a managed unit is not theirs to refuse.
  const ownerView = effectiveOver(db, env, new Map(Object.entries(change.own)));
  // What the gateway will be given: the owner's view with the platform's units laid over it.
  const gatewayView = effectiveOver(
    db,
    env,
    new Map(Object.entries({ ...change.own, ...(change.managed ?? {}) })),
  );

  if (!actor.isAdmin) {
    // §P2. A key the platform manages is not an owner's choice, so it is not judged here.
    if (change.managed?.[KEY] === undefined) {
      // Nothing served yet: the requirement a new API is published with is what is being changed.
      const baseline =
        change.served ?? effectiveOver(db, env, new Map(Object.entries(change.defaults ?? DEFAULT_POLICY)));
      if (keyRequirement(activeDocument(baseline)) !== keyRequirement(activeDocument(ownerView))) {
        return {
          status: 403,
          detail:
            "auth.subscriptionKey: only an administrator can change whether this API requires a " +
            "subscription key",
        };
      }
    }
    // An environment-wide unit is overridden, switched off or removed by an administrator only.
    const moved = globalUnitChanges(inheritedUnits(db, env), change.served ?? {}, ownerView);
    if (moved.length > 0) return { status: 403, detail: globalOverrideRefusal(env, moved) };
  }

  for (const [unit, value] of Object.entries(change.own)) {
    if (change.managed?.[unit] !== undefined) continue;
    if (namesPlatformRef(value)) {
      return {
        status: 403,
        detail:
          `${unit}: a "platform:" reference is the portal's own credential and only the portal ` +
          "writes one, on the APIs it generates",
      };
    }
  }

  // §P1, at write time: an owner names only its own credentials. A unit the environment supplies and
  // the save merely carries back unchanged is not the owner's, so it is not judged here. The build
  // judges every route again (`renderRow` calls `foreignCredentialRefs`), because a stored policy can
  // reach the gateway without passing through a write — and that is where an administrator's global
  // naming a foreign credential is caught.
  const inherited = inheritedUnits(db, env);
  const ownerOwned = Object.fromEntries(
    Object.entries(change.own).filter(
      ([unit, value]) => !(inherited.has(unit) && JSON.stringify(inherited.get(unit)) === JSON.stringify(value)),
    ),
  );
  const foreign = foreignCredentialRefs(ownerOwned, change.ownerApplicationId);
  if (foreign.length > 0) {
    return {
      status: 400,
      detail:
        `${foreign[0]!.unit}: ${foreign[0]!.ref} is another application's credential. A route may name ` +
        "only its own application's credentials",
    };
  }

  const errors = validateDocument(gatewayView as Record<string, unknown>, {
    kind: change.kind,
    operations: change.operations,
  });
  if (errors.length > 0) return { status: 400, detail: errors.join("; ") };
  return null;
}

/**
 * Each `app:` reference in a document that names a credential some other application owns. The
 * document is taken as the gateway would read it: a disabled unit is not served, so it is not checked.
 */
export function foreignCredentialRefs(
  doc: Record<string, unknown>,
  ownerApplicationId: string,
): Array<{ unit: string; ref: string }> {
  const out: Array<{ unit: string; ref: string }> = [];
  const served = activeDocument(doc);
  for (const [unit, value] of Object.entries(served)) {
    for (const ref of credentialRefsIn(value)) {
      const parsed = parseAppCredentialRef(ref);
      if (parsed && parsed.applicationId !== ownerApplicationId) out.push({ unit, ref });
    }
  }
  return out;
}

/**
 * Whether a unit value names a `platform:` reference in any of its reference fields — every `…Ref` key
 * the vocabulary has. The keys rather than any string, so a header whose value happens to start
 * `platform:` is not a reference and is not refused. Re-exported by `operations.ts`, which callers use.
 */
export function namesPlatformRef(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(namesPlatformRef);
  if (!value || typeof value !== "object") return false;
  return Object.entries(value as Record<string, unknown>).some(([name, entry]) =>
    name.endsWith("Ref") && typeof entry === "string" ? isPlatformRef(entry) : namesPlatformRef(entry),
  );
}
