import type { Request, Response } from "express";
import { Router } from "express";
import { client } from "../lib.js";
import { respond } from "../respond.js";
import {
  commentIdParam,
  commentsQuery,
  commentVideoIdParam,
  topCommentsQuery,
} from "../schemas/comment.js";

const router = Router();

router.get("/comments/:videoId", async (req: Request, res: Response) => {
  const { videoId } = commentVideoIdParam.parse(req.params);
  const { order, maxResults, search } = commentsQuery.parse(req.query);

  await respond(res, (signal) =>
    client.comments(videoId, { order, maxResults, searchTerms: search, signal })
  );
});

router.get("/comments/:videoId/top", async (req: Request, res: Response) => {
  const { videoId } = commentVideoIdParam.parse(req.params);
  const { limit } = topCommentsQuery.parse(req.query);

  // The same request as `client.topComments`, which takes no signal.
  await respond(res, (signal) =>
    client.comments(videoId, { order: "relevance", maxResults: limit, signal })
  );
});

router.get("/comment-replies/:id", async (req: Request, res: Response) => {
  const { id } = commentIdParam.parse(req.params);

  await respond(res, (signal) => client.commentReplies(id, { signal }));
});

export const commentRoutes = router;
