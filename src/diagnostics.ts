import { environment, getFrontmostApplication } from "@raycast/api";
import { execFile, execFileSync } from "child_process";
import { createHash, randomUUID } from "crypto";
import * as diagnosticsChannel from "diagnostics_channel";
import dns from "dns";
import fs from "fs";
import net from "net";
import os from "os";
import path from "path";
import tls from "tls";
import { threadId } from "worker_threads";

/**
 * Diagnostic log for the intermittent "Translation failed" errors. Every command appends JSON
 * lines: a `start` record when it begins, an `end` record with the outcome (and, for failures, the
 * full error cause chain, HTTP status/body, the connection trace and timings), and — after a failed
 * API call — a `probe` record with a quick re-check of DNS, TLS reachability over IPv4 and IPv6,
 * general internet connectivity and the API key. The native pill helper (scripts/pill.swift)
 * appends its word-explanation lookups to the same file.
 *
 * A `start` without a matching `end` (same `attempt` id) means the command was killed before it
 * could finish — e.g. by Raycast terminating its worker.
 *
 * Never logged: the API key, the selected text, the translation. The input is described only by
 * its size and a short hash, so repeated attempts on the SAME text can be told apart from
 * DIFFERENT texts failing within the same time window.
 */
export const LOG_DIR = path.join(os.homedir(), "Library", "Logs", "raycast-llm-translate");
export const LOG_FILE = path.join(LOG_DIR, "diagnostics.jsonl");
const MAX_LOG_BYTES = 5 * 1024 * 1024; // beyond this the file is rotated once, to diagnostics.jsonl.1
export const BODY_PREVIEW_CHARS = 4000;

type Json = Record<string, unknown>;

export type FailureKind =
  | "no-key"
  | "no-input"
  | "network"
  | "timeout"
  | "http"
  | "provider"
  | "invalid-json"
  | "empty"
  | "other";

/** Local wall-clock time with UTC offset, e.g. 2026-11-03T18:12:34.567+01:00. */
export function localTimestamp(d = new Date()): string {
  const pad = (n: number, width = 2) => String(Math.trunc(Math.abs(n))).padStart(width, "0");
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(offsetMin / 60)}:${pad(offsetMin % 60)}`
  );
}

function writeRecord(rec: Json): void {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true, mode: 0o700 });
    try {
      if (fs.statSync(LOG_FILE).size > MAX_LOG_BYTES) fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    } catch {
      // no log file yet
    }
    fs.appendFileSync(LOG_FILE, `${JSON.stringify(rec)}\n`, { mode: 0o600 });
  } catch {
    // diagnostics must never break a translation
  }
}

/** A one-off record outside an Attempt (e.g. the pill helper failing to spawn). */
export function logEvent(event: string, fields: Json = {}): void {
  writeRecord({ ts: localTimestamp(), event, ...fields });
}

export function shortHash(s: string, length = 12): string {
  return createHash("sha256").update(s).digest("hex").slice(0, length);
}

/** Which key was used, without revealing it: an override in the preferences silently wins over the
 *  config file, so a stale key there is worth being able to spot. */
export function describeApiKey(prefKey: string | undefined, key: string): Json {
  return { source: prefKey && prefKey.trim().length > 0 ? "preferences" : "config-file", sha256: shortHash(key, 8) };
}

function isPrimitive(v: unknown): v is string | number | boolean {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

const ERROR_FIELDS = ["code", "errno", "syscall", "hostname", "address", "port"];
const SOCKET_FIELDS = [
  "localAddress",
  "localPort",
  "remoteAddress",
  "remotePort",
  "remoteFamily",
  "timeout",
  "bytesWritten",
  "bytesRead",
];

/** Error → plain JSON, including what fetch() hides behind its generic "fetch failed": the `cause`
 *  chain (errno codes like ECONNRESET / ENOTFOUND / ETIMEDOUT), the per-address attempts of an
 *  AggregateError (IPv6/IPv4 happy eyeballs), and undici's socket summary. */
export function serializeError(e: unknown, depth = 0): Json {
  if (typeof e !== "object" || e === null) return { value: String(e).slice(0, 300) };
  const src = e as Record<string, unknown>;
  const out: Json = {
    name: isPrimitive(src.name) ? src.name : undefined,
    message: typeof src.message === "string" ? src.message.slice(0, 500) : undefined,
  };
  for (const k of ERROR_FIELDS) if (isPrimitive(src[k])) out[k] = src[k];
  if (src.socket && typeof src.socket === "object") {
    const sock = src.socket as Record<string, unknown>;
    const s: Json = {};
    for (const k of SOCKET_FIELDS) if (isPrimitive(sock[k])) s[k] = sock[k];
    if (Object.keys(s).length > 0) out.socket = s;
  }
  if (depth < 4) {
    if (Array.isArray(src.errors)) out.errors = src.errors.slice(0, 6).map((x) => serializeError(x, depth + 1));
    if (src.cause !== undefined) out.cause = serializeError(src.cause, depth + 1);
  }
  return out;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/** Active non-loopback interfaces and their address families, e.g. "en0(v4,v6) utun4(v6)". */
function interfacesSummary(): string {
  try {
    return Object.entries(os.networkInterfaces())
      .map(([name, addrs]) => {
        const families = new Set(
          (addrs ?? [])
            .filter((a) => !a.internal && !a.address.toLowerCase().startsWith("fe80"))
            .map((a) => (String(a.family).includes("6") ? "v6" : "v4")),
        );
        return families.size > 0 ? `${name}(${[...families].join(",")})` : "";
      })
      .filter(Boolean)
      .join(" ");
  } catch {
    return "?";
  }
}

function runtimeContext(): Json {
  return {
    raycast: environment.raycastVersion,
    node: process.version,
    hostUptimeS: Math.round(process.uptime()), // the shared "Raycast Helper (Extensions)" process
    threadId,
    rssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    interfaces: interfacesSummary(),
    happyEyeballs: `${net.getDefaultAutoSelectFamily()}/${net.getDefaultAutoSelectFamilyAttemptTimeout()}ms`,
  };
}

function sysctlSeconds(name: string): number | undefined {
  try {
    const out = execFileSync("/usr/sbin/sysctl", ["-n", name], { encoding: "utf8", timeout: 1000 });
    const sec = Number(/sec = (\d+)/.exec(out)?.[1]);
    return sec > 0 ? sec : undefined;
  } catch {
    return undefined;
  }
}

/** Failures clustering right after waking from sleep would point at the network coming back up. */
function powerContext(): Json {
  const wake = sysctlSeconds("kern.waketime");
  return {
    lastWake: wake ? localTimestamp(new Date(wake * 1000)) : undefined,
    sinceWakeS: wake ? Math.round(Date.now() / 1000 - wake) : undefined,
    sinceBootS: Math.round(os.uptime()),
  };
}

// undici (the engine behind Node's fetch) publishes its connection/request lifecycle on these
// diagnostics channels; subscribing costs nothing on the request path.
const UNDICI_EVENTS: [channel: string, event: string][] = [
  ["undici:client:beforeConnect", "connect"],
  ["undici:client:connected", "connected"],
  ["undici:client:connectError", "connectError"],
  ["undici:client:sendHeaders", "sent"],
  ["undici:request:headers", "headers"],
  ["undici:request:error", "error"],
];

function describeUndiciEvent(event: string, msg: unknown, ms: number): Json {
  const m = (msg ?? {}) as {
    connectParams?: { hostname?: unknown };
    request?: { origin?: unknown };
    socket?: { remoteAddress?: unknown; remoteFamily?: unknown };
    response?: { statusCode?: unknown };
    error?: unknown;
  };
  const out: Json = { ev: event, ms };
  const host = m.connectParams?.hostname ?? m.request?.origin;
  if (isPrimitive(host)) out.host = String(host).replace(/^https?:\/\//, "");
  if (isPrimitive(m.socket?.remoteAddress)) {
    out.addr = m.socket?.remoteAddress;
    out.family = m.socket?.remoteFamily;
  }
  if (isPrimitive(m.response?.statusCode)) out.status = m.response?.statusCode;
  if (m.error !== undefined) out.err = serializeError(m.error);
  return out;
}

function tlsProbe(address: string, timeoutMs: number): Promise<Json> {
  return new Promise((resolve) => {
    const started = performance.now();
    let settled = false;
    const socket = tls.connect({ host: address, port: 443, servername: "openrouter.ai", ALPNProtocols: ["http/1.1"] });
    const finish = (result: Json) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ addr: address, ms: Math.round(performance.now() - started), ...result });
    };
    const timer = setTimeout(() => finish({ ok: false, err: "no TLS handshake within budget" }), timeoutMs);
    socket.once("secureConnect", () => finish({ ok: true, authorized: socket.authorized }));
    socket.once("error", (err) => finish({ ok: false, err: serializeError(err) }));
  });
}

/** Apple's own connectivity check — separates "the internet is down" from "OpenRouter is down". */
async function internetProbe(timeoutMs: number): Promise<Json> {
  const started = performance.now();
  try {
    const resp = await fetch("http://captive.apple.com/hotspot-detect.html", { signal: AbortSignal.timeout(timeoutMs) });
    const body = await resp.text();
    return { ok: resp.ok && body.includes("Success"), status: resp.status, ms: Math.round(performance.now() - started) };
  } catch (e) {
    return { ok: false, ms: Math.round(performance.now() - started), err: serializeError(e) };
  }
}

/** Is the key still accepted, and is there budget left? (OpenRouter's /key endpoint is free.) */
async function apiKeyProbe(apiKey: string, timeoutMs: number): Promise<Json> {
  const started = performance.now();
  try {
    const resp = await fetch("https://openrouter.ai/api/v1/key", {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await resp.text();
    const out: Json = { status: resp.status, ms: Math.round(performance.now() - started) };
    let data: { limit_remaining?: unknown; usage_daily?: unknown; expires_at?: unknown } | undefined;
    try {
      data = (JSON.parse(text) as { data?: typeof data }).data;
    } catch {
      // not JSON — keep the raw body below
    }
    if (resp.ok && data) {
      out.limitRemaining = data.limit_remaining;
      out.usageDaily = data.usage_daily;
      out.expiresAt = data.expires_at;
    } else {
      out.body = text.slice(0, 500);
    }
    return out;
  } catch (e) {
    return { ms: Math.round(performance.now() - started), err: serializeError(e) };
  }
}

function defaultRouteInterface(extraArgs: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile("/sbin/route", ["-n", "get", ...extraArgs, "default"], { timeout: 1500 }, (err, stdout) => {
      resolve(err ? undefined : /interface:\s*(\S+)/.exec(String(stdout))?.[1]);
    });
  });
}

/** Re-checks the network right after a failed API call. Bounded to ~4.5 s in total, which fits
 *  inside the 6 s the failure toast stays on screen anyway. */
async function probeNetwork(apiKey: string | undefined): Promise<Json> {
  const started = performance.now();
  let addrs: { address: string; family: number }[] = [];
  let dnsResult: Json;
  try {
    addrs = await withTimeout(dns.promises.lookup("openrouter.ai", { all: true }), 2000);
    dnsResult = { ms: Math.round(performance.now() - started), addrs: addrs.map((a) => a.address) };
  } catch (e) {
    dnsResult = { ms: Math.round(performance.now() - started), err: serializeError(e) };
  }
  const v6 = addrs.find((a) => a.family === 6)?.address;
  const v4 = addrs.find((a) => a.family === 4)?.address;
  const [tlsV6, tlsV4, internet, key, routeV4, routeV6] = await Promise.all([
    v6 ? tlsProbe(v6, 2500) : undefined,
    v4 ? tlsProbe(v4, 2500) : undefined,
    internetProbe(2500),
    apiKey ? apiKeyProbe(apiKey, 2500) : undefined,
    defaultRouteInterface([]),
    defaultRouteInterface(["-inet6"]),
  ]);
  return {
    dns: dnsResult,
    tlsV6,
    tlsV4,
    internet,
    apiKey: key,
    defaultRoute: { v4: routeV4, v6: routeV6 },
    probeMs: Math.round(performance.now() - started),
  };
}

/** One command run (one translation attempt): collects facts as it goes and writes them out as a
 *  single `end` record. Every method is safe to call from any code path — none of them throws. */
export class Attempt {
  readonly id = randomUUID().slice(0, 8);
  private readonly startedAt = performance.now();
  private readonly timing: Record<string, number> = {};
  private readonly fields: Json = {};
  private readonly netEvents: Json[] = [];
  private frontmostApp?: Promise<Json | undefined>;
  private ended = false;

  constructor(readonly cmd: string) {
    writeRecord({ ts: localTimestamp(), event: "start", attempt: this.id, cmd, launchType: environment.launchType });
  }

  /** Milliseconds since the attempt started. */
  elapsed(): number {
    return Math.round(performance.now() - this.startedAt);
  }

  /** Records when a phase completed (ms since start). */
  mark(phase: string): void {
    this.timing[phase] = this.elapsed();
  }

  /** Attaches a field to the end record. Objects are stored by reference, so later mutations show up. */
  set(key: string, value: unknown): void {
    this.fields[key] = value;
  }

  /** Looks up the frontmost app in the background — awaited only when the end record is written,
   *  so it never delays a translation. Useful when selection grabbing fails in particular apps. */
  captureFrontmostApp(): void {
    this.frontmostApp = getFrontmostApplication().then(
      (app) => ({ name: app.name, bundleId: app.bundleId }),
      () => undefined,
    );
  }

  /** Runs `fn` while recording undici's connection lifecycle: DNS+connect, which address and IP
   *  family the socket went to, when the request was sent and when response headers arrived. */
  async traceNetwork<T>(fn: () => Promise<T>): Promise<T> {
    const subscribed: [string, (msg: unknown) => void][] = [];
    for (const [channel, event] of UNDICI_EVENTS) {
      // A throwing diagnostics_channel subscriber would surface as an uncaught exception — never throw.
      const listener = (msg: unknown) => {
        try {
          if (this.netEvents.length < 40) this.netEvents.push(describeUndiciEvent(event, msg, this.elapsed()));
        } catch {
          // ignore
        }
      };
      try {
        diagnosticsChannel.subscribe(channel, listener);
        subscribed.push([channel, listener]);
      } catch {
        // diagnostics_channel unavailable — the trace just stays empty
      }
    }
    try {
      return await fn();
    } finally {
      for (const [channel, listener] of subscribed) {
        try {
          diagnosticsChannel.unsubscribe(channel, listener);
        } catch {
          // ignore
        }
      }
    }
  }

  /** How far the HTTP request got, in words — used to make timeout messages specific. */
  networkPhase(): string {
    const seen = new Set(this.netEvents.map((e) => e.ev));
    if (seen.has("headers")) return "while reading the response";
    if (seen.has("sent")) return "waiting for OpenRouter to respond";
    if (seen.has("connected")) return "after connecting to openrouter.ai";
    if (seen.has("connect")) return "while connecting to openrouter.ai";
    return "before the request started";
  }

  async ok(extra: Json = {}): Promise<void> {
    await this.end("ok", extra);
  }

  async cancelled(): Promise<void> {
    await this.end("cancelled");
  }

  /** Writes the end record for a failure immediately; if `probe` is given (failures of the API call
   *  itself), then re-checks the network and appends that as a separate `probe` record. Designed to
   *  run while the failure toast is on screen, so it costs the user no extra time. */
  async fail(kind: FailureKind, message: string, err?: unknown, probe?: { apiKey?: string }): Promise<void> {
    if (this.ended) return;
    await this.end("error", {
      error: { kind, message, detail: err === undefined ? undefined : serializeError(err) },
      power: powerContext(),
    });
    if (!probe) return;
    let result: Json;
    try {
      result = await withTimeout(probeNetwork(probe.apiKey), 5000);
    } catch (e) {
      result = { error: serializeError(e) };
    }
    writeRecord({ ts: localTimestamp(), event: "probe", attempt: this.id, cmd: this.cmd, ...result });
  }

  private async end(outcome: string, extra: Json = {}): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    let frontmostApp: Json | undefined;
    try {
      frontmostApp = this.frontmostApp ? await withTimeout(this.frontmostApp, 300) : undefined;
    } catch {
      // too slow — leave it out
    }
    let env: Json | undefined;
    try {
      env = runtimeContext();
    } catch {
      // leave it out
    }
    writeRecord({
      ts: localTimestamp(),
      event: "end",
      attempt: this.id,
      cmd: this.cmd,
      outcome,
      totalMs: this.elapsed(),
      ...extra,
      ...this.fields,
      timing: this.timing,
      net: this.netEvents.length > 0 ? this.netEvents : undefined,
      frontmostApp,
      env,
    });
  }
}
