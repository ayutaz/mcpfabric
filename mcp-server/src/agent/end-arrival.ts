/**
 * Walls the End's arrival platform in as soon as the player arrives there (see wallEndPlatform), and gets the player
 * out of the dragon's breath on it while no job runs (see escapeEndBreath).
 *
 * The model takes seconds to think after a portal, and the dragon does not wait: on 12-29 (C1 14:39) the player stood
 * 25 seconds on the open platform with no tool running, until the dragon's wings flung it 3.5 blocks east into the
 * void. With the mod's reflexes on, the runtime reads the player four times a second; on arriving in the End on the platform
 * it starts an `end_wall` job once nothing else holds the body (a script that walked through the portal, a job).
 * After that, on the platform, it looks for the dragon's breath as often: a fireball's cloud lands on the
 * player inside the wall too, and takes 4 a second (D1 12-29 19:01, dead in 5 s). Anywhere else in the End too, while
 * no job runs: E1 (12-31 02:11) stood idle on the island while the model thought, and a cloud there killed it in 11 s.
 */
import type { AgentRuntime } from "./runtime.js";
import { breathAt, breathClouds, escapeEndBreath, leaveEndBreath, onEndPlatform, wallEndPlatform } from "./skills.js";

/**
 * How often the watch reads the player (ms). A cloud left on the platform hits as the player comes through the portal
 * and every half second or so after, each hit knocking it toward the edge: in practice (12-29) three hits before it got
 * a block up took it to the platform's edge, so the arrival must be seen at once.
 */
const EVERY_MS = 250;
/** After an arrival, how long the watch keeps trying to start the wall while a script or a job holds the body. */
const TRY_MS = 60_000;
/** The least time between two end_breath jobs (ms). */
const BREATH_RETRY_MS = 2000;

export const END_WALL_JOB = "end_wall";
export const END_BREATH_JOB = "end_breath";

/** Starts the watch; returns its stop. */
export function watchEndArrival(rt: AgentRuntime, everyMs = EVERY_MS): () => void {
  let lastDim: string | undefined;
  let arrivedAt: number | undefined;
  let breathJobAt = 0;
  let busy = false;
  const look = async () => {
    if (!(await rt.reflexesOn())) return;
    const s = await rt.body.self();
    const dim = s.dimension;
    if (dim && lastDim && dim !== lastDim && /the_end$/.test(dim)) arrivedAt = Date.now();
    // Started with the player already on the platform: the MCP server of the next model session, which the arrival
    // itself began (E1 12-30 21:39: a milestone done on arriving, the new session's watch saw no change of dimension,
    // no wall went up, and the dragon knocked the player off a minute later). The wall job ends at once if it stands.
    if (dim && lastDim === undefined && /the_end$/.test(dim) && onEndPlatform(s)) arrivedAt = Date.now();
    if (dim) lastDim = dim;
    const onPlatform = onEndPlatform(s);
    if (arrivedAt !== undefined && (Date.now() - arrivedAt > TRY_MS || !/the_end$/.test(dim ?? ""))) arrivedAt = undefined;
    if (rt.jobs.running()) return;
    if (!onPlatform) {
      // Off the platform in the End, idle: out of a cloud on foot (see leaveEndBreath).
      if (!/the_end$/.test(dim ?? "") || Date.now() - breathJobAt < BREATH_RETRY_MS || !breathAt(await breathClouds(rt), s)) return;
      try {
        rt.jobs.start(END_BREATH_JOB, "get out of the dragon's breath in the End (started when it came down on you)", (ctx) => leaveEndBreath(rt, ctx));
        breathJobAt = Date.now();
      } catch {
        // a script holds the body
      }
      return;
    }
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
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
