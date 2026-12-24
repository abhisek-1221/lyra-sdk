package lyra

import (
	"cmp"
	"context"
	"errors"
	"slices"
	"strconv"
	"sync/atomic"

	"golang.org/x/sync/errgroup"

	"github.com/abhisek-1221/lyra-sdk/packages/go-sdk/internal/youtube"
)

// pageCursor follows page tokens and remembers the item ids already returned.
type pageCursor struct {
	next string
	// done means there is nothing more to request.
	done bool
	// repeated means a token seen before ended the listing, so its real end was
	// not reached.
	repeated bool
	tokens   map[string]bool
	ids      map[string]bool
}

// newPageCursor starts at token. An empty token means the first page.
func newPageCursor(token string) pageCursor {
	return pageCursor{
		next: token,
		// An empty next token means there are no more pages.
		tokens: map[string]bool{"": true, token: true},
		ids:    map[string]bool{},
	}
}

// advance moves past the page just fetched. A token seen before would loop
// forever, so it ends the listing like a missing one.
func (p *pageCursor) advance(token string) {
	if p.tokens[token] {
		p.next, p.done, p.repeated = "", true, token != ""
		return
	}
	p.tokens[token] = true
	p.next = token
}

// isNew reports whether id has not been returned yet, and remembers it.
func (p *pageCursor) isNew(id string) bool {
	if p.ids[id] {
		return false
	}
	p.ids[id] = true
	return true
}

// requestBudget counts the thread and reply pages a call may still request.
// It is shared by the reply workers. A nil budget is unlimited.
type requestBudget struct {
	left atomic.Int64
}

func newRequestBudget(maxRequests int) *requestBudget {
	if maxRequests == 0 {
		return nil
	}
	b := &requestBudget{}
	b.left.Store(int64(maxRequests))
	return b
}

// take spends one request and reports whether the budget allowed it.
func (b *requestBudget) take() bool {
	return b == nil || b.left.Add(-1) >= 0
}

// threadListing walks the commentThreads pages of one video or channel.
type threadListing struct {
	pageCursor
	client *Client
	budget *requestBudget
	params map[string]string
	format TextFormat
	// max caps the threads returned. 0 means no cap.
	max   int
	count int
	// ranked means the caller asked for a search by relevance, which YouTube
	// rejects. Pages are fetched in time order and collect sorts them by likes.
	ranked bool
	// cut means threads YouTube returned were dropped to respect max.
	cut bool
	// repliesMissing means loadReplies left some replies unloaded.
	repliesMissing atomic.Bool
}

// isRankedSearch reports whether opts ask for a search by relevance.
func isRankedSearch(opts CommentOptions) bool {
	return opts.SearchTerms != "" && opts.Order == OrderRelevance
}

func (c *Client) listThreads(targetParam, targetID string, opts CommentOptions) *threadListing {
	format := normalizeTextFormat(opts.TextFormat)
	l := &threadListing{
		pageCursor: newPageCursor(opts.PageToken),
		budget:     newRequestBudget(opts.MaxRequests),
		client:     c,
		format:     format,
		max:        opts.MaxResults,
		ranked:     isRankedSearch(opts),
		params: map[string]string{
			"part":       "snippet,replies",
			"textFormat": string(format),
			targetParam:  targetID,
		},
	}
	order := opts.Order
	if l.ranked {
		order = OrderTime
	}
	if order != "" {
		l.params["order"] = string(order)
	}
	if opts.SearchTerms != "" {
		l.params["searchTerms"] = opts.SearchTerms
	}
	return l
}

func (l *threadListing) full() bool {
	return l.max < 0 || (l.max > 0 && l.count >= l.max)
}

// resumeToken returns the token of the next page to request, or "" when there
// is none or when resuming from it would skip threads or replies.
func (l *threadListing) resumeToken() string {
	if l.cut || l.repliesMissing.Load() {
		return ""
	}
	return l.next
}

// complete reports whether the listing reached its end with nothing left out.
func (l *threadListing) complete() bool {
	return l.done && !l.repeated && !l.cut && !l.repliesMissing.Load()
}

// fetch returns the next page that has new threads, skipping any that do not.
// It returns no threads when the listing is over or the budget is spent.
func (l *threadListing) fetch(ctx context.Context) ([]CommentThread, error) {
	for !l.done && !l.full() && l.budget.take() {
		size := commentPageSize
		if l.max > 0 && !l.ranked {
			size = min(size, l.max-l.count)
		}
		l.params["maxResults"] = strconv.Itoa(size)
		if l.next != "" {
			l.params["pageToken"] = l.next
		}
		page, err := getJSON[youtube.CommentThreadList](ctx, l.client.http, "commentThreads", l.params)
		if err != nil {
			return nil, err
		}
		l.advance(page.NextPageToken)

		var threads []CommentThread
		for _, item := range page.Items {
			if l.isNew(item.ID) {
				threads = append(threads, mapThread(item, l.format))
			}
		}
		if l.max > 0 && !l.ranked && len(threads) > size {
			threads = threads[:size]
			l.cut = true
		}
		l.count += len(threads)
		if len(threads) > 0 {
			return threads, nil
		}
	}
	return nil, nil
}

// collect fetches the rest of the listing, and the replies the thread pages
// omitted if withReplies is set. On a failure it returns the threads as loaded
// before it along with the error.
func (l *threadListing) collect(ctx context.Context, withReplies bool) ([]CommentThread, error) {
	threads := []CommentThread{}
	var err error
	for err == nil {
		var page []CommentThread
		page, err = l.fetch(ctx)
		if len(page) == 0 {
			break
		}
		from := len(threads)
		threads = append(threads, page...)
		// Page by page, so that the next page's token leaves no replies behind. A
		// ranked search has to wait, or it would pay for the replies of threads it
		// then cuts.
		if withReplies && !l.ranked {
			err = l.loadReplies(ctx, threads[from:])
		}
	}
	if !l.ranked {
		return threads, err
	}

	slices.SortStableFunc(threads, func(a, b CommentThread) int {
		return cmp.Compare(b.TopLevelComment.LikeCount, a.TopLevelComment.LikeCount)
	})
	if l.max > 0 && len(threads) > l.max {
		threads = threads[:l.max]
		l.cut = true
	}
	if withReplies {
		if err != nil {
			l.repliesMissing.Store(slices.ContainsFunc(threads, lacksReplies))
			return threads, err
		}
		err = l.loadReplies(ctx, threads)
	}
	return threads, err
}

// lacksReplies reports whether YouTube sent only some of the thread's replies.
func lacksReplies(thread CommentThread) bool {
	return len(thread.Replies) < thread.TotalReplyCount
}

// loadReplies fills in place the replies that the thread pages omitted. A failure
// other than a missing comment stops every worker.
func (l *threadListing) loadReplies(ctx context.Context, threads []CommentThread) error {
	group, ctx := errgroup.WithContext(ctx)
	group.SetLimit(replyFetchConcurrency)
	for i := range threads {
		thread := &threads[i]
		if !lacksReplies(*thread) {
			continue
		}
		group.Go(func() error {
			replies, complete, err := l.client.listReplies(ctx, thread.TopLevelComment.ID, l.format, l.budget)
			if complete {
				thread.Replies = replies
				return nil
			}
			thread.Replies = mergeReplies(replies, thread.Replies)
			if errors.Is(err, ErrNotFound) {
				return nil
			}
			l.repliesMissing.Store(true)
			return err
		})
	}
	return group.Wait()
}

// listReplies fetches the replies to a comment. complete is false when a failure,
// the budget or a repeated page token ended it early, and comments then holds the
// replies so far.
func (c *Client) listReplies(ctx context.Context, parentID string, format TextFormat, budget *requestBudget) (comments []Comment, complete bool, err error) {
	comments = []Comment{}
	cursor := newPageCursor("")
	params := map[string]string{
		"part":       "snippet",
		"parentId":   parentID,
		"maxResults": strconv.Itoa(commentPageSize),
		"textFormat": string(format),
	}
	for !cursor.done {
		if !budget.take() {
			return comments, false, nil
		}
		if cursor.next != "" {
			params["pageToken"] = cursor.next
		}
		page, err := getJSON[youtube.CommentList](ctx, c.http, "comments", params)
		if err != nil {
			return comments, false, err
		}
		cursor.advance(page.NextPageToken)
		for _, item := range page.Items {
			if cursor.isNew(item.ID) {
				comments = append(comments, mapComment(item, format))
			}
		}
	}
	return comments, !cursor.repeated, nil
}

// mergeReplies returns fetched followed by the inline replies it does not contain.
func mergeReplies(fetched, inline []Comment) []Comment {
	for _, reply := range inline {
		if !slices.ContainsFunc(fetched, func(c Comment) bool { return c.ID == reply.ID }) {
			fetched = append(fetched, reply)
		}
	}
	return fetched
}
