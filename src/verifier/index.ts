import fs from "node:fs";
import path from "node:path";
import type { Config } from "../config.js";
import { resolvePlan } from "../plan.js";
import type { Analysis, Plan } from "../types.js";
import { median, round, statePath, tally, writeState } from "../util.js";
import { checkContract, type Check } from "./contract.js";
import type { RecordedSpan } from "./records.js";
import { runAndRecord } from "./run.js";

export interface VerifyReport {
  ok: boolean;
  at: string;
  /** The project's helper, tested against an in-memory exporter. */
  contract: Check[];
  /** The source compared with the plan. */
  source: { planned: number; instrumented: number; problems: string[] };
  /** The application run. Absent with `--no-run`. */
  run?: {
    command: string;
    failures: string[];
    warnings: string[];
    /** Planned functions with at least one span. */
    observed: { function: string; spanName: string; count: number; errors: number; medianMs: number; maxPerTrace: number }[];
    notObserved: string[];
    traces: number;
    /** Database and API calls recorded by other instrumentation, and those with no Radiosonde span above them. */
    clientSpans: { total: number; outside: number; top: { name: string; count: number }[] };
    spansPerTrace: { median: number; max: number };
    /** One example per distinct trace shape. */
    examples: TraceNode[];
  };
}

export interface TraceNode {
  name: string;
  radiosonde: boolean;
  ms?: number;
  error?: boolean;
  /** How many identical siblings this node stands for. */
  count: number;
  children: TraceNode[];
}

export interface VerifyOptions {
  command?: string;
  start?: string;
  readyUrl?: string;
  timeoutSeconds: number;
  verbose?: boolean;
  signal?: AbortSignal;
}

/** More spans of one function than this in one trace make it hard to read. */
export const NOISE_PER_TRACE = 20;

/** Spans of the last `verify` run, one JSON object per line. `radiosonde tune` reads them. */
export const SPANS_FILE = "spans.ndjson";

export async function verify(root: string, config: Config, analysis: Analysis, plan: Plan, helper: string | undefined, opts: VerifyOptions): Promise<VerifyReport> {
  const resolved = resolvePlan(plan, analysis);
  const planned = resolved.spans;
  const problems = [...resolved.problems];
  const live = planned.filter(({ fn, spanName }) => {
    if (fn.instrumentation?.by === "radiosonde") {
      if (fn.instrumentation.spanName === spanName) return true;
      problems.push(`${fn.name} uses the span name "${fn.instrumentation.spanName}", the plan says "${spanName}"`);
    } else if (fn.unsupported) problems.push(`${fn.name} is planned but cannot be instrumented: ${fn.unsupported}`);
    else problems.push(`${fn.name} is planned but not instrumented; run \`radiosonde apply\``);
    return false;
  });
  const plannedIds = new Set(planned.map((p) => p.fn.id));
  for (const f of analysis.functions)
    if (f.instrumentation?.by === "radiosonde" && !plannedIds.has(f.id)) problems.push(`${f.name} is instrumented but not in the plan`);

  const contract: Check[] = helper
    ? await checkContract(root, helper, config.runtime)
    : [{ name: "load the helper", ok: false, detail: "radiosonde-runtime was not found; run `radiosonde apply`" }];
  const report: VerifyReport = {
    ok: false,
    at: new Date().toISOString(),
    contract,
    source: { planned: planned.length, instrumented: live.length, problems },
  };

  if (opts.command) {
    writeState(root, "verify.log", "");
    const result = await runAndRecord({
      root,
      command: opts.command,
      ...(opts.start && { start: opts.start }),
      ...(opts.readyUrl && { readyUrl: opts.readyUrl }),
      timeoutMs: opts.timeoutSeconds * 1000,
      logFile: statePath(root, "verify.log"),
      ...(opts.verbose && { verbose: true }),
      ...(opts.signal && { signal: opts.signal }),
    });
    writeState(root, SPANS_FILE, result.spans.map((s) => `${JSON.stringify(s)}\n`).join(""));
    report.run = evaluate(opts.command, result.spans, live, analysis);
    if (result.failure) report.run.failures.unshift(`${result.failure}. Output: ${path.relative(root, statePath(root, "verify.log"))}`);
  }
  report.ok = contract.every((c) => c.ok) && !problems.length && !report.run?.failures.length;
  writeState(root, "verify.json", JSON.stringify(report, null, 2));
  return report;
}

export function evaluate(command: string, spans: RecordedSpan[], live: Omit<ReturnType<typeof resolvePlan>["spans"][number], "index">[], analysis: Analysis): NonNullable<VerifyReport["run"]> {
  const failures: string[] = [];
  const warnings: string[] = [];
  const key = (s: { trace: string }, id: string): string => `${s.trace}/${id}`;
  const byId = new Map(spans.map((s) => [key(s, s.span), s]));
  const ours = spans.filter((s) => s.scope === "radiosonde");
  const planned = new Map<string, string[]>();
  for (const { fn, spanName } of live) planned.set(spanName, [...(planned.get(spanName) ?? []), fn.id]);

  if (!ours.length) failures.push("no Radiosonde span was recorded; the command may not reach the instrumented code, or runs it in a sandbox with its own globals (Jest)");
  for (const name of new Set(ours.filter((s) => !planned.has(s.name)).map((s) => s.name))) failures.push(`unexpected span name "${name}"`);
  for (const [name, n] of tally(ours.filter((s) => !s.ended).map((s) => s.name))) failures.push(`"${name}" never ended (${n}×)`);

  // Parent check: the nearest Radiosonde ancestor must be able to reach the function in the call graph.
  const ancestor = (s: RecordedSpan): RecordedSpan | undefined => {
    let p = s.parent && byId.get(key(s, s.parent));
    while (p && p.scope !== "radiosonde") p = p.parent && byId.get(key(p, p.parent));
    return p || undefined;
  };
  const reach = reachability(analysis);
  const odd: string[] = [];
  for (const s of ours) {
    const p = ancestor(s);
    if (!p) continue;
    const to = planned.get(s.name) ?? [];
    const from = planned.get(p.name) ?? [];
    if (from.length && to.length && !from.some((f) => to.some((t) => f === t || reach(f).has(t)))) odd.push(`"${s.name}" ran under "${p.name}", which static analysis did not predict`);
  }
  warnings.push(...[...tally(odd)].map(([m, n]) => `${m} (${n}×)`));

  const traces = new Map<string, RecordedSpan[]>();
  for (const s of ours) traces.set(s.trace, [...(traces.get(s.trace) ?? []), s]);
  const sizes = [...traces.values()].map((t) => t.length);

  const observed = live
    .map(({ fn, spanName }) => {
      const mine = ours.filter((s) => s.name === spanName);
      const perTrace = tally(mine.map((s) => s.trace));
      return {
        function: fn.id,
        spanName,
        count: mine.length,
        errors: mine.filter((s) => s.error).length,
        medianMs: round(median(mine.flatMap((s) => (s.ms === undefined ? [] : [s.ms])))),
        maxPerTrace: Math.max(0, ...perTrace.values()),
      };
    })
    .filter((o) => o.count);
  for (const o of observed) if (o.maxPerTrace > NOISE_PER_TRACE) warnings.push(`"${o.spanName}" appears up to ${o.maxPerTrace}× in one trace; consider excluding it`);

  const clients = spans.filter((s) => s.client && s.scope !== "radiosonde");
  const outside = clients.filter((s) => !ancestor(s));
  const top = [...tally(outside.map((s) => s.name))].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, count]) => ({ name, count }));

  const seen = new Set(observed.map((o) => o.function));
  return {
    command,
    failures,
    warnings,
    observed,
    notObserved: live.filter((l) => !seen.has(l.fn.id)).map((l) => l.fn.id),
    traces: traces.size,
    clientSpans: { total: clients.length, outside: outside.length, top },
    spansPerTrace: { median: median(sizes), max: Math.max(0, ...sizes) },
    examples: exampleTraces(spans, new Set(traces.keys())),
  };
}

function reachability(analysis: Analysis): (id: string) => Set<string> {
  const edges = new Map(analysis.functions.map((f) => [f.id, f.calls.map((c) => c.to)]));
  const memo = new Map<string, Set<string>>();
  return (id) => {
    let out = memo.get(id);
    if (out) return out;
    out = new Set();
    const queue = [id];
    for (let n = queue.pop(); n !== undefined; n = queue.pop())
      for (const t of edges.get(n) ?? [])
        if (!out.has(t)) {
          out.add(t);
          queue.push(t);
        }
    memo.set(id, out);
    return out;
  };
}

function exampleTraces(spans: RecordedSpan[], wanted: Set<string>): TraceNode[] {
  const children = new Map<string, RecordedSpan[]>();
  const roots: RecordedSpan[] = [];
  const ids = new Set(spans.map((s) => `${s.trace}/${s.span}`));
  for (const s of spans) {
    if (!wanted.has(s.trace)) continue;
    const parent = s.parent && `${s.trace}/${s.parent}`;
    if (parent && ids.has(parent)) children.set(parent, [...(children.get(parent) ?? []), s]);
    else roots.push(s);
  }
  const shape = (n: TraceNode): string => `${n.name}${n.error ? "!" : ""}[${n.children.map(shape).join()}]`;
  const build = (s: RecordedSpan): TraceNode => {
    const kids: TraceNode[] = [];
    for (const c of (children.get(`${s.trace}/${s.span}`) ?? []).sort((a, b) => (a.start ?? 0) - (b.start ?? 0))) {
      const n = build(c);
      const last = kids.at(-1);
      if (last && shape(last) === shape(n)) {
        last.count++;
        last.ms = (last.ms ?? 0) + (n.ms ?? 0);
      } else kids.push(n);
    }
    return { name: s.name, radiosonde: s.scope === "radiosonde", ...(s.ms !== undefined && { ms: round(s.ms) }), ...(s.error && { error: true }), count: 1, children: kids };
  };
  const unique = new Map<string, TraceNode>();
  for (const r of roots) {
    const n = build(r);
    if (!unique.has(shape(n))) unique.set(shape(n), n);
  }
  const size = (n: TraceNode): number => 1 + n.children.reduce((a, c) => a + size(c), 0);
  return [...unique.values()].sort((a, b) => size(b) - size(a)).slice(0, 10);
}

export const readLastVerify = (root: string): VerifyReport | undefined => {
  const f = statePath(root, "verify.json");
  return fs.existsSync(f) ? (JSON.parse(fs.readFileSync(f, "utf8")) as VerifyReport) : undefined;
};
