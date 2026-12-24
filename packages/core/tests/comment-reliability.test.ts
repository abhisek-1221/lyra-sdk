import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type CommentPage,
  type CommentThread,
  NotFoundError,
  QuotaError,
  YTError,
  yt,
} from "../src/index.js";

const VIDEO = "dQw4w9WgXcQ";
const CHANNEL = "UCuAXFkgsw1L7xaCfnd5JJOw";

function comment(id: string, likeCount = 0) {
  return {
    id,
    snippet: {
      authorDisplayName: id,
      authorProfileImageUrl: "",
      authorChannelUrl: "",
      authorChannelId: { value: `UC-${id}` },
      textDisplay: id,
      likeCount,
      publishedAt: "2024-01-15T10:00:00Z",
      updatedAt: "2024-01-15T10:00:00Z",
    },
  };
}

/** A thread with `replyCount` replies, of which only `inline` come with the listing. */
function thread(id: string, { likes = 0, replyCount = 0, inline = [] as string[] } = {}) {
  return {
    id,
    snippet: {
      channelId: CHANNEL,
      videoId: VIDEO,
      topLevelComment: comment(`c-${id}`, likes),
      canReply: true,
      totalReplyCount: replyCount,
      isPublic: true,
    },
    ...(inline.length > 0 && { replies: { comments: inline.map((r) => comment(r)) } }),
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function failure(status: number, reason: string): Response {
  return json({ error: { code: status, message: reason, errors: [{ reason }] } }, status);
}

const quotaExceeded = () => failure(403, "quotaExceeded");

type Reply = Response | Promise<Response> | object;

/**
 * Stubs fetch with scripted answers and records each request by its key: the page
 * token of a thread page ("first" without one), or `parentId` and `parentId/token`
 * for reply pages.
 */
function serve(answers: Record<string, Reply | (() => Reply)>) {
  const requests: string[] = [];
  const queries: URLSearchParams[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const query = new URL(String(input)).searchParams;
    const key = [query.get("parentId"), query.get("pageToken")].filter(Boolean).join("/");
    requests.push(key || "first");
    queries.push(query);
    const scripted = answers[key || "first"];
    if (!scripted) throw new Error(`Unexpected request: ${key}`);
    const answer = await (typeof scripted === "function" ? scripted() : scripted);
    return answer instanceof Response ? answer : json(answer);
  });
  return { requests, queries };
}

/** Three pages of one thread each: t1, t2, t3. */
const THREE_PAGES = {
  first: { items: [thread("t1")], nextPageToken: "P2" },
  P2: { items: [thread("t2")], nextPageToken: "P3" },
  P3: { items: [thread("t3")] },
};

function client(maxRetries = 0) {
  return yt("test-key", { baseUrl: "https://example.test", maxRetries });
}

const ids = (items: Array<{ id: string }> = []) => items.map((item) => item.id);
const replyIds = (threads: CommentThread[] = []) =>
  Object.fromEntries(threads.map((t) => [t.id, ids(t.replies)]));

async function collect(pages: AsyncIterable<CommentPage>): Promise<CommentPage[]> {
  const collected: CommentPage[] = [];
  for await (const page of pages) collected.push(page);
  return collected;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("commentPages", () => {
  it("yields the first page after one request and sends no more once the caller breaks", async () => {
    const { requests } = serve(THREE_PAGES);

    for await (const page of client().commentPages(VIDEO)) {
      expect(ids(page.threads)).toEqual(["t1"]);
      expect(page.nextPageToken).toBe("P2");
      expect(requests).toEqual(["first"]);
      break;
    }

    expect(requests).toEqual(["first"]);
  });

  it("streams to the end, leaving the token out of the last page", async () => {
    serve(THREE_PAGES);

    const pages = await collect(client().commentPages(`https://youtu.be/${VIDEO}`));

    expect(pages.map((p) => ids(p.threads))).toEqual([["t1"], ["t2"], ["t3"]]);
    expect(pages.map((p) => p.nextPageToken)).toEqual(["P2", "P3", undefined]);
  });

  it("resumes from a page token", async () => {
    const { requests } = serve(THREE_PAGES);

    const pages = await collect(client().commentPages(VIDEO, { pageToken: "P2" }));

    expect(pages.map((p) => ids(p.threads))).toEqual([["t2"], ["t3"]]);
    expect(requests).toEqual(["P2", "P3"]);
  });

  it("streams a relevance search in time order, up to the limit", async () => {
    const { queries } = serve({
      first: { items: [thread("t1"), thread("t2", { likes: 5 })], nextPageToken: "P2" },
      P2: { items: [thread("t3", { likes: 9 })], nextPageToken: "P3" },
    });

    const pages = await collect(
      client().commentPages(VIDEO, { searchTerms: "love", order: "relevance", maxResults: 3 })
    );

    expect(pages.map((p) => ids(p.threads))).toEqual([["t1", "t2"], ["t3"]]);
    expect(queries.map((q) => q.get("order"))).toEqual(["time", "time"]);
    expect(queries.map((q) => q.get("maxResults"))).toEqual(["3", "1"]);
  });

  it("offers no token after a page that was cut to the limit", async () => {
    serve({ first: { items: [thread("t1"), thread("t2")], nextPageToken: "P2" } });

    const pages = await collect(client().commentPages(VIDEO, { maxResults: 1 }));

    expect(pages.map((p) => ids(p.threads))).toEqual([["t1"]]);
    expect(pages[0]).not.toHaveProperty("nextPageToken");
  });
});

describe("signal", () => {
  const calls = {
    comments: (signal: AbortSignal) => client(3).comments(VIDEO, { signal }),
    searchComments: (signal: AbortSignal) => client(3).searchComments(VIDEO, "love", { signal }),
    channelComments: (signal: AbortSignal) => client(3).channelComments(CHANNEL, { signal }),
    topComments: (signal: AbortSignal) => client(3).topComments(VIDEO, 5, { signal }),
    commentPages: (signal: AbortSignal) => collect(client(3).commentPages(VIDEO, { signal })),
    commentsWithReplies: (signal: AbortSignal) => client(3).commentsWithReplies(VIDEO, { signal }),
    commentQuery: (signal: AbortSignal) =>
      client(3).commentQuery(VIDEO).withAllReplies().signal(signal).execute(),
  };

  it.each(Object.entries(calls))("cancels %s mid-listing", async (_name, call) => {
    const controller = new AbortController();
    const reason = { why: "a newer search" };
    const { requests } = serve({
      first: { items: [thread("t1")], nextPageToken: "P2" },
      P2: () => {
        queueMicrotask(() => controller.abort(reason));
        return new Promise<Response>(() => {});
      },
    });

    await expect(call(controller.signal)).rejects.toBe(reason);
    expect(requests).toEqual(["first", "P2"]);
  });

  it("cancels at once when it aborts just before a retry wait", async () => {
    vi.useFakeTimers();
    // The gap between an attempt and its wait is a few microtasks long: try each one.
    for (let ticks = 0; ticks < 30; ticks++) {
      const controller = new AbortController();
      const { requests } = serve({
        first: () => {
          void (async () => {
            for (let i = 0; i < ticks; i++) await null;
            controller.abort("stop");
          })();
          return new Response("", { status: 503, headers: { "retry-after": "20" } });
        },
      });
      let outcome: unknown;
      calls.comments(controller.signal).catch((err: unknown) => {
        outcome = err;
      });

      await vi.advanceTimersByTimeAsync(1);

      expect(outcome, `aborted after ${ticks} ticks`).toBe("stop");
      expect(requests).toEqual(["first"]);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it.each(Object.entries(calls))("sends nothing for %s once aborted", async (_name, call) => {
    const { requests } = serve(THREE_PAGES);
    await expect(call(AbortSignal.abort("stop"))).rejects.toBe("stop");
    expect(requests).toEqual([]);
  });

  it("cancels commentReplies", async () => {
    const controller = new AbortController();
    const { requests } = serve({
      parent: () => {
        queueMicrotask(() => controller.abort("stop"));
        return new Promise<Response>(() => {});
      },
    });

    const call = client(3).commentReplies("parent", { signal: controller.signal });

    await expect(call).rejects.toBe("stop");
    expect(requests).toEqual(["parent"]);
  });
});

describe("maxRequests", () => {
  it("ends a listing normally with what was fetched", async () => {
    const { requests } = serve(THREE_PAGES);

    const threads = await client().comments(VIDEO, { maxRequests: 2 });

    expect(ids(threads)).toEqual(["t1", "t2"]);
    expect(requests).toEqual(["first", "P2"]);
  });

  it("does not count retries", async () => {
    vi.useFakeTimers();
    let failures = 1;
    const { requests } = serve({
      ...THREE_PAGES,
      first: () => (failures-- > 0 ? failure(503, "backendError") : THREE_PAGES.first),
    });

    const call = client(1).comments(VIDEO, { maxRequests: 2 });
    await vi.runAllTimersAsync();

    expect(ids(await call)).toEqual(["t1", "t2"]);
    expect(requests).toEqual(["first", "first", "P2"]);
  });

  it("fetches nothing with a budget of zero", async () => {
    const { requests } = serve(THREE_PAGES);
    expect(await client().comments(VIDEO, { maxRequests: 0 })).toEqual([]);
    expect(requests).toEqual([]);
  });

  it("still hands over where to resume when the budget went on empty pages", async () => {
    serve({
      first: { items: [thread("t1")], nextPageToken: "P2" },
      P2: { items: [], nextPageToken: "P3" },
    });

    const pages = await collect(client().commentPages(VIDEO, { maxRequests: 2 }));

    expect(pages.map((p) => ids(p.threads))).toEqual([["t1"], []]);
    expect(pages[1]!.nextPageToken).toBe("P3");
  });

  it("falls back to 20 top comments when the limit is not a number", async () => {
    const { requests, queries } = serve({
      first: {
        items: Array.from({ length: 20 }, (_, i) => thread(`t${i}`)),
        nextPageToken: "P2",
      },
    });

    // What `Number(req.query.limit)` gives for a malformed query.
    const threads = await client().topComments(VIDEO, Number("abc"));

    expect(threads).toHaveLength(20);
    expect(queries[0]?.get("maxResults")).toBe("20");
    expect(requests).toEqual(["first"]);
  });

  it("applies to topComments", async () => {
    const { requests } = serve(THREE_PAGES);

    const threads = await client().topComments(VIDEO, 5, { maxRequests: 2 });

    expect(ids(threads)).toEqual(["t1", "t2"]);
    expect(requests).toEqual(["first", "P2"]);
  });

  it("applies to commentReplies", async () => {
    const { requests } = serve({
      parent: { items: [comment("r1")], nextPageToken: "R2" },
    });

    const replies = await client().commentReplies("parent", { maxRequests: 1 });

    expect(ids(replies)).toEqual(["r1"]);
    expect(requests).toEqual(["parent"]);
  });
});

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => expect.unreachable("expected a rejection"),
    (err: unknown) => err
  );
}

describe("partial results of a failed listing", () => {
  const failing = { ...THREE_PAGES, P3: quotaExceeded };

  it.each(
    Object.entries({
      comments: () => client().comments(VIDEO),
      searchComments: () => client().searchComments(VIDEO, "love"),
      channelComments: () => client().channelComments(CHANNEL),
      commentsWithReplies: () => client().commentsWithReplies(VIDEO),
      commentQuery: () => client().commentQuery(VIDEO).execute(),
    })
  )("come with the original error of %s", async (_name, call) => {
    serve(failing);

    const err = await rejection(call());

    expect(err).toBeInstanceOf(QuotaError);
    expect(err).toMatchObject({ reason: "quotaExceeded", statusCode: 403 });
    expect(ids((err as QuotaError).partial?.threads)).toEqual(["t1", "t2"]);
    expect((err as QuotaError).partial?.nextPageToken).toBe("P3");
  });

  it("can be completed by resuming", async () => {
    serve(failing);
    const { partial } = (await rejection(client().comments(VIDEO))) as YTError;
    serve(THREE_PAGES);

    const rest = await client().comments(VIDEO, { pageToken: partial?.nextPageToken });

    expect(ids([...(partial?.threads ?? []), ...rest])).toEqual(["t1", "t2", "t3"]);
  });

  it("are left out when the first request fails", async () => {
    serve({ first: quotaExceeded, P2: quotaExceeded });

    for (const opts of [{}, { pageToken: "P2" }]) {
      const err = await rejection(client().comments(VIDEO, opts));
      expect(err).toBeInstanceOf(QuotaError);
      expect(err).not.toHaveProperty("partial");
    }
  });

  it("of a relevance search are ranked and resumable, as nothing was cut yet", async () => {
    serve({
      first: { items: [thread("t1"), thread("t2", { likes: 5 })], nextPageToken: "P2" },
      P2: quotaExceeded,
    });

    const err = await rejection(
      client().searchComments(VIDEO, "love", { order: "relevance", maxResults: 50 })
    );

    const { partial } = err as YTError;
    expect(ids(partial?.threads)).toEqual(["t2", "t1"]);
    expect(partial?.nextPageToken).toBe("P2");
  });

  it("of a stream hold only the token, as every thread was handed over", async () => {
    serve(failing);
    const seen: string[] = [];

    const err = await rejection(
      (async () => {
        for await (const page of client().commentPages(VIDEO)) seen.push(...ids(page.threads));
      })()
    );

    expect(seen).toEqual(["t1", "t2"]);
    expect(err).toBeInstanceOf(QuotaError);
    expect((err as QuotaError).partial).toEqual({ threads: [], nextPageToken: "P3" });
  });

  it("are not added to an abort reason, even when it is a YTError", async () => {
    const controller = new AbortController();
    const reason = new YTError("superseded");
    serve({
      ...THREE_PAGES,
      P2: () => {
        controller.abort(reason);
        return THREE_PAGES.P2;
      },
    });

    const err = await rejection(client().comments(VIDEO, { signal: controller.signal }));

    expect(err).toBe(reason);
    expect(err).not.toHaveProperty("partial");
  });
});

describe("reply loading", () => {
  /** A thread that has two replies, one of them inline. */
  const partlyLoaded = (id: string) => thread(id, { replyCount: 2, inline: [`${id}-r1`] });
  const bothReplies = (id: string) => ({ items: [comment(`${id}-r1`), comment(`${id}-r2`)] });
  const ten = Array.from({ length: 10 }, (_, i) => `t${i}`);
  const never = () => new Promise<Response>(() => {});

  it("keeps the inline replies of a thread that is gone and continues", async () => {
    serve({
      first: { items: ["t1", "t2", "t3"].map(partlyLoaded) },
      "c-t1": bothReplies("t1"),
      "c-t2": () => failure(404, "commentNotFound"),
      "c-t3": bothReplies("t3"),
    });

    const threads = await client().commentsWithReplies(VIDEO);

    expect(replyIds(threads)).toEqual({
      t1: ["t1-r1", "t1-r2"],
      t2: ["t2-r1"],
      t3: ["t3-r1", "t3-r2"],
    });
  });

  it("stops every worker on another error and keeps what was loaded", async () => {
    vi.useFakeTimers();
    const { requests } = serve({
      first: { items: ten.map(partlyLoaded), nextPageToken: "P2" },
      "c-t0": bothReplies("t0"),
      "c-t1": { items: [comment("t1-r2")], nextPageToken: "more" },
      "c-t1/more": never,
      "c-t2": () => new Promise((resolve) => setTimeout(() => resolve(quotaExceeded()), 5)),
      "c-t3": never,
      "c-t4": never,
      "c-t5": never,
    });

    const failed = rejection(client(3).commentsWithReplies(VIDEO));
    await vi.advanceTimersByTimeAsync(5);
    const err = await failed;
    const sent = requests.length;
    await vi.runAllTimersAsync();

    expect(err).toBeInstanceOf(QuotaError);
    expect(requests).toHaveLength(sent);
    expect(requests).not.toContain("c-t6");
    const { partial } = err as QuotaError;
    expect(ids(partial?.threads)).toEqual(ten);
    expect(replyIds(partial?.threads)).toMatchObject({
      t0: ["t0-r1", "t0-r2"],
      t1: ["t1-r2", "t1-r1"],
      t2: ["t2-r1"],
      t9: ["t9-r1"],
    });
    // Resuming at P2 would never load the replies still missing here.
    expect(partial).not.toHaveProperty("nextPageToken");
  });

  it("does not retry a request once another one failed for good", async () => {
    vi.useFakeTimers();
    const { requests } = serve({
      first: { items: ["t1", "t2"].map(partlyLoaded) },
      "c-t1": () => failure(503, "backendError"),
      "c-t2": quotaExceeded,
    });

    const failed = rejection(client(3).commentsWithReplies(VIDEO));
    await vi.runAllTimersAsync();

    expect(await failed).toBeInstanceOf(QuotaError);
    expect(requests).toEqual(["first", "c-t1", "c-t2"]);
  });

  it.each(
    Object.entries({
      commentsWithReplies: (signal: AbortSignal) =>
        client(3).commentsWithReplies(VIDEO, { signal }),
      commentQuery: (signal: AbortSignal) =>
        client(3).commentQuery(VIDEO).withAllReplies().signal(signal).execute(),
    })
  )("is cancelled by the signal of %s", async (_name, call) => {
    const controller = new AbortController();
    // Not mistaken for a comment that is gone.
    const reason = new NotFoundError("Tab", "closed");
    const { requests } = serve({
      first: { items: ten.map(partlyLoaded) },
      ...Object.fromEntries(ten.map((id) => [`c-${id}`, never])),
      "c-t4": () => {
        queueMicrotask(() => controller.abort(reason));
        return never();
      },
    });

    const err = await rejection(call(controller.signal));

    expect(err).toBe(reason);
    expect(err).not.toHaveProperty("partial");
    expect(requests).toHaveLength(6);
  });

  it("shares the request budget with the listing and keeps partly loaded replies", async () => {
    const { requests } = serve({
      first: { items: ["t1", "t2"].map(partlyLoaded), nextPageToken: "P2" },
      "c-t1": { items: [comment("t1-r2")], nextPageToken: "more" },
      "c-t2": bothReplies("t2"),
    });

    const threads = await client().commentsWithReplies(VIDEO, { maxRequests: 3 });

    expect(requests).toEqual(["first", "c-t1", "c-t2"]);
    expect(replyIds(threads)).toEqual({ t1: ["t1-r2", "t1-r1"], t2: ["t2-r1", "t2-r2"] });
  });

  it("finishes a page before listing the next, so a resume skips no replies", async () => {
    const { requests } = serve({
      first: { items: [partlyLoaded("t1")], nextPageToken: "P2" },
      "c-t1": bothReplies("t1"),
      P2: quotaExceeded,
    });

    const { partial } = (await rejection(client().commentsWithReplies(VIDEO))) as YTError;

    expect(requests).toEqual(["first", "c-t1", "P2"]);
    expect(replyIds(partial?.threads)).toEqual({ t1: ["t1-r1", "t1-r2"] });
    expect(partial?.nextPageToken).toBe("P2");
  });

  it("only spends on the threads a relevance search returns", async () => {
    const { requests } = serve({
      first: {
        items: [partlyLoaded("t1"), thread("t2", { likes: 9, replyCount: 1 })],
        nextPageToken: "P2",
      },
      "c-t2": quotaExceeded,
    });

    const err = await rejection(
      client().commentsWithReplies(VIDEO, {
        searchTerms: "love",
        order: "relevance",
        maxResults: 1,
      })
    );

    expect(requests).toEqual(["first", "c-t2"]);
    expect(ids((err as YTError).partial?.threads)).toEqual(["t2"]);
    expect((err as YTError).partial).not.toHaveProperty("nextPageToken");
  });
});

describe("the query result", () => {
  const query = () => client().commentQuery(VIDEO);

  it("is complete when the listing reached its end", async () => {
    serve(THREE_PAGES);
    const result = await query().execute();
    expect(result.complete).toBe(true);
    expect(result).not.toHaveProperty("nextPageToken");
  });

  it.each(
    Object.entries({
      limit: () => query().limit(2),
      budget: () => query().maxRequests(2),
    })
  )("says where to resume when the %s ended it", async (_name, build) => {
    serve(THREE_PAGES);

    const result = await build().execute();
    expect(ids(result.threads)).toEqual(["t1", "t2"]);
    expect(result).toMatchObject({ complete: false, nextPageToken: "P3" });

    const rest = await query().pageToken(result.nextPageToken!).execute();
    expect(ids(rest.threads)).toEqual(["t3"]);
    expect(rest.complete).toBe(true);
  });

  it("offers no token when threads were cut off a page", async () => {
    const page = { items: [thread("t1"), thread("t2", { likes: 5 })] };
    for (const first of [page, { ...page, nextPageToken: "P2" }]) {
      serve({ first });
      const ranked = await query().search("love").order("relevance").limit(1).execute();
      const plain = await query().limit(1).execute();

      expect(ids(ranked.threads)).toEqual(["t2"]);
      expect(ids(plain.threads)).toEqual(["t1"]);
      for (const result of [ranked, plain]) {
        expect(result.complete).toBe(false);
        expect(result).not.toHaveProperty("nextPageToken");
      }
    }
  });

  it("offers no token when the budget ended before all replies were loaded", async () => {
    serve({
      first: { items: [thread("t1", { replyCount: 1 })], nextPageToken: "P2" },
      "c-t1": { items: [comment("r1")] },
    });

    const short = await query().withAllReplies().maxRequests(1).execute();
    expect(short.complete).toBe(false);
    expect(short).not.toHaveProperty("nextPageToken");

    const enough = await query().withAllReplies().maxRequests(2).execute();
    expect(enough).toMatchObject({ complete: false, nextPageToken: "P2" });
  });

  it("is complete despite a thread whose replies are gone", async () => {
    serve({
      first: { items: [thread("t1", { replyCount: 1 })] },
      "c-t1": () => failure(404, "commentNotFound"),
    });
    expect((await query().withAllReplies().execute()).complete).toBe(true);
  });

  it("is neither complete nor resumable when a repeated token ended the listing", async () => {
    serve({ ...THREE_PAGES, P3: { items: [thread("t3")], nextPageToken: "P2" } });

    const result = await query().execute();

    expect(ids(result.threads)).toEqual(["t1", "t2", "t3"]);
    expect(result.complete).toBe(false);
    expect(result).not.toHaveProperty("nextPageToken");
  });

  it("is not complete when a repeated token ended the replies of a thread", async () => {
    const { requests } = serve({
      first: { items: [thread("t1", { replyCount: 3, inline: ["r3"] })] },
      "c-t1": { items: [comment("r1")], nextPageToken: "R2" },
      "c-t1/R2": { items: [comment("r2")], nextPageToken: "R2" },
    });

    const result = await query().withAllReplies().execute();

    expect(requests).toEqual(["first", "c-t1", "c-t1/R2"]);
    expect(replyIds(result.threads)).toEqual({ t1: ["r1", "r2", "r3"] });
    expect(result.complete).toBe(false);
  });

  it("stays incomplete when only an earlier page is missing replies", async () => {
    const answers = {
      first: { items: [thread("t1", { replyCount: 2 })], nextPageToken: "P2" },
      "c-t1": { items: [comment("r1")], nextPageToken: "R2" },
      "c-t1/R2": { items: [], nextPageToken: "R2" },
      P2: { items: [thread("t2", { replyCount: 1 })], nextPageToken: "P3" },
      "c-t2": { items: [comment("r2")] },
      P3: { items: [thread("t3")] },
    };

    serve(answers);
    const whole = await query().withAllReplies().execute();
    expect(replyIds(whole.threads)).toEqual({ t1: ["r1"], t2: ["r2"], t3: [] });
    expect(whole.complete).toBe(false);

    // Resuming after t2 would never come back for the replies missing from t1.
    serve(answers);
    const limited = await query().withAllReplies().limit(2).execute();
    expect(ids(limited.threads)).toEqual(["t1", "t2"]);
    expect(limited.complete).toBe(false);
    expect(limited).not.toHaveProperty("nextPageToken");
  });

  it("is not complete when nothing was requested", async () => {
    serve(THREE_PAGES);
    const result = await query().pageToken("P2").maxRequests(0).execute();
    expect(result).toMatchObject({ threads: [], complete: false, nextPageToken: "P2" });
  });
});
