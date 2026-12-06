import type { ConfigOperation } from "./config-doc.ts";

/**
 * The console's form, as `GET /api/playground/form` answers it, and the addresses a send may go to.
 *
 * Types only. The control plane resolves all of this in `control-plane/src/playground-form.ts` and
 * `playground.ts` — the browser is never asked to work out an operation set or a key header (plan
 * §5.4) — and the console renders exactly what arrives. The UI used to restate each of these in
 * `ui/src/api.ts`; one declaration is what makes a renamed field a compile error on both sides
 * rather than an empty input on one.
 */

export interface FormParameter {
  name: string;
  required: boolean;
  /** A value that satisfies the declared schema, so the form starts in a sendable state. */
  value: string;
  description?: string;
}

export interface FormOperation {
  id: string;
  name: string;
  method: string;
  /** Relative to the base path, as declared: `/pet/{petId}`. */
  template: string;
  summary: string | null;
  pathParams: FormParameter[];
  query: FormParameter[];
  headers: FormParameter[];
  /** Prefilled request body, or null when this operation carries none. */
  body: string | null;
  bodyKind: "json" | "xml" | null;
  /** Why this operation is or is not validated by the gateway — the config document's own word. */
  schemaState: ConfigOperation["schemaState"];
  /** MCP/A2A: the JSON-RPC method this operation is, carried in the body rather than the path. */
  selector?: string;
}

/** One of the caller's own subscriptions that would work on this route. */
export interface FormSubscription {
  id: string;
  /** `<application> → <product>`, as the select shows it. */
  name: string;
  application: string;
  product: string;
  hasSecondary: boolean;
}

/**
 * One address the console may send to, and what it is.
 *
 * `label` is the whole contract with the browser: it is what the select shows and what comes back
 * on the send as `gatewayLabel`, and it is unique within an environment.
 */
export interface PlaygroundGateway {
  label: string;
  /** The origin the request goes to; the base path and the operation's template follow it. */
  url: string;
  /** The gateway (target) whose address this is, or `null` for a replica that names no gateway. */
  gateway: string | null;
  /**
   * `internet` and `intranet` are the gateway's own published hostnames — the addresses a consumer
   * is actually given. `replica` is one process behind it, from `config.gatewayUrls`.
   */
  kind: "internet" | "intranet" | "replica";
}
