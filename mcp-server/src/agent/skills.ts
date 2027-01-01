/**
 * Macro skills run as background jobs: long-distance travel, frontier exploration, block collection
 * and recipe-book crafting. Each one loops over bridge primitives with its own feedback checks, so
 * the model issues one call instead of dozens of move/poll/verify round-trips.
 */
import { BridgeError } from "../bridge.js";
import type { BlockProbe, ContainerState, Inventory, NavMoves, NearbyEntity, PlaceAtResult, Recipe, SelfState } from "./body.js";
import {
  canStand,
  compare,
  compilePlan,
  formatState,
  formatVerify,
  isAttachable,
  isPartner,
  itemFor,
  keyOf,
  materials,
  reachability,
  verifyRegion,
  type Cell,
  type Compiled,
  type Plan,
  type Probe,
  type VerifyReport,
} from "./build.js";
import {
  distance,
  fmtDistance,
  fmtItems,
  fmtPos,
  fullId,
  horizontalDistance,
  shortId,
  type Located,
  type Pos,
} from "./format.js";
import { dragonHead, FLAME_REACH, HEAD_OUT, outFromFountain, PERCH_NEAR, SAFE_OUT } from "./dragon.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { Memory } from "./memory.js";
import { poiTitle } from "./observe.js";
import { collectRecipes, formatPlan, plan, type PlanStep } from "./planner.js";
import type { AgentRuntime } from "./runtime.js";
import { REJOIN_TRAIL, routeLength, trailLeg, trailRoute } from "./trail.js";
import { chunkOf, isWaterBiome } from "./worldmap.js";

/** Eye height of a standing player and vanilla survival block reach. */
const EYE = 1.62;
const REACH = 4.5;
/** Horizontal length of one navigation segment; the A* walker has a bounded node budget. */
const SEGMENT = 40;
/** Blocks down (and as many across) a descent waypoint goes toward a target far below. */
const DESCENT = 8;

export const eyeOf = (s: Pos): Pos => ({ x: s.x, y: s.y + EYE, z: s.z });
export const centerOf = (b: Pos): Pos => ({ x: b.x + 0.5, y: b.y + 0.5, z: b.z + 0.5 });
const posKey = (p: Pos) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;

/**
 * Real-time length of one game tick relative to vanilla: 1 at 20 tps; 1/3 when a test rig runs the game at
 * 60 tps (`/tick rate`, MCPFABRIC_TICK_RATE). Timers that stand for game ticks (attack cooldowns) scale by it.
 */
export const TICK_SCALE = 20 / Math.max(1, Number(process.env.MCPFABRIC_TICK_RATE) || 20);

export function isNotFound(err: unknown): boolean {
  return err instanceof BridgeError && err.code === "not_found";
}

/** Poll `check` every 200 ms until it returns true or `timeoutMs` passes. */
export async function waitFor(ctx: JobContext, check: () => Promise<boolean>, timeoutMs: number, everyMs = 200): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await ctx.sleep(everyMs);
  }
  return check();
}

/**
 * Low on health with a monster at arm's length: dig in at once with the client's shelter reflex (three blocks down,
 * the top sealed) and wait there until the monster has gone. 20 deaths to wither skeletons on 12-13 and 12-14: eight
 * came seconds after a job ended "stopped for safety" (fight, blaze_stand) with the skeleton beside the player, and
 * most others while the model looked around after one. "" when nothing is close or the reflex is off.
 */
export async function digInFromMobs(rt: AgentRuntime, ctx: JobContext): Promise<string> {
  const close = (await rt.body.entities(8, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => !/ghast/.test(m.type)).sort((a, b) => a.distance - b.distance);
  if (!close.length) return "";
  const before = await rt.body.self();
  const r = (await rt.body.shelter().catch(() => ({ result: "error" }))).result;
  if (r !== "armed" && r !== "running") return "";
  const what = `a ${shortId(close[0]!.type)} ${Math.round(close[0]!.distance)} blocks off`;
  const held = await waitFor(ctx, async () => (await rt.body.self()).reflex === "shelter_hold", 25_000, 500);
  const sealed = await rt.body.self();
  if (!held) return `with ${what} the shelter reflex could not dig in here (${sealed.reflexShelterResult ?? sealed.reflex ?? "ended"})`;
  ctx.log(`health ${before.health.toFixed(0)} with ${what}: dug in at ${fmtPos(sealed)} and sealed the top`);
  const gone = await waitFor(ctx, async () => !(await rt.body.self()).reflex, 90_000, 1000);
  const now = await rt.body.self();
  return `with ${what} the shelter reflex dug you in at ${fmtPos(sealed)} and sealed it (health ${before.health.toFixed(0)} → ${now.health.toFixed(0)}${gone ? "" : ", still holding there"}); eat to full, then dig_up and go on`;
}

/** Monsters a spawner keeps sending that hit for one: the shelter reflex's "monster close" never clears for them. */
const PESTS = /^minecraft:(silverfish|endermite)$/;

/**
 * A job started while the client's shelter reflex holds the player in its hole with only silverfish (or endermites)
 * about, at good health: end the reflex first. It holds until dawn "once no monster is close", and by an end portal
 * room's silverfish spawner one always is: B1 (12-28 19:57 and 20:03-20:11+) respawned there from the End, was dug in
 * and held past dawn with 7 silverfish within 16 blocks, and every travel_to was refused (reflex_shelter).
 */
export async function leavePestShelter(rt: AgentRuntime, ctx: JobContext): Promise<void> {
  const s = await rt.body.self().catch(() => undefined);
  if (!s?.reflex?.startsWith("shelter_") || s.health < 16) return;
  const near = await rt.body.entities(16, ["hostile"]).catch(() => [] as NearbyEntity[]);
  if (near.length === 0 || !near.every((m) => PESTS.test(m.type))) return;
  const r = await rt.body.shelterEnd().catch(() => ({ result: "error" }));
  ctx.log(`the shelter reflex (${s.reflex}) kept holding with only ${shortId(near[0]!.type)} about (${near.length}), at health ${s.health.toFixed(0)}: ended it (${r.result})`);
}

/** Stop the job when health is low: the model should retreat or heal instead of pressing on. */
export async function vitals(rt: AgentRuntime, minHealth: number): Promise<SelfState> {
  const s = await rt.body.self();
  if (s.health <= minHealth && !(await starvedButSafe(rt, s))) {
    throw new JobFailure(`stopped for safety: health ${s.health.toFixed(0)}/${s.maxHealth.toFixed(0)} (limit ${minHealth}) — retreat, eat or heal first`);
  }
  return s;
}

/**
 * Low on health with nothing to eat and no hostile mob near: health does not come back without food (it needs a
 * nearly full hunger bar), so stopping every job for safety leaves the player stuck for good. On 12-12 health sat at 5
 * with no food for a quarter of an hour, every travel_to, dig_up and hunt stopped at once, and the model walked by
 * hand with no safety at all. Let the jobs go on (a hostile in sight stops them again).
 */
async function starvedButSafe(rt: AgentRuntime, s: SelfState): Promise<boolean> {
  if (s.health <= 2 || s.food >= 18) return false;
  const inv = await rt.body.inventory();
  if ([...inv.hotbar, ...inv.main].some((i) => FIGHT_FOODS.includes(i.id))) return false;
  return !(await rt.body.entities(16, ["hostile"])).some((m) => !PROVOKABLE.test(m.type));
}

/**
 * Mobs that stay peaceful until provoked: one hit turns a zombified piglin's whole group (or a piglin's)
 * on the player, and an enderman only attacks once it is looked at or hit. The client's guard reflex
 * already leaves them alone; fight and the job guard do the same unless they are named in `types`.
 */
export const PROVOKABLE = /^minecraft:(zombified_piglin|piglin|enderman)$/;
/** The provokable mobs that come as a group: never hit one on the way. */
const PIGLINS = /^minecraft:(zombified_piglin|piglin)$/;

/** Melee mobs that a travel_to should not walk on past (see waitNavigation's stopForPacks). */
const HARD_HITTERS = /^minecraft:(wither_skeleton|piglin_brute|vindicator|ravager|warden)$/;
/** Health at which a walk in the Nether with blazes in range stops (three fireballs take 15). */
const BLAZE_STOP_HEALTH = 14;
/** This many blazes within BLAZE_CROWD_R blocks stop a walk in the Nether at any health: wall in there. */
const BLAZE_CROWD = 4;
const BLAZE_CROWD_R = 16;
/** A player this close to the middle of a blaze crowd (blocks) walks out of it whichever way its walk goes. */
const BLAZE_MIDDLE = 3;

/**
 * Self-defence reflex for jobs: hit a hostile mob in melee range (never a creeper — hitting one
 * does not stop the fuse — and never a mob that is peaceful until provoked, see PROVOKABLE).
 * Mobs otherwise push the bot around until navigation gives up.
 */
export class Guard {
  private last = 0;

  constructor(
    private readonly rt: AgentRuntime,
    private readonly ctx: JobContext,
  ) {}

  /** Attack once if something hostile is close; returns whether it did. Rate-limited to the attack cooldown. */
  async check(): Promise<boolean> {
    if (Date.now() - this.last < 650 * TICK_SCALE) return false;
    this.last = Date.now();
    let mobs: NearbyEntity[];
    try {
      mobs = await this.rt.body.entities(5, ["hostile"]);
    } catch {
      return false; // perception unavailable (older mod): no reflex
    }
    const target = mobs.find((m) => m.distance <= 3.2 && !/creeper/.test(m.type) && !PROVOKABLE.test(m.type));
    if (!target) return false;
    try {
      if ((await this.rt.body.attack(target.uuid)).ok === false) return false; // out of reach
    } catch {
      return false;
    }
    this.ctx.log(`hit ${shortId(target.type)} @ ${fmtPos(target)}`);
    return true;
  }
}

/** waitNavigation stopped next to melee mobs that hit hard: their ids, for a fight. */
export class PackStop extends JobFailure {
  constructor(message: string, readonly types: string[]) {
    super(message);
  }
}

/**
 * Wait for the active navigation to end. Returns its final state, or `stuck` / `timeout`. With `handoff`, returns
 * `handoff` while the walk is still going once it is that close to its target, so the caller can start the next leg
 * before the walker stops (the walker lets go of every key at the end of a path, and sprinting starts over). With
 * `digStepMs`, one dig or pillar step that takes longer than that is `stuck` (else only the walker's 45 s step limit
 * ends it).
 */
export async function waitNavigation(rt: AgentRuntime, ctx: JobContext, timeoutMs: number, opts: { stopForPacks?: boolean; awayFrom?: Pos; goal?: Pos; handoff?: number; digStepMs?: number; breath?: boolean } = {}): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  const guard = new Guard(rt, ctx);
  let best = Infinity;
  let remaining = Infinity;
  let lastProgress = Date.now();
  let stepNodes: number | undefined;
  let stepAt = Date.now();
  let looked = 0;
  let breathLooked = 0;
  let inCloud: { uuid: string; d: number } | undefined;
  for (;;) {
    await ctx.sleep(250);
    // In the End, the dragon's breath at the feet or up to three blocks over them (a pillar step's jump takes the
    // head that high): stop short of it. In practice on E1's world (12-30) the walker pillared up from the bridge
    // into a cloud on its climb, was knocked back down to the bridge, and climbed into it again until it died.
    if (opts.breath && Date.now() - breathLooked >= 250) {
      breathLooked = Date.now();
      const clouds = await breathClouds(rt);
      if (clouds.length) {
        const me = await rt.body.self().catch(() => undefined);
        // Not when the player is in one already: stopping there leaves it standing in the cloud (E1 12-31 01:21 and
        // 01:26: a cloud came down on the player on the island and the walk stood in it until it died); walk on.
        if (me && !breathAt(clouds, me, 0) && [0, 1, 2, 3].some((k) => breathAt(clouds, { ...me, y: me.y + k }))) {
          await rt.body.navStop();
          return "breath";
        }
        // In one off the platform's level with the walk getting no further from its middle in a look (the way leads
        // past it): stop, and the wait runs out of it the nearest way (LC1, practice 2027-01-01 17:11: the walk to a
        // cage's column went on through a cloud, 20 → 5 in 5 s, and the player died 2 s later).
        const inIt = me ? breathAt(clouds, me, 0) : undefined;
        if (me && inIt && Math.abs(Math.floor(me.y + 0.01) - (END_PLATFORM.y + 1)) > PLATFORM_RISE_MAX) {
          const d = horizontalDistance(me, inIt);
          if (inCloud && inCloud.uuid === inIt.uuid && d <= inCloud.d + 0.3) {
            await rt.body.navStop();
            return "breath";
          }
          inCloud = { uuid: inIt.uuid, d };
        } else inCloud = undefined;
      } else inCloud = undefined;
    }
    if (opts.stopForPacks && Date.now() - looked >= 1000) {
      looked = Date.now();
      // Walking on past melee mobs that hit hard only hands them free hits: D1 (12-13) walked a travel_to through
      // three wither skeletons in a fortress three times, swinging once in passing, and died on arrival each time
      // (health 14 to 0 in six seconds). Stop and say so; fight is what deals with them.
      const near = await rt.body.entities(5, ["hostile"]).catch(() => [] as NearbyEntity[]);
      const pack = near.filter((m) => m.distance <= 4 && HARD_HITTERS.test(m.type));
      if (pack.length) {
        await rt.body.navStop();
        const names = [...new Set(pack.map((m) => shortId(m.type)))];
        throw new PackStop(`stopped: ${pack.length} ${names.join("/")} within 4 blocks at ${fmtPos(pack[0]!)} — fight with types ${JSON.stringify(names)} (or back off the way you came) before walking on`, [...new Set(pack.map((m) => m.type))]);
      }
      // Walking on under blaze fire: R2 died three times in a fortress on 12-13/12-14, each time walking across the
      // open with blazes shooting (03:32: a 9 s travel_to toward them, then health 7, fireballed). Hurt with
      // blazes about, stop and wall in where the player is.
      const me = await rt.body.self().catch(() => undefined);
      if (me && /the_nether$/.test(me.dimension)) {
        const blazes = (await rt.body.entities(20, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => /blaze$/.test(m.type));
        // Not while walking away from them (D3 12-17 00:33 backed out of 28 at health 11 and was stopped among them).
        if (blazes.length && me.health <= BLAZE_STOP_HEALTH && opts.awayFrom === undefined) {
          await rt.body.navStop();
          throw new JobFailure(`stopped: health ${me.health.toFixed(0)} with ${blazes.length} blaze${blazes.length > 1 ? "s" : ""} shooting (nearest at ${fmtPos(blazes[0]!)}) — do not walk on in the open: blaze_stand right here walls you in (eat inside it), or go back the way you came`);
        }
        // Into a crowd of them, whatever the health: D4 (12-16) walked on toward a stand beside a cage with 18
        // blazes about, stopped at health 13 right by the cage, and burned while the walls went in.
        const close = blazes.filter((m) => m.distance <= BLAZE_CROWD_R);
        // Walking away from them is what this stop would say to do (R2 12-17 00:03 backed out of 48 about the cage
        // and was stopped by 35 of them, walled in there and burned).
        // So is a walk whose end lies away from the crowd, or out from its middle: a3-pearls-drill@PA3 (2027-01-01)
        // started the pearls at the spawner among 12 blazes, and its travel_to toward the portal was stopped on the
        // spot; the model then held fights against the blazes for 8 minutes before walking off.
        let leaving = opts.awayFrom !== undefined;
        if (!leaving && opts.goal && close.length >= BLAZE_CROWD) {
          const cx = close.reduce((a, m) => a + m.x, 0) / close.length;
          const cz = close.reduce((a, m) => a + m.z, 0) / close.length;
          const inMiddle = Math.hypot(cx - me.x, cz - me.z) < BLAZE_MIDDLE;
          const away = (opts.goal.x - me.x) * (cx - me.x) + (opts.goal.z - me.z) * (cz - me.z) <= 0;
          leaving = (inMiddle && horizontalDistance(me, opts.goal) > BLAZE_CROWD_R) || away;
        }
        if (close.length >= BLAZE_CROWD && !leaving) {
          await rt.body.navStop();
          throw new JobFailure(`stopped: ${close.length} blazes within ${BLAZE_CROWD_R} blocks (nearest at ${fmtPos(close[0]!)}) — do not walk on into them: blaze_stand right here walls you in, and they come to its opening`);
        }
      }
      // Pillagers: the overworld's top killer of R2 (7 deaths, three of them in the last day). On 12-14 (04:05) a
      // travel_to went on past two of them from health 12 to 9, and the heal that followed died under their arrows.
      if (me && me.health <= BLAZE_STOP_HEALTH && !/the_nether$/.test(me.dimension)) {
        const raiders = (await rt.body.entities(16, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => RAIDER.test(m.type));
        if (raiders.length) {
          await rt.body.navStop();
          throw new JobFailure(`stopped: health ${me.health.toFixed(0)} with ${raiders.length} ${shortId(raiders[0]!.type)}${raiders.length > 1 ? "s" : ""} shooting (nearest at ${fmtPos(raiders[0]!)}) — do not walk on in their sight: go back the way you came out of their line of sight (behind a hill, or dig down two blocks and wall in), eat, then go around them`);
        }
      }
    }
    if (await guard.check()) lastProgress = Date.now(); // fighting back is not being stuck
    const st = await rt.body.navStatus();
    if (!st.active) return st.state;
    if (opts.handoff !== undefined && st.distance !== undefined && st.distance <= opts.handoff) return "handoff";
    if (st.remainingNodes !== stepNodes) {
      stepNodes = st.remainingNodes;
      stepAt = Date.now();
    } else if (opts.digStepMs !== undefined && (st.move === "dig" || st.move === "pillar") && Date.now() - stepAt > opts.digStepMs) {
      await rt.body.navStop();
      return "stuck";
    }
    // A finished step is progress even on a detour; digging and pillaring are bounded by the walker itself.
    if ((st.remainingNodes !== undefined && st.remainingNodes < remaining) || st.move === "dig" || st.move === "pillar") {
      remaining = Math.min(remaining, st.remainingNodes ?? remaining);
      lastProgress = Date.now();
    }
    if (st.distance !== undefined) {
      if (st.distance < best - 0.3) {
        best = st.distance;
        lastProgress = Date.now();
      } else if (Date.now() - lastProgress > 8000) {
        await rt.body.navStop();
        return "stuck";
      }
    }
    if (Date.now() > deadline) {
      await rt.body.navStop();
      return "timeout";
    }
  }
}

// ----- travel -----------------------------------------------------------------------------------

interface Waypoint {
  pos: Pos;
  reach: number;
}

/**
 * Candidate next waypoints from `self` toward `target`: straight ahead first, then fanned out to
 * either side and shorter, so an obstacle or cliff in the direct line gets routed around.
 * Waypoints snap to the centre of a known chunk, whose measured surface height the walker can use.
 */
function waypoints(rt: AgentRuntime, world: string, self: SelfState, target: Pos, reach: number): Waypoint[] {
  const dx = target.x - self.x;
  const dz = target.z - self.z;
  const h = Math.hypot(dx, dz);
  const out: Waypoint[] = [];
  // Far below and nearly underneath: go down a staircase, DESCENT blocks down and across at a time. The walker
  // finds no path 40-odd blocks straight down in one go (12-12: travel_to a furnace at y 15 from y 61, three
  // blocks to the side, failed "no route" twice).
  const drop = self.y - target.y;
  if (drop > DESCENT && h <= 24) {
    const [ux0, uz0] = h >= 1 ? [dx / h, dz / h] : [1, 0];
    for (const deg of [0, 90, -90, 180]) {
      const a = (deg * Math.PI) / 180;
      const rx = ux0 * Math.cos(a) - uz0 * Math.sin(a);
      const rz = ux0 * Math.sin(a) + uz0 * Math.cos(a);
      out.push({ pos: { x: Math.floor(self.x + rx * DESCENT), y: Math.floor(self.y) - DESCENT, z: Math.floor(self.z + rz * DESCENT) }, reach: 2 });
    }
  }
  // Far above and nearly overhead: go up DESCENT blocks at a time, within a few blocks of this column. A staircase
  // that travel_to dug down spirals within STAIR_RADIUS of the target's column, and the walker finds its steps
  // back up only in short hops: on 12-13 R2 respawned at its bed by the portal at y -52 and travel_to the surface
  // right above failed "no route" in one second, while the staircase it had come down by was right there.
  const climb = target.y - self.y;
  if (climb > DESCENT && h <= 24) {
    const x0 = Math.floor(self.x);
    const z0 = Math.floor(self.z);
    for (const up of [DESCENT, DESCENT / 2]) {
      for (const [ox, oz] of [[0, 0], [3, 0], [-3, 0], [0, 3], [0, -3], [2, 2], [-2, 2], [2, -2], [-2, -2]] as const) {
        if (up !== DESCENT && (ox !== 0 || oz !== 0) && Math.abs(ox) + Math.abs(oz) > 3) continue;
        out.push({ pos: { x: x0 + ox, y: Math.floor(self.y) + up, z: z0 + oz }, reach: 2 });
      }
    }
    return out;
  }
  if (h <= SEGMENT) out.push({ pos: target, reach });
  if (h < 1) return out;
  const ux = dx / h;
  const uz = dz / h;
  const lengths = h <= SEGMENT ? [h * 0.6] : [SEGMENT, SEGMENT * 0.5];
  const seen = new Set(out.map((w) => posKey(w.pos)));
  // Standing on the Overworld's surface (not in a cave or a valley under it), the measured surface of the chunk ahead
  // is where the feet go, however high: at the player's own height a waypoint over a valley hangs in the air and one
  // toward a hill sits inside it, and the walker finds no path to either (a 1500-block test walk, 12-28, ended "no
  // route" on a hillside at y 93 with the land ahead at y 66 to 71, every waypoint at y 93).
  const here = chunkOf(self);
  const hereY = rt.map.get(world, self.dimension, here.cx, here.cz)?.y;
  const onSurface = self.dimension === "minecraft:overworld" && hereY != null && self.y >= hereY - 4;
  for (const len of lengths) {
    for (const deg of [0, 35, -35, 70, -70]) {
      const a = (deg * Math.PI) / 180;
      const rx = ux * Math.cos(a) - uz * Math.sin(a);
      const rz = ux * Math.sin(a) + uz * Math.cos(a);
      const px = self.x + rx * len;
      const pz = self.z + rz * len;
      const { cx, cz } = chunkOf({ x: px, z: pz });
      const chunk = rt.map.get(world, self.dimension, cx, cz);
      // Snap to the chunk centre at its measured surface — but from a cave or a valley only near the current height:
      // the surface far above is not a walkable goal from there.
      const snap = chunk?.y != null && (onSurface || Math.abs(chunk.y - self.y) <= 6);
      let pos: Pos = { x: Math.floor(px), y: snap ? chunk!.y! : Math.floor(self.y), z: Math.floor(pz) };
      if (snap) {
        const centre = { x: cx * 16 + 8, y: chunk!.y!, z: cz * 16 + 8 };
        // Snapping must still make progress toward the target.
        if (horizontalDistance(centre, target) < h - 4) pos = centre;
      }
      const key = posKey(pos);
      if (seen.has(key) || horizontalDistance(pos, target) >= h - 2) continue;
      seen.add(key);
      out.push({ pos, reach: snap ? 4 : 6 });
    }
  }
  return out.slice(0, 10);
}

export interface TravelOptions extends NavMoves {
  reach?: number;
  sprint?: boolean;
  minHealth?: number;
  /** A long walk to the surface that starts underground climbs out first (the travel_to tool; jobs moving about a mine do not). */
  climbFirst?: boolean;
  /** Walking away from here (a crowded blaze spawner): a crowd of blazes about does not stop the walk. */
  awayFrom?: Pos;
  /**
   * The target's height is a guess (travel_to without y): it follows the map's measured surface there once the map
   * knows it, and the walk has arrived on getting within reach on the level (or within SURFACE_NEAR when no path
   * leads closer, as over water).
   */
  surface?: boolean;
  /**
   * In the End, stop short of the dragon's breath on the way and wait for it to go (default on). Off for jobs that
   * keep out of it themselves between their walks (bed_bomb).
   */
  breathStop?: boolean;
  /**
   * Give up (JobFailure) when the way left has not shrunk by TRAVEL_STALL_GAIN blocks in this many seconds. Off unless
   * set: a hunt's search legs set it (a3-speed@SPH1, 2027-01-01: a 192-block leg walked back and forth by a shore at
   * 84 to 86 blocks from its end for seven minutes, until the model cancelled the hunt).
   */
  stallSeconds?: number;
}

/** Blocks the way left must shrink by to count as getting on (TravelOptions.stallSeconds). */
const TRAVEL_STALL_GAIN = 6;
/** How many times one travel walks back onto the way walked before after straying off it. */
const TRAIL_REJOINS = 3;
/** How many times one travel digs down where the way walked before goes straight down. */
const TRAIL_DESCENTS = 3;

/** The walker's move flags, all on unless the caller turned one off. */
function navMoves(opts: NavMoves): Required<NavMoves> {
  return { allowDig: opts.allowDig ?? true, allowPillar: opts.allowPillar ?? true, allowSwim: opts.allowSwim ?? true };
}

/** Why no route was found, naming the moves that were not allowed. */
function noRouteHint(moves: Required<NavMoves>): string {
  const off = [!moves.allowDig && "digging", !moves.allowSwim && "swimming", !moves.allowPillar && "pillaring"].filter(Boolean);
  return off.length > 0
    ? `${off.join(", ")} not allowed — allow ${off.length > 1 ? "them" : "it"}, pick another route or clear the way`
    : "even digging, swimming and pillaring (needs cobblestone/dirt in the hotbar) found no way — pick another route; never walk on blind with set_movement (a ledge or a tree top drops you to your death): to go down, dig a staircase (one block ahead and one down at a time; never the block under you over a drop)";
}

/**
 * Sneak to the middle of the cell the player stands in (sneaking keeps it off any edge). Returns whether it was off
 * the middle. The walker's pillar step lets the player stand up to 0.3 off the middle, and then the 0.6-wide body
 * reaches into the next column: PA1 (2027-01-01 10:20) stood 0.22 off it on a ledge under soul soil two blocks over
 * that next column, its jumps rose 0.2 blocks, and every pillar step failed for 9 minutes.
 */
export async function centreInCell(rt: AgentRuntime, ctx: JobContext): Promise<boolean> {
  const first = await rt.body.self();
  const mid = { x: Math.floor(first.x) + 0.5, z: Math.floor(first.z) + 0.5 };
  let off = false;
  for (let i = 0; i < 6; i++) {
    const s = await rt.body.self();
    const d = Math.hypot(mid.x - s.x, mid.z - s.z);
    if (d <= 0.12) break;
    off = true;
    await rt.body.lookAt({ x: mid.x, y: s.y + 1.62, z: mid.z }).catch(() => undefined);
    try {
      await rt.body.setMovement({ forward: true, sneak: true });
      await ctx.sleep(Math.min(400, Math.max(60, d * 600)));
    } finally {
      await rt.body.stopMovement().catch(() => undefined);
    }
    await ctx.sleep(150);
  }
  return off;
}

/** Walk to `target` in segments, re-planning around obstacles. */
/**
 * Walks longer than this (blocks, level) that start underground climb out first. 64 at first; on 12-12 a walk of 25
 * blocks from y 43 up to the surface went through a cave, past a zombie and a skeleton, and the player died.
 */
const CLIMB_FIRST = 16;
/** Walks longer than this (blocks, level) sprint unless the caller says not to. */
const SPRINT_FROM = 48;
/** A walk in the Nether longer than this goes back along the trail when there is one. */
const TRAIL_FROM = 32;
/**
 * On a long walk, one dig or pillar step that takes longer than this ends the leg, and the next is planned from there.
 * A 1500-block test walk (12-28) jumped in place for the walker's whole 45 s step limit on one dig step up a hillside;
 * with a pickaxe a step takes a second or two.
 */
const DIG_STEP_MS = 15_000;
/** A walk to a guessed height (TravelOptions.surface) that finds no path closer has arrived within this (level). */
const SURFACE_NEAR = 12;
/** Legs between looks around (observe, 6 chunks out) that tell later waypoints the height of the land ahead. */
const OBSERVE_EVERY = 2;
/** A leg hands over to the next this many blocks before its waypoint's reach (a sprint covers 1.4 blocks a poll). */
const HANDOFF = 4;
/** Beyond this (blocks, level) a walk that starts underground climbs out even toward a target deep down. */
const CLIMB_FAR = 96;
/** How far to the side of the target travel_to's staircase down may wander (it spirals around the column). */
const STAIR_RADIUS = 3;
/** Blocks dug straight down at a time, and how many times, when no path leads off the spot the player stands on. */
const DIG_DOWN_STEP = 4;
const DIG_DOWN_ROUNDS = 8;

/**
 * Break the block under the feet and drop onto the next, up to `max` times, only while the landing is at most three
 * blocks down and not a fluid, and no water or lava lies beside the cells the player drops through (it would flow in
 * on the player: the walker never digs a block touching a fluid either). Returns how many blocks it went down.
 */
export async function digDownHere(rt: AgentRuntime, ctx: JobContext, max: number): Promise<number> {
  const y0 = Math.floor((await rt.body.self()).y);
  const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;
  for (let n = 0; n < max; n++) {
    ctx.checkpoint();
    const me = await rt.body.self();
    const x = Math.floor(me.x);
    const y = Math.floor(me.y);
    const z = Math.floor(me.z);
    const below = [1, 2, 3, 4].map((d) => ({ x, y: y - d, z }));
    // Beside the cells it may drop through (y-1 to y-3): read with the column, used once the landing is known.
    const beside = [1, 2, 3].flatMap((d) => SIDES.map(([sx, sz]) => ({ x: x + sx, y: y - d, z: z + sz })));
    const all = await rt.body.blocks([...below, ...beside], { tool: true });
    const bs = all.slice(0, below.length);
    const under = bs[0]!;
    if (!under.loaded || under.air || (under.height ?? 1) === 0 || (under.hardness ?? 0) < 0 || /water|lava/.test(under.id ?? "")) break;
    const land = bs.slice(1).findIndex((b) => !b.air && (b.height ?? 1) > 0);
    if (land < 0 || !bs[land + 1]!.loaded || /water|lava|magma|powder_snow|fire/.test(bs[land + 1]!.id ?? "")) break;
    // The cells passed: y-1 down to the feet's cell on landing (land 0: y-1 only).
    const fluid = all.slice(below.length, below.length + SIDES.length * (land + 1)).find((b) => /water|lava/.test(b.id ?? ""));
    if (fluid) {
      ctx.log(`not digging down at ${x} ${y} ${z}: ${(fluid.id ?? "").replace("minecraft:", "")} beside the way down at ${fluid.x} ${fluid.y} ${fluid.z}`);
      break;
    }
    if (under.bestSlot !== undefined) await rt.body.selectHotbar(under.bestSlot).catch(() => undefined);
    await rt.body.lookAt(centerOf(below[0]!)).catch(() => undefined);
    await rt.body.breakBlock(below[0]!).catch(() => undefined);
    const fell = await waitFor(ctx, async () => Math.floor((await rt.body.self()).y) < y, Math.min(30_000, 3000 + (under.hardness ?? 1) * 6000));
    if (!fell) {
      await rt.body.stopBreaking().catch(() => undefined);
      break;
    }
  }
  return y0 - Math.floor((await rt.body.self()).y);
}

/** The obsidian platform the End portal puts a player on (5x5 at y 48 round 100 0), off the main island. */
export const END_PLATFORM = { x: 100, y: 48, z: 0 };
export function onEndPlatform(s: SelfState): boolean {
  // Up to two blocks over its floor: the breath guard stands the player on blocks there (see dodgeBreath).
  const up = s.y - (END_PLATFORM.y + 1);
  return /the_end$/.test(s.dimension ?? "") && Math.abs(Math.floor(s.x) - END_PLATFORM.x) <= 3 && Math.abs(Math.floor(s.z) - END_PLATFORM.z) <= 3 && up >= -1.5 && up <= 2.5;
}
/** Blocks a bridge from the platform may take before it gives up. */
const PLATFORM_BRIDGE_MAX = 40;
/** Blocks kept back for the bridge when the platform's wall is built two high (the island is 7 off on our seed). */
const PLATFORM_BRIDGE_RESERVE = 16;
/** The dragon closer than this (blocks, level) keeps the player inside the platform's wall. */
const DRAGON_NEAR = 40;
/** The longest wait inside the wall for the dragon to fly off, before the bridge goes on anyway. */
const DRAGON_WAIT_MS = 45_000;
/** Times a hit on the bridge sends the player back inside the wall. */
const BRIDGE_RETREATS = 2;

/** The cells on the platform's edge at height y (16), where its wall stands; the 3x3 inside is left free. */
function platformRing(y: number): Pos[] {
  const cells: Pos[] = [];
  for (let x = END_PLATFORM.x - 2; x <= END_PLATFORM.x + 2; x++) {
    for (let z = END_PLATFORM.z - 2; z <= END_PLATFORM.z + 2; z++) {
      if (Math.abs(x - END_PLATFORM.x) === 2 || Math.abs(z - END_PLATFORM.z) === 2) cells.push({ x, y, z });
    }
  }
  return cells;
}

/** The platform's middle, where the player stands inside the wall. */
const PLATFORM_MIDDLE = { x: END_PLATFORM.x + 0.5, y: END_PLATFORM.y + 1, z: END_PLATFORM.z + 0.5 };

/** walkOnPlatform that stops at once when the dragon's breath is at the feet: true then. */
async function walkWatchingBreath(rt: AgentRuntime, ctx: JobContext, to: Pos): Promise<boolean> {
  if (breathAt(await breathClouds(rt), await rt.body.self())) return true;
  await rt.body.pathTo(to, { reachRadius: 0.4, timeoutSeconds: 8, allowDig: false, allowPillar: false, allowSwim: false }).catch(() => undefined);
  const t0 = Date.now();
  try {
    while (Date.now() - t0 < 10_000) {
      ctx.checkpoint();
      const [st, me, clouds] = await Promise.all([rt.body.navStatus(), rt.body.self(), breathClouds(rt)]);
      if (breathAt(clouds, me)) return true;
      if (!st.active) return false;
      await ctx.sleep(100);
    }
    return false;
  } finally {
    await rt.body.navStop().catch(() => undefined);
  }
}

async function walkOnPlatform(rt: AgentRuntime, ctx: JobContext, to: Pos): Promise<void> {
  await rt.body.pathTo(to, { reachRadius: 0.4, timeoutSeconds: 8, allowDig: false, allowPillar: false, allowSwim: false }).catch(() => undefined);
  await waitNavigation(rt, ctx, 10_000);
}

function pillarStack(inv: { hotbar: { id: string; count: number }[]; main: { id: string; count: number }[] }): { id: string; count: number } | undefined {
  return [...inv.hotbar, ...inv.main].filter((b) => PILLAR_BLOCK.test(b.id)).sort((a, b) => b.count - a.count)[0];
}

/**
 * A pillar block in the main hand, and its id: the one held, else the hotbar's biggest stack, else one brought from the
 * main inventory. In practice (12-29) holdItem of the biggest stack (cobbled deepslate, in the main inventory) left the
 * cobblestone the walker's pillar step had taken in hand, and every block of the wall failed (NO_CLICK_GIVES_THAT_STATE).
 */
async function pillarInHand(rt: AgentRuntime): Promise<string | undefined> {
  const inv = await rt.body.inventory();
  const held = inv.hotbar.find((b) => b.slot === inv.selectedSlot);
  if (held && PILLAR_BLOCK.test(held.id)) return held.id;
  const hot = inv.hotbar.filter((b) => PILLAR_BLOCK.test(b.id)).sort((a, b) => b.count - a.count)[0];
  if (hot) {
    await rt.body.selectHotbar(hot.slot);
    return hot.id;
  }
  const stack = pillarStack(inv);
  if (!stack) return undefined;
  await holdItem(rt, stack.id);
  const now = await rt.body.inventory();
  const inHand = now.hotbar.find((b) => b.slot === now.selectedSlot);
  return inHand && PILLAR_BLOCK.test(inHand.id) ? inHand.id : undefined;
}

/**
 * Put a pillar block at `cell`, taken in hand first, and again after the client's eat reflex has eaten: hurt to 14 it
 * takes food in hand between the two calls, and the bridge stopped on "The main hand holds no block" (practice 12-29).
 */
async function placePillar(rt: AgentRuntime, ctx: JobContext, cell: Pos): Promise<{ result: string; reachable?: string[]; block?: string }> {
  let r: { result: string; reachable?: string[]; block?: string } = { result: "no pillar blocks" };
  for (let k = 0; k < 3; k++) {
    const block = await pillarInHand(rt);
    if (!block) return { result: "no pillar blocks" };
    r = { ...(await rt.body.placeAt(cell, block).catch((err: Error) => ({ result: err.message }))), block };
    // "Pass[...]": the click came while the reflex ate (an item in use), and did nothing.
    if (!/main hand holds no block|^pass/i.test(r.result)) return r;
    await waitFor(ctx, async () => !(await rt.body.self()).reflex?.startsWith("survival_eat"), 3000, 100);
  }
  return r;
}

/** How far (blocks) the platform's guard looks for the dragon's breath, and the margin round a cloud's radius. */
const PLATFORM_BREATH_SEEN = 16;
const PLATFORM_BREATH_EDGE = 0.6;
/**
 * A breath cloud grows to this radius (a dragon fireball's, 3 to 7 over its 30 s), and a run out of one goes this far
 * past it: E4 (2027-01-02 03:24) ran out of one at its radius then (3), stood there and was hit on, 10 to 0.
 */
export const CLOUD_MAX_R = 7;
export const CLOUD_CLEAR = 2;
/** How far from a cloud's middle a run out of it goes: past the radius it will grow to. */
export const clearOf = (c: { radius?: number }): number => Math.max(c.radius ?? 3, CLOUD_MAX_R) + CLOUD_CLEAR;
/**
 * After a run out of the breath, a wait moves on at least this often (ms), for this long after the run: the dragon
 * aims its fireballs where the player stands, and E4 (03:24) and WB3 (2027-01-02 03:57) were hit on where they stood.
 */
export const STILL_MAX_MS = 3000;
export const KEEP_MOVING_MS = 20_000;
/**
 * Feet at most this many blocks over the platform's floor level when going up out of the breath. A cloud at the feet
 * also reaches the level under them (its 0.5 against a body 1.8 high), so a second fireball's cloud while the player
 * stands over the first can only be got out of by going higher (practice 12-29: two clouds 20 s apart, the dragon's
 * on top of the one put there).
 */
const PLATFORM_RISE_MAX = 3;
/** The longest wait for a breath cloud to go from the platform's level before the bridge goes on (a fireball's lasts 30 s). */
const BREATH_WAIT_MS = 35_000;

/** The clouds of the dragon's breath (area effect clouds) within PLATFORM_BREATH_SEEN of the player. */
export async function breathClouds(rt: AgentRuntime): Promise<NearbyEntity[]> {
  return (await rt.body.entities(PLATFORM_BREATH_SEEN, ["object"]).catch(() => [] as NearbyEntity[])).filter((e) => /area_effect_cloud$/.test(e.type));
}

/**
 * The cloud that a player with its feet at `p` stands in, if any. A cloud hurts whatever touches its box: `radius`
 * round its middle and only 0.5 high from its y. So a player (1.8 high) whose feet are a block over the cloud's y is
 * out of it, where no wall or roof keeps it off: the dragon's fireball puts its cloud at the feet of whoever is within
 * 4 blocks of where it bursts (DragonFireball.onHit), and the cloud grows from 3 to 7 over its 30 s.
 */
export function breathAt(clouds: NearbyEntity[], p: Pos, margin = PLATFORM_BREATH_EDGE): NearbyEntity | undefined {
  return clouds.find((c) => horizontalDistance(c, p) <= (c.radius ?? 3) + margin && c.y < p.y + 1.8 && c.y + 0.5 > p.y + 0.01);
}

/** How long the walker's pillar step gets to put its block in before the rise jumps and puts it there itself. */
const RISE_WALKER_MS = 1000;
/** How long the rise jumps and tries to put the block under the feet itself, after the walker's step. */
const RISE_JUMP_MS = 2000;

/**
 * The columns under the body (at the corners of its 0.6 box) that hold up a block put there, nearest the platform's
 * middle first: knocked off a block on the inner side, the player comes down on the platform, not over the void.
 */
function riseColumns(me: { x: number; z: number }, supported: (x: number, z: number) => boolean): { x: number; z: number }[] {
  const cols: { x: number; z: number }[] = [];
  for (const [dx, dz] of [[0, 0], [-0.29, -0.29], [-0.29, 0.29], [0.29, -0.29], [0.29, 0.29]]) {
    const c = { x: Math.floor(me.x + dx!), z: Math.floor(me.z + dz!) };
    if (supported(c.x, c.z) && !cols.some((o) => o.x === c.x && o.z === c.z)) cols.push(c);
  }
  const off = (c: { x: number; z: number }) => Math.hypot(c.x + 0.5 - (END_PLATFORM.x + 0.5), c.z + 0.5 - (END_PLATFORM.z + 0.5));
  return cols.sort((a, b) => off(a) - off(b));
}

/**
 * Jump and put a pillar block under the feet: true when the player stands a block higher. The block goes under the
 * column the player is over at the top of the jump: each hit of the breath knocks the player aside (in practice on
 * 12-29 a jump began over one column and came down over the next, and the block went into the first).
 */
async function riseOneBlock(rt: AgentRuntime, ctx: JobContext): Promise<boolean> {
  if (!(await pillarInHand(rt))) {
    ctx.log("no pillar blocks (cobblestone, netherrack, dirt...) to put under the feet");
    return false;
  }
  // The walker's pillar step, which jumps and puts the block under the feet on the client's own tick, past the top of
  // the jump, and again when the server takes it back. Placed from here a call at a time, a block went in a tick or
  // two late, on the way down, and failed ("Fail[]", "CANNOT_PLACE") two times in three (practice 12-29). Once more
  // from where the player is then: a hit's knock-back can take it off its column as the step starts ("No path found"
  // from a hop, practice 12-29).
  const t0 = Date.now();
  const misses: string[] = [];
  for (let attempt = 0; attempt < 2 && Date.now() - t0 < 3000; attempt++) {
    const fy = await standingLevel(rt);
    const me = await rt.body.self();
    // Under the body, in a column with a block under it to set this one on (the platform's floor, or the block stood
    // on): knocked to the platform's edge, the middle of the body can hang over the void (practice 12-29: NO_SUPPORT
    // at z 3 with the feet still on z 2).
    const home = { x: Math.floor(me.x), z: Math.floor(me.z) };
    const supported = (x: number, z: number) =>
      fy === END_PLATFORM.y + 1 ? Math.abs(x - END_PLATFORM.x) <= 2 && Math.abs(z - END_PLATFORM.z) <= 2 : x === home.x && z === home.z;
    const col = riseColumns(me, supported)[0] ?? home;
    const t1 = Date.now();
    let why = "";
    try {
      await rt.body.pathTo({ x: col.x, y: fy + 1, z: col.z }, { reachRadius: 0.5, timeoutSeconds: 3, allowDig: false, allowPillar: true, allowSwim: false });
      while (Date.now() - t1 < RISE_WALKER_MS) {
        ctx.checkpoint();
        const st = await rt.body.navStatus();
        if (!st.active) {
          why = st.state;
          break;
        }
        why = `still going, ${st.state}${st.move ? ` ${st.move}` : ""}${st.remainingNodes !== undefined ? ` ${st.remainingNodes} nodes` : ""}`;
        await ctx.sleep(50);
      }
    } catch (err) {
      why = err instanceof Error ? err.message.slice(0, 40) : String(err);
    } finally {
      await rt.body.navStop().catch(() => undefined);
    }
    // With its block in, the step comes down on it; else not worth waiting for.
    const [put] = await rt.body.blocks([{ x: col.x, y: fy, z: col.z }]).catch(() => [] as { air?: boolean }[]);
    const landed = () =>
      waitFor(ctx, async () => {
        const s = await rt.body.self();
        return s.onGround !== false && s.y >= fy + 0.99 && s.y < fy + 1.3;
      }, put?.air === false ? 600 : 100, 50);
    if (await landed()) return true;
    const walked = `${((Date.now() - t1) / 1000).toFixed(1)} s`;
    if (!(await rt.body.self()).dimension.endsWith("the_end")) break; // dead
    // The walker's step had no block in after a second: jump and put it under the feet from here. E1 (12-30 21:42):
    // the step was "still going, navigating pillar 1 nodes" for 3.4 s in a cloud left on the platform, and the hits
    // knocked the player off the platform's edge to the void.
    const jumped = await jumpAndPlace(rt, ctx, fy, supported, RISE_JUMP_MS);
    if (jumped === true) {
      ctx.log(`the walker's pillar step had no block in after ${walked} (${why || "still going"}): jumped and put one under the feet`);
      return true;
    }
    const self = await rt.body.self();
    misses.push(`from level ${fy} at ${col.x} ${col.z} (the walker in ${walked}: ${why || "still going"}; then jumping: ${jumped}; then at ${self.x.toFixed(1)} ${self.y.toFixed(2)} ${self.z.toFixed(1)}${self.reflex ? `, reflex ${self.reflex}` : ""})`);
    if (!self.dimension.endsWith("the_end")) break; // dead
  }
  ctx.log(`could not get a block up: ${misses.join("; ")}`);
  return false;
}

/**
 * Jump, holding the key, and put a pillar block under the feet near the top of the jump (from 0.7 up while rising,
 * or from 1.0), in the column under the body `supported` holds up, nearest the platform's middle; again when the
 * server takes it back. True when the player stands a block over `fy`, else what happened.
 */
export async function jumpAndPlace(rt: AgentRuntime, ctx: JobContext, fy: number, supported: (x: number, z: number) => boolean, budgetMs: number, held?: string): Promise<true | string> {
  // `held`: a block the caller has put in the main hand itself (break_cages: stone or stone bricks too).
  const block = held ?? (await pillarInHand(rt));
  if (!block) return "no pillar blocks";
  const slot = (await rt.body.inventory()).selectedSlot;
  await rt.body.setMovement({ forward: false, back: false, left: false, right: false, jump: true }).catch(() => undefined);
  let jumping = true;
  let prevY = -1e9;
  let top = -9;
  let cell: Pos | undefined;
  const tries: string[] = [];
  const t0 = Date.now();
  try {
    while (Date.now() - t0 < budgetMs) {
      ctx.checkpoint();
      const me = await rt.body.self();
      const up = me.y - fy;
      const rising = me.y > prevY + 0.01;
      prevY = me.y;
      top = Math.max(top, up);
      if (me.onGround !== false && up >= 0.99 && up < 1.3) return true;
      if (cell) {
        const [there] = await rt.body.blocks([cell]);
        if (there?.air === false) {
          // In: let go of the key, so as not to jump off it.
          if (jumping) await rt.body.setMovement({ jump: false }).catch(() => undefined);
          jumping = false;
          await ctx.sleep(25);
          continue;
        }
        tries.push(`${fmtPos(cell)} taken back`);
        cell = undefined;
      }
      if (!jumping) {
        await rt.body.setMovement({ jump: true }).catch(() => undefined);
        jumping = true;
      }
      if (!(up >= 1.0 || (rising && up >= 0.7))) {
        await ctx.sleep(10);
        continue;
      }
      const want = riseColumns(me, supported)[0];
      if (!want) {
        if (tries.length < 12) tries.push(`no column under the body at ${me.x.toFixed(1)} ${me.z.toFixed(1)}`);
        await ctx.sleep(10);
        continue;
      }
      if (me.selectedSlot !== slot) await rt.body.selectHotbar(slot).catch(() => undefined);
      const at = { x: want.x, y: fy, z: want.z };
      const r = await rt.body.placeAt(at, block).catch((err: Error) => ({ result: err.message }));
      if (/^success/i.test(r.result)) cell = at;
      else if (tries.length < 12) tries.push(`${r.result.slice(0, 16)} at +${up.toFixed(2)}`);
    }
  } finally {
    if (jumping) await rt.body.setMovement({ jump: false }).catch(() => undefined);
  }
  return `highest +${top.toFixed(2)}${tries.length ? `; ${tries.slice(-3).join(", ")}` : ""}`;
}

/**
 * The feet's level of the block the player stands on, also in the air (a hit's knock-back hop): one over the first
 * block under it. Read from the height while airborne, a rise in practice (12-29) aimed a block too high.
 */
async function standingLevel(rt: AgentRuntime): Promise<number> {
  const me = await rt.body.self();
  const y = Math.floor(me.y + 0.01);
  if (me.onGround !== false) return y;
  const x = Math.floor(me.x);
  const z = Math.floor(me.z);
  const under = await rt.body.blocks([0, 1, 2].map((d) => ({ x, y: y - d, z })));
  const k = under.findIndex((b) => b.air === false);
  return k < 0 ? y : y - k + 1;
}

/**
 * Out of the dragon's breath where the player stands on the End platform or its bridge, if it is in a cloud: back
 * down off a block put there before when the level under it is clear, else a block up (jump and put one under the
 * feet), at most PLATFORM_RISE_MAX over the platform's floor. A cloud there takes 4 a second through any armour: D1
 * (12-29 19:01) died in 5 s inside the half-built wall, and again 4 s after it came back through the portal (the
 * cloud stands still while nobody is in the End). Logs what it did; true when it moved.
 */
async function dodgeBreath(rt: AgentRuntime, ctx: JobContext): Promise<boolean> {
  const clouds = await breathClouds(rt);
  if (!clouds.length) return false;
  // Where the feet stand, also in a hit's knock-back hop.
  const fy = await standingLevel(rt);
  const me = { ...(await rt.body.self()), y: fy };
  const c = breathAt(clouds, me);
  if (!c) return false;
  const base = END_PLATFORM.y + 1;
  const what = `in the dragon's breath (a cloud of radius ${(c.radius ?? 3).toFixed(1)} at ${fmtPos(c)}), health ${me.health.toFixed(1)}`;
  if (fy > base && !breathAt(clouds, { ...me, y: fy - 1 })) {
    const [under] = await rt.body.blocks([{ x: Math.floor(me.x), y: fy - 1, z: Math.floor(me.z) }]);
    if (under && PILLAR_BLOCK.test(under.id ?? "") && (await digDownHere(rt, ctx, 1)) > 0) {
      ctx.log(`${what}: down off the block, out of it`);
      return true;
    }
  }
  // Up to the lowest level out of every cloud (one over a cloud at the feet; two when another lies a block up).
  let up = 0;
  for (let k = 1; fy + k - base <= PLATFORM_RISE_MAX; k++) {
    if (!breathAt(clouds, { ...me, y: fy + k })) {
      up = k;
      break;
    }
  }
  if (up > 0) {
    const [head] = await rt.body.blocks([{ x: Math.floor(me.x), y: fy + 2, z: Math.floor(me.z) }]);
    let rose = 0;
    while (head?.air !== false && rose < up && (await riseOneBlock(rt, ctx))) rose++;
    if (rose === up) {
      ctx.log(`${what}: ${up === 1 ? "a block" : `${up} blocks`} up, out of it (a cloud is half a block high)`);
      return true;
    }
  }
  ctx.log(`${what}: could not get out of it (standing at level ${fy}; no block up or down that is clear, or no blocks to stand on)`);
  return false;
}

/**
 * The client's respawn shelter reflex brought through the portal (it was digging in by the stronghold's portal after
 * a death) holds the body and seals over the head: on the obsidian platform it shelters from nothing and keeps the
 * player from getting out of the breath (practice 12-29: no block got under the feet with it running).
 */
async function endShelterHere(rt: AgentRuntime, ctx: JobContext, s: SelfState): Promise<void> {
  if (!s.reflex?.startsWith("shelter")) return;
  const r = await rt.body.shelterEnd().catch(() => undefined);
  ctx.log(`the shelter reflex (${s.reflex}) was running on the End platform: ended it (${(r as { result?: string } | undefined)?.result ?? "no answer"})`);
}

/**
 * Back down the blocks put under the feet while the levels under them are out of every cloud, to the platform's floor
 * (inside the wall's two rows, where a new cloud on the feet has a block up still behind the wall). Breaks only pillar
 * blocks; true when it went down.
 */
async function settleDown(rt: AgentRuntime, ctx: JobContext): Promise<boolean> {
  const base = END_PLATFORM.y + 1;
  let went = false;
  for (let n = 0; n < PLATFORM_RISE_MAX; n++) {
    const fy = await standingLevel(rt);
    if (fy <= base) break;
    const me = await rt.body.self();
    if (breathAt(await breathClouds(rt), { ...me, y: fy - 1 })) break;
    const [under] = await rt.body.blocks([{ x: Math.floor(me.x), y: fy - 1, z: Math.floor(me.z) }]);
    if (!under || !PILLAR_BLOCK.test(under.id ?? "") || (await digDownHere(rt, ctx, 1)) === 0) break;
    went = true;
  }
  return went;
}

/**
 * How long a breath cloud may still lie (ms): a fireball's grows from 3 to 7 over its 30 s, so its radius tells its
 * age; the sitting dragon's flame leaves one of radius 5 for 10 s. The longer of the two, and a little more.
 */
function breathLeftMs(c: NearbyEntity): number {
  const r = c.radius ?? 3;
  const fireball = Math.max(0, ((7 - r) / 4) * 30_000);
  return Math.min(BREATH_WAIT_MS, Math.max(fireball, 10_000) + 3_000);
}

/**
 * Wait, out of the breath, until no cloud lies on the platform's level round `at` (the way out, the bridge, or where
 * the player stands), for as long as the cloud's radius says it may still lie (BREATH_WAIT_MS at most); a carried
 * shield is raised toward the dragon meanwhile, and a new cloud on the player sends it up or down again.
 */
async function waitBreathOff(rt: AgentRuntime, ctx: JobContext, at: Pos): Promise<void> {
  const level = { x: at.x, y: END_PLATFORM.y + 1, z: at.z };
  const first = breathAt(await breathClouds(rt), level, PLATFORM_BREATH_EDGE + 1);
  if (!first) return;
  const until = Date.now() + breathLeftMs(first);
  ctx.log(`the dragon's breath lies on the platform's level at ${fmtPos(first)} (radius ${(first.radius ?? 3).toFixed(1)}, up to ${Math.round((until - Date.now()) / 1000)} s left): waiting out of it for it to go`);
  ctx.progress("on the End platform, out of the dragon's breath: waiting for it to go");
  const shield = await shieldToOffhand(rt, ctx).catch(() => false);
  let raised = false;
  const raise = async () => {
    if (!shield || raised) return;
    await equipWeapon(rt).catch(() => undefined);
    raised = await rt.body.startUsing().then(() => true, () => false);
  };
  try {
    await raise();
    let gone = false;
    while (Date.now() < until) {
      ctx.checkpoint();
      const clouds = await breathClouds(rt);
      if (!breathAt(clouds, level, PLATFORM_BREATH_EDGE + 1)) {
        gone = true;
        break;
      }
      const me = await rt.body.self();
      const fy = await standingLevel(rt);
      const under = fy > END_PLATFORM.y + 1 && !breathAt(clouds, { ...me, y: fy - 1 });
      if (breathAt(clouds, { ...me, y: fy }) || under) {
        // Shield down: the use key would place the block put in hand (or break with the weapon).
        if (raised) await rt.body.stopUsing().catch(() => undefined);
        raised = false;
        if (!(await dodgeBreath(rt, ctx)) && under) await settleDown(rt, ctx);
        await raise();
      }
      const drag = raised ? await dragonAt(rt) : undefined;
      if (drag) await rt.body.lookAt({ x: drag.x, y: drag.y, z: drag.z }).catch(() => undefined);
      await ctx.sleep(250);
    }
    if (gone) {
      if (raised) await rt.body.stopUsing().catch(() => undefined);
      raised = false;
      await settleDown(rt, ctx);
      ctx.log(`the dragon's breath has gone from the platform's level: now at ${fmtPos(await rt.body.self())}`);
    }
    else ctx.log(`the dragon's breath was still on the platform's level after ${Math.round(breathLeftMs(first) / 1000)} s: going on anyway`);
  } finally {
    if (raised) await rt.body.stopUsing().catch(() => undefined);
  }
}

/** How many times one travel_to stops for the dragon's breath on its way before it hands the matter to the model. */
const TRAVEL_BREATH_WAITS = 3;

/**
 * Stopped short of the dragon's breath on a walk in the End: out of the cloud's half-block band (down off a pillar
 * block, or a block up) if the player is in it, and wait while a cloud lies round the feet or up to 6 blocks over
 * them (the way up a climb), for as long as the first says it may still lie (BREATH_WAIT_MS at most). A hit knocks
 * the player off its climb back down to the bridge, under the cloud: from there the walker climbed into it again
 * (practice 12-30). Says what happened.
 */
async function waitOutBreath(rt: AgentRuntime, ctx: JobContext): Promise<string> {
  const ahead = (clouds: NearbyEntity[], me: Pos) =>
    clouds.find((c) => horizontalDistance(c, me) <= (c.radius ?? 3) + PLATFORM_BREATH_EDGE + 0.5 && c.y + 0.5 > me.y - 0.5 && c.y < me.y + 6);
  const t0 = Date.now();
  const me0 = await rt.body.self();
  const first = ahead(await breathClouds(rt), { ...me0, y: await standingLevel(rt) });
  if (!first) return `the dragon's breath on the way has gone (at ${fmtPos(me0)})`;
  const until = Date.now() + breathLeftMs(first);
  ctx.progress(`in the End: the dragon's breath lies on the way at ${fmtPos(first)}, waiting out of it for it to go`);
  let dodged = 0;
  let ran = 0;
  while (Date.now() < until) {
    ctx.checkpoint();
    const clouds = await breathClouds(rt);
    const me = await rt.body.self();
    const at = { ...me, y: await standingLevel(rt) };
    if (!ahead(clouds, at)) {
      if (ran) return `out of the dragon's breath (a cloud at ${fmtPos(first)}) and off its way, now at ${fmtPos(me)}, health ${me.health.toFixed(1)}`;
      return `the dragon's breath lay on the way at ${fmtPos(first)} (radius ${(first.radius ?? 3).toFixed(1)}): waited out of it until it went, now at ${fmtPos(me)}, health ${me.health.toFixed(1)}`;
    }
    // Reached by it off the platform's level, where a block up or down does not get out of it: run out of it the
    // nearest way first, then wait there (E1 12-31 01:21: the wait stood in the cloud until the player died). The walk
    // alone went on through it when the way led past its middle (LC1, practice 2027-01-01 17:11: 20 → 5 in 5 s on the
    // way to a cage's column, and dead 2 s later).
    if (breathAt(clouds, at) && Math.abs(at.y - (END_PLATFORM.y + 1)) > PLATFORM_RISE_MAX) {
      const left = ran < 2 ? await leaveEndBreath(rt, ctx) : "";
      ran++;
      if (left && !breathAt(await breathClouds(rt), await rt.body.self())) {
        ctx.log(`the dragon's breath (a cloud at ${fmtPos(first)}) reached the player at ${fmtPos(me)}, health ${me.health.toFixed(1)}: ${left}`);
        continue;
      }
      return `the dragon's breath (a cloud at ${fmtPos(first)}) reached the player at ${fmtPos(me)}, health ${me.health.toFixed(1)}: walking on out of it`;
    }
    if (breathAt(clouds, at) && dodged < 3) {
      dodged++;
      await dodgeBreath(rt, ctx);
    }
    await ctx.sleep(250);
  }
  const me = await rt.body.self();
  return `the dragon's breath lay on the way at ${fmtPos(first)}: still there after ${Math.round((Date.now() - t0) / 1000)} s, going on (at ${fmtPos(me)}, health ${me.health.toFixed(1)})`;
}

/** How far past a cloud's radius the run out of it goes (blocks). */
const LEAVE_BREATH_PAST = 2;
/** The run out of a cloud gives up after this long (ms). */
const LEAVE_BREATH_MS = 3000;

/**
 * Where to run out of `c` on foot: the nearest of 16 points past the radius it will grow to (clearOf; else
 * LEAVE_BREATH_PAST past its radius now, where nothing out there will do) whose straight way
 * from the player has floor under every block of it (a step up or down of one at most, and room for the body), and
 * whose own ground reaches 1.5 blocks round it, so a hit's knock-back there does not take the player over an edge.
 * Never toward the void: a point with no floor on the way is not taken. Undefined when none will do.
 */
async function breathExit(rt: AgentRuntime, me: Pos, c: NearbyEntity, clouds: NearbyEntity[]): Promise<Pos | undefined> {
  return (await breathExitAt(rt, me, c, clouds, clearOf(c))) ?? breathExitAt(rt, me, c, clouds, (c.radius ?? 3) + PLATFORM_BREATH_EDGE + LEAVE_BREATH_PAST);
}

/** breathExit on the ring `d` out from the cloud's middle (past the radius it will grow to first, then just past its own). */
async function breathExitAt(rt: AgentRuntime, me: Pos, c: NearbyEntity, clouds: NearbyEntity[], d: number): Promise<Pos | undefined> {
  const fy = Math.floor(me.y + 0.01);
  const cands = Array.from({ length: 16 }, (_, k) => {
    const a = (k * Math.PI) / 8;
    return { x: c.x + Math.cos(a) * d, y: fy, z: c.z + Math.sin(a) * d };
  }).filter((q) => !breathAt(clouds, q, PLATFORM_BREATH_EDGE + 1));
  cands.sort((a, b) => horizontalDistance(a, me) - horizontalDistance(b, me));
  const cols = (q: Pos) => {
    const n = Math.max(1, Math.ceil(horizontalDistance(q, me) / 0.5));
    const way = Array.from({ length: n }, (_, i) => ({ x: me.x + ((q.x - me.x) * (i + 1)) / n, z: me.z + ((q.z - me.z) * (i + 1)) / n }));
    const round = Array.from({ length: 8 }, (_, k) => ({ x: q.x + Math.cos((k * Math.PI) / 4) * 1.5, z: q.z + Math.sin((k * Math.PI) / 4) * 1.5 }));
    return { way, round };
  };
  const key = (x: number, y: number, z: number) => `${x},${y},${z}`;
  const cells = new Map<string, Pos>();
  for (const q of cands.slice(0, 8)) {
    const { way, round } = cols(q);
    for (const p of [...way, ...round]) {
      for (let y = fy - 3; y <= fy + 2; y++) cells.set(key(Math.floor(p.x), y, Math.floor(p.z)), { x: Math.floor(p.x), y, z: Math.floor(p.z) });
    }
  }
  const list = [...cells.values()];
  // One call takes at most 512 positions.
  const bs: BlockProbe[] = [];
  for (let i = 0; i < list.length; i += 500) {
    const part = list.slice(i, i + 500);
    bs.push(...(await rt.body.blocks(part).catch(() => part.map(() => ({}) as BlockProbe))));
  }
  const solid = new Map<string, boolean>();
  list.forEach((p, i) => solid.set(key(p.x, p.y, p.z), bs[i]?.loaded !== false && bs[i]?.air === false && (bs[i]?.height ?? 1) > 0.2));
  const at = (x: number, y: number, z: number) => solid.get(key(Math.floor(x), y, Math.floor(z)));
  for (const q of cands.slice(0, 8)) {
    const { way, round } = cols(q);
    let level = fy;
    let ok = true;
    for (const p of way) {
      // The floor under this block of the way: level, a step up (room over it), or a step down; else a drop or a wall.
      if (at(p.x, level - 1, p.z) && !at(p.x, level, p.z) && !at(p.x, level + 1, p.z)) continue;
      if (at(p.x, level, p.z) && !at(p.x, level + 1, p.z) && !at(p.x, level + 2, p.z) && level + 1 <= fy + 1) {
        level++;
        continue;
      }
      if (!at(p.x, level - 1, p.z) && at(p.x, level - 2, p.z) && !at(p.x, level, p.z) && level - 1 >= fy - 1) {
        level--;
        continue;
      }
      ok = false;
      break;
    }
    // Ground round where it ends (within two blocks down), so it is not on an edge.
    if (ok && round.every((p) => at(p.x, level - 1, p.z) || at(p.x, level - 2, p.z) || at(p.x, level - 3, p.z))) return { x: q.x, y: level, z: q.z };
  }
  return undefined;
}

/**
 * Out of the dragon's breath in the End away from the arrival platform, as a job of its own (see watchEndArrival):
 * a run on foot (sprinting, not the path finder, which took seconds to start) to the nearest clear point round the
 * cloud that has floor all the way (see breathExit), stopping at once on a drop ahead. E1 (12-31 02:11) stood idle on
 * the island while the model thought, and a fireball's cloud there killed it from health 20 in 11 s.
 */
export async function leaveEndBreath(rt: AgentRuntime, ctx: JobContext): Promise<string> {
  const steps: string[] = [];
  for (let tries = 0; tries < 3; tries++) {
    ctx.checkpoint();
    const me = await rt.body.self();
    const clouds = await breathClouds(rt);
    const c = breathAt(clouds, me);
    if (!c) return steps.length ? `${steps.join("; ")}: out of the dragon's breath at ${fmtPos(me)}, health ${me.health.toFixed(1)}` : `not in the dragon's breath (at ${fmtPos(me)})`;
    const out = await breathExit(rt, me, c, clouds);
    if (!out) {
      // On the platform's level (its bridge), a block up gets out of it where no way on foot is clear of the void.
      if (Math.abs(Math.floor(me.y + 0.01) - (END_PLATFORM.y + 1)) <= PLATFORM_RISE_MAX && (await dodgeBreath(rt, ctx))) {
        steps.push("a block up or down");
        continue;
      }
      return `in the dragon's breath (a cloud of radius ${(c.radius ?? 3).toFixed(1)} at ${fmtPos(c)}) at ${fmtPos(me)}, health ${me.health.toFixed(1)}: no way out of it on foot with floor all the way (an edge round it) — a block up (jump and place one under you), or walk out of it with care`;
    }
    const t0 = Date.now();
    let p: SelfState = me;
    let why = "out of its reach";
    try {
      while (Date.now() - t0 < LEAVE_BREATH_MS) {
        ctx.checkpoint();
        // The block ahead along the way: no floor within two under it is a drop, and the run stops there.
        const dx = out.x - p.x;
        const dz = out.z - p.z;
        const dist = Math.hypot(dx, dz);
        if (dist < 0.6) break;
        const ahead = { x: Math.floor(p.x + (dx / dist) * 0.8), z: Math.floor(p.z + (dz / dist) * 0.8) };
        const fy = Math.floor(p.y + 0.01);
        const under = await rt.body.blocks([fy - 1, fy - 2, fy - 3, fy].map((y) => ({ x: ahead.x, y, z: ahead.z }))).catch(() => [] as BlockProbe[]);
        const floor = under.slice(0, 3).some((b) => b.air === false);
        const stepUp = under[3]?.air === false;
        if (!floor && !stepUp) {
          why = `a drop ahead at ${ahead.x} ${fy - 1} ${ahead.z}`;
          break;
        }
        await rt.body.lookAt({ x: out.x, y: p.y + 1.62, z: out.z }).catch(() => undefined);
        await rt.body.setMovement({ forward: true, sprint: true, jump: stepUp }).catch(() => undefined);
        await ctx.sleep(100);
        p = await rt.body.self();
        // On to the point (past the radius the cloud will grow to), not just out of it as it is now.
        if (horizontalDistance(p, c) >= horizontalDistance(out, c) - 0.5 && !breathAt(await breathClouds(rt), p)) break;
      }
    } finally {
      await rt.body.stopMovement().catch(() => undefined);
    }
    steps.push(`ran out of the dragon's breath (a cloud of radius ${(c.radius ?? 3).toFixed(1)} at ${fmtPos(c)}) toward ${fmtPos(out)}, to ${fmtPos(p)} in ${((Date.now() - t0) / 1000).toFixed(1)} s (${why})`);
    if (/a drop ahead/.test(why)) break;
  }
  const me = await rt.body.self();
  const still = breathAt(await breathClouds(rt), me);
  return `${steps.join("; ")}${still ? `: still in the dragon's breath at ${fmtPos(me)}, health ${me.health.toFixed(1)} — get out of it at once` : `: out of it at ${fmtPos(me)}, health ${me.health.toFixed(1)}`}`;
}

/** The End platform's guard against the dragon's breath, as a job of its own (see watchEndArrival). */
export async function escapeEndBreath(rt: AgentRuntime, ctx: JobContext): Promise<string> {
  await endShelterHere(rt, ctx, await rt.body.self());
  const moved = await dodgeBreath(rt, ctx);
  const me0 = await rt.body.self();
  if (breathAt(await breathClouds(rt), me0)) {
    return `still in the dragon's breath on the End platform at ${fmtPos(me0)}, health ${me0.health.toFixed(1)} (see the log): get out of it at once — a block up (jump and place one under you) or off the platform's level`;
  }
  // Over it (or beside it) until it has gone from the platform's level.
  await waitBreathOff(rt, ctx, me0);
  const me = await rt.body.self();
  if (moved) return `got out of the dragon's breath on the End platform and waited over it until it went: now at ${fmtPos(me)}, health ${me.health.toFixed(1)}`;
  return `out of the dragon's breath on the End platform at ${fmtPos(me)}, health ${me.health.toFixed(1)}`;
}

/**
 * Wall the End's arrival platform in: a block on each of its 16 edge cells, two high when there are blocks to spare,
 * with the player in the 3x3 inside. The dragon's wings fling a player they touch 4 blocks a tick sideways and only
 * 0.2 up: a wall of one block stops that (a step up is 0.6), where sneaking does not (the fling is upward, and the edge
 * holds back only a sneaking player moving down or level). C1 (12-29) went over the edge twice in two minutes that way,
 * once waiting on the open platform with no tool running, and A1 (12-26) seven times. The portal clears the platform
 * (and the wall) each time a player arrives, so this runs after every arrival. Sneaks while it builds.
 */
export async function wallEndPlatform(rt: AgentRuntime, ctx: JobContext): Promise<string> {
  const s0 = await rt.body.self();
  if (!onEndPlatform(s0)) return `not on the End's arrival platform (at ${fmtPos(s0)}): no wall built`;
  await endShelterHere(rt, ctx, s0);
  // Come through the portal into a cloud left on the platform (D1 12-29 19:06): a block up before anything else.
  const first = breathAt(await breathClouds(rt), s0);
  if (first && (await riseOneBlock(rt, ctx))) {
    ctx.log(`came through the portal into the dragon's breath (a cloud of radius ${(first.radius ?? 3).toFixed(1)} at ${fmtPos(first)}), health ${s0.health.toFixed(1)}: a block up first`);
  }
  await rt.body.setMovement({ forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: true });
  // Out of the dragon's breath first, in the 3x3 inside: a cloud can lie on the platform as the player comes through
  // the portal (D1 12-29 19:04 died 4 s after), and the wall cannot keep a fireball's off (see breathAt).
  const me = await rt.body.self();
  const inside = Math.abs(Math.floor(me.x) - END_PLATFORM.x) <= 1 && Math.abs(Math.floor(me.z) - END_PLATFORM.z) <= 1;
  const breathNow = breathAt(await breathClouds(rt), me) !== undefined;
  // Not off a block put under the feet: stepping down off it into the cloud, the next hit knocked the player off the
  // platform (practice 12-29).
  const raisedNow = (await standingLevel(rt)) > END_PLATFORM.y + 1;
  if (!raisedNow && (!inside || !breathNow) && (Math.abs(me.x - PLATFORM_MIDDLE.x) > 1.2 || Math.abs(me.z - PLATFORM_MIDDLE.z) > 1.2)) await walkOnPlatform(rt, ctx, PLATFORM_MIDDLE);
  await dodgeBreath(rt, ctx);
  let hp = (await rt.body.self()).health;
  let rose = false;
  let placed = 0;
  let high = 0;
  for (let pass = 0; pass < 2; pass++) {
    high = 0;
    const missed: string[] = [];
    for (const y of [END_PLATFORM.y + 1, END_PLATFORM.y + 2]) {
      ctx.checkpoint();
      const ring = platformRing(y);
      const probes = await rt.body.blocks(ring);
      const open = ring.filter((_, i) => probes[i]?.loaded && probes[i]?.air !== false);
      // The side the dragon is on first: it can fling the player while the wall goes up.
      const drag = await dragonAt(rt);
      if (drag) open.sort((a, b) => horizontalDistance(centerOf(a), drag) - horizontalDistance(centerOf(b), drag));
      const inv = await rt.body.inventory();
      const have = [...inv.hotbar, ...inv.main].filter((b) => PILLAR_BLOCK.test(b.id)).reduce((n, b) => n + b.count, 0);
      // The second row only with blocks to spare for the bridge.
      if (y > END_PLATFORM.y + 1 && have - open.length < PLATFORM_BRIDGE_RESERVE) break;
      if (open.length > 0 && have === 0) {
        if (y === END_PLATFORM.y + 1 && pass === 0) return `no blocks to wall the End platform in (cobblestone, dirt...): ${placed} placed`;
        break;
      }
      for (const cell of open) {
        ctx.checkpoint();
        // A fireball's cloud can come down on the player while the wall goes up (D1 12-29 19:01, at the 17th block).
        await dodgeBreath(rt, ctx);
        // Hurt with no cloud in sight (one not seen yet, or seen too late): a block up first all the same, once.
        const now = await rt.body.self();
        // Dead (back at the spawn point): practice 12-29 went on walling in the Overworld.
        if (!now.dimension.endsWith("the_end")) return `left the End while walling its platform in (died?): now at ${fmtPos(now)} in ${now.dimension}, ${placed} blocks placed`;
        if (now.health < hp - 0.9 && !rose && Math.floor(now.y + 0.01) === END_PLATFORM.y + 1) {
          rose = true;
          const up = await riseOneBlock(rt, ctx);
          ctx.log(`hurt while walling the End platform in (health ${hp.toFixed(1)} → ${now.health.toFixed(1)}): ${up ? "a block up first, out of any breath on the platform" : "could not get a block up"}`);
        }
        hp = (await rt.body.self()).health;
        ctx.progress(`walling the End platform in against the dragon's wings: ${placed} blocks`);
        const r = await placePillar(rt, ctx, cell);
        if (!r.block) break;
        if ((await rt.body.blocks([cell]))[0]?.air === false) placed++;
        else missed.push(`${fmtPos(cell)} ${r.result.slice(0, 30)}${r.reachable?.length ? ` (${shortId(r.block)} in hand, could place ${r.reachable.slice(0, 2).join(", ")})` : ""}`);
      }
      const after = await rt.body.blocks(ring);
      if (after.every((b) => b.air === false)) high++;
      else {
        const me = await rt.body.self();
        ctx.log(`the wall's row at y ${y} is not closed from ${me.x.toFixed(1)} ${me.y.toFixed(1)} ${me.z.toFixed(1)} (${after.filter((b) => b.air !== false).length} open; missed ${missed.slice(-3).join("; ") || "none"})`);
        break;
      }
    }
    // Inside the wall there is no edge to creep to: walk at full speed again (a partial wall keeps sneaking).
    if (high > 0) await rt.body.setMovement({ sneak: false }).catch(() => undefined);
    await dodgeBreath(rt, ctx);
    // Over the breath (or beside it inside the wall) until it has gone from the platform's level, shield up: the model
    // would otherwise step down into it.
    const me1 = await rt.body.self();
    if (breathAt(await breathClouds(rt), { ...me1, y: END_PLATFORM.y + 1 }, PLATFORM_BREATH_EDGE + 1)) await waitBreathOff(rt, ctx, me1);
    // Up on a block on the wall's line (the breath's hits knocked the player out to the edge before it got up: practice
    // 12-29), where the wall cannot go up round it, or the wall short of 2 high from a block off the middle (out of
    // reach of the far side): down into the middle once the breath has gone, and finish the wall.
    const me2 = await rt.body.self();
    const onEdge = Math.abs(Math.floor(me2.x) - END_PLATFORM.x) === 2 || Math.abs(Math.floor(me2.z) - END_PLATFORM.z) === 2;
    if (pass > 0 || (!onEdge && high >= 2) || breathAt(await breathClouds(rt), { ...PLATFORM_MIDDLE }, PLATFORM_BREATH_EDGE + 1)) break;
    if (!onEdge && high === 0 && placed === 0) break;
    ctx.log(onEdge
      ? `up on the wall's line at ${fmtPos(me2)}: down into the middle of the platform to finish the wall`
      : `the wall is ${high} high from ${fmtPos(me2)}: into the middle of the platform to finish it`);
    await rt.body.setMovement({ sneak: true }).catch(() => undefined);
    await walkOnPlatform(rt, ctx, PLATFORM_MIDDLE);
  }
  const end = await rt.body.self();
  const raised = Math.floor(end.y + 0.01) > END_PLATFORM.y + 1 ? ` You stand on a block (out of the dragon's breath, which is half a block high, if it comes down on the platform).` : "";
  if (high === 0) return `walled the End platform in only partly (${placed} blocks placed): the dragon's wings can still fling you off.${raised}`;
  return `walled the End platform in, ${high} high (${placed} blocks placed): stand inside while the dragon is about; travel_to the island breaks out on its side and lays the bridge.${raised}`;
}

/** Where the dragon is, when it is in sight (192 blocks). */
async function dragonAt(rt: AgentRuntime): Promise<NearbyEntity | undefined> {
  return (await rt.body.entities(192, ["hostile"]).catch(() => [] as NearbyEntity[])).find((e) => /ender_dragon$/.test(e.type));
}

/** The dragon's level distance from `p`, when it is in sight, else undefined. */
async function dragonDistance(rt: AgentRuntime, p: Pos): Promise<number | undefined> {
  const drag = await dragonAt(rt);
  return drag ? horizontalDistance(drag, p) : undefined;
}

/**
 * Inside the wall: wait while the dragon is within DRAGON_NEAR, at most DRAGON_WAIT_MS, with a carried shield raised
 * toward it (the weapon in hand, so the use key raises the off hand's shield and places no block).
 */
async function waitDragonOff(rt: AgentRuntime, ctx: JobContext): Promise<void> {
  const me = await rt.body.self();
  const first = await dragonDistance(rt, me);
  if (first === undefined || first >= DRAGON_NEAR) return;
  ctx.log(`the dragon is ${Math.round(first)} blocks off: waiting inside the wall for it to fly off`);
  ctx.progress(`inside the wall on the End platform: the dragon is ${Math.round(first)} blocks off`);
  const shield = await shieldToOffhand(rt, ctx).catch(() => false);
  let raised = false;
  if (shield) {
    await equipWeapon(rt).catch(() => undefined);
    raised = await rt.body.startUsing().then(() => true, () => false);
    if (raised) ctx.log("shield raised toward the dragon");
  }
  try {
    const gone = await waitFor(ctx, async () => {
      // In the dragon's breath: shield down (the use key would place the block put in hand), out of it, shield up.
      const me1 = await rt.body.self();
      if (breathAt(await breathClouds(rt), me1)) {
        if (raised) await rt.body.stopUsing().catch(() => undefined);
        await dodgeBreath(rt, ctx);
        if (raised) {
          await equipWeapon(rt).catch(() => undefined);
          await rt.body.startUsing().catch(() => undefined);
        }
      }
      const drag = await dragonAt(rt);
      if (!drag) return true;
      if (raised) await rt.body.lookAt({ x: drag.x, y: drag.y, z: drag.z }).catch(() => undefined);
      return horizontalDistance(drag, me) >= DRAGON_NEAR;
    }, DRAGON_WAIT_MS, 300);
    if (!gone) ctx.log(`the dragon stayed within ${DRAGON_NEAR} blocks for ${DRAGON_WAIT_MS / 1000} s: bridging on anyway`);
  } finally {
    if (raised) await rt.body.stopUsing().catch(() => undefined);
  }
}

/** Break the wall's blocks at `cells` (top first), with the best tool; true when every one is air. */
async function breakWall(rt: AgentRuntime, ctx: JobContext, cells: Pos[]): Promise<boolean> {
  for (const cell of [...cells].sort((a, b) => b.y - a.y)) {
    ctx.checkpoint();
    const [b] = await rt.body.blocks([cell], { tool: true });
    if (!b || b.air !== false) continue;
    if (b.bestSlot !== undefined) await rt.body.selectHotbar(b.bestSlot).catch(() => undefined);
    await rt.body.lookAt(centerOf(cell)).catch(() => undefined);
    await rt.body.breakBlock(cell).catch(() => undefined);
    const gone = await waitFor(ctx, async () => (await rt.body.blocks([cell]))[0]?.air !== false, Math.min(30_000, 3000 + (b.hardness ?? 1) * 6000));
    if (!gone) {
      await rt.body.stopBreaking().catch(() => undefined);
      return false;
    }
  }
  return true;
}

/**
 * From the End's arrival platform, lay pillar blocks at the platform's level toward the island's middle (0 0) and walk
 * out on them, until the next block is island already or the way ahead is a wall of it. Walking off the platform
 * by hand is a fall into the void. The platform is walled in first (see wallEndPlatform), and the player waits inside
 * while the dragon is near; then it breaks out on the island's side and bridges sneaking, walking on over what an
 * earlier bridge left. A hit on the way sends it back inside the wall to wait again.
 */
async function bridgeToIsland(rt: AgentRuntime, ctx: JobContext, minHealth: number): Promise<string> {
  try {
    return await bridgeFromPlatform(rt, ctx, minHealth);
  } catch (err) {
    // Stopped on the bridge: keep sneaking there (it stops a walk at the edge); inside the wall, walk normally again.
    const me = await rt.body.self().catch(() => undefined);
    if (me && onEndPlatform(me)) await rt.body.setMovement({ sneak: false }).catch(() => undefined);
    else if (err instanceof JobFailure) err.message += " (still sneaking on the bridge: set_movement sneak false once off it)";
    throw err;
  }
}

async function bridgeFromPlatform(rt: AgentRuntime, ctx: JobContext, minHealth: number): Promise<string> {
  const s0 = await rt.body.self();
  const [dx, dz] = Math.abs(s0.x) >= Math.abs(s0.z) ? [s0.x > 0 ? -1 : 1, 0] : [0, s0.z > 0 ? -1 : 1];
  const y = END_PLATFORM.y;
  ctx.log(await wallEndPlatform(rt, ctx));
  // The platform's edge on that side, in its middle row; the wall over it is the way out.
  const edge = { x: END_PLATFORM.x + dx * 2, y, z: END_PLATFORM.z + dz * 2 };
  const exit = [{ ...edge, y: y + 1 }, { ...edge, y: y + 2 }];
  let laid = 0;
  let retreats = 0;
  let breaths = 0;
  const breakOut = async () => {
    await waitDragonOff(rt, ctx);
    // Not down into the dragon's breath on the platform's level, on the way to the edge.
    await waitBreathOff(rt, ctx, { x: (PLATFORM_MIDDLE.x + edge.x + 0.5) / 2, y: y + 1, z: (PLATFORM_MIDDLE.z + edge.z + 0.5) / 2 });
    if (!(await breakWall(rt, ctx, exit))) throw new JobFailure(`could not break out of the wall on the End platform at ${fmtPos(exit[0]!)}: ${laid} laid`);
    await walkOnPlatform(rt, ctx, { x: edge.x + 0.5, y: y + 1, z: edge.z + 0.5 });
  };
  await rt.body.setMovement({ sneak: true });
  await breakOut();
  let at = edge;
  let hp = (await rt.body.self()).health;
  for (let k = 0; k < PLATFORM_BRIDGE_MAX; k++) {
    ctx.checkpoint();
    // In the dragon's breath on the bridge: a block up out of it, wait for it to go, back down and on. Walking back
    // inside the wall would keep the player in it (a fireball's cloud lands on the player and grows to 7).
    const me0 = await rt.body.self();
    if (breaths < 4 && breathAt(await breathClouds(rt), me0)) {
      breaths++;
      // The bridge's walking level at least: read in a hit's hop the feet can be under it, and the dig back down took the
      // bridge's own block (practice 12-29: down from 49 to 39).
      const cell = { x: Math.floor(me0.x), y: Math.max(Math.floor(me0.y + 0.01), y + 1), z: Math.floor(me0.z) };
      if (await dodgeBreath(rt, ctx)) {
        await waitBreathOff(rt, ctx, { x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 });
        if (Math.floor((await rt.body.self()).y + 0.01) > cell.y) await digDownHere(rt, ctx, Math.floor((await rt.body.self()).y + 0.01) - cell.y);
        hp = (await rt.body.self()).health;
        continue;
      }
    }
    const now = await vitals(rt, minHealth);
    if (now.health < hp - 0.5 && onEndPlatformOrBridge(now, dx, dz) && retreats < BRIDGE_RETREATS) {
      // The breath's hit (a cloud that came down after the look above): up out of it there, at the top of the loop.
      // Walked back inside the wall, the player stayed in a cloud on the bridge's end and was knocked off (practice 12-29).
      if (breaths < 4 && breathAt(await breathClouds(rt), now)) continue;
      // Hit on the bridge (the dragon, an enderman): back inside the wall, close it, wait, go again.
      retreats++;
      ctx.log(`hit on the bridge (health ${hp.toFixed(1)} → ${now.health.toFixed(1)}) at ${fmtPos(now)}: back inside the wall on the End platform`);
      await walkOnPlatform(rt, ctx, PLATFORM_MIDDLE);
      await wallEndPlatform(rt, ctx);
      await breakOut();
      at = edge;
      hp = (await rt.body.self()).health;
      continue;
    }
    hp = Math.max(hp, now.health);
    const next = { x: at.x + dx, y, z: at.z + dz };
    const [floor, feet, head] = await rt.body.blocks([next, { ...next, y: y + 1 }, { ...next, y: y + 2 }]);
    if (!floor?.loaded) break;
    if (feet?.air === false || head?.air === false) return `bridged ${laid} block${laid === 1 ? "" : "s"} from the End platform to the island's side at ${fmtPos(next)}`;
    if (floor.air === false && /end_stone/.test(floor.id ?? "")) {
      // One step on, onto the island, so the walk goes on from its ground.
      await walkOnPlatform(rt, ctx, { x: next.x + 0.5, y: y + 1, z: next.z + 0.5 });
      await rt.body.setMovement({ sneak: false });
      return `bridged ${laid} block${laid === 1 ? "" : "s"} from the End platform: island ground at ${fmtPos(next)}`;
    }
    if (floor.air !== false) {
      ctx.progress(`bridging from the End platform: ${laid} blocks`);
      const res = await placePillar(rt, ctx, next);
      if (!res.block) throw new JobFailure(`no blocks to bridge from the End platform to the island (cobblestone, dirt...): ${laid} laid`);
      if (!/^success/i.test(res.result) && (await rt.body.blocks([next]))[0]?.air !== false) {
        throw new JobFailure(`could not lay the bridge from the End platform at ${fmtPos(next)} (${res.result}): ${laid} laid`);
      }
      laid++;
    }
    // Onto the block just laid, or one an earlier bridge left, looking for the breath on the way: a hit's knock-back
    // pushes along the bridge, and in practice (12-29) two hits before the next look took the player off its end.
    if (await walkWatchingBreath(rt, ctx, { x: next.x + 0.5, y: y + 1, z: next.z + 0.5 })) continue;
    const me = await rt.body.self();
    if (Math.hypot(me.x - next.x - 0.5, me.z - next.z - 0.5) > 0.85 || Math.floor(me.y) !== y + 1) {
      throw new JobFailure(`not on the bridge from the End platform at ${fmtPos(next)} (at ${fmtPos(me)}): ${laid} laid`);
    }
    at = next;
  }
  return `bridged ${laid} block${laid === 1 ? "" : "s"} from the End platform toward the island`;
}

/** On the platform or on a bridge from it along (dx, dz), at its level. */
function onEndPlatformOrBridge(s: SelfState, dx: number, dz: number): boolean {
  if (onEndPlatform(s)) return true;
  if (!/the_end$/.test(s.dimension ?? "") || Math.abs(s.y - (END_PLATFORM.y + 1)) > 1.5) return false;
  const along = (s.x - END_PLATFORM.x) * dx + (s.z - END_PLATFORM.z) * dz;
  const side = dx ? Math.abs(s.z - END_PLATFORM.z - 0.5) : Math.abs(s.x - END_PLATFORM.x - 0.5);
  return along <= PLATFORM_BRIDGE_MAX + 3 && side <= 1.5;
}

export async function travel(rt: AgentRuntime, ctx: JobContext, target: Pos & { dim?: string }, opts: TravelOptions = {}): Promise<string> {
  target = { ...target }; // its height may follow the map (opts.surface)
  const reach = opts.reach ?? 2;
  const minHealth = opts.minHealth ?? 6;
  const world = await rt.world();
  const first = await rt.body.self();
  if (target.dim && target.dim !== first.dimension) {
    throw new JobFailure(`target is in ${target.dim} but you are in ${first.dimension}; use a portal first`);
  }
  const moves = navMoves(opts);
  if (moves.allowDig) await pickaxeToHotbar(rt, ctx);
  let failures = 0;
  let segments = 0;
  let descended = false;
  let stairNote: string | undefined;
  let pillarFails = 0;
  const centred = new Set<string>();
  let breathWaits = 0;
  let pillarFights = 0;
  let packFights = 0;
  let climbed = false;
  let dugDown = 0;
  let bridged = false;
  // A long walk sprints unless the caller says not to: walking is 4.3 blocks a second and sprinting 5.6. B1 (12-28)
  // walked 1170 blocks to a stronghold at 1.25 blocks a second in legs of 300, none of them sprinting.
  const long = horizontalDistance(first, target) > SPRINT_FROM;
  const sprint = opts.sprint ?? long;
  // The leg the walker is still on after a handoff (see waitNavigation): the next leg starts from where it is now.
  let rolling: Waypoint | undefined;
  // A long way to somewhere on the surface, started underground: climb out first. Three deaths on 12-12 (39 to 41)
  // came from walks of 140 to 820 blocks that set off from a mine and went on through caves at y 0 to 48, where
  // zombies and spiders caught the player one after another.
  if (opts.climbFirst && first.dimension === "minecraft:overworld" && moves.allowDig && horizontalDistance(first, target) > CLIMB_FIRST) {
    const surfaceAt = (p: Pos) => {
      const { cx, cz } = chunkOf(p);
      return rt.map.get(world, first.dimension, cx, cz)?.y ?? undefined;
    };
    const here = surfaceAt(first);
    const there = surfaceAt(target);
    // Also toward a target deep down but far off (the portal R2 cast at y -52, 700 blocks away): walk the surface to
    // above it, and the staircase near the end takes the player down.
    const far = horizontalDistance(first, target) > CLIMB_FAR;
    if (here != null && first.y < here - 8 && (far || there == null || target.y >= there - 8) && !(await openToSky(rt, first, here))) {
      ctx.log(`underground (y ${Math.floor(first.y)}, surface about y ${here}) with ${fmtDistance(horizontalDistance(first, target))} to go: climbing out first`);
      try {
        ctx.log(await digUp(rt, ctx, { minHealth }));
      } catch (err) {
        if (!(err instanceof JobFailure) || err.message.startsWith("stopped for safety")) throw err;
        ctx.log(`could not climb out (${err.message.slice(0, 100)}): going on underground`);
      }
    }
  }
  // A long walk looks around first, so that its first waypoints know the height of the land ahead.
  if (long) await rt.observe({ radius: 6 }).catch(() => undefined);
  // In the Nether, a long way the player has walked before: back along it (trail.ts says why).
  let route = /the_nether$/.test(first.dimension) && horizontalDistance(first, target) > TRAIL_FROM ? trailRoute(rt.trail.points(world), first, target) : undefined;
  let routeAt = 0;
  let routeFails = 0;
  let rejoins = 0;
  let descents = 0;
  let dugColumn = false;
  let stall = { best: Infinity, at: Date.now() };
  if (route) ctx.log(`along the way walked before: ${route.length} spots, about ${fmtDistance(routeLength(route))}`);
  for (let i = 0; i < 300; i++) {
    ctx.checkpoint();
    const self = await vitals(rt, minHealth);
    if (opts.surface) {
      const { cx, cz } = chunkOf(target);
      const y = rt.map.get(world, self.dimension, cx, cz)?.y;
      if (y != null) target.y = y;
    }
    // A guessed height: arrived once within reach on the level (a 1500-block test walk, 12-28, ended "no route" 4
    // blocks from its target, whose height was the start's, 8 blocks above the ground there).
    const left = opts.surface ? horizontalDistance(self, target) : distance(self, target);
    ctx.progress(`${fmtDistance(left)} to ${fmtPos(target)}`);
    if (left <= reach + 0.75) {
      if (rolling) await rt.body.navStop();
      return `arrived near ${fmtPos(target)} after ${segments} segment${segments === 1 ? "" : "s"}`;
    }
    if (opts.stallSeconds) {
      if (left < stall.best - TRAVEL_STALL_GAIN) stall = { best: left, at: Date.now() };
      else if (Date.now() - stall.at > opts.stallSeconds * 1000) {
        if (rolling) await rt.body.navStop();
        throw new JobFailure(`got no nearer to ${fmtPos(target)} than ${fmtDistance(stall.best)} in ${opts.stallSeconds} s (now at ${fmtPos(self)}, ${fmtDistance(left)} off)`);
      }
    }

    let started: Waypoint | undefined;
    let leg = route ? trailLeg(route, self, routeAt) : undefined;
    // Strayed off it (a leg that went round, a straight leg after no path along it): back onto it, a few times.
    if (route && !leg && rejoins < TRAIL_REJOINS) {
      leg = trailLeg(route, self, routeAt, REJOIN_TRAIL);
      if (leg?.pos) {
        rejoins++;
        ctx.log(`off the way walked before at ${fmtPos(self)}: back onto it at ${fmtPos(leg.pos)}`);
      }
    }
    if (route && !leg) ctx.log(`off the way walked before at ${fmtPos(self)}: going on straight`);
    if (!leg?.pos) route = undefined;
    else routeAt = leg.at;
    const spotOf = (p: Pos): Waypoint => ({ pos: { x: Math.floor(p.x), y: p.y, z: Math.floor(p.z) }, reach: 2 });
    const onTrail: Waypoint | undefined = leg?.pos ? spotOf(leg.pos) : undefined;
    // With no path to that spot (a drop or a climb the walker will not take), spots further along before a straight leg.
    const k = leg?.pos && route ? route.indexOf(leg.pos) : -1;
    const further = k >= 0 && route ? [k + 3, k + 6].filter((i) => i < route!.length && horizontalDistance(route![i]!, self) <= 40).map((i) => spotOf(route![i]!)) : [];
    const trailSpots = [...(onTrail ? [onTrail] : []), ...further];
    const candidates = [...trailSpots, ...waypoints(rt, world, self, target, reach)];
    for (const wp of candidates) {
      try {
        // Digging through a segment takes longer than walking it.
        await rt.body.pathTo(wp.pos, { reachRadius: wp.reach, sprint, timeoutSeconds: 90, ...moves });
        started = wp;
        break;
      } catch (err) {
        if (!isNotFound(err)) throw err;
        if (trailSpots.includes(wp)) ctx.log(`no path to the way walked before at ${fmtPos(wp.pos)} from ${fmtPos(self)}`);
      }
      // No path to the spots along the way, where it goes straight down (a column climbed by pillaring or digging up
      // on the way out): dig down on the spot, as far as the way goes down, before any straight leg. E3's trail
      // (2027-01-01) climbed 24 blocks so at 163 -218; SPE1 and SPE2 walking back found "no path" to every spot under
      // it, strayed off into the ridges and died (a wither skeleton, lava).
      if (wp === trailSpots[trailSpots.length - 1] && route && leg?.pos && descents < TRAIL_DESCENTS) {
        const top = route[leg.at]!;
        let j = leg.at;
        while (j + 1 < route.length && horizontalDistance(route[j + 1]!, top) <= 4) j++;
        const drop = Math.floor(top.y - route[j]!.y);
        if (drop >= 4 && horizontalDistance(self, top) <= 4 && self.y - top.y > -2 && self.y - top.y <= 4) {
          descents++;
          if (rolling) {
            await rt.body.navStop();
            rolling = undefined;
          }
          const went = await digDownHere(rt, ctx, Math.floor(self.y - route[j]!.y));
          ctx.log(`the way walked before goes ${drop} blocks down at ${fmtPos(top)}, with no path down: dug down ${went} where it stood`);
          if (went > 0) {
            routeAt = j;
            dugColumn = true;
            break;
          }
        }
      }
    }
    if (dugColumn && !started) {
      dugColumn = false;
      failures = 0;
      continue;
    }
    // No next leg from mid-stride: walk the one under way to its end, and plan again from there.
    const draining = !started && rolling !== undefined;
    if (draining) started = rolling;
    rolling = undefined;
    if (!started && opts.surface && left <= SURFACE_NEAR) {
      return `arrived ${fmtDistance(left)} from ${fmtPos(target)} on the level (no path closer from ${fmtPos(self)}) after ${segments} segment${segments === 1 ? "" : "s"}`;
    }
    if (!started) {
      failures++;
      ctx.log(`no path from ${fmtPos(self)} (${candidates.length} waypoints tried)`);
      // On the End's arrival platform, with void between it and the island: lay a bridge over. A1 (12-26) fell into the
      // void six times from it in 25 minutes trying by hand, and its first seven crystals then took two.
      if (!bridged && onEndPlatform(self) && horizontalDistance(target, { x: 0, y: 0, z: 0 }) < horizontalDistance(self, { x: 0, y: 0, z: 0 })) {
        bridged = true;
        ctx.log(await bridgeToIsland(rt, ctx, minHealth));
        failures = 0;
        continue;
      }
      // Far below and nearly underneath: dig a staircase down to its level, as branch_mine does, then walk on.
      // 12-12: the walker found no path down 39 blocks to a furnace 7 blocks to the side, by any waypoint.
      if (failures >= 3 && !descended && moves.allowDig && self.y - target.y > DESCENT && horizontalDistance(self, target) <= 24) {
        descended = true;
        failures = 0;
        const dx = target.x - self.x;
        const dz = target.z - self.z;
        const direction = Math.abs(dx) >= Math.abs(dz) ? (dx >= 0 ? "east" : "west") : dz >= 0 ? "south" : "north";
        ctx.log(`no path down to ${fmtPos(target)}: digging a staircase down to y ${target.y}, heading ${direction}`);
        try {
          const { branchMine } = await import("./mine.js");
          // A spiral around the target's column: a straight staircase ends as far to the side as it went down.
          const around = { x: Math.floor(target.x), z: Math.floor(target.z), radius: STAIR_RADIUS };
          ctx.log(await branchMine(rt, ctx, { ores: ["coal_ore"], count: 1, y: target.y, direction, descendOnly: true, around, maxSeconds: 600, minHealth }));
        } catch (err) {
          if (!(err instanceof JobFailure)) throw err;
          // Keep why each side was turned from (the notes after the first line): on 12-12 the log cut them off and
          // nobody could tell why the way down to the portal at y -52 ended 4 blocks under the surface.
          const [head, ...rest] = err.message.split("\n");
          stairNote = `${head!.replace(/:.*$/, "")}${rest.length ? ` (${rest.join("; ").slice(0, 300)})` : ""}`;
          ctx.log(`staircase: ${head!.slice(0, 160)}${rest.length ? `\n  ${rest.join("; ").slice(0, 300)}` : ""}`);
        }
        continue;
      }
      // No path off the spot it stands on, the way lying lower: dig straight down a few blocks and look again. R2
      // (12-17 15:43) stood at y 94 above ground at y 70 (on a tree it had cut, or a pillar), every travel_to and
      // explore said "no path from" there, and it walked off with set_movement and fell to its death.
      if (failures >= 3 && dugDown < DIG_DOWN_ROUNDS && moves.allowDig && target.y < self.y - 2) {
        dugDown++;
        const went = await digDownHere(rt, ctx, Math.min(DIG_DOWN_STEP, Math.floor(self.y - target.y)));
        if (went > 0) {
          failures = 0;
          ctx.log(`no path from ${fmtPos(self)}: dug straight down ${went} block${went > 1 ? "s" : ""} where it stood`);
          continue;
        }
      }
      if (failures >= 3) {
        const up = target.y - self.y > 6 ? " (to climb out from underground, dig_up goes straight up)" : "";
        const stair = stairNote ? `; the staircase down stopped: ${stairNote}` : "";
        throw new JobFailure(`no route toward ${fmtPos(target)} from ${fmtPos(self)}: ${noRouteHint(moves)}${up}${stair}`);
      }
      await ctx.sleep(400);
      continue;
    }
    // Keep the map growing along the way so later waypoints know the terrain height (while the walker walks).
    if (segments % OBSERVE_EVERY === 0 && segments > 0 && !draining) await rt.observe({ radius: 6 }).catch(() => undefined);
    // Hand over to the next leg before this one ends, unless it ends at the target.
    const handoff = !draining && started.pos !== target ? started.reach + HANDOFF : undefined;
    let end: string;
    try {
      end = await waitNavigation(rt, ctx, 95_000, { stopForPacks: true, awayFrom: opts.awayFrom, goal: target, handoff, breath: opts.breathStop !== false && /the_end$/.test(self.dimension), ...(long ? { digStepMs: DIG_STEP_MS } : {}) });
    } catch (err) {
      // Stopped by a wither skeleton within 4 blocks: fight it here rather than hand the stop to the model. The
      // model's next call came 10 to 20 s later, and the skeleton had killed the player by then (R2 12-14 16:52,
      // D1 18:21 and 18:53).
      if (!(err instanceof PackStop) || packFights >= 3) throw err;
      packFights++;
      // In the Nether, a wither skeleton or two of anything: dig in, not fight. On the walks to the blaze spawner a
      // stone sword lost to them again and again (D1 12-18 01:27 and 01:55, R2 01:24 against three; 8 of the 24
      // practice deaths of that night): more come from the fortress while one is fought, and each blow withers.
      const pack = Number(/^stopped: (\d+)/.exec(err.message)?.[1] ?? 1) >= 2;
      if (/the_nether$/.test((await rt.body.self()).dimension) && (pack || err.types.some((t) => /wither_skeleton/.test(t)))) {
        const dug = await digInFromMobs(rt, ctx).catch(() => "");
        if (dug && !/could not dig in/.test(dug)) {
          ctx.log(dug.split("; eat to full")[0]!);
          if (/still holding there/.test(dug)) throw new JobFailure(`${err.message.split(" — ")[0]}: ${dug.split("; eat to full")[0]} — stay in until it goes, then travel_to again`);
          const up = await digUp(rt, ctx, { maxBlocks: 4, minHealth: 1 }).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
          ctx.log(`out of the hole: ${up.slice(0, 120)}`);
          continue;
        }
      }
      ctx.log(`${err.types.map(shortId).join("/")} within 4 blocks: fighting before walking on`);
      ctx.log(await fight(rt, ctx, { types: err.types, radius: 6, maxSeconds: 45, minHealth }));
      continue;
    }
    segments++;
    if (end === "handoff") {
      failures = 0;
      rolling = started;
      continue;
    }
    if (end === "breath") {
      if (++breathWaits > TRAVEL_BREATH_WAITS) {
        throw new JobFailure(`the dragon's breath lies on the way at ${fmtPos(await rt.body.self())} again and again (${TRAVEL_BREATH_WAITS} waits): wait out of it for it to go (it lasts up to 30 s), or go round it`);
      }
      ctx.log(await waitOutBreath(rt, ctx));
      continue;
    }
    if (end === "reached") {
      failures = 0;
    } else {
      failures++;
      ctx.log(`segment toward ${fmtPos(started.pos)} ended: ${end}`);
      if (route && trailSpots.includes(started) && ++routeFails >= 2) {
        ctx.log("the way walked before is blocked: going on straight");
        route = undefined;
      }
      // A failed pillar step from off the middle of the cell: step to the middle and try again, once per cell.
      const cell = `${Math.floor(self.x)},${Math.floor(self.y)},${Math.floor(self.z)}`;
      if (end === "pillar_failed" && !centred.has(cell)) {
        centred.add(cell);
        if (await centreInCell(rt, ctx)) {
          failures--;
          ctx.log(`the pillar step failed off the middle of ${cell.replace(/,/g, " ")}: stepped to its middle (the body over the next column bumps its ceiling)`);
          continue;
        }
      }
      // A shaft climbed by pillaring that ends pillar_failed on every segment gains a block or two per segment: D1
      // (12-13) spent eleven travel_to jobs, 15 minutes, going from y 4 to y 52 that way, and R2 six earlier. dig_up's
      // staircase climbed 31 blocks in one job the same day. Switch to it once.
      if (end === "pillar_failed" && ++pillarFails >= 2 && !climbed && target.y - self.y > 4 && !/the_end$/.test(self.dimension)) {
        climbed = true;
        const up = Math.min(120, Math.ceil(target.y - self.y) + 1);
        ctx.log(`pillaring keeps failing: climbing up to ${up} blocks with dig_up's staircase`);
        try {
          ctx.log(await digUp(rt, ctx, { maxBlocks: up, minHealth }));
          failures = 0;
        } catch (err) {
          if (!(err instanceof JobFailure) || err.message.startsWith("stopped for safety")) throw err;
          ctx.log(`dig_up: ${err.message.slice(0, 160)}`);
        }
        continue;
      }
      // A mob in the column the pillar step puts its block in (or stands in) keeps the block out: E1 (12-30 21:52)
      // failed its pillar step at the island's cliff four times with an enderman 0.7 blocks off, and in practice an
      // enderman there made every step fail. Hit it off first, but never a piglin or a zombified piglin: one hit turns
      // its whole group on the player (FX2 12-31 18:56: five such fights by the portal, dead 25 s later).
      if (end === "pillar_failed" && pillarFights < 2) {
        const me = await rt.body.self();
        const inWay = (await rt.body.entities(3, ["hostile"]).catch(() => [] as NearbyEntity[])).find((m) => !PIGLINS.test(m.type) && horizontalDistance(m, me) <= 1.3 && m.y < me.y + 2.5 && m.y > me.y - 3);
        if (inWay) {
          pillarFights++;
          failures--;
          ctx.log(`${/^[aeiou]/.test(shortId(inWay.type)) ? "an" : "a"} ${shortId(inWay.type)} at ${fmtPos(inWay)} stands in the way of the pillar step: fighting it first`);
          ctx.log(await fight(rt, ctx, { types: [inWay.type], radius: 4, maxSeconds: 30, minHealth }).catch((err: unknown) => (err instanceof Error ? err.message : String(err))));
          continue;
        }
      }
      if (failures >= 4) throw new JobFailure(`navigation keeps failing near ${fmtPos(self)} (${end})`);
    }
  }
  throw new JobFailure(`gave up after ${segments} segments`);
}

// ----- dig up -----------------------------------------------------------------------------------

export interface DigUpOptions {
  maxBlocks?: number;
  minHealth?: number;
}

/** Cells above the head checked for open space, and the hop the walker is asked to make. */
const DIG_UP_PROBE = 12;
const DIG_UP_HOP = 3;
/** The walker's pillar blocks (LevelNavWorld.THROWAWAY), taken from the hotbar only. */
export const PILLAR_BLOCK = /^minecraft:(cobblestone|cobbled_deepslate|dirt|netherrack|andesite|diorite|granite|tuff|blackstone)$/;
/** Blocks that fall when the block under them goes. */
const FALLING = /^minecraft:(gravel|sand|red_sand|suspicious_sand|suspicious_gravel|[a-z_]+_concrete_powder)$/;

/** What keeps the walker from climbing, from the inventory: no pickaxe for stone, no pillar blocks in the hotbar. */
async function climbBlockers(rt: AgentRuntime, above: BlockProbe[]): Promise<string> {
  const inv = await rt.body.inventory();
  const all = [...inv.hotbar, ...inv.main];
  const missing: string[] = [];
  if (above.some((b) => b.requiresTool) && !all.some((s) => /_pickaxe$/.test(s.id))) {
    missing.push("you have no pickaxe for the stone overhead: craft one first (a stone_pickaxe takes 3 cobblestone and 2 sticks)");
  }
  if (!inv.hotbar.some((s) => PILLAR_BLOCK.test(s.id))) {
    missing.push(all.some((s) => PILLAR_BLOCK.test(s.id))
      ? "your pillar blocks (cobblestone, dirt...) are not in the hotbar: move some there"
      : "you have no pillar blocks (cobblestone, dirt...): mine some first");
  }
  return missing.length > 0 ? missing.join("; ") : "the walker never digs next to water or lava or under falling sand and gravel: try a column one block to the side";
}

/**
 * Straight up out of a cave or a deep shaft: dig the blocks overhead and pillar on throwaway blocks,
 * in hops of a few blocks. One walker request for a target far above runs out of its node budget
 * (it fans out sideways first, since a pillar costs more than a step), which left agents sealed in
 * underground with no route anywhere. Stops at open space above (the surface, or a big cave), at the
 * mapped surface height, or before water or lava overhead.
 */
export async function digUp(rt: AgentRuntime, ctx: JobContext, opts: DigUpOptions = {}): Promise<string> {
  const maxBlocks = opts.maxBlocks ?? 80;
  const minHealth = opts.minHealth ?? 6;
  const world = await rt.world();
  const start = await rt.body.self();
  const y0 = Math.floor(start.y);
  let failures = 0;
  let sidesteps = 0;
  // By hand a deepslate block takes 15 s and stone 7.5 s (a pickaxe: about 1 s): a staircase step digs up to three
  // blocks, so the 20 s step limit timed every bare-handed step out (12-13: R2 respawned with nothing at y -52 and
  // dug by hand in scripts for over 20 minutes instead).
  await pickaxeToHotbar(rt, ctx);
  const handOnly = !(await rt.body.inventory()).hotbar.some((s) => /_pickaxe$/.test(s.id));
  const stepS = handOnly ? 60 : 20;
  /** Step into a neighbouring column whose next blocks up hold no fluid and no falling block. */
  /** Breaks `cells` one after another with what is in hand; false at the first that will not go. */
  const breakByHand = async (cells: Pos[]): Promise<boolean> => {
    const bs = await rt.body.blocks(cells, { tool: true });
    for (const [n, cell] of cells.entries()) {
      const b = bs[n]!;
      if (b.air || (b.height ?? 1) === 0) continue;
      if (!b.loaded || (b.hardness ?? 0) < 0 || /water|lava/.test(b.id ?? "")) return false;
      if (b.bestSlot !== undefined) await rt.body.selectHotbar(b.bestSlot).catch(() => undefined);
      await rt.body.lookAt(centerOf(cell)).catch(() => undefined);
      await rt.body.breakBlock(cell).catch(() => undefined);
      const gone = await waitFor(ctx, async () => {
        const [now] = await rt.body.blocks([cell]);
        return !!now && (now.air === true || (now.height ?? 1) === 0);
      }, Math.min(30_000, 3000 + (b.hardness ?? 1) * 6000));
      if (!gone) {
        await rt.body.stopBreaking().catch(() => undefined);
        return false;
      }
    }
    return true;
  };
  const sidestep = async (x: number, y: number, z: number): Promise<boolean> => {
    sidesteps++;
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const col = await rt.body.blocks(Array.from({ length: DIG_UP_HOP + 2 }, (_, k) => ({ x: x + dx, y: y + k, z: z + dz })));
      if (col.some((b) => !b.loaded || /water|lava|gravel|sand|concrete_powder/.test(b.id ?? ""))) continue;
      let walked = true;
      try {
        await rt.body.pathTo({ x: x + dx, y, z: z + dz }, { reachRadius: 0.5, timeoutSeconds: stepS, allowDig: true, allowPillar: false, allowSwim: false });
      } catch (err) {
        if (!isNotFound(err)) throw err;
        walked = false;
      }
      if (walked) await waitNavigation(rt, ctx, (stepS + 5) * 1000);
      let s = await rt.body.self();
      // With no pickaxe the walker will not dig stone to the side: break the two cells by hand and step in (R2, 12-13:
      // water over its column at y 54, four blocks under the grass, and every dig_up ended "dig up a column one
      // block to the side" for half an hour).
      if (handOnly && !(Math.floor(s.x) === x + dx && Math.floor(s.z) === z + dz)) {
        const [floor] = await rt.body.blocks([{ x: x + dx, y: y - 1, z: z + dz }]);
        if (floor && !floor.air && (floor.height ?? 1) > 0 && !/water|lava/.test(floor.id ?? "")
          && (await breakByHand([{ x: x + dx, y: y + 1, z: z + dz }, { x: x + dx, y, z: z + dz }]))) {
          await rt.body.pathTo({ x: x + dx, y, z: z + dz }, { reachRadius: 0.4, timeoutSeconds: 8, allowDig: false, allowPillar: false, allowSwim: false }).catch(() => undefined);
          await waitNavigation(rt, ctx, 10_000);
          s = await rt.body.self();
        }
      }
      if (Math.floor(s.x) === x + dx && Math.floor(s.z) === z + dz) {
        ctx.log(`no way up at ${fmtPos({ x, y, z })}: moved over to ${fmtPos({ x: x + dx, y: Math.floor(s.y), z: z + dz })}`);
        return true;
      }
    }
    return false;
  };
  /**
   * One step up a staircase: one block up and one across, the way a player digs out without pillaring. On 12-12
   * every 3-block hop up a column failed after the first one, each sidestep bought one more hop, and dig_up ended
   * "no way up" three times in ten minutes at y 25 to 43.
   */
  let stairDir = 0;
  let stairs = 0;
  let stairRun = 0;
  const DIRS4 = [[1, 0], [0, 1], [-1, 0], [0, -1]] as const;
  const stairUp = async (x: number, y: number, z: number): Promise<boolean> => {
    for (let k = 0; k < 4; k++) {
      const d = (stairDir + k) % 4;
      const [dx, dz] = DIRS4[d]!;
      const col = await rt.body.blocks([1, 2, 3].map((h) => ({ x: x + dx, y: y + h, z: z + dz })));
      if (col.some((b) => !b.loaded || /water|lava|gravel|sand|concrete_powder/.test(b.id ?? ""))) continue;
      try {
        await rt.body.pathTo({ x: x + dx, y: y + 1, z: z + dz }, { reachRadius: 0.5, timeoutSeconds: stepS, allowDig: true, allowPillar: false, allowSwim: false });
      } catch (err) {
        if (!isNotFound(err)) throw err;
        continue;
      }
      await waitNavigation(rt, ctx, (stepS + 5) * 1000);
      if (Math.floor((await rt.body.self()).y) > y) {
        if (stairs++ === 0) ctx.log(`no hop up at ${fmtPos({ x, y, z })}: climbing a staircase instead`);
        stairDir = d;
        return true;
      }
    }
    return false;
  };
  /**
   * One staircase step dug by hand, block by block, without the walker's search: by hand a block costs the walker
   * so much that it walks fifty blocks round through caves rather than dig two (12-13: R2's bare-handed dig_up
   * "climbed" -13 and ended 53 blocks away, three times). Breaks the block over the head and the two in front, then
   * steps up onto the block in front.
   */
  let handSteps = 0;
  const handStep = async (x: number, y: number, z: number): Promise<boolean> => {
    for (let k = 0; k < 4; k++) {
      const d = (stairDir + k) % 4;
      const [dx, dz] = DIRS4[d]!;
      const dig = [{ x, y: y + 2, z }, { x: x + dx, y: y + 1, z: z + dz }, { x: x + dx, y: y + 2, z: z + dz }];
      const around = await rt.body.blocks([...dig, { x: x + dx, y, z: z + dz }, { x, y: y + 3, z }, { x: x + dx, y: y + 3, z: z + dz }], { tool: true });
      if (around.some((b) => !b.loaded || /water|lava/.test(b.id ?? ""))) continue;
      // Gravel or sand two blocks over the head would fall onto the player once the block under it is dug; one
      // that only refills the cell being dug is dug again, and by hand it digs in a moment (12-13: a gravel layer
      // under the grass turned every side away with the surface three blocks up).
      if (FALLING.test(around[4]!.id ?? "")) continue;
      const floor = around[3]!;
      if (floor.air || (floor.height ?? 1) === 0) continue;
      let open = true;
      for (const [n, cell] of dig.entries()) {
        const b = around[n]!;
        if (b.air || (b.height ?? 1) === 0) continue;
        if ((b.hardness ?? 0) < 0) {
          open = false;
          break;
        }
        if (b.bestSlot !== undefined) await rt.body.selectHotbar(b.bestSlot).catch(() => undefined);
        await rt.body.lookAt(centerOf(cell)).catch(() => undefined);
        await rt.body.breakBlock(cell).catch(() => undefined);
        let gone = false;
        for (let refill = 0; refill < 8 && !gone; refill++) {
          if (refill > 0) {
            const [now] = await rt.body.blocks([cell]);
            if (!now || !FALLING.test(now.id ?? "")) break;
            await rt.body.lookAt(centerOf(cell)).catch(() => undefined);
            await rt.body.breakBlock(cell).catch(() => undefined);
          }
          gone = await waitFor(ctx, async () => {
            const [now] = await rt.body.blocks([cell]);
            return !!now && (now.air === true || (now.height ?? 1) === 0);
          }, Math.min(30_000, 3000 + (b.hardness ?? 1) * 6000));
          if (gone) {
            await ctx.sleep(600); // a falling block above takes a moment to land in the cell
            const [now] = await rt.body.blocks([cell]);
            gone = !!now && (now.air === true || (now.height ?? 1) === 0);
          }
        }
        if (!gone) {
          await rt.body.stopBreaking().catch(() => undefined);
          open = false;
          break;
        }
      }
      if (!open) continue;
      await rt.body.pathTo({ x: x + dx, y: y + 1, z: z + dz }, { reachRadius: 0.4, timeoutSeconds: 8, allowDig: false, allowPillar: false, allowSwim: false }).catch(() => undefined);
      await waitNavigation(rt, ctx, 10_000);
      if (Math.floor((await rt.body.self()).y) > y) {
        if (handSteps++ === 0) {
          ctx.log(handOnly ? `no pickaxe: digging a staircase by hand from ${fmtPos({ x, y, z })}`
            : `the walker found no step up at ${fmtPos({ x, y, z })}: digging the staircase block by block`);
        }
        stairDir = d;
        return true;
      }
    }
    return false;
  };
  for (let i = 0; i < 200; i++) {
    ctx.checkpoint();
    const self = await vitals(rt, minHealth);
    const x = Math.floor(self.x);
    const y = Math.floor(self.y);
    const z = Math.floor(self.z);
    const climbed = y - y0;
    ctx.progress(`at y ${y} (${climbed >= 0 ? "+" : ""}${climbed})`);
    const above = await rt.body.blocks(Array.from({ length: DIG_UP_PROBE }, (_, k) => ({ x, y: y + 2 + k, z })), { tool: true });
    const liquid = above.slice(0, DIG_UP_HOP).find((b) => /water|lava/.test(b.id ?? ""));
    if (liquid) {
      if (sidesteps < 3 && (await sidestep(x, y, z))) continue;
      throw new JobFailure(`${shortId(liquid.id!)} at ${fmtPos(liquid)} right above you (climbed ${climbed}): dig up a column one block to the side instead`);
    }
    if (above.every((b) => b.loaded && (b.air || b.height === 0))) {
      return `open space above at ${fmtPos(self)} after climbing ${climbed} blocks (the surface, or a big cave)`;
    }
    const { cx, cz } = chunkOf(self);
    const surface = rt.map.get(world, self.dimension, cx, cz)?.y;
    if (surface != null && y >= surface) return `at the mapped surface height (y ${surface}) at ${fmtPos(self)} after climbing ${climbed} blocks`;
    if (climbed >= maxBlocks) return `climbed ${climbed} blocks to ${fmtPos(self)} (maxBlocks) without reaching open space`;
    // By hand, a step dug block by block first; where none can be dug (water, gravel, open air round it), the
    // walker's ways below.
    if (handOnly && (await handStep(x, y, z))) {
      failures = 0;
      continue;
    }
    // On a staircase already: keep on it for a while rather than asking for a hop that failed just now.
    if (stairRun > 0) {
      stairRun--;
      if (await stairUp(x, y, z)) continue;
      stairRun = 0;
    }
    // A hop straight up needs pillar blocks under the feet; without them the walker wandered off through caves
    // looking for another way (12-13: R2, bare-handed with none, ended 872 s later 7 blocks lower and 24 blocks
    // away). Climb the staircase instead.
    if (!(await rt.body.inventory()).hotbar.some((s) => PILLAR_BLOCK.test(s.id))) {
      if (await stairUp(x, y, z)) {
        failures = 0;
        stairRun = 6;
        continue;
      }
      if (sidesteps < 3 && (await sidestep(x, y, z))) continue;
      // With a pickaxe too: the walker turns from every column with gravel in its next blocks up, and in a pocket
      // of gravel that is every side (B1 12-28 16:12, 460 88 1625 under a hill: gravel east, south and north, no floor
      // west; travel_to's climb-out, its 30 waypoints and dig_up all ended there). Digging the step by hand takes
      // the gravel out until it stops falling.
      if (!handOnly && (await handStep(x, y, z))) {
        failures = 0;
        continue;
      }
      if (++failures >= 3) {
        throw new JobFailure(`no way up from ${fmtPos(self)} (climbed ${climbed}): ${await climbBlockers(rt, above.slice(0, DIG_UP_HOP))}`);
      }
      await ctx.sleep(400);
      continue;
    }
    try {
      await rt.body.pathTo({ x, y: y + DIG_UP_HOP, z }, { reachRadius: 0.8, timeoutSeconds: handOnly ? 150 : 60, allowDig: true, allowPillar: true, allowSwim: false });
    } catch (err) {
      if (!isNotFound(err)) throw err;
      // Water, lava or gravel over this column: move one block over and climb there (12-11: thirty dig_up calls
      // ended "no way up ... try a column one block to the side", and the model then did just that by hand).
      if (await stairUp(x, y, z)) {
        failures = 0;
        stairRun = 6;
        continue;
      }
      if (sidesteps < 3 && (await sidestep(x, y, z))) continue;
      // With a pickaxe too: the walker turns from every column with gravel in its next blocks up, and in a pocket
      // of gravel that is every side (B1 12-28 16:12, 460 88 1625 under a hill: gravel east, south and north, no floor
      // west; travel_to's climb-out, its 30 waypoints and dig_up all ended there). Digging the step by hand takes
      // the gravel out until it stops falling.
      if (!handOnly && (await handStep(x, y, z))) {
        failures = 0;
        continue;
      }
      if (++failures >= 3) {
        throw new JobFailure(`no way up from ${fmtPos(self)} (climbed ${climbed}): ${await climbBlockers(rt, above.slice(0, DIG_UP_HOP))}`);
      }
      await ctx.sleep(400);
      continue;
    }
    const end = await waitNavigation(rt, ctx, handOnly ? 155_000 : 65_000);
    const after = Math.floor((await rt.body.self()).y);
    if (end === "reached" || after > y) {
      failures = 0;
    } else if (++failures >= 4) {
      throw new JobFailure(`stuck at ${fmtPos(self)} (climbed ${climbed}): the hop up ended ${end}`);
    }
  }
  throw new JobFailure("gave up after 200 hops");
}

// ----- explore ----------------------------------------------------------------------------------

export interface ExploreOptions {
  legs?: number;
  radius?: number;
  minHealth?: number;
}

/** Repeatedly walk to the best frontier chunk, mapping and remembering what comes into view. */
export async function explore(rt: AgentRuntime, ctx: JobContext, opts: ExploreOptions = {}): Promise<string> {
  const legs = opts.legs ?? 4;
  const world = await rt.world();
  const places: Memory[] = [];
  const rare = new Map<string, number>();
  let newChunks = 0;
  let travelled = 0;
  const summary = (why: string) => {
    const lines = [`${why}: ${travelled} leg${travelled === 1 ? "" : "s"}, +${newChunks} chunks mapped`];
    if (places.length > 0) lines.push(`new places: ${places.slice(0, 15).map((m) => `#${m.id} ${m.title} @ ${m.pos ? fmtPos(m.pos) : "?"}`).join(" · ")}`);
    if (rare.size > 0) lines.push(`ores seen: ${fmtItems(Object.fromEntries(rare))}`);
    return lines.join("\n");
  };
  for (let leg = 0; leg < legs; leg++) {
    ctx.checkpoint();
    const { report, at } = await rt.observe({ radius: 8 });
    newChunks += report.newChunks;
    places.push(...report.added);
    for (const [id, n] of Object.entries(report.resources)) if (/_ore$|ancient_debris$/.test(id)) rare.set(id, Math.max(rare.get(id) ?? 0, n));

    const blockedKey = `explore.blocked.${at.dim}`;
    const blocked = new Set(rt.kv.get<string[]>(world, blockedKey) ?? []);
    const headingKey = `explore.heading.${at.dim}`;
    const heading = rt.kv.get<{ dx: number; dz: number }>(world, headingKey);
    const frontier = rt.map
      .frontier(world, at.dim, at, { radius: opts.radius ?? 48, ...(heading ? { heading } : {}) })
      .filter((f) => !blocked.has(`${f.cx},${f.cz}`));
    const next = frontier[0];
    if (!next) return summary(`nothing left to explore within ${opts.radius ?? 48} chunks`);
    rt.kv.set(world, headingKey, { dx: next.target.x - at.x, dz: next.target.z - at.z });
    ctx.progress(`leg ${leg + 1}/${legs} → ${fmtPos(next.target)} (frontier chunk ${next.cx},${next.cz})`);
    try {
      await travel(rt, ctx, next.target, { reach: 4, ...(opts.minHealth !== undefined ? { minHealth: opts.minHealth } : {}) });
      travelled++;
    } catch (err) {
      if (!(err instanceof JobFailure) || err.message.startsWith("stopped for safety")) throw err;
      blocked.add(`${next.cx},${next.cz}`);
      rt.kv.set(world, blockedKey, [...blocked].slice(-500));
      ctx.log(`frontier ${next.cx},${next.cz} unreachable: ${err.message}`);
    }
  }
  const { report } = await rt.observe({ radius: 8 });
  newChunks += report.newChunks;
  places.push(...report.added);
  return summary("done");
}

// ----- collect ----------------------------------------------------------------------------------

export interface CollectOptions {
  blocks: string[];
  count: number;
  radius?: number;
  maxSeconds?: number;
  minHealth?: number;
  /** Tunnel to buried blocks (and dig on the way to exposed ones). Default true. */
  dig?: boolean;
}

/** Buried blocks are only tunnelled to when this close: a long tunnel is better planned by the model. */
const BURIED_RANGE = 16;

function itemDelta(before: Record<string, number>, after: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, n] of Object.entries(after)) {
    const d = n - (before[id] ?? 0);
    if (d > 0) out[id] = d;
  }
  return out;
}

const sumCounts = (m: Record<string, number>): number => Object.values(m).reduce((a, b) => a + b, 0);

/** Find, reach and mine `count` blocks of the given types, picking up the drops. */
export async function collect(rt: AgentRuntime, ctx: JobContext, opts: CollectOptions): Promise<string> {
  const ids = opts.blocks.map(fullId);
  const keepIds = [...ids, "minecraft:flint"];
  await makeRoom(rt, ctx, 3, keepIds);
  const radius = opts.radius ?? 48;
  const minHealth = opts.minHealth ?? 6;
  const dig = opts.dig ?? true;
  const deadline = Date.now() + (opts.maxSeconds ?? 300) * 1000;
  const before = await rt.body.itemCounts();
  const skip = new Set<string>();
  let broken = 0;
  let misses = 0;
  const what = ids.map(shortId).join("/");
  const done = async (prefix: string) => {
    const gained = itemDelta(before, await rt.body.itemCounts());
    return `${prefix}: broke ${broken}/${opts.count} ${what}; inventory +${fmtItems(gained) || "nothing"}`;
  };

  const guard = new Guard(rt, ctx);
  const mined: Pos[] = [];
  const visited = new Set<string>();
  /**
   * Nothing in sight: go to the nearest chunk the map counted some in (from earlier scans), up to 3 times. On 12-11
   * collect failed "no oak_log in sight" five times in half an hour near a village while the map knew trees 30 to
   * 130 blocks away; the model then explored or gave up on the wood.
   */
  const toMapped = async (self: SelfState): Promise<boolean> => {
    if (visited.size >= 3 || !/(_log|_stem)$/.test(ids[0] ?? "")) return false;
    const world = await rt.world();
    const found = rt.map
      .findResources(world, self.dimension, ids.map(shortId), self, 12)
      // Logs in an ocean chunk are a shipwreck's on the sea floor, not trees: on 12-18 R2's collect jobs went four times
      // to a cold_ocean chunk "where the map counted oak_log×22" and found none in sight there (35 minutes for 4 logs).
      .filter((r) => !visited.has(`${r.chunk.cx},${r.chunk.cz}`) && r.distance > 12 && r.distance <= 192 && !/ocean/.test(r.chunk.biome ?? ""))
      .sort((a, b) => a.distance - 12 * sumCounts(a.matches) - (b.distance - 12 * sumCounts(b.matches)));
    const best = found[0];
    if (!best) return false;
    visited.add(`${best.chunk.cx},${best.chunk.cz}`);
    // Trees stand on the surface. A chunk the map has no surface height for (rivers, half the map) took the player's
    // own height: on 12-12 a collect started at y 31 walked through caves to "392 31 24", fought zombies and
    // skeletons on the way, and left the player at 4 health. Take a neighbour's height, else sea level, and climb
    // out first when the player is underground.
    const near = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => rt.map.get(world, self.dimension, best.chunk.cx + dx!, best.chunk.cz + dz!)?.y).find((y) => y != null);
    const to = { x: best.chunk.cx * 16 + 8, y: best.chunk.y ?? near ?? Math.max(Math.floor(self.y), 63), z: best.chunk.cz * 16 + 8 };
    ctx.log(`no ${what} in sight: going to ${fmtPos(to)}, where the map counted ${fmtItems(best.matches, 3)}`);
    if (self.y < to.y - 6) {
      ctx.log(`underground (y ${Math.floor(self.y)}): climbing out first`);
      try {
        ctx.log(await digUp(rt, ctx, { minHealth }));
      } catch (e) {
        if (!(e instanceof JobFailure)) throw e;
        ctx.log(`could not climb out: ${e.message.slice(0, 120)}`);
      }
    }
    try {
      await travel(rt, ctx, to, { reach: 8, minHealth });
    } catch (e) {
      if (e instanceof JobFailure) ctx.log(`could not get there: ${e.message.slice(0, 120)}`);
      else throw e;
    }
    return true;
  };
  while (broken < opts.count) {
    ctx.checkpoint();
    if (Date.now() > deadline) throw new JobFailure(await done("time limit reached"));
    await guard.check();
    const self = await vitals(rt, minHealth);
    const eye = eyeOf(self);
    const { scan } = await rt.observe({ radius: Math.max(1, Math.ceil(radius / 16)), find: ids, findLimit: 64 });
    const candidates = (scan.found ?? []).filter((b) => !skip.has(posKey(b)) && distance(b, self) <= radius);
    const byDistance = (a: Pos, b: Pos) => distance(centerOf(a), eye) - distance(centerOf(b), eye);
    const exposed = candidates.filter((b) => b.exposed !== false).sort(byDistance);
    // With nothing exposed left, tunnel to the nearest buried one, but only a short way.
    const buried = dig ? candidates.filter((b) => b.exposed === false && distance(b, self) <= BURIED_RANGE).sort(byDistance) : [];
    const block = exposed[0] ?? buried[0];
    const tunnel = !exposed[0] && block !== undefined;
    if (!block) {
      const far = candidates[0];
      if (!far && (await toMapped(self))) continue;
      if (!far && scan.lineOfSight) await retireSpots(rt, ctx, self, ids);
      throw new JobFailure(
        far
          ? await done(
              `only buried ${what} left within ${radius}m (${candidates.length}, e.g. ${fmtPos(far)}), ` +
                (dig ? `none within ${BURIED_RANGE}m to tunnel to — travel_to closer first` : "and digging is off — dig toward it"),
            )
          : await done(
              scan.lineOfSight
                ? `no ${what} in sight within ${radius}m (only blocks you can see count) — explore caves, ravines or cliffs, ` +
                    `or dig a tunnel or branch mine at the right depth to expose some, or recall where you saw some`
                : `no ${what} within ${radius}m — explore, or recall where you saw some`,
            ),
      );
    }

    const [probe] = await rt.body.blocks([block], { tool: true });
    if (!probe || !probe.loaded || probe.air || !probe.id || !ids.includes(probe.id)) {
      skip.add(posKey(block));
      continue;
    }
    if (probe.canHarvest === false) {
      throw new JobFailure(await done(`${shortId(probe.id)} drops nothing without the right tool, and no hotbar item can harvest it`));
    }
    // Lava beside or over the block pours out through the hole onto the player: on 12-13 a stone dug at 1186 62 615
    // let lava out and the player burned to death in four seconds, 70 blocks from the nearest bed.
    const sides = await rt.body.blocks([{ ...block, y: block.y + 1 }, { ...block, y: block.y - 1 }, { ...block, x: block.x + 1 }, { ...block, x: block.x - 1 }, { ...block, z: block.z + 1 }, { ...block, z: block.z - 1 }]);
    if (sides.some((b) => /lava/.test(b.id ?? ""))) {
      skip.add(posKey(block));
      ctx.log(`left ${shortId(probe.id)} @ ${fmtPos(block)}: lava next to it`);
      continue;
    }
    if (probe.bestSlot !== undefined && probe.bestSlot !== self.selectedSlot) await rt.body.selectHotbar(probe.bestSlot);

    const centre = centerOf(block);
    // A buried block is dug right up to, so the hole (and its drop) joins the tunnel.
    if (tunnel ? horizontalDistance(self, centre) > 1.6 || Math.abs(self.y - block.y) > 1.5 : distance(eye, centre) > REACH - 0.3) {
      ctx.progress(`${tunnel ? "tunnelling" : "walking"} to ${shortId(probe.id)} @ ${fmtPos(block)}`);
      try {
        await rt.body.pathTo(block, { reachRadius: tunnel ? 1.5 : 3.5, timeoutSeconds: tunnel ? 90 : 40, allowDig: dig });
        await waitNavigation(rt, ctx, tunnel ? 95_000 : 45_000);
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
      const now = eyeOf(await rt.body.self());
      if (distance(now, centre) > REACH - 0.2) {
        skip.add(posKey(block));
        if (++misses > 10) throw new JobFailure(await done("too many unreachable targets"));
        ctx.log(`could not get within reach of ${fmtPos(block)}`);
        continue;
      }
    }

    ctx.progress(`mining ${shortId(probe.id)} @ ${fmtPos(block)} (${broken}/${opts.count})`);
    const carried = totalItems(await rt.body.itemCounts());
    await rt.body.lookAt(centre);
    await rt.body.breakBlock(block);
    const limitMs = Math.min(30_000, 3000 + (probe.hardness ?? 1) * 6000);
    const broke = await waitFor(ctx, async () => {
      await guard.check();
      const [b] = await rt.body.blocks([block]);
      return !!b && (b.air === true || b.id !== probe.id);
    }, limitMs);
    if (!broke) {
      await rt.body.stopBreaking().catch(() => undefined);
      skip.add(posKey(block));
      ctx.log(`${shortId(probe.id)} @ ${fmtPos(block)} did not break in ${Math.round(limitMs / 1000)}s`);
      if (++misses > 10) throw new JobFailure(await done("too many blocks would not break"));
      continue;
    }
    broken++;
    mined.push(block);
    ctx.log(`broke ${shortId(probe.id)} @ ${fmtPos(block)}`);
    if (!(await pickUpDrops(rt, ctx, [block], carried))) {
      // Most often a full inventory: make room and walk over it again.
      await makeRoom(rt, ctx, 3, keepIds);
      if (!(await pickUpDrops(rt, ctx, [block], totalItems(await rt.body.itemCounts())))) ctx.log(`the drop at ${fmtPos(block)} is still on the ground`);
    }
  }
  // Anything that bounced away or fell while other blocks were mined.
  await pickUpDrops(rt, ctx, mined, totalItems(await rt.body.itemCounts()), 8);
  return done("done");
}

/**
 * Mark remembered spots of these blocks near `self` gone once a collect finds none left there. On 12-12 a gravel
 * patch the model remembered was dug out, and it went back to it three times in 20 minutes ("no gravel in sight"),
 * the memory still first in recall.
 */
async function retireSpots(rt: AgentRuntime, ctx: JobContext, self: SelfState, ids: string[]): Promise<void> {
  const world = await rt.world();
  const names = ids.map(shortId).map((n) => n.replace(/_/g, " "));
  const near = rt.memory
    .inBox(world, self.dimension, Math.floor(self.x) - 24, Math.floor(self.x) + 24, Math.floor(self.z) - 24, Math.floor(self.z) + 24)
    .filter((m) => m.status !== "gone" && m.kind !== "container")
    .filter((m) => {
      const text = `${m.title} ${m.body} ${m.tags.join(" ")}`.toLowerCase().replace(/_/g, " ");
      return names.some((n) => text.includes(n));
    });
  for (const m of near) {
    rt.memory.update(world, m.id, { status: "gone", body: `${m.body}${m.body ? " " : ""}(collect found none left here)` });
    ctx.log(`memory #${m.id} "${m.title}": none left there, marked gone`);
  }
}

/**
 * Walk onto dropped items lying near `spots` until the inventory grows. Items are located through
 * the client's entity list: a drop is never exactly where its block was (it falls, bounces), and
 * the pickup range around the player is barely more than a block.
 */
export async function pickUpDrops(rt: AgentRuntime, ctx: JobContext, spots: Pos[], carried: number, maxWalks = 3, within = 4): Promise<boolean> {
  let got = false;
  const missed = new Set<string>();
  for (let walk = 0; walk < maxWalks; walk++) {
    ctx.checkpoint();
    let drops: NearbyEntity[] = [];
    // A fresh drop appears a tick or two after the block breaks.
    for (let look = 0; look < 3 && drops.length === 0; look++) {
      try {
        drops = (await rt.body.entities(16, ["item"])).filter((e) => !missed.has(e.uuid) && spots.some((s) => horizontalDistance(e, centerOf(s)) <= within && Math.abs(e.y - s.y) <= within));
      } catch {
        return got; // perception unavailable (older mod)
      }
      if (drops.length === 0) await ctx.sleep(250);
    }
    // The ore's drop before the stone around it: R2 (12-14) broke 17 iron ores in three branch_mine jobs and came
    // away with 8 raw iron, walking to whichever drop came first and counting any item picked up as success.
    const junk = (e: NearbyEntity): number => (e.item && (JUNK.test(e.item.id) || BULK.test(e.item.id)) ? 1 : 0);
    drops.sort((a, b) => junk(a) - junk(b) || a.distance - b.distance);
    const drop = drops[0];
    if (!drop) return got;
    const want = drop.item?.id;
    const had = want ? ((await rt.body.itemCounts())[want] ?? 0) : 0;
    // The middle of the drop's cell: an ore mined out of the tunnel floor leaves its drop in a one-block pit, and
    // only standing in it picks it up. R2 (12-14 13:25) broke four iron ores a block under its tunnel and came away
    // with one raw iron ("the drop ... is still on the ground" three times). With no walk there, dig the step in.
    const cell = { x: Math.floor(drop.x) + 0.5, y: Math.floor(drop.y + 0.2), z: Math.floor(drop.z) + 0.5 };
    for (const allowDig of [false, true]) {
      try {
        await rt.body.pathTo(cell, { reachRadius: 0.5, timeoutSeconds: 10, allowDig, allowPillar: false });
        await waitNavigation(rt, ctx, 12_000);
        break;
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
    }
    // Fresh drops cannot be picked up for 10 ticks; wait until the inventory actually grows.
    if (await waitFor(ctx, async () => {
      const now = await rt.body.itemCounts();
      return want ? (now[want] ?? 0) > had : totalItems(now) > carried;
    }, 1500, 250)) {
      got = true;
      carried = totalItems(await rt.body.itemCounts());
    } else missed.add(drop.uuid);
  }
  return got;
}

const ARMOR_SLOTS: [RegExp, string][] = [[/_helmet$/, "helmet"], [/_chestplate$/, "chest"], [/_leggings$/, "legs"], [/_boots$/, "boots"]];

/**
 * Get back what a death dropped: walk to `spot`, onto every dropped item within `radius` of it, then put on the
 * armor picked up. The supervisor's fetch after a death was a model episode, and it got the items back once in 15
 * (R2 12-12 to 12-14), 13 times at its time limit, several within 50 blocks: the episode spent its minutes on
 * recall, scripts and waiting while the items aged. Each loss sent the run back to mining iron and gold (44 of its
 * 65 hours of stage work were stages done again after a death).
 */
export async function pickUpItemsAt(rt: AgentRuntime, ctx: JobContext, spot: Pos, opts: { radius?: number; maxSeconds?: number } = {}): Promise<string> {
  const radius = opts.radius ?? 8;
  const deadline = Date.now() + (opts.maxSeconds ?? 240) * 1000;
  const startCounts = await rt.body.itemCounts();
  const center = centerOf(spot);
  const near = (p: Pos): boolean => horizontalDistance(p, center) <= radius && Math.abs(p.y - spot.y) <= 6;
  const me = await rt.body.self();
  if (horizontalDistance(me, center) > 4 || Math.abs(me.y - spot.y) > 3) {
    ctx.log(await travel(rt, ctx, spot, { reach: 1, sprint: true, minHealth: 3 }));
  }
  const missed = new Set<string>();
  let walks = 0;
  // A full inventory picks nothing up: E2 (2027-01-01) walked onto its pearls eight times, "picked up 0 items".
  const roomFor = async (): Promise<void> => {
    if ((await freeSlots(rt)) > 0) return;
    const lying = (await rt.body.entities(radius + 8, ["item"]).catch(() => [] as NearbyEntity[])).filter((e) => near(e) && e.item);
    const wanted = lying.filter((e) => !JUNK.test(e.item!.id) && !BULK.test(e.item!.id)).sort((a, b) => a.distance - b.distance);
    if (!wanted.length) return;
    await makeRoom(rt, ctx, 2, wanted.map((e) => e.item!.id), wanted[0]).catch(() => undefined);
  };
  await roomFor();
  let roomAgain = 0;
  while (Date.now() < deadline && walks < 60) {
    ctx.checkpoint();
    const items = (await rt.body.entities(radius + 8, ["item"])).filter((e) => !missed.has(e.uuid) && near(e)).sort((a, b) => a.distance - b.distance);
    const drop = items[0];
    if (!drop) break;
    walks++;
    const had = totalItems(await rt.body.itemCounts());
    const cell = { x: Math.floor(drop.x) + 0.5, y: Math.floor(drop.y + 0.2), z: Math.floor(drop.z) + 0.5 };
    for (const allowDig of [false, true]) {
      try {
        await rt.body.pathTo(cell, { reachRadius: 0.5, timeoutSeconds: 10, allowDig, allowPillar: false });
        await waitNavigation(rt, ctx, 12_000);
        break;
      } catch (err) {
        if (err instanceof PackStop) throw err;
        if (!isNotFound(err) && !(err instanceof JobFailure)) throw err;
      }
    }
    if (!(await waitFor(ctx, async () => totalItems(await rt.body.itemCounts()) > had, 1500, 250))) {
      if (roomAgain < 3 && (await freeSlots(rt)) === 0) {
        roomAgain++;
        await roomFor();
        continue;
      }
      missed.add(drop.uuid);
    }
  }
  // Armor back on: the golden piece first for the feet (piglins), iron or better elsewhere.
  const wore: string[] = [];
  const eq = ((await rt.body.equipment().catch(() => undefined)) ?? {}) as Record<string, { id?: string } | undefined>;
  for (const [re, slot] of ARMOR_SLOTS) {
    if (eq[slot]?.id) continue;
    const inv = await rt.body.inventory();
    const pieces = [...inv.hotbar, ...inv.main].filter((x) => re.test(x.id)).sort((a, b) => armorRank(b.id, slot) - armorRank(a.id, slot));
    if (!pieces[0]) continue;
    await holdItem(rt, pieces[0].id);
    await rt.body.useItem().catch(() => undefined);
    wore.push(shortId(pieces[0].id));
  }
  // Gains only: the junk thrown for room is not "picked up" negative.
  const endCounts = await rt.body.itemCounts();
  const got = Object.entries(endCounts).reduce((n, [id, c]) => n + Math.max(0, c - (startCounts[id] ?? 0)), 0) + wore.length;
  const left = (await rt.body.entities(radius + 8, ["item"]).catch(() => [] as NearbyEntity[])).filter(near).length;
  // What killed the player usually waits by the spot: D1 (12-14 21:56) had its 654 items and its iron armor back
  // in 88 s, then ran from the wither skeleton beside it and died in lava eight seconds later. Armed again, fight
  // what stands at arm's length.
  let after = "";
  const close = (await rt.body.entities(6, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => !/creeper|ghast/.test(m.type) && !PROVOKABLE.test(m.type));
  if (close.length) {
    try {
      after = `; then ${await fight(rt, ctx, { types: [...new Set(close.map((m) => m.type))], radius: 8, maxSeconds: 45, minHealth: 6 })}`;
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      after = `; then ${err.message}`;
    }
  }
  // A pack still about (a zombie cave, a dungeon): go back the way the player came rather than stand there.
  // R2 (12-15 08:49 and 09:32) had its items back twice by the same zombies and died three seconds after the job.
  const self = await rt.body.self().catch(() => undefined);
  const pack = (await rt.body.entities(12, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => !/creeper|ghast/.test(m.type) && !PROVOKABLE.test(m.type));
  if (self && pack.length && (pack.length >= 2 || self.health < 10)) {
    const back = horizontalDistance(self, me);
    if (back > 8) {
      const f = Math.min(1, 24 / back);
      const to = { x: Math.round(self.x + (me.x - self.x) * f), y: Math.floor(me.y + (self.y - me.y) * (1 - f)), z: Math.round(self.z + (me.z - self.z) * f) };
      ctx.log(`${pack.length} ${shortId(pack[0]!.type)}${pack.length > 1 ? "s" : ""} still about at health ${self.health.toFixed(0)}: going back the way I came, to ${fmtPos(to)}`);
      try {
        await travel(rt, ctx, to, { reach: 3, sprint: true, minHealth: 1 });
        after += `; then went back from ${pack.length} ${shortId(pack[0]!.type)}${pack.length > 1 ? "s" : ""} to ${fmtPos(to)}`;
      } catch (err) {
        if (!(err instanceof JobFailure)) throw err;
        after += `; then could not get away (${err.message.slice(0, 100)})`;
      }
    }
  }
  return `picked up ${got} item${got === 1 ? "" : "s"} around ${fmtPos(spot)}${wore.length ? `, put on ${wore.join(", ")}` : ""}${left ? `; ${left} still lying there` : "; nothing left there"}${after}`;
}

function armorRank(id: string, slot: string): number {
  if (slot === "boots" && /golden/.test(id)) return 10;
  return ["leather", "golden", "chainmail", "iron", "diamond", "netherite"].findIndex((m) => id.includes(m));
}

export function totalItems(counts: Record<string, number>): number {
  return Object.values(counts).reduce((a, b) => a + b, 0);
}

// ----- containers -------------------------------------------------------------------------------

/** Item id → count over the container part of an open menu. */
export function containerItems(st: ContainerState): Record<string, number> {
  const items: Record<string, number> = {};
  for (const s of st.slots) items[s.id] = (items[s.id] ?? 0) + s.count;
  return items;
}

/** Remember (or refresh) what a container at `pos` holds. */
export function recordContainer(rt: AgentRuntime, world: string, pos: Located, blockId: string, st: ContainerState): Memory {
  const items = containerItems(st);
  const body = Object.keys(items).length > 0 ? fmtItems(items, 60) : "empty";
  const existing = rt.memory.findAt(world, pos, ["container", "place"]);
  const data = { ...(existing?.data ?? {}), poi: true, items, size: st.size };
  if (existing) {
    return rt.memory.update(world, existing.id, { body, data, fingerprint: blockId, status: "valid", observed: true })!;
  }
  return rt.memory.add(world, {
    kind: "container",
    title: poiTitle(blockId),
    body,
    tags: ["storage"],
    pos,
    data,
    fingerprint: blockId,
    importance: 0.6,
  });
}

/** Open the container block at `pos` and wait until its menu is open. */
export async function openContainerAt(rt: AgentRuntime, ctx: JobContext, pos: Pos): Promise<{ state: ContainerState; probe: BlockProbe }> {
  const [probe] = await rt.body.blocks([pos]);
  if (!probe?.loaded || !probe.id || probe.air) throw new JobFailure(`no block to open at ${fmtPos(pos)}`);
  const self = await rt.body.self();
  if (distance(eyeOf(self), centerOf(pos)) > REACH) {
    throw new JobFailure(`${shortId(probe.id)} at ${fmtPos(pos)} is out of reach (${fmtDistance(distance(self, pos))}); travel_to it first`);
  }
  const current = await rt.body.containerState();
  if (current.open) await rt.body.containerClose();
  await rt.body.lookAt(centerOf(pos));
  await rt.body.containerOpen(pos);
  let state = current;
  const opened = await waitFor(ctx, async () => {
    state = await rt.body.containerState();
    return state.open;
  }, 3000);
  if (!opened) throw new JobFailure(`${shortId(probe.id)} at ${fmtPos(pos)} did not open (blocked, locked or not a container)`);
  // The menu opens before the server has sent what is in it: read too soon, a furnace with 9 iron ingots, 6 raw iron
  // and 14 planks showed "empty", and the model gave up 15 iron for lost and went back to mining (R2, 12-13 20:49).
  // An empty read is read again a moment later.
  const own = (st: ContainerState) => st.slots.filter((it) => it.slot < st.size && !!it.id);
  for (let i = 0; i < 3 && own(state).length === 0; i++) {
    await ctx.sleep(400);
    const again = await rt.body.containerState();
    if (!again.open) break;
    state = again;
  }
  return { state, probe };
}

// ----- craft ------------------------------------------------------------------------------------

const isCraftingMenu = (st: ContainerState) => st.open && (st.type ?? "").endsWith("crafting");
const TABLE = "minecraft:crafting_table";

/**
 * A table worth walking to: within 32 blocks and about level with the player. On 12-12 a craft walked to a table 22
 * blocks below, down into a cave, and a skeleton shot the player dead on the way.
 */
const tableNearby = (b: Pos, at: Pos) => distance(b, at) <= 32 && Math.abs(b.y - at.y) <= 4;

/** Is there a crafting table within 32 blocks, or one in the inventory to place? */
async function tableAvailable(rt: AgentRuntime): Promise<boolean> {
  if (((await rt.body.itemCounts())[TABLE] ?? 0) > 0) return true;
  const { scan, at } = await rt.observe({ radius: 2, find: [TABLE], findLimit: 4 });
  return (scan.found ?? []).some((b) => tableNearby(b, at));
}

/** Put `item` into the selected hotbar slot, moving it from the main inventory if needed. */
/** Pickaxes in the order pickaxeToHotbar takes them: the cheapest that mines stone first. */
const PICK_ORDER = ["stone", "iron", "diamond", "netherite", "golden", "wooden"].map((t) => `minecraft:${t}_pickaxe`);

/**
 * The walker digs with the hotbar only (LevelNavWorld.breakTicks): with the pickaxe in the main inventory every stone
 * block costs what it costs by hand, ten times more, and dig_up digs by hand. B1 (12-28 15:04-16:12) carried its
 * stone pickaxe in slot 29: three travel_to ended "no route ... even digging" from under a hill in a second or two,
 * and dig_up climbed 3 blocks in 99 s "by hand". Bring one into a free hotbar slot (else one that holds no tool,
 * pillar block, torch or food), leaving the item in hand where it is.
 */
export async function pickaxeToHotbar(rt: AgentRuntime, ctx: JobContext): Promise<void> {
  const inv = await rt.body.inventory();
  if (inv.hotbar.some((s) => /_pickaxe$/.test(s.id))) return;
  const rank = (id: string) => (PICK_ORDER.indexOf(id) + PICK_ORDER.length + 1) % (PICK_ORDER.length + 1);
  const pick = inv.main.filter((s) => /_pickaxe$/.test(s.id)).sort((a, b) => rank(a.id) - rank(b.id))[0];
  if (!pick) return;
  const used = new Set(inv.hotbar.map((s) => s.slot));
  const slot = [...Array(9).keys()].find((i) => !used.has(i) && i !== inv.selectedSlot)
    ?? [...Array(9).keys()].find((i) => !used.has(i))
    ?? inv.hotbar.find((s) => s.slot !== inv.selectedSlot && !TOOL_ITEM.test(s.id) && !PILLAR_BLOCK.test(s.id)
      && !/torch|_bed$|ender_|blaze_|bucket|cooked|bread|beef|porkchop|mutton|chicken|apple|carrot|potato|stew/.test(s.id))?.slot;
  if (slot === undefined) return;
  await rt.body.swapSlots(pick.slot, slot).catch(() => undefined);
  ctx.log(`your ${shortId(pick.id)} was in the main inventory, where the walker does not dig with it: moved it to hotbar slot ${slot}`);
}

export async function holdItem(rt: AgentRuntime, item: string): Promise<void> {
  let inv = await rt.body.inventory();
  // The inventory a moment after a craft can miss the item just made (it sits on the cursor or the menu is still
  // closing): craft made a crafting table from planks, saw it in the counts, then failed "no crafting_table in
  // inventory" when it went to place it (12-13, D1; the same craft called again seconds later worked). Close any menu
  // and look once more before giving up.
  if (![...inv.hotbar, ...inv.main].some((s) => s.id === item)) {
    await rt.body.containerClose().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 300));
    inv = await rt.body.inventory();
  }
  const inHotbar = inv.hotbar.find((s) => s.id === item);
  if (inHotbar) {
    await rt.body.selectHotbar(inHotbar.slot);
    return;
  }
  const inMain = inv.main.find((s) => s.id === item);
  if (!inMain) throw new JobFailure(`no ${shortId(item)} in inventory`);
  // A swap into the selected slot sends what is there to the main inventory: the pickaxe in hand went out of the
  // hotbar each time branch_mine held cobblestone or a torch, and came back as "the pickaxe in hand broke" (R2 12-14
  // 20:40, a dozen times in five minutes; at 18:51 the model took that for a worn-out pickaxe and made another from
  // three iron ingots). Bring the item to a free hotbar slot, else to one that holds no tool.
  const held = inv.hotbar.find((s) => s.slot === inv.selectedSlot);
  let slot = inv.selectedSlot;
  if (held && TOOL_ITEM.test(held.id)) {
    const used = new Set(inv.hotbar.map((s) => s.slot));
    slot = [...Array(9).keys()].find((i) => !used.has(i)) ?? inv.hotbar.find((s) => !TOOL_ITEM.test(s.id))?.slot ?? inv.selectedSlot;
    if (slot !== inv.selectedSlot) await rt.body.selectHotbar(slot);
  }
  await rt.body.swapSlots(inMain.slot, slot);
}

const TOOL_ITEM = /_(pickaxe|sword|axe|shovel|hoe)$|^minecraft:(bow|crossbow|shield|trident|mace|flint_and_steel|water_bucket)$/;

/** Place a block from the inventory on free ground next to the player. */
export async function placeNextToPlayer(rt: AgentRuntime, ctx: JobContext, item: string, ashore = false, stay = false): Promise<Pos> {
  const self = await rt.body.self();
  const fx = Math.floor(self.x);
  const fy = Math.floor(self.y);
  const fz = Math.floor(self.z);
  const spots: Pos[] = [];
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1], [2, 0], [0, 2], [-2, 0], [0, -2]] as const) {
    spots.push({ x: fx + dx, y: fy, z: fz + dz }, { x: fx + dx, y: fy - 1, z: fz + dz });
  }
  const probes = await rt.body.blocks(spots, { tool: true });
  const ground = (b: BlockProbe) => b.loaded && !b.air && !!b.id && !/water|lava/.test(b.id);
  /** Break what stands in the cell (grass, a flower, a wall of the tunnel) with the best tool. */
  const clearCell = async (b: BlockProbe): Promise<boolean> => {
    if (b.bestSlot !== undefined && b.bestSlot !== (await rt.body.self()).selectedSlot) await rt.body.selectHotbar(b.bestSlot);
    await rt.body.lookAt(centerOf(b));
    await rt.body.breakBlock(b);
    const gone = await waitFor(ctx, async () => (await rt.body.blocks([b]))[0]?.air === true, Math.min(12_000, 1500 + (b.hardness ?? 1) * 4000));
    if (!gone) await rt.body.stopBreaking().catch(() => undefined);
    return gone;
  };
  // Where the item went when it left the inventory but did not show in the cell aimed at (placed against another
  // face, or the cell read before the block arrived): the next candidate then failed "no crafting_table in inventory"
  // with the table standing beside the player, a dozen times from 12-11 to 12-19.
  let landed: Pos | undefined;
  const put = async (at: BlockProbe, below: BlockProbe): Promise<boolean> => {
    const before = (await rt.body.itemCounts())[item] ?? 0;
    await holdItem(rt, item);
    await rt.body.lookAt(centerOf(below));
    await rt.body.placeBlock(below, "up");
    const placed = await waitFor(ctx, async () => {
      const [b] = await rt.body.blocks([at]);
      return b?.id === item;
    }, 2000);
    if (placed) {
      ctx.log(`placed ${shortId(item)} at ${fmtPos(at)}`);
      return true;
    }
    if (((await rt.body.itemCounts())[item] ?? 0) < before) {
      const near: Pos[] = [];
      for (let dy = -2; dy <= 3; dy++) for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) near.push({ x: fx + dx, y: fy + dy, z: fz + dz });
      const found = [...(await probeAll(rt, near)).values()].filter((b) => b.id === item).sort((a, b) => distance(a, self) - distance(b, self))[0];
      if (found) {
        landed = { x: found.x, y: found.y, z: found.z };
        ctx.log(`placed ${shortId(item)} at ${fmtPos(landed)}`);
        return true;
      }
    }
    return false;
  };
  // Free cells first; then cells with grass or a flower in them (on 12-11 a village's grass left no free cell);
  // then, underground, a wall of the tunnel or stairs dug out (a 1-wide staircase has no free cell beside it).
  const SOFT = (b: BlockProbe) => !b.air && b.hardness === 0 && !!b.id && !/water|lava|torch|rail|redstone|button|lever|bed|portal|fire/.test(b.id);
  const WALL = (b: BlockProbe) =>
    !b.air && (b.hardness ?? 99) > 0 && (b.hardness ?? 99) <= 3.5 && b.canHarvest !== false && !!b.id && !/ore|chest|barrel|bed|door|furnace|crafting|glass|shulker|spawner|obsidian|water|lava/.test(b.id);
  // Staying put (in a walled stand): no wall opened for the table.
  for (const pass of stay ? (["free", "soft"] as const) : (["free", "soft", "wall"] as const)) {
    for (let i = 0; i < probes.length; i += 2) {
      const at = probes[i]!;
      const below = probes[i + 1]!;
      if (!at.loaded || !ground(below)) continue;
      if (pass === "free" && !at.air) continue;
      if (pass === "soft" && !SOFT(at)) continue;
      if (pass === "wall" && !WALL(at)) continue;
      if (pass === "wall") {
        // Never open a wall onto water or lava, or under sand and gravel.
        const around = await rt.body.blocks([{ x: at.x + 1, y: at.y, z: at.z }, { x: at.x - 1, y: at.y, z: at.z }, { x: at.x, y: at.y, z: at.z + 1 }, { x: at.x, y: at.y, z: at.z - 1 }, { x: at.x, y: at.y + 1, z: at.z }]);
        if (around.some((b) => !!b.id && /water|lava|gravel|sand|concrete_powder/.test(b.id))) continue;
      }
      if (pass !== "free" && !(await clearCell(at))) continue;
      if (await put(at, below)) return landed ?? { x: at.x, y: at.y, z: at.z };
    }
  }
  // Down a hole whose walls are sand (a night shelter dug into a beach, 12-12: three crafts failed here in half an
  // hour): on top of the wall, at the rim, one or two blocks up.
  const rim: Pos[] = [];
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    for (const up of [1, 2]) rim.push({ x: fx + dx, y: fy + up, z: fz + dz }, { x: fx + dx, y: fy + up - 1, z: fz + dz });
  }
  const rims = await rt.body.blocks(rim);
  for (let i = 0; i < rims.length; i += 2) {
    const at = rims[i]!;
    const below = rims[i + 1]!;
    if (!at.loaded || !at.air || !ground(below)) continue;
    if (await put(at, below)) return landed ?? { x: at.x, y: at.y, z: at.z };
  }
  // Swimming: water all round and nothing to set it on. Step onto the nearest dry ground and try there (12-13: three
  // crafts in a minute failed in a river, and the model swam about between them).
  // Read again: bobbing at the surface reads "in water" one moment and not the next (12-13 04:44: the first read said
  // dry, the one after the failure said in water, so it never went ashore).
  if (stay) throw new JobFailure(`no free cell beside ${fx} ${fy} ${fz} for the ${shortId(item)}, and not walking off for one`);
  const now = await rt.body.self();
  const afloat = now.inWater || self.inWater || !now.onGround;
  if (!ashore && afloat) {
    const land = await dryGroundNear(rt, now, 6);
    if (land) {
      ctx.log(`in water: stepping onto land at ${fmtPos(land)} to place ${shortId(item)}`);
      await travel(rt, ctx, land, { reach: 1 });
      return placeNextToPlayer(rt, ctx, item, true);
    }
  }
  const wet = afloat ? " (you are in water: get onto land first)" : "";
  throw new JobFailure(`found no free spot next to you to place ${shortId(item)}${wet}`);
}

/** The nearest cell within `radius` blocks (and 1 up or down) a player can stand in on dry ground, or null. */
async function dryGroundNear(rt: AgentRuntime, at: Pos, radius: number): Promise<Pos | null> {
  const fx = Math.floor(at.x);
  const fy = Math.floor(at.y);
  const fz = Math.floor(at.z);
  const cells: Pos[] = [];
  for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) for (const dy of [0, 1, 2, -1]) {
    if (dx === 0 && dz === 0) continue;
    const x = fx + dx, y = fy + dy, z = fz + dz;
    cells.push({ x, y: y - 1, z }, { x, y, z }, { x, y: y + 1, z });
  }
  // The bridge takes at most 512 positions a call (12-13: 2016 in one call failed every furnace craft).
  const probes: BlockProbe[] = [];
  for (let i = 0; i < cells.length; i += 510) probes.push(...(await rt.body.blocks(cells.slice(i, i + 510))));
  let best: Pos | null = null;
  let bestD = Infinity;
  for (let i = 0; i < probes.length; i += 3) {
    const [below, feet, head] = [probes[i]!, probes[i + 1]!, probes[i + 2]!];
    if (!below.loaded || below.air || !below.id || /water|lava|magma|leaves/.test(below.id) || !feet.air || !head.air) continue;
    const c = cells[i + 1]!;
    const d = Math.hypot(c.x - fx, c.z - fz) + Math.abs(c.y - fy) * 0.5;
    if (d < bestD) [best, bestD] = [c, d];
  }
  return best;
}

/** Make sure a crafting table menu is open, walking to (or placing) a table if needed. Returns the table it placed. */
async function openCraftingTable(rt: AgentRuntime, ctx: JobContext, stay = false): Promise<Pos | undefined> {
  let placed: Pos | undefined;
  const st = await rt.body.containerState();
  if (isCraftingMenu(st)) return;
  if (st.open) await rt.body.containerClose();
  const { scan, at } = await rt.observe({ radius: 2, find: [TABLE], findLimit: 8 });
  let table: Pos | undefined = (scan.found ?? []).filter((b) => tableNearby(b, at)).sort((a, b) => distance(a, at) - distance(b, at))[0];
  if (!table) {
    const counts = await rt.body.itemCounts();
    if (!counts[TABLE]) {
      throw new JobFailure("this recipe needs a crafting table: none within 32 blocks at about your level and none in the inventory (craft one from 4 planks)");
    }
    table = await placeNextToPlayer(rt, ctx, TABLE, false, stay);
    placed = table;
  }
  const self = await rt.body.self();
  if (distance(eyeOf(self), centerOf(table)) > REACH - 0.3) {
    if (stay) throw new JobFailure(`the crafting table at ${fmtPos(table)} is out of reach, and not walking off to it`);
    await travel(rt, ctx, table, { reach: 3 });
  }
  const { state } = await openContainerAt(rt, ctx, table);
  if (!isCraftingMenu(state)) throw new JobFailure(`the block at ${fmtPos(table)} did not open a crafting menu`);
  return placed;
}

/**
 * Break the crafting table a craft placed and pick it up again, so the next craft anywhere has one. On 12-12 a run
 * left its tables behind; deep in a mine with four gold ingots for boots and no wood, it set off for a table it
 * remembered 141 blocks away and was killed by zombies on the way.
 */
async function takeTableBack(rt: AgentRuntime, ctx: JobContext, at: Pos): Promise<void> {
  try {
    const carried = totalItems(await rt.body.itemCounts());
    const [b] = await rt.body.blocks([at], { tool: true });
    if (b?.id !== TABLE) return;
    if (b.bestSlot !== undefined) await rt.body.selectHotbar(b.bestSlot);
    await rt.body.lookAt(centerOf(at));
    await rt.body.breakBlock(at);
    const gone = await waitFor(ctx, async () => (await rt.body.blocks([at]))[0]?.air === true, 8000);
    if (!gone) {
      await rt.body.stopBreaking().catch(() => undefined);
      return;
    }
    if (await pickUpDrops(rt, ctx, [at], carried)) ctx.log(`took the crafting_table back from ${fmtPos(at)}`);
  } catch {
    // left where it stands
  }
}

/**
 * Stone and soil a run picks up by the hundred and never uses (cobblestone is kept: portal molds, shelters), and
 * the flowers and Nether odds and ends it picks up on the way: B1 (12-28) carried rose bushes, peonies, warped roots,
 * a shroomlight and nether brick fences in a full inventory and could pick up no wool for a bed. The fortress's blocks
 * too: a3-dragon@E2 (2027-01-01) came out of the rods with 184 nether bricks, 22 soul sand and 12 bones in a full
 * inventory, and the pearls of five endermen lay at its feet for 35 minutes ("picked up 0 items; 9 still lying there").
 */
const JUNK = /^minecraft:(dirt|coarse_dirt|rooted_dirt|gravel|granite|diorite|andesite|tuff|calcite|dripstone_block|pointed_dripstone|rotten_flesh|wheat_seeds|poisonous_potato|leaf_litter|[a-z_]+_sapling|rose_bush|peony|lilac|sunflower|poppy|dandelion|[a-z_]+_tulip|azure_bluet|oxeye_daisy|cornflower|allium|blue_orchid|lily_of_the_valley|(warped|crimson)_roots|nether_sprouts|twisting_vines|weeping_vines|shroomlight|nether_brick_fence|(warped|nether)_wart_block|egg|raw_copper|nether_bricks|nether_brick|soul_sand|bone|magma_block|quartz|gilded_blackstone|crimson_roots)$/;
/** Of these, keep this many stacks and throw the rest (end stone and the Nether's blocks: A1, 12-26, the inventory was full of them). */
const BULK = /^minecraft:(cobblestone|cobbled_deepslate|netherrack|sand|red_sand|sandstone|deepslate|stone|end_stone|basalt|smooth_basalt|blackstone|soul_soil)$/;

/**
 * A craft with a full inventory has nowhere to put the result and fails as "the recipe book would not fill the
 * grid" (12-11: eleven failures in half an hour, with hundreds of blocks of stone dug out by branch_mine). Keep
 * three slots free: throw junk stacks, then stacks of bulk blocks beyond the first two of a kind. `keep` is never
 * thrown. A full inventory also picks nothing up: on 12-12 four collect jobs broke 49 gravel for flint and each
 * ended "inventory +nothing", every drop "still on the ground", with 36 slots of cobblestone, diorite and dirt.
 */
/** Pillar blocks (the walker's and break_cages') a clear-out always leaves, in all nine kinds together. */
export const PILLAR_KEEP = 64;

/**
 * The slots of the stacks of pillar blocks that together make PILLAR_KEEP or more (biggest first, junk kinds last):
 * never thrown to make room.
 * a3-dragon@E2 (2027-01-01) ran out of blocks to pillar with at the End's cages and stopped there.
 */
export function pillarReserve(items: { slot: number; id: string; count: number }[]): Set<number> {
  const kept = new Set<number>();
  let sum = 0;
  // The kinds kept anyway (cobblestone, netherrack...) first, the ones thrown as junk (dirt, andesite...) only to make up.
  const junk = (id: string) => (JUNK.test(id) ? 1 : 0);
  for (const it of items.filter((i) => PILLAR_BLOCK.test(i.id)).sort((a, b) => junk(a.id) - junk(b.id) || b.count - a.count)) {
    if (sum >= PILLAR_KEEP) break;
    kept.add(it.slot);
    sum += it.count;
  }
  return kept;
}

export async function makeRoom(rt: AgentRuntime, ctx: JobContext, want = 3, keep: string[] = [], away?: Pos): Promise<void> {
  const inv = await rt.body.inventory();
  const items = [...inv.hotbar, ...inv.main];
  let free = 36 - items.length;
  if (free >= want) return;
  const st = await rt.body.containerState();
  if (st.open) await rt.body.containerClose();
  const seen: Record<string, number> = {};
  // Junk first (pillar blocks among it last), then the bulk stacks beyond two of a kind (the kit's cobblestone builds
  // the End's walls), never the biggest stacks of pillar blocks that make PILLAR_KEEP.
  const mine = items.filter((it) => it.slot >= 0 && it.slot <= 35 && !keep.includes(it.id)).sort((a, b) => b.slot - a.slot);
  const reserve = pillarReserve(mine);
  const extra = [
    ...mine.filter((it) => JUNK.test(it.id) && !PILLAR_BLOCK.test(it.id)),
    ...mine.filter((it) => JUNK.test(it.id) && PILLAR_BLOCK.test(it.id)),
    ...mine.filter((it) => BULK.test(it.id) && (seen[it.id] = (seen[it.id] ?? 0) + 1) > 2),
  ].filter((it) => !reserve.has(it.slot));
  const thrown: Record<string, number> = {};
  // Away from the drop about to be fetched (`away`), or along the most open side: the walk to it must not cross them.
  if (extra.length) await (away ? faceAwayFrom(rt, away) : faceOpenSide(rt));
  for (const it of extra) {
    if (free >= want) break;
    await rt.body.dropSlot(it.slot);
    thrown[it.id] = (thrown[it.id] ?? 0) + it.count;
    free++;
  }
  if (Object.keys(thrown).length) ctx.log(`inventory full: threw away ${fmtItems(thrown)}`);
}

/** Look away from `p`, a little up, to throw what is to stay behind. */
async function faceAwayFrom(rt: AgentRuntime, p: Pos): Promise<void> {
  const self = await rt.body.self();
  const dx = self.x - p.x;
  const dz = self.z - p.z;
  const d = Math.hypot(dx, dz) || 1;
  await rt.body.lookAt({ x: self.x + (dx / d) * 6, y: self.y + 2.5, z: self.z + (dz / d) * 6 }).catch(() => undefined);
}

/** Free slots of the player's 36 (hotbar and main). */
export async function freeSlots(rt: AgentRuntime): Promise<number> {
  const inv = await rt.body.inventory();
  return 36 - [...inv.hotbar, ...inv.main].filter((it) => it.slot >= 0 && it.slot <= 35).length;
}

/**
 * Look along the longest open run beside the player before throwing things away, slightly up. A stack thrown at a
 * tunnel wall bounces back to the feet and is picked up again a second later: on 12-12 four furnace crafts in a
 * branch-mine tunnel each threw 128 to 192 cobblestone and failed on a full inventory.
 */
async function faceOpenSide(rt: AgentRuntime): Promise<void> {
  const self = await rt.body.self();
  const feet = { x: Math.floor(self.x), y: Math.floor(self.y + 0.01), z: Math.floor(self.z) };
  const dirs = [
    { x: 1, z: 0 },
    { x: -1, z: 0 },
    { x: 0, z: 1 },
    { x: 0, z: -1 },
  ];
  const cells = dirs.flatMap((d) => [1, 2, 3, 4].flatMap((k) => [0, 1].map((dy) => ({ x: feet.x + d.x * k, y: feet.y + dy, z: feet.z + d.z * k }))));
  let probes: BlockProbe[];
  try {
    probes = await rt.body.blocks(cells);
  } catch {
    return;
  }
  const open = (b: BlockProbe | undefined) => !!b && b.loaded && (b.air === true || (b.height ?? 1) === 0);
  let best = { run: 0, d: dirs[0]! };
  dirs.forEach((d, i) => {
    let run = 0;
    for (let k = 0; k < 4 && open(probes[i * 8 + k * 2]) && open(probes[i * 8 + k * 2 + 1]); k++) run++;
    if (run > best.run) best = { run, d };
  });
  if (best.run === 0) return;
  await rt.body.lookAt({ x: feet.x + 0.5 + best.d.x * 6, y: feet.y + 2.5, z: feet.z + 0.5 + best.d.z * 6 }).catch(() => undefined);
}

/** Move whatever is left in the crafting grid back into the inventory. */
async function clearGrid(rt: AgentRuntime): Promise<void> {
  const st = await rt.body.containerState();
  const gridSlots = isCraftingMenu(st) ? 9 : 4;
  for (const s of st.slots) {
    if (s.slot >= 1 && s.slot <= gridSlots) await rt.body.containerClick(s.slot, "quick_move");
  }
}

/**
 * Room in the player's inventory with the craft menu open, just before the recipe is placed. Stacks thrown by
 * makeRoom in a tunnel hit the wall, fall at the player's feet and are picked up again two seconds later: R2 (12-14
 * 02:18) threw 128 cobblestone, then 122, then 58 in three crafts of a stone pickaxe, and each failed "the recipe
 * book would not fill the grid" (all six such failures since 12-13 came after "inventory full"). Thrown from the
 * open menu, the grid is filled before they come back. The step's own ingredients are kept.
 */
async function roomInMenu(rt: AgentRuntime, ctx: JobContext, step: PlanStep): Promise<void> {
  const inv = await rt.body.inventory();
  const items = [...inv.hotbar, ...inv.main].filter((it) => it.slot >= 0 && it.slot <= 35);
  let free = 36 - items.length;
  if (free >= 2) return;
  const keep = new Set([...step.recipe.ingredients.flat(), step.output.id]);
  const table = isCraftingMenu(await rt.body.containerState());
  const menuSlot = (slot: number) => (table ? (slot < 9 ? 37 + slot : slot + 1) : slot < 9 ? 36 + slot : slot);
  const seen: Record<string, number> = {};
  const extra = items
    .filter((it) => !keep.has(it.id))
    .sort((a, b) => b.slot - a.slot)
    .filter((it) => JUNK.test(it.id) || (BULK.test(it.id) && (seen[it.id] = (seen[it.id] ?? 0) + 1) > 1));
  const thrown: Record<string, number> = {};
  for (const it of extra) {
    if (free >= 2) break;
    await rt.body.containerClick(menuSlot(it.slot), "throw", 1);
    thrown[it.id] = (thrown[it.id] ?? 0) + it.count;
    free++;
  }
  if (Object.keys(thrown).length) ctx.log(`inventory full again at the grid: threw away ${fmtItems(thrown)}`);
}

async function runCraftStep(rt: AgentRuntime, ctx: JobContext, step: PlanStep): Promise<void> {
  const id = step.output.id;
  let produced = 0;
  let stalls = 0;
  while (produced < step.output.count) {
    ctx.checkpoint();
    await roomInMenu(rt, ctx, step);
    // One craft per placement: "place all" fills the grid with as much as the inventory allows,
    // which would eat ingredients that later steps of the plan still need.
    await rt.body.placeRecipe(step.recipe.ref, false);
    const ready = await waitFor(ctx, async () => {
      const st = await rt.body.containerState();
      return st.slots.some((s) => s.slot === 0 && s.id === id);
    }, 2500);
    const before = (await rt.body.itemCounts())[id] ?? 0;
    if (ready) {
      await rt.body.containerClick(0, "quick_move");
      await ctx.sleep(200);
    }
    const gained = ((await rt.body.itemCounts())[id] ?? 0) - before;
    if (gained > 0) {
      produced += gained;
      stalls = 0;
    } else if (++stalls >= 3) {
      await clearGrid(rt);
      throw new JobFailure(`could not craft ${shortId(id)}: the recipe book would not fill the grid (missing items, locked recipe, or full inventory)`);
    }
  }
  await clearGrid(rt);
  ctx.log(`crafted ${shortId(id)} ×${produced}`);
}

export interface CraftOptions {
  item: string;
  count: number;
  /**
   * Stay where the player stands (a walled stand among blazes): no wall broken for a table and no walk to fetch it
   * back. Bread baked in blaze_stand walked out after the table it placed (pickUpDrops paths to the drop, digging if
   * need be), and D2 and D4 (12-18 10:37, 10:43) were killed by blazes right after "crafted bread".
   */
  stay?: boolean;
}

/** Craft `count` × `item`, including intermediate products, using recipe-book placement. */
export async function craft(rt: AgentRuntime, ctx: JobContext, opts: CraftOptions): Promise<string> {
  let item = fullId(opts.item);
  // There is no "bed" item, only one per colour: the model asked for "bed" twelve times, and each try ended "no recipe
  // for bed is known yet" (12-12: four in a row at dusk, with six wool in the inventory). Take the colour of the wool
  // carried, the most first.
  if (item === "minecraft:bed") {
    const counts = await rt.body.itemCounts();
    const wool = Object.entries(counts).filter(([id]) => /_wool$/.test(id)).sort((a, b) => b[1] - a[1])[0];
    item = wool ? wool[0].replace(/_wool$/, "_bed") : "minecraft:white_bed";
    ctx.log(`"bed" is ${shortId(item)} (beds come in the colour of their wool)`);
  }
  // Fresh recipes every run: collecting items unlocks recipes while the game is running.
  const cache = new Map<string, Recipe[]>();
  const fetch = (ids: string[]) => rt.body.recipes(ids);
  await collectRecipes(item, fetch, cache);
  const recipesFor = (id: string) => cache.get(id) ?? [];
  const inventory = await rt.body.itemCounts();
  const p = plan(item, opts.count, inventory, recipesFor, { knownOnly: true });
  let steps = p.steps;
  let shown = formatPlan(p);

  // A 3×3 recipe with no crafting table around: make one first from the same materials.
  if (Object.keys(p.gather).length === 0 && p.steps.some((s) => s.needsTable) && !(await tableAvailable(rt))) {
    await collectRecipes(TABLE, fetch, cache);
    const tablePlan = plan(TABLE, 1, inventory, recipesFor, { knownOnly: true });
    const rest = { ...inventory };
    for (const [id, n] of Object.entries(tablePlan.uses)) rest[id] = (rest[id] ?? 0) - n;
    for (const [id, n] of Object.entries(tablePlan.leftovers)) rest[id] = (rest[id] ?? 0) + n;
    const after = plan(item, opts.count, rest, recipesFor, { knownOnly: true });
    shown = `${formatPlan(tablePlan)}\n${formatPlan(after)}`;
    if (Object.keys(tablePlan.gather).length > 0 || Object.keys(after.gather).length > 0) {
      throw new JobFailure(`missing materials (a crafting table is needed too):\n${shown}`);
    }
    steps = [...tablePlan.steps, ...after.steps];
  }
  if (Object.keys(p.gather).length > 0) throw new JobFailure(`missing materials:\n${shown}`);
  const manual = steps.find((s) => s.kind !== "craft");
  if (manual) {
    throw new JobFailure(`the plan needs a ${manual.kind} step for ${shortId(manual.output.id)}, which is not automated yet — do it by hand, then craft again:\n${shown}`);
  }
  if (steps.length === 0) return `already have ${opts.count}× ${shortId(item)}`;

  await makeRoom(rt, ctx);
  const st = await rt.body.containerState();
  if (st.open && !isCraftingMenu(st)) await rt.body.containerClose();
  let table = isCraftingMenu(st);
  let placed: Pos | undefined;
  try {
    for (const [i, step] of steps.entries()) {
      ctx.progress(`step ${i + 1}/${steps.length}: ${shortId(step.output.id)} ×${step.output.count}`);
      if (step.needsTable && !table) {
        placed = await openCraftingTable(rt, ctx, opts.stay);
        table = true;
      }
      await runCraftStep(rt, ctx, step);
    }
  } finally {
    if (table) await rt.body.containerClose().catch(() => undefined);
    if (placed && opts.stay) ctx.log(`left the crafting_table at ${fmtPos(placed)} (staying put)`);
    else if (placed) await takeTableBack(rt, ctx, placed);
  }
  const now = (await rt.body.itemCounts())[item] ?? 0;
  return `crafted ${shortId(item)} in ${steps.length} step${steps.length === 1 ? "" : "s"}; you now have ${now}`;
}

// ----- build ------------------------------------------------------------------------------------

/** Most positions one verify probes for walking (cells beyond it are checked, walking is not). */
const VERIFY_VOLUME = 40_000;
const PROBE_BATCH = 512;

export async function probeAll(rt: AgentRuntime, positions: Pos[]): Promise<Map<string, Probe>> {
  const out = new Map<string, Probe>();
  for (let i = 0; i < positions.length; i += PROBE_BATCH) {
    for (const b of await rt.body.blocks(positions.slice(i, i + PROBE_BATCH))) out.set(posKey(b), b);
  }
  return out;
}

/**
 * Whether nothing solid but leaves stands over the player up to `top` (the map's surface height for the chunk): then
 * the player is on the surface, below a hill or a tree in the same chunk, not underground. The chunk's surface height
 * is the top of the whole chunk: by a village under a slope R2 (12-18 21:19 and 12-19 00:25) was taken to be 20 blocks
 * underground on open ground, dug up into the hill, and was hurt and killed on the way.
 */
export async function openToSky(rt: AgentRuntime, at: Pos, top: number): Promise<boolean> {
  const x = Math.floor(at.x);
  const z = Math.floor(at.z);
  const from = Math.floor(at.y) + 2;
  const to = Math.min(Math.max(from, Math.floor(top) + 2), from + 48);
  const cells: Pos[] = [];
  for (let y = from; y <= to; y++) cells.push({ x, y, z });
  for (const b of (await probeAll(rt, cells)).values()) {
    if (!b.loaded) return false;
    if (!b.air && (b.height ?? 1) > 0 && !/leaves$/.test(b.id ?? "")) return false;
  }
  return true;
}

export function box(from: Pos, to: Pos): Pos[] {
  const out: Pos[] = [];
  for (let y = from.y; y <= to.y; y++) for (let x = from.x; x <= to.x; x++) for (let z = from.z; z <= to.z; z++) out.push({ x, y, z });
  return out;
}

/** Compare the plan with the world: every cell, and whether the spots can be walked to. */
export async function verifyPlan(rt: AgentRuntime, plan: Plan, compiled?: Compiled): Promise<{ report: VerifyReport; text: string }> {
  const c = compiled ?? compilePlan(plan);
  const self = await rt.body.self();
  if (self.dimension !== plan.dim) throw new JobFailure(`the plan is in ${plan.dim}, you are in ${self.dimension}`);
  const region = verifyRegion(c);
  const walkable = c.spots.length >= 2 && region.volume <= VERIFY_VOLUME;
  const probes = await probeAll(rt, walkable ? box(region.from, region.to) : c.cells);
  const probe = (p: Pos) => probes.get(posKey(p));
  const { ok, mismatches } = compare(c, probe);
  const report: VerifyReport = {
    checked: c.cells.length,
    ok,
    mismatches,
    reach: walkable ? reachability(c, probe) : [],
    ...(c.spots.length >= 2 && !walkable ? { reachNote: `walking not checked: the area is ${region.volume} positions (limit ${VERIFY_VOLUME})` } : {}),
  };
  return { report, text: formatVerify(plan.name, c, report) };
}

export interface BuildOptions {
  /** place: like a player, from the inventory; set: server-side writes (creative / enableWorldWrite). */
  method?: "place" | "set";
  maxSeconds?: number;
  minHealth?: number;
}

/** Stand where `target` is within reach, and not inside it. */
export async function reachFor(rt: AgentRuntime, ctx: JobContext, target: Pos, plan: Compiled, force = false): Promise<boolean> {
  const centre = centerOf(target);
  const self = await rt.body.self();
  const inside = Math.floor(self.x) === target.x && Math.floor(self.z) === target.z && (Math.floor(self.y) === target.y || Math.floor(self.y) + 1 === target.y);
  if (!force && !inside && distance(eyeOf(self), centre) <= REACH - 0.5) return true;
  // A free spot to stand near the target that is not going to be a block of the plan.
  // Feet from 3 below the target (with the floor under them) to 2 above it (with head room).
  const around = await probeAll(rt, box({ x: target.x - 4, y: target.y - 4, z: target.z - 4 }, { x: target.x + 4, y: target.y + 3, z: target.z + 4 }));
  const probe = (p: Pos) => around.get(posKey(p));
  const spots: Pos[] = [];
  for (const p of around.values()) {
    if (!canStand(probe, p)) continue;
    if (plan.byKey.get(keyOf(p))?.want || plan.byKey.get(keyOf({ x: p.x, y: p.y + 1, z: p.z }))?.want) continue;
    if (p.x === target.x && p.z === target.z && (p.y === target.y || p.y + 1 === target.y)) continue;
    const d = distance(eyeOf({ x: p.x + 0.5, y: p.y, z: p.z + 0.5 }), centre);
    if (d <= REACH - 0.6 && p.y <= target.y + 2) spots.push(p);
  }
  spots.sort((a, b) => distance(a, self) - distance(b, self));
  for (const spot of spots.slice(0, 6)) {
    try {
      // No digging or pillaring: either would break or fill cells of the plan on the way.
      await rt.body.pathTo(spot, { reachRadius: 0.6, timeoutSeconds: 25, allowDig: false, allowPillar: false });
    } catch (err) {
      if (isNotFound(err)) continue;
      throw err;
    }
    if ((await waitNavigation(rt, ctx, 30_000)) === "reached") return true;
  }
  ctx.log(`no place to stand within reach of ${fmtPos(target)}`);
  return false;
}

/** Mine one block like a player (best hotbar tool), waiting until it is gone. */
export async function mineAt(rt: AgentRuntime, ctx: JobContext, pos: Pos, plan: Compiled): Promise<boolean> {
  const [probe] = await rt.body.blocks([pos], { tool: true });
  if (!probe || !probe.loaded || probe.air) return true;
  if (!(await reachFor(rt, ctx, pos, plan))) return false;
  const self = await rt.body.self();
  if (probe.bestSlot !== undefined && probe.bestSlot !== self.selectedSlot) await rt.body.selectHotbar(probe.bestSlot);
  await rt.body.lookAt(centerOf(pos));
  await rt.body.breakBlock(pos);
  const limitMs = Math.min(30_000, 3000 + (probe.hardness ?? 1) * 6000);
  const gone = await waitFor(ctx, async () => {
    const [b] = await rt.body.blocks([pos]);
    return !!b && (b.air === true || b.id !== probe.id);
  }, limitMs);
  if (!gone) await rt.body.stopBreaking().catch(() => undefined);
  return gone;
}

/** Outcome of {@link placeCell} for a cell to try again after the others. */
const RETRY = "retry";

/** Place one plan cell; "" when it is placed as planned, RETRY, or why it failed. */
/** Whether a plan cell holds the block it wants (the id; the state is build_verify's to check). */
async function holdsWanted(rt: AgentRuntime, cell: Cell): Promise<boolean> {
  const [b] = await rt.body.blocks([cell]).catch(() => [] as BlockProbe[]);
  return !!b && !b.air && b.id === cell.want!.id;
}

async function placeCell(rt: AgentRuntime, ctx: JobContext, plan: Plan, c: Compiled, cell: Cell, method: "place" | "set"): Promise<string> {
  const state = formatState(cell.want!);
  if (method === "set") {
    const r = await rt.body.setBlock(cell, state, plan.dim);
    return r.success ? "" : (r.output?.join(" ") ?? "command failed");
  }
  const item = itemFor(cell.want!.id);
  if (!item) return "no item places it";
  let outcome = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!(await reachFor(rt, ctx, cell, c, attempt > 0))) return RETRY;
    await holdItem(rt, item);
    const r = await rt.body.placeAt(cell, state);
    if (r.result === "NO_SUPPORT") return RETRY; // standing elsewhere does not help
    if (r.placed === false || r.placed === undefined) {
      // The block may be in all the same: a3-dragon@E2's portal frame (12-31 21:49) had its two bottom obsidian
      // placed, both reported failed (the next click found them OCCUPIED), and the side columns were then left out
      // as having nothing to go against.
      if (await holdsWanted(rt, cell)) return "";
      outcome = `${r.result}${r.reachable?.length ? ` (from here: ${r.reachable.slice(0, 3).map(shortId).join(", ")})` : ""}`;
      continue; // another standing spot may allow it
    }
    return r.matches === false ? `placed as ${shortId(r.serverState ?? "?")}` : "";
  }
  return outcome;
}

/** Build (or repair) a plan: clear what is in the way, then place the blocks bottom-up, then verify. */
export async function buildStructure(rt: AgentRuntime, ctx: JobContext, plan: Plan, opts: BuildOptions = {}): Promise<string> {
  const method = opts.method ?? "place";
  const deadline = Date.now() + (opts.maxSeconds ?? 900) * 1000;
  const c = compilePlan(plan);
  const self = await vitals(rt, opts.minHealth ?? 6);
  if (self.dimension !== plan.dim) throw new JobFailure(`the plan is in ${plan.dim}, you are in ${self.dimension}`);

  const probes = await probeAll(rt, c.cells);
  const { mismatches } = compare(c, (p) => probes.get(posKey(p)));
  const unloaded = mismatches.filter((m) => m.kind === "unloaded");
  if (unloaded.length) throw new JobFailure(`${unloaded.length} plan cells are not loaded (e.g. ${fmtPos(unloaded[0]!.cell)}); walk closer first`);
  const clear = mismatches.filter((m) => m.kind !== "missing").map((m) => m.cell);
  // A player's click places both halves of a door or bed; a server write places only the one named.
  const place = mismatches.filter((m) => m.kind !== "obstructed" && (method === "set" || !isPartner(m.cell.want!))).map((m) => m.cell);

  if (method === "place") {
    const need = materials({ ...c, cells: place });
    const have = await rt.body.itemCounts();
    const short = Object.fromEntries(Object.entries(need).filter(([id, n]) => (have[id] ?? 0) < n).map(([id, n]) => [id, n - (have[id] ?? 0)]));
    if (Object.keys(short).length) {
      throw new JobFailure(`missing materials: ${fmtItems(short, 40)}${self.gameMode === "creative" ? " (in creative, method set writes blocks without items)" : ""}`);
    }
  }

  const failures: string[] = [];
  let broke = 0;
  let placed = 0;
  const step = (what: string) => {
    ctx.checkpoint();
    if (Date.now() > deadline) throw new JobFailure(`time limit reached (${what}); placed ${placed}, cleared ${broke}`);
  };
  const guard = new Guard(rt, ctx);

  // Clear from the top down: obstructions, wrong blocks and blocks that face the wrong way.
  const byHeight = (a: Cell, b: Cell) => b.y - a.y || distance(a, self) - distance(b, self);
  for (const cell of [...clear].sort(byHeight)) {
    step("clearing");
    await guard.check();
    ctx.progress(`clearing ${fmtPos(cell)} (${broke}/${clear.length})`);
    if (method === "set") {
      const r = await rt.body.setBlock(cell, "minecraft:air", plan.dim);
      if (r.success || r.state === "minecraft:air") broke++;
      else failures.push(`${fmtPos(cell)}: could not clear (${r.output?.join(" ") ?? "command failed"})`);
    } else if (await mineAt(rt, ctx, cell, c)) {
      broke++;
    } else {
      failures.push(`${fmtPos(cell)}: could not break it`);
    }
  }

  // Solid blocks bottom-up, then what hangs on or stands on them. A block with nothing to place it
  // against yet (or no spot to reach it from) is retried after the others, which may give it one: a
  // roof is closed from its edges inward.
  const order = [...place].sort((a, b) => Number(isAttachable(a.want!)) - Number(isAttachable(b.want!)) || a.y - b.y || distance(a, self) - distance(b, self));
  let queue = order;
  for (let pass = 0; queue.length > 0; pass++) {
    const later: Cell[] = [];
    for (const cell of queue) {
      step("placing");
      await guard.check();
      await vitals(rt, opts.minHealth ?? 6);
      ctx.progress(`placing ${shortId(formatState(cell.want!))} @ ${fmtPos(cell)} (${placed}/${order.length})`);
      const outcome = await placeCell(rt, ctx, plan, c, cell, method);
      if (outcome === "") placed++;
      else if (outcome === RETRY) later.push(cell);
      else failures.push(`${fmtPos(cell)} ${shortId(formatState(cell.want!))}: ${outcome}`);
    }
    if (later.length === queue.length || pass === 3) {
      failures.push(...later.map((cell) => `${fmtPos(cell)} ${shortId(formatState(cell.want!))}: nothing to place it against, or no spot to reach it from`));
      break;
    }
    queue = later;
  }

  const { text } = await verifyPlan(rt, plan, c);
  const head = `${method === "set" ? "wrote" : "placed"} ${placed}/${order.length} · cleared ${broke}/${clear.length}`;
  const failed = failures.length ? [`failed (${failures.length}): ${failures.slice(0, 12).join(" · ")}${failures.length > 12 ? ` +${failures.length - 12} more` : ""}`] : [];
  return [head, ...failed, text].join("\n");
}

// ----- fight ------------------------------------------------------------------------------------

export interface FightOptions {
  radius?: number;
  types?: string[];
  maxSeconds?: number;
  minHealth?: number;
  creepers?: boolean;
  /**
   * Stay where you stand and hit only what comes within reach (a roofed alcove by a blaze spawner, a
   * 2-high shelter against endermen): no chasing, eat when hungry or hurt, pick up blaze rods and ender
   * pearls that fall close and step back. Runs until maxSeconds, not until the area is clear.
   */
  hold?: boolean;
  /**
   * With `hold`: called once health falls to `lowAt` (instead of eating out in the open); true when it dealt with
   * it (blaze_stand seals its pocket's opening and heals inside). Not called again within 20 s.
   */
  onLow?: () => Promise<boolean>;
  lowAt?: number;
  /**
   * With `hold`: fireballs taken (on the shield, or a fall in health with none) and kills, kept across the holds of
   * one stand; with `fireLimit`, the hold ends "under fire" once more than `blocked` were taken and fewer than
   * `kills` killed in the last `windowS` seconds (a pocket the blazes shoot into and do not come to).
   */
  fireTally?: FireTally;
  fireLimit?: { windowS: number; blocked: number; kills: number };
  /**
   * With `hold`: a mob of this kind within THREAT_REACH blocks that `types` leaves out calls `onThreat` (blaze_stand
   * shuts its opening until it goes). Not called again within 5 s.
   */
  threat?: RegExp;
  onThreat?: () => Promise<boolean>;
  /**
   * With `hold`: a drop close by that no walk or climb reaches is dug to (through the stand's own walls, mostly),
   * and `onBack` is called once the player is back on the spot (blaze_stand puts its walls back).
   */
  digToDrops?: boolean;
  /** Before that dig: open the stand's wall on the drop's side (blaze_stand breaks it itself). */
  openFor?: (drop: { x: number; y: number; z: number }) => Promise<void>;
  onBack?: () => Promise<void>;
  /**
   * With none of `types` in range, explore this many frontier legs looking for them before giving up (animals
   * for food: in a real game the ones near spawn were all eaten and every hunt ended "no cow within 32").
   */
  seek?: number;
  /**
   * false: stop at `minHealth` even with a monster at arm's length (the caller has a better way out, such as
   * branch_mine walling the tunnel in). Fighting on is also off when two or more are at arm's length.
   */
  fightOn?: boolean;
  /**
   * With `hold`: put out fire in the spot (feet and head) and on the four cells round the feet. A blaze's fireball
   * sets the floor of a stand alight, on netherrack for good: "burned to a crisp while fighting Blaze" (standing in
   * fire) was 7 of the 41 Nether deaths of rta-dragon by 12-16, the most of any cause with 4 more burned or walked into fire.
   */
  douse?: boolean;
  /** With `hold`: ends the hold ("enough") once this says so, looked at every UNTIL_EVERY_MS (blaze_stand: the rods asked for). */
  until?: () => Promise<boolean>;
  /**
   * Endermen: stop once the player carries this many ender pearls, and until then, with none within `radius`, walk to
   * endermen seen up to ENDER_SIGHT blocks off before giving up (the hunt goes on without a new call).
   */
  pearls?: number;
  /**
   * Sheep: stop once the beds carried and the beds the wool carried makes (3 of one colour a bed) come to this many.
   * E3 (2027-01-01) had 14 white wool and 2 beds 145 s before its first 300 s hunt ended, and after crafting 2 beds
   * hunted 171 s more with the 8 wool that made the last 2.
   */
  beds?: number;
}

/** Beds carried, and beds the wool carried makes (3 of one colour a bed), from item counts. */
export function bedsInHand(counts: Record<string, number>): { beds: number; more: number; wool: string } {
  let beds = 0;
  let more = 0;
  let wool = "";
  let most = 0;
  for (const [id, n] of Object.entries(counts)) {
    if (/_bed$/.test(id)) beds += n;
    else if (/_wool$/.test(id)) {
      more += Math.floor(n / 3);
      if (n > most) [most, wool] = [n, id];
    }
  }
  return { beds, more, wool: wool ? `${most} ${shortId(wool)}` : "no wool" };
}

/** How often a hold asks its `until`. */
const UNTIL_EVERY_MS = 1500;

/** How often a hold that douses looks for fire round its spot. */
const DOUSE_EVERY_MS = 600;
const FIRE = /^minecraft:(soul_)?fire$/;

/** How far one `seek` leg walks before looking around again. */
const SEEK_LEG = 64;
/**
 * How far a hunt for pearls looks for endermen beyond its radius, and how far above or below (a forest's slopes). FA2
 * and FA3 (2027-01-01) took 20 and 25 minutes in the forest for 6 pearls: 8 and 11 fights ended "no enderman within
 * 32", and each was followed by a model turn (7 minutes in all) and a walk or a search to the next (3 to 8 minutes).
 */
const ENDER_SIGHT = 64;
const ENDER_SIGHT_DY = 16;
/** Most walks to endermen seen further off in one hunt. */
const ENDER_WALKS = 16;
/** An enderman this far off or more is first looked in the eyes to come over (it teleports near), then walked to. */
const ENDER_CALL_FROM = 6;
/**
 * A hunt for pearls eats between endermen under this health, and calls one over or walks to one further off only at
 * this health or more, with no other enderman within ENDER_CROWD. FA4 (2027-01-01) walked to endermen 50 to 65 blocks
 * off at health 11 to 14, called more over, and was slain by them.
 */
const ENDER_HUNT_HEALTH = 14;
/**
 * An enderman out of reach and out of sight (up on a ledge) is looked for from open ground this far round the player
 * (blocks), the nearest spot its eyes are in sight from, once per enderman. PA4 (2027-01-01) spent 15 minutes in a
 * forest of ledges letting endermen 30 blocks up be, one after another, none of them in sight from where it stood.
 */
const ENDER_SIGHT_RINGS = [3, 6, 9];
const ENDER_SIGHT_ANGLES = 12;
const ENDER_CROWD = 8;
/**
 * An enderman this close that the chase gets no nearer to (up at a pit's rim, on the step above) is not let be: it
 * strikes from there. The hunt faces it with the shield up between tries at a swing, and eats with none this close.
 * E4 (2027-01-02 01:45): travel dug the player 4 blocks down where it stood; "the enderman at 26 55 -267 stayed 3m off
 * for 15 s: out of reach, let be", then "ate cooked_beef between endermen" three times at health 15 to 14, and it was
 * slain by that enderman. PA13 (01:14): 13 to 1.8 health in 12 s while eating, in a hunt.
 */
const ENDER_GUARD_R = 5;
/** How long a chase of one so close may get no nearer before the shield goes up toward it. */
const ENDER_GUARD_MS = 2500;
/**
 * How far a seeking hunt looks for its animals before a blind leg (blocks). Within the 64 that the Nether jobs take
 * entities from without a line of sight (team-lead 12-30: taken as what a player would hear or see from a rise).
 */
const SEEK_SIGHT = 48;
/** Of those, only ones about level with the player: not a cave's or a cliff's. */
const SEEK_SIGHT_DY = 12;
/** Most walks to animals in sight in one hunt (each walk is followed by the fight within the radius). */
const SEEK_SIGHT_WALKS = 24;
/** Animals a hunt looks for on the surface. */
const ANIMAL = /^minecraft:(cow|pig|sheep|chicken|rabbit|mooshroom|goat)$/;
/** Raid mobs: they come in groups and pillagers shoot from range (death 59 and 62 of R2 on 12-13/12-14). */
const RAIDER = /^minecraft:(pillager|vindicator|evoker|ravager|illusioner)$/;
const SEEK_KEY = "fight.seekHeading";
/** A search leg that gets no nearer its end for this long ends there, and the next turns (TravelOptions.stallSeconds). */
const SEEK_STALL_S = 90;
const EMPTY_KEY = "fight.emptySpots";
const EMPTY_TTL = 2 * 3600_000;

/** Weapons in order of preference, with the attack cooldown (ms) that gives a full-strength hit. */
const WEAPONS: [RegExp, number][] = [
  [/^minecraft:netherite_sword$/, 650],
  [/^minecraft:diamond_sword$/, 650],
  [/^minecraft:iron_sword$/, 650],
  [/^minecraft:stone_sword$/, 650],
  [/^minecraft:(golden|wooden)_sword$/, 650],
  [/^minecraft:(netherite|diamond|iron)_axe$/, 1050],
  [/^minecraft:(stone|golden|wooden)_axe$/, 1300],
  // No sword or axe: a pickaxe hits two to four times as hard as a bare hand. R2 (12-14 18:01) fought a zombie
  // bare-handed inside branch_mine with a stone pickaxe in the bag and went from 20 to 2.5 health in 35 s. The
  // cheap ones first: the iron one is kept for the ore.
  [/^minecraft:stone_pickaxe$/, 850],
  [/^minecraft:(wooden|golden)_pickaxe$/, 850],
  [/^minecraft:(netherite|diamond|iron)_pickaxe$/, 850],
];

/**
 * Melee the nearest hostile mobs until none is left in the radius: equip the best sword or axe,
 * close in with path-finding, and swing on the weapon's cooldown. Stops when health gets low.
 * Creepers are skipped unless asked for (a hit does not stop their fuse), and so are zombified
 * piglins, piglins and endermen unless named in `types` (PROVOKABLE).
 */
/** Select the best sword or axe: its name and the cooldown (ms) of a full-strength hit. */
async function equipWeapon(rt: AgentRuntime): Promise<{ weapon: string; cooldown: number }> {
  const inv = await rt.body.inventory();
  for (const [re, ms] of WEAPONS) {
    const it = [...inv.hotbar, ...inv.main].find((i) => re.test(i.id));
    if (!it) continue;
    if (it.slot <= 8) await rt.body.selectHotbar(it.slot);
    else await rt.body.swapSlots(it.slot, inv.selectedSlot);
    return { weapon: shortId(it.id), cooldown: ms * TICK_SCALE };
  }
  return { weapon: "bare hand", cooldown: 300 * TICK_SCALE };
}

/** Food to eat in a fight, best first; never what hurts (rotten flesh, spider eye, poisonous potato, pufferfish). */
const FIGHT_FOODS = [
  "cooked_beef", "cooked_porkchop", "cooked_mutton", "golden_carrot", "cooked_salmon", "cooked_chicken", "baked_potato",
  "cooked_rabbit", "cooked_cod", "bread", "pumpkin_pie", "apple", "carrot", "melon_slice", "sweet_berries", "beetroot",
  "cookie", "dried_kelp", "beef", "porkchop", "mutton", "rabbit", "salmon", "cod", "potato",
].map((f) => `minecraft:${f}`);

/** Eat one item of the best food carried (holding the use key for its 32 ticks); its short id, or undefined with none. */
export async function eatBest(rt: AgentRuntime, ctx: JobContext): Promise<string | undefined> {
  const inv = await rt.body.inventory();
  const items = [...inv.hotbar, ...inv.main];
  const food = FIGHT_FOODS.map((id) => items.find((i) => i.id === id)).find((i) => i !== undefined);
  if (!food) return undefined;
  // Out of the dragon's breath first: eating holds the player 1.6 s where it stands (WB3 2027-01-02 03:23: three eats
  // in a cloud from health 13, dead).
  if (/the_end$/.test((await rt.body.self().catch(() => undefined))?.dimension ?? "") && breathAt(await breathClouds(rt), await rt.body.self())) {
    const out = await leaveEndBreath(rt, ctx).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    ctx.log(`before eating: ${out}`);
  }
  if (food.slot <= 8) await rt.body.selectHotbar(food.slot);
  else await rt.body.swapSlots(food.slot, inv.selectedSlot);
  await rt.body.startUsing();
  try {
    await ctx.sleep(1600 * TICK_SCALE + 300);
  } finally {
    await rt.body.stopUsing().catch(() => undefined);
  }
  return shortId(food.id);
}

/** Drops worth stepping out for while holding a spot. */
const HOLD_PICKUP = /^minecraft:(blaze_rod|ender_pearl)$/;
/** Mobs a run hunts for their drop: the fight picks it up where they die. */
const LOOT_MOB = /^minecraft:(enderman|blaze)$/;

/** Walk over the drop of a killed loot mob (a pearl, a rod) lying near where it died; room first when full. */
async function pickUpLoot(rt: AgentRuntime, ctx: JobContext, at: Pos): Promise<void> {
  const loot = async () => (await rt.body.entities(12, ["item"]).catch(() => [] as NearbyEntity[]))
    .filter((e) => e.item && HOLD_PICKUP.test(e.item.id) && horizontalDistance(e, at) <= 5 && Math.abs(e.y - at.y) <= 4);
  await ctx.sleep(300); // the drop appears a tick or two after the death
  let drops = await loot();
  if (!drops.length) return;
  // Thrown the other way, just before the walk: a pearl takes one slot and the next ones stack on it (16 a stack),
  // so the junk may come back later. Thrown at the start of the fight it was all picked up again in the chase (FA1).
  if ((await freeSlots(rt)) === 0) await makeRoom(rt, ctx, 1, [], drops[0]).catch(() => undefined);
  const before = await rt.body.itemCounts();
  for (let i = 0; i < 2 && drops.length; i++) {
    await pickUpDrops(rt, ctx, drops, totalItems(await rt.body.itemCounts()), 2, 1.5).catch(() => false);
    drops = await loot();
  }
  const now = await rt.body.itemCounts();
  const got = Object.keys(now).filter((id) => HOLD_PICKUP.test(id)).reduce((n, id) => n + (now[id] ?? 0) - (before[id] ?? 0), 0);
  if (got > 0) ctx.log(`picked up ${got} ${got === 1 ? "drop" : "drops"} (${Object.keys(now).filter((id) => HOLD_PICKUP.test(id) && (now[id] ?? 0) > (before[id] ?? 0)).map(shortId).join(", ")})`);
  else if (drops.length) ctx.log(`could not reach the ${shortId(drops[0]!.item!.id)} at ${fmtPos(drops[0]!)}`);
}
/** How far from the held spot a drop may lie to be fetched (blocks). */
const HOLD_PICKUP_RADIUS = 6;
/** Highest over the hold's spot a drop is climbed to (a ledge, the spawner's step); higher is a deck among the blazes. */
const HOLD_CLIMB_MAX = 3.2;
/**
 * Kills of every hold fight a job ran, for a result that covers the whole job: E4 (01-02 00:14) ended blaze_stand
 * with "0 killed" from its last pocket after killing blazes from two stands before it, and the model read it as none.
 */
export const holdKills = new WeakMap<JobContext, number>();
/** A struck mob gone from sight counts as killed only at this health or less before the blow (an iron sword's critical hit is 9). */
const KILL_HP = 9;
/** No walk out of a hold for a drop with this many shooters within 16 blocks. */
const HOLD_FETCH_MAX_SHOOTERS = 4;
/** The game's attack reach check (client side, with the mod's buffer) decides; this only skips hopeless tries. */
const HOLD_TRY_REACH = 6.5;
/** The dragon is 16 blocks long: its position is its middle, the head and body come within reach much further out. */
const holdReach = (type: string) => (/ender_dragon$/.test(type) ? 14 : HOLD_TRY_REACH);
/** Where to aim a hit: a blaze's middle, an enderman's legs (it stands outside a 2-high roof), else the chest. */
const holdAim = (type: string) => (/blaze$/.test(type) ? 0.9 : /enderman$/.test(type) ? 1.0 : 1.2);
/** An enderman's eyes over its feet (EnderMan: eye height 2.55). */
const ENDER_EYE = 2.55;
/** How long a hold looks an enderman in the eyes: it takes notice within a second or so (a target goal checked at random, then 5 ticks). */
const ENDER_GLANCE_MS = 1500;
/** When an enderman glanced at and not come is looked in the eyes again (ms). */
const ENDER_REGLANCE_MS = 12_000;
/** When an enderman whose eyes were hidden is looked for again (ms). */
const ENDER_HIDDEN_RECHECK_MS = 3000;

const BOW = "minecraft:bow";

/** A bow and an arrow carried: drawing it holds the use key, as a raised shield does. */
async function canDrawBow(rt: AgentRuntime): Promise<boolean> {
  const n = await rt.body.itemCounts().catch(() => ({}) as Record<string, number>);
  return (n[BOW] ?? 0) > 0 && ((n["minecraft:arrow"] ?? 0) > 0 || (n["minecraft:spectral_arrow"] ?? 0) > 0);
}

/**
 * Whether nothing solid stands between the player's eyes and an enderman's (the game checks this too before a stare
 * counts). A hold in ender_pocket's shelter looked at the nearest enderman whatever the walls and roof hid: PL3 (12-29
 * 14:21-14:40) glanced over the shield at endermen up in the trees and behind its walls for 12 minutes, none came.
 * Cells every quarter block along the line; a block with no collision (roots, sprouts, fungi) does not hide.
 */
async function eyesInSight(rt: AgentRuntime, me: Pos, m: Pos): Promise<boolean> {
  const from = { x: me.x, y: me.y + 1.62, z: me.z };
  const to = { x: m.x, y: m.y + ENDER_EYE, z: m.z };
  const d = Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z);
  const cells = new Map<string, Pos>();
  for (let t = 0.25; t < d - 0.4; t += 0.25) {
    const c = { x: Math.floor(from.x + ((to.x - from.x) * t) / d), y: Math.floor(from.y + ((to.y - from.y) * t) / d), z: Math.floor(from.z + ((to.z - from.z) * t) / d) };
    cells.set(`${c.x},${c.y},${c.z}`, c);
  }
  const probes = await rt.body.blocks([...cells.values()]).catch(() => [] as BlockProbe[]);
  return !probes.some((b) => b.loaded && !b.air && (b.height ?? 1) > 0);
}

/**
 * The nearest standing spot round `me` (ENDER_SIGHT_RINGS out, floor within a block of the player's) with `m`'s eyes
 * in sight from it: solid floor, not lava, with room for the player above.
 */
async function sightSpot(rt: AgentRuntime, me: Pos, m: Pos): Promise<Pos | undefined> {
  const y0 = Math.floor(me.y);
  const spots: Pos[] = [];
  for (const r of ENDER_SIGHT_RINGS)
    for (let i = 0; i < ENDER_SIGHT_ANGLES; i++) {
      const a = (i / ENDER_SIGHT_ANGLES) * 2 * Math.PI;
      const x = Math.floor(me.x + r * Math.cos(a));
      const z = Math.floor(me.z + r * Math.sin(a));
      for (const dy of [0, -1, 1]) spots.push({ x, y: y0 + dy, z });
    }
  const cells = spots.flatMap((p) => [{ ...p, y: p.y - 1 }, p, { ...p, y: p.y + 1 }]);
  const probes = await rt.body.blocks(cells).catch(() => [] as BlockProbe[]);
  const at = new Map(probes.map((b) => [`${b.x},${b.y},${b.z}`, b]));
  const open = (p: Pos) => {
    const b = at.get(`${p.x},${p.y},${p.z}`);
    return !!b && b.loaded && (b.air || (b.height ?? 1) === 0) && !/lava|fire/.test(b.id ?? "");
  };
  const floor = (p: Pos) => {
    const b = at.get(`${p.x},${p.y},${p.z}`);
    return !!b && b.loaded && !b.air && (b.height ?? 1) > 0 && !/lava|magma|fire/.test(b.id ?? "");
  };
  const seen = new Set<string>();
  for (const p of spots) {
    const k = `${p.x},${p.z}`;
    if (seen.has(k)) continue;
    if (!floor({ ...p, y: p.y - 1 }) || !open(p) || !open({ ...p, y: p.y + 1 })) continue;
    seen.add(k);
    const stand = { x: p.x + 0.5, y: p.y, z: p.z + 0.5 };
    if (await eyesInSight(rt, stand, m)) return stand;
  }
  return undefined;
}

/** The floor two blocks out from the player toward a mob: where a hold looks while an enderman it angered comes. */
function floorToward(me: Pos, m: Pos): Pos {
  const dx = m.x - me.x;
  const dz = m.z - me.z;
  const d = Math.hypot(dx, dz) || 1;
  return { x: me.x + (dx / d) * 2, y: Math.floor(me.y), z: me.z + (dz / d) * 2 };
}

/** Mobs that shoot from afar: a shield held up toward them stops the shot (12-12: blaze fireballs, 20 to 1 health in 40 s). */
const SHOOTER = /^minecraft:(blaze|skeleton|stray|bogged|ghast|pillager|piglin)$/;
const SHIELD = "minecraft:shield";
/** Mobs that strike at arm's length: a shield held up between swings takes the blow (and a wither skeleton's wither). */
const MELEE = /^minecraft:(wither_skeleton|zombie|husk|drowned|zombie_villager|zombified_piglin|piglin_brute|vindicator|hoglin|zoglin|enderman|spider|cave_spider)$/;
/** How close a `threat` mob comes before a hold calls onThreat (blocks). */
const THREAT_REACH = 4;
/** How often a dragon hold looks for its breath on the ground (ms), how far (blocks), and the margin round a cloud. */
const BREATH_CHECK_MS = 400;
const BREATH_SEEN = 16;
const BREATH_MARGIN = 0.8;
/**
 * A hold on the perched dragon (see holdGround): in to strike its head at or above this health, at most this many
 * strikes a trip in, from this far beside the head, with the head's middle within this reach of the eyes.
 */
const PERCH_STRIKE_HEALTH = 12;
const PERCH_TRIP_HITS = 3;
const PERCH_STRIKE_FROM = 2.2;
const PERCH_STRIKE_REACH = 3.3;
/** How far a hold on the dragon hops to the side when it has stood too long after a run out of the breath. */
const HOP_SIDE = 4;
/** How far a hold on the perched dragon looks for it while it waits out of the flame (past SAFE_OUT from the fountain). */
const PERCH_SEEN = 40;
/** The player-inventory index of the off hand (inventory.swapSlots). */
const OFFHAND_SLOT = 40;

/**
 * The off hand's shield and the spares carried. A shield wears out: on easy a blaze's fireball blocked takes 4 of its 336
 * points (1 + the 3.5 damage), so about 84 of them break it. E1 (12-30) raised the kit's shield 93 times by 11:33, 40
 * minutes into the blaze hunt, and it broke: the rest of the run (7 of its 9 deaths to blazes and fire) had none.
 */
export interface ShieldWear {
  held: boolean;
  /** Points left of the one in the off hand. */
  left?: number;
  max?: number;
  spares: number;
}

export async function shieldWear(rt: AgentRuntime): Promise<ShieldWear> {
  const inv = await rt.body.inventory().catch(() => ({ hotbar: [], main: [] }) as unknown as Inventory);
  const spares = [...inv.hotbar, ...inv.main].filter((i) => i.id === SHIELD).length;
  const eq = (await rt.body.equipment().catch(() => undefined)) as { offHand?: { id?: string; damage?: number; maxDamage?: number } } | undefined;
  const o = eq?.offHand;
  if (o?.id !== SHIELD) return { held: false, spares };
  return { held: true, spares, ...(o.maxDamage ? { left: o.maxDamage - (o.damage ?? 0), max: o.maxDamage } : {}) };
}

/** What a job's result says of the shield: its wear, or that none is left and how to make one. */
export function shieldNote(w: ShieldWear, broke = 0): string {
  if (w.held) {
    const shots = w.left !== undefined ? Math.floor(w.left / 4) : undefined;
    const wear = w.left !== undefined && w.max ? `shield ${w.left}/${w.max} left (about ${shots} more fireball${shots === 1 ? "" : "s"})` : "shield in the off hand";
    // Worn out with no spare: say so while there is time to make one (SH1 12-31 practice heard "about 1 more" and
    // fought on until it broke among 21 blazes).
    const low = !w.spares && shots !== undefined && shots <= 5 ? "; no spare: make one (1 iron ingot + 6 planks, crafting table) away from the blazes before it breaks" : "";
    return `${wear}${w.spares ? `, ${w.spares} spare` : ""}${broke ? `; ${broke} broke and the spare went in its place` : ""}${low}`;
  }
  return `${broke ? "the shield broke and " : ""}no shield left: fireballs land and set you alight; make one (1 iron ingot + 6 planks, crafting table) and carry it in the off hand before more blazes`;
}

/** The shield's wear in a few words for a progress line: "shield 20/336 (5 fireballs), no spare", "no shield". */
export function shieldShort(w: ShieldWear): string {
  if (!w.held) return w.spares ? `shield not in hand, ${w.spares} carried` : "no shield";
  if (w.left === undefined || !w.max) return "";
  const shots = Math.floor(w.left / 4);
  return `shield ${w.left}/${w.max} (${shots} fireball${shots === 1 ? "" : "s"})${w.spares ? `, ${w.spares} spare` : shots <= 5 ? ", no spare" : ""}`;
}

/** Put a carried shield in the off hand unless one is there already; whether one is there. */
export async function shieldToOffhand(rt: AgentRuntime, ctx: JobContext): Promise<boolean> {
  const eq = (await rt.body.equipment().catch(() => undefined)) as { offHand?: { id?: string } } | undefined;
  if (eq?.offHand?.id === SHIELD) return true;
  const inv = await rt.body.inventory();
  const carried = [...inv.hotbar, ...inv.main].find((i) => i.id === SHIELD);
  if (carried && carried.slot !== OFFHAND_SLOT) {
    await rt.body.swapSlots(carried.slot, OFFHAND_SLOT);
    ctx.log("shield in the off hand");
    return true;
  }
  return !!carried;
}

/** Fireballs taken and kills over the holds of one blaze stand (FightOptions.fireTally). */
export interface FireTally {
  start: number;
  events: { t: number; blocked: number; kill: number }[];
}

/** How often a hold looks whether its shield broke (ms). */
const SHIELD_CHECK_MS = 2000;

async function holdGround(rt: AgentRuntime, ctx: JobContext, opts: FightOptions, types: string[] | undefined): Promise<string> {
  const radius = opts.radius ?? 12;
  const minHealth = opts.minHealth ?? 6;
  const deadline = Date.now() + (opts.maxSeconds ?? 60) * 1000;
  let { weapon, cooldown } = await equipWeapon(rt);
  ctx.log(`weapon: ${weapon}; holding this spot`);
  let shield = await shieldToOffhand(rt, ctx).catch(() => false);
  let shieldAt = Date.now();
  // The shield's wear on the progress line, which every job_status shows (the log's first lines scroll away: SH2
  // 12-31 practice polled 52 s in and never saw its "shield 20/336 left").
  const wear0 = await shieldWear(rt).catch(() => ({ held: false, spares: 0 }) as ShieldWear);
  let wearShown = shieldShort(wear0);
  let wearLeft = wear0.left;
  let hpAt = (await rt.body.self()).health;
  const tally = opts.fireTally;
  let untilAt = 0;
  let shieldBroke = 0;
  let shieldSaid = false;
  let blocking = false;
  let raised = 0;
  /** Drops tried and not reached: not tried again. */
  const unreachable = new Set<string>();
  const lower = async () => {
    if (!blocking) return;
    blocking = false;
    await rt.body.stopUsing().catch(() => undefined);
  };
  let spot: Pos = await rt.body.self();
  const home = { ...spot };
  let hits = 0;
  let dodged = 0;
  let breathAt = 0;
  let clouds: NearbyEntity[] = [];
  /** The last run out of the breath, and where and since when the player has stood (see STILL_MAX_MS). */
  let escapedAt = 0;
  let stillFrom: { p: Pos; t: number } | undefined;
  let hopSide = 1;
  const inBreath = (p: Pos) => clouds.some((e) => Math.hypot(e.x - p.x, e.z - p.z) <= (e.radius ?? 3) + BREATH_MARGIN && Math.abs(e.y - p.y) <= 2.5);
  let kills = 0;
  let ate = 0;
  let picked = 0;
  let lastHit = 0;
  let lowAt = 0;
  let threatAt = 0;
  let doused = 0;
  let douseAt = 0;
  const struck = new Map<string, { at: number; hp?: number }>(); // uuid -> when we last hit it, its health last seen
  const provoked = new Map<string, number>(); // enderman uuid -> when we last looked it in the eyes
  let glances = 0;
  const hidden = new Map<string, number>(); // enderman uuid -> times its eyes were out of sight when it was due a glance
  const want = (m: NearbyEntity) =>
    (types ? types.includes(m.type) : !PROVOKABLE.test(m.type)) && (opts.creepers || !/creeper/.test(m.type));
  // The dragon's health when the hold first saw it and last saw it: whether the holds wear it down or crystals heal it
  // back is what decides between fighting on and going for the caged crystals (A0, 12-28).
  const dragon: { first?: number; last?: number; part?: string } = {};
  const dragonNote = () =>
    dragon.first === undefined ? "" : `; dragon health ${dragon.first.toFixed(0)} → ${(dragon.last ?? dragon.first).toFixed(0)} of 200${dragon.part ? ` (last hit on its ${dragon.part})` : ""}`;
  let shieldEnd = "";
  const summary = (why: string) =>
    `${why}: held ${fmtPos(spot)}; ${kills} killed, ${hits} hit${hits === 1 ? "" : "s"} with ${weapon}, ate ${ate}, picked up ${picked}${shield || shieldBroke ? `, shield raised ${raised} time${raised === 1 ? "" : "s"}` : ""}${shieldEnd ? ` (${shieldEnd})` : ""}${doused ? `, put out fire ${doused} time${doused === 1 ? "" : "s"}` : ""}${dodged ? `, stepped out of the dragon's breath ${dodged} time${dodged === 1 ? "" : "s"}` : ""}${perch.count ? `, waited out ${perch.count} perch${perch.count === 1 ? "" : "es"} out of the flame's reach and struck the head ${perch.all} time${perch.all === 1 ? "" : "s"}` : ""}${glances ? `, looked ${glances} time${glances === 1 ? "" : "s"} into endermen's eyes` : ""}${hidden.size ? ` (${hidden.size} enderm${hidden.size === 1 ? "an" : "en"} stood out of sight)` : ""}${dragonNote()}`;
  // The shield's wear, said at the end of the hold (the model never knew E1's kit shield had broken).
  const wearNote = async (): Promise<void> => {
    shieldEnd = shieldNote(await shieldWear(rt), shieldBroke);
  };
  const dragonHold = !!types?.some((t) => /ender_dragon$/.test(t));
  /** The fountain's top (null: not seen), the dragon's last place, the perch under way and the strikes at its head. */
  const perch = { top: undefined as number | null | undefined, last: undefined as Pos | undefined, since: 0, count: 0, hits: 0, trip: 0, all: 0 };
  /** Feet height of standable ground in the column at `p`, near the fountain's foot. */
  const groundNear = async (p: Pos): Promise<Pos | undefined> => {
    if (perch.top === undefined || perch.top === null) return undefined;
    const [x, z] = [Math.floor(p.x), Math.floor(p.z)];
    const cells = Array.from({ length: 14 }, (_, k) => ({ x, y: perch.top! + 2 - k, z }));
    const b = await rt.body.blocks(cells).catch(() => [] as BlockProbe[]);
    const open = (q: BlockProbe | undefined) => !!q && q.loaded !== false && (q.air === true || (q.height ?? 1) === 0);
    for (let k = 1; k < cells.length - 1; k++) {
      const floor = b[k + 1];
      if (open(b[k]) && open(b[k - 1]) && !!floor && floor.loaded !== false && !open(floor)) return { x: x + 0.5, y: cells[k]!.y, z: z + 0.5 };
    }
    return undefined;
  };
  const sprintTo = async (to: Pos): Promise<void> => {
    await rt.body.pathTo(to, { reachRadius: 0.8, timeoutSeconds: 4, allowDig: false, allowPillar: false, sprint: true }).catch(() => undefined);
    await waitNavigation(rt, ctx, 4_000);
  };
  /**
   * One step while the dragon perches: out at SAFE_OUT while a flame lies by its head (or on the player), the health is
   * low or this trip struck PERCH_TRIP_HITS times; else in beside the head and the sword at it.
   */
  const perchTurn = async (me: SelfState, drag: NearbyEntity): Promise<void> => {
    await lower();
    const lying = await breathClouds(rt);
    const parts = (await rt.body.entities(32, ["other"]).catch(() => [] as NearbyEntity[])).filter((e) => /ender_dragon$/.test(e.type));
    const d = Math.hypot(me.x - drag.x, me.z - drag.z) || 1;
    const head = dragonHead(drag, parts) ?? { x: drag.x + ((me.x - drag.x) / d) * HEAD_OUT, y: drag.y - 1, z: drag.z + ((me.z - drag.z) / d) * HEAD_OUT };
    const flame = lying.some((c) => Math.hypot(c.x - head.x, c.z - head.z) <= (c.radius ?? 3) + 3);
    // (breathAt is the hold's own timer here: the cloud's box inline.)
    const inIt = lying.some((c) => Math.hypot(c.x - me.x, c.z - me.z) <= (c.radius ?? 3) + BREATH_MARGIN && c.y < me.y + 1.8 && c.y + 0.5 > me.y + 0.01);
    const w0 = outFromFountain(spot, SAFE_OUT, me.y);
    const wait = (await groundNear(w0)) ?? w0;
    const atWait = Math.hypot(me.x - wait.x, me.z - wait.z) <= 2;
    if (flame || inIt || me.health < PERCH_STRIKE_HEALTH || perch.trip >= PERCH_TRIP_HITS) {
      if (!atWait) {
        ctx.progress(`out of the perched dragon's flame to ${fmtPos(wait)} · health ${me.health.toFixed(0)}`);
        await sprintTo(wait);
        return;
      }
      perch.trip = 0;
      ctx.progress(`waiting out of the perched dragon's flame · dragon ${drag.health?.toFixed(0) ?? "?"}/200 · health ${me.health.toFixed(0)}`);
      if (me.food < 20 && (me.health < 20 || me.food <= 14)) {
        const food = await eatBest(rt, ctx);
        if (food) {
          ate++;
          ({ weapon, cooldown } = await equipWeapon(rt));
          return;
        }
      }
      if (me.health <= minHealth) {
        await wearNote();
        throw new JobFailure(`stopped for safety: health ${me.health.toFixed(0)}/${me.maxHealth.toFixed(0)} (limit ${minHealth}), nothing to eat — ${summary("so far")}`);
      }
      await ctx.sleep(150);
      return;
    }
    const eye = { x: me.x, y: me.y + 1.62, z: me.z };
    if (Math.hypot(head.x - eye.x, head.y + 0.5 - eye.y, head.z - eye.z) <= PERCH_STRIKE_REACH) {
      if (Date.now() - lastHit < cooldown) {
        await ctx.sleep(50);
        return;
      }
      await rt.body.lookAt({ x: head.x, y: head.y + 0.5, z: head.z }).catch(() => undefined);
      const r: { ok?: boolean; part?: string } = await rt.body.attack(drag.uuid).catch(() => ({ ok: false }));
      if (r.ok !== false) {
        hits++;
        perch.hits++;
        perch.all++;
        perch.trip++;
        lastHit = Date.now();
        struck.set(drag.uuid, { at: lastHit, hp: drag.health });
        if (r.part) dragon.part = r.part;
      }
      return;
    }
    // In between two flames: beside the head on the player's side.
    const dh = Math.hypot(me.x - head.x, me.z - head.z) || 1;
    const at = { x: head.x + ((me.x - head.x) / dh) * PERCH_STRIKE_FROM, y: me.y, z: head.z + ((me.z - head.z) / dh) * PERCH_STRIKE_FROM };
    ctx.progress(`in to strike the perched dragon's head at ${fmtPos(head)} · health ${me.health.toFixed(0)}`);
    await sprintTo((await groundNear(at)) ?? at);
  };
  try {
  for (;;) {
    ctx.checkpoint();
    if (Date.now() > deadline) {
      await wearNote();
      return summary("time limit");
    }
    if (opts.until && Date.now() - untilAt >= UNTIL_EVERY_MS) {
      untilAt = Date.now();
      if (await opts.until().catch(() => false)) {
        await wearNote();
        return summary("enough");
      }
    }
    // Broken in the hold: the spare carried into the off hand at once (the client's shield reflex uses that hand only).
    if ((shield || !shieldSaid) && Date.now() - shieldAt >= SHIELD_CHECK_MS) {
      shieldAt = Date.now();
      const w = await shieldWear(rt);
      wearShown = shieldShort(w);
      if (tally) {
        // points off the shield (4 a fireball on easy), the whole of what was left when it broke; with no shield, a
        // fall of 3 or more in health since the last look
        const hp = (await rt.body.self()).health;
        const off = w.held && wearLeft !== undefined && w.left !== undefined && w.left < wearLeft ? wearLeft - w.left : !w.held && shield && wearLeft ? wearLeft : 0;
        const hits = off > 0 ? Math.max(1, Math.round(off / 4)) : !w.held && hp <= hpAt - 3 ? 1 : 0;
        if (hits) tally.events.push({ t: Date.now(), blocked: hits, kill: 0 });
        hpAt = hp;
      }
      wearLeft = w.left;
      if (!w.held && shield) {
        await lower();
        shield = w.spares > 0 && (await shieldToOffhand(rt, ctx).catch(() => false));
        shieldBroke++;
        shieldSaid = !shield;
        ctx.log(shield ? "the shield broke: the spare one in the off hand" : `the shield broke and no spare is carried: ${shieldNote({ held: false, spares: 0 })}`);
      } else if (!w.held && !shield && !shieldSaid) {
        shieldSaid = true;
        ctx.log(shieldNote(w));
      }
    }
    const self = await rt.body.self();
    const seen = await rt.body.entities(radius, types ? ["hostile", "passive"] : ["hostile"]);
    const mobs = seen.filter(want).sort((a, b) => a.distance - b.distance);
    const near = mobs.filter((m) => m.distance <= holdReach(m.type));
    // Out at the perch's waiting spot (SAFE_OUT from the fountain) the dragon is beyond a hold's radius of 12: looked for
    // farther then (PH2 2027-01-02: each perch "ended" as the player got out there, and the hold walked back in).
    const drag = mobs.find((m) => /ender_dragon$/.test(m.type) && m.health !== undefined)
      ?? (dragonHold && perch.since ? (await rt.body.entities(PERCH_SEEN, ["hostile"]).catch(() => [] as NearbyEntity[])).find((m) => /ender_dragon$/.test(m.type) && m.health !== undefined) : undefined);
    if (drag) {
      dragon.first ??= drag.health;
      dragon.last = drag.health;
    }
    // A hold within the perched dragon's flame (E4 2027-01-02 03:36: by the fountain after bed_bomb ran out of beds,
    // dead of the flame there): while it perches, out of the flame's reach, in to strike its head between two flames.
    if (dragonHold && drag && Math.hypot(spot.x - 0.5, spot.z - 0.5) < FLAME_REACH && Math.hypot(drag.x - 0.5, drag.z - 0.5) <= 2 * PERCH_NEAR) {
      if (perch.top === undefined) {
        const column = await rt.body.blocks(Array.from({ length: 90 }, (_, k) => ({ x: 0, y: 120 - k, z: 0 }))).catch(() => [] as BlockProbe[]);
        const i = column.findIndex((b) => b.id === "minecraft:bedrock");
        perch.top = i < 0 ? null : 120 - i;
      }
      const onTop = perch.top !== null && Math.hypot(drag.x - 0.5, drag.z - 0.5) <= PERCH_NEAR && Math.abs(drag.y - (perch.top + 1)) <= 3;
      const still = !!perch.last && Math.hypot(drag.x - perch.last.x, drag.y - perch.last.y, drag.z - perch.last.z) < 0.6;
      perch.last = { x: drag.x, y: drag.y, z: drag.z };
      if (onTop && (still || perch.since > 0)) {
        if (!perch.since) {
          perch.since = Date.now();
          perch.count++;
          perch.hits = 0;
          const w = outFromFountain(spot, SAFE_OUT, self.y);
          ctx.log(`the dragon perched on the fountain (health ${drag.health?.toFixed(0) ?? "?"}): waiting out of its flame's reach by ${fmtPos(w)}, in to strike its head between two flames`);
        }
        await perchTurn(self, drag);
        continue;
      }
    } else {
      perch.last = drag ? { x: drag.x, y: drag.y, z: drag.z } : undefined;
    }
    if (perch.since) {
      ctx.log(`the dragon left the fountain: struck its head ${perch.hits} time${perch.hits === 1 ? "" : "s"} in that perch; back to ${fmtPos(spot)}`);
      perch.since = 0;
      perch.trip = 0;
    }
    // The dragon's breath lies on the ground as a cloud that hurts whoever stands in it: about 20 of A1's 35 deaths
    // (12-26) were its magic, and in F1 (12-28) holds by the fountain stood in it until they stopped at minHealth. Out
    // of it to the nearest clear spot round it, as near the first spot as can be, and the hold goes on from there.
    if (types?.some((t) => /ender_dragon$/.test(t)) && Date.now() - breathAt >= BREATH_CHECK_MS) {
      breathAt = Date.now();
      clouds = (await rt.body.entities(BREATH_SEEN, ["object"])).filter((e) => /area_effect_cloud$/.test(e.type));
      const inside = inBreath;
      if (inside(self)) {
        const c = clouds.filter((e) => Math.abs(e.y - self.y) <= 2.5).sort((a, b) => Math.hypot(a.x - self.x, a.z - self.z) - Math.hypot(b.x - self.x, b.z - self.z))[0]!;
        // Past the radius it will grow to; the near ring only when nothing out there is clear.
        const ring = (d: number) => Array.from({ length: 8 }, (_, k) => {
          const a = (k * Math.PI) / 4;
          return { x: c.x + Math.cos(a) * d, y: self.y, z: c.z + Math.sin(a) * d };
        }).filter((p) => !inside(p)).sort((a, b) => Math.hypot(a.x - home.x, a.z - home.z) - Math.hypot(b.x - home.x, b.z - home.z))[0];
        const out = ring(clearOf(c)) ?? ring((c.radius ?? 3) + BREATH_MARGIN + 1.5);
        if (out) {
          await lower();
          await rt.body.pathTo(out, { reachRadius: 1, timeoutSeconds: 6, allowDig: false, allowPillar: false, sprint: true }).catch(() => undefined);
          await waitNavigation(rt, ctx, 7_000);
          spot = await rt.body.self();
          escapedAt = Date.now();
          stillFrom = undefined;
          if (dodged++ < 5) ctx.log(`stepped out of the dragon's breath at ${fmtPos(c)} to ${fmtPos(spot)}`);
          continue;
        }
      }
    }
    // A blaze hold left wither skeletons alone (not one of its types) while they came into the opening: D2 and D1
    // (12-16) died in the pocket to them, D3 fled one into lava.
    const threat = opts.threat && opts.onThreat ? seen.find((m) => opts.threat!.test(m.type) && m.distance <= THREAT_REACH) : undefined;
    if (threat && Date.now() - threatAt > 5000) {
      threatAt = Date.now();
      await lower();
      if (await opts.onThreat!()) {
        ({ weapon, cooldown } = await equipWeapon(rt));
        continue;
      }
    }
    // Not shut out (it stands in the opening, where no block goes: D1 12-16 06:17 died so with the change above in
    // place): strike it like a blaze, and hold the shield toward it between swings.
    if (threat && !near.some((m) => m.uuid === threat.uuid)) near.unshift(threat);
    if (threat && shield && Date.now() - lastHit < cooldown) {
      await rt.body.lookAt({ x: threat.x, y: threat.y + 1.2, z: threat.z }).catch(() => undefined);
      if (!blocking) {
        await rt.body.startUsing().catch(() => undefined);
        blocking = true;
        raised++;
      }
      await ctx.sleep(100);
      continue;
    }
    // A mob we hit that is gone within 3 s died (a blaze that flies off keeps its uuid in range), if it was low enough
    // for one more blow to kill: the entity list holds only what is in sight, and a blaze at full health out of sight
    // once the opening shut was counted as killed (12-17/18: 79 "killed" from blaze stands, 2 rods).
    for (const [uuid, s] of [...struck]) {
      const m = mobs.find((e) => e.uuid === uuid);
      if (m) {
        if (m.health !== undefined) s.hp = m.health;
        if (Date.now() - s.at > 30_000) struck.delete(uuid);
        continue;
      }
      struck.delete(uuid);
      if (Date.now() - s.at < 3000 && (s.hp === undefined || s.hp <= KILL_HP)) {
        kills++;
        holdKills.set(ctx, (holdKills.get(ctx) ?? 0) + 1);
        tally?.events.push({ t: Date.now(), blocked: 0, kill: 1 });
      }
    }
    // Shot at and nothing coming to the sword: SH4 (12-31 practice) held a pocket 10 blocks off the cage, open toward
    // the blazes, and used up two shields in 9 minutes (about 85 fireballs) for few kills, then burned.
    if (tally && opts.fireLimit && Date.now() - tally.start >= opts.fireLimit.windowS * 1000) {
      const since = Date.now() - opts.fireLimit.windowS * 1000;
      const recent = tally.events.filter((e) => e.t >= since);
      const taken = recent.reduce((a, e) => a + e.blocked, 0);
      const killed = recent.reduce((a, e) => a + e.kill, 0);
      if (taken > opts.fireLimit.blocked && killed < opts.fireLimit.kills) {
        await lower();
        await wearNote();
        return summary(`under fire: ${taken} fireballs taken and ${killed} killed in ${opts.fireLimit.windowS}s`);
      }
    }
    if (opts.onLow && self.health <= (opts.lowAt ?? minHealth) && Date.now() - lowAt > 20_000) {
      lowAt = Date.now();
      await lower();
      if (await opts.onLow()) {
        ({ weapon, cooldown } = await equipWeapon(rt));
        continue;
      }
    }
    if (opts.douse && Date.now() - douseAt >= DOUSE_EVERY_MS) {
      douseAt = Date.now();
      const [fx, fy, fz] = [Math.floor(spot.x), Math.floor(spot.y), Math.floor(spot.z)];
      const cells = [{ x: fx, y: fy, z: fz }, { x: fx, y: fy + 1, z: fz }, { x: fx + 1, y: fy, z: fz }, { x: fx - 1, y: fy, z: fz },
        { x: fx, y: fy, z: fz + 1 }, { x: fx, y: fy, z: fz - 1 }];
      const fires = (await rt.body.blocks(cells).catch(() => [] as BlockProbe[])).filter((p) => !!p.id && FIRE.test(p.id));
      if (fires.length) {
        await lower();
        for (const f of fires) {
          await rt.body.lookAt(centerOf(f)).catch(() => undefined);
          await rt.body.breakBlock(f).catch(() => undefined);
        }
        if (doused++ < 3) ctx.log(`put out the fire at ${fires.map((f) => fmtPos(f)).join(", ")}`);
        continue;
      }
    }
    const hungry = self.food <= 14 || (self.health < 14 && self.food < 20);
    if (self.health <= minHealth || (hungry && near.length === 0)) {
      await lower();
      const food = self.food < 20 ? await eatBest(rt, ctx) : undefined;
      if (food) {
        ate++;
        ctx.log(`ate ${food} (health ${self.health.toFixed(0)}, food ${self.food})`);
        ({ weapon, cooldown } = await equipWeapon(rt));
        continue;
      }
      if (self.health <= minHealth) {
        await wearNote();
        throw new JobFailure(`stopped for safety: health ${self.health.toFixed(0)}/${self.maxHealth.toFixed(0)} (limit ${minHealth}), nothing to eat — ${summary("so far")}`);
      }
    }
    ctx.progress(`${mobs.length ? `${shortId(mobs[0]!.type)} at ${fmtDistance(mobs[0]!.distance)}` : "waiting"} · health ${self.health.toFixed(0)} · ${kills} killed${dragon.last !== undefined ? ` · dragon ${dragon.last.toFixed(0)}/200` : ""}${wearShown ? ` · ${wearShown}` : ""}`);
    // Between swings at a mob in reach, the shield toward the nearest shooter: a blaze's fireball sets the player
    // alight, and 20 of the 30 Nether deaths of 12-16 06:00-12:00 were fire, most of them in a stand striking blazes
    // with the shield down for the whole of the sword's cooldown.
    if (shield && near.length && Date.now() - lastHit < cooldown - 100) {
      const shooter = mobs.find((m) => SHOOTER.test(m.type));
      if (shooter) {
        await rt.body.lookAt({ x: shooter.x, y: shooter.y + holdAim(shooter.type), z: shooter.z }).catch(() => undefined);
        if (!blocking) {
          await rt.body.startUsing().catch(() => undefined);
          blocking = true;
          raised++;
        }
        await ctx.sleep(50);
        continue;
      }
    }
    let swung = false;
    if (near.length && Date.now() - lastHit >= cooldown) {
      await lower();
      for (const m of near.slice(0, 3)) {
        // A sword's sweep strikes what stands within a block of the target, and one zombified piglin struck turns its
        // whole group: D4 (12-16 14:58, 16:26, 16:41) was slain by them three times at its blaze stand.
        if (!PROVOKABLE.test(m.type) && seen.some((c) => PROVOKABLE.test(c.type) && !want(c) && Math.hypot(c.x - m.x, c.z - m.z) <= 2.2 && Math.abs(c.y - m.y) <= 1.5)) continue;
        await rt.body.lookAt({ x: m.x, y: m.y + holdAim(m.type), z: m.z }).catch(() => undefined);
        const r: { ok?: boolean; part?: string } = await rt.body.attack(m.uuid).catch(() => ({ ok: false }));
        if (r.ok !== false) {
          hits++;
          lastHit = Date.now();
          struck.set(m.uuid, { at: lastHit, hp: m.health });
          if (r.part) dragon.part = r.part;
          swung = true;
          break;
        }
      }
    }
    if (!swung && near.length === 0) {
      // Knocked out of the spot (a fireball, a hit): back in before anything else.
      if (Math.hypot(self.x - spot.x, self.z - spot.z) > 1.2 || Math.abs(self.y - spot.y) > 1.5) {
        await lower();
        await rt.body.pathTo(spot, { reachRadius: 0.5, timeoutSeconds: 8 }).catch(() => undefined);
        continue;
      }
      // Not long on one spot after a run out of the breath: a hop to the side, the hold on from there.
      if (dragonHold && Date.now() - escapedAt < KEEP_MOVING_MS) {
        if (!stillFrom || Math.hypot(self.x - stillFrom.p.x, self.z - stillFrom.p.z) > 1.2) stillFrom = { p: { x: self.x, y: self.y, z: self.z }, t: Date.now() };
        else if (Date.now() - stillFrom.t >= STILL_MAX_MS) {
          const dx = self.x - 0.5;
          const dz = self.z - 0.5;
          const d = Math.hypot(dx, dz) || 1;
          hopSide = -hopSide;
          const hop = [hopSide, -hopSide].map((k) => ({ x: self.x + (-dz / d) * k * HOP_SIDE, y: self.y, z: self.z + (dx / d) * k * HOP_SIDE })).find((q) => !inBreath(q));
          stillFrom = undefined;
          if (hop) {
            await lower();
            await rt.body.pathTo(hop, { reachRadius: 1, timeoutSeconds: 3, allowDig: false, allowPillar: false, sprint: true }).catch(() => undefined);
            await waitNavigation(rt, ctx, 3_000);
            spot = await rt.body.self();
            continue;
          }
        }
      }
      const drop = (await rt.body.entities(HOLD_PICKUP_RADIUS + 2, ["item"]))
        .find((e) => e.item && HOLD_PICKUP.test(e.item.id) && !unreachable.has(e.uuid) && Math.hypot(e.x - spot.x, e.y - spot.y, e.z - spot.z) <= HOLD_PICKUP_RADIUS);
      // Not out of the walls with a crowd of shooters about, near or not: D1 (12-17 09:22) went for a rod with 13
      // blazes within 16 blocks of its pocket, did not reach it and was fireballed on the way back.
      const shooters = mobs.filter((m) => SHOOTER.test(m.type) && m.distance <= 16).length;
      // Not into the dragon's breath for a drop: F1 (12-28 14:11) went for an ender pearl by the fountain with the
      // dragon at 47 of 200 and died of its magic there.
      if (drop && mobs.every((m) => m.distance > 8) && shooters < HOLD_FETCH_MAX_SHOOTERS && !inBreath(drop)) {
        await lower();
        ctx.log(`fetching ${drop.item!.count}x ${shortId(drop.item!.id)} at ${fmtPos(drop)}`);
        // pathTo only starts the walk: wait for it before turning back, or the walk back replaces it at once and the
        // drop is never reached (12-13, D1: eight "fetching blaze_rod" in a row from the stand, 0 rods).
        const id = drop.item!.id;
        const had = (await rt.body.itemCounts())[id] ?? 0;
        const fetch = async (allowPillar: boolean, allowDig = false): Promise<number> => {
          let walked = true;
          await rt.body.pathTo(drop, { reachRadius: 0.5, timeoutSeconds: 8, allowPillar, ...(allowDig ? { allowDig } : {}) }).catch(() => {
            walked = false;
          });
          if (walked) await waitNavigation(rt, ctx, 12_000);
          await ctx.sleep(400);
          return ((await rt.body.itemCounts())[id] ?? 0) - had;
        };
        let got = await fetch(false);
        // A rod on a step above the stand (the spawner's platform, a ledge of the bridge): seven of the "could not
        // reach" rods of 12-14 and 12-15 lay one to three blocks up, and 11 blazes killed from stands left 1 rod.
        // Climb to it with a block or two under the feet. Not to a deck higher up, among the blazes: R2 and D3 (12-19
        // 09:24, 09:51) climbed 5 blocks to rods by the spawner and were burnt and shot down; blaze_stand's sweep digs
        // those down from under them.
        if (got <= 0 && drop.y > spot.y + 0.9 && drop.y <= spot.y + HOLD_CLIMB_MAX) {
          ctx.log(`the ${shortId(id)} at ${fmtPos(drop)} is ${Math.round(drop.y - spot.y)} up: climbing to it`);
          got = await fetch(true);
        }
        // Behind the stand's own walls (D4 12-16 07:00: a pocket on the spawner's platform killed 10 blazes in 3
        // minutes and every rod lay just outside it, "could not reach" each one): dig out to it, then wall in again.
        let dug = false;
        if (got <= 0 && opts.digToDrops && Math.hypot(drop.x - spot.x, drop.z - spot.z) <= 4 && Math.abs(drop.y - spot.y) <= 2) {
          ctx.log(`the ${shortId(id)} at ${fmtPos(drop)} is behind the walls: digging out to it`);
          dug = true;
          if (opts.openFor) {
            await lower();
            await opts.openFor(drop);
          }
          got = await fetch(true, true);
        }
        if (got > 0) picked += got;
        else {
          unreachable.add(drop.uuid);
          ctx.log(`could not reach the ${shortId(id)} at ${fmtPos(drop)}`);
        }
        await rt.body.pathTo(spot, { reachRadius: 0.5, timeoutSeconds: 8 }).catch(() => undefined);
        await waitNavigation(rt, ctx, 12_000);
        if (dug && opts.onBack) {
          await lower();
          await opts.onBack();
          ({ weapon, cooldown } = await equipWeapon(rt));
        }
        continue;
      }
      // Something shooting from out of reach: hold the shield up toward it (the sword has no use, so the off hand
      // shield rises); it comes down to hit, eat, step back into the spot or fetch a drop.
      const shooter = shield ? mobs.find((m) => SHOOTER.test(m.type)) : undefined;
      if (shooter) {
        await rt.body.lookAt({ x: shooter.x, y: shooter.y + holdAim(shooter.type), z: shooter.z }).catch(() => undefined);
        if (!blocking) {
          await rt.body.startUsing().catch(() => undefined);
          blocking = true;
          raised++;
        }
        await ctx.sleep(150);
        continue;
      }
      await lower();
      // Endermen only come when looked in the eyes, and then only once no longer looked at (1.21.6,
      // EnderMan$EndermanFreezeWhenLookedAt and $EndermanLookForPlayerGoal): within 16 blocks one that is stared at
      // stands still, within 4 it teleports away, and from further than 16 it teleports toward the player only while
      // not stared at. The hold looked on into the eyes after catching them: B2 (12-29 02:13) held a shelter in the
      // warped forest for 600 s and struck nothing, B2-r5 (10:41) had them stand 17-21 blocks off for four minutes.
      // Catch one's gaze for a moment, then look down at the floor toward it and wait for it to come (this runs only
      // with nothing in reach, so never into the eyes of one within 4 blocks). The client's gaze reflex tilts the view
      // under the eyes of every calm enderman each tick, except while an item is in use: without the shield raised the
      // glance never reached the eyes (PL2 12-29 14:05: 4 minutes of glances at one 13 blocks off, and it never came).
      // With no shield a drawn bow does the same; switching back to the sword lets it go without a shot.
      const glanceBy = shield ? "the raised shield" : (await canDrawBow(rt)) ? "a drawn bow" : undefined;
      let calm: NearbyEntity | undefined;
      for (const m of glanceBy ? mobs : []) {
        if (!/enderman$/.test(m.type) || struck.has(m.uuid) || Date.now() - (provoked.get(m.uuid) ?? 0) <= ENDER_REGLANCE_MS) continue;
        if (await eyesInSight(rt, self, m)) {
          calm = m;
          break;
        }
        hidden.set(m.uuid, (hidden.get(m.uuid) ?? 0) + 1);
        provoked.set(m.uuid, Date.now() - ENDER_REGLANCE_MS + ENDER_HIDDEN_RECHECK_MS); // looked for again soon
      }
      if (calm) {
        provoked.set(calm.uuid, Date.now());
        glances++;
        if (!shield) await holdItem(rt, BOW).catch(() => undefined);
        await rt.body.startUsing().catch(() => undefined);
        blocking = true;
        await rt.body.lookAt({ x: calm.x, y: calm.y + ENDER_EYE, z: calm.z }).catch(() => undefined);
        ctx.log(`looked an enderman in the eyes at ${fmtPos(calm)} over ${glanceBy}, then down`);
        await ctx.sleep(ENDER_GLANCE_MS);
        await rt.body.lookAt(floorToward(await rt.body.self(), calm)).catch(() => undefined);
        if (!shield) ({ weapon, cooldown } = await equipWeapon(rt));
        await lower();
        continue;
      }
    }
    await ctx.sleep(150);
  }
  } finally {
    await lower();
  }
}

export async function fight(rt: AgentRuntime, ctx: JobContext, opts: FightOptions = {}): Promise<string> {
  const radius = opts.radius ?? 12;
  const minHealth = opts.minHealth ?? 6;
  const deadline = Date.now() + (opts.maxSeconds ?? 60) * 1000;
  let types = opts.types?.map(fullId);
  // Blazes fly and shoot from out of reach: chasing them in the open is how the player loses (12-13: a fight for
  // hostiles in a fortress went from 14.5 to 9 health in 24 s in iron armor, with a shield never raised). Asked
  // for blazes, or for any hostile with a blaze about, hold the spot instead (the shield goes up toward them).
  const blazeAbout = async () =>
    (await rt.body.entities(radius, ["hostile"]).catch(() => [] as NearbyEntity[])).some((m) => m.type === "minecraft:blaze");
  if (!opts.hold && (!types || types.includes("minecraft:blaze")) && (types?.includes("minecraft:blaze") || (await blazeAbout()))) {
    // In the Nether, wall in first (blaze_stand): the models kept calling fight for blazes in the open instead,
    // and D1 burned to death holding a bare spot on 12-13 (16:46) with blaze_stand in its instructions.
    const here = await rt.body.self();
    if (/the_nether$/.test(here.dimension)) {
      const { blazeStand } = await import("./blaze.js");
      try {
        ctx.log("blazes in the Nether: walling in a stand first (blaze_stand)");
        return await blazeStand(rt, ctx, { maxSeconds: opts.maxSeconds ?? 60, minHealth: Math.max(minHealth, 8) });
      } catch (err) {
        if (!(err instanceof JobFailure)) throw err;
        ctx.log(`no stand: ${err.message.split(":")[0]}`);
      }
    }
    ctx.log("a blaze about: holding this spot instead of chasing (it shoots from out of reach)");
    opts = { ...opts, hold: true };
  }
  if (opts.hold) {
    try {
      return await holdGround(rt, ctx, opts, types);
    } finally {
      await rt.body.navStop().catch(() => undefined);
    }
  }

  const { weapon, cooldown } = await equipWeapon(rt);
  ctx.log(`weapon: ${weapon}`);
  // A hunt picks up what the animals leave: room first. A full inventory picks up mutton into its stack and no wool
  // (B1 12-28 14:34: 74 hits, 10 sheep killed or gone, 0 wool; pick_up_items standing on the wool got none).
  if (types && types.length > 0 && types.every((t) => ANIMAL.test(t))) await makeRoom(rt, ctx, 2).catch(() => undefined);
  // Between swings the shield goes up toward a mob that strikes at arm's length: in the fortress wither skeletons
  // took the player from 20 to 8 health in ten seconds on the way to the spawner, and two of them killed it at 7
  // (drills D1 and D4, 12-16), a stone sword needing four hits each.
  const melee = !types || types.some((t) => MELEE.test(t));
  const shield = melee ? await shieldToOffhand(rt, ctx).catch(() => false) : false;
  let blocking = false;
  let raised = 0;
  const lower = async () => {
    if (!blocking) return;
    blocking = false;
    await rt.body.stopUsing().catch(() => undefined);
  };

  let hits = 0;
  let gone = 0;
  let legs = 0;
  let fishOnly = !!types && types.length > 0 && types.every((t) => FISH.test(t));
  let toFish = false;
  /** A hunt for meat that finds none goes on after the fish seen on the way (not one for wool alone). */
  const goFishing = (enough: number): boolean => {
    if (toFish || fishSeen.size < enough || !types || !types.every((t) => ANIMAL.test(t)) || !types.some((t) => !/sheep/.test(t))) return false;
    toFish = true;
    fishOnly = true;
    ctx.log(`no ${types.map(shortId).join("/")} found: going after the ${fishSeen.size} salmon/cod seen on the way instead`);
    types = ["minecraft:salmon", "minecraft:cod"];
    legs = 0;
    quietSince = 0;
    return true;
  };
  /** Fish seen on the way while hunting land animals (the legs turn away from water, so look at every stop). */
  const fishSeen = new Map<string, { type: string; at: Pos }>();
  const lookForFish = async () => {
    for (const e of await rt.body.entities(32, ["passive"]).catch(() => [] as NearbyEntity[])) {
      if (FISH.test(e.type) && e.y >= SHALLOW_Y) fishSeen.set(e.uuid, { type: e.type, at: { x: Math.round(e.x), y: Math.round(e.y), z: Math.round(e.z) } });
    }
  };
  // One heading kept across calls (per world): legs a different way each time circled around a spawn whose
  // animals were all eaten (12-11: three hunts of six legs, 0 animals). Straight on reaches new land.
  const world = opts.seek ? await rt.world() : "";
  let heading = (opts.seek ? rt.kv.get<number>(world, SEEK_KEY) : undefined) ?? Math.random() * 360;
  let target: NearbyEntity | undefined;
  let lastHit = 0;
  let lastPath = 0;
  let quietSince = 0;
  /** Walks to animals seen beyond the radius, and how often each one was walked to (one that keeps out of reach is let be). */
  let sightWalks = 0;
  const walkedTo = new Map<string, number>();
  /**
   * A target the chase gets no nearer to is let be for a while: FA1 (2027-01-01) ran three fights of two to three
   * minutes each at "enderman 40hp at 27m" (on a ledge it had no path to) until the model cancelled them.
   */
  const skip = new Map<string, number>();
  let chase: { uuid: string; best: number; since: number } | undefined;
  /** Targets a swing was held back at for a zombified piglin next to them (logged once each). */
  const sweepHeld = new Set<string>();
  /** Endermen looked in the eyes to call them over: how often and when last (twice at most each). */
  const glanced = new Map<string, { n: number; at: number }>();
  const sighted = new Set<string>();
  /** Endermen faced with the shield up at arm's length and out of reach (logged once each). */
  const guarded = new Set<string>();
  let enderWalks = 0;
  let pearlCheck = 0;
  let bedCheck = 0;
  /** Look an enderman in the eyes over the raised shield, then down toward it: it comes once no longer stared at. */
  const callOver = async (m: NearbyEntity, self: Pos, why: string): Promise<boolean> => {
    const g = glanced.get(m.uuid);
    if (!/enderman$/.test(m.type) || !shield || (g && (g.n >= 2 || Date.now() - g.at < ENDER_REGLANCE_MS))) return false;
    if (!(await eyesInSight(rt, self, m).catch(() => false))) return false;
    glanced.set(m.uuid, { n: (g?.n ?? 0) + 1, at: Date.now() });
    await rt.body.navStop().catch(() => undefined);
    await rt.body.startUsing().catch(() => undefined);
    blocking = true;
    await rt.body.lookAt({ x: m.x, y: m.y + ENDER_EYE, z: m.z }).catch(() => undefined);
    ctx.log(`the enderman at ${fmtPos({ x: Math.round(m.x), y: Math.round(m.y), z: Math.round(m.z) })} ${why}: looked it in the eyes to call it over`);
    await ctx.sleep(ENDER_GLANCE_MS);
    await rt.body.lookAt(floorToward(await rt.body.self(), m)).catch(() => undefined);
    await lower();
    return true;
  };
  let outOfReach = 0;
  const summary = (why: string) =>
    `${why}: ${hits} hit${hits === 1 ? "" : "s"} with ${weapon}, ${gone} target${gone === 1 ? "" : "s"} killed or gone${outOfReach ? `, ${outOfReach} left out of reach` : ""}${legs ? `, ${legs} leg${legs === 1 ? "" : "s"} explored to find them` : ""}${raised ? `, shield raised ${raised} time${raised === 1 ? "" : "s"}` : ""}`;
  let cornered = false;
  /** With `beds`: why the wool hunt is over, or "" while the beds and the wool carried make fewer. */
  const bedsEnough = async (): Promise<string> => {
    const b = bedsInHand(await rt.body.itemCounts().catch(() => ({}) as Record<string, number>));
    return opts.beds && b.beds + b.more >= opts.beds ? `enough for ${opts.beds} beds: ${b.beds} carried and wool for ${b.more} more (${b.wool}) — craft_item the beds now with count ${opts.beds}, the beds in all` : "";
  };
  try {
    for (;;) {
      ctx.checkpoint();
      if (Date.now() > deadline) return summary("time limit");
      if (opts.pearls && Date.now() - pearlCheck > UNTIL_EVERY_MS) {
        pearlCheck = Date.now();
        const have = (await rt.body.itemCounts().catch(() => ({}) as Record<string, number>))["minecraft:ender_pearl"] ?? 0;
        if (have >= opts.pearls) return summary(`enough: ${have} ender pearls`);
      }
      if (opts.beds && Date.now() - bedCheck > UNTIL_EVERY_MS) {
        bedCheck = Date.now();
        const enough = await bedsEnough();
        if (enough) return summary(enough);
      }
      let self: SelfState;
      try {
        self = await vitals(rt, minHealth);
      } catch (err) {
        // Low, with a monster that strikes in melee at arm's length: walking off is slower than its blows, and
        // travel_to refuses to walk past it ("fight it first"). R2 (12-14 16:52) was stopped by both at health 8
        // next to a wither skeleton and was killed nine seconds later without a swing. Fight on.
        if (!(err instanceof JobFailure)) throw err;
        const close = (await rt.body.entities(4, ["hostile"]).catch(() => [] as NearbyEntity[]))
          .filter((m) => !/creeper|blaze|ghast/.test(m.type) && !PROVOKABLE.test(m.type) && (!types || types.includes(m.type)));
        if (!close.length) {
          if (cornered) return summary(`stopped at health ${(await rt.body.self()).health.toFixed(0)} once nothing was at arm's length any more (limit ${minHealth}) — eat or heal before going on`);
          throw err;
        }
        // Fighting on holds against one; a pack wins the trade. R2 (12-15 12:28) fought on at health 9 in a tunnel
        // at y 6 and went from 20 to 0 in 14 s against zombies, where branch_mine would have walled the tunnel in.
        if (opts.fightOn === false || close.length >= 2) {
          ctx.log(`health ${(await rt.body.self()).health.toFixed(0)} with ${close.length} ${shortId(close[0]!.type)}${close.length > 1 ? "s" : ""} at arm's length: not fighting on`);
          throw err;
        }
        self = await rt.body.self();
        if (!cornered) ctx.log(`health ${self.health.toFixed(0)} with a ${shortId(close[0]!.type)} at arm's length: fighting on, walking off is slower than its blows`);
        cornered = true;
      }
      // A hunt for animals walks into raiders' range and keeps chasing cows while they shoot (R2 12-14 00:22: three
      // pillagers took a stone-armed player from 20 to 1 health inside one 25 s hunt, and it died running off).
      if (types && types.every((t) => ANIMAL.test(t) || FISH.test(t))) {
        const raiders = (await rt.body.entities(24, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => RAIDER.test(m.type));
        if (raiders.length) {
          const r = raiders[0];
          throw new JobFailure(`stopped: ${raiders.length} ${shortId(r.type)}${raiders.length > 1 ? "s" : ""} within 24 blocks (nearest at ${Math.round(r.x)} ${Math.round(r.y)} ${Math.round(r.z)}): a patrol shoots from range — go well away from them (travel_to the other way) before hunting; ${summary("so far")}`);
        }
      }
      // Named types may be animals too (sheep for wool, cows for food); without types only hostiles.
      const around = await rt.body.entities(radius, types ? ["hostile", "passive"] : ["hostile"]);
      const mobs = around
        .filter((m) => (types ? types.includes(m.type) : !PROVOKABLE.test(m.type)) && (opts.creepers || !/creeper/.test(m.type)) && !((skip.get(m.uuid) ?? 0) > Date.now()))
        .sort((a, b) => a.distance - b.distance);
      if (target && !mobs.some((m) => m.uuid === target!.uuid)) {
        gone++;
        ctx.log(`${shortId(target.type)} killed or out of range`);
        // An enderman in the Nether: where it was is a place to come back to for pearls (find_warped_forest goes there
        // first after a death). E1 12-30 17:12: killed by hand ~95 blocks north of the portal, then forgotten.
        if (/enderman$/.test(target.type)) {
          const { noteEndermen } = await import("./nether.js");
          await noteEndermen(rt, (await rt.body.self()).dimension, [target]);
        }
        // An animal's meat (or wool) falls where it died: walk over it. A fish's floats up to the surface and drifts
        // off: R2 (12-15 01:05) killed 15 salmon in one hunt and came away with one, the drops 5 blocks over the
        // spots and out of the 4-block window.
        if (types && target.kind === "passive") {
          const fish = FISH.test(target.type);
          await pickUpDrops(rt, ctx, [target], Object.values(await rt.body.itemCounts()).reduce((a, b) => a + b, 0), fish ? 3 : 2, fish ? 8 : 4).catch(() => false);
        }
        // An enderman's pearl (a blaze's rod) falls where it died: walk over it now, with room made first. E2
        // (2027-01-01) left them on the ground and picked them up by hand afterwards, into a full inventory.
        if (types && LOOT_MOB.test(target.type)) await pickUpLoot(rt, ctx, target);
        target = undefined;
        // The wool that makes the last bed: done here, not on to the next sheep first.
        if (opts.beds) {
          bedCheck = Date.now();
          const enough = await bedsEnough();
          if (enough) return summary(enough);
        }
      }
      if (mobs.length === 0) {
        quietSince ||= Date.now();
        // Fish swim off: a hunt named for them that sees none in range goes to the nearest one within 48 (12-12: four
        // hunts for salmon ended "no salmon within 16" in two seconds, with salmon seen 20 to 40 blocks away).
        if (Date.now() - quietSince > 1500 && fishOnly && legs < Math.max(opts.seek ?? 0, FISH_LEGS)) {
          legs++;
          const fish = (await rt.body.entities(48, ["passive"]).catch(() => [] as NearbyEntity[]))
            .filter((e) => types!.includes(e.type) && e.y >= SHALLOW_Y)
            .sort((a, b) => a.distance - b.distance)[0];
          if (fish) {
            // A short swim, not a travel: the fish moves on, and a travel to one 12 blocks down went on for three
            // minutes at "15m to 305 50 -139" (12-12). Look again after 20 seconds.
            const to = { x: Math.round(fish.x), y: Math.round(fish.y), z: Math.round(fish.z) };
            ctx.progress(`no ${types!.map(shortId).join("/")} within ${radius}: swimming to the ${shortId(fish.type)} at ${fmtPos(to)} (leg ${legs})`);
            try {
              await rt.body.pathTo(to, { reachRadius: 2, sprint: true, timeoutSeconds: 15, allowSwim: true, allowDig: false, allowPillar: false });
              await waitNavigation(rt, ctx, 20_000);
            } catch (err) {
              if (err instanceof JobFailure && err.message.startsWith("stopped for safety")) throw err;
              ctx.log(`leg ${legs} toward the ${shortId(fish.type)} at ${fmtPos(to)}: ${String((err as Error).message ?? err).slice(0, 120)}`);
            } finally {
              await rt.body.navStop().catch(() => undefined);
            }
            quietSince = 0;
            continue;
          }
          // None in sight now: back to where fish were seen on the way.
          const here = await rt.body.self();
          const seen = [...fishSeen.entries()].sort((a, b) => horizontalDistance(a[1].at, here) - horizontalDistance(b[1].at, here))[0];
          if (seen) {
            fishSeen.delete(seen[0]);
            ctx.progress(`no ${types!.map(shortId).join("/")} in sight: back to where a ${shortId(seen[1].type)} was seen, ${fmtPos(seen[1].at)} (leg ${legs})`);
            try {
              await travel(rt, ctx, seen[1].at, { reach: 4, ...(opts.minHealth !== undefined ? { minHealth: opts.minHealth } : {}) });
            } catch (err) {
              if (!(err instanceof JobFailure) || err.message.startsWith("stopped for safety")) throw err;
              ctx.log(`leg ${legs} toward ${fmtPos(seen[1].at)}: ${err.message.slice(0, 120)}`);
            }
            quietSince = 0;
            continue;
          }
          legs = Math.max(opts.seek ?? 0, FISH_LEGS);
        }
        // Animals in sight beyond the radius: walk to the nearest before any blind leg. A hunt looked only within its
        // radius (12) at the end of each 64-block leg and walked past herds in plain view: E1 (12-30) took 30 minutes
        // and three wide searches east, west and south for 12 wool, D1 on the same seed 6 minutes by heading north.
        if (Date.now() - quietSince > 1500 && types && !fishOnly && (opts.seek ?? 0) > 0 && sightWalks < SEEK_SIGHT_WALKS) {
          const here = await rt.body.self();
          const seen = (await rt.body.entities(SEEK_SIGHT, ["passive"]).catch(() => [] as NearbyEntity[]))
            .filter((e) => types!.includes(e.type) && ANIMAL.test(e.type) && e.distance > radius && Math.abs(e.y - here.y) <= SEEK_SIGHT_DY && (walkedTo.get(e.uuid) ?? 0) < 2)
            .sort((a, b) => a.distance - b.distance);
          const near = seen[0];
          if (near) {
            sightWalks++;
            walkedTo.set(near.uuid, (walkedTo.get(near.uuid) ?? 0) + 1);
            const to = { x: Math.round(near.x), y: Math.round(near.y), z: Math.round(near.z) };
            ctx.progress(`no ${types.map(shortId).join("/")} within ${radius}: ${seen.length} in sight, walking to the ${shortId(near.type)} at ${fmtPos(to)} (${fmtDistance(near.distance)})`);
            try {
              await travel(rt, ctx, to, { reach: Math.max(2, Math.min(6, radius - 2)), allowSwim: false, ...(opts.minHealth !== undefined ? { minHealth: opts.minHealth } : {}) });
            } catch (err) {
              if (!(err instanceof JobFailure) || err.message.startsWith("stopped for safety")) throw err;
              ctx.log(`walk to the ${shortId(near.type)} at ${fmtPos(to)}: ${err.message.slice(0, 120)}`);
            }
            quietSince = 0;
            continue;
          }
        }
        if (Date.now() - quietSince > 1500 && types && !fishOnly && legs < (opts.seek ?? 0)) {
          legs++;
          if (types.every((t) => ANIMAL.test(t))) await lookForFish();
          // Three empty legs and a shoal seen: do not walk the rest first (12-12: an 8-leg hunt was cut off by the
          // night after four minutes, before it ever turned to the fish, night after night).
          if (legs > FISH_AFTER_LEGS && goFishing(3)) continue;
          // Animals live on the surface: climb out first. On 12-11 a hunt started at y 26 walked its legs through
          // caves at y 16 to 21, fought skeletons and zombies there and the player died.
          let here = await rt.body.self();
          const surfaceAt = (p: Pos) => {
            const { cx, cz } = chunkOf(p);
            return rt.map.get(world, here.dimension, cx, cz)?.y ?? undefined;
          };
          const top = surfaceAt(here);
          if (types.every((t) => ANIMAL.test(t)) && top != null && here.y < top - 6 && !(await openToSky(rt, here, top))) {
            ctx.log(`underground (y ${Math.floor(here.y)}, surface about y ${top}): climbing out before searching`);
            try {
              ctx.log(await digUp(rt, ctx, { minHealth }));
            } catch (err) {
              if (!(err instanceof JobFailure)) throw err;
              throw new JobFailure(summary(`underground at y ${Math.floor(here.y)} and could not climb out (${err.message.slice(0, 100)}): animals are on the surface, dig_up first`));
            }
            here = await rt.body.self();
          }
          // Walk SEEK_LEG blocks out (explore's frontier was used up around a spawn already mapped: six legs
          // ended in 15 s without moving), zigzagging a little about the heading; a blocked way turns it.
          // Not out to sea: turn from a heading whose leg the map shows over ocean or river (12-12: by the coast
          // half the legs of every hunt ended in water, and seven hunts in six hours found nothing).
          const legEnd = (deg: number, f: number) => ({ x: here.x + Math.cos(deg * (Math.PI / 180)) * SEEK_LEG * f, y: 0, z: here.z + Math.sin(deg * (Math.PI / 180)) * SEEK_LEG * f });
          const wet = (p: Pos) => {
            const { cx, cz } = chunkOf(p);
            return isWaterBiome(rt.map.get(world, here.dimension, cx, cz)?.biome);
          };
          // Nor back over ground already searched: by 12-12 the plains about the village had been hunted bare, and
          // eleven hunts in a row walked their legs there and found nothing. Spots a search found empty are kept
          // for two hours (animals come back slowly).
          const now = Date.now();
          const empty = (rt.kv.get<{ x: number; z: number; t: number }[]>(world, EMPTY_KEY) ?? []).filter((e) => now - e.t < EMPTY_TTL);
          empty.push({ x: Math.round(here.x), z: Math.round(here.z), t: now });
          rt.kv.set(world, EMPTY_KEY, empty.slice(-80));
          const searched = (p: Pos) => empty.filter((e) => Math.hypot(e.x - p.x, e.z - p.z) < 48).length;
          // And toward land that goes on: by the coast the next leg's end was dry, the one after it out at sea (12-12:
          // legs went on "ending in water", and two hunts in a row found nothing). Sea on the map 96 to 320 blocks out
          // that way weighs against it.
          const nearWet = (deg: number) => wet(legEnd(deg, 1)) || wet(legEnd(deg, 0.5));
          const seaAhead = (deg: number) => [1.5, 2, 3, 4, 5].filter((f) => wet(legEnd(deg, f))).length;
          const score = (deg: number) => (nearWet(deg) ? 100 : 0) + 10 * searched(legEnd(deg, 1)) + 6 * seaAhead(deg);
          const turns = [0, 45, -45, 90, -90, 135, -135, 180];
          const best = turns.map((t, i) => ({ deg: (heading + t + 360) % 360, s: score((heading + t + 360) % 360) + i })).sort((a, b) => a.s - b.s)[0]!;
          if (best.deg !== heading) {
            const why = nearWet(heading) ? "the map shows water that way" : searched(legEnd(heading, 1)) > 0 ? "searched ground that way" : "the sea further on that way";
            ctx.log(`leg ${legs}: ${why}, turning`);
            heading = best.deg;
          }
          const angle = (heading + (legs % 2 ? 25 : -25)) * (Math.PI / 180);
          const flat = { x: Math.round(here.x + Math.cos(angle) * SEEK_LEG), z: Math.round(here.z + Math.sin(angle) * SEEK_LEG) };
          const to = { ...flat, y: Math.max(Math.round(here.y), surfaceAt({ ...flat, y: 0 }) ?? -999) };
          ctx.progress(`no ${types.map(shortId).join("/")} within ${radius}: searching toward ${fmtPos(to)} (leg ${legs}/${opts.seek})`);
          try {
            // On land only: R2 (12-18 08:13 and 09:23) swam on such legs by the coast, bare-handed, and drowned
            // killed it from full health; a leg that needs a swim ends there and the next turns.
            await travel(rt, ctx, to, { reach: 12, allowSwim: false, stallSeconds: SEEK_STALL_S, ...(opts.minHealth !== undefined ? { minHealth: opts.minHealth } : {}) });
          } catch (err) {
            if (!(err instanceof JobFailure) || err.message.startsWith("stopped for safety")) throw err;
            ctx.log(`leg ${legs} toward ${fmtPos(to)}: ${err.message.slice(0, 120)}`);
            heading = (heading + 90) % 360;
          }
          // Out on open water: no animals that way (12-11: two hunts swam 300 blocks out to sea at y 61).
          if ((await rt.body.self()).inWater) {
            ctx.log(`leg ${legs} ended in water: turning`);
            heading = (heading + 90) % 360;
          }
          rt.kv.set(world, SEEK_KEY, heading);
          quietSince = 0;
          continue;
        }
        // Hunting pearls: endermen seen further off (up to ENDER_SIGHT, about level): walk there and go on.
        if (Date.now() - quietSince > 1500 && opts.pearls && types?.some((t) => /enderman$/.test(t)) && enderWalks < ENDER_WALKS) {
          let here = await rt.body.self();
          // Fed and healed before walking on (the walk does not fight what follows it).
          if (here.health < ENDER_HUNT_HEALTH || here.food <= 14) {
            await lower();
            const food = here.food < 20 ? await eatBest(rt, ctx).catch(() => undefined) : undefined;
            await equipWeapon(rt).catch(() => undefined);
            if (food) {
              ctx.log(`ate ${food} before walking on (health ${here.health.toFixed(0)}, food ${here.food})`);
              continue;
            }
            // Full: health comes back by itself in a few seconds.
            if (here.food >= 18 && here.health < ENDER_HUNT_HEALTH) {
              await ctx.sleep(1000);
              continue;
            }
            here = await rt.body.self();
          }
          const far = (await rt.body.entities(ENDER_SIGHT, ["hostile"]).catch(() => [] as NearbyEntity[]))
            .filter((e) => /enderman$/.test(e.type) && e.distance > radius && Math.abs(e.y - here.y) <= ENDER_SIGHT_DY && (walkedTo.get(e.uuid) ?? 0) < 2 && !((skip.get(e.uuid) ?? 0) > Date.now()))
            .sort((a, b) => a.distance - b.distance)[0];
          if (far && here.health >= ENDER_HUNT_HEALTH) {
            enderWalks++;
            walkedTo.set(far.uuid, (walkedTo.get(far.uuid) ?? 0) + 1);
            const to = { x: Math.round(far.x), y: Math.round(far.y), z: Math.round(far.z) };
            ctx.log(`no enderman within ${radius}: walking to one seen at ${fmtPos(to)} (${fmtDistance(far.distance)})`);
            try {
              await travel(rt, ctx, to, { reach: 8, allowSwim: false, minHealth });
            } catch (err) {
              if (!(err instanceof JobFailure) || err.message.startsWith("stopped for safety")) throw err;
              ctx.log(`walk to the enderman at ${fmtPos(to)}: ${err.message.slice(0, 120)}`);
            }
            quietSince = 0;
            continue;
          }
        }
        if (Date.now() - quietSince > 1500) {
          // A whole search that way found nothing: the next one tries another way.
          if (legs > 0 && gone === 0) rt.kv.set(world, SEEK_KEY, (heading + 137.5) % 360);
          // On a coast fish are often all there is (12-12: five hunts for land animals came back empty with salmon
          // in the water beside the village): say so, so the next hunt can name them.
          let fishNote = "";
          if (types && types.every((t) => ANIMAL.test(t))) {
            await lookForFish();
            // A hunt for meat that found none goes on after the fish instead (12-12: an hour on the food stage, the
            // model told of salmon after every hunt but only twice went after them).
            if (goFishing(1)) continue;
            const fish = [...fishSeen.values()];
            if (fish.length > 0) {
              const kinds = [...new Set(fish.map((e) => shortId(e.type)))];
              const here = await rt.body.self();
              const near = fish.sort((a, b) => horizontalDistance(a.at, here) - horizontalDistance(b.at, here))[0]!;
              fishNote = `; saw ${fish.length} ${kinds.join("/")} in the water on the way, nearest at ${fmtPos(near.at)} (a sword kills them: fight types ${JSON.stringify(kinds)} there, then cook the raw fish)`;
            }
          }
          return summary(`no ${types ? types.map(shortId).join("/") : "hostile mobs"} within ${radius}${fishNote}`);
        }
        await ctx.sleep(250);
        continue;
      }
      // Hunting pearls: eat between endermen, with none at arm's length (the hunt is one long job, not one per fight).
      if (opts.pearls && around.every((x) => !types?.includes(x.type) || x.distance > ENDER_GUARD_R) && (self.food <= 14 || (self.health < ENDER_HUNT_HEALTH && self.food < 20))) {
        await lower();
        const food = await eatBest(rt, ctx).catch(() => undefined);
        await equipWeapon(rt).catch(() => undefined);
        if (food) {
          ctx.log(`ate ${food} between endermen (health ${self.health.toFixed(0)}, food ${self.food})`);
          continue;
        }
      }
      quietSince = 0;
      const m = target ? (mobs.find((x) => x.uuid === target!.uuid) ?? mobs[0]) : mobs[0];
      target = m;
      ctx.progress(`${shortId(m.type)}${m.health !== undefined ? ` ${m.health.toFixed(0)}hp` : ""} at ${fmtDistance(m.distance)} · health ${self.health.toFixed(0)}`);
      if (m.distance > 2.9) {
        const now = Date.now();
        if (chase?.uuid !== m.uuid) {
          chase = { uuid: m.uuid, best: m.distance, since: now };
          // Called over first, not walked up to: it teleports near the player (team-lead 01-01: make the call the rule).
          const crowd = mobs.some((x) => x.uuid !== m.uuid && /enderman$/.test(x.type) && x.distance < ENDER_CROWD);
          if (m.distance >= ENDER_CALL_FROM && self.health >= ENDER_HUNT_HEALTH && !crowd && (await callOver(m, self, `${fmtDistance(m.distance)} off`))) continue;
        }
        else if (m.distance < chase.best - 1.5) chase = { uuid: m.uuid, best: m.distance, since: now };
        else if (now - chase.since > ENDER_GUARD_MS && /enderman$/.test(m.type) && m.distance <= ENDER_GUARD_R) {
          // Close and out of reach: it strikes from there. Face it with the shield up and swing when it comes within
          // reach; looked at again in a few seconds, never let be (see ENDER_GUARD_R).
          if (!guarded.has(m.uuid)) {
            guarded.add(m.uuid);
            ctx.log(`the enderman at ${fmtPos({ x: Math.round(m.x), y: Math.round(m.y), z: Math.round(m.z) })} is ${fmtDistance(m.distance)} off and out of reach: shield up toward it, not let be`);
          }
          await rt.body.navStop().catch(() => undefined);
          await rt.body.lookAt({ x: m.x, y: m.y + 1.2, z: m.z }).catch(() => undefined);
          if (m.distance <= 3.6 && Date.now() - lastHit >= cooldown) {
            await lower();
            const r = await rt.body.attack(m.uuid).catch(() => ({ ok: false }));
            if (r.ok !== false) {
              hits++;
              lastHit = Date.now();
            }
          }
          if (shield && !blocking) {
            await rt.body.startUsing().catch(() => undefined);
            blocking = true;
            raised++;
          }
          await ctx.sleep(400);
          chase = { uuid: m.uuid, best: m.distance, since: Date.now() };
          continue;
        }
        else if (now - chase.since > CHASE_STALL_MS) {
          // An enderman on a ledge comes itself when looked in the eyes (over the raised shield, see the hold), then
          // not stared at: call it over once before letting it be. FA3 (2027-01-01): with them let be, the model
          // turned to fight hold and stood 10 minutes for 2 kills.
          if (await callOver(m, self, `stayed ${fmtDistance(m.distance)} off`)) {
            chase = { uuid: m.uuid, best: m.distance, since: Date.now() };
            continue;
          }
          // Out of sight too (up on a ledge): a few steps to open ground its eyes are in sight from, then the call.
          if (/enderman$/.test(m.type) && shield && !sighted.has(m.uuid) && !glanced.has(m.uuid)) {
            sighted.add(m.uuid);
            const spot = await sightSpot(rt, self, m).catch(() => undefined);
            if (spot) {
              ctx.log(`the enderman at ${fmtPos({ x: Math.round(m.x), y: Math.round(m.y), z: Math.round(m.z) })} is out of reach and out of sight: stepping to ${fmtPos(spot)}, where its eyes are in sight`);
              try {
                await travel(rt, ctx, spot, { reach: 0.8, allowSwim: false, minHealth });
              } catch (err) {
                if (!(err instanceof JobFailure) || err.message.startsWith("stopped for safety")) throw err;
              }
              const now2 = await rt.body.self();
              const again = (await rt.body.entities(ENDER_SIGHT, ["hostile"]).catch(() => [] as NearbyEntity[])).find((x) => x.uuid === m.uuid);
              if (again && (await callOver(again, now2, `${fmtDistance(again.distance)} off, up out of reach`))) {
                chase = { uuid: m.uuid, best: again.distance, since: Date.now() };
                continue;
              }
            }
          }
          skip.set(m.uuid, now + CHASE_SKIP_MS);
          outOfReach++;
          ctx.log(`the ${shortId(m.type)} at ${fmtPos({ x: Math.round(m.x), y: Math.round(m.y), z: Math.round(m.z) })} stayed ${fmtDistance(m.distance)} off for ${CHASE_STALL_MS / 1000} s: out of reach, let be for now`);
          chase = undefined;
          target = undefined;
          await rt.body.navStop().catch(() => undefined);
          continue;
        }
        await lower();
        if (Date.now() - lastPath > 800) {
          lastPath = Date.now();
          await rt.body.pathTo(m, { reachRadius: 2, sprint: true, timeoutSeconds: 5 }).catch(() => undefined);
        }
        await ctx.sleep(150);
        continue;
      }
      // Fish are a quarter of a block tall: aimed at chest height the swing goes over them (12-12: salmon all along the
      // coast while every hunt for land animals came back empty).
      await rt.body.lookAt({ x: m.x, y: m.y + (SMALL_MOB.test(m.type) ? 0.2 : 1.2), z: m.z }).catch(() => undefined);
      // A sword's sweep strikes what stands within a block of the target, and one zombified piglin struck turns its
      // whole group (as in the hold): PP1 (2027-01-01 11:37) fought endermen with zombified piglins about, was dug in
      // by them at health 10 and slain by them soon after. Hold the swing (shield up) until the target stands clear.
      const bystander = around.find((c) => PIGLINS.test(c.type) && !types?.includes(c.type) && Math.hypot(c.x - m.x, c.z - m.z) <= 2.2 && Math.abs(c.y - m.y) <= 1.5);
      if (bystander) {
        if (!sweepHeld.has(m.uuid)) {
          sweepHeld.add(m.uuid);
          ctx.log(`held the swing at the ${shortId(m.type)}: a ${shortId(bystander.type)} stands next to it (the sweep would turn its group)`);
        }
        if (shield && !blocking) {
          await rt.body.startUsing().catch(() => undefined);
          blocking = true;
        }
        await ctx.sleep(150);
        continue;
      }
      if (Date.now() - lastHit >= cooldown) {
        await lower(); // a raised shield holds the swing back
        const r = await rt.body.attack(m.uuid).catch(() => ({ ok: false }));
        if (r.ok !== false) {
          hits++;
          lastHit = Date.now();
        }
      } else if (shield && !blocking && MELEE.test(m.type)) {
        await rt.body.startUsing().catch(() => undefined);
        blocking = true;
        raised++;
      }
      await ctx.sleep(100);
    }
  } finally {
    await lower();
    await rt.body.navStop().catch(() => undefined);
  }
}

/** Fish that drop food. */
const FISH = /^minecraft:(salmon|cod)$/;
/** A chase that gets no nearer for this long gives the target up (it stands where no path leads). */
const CHASE_STALL_MS = 15_000;
/** And leaves it alone this long. */
const CHASE_SKIP_MS = 60_000;
/** How many times a hunt for fish goes after one seen further off (or `seek`, if more). */
const FISH_LEGS = 8;
/** Fish below this are too deep to swim down to and hit (sea level is 62). */
const SHALLOW_Y = 57;
/** Empty legs of a hunt for meat after which a shoal seen on the way is worth more. */
const FISH_AFTER_LEGS = 3;
/** Mobs whose middle is well under a block up. */
const SMALL_MOB = /^minecraft:(salmon|cod|tropical_fish|pufferfish|chicken|rabbit|silverfish|endermite)$/;

// ----- sleep ------------------------------------------------------------------------------------

export interface SleepOptions {
  maxSeconds?: number;
  /**
   * Only set the respawn point: click the bed once and end as soon as the game answers, by day too (the game sets the
   * point before it checks the time or monsters). a3-dragon@E2 (12-31 04:20-04:23) spent 2.4 minutes of looks,
   * screenshots and place_block tries to put a bed down in the portal room and click it.
   */
  setSpawn?: boolean;
}

const BED = /^minecraft:[a-z_]+_bed$/;
/** A click that went through: "Success[...]" / "Consume[...]" on 1.21.2+, "SUCCESS" / "CONSUME" before. */
const CLICK_OK = /^(success|consume)/i;
/** Bed clicks without any answer from the game before the job gives up on that bed. */
const SILENT_BED_CLICKS = 4;
const DIRS: [string, number, number][] = [
  ["north", 0, -1],
  ["south", 0, 1],
  ["west", -1, 0],
  ["east", 1, 0],
];

/** Half the player's width: the hitbox reaches this far from the player's position on x and z. */
const PLAYER_HALF_WIDTH = 0.3;

/**
 * The player's hitbox reaches into this column. A bed cannot go into a cell that touches you (the game
 * answers CANNOT_PLACE): standing at z = 877.71 puts 0.01 of you into the cell to the south.
 */
export function touchesYou(cell: Pos, self: Pos): boolean {
  const e = 1e-6;
  return self.x + PLAYER_HALF_WIDTH > cell.x + e && self.x - PLAYER_HALF_WIDTH < cell.x + 1 - e &&
    self.z + PLAYER_HALF_WIDTH > cell.z + e && self.z - PLAYER_HALF_WIDTH < cell.z + 1 - e;
}

/** A block a bed may have over it: the game refuses to let you lie down ("This bed is obstructed") under a solid one. */
function freeOverBed(p: BlockProbe | undefined): boolean {
  return !!p && p.loaded !== false && (p.air === true || (p.height ?? 1) < 1);
}

/** A bed in the cell within a second (a remote server answers the click before the block arrives). */
async function bedAppears(rt: AgentRuntime, ctx: JobContext, cell: Pos): Promise<boolean> {
  return waitFor(ctx, async () => {
    const [b] = await rt.body.blocks([cell]).catch(() => [] as BlockProbe[]);
    return !!b?.id && BED.test(b.id);
  }, 1000);
}

/**
 * Plants a bare hand breaks at once. A bed cannot go into most of them, and one beside a bed takes the click meant for
 * it: B1 (12-28 11:52) clicked its bed by the spawn portal among peonies and rose bushes, and every click answered "air
 * Pass" until the model broke the flowers itself.
 */
const SOFT_PLANT = /^minecraft:(short_grass|tall_grass|fern|large_fern|dead_bush|bush|firefly_bush|short_dry_grass|tall_dry_grass|leaf_litter|wildflowers|pink_petals|dandelion|poppy|blue_orchid|allium|azure_bluet|(red|orange|white|pink)_tulip|oxeye_daisy|cornflower|lily_of_the_valley|torchflower|(open|closed)_eyeblossom|sunflower|lilac|rose_bush|peony|pitcher_plant|[a-z_]+_sapling|brown_mushroom|red_mushroom)$/;

function softPlant(p: BlockProbe | undefined): boolean {
  return !!p && p.air !== true && SOFT_PLANT.test(p.id ?? "");
}

/** Break the soft plants in these cells (nearest first, within reach); how many went. */
async function clearPlants(rt: AgentRuntime, ctx: JobContext, cells: Pos[]): Promise<number> {
  const probes = await rt.body.blocks(cells).catch(() => [] as BlockProbe[]);
  const self = await rt.body.self();
  const eye = eyeOf(self);
  const plants = probes.filter((p) => softPlant(p) && distance(centerOf(p), eye) <= REACH)
    .sort((a, b) => distance(centerOf(a), eye) - distance(centerOf(b), eye));
  let n = 0;
  for (const cell of plants) {
    ctx.checkpoint();
    const [now] = await rt.body.blocks([cell]);
    if (!softPlant(now)) continue; // the other half of a tall plant went with the first
    await rt.body.lookAt(centerOf(cell)).catch(() => undefined);
    await rt.body.breakBlock(cell);
    const gone = await waitFor(ctx, async () => !softPlant((await rt.body.blocks([cell]))[0]), 1500, 100);
    if (gone) n++;
    else await rt.body.stopBreaking().catch(() => undefined);
  }
  if (n > 0) ctx.log(`broke ${n} plant${n === 1 ? "" : "s"} where the bed goes`);
  return n;
}

/** The cells a bed next to you may take (and the ones over them), for {@link clearPlants}. */
function bedCellsAround(self: Pos): Pos[] {
  const [fx, fy, fz] = [Math.floor(self.x), Math.floor(self.y), Math.floor(self.z)];
  const out: Pos[] = [];
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
    if (Math.abs(dx) + Math.abs(dz) > 2 || (dx === 0 && dz === 0)) continue;
    out.push({ x: fx + dx, y: fy, z: fz + dz }, { x: fx + dx, y: fy + 1, z: fz + dz });
  }
  return out;
}

/** Blocks around for a spot to place a bed in, when there is none next to you. */
const BED_SPOT_RADIUS = 8;

/**
 * A spot within {@link BED_SPOT_RADIUS} to place a bed: a cell to stand in and the two cells in a row in front of it,
 * all three on solid ground, free (or holding plants to break) at feet and head height, away from water and lava. The
 * nearest wins, plants and height changes counting against it. B1 (12-28 12:05) stood by water, every direction
 * failed "water or lava", and the night went to a model episode that placed the bed and never took it back.
 */
async function findBedSpot(rt: AgentRuntime, self: Pos, avoid?: Pos): Promise<Pos | undefined> {
  const [fx, fy, fz] = [Math.floor(self.x), Math.floor(self.y), Math.floor(self.z)];
  const r = BED_SPOT_RADIUS;
  const m = await probeAll(rt, box({ x: fx - r - 1, y: fy - 3, z: fz - r - 1 }, { x: fx + r + 1, y: fy + 3, z: fz + r + 1 }));
  const at = (x: number, y: number, z: number) => m.get(`${x},${y},${z}`);
  const wet = (p: BlockProbe | undefined) => !!p?.id && /water|lava/.test(p.id);
  const free = (p: BlockProbe | undefined) => !!p && p.loaded !== false && (p.air === true || softPlant(p));
  const ground = (p: BlockProbe | undefined) =>
    !!p && p.loaded !== false && p.air !== true && (p.height ?? 1) >= 0.5 && !wet(p) && !softPlant(p) && !BED.test(p.id ?? "") && !/magma|campfire|cactus|powder_snow/.test(p.id ?? "");
  let best: { stand: Pos; score: number } | undefined;
  for (let y = fy - 2; y <= fy + 2; y++) for (let x = fx - r; x <= fx + r; x++) for (let z = fz - r; z <= fz + r; z++) {
    for (const [, dx, dz] of DIRS) {
      const row = [{ x: x - dx, y, z: z - dz }, { x, y, z }, { x: x + dx, y, z: z + dz }]; // stand, foot, head
      if (!row.every((c) => ground(at(c.x, y - 1, c.z)) && free(at(c.x, y, c.z)) && free(at(c.x, y + 1, c.z)))) continue;
      if (row.some((c) => [[0, 0], ...DIRS.map(([, sx, sz]) => [sx, sz])].some(([sx, sz]) => wet(at(c.x + sx!, y, c.z + sz!)) || wet(at(c.x + sx!, y + 1, c.z + sz!))))) continue;
      const stand = row[0]!;
      if (avoid && Math.hypot(x - avoid.x, z - avoid.z) < 3) continue;
      const plants = row.slice(1).filter((c) => softPlant(at(c.x, y, c.z)) || softPlant(at(c.x, y + 1, c.z))).length;
      const score = Math.hypot(stand.x + 0.5 - self.x, stand.z + 0.5 - self.z) + 2 * Math.abs(y - fy) + plants;
      if (!best || score < best.score) best = { stand, score };
    }
  }
  return best?.stand;
}

/** Place the selected bed with its foot on a cell next to you and its head one further; the game's reason when it fails. */
async function placeBedNextTo(rt: AgentRuntime, ctx: JobContext, id: string, self: Pos): Promise<{ bed?: Pos & { id: string }; why: string }> {
  const [fx, fy, fz] = [Math.floor(self.x), Math.floor(self.y), Math.floor(self.z)];
  let why = "";
  // The cells over every candidate foot and head, read once: a bed under a low ceiling is placed fine and then
  // refused at night (R2 12-15 23:20: placed in a 1-high cave nook, "obstructed", the respawn fell back to spawn).
  const over = new Map<string, boolean>();
  const tops: Pos[] = [];
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
    if (Math.abs(dx) + Math.abs(dz) <= 2 && (dx !== 0 || dz !== 0)) tops.push({ x: fx + dx, y: fy + 1, z: fz + dz });
  }
  const probes = await rt.body.blocks(tops).catch(() => [] as BlockProbe[]);
  probes.forEach((p, i) => over.set(`${tops[i]!.x},${tops[i]!.z}`, freeOverBed(p)));
  const roomy = (x: number, z: number) => over.get(`${x},${z}`) !== false;
  for (const [, dx, dz] of DIRS) {
    for (const [facing, hx, hz] of DIRS) {
      const foot = { x: fx + dx, y: fy, z: fz + dz };
      if (foot.x + hx === fx && foot.z + hz === fz) continue; // the head would be where you stand
      if (touchesYou(foot, self) || touchesYou({ x: foot.x + hx, y: fy, z: foot.z + hz }, self)) continue;
      if (!roomy(foot.x, foot.z) || !roomy(foot.x + hx, foot.z + hz)) {
        if (!why) why = "no free block over the bed";
        continue;
      }
      const r: PlaceAtResult = await rt.body
        .placeAt(foot, `${id}[part=foot,facing=${facing}]`)
        .catch((e: unknown) => ({ result: e instanceof Error ? e.message : String(e), placed: false }));
      // On a remote server `placed` is null and only the click result is known: read the cell back, since a click
      // the client predicted can still be refused by the server.
      if (r.placed === true || (r.placed !== false && CLICK_OK.test(r.result) && (await bedAppears(rt, ctx, foot)))) {
        ctx.log(`placed ${shortId(id)} at ${fmtPos(foot)} facing ${facing}`);
        return { bed: { id, ...foot }, why: "" };
      }
      if (r.placed !== false && CLICK_OK.test(r.result)) {
        why = "the server did not keep the bed";
        continue;
      }
      // A wall answers OCCUPIED; the answer for a free cell says more about why the bed did not go in.
      if (!why || /^OCCUPIED/.test(why) || why === "no free block over the bed") why = r.result;
    }
  }
  return { why: why || "every free cell next to you touches you" };
}

/** Hardest block {@link makeRoomForBed} digs (stone and deepslate are 1.5-3; obsidian 50, bedrock -1). */
const BED_ROOM_MAX_HARDNESS = 3;

/**
 * Dig a bed-sized space beside you: the two cells in a row at your feet level in one direction and
 * the two above them (the game wants air over a bed), with a floor under both. The direction with
 * the fewest blocks to dig wins; directions touching water or lava, or with nothing to stand the bed
 * on, or that your hitbox reaches into, are skipped. Your own column and the cells above your head are
 * left alone, so a sealed shelter stays sealed. False when no direction will do or a block would not break.
 */
async function makeRoomForBed(rt: AgentRuntime, ctx: JobContext, self: Pos): Promise<boolean> {
  const [fx, fy, fz] = [Math.floor(self.x), Math.floor(self.y), Math.floor(self.z)];
  let best: { cells: Pos[]; dig: number } | undefined;
  for (const [name, dx, dz] of DIRS) {
    const foot = { x: fx + dx, y: fy, z: fz + dz };
    const head = { x: fx + 2 * dx, y: fy, z: fz + 2 * dz };
    if (touchesYou(foot, self)) {
      ctx.log(`no bed room to the ${name}: you stand over its edge`);
      continue;
    }
    // Upper cells first: from your eyes the ray to a cell at your feet beside you passes through the cell over it,
    // so the game breaks that one instead and the lower cell never goes (all three digs in the game failed so).
    const cells = [{ ...foot, y: fy + 1 }, foot, { ...head, y: fy + 1 }, head];
    const floor = [{ ...foot, y: fy - 1 }, { ...head, y: fy - 1 }];
    const near: Pos[] = [];
    for (const c of cells) {
      for (const [, sx, sz] of DIRS) near.push({ x: c.x + sx, y: c.y, z: c.z + sz });
    }
    near.push({ ...foot, y: fy + 2 }, { ...head, y: fy + 2 });
    const probes = await rt.body.blocks([...cells, ...floor, ...near], { tool: true });
    const [inCells, under, around] = [probes.slice(0, 4), probes.slice(4, 6), probes.slice(6)];
    if (probes.some((p) => !p.loaded)) continue;
    if ([...inCells, ...under, ...around].some((p) => p.id && /water|lava/.test(p.id))) {
      ctx.log(`no bed room to the ${name}: water or lava`);
      continue;
    }
    if (under.some((p) => p.air || (p.height ?? 1) < 0.5)) continue;
    if (inCells.some((p) => !p.air && (p.hardness === undefined || p.hardness < 0 || p.hardness > BED_ROOM_MAX_HARDNESS))) continue;
    const dig = inCells.filter((p) => !p.air).length;
    if (!best || dig < best.dig) best = { cells, dig };
  }
  if (!best) {
    ctx.log("no direction to dig a bed-sized space");
    return false;
  }
  ctx.log(`digging a bed-sized space (${best.dig} block${best.dig === 1 ? "" : "s"})`);
  for (const cell of best.cells) {
    ctx.checkpoint();
    const [probe] = await rt.body.blocks([cell], { tool: true });
    if (!probe || probe.air) continue;
    const self = await rt.body.self();
    if (probe.bestSlot !== undefined && probe.bestSlot !== self.selectedSlot) await rt.body.selectHotbar(probe.bestSlot);
    await rt.body.lookAt(centerOf(cell));
    await rt.body.breakBlock(cell);
    const limitMs = Math.min(30_000, 3000 + (probe.hardness ?? 1) * 6000);
    const gone = await waitFor(ctx, async () => {
      const [b] = await rt.body.blocks([cell]);
      return !!b && (b.air === true || b.id !== probe.id);
    }, limitMs);
    if (!gone) {
      await rt.body.stopBreaking().catch(() => undefined);
      ctx.log(`${shortId(probe.id ?? "block")} @ ${fmtPos(cell)} did not break`);
      return false;
    }
  }
  return true;
}

/**
 * Sleep through the night: use a bed within 24 blocks, or place one from the inventory next to
 * you (digging a bed-sized space beside you when there is no room), then right-click it until the
 * game lets you lie down. "Only at night" is waited out (dusk);
 * "monsters nearby", "obstructed" and "too far" end the job with the game's message. Sleeping also
 * sets the respawn point to the bed.
 */
/**
 * A bed within 24 blocks while none is in the inventory: the one slept in last night, left standing.
 * New sessions start from agent_brief, so the brief says to take it along (x2-night-rx5-2h@v3 slept,
 * then walked off in the morning without it and had no bed the next night).
 */
export async function bedLeftBehind(rt: AgentRuntime, self: Pos, counts: Record<string, number>): Promise<string | undefined> {
  if (Object.keys(counts).some((id) => BED.test(id) && (counts[id] ?? 0) > 0)) return undefined;
  const scan = await rt.body.scan({ radius: 1 });
  const bed = scan.pois
    .filter((p) => BED.test(p.id) && distance(p, self) <= 24)
    .sort((a, b) => distance(a, self) - distance(b, self))[0];
  if (!bed) return undefined;
  // A placed bed is also the respawn point the player keeps its home by (the supervisor's bed_anchor plans): the
  // old advice, "take it before you move on", had agents break their own home bed (2026-12-04 analysis).
  return `bed: ${shortId(bed.id)} at ${fmtPos(bed)} (${Math.round(distance(bed, self))} m) is not in your inventory. ` +
    `If it is your respawn bed (your home), leave it placed and sleep in it at night; take it with ` +
    `collect_blocks {"blocks": ["${shortId(bed.id)}"], "count": 1} only when you move your home far away`;
}

/**
 * Basic tools missing from the inventory, for agent_brief. A death drops everything, and in the
 * 24-hour runs agents then went on toward iron for hours without a pickaxe, and slept no more without
 * a bed: nothing asked for them again once those steps were behind. The bed line waits for a pickaxe
 * (a fresh start gathers wood and stone first) and for the Overworld (beds explode elsewhere).
 */
/** Uses left on the best pickaxe below which agent_brief asks for a spare. */
export const PICKAXE_WORN = 25;

export function missingBasics(counts: Record<string, number>, dimension: string | undefined, bedNearby: boolean, pickaxeUses?: number): string | undefined {
  const has = (re: RegExp) => Object.keys(counts).some((id) => re.test(id) && (counts[id] ?? 0) > 0);
  const out: string[] = [];
  const pickaxe = has(/_pickaxe$/);
  if (!pickaxe) {
    out.push("no pickaxe (stone, coal and iron need one): craft it first — wooden_pickaxe from 3 planks and 2 sticks, stone_pickaxe from 3 cobblestone and 2 sticks");
  } else if (pickaxeUses !== undefined && pickaxeUses < PICKAXE_WORN) {
    // Staircases and tunnels wear a stone pickaxe out within a day or two; one agent kept finding itself
    // without any, far from wood, after each one broke.
    out.push(`pickaxe nearly worn out (${pickaxeUses} uses left): craft a spare now while you have the materials — stone_pickaxe from 3 cobblestone and 2 sticks`);
  }
  if (pickaxe && !has(BED) && !bedNearby && !/:(the_nether|the_end)$/.test(dimension ?? "")) {
    out.push("no bed (lost when you died?): make one by day to sleep through the nights — 3 wool of one color (fight types [\"sheep\"]) and 3 planks");
  }
  return out.length > 0 ? `missing: ${out.join(" · ")}` : undefined;
}

/**
 * "This bed is obstructed": the game wants no solid block over either half of the bed. Dig what is there (soft
 * blocks only, nothing with water, lava or falling blocks over it); true when both halves are free afterwards.
 */
async function clearOverBed(rt: AgentRuntime, ctx: JobContext, bed: Pos & { id: string }): Promise<boolean> {
  const around = DIRS.map(([, dx, dz]) => ({ x: bed.x + dx, y: bed.y, z: bed.z + dz }));
  const sides = await rt.body.blocks(around).catch(() => [] as BlockProbe[]);
  const other = around.find((_, i) => !!sides[i]?.id && BED.test(sides[i]!.id!));
  const halves = other ? [bed, other] : [bed];
  for (const half of halves) {
    const cell = { x: half.x, y: half.y + 1, z: half.z };
    const [p, up] = await rt.body.blocks([cell, { ...cell, y: cell.y + 1 }], { tool: true });
    if (freeOverBed(p)) continue;
    if (!p || p.hardness === undefined || p.hardness < 0 || p.hardness > BED_ROOM_MAX_HARDNESS) return false;
    if (up?.id && /water|lava|sand|gravel|concrete_powder/.test(up.id)) return false;
    ctx.log(`digging the ${shortId(p.id ?? "block")} over the bed at ${fmtPos(cell)}`);
    const self = await rt.body.self();
    if (p.bestSlot !== undefined && p.bestSlot !== self.selectedSlot) await rt.body.selectHotbar(p.bestSlot);
    await rt.body.lookAt(centerOf(cell));
    await rt.body.breakBlock(cell);
    const gone = await waitFor(ctx, async () => freeOverBed((await rt.body.blocks([cell]))[0]), Math.min(30_000, 3000 + p.hardness * 6000));
    if (!gone) {
      await rt.body.stopBreaking().catch(() => undefined);
      return false;
    }
  }
  return true;
}

/** Fights a "monsters nearby" refusal gets before the job gives up (each up to {@link BED_FIGHT_S} seconds). */
const BED_FIGHTS = 2;
const BED_FIGHT_S = 30;

export async function sleepInBed(rt: AgentRuntime, ctx: JobContext, opts: SleepOptions = {}): Promise<string> {
  // A bed this job placed goes back into the inventory when the job fails: B1 (12-28) left both of its kit beds
  // standing by 12:08 after failed tries, and slept no more until a village bed was found four hours later.
  const mine: { bed?: Pos & { id: string } } = {};
  try {
    return await sleepInBedOnce(rt, ctx, opts, mine);
  } catch (err) {
    if (mine.bed && err instanceof JobFailure) {
      const back = await takeBedBack(rt, ctx, mine.bed).catch(() => false);
      if (back) throw new JobFailure(`${err.message} (the bed is back in your inventory)`);
    }
    throw err;
  }
}

/** Break a bed this job placed and pick it up; whether the inventory has one more bed afterwards. */
async function takeBedBack(rt: AgentRuntime, ctx: JobContext, bed: Pos & { id: string }): Promise<boolean> {
  const count = async () => Object.entries(await rt.body.itemCounts()).filter(([id]) => BED.test(id)).reduce((a, [, n]) => a + n, 0);
  const before = await count();
  await collect(rt, ctx, { blocks: [bed.id], count: 1, radius: 8, dig: false, maxSeconds: 30 }).catch(() => "");
  // A bed on a ledge drops its item over the edge, beyond the few blocks collect looks in (NT2 12-29 00:43).
  if ((await count()) <= before) await pickUpDrops(rt, ctx, [bed], totalItems(await rt.body.itemCounts()), 4, 14).catch(() => false);
  const ok = (await count()) > before;
  ctx.log(ok ? `took the ${shortId(bed.id)} at ${fmtPos(bed)} back` : `could not take the ${shortId(bed.id)} at ${fmtPos(bed)} back`);
  return ok;
}

/** Put a bed from the inventory down near you: next to you, in a space dug beside you, or at a spot nearby. */
async function placeBedNear(rt: AgentRuntime, ctx: JobContext, avoid?: Pos): Promise<{ bed?: Pos & { id: string }; why: string }> {
  const select = async () => {
    const inv = await rt.body.inventory();
    const item = [...inv.hotbar, ...inv.main].find((i) => BED.test(i.id));
    if (!item) throw new JobFailure("no bed within 24 blocks and none in the inventory: craft one (3 wool of one colour + 3 planks) or wall yourself in");
    if (item.slot <= 8) await rt.body.selectHotbar(item.slot);
    else await rt.body.swapSlots(item.slot, inv.selectedSlot);
    return item.id;
  };
  let self = await rt.body.self();
  // Plants next to you: most do not let a bed in, and one beside it takes the clicks meant for the bed.
  await clearPlants(rt, ctx, bedCellsAround(self));
  let id = await select();
  let placed = avoid ? { why: "" } as { bed?: Pos & { id: string }; why: string } : await placeBedNextTo(rt, ctx, id, self);
  // In a dug shelter or a tunnel there is no room: dig a bed-sized space beside you and try again,
  // with the bed back in hand (digging selects the best tool).
  if (!placed.bed && !avoid && (await makeRoomForBed(rt, ctx, self))) {
    id = await select();
    placed = await placeBedNextTo(rt, ctx, id, self);
  }
  if (placed.bed) return placed;
  // Water, lava, a drop or a wall all round: walk to a free spot nearby.
  const spot = await findBedSpot(rt, self, avoid);
  if (!spot) return { why: placed.why || `no flat dry spot within ${BED_SPOT_RADIUS} blocks` };
  ctx.log(`no room for the bed here (${placed.why || "moving it"}): going to ${fmtPos(spot)}`);
  await travel(rt, ctx, centerOf(spot), { reach: 0.3, allowDig: false, allowPillar: false, allowSwim: false });
  self = await rt.body.self();
  await clearPlants(rt, ctx, bedCellsAround(self));
  id = await select();
  return placeBedNextTo(rt, ctx, id, self);
}

async function sleepInBedOnce(rt: AgentRuntime, ctx: JobContext, opts: SleepOptions, mine: { bed?: Pos & { id: string } }): Promise<string> {
  const deadline = Date.now() + (opts.maxSeconds ?? 90) * 1000;
  const self0 = await rt.body.self();
  // A bed explodes when used in the Nether or the End (power 5, sets fire): never place or click one there.
  if (/:(the_nether|the_end)$/.test(self0.dimension ?? "")) {
    throw new JobFailure(`beds explode in ${shortId(self0.dimension)}: do not use one here; wall yourself in instead, or sleep in the Overworld`);
  }
  const scan = await rt.body.scan({ radius: 1 });
  let bed: (Pos & { id: string }) | undefined = scan.pois
    .filter((p) => BED.test(p.id) && distance(p, self0) <= 24)
    .sort((a, b) => distance(a, self0) - distance(b, self0))[0];
  if (!bed) {
    // The scan lists only beds with a face in sight: one the player stands on or beside under a wall is left out.
    // R2 (12-18 and 12-19) walked to its own bed at the respawn point and failed "no bed within 24 blocks" seven times.
    const fx = Math.floor(self0.x), fy = Math.floor(self0.y), fz = Math.floor(self0.z);
    const near = [...(await probeAll(rt, box({ x: fx - 4, y: fy - 2, z: fz - 4 }, { x: fx + 4, y: fy + 2, z: fz + 4 }))).values()]
      .filter((b) => BED.test(b.id ?? "") && /part=head/.test(b.state ?? "part=head"))
      .sort((a, b) => distance(a, self0) - distance(b, self0))[0];
    if (near) bed = { x: near.x, y: near.y, z: near.z, id: near.id! };
  }
  if (bed) {
    ctx.log(`using the ${shortId(bed.id)} at ${fmtPos(bed)}`);
  } else {
    const placed = await placeBedNear(rt, ctx);
    if (!placed.bed) throw new JobFailure(`could not place the bed next to you (${placed.why}): stand on flat open ground with two free blocks in a row and retry`);
    bed = mine.bed = placed.bed;
  }
  let center = { x: bed.x + 0.5, y: bed.y, z: bed.z + 0.5 };
  const closeIn = async () => {
    if (distance(center, await rt.body.self()) > 2.5) await travel(rt, ctx, bed!, { reach: 1.5 });
  };
  await closeIn();

  let since = (await rt.body.events({ types: ["system_message"], limit: 1 }).catch(() => undefined))?.lastId;
  let said = "";
  let silent = 0;
  let cleared = false;
  let plantsCleared = false;
  let moved = false;
  let fights = 0;
  for (;;) {
    ctx.checkpoint();
    await rt.body.lookAt({ x: center.x, y: bed.y + 0.4, z: center.z }).catch(() => undefined);
    const click = await rt.body.useItem().catch((e: unknown) => ({ target: "error", result: e instanceof Error ? e.message : String(e) }));
    await ctx.sleep(1500);
    const ev = await rt.body.events({ types: ["system_message"], ...(since !== undefined ? { sinceId: since } : {}) }).catch(() => undefined);
    let answered = false;
    if (ev) {
      since = ev.lastId;
      const all = ev.events.map((e) => String(e.data?.text ?? "")).filter(Boolean);
      // "Respawn point set" also proves the server took the click (it comes before the time/monster checks).
      answered = all.length > 0;
      if (opts.setSpawn && all.some((t) => /respawn point|only at night|not possible to rest|monsters nearby/i.test(t))) {
        return `respawn point set at the ${shortId(bed.id)} at ${fmtPos(bed)} (the game said "${all[all.length - 1]!.slice(0, 80)}"): leave the bed there; a death wakes you beside it with everything you carry`;
      }
      const texts = all.filter((t) => !/respawn point/i.test(t));
      if (texts.length) said = texts[texts.length - 1]!.slice(0, 120);
    }
    const s = await rt.body.self();
    if (asleep(s, bed, center)) {
      return `sleeping in the ${shortId(bed.id)} at ${fmtPos(bed)}; the night passes once the server agrees. Stay in bed (do not move) and wait. ` +
        `At dawn get the bed back with collect_blocks {"blocks": ["${shortId(bed.id)}"], "count": 1} (break_block leaves the bed on the ground), ` +
        `so you have it for the next night.`;
    }
    if (/obstructed/i.test(said) && !cleared) {
      cleared = true;
      if (await clearOverBed(rt, ctx, bed)) {
        said = "";
        continue;
      }
    }
    // Monsters within 8 blocks keep you awake: fight them off and try again, rather than give the night up.
    if (/monsters nearby/i.test(said) && fights < BED_FIGHTS && Date.now() < deadline) {
      fights++;
      ctx.log(`the game says "${said}": fighting them off (${fights}/${BED_FIGHTS})`);
      try {
        ctx.log(await fight(rt, ctx, { radius: 12, maxSeconds: BED_FIGHT_S, minHealth: 8, creepers: true }));
      } catch (err) {
        if (!(err instanceof JobFailure)) throw err;
        ctx.log(`fight: ${err.message.slice(0, 120)}`);
      }
      await closeIn();
      said = "";
      continue;
    }
    if (/monsters nearby|obstructed|too far/i.test(said)) throw new JobFailure(`the game says "${said}": deal with it (fight job, wall in, or move the bed) and retry`);
    silent = answered ? 0 : silent + 1;
    // A click that hit something else (a flower beside the bed, tall grass): break the plants round the bed first.
    if (!answered && !plantsCleared && (silent >= 2 || click?.target !== "block")) {
      plantsCleared = true;
      const around = box({ x: bed.x - 2, y: bed.y, z: bed.z - 2 }, { x: bed.x + 2, y: bed.y + 1, z: bed.z + 2 });
      if ((await clearPlants(rt, ctx, around)) > 0) silent = 0;
    }
    if (silent >= SILENT_BED_CLICKS) {
      // A bed this job placed that the game will not take: pick it up and put it down at another spot, once.
      if (mine.bed && !moved && Date.now() < deadline) {
        moved = true;
        const old = mine.bed;
        if (await takeBedBack(rt, ctx, old)) {
          mine.bed = undefined;
          const again = await placeBedNear(rt, ctx, old);
          if (again.bed) {
            bed = mine.bed = again.bed;
            center = { x: bed.x + 0.5, y: bed.y, z: bed.z + 0.5 };
            await closeIn();
            silent = 0;
            said = "";
            continue;
          }
        }
      }
      throw new JobFailure(
        `the game does not answer clicks on the ${shortId(bed.id)} at ${fmtPos(bed)} (last click: ${click?.target ?? "?"} ${String(click?.result ?? "").replace(/\[.*$/, "")}): ` +
          `a bed needs free air above it and you standing next to it; break it, place it on open flat ground (or in a 2-high room) and retry`,
      );
    }
    if (Date.now() > deadline) throw new JobFailure(`could not lie down${said ? `: the game says "${said}"` : ""}`);
    ctx.progress(said ? `waiting: ${said}` : "trying the bed");
    await ctx.sleep(3000);
  }
}

/**
 * In bed: the mod's `sleeping` flag, or for older mods the position (lying puts you 0.56-0.69 above the
 * bed's base, on its head block; standing on top of the bed looks the same, so the flag wins when present).
 */
function asleep(s: SelfState, bed: Pos, center: Pos): boolean {
  if (typeof s.sleeping === "boolean") return s.sleeping;
  const dy = s.y - bed.y;
  return horizontalDistance(s, center) < 1.6 && dy > 0.4 && dy < 0.9;
}
