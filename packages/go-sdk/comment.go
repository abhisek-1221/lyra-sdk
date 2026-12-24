package lyra

import (
	"context"
	"iter"
	"math"

	"github.com/abhisek-1221/lyra-sdk/packages/go-sdk/internal/youtube"
)

const (
	commentPageSize       = 100
	replyFetchConcurrency = 5
)

// CommentOrder is the order YouTube returns comment threads in.
type CommentOrder string

// Comment orders accepted by CommentOptions.Order and CommentQuery.Order.
const (
	OrderTime      CommentOrder = "time"
	OrderRelevance CommentOrder = "relevance"
)

// TextFormat is the format of comment text returned by YouTube.
type TextFormat string

// Text formats accepted by CommentOptions.TextFormat, CommentQuery.TextFormat and Client.CommentReplies.
// The zero value means TextPlain.
const (
	TextPlain TextFormat = "plainText"
	TextHTML  TextFormat = "html"
)

// Comments lists comment threads for a video. Pages stay sequential. When a page
// fails, the threads fetched before it are returned with the error.
func (c *Client) Comments(ctx context.Context, videoURLOrID string, opts CommentOptions) ([]CommentThread, error) {
	return c.listThreads("videoId", resolveVideoID(videoURLOrID), opts).collect(ctx, false)
}

// CommentPages streams the comment threads of a video one page at a time, so the
// first threads are available after one request. Breaking out of the loop sends
// no further requests, and ranging again starts over.
//
// A failure is yielded once, as the last pair. Its page has no threads, and its
// NextPageToken is the page that failed. When MaxRequests runs out on empty pages,
// the last page has no threads either, and its NextPageToken is where to resume.
//
// YouTube cannot search by relevance, and ranking needs every match, so with
// SearchTerms and OrderRelevance the pages arrive in time order.
func (c *Client) CommentPages(ctx context.Context, videoURLOrID string, opts CommentOptions) iter.Seq2[CommentPage, error] {
	// Without a ranking to make, such a search is a plain one in time order.
	if isRankedSearch(opts) {
		opts.Order = OrderTime
	}
	return func(yield func(CommentPage, error) bool) {
		l := c.listThreads("videoId", resolveVideoID(videoURLOrID), opts)
		for {
			from := l.resumeToken()
			threads, err := l.fetch(ctx)
			page := CommentPage{Threads: threads, NextPageToken: l.resumeToken()}
			if err != nil {
				yield(page, err)
				return
			}
			// Without threads the listing is over, unless the budget ran out on empty
			// pages. Resuming from an older token would pay for those again.
			if len(threads) == 0 && (page.NextPageToken == "" || page.NextPageToken == from) {
				return
			}
			if !yield(page, nil) || len(threads) == 0 {
				return
			}
		}
	}
}

// CommentReplies lists every reply to a comment. Pages stay sequential. When a page
// fails, the replies fetched before it are returned with the error.
func (c *Client) CommentReplies(ctx context.Context, parentID string, textFormat TextFormat) ([]Comment, error) {
	comments, _, err := c.listReplies(ctx, parentID, normalizeTextFormat(textFormat), nil)
	return comments, err
}

// CommentsWithReplies lists threads and fills replies that the thread page omitted,
// one thread page after the other. A search by relevance fills them last, only for
// the threads it returns.
// A thread whose comment no longer exists keeps the replies it came with. Any other
// failure stops the reply loading and is returned with the threads as loaded so far.
func (c *Client) CommentsWithReplies(ctx context.Context, videoURLOrID string, opts CommentOptions) ([]CommentThread, error) {
	return c.listThreads("videoId", resolveVideoID(videoURLOrID), opts).collect(ctx, true)
}

// TopComments returns the most relevant threads. limit defaults to 20 and is capped at 100.
func (c *Client) TopComments(ctx context.Context, videoURLOrID string, limit int) ([]CommentThread, error) {
	if limit <= 0 {
		limit = 20
	}
	if limit > commentPageSize {
		limit = commentPageSize
	}
	return c.Comments(ctx, videoURLOrID, CommentOptions{
		Order:      OrderRelevance,
		MaxResults: limit,
	})
}

// SearchComments lists threads matching query. With OrderRelevance the matches are
// ranked by likes, because YouTube cannot search by relevance. MaxResults of 0 fetches
// every match. Failures behave as in Comments.
func (c *Client) SearchComments(ctx context.Context, videoURLOrID, query string, opts CommentOptions) ([]CommentThread, error) {
	opts.SearchTerms = query
	if opts.TextFormat == "" {
		opts.TextFormat = TextPlain
	}
	return c.Comments(ctx, videoURLOrID, opts)
}

// ChannelComments lists comment threads related to a channel. Failures behave as in
// Comments.
func (c *Client) ChannelComments(ctx context.Context, channelID string, opts CommentOptions) ([]CommentThread, error) {
	return c.listThreads("allThreadsRelatedToChannelId", channelID, opts).collect(ctx, false)
}

// CommentStats summarizes threads.
//
// Deprecated: Use SummarizeComments, which needs no Client.
func (c *Client) CommentStats(videoID string, threads []CommentThread) CommentStats {
	return SummarizeComments(videoID, threads)
}

// FlattenComments returns top-level comments followed by their loaded replies.
//
// Deprecated: Use the package function FlattenComments, which needs no Client.
func (c *Client) FlattenComments(threads []CommentThread) []Comment {
	return FlattenComments(threads)
}

// FlattenComments returns each thread's top-level comment followed by its loaded replies,
// in thread order. It never returns nil.
func FlattenComments(threads []CommentThread) []Comment {
	flat := make([]Comment, 0)
	for _, thread := range threads {
		flat = append(flat, thread.TopLevelComment)
		flat = append(flat, thread.Replies...)
	}
	return flat
}

func mapComment(item youtube.Comment, textFormat TextFormat) Comment {
	text := item.Snippet.TextDisplay
	if textFormat != TextHTML {
		if item.Snippet.TextOriginal != "" {
			text = item.Snippet.TextOriginal
		}
	}
	return Comment{
		ID:                 item.ID,
		AuthorName:         item.Snippet.AuthorDisplayName,
		AuthorProfileImage: item.Snippet.AuthorProfileImageURL,
		AuthorChannelURL:   item.Snippet.AuthorChannelURL,
		AuthorChannelID:    item.Snippet.AuthorChannelID.Value,
		Text:               text,
		LikeCount:          item.Snippet.LikeCount,
		PublishedAt:        parseTime(item.Snippet.PublishedAt),
		UpdatedAt:          parseTime(item.Snippet.UpdatedAt),
		ParentID:           item.Snippet.ParentID,
	}
}

func mapThread(item youtube.CommentThread, textFormat TextFormat) CommentThread {
	replies := make([]Comment, 0, len(item.Replies.Comments))
	for _, reply := range item.Replies.Comments {
		replies = append(replies, mapComment(reply, textFormat))
	}
	return CommentThread{
		ID:              item.ID,
		VideoID:         item.Snippet.VideoID,
		ChannelID:       item.Snippet.ChannelID,
		TopLevelComment: mapComment(item.Snippet.TopLevelComment, textFormat),
		TotalReplyCount: item.Snippet.TotalReplyCount,
		CanReply:        item.Snippet.CanReply,
		IsPublic:        item.Snippet.IsPublic,
		Replies:         replies,
	}
}

// SummarizeComments computes statistics over threads for videoID.
// TotalComments counts threads. TotalReplies counts loaded replies plus any replies
// a thread reports but did not load. UniqueAuthors, AvgLikes and MostLikedComment
// cover the loaded top-level comments and replies, and UniqueAuthors leaves out
// comments without an author channel id. AvgLikes and ReplyRatio are
// rounded to two decimal places, and on a MostLikedComment tie the comment that comes first in FlattenComments order wins.
func SummarizeComments(videoID string, threads []CommentThread) CommentStats {
	var all []Comment
	totalReplies := 0
	for _, thread := range threads {
		all = append(all, thread.TopLevelComment)
		all = append(all, thread.Replies...)
		loaded := len(thread.Replies)
		totalReplies += loaded
		if extra := thread.TotalReplyCount - loaded; extra > 0 {
			totalReplies += extra
		}
	}
	authors := map[string]struct{}{}
	var totalLikes int64
	var most *Comment
	for i := range all {
		comment := all[i]
		if comment.AuthorChannelID != "" {
			authors[comment.AuthorChannelID] = struct{}{}
		}
		totalLikes += comment.LikeCount
		if most == nil || comment.LikeCount > most.LikeCount {
			copied := comment
			most = &copied
		}
	}
	stats := CommentStats{
		VideoID:          videoID,
		TotalComments:    len(threads),
		TotalReplies:     totalReplies,
		UniqueAuthors:    len(authors),
		MostLikedComment: most,
	}
	if len(all) > 0 {
		stats.AvgLikes = math.Round((float64(totalLikes)/float64(len(all)))*100) / 100
	}
	if len(threads) > 0 {
		stats.ReplyRatio = math.Round((float64(totalReplies)/float64(len(threads)))*100) / 100
	}
	return stats
}

func normalizeTextFormat(format TextFormat) TextFormat {
	if format == "" {
		return TextPlain
	}
	return format
}
