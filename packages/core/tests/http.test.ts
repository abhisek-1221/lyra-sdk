import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthError, NotFoundError, QuotaError, YTError } from "../src/errors.js";
import { HttpClient } from "../src/http.js";

function jsonResponse(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    ...init,
  });
}

describe("HttpClient", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("retries transient HTTP failures before returning JSON", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("temporary", { status: 500 }))
      .mockResolvedValueOnce(jsonResponse({ items: [{ id: "abc" }] }));

    const http = new HttpClient({
      apiKey: "test-key",
      baseUrl: "https://example.test",
      maxRetries: 1,
    });

    await expect(
      http.get<{ items: Array<{ id: string }> }>("videos", { id: "abc" })
    ).resolves.toEqual({
      items: [{ id: "abc" }],
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry non-retryable not-found responses", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("missing", { status: 404 }));
    const http = new HttpClient({
      apiKey: "test-key",
      baseUrl: "https://example.test",
      maxRetries: 2,
    });

    await expect(http.get("videos", { id: "abc" })).rejects.toThrow(NotFoundError);
    await expect(http.get("videos", { id: "abc" })).rejects.toThrow("Video not found: abc");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("maps auth and quota errors without retrying", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("bad API key", { status: 403 }))
      .mockResolvedValueOnce(new Response("quotaExceeded", { status: 403 }));
    const http = new HttpClient({
      apiKey: "test-key",
      baseUrl: "https://example.test",
      maxRetries: 2,
    });

    await expect(http.get("videos", { id: "abc" })).rejects.toThrow(AuthError);
    await expect(http.get("videos", { id: "abc" })).rejects.toThrow(QuotaError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("surfaces retryable status after retries are exhausted", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("slow down", { status: 429 }));
    const http = new HttpClient({
      apiKey: "test-key",
      baseUrl: "https://example.test",
      maxRetries: 1,
    });

    await expect(http.get("videos", { id: "abc" })).rejects.toMatchObject<Partial<YTError>>({
      statusCode: 429,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // The public client has no call that takes a signal yet, so cancellation is tested here.
  describe("cancellation", () => {
    const http = new HttpClient({ apiKey: "test-key", baseUrl: "https://example.test" });

    /** Never answers, and like a badly behaved server ignores the abort too. */
    const hang = () => new Promise<Response>(() => {});

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("rejects at once with the signal's reason and cancels the request", async () => {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(hang);
      const caller = new AbortController();
      const reason = { why: "user typed another letter" };

      const request = http.get("videos", { id: "abc" }, caller.signal);
      caller.abort(reason);

      await expect(request).rejects.toBe(reason);
      expect(fetchMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("cancels while the body is being read", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(new ReadableStream()));
      const caller = new AbortController();

      const request = http.get("videos", { id: "abc" }, caller.signal);
      await vi.advanceTimersByTimeAsync(1);
      caller.abort();

      await expect(request).rejects.toBe(caller.signal.reason);
    });

    it("cuts a backoff wait short without sending another request", async () => {
      const fetchMock = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(
          async () => new Response("", { status: 503, headers: { "retry-after": "20" } })
        );
      const caller = new AbortController();

      const request = http.get("videos", { id: "abc" }, caller.signal);
      await vi.advanceTimersByTimeAsync(1);
      expect(vi.getTimerCount()).toBe(1);
      caller.abort();

      await expect(request).rejects.toBe(caller.signal.reason);
      expect(vi.getTimerCount()).toBe(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("sends nothing when the signal is already aborted", async () => {
      const fetchMock = vi.spyOn(globalThis, "fetch");

      await expect(http.get("videos", { id: "abc" }, AbortSignal.abort("too late"))).rejects.toBe(
        "too late"
      );

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("leaves no listener on a signal shared by many requests", async () => {
      vi.spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(new Response("", { status: 503 }))
        .mockResolvedValueOnce(jsonResponse({ items: [] }));
      const { signal } = new AbortController();
      const added = vi.spyOn(signal, "addEventListener");
      const removed = vi.spyOn(signal, "removeEventListener");

      const request = http.get("videos", { id: "abc" }, signal);
      await vi.runAllTimersAsync();
      await request;

      expect(added).toHaveBeenCalled();
      expect(removed).toHaveBeenCalledTimes(added.mock.calls.length);
    });
  });
});
