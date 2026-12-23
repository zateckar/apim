import type { NginxLimits } from "../../../shared/nginx";

export function nginxSummary(limits: NginxLimits | null): string {
  if (!limits) return "No NGINX HTTP proxy";
  const bytes = limits.clientMaxBodyBytes;
  const size = bytes % 1048576 === 0 ? `${bytes / 1048576} MiB` : `${bytes.toLocaleString()} bytes`;
  return `NGINX · Request body up to ${size} · Response idle ${limits.proxyReadTimeoutSec} s` +
    ` · Upload idle ${limits.clientBodyTimeoutSec} s · Proxy send idle ${limits.proxySendTimeoutSec} s`;
}
