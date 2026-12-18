/**
 * Cast a Nether portal at a lava pool with two buckets, like a player: no mined obsidian, no diamond
 * pickaxe. Water reaching a lava SOURCE turns that block into obsidian where it stands, so each of the
 * ten frame blocks is cast in place: wall the cell in on five sides, pour lava into it, pour water into
 * the cell above it, pick the water up again and refill the lava bucket at the pool. The procedure and the
 * cast order follow AltoClef's ConstructNetherPortalBucketTask (MIT); every step is checked against the
 * world before the next one, and a run that stops (night, damage, a death) resumes at the same site.
 */
import type { BlockProbe } from "./body.js";
import { canStand, type Compiled, type Cell } from "./build.js";
import { distance, fmtPos, shortId, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { box, centerOf, eyeOf, Guard, holdItem, isNotFound, mineAt, probeAll, reachFor, travel, vitals, waitFor, waitNavigation } from "./skills.js";

const OBSIDIAN = "minecraft:obsidian";
const LAVA = "minecraft:lava";
const WATER = "minecraft:water";
const BUCKET = "minecraft:bucket";
const LAVA_BUCKET = "minecraft:lava_bucket";
const WATER_BUCKET = "minecraft:water_bucket";
const FLINT = "minecraft:flint_and_steel";
const PORTAL = "minecraft:nether_portal";
/** Mold blocks, best first: solid, not falling, not flammable. */
export const MOLD_ITEMS = [
  "minecraft:cobblestone",
  "minecraft:cobbled_deepslate",
  "minecraft:stone",
  "minecraft:deepslate",
  "minecraft:andesite",
  "minecraft:diorite",
  "minecraft:granite",
  "minecraft:tuff",
  "minecraft:blackstone",
  "minecraft:netherrack",
  "minecraft:dirt",
];
/** Mold blocks the whole frame takes at most (fewer when the ground already holds some). */
export const MOLD_NEEDED = 64;
const SITE_KEY = "portal.site";

/** Local frame coordinates: a = across the frame (the player stands at a < 0), y up, b along the frame. */
export interface Local {
  a: number;
  y: number;
  b: number;
}

/** The ten frame cells in cast order (bottom row, the two columns bottom-up, the top row). The bottom interior cell is (0,0,0). */
export const FRAME: Local[] = [
  { a: 0, y: -1, b: 0 },
  { a: 0, y: -1, b: 1 },
  { a: 0, y: 0, b: -1 },
  { a: 0, y: 1, b: -1 },
  { a: 0, y: 2, b: -1 },
  { a: 0, y: 0, b: 2 },
  { a: 0, y: 1, b: 2 },
  { a: 0, y: 2, b: 2 },
  { a: 0, y: 3, b: 0 },
  { a: 0, y: 3, b: 1 },
];
export const INTERIOR: Local[] = [0, 1, 2].flatMap((y) => [0, 1].map((b) => ({ a: 0, y, b })));
/**
 * Around one cell P: the five walls, the block the water is poured against (P + (1,1,0)), and the side
 * walls of the water cell and of the standing spot, so the poured water can only run out on the -a side,
 * away from the frame and from the pool (in a test it ran 3 blocks into the pool and turned the pool's top
 * into stone and obsidian).
 */
export const MOLD: Local[] = [
  { a: 0, y: -1, b: 0 },
  { a: 0, y: 0, b: -1 },
  { a: 0, y: 0, b: 1 },
  { a: -1, y: 0, b: 0 },
  { a: 1, y: 0, b: 0 },
  { a: 1, y: 1, b: 0 },
  { a: 0, y: 1, b: -1 },
  { a: 0, y: 1, b: 1 },
  { a: -1, y: 1, b: -1 },
  { a: -1, y: 1, b: 1 },
  { a: -2, y: 0, b: 0 },
  { a: -2, y: 1, b: 0 },
];
/**
 * Cleared around P: the cell, the two above it (the water goes into the first), the standing spot
 * P + (-1,1,0) and the way into it from behind, one block up: the player steps down from P + (-2,1,0)
 * (a block of MOLD). That step closes the basin the water is poured into (P + up and the standing spot,
 * walled on every side): in the test the water ran out of an open way in, fell down a step and kept going
 * after the bucket had taken its source back, into the lava pool, which it covered with obsidian.
 */
export const CLEAR: Local[] = [
  { a: 0, y: 0, b: 0 },
  { a: 0, y: 1, b: 0 },
  { a: 0, y: 2, b: 0 },
  { a: -1, y: 1, b: 0 },
  { a: -1, y: 2, b: 0 },
  { a: -2, y: 2, b: 0 },
  { a: -2, y: 3, b: 0 },
];
/** The two walls the buckets are clicked against: they must be plain blocks (see {@link clickable}). */
export const CLICKED: Local[] = [
  { a: 1, y: 0, b: 0 },
  { a: 1, y: 1, b: 0 },
];

/**
 * Whether a click with a bucket on this block reaches the bucket. Blocks with a use action take the click
 * themselves: in the first test the water bucket was clicked on deepslate redstone ore, which lit up and
 * kept the water in the bucket, three times in a row.
 */
export function clickable(id: string | undefined): boolean {
  if (!id) return false;
  if (/redstone_ore/.test(id)) return false;
  return /^minecraft:(stone|cobblestone|mossy_cobblestone|cobbled_deepslate|deepslate|infested_\w+|\w+_ore|granite|diorite|andesite|polished_\w+|tuff|calcite|dripstone_block|smooth_basalt|basalt|blackstone|netherrack|dirt|coarse_dirt|rooted_dirt|grass_block|podzol|mycelium|mud|packed_mud|clay|sandstone|red_sandstone|\w*terracotta|obsidian|crying_obsidian|\w+_planks|\w+_log|\w+_wood|\w*bricks|deepslate_tiles|end_stone|moss_block|amethyst_block|snow_block)$/.test(id);
}

/** Where the player stands to cast P, relative to P. */
export const STAND: Local = { a: -1, y: 1, b: 0 };

export interface Site {
  /** World position of the bottom interior cell. */
  origin: Pos;
  /** Quarter turns: 0 = a along +x and b along +z; each turn rotates clockwise seen from above. */
  rot: number;
  dim: string;
  lava: Pos;
  /** Lava sources seen when the site was chosen: refills probe these when none is in sight. */
  sources?: Pos[];
}

const add = (l: Local, d: Local): Local => ({ a: l.a + d.a, y: l.y + d.y, b: l.b + d.b });

/** World position of a local cell. */
export function toWorld(site: Pick<Site, "origin" | "rot">, l: Local): Pos {
  const { x, y, z } = site.origin;
  switch (((site.rot % 4) + 4) % 4) {
    case 0:
      return { x: x + l.a, y: y + l.y, z: z + l.b };
    case 1:
      return { x: x - l.b, y: y + l.y, z: z + l.a };
    case 2:
      return { x: x - l.a, y: y + l.y, z: z - l.b };
    default:
      return { x: x + l.b, y: y + l.y, z: z - l.a };
  }
}

/** The point on the face between cell `l` and its neighbour at a + 1: what the player clicks to fill `l`. */
export function facePoint(site: Pick<Site, "origin" | "rot">, l: Local): Pos {
  const c = centerOf(toWorld(site, l));
  const n = centerOf(toWorld(site, add(l, { a: 1, y: 0, b: 0 })));
  return { x: (c.x + n.x) / 2, y: (c.y + n.y) / 2, z: (c.z + n.z) / 2 };
}

const k = (p: Pos) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
const isFluid = (p: BlockProbe | undefined) => !!p?.id && /water|lava/.test(p.id);
const isSource = (p: BlockProbe | undefined) => p?.id === LAVA && (!p.state || /level=0\b/.test(p.state));
const solid = (p: BlockProbe | undefined) => !!p && p.loaded && !p.air && !isFluid(p) && (p.height ?? 1) > 0.5;

/**
 * The frame, the interior and the molds that stay, so reachFor never picks a standing spot inside them.
 * A mold that another cell clears again (a standing spot, the way into it) is only a wall for a while:
 * standing there is how the next cell gets cast.
 */
export function portalCells(site: Pick<Site, "origin" | "rot">): Compiled {
  const byKey = new Map<string, Cell>();
  const transient = new Set(FRAME.flatMap((f) => CLEAR.map((c) => k(toWorld(site, add(f, c))))));
  const put = (l: Local, want?: string) => {
    const p = toWorld(site, l);
    if (byKey.get(k(p))?.want) return;
    byKey.set(k(p), { ...p, char: want ? "#" : ".", ...(want ? { want: { id: want, props: {} } } : {}) });
  };
  for (const f of FRAME) for (const m of MOLD) if (!transient.has(k(toWorld(site, add(f, m))))) put(add(f, m), "minecraft:cobblestone");
  for (const f of FRAME) put(f, OBSIDIAN);
  for (const i of INTERIOR) put(i, undefined);
  const cells = [...byKey.values()];
  const xs = cells.map((c) => c.x);
  const ys = cells.map((c) => c.y);
  const zs = cells.map((c) => c.z);
  return {
    cells,
    byKey,
    spots: [],
    min: { x: Math.min(...xs), y: Math.min(...ys), z: Math.min(...zs) },
    max: { x: Math.max(...xs), y: Math.max(...ys), z: Math.max(...zs) },
  };
}

/** Every cell the build touches (frame, molds, cleared cells), with a margin of one: none may hold fluid. */
export function footprint(site: Pick<Site, "origin" | "rot">): Pos[] {
  const out = new Map<string, Pos>();
  for (let a = -2; a <= 2; a++) for (let y = -2; y <= 5; y++) for (let b = -2; b <= 3; b++) {
    const p = toWorld(site, { a, y, b });
    out.set(k(p), p);
  }
  return [...out.values()];
}

function moldItem(counts: Record<string, number>): string | undefined {
  return MOLD_ITEMS.find((id) => (counts[id] ?? 0) > 0);
}

function moldCount(counts: Record<string, number>): number {
  return MOLD_ITEMS.reduce((n, id) => n + (counts[id] ?? 0), 0);
}

/** Nearest lava source blocks the player can see, nearest first. */
/** Spots on solid ground, with no fluid at feet or head, from which the top of `src` is within reach. */
async function dipSpots(rt: AgentRuntime, src: Pos, self: Pos): Promise<Pos[]> {
  const around = await probeAll(rt, box({ x: src.x - 3, y: src.y - 1, z: src.z - 3 }, { x: src.x + 3, y: src.y + 4, z: src.z + 3 }));
  const probe = (p: Pos) => around.get(`${p.x},${p.y},${p.z}`);
  const top = { x: src.x + 0.5, y: src.y + 0.85, z: src.z + 0.5 };
  const dry = (p: Pos) => !isFluid(probe(p)) && !isFluid(probe({ x: p.x, y: p.y + 1, z: p.z }));
  return [...around.values()]
    .map((b) => ({ x: b.x, y: b.y, z: b.z }))
    .filter((p) => p.y >= src.y && canStand(probe, p) && dry(p) && distance(eyeOf({ x: p.x + 0.5, y: p.y, z: p.z + 0.5 }), top) <= 4)
    .sort((p, q) => distance(p, self) - distance(q, self));
}

/**
 * The sources a bucket can be dipped into (air above them: the top of the pool), nearest to the player
 * first. In the test the job took the sources nearest to the pool's centre, under the surface or out of
 * reach, used up its tries on them and gave up next to a pool full of lava.
 */
async function surface(rt: AgentRuntime, self: Pos, sources: Pos[]): Promise<Pos[]> {
  if (sources.length === 0) return [];
  const above = await rt.body.blocks(sources.slice(0, 256).map((s) => ({ x: s.x, y: s.y + 1, z: s.z })));
  // Flowing lava above is fine too: an empty bucket's ray goes through flowing fluid to the source under it
  // (in the test the top of the pool turned into flowing lava as its sources were taken).
  const open = sources.slice(0, 256).filter((_, i) => above[i]?.air === true || (above[i]?.id === LAVA && !isSource(above[i])));
  return (open.length > 0 ? open : sources).sort((p, q) => distance(p, self) - distance(q, self));
}

async function lavaSources(rt: AgentRuntime, near: Pos, radius: number): Promise<Pos[]> {
  const { scan } = await rt.observe({ radius: Math.max(1, Math.ceil(radius / 16)), find: [LAVA], findLimit: 128 });
  const found = (scan.found ?? []).filter((b) => distance(b, near) <= radius);
  if (found.length === 0) return [];
  const probes = await rt.body.blocks(found);
  return probes.filter(isSource).sort((p, q) => distance(p, near) - distance(q, near));
}

/**
 * A site next to the pool: the frame stands 3 to 10 blocks from a lava source, the pool behind it (+a: the
 * poured water runs out on the -a side), at the height that needs the least digging and filling, with no fluid anywhere in the
 * footprint (lava would flow into the molds, water would turn the pool next to it into obsidian).
 */
async function chooseSite(rt: AgentRuntime, ctx: JobContext, lava: Pos, self: Pos, dim: string): Promise<Site> {
  let best: { site: Site; score: number } | undefined;
  for (let rot = 0; rot < 4; rot++) {
    for (let dist = 3; dist <= 10; dist++) {
      for (let dy = -1; dy <= 3; dy++) {
        // The player stands at a < 0 and the water runs out there, so the pool lies behind the frame: a = +dist.
        const probe: Site = { origin: { x: 0, y: 0, z: 0 }, rot, dim, lava };
        const back = toWorld(probe, { a: dist, y: 0, b: 0 });
        const site: Site = { origin: { x: lava.x - back.x, y: lava.y + dy, z: lava.z - back.z }, rot, dim, lava };
        ctx.checkpoint();
        const cells = await probeAll(rt, footprint(site));
        const at = (l: Local) => cells.get(k(toWorld(site, l)));
        if ([...cells.values()].some((p) => !p.loaded || isFluid(p) || p.id === "minecraft:bedrock")) continue;
        // Ground under the frame, air where the frame and the interior go: fewer blocks to place and mine.
        let score = 0;
        for (let a = -1; a <= 1; a++) for (let b = -1; b <= 2; b++) if (solid(at({ a, y: -2, b }))) score += 2;
        for (const l of [...INTERIOR, ...FRAME.filter((f) => f.y >= 0), { a: -1, y: 0, b: 0 }, { a: -1, y: 1, b: 0 }]) {
          if (!solid(at(l))) score += 1;
        }
        score -= distance(toWorld(site, { a: -1, y: 0, b: 0 }), self) / 8 + dist / 2;
        if (!best || score > best.score) best = { site, score };
      }
    }
  }
  if (!best) throw new JobFailure(`no dry place for a portal within 10 blocks of the lava at ${fmtPos(lava)} — try another lava pool`);
  return best.site;
}

/** Place a mold block at `p`; when it would float, first a support under it (up to three deep). */
async function ensureSolid(rt: AgentRuntime, ctx: JobContext, plan: Compiled, p: Pos, keep: Set<string>, depth = 0): Promise<boolean> {
  const [b] = await rt.body.blocks([p]);
  if (solid(b)) return true;
  const item = moldItem(await rt.body.itemCounts());
  if (!item) throw new JobFailure(`out of mold blocks (cobblestone, cobbled deepslate, stone, dirt...): get ${MOLD_NEEDED} and run cast_portal again`);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!(await reachFor(rt, ctx, p, plan, attempt > 0)) && !(await approach(rt, ctx, p))) break;
    await holdItem(rt, item);
    const r = await rt.body.placeAt(p, item);
    if (/NO_SUPPORT/i.test(r.result)) {
      const below = { x: p.x, y: p.y - 1, z: p.z };
      if (depth >= 3 || keep.has(k(below)) || !(await ensureSolid(rt, ctx, plan, below, keep, depth + 1))) {
        ctx.log(`nothing to place a mold block against at ${fmtPos(p)}`);
        return false;
      }
      continue;
    }
    if (await waitFor(ctx, async () => solid((await rt.body.blocks([p]))[0]), 1500)) return true;
  }
  ctx.log(`could not place a mold block at ${fmtPos(p)}`);
  return false;
}

/**
 * Walk within reach of `p`, digging and pillaring if needed. {@link reachFor} only walks (it must not
 * break cells of a plan), and in the test the player ended up in a one-wide shaft it had pillared up for
 * a top cell, from which no spot was reachable without digging.
 */
async function approach(rt: AgentRuntime, ctx: JobContext, p: Pos): Promise<boolean> {
  try {
    await rt.body.pathTo(p, { reachRadius: 3, timeoutSeconds: 30, allowDig: true, allowPillar: true, allowSwim: false });
    await waitNavigation(rt, ctx, 35_000);
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  return distance(eyeOf(await rt.body.self()), centerOf(p)) <= 4.3;
}

/** Mine `p` unless it is air, fluid or obsidian of the frame. */
async function ensureClear(rt: AgentRuntime, ctx: JobContext, plan: Compiled, p: Pos): Promise<boolean> {
  const [b] = await rt.body.blocks([p]);
  if (!b || !b.loaded) {
    ctx.log(`cannot see the block at ${fmtPos(p)} (not loaded)`);
    return false;
  }
  if (b.air || isFluid(b) || (b.height ?? 1) <= 0.2) return true;
  if (b.id === OBSIDIAN) return true;
  if (await mineAt(rt, ctx, p, plan)) return true;
  if ((await approach(rt, ctx, p)) && (await mineAt(rt, ctx, p, plan))) return true;
  ctx.log(`could not clear ${shortId(b.id ?? "?")} at ${fmtPos(p)}`);
  return false;
}

/** Fill an empty bucket at the nearest reachable lava source. */
async function refillLava(rt: AgentRuntime, ctx: JobContext, site: Site, guard: Guard): Promise<void> {
  const tried = new Set<string>();
  for (let attempt = 0; attempt < 12; attempt++) {
    ctx.checkpoint();
    await guard.check();
    const self = await vitals(rt, 8);
    let sources = await surface(rt, self, (await lavaSources(rt, site.lava, 24)).filter((s) => !tried.has(k(s))));
    if (sources.length === 0 && site.sources?.length) {
      // Out of sight from here (behind the molds): the sources seen at the start, if they are still there.
      const probes = await rt.body.blocks(site.sources.filter((s) => !tried.has(k(s))));
      sources = await surface(rt, self, probes.filter(isSource));
    }
    if (sources.length === 0 && distance(self, site.lava) > 4) {
      try {
        await rt.body.pathTo(site.lava, { reachRadius: 3.5, timeoutSeconds: 30, allowDig: false, allowPillar: false, allowSwim: false });
        await waitNavigation(rt, ctx, 35_000);
      } catch (err) {
        if (!isNotFound(err)) throw err;
      }
      sources = await surface(rt, await rt.body.self(), (await lavaSources(rt, site.lava, 24)).filter((s) => !tried.has(k(s))));
    }
    const src = sources[0];
    if (!src) throw new JobFailure(`no lava source left within 24 blocks of ${fmtPos(site.lava)} to refill the bucket — the pool may be used up; newSite true at another pool`);
    if (attempt % 2 === 1 || attempt >= 4) tried.add(k(src)); // two tries for the first source, then one each
    ctx.progress(`refilling lava at ${fmtPos(src)}`);
    const top = { x: src.x + 0.5, y: src.y + 0.85, z: src.z + 0.5 };
    if (distance(eyeOf(self), top) > 4 || attempt > 0) {
      // Walk to a spot on solid ground next to the pool. A walk to the lava block itself stops anywhere
      // within its radius, and in the test it stopped on the far side of the molds, out of reach, again
      // and again. Digging is allowed (out of the casting pocket): the walker never digs next to a fluid.
      for (const spot of (await dipSpots(rt, src, self)).slice(0, 3)) {
        try {
          await rt.body.pathTo(spot, { reachRadius: 0.6, timeoutSeconds: 30, allowDig: true, allowPillar: true, allowSwim: false });
          await waitNavigation(rt, ctx, 35_000);
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
        if (distance(eyeOf(await rt.body.self()), top) <= 4.3) break;
      }
    }
    const here = await rt.body.self();
    if (distance(eyeOf(here), top) > 4.5) {
      ctx.log(`could not get within reach of the lava at ${fmtPos(src)} (stopped at ${fmtPos({ x: Math.floor(here.x), y: Math.floor(here.y), z: Math.floor(here.z) })})`);
      continue;
    }
    const before = (await rt.body.itemCounts())[LAVA_BUCKET] ?? 0;
    await holdItem(rt, BUCKET);
    await rt.body.lookAt(top);
    await rt.body.useItem();
    if (await waitFor(ctx, async () => ((await rt.body.itemCounts())[LAVA_BUCKET] ?? 0) > before, 1500)) {
      ctx.log(`filled the bucket at ${fmtPos(src)}`);
      return;
    }
  }
  throw new JobFailure("could not fill the bucket with lava (no source within reach)");
}

/** How far cast_portal looks for water to fill an empty bucket with. */
export const WATER_FILL_RADIUS = 24;

/**
 * Fill an empty bucket at the nearest water source in sight: R2 (12-19 03:29) stood by a pond with two empty
 * buckets for seven minutes of daylight trying to scoop it by hand and never did; cast_portal only said
 * "missing: a water bucket".
 */
async function fillWater(rt: AgentRuntime, ctx: JobContext): Promise<string> {
  const isWater = (b: BlockProbe | undefined) => b?.id === WATER && (!b.state || /level=0\b/.test(b.state));
  const tried = new Set<string>();
  for (let attempt = 0; attempt < 6; attempt++) {
    ctx.checkpoint();
    const self = await vitals(rt, 6);
    const { scan } = await rt.observe({ radius: 2, find: [WATER], findLimit: 128 });
    const found = (scan.found ?? []).filter((b) => distance(b, self) <= WATER_FILL_RADIUS && !tried.has(k(b)));
    const probes = found.length ? await rt.body.blocks(found) : [];
    const sources = probes.filter(isWater);
    const above = sources.length ? await rt.body.blocks(sources.map((s) => ({ x: s.x, y: s.y + 1, z: s.z }))) : [];
    const open = sources.filter((_, i) => above[i]?.air === true).sort((p, q) => distance(p, self) - distance(q, self));
    const src = open[0];
    if (!src) throw new JobFailure(`missing: a water bucket, and no still water in sight within ${WATER_FILL_RADIUS} blocks to fill the empty bucket at (find a pond, a river or the sea and run cast_portal again there)`);
    tried.add(k(src));
    ctx.progress(`filling a bucket with water at ${fmtPos(src)}`);
    const top = { x: src.x + 0.5, y: src.y + 0.85, z: src.z + 0.5 };
    if (distance(eyeOf(self), top) > 4) {
      for (const spot of (await dipSpots(rt, src, self)).slice(0, 3)) {
        try {
          await rt.body.pathTo(spot, { reachRadius: 0.6, timeoutSeconds: 30, allowDig: true, allowPillar: true, allowSwim: false });
          await waitNavigation(rt, ctx, 35_000);
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
        if (distance(eyeOf(await rt.body.self()), top) <= 4.3) break;
      }
    }
    if (distance(eyeOf(await rt.body.self()), top) > 4.5) continue;
    await holdItem(rt, BUCKET);
    await rt.body.lookAt(top);
    await rt.body.useItem();
    if (await waitFor(ctx, async () => ((await rt.body.itemCounts())[WATER_BUCKET] ?? 0) > 0, 1500)) return `filled a bucket with water at ${fmtPos(src)}`;
  }
  throw new JobFailure("missing: a water bucket, and could not fill one at the water in sight (no still water within reach)");
}

/**
 * Put back every missing wall on the pool side of the frame (a = +1, both rows of every frame cell). The
 * walker digs through them on the way to refill the bucket, since the pool lies behind the frame; in the
 * test the next pour then ran through such a hole into the pool and turned its whole top into obsidian, and
 * no lava was left to refill from. Best effort: a wall it cannot place is logged, the pour checks its own.
 */
async function sealBack(rt: AgentRuntime, ctx: JobContext, site: Site, plan: Compiled, keep: Set<string>): Promise<Pos[]> {
  // Only behind the cells already cast: the walls of the others are built with them, and a top-row wall
  // four blocks up cannot be placed before the frame below it stands.
  const cast = await rt.body.blocks(FRAME.map((f) => toWorld(site, f)));
  const back = FRAME.filter((_, i) => cast[i]?.id === OBSIDIAN)
    .flatMap((f) => CLICKED.map((c) => toWorld(site, add(f, c))))
    .filter((p) => !keep.has(k(p)));
  const probes = await rt.body.blocks(back);
  for (const [i, p] of back.entries()) {
    if (solid(probes[i])) continue;
    ctx.log(`closing a hole on the pool side at ${fmtPos(p)}`);
    await ensureSolid(rt, ctx, plan, p, keep);
  }
  if (!back.some((_, i) => !solid(probes[i]))) return [];
  // Look again after a moment: a block placed where the player stands is shown by the client and then
  // taken back by the server, and in the test the water ran out through exactly such a "closed" hole.
  await ctx.sleep(600);
  const again = await rt.body.blocks(back);
  return back.filter((_, i) => !solid(again[i]));
}

/** Walk to the spot the cell is cast from (its floor is the cell's own -a wall). */
/**
 * Sneak to the middle of `spot`. The walker stops anywhere within 0.6 of the goal, and in the test the
 * player stood 0.4 off the middle, its body over the wall next to it, which then could not be placed.
 */
async function center(rt: AgentRuntime, ctx: JobContext, spot: Pos): Promise<void> {
  for (let i = 0; i < 5; i++) {
    const s = await rt.body.self();
    const d = Math.hypot(spot.x + 0.5 - s.x, spot.z + 0.5 - s.z);
    if (d <= 0.12) return;
    await rt.body.lookAt({ x: spot.x + 0.5, y: s.y + 1.62, z: spot.z + 0.5 });
    try {
      await rt.body.setMovement({ forward: true, sneak: true });
      await ctx.sleep(Math.min(400, Math.max(60, d * 600)));
    } finally {
      await rt.body.stopMovement();
    }
    await ctx.sleep(150);
  }
}

async function stand(rt: AgentRuntime, ctx: JobContext, spot: Pos): Promise<boolean> {
  const at = (s: Pos) => Math.floor(s.x) === spot.x && Math.floor(s.z) === spot.z && Math.abs(s.y - spot.y) < 0.6;
  if (at(await rt.body.self())) {
    await center(rt, ctx, spot);
    return true;
  }
  try {
    // Pillaring is allowed (the higher cells stand 4 blocks up), and digging (underground the way in is
    // rock); a mold dug on the way is found missing before the pour, and the next try puts it back.
    await rt.body.pathTo(spot, { reachRadius: 0.4, timeoutSeconds: 30, allowDig: true, allowPillar: true, allowSwim: false });
    await waitNavigation(rt, ctx, 35_000);
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  if (!at(await rt.body.self())) return false;
  await center(rt, ctx, spot);
  return at(await rt.body.self());
}

/**
 * Lava sources a missed pour left within 2 blocks of the cell, nearest the cell first: the pool's own sources
 * (`known`) are not spills.
 */
export function spills(probes: BlockProbe[], cell: Pos, known: Set<string>): Pos[] {
  return probes
    .filter((b) => isSource(b) && !known.has(k(b)) && Math.max(Math.abs(b.x - cell.x), Math.abs(b.y - cell.y), Math.abs(b.z - cell.z)) <= 2)
    .map((b) => ({ x: b.x, y: b.y, z: b.z }))
    .sort((a, b) => distance(a, cell) - distance(b, cell));
}

/**
 * A pour that missed its cell put a lava source next to it, and it flows. On 12-11 it ran down from a cell four
 * blocks up onto the player, who burned to death in four seconds and lost everything. Scoop it back at once
 * (the bucket is empty now), or cover it with a mold block.
 */
async function takeBackSpill(rt: AgentRuntime, ctx: JobContext, site: Site, P: Pos): Promise<void> {
  if (((await rt.body.itemCounts())[LAVA_BUCKET] ?? 0) > 0) return; // the lava is still in the bucket
  const around: Pos[] = [];
  for (let dx = -2; dx <= 2; dx++) for (let dy = -2; dy <= 2; dy++) for (let dz = -2; dz <= 2; dz++) around.push({ x: P.x + dx, y: P.y + dy, z: P.z + dz });
  const known = new Set([...(site.sources ?? []), site.lava].map(k));
  for (const s of spills(await rt.body.blocks(around), P, known).slice(0, 3)) {
    const centre = { x: s.x + 0.5, y: s.y + 0.5, z: s.z + 0.5 };
    if ((await rt.body.itemCounts())[BUCKET]) {
      await holdItem(rt, BUCKET);
      await rt.body.lookAt(centre);
      await rt.body.useItem();
      if (await waitFor(ctx, async () => !isSource((await rt.body.blocks([s]))[0]), 800)) {
        ctx.log(`took the spilled lava back at ${fmtPos(s)}`);
        continue;
      }
    }
    const item = moldItem(await rt.body.itemCounts());
    if (item) {
      await holdItem(rt, item);
      await rt.body.placeAt(s, item).catch(() => undefined);
    }
    ctx.log(isSource((await rt.body.blocks([s]))[0]) ? `spilled lava at ${fmtPos(s)} is still there: keep away from it` : `covered the spilled lava at ${fmtPos(s)}`);
  }
}

/** Cast one frame cell; returns whether it is obsidian now. */
async function castCell(rt: AgentRuntime, ctx: JobContext, site: Site, plan: Compiled, cell: Local, guard: Guard): Promise<boolean> {
  const P = toWorld(site, cell);
  const above = toWorld(site, add(cell, { a: 0, y: 1, b: 0 }));
  const look = async () => (await rt.body.blocks([P, above])) as [BlockProbe, BlockProbe];
  let [p] = await look();
  if (p.id === OBSIDIAN) return true;
  ctx.progress(`casting ${fmtPos(P)}`);
  const keep = new Set(CLEAR.map((c) => k(toWorld(site, add(cell, c)))));
  // Start from the standing spot of the cell (digging the way there): from it the cell, its walls and its
  // clears are all within reach, so the walking-only reach of the steps below rarely has to move.
  await stand(rt, ctx, toWorld(site, add(cell, STAND)));
  // Clear first: a wall of this cell can be where the player stood for the last one, and the cleared
  // standing spot of this cell is where it is placed from.
  for (const c of CLEAR) {
    await guard.check();
    if (!(await ensureClear(rt, ctx, plan, toWorld(site, add(cell, c))))) return false;
  }
  for (const m of MOLD) {
    await guard.check();
    if (!(await ensureSolid(rt, ctx, plan, toWorld(site, add(cell, m)), keep))) return false;
  }
  [p] = await look();
  // Only a lava SOURCE in the cell turns into obsidian; flowing lava (from a gap) only makes cobblestone.
  if (!isSource(p)) {
    if (((await rt.body.itemCounts())[LAVA_BUCKET] ?? 0) === 0) await refillLava(rt, ctx, site, guard);
  }
  // Seal from the standing spot (away from the holes, which the walk back from the pool goes through), then
  // stand there again: placing the walls can move the player.
  await stand(rt, ctx, toWorld(site, add(cell, STAND)));
  const holes = await sealBack(rt, ctx, site, plan, keep);
  // Not fatal: the basin of this pour is walled on its own, the holes only matter for loose water.
  if (holes.length > 0) ctx.log(`the pool side is still open at ${holes.map(fmtPos).join(", ")}`);
  if (!(await stand(rt, ctx, toWorld(site, add(cell, STAND))))) {
    ctx.log(`could not stand at ${fmtPos(toWorld(site, add(cell, STAND)))} to cast ${fmtPos(P)}`);
    return false;
  }
  for (const c of CLICKED) {
    const at = toWorld(site, add(cell, c));
    const [b] = await rt.body.blocks([at]);
    if (b && solid(b) && !clickable(b.id)) {
      ctx.log(`replacing ${shortId(b.id ?? "?")} at ${fmtPos(at)}: a bucket click would not reach the bucket`);
      if (!(await mineAt(rt, ctx, at, plan)) || !(await ensureSolid(rt, ctx, plan, at, keep))) return false;
    }
  }
  // From the standing spot every wall is within reach: put back the ones the walk in broke.
  for (const m of MOLD) await ensureSolid(rt, ctx, plan, toWorld(site, add(cell, m)), keep);
  const walls = await rt.body.blocks(MOLD.map((m) => toWorld(site, add(cell, m))));
  const gap = walls.find((w) => !solid(w));
  if (gap) {
    ctx.log(`a wall of ${fmtPos(P)} is open at ${fmtPos(gap)}`);
    return false;
  }
  [p] = await look();
  if (!isSource(p)) {
    await holdItem(rt, LAVA_BUCKET);
    await rt.body.lookAt(facePoint(site, cell));
    await rt.body.useItem();
    if (!(await waitFor(ctx, async () => isSource((await look())[0]), 1500))) {
      ctx.log(`the lava did not go into ${fmtPos(P)}`);
      await takeBackSpill(rt, ctx, site, P);
      return false;
    }
  }
  await holdItem(rt, WATER_BUCKET);
  await rt.body.lookAt(facePoint(site, add(cell, { a: 0, y: 1, b: 0 })));
  await rt.body.useItem();
  // The lava turns into obsidian the moment the water touches it; every 50 ms the water stays it flows on,
  // and once it falls down a step it keeps going after the source is gone (in the test it reached the pool).
  const cast = await waitFor(ctx, async () => (await look())[0].id === OBSIDIAN, 1500, 50);
  // Take the water back whatever happened: the next cell needs it, and loose water floods the site.
  for (let i = 0; i < 3; i++) {
    const [, w] = await look();
    if (w.id !== WATER) break;
    await holdItem(rt, BUCKET);
    await rt.body.lookAt(centerOf(above));
    await rt.body.useItem();
    if (await waitFor(ctx, async () => ((await rt.body.itemCounts())[WATER_BUCKET] ?? 0) > 0, 1000)) break;
  }
  if (((await rt.body.itemCounts())[WATER_BUCKET] ?? 0) === 0) {
    throw new JobFailure(`lost the water: it is no longer in the bucket (look for a water source at ${fmtPos(above)} and refill it)`);
  }
  if (cast) ctx.log(`obsidian at ${fmtPos(P)}`);
  else ctx.log(`the water did not turn ${fmtPos(P)} into obsidian (it holds ${(await look())[0].state ?? "?"})`);
  return cast;
}

/** Lava closer than this is built at from where the player stands. */
export const NEAR_LAVA = 32;
/**
 * How far the job looks for lava when none is that close: the sight scan's reach (`sightRange` caps it;
 * only blocks with a face the player can see, so no x-ray). In the 24-hour runs the agents spent most of
 * the lava stage walking about in search of a pool and died on the way 37 times in 47.
 */
export const SEARCH_LAVA = 128;

/** The lava source to walk to: the nearest one in sight, or undefined. */
export function nearestLava(sources: Pos[], self: Pos): Pos | undefined {
  return [...sources].sort((p, q) => distance(p, self) - distance(q, self))[0];
}

export interface PortalOptions {
  /** A lava source to build next to; default: the nearest one in sight. */
  lava?: Pos;
  /** Forget the stored site and pick a new one. */
  newSite?: boolean;
  /** Walk into the lit portal. */
  enter?: boolean;
  /** Look for lava this far when none is within {@link NEAR_LAVA} blocks, and walk to it (0: do not). */
  searchRadius?: number;
  maxSeconds?: number;
}

/** Cast, light and (optionally) enter a Nether portal next to a lava pool. */
export async function castPortal(rt: AgentRuntime, ctx: JobContext, opts: PortalOptions = {}): Promise<string> {
  const deadline = Date.now() + (opts.maxSeconds ?? 900) * 1000;
  const world = await rt.world();
  const { self, at } = await rt.here();
  if (at.dim !== "minecraft:overworld") throw new JobFailure("cast the portal in the Overworld");
  let counts = await rt.body.itemCounts();
  // Two empty buckets (or one and lava): fill one with water here first.
  if (!counts[WATER_BUCKET] && (counts[BUCKET] ?? 0) >= (counts[LAVA_BUCKET] ? 1 : 2) && counts[FLINT] && moldCount(counts) >= 12) {
    ctx.log(await fillWater(rt, ctx));
    counts = await rt.body.itemCounts();
  }
  const missing: string[] = [];
  if (!counts[WATER_BUCKET]) missing.push("a water bucket");
  if (!counts[LAVA_BUCKET] && !counts[BUCKET]) missing.push("a second bucket (empty or with lava)");
  if (!counts[FLINT]) missing.push("flint and steel");
  if (moldCount(counts) < 12) missing.push(`mold blocks (cobblestone, cobbled deepslate, stone or dirt; up to ${MOLD_NEEDED})`);
  if (missing.length) throw new JobFailure(`missing: ${missing.join(", ")}`);

  let site = opts.newSite ? undefined : rt.kv.get<Site>(world, SITE_KEY);
  if (site && (site.dim !== at.dim || distance(site.origin, self) > 96)) site = undefined;
  if (!site) {
    let lava = opts.lava ?? (await lavaSources(rt, self, NEAR_LAVA))[0];
    let from: Pos = self;
    const search = opts.searchRadius ?? SEARCH_LAVA;
    if (!lava && search > NEAR_LAVA) {
      ctx.progress(`no lava within ${NEAR_LAVA} blocks: looking up to ${search} blocks`);
      const far = nearestLava(await lavaSources(rt, self, search), self);
      if (!far) {
        // Lava seen before (the map counts the lava surfaces a scan saw): where to go instead of a guess.
        const seen = rt.map.findResources(world, at.dim, ["minecraft:lava"], self, 3);
        const hint = seen.length
          ? `; the map saw lava at ${seen.map((r) => `~${r.chunk.cx * 16 + 8} ${r.chunk.y ?? 64} ${r.chunk.cz * 16 + 8} (${Math.round(r.distance)}m)`).join(", ")}: travel_to the nearest and run cast_portal again there`
          : "";
        throw new JobFailure(`no lava source in sight within ${search} blocks${hint || ": go where you can see lava (open high ground, the edge of a ravine or a cave mouth; pools are common in deserts, savannas and badlands) and run cast_portal again"}`);
      }
      ctx.progress(`walking to the lava at ${fmtPos(far)}`);
      await travel(rt, ctx, far, { reach: 6, allowSwim: false });
      from = await rt.body.self();
      lava = (await lavaSources(rt, from, NEAR_LAVA))[0];
      if (!lava) throw new JobFailure(`walked to the lava at ${fmtPos(far)} but no lava source is in sight from ${fmtPos(from)}: look around it and run cast_portal again`);
    }
    if (!lava) throw new JobFailure(`no lava source in sight within ${NEAR_LAVA} blocks: stand where you can see the lava pool (or pass lava)`);
    ctx.progress(`choosing a site next to the lava at ${fmtPos(lava)}`);
    site = await chooseSite(rt, ctx, lava, from, at.dim);
    site.sources = (await lavaSources(rt, lava, 24)).slice(0, 64).map((s) => ({ x: s.x, y: s.y, z: s.z }));
    rt.kv.set(world, SITE_KEY, site);
    ctx.log(`site: bottom interior cell ${fmtPos(site.origin)}, lava ${fmtPos(lava)}`);
  }
  const plan = portalCells(site);
  const guard = new Guard(rt, ctx);
  const failures = new Map<string, number>();
  for (;;) {
    ctx.checkpoint();
    if (Date.now() > deadline) throw new JobFailure(`time limit: ${await frameText(rt, site)} — run cast_portal again to go on at the same site`);
    await vitals(rt, 8);
    const probes = await rt.body.blocks(FRAME.map((f) => toWorld(site!, f)));
    const next = FRAME.find((_, i) => probes[i]?.id !== OBSIDIAN);
    if (!next) break;
    if (!(await castCell(rt, ctx, site, plan, next, guard))) {
      const key = k(toWorld(site, next));
      const n = (failures.get(key) ?? 0) + 1;
      failures.set(key, n);
      if (n >= 3) throw new JobFailure(`could not cast ${fmtPos(toWorld(site, next))} in 3 tries: ${await frameText(rt, site)} (newSite true picks another site)`);
    }
  }
  // Empty the inside, and the two columns in front of it that the player looks through.
  ctx.progress("clearing the inside of the frame");
  // Column by column from the spot in front of it, where all five blocks are within reach and in sight
  // (the lower one first, the front one before the one behind it). In the test the job mined them from
  // wherever the last cell had left the player, four blocks up, and could not reach them.
  for (const b of [0, 1]) {
    await guard.check();
    await stand(rt, ctx, toWorld(site, { a: -1, y: 0, b }));
    for (const l of [{ a: 0, y: 0, b }, { a: 0, y: 1, b }, { a: -1, y: 1, b }, { a: -1, y: 2, b }, { a: 0, y: 2, b }]) await ensureClear(rt, ctx, plan, toWorld(site, l));
  }
  for (const l of [...INTERIOR, ...INTERIOR.map((i) => add(i, { a: -1, y: 0, b: 0 }))]) {
    if (!(await ensureClear(rt, ctx, plan, toWorld(site, l)))) throw new JobFailure(`could not clear ${fmtPos(toWorld(site, l))} inside the frame`);
  }
  const inside = toWorld(site, { a: 0, y: 0, b: 0 });
  if ((await rt.body.blocks([inside]))[0]?.id !== PORTAL) {
    ctx.progress("lighting the portal");
    let lit = false;
    for (const spot of [{ a: -1, y: 0, b: 0 }, { a: -1, y: 0, b: 1 }, { a: -2, y: 0, b: 0 }]) {
      if (!(await stand(rt, ctx, toWorld(site, spot)))) continue;
      await holdItem(rt, FLINT);
      const floor = centerOf(toWorld(site, { a: 0, y: -1, b: spot.b }));
      await rt.body.lookAt({ x: floor.x, y: floor.y + 0.5, z: floor.z });
      await rt.body.useItem();
      if (await waitFor(ctx, async () => (await rt.body.blocks([inside]))[0]?.id === PORTAL, 2000)) {
        lit = true;
        break;
      }
    }
    if (!lit) throw new JobFailure(`the frame is complete at ${fmtPos(inside)} but did not light: use flint and steel on the top of a bottom obsidian, inside the frame`);
  }
  const where = `${fmtPos(inside)} (overworld)`;
  rt.memory.add(world, { kind: "place", title: "Nether portal", body: `lit portal; stand in ${where} to travel`, tags: ["portal"], pos: { dim: at.dim, ...inside } });
  if (!opts.enter) return `portal lit at ${where} and remembered; walk into it and stand still about 4 seconds`;
  ctx.progress("entering the portal");
  try {
    await rt.body.pathTo(inside, { reachRadius: 0.4, timeoutSeconds: 20, allowDig: false, allowPillar: false });
    await waitNavigation(rt, ctx, 25_000);
  } catch (err) {
    if (!isNotFound(err)) throw err;
  }
  const entered = await waitFor(ctx, async () => (await rt.body.self()).dimension !== "minecraft:overworld", 15_000, 500);
  return entered
    ? `portal lit at ${where}; you are in the Nether now: remember this spot as the way back before moving`
    : `portal lit at ${where} and remembered, but you are still in the Overworld: walk into it and stand still about 4 seconds`;
}

async function frameText(rt: AgentRuntime, site: Site): Promise<string> {
  const probes = await rt.body.blocks(FRAME.map((f) => toWorld(site, f)));
  const done = probes.filter((p) => p.id === OBSIDIAN).length;
  return `${done}/10 obsidian, frame at ${fmtPos(toWorld(site, { a: 0, y: 0, b: 0 }))}, ${shortId(LAVA)} at ${fmtPos(site.lava)}`;
}
