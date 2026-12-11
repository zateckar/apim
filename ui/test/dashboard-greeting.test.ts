import { describe, expect, test } from "bun:test";
import { greetingFor } from "../src/portal/dashboard";

/** The dashboard's greeting, the predecessor's: the time of day and a first name worth saying. */
describe("the dashboard greeting", () => {
  const at = (hour: number) => new Date(2026, 11, 11, hour, 0, 0);

  test("follows the time of day", () => {
    expect(greetingFor(at(9), { name: "Jana Nováková" })).toBe("Good morning, Jana");
    expect(greetingFor(at(14), { name: "Jana Nováková" })).toBe("Good afternoon, Jana");
    expect(greetingFor(at(20), { name: "Jana Nováková" })).toBe("Good evening, Jana");
  });

  test("prefers the mailbox's first name, skipping the markers an account carries", () => {
    expect(greetingFor(at(9), { name: "Matuszek Rudolf", email: "ext.rudolf.matuszek@example.com" })).toBe(
      "Good morning, Rudolf",
    );
    expect(greetingFor(at(9), { email: "svc.2.payments@example.com" })).toBe("Good morning, Payments");
  });

  test("falls back to the username, then to nobody in particular", () => {
    expect(greetingFor(at(9), { name: "", username: "pavel" })).toBe("Good morning, Pavel");
    expect(greetingFor(at(9), {})).toBe("Good morning, there");
  });
});
