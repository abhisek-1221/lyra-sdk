// ---------------------------------------------------------------------------
// lyra-sdk — Custom error hierarchy
// ---------------------------------------------------------------------------

import type { PartialComments } from "./types.js";

/** What the YouTube API reported about a failed request. */
export interface ErrorDetails {
  message?: string | undefined;
  /** HTTP status of the response. */
  statusCode?: number | undefined;
  /** YouTube's machine-readable reason, e.g. `"commentsDisabled"`. */
  reason?: string | undefined;
}

/**
 * Base error for every lyra-sdk failure.
 * All specific errors extend this so consumers can catch broadly or narrowly.
 */
export class YTError extends Error {
  /** Set when a comment call failed partway: what it had fetched, and where to resume. */
  declare partial?: PartialComments;

  constructor(
    message: string,
    /** HTTP status of the response, when there was one. */
    public readonly statusCode?: number,
    /** YouTube's machine-readable reason, e.g. `"commentsDisabled"`, when it gave one. */
    public readonly reason?: string
  ) {
    super(message);
    this.name = "YTError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** The requested resource (video / channel / playlist) does not exist. */
export class NotFoundError extends YTError {
  constructor(resource: string, id: string, details: ErrorDetails = {}) {
    super(
      details.message ?? `${resource} not found: ${id}`,
      details.statusCode ?? 404,
      details.reason
    );
    this.name = "NotFoundError";
  }
}

/** The daily quota is exhausted, or a rate limit still applied after every retry. */
export class QuotaError extends YTError {
  constructor(
    /** The response's `Retry-After` header, verbatim. */
    public readonly retryAfter?: string,
    details: ErrorDetails = {}
  ) {
    super(
      details.message ?? "YouTube API quota exceeded. Try again later.",
      details.statusCode ?? 403,
      details.reason
    );
    this.name = "QuotaError";
  }
}

/**
 * YouTube refused access to the resource: comments are disabled, it is private,
 * and so on. `reason` says which.
 */
export class ForbiddenError extends YTError {
  constructor(details: ErrorDetails = {}) {
    super(
      details.message ?? "YouTube refused access to this resource.",
      details.statusCode ?? 403,
      details.reason
    );
    this.name = "ForbiddenError";
  }
}

/** The provided URL could not be parsed as a valid YouTube URL. */
export class InvalidURLError extends YTError {
  constructor(url: string, reason?: string) {
    super(reason ?? `Invalid YouTube URL: ${url}`);
    this.name = "InvalidURLError";
  }
}

/** The API key is missing or was rejected by YouTube. */
export class AuthError extends YTError {
  constructor(details: ErrorDetails = {}) {
    super(
      details.message ?? "Invalid or missing YouTube API key.",
      details.statusCode ?? 401,
      details.reason
    );
    this.name = "AuthError";
  }
}
