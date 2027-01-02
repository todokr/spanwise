import util from "node:util";
import type { AutoReport } from "../auto.js";
import type { AcceptResult, CheckReport } from "../check.js";
import { CATEGORIES, type Analysis, type Plan } from "../types.js";
import type { Extension, NewPreparation } from "../planner/index.js";
import type { InstrumentationReport } from "../report.js";
import { MIN_CALLS, type TuneReport } from "../tuner/index.js";
import type { UntestedReport } from "../untested.js";
import type { ChangeSet } from "../transformer/index.js";
import type { TraceNode, VerifyReport } from "../verifier/index.js";

const color = process.stdout.isTTY && !process.env["NO_COLOR"];
const paint = (style: Parameters<typeof util.styleText>[0], s: string): string => (color && typeof util.styleText === "function" ? util.styleText(style, s) : s);
const ok = (b: boolean): string => (b ? paint("green", "✓") : paint("red", "✗"));
const bold = (s: string): string => paint("bold", s);
const dim = (s: string): string => paint("dim", s);
const s = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
const list = (items: string[], max = 15): string[] => (items.length > max ? [...items.slice(0, max), dim(`... and ${items.length - max} more (use --json for all)`)] : items);

export function analysis(a: Analysis, o: { cached: boolean; all: boolean }): string {
  const own = a.functions.filter((f) => f.unsupported !== "outside the analyzed files");
  const edges = a.functions.flatMap((f) => f.calls);
  const unresolved = own.reduce((n, f) => n + f.unresolvedCalls.length, 0);
  const lines = [
    bold(`${a.project.name}${o.cached ? dim(" (cached)") : ""}`),
    `  ${s(a.project.files, "file")}, ${s(own.length, "function")}, ${a.project.moduleType === "esm" ? "ESM" : "CommonJS"}${a.project.framework.length ? `, uses ${a.project.framework.join(", ")}` : ""}`,
    `  ${s(edges.length, "call")} resolved${edges.some((e) => e.confidence !== "resolved") ? ` (${edges.filter((e) => e.confidence === "inferred").length} through interfaces, ${edges.filter((e) => e.confidence === "callback").length} as callbacks)` : ""}, ${unresolved} not resolvable`,
    "",
  ];
  for (const c of CATEGORIES) {
    const fns = own.filter((f) => f.staticCategory === c && !f.unsupported);
    if (!fns.length) continue;
    lines.push(bold(`${c} (${fns.length})`));
    const rows = fns.map((f) => `  ${f.name}${f.routes.length ? ` [${f.routes.join(", ")}]` : ""}${f.externals.length ? ` → ${f.externals.join(", ")}` : ""} ${dim(`${f.file}:${f.start.line}`)}`);
    lines.push(...(o.all ? rows : list(rows, 10)));
  }
  const un = own.filter((f) => f.unsupported);
  if (un.length) {
    const why = new Map<string, number>();
    for (const f of un) why.set(f.unsupported!, (why.get(f.unsupported!) ?? 0) + 1);
    lines.push(bold(`cannot be instrumented (${un.length})`), ...[...why].map(([r, n]) => `  ${n} × ${r}`));
  }
  lines.push("", "Categories are a guess from names and structure. Next: radiosonde plan");
  return lines.join("\n");
}

const entry = (mark: string, e: { function: string; name?: string; reason: string }): string => `  ${mark} ${e.function}${e.name && e.name !== e.function ? dim(` as "${e.name}"`) : ""}\n    ${dim(e.reason)}`;

export function plan(p: Plan, file: string): string {
  return [
    bold("Radiosonde Instrumentation Plan"),
    "",
    "Recommended spans:",
    "",
    ...p.spans.map((e) => entry(paint("green", "✓"), e)),
    "",
    "Excluded:",
    "",
    ...list(p.excluded.map((e) => entry("-", e)), 30),
    "",
    "Total:",
    `  ${s(p.spans.length, "function")} selected`,
    `  ${s(p.excluded.length, "function")} excluded`,
    "",
    `Written to ${file}. Review it, then run: radiosonde apply`,
  ].join("\n");
}

export function extended(r: Omit<Extension, "text"> & Pick<NewPreparation, "moved" | "ambiguous">, file: string): string {
  const lines: string[] = [];
  if (r.spans.length) lines.push(bold(`New spans (${r.spans.length})`), ...r.spans.map((e) => entry(paint("green", "+"), e)), "");
  if (r.excluded.length) lines.push(bold(`New, without a span (${r.excluded.length})`), ...list(r.excluded.map((e) => entry("-", e)), 30), "");
  if (r.moved.length) lines.push("Not new, but renamed or moved. To follow them: radiosonde accept <function>", ...list(r.moved.map((m) => `  ${m.from} → ${m.to}`)), "");
  if (r.ambiguous.length) lines.push("Not judged, because the plan entry matches several functions (add `file`):", ...list(r.ambiguous.map((a) => `  ${a}`)), "");
  if (!r.spans.length && !r.excluded.length) lines.push("The plan has no new function to decide about.");
  else lines.push(`Added to ${file}. The entries that were there did not change. ${r.spans.length ? "Review the new ones, then run: radiosonde apply" : "There is nothing to apply."}`);
  return lines.join("\n");
}

export function changes(c: ChangeSet, headline?: string): string {
  const lines = headline ? [headline] : [];
  for (const [label, items] of [["Add a span to", c.added], ["Rename the span of", c.renamed], ["Remove the span from", c.removed]] as const)
    if (items.length) lines.push(`${label} ${s(items.length, "function")}:`, ...list(items.map((i) => `  ${i}`)));
  if (c.unchanged.length) lines.push(`${s(c.unchanged.length, "function")} already instrumented.`);
  if (c.skipped.length) lines.push("Skipped:", ...c.skipped.map((x) => `  ${x.function}\n    ${x.reason}`));
  if (c.warnings.length) lines.push("Plan problems:", ...c.warnings.map((w) => `  ${w}`));
  return lines.join("\n");
}

const tree = (n: TraceNode, prefix = "", last = true, root = true): string[] => {
  const label = `${n.radiosonde ? paint("cyan", n.name) : dim(n.name)}${n.count > 1 ? ` ×${n.count}` : ""}${n.ms === undefined ? "" : dim(` ${n.ms}ms`)}${n.error ? paint("red", " ERROR") : ""}`;
  return [
    `${prefix}${root ? "" : last ? "└─ " : "├─ "}${label}`,
    ...n.children.flatMap((c, i) => tree(c, prefix + (root ? "" : last ? "   " : "│  "), i === n.children.length - 1, false)),
  ];
};

export function verification(r: VerifyReport, strictMiss: boolean): string {
  const lines = [bold("Helper"), ...r.contract.map((c) => `  ${ok(c.ok)} ${c.name}${c.detail ? `: ${c.detail}` : ""}`), ""];
  lines.push(bold("Source"), `  ${ok(!r.source.problems.length)} ${r.source.instrumented} of ${r.source.planned} planned functions instrumented`, ...list(r.source.problems.map((p) => `    ${p}`)), "");
  if (r.run) {
    const { run } = r;
    lines.push(
      `${bold("Application")} ${dim(run.command)}`,
      `  ${ok(!run.failures.length)} ${run.observed.length} of ${r.source.instrumented} functions produced spans, in ${s(run.traces, "trace")} (median ${run.spansPerTrace.median}, max ${run.spansPerTrace.max} per trace)`,
      ...run.failures.map((f) => `  ${ok(false)} ${f}`),
      ...list(run.warnings.map((w) => `  ! ${w}`)),
      ...(run.clientSpans.total
        ? [
            `  ${run.clientSpans.outside ? "!" : ok(true)} ${run.clientSpans.outside} of ${s(run.clientSpans.total, "database or API span")} (${Math.round((run.clientSpans.outside / run.clientSpans.total) * 100)}%) had no Radiosonde span above them`,
            ...run.clientSpans.top.map((t) => `      ${t.name}  ${t.count}×`),
          ]
        : ["  ! No database or API span was recorded, so their coverage is unknown. The application may not load such instrumentation here, or gives it its own tracer provider"]),
      "",
      ...run.observed.map((o) => `  ${o.spanName}  ${o.count}×, median ${o.medianMs}ms${o.errors ? paint("red", `, ${s(o.errors, "error")}`) : ""}`),
    );
    if (run.notObserved.length) lines.push("", `  ${strictMiss ? ok(false) : "!"} Not exercised by this run:`, ...list(run.notObserved.map((f) => `    ${f}`)));
    if (run.examples.length) lines.push("", bold("Example traces"), ...run.examples.slice(0, 4).flatMap((t) => [...tree(t).map((l) => `  ${l}`), ""]));
  } else lines.push("The application was not run, so no real spans were checked.", "");
  lines.push(r.ok && !strictMiss ? paint("green", r.run ? "Verified." : "Source and helper are fine.") : paint("red", "Verification failed."));
  return lines.join("\n");
}

export function auto(r: Omit<AutoReport, "undo">): string {
  const name = (id: string): string => id.slice(id.indexOf("#") + 1);
  const section = (title: string, items: string[], max?: number): string[] => (items.length ? [bold(`${title} (${items.length})`), ...list(items.map((i) => `  ${i}`), max), ""] : []);
  const run = r.verification?.run;
  const lines = r.diff ? [r.diff, ""] : [];
  lines.push(
    ...section(
      "New spans",
      r.spans.map((x) => {
        const seen = x.observed ? `${x.observed.count}×, median ${x.observed.medianMs}ms${x.observed.count < MIN_CALLS ? ", too few calls to judge" : ""}` : run ? "not reached by the run" : "";
        return `${paint("green", "+")} ${x.spanName}${seen ? `  ${seen}` : ""}\n    ${dim(x.reason)}`;
      }),
      50,
    ),
    ...section("Spans removed after measuring", r.dropped.map((x) => `${paint("red", "-")} ${x.spanName}${x.new ? "" : "  (had a span before this run)"}\n    ${dim(x.reason)}`), 50),
    ...section("New functions without a span", r.excluded.map((x) => `- ${name(x.function)}\n    ${dim(x.reason)}`), 30),
    ...section("Followed to a new place", r.followed.map((m) => `${m.from} → ${m.to}`)),
    ...section("Taken out of the plan, because the function is gone", r.gone),
    ...section("Also added, because the plan has them", r.also.added),
    ...section("Also removed, because the plan does not have them", r.also.removed),
  );
  if (run) {
    lines.push(
      `${bold("Application")} ${dim(run.command)}`,
      `  ${ok(!run.failures.length)} ${run.observed.length} of ${r.verification!.source.instrumented} functions produced spans, in ${s(run.traces, "trace")} (median ${run.spansPerTrace.median}, max ${run.spansPerTrace.max} per trace)`,
      ...run.failures.map((f) => `  ${ok(false)} ${f}`),
      "",
    );
    const fresh = new Set(r.spans.map((x) => x.spanName));
    const shows = (n: TraceNode): boolean => (n.radiosonde && fresh.has(n.name)) || n.children.some(shows);
    const examples = run.examples.filter(shows).slice(0, 2);
    if (examples.length) lines.push(bold("Example traces"), ...examples.flatMap((t) => [...tree(t).map((l) => `  ${l}`), ""]));
  }
  for (const c of r.verification?.contract.filter((x) => !x.ok) ?? []) lines.push(`${ok(false)} Helper: ${c.name}${c.detail ? `: ${c.detail}` : ""}`);
  lines.push(
    ...section("Only suggestions, nothing was done about them", [
      ...r.suggestions.map((x) => `${x.action === "add" ? "+" : "-"} ${x.spanName}: ${x.reason}\n    ${dim(`radiosonde tune --write ${x.spanName}`)}`),
    ]),
    ...section("Worth a look", [
      ...r.problems,
      ...r.changed.map((c) => `${name(c.function)} changed a lot: ${c.changes.join("; ")}. Is its span still right? If so: radiosonde accept ${name(c.function)}`),
      ...r.notes,
    ]),
  );
  if (!r.ok) {
    if (run?.failures.length) lines.push("Radiosonde did not try whether the command also fails without the changes.");
    lines.push(paint("red", `${r.failure}. ${r.undone ? "Everything was undone." : r.files.length ? "The changes are still there." : "There was nothing to undo."}`));
  } else if (!r.files.length) lines.push(paint("green", "Nothing to do. The source and the plan fit the code."));
  else {
    lines.push(`Changed ${s(r.files.length, "file")}: ${r.files.join(", ")}.`);
    if (!run && r.verification) lines.push("The application was not run, so no real spans were checked. Set verify.command in radiosonde.config.json, or pass --command.");
  }
  return lines.join("\n");
}

export function check(r: CheckReport): string {
  const at = (x: { file: string; line: number }): string => dim(`${x.file}:${x.line}`);
  const name = (id: string): string => id.slice(id.indexOf("#") + 1);
  const mark = (kind: CheckReport["failed"][number]): string => (r.failed.includes(kind) ? ok(false) : "!");
  const section = (kind: CheckReport["failed"][number], title: string, hint: string, items: string[]): string[] =>
    items.length ? [`${mark(kind)} ${bold(`${title} (${items.length})`)}`, ...list(items.map((i) => `  ${i}`)), dim(`  ${hint}`), ""] : [];
  const lines = [
    ...section("new", "New functions that may deserve a span", "To decide about them: radiosonde plan --new. To leave one out: radiosonde accept <function>", r.new.map((f) => `${name(f.function)}  ${at(f)}\n    ${f.reason}`)),
    ...section("changed", "Planned functions that changed a lot", "Is the span still in the right place? If so: radiosonde accept <function>", r.changed.map((f) => `${name(f.function)}  ${at(f)}\n    ${f.changes.join("\n    ")}`)),
    ...section(
      "lost",
      "Plan entries that lost their function",
      "To follow the ones that moved and remove the rest: radiosonde accept <function>",
      r.lost.map((l) => `${l.function}${l.file ? `  ${dim(l.file)}` : ""}\n    ${l.ambiguous ? "matches several functions; add `file` to the entry" : l.movedTo ? `probably now ${name(l.movedTo.function)}  ${at(l.movedTo)}` : "no longer exists"}`),
    ),
  ];
  if (r.withoutBaseline.length) lines.push(`${s(r.withoutBaseline.length, "planned function")} without a baseline, so changes cannot be seen. To record what they look like now: radiosonde accept <function>`);
  if (r.staleExclusions) lines.push(dim(`${r.staleExclusions} of the \`excluded\` entries match no function or several. This hides nothing.`));
  if (!r.new.length && !r.changed.length && !r.lost.length) lines.push(paint("green", "The plan fits the code."));
  else if (r.ok) lines.push("These are hints, so the exit code is 0. Use --strict or check.failOn to fail.");
  else lines.push(paint("red", `Failed on: ${r.failed.join(", ")}`));
  return lines.join("\n");
}

export function accepted(r: Omit<AcceptResult, "text">): string {
  const lines: string[] = [];
  for (const [label, items] of [
    ["Leave out (move to `excluded`)", r.excluded],
    ["Keep the span and record the current code as the baseline", r.kept],
    ["Follow to the new place", r.moved.map((m) => `${m.from} → ${m.to}`)],
    ["Remove from the plan, because the function is gone", r.removed],
    ["Left for you, because the entry matches several functions (add `file`)", r.unresolved],
  ] as const)
    if (items.length) lines.push(`${label}:`, ...list(items.map((i) => `  ${i}`)));
  return lines.length ? lines.join("\n") : "Nothing to accept.";
}

export function report(r: InstrumentationReport): string {
  const lines = [bold(`${r.project}: ${r.instrumented.length} of ${r.functions} functions have a Radiosonde span`), ""];
  for (const c of CATEGORIES) if (r.byCategory[c].functions) lines.push(`  ${c.padEnd(21)} ${r.byCategory[c].instrumented}/${r.byCategory[c].functions}`);
  if (r.instrumented.length) lines.push("", bold("Spans"), ...r.instrumented.map((i) => `  ${i.spanName}${i.reason ? dim(`  ${i.reason}`) : ""}`));
  if (r.manual.length) lines.push("", `${s(r.manual.length, "function")} with hand-written spans`);
  if (r.unsupported.length) lines.push("", `${s(r.unsupported.length, "function")} that cannot be instrumented`);
  const { drift } = r;
  for (const [label, items] of [
    ["New since the plan (run radiosonde plan --new)", drift.unplanned],
    ["Planned but not applied (run radiosonde apply)", drift.missing],
    ["Applied but not planned", drift.extra],
    ["Plan entries without a function", drift.stale],
  ] as const)
    if (items.length) lines.push("", bold(label), ...list(items.map((i) => `  ${i}`)));
  lines.push("", r.lastVerify ? `Last verification: ${r.lastVerify.ok ? "passed" : "failed"} at ${r.lastVerify.at}, ${r.lastVerify.observed} functions observed${r.lastVerify.notObserved.length ? `, ${r.lastVerify.notObserved.length} not exercised` : ""}` : "Not verified yet (run radiosonde verify)");
  return lines.join("\n");
}

export function tuning(r: TuneReport, written?: string): string {
  const { spansPerTrace: n } = r;
  const lines = [bold(`${s(r.traces, "trace")}, median ${n.median} and max ${n.max} Radiosonde spans per trace${n.max === n.after.max && n.median === n.after.median ? "" : `, ${n.after.median} and ${n.after.max} without the spans to remove`}`)];
  for (const [action, label, mark] of [["add", "Add a span", paint("green", "+")], ["exclude", "Remove the span", paint("red", "-")]] as const) {
    const items = r.suggestions.filter((x) => x.action === action);
    if (items.length)
      lines.push("", `${label}:`, ...items.flatMap((x) => [`  ${mark} ${x.spanName} ${dim(x.function)}`, `    ${x.reason}`, ...(x.planned ? [dim(`    The plan says: ${x.planned}`)] : [])]));
  }
  if (r.notes.length) lines.push("", "Worth knowing:", ...r.notes.map((x) => `  ! ${x}`));
  if (r.tooFew.length) lines.push("", `${s(r.tooFew.length, "planned function")} ran less than 3 times, too few to judge:`, ...list(r.tooFew.map((x) => `  ${x}`), 5));
  if (r.unknown.length) lines.push("", "In the traces but not in the plan, so left out:", ...list(r.unknown.map((x) => `  ${x}`), 5));
  lines.push("");
  if (!r.suggestions.length) lines.push("Nothing to change in the plan.");
  else if (written) lines.push(`Written to ${written}. Next: radiosonde apply, then record again to see the effect.`);
  else lines.push("Nothing was changed. `radiosonde tune --write` puts all of this into the plan, `radiosonde tune --write <name>` only that one.");
  return lines.join("\n");
}

export function untested(r: UntestedReport, recorded?: { command: string; at: string }): string {
  type Item = UntestedReport["untested"][number];
  const name = (x: { spanName: string; file: string; line: number }): string => `${x.spanName}  ${dim(`${x.file}:${x.line}`)}`;
  const few = (names: string[]): string => `${names.slice(0, 3).join(", ")}${names.length > 3 ? `, and ${names.length - 3} more` : ""}`;
  const share = (x: Item): string => `in ${s(x.traces, "trace")} of ${r.usage.traces}${x.failures ? `, failed ${x.failures}×` : ""}`;
  const entry = (x: Item, indent = "  "): string[] => [
    `${indent}${name(x)}`,
    `${indent}  ${share(x)}${x.via.length ? `, from ${few(x.via)}` : ""}`,
    ...(x.testedCallers.length ? [dim(`${indent}  The tests run ${few(x.testedCallers)}, but not the case that leads here`)] : []),
    ...r.untested.filter((y) => y.under === x.spanName).flatMap((y) => entry(y, `${indent}  `)),
  ];
  const lines = [bold(`The tests run ${r.tests.functions} of the ${s(r.usage.functions, "function")} seen in real use`), dim(`  ${s(r.usage.traces, "trace")} of real use, ${r.tests.traces} of the tests${recorded ? ` (${recorded.command}, ${recorded.at})` : ""}`)];
  if (r.untested.length) lines.push("", `${bold(`Used, but not run by the tests (${r.untested.length})`)}`, ...list(r.untested.filter((x) => !x.under).map((x) => entry(x).join("\n"))));
  if (r.untestedFailures.length)
    lines.push("", bold(`Fails in real use, but never in the tests (${r.untestedFailures.length})`), ...list(r.untestedFailures.map((x) => `  ${name(x)}\n    failed ${x.failures} of ${s(x.calls, "time")}${x.via.length ? `, from ${few(x.via)}` : ""}`)));
  for (const [label, items] of [
    ["Not in the tests, but the source has no span there (run radiosonde apply, then record the tests again)", r.notInstrumented],
    ["Left out, because several functions use the span name", r.ambiguous],
    ["Left out, because the plan does not have the span", r.unknown],
  ] as const)
    if (items.length) lines.push("", `${label}:`, ...list(items.map((i) => `  ${i}`), 5));
  lines.push("", !r.untested.length && !r.untestedFailures.length ? "Among functions with a span, nothing used is missing from the tests." : "Only functions with a span are compared. A function that ran may still have untested cases.");
  return lines.join("\n");
}
