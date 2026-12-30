import { describe, expect, test } from "bun:test";
import { within, type Window } from "../realworld/planned.ts";

/** The soak counts what fails in these windows apart, so one too wide would hide a real loss. */
describe("planned interruptions of the soak", () => {
  const list: Window[] = [
    { at: "02:00", minutes: 7, gateway: "https://api.example", what: "gateway" },
    { at: "02:20", minutes: 10, gateway: "portal", what: "portal" },
    { at: "03:10", minutes: 7, day: 0, gateway: "/dev-2", what: "weekly" },
    { at: "23:58", minutes: 5, gateway: "https://night.example", what: "midnight" },
  ];
  // 2026-12-27 is a Sunday.
  const at = (time: string, day = "2026-12-27") => Date.parse(`${day}T${time}Z`);

  test("covers its own gateway, from its minute to its end", () => {
    expect(within(list, "https://api.example", at("02:00:01"), at("02:00:02"))).toBe("gateway");
    expect(within(list, "https://api.example", at("02:07:01"), at("02:07:02"))).toBeUndefined();
    expect(within(list, "https://other.example/dev-2", at("02:01:00"), at("02:01:01"))).toBeUndefined();
    expect(within(list, "portal", at("02:25:00"), at("02:25:01"))).toBe("portal");
  });

  test("covers a call that was open when the window began", () => {
    expect(within(list, "https://api.example", at("01:59:50"), at("02:00:05"))).toBe("gateway");
    expect(within(list, "https://api.example", at("01:59:50"), at("01:59:55"))).toBeUndefined();
  });

  test("one of a date is of that date alone", () => {
    const once: Window[] = [{ at: "23:58", on: "2026-12-29", minutes: 5, gateway: "*", what: "roll-out" }];
    expect(within(once, "portal", at("23:59:00", "2026-12-29"), at("23:59:01", "2026-12-29"))).toBe("roll-out");
    expect(within(once, "https://api.example", at("00:01:00", "2026-12-30"), at("00:01:01", "2026-12-30"))).toBe("roll-out");
    for (const day of ["2026-12-28", "2026-12-30"]) expect(within(once, "portal", at("23:59:00", day), at("23:59:01", day))).toBeUndefined();
  });

  test("keeps to its day of the week, and reaches over midnight", () => {
    expect(within(list, "https://edge.example/dev-2", at("03:12:00"), at("03:12:01"))).toBe("weekly");
    expect(within(list, "https://edge.example/dev-2", at("03:12:00", "2026-12-28"), at("03:12:01", "2026-12-28"))).toBeUndefined();
    expect(within(list, "https://night.example", at("00:02:00"), at("00:02:01"))).toBe("midnight");
    expect(within(list, "https://night.example", at("00:04:00"), at("00:04:01"))).toBeUndefined();
  });
});
