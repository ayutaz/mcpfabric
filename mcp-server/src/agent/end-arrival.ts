/**
 * Walls the End's arrival platform in as soon as the player arrives there (see wallEndPlatform), and gets the player
 * out of the dragon's breath on it while no job runs (see escapeEndBreath).
 *
 * The model takes seconds to think after a portal, and the dragon does not wait: on 12-29 (C1 14:39) the player stood
 * 25 seconds on the open platform with no tool running, until the dragon's wings flung it 3.5 blocks east into the
 * void. With the mod's reflexes on, the runtime reads the player every second; on arriving in the End on the platform
 * it starts an `end_wall` job once nothing else holds the body (a script that walked through the portal, a job).
 * After that, on the platform, it looks for the dragon's breath four times a second: a fireball's cloud lands on the
 * player inside the wall too, and takes 4 a second (D1 12-29 19:01, dead in 5 s).
 */
import type { AgentRuntime } from "./runtime.js";
import { breathAt, breathClouds, escapeEndBreath, onEndPlatform, wallEndPlatform } from "./skills.js";

/** How often the watch reads the player (ms). */
const EVERY_MS = 1000;
/** How often it looks for the dragon's breath while the player is on the platform (ms). */
const BREATH_EVERY_MS = 250;
/** After an arrival, how long the watch keeps trying to start the wall while a script or a job holds the body. */
const TRY_MS = 60_000;
/** The least time between two end_breath jobs (ms). */
const BREATH_RETRY_MS = 2000;

export const END_WALL_JOB = "end_wall";
export const END_BREATH_JOB = "end_breath";

/** Starts the watch; returns its stop. */
export function watchEndArrival(rt: AgentRuntime, everyMs = EVERY_MS, breathEveryMs = BREATH_EVERY_MS): () => void {
  let lastDim: string | undefined;
  let arrivedAt: number | undefined;
  let lastLook = 0;
  let onPlatform = false;
  let breathJobAt = 0;
  let busy = false;
  const look = async () => {
    // Every everyMs, and every breathEveryMs while the player was on the platform at the last look.
    if (Date.now() - lastLook < everyMs && !onPlatform) return;
    lastLook = Date.now();
    if (!(await rt.reflexesOn())) return;
    const s = await rt.body.self();
    const dim = s.dimension;
    if (dim && lastDim && dim !== lastDim && /the_end$/.test(dim)) arrivedAt = Date.now();
    if (dim) lastDim = dim;
    onPlatform = onEndPlatform(s);
    if (arrivedAt !== undefined && (Date.now() - arrivedAt > TRY_MS || !/the_end$/.test(dim ?? ""))) arrivedAt = undefined;
    if (!onPlatform || rt.jobs.running()) return;
    if (arrivedAt !== undefined) {
      try {
        rt.jobs.start(END_WALL_JOB, "wall the End's arrival platform in against the dragon's wings (started on arrival)", (ctx) => wallEndPlatform(rt, ctx));
        arrivedAt = undefined;
      } catch {
        // a script holds the body: next time
      }
      return;
    }
    // Not again and again when it could not get out (no blocks): once every BREATH_RETRY_MS.
    if (Date.now() - breathJobAt < BREATH_RETRY_MS || !breathAt(await breathClouds(rt), s)) return;
    try {
      rt.jobs.start(END_BREATH_JOB, "get out of the dragon's breath on the End platform (started when it came down on you)", (ctx) => escapeEndBreath(rt, ctx));
      breathJobAt = Date.now();
    } catch {
      // a script holds the body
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
  }, Math.min(everyMs, breathEveryMs));
  timer.unref?.();
  return () => clearInterval(timer);
}
