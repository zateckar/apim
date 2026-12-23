/** Operator declarations for the NGINX HTTP front. These do not travel in a replica poll. */
export interface NginxLimits {
  clientMaxBodyBytes: number;
  clientBodyTimeoutSec: number;
  proxyReadTimeoutSec: number;
  proxySendTimeoutSec: number;
}

export const NGINX_DEFAULTS: Readonly<NginxLimits> = {
  clientMaxBodyBytes: 48 * 1024 * 1024,
  clientBodyTimeoutSec: 180,
  proxyReadTimeoutSec: 250,
  proxySendTimeoutSec: 250,
};
