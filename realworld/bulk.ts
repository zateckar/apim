/**
 * The estate's heavy traffic: order documents of 500 KB to 20 MB, JSON and SOAP, and a backend that is slow with
 * them in the ways real ones are. Run directly it is that backend; imported, it is the documents the driver sends
 * and expects.
 *
 *   RW_BULK_PORT=19084 RW_BULK_PROCESSES=4 bun realworld/bulk.ts
 *
 * Several processes share the port and none keeps state, so the backend is not the first thing to fill up
 * (reports/gateway-capacity.md, 2026-12-23: one origin process passed for the gateway's limit).
 *
 * Both sides build the same documents, so an answer is checked byte for byte: `x-rw-request-hash` is the hash of
 * what the backend received, and the driver hashes what it got back. What all the processes have answered is at
 * RW_BULK_STATS_PORT (19089), {"requests": n}, for the console: at the shared port one of them would tell of itself.
 *
 *   ?size=500k|5m|20m|2k   the document answered     ?invalid=1   one that breaks its schema in its last row
 *   ?pace=…                how slow, see `pace`
 */
import { fraction, SOAP_NS } from "./origin.ts";

export const SIZES = { "2k": 2_000, "500k": 500_000, "5m": 5_000_000, "20m": 20_000_000 } as const;
export type Size = keyof typeof SIZES;
export type Format = "json" | "soap";

const CURRENCIES = ["CZK", "EUR", "USD"];
const line = (n: number) => ({
  id: n, sku: `SKU-${String(n % 100_000).padStart(6, "0")}`, quantity: (n % 40) + 1, price: ((n * 37) % 10_000) / 100,
  currency: CURRENCIES[n % 3]!, note: "delivered to the dock on the agreed day",
});
const lineXml = (l: ReturnType<typeof line>) =>
  `<m:line><m:id>${l.id}</m:id><m:sku>${l.sku}</m:sku><m:quantity>${l.quantity}</m:quantity><m:price>${l.price}</m:price><m:currency>${l.currency}</m:currency><m:note>${l.note}</m:note></m:line>`;

export interface Document { body: Buffer; hash: string }
export const hashOf = (body: Uint8Array) => Bun.hash(body).toString(16);
const built = new Map<string, Document>();

/** The document of one size, format and direction; `invalid` breaks the last line, so a check has to read it all. */
export function document(format: Format, size: Size, element: "Request" | "Response", invalid = false): Document {
  const key = `${format}:${size}:${element}:${invalid}`;
  let found = built.get(key);
  if (!found) {
    const rows: string[] = [];
    for (let n = element === "Request" ? 0 : 7, bytes = 0; bytes < SIZES[size]; n++) {
      const text = format === "json" ? JSON.stringify(line(n)) : lineXml(line(n));
      rows.push(text);
      bytes += text.length + 1;
    }
    if (invalid) rows.push(format === "json" ? JSON.stringify({ ...line(1), quantity: 0 }) : lineXml({ ...line(1), quantity: 0 }));
    const text = format === "json" ? `{"order":"O-1","lines":[${rows.join(",")}]}`
      : `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" xmlns:m="${SOAP_NS}"><s:Body><m:Order${element}>${rows.join("")}</m:Order${element}></s:Body></s:Envelope>`;
    const body = Buffer.from(text);
    built.set(key, (found = { body, hash: hashOf(body) }));
  }
  return found;
}

const ORDER = {
  type: "object", required: ["order", "lines"], additionalProperties: false,
  properties: {
    order: { type: "string", maxLength: 40 },
    lines: {
      type: "array", minItems: 1,
      items: {
        type: "object", required: ["id", "sku", "quantity", "price", "currency"], additionalProperties: false,
        properties: {
          id: { type: "integer", minimum: 0 }, sku: { type: "string", pattern: "^SKU-[0-9]{6}$" }, quantity: { type: "integer", minimum: 1, maximum: 40 },
          price: { type: "number", minimum: 0 }, currency: { type: "string", enum: CURRENCIES }, note: { type: "string", maxLength: 200 },
        },
      },
    },
  },
};
export const bulkSpec = () => ({
  openapi: "3.0.3", info: { title: "Real-world bulk orders", version: "1.0.0" },
  paths: { "/orders": { post: {
    operationId: "createOrders",
    parameters: ["size", "invalid", "pace"].map((name) => ({ name, in: "query", required: false, schema: { type: "string" } })),
    requestBody: { required: true, content: { "application/json": { schema: ORDER } } },
    responses: { "200": { description: "The orders as booked", content: { "application/json": { schema: ORDER } } } },
  } } },
});
export function bulkWsdl(address: string) {
  const element = (name: string) => `<xsd:element name="${name}"><xsd:complexType><xsd:sequence><xsd:element name="line" type="tns:Line" maxOccurs="unbounded"/></xsd:sequence></xsd:complexType></xsd:element>`;
  return `<definitions xmlns="http://schemas.xmlsoap.org/wsdl/" xmlns:soap="http://schemas.xmlsoap.org/wsdl/soap/" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:tns="${SOAP_NS}" targetNamespace="${SOAP_NS}" name="RwBulk">
  <types><xsd:schema targetNamespace="${SOAP_NS}" elementFormDefault="qualified">
    <xsd:simpleType name="Sku"><xsd:restriction base="xsd:string"><xsd:pattern value="SKU-[0-9]{6}"/></xsd:restriction></xsd:simpleType>
    <xsd:simpleType name="Quantity"><xsd:restriction base="xsd:int"><xsd:minInclusive value="1"/><xsd:maxInclusive value="40"/></xsd:restriction></xsd:simpleType>
    <xsd:simpleType name="Currency"><xsd:restriction base="xsd:string">${CURRENCIES.map((c) => `<xsd:enumeration value="${c}"/>`).join("")}</xsd:restriction></xsd:simpleType>
    <xsd:complexType name="Line"><xsd:sequence><xsd:element name="id" type="xsd:int"/><xsd:element name="sku" type="tns:Sku"/><xsd:element name="quantity" type="tns:Quantity"/><xsd:element name="price" type="xsd:decimal"/><xsd:element name="currency" type="tns:Currency"/><xsd:element name="note" type="xsd:string" minOccurs="0"/></xsd:sequence></xsd:complexType>
    ${element("OrderRequest")}${element("OrderResponse")}</xsd:schema></types>
  <message name="In"><part name="body" element="tns:OrderRequest"/></message><message name="Out"><part name="body" element="tns:OrderResponse"/></message>
  <portType name="Port"><operation name="Order"><input message="tns:In"/><output message="tns:Out"/></operation></portType>
  <binding name="Binding" type="tns:Port"><soap:binding style="document" transport="http://schemas.xmlsoap.org/soap/http"/><operation name="Order"><soap:operation soapAction="${SOAP_NS}:Order" style="document"/><input><soap:body use="literal"/></input><output><soap:body use="literal"/></output></operation></binding>
  <service name="RwBulk"><port name="Port" binding="tns:Binding"><soap:address location="${address}"/></port></service></definitions>`;
}

/**
 * How the backend treats one exchange, from its id: 60 % answer after 50 to 450 ms; 15 % leave the request unread for
 * 500 ms; 15 % send their answer in ten parts over two seconds; 10 % take 3 to 8 s. Each holds a different thing in
 * the gateway: a slot, the request, the response, all of them for long.
 */
export function pace(id: string): { delay: number; unread: number; drip: number } {
  const kind = fraction(id, "pace");
  const u = fraction(id, "delay");
  if (kind < 0.6) return { delay: 50 + 400 * u, unread: 0, drip: 0 };
  if (kind < 0.75) return { delay: 0, unread: 500, drip: 0 };
  if (kind < 0.9) return { delay: 50, unread: 0, drip: 200 };
  return { delay: 3000 + 5000 * u, unread: 0, drip: 0 };
}

let requests = 0;
async function answer(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/healthz") return new Response("ok");
  requests++;
  const format: Format = url.pathname.startsWith("/soap") ? "soap" : "json";
  const q = url.searchParams;
  // SOAP has one address and no query: its size travels in a header the gateway forwards.
  const size = (q.get("size") ?? request.headers.get("x-rw-size") ?? "2k") as Size;
  const invalid = (q.get("invalid") ?? request.headers.get("x-rw-invalid")) === "1";
  const { delay, unread, drip } = pace(request.headers.get("x-rw-id") ?? "");
  if (unread) await Bun.sleep(unread);
  const received = new Uint8Array(await request.arrayBuffer());
  if (delay) await Bun.sleep(delay);
  const { body } = document(format, size, "Response", invalid);
  const headers = { "content-type": format === "json" ? "application/json" : "text/xml; charset=utf-8", "x-rw-request-hash": hashOf(received), "x-rw-origin": "bulk" };
  if (!drip) return new Response(body as BodyInit, { headers });
  const part = Math.ceil(body.length / 10);
  let sent = 0;
  return new Response(new ReadableStream({
    async pull(controller) {
      if (sent) await Bun.sleep(drip);
      controller.enqueue(body.subarray(sent, sent + part));
      if ((sent += part) >= body.length) controller.close();
    },
  }), { headers });
}

if (import.meta.main) {
  const processes = Number(process.env.RW_BULK_PROCESSES ?? 4);
  if (process.env.RW_BULK_CHILD) {
    for (const format of ["json", "soap"] as const) for (const size of ["2k", "500k", "5m"] as const) document(format, size, "Response");
    Bun.serve({ port: Number(process.env.RW_BULK_PORT ?? 19084), hostname: "0.0.0.0", reusePort: true, idleTimeout: 120, maxRequestBodySize: 64 << 20, fetch: answer });
    setInterval(() => process.send?.(requests), 1000);
  } else {
    const answered = new Array<number>(processes).fill(0);
    const children = answered.map((_, i) => Bun.spawn([process.execPath, import.meta.path], { env: { ...process.env, RW_BULK_CHILD: "1" }, stdout: "inherit", stderr: "inherit", ipc: (n) => { answered[i] = Number(n); } }));
    Bun.serve({ port: Number(process.env.RW_BULK_STATS_PORT ?? 19089), hostname: "0.0.0.0", fetch: () => Response.json({ requests: answered.reduce((sum, n) => sum + n, 0) }) });
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => { for (const child of children) child.kill(); process.exit(0); });
    console.log(`[bulk] ${processes} processes`);
    await Promise.race(children.map((child) => child.exited));
    process.exit(1);
  }
}