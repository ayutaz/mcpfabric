/**
 * The late game as jobs: find the stronghold by throwing eyes of ender from two places and crossing the two
 * lines, and shoot the end crystals off their pillars with the bow. Only player actions: look, use an item,
 * hold and release the use key, walk.
 */
import type { BlockProbe, NearbyEntity, SelfState } from "./body.js";
import { fmtPos, horizontalDistance, shortId, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { dragonHead, HEAD_OUT, PERCH_NEAR, SAFE_OUT } from "./dragon.js";
import { breathAt, breathClouds, centerOf, clearOf, KEEP_MOVING_MS, STILL_MAX_MS, digDownHere, eatBest, holdItem, isNotFound, jumpAndPlace, leaveEndBreath, PILLAR_BLOCK, TICK_SCALE, travel, vitals, waitFor, waitNavigation } from "./skills.js";

const EYE = "minecraft:ender_eye";
const EYE_ENTITY = "minecraft:eye_of_ender";
const CRYSTAL = "minecraft:end_crystal";
/** Eye height of a standing player. */
const EYE_HEIGHT = 1.62;

/** Compass name of a bearing in degrees (0 = east, 90 = south, the game's +x / +z). */
export function compass(deg: number): string {
  const names = ["E", "SE", "S", "SW", "W", "NW", "N", "NE"];
  return names[Math.round((((deg % 360) + 360) % 360) / 45) % 8]!;
}

async function count(rt: AgentRuntime, id: string): Promise<number> {
  return (await rt.body.itemCounts())[id] ?? 0;
}

export interface EyeThrow extends Pos {
  /** Bearing of the flight in degrees: 0 = east (+x), 90 = south (+z). */
  bearing: number;
  /** The eye fell back and was picked up (false: it broke or could not be reached). */
  recovered: boolean;
  /** It went down while it flew: the stronghold's mark is within 12 blocks, under it. */
  sank: boolean;
}

/**
 * Throw one eye of ender and read where it flies (its motion, or its first steps), then pick it up if it
 * falls. The eye flies toward the nearest stronghold whatever way you look.
 */
export async function throwEye(rt: AgentRuntime, ctx: JobContext): Promise<EyeThrow> {
  const self = await rt.body.self();
  if (!/overworld$/.test(self.dimension ?? "")) throw new JobFailure(`eyes of ender only fly in the Overworld (you are in ${shortId(self.dimension ?? "?")})`);
  if ((await count(rt, EYE)) === 0) throw new JobFailure("no eye of ender in the inventory");
  await holdItem(rt, EYE);
  await rt.body.lookAt({ x: self.x + 0.3, y: self.y + 40, z: self.z }).catch(() => undefined);
  const before = new Set((await rt.body.entities(24, ["object"])).filter((e) => e.type === EYE_ENTITY).map((e) => e.uuid));
  await rt.body.useItem();
  let first: NearbyEntity | undefined;
  let last: NearbyEntity | undefined;
  let bearing: number | undefined;
  // The direction from the first samples; then on for a second, to see it rise (on toward the mark, 12 blocks at a
  // time) or sink (the mark is near: it goes to the mark itself, which lies deep down).
  const until = Date.now() + 2000;
  let watchUntil = Infinity;
  while (Date.now() < Math.min(until, watchUntil)) {
    await ctx.sleep(100);
    const eye = (await rt.body.entities(24, ["object"])).find((e) => e.type === EYE_ENTITY && !before.has(e.uuid));
    if (!eye) continue;
    last = eye;
    if (bearing === undefined) {
      if (eye.vx !== undefined && eye.vz !== undefined && Math.hypot(eye.vx, eye.vz) > 0.01) bearing = (Math.atan2(eye.vz, eye.vx) * 180) / Math.PI;
      else if (first && Math.hypot(eye.x - first.x, eye.z - first.z) > 0.3) bearing = (Math.atan2(eye.z - first.z, eye.x - first.x) * 180) / Math.PI;
      if (bearing !== undefined) watchUntil = Date.now() + 1000;
    }
    first ??= eye;
  }
  if (bearing === undefined) {
    throw new JobFailure("the eye did not fly (no stronghold in this dimension, or it was not thrown): try again in the open Overworld");
  }
  const sank = !!first && !!last && last.y < first.y - 0.3;
  ctx.log(`eye from ${fmtPos(self)} flies ${bearing.toFixed(1)}° (${compass(bearing)})${sank ? ", going down" : ""}`);
  // It flies for about 4 s (80 ticks), then drops as an item or breaks (1 in 5).
  await ctx.sleep(4200 * TICK_SCALE + 300);
  let recovered = false;
  let walked = false;
  let seen: NearbyEntity | undefined;
  for (let i = 0; i < 6 && !recovered; i++) {
    const drop = (await rt.body.entities(24, ["item"])).find((e) => e.item?.id === EYE);
    if (!drop) {
      // Out of sight where it came down (behind a rise, in a hollow): walk to where the eye was last seen and look
      // again. B1 (12-28) lost both of its eyes on its first two throws and dug for the stronghold for three hours.
      if (!walked && last && i >= 1) {
        walked = true;
        await rt.body.pathTo({ x: last.x, y: Math.min(last.y, self.y + 2), z: last.z }, { reachRadius: 2, timeoutSeconds: 12 }).catch(() => undefined);
        await waitNavigation(rt, ctx, 12_000).catch(() => undefined);
        continue;
      }
      if (i >= 3) break;
      await ctx.sleep(400);
      continue;
    }
    seen = drop;
    const had = await count(rt, EYE);
    // Walk all the way onto it: the eye comes down about 12 blocks off, three seconds' walk. S1 (12-28 practice) lost
    // all four eyes it threw with a 0.3 s wait after the walk started, and B1 the same way both of its own.
    await rt.body.pathTo(drop, { reachRadius: 0.5, timeoutSeconds: 12 }).catch(() => undefined);
    await waitNavigation(rt, ctx, 12_000).catch(() => undefined);
    recovered = await waitFor(ctx, async () => (await count(rt, EYE)) > had, 1500);
    if (!recovered) await rt.body.navStop().catch(() => undefined);
  }
  const me = await rt.body.self();
  ctx.log(recovered ? "picked the eye back up"
    : seen ? `the eye was not picked up: it lay at ${fmtPos(seen)}, and the walk to it ended at ${fmtPos(me)}`
    : `the eye was not picked up: no eye on the ground within 24 blocks${last ? ` (last seen flying at ${fmtPos(last)})` : ""}; it broke, or came down out of sight`);
  return { x: self.x, y: self.y, z: self.z, bearing, recovered, sank };
}

/** Where two bearings from two points cross, or undefined when they are about parallel or cross behind. */
export function crossBearings(a: Pos & { bearing: number }, b: Pos & { bearing: number }): (Pos & { along: number }) | undefined {
  const [ax, az] = [Math.cos((a.bearing * Math.PI) / 180), Math.sin((a.bearing * Math.PI) / 180)];
  const [bx, bz] = [Math.cos((b.bearing * Math.PI) / 180), Math.sin((b.bearing * Math.PI) / 180)];
  const det = ax * -bz - az * -bx;
  if (Math.abs(det) < 0.004) return undefined; // under ~0.25°: the lines do not cross usefully
  const [dx, dz] = [b.x - a.x, b.z - a.z];
  const t = (dx * -bz - dz * -bx) / det;
  const u = (ax * dz - az * dx) / det;
  if (t <= 0 || u <= 0) return undefined;
  return { x: a.x + ax * t, y: a.y, z: a.z + az * t, along: t };
}

export interface LocateOptions {
  /** How far to walk sideways between the two throws (blocks). */
  baseline?: number;
  maxSeconds?: number;
}

/**
 * Find the stronghold: throw an eye, walk `baseline` blocks at right angles to its flight, throw again, and
 * cross the two lines. Picks the eyes back up when they fall.
 */
export async function locateStronghold(rt: AgentRuntime, ctx: JobContext, opts: LocateOptions = {}): Promise<string> {
  const { hit, b, here, throws } = await twoThrows(rt, ctx, opts.baseline ?? 120, Date.now() + (opts.maxSeconds ?? 600) * 1000);
  if (!hit) {
    return `the two lines are about parallel: the stronghold is far (over ~2000 blocks) to the ${compass(b.bearing)}. Travel 1000 blocks along ${b.bearing.toFixed(0)}° and run locate_stronghold again. ${throws}`;
  }
  const dist = Math.hypot(hit.x - here.x, hit.z - here.z);
  const dir = (Math.atan2(hit.z - here.z, hit.x - here.x) * 180) / Math.PI;
  return `stronghold at about ${Math.round(hit.x)} ${Math.round(hit.z)} (x z), ${dist.toFixed(0)} blocks ${compass(dir)} of you. ` +
    `travel_to it, then throw one eye there (use_item): when it goes down instead of away you are above it; dig a staircase down to its stone-brick rooms. ${throws}`;
}

/** Throw an eye, walk `baseline` blocks at right angles to its flight, throw another, and cross the two lines. */
async function twoThrows(rt: AgentRuntime, ctx: JobContext, baseline: number, deadline: number) {
  const eyes0 = await count(rt, EYE);
  if (eyes0 < 2) throw new JobFailure(`need 2 eyes of ender to cross two throws (have ${eyes0})`);
  const a = await throwEye(rt, ctx);
  const side = ((a.bearing + 90) * Math.PI) / 180;
  const target = { x: Math.round(a.x + Math.cos(side) * baseline), y: Math.round(a.y), z: Math.round(a.z + Math.sin(side) * baseline) };
  ctx.progress(`first eye ${a.bearing.toFixed(1)}° (${compass(a.bearing)}); walking ${baseline} blocks sideways to ${fmtPos(target)}`);
  try {
    // Near enough is enough for a baseline: SPT1 and SPS2 (2027-01-01) stood 15 to 18 blocks short of the spot, "no path"
    // three times over, before the walk gave up and the second eye was thrown from there anyway.
    await travel(rt, ctx, target, { reach: 20, sprint: true, surface: true, stallSeconds: 30 });
  } catch (err) {
    ctx.log(`walk sideways stopped: ${(err as Error).message}`);
  }
  if (Date.now() > deadline) throw new JobFailure("time limit before the second throw");
  const here = await rt.body.self();
  const moved = Math.abs((here.x - a.x) * Math.cos(side) + (here.z - a.z) * Math.sin(side));
  if (moved < 30) throw new JobFailure(`could only get ${moved.toFixed(0)} blocks to the side of the first throw (need 30+): go around and try again; first eye flew ${a.bearing.toFixed(1)}° (${compass(a.bearing)}) from ${fmtPos(a)}`);
  if ((await count(rt, EYE)) === 0) throw new JobFailure(`no eye left for the second throw; the first flew ${a.bearing.toFixed(1)}° (${compass(a.bearing)}) from ${fmtPos(a)}`);
  const b = await throwEye(rt, ctx);
  const lost = [a, b].filter((t) => !t.recovered).length;
  const eyes = await count(rt, EYE);
  const throws = `throws: ${a.bearing.toFixed(1)}° at ${fmtPos(a)}, ${b.bearing.toFixed(1)}° at ${fmtPos(b)}; ${lost} eye${lost === 1 ? "" : "s"} lost, ${eyes} left`;
  return { a, b, here, throws, hit: crossBearings(a, b) };
}

/** Blocks of a stronghold's rooms and corridors. */
export const STRONGHOLD_BLOCK = /^minecraft:((infested_)?(mossy_|cracked_|chiseled_)?stone_bricks|stone_brick_(stairs|slab|wall)|iron_bars|end_portal_frame)$/;
/** Chunks (16 blocks) to each side of where the lines cross in which to look for the corner the eyes fly to. */
const CORNER_SPAN = 4;
/** A throw beside the mark that flies within this many degrees of the corner confirms it. */
const CONFIRM_DEG = 20;

/** Degrees between two bearings, 0 to 180. */
function bearingGap(a: number, b: number): number {
  const d = (((a - b) % 360) + 360) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * The chunk corner (x and z multiples of 16) the throws point at best. An eye flies to the north-west corner of the
 * chunk the stronghold starts in, so the answer is one of these; each line counts by how far it misses a corner over
 * how far that corner is along it (no less than 16), and a corner behind a throw does not count.
 */
export function strongholdCorner(lines: (Pos & { bearing: number })[], near: Pos, exclude: Set<string> = new Set()): Pos | undefined {
  let best: { p: Pos; score: number } | undefined;
  const cx = Math.round(near.x / 16);
  const cz = Math.round(near.z / 16);
  for (let i = cx - CORNER_SPAN; i <= cx + CORNER_SPAN; i++) {
    for (let j = cz - CORNER_SPAN; j <= cz + CORNER_SPAN; j++) {
      const p = { x: i * 16, y: 0, z: j * 16 };
      if (exclude.has(`${p.x},${p.z}`)) continue;
      let score = 0;
      for (const l of lines) {
        const [ux, uz] = [Math.cos((l.bearing * Math.PI) / 180), Math.sin((l.bearing * Math.PI) / 180)];
        const [dx, dz] = [p.x - l.x, p.z - l.z];
        const along = dx * ux + dz * uz;
        if (along < -4) score += 1e6;
        const off = Math.abs(dx * uz - dz * ux);
        score += (off / Math.max(16, along)) ** 2;
      }
      if (!best || score < best.score) best = { p, score };
    }
  }
  return best?.p;
}

export interface FindOptions extends LocateOptions {
  minHealth?: number;
  /** Where the eyes point already (a chunk corner a run before gave, or about there): no first two throws. */
  x?: number;
  z?: number;
}

/**
 * The chunk corner each world's last find_stronghold took, by world id: a run cut off (by the night, S1 12-28 at the
 * travel's half) goes on from it instead of throwing two more eyes.
 */
const knownCorner = new Map<string, Pos>();

/**
 * Find the stronghold and go into it: two throws crossed, the chunk corner the eyes fly to, a throw beside it to
 * confirm (when 3+ eyes are left), then a shaft straight down into the stronghold's first room, which lies under
 * that chunk two to six blocks in from the corner (a spiral staircase, 5 by 5, its top 30 to 80 blocks down).
 */
export async function findStronghold(rt: AgentRuntime, ctx: JobContext, opts: FindOptions = {}): Promise<string> {
  const t0 = Date.now();
  const deadline = t0 + (opts.maxSeconds ?? 1500) * 1000;
  const minHealth = opts.minHealth ?? 8;
  const eyes0 = await count(rt, EYE);
  const world = await rt.world();
  const self0 = await rt.body.self();
  if (!/overworld$/.test(self0.dimension ?? "")) throw new JobFailure(`the stronghold is found from the Overworld (you are in ${shortId(self0.dimension ?? "?")})`);
  const lines: (Pos & { bearing: number })[] = [];
  const refuted = new Set<string>();
  let corner: Pos;
  let throws = "no throws (it went on from a known chunk corner)";
  const given = opts.x !== undefined && opts.z !== undefined ? { x: opts.x, y: 0, z: opts.z } : knownCorner.get(world);
  if (given) {
    corner = { x: Math.round(given.x / 16) * 16, y: 0, z: Math.round(given.z / 16) * 16 };
    ctx.log(`going on to the chunk corner ${corner.x} ${corner.z} (${opts.x !== undefined ? "given" : "from the last find_stronghold"}), no first throws`);
  } else {
    const two = await twoThrows(rt, ctx, opts.baseline ?? 120, deadline);
    throws = two.throws;
    if (!two.hit) {
      throw new JobFailure(`the two lines are about parallel: the stronghold is far (over ~2000 blocks) to the ${compass(two.b.bearing)}. Travel 1000 blocks along ${two.b.bearing.toFixed(0)}° and run find_stronghold again. ${throws}`);
    }
    lines.push(two.a, two.b);
    corner = strongholdCorner(lines, two.hit)!;
    ctx.log(`the lines cross at ${Math.round(two.hit.x)} ${Math.round(two.hit.z)}: the eyes point at the chunk corner ${corner.x} ${corner.z}`);
  }
  knownCorner.set(world, corner);
  const times: string[] = [`throws ${((Date.now() - t0) / 1000).toFixed(0)} s`];
  const above = (c: Pos) => ({ x: c.x + 4.5, y: Math.round(self0.y), z: c.z + 4.5 });
  let confirmed = false;
  for (let k = 0; k < 3; k++) {
    if (Date.now() > deadline) throw new JobFailure(`time limit on the way to ${corner.x} ${corner.z}; ${throws}`);
    const t1 = Date.now();
    ctx.progress(`to the stronghold's chunk corner ${corner.x} ${corner.z}`);
    try {
      await travel(rt, ctx, above(corner), { reach: 3, sprint: true, minHealth, surface: true });
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      const s = await rt.body.self();
      if (Math.hypot(s.x - above(corner).x, s.z - above(corner).z) > 12) throw new JobFailure(`could not get to ${corner.x} ${corner.z}, where the eyes point (${err.message.slice(0, 200)}); ${throws}`);
    }
    times.push(`walk ${((Date.now() - t1) / 1000).toFixed(0)} s`);
    if ((await count(rt, EYE)) < 3) break;
    const t = await throwEye(rt, ctx);
    lines.push(t);
    const want = (Math.atan2(corner.z - t.z, corner.x - t.x) * 180) / Math.PI;
    const gap = bearingGap(t.bearing, want);
    if (gap <= CONFIRM_DEG) {
      confirmed = true;
      ctx.log(`a throw beside it flew ${t.bearing.toFixed(0)}° (the corner is ${want.toFixed(0)}°)${t.sank ? " and went down" : ""}: the stronghold starts in the chunk at ${corner.x} ${corner.z}`);
      break;
    }
    refuted.add(`${corner.x},${corner.z}`);
    const next = strongholdCorner(lines, corner, refuted);
    if (!next) break;
    ctx.log(`a throw beside ${corner.x} ${corner.z} flew ${t.bearing.toFixed(0)}° instead of ${want.toFixed(0)}°: going on to ${next.x} ${next.z}`);
    corner = next;
    knownCorner.set(world, corner);
  }
  // The shaft over the first room's inside (3 by 3, 3 to 5 in from the corner), from its x and z nearest the corner.
  const t2 = Date.now();
  const area = { x0: corner.x + 3, z0: corner.z + 3, x1: corner.x + 5, z1: corner.z + 5 };
  const onArea = (p: Pos) => Math.floor(p.x) >= area.x0 && Math.floor(p.x) <= area.x1 && Math.floor(p.z) >= area.z0 && Math.floor(p.z) <= area.z1;
  // Onto the room's middle column, at the ground's height there: a goal at the player's own height (P1 12-29: 4 below
  // the ground there, after walking to the confirming eye) is no place to stand, and the walker went nowhere.
  const cols = [{ x: area.x0 + 1, z: area.z0 + 1 }, { x: area.x0, z: area.z0 }, { x: area.x1, z: area.z1 }];
  for (const col of cols) {
    const s = await rt.body.self();
    if (onArea(s)) break;
    const ys = Array.from({ length: 33 }, (_, k) => Math.floor(s.y) + 16 - k);
    const probes = await rt.body.blocks(ys.map((y) => ({ x: col.x, y, z: col.z })));
    const solid = (k: number) => !!probes[k] && probes[k]!.loaded && !probes[k]!.air && (probes[k]!.height ?? 1) > 0;
    const k = ys.findIndex((_, i) => i >= 2 && solid(i) && !solid(i - 1) && !solid(i - 2));
    const stand = { x: col.x + 0.5, y: k >= 0 ? ys[k]! + 1 : Math.floor(s.y), z: col.z + 0.5 };
    try {
      await rt.body.pathTo(stand, { reachRadius: 0.5, timeoutSeconds: 20, allowDig: true, allowPillar: true, allowSwim: false });
      ctx.log(`onto the room's column at ${col.x} ${stand.y} ${col.z}: ${await waitNavigation(rt, ctx, 20_000)}`);
    } catch (err) {
      ctx.log(`onto the room's column at ${col.x} ${stand.y} ${col.z}: ${(err as Error).message.slice(0, 120)}`);
    }
  }
  const { digShaft, digTunnel } = await import("./mine.js");
  // None of the three reached: a tunnel at the feet's own level, along x and then along z, to the room's middle
  // column. SPS6 and SPS8 (2027-01-01) stood 1 to 5 blocks beside the room at y 62 and 64, its ground 4 to 8 higher,
  // every path to that ground "No path found", and the shaft ended at once with 0 blocks.
  for (const axis of ["x", "z"] as const) {
    const s = await rt.body.self();
    if (onArea(s)) break;
    const at = Math.floor(axis === "x" ? s.x : s.z);
    const [lo, hi] = axis === "x" ? [area.x0, area.x1] : [area.z0, area.z1];
    if (at >= lo && at <= hi) continue;
    const gap = lo + 1 - at;
    if (Math.abs(gap) > 12) break;
    const direction = axis === "x" ? (gap > 0 ? "east" : "west") : gap > 0 ? "south" : "north";
    try {
      ctx.log(`to the room's column by a tunnel: ${await digTunnel(rt, ctx, { direction, length: Math.abs(gap), maxSeconds: 90, minHealth })}`);
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      ctx.log(`to the room's column by a tunnel ${direction}: ${err.message.slice(0, 160)}`);
      break;
    }
  }
  let shaft: string;
  try {
    shaft = await digShaft(rt, ctx, { area, stopAt: STRONGHOLD_BLOCK, maxSeconds: Math.max(60, (deadline - Date.now()) / 1000), minHealth });
  } catch (err) {
    if (!(err instanceof JobFailure)) throw err;
    throw new JobFailure(`${err.message}. The stronghold starts under the chunk at ${corner.x} ${corner.z}${confirmed ? " (a throw beside it confirmed it)" : ""}, its first room 3 to 5 blocks in from that corner and 30 to 80 down: run find_stronghold again with x ${corner.x} z ${corner.z} (from that corner, with no eyes thrown), or dig there another way (a staircase, or dig_tunnel at its level). ${throws}`);
  }
  times.push(`shaft ${((Date.now() - t2) / 1000).toFixed(0)} s`);
  const eyes = await count(rt, EYE);
  const s = await rt.body.self();
  return `in the stronghold's first room at ${fmtPos({ x: Math.floor(s.x), y: Math.floor(s.y + 0.01), z: Math.floor(s.z) })} (its chunk corner ${corner.x} ${corner.z}${confirmed ? ", confirmed by a throw beside it" : ""}): ${shaft}. ` +
    `Eyes: ${eyes0} before, ${eyes} left. Took ${((Date.now() - t0) / 1000 / 60).toFixed(1)} min (${times.join(", ")}). ` +
    `The first room is a spiral staircase going down to its corridors; the portal room is somewhere in them. ${throws}`;
}

// --- bow ----------------------------------------------------------------------------------------

/**
 * Elevation (degrees) that puts a full-power arrow on a target `dist` blocks away horizontally and `rise`
 * blocks above the bow, flattest arc first; undefined when out of range. Vanilla arrow motion per tick:
 * move, then speed × 0.99, then 0.05 down.
 */
export function bowElevation(dist: number, rise: number): number | undefined {
  return bowShot(dist, rise)?.deg;
}

/**
 * bowElevation with the flight time in ticks; with `lob` the steepest arc instead, which comes down onto the target
 * from above. A crystal on a pillar a flat arc only reaches past the pillar's top edge, from below, is hit so: B1
 * (12-28 19:50-20:05) missed 13 92 40 three times a job from 21 blocks out and 28 below, and died twice under its
 * pillar while the model tried to pillar up to it.
 */
export function bowShot(dist: number, rise: number, lob = false): { deg: number; ticks: number } | undefined {
  let prev: { deg: number; err: number; ticks: number } | undefined;
  // Up to 85 degrees: the tallest pillar's crystal from near its foot needs about 70 (F1 12-28: 13 104 -39 from 9 blocks
  // out and 25 below was "out of bow range" twice, with 60 the steepest). A lob scans down from 89.
  const [from, to, step] = lob ? [89, 30, -0.25] : [-30, 85, 0.25];
  for (let deg = from; lob ? deg >= to : deg <= to; deg += step) {
    const r = (deg * Math.PI) / 180;
    let [x, y, vx, vy] = [0, 0, 3 * Math.cos(r), 3 * Math.sin(r)];
    let err: number | undefined;
    let ticks = 0;
    for (let t = 0; t < 300; t++) {
      const nx = x + vx;
      if (nx >= dist) {
        err = y + (vy * (dist - x)) / vx - rise;
        ticks = t + 1;
        break;
      }
      [x, y] = [nx, y + vy];
      vx *= 0.99;
      vy = vy * 0.99 - 0.05;
      if (y < rise - 80) break;
    }
    if (err === undefined) {
      prev = undefined;
      continue;
    }
    if (Math.abs(err) < 0.15) return { deg, ticks };
    if (prev && Math.sign(prev.err) !== Math.sign(err)) return { deg: prev.deg + ((deg - prev.deg) * -prev.err) / (err - prev.err), ticks };
    prev = { deg, err, ticks };
  }
  return undefined;
}

/**
 * Draw the bow fully and shoot at `target` (feet of the target + `aimUp`), on the steepest arc with `lob`. The arrow's
 * flight in ticks, or false when out of range.
 */
export async function shootAt(rt: AgentRuntime, ctx: JobContext, self: SelfState, target: Pos, lob = false): Promise<number | false> {
  const eye = { x: self.x, y: self.y + EYE_HEIGHT - 0.1, z: self.z };
  const dist = Math.hypot(target.x - eye.x, target.z - eye.z);
  const shot = bowShot(dist, target.y - eye.y, lob);
  if (shot === undefined) return false;
  const deg = shot.deg;
  const r = (deg * Math.PI) / 180;
  const [ux, uz] = [(target.x - eye.x) / dist, (target.z - eye.z) / dist];
  await rt.body.lookAt({ x: eye.x + ux * Math.cos(r) * 10, y: self.y + EYE_HEIGHT + Math.sin(r) * 10, z: eye.z + uz * Math.cos(r) * 10 });
  await rt.body.startUsing();
  try {
    await ctx.sleep(1250 * TICK_SCALE + 150); // 20 ticks: full power
  } finally {
    await rt.body.stopUsing().catch(() => undefined);
  }
  return shot.ticks;
}

export interface CrystalOptions {
  radius?: number;
  maxSeconds?: number;
  minHealth?: number;
}

/**
 * Shoot every end crystal in sight with the bow, nearest first: aim with the arrow's drop, shoot, and see
 * whether it is gone; three misses on one crystal (a cage, a pillar in the way) and it is left for later.
 */
export async function shootCrystals(rt: AgentRuntime, ctx: JobContext, opts: CrystalOptions = {}): Promise<string> {
  const radius = opts.radius ?? 128;
  const minHealth = opts.minHealth ?? 8;
  const deadline = Date.now() + (opts.maxSeconds ?? 300) * 1000;
  const self0 = await rt.body.self();
  if (!/the_end$/.test(self0.dimension ?? "")) throw new JobFailure("end crystals are in the End: go through the end portal first");
  if ((await count(rt, "minecraft:bow")) === 0) throw new JobFailure("no bow in the inventory");
  let destroyed = 0;
  let shots = 0;
  const misses = new Map<string, number>();
  const far = new Set<string>();
  const moved = new Set<string>();
  const cages = new Map<string, boolean>();
  let dodged = 0;
  let offFountain = false;
  /**
   * Out of the dragon's breath. B1 (12-28 19:14-19:28, ten crystals up, the dragon strafing) lost 4 health a second
   * standing to shoot, 17 to 1 in eight seconds twice, and died to its magic: its fireballs burst into a cloud where
   * the player stands. Checked before each draw and while each arrow flies; out to the nearest clear spot round it.
   */
  const outOfBreath = async (): Promise<boolean> => {
    const me = await rt.body.self();
    const clouds = (await rt.body.entities(BREATH_SEEN, ["object"])).filter((e) => /area_effect_cloud$/.test(e.type));
    const inside = (p: Pos) => clouds.some((e) => Math.hypot(e.x - p.x, e.z - p.z) <= (e.radius ?? 3) + BREATH_MARGIN && Math.abs(e.y - p.y) <= 2.5);
    if (!inside(me)) return false;
    const c = clouds.filter((e) => Math.abs(e.y - me.y) <= 2.5).sort((a, b) => Math.hypot(a.x - me.x, a.z - me.z) - Math.hypot(b.x - me.x, b.z - me.z))[0]!;
    // Past the radius it will grow to (clearOf); just past its own only when nothing out there is clear.
    const ring = (d: number) => Array.from({ length: 8 }, (_, k) => {
      const a = (k * Math.PI) / 4;
      return { x: c.x + Math.cos(a) * d, y: me.y, z: c.z + Math.sin(a) * d };
    }).filter((q) => !inside(q) && Math.hypot(q.x, q.z) >= PERCH_R).sort((a, b) => Math.hypot(a.x - me.x, a.z - me.z) - Math.hypot(b.x - me.x, b.z - me.z))[0];
    const out = ring(clearOf(c)) ?? ring((c.radius ?? 3) + BREATH_MARGIN + 1.5);
    if (!out) return false;
    await rt.body.stopUsing().catch(() => undefined);
    await rt.body.pathTo(out, { reachRadius: 1, timeoutSeconds: 5, allowDig: false, allowPillar: false, sprint: true }).catch(() => undefined);
    await waitNavigation(rt, ctx, 6_000);
    if (dodged++ < 5) ctx.log(`stepped out of the dragon's breath at ${fmtPos(c)} to ${fmtPos(await rt.body.self())}`);
    return true;
  };
  const left = async () => (await rt.body.entities(radius, ["object"])).filter((e) => e.type === CRYSTAL);
  /** Iron bars round the crystal (a cage): no spot on the ground gets an arrow in. */
  const caged = async (c: Pos): Promise<boolean> => {
    const b = { x: Math.floor(c.x), y: Math.floor(c.y), z: Math.floor(c.z) };
    const ring: Pos[] = [];
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) if (Math.abs(dx) === 2 || Math.abs(dz) === 2) ring.push({ x: b.x + dx, y: b.y, z: b.z + dz }, { x: b.x + dx, y: b.y + 1, z: b.z + dz });
    return (await rt.body.blocks(ring)).some((x) => x.id === "minecraft:iron_bars");
  };
  for (;;) {
    ctx.checkpoint();
    const self = await vitals(rt, minHealth).catch(async (err) => {
      const food = await eatBest(rt, ctx);
      if (!food) throw err;
      ctx.log(`ate ${food}`);
      return rt.body.self();
    });
    const crystals = await left();
    const summary = (why: string) => {
      const rest = crystals.length ? `; ${crystals.length} left: ${crystals.map((c) => `${fmtPos(c)}${cages.get(c.uuid) ? " (caged: break_cages)" : (misses.get(c.uuid) ?? 0) >= 3 ? " (missed 3 times: caged or hidden)" : far.has(c.uuid) ? " (out of bow range)" : ""}`).join(", ")}` : "";
      return `${why}: ${destroyed} crystal${destroyed === 1 ? "" : "s"} destroyed with ${shots} arrow${shots === 1 ? "" : "s"}${rest}`;
    };
    if (crystals.length === 0) return summary("no crystal left in sight");
    // A caged one takes no arrow from the ground: B1 (12-28) shot three at each before moving on, standing in the
    // dragon's fire. Leave them to break_cages from the start.
    for (const c of crystals) {
      if (!cages.has(c.uuid)) cages.set(c.uuid, await caged(c));
      if (cages.get(c.uuid)) misses.set(c.uuid, 3);
    }
    if (await outOfBreath()) continue;
    // Off the fountain, where the dragon perches and breathes (B1 died at 0 63 28 to its magic): out to PERCH_SPOT
    // toward the next crystal before standing to shoot.
    const open = crystals.filter((c) => (misses.get(c.uuid) ?? 0) < 3 && !far.has(c.uuid));
    const firstOpen = open[0];
    if (firstOpen && !offFountain && Math.hypot(self.x, self.z) < PERCH_R) {
      offFountain = true;
      const r = Math.hypot(firstOpen.x, firstOpen.z);
      const k = r > 0 ? Math.max(PERCH_R, Math.min(PERCH_SPOT, r - PERCH_R)) / r : 0;
      const spot = { x: Math.round(firstOpen.x * k), y: 64, z: Math.round(firstOpen.z * k) };
      ctx.log(`off the fountain (the dragon perches there) to ${spot.x} ${spot.z} to shoot`);
      try {
        await travel(rt, ctx, spot, { reach: 3, minHealth });
      } catch (err) {
        if (!(err instanceof JobFailure) || err.message.startsWith("stopped for safety")) throw err;
      }
      continue;
    }
    // Hidden or out of range from here, not caged: walk to the island's side of its pillar, SHOOT_SPOT blocks in from
    // it, and shoot again. In A1 (12-26) the model walked to a new spot by hand after each "nothing more to shoot",
    // a minute or more of turns each time.
    if (open.length === 0) {
      for (const c of crystals) {
        if (moved.has(c.uuid) || Date.now() > deadline) continue;
        moved.add(c.uuid);
        if (await caged(c)) continue;
        const r = Math.hypot(c.x, c.z);
        const k = r > SHOOT_SPOT ? (r - SHOOT_SPOT) / r : 0;
        const spot = { x: Math.round(c.x * k), y: 64, z: Math.round(c.z * k) };
        ctx.log(`walking to ${spot.x} ${spot.z} for the crystal at ${fmtPos(c)}`);
        try {
          await travel(rt, ctx, spot, { reach: 4, minHealth });
        } catch (err) {
          if (!(err instanceof JobFailure) || err.message.startsWith("stopped for safety")) throw err;
          ctx.log(`could not get there: ${err.message.slice(0, 120)}`);
          continue;
        }
        misses.delete(c.uuid);
        far.delete(c.uuid);
        break;
      }
      if (crystals.some((c) => (misses.get(c.uuid) ?? 0) < 3 && !far.has(c.uuid))) continue;
      return summary("nothing more to shoot from here") +
        ". For a caged or hidden one, walk to where its pillar top is in view, or pillar up next to its pillar and hit it from 4+ blocks (it explodes)";
    }
    if (Date.now() > deadline) return summary("time limit");
    if ((await count(rt, "minecraft:arrow")) === 0) return summary("out of arrows");
    await holdItem(rt, "minecraft:bow");
    const c = open[0]!;
    // After a miss the steep arc, which comes down onto the crystal over its pillar's top edge.
    const lob = (misses.get(c.uuid) ?? 0) >= 1;
    ctx.progress(`crystal at ${fmtPos(c)} · ${c.distance.toFixed(0)} m${lob ? " · high arc" : ""} · ${destroyed} destroyed`);
    const ticks = await shootAt(rt, ctx, self, { x: c.x, y: c.y + 1, z: c.z }, lob);
    if (ticks === false) {
      far.add(c.uuid);
      continue;
    }
    shots++;
    // The arrow's flight; out of the breath meanwhile.
    const landed = Date.now() + (ticks * 50 + 400) * TICK_SCALE + 300;
    while (Date.now() < landed) {
      await ctx.sleep(Math.min(300, Math.max(0, landed - Date.now())));
      await outOfBreath();
    }
    if ((await left()).some((e) => e.uuid === c.uuid)) misses.set(c.uuid, (misses.get(c.uuid) ?? 0) + 1);
    else {
      destroyed++;
      ctx.log(`crystal at ${fmtPos(c)} destroyed${lob ? " with a high arc" : ""}`);
    }
  }
}

const BARS = "minecraft:iron_bars";
const COBBLE = "minecraft:cobblestone";
const DIRS4 = [[1, 0], [0, 1], [-1, 0], [0, -1]] as const;
/** Within this many blocks of the fountain the dragon perches and breathes; shoot_crystals shoots from PERCH_SPOT out. */
const PERCH_R = 10;
const PERCH_SPOT = 20;
/** How far (blocks) shoot_crystals looks for the dragon's breath on the ground, and the margin round a cloud. */
const BREATH_SEEN = 16;
const BREATH_MARGIN = 0.8;
/** Horizontal blocks in from a pillar (toward the island's middle) that shoot_crystals walks to for a crystal it could not hit. */
const SHOOT_SPOT = 22;
/** Horizontal blocks from the crystal to the column it is shot from: its blast there is a few points in diamond armor. */
const SHOOT_FROM = 8;

export interface CageOptions {
  radius?: number;
  maxSeconds?: number;
  minHealth?: number;
}

/**
 * The crystals in iron bar cages, which no arrow from the ground reaches (A0, 12-26: two of the ten were left
 * after an hour and a half of shoot_crystals, the model's own pillar scripts never got up, and the dragon stayed
 * at 200 health through 29 deaths). For each, the way a player does it: pillar up on cobblestone beside its
 * pillar until level with the crystal, mine a 3x3 hole in the bars facing out, dig back down the column, pillar a
 * second column 8 blocks out on the same line and shoot the crystal with the bow through the hole. Shot from next to
 * the cage its blast kills or throws the player off (about 14 damage in diamond armor on easy); from 8 blocks it is
 * a few points.
 */
export async function breakCagedCrystals(rt: AgentRuntime, ctx: JobContext, opts: CageOptions = {}): Promise<string> {
  const radius = opts.radius ?? 128;
  const minHealth = opts.minHealth ?? 8;
  const deadline = Date.now() + (opts.maxSeconds ?? 600) * 1000;
  const self0 = await rt.body.self();
  if (!/the_end$/.test(self0.dimension ?? "")) throw new JobFailure("end crystals are in the End: go through the end portal first");
  const inv0 = await rt.body.inventory();
  const has = (id: string) => [...inv0.hotbar, ...inv0.main].some((s) => s.id === id);
  if (!has("minecraft:bow") || !has("minecraft:arrow")) throw new JobFailure("needs a bow and arrows");
  // Any of the walker's pillar blocks will do, cobblestone first: in F1 (12-28) the model, holding 66 cobblestone and
  // 132 cobbled deepslate, gave up on the last cage "short of cobblestone" and walked into the void to fetch more.
  const pillarBlock = async (): Promise<string | undefined> => {
    const inv = await rt.body.inventory();
    const stacks = [...inv.hotbar, ...inv.main].filter((s) => PILLAR_BLOCK.test(s.id));
    const total = (id: string) => stacks.filter((s) => s.id === id).reduce((n, s) => n + s.count, 0);
    if (total(COBBLE) >= 8) return COBBLE;
    return stacks.map((s) => s.id).sort((a, b) => total(b) - total(a))[0];
  };
  /**
   * A block to put by hand (under the feet on a column, or a bridge's next block): the biggest stack of the walker's
   * pillar blocks or of stone, stone bricks and the like (HAND_BLOCK). E2 2027-01-01 06:14: "out of blocks for the
   * bridge" with 46 stone bricks in the pack and the walker's blocks used up.
   */
  const handBlock = async (): Promise<string | undefined> => {
    const inv = await rt.body.inventory();
    const stacks = [...inv.hotbar, ...inv.main].filter((b) => PILLAR_BLOCK.test(b.id) || HAND_BLOCK.test(b.id));
    const total = (id: string) => stacks.filter((b) => b.id === id).reduce((n, b) => n + b.count, 0);
    return stacks.map((b) => b.id).sort((a, b) => total(b) - total(a))[0];
  };
  /**
   * The bridge's block: as handBlock, but netherrack only when nothing else is left. The caged crystal's blast can set
   * fire on the bridge (3 to 8 out from it, at its height), and on netherrack fire never goes out: the way back along
   * the bridge after the shot would go through it (SPEED 2027-01-01: the runs now come with hundreds of netherrack).
   */
  const bridgeBlock = async (): Promise<string | undefined> => {
    const inv = await rt.body.inventory();
    const stacks = [...inv.hotbar, ...inv.main].filter((b) => (PILLAR_BLOCK.test(b.id) || HAND_BLOCK.test(b.id)) && b.id !== "minecraft:netherrack");
    const total = (id: string) => stacks.filter((b) => b.id === id).reduce((n, b) => n + b.count, 0);
    return stacks.map((b) => b.id).sort((a, b) => total(b) - total(a))[0] ?? (await handBlock());
  };
  if (!(await pillarBlock()) && ![...inv0.hotbar, ...inv0.main].some((st) => HAND_BLOCK.test(st.id))) throw new JobFailure("needs cobblestone (or cobbled deepslate, netherrack, dirt...) to pillar up (about 50 per cage)");
  const steady = async () => vitals(rt, minHealth).catch(async (err) => {
    const food = await eatBest(rt, ctx);
    if (!food) throw err;
    ctx.log(`ate ${food}`);
    return rt.body.self();
  });
  /**
   * Waits (up to CAGE_DRAGON_WAIT_MS) until the dragon is CAGE_DRAGON_FAR or more off or sits by the fountain's axis:
   * a column is climbed and a cage opened in the time it is away.
   */
  const dragonClear = async (what: string, foot?: Pos): Promise<void> => {
    const end = Date.now() + CAGE_DRAGON_WAIT_MS;
    let said = false;
    for (;;) {
      ctx.checkpoint();
      if (foot && (await breathNear(foot))) return; // the caller gets away from it first
      const me = await rt.body.self();
      const d = (await rt.body.entities(192, ["hostile"]).catch(() => [] as NearbyEntity[])).find((e) => /ender_dragon$/.test(e.type));
      if (!d) {
        if (said) ctx.log(`the dragon is out of sight: on with ${what}`);
        return;
      }
      const off = Math.hypot(d.x - me.x, d.y - me.y, d.z - me.z);
      const atFountain = Math.hypot(d.x, d.z) <= CAGE_FOUNTAIN_R;
      if (off >= CAGE_DRAGON_FAR || atFountain) {
        if (said) ctx.log(`the dragon is ${Math.round(off)} blocks off${atFountain ? " by the fountain" : ""}: on with ${what}`);
        return;
      }
      if (Date.now() > end) {
        ctx.log(`the dragon stayed within ${CAGE_DRAGON_FAR} blocks for ${CAGE_DRAGON_WAIT_MS / 1000} s: on with ${what} anyway`);
        return;
      }
      if (!said) ctx.log(`the dragon is ${Math.round(off)} blocks off: waiting before ${what} until it is ${CAGE_DRAGON_FAR} or more off or by the fountain`);
      said = true;
      ctx.progress(`waiting before ${what}: the dragon ${Math.round(off)} blocks off`);
      await ctx.sleep(500);
    }
  };
  /** A breath cloud at the level of `foot` that reaches it, or will as it grows (from 3 to about 7 over its 30 s). */
  const breathNear = async (foot: Pos): Promise<NearbyEntity | undefined> =>
    (await breathClouds(rt)).find((c) => horizontalDistance(c, foot) <= CAGE_BREATH_REACH && Math.abs(c.y - foot.y) <= 2.5);
  /**
   * Out of a breath cloud by the foot of a column (at once if the player stands in it), to CAGE_BREATH_AWAY from its
   * middle on the side away from it (else to either side), and there until it is gone from the foot: E2 2027-01-01
   * died five times to the breath by the cage pillars, at the columns' feet or close by.
   */
  const awayFromBreath = async (c: NearbyEntity, foot: Pos, what: string): Promise<void> => {
    if (breathAt(await breathClouds(rt), await rt.body.self())) ctx.log(`in the dragon's breath by ${what}: ${await leaveEndBreath(rt, ctx)}`);
    const p = await rt.body.self();
    let [ux, uz] = [p.x - c.x, p.z - c.z];
    const d = Math.hypot(ux, uz);
    [ux, uz] = d < 0.5 ? [1, 0] : [ux / d, uz / d];
    let where = fmtPos(p);
    if (d < CAGE_BREATH_AWAY) {
      for (const [vx, vz] of [[ux, uz], [-uz, ux], [uz, -ux]] as const) {
        const to = { x: c.x + vx * CAGE_BREATH_AWAY, y: p.y, z: c.z + vz * CAGE_BREATH_AWAY };
        try {
          await travel(rt, ctx, to, { reach: 1.5, minHealth, allowSwim: false });
          where = fmtPos(await rt.body.self());
          break;
        } catch (err) {
          if (!(err instanceof JobFailure)) throw err;
        }
      }
    }
    ctx.log(`a breath cloud at ${fmtPos(c)} by the foot of ${what}: waiting at ${where} until it is gone`);
    const until = Date.now() + CAGE_BREATH_WAIT_MS;
    while (Date.now() < until && (await breathNear(foot))) {
      ctx.checkpoint();
      if (breathAt(await breathClouds(rt), await rt.body.self())) ctx.log(`in the dragon's breath by ${what}: ${await leaveEndBreath(rt, ctx)}`);
      ctx.progress(`waiting for the breath by ${what} to go`);
      await ctx.sleep(500);
    }
  };
  const ring = (c: Pos, y: number): Pos[] => {
    const out: Pos[] = [];
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) if (Math.abs(dx) === 2 || Math.abs(dz) === 2) out.push({ x: c.x + dx, y, z: c.z + dz });
    return out;
  };
  const scan = async () => {
    const all = (await rt.body.entities(radius, ["object"])).filter((e) => e.type === CRYSTAL);
    const caged: (NearbyEntity & { block: Pos })[] = [];
    for (const e of all) {
      const block = { x: Math.floor(e.x), y: Math.floor(e.y), z: Math.floor(e.z) };
      const bs = await rt.body.blocks([...ring(block, block.y), ...ring(block, block.y + 1)]);
      if (bs.some((b) => b.id === BARS)) caged.push({ ...e, block });
    }
    return { all, caged };
  };
  /**
   * Ground level under a column (the first solid block below `top`), undefined over the void, when blocked, or
   * on a column of cobblestone left by an earlier try (A1, 12-26: its top was taken for the ground, the foot of
   * the column was then up in the air and travel to it failed the whole job). The End has no cobblestone.
   */
  const groundUnder = async (x: number, z: number, top: number): Promise<number | string> => {
    const down = await rt.body.blocks(Array.from({ length: 64 }, (_, k) => ({ x, y: top + 1 - k, z })));
    if (down.some((b) => !b.loaded)) return "not loaded";
    const g = down.findIndex((b) => !b.air && (b.height ?? 1) > 0);
    if (g < 0) return "the void under it";
    const id = (down[g]!.id ?? "").replace(/^minecraft:/, "");
    if (PILLAR_BLOCK.test(down[g]!.id ?? "") || HAND_BLOCK.test(down[g]!.id ?? "")) return `${id} left at y ${top + 1 - g} by an earlier try`;
    return g < 2 ? `${id} in the way at y ${top + 1 - g}` : top + 1 - g;
  };
  const onColumn = (s: Pos, col: Pos) => Math.floor(s.x) === col.x && Math.floor(s.z) === col.z;
  // The walker stops within 0.6 of a block's centre, which can put the feet's block one off while the player still
  // stands on it (F1 12-28: "not on the bridge at -13 79 -32 (at -13 80 -32)", on the last bridge block, and the job
  // went down and over to a second column instead of shooting).
  const standsOn = (s: Pos, col: Pos) => Math.hypot(s.x - col.x - 0.5, s.z - col.z - 0.5) <= 0.85;
  const besideColumn = (s: Pos, col: Pos) => Math.abs(Math.floor(s.x) - col.x) <= 1 && Math.abs(Math.floor(s.z) - col.z) <= 1;
  /** Walk to the foot of the column at `col` and pillar up until the feet are at `top`. */
  const pillarAt = async (col: Pos, ground: number, top: number, what: string): Promise<boolean> => {
    const foot = { x: col.x + 0.5, y: ground + 1, z: col.z + 0.5 };
    for (let round = 0; ; round++) {
      let at = await rt.body.self();
      if (!onColumn(at, col)) {
        try {
          await travel(rt, ctx, foot, { reach: 0.6, minHealth, allowSwim: false });
        } catch (err) {
          if (!(err instanceof JobFailure)) throw err;
          ctx.log(`could not walk to the foot of the column ${col.x} ${col.z}: ${err.message}`);
          return false;
        }
        at = await rt.body.self();
      }
      if (!standsOn(at, col)) {
        await rt.body.pathTo({ x: col.x, y: ground + 1, z: col.z }, { reachRadius: 0.4, timeoutSeconds: 15, allowDig: false, allowPillar: false, allowSwim: false }).catch(() => undefined);
        await waitNavigation(rt, ctx, 20_000);
        if (!standsOn(await rt.body.self(), col)) {
          ctx.log(`could not stand at the foot of the column ${col.x} ${col.z}`);
          return false;
        }
      }
      // Up only while the dragon is away (E2 2027-01-01: three times thrown off the top of a 19-block column at a cage by
      // its body, then dead from the fall, at full health), and with no breath cloud at the foot.
      await dragonClear(`the column at ${col.x} ${col.z}`, foot);
      const cloud = await breathNear(foot);
      if (!cloud) break;
      if (round >= 3) {
        ctx.log(`a breath cloud by the foot of the column ${col.x} ${col.z} a fourth time: climbing anyway`);
        break;
      }
      await awayFromBreath(cloud, foot, `the column at ${col.x} ${col.z}`);
    }
    let fails = 0;
    let jumps = 0;
    // When a walker's hop gets no higher (no path, or the same level after it), jump and put the block under the feet by
    // hand: E2 (2027-01-01 05:43) gave up on the last cage after six hops from the ground at -34 27 that each ended at
    // once, the model then rose three blocks by hand in three seconds on the same spot.
    const byHand = async (y: number, why: string): Promise<boolean> => {
      // By hand any full block of the biggest stack will do, stone and stone bricks too (the walker's pillar step takes
      // only its throwaway blocks, from the hotbar): holdItem brings it to the hotbar from the main inventory.
      const block = await handBlock();
      if (!block) {
        ctx.log(`the walker's hop up the column at ${col.x} ${col.z} got no higher (${why}), and no block to put under the feet by hand`);
        return false;
      }
      await holdItem(rt, block);
      // Over the column's own cell first: jumpAndPlace puts the block only in a cell under the body, and standsOn lets the
      // feet be up to 0.85 off its middle (LC1, practice 2027-01-01 17:14: "no column under the body at -13.3 -36.5" by
      // the column -13 -37, three times).
      for (let k = 0; k < 12; k++) {
        const me = await rt.body.self();
        const [dx, dz] = [col.x + 0.5 - me.x, col.z + 0.5 - me.z];
        if (Math.abs(dx) < 0.2 && Math.abs(dz) < 0.2) break;
        await rt.body.lookAt({ x: col.x + 0.5, y: me.y + 1.62, z: col.z + 0.5 }).catch(() => undefined);
        await rt.body.setMovement({ forward: true, sneak: true }).catch(() => undefined);
        await ctx.sleep(80);
        await rt.body.setMovement({ forward: false, sneak: false }).catch(() => undefined);
      }
      if (jumps === 0) ctx.log(`the walker's hop up the column at ${col.x} ${col.z} got no higher (${why}): jumping and putting ${block.replace(/^minecraft:/, "")} under the feet`);
      const r = await jumpAndPlace(rt, ctx, y, (x, z) => x === col.x && z === col.z, 2000, block);
      if (r === true) {
        jumps++;
        return true;
      }
      ctx.log(`could not put a block under the feet at ${col.x} ${y} ${col.z} by hand either: ${r}`);
      return false;
    };
    for (let hop = 0; hop < 40; hop++) {
      ctx.checkpoint();
      const s = await steady();
      const y = Math.floor(s.y);
      if (y >= top && besideColumn(s, col)) return true;
      if (!standsOn(s, col) && !(y > ground + 2 && besideColumn(s, col))) break; // thrown off (the dragon)
      ctx.progress(`${what}: pillaring at ${col.x} ${col.z}, y ${y} of ${top}`);
      const block = await pillarBlock();
      if (!block) {
        // None the walker can pillar with: by hand with stone or stone bricks, if any.
        if (standsOn(s, col) && (await byHand(y, "no pillar blocks for the walker"))) continue;
        ctx.log("out of pillar blocks");
        break;
      }
      await holdItem(rt, block);
      try {
        await rt.body.pathTo({ x: col.x, y: Math.min(y + 3, top), z: col.z }, { reachRadius: 0.8, timeoutSeconds: 12, allowDig: false, allowPillar: true, allowSwim: false });
      } catch (err) {
        if (!isNotFound(err)) throw err;
        if (standsOn(await rt.body.self(), col) && (await byHand(y, "no path"))) continue;
        if (++fails >= 3) break;
        continue;
      }
      // A hop is three blocks, a few seconds: in F1 (12-28) one column stood at "y 77 of 80" for two minutes of hops.
      await waitNavigation(rt, ctx, 15_000);
      const after = await rt.body.self();
      if (Math.floor(after.y) <= y) {
        if (Math.floor(after.y) === y && standsOn(after, col) && (await byHand(y, "the same level after it"))) continue;
        if (++fails >= 3) break;
      }
    }
    const end = await rt.body.self();
    // The walker's pillar moves can end the climb on a block beside the column (F1 12-28: "did not get up the column at
    // -31 24 (at -31 83 25)", at the right height one block off): up there next to it is as good.
    const ok = Math.floor(end.y) >= top && besideColumn(end, col);
    if (!ok) ctx.log(`did not get up the column at ${col.x} ${col.z} (at ${fmtPos(end)})`);
    return ok;
  };
  /**
   * Back down a column to its foot, taking its cobblestone back. The player first steps back onto the top of the
   * column: in A1 (12-26) it stood one block off it after mining the bars, digDownHere broke nothing there and the
   * walk to the far column then started 20 blocks up and timed out step after step.
   */
  const descend = async (col: Pos, ground: number, top: number): Promise<void> => {
    if (!onColumn(await rt.body.self(), col)) {
      await rt.body.pathTo({ x: col.x, y: top, z: col.z }, { reachRadius: 0.4, timeoutSeconds: 10, allowDig: false, allowPillar: false, allowSwim: false }).catch(() => undefined);
      await waitNavigation(rt, ctx, 12_000);
    }
    if (onColumn(await rt.body.self(), col)) await digDownHere(rt, ctx, top - ground + 1);
    // Standing over the edge of the column (the feet's block is the one beside it, air or the first bridge block):
    // break what is under the feet there and the column's block, and fall onto the next one down.
    for (let n = 0; n < top - ground + 2; n++) {
      ctx.checkpoint();
      const s = await rt.body.self();
      const y = Math.floor(s.y);
      if (y <= ground + 1 || onColumn(s, col) || !standsOn(s, col)) break;
      const own = { x: Math.floor(s.x), y: y - 1, z: Math.floor(s.z) };
      const cells = [own, { x: col.x, y: y - 1, z: col.z }];
      const bs = await rt.body.blocks(cells, { tool: true });
      if (bs[0]!.air === false && !PILLAR_BLOCK.test(bs[0]!.id ?? "") && !HAND_BLOCK.test(bs[0]!.id ?? "")) break;
      for (const [k, cell] of cells.entries()) {
        const b = bs[k]!;
        if (b.air !== false || (b.hardness ?? 0) < 0) continue;
        if (b.bestSlot !== undefined) await rt.body.selectHotbar(b.bestSlot).catch(() => undefined);
        await rt.body.lookAt(centerOf(cell)).catch(() => undefined);
        await rt.body.breakBlock(cell).catch(() => undefined);
        if (!(await waitFor(ctx, async () => (await rt.body.blocks([cell]))[0]?.air === true, 3000 + (b.hardness ?? 2) * 3000))) await rt.body.stopBreaking().catch(() => undefined);
      }
      if (!(await waitFor(ctx, async () => Math.floor((await rt.body.self()).y) < y, 3000))) break;
      if (onColumn(await rt.body.self(), col)) await digDownHere(rt, ctx, top - ground + 1);
    }
    const y = Math.floor((await rt.body.self()).y);
    if (y > ground + 2) ctx.log(`still ${y - ground - 1} blocks above the ground after digging down the column ${col.x} ${col.z}`);
  };
  let broken = 0;
  let shots = 0;
  const tried = new Map<string, number>();
  // Tries kept across jobs (by the cage's place): a new job after a death starts with the cage tried least, not the
  // first in sight again (E2 2027-01-01: four jobs in a row at the cage at -12 80 -39, three of them thrown off it).
  const world = await rt.world();
  const cageKey = (c: { block: Pos }) => `${c.block.x},${c.block.y},${c.block.z}`;
  const before = (): Record<string, number> => rt.kv.get<Record<string, number>>(world, CAGE_TRIES_KEY) ?? {};
  for (;;) {
    ctx.checkpoint();
    const { all, caged } = await scan();
    const prior = before();
    const open = caged.filter((c) => (tried.get(c.uuid) ?? 0) < 3).sort((a, b) => (prior[cageKey(a)] ?? 0) - (prior[cageKey(b)] ?? 0));
    const tail = `${broken} caged crystal${broken === 1 ? "" : "s"} destroyed with ${shots} arrow${shots === 1 ? "" : "s"}; crystals left in sight: ${all.length}${caged.length ? ` (caged: ${caged.map((c) => fmtPos(c)).join(", ")})` : ""}`;
    if (caged.length === 0) return `no caged crystal in sight: ${tail}${all.length ? ". The rest are open: shoot_crystals" : ""}`;
    if (open.length === 0) return `gave up on the rest after 3 tries each: ${tail}`;
    if (Date.now() > deadline) return `time limit: ${tail}`;
    const c = open[0]!;
    tried.set(c.uuid, (tried.get(c.uuid) ?? 0) + 1);
    if ((prior[cageKey(c)] ?? 0) > 0) ctx.log(`the cage at ${fmtPos(c)}: tried ${prior[cageKey(c)]} time(s) before, the least of the ${open.length} left`);
    rt.kv.set(world, CAGE_TRIES_KEY, { ...prior, [cageKey(c)]: (prior[cageKey(c)] ?? 0) + 1 });
    const cy = c.block.y;
    // An axis out from the pillar, nearest the player first, with ground under both columns: the near one just
    // outside the pillar (its reach a few blocks under the top) and the far one SHOOT_FROM out.
    const me = await steady();
    const dirs = [...DIRS4].sort(([ax, az], [bx, bz]) =>
      Math.hypot(c.block.x + ax * 4 - me.x, c.block.z + az * 4 - me.z) - Math.hypot(c.block.x + bx * 4 - me.x, c.block.z + bz * 4 - me.z));
    let plan: { dx: number; dz: number; near: Pos; nearGround: number; far: Pos; farGround: number } | undefined;
    const dirName = (dx: number, dz: number) => (dx > 0 ? "east" : dx < 0 ? "west" : dz > 0 ? "south" : "north");
    for (const [dx, dz] of dirs) {
      const probe = await rt.body.blocks(Array.from({ length: 8 }, (_, k) => ({ x: c.block.x + dx * (k + 1), y: cy - 3, z: c.block.z + dz * (k + 1) })));
      const r = probe.findIndex((b) => b.id !== "minecraft:obsidian");
      if (r < 0) {
        ctx.log(`no line ${dirName(dx, dz)} from the pillar of ${fmtPos(c)}: obsidian for 8 blocks out`);
        continue;
      }
      const d = Math.max(r + 1, 3);
      // The straight line first, then one or two further out and a block to either side: the columns and the bridge an
      // earlier try left stand on the straight line (E2 2027-01-01 06:16-06:18: "no line out from the pillar of
      // -12 80 -39" in a second, two jobs in a row, after four earlier jobs at that cage). The hole spans the line and
      // a block to either side, so a column a block aside still reaches it and an arrow from there goes through it.
      const [qx, qz] = [dz, dx];
      let why = "";
      for (const out of [0, 1, 2]) {
        if (out > 0 && d + out > 5) break; // the near column stays within reach of the hole (2 out)
        for (const side of [0, 1, -1]) {
          const at = (k: number) => ({ x: c.block.x + dx * k + qx * side, y: cy, z: c.block.z + dz * k + qz * side });
          const near = at(d + out);
          const nearGround = await groundUnder(near.x, near.z, cy);
          if (typeof nearGround === "string") {
            why ||= `the near column ${near.x} ${near.z}: ${nearGround}`;
            continue;
          }
          for (const farOut of [0, 1, 2]) {
            const far = at(Math.max(SHOOT_FROM, d + out + 3) + farOut);
            const farGround = await groundUnder(far.x, far.z, cy);
            if (typeof farGround === "string") {
              why ||= `the far column ${far.x} ${far.z}: ${farGround}`;
              continue;
            }
            plan = { dx, dz, near, nearGround, far, farGround };
            break;
          }
          if (plan) break;
        }
        if (plan) break;
      }
      if (plan) {
        const farAt = Math.max(SHOOT_FROM, d + 3);
        const moved = plan.near.x !== c.block.x + dx * d || plan.near.z !== c.block.z + dz * d || plan.far.x !== c.block.x + dx * farAt || plan.far.z !== c.block.z + dz * farAt;
        if (moved) ctx.log(`the line ${dirName(dx, dz)} from the pillar of ${fmtPos(c)} goes by ${plan.near.x} ${plan.near.z} and ${plan.far.x} ${plan.far.z} (the straight one: ${why})`);
        break;
      }
      ctx.log(`no line ${dirName(dx, dz)} from the pillar of ${fmtPos(c)}: ${why}`);
    }
    if (!plan) {
      ctx.log(`no line out from the pillar of ${fmtPos(c)} with ground under both columns`);
      tried.set(c.uuid, 3);
      continue;
    }
    const { dx, dz, near, far } = plan;
    const [px, pz] = [dz, dx];
    // The hole: the ring cells on this axis and either side, from just under the crystal to above it.
    const hole: Pos[] = [];
    for (const side of [0, 1, -1]) for (const h of [-1, 0, 1]) hole.push({ x: c.block.x + dx * 2 + px * side, y: cy + h, z: c.block.z + dz * 2 + pz * side });
    const barsLeft = async () => (await rt.body.blocks(hole)).some((b) => b.id === BARS);
    /** Up to three arrows at the crystal from `spot` (standing on it); whether the crystal is gone. */
    const shootThrough = async (spot: Pos): Promise<boolean> => {
      for (let shot = 0; shot < 3; shot++) {
        ctx.checkpoint();
        await holdItem(rt, "minecraft:bow");
        const s = await rt.body.self();
        if (!standsOn(s, spot)) return false;
        ctx.progress(`shooting the caged crystal at ${fmtPos(c)} through the hole`);
        if (!(await shootAt(rt, ctx, s, { x: c.x, y: c.y + 0.8, z: c.z }))) return false;
        shots++;
        await ctx.sleep(900 * TICK_SCALE + 300);
        if (!(await rt.body.entities(radius, ["object"])).some((e) => e.uuid === c.uuid)) return true;
      }
      return false;
    };
    /**
     * From the top of the near column, lay cobblestone at the feet's level - 1 out along the axis to the far spot and
     * walk out on it; whether the player stands on the far end at the crystal's height.
     */
    const bridgeOut = async (from: Pos, to: Pos, y: number): Promise<boolean> => {
      const steps = Math.abs(to.x - from.x) + Math.abs(to.z - from.z);
      for (let k = 1; k <= steps; k++) {
        ctx.checkpoint();
        await steady();
        const cell = { x: from.x + dx * k, y: y - 1, z: from.z + dz * k };
        ctx.progress(`cage at ${fmtPos(c)}: bridging out, ${k} of ${steps}`);
        const [under] = await rt.body.blocks([cell]);
        if (under?.air !== false) {
          // Laid by hand: stone and stone bricks too, brought to the hotbar by holdItem; netherrack last.
          const block = await bridgeBlock();
          if (!block) {
            ctx.log(`out of blocks for the bridge at ${fmtPos(cell)}`);
            return false;
          }
          await holdItem(rt, block);
          const r = await rt.body.placeAt(cell, block).catch((err: Error) => ({ result: err.message, placed: false }));
          if (!/^success/i.test(r.result) && (await rt.body.blocks([cell]))[0]?.air !== false) {
            ctx.log(`could not lay the bridge at ${fmtPos(cell)} (${r.result})`);
            return false;
          }
        }
        await rt.body.pathTo({ x: cell.x, y, z: cell.z }, { reachRadius: 0.4, timeoutSeconds: 8, allowDig: false, allowPillar: false, allowSwim: false }).catch(() => undefined);
        await waitNavigation(rt, ctx, 10_000);
        const s = await rt.body.self();
        if (!standsOn(s, cell) || Math.floor(s.y) !== y) {
          ctx.log(`not on the bridge at ${fmtPos(cell)} (at ${fmtPos(s)})`);
          return false;
        }
      }
      return true;
    };
    if (await barsLeft()) {
      if (!(await pillarAt(near, plan.nearGround, cy, `cage at ${fmtPos(c)}`))) continue;
      const bs = await rt.body.blocks(hole, { tool: true });
      for (const [n, cell] of hole.entries()) {
        const b = bs[n]!;
        if (b.id !== BARS) continue;
        if (b.bestSlot !== undefined) await rt.body.selectHotbar(b.bestSlot).catch(() => undefined);
        await rt.body.lookAt(centerOf(cell)).catch(() => undefined);
        await rt.body.breakBlock(cell).catch(() => undefined);
        // By hand a bar takes about 25 s (a pickaxe: under 1 s).
        if (!(await waitFor(ctx, async () => (await rt.body.blocks([cell]))[0]?.air === true, Math.min(40_000, 3000 + (b.hardness ?? 5) * 7000)))) await rt.body.stopBreaking().catch(() => undefined);
      }
      if (await barsLeft()) {
        ctx.log(`bars still in the way at ${fmtPos(c)} after mining`);
        continue;
      }
      ctx.log(`opened the cage of ${fmtPos(c)} from ${near.x} ${near.z}`);
      // Out along a bridge at the crystal's height, shot from its end, back along it and down the one column: in F1
      // (12-28) the walk down and over to the far column's foot got stuck and the model did it this way by hand in three
      // minutes. The second column stays the way when the bridge cannot be laid.
      // Out on the bridge only while the dragon is away too: LB1 (practice 2027-01-01 14:56) waited for it before the
      // column, climbed, opened the cage and was thrown off the bridge's fourth block by it some 10 s later.
      await dragonClear(`the bridge out from ${near.x} ${near.z}`);
      const out = await bridgeOut(near, far, cy);
      if (out) {
        const gone = await shootThrough(far);
        await rt.body.pathTo({ x: near.x, y: cy, z: near.z }, { reachRadius: 0.4, timeoutSeconds: 15, allowDig: false, allowPillar: false, allowSwim: false }).catch(() => undefined);
        await waitNavigation(rt, ctx, 18_000);
        // Off with the bridge's first block before digging down: standing over its edge the player stays up on it when
        // the column's top goes (F1 12-28 14:31: "still 22 blocks above the ground", at -33.5 83 21.2 by the column -34 21).
        const first = { x: near.x + dx, y: cy - 1, z: near.z + dz };
        const [fb] = await rt.body.blocks([first], { tool: true });
        if (fb && fb.air === false && (PILLAR_BLOCK.test(fb.id ?? "") || HAND_BLOCK.test(fb.id ?? ""))) {
          if (fb.bestSlot !== undefined) await rt.body.selectHotbar(fb.bestSlot).catch(() => undefined);
          await rt.body.lookAt(centerOf(first)).catch(() => undefined);
          await rt.body.breakBlock(first).catch(() => undefined);
          if (!(await waitFor(ctx, async () => (await rt.body.blocks([first]))[0]?.air === true, 3000 + (fb.hardness ?? 2) * 3000))) await rt.body.stopBreaking().catch(() => undefined);
        }
        await descend(near, plan.nearGround, cy);
        if (gone) {
          broken++;
          tried.delete(c.uuid);
          ctx.log(`caged crystal at ${fmtPos(c)} destroyed from the bridge at ${far.x} ${far.z}`);
        } else ctx.log(`caged crystal at ${fmtPos(c)} still there after shooting through the hole from the bridge`);
        continue;
      }
      // Back down the column (its blocks one by one; the landing is always the next block).
      await descend(near, plan.nearGround, cy);
    }
    if (!(await pillarAt(far, plan.farGround, cy, `shooting spot for ${fmtPos(c)}`))) continue;
    const gone = await shootThrough(far);
    // Down again, picking the cobblestone back up for the next cage.
    await descend(far, plan.farGround, cy);
    if (gone) {
      broken++;
      tried.delete(c.uuid);
      ctx.log(`caged crystal at ${fmtPos(c)} destroyed from ${far.x} ${far.z}`);
    } else ctx.log(`caged crystal at ${fmtPos(c)} still there after shooting through the hole`);
  }
}

// --- bed bombing ----------------------------------------------------------------------------------

const BED_ITEM = /^minecraft:[a-z_]+_bed$/;
const FIRE_BLOCK = /^minecraft:(soul_)?fire$/;
/**
 * How far from the fountain's axis the bomber waits. The perched dragon pushes whoever stands within about 7 blocks
 * of its middle (its wings' reach, every tick: A1's void deaths by the fountain), and turns its head toward the
 * nearest player, 6.5 blocks out from its middle: from 10.5 out the head's foot on the ground is about 4 blocks away,
 * in reach.
 */
const BOMB_FROM = 10.5;
/** break_cages climbs a column only with the dragon this far off (blocks) or by the fountain (within CAGE_FOUNTAIN_R of its axis). */
const CAGE_DRAGON_FAR = 40;
const CAGE_FOUNTAIN_R = 8;
/** And waits for that at most this long before it climbs anyway. */
const CAGE_DRAGON_WAIT_MS = 45_000;
/**
 * Blocks break_cages also puts under the feet by hand (not the walker's pillar step: it takes only PILLAR_BLOCK). No
 * end stone: a column of it left by an earlier try would pass for the island's ground.
 */
const HAND_BLOCK = /^minecraft:(stone|smooth_stone|stone_bricks|mossy_stone_bricks|cracked_stone_bricks|mossy_cobblestone|deepslate|end_stone_bricks|sandstone|polished_(andesite|diorite|granite))$/;
/** break_cages keeps off a column's foot while a breath cloud is this near it (the cloud grows to about 7 over its 30 s). */
const CAGE_BREATH_REACH = 7.5;
/** ... waits this far from the cloud's middle ... */
const CAGE_BREATH_AWAY = 10;
/** ... and at most this long (a fireball's cloud lasts 30 s). */
const CAGE_BREATH_WAIT_MS = 35_000;
/** kv: the tries at each cage (by its block), kept across break_cages jobs. */
const CAGE_TRIES_KEY = "end.cage_tries";
/** Eye to the nearest point of a block the job clicks (the game's 4.5, less a margin for the eye's height). */
const BOMB_REACH = 4.4;
/**
 * A bed's blast has no attacker: a dragon it kills goes to no one, and end/kill_dragon comes only when the player hit
 * it in the 5 s (100 ticks) before (2027-01-01, LH1: the third bed took it 57 -> 0, the exit portal lit, no
 * advancement). At or under this health (a bed takes at most about 71) the sword strikes it once before the click.
 */
const KILL_TAP_HP = 80;
/**
 * Health below which no bed is set off: the job eats, or with a full food bar steps back to RETREAT_R and waits for
 * its health. A bed's blast without the wall took 6 off in diamond in practice (BB1 12-29), the breath about 4 a second.
 */
const BOMB_HEALTH = 14;
/**
 * Health below which the job eats before going round to the head's side (a flame or two in the open on the way, and
 * the wall to put up there): a bed on that side without a wall took 20 → 2 in diamond (practice 12-31), so none goes
 * off there before the wall is up.
 */
const AWAY_HEALTH = 18;
/** How far round the waiting circle (radians, about 6.6 blocks at SAFE_OUT) a hop goes when the player has stood too long. */
const HOP_ANGLE = 0.4;
/** How far out from the fountain the job waits for its health: off the perch, its push and most of its breath. */
const RETREAT_R = 24;
/** Shield blocks, the blast-proof first (a power 5 blast 3 blocks off breaks cobblestone about half the time, not end stone). */
const SHIELD_BLOCK = /^minecraft:(obsidian|crying_obsidian|end_stone|end_stone_bricks|cobblestone|cobbled_deepslate|stone|deepslate|andesite|diorite|granite|tuff|blackstone|dirt|netherrack)$/;
const SHIELD_RANK = (id: string) => (/obsidian/.test(id) ? 0 : /end_stone/.test(id) ? 1 : /netherrack|dirt/.test(id) ? 3 : 2);
const CARDINALS = [[1, 0, "east"], [-1, 0, "west"], [0, 1, "south"], [0, -1, "north"]] as const;

export { dragonHead } from "./dragon.js";

interface BedSpot {
  head: Pos;
  foot: Pos;
  facing: string;
  /** Distance of the bed's head half from the dragon's head, plus 0.4 a support block (the ranking). */
  gap: number;
  /** Blocks to place under the foot half first, bottom up, and of what. */
  support: Pos[];
  block?: string;
}

export interface BedBombOptions {
  maxSeconds?: number;
  minHealth?: number;
  /** Eat before a bed below this health. */
  bombHealth?: number;
  /** Wall the waiting spot's side toward the fountain, two high, with pillar blocks (blast shield). */
  shield?: boolean;
}

/**
 * The speedrunner's kill: when the dragon perches on the exit fountain, a bed set off by its head. A bed explodes
 * when used in the End (power 5, the bed's head half its centre), the blast takes its damage off the dragon whole on
 * its head (a quarter on the other parts), and arrows do nothing to a perched dragon. Waits BOMB_FROM out from the
 * fountain behind a two-high wall toward it, steps out of the breath, and when the dragon has perched puts a bed on
 * the ground under its head (the foot half toward the player) and clicks it. A perched dragon that takes 50 damage
 * flies off; the next perch, the next bed. The crystals must be gone first: one heals it 2 health a second.
 */
export async function bedBomb(rt: AgentRuntime, ctx: JobContext, opts: BedBombOptions = {}): Promise<string> {
  const minHealth = opts.minHealth ?? 6;
  const bombHealth = opts.bombHealth ?? BOMB_HEALTH;
  const deadline = Date.now() + (opts.maxSeconds ?? 900) * 1000;
  const self0 = await rt.body.self();
  if (!/the_end$/.test(self0.dimension ?? "")) throw new JobFailure("the dragon is in the End: go through the end portal first");
  const beds = async () => Object.entries(await rt.body.itemCounts()).filter(([id]) => BED_ITEM.test(id)).reduce((n, [, c]) => n + c, 0);
  const beds0 = await beds();
  if (beds0 === 0) throw new JobFailure("no bed in the inventory: craft beds (3 wool of one colour + 3 planks each) in the Overworld");
  const crystals = (await rt.body.entities(160, ["object"])).filter((e) => e.type === CRYSTAL);
  if (crystals.length) {
    throw new JobFailure(`${crystals.length} end crystal${crystals.length === 1 ? "" : "s"} left (${crystals.slice(0, 4).map((c) => fmtPos(c)).join(", ")}): ` +
      "they heal the dragon 2 health a second, more than a bed takes off between two perches; shoot_crystals and break_cages first");
  }
  // The fountain: the bedrock column at 0 0, four blocks up from the portal; the dragon perches on its top.
  const column = await rt.body.blocks(Array.from({ length: 90 }, (_, k) => ({ x: 0, y: 120 - k, z: 0 })));
  const topIdx = column.findIndex((b) => b.id === "minecraft:bedrock");
  if (topIdx < 0) throw new JobFailure("cannot see the exit fountain (the bedrock column at 0 0): travel_to 0 64 0 first");
  const pillarTop = 120 - topIdx;
  const perchY = pillarTop + 1;
  const portalY = pillarTop - 3;

  const free = (b: BlockProbe | undefined) => !!b && b.loaded !== false && (b.air === true || FIRE_BLOCK.test(b.id ?? ""));
  const solid = (b: BlockProbe | undefined) => !!b && b.loaded !== false && !b.air && !FIRE_BLOCK.test(b.id ?? "") && (b.height ?? 1) > 0;
  const k3 = (x: number, y: number, z: number) => `${x},${y},${z}`;
  const probe = async (cells: Pos[]) => {
    const out = new Map<string, BlockProbe>();
    for (let i = 0; i < cells.length; i += 500) {
      const part = cells.slice(i, i + 500);
      (await rt.body.blocks(part)).forEach((b, j) => out.set(k3(part[j]!.x, part[j]!.y, part[j]!.z), b));
    }
    return out;
  };
  /** Feet height of standable ground in the column near the portal's height, or undefined (the void, a wall). */
  const groundIn = (m: Map<string, BlockProbe>, x: number, z: number, hi: number, lo: number) => {
    for (let y = hi; y >= lo; y--) if (free(m.get(k3(x, y, z))) && free(m.get(k3(x, y + 1, z))) && solid(m.get(k3(x, y - 1, z)))) return y;
    return undefined;
  };

  /** The wall of a bed spot: the cells of the ring round it that face the fountain (bearing ux uz out), two high. */
  const wallCells = (w: { x: number; z: number }, gy: number, ux: number, uz: number): Pos[] => {
    const cells: Pos[] = [];
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      if ((dx || dz) && (dx * -ux + dz * -uz) / Math.hypot(dx, dz) > 0.5) cells.push({ x: w.x + dx, y: gy, z: w.z + dz }, { x: w.x + dx, y: gy + 1, z: w.z + dz });
    }
    return cells;
  };
  // The waiting spot: BOMB_FROM out on the player's side, ground under it and under the head's place on that line.
  let wait: Pos | undefined;
  let shieldCells: Pos[] = [];
  let bearing: [number, number] = [1, 0];
  let safe: Pos | undefined;
  /** The waiting spot BOMB_FROM out on the bearing nearest the player's with ground there and under the head; not `skip`. */
  const pickHome = async (from: Pos, skip?: Pos): Promise<boolean> => {
    const a0 = Math.atan2(from.z - 0.5, from.x - 0.5);
    for (const k of [0, 1, -1, 2, -2, 3, -3, 4, -4, 6, -6, 8, -8, 10, -10, 12]) {
      const a = a0 + (k * Math.PI) / 12;
      const [ux, uz] = [Math.cos(a), Math.sin(a)];
      const w = { x: Math.floor(0.5 + ux * BOMB_FROM), z: Math.floor(0.5 + uz * BOMB_FROM) };
      const h = { x: Math.floor(0.5 + ux * HEAD_OUT), z: Math.floor(0.5 + uz * HEAD_OUT) };
      const sc = { x: Math.floor(0.5 + ux * SAFE_OUT), z: Math.floor(0.5 + uz * SAFE_OUT) };
      const cells: Pos[] = [];
      for (const c of [w, h, sc]) for (let y = portalY - 8; y <= portalY + 5; y++) cells.push({ x: c.x, y, z: c.z });
      const m = await probe(cells);
      const gw = groundIn(m, w.x, w.z, portalY + 3, portalY - 3);
      const gh = groundIn(m, h.x, h.z, portalY + 2, portalY - 6);
      if (gw === undefined || gh === undefined) continue;
      if (skip && Math.floor(skip.x) === w.x && Math.floor(skip.z) === w.z) continue;
      wait = { x: w.x + 0.5, y: gw, z: w.z + 0.5 };
      bearing = [ux, uz];
      const gs = groundIn(m, sc.x, sc.z, portalY + 4, portalY - 4);
      safe = gs === undefined ? wait : { x: sc.x + 0.5, y: gs, z: sc.z + 0.5 };
      shieldCells = wallCells(w, gw, ux, uz);
      return true;
    }
    return false;
  };
  if (!(await pickHome(self0)) || !wait) throw new JobFailure(`no ground to stand on ${BOMB_FROM} blocks out from the fountain with ground under the dragon's head: travel_to 0 64 0 and retry`);
  let home: Pos = wait;
  /** Bed spots on the head's side when it faces away from the wall spot, walled as home is before a bed goes off there. */
  interface SideSpot { bomb: Pos; wait: Pos; wall: Pos[]; walled: boolean }
  const sides: SideSpot[] = [];
  /** The bed spot and the waiting spot on the bearing of the head (when it faces away from the wall), with ground. */
  const sideSpots = async (head: Pos): Promise<SideSpot | undefined> => {
    const d = Math.hypot(head.x - 0.5, head.z - 0.5) || 1;
    const [ux, uz] = [(head.x - 0.5) / d, (head.z - 0.5) / d];
    const b = { x: Math.floor(0.5 + ux * BOMB_FROM), z: Math.floor(0.5 + uz * BOMB_FROM) };
    const w = { x: Math.floor(0.5 + ux * SAFE_OUT), z: Math.floor(0.5 + uz * SAFE_OUT) };
    const cells: Pos[] = [];
    for (const c of [b, w]) for (let y = portalY - 6; y <= portalY + 5; y++) cells.push({ x: c.x, y, z: c.z });
    const m = await probe(cells);
    const gb = groundIn(m, b.x, b.z, portalY + 3, portalY - 3);
    const gw = groundIn(m, w.x, w.z, portalY + 4, portalY - 4);
    if (gb === undefined || gw === undefined) return undefined;
    return { bomb: { x: b.x + 0.5, y: gb, z: b.z + 0.5 }, wait: { x: w.x + 0.5, y: gw, z: w.z + 0.5 }, wall: wallCells(b, gb, ux, uz), walled: false };
  };
  /**
   * The exit portal lit round the fountain: the dragon is dead. A sitting dragon a bed kills skips the death flight's
   * health 1 and is gone from sight at once (BB1's ninth practice, 12-29: "dragon 65 → ?", and the job then waited
   * eight minutes for it).
   */
  const exitLit = async () =>
    (await rt.body.blocks([{ x: 1, y: portalY, z: 0 }, { x: -1, y: portalY, z: 0 }, { x: 0, y: portalY, z: 1 }, { x: 0, y: portalY, z: -1 }]).catch(() => [] as BlockProbe[]))
      .some((b) => /end_portal$/.test(b.id ?? ""));
  /** The next point toward `to` on the circle SAFE_OUT round the fountain: out first, then at most 30 degrees round. */
  const arcHop = (me: Pos, to: Pos, otherWay = false): Pos => {
    const r = Math.hypot(me.x - 0.5, me.z - 0.5);
    const am = Math.atan2(me.z - 0.5, me.x - 0.5);
    if (r < SAFE_OUT - 2) return { x: 0.5 + Math.cos(am) * SAFE_OUT, y: me.y, z: 0.5 + Math.sin(am) * SAFE_OUT };
    let d = Math.atan2(to.z - 0.5, to.x - 0.5) - am;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    if (Math.abs(d) <= 0.55) return to;
    const a = am + (otherWay ? -1 : 1) * Math.sign(d) * 0.5;
    return { x: 0.5 + Math.cos(a) * SAFE_OUT, y: me.y, z: 0.5 + Math.sin(a) * SAFE_OUT };
  };
  const near = (me: Pos, p: Pos, r = 1.5) => Math.hypot(me.x - p.x, me.z - p.z) <= r;
  /** The point at the ground's height in its column near the portal's (undefined over the void or in a wall). */
  const groundAt = async (p: Pos): Promise<Pos | undefined> => {
    const [x, z] = [Math.floor(p.x), Math.floor(p.z)];
    const cells: Pos[] = [];
    for (let y = portalY - 5; y <= portalY + 6; y++) cells.push({ x, y, z });
    const g = groundIn(await probe(cells), x, z, portalY + 4, portalY - 4);
    return g === undefined ? undefined : { x: x + 0.5, y: g, z: z + 0.5 };
  };
  /** A sprint there by the path finder, at most 4 s: what the walk said. */
  const dash = async (to: Pos): Promise<string> => {
    const err = await rt.body.pathTo(to, { reachRadius: 0.6, timeoutSeconds: 4, allowDig: false, allowPillar: false, sprint: true }).then(() => "", (e: unknown) => (e instanceof Error ? e.message : String(e)));
    return err || (await waitNavigation(rt, ctx, 4_000));
  };
  /** The dragon's head now, from its parts: null when it is off the fountain, undefined when its parts are out of sight. */
  const headNow = async (): Promise<Pos | null | undefined> => {
    const d = (await rt.body.entities(64, ["hostile"]).catch(() => [] as NearbyEntity[])).find((e) => /ender_dragon$/.test(e.type));
    if (!d || Math.hypot(d.x - 0.5, d.z - 0.5) > PERCH_NEAR || Math.abs(d.y - perchY) > 3) return null;
    return dragonHead(d, (await rt.body.entities(32, ["other"]).catch(() => [] as NearbyEntity[])).filter((e) => /ender_dragon$/.test(e.type)));
  };
  /** Where the head was when the bed was clicked (for the line on a bed that did no harm). */
  let clickHead: Pos | undefined;
  /** The sword's strike before the click (the kill as the player's): the part struck, "out of reach", or "". */
  let tapNote = "";

  let used = 0;
  let retreats = 0;
  let perches = 0;
  let dodged = 0;
  let doused = 0;
  let ate = 0;
  let lowest = self0.health;
  const damages: number[] = [];
  const dragonHp: { first?: number; last?: number } = {};
  let headSource = "";
  const summary = (why: string) => {
    const hp = dragonHp.first === undefined ? "" : `; dragon health ${dragonHp.first.toFixed(0)} → ${(dragonHp.last ?? dragonHp.first).toFixed(0)} of 200${damages.length ? ` (beds took ${damages.map((d) => d.toFixed(0)).join(", ")})` : ""}`;
    return `${why}: ${used} bed${used === 1 ? "" : "s"} set off in ${perches} perch${perches === 1 ? "" : "es"}${hp}; your health at the lowest ${lowest.toFixed(0)}` +
      `${ate ? `, ate ${ate}` : ""}${dodged ? `, stepped out of the breath ${dodged} time${dodged === 1 ? "" : "s"}` : ""}${doused ? `, put out fire ${doused} time${doused === 1 ? "" : "s"}` : ""}${retreats ? `, stepped back to heal ${retreats} time${retreats === 1 ? "" : "s"}` : ""}${headSource}`;
  };

  /** Out of the dragon's breath, to the clear spot round the cloud nearest the waiting spot, off the perch's push. */
  let clouds: NearbyEntity[] = [];
  // A dragon fireball's cloud grows from 3 to 7 over 30 s (the sitting flame's stays at 5): room for that.
  const reachOf = (e: NearbyEntity) => Math.max(e.radius ?? 3, Math.min(7, (e.radius ?? 3) + 2));
  /** In a cloud's reach as it will be (for where to wait), or as it is now (for whether to run). */
  const inBreath = (p: Pos) => clouds.some((e) => Math.hypot(e.x - p.x, e.z - p.z) <= reachOf(e) + BREATH_MARGIN && Math.abs(e.y - p.y) <= 2.5);
  const inBreathNow = (p: Pos) => clouds.some((e) => Math.hypot(e.x - p.x, e.z - p.z) <= (e.radius ?? 3) + BREATH_MARGIN && Math.abs(e.y - p.y) <= 2.5);
  /**
   * Out of a breath cloud by running straight (sprinting, jumping out of craters), not by the path finder: a dragon
   * fireball's cloud lands on the player and takes 3-6 a second through any armour. BB1 (12-29, the eighth practice)
   * stood in one for 5 s, 16 → 1, the path finder getting it 1 block out of a blast's crater.
   */
  /** The last run out of the breath, and where and since when the player has stood (see STILL_MAX_MS). */
  let escapedAt = 0;
  let stillFrom: { p: Pos; t: number } | undefined;
  let hopSide = 1;
  const outOfBreath = async (me: Pos & { health?: number }): Promise<boolean> => {
    const me0 = me.health ?? 0;
    clouds = (await rt.body.entities(BREATH_SEEN, ["object"])).filter((e) => /area_effect_cloud$/.test(e.type));
    if (!inBreathNow(me)) return false;
    const c = clouds.filter((e) => Math.abs(e.y - me.y) <= 2.5).sort((a, b) => Math.hypot(a.x - me.x, a.z - me.z) - Math.hypot(b.x - me.x, b.z - me.z))[0]!;
    // Past the radius it will grow to (clearOf: E4 2027-01-02 03:24 was hit on just out of one); the near ring only
    // when nothing out there is clear.
    const ringAt = (d: number) => Array.from({ length: 16 }, (_, k) => {
      const a = (k * Math.PI) / 8;
      return { x: c.x + Math.cos(a) * d, y: me.y, z: c.z + Math.sin(a) * d };
    }).filter((q) => !inBreath(q) && Math.hypot(q.x - 0.5, q.z - 0.5) >= 5 && Math.hypot(q.x - 0.5, q.z - 0.5) <= 40);
    const far = ringAt(clearOf(c));
    const ring = far.length ? far : ringAt(reachOf(c) + BREATH_MARGIN + 1.5);
    // Nearest first (the least time in the cloud), then toward the waiting spot.
    const cost = (q: Pos) => Math.hypot(q.x - me.x, q.z - me.z) + 0.3 * Math.hypot(q.x - safe!.x, q.z - safe!.z);
    const out = ring.sort((a, b) => cost(a) - cost(b))[0];
    if (!out) return false;
    await rt.body.navStop().catch(() => undefined);
    const t0 = Date.now();
    let p: SelfState = await rt.body.self();
    try {
      while (Date.now() - t0 < 3_000) {
        await rt.body.lookAt({ x: out.x, y: p.y + EYE_HEIGHT, z: out.z }).catch(() => undefined);
        await rt.body.setMovement({ forward: true, sprint: true, jump: true }).catch(() => undefined);
        await ctx.sleep(150);
        p = await rt.body.self();
        if (Math.hypot(p.x - out.x, p.z - out.z) < 1 || Math.hypot(p.x - c.x, p.z - c.z) >= Math.hypot(out.x - c.x, out.z - c.z) - 0.5) break;
      }
    } finally {
      await rt.body.stopMovement().catch(() => undefined);
    }
    if (dodged++ < 12) ctx.log(`ran out of the dragon's breath (radius ${(c.radius ?? 0).toFixed(1)} at ${fmtPos(c)}) to ${fmtPos(p)} in ${((Date.now() - t0) / 1000).toFixed(1)} s, health ${me0.toFixed(0)} → ${p.health.toFixed(0)}`);
    escapedAt = Date.now();
    stillFrom = undefined;
    return true;
  };
  /** Fire at the feet and round them (a bed's blast leaves fire, and fire does not go out with doFireTick off). */
  let douseAt = 0;
  const douse = async (me: Pos) => {
    if (Date.now() - douseAt < 600) return;
    douseAt = Date.now();
    const [fx, fy, fz] = [Math.floor(me.x), Math.floor(me.y), Math.floor(me.z)];
    const cells = [{ x: fx, y: fy, z: fz }, { x: fx, y: fy + 1, z: fz }, { x: fx + 1, y: fy, z: fz }, { x: fx - 1, y: fy, z: fz }, { x: fx, y: fy, z: fz + 1 }, { x: fx, y: fy, z: fz - 1 }];
    const fires = (await rt.body.blocks(cells).catch(() => [] as BlockProbe[])).filter((b) => FIRE_BLOCK.test(b.id ?? ""));
    for (const f of fires) {
      await rt.body.lookAt(centerOf(f)).catch(() => undefined);
      await rt.body.breakBlock(f).catch(() => undefined);
    }
    if (fires.length && doused++ < 3) ctx.log(`put out the fire at ${fires.map((f) => fmtPos(f)).join(", ")}`);
  };
  /**
   * Fire on the waiting spot (a bed's blast leaves it, and it never goes out with doFireTick off): the path finder
   * will not step in it. BB1's fourth bed (12-29) set the spot alight and the job then waited 5 minutes out in the
   * open ("no route toward 11 63 0"), the perched dragon turning its head after it. Put out from 3 off first.
   */
  let fireNoted = false;
  const clearHome = async () => {
    const [hx, hy, hz] = [Math.floor(home.x), Math.floor(home.y), Math.floor(home.z)];
    const cells = [{ x: hx, y: hy, z: hz }, { x: hx, y: hy + 1, z: hz }, ...CARDINALS.map(([dx, dz]) => ({ x: hx + dx, y: hy, z: hz + dz }))];
    const fires = (await rt.body.blocks(cells).catch(() => [] as BlockProbe[])).filter((b) => FIRE_BLOCK.test(b.id ?? ""));
    if (!fires.length) return;
    try {
      await travel(rt, ctx, home, { reach: 3, minHealth: 1, allowPillar: false, breathStop: false });
    } catch (err) {
      if (!(err instanceof JobFailure) || err.message.startsWith("stopped for safety")) throw err;
    }
    for (const f of fires) {
      await rt.body.lookAt(centerOf(f)).catch(() => undefined);
      await rt.body.breakBlock(f).catch(() => undefined);
    }
    if (!fireNoted) ctx.log(`put out the fire on the waiting spot at ${fires.map((f) => fmtPos(f)).join(", ")}`);
    fireNoted = true;
  };
  const toHome = async () => {
    try {
      await clearHome();
      await travel(rt, ctx, home, { reach: 0.8, minHealth: 1, allowPillar: false, breathStop: false });
    } catch (err) {
      if (!(err instanceof JobFailure) || err.message.startsWith("stopped for safety")) throw err;
      ctx.log(`could not get to the waiting spot ${fmtPos(home)}: ${err.message.slice(0, 120)}`);
      // The blasts dig craters and leave fire round it (BB1 12-29: two runs died out in the open, "no route toward
      // 11 63 0" for minutes): another spot on the ring, by where the player stands now.
      const old = home;
      if (await pickHome(await rt.body.self(), old)) {
        home = wait!;
        ctx.log(`moved the bed spot to ${fmtPos(home)} (waiting at ${fmtPos(safe!)})`);
        await shieldUp();
      }
    }
  };
  let shieldNoted = false;
  /**
   * Too hurt to set off a bed: eat, or with a full food bar (no eating then) walk RETREAT_R out on the waiting spot's
   * bearing and wait there for the health to come back. BB1 (12-29) stopped "for safety" at health 5 with 43 beef on
   * it and its food bar full, and died by the fountain with no job running.
   */
  const recover = async (me: SelfState, want: number): Promise<void> => {
    const food = me.food < 20 ? await eatBest(rt, ctx) : undefined;
    if (food) {
      ate++;
      return;
    }
    if (me.food < 18) throw new JobFailure(`stopped for safety: health ${me.health.toFixed(0)}, nothing to eat — ${summary("so far")}`);
    const back = { x: 0.5 + bearing[0] * RETREAT_R, y: home.y, z: 0.5 + bearing[1] * RETREAT_R };
    ctx.log(`health ${me.health.toFixed(0)} with a full food bar: back to ${fmtPos(back)} until it is ${want}`);
    retreats++;
    try {
      await travel(rt, ctx, back, { reach: 3, minHealth: 1, allowPillar: false, breathStop: false });
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
    }
    const until = Date.now() + 90_000;
    while (Date.now() < until) {
      ctx.checkpoint();
      const s2 = await rt.body.self();
      if (s2.health >= want) break;
      if (s2.food < 20 && (await eatBest(rt, ctx))) ate++;
      if (!(await outOfBreath(s2))) await ctx.sleep(500);
    }
  };
  /** The wall up (home's, or a side spot's): the number of its cells left open. */
  const shieldUp = async (cells: Pos[] = shieldCells): Promise<number> => {
    if (opts.shield === false || !cells.length) return 0;
    const m = await probe(cells);
    const gaps = cells.filter((c) => free(m.get(k3(c.x, c.y, c.z))));
    if (!gaps.length) return 0;
    const inv = await rt.body.inventory();
    const totals = new Map<string, number>();
    for (const st of [...inv.hotbar, ...inv.main]) if (SHIELD_BLOCK.test(st.id) || PILLAR_BLOCK.test(st.id)) totals.set(st.id, (totals.get(st.id) ?? 0) + st.count);
    const block = [...totals].filter(([, n]) => n >= gaps.length).sort((a, b) => SHIELD_RANK(a[0]) - SHIELD_RANK(b[0]) || b[1] - a[1])[0]?.[0]
      ?? [...totals].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (!block) {
      if (!shieldNoted) ctx.log("no blocks for the wall (cobblestone, end stone...): waiting without it");
      shieldNoted = true;
      return gaps.length;
    }
    let put = 0;
    const failed: string[] = [];
    // A blast's crater under the wall: its floor first (BB1 12-29: "could not wall 9 63 -2 NO_SUPPORT").
    const base = Math.min(...cells.map((c) => c.y));
    const under = gaps.filter((c) => c.y === base).map((c) => ({ x: c.x, y: c.y - 1, z: c.z }));
    const um = await probe(under);
    const fill = under.filter((c) => free(um.get(k3(c.x, c.y, c.z))));
    for (const c of [...fill, ...gaps.sort((a, b) => a.y - b.y)]) {
      await holdItem(rt, block).catch(() => undefined);
      const r = await rt.body.placeAt(c, block).catch((e: unknown) => ({ result: e instanceof Error ? e.message : String(e), placed: false }));
      if (r.placed === true || (r.placed !== false && /^success/i.test(r.result))) put++;
      else failed.push(`${fmtPos(c)} ${String(r.result).slice(0, 40)}`);
    }
    if (put) ctx.log(`walled the waiting spot's side toward the fountain: ${put} ${shortId(block)} (a shield from the blast)`);
    if (failed.length && !shieldNoted) ctx.log(`could not wall ${failed.slice(0, 3).join("; ")}`);
    if (failed.length) shieldNoted = true;
    const m2 = await probe(cells);
    return cells.filter((c) => free(m2.get(k3(c.x, c.y, c.z)))).length;
  };

  /** Out to the waiting spot, beyond the reach of the flame. */
  const toSafe = async () => {
    try {
      await travel(rt, ctx, safe!, { reach: 1, minHealth: 1, allowPillar: false, breathStop: false });
    } catch (err) {
      if (!(err instanceof JobFailure) || err.message.startsWith("stopped for safety")) throw err;
    }
  };
  /** The wall wants mending (a blast breaks cobblestone): from the bed spot, while the dragon is away. */
  const wallGaps = async () => {
    if (opts.shield === false || !shieldCells.length) return 0;
    const m = await probe(shieldCells);
    return shieldCells.filter((c) => free(m.get(k3(c.x, c.y, c.z)))).length;
  };

  await toHome();
  await shieldUp();
  await toSafe();
  ctx.log(`waiting at ${fmtPos(safe!)}, out of the flame's reach, for the dragon to perch on the fountain (its top at y ${pillarTop}); beds go off from ${fmtPos(home)} behind the wall; ${beds0} bed${beds0 === 1 ? "" : "s"}`);

  let last: Pos | undefined;
  let perchedSince = 0;
  let lastHead: Pos | undefined;
  let reachNote = "";
  let gone = 0;
  for (;;) {
    ctx.checkpoint();
    if (Date.now() > deadline) return summary("time limit");
    let me = await rt.body.self();
    lowest = Math.min(lowest, me.health);
    if (me.health <= minHealth) {
      await recover(me, bombHealth);
      continue;
    }
    const drag = (await rt.body.entities(192, ["hostile"])).find((e) => /ender_dragon$/.test(e.type));
    if (!drag) {
      if (dragonHp.last !== undefined && dragonHp.last <= 1) return summary("the dragon is dead");
      if (gone % 10 === 0 && dragonHp.first !== undefined && (await exitLit())) return summary("the dragon is dead (the exit portal is lit)");
      if (++gone % 50 === 1) ctx.progress("no dragon in sight");
      await ctx.sleep(200);
      continue;
    }
    gone = 0;
    if (drag.health !== undefined) {
      // The dragon dies at health 1 (its death flight): done.
      if (drag.health <= 1) {
        dragonHp.last = drag.health;
        return summary("the dragon is dying (its death flight takes 10 seconds)");
      }
      // Healed between two perches: a crystal is left somewhere.
      if (dragonHp.last !== undefined && drag.health >= dragonHp.last + 10) {
        const was = dragonHp.last;
        dragonHp.last = drag.health;
        return summary(`the dragon healed from ${was.toFixed(0)} to ${drag.health.toFixed(0)}: an end crystal is left (query_entities minecraft:end_crystal), destroy it and run bed_bomb again`);
      }
      dragonHp.first ??= drag.health;
      dragonHp.last = drag.health;
    }
    if (await outOfBreath(me)) continue;
    await douse(me);
    const still = last ? Math.hypot(drag.x - last.x, drag.y - last.y, drag.z - last.z) < 0.6 : false;
    last = { x: drag.x, y: drag.y, z: drag.z };
    // Still to start a perch (not one flying over the fountain), on the fountain to go on with it: a sitting dragon
    // seen from the client shifts a block now and then (practice 12-31: "perched" twice in one perch), and each break
    // sent the walk round to the head's side back to the waiting spot.
    const onFountain = Math.hypot(drag.x - 0.5, drag.z - 0.5) <= PERCH_NEAR && Math.abs(drag.y - perchY) <= 3;
    const perched = onFountain && (still || perchedSince > 0);
    if (!perched) {
      perchedSince = 0;
      lastHead = undefined;
      ctx.progress(`waiting for the perch · dragon ${drag.health?.toFixed(0) ?? "?"}/200 at ${drag.distance.toFixed(0)} m · ${await beds()} beds · health ${me.health.toFixed(0)}`);
      if (drag.distance > 40 && (await wallGaps()) > 0 && !inBreath(home)) {
        await toHome();
        await shieldUp();
        await toSafe();
        continue;
      }
      // Not long on one spot after a run out of the breath (the dragon aims its fireballs where the player stands: WB3
      // 2027-01-02 03:57 was hit on at the waiting spot after four runs out of clouds there): a hop along the circle.
      const moving = Date.now() - escapedAt < KEEP_MOVING_MS;
      if (moving) {
        if (!stillFrom || !near(me, stillFrom.p, 1.2)) stillFrom = { p: { x: me.x, y: me.y, z: me.z }, t: Date.now() };
        else if (Date.now() - stillFrom.t >= STILL_MAX_MS) {
          const a = Math.atan2(me.z - 0.5, me.x - 0.5);
          hopSide = -hopSide;
          const q = [hopSide, -hopSide].map((k) => ({ x: 0.5 + Math.cos(a + k * HOP_ANGLE) * SAFE_OUT, y: me.y, z: 0.5 + Math.sin(a + k * HOP_ANGLE) * SAFE_OUT })).find((q) => !inBreath(q));
          stillFrom = undefined;
          if (q) {
            await dash((await groundAt(q)) ?? q);
            continue;
          }
        }
      }
      const onCircle = Math.abs(Math.hypot(me.x - 0.5, me.z - 0.5) - SAFE_OUT) <= 2.5;
      if (inBreath(safe!)) {
        // A fireball's cloud on the waiting spot (it lasts 30 s): wait beside it, on the same circle.
        const a0 = Math.atan2(bearing[1], bearing[0]);
        const alt = [1, -1, 2, -2, 3, -3].map((k) => ({ x: 0.5 + Math.cos(a0 + k * 0.45) * SAFE_OUT, y: safe!.y, z: 0.5 + Math.sin(a0 + k * 0.45) * SAFE_OUT })).find((q) => !inBreath(q));
        if (alt && !near(me, alt, 2)) {
          await dash(alt);
          continue;
        }
      } else if (!near(me, safe!) && !(moving && onCircle)) {
        // Round the circle from the far side, not across by the fountain.
        // At the ground's height there: practice (12-31) stood by the fountain under a hovering dragon for minutes,
        // the path finder asked for a point in the ground ("No path found").
        const hop = arcHop(me, safe!);
        if (hop !== safe) await dash((await groundAt(hop)) ?? hop);
        else await toSafe();
        continue;
      }
      if (me.health < 10) {
        await recover(me, bombHealth);
        continue;
      }
      // Below 18 food the health does not come back by itself: E1 (12-31) waited out three perches at health 16, food
      // 17, a bed by a head turned away wanting 18.
      if (me.health < 20 && (me.health < 16 ? me.food < 20 : me.food < 18) && drag.distance > 40) {
        const food = await eatBest(rt, ctx);
        if (food) ate++;
      }
      await ctx.sleep(200);
      continue;
    }
    if (!perchedSince) {
      perchedSince = Date.now();
      perches++;
      ctx.log(`the dragon perched on the fountain (health ${drag.health?.toFixed(0) ?? "?"}, at ${drag.x.toFixed(1)} ${drag.y.toFixed(1)} ${drag.z.toFixed(1)}; the top at ${perchY})`);
    }
    const left = await beds();
    // E4 (2027-01-02 03:36) held by the fountain as this said, with the dragon perched, and died of its flame there.
    if (left === 0) return summary("out of beds") + ". Finish it with fight (hold true, types [\"ender_dragon\"]): while it perches, the hold waits out of its flame's reach (" + SAFE_OUT + " out from the fountain) and goes in to strike its head between two flames; do not stand by the fountain while it perches";
    if (me.health < bombHealth) {
      await recover(me, bombHealth + 2);
      continue;
    }
    // Where its head is: from its parts, else 6.5 out toward the player (it turns its head to the nearest one).
    const parts = (await rt.body.entities(32, ["other"])).filter((e) => /ender_dragon$/.test(e.type));
    let head = dragonHead(drag, parts);
    let fromParts = !!head;
    if (!head) {
      const d = Math.hypot(me.x - drag.x, me.z - drag.z) || 1;
      head = { x: drag.x + ((me.x - drag.x) / d) * HEAD_OUT, y: drag.y - 1, z: drag.z + ((me.z - drag.z) / d) * HEAD_OUT };
    }
    headSource = fromParts ? "; the head was found among the dragon's parts" : "; the head was estimated (no parts in sight): 6.5 out toward you";
    // It turns toward the player for about a second after landing: wait for the head to stand still.
    const steady = fromParts ? !!lastHead && Math.hypot(head.x - lastHead.x, head.z - lastHead.z) < 0.5 && Date.now() - perchedSince >= 300 : Date.now() - perchedSince >= 1300;
    lastHead = head;
    if (!steady) {
      await ctx.sleep(150);
      continue;
    }
    // From the bed spot behind the wall; with the head turned another way (it lands facing where it came from and turns
    // about 25 degrees a flame toward the player: BB1's ninth practice waited out three whole perches for it, E1 on
    // 12-31 three more), from a spot on the head's side, walled first like home: a bed there without the wall took
    // 20 → 2 in diamond (practice 12-31). Never in its flame: the dash goes in between two flames (the cloud is gone,
    // 3 s until the next) or right after the landing.
    let bombAt = home, waitAt = safe!;
    if (!(await bedSpot(head, drag, { ...me, x: home.x, y: home.y, z: home.z }))) {
      const say = (note: string) => {
        if (note !== reachNote) ctx.log(note);
        reachNote = note;
      };
      // A side spot walled at an earlier perch that reaches the head, else a new one on the head's bearing.
      let side: SideSpot | undefined;
      for (const s of sides) if (await bedSpot(head, drag, { ...me, x: s.bomb.x, y: s.bomb.y, z: s.bomb.z })) side ??= s;
      side ??= await sideSpots(head);
      if (!side) {
        say(`the head at ${fmtPos(head)} is out of reach from ${fmtPos(home)}: waiting for it to turn`);
        if (!near(me, safe!) && !inBreath(safe!)) await dash(safe!);
        else await ctx.sleep(200);
        continue;
      }
      // The walk round and the wall take a flame or two in the open: bombHealth + 2. Below 18 food the health never
      // comes back by itself, and E1 (12-31) re-announced the side spot for three perches at health 16, food 17,
      // never going: eat for it.
      if (me.health < AWAY_HEALTH) {
        const food = me.food < 20 && !inBreathNow(me) ? await eatBest(rt, ctx) : undefined;
        if (food) {
          ate++;
          say(`the head at ${fmtPos(head)} faces away from ${fmtPos(home)}: ate ${shortId(food)} before going round to its side (health ${Math.floor(me.health)})`);
          continue;
        }
        if (me.health < bombHealth + 2) {
          say(`the head at ${fmtPos(head)} faces away from ${fmtPos(home)}: waiting for the health to come back to ${bombHealth + 2} before going round to its side`);
          if (!near(me, safe!) && !inBreath(safe!)) await dash(safe!);
          else await ctx.sleep(200);
          continue;
        }
      }
      [bombAt, waitAt] = [side.bomb, side.wait];
      say(`the head at ${fmtPos(head)} faces away from ${fmtPos(home)}: going round to its side (the bed from ${fmtPos(bombAt)}${side.walled ? ", walled" : ""}, waiting at ${fmtPos(waitAt)})`);
      if (!near(me, bombAt, 0.9) && !near(me, waitAt, 2)) {
        // Round the circle out of the flame's reach, a hop at a time with the breath looked at between hops: the path
        // finder's way across the island (BB1's tenth practice, 12-29) went through the flame, 16 → 1 in 6 s.
        // The short way's next hop in a fireball's cloud (one by the waiting spot lasts 30 s): the long way round.
        // Each hop at the ground's height there (the player's own height asked the path finder for a point in the
        // ground on the island's slopes: practice 12-31 stood out a whole perch on "No path found").
        let moved = false;
        const tried: string[] = [];
        for (const q of [arcHop(me, waitAt), arcHop(me, waitAt, true)]) {
          const g = await groundAt(q);
          if (!g || inBreath(g)) {
            tried.push(`${fmtPos(q)} ${g ? "in the breath" : "no ground"}`);
            continue;
          }
          const why = await dash(g);
          const now = await rt.body.self();
          if (Math.hypot(now.x - me.x, now.z - me.z) >= 1) {
            moved = true;
            break;
          }
          tried.push(`${fmtPos(g)} ${why.slice(0, 60)}`);
        }
        if (!moved) {
          say(`could not walk round to the head's side from ${fmtPos(me)}: ${tried.join("; ")}`);
          await ctx.sleep(200);
        }
        continue;
      }
      if (!side.walled) {
        // The wall first, between two flames, then the bed if the flame is still off.
        if (inBreath(bombAt)) {
          await ctx.sleep(150);
          continue;
        }
        if (!near(me, bombAt, 0.9)) {
          await dash(bombAt);
          // Short of the spot (the walk cut off), the wall is out of reach from here (practice 12-31: OUT_OF_REACH
          // on all six, and the perch went by): again from the top of the loop.
          if (!near(await rt.body.self(), bombAt, 1.2)) continue;
        }
        const open = await shieldUp(side.wall);
        side.walled = open === 0;
        if (!sides.includes(side)) sides.push(side);
        if (!side.walled) {
          say(`could not wall the bed spot ${fmtPos(bombAt)} on the head's side (${open} open): no bed there without the wall`);
          await dash(waitAt);
          continue;
        }
        me = await rt.body.self();
      }
    }
    if (inBreath(bombAt)) {
      await ctx.sleep(150);
      continue;
    }
    if (!near(me, bombAt, 0.9)) {
      await dash(bombAt);
      me = await rt.body.self();
      // The head again after the dash (up to 4 s): it turns after the player, and the bed goes by where it is now.
      const now = await headNow();
      if (now === null) continue;
      if (now) head = now;
    }
    const spot = await bedSpot(head, drag, me);
    if (!spot) {
      await ctx.sleep(150);
      continue;
    }
    const before = drag.health;
    clickHead = undefined;
    const myBefore = me.health;
    const why = await setOff(spot);
    if (why) {
      ctx.log(`no bed went off at ${fmtPos(spot.head)}: ${why}`);
      await ctx.sleep(300);
      continue;
    }
    used++;
    // Out at once, past the flame's reach and away from the fire the blast left.
    await dash(waitAt);
    const dragAfter = (await rt.body.entities(192, ["hostile"])).find((e) => /ender_dragon$/.test(e.type));
    let after = dragAfter?.health;
    // Where its head was by then: two beds in E1 (12-30/31) went off 0.6 from where the head had been seen and did
    // nothing to it (193 → 193, 45 → 45), where others as close took 65.
    const headAfter = dragAfter ? dragonHead(dragAfter, (await rt.body.entities(32, ["other"]).catch(() => [] as NearbyEntity[])).filter((e) => /ender_dragon$/.test(e.type))) : undefined;
    if (after === undefined && (await waitFor(ctx, exitLit, 3_000, 300))) after = 0;
    me = await rt.body.self();
    lowest = Math.min(lowest, me.health);
    if (before !== undefined && after !== undefined) {
      damages.push(before - after);
      dragonHp.last = after;
    }
    // Set inside setOff (the control flow here does not see it).
    const atClick = clickHead as Pos | undefined;
    const tapped = tapNote as string;
    ctx.log(`bed ${used} at ${fmtPos(spot.head)}${spot.support.length ? ` on ${spot.support.length} block${spot.support.length === 1 ? "" : "s"}` : ""} (${(spot.gap - 0.4 * spot.support.length).toFixed(1)} from the head at ${head.x.toFixed(1)} ${head.y.toFixed(1)} ${head.z.toFixed(1)}): dragon ${before?.toFixed(0) ?? "?"} → ${after?.toFixed(0) ?? "?"}, your health ${myBefore.toFixed(0)} → ${me.health.toFixed(0)}${before !== undefined && after !== undefined && before - after < 1 && dragAfter ? ` (no harm to it: ${atClick ? `its head at the click ${atClick.x.toFixed(1)} ${atClick.y.toFixed(1)} ${atClick.z.toFixed(1)}, ` : ""}the dragon then at ${fmtPos(dragAfter)}${headAfter ? `, its head at ${headAfter.x.toFixed(1)} ${headAfter.y.toFixed(1)} ${headAfter.z.toFixed(1)}` : ""})` : ""}${tapped ? (tapped === "out of reach" ? "; the sword could not reach it before the click (a kill by the bed is no one's)" : `; the sword struck its ${tapped} first (a kill by the bed is yours)`) : ""}`);
    if (after === 0) return summary("the dragon is dead (the exit portal is lit)");
    if (after !== undefined && after <= 1) return summary("the dragon is dying (its death flight takes 10 seconds)");
  }

  /** Where the bed goes: its head half nearest the dragon's head, its foot half toward the player, on support, in reach. */
  async function bedSpot(head: Pos, drag: Pos, me: SelfState): Promise<BedSpot | undefined> {
    const [dx, dz] = [head.x - drag.x, head.z - drag.z];
    const out = Math.abs(dx) >= Math.abs(dz) ? CARDINALS[dx >= 0 ? 0 : 1] : CARDINALS[dz >= 0 ? 2 : 3];
    const facing = CARDINALS.find(([x, z]) => x === -out[0] && z === -out[1])![2];
    const hc = { x: head.x, y: head.y + 0.5, z: head.z };
    const top = Math.floor(hc.y);
    const cols: { x: number; z: number }[] = [];
    for (let ox = -1; ox <= 1; ox++) for (let oz = -1; oz <= 1; oz++) {
      const x = Math.floor(head.x) + ox, z = Math.floor(head.z) + oz;
      cols.push({ x, z }, { x: x + out[0], z: z + out[1] }, { x: x + 2 * out[0], z: z + 2 * out[1] }, { x: x + out[0] + out[1], z: z + out[1] + out[0] }, { x: x + out[0] - out[1], z: z + out[1] - out[0] });
    }
    const cells: Pos[] = [];
    const seen = new Set<string>();
    for (const c of cols) for (let y = top - 9; y <= top + 1; y++) {
      const key = k3(c.x, y, c.z);
      if (!seen.has(key)) {
        seen.add(key);
        cells.push({ x: c.x, y, z: c.z });
      }
    }
    const m = await probe(cells);
    const eye = { x: me.x, y: me.y + EYE_HEIGHT, z: me.z };
    const reach = (c: Pos) => Math.hypot(Math.max(c.x - eye.x, 0, eye.x - c.x - 1), Math.max(c.y - eye.y, 0, eye.y - c.y - 1), Math.max(c.z - eye.z, 0, eye.z - c.z - 1));
    const touches = (c: Pos) => me.x + 0.3 > c.x && me.x - 0.3 < c.x + 1 && me.z + 0.3 > c.z && me.z - 0.3 < c.z + 1 && me.y + 1.8 > c.y && me.y < c.y + 1;
    const spots: BedSpot[] = [];
    const gapOf = (h: Pos) => Math.hypot(h.x + 0.5 - hc.x, h.y + 0.5 - hc.y, h.z + 0.5 - hc.z);
    const inv = await rt.body.inventory();
    const stack = [...inv.hotbar, ...inv.main].filter((st) => SHIELD_BLOCK.test(st.id) || PILLAR_BLOCK.test(st.id)).sort((a, b) => b.count - a.count)[0];
    for (let ox = -1; ox <= 1; ox++) for (let oz = -1; oz <= 1; oz++) {
      const x = Math.floor(head.x) + ox, z = Math.floor(head.z) + oz;
      for (let y = top; y >= top - 8; y--) {
        const h = { x, y, z };
        const f = { x: x + out[0], y, z: z + out[1] };
        if (!free(m.get(k3(h.x, h.y, h.z)))) break;
        if (!free(m.get(k3(f.x, f.y, f.z)))) continue;
        const against = [{ x: f.x, y: f.y - 1, z: f.z }, { x: f.x + out[0], y: f.y, z: f.z + out[1] }, { x: f.x + out[1], y: f.y, z: f.z + out[0] }, { x: f.x - out[1], y: f.y, z: f.z - out[0] }];
        if (!against.some((c) => solid(m.get(k3(c.x, c.y, c.z))))) continue;
        if (touches(h) || touches(f) || reach(f) > BOMB_REACH || reach(h) > BOMB_REACH) break;
        spots.push({ head: h, foot: f, facing, gap: gapOf(h), support: [] });
        // On the ground the bed can lie 3 or 4 below the head (and lower in a blast's crater: BB1's beds 3.2 and 4.5
        // off took 41 and 30, one about 2 off took 57): raised on a block or two under its foot half, nearer.
        const support: Pos[] = [];
        // Not above the head's level: the dragon's own box (16 wide, from its feet up) is there, and a bed cannot go in it.
        for (let k = 1; k <= 2 && y + k <= top && stack && stack.count > k; k++) {
          const h2 = { x, y: y + k, z }, f2 = { x: f.x, y: y + k, z: f.z };
          if (!free(m.get(k3(h2.x, h2.y, h2.z))) || !free(m.get(k3(f2.x, f2.y, f2.z)))) break;
          if (touches(h2) || touches(f2) || reach(f2) > BOMB_REACH || reach(h2) > BOMB_REACH) break;
          support.push({ x: f.x, y: y + k - 1, z: f.z });
          spots.push({ head: h2, foot: f2, facing, gap: gapOf(h2) + 0.4 * k, support: [...support], block: stack.id });
        }
        break;
      }
    }
    return spots.sort((a, b) => a.gap - b.gap)[0];
  }

  /** Place a bed there and click it; an empty string when it went off, else why not. */
  async function setOff(s: BedSpot): Promise<string> {
    const inv = await rt.body.inventory();
    const bed = [...inv.hotbar, ...inv.main].find((i) => BED_ITEM.test(i.id))?.id;
    if (!bed) return "no bed left";
    for (const c of s.support) {
      await holdItem(rt, s.block!);
      const r = await rt.body.placeAt(c, s.block!).catch((e: unknown) => ({ result: e instanceof Error ? e.message : String(e), placed: false as boolean | null }));
      if (!(r.placed === true || (r.placed !== false && /^success/i.test(r.result)))) return `the block under the bed was not placed at ${fmtPos(c)} (${String(r.result).slice(0, 60)})`;
    }
    const isBed = async (c: Pos) => BED_ITEM.test((await rt.body.blocks([c]))[0]?.id ?? "");
    let placed = false;
    let why = "";
    // A reflex can take the hand between the hold and the click (the guard's sword, the shield, food): hold again.
    for (let t = 0; t < 3 && !placed; t++) {
      await holdItem(rt, bed);
      const r = await rt.body.placeAt(s.foot, `${bed}[part=foot,facing=${s.facing}]`).catch((e: unknown) => ({ result: e instanceof Error ? e.message : String(e), placed: false as boolean | null }));
      placed = r.placed === true || (r.placed !== false && /^success/i.test(r.result) && (await isBed(s.foot)));
      why = r.result;
      if (/OUT_OF_REACH|OCCUPIED|NO_SUPPORT|CANNOT_PLACE|NO_CLICK/i.test(r.result)) break;
    }
    if (!placed) return `the bed was not placed (${why.slice(0, 80)})`;
    // Clicked with the sword in hand, not a block: the bridge then waits no longer than a click takes.
    const sword = inv.hotbar.find((i) => /_sword$/.test(i.id));
    if (sword) await rt.body.selectHotbar(sword.slot).catch(() => undefined);
    clickHead = (await headNow()) ?? undefined;
    tapNote = "";
    const low = (await rt.body.entities(64, ["hostile"]).catch(() => [] as NearbyEntity[])).find((e) => /ender_dragon$/.test(e.type));
    if (low && low.health !== undefined && low.health <= KILL_TAP_HP) {
      const r: { ok?: boolean; part?: string } = await rt.body.attack(low.uuid).catch(() => ({ ok: false }));
      tapNote = r.ok === false ? "out of reach" : (r.part ?? "the dragon");
      // Past the 10 ticks in which a second hurt counts only above the first (the blast would lose the strike's
      // damage), well inside the 100 in which the kill is the player's.
      if (r.ok !== false) await ctx.sleep(Math.ceil(650 * TICK_SCALE));
    }
    // The click needs no sight of the bed (the wall stands between): the game checks only the reach.
    for (const c of [s.foot, s.head]) {
      await rt.body.lookAt(centerOf(c)).catch(() => undefined);
      await rt.body.placeBlock(c, "up").catch(() => undefined);
      if (await waitFor(ctx, async () => !(await isBed(s.head)) && !(await isBed(s.foot)), 1200, 100)) return "";
    }
    return "it stood there after two clicks";
  }
}
