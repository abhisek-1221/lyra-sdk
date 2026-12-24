// ---------------------------------------------------------------------------
// lyra-sdk — Public type definitions
// ---------------------------------------------------------------------------

/** Thumbnail map returned by YouTube API. */
export interface Thumbnails {
  default: Thumbnail;
  medium: Thumbnail;
  high: Thumbnail;
  standard?: Thumbnail;
  maxres?: Thumbnail;
}

export interface Thumbnail {
  url: string;
  width: number;
  height: number;
}

// ---------------------------------------------------------------------------
// Video
// ---------------------------------------------------------------------------

export interface Video {
  id: string;
  title: string;
  description: string;
  channel: string;
  channelId: string;
  views: number;
  viewsFmt: string;
  likes: number;
  likesFmt: string;
  comments: number;
  commentsFmt: string;
  duration: number;
  durationFmt: string;
  published: string;
  publishedAt: Date;
  thumbnails: Thumbnails;
}

/** Lightweight video — only the title. Costs 1 quota unit. */
export interface VideoTitle {
  id: string;
  title: string;
}

// ---------------------------------------------------------------------------
// Channel
// ---------------------------------------------------------------------------

export interface Channel {
  id: string;
  name: string;
  username: string;
  subscribers: number;
  subscribersFmt: string;
  totalViews: number;
  totalViewsFmt: string;
  videoCount: number;
  country?: string;
  thumbnails: Thumbnails;
  uploadsPlaylistId: string;
}

export interface RecentVideo {
  id: string;
  title: string;
  views: number;
  viewsFmt: string;
  likes: number;
  likesFmt: string;
  duration: number;
  durationFmt: string;
  thumbnail: string;
  uploadAge: string;
  publishedAt: Date;
}

// ---------------------------------------------------------------------------
// Playlist
// ---------------------------------------------------------------------------

export interface PlaylistInfo {
  id: string;
  title: string;
  description: string;
  thumbnails: Thumbnails;
}

export interface PlaylistVideo {
  id: string;
  title: string;
  description: string;
  channelTitle: string;
  publishedAt: Date;
  duration: number;
  durationFmt: string;
  views: number;
  viewsFmt: string;
  likes: number;
  likesFmt: string;
  thumbnails: Thumbnails;
}

export interface Playlist {
  id: string;
  title: string;
  description: string;
  thumbnails: Thumbnails;
  videoCount: number;
  totalDuration: number;
  totalDurationFmt: string;
  videos: PlaylistVideo[];
}

// ---------------------------------------------------------------------------
// Playlist Query
// ---------------------------------------------------------------------------

export type SortField = "duration" | "views" | "likes";
export type SortOrder = "asc" | "desc";

export interface PlaylistSortOptions {
  field: SortField;
  order: SortOrder;
}

export interface PlaylistVideoFilters {
  duration?: { min?: number; max?: number };
  views?: { min?: number; max?: number };
  likes?: { min?: number; max?: number };
}

export interface PlaylistQueryResult {
  id: string;
  title: string;
  description: string;
  thumbnails: Thumbnails;
  videos: PlaylistVideo[];
  videoCount: number;
  originalCount: number;
  totalDuration: number;
  totalDurationFmt: string;
}

// ---------------------------------------------------------------------------
// Video Category
// ---------------------------------------------------------------------------

export interface VideoCategory {
  id: string;
  title: string;
  assignable: boolean;
  channelId: string;
}

// ---------------------------------------------------------------------------
// I18n
// ---------------------------------------------------------------------------

export interface I18nRegion {
  id: string;
  gl: string;
  name: string;
}

export interface I18nLanguage {
  id: string;
  hl: string;
  name: string;
}

// ---------------------------------------------------------------------------
// Comment
// ---------------------------------------------------------------------------

export interface Comment {
  id: string;
  authorName: string;
  authorProfileImage: string;
  authorChannelUrl: string;
  authorChannelId: string;
  text: string;
  likeCount: number;
  publishedAt: Date;
  updatedAt: Date;
  parentId?: string;
}

export interface CommentThread {
  id: string;
  videoId: string;
  channelId: string;
  topLevelComment: Comment;
  totalReplyCount: number;
  canReply: boolean;
  isPublic: boolean;
  replies?: Comment[];
}

export interface CommentStats {
  videoId: string;
  totalComments: number;
  totalReplies: number;
  uniqueAuthors: number;
  mostLikedComment: Comment | null;
  avgLikes: number;
  replyRatio: number;
}

export interface CommentQueryResult {
  videoId: string;
  threads: CommentThread[];
  totalResults: number;
  stats: CommentStats;
  /**
   * Whether everything the query asked for was returned. False when `limit` or
   * `maxRequests` ended it early, be it while listing threads or loading replies, or
   * when YouTube repeated a page token, so that the real end was never reached.
   */
  complete: boolean;
  /**
   * Pass it to `pageToken()` to load more. Missing when the listing reached its end,
   * and when resuming would skip something: threads cut off by the limit (as in a
   * search ranked by relevance) or replies the budget didn't cover.
   */
  nextPageToken?: string;
}

/** One page of a comment listing, as `commentPages` yields it. */
export interface CommentPage {
  /** Only empty when `maxRequests` ran out on empty pages, to pass on where to resume. */
  threads: CommentThread[];
  /**
   * Pass it as `pageToken` to carry on after this page. Missing on the last page, and
   * when a page was cut to `maxResults`, since resuming would skip the threads cut off.
   */
  nextPageToken?: string;
}

/** What a comment call had fetched when it failed. Found on the error as `partial`. */
export interface PartialComments {
  /** Empty for `commentPages`, which already handed over every thread. */
  threads: CommentThread[];
  /**
   * Pass it as `pageToken` to carry on. Missing when there is no next page, and when
   * resuming would skip something, such as replies that were still to be loaded.
   */
  nextPageToken?: string;
}

export type CommentOrder = "time" | "relevance";
export type CommentTextFormat = "html" | "plainText";

export interface CommentOptions {
  /**
   * YouTube can't combine `searchTerms` with `"relevance"`. Such a search fetches
   * matches in time order and sorts them by likes, as an approximation.
   */
  order?: CommentOrder | undefined;
  /**
   * Maximum number of threads to return. Defaults to 100 with `searchTerms` and to
   * no limit without. Pass `Infinity` to fetch every match of a search.
   */
  maxResults?: number | undefined;
  searchTerms?: string | undefined;
  textFormat?: CommentTextFormat;
  /** Start from this page: the `nextPageToken` of an earlier call with the same options. */
  pageToken?: string | undefined;
  /** Cancels the call at once, waits between retries included. It rejects with the signal's reason. */
  signal?: AbortSignal | undefined;
  /**
   * Most requests to spend, at 1 quota unit each. Counts thread pages and reply pages,
   * but not retries. Reaching it ends the call normally with what was fetched.
   */
  maxRequests?: number | undefined;
}

/** Options for loading the replies to one comment. */
export type CommentReplyOptions = Pick<CommentOptions, "textFormat" | "signal" | "maxRequests">;

/** Options for listing the top comments of a video. */
export type TopCommentsOptions = Pick<CommentOptions, "signal" | "maxRequests">;

// ---------------------------------------------------------------------------
// URL parsing
// ---------------------------------------------------------------------------

export interface ParsedURL {
  isValid: boolean;
  type: "video" | "playlist" | "channel" | "invalid";
  videoId?: string;
  playlistId?: string;
  channelId?: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// Client options
// ---------------------------------------------------------------------------

export interface YTOptions {
  /** Base URL override — useful for testing with a mock server. */
  baseUrl?: string | undefined;
  /** Max retries on timeouts, network failures, rate limits and 5xx errors. Default: 2. */
  maxRetries?: number | undefined;
  /**
   * Time limit in milliseconds for each attempt, including reading the body.
   * Timed-out attempts are retried. Default: 10 000. Pass 0 to disable.
   */
  timeoutMs?: number | undefined;
}
