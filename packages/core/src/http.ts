// ---------------------------------------------------------------------------
// lyra-sdk — Low-level HTTP transport
// ---------------------------------------------------------------------------
// Thin wrapper around `fetch` that handles:
//   1. API key injection
//   2. Error mapping (see internal/response-error.ts)
//   3. A time limit on every attempt
//   4. Retries with jittered exponential back-off on transient failures
//   5. Cancellation through an AbortSignal
// ---------------------------------------------------------------------------

import { YTError } from "./errors.js";
import { responseError } from "./internal/response-error.js";

const BASE_URL = "https://www.googleapis.com/youtube/v3";
const DEFAULT_TIMEOUT_MS = 10_000;
/** Ceiling of the first retry's wait. It doubles on every further attempt. */
const BASE_BACKOFF_MS = 300;
const MAX_BACKOFF_MS = 10_000;
/** Longest wait a `Retry-After` header can ask for. */
const MAX_RETRY_AFTER_MS = 30_000;
/** `setTimeout` fires at once for any delay beyond this. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface HttpClientConfig {
  apiKey: string;
  baseUrl?: string;
  maxRetries?: number;
  /** Time limit per attempt, body included. Default: 10 000. 0 disables it. */
  timeoutMs?: number;
}

/**
 * Generic JSON response fetcher scoped to the YouTube Data API.
 *
 * Every module calls `http.get(path, params)` and receives parsed JSON.
 * Network/API concerns are fully contained here.
 */
export class HttpClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;

  constructor(config: HttpClientConfig) {
    this.apiKey = config.apiKey;
    this.baseUrl = config.baseUrl ?? BASE_URL;
    this.maxRetries = config.maxRetries ?? 2;
    this.timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /**
   * Execute a GET request against the YouTube Data API.
   *
   * @param path  - API path *without* leading slash, e.g. `"videos"`
   * @param params - Query parameters (the `key` param is injected automatically)
   * @param signal - Cancels the request, or the wait before a retry, at once.
   *   The call then rejects with the signal's own reason.
   */
  async get<T>(
    path: string,
    params: Record<string, string> = {},
    signal?: AbortSignal
  ): Promise<T> {
    const url = this.buildUrl(path, params);
    let lastError: Error | undefined;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (signal?.aborted) throw signal.reason;

      let res: Response;
      let body: string;
      try {
        ({ res, body } = await this.attempt(url, signal));
      } catch (err) {
        if (signal?.aborted) throw signal.reason;
        lastError = err as Error;
        if (attempt < this.maxRetries) await this.sleep(backoffMs(attempt), signal);
        continue;
      }

      if (res.ok) return this.parseJson<T>(res.status, body);

      const { error, retryable } = responseError(res, body, path, params);
      if (!retryable || attempt === this.maxRetries) throw error;
      await this.sleep(retryAfterMs(res) ?? backoffMs(attempt), signal);
    }

    throw new YTError(lastError?.message ?? "Request failed after retries");
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /** Send the request once and read the whole body, within the time limit. */
  private async attempt(
    url: URL,
    signal: AbortSignal | undefined
  ): Promise<{ res: Response; body: string }> {
    const controller = new AbortController();
    let onAbort = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;

    // Raced rather than left to `fetch`, so a stalled body can't outlive an interruption.
    const interrupted = new Promise<never>((_resolve, reject) => {
      const interrupt = (reason: unknown) => {
        reject(reason);
        controller.abort(reason);
      };
      onAbort = () => interrupt(signal?.reason);
      signal?.addEventListener("abort", onAbort);

      if (this.timeoutMs > 0 && this.timeoutMs <= MAX_TIMER_MS) {
        timer = setTimeout(
          () => interrupt(new YTError(`YouTube API request timed out after ${this.timeoutMs} ms.`)),
          this.timeoutMs
        );
      }
    });

    try {
      return await Promise.race([this.exchange(url, controller.signal), interrupted]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private async exchange(url: URL, signal: AbortSignal): Promise<{ res: Response; body: string }> {
    const res = await fetch(url.toString(), { signal });
    // An error body that can't be read still leaves the status to go by.
    const body = await (res.ok ? res.text() : res.text().catch(() => ""));
    return { res, body };
  }

  private buildUrl(path: string, params: Record<string, string>): URL {
    const url = new URL(`${this.baseUrl}/${path}`);
    url.searchParams.set("key", this.apiKey);
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, v);
    }
    return url;
  }

  private parseJson<T>(status: number, body: string): T {
    try {
      return JSON.parse(body) as T;
    } catch {
      // The parser's own message quotes the body, so it isn't passed on.
      throw new YTError("YouTube API returned a response that is not valid JSON.", status);
    }
  }

  private sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      // It may have aborted since the attempt ended, and won't fire the event again.
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(signal?.reason);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal?.addEventListener("abort", onAbort);
    });
  }
}

/** "Full jitter": anywhere between no wait and the attempt's ceiling. */
function backoffMs(attempt: number): number {
  return Math.random() * Math.min(BASE_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
}

/** The wait a `Retry-After` header (seconds or an HTTP date) asks for, if it is well formed. */
function retryAfterMs(res: Response): number | undefined {
  const value = res.headers.get("retry-after")?.trim() ?? "";
  // `Date.parse` accepts strays like "-5", so a date has to start with its weekday.
  const wait = /^\d+$/.test(value)
    ? Number(value) * 1000
    : /^[a-z]{3}/i.test(value)
      ? Date.parse(value) - Date.now()
      : Number.NaN;
  return Number.isNaN(wait) ? undefined : Math.min(Math.max(wait, 0), MAX_RETRY_AFTER_MS);
}
