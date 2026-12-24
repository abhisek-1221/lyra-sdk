package lyra

import (
	"net/http"
	"time"
)

const (
	defaultBaseURL    = "https://www.googleapis.com/youtube/v3"
	defaultMaxRetries = 2
	// defaultMaxRetryAfter caps how long a server-requested Retry-After wait may be.
	defaultMaxRetryAfter = 30 * time.Second
	// defaultRequestTimeout bounds each attempt so a stalled connection cannot hang a call.
	defaultRequestTimeout = 10 * time.Second
)

type config struct {
	baseURL        string
	maxRetries     int
	maxRetryAfter  time.Duration
	requestTimeout time.Duration
	httpClient     *http.Client
}

// Option configures a Client.
type Option func(*config)

// WithBaseURL overrides the YouTube Data API origin. Use it with httptest.
func WithBaseURL(baseURL string) Option {
	return func(c *config) {
		c.baseURL = baseURL
	}
}

// WithMaxRetries sets how many extra attempts follow a 429, 5xx, timeout, or transport error.
// An exhausted daily quota is never retried.
func WithMaxRetries(n int) Option {
	return func(c *config) {
		if n < 0 {
			n = 0
		}
		c.maxRetries = n
	}
}

// WithRequestTimeout limits each attempt, including reading the response. The
// default is 10 seconds, and 0 or less disables it. A timed out attempt is retried
// like a transport error. Use the context to bound a whole call.
func WithRequestTimeout(d time.Duration) Option {
	return func(c *config) {
		c.requestTimeout = d
	}
}

// WithHTTPClient sets the HTTP client used for Data API calls.
func WithHTTPClient(client *http.Client) Option {
	return func(c *config) {
		c.httpClient = client
	}
}
