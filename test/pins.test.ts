import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

/**
 * One version of each runtime, named everywhere it runs. A tag left behind builds and tests one thing and
 * deploys another: the lifecycle suite ran Debian's own NGINX for as long as nothing compared the two.
 */
const root = `${import.meta.dir}/..`;
const files = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard", "--", ".github", "docker", "scripts", "realworld", "*.yml"], { cwd: root })
  .stdout.toString().split("\n").filter(Boolean);

function versions(pattern: RegExp): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const file of files) {
    let text: string;
    try {
      text = readFileSync(`${root}/${file}`, "utf8");
    } catch {
      continue; // deleted in the working tree
    }
    for (const match of text.matchAll(pattern)) found.set(match[1]!, [...(found.get(match[1]!) ?? []), file]);
  }
  return found;
}

describe("pinned runtimes", () => {
  for (const [name, pattern, atLeast] of [
    ["NGINX", /\bnginx:(\w[\w.]*)/g, 6],
    ["Bun", /(?:oven\/bun:|bun-version: "|BUN_VERSION: "|bun_version=)([\w.]+)/g, 8],
    ["Rust", /(?:(?<!-)\brust:|toolchain install |cargo \+|rust_version=)([\w.]+)/g, 5],
  ] as const) {
    test(`${name} is one exact version everywhere`, () => {
      const found = versions(pattern);
      expect([...found.keys()]).toHaveLength(1);
      expect([...found.keys()][0]).toMatch(/^\d+\.\d+\.\d+$/);
      expect([...found.values()][0]!.length).toBeGreaterThanOrEqual(atLeast);
    });
  }
});