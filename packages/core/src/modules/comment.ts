import type { HttpClient } from "../http.js";
import type {
  Comment,
  CommentOptions,
  CommentStats,
  CommentTextFormat,
  CommentThread,
} from "../types.js";
import { extractVideoId } from "../utils/index.js";

interface YTCommentSnippet {
  authorDisplayName: string;
  authorProfileImageUrl: string;
  authorChannelUrl: string;
  /** Missing for some deleted authors. */
  authorChannelId?: { value?: string };
  textDisplay: string;
  textOriginal?: string;
  likeCount: number;
  publishedAt: string;
  updatedAt: string;
  parentId?: string;
}

interface YTCommentResource {
  id: string;
  snippet: YTCommentSnippet;
}

interface YTCommentThreadSnippet {
  channelId: string;
  videoId: string;
  topLevelComment: YTCommentResource;
  canReply: boolean;
  totalReplyCount: number;
  isPublic: boolean;
}

interface YTCommentThreadResource {
  id: string;
  snippet: YTCommentThreadSnippet;
  replies?: { comments: YTCommentResource[] };
}

const PAGE_SIZE = 100;
const DEFAULT_SEARCH_LIMIT = 100;
const REPLY_FETCH_CONCURRENCY = 5;

function mapComment(c: YTCommentResource, textFormat: CommentTextFormat): Comment {
  const comment: Comment = {
    id: c.id,
    authorName: c.snippet.authorDisplayName,
    authorProfileImage: c.snippet.authorProfileImageUrl,
    authorChannelUrl: c.snippet.authorChannelUrl,
    authorChannelId: c.snippet.authorChannelId?.value ?? "",
    text:
      textFormat === "plainText"
        ? (c.snippet.textOriginal ?? c.snippet.textDisplay)
        : c.snippet.textDisplay,
    likeCount: c.snippet.likeCount,
    publishedAt: new Date(c.snippet.publishedAt),
    updatedAt: new Date(c.snippet.updatedAt),
  };

  if (c.snippet.parentId !== undefined) comment.parentId = c.snippet.parentId;
  return comment;
}

function mapThread(t: YTCommentThreadResource, textFormat: CommentTextFormat): CommentThread {
  const thread: CommentThread = {
    id: t.id,
    videoId: t.snippet.videoId,
    channelId: t.snippet.channelId,
    topLevelComment: mapComment(t.snippet.topLevelComment, textFormat),
    totalReplyCount: t.snippet.totalReplyCount,
    canReply: t.snippet.canReply,
    isPublic: t.snippet.isPublic,
  };

  const replies = t.replies?.comments?.map((c) => mapComment(c, textFormat));
  if (replies !== undefined) thread.replies = replies;
  return thread;
}

function resolveVideoId(urlOrId: string): string {
  return extractVideoId(urlOrId) ?? urlOrId;
}

/** A search is bounded by default; a plain listing is not. */
function resolveLimit({ maxResults, searchTerms }: CommentOptions): number {
  if (maxResults === undefined || Number.isNaN(maxResults)) {
    return searchTerms ? DEFAULT_SEARCH_LIMIT : Infinity;
  }
  return Math.floor(maxResults);
}

/** YouTube rejects `searchTerms` with `order=relevance`, so such a search is ranked here instead. */
function isRankedSearch(opts: CommentOptions): boolean {
  return Boolean(opts.searchTerms) && opts.order === "relevance";
}

function buildThreadParams(opts: CommentOptions): Record<string, string> {
  const params: Record<string, string> = { part: "snippet,replies" };
  const order = isRankedSearch(opts) ? "time" : opts.order;
  if (order) params.order = order;
  if (opts.searchTerms) params.searchTerms = opts.searchTerms;
  if (opts.textFormat) params.textFormat = opts.textFormat;
  return params;
}

interface Page<T> {
  items: T[];
  nextPageToken?: string;
}

interface PaginateOptions {
  /** Stop once this many items were yielded. */
  limit?: number;
  /** Always request full pages and yield them uncut, even past the limit. */
  fullPages?: boolean;
}

/**
 * The one pagination loop behind every comment listing. Fetches a page only when
 * it is asked for, skips empty pages, drops items already seen (pages shift while
 * comments are posted), and ends on a repeated token instead of looping forever.
 */
async function* paginate<T extends { id: string }>(
  http: HttpClient,
  path: string,
  params: Record<string, string>,
  { limit = Infinity, fullPages = false }: PaginateOptions = {}
): AsyncGenerator<Page<T>, void, undefined> {
  const seenIds = new Set<string>();
  const seenTokens = new Set<string>();
  let count = 0;
  let pageToken: string | undefined;

  while (count < limit) {
    const remaining = limit - count;
    const query: Record<string, string> = {
      ...params,
      maxResults: String(fullPages ? PAGE_SIZE : Math.min(remaining, PAGE_SIZE)),
    };
    if (pageToken) query.pageToken = pageToken;

    const data = await http.get<{ items?: T[]; nextPageToken?: string }>(path, query);
    const fresh = (data.items ?? []).filter((item) => {
      if (seenIds.has(item.id)) return false;
      seenIds.add(item.id);
      return true;
    });
    const items = fullPages ? fresh : fresh.slice(0, remaining);
    count += items.length;

    const next = data.nextPageToken;
    pageToken = next && !seenTokens.has(next) ? next : undefined;
    if (pageToken) seenTokens.add(pageToken);

    if (items.length > 0) yield pageToken ? { items, nextPageToken: pageToken } : { items };
    if (!pageToken) return;
  }
}

/** Lists the threads of `target`, the parameter that names a video or a channel. */
async function listThreads(
  http: HttpClient,
  target: Record<string, string>,
  opts: CommentOptions
): Promise<CommentThread[]> {
  const textFormat = opts.textFormat ?? "plainText";
  const limit = resolveLimit(opts);
  const ranked = isRankedSearch(opts);
  const params = { ...buildThreadParams(opts), ...target };

  const threads: CommentThread[] = [];
  for await (const page of paginate<YTCommentThreadResource>(http, "commentThreads", params, {
    limit,
    fullPages: ranked,
  })) {
    threads.push(...page.items.map((item) => mapThread(item, textFormat)));
  }

  if (!ranked) return threads;
  return threads
    .sort((a, b) => b.topLevelComment.likeCount - a.topLevelComment.likeCount)
    .slice(0, Math.max(0, limit));
}

async function pool<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;

  async function worker() {
    while (next < items.length) {
      const idx = next++;
      const item = items[idx];
      if (item !== undefined) {
        results[idx] = await fn(item, idx);
      }
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

export async function hydrateMissingReplies(
  http: HttpClient,
  threads: CommentThread[],
  textFormat: CommentTextFormat = "plainText",
  concurrency = REPLY_FETCH_CONCURRENCY
): Promise<CommentThread[]> {
  if (!Number.isFinite(concurrency) || concurrency < 1) {
    concurrency = Math.max(1, Math.floor(REPLY_FETCH_CONCURRENCY));
  } else {
    concurrency = Math.floor(concurrency);
  }

  const needsReplies = threads
    .map((thread, index) => ({ thread, index }))
    .filter(
      ({ thread }) =>
        thread.totalReplyCount > 0 &&
        (!thread.replies || thread.replies.length < thread.totalReplyCount)
    );

  if (needsReplies.length === 0) return threads;

  const updated = [...threads];
  await pool(needsReplies, concurrency, async ({ thread, index }) => {
    const allReplies = await getCommentReplies(http, thread.topLevelComment.id, textFormat);
    updated[index] = { ...thread, replies: allReplies };
  });

  return updated;
}

export async function getVideoComments(
  http: HttpClient,
  videoUrlOrId: string,
  opts: CommentOptions = {}
): Promise<CommentThread[]> {
  return listThreads(http, { videoId: resolveVideoId(videoUrlOrId) }, opts);
}

export async function getCommentReplies(
  http: HttpClient,
  parentId: string,
  textFormat: CommentTextFormat = "plainText"
): Promise<Comment[]> {
  const params = { part: "snippet", parentId, textFormat };

  const comments: Comment[] = [];
  for await (const page of paginate<YTCommentResource>(http, "comments", params)) {
    comments.push(...page.items.map((item) => mapComment(item, textFormat)));
  }
  return comments;
}

export async function getCommentsWithReplies(
  http: HttpClient,
  videoUrlOrId: string,
  opts: CommentOptions = {}
): Promise<CommentThread[]> {
  const threads = await getVideoComments(http, videoUrlOrId, opts);
  const textFormat = opts.textFormat ?? "plainText";
  return hydrateMissingReplies(http, threads, textFormat);
}

export async function getTopComments(
  http: HttpClient,
  videoUrlOrId: string,
  limit = 20
): Promise<CommentThread[]> {
  const threads = await getVideoComments(http, videoUrlOrId, {
    order: "relevance",
    maxResults: Math.min(limit, PAGE_SIZE),
  });

  return threads.slice(0, limit);
}

export async function searchComments(
  http: HttpClient,
  videoUrlOrId: string,
  query: string,
  opts: CommentOptions = {}
): Promise<CommentThread[]> {
  return getVideoComments(http, videoUrlOrId, {
    ...opts,
    // Set here too, so that an empty query doesn't become an unlimited listing.
    maxResults: opts.maxResults ?? DEFAULT_SEARCH_LIMIT,
    searchTerms: query,
    textFormat: opts.textFormat ?? "plainText",
  });
}

export async function getChannelComments(
  http: HttpClient,
  channelId: string,
  opts: CommentOptions = {}
): Promise<CommentThread[]> {
  return listThreads(http, { allThreadsRelatedToChannelId: channelId }, opts);
}

export function getCommentStats(videoId: string, threads: CommentThread[]): CommentStats {
  const allComments: Comment[] = [];
  let totalReplies = 0;

  for (const t of threads) {
    allComments.push(t.topLevelComment);
    if (t.replies) {
      allComments.push(...t.replies);
      totalReplies += t.replies.length;
    }
    totalReplies += Math.max(0, t.totalReplyCount - (t.replies?.length ?? 0));
  }

  const uniqueAuthors = new Set(allComments.map((c) => c.authorChannelId).filter(Boolean)).size;
  const totalLikes = allComments.reduce((sum, c) => sum + c.likeCount, 0);
  const mostLiked = allComments.reduce<Comment | null>(
    (best, c) => (c.likeCount > (best?.likeCount ?? -1) ? c : best),
    null
  );

  return {
    videoId,
    totalComments: threads.length,
    totalReplies,
    uniqueAuthors,
    mostLikedComment: mostLiked,
    avgLikes:
      allComments.length > 0 ? Math.round((totalLikes / allComments.length) * 100) / 100 : 0,
    replyRatio: threads.length > 0 ? Math.round((totalReplies / threads.length) * 100) / 100 : 0,
  };
}

export function flattenComments(threads: CommentThread[]): Comment[] {
  const flat: Comment[] = [];
  for (const t of threads) {
    flat.push(t.topLevelComment);
    if (t.replies) {
      flat.push(...t.replies);
    }
  }
  return flat;
}
