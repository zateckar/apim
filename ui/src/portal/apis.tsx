import { nameError, versionError, httpUrlError, NAME_PATTERN, NAME_HINT, VERSION_HINT } from "../lib/form-validation";
import { EMPTY_CATALOGUE, PolicyForm, type CredentialCatalogue } from "./PolicyForm";
import { AppliedRules, overruledByUnit, RuleChangeDialog, unitTitleOf, type RuleAnswer, type RuleChange } from "./global-rules";
import { PlaygroundPanel } from "../views/PlaygroundPanel";
import { LogsPanel } from "../views/LogsPanel";
import { RevisionsPanel } from "../views/RevisionsPanel";
import { useEffect, useState, useId } from "react";
import { EditorView } from "@codemirror/view";
import type { Session } from "../App";
import {
  ApiError,
  api,
  type CertificateRow,
  type CredentialRow,
  type EditorAnswer,
  type Locality,
  type OperationView,
} from "../api";
import {
  ReadNotice,
  WorkspaceTabs,
  WorkspaceEnvironmentSlot,
  Action,
  RefreshButton,
  EmptyState,
  ChoiceField,
  TextField,
  Field,
  Link,
  Modal,
  Notice,
  OperationList,
  Panel,
  Skeleton,
  StatusChip,
  Term,
  envLabel,
  go,
  useAction,
  useAsync,
  useLeaveGuard,
  usePageTitle,
  whenLeaving,
  Stepper,
  replaceAddress,
} from "../components";
import { ALLOWED, type Permission } from "../lib/capabilities";
import { aResourceNoun, canOpenApplication, publishAddress, resourceAddress, resourceNoun, workspaceAddress } from "../lib/routes";
import { lifecycleChip } from "../lib/status";
import { KindBadge } from "./components/KindBadge";
import { parse } from "yaml";
import { yaml } from "@codemirror/lang-yaml";
import { command } from "./client";
import { useInventoryPage } from "./InventoryPages";
import { Subscriptions } from "./processes";
import { parseWsdl } from "./lib/wsdl";
import { OperationsCard, SkillsCard, SoapOperationsCard, ToolsCard } from "./components/OperationsCard";
import { DefinitionDiagnostics } from "./components/DefinitionDiagnostics";
import { CodeEditor } from "./components/CodeEditor";
import { MarkdownEditor } from "./components/MarkdownEditor";
import { MAX_POOL_SIZE, MAX_WEIGHT } from "../../../shared/backend";
import { DOMAINS, findDomain, publishedPath } from "../../../shared/domains";
import { GatewayPicker } from "./gateway-picker";
import { PromoteDialog } from "./promotion";

export { GatewayPicker } from "./gateway-picker";


interface PoolEntry {
  url: string;
  weight?: number;
}

/** What `POST /api/publish` takes from the publish wizard (`PublishInput` in operations.ts, as the wizard sends it). */
interface PublishBody {
  applicationId: string;
  name: string;
  kind: string;
  apiVersion: string;
  description: string;
  docsUrl: string | null;
  backendUrl: string;
  domain: string;
  subdomain: string | null;
  basePath: string;
  gateways: string[];
  discoverUrl?: string;
  specUrl?: string;
  spec?: unknown;
}

/** The answer to a write that starts an operation: the operation, which names the API it changes. */
interface OperationAnswer {
  resourceId: string;
}

/** What `POST /api/resources/:id/configure` takes from the workspace's Save (`PublishInput`, as Save sends it). */
interface ConfigureBody {
  environment: string;
  description: string;
  docsUrl: string;
  domain: string;
  subdomain: string | null;
  basePath: string;
  gateways: string[];
  clientCertRef?: string | null;
  pool?: PoolEntry[];
  rule?: string;
  policy?: unknown;
  spec?: unknown;
}

/**
 * The description row. Not a `<Field>`, because `Field` is a `<label>` and a label wrapping the
 * editor's toolbar would forward every button press to the textarea as a second activation. The
 * markup is otherwise the same, so the row lines up with the fields above and below it.
 */
function DescriptionField({
  value,
  onChange,
  rows,
  disabled,
  optional,
}: {
  value: string;
  onChange: (next: string) => void;
  rows?: number;
  disabled?: boolean;
  optional?: boolean;
}) {
  return (
    <div className="native-field">
      <span className="lbl">Description{optional && " (optional)"}</span>
      <MarkdownEditor
        value={value}
        onChange={onChange}
        rows={rows}
        disabled={disabled}
        ariaLabel="Description"
        placeholder="What it is for, who should call it, what it is not."
      />
    </div>
  );
}

/**
 * Domain and sub-domain, which is where this thing sits in the catalogue **and** the first segment
 * of its address. A closed list rather than a text box: a free-text domain is a domain nobody can
 * browse by, and the same string typed two ways splits one part of the estate into two.
 */
export function DomainPicker({
  domain,
  subdomain,
  onChange,
  disabled,
}: {
  domain: string;
  subdomain: string;
  onChange: (next: { domain: string; subdomain: string }) => void;
  disabled?: boolean;
}) {
  const found = findDomain(domain);
  return (
    <div className="taxonomy-fields" role="group" aria-label="Catalog location">
      <Field label="Domain">
        <select
          required
          disabled={disabled}
          value={domain}
          // Choosing a domain clears the sub-domain: keeping it would leave a pair the taxonomy
          // does not contain, which the control plane refuses at save time rather than here.
          onChange={(e) => onChange({ domain: e.target.value, subdomain: "" })}
        >
          <option value="">— Select domain —</option>
          {DOMAINS.map((d) => (
            <option key={d.name} value={d.name}>
              {d.name}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Sub-domain (optional)" hint={found ? `Options belong to ${found.name}. Changing the domain clears this choice.` : undefined}>
        <select
          disabled={disabled || !found || found.subdomains.length === 0}
          value={subdomain}
          onChange={(e) => onChange({ domain, subdomain: e.target.value })}
        >
          {!found ? (
            <option value="">Select a domain first</option>
          ) : found.subdomains.length === 0 ? (
            <option value="">No sub-domains available for {found.name}</option>
          ) : (
            <>
              <option value="">— None —</option>
              {found.subdomains.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </>
          )}
        </select>
      </Field>
    </div>
  );
}

/**
 * The next free identifier in the `v<n>` series, which is what almost every version here is. An API
 * versioned some other way falls back to a suffix rather than to a guess that collides.
 */
export function nextVersion(existing: string[]): string {
  const numbers = existing.map(value => /^v([1-9][0-9]{0,30})$/.exec(value)?.[1])
    .filter((value): value is string => value !== undefined).map(value => BigInt(value));
  const largest = numbers.reduce((max, value) => value > max ? value : max, 0n);
  const next = `v${largest + 1n}`;
  if (!versionError(next)) return next;
  let available = 1n;
  while (numbers.includes(available)) available++;
  return `v${available}`;
}

/**
 * Why this identifier cannot be published, or `null`.
 *
 * The control plane refuses a duplicate too — `API name and version already exist` — but only after
 * the request, by which point the dialog has closed on its way to a resource that was never created.
 * The screen this dialog replaced checked in the browser and disabled its own control; the check
 * went with the screen when it was deleted, and nobody noticed because that screen was unreachable.
 *
 * Case-insensitively: two versions of one API that differ only by case are one version to anybody
 * reading the published address, where the version is a path segment.
 */
export function versionRefusal(
  name: string,
  identifier: string,
  existing: string[],
): string | null {
  const wanted = identifier.trim().toLowerCase();
  // An empty box is not a refusal — the input is `required`, and saying "pick another" about
  // nothing is an error message for a mistake nobody has made yet.
  if (!wanted) return null;
  const clash = existing.find((value) => value.trim().toLowerCase() === wanted);
  if (clash === undefined) return versionError(identifier);
  return (
    `${name} already has a version called ${clash}. Its versions are ${existing.join(", ")} — and ` +
    `two that differ only by case would be one version to anybody reading the address.`
  );
}

/** A sibling version needs its own path, since two versions serve at the same time. */
export function versionedPath(basePath: string, current: string, next: string): string {
  const trimmed = basePath.replace(/\/+$/, "");
  if (trimmed.endsWith(`/${current}`))
    return `${trimmed.slice(0, -current.length - 1)}/${next}`;
  return `${trimmed}/${next}`;
}

/**
 * Publishing, in three questions rather than one screen of eighteen fields.
 *
 * The order is the order the answers depend on each other: what this thing *is* decides its
 * address, the address is what the definition is served under, and only then is there somewhere to
 * send the traffic. A single long form let somebody paste a definition and choose a backend before
 * they had decided what the API was called, and then re-do both when the name changed the path.
 *
 * The third step was "Route and sell", and the compound name was the honest description of a step
 * that did two unrelated things. The selling half is gone: an API sold on its own gets its own
 * product without being asked, and bundling several into one is the Products screen's job, for the
 * minority who want it. What is left is one word.
 *
 * A step is reachable only when every step before it is answered, and the reason a step is not
 * reachable is on the screen rather than in a disabled button's tooltip. Going *back* is always
 * allowed — nothing is submitted until the last step.
 */
const PUBLISH_STEPS = [
  { key: "identify", label: "Identify" },
  { key: "define", label: "Define" },
  { key: "route", label: "Route" },
] as const;

export function Publish({ session: s }: { session: Session }) {
  const requestedKind = new URLSearchParams(location.search).get("kind");
  const fixedKind = requestedKind === "mcp" || requestedKind === "a2a" ? requestedKind : null;
  const noun = fixedKind === "mcp" ? "MCP server" : fixedKind === "a2a" ? "A2A agent" : "API";
  const [step, setStep] = useState(0);
  const w = useAction();
  const [kind, setKind] = useState(
      fixedKind ?? (requestedKind === "soap" ? "soap" : "rest"),
    ),
    [name, setName] = useState(""),
    [apiVersion, setApiVersion] = useState("v1"),
    [description, setDescription] = useState(""),
    [docsUrl, setDocsUrl] = useState(""),
    [backendUrl, setBackend] = useState(""),
    [domain, setDomain] = useState(""),
    [subdomain, setSubdomain] = useState(""),
    [source, setSource] = useState("text"),
    [url, setUrl] = useState(""),
    [spec, setSpec] = useState("");
  // What the wizard's copy calls the thing, from the kind chosen on the first step rather than the
  // address: "API definition" under an MCP server read as a mistake.
  const kindNoun = kind === "mcp" ? "MCP server" : kind === "a2a" ? "A2A agent" : "API";
  const first = s.meta.chain[0]!;
  const localities = s.meta.environments.find((e) => e.environment === first)?.localities ?? [];
  // Everything the environment has, until somebody narrows it: publishing on every gateway is
  // what a one-gateway estate does anyway, and it is what somebody who has not thought about
  // localities means.
  const [gateways, setGateways] = useState<string[] | null>(null);
  const selected = gateways ?? localities.map((l) => l.name);

  // The address the wizard lands on once it has published, set rather than navigated to from the
  // submit handler: the leave guard below is still registered in that handler, so navigating from
  // it asked "leave without saving?" about the API that had just been saved.
  const [published, setPublished] = useState<string | null>(null);
  const started = Boolean(
    name.trim() || description.trim() || docsUrl.trim() || backendUrl.trim() || domain ||
      spec.trim() || url.trim(),
  );
  useLeaveGuard(started && published === null, `the ${noun} you were publishing`);
  useEffect(() => {
    if (published === null) return;
    s.setEnvironment(s.meta.chain[0]!);
    // Under the list the kind belongs to, so the sidebar and the trail say MCP Servers or A2A
    // Agents after publishing one, the way opening it from its list does.
    go(resourceAddress({ id: published, kind }, s.application));
  }, [published]);
  // The route's title is "Publish an API"; the wizard also publishes the other two kinds.
  usePageTitle(fixedKind ? `Publish ${aResourceNoun(fixedKind)}` : null);

  const candidate = new URLSearchParams({ application: s.application, candidate: name.trim(), limit: "1" }).toString();
  const resources = useAsync(
    () => nameError(name) ? Promise.resolve({ items: [] }) :
      api.get<{ items: { id: string; name: string; kind: string; kafkaTopic?: string; applicationId: string }[] }>("/api/resources?" + candidate),
    [name, candidate],
    candidate,
  );
  const duplicate = resources.data?.items.find(resource => resource.applicationId === s.application && resource.name.toLowerCase() === name.trim().toLowerCase());
  const nameProblem = nameError(name) ?? (duplicate ? `This application already has ${name}. Open its workspace to edit it or create a new version.` : null);
  const versionProblem = versionError(apiVersion);

  /** What is still missing from a step, in one sentence, or `null` when it is answered. */
  function missing(at: number): string | null {
    if (at === 0) {
      // Which field, and not its rule: that is the hint under the field already (ui-review D23).
      if (nameError(name)) return name ? "A valid name." : "A name.";
      if (duplicate) return "A name this application does not use yet.";
      if (versionProblem) return apiVersion ? "A valid version." : "A version.";
      if (resources.loading) return "Checking existing names…";
      if (resources.error) return "Reload the existing names before continuing.";
      if (!domain) return "A domain. It is the first segment of the address and how the catalog is browsed.";
      return null;
    }
    if (at === 1) {
      if (source === "url" && httpUrlError(url)) return "Definition URL: " + httpUrlError(url);
      if (httpUrlError(docsUrl, true)) return "Documentation link: " + httpUrlError(docsUrl, true);
      if (source !== "url" && !spec.trim()) return "A definition — paste one, or upload a file.";
      return null;
    }
    if (httpUrlError(backendUrl)) return `Backend URL: ${httpUrlError(backendUrl)}`;
    if (selected.length === 0) return "At least one gateway to answer on.";
    return null;
  }
  // The furthest step whose predecessors are all answered. Everything past it is disabled rather
  // than hidden, so the shape of what is being asked is visible from the first screen.
  const reachable = PUBLISH_STEPS.findIndex((_, at) => missing(at) !== null);
  const furthest = reachable === -1 ? PUBLISH_STEPS.length - 1 : reachable;
  const at = Math.min(step, furthest);
  const last = PUBLISH_STEPS.length - 1;
  const blocked = missing(at);
  const definition = kind === "soap" ? "WSDL" : kind === "rest" ? "OpenAPI or Swagger" :
    kind === "mcp" ? "MCP manifest" : "Agent card";

  return (
    // No panel title: it said "Publish API to DEV" under the page's "Publish an API"; the stage is
    // on the last step's button (ui-review D7).
    <Panel className="publish-flow">
      <Stepper
        steps={PUBLISH_STEPS.map((entry) => entry.label)}
        current={at}
        furthest={furthest}
        onSelect={setStep}
      />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (blocked || w.busy) return;
          // Enter on any step but the last advances rather than publishing: a form that submits
          // from the middle is how somebody publishes an API they had not finished describing.
          if (at !== last) {
            if (!blocked) setStep(at + 1);
            return;
          }
          void w.run(async () => {
            const body: PublishBody = {
              applicationId: s.application,
              name,
              kind,
              apiVersion,
              description,
              docsUrl: docsUrl.trim() || null,
              backendUrl,
              domain,
              subdomain: subdomain || null,
              // Derived, never typed: the same function the control plane validates against, so
              // what the preview above the button says is what the gateway will answer on.
              basePath: publishedPath({ domain, subdomain, name, apiVersion }),
              gateways: selected,
            };
            if (source === "url")
              body[
                kind === "mcp" || kind === "a2a" ? "discoverUrl" : "specUrl"
              ] = url;
            else body.spec = kind === "soap" ? spec : parse(spec);
            const result = await command<OperationAnswer>("/api/publish", body);
            setPublished(result.resourceId);
          });
        }}
      >
        <Notice kind="error">{w.error}</Notice>

        {at === 0 && (
          <>
            <div className="publish-identity">
              <TextField label={`${noun} name`} value={name} onChange={setName} required pattern={NAME_PATTERN}
                hint={NAME_HINT} error={name ? nameProblem : null} maxLength={61} />
              <div className="publish-short-fields">
                {fixedKind ? <div className="native-field"><span className="lbl">Type</span><KindBadge kind={fixedKind} /></div> :
                  <ChoiceField label="Type" value={kind} onChange={setKind} options={[{value: "rest", label: "REST"}, {value: "soap", label: "SOAP"}]} />}
                <TextField label="Version" value={apiVersion} onChange={setApiVersion} required pattern="v[1-9][0-9]{0,30}"
                  hint={VERSION_HINT} error={apiVersion ? versionProblem : null} maxLength={32} />
              </div>
            </div>
            {duplicate && <p><Link to={resourceAddress(duplicate, s.application)}>Open {duplicate.name} workspace →</Link></p>}
            <ReadNotice read={resources} />
            <DomainPicker domain={domain} subdomain={subdomain} onChange={(next) => { setDomain(next.domain); setSubdomain(next.subdomain); }} />
            {!nameProblem && !versionProblem && domain && (
              <Field label="Public path">
                <code>{publishedPath({ domain, subdomain, name, apiVersion })}</code>
              </Field>
            )}
            <p className="muted">Full URLs appear after you choose gateways in the Route step.</p>
          </>
        )}

        {at === 1 && (
          <>
            <ChoiceField label="Definition source" value={source} onChange={setSource}
              options={[{value: "text", label: "Upload or paste"}, {value: "url", label: "Import from URL"}]} />
            {source === "url" ? (
              <Field
                label={
                  kind === "mcp" || kind === "a2a"
                    ? "Discovery URL"
                    : "Definition URL"
                }
              >
                <input
                  type="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                />
              </Field>
            ) : (
              <>
                {/* Labelled on screen, not only for a screen reader: a bare "Choose file" did not
                    say what file, or that pasting below is the alternative. */}
                <Field label="Upload a file" hint={`${definition}. Or paste it below.`}>
                  <input
                    type="file"
                    accept=".json,.yaml,.yml,.xml,.wsdl"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) void w.run(async () => setSpec(await file.text()));
                    }}
                  />
                </Field>
                <CodeEditor
                  aria-label={`${kindNoun} definition`}
                  value={spec}
                  extensions={[yaml()]}
                  minHeight="260px"
                  onChange={setSpec}
                />
                {/* The same checks the workspace runs, on the step where the document is chosen.
                    They are not a gate here — the wizard's own `missing()` decides that — because
                    a publisher fixing an upstream document should be able to see every problem at
                    once rather than one refusal per attempt. */}
                <DefinitionDiagnostics source={spec} kind={kind} onFix={setSpec} />
              </>
            )}
            <DescriptionField
              value={description}
              onChange={setDescription}
              rows={6}
              optional
            />
            <Field label="Documentation link">
              <input
                type="url"
                placeholder="https://wiki.example/teams/…"
                value={docsUrl}
                onChange={(e) => setDocsUrl(e.target.value)}
              />
              <span className="hint">
                One page a consumer can open for the rest of the story. Optional, and changeable
                later.
              </span>
            </Field>
          </>
        )}

        {at === 2 && (
          <>
            <div className="native-form-grid">
              <Field label={`${envLabel(first)} backend URL`}>
                <input
                  type="url"
                  value={backendUrl}
                  onChange={(e) => setBackend(e.target.value)}
                />
              </Field>
            </div>
            {/* Said rather than asked. Consumers still subscribe to products and never to an API,
                but the product for an API sold on its own is a bundle of one and the answer people
                typed was the API's name — so it is made, named after the API, and only a publisher
                who genuinely wants to bundle has anything to do. */}
            {/* One line, not four sentences about a default (ui-review D5). */}
            <p className="muted">
              Consumers will subscribe through a new <Term name="product">product</Term>, <strong>{name || "…"}</strong>;
              bundle it with others on <Link to={`/${s.application}/products`}>Products</Link>.
            </p>
            <GatewayPicker
              admin={s.user.isAdmin}
              localities={localities}
              selected={selected}
              environment={first}
              path={
                domain ? publishedPath({ domain, subdomain, name: name || "api", apiVersion }) : "/…"
              }
              onChange={setGateways}
            />
          </>
        )}

        {/* The reason the next step is out of reach, as a sentence, on the screen. A disabled
            button whose reason lives in a `title` is a button nobody can read on a phone. */}
        {blocked && <p className="muted">Still needed: {blocked}</p>}

        <div className="native-actions">
          {at > 0 && (
            <button type="button" className="btn" onClick={() => setStep(at - 1)}>
              Back
            </button>
          )}
          {at < last ? (
            <button type="submit" className="btn primary" disabled={Boolean(blocked)}>
              Next: {PUBLISH_STEPS[at + 1]!.label}
            </button>
          ) : (
            <button
              type="submit"
              className="btn primary"
              disabled={w.busy || !s.application || Boolean(blocked)}
            >
              {w.busy ? "Publishing…" : `Publish to ${envLabel(first)}`}
            </button>
          )}
          {at === last && (
            <span className="muted">
              Deployment runs automatically. Progress appears in Activity.
            </span>
          )}
        </div>
      </form>
    </Panel>
  );
}
export function Editor({
  id,
  tab,
  session: s,
  operations,
  operationsLoading,
  reloadOperations,
  tick,
  unprefixed,
}: {
  id: string;
  /** The panel to open on, from `/apis/:id/:tab`. `?tab=` is read when the address carries none. */
  tab?: string;
  session: Session;
  operations: OperationView[] | null;
  operationsLoading: boolean;
  reloadOperations: () => void;
  tick: number;
  /** The address named no application — `/apis/:id`, as Trust, Telemetry and Global policy write. */
  unprefixed?: boolean;
}) {
  const data = useAsync(
    () =>
      api.get<EditorAnswer>(`/api/resources/${id}/editor?environment=${s.environment}`),
    [id, s.environment],
    `${id}:${s.environment}`,
  );
  // An unprefixed link resolves under whichever application happened to be selected, so an
  // administrator following one from Trust or Telemetry got the API under the wrong application —
  // the wrong picker, the wrong sidebar, the wrong trail. Once the owner is known, the address is
  // corrected to the owner's, when the reader can open that application. A consumer's own
  // `/:application/apis/:id` for an API it subscribes to is left alone: that one is deliberate.
  const owner: string | undefined = data.data?.resource.applicationId;
  useEffect(() => {
    if (!unprefixed || !owner || owner === s.application) return;
    if (!canOpenApplication(s, owner)) return;
    replaceAddress(`/${owner}${location.pathname}${location.search}`);
  }, [unprefixed, owner]);
  // A Kafka topic's HTTP proxy has one page, its own (kafka-rest-proxy, "The proxy's own page"): a
  // link to it as an API — from the catalog, an attention row, an old bookmark — lands there.
  const kafkaTopic: string | null = data.data?.resource.kafkaTopic ?? null;
  useEffect(() => {
    if (!kafkaTopic || !owner || location.pathname.includes("/kafka-proxy/")) return;
    const base = resourceAddress({ id, kafkaTopic }, unprefixed && canOpenApplication(s, owner) ? owner : s.application);
    replaceAddress(`${base}${tab ? `/${encodeURIComponent(tab)}` : ""}${location.search}`);
  }, [kafkaTopic, owner]);
  // An MCP server or A2A agent reached by a `/apis/:id` link — Trust, Telemetry, an attention row,
  // a bookmark — moves under its own listing, so the sidebar and the trail name the list it is in.
  // Declared after the prefix correction so it reads the address that one left.
  const kind: string | undefined = data.data?.resource.kind;
  const missing = !data.data && data.cause instanceof ApiError && data.cause.status === 404;
  useEffect(() => {
    if (!kind || kafkaTopic) return;
    const corrected = workspaceAddress(location.pathname, id, kind);
    if (corrected) replaceAddress(`${corrected}${location.search}`);
  }, [kind, owner]);
  // The state every other object has. A raw 404 with Try again offered the one thing that cannot help.
  if (missing)
    return (
      <EmptyState
        title="There is no such resource"
        detail="It may have been deleted, or the address is incomplete."
        action={<Link className="btn primary" to="/catalog">Open the Catalog</Link>}
      />
    );
  return (
    <>
      <ReadNotice read={data} />
      {data.data ? (
        <EditorForm
          key={`${id}:${s.environment}:${data.data.resource.etag}`}
          data={data.data}
          session={s}
          tab={tab}
          refresh={data.reload}
          operations={operations?.filter((o) => o.resourceId === id) ?? null}
          operationsLoading={operationsLoading}
          reloadOperations={reloadOperations}
          tick={tick}
        />
      ) : data.error ? null : (
        // Not an empty state — nothing is empty, the request has not answered yet. A skeleton the
        // size of what is coming keeps the page from jumping when it does.
        <Skeleton rows={6} />
      )}
    </>
  );
}
/**
 * The workspace's own `canEdit` boolean, as the `Permission` the shared panels take.
 *
 * The two shapes exist because the workspace reads a resource view that already collapsed the
 * capability list into a flag and a sentence, while `lib/capabilities` is the vocabulary every
 * other screen speaks. Converting here rather than re-deriving keeps one source for the reason.
 */
function editPermission(d: EditorAnswer): Permission {
  return d.resource.canEdit
    ? ALLOWED
    : { enabled: false, reason: d.resource.editReason ?? "Only the owning application may change this." };
}

/**
 * The workspace's panels, in reading order. Also the allowlist an asked-for tab is checked against.
 * The predecessor's order (api-edit-properties), with revisions beside history.
 */
const EDITOR_TABS = [
  "definition",
  "properties",
  "logs",
  "subscriptions",
  "policies",
  "revisions",
  "history",
  "playground",
];

/**
 * What the control plane calls a panel, in the attention rows it writes: `/apis/:id/policy` for a
 * policy that will not compile, `/apis/:id/routing` for an API with no route, `/apis/:id/publish`
 * for one with no backend. Those names are older than this workspace and name a *problem* rather
 * than a panel, so they are translated here rather than renamed at the source — a stored href is
 * somebody's open tab.
 */
const ASKED_FOR: Record<string, string> = {
  policy: "policies",
  routing: "properties",
  publish: "properties",
  // "Try it from here instead" at the end of the subscribe wizard, which is the playground.
  try: "playground",
};

/**
 * A Kafka topic's HTTP proxy's panels, as the predecessor portal's proxy page has them (kafka-rest-
 * proxy, "The proxy's own page"): Definition, Overview, Logs, Policies, Subscriptions — Overview
 * first. No playground, revisions or history: a proxy is unversioned and has no release flow of its
 * own. Overview is `properties` underneath, so a stored `/apis/:id/routing` still lands on it.
 */
const PROXY_TABS = ["definition", "properties", "logs", "policies", "subscriptions"];

/**
 * The policy units a proxy's Add picker offers: the predecessor's curated proxy set, in our
 * vocabulary — certificate validation, JWT validation, rate limit, IP filter, request headers and
 * CORS. Its seventh, the backend client certificate, is the topic's here and is changed on the
 * topic. Units already in the document are kept on the page as cards whatever they are, so nothing a
 * proxy carries is ever shown as unrecognised.
 */
export const KAFKA_PROXY_UNITS = ["auth.mtls", "auth.jwt", "rateLimit", "ipAllow", "headers.request", "cors"];

export function proxyUnitOffer<T extends { key: string }>(units: readonly T[], policy: string): T[] {
  let present: string[] = [];
  try {
    present = Object.keys(JSON.parse(policy) as Record<string, unknown>);
  } catch {}
  const keep = new Set([...KAFKA_PROXY_UNITS, ...present]);
  return units.filter((unit) => keep.has(unit.key));
}

/**
 * The panel an address asks for, or the first one. A tab nobody has is ignored, never left blank. A
 * proxy opens on Overview, as the predecessor's proxy page does.
 */
export function editorTab(asked: string | null | undefined, proxy = false): string {
  const tabs = proxy ? PROXY_TABS : EDITOR_TABS;
  const fallback = proxy ? "properties" : "definition";
  if (!asked) return fallback;
  const named = ASKED_FOR[asked] ?? asked;
  return tabs.includes(named) ? named : fallback;
}

/**
 * The definition as a person should read it.
 *
 * A normalised OpenAPI document is stored minified, so the editor opened on one very long line —
 * a 700-character wall with a single line number beside it, in a pane tall enough for forty lines.
 * Nothing was wrong with the editor; it had never been given anything to indent.
 *
 * Only strict JSON is reformatted. A YAML definition is left exactly as its author wrote it,
 * because re-emitting YAML restyles quoting, key order and block scalars, and "we tidied your file"
 * is not a thing a viewer should do. Anything that does not parse is returned untouched so a
 * malformed definition can still be seen and repaired.
 */
export function prettyDefinition(text: string, kind: string): string {
  if (kind === "soap" || !text.trim().startsWith("{")) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/**
 * Whether the definition in the editor differs from the stored one **as a document**.
 *
 * This used to be `spec !== d.definition`, which made every save that followed a reformat — now
 * every save at all, since the editor indents on open — upload the definition again and cut a new
 * revision that said nothing. Whitespace is not a change to an API.
 */
export function definitionChanged(edited: string, stored: string, kind: string): boolean {
  if (kind === "soap") return edited.trim() !== (stored ?? "").trim();
  try {
    return JSON.stringify(parse(edited)) !== JSON.stringify(parse(stored ?? ""));
  } catch {
    // Unparseable on either side: fall back to the text, so a broken edit still counts as one.
    return edited !== stored;
  }
}

/** What each workspace tab is called on screen — in the tab strip, and wherever Save names one. */
const TAB_LABEL: Record<string, string> = {
  definition: "Definition",
  properties: "Properties",
  policies: "Policies",
  subscriptions: "Subscriptions",
  playground: "Playground",
  logs: "Logs",
  revisions: "Revisions",
  history: "History",
};

/**
 * A tab's name as its strip shows it. A proxy's properties tab is "Overview", and Save, the
 * save-blocked bar and the leave-with-unsaved-changes prompt said "Properties" for the same tab
 * (ui-review, Kafka proxy).
 */
export function workspaceTabLabel(tab: string, proxy = false): string {
  return proxy && tab === "properties" ? "Overview" : TAB_LABEL[tab]!;
}

/** "Definition", "Definition and Properties", "Definition, Properties and Policies". */
function listOf(words: string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/**
 * Everything the workspace's one Save writes, as the editor holds it. The same shape describes what
 * was stored, so "what changed" is a comparison of two of these rather than a check written once
 * per field in the save handler and again in every place that needs to know.
 */
export interface WorkspaceEdits {
  description: string;
  docsUrl: string;
  domain: string;
  subdomain: string;
  pool: PoolEntry[];
  rule: string;
  gateways: string[];
  policy: string;
  certificate: string;
  spec: string;
}

/** The pool as the configure endpoint takes it: blank rows dropped, a weight only where it means something. */
export function poolBody(pool: PoolEntry[], rule: string): PoolEntry[] {
  return pool
    .filter((entry) => entry.url.trim())
    .map((entry) => ({
      url: entry.url.trim(),
      ...(rule === "round-robin" && entry.weight && entry.weight !== 1
        ? { weight: Number(entry.weight) }
        : {}),
    }));
}

/** Two policy documents are the same policy when they parse to the same thing; whitespace is not a change. */
function samePolicy(a: string, b: string): boolean {
  try {
    return JSON.stringify(JSON.parse(a)) === JSON.stringify(JSON.parse(b));
  } catch {
    return a === b;
  }
}

/**
 * The tabs holding edits Save has not written yet, in tab order.
 *
 * Save is one button for three tabs, so without this a reader who changed a backend, wandered to
 * Policies and pressed Save could not tell what they were about to deploy — and one who navigated
 * away lost an edit on a tab they were no longer looking at, without being asked. The tab strip
 * marks each of these, the leave guard names them, and the promotion dialog warns about them.
 */
export function dirtyTabs(edited: WorkspaceEdits, stored: WorkspaceEdits, kind: string): string[] {
  const tabs: string[] = [];
  if (definitionChanged(edited.spec, stored.spec, kind)) tabs.push("definition");
  const sameGateways = [...edited.gateways].sort().join("\n") === [...stored.gateways].sort().join("\n");
  if (
    edited.description !== stored.description ||
    edited.docsUrl.trim() !== stored.docsUrl.trim() ||
    edited.domain !== stored.domain ||
    edited.subdomain !== stored.subdomain ||
    edited.rule !== stored.rule ||
    JSON.stringify(poolBody(edited.pool, edited.rule)) !== JSON.stringify(poolBody(stored.pool, stored.rule)) ||
    !sameGateways
  )
    tabs.push("properties");
  if (!samePolicy(edited.policy, stored.policy) || edited.certificate !== stored.certificate)
    tabs.push("policies");
  return tabs;
}

export interface SaveBlocker {
  /** The tab the problem is on, so Save can offer to open it. */
  tab: string;
  reason: string;
}

/**
 * What stops Save, and on which tab.
 *
 * The workspace's Save is shared by Definition, Properties and Policies, and it used to be disabled
 * by a missing domain whichever of the three the reader was on — while an unparseable policy or
 * definition was not checked at all, and failed inside the save handler as a JSON error that did
 * not say where. Each problem is named here with the tab it lives on, and Save lists them where the
 * button is, with a way to the ones that are somewhere else.
 */
export function saveBlockers(input: {
  domain: string;
  docsUrl: string;
  pool: PoolEntry[];
  policy: string;
  spec: string;
  kind: string;
  definitionChanged: boolean;
}): SaveBlocker[] {
  const blockers: SaveBlocker[] = [];
  // Only an edited definition: an unchanged one is not sent, so it cannot fail the save.
  if (input.definitionChanged && input.kind !== "soap") {
    let parsed: unknown = null;
    try {
      parsed = parse(input.spec);
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined)
      blockers.push({ tab: "definition", reason: "The definition does not parse as JSON or YAML." });
    else if (parsed === null || typeof parsed !== "object")
      blockers.push({ tab: "definition", reason: "The definition is empty." });
  }
  if (!input.domain)
    blockers.push({
      tab: "properties",
      reason: "Choose a domain. It is the first segment of the address.",
    });
  const docs = httpUrlError(input.docsUrl, true);
  if (docs) blockers.push({ tab: "properties", reason: `Documentation link: ${docs}` });
  input.pool.forEach((entry, index) => {
    const problem = entry.url.trim() ? httpUrlError(entry.url.trim()) : null;
    if (problem) blockers.push({ tab: "properties", reason: `Backend ${index + 1}: ${problem}` });
  });
  let policy: unknown = null;
  try {
    policy = JSON.parse(input.policy);
  } catch {
    policy = undefined;
  }
  if (policy === undefined || policy === null || typeof policy !== "object" || Array.isArray(policy))
    blockers.push({
      tab: "policies",
      reason: "The policy under Advanced settings is not a valid JSON object.",
    });
  return blockers;
}

/**
 * The move a save would make to the published address, or `null` when it makes none.
 *
 * The properties tab used to warn about a move whenever the API had no stored domain — including
 * before one was chosen, when it announced a move from `/checkout/v2` to `/checkout/v2` — and said
 * nothing at all when an API that already had a domain was moved to another. The warning is about
 * the address, so it is decided by the address.
 */
export function addressMove(
  stored: string | null | undefined,
  next: string | null | undefined,
): { from: string; to: string } | null {
  const from = (stored ?? "").replace(/\/+$/, "");
  const to = (next ?? "").replace(/\/+$/, "");
  if (!from || !to || from === to) return null;
  return { from, to };
}

/** What was stored, in the shape the editor holds it. */
function storedEdits(d: EditorAnswer, localities: Locality[]): WorkspaceEdits {
  return {
    description: d.resource.description ?? "",
    docsUrl: d.resource.docsUrl ?? "",
    domain: d.resource.domain ?? "",
    subdomain: d.resource.subdomain ?? "",
    pool: (d.settings?.backend?.pool ?? []).map((entry: PoolEntry) => ({ ...entry })),
    rule: (d.settings?.backend?.pool?.length ?? 0) < 2 ? "failover" : d.settings?.backend?.rule ?? "failover",
    // Where it answers today. Falling back to every gateway rather than to none: a row published
    // before an environment could hold more than one is on all of them, and an empty list here
    // would read as "on nothing" and refuse the next save.
    gateways: (d.settings?.gateways ?? []).length
      ? [...(d.settings?.gateways ?? [])]
      : localities.map((l) => l.name),
    policy: JSON.stringify(d.settings?.policy ?? {}, null, 2),
    certificate: d.settings?.backend?.clientCertRef ?? "",
    spec: d.definition ?? "",
  };
}

function EditorForm({
  data: d,
  session: s,
  tab: asked,
  refresh,
  operations,
  operationsLoading,
  reloadOperations,
  tick,
}: {
  data: EditorAnswer;
  session: Session;
  tab?: string;
  refresh: () => void;
  operations: OperationView[] | null;
  operationsLoading: boolean;
  reloadOperations: () => void;
  tick: number;
}) {
  const tabId = useId();
  const ENV = envLabel(s.environment);
  // The link in the chain before this one, which is where an unpublished API is promoted from.
  // `null` at the head of the chain, where there is nothing before it and the answer is to publish.
  // A proxy is not promoted at all — each stage's is created on that stage's topic — so it has no
  // stage to come from, and its not-published state sends the reader to the topic instead.
  const previousEnvironment = d.resource.kafkaTopic
    ? null
    : (s.meta.chain[s.meta.chain.indexOf(s.environment) - 1] ?? null);
  const environmentMeta = s.meta.environments.find(
    (e) => e.environment === s.environment,
  );
  const localities = environmentMeta?.localities ?? [];
  const [stored] = useState(() => storedEdits(d, localities));
  /**
   * A Kafka topic's HTTP proxy gets the predecessor's proxy page (kafka-rest-proxy, "The proxy's own
   * page"): its own panels, no version or promotion, the Kafka stages to switch between, and — when
   * the topic's certificate is gone — nothing but the reason it cannot produce.
   */
  const proxy = Boolean(d.resource.kafkaTopic);
  // What this resource is called in a sentence: the workspace said "this API" to MCP servers, A2A
  // agents and proxies alike (ui-review, "wrong noun"; hygiene.test.ts holds it).
  const thing = resourceNoun(d.resource.kind, proxy);
  /** The server withheld the backends and the policy (api-edit-properties, "hidden from a non-owner"). */
  const hidden = Boolean(d.published && d.settings?.redacted);
  const certificateLock = proxy && d.published && d.kafka && !d.kafka.certificateValid;
  const tabs = certificateLock ? ["properties"] : proxy ? PROXY_TABS : EDITOR_TABS;
  const tabLabel = (t: string) => workspaceTabLabel(t, proxy);
  const w = useAction(),
    // How a link lands on the right panel: the dashboard's traffic table opens the Logs tab, an
    // attention row opens Policies. The address may name it as a segment — `/apis/:id/policy`,
    // which is what the control plane writes — or as `?tab=`, which is what the screens here write.
    [chosenTab, setTab] = useState(() =>
      editorTab(asked ?? new URLSearchParams(location.search).get("tab"), proxy),
    ),
    [description, setDescription] = useState(stored.description),
    [docsUrl, setDocsUrl] = useState(stored.docsUrl),
    [pool, setPool] = useState<PoolEntry[]>(() =>
      stored.pool.length ? stored.pool.map((entry) => ({ ...entry })) : [{ url: "" }],
    ),
    [selectedRule, setRule] = useState<string>(stored.rule),
    [domain, setDomain] = useState<string>(stored.domain),
    [subdomain, setSubdomain] = useState<string>(stored.subdomain),
    [spec, setSpec] = useState(() => prettyDefinition(d.definition ?? "", d.resource.kind)),
    [policy, setPolicy] = useState(stored.policy),
    [promote, setPromote] = useState(false),
    [version, setVersion] = useState(false),
    [ruleChange, setRuleChange] = useState<RuleChange | null>(null),
    [certificate, setCertificate] = useState(stored.certificate),
    [gateways, setGateways] = useState<string[]>(() => [...stored.gateways]);
  // While the certificate lock holds, Overview is the only panel, whatever was asked for.
  const tab = tabs.includes(chosenTab) ? chosenTab : tabs[0]!;
  // The shell's heading names the object, not the kind of screen: two workspaces open in two tabs
  // were both "API workspace", and the version is half of which API it is.
  usePageTitle(proxy ? d.resource.kafkaTopic : `${d.resource.name} ${d.resource.apiVersion}`);
  const certificates = useAsync(
    () =>
      d.resource.canEdit
        ? api.get<{ items: CertificateRow[] }>(
            `/api/certificates?environment=${s.environment}`,
          )
        : Promise.resolve({ items: [] }),
    [s.environment, d.resource.canEdit],
    `${s.environment}:${d.resource.canEdit}`,
  );
  /**
   * What the policy form's reference pickers are drawn from. Fetched here rather than inside the
   * form because the form is also rendered on the global-policy screen, which has no application
   * to own a credential — and a component that fetched for itself would have to invent one.
   */
  const credentials = useAsync(
    () =>
      d.resource.canEdit
        ? api.get<{ items: CredentialRow[]; registered: CredentialCatalogue["registered"] }>(
            `/api/credentials?environment=${s.environment}`,
          )
        : Promise.resolve({ items: [], registered: EMPTY_CATALOGUE.registered }),
    [s.environment, d.resource.canEdit],
    `${s.environment}:${d.resource.canEdit}`,
  );
  const catalogue: CredentialCatalogue = {
    applicationId: d.resource.applicationId,
    own: (credentials.data?.items ?? []).filter(
      (row) => row.applicationId === d.resource.applicationId,
    ),
    registered: credentials.data?.registered ?? EMPTY_CATALOGUE.registered,
  };
  const next = s.meta.chain[s.meta.chain.indexOf(s.environment) + 1];
  const first = s.meta.chain[0]!;
  const versions: EditorAnswer["versions"] = d.versions ?? [];
  const lifecycle = versions.find((v) => v.id === d.resource.id)?.lifecycle;
  /**
   * The address, derived from the taxonomy rather than typed, and always ending in the version —
   * the same shape every other API has, so a consumer reading the URL knows which contract they
   * are on.
   */
  // A proxy's address is derived from its topic, not its domain, and stays where the portal put it.
  const basePath = proxy
    ? (d.settings?.basePath ?? "")
    : domain
    ? publishedPath({
        domain,
        subdomain,
        name: d.resource.name,
        apiVersion: d.resource.apiVersion,
      })
    : (d.settings?.basePath ?? "");
  const move = domain && !proxy ? addressMove(d.settings?.basePath, basePath) : null;
  /** Load balancing and the breaker need somewhere to fail over to. */
  const members = pool.filter((entry) => entry.url.trim()).length;
  const canBalance = members >= 2;
  const rule = canBalance ? selectedRule : "failover";
  const edits: WorkspaceEdits = {
    description, docsUrl, domain, subdomain, pool, rule, gateways, policy, certificate, spec,
  };
  const dirty = dirtyTabs(edits, stored, d.resource.kind);
  const definitionEdited = dirty.includes("definition");
  const blockers = saveBlockers({
    domain, docsUrl, pool, policy, spec, kind: d.resource.kind, definitionChanged: definitionEdited,
  });
  const dirtyNames = listOf(dirty.map((t) => tabLabel(t).toLowerCase()));
  useLeaveGuard(
    dirty.length > 0,
    `the ${dirtyNames} of ${d.resource.name} ${d.resource.apiVersion} in ${ENV}`,
  );
  // Membership in both applications does not make the picker name both of them.
  const ownerShown = s.application !== d.resource.applicationId && !d.resource.editReason;
  const promotePermission: Permission = !d.published
      ? { enabled: false, reason: `Not published in ${ENV}` }
      : ALLOWED;
  const versionPermission: Permission =
    s.environment !== first
      ? { enabled: false, reason: `New versions start in ${envLabel(first)}` }
      : promotePermission;
  const saveTab = ["definition", "properties", "policies"].includes(tab);
  const canSave =
    d.resource.canEdit && d.published && blockers.length === 0 && dirty.length > 0;
  let doc: unknown = null;
  try {
    doc = parse(spec);
  } catch {}

  function save() {
    void w.run(async () => {
      const body: ConfigureBody = {
        environment: s.environment,
        description,
        // `""` is how the link is taken off — absent would mean "the form does not
        // carry this field", which is what the definition and policy tabs mean.
        docsUrl: docsUrl.trim(),
        domain,
        subdomain: subdomain || null,
        basePath,
        gateways,
      };
      if (certificate !== stored.certificate) body.clientCertRef = certificate || null;
      const nextPool = poolBody(pool, rule);
      if (
        JSON.stringify(nextPool) !== JSON.stringify(poolBody(stored.pool, stored.rule)) ||
        rule !== stored.rule
      ) {
        body.pool = nextPool;
        body.rule = rule;
      }
      if (!samePolicy(policy, stored.policy)) body.policy = JSON.parse(policy);
      if (definitionEdited) body.spec = d.resource.kind === "soap" ? spec : parse(spec);
      await command(`/api/resources/${d.resource.id}/configure`, body, d.resource.etag);
      refresh();
    });
  }

  /**
   * The Kafka topic this API is generated from (kafka-rest-proxy). Its definition, backend and
   * certificate follow the topic and the shared proxy, and the server refuses an edit to any of
   * them, so the workspace says so where each would be edited rather than letting a Save find out.
   */
  const generatedFrom: string | null = d.resource.kafkaTopic ?? null;
  const kafkaTopics = `/${s.application}/kafka`;
  const hasKafkaStage = proxy && s.meta.kafkaChain.some((stage) => d.stages?.includes(stage));
  const topicPath = `${kafkaTopics}/${encodeURIComponent(generatedFrom ?? "")}`;

  const definitionPanel = (
    <Panel title="Definition">
      {generatedFrom && (
        <Notice kind="info">
          Generated from the schema of the Kafka topic <span className="mono">{generatedFrom}</span>.
          Change the schema on <Link to={kafkaTopics}>Kafka Topics</Link> and this definition follows.
        </Notice>
      )}
      <CodeEditor
        value={spec}
        extensions={[yaml(), EditorView.lineWrapping]}
        minHeight="340px"
        maxHeight="560px"
        editable={d.resource.canEdit && !!d.settings && !generatedFrom}
        onChange={setSpec}
      />
      {/* Under the editor, so the text being judged is the text on screen, and in the same
          column, so a diagnostic and the line it is about are never in different halves. */}
      <DefinitionDiagnostics
        source={spec}
        kind={d.resource.kind}
        onFix={d.resource.canEdit && !generatedFrom ? setSpec : undefined}
      />
    </Panel>
  );

  if (d.resource.kafkaTopic && !s.meta.kafkaChain.includes(s.environment)) {
    const stage = s.meta.kafkaChain.find((env) => d.stages?.includes(env)) ?? s.meta.kafkaChain[0]!;
    return (
      <div className="api-workspace">
        <div className="workspace-head"><KindBadge kind="kproxy" /></div>
        <EmptyState
          title={`Kafka has no ${ENV}`}
          detail="Open a Kafka stage to see this proxy’s publication."
          action={<button className="btn primary" onClick={() => s.setEnvironment(stage)}>Open {envLabel(stage)}</button>}
        />
      </div>
    );
  }
  return (
    <div className="api-workspace">
      {/* The head is the API's identity and the acts that move it between environments and
          versions. It is not a card: the shell's heading already names the API, and the panel
          that used to carry the name again held every tab's own panels inside it — a box around
          boxes, which the consistency pass removed. */}
      {proxy ? (
        <div className="workspace-head">
          <div className="workspace-identity">
            <p className="workspace-summary">
              {ownerShown && <>{s.applicationName(d.resource.applicationId)} · </>}<KindBadge kind="kproxy" />
              {/* Absent, the panel below says so beside the action (ui-review D22). */}
              {d.published && <>{" "}· <StatusChip chip={{ label: "Published", tone: "live", title: `published in ${ENV}` }} /></>}
            </p>
          </div>
          {/* Where a normal API's version and Promote sit: the Kafka stages, each one the proxy is
              in, and Refresh. A proxy is unversioned and is made per stage from that stage's topic,
              so there is nothing to promote from here (kafka-rest-proxy, "The proxy's own page"). */}
          <div className="native-actions">
            {d.published && <WorkspaceEnvironmentSlot stages={d.stages} />}
            <RefreshButton onClick={refresh} />
          </div>
        </div>
      ) : (
      <div className="workspace-head">
        <div className="workspace-identity">
          <p className="workspace-summary">
            {ownerShown && <>{s.applicationName(d.resource.applicationId)} ·{" "}</>}
            <KindBadge kind={d.resource.kind} /> ·{" "}
            {d.resource.domain
              ? `${d.resource.domain}${d.resource.subdomain ? ` / ${d.resource.subdomain}` : ""}`
              : "No domain yet"}{" "}
            · Products: {d.products.map((p) => p.name).join(", ") || "None"}
            {lifecycle && lifecycleChip(lifecycle) && (
              <>
                {" "}
                <StatusChip chip={lifecycleChip(lifecycle)} />
              </>
            )}
          </p>
        </div>
        <div className="native-actions">
          {/* The documentation link, where somebody looking at the API is: the description says
              what it is, this is the rest of the story. Absent rather than disabled — unlike the
              controls beside it there is nothing to explain, the owner simply has not set one. */}
          {d.resource.docsUrl && (
            <a
              className="btn"
              href={d.resource.docsUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              Documentation ↗
            </a>
          )}
          {/* Beside "New version", because switching version and making one are the same kind
              of act — moving between siblings of the thing on screen. */}
          {versions.length > 1 && (
            <label className="workspace-version">
              <span className="lbl">Version</span>
              <select
                aria-label="Version"
                value={d.resource.id}
                onChange={(e) => go(resourceAddress({ id: e.target.value, kind: d.resource.kind }, s.application))}
              >
                {versions.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.apiVersion}
                    {v.lifecycle === "active" ? "" : ` (${v.lifecycle})`}
                  </option>
                ))}
              </select>
            </label>
          )}
          {/* Present and disabled rather than absent, with a short reason under each, for a reader
              who could act but not here and now. For a reader who cannot change it at all they are
              absent: the banner under the head says whose it is and why, and the two buttons said
              "Read-only" twice beside it (ui-review D4; finding 8's "the only answer this workspace
              gave" is the banner now). */}
          {d.resource.canEdit && (
            <Action permission={versionPermission} busy={w.busy} onClick={() => setVersion(true)}>
              New version
            </Action>
          )}
          {next && d.resource.canEdit && (
            <Action
              permission={promotePermission}
              busy={w.busy}
              className="primary"
              onClick={() => setPromote(true)}
            >
              Promote to {envLabel(next)}
            </Action>
          )}
        </div>
      </div>
      )}
      {d.resource.suspended && <Notice kind="warn">Suspended for inactivity. {d.resource.canEdit &&
        <Link to={"/usage?id="+encodeURIComponent(d.resource.id)}>Review usage and reactivate</Link>}</Notice>}
      {d.resource.editReason && <Notice kind="warn">{d.resource.editReason}</Notice>}
      {certificateLock && (
        <Notice kind="error">
          This proxy needs a valid client certificate to produce — without it it cannot reach the shared
          Kafka proxy and is unusable. The certificate is the topic's:{" "}
          <Link to={topicPath}>
            choose one on the topic
          </Link>
          .
        </Notice>
      )}
      <WorkspaceTabs tabs={tabs} tab={tab} tabId={tabId} label={`${thing} panels`}
        tabLabel={tabLabel} setTab={setTab} dirty={dirty} />
      <div
        role="tabpanel"
        className="workspace-panel"
        id={`${tabId}-panel`}
        aria-labelledby={`${tabId}-${tab}`}
        tabIndex={0}
      >
        <Notice kind="error">{w.error}</Notice>
        {!d.published && (
          <Panel>
            <EmptyState
              title={`Not published to ${ENV}`}
              detail={
                proxy
                  ? `A topic's HTTP proxy is created on the topic, one stage at a time.`
                  : previousEnvironment
                    ? `It reaches ${ENV} by being promoted from ${envLabel(previousEnvironment)}.`
                    : undefined
              }
              // The action is the environment it would come *from*, because "promote it" with no
              // way to reach the screen that promotes is the dead end this rule exists to stop. A
              // proxy has none: it was told "Open DEV and promote it", a stage Kafka does not have,
              // by an act a proxy does not support (ui-review, Kafka proxy).
              action={
                proxy ? (
                  <Link className="btn" to={hasKafkaStage ? topicPath : kafkaTopics}>
                    {hasKafkaStage ? "Open the topic →" : "Open Kafka Topics →"}
                  </Link>
                ) : previousEnvironment ? (
                  <button
                    className="btn"
                    onClick={() => whenLeaving(() => s.setEnvironment(previousEnvironment))}
                  >
                    Open {envLabel(previousEnvironment)} and promote it →
                  </button>
                ) : (
                  <Link className="btn" to={publishAddress(s.application, d.resource.kind)}>
                    Publish {aResourceNoun(d.resource.kind)} →
                  </Link>
                )
              }
            />
          </Panel>
        )}
        {/* Not an empty state: the API is published and answering, and what is hidden is hidden on
            purpose. Saying "nothing here" about somebody else's configuration would be a lie. */}
        {hidden && (tab === "properties" || tab === "policies") && (
          <Notice kind="info">
            Only members of {d.resource.applicationName} can see the backends and policy in {ENV}.
          </Notice>
        )}
        {tab === "definition" &&
          (["rest", "soap", "mcp", "a2a"].includes(d.resource.kind) ? (
            /* Two columns, because they are two readings of one document and the question this
               tab answers is whether they agree. Stacked, the operation list began below a
               definition that is routinely a thousand lines long. The editor is capped and
               scrolls within itself instead; the columns collapse below 1100px. Two panels side
               by side rather than one holding the other. An MCP manifest's reading is its tools
               and an agent card's is its skills (api-edit-properties, "The definition panel
               renders"); each row says whether the saved definition validates it. */
            <div className="definition-split">
              <div className="definition-source">{definitionPanel}</div>
              <div className="definition-shape">
                {d.resource.kind === "rest" ? (
                  <OperationsCard doc={doc} loading={false} validation={d.validation} edited={definitionEdited} />
                ) : d.resource.kind === "soap" ? (
                  <SoapOperationsCard
                    wsdl={parseWsdl(spec)}
                    loading={false}
                    validation={d.validation}
                    edited={definitionEdited}
                  />
                ) : d.resource.kind === "mcp" ? (
                  <ToolsCard doc={doc} validation={d.validation} edited={definitionEdited} />
                ) : (
                  <SkillsCard doc={doc} />
                )}
              </div>
            </div>
          ) : (
            definitionPanel
          ))}
        {tab === "properties" && proxy && (
          /* A proxy's Overview is the predecessor's: the topic it produces to, and the gateways it
             is published on — nothing else. Its name and address are the topic's and are in the
             head; its backend is the shared Kafka proxy (kafka-rest-proxy, "The proxy's own page"). */
          <div className="workspace-properties">
            <Panel title="Overview">
              <div className="kv-list">
                <div className="kv">
                  <span className="k">Produces to topic</span>
                  <span className="v">
                    {hasKafkaStage ? <Link to={topicPath}>{generatedFrom}</Link> : generatedFrom}
                  </span>
                </div>
              </div>
            </Panel>
            {d.published && !certificateLock && (
              <Panel title={`Gateway publication · ${ENV}`}>
                <div className="field-group">
                  <GatewayPicker
                    admin={s.user.isAdmin}
                    localities={localities}
                    selected={gateways}
                    path={basePath}
                    kafkaTopic={generatedFrom}
                    environment={s.environment}
                    disabled={!d.resource.canEdit}
                    onChange={setGateways}
                  />
                </div>
              </Panel>
            )}
          </div>
        )}
        {tab === "properties" && !proxy && (
          /* Three panels, one per question: what the catalog says about it, where calls go, and
             where it answers. Each is a topic of its own, so each is its own boundary — and none
             sits inside another, which is what the workspace's old outer card made of them. */
          <div className="workspace-properties">
            <Panel title="Catalog information">
              <div className="field-group">
                <DescriptionField
                  value={description}
                  onChange={setDescription}
                  disabled={!d.resource.canEdit}
                />
                {/* One link, not a list: the question a consumer has after the description is
                    "where do I read more", and two answers to it means one of them is stale. */}
                <Field
                  label="Documentation link"
                  hint={d.resource.canEdit ? "Once saved, it appears as Documentation at the top of this workspace and on the catalog listing. Leave it empty for no link." : undefined}
                >
                  <input
                    type="url"
                    placeholder="https://wiki.example/teams/…"
                    disabled={!d.resource.canEdit}
                    value={docsUrl}
                    onChange={(e) => setDocsUrl(e.target.value)}
                  />
                </Field>
              </div>
            </Panel>
            {!hidden && <Panel title={`Backends · ${ENV}`}>
              {generatedFrom && (
                <Notice kind="info">
                  Calls go to the shared Kafka proxy in {ENV}, presenting the topic's client
                  certificate and the portal's own key. Both follow the topic: change the certificate
                  on <Link to={kafkaTopics}>Kafka Topics</Link>.
                </Notice>
              )}
              <fieldset className="unit-form" disabled={Boolean(generatedFrom)}>
              <div className="field-group">
                {/* A pool, not a URL: one member is the ordinary case and reads as one field, and
                    the second one appears only when somebody asks for it. */}
                <div className="native-pool">
                  <span className="lbl">Where calls in {ENV} are sent</span>
                  {/* The weight column names itself once, above the rows. Each input carries an
                      `aria-label`, so a screen reader always knew what the box was for; a sighted
                      reader saw an unexplained `1` in a narrow box next to a URL. */}
                  {rule === "round-robin" && (
                    <div className="backend-row backend-row-head" aria-hidden="true">
                      <span className="hint">Address</span>
                      <span className="hint">Share</span>
                      <span />
                    </div>
                  )}
                  {pool.map((entry, index) => (
                    <div className="backend-row" key={index}>
                      <input
                        type="url"
                        aria-label={`Backend ${index + 1} URL`}
                        disabled={!d.resource.canEdit}
                        value={entry.url}
                        onChange={(e) =>
                          setPool(
                            pool.map((row, at) =>
                              at === index ? { ...row, url: e.target.value } : row,
                            ),
                          )
                        }
                      />
                      {rule === "round-robin" && (
                        <input
                          type="number"
                          min={1}
                          max={MAX_WEIGHT}
                          aria-label={`Backend ${index + 1} share of traffic`}
                          disabled={!d.resource.canEdit}
                          value={entry.weight ?? 1}
                          onChange={(e) =>
                            setPool(
                              pool.map((row, at) =>
                                at === index
                                  ? { ...row, weight: Number(e.target.value) }
                                  : row,
                              ),
                            )
                          }
                        />
                      )}
                      <button
                        type="button"
                        className="btn sm"
                        aria-label={`Remove backend ${index + 1}`}
                        disabled={!d.resource.canEdit || pool.length === 1}
                        onClick={() => setPool(pool.filter((_, at) => at !== index))}
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                  <button
                    type="button"
                    className="btn sm"
                    disabled={!d.resource.canEdit || pool.length >= MAX_POOL_SIZE}
                    onClick={() => setPool([...pool, { url: "" }])}
                  >
                    Add backend
                  </button>
                  {pool.length >= MAX_POOL_SIZE && (
                    <span className="hint">At most {MAX_POOL_SIZE} backends.</span>
                  )}
                </div>
                {/* Load balancing is a choice between backends, so it is drawn once there are two
                    (ui-review D21). It was a disabled select and a paragraph on every API with one
                    backend, which is most of them. */}
                {canBalance && <Field label="How calls are spread across the backends">
                  <select
                    disabled={!d.resource.canEdit}
                    value={rule}
                    onChange={(e) => setRule(e.target.value)}
                  >
                    <option value="failover">
                      Failover — try them in the order written
                    </option>
                    <option value="round-robin">
                      Round-robin — spread calls across them
                    </option>
                  </select>
                </Field>}
                {rule === "round-robin" ? (
                  <p className="muted">
                    Each gateway keeps its own place in the rotation, so the spread is even per
                    gateway rather than exactly even in total.
                  </p>
                ) : null}
              </div>
              </fieldset>
            </Panel>}
            <Panel title={`Published address · ${ENV}`}>
              {/* Domain, sub-domain and path are one thought — the first two *are* the third — so
                  one group holds all three, and the derived path sits with the two boxes that
                  decide it rather than under a heading of its own. */}
              <div className="field-group">
                <DomainPicker
                  domain={domain}
                  subdomain={subdomain}
                  disabled={!d.resource.canEdit}
                  onChange={(nextTaxonomy) => {
                    setDomain(nextTaxonomy.domain);
                    setSubdomain(nextTaxonomy.subdomain);
                  }}
                />
                {/* No Public path field: it was a read-only copy of the path the gateway list
                    below already shows in full, and a change to it is said by the "Saving moves it"
                    notice, from and to (ui-review D3). */}
                {!d.resource.domain && !domain && (
                  <Notice kind="warn">
                    This {thing} was published before the catalog had domains.{d.resource.canEdit &&
                      " Choose one to give it a catalog location — its address will change to match when you save."}
                  </Notice>
                )}
                {move && (
                  <Notice kind="warn">
                    Saving moves it in {ENV} from <span className="mono">{move.from}</span> to{" "}
                    <span className="mono">{move.to}</span>, so anybody calling the old address
                    has to be told.
                  </Notice>
                )}
              </div>
              <div className="field-group">
                <GatewayPicker
                  admin={s.user.isAdmin}
                  localities={localities}
                  selected={gateways}
                  path={basePath}
                  environment={s.environment}
                  disabled={!d.resource.canEdit}
                  onChange={setGateways}
                />
              </div>
            </Panel>
          </div>
        )}
        {/* Not drawn over a document the reader was not given: the editor called an API with six units
            "No policy is attached · 0 attached" to everybody outside its application (review
            2026-12-23 §M20). The notice above says who can see it. */}
        {tab === "policies" && !hidden && d.policy && (
          <AppliedRules
            policy={d.policy}
            units={s.meta.policyUnits}
            environment={s.environment}
            resourceId={d.resource.id}
            resourceName={`${d.resource.name} ${d.resource.apiVersion}`}
            isAdmin={s.user.isAdmin}
            instances={environmentMeta?.liveInstances ?? 1}
            catalogue={catalogue}
            kind={d.resource.kind}
            changed={refresh}
          />
        )}
        {tab === "policies" && !hidden && (
          <Panel title={`This ${thing}'s own policies · ${ENV}`}>
            {generatedFrom && (
              <Notice kind="info">
                Backend authentication is the portal's: it presents the portal's key to the shared Kafka
                proxy, and it is kept on every save. The client certificate is the topic's. Every other
                unit is this proxy's own.
              </Notice>
            )}
            <PolicyForm
              value={policy}
              onChange={setPolicy}
              disabled={!d.resource.canEdit || !d.published}
              units={proxy ? proxyUnitOffer(s.meta.policyUnits, policy) : s.meta.policyUnits}
              kind={d.resource.kind}
              instances={environmentMeta?.liveInstances ?? 1}
              poolSize={members}
              certificates={(certificates.data?.items ?? []).filter(
                (c) => c.applicationId === d.resource.applicationId && !c.expired,
              )}
              certificate={certificate}
              onCertificate={setCertificate}
              catalogue={catalogue}
              overruled={overruledByUnit(d.policy?.overruled ?? [], s.meta.policyUnits)}
              onMakeGlobal={
                s.user.isAdmin
                  ? (unit, value) =>
                      setRuleChange({
                        title: `Make ${unitTitleOf(s.meta.policyUnits, unit)} a global rule of ${ENV}?`,
                        apply: "Add the rule",
                        intro: <p>Every resource in {ENV} gets it, with the value on this page. This {thing} keeps its own copy.</p>,
                        send: (flags) =>
                          api.post<RuleAnswer>(`/api/policy/global/rules?environment=${s.environment}`, { unit, value, ...flags }),
                        done: "",
                      })
                  : undefined
              }
            />
            {ruleChange && (
              <RuleChangeDialog
                change={ruleChange}
                environment={s.environment}
                units={s.meta.policyUnits}
                close={() => setRuleChange(null)}
                applied={() => {
                  setRuleChange(null);
                  refresh();
                }}
              />
            )}
            <ReadNotice read={certificates} />
            <ReadNotice read={credentials} />
            <details className="workspace-advanced">
              <summary>Advanced settings</summary>
              <CodeEditor
                value={policy}
                editable={d.resource.canEdit && !!d.published}
                minHeight="280px"
                onChange={setPolicy}
              />
            </details>
          </Panel>
        )}
        {tab === "subscriptions" && (
          <Subscriptions session={s} tick={tick} resourceId={d.resource.id} />
        )}
        {tab === "playground" && (
          <div className="native-legacy">
              <PlaygroundPanel resourceId={d.resource.id} kind={d.resource.kind} environment={s.environment} />
          </div>
        )}
        {tab === "logs" && (
          <Panel title={`Request logs · ${ENV}`} className="native-legacy">
            {/* Publisher-only, and said so on the screen rather than by the tab disappearing: a
                consumer who wonders where their calls went should learn who to ask. */}
            <LogsPanel
              resourceId={d.resource.id}
              environment={s.environment}
              canRead={d.resource.canEdit}
              // Not `editReason`: that says who may *change* it, which is not why the logs are
              // hidden, and it left the empty state without a next step (ui-review, Logs).
              onTry={proxy ? undefined : () => setTab("playground")}
            />
          </Panel>
        )}
        {tab === "revisions" && (
          <div className="native-legacy">
            {/* Separate from `history` on purpose: that one is what the portal did, this one is
                what the contract promises and when the promise changed. */}
            <RevisionsPanel
              resourceId={d.resource.id}
              chain={s.meta.chain}
              environment={s.environment}
              canEdit={editPermission(d)}
              canPublish={editPermission(d)}
              onReleased={refresh}
              onOpenDefinition={() => setTab("definition")}
            />
          </div>
        )}
        {tab === "history" && (
          /* The one place deployment progress is reported. Finishing is announced by the bell
             rather than by a table somebody has to be looking at (`operation.complete`). */
          <Panel title="History">
            {/* Unlinked: every row names the resource on screen, and linked it to this page. */}
            {operationsLoading ? <Skeleton rows={3} /> : operations ? (
              <OperationList items={operations} linked={false} onChanged={reloadOperations} />
            ) : <p className="muted">Activity unavailable.</p>}
          </Panel>
        )}
        {/* No Save bar for a reader who cannot change it: a disabled Save and "Read-only — see the
            note above" said the banner's sentence a third time (ui-review D4). */}
        {saveTab && d.resource.canEdit && dirty.length > 0 && (
          <div className="workspace-save">
            {/* Every problem that stops Save, named, with the tab it is on. It used to be one
                reason at a time, and only the missing domain — a policy that was not JSON failed
                inside the save as a parse error that did not say where. */}
            {d.resource.canEdit && d.published && blockers.length > 0 && (
              <Notice kind="warn">
                Save is blocked until {blockers.length === 1 ? "this is" : "these are"} fixed:
                <ul className="save-blockers">
                  {blockers.map((blocker) => (
                    <li key={`${blocker.tab}:${blocker.reason}`}>
                      {blocker.reason}
                      {blocker.tab !== tab && (
                        <>
                          {" "}
                          <button
                            type="button"
                            className="linklike"
                            onClick={() => setTab(blocker.tab)}
                          >
                            Open {tabLabel(blocker.tab)}
                          </button>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
              </Notice>
            )}
            <div className="native-actions">
              <button className="btn primary" disabled={w.busy || !canSave} onClick={save}>
                {w.busy ? "Saving…" : "Save changes"}
              </button>
              {/* The reason a disabled Save is disabled, or what pressing it will do. */}
              <span className="muted">
                {!d.published ? (
                  `Cannot save: this ${thing} is not in ${ENV}. Publish it there first; these edits are not kept.`
                ) : blockers.length > 0 ? (
                  "Fix the problems above first."
                ) : (
                  <>
                    Saves your changes to the {dirtyNames} and deploys them to {ENV}.
                  </>
                )}
                {/* No "N changes still rolling out" here: the topbar's in-flight link says it on
                    every screen, this one included, and History lists them (ui-review D6). */}
              </span>
            </div>
          </div>
        )}
      </div>
      {version && (
        <NewVersion
          data={d}
          session={s}
          spec={prettyDefinition(d.definition ?? "", d.resource.kind)}
          unsaved={dirty.map(tabLabel)}
          close={() => setVersion(false)}
        />
      )}
      {promote && next && (
        <PromoteDialog
          resourceId={d.resource.id}
          session={s}
          to={next}
          // What it answers on here, as the preview's path until the destination has one of its
          // own — the address is derived from the taxonomy, so it is the same in every environment.
          basePath={basePath}
          unsaved={dirty.map(tabLabel)}
          newVersion={versionPermission.enabled ? () => { setPromote(false); setVersion(true); } : undefined}
          close={() => setPromote(false)}
        />
      )}
    </div>
  );
}

/**
 * A new version is a *different* API that serves at the same time as this one, so it is a dialog
 * rather than a tab: nothing here edits the version you are looking at. It starts as a copy of the
 * saved definition, backends and policies, and it needs its own path because both answer at once.
 */
function NewVersion({
  data: d,
  session: s,
  spec,
  unsaved,
  close,
}: {
  data: EditorAnswer;
  session: Session;
  spec: string;
  unsaved: string[];
  close: () => void;
}) {
  const w = useAction(),
    first = s.meta.chain[0]!;
  const [search, setSearch] = useState("");
  const page = useInventoryPage(JSON.stringify([d.resource.id, search]));
  const query = new URLSearchParams({
    application: d.resource.applicationId, lifecycle: "active", q: search, ...page.query,
  }).toString();
  type Choice = { id: string; name: string };
  const products = useAsync(
    () => api.get<{ items: Choice[]; total: number }>("/api/products?" + query),
    [query],
    query,
  );
  const existing: string[] = (d.versions ?? []).map((v) => v.apiVersion);
  // Both versions answer at once, so the new one needs its own path. With a domain that is the
  // taxonomy plus the version; without one (an API published before domains) it is the old rule.
  const pathFor = (version: string) =>
    d.resource.domain
      ? publishedPath({
          domain: d.resource.domain,
          subdomain: d.resource.subdomain,
          name: d.resource.name,
          apiVersion: version,
        })
      : versionedPath(d.settings?.basePath ?? "", d.resource.apiVersion, version);
  const [identifier, setIdentifier] = useState(() => nextVersion(existing));
  const [replacement, setReplacement] = useState<File | null>(null);
  // Derived from the identifier above, not held in state. It was a state the identifier's own
  // `onChange` wrote and a text box could then overwrite — so a path outside the API's domain
  // prefix was one keystroke away, which is the address contradicting the catalog that the
  // workspace's Public path is read-only to prevent.
  const path = pathFor(identifier);
  const [selectedProduct, setProduct] = useState<Choice | null>(
    () => d.products?.find((p: { lifecycle: string }) => p.lifecycle === "active") ?? null,
  );
  const productId = selectedProduct?.id ?? "";
  const owned = products.data?.items ?? [];
  const choices = selectedProduct && !owned.some(p => p.id === productId)
    ? [selectedProduct, ...owned] : owned;
  /** The name of the product both versions would share, or `null` when they would not. */
  const sameProduct: string | null =
    (d.products ?? []).find((p) => p.id === productId)?.name ?? null;
  const refusal = versionRefusal(d.resource.name, identifier, existing);
  return (
    <Modal title={`New version of ${d.resource.name}`} close={close}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (refusal) return;
          void w.run(async () => {
            const definition = replacement ? await replacement.text() : spec;
            if (!definition.trim()) throw new Error("Choose a non-empty definition file.");
            // Read when Publish is pressed, not when the dialog opens: a reader the settings were redacted
            // for has none, and that failure belongs to the press.
            const settings = d.settings!;
            const backend = settings.backend!;
            const result = await command<OperationAnswer>("/api/publish", {
              applicationId: d.resource.applicationId,
              name: d.resource.name,
              kind: d.resource.kind,
              apiVersion: identifier,
              sourceResourceId: d.resource.id,
              productId,
              description: d.resource.description ?? "",
              docsUrl: d.resource.docsUrl ?? null,
              host: settings.host,
              // A version is the same API in the same part of the catalog.
              domain: d.resource.domain,
              subdomain: d.resource.subdomain ?? null,
              basePath: path,
              pool: backend.pool,
              gateways: settings.gateways,
              rule: backend.rule ?? "failover",
              policy: settings.policy,
              ...(backend.clientCertRef
                ? { clientCertRef: backend.clientCertRef }
                : {}),
              spec: d.resource.kind === "soap" ? definition : parse(definition),
            });
            close();
            // One guarded step: the workspace this dialog sits on may hold unsaved edits, and
            // both the environment switch and the navigation would discard them.
            whenLeaving(() => {
              s.setEnvironment(first);
              go(resourceAddress({ id: result.resourceId, kind: d.resource.kind }, s.application));
            });
          });
        }}
      >
        <p>
          This publishes a separate {resourceNoun(d.resource.kind)} to {envLabel(first)}.{" "}
          <strong>{d.resource.apiVersion}</strong> keeps serving on its own path.
        </p>
        {unsaved.length > 0 && <Notice kind="warn">Unsaved edits on {unsaved.join(", ")} are excluded from the new version. Cancel and save them first to include them.</Notice>}
        {/* Conditional on the product chosen below, because that is what actually decides it: a
            subscription is held against a product, not against an API, so putting both versions in
            one product means one key opens both (finding 7). */}
        {sameProduct ? (
          <Notice kind="warn">
            Both versions will be in {sameProduct}, so an existing key for {d.resource.apiVersion}{" "}
            will open {identifier} too. Choose a different product below if the versions should be
            subscribed to separately.
          </Notice>
        ) : (
          <p className="muted">
            {identifier} goes into a different product, so it has its own subscriptions and an
            existing key for {d.resource.apiVersion} will not open it.
          </p>
        )}
        <ReadNotice read={products} />
        <Notice kind="error">{w.error}</Notice>
        <Field label="Version identifier">
          <input
            required
            pattern="v[1-9][0-9]{0,30}"
            aria-invalid={refusal ? true : undefined}
            value={identifier}
            onChange={(e) => setIdentifier(e.target.value)}
          />
        </Field>
        {/* Beside the field it is about rather than in the disabled button's tooltip: the reader
            has to change this box, and a reason they can only find by hovering the control they
            cannot press is a reason nobody reads. */}
        {refusal && <Notice kind="error">{refusal}</Notice>}
        {/* Kept, but as a fact rather than a field. The sentence above promises that v1 keeps
            serving on its own path, and this is the claim that makes it checkable — where the new
            version will answer, changing as the identifier is typed. */}
        <Field label="Public path" hint="Built from the catalog location and the identifier above.">
          <input readOnly value={path} aria-label="Public path" />
        </Field>
        <TextField inputId="version-product-search" label="Find a product" value={search} onChange={setSearch} />
        {search && products.data?.total === 0 && <p>No matching products. Clear the search to see all products.</p>}
        <Field label="Product">
          <select
            required
            value={productId}
            onChange={(e) => setProduct(choices.find(p => p.id === e.target.value) ?? null)}
          >
            {!productId && <option value="">Choose a product</option>}
            {choices.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </Field>
        {products.data && page.controls(products.data.total)}
        <Field label="Import definition" hint="Leave empty to copy the saved definition.">
          <input
            type="file"
            accept={d.resource.kind === "soap" ? ".wsdl,.xml" : ".json,.yaml,.yml"}
            disabled={w.busy}
            onChange={(event) => setReplacement(event.target.files?.[0] ?? null)}
          />
        </Field>
        <p className="muted">
          Carried over: the saved summary, description, tags, documentation link, icon, {envLabel(first)}{" "}
          backends, gateway selection and saved policies. Access comes from the selected product's
          subscriptions. Settings in later environments are not carried over.
        </p>
        <div className="native-actions">
          <button className="btn primary" disabled={w.busy || !productId || refusal !== null}>
            {w.busy ? "Publishing…" : `Publish ${identifier} to ${envLabel(first)}`}
          </button>
          <button type="button" className="btn" onClick={close}>
            Cancel
          </button>
          {!productId && !search && products.data?.total === 0 && (
            <span className="muted">
              {d.resource.applicationName ?? "The application"} has no active product to put it
              in. Create one on Products first.
            </span>
          )}
        </div>
      </form>
    </Modal>
  );
}
