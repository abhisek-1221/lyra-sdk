import { afterEach, describe, expect, it, vi } from "vitest";
import { createAITools } from "../src/ai-tools/index.js";

const VIDEO = "dQw4w9WgXcQ";

function thread(index: number) {
  const id = `t${index}`;
  return {
    id,
    snippet: {
      channelId: "UCuAXFkgsw1L7xaCfnd5JJOw",
      videoId: VIDEO,
      topLevelComment: {
        id,
        snippet: {
          authorDisplayName: "author",
          authorProfileImageUrl: "",
          authorChannelUrl: "",
          textDisplay: "love this",
          likeCount: 0,
          publishedAt: "2024-01-15T10:00:00Z",
          updatedAt: "2024-01-15T10:00:00Z",
        },
      },
      canReply: true,
      totalReplyCount: 0,
      isPublic: true,
    },
  };
}

/** A video where every page is full of matches and there is always another page. */
function serveEndlessMatches() {
  const queries: URLSearchParams[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const query = new URL(String(input)).searchParams;
    const size = Number(query.get("maxResults"));
    const from = queries.length * 100;
    queries.push(query);
    const items = Array.from({ length: size }, (_, i) => thread(from + i));
    return new Response(JSON.stringify({ items, nextPageToken: `P${queries.length}` }));
  });
  return queries;
}

/** Calls the tool as an agent framework does: arguments go through the schema first. */
async function searchComments(args: Record<string, unknown>) {
  const tool = createAITools({ apiKey: "test-key" }).searchComments;
  return tool.execute(tool.parameters.parse({ videoId: VIDEO, query: "love", ...args }));
}

describe("searchComments AI tool", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns 20 matches in one request when the agent sets no limit", async () => {
    const queries = serveEndlessMatches();

    expect(await searchComments({})).toHaveLength(20);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.get("searchTerms")).toBe("love");
  });

  it("honours the limit the agent sets", async () => {
    serveEndlessMatches();

    expect(await searchComments({ maxResults: 3 })).toHaveLength(3);
  });

  it.each([0, 101, 2.5])("rejects a limit of %s without a request", async (maxResults) => {
    const queries = serveEndlessMatches();

    await expect(searchComments({ maxResults })).rejects.toThrow(/maxResults/);
    expect(queries).toHaveLength(0);
  });
});
