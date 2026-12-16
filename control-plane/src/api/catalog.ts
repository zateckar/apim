import { emitIntegration, requestApproval } from "../integrations.ts";
import { writeAudit } from "../audit.ts";
import { capabilitiesFor, can } from "../auth.ts";
import { decrypt, encrypt, mintSubscriptionKey } from "../crypto.ts";
import { newId, nowIso } from "../db.ts";
import {
  badRequest,
  conflict,
  json,
  notFound,
  owner,
  ownerInBody,
  READ,
  readJson,
  requireUser,
  Router,
  type Ctx,
  type SessionCtx,
} from "../router.ts";
import { assertCan, assertEnvironment, assertName, environmentOf, nextCursor, pageOf } from "./common.ts";

interface SubscriptionRow {
  purpose: string;
  requested_by: string | null;
  decision_by: string | null;
  decision_at: string | null;
  id: string;
  product_id: string;
  application_id: string;
  environment: string;
  state: string;
  primary_key_enc: string;
  secondary_key_enc: string | null;
  key_rotated_at: string | null;
  primary_key_at: string | null;
  secondary_key_at: string | null;
  primary_key_expired_at: string | null;
  secondary_key_expired_at: string | null;
  created_at: string;
}

type SubscriptionSummary = Omit<SubscriptionRow, "primary_key_enc" | "secondary_key_enc"> & {
  has_secondary: number;
};

export interface KeyState {
  which: "primary" | "secondary";
  /** Null for a secondary slot nobody has rotated into yet: there is no key, so there is no age. */
  mintedAt: string | null;
  ageDays: number | null;
  expiresAt: string | null;
  expiredAt: string | null;
  /** `ok` · `ageing` past the warn threshold · `expired` once the gateway has stopped taking it. */
  status: "absent" | "ok" | "ageing" | "expired";
}

/**
 * Each key's own age and deadline.
 *
 * The deadline is computed here rather than stored, so that lowering the estate's policy moves the
 * date on keys that already exist — see `key-expiry.ts`. It is therefore a projection and not a
 * promise, which is why the expiring itself *is* recorded: `expiredAt` is what happened,
 * `expiresAt` is what is expected to.
 */
function keyStatesOf(ctx: Ctx, row: SubscriptionSummary): KeyState[] {
  const warnDays = ctx.app.config.subscriptionKeyWarnDays;
  const expireDays = ctx.app.config.subscriptionKeyExpireDays;
  const now = Date.now();
  const slot = (
    which: "primary" | "secondary",
    present: boolean,
    mintedAtRaw: string | null,
    expiredAt: string | null,
  ): KeyState => {
    if (!present) {
      return { which, mintedAt: null, ageDays: null, expiresAt: null, expiredAt: null, status: "absent" };
    }
    // A row from before migration 9 has no per-slot date; the subscription's own creation is the
    // oldest the key can be, so it understates the age rather than inventing one.
    const mintedAt = mintedAtRaw ?? row.created_at;
    const parsed = Date.parse(mintedAt);
    const ageDays = Number.isNaN(parsed) ? 0 : Math.floor(Math.max(0, now - parsed) / 86_400_000);
    return {
      which,
      mintedAt,
      ageDays,
      expiresAt: Number.isNaN(parsed)
        ? null
        : new Date(parsed + expireDays * 86_400_000).toISOString(),
      expiredAt,
      status: expiredAt !== null ? "expired" : ageDays >= warnDays ? "ageing" : "ok",
    };
  };
  return [
    slot("primary", true, row.primary_key_at, row.primary_key_expired_at),
    slot("secondary", row.has_secondary !== 0, row.secondary_key_at, row.secondary_key_expired_at),
  ];
}

/**
 * A subscription as the two sides of it see it. Never carries key material — the keys come from
 * `/reveal` alone, which is consumer-only — so the same shape is safe to hand to a publisher.
 *
 * `viewerIs` is what makes the row readable rather than merely visible: the same subscription means
 * "our application calls their product" to one application and "their application calls our product" to
 * the other, and a list that did not say which is which would be a list of eight opaque rows.
 */
function subscriptionView(
  ctx: Ctx,
  row: SubscriptionSummary,
  applications: { appApplication: string; productApplication: string },
  extra: object = {},
) {
  const asConsumer = can(ctx.user, applications.appApplication);
  return {
    id: row.id,
    productId: row.product_id,
    applicationId: row.application_id,
    environment: row.environment,
    state: row.state,
    purpose: row.purpose, requestedBy: row.requested_by, decisionBy: row.decision_by, decisionAt: row.decision_at,
    keyRotatedAt: row.key_rotated_at,
    createdAt: row.created_at,
    // One entry per slot rather than one date for the pair. `key_rotated_at` answers "when was this
    // subscription last touched"; it was being read as "how old is the key", which is exactly wrong
    // after a secondary rotation — the move that leaves the primary old is the one that reset the
    // only clock watching it. The thresholds travel with the dates because they are policy the
    // reader cannot otherwise see, and an administrator may have changed them.
    keys: keyStatesOf(ctx, row),
    viewerIs: asConsumer ? "consumer" : can(ctx.user, applications.productApplication) ? "publisher" : "other",
    // The consumer's own capabilities are the ordinary ones. A publisher gets `delete` and nothing
    // else: they may end the relationship, and may not reach into it and rotate somebody else's
    // key. `capabilitiesFor` cannot express that, because it answers about one application at a time.
    capabilities: asConsumer
      ? capabilitiesFor(ctx.user, applications.appApplication)
      : can(ctx.user, applications.productApplication)
        ? ["read", "delete"]
        : ["read"],
    ...extra,
  };
}

/**
 * A subscription plus the two applications that have a say in it: the one owning the **application** doing
 * the calling, and the one owning the **product** being called. They are usually different applications,
 * and the difference is the whole of `subscriptionRevokeOwners` below.
 */
type SubscriptionWithApplications = SubscriptionRow & {
  app_application: string;
  app_name: string;
  product_application: string;
  product_name: string;
};

function subscriptionOr404(ctx: Ctx, id: string): SubscriptionWithApplications {
  const row = ctx.app.db
    .query<SubscriptionWithApplications, [string]>(
      `SELECT s.*, a.id AS app_application, a.name AS app_name,
              p.application_id AS product_application, p.name AS product_name
         FROM subscription s
         JOIN application a ON a.id = s.application_id
         JOIN product p ON p.id = s.product_id
        WHERE s.id = ?`,
    )
    .get(id);
  if (!row) throw notFound(`no subscription ${id}`);
  return row;
}

/**
 * Who may end a subscription: the application whose application holds the keys, **or** the application whose
 * product is being called.
 *
 * The second half is the asymmetry, and it is deliberate. Withdrawing access is the publisher's
 * decision — an abusive or compromised consumer is the publisher's problem, and needing to find an
 * administrator to stop it makes the platform the bottleneck in exactly the moment it should not
 * be. Granting was already the publisher's decision, by putting the API in the product.
 *
 * It does **not** extend to the keys. Reveal and rotate stay consumer-only, because a publisher who
 * could rotate another application's key could break their caller silently at a moment of their choosing,
 * and would learn a credential that is not theirs. So the publisher may end the relationship and
 * may not reach inside it — which is the same shape as ending a subscription to anything else.
 *
 * This used to raise a custom `forbidden` naming both applications by name (auth-and-access); the
 * declared `owner` rule below raises the one generic message every owner check does instead
 * (`test/authz.test.ts` was updated to match).
 */
function subscriptionRevokeOwners(ctx: SessionCtx): [string, string] {
  const row = subscriptionOr404(ctx, ctx.params.id!);
  return [row.app_application, row.product_application];
}

/** The owner resolver for `/api/products/:id` and `/api/products/:id/members` — a missing product is a 404. */
function productOr404(ctx: Ctx, id: string): { id: string; name: string; application_id: string } {
  const row = ctx.app.db
    .query<{ id: string; name: string; application_id: string }, [string]>(
      "SELECT id, name, application_id FROM product WHERE id = ?",
    )
    .get(id);
  if (!row) throw notFound(`no product ${id}`);
  return row;
}

export function registerCatalogRoutes(router: Router): void {
  // ---------------------------------------------------------------- products

  router.add("GET", "/api/products", READ, (ctx) => {
    const page = pageOf(ctx);
    const rows = ctx.app.db
      .query("SELECT * FROM product ORDER BY name LIMIT ? OFFSET ?")
      .all(page.limit, page.offset) as Array<{ id: string; name: string; application_id: string; lifecycle: string }>;
    return json({
      items: rows.map((p) => ({
        id: p.id,
        name: p.name,
        applicationId: p.application_id,
        lifecycle: p.lifecycle,
        members: ctx.app.db
          .query(
            `SELECT r.id, r.name FROM product_member pm JOIN resource r ON r.id = pm.resource_id
              WHERE pm.product_id = ? ORDER BY r.name`,
          )
          .all(p.id),
        capabilities: capabilitiesFor(ctx.user, p.application_id),
      })),
      nextCursor: nextCursor(page, rows.length),
    });
  });

  router.add(
    "POST",
    "/api/products",
    ownerInBody<{ name?: string; applicationId?: string; resourceIds?: string[] }>(
      "create a product for this application",
      (body, ctx) => body.applicationId ?? ctx.user.applications[0],
    ),
    async (ctx) => {
    const user = ctx.user;
    const body = await readJson<{ name?: string; applicationId?: string; resourceIds?: string[] }>(ctx);
    assertName(body.name);
    const applicationId = body.applicationId ?? user.applications[0];

    return ctx.app.db.transaction(() => {
    const id = newId("prod");
    try {
      ctx.app.db.run("INSERT INTO product (id, name, application_id, lifecycle) VALUES (?, ?, ?, 'active')", [
        id,
        body.name!,
        applicationId!,
      ]);
    } catch (err) {
      if (String(err).includes("UNIQUE")) throw conflict(`a product named ${body.name} already exists`);
      throw err;
    }
    for (const resourceId of body.resourceIds ?? []) {
      const resource = ctx.app.db
        .query<{ application_id: string }, [string]>("SELECT application_id FROM resource WHERE id = ?")
        .get(resourceId);
      if (!resource) throw notFound(`no resource ${resourceId}`);
      assertCan(user, resource.application_id, `add ${resourceId} to a product`);
      if (resource.application_id !== applicationId) throw conflict("a product can contain only its owning application’s APIs");
      ctx.app.db.run("INSERT INTO product_member (product_id, resource_id) VALUES (?, ?)", [id, resourceId]);
    }
    writeAudit(ctx.app.db, {
      actor: user.id,
      action: "product.create",
      subject: `product:${id}`,
      outcome: "ok",
      detail: { name: body.name, members: body.resourceIds ?? [] },
    });
    return json({ id, name: body.name, applicationId, members: body.resourceIds ?? [] }, { status: 201 });
    })();
    },
  );

  const productOwner = (ctx: SessionCtx) => productOr404(ctx, ctx.params.id!).application_id;

  router.add(
    "PUT",
    "/api/products/:id/members",
    owner("change this product's members", productOwner),
    async (ctx) => {
    const user = ctx.user;
    const body = await readJson<{ resourceIds?: string[] }>(ctx);
    return ctx.app.db.transaction(() => {
      // After the body, so the members written are checked against the product as it is now.
      const product = productOr404(ctx, ctx.params.id!);
      assertCan(user, product.application_id, "change this product's members");
      const resourceIds = body.resourceIds ?? [];
      for (const resourceId of resourceIds) {
        const resource = ctx.app.db
          .query<{ application_id: string }, [string]>("SELECT application_id FROM resource WHERE id = ?")
          .get(resourceId);
        if (!resource) throw notFound(`no resource ${resourceId}`);
        assertCan(user, resource.application_id, `add ${resourceId} to a product`);
        if (resource.application_id !== product.application_id) throw conflict("a product can contain only its owning application’s APIs");
      }
      ctx.app.db.run("DELETE FROM product_member WHERE product_id = ?", [product.id]);
      for (const resourceId of resourceIds) {
        ctx.app.db.run("INSERT INTO product_member (product_id, resource_id) VALUES (?, ?)", [
          product.id,
          resourceId,
        ]);
      }
      writeAudit(ctx.app.db, {
        actor: user.id,
        action: "product.members",
        subject: `product:${product.id}`,
        outcome: "ok",
        detail: { resourceIds },
      });
      return json({ id: product.id, resourceIds });
    }).immediate();
    },
  );

  /**
   * A product with live subscriptions is a credential relationship, not just a row: deleting it
   * would turn every consumer's next call into a bare 404 with no explanation. So the delete
   * refuses and names the count, and revoking is an explicit act by whoever owns the application.
   */
  router.add("DELETE", "/api/products/:id", owner("delete this product", productOwner), (ctx) => {
    const user = ctx.user;
    return ctx.app.db.transaction(() => {
      const product = productOr404(ctx, ctx.params.id!);

      const open = ctx.app.db
        .query<{ n: number }, [string]>(
          "SELECT COUNT(*) AS n FROM subscription WHERE product_id = ? AND state IN ('pending','activating','active','revoking')",
        )
        .get(product.id)!.n;
      if (open > 0) {
        throw conflict(
          `${product.name} has ${open} open subscription${open === 1 ? '' : 's'}. Cancel or revoke them and wait for confirmation. A live ` +
            "call could become an unexplained 404",
        );
      }
      ctx.app.db.run("DELETE FROM product WHERE id = ?", [product.id]);
      writeAudit(ctx.app.db, {
        actor: user.id,
        action: "product.delete",
        subject: `product:${product.id}`,
        outcome: "ok",
        detail: { name: product.name },
      });
      return new Response(null, { status: 204 });
    }).immediate();
  });

  router.add("GET", "/api/subscriptions", READ, (ctx) => {
    const user = ctx.user;
    const applicationId = ctx.url.searchParams.get("application");
    const productId = ctx.url.searchParams.get("product");
    // Honoured rather than ignored (finding 4). The portal happens to filter client-side, so the
    // screens were right and every other caller that trusted the parameter was not — the worst
    // shape a filter can have.
    const environment = ctx.url.searchParams.get("environment");
    if (environment) assertEnvironment(ctx.app.config, environment);
    let sql =
      `SELECT s.id, s.product_id, s.application_id, s.environment, s.state, s.purpose,
              s.requested_by, s.decision_by, s.decision_at, s.created_at, s.key_rotated_at,
              s.primary_key_at, s.secondary_key_at, s.primary_key_expired_at, s.secondary_key_expired_at,
              s.secondary_key_enc IS NOT NULL AS has_secondary,
              a.id AS app_application, a.name AS app_name,
              p.application_id AS product_application, p.name AS product_name
         FROM subscription s JOIN application a ON a.id = s.application_id
         JOIN product p ON p.id = s.product_id WHERE 1 = 1`;
    const args: unknown[] = [];
    if (applicationId) {
      sql += " AND s.application_id = ?";
      args.push(applicationId);
    }
    if (productId) {
      sql += " AND s.product_id = ?";
      args.push(productId);
    }
    if (environment) {
      sql += " AND s.environment = ?";
      args.push(environment);
    }
    if (!user.isAdmin) {
      const owned = JSON.stringify(user.applications);
      sql += " AND (s.application_id IN (SELECT value FROM json_each(?)) OR p.application_id IN (SELECT value FROM json_each(?)))";
      args.push(owned, owned);
    }
    sql += " ORDER BY s.created_at DESC, s.id";
    // Existing clients request the whole list. Opt-in pages apply after authorization.
    const page = ctx.url.searchParams.has("limit") || ctx.url.searchParams.has("cursor") ? pageOf(ctx) : null;
    if (page) {
      sql += " LIMIT ? OFFSET ?";
      args.push(page.limit, page.offset);
    }
    // A subscription is a credential relationship, not a discovery surface — but it has two sides,
    // and both of them are entitled to know it exists. You see the ones your application's applications
    // hold, and the ones somebody holds against your application's products. Never anybody else's, and in
    // neither case any key material: `/reveal` is what carries a key and it stays consumer-only.
    const rows = (
      ctx.app.db.query(sql).all(...(args as never[])) as Array<
        SubscriptionSummary & {
          app_application: string;
          app_name: string;
          product_application: string;
          product_name: string;
        }
      >
    );
    return json({
      ...(page ? { cursor: nextCursor(page, rows.length) } : {}),
      items: rows.map((row) =>
        subscriptionView(ctx, row, { appApplication: row.app_application, productApplication: row.product_application }, {
          applicationName: row.app_name,
          productName: row.product_name,
        }),
      ),
    });
  });

  router.add(
    "POST",
    "/api/subscriptions",
    ownerInBody<{ productId?: string; applicationId?: string; environment?: string; purpose?: string }>(
      "subscribe this application",
      (body) => body.applicationId,
    ),
    async (ctx) => {
      const body = await readJson<{ productId?: string; applicationId?: string; environment?: string; purpose?: string }>(ctx);
      return createSubscription(ctx, body);
    },
  );

  registerSubscriptionRoutes(router);
}

/**
 * Creating a subscription, apart from the route that takes it, because the Catalog's Subscribe
 * dialog posts the same thing with the product in the path (plan section 11.2). One function, so
 * the two entry points cannot drift on which lifecycle states are subscribable.
 */
export function createSubscription(
  ctx: Ctx,
  body: { productId?: string; applicationId?: string; environment?: string; purpose?: string },
): Response {
  const user = requireUser(ctx);
  const environment = assertEnvironment(ctx.app.config, body.environment ?? environmentOf(ctx));
  {
    const product = ctx.app.db
      .query<{ id: string; name: string; lifecycle: string; application_id: string }, [string]>(
        "SELECT id, name, lifecycle, application_id FROM product WHERE id = ?",
      )
      .get(body.productId ?? "");
    if (!product) throw notFound(`no product ${body.productId}`);
    const application = ctx.app.db
      .query<{ id: string; name: string; application_id: string }, [string]>(
        "SELECT id, name, id AS application_id FROM application WHERE id = ?",
      )
      .get(body.applicationId ?? "");
    if (!application) throw notFound(`no application ${body.applicationId}`);

    assertCan(user, application.id, "subscribe this application");
    const purpose = (body.purpose ?? "").trim();
    if (purpose.length < 3 || purpose.length > 500) throw badRequest("purpose: 3–500 characters");
    const own = product.application_id === application.id;
    const state = own ? "activating" : "pending";

    /*
     * Design section 4.2: `retired` blocks NEW subscriptions and leaves existing ones working.
     * The subscription unit is a product, not an API, so the rule is defined at the product
     * (review V1-06): refuse when the product itself is retired, or when nothing in it is both
     * published here and not retired. A partly retired product succeeds with a warning.
     */
    if (product.lifecycle === "retired") {
      throw conflict(`product ${product.name} is retired and does not take new subscriptions`);
    }
    const members = ctx.app.db
      .query<{ name: string; api_version: string; lifecycle: string; live: number }, [string, string]>(
        `SELECT r.name, r.api_version, r.lifecycle,
                (SELECT COUNT(*) FROM release rel
                  WHERE rel.resource_id = r.id AND rel.environment = ? AND rel.state = 'converged') AS live
           FROM product_member pm JOIN resource r ON r.id = pm.resource_id
          WHERE pm.product_id = ?`,
      )
      .all(environment, product.id);
    const usable = members.filter((m) => m.lifecycle !== "retired" && m.live > 0);
    if (usable.length === 0) {
      throw conflict(
        `product ${product.name} has no active published API in ${environment}` +
          (members.length === 0 ? " (it has no members)" : " (every member is retired or unpublished)"),
      );
    }
    const retired = members.filter((m) => m.lifecycle === "retired");
    const warnings = retired.map(
      (m) => `${m.name} ${m.api_version} is retired and will not accept new traffic patterns`,
    );

    const id = newId("sub");
    try {
      ctx.app.db.transaction(() => {
        // `primary_key_at` is the key's own clock, and it starts here. It is set explicitly rather
        // than left to fall back on `created_at` so that a key minted now and a key inherited from
        // before migration 9 are told apart by whether the column is null.
        ctx.app.db.run(`INSERT INTO subscription
          (id,product_id,application_id,environment,state,primary_key_enc,primary_key_at,created_at,purpose,requested_by,decision_by,decision_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          [id,product.id,application.id,environment,state,encrypt(mintSubscriptionKey(environment),ctx.app.kek),nowIso(),nowIso(),purpose,user.id,own?user.id:null,own?nowIso():null]);
        if (!own) requestApproval(ctx.app,application.id,product.application_id,id,"subscription",purpose);
        else emitIntegration(ctx.app,application.id,"email","subscription.approved",id,{subject:"Own-product access approved",body:purpose});
        writeAudit(ctx.app.db,{actor:user.id,action:"subscription.create",subject:`subscription:${id}`,outcome:"ok",detail:{productId:product.id,applicationId:application.id,environment,state,purpose}});
      })();
    } catch (err) {
      if (String(err).includes("UNIQUE")) throw conflict("this application already has a request or subscription for this product and environment");
      throw err;
    }
    return json({id,productId:product.id,applicationId:application.id,environment,state,purpose,warnings},{status:201});
  }
}

/** The rest of a subscription's life: reveal, rotate, revoke — and the application list the UI needs. */
function registerSubscriptionRoutes(router: Router): void {
  // The consumer's own application: reveal and rotate are consumer-only (see `subscriptionRevokeOwners`'s
  // comment above, on why revoke is not).
  const subscriptionConsumerOwner = (ctx: SessionCtx) => subscriptionOr404(ctx, ctx.params.id!).app_application;

  router.add(
    "POST",
    "/api/subscriptions/:id/reveal",
    owner("reveal this subscription's keys", subscriptionConsumerOwner),
    (ctx) => {
    const row = subscriptionOr404(ctx, ctx.params.id!);
    if (row.state !== "active") throw conflict("keys are available only after access is active");
    writeAudit(ctx.app.db, {
      actor: ctx.user.id,
      action: "subscription.reveal",
      subject: `subscription:${row.id}`,
      outcome: "ok",
    });
    return json(
      {
        id: row.id,
        primaryKey: decrypt(row.primary_key_enc, ctx.app.kek),
        secondaryKey: row.secondary_key_enc ? decrypt(row.secondary_key_enc, ctx.app.kek) : null,
      },
      { headers: { "cache-control": "no-store" } },
    );
    },
  );

  router.add(
    "POST",
    "/api/subscriptions/:id/rotate",
    owner("rotate this subscription's keys", subscriptionConsumerOwner),
    async (ctx) => {
    const user = ctx.user;
    const body = await readJson<{ which?: string }>(ctx);
    return ctx.app.db.transaction(() => {
      // After the body, so the key rotated belongs to the subscription as it is now.
      const row = subscriptionOr404(ctx, ctx.params.id!);
      assertCan(user, row.app_application, "rotate this subscription's keys");
      if (row.state !== "active") throw conflict("only active subscription keys can be rotated");
      const which = body.which ?? "primary";
      if (which !== "primary" && which !== "secondary") {
        throw badRequest('which: expected "primary" or "secondary"');
      }
      const key = mintSubscriptionKey(row.environment);
      const column = which === "primary" ? "primary_key_enc" : "secondary_key_enc";
      const mintedAt = which === "primary" ? "primary_key_at" : "secondary_key_at";
      // Rotating is how a slot comes back from expiry: the new key is not the old one, so the mark
      // that retired the old one has nothing left to describe. `key_rotated_at` is still written,
      // because it answers a question the per-slot dates do not — when was this subscription last
      // touched at all — and the dashboard and the audit trail both read it.
      const expiredAt =
        which === "primary" ? "primary_key_expired_at" : "secondary_key_expired_at";
      ctx.app.db.run(
        `UPDATE subscription SET ${column} = ?, ${mintedAt} = ?, ${expiredAt} = NULL, key_rotated_at = ? WHERE id = ?`,
        [encrypt(key, ctx.app.kek), nowIso(), nowIso(), row.id],
      );
      writeAudit(ctx.app.db, {
        actor: user.id,
        action: "subscription.rotate",
        subject: `subscription:${row.id}`,
        outcome: "ok",
        detail: { which },
      });
      return json({ id: row.id, which, key }, { headers: { "cache-control": "no-store" } });
    }).immediate();
    },
  );

  router.add(
    "DELETE",
    "/api/subscriptions/:id",
    owner("revoke this subscription", subscriptionRevokeOwners),
    (ctx) => {
    const user = ctx.user;
    return ctx.app.db.transaction(() => {
      const row = subscriptionOr404(ctx, ctx.params.id!);
      const state = row.state === "pending" ? "cancelled" : ["cancelled", "rejected", "revoked"].includes(row.state) ? row.state : "revoking";
      ctx.app.db.run("UPDATE subscription SET state = ? WHERE id = ?", [state,row.id]);
      emitIntegration(ctx.app,row.application_id,"email","subscription.revoked",row.id,{subject:"Access withdrawn"});
      writeAudit(ctx.app.db, {
        actor: user.id,
        action: "subscription.revoke",
        subject: `subscription:${row.id}`,
        outcome: "ok",
        // Which side ended it, on the row. "Our key stopped working and nobody here did it" is the
        // question this answers, and it is only answerable if the audit says so at the time.
        detail: {
          by: can(user, row.app_application) ? "consumer" : "publisher",
          application: row.app_name,
          product: row.product_name,
        },
      });
      // Revocation fails closed at the next config poll (design section 8.5).
      return json({ id: row.id, state });
    }).immediate();
    },
  );

  // `GET /api/applications` used to live here, next to the owner pickers that read it. Since v5 the applications
  // surface is a managed one — member counts, provenance, an admin-only `sourceGroup` — so it lives
  // with the rest of application management in `api/users.ts` rather than being answered twice.
}
