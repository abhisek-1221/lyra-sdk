import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AuthError,
  ForbiddenError,
  NotFoundError,
  QuotaError,
  YTError,
  type YTOptions,
  yt,
} from "../src/index.js";

const VIDEO_ID = "dQw4w9WgXcQ";

function client(options: YTOptions = {}) {
  return yt("test-key", { baseUrl: "https://example.test", ...options });
}

/** A Google API error envelope, as the YouTube Data API returns it. */
function googleError(
  status: number,
  reason: string,
  options: { message?: string; detailReason?: string; headers?: Record<string, string> } = {}
): Response {
  const message = options.message ?? `google says ${reason}`;
  return new Response(
    JSON.stringify({
      error: {
        code: status,
        message,
        errors: [{ message, domain: "youtube", reason }],
        ...(options.detailReason && { details: [{ reason: options.detailReason }] }),
      },
    }),
    { status, headers: { "content-type": "application/json", ...options.headers } }
  );
}

function videoTitleResponse(title = "ok"): Response {
  return new Response(JSON.stringify({ items: [{ id: VIDEO_ID, snippet: { title } }] }));
}

/** Resolves with whatever the promise rejects with, letting fake timers run. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  const caught = promise.then(
    () => expect.unreachable("expected a rejection"),
    (err: unknown) => err
  );
  await vi.runAllTimersAsync();
  return caught;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("error classification", () => {
  it.each([
    { status: 401, reason: "authError", type: AuthError, requests: 1 },
    { status: 400, reason: "keyInvalid", type: AuthError, requests: 1 },
    { status: 400, reason: "keyExpired", type: AuthError, requests: 1 },
    { status: 403, reason: "API_KEY_INVALID", type: AuthError, requests: 1 },
    { status: 403, reason: "API_KEY_EXPIRED", type: AuthError, requests: 1 },
    { status: 403, reason: "quotaExceeded", type: QuotaError, requests: 1 },
    { status: 403, reason: "dailyLimitExceeded", type: QuotaError, requests: 1 },
    { status: 429, reason: "quotaExceeded", type: QuotaError, requests: 1 },
    { status: 403, reason: "rateLimitExceeded", type: QuotaError, requests: 3 },
    { status: 403, reason: "userRateLimitExceeded", type: QuotaError, requests: 3 },
    { status: 429, reason: "tooManyRequests", type: QuotaError, requests: 3 },
    { status: 404, reason: "gone", type: NotFoundError, requests: 1 },
    { status: 400, reason: "videoNotFound", type: NotFoundError, requests: 1 },
    { status: 403, reason: "commentsDisabled", type: ForbiddenError, requests: 1 },
    { status: 403, reason: "forbidden", type: ForbiddenError, requests: 1 },
    { status: 500, reason: "backendError", type: YTError, requests: 3 },
    { status: 503, reason: "backendError", type: YTError, requests: 3 },
    { status: 400, reason: "processingFailure", type: YTError, requests: 1 },
  ])("$status $reason → $type.name after $requests request(s)", async (row) => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => googleError(row.status, row.reason));

    const err = await rejection(client().videoTitle(VIDEO_ID));

    expect((err as Error).constructor).toBe(row.type);
    expect(err).toBeInstanceOf(YTError);
    expect(err).toMatchObject({ statusCode: row.status, reason: row.reason });
    expect(fetchMock).toHaveBeenCalledTimes(row.requests);
  });

  it("finds an invalid key in the error details and reports that reason", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      googleError(400, "badRequest", { detailReason: "API_KEY_INVALID" })
    );

    const err = await rejection(client().videoTitle(VIDEO_ID));

    expect(err).toBeInstanceOf(AuthError);
    expect(err).toMatchObject({ statusCode: 400, reason: "API_KEY_INVALID" });
  });

  it.each([
    { status: 403, body: "bad API key", type: AuthError },
    { status: 403, body: "Forbidden", type: QuotaError },
    { status: 403, body: '{"unexpected":true}', type: QuotaError },
    { status: 401, body: "", type: AuthError },
    { status: 404, body: "missing", type: NotFoundError },
    { status: 400, body: '{"error":"invalid_grant"}', type: YTError },
  ])("falls back to text matching for $status '$body'", async ({ status, body, type }) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(body, { status }));

    const err = await rejection(client().videoTitle(VIDEO_ID));

    expect((err as Error).constructor).toBe(type);
    expect((err as YTError).statusCode).toBe(status);
    expect((err as YTError).reason).toBeUndefined();
  });
});

describe("error messages", () => {
  it("strips HTML tags from YouTube's message", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      googleError(403, "commentsDisabled", {
        message:
          'The video identified by the <code><a href="/youtube/v3/docs#videoId">videoId</a></code> parameter has disabled comments.',
      })
    );

    const err = await rejection(client().videoTitle(VIDEO_ID));

    expect((err as Error).message).toBe(
      "The video identified by the videoId parameter has disabled comments."
    );
  });

  it("keeps the readable text of an HTML error page", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        "<!DOCTYPE html>\n<html><head><style>p { color: red }</style></head>\n<body><p>Bad gateway</p></body></html>",
        { status: 502 }
      )
    );

    const err = await rejection(client({ maxRetries: 0 }).videoTitle(VIDEO_ID));

    expect((err as Error).message).toBe("YouTube API error (502): Bad gateway");
  });

  it.each([
    { status: 400, body: '{"unexpected":true}' },
    { status: 400, body: '{"error":{"code":400,"mess' },
    { status: 200, body: '{"items":[' },
    { status: 200, body: "<html>captive portal</html>" },
  ])("never shows a raw $status body of $body", async ({ status, body }) => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(body, { status }));

    const err = await rejection(client().videoTitle(VIDEO_ID));

    expect(err).toBeInstanceOf(YTError);
    expect((err as YTError).statusCode).toBe(status);
    expect((err as Error).message).not.toMatch(/[<>{}[\]]/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not call a rate limit an exhausted quota", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () => new Response("slow down", { status: 429, headers: { "retry-after": "2" } })
    );

    const err = await rejection(client().videoTitle(VIDEO_ID));

    expect(err).toBeInstanceOf(QuotaError);
    expect((err as QuotaError).retryAfter).toBe("2");
    expect((err as Error).message).toMatch(/rate limit/i);
  });
});

/** A server that accepts the connection and never answers. */
function hangingFetch(): typeof fetch {
  return (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
}

/** A server that sends headers and then stalls partway through the body. */
function stalledBody(status = 200): Response {
  return new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array([123])) }), {
    status,
  });
}

describe("timeouts", () => {
  it("gives up on a stalled request after 10 s and retries it", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(hangingFetch())
      .mockResolvedValueOnce(videoTitleResponse("second try"));

    const title = client().videoTitle(VIDEO_ID);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);

    await vi.runAllTimersAsync();
    await expect(title).resolves.toBe("second try");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([200, 403])("covers reading the body of a %i", async (status) => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(stalledBody(status))
      .mockResolvedValueOnce(videoTitleResponse("second try"));

    const title = client().videoTitle(VIDEO_ID);
    await vi.runAllTimersAsync();

    await expect(title).resolves.toBe("second try");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects with a YTError naming the timeout once retries run out", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(hangingFetch());

    const err = await rejection(client({ timeoutMs: 250, maxRetries: 1 }).videoTitle(VIDEO_ID));

    expect(err).toBeInstanceOf(YTError);
    expect((err as Error).message).toMatch(/timed out after 250 ?ms/);
    expect((err as YTError).statusCode).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it.each([
    0,
    Number.POSITIVE_INFINITY,
  ])("never times out with timeoutMs: %d", async (timeoutMs) => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(hangingFetch());

    void client({ timeoutMs }).videoTitle(VIDEO_ID);
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted ?? false).toBe(false);
  });

  it("leaves no timer behind after a request finishes", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(videoTitleResponse());

    await client().videoTitle(VIDEO_ID);

    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("backoff", () => {
  /** Fail once with the given response, then succeed; reports how long the retry took. */
  async function retryDelay(first: () => Promise<Response>): Promise<number> {
    let retriedAt: number | undefined;
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(first)
      .mockImplementationOnce(async () => {
        retriedAt = Date.now();
        return videoTitleResponse();
      });

    const startedAt = Date.now();
    const title = client().videoTitle(VIDEO_ID);
    await vi.runAllTimersAsync();
    await title;
    return (retriedAt ?? Number.NaN) - startedAt;
  }

  const unavailable = (retryAfter?: string) => async () =>
    googleError(503, "backendError", {
      headers: retryAfter === undefined ? {} : { "retry-after": retryAfter },
    });

  it("spreads retries over the whole backoff window", async () => {
    const random = vi.spyOn(Math, "random");

    random.mockReturnValue(0);
    expect(await retryDelay(unavailable())).toBeLessThan(10);
    random.mockReturnValue(0.99);
    expect(await retryDelay(unavailable())).toBeGreaterThan(200);
  });

  it("jitters retries after network failures too", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);

    const delay = await retryDelay(async () => {
      throw new TypeError("fetch failed");
    });

    expect(delay).toBeLessThan(10);
  });

  it("keeps a long run of retries bounded", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(unavailable());

    const startedAt = Date.now();
    await rejection(client({ maxRetries: 20 }).videoTitle(VIDEO_ID));

    expect(fetchMock).toHaveBeenCalledTimes(21);
    expect(Date.now() - startedAt).toBeLessThan(20 * 10_000);
  });

  it.each([
    { header: "7", expected: 7_000 },
    { header: "0", expected: 0 },
    { header: "3600", expected: 30_000 },
    { header: "99999999999999999999999", expected: 30_000 },
    { header: "Thu, 24 Dec 2026 12:00:12 GMT", expected: 12_000 },
    { header: "Thu, 24 Dec 2026 18:00:00 GMT", expected: 30_000 },
    { header: "Thu, 24 Dec 2026 11:00:00 GMT", expected: 0 },
  ])("waits as long as Retry-After: $header asks, up to 30 s", async ({ header, expected }) => {
    vi.setSystemTime(new Date("2026-12-24T12:00:00Z"));

    expect(await retryDelay(unavailable(header))).toBe(expected);
  });

  it("honours Retry-After on a 403 rate limit", async () => {
    const delay = await retryDelay(async () =>
      googleError(403, "rateLimitExceeded", { headers: { "retry-after": "4" } })
    );

    expect(delay).toBe(4_000);
  });

  it.each(["soon", "-5", "1.5", ""])("ignores the malformed Retry-After '%s'", async (header) => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);

    const delay = await retryDelay(unavailable(header));

    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThan(1_000);
  });
});
