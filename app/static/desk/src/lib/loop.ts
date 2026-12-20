type Progress = { done: boolean; cursor?: string };
/** The results that end the loop: done, or a not-done result the caller's `isTerminal` accepts (a typed refusal, e.g. buildPack's `blocked`). */
export type Final<R> = Exclude<R, { done: false; cursor: string }>;

/**
 * Drives a resumable resolver (runSearch, buildPack) to the end, one call at a time: while a result
 * is `done: false` with a `cursor`, call again with it. The calls go through the serial queue like
 * every other call. Guards against a server that never finishes, and can be cancelled between steps.
 * A not-done result with no cursor ends the loop only if `isTerminal` recognises it; anything else is
 * a malformed response and throws, so a caller never mistakes it for a finished run.
 */
export async function runCursorLoop<R extends Progress>(
  step: (cursor?: string) => Promise<R>,
  onProgress: (r: R) => void,
  opts: { maxSteps?: number; signal?: { cancelled: boolean }; isTerminal?: (r: R) => boolean } = {},
): Promise<Final<R>> {
  const max = opts.maxSteps ?? 500;
  let cursor: string | undefined;
  for (let i = 0; i < max; i++) {
    const r = await step(cursor);
    onProgress(r);
    if (r.done) return r as Final<R>;
    if (typeof r.cursor !== 'string') {
      if (opts.isTerminal?.(r)) return r as Final<R>;
      throw new Error('The server returned an unfinished result with no cursor to continue from; try again.');
    }
    if (opts.signal?.cancelled) throw new Error('Cancelled.');
    cursor = r.cursor;
  }
  throw new Error('Stopped after too many steps; try again.');
}
