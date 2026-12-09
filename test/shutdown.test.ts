import { describe, expect, test } from "bun:test";
import { DEFAULT_GRACE_MS, drain, onShutdown } from "../shared/shutdown.ts";

/*
 * The access log's flush on an orderly stop is a gateway behaviour: `data-plane-rust/src/tests/
 * shutdown.rs` tests that the log task writes what was queued when the last sender goes, and the
 * gateway's stop waits for that task. The Bun gateway's `AccessLogWriter` is not tested here.
 */

/**
 * Orderly shutdown.
 *
 * The defect these guard against was not a logic error anywhere — it was the absence of a
 * `process.on("SIGTERM")` in either plane, which on PID 1 means the kernel discards the signal and
 * the container runtime hard-kills after its grace period. Every restart was therefore the SIGKILL
 * case, and the access log's buffered tail — a compliance record — went with it.
 *
 * So the first assertion here is deliberately about a listener existing rather than about
 * behaviour: it is the one fact whose absence caused the outage, and the one a future refactor
 * could quietly remove without failing anything else.
 */

/** A signal is emitted rather than raised: raising one would take the test runner with it. */
function raise(signal: "SIGTERM" | "SIGINT"): void {
  process.emit(signal as never);
}

describe("the signal handler", () => {
  test("a handler is installed for both signals, which is the whole fix", () => {
    const before = {
      term: process.listenerCount("SIGTERM"),
      int: process.listenerCount("SIGINT"),
    };
    const off = onShutdown("t", () => {}, { exit: () => {} });
    try {
      expect(process.listenerCount("SIGTERM")).toBe(before.term + 1);
      expect(process.listenerCount("SIGINT")).toBe(before.int + 1);
    } finally {
      off();
    }
    // The disposer has to work, or every test below leaks a listener into the next one.
    expect(process.listenerCount("SIGTERM")).toBe(before.term);
    expect(process.listenerCount("SIGINT")).toBe(before.int);
  });

  test("SIGTERM runs the wind-down and exits 0", async () => {
    let wound = 0;
    const codes: number[] = [];
    const off = onShutdown("t", () => void wound++, { exit: (code) => codes.push(code) });
    try {
      raise("SIGTERM");
      await Bun.sleep(20);
      expect(wound).toBe(1);
      expect(codes).toEqual([0]);
    } finally {
      off();
    }
  });

  test("an async wind-down is awaited before the exit", async () => {
    const order: string[] = [];
    const off = onShutdown(
      "t",
      async () => {
        await Bun.sleep(30);
        order.push("wound");
      },
      { exit: () => order.push("exit") },
    );
    try {
      raise("SIGTERM");
      await Bun.sleep(10);
      expect(order).toEqual([]);
      await Bun.sleep(60);
      expect(order).toEqual(["wound", "exit"]);
    } finally {
      off();
    }
  });

  test("a second signal exits immediately rather than waiting out the first", async () => {
    let wound = 0;
    const codes: number[] = [];
    const off = onShutdown(
      "t",
      async () => {
        wound++;
        await Bun.sleep(200);
      },
      { exit: (code) => codes.push(code) },
    );
    try {
      raise("SIGTERM");
      await Bun.sleep(10);
      raise("SIGINT");
      // The wind-down ran once, and the impatient operator got their exit without waiting for it.
      expect(wound).toBe(1);
      expect(codes).toEqual([1]);
    } finally {
      off();
    }
  });

  test("a wind-down that hangs still exits, so a handled stop is never a worse outage", async () => {
    const codes: number[] = [];
    const off = onShutdown("t", () => new Promise<void>(() => {}), {
      graceMs: 40,
      exit: (code) => codes.push(code),
    });
    try {
      raise("SIGTERM");
      await Bun.sleep(120);
      expect(codes).toEqual([1]);
    } finally {
      off();
    }
  });

  test("a wind-down that throws is reported and exits non-zero", async () => {
    const codes: number[] = [];
    const said: string[] = [];
    const off = onShutdown(
      "t",
      () => {
        throw new Error("the disk went away");
      },
      { exit: (code) => codes.push(code), log: (m) => said.push(m) },
    );
    try {
      raise("SIGTERM");
      await Bun.sleep(20);
      expect(codes).toEqual([1]);
      expect(said.join("\n")).toContain("the disk went away");
    } finally {
      off();
    }
  });

  test("the default grace is inside a container runtime's default patience", () => {
    // The runtime's own default is 10s. A grace at or above it turns every stop back into the
    // SIGKILL this module exists to stop producing.
    expect(DEFAULT_GRACE_MS).toBeLessThan(10_000);
  });
});

describe("draining a listener", () => {
  test("returns once the server has stopped", async () => {
    let stopped = false;
    await drain({ stop: () => void (stopped = true) }, 1000);
    expect(stopped).toBe(true);
  });

  test("gives up on a stop that never resolves, so what comes after it still runs", async () => {
    const started = Date.now();
    await drain({ stop: () => new Promise<void>(() => {}) }, 40);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

