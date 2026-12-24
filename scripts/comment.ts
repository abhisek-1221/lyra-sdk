import { config } from "dotenv";

config();

import { yt } from "../packages/core/src/index.js";

const apiKey = process.env.YOUTUBE_API_KEY;
if (!apiKey) {
  console.error("Error: YOUTUBE_API_KEY not set in environment");
  process.exit(1);
}

const client = yt(apiKey);
const videoId = process.argv[2] ?? "dQw4w9WgXcQ";
const query = process.argv[3] ?? "love";

async function main() {
  console.log("=== Comments ===\n");
  console.log(`Video: ${videoId}\n`);

  console.log("--- Top Comments (relevance) ---\n");
  const top = await client.topComments(videoId, 5);

  for (const t of top) {
    const likes = t.topLevelComment.likeCount;
    console.log(`  ${t.topLevelComment.authorName} (${likes} likes)`);
    console.log(`    "${t.topLevelComment.text}"`);
    if (t.totalReplyCount > 0) {
      console.log(`    └─ ${t.totalReplyCount} repl${t.totalReplyCount === 1 ? "y" : "ies"}`);
    }
  }

  console.log("\n--- Comment Stats ---\n");
  const threads = await client.comments(videoId, { maxResults: 50 });
  const stats = client.commentStats(videoId, threads);

  console.log(`  Total threads:    ${stats.totalComments}`);
  console.log(`  Total replies:    ${stats.totalReplies}`);
  console.log(`  Unique authors:   ${stats.uniqueAuthors}`);
  console.log(`  Avg likes:        ${stats.avgLikes}`);
  console.log(`  Reply ratio:      ${stats.replyRatio}`);
  if (stats.mostLikedComment) {
    console.log(
      `  Most liked:       ${stats.mostLikedComment.authorName} (${stats.mostLikedComment.likeCount} likes)`
    );
    console.log(`                    "${stats.mostLikedComment.text}"`);
  }

  console.log("\n--- Search (3 most liked recent matches) ---\n");
  const found = await client.searchComments(videoId, query, { order: "relevance", maxResults: 3 });

  console.log(`  Query: "${query}"`);
  for (const t of found) {
    const { authorName, likeCount, text } = t.topLevelComment;
    console.log(`  ${authorName} (${likeCount} likes): "${text}"`);
  }

  console.log("\n--- Stream pages (stops after 2) ---\n");
  let pages = 0;
  for await (const page of client.commentPages(videoId)) {
    pages++;
    console.log(`  Page ${pages}: ${page.threads.length} threads`);
    if (pages === 2) break;
  }

  console.log("\n--- Comment Query Builder (top 3) ---\n");
  const queryResult = await client.commentQuery(videoId).order("relevance").limit(3).execute();

  console.log(`  Threads: ${queryResult.threads.length}`);
  console.log(
    `  Stats: ${queryResult.stats.totalComments} comments, ${queryResult.stats.uniqueAuthors} authors`
  );
}

main().catch(console.error);
