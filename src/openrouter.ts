import { Attempt, BODY_PREVIEW_CHARS, FailureKind } from "./diagnostics";
import { OPENROUTER_URL, openRouterHeaders } from "./translate-core";

/** An API-call failure with a message that is specific enough to show in a toast, and a `kind`
 *  for the diagnostic log. The original error, if any, is kept as `cause`. */
export class OpenRouterError extends Error {
  constructor(
    message: string,
    readonly kind: FailureKind,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "OpenRouterError";
  }
}

export function failureKind(e: unknown): FailureKind {
  return e instanceof OpenRouterError ? e.kind : "other";
}

export function failureMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface ErrorBody {
  code?: unknown;
  message?: unknown;
  metadata?: { provider_name?: unknown; raw?: unknown };
}

interface ChatChoice {
  finish_reason?: string | null;
  native_finish_reason?: string | null;
  message?: { content?: string | null };
  delta?: { content?: string | null };
  error?: ErrorBody;
}

interface ChatBody {
  id?: string;
  model?: string;
  provider?: string;
  choices?: ChatChoice[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number };
  error?: ErrorBody;
}

export interface ChatResult {
  content: string;
  finishReason?: string;
  nativeFinishReason?: string;
}

/** "Provider returned error [Google AI Studio] — <the provider's own message>" */
function errorBodySummary(err: ErrorBody | undefined): string | undefined {
  if (!err || typeof err !== "object") return undefined;
  const parts = [typeof err.message === "string" && err.message.trim() ? err.message.trim() : "unknown error"];
  if (typeof err.metadata?.provider_name === "string") parts.push(`[${err.metadata.provider_name}]`);
  const raw = err.metadata?.raw;
  if (raw !== undefined && raw !== null) parts.push(`— ${(typeof raw === "string" ? raw : JSON.stringify(raw)).slice(0, 160)}`);
  return parts.join(" ").slice(0, 300);
}

function tryParse<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

function httpError(status: number, text: string): OpenRouterError {
  const summary = errorBodySummary(tryParse<ChatBody>(text)?.error) ?? text.slice(0, 200);
  return new OpenRouterError(`OpenRouter ${status}: ${summary}`, "http");
}

/** OpenRouter reports errors that happen after it accepted the request (typically the upstream
 *  provider failing) with HTTP 200 and an `error` object in the body instead of a completion. */
function providerError(err: ErrorBody): OpenRouterError {
  const code = typeof err.code === "number" || (typeof err.code === "string" && err.code) ? ` ${err.code}` : "";
  return new OpenRouterError(`OpenRouter error${code}: ${errorBodySummary(err)}`, "provider");
}

export function emptyResultError(noun: string, result: ChatResult): OpenRouterError {
  const reasons = [result.finishReason, result.nativeFinishReason].filter(
    (r, i, all): r is string => !!r && all.indexOf(r) === i,
  );
  const why = reasons.length > 0 ? ` (finish reason: ${reasons.join(" / ")})` : "";
  return new OpenRouterError(`The model returned an empty ${noun}${why}.`, "empty");
}

/** Turns fetch()'s generic "fetch failed" / bare TimeoutError into something that says what failed. */
function mapFetchError(e: unknown, diag: Attempt, timeoutMs?: number): unknown {
  if (e instanceof OpenRouterError) return e;
  const err = e as { name?: unknown; message?: unknown; cause?: unknown };
  if (err?.name === "TimeoutError") {
    const after = timeoutMs ? ` after ${Math.round(timeoutMs / 1000)} s` : "";
    return new OpenRouterError(`Timed out${after} ${diag.networkPhase()}`, "timeout", { cause: e });
  }
  if (err?.name === "TypeError" && err.message === "fetch failed") {
    let root = err.cause as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown } | undefined;
    for (let i = 0; i < 5 && root?.cause; i++) root = root.cause as typeof root;
    const code = typeof root?.code === "string" ? root.code : typeof root?.name === "string" ? root.name : "unknown";
    const detail = typeof root?.message === "string" ? root.message.split("\n")[0].trim().slice(0, 140) : "";
    return new OpenRouterError(`Network error: ${code}${detail && detail !== code ? ` — ${detail}` : ""}`, "network", {
      cause: e,
    });
  }
  return e;
}

const LOGGED_HEADERS = ["cf-ray", "x-generation-id", "retry-after", "content-type", "x-ratelimit-remaining"];

function recordHttp(diag: Attempt, resp: Response): Record<string, unknown> {
  const http: Record<string, unknown> = { status: resp.status };
  for (const h of LOGGED_HEADERS) {
    const v = resp.headers.get(h);
    if (v) http[h] = v;
  }
  diag.set("http", http);
  return http;
}

/** `requested` is the primary model; `fallback: true` means OpenRouter answered with the next one in
 *  the request's `models` list instead (e.g. because the primary was rate-limited). */
function recordCompletion(diag: Attempt, requested: string, body: ChatBody, extra: Record<string, unknown> = {}): void {
  const choice = body.choices?.[0];
  diag.set("openrouter", {
    id: body.id,
    provider: body.provider,
    model: body.model,
    fallback: typeof body.model === "string" ? !body.model.startsWith(requested) : undefined,
    finish: choice?.finish_reason ?? undefined,
    nativeFinish: choice?.native_finish_reason ?? undefined,
    tokensIn: body.usage?.prompt_tokens,
    tokensOut: body.usage?.completion_tokens,
    cost: body.usage?.cost,
    ...extra,
  });
}

/** Non-streaming chat completion, instrumented for the diagnostic log. Throws OpenRouterError for
 *  every API-level failure; an empty completion is returned as such (the caller words that error). */
export async function postChatCompletion(
  apiKey: string,
  body: { model: string; models?: string[] } & Record<string, unknown>,
  diag: Attempt,
  timeoutMs = 45000,
): Promise<ChatResult> {
  diag.set("request", { model: body.model, models: body.models, timeoutMs });
  try {
    return await diag.traceNetwork(async () => {
      const resp = await fetch(OPENROUTER_URL, {
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs),
        headers: openRouterHeaders(apiKey),
        body: JSON.stringify(body),
      });
      diag.mark("headers");
      const http = recordHttp(diag, resp);
      const text = await resp.text();
      diag.mark("body");
      http.bodyChars = text.length;

      if (!resp.ok) {
        http.body = text.slice(0, BODY_PREVIEW_CHARS);
        throw httpError(resp.status, text);
      }
      const data = tryParse<ChatBody>(text);
      if (!data || typeof data !== "object") {
        http.body = text.slice(0, BODY_PREVIEW_CHARS);
        throw new OpenRouterError("OpenRouter returned a response that is not JSON.", "invalid-json");
      }
      recordCompletion(diag, body.model, data);
      const apiError = data.error ?? data.choices?.[0]?.error;
      if (apiError) {
        http.body = text.slice(0, BODY_PREVIEW_CHARS);
        throw providerError(apiError);
      }
      const choice = data.choices?.[0];
      const content = choice?.message?.content?.trim() ?? "";
      // Only when there is no completion text — then the body carries nothing the user wrote, once
      // any model reasoning (which could paraphrase the input) is dropped.
      if (!content) {
        const sanitized = JSON.stringify(data, (k, v) => (k === "reasoning" || k === "reasoning_details" ? "[omitted]" : v));
        http.body = sanitized.slice(0, BODY_PREVIEW_CHARS);
      }
      return {
        content,
        finishReason: choice?.finish_reason ?? undefined,
        nativeFinishReason: choice?.native_finish_reason ?? undefined,
      };
    });
  } catch (e) {
    throw mapFetchError(e, diag, timeoutMs);
  }
}

/** Streaming chat completion (server-sent events), instrumented the same way. `onText` receives the
 *  accumulated text after every delta. Aborting `signal` rejects with the original AbortError. */
export async function streamChatCompletion(
  apiKey: string,
  body: { model: string; models?: string[] } & Record<string, unknown>,
  diag: Attempt,
  signal: AbortSignal,
  onText: (accumulated: string) => void,
): Promise<ChatResult> {
  diag.set("request", { model: body.model, models: body.models, stream: true });
  try {
    return await diag.traceNetwork(async () => {
      const resp = await fetch(OPENROUTER_URL, {
        method: "POST",
        signal,
        headers: openRouterHeaders(apiKey),
        body: JSON.stringify({ ...body, stream: true }),
      });
      diag.mark("headers");
      const http = recordHttp(diag, resp);
      if (!resp.ok || !resp.body) {
        const text = await resp.text().catch(() => "");
        http.body = text.slice(0, BODY_PREVIEW_CHARS);
        throw httpError(resp.status, text);
      }

      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let acc = "";
      let chunks = 0;
      let last: ChatBody = {};
      let finishReason: string | undefined;
      let nativeFinishReason: string | undefined;
      let streamError: ErrorBody | undefined;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) continue;
          const payload = trimmed.slice(5).trim();
          if (payload === "[DONE]") continue;
          const json = tryParse<ChatBody>(payload);
          if (!json) continue; // ignore malformed SSE fragments
          if (++chunks === 1) diag.mark("firstChunk");
          last = { ...last, ...json };
          const choice = json.choices?.[0];
          finishReason = choice?.finish_reason ?? finishReason;
          nativeFinishReason = choice?.native_finish_reason ?? nativeFinishReason;
          streamError = json.error ?? choice?.error ?? streamError;
          const delta = choice?.delta?.content ?? "";
          if (delta) {
            acc += delta;
            onText(acc);
          }
        }
      }
      diag.mark("body");
      http.chunks = chunks;
      recordCompletion(
        diag,
        body.model,
        { ...last, choices: [{ finish_reason: finishReason, native_finish_reason: nativeFinishReason }] },
        { streamError },
      );
      // A mid-stream provider error after some text arrived keeps the partial text on screen (as
      // before); it is still in the log via `streamError`.
      if (streamError && !acc) throw providerError(streamError);
      return { content: acc, finishReason, nativeFinishReason };
    });
  } catch (e) {
    throw mapFetchError(e, diag);
  }
}
