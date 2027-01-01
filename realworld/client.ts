/**
 * The management API as the real-world estate's people use it: a local account, signed in with a
 * password, holding a session cookie, sending the portal's own Origin on every write.
 *
 * Unlike lifecycle/harness.ts nothing here starts a process: the control plane is a deployed one
 * (AUTH_PROVIDERS=local behind NGINX), and the people are accounts an administrator created through
 * `POST /api/users`. A session that expires mid-run signs in again once and retries, so a 30-minute
 * soak measures the platform rather than SESSION_IDLE_MIN.
 */
import { readFileSync } from "node:fs";

export interface Reply<T = any> {
  status: number;
  headers: Headers;
  body: T;
  text: string;
  ms: number;
}

export interface Endpoint {
  /** Where requests go — may differ from `publicUrl` when the driver sits beside the proxy. */
  url: string;
  /** PUBLIC_URL: the Origin the control plane requires on a state-changing request. */
  publicUrl: string;
  /** PEM of the CA that signed the proxy's certificate, for an https `url`. */
  ca?: string;
}

export function endpointFromEnv(): Endpoint {
  const publicUrl = process.env.RW_PUBLIC_URL ?? "https://epsilon.northeurope.cloudapp.azure.com";
  const caFile = process.env.RW_CA_FILE;
  return {
    url: process.env.RW_CP_URL ?? publicUrl,
    publicUrl,
    ca: caFile ? readFileSync(caFile, "utf8") : undefined,
  };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    readonly text: string,
    who: string,
  ) {
    super(`${who}: ${method} ${path} → ${status} ${text.slice(0, 500)}`);
  }
}

export class Client {
  private cookie = "";
  /** Told of every change somebody asked for, with the answer: which routes the churn really uses (features.ts). */
  static sent: (method: string, path: string, status: number) => void = () => {};
  /** Every call's latency by route shape, so the report can say which management call is slow. */
  readonly timings = new Map<string, number[]>();

  constructor(
    readonly endpoint: Endpoint,
    readonly username: string,
    /** Set anew where somebody else changed it, at a screen. */
    public password: string,
  ) {}

  /** Who this is, for the same person at the portal's screens (screens.ts). */
  get person() {
    return { username: this.username, password: this.password };
  }

  static async signIn(endpoint: Endpoint, username: string, password: string): Promise<Client> {
    const client = new Client(endpoint, username, password);
    await client.login();
    return client;
  }

  async login(): Promise<{ mustChange: boolean }> {
    const reply = await this.raw("POST", "/api/auth/login", { username: this.username, password: this.password });
    if (reply.status !== 200) throw new ApiError(reply.status, "POST", "/api/auth/login", reply.text, this.username);
    const cookie = reply.headers.get("set-cookie");
    if (!cookie) throw new Error(`${this.username}: sign-in answered 200 without a session cookie`);
    this.cookie = cookie.split(";")[0]!;
    return { mustChange: Boolean(reply.body?.mustChangePassword ?? reply.body?.mustChange ?? reply.body?.user?.mustChangePassword) };
  }

  /** The forced first change an administrator-created account goes through. */
  async changePassword(next: string): Promise<void> {
    await this.ok("POST", "/api/auth/password", { currentPassword: this.password, newPassword: next });
    this.password = next;
  }

  /** Whether its session is still one: asked without signing in again. */
  async alive(): Promise<boolean> {
    return (await this.raw("GET", "/api/my/sessions")).status === 200;
  }

  private async raw(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> {
    const started = performance.now();
    const response = await fetch(`${this.endpoint.url}${path}`, {
      method,
      headers: {
        ...(this.cookie ? { cookie: this.cookie } : {}),
        origin: this.endpoint.publicUrl,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(Number(process.env.RW_CP_TIMEOUT_MS ?? 180_000)),
      // @ts-ignore Bun's fetch extension
      tls: this.endpoint.ca ? { ca: this.endpoint.ca } : undefined,
    });
    const text = await response.text();
    const ms = performance.now() - started;
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {}
    const shape = `${method} ${path.replace(/\?.*$/, "").replace(/\/(res|prd|sub|cert|cred|anch|gwi|tgt|evt|op|rel|ver)_[A-Za-z0-9_-]+/g, "/:$1").replace(/\/[0-9a-f-]{20,}/g, "/:id")}`;
    const list = this.timings.get(shape) ?? [];
    // The latest thousand of each: a soak's session makes calls for weeks.
    if (list.length >= 1000) list.shift();
    list.push(ms);
    this.timings.set(shape, list);
    if (method !== "GET") Client.sent(method, path.replace(/\?.*$/, ""), response.status);
    return { status: response.status, headers: response.headers, body: parsed, text, ms };
  }

  async request<T = any>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply<T>> {
    let reply = await this.raw(method, path, body, headers);
    if (reply.status === 401 && this.cookie && /session|sign in/i.test(reply.text)) {
      await this.login();
      reply = await this.raw(method, path, body, headers);
    }
    return reply as Reply<T>;
  }

  async ok<T = any>(method: string, path: string, body?: unknown, expect: number[] = [200, 201, 202, 204], headers: Record<string, string> = {}): Promise<T> {
    const reply = await this.request<T>(method, path, body, headers);
    if (!expect.includes(reply.status)) throw new ApiError(reply.status, method, path, reply.text, this.username);
    return reply.body;
  }

  get = <T = any>(path: string) => this.ok<T>("GET", path);
  post = <T = any>(path: string, body?: unknown, headers?: Record<string, string>) => this.ok<T>("POST", path, body ?? {}, undefined, headers);
  put = <T = any>(path: string, body?: unknown) => this.ok<T>("PUT", path, body ?? {});
  patch = <T = any>(path: string, body?: unknown, headers?: Record<string, string>) => this.ok<T>("PATCH", path, body ?? {}, undefined, headers);
  del = <T = any>(path: string, body?: unknown) => this.ok<T>("DELETE", path, body);
}

export async function waitFor<T>(
  what: string,
  check: () => Promise<T | undefined | null | false>,
  { timeoutMs = 60_000, intervalMs = 500 } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      last = err;
    }
    await Bun.sleep(intervalMs);
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}${last ? `: ${last}` : ""}`);
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

/** Latencies in buckets 10% apart, so a run of weeks costs what a run of a minute does. */
export class Histogram {
  private readonly bins = new Uint32Array(160);
  count = 0;
  add(ms: number) {
    this.bins[Math.min(this.bins.length - 1, Math.round(Math.log(Math.max(ms, 0) + 1) / Math.log(1.1)))]!++;
    this.count++;
  }
  percentile(p: number): number {
    let left = Math.ceil((p / 100) * this.count);
    for (let i = 0; i < this.bins.length; i++) if ((left -= this.bins[i]!) <= 0) return Math.round(1.1 ** i - 1);
    return 0;
  }
}

/** Run `work` over `items` with at most `limit` in flight. */
export async function pool<T, R>(items: T[], limit: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]!, index);
      }
    }),
  );
  return results;
}
