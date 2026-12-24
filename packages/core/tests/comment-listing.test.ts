import { afterEach, describe, expect, it, vi } from "vitest";
import { yt } from "../src/index.js";

const VIDEO = "dQw4w9WgXcQ";
const CHANNEL = "UCuAXFkgsw1L7xaCfnd5JJOw";

function comment(id: string, likeCount = 0, author: string | null = `UC-${id}`) {
  return {
    id,
    snippet: {
      authorDisplayName: `Author of ${id}`,
      authorProfileImageUrl: "",
      authorChannelUrl: "",
      ...(author === null ? {} : { authorChannelId: { value: author } }),
      textDisplay: id,
      likeCount,
      publishedAt: "2024-01-15T10:00:00Z",
      updatedAt: "2024-01-15T10:00:00Z",
    },
  };
}

function thread(id: string, likeCount = 0, author: string | null = `UC-${id}`) {
  return {
    id,
    snippet: {
      channelId: CHANNEL,
      videoId: VIDEO,
      topLevelComment: comment(`c-${id}`, likeCount, author),
      canReply: true,
      totalReplyCount: 0,
      isPublic: true,
    },
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

/** Stubs fetch and records the query of every request the client sends. */
function stubFetch(respond: (query: URLSearchParams) => Response) {
  const requests: URLSearchParams[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const query = new URL(String(input)).searchParams;
    requests.push(query);
    if (requests.length > 50) throw new Error("Runaway pagination");
    return respond(query);
  });
  return requests;
}

/** Serves `total` threads the way YouTube does, rejecting search + relevance. */
function serveThreads(total: number, likes: (index: number) => number = () => 0) {
  return stubFetch((query) => {
    if (query.get("searchTerms") && query.get("order") === "relevance") {
      return json({ error: { code: 400, message: "processingFailure" } }, 400);
    }
    const start = Number(query.get("pageToken") ?? 0);
    const end = Math.min(start + Number(query.get("maxResults")), total);
    const items = [];
    for (let i = start; i < end; i++) items.push(thread(`t${i}`, likes(i)));
    return json(end < total ? { items, nextPageToken: String(end) } : { items });
  });
}

/** Serves scripted pages: the first has no token, the others are keyed by theirs. */
function servePages(pages: Record<string, unknown>) {
  return stubFetch((query) => json(pages[query.get("pageToken") ?? "first"]));
}

function client() {
  return yt("test-key", { baseUrl: "https://example.test", maxRetries: 0 });
}

const ids = (threads: Array<{ id: string }>) => threads.map((t) => t.id);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("comment search", () => {
  it("honours the listing options", async () => {
    const requests = serveThreads(500);

    const threads = await client().searchComments(VIDEO, "love", {
      maxResults: 7,
      order: "time",
      textFormat: "html",
    });

    expect(threads).toHaveLength(7);
    expect(requests).toHaveLength(1);
    expect(Object.fromEntries(requests[0]!)).toMatchObject({
      videoId: VIDEO,
      searchTerms: "love",
      maxResults: "7",
      order: "time",
      textFormat: "html",
    });
  });

  it("stops at 100 threads when maxResults is not set, from any entry point", async () => {
    const searches = {
      search: () => client().searchComments(VIDEO, "love"),
      "empty search": () => client().searchComments(VIDEO, ""),
      listing: () => client().comments(VIDEO, { searchTerms: "love" }),
      channel: () => client().channelComments(CHANNEL, { searchTerms: "love" }),
      query: async () => (await client().commentQuery(VIDEO).search("love").execute()).threads,
    };

    for (const [name, search] of Object.entries(searches)) {
      const requests = serveThreads(250);
      expect(await search(), name).toHaveLength(100);
      expect(requests, name).toHaveLength(1);
    }
  });

  it("fetches every match when maxResults is Infinity", async () => {
    const requests = serveThreads(250);

    const threads = await client().searchComments(VIDEO, "love", { maxResults: Infinity });

    expect(threads).toHaveLength(250);
    expect(requests).toHaveLength(3);
  });

  it("ranks by likes instead of sending relevance, from any entry point", async () => {
    const opts = { order: "relevance", maxResults: 3 } as const;
    const searches = {
      search: () => client().searchComments(VIDEO, "love", opts),
      listing: () => client().comments(VIDEO, { ...opts, searchTerms: "love" }),
      replies: () => client().commentsWithReplies(VIDEO, { ...opts, searchTerms: "love" }),
      channel: () => client().channelComments(CHANNEL, { ...opts, searchTerms: "love" }),
      query: async () =>
        (await client().commentQuery(VIDEO).order("relevance").search("love").limit(3).execute())
          .threads,
    };

    for (const [name, search] of Object.entries(searches)) {
      // Likes run 0..4 twice over, so t4 and t9 tie for first and t3 comes next.
      const requests = serveThreads(10, (i) => i % 5);
      expect(ids(await search()), name).toEqual(["t4", "t9", "t3"]);
      expect(requests, name).toHaveLength(1);
      expect(requests[0]!.get("order"), name).toBe("time");
      expect(requests[0]!.get("maxResults"), name).toBe("100");
    }
  });

  it("ranks everything it fetched without spending more requests than a plain search", async () => {
    const plain = serveThreads(1000);
    await client().searchComments(VIDEO, "love", { maxResults: 150 });
    expect(plain).toHaveLength(2);

    // The last thread of the second full page has the most likes.
    const ranked = serveThreads(1000, (i) => i);
    const threads = await client().searchComments(VIDEO, "love", {
      order: "relevance",
      maxResults: 150,
    });

    expect(ranked).toHaveLength(2);
    expect(threads).toHaveLength(150);
    expect(threads[0]!.id).toBe("t199");
    expect(threads[149]!.id).toBe("t50");
  });
});

describe("comment listing", () => {
  it("stays unlimited without search terms", async () => {
    serveThreads(250);

    expect(await client().comments(VIDEO)).toHaveLength(250);
    expect(await client().channelComments(CHANNEL)).toHaveLength(250);
  });

  it("still asks YouTube for relevance without search terms", async () => {
    const requests = serveThreads(5);

    await client().comments(VIDEO, { order: "relevance", maxResults: 5 });

    expect(requests[0]!.get("order")).toBe("relevance");
    expect(requests[0]!.get("maxResults")).toBe("5");
  });

  describe.each([
    { name: "video", item: thread, list: () => client().comments(VIDEO) },
    { name: "channel", item: thread, list: () => client().channelComments(CHANNEL) },
    { name: "replies", item: comment, list: () => client().commentReplies("parent") },
  ])("pagination of $name", ({ item, list }) => {
    it("skips empty pages that carry a token", async () => {
      const requests = servePages({
        first: { items: [], nextPageToken: "A" },
        A: { items: [item("t1")], nextPageToken: "B" },
        B: { nextPageToken: "C" },
        C: { items: [item("t2")] },
      });

      expect(ids(await list())).toEqual(["t1", "t2"]);
      expect(requests).toHaveLength(4);
    });

    it("ends on a token it has already seen", async () => {
      const requests = servePages({
        first: { items: [item("t1")], nextPageToken: "A" },
        A: { items: [item("t2")], nextPageToken: "B" },
        B: { items: [item("t3")], nextPageToken: "A" },
      });

      expect(ids(await list())).toEqual(["t1", "t2", "t3"]);
      expect(requests).toHaveLength(3);
    });

    it("returns an item seen on two pages once", async () => {
      servePages({
        first: { items: [item("t1"), item("t2")], nextPageToken: "A" },
        A: { items: [item("t2"), item("t3")] },
      });

      expect(ids(await list())).toEqual(["t1", "t2", "t3"]);
    });
  });

  it("does not count duplicates towards maxResults", async () => {
    const requests = servePages({
      first: { items: [thread("t1"), thread("t2")], nextPageToken: "A" },
      A: { items: [thread("t2")], nextPageToken: "B" },
      B: { items: [thread("t3")] },
    });

    expect(ids(await client().comments(VIDEO, { maxResults: 3 }))).toEqual(["t1", "t2", "t3"]);
    expect(requests).toHaveLength(3);
  });
});

describe("a comment without an author channel id", () => {
  it("maps to an empty string and is left out of the unique authors", async () => {
    servePages({
      first: { items: [thread("t1", 0, null), thread("t2", 0, null), thread("t3", 0, "UC-known")] },
    });

    const { threads, stats } = await client().commentQuery(VIDEO).execute();

    expect(threads.map((t) => t.topLevelComment.authorChannelId)).toEqual(["", "", "UC-known"]);
    expect(stats.uniqueAuthors).toBe(1);
  });
});
