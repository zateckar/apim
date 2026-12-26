/**
 * Interruptions somebody planned: realworld/soak/ops.sh restarts gateways, the portal and backends at set times, and
 * what fails then is counted apart, so it hides nothing that fails at any other time. RW_PLANNED names the file:
 *
 *   [{ "at": "02:00", "minutes": 3, "gateway": "api.alpha.rw.test", "what": "gateway restart" }]
 *
 * `at` is UTC, daily or on `day` (0 is Sunday). `gateway` is part of an address, "portal" for the management API, or "*".
 * Only a refused, broken or cut exchange may be planned; a wrong answer is wrong at any time.
 */
import { existsSync, readFileSync } from "node:fs";

export interface Window { at: string; minutes: number; day?: number; gateway: string; what: string }

const FILE = process.env.RW_PLANNED;
let windows: Window[] = [];
let readAt = 0;

export function within(list: Window[], address: string, from: number, to: number): string | undefined {
  for (const { at, minutes, day, gateway, what } of list) {
    if (gateway !== "*" && !address.includes(gateway)) continue;
    const [hour = 0, minute = 0] = at.split(":").map(Number);
    // The window of the day the exchange began, and the one before, which may reach over midnight.
    for (const back of [0, 1]) {
      const start = new Date(from);
      start.setUTCHours(hour, minute, 0, 0);
      const begins = start.getTime() - back * 86_400_000;
      if (day !== undefined && new Date(begins).getUTCDay() !== day) continue;
      if (begins <= to && from <= begins + minutes * 60_000) return what;
    }
  }
}

/** What was planned at `address` while an exchange ran from `from` to `to`, if anything. */
export function planned(address: string, from: number, to = Date.now()): string | undefined {
  if (!FILE) return undefined;
  if (Date.now() - readAt > 30_000) {
    readAt = Date.now();
    try { windows = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : []; } catch { /* half written: the last good one stands */ }
  }
  return within(windows, address, from, to);
}
