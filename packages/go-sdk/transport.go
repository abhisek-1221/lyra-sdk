package lyra

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	// maxSuccessBodyBytes caps a 2xx body; a body over the cap is an error,
	// never a silent truncation.
	maxSuccessBodyBytes = 8 << 20
	// maxErrorBodyBytes caps how much of a non-2xx body is read for classification.
	maxErrorBodyBytes = 64 << 10
)

const (
	// baseBackoff is the first retry's backoff ceiling; it doubles per attempt.
	baseBackoff = 300 * time.Millisecond
	// maxBackoff caps the exponential backoff ceiling.
	maxBackoff = 10 * time.Second
	// maxBackoffShift bounds the doubling so the shift can't overflow;
	// baseBackoff<<6 already exceeds maxBackoff.
	maxBackoffShift = 6
)

type transport struct {
	apiKey     string
	baseURL    string
	maxRetries int
	// maxRetryAfter caps how long a server-requested Retry-After wait may be.
	maxRetryAfter time.Duration
	// requestTimeout bounds one attempt, including reading its body. 0 disables it.
	requestTimeout time.Duration
	httpClient     *http.Client
}

func newTransport(apiKey string, cfg config) *transport {
	return &transport{
		apiKey:         apiKey,
		baseURL:        strings.TrimRight(cfg.baseURL, "/"),
		maxRetries:     cfg.maxRetries,
		maxRetryAfter:  cfg.maxRetryAfter,
		requestTimeout: cfg.requestTimeout,
		httpClient:     redirectSafeClient(cfg.httpClient),
	}
}

const apiKeyHeader = "X-Goog-Api-Key"

// redirectSafeClient returns a shallow copy of client whose redirect policy
// drops the API key header when a redirect leaves the original host. The
// caller's client is left untouched and its CheckRedirect still applies.
func redirectSafeClient(client *http.Client) *http.Client {
	safe := *client
	callerCheck := client.CheckRedirect
	safe.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) > 0 && req.URL.Host != via[0].URL.Host {
			req.Header.Del(apiKeyHeader)
		}
		if callerCheck != nil {
			return callerCheck(req, via)
		}
		if len(via) >= 10 {
			return errors.New("stopped after 10 redirects")
		}
		return nil
	}
	return &safe
}

func getJSON[T any](ctx context.Context, t *transport, path string, params map[string]string) (T, error) {
	var out T
	err := t.get(ctx, path, params, &out)
	return out, err
}

func (t *transport) get(ctx context.Context, path string, params map[string]string, dest any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, t.buildURL(path, params), nil)
	if err != nil {
		return err
	}
	req.Header.Set(apiKeyHeader, t.apiKey)

	var lastErr error
	for attempt := 0; attempt <= t.maxRetries; attempt++ {
		if err := ctx.Err(); err != nil {
			return err
		}

		resp, body, err := t.attempt(req, path)
		// Read Retry-After from the headers even when the body broke mid-read,
		// so the server's requested delay is still honoured.
		var delay time.Duration
		var hasRetryAfter bool
		if resp != nil {
			delay, hasRetryAfter = retryAfter(resp.Header.Get("Retry-After"), t.maxRetryAfter)
		}
		if err != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return ctxErr
			}
			lastErr = err
			if attempt == t.maxRetries {
				break
			}
			if !hasRetryAfter || !retryable(resp.StatusCode, nil) {
				delay = backoff(attempt)
			}
			if sleepErr := sleep(ctx, delay); sleepErr != nil {
				return sleepErr
			}
			continue
		}

		success, limit := bodyLimit(resp)
		if success {
			if int64(len(body)) > limit {
				return fmt.Errorf("lyra-sdk: %s response body exceeds %d bytes", path, limit)
			}
			return json.Unmarshal(body, dest)
		}

		if int64(len(body)) > limit {
			body = body[:limit]
		}
		apiErr, retry := statusError(resp.StatusCode, body, path, params)
		// Out of retries, the last real HTTP error is returned unchanged.
		if !retry || attempt == t.maxRetries {
			return apiErr
		}
		if !hasRetryAfter {
			delay = backoff(attempt)
		}
		if sleepErr := sleep(ctx, delay); sleepErr != nil {
			return sleepErr
		}
	}

	message := "Request failed after retries"
	if lastErr != nil {
		message = lastErr.Error()
	}
	return &Error{Kind: KindAPI, Message: message, cause: lastErr}
}

// attempt sends req and reads its body, up to one byte over bodyLimit,
// within the request timeout. resp is non-nil when only the body read failed.
func (t *transport) attempt(req *http.Request, path string) (*http.Response, []byte, error) {
	ctx := req.Context()
	attemptCtx := ctx
	if t.requestTimeout > 0 {
		var cancel context.CancelFunc
		attemptCtx, cancel = context.WithTimeout(ctx, t.requestTimeout)
		defer cancel()
	}
	// timedOut replaces an error caused by the request timeout, so that it never
	// matches context.DeadlineExceeded, which means the caller's own deadline.
	timedOut := func(err error) error {
		if attemptCtx.Err() != nil && ctx.Err() == nil {
			return fmt.Errorf("%s request timed out after %v", path, t.requestTimeout)
		}
		return err
	}

	resp, err := t.httpClient.Do(req.WithContext(attemptCtx))
	if err != nil {
		return nil, nil, timedOut(err)
	}
	defer resp.Body.Close()
	_, limit := bodyLimit(resp)
	body, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return resp, nil, timedOut(err)
	}
	return resp, body, nil
}

// bodyLimit reports whether resp is a 2xx and how many body bytes to accept.
func bodyLimit(resp *http.Response) (success bool, limit int64) {
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return true, maxSuccessBodyBytes
	}
	return false, maxErrorBodyBytes
}

func (t *transport) buildURL(path string, params map[string]string) string {
	query := url.Values{}
	for k, v := range params {
		query.Set(k, v)
	}
	return t.baseURL + "/" + path + "?" + query.Encode()
}

// backoff returns a "full jitter" delay: a random duration in [0, base), where
// base doubles from baseBackoff on each attempt and is capped at maxBackoff.
func backoff(attempt int) time.Duration {
	base := maxBackoff
	if attempt < maxBackoffShift {
		base = min(baseBackoff<<attempt, maxBackoff)
	}
	return rand.N(base)
}

// retryAfter parses a Retry-After header value (delta-seconds or an
// HTTP-date) into a delay no longer than limit.
func retryAfter(value string, limit time.Duration) (time.Duration, bool) {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0, false
	}
	if secs, err := strconv.ParseInt(value, 10, 64); err == nil || errors.Is(err, strconv.ErrRange) {
		if secs < 0 {
			return 0, false
		}
		// Compare before multiplying: a huge value would overflow
		// time.Duration and wrap negative.
		if secs > int64(limit/time.Second) {
			return limit, true
		}
		return time.Duration(secs) * time.Second, true
	}
	when, err := http.ParseTime(value)
	if err != nil {
		return 0, false
	}
	return min(max(time.Until(when), 0), limit), true
}

func sleep(ctx context.Context, delay time.Duration) error {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

func resourceForPath(path string) string {
	switch path {
	case "channels":
		return "Channel"
	case "videos":
		return "Video"
	case "search":
		return "SearchResult"
	case "playlistItems":
		return "PlaylistItem"
	case "playlists":
		return "Playlist"
	case "commentThreads":
		return "CommentThread"
	case "comments":
		return "Comment"
	default:
		return path
	}
}

func resourceID(params map[string]string, path string) string {
	for _, key := range []string{"id", "videoId", "playlistId", "channelId", "parentId", "allThreadsRelatedToChannelId"} {
		if params[key] != "" {
			return params[key]
		}
	}
	return path
}
