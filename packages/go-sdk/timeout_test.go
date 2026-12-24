package lyra

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// stallServer stalls the first stalls requests until the client gives up,
// after sending part of a body when partial is set, then serves a video.
func stallServer(t *testing.T, stalls int32, partial bool, calls *atomic.Int32) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) <= stalls {
			if partial {
				_, _ = w.Write([]byte(`{"items":[`))
				w.(http.Flusher).Flush()
			}
			<-r.Context().Done()
			return
		}
		writeJSON(t, w, videoList("dQw4w9WgXcQ", "Channel"))
	}))
	t.Cleanup(server.Close)
	return server
}

func TestStalledAttemptTimesOutAndIsRetried(t *testing.T) {
	for name, partial := range map[string]bool{"before headers": false, "while reading the body": true} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			var calls atomic.Int32
			server := stallServer(t, 1, partial, &calls)
			client := testClient(t, server.URL, WithMaxRetries(1), WithRequestTimeout(100*time.Millisecond))
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if _, err := client.Video(ctx, "dQw4w9WgXcQ"); err != nil {
				t.Fatal(err)
			}
			if calls.Load() != 2 {
				t.Errorf("calls = %d, want 2", calls.Load())
			}
		})
	}
}

func TestRequestTimeoutIsNotTheCallersDeadline(t *testing.T) {
	t.Parallel()
	var calls atomic.Int32
	server := stallServer(t, 10, false, &calls)
	client := testClient(t, server.URL, WithRequestTimeout(50*time.Millisecond))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := client.Video(ctx, "dQw4w9WgXcQ")
	var apiErr *Error
	if !errors.As(err, &apiErr) || apiErr.Kind != KindAPI || apiErr.Status != 0 {
		t.Fatalf("err = %#v, want a KindAPI *Error without a status", err)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("err = %v, must not look like the caller's deadline", err)
	}
	if got, want := err.Error(), "videos request timed out after 50ms"; got != want {
		t.Errorf("Error() = %q, want %q", got, want)
	}
}

func TestCallerDeadlineAndCancelReturnAtOnce(t *testing.T) {
	deadline := func() (context.Context, context.CancelFunc) {
		return context.WithTimeout(context.Background(), 50*time.Millisecond)
	}
	cancelled := func() (context.Context, context.CancelFunc) {
		ctx, cancel := context.WithCancel(context.Background())
		time.AfterFunc(50*time.Millisecond, cancel)
		return ctx, cancel
	}
	for _, tt := range []struct {
		name string
		ctx  func() (context.Context, context.CancelFunc)
		want error
	}{
		{"deadline", deadline, context.DeadlineExceeded},
		{"cancel", cancelled, context.Canceled},
	} {
		t.Run(tt.name, func(t *testing.T) {
			t.Parallel()
			var calls atomic.Int32
			server := stallServer(t, 10, false, &calls)
			client := testClient(t, server.URL, WithMaxRetries(2), WithRequestTimeout(3*time.Second))
			ctx, cancel := tt.ctx()
			defer cancel()
			start := time.Now()
			_, err := client.Video(ctx, "dQw4w9WgXcQ")
			if err != tt.want {
				t.Errorf("err = %v, want %v itself", err, tt.want)
			}
			if elapsed := time.Since(start); elapsed > 2*time.Second || calls.Load() != 1 {
				t.Errorf("returned after %v and %d calls, want at once after 1", elapsed, calls.Load())
			}
		})
	}
}

// TestRequestTimeoutSetting reads the deadline each attempt carries, so the
// 10 second default is checked without waiting for it.
func TestRequestTimeoutSetting(t *testing.T) {
	for _, tt := range []struct {
		name string
		opts []Option
		want time.Duration
	}{
		{"default", nil, 10 * time.Second},
		{"custom", []Option{WithRequestTimeout(time.Minute)}, time.Minute},
		{"disabled", []Option{WithRequestTimeout(0)}, 0},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var left time.Duration
			opts := append([]Option{WithHTTPClient(&http.Client{
				Transport: roundTripperFunc(func(r *http.Request) (*http.Response, error) {
					if deadline, ok := r.Context().Deadline(); ok {
						left = time.Until(deadline)
					}
					return nil, errors.New("offline")
				}),
			})}, tt.opts...)
			_, _ = testClient(t, "https://example.invalid", opts...).Video(context.Background(), "dQw4w9WgXcQ")
			if left > tt.want || left < tt.want-5*time.Second {
				t.Errorf("attempt deadline in %v, want about %v", left, tt.want)
			}
		})
	}
}
