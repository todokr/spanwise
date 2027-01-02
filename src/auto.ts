import fs from "node:fs";
import path from "node:path";
import { analyze } from "./analyzer/index.js";
import { findHelper } from "./analyzer/project.js";
import { accept, check, type AcceptResult, type CheckReport } from "./check.js";
import type { Config } from "./config.js";
import { isEdited, movePlanEntries, parsePlan, resolvePlan, signPlan } from "./plan.js";
import { extendPlan, type NewPreparation, type PlanOptions } from "./planner/index.js";
import { formatDiff, type ChangeSet, type FileChange } from "./transformer/index.js";
import { planChangeSets, writeChecked } from "./transformer/write.js";
import { suggestionMoves, tune, type Suggestion } from "./tuner/index.js";
import { readTraces } from "./tuner/traces.js";
import { RadiosondeError, type Analysis } from "./types.js";
import { statePath, toPosix, writeAtomic } from "./util.js";
import { SPANS_FILE, verify, type VerifyOptions, type VerifyReport } from "./verifier/index.js";

export interface AutoReport {
  ok: boolean;
  /** Why the verification failed. */
  failure?: string;
  /** Why the files are as they were before. */
  undone?: string;
  /** New functions that have a span now. `observed` is missing when the run did not reach them. */
  spans: { function: string; spanName: string; reason: string; observed?: { count: number; errors: number; medianMs: number } }[];
  /** New functions without a span. */
  excluded: { function: string; reason: string }[];
  /** Spans taken out because of what was measured. `new` when this run had added them. */
  dropped: { function: string; spanName: string; reason: string; new: boolean }[];
  /** Entries of renamed or moved functions. They keep their span name. */
  followed: AcceptResult["moved"];
  /** Entries taken out of the plan, because their function no longer exists. */
  gone: string[];
  /** Other differences between the source and the plan that were settled, e.g. after editing the plan. */
  also: { added: string[]; removed: string[] };
  /** What the measurements suggest, and was not done. */
  suggestions: Suggestion[];
  notes: string[];
  /** Planned functions that changed a lot. Their span stays. */
  changed: CheckReport["changed"];
  /** What only a person can settle. */
  problems: string[];
  /** The last run. Missing when there was nothing to do, or no span is left. */
  verification?: VerifyReport;
  /** Changed files, the plan included. */
  files: string[];
  /** Changes to the source. */
  diff: string;
  /** Puts every file back. */
  undo: () => void;
}

export interface AutoOptions extends Pick<PlanOptions, "answers" | "ask"> {
  analysis: Analysis;
  prep: NewPreparation;
  /** Without `command`, only the source and the helper are checked, and nothing is measured. */
  run: VerifyOptions;
  onDecided?: PlanOptions["onProgress"];
  onStep?: (text: string) => void;
}

/** Each removal is verified by another run. What the last one finds is only suggested. */
const MAX_RUNS = 3;

/** Remembers the files as they were, to put all of them back. */
class Journal {
  private readonly files = new Map<string, { before: string | undefined; now: string | undefined }>();
  private readonly originals: string;
  private readonly originalsBefore: string | undefined;

  constructor(
    private readonly root: string,
    private readonly plan: string,
  ) {
    this.originals = statePath(root, "originals.json");
    this.originalsBefore = this.read(this.originals);
  }

  private read(file: string): string | undefined {
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined;
  }

  private put(file: string, text: string | undefined): void {
    if (text === undefined) fs.rmSync(file, { force: true });
    else writeAtomic(file, text);
  }

  /** Call after writing, and after the formatter. */
  wrote(file: string, before: string | undefined): void {
    this.files.set(file, { before: this.files.has(file) ? this.files.get(file)!.before : before, now: this.read(file) });
  }

  private changed(): [string, { before: string | undefined; now: string | undefined }][] {
    return [...this.files].filter(([, f]) => f.before !== f.now).sort(([a], [b]) => a.localeCompare(b));
  }

  names(): string[] {
    return this.changed().map(([f]) => toPosix(path.relative(this.root, f)));
  }

  source(): FileChange[] {
    return this.changed().flatMap(([f, { before, now }]) =>
      f === this.plan ? [] : [{ file: toPosix(path.relative(this.root, f)), ...(before !== undefined && { before }), ...(now !== undefined && { after: now }) }],
    );
  }

  undo(): void {
    const touched = [...this.files].filter(([f, { now }]) => this.read(f) !== now).map(([f]) => toPosix(path.relative(this.root, f)));
    // Half an undo could leave calls to a helper that is gone.
    if (touched.length) throw new RadiosondeError(`${touched.join(", ")} changed in the meantime, so nothing was undone. \`radiosonde rollback\` removes spans from the source.`);
    for (const [f, { before }] of this.files) this.put(f, before);
    if (this.read(this.originals) !== this.originalsBefore) this.put(this.originals, this.originalsBefore);
  }
}

/**
 * Brings plan and source up to date with the code: follows renamed functions, decides about new ones,
 * applies, runs the application, and takes out the spans that the measurements show to be noise.
 * Undoes everything when the verification fails or anything throws.
 */
export async function auto(root: string, config: Config, planFile: string, o: AutoOptions): Promise<AutoReport> {
  const { analysis, prep } = o;
  const start = fs.readFileSync(planFile, "utf8");
  const settled = accept(planFile, analysis, [], { lostOnly: true });
  const added = await extendPlan(analysis, config, prep, settled.text ?? start, { ...(o.answers && { answers: o.answers }), ...(o.ask && { ask: o.ask }), ...(o.onDecided && { onProgress: o.onDecided }) });
  // The LLM can take minutes, enough time to edit the plan.
  if (fs.readFileSync(planFile, "utf8") !== start) throw new RadiosondeError(`${path.basename(planFile)} changed in the meantime, so nothing was written. Run the command again.`);

  const id = (e: { file: string; function: string }): string => `${e.file}#${e.function}`;
  const fresh = new Map(added.spans.map((s) => [id(s), s]));
  const excluded = added.excluded.map((e) => ({ function: id(e), reason: e.reason }));
  const dropped: AutoReport["dropped"] = [];
  let suggestions: Suggestion[] = [];
  let notes: string[] = [];
  let skipped: ChangeSet["skipped"] = [];
  let verification: VerifyReport | undefined;
  let text = start;
  let now = analysis;

  const journal = new Journal(root, planFile);
  const setPlan = (next: string): void => {
    if (next === text) return;
    writeAtomic(planFile, next);
    journal.wrote(planFile, text);
    text = next;
  };
  const plan = (): ReturnType<typeof parsePlan> => parsePlan(text, path.basename(planFile));

  const interrupt = new AbortController();
  const stop = (): void => interrupt.abort();
  const goOn = (): void => {
    if (interrupt.signal.aborted) throw new RadiosondeError("Interrupted, so the changes were undone.");
  };
  /** Says why when it did not work. */
  const tryUndo = (): string | undefined => {
    try {
      journal.undo();
      return undefined;
    } catch (e) {
      return (e as Error).message;
    }
  };
  /** Makes the source match the plan. */
  const apply = (): void => {
    const [set, alternatives] = planChangeSets(root, config, plan());
    const written = set.changes.length ? writeChecked(set, config, alternatives) : set;
    for (const c of written.changes) journal.wrote(path.join(root, c.file), c.before);
    skipped = written.skipped;
    // A new function that cannot have a span is decided, too. Otherwise every later check would complain about it.
    const not = skipped.filter((s) => fresh.has(s.function));
    if (not.length) {
      const moves = not.map((s) => ({ ...fresh.get(s.function)!, to: "excluded" as const, reason: `Cannot be instrumented: ${s.reason}` }));
      const edited = isEdited(plan());
      const next = movePlanEntries(text, moves);
      setPlan(edited ? next : signPlan(next, path.basename(planFile)));
      for (const m of moves) {
        fresh.delete(id(m));
        excluded.push({ function: id(m), reason: m.reason });
      }
      skipped = skipped.filter((s) => !not.includes(s));
    }
    now = analyze(root, config).analysis;
  };

  const report = (failure?: string): AutoReport => {
    const resolved = resolvePlan(plan(), now);
    const observed = new Map(verification?.run?.observed.map((x) => [x.function, x]));
    const ours = (a: Analysis): string[] => a.functions.filter((f) => f.instrumentation?.by === "radiosonde").map((f) => f.id);
    const [was, is] = [new Set(ours(analysis)), new Set(ours(now))];
    return {
      ok: failure === undefined,
      ...(failure !== undefined && { failure }),
      spans: resolved.spans.flatMap(({ fn, spanName, reason }) => {
        const seen = observed.get(fn.id);
        return fresh.has(fn.id) ? [{ function: fn.id, spanName, reason, ...(seen && { observed: { count: seen.count, errors: seen.errors, medianMs: seen.medianMs } }) }] : [];
      }),
      excluded,
      dropped,
      followed: settled.moved,
      gone: settled.removed,
      also: { added: [...is].filter((f) => !was.has(f) && !fresh.has(f)), removed: [...was].filter((f) => !is.has(f) && !dropped.some((d) => d.function === f)) },
      suggestions,
      notes,
      changed: check(now, plan()).changed,
      problems: [...resolved.problems, ...skipped.map((s) => `${s.function} is planned but has no span: ${s.reason}`)],
      ...(verification && { verification }),
      files: journal.names(),
      diff: formatDiff(journal.source()),
      undo: () => journal.undo(),
    };
  };

  process.once("SIGINT", stop).once("SIGTERM", stop);
  try {
    setPlan(added.text);
    apply();
    goOn();
    if (!journal.names().length) return report();
    for (let run = 1; ; run++) {
      // Without any span there is no helper to check either.
      if (!now.functions.some((f) => f.instrumentation?.by === "radiosonde")) {
        verification = undefined;
        break;
      }
      o.onStep?.(o.run.command ? (run === 1 ? `Running ${o.run.command} ...` : "Running it again without the spans that were only noise ...") : "Checking the source and the helper ...");
      verification = await verify(root, config, now, plan(), findHelper(root, config), { ...o.run, signal: interrupt.signal });
      goOn();
      if (verification.run?.failures.length || verification.contract.some((c) => !c.ok)) {
        const failed = report("The verification failed");
        if (!failed.files.length) return failed;
        const kept = tryUndo();
        return kept ? { ...failed, problems: [...failed.problems, kept] } : { ...failed, undone: "the verification failed" };
      }
      if (!verification.run) break;
      const measured = tune(readTraces(statePath(root, SPANS_FILE)), now, plan());
      notes = measured.notes;
      suggestions = measured.suggestions;
      const noise = suggestions.filter((s) => s.action === "exclude");
      if (!noise.length || run === MAX_RUNS) break;
      setPlan(movePlanEntries(text, suggestionMoves(noise, now)));
      for (const s of noise) {
        dropped.push({ function: s.function, spanName: s.spanName, reason: s.reason, new: fresh.has(s.function) });
        fresh.delete(s.function);
      }
      apply();
      goOn();
    }
    return report();
  } catch (e) {
    const kept = tryUndo();
    throw kept ? new RadiosondeError(`${(e as Error).message}\n${kept}`) : e;
  } finally {
    process.off("SIGINT", stop).off("SIGTERM", stop);
  }
}
