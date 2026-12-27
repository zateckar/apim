import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * typed-code: what ships has no `any`. The type checker and the compiler of the image both stop looking
 * at a value that has it, so a mistake behind one is found by a request instead of by a build.
 * `ui/test/hygiene.test.ts` holds the interface to the same.
 */
const root = join(import.meta.dir, "..");
const shipped = (Bun.JSONC.parse(readFileSync(join(root, "tsconfig.shipped.json"), "utf8")) as { include: string[] }).include;
const files = shipped
  .flatMap((entry) => [...new Bun.Glob(entry.endsWith(".ts") ? entry : `${entry.replace(/\/\*\*.*$/, "")}/**/*.ts`).scanSync({ cwd: root })])
  .map((file) => file.replaceAll("\\", "/"));

/** Comments and one-line strings away, line breaks kept: "any" is also an English word. */
const code = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "))
    .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
    .replace(/(^|[\s;,{(])\/\/.*$/gm, "$1");

const untyped = (text: string) =>
  [...code(text).matchAll(/(?::|\bas|[<,|&=])\s*any\b(?!\s*[:(.]|[ \t]+[a-z])|\bany\[\]|@ts-(?:ignore|nocheck)/g)].map(
    (match) => code(text).slice(0, match.index).split("\n").length,
  );

test("the rule sees an any where a type stands, and not the word", () => {
  for (const line of ["let a: any;", "f(x as any)", "new Map<string, any>()", "type A<T = any> = T;", "let b: string | any;", "const c: any[] = [];"]) {
    expect(untyped(line), line).toHaveLength(1);
  }
  for (const line of ["// as any other", '"id: any"', "/* a: any */", "Promise.any(all)", "`at most: any number`", "const { any } = x;"]) {
    expect(untyped(line), line).toEqual([]);
  }
});

test("nothing that ships in the control plane has an any or switches the checker off", () => {
  expect(files).toContain("control-plane/src/main.ts");
  expect(files).toContain("shared/policy.ts");
  expect(files).toContain("scripts/mint-instance.ts");
  const found = files.flatMap((file) => untyped(readFileSync(join(root, file), "utf8")).map((line) => `${file}:${line}`));
  expect(found).toEqual([]);
});
