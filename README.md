
<div align="center">

<h1 style="font-size: 3em; line-height: 2">
  <img src="https://raw.githubusercontent.com/abhisek-1221/lyra-sdk/main/apps/docs/public/logo.svg" width="28" style="vertical-align: middle" />
  Lyra SDK
</h1>

[![npm version](https://img.shields.io/npm/v/lyra-sdk.svg)](https://www.npmjs.com/package/lyra-sdk)
[![npm downloads](https://img.shields.io/npm/dt/lyra-sdk)](https://www.npmjs.com/package/lyra-sdk)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://opensource.org/licenses/MIT)

TypeScript and Go SDKs for YouTube data. Fetch videos, channels, playlists, comments, and transcripts.

**🌐 [Website](https://uselyra.xyz)** · **📚 [Docs](https://docs.uselyra.xyz)**
<img width="1302" height="850" alt="LYRA-HEADER" src="https://github.com/user-attachments/assets/84be664e-2fec-424b-ac95-9175671d64b5" />
</div>

---

## Installation

```bash
npm install lyra-sdk
```

Requires Node.js 18+ and a [YouTube Data API v3 key](https://console.cloud.google.com/apis/credentials).

---

## Quick Start

```typescript
import { yt } from 'lyra-sdk'

const client = yt(process.env.YOUTUBE_API_KEY!)

// Fetch a video
const videoUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
const video = await client.video(videoUrl)
console.log(video.title, video.viewsFmt) // "Rick Astley - Never Gonna Give You Up", "1.8B"

// Fetch a channel by handle
const channelHandle = '@MrBeast'
const channel = await client.channel(channelHandle)
console.log(channel.name, channel.subscribersFmt) // "MrBeast", "478M"

// Fetch a full playlist
const playlistUrl = 'https://www.youtube.com/playlist?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf'
const playlist = await client.playlist(playlistUrl)
console.log(playlist.title, playlist.videoCount)
```

---

## Language support

| Feature | TypeScript SDK | Go SDK |
|---|---|---|
| Videos and titles | Done | Done (`v0.3.0`) |
| Channels and recent uploads | Done | Done |
| Playlists, ids, and playlist query | Done | Done |
| Comments, replies, stats, and comment query | Done | Done |
| Duration, number, and date formatting | Done | Done |
| URL id extractors | Done | Done for video, channel, and playlist |
| Transcripts and playlist batch | Done | Planned |
| Video categories | Done | Planned |
| Regions and languages | Done | Planned |
| Context layer (`ingest`, `query`, `ask`) | Beta, in `@lyra-sdk/pipeline` | Planned |

## Go

```bash
go get github.com/abhisek-1221/lyra-sdk/packages/go-sdk@v0.3.0
```

```go
package main

import (
	"context"
	"fmt"
	"os"

	"github.com/abhisek-1221/lyra-sdk/packages/go-sdk"
)

func main() {
	client, err := lyra.New(os.Getenv("YOUTUBE_API_KEY"))
	if err != nil {
		panic(err)
	}
	ctx := context.Background()

	video, err := client.Video(ctx, "https://www.youtube.com/watch?v=dQw4w9WgXcQ")
	if err != nil {
		panic(err)
	}
	fmt.Println(video.Title, video.ViewsFmt)

	channel, err := client.Channel(ctx, "@MrBeast")
	if err != nil {
		panic(err)
	}
	fmt.Println(channel.Name, channel.SubscribersFmt)

	playlist, err := client.Playlist(ctx, "https://www.youtube.com/playlist?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf")
	if err != nil {
		panic(err)
	}
	fmt.Println(playlist.Title, playlist.VideoCount, playlist.TotalDurationFmt)

	top, err := client.PlaylistQuery(playlist.ID).
		FilterByViews(1000, 0).
		SortBy("views", "desc").
		Between(1, 3).
		Execute(ctx)
	if err != nil {
		panic(err)
	}
	for _, item := range top.Videos {
		fmt.Println(item.Title, item.ViewsFmt)
	}

	comments, err := client.TopComments(ctx, video.ID, 3)
	if err != nil {
		panic(err)
	}
	for _, thread := range comments {
		fmt.Println(thread.TopLevelComment.AuthorName, thread.TopLevelComment.Text)
	}
}
```

---

## Fetch Video Transcript (No API Key)

```typescript
import { transcribeVideo, toPlainText } from 'lyra-sdk/transcript'

const videoUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
const lines = await transcribeVideo(videoUrl)
console.log(lines[0].text) // "♪ We're no strangers to love ♪"
console.log(toPlainText(lines)) // Full transcript as plain text
```

The transcript module uses YouTube's internal Innertube API — **no quota consumption, no API key**.

---

## Transcribe Playlist (Batch)

Fetch transcripts for every video in a playlist with concurrency control and progress tracking:

```typescript
import { transcribePlaylist, InMemoryCache } from 'lyra-sdk'

const cache = new InMemoryCache()

const playlistUrl = 'https://www.youtube.com/playlist?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf'
const result = await transcribePlaylist(playlistUrl, {
  apiKey: process.env.YOUTUBE_API_KEY!,
  concurrency: 5,
  cache,
  onProgress(done, total, videoId, status) {
    console.log(`[${status}] ${done}/${total} — ${videoId}`)
  },
})

console.log(`Succeeded: ${result.succeeded}, Failed: ${result.failed}`)
```

**Features:**
- **Concurrency control** — Process up to 20 videos in parallel
- **Smart caching** — `InMemoryCache` (~0.03ms hits) or `FsCache` (~0.3ms hits)
- **Partial failure handling** — Individual video failures don't kill the batch
- **Range filtering** — Use `from`/`to` to process a subset of the playlist

---

## Comments & Comment Threads

```typescript
// Fetch comment threads (all of them without maxResults)
const videoUrl = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
const threads = await client.comments(videoUrl, { maxResults: 100 })

// Top comments by relevance
const top5 = await client.topComments(videoUrl, 5)

// All replies to a specific comment
const replies = await client.commentReplies('UgwSomeCommentId')

// Search comments by keyword (up to 100 matches by default)
const results = await client.searchComments(videoUrl, 'great song')

// Compute aggregate stats
const stats = client.commentStats(videoUrl, threads)
console.log(`Unique authors: ${stats.uniqueAuthors}`)
console.log(`Most liked: ${stats.mostLikedComment?.text}`)
```

---

## Playlist Query Builder

Filter, sort, and slice playlist videos with a chainable API:

```typescript
const result = await client
  .playlistQuery(playlistUrl)
  .filterByDuration({ min: 300 })      // At least 5 minutes
  .filterByViews({ min: 100_000 })     // At least 100K views
  .sortBy('views', 'desc')             // Sort by views, descending
  .between(1, 10)                      // Top 10 results
  .execute()
```

---

## URL Utilities (No API Key)

```typescript
import { parseURL, extractVideoId } from 'lyra-sdk/url'

const videoUrl = 'https://youtu.be/dQw4w9WgXcQ'
const result = parseURL(videoUrl)
// { isValid: true, type: 'video', videoId: 'dQw4w9WgXcQ' }

extractVideoId(videoUrl) // 'dQw4w9WgXcQ'
```

---

## Formatting (No API Key)

```typescript
import { formatNumber, formatDurationClock, relativeTime } from 'lyra-sdk/fmt'

formatNumber(1_763_613_349)   // '1.8B'
formatDurationClock(214)       // '3:34'
relativeTime(new Date('2025-01-01')) // '3 months ago'
```

---

## Error Handling

```typescript
import { ForbiddenError, NotFoundError, QuotaError } from 'lyra-sdk'

try {
  const video = await client.video('invalid-id')
} catch (err) {
  if (err instanceof NotFoundError) console.log('Video not found')
  if (err instanceof ForbiddenError) console.log('YouTube refused access') // e.g. comments disabled
  if (err instanceof QuotaError) console.log('API quota or rate limit exceeded')
}
```

---

## Packages

### Core SDK (`lyra-sdk`)

| Package | Description |
|---------|-------------|
| `lyra-sdk` | Core SDK — videos, channels, playlists, comments, and utilities |
| `lyra-sdk/url` | Standalone URL utilities (no API key needed) |
| `lyra-sdk/fmt` | Standalone formatters (no API key needed) |
| `lyra-sdk/transcript` | Transcript and caption fetching (no API key needed for single videos) |
| `lyra-sdk/ai-tools` | Pre-built tools for Vercel AI SDK and agent workflows |

### Context Layer (`@lyra-sdk/*`)

Separate packages from `lyra-sdk`, still beta. Composable pieces for turning YouTube transcripts into searchable, citeable context. The Go SDK does not include this layer yet.

| Package | Layer | Description |
|---------|-------|-------------|
| `@lyra-sdk/kernel` | Foundation | Branded ids, `TextSpan`, and the shared error hierarchy |
| `@lyra-sdk/storage` | Persistence | Document and chunk repositories, including `listByDocument` for neighbor expansion |
| `@lyra-sdk/ingestion` | Ingestion | Parsers, chunking, YouTube loading, and caption timestamps copied onto chunks |
| `@lyra-sdk/embedding` | Embedding | Provider-agnostic embedders (OpenAI, Ollama, Jina, Voyage, …) |
| `@lyra-sdk/index` | Index | Vector index contracts, similarity metrics, and `BruteForceIndex` |
| `@lyra-sdk/retrieval` | Retrieval | Dense, BM25, hybrid, parent-document, and multi-query retrievers |
| `@lyra-sdk/reranking` | Reranking | MMR, cross-encoder, and cascade rerankers |
| `@lyra-sdk/context` | Context | Score-based token budget, span merge, transcript expansion, and citation markers |
| `@lyra-sdk/prompt` | Prompt | Provider-independent prompt construction, including the `Sources` footer |
| `@lyra-sdk/generation` | Generation | LLM providers (OpenAI, Anthropic, Gemini, OpenRouter, Ollama) |
| `@lyra-sdk/pipeline` | Orchestration | `ingest` a URL or transcript, then `query` or `ask` |
| `@lyra-sdk/evaluation` | Evaluation | Recall@K, MRR, NDCG, and benchmark runners |

### Context Layer usage

**YouTube URL → ingest → semantic search (`query`)**

`ingest` accepts a YouTube URL string, `{ url }`, `{ videoId }`, or a transcript object (`meta` + `lines`). URL and video-id inputs are loaded with `CoreYouTubeTranscriptLoader` before parsing, which needs the `lyra-sdk` peer. A transcript object skips that load.

Parsing stores each caption's offset in seconds and a watch URL on the document. Chunking copies the earliest overlapping caption's offset onto `chunk.metadata.timestamp`.

`query` returns the retriever's hits. With no context builder, `context` is empty even when retrieval found chunks. `ask` throws in that case.

```typescript
import { RetrievalPipeline } from '@lyra-sdk/pipeline'
import { TranscriptParser, RecursiveChunkStrategy, SpanChunkContentResolver } from '@lyra-sdk/ingestion'
import { OpenAIEmbedder } from '@lyra-sdk/embedding'
import { BruteForceIndex, CosineSimilarity } from '@lyra-sdk/index'
import { DenseRetriever } from '@lyra-sdk/retrieval'
import { InMemoryChunkRepository, InMemoryDocumentRepository } from '@lyra-sdk/storage'

const documents = new InMemoryDocumentRepository()
const chunks = new InMemoryChunkRepository()
const index = new BruteForceIndex(new CosineSimilarity())
const embedder = new OpenAIEmbedder({ apiKey: process.env.OPENAI_API_KEY! })
const retriever = new DenseRetriever({ index, embedder, chunks })
const resolver = new SpanChunkContentResolver(documents)

const pipeline = new RetrievalPipeline({
  sourceParser: new TranscriptParser(),
  segmenter: new RecursiveChunkStrategy(),
  embedder,
  chunks,
  documents,
  index,
  contentResolver: resolver,
  retriever,
})

await pipeline.ingest('https://youtu.be/dQw4w9WgXcQ')
const result = await pipeline.query('What did they say about love?', 5)
console.log(result.retrieval.results.map((r) => r.score))
pipeline.dispose()
```

**Grounded answers (`ask`)**

`ask` retrieves, builds a prompt, and generates. `DefaultContextBuilder` resolves chunk text, pulls same-document neighbors inside `windowSeconds`, drops duplicates, and merges overlapping spans by slicing the source once. It keeps the highest-scoring chunks that fit `tokenBudget`, then orders those survivors (transcript time first). `ask` subtracts the system prompt, history, query, and wrapper from that budget. Share one `CharHeuristicTokenCounter` with the prompt builder so the estimate matches the rendered chunks.

Pass the same `documents` and `chunks` stores the pipeline ingested into. The builder reads titles and watch URLs from the documents and loads neighbors from the chunk repository.

The prompt prefixes each chunk with `[n]` and repeats those markers under `Sources`. A citation's label is the video title, and its URL is the watch link with `t=` set from the chunk timestamp. `generation.citations` is that list.

```typescript
import { CharHeuristicTokenCounter, DefaultContextBuilder, TranscriptOrdering, TranscriptExpander } from '@lyra-sdk/context'
import { DefaultPromptBuilder } from '@lyra-sdk/prompt'
import { OpenAIGenerator } from '@lyra-sdk/generation'

const generator = new OpenAIGenerator({ apiKey: process.env.OPENAI_API_KEY! })
const counter = new CharHeuristicTokenCounter()
const promptBuilder = new DefaultPromptBuilder({ tokenCounter: counter })

const pipeline = new RetrievalPipeline({
  // ...same wiring as above
  contextBuilder: new DefaultContextBuilder({
    tokenBudget: 4000,
    resolver,
    documents,
    chunkRepository: chunks,
    ordering: new TranscriptOrdering(),
    expander: new TranscriptExpander({ windowSeconds: 30 }),
    tokenCounter: counter,
  }),
  promptBuilder,
  generator,
})

const out = await pipeline.ask({ query: 'Summarize the key points.' })
console.log(out.generation.text)
console.log(out.generation.citations[0]?.marker, out.generation.citations[0]?.label, out.generation.citations[0]?.url)
```

**Vercel AI SDK tools**

```typescript
import { createAITools } from 'lyra-sdk/ai-tools'
import { generateText, tool } from 'ai'
import { openai } from '@ai-sdk/openai'

const ai = createAITools({ apiKey: process.env.YOUTUBE_API_KEY! })

const result = await generateText({
  model: openai('gpt-4o-mini'),
  tools: {
    getVideo: tool(ai.getVideo),
    transcribeVideo: tool(ai.transcribeVideo),
  },
  prompt: 'What is the title of dQw4w9WgXcQ?',
})

console.log(result.text)
```

---

## Development & Testing

The repo has two test layers:

- **Unit tests** in `packages/core/tests/` — fast, fully-mocked, run on every PR.
- **End-to-end tests** in `e2e/` — exercise the built SDK against the real YouTube Data API / innertube endpoints. Gated on `YOUTUBE_API_KEY`; auto-skips when unset. Runs nightly in CI plus on demand.

```bash
# Unit tests
npm test --workspace lyra-sdk

# End-to-end tests (requires YOUTUBE_API_KEY)
export YOUTUBE_API_KEY=AIza...
npm run test:e2e
```

---

## What's Coming

- **Lyra CLI** — Command-line tool for batch operations and pipeline automation
- **OpenClaw integration** — Structured data extraction powered by LLMs
- **Ollama support** — Local LLM inference for content analysis
- **Hermes Agent** — Autonomous agent for YouTube research and monitoring

**Agent framework integrations**

| Integration | Status |
|-------------|--------|
| Vercel AI SDK | Done |
| Mastra | In Progress |
| CrewAI | In Pipeline |
| LangChain | In Pipeline |

---

## Documentation

Full documentation, API reference, and examples: **[docs.uselyra.xyz](https://docs.uselyra.xyz)**

---

## License

MIT

---

<div align="center">

**If you find Lyra useful, please consider giving it a ⭐ on [GitHub](https://github.com/abhisek-1221/lyra-sdk)!**

</div>
