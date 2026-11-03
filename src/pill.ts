import { execFileSync, spawn } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { logEvent, serializeError } from "./diagnostics";

const PILL_BIN = path.join(os.homedir(), ".config", "raycast-llm-translate", "bin", "llm-pill");
const PILL_PIDFILE = path.join(os.tmpdir(), "raycast-llm-translate-pill.pid");

export function pillText(t: string): string {
  const oneLine = t.replace(/\s*\n+\s*/g, "  ·  ").trim();
  return oneLine.length > 350 ? `${oneLine.slice(0, 347)}…` : oneLine;
}

function killPreviousPill() {
  try {
    const old = parseInt(fs.readFileSync(PILL_PIDFILE, "utf8").trim(), 10);
    if (Number.isFinite(old) && old > 1) {
      const comm = execFileSync("/bin/ps", ["-p", String(old), "-o", "comm="], { encoding: "utf8" }).trim();
      if (comm.endsWith("llm-pill")) process.kill(old, "SIGTERM");
    }
  } catch {
    // no previous pill (or already gone)
  }
}

/** Spawns the pill helper and hands it `stdinPayload`. Spawn/pipe failures are reported
 *  asynchronously as 'error' events — listened for here (an unhandled one would crash the command)
 *  and written to the diagnostic log. */
function spawnPill(args: string[], stdinPayload: string, mode: string): boolean {
  try {
    if (!fs.existsSync(PILL_BIN)) {
      logEvent("pill-unavailable", { mode, bin: PILL_BIN });
      return false;
    }
    killPreviousPill();
    const child = spawn(PILL_BIN, args, { detached: true, stdio: ["pipe", "ignore", "ignore"] });
    child.on("error", (err) => logEvent("pill-error", { mode, stage: "spawn", err: serializeError(err) }));
    child.stdin?.on("error", (err) => logEvent("pill-error", { mode, stage: "stdin", err: serializeError(err) }));
    if (!child.pid) {
      logEvent("pill-error", { mode, stage: "spawn", err: "no pid" });
      return false;
    }
    child.stdin?.write(stdinPayload);
    child.stdin?.end();
    child.unref();
    fs.writeFileSync(PILL_PIDFILE, String(child.pid));
    return true;
  } catch (e) {
    logEvent("pill-error", { mode, stage: "setup", err: serializeError(e) });
    return false;
  }
}

/** Multi-line wrapping pill via the native overlay helper. Returns false if unavailable. */
export function showPillOverlay(text: string, seconds: number): boolean {
  return spawnPill([String(seconds)], text, "plain");
}

export interface SplitPillPayload {
  originalText: string;
  translation: string;
  primaryLanguage: string;
  secondaryLanguage: string;
  apiKey: string;
  model: string;
  models?: string[]; // OpenRouter fallback order (see modelRouting)
}

/** Split pill: original text on top (selectable — double-click/drag a word for an elaborate
 *  explanation), translation on the bottom. The pill binary makes that follow-up OpenRouter call
 *  itself once spawned; this process doesn't stay alive to broker it. Same binary as
 *  showPillOverlay (only one pill on screen at a time, enforced by the shared PID file/process
 *  name check in killPreviousPill — no separate bookkeeping needed for this mode). Returns false
 *  if unavailable, so the caller can fall back to the plain pill. */
export function showSplitPillOverlay(payload: SplitPillPayload, seconds: number): boolean {
  return spawnPill([String(seconds), "--split"], JSON.stringify(payload), "split");
}
