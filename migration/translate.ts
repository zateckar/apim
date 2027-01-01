/**
 * Turns one API's APIM policies into this platform's policy units and backend.
 *
 * It recognises the statements the estate uses and nothing else. What it does not recognise becomes a
 * finding that holds that API back until somebody decides about it, because a statement dropped quietly
 * could be the one that checked who was calling. For the same reason an idiom is matched whole: a
 * certificate check with one more condition in it than the portal writes is a different check.
 */
import { createHash } from "node:crypto";
import { MAX_TIMEOUT_MS, operationUnitKey, validateDocument } from "../shared/policy.ts";
import type { Snapshot, SourceApi } from "./export.ts";
import { type Element, parsePolicy, type Section, sectionsOf } from "./policy-xml.ts";

export interface Finding {
  /** Stable across runs while the source stays the same, so that a decision about it keeps holding. */
  key: string;
  /** `decide` holds the object back until it is accepted. `review` is information. */
  level: "decide" | "review";
  where: string;
  message: string;
  /** The source statement. It can hold a secret, so it goes to the plan under `.data/` only. */
  source?: string;
}

export interface CredentialNeed {
  name: string;
  kind: "basic" | "secret";
  principal?: string;
  /** The secret, with `{{named value}}` where APIM kept it as one. Resolved when it is applied. */
  secret: string;
}

export interface Translation {
  policy: Record<string, unknown>;
  backend: { pool: Array<{ url: string; weight?: number }>; rule: "failover" | "round-robin" } | null;
  /** The APIM certificate the gateway presents to the backend. */
  certificate: string | null;
  credentials: CredentialNeed[];
  findings: Finding[];
}

export const digest = (value: string, length = 10) => createHash("sha256").update(value).digest("hex").slice(0, length);

export function finding(level: Finding["level"], code: string, where: string, message: string, source?: string): Finding {
  return { key: `${code}:${digest(`${where}\n${source ?? message}`)}`, level, where, message, ...(source ? { source } : {}) };
}

export function show(node: Element): string {
  const attrs = Object.entries(node.attrs).map(([name, value]) => ` ${name}="${value}"`).join("");
  const inner = node.text + node.children.map(show).join("");
  return inner ? `<${node.name}${attrs}>${inner}</${node.name}>` : `<${node.name}${attrs} />`;
}

// ------------------------------------------------------------------------------------- expressions

/** Splits C# at a separator that is outside every bracket and string. */
export function splitTop(source: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '"') {
      for (i++; i < source.length && source[i] !== '"'; i++) if (source[i] === "\\") i++;
    } else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (depth === 0 && source.startsWith(separator, i)) {
      parts.push(source.slice(start, i));
      i += separator.length - 1;
      start = i + 1;
    }
  }
  parts.push(source.slice(start));
  return parts.map((part) => part.trim());
}

/** Takes off brackets that go round the whole of it. */
function unwrap(source: string): string {
  let text = source.trim();
  while (text.startsWith("(") && text.endsWith(")")) {
    let depth = 0;
    let closes = -1;
    for (let i = 0; i < text.length && closes < 0; i++) {
      if (text[i] === '"') for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      if (text[i] === "(") depth++;
      if (text[i] === ")" && --depth === 0) closes = i;
    }
    if (closes !== text.length - 1) break;
    text = text.slice(1, -1).trim();
  }
  return text;
}

const TERMS: Array<[RegExp, (match: RegExpExecArray) => string]> = [
  [/^context\.Request\.Headers\.GetValueOrDefault\("([^"]+)"(?:,\s*"")?\)$/, (m) => `\${header.${m[1]}}`],
  [/^context\.Request\.(?:Original)?Url\.Query\.GetValueOrDefault\("([^"]+)"(?:,\s*"")?\)$/, (m) => `\${query.${m[1]}}`],
  [/^context\.Request\.MatchedParameters\["([^"]+)"\]$/, (m) => `\${path.${m[1]}}`],
  [/^context\.Request\.MatchedParameters\.GetValueOrDefault\("([^"]+)"(?:,\s*"")?\)$/, (m) => `\${path.${m[1]}}`],
  [/^context\.Request\.IpAddress$/, () => "${client.ip}"],
  [/^context\.RequestId$/, () => "${request.id}"],
  [/^context\.Operation\.Id$/, () => "${operation.id}"],
  [/^context\.Operation\.Method$/, () => "${operation.method}"],
  [/^context\.Operation\.UrlTemplate$/, () => "${operation.template}"],
  [/^DateTime\.UtcNow\.ToString\("[rR]"\)$/, () => "${now.rfc1123}"],
];

type Value = { text: string; secret: boolean };

const SENSITIVE = /authorization|api-?key|token|secret|password|subscription-key/i;

class Translator {
  readonly policy: Record<string, any> = {};
  readonly findings: Finding[] = [];
  readonly credentials: CredentialNeed[] = [];
  backend: Translation["backend"] = null;
  certificate: string | null = null;
  /** Variables this policy set to something a template can say, or null for one it cannot. */
  private readonly variables = new Map<string, string | null>();
  private cacheLookup: { node: Element; where: string } | null = null;
  /** The last statement that chose a backend wins, so its credentials are only read once all have run. */
  private chosen: { id: string; where: string } | null = null;

  constructor(
    private readonly api: SourceApi,
    private readonly snapshot: Snapshot,
    private readonly issuers: Record<string, string>,
    private readonly applicationId: string,
  ) {}

  decide(code: string, where: string, message: string, node?: Element) {
    this.findings.push(finding("decide", code, where, message, node && show(node)));
  }
  review(code: string, where: string, message: string, node?: Element) {
    this.findings.push(finding("review", code, where, message, node && show(node)));
  }

  // ------------------------------------------------------------------------------------- values

  /** Writes `{{name}}` out where it is not a secret. Null when a name is not known. */
  private named(text: string): Value | null {
    let secret = false;
    let missing = false;
    const out = text.replace(/\{\{([^{}]+)\}\}/g, (whole, name: string) => {
      const found = this.snapshot.namedValues[name.trim()];
      if (!found) missing = true;
      else if (found.secret || found.value === null) secret = true;
      else return found.value;
      return whole;
    });
    return missing ? null : { text: out, secret };
  }

  private expression(source: string): string | null {
    const out: string[] = [];
    for (const part of splitTop(source, "+")) {
      const term = unwrap(unwrap(part).replace(/^\(string\)\s*/, "")).replace(/\.ToString\(\)$/, "");
      const literal = /^"((?:[^"\\]|\\["\\])*)"$/.exec(term);
      if (literal) {
        if (literal[1]!.includes("${")) return null;
        out.push(literal[1]!.replace(/\\(["\\])/g, "$1"));
        continue;
      }
      const variable =
        /^context\.Variables\["([^"]+)"\]$/.exec(term) ??
        /^context\.Variables\.GetValueOrDefault<string>\("([^"]+)"(?:,\s*"")?\)$/.exec(term);
      if (variable) {
        const value = this.variables.get(variable[1]!);
        if (value == null) return null;
        out.push(value);
        continue;
      }
      const known = TERMS.map(([pattern, render]) => {
        const match = pattern.exec(term);
        return match && render(match);
      }).find(Boolean);
      if (!known) return null;
      out.push(known);
    }
    return out.join("");
  }

  /** A policy value as a template here, or null when it needs code. */
  private value(source: string): Value | null {
    const named = this.named(source.trim());
    if (!named) return null;
    const { text, secret } = named;
    if (text.startsWith("@{")) return null;
    if (text.startsWith("@(")) {
      const rendered = secret ? null : this.expression(text.slice(2, -1));
      return rendered === null ? null : { text: rendered, secret: false };
    }
    return text.includes("${") ? null : { text, secret };
  }

  /** The same credential in two APIs of one application is one credential. */
  private credential(kind: CredentialNeed["kind"], label: string, secret: string, principal?: string): string {
    const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "backend";
    const name = `${slug}-${digest(`${kind}\n${principal ?? ""}\n${secret}`, 8)}`;
    if (!this.credentials.some((other) => other.name === name)) {
      this.credentials.push({ name, kind, secret, ...(principal === undefined ? {} : { principal }) });
    }
    return `app:${this.applicationId}:${name}`;
  }

  /** Adds a unit, or says that APIM applied two where one fits. */
  private unit(name: string, value: unknown, where: string, node?: Element) {
    if (this.policy[name] !== undefined && JSON.stringify(this.policy[name]) !== JSON.stringify(value)) {
      this.decide("second", where, `a second statement for ${name}; APIM applied both and one unit fits here`, node);
    } else this.policy[name] = value;
  }

  // ------------------------------------------------------------------------------------- statements

  private setHeader(node: Element, where: string, unit: "headers.request" | "headers.response") {
    const name = node.attrs.name ?? "";
    const action = node.attrs["exists-action"] ?? "override";
    const rules = (this.policy[unit] ??= {}) as Record<string, any>;
    const lower = name.toLowerCase();
    const clean = () => {
      if (Object.keys(rules).length === 0) delete this.policy[unit];
    };
    if (action === "delete") {
      if (unit === "headers.request" && lower === this.api.keyHeader.toLowerCase()) return clean(); // taken out anyway
      if (["set", "append", "skip"].some((kind) => Object.keys(rules[kind] ?? {}).some((other) => other.toLowerCase() === lower))) {
        return this.decide("header-order", where, `${name} is set and then deleted`, node);
      }
      rules.remove = [...new Set([...(rules.remove ?? []), name])];
      return;
    }
    const values = node.children.filter((child) => child.name === "value");
    const value = values.length === 1 ? this.value(values[0]!.text) : null;
    if (!value) {
      clean();
      return this.decide("header-value", where, `the value of ${name} needs code or has several values`, node);
    }
    const kind = { override: "set", append: "append", skip: "skip" }[action];
    if (!kind) {
      clean();
      return this.decide("header-action", where, `${name}: unknown exists-action ${action}`, node);
    }
    // Policy documents are readable by everybody who may read the API; a credential is not.
    if (value.secret || (SENSITIVE.test(name) && value.text !== "" && !value.text.includes("${"))) {
      clean();
      if (unit !== "headers.request" || kind !== "set") {
        return this.decide("secret-header", where, `${name} carries a secret in a way only code can`, node);
      }
      const auth = { type: "api-key", credentialRef: this.credential("secret", name, value.text), in: "header", name };
      return this.unit("backendAuth", auth, where, node);
    }
    for (const other of ["set", "append", "skip"]) {
      const same = Object.keys(rules[other] ?? {}).find((key) => key.toLowerCase() === lower);
      if (!same) continue;
      // A later override wins outright. Every other pair depends on the order, which the units do not keep.
      if (other === "set" && kind === "set") delete rules.set[same];
      else return this.decide("header-order", where, `${name} is written more than once`, node);
    }
    rules[kind] = { ...rules[kind], [name]: value.text };
  }

  private rewrite(node: Element, where: string, into: Record<string, any>): boolean {
    if (node.name === "set-query-parameter") {
      const name = node.attrs.name ?? "";
      const action = node.attrs["exists-action"] ?? "override";
      into.query ??= {};
      if (action === "delete") {
        into.query.remove = [...(into.query.remove ?? []), name];
        return true;
      }
      const values = node.children.filter((child) => child.name === "value");
      const value = values.length === 1 ? this.value(values[0]!.text) : null;
      if (!value || value.secret || action !== "override") {
        if (value?.secret && action === "override") {
          this.unit("backendAuth", { type: "api-key", credentialRef: this.credential("secret", name, value.text), in: "query", name }, where, node);
        } else this.decide("query-parameter", where, `the query parameter ${name} needs code, or exists-action ${action}`, node);
        if (Object.keys(into.query).length === 0) delete into.query;
        return false;
      }
      into.query.set = { ...into.query.set, [name]: value.text };
      return true;
    }
    const template = this.value(node.attrs.template ?? "");
    if (!template || template.secret) {
      this.decide("rewrite", where, "the rewritten address needs code", node);
      return false;
    }
    // `${path.x}` is how a header reads a path parameter; in a path it is written `{x}`.
    const [path, query] = template.text.replace(/\$\{path\.([^}]+)\}/g, "{$1}").split("?") as [string, string | undefined];
    if (path.includes("${") || path.includes("*")) {
      this.decide("rewrite", where, "the rewritten path uses something other than the operation's own parameters", node);
      return false;
    }
    into.path = path.startsWith("/") ? path : `/${path}`;
    into.copyUnmatchedParams = node.attrs["copy-unmatched-params"] !== "false";
    if (query) {
      into.query ??= {};
      for (const pair of query.split("&")) {
        const [name, ...rest] = pair.split("=");
        into.query.set = { ...into.query.set, [name!]: rest.join("=").replace(/\$?\{(?:path\.)?([\w-]+)\}/g, "${path.$1}") };
      }
    }
    return true;
  }

  private limit(node: Element, where: string): [string, Record<string, unknown>] | null {
    const quota = node.name.startsWith("quota");
    const unit = quota ? "quota" : "rateLimit";
    const calls = Number(this.named(node.attrs.calls ?? "")?.text);
    const period = Number(this.named(node.attrs["renewal-period"] ?? "")?.text);
    const key = node.attrs["counter-key"];
    const bySubscription = key === undefined || /^@\(context\.Subscription\??\.(Id|Key|PrimaryKey)\)$/.test(key.trim());
    const others = Object.keys(node.attrs).filter((name) => !["calls", "renewal-period", "counter-key"].includes(name));
    const why = !Number.isInteger(calls) || !Number.isInteger(period)
      ? "its numbers are computed"
      : !bySubscription
        ? "it counts by something other than the subscription"
        : others.length > 0
          ? `it uses ${others.join(", ")}`
          : node.children.length > 0
            ? "it holds limits for single APIs or operations"
            : !this.api.subscriptionRequired
              ? "the API needs no key, and a limit here counts by subscription"
              : null;
    if (why) {
      this.decide("limit", where, `<${node.name}>: ${why}`, node);
      return null;
    }
    return [unit, { calls, periodSec: period, per: quota ? "fleet" : "instance", by: "subscription", scope: "route", emitHeaders: true }];
  }

  private cors(node: Element, where: string) {
    const list = (group: string, item: string) =>
      node.children.find((child) => child.name === group)?.children.filter((child) => child.name === item).map((child) => this.named(child.text)?.text ?? child.text);
    const methodsNode = node.children.find((child) => child.name === "allowed-methods");
    const methods = list("allowed-methods", "method") ?? ["GET", "POST"];
    const headers = list("allowed-headers", "header");
    const expose = list("expose-headers", "header");
    const age = methodsNode?.attrs["preflight-result-max-age"];
    this.unit("cors", {
      origins: (list("allowed-origins", "origin") ?? []).map((origin) => origin.replace(/\/+$/, "")),
      methods: methods.includes("*") ? ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] : methods.map((method) => method.toUpperCase()),
      // Left out, the gateway allows whatever headers the browser asks for, which is what `*` meant.
      ...(headers && !headers.includes("*") ? { headers } : {}),
      ...(expose && !expose.includes("*") ? { exposeHeaders: expose } : {}),
      ...(node.attrs["allow-credentials"] === "true" ? { credentials: true } : {}),
      ...(age ? { maxAgeSec: Number(age) } : {}),
    }, where, node);
    if (expose?.includes("*")) this.review("cors-expose", where, "expose-headers * has no counterpart; list the headers a browser reads", node);
  }

  private jwt(node: Element, where: string) {
    const all = (group: string, item: string) =>
      node.children.filter((child) => child.name === group).flatMap((child) => child.children.filter((leaf) => leaf.name === item)).map((leaf) => this.named(leaf.text)?.text ?? leaf.text);
    const url = node.children.find((child) => child.name === "openid-config")?.attrs.url;
    const source = url ? (this.named(url)?.text ?? url) : all("issuers", "issuer")[0];
    const issuerRef = source ? this.issuers[source] : undefined;
    const known = ["header-name", "require-scheme", "failed-validation-httpcode", "failed-validation-error-message", "require-expiration-time", "require-signed-tokens", "clock-skew"];
    const attrs = Object.keys(node.attrs).filter((name) => !known.includes(name));
    const children = node.children.map((child) => child.name).filter((name) => !["openid-config", "audiences", "issuers", "required-claims"].includes(name));
    const scopes: string[] = [];
    const claims = node.children.filter((child) => child.name === "required-claims").flatMap((child) => child.children);
    const oddClaim = claims.find((claim) => {
      if (!/^(scp|scope)$/.test(claim.attrs.name ?? "") || (claim.attrs.match ?? "all") !== "all") return true;
      scopes.push(...claim.children.map((leaf) => leaf.text));
      return false;
    });
    if (!issuerRef) {
      return this.decide("jwt-issuer", where, `the token issuer ${source ?? "(none named)"} has no entry in the decisions file's "issuers"`, node);
    }
    if (attrs.length || children.length || oddClaim || !node.attrs["header-name"] || node.attrs["require-expiration-time"] === "false" || node.attrs["require-signed-tokens"] === "false") {
      return this.decide("jwt", where, `<validate-jwt> uses ${[...attrs, ...children, oddClaim && `the claim ${oddClaim.attrs.name}`].filter(Boolean).join(", ") || "a token source or a relaxation"} that auth.jwt does not have`, node);
    }
    this.unit("auth.jwt", {
      issuerRef,
      headerName: node.attrs["header-name"],
      ...(node.attrs["require-scheme"] ? { scheme: node.attrs["require-scheme"] } : {}),
      audience: all("audiences", "audience"),
      ...(scopes.length ? { requiredScopes: scopes } : {}),
      ...(node.attrs["clock-skew"] ? { clockSkewSec: Number(node.attrs["clock-skew"]) } : {}),
      // APIM passed the token on; this gateway takes it out unless told to.
      forwardCredentials: true,
    }, where, node);
  }

  private checkHeader(node: Element, where: string) {
    const name = node.attrs.name ?? "";
    const values = node.children.filter((child) => child.name === "value").map((child) => this.named(child.text));
    const status = Number(node.attrs["failed-check-httpcode"] ?? 401);
    if (values.some((value) => value === null || value.text.startsWith("@")) || (values.length > 0 && node.attrs["ignore-case"] === "true")) {
      return this.decide("check-header", where, `the check on ${name} is computed or ignores case`, node);
    }
    const secret = values.some((value) => value!.secret) || (SENSITIVE.test(name) && values.length > 0);
    if (secret && values.length > 1) return this.decide("check-header", where, `${name} is compared with several secrets`, node);
    const check = values.length === 0
      ? { present: true }
      : secret
        ? { credentialRef: this.credential("secret", name, values[0]!.text) }
        : values.length === 1
          ? { equals: values[0]!.text }
          : { pattern: `^(${values.map((value) => value!.text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("|")})$` };
    const rule = { requireHeader: { name, ...check }, deny: { status, reason: node.attrs["failed-check-error-message"] || "Forbidden" } };
    this.policy.preconditions = [...(this.policy.preconditions ?? []), rule];
  }

  private ipFilter(node: Element, where: string) {
    if (node.attrs.action !== "allow") return this.decide("ip-filter", where, "the gateway has an allowlist and no list of refused addresses", node);
    const ranges = node.children.flatMap((child) => {
      const text = this.named(child.text)?.text ?? child.text;
      return child.name === "address" ? [text.includes("/") ? text : `${text}/32`] : cidrs(child.attrs.from ?? "", child.attrs.to ?? "");
    });
    this.unit("ipAllow", ranges, where, node);
  }

  private clientCertificate(node: Element, where: string) {
    const identities = node.children.find((child) => child.name === "identities")?.children ?? [];
    const issuers = identities.map((identity) => identity.attrs["issuer-subject"]);
    const cns = identities.map((identity) => identity.attrs["common-name"]);
    const odd = identities.some((identity) => Object.keys(identity.attrs).some((name) => !["issuer-subject", "common-name"].includes(name)));
    // Identities are alternatives, each a pair. Two lists say the same only when one side is constant.
    const exact = new Set(issuers).size <= 1 || new Set(cns).size <= 1;
    const relaxed = Object.entries(node.attrs).some(([name, value]) => name !== "ignore-error" && name.startsWith("validate-") && value === "false") || node.attrs["ignore-error"] === "true";
    if (identities.length === 0 || odd || !exact || relaxed) {
      return this.decide("client-certificate", where, "the certificate check names thumbprints, mixes pairs or is relaxed", node);
    }
    this.mtls(compact(issuers).map(tight), compact(cns), where, node);
  }

  private mtls(issuers: string[], cns: string[], where: string, node: Element) {
    this.unit("auth.mtls", {
      ...(issuers.length ? { allowedIssuers: issuers } : {}),
      ...(cns.length ? { allowedSubjectCns: cns } : {}),
      ...(cns.length && !issuers.length ? { acknowledgeCnOnly: true } : {}),
    }, where, node);
  }

  private choose(node: Element, where: string) {
    const found = portalCertificateCheck(node);
    if (!found) return this.decide("choose", where, "a condition this platform has no unit for", node);
    this.mtls(found.issuers, found.cns, where, node);
    if (found.oneSided) this.review("certificate-header", where, `${found.cnHeaders.join(", ")} was set on one of the two gateways only, and is now always the certificate's name`, node);
    const never = found.issuers.filter((issuer) => issuer !== tight(issuer));
    if (never.length) this.review("issuer-spelling", where, `written with spaces, so it matched no certificate before and matches none now: ${never.join("; ")}`);
    for (const header of found.cnHeaders) {
      const rules = (this.policy["headers.request"] ??= {}) as Record<string, any>;
      rules.set = { ...rules.set, [header]: "${cert.subject.cn}" };
    }
  }

  private backendService(node: Element, where: string) {
    const id = node.attrs["backend-id"];
    const url = node.attrs["base-url"];
    const extra = Object.keys(node.attrs).filter((name) => name !== "backend-id" && name !== "base-url");
    const value = this.value(id ?? url ?? "");
    if (!value?.text || value.secret || value.text.includes("${") || extra.length) {
      return this.decide("backend", where, "the backend is chosen by code", node);
    }
    this.chosen = id ? { id: value.text, where } : null;
    if (!id) this.backend = { pool: [{ url: value.text }], rule: "failover" };
  }

  private useBackend(id: string, where: string) {
    const byId = (name: string) => this.snapshot.backends.find((backend) => backend.id === name);
    const found = byId(id);
    if (!found) return this.decide("backend", where, `the backend ${id} does not exist`);
    const services: any[] = found.properties.pool?.services ?? [];
    const members = services.length ? services.map((service) => ({ service, backend: byId(service.id.split("/").at(-1)) })) : [{ service: {}, backend: found }];
    if (members.some((member) => !member.backend?.properties.url)) return this.decide("backend", where, `the backend ${id} has a member without an address`);
    const priorities = members.map((member) => Number(member.service.priority ?? 1));
    const distinct = new Set(priorities).size;
    if (distinct > 1 && distinct < members.length) return this.decide("backend", where, `the pool ${id} mixes priorities and weights`);
    const failover = distinct > 1 || members.length === 1;
    if (failover) members.sort((a, b) => Number(a.service.priority ?? 1) - Number(b.service.priority ?? 1));
    this.backend = {
      rule: failover ? "failover" : "round-robin",
      pool: members.map(({ service, backend }) => ({
        url: backend!.properties.url,
        ...(!failover && Number(service.weight) > 1 ? { weight: Number(service.weight) } : {}),
      })),
    };
    for (const { backend } of members) {
      const p = backend!.properties;
      const at = `backend ${backend!.id}`;
      if (p.tls?.validateCertificateChain === false || p.tls?.validateCertificateName === false) {
        this.review("backend-tls", at, "APIM did not verify this backend's certificate and the gateway will: register its authority under Trust, or an exception");
      }
      const headers = Object.entries((p.credentials?.header ?? {}) as Record<string, string[]>);
      const queries = Object.entries((p.credentials?.query ?? {}) as Record<string, string[]>);
      const authorization = p.credentials?.authorization;
      if (authorization) headers.push(["Authorization", [`${authorization.scheme} ${authorization.parameter}`]]);
      for (const [place, entries] of [["header", headers], ["query", queries]] as const) {
        for (const [name, values] of entries) {
          const secret = values.length === 1 ? this.named(values[0]!) : null;
          if (secret) this.unit("backendAuth", { type: "api-key", credentialRef: this.credential("secret", name, secret.text), in: place, name }, at);
          else this.decide("backend-credentials", at, `${name} has several values or an unknown named value`);
        }
      }
      const certificate = p.credentials?.certificateIds?.[0];
      const thumbprint = p.credentials?.certificate?.[0];
      if (certificate || thumbprint) this.presents(certificate?.split("/").at(-1), thumbprint, at);
      const breaker = p.circuitBreaker?.rules?.[0];
      if (breaker) {
        const failures = Number(breaker.failureCondition?.count);
        const windowSec = seconds(breaker.failureCondition?.interval);
        const openSec = seconds(breaker.tripDuration);
        if (failures && windowSec && openSec) this.unit("circuitBreaker", { failures, windowSec, openSec }, at);
        this.review("breaker", at, "the breaker here opens on connection errors and timeouts; a 5xx counts only beside a retries unit that names it");
      }
    }
  }

  private presents(id: string | undefined, thumbprint: string | undefined, where: string, node?: Element) {
    const wanted = thumbprint && (this.named(thumbprint)?.text ?? thumbprint).toLowerCase();
    const name = id && (this.named(id)?.text ?? id);
    const found = this.snapshot.certificates.find((item) => item.id === name || (wanted && item.thumbprint.toLowerCase() === wanted));
    if (!found) return this.decide("certificate", where, "the client certificate it names is not in API Management", node);
    if (this.certificate && this.certificate !== found.id) return this.decide("certificate", where, "two different client certificates for one API", node);
    this.certificate = found.id;
  }

  // ------------------------------------------------------------------------------------- sections

  inbound(node: Element, where: string) {
    switch (node.name) {
      case "set-header": return this.setHeader(node, where, "headers.request");
      case "set-query-parameter":
      case "rewrite-uri": {
        const into = structuredClone(this.policy.rewrite ?? {});
        if (this.rewrite(node, where, into)) this.policy.rewrite = into;
        return;
      }
      case "rate-limit": case "rate-limit-by-key": case "quota": case "quota-by-key": {
        const limit = this.limit(node, where);
        if (limit) this.unit(limit[0], limit[1], where, node);
        return;
      }
      case "cors": return this.cors(node, where);
      case "validate-jwt": return this.jwt(node, where);
      case "check-header": return this.checkHeader(node, where);
      case "ip-filter": return this.ipFilter(node, where);
      case "validate-client-certificate": return this.clientCertificate(node, where);
      case "set-backend-service": return this.backendService(node, where);
      case "authentication-certificate": return this.presents(node.attrs["certificate-id"], node.attrs.thumbprint, where, node);
      case "authentication-basic": {
        const user = this.named(node.attrs.username ?? "");
        const password = this.named(node.attrs.password ?? "");
        if (!user || !password || user.secret || /^@/.test(user.text + password.text)) return this.decide("basic", where, "the user name is a secret, or either half is computed", node);
        return this.unit("backendAuth", { type: "basic", credentialRef: this.credential("basic", user.text, password.text, user.text) }, where, node);
      }
      case "set-variable": {
        const value = this.value(node.attrs.value ?? "");
        this.variables.set(node.attrs.name ?? "", value && !value.secret ? value.text : null);
        if (!value || value.secret) this.decide("variable", where, `the variable ${node.attrs.name} is computed`, node);
        return;
      }
      case "cache-lookup":
        this.cacheLookup = { node, where };
        return;
      case "trace": return this.review("trace", where, "tracing statements are left out", node);
      case "choose": return this.choose(node, where);
      default: return this.decide(node.name, where, `<${node.name}> has no counterpart that can be written without reading it`, node);
    }
  }

  backendSection(node: Element, where: string) {
    if (node.name !== "forward-request") return this.decide(node.name, where, `<${node.name}> in <backend>`, node);
    const timeout = this.timeout(node, where);
    if (timeout) this.policy.timeoutMs = timeout;
    if (node.attrs["buffer-response"] === "false") this.policy.passthrough = { sse: true };
    const extra = Object.keys(node.attrs).filter((name) => !["timeout", "buffer-response", "http-version", "buffer-request-body"].includes(name));
    if (extra.some((name) => node.attrs[name] === "true")) this.decide("forward-request", where, `<forward-request> uses ${extra.join(", ")}`, node);
  }

  private timeout(node: Element, where: string): number | null {
    if (node.attrs.timeout === undefined) return null;
    const ms = Number(this.named(node.attrs.timeout)?.text) * 1000;
    if (ms > 0 && ms <= MAX_TIMEOUT_MS) return ms;
    this.decide("timeout", where, `a timeout of ${node.attrs.timeout} s; the most here is ${MAX_TIMEOUT_MS / 1000} s`, node);
    return null;
  }

  outbound(node: Element, where: string) {
    if (node.name === "set-header") return this.setHeader(node, where, "headers.response");
    if (node.name === "trace") return this.review("trace", where, "tracing statements are left out", node);
    if (node.name === "cache-store" && this.cacheLookup) {
      const lookup = this.cacheLookup;
      this.cacheLookup = null;
      const cache = this.cache(lookup.node, node, where);
      if (cache) this.unit("cache", cache, where, node);
      return;
    }
    this.decide(node.name, where, `<${node.name}> on the way out`, node);
  }

  private cache(lookup: Element, store: Element, where: string): Record<string, unknown> | null {
    const ttlSec = Number(this.named(store.attrs.duration ?? "")?.text);
    if (!Number.isInteger(ttlSec) || lookup.attrs["allow-private-response-caching"] === "true") {
      this.decide("cache", where, "a computed duration, or caching of answers to authenticated calls", store);
      return null;
    }
    const vary = lookup.children.filter((child) => child.name === "vary-by-header").map((child) => child.text);
    return {
      ttlSec,
      ...(vary.length ? { vary } : {}),
      varyBySubscription: lookup.attrs["vary-by-developer"] === "true",
      mustRevalidate: lookup.attrs["must-revalidate"] !== "false",
      downstream: ["public", "private"].includes(lookup.attrs["downstream-caching-type"] ?? "") ? lookup.attrs["downstream-caching-type"] : "none",
    };
  }

  /** One operation's own statements: only what may differ per operation here. */
  operation(id: string, sections: Record<Section, Element[]>, where: string) {
    const own = (section: Section) => sections[section].filter((node) => node.name !== "base");
    const put = (unit: string, value: unknown, node: Element) => {
      if ((unit === "rateLimit" || unit === "quota") && this.policy[unit] !== undefined) {
        return this.decide("second", where, `APIM applied this limit and the API's own; here the operation's replaces it`, node);
      }
      this.policy[operationUnitKey(id, unit)] = value;
    };
    const rewrite = structuredClone(this.policy.rewrite ?? {});
    let rewritten: Element | null = null;
    let lookup: Element | null = null;
    for (const node of own("inbound")) {
      if (node.name === "rewrite-uri" || node.name === "set-query-parameter") {
        if (this.rewrite(node, where, rewrite)) rewritten = node;
      } else if (/^(rate-limit|quota)(-by-key)?$/.test(node.name)) {
        const limit = this.limit(node, where);
        if (limit) put(limit[0], limit[1], node);
      } else if (node.name === "cache-lookup") lookup = node;
      else this.decide(node.name, where, `<${node.name}> on one operation; here it can only be set for the whole API`, node);
    }
    if (rewritten) put("rewrite", rewrite, rewritten);
    for (const node of own("backend")) {
      const timeout = node.name === "forward-request" && Object.keys(node.attrs).every((name) => name === "timeout") ? this.timeout(node, where) : null;
      if (timeout) put("timeoutMs", timeout, node);
      else if (node.name !== "forward-request" || Object.keys(node.attrs).length > 0) this.decide(node.name, where, `<${node.name}> on one operation`, node);
    }
    for (const node of own("outbound")) {
      const cache = node.name === "cache-store" && lookup ? this.cache(lookup, node, where) : null;
      if (cache) {
        put("cache", cache, node);
        lookup = null;
      } else this.decide(node.name, where, `<${node.name}> on one operation, on the way out`, node);
    }
    if (lookup) this.review("cache", where, "a cache lookup with nothing stored", lookup);
    for (const node of own("on-error")) this.decide("on-error", where, `<${node.name}> in <on-error>`, node);
  }

  finish() {
    if (this.chosen) this.useBackend(this.chosen.id, this.chosen.where);
    if (this.cacheLookup) this.review("cache", this.cacheLookup.where, "a cache lookup with nothing stored", this.cacheLookup.node);
  }
}

/** A distinguished name without the optional spaces round its separators. */
const tight = (name: string) => name.replace(/\s*([,=])\s*/g, "$1");
const compact = (values: Array<string | undefined>) => [...new Set(values.filter((value): value is string => Boolean(value)))];

/** `PT1M30S` → 90. */
function seconds(duration: unknown): number {
  const match = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(duration ?? ""));
  return match ? Number(match[1] ?? 0) * 86_400 + Number(match[2] ?? 0) * 3600 + Number(match[3] ?? 0) * 60 + Number(match[4] ?? 0) : 0;
}

/** The fewest ranges that cover exactly `from`–`to`. */
export function cidrs(from: string, to: string): string[] {
  const parse = (ip: string) => ip.trim().split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0);
  const out: string[] = [];
  let start = parse(from);
  const end = parse(to);
  while (start <= end && out.length < 100) {
    let bits = 32;
    while (bits > 0 && start % 2 ** (33 - bits) === 0 && start + 2 ** (33 - bits) - 1 <= end) bits--;
    out.push(`${[24, 16, 8, 0].map((shift) => Math.floor(start / 2 ** shift) % 256).join(".")}/${bits}`);
    start += 2 ** (32 - bits);
  }
  return out;
}

/**
 * The client certificate check the previous portal wrote: one branch for the on-premise gateway, whose
 * proxy put the certificate in headers, and one for the Azure one. Both must ask for the same thing, and
 * nothing else may be in it. The fleet here has one way to receive a certificate, so they become one unit.
 */
function portalCertificateCheck(node: Element): { issuers: string[]; cns: string[]; cnHeaders: string[]; oneSided: boolean } | null {
  const expression = (source: string | undefined) => unwrap((source ?? "").replace(/\s+/g, " ").trim().replace(/^@/, ""));
  const [first, second, ...rest] = node.children;
  if (!first || !second || rest.length || first.name !== "when" || second.name !== "otherwise") return null;
  const region = expression(first.attrs.condition);
  if (!/^"Czech Republic"\.Equals\(context\.Deployment\.Region, ?StringComparison\.OrdinalIgnoreCase\)$/i.test(region) && !/^context\.Deployment\.Region == "Czech Republic"$/i.test(region)) return null;

  const read = (branch: Element, required: RegExp[], issuerTerm: RegExp, cnTerm: RegExp, cnValue: RegExp) => {
    const [guard, ...others] = branch.children;
    const when = guard?.children[0];
    const refusal = when?.children[0];
    if (guard?.name !== "choose" || guard.children.length !== 1 || when?.name !== "when") return null;
    if (when.children.length !== 1 || refusal?.name !== "return-response" || refusal.children.some((child) => !["set-status", "set-body", "set-header"].includes(child.name))) return null;
    const alternatives = splitTop(expression(when.attrs.condition), "||").map(unwrap);
    const issuers: string[] = [];
    const cns: string[] = [];
    const seen = new Set<RegExp>();
    for (const alternative of alternatives) {
      const must = required.find((pattern) => pattern.test(alternative));
      if (must) {
        seen.add(must);
        continue;
      }
      if (alternative === "false") continue;
      const terms = splitTop(alternative, "&&").map(unwrap);
      const as = (pattern: RegExp) => terms.map((term) => pattern.exec(term)?.[1]);
      const isIssuer = as(issuerTerm);
      const isCn = as(cnTerm);
      if (isIssuer.every(Boolean)) issuers.push(...(isIssuer as string[]));
      else if (isCn.every(Boolean)) cns.push(...(isCn as string[]));
      else return null;
    }
    if (seen.size !== required.length) return null;
    const headers: string[] = [];
    for (const other of others) {
      if (other.name !== "set-header" || (other.attrs["exists-action"] ?? "override") !== "override" || other.children.length !== 1) return null;
      if (!cnValue.test(expression(other.children[0]!.text))) return null;
      headers.push(other.attrs.name ?? "");
    }
    return { issuers: issuers.sort(), cns: cns.sort(), cnHeaders: headers.sort() };
  };

  const header = (name: string) => `context\\.Request\\.Headers\\.GetValueOrDefault\\("${name}"(?:, ?"")?\\)`;
  const simpleName = "context\\.Request\\.Certificate\\.GetNameInfo\\(X509NameType\\.SimpleName, ?false\\)";
  const proxied = read(
    first,
    [new RegExp(`^${header("X-SSL-Client-Verified")} != "SUCCESS"$`)],
    new RegExp(`^${header("X-SSL-Client-Issuer")} != "([^"]+)"$`),
    new RegExp(`^${header("X-SSL-Client-CN")} != "([^"]+)"$`),
    new RegExp(`^${header("X-SSL-Client-CN")}$`),
  );
  const direct = read(
    second,
    [/^context\.Request\.Certificate == null$/, /^!context\.Request\.Certificate\.Verify(NoRevocation)?\(\)$/],
    /^context\.Request\.Certificate\.Issuer(?:\.Replace\(", ", ?","\))? != "([^"]+)"$/,
    new RegExp(`^${simpleName} != "([^"]+)"$`),
    new RegExp(`^${simpleName}$`),
  );
  if (!proxied || !direct) return null;
  // One branch reads the name from the proxy (`CN=A,O=B`) and one from .NET (`CN=A, O=B`).
  const same = (a: string[], b: string[]) => JSON.stringify(a.map(tight).sort()) === JSON.stringify(b.map(tight).sort());
  if (!same(proxied.issuers, direct.issuers) || !same(proxied.cns, direct.cns)) return null;
  // The proxy's spelling is kept, because this gateway reads the name from a proxy as well.
  return {
    ...proxied,
    cnHeaders: [...new Set([...proxied.cnHeaders, ...direct.cnHeaders])],
    oneSided: JSON.stringify(proxied.cnHeaders) !== JSON.stringify(direct.cnHeaders),
  };
}

// ------------------------------------------------------------------------------------- one API

export const VALIDATION_REASON = "Migrated from Azure API Management, which did not validate requests";

export function translateApi(
  api: SourceApi,
  snapshot: Snapshot,
  options: { applicationId: string; issuers: Record<string, string>; units?: Record<string, unknown> },
): Translation {
  const t = new Translator(api, snapshot, options.issuers, options.applicationId);
  const empty: Record<Section, Element[]> = { inbound: [], backend: [], outbound: [], "on-error": [] };
  const inherit: Record<Section, Element[]> = { inbound: [], backend: [], outbound: [], "on-error": [] };
  for (const section of Object.keys(inherit) as Section[]) inherit[section] = [{ name: "base", attrs: {}, children: [], text: "" }];

  const read = (source: string | null, where: string, absent: Record<Section, Element[]>) => {
    if (!source) return absent;
    try {
      const sections = sectionsOf(parsePolicy(source));
      for (const section of Object.keys(sections) as Section[]) {
        sections[section] = sections[section].flatMap((node) => {
          if (node.name !== "include-fragment") return [node];
          const fragment = snapshot.fragments[node.attrs["fragment-id"] ?? ""];
          return fragment ? parsePolicy(fragment).children : [node];
        });
      }
      return sections;
    } catch (err) {
      t.findings.push(finding("decide", "unreadable", where, (err as Error).message, source));
      return absent;
    }
  };

  const all = read(snapshot.policy, "all APIs", empty);
  const own = read(api.policy, `API ${api.id}`, inherit);
  if (api.serviceUrl) t.backend = { pool: [{ url: api.serviceUrl }], rule: "failover" };

  // An API's statements with the ones for all APIs in place of <base />, which is the order APIM ran them in.
  const each = (section: Section, handle: (node: Element, where: string) => void) => {
    const isGlobal = (node: Element) => node.name !== "base" && !(section === "backend" && node.name === "forward-request" && Object.keys(node.attrs).length === 0);
    if (!own[section].some((node) => node.name === "base") && all[section].some(isGlobal)) {
      t.findings.push(finding("review", "no-base", `API ${api.id}`, `<${section}> has no <base />, so the policy for all APIs did not apply here and does not now`));
    }
    for (const node of own[section]) {
      if (node.name !== "base") handle(node, `API ${api.id}`);
      else for (const inherited of all[section]) if (inherited.name !== "base") handle(inherited, "all APIs");
    }
  };
  each("inbound", (node, where) => t.inbound(node, where));
  each("backend", (node, where) => t.backendSection(node, where));
  each("outbound", (node, where) => t.outbound(node, where));
  each("on-error", (node, where) => t.decide("on-error", where, `<${node.name}> in <on-error>`, node));
  t.finish();

  // `/*` and `/{*rest}` have no counterpart: a contract here names its addresses, and one that names none
  // is refused. So somebody has to write down what the API really serves.
  const wild = declaredPaths(api).filter((path) => path.includes("*"));
  if (wild.length) t.decide("wildcard", `API ${api.id}`, `${wild.join(", ")}: a contract here lists its addresses. Give the API a "definition" that does`);

  const ids = operationIds(api);
  for (const operation of api.operations) {
    if (!operation.policy) continue;
    const where = `API ${api.id}, operation ${operation.id}`;
    const sections = read(operation.policy, where, inherit);
    for (const section of ["inbound", "backend", "outbound"] as const) {
      const above = [...own[section], ...all[section]].some((node) => node.name !== "base" && node.name !== "forward-request");
      if (!sections[section].some((node) => node.name === "base") && above) {
        t.decide("no-base", where, `<${section}> has no <base />, so this operation escapes the API's own policy`);
      }
    }
    const id = ids.get(operation.id);
    if (id) t.operation(id, sections, where);
    else if (Object.values(sections).some((nodes) => nodes.some((node) => node.name !== "base" && node.name !== "forward-request"))) {
      t.decide("operation", where, "it has a policy of its own and no operation in the published definition to hold it");
    }
  }

  if (!t.backend) t.decide("backend", `API ${api.id}`, "it has no backend address");
  if (t.certificate && t.backend?.pool.some((member) => !member.url.startsWith("https:"))) {
    t.review("certificate", `API ${api.id}`, "a client certificate for a backend that is not https was never presented; left out");
    t.certificate = null;
  }
  t.policy.validate ??= { request: "warning", downgradeReason: VALIDATION_REASON };
  for (const [unit, value] of Object.entries(options.units ?? {})) {
    if (value === null) delete t.policy[unit];
    else t.policy[unit] = value;
  }

  const key = api.subscriptionRequired ? { "auth.subscriptionKey": { in: "header", name: api.keyHeader } } : {};
  const kind = api.type === "soap" ? "soap" : "rest";
  for (const error of validateDocument({ ...t.policy, ...key }, { kind })) t.decide("invalid", `API ${api.id}`, error);
  return { policy: t.policy, backend: t.backend, certificate: t.certificate, credentials: t.credentials, findings: t.findings };
}

const shape = (method: string, path: string) => `${method.toUpperCase()} /${path.split("?")[0]!.replace(/^\/+|\/+$/g, "").replace(/\{[^}]+\}/g, "{}")}`;

function declaredPaths(api: SourceApi): string[] {
  if (!api.definition || api.type !== "http") return [];
  try {
    return Object.keys(JSON.parse(api.definition).paths ?? {});
  } catch {
    return [];
  }
}

/** APIM's operation name → the `operationId` its exported definition gives the same method and path. */
function operationIds(api: SourceApi): Map<string, string> {
  const out = new Map<string, string>();
  if (!api.definition || api.type !== "http") return out;
  const byShape = new Map<string, string>();
  try {
    const paths = (JSON.parse(api.definition).paths ?? {}) as Record<string, Record<string, { operationId?: string }>>;
    for (const [path, item] of Object.entries(paths)) {
      for (const [method, operation] of Object.entries(item)) if (operation?.operationId) byShape.set(shape(method, path), operation.operationId);
    }
  } catch {
    return out;
  }
  for (const operation of api.operations) {
    const id = byShape.get(shape(operation.method, operation.urlTemplate));
    if (id) out.set(operation.id, id);
  }
  return out;
}
