import type { Response } from "express";

/**
 * Sends what `load` returns as JSON. When the client disconnects first, the signal
 * aborts, so that `load` stops spending quota, and nothing is sent.
 */
export async function respond<T>(
  res: Response,
  load: (signal: AbortSignal) => Promise<T>
): Promise<void> {
  const controller = new AbortController();
  // Also fires after a normal response, when there is nothing left to abort.
  res.once("close", () => controller.abort());

  const body = await load(controller.signal);
  if (!res.closed) res.json(body);
}
