/**
 * Searching the Nether for a fortress (find_fortress) or a warped forest (find_warped_forest) with nothing told about
 * where either is: what a player in the game perceives, nothing else.
 *
 * Until 12-29 the goals of the easy plans (A0-A2) named the fortress's blaze spawner and the warped forest of their
 * seed by coordinates; the plan a3-dragon takes those away. The job looks with the perception the other jobs use:
 * the spawners' bearings in the rendered chunks (the debug screen's pie, which human speedrunners read for the
 * fortress), the blocks the line-of-sight scan shows (nether bricks, warped nylium), and the biome of the chunk the
 * player stands in (the debug screen shows it). Never the biome of chunks farther off (team-lead 12-29: the map knows
 * those without a look, and a3 is to be "no hints"; nor the map's floor heights). Where it
 * sees nothing it walks a square spiral out from where it started (the portal), arms of
 * ARM blocks more each turn, looking again every STEP blocks: the bearings and the biomes reach about 128 blocks
 * (render distance 8), so the arms leave no gap. It keeps to the height it started at (within LEVEL_MIN-LEVEL_MAX,
 * over the lava sea at y 31), walks with travel and digs a straight tunnel (dig_tunnel's own digging, which stops
 * before lava, water and drops it cannot fill) where travel finds no way. The spiral is kept by world: run again, it
 * goes on with the arm it was on.
 */
import { pillarBlocksAtHand, rememberSpawner, SPAWNER_KEY } from "./blaze.js";
import type { BlockProbe, NearbyEntity } from "./body.js";
import { fmtPos, horizontalDistance, shortId, type Pos } from "./format.js";
import { JobCancelled, JobFailure, type JobContext } from "./jobs.js";
import { crossGap, digTunnel, type CrossGapOptions, type CrossGapResult } from "./mine.js";
import type { AgentRuntime } from "./runtime.js";
import { digUp, Guard, travel, vitals } from "./skills.js";

/**
 * Under the blazes (their spawner's room above, behind its floor): climb to a block under their height, so that the
 * pocket blaze_stand builds is level with them. a3 practice F1/F2 12-29: pockets at y 55 under
 * blazes at y 57 to 61 killed a few that came down, picked up no rod in 10 minutes, and three deaths followed.
 * Returns the blocks climbed (0 when it did not).
 */
async function climbToBlazes(rt: AgentRuntime, ctx: JobContext, minHealth: number): Promise<number> {
  const me = await rt.body.self();
  const ys = (await rt.body.entities(24, ["hostile"]).catch(() => [] as NearbyEntity[]))
    .filter((m) => /blaze$/.test(m.type) && horizontalDistance(m, me) <= 16)
    .map((m) => m.y)
    .sort((a, b) => a - b);
  if (!ys.length) return 0;
  const rise = Math.min(8, Math.round(ys[Math.floor(ys.length / 2)]! - me.y - 1));
  if (rise < 2) return 0;
  ctx.log(`the blazes fly ${rise + 1} blocks above me: climbing ${rise} first, so that the pocket is level with them`);
  try {
    await digUp(rt, ctx, { maxBlocks: rise, minHealth });
  } catch (err) {
    if (!(err instanceof JobFailure) || /^stopped for safety/.test(err.message)) throw err;
    ctx.log(`could not climb: ${err.message.slice(0, 100)}`);
  }
  return Math.max(0, Math.floor((await rt.body.self()).y) - Math.floor(me.y));
}

export type NetherTarget = "fortress" | "warped_forest";

/** Blocks more on each pair of arms of the spiral (the bearings and the biomes reach about 128). */
export const ARM = 160;
/**
 * The forest search's arms: closer, as it goes by what is in sight only (P7 to P9 12-29 with ARM: forests 250 to 300
 * blocks off between the arms went unseen; team-lead chose 96).
 */
export const FOREST_ARM = 96;
/** Blocks walked between two looks. */
export const STEP = 32;
/** The height kept: over the lava sea (y 31), where travel_to finds routes, and under the bedrock roof. */
export const LEVEL_MIN = 45;
export const LEVEL_MAX = 85;
/** Under this height it climbs back first (dig_up): the walker never digs beside lava, and the lava sea is at 31. */
const CLIMB_BELOW = 40;
const BRICKS = ["minecraft:nether_bricks", "minecraft:nether_brick_fence", "minecraft:nether_brick_stairs", "minecraft:nether_brick_slab", "minecraft:nether_brick_wall"];
const WARPED = ["minecraft:warped_nylium", "minecraft:warped_wart_block", "minecraft:warped_stem", "minecraft:warped_fungus", "minecraft:warped_roots"];
const WARPED_BIOME = /warped_forest$/;
const KEY = (t: NetherTarget) => `nether_search.${t}`;
/**
 * Blazes this close (at least BLAZES_AWAY of them) mean the search starts by a fortress's spawner (a0-pearls begins
 * where a0-rods' blaze_stand ended): the walk out goes away from them first, and travel is told so (its blaze stops
 * would hold the player among them). P1 (12-29) was stopped three times in its first five minutes ("9 blazes within
 * 16 blocks") and the model walked off by hand and burned.
 */
const BLAZES_NEAR = 24;
const BLAZES_AWAY = 2;
/** Endermen this close (and this near the player's height) stop a warped-forest search: fight them there. */
const ENDERMEN_NEAR = 24;
/** Blocks around a forest it could not reach that later looks pass over. */
const UNREACHABLE_R = 40;
const ENDERMEN_DY = 8;
/** Endermen heard (within 64) this near the player's height draw the forest search toward them. */
const HEARD_DY = 16;
/** Steps walked toward endermen heard before the forest search goes its own way again for a while. */
const CHASE_STEPS = 4;

/** Compass directions as a spiral turns them, clockwise on a north-up map: east, south, west, north. */
export const DIRS = [
  { name: "east", x: 1, z: 0 },
  { name: "south", x: 0, z: 1 },
  { name: "west", x: -1, z: 0 },
  { name: "north", x: 0, z: -1 },
] as const;

export interface SearchState {
  origin: Pos;
  /** Index into DIRS of the first arm. */
  first: number;
  /** The arm the walk is on. */
  leg: number;
  /** Where a search stopped for endermen last (it does not stop again near there). */
  endermenAt?: Pos;
  /** The warped forest found last (the nylium stood on): a later run walks back there instead of a new spiral. */
  forest?: Pos;
  /** Where blazes were seen (fortresses): the walk back to the forest goes round them. */
  blazeSpots?: Pos[];
  /** Where the search last stood: a run that starts far from it (the model walked off) starts a new spiral. */
  last?: Pos;
  /** Forest seen but not reached (across lava, say): passed over by later looks. */
  unreachable?: Pos[];
  /** Where the walk stood in a basalt delta: arms are not walked toward these. */
  basalt?: Pos[];
  /** Warped forest only: the way (index into HEADINGS) the walk goes, chosen afresh at every look. */
  heading?: number;
  /** Warped forest only: where the looks were taken (the walk heads away from these). */
  trail?: Pos[];
  /** Warped forest only: where the walk stood in a biome with no endermen to speak of or no way on (BAD_BIOME). */
  bad?: Pos[];
  /** Warped forest only: from where a step the given way got nowhere. */
  blocked?: { x: number; z: number; h: number }[];
  /** Warped forest only: how many times a search gave up with no way on since it last went back to a portal. */
  noWayOn?: number;
  /** Warped forest only: where the walk was boxed in (every way blocked), and how many times (kept from run to run). */
  ledges?: { x: number; y: number; z: number; n: number }[];
  /** Warped forest only: the other side, where the walk heads once it gave a ledge's way up (cleared there). */
  away?: Pos;
}

/**
 * Boxed in again within LEDGE_R of where the forest search was boxed in before (this run or an earlier one), the
 * LEDGE_GIVE_UP-th time: that way is given up. Steps that pass within SHUN_R of such a ledge score SHUN_COST less,
 * and the walk heads for the other side (AWAY_FAR past where the search started, away from the ledge) until within
 * AWAY_NEAR of it. PA10 and PA15B (2027-01-02) came back to the ledge at -49 53 -23 ("down to the floor of the drop,
 * 9 blocks down") from run to run, and PA15B round -23 43 -83 three times in three minutes; E3 (2027-01-01) round
 * 62 40 -60 three times in six.
 */
const LEDGE_R = 16;
const LEDGE_GIVE_UP = 2;
const SHUN_R = 40;
const SHUN_COST = 250;
const AWAY_FAR = 64;
const AWAY_NEAR = 16;

/** Counts a boxing-in at `at` on the ledges of `st` (a new one, or one within LEDGE_R); the ledge counted. */
export function noteLedge(st: SearchState, at: Pos): { x: number; y: number; z: number; n: number } {
  const ledges = [...(st.ledges ?? [])];
  let ledge = ledges.find((l) => Math.hypot(l.x - at.x, l.z - at.z) < LEDGE_R);
  if (ledge) ledge.n++;
  else ledges.push((ledge = { x: at.x, y: at.y, z: at.z, n: 1 }));
  st.ledges = ledges.slice(-16);
  return ledge;
}

/**
 * The other side from a ledge given up: AWAY_FAR past `origin` (where the search started) on the line from the ledge
 * through it; from a ledge by the origin, AWAY_FAR + the gap back from the ledge against `heading` (the way walked).
 */
export function otherSide(origin: Pos, ledge: { x: number; z: number }, heading?: number): Pos {
  const dx = origin.x - ledge.x;
  const dz = origin.z - ledge.z;
  const d = Math.hypot(dx, dz);
  if (d >= LEDGE_R) return { x: Math.floor(origin.x + (dx / d) * AWAY_FAR), y: origin.y, z: Math.floor(origin.z + (dz / d) * AWAY_FAR) };
  const back = HEADINGS[((heading ?? 0) + 4) % 8]!;
  return { x: Math.floor(ledge.x + back.x * (AWAY_FAR + d)), y: origin.y, z: Math.floor(ledge.z + back.z * (AWAY_FAR + d)) };
}

/** The eight ways the forest search walks, clockwise on a north-up map from east (x east, z south). */
export const HEADINGS = [
  { name: "east", x: 1, z: 0 },
  { name: "south-east", x: Math.SQRT1_2, z: Math.SQRT1_2 },
  { name: "south", x: 0, z: 1 },
  { name: "south-west", x: -Math.SQRT1_2, z: Math.SQRT1_2 },
  { name: "west", x: -1, z: 0 },
  { name: "north-west", x: -Math.SQRT1_2, z: -Math.SQRT1_2 },
  { name: "north", x: 0, z: -1 },
  { name: "north-east", x: Math.SQRT1_2, z: -Math.SQRT1_2 },
] as const;
/** The heading (index into HEADINGS) nearest the way from `from` to `to`. */
export function headingOf(from: { x: number; z: number }, to: { x: number; z: number }): number {
  const a = Math.atan2(to.z - from.z, to.x - from.x);
  return ((Math.round(a / (Math.PI / 4)) % 8) + 8) % 8;
}
/** Steps (0-4) between two headings. */
const turnOf = (a: number, b: number) => Math.min((a - b + 8) % 8, (b - a + 8) % 8);
/**
 * Biomes the forest search walks out of and away from (the one the player stands in, as the debug screen shows it):
 * soul sand valleys hold the fortresses (E1 12-30: the arms east and south went into two of them, four deaths to
 * blazes) and few endermen among their skeletons and ghasts, basalt deltas have no route for travel (E1 18:17-18:45),
 * crimson forests have hoglins and piglins and no endermen.
 */
export const BAD_BIOME = /(soul_sand_valley|basalt_deltas|crimson_forest)$/;

export interface HeadingInput {
  here: Pos;
  origin: Pos;
  /** The way walked last. */
  heading?: number;
  trail: Pos[];
  bad: Pos[];
  blocked: { x: number; z: number; h: number }[];
  /** Blazes seen (fortresses). */
  blazes: Pos[];
  /** Edges of deep drops found. */
  edges: Pos[];
  maxDistance: number;
  /** In a bad biome, the way out: back where the walk was in a good one (or the portal); it outweighs the rest. */
  toward?: Pos;
  /** Ledges given up (LEDGE_GIVE_UP): not walked past again. */
  shun?: Pos[];
}

/**
 * The way to walk next from `here`, best first by: away from where the looks were taken (the point 64 ahead as far as
 * can be from the trail), on the way it went (no zigzag), not toward a bad biome, blazes or a drop's edge found, not
 * the way a step from here got nowhere, out from the start, and within maxDistance of it. Replaces the square spiral
 * for the forest: E1 12-30 gave up arm after arm at drops ("on to the next arm" ten times in a row) while the corners
 * marched out, east and south into the soul sand valley and its fortresses, and never went north from the portal,
 * where the forest was (232 blocks).
 */
export function chooseHeading(i: HeadingInput): { h: number; scores: number[] } {
  const far = (a: { x: number; z: number }, b: { x: number; z: number }) => Math.hypot(a.x - b.x, a.z - b.z);
  const trail = i.trail.filter((t) => far(t, i.here) > 8);
  const toward = i.toward && far(i.toward, i.here) > 8 ? headingOf(i.here, i.toward) : undefined;
  const scores = HEADINGS.map((d, h) => {
    const at = (k: number) => ({ x: i.here.x + d.x * k, y: i.here.y, z: i.here.z + d.z * k });
    const p32 = at(32);
    const p64 = at(64);
    let s = 0;
    if (i.blocked.some((b) => b.h === h && far(b, i.here) <= 12)) s -= 1000;
    // Within 45 degrees: a diagonal step that travel cannot walk is dug along the nearer axis, toward the edge.
    if (i.edges.some((e) => far(e, i.here) <= DROP_NEAR && (far(e, i.here) < 0.5 || turnOf(headingOf(i.here, { x: e.x + 0.5, z: e.z + 0.5 }), h) <= 1))) s -= 1000;
    s += trail.length ? Math.min(96, ...trail.map((t) => far(t, p64))) : 96;
    let bad = 0;
    for (const b of i.bad) bad += far(b, p32) < 40 ? 50 : far(b, p64) < 40 ? 25 : 0;
    s -= Math.min(150, bad);
    if (i.blazes.some((b) => far(b, p32) < AVOID_R || far(b, p64) < AVOID_R)) s -= 80;
    if (i.shun?.some((b) => far(b, p32) < SHUN_R || far(b, p64) < SHUN_R)) s -= SHUN_COST;
    if (i.heading !== undefined && toward === undefined) {
      const t = turnOf(h, i.heading);
      s += t === 0 ? 30 : t === 1 ? 12 : t >= 3 ? -10 : 0;
    }
    if (toward !== undefined) {
      const t = turnOf(h, toward);
      s += t === 0 ? 200 : t === 1 ? 100 : 0;
    }
    s += 0.3 * (far(p64, i.origin) - far(i.here, i.origin));
    if (far(p64, i.origin) > i.maxDistance) s -= 500;
    return Math.round(s);
  });
  let h = 0;
  for (let k = 1; k < 8; k++) if (scores[k]! > scores[h]!) h = k;
  return { h, scores };
}

/** Where endermen were seen in the Nether, by any job or tool (fight, surroundings, the searches). */
export const ENDERMEN_KEY = "nether_search.endermen";
export interface EndermenSpot extends Pos {
  /** When they were seen there last (ms). */
  at: number;
  /** Most endermen seen there at once. */
  n: number;
}
export interface EndermenSpots {
  spots: EndermenSpot[];
  /** `at` of the spot a search last walked back to: not walked to again until endermen are seen there anew. */
  went?: number;
}
/** Sightings this close together are one spot. */
const ENDERMEN_SPOT_R = 32;

/**
 * Notes endermen among `mobs` when in the Nether: one spot at their middle, merged with a spot within
 * ENDERMEN_SPOT_R, the latest last. E1 12-30 17:00-17:12: the model fought endermen ~95 blocks north of the portal
 * by itself (no search running), got a pearl and died; after it the search knew nothing of the place and went west.
 */
export async function noteEndermen(rt: AgentRuntime, dimension: string, mobs: { type: string; x: number; y: number; z: number }[], now = Date.now()): Promise<void> {
  if (!/the_nether$/.test(dimension)) return;
  const em = mobs.filter((m) => /enderman$/.test(m.type));
  if (!em.length) return;
  const n = em.length;
  const at = { x: Math.floor(em.reduce((t, m) => t + m.x, 0) / n), y: Math.floor(em.reduce((t, m) => t + m.y, 0) / n), z: Math.floor(em.reduce((t, m) => t + m.z, 0) / n) };
  try {
    const world = await rt.world();
    const old = rt.kv.get<EndermenSpots>(world, ENDERMEN_KEY) ?? { spots: [] };
    const same = old.spots.find((s) => horizontalDistance(s, at) <= ENDERMEN_SPOT_R);
    const spots = old.spots.filter((s) => s !== same);
    spots.push({ ...at, at: now, n: Math.max(n, same?.n ?? 0) });
    rt.kv.set(world, ENDERMEN_KEY, { ...old, spots: spots.slice(-8) });
  } catch {
    // no memory database
  }
}

/** The spot a search walks back to first: the latest one seen since the last walk there, 24 to `max` blocks off. */
export function endermenToGo(memory: EndermenSpots | undefined, from: Pos, max: number): EndermenSpot | undefined {
  const s = memory?.spots[memory.spots.length - 1];
  if (!s || s.at <= (memory?.went ?? 0)) return undefined;
  const d = horizontalDistance(s, from);
  return d > 24 && d <= max ? s : undefined;
}

/** The corner the spiral's arm `leg` ends at (arms 1, 1, 2, 2, 3, 3... times ARM long). */
export function spiralCorner(origin: Pos, first: number, leg: number, arm = ARM): Pos {
  let x = origin.x;
  let z = origin.z;
  for (let i = 0; i <= leg; i++) {
    const d = DIRS[(first + i) % 4]!;
    const len = arm * (Math.floor(i / 2) + 1);
    x += d.x * len;
    z += d.z * len;
  }
  return { x, y: origin.y, z };
}

/** The compass direction (index into DIRS) most away from `from` as seen from `at`. */
export function awaySide(at: Pos, from: Pos): number {
  const dx = at.x - from.x;
  const dz = at.z - from.z;
  return Math.abs(dx) >= Math.abs(dz) ? (dx >= 0 ? 0 : 2) : dz >= 0 ? 1 : 3;
}

/** Where an estimate of the nearest spawner is kept (blaze_stand follows the bearing toward it first). */
export const SPAWNER_GUESS_KEY = "nether_search.spawner_guess";
/** How far to the side the two extra looks at the bearings go (more is a sharper crossing, and a longer walk). */
const SIDE_LOOK = 28;

/** The bearings of the spawners in the rendered chunks, as seen from one spot. */
export interface BearingView {
  at: Pos;
  yaws: number[];
}

const yawTo = (a: Pos, p: { x: number; z: number }) => (Math.atan2(-(p.x - a.x), p.z - a.z) * 180) / Math.PI;
const yawDiff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);

/**
 * Spawners placed from their bearings seen at two or three spots (the bearings carry no distance, and come rounded
 * to 15 degrees): every pair of rays from two spots that cross ahead of both is a candidate, counted once for each
 * spot that has a bearing within `tol` of it. Candidates within 12 blocks of each other are one. Best first: the most
 * spots agreeing, then the nearest to the last spot. F1 (12-29) followed the first bearing of four from the portal,
 * a spawner 70 blocks off, while the fortress's nearest one was 35 blocks away the other way.
 */
export function triangulate(views: BearingView[], tol = 11): { x: number; z: number; votes: number; distance: number }[] {
  const dir = (yaw: number) => [-Math.sin((yaw * Math.PI) / 180), Math.cos((yaw * Math.PI) / 180)] as const;
  const found: { x: number; z: number; votes: number }[] = [];
  for (let i = 0; i < views.length; i++) {
    for (let j = i + 1; j < views.length; j++) {
      const A = views[i]!.at;
      const B = views[j]!.at;
      for (const ya of views[i]!.yaws) {
        for (const yb of views[j]!.yaws) {
          const [ax, az] = dir(ya);
          const [bx, bz] = dir(yb);
          const denom = -ax * bz + bx * az;
          if (Math.abs(denom) < Math.sin((8 * Math.PI) / 180)) continue; // about parallel: no crossing to trust
          const wx = B.x - A.x;
          const wz = B.z - A.z;
          const t = (-wx * bz + bx * wz) / denom;
          const u = (ax * wz - az * wx) / denom;
          if (t < 2 || u < 2 || t > 240) continue;
          const P = { x: A.x + ax * t, z: A.z + az * t };
          const votes = views.filter((v) => v.yaws.some((y) => yawDiff(y, yawTo(v.at, P)) <= tol)).length;
          found.push({ x: Math.round(P.x), z: Math.round(P.z), votes });
        }
      }
    }
  }
  const last = views[views.length - 1]!.at;
  const merged: { x: number; z: number; votes: number }[] = [];
  for (const f of found.sort((a, b) => b.votes - a.votes)) {
    if (!merged.some((m) => Math.hypot(m.x - f.x, m.z - f.z) <= 12)) merged.push(f);
  }
  return merged
    .map((m) => ({ ...m, distance: Math.round(Math.hypot(m.x - last.x, m.z - last.z)) }))
    .sort((a, b) => b.votes - a.votes || a.distance - b.distance);
}

/** The game's yaw (0 south, 90 west) as a compass name. */
export function yawCompass(yaw: number): string {
  const names = ["S", "SW", "W", "NW", "N", "NE", "E", "SE"];
  return names[Math.round((((yaw % 360) + 360) % 360) / 45) % 8]!;
}

/** What a look found. */
export type Sighting =
  | { kind: "spawner"; yaw: number; vertical: string; count: number; yaws: number[] }
  | { kind: "blaze"; at: Pos }
  | { kind: "block"; id: string; at: Pos }
  | { kind: "biome"; at: Pos }
  | { kind: "endermen"; at: Pos; count: number }
  /** Forest search: the biome of the chunk stood in, when BAD_BIOME. */
  | { kind: "bad"; at: Pos; biome: string }
  /** Forest search: endermen within 64 blocks (heard, as the player hears them through walls), not close yet. */
  | { kind: "heard"; at: Pos; count: number; nearest: number };

export interface NetherSearchOptions {
  target: NetherTarget;
  maxSeconds?: number;
  /** Blocks from the spiral's start beyond which it gives up. */
  maxDistance?: number;
  minHealth?: number;
  /** Warped forest only: this many endermen close by end the search there (0: never). */
  stopForEndermen?: number;
}

/** travel's stop for a crowd of blazes on the way (not the one for being hurt by them). */
const BLAZE_CROWD_STOP = /^stopped: \d+ blazes within \d+ blocks/;
/** Longest walk of one step (STEP blocks) before it is given up as stuck. */
export const STEP_MS = 45_000;
/**
 * The walk back to a forest found before passes blazes seen (fortresses) no closer than this. E1 12-30 14:49: a new
 * spiral east from the portal went into a second fortress on the way to the forest found at 362 33 52 and burned.
 */
export const AVOID_R = 40;
/** Health under which a step away from blazes that gets no farther from them is given up (E1: 20 to 4.8 standing). */
const AWAY_HURT = 14;
/** Blazes seen this far off or nearer count for which way a new spiral's first arm goes. */
export const SPOTS_R = 200;

/**
 * The first arm of a new warped-forest spiral from `at`: away from the middle of the blazes seen within SPOTS_R
 * (fortresses), east when there are none. E1 12-30: every respawn started a new spiral from the portal with its first
 * arm east, into the second fortress's blazes 50 blocks south-east, three times in an hour; at 16:38 it fell to lava there.
 */
export function spotsAway(at: Pos, spots: Pos[], r = SPOTS_R): { first: number; middle?: Pos; n: number } {
  const near = spots.filter((s) => horizontalDistance(s, at) <= r);
  if (!near.length) return { first: 0, n: 0 };
  const n = near.length;
  const middle = { x: Math.floor(near.reduce((t, s) => t + s.x, 0) / n), y: Math.floor(near.reduce((t, s) => t + s.y, 0) / n), z: Math.floor(near.reduce((t, s) => t + s.z, 0) / n) };
  if (horizontalDistance(middle, at) < 8) return { first: 0, middle, n };
  return { first: awaySide(at, middle), middle, n };
}

/** A tunnel stopped at the edge of a drop (dig_tunnel's words): where, and how deep when it said so. */
const DROP_AHEAD = /a drop ahead at (-?\d+) (-?\d+) (-?\d+), (?:(\d+) blocks down|more than)/;
/** The floor a tunnel's drop goes down to (dig_tunnel's words): how deep, what block, where. */
const DROP_FLOOR = /(\d+) blocks down to ([a-z_]+) at (-?\d+) (-?\d+) (-?\d+)/;
/** Floors a walk never goes down onto. */
const FLOOR_BAD = /lava|fire|magma/;
/** How far off a drop's floor may be for a search boxed in on a ledge to go down to it. */
const FLOOR_NEAR = 16;
/**
 * A drop no walk goes down (the walker steps down 3 at most) is stepped off into, when it is this deep at most and the
 * player this healthy at least: fall damage is the depth less 3, so 5 at most. PA5 (2027-01-01): a search from the
 * portal went down into hollows ringed by drops of 5 to 7 blocks twice, "no way down" and "no route" every way,
 * and the walk back to the portal found none either.
 */
const JUMP_MAX = 8;
/**
 * A search boxed in (every way blocked) first walks back along the player's own Nether trail (a spot every 4 blocks,
 * kept by the runtime), one spot at a time, until this far (blocks, level) from where it got stuck and over CLIMB_BELOW,
 * at most RETRACE_MS and RETRACE_PER_JOB times a job. Short legs find a way where one long walk back does not: PA8
 * (2027-01-01) stood on a ledge with drops of 10 to lava round it, and "no route" to any spot it came by 20 to 30
 * blocks back; PA5 and E3 likewise.
 */
const RETRACE_FAR = 24;
const RETRACE_MS = 150_000;
const RETRACE_PER_JOB = 3;
const JUMP_HEALTH = 16;
/** The times a forest search gives up with no way on before the next run goes back to the portal first. */
const NO_WAY_ON_BACK = 2;
/** How long the walk back to the portal may take. */
const PORTAL_BACK_MS = 240_000;
/** A drop this deep or more is a fall to fear (A2 on: fall damage, the lava sea under it). */
const DROP_DEEP = 4;
/** A step round a drop found this close does not head toward it. */
const DROP_NEAR = 6;
/** What crossGap (mine.ts) is given and gives back: over a drop or lava where a tunnel stopped at its edge. */
export type CrossGapInput = CrossGapOptions;
export type CrossGap = (rt: AgentRuntime, ctx: JobContext, o: CrossGapInput) => Promise<CrossGapResult>;
/** The way over a drop the searches use (tests put a stand-in here). */
export const gapCrossing: { cross?: CrossGap } = { cross: crossGap };
/**
 * Whether crossGap may lay a bridge (over lava too) or only dig down: off until practice from by the lava sea (PE)
 * shows no death and no fall (PE1 2027-01-02: a bridge of 4 east at 197 57 15, and 4 s later in the lava sea below).
 */
const GAP_BRIDGE = false;
/** A drop where crossing failed is not tried again within this many blocks. */
const CROSS_TRIED_R = 8;
/** Time for one crossing (a bridge of 12 placed and checked one block at a time, or a column dug down). */
const CROSS_MS = 120_000;
/** Times one arm is turned back from a drop's edge before it is given up for the next. */
const EDGE_SKIPS = 3;
/** Basalt deltas (no route for travel in their pillars and ledges; E1 12-30 18:23 stuck at -79 57 -3). */
const BASALT_BIOME = /basalt_deltas$/;

/** Distance of `p` from the segment a-b (horizontal), with the nearest point on it and where along it (0-1). */
function offSegment(p: Pos, a: Pos, b: Pos): { d: number; t: number; at: Pos } {
  const vx = b.x - a.x;
  const vz = b.z - a.z;
  const len2 = vx * vx + vz * vz;
  const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * vx + (p.z - a.z) * vz) / len2));
  const at = { x: a.x + vx * t, y: a.y, z: a.z + vz * t };
  return { d: Math.hypot(p.x - at.x, p.z - at.z), t, at };
}

/**
 * Waypoints from `from` to `to` (ending with `to`) that keep `r` blocks or more off every spot, by a corner beside each
 * spot that lies on the way. Spots within `r` of either end are not gone round (the walk starts or ends by them).
 */
export function detourRoute(from: Pos, to: Pos, spots: Pos[], r = AVOID_R, depth = 0): Pos[] {
  const far = spots.filter((s) => horizontalDistance(s, from) > r && horizontalDistance(s, to) > r);
  const worst = far
    .map((s) => ({ s, ...offSegment(s, from, to) }))
    .filter((o) => o.d < r && o.t > 0 && o.t < 1)
    .sort((a, b) => a.d - b.d)[0];
  if (!worst || depth >= 3) return [to];
  let nx = worst.at.x - worst.s.x;
  let nz = worst.at.z - worst.s.z;
  let n = Math.hypot(nx, nz);
  if (n < 1) {
    // Right on the line: the side to its left.
    [nx, nz] = [-(to.z - from.z), to.x - from.x];
    n = Math.hypot(nx, nz) || 1;
  }
  const corner = { x: Math.round(worst.s.x + (nx / n) * (r + 16)), y: from.y, z: Math.round(worst.s.z + (nz / n) * (r + 16)) };
  return [...detourRoute(from, corner, spots, r, depth + 1), ...detourRoute(corner, to, spots, r, depth + 1)];
}

/**
 * `ctx` for a part of the job that ends at `ms`: cancelling it (or the job) throws JobCancelled inside. P3 12-29: a
 * step toward a spiral corner over a lava lake had travel at "11m to" for 335 s, and the model took over by hand.
 */
export function timeBoxed(ctx: JobContext, ms: number): { sub: JobContext; timedOut: () => boolean; done: () => void; cut: () => void } {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), ms);
  const signal = AbortSignal.any([ctx.signal, ac.signal]);
  const sub: JobContext = {
    signal,
    log: (m) => ctx.log(m),
    progress: (m) => ctx.progress(m),
    checkpoint: () => {
      ctx.checkpoint();
      if (signal.aborted) throw new JobCancelled();
    },
    sleep: (t) =>
      new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(new JobCancelled());
        const on = () => {
          clearTimeout(h);
          reject(new JobCancelled());
        };
        const h = setTimeout(() => {
          signal.removeEventListener("abort", on);
          resolve();
        }, t);
        signal.addEventListener("abort", on, { once: true });
      }),
  };
  return { sub, timedOut: () => ac.signal.aborted && !ctx.signal.aborted, done: () => clearTimeout(timer), cut: () => ac.abort() };
}

const feetOf = (s: Pos) => ({ x: Math.floor(s.x), y: Math.floor(s.y + 0.01), z: Math.floor(s.z) });

export async function netherSearch(rt: AgentRuntime, ctx: JobContext, opts: NetherSearchOptions): Promise<string> {
  const t0 = Date.now();
  const deadline = t0 + (opts.maxSeconds ?? 900) * 1000;
  const maxDistance = opts.maxDistance ?? 480;
  const minHealth = opts.minHealth ?? 10;
  const target = opts.target;
  const fortress = target === "fortress";
  const arm = fortress ? ARM : FOREST_ARM;
  const stopForEndermen = fortress ? 0 : (opts.stopForEndermen ?? 2);
  const guard = new Guard(rt, ctx);
  const world = await rt.world();
  const self0 = await rt.body.self();
  // travel pillars and bridges only with blocks in the hotbar.
  await pillarBlocksAtHand(rt, ctx);
  if (!/the_nether$/.test(self0.dimension)) throw new JobFailure(`not in the Nether (${self0.dimension}): ${fortress ? "fortresses" : "warped forests"} are in the Nether; go through your portal first`);

  let walked = 0;
  let tunnelled = 0;
  let looks = 0;
  const endermenSeen = new Map<string, Pos>();
  /** Walking toward endermen heard (the forest search): one close by is enough to stop for then. */
  let chasing = false;
  const blazesSeen: Pos[] = [];
  const elapsed = () => `${Math.round((Date.now() - t0) / 1000)} s`;
  const tally = () => `${elapsed()}, ${walked} blocks walked${tunnelled ? ` (${tunnelled} of them dug)` : ""}, ${looks} looks`;

  let state = (() => {
    try {
      return rt.kv.get<SearchState>(world, KEY(target));
    } catch {
      return undefined;
    }
  })();
  const save = () => {
    if (state && blazesSeen.length) {
      const spots = [...(state.blazeSpots ?? [])];
      for (const b of blazesSeen) if (!spots.some((s) => horizontalDistance(s, b) < 16)) spots.push(b);
      state.blazeSpots = spots.slice(-24);
    }
    try {
      rt.kv.set(world, KEY(target), state);
    } catch {
      // no memory database
    }
  };

  const look = async (): Promise<Sighting[]> => {
    looks++;
    const out: Sighting[] = [];
    const me = await rt.body.self();
    if (fortress) {
      const { spawners } = await rt.body.spawnerBearings().catch(() => ({ spawners: [] as { yaw: number; vertical: string }[] }));
      if (spawners.length) out.push({ kind: "spawner", yaw: spawners[0]!.yaw, vertical: spawners[0]!.vertical, count: spawners.length, yaws: spawners.map((b) => b.yaw) });
    }
    const { scan } = await rt.observe({ radius: 8, find: fortress ? BRICKS : WARPED, findLimit: 24 });
    const skip = (p: Pos) => (state?.unreachable ?? []).some((u) => horizontalDistance(u, p) <= UNREACHABLE_R);
    const found = (scan.found ?? []).filter((f) => f.exposed !== false && !skip(f)).sort((a, b) => horizontalDistance(a, me) - horizontalDistance(b, me));
    if (found[0]) out.push({ kind: "block", id: found[0].id, at: { x: found[0].x, y: found[0].y, z: found[0].z } });
    if (!fortress) {
      // Only the chunk the player stands in, as the debug screen shows it.
      const [cx, cz] = [Math.floor(me.x / 16), Math.floor(me.z / 16)];
      const own = scan.chunks.find((c) => c.cx === cx && c.cz === cz);
      if (own && WARPED_BIOME.test(own.biome ?? "") && !skip(me)) out.push({ kind: "biome", at: feetOf(me) });
      if (own && BAD_BIOME.test(own.biome ?? "")) out.push({ kind: "bad", at: feetOf(me), biome: shortId(own.biome!) });
    }
    const mobs = await rt.body.entities(64, ["hostile"]).catch(() => [] as NearbyEntity[]);
    for (const m of mobs) {
      if (/enderman$/.test(m.type)) endermenSeen.set(m.uuid, { x: Math.floor(m.x), y: Math.floor(m.y), z: Math.floor(m.z) });
      if (/blaze$/.test(m.type) && !blazesSeen.some((b) => horizontalDistance(b, m) < 8)) blazesSeen.push({ x: Math.floor(m.x), y: Math.floor(m.y), z: Math.floor(m.z) });
    }
    await noteEndermen(rt, me.dimension, mobs.filter((m) => Math.abs(m.y - me.y) <= ENDERMEN_DY));
    if (fortress) {
      const blaze = mobs.filter((m) => /blaze$/.test(m.type)).sort((a, b) => a.distance - b.distance)[0];
      if (blaze) out.push({ kind: "blaze", at: { x: Math.floor(blaze.x), y: Math.floor(blaze.y), z: Math.floor(blaze.z) } });
    } else if (stopForEndermen > 0) {
      const close = mobs.filter((m) => /enderman$/.test(m.type) && horizontalDistance(m, me) <= ENDERMEN_NEAR && Math.abs(m.y - me.y) <= ENDERMEN_DY);
      const fought = !!(state?.endermenAt && horizontalDistance(state.endermenAt, me) < 96);
      if (close.length >= Math.min(stopForEndermen, chasing ? 1 : stopForEndermen) && !fought) {
        out.push({ kind: "endermen", at: feetOf(me), count: close.length });
      }
      // Heard (within 64, about the player's height): the forest search walks toward them.
      const heard = mobs.filter((m) => /enderman$/.test(m.type) && Math.abs(m.y - me.y) <= HEARD_DY && !(state?.endermenAt && horizontalDistance(state.endermenAt, m) < 96));
      if (heard.length) {
        const n = heard.length;
        const at = { x: Math.floor(heard.reduce((t, m) => t + m.x, 0) / n), y: Math.floor(heard.reduce((t, m) => t + m.y, 0) / n), z: Math.floor(heard.reduce((t, m) => t + m.z, 0) / n) };
        out.push({ kind: "heard", at, count: n, nearest: Math.round(Math.min(...heard.map((m) => horizontalDistance(m, me)))) });
      }
    }
    return out;
  };

  /** The middle of the blazes close by when there are BLAZES_AWAY or more (by a spawner), else undefined. */
  const blazeCrowd = async (): Promise<Pos | undefined> => {
    const me = await rt.body.self();
    const blazes = (await rt.body.entities(BLAZES_NEAR, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => /blaze$/.test(m.type) && horizontalDistance(m, me) <= BLAZES_NEAR);
    if (blazes.length < BLAZES_AWAY) return undefined;
    const n = blazes.length;
    return { x: Math.floor(blazes.reduce((t, b) => t + b.x, 0) / n), y: Math.floor(blazes.reduce((t, b) => t + b.y, 0) / n), z: Math.floor(blazes.reduce((t, b) => t + b.z, 0) / n) };
  };

  /**
   * Edges of deep drops the tunnels stopped at in this run. E1 12-30 16:38: the tunnel east stopped at "a drop ahead at
   * 55 49 63, 18 blocks down to lava", the player stood on the very edge, and the step round it (travel, "no path from
   * 55 50 63") had it fall into the lava there.
   */
  const edges: Pos[] = [];
  /**
   * Solid floors (at y 40 or more, over the lava sea) under the drops found, and the ones gone down to. PP1 (2027-01-01 11:16) stood on
   * a ledge by the portal with drops of 7 blocks to netherrack on every side: every step at its height failed, dig_up
   * found open air above, and the search gave up three times in four minutes; a walk down to the floor then went on.
   */
  const floors: (Pos & { top?: number })[] = [];
  const floorsTried = new Set<string>();
  let diagTurn = 0;
  const edgeSkips = { leg: -1, n: 0 };
  /** Off the edge of a drop just found: two blocks straight back from it, walking only (no dig, no pillar). */
  /**
   * Steps off the edge into a drop onto `floor` (feet height), from the ledge at `top`: only onto a solid floor with no
   * lava round it, down a column of air, JUMP_MAX deep at most and at health JUMP_HEALTH or more. True once down.
   */
  const jumpDown = async (floor: Pos, top: number): Promise<boolean> => {
    const me = await rt.body.self();
    const depth = top - floor.y;
    if (depth > JUMP_MAX || depth < 1 || me.health < JUMP_HEALTH) return false;
    const cells: Pos[] = [];
    for (let y = floor.y - 1; y <= top + 1; y++) cells.push({ x: floor.x, y, z: floor.z });
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) if (dx || dz) cells.push({ x: floor.x + dx, y: floor.y - 1, z: floor.z + dz }, { x: floor.x + dx, y: floor.y, z: floor.z + dz });
    const sides = [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => ({ x: floor.x + dx!, y: top, z: floor.z + dz! }));
    for (const c of sides) cells.push({ ...c, y: top - 1 }, c, { ...c, y: top + 1 });
    const probes = await rt.body.blocks(cells).catch(() => [] as BlockProbe[]);
    const at = new Map(probes.map((b) => [`${b.x},${b.y},${b.z}`, b]));
    const get = (p: Pos) => at.get(`${p.x},${p.y},${p.z}`);
    const solid = (p: Pos) => !!get(p)?.loaded && !get(p)!.air && (get(p)!.height ?? 1) > 0 && !FLOOR_BAD.test(get(p)!.id ?? "");
    const clear = (p: Pos) => !!get(p)?.loaded && (get(p)!.air || (get(p)!.height ?? 1) === 0) && !FLOOR_BAD.test(get(p)!.id ?? "");
    if (!solid({ x: floor.x, y: floor.y - 1, z: floor.z })) return false;
    for (let y = floor.y; y <= top + 1; y++) if (!clear({ x: floor.x, y, z: floor.z })) return false;
    if (probes.some((b) => FLOOR_BAD.test(b.id ?? ""))) return false;
    const side = sides
      .filter((c) => solid({ ...c, y: top - 1 }) && clear(c) && clear({ ...c, y: top + 1 }))
      .sort((a, b) => horizontalDistance(a, me) - horizontalDistance(b, me))[0];
    if (!side) return false;
    const stand = { x: side.x + 0.5, y: side.y, z: side.z + 0.5 };
    if (horizontalDistance(stand, me) > 1.5 || Math.abs(me.y - top) > 0.6) {
      const box = timeBoxed(ctx, STEP_MS);
      try {
        await travel(rt, box.sub, stand, { reach: 1.2, minHealth });
      } catch (err) {
        if (!(err instanceof JobCancelled && box.timedOut()) && (!(err instanceof JobFailure) || err.message.startsWith("stopped"))) throw err;
        await rt.body.navStop().catch(() => undefined);
        return false;
      } finally {
        box.done();
      }
    }
    // The last steps onto the cell beside the edge, sneaking (no step over it yet).
    for (let i = 0; i < 8; i++) {
      const s = await rt.body.self();
      const d = horizontalDistance(stand, s);
      if (d <= 0.2) break;
      await rt.body.lookAt({ x: stand.x, y: s.y + 1.62, z: stand.z }).catch(() => undefined);
      try {
        await rt.body.setMovement({ forward: true, sneak: true });
        await ctx.sleep(Math.min(400, Math.max(60, d * 600)));
      } finally {
        await rt.body.stopMovement().catch(() => undefined);
      }
    }
    const before = await rt.body.self();
    if (horizontalDistance(stand, before) > 0.6 || Math.abs(before.y - top) > 0.6) return false;
    const mid = { x: floor.x + 0.5, y: top + 1.62, z: floor.z + 0.5 };
    await rt.body.lookAt(mid).catch(() => undefined);
    try {
      for (let i = 0; i < 12; i++) {
        await rt.body.setMovement({ forward: true });
        await ctx.sleep(150);
        if ((await rt.body.self()).y < top - 0.5) break;
      }
    } finally {
      await rt.body.stopMovement().catch(() => undefined);
    }
    let after = await rt.body.self();
    for (let i = 0; i < 15 && after.y > floor.y + 0.5; i++) {
      await ctx.sleep(200);
      after = await rt.body.self();
    }
    const down = Math.abs(after.y - floor.y) <= 1.2;
    ctx.log(down
      ? `stepped off the edge into the drop at ${fmtPos({ x: floor.x, y: top, z: floor.z })}, ${depth} blocks down to ${fmtPos(floor)} (health ${before.health.toFixed(0)} → ${after.health.toFixed(0)}), and on from there`
      : `stepping off into the drop at ${fmtPos({ x: floor.x, y: top, z: floor.z })} did not take the player down (now at ${fmtPos(feetOf(after))})`);
    return down;
  };

  const offTheEdge = async (edge: Pos): Promise<void> => {
    const here = await rt.body.self();
    const k = awaySide(here, { x: edge.x + 0.5, y: edge.y, z: edge.z + 0.5 });
    const back = { x: Math.floor(here.x) + DIRS[k]!.x * 2 + 0.5, y: Math.floor(here.y), z: Math.floor(here.z) + DIRS[k]!.z * 2 + 0.5 };
    try {
      await rt.body.pathTo(back, { reachRadius: 0.5, timeoutSeconds: 8, allowDig: false, allowPillar: false, allowSwim: false });
      await waitNav(8000);
    } catch {
      // stays where it is
    }
    await rt.body.navStop().catch(() => undefined);
    ctx.log(`off the edge of the drop at ${fmtPos(edge)}: back ${DIRS[k]!.name} to ${fmtPos(feetOf(await rt.body.self()))}`);
  };
  /** True when going from `from` toward `to` heads at a drop's edge found close by (within 60 degrees of it). */
  const towardEdge = (from: Pos, to: Pos, spots: Pos[] = edges, near = DROP_NEAR): Pos | undefined => {
    const vx = to.x - from.x;
    const vz = to.z - from.z;
    const len = Math.hypot(vx, vz) || 1;
    return spots.find((e) => {
      const ex = e.x + 0.5 - from.x;
      const ez = e.z + 0.5 - from.z;
      const d = Math.hypot(ex, ez);
      return d <= near && (d < 0.5 || (vx * ex + vz * ez) / (len * d) > 0.5);
    });
  };
  const waitNav = async (ms: number): Promise<void> => {
    const end = Date.now() + ms;
    while (Date.now() < end && (await rt.body.navStatus().catch(() => ({ active: false }))).active) await new Promise((r) => setTimeout(r, 200));
  };

  const lowStop = (low: { health: number; at: Pos }): JobFailure =>
    new JobFailure(`stopped for safety: health ${low.health.toFixed(0)} (limit ${minHealth}), hurt on the way at ${fmtPos(low.at)} — retreat, eat or heal first, then run it again (it goes on from here)`);

  /** Drops where a crossing failed (not tried again close by). */
  const crossTried: Pos[] = [];
  /** Over or down a drop by gapCrossing, toward `o.toward`; true when it got over (the walk goes on from there). */
  const crossOver = async (o: Omit<CrossGapInput, "maxSeconds" | "minHealth" | "allowBridge">): Promise<boolean> => {
    const before = await rt.body.self();
    const box = timeBoxed(ctx, CROSS_MS + 10_000);
    let r: CrossGapResult;
    try {
      r = await gapCrossing.cross!(rt, box.sub, { ...o, allowBridge: GAP_BRIDGE, maxSeconds: CROSS_MS / 1000, minHealth });
    } catch (err) {
      if (err instanceof JobCancelled && box.timedOut() && !ctx.signal.aborted) {
        await rt.body.navStop().catch(() => undefined);
        r = { ok: false, at: feetOf(await rt.body.self()), how: "none", why: `took over ${CROSS_MS / 1000} s` };
      } else if (err instanceof JobFailure && !err.message.startsWith("stopped")) {
        r = { ok: false, at: feetOf(await rt.body.self()), how: "none", why: err.message.slice(0, 100) };
      } else throw err;
    } finally {
      box.done();
    }
    const after = await rt.body.self();
    walked += Math.round(horizontalDistance(before, after));
    if (r.ok) {
      ctx.log(`over the drop at ${fmtPos(o.edge)} ${r.how === "bridge" ? "by a bridge" : r.how === "down" ? "down a dug column" : ""} toward ${fmtPos(o.toward)}: at ${fmtPos(feetOf(after))}${r.why ? ` (${r.why})` : ""}`);
      return true;
    }
    crossTried.push(o.edge);
    ctx.log(`no way over the drop at ${fmtPos(o.edge)} toward ${fmtPos(o.toward)}: ${r.why}`);
    return false;
  };

  /** A walk of one step toward `to` (its y a guess): travel, else a straight tunnel the dominant way. */
  /**
   * `cross`: a place worth crossing a drop for (a forest seen past it, or the only way on from here): where the tunnel
   * stops at a drop's edge, gapCrossing goes over or down it toward there. PA9, PA11 (2027-01-01): forests seen 100
   * blocks east (123 -74, 159 -33, 167 -29) past drops of 17-20 to the lava sea; the searches turned away and walked
   * 380 blocks to the south-west forest (38 and 26 minutes to it).
   */
  const stepToward = async (to: Pos, awayFrom?: Pos, cross?: Pos): Promise<boolean> => {
    const before = await rt.body.self();
    const box = timeBoxed(ctx, STEP_MS);
    // Away from blazes travel walks on whatever the health (it would stop among them otherwise). Hurt and no farther
    // from them: given up, not stood under their fire (E1 12-30 14:48: a step away blocked by a drop, 20 to 4.8).
    let hurt: { health: number; at: Pos } | undefined;
    // The forest search, not walking away from blazes: hurt to minHealth or under on the step, it stops there (FX4
    // 12-31: hit by zombified piglins on the walk, 17.9 to dead in 30 s, and the walk went on).
    let low: { health: number; at: Pos } | undefined;
    const stopLow = !fortress && !awayFrom;
    let watching = !!awayFrom || stopLow;
    const watch = (async () => {
      const gap0 = awayFrom ? horizontalDistance(before, awayFrom) : 0;
      while (watching) {
        await new Promise((r) => setTimeout(r, 1000));
        if (!watching) break;
        const s = await rt.body.self().catch(() => undefined);
        if (s && stopLow && s.health <= minHealth && s.health < before.health) {
          low = { health: s.health, at: feetOf(s) };
          box.cut();
          break;
        }
        if (s && awayFrom && s.health < AWAY_HURT && s.health < before.health - 2 && horizontalDistance(s, awayFrom!) < gap0 + 4) {
          hurt = { health: s.health, at: feetOf(s) };
          box.cut();
          break;
        }
      }
    })();
    try {
      // At the height it is at (within LEVEL_MIN-LEVEL_MAX), not the map's guess of the ground there: P7 12-29 had
      // travel dig straight down toward a lower guess where it found no path, and died in lava at y 23.
      const at = { x: to.x, y: Math.max(LEVEL_MIN, Math.min(LEVEL_MAX, Math.floor(before.y))), z: to.z };
      await travel(rt, box.sub, at, { reach: 4, minHealth, ...(awayFrom ? { awayFrom } : {}) });
      walked += Math.round(horizontalDistance(before, await rt.body.self()));
      if (low) throw lowStop(low);
      return true;
    } catch (err) {
      if (low && !ctx.signal.aborted) {
        await rt.body.navStop().catch(() => undefined);
        throw err instanceof JobFailure && err.message.startsWith("stopped for safety") ? err : lowStop(low);
      }
      if (err instanceof JobCancelled && hurt && !ctx.signal.aborted) {
        await rt.body.navStop().catch(() => undefined);
        throw new JobFailure(`stopped: health ${hurt.health.toFixed(0)} under blaze fire with no way away from them at ${fmtPos(hurt.at)} — blaze_stand right here walls you in (eat inside it), or go back the way you came; then go round them, ${AVOID_R} blocks or more off`);
      }
      if (err instanceof JobCancelled && box.timedOut()) {
        await rt.body.navStop().catch(() => undefined);
        const now = await rt.body.self();
        ctx.log(`no walk to ${fmtPos(to)}: still ${Math.round(horizontalDistance(now, to))} blocks off after ${STEP_MS / 1000} s`);
      } else if (err instanceof JobFailure && BLAZE_CROWD_STOP.test(err.message) && !fortress) {
        // Walked into another spawner's blazes on the way (P4 12-29: three find_warped_forest runs stopped so by a
        // spawner on the way north): the next turn of the loop leads away from them.
        if (state) {
          state.leg++;
          save();
        }
        ctx.log(`${err.message.split(" — ")[0]}: away from them, then on along the next arm`);
        walked += Math.round(horizontalDistance(before, await rt.body.self()));
        return true;
      } else {
        if (!(err instanceof JobFailure) || err.message.startsWith("stopped")) throw err;
        ctx.log(`no walk to ${fmtPos(to)}: ${err.message.slice(0, 100)}`);
      }
    } finally {
      box.done();
      watching = false;
      await watch;
    }
    const here = await rt.body.self();
    walked += Math.round(horizontalDistance(before, here));
    const dx = to.x - here.x;
    const dz = to.z - here.z;
    // A diagonal step (the forest search's eight ways) digs half its length along one axis, the other the next time.
    const [ax, az] = [Math.abs(dx), Math.abs(dz)];
    const diagonal = Math.min(ax, az) > 0.4 * Math.max(ax, az);
    const alongX = diagonal ? diagTurn++ % 2 === 0 : ax >= az;
    const direction = alongX ? (dx > 0 ? "east" : "west") : dz > 0 ? "south" : "north";
    const length = Math.max(4, Math.min(diagonal ? STEP / 2 : STEP, Math.round(alongX ? ax : az)));
    try {
      const said = await digTunnel(rt, ctx, { direction, length, maxSeconds: 150, minHealth });
      const n = Number(/(\d+) blocks of tunnel/.exec(said)?.[1] ?? 0);
      tunnelled += n;
      walked += n;
      ctx.log(`dug ${direction}: ${said.slice(0, 120)}`);
      return n > 0;
    } catch (err) {
      if (!(err instanceof JobFailure) || /^stopped for safety/.test(err.message)) throw err;
      const n = Number(/(\d+) blocks of tunnel/.exec(err.message)?.[1] ?? 0);
      tunnelled += n;
      walked += n;
      ctx.log(`the tunnel ${direction} stopped: ${err.message.slice(0, 120)}`);
      const drop = DROP_AHEAD.exec(err.message);
      if (drop && (drop[4] === undefined || Number(drop[4]) >= DROP_DEEP)) {
        const edge = { x: Number(drop[1]), y: Number(drop[2]), z: Number(drop[3]) };
        edges.push(edge);
        const fl = DROP_FLOOR.exec(err.message);
        if (fl && !FLOOR_BAD.test(fl[2]!) && Number(fl[4]) + 1 >= CLIMB_BELOW) floors.push({ x: Number(fl[3]), y: Number(fl[4]) + 1, z: Number(fl[5]), top: edge.y + 1 });
        const lava = !fl || FLOOR_BAD.test(fl[2]!);
        const floor = fl && !lava ? { x: Number(fl[3]), y: Number(fl[4]), z: Number(fl[5]) } : undefined;
        if (cross && gapCrossing.cross && !crossTried.some((c) => horizontalDistance(c, edge) < CROSS_TRIED_R)) {
          const r = await crossOver({ edge, floor, toward: cross, lava, direction: direction as CrossGapInput["direction"] });
          if (r) return true;
        }
        await offTheEdge(edge);
      }
      return n > 0;
    }
  };

  /**
   * Back over LEVEL_MIN when the walk went down toward the lava sea: up where it stands, else (open air above: dig_up
   * climbs nothing there) back to the last spot of `st`'s trail at a safe height, with the low spot marked bad so the
   * search does not head there again. E3 and PA6/PA7 (2027-01-01) walked down to the lava sea's shore (y 31 to 35)
   * and stood there for 5 minutes and more: "climbing to y 45 first" climbed 0 blocks, and every walk up found no route.
   */
  const keepLevel = async (st?: SearchState): Promise<void> => {
    const s = await rt.body.self();
    if (s.y >= CLIMB_BELOW) return;
    ctx.log(`at y ${Math.floor(s.y)}, near the lava sea (y 31): climbing to y ${LEVEL_MIN} first`);
    try {
      await digUp(rt, ctx, { maxBlocks: LEVEL_MIN - Math.floor(s.y), minHealth });
    } catch (err) {
      if (!(err instanceof JobFailure) || /^stopped for safety/.test(err.message)) throw err;
      ctx.log(`could not climb: ${err.message.slice(0, 100)}`);
    }
    const now = feetOf(await rt.body.self());
    if (now.y >= CLIMB_BELOW || !st) return;
    st.bad = [...(st.bad ?? []).filter((b) => horizontalDistance(b, now) >= 16), now].slice(-40);
    const back = [...(st.trail ?? [])].reverse().find((t) => t.y >= CLIMB_BELOW + 4 && horizontalDistance(t, now) >= 8 && horizontalDistance(t, now) <= 160);
    if (!back) {
      save();
      return;
    }
    ctx.log(`still at y ${now.y} by the lava sea: back to ${fmtPos(back)}, where it looked from before at a safe height, and on from there (this low spot marked to keep away from)`);
    const box = timeBoxed(ctx, 2 * STEP_MS);
    try {
      await travel(rt, box.sub, back, { reach: 4, minHealth });
      st.heading = undefined;
      st.last = feetOf(await rt.body.self());
    } catch (err) {
      if (!(err instanceof JobCancelled && box.timedOut()) && (!(err instanceof JobFailure) || err.message.startsWith("stopped"))) throw err;
      await rt.body.navStop().catch(() => undefined);
      ctx.log(`no way back up to ${fmtPos(back)}: ${err instanceof Error ? err.message.slice(0, 100) : String(err)}`);
    } finally {
      box.done();
    }
    save();
  };

  /** Under the blazes: climb to their height first (climbToBlazes), so that blaze_stand's pocket is level with them. */
  const upToBlazes = async (): Promise<string> => {
    const up = await climbToBlazes(rt, ctx, minHealth);
    return up > 0 ? ` Climbed ${up} blocks to the blazes' height (now at ${fmtPos(feetOf(await rt.body.self()))}).` : "";
  };

  const endermenNote = () => {
    if (!endermenSeen.size) return "";
    const at = [...endermenSeen.values()].slice(0, 3).map(fmtPos).join(", ");
    return ` Endermen seen on the way: ${endermenSeen.size} (${at}${endermenSeen.size > 3 ? ", ..." : ""}).`;
  };

  /** Blazes seen in this world: by this search, the fortress search and blaze_stand's spawner. */
  const blazeSpots = (): Pos[] => {
    const out: Pos[] = [...(state?.blazeSpots ?? []), ...blazesSeen];
    try {
      out.push(...(rt.kv.get<SearchState>(world, KEY("fortress"))?.blazeSpots ?? []));
      const cage = rt.kv.get<Pos>(world, SPAWNER_KEY);
      if (cage) out.push(cage);
    } catch {
      // no memory database
    }
    return out;
  };

  /** Endermen close by (as the searches' stop counts them), for the walk back to where they were seen. */
  const endermenClose = async (): Promise<number> => {
    const me = await rt.body.self();
    const mobs = await rt.body.entities(ENDERMEN_NEAR, ["hostile"]).catch(() => [] as NearbyEntity[]);
    return mobs.filter((m) => /enderman$/.test(m.type) && horizontalDistance(m, me) <= ENDERMEN_NEAR && Math.abs(m.y - me.y) <= ENDERMEN_DY).length;
  };
  /** The job's answer on finding endermen where they were seen before. */
  const endermenBack = async (n: number, spot: Pos): Promise<string> => {
    const here = feetOf(await rt.body.self());
    if (state) {
      state.endermenAt = here;
      save();
    }
    return `${n} enderm${n > 1 ? "en" : "an"} within ${ENDERMEN_NEAR} blocks at ${fmtPos(here)}, back where they were seen before (${fmtPos(spot)}): fight them here on open ground (fight with types ["enderman"]), then run find_warped_forest again if you still need pearls. ${tally()}.`;
  };
  /**
   * Walks back toward the forest found before (or where endermen were seen), STEP at a time, round the blazes seen;
   * stops where a look shows the forest, or (endermen) where endermen are close by: the job's answer then.
   */
  const backTo = async (goal: Pos, what: "forest" | "endermen"): Promise<string | undefined> => {
    const forest = goal;
    const name = what === "forest" ? "the warped forest" : "where endermen were seen";
    let route = detourRoute(feetOf(await rt.body.self()), forest, blazeSpots());
    const by = route.length > 1 ? `, round the blazes seen, by ${route.slice(0, -1).map(fmtPos).join(", ")}` : "";
    ctx.log(`back to ${what === "forest" ? "the warped forest found before" : "where endermen were seen"} at ${fmtPos(forest)}: ${Math.round(horizontalDistance(forest, self0))} blocks${by}`);
    let stuck = 0;
    while (route.length) {
      ctx.checkpoint();
      await guard.check();
      await vitals(rt, minHealth);
      if (Date.now() > deadline) return undefined;
      const seen = await look();
      if (seen.some((s) => s.kind === "block" || s.kind === "biome")) return undefined;
      if (what === "endermen") {
        const n = await endermenClose();
        if (n > 0) return endermenBack(n, forest);
      }
      const me = await rt.body.self();
      const wp = route[0]!;
      if (horizontalDistance(me, wp) <= 12) {
        route.shift();
        continue;
      }
      const crowd = await blazeCrowd();
      if (crowd && horizontalDistance(crowd, me) < BLAZES_NEAR) {
        // New blazes on the way: away from them, then a way round them as well.
        blazesSeen.push(crowd);
        const d0 = Math.max(1, horizontalDistance(me, crowd));
        const away = { x: Math.floor(me.x + ((me.x - crowd.x) / d0) * STEP), y: Math.floor(me.y), z: Math.floor(me.z + ((me.z - crowd.z) / d0) * STEP) };
        ctx.log(`blazes about (round ${fmtPos(crowd)}) on the way back: ${STEP} blocks away from them, then round them`);
        await stepToward(away, crowd);
        route = detourRoute(feetOf(await rt.body.self()), forest, blazeSpots());
        continue;
      }
      const k = Math.min(1, STEP / Math.max(1, horizontalDistance(me, wp)));
      const to = { x: Math.floor(me.x + (wp.x - me.x) * k), y: Math.floor(me.y), z: Math.floor(me.z + (wp.z - me.z) * k) };
      ctx.progress(`back to ${name} at ${fmtPos(forest)}: to ${fmtPos(to)} (${tally()})`);
      if (await stepToward(to, undefined, what === "forest" ? forest : undefined)) stuck = 0;
      else if (++stuck >= 3) {
        ctx.log(`no way on toward ${name} at ${fmtPos(forest)} from ${fmtPos(feetOf(await rt.body.self()))}: searching from here`);
        return undefined;
      }
    }
    if (what === "endermen") {
      const n = await endermenClose();
      if (n > 0) return endermenBack(n, forest);
      ctx.log(`no endermen where they were seen at ${fmtPos(forest)} now: searching from here`);
    }
    return undefined;
  };

  /** Found the forest's ground: walk onto open warped nylium there. */
  const ontoForest = async (first: Pos): Promise<string | undefined> => {
    let goal = first;
    for (let tries = 0; tries < 3; tries++) {
      ctx.progress(`to the warped forest at ${fmtPos(goal)}`);
      // A forest seen far off is walked to in steps at the search's height (y 45-85), not by one travel that follows the
      // map's ground: FY3 12-31 saw one 120 blocks off over a lava valley, and that travel went down to y 36 and into
      // the lava sea. Within a step, one travel to it.
      const far = horizontalDistance(await rt.body.self(), goal) > STEP;
      let inSteps = far;
      if (far) ctx.log(`the forest at ${fmtPos(goal)} is ${Math.round(horizontalDistance(await rt.body.self(), goal))} blocks off: there in steps at the search's height`);
      else {
        const box = timeBoxed(ctx, 2 * STEP_MS);
        try {
          await travel(rt, box.sub, { ...goal, y: goal.y + 1 }, { reach: 4, minHealth, surface: true });
          box.done();
        } catch (err) {
          box.done();
          if (err instanceof JobCancelled && box.timedOut()) {
            await rt.body.navStop().catch(() => undefined);
            err = new JobFailure(`the walk took over ${(2 * STEP_MS) / 1000} s`);
          }
          if (!(err instanceof JobFailure) || err.message.startsWith("stopped")) throw err;
          ctx.log(`no walk to the forest at ${fmtPos(goal)}: ${err.message.slice(0, 100)}; on in steps, digging where it must`);
          inSteps = true;
        }
      }
      if (inSteps) {
        // As on the search: steps of STEP blocks, a straight tunnel where travel finds no way (P2 12-29: "no path"
        // 47 blocks short of the forest it had seen, and the job gave up there).
        for (let k = 0; k < 12; k++) {
          await keepLevel();
          const from = await rt.body.self();
          const d = horizontalDistance(from, goal);
          if (d <= 6) break;
          const f = Math.min(1, STEP / d);
          const to = { x: Math.floor(from.x + (goal.x - from.x) * f), y: goal.y + 1, z: Math.floor(from.z + (goal.z - from.z) * f) };
          if (!(await stepToward(to, undefined, goal))) break;
        }
        // The last bit down onto the forest's ground (it may lie under the search's height), once near it.
        const near = await rt.body.self();
        if (horizontalDistance(near, goal) <= STEP && horizontalDistance(near, goal) > 6) {
          const box = timeBoxed(ctx, STEP_MS);
          try {
            await travel(rt, box.sub, { ...goal, y: goal.y + 1 }, { reach: 4, minHealth });
          } catch (err) {
            if (!(err instanceof JobCancelled && box.timedOut()) && (!(err instanceof JobFailure) || err.message.startsWith("stopped"))) throw err;
            await rt.body.navStop().catch(() => undefined);
          } finally {
            box.done();
          }
        }
      }
      const me = await rt.body.self();
      const { scan } = await rt.observe({ radius: 2, find: ["minecraft:warped_nylium"], findLimit: 48 });
      // Nylium with two open blocks over it, nearest first: ground to stand and fight on.
      const nylium = (scan.found ?? []).filter((f) => f.exposed !== false).sort((a, b) => horizontalDistance(a, me) - horizontalDistance(b, me));
      const tops = nylium.slice(0, 24).flatMap((n) => [{ x: n.x, y: n.y + 1, z: n.z }, { x: n.x, y: n.y + 2, z: n.z }]);
      const probes = tops.length ? await rt.body.blocks(tops).catch(() => []) : [];
      const open = (p: Pos) => probes.find((b) => b.x === p.x && b.y === p.y && b.z === p.z)?.air === true;
      const stand = nylium.slice(0, 24).find((n) => open({ x: n.x, y: n.y + 1, z: n.z }) && open({ x: n.x, y: n.y + 2, z: n.z }));
      const under = await rt.body.blocks([{ ...feetOf(me), y: feetOf(me).y - 1 }]).catch(() => []);
      if (/warped_nylium/.test(under[0]?.id ?? "")) return fmtPos(feetOf(me));
      if (stand) {
        try {
          await travel(rt, ctx, { x: stand.x, y: stand.y + 1, z: stand.z }, { reach: 1, minHealth });
          return fmtPos(feetOf(await rt.body.self()));
        } catch (err) {
          if (!(err instanceof JobFailure) || err.message.startsWith("stopped")) throw err;
          goal = { x: stand.x, y: stand.y, z: stand.z };
          continue;
        }
      }
      if (horizontalDistance(me, goal) <= 8) {
        // By the forest's blocks with no open nylium to stand on (fungus on a ledge, nylium under its trees): in the
        // forest's biome that is the forest (PA13 2027-01-02: "could not reach the warped forest at 214 53 11 (now at
        // 214 54 13)", and the search walked off again).
        const [cx, cz] = [Math.floor(me.x / 16), Math.floor(me.z / 16)];
        const own = scan.chunks.find((c) => c.cx === cx && c.cz === cz);
        if (own && WARPED_BIOME.test(own.biome ?? "")) return fmtPos(feetOf(me));
        return undefined;
      }
    }
    return undefined;
  };

  /** A spawner the line-of-sight scan shows within 48 blocks, nearest first. */
  const spawnerInSight = async (): Promise<Pos | undefined> => {
    const me = await rt.body.self();
    const scan = await rt.body.scan({ radius: 3, find: ["minecraft:spawner"], findLimit: 8 }).catch(() => undefined);
    const f = (scan?.found ?? []).filter((b) => /spawner$/.test(b.id)).sort((a, b) => horizontalDistance(a, me) - horizontalDistance(b, me))[0];
    if (!f || horizontalDistance(f, me) > 48) return undefined;
    // blaze_stand goes by the cage it is told of first: from a pocket its walls hide it (SA1 12-31 held 2 blocks
    // off this one as "no spawner in sight", then built the next stand by the older estimate 4 blocks away)
    rememberSpawner(rt, world, f);
    return { x: f.x, y: f.y, z: f.z };
  };

  /**
   * Spawners' bearings seen: find the nearest one. With one bearing blaze_stand follows it; with more, two more
   * looks from spots SIDE_LOOK blocks to the side place them (triangulate), the walk goes toward the nearest, and its place
   * is kept for blaze_stand's first bearing.
   */
  const closeIn = async (first: Extract<Sighting, { kind: "spawner" }>): Promise<string> => {
    const start = feetOf(await rt.body.self());
    const list = first.yaws.map((y) => `${y} (${yawCompass(y)})`).join(", ");
    let sp = await spawnerInSight();
    if (sp) return `a spawner in sight at ${fmtPos(sp)} (from ${fmtPos(start)}): the fortress. Run blaze_stand now: it builds a pocket beside it and fights the blazes from there. ${tally()}.`;
    if (first.yaws.length === 1) {
      return `a spawner in the rendered chunks ${first.vertical === "level" ? "" : `${first.vertical} you `}at yaw ${first.yaw} (${yawCompass(first.yaw)}) from ${fmtPos(start)}: the fortress is near. Run blaze_stand now: it walks toward the spawner by its bearing and fights the blazes from a pocket beside it. ${tally()}.`;
    }
    // Among the blazes already (by a spawner the walls hide from sight): no walking about to look, blaze_stand from
    // here (F1 12-29: a find_fortress run from the stand by the cage walked into 12 blazes and was stopped).
    const crowd = await blazeCrowd();
    if (crowd) {
      const up = await upToBlazes();
      return `blazes about you (round ${fmtPos(crowd)}) and ${first.yaws.length} spawners' bearings (${list}) from ${fmtPos(start)}: you are by a spawner.${up} Run blaze_stand now (it finds the spawner, or walls you in open toward the blazes). ${tally()}.`;
    }
    ctx.log(`${first.yaws.length} spawners' bearings from ${fmtPos(start)}: ${list}; looking from two spots to the side to tell the nearest`);
    const views: BearingView[] = [{ at: start, yaws: first.yaws }];
    for (const axis of [{ x: 1, z: 0 }, { x: 0, z: 1 }]) {
      for (const sign of [1, -1]) {
        const to = { x: start.x + axis.x * sign * SIDE_LOOK, y: start.y, z: start.z + axis.z * sign * SIDE_LOOK };
        try {
          await travel(rt, ctx, to, { reach: 3, minHealth, surface: true });
        } catch (err) {
          if (!(err instanceof JobFailure) || err.message.startsWith("stopped")) throw err;
        }
        const at = feetOf(await rt.body.self());
        walked += Math.round(horizontalDistance(start, at));
        if (horizontalDistance(at, start) < 10 || views.some((v) => horizontalDistance(v.at, at) < 10)) continue;
        const { spawners } = await rt.body.spawnerBearings().catch(() => ({ spawners: [] as { yaw: number; vertical: string }[] }));
        if (spawners.length) views.push({ at, yaws: spawners.map((b) => b.yaw) });
        if ((sp = await spawnerInSight())) return `a spawner in sight at ${fmtPos(sp)} (from ${fmtPos(at)}): the fortress. Run blaze_stand now: it builds a pocket beside it and fights the blazes from there. ${tally()}.`;
        break;
      }
    }
    const best = triangulate(views).filter((c) => c.votes >= Math.min(3, views.length))[0];
    if (!best) {
      return `${first.yaws.length} spawners in the rendered chunks at yaws ${list} from ${fmtPos(start)} (their distances could not be told apart): the fortress is near. Run blaze_stand now: it walks toward a spawner by its bearing. ${tally()}.`;
    }
    const me = await rt.body.self();
    const guess = { x: best.x, y: Math.floor(me.y), z: best.z };
    try {
      rt.kv.set(world, SPAWNER_GUESS_KEY, { ...guess, at: Date.now() });
    } catch {
      // no memory database
    }
    ctx.log(`the nearest spawner is at about ${best.x} ${best.z} (${best.distance} blocks off; bearings from ${views.length} spots agree): walking toward it`);
    ctx.progress(`toward the spawner at about ${best.x} ${best.z}`);
    // Right up under it, as a2's hint took C1 (its pocket 1 block off the spawner killed 4 blazes in 154 s): F2 to F4
    // stopped 10 to 14 blocks off and their pockets, 4 to 9 blocks off it, got few blazes and no rod in 10 minutes.
    if (horizontalDistance(me, guess) > 4) {
      try {
        await travel(rt, ctx, guess, { reach: 3, minHealth, surface: true });
      } catch (err) {
        if (!(err instanceof JobFailure) || (err.message.startsWith("stopped") && !BLAZE_CROWD_STOP.test(err.message))) throw err;
        ctx.log(`could not walk all the way: ${err.message.slice(0, 100)}`);
      }
    }
    const now = feetOf(await rt.body.self());
    walked += Math.round(horizontalDistance(me, now));
    if ((sp = await spawnerInSight())) return `a spawner in sight at ${fmtPos(sp)} (now at ${fmtPos(now)}): the fortress. Run blaze_stand now: it builds a pocket beside it and fights the blazes from there. ${tally()}.`;
    const up = await upToBlazes();
    if (up && (sp = await spawnerInSight())) return `a spawner in sight at ${fmtPos(sp)}.${up} Run blaze_stand now: it builds a pocket beside it and fights the blazes from there. ${tally()}.`;
    return `the nearest spawner is at about ${best.x} ${best.z} by its bearings from ${views.length} spots (${first.yaws.length} in the rendered chunks); now at ${fmtPos(now)}, ${Math.round(horizontalDistance(now, guess))} blocks from it.${up} Run blaze_stand now: it follows the bearing toward that spawner first. ${tally()}.`;
  };

  // A forest found before: back there first, round the blazes seen, not a new spiral from the portal (E1 12-30 14:44
  // ran find_warped_forest from the portal with the forest known 360 blocks east and burned in a fortress on the way).
  if (!fortress && state?.forest && horizontalDistance(state.forest, self0) > 24) await backTo(state.forest, "forest");
  else if (!fortress && !state?.forest) {
    // Else where endermen were seen last (by the model's own fight or surroundings too), once per new sighting.
    let memory: EndermenSpots | undefined;
    try {
      memory = rt.kv.get<EndermenSpots>(world, ENDERMEN_KEY);
    } catch {
      // no memory database
    }
    const spot = endermenToGo(memory, self0, maxDistance);
    if (spot && memory) {
      try {
        rt.kv.set(world, ENDERMEN_KEY, { ...memory, went: spot.at });
      } catch {
        // no memory database
      }
      const said = await backTo(spot, "endermen");
      if (said) return said;
    }
  }
  /** The nearest Nether portal the player has seen (its way in), 24 to 200 blocks from `at`. */
  const portalNear = (at: Pos): Pos | undefined => {
    try {
      return rt.memory
        .inBox(world, self0.dimension, at.x - 200, at.x + 200, at.z - 200, at.z + 200)
        .filter((m) => m.pos && /nether_portal$/.test(m.fingerprint ?? ""))
        .map((m) => ({ x: m.pos!.x, y: m.pos!.y, z: m.pos!.z }))
        .filter((p) => horizontalDistance(p, at) >= 24)
        .sort((a, b) => horizontalDistance(a, at) - horizontalDistance(b, at))[0];
    } catch {
      return undefined;
    }
  };

  /**
   * Back along the player's own trail from where it stands, a spot (4 blocks) at a time, to RETRACE_FAR off and over
   * CLIMB_BELOW; true when it got at least 12 blocks back.
   */
  const retrace = async (why: string): Promise<boolean> => {
    let pts: Pos[] = [];
    try {
      pts = rt.trail.points(world).map(([x, y, z]) => ({ x, y, z }));
    } catch {
      return false;
    }
    const me0 = feetOf(await rt.body.self());
    let i = pts.length - 1;
    while (i >= 0 && !(horizontalDistance(pts[i]!, me0) <= 6 && Math.abs(pts[i]!.y - me0.y) <= 4)) i--;
    if (i < 1) return false;
    ctx.log(`${why}: back the way it came from ${fmtPos(me0)}, a spot of its trail at a time`);
    const t0 = Date.now();
    let fails = 0;
    for (let k = i - 1; k >= 0 && Date.now() - t0 < RETRACE_MS; k--) {
      const here = feetOf(await rt.body.self());
      if (horizontalDistance(here, me0) >= RETRACE_FAR && here.y >= CLIMB_BELOW) break;
      const p = pts[k]!;
      if (horizontalDistance(p, here) < 2 && Math.abs(p.y - here.y) < 2) continue;
      const box = timeBoxed(ctx, 20_000);
      try {
        await travel(rt, box.sub, p, { reach: 1.5, minHealth });
        fails = 0;
      } catch (err) {
        if (!(err instanceof JobCancelled && box.timedOut()) && (!(err instanceof JobFailure) || err.message.startsWith("stopped"))) throw err;
        await rt.body.navStop().catch(() => undefined);
        if (++fails >= 3) break;
      } finally {
        box.done();
      }
    }
    const now = feetOf(await rt.body.self());
    const got = horizontalDistance(now, me0) >= 12 || now.y - me0.y >= 4;
    ctx.log(got ? `back along its trail to ${fmtPos(now)} (${Math.round(horizontalDistance(now, me0))} blocks), and on from there` : `could not go back along its trail (now at ${fmtPos(now)})`);
    return got;
  };

  /** Walks to `portal` within PORTAL_BACK_MS; true once there, false (logged) when no way leads there in time. */
  const toPortal = async (portal: Pos, awayFrom?: Pos): Promise<boolean> => {
    const box = timeBoxed(ctx, PORTAL_BACK_MS);
    try {
      await travel(rt, box.sub, portal, { reach: 4, minHealth, ...(awayFrom ? { awayFrom } : {}) });
      return true;
    } catch (err) {
      if (!(err instanceof JobCancelled && box.timedOut()) && (!(err instanceof JobFailure) || err.message.startsWith("stopped"))) throw err;
      await rt.body.navStop().catch(() => undefined);
      ctx.log(`no way back to the portal: ${err instanceof Error ? err.message.slice(0, 100) : String(err)}`);
      return false;
    } finally {
      box.done();
    }
  };

  /** Found the forest (a warped block in sight, or its biome here): onto its nylium, or on past it. */
  const atForest = async (st: SearchState, block?: Extract<Sighting, { kind: "block" }>, biome?: Extract<Sighting, { kind: "biome" }>): Promise<string | undefined> => {
    const goal = (block?.at ?? biome?.at)!;
    ctx.log(block ? `${shortId(block.id)} in sight at ${fmtPos(block.at)}: the warped forest` : `standing in a warped forest (the biome here) at ${fmtPos(goal)}`);
    const pre = await rt.body.self();
    const on = await ontoForest(goal);
    walked += Math.round(horizontalDistance(pre, await rt.body.self()));
    const mobs = (await rt.body.entities(32, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => /enderman$/.test(m.type));
    const near = mobs.length ? ` ${mobs.length} endermen within 32 blocks.` : "";
    if (on) {
      st.forest = feetOf(await rt.body.self());
      save();
      return `in the warped forest, on warped nylium at ${on}.${near} Fight the endermen here in the open (fight with types ["enderman"]). ${tally()}.${endermenNote()}`;
    }
    // Not reached (P2 12-29: fungus seen across the lava sea, the walk stopped 47 blocks short and the model went
    // round by hand into the lava twice): pass that part over and search on.
    st.unreachable = [...(st.unreachable ?? []), goal].slice(-20);
    save();
    ctx.log(`could not reach the warped forest at ${fmtPos(goal)} (now at ${fmtPos(feetOf(await rt.body.self()))}): searching on for another way or another forest`);
    if (Date.now() > deadline) throw new JobFailure(`time limit reached: the warped forest at ${fmtPos(goal)} could not be reached and no other was seen: ${tally()}. Run find_warped_forest again: it searches on and passes that part over.${endermenNote()}`);
    if (near) return `the warped forest at ${fmtPos(goal)} could not be reached, but${near} Fight them here on open ground, or run find_warped_forest again to search on (it passes that part over). ${tally()}.${endermenNote()}`;
    return undefined;
  };

  /**
   * The forest search's walk: a look every STEP blocks, then a step the way chooseHeading picks (away from where it has
   * looked, out of and away from soul sand valleys, basalt deltas and crimson forests, round blazes and drops), or
   * toward endermen heard within 64 blocks.
   */
  const forestWalk = async (st: SearchState): Promise<string> => {
    st.trail ??= [];
    st.bad ??= [];
    // Ways blocked are this run's own: kept from an earlier run they had the next one give up at once, every way
    // blocked with 0 blocks walked (FX1 12-31 13:37-13:56: seven runs in a row, 20 minutes).
    st.blocked = [];
    st.heading ??= st.first * 2;
    /** The last spot stood on outside a bad biome (a walk out of one leans back toward it). */
    let outside: Pos | undefined;
    let chaseLeft = 0;
    let deaf = 0;
    let boxed = 0;
    let wentBack = false;
    let retraced = 0;
    let said = "";
    for (;;) {
      ctx.checkpoint();
      await guard.check();
      await vitals(rt, minHealth);
      const seen = await look();
      const me = feetOf(await rt.body.self());
      const lastLook = st.trail[st.trail.length - 1];
      if (!lastLook || horizontalDistance(lastLook, me) >= 12) st.trail = [...st.trail, me].slice(-96);

      const block = seen.find((s) => s.kind === "block") as Extract<Sighting, { kind: "block" }> | undefined;
      const biome = seen.find((s) => s.kind === "biome") as Extract<Sighting, { kind: "biome" }> | undefined;
      if (block || biome) {
        const done = await atForest(st, block, biome);
        if (done) return done;
        continue;
      }
      const endermen = seen.find((s) => s.kind === "endermen") as Extract<Sighting, { kind: "endermen" }> | undefined;
      if (endermen) {
        st.endermenAt = endermen.at;
        save();
        return `${endermen.count} enderm${endermen.count > 1 ? "en" : "an"} within ${ENDERMEN_NEAR} blocks at ${fmtPos(endermen.at)} (no warped forest in sight yet): fight ${endermen.count > 1 ? "them" : "it"} here on open ground (fight with types ["enderman"]), then run find_warped_forest again if you still need pearls (it does not stop for endermen near here again). ${tally()}.`;
      }
      const bad = seen.find((s) => s.kind === "bad") as Extract<Sighting, { kind: "bad" }> | undefined;
      if (bad) {
        if (!st.bad.some((b) => horizontalDistance(b, me) < 16)) st.bad = [...st.bad, me].slice(-40);
        if (BASALT_BIOME.test(bad.biome)) st.basalt = [...(st.basalt ?? []).filter((b) => horizontalDistance(b, me) >= 16), me].slice(-20);
      } else outside = me;
      st.last = me;
      save();

      if (Date.now() > deadline) {
        throw new JobFailure(`time limit reached, no warped forest seen yet: ${tally()}, now at ${fmtPos(me)}, ${Math.round(horizontalDistance(st.origin, me))} blocks from where the search started (${fmtPos(st.origin)}). Run find_warped_forest again: it goes on from here, away from where it has looked.${endermenNote()}`);
      }
      await keepLevel(st);
      const from = feetOf(await rt.body.self());
      const crowd = await blazeCrowd();
      let to: Pos;
      let h: number;
      let why: string;
      if (crowd && horizontalDistance(crowd, from) < BLAZES_NEAR) {
        // Out of the blazes' reach first, straight away from them (travel does not stop for them on the way out).
        const d0 = Math.max(1, horizontalDistance(from, crowd));
        to = { x: Math.floor(from.x + ((from.x - crowd.x) / d0) * STEP), y: from.y, z: Math.floor(from.z + ((from.z - crowd.z) / d0) * STEP) };
        h = headingOf(from, to);
        why = `away from the blazes round ${fmtPos(crowd)}`;
      } else {
        // Out of a bad biome toward where the walk last stood outside one, not to the portal in memory: from the fortress
        // in a soul sand valley that sent PA8, PA9 and E3 (2027-01-01) west past the portal into the basalt deltas and
        // ledges for 20 minutes, while the forests were north and north-east (no memory, PA3 and PA4: 28 and 33 min).
        // Else, a ledge's way given up: toward the other side (PA10, PA15B 2027-01-02).
        if (st.away && horizontalDistance(st.away, from) <= AWAY_NEAR) {
          ctx.log(`on the other side at ${fmtPos(from)} (${fmtPos(st.away)}): on with the search from here`);
          st.away = undefined;
        }
        const toward = bad ? outside : st.away;
        const shun = (st.ledges ?? []).filter((l) => l.n >= LEDGE_GIVE_UP);
        const pick = chooseHeading({ here: from, origin: st.origin, heading: st.heading, trail: st.trail, bad: st.bad, blocked: st.blocked, blazes: blazeSpots(), edges, maxDistance, toward, shun });
        h = pick.h;
        why = bad ? `out of the ${bad.biome}${toward ? `, back toward ${fmtPos(toward)}` : ""}` : toward ? `toward the other side, ${fmtPos(toward)}, a ledge's way given up` : "away from where it has looked";
        // Not toward endermen heard from inside a soul sand valley or where blazes were seen (a fortress): PA15
        // (2027-01-02) followed one heard round 47 50 27 from the fortress's valley and was slain by a wither skeleton
        // at 70 53 38, 2 minutes in.
        const heardNow = deaf > 0 || bad ? undefined : (seen.find((s) => s.kind === "heard") as Extract<Sighting, { kind: "heard" }> | undefined);
        const heard = heardNow && !blazeSpots().some((b) => horizontalDistance(b, heardNow.at) < AVOID_R) ? heardNow : undefined;
        if (deaf > 0) deaf--;
        if (heard) {
          if (!chasing) {
            chasing = true;
            chaseLeft = CHASE_STEPS;
          }
          const hh = headingOf(from, heard.at);
          if (chaseLeft-- <= 0) {
            // Walked toward them for a while and never got close (across lava, below a ledge): its own way again.
            chasing = false;
            deaf = 3;
            ctx.log(`endermen heard round ${fmtPos(heard.at)} but not reached: on with the search`);
          } else if (pick.scores[hh]! > -500) {
            h = hh;
            why = `toward ${heard.count} enderm${heard.count > 1 ? "en" : "an"} heard round ${fmtPos(heard.at)}, ${heard.nearest} blocks off`;
          }
        } else chasing = false;
        if (pick.scores[h]! <= -500) {
          // Every way from here is blocked or out of bounds.
          if (boxed === 0) {
            // Boxed in again where it was boxed in before: that way given up, back the way it came, and on toward the
            // other side (PA10, PA15B 2027-01-02: back at the ledge at -49 53 -23 from run to run).
            const ledge = noteLedge(st, from);
            if (ledge.n >= LEDGE_GIVE_UP) {
              st.away = otherSide(st.origin, ledge, st.heading);
              ctx.log(`every way from ${fmtPos(from)} is blocked, time ${ledge.n} round ${fmtPos(ledge)}: that way given up, the search on toward the other side, ${fmtPos(st.away)}`);
              save();
              if (retraced < RETRACE_PER_JOB) {
                retraced++;
                if (await retrace(`given up round ${fmtPos(ledge)}`)) {
                  st.heading = undefined;
                  st.last = feetOf(await rt.body.self());
                  save();
                  continue;
                }
              }
            }
          }
          if (boxed >= 2 && retraced < RETRACE_PER_JOB && !(st.bad ?? []).some((b) => horizontalDistance(b, from) < 8)) {
            retraced++;
            st.bad = [...(st.bad ?? []), { ...from }].slice(-40);
            if (await retrace(`every way from ${fmtPos(from)} is blocked`)) {
              st.heading = undefined;
              st.last = feetOf(await rt.body.self());
              boxed = 0;
              save();
              continue;
            }
          }
          if (++boxed > 5) {
            // The second time with no way on, and no portal walk yet in this run: back to the player's own portal (open
            // ground it came in by) and on from there. Round a fortress lava and ledges cut the ways (PA1, PA2
            // 2027-01-01: 9 and 10 minutes of the model's own scripts on such ledges); from the portal PP2 found a
            // forest in 24 minutes.
            st.noWayOn = (st.noWayOn ?? 0) + 1;
            const portal = !wentBack && st.noWayOn >= NO_WAY_ON_BACK ? portalNear(from) : undefined;
            if (portal) {
              wentBack = true;
              ctx.log(`no way on from ${fmtPos(from)} (${st.noWayOn} times): back to the portal at ${fmtPos(portal)}, and the search on from there`);
              if (await toPortal(portal)) {
                st.noWayOn = 0;
                st.heading = undefined;
                st.blocked = [];
                st.last = feetOf(await rt.body.self());
                boxed = 0;
                save();
                continue;
              }
            }
            save();
            throw new JobFailure(`no way on from ${fmtPos(from)}: every way is blocked or more than ${maxDistance} blocks from where the search started (${fmtPos(st.origin)}): ${tally()}.${endermenNote()} Fight endermen where you saw them, or travel_to another part of the Nether and run find_warped_forest again.`);
          }
          st.blocked = st.blocked.filter((b) => Math.hypot(b.x - from.x, b.z - from.z) > 12);
          // On a ledge with a solid floor below a drop close by: down to it (travel digs a staircase if it must).
          const floor = floors
            .filter((f) => f.y < from.y - 1 && horizontalDistance(f, from) <= FLOOR_NEAR && !floorsTried.has(`${f.x},${f.y},${f.z}`))
            .sort((a, b) => horizontalDistance(a, from) - horizontalDistance(b, from))[0];
          if (floor) {
            floorsTried.add(`${floor.x},${floor.y},${floor.z}`);
            ctx.log(`every way from ${fmtPos(from)} is blocked: down to the floor of the drop at ${fmtPos(floor)}, ${from.y - floor.y} blocks down, and on from there`);
            const box = timeBoxed(ctx, 2 * STEP_MS);
            try {
              await travel(rt, box.sub, floor, { reach: 2, minHealth });
            } catch (err) {
              if (!(err instanceof JobCancelled && box.timedOut()) && (!(err instanceof JobFailure) || err.message.startsWith("stopped"))) throw err;
              await rt.body.navStop().catch(() => undefined);
              ctx.log(`no way down to ${fmtPos(floor)}: ${err instanceof Error ? err.message.slice(0, 100) : String(err)}`);
            } finally {
              box.done();
            }
            // No walk down: step off the edge into it when it is shallow enough and the floor safe.
            if (floor.top !== undefined && horizontalDistance(await rt.body.self(), floor) > 2) await jumpDown(floor, floor.top);
            st.heading = undefined;
            continue;
          }
          // No floor to go down to (or none reached): over a drop found close by, the way it would go were the drops not there (E3 19:45-20:06 at 63 40 -59: a
          // ledge with drops every way and the tunnel west stopped at a drop of 20; PA10 -49 51 -23 for 20 minutes).
          if (gapCrossing.cross) {
            const open = chooseHeading({ here: from, origin: st.origin, heading: st.heading, trail: st.trail, bad: st.bad, blocked: [], blazes: blazeSpots(), edges: [], maxDistance });
            const over = edges
              .filter((e) => horizontalDistance(e, from) <= DROP_NEAR + 2 && !crossTried.some((c) => horizontalDistance(c, e) < CROSS_TRIED_R))
              .map((e) => ({ e, h: headingOf(from, { x: e.x + 0.5, z: e.z + 0.5 }) }))
              .filter((c) => open.scores[c.h]! > -500)
              .sort((a, b) => open.scores[b.h]! - open.scores[a.h]!)[0];
            if (over) {
              const d = HEADINGS[over.h]!;
              const ax = Math.abs(over.e.x + 0.5 - from.x) >= Math.abs(over.e.z + 0.5 - from.z);
              const direction = ax ? (over.e.x + 0.5 > from.x ? "east" : "west") : over.e.z + 0.5 > from.z ? "south" : "north";
              const toward = { x: Math.floor(from.x + d.x * STEP), y: from.y, z: Math.floor(from.z + d.z * STEP) };
              ctx.log(`every way from ${fmtPos(from)} is blocked: over the drop at ${fmtPos(over.e)} (${HEADINGS[over.h]!.name}), the way least looked at`);
              const fl = floors.find((f) => horizontalDistance(f, over.e) <= 3);
              if (await crossOver({ edge: over.e, floor: fl ? { x: fl.x, y: fl.y - 1, z: fl.z } : undefined, toward, lava: !fl, direction })) {
                st.heading = over.h;
                st.last = feetOf(await rt.body.self());
                st.blocked = [];
                boxed = 0;
                save();
                continue;
              }
            }
          }
          // Back to a spot it looked from before (it got there, so there is a way), and on from there: FX2 12-31 gave up
          // three times within 40 to 90 s on a ledge (every step failed in seconds), and the model walked on by hand.
          const back = [...st.trail].reverse().find((t) => horizontalDistance(t, from) >= 24 && horizontalDistance(t, from) <= 128 && !(st.bad ?? []).some((b) => horizontalDistance(b, t) < 16));
          if (back && boxed % 2 === 1) {
            ctx.log(`every way from ${fmtPos(from)} is blocked: back to ${fmtPos(back)}, where it looked before, and on from there`);
            const box = timeBoxed(ctx, 2 * STEP_MS);
            try {
              await travel(rt, box.sub, back, { reach: 4, minHealth });
            } catch (err) {
              if (!(err instanceof JobCancelled && box.timedOut()) && (!(err instanceof JobFailure) || err.message.startsWith("stopped"))) throw err;
              await rt.body.navStop().catch(() => undefined);
            } finally {
              box.done();
            }
            st.heading = undefined;
            continue;
          }
          ctx.log(`every way from ${fmtPos(from)} is blocked: up a few blocks and trying again`);
          try {
            await digUp(rt, ctx, { maxBlocks: 6, minHealth });
          } catch (err) {
            if (!(err instanceof JobFailure) || /^stopped for safety/.test(err.message)) throw err;
          }
          continue;
        }
        const d = HEADINGS[h]!;
        const len = heard && h === headingOf(from, heard.at) ? Math.max(8, Math.min(STEP, heard.nearest - 8)) : STEP;
        to = { x: Math.floor(from.x + d.x * len), y: from.y, z: Math.floor(from.z + d.z * len) };
      }
      const line = `${HEADINGS[h]!.name}, ${why}`;
      if (line !== said) ctx.log(`heading ${line}`);
      said = line;
      ctx.progress(`searching for a warped forest: ${line}, to ${fmtPos(to)} (${tally()})`);
      await stepToward(to, crowd);
      const after = feetOf(await rt.body.self());
      if (horizontalDistance(after, from) < 8) st.blocked = [...st.blocked, { x: from.x, z: from.z, h }].slice(-48);
      else boxed = 0;
      st.heading = h;
      st.last = after;
      save();
    }
  };

  // Where the spiral starts: the state of an earlier run in this world, else here.
  const here0 = feetOf(await rt.body.self());
  // P7 12-29: walked 500 blocks off by travel_to, the next run went "on with the search from 10 60 41, arm 1", back
  // toward that arm's far corner.
  const offTrack = !!state && horizontalDistance(state.last ?? state.origin, here0) > 2 * STEP;
  if (!state || offTrack || horizontalDistance(state.origin, here0) > maxDistance + ARM) {
    const level = Math.max(LEVEL_MIN, Math.min(LEVEL_MAX, here0.y));
    const crowd = await blazeCrowd();
    // By a spawner: the first arm away from its blazes, not into them.
    // Not by the map's floor heights (team-lead 12-29: terrain known through walls): east, or away from blazes.
    // Else (a forest searched for) away from the blazes seen before in this world: not east into a fortress again.
    const seen = !crowd && !fortress ? spotsAway(here0, blazeSpots()) : undefined;
    const first = crowd ? awaySide(here0, crowd) : (seen?.first ?? 0);
    if (crowd) ctx.log(`blazes about (round ${fmtPos(crowd)}): the first arm goes ${DIRS[first]!.name}, away from them`);
    else if (seen?.middle) ctx.log(`blazes seen before round ${fmtPos(seen.middle)} (${seen.n} spots): the first arm goes ${DIRS[first]!.name}, away from them`);
    // A forest search keeps what it learnt of the land (where it looked, the bad biomes), not the way it was going.
    state = { origin: { ...here0, y: level }, first, leg: 0, endermenAt: state?.endermenAt, unreachable: state?.unreachable, forest: state?.forest, blazeSpots: state?.blazeSpots, basalt: state?.basalt, trail: state?.trail, bad: state?.bad, blocked: state?.blocked, ledges: state?.ledges };
    if (fortress) ctx.log(`a new search for a fortress from ${fmtPos(state.origin)}: a square spiral, first arm ${DIRS[state.first]!.name}, ${arm} blocks more each turn, a look every ${STEP}`);
    else ctx.log(`a new search for a warped forest from ${fmtPos(state.origin)}: first ${DIRS[state.first]!.name}, then each step the way least looked at, out of soul sand valleys, basalt deltas and crimson forests, toward endermen heard; a look every ${STEP}`);
    save();
  } else if (fortress) {
    ctx.log(`going on with the search from ${fmtPos(state.origin)}, arm ${state.leg + 1} (${DIRS[(state.first + state.leg) % 4]!.name})`);
  } else {
    ctx.log(`going on with the search from ${fmtPos(feetOf(await rt.body.self()))} (started at ${fmtPos(state.origin)}), ${state.heading !== undefined ? HEADINGS[state.heading]!.name : DIRS[state.first]!.name}`);
  }
  if (!fortress) return forestWalk(state);
  const level = state.origin.y;

  for (;;) {
    ctx.checkpoint();
    await guard.check();
    await vitals(rt, minHealth);
    const seen = await look();
    const me = feetOf(await rt.body.self());

    if (fortress) {
      const spawner = seen.find((s) => s.kind === "spawner") as Extract<Sighting, { kind: "spawner" }> | undefined;
      if (spawner) {
        save();
        return closeIn(spawner);
      }
      const blaze = seen.find((s) => s.kind === "blaze") as Extract<Sighting, { kind: "blaze" }> | undefined;
      if (blaze) {
        save();
        return `a blaze in sight at ${fmtPos(blaze.at)} from ${fmtPos(me)}: blazes fly by the fortress's spawners. Run blaze_stand now (with no spawner in sight it walls you in where you stand, open toward the blaze). ${tally()}.`;
      }
      const bricks = seen.find((s) => s.kind === "block") as Extract<Sighting, { kind: "block" }> | undefined;
      if (bricks) {
        ctx.log(`${shortId(bricks.id)} in sight at ${fmtPos(bricks.at)}: the fortress`);
        ctx.progress(`to the fortress at ${fmtPos(bricks.at)}`);
        try {
          await travel(rt, ctx, { ...bricks.at, y: bricks.at.y + 1 }, { reach: 6, minHealth });
        } catch (err) {
          if (!(err instanceof JobFailure) || err.message.startsWith("stopped")) throw err;
          ctx.log(`no way to the bricks at ${fmtPos(bricks.at)}: ${err.message.slice(0, 100)}`);
        }
        const again = await look();
        const sp = again.find((s) => s.kind === "spawner") as Extract<Sighting, { kind: "spawner" }> | undefined;
        const at = feetOf(await rt.body.self());
        save();
        if (sp) return `the fortress at ${fmtPos(bricks.at)} (${shortId(bricks.id)} in sight); a spawner ${sp.vertical === "level" ? "" : `${sp.vertical} you `}at yaw ${sp.yaw} (${yawCompass(sp.yaw)}) from ${fmtPos(at)}. Run blaze_stand now. ${tally()}.`;
        return `the fortress at ${fmtPos(bricks.at)} (${shortId(bricks.id)} in sight), now at ${fmtPos(at)}, but no spawner within the rendered chunks yet: walk along its bridges and corridors (travel_to along the nether bricks) and run blaze_stand once blazes are in sight, or run find_fortress again. ${tally()}.`;
      }
    }
    if (Date.now() > deadline) {
      save();
      throw new JobFailure(`time limit reached, no ${fortress ? "fortress" : "warped forest"} seen yet: ${tally()}; on arm ${state.leg + 1} of the spiral from ${fmtPos(state.origin)}. Run ${fortress ? "find_fortress" : "find_warped_forest"} again: it goes on from there.${endermenNote()}`);
    }
    let corner = spiralCorner(state.origin, state.first, state.leg, arm);
    if (horizontalDistance(me, corner) <= 8) {
      state.leg++;
      save();
      corner = spiralCorner(state.origin, state.first, state.leg, arm);
      ctx.log(`arm ${state.leg + 1}: ${DIRS[(state.first + state.leg) % 4]!.name} to ${corner.x} ${corner.z}`);
    }
    if (horizontalDistance(state.origin, corner) > maxDistance * Math.SQRT2 && horizontalDistance(state.origin, me) < maxDistance / 2) {
      // The arms went by blocked, not walked (P6 12-29: "searched out to 480 blocks" after 167 blocks walked, then
      // to 1200 after none): a new spiral from here, the first arm the other way.
      const back: number = (state.first + 2) % 4;
      state = { ...state, origin: { ...feetOf(me), y: level }, first: back, leg: 0 };
      save();
      ctx.log(`the arms were blocked more than walked: a new spiral from ${fmtPos(state.origin)}, first arm ${DIRS[back]!.name}`);
      continue;
    }
    if (horizontalDistance(state.origin, corner) > maxDistance * Math.SQRT2) {
      save();
      throw new JobFailure(`searched out to about ${maxDistance} blocks from ${fmtPos(state.origin)} and saw no ${fortress ? "fortress" : "warped forest"}: ${tally()}.${endermenNote()} ${fortress ? "Look for blazes or nether bricks another way, or" : "Fight endermen where you saw them, or"} run it again with a larger maxDistance.`);
    }
    await keepLevel();
    const from = await rt.body.self();
    const crowd = await blazeCrowd();
    let to: Pos;
    if (crowd && horizontalDistance(crowd, from) < BLAZES_NEAR) {
      // Out of the blazes' reach first, straight away from them (travel does not stop for them on the way out).
      const d0 = Math.max(1, horizontalDistance(from, crowd));
      to = { x: Math.floor(from.x + ((from.x - crowd.x) / d0) * STEP), y: level, z: Math.floor(from.z + ((from.z - crowd.z) / d0) * STEP) };
      ctx.log(`blazes about (round ${fmtPos(crowd)}): ${STEP} blocks away from them first, to ${fmtPos(to)}`);
    } else {
      const d = horizontalDistance(from, corner);
      const k = Math.min(1, STEP / d);
      to = { x: Math.floor(from.x + (corner.x - from.x) * k), y: level, z: Math.floor(from.z + (corner.z - from.z) * k) };
    }
    ctx.progress(`searching for a fortress: arm ${state.leg + 1} ${DIRS[(state.first + state.leg) % 4]!.name}, to ${fmtPos(to)} (${tally()})`);
    const edge = crowd ? undefined : towardEdge(feetOf(from), to);
    if (edge) {
      ctx.log(`not on toward ${fmtPos(to)}: the drop's edge at ${fmtPos(edge)} lies that way`);
      // Round it to one side and back to the other between two drops: the drops lie across this arm.
      if (edgeSkips.leg !== state.leg) Object.assign(edgeSkips, { leg: state.leg, n: 0 });
      if (++edgeSkips.n >= EDGE_SKIPS) {
        ctx.log(`drops across this arm (${edgeSkips.n} times turned back): on to the next arm`);
        state.leg++;
        save();
        continue;
      }
    }
    let moved = edge ? false : await stepToward(to, crowd);
    state.last = feetOf(await rt.body.self());
    // Blocked close to the corner (P7 12-29: a corner over a lava lake, 13 blocks short, tried for 25 minutes): the
    // corner counts as reached.
    const nearCorner = horizontalDistance(await rt.body.self(), corner) <= 24;
    if (!moved && !crowd && !nearCorner) {
      // Blocked (lava, a drop dig_tunnel stops at): a step to either side first, so that the arm goes round it.
      const d = (state.first + state.leg) % 4;
      for (const k of [(d + 1) % 4, (d + 3) % 4]) {
        const here = await rt.body.self();
        const side = { x: Math.floor(here.x + DIRS[k]!.x * STEP), y: level, z: Math.floor(here.z + DIRS[k]!.z * STEP) };
        const near = towardEdge(here, side);
        if (near) {
          ctx.log(`blocked on the way to ${fmtPos(to)}: not a step ${DIRS[k]!.name}, toward the drop's edge at ${fmtPos(near)}`);
          continue;
        }
        ctx.log(`blocked on the way to ${fmtPos(to)}: a step ${DIRS[k]!.name} round it`);
        if ((moved = await stepToward(side))) break;
      }
    }
    if (!moved) {
      // Blocked every way: give up this arm and go on to the next corner.
      ctx.log(`blocked on the way to ${fmtPos(to)}: on to the next arm`);
      state.leg++;
      save();
    }
  }
}
