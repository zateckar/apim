/**
 * The lifecycle suite's world: a control plane, gateways, an NGINX front and upstreams, each a
 * real process on its own loopback port, driven only through HTTP.
 *
 * `test/helpers.ts` is the opposite on purpose — an in-process control plane whose tests reach into
 * SQLite to approve a subscription or acknowledge a poll, with no gateway at all. That is the right
 * tool for a unit of control-plane behaviour and the wrong one for the question this suite asks:
 * can an operator take an API from nothing to served, changed, versioned, promoted and retired with
 * the management API alone, on the gateway that ships? So nothing here imports control-plane code,
 * and nothing writes the database. The one exception is the directory: with `AUTH_PROVIDERS=dev`
 * the control plane creates its own development users and applications at startup, which is what
 * LdapWS does in a deployment.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const REPO = resolve(import.meta.dir, "..");
const VERBOSE = !!process.env.LIFECYCLE_VERBOSE;

/** The gateway binary. The runner image sets it; on a host without one the suite says so once. */
export const GATEWAY_BIN = process.env.APIM_GATEWAY_BIN ?? "";
if (!GATEWAY_BIN) {
  throw new Error(
    "APIM_GATEWAY_BIN is not set. Run the lifecycle suite through `bash scripts/lifecycle.sh`, " +
      "which builds the production gateway and runs this suite beside it.",
  );
}

/** The compiled control plane when the runner has one (docker/qualification.Dockerfile), else its source. */
const CONTROL_PLANE = process.env.APIM_CONTROL_PLANE_BIN
  ? [process.env.APIM_CONTROL_PLANE_BIN]
  : ["bun", "run", "control-plane/src/main.ts"];

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `apim-lc-${prefix}-`));
}

/** A port nothing is listening on now. Racy in principle; on a private container, in practice not. */
export function freePort(): number {
  const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = server.port;
  server.stop(true);
  return port;
}

export async function waitFor<T>(
  what: string,
  check: () => Promise<T | undefined | null | false>,
  { timeoutMs = 20_000, intervalMs = 100 } = {},
): Promise<T> {
  // Elapsed deadlines must survive wall-clock changes in a VM or on the host.
  const started = performance.now();
  const deadline = started + timeoutMs;
  let last: unknown;
  while (performance.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (err) {
      last = err;
    }
    await Bun.sleep(intervalMs);
  }
  throw new Error(`timed out after ${Math.round(performance.now()-started)} ms waiting for ${what}${last ? `: ${last}` : ""}`);
}

/** A child process whose output is kept, so a failing test can say what the process said. */
export class Proc {
  private tail = "";
  private constructor(
    readonly name: string,
    private readonly child: ReturnType<typeof Bun.spawn>,
  ) {}

  static spawn(name: string, cmd: string[], env: Record<string, string>, cwd = REPO): Proc {
    const child = Bun.spawn(cmd, {
      cwd,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "/root", ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const proc = new Proc(name, child);
    for (const stream of [child.stdout, child.stderr] as ReadableStream<Uint8Array>[]) {
      void (async () => {
        const decoder = new TextDecoder();
        for await (const chunk of stream) {
          const text = decoder.decode(chunk);
          if (VERBOSE) process.stderr.write(text.replace(/^/gm, `[${name}] `));
          proc.tail = (proc.tail + text).slice(-16_384);
        }
      })();
    }
    return proc;
  }

  get exited(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  output(): string {
    return this.tail;
  }

  async crash(): Promise<void> {
    if (!this.exited) this.child.kill("SIGKILL");
    await this.child.exited;
  }

  async stop(): Promise<void> {
    if (this.exited) return;
    this.child.kill("SIGTERM");
    const done = await Promise.race([this.child.exited.then(() => true), Bun.sleep(5_000).then(() => false)]);
    if (!done) this.child.kill("SIGKILL");
  }
}

export interface Reply<T = any> {
  status: number;
  headers: Headers;
  body: T;
  text: string;
}

/** One signed-in person against the management API. */
export class Client {
  constructor(
    readonly cp: ControlPlane,
    readonly user: string,
    private readonly cookie: string,
  ) {}

  async request<T = any>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<Reply<T>> {
    const response = await fetch(`${this.cp.url}${path}`, {
      method,
      headers: {
        cookie: this.cookie,
        // The control plane refuses a state-changing request whose Origin is not its own.
        origin: this.cp.publicUrl,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {}
    return { status: response.status, headers: response.headers, body: parsed as T, text };
  }

  /** The same, failing with the server's own words when the status is not one expected. */
  async ok<T = any>(
    method: string,
    path: string,
    body?: unknown,
    expect: number[] = [200, 201, 202, 204],
    headers: Record<string, string> = {},
  ): Promise<T> {
    const reply = await this.request<T>(method, path, body, headers);
    if (!expect.includes(reply.status)) {
      throw new Error(`${this.user}: ${method} ${path} → ${reply.status} ${reply.text.slice(0, 600)}`);
    }
    return reply.body;
  }

  get = <T = any>(path: string) => this.ok<T>("GET", path);
  post = <T = any>(path: string, body?: unknown) => this.ok<T>("POST", path, body ?? {});
  put = <T = any>(path: string, body?: unknown) => this.ok<T>("PUT", path, body ?? {});
  patch = <T = any>(path: string, body?: unknown) => this.ok<T>("PATCH", path, body ?? {});
  del = <T = any>(path: string, body?: unknown) => this.ok<T>("DELETE", path, body);
}

export interface ControlPlaneOptions {
  env?: Record<string, string>;
  nginxEnvironments?: string[];
}

export class ControlPlane {
  private constructor(
    readonly url: string,
    readonly publicUrl: string,
    readonly dir: string,
    readonly proc: Proc,
  ) {}

  static async start(options: ControlPlaneOptions = {}): Promise<ControlPlane> {
    const dir = tempDir("cp");
    const port = freePort();
    // localhost, not 127.0.0.1: the egress rule that keeps a published backend from addressing the
    // portal itself denies the PUBLIC_URL host on every port, so upstreams use 127.0.0.1 and stay
    // reachable (see the memory note on local upstreams).
    const publicUrl = `http://localhost:${port}`;
    const targets = await Bun.file(join(REPO, "config/targets.json")).json();
    for (const target of targets.targets) {
      if (options.nginxEnvironments?.includes(target.environment)) target.config.nginx = {};
    }
    writeFileSync(join(dir, "targets.json"), JSON.stringify(targets));
    const proc = ControlPlane.launch(dir, port, publicUrl, options.env);
    const cp = new ControlPlane(`http://127.0.0.1:${port}`, publicUrl, dir, proc);
    await cp.ready();
    return cp;
  }

  standby() {
    return ControlPlane.launch(this.dir, Number(new URL(this.url).port), this.publicUrl, { CONTROL_PLANE_STANDBY: "1" });
  }

  private static launch(dir: string, port: number, publicUrl: string, env?: Record<string, string>) {
    return Proc.spawn("cp", CONTROL_PLANE, {
      AUTH_PROVIDERS: "dev",
      PORT: String(port),
      PUBLIC_URL: publicUrl,
      DB_PATH: join(dir, "apim.sqlite"),
      KEK_PATH: join(dir, "kek.key"),
      UI_DIST: join(dir, "ui"),
      TARGETS_FILE: join(dir, "targets.json"),
      INTEGRATIONS_FILE: join(REPO, "config/integrations.json"),
      LOGS_PROVIDER: "mock",
      TELEMETRY_FLUSH_INTERVAL_SEC: "1",
      USAGE_FLUSH_INTERVAL_SEC: "1",
      INSTANCE_STALE_AFTER_SEC: "10",
      ...env,
    });
  }

  async ready(proc = this.proc) {
    await waitFor(
      "the control plane to answer /readyz",
      async () => {
        if (proc.exited) throw new Error(`control plane exited:\n${proc.output()}`);
        return (await fetch(`${this.url}/readyz`)).ok;
      },
      { timeoutMs: 30_000 },
    );
  }

  async login(user: string): Promise<Client> {
    const response = await fetch(`${this.url}/api/auth/dev-login`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: this.publicUrl },
      body: JSON.stringify({ userId: user }),
    });
    const cookie = response.headers.get("set-cookie");
    if (!response.ok || !cookie) {
      throw new Error(`dev-login ${user}: ${response.status} ${await response.text()}`);
    }
    return new Client(this, user, cookie.split(";")[0]!);
  }

  async stop(): Promise<void> {
    await this.proc.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export interface GatewayOptions {
  environment: string;
  name: string;
  token: string;
  env?: Record<string, string>;
}

/** One replica of the gateway, polling the control plane like a deployed one. */
export class Gateway {
  private constructor(
    readonly name: string,
    readonly port: number,
    readonly dir: string,
    readonly proc: Proc,
  ) {}

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  static async start(cp: Pick<ControlPlane, 'url'>, options: GatewayOptions): Promise<Gateway> {
    const dir = tempDir(`gw-${options.name}`);
    const port = freePort();
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, options.token, { mode: 0o600 });
    const proc = Proc.spawn(`gw:${options.name}`, [GATEWAY_BIN], {
      GATEWAY_CP_URL: cp.url,
      GATEWAY_TOKEN_FILE: tokenFile,
      GATEWAY_CONFIG_CACHE: join(dir, "gateway-config.json"),
      DP_NAME: options.name,
      DP_PORT: String(port),
      DP_BIND_IP: "127.0.0.1",
      POLL_INTERVAL_SEC: "1",
      TOKIO_WORKER_THREADS: "2",
      ...options.env,
    });
    const gateway = new Gateway(options.name, port, dir, proc);
    await waitFor(
      `gateway ${options.name} to listen`,
      async () => {
        if (proc.exited) throw new Error(`gateway exited:\n${proc.output()}`);
        const response = await fetch(`${gateway.url}/healthz`);
        return response.status > 0;
      },
      { timeoutMs: 20_000 },
    );
    return gateway;
  }

  async health(): Promise<any> {
    return (await fetch(`${this.url}/healthz`)).json();
  }

  async ready(): Promise<boolean> {
    return (await fetch(`${this.url}/readyz`)).ok;
  }

  async stop(): Promise<void> {
    await this.proc.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/**
 * NGINX `http` in front of one gateway, with the production settings from data-plane/README.md
 * ("NGINX `http`"). Clear HTTP on its listener: the edge TLS profile is the control plane's and is
 * exercised where that feature is tested, not in every lifecycle scenario.
 */
export class Nginx {
  private constructor(
    readonly port: number,
    readonly dir: string,
    readonly proc: Proc,
  ) {}

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  static available(): boolean {
    return Bun.which("nginx") !== null;
  }

  static async start(upstream: Gateway): Promise<Nginx> {
    const dir = tempDir("nginx");
    const port = freePort();
    for (const sub of ["client", "proxy", "fastcgi", "uwsgi", "scgi"]) mkdirSync(join(dir, sub));
    writeFileSync(
      join(dir, "nginx.conf"),
      `
user root;
worker_processes 2;
pid ${dir}/nginx.pid;
error_log ${dir}/error.log warn;
events { worker_connections 1024; }
http {
    access_log off;
    client_body_temp_path ${dir}/client;
    proxy_temp_path ${dir}/proxy;
    fastcgi_temp_path ${dir}/fastcgi;
    uwsgi_temp_path ${dir}/uwsgi;
    scgi_temp_path ${dir}/scgi;
    keepalive_requests 10000;
    map $http_upgrade $connection_upgrade { default upgrade; '' ''; }
    upstream gateway {
        server 127.0.0.1:${upstream.port};
        keepalive 32;
        keepalive_timeout 5s;
    }
    server {
        listen 127.0.0.1:${port};
        # Loopback tests use HTTP/1.1 and WebSocket upgrade. Older nginx requires a dedicated h2c listener.
        client_max_body_size 48m;
        client_body_timeout 180s;
        client_body_buffer_size 1m;
        location / {
            proxy_http_version 1.1;
            proxy_set_header Connection $connection_upgrade;
            proxy_set_header Upgrade $http_upgrade;
            proxy_set_header Host $http_host;
            proxy_set_header X-Forwarded-Proto https;
            proxy_set_header X-Forwarded-For $remote_addr;
            proxy_set_header X-Client-Cert-Subject-DN "";
            proxy_set_header X-Client-Cert-Issuer-DN "";
            proxy_set_header X-Client-Cert-Verify "";
            proxy_set_header X-Client-Cert-San "";
            proxy_set_header X-Client-Cert-Fingerprint "";
            proxy_request_buffering off;
            proxy_buffering on;
            proxy_buffer_size 64k;
            proxy_buffers 32 64k;
            proxy_busy_buffers_size 256k;
            proxy_next_upstream off;
            proxy_read_timeout 250s;
            proxy_send_timeout 250s;
            proxy_pass http://gateway;
        }
    }
}
`,
    );
    const proc = Proc.spawn("nginx", ["nginx", "-p", dir, "-c", join(dir, "nginx.conf"), "-g", "daemon off;"], {});
    const nginx = new Nginx(port, dir, proc);
    await waitFor("nginx to listen", async () => {
      if (proc.exited) throw new Error(`nginx exited:\n${proc.output()}`);
      return (await fetch(`${nginx.url}/healthz`)).status > 0;
    });
    return nginx;
  }

  async stop(): Promise<void> {
    await this.proc.stop();
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export interface Recorded {
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  body: string;
}

/** An upstream on 127.0.0.1 that records what reached it, so assertions are about the wire. */
export function upstream(
  handler?: (request: Request, recorded: Recorded) => Response | Promise<Response>,
) {
  const requests: Recorded[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 120,
    async fetch(request) {
      const url = new URL(request.url);
      const recorded: Recorded = {
        method: request.method,
        path: url.pathname,
        query: url.search,
        headers: Object.fromEntries(request.headers),
        body: request.method === "GET" || request.method === "HEAD" ? "" : await request.text(),
      };
      requests.push(recorded);
      if (handler) return handler(request, recorded);
      return Response.json({ ok: true, path: recorded.path + recorded.query });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    stop: () => server.stop(true),
  };
}
