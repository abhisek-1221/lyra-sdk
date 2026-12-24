package lyra

import "context"

// CommentQuery starts a filtered comment listing for one video.
func (c *Client) CommentQuery(videoURLOrID string) *CommentQuery {
	return &CommentQuery{
		client:  c,
		videoID: resolveVideoID(videoURLOrID),
	}
}

// CommentQuery orders, searches, limits, and optionally loads every reply.
type CommentQuery struct {
	client      *Client
	videoID     string
	order       CommentOrder
	search      string
	limit       int
	textFormat  TextFormat
	allReplies  bool
	pageToken   string
	maxRequests int
}

// Order sets the thread order, OrderTime or OrderRelevance. With Search,
// OrderRelevance ranks the matches by likes, as in CommentOptions.
func (q *CommentQuery) Order(order CommentOrder) *CommentQuery {
	q.order = order
	return q
}

// Search keeps threads matching query.
func (q *CommentQuery) Search(query string) *CommentQuery {
	q.search = query
	return q
}

// Limit caps the number of threads. Zero means no cap.
func (q *CommentQuery) Limit(n int) *CommentQuery {
	q.limit = n
	return q
}

// WithAllReplies fetches replies missing from the thread page.
func (q *CommentQuery) WithAllReplies() *CommentQuery {
	q.allReplies = true
	return q
}

// TextFormat sets the comment text format, TextPlain or TextHTML.
func (q *CommentQuery) TextFormat(format TextFormat) *CommentQuery {
	q.textFormat = format
	return q
}

// PageToken resumes a listing from the NextPageToken of an earlier result.
func (q *CommentQuery) PageToken(token string) *CommentQuery {
	q.pageToken = token
	return q
}

// MaxRequests caps the thread and reply pages requested, as in CommentOptions.
// Zero means no budget.
func (q *CommentQuery) MaxRequests(n int) *CommentQuery {
	q.maxRequests = n
	return q
}

// Execute loads the threads and stats. On a failure the result covers what was
// loaded before it and is returned with the error.
func (q *CommentQuery) Execute(ctx context.Context) (CommentQueryResult, error) {
	l := q.client.listThreads("videoId", q.videoID, CommentOptions{
		Order:       q.order,
		MaxResults:  q.limit,
		SearchTerms: q.search,
		TextFormat:  q.textFormat,
		PageToken:   q.pageToken,
		MaxRequests: q.maxRequests,
	})
	threads, err := l.collect(ctx)
	if err == nil && q.allReplies {
		err = l.loadReplies(ctx, threads)
	}
	return CommentQueryResult{
		VideoID:       q.videoID,
		Threads:       threads,
		TotalResults:  len(threads),
		Stats:         SummarizeComments(q.videoID, threads),
		Complete:      l.complete(),
		NextPageToken: l.resumeToken(),
	}, err
}
