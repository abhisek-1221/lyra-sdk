// ---------------------------------------------------------------------------
// lyra-sdk — Turning a failed YouTube API response into an error
// ---------------------------------------------------------------------------

import {
  AuthError,
  type ErrorDetails,
  ForbiddenError,
  NotFoundError,
  QuotaError,
  YTError,
} from "../errors.js";

const AUTH_REASONS = ["keyInvalid", "keyExpired", "API_KEY_INVALID", "API_KEY_EXPIRED"];
const QUOTA_REASONS = ["quotaExceeded", "dailyLimitExceeded"];
const RATE_LIMIT_REASONS = ["rateLimitExceeded", "userRateLimitExceeded"];

/** Longest excerpt of a body that isn't a Google error envelope. */
const MAX_SNIPPET_LENGTH = 200;

type Kind = "auth" | "quota" | "rateLimit" | "notFound" | "forbidden" | "server" | "other";

interface GoogleError {
  message: string;
  /** Every reason given, most specific first. */
  reasons: string[];
}

export interface ResponseError {
  error: YTError;
  retryable: boolean;
}

/** Build the error for a non-2xx response and say whether the request is worth retrying. */
export function responseError(
  res: Response,
  body: string,
  path: string,
  params: Record<string, string>
): ResponseError {
  const envelope = parseGoogleError(body);
  const kind = envelope
    ? kindFromReasons(res.status, envelope.reasons)
    : kindFromText(res.status, body);
  const details = {
    statusCode: res.status,
    reason: envelope?.reasons[0],
  };
  const text = envelope ? plainText(envelope.message) : snippet(body);

  return {
    error: buildError(kind, details, text, res.headers.get("retry-after"), path, params),
    retryable: kind === "rateLimit" || kind === "server",
  };
}

function buildError(
  kind: Kind,
  details: ErrorDetails,
  text: string,
  retryAfter: string | null,
  path: string,
  params: Record<string, string>
): YTError {
  const { statusCode, reason } = details;
  switch (kind) {
    case "auth":
      return new AuthError(details);
    case "quota":
      return new QuotaError(retryAfter ?? undefined, details);
    case "rateLimit":
      return new QuotaError(retryAfter ?? undefined, {
        ...details,
        message: "YouTube API rate limit exceeded. Try again later.",
      });
    case "notFound":
      return new NotFoundError(resourceForPath(path), resourceId(params) ?? path, details);
    case "forbidden":
      return new ForbiddenError({ ...details, message: text || undefined });
    default:
      return new YTError(
        text ? `YouTube API error (${statusCode}): ${text}` : `YouTube API error (${statusCode})`,
        statusCode,
        reason
      );
  }
}

/** Specific reasons win over the status. Same precedence as the Go SDK's `classify`. */
function kindFromReasons(status: number, reasons: string[]): Kind {
  const has = (known: string[]) => reasons.some((reason) => known.includes(reason));

  if (status === 401 || has(AUTH_REASONS)) return "auth";
  if (has(QUOTA_REASONS)) return "quota";
  if (status === 429 || has(RATE_LIMIT_REASONS)) return "rateLimit";
  if (status === 404 || reasons.some((reason) => reason.endsWith("NotFound"))) return "notFound";
  if (status === 403) return "forbidden";
  if (status >= 500 && status <= 599) return "server";
  return "other";
}

/** A 403 without an envelope names no reason: assume quota unless it mentions the key. */
function kindFromText(status: number, body: string): Kind {
  if (status === 403) return body.includes("API key") ? "auth" : "quota";
  return kindFromReasons(status, []);
}

/** Read a Google API error envelope. Returns `undefined` when the body isn't one. */
function parseGoogleError(body: string): GoogleError | undefined {
  let error: unknown;
  try {
    error = JSON.parse(body)?.error;
  } catch {
    return undefined;
  }
  if (typeof error !== "object" || error === null) return undefined;

  const { code, message, status, errors, details } = error as Record<string, unknown>;
  if (!code && !message && !status && !errors && !details) return undefined;

  return {
    message: typeof message === "string" ? message : "",
    reasons: [...reasonsIn(details), ...reasonsIn(errors)],
  };
}

function reasonsIn(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  return items
    .map((item) => item?.reason)
    .filter((reason): reason is string => typeof reason === "string" && reason !== "");
}

function plainText(html: string): string {
  return html
    .replace(/<(style|script)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<!--[\s\S]*?-->|<[/!?]?[a-z][^>]*>/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** A short excerpt of an unrecognised body, or nothing when it looks like JSON. */
function snippet(body: string): string {
  const text = plainText(body);
  if (/^[{[]/.test(text)) return "";
  return text.length > MAX_SNIPPET_LENGTH ? `${text.slice(0, MAX_SNIPPET_LENGTH)}…` : text;
}

function resourceForPath(path: string): string {
  const resources: Record<string, string> = {
    channels: "Channel",
    commentThreads: "CommentThread",
    comments: "Comment",
    i18nLanguages: "I18nLanguage",
    i18nRegions: "I18nRegion",
    playlistItems: "PlaylistItem",
    playlists: "Playlist",
    search: "SearchResult",
    videoCategories: "VideoCategory",
    videos: "Video",
  };
  return resources[path] ?? path;
}

function resourceId(params: Record<string, string>): string | undefined {
  return (
    params.id ??
    params.videoId ??
    params.playlistId ??
    params.allThreadsRelatedToChannelId ??
    params.parentId ??
    params.channelId
  );
}
