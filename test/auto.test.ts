import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { isEdited, readPlan } from "../src/plan.js";
import { cli, project, radiosonde, read, TSCONFIG, write } from "./helpers.js";

const SERVICE = `import { save } from "./order.repository.js";
export async function place(id: string) { await save(id); await save("x" + id); return id; }
`;
const REPOSITORY = `const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export async function save(id: string) { await sleep(3); return id; }
`;
/** `place` now notifies, through a function that only passes the call on. */
const NOTIFY = `import { deliver } from "./mail.js";
export async function notify(id: string) { return deliver(id); }
export const subject = (id: string) => "Order " + id;
`;
const MAIL = `const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
export async function deliver(id: string) { await sleep(4); return id; }
`;
const MAIN = `import { place } from "./order.service.js";
for (let i = 0; i < 12; i++) if ((await place("a" + i)) !== "a" + i) throw new Error("wrong result");
`;
const PLAN = "radiosonde.plan.yaml";
const RUN = `${process.execPath} ${path.resolve("node_modules/typescript/bin/tsc")} && ${process.execPath} dist/main.js`;

/** A project whose plan is applied. */
function applied(config: object = {}) {
  const root = project({
    "tsconfig.json": TSCONFIG,
    "radiosonde.config.json": JSON.stringify({ verify: { command: RUN }, ...config }),
    "src/order.service.ts": SERVICE,
    "src/order.repository.ts": REPOSITORY,
    "src/main.ts": MAIN,
    [PLAN]: "# ours\nversion: 1\nspans:\n  - function: place\n  - function: save\n    file: src/order.repository.ts\nexcluded:\n  - function: sleep\n    file: src/order.repository.ts\n",
  });
  expect(radiosonde(root, "apply", "--yes").stderr).toBe("");
  return root;
}
function addNotify(root: string) {
  write(root, "src/notify.ts", NOTIFY);
  write(root, "src/mail.ts", MAIL);
  write(root, "src/order.service.ts", `import { notify } from "./notify.js";\n${read(root, "src/order.service.ts").replace('await save("x" + id);', "await notify(id);")}`);
}
/** Answers like a coding agent: reads the questions, then decides. */
function answer(root: string, ...spans: string[]) {
  const { messages } = JSON.parse(radiosonde(root, "auto", "--dry-run", "--json").stdout) as { messages: string[] };
  const ids = messages.flatMap((m) => [...m.matchAll(/^\{"id":"([^"]+)","signature"/gm)].map((x) => x[1]!));
  write(root, "answers.json", JSON.stringify({ decisions: ids.map((id) => ({ id, category: "utility", instrument: spans.some((s) => id.endsWith(`#${s}`)), reason: "because" })) }));
  return ids;
}
const auto = (root: string, ...args: string[]) => {
  const r = radiosonde(root, "auto", "--answers", path.join(root, "answers.json"), "--yes", "--json", ...args);
  return { status: r.status, stderr: r.stderr, report: r.stdout ? JSON.parse(r.stdout) : undefined };
};
const files = (root: string) => Object.fromEntries([PLAN, ...fs.readdirSync(`${root}/src`).map((f) => `src/${f}`)].map((f) => [f, read(root, f)]));

describe("auto", () => {
  it("decides about new functions, applies, verifies, drops noise, and then has nothing left to do", () => {
    const root = applied();
    addNotify(root);
    expect(answer(root, "notify", "deliver")).toEqual(["src/mail.ts#sleep", "src/mail.ts#deliver", "src/notify.ts#notify", "src/notify.ts#subject"]);
    const { status, report } = auto(root);
    expect(status).toBe(0);
    expect(report).toMatchObject({
      ok: true,
      spans: [{ function: "src/mail.ts#deliver", reason: "because", observed: { count: 12 } }],
      // `notify` only passes the call on, which the measurement shows.
      dropped: [{ function: "src/notify.ts#notify", new: true, reason: expect.stringMatching(/^Measured: covers the same time/) }],
      files: [PLAN, "src/mail.ts"],
      also: { added: [], removed: [] },
      problems: [],
    });
    // The last run is one without the dropped span.
    expect(report.verification.run.observed.map((x: { function: string }) => x.function)).not.toContain("src/notify.ts#notify");
    expect(read(root, "src/notify.ts")).toBe(NOTIFY);
    expect(read(root, PLAN)).toContain("# ours");
    expect(radiosonde(root, "check", "--strict").status).toBe(0);

    const before = files(root);
    const again = radiosonde(root, "auto", "--yes");
    expect([again.status, again.stderr, again.stdout]).toEqual([0, "", expect.stringContaining("Nothing to do")]);
    expect(files(root)).toEqual(before);
  });

  it("also drops spans that were there before, unless they are locked", () => {
    for (const locked of [false, true]) {
      const root = applied();
      addNotify(root);
      write(root, PLAN, read(root, PLAN).replace("excluded:", `  - function: deliver\n  - function: notify\n${locked ? "    locked: true\n" : ""}excluded:`));
      expect(radiosonde(root, "apply", "--yes").status).toBe(0);
      answer(root);
      expect(auto(root).report).toMatchObject({ ok: true, spans: [], dropped: locked ? [] : [{ function: "src/notify.ts#notify", new: false }] });
      expect(read(root, "src/notify.ts").includes("traced")).toBe(locked);
    }
  });

  it("follows renamed functions and removes entries of deleted ones", () => {
    const root = applied();
    fs.renameSync(`${root}/src/order.repository.ts`, `${root}/src/order.store.ts`);
    write(root, "src/order.service.ts", read(root, "src/order.service.ts").replace("order.repository", "order.store"));
    write(root, PLAN, `${read(root, PLAN)}  - function: old\n`);
    answer(root);
    const { report } = auto(root);
    expect(report).toMatchObject({ ok: true, followed: [{ from: "src/order.repository.ts#save", to: "src/order.store.ts#save" }], gone: expect.arrayContaining(["old"]), also: { added: [], removed: [] } });
    // The span is still there, under the same name.
    expect(read(root, "src/order.store.ts")).toContain('traced("save", saveImpl)');
  });

  it("puts everything back when the run or the project's check fails", () => {
    const root = applied();
    addNotify(root);
    answer(root, "deliver");
    const before = files(root);
    const failed = auto(root, "--command", `${RUN} && exit 3`);
    expect(failed).toMatchObject({ status: 1, report: { ok: false, undone: expect.any(String), verification: { run: { failures: [expect.stringContaining("code 3")] } } } });
    expect(files(root)).toEqual(before);
    write(root, "radiosonde.config.json", JSON.stringify({ apply: { checkCommand: `${process.execPath} -e "process.exit(/traced/.test(require('fs').readFileSync('src/mail.ts', 'utf8')) ? 1 : 0)"`, wrap: "auto" } }));
    const rejected = auto(root);
    // The other form of the wrapper passes this check.
    expect(rejected.report).toMatchObject({ ok: true });
    write(root, "src/mail.ts", MAIL);
    write(root, PLAN, before[PLAN]!);
    write(root, "radiosonde.config.json", JSON.stringify({ apply: { checkCommand: `${process.execPath} -e "process.exit(/radiosonde/.test(require('fs').readFileSync('src/mail.ts', 'utf8')) ? 1 : 0)"` } }));
    expect(auto(root)).toMatchObject({ status: 1, stderr: expect.stringContaining("undone") });
    expect(files(root)).toEqual(before);
  });

  it("does nothing off a terminal without consent, or without answers for every function", () => {
    const root = applied();
    addNotify(root);
    const before = files(root);
    const refused = radiosonde(root, "auto");
    expect([refused.status, refused.stderr]).toEqual([1, expect.stringContaining("--yes")]);
    write(root, "answers.json", '{"decisions":[]}');
    expect(auto(root)).toMatchObject({ status: 1, stderr: expect.stringContaining("leave out 4") });
    expect(files(root)).toEqual(before);
  });

  it("keeps a plan that Radiosonde wrote unedited, and says when nothing was run", () => {
    const root = applied({ llm: { provider: "static" } });
    expect(radiosonde(root, "plan", "--force").status).toBe(0);
    radiosonde(root, "apply", "--yes");
    addNotify(root);
    const r = radiosonde(root, "auto", "--yes", "--no-run");
    expect([r.status, r.stdout]).toEqual([0, expect.stringContaining("The application was not run")]);
    expect(isEdited(readPlan(`${root}/${PLAN}`)!)).toBe(false);
  });

  it("undoes its changes when it is interrupted", async () => {
    const root = applied();
    addNotify(root);
    answer(root, "deliver");
    const before = files(root);
    const child = spawn(process.execPath, [cli, "auto", "--yes", "--answers", `${root}/answers.json`, "--root", root, "--command", `${process.execPath} -e "require('fs').writeFileSync('running', ''); setTimeout(() => {}, 60000)"`], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr += d));
    while (!fs.existsSync(`${root}/running`)) await new Promise((r) => setTimeout(r, 50));
    expect(files(root)).not.toEqual(before);
    child.kill("SIGINT");
    expect(await new Promise((r) => child.on("close", r))).toBe(1);
    expect(stderr).toContain("Interrupted");
    expect(files(root)).toEqual(before);
  });
});
