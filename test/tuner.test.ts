import path from "node:path";
import { describe, expect, it } from "vitest";
import { movePlanEntries } from "../src/plan.js";
import { tune } from "../src/tuner/index.js";
import { readTraces } from "../src/tuner/traces.js";
import type { RecordedSpan } from "../src/verifier/records.js";
import { analysisOf, planOf, project, radiosonde, read, TSCONFIG, write } from "./helpers.js";

const root = project({
  "tsconfig.json": TSCONFIG,
  "src/shop.ts": `declare const wait: (ms: number) => Promise<void>;
export async function handle(id: string) { return checkout(id); }
export async function checkout(id: string) { check(id); await price(id); await ship(id); await pack([id]); return fee(1); }
export const check = (id: string) => id.length > 0;
export async function price(id: string) { await wait(1); return id; }
export async function ship(id: string) { await wait(1); return id; }
export async function pack(ids: string[]) { for (const id of ids) await packOne(id); }
export async function packOne(id: string) { await wait(1); return id; }
export function fee(n: number): number { return n <= 0 ? 0 : fee(n - 1); }
export async function report() { return inTransaction(() => wait(1)); }
export async function audit() { return inTransaction(() => wait(1)); }
export async function inTransaction(f: () => Promise<void>) { await f(); }
`,
});
const analysis = analysisOf(root);

type Tree = [name: string, start: number, ms: number, ...rest: (Tree | Partial<RecordedSpan>)[]];
/** Records the same trace three times, the fewest calls that count. */
const record = (tree: Tree, copies = 3): RecordedSpan[] =>
  Array.from({ length: copies }, (_, i) => {
    const spans: RecordedSpan[] = [];
    const add = ([name, start, ms, ...rest]: Tree, parent?: string): void => {
      const span = String(spans.length);
      spans.push({ trace: `${tree[0]}${i}`, span, ...(parent && { parent }), name, scope: "radiosonde", start, ms, ended: true, ...Object.assign({}, ...rest.filter((r) => !Array.isArray(r))) });
      for (const r of rest) if (Array.isArray(r)) add(r, span);
    };
    add(tree);
    return spans;
  }).flat();
const sql = { scope: "pg", client: true } as const;
const server = { scope: "@opentelemetry/instrumentation-http", server: true } as const;
const changes = (r: ReturnType<typeof tune>) => r.suggestions.map((s) => `${s.action} ${s.function.split("#")[1]}`);

describe("suggestions from traces", () => {
  it("adds a span where time has no visible cause", () => {
    const r = tune(record(["checkout", 0, 100, ["price", 0, 30]]), analysis, planOf(["checkout", "price"]));
    expect(r.suggestions).toEqual([
      expect.objectContaining({ action: "add", function: "src/shop.ts#pack" }),
      { action: "add", function: "src/shop.ts#ship", spanName: "shop.ship", reason: "70ms of 100ms in checkout (median of 3 calls) has no span below it" },
    ]);
    // Parallel work, other instrumentation and short gaps explain the time.
    expect(changes(tune(record(["checkout", 0, 100, ["price", 0, 60], ["SELECT", 30, 65, sql]]), analysis, planOf(["checkout", "price"])))).toEqual([]);
    expect(changes(tune(record(["checkout", 0, 100, ["price", 0, 30]], 2), analysis, planOf(["checkout", "price"])))).toEqual([]);
    expect(changes(tune(record(["checkout", 0, 100, ["price", 0, 30]]), analysis, planOf(["checkout", "price"]), { minMs: 80 }))).toEqual([]);
  });

  it("looks past framework spans, but not past other spans", () => {
    const tree = (scope: string): Tree => ["checkout", 0, 100, ["middleware", 0, 99, { scope }]];
    expect(changes(tune(record(tree("@opentelemetry/instrumentation-express")), analysis, planOf(["checkout"])))).toContain("add price");
    expect(changes(tune(record(tree("prisma")), analysis, planOf(["checkout"])))).toEqual([]);
  });

  it("does not suggest what waits to be applied, or what a person locked", () => {
    const spans = record(["checkout", 0, 100]);
    const waiting = tune(spans, analysis, planOf(["checkout", "ship"]));
    expect([changes(waiting), waiting.notes]).toEqual([[], [expect.stringContaining("already adds ship")]]);
    const plan = planOf(["checkout"]);
    plan.excluded = [{ function: "ship", file: "src/shop.ts", category: "utility", reason: "", locked: true }];
    expect(changes(tune(spans, analysis, plan))).toEqual(["add pack", "add price"]);
    plan.spans[0]!.locked = true;
    expect(changes(tune(record(["checkout", 0, 0.01]), analysis, plan))).toEqual([]);
  });

  it("does not go back and forth", () => {
    const spans = record(["checkout", 0, 100, ["price", 0, 10]]);
    const plan = planOf(["checkout", "price"]);
    plan.excluded = [{ function: "ship", file: "src/shop.ts", category: "utility", reason: "Measured: did nothing visible in 3 calls, median under 0.1ms" }];
    expect(changes(tune(spans, analysis, plan))).toEqual(["add pack"]);
    // Alone in `handle`, `checkout` would only repeat it.
    const deeper = tune(record(["handle", 0, 50]), analysis, planOf(["handle"]));
    expect(changes(deeper)).toEqual(["add pack", "add price", "add ship"]);
    const single = analysisOf(project({ "tsconfig.json": TSCONFIG, "src/a.ts": "declare const w: () => Promise<void>;\nexport async function outer() { await inner(); }\nasync function inner() { await w(); }\n" }));
    const r = tune(record(["outer", 0, 50]), single, planOf(["outer"]));
    expect([changes(r), r.notes]).toEqual([[], [expect.stringContaining("probably inner")]]);
  });

  it("says so when nothing it knows can explain the time", () => {
    const own = tune(record(["ship", 0, 50]), analysis, planOf(["ship"]));
    expect([changes(own), own.notes]).toEqual([[], [expect.stringContaining("library without instrumentation")]]);
    const request = tune(record(["GET /x", 0, 50, server, ["ship", 0, 5]]), analysis, planOf(["ship"]));
    expect(request.notes).toEqual([expect.stringContaining("45ms of 50ms in GET /x (median of 3 calls) is outside every span")]);
  });

  it("finds the handler of a slow request by its route", () => {
    const app = project({
      "tsconfig.json": TSCONFIG,
      "src/app.ts": `declare const app: { get(path: string, h: (q: unknown) => Promise<void>): void }; declare const wait: () => Promise<void>;
export async function list(): Promise<void> { await wait(); }
app.get("/items", list);
`,
    });
    const a = analysisOf(app);
    expect(a.functions[0]!.routes).toEqual(["GET /items"]);
    expect(changes(tune(record(["GET /items", 0, 50, server]), a, planOf([])))).toEqual(["add list"]);
  });

  it("removes spans that did nothing or ran too often, but keeps calls that do IO and errors", () => {
    const many = (...rest: Tree[]): Tree => ["pack", 0, 30, ...Array.from({ length: 21 }, (_, i): Tree => ["packOne", i, 1, ...rest])];
    const r = tune(record(["checkout", 0, 31, ["check", 0, 0.02], many()]), analysis, planOf(["checkout", "check", "pack", "packOne"]));
    expect(r.suggestions).toEqual([
      expect.objectContaining({ action: "exclude", spanName: "check", reason: "Measured: did nothing visible in 3 calls, median under 0.1ms" }),
      expect.objectContaining({ action: "exclude", spanName: "packOne", reason: "Measured: ran up to 21× in one trace, median 1ms" }),
    ]);
    expect(r.spansPerTrace).toEqual({ median: 24, max: 24, after: { median: 2, max: 2 } });

    const io = tune(record(many(["SELECT", 0, 1, sql])), analysis, planOf(["pack", "packOne"]));
    expect([changes(io), io.notes]).toEqual([[], [expect.stringContaining("packOne ran up to 21×")]]);
    expect(changes(tune(record(["check", 0, 0.02, { error: true }]), analysis, planOf(["check"])))).toEqual([]);
  });

  it("removes one of two spans for the same time", () => {
    const plan = planOf(["handle", "checkout"]);
    expect(tune(record(["handle", 0, 10, ["checkout", 0.1, 9.8]]), analysis, plan).suggestions).toEqual([
      expect.objectContaining({ action: "exclude", spanName: "handle", reason: "Measured: covers the same time as checkout: only 0.2ms of 10ms is its own, median of 3 calls" }),
    ]);
    // It has work of its own, or fails where the other does not.
    expect(changes(tune(record(["handle", 0, 10, ["checkout", 0, 8]]), analysis, plan))).toEqual([]);
    expect(changes(tune(record(["handle", 0, 10, { error: true }, ["checkout", 0, 10]]), analysis, plan))).toEqual([]);
    // The traces show one call, but the code can make more.
    expect(changes(tune(record(["pack", 0, 10, ["packOne", 0, 10]]), analysis, planOf(["pack", "packOne"])))).toEqual([]);
    expect(changes(tune(record(["checkout", 0, 10, ["price", 0, 10]]), analysis, planOf(["checkout", "price", "ship"])))).toEqual([]);
  });

  it("keeps the operations rather than the helper they all go through", () => {
    const spans = [...record(["report", 0, 10, ["inTransaction", 0, 10]]), ...record(["audit", 0, 10, ["inTransaction", 0, 10]])];
    expect(changes(tune(spans, analysis, planOf(["report", "audit", "inTransaction"])))).toEqual(["exclude inTransaction"]);
  });

  it("judges the plan as it is now, not as it was when the traces were recorded", () => {
    const r = tune(record(["handle", 0, 100, ["checkout", 0, 100, ["price", 0, 99]]]), analysis, planOf(["checkout"]));
    expect(r).toMatchObject({ unknown: ["handle", "price"], spansPerTrace: { max: 1 } });
  });
});

describe("trace files", () => {
  it("reads OTLP/JSON, whole or one object per line", () => {
    const dir = project({});
    const otlp = JSON.stringify({
      resourceSpans: [
        {
          resource: { attributes: [] },
          scopeSpans: [
            { scope: { name: "radiosonde" }, spans: [{ traceId: "t", spanId: "a", parentSpanId: "", name: "checkout", kind: 1, startTimeUnixNano: "1798813566913000000", endTimeUnixNano: "1798813566915500000", status: { code: 2 } }] },
            { scope: { name: "pg" }, spans: [{ traceId: "t", spanId: "b", parentSpanId: "a", name: "SELECT", kind: "SPAN_KIND_CLIENT", startTimeUnixNano: "1798813566913000000", endTimeUnixNano: "1798813566914000000", attributes: [{ key: "db.query.text", value: { stringValue: "secret" } }], status: {} }] },
          ],
        },
      ],
    });
    write(dir, "one.json", otlp);
    write(dir, "lines.jsonl", `${otlp}\n${otlp}\n`);
    const spans = readTraces(path.join(dir, "one.json"));
    expect(spans).toEqual([
      { trace: "t", span: "a", name: "checkout", scope: "radiosonde", start: 1798813566913, ms: 2.5, error: true, ended: true },
      { trace: "t", span: "b", parent: "a", name: "SELECT", scope: "pg", client: true, start: 1798813566913, ms: 1, error: false, ended: true },
    ]);
    expect(readTraces(path.join(dir, "lines.jsonl"))).toHaveLength(4);
    write(dir, "other.json", '{"data":[]}');
    write(dir, "bad.txt", "hello");
    expect(() => readTraces(path.join(dir, "other.json"))).toThrow(/OTLP/);
    expect(() => readTraces(path.join(dir, "bad.txt"))).toThrow(/bad.txt:1 is not JSON/);
  });
});

describe("tune command", () => {
  it("moves plan entries and leaves the rest of the file alone", () => {
    const text = `# Ours
version: 1
generator:
  provider: static
  input: abc # keep
spans:
  - function: a
    file: src/a.ts
    name: x.a
    category: utility
    reason: old # why
    baseline: { tokens: 4, complexity: 1, calls: [], externals: [] }
excluded: []
`;
    const baseline = { tokens: 5, complexity: 1, calls: [], externals: [] };
    const moved = movePlanEntries(text, [{ to: "excluded", function: "a", file: "src/a.ts", category: "utility", name: "x.a", reason: "fast", baseline }]);
    expect(moved).toContain("# Ours\n");
    expect(moved).not.toContain("baseline");
    expect(moved).toContain("input: abc # keep\n");
    expect(moved).toContain("spans: []\nexcluded:\n  - function: a\n    file: src/a.ts\n    category: utility\n    reason: fast");
    expect(movePlanEntries(moved, [{ to: "spans", function: "a", file: "src/a.ts", category: "utility", name: "x.a", reason: "slow", baseline }])).toContain(
      "spans:\n  - function: a\n    file: src/a.ts\n    name: x.a\n    category: utility\n    reason: slow # why\n    baseline: { tokens: 5,",
    );
  });

  it("goes from recorded spans to a better plan, and only writes when told to", () => {
    const app = project({
      "package.json": '{"name":"js","type":"module"}',
      "work.js": `const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export async function order() { for (let i = 0; i < 5; i++) tiny(); await log(); await pay(); }
async function log() { await wait(1); }
export function tiny() { return 1; }
export async function pay() { await wait(100); }
for (let i = 0; i < 4; i++) await order();
`,
      "radiosonde.plan.yaml": "version: 1\nspans:\n  - function: order\n  - function: tiny\n",
    });
    const run = ["--command", `${process.execPath} work.js`];
    expect(radiosonde(app, "tune").stderr).toContain("Run `radiosonde verify` first");
    radiosonde(app, "apply", "--yes");
    expect(radiosonde(app, "verify", ...run).status).toBe(0);

    const plan = read(app, "radiosonde.plan.yaml");
    const shown = radiosonde(app, "tune");
    expect(shown.stdout).toMatch(/\+ work\.pay .*\n.* in order .*has no span below it[\s\S]*- tiny /);
    expect(read(app, "radiosonde.plan.yaml")).toBe(plan);
    expect(radiosonde(app, "tune", "nope").stderr).toContain("no suggestion for nope");

    expect(JSON.parse(radiosonde(app, "tune", "pay", "--write", "--json").stdout)).toMatchObject({ written: true, suggestions: [{ action: "add", spanName: "work.pay" }] });
    expect(read(app, "radiosonde.plan.yaml")).toContain("function: tiny");
    radiosonde(app, "tune", "--write");
    radiosonde(app, "apply", "--yes");
    const { run: after } = JSON.parse(radiosonde(app, "verify", ...run, "--json").stdout);
    expect(after.observed.map((o: { spanName: string }) => o.spanName)).toEqual(["order", "work.pay"]);
    // `order` does little besides `pay`. The next round notices.
    expect(JSON.parse(radiosonde(app, "tune", "--json").stdout).suggestions).toMatchObject([{ action: "exclude", spanName: "order" }]);
    expect(radiosonde(app, "plan", "--provider", "static").stderr).toMatch(/edited by hand/);
  });
});
