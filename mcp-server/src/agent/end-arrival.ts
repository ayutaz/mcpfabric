/**
 * Walls the End's arrival platform in as soon as the player arrives there (see wallEndPlatform).
 *
 * The model takes seconds to think after a portal, and the dragon does not wait: on 12-29 (C1 14:39) the player stood
 * 25 seconds on the open platform with no tool running, until the dragon's wings flung it 3.5 blocks east into the
 * void. With the mod's reflexes on, the runtime reads the player every second; on arriving in the End on the platform
 * it starts an `end_wall` job once nothing else holds the body (a script that walked through the portal, a job).
 */
import type { AgentRuntime } from "./runtime.js";
import { onEndPlatform, wallEndPlatform } from "./skills.js";

/** How often the watch reads the player (ms). */
const EVERY_MS = 1000;
/** After an arrival, how long the watch keeps trying to start the wall while a script or a job holds the body. */
const TRY_MS = 60_000;

export const END_WALL_JOB = "end_wall";

/** Starts the watch; returns its stop. */
export function watchEndArrival(rt: AgentRuntime, everyMs = EVERY_MS): () => void {
  let lastDim: string | undefined;
  let arrivedAt: number | undefined;
  let busy = false;
  const look = async () => {
    if (!(await rt.reflexesOn())) return;
    const s = await rt.body.self();
    const dim = s.dimension;
    if (dim && lastDim && dim !== lastDim && /the_end$/.test(dim)) arrivedAt = Date.now();
    if (dim) lastDim = dim;
    if (arrivedAt === undefined) return;
    if (Date.now() - arrivedAt > TRY_MS || !/the_end$/.test(dim ?? "")) {
      arrivedAt = undefined;
      return;
    }
    if (!onEndPlatform(s) || rt.jobs.running()) return;
    try {
      rt.jobs.start(END_WALL_JOB, "wall the End's arrival platform in against the dragon's wings (started on arrival)", (ctx) => wallEndPlatform(rt, ctx));
      arrivedAt = undefined;
    } catch {
      // a script holds the body: next time
    }
  };
  const timer = setInterval(() => {
    if (busy) return;
    busy = true;
    look()
      .catch(() => undefined)
      .finally(() => {
        busy = false;
      });
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
