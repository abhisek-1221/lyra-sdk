import type { HttpClient } from "../http.js";
import type {
  CommentOptions,
  CommentOrder,
  CommentQueryResult,
  CommentTextFormat,
} from "../types.js";
import { extractVideoId } from "../utils/index.js";
import { getCommentStats, listThreads } from "./comment.js";

export class CommentQueryBuilder {
  private readonly http: HttpClient;
  private readonly videoId: string;
  private orderValue?: CommentOrder;
  private searchValue?: string;
  private limitValue?: number;
  private fetchAllReplies = false;
  private textFormatValue?: CommentTextFormat;
  private signalValue?: AbortSignal;
  private pageTokenValue?: string;
  private maxRequestsValue?: number;

  constructor(http: HttpClient, videoUrlOrId: string) {
    this.http = http;
    this.videoId = extractVideoId(videoUrlOrId) ?? videoUrlOrId;
  }

  order(order: CommentOrder): this {
    this.orderValue = order;
    return this;
  }

  search(query: string): this {
    this.searchValue = query;
    return this;
  }

  limit(n: number): this {
    this.limitValue = n;
    return this;
  }

  withAllReplies(): this {
    this.fetchAllReplies = true;
    return this;
  }

  textFormat(format: CommentTextFormat): this {
    this.textFormatValue = format;
    return this;
  }

  /** Cancel the query through this signal. `execute()` then rejects with its reason. */
  signal(signal: AbortSignal): this {
    this.signalValue = signal;
    return this;
  }

  /** Resume from the `nextPageToken` of an earlier result of the same query. */
  pageToken(token: string): this {
    this.pageTokenValue = token;
    return this;
  }

  /** Spend at most `n` requests, thread pages and reply pages together (retries not counted). */
  maxRequests(n: number): this {
    this.maxRequestsValue = n;
    return this;
  }

  async execute(): Promise<CommentQueryResult> {
    const opts: CommentOptions = {};
    if (this.orderValue !== undefined) opts.order = this.orderValue;
    if (this.limitValue !== undefined) opts.maxResults = this.limitValue;
    if (this.searchValue !== undefined) opts.searchTerms = this.searchValue;
    if (this.textFormatValue !== undefined) opts.textFormat = this.textFormatValue;
    if (this.signalValue !== undefined) opts.signal = this.signalValue;
    if (this.pageTokenValue !== undefined) opts.pageToken = this.pageTokenValue;
    if (this.maxRequestsValue !== undefined) opts.maxRequests = this.maxRequestsValue;

    const { threads, ...progress } = await listThreads(
      this.http,
      { videoId: this.videoId },
      opts,
      this.fetchAllReplies
    );

    const stats = getCommentStats(this.videoId, threads);

    return {
      videoId: this.videoId,
      threads,
      totalResults: threads.length,
      stats,
      ...progress,
    };
  }
}
