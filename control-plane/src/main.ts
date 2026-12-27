/**
 * The control plane as one program (runtime-configuration, "The control plane image is one compiled
 * program"). Its image has no shell, no `curl` and no `bun`, so whatever a deployment runs beside the
 * server is a command here. Each is imported only when asked for: a health check every fifteen seconds
 * must not load the portal.
 */
const COMMANDS: Record<string, (args: string[]) => unknown> = {
  serve: async () => (await import("./server.ts")).serve(),
  healthcheck: async () => {
    const url = `http://127.0.0.1:${process.env.PORT || 8080}/readyz`;
    const ready = await fetch(url, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false);
    process.exit(ready ? 0 : 1);
  },
  "mint-instance": async (args) => (await import("../../scripts/mint-instance.ts")).mintInstance(args),
  backup: async (args) => (await import("../../scripts/backup.ts")).backup(args),
  "restore-drill": async (args) => (await import("../../scripts/restore-drill.ts")).drill(args),
  "archive-audit": async (args) => (await import("../../scripts/archive-audit.ts")).archive(args),
};

const [name = "serve", ...args] = process.argv.slice(2);
const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
if (!command) {
  console.error(`no command "${name}"; there are ${Object.keys(COMMANDS).join(", ")}`);
  process.exit(2);
}
await command(args);

export {};
