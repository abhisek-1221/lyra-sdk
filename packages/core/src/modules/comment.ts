import { NotFoundError, YTError } from "../errors.js";
import type { HttpClient } from "../http.js";
import type {
  Comment,
  CommentOptions,
  CommentPage,
  CommentReplyOptions,
  CommentStats,
  CommentTextFormat,
  CommentThread,
  PartialComments,
  TopCommentsOptions,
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
const DEFAULT_TOP_LIMIT = 20;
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

/** What the requests of one SDK call share, thread pages and reply pages alike. */
interface Call {
  http: HttpClient;
  signal: AbortSignal | undefined;
  budget: { requestsLeft: number };
}

function startCall(
  http: HttpClient,
  { signal, maxRequests = Infinity }: Pick<CommentOptions, "signal" | "maxRequests">
): Call {
  const requestsLeft = Number.isNaN(maxRequests) ? Infinity : Math.floor(maxRequests);
  return { http, signal, budget: { requestsLeft } };
}

interface Page<T> {
  items: T[];
  nextPageToken?: string;
}

interface PagerOptions {
  /** Stop once this many items were yielded. */
  limit?: number;
  /** Always request full pages and yield them uncut, even past the limit. */
  fullPages?: boolean;
  /** Start from this page instead of the first. */
  pageToken?: string | undefined;
}

/**
 * The one pagination loop behind every comment listing. Fetches a page only when
 * it is asked for, skips empty pages, drops items already seen (pages shift while
 * comments are posted), and ends on a repeated token instead of looping forever.
 * Afterwards, or after a failure, it tells how far it got.
 */
class Pager<T extends { id: string }> {
  /** Whether at least one page was fetched. */
  started = false;
  /** Whether the last page was reached, not just a repeated token, and nothing was cut off. */
  complete = false;
  /** Where to carry on without skipping an item; unset when there is no such page. */
  nextPageToken: string | undefined;

  constructor(
    private readonly call: Call,
    private readonly path: string,
    private readonly params: Record<string, string>,
    private readonly options: PagerOptions = {}
  ) {
    this.nextPageToken = options.pageToken || undefined;
  }

  async *pages(): AsyncGenerator<Page<T>, void, undefined> {
    const { http, signal, budget } = this.call;
    const { limit = Infinity, fullPages = false } = this.options;
    const seenIds = new Set<string>();
    const seenTokens = new Set([this.nextPageToken]);
    let count = 0;
    let ended = false;

    while (count < limit && budget.requestsLeft > 0 && !ended) {
      const remaining = limit - count;
      const query: Record<string, string> = {
        ...this.params,
        maxResults: String(fullPages ? PAGE_SIZE : Math.min(remaining, PAGE_SIZE)),
      };
      if (this.nextPageToken) query.pageToken = this.nextPageToken;

      budget.requestsLeft--;
      const data = await http.get<{ items?: T[]; nextPageToken?: string }>(
        this.path,
        query,
        signal
      );
      this.started = true;
      const fresh = (data.items ?? []).filter((item) => {
        if (seenIds.has(item.id)) return false;
        seenIds.add(item.id);
        return true;
      });
      const items = fullPages ? fresh : fresh.slice(0, remaining);
      count += items.length;

      const next = data.nextPageToken || undefined;
      const repeated = next !== undefined && seenTokens.has(next);
      seenTokens.add(next);
      ended = !next || repeated;
      // The next page starts after the items that were cut off, so its token would skip them.
      const cut = items.length < fresh.length;
      this.nextPageToken = cut || repeated ? undefined : next;
      this.complete = !cut && !next;

      if (items.length > 0) {
        yield this.nextPageToken ? { items, nextPageToken: this.nextPageToken } : { items };
      }
    }
  }
}

/** The parameter that names the video or channel whose threads to list. */
type ThreadTarget = { videoId: string } | { allThreadsRelatedToChannelId: string };

function threadPager(
  call: Call,
  target: ThreadTarget,
  opts: CommentOptions,
  fullPages = false
): Pager<YTCommentThreadResource> {
  const params = { ...buildThreadParams(opts), ...target };
  return new Pager(call, "commentThreads", params, {
    limit: resolveLimit(opts),
    fullPages,
    pageToken: opts.pageToken,
  });
}

/** Adds what a failed call had fetched to its error. An abort reason belongs to the caller. */
function attachPartial(err: unknown, partial: PartialComments, signal?: AbortSignal): void {
  if (signal?.aborted && err === signal.reason) return;
  if (err instanceof YTError) err.partial = partial;
}

export interface CommentListing extends PartialComments {
  /** Whether everything asked for was returned: every thread, and every reply if loaded. */
  complete: boolean;
}

/**
 * Lists the threads of a video or a channel, and loads the replies YouTube left out
 * when `withReplies` is set.
 */
export async function listThreads(
  http: HttpClient,
  target: ThreadTarget,
  opts: CommentOptions,
  withReplies = false
): Promise<CommentListing> {
  const textFormat = opts.textFormat ?? "plainText";
  const ranked = isRankedSearch(opts);
  const call = startCall(http, opts);
  const pager = threadPager(call, target, opts, ranked);

  const threads: CommentThread[] = [];
  let cut = false;
  let repliesLoaded = true;

  const loadReplies = async (from: number) => {
    // What an earlier page is missing stays missing. Starting from 0 covers every thread.
    const loadedBefore = from === 0 || repliesLoaded;
    repliesLoaded = false;
    const loaded = await loadMissingReplies(call, threads, from, textFormat);
    repliesLoaded = loadedBefore && loaded;
  };
  const progress = (): PartialComments => {
    // Resuming never comes back for what is missing from the pages already read.
    const nextPageToken = cut || !repliesLoaded ? undefined : pager.nextPageToken;
    return nextPageToken ? { threads, nextPageToken } : { threads };
  };

  try {
    for await (const page of pager.pages()) {
      const from = threads.length;
      threads.push(...page.items.map((item) => mapThread(item, textFormat)));
      if (!withReplies) continue;
      // Page by page, so that the next page's token leaves no replies behind. A ranked
      // search has to wait, or it would pay for the replies of threads it then cuts.
      if (ranked) repliesLoaded = !threads.some(lacksReplies);
      else await loadReplies(from);
    }
    if (ranked) {
      threads.sort(byLikes);
      cut = threads.splice(resolveLimit(opts)).length > 0;
      if (withReplies) await loadReplies(0);
    }
  } catch (err) {
    if (ranked) threads.sort(byLikes);
    if (pager.started) attachPartial(err, progress(), opts.signal);
    throw err;
  }

  return { ...progress(), complete: pager.complete && !cut && repliesLoaded };
}

function byLikes(a: CommentThread, b: CommentThread): number {
  return b.topLevelComment.likeCount - a.topLevelComment.likeCount;
}

function lacksReplies({ replies, totalReplyCount }: CommentThread): boolean {
  return totalReplyCount > 0 && (!replies || replies.length < totalReplyCount);
}

/**
 * Loads the missing replies of `threads`, starting at index `from`, in place.
 * A thread that is gone keeps the replies it has. Any other error stops all
 * workers, retries included, and is thrown once they have settled.
 *
 * @returns Whether the budget was enough to load them all.
 */
async function loadMissingReplies(
  call: Call,
  threads: CommentThread[],
  from: number,
  textFormat: CommentTextFormat
): Promise<boolean> {
  const queue: number[] = [];
  for (let i = from; i < threads.length; i++) {
    if (lacksReplies(threads[i]!)) queue.push(i);
  }

  // Aborted by the caller's signal or by the first fatal error, whichever comes first.
  const stop = new AbortController();
  const onAbort = () => stop.abort(call.signal?.reason);
  if (call.signal?.aborted) onAbort();
  call.signal?.addEventListener("abort", onAbort);

  let allLoaded = true;

  async function worker() {
    for (let i = queue.shift(); i !== undefined && !stop.signal.aborted; i = queue.shift()) {
      const thread = threads[i]!;
      const loaded: Comment[] = [];
      const pager = replyPager(
        { ...call, signal: stop.signal },
        thread.topLevelComment.id,
        textFormat
      );
      try {
        for await (const page of pager.pages()) {
          loaded.push(...page.items.map((item) => mapComment(item, textFormat)));
        }
        if (!pager.complete) allLoaded = false;
      } catch (err) {
        if (stop.signal.aborted || !(err instanceof NotFoundError)) stop.abort(err);
      }

      const replies = pager.complete ? loaded : mergeReplies(loaded, thread.replies);
      if (pager.started) threads[i] = { ...thread, replies };
    }
  }

  try {
    await Promise.all(Array.from({ length: REPLY_FETCH_CONCURRENCY }, worker));
  } finally {
    call.signal?.removeEventListener("abort", onAbort);
  }
  if (stop.signal.aborted) throw stop.signal.reason;
  return allLoaded;
}

function mergeReplies(loaded: Comment[], inline: Comment[] = []): Comment[] {
  const loadedIds = new Set(loaded.map((reply) => reply.id));
  return [...loaded, ...inline.filter((reply) => !loadedIds.has(reply.id))];
}

function replyPager(
  call: Call,
  parentId: string,
  textFormat: CommentTextFormat
): Pager<YTCommentResource> {
  return new Pager(call, "comments", { part: "snippet", parentId, textFormat });
}

export async function getVideoComments(
  http: HttpClient,
  videoUrlOrId: string,
  opts: CommentOptions = {}
): Promise<CommentThread[]> {
  const { threads } = await listThreads(http, { videoId: resolveVideoId(videoUrlOrId) }, opts);
  return threads;
}

/** Yields the threads of a video page by page, each fetched only when it is asked for. */
export async function* getCommentPages(
  http: HttpClient,
  videoUrlOrId: string,
  opts: CommentOptions = {}
): AsyncGenerator<CommentPage, void, undefined> {
  const textFormat = opts.textFormat ?? "plainText";
  const pager = threadPager(startCall(http, opts), { videoId: resolveVideoId(videoUrlOrId) }, opts);

  let resumeFrom = pager.nextPageToken;
  try {
    for await (const { items, ...rest } of pager.pages()) {
      resumeFrom = rest.nextPageToken;
      yield { threads: items.map((item) => mapThread(item, textFormat)), ...rest };
    }
  } catch (err) {
    const { started, nextPageToken } = pager;
    // The caller already has every thread, and keeping them all would defeat streaming.
    if (started) {
      attachPartial(err, { threads: [], ...(nextPageToken && { nextPageToken }) }, opts.signal);
    }
    throw err;
  }
  // The budget ran out on empty pages. Without this, resuming would pay for them again.
  if (pager.nextPageToken && pager.nextPageToken !== resumeFrom) {
    yield { threads: [], nextPageToken: pager.nextPageToken };
  }
}

export async function getCommentReplies(
  http: HttpClient,
  parentId: string,
  options: CommentTextFormat | CommentReplyOptions = {}
): Promise<Comment[]> {
  const opts = typeof options === "string" ? { textFormat: options } : options;
  const textFormat = opts.textFormat ?? "plainText";
  const pager = replyPager(startCall(http, opts), parentId, textFormat);

  const comments: Comment[] = [];
  for await (const page of pager.pages()) {
    comments.push(...page.items.map((item) => mapComment(item, textFormat)));
  }
  return comments;
}

export async function getCommentsWithReplies(
  http: HttpClient,
  videoUrlOrId: string,
  opts: CommentOptions = {}
): Promise<CommentThread[]> {
  const target = { videoId: resolveVideoId(videoUrlOrId) };
  const { threads } = await listThreads(http, target, opts, true);
  return threads;
}

export async function getTopComments(
  http: HttpClient,
  videoUrlOrId: string,
  limit = DEFAULT_TOP_LIMIT,
  { signal, maxRequests }: TopCommentsOptions = {}
): Promise<CommentThread[]> {
  // Left as NaN, it would list every comment of the video.
  const count = Number.isNaN(limit) ? DEFAULT_TOP_LIMIT : limit;
  const threads = await getVideoComments(http, videoUrlOrId, {
    signal,
    maxRequests,
    order: "relevance",
    maxResults: Math.min(count, PAGE_SIZE),
  });

  return threads.slice(0, count);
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
  const { threads } = await listThreads(http, { allThreadsRelatedToChannelId: channelId }, opts);
  return threads;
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
