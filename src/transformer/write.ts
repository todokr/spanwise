import { execSync } from "node:child_process";
import type { Config } from "../config.js";
import { planChanges, revertChanges, saveOriginals, writeChanges, type ChangeSet } from "./index.js";
import { RadiosondeError, type Plan } from "../types.js";

const runCheck = (root: string, command: string): string | undefined => {
  try {
    execSync(command, { cwd: root, stdio: "pipe" });
    return undefined;
  } catch (e) {
    const { stdout, stderr } = e as { stdout?: Buffer; stderr?: Buffer };
    return `${stdout ?? ""}${stderr ?? ""}`.trim().slice(0, 4000) || (e as Error).message;
  }
};

/** Runs the formatter on the files that exist after the change. Returns its output when it fails. */
function runFormat(set: ChangeSet, command: string): string | undefined {
  const quote = (f: string): string => (process.platform === "win32" ? `"${f}"` : `'${f.replace(/'/g, "'\\''")}'`);
  const files = set.changes.filter((c) => c.after !== undefined && !c.restored).map((c) => quote(c.file));
  // In parts, because a command line has a maximum length.
  for (let i = 0; i < files.length; i += 200) {
    const failure = runCheck(set.root, `${command} ${files.slice(i, i + 200).join(" ")}`);
    if (failure) return failure;
  }
  return undefined;
}

/**
 * Writes the changes, then runs the project's formatter and check. Undoes them and throws when one of them fails.
 * `alternatives` are tried in turn when the check rejects the changes. Returns the set that was written.
 */
export function writeChecked(set: ChangeSet, config: Config, alternatives: (() => ChangeSet)[] = []): ChangeSet {
  const { checkCommand: check, formatCommand: format } = config.apply;
  const attempt = (changes: ChangeSet): { command: string; output: string } | undefined => {
    writeChanges(changes);
    for (const [command, run] of [[format, (c: string) => runFormat(changes, c)], [check, (c: string) => runCheck(set.root, c)]] as const) {
      const output = command && run(command);
      if (!output) continue;
      revertChanges(changes);
      return { command, output };
    }
    return undefined;
  };
  let failure = attempt(set);
  if (failure && failure.command === check) {
    const before = runCheck(set.root, check);
    if (before) throw new RadiosondeError(`\`${check}\` also fails without the changes, so Radiosonde could not tell whether they are safe. They were undone.\n${before}`);
    const tried = new Set([JSON.stringify(set.changes)]);
    for (const next of alternatives) {
      const other = next();
      if (tried.size === tried.add(JSON.stringify(other.changes)).size) continue;
      failure = attempt(other);
      set = other;
      if (!failure) break;
    }
  }
  if (failure) throw new RadiosondeError(`\`${failure.command}\` fails with the changes, so they were undone.\n${failure.output}`);
  if (format) saveOriginals(set);
  return set;
}

/** What it takes to make the source match the plan, for {@link writeChecked}. */
export const planChangeSets = (root: string, config: Config, plan: Plan): [ChangeSet, (() => ChangeSet)[]] => [
  // A project with its own check is compiled once by that command instead of twice.
  planChanges(root, config, plan, { compile: !config.apply.checkCommand }),
  [
    // Radiosonde's own, slower type check finds the functions that need the other form of the wrapper.
    () => planChanges(root, config, plan),
    () => planChanges(root, config, plan, { bodyOnly: true }),
  ],
];
