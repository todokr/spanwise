import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { IO_PACKAGES } from "./analyzer/classify.js";
import { functionNodes, originalTokens, parse } from "./analyzer/wrapper.js";
import { baselineOf, isEdited, planHash, printPlan, readPlan, resolvePlan, type LostEntry, type ResolvedPlan } from "./plan.js";
import { isCandidate } from "./planner/input.js";
import { staticDecisions } from "./planner/static.js";
import { RadiosondeError, type Analysis, type Baseline, type Category, type FindingKind, type FunctionInfo, type Plan } from "./types.js";
import { writeAtomic } from "./util.js";

interface Spot {
  /** Function id. */
  function: string;
  file: string;
  line: number;
}

export interface CheckReport {
  ok: boolean;
  /** Kinds that were found and that the caller asked to fail on. */
  failed: FindingKind[];
  new: (Spot & { category: Category; reason: string })[];
  changed: (Spot & { spanName: string; changes: string[] })[];
  lost: {
    function: string;
    file?: string;
    spanName: string;
    /** More than one function matches the entry, so it has to say which `file` it means. */
    ambiguous?: true;
    /** Where the function seems to be now. */
    movedTo?: Spot;
  }[];
  /** Planned functions whose changes cannot be seen, because the plan does not say what they looked like. */
  withoutBaseline: string[];
  /** `excluded` entries without a function. They hide nothing, so they are only counted. */
  staleExclusions: number;
}

const spot = (f: FunctionInfo): Spot => ({ function: f.id, file: f.file, line: f.start.line });

/** Smaller differences are everyday edits, whatever their ratio. */
const MIN_TOKENS = 60;
const MIN_COMPLEXITY = 5;
const MIN_CALLS = 3;

/** Why a function may no longer be what was chosen. Empty for everyday edits. */
function significantChanges(before: Baseline, now: Baseline, mentions: () => Set<string>): string[] {
  const out: string[] = [];
  const doubled = (a: number, b: number, min: number): boolean => Math.abs(a - b) >= min && Math.max(a, b) >= 2 * Math.min(a, b);
  const added = (a: string[], b: string[]): string[] => b.filter((x) => !a.includes(x));
  const io = added(before.externals, now.externals).filter((e) => IO_PACKAGES.test(e));
  if (io.length) out.push(`now uses ${io.join(", ")}`);
  if (doubled(before.tokens, now.tokens, MIN_TOKENS)) out.push(`${now.tokens > before.tokens ? "grew" : "shrank"} from ${before.tokens} to ${now.tokens} tokens`);
  if (doubled(before.complexity, now.complexity, MIN_COMPLEXITY)) out.push(`complexity went from ${before.complexity} to ${now.complexity}`);
  const more = added(before.calls, now.calls);
  let less = added(now.calls, before.calls);
  if (less.length) {
    // A function that moved out of the analyzed files is still called, and the caller did not change.
    const words = mentions();
    less = less.filter((c) => !words.has(c.slice(c.lastIndexOf(".") + 1)));
  }
  const all = new Set([...before.calls, ...now.calls]).size;
  if (more.length + less.length >= MIN_CALLS && (more.length + less.length) * 2 > all) {
    const names = (verb: string, l: string[]): string[] => (l.length ? [`${verb} ${l.slice(0, 5).join(", ")}${l.length > 5 ? ` and ${l.length - 5} more` : ""}`] : []);
    out.push([...names("now calls", more), ...names("no longer calls", less)].join("; "));
  }
  return out;
}

function tokensOf(root: string, f: FunctionInfo): Set<string> {
  const sf = parse(f.file, fs.readFileSync(path.join(root, f.file), "utf8"));
  const node = functionNodes(sf).find((n) => n.getStart(sf) === f.start.offset);
  return new Set(node && originalTokens(node, sf));
}

interface Unplanned {
  resolved: ResolvedPlan;
  /** Lost `spans` entries, and where their function seems to be now. */
  lost: { entry: LostEntry; spanName: string; movedTo?: FunctionInfo }[];
  /** Functions the plan says nothing about. Those that an entry in `lost` is probably about are left out. */
  open: FunctionInfo[];
  /** Ids of the functions that have a span, or get one once `lost` is settled. */
  planned: Set<string>;
}

interface Found extends Unplanned {
  fresh: { fn: FunctionInfo; category: Category; reason: string }[];
  changed: { fn: FunctionInfo; spanName: string; index: number; changes: string[] }[];
  withoutBaseline: { fn: FunctionInfo; spanName: string; index: number }[];
}

/** What the plan has no decision for. */
export function findUnplanned(analysis: Analysis, plan: Plan): Unplanned {
  const resolved = resolvePlan(plan, analysis);
  const planned = new Set(resolved.spans.map((s) => s.fn.id));
  const unplanned = analysis.functions.filter((f) => isCandidate(f) && !planned.has(f.id) && !resolved.excluded.has(f.id));

  const only = <T>(items: T[]): T | undefined => (items.length === 1 ? items[0] : undefined);
  const taken = new Set<string>();
  const lost = resolved.lost
    .filter((l) => l.list === "spans")
    .map((entry) => {
      const spanName = ("name" in entry.entry ? entry.entry.name : undefined) ?? entry.entry.function;
      const free = unplanned.filter((f) => !taken.has(f.id));
      const movedTo = entry.matches
        ? undefined
        : // The span moved with the function. Without one in the source, the same name in another file is the best guess.
          (only(free.filter((f) => f.instrumentation?.by === "radiosonde" && f.instrumentation.spanName === spanName)) ?? only(free.filter((f) => f.name === entry.entry.function)));
      if (movedTo) taken.add(movedTo.id);
      return { entry, spanName, ...(movedTo && { movedTo }) };
    });

  // An ambiguous entry already names these functions.
  const ambiguous = new Set(resolved.lost.filter((l) => l.matches).map((l) => `${l.entry.file ?? ""}#${l.entry.function}`));
  const open = unplanned.filter((f) => !taken.has(f.id) && !ambiguous.has(`#${f.name}`) && !ambiguous.has(f.id));
  return { resolved, lost, open, planned: new Set([...planned, ...taken]) };
}

function find(analysis: Analysis, plan: Plan): Found {
  const unplanned = findUnplanned(analysis, plan);
  const { resolved, open, planned } = unplanned;
  const byId = new Map(open.map((f) => [f.id, f]));
  const fresh = staticDecisions(analysis, open, planned)
    .filter((d) => d.instrument)
    .map((d) => ({ fn: byId.get(d.id)!, category: d.category, reason: d.reason }));

  const changed: Found["changed"] = [];
  const withoutBaseline: Found["withoutBaseline"] = [];
  for (const { fn, spanName, index } of resolved.spans) {
    const before = plan.spans[index]!.baseline;
    if (!before) {
      withoutBaseline.push({ fn, spanName, index });
      continue;
    }
    const changes = significantChanges(before, baselineOf(fn), () => tokensOf(analysis.root, fn));
    if (changes.length) changed.push({ fn, spanName, index, changes });
  }
  return { ...unplanned, fresh, changed, withoutBaseline };
}

/** Compares the code with the plan. Sends nothing anywhere, and the same input gives the same answer. */
export function check(analysis: Analysis, plan: Plan, failOn: readonly FindingKind[] = []): CheckReport {
  const { resolved, fresh, changed, lost, withoutBaseline } = find(analysis, plan);
  const count = { new: fresh.length, changed: changed.length, lost: lost.length };
  const failed = [...new Set(failOn)].filter((k) => count[k]);
  return {
    ok: !failed.length,
    failed,
    new: fresh.map(({ fn, category, reason }) => ({ ...spot(fn), category, reason })),
    changed: changed.map(({ fn, spanName, changes }) => ({ ...spot(fn), spanName, changes })),
    lost: lost.map(({ entry: { entry, matches }, spanName, movedTo }) => ({
      function: entry.function,
      ...(entry.file && { file: entry.file }),
      spanName,
      ...(matches && { ambiguous: true as const }),
      ...(movedTo && { movedTo: spot(movedTo) }),
    })),
    withoutBaseline: withoutBaseline.map((w) => w.fn.id),
    staleExclusions: resolved.lost.filter((l) => l.list === "excluded").length,
  };
}

export interface AcceptResult {
  /** Now in `excluded`. */
  excluded: string[];
  /** Keep their span; the baseline is what they look like now. */
  kept: string[];
  moved: { from: string; to: string }[];
  /** Entries taken out, because their function is gone. */
  removed: string[];
  /** Entries only a person can fix. */
  unresolved: string[];
  /** The new plan file. `undefined` when nothing changes. */
  text?: string;
}

/**
 * Settles what {@link check} found without changing any span: the plan catches up with the code.
 * Comments and everything else in the plan file stay. Writes nothing.
 * With `lostOnly`, settles the entries whose function was renamed, moved or deleted, and nothing else.
 */
export function accept(file: string, analysis: Analysis, only: string[] = [], opts: { lostOnly?: boolean } = {}): AcceptResult {
  const plan = readPlan(file);
  if (!plan) throw new RadiosondeError(`${file} not found`);
  const found = find(analysis, plan);
  const { resolved, lost } = found;
  const { fresh, changed, withoutBaseline } = opts.lostOnly ? { fresh: [], changed: [], withoutBaseline: [] } : found;
  const used = new Set<string>();
  const wanted = (...names: (string | undefined)[]): boolean => {
    const hits = only.filter((o) => names.includes(o));
    for (const h of hits) used.add(h);
    return !only.length || hits.length > 0;
  };
  const key = (e: { file?: string; function: string }): string => (e.file ? `${e.file}#${e.function}` : e.function);
  const result: AcceptResult = { excluded: [], kept: [], moved: [], removed: [], unresolved: [] };
  const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"));
  const gone: [string, number][] = [];

  for (const { fn, spanName, index } of [...changed, ...withoutBaseline]) {
    if (!wanted(fn.id, fn.name, spanName)) continue;
    doc.setIn(["spans", index, "baseline"], doc.createNode(baselineOf(fn)));
    result.kept.push(fn.id);
  }
  for (const { entry: l, spanName, movedTo } of lost) {
    if (!wanted(key(l.entry), l.entry.function, spanName, movedTo?.id, movedTo?.name)) continue;
    if (l.matches) result.unresolved.push(key(l.entry));
    else if (movedTo) {
      const at = ["spans", l.index];
      doc.setIn([...at, "function"], movedTo.name);
      doc.setIn([...at, "file"], movedTo.file);
      // The name on dashboards stays.
      if (spanName !== movedTo.name) doc.setIn([...at, "name"], spanName);
      doc.setIn([...at, "baseline"], doc.createNode(baselineOf(movedTo)));
      result.moved.push({ from: key(l.entry), to: movedTo.id });
    } else {
      gone.push(["spans", l.index]);
      result.removed.push(key(l.entry));
    }
  }
  for (const l of resolved.lost) {
    if (l.list !== "excluded" || !wanted(key(l.entry), l.entry.function)) continue;
    if (l.matches) result.unresolved.push(key(l.entry));
    else {
      gone.push(["excluded", l.index]);
      result.removed.push(key(l.entry));
    }
  }
  // From the end, so that the positions of the others stay right.
  for (const at of gone.sort((a, b) => b[1] - a[1])) doc.deleteIn(at);
  for (const { fn, category } of fresh) {
    if (!wanted(fn.id, fn.name)) continue;
    if (!YAML.isSeq(doc.get("excluded"))) doc.set("excluded", doc.createNode([]));
    const list = doc.get("excluded") as YAML.YAMLSeq;
    list.flow = false;
    list.add(doc.createNode({ function: fn.name, file: fn.file, category, reason: "Accepted without a span" }));
    result.excluded.push(fn.id);
  }

  const unknown = only.filter((o) => !used.has(o));
  if (unknown.length) throw new RadiosondeError(`\`radiosonde check\` reports nothing about ${unknown.join(", ")}`);
  if (result.excluded.length || result.kept.length || result.moved.length || result.removed.length) {
    // Following a rename is not an edit by hand. Leaving a function out is a decision to protect.
    if (!isEdited(plan) && !result.excluded.length) {
      const next = doc.toJS() as Plan;
      doc.setIn(["generator", "output"], planHash({ spans: next.spans ?? [], excluded: next.excluded ?? [] }));
    }
    result.text = printPlan(doc);
  }
  return result;
}

export const writeAccepted = (file: string, text: string): void => writeAtomic(file, text);
