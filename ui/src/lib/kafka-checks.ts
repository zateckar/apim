import { evaluate, validExpectations, type Expectations } from "../../../shared/checks";
import { PLAYGROUND_MAX_MESSAGES } from "../../../shared/kafka";
import { validKafkaRecord, type HistoryEntry } from "./kafka";

export interface ReadCheck {
  name: string;
  minimum: number;
  header: string;
  fields: NonNullable<Expectations["fields"]>;
}

export function validReadCheck(test: ReadCheck): boolean {
  return !!test && typeof test.name === "string" && !!test.name.trim() && test.name.length <= 80 &&
    Number.isInteger(test.minimum) && test.minimum >= 1 && test.minimum <= PLAYGROUND_MAX_MESSAGES &&
    typeof test.header === "string" && /^[a-zA-Z0-9._-]{0,80}$/.test(test.header) &&
    !!test.fields && validExpectations({ status: 200, fields: test.fields }) &&
    Object.keys(test).every(k => ["name","minimum","header","fields"].includes(k));
}

export function readFailure(test: ReadCheck, entry: HistoryEntry | null): string | null {
  if (!entry || entry.action !== "consume") return "Select a read";
  if (!entry.ok || entry.omitted) return "No complete read";
  const { items } = (entry.response ?? {}) as { items?: unknown };
  if (!Array.isArray(items) || items.length < test.minimum) return "Expected at least " + test.minimum + " records";
  for (const [index, item] of items.entries()) {
    const prefix = "Record " + (index + 1) + " · ";
    if (!validKafkaRecord(item)) return prefix + "Incomplete record";
    if (test.header && !item.headers.some(h => h.key === test.header)) return prefix + "Missing " + test.header;
    if (Object.keys(test.fields).length) {
      if (item.valueEncoding === "base64" || item.valueTruncated) {
        return prefix + "No complete JSON value";
      }
      const failures = evaluate({status: 200, fields: test.fields}, 200, {}, item.value, false);
      if (failures.length) return prefix + failures.join(", ");
    }
  }
  return null;
}
