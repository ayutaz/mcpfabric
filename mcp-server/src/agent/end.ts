/**
 * The late game as jobs: find the stronghold by throwing eyes of ender from two places and crossing the two
 * lines, and shoot the end crystals off their pillars with the bow. Only player actions: look, use an item,
 * hold and release the use key, walk.
 */
import type { NearbyEntity, SelfState } from "./body.js";
import { fmtPos, shortId, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { eatBest, holdItem, TICK_SCALE, travel, vitals } from "./skills.js";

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
  let bearing: number | undefined;
  const until = Date.now() + 2000;
  while (Date.now() < until && bearing === undefined) {
    await ctx.sleep(100);
    const eye = (await rt.body.entities(24, ["object"])).find((e) => e.type === EYE_ENTITY && !before.has(e.uuid));
    if (!eye) continue;
    if (eye.vx !== undefined && eye.vz !== undefined && Math.hypot(eye.vx, eye.vz) > 0.01) bearing = (Math.atan2(eye.vz, eye.vx) * 180) / Math.PI;
    else if (first && Math.hypot(eye.x - first.x, eye.z - first.z) > 0.3) bearing = (Math.atan2(eye.z - first.z, eye.x - first.x) * 180) / Math.PI;
    first ??= eye;
  }
  if (bearing === undefined) {
    throw new JobFailure("the eye did not fly (no stronghold in this dimension, or it was not thrown): try again in the open Overworld");
  }
  ctx.log(`eye from ${fmtPos(self)} flies ${bearing.toFixed(1)}° (${compass(bearing)})`);
  // It flies for about 4 s (80 ticks), then drops as an item or breaks (1 in 5).
  await ctx.sleep(4200 * TICK_SCALE + 300);
  let recovered = false;
  for (let i = 0; i < 6 && !recovered; i++) {
    const drop = (await rt.body.entities(24, ["item"])).find((e) => e.item?.id === EYE);
    if (!drop) {
      if (i >= 2) break;
      await ctx.sleep(400);
      continue;
    }
    const had = await count(rt, EYE);
    await rt.body.pathTo(drop, { reachRadius: 0.5, timeoutSeconds: 12 }).catch(() => undefined);
    await ctx.sleep(300);
    recovered = (await count(rt, EYE)) > had;
  }
  return { x: self.x, y: self.y, z: self.z, bearing, recovered };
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
  const baseline = opts.baseline ?? 120;
  const deadline = Date.now() + (opts.maxSeconds ?? 600) * 1000;
  const eyes0 = await count(rt, EYE);
  if (eyes0 < 2) throw new JobFailure(`need 2 eyes of ender to cross two throws (have ${eyes0})`);
  const a = await throwEye(rt, ctx);
  const side = ((a.bearing + 90) * Math.PI) / 180;
  const target = { x: Math.round(a.x + Math.cos(side) * baseline), y: Math.round(a.y), z: Math.round(a.z + Math.sin(side) * baseline) };
  ctx.progress(`first eye ${a.bearing.toFixed(1)}° (${compass(a.bearing)}); walking ${baseline} blocks sideways to ${fmtPos(target)}`);
  try {
    await travel(rt, ctx, target, { reach: 6, sprint: true });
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
  const hit = crossBearings(a, b);
  if (!hit) {
    return `the two lines are about parallel: the stronghold is far (over ~2000 blocks) to the ${compass(b.bearing)}. Travel 1000 blocks along ${b.bearing.toFixed(0)}° and run locate_stronghold again. ${throws}`;
  }
  const dist = Math.hypot(hit.x - here.x, hit.z - here.z);
  const dir = (Math.atan2(hit.z - here.z, hit.x - here.x) * 180) / Math.PI;
  return `stronghold at about ${Math.round(hit.x)} ${Math.round(hit.z)} (x z), ${dist.toFixed(0)} blocks ${compass(dir)} of you. ` +
    `travel_to it, then throw one eye there (use_item): when it goes down instead of away you are above it; dig a staircase down to its stone-brick rooms. ${throws}`;
}

// --- bow ----------------------------------------------------------------------------------------

/**
 * Elevation (degrees) that puts a full-power arrow on a target `dist` blocks away horizontally and `rise`
 * blocks above the bow, flattest arc first; undefined when out of range. Vanilla arrow motion per tick:
 * move, then speed × 0.99, then 0.05 down.
 */
export function bowElevation(dist: number, rise: number): number | undefined {
  let prev: { deg: number; err: number } | undefined;
  for (let deg = -30; deg <= 60; deg += 0.25) {
    const r = (deg * Math.PI) / 180;
    let [x, y, vx, vy] = [0, 0, 3 * Math.cos(r), 3 * Math.sin(r)];
    let err: number | undefined;
    for (let t = 0; t < 300; t++) {
      const nx = x + vx;
      if (nx >= dist) {
        err = y + (vy * (dist - x)) / vx - rise;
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
    if (Math.abs(err) < 0.15) return deg;
    if (prev && Math.sign(prev.err) !== Math.sign(err)) return prev.deg + ((deg - prev.deg) * -prev.err) / (err - prev.err);
    prev = { deg, err };
  }
  return undefined;
}

/** Draw the bow fully and shoot at `target` (feet of the target + `aimUp`). False when out of range. */
export async function shootAt(rt: AgentRuntime, ctx: JobContext, self: SelfState, target: Pos): Promise<boolean> {
  const eye = { x: self.x, y: self.y + EYE_HEIGHT - 0.1, z: self.z };
  const dist = Math.hypot(target.x - eye.x, target.z - eye.z);
  const deg = bowElevation(dist, target.y - eye.y);
  if (deg === undefined) return false;
  const r = (deg * Math.PI) / 180;
  const [ux, uz] = [(target.x - eye.x) / dist, (target.z - eye.z) / dist];
  await rt.body.lookAt({ x: eye.x + ux * Math.cos(r) * 10, y: self.y + EYE_HEIGHT + Math.sin(r) * 10, z: eye.z + uz * Math.cos(r) * 10 });
  await rt.body.startUsing();
  try {
    await ctx.sleep(1250 * TICK_SCALE + 150); // 20 ticks: full power
  } finally {
    await rt.body.stopUsing().catch(() => undefined);
  }
  return true;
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
  const left = async () => (await rt.body.entities(radius, ["object"])).filter((e) => e.type === CRYSTAL);
  for (;;) {
    ctx.checkpoint();
    const self = await vitals(rt, minHealth).catch(async (err) => {
      const food = await eatBest(rt, ctx);
      if (!food) throw err;
      ctx.log(`ate ${food}`);
      return rt.body.self();
    });
    const crystals = await left();
    const open = crystals.filter((c) => (misses.get(c.uuid) ?? 0) < 3 && !far.has(c.uuid));
    const summary = (why: string) => {
      const rest = crystals.length ? `; ${crystals.length} left: ${crystals.map((c) => `${fmtPos(c)}${(misses.get(c.uuid) ?? 0) >= 3 ? " (missed 3 times: caged or hidden)" : far.has(c.uuid) ? " (out of bow range)" : ""}`).join(", ")}` : "";
      return `${why}: ${destroyed} crystal${destroyed === 1 ? "" : "s"} destroyed with ${shots} arrow${shots === 1 ? "" : "s"}${rest}`;
    };
    if (crystals.length === 0) return summary("no crystal left in sight");
    if (open.length === 0) {
      return summary("nothing more to shoot from here") +
        ". For a caged or hidden one, walk to where its pillar top is in view, or pillar up next to its pillar and hit it from 4+ blocks (it explodes)";
    }
    if (Date.now() > deadline) return summary("time limit");
    if ((await count(rt, "minecraft:arrow")) === 0) return summary("out of arrows");
    await holdItem(rt, "minecraft:bow");
    const c = open[0]!;
    ctx.progress(`crystal at ${fmtPos(c)} · ${c.distance.toFixed(0)} m · ${destroyed} destroyed`);
    if (!(await shootAt(rt, ctx, self, { x: c.x, y: c.y + 1, z: c.z }))) {
      far.add(c.uuid);
      continue;
    }
    shots++;
    // Flight time: about distance / 2.5 ticks.
    await ctx.sleep(((c.distance / 2.5) * 50 + 400) * TICK_SCALE + 300);
    if ((await left()).some((e) => e.uuid === c.uuid)) misses.set(c.uuid, (misses.get(c.uuid) ?? 0) + 1);
    else {
      destroyed++;
      ctx.log(`crystal at ${fmtPos(c)} destroyed`);
    }
  }
}
