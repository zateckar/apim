import { canonicalJson, digestOf } from "../shared/canonical.ts";
import { hashSubscriptionKey } from "../shared/keys.ts";

/**
 * Fixtures for the Rust gateway's tests (`data-plane-rust/src/testdata/<name>.json`).
 *
 * A producer is a `*.test.ts` file that drives the real control plane, runs what it got back through
 * a {@link Normaliser}, and hands the result to {@link writeFixture}. With `UPDATE_FIXTURES=1` the
 * file is written; otherwise the producer fails unless the file already holds exactly what the
 * control plane produces now. So a fixture is never edited by hand, and a control-plane change that
 * alters a fixture shows up in the bun run that made the change, not in a Rust failure later.
 *
 * What a normaliser changes, and nothing else: control-plane ids and subscription keys, which are
 * random per run, become stable aliases; `generatedAt` is pinned. The digest is then recomputed
 * over the normalised members, the way the control plane computes it, so the document still
 * verifies. The Rust side re-seals after substituting its origin (`tests::harness::fixture`).
 */

/**
 * Where a fixture's backends point. The Rust side replaces this with its own local origin (and
 * re-seals the document) when it loads the fixture; see `tests::harness::FIXTURE_ORIGIN`. Port 1 is
 * the placeholder because nothing listens there, and 127.0.0.1 because the control plane's
 * self-egress rule denies `localhost` on every port.
 */
export const FIXTURE_ORIGIN = "http://127.0.0.1:1";

/**
 * The same placeholder for an origin the platform presents a client identity to. The control plane
 * refuses that over plain HTTP (backend-pool.ts `assertIdentityOverHttps`), so such a fixture names an
 * HTTPS origin; the Rust side substitutes its own TLS origin and trusts it through a document anchor.
 */
export const FIXTURE_TLS_ORIGIN = "https://127.0.0.1:1";

/** A backend that must be unreachable (502). The Rust side leaves it as written. */
export const FIXTURE_DEAD = "http://127.0.0.1:2";

/** The producer name every fixture records in its "out of date" message, when none is given. */
export const DEFAULT_PRODUCER = "test/data-plane.test.ts";

export const FIXTURE_DIR = new URL("../data-plane-rust/src/testdata/", import.meta.url);

/** The timestamp every normalised document carries: the epoch, so it never differs between runs. */
export const PINNED_GENERATED_AT = "1970-01-01T00:00:00.000Z";

/**
 * Writes `document` as the fixture `name`, in canonical JSON with a trailing newline (the form the
 * Rust side reads with `include_str!`). Under `UPDATE_FIXTURES=1` it writes; otherwise it throws
 * unless the file on disk is byte-identical, with the command that rewrites it.
 */
export async function writeFixture(name: string, document: unknown, producer = DEFAULT_PRODUCER): Promise<void> {
  const text = `${canonicalJson(document)}\n`;
  const path = new URL(`${name}.json`, FIXTURE_DIR);
  if (process.env.UPDATE_FIXTURES === "1") {
    await Bun.write(path, text);
    return;
  }
  // A checkout with `core.autocrlf` hands the file back with CRLF; git stores it with LF, so that is
  // the same fixture and is compared as one.
  const onDisk = (await Bun.file(path).exists())
    ? (await Bun.file(path).text()).replace(/\r\n/g, "\n")
    : null;
  if (onDisk !== text) {
    throw new Error(
      `data-plane-rust/src/testdata/${name}.json is ${onDisk === null ? "missing" : "out of date"}: ` +
        `run UPDATE_FIXTURES=1 bun test ${producer}`,
    );
  }
}

/**
 * Writes a compiled artifact exactly as the control plane serves it (`GET /api/gateway/artifacts/:digest`),
 * byte for byte: the gateway checks the digest of what it downloads, so nothing is re-serialised here.
 * Under `UPDATE_FIXTURES=1` it writes; otherwise it throws unless the file on disk is identical.
 */
export async function writeArtifact(name: string, text: string, producer = DEFAULT_PRODUCER): Promise<void> {
  const path = new URL(`${name}.json`, FIXTURE_DIR);
  if (process.env.UPDATE_FIXTURES === "1") {
    await Bun.write(path, text);
    return;
  }
  const onDisk = (await Bun.file(path).exists()) ? (await Bun.file(path).text()).replace(/\r\n/g, "\n") : null;
  if (onDisk !== text) {
    throw new Error(
      `data-plane-rust/src/testdata/${name}.json is ${onDisk === null ? "missing" : "out of date"}: ` +
        `run UPDATE_FIXTURES=1 bun test ${producer}`,
    );
  }
}

/** Reads a fixture the Rust side wrote (`poll_report*.json`), for the replay tests. */
export async function readFixture(name: string): Promise<unknown> {
  return JSON.parse(await Bun.file(new URL(`${name}.json`, FIXTURE_DIR)).text());
}

function compareNames(a: unknown, b: unknown): number {
  const name = (value: unknown) => String((value as { subscriptionName?: unknown }).subscriptionName ?? "");
  const [left, right] = [name(a), name(b)];
  return left < right ? -1 : left > right ? 1 : 0;
}

/** `res_k3f9…`: a control-plane id is a prefix, an underscore and ten characters of `[0-9a-z]`. */
const ID = /^([a-z]+)_[0-9a-z]{10}$/;

/**
 * Makes one producer's documents stable against each other. Use one normaliser for everything a
 * producer writes, so an id that appears in two fixtures gets the same alias in both.
 */
export class Normaliser {
  private readonly ids = new Map<string, string>();
  private readonly keyHashes = new Map<string, string>();

  /**
   * A subscription key the control plane minted, and the fixture's name for it. The hash the control
   * plane stores becomes the hash of the fixture name, so a Rust test can present `fixture` and be
   * authorised by the document exactly as a real caller would be.
   */
  key(minted: string, fixture: string): string {
    this.keyHashes.set(hashSubscriptionKey(minted), hashSubscriptionKey(fixture));
    return fixture;
  }

  /** The alias for a control-plane id: the first one seen is `<prefix>_0000000001`, and so on. */
  id(real: string): string {
    const known = this.ids.get(real);
    if (known) return known;
    const prefix = ID.exec(real)?.[1] ?? "id";
    const alias = `${prefix}_${String(this.ids.size + 1).padStart(10, "0")}`;
    this.ids.set(real, alias);
    return alias;
  }

  /**
   * A document, normalised and re-digested. The input is not modified.
   *
   * The control plane lists subscriptions in the order of their random ids, which changes every run
   * and would change every alias with it. Their names are unique and stable, so they are listed by
   * name here instead; nothing in the gateway depends on the order of a subscription list.
   */
  document<T extends Record<string, unknown>>(document: T): T {
    const { digest: _digest, generatedAt: _generatedAt, ...rest } = structuredClone(document);
    const body: Record<string, unknown> = { ...rest };
    if (Array.isArray(body.subscriptions)) {
      body.subscriptions = [...body.subscriptions].sort((a, b) => compareNames(a, b));
    }
    const walked = this.walk(body) as Record<string, unknown>;
    return { ...walked, digest: digestOf(walked), generatedAt: PINNED_GENERATED_AT } as unknown as T;
  }

  private walk(value: unknown): unknown {
    if (typeof value === "string") {
      if (ID.test(value)) return this.id(value);
      return this.keyHashes.get(value) ?? value;
    }
    if (Array.isArray(value)) return value.map((item) => this.walk(item));
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.walk(item)]));
    }
    return value;
  }
}

/**
 * Writes the compiled artifacts `document` refers to, by digest, as `<name>.json`: the bytes the control
 * plane serves at `/api/gateway/artifacts/<digest>`, held as the text it served. A gateway fetches each by
 * its digest and refuses bytes that do not hash to it, so the text is never re-encoded. Read by
 * `tests::harness::artifacts` on the Rust side.
 */
export async function writeArtifacts(
  name: string,
  document: unknown,
  fetchArtifact: (digest: string) => Promise<Response>,
  producer = DEFAULT_PRODUCER,
): Promise<void> {
  const served: Record<string, string> = {};
  for (const route of (document as { routes: { artifacts: { digest: string }[] }[] }).routes) {
    for (const artifact of route.artifacts) {
      const response = await fetchArtifact(artifact.digest);
      if (response.status !== 200) throw new Error(`artifact ${artifact.digest}: ${response.status}`);
      served[artifact.digest] = await response.text();
    }
  }
  await writeFixture(name, served, producer);
}

/**
 * Writes the bytes of a compiled bundle exactly as the control plane stores them. Its digest is the
 * hash of these bytes, so there is no trailing newline and no re-encoding: the Rust side includes the
 * file as it is and checks it against the digest its document names. Compared byte for byte unless
 * `UPDATE_FIXTURES=1`, like {@link writeFixture}.
 */
export async function writeArtifactFixture(name: string, bytes: string, producer = DEFAULT_PRODUCER): Promise<void> {
  const path = new URL(`${name}.json`, FIXTURE_DIR);
  if (process.env.UPDATE_FIXTURES === "1") {
    await Bun.write(path, bytes);
    return;
  }
  const onDisk = (await Bun.file(path).exists()) ? (await Bun.file(path).text()).replace(/\r\n/g, "\n") : null;
  if (onDisk !== bytes) {
    throw new Error(
      `data-plane-rust/src/testdata/${name}.json is ${onDisk === null ? "missing" : "out of date"}: ` +
        `run UPDATE_FIXTURES=1 bun test ${producer}`,
    );
  }
}
