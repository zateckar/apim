/**
 * bun migration/migrate.ts export | plan | apply | import-keys | verify
 *
 * README.md is the runbook. Everything it writes goes under `.data/apim-migration/`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { apply, type ApplyResult, Portal } from "./apply.ts";
import { Arm } from "./azure.ts";
import { exportSnapshot, type Secrets, type Snapshot } from "./export.ts";
import { importKeys, type KeyImport } from "./keys.ts";
import { buildPlan, ingressRewrites, type Plan, readDecisions, report, undecided } from "./plan.ts";
import { probe } from "./verify.ts";

const HELP = `bun migration/migrate.ts <command>

  export       read API Management        --service <resource id> [--secrets]        AZURE_ACCESS_TOKEN
  plan         decide what to create      writes plan.json, report.md and rewrites.conf
  apply        create it                  --portal <url> [--write] [--strict] [--certificates <dir>]
                                          [--fake-backend <url>] [--refresh-secrets]
  import-keys  carry the keys over        --db <file> --kek <file> [--write]    with the control plane stopped
  verify       compare and try the keys   --portal <url> [--gateway <url>] [--fake-backend <url>]

  --data <dir>        where the files are             (.data/apim-migration/dev)
  --decisions <file>  what somebody decided           (.data/apim-migration/dev/decisions.json)

  apply and verify sign in as PORTAL_USER with PORTAL_PASSWORD. Without a password they use the
  development sign-in of a local stack. PORTAL_PUBLIC_URL is PUBLIC_URL, when --portal is another address.
`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    service: { type: "string" },
    secrets: { type: "boolean" },
    portal: { type: "string" },
    gateway: { type: "string" },
    write: { type: "boolean" },
    strict: { type: "boolean" },
    certificates: { type: "string" },
    "fake-backend": { type: "string" },
    "refresh-secrets": { type: "boolean" },
    db: { type: "string" },
    kek: { type: "string" },
    data: { type: "string", default: ".data/apim-migration/dev" },
    decisions: { type: "string", default: ".data/apim-migration/dev/decisions.json" },
  },
});

const path = (name: string) => join(values.data!, name);
const log = (line: string) => console.log(line);

/** Written beside and renamed, so an interrupted export never leaves half a snapshot under the real name. */
function save(name: string, content: unknown) {
  mkdirSync(dirname(path(name)), { recursive: true });
  writeFileSync(`${path(name)}.partial`, typeof content === "string" ? content : JSON.stringify(content, null, 2), { mode: 0o600 });
  renameSync(`${path(name)}.partial`, path(name));
}
function load<T>(name: string, from: string): T {
  if (!existsSync(path(name))) throw new Error(`${path(name)} does not exist; run ${from} first`);
  return JSON.parse(readFileSync(path(name), "utf8")) as T;
}
function need(name: "service" | "portal" | "db" | "kek"): string {
  const value = values[name];
  if (!value) throw new Error(`--${name} is required`);
  return value;
}
const secrets = () => (existsSync(path("secrets.json")) ? load<Secrets>("secrets.json", "export --secrets") : null);
const portal = () =>
  Portal.signIn({
    url: need("portal").replace(/\/+$/, ""),
    publicUrl: process.env.PORTAL_PUBLIC_URL,
    user: process.env.PORTAL_USER ?? "alice",
    password: process.env.PORTAL_PASSWORD,
  });

const decisions = () => readDecisions(JSON.parse(readFileSync(values.decisions!, "utf8")));

/** The snapshot with the contracts somebody wrote by hand in place of the exported ones. */
function source(): Snapshot {
  const snapshot = load<Snapshot>("snapshot.json", "export");
  for (const [id, { definition }] of Object.entries(decisions().apis)) {
    const api = snapshot.apis.find((item) => item.id === id);
    if (api && definition) api.definition = readFileSync(join(dirname(values.decisions!), definition), "utf8");
  }
  return snapshot;
}

/** A plan made from another snapshot than the one on disk would be applied against the wrong definitions. */
function currentPlan(snapshot: Snapshot): Plan {
  const plan = load<Plan>("plan.json", "plan");
  if (plan.source.takenAt !== snapshot.takenAt) throw new Error("the plan is older than the snapshot; run plan again");
  return plan;
}

function print(result: ApplyResult, write: boolean) {
  for (const item of result.created) log(`${write ? "created" : "would create"} ${item}`);
  for (const item of result.updated) log(`${write ? "updated" : "would update"} ${item}`);
  for (const item of result.failed) log(`FAILED ${item}`);
  log(`${result.created.length} created, ${result.updated.length} updated, ${result.unchanged} unchanged, ${result.failed.length} failed${write ? "" : " (nothing was written)"}`);
}

const commands: Record<string, () => Promise<number>> = {
  async export() {
    const token = process.env.AZURE_ACCESS_TOKEN;
    if (!token) throw new Error("AZURE_ACCESS_TOKEN is not set (az account get-access-token --query accessToken -o tsv)");
    const arm = new Arm({ service: need("service"), token });
    const { snapshot, secrets } = await exportSnapshot(arm, { secrets: values.secrets, log });
    if (secrets) save("secrets.json", secrets);
    save("snapshot.json", snapshot);
    for (const problem of snapshot.problems) log(`could not read ${problem}`);
    log(`${path("snapshot.json")}: ${snapshot.apis.length} APIs, ${snapshot.problems.length} problems, ${arm.calls} calls`);
    return snapshot.problems.length ? 2 : 0;
  },

  async plan() {
    const plan = buildPlan(source(), decisions());
    save("plan.json", plan);
    save("report.md", report(plan));
    save("rewrites.conf", ingressRewrites(plan));
    const count = (items: Array<{ ready: boolean; skip?: string }>) => `${items.filter((item) => item.ready).length} of ${items.filter((item) => !item.skip).length} ready`;
    log(`APIs ${count(plan.apis)}, subscriptions ${count(plan.subscriptions)}, ${plan.notes.length} notes`);
    log(path("report.md"));
    return 0;
  },

  async apply() {
    const snapshot = source();
    const plan = currentPlan(snapshot);
    const open = undecided(plan);
    if (values.strict && (open.length || plan.notes.length)) throw new Error(`--strict: ${open.length} objects wait for a decision and there are ${plan.notes.length} notes; see ${path("report.md")}`);
    if (values.strict && values["fake-backend"]) throw new Error("--strict and --fake-backend do not go together");
    const result = await apply(await portal(), plan, {
      write: values.write === true,
      snapshot,
      secrets: secrets(),
      certificates: values.certificates,
      fakeBackend: values["fake-backend"],
      refreshSecrets: values["refresh-secrets"],
      log,
    });
    print(result, values.write === true);
    if (open.length) log(`${open.length} objects were left out because they wait for a decision; see ${path("report.md")}`);
    return result.failed.length ? 1 : 0;
  },

  async "import-keys"() {
    const plan = currentPlan(load<Snapshot>("snapshot.json", "export"));
    const held = secrets();
    if (!held) throw new Error("the snapshot has no keys; run export with --secrets");
    const keys = plan.subscriptions
      .filter((item) => item.ready && item.approved)
      .map((item): KeyImport => ({
        source: item.source,
        product: item.productName,
        applicationId: item.applicationId,
        environment: plan.environment,
        primary: held.subscriptions[item.source]?.primary ?? "",
        secondary: held.subscriptions[item.source]?.secondary,
      }));
    const result = await importKeys({ dbPath: need("db"), kekPath: need("kek") }, keys, { dryRun: values.write !== true });
    log(`${result.imported} subscriptions ${values.write ? "were given" : "would be given"} their old keys, ${result.unchanged} already have them`);
    return 0;
  },

  async verify() {
    const snapshot = source();
    const plan = currentPlan(snapshot);
    const result = await apply(await portal(), plan, { write: false, snapshot, secrets: secrets(), certificates: values.certificates, fakeBackend: values["fake-backend"] });
    print(result, false);
    let bad = result.created.length + result.updated.length + result.failed.length;
    if (values.gateway) {
      const held = secrets();
      if (!held) throw new Error("trying the keys needs secrets.json; run export with --secrets");
      const probes = await probe(plan, held, values.gateway);
      for (const item of probes.failed) log(`FAILED ${item}`);
      log(`keys: ${probes.passed} answers as expected, ${probes.failed.length} not; ${probes.untested.length} APIs cannot be tried this way: ${probes.untested.join(", ") || "none"}`);
      bad += probes.failed.length;
    }
    return bad ? 1 : 0;
  },
};

const command = commands[positionals[0] ?? ""];
if (!command) {
  console.log(HELP);
  process.exit(positionals.length ? 1 : 0);
}
try {
  process.exit(await command());
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
