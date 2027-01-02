import { IO_PACKAGES } from "../analyzer/classify.js";
import { baselineOf, resolvePlan, spanNames, type PlanMove } from "../plan.js";
import { isCandidate, recursiveFunctions } from "../planner/input.js";
import type { Analysis, FunctionInfo, Plan } from "../types.js";
import { median, round, tally } from "../util.js";
import { NOISE_PER_TRACE } from "../verifier/index.js";
import type { RecordedSpan } from "../verifier/records.js";

export interface Suggestion {
  action: "add" | "exclude";
  /** Function id. */
  function: string;
  spanName: string;
  /** What was measured. Becomes the reason in the plan. */
  reason: string;
  /** Why the plan decided otherwise. */
  planned?: string;
}

export interface TuneReport {
  traces: number;
  /** Radiosonde spans per trace, now and without the spans to exclude. */
  spansPerTrace: { median: number; max: number; after: { median: number; max: number } };
  suggestions: Suggestion[];
  /** Findings that no change of the plan would fix by itself. */
  notes: string[];
  /** Planned functions with too few calls to judge. */
  tooFew: string[];
  /** Radiosonde span names in the traces that the plan does not have. Their spans were left out. */
  unknown: string[];
}

export interface TuneOptions {
  /** Time without a visible cause, per call, that is worth a suggestion. */
  minMs?: number;
}

/** One call says little: the first one also pays for loading and compiling. */
export const MIN_CALLS = 3;
const MIN_MS = 20;
/** Part of a span's time that must be unexplained. */
const BLIND_SHARE = 0.25;
/** A parent with no more time of its own than this, beside its only child, says the same thing twice. */
const SAME_SHARE = 0.05;
const SAME_MS = 0.5;
/** A call shorter than this did no work worth seeing. */
const NOTHING_MS = 1;
const MAX_ADDED_PER_SPAN = 3;
/** Marks what `tune` excluded, so that it never suggests adding it back. */
const MEASURED = "Measured: ";

/** Spans around the application's own handler. Time in them is not explained by them. */
const FRAMEWORK = /instrumentation-(express|koa|fastify|hapi|restify|connect|router|nestjs-core)$|^@fastify\/otel$/;

interface Node {
  s: RecordedSpan & { ms: number; start: number };
  ours: boolean;
  parent?: Node;
  children: Node[];
}

/** The trees that remain when some spans are left out. Their children move up to the next parent. */
function forest(spans: RecordedSpan[], skip: (s: RecordedSpan) => boolean): Node[] {
  const all = new Map(spans.map((s) => [`${s.trace}/${s.span}`, s]));
  const nodes = new Map<RecordedSpan, Node>();
  for (const s of spans) if (s.ms !== undefined && s.start !== undefined && !skip(s)) nodes.set(s, { s: s as Node["s"], ours: s.scope === "radiosonde", children: [] });
  for (const n of nodes.values()) {
    const seen = new Set<RecordedSpan>([n.s]);
    let p = n.s.parent ? all.get(`${n.s.trace}/${n.s.parent}`) : undefined;
    while (p && !nodes.has(p) && !seen.has(p)) {
      seen.add(p);
      p = p.parent ? all.get(`${p.trace}/${p.parent}`) : undefined;
    }
    const parent = p && nodes.get(p);
    if (!parent || parent === n) continue;
    n.parent = parent;
    parent.children.push(n);
  }
  return [...nodes.values()];
}

/** Time in the span that none of its children covers. Parallel children count once. */
function ownTime({ s, children }: Node): number {
  const end = s.start + s.ms;
  let covered = 0;
  let until = s.start;
  for (const [a, b] of children.map((c) => [c.s.start, Math.min(c.s.start + c.s.ms, end)] as const).sort((x, y) => x[0] - y[0])) {
    if (b <= until) continue;
    covered += b - Math.max(a, until);
    until = b;
  }
  return Math.max(0, s.ms - covered);
}

const groupBy = <T>(items: T[], key: (t: T) => string): Map<string, T[]> => {
  const m = new Map<string, T[]>();
  for (const i of items) {
    const l = m.get(key(i));
    if (l) l.push(i);
    else m.set(key(i), [i]);
  }
  return m;
};
/** `Math.max(...ns)` fails on long lists. */
const max = (ns: Iterable<number>): number => [...ns].reduce((a, b) => Math.max(a, b), 0);
/** Without the slowest 5%, and at least one: the first call pays for compiling, and any call can meet a pause. */
const usualMax = (ns: number[]): number => [...ns].sort((a, b) => a - b)[Math.min(ns.length - 2, Math.floor(ns.length * 0.95))] ?? 0;
const sum = (ns: number[]): number => ns.reduce((a, b) => a + b, 0);
const times = (n: number): string => `${n} call${n === 1 ? "" : "s"}`;
const ms = (n: number): string => `${n >= 10 ? Math.round(n) : round(n)}ms`;

/** Compares recorded traces with the plan and suggests which spans to drop and which to add. */
export function tune(spans: RecordedSpan[], analysis: Analysis, plan: Plan, opts: TuneOptions = {}): TuneReport {
  const resolved = resolvePlan(plan, analysis);
  const byId = new Map(analysis.functions.map((f) => [f.id, f]));
  const key = (e: { file?: string; function: string }): string | undefined =>
    (e.file ? byId.get(`${e.file}#${e.function}`) : analysis.functions.find((f) => f.name === e.function))?.id;
  const entries = new Map([...plan.excluded, ...plan.spans].map((e) => [key(e), e]));
  const locked = (id: string): boolean => !!entries.get(id)?.locked;
  const plannedIds = new Set(resolved.spans.map((p) => p.fn.id));
  const byName = groupBy(resolved.spans, (p) => p.spanName);
  /** A name that two functions share cannot be traced back to either. */
  const owner = (name: string): FunctionInfo | undefined => (byName.get(name)?.length === 1 ? byName.get(name)![0]!.fn : undefined);

  const ours = spans.filter((s) => s.scope === "radiosonde");
  const unknown = [...new Set(ours.map((s) => s.name))].filter((n) => !byName.has(n)).sort();
  const excluded = new Map<string, string>();
  const view = (): Node[] => forest(spans, (s) => (s.scope === "radiosonde" ? !byName.has(s.name) || excluded.has(s.name) : FRAMEWORK.test(s.scope)));
  const calls = (nodes: Node[]): Map<string, Node[]> => groupBy(nodes.filter((n) => n.ours), (n) => n.s.name);
  const canExclude = (name: string): boolean => {
    const fn = owner(name);
    return !!fn && !locked(fn.id);
  };
  const notes: string[] = [];

  // 1. Spans that are only noise.
  let nodes = view();
  const before = calls(nodes);
  for (const [name, all] of before) {
    const took = all.map((n) => n.s.ms);
    const most = max(tally(all.map((n) => n.s.trace)).values());
    const io = all.filter(function hasIo(n: Node): boolean {
      return n.children.some((c) => c.s.client || hasIo(c));
    }).length;
    if (most > NOISE_PER_TRACE) {
      if (io * 2 >= all.length) notes.push(`${name} ran up to ${most}× in one trace, and its calls reach a database or API. The span is right; the loop around it may be worth a look.`);
      else if (canExclude(name)) excluded.set(name, `ran up to ${most}× in one trace, median ${ms(median(took))}`);
    } else if (all.length >= MIN_CALLS && median(took) < 0.1 && usualMax(took) < NOTHING_MS && all.every((n) => !n.children.length && !n.s.error) && canExclude(name))
      excluded.set(name, `did nothing visible in ${times(all.length)}, median under 0.1ms`);
  }

  // 2. Two spans for the same time.
  nodes = view();
  const same: { outer: string; inner: string; reason: string }[] = [];
  for (const [outer, all] of calls(nodes)) {
    // A call that returned at once without an error is no reason to keep the span.
    const full = all.filter((n) => n.children.length || n.s.error || n.s.ms > NOTHING_MS);
    const inner = full[0]?.children[0]?.s.name;
    if (full.length < MIN_CALLS || full.length * 2 < all.length || inner === undefined || inner === outer) continue;
    if (!full.every((n) => n.children.length === 1 && n.children[0]!.ours && n.children[0]!.s.name === inner && !n.children[0]!.s.error === !n.s.error)) continue;
    const took = median(full.map((n) => n.s.ms));
    const extra = median(full.map(ownTime));
    const fn = owner(outer);
    // The traces may have taken only one of several paths, or had only one item to loop over.
    const only = fn && delegate(fn);
    if (!only || only !== owner(inner)) continue;
    if (extra <= Math.max(took * SAME_SHARE, SAME_MS)) same.push({ outer, inner, reason: `only ${ms(extra)} of ${ms(took)} is its own, median of ${times(full.length)}` });
  }
  for (const [inner, pairs] of groupBy(same, (p) => p.inner)) {
    const parents = new Set(nodes.filter((n) => n.ours && n.s.name === inner).map((n) => n.parent?.s.name));
    const only = parents.size === pairs.length && pairs.every((p) => parents.has(p.outer));
    // Several operations that only go through one helper: their names say more than the helper's.
    if (only && pairs.length > 1 && canExclude(inner)) excluded.set(inner, `covers the same time as ${pairs.map((p) => p.outer).join(" and ")}, which say more`);
    else for (const p of pairs) if (canExclude(p.outer)) excluded.set(p.outer, `covers the same time as ${inner}: ${p.reason}`);
  }

  // 3. Time that nothing explains.
  nodes = view();
  const minMs = opts.minMs ?? MIN_MS;
  const recursive = recursiveFunctions(analysis);
  const seen = new Set(ours.map((s) => s.name));
  const added = new Map<string, string>();
  const visible = nodes.filter((n) => n.ours || (n.s.server && !n.s.client));
  const blind = [...groupBy(visible, (n) => `${n.ours ? "span" : "request"} ${n.s.name}`).values()].flatMap((all) => {
    const own = all.map(ownTime);
    const share = sum(own) / sum(all.map((n) => n.s.ms));
    return all.length >= MIN_CALLS && median(own) >= minMs && share >= BLIND_SHARE ? [{ name: all[0]!.s.name, ours: all[0]!.ours, count: all.length, own: median(own), total: median(all.map((n) => n.s.ms)) }] : [];
  });
  findings: for (const b of blind.sort((x, y) => y.own * y.count - x.own * x.count)) {
    const gap = `${ms(b.own)} of ${ms(b.total)} in ${b.name} (median of ${times(b.count)})`;
    const from = b.ours ? owner(b.name) : undefined;
    const handlers = b.ours ? [] : analysis.functions.filter((f) => f.routes.includes(b.name));
    if (!from && !handlers.length) {
      notes.push(`${gap} ${b.ours ? "has no span below it, but several functions use that name" : "is outside every span, and Radiosonde does not know which function handles it"}.`);
      continue;
    }
    let found = from ? inside(from) : inside({ calls: handlers.map((h) => ({ to: h.id, confidence: "resolved" as const, inLoop: false })) }, true);
    if (found.waiting.length) {
      notes.push(`${gap} has no span below it. The plan already adds ${found.waiting.join(", ")}; apply it and record again.`);
      continue;
    }
    // Alone in `f`, it would take as long as `f`. What it runs tells more.
    const alone = (f: FunctionInfo | undefined): boolean => !!f && found.candidates.length === 1 && f.calls.filter((c) => byId.get(c.to)?.async).length === 1;
    for (let f = from; alone(f); ) {
      f = found.candidates[0]!;
      const next = inside(f);
      if (!next.candidates.length) {
        if (b.own < b.total * (1 - BLIND_SHARE)) break;
        notes.push(`${gap} has no span below it. It is probably ${f.name}, but a span there would only repeat this one.`);
        continue findings;
      }
      if (next.candidates.length > MAX_ADDED_PER_SPAN) break;
      found = next;
    }
    const picks = found.candidates.slice(0, MAX_ADDED_PER_SPAN);
    for (const f of picks) if (!added.has(f.id)) added.set(f.id, `${gap} has no span below it`);
    const rest = [...found.candidates.slice(MAX_ADDED_PER_SPAN), ...found.small].map((f) => f.name);
    if (!picks.length)
      notes.push(`${gap} has no span below it, and nothing it calls stands out. The time is in its own code, in a library without instrumentation${rest.length ? `, or in ${rest.slice(0, 5).join(", ")}` : ""}.`);
  }

  /** What `f` runs that has no span, as far as the first functions that do real work. */
  function inside(f: Pick<FunctionInfo, "calls">, entry = false): { candidates: FunctionInfo[]; small: FunctionInfo[]; waiting: string[] } {
    const candidates = new Map<string, { fn: FunctionInfo; rank: number }>();
    const small: FunctionInfo[] = [];
    const waiting: string[] = [];
    const visited = new Set<string>();
    const queue = f.calls.map((c) => ({ c, direct: true }));
    for (let q = queue.shift(); q; q = queue.shift()) {
      const fn = byId.get(q.c.to);
      if (!fn || visited.has(fn.id)) continue;
      visited.add(fn.id);
      if (plannedIds.has(fn.id)) {
        const { spanName } = resolved.spans.find((p) => p.fn.id === fn.id)!;
        if (excluded.has(spanName)) queue.push(...fn.calls.map((c) => ({ c, direct: false })));
        else if (!seen.has(spanName) && !fn.instrumentation) waiting.push(fn.name);
        continue;
      }
      // A span on every level or item would be noise. Locked and measured entries are decided.
      const allowed = isCandidate(fn) && !locked(fn.id) && !entries.get(fn.id)?.reason.startsWith(MEASURED) && !recursive.has(fn.id) && (fn.async || !q.c.inLoop);
      const io = fn.externals.some((e) => IO_PACKAGES.test(e));
      // Something that only waits for one other function would repeat the time of that function.
      const waits = fn.calls.filter((c) => c.confidence !== "callback" && byId.get(c.to)?.async);
      const passes = !(entry && q.direct) && !io && fn.awaits <= 1 && fn.complexity <= 4 && waits.length === 1 && !waits[0]!.inLoop && isCandidate(byId.get(waits[0]!.to)!);
      if (allowed && !passes && ((entry && q.direct) || io || doesWork(fn))) {
        candidates.set(fn.id, { fn, rank: (io ? 4 : 0) + (fn.async ? 2 : 0) + (q.direct ? 1 : 0) - (q.c.inLoop ? 1 : 0) - (q.c.confidence === "callback" ? 1 : 0) });
        continue;
      }
      if (allowed) small.push(fn);
      queue.push(...fn.calls.map((c) => ({ c, direct: false })));
    }
    return { candidates: [...candidates.values()].sort((a, b) => b.rank - a.rank || b.fn.complexity - a.fn.complexity).map((c) => c.fn), small, waiting };
  }

  /** The only function with a span that `f` can call, unless it calls it per item. */
  function delegate(f: FunctionInfo): FunctionInfo | undefined {
    const found = new Set<FunctionInfo>();
    const visited = new Set<string>([f.id]);
    const queue = [...f.calls];
    for (let c = queue.pop(); c; c = queue.pop()) {
      const fn = byId.get(c.to);
      if (!fn) continue;
      if (c.inLoop && plannedIds.has(fn.id)) return undefined;
      if (visited.has(fn.id)) continue;
      visited.add(fn.id);
      if (!plannedIds.has(fn.id)) queue.push(...fn.calls.map((n) => ({ ...n, inLoop: n.inLoop || c!.inLoop })));
      else found.add(fn);
    }
    return found.size === 1 ? [...found][0] : undefined;
  }

  /** Not a small helper, and not one that only waits for functions that have a span. */
  function doesWork(fn: FunctionInfo): boolean {
    if (!fn.async) return fn.complexity >= 5;
    return fn.complexity >= 5 || !!fn.unresolvedCalls.length || fn.awaits > fn.calls.filter((c) => plannedIds.has(c.to)).length || fn.calls.every((c) => !plannedIds.has(c.to));
  }

  const suggestion = (action: Suggestion["action"], id: string, spanName: string, reason: string): Suggestion => {
    const was = entries.get(id)?.reason;
    return { action, function: id, spanName, reason, ...(was && { planned: was }) };
  };
  const names = spanNames([...added.keys()].map((id) => byId.get(id)!), new Map(resolved.spans.map((p) => [p.fn.id, p.spanName])));
  const perTrace = (groups: Map<string, Node[]>): { median: number; max: number } => {
    const all = new Map([...new Set(ours.map((s) => s.trace))].map((t) => [t, 0]));
    for (const n of [...groups.values()].flat()) all.set(n.s.trace, all.get(n.s.trace)! + 1);
    return { median: median([...all.values()]), max: max(all.values()) };
  };
  return {
    traces: new Set(spans.map((s) => s.trace)).size,
    spansPerTrace: { ...perTrace(before), after: perTrace(calls(nodes)) },
    suggestions: [
      ...[...added].map(([id, reason]) => suggestion("add", id, names.get(id)!, reason)),
      ...[...excluded].map(([name, reason]) => suggestion("exclude", owner(name)!.id, name, MEASURED + reason)),
    ],
    notes,
    tooFew: resolved.spans.filter((p) => (before.get(p.spanName)?.length ?? 0) < MIN_CALLS).map((p) => p.fn.id),
    unknown,
  };
}

/** The suggestions as changes of the plan file. */
export const suggestionMoves = (suggestions: Suggestion[], analysis: Analysis): PlanMove[] =>
  suggestions.map((x) => {
    const fn = analysis.functions.find((f) => f.id === x.function)!;
    return { to: x.action === "add" ? "spans" : "excluded", function: fn.name, file: fn.file, category: fn.staticCategory, name: x.spanName, reason: x.reason, baseline: baselineOf(fn) };
  });
