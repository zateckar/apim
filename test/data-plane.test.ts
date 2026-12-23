import { afterEach, beforeEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { makeCp, poll, publishApi, setFleetSettings, type TestCp } from "./helpers.ts";
import { FIXTURE_DEAD, FIXTURE_DIR, FIXTURE_ORIGIN, Normaliser, writeFixture } from "./fixtures.ts";

/*
 * The gateway's half of every case this file used to run is in data-plane-rust/src/tests/data_plane.rs,
 * against the fixtures below; the cases themselves are listed where they were, with the test that now
 * covers each. What stays here is what the control plane decides: the keys a document carries, what each
 * replica is offered, and the withdrawal and fleet view that follow from a release.
 */

const KEY_UNIT = { in: "header", name: "X-Api-Key" };
const CHECK_HEADER = [
  {
    requireHeader: { name: "X-Request-Origin", equals: "skoda-portal" },
    deny: {
      status: 403,
      reason: "Forbidden - missing or invalid X-Request-Origin header",
      body: { statusCode: 403, message: "Forbidden - missing or invalid X-Request-Origin header" },
    },
  },
];

let cp: TestCp;

beforeEach(() => {
  cp = makeCp();
});

afterEach(() => {
  cp.close();
});

// Each fixture test publishes a dozen APIs, which passes five seconds when the suites run side by side.
setDefaultTimeout(30_000);

describe("authentication and authorization", () => {
  // The gateway's answers (401 for no key, an unknown key and a revoked key; 404 for an unknown path; 403
  // for a key whose product lacks the API) are data_plane.rs: no_key_and_an_unknown_key_are_401_problems_…,
  // a_revoked_key_is_401_from_the_next_document_that_drops_it, a_valid_key_for_a_product_…_is_403,
  // an_unknown_host_and_path_is_404. The control plane's half is what a document carries for a key.
  test("a subscription's key hash is in the document until the subscription is deleted, then it is gone", async () => {
    const published = await publishApi(cp, {
      backendUrl: FIXTURE_ORIGIN,
      basePath: "/petstore",
      policy: { "auth.subscriptionKey": KEY_UNIT, rewrite: { stripBasePath: true } },
    });
    const subscription = (config: { subscriptions: { id: string; keyHashes: string[] }[] } | null) =>
      config?.subscriptions.find((candidate) => candidate.id === published.subscriptionId);

    const first = await poll(cp);
    expect(subscription(first.config)!.keyHashes).toHaveLength(1);

    await cp.call("DELETE", `/api/subscriptions/${published.subscriptionId}`, { cookie: published.clara });
    const second = await poll(cp, { activeDigest: first.config!.digest });
    expect(subscription(second.config)?.keyHashes ?? []).toEqual([]);
  });
});

describe("what reaches the backend", () => {
  // Every case here is the gateway's, and is in data_plane.rs: a_header_no_rule_mentions_is_forwarded_…,
  // base_path_stripped_query_preserved_…, forward_credentials_…, a_request_body_is_streamed_through_intact,
  // the_response_status_and_body_come_back_unchanged.
});

describe("limits and backend failures", () => {
  // a_declared_content_length_over_the_cap_is_413_…, a_body_with_no_declared_length_is_capped_while_streaming,
  // a_slow_backend_is_504_and_an_unreachable_one_is_502, a_large_chunked_upload_begins_reaching_…
  // (data_plane.rs). The body cap the test sets is a fleet setting, which the fixture plane carries.
});

describe("config distribution", () => {
  // A revoked instance's token is refused by the control plane (fleet.test.ts, "a revoked gateway's token is
  // refused"); the gateway's 503 for it is data_plane.rs, a_revoked_instance_token_fails_closed_…. The
  // no-config-and-no-cache 503 is data_plane.rs, with_no_config_and_no_cache_every_request_is_503_….
  // Bun-only runtime behaviour (in-flight poll skip, dev-mode listener, cached log timestamp, DNS cache)
  // has no Rust counterpart and is not ported; those cases were removed here.

  // The control plane's half: what it offers each replica. The replicas' serving is the Rust
  // gateway's, in `tests/data_plane.rs`.
  test("an API and a policy change reach two live replicas when each polls", async () => {
    const published = await publishApi(cp, {
      backendUrl: FIXTURE_ORIGIN,
      basePath: "/petstore",
      policy: { "auth.subscriptionKey": KEY_UNIT, rewrite: { stripBasePath: true } },
    });
    const replicas = cp.instances.filter((instance) => instance.environment === "dev");
    expect(replicas).toHaveLength(2);
    const pollAs = (replica: (typeof replicas)[number], activeDigest: string | null) =>
      poll(cp, { token: replica.token, name: replica.name, runId: `run_${replica.name}`, activeDigest });

    const first = await Promise.all(replicas.map((replica) => pollAs(replica, null)));
    const digest = first[0]!.config!.digest;
    expect(first.map((answer) => answer.config?.digest)).toEqual([digest, digest]);

    const changed = await cp.call("PUT", `/api/resources/${published.resourceId}/policy/units/preconditions`, {
      cookie: published.pavel,
      body: { value: CHECK_HEADER },
    });
    expect(changed.status).toBe(200);
    await publishApi(cp, { backendUrl: FIXTURE_ORIGIN, basePath: "/new-api" });

    // Both replicas, holding the digest they were given, are offered the same new document.
    const next = await Promise.all(replicas.map((replica) => pollAs(replica, digest)));
    const changedDigest = next[0]!.config!.digest;
    expect(changedDigest).not.toBe(digest);
    expect(next.map((answer) => answer.config?.digest)).toEqual([changedDigest, changedDigest]);

    // And a replica that holds it is answered unchanged.
    const again = await pollAs(replicas[0]!, changedDigest);
    expect(again.payload?.unchanged).toBe(true);
  });

  test("withdrawing an API leaves it out of the configuration offered on the next poll", async () => {
    const published = await publishApi(cp, {
      backendUrl: FIXTURE_ORIGIN,
      basePath: "/petstore",
      policy: { "auth.subscriptionKey": KEY_UNIT, rewrite: { stripBasePath: true } },
    });
    const first = await poll(cp);
    const digest = first.config!.digest;
    // Route base paths carry the fixture domain, so the test matches on the API's own segment.
    const served = (config: { routes: { basePath: string }[] }) =>
      config.routes.some((route) => route.basePath.endsWith("/petstore"));
    expect(served(first.config!)).toBe(true);

    await cp.call("DELETE", `/api/resources/${published.resourceId}/releases?environment=dev`, {
      cookie: published.pavel,
    });
    const after = await poll(cp, { activeDigest: digest });
    expect(after.config!.digest).not.toBe(digest);
    expect(served(after.config!)).toBe(false);
  });

  test("the fleet view is in sync once an instance reports the digest it serves", async () => {
    await publishApi(cp, { backendUrl: FIXTURE_ORIGIN, basePath: "/petstore" });
    const first = await poll(cp, { runId: "run_fleet" });
    const digest = first.config!.digest;

    // The instance reports the digest it has *activated*, so the fleet view learns it on the
    // following poll — one poll interval of lag by design (section 8.7).
    const second = await poll(cp, { runId: "run_fleet", activeDigest: digest });
    expect(second.payload?.unchanged).toBe(true);

    const alice = await cp.login("alice");
    const fleet = await (await cp.call("GET", "/api/targets/dev/health", { cookie: alice })).json();
    expect(fleet.configDigest).toBe(digest);
    expect(fleet.inSync).toBe(true);
  });
});

describe("the poll the Rust gateway sends", () => {
  test("the control plane stores from the recorded bytes what a poll of its own would store", async () => {
    // Recorded by `the_first_poll_the_gateway_sends_is_the_one_the_control_plane_replays`
    // (data-plane-rust/src/tests/data_plane.rs). Read as the bytes the file holds, so nothing between
    // the two sides rewrites what the gateway sent.
    const recorded = await Bun.file(new URL("poll_report.json", FIXTURE_DIR)).text();
    const instance = cp.instances.find((candidate) => candidate.token === cp.token)!;

    const { response, payload } = await poll(cp, { rawBody: recorded });
    expect(response.status).toBe(200);
    expect(payload!.config).toBeTruthy();

    const stored = cp.app.db
      .query<{ config_digest: string | null; process_json: string }, [string]>(
        "SELECT config_digest, process_json FROM gateway_instance WHERE id = ?",
      )
      .get(instance.id)!;
    expect(stored.config_digest).toBe("");
    expect(JSON.parse(stored.process_json)).toMatchObject({
      rssBytes: 1,
      cpuUserMs: 1,
      cpuSystemMs: 1,
      uptimeSec: 1,
      startedAt: "1970-01-01T00:00:00.000Z",
      requestsTotal: 0,
      activationBlocked: null,
    });
  });
});

/*
 * The fixtures `data-plane-rust/src/tests/data_plane.rs` loads. Each document is the control plane's
 * own answer to a poll, normalised (`test/fixtures.ts`), with every backend on the placeholder origin.
 * The phases are cumulative: each one is the state after the step before it, and `data_plane_limits`
 * is a plane of its own, with the body cap and Server-Timing the limits tests need.
 */
const AUTH_UNIT = { "auth.subscriptionKey": KEY_UNIT };
const STRIP = { rewrite: { stripBasePath: true } };
const ONCE = { calls: 1, periodSec: 60, per: "instance", by: "subscription", scope: "route" };
const METERED = { calls: 2, periodSec: 60, per: "instance", by: "subscription", scope: "route", emitHeaders: true };

const KEYED_APIS = [
  { name: "petstore", basePath: "/petstore", backend: `${FIXTURE_ORIGIN}/v2`, policy: { ...AUTH_UNIT, ...STRIP, "headers.request": { set: { "X-Subscription-Name": "${subscription.name}" }, remove: ["X-Internal-Debug"] } } },
  { name: "one", basePath: "/one", policy: AUTH_UNIT },
  { name: "two", basePath: "/two", policy: AUTH_UNIT },
  { name: "guarded", basePath: "/guarded", policy: { ...AUTH_UNIT, ...STRIP, preconditions: CHECK_HEADER } },
  { name: "metered", basePath: "/metered", policy: { ...AUTH_UNIT, ...STRIP, rateLimit: METERED } },
  { name: "guarded-metered", basePath: "/guarded-metered", policy: { ...AUTH_UNIT, ...STRIP, preconditions: CHECK_HEADER, rateLimit: METERED } },
  { name: "limited-a", basePath: "/limited-a", policy: { ...AUTH_UNIT, rateLimit: ONCE } },
  { name: "limited-b", basePath: "/limited-b", policy: { ...AUTH_UNIT, rateLimit: ONCE } },
  { name: "forward", basePath: "/forward", policy: { ...AUTH_UNIT, ...STRIP, "headers.request": { set: { "X-Tenant": "platform" }, skip: { "X-Region": "eu" } } } },
  { name: "forwarded", basePath: "/forwarded", policy: { "auth.subscriptionKey": { in: "header", name: "X-Api-Key", forwardCredentials: true }, ...STRIP } },
  { name: "body", basePath: "/body", policy: { ...AUTH_UNIT, ...STRIP } },
  { name: "answers", basePath: "/answers", policy: { ...AUTH_UNIT, ...STRIP } },
  { name: "slow", basePath: "/slow", backend: `${FIXTURE_ORIGIN}/slow`, policy: { ...AUTH_UNIT, ...STRIP, timeoutMs: 60 } },
  { name: "gone", basePath: "/gone", backend: FIXTURE_DEAD, policy: { ...AUTH_UNIT, ...STRIP } },
  { name: "fleet", basePath: "/fleet", policy: { ...AUTH_UNIT, ...STRIP } },
];

const UPLOAD = {
  name: "upload",
  basePath: "/upload",
  subscribe: false,
  policy: { validate: { always: { contentType: ["application/octet-stream"], maxBodyBytes: 4 * 1024 * 1024 } } },
  spec: {
    openapi: "3.0.0",
    info: { title: "Upload", version: "1.0.0" },
    paths: { "/blob": { post: { responses: { "200": { description: "OK" } } } } },
  },
};

/** The fixture's name for a subscription key: a Rust test presents exactly this string. */
const fixtureKey = (name: string) => `sk_dev_fixture_${name}`;

/** The control plane's configuration as a poll that has never seen a document receives it. */
async function fullConfig(plane: TestCp) {
  const { config } = await poll(plane);
  if (!config) throw new Error("the control plane did not answer a full poll");
  return config as unknown as Record<string, unknown>;
}

describe("the fixtures the Rust gateway loads", () => {
  test("data_plane*.json and data_plane_limits.json are what this control plane produces", async () => {
    const apis: Record<string, Awaited<ReturnType<typeof publishApi>>> = {};
    for (const api of KEYED_APIS) {
      apis[api.name] = await publishApi(cp, { backendUrl: api.backend ?? FIXTURE_ORIGIN, name: api.name, basePath: api.basePath, policy: api.policy });
    }
    apis.upload = await publishApi(cp, { backendUrl: FIXTURE_ORIGIN, name: UPLOAD.name, basePath: UPLOAD.basePath, subscribe: false, policy: UPLOAD.policy, spec: UPLOAD.spec });

    const norm = new Normaliser();
    for (const api of KEYED_APIS) norm.key(apis[api.name]!.key!, fixtureKey(api.name));

    await writeFixture("data_plane", norm.document(await fullConfig(cp)));

    // Phase 1: the petstore subscription is deleted, so its key is revoked.
    await cp.call("DELETE", `/api/subscriptions/${apis.petstore!.subscriptionId}`, { cookie: apis.petstore!.clara });
    await writeFixture("data_plane_phase1", norm.document(await fullConfig(cp)));

    // Phase 2: petstore is withdrawn from dev.
    await cp.call("DELETE", `/api/resources/${apis.petstore!.resourceId}/releases?environment=dev`, { cookie: apis.petstore!.pavel });
    await writeFixture("data_plane_phase2", norm.document(await fullConfig(cp)));

    // Phase 3: the fleet API's preconditions change, and a new API is published.
    const changed = await cp.call("PUT", `/api/resources/${apis.fleet!.resourceId}/policy/units/preconditions`, {
      cookie: apis.fleet!.pavel,
      body: { value: CHECK_HEADER },
    });
    expect(changed.status).toBe(200);
    await publishApi(cp, { backendUrl: FIXTURE_ORIGIN, name: "new-api", basePath: "/new-api", subscribe: false });
    await writeFixture("data_plane_phase3", norm.document(await fullConfig(cp)));

    // A plane of its own: the body cap and Server-Timing are fleet settings, and the limits tests
    // need both, so they cannot share the plane the other tests use.
    const limits = makeCp();
    try {
      setFleetSettings(limits, { maxBodyBytes: 1024, serverTiming: true });
      for (const name of ["small", "timed"]) {
        const api = await publishApi(limits, { backendUrl: FIXTURE_ORIGIN, name, basePath: `/${name}`, policy: { ...AUTH_UNIT, ...STRIP } });
        norm.key(api.key!, fixtureKey(name));
      }
      await writeFixture("data_plane_limits", norm.document(await fullConfig(limits)));
    } finally {
      limits.close();
    }
  });
});