#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { Command, InvalidArgumentError, Option } from "commander";
import { analyze } from "../analyzer/index.js";
import { findHelper } from "../analyzer/project.js";
import { auto } from "../auto.js";
import { accept, check, writeAccepted } from "../check.js";
import { loadConfig, type Config } from "../config.js";
import { createPlan, extendPlan, prepareNew, preparePlan, type Preparation } from "../planner/index.js";
import { answerJsonSchema, SYSTEM } from "../planner/prompt.js";
import { readAnswers } from "../planner/providers.js";
import { isEdited, movePlanEntries, readPlan, writePlan } from "../plan.js";
import { buildReport } from "../report.js";
import { formatDiff, rollbackChanges, type ChangeSet } from "../transformer/index.js";
import { planChangeSets, writeChecked } from "../transformer/write.js";
import { FINDINGS, RadiosondeError, type Analysis, type Plan } from "../types.js";
import { suggestionMoves, tune } from "../tuner/index.js";
import { readTraces } from "../tuner/traces.js";
import { untested } from "../untested.js";
import { statePath, writeAtomic } from "../util.js";
import { readLastVerify, SPANS_FILE, verify, type VerifyOptions } from "../verifier/index.js";
import * as print from "./print.js";

const version = (JSON.parse(fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string }).version;

interface Common {
  root: string;
  json?: boolean;
  plan?: string;
  tsconfig?: string;
}

const program = new Command("radiosonde")
  .description("The right spans, automatically.")
  .version(version)
  .showHelpAfterError("(run with --help for usage)");

const command = (name: string, description: string): Command =>
  program
    .command(name)
    .description(description)
    .option("--root <dir>", "project root", process.cwd())
    .option("--tsconfig <file>", "tsconfig to load, relative to the root")
    .option("--json", "print machine-readable output");

function context(o: Common): { root: string; config: Config; planFile: string } {
  const root = fs.realpathSync(path.resolve(o.root));
  const config = loadConfig(root);
  if (o.tsconfig) config.tsconfig = o.tsconfig;
  return { root, config, planFile: path.resolve(root, o.plan ?? config.plan) };
}

const out = (o: Common, data: unknown, text: () => string): void => console.log(o.json ? JSON.stringify(data, null, 2) : text());
const note = (text: string): void => console.error(text);

const needPlan = (file: string): Plan => {
  const plan = readPlan(file);
  if (!plan) throw new RadiosondeError(`${path.basename(file)} not found. Run \`radiosonde plan\` first.`);
  return plan;
};

/** Asks on a terminal. Elsewhere the caller has to pass the flag. */
async function confirm(question: string, flag: string): Promise<boolean> {
  if (!process.stdin.isTTY) throw new RadiosondeError(`${question}\nNot a terminal, so nothing was done. Pass ${flag} to go ahead.`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  // Ctrl+C and Ctrl+D close the prompt without an answer.
  const answer = await Promise.race([rl.question(`${question} [y/N] `), new Promise<string>((r) => rl.once("close", () => r("")))]);
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

const printInput = (o: Common, prep: Preparation): void =>
  console.log(
    o.json
      ? JSON.stringify({ system: SYSTEM, messages: prep.batches.map((b) => b.message), answerSchema: answerJsonSchema() }, null, 2)
      : [`# system\n${SYSTEM}`, ...prep.batches.map((b, i) => `# message ${i + 1} of ${prep.batches.length}\n${b.message}`)].join("\n\n"),
  );

/** False when the user does not want the code to be sent to the LLM. */
async function agreeToSend(o: { yes?: boolean; answers?: string; refresh?: boolean }, config: Config, analysis: Analysis, prep: Preparation): Promise<boolean> {
  const pending = o.answers !== undefined ? 0 : o.refresh ? prep.batches.length : prep.batches.length - prep.cached;
  if (pending && !o.yes && !config.llm.allowSendingCode) {
    const where = config.llm.provider === "claude-cli" ? "Claude Code" : "the Anthropic API";
    const question = `Send the source of up to ${prep.candidates.length} functions (${Math.ceil(prep.characters / 1000)}k characters, ${pending} request${pending > 1 ? "s" : ""}) from ${analysis.project.name} to ${where} (${config.llm.model})?\nValues that look like credentials are redacted. \`--dry-run\` shows the exact input.`;
    if (!(await confirm(question, "--yes, or set llm.allowSendingCode,"))) return false;
  }
  if (pending) note(`Asking ${config.llm.model} about ${prep.candidates.length} functions...`);
  return true;
}
const progress = (done: number, total: number): void => void (total > 1 && note(`  ${done}/${total}`));

command("analyze", "find functions and how they call each other")
  .option("--no-cache", "ignore the cached analysis")
  .option("--all", "list every function")
  .action((o: Common & { cache: boolean; all?: boolean }) => {
    const { root, config } = context(o);
    const { analysis, cached } = analyze(root, config, { cache: o.cache });
    out(o, analysis, () => print.analysis(analysis, { cached, all: !!o.all }));
  });

command("plan", "choose the functions that deserve a span")
  .option("--plan <file>", "plan file to write")
  .option("--new", "only decide about functions the plan does not have yet, and leave the rest as it is")
  .addOption(new Option("--provider <name>", "who decides").choices(["anthropic", "claude-cli", "static"]))
  .option("--model <id>", "model to use")
  .option("--dry-run", "show exactly what would be sent to the LLM, and stop")
  .option("-y, --yes", "send code to the LLM without asking")
  .option("--answers <file>", "take the decisions from a JSON file instead of calling an LLM (see --dry-run --json)")
  .option("--refresh", "ignore cached answers")
  .addOption(new Option("--force", "overwrite a plan that was edited by hand").conflicts("new"))
  .action(async (o: Common & { new?: boolean; provider?: Config["llm"]["provider"]; model?: string; dryRun?: boolean; yes?: boolean; answers?: string; refresh?: boolean; force?: boolean }) => {
    const { root, config, planFile } = context(o);
    if (o.provider) config.llm.provider = o.provider;
    if (o.model) config.llm.model = o.model;
    const { analysis } = analyze(root, config);
    const previous = o.new ? needPlan(planFile) : readPlan(planFile);
    const before = previous && fs.readFileSync(planFile, "utf8");
    const fresh = o.new && previous ? prepareNew(analysis, config, previous) : undefined;
    const prep = fresh ?? preparePlan(analysis, config, previous);
    if (o.dryRun) {
      return printInput(o, prep);
    }
    if (!fresh && previous && isEdited(previous) && !o.force)
      throw new RadiosondeError(
        `${path.basename(planFile)} was edited by hand. Regenerating would drop those edits, except entries with \`locked: true\`.\nTo only add functions that are new, use \`radiosonde plan --new\`. Pass --force to regenerate anyway.`,
      );
    const answers = o.answers === undefined ? undefined : readAnswers(path.resolve(o.answers));
    if (!(await agreeToSend(o, config, analysis, prep))) return;
    const opts = { ...(answers && { answers }), refresh: !!o.refresh, onProgress: progress };
    if (fresh) {
      const { text, ...added } = await extendPlan(analysis, config, fresh, before!, opts);
      const written = text !== before;
      // The LLM can take minutes, enough time to edit the plan.
      if (written && fs.readFileSync(planFile, "utf8") !== before) throw new RadiosondeError(`${path.basename(planFile)} changed in the meantime, so nothing was written. Run the command again.`);
      if (written) writeAtomic(planFile, text);
      const result = { ...added, moved: fresh.moved, ambiguous: fresh.ambiguous };
      return out(o, { ...result, written }, () => print.extended(result, path.relative(process.cwd(), planFile)));
    }
    const plan = await createPlan(analysis, config, prep, { ...opts, ...(previous && { previous }) });
    writePlan(planFile, plan);
    out(o, plan, () => print.plan(plan, path.relative(process.cwd(), planFile)));
  });

async function carryOut(o: Common & { yes?: boolean; dryRun?: boolean; whitespace?: boolean }, set: ChangeSet, config: Config, verb: string, alternatives: (() => ChangeSet)[] = []): Promise<void> {
  const summarize = () => ({ added: set.added, removed: set.removed, renamed: set.renamed, unchanged: set.unchanged.length, skipped: set.skipped, warnings: set.warnings, files: set.changes.map((c) => c.file) });
  if (!set.changes.length) return out(o, { ...summarize(), applied: false }, () => print.changes(set, "Nothing to change."));
  if (!o.json) console.log(`${formatDiff(set.changes, { whitespace: !!o.whitespace })}\n${print.changes(set)}`);
  if (o.dryRun) return o.json ? console.log(JSON.stringify({ ...summarize(), applied: false, diff: formatDiff(set.changes, { whitespace: true }) }, null, 2)) : undefined;
  if (!o.yes && !(await confirm(`${verb} ${set.changes.length} file${set.changes.length > 1 ? "s" : ""}?`, "--yes"))) return;

  set = writeChecked(set, config, alternatives);
  if (o.json) console.log(JSON.stringify({ ...summarize(), applied: true }, null, 2));
  else console.log(`Done. ${set.changes.length} file${set.changes.length > 1 ? "s" : ""} changed.`);
}

command("apply", "make the source match the plan")
  .option("--plan <file>", "plan file to read")
  .option("-y, --yes", "write without asking")
  .option("--dry-run", "show the diff and stop")
  .option("--whitespace", "show lines that only change indentation")
  .action(async (o: Common & { yes?: boolean; dryRun?: boolean; whitespace?: boolean }) => {
    const { root, config, planFile } = context(o);
    const plan = needPlan(planFile);
    const [set, alternatives] = planChangeSets(root, config, plan);
    await carryOut(o, set, config, "Change", alternatives);
  });

command("diff", "show what Radiosonde added to the source")
  .option("--whitespace", "show lines that only change indentation")
  .action((o: Common & { whitespace?: boolean }) => {
    const { root, config } = context(o);
    // What a rollback would remove, seen from the other side.
    const applied = rollbackChanges(root, config);
    const changes = applied.changes.map(({ file, before, after }) => ({ file, ...(after !== undefined && { before: after }), ...(before !== undefined && { after: before }) }));
    const diff = formatDiff(changes, { whitespace: !!o.whitespace });
    out(o, { files: changes.map((c) => c.file), functions: applied.removed, diff }, () =>
      changes.length ? `${diff}\n${applied.removed.length} functions instrumented in ${changes.length} files.` : "Radiosonde has not changed this project.",
    );
  });

command("rollback", "remove Radiosonde's spans from the source")
  .argument("[functions...]", "names, ids or span names; everything when left out")
  .option("-y, --yes", "write without asking")
  .option("--dry-run", "show the diff and stop")
  .option("--whitespace", "show lines that only change indentation")
  .action(async (functions: string[], o: Common & { yes?: boolean; dryRun?: boolean; whitespace?: boolean }) => {
    const { root, config } = context(o);
    await carryOut(o, rollbackChanges(root, config, functions.length ? functions : undefined), { ...config, apply: { ...config.apply, checkCommand: undefined } }, "Restore");
    if (functions.length && !o.json) note("The plan still lists these functions. Move them to `excluded`, or the next `radiosonde apply` adds them again.");
  });

const positive = (v: string): number => {
  const n = Number(v);
  if (!(n > 0)) throw new InvalidArgumentError("must be a positive number");
  return n;
};

interface RunFlags {
  command?: string;
  start?: string;
  ready?: string;
  timeout?: number;
  run: boolean;
  verbose?: boolean;
}

/** How to run the application. Without `command` when it is not to be run, or nothing says how. */
function runOptions(o: RunFlags, config: Config): VerifyOptions {
  const cmd = o.command ?? config.verify.command;
  // A start command from the config belongs to the command from the config.
  const start = o.start ?? (o.command ? undefined : config.verify.start);
  const readyUrl = o.ready ?? (start ? config.verify.readyUrl : undefined);
  if (o.run && start && !readyUrl) throw new RadiosondeError("--start needs --ready <url> to know when the server is up.");
  return {
    ...(o.run && cmd && { command: cmd }),
    ...(start && { start }),
    ...(readyUrl && { readyUrl }),
    timeoutSeconds: o.timeout ?? config.verify.timeoutSeconds,
    verbose: !!o.verbose,
  };
}

const runFlags = (c: Command): Command =>
  c
    .option("--command <cmd>", "command that exercises the application (default: verify.command in the config)")
    .option("--start <cmd>", "server to start first and stop afterwards")
    .option("--ready <url>", "the server is ready once this URL answers")
    .option("--timeout <seconds>", "limit for the whole run", positive)
    .option("--no-run", "only check the source and the helper")
    .option("--verbose", "print the output of the commands");

runFlags(command("verify", "run the application and check the spans it produces").option("--plan <file>", "plan file to read"))
  .option("--strict", "fail when a planned function was not exercised")
  .action(async (o: Common & RunFlags & { strict?: boolean }) => {
    const { root, config, planFile } = context(o);
    const plan = needPlan(planFile);
    const run = runOptions(o, config);
    if (o.run && !run.command)
      throw new RadiosondeError("Radiosonde needs a command that exercises the application, e.g. `radiosonde verify --command \"npm run test:e2e\"`.\nSet verify.command in radiosonde.config.json to make it permanent, or pass --no-run to skip this part.");
    const { analysis } = analyze(root, config);
    const report = await verify(root, config, analysis, plan, findHelper(root, config), run);
    const missed = !!o.strict && !!report.run?.notObserved.length;
    out(o, { ...report, ok: report.ok && !missed }, () => print.verification(report, missed));
    if (!report.ok || missed) process.exitCode = 1;
  });

runFlags(
  command("auto", "after a change to the code: decide about new functions, apply, verify, and drop spans that turn out to be noise")
    .option("--plan <file>", "plan file to update")
    .addOption(new Option("--provider <name>", "who decides").choices(["anthropic", "claude-cli", "static"]))
    .option("--model <id>", "model to use")
    .option("--answers <file>", "take the decisions from a JSON file instead of calling an LLM (see --dry-run --json)")
    .option("--dry-run", "show exactly what would be sent to the LLM, and stop")
    .option("-y, --yes", "send code to the LLM and keep the result without asking"),
).action(async (o: Common & RunFlags & { provider?: Config["llm"]["provider"]; model?: string; answers?: string; dryRun?: boolean; yes?: boolean }) => {
  const { root, config, planFile } = context(o);
  if (o.provider) config.llm.provider = o.provider;
  if (o.model) config.llm.model = o.model;
  const plan = needPlan(planFile);
  const { analysis } = analyze(root, config);
  const prep = prepareNew(analysis, config, plan);
  if (o.dryRun) return printInput(o, prep);
  // Asked at the end, but without a terminal all the work before it would be for nothing.
  if (!o.yes && !process.stdin.isTTY) throw new RadiosondeError("Not a terminal, so nobody can confirm the result, and nothing was done. Pass --yes to go ahead.");
  const run = runOptions(o, config);
  const answers = o.answers === undefined ? undefined : readAnswers(path.resolve(o.answers));
  if (!(await agreeToSend(o, config, analysis, prep))) return;
  const { undo, ...report } = await auto(root, config, planFile, { analysis, prep, run, ...(answers && { answers }), onDecided: progress, onStep: note });
  if (!o.json) console.log(print.auto(report));
  if (report.ok && report.files.length && !o.yes && !(await confirm("Keep these changes?", "--yes"))) {
    undo();
    report.undone = "not confirmed";
    note("Everything is as it was before.");
  }
  if (o.json) console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exitCode = 1;
});

/** Spans from the given files, or from the last `verify`. */
function recordedSpans(root: string, files: string[] | undefined, flag: string): ReturnType<typeof readTraces> {
  const recorded = statePath(root, SPANS_FILE);
  if (!files && !fs.existsSync(recorded)) throw new RadiosondeError(`There are no recorded spans. Run \`radiosonde verify\` first, or pass ${flag} <file>.`);
  return (files?.map((f) => path.resolve(f)) ?? [recorded]).flatMap(readTraces);
}

const repeated = (v: string, all: string[] = []): string[] => [...all, v];

command("tune", "suggest changes to the plan from recorded traces")
  .argument("[functions...]", "only these suggestions: names, ids or span names; all when left out")
  .option("--plan <file>", "plan file to read")
  .option("--traces <file>", "OTLP/JSON file, can be repeated (default: the last `radiosonde verify`)", repeated)
  .option("--min-ms <ms>", "time per call without a visible cause that is worth a suggestion (default: 20)", positive)
  .option("--write", "put the suggestions into the plan file")
  .action((functions: string[], o: Common & { traces?: string[]; minMs?: number; write?: boolean }) => {
    const { root, config, planFile } = context(o);
    const plan = needPlan(planFile);
    const spans = recordedSpans(root, o.traces, "--traces");
    if (!spans.some((s) => s.scope === "radiosonde")) throw new RadiosondeError("The traces have no Radiosonde span. Run `radiosonde apply` before recording them.");
    const { analysis } = analyze(root, config);
    const report = tune(spans, analysis, plan, { ...(o.minMs && { minMs: o.minMs }) });
    if (functions.length) {
      const is = (f: string) => (x: (typeof report.suggestions)[number]): boolean => [x.function, x.function.split("#")[1], x.spanName].includes(f);
      for (const f of functions) if (!report.suggestions.some(is(f))) throw new RadiosondeError(`There is no suggestion for ${f}.`);
      report.suggestions = report.suggestions.filter((x) => functions.some((f) => is(f)(x)));
    }
    const written = !!o.write && report.suggestions.length > 0;
    if (written) {
      writeAtomic(planFile, movePlanEntries(fs.readFileSync(planFile, "utf8"), suggestionMoves(report.suggestions, analysis)));
    }
    out(o, { ...report, written }, () => print.tuning(report, written ? path.relative(process.cwd(), planFile) : undefined));
  });

command("untested", "find what real use runs and the tests do not")
  .option("--plan <file>", "plan file to read")
  .requiredOption("--usage <file>", "OTLP/JSON file with traces of real use, can be repeated", repeated)
  .option("--tests <file>", "OTLP/JSON file with traces of the tests, can be repeated (default: the last `radiosonde verify`)", repeated)
  .action((o: Common & { usage: string[]; tests?: string[] }) => {
    const { root, config, planFile } = context(o);
    const plan = needPlan(planFile);
    const usage = o.usage.flatMap((f) => readTraces(path.resolve(f)));
    const tests = recordedSpans(root, o.tests, "--tests");
    // Without this, a recording that failed would look like tests that reach nothing.
    for (const [what, spans] of [["real use", usage], ["the tests", tests]] as const)
      if (!spans.some((s) => s.scope === "radiosonde")) throw new RadiosondeError(`The traces of ${what} have no Radiosonde span. Record them with the instrumented code.`);
    const report = untested(usage, tests, analyze(root, config).analysis, plan);
    const last = o.tests ? undefined : readLastVerify(root);
    out(o, report, () => print.untested(report, last?.run && { command: last.run.command, at: last.at }));
  });

command("report", "summarize the state of the instrumentation")
  .option("--plan <file>", "plan file to read")
  .action((o: Common) => {
    const { root, config, planFile } = context(o);
    const { analysis } = analyze(root, config);
    const report = buildReport(root, analysis, readPlan(planFile));
    out(o, report, () => print.report(report));
  });

command("check", "find what the plan misses in the current code")
  .option("--plan <file>", "plan file to read")
  .option("--strict", "exit with 1 on any finding (default: check.failOn in the config)")
  .action((o: Common & { strict?: boolean }) => {
    const { root, config, planFile } = context(o);
    const plan = needPlan(planFile);
    const report = check(analyze(root, config).analysis, plan, o.strict ? FINDINGS : config.check.failOn);
    out(o, report, () => print.check(report));
    if (!report.ok) process.exitCode = 1;
  });

command("accept", "settle what `check` found without adding a span, by updating the plan")
  .argument("[functions...]", "names, ids or span names; everything when left out")
  .option("--plan <file>", "plan file to update")
  .option("-y, --yes", "write without asking")
  .option("--dry-run", "show what would change and stop")
  .action(async (functions: string[], o: Common & { yes?: boolean; dryRun?: boolean }) => {
    const { root, config, planFile } = context(o);
    needPlan(planFile);
    const { text, ...result } = accept(planFile, analyze(root, config).analysis, functions);
    const write = text !== undefined && !o.dryRun;
    if (!o.json) console.log(print.accepted(result));
    if (write) {
      if (!o.yes && !(await confirm(`Update ${path.basename(planFile)}?`, "--yes"))) return;
      writeAccepted(planFile, text);
    }
    if (o.json) console.log(JSON.stringify({ ...result, applied: write }, null, 2));
  });

program.parseAsync().catch((e: unknown) => {
  if (e instanceof RadiosondeError) console.error(`radiosonde: ${e.message}`);
  else console.error(e);
  process.exitCode = 1;
});
