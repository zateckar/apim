/**
 * The Azure management API, read-only. Every request is a GET, or one of the two POSTs that only
 * read (`listSecrets`, `listValue`); nothing in this directory can change the source.
 *
 * The token comes from the environment and is sent to one host. A `nextLink` naming another host is
 * refused rather than followed, because following it would hand the token over.
 */
export const ARM_ORIGIN = "https://management.azure.com";
export const ARM_VERSION = "2024-05-01";

export interface ArmOptions {
  /** `/subscriptions/<id>/resourceGroups/<rg>/providers/Microsoft.ApiManagement/service/<name>` */
  service: string;
  token: string;
  version?: string;
  /** Replaced in tests. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  origin?: string;
  attempts?: number;
}

export class ArmError extends Error {
  constructor(readonly status: number, readonly path: string, text: string) {
    super(`Azure answered ${status} for ${path}: ${text.slice(0, 300)}`);
  }
}

const SERVICE = /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.ApiManagement\/service\/[^/]+$/i;

export class Arm {
  private readonly origin: string;
  private readonly version: string;
  private readonly send: NonNullable<ArmOptions["fetch"]>;
  calls = 0;

  constructor(private readonly options: ArmOptions) {
    if (!SERVICE.test(options.service)) {
      throw new Error(
        "service: expected /subscriptions/<id>/resourceGroups/<group>/providers/Microsoft.ApiManagement/service/<name>",
      );
    }
    this.origin = options.origin ?? ARM_ORIGIN;
    this.version = options.version ?? ARM_VERSION;
    this.send = options.fetch ?? ((url, init) => fetch(url, init));
  }

  private url(path: string, version = this.version): string {
    const url = new URL(`${this.origin}${this.options.service}${path}`);
    if (!url.searchParams.has("api-version")) url.searchParams.set("api-version", version);
    return url.href;
  }

  private async raw(method: "GET" | "POST", url: string): Promise<Response> {
    if (new URL(url).origin !== this.origin) throw new Error(`refusing to send the Azure token to ${new URL(url).origin}`);
    const attempts = this.options.attempts ?? 6;
    for (let attempt = 1; ; attempt++) {
      this.calls++;
      const response = await this.send(url, {
        method,
        headers: { authorization: `Bearer ${this.options.token}`, accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(120_000),
      });
      const again = response.status === 429 || response.status >= 500;
      if (!again || attempt >= attempts) return response;
      const after = Number(response.headers.get("retry-after"));
      await response.body?.cancel();
      await Bun.sleep(Math.min(60_000, Number.isFinite(after) && after > 0 ? after * 1000 : 500 * 2 ** attempt));
    }
  }

  /** `null` for a 404, which is how APIM says "no policy here". Any other refusal is an error. */
  async get<T = any>(path: string, version?: string): Promise<T | null> {
    const response = await this.raw("GET", this.url(path, version));
    if (response.status === 404) return null;
    if (!response.ok) throw new ArmError(response.status, path, await response.text());
    return (await response.json()) as T;
  }

  async list<T = any>(path: string, version?: string): Promise<T[]> {
    const items: T[] = [];
    let next: string | null = this.url(path, version);
    while (next) {
      const response: Response = await this.raw("GET", next);
      if (!response.ok) throw new ArmError(response.status, path, await response.text());
      const page = (await response.json()) as { value?: T[]; nextLink?: string | null };
      items.push(...(page.value ?? []));
      next = page.nextLink || null;
    }
    return items;
  }

  /** The two reads Azure spells as a POST. The path is checked so that no other POST can be sent. */
  async secret<T = any>(path: string): Promise<T> {
    if (!/^\/(subscriptions\/[^/]+\/listSecrets|namedValues\/[^/]+\/listValue)$/.test(path)) {
      throw new Error(`not a read: POST ${path}`);
    }
    const response = await this.raw("POST", this.url(path));
    if (!response.ok) throw new ArmError(response.status, path, await response.text());
    return (await response.json()) as T;
  }

  /** An exported definition lives in a blob behind a five-minute signature. The token does not go with it. */
  async blob(link: string): Promise<string> {
    if (!link.startsWith("https://")) throw new Error("an exported definition's link is not https");
    const response = await this.send(link, { signal: AbortSignal.timeout(120_000) });
    if (!response.ok) throw new Error(`the exported definition answered ${response.status}`);
    return response.text();
  }
}

/** At most `limit` in flight, answers in order. */
export async function pool<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await work(items[index]!);
      }
    }),
  );
  return results;
}
