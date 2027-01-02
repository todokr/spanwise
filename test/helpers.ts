import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll } from "vitest";
import { analyze } from "../src/analyzer/index.js";
import { loadConfig } from "../src/config.js";
import { planChanges, rollbackChanges, writeChanges } from "../src/transformer/index.js";
import type { Analysis, FunctionInfo, Plan } from "../src/types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = path.join(here, ".tmp");
export const cli = path.join(here, "..", "dist", "cli", "main.js");
const made: string[] = [];

afterAll(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

/** Creates a project below this repository, so that it finds the repository's node_modules. */
export function project(files: Record<string, string>): string {
  fs.mkdirSync(tmp, { recursive: true });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(tmp, "p-")));
  made.push(root);
  for (const [f, text] of Object.entries({ "package.json": '{"name":"app","type":"module"}', ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), text);
  }
  return root;
}

export const TSCONFIG = JSON.stringify({
  compilerOptions: { target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, skipLibCheck: true, types: ["node"], rootDir: "src", outDir: "dist" },
  include: ["src"],
});
export const SSR_TSCONFIG = JSON.stringify({
  compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", lib: ["ES2022", "DOM"], jsx: "preserve", strict: true, skipLibCheck: true, types: ["node"], noEmit: true, paths: { "~/*": ["./app/*"] } },
  include: ["app"],
});

export const analysisOf = (root: string): Analysis => analyze(root, loadConfig(root), { cache: false }).analysis;
export const fn = (a: Analysis, name: string): FunctionInfo => {
  const f = a.functions.find((x) => x.name === name);
  if (!f) throw new Error(`${name} not found in ${a.functions.map((x) => x.name).join(", ")}`);
  return f;
};

export const planOf = (spans: (string | { function: string; file?: string; name?: string })[]): Plan =>
  ({
    version: 1,
    generator: { provider: "test", input: "", output: "" },
    spans: spans.map((s) => ({ category: "business_operation", reason: "", ...(typeof s === "string" ? { function: s } : s) })),
    excluded: [],
  }) as unknown as Plan;

export function apply(root: string, spans: Parameters<typeof planOf>[0]) {
  const set = planChanges(root, loadConfig(root), planOf(spans));
  writeChanges(set);
  return set;
}
export function rollback(root: string, only?: string[]) {
  const set = rollbackChanges(root, loadConfig(root), only);
  writeChanges(set);
  return set;
}

export const read = (root: string, file: string): string => fs.readFileSync(path.join(root, file), "utf8");
export const write = (root: string, file: string, text: string): void => fs.writeFileSync(path.join(root, file), text);

export const radiosonde = (root: string, ...args: string[]) => spawnSync(process.execPath, [cli, ...args, "--root", root], { encoding: "utf8", input: "" });
export const node = (root: string, ...args: string[]): string => execFileSync(process.execPath, args, { cwd: root, encoding: "utf8" });
