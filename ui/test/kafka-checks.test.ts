import { expect, test } from "bun:test";
import type { HistoryEntry } from "../src/lib/kafka";
import { readFailure, validReadCheck, type ReadCheck } from "../src/lib/kafka-checks";

test("Kafka assertions evaluate every record and never turn missing data or a write into a pass", () => {
  const check: ReadCheck = { name: "order shape", minimum: 2, header: "Type", fields: {"/a~1b/0": "number"} };
  expect(validReadCheck(check)).toBe(true);
  expect(validReadCheck({ ...check, fields: {"bad": "number"} })).toBe(false);
  expect(validReadCheck({ ...check, minimum: 0 })).toBe(false);
  const item = { partition: 0, offset: 1, key: null, timestamp: null, headers: [{ key: "Type", value: "order" }], value: '{"a/b":[1]}' };
  const entry: HistoryEntry = { action: "consume", ok: true, response: { items: [item, item] },
    id: "1", topic: "orders", at: "", environment: "dev", principal: null, operation: "read", request: {}, summary: "" };
  expect(readFailure(check, entry)).toBeNull();
  for (const bad of [null, {headers: {}}, {...item, headers: [null]}, {...item, key: {}}, {...item, headers: [{key:"Type", value:{}}]}]) {
    const broken = { ...entry, response: { items: [item,bad] } };
    expect(readFailure({...check, header:"", fields:{}}, broken)).toContain("Record 2");
    expect(readFailure(check, broken)).toContain("Record 2");
  }
  expect(readFailure(check, { ...entry, omitted: true })).toBeTruthy();
  expect(readFailure(check, { ...entry, action: "produce" })).toBeTruthy();
  for (const change of [{ headers: [{key: "type", value:"order"}] }, { value: "{}" }, { value: "invalid" },
      { valueTruncated: true }, { valueEncoding: "base64" }]) {
    expect(readFailure(check, { ...entry, response: { items: [item, { ...item, ...change }] } })).toContain("Record 2");
  }
});
