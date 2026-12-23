import { NGINX_DEFAULTS, type NginxLimits } from "../../shared/nginx.ts";
import {
  activeDocument, DEFAULT_TIMEOUT_MS, parseOperationUnitKey, VALIDATE_DEFAULTS, type PolicyDocument,
} from "../../shared/policy.ts";
import { RPC_KINDS, type ResourceKind } from "../../shared/types.ts";
import type { CpConfig } from "./config.ts";

export function parseNginx(raw: unknown, where: string): NginxLimits | null {
  if (raw === false) return null;
  if (raw === undefined) return NGINX_DEFAULTS;
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error(`${where}: config.nginx must be false or an object of limits`);
  for (const [field, value] of Object.entries(raw)) {
    if (!Object.hasOwn(NGINX_DEFAULTS, field))
      throw new Error(`${where}: unknown config.nginx.${field}`);
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new Error(`${where}: config.nginx.${field} must be a positive integer`);
  }
  return { ...NGINX_DEFAULTS, ...raw };
}

export function nginxFor(config: CpConfig, env: string, name: string): NginxLimits | null {
  const target = config.targets.find(t => t.environment === env && (t.name ?? t.adapter) === name);
  return parseNginx(target?.config?.nginx, `${env}/${name}`);
}

/** Check the requested values before the renderer clamps validation to gateway ceilings.
 * The proxy's read timer restarts between reads. Upload and send timers measure different
 * directions of traffic and say nothing about how long an upstream may take to respond. */
export function nginxErrors(
  config: CpConfig, env: string, gateways: string[], kind: string, document: PolicyDocument,
): string[] {
  const policy = activeDocument(document);
  const errors: string[] = [];
  const body = policy.validate?.always?.maxBodyBytes ??
    (RPC_KINDS.includes(kind as ResourceKind) ? VALIDATE_DEFAULTS.rpcMaxBodyBytes : VALIDATE_DEFAULTS.maxBodyBytes);
  const idle = policy.passthrough?.streamIdleTimeoutSec;
  for (const name of gateways) {
    const limits = nginxFor(config, env, name);
    if (!limits) continue;
    const prefix = `${env}/${name} NGINX`;
    if (body > limits.clientMaxBodyBytes)
      errors.push(`${prefix}: validate.always.maxBodyBytes (${body} bytes) exceeds client_max_body_size (${limits.clientMaxBodyBytes} bytes)`);
    const read = limits.proxyReadTimeoutSec;
    const timeout = (key: string, ms: number) => {
      if (ms > read * 1000)
        errors.push(`${prefix}: ${key} (${ms} ms) exceeds proxy_read_timeout (${read} s)`);
    };
    timeout("timeoutMs", policy.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    for (const [key, value] of Object.entries(policy)) {
      if (parseOperationUnitKey(key)?.unit === "timeoutMs" && typeof value === "number") timeout(key, value);
    }
    if (idle !== undefined && idle > read)
      errors.push(`${prefix}: passthrough.streamIdleTimeoutSec (${idle} s) exceeds proxy_read_timeout (${read} s)`);
  }
  return errors;
}
