package lyra

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// fakeComments is a YouTube comment server that answers each request with
// handle and records the queries it received per path.
type fakeComments struct {
	*httptest.Server
	mu      sync.Mutex
	threads []url.Values
	replies []url.Values
}

func newFakeComments(t *testing.T, handle func(w http.ResponseWriter, path string, q url.Values)) *fakeComments {
	t.Helper()
	fake := &fakeComments{}
	fake.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		fake.mu.Lock()
		switch r.URL.Path {
		case "/commentThreads":
			fake.threads = append(fake.threads, q)
		case "/comments":
			fake.replies = append(fake.replies, q)
		}
		fake.mu.Unlock()
		handle(w, r.URL.Path, q)
	}))
	t.Cleanup(fake.Close)
	return fake
}

func (f *fakeComments) threadRequests() []url.Values {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]url.Values(nil), f.threads...)
}

func (f *fakeComments) replyRequests() []url.Values {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]url.Values(nil), f.replies...)
}

// page is one scripted commentThreads response.
type page struct {
	next string
	ids  []string
}

// servePages answers thread requests from pages, keyed by page token.
func servePages(t *testing.T, pages map[string]page) *fakeComments {
	t.Helper()
	return newFakeComments(t, func(w http.ResponseWriter, _ string, q url.Values) {
		p, ok := pages[q.Get("pageToken")]
		if !ok {
			t.Errorf("unexpected pageToken %q", q.Get("pageToken"))
		}
		writeThreadPage(t, w, p)
	})
}

func writeThreadPage(t *testing.T, w http.ResponseWriter, p page) {
	t.Helper()
	items := []any{}
	for _, id := range p.ids {
		items = append(items, commentThread(id, "c-"+id, 0, nil))
	}
	writeJSON(t, w, map[string]any{"nextPageToken": p.next, "items": items})
}

func writeAPIError(t *testing.T, w http.ResponseWriter, status int, reason string) {
	t.Helper()
	w.WriteHeader(status)
	writeJSON(t, w, googleError(status, "", reason, reason))
}

func likedThread(id string, likes int) map[string]any {
	thread := commentThread(id, "c-"+id, 0, nil)
	comment := thread["snippet"].(map[string]any)["topLevelComment"].(map[string]any)
	comment["snippet"].(map[string]any)["likeCount"] = likes
	return thread
}

// threadIDs joins thread ids so a listing compares against one literal.
func threadIDs(threads []CommentThread) string {
	ids := make([]string, len(threads))
	for i, thread := range threads {
		ids[i] = thread.ID
	}
	return strings.Join(ids, " ")
}

// rankedServer rejects searchTerms with relevance order, as YouTube does, and
// serves two pages of matches.
func rankedServer(t *testing.T) *fakeComments {
	return newFakeComments(t, func(w http.ResponseWriter, _ string, q url.Values) {
		if q.Get("searchTerms") != "" && q.Get("order") == "relevance" {
			writeAPIError(t, w, http.StatusBadRequest, "processingFailure")
			return
		}
		if q.Get("pageToken") == "" {
			writeJSON(t, w, map[string]any{"nextPageToken": "p2", "items": []any{
				likedThread("a", 1), likedThread("b", 5),
			}})
			return
		}
		writeJSON(t, w, map[string]any{"items": []any{
			likedThread("c", 9), likedThread("d", 5),
		}})
	})
}

func TestSearchByRelevanceRanksTimeOrderedMatchesByLikes(t *testing.T) {
	ctx := context.Background()
	tests := []struct {
		name string
		max  int
		want string
	}{
		{"one page is enough", 1, "b"},
		{"cut after ranking", 3, "c b d"},
		{"no cap", 0, "c b d a"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			server := rankedServer(t)
			client := testClient(t, server.URL)
			threads, err := client.SearchComments(ctx, "vid", "love", CommentOptions{
				Order: OrderRelevance, MaxResults: tt.max,
			})
			if err != nil {
				t.Fatal(err)
			}
			if got := threadIDs(threads); got != tt.want {
				t.Errorf("threads = %q, want %q", got, tt.want)
			}
			for _, q := range server.threadRequests() {
				if q.Get("order") != "time" || q.Get("maxResults") != "100" || q.Get("searchTerms") != "love" {
					t.Errorf("request = %v, want a full time-ordered search page", q)
				}
			}
		})
	}
}

func TestQueryAndChannelSearchByRelevance(t *testing.T) {
	server := rankedServer(t)
	client := testClient(t, server.URL)
	result, err := client.CommentQuery("vid").Search("love").Order(OrderRelevance).Limit(3).Execute(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if got := threadIDs(result.Threads); got != "c b d" {
		t.Errorf("query threads = %q, want %q", got, "c b d")
	}
	threads, err := client.ChannelComments(context.Background(), "UC1", CommentOptions{
		SearchTerms: "love", Order: OrderRelevance, MaxResults: 3,
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := threadIDs(threads); got != "c b d" {
		t.Errorf("channel threads = %q, want %q", got, "c b d")
	}
}

func TestListingSurvivesEmptyRepeatedAndOverlappingPages(t *testing.T) {
	tests := []struct {
		name         string
		pages        map[string]page
		want         string
		wantRequests int
	}{
		{"empty page with a token is skipped", map[string]page{
			"":   {next: "p2"},
			"p2": {next: "p3", ids: []string{"a"}},
			"p3": {next: "p4"},
			"p4": {ids: []string{"b"}},
		}, "a b", 4},
		{"repeated token ends the listing", map[string]page{
			"":   {next: "p2", ids: []string{"a"}},
			"p2": {next: "p3", ids: []string{"b"}},
			"p3": {next: "p2", ids: []string{"c"}},
		}, "a b c", 3},
		{"thread on two pages is returned once", map[string]page{
			"":   {next: "p2", ids: []string{"a", "b"}},
			"p2": {next: "p3", ids: []string{"b"}},
			"p3": {ids: []string{"b", "c"}},
		}, "a b c", 3},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			server := servePages(t, tt.pages)
			threads, err := testClient(t, server.URL).Comments(ctx, "vid", CommentOptions{})
			if err != nil {
				t.Fatal(err)
			}
			if got := threadIDs(threads); got != tt.want {
				t.Errorf("threads = %q, want %q", got, tt.want)
			}
			if got := len(server.threadRequests()); got != tt.wantRequests {
				t.Errorf("requests = %d, want %d", got, tt.wantRequests)
			}
		})
	}
}

func TestCommentRepliesSurvivesEmptyRepeatedAndOverlappingPages(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	server := newFakeComments(t, func(w http.ResponseWriter, _ string, q url.Values) {
		body := map[string]any{
			"":   map[string]any{"nextPageToken": "p2", "items": []any{}},
			"p2": map[string]any{"nextPageToken": "p3", "items": []any{commentResource("r1", "c")}},
			"p3": map[string]any{"nextPageToken": "p2", "items": []any{commentResource("r1", "c"), commentResource("r2", "c")}},
		}[q.Get("pageToken")]
		writeJSON(t, w, body)
	})
	replies, err := testClient(t, server.URL).CommentReplies(ctx, "c", TextPlain)
	if err != nil {
		t.Fatal(err)
	}
	if len(replies) != 2 || replies[0].ID != "r1" || replies[1].ID != "r2" {
		t.Errorf("replies = %+v, want r1 r2", replies)
	}
	if got := len(server.replyRequests()); got != 3 {
		t.Errorf("requests = %d, want 3", got)
	}
}

func threePages() map[string]page {
	return map[string]page{
		"":   {next: "p2", ids: []string{"a", "b"}},
		"p2": {next: "p3", ids: []string{"c", "d"}},
		"p3": {ids: []string{"e", "f"}},
	}
}

func TestCommentPagesStreamsAndStopsWhenBroken(t *testing.T) {
	server := servePages(t, threePages())
	client := testClient(t, server.URL)
	pages := client.CommentPages(context.Background(), "https://youtu.be/vid", CommentOptions{})
	if got := len(server.threadRequests()); got != 0 {
		t.Fatalf("requests before ranging = %d, want 0", got)
	}

	for page, err := range pages {
		if err != nil {
			t.Fatal(err)
		}
		if got := threadIDs(page.Threads); got != "a b" || page.NextPageToken != "p2" {
			t.Errorf("first page = %q token %q, want %q token p2", got, page.NextPageToken, "a b")
		}
		break
	}
	if got := server.threadRequests(); len(got) != 1 || got[0].Get("videoId") != "vid" {
		t.Fatalf("requests after break = %v, want one for vid", got)
	}

	// Ranging again starts over and runs to the end.
	var seen []string
	for page, err := range pages {
		if err != nil {
			t.Fatal(err)
		}
		seen = append(seen, threadIDs(page.Threads)+"|"+page.NextPageToken)
	}
	if got := strings.Join(seen, ", "); got != "a b|p2, c d|p3, e f|" {
		t.Errorf("pages = %q", got)
	}
}

func TestCommentPagesYieldsAFailureOnce(t *testing.T) {
	server := newFakeComments(t, func(w http.ResponseWriter, _ string, q url.Values) {
		if q.Get("pageToken") == "" {
			writeThreadPage(t, w, page{next: "p2", ids: []string{"a"}})
			return
		}
		writeAPIError(t, w, http.StatusForbidden, "quotaExceeded")
	})
	var got []string
	for page, err := range testClient(t, server.URL).CommentPages(context.Background(), "vid", CommentOptions{}) {
		if err != nil {
			if !errors.Is(err, ErrQuota) {
				t.Errorf("err = %v, want ErrQuota", err)
			}
			got = append(got, "error at "+page.NextPageToken)
			continue
		}
		got = append(got, threadIDs(page.Threads))
	}
	if joined := strings.Join(got, ", "); joined != "a, error at p2" {
		t.Errorf("sequence = %q, want %q", joined, "a, error at p2")
	}
}

func TestCommentPagesSearchByRelevanceArrivesInTimeOrder(t *testing.T) {
	server := rankedServer(t)
	var got []string
	for page, err := range testClient(t, server.URL).CommentPages(context.Background(), "vid", CommentOptions{
		SearchTerms: "love", Order: OrderRelevance, MaxResults: 3,
	}) {
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, threadIDs(page.Threads)+"|"+page.NextPageToken)
	}
	// The second page is cut to the limit, so resuming after it would skip d.
	if joined := strings.Join(got, ", "); joined != "a b|p2, c|" {
		t.Errorf("pages = %q, want %q", joined, "a b|p2, c|")
	}
}

func TestCommentPagesHandsOverTheTokenWhenTheBudgetEndsOnEmptyPages(t *testing.T) {
	pages := map[string]page{
		"":   {next: "p2", ids: []string{"a"}},
		"p2": {next: "p3"},
		"p3": {next: "p4"},
		"p4": {ids: []string{"b"}},
	}
	for _, tt := range []struct {
		name string
		opts CommentOptions
		want string
	}{
		{"after a page", CommentOptions{MaxRequests: 3}, "a|p2, |p4"},
		{"from the start", CommentOptions{PageToken: "p2", MaxRequests: 1}, "|p3"},
		{"not after a page with threads", CommentOptions{MaxRequests: 1}, "a|p2"},
		{"not without a request", CommentOptions{PageToken: "p2", MaxRequests: -1}, ""},
		{"not at the limit", CommentOptions{MaxResults: 1, MaxRequests: 3}, "a|p2"},
		{"not at the end", CommentOptions{MaxRequests: 5}, "a|p2, b|"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var got []string
			for page, err := range testClient(t, servePages(t, pages).URL).CommentPages(context.Background(), "vid", tt.opts) {
				if err != nil {
					t.Fatal(err)
				}
				got = append(got, threadIDs(page.Threads)+"|"+page.NextPageToken)
			}
			if joined := strings.Join(got, ", "); joined != tt.want {
				t.Errorf("pages = %q, want %q", joined, tt.want)
			}
		})
	}
}

func TestPageTokenResumesAListing(t *testing.T) {
	server := servePages(t, threePages())
	threads, err := testClient(t, server.URL).Comments(context.Background(), "vid", CommentOptions{PageToken: "p2"})
	if err != nil {
		t.Fatal(err)
	}
	if got := threadIDs(threads); got != "c d e f" {
		t.Errorf("threads = %q, want %q", got, "c d e f")
	}
}

func TestMaxRequestsEndsAListingNormally(t *testing.T) {
	for _, tt := range []struct {
		budget, wantRequests int
		want                 string
	}{
		{2, 2, "a b c d"},
		{0, 3, "a b c d e f"},
		{-1, 0, ""},
	} {
		server := servePages(t, threePages())
		threads, err := testClient(t, server.URL).Comments(context.Background(), "vid", CommentOptions{MaxRequests: tt.budget})
		if err != nil {
			t.Fatal(err)
		}
		if got := threadIDs(threads); got != tt.want {
			t.Errorf("MaxRequests %d: threads = %q, want %q", tt.budget, got, tt.want)
		}
		if got := len(server.threadRequests()); got != tt.wantRequests {
			t.Errorf("MaxRequests %d: requests = %d, want %d", tt.budget, got, tt.wantRequests)
		}
	}
}

func TestListingMethodsKeepThreadsFetchedBeforeAFailure(t *testing.T) {
	server := newFakeComments(t, func(w http.ResponseWriter, path string, q url.Values) {
		if q.Get("pageToken") == "p2" {
			writeAPIError(t, w, http.StatusForbidden, "quotaExceeded")
			return
		}
		if path == "/comments" {
			writeJSON(t, w, map[string]any{"nextPageToken": "p2", "items": []any{commentResource("r1", "c")}})
			return
		}
		writeJSON(t, w, map[string]any{"nextPageToken": "p2", "items": []any{likedThread("a", 1), likedThread("b", 5)}})
	})
	client := testClient(t, server.URL)
	ctx := context.Background()
	tests := []struct {
		name string
		call func() ([]CommentThread, error)
		want string
	}{
		{"Comments", func() ([]CommentThread, error) { return client.Comments(ctx, "vid", CommentOptions{}) }, "a b"},
		{"ChannelComments", func() ([]CommentThread, error) { return client.ChannelComments(ctx, "UC1", CommentOptions{}) }, "a b"},
		{"TopComments", func() ([]CommentThread, error) { return client.TopComments(ctx, "vid", 5) }, "a b"},
		{"CommentsWithReplies", func() ([]CommentThread, error) { return client.CommentsWithReplies(ctx, "vid", CommentOptions{}) }, "a b"},
		{"ranked SearchComments", func() ([]CommentThread, error) {
			return client.SearchComments(ctx, "vid", "love", CommentOptions{Order: OrderRelevance})
		}, "b a"},
	}
	for _, tt := range tests {
		threads, err := tt.call()
		if !errors.Is(err, ErrQuota) {
			t.Errorf("%s: err = %v, want ErrQuota", tt.name, err)
		}
		if got := threadIDs(threads); got != tt.want {
			t.Errorf("%s: threads = %q, want %q", tt.name, got, tt.want)
		}
	}

	replies, err := client.CommentReplies(ctx, "c", TextPlain)
	if !errors.Is(err, ErrQuota) || len(replies) != 1 || replies[0].ID != "r1" {
		t.Errorf("CommentReplies = %+v, %v, want r1 and ErrQuota", replies, err)
	}
}

func TestCancellingKeepsThreadsAndReturnsTheContextError(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	server := newFakeComments(t, func(w http.ResponseWriter, _ string, q url.Values) {
		if q.Get("pageToken") == "p2" {
			cancel()
		}
		writeThreadPage(t, w, page{next: "p2", ids: []string{"a"}})
	})
	threads, err := testClient(t, server.URL).Comments(ctx, "vid", CommentOptions{})
	if !errors.Is(err, context.Canceled) {
		t.Errorf("err = %v, want context.Canceled", err)
	}
	if got := threadIDs(threads); got != "a" {
		t.Errorf("threads = %q, want a", got)
	}
}

// replyServer serves n threads that each report three replies and include one,
// and answers reply requests with handle.
func replyServer(t *testing.T, n int, handle func(w http.ResponseWriter, q url.Values)) *fakeComments {
	t.Helper()
	return newFakeComments(t, func(w http.ResponseWriter, path string, q url.Values) {
		if path == "/comments" {
			handle(w, q)
			return
		}
		items := []any{}
		for i := range n {
			id := strconv.Itoa(i)
			items = append(items, commentThread("t"+id, "c"+id, 3, []any{commentResource("inline"+id, "c"+id)}))
		}
		writeJSON(t, w, map[string]any{"items": items})
	})
}

func replyIDs(thread CommentThread) string {
	ids := make([]string, len(thread.Replies))
	for i, reply := range thread.Replies {
		ids[i] = reply.ID
	}
	return strings.Join(ids, " ")
}

func TestNotFoundRepliesKeepInlineRepliesAndContinue(t *testing.T) {
	server := replyServer(t, 3, func(w http.ResponseWriter, q url.Values) {
		if q.Get("parentId") == "c1" {
			writeAPIError(t, w, http.StatusNotFound, "commentNotFound")
			return
		}
		writeJSON(t, w, map[string]any{"items": []any{commentResource("x", ""), commentResource("y", "")}})
	})
	threads, err := testClient(t, server.URL).CommentsWithReplies(context.Background(), "vid", CommentOptions{})
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, thread := range threads {
		got = append(got, replyIDs(thread))
	}
	if joined := strings.Join(got, ", "); joined != "x y, inline1, x y" {
		t.Errorf("replies = %q, want %q", joined, "x y, inline1, x y")
	}
}

func TestFatalReplyErrorStopsWorkersAndKeepsThreads(t *testing.T) {
	const threadCount = 50
	server := replyServer(t, threadCount, func(w http.ResponseWriter, q url.Values) {
		writeAPIError(t, w, http.StatusForbidden, "quotaExceeded")
	})
	threads, err := testClient(t, server.URL).CommentsWithReplies(context.Background(), "vid", CommentOptions{})
	if !errors.Is(err, ErrQuota) {
		t.Errorf("err = %v, want ErrQuota", err)
	}
	if len(threads) != threadCount || replyIDs(threads[0]) != "inline0" {
		t.Errorf("got %d threads, want %d with their inline replies", len(threads), threadCount)
	}
	// Five workers may each have a request or two under way when it fails.
	if got := len(server.replyRequests()); got > 15 {
		t.Errorf("reply requests = %d, want the workers to stop", got)
	}
}

func TestFailureKeepsReplyPagesAlreadyFetched(t *testing.T) {
	server := replyServer(t, 1, func(w http.ResponseWriter, q url.Values) {
		if q.Get("pageToken") == "p2" {
			writeAPIError(t, w, http.StatusForbidden, "quotaExceeded")
			return
		}
		writeJSON(t, w, map[string]any{"nextPageToken": "p2", "items": []any{commentResource("x", "")}})
	})
	threads, err := testClient(t, server.URL).CommentsWithReplies(context.Background(), "vid", CommentOptions{})
	if !errors.Is(err, ErrQuota) || len(threads) != 1 {
		t.Fatalf("threads = %+v, err = %v, want one thread and ErrQuota", threads, err)
	}
	if got := replyIDs(threads[0]); got != "x inline0" {
		t.Errorf("replies = %q, want the fetched reply and the inline one", got)
	}
}

func TestMaxRequestsCountsReplyPages(t *testing.T) {
	server := replyServer(t, 10, func(w http.ResponseWriter, q url.Values) {
		writeJSON(t, w, map[string]any{"items": []any{commentResource("x", ""), commentResource("y", "")}})
	})
	threads, err := testClient(t, server.URL).CommentsWithReplies(context.Background(), "vid", CommentOptions{MaxRequests: 4})
	if err != nil {
		t.Fatal(err)
	}
	loaded := 0
	for i, thread := range threads {
		switch replyIDs(thread) {
		case "x y":
			loaded++
		case "inline" + strconv.Itoa(i):
		default:
			t.Errorf("thread %d replies = %q", i, replyIDs(thread))
		}
	}
	if len(threads) != 10 || loaded != 3 || len(server.replyRequests()) != 3 {
		t.Errorf("threads = %d, loaded = %d, reply requests = %d, want 10, 3, 3",
			len(threads), loaded, len(server.replyRequests()))
	}
}

func TestMaxRequestsDoesNotCountRetries(t *testing.T) {
	var failed atomic.Bool
	server := newFakeComments(t, func(w http.ResponseWriter, _ string, q url.Values) {
		if failed.CompareAndSwap(false, true) {
			w.Header().Set("Retry-After", "0")
			writeAPIError(t, w, http.StatusServiceUnavailable, "backendError")
			return
		}
		writeThreadPage(t, w, threePages()[q.Get("pageToken")])
	})
	threads, err := testClient(t, server.URL, WithMaxRetries(1)).Comments(context.Background(), "vid", CommentOptions{MaxRequests: 2})
	if err != nil {
		t.Fatal(err)
	}
	if got := threadIDs(threads); got != "a b c d" || len(server.threadRequests()) != 3 {
		t.Errorf("threads = %q after %d requests, want %q after 3", got, len(server.threadRequests()), "a b c d")
	}
}

func TestQueryResultReportsCompleteAndResumeToken(t *testing.T) {
	pages := func(t *testing.T) *fakeComments { return servePages(t, threePages()) }
	failing := func(t *testing.T) *fakeComments {
		return newFakeComments(t, func(w http.ResponseWriter, _ string, q url.Values) {
			if q.Get("pageToken") == "p2" {
				writeAPIError(t, w, http.StatusForbidden, "quotaExceeded")
				return
			}
			writeThreadPage(t, w, page{next: "p2", ids: []string{"a"}})
		})
	}
	replies := func(t *testing.T) *fakeComments {
		return replyServer(t, 2, func(w http.ResponseWriter, q url.Values) {
			writeJSON(t, w, map[string]any{"items": []any{commentResource("x", ""), commentResource("y", "")}})
		})
	}
	goneReplies := func(t *testing.T) *fakeComments {
		return replyServer(t, 2, func(w http.ResponseWriter, q url.Values) {
			writeAPIError(t, w, http.StatusNotFound, "commentNotFound")
		})
	}
	repeated := func(t *testing.T) *fakeComments {
		return servePages(t, map[string]page{
			"":   {next: "p2", ids: []string{"a"}},
			"p2": {next: "p2", ids: []string{"b"}},
		})
	}
	repeatedReplies := func(t *testing.T) *fakeComments {
		return replyServer(t, 1, func(w http.ResponseWriter, q url.Values) {
			writeJSON(t, w, map[string]any{"nextPageToken": "p2", "items": []any{commentResource("x", "")}})
		})
	}
	tests := []struct {
		name         string
		server       func(*testing.T) *fakeComments
		build        func(*CommentQuery) *CommentQuery
		wantErr      error
		want         string
		wantComplete bool
		wantToken    string
	}{
		{"everything", pages, func(q *CommentQuery) *CommentQuery { return q }, nil, "a b c d e f", true, ""},
		{"limit on a page boundary", pages, func(q *CommentQuery) *CommentQuery { return q.Limit(4) }, nil, "a b c d", false, "p3"},
		{"limit cuts a page", pages, func(q *CommentQuery) *CommentQuery { return q.Limit(3) }, nil, "a b c", false, ""},
		{"budget", pages, func(q *CommentQuery) *CommentQuery { return q.MaxRequests(1) }, nil, "a b", false, "p2"},
		{"resumed to the end", pages, func(q *CommentQuery) *CommentQuery { return q.PageToken("p3") }, nil, "e f", true, ""},
		{"failure", failing, func(q *CommentQuery) *CommentQuery { return q }, ErrQuota, "a", false, "p2"},
		{"ranked search cut to the limit", rankedServer, func(q *CommentQuery) *CommentQuery {
			return q.Search("love").Order(OrderRelevance).Limit(1)
		}, nil, "b", false, ""},
		{"all replies", replies, func(q *CommentQuery) *CommentQuery { return q.WithAllReplies() }, nil, "t0 t1", true, ""},
		{"budget ends during replies", replies, func(q *CommentQuery) *CommentQuery {
			return q.WithAllReplies().MaxRequests(2)
		}, nil, "t0 t1", false, ""},
		{"repeated page token", repeated, func(q *CommentQuery) *CommentQuery { return q }, nil, "a b", false, ""},
		{"repeated reply page token", repeatedReplies, func(q *CommentQuery) *CommentQuery { return q.WithAllReplies() }, nil, "t0", false, ""},
		{"deleted comments", goneReplies, func(q *CommentQuery) *CommentQuery { return q.WithAllReplies() }, nil, "t0 t1", true, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			client := testClient(t, tt.server(t).URL)
			result, err := tt.build(client.CommentQuery("vid")).Execute(context.Background())
			if !errors.Is(err, tt.wantErr) {
				t.Fatalf("err = %v, want %v", err, tt.wantErr)
			}
			if got := threadIDs(result.Threads); got != tt.want {
				t.Errorf("threads = %q, want %q", got, tt.want)
			}
			if result.Complete != tt.wantComplete || result.NextPageToken != tt.wantToken {
				t.Errorf("Complete = %v, NextPageToken = %q, want %v, %q",
					result.Complete, result.NextPageToken, tt.wantComplete, tt.wantToken)
			}
			if result.TotalResults != len(result.Threads) || result.Stats.TotalComments != len(result.Threads) {
				t.Errorf("TotalResults = %d, Stats.TotalComments = %d, want %d",
					result.TotalResults, result.Stats.TotalComments, len(result.Threads))
			}
		})
	}
}

func TestUniqueAuthorsSkipsCommentsWithoutAnAuthorID(t *testing.T) {
	server := newFakeComments(t, func(w http.ResponseWriter, _ string, q url.Values) {
		deleted := commentThread("a", "c1", 0, nil)
		comment := deleted["snippet"].(map[string]any)["topLevelComment"].(map[string]any)
		delete(comment["snippet"].(map[string]any), "authorChannelId")
		writeJSON(t, w, map[string]any{"items": []any{deleted, commentThread("b", "c2", 0, nil)}})
	})
	result, err := testClient(t, server.URL).CommentQuery("vid").Execute(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if result.Stats.UniqueAuthors != 1 || result.Stats.TotalComments != 2 {
		t.Errorf("stats = %+v, want 1 unique author of 2 comments", result.Stats)
	}
}

// threadsMissingReplies serves pages whose threads each miss one reply, which
// /comments then returns. It fails the requests keyed fail with quotaExceeded and
// reports the requests in order: the page token of a thread page ("first" without
// one) or the parent id of a reply page.
func threadsMissingReplies(t *testing.T, pages map[string]page, fail string) (client *Client, requests func() string) {
	t.Helper()
	var mu sync.Mutex
	var keys []string
	server := newFakeComments(t, func(w http.ResponseWriter, _ string, q url.Values) {
		parent := q.Get("parentId")
		key := parent + q.Get("pageToken")
		if key == "" {
			key = "first"
		}
		mu.Lock()
		keys = append(keys, key)
		mu.Unlock()
		if key == fail {
			writeAPIError(t, w, http.StatusForbidden, "quotaExceeded")
			return
		}
		if parent != "" {
			writeJSON(t, w, map[string]any{"items": []any{commentResource("r-"+parent, parent)}})
			return
		}
		p := pages[q.Get("pageToken")]
		items := []any{}
		for i, id := range p.ids {
			// Later threads of a page have more likes.
			thread := likedThread(id, i)
			thread["snippet"].(map[string]any)["totalReplyCount"] = 1
			items = append(items, thread)
		}
		writeJSON(t, w, map[string]any{"nextPageToken": p.next, "items": items})
	})
	return testClient(t, server.URL), func() string {
		mu.Lock()
		defer mu.Unlock()
		return strings.Join(keys, " ")
	}
}

func TestRepliesOfAPageAreLoadedBeforeTheNextPage(t *testing.T) {
	onePerPage := map[string]page{
		"":   {next: "p2", ids: []string{"a"}},
		"p2": {next: "p3", ids: []string{"b"}},
		"p3": {ids: []string{"c"}},
	}
	relevance := func(q *CommentQuery) *CommentQuery { return q.Search("love").Order(OrderRelevance) }
	tests := []struct {
		name         string
		pages        map[string]page
		fail         string
		build        func(*CommentQuery) *CommentQuery
		wantErr      error
		wantRequests string
		want         string
		wantToken    string
	}{
		{"budget covers whole pages", onePerPage, "", func(q *CommentQuery) *CommentQuery {
			return q.MaxRequests(4)
		}, nil, "first c-a p2 c-b", "a:r-c-a b:r-c-b", "p3"},
		{"budget ends before the replies of a page", onePerPage, "", func(q *CommentQuery) *CommentQuery {
			return q.MaxRequests(3)
		}, nil, "first c-a p2", "a:r-c-a b:", ""},
		{"listing fails", onePerPage, "p2", func(q *CommentQuery) *CommentQuery {
			return q
		}, ErrQuota, "first c-a p2", "a:r-c-a", "p2"},
		{"replies fail", onePerPage, "c-b", func(q *CommentQuery) *CommentQuery {
			return q
		}, ErrQuota, "first c-a p2 c-b", "a:r-c-a b:", ""},
		{"ranked search loads replies after the cut", map[string]page{
			"": {next: "p2", ids: []string{"a", "b"}},
		}, "", func(q *CommentQuery) *CommentQuery {
			return relevance(q).Limit(1)
		}, nil, "first c-b", "b:r-c-b", ""},
		{"ranked search fails before any replies", onePerPage, "p2", relevance, ErrQuota, "first p2", "a:", ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			client, requests := threadsMissingReplies(t, tt.pages, tt.fail)
			result, err := tt.build(client.CommentQuery("vid")).WithAllReplies().Execute(context.Background())
			if !errors.Is(err, tt.wantErr) {
				t.Fatalf("err = %v, want %v", err, tt.wantErr)
			}
			if got := requests(); got != tt.wantRequests {
				t.Errorf("requests = %q, want %q", got, tt.wantRequests)
			}
			got := make([]string, len(result.Threads))
			for i, thread := range result.Threads {
				got[i] = thread.ID + ":" + replyIDs(thread)
			}
			if joined := strings.Join(got, " "); joined != tt.want {
				t.Errorf("threads = %q, want %q", joined, tt.want)
			}
			if result.Complete || result.NextPageToken != tt.wantToken {
				t.Errorf("Complete = %v, NextPageToken = %q, want false, %q", result.Complete, result.NextPageToken, tt.wantToken)
			}
		})
	}

	client, requests := threadsMissingReplies(t, onePerPage, "")
	if _, err := client.CommentsWithReplies(context.Background(), "vid", CommentOptions{MaxRequests: 4}); err != nil {
		t.Fatal(err)
	}
	if got := requests(); got != "first c-a p2 c-b" {
		t.Errorf("CommentsWithReplies requests = %q, want %q", got, "first c-a p2 c-b")
	}
}
