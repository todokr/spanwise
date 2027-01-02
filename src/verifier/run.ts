import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RecordedSpan, SpanRecord } from "./records.js";

export interface RunOptions {
  root: string;
  command: string;
  start?: string;
  readyUrl?: string;
  timeoutMs: number;
  logFile: string;
  /** Also print the output of the commands. */
  verbose?: boolean;
  /** Ends the run early, and stops what it started. */
  signal?: AbortSignal;
}

export interface RunResult {
  ok: boolean;
  failure?: string;
  spans: RecordedSpan[];
}

/** Runs the application with a recorder loaded into every Node.js process it starts. */
export async function runAndRecord(o: RunOptions): Promise<RunResult> {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "radiosonde-"));
  const log = fs.openSync(o.logFile, "w");
  const env = {
    ...process.env,
    NODE_OPTIONS: [`--import=${new URL("./hook.js", import.meta.url).href}`, process.env["NODE_OPTIONS"]].filter(Boolean).join(" "),
    RADIOSONDE_VERIFY_OUT: out,
    RADIOSONDE_VERIFY_ROOT: o.root,
  };
  const children: ChildProcess[] = [];
  const launch = (command: string): { child: ChildProcess; exit: Promise<number | null> } => {
    const child = spawn(command, { cwd: o.root, env, shell: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    for (const s of [child.stdout!, child.stderr!])
      s.on("data", (d: Buffer) => {
        fs.writeSync(log, d);
        if (o.verbose) process.stderr.write(d);
      });
    return { child, exit: new Promise((resolve) => child.on("close", resolve).on("error", () => resolve(127))) };
  };
  const stop = async (child: ChildProcess): Promise<void> => {
    const signal = (s: NodeJS.Signals): void => {
      try {
        process.platform === "win32" ? child.kill(s) : process.kill(-child.pid!, s);
      } catch {
        // The whole group is gone already.
      }
    };
    if (child.exitCode === null && child.signalCode === null) {
      const gone = new Promise<void>((r) => child.once("close", () => r()));
      signal("SIGTERM");
      await Promise.race([gone, new Promise((r) => setTimeout(r, 5000).unref())]);
    }
    signal("SIGKILL");
  };

  const deadline = Date.now() + o.timeoutMs;
  const interrupted = new Promise<"interrupted">((r) => (o.signal?.aborted ? r("interrupted") : o.signal?.addEventListener("abort", () => r("interrupted"), { once: true })));
  const timeout = <T>(p: Promise<T>): Promise<T | "timeout" | "interrupted"> => {
    let t: NodeJS.Timeout;
    return Promise.race([p, interrupted, new Promise<"timeout">((r) => (t = setTimeout(() => r("timeout"), Math.max(0, deadline - Date.now()))))]).finally(() => clearTimeout(t));
  };
  const seconds = Math.round(o.timeoutMs / 1000);
  let failure: string | undefined;
  try {
    if (o.start) {
      const server = launch(o.start);
      let exited: number | null | undefined;
      void server.exit.then((c) => (exited = c ?? -1));
      for (;;) {
        if (o.signal?.aborted) {
          failure = "interrupted";
          break;
        }
        if (exited !== undefined) {
          failure = `\`${o.start}\` exited with code ${exited} before it was ready`;
          break;
        }
        if (Date.now() > deadline) {
          failure = `${o.readyUrl} did not answer within ${seconds}s`;
          break;
        }
        const up = await fetch(o.readyUrl!, { redirect: "manual", signal: AbortSignal.timeout(2000) }).then((r) => r.body?.cancel().then(() => true) ?? true, () => false);
        if (up) break;
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    if (!failure) {
      const code = await timeout(launch(o.command).exit);
      if (code === "interrupted") failure = code;
      else if (code === "timeout") failure = `\`${o.command}\` did not finish within ${seconds}s`;
      else if (code !== 0) failure = `\`${o.command}\` exited with code ${code}`;
    }
  } finally {
    await Promise.all(children.map(stop));
    fs.closeSync(log);
  }
  const spans = readSpans(out);
  fs.rmSync(out, { recursive: true, force: true });
  return { ok: !failure, ...(failure && { failure }), spans };
}

function readSpans(dir: string): RecordedSpan[] {
  const spans = new Map<string, RecordedSpan>();
  for (const f of fs.readdirSync(dir))
    for (const line of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) {
      if (!line) continue;
      let r: SpanRecord;
      try {
        r = JSON.parse(line) as SpanRecord;
      } catch {
        continue; // Cut off by a kill.
      }
      const { event, ...rest } = r;
      spans.set(`${r.trace}/${r.span}`, { ...spans.get(`${r.trace}/${r.span}`), ...rest, ended: event === "end" });
    }
  return [...spans.values()];
}
