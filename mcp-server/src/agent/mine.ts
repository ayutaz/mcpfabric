/**
 * Branch mining as a job: the way players find ore they cannot see from the surface. A staircase down to
 * the ore's level (never straight down), then 1x2 tunnels back and forth three blocks apart, mining every
 * wanted ore that shows in the walls the tunnel opens (and the rest of its vein). Only the walls of cells
 * the player has dug out are looked at, so it sees no more than a player walking the tunnel would.
 */
import type { BlockProbe, NearbyEntity, SelfState } from "./body.js";
import { distance, fmtItems, fmtPos, fullId, shortId, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { centerOf, centreInCell, collect, craft, digDownHere, eatBest, eyeOf, fight, Guard, holdItem, pickUpDrops, PROVOKABLE, travel, vitals, waitFor, waitNavigation } from "./skills.js";
import { chunkOf, isWaterBiome } from "./worldmap.js";

export interface MineOptions {
  ores: string[];
  count: number;
  /** Level to tunnel at (feet). Default by ore: iron 16, gold -16, diamond/redstone -54, else 16. */
  y?: number;
  direction?: "north" | "south" | "east" | "west";
  /** Length of one tunnel leg before it turns into the next, three blocks over. */
  length?: number;
  maxSeconds?: number;
  minHealth?: number;
  /**
   * End as soon as a lava source comes into sight (a lava lake in a cave the tunnel opens into), with where it is:
   * cast_portal needs lava in sight, and the big lakes lie underground at y -55 (12-11: a whole day's walking on
   * the surface showed none).
   */
  stopAtLava?: boolean;
  /** Only dig the staircase down to `y`, then return (travel_to uses it to reach a place far below). */
  descendOnly?: boolean;
  /**
   * Keep the staircase down within `radius` blocks (each axis) of this column, turning clockwise at its edge: a
   * square spiral. 12-13: a staircase 79 blocks down to a furnace 6 blocks to the side ran 65 blocks past it, and
   * the way back from there found no route.
   */
  around?: { x: number; z: number; radius: number };
}

const REACH = 4.5;
const DIRS: Record<string, Pos> = { south: { x: 0, y: 0, z: 1 }, west: { x: -1, y: 0, z: 0 }, north: { x: 0, y: 0, z: -1 }, east: { x: 1, y: 0, z: 0 } };
const ORDER = ["south", "west", "north", "east"] as const;
const HAZARD = /water|lava|seagrass|kelp|bubble_column/;
const FILLER = /^minecraft:(cobblestone|cobbled_deepslate|dirt|netherrack|andesite|diorite|granite|tuff|stone)$/;
const TORCH = "minecraft:torch";
const PICK_TIER: Record<string, number> = {
  "minecraft:wooden_pickaxe": 0, "minecraft:golden_pickaxe": 0, "minecraft:stone_pickaxe": 1,
  "minecraft:iron_pickaxe": 2, "minecraft:diamond_pickaxe": 3, "minecraft:netherite_pickaxe": 4,
};
/** The pickaxe tier an ore needs to drop anything. */
const ORE_TIER: [RegExp, number][] = [[/diamond|emerald|redstone|^minecraft:(deepslate_)?gold_ore$/, 2], [/iron|copper|lapis/, 1], [/ancient_debris/, 3]];
/** Blocks that fall into a dug cell, onto the head of a player standing there (suffocation). */
const FALLING = /^minecraft:(gravel|sand|red_sand|suspicious_sand|suspicious_gravel|[a-z_]+_concrete_powder)$/;

const add = (a: Pos, b: Pos, k = 1): Pos => ({ x: a.x + b.x * k, y: a.y + b.y * k, z: a.z + b.z * k });
const up = (p: Pos, n = 1): Pos => ({ x: p.x, y: p.y + n, z: p.z });
const key = (p: Pos) => `${p.x},${p.y},${p.z}`;
const NEIGHBOURS: Pos[] = [
  { x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: -1, z: 0 }, { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 },
];

/** Both the stone and the deepslate variant of every ore asked for. */
export function oreIds(ores: string[]): string[] {
  const ids = new Set<string>();
  for (const o of ores) {
    let id = fullId(o);
    if (!/_ore$|ancient_debris$/.test(id)) id = `${id}_ore`;
    ids.add(id);
    if (/^minecraft:[a-z_]+_ore$/.test(id) && !id.startsWith("minecraft:deepslate_") && !/nether_|quartz/.test(id)) {
      ids.add(id.replace("minecraft:", "minecraft:deepslate_"));
    }
  }
  return [...ids];
}

export function defaultLevel(ids: string[]): number {
  if (ids.some((i) => /diamond|redstone/.test(i))) return -54;
  if (ids.some((i) => /gold/.test(i))) return -16;
  if (ids.some((i) => /lapis/.test(i))) return 0;
  return 16;
}

const solidFloor = (b: BlockProbe | undefined) => !!b && b.loaded && !b.air && (b.height ?? 1) > 0 && !HAZARD.test(b.id ?? "");

/** A click the game did not act on: nothing was placed (a dedicated server gives no read-back, only this). */
const NOT_PLACED = /^(NO_|OUT_|OCCUPIED|CANNOT|FAIL|PASS)/i;

/**
 * A block just placed at `cell` is there and stays: on a dedicated server placeAt answers `placed: null` and a click
 * the server refused shows only as the block missing (the client's predicted block is taken back a tick or two
 * later). D1 12-29: dig_tunnel walked onto such a floor 30 blocks over the lava sea.
 */
async function setAndStays(rt: AgentRuntime, ctx: JobContext, cell: Pos): Promise<boolean> {
  const solid = async () => solidFloor((await rt.body.blocks([cell]))[0]);
  if (!(await waitFor(ctx, solid, 800, 50))) return false;
  await ctx.sleep(150);
  return solid();
}

/** Pickaxe uses a block of the way back up: dig_up's staircase breaks up to three blocks a step. */
const CLIMB_USES = 3;

/** Above this the staircase passes the sea floor (oceans are 30 to 50 deep, the floor around y 20 to 45). */
const SEA_FLOOR_Y = 30;

/**
 * Start the staircase under land, not under the sea: on 12-12 four jobs in ten minutes started on cold_ocean chunks
 * at y 36 to 51 and ended "blocked on every side" after 0 to 15 steps, each digging a stone pickaxe's worth of blocks,
 * the player swept off the tunnel ("in the air" 8 blocks over it) and two dig_up runs stopped by water overhead.
 */
async function offTheSea(rt: AgentRuntime, ctx: JobContext): Promise<void> {
  const self = await rt.body.self();
  if (self.y < SEA_FLOOR_Y || self.dimension !== "minecraft:overworld") return;
  const world = await rt.world();
  const { cx, cz } = chunkOf(self);
  const biome = rt.map.get(world, self.dimension, cx, cz)?.biome;
  if (!isWaterBiome(biome)) return;
  const centre = (c: { cx: number; cz: number }) => ({ x: c.cx * 16 + 8, z: c.cz * 16 + 8 });
  const land = [...rt.map.around(world, self.dimension, cx, cz, 8).values()]
    .filter((c) => c.biome && !isWaterBiome(c.biome) && c.y !== null && c.y !== undefined)
    .sort((a, b) => Math.hypot(centre(a).x - self.x, centre(a).z - self.z) - Math.hypot(centre(b).x - self.x, centre(b).z - self.z))[0];
  if (!land) {
    throw new JobFailure(`the ${shortId(biome!)} is over this spot and no land is mapped within 128 blocks: a staircase here opens into the sea floor; travel to land first`);
  }
  const to = { ...centre(land), y: land.y! };
  ctx.log(`the ${shortId(biome!)} is over this spot: going to land at ${fmtPos(to)} (${shortId(land.biome!)}) to dig down there`);
  await travel(rt, ctx, to, { reach: 3 });
}

export async function branchMine(rt: AgentRuntime, ctx: JobContext, opts: MineOptions): Promise<string> {
  const ids = oreIds(opts.ores);
  const level = opts.y ?? defaultLevel(ids);
  const legLength = opts.length ?? 24;
  const minHealth = opts.minHealth ?? 8;
  const deadline = Date.now() + (opts.maxSeconds ?? 300) * 1000;
  const guard = new Guard(rt, ctx);
  let before = await rt.body.itemCounts();
  if (!Object.keys(before).some((id) => /_pickaxe$/.test(id))) throw new JobFailure("you have no pickaxe: craft one first");
  // A pickaxe below the ore's tier digs all the way down and then cannot take the ore (12-11: ten minutes lost).
  const tier = Math.max(...Object.keys(before).map((id) => PICK_TIER[id] ?? -1));
  const needs = Math.max(...ids.map((id) => ORE_TIER.find(([re]) => re.test(id))?.[1] ?? 0));
  // Going down for lava (stopAtLava) needs no ore tier: on 12-12 an iron pickaxe wore out, the dig to the lava lakes
  // was refused for diamond_ore, and the model went back up to y 16 for iron first (12 minutes).
  if (tier < needs && !opts.stopAtLava) {
    throw new JobFailure(`your best pickaxe cannot mine ${ids.map(shortId).join("/")}: craft a ${needs >= 2 ? "iron" : "stone"}_pickaxe first`);
  }
  if (tier < needs) ctx.log(`the pickaxes cannot take ${ids.map(shortId).join("/")}: going down for the lava only`);
  // A pickaxe that wears out deep down with no wood to make another leaves the player digging out by hand (12-13:
  // R2's iron pickaxe broke at y -16 with three iron ingots, one stick and one plank, and the climb took 25 minutes).
  const picks = Object.entries(before).filter(([id]) => /_pickaxe$/.test(id)).reduce((n, [, c]) => n + c, 0);
  const sticks = before["minecraft:stick"] ?? 0;
  const planks = Object.entries(before).filter(([id]) => /_planks$/.test(id)).reduce((n, [, c]) => n + c, 0);
  const logs = Object.entries(before).filter(([id]) => /_(log|stem)$/.test(id)).reduce((n, [, c]) => n + c, 0);
  const start0 = await rt.body.self();
  if (picks < 2 && sticks < 2 && planks < 2 && logs < 1 && start0.y - level > 16 && !/the_nether$/.test(start0.dimension)) {
    throw new JobFailure(`one pickaxe and no wood for another (sticks ${sticks}, planks ${planks}, logs ${logs}): get 2 logs (or craft a spare pickaxe) before going ${Math.round(start0.y - level)} blocks down, or a worn-out pickaxe leaves you digging back up by hand`);
  }
  // Iron-tier ore with only iron pickaxes: the tunnel is dug with them too and wears them out before any ore (R2
  // 12-14: three iron pickaxes, nine ingots, gone in an hour of tunnels for gold, 0 gold found). A stone pickaxe from
  // the cobblestone carried digs the tunnel; the iron one is kept for the ore.
  const stoneCarried = (before["minecraft:cobblestone"] ?? 0) + (before["minecraft:cobbled_deepslate"] ?? 0) + (before["minecraft:blackstone"] ?? 0);
  // Nothing to make a stone one from: the iron one would dig the whole tunnel (R2 12-14 07:26: no wood, 107 blocks
  // of tunnel, the iron pickaxe down to 8 uses and 0 gold). Get the wood first.
  if (needs >= 2 && !opts.stopAtLava && !Object.keys(before).some((id) => PICK_TIER[id] === 1) && (stoneCarried < 3 || !(sticks >= 2 || planks >= 2 || logs >= 1))) {
    throw new JobFailure(`only iron pickaxes and nothing to craft a stone one for the tunnel (cobblestone ${stoneCarried}, sticks ${sticks}, planks ${planks}, logs ${logs}): the tunnel would wear the iron one out before any ${ids.map(shortId)[0]} — get 2 logs and 3 cobblestone (or craft 2 stone_pickaxes) first`);
  }
  if (needs >= 2 && !opts.stopAtLava && !Object.keys(before).some((id) => PICK_TIER[id] === 1) && stoneCarried >= 3 && (sticks >= 2 || planks >= 2 || logs >= 1)) {
    try {
      await craft(rt, ctx, { item: "minecraft:stone_pickaxe", count: 1 });
      ctx.log("only iron pickaxes: crafted a stone_pickaxe for the tunnel, the iron one is kept for the ore");
      before = await rt.body.itemCounts();
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      ctx.log(`could not craft a stone_pickaxe for the tunnel: ${err.message.slice(0, 100)}`);
    }
  }
  if (!opts.descendOnly) await offTheSea(rt, ctx);
  // The best tool is chosen from the hotbar only: a pickaxe in the main inventory left ore "needing a better
  // pickaxe" in a real game. Bring the best one into the hotbar first.
  const best = Object.keys(before).filter((id) => PICK_TIER[id] !== undefined).sort((a, b) => PICK_TIER[b]! - PICK_TIER[a]!)[0]!;
  // The walker digs with the fastest tool in the hotbar: on 12-11 the iron pickaxe dug 88 blocks of stone on the
  // way down and was worn out before the first diamond, with two stone pickaxes unused. Dig with the cheapest
  // pickaxe that mines stone; keep the better ones out of the hotbar until ore needs them.
  // Not when looking for lava: there the ore is only a pretext, and a stone pickaxe dug deepslate at 8 to 12 s a
  // step against 2.4 s with the iron one (12-11).
  const digTier = opts.stopAtLava ? tier : Math.min(...Object.keys(before).map((id) => PICK_TIER[id]).filter((t): t is number => t !== undefined && t >= 1), tier);
  const digPick = Object.keys(before).find((id) => PICK_TIER[id] === digTier)!;
  /** Move the pickaxes better than the digging one out of the hotbar (to a free or non-tool slot of the main inventory). */
  const stow = async (): Promise<void> => {
    const inv = await rt.body.inventory();
    const used = new Set(inv.main.map((x) => x.slot));
    for (const h of inv.hotbar.filter((x) => (PICK_TIER[x.id] ?? -1) > digTier)) {
      const free = [...Array(27).keys()].map((i) => i + 9).find((i) => !used.has(i))
        ?? inv.main.find((x) => !/_(pickaxe|sword|axe|shovel|hoe)$|bucket|flint_and_steel|ender|blaze/.test(x.id))?.slot;
      if (free === undefined) return;
      used.add(free);
      await rt.body.swapSlots(h.slot, free);
    }
    await holdItem(rt, digPick);
  };
  /** Bring the best pickaxe into hand for ore the digging one cannot take. */
  let armed = false;
  const arm = async (): Promise<void> => {
    if (armed) return;
    armed = true;
    await holdItem(rt, best);
  };
  if (digTier < tier) await stow();
  else if (!(await rt.body.inventory()).hotbar.some((s) => s.id === best)) await holdItem(rt, best);

  const start = await rt.body.self();
  let dirIdx = opts.direction ? ORDER.indexOf(opts.direction) : Math.round((((start.yaw % 360) + 360) % 360) / 90) % 4;
  let feet: Pos = { x: Math.floor(start.x), y: Math.floor(start.y), z: Math.floor(start.z) };
  let ores = 0;
  let down = 0;
  let tunnel = 0;
  let turns = 0;
  let sinceTorch = 0;
  const seen = new Set<string>();
  const notes: string[] = [];

  const summary = async (why: string) => {
    const after = await rt.body.itemCounts();
    const gained: Record<string, number> = {};
    for (const [id, n] of Object.entries(after)) if (n - (before[id] ?? 0) > 0) gained[id] = n - (before[id] ?? 0);
    const steps = stats.walker + stats.hand;
    const pace = steps > 0 ? `; ${steps} steps (${stats.walker} dug by the walker, ${stats.hand} by hand), ${(stats.stepMs / steps / 1000).toFixed(1)} s each, ${(stats.wallMs / 1000).toFixed(0)} s on ore` : "";
    return `${why}: ${down} blocks down to y ${feet.y}, ${tunnel} blocks of tunnel; broke ${ores}/${opts.count} ${ids.map(shortId).join("/")} at ${fmtPos(feet)}; inventory +${fmtItems(gained) || "nothing"}${pace}${notes.length ? `\n${notes.slice(-4).join("; ")}` : ""}`;
  };

  /**
   * Stop while the pickaxes still hold out: in a real game a tunnel wore out the iron pickaxe and the stone one
   * the player made next broke 71 blocks into the climb back up. Ore needs a pickaxe of its tier, and the way up
   * needs CLIMB_USES uses a block (any pickaxe): dig_up's staircase breaks up to three blocks a step. R2 (12-17
   * 18:24) stopped 27 blocks down with 47 uses, "about what the way back up needs"; the pickaxe broke at y 60 and
   * the last 9 blocks by hand took 25 minutes of daylight.
   */
  const surfaceY = Math.floor(start.y);
  let wearChecked = 0;
  const wearStop = async (): Promise<string | undefined> => {
    if (++wearChecked % 4 !== 1) return undefined;
    const inv = await rt.body.inventory();
    const picks = [...inv.hotbar, ...inv.main].filter((s) => PICK_TIER[s.id] !== undefined);
    const left = (s: { damage?: number; maxDamage?: number }) => (s.maxDamage ? s.maxDamage - (s.damage ?? 0) : Infinity);
    // Going down for the lava only (no pickaxe of the ore's tier), any pickaxe digs on.
    const forOre = picks.filter((s) => PICK_TIER[s.id]! >= (tier < needs ? 0 : needs)).reduce((n, s) => n + left(s), 0);
    const all = picks.reduce((n, s) => n + left(s), 0);
    const depth = Math.max(0, surfaceY - feet.y);
    const climb = depth * CLIMB_USES + 10;
    const why =
      forOre < 12 ? `the pickaxe for ${ids.map(shortId).join("/")} is nearly worn out (${forOre} uses left): craft another before going on`
      : all < climb + 12 ? `the pickaxes have ${all} uses left, about what the ${depth} blocks back up need (up to ${CLIMB_USES} a block): dig_up now, or craft another pickaxe first`
      : undefined;
    return why && !(await rearm(why)) ? why : undefined;
  };

  /**
   * A stone pickaxe crafted on the spot from the cobblestone the tunnel gives, instead of ending the job. On 12-12
   * 26 of 63 jobs in twelve hours ended on a worn pickaxe, and the model crafted a stone pickaxe 67 times between
   * them, each a new job that walked back down. Only where a stone pickaxe will do (not for diamond or gold).
   */
  let rearms = 0;
  const rearm = async (why: string): Promise<boolean> => {
    if (needs > 1 || rearms >= 3) return false;
    const have = await rt.body.itemCounts();
    const stone = (have["minecraft:cobblestone"] ?? 0) + (have["minecraft:cobbled_deepslate"] ?? 0) + (have["minecraft:blackstone"] ?? 0);
    const wood = (have["minecraft:stick"] ?? 0) >= 2 || Object.entries(have).some(([id, n]) => n > 0 && /_(planks|log|stem)$/.test(id));
    if (stone < 3 || !wood) return false;
    rearms++;
    try {
      await craft(rt, ctx, { item: "minecraft:stone_pickaxe", count: (have["minecraft:stone_pickaxe"] ?? 0) + 1 });
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      notes.push(`could not craft a stone_pickaxe here: ${err.message.slice(0, 100)}`);
      return false;
    }
    ctx.log(`${why.split(":")[0]}: crafted a stone_pickaxe here and went on`);
    return true;
  };

  /** Where a job's time goes: steps by the walker or by hand, and mining ore (12-11: steps took 3 to 10 s). */
  const stats = { walker: 0, hand: 0, stepMs: 0, wallMs: 0 };

  /** Break one cell until it stays air (gravel and sand fall back in). */
  let lastMiss = "";
  const clear = async (cell: Pos): Promise<boolean> => {
    for (let tries = 0; tries < 12; tries++) {
      const [b] = await rt.body.blocks([cell], { tool: true });
      if (!b || !b.loaded) return false;
      if (b.air || (b.height ?? 1) === 0) return true;
      if (HAZARD.test(b.id ?? "")) return false;
      if (b.canHarvest === false && (b.hardness ?? 0) < 0) return false; // bedrock
      if (await creeperClose()) await defend();
      if (b.bestSlot !== undefined) await rt.body.selectHotbar(b.bestSlot);
      await rt.body.lookAt(centerOf(cell));
      await rt.body.breakBlock(cell);
      const limit = Math.min(20_000, 2000 + (b.hardness ?? 1) * 4000);
      const ok = await waitFor(ctx, async () => {
        const [n] = await rt.body.blocks([cell]);
        return !!n && (n.air === true || n.id !== b.id);
      }, limit);
      if (!ok) {
        await rt.body.stopBreaking().catch(() => undefined);
        lastMiss = `${shortId(b.id ?? "?")}${await miningResult(cell)}`;
        return false;
      }
    }
    return false;
  };

  /** How the mod's own mining of `cell` ended (its mining_finished event), for the notes. */
  const miningResult = async (cell: Pos): Promise<string> => {
    try {
      const { events } = await rt.body.events({ types: ["mining_finished"], limit: 20 });
      const e = [...events].reverse().find((v) => v.data?.x === cell.x && v.data?.y === cell.y && v.data?.z === cell.z);
      return e ? `, mining ended ${String(e.data?.result)} after ${String(e.data?.ticks)} ticks` : ", no mining result";
    } catch {
      return "";
    }
  };

  const anyFalling = async (cells: Pos[]): Promise<boolean> =>
    (await rt.body.blocks(cells)).some((b) => FALLING.test(b.id ?? ""));

  const clearAll = async (cells: Pos[]): Promise<boolean> => {
    for (const c of cells) if (!(await clear(c))) return false;
    return true;
  };

  /** Water or lava next to a cell about to be opened (other than the opened cells themselves). */
  /** Lava the tunnel turned away from: behind a wall it is out of sight, but cast_portal takes its position. */
  let lavaMet: Pos | undefined;
  const lavaAhead = async () => {
    const say = `lava next to the tunnel at ${fmtPos(lavaMet!)}: call cast_portal with lava {"x": ${lavaMet!.x}, "y": ${lavaMet!.y}, "z": ${lavaMet!.z}} from here`;
    return summary(say);
  };
  const hazardNear = async (cells: Pos[]): Promise<string | undefined> => {
    const open = new Set(cells.map(key));
    const around = cells.flatMap((c) => NEIGHBOURS.map((n) => add(c, n))).filter((p) => !open.has(key(p)));
    const probes = await rt.body.blocks([...cells, ...around]);
    const bad = probes.find((b) => HAZARD.test(b.id ?? ""));
    if (bad?.id === "minecraft:lava") lavaMet = { x: bad.x, y: bad.y, z: bad.z };
    return bad ? `${shortId(bad.id!)} at ${fmtPos(bad)}` : undefined;
  };

  /** Mine the wanted ores in the walls of the opened cells, following each vein while it stays in reach. */
  const mineWalls = async (opened: Pos[]): Promise<void> => {
    // The step may have worn the pickaxe out: the probe below asks whether a hotbar item can harvest the ore, and a
    // "no" leaves that ore behind for good (R2 12-14 13:55: three iron ores passed by as "needs a better pickaxe").
    await ensurePick();
    const queue = opened.flatMap((c) => NEIGHBOURS.map((n) => add(c, n))).filter((p) => !seen.has(key(p)));
    const carried = Object.values(await rt.body.itemCounts()).reduce((a, b) => a + b, 0);
    const mined: Pos[] = [];
    while (queue.length > 0 && ores < opts.count && mined.length < 24) {
      const batch = queue.splice(0, queue.length).filter((p) => !seen.has(key(p)));
      batch.forEach((p) => seen.add(key(p)));
      if (batch.length === 0) break;
      let probes = await rt.body.blocks(batch, { tool: true });
      if (!armed && digTier < needs && probes.some((b) => b.id && ids.includes(b.id))) {
        await arm();
        probes = await rt.body.blocks(batch, { tool: true });
      }
      const eye = eyeOf(await rt.body.self());
      for (const b of probes) {
        if (!b.id || !ids.includes(b.id)) continue;
        const cell = { x: b.x, y: b.y, z: b.z };
        if (distance(eye, centerOf(cell)) > REACH - 0.2) {
          notes.push(`${shortId(b.id)} at ${fmtPos(cell)} out of reach`);
          continue;
        }
        let harvests = b.canHarvest !== false;
        if (!harvests && tier >= needs) {
          // a pickaxe that mines it is in the main inventory: bring it into the hotbar and look again
          if (!armed) await arm();
          else await ensurePick();
          harvests = (await rt.body.blocks([cell], { tool: true }))[0]?.canHarvest !== false;
        }
        if (!harvests) {
          notes.push(`${shortId(b.id)} needs a better pickaxe`);
          continue;
        }
        if (!(await clear(cell))) continue;
        ores++;
        mined.push(cell);
        ctx.log(`broke ${shortId(b.id)} @ ${fmtPos(cell)}`);
        for (const n of NEIGHBOURS) {
          const p = add(cell, n);
          if (!seen.has(key(p))) queue.push(p);
        }
        if (ores >= opts.count) break;
      }
    }
    if (mined.length > 0) {
      await pickUpDrops(rt, ctx, mined, carried, Math.max(4, mined.length + 2));
      const back = await walkTo(feet);
      if (!back) ctx.log(`could not step back to the tunnel at ${fmtPos(feet)}`);
    }
    if (armed) {
      armed = false;
      await stow();
    }
  };

  const at = async (cell: Pos): Promise<boolean> => {
    const s = await rt.body.self();
    return Math.floor(s.x) === cell.x && Math.floor(s.z) === cell.z && Math.abs(s.y - cell.y) < 0.7;
  };

  /** The walker digs its way onto `cell`; true when the player stands there with the step's cells open. */
  const digTo = async (cell: Pos, cells: Pos[]): Promise<boolean> => {
    const from = await rt.body.self();
    try {
      await rt.body.pathTo({ x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 }, { reachRadius: 0.5, timeoutSeconds: 20, allowDig: true, allowPillar: false, allowSwim: false });
    } catch {
      return false;
    }
    if (!(await arrive(cell, 22_000, from))) return false;
    const open = await rt.body.blocks(cells);
    return open.every((b) => b.air || (b.height ?? 1) === 0);
  };

  const walkTo = async (cell: Pos): Promise<boolean> => {
    const from = await rt.body.self();
    try {
      await rt.body.pathTo({ x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 }, { reachRadius: 0.5, timeoutSeconds: 15, allowDig: false, allowPillar: false, allowSwim: false });
    } catch {
      return at(cell);
    }
    return arrive(cell, 17_000, from);
  };

  /**
   * Wait until the player stands in `cell`, then stop the walker. Waiting for the walker to end by itself cost
   * ~10 s a step in a real game (13 s a step in all): short of its 0.5 reach radius it never ends "reached", and
   * the wait only gave up after 8 s without progress.
   */
  const arrive = async (cell: Pos, timeoutMs: number, from: Pos): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    const off = (q: { x: number; z: number }): number => Math.hypot(q.x - (cell.x + 0.5), q.z - (cell.z + 0.5));
    // The next step is a block or two away. A walker that cannot dig straight there walks around instead: R2 (12-14
    // 08:47) ended up 27 and then 41 blocks from its staircase, and every cell after that was out of reach.
    const far = Math.max(off(from), 1.5) + 3;
    for (let poll = 0; ; poll++) {
      await guard.check();
      const s = await rt.body.self();
      if (off(s) > far) {
        await rt.body.navStop().catch(() => undefined);
        ctx.log(`the walker went around (to ${fmtPos(s)}) instead of digging to ${fmtPos(cell)}: stopped it and went back`);
        try {
          await rt.body.pathTo({ x: Math.floor(from.x) + 0.5, y: Math.floor(from.y), z: Math.floor(from.z) + 0.5 }, { reachRadius: 0.5, timeoutSeconds: 8, allowDig: false, allowPillar: false, allowSwim: false });
          await waitFor(ctx, async () => !(await rt.body.navStatus()).active, 8000);
        } catch {
          // stay: the next step digs from here or reports where the player is
        }
        return false;
      }
      // A dig can take 20 s: watch the health and the mobs while it runs, not only between steps.
      if (s.health <= minHealth) {
        await rt.body.navStop().catch(() => undefined);
        throw new JobFailure(`stopped for safety: health ${s.health.toFixed(0)}/20 (limit ${minHealth}) — retreat, eat or heal first; ${await summary("stopped")}`);
      }
      // A creeper every poll (at 2x its 1.5 s fuse is 0.75 s), other mobs every fourth.
      if ((await creeperClose()) || (poll % 4 === 3 && (await threatened()))) {
        await rt.body.navStop().catch(() => undefined);
        await defend();
        return at(cell);
      }
      const inside = Math.floor(s.x) === cell.x && Math.floor(s.z) === cell.z && Math.abs(s.y - cell.y) < 0.25;
      const st = await rt.body.navStatus();
      if (inside && (s.onGround || !st.active)) {
        if (st.active) await rt.body.navStop().catch(() => undefined);
        return true;
      }
      if (!st.active) return at(cell);
      if (Date.now() > deadline) {
        await rt.body.navStop().catch(() => undefined);
        return at(cell);
      }
      await ctx.sleep(150);
    }
  };

  /** A hostile mob close by, at about the tunnel's height (not a creeper: fighting it only sets it off). */
  /**
   * A creeper within 7 blocks. On 12-11 one blew up the staircase at y 41 and the player fell 27 blocks to its death:
   * checked only between steps and every fourth poll, the job never saw it coming.
   */
  const creeperClose = async (): Promise<boolean> =>
    (await rt.body.entities(8, ["hostile"]).catch(() => [])).some((m) => /creeper/.test(m.type) && m.distance <= 7);
  const threatened = async (): Promise<boolean> => {
    const mobs = await rt.body.entities(8, ["hostile"]).catch(() => []);
    return mobs.some((m) => m.distance <= (/creeper/.test(m.type) ? 5 : 6) && !PROVOKABLE.test(m.type));
  };
  /**
   * Deal with it, then pick the pickaxe up again. On 12-11 zombies came down a tunnel at y -56 while the job dug on
   * with the pickaxe in hand, and the player died with everything on it. A creeper is not fought: back away from it
   * (that day a chase after a skeleton ran into one). Fight only what is close, without long chases in the dark, and
   * stop when hurt: once a drowned had taken the health to 12, a zombie finished the player while it dug on.
   */
  const defend = async (): Promise<void> => {
    const mobs = await rt.body.entities(8, ["hostile"]).catch(() => []);
    const creeper = mobs.find((m) => /creeper/.test(m.type) && m.distance <= 7);
    if (creeper) {
      const me = await rt.body.self();
      const d = Math.max(0.5, Math.hypot(me.x - creeper.x, me.z - creeper.z));
      const away = { x: Math.floor(me.x + ((me.x - creeper.x) / d) * 8), y: Math.floor(me.y), z: Math.floor(me.z + ((me.z - creeper.z) / d) * 8) };
      ctx.log(`creeper at ${fmtPos(creeper)}: backing away to ${fmtPos(away)}`);
      try {
        await rt.body.pathTo(away, { reachRadius: 2, sprint: true, timeoutSeconds: 10, allowDig: false, allowPillar: false, allowSwim: false });
        await waitFor(ctx, async () => !(await rt.body.navStatus()).active, 9000);
      } catch {
        // no way back: fight what else is there
      }
    }
    // A pack is walled out while it is still a few blocks off, not fought: two or three zombies took a player with a
    // stone sword from 20 to 0 in ten seconds in a tunnel (R2 12-17 22:55, y 16), and by the time the fight gave up
    // at health 9 they stood in the cells the walls go in ("walled in with 1 blocks"). 41 of R2's 145 deaths were
    // zombies.
    const melee = (list: NearbyEntity[]) => list.filter((m) => !/creeper/.test(m.type) && !PROVOKABLE.test(m.type) && m.distance <= 6);
    const pack = melee(mobs);
    if (pack.length >= 2) {
      ctx.log(`${pack.length} ${shortId(pack[0]!.type)}${pack.length > 1 ? "s" : ""} within 6 blocks: walled in before they reach me, not fighting a pack`);
      await wallIn(true);
      const still = melee(await rt.body.entities(8, ["hostile"]).catch(() => [] as NearbyEntity[]));
      if (still.length >= 2) {
        const me = await rt.body.self();
        throw new JobFailure(`stopped for safety: walled in at ${Math.floor(me.x)} ${Math.floor(me.y)} ${Math.floor(me.z)} with ${still.length} ${shortId(still[0]!.type)}s outside — stay inside until they go (wait, then branch_mine again), never break out into a pack; ${await summary("stopped")}`);
      }
    }
    if (melee(await rt.body.entities(8, ["hostile"]).catch(() => [] as NearbyEntity[])).length) {
      ctx.log("hostile mobs close: fighting them first");
      try {
        await fight(rt, ctx, { radius: 5, maxSeconds: 30, minHealth: 10, fightOn: false });
      } catch (e) {
        if (!(e instanceof JobFailure)) throw e;
      }
    }
    if ((await rt.body.self()).health <= 12) await wallIn();
    await holdItem(rt, digPick).catch(() => undefined);
    const me = await rt.body.self();
    if (me.health <= 12 && (me.food ?? 20) < 18) {
      throw new JobFailure(`stopped for safety: health ${me.health.toFixed(0)}/20 after a fight and food ${me.food} (below 18 the health does not come back) — eat, then go on; ${await summary("stopped")}`);
    }
  };
  /**
   * Hurt in a tunnel: block the open cells around the player (the guard reflex hits whatever stands in one), eat, and
   * wait for the health to come back. On 12-11 zombies took the player from 20 to 4 in five seconds at y 17, three
   * deaths that day in tunnels; the job then stopped "for safety" and the player died while the model ate.
   */
  const wallIn = async (pack = false): Promise<void> => {
    const me = await rt.body.self();
    const f = { x: Math.floor(me.x), y: Math.floor(me.y), z: Math.floor(me.z) };
    const around: Pos[] = [up(f, 2)];
    for (const d of Object.values(DIRS)) around.push(add(f, d), up(add(f, d), 1));
    const probes = await rt.body.blocks(around);
    let walls = 0;
    for (const b of probes) {
      if (!b.loaded || (!b.air && (b.height ?? 1) > 0 && !/water|lava/.test(b.id ?? ""))) continue;
      if (await bridge(b)) walls++;
    }
    if (!pack) ctx.log(`hurt (health ${me.health.toFixed(0)}): walled in with ${walls} blocks to eat and heal`);
    const until = Date.now() + 45_000;
    for (let meals = 0; Date.now() < until; ) {
      ctx.checkpoint();
      const s = await rt.body.self();
      // Against a pack: until it has gone as well as the health is back.
      const gone = !pack || !(await rt.body.entities(8, ["hostile"]).catch(() => [] as NearbyEntity[])).some((m) => !/creeper/.test(m.type) && !PROVOKABLE.test(m.type) && m.distance <= 6);
      if (s.health >= 16 && gone) break;
      if ((s.food ?? 20) < 20 && meals < 4 && (await eatBest(rt, ctx))) meals++;
      else await ctx.sleep(1000);
    }
  };

  /** The nearest lava source in sight within 24 blocks. */
  const lavaInSight = async (): Promise<Pos | undefined> => {
    const { scan } = await rt.observe({ radius: 2, find: ["minecraft:lava"], findLimit: 32 });
    const near = (scan.found ?? []).filter((b) => distance(b, feet) <= 24);
    if (near.length === 0) return undefined;
    const probes = await rt.body.blocks(near);
    return probes.filter((b) => b.id === "minecraft:lava" && (!b.state || /level=0\b/.test(b.state))).sort((a, b) => distance(a, feet) - distance(b, feet))[0];
  };

  /** Fill an open floor cell with a throwaway block from the inventory. */
  const bridge = async (cell: Pos): Promise<boolean> => {
    const inv = await rt.body.inventory();
    const filler = [...inv.hotbar, ...inv.main].find((s) => FILLER.test(s.id));
    if (!filler) return false;
    try {
      await holdItem(rt, filler.id);
      const r = await rt.body.placeAt(cell, filler.id);
      if (r.placed === false || NOT_PLACED.test(r.result)) return false;
    } catch {
      return false;
    }
    return setAndStays(rt, ctx, cell);
  };

  let walkerMisses = 0;
  let handUntil = 0;
  let digCrafts = 0;
  let pickTotal = -1;
  let pickMoved = false;
  /**
   * A pickaxe in the hotbar: tools are chosen from the hotbar only, and when the one there breaks the spares stay in
   * the main inventory (12-11: "blocked on every side" after 83 blocks of tunnel, with two pickaxes in the inventory).
   */
  const ensurePick = async (): Promise<void> => {
    const inv = await rt.body.inventory();
    // Pickaxes carried, to tell a broken one from one that only left the hotbar.
    const total = [...inv.hotbar, ...inv.main].filter((x) => PICK_TIER[x.id] !== undefined).reduce((n, x) => n + x.count, 0);
    const lastTotal = pickTotal;
    pickTotal = total;
    // A wooden pickaxe left in the hotbar does not count: R2 (12-14 13:06) dug on with it after the stone one broke,
    // two stone pickaxes in the main inventory, and passed by iron ore as "needs a better pickaxe" for ten minutes.
    if (inv.hotbar.some((x) => (PICK_TIER[x.id] ?? -1) >= digTier)) return;
    const spare = inv.main.filter((x) => PICK_TIER[x.id] !== undefined).sort((a, b) => PICK_TIER[a.id]! - PICK_TIER[b.id]!);
    const next = (digTier < tier ? spare.find((x) => PICK_TIER[x.id] === digTier) : undefined) ?? spare[spare.length - 1];
    // The digging pickaxe broke with only the ore's iron one left: a new stone one for the tunnel, not the iron one
    // (R2 12-14 06:21: "took the iron_pickaxe", then 157 blocks of tunnel wore it out before any gold, 244 cobbled
    // deepslate carried).
    const short = !next || PICK_TIER[next.id]! < digTier;
    if (((next && digTier < tier && PICK_TIER[next.id]! > digTier) || (short && digTier === 1)) && digCrafts < 3) {
      const have = await rt.body.itemCounts();
      const stone = (have["minecraft:cobblestone"] ?? 0) + (have["minecraft:cobbled_deepslate"] ?? 0) + (have["minecraft:blackstone"] ?? 0);
      const wood = (have["minecraft:stick"] ?? 0) >= 2 || Object.entries(have).some(([id, n]) => n > 0 && /_(planks|log|stem)$/.test(id));
      if (stone >= 3 && wood) {
        digCrafts++;
        try {
          await craft(rt, ctx, { item: "minecraft:stone_pickaxe", count: (have["minecraft:stone_pickaxe"] ?? 0) + 1 });
          ctx.log(short ? "the last stone pickaxe broke: crafted another" : "the digging pickaxe broke: crafted a stone_pickaxe for the tunnel, the iron one is kept for the ore");
          pickTotal = total + 1;
          await holdItem(rt, "minecraft:stone_pickaxe");
          await stow();
          return;
        } catch (err) {
          if (!(err instanceof JobFailure)) throw err;
          notes.push(`could not craft a stone_pickaxe for the tunnel: ${err.message.slice(0, 100)}`);
        }
      }
    }
    if (short) throw new JobFailure(await summary(`the last ${next ? `pickaxe that mines ${ids.map(shortId)[0]}` : "pickaxe"} broke: craft another`));
    if (lastTotal < 0 || total < lastTotal) ctx.log(`the pickaxe in hand broke: took the ${shortId(next.id)} from the inventory`);
    else if (!pickMoved) ctx.log(`the ${shortId(next.id)} had left the hotbar (not broken): took it back`);
    if (lastTotal >= 0 && total >= lastTotal) pickMoved = true;
    await holdItem(rt, next.id);
  };
  /**
   * Stand on the tunnel's cell again before a step. A walker step that failed can leave the player a few blocks off
   * (round an obstacle, down a hole), and every cell around the tunnel was then "out of reach" by hand: on 12-12 six
   * jobs in twenty minutes ended "blocked on every side" that way, the stone next to the tunnel unreachable. Walk
   * back, else dig back, else go on from where the player stands.
   */
  /**
   * Where the player is when it is not on the tunnel: on 12-12 three jobs ended "blocked on every side" with every
   * cell next to the tunnel "out_of_reach after 0 ticks", each after digging a whole stone pickaxe's worth of blocks.
   */
  const whereIs = async (): Promise<string> => {
    const s = await rt.body.self();
    if (await at(feet)) return "";
    const cell = { x: Math.floor(s.x), y: Math.floor(s.y + 0.01), z: Math.floor(s.z) };
    return ` (the player is at ${fmtPos(cell)}, ${s.inWater ? "in water" : s.onGround ? "on ground" : "in the air"}, not on the tunnel at ${fmtPos(feet)})`;
  };

  const backOnFeet = async (): Promise<void> => {
    const s = await rt.body.self();
    if (!s.onGround || (await at(feet))) return;
    if ((await walkTo(feet)) || (await digTo(feet, [up(feet, 1), feet]))) return;
    const here = await rt.body.self();
    const cell = { x: Math.floor(here.x), y: Math.floor(here.y + 0.01), z: Math.floor(here.z) };
    if (Math.abs(cell.x - feet.x) + Math.abs(cell.z - feet.z) > 6 || Math.abs(cell.y - feet.y) > 3) return;
    ctx.log(`off the tunnel at ${fmtPos(cell)} (meant to be at ${fmtPos(feet)}): going on from here`);
    feet = cell;
  };

  /** One step forward (and one down while above the level). false: blocked this way, turn. */
  const step = async (descend: boolean): Promise<boolean> => {
    const t0 = Date.now();
    await backOnFeet();
    const d = DIRS[ORDER[dirIdx]!]!;
    const ahead = add(feet, d);
    const target = descend ? up(ahead, -1) : ahead;
    const cells = descend ? [up(ahead, 1), ahead, target] : [up(ahead, 1), ahead];
    const hazard = await hazardNear(cells);
    if (hazard) {
      notes.push(`turned from ${hazard}`);
      return false;
    }
    // The walker digs the step itself (its digging is the one travel_to and dig_up use); by hand when it will not.
    // Not with gravel or sand over the opening: the walker would stand under it while it comes down.
    const [over] = await rt.body.blocks([up(cells[0]!, 1)]);
    const steps = stats.walker + stats.hand;
    const useWalker = steps >= handUntil && !FALLING.test(over?.id ?? "") && !(await anyFalling(cells));
    const walked = useWalker && (await digTo(target, cells));
    if (useWalker) {
      walkerMisses = walked ? 0 : walkerMisses + 1;
      // On 12-11 the walker missed every step of a staircase (30 s a step: 22 s waiting for it, then by hand).
      if (walkerMisses >= 2) {
        handUntil = steps + 12;
        walkerMisses = 0;
        ctx.log(`the walker keeps failing here: digging by hand for the next 12 steps`);
      }
    }
    if (!walked && !(await at(feet)) && !(await at(target))) await walkTo(feet);
    if (!walked) for (const c of cells) if (!(await clear(c))) {
      notes.push(`could not dig ${fmtPos(c)} (${lastMiss})`);
      return false;
    }
    // Gravel or sand over the opening comes down onto the head: bring it down first, while standing clear.
    const top = cells[0]!;
    for (let k = 0; k < 10 && !walked; k++) {
      const [above] = await rt.body.blocks([up(top, 1)]);
      if (!above?.id || !FALLING.test(above.id)) break;
      // It comes down the opened column as far as it can: dig the column out again (the player stands beside it).
      if (!(await clear(up(top, 1))) || !(await clearAll(cells))) {
        notes.push(`turned from ${shortId(above.id)} falling at ${fmtPos(above)}`);
        return false;
      }
      if (k === 9) {
        notes.push(`turned from a column of ${shortId(above.id)} over ${fmtPos(top)}`);
        return false;
      }
    }
    const [floor] = await rt.body.blocks([up(target, -1)]);
    let land = target;
    if (!solidFloor(floor)) {
      if (floor && HAZARD.test(floor.id ?? "")) {
        notes.push(`turned from ${shortId(floor.id!)} under ${fmtPos(target)}`);
        return false;
      }
      if (!(await bridge(up(target, -1)))) {
        // A cave just under the step: nothing to set a block against. On the way down, drop into it when its floor
        // is at most 3 blocks below (no fall damage) with no water or lava on the way: on 12-11 the job turned from
        // such a drop on all four sides, three times in a row, and ended "blocked on every side".
        const below = descend ? await rt.body.blocks([up(target, -2), up(target, -3), up(target, -4)]) : [];
        const k = below.findIndex((b) => solidFloor(b) || HAZARD.test(b.id ?? ""));
        if (k < 0 || !solidFloor(below[k]) || land.y - (k + 1) < level) {
          notes.push(`a drop under ${fmtPos(target)} and nothing to fill it with`);
          return false;
        }
        land = up(target, -(k + 1));
        ctx.log(`a cave under ${fmtPos(target)}: dropped ${k + 1} to ${fmtPos(land)}`);
      }
    }
    if (land !== target) {
      if (!(await walkTo(land))) {
        notes.push(`could not drop to ${fmtPos(land)}`);
        return false;
      }
    } else if (!walked && !(await walkTo(target))) {
      notes.push(`could not step to ${fmtPos(target)}`);
      return false;
    }
    const prev = feet;
    feet = land;
    if (descend) down += 1 + (target.y - land.y);
    else tunnel++;
    stats[walked ? "walker" : "hand"]++;
    stats.stepMs += Date.now() - t0;
    const t1 = Date.now();
    await mineWalls(cells);
    stats.wallMs += Date.now() - t1;
    // A torch on the floor behind every 10 steps, while there are any (mobs spawn in the dark).
    if (++sinceTorch >= 10 && (await rt.body.itemCounts())[TORCH]) {
      sinceTorch = 0;
      try {
        await holdItem(rt, TORCH);
        await rt.body.placeAt(prev, TORCH);
      } catch {
        // no torch then
      }
    }
    return true;
  };

  // Down to the level, as a staircase.
  let blocked = 0;
  let moved = 0;
  let notesAt = notes.length;
  while (feet.y > level) {
    ctx.checkpoint();
    // Ore the staircase opened counts too: on 12-12 a job broke 10/10 on the way down, went on down and ended
    // "blocked on every side", and the model started another one for 8 more.
    if (ores >= opts.count && !opts.descendOnly) return summary("done");
    if (Date.now() > deadline) throw new JobFailure(await summary("time limit reached on the way down"));
    await guard.check();
    await vitals(rt, minHealth);
    if (await threatened()) await defend();
    await ensurePick();
    const wornDown = await wearStop();
    if (wornDown) throw new JobFailure(await summary(wornDown));
    if (opts.around) {
      const off = (p: Pos) => Math.max(Math.abs(p.x - opts.around!.x), Math.abs(p.z - opts.around!.z));
      for (let k = 0; k < 3; k++) {
        const next = add(feet, DIRS[ORDER[dirIdx]!]!);
        if (off(next) <= opts.around.radius || off(next) < off(feet)) break;
        dirIdx = (dirIdx + 1) % 4;
      }
    }
    ctx.progress(`staircase down: y ${feet.y} → ${level}, heading ${ORDER[dirIdx]}; ${ores}/${opts.count} ores`);
    if (await step(true)) {
      blocked = 0;
      continue;
    }
    if (opts.stopAtLava && lavaMet) return lavaAhead();
    dirIdx = (dirIdx + 1) % 4;
    if (++blocked >= 4) {
      // Water or a drop into a cave on every side of the step: 26 of the 58 jobs that ended "blocked on every side"
      // on the tunnel had turned from water (a river bank, a pond, a flooded cave mouth) and 18 from drops with no
      // block to set against (the ground over a cave; R2 12-15 03:13, twice at the same spot), most of them within
      // the first few steps. Walk a dozen blocks off (away from the water, else straight on) and start there.
      const seen = notes.slice(notesAt).map((n) => /(?:turned from water\S*|a drop under) (?:at )?(-?\d+) (-?\d+) (-?\d+)/.exec(n)).filter((m): m is RegExpExecArray => !!m);
      // Any other block near the top too (R2 12-15 09:09-09:23: three jobs in a cave mouth, the player on a ledge
      // or in the air off the tunnel, "could not dig ... no mining result" on every side): straight on.
      if (down <= 6 && moved < 2) {
        moved++;
        const wet = seen.filter((m) => m[0].startsWith("turned from water"));
        const from = wet.length ? wet : seen;
        let wx = from.length ? from.reduce((t, m) => t + Number(m[1]), 0) / from.length - feet.x : 0;
        let wz = from.length ? from.reduce((t, m) => t + Number(m[3]), 0) / from.length - feet.z : 0;
        if (Math.hypot(wx, wz) < 0.5) {
          // all round alike: on in the way the staircase faced (turned by one for a second try)
          const d = DIRS[ORDER[(dirIdx + moved - 1) % 4]!]!;
          wx = -d.x;
          wz = -d.z;
        }
        const len = Math.hypot(wx, wz);
        const to = { x: Math.round(feet.x - (wx / len) * 12), y: feet.y, z: Math.round(feet.z - (wz / len) * 12) };
        ctx.log(`${wet.length ? "water" : seen.length ? "a drop" : "no way"} on every side of the step: walking off to ${fmtPos(to)} to start the staircase there`);
        try {
          await travel(rt, ctx, to, { reach: 3, allowSwim: false });
        } catch (err) {
          if (!(err instanceof JobFailure)) throw err;
        }
        const s = await rt.body.self();
        feet = { x: Math.floor(s.x), y: Math.floor(s.y + 0.01), z: Math.floor(s.z) };
        blocked = 0;
        notesAt = notes.length;
        continue;
      }
      throw new JobFailure(await summary(`blocked on every side on the way down${await whereIs()}`));
    }
  }
  if (opts.descendOnly) return summary("down");

  // Tunnels: a leg of `legLength`, three blocks over, back the other way.
  let leg = 0;
  let stepsInLeg = 0;
  let sideSteps = -1; // -1: on a leg; 0..2: moving over to the next one
  let turnRight = true;
  blocked = 0;
  while (ores < opts.count) {
    ctx.checkpoint();
    if (Date.now() > deadline) throw new JobFailure(await summary("time limit reached"));
    await guard.check();
    await vitals(rt, minHealth);
    if (await threatened()) await defend();
    await ensurePick();
    const worn = await wearStop();
    if (worn) throw new JobFailure(await summary(worn));
    ctx.progress(`tunnel leg ${leg + 1}, ${stepsInLeg}/${legLength} heading ${ORDER[dirIdx]} at y ${feet.y}; ${ores}/${opts.count} ores`);
    const legDone = sideSteps < 0 && stepsInLeg >= legLength;
    if (legDone) {
      dirIdx = (dirIdx + (turnRight ? 1 : 3)) % 4;
      sideSteps = 0;
      turns++;
    }
    const moved = await step(false);
    if (!moved && opts.stopAtLava && lavaMet) return lavaAhead();
    if (moved) {
      blocked = 0;
      if (sideSteps >= 0) {
        if (++sideSteps >= 3) {
          dirIdx = (dirIdx + (turnRight ? 1 : 3)) % 4;
          turnRight = !turnRight;
          sideSteps = -1;
          stepsInLeg = 0;
          leg++;
        }
      } else stepsInLeg++;
      if (opts.stopAtLava && tunnel % 4 === 0) {
        const lava = await lavaInSight();
        if (lava) return summary(`lava in sight at ${fmtPos(lava)}: cast_portal can use it from here`);
      }
      // Exposed ore in a cave the tunnel opened into: fetch the close ones, then come back.
      if (tunnel % 8 === 0) {
        let said = "";
        try {
          said = await collect(rt, ctx, { blocks: ids, count: Math.min(4, opts.count - ores), radius: 10, maxSeconds: 45, dig: false });
        } catch (err) {
          if (!(err instanceof JobFailure) || err.message.startsWith("stopped for safety")) throw err;
          said = err.message; // usually: none in sight
        }
        ores += Number(/broke (\d+)\//.exec(said)?.[1] ?? 0);
        if (!(await walkTo(feet))) {
          const s = await rt.body.self();
          feet = { x: Math.floor(s.x), y: Math.floor(s.y), z: Math.floor(s.z) };
        }
      }
      continue;
    }
    // Blocked: start the next leg early, the other way round.
    stepsInLeg = legLength;
    sideSteps = -1;
    if (++blocked >= 4) throw new JobFailure(await summary(`blocked on every side${await whereIs()}`));
  }
  return summary("done");
}

/** Client reflexes that own the body while they act: dig_tunnel does not step meanwhile. */
const BUSY_REFLEX = /^(survival_(shield|flee)|lava_)/;
/** dig_tunnel fills a missing floor only when the player would drop no more than this (no fall damage) onto a block. */
const TUNNEL_FILL_DROP = 3;
/** How far past a drop dig_tunnel looks for the floor to come back (to say how long the gap is). */
const TUNNEL_GAP_LOOK = 16;
/** How far under a missing floor dig_tunnel looks to say what a drop ends on. */
const TUNNEL_DROP_LOOK = 40;
/** Hurt this many times without a step forward: dig_tunnel stops (something keeps hitting the player in the tunnel). */
const TUNNEL_HURT_LIMIT = 6;

export interface TunnelOptions {
  direction: "north" | "south" | "east" | "west";
  /** Blocks of tunnel before it ends. */
  length: number;
  /** Block ids that end the tunnel when one shows in its walls, floor or ceiling (the job then goes into it). */
  stopAt?: string[];
  maxSeconds?: number;
  minHealth?: number;
  /**
   * Floor cells it may set over a drop deeper than TUNNEL_FILL_DROP (or over a fluid): a gap of known length that
   * crossGap bridges on purpose. Each is read back before the step, as over a short drop.
   */
  bridgeOver?: number;
}

/**
 * One straight 1x2 tunnel at the level the player stands on, dug block by block with the best pickaxe carried.
 * branch_mine has the walker dig each step (a path search every block: 3.2 to 3.7 s a block on 12-28 with a stone
 * pickaxe, 110 s for a 24-block tunnel), which a straight line does not need: here a block is broken, the next cell
 * walked into, and the walls of the cells it opened are looked at (the blocks a player walking it would see). Ends
 * at `length`, at water or lava ahead, or when a `stopAt` block shows in the walls, floor or ceiling: then it goes
 * into that block's cell (the walker digs and pillars the last block or two) and says where.
 *
 * A missing floor ahead is filled only over a short drop (TUNNEL_FILL_DROP) with no fluid under it, and the filled
 * block is read back before the step; a deeper drop ends the tunnel at its edge. On D1 12-29 the tunnel north at
 * y 61 in the Nether was a one-block cobblestone bridge 30 blocks over the lava sea for 34 of its 45 blocks; at the
 * 46th the click "placed" a floor the dedicated server never set (placed: null, the result not checked), the player
 * walked off the end into the lava and died, after two hits while the shield reflex was up. Hurt or off its cell, the
 * player is not walked on: it settles, goes back into the tunnel, and the cells ahead are looked at again.
 */
export async function digTunnel(rt: AgentRuntime, ctx: JobContext, opts: TunnelOptions): Promise<string> {
  const t0 = Date.now();
  const deadline = t0 + (opts.maxSeconds ?? 120) * 1000;
  const minHealth = opts.minHealth ?? 8;
  const targets = new Set((opts.stopAt ?? []).map(fullId));
  const guard = new Guard(rt, ctx);
  const d = DIRS[opts.direction]!;
  const start = await rt.body.self();
  let feet: Pos = { x: Math.floor(start.x), y: Math.floor(start.y + 0.01), z: Math.floor(start.z) };
  const from = feet;
  let dug = 0;
  /** Floor cells set over a deep drop (opts.bridgeOver). */
  let bridged = 0;
  let pick = "";
  /** Where a block's time goes (ms): looking at the cells, breaking them, walking in. */
  const spent = { look: 0, break: 0, walk: 0 };
  const summary = (why: string) => {
    const per = (ms: number) => (ms / dug / 1000).toFixed(2);
    const pace = dug > 0 ? `, ${((Date.now() - t0) / dug / 1000).toFixed(1)} s a block (look ${per(spent.look)}, break ${per(spent.break)}, walk ${per(spent.walk)})` : "";
    return `${why}: ${dug} blocks of tunnel ${opts.direction} at y ${from.y} from ${fmtPos(from)} to ${fmtPos(feet)}${bridged ? ` (${bridged} of them a bridge over the drop)` : ""}${pick ? ` with the ${shortId(pick)}` : ""}${pace}`;
  };

  /** The best pickaxe in hand (it may have worn out since the last step: then the next best). */
  const holdBest = async (): Promise<void> => {
    const inv = await rt.body.inventory();
    const best = [...inv.hotbar, ...inv.main].filter((s) => PICK_TIER[s.id] !== undefined).sort((a, b) => PICK_TIER[b.id]! - PICK_TIER[a.id]!)[0];
    if (!best) throw new JobFailure(summary("no pickaxe left"));
    pick = best.id;
    if (best.slot < 9) {
      if (inv.selectedSlot !== best.slot) await rt.body.selectHotbar(best.slot);
    } else await holdItem(rt, best.id);
  };

  /**
   * Break `cell`; "" when open, else why not. `known` is the step's own probe of it, and only where gravel or sand can
   * come down into it (`refill`) is it looked at again until it stays open: each bridge call costs about a tick, and
   * on 12-28 the first version (two probes, the inventory and the health every step) dug 2.0 s a block.
   */
  const breakCell = async (cell: Pos, known?: BlockProbe, refill = true): Promise<string> => {
    for (let tries = 0; tries < 12; tries++) {
      const [b] = tries === 0 && known ? [known] : await rt.body.blocks([cell]);
      if (!b || !b.loaded) return `${fmtPos(cell)} is not loaded`;
      if (b.air || (b.height ?? 1) === 0) return "";
      const id = b.id ?? "?";
      if (HAZARD.test(id)) return `${shortId(id)} at ${fmtPos(cell)}`;
      if (/bedrock|barrier|end_portal_frame/.test(id)) return `${shortId(id)} at ${fmtPos(cell)}`;
      await rt.body.lookAt(centerOf(cell));
      await rt.body.breakBlock(cell);
      const ok = await waitFor(ctx, async () => {
        const [n] = await rt.body.blocks([cell]);
        return !!n && (n.air === true || n.id !== b.id);
      }, /obsidian/.test(id) ? 15_000 : 6000, 50);
      if (!ok) {
        await rt.body.stopBreaking().catch(() => undefined);
        return `could not break the ${shortId(id)} at ${fmtPos(cell)}`;
      }
      if (!refill && !FALLING.test(id)) return "";
    }
    return `${fmtPos(cell)} keeps filling up`;
  };

  const inCell = (s: Pos, cell: Pos) => Math.floor(s.x) === cell.x && Math.floor(s.z) === cell.z && Math.abs(s.y - cell.y) < 0.7;

  /** Walk into `cell` (open, with a floor) and stop the walker there. */
  const stepInto = async (cell: Pos): Promise<boolean> => {
    const here = (s: Pos) => inCell(s, cell);
    try {
      await rt.body.pathTo({ x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 }, { reachRadius: 0.5, timeoutSeconds: 5, allowDig: false, allowPillar: false, allowSwim: false });
    } catch {
      return here(await rt.body.self());
    }
    const ok = await waitFor(ctx, async () => here(await rt.body.self()), 4000, 50);
    await rt.body.navStop().catch(() => undefined);
    return ok;
  };

  /** Fill an open floor cell with a throwaway block from the inventory. */
  const bridge = async (cell: Pos): Promise<boolean> => {
    const inv = await rt.body.inventory();
    const filler = [...inv.hotbar, ...inv.main].find((s) => FILLER.test(s.id));
    if (!filler) return false;
    try {
      await holdItem(rt, filler.id);
      const r = await rt.body.placeAt(cell, filler.id);
      if (r.placed === false || NOT_PLACED.test(r.result)) return false;
    } catch {
      return false;
    }
    return setAndStays(rt, ctx, cell);
  };

  /** What a drop under `cell` (its floor missing) ends on: the fall in blocks, or null past TUNNEL_DROP_LOOK; and the block. */
  const dropUnder = async (cell: Pos): Promise<{ fall: number | null; onto?: BlockProbe }> => {
    const column = Array.from({ length: TUNNEL_DROP_LOOK }, (_, i) => up(cell, -2 - i));
    const below = await rt.body.blocks(column);
    const k = below.findIndex((b) => !b.loaded || solidFloor(b) || HAZARD.test(b.id ?? ""));
    if (k < 0) return { fall: null };
    return { fall: k + 1, onto: below[k] };
  };

  /**
   * For a tunnel stopped at a drop: whether the floor goes on beside the gap (left or right of it) and how far on the
   * floor comes back, so that the next call can go round it or bridge a known gap by hand.
   */
  const wayRound = async (ahead: Pos): Promise<string> => {
    // the two directions across the tunnel
    const beside = ORDER.filter((n) => (DIRS[n]!.x === 0) !== (d.x === 0));
    const on = Array.from({ length: TUNNEL_GAP_LOOK }, (_, i) => up(add(ahead, d, i + 1), -1));
    const sideCells = beside.map((n) => up(add(ahead, DIRS[n]!), -1));
    const probes = await rt.body.blocks([...sideCells, ...on]);
    const firm = beside.map((n, i) => (solidFloor(probes[i]) ? `${n} (${fmtPos(sideCells[i]!)})` : "")).filter(Boolean);
    const back = probes.slice(sideCells.length).findIndex((b) => solidFloor(b));
    const sideText = firm.length ? `solid floor beside the gap to the ${firm.join(" and ")}` : `no floor beside the gap (${beside.join(" or ")})`;
    const onText = back < 0 ? `no floor in the next ${TUNNEL_GAP_LOOK} blocks ${opts.direction}` : `the gap is ${back + 1} blocks long, the floor comes back at ${fmtPos(on[back]!)}`;
    return `way round: ${sideText}; ${onText}. Go round it (travel_to), or start a tunnel at another height or from the far side.`;
  };

  /**
   * Hurt, off the tunnel's cell or in the air (a blast or an arrow knocks the player about; D1 12-29 was hit twice
   * at the end of its bridge): no step forward. Waits until the player stands again, walks it back into `feet` when it
   * was pushed out, and says whether the step may go on now (false: look at the cells ahead again first).
   */
  let lastHealth = start.health;
  let hurts = 0;
  /** In the tunnel's cell (on soul sand the feet are .875 over it). */
  const home = (s: Pos) => Math.floor(s.x) === feet.x && Math.floor(s.z) === feet.z && Math.abs(s.y - feet.y) < 1;
  const steady = async (s: SelfState): Promise<boolean> => {
    const hurt = s.health < lastHealth - 0.01;
    const busy = BUSY_REFLEX.test(s.reflex ?? "");
    if (!hurt && !busy && s.onGround && home(s)) {
      lastHealth = s.health;
      return true;
    }
    if (hurt && ++hurts >= TUNNEL_HURT_LIMIT) throw new JobFailure(summary(`hurt ${hurts} times in the tunnel (health ${s.health.toFixed(1)}): something keeps hitting the player here`));
    if (s.health <= minHealth) await vitals(rt, minHealth);
    await waitFor(ctx, async () => {
      const n = await rt.body.self();
      return n.onGround && !BUSY_REFLEX.test(n.reflex ?? "");
    }, 3000, 100);
    const n = await rt.body.self();
    lastHealth = n.health;
    if (!home(n)) {
      const at = { x: Math.floor(n.x), y: Math.floor(n.y + 0.01), z: Math.floor(n.z) };
      if (n.y < feet.y - 0.7 || !(await stepInto(feet))) throw new JobFailure(summary(`knocked out of the tunnel to ${fmtPos(at)} (health ${n.health.toFixed(1)})`));
    }
    return false;
  };

  /** Go into the cell of a stopAt block found next to the tunnel: the walker digs (and pillars) the last bit. */
  const enter = async (found: BlockProbe): Promise<string> => {
    const cell = { x: found.x, y: found.y, z: found.z };
    try {
      await rt.body.pathTo({ x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 }, { reachRadius: 0.5, timeoutSeconds: 20, allowDig: true, allowPillar: true, allowSwim: false });
      await waitFor(ctx, async () => {
        const s = await rt.body.self();
        return Math.floor(s.x) === cell.x && Math.floor(s.z) === cell.z && Math.abs(s.y - cell.y) < 1.2;
      }, 20_000, 200);
    } catch {
      // stay in the tunnel: the block is next to it
    }
    await rt.body.navStop().catch(() => undefined);
    const s = await rt.body.self();
    return summary(`found ${shortId(found.id!)} at ${fmtPos(cell)}; now at ${fmtPos({ x: Math.floor(s.x), y: Math.floor(s.y + 0.01), z: Math.floor(s.z) })}`);
  };

  let rehold = false;
  while (dug < opts.length) {
    ctx.checkpoint();
    if (Date.now() > deadline) throw new JobFailure(summary("time limit reached"));
    await guard.check();
    // The health every fourth step and the pickaxe every eighth (it may wear out: then the next best), or after a
    // block was set under the feet.
    if (dug % 4 === 0) await vitals(rt, minHealth);
    if (rehold || dug % 8 === 0) await holdBest();
    rehold = false;
    ctx.progress(`tunnel ${opts.direction} at y ${feet.y}: ${dug}/${opts.length}`);
    const ahead = add(feet, d);
    // On a block lower than a full one (soul sand, farmland, a path, a slab) the head is over the tunnel's two cells:
    // its third one has to be open too for the first step (B2 12-29: "could not step to 103 89 35" from y 89.875 on
    // soul sand, a block of it at the head's height ahead). After a step the player stands at the tunnel's level.
    const high = dug === 0 && start.y - feet.y > 0.05;
    const cells = high ? [up(ahead, 2), up(ahead, 1), ahead] : [up(ahead, 1), ahead];
    const open = new Set([...cells, feet, up(feet, 1), ...(high ? [up(feet, 2)] : [])].map(key));
    const around = cells.flatMap((c) => NEIGHBOURS.map((n) => add(c, n))).filter((p) => !open.has(key(p)));
    let t = Date.now();
    const probes = await rt.body.blocks([...cells, ...around]);
    spent.look += Date.now() - t;
    const hazard = probes.find((b) => HAZARD.test(b.id ?? ""));
    if (hazard) throw new JobFailure(summary(`${shortId(hazard.id!)} ahead at ${fmtPos(hazard)}`));
    const inCells = probes.slice(0, cells.length).find((b) => targets.has(b.id ?? ""));
    const over = probes.find((b) => b.x === ahead.x && b.y === cells[0]!.y + 1 && b.z === ahead.z);
    t = Date.now();
    for (const [k, c] of cells.entries()) {
      const why = await breakCell(c, probes[k], k === 0 && FALLING.test(over?.id ?? ""));
      if (why) throw new JobFailure(summary(`stopped: ${why}`));
    }
    spent.break += Date.now() - t;
    const under = up(ahead, -1);
    const floor = probes.find((b) => b.x === ahead.x && b.y === ahead.y - 1 && b.z === ahead.z);
    if (!solidFloor(floor)) {
      // Fill only a short drop onto a block: past that the tunnel has come out over a cave, a ravine or the lava sea.
      const drop = await dropUnder(ahead);
      const short = drop.fall !== null && drop.fall <= TUNNEL_FILL_DROP && solidFloor(drop.onto);
      if (!short && bridged >= (opts.bridgeOver ?? 0)) {
        const onto = drop.onto?.loaded === false ? "unloaded blocks" : drop.onto ? `${shortId(drop.onto.id ?? "?")} at ${fmtPos(drop.onto)}` : undefined;
        const what = drop.fall === null ? `more than ${TUNNEL_DROP_LOOK} blocks down` : `${drop.fall} blocks down to ${onto}`;
        throw new JobFailure(`${summary(`a drop ahead at ${fmtPos(under)}, ${what}: the tunnel stops at its edge`)}
${await wayRound(ahead)}`);
      }
      if (!(await bridge(under))) throw new JobFailure(summary(`a drop under ${fmtPos(ahead)} and nothing to fill it with (or the block did not stay)`));
      if (!short) bridged++;
      rehold = true;
    }
    // Right before the step: the player stands in its cell unhurt, and the floor ahead is still there (a blast takes
    // netherrack; a refused click takes the filled block back).
    const [me, [floorNow]] = await Promise.all([rt.body.self(), rt.body.blocks([under])]);
    if (!(await steady(me))) continue;
    if (!solidFloor(floorNow)) continue;
    t = Date.now();
    if (!(await stepInto(ahead))) throw new JobFailure(summary(`could not step to ${fmtPos(ahead)}`));
    spent.walk += Date.now() - t;
    feet = ahead;
    hurts = 0;
    dug++;
    if (inCells) return summary(`found ${shortId(inCells.id!)} at ${fmtPos(inCells)} and dug into it`);
    const found = probes.slice(cells.length).filter((b) => targets.has(b.id ?? "")).sort((a, b) => Math.abs(a.y - feet.y) - Math.abs(b.y - feet.y))[0];
    if (found) return enter(found);
  }
  return summary(targets.size ? `end of the tunnel, no ${[...targets].map(shortId).join("/")} in its walls` : "end of the tunnel");
}

export interface ShaftOptions {
  /** The columns (x z, inclusive) to dig in: the room the shaft is to open, first choice its lowest x and z. */
  area: { x0: number; z0: number; x1: number; z1: number };
  /** Blocks that end the shaft: the first one under the feet is broken and the player drops through it. */
  stopAt: RegExp;
  /** Not below this level. */
  minY?: number;
  maxSeconds?: number;
  minHealth?: number;
}

/** How far down a shaft looks for the floor of a cave it is about to open (blocks under the block it breaks). */
const SHAFT_LOOK = 10;

/** The longest gap crossGap bridges (floor cells set over the drop). */
const GAP_BRIDGE_MAX = 12;
/** Blocks carried beyond the gap's length before a bridge is begun (a refused click, a block a blast takes). */
const GAP_BRIDGE_SPARE = 2;
/**
 * Nothing across with a ghast this close: a fireball knocks a player off a one-block bridge or the top of the column
 * it digs down (GAP1 2027-01-02: 4 hurt and off the column 2 blocks down, the one try of five that failed).
 */
const GAP_GHAST_R = 48;
/** Floor cells on from where the floor comes back, in line, that make it ground to land on (with the first one). */
const GAP_LAND_AHEAD = 2;
/** Or solid cells of the 8 round the first one: a ledge, not a one-block pillar or a thin spur. */
const GAP_LAND_AROUND = 5;
/** In the Nether no digging down to a floor under this: the lava sea is at 31 and its shore is where the walks died. */
const GAP_DOWN_MIN_Y = 40;
/** The deepest drop crossGap digs down beside. */
const GAP_DOWN_MAX = 40;

export interface CrossGapOptions {
  /** The missing floor cell at the drop's edge (where dig_tunnel stopped: "a drop ahead at …"). */
  edge: Pos;
  /** The solid block the drop goes down to, when known and not a fluid. */
  floor?: Pos;
  /** Where the search wants to be once across (it picks the way between down and a bridge). */
  toward: Pos;
  /** Lava under the drop. */
  lava: boolean;
  /** The way across (the tunnel's direction); by default from the player's cell to the edge. */
  direction?: "north" | "south" | "east" | "west";
  /** Try this way first. */
  prefer?: "down" | "bridge";
  /**
   * Bridges allowed at all (off unless asked): kept off in the real runs until practice over the lava sea shows no
   * death and no fall (PE1 2027-01-02 fell into it off the floor past a bridge; team-lead's call).
   */
  allowBridge?: boolean;
  maxSeconds: number;
  minHealth: number;
}

export interface CrossGapResult {
  ok: boolean;
  at: Pos;
  how: "down" | "bridge" | "none";
  why: string;
}

/**
 * Over a drop the walker does not go down (it steps down 3 at most) and dig_tunnel stopped at: a bridge of
 * throwaway blocks to where the floor comes back (GAP_BRIDGE_MAX at most, each block read back before the step:
 * dig_tunnel's own bridging), or down the column the player stands on, a block at a time (digDownHere: no fall),
 * to the floor below and out onto it. E3 (2027-01-01 19:56 to 20:03) stood on a ledge at 62 53 -60 four times,
 * "no path" every way and the tunnel west stopped at "a drop ahead, 20 blocks down": 0 blocks walked in 85 s each.
 * ok false: not across (why says what stopped it), the player left where that happened.
 */
export async function crossGap(rt: AgentRuntime, ctx: JobContext, o: CrossGapOptions): Promise<CrossGapResult> {
  const deadline = Date.now() + o.maxSeconds * 1000;
  const cellOf = (s: Pos): Pos => ({ x: Math.floor(s.x), y: Math.floor(s.y + 0.01), z: Math.floor(s.z) });
  const start = await rt.body.self();
  const feet = cellOf(start);
  const dx = o.edge.x - feet.x;
  const dz = o.edge.z - feet.z;
  const dirName = o.direction ?? (Math.abs(dx) >= Math.abs(dz) ? (dx >= 0 ? "east" : "west") : dz >= 0 ? "south" : "north");
  const d = DIRS[dirName]!;
  const nether = /the_nether$/.test(start.dimension ?? "");
  const now = async () => cellOf(await rt.body.self());
  const inv = await rt.body.inventory();
  const fillers = [...inv.hotbar, ...inv.main].filter((s) => FILLER.test(s.id)).reduce((n, s) => n + s.count, 0);

  // A bridge: the floor at the feet's level less one, cell by cell from the edge on, until it comes back.
  const line = Array.from({ length: GAP_BRIDGE_MAX + 1 }, (_, i) => up(add(feet, d, i + 1), -1));
  const floors = await rt.body.blocks(line);
  const back = floors.findIndex((b) => solidFloor(b));
  // Where the floor comes back has to be ground, not a pillar or a spur over the same drop: PE1 (2027-01-02 01:48)
  // bridged 4 blocks onto the floor at 201 57 15, stepped one block on and fell 28 blocks into the lava sea.
  let landWhy = "";
  if (back >= 0) {
    const land = line[back]!;
    const ahead = Array.from({ length: GAP_LAND_AHEAD }, (_, i) => add(land, d, i + 1));
    const ring = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]].map(([x, z]) => ({ x: land.x + x!, y: land.y, z: land.z + z! }));
    const probes = await rt.body.blocks([...ahead, ...ring]);
    const inLine = probes.slice(0, ahead.length).findIndex((b) => !solidFloor(b));
    const wide = inLine < 0 ? ahead.length + 1 : inLine + 1;
    const around = probes.slice(ahead.length).filter((b) => solidFloor(b)).length;
    if (wide <= GAP_LAND_AHEAD && around < GAP_LAND_AROUND) landWhy = `the floor past the gap at ${fmtPos(land)} is ${wide} block${wide === 1 ? "" : "s"} wide in line, ${around} of the 8 round it solid`;
  }
  // The radius asked is not a bound on what comes back (GAP1 2027-01-02: a ghast 63 blocks off came back at 48).
  const ghast = (await rt.body.entities(GAP_GHAST_R, ["hostile"]).catch(() => [])).find((e) => /ghast/.test(e.type) && distance(e, start) <= GAP_GHAST_R);
  if (ghast) {
    const why = `a ghast ${Math.round(distance(ghast, start))} blocks off: no bridge and no digging down beside the drop with it near`;
    ctx.log(`not across the drop at ${fmtPos(o.edge)}: ${why}`);
    return { ok: false, at: feet, how: "none", why };
  }
  const bridgeWhy =
    !o.allowBridge ? "bridges are off"
    : back < 0 ? `the floor does not come back within ${GAP_BRIDGE_MAX} blocks ${dirName}`
    : landWhy ? landWhy
    : fillers < back + GAP_BRIDGE_SPARE ? `${fillers} throwaway blocks carried, ${back + GAP_BRIDGE_SPARE} wanted for a gap of ${back}`
    : "";

  // Down: the column under the feet to the floor's level, with no fluid in it or beside it.
  const depth = o.floor ? feet.y - (o.floor.y + 1) : 0;
  let downWhy =
    !o.floor ? (o.lava ? "lava under the drop" : "no floor known under the drop")
    : nether && o.floor.y < GAP_DOWN_MIN_Y ? `the floor at y ${o.floor.y} is by the lava sea`
    : depth <= 0 ? "the floor is not below the feet"
    : depth > GAP_DOWN_MAX ? `${depth} blocks down is too deep`
    : "";
  if (!downWhy) {
    const column = Array.from({ length: depth }, (_, i) => up(feet, -1 - i));
    const around = column.flatMap((c) => NEIGHBOURS.filter((n) => n.y === 0).map((n) => add(c, n)));
    const out = add(up(feet, -depth), d);
    const probes = await rt.body.blocks([...column, ...around, out, up(out, 1), up(out, -1)]);
    const fluid = probes.find((b) => HAZARD.test(b.id ?? "") || /magma|fire/.test(b.id ?? ""));
    if (fluid) downWhy = `${shortId(fluid.id!)} at ${fmtPos(fluid)} by the way down`;
    else if (probes.some((b) => !b.loaded)) downWhy = "the way down is not loaded";
  }

  const goDown = async (): Promise<CrossGapResult> => {
    const went = await digDownHere(rt, ctx, depth);
    const at = await now();
    if (went < depth) return { ok: false, at, how: "none", why: `dug down ${went} of ${depth} blocks beside the drop at ${fmtPos(o.edge)} and stopped` };
    const out = add(at, d);
    try {
      await rt.body.pathTo({ x: out.x + 0.5, y: out.y, z: out.z + 0.5 }, { reachRadius: 0.5, timeoutSeconds: 8, allowDig: true, allowPillar: false, allowSwim: false });
      await waitFor(ctx, async () => {
        const s = await now();
        return s.x === out.x && s.z === out.z;
      }, 8000, 100);
    } catch {
      // said below
    }
    await rt.body.navStop().catch(() => undefined);
    const end = await now();
    if (end.x !== out.x || end.z !== out.z) return { ok: false, at: end, how: "none", why: `dug down ${went} blocks beside the drop at ${fmtPos(o.edge)}, but could not step out ${dirName} to ${fmtPos(out)}` };
    return { ok: true, at: end, how: "down", why: `dug down ${went} blocks beside the drop at ${fmtPos(o.edge)} and stepped out onto the floor at ${fmtPos(end)}` };
  };

  const goBridge = async (): Promise<CrossGapResult> => {
    const left = Math.max(5, Math.round((deadline - Date.now()) / 1000));
    try {
      const r = await digTunnel(rt, ctx, { direction: dirName, length: back + 1, bridgeOver: back, maxSeconds: left, minHealth: o.minHealth });
      const at = await now();
      return { ok: true, at, how: "bridge", why: `bridged ${back} blocks ${dirName} over the drop at ${fmtPos(o.edge)}${o.lava ? " (lava under it)" : ""}: ${r}` };
    } catch (e) {
      if (!(e instanceof JobFailure) || /^stopped for safety/.test(e.message)) throw e;
      return { ok: false, at: await now(), how: "none", why: `the bridge ${dirName} over the drop at ${fmtPos(o.edge)} stopped: ${e.message.split("\n")[0]}` };
    }
  };

  const downFirst = o.prefer === "down" || (o.prefer !== "bridge" && !downWhy && o.toward.y < feet.y - 4);
  if (downFirst && !downWhy) return goDown();
  if (!bridgeWhy) return goBridge();
  if (!downWhy) return goDown();
  ctx.log(`no way across the drop at ${fmtPos(o.edge)}: no bridge (${bridgeWhy}), no way down (${downWhy})`);
  return { ok: false, at: feet, how: "none", why: `no bridge (${bridgeWhy}) and no way down (${downWhy})` };
}

/**
 * A 1x1 shaft straight down in `area`, until a `stopAt` block is under the feet: break it and drop into what lies
 * under it. Water or lava in or beside the next block, or under it, moves the shaft one column over within `area`;
 * a cave under it is dropped into while the fall leaves `minHealth` + 4. Only for a known spot under the player: a
 * shaft to nowhere in particular is the way into lava, and a staircase (branch_mine) is the way down for that.
 */
export async function digShaft(rt: AgentRuntime, ctx: JobContext, opts: ShaftOptions): Promise<string> {
  const t0 = Date.now();
  const deadline = t0 + (opts.maxSeconds ?? 300) * 1000;
  const minHealth = opts.minHealth ?? 8;
  const minY = opts.minY ?? -60;
  const { x0, z0, x1, z1 } = opts.area;
  const inArea = (p: Pos) => p.x >= x0 && p.x <= x1 && p.z >= z0 && p.z <= z1;
  const guard = new Guard(rt, ctx);
  // Standing on a block lower than a full one (soul sand at y 89 puts the feet at 89.875), that block is the one under
  // the feet, not the one under it.
  const feetOf = (s: Pos & { onGround?: boolean }): Pos => {
    const y = Math.floor(s.y + 0.01);
    return { x: Math.floor(s.x), y: s.onGround && s.y - y > 0.05 ? y + 1 : y, z: Math.floor(s.z) };
  };
  const start = feetOf(await rt.body.self());
  let dug = 0;
  let moves = 0;
  let pick = "";
  /** Milliseconds spent breaking (look, click, until the block goes) and falling into the cell, for the summary. */
  const spent = { brk: 0, fall: 0 };
  const tried = new Set<string>();
  const summary = (why: string, at: Pos) => {
    const per = (ms: number) => `${(ms / dug / 1000).toFixed(1)} s`;
    const pace = dug > 0 ? `, ${((Date.now() - t0) / dug / 1000).toFixed(1)} s a block (break ${per(spent.brk)}, fall ${per(spent.fall)})` : "";
    return `${why}: a shaft of ${dug} block${dug === 1 ? "" : "s"} from y ${start.y} to y ${at.y}${moves ? ` (moved over ${moves} time${moves === 1 ? "" : "s"})` : ""}${pick ? ` with the ${shortId(pick)}` : ""}${pace}`;
  };
  const holdBest = async (at: Pos): Promise<void> => {
    const inv = await rt.body.inventory();
    const best = [...inv.hotbar, ...inv.main].filter((s) => PICK_TIER[s.id] !== undefined).sort((a, b) => PICK_TIER[b.id]! - PICK_TIER[a.id]!)[0];
    if (!best) throw new JobFailure(summary("no pickaxe left", at));
    pick = best.id;
    if (best.slot < 9) {
      if (inv.selectedSlot !== best.slot) await rt.body.selectHotbar(best.slot);
    } else await holdItem(rt, best.id);
  };
  /**
   * Break `cell` until it stays open (gravel comes down into it); "" when open, else why not. `drop`: the open space
   * under it was judged already (the room the shaft is for, or a cave with a safe fall), so the mod may let it go.
   */
  const clear = async (cell: Pos, drop = false, known?: BlockProbe): Promise<string> => {
    for (let k = 0; k < 8; k++) {
      // The level's own probe stands for the first look at the block under the feet (one call fewer a level).
      const [b] = k === 0 && known ? [known] : await rt.body.blocks([cell]);
      if (!b?.loaded) return `${fmtPos(cell)} is not loaded`;
      if (b.air || (b.height ?? 1) === 0) return "";
      if (HAZARD.test(b.id ?? "") || /bedrock|barrier/.test(b.id ?? "")) return `${shortId(b.id ?? "?")} at ${fmtPos(cell)}`;
      const tb = Date.now();
      await rt.body.lookAt(centerOf(cell));
      await rt.body.breakBlock(cell, { allowDrop: drop });
      const ok = await waitFor(ctx, async () => {
        const [n] = await rt.body.blocks([cell]);
        return !!n && (n.air === true || n.id !== b.id);
      }, 6000, 50);
      spent.brk += Date.now() - tb;
      if (!ok) {
        await rt.body.stopBreaking().catch(() => undefined);
        return `could not break the ${shortId(b.id ?? "?")} at ${fmtPos(cell)}`;
      }
      // Under the feet nothing falls back in (the player stands over it): no second look. Beside the player gravel
      // or sand over the cell can come down into it, so those are looked at again.
      if (known) return "";
    }
    return `${fmtPos(cell)} keeps filling up`;
  };
  /** Over to the next column in the area (dig its two cells at the feet and head, walk in); why not, or "". */
  const moveOver = async (feet: Pos, why: string): Promise<string> => {
    tried.add(`${feet.x},${feet.z}`);
    const sides = NEIGHBOURS.filter((n) => n.y === 0).map((n) => add(feet, n)).filter((c) => inArea(c) && !tried.has(`${c.x},${c.z}`));
    for (const side of sides) {
      const probes = await rt.body.blocks([side, up(side, 1), up(side, -1)]);
      if (probes.some((b) => HAZARD.test(b.id ?? ""))) continue;
      if ((await clear(up(side, 1))) || (await clear(side))) continue;
      try {
        await rt.body.pathTo({ x: side.x + 0.5, y: side.y, z: side.z + 0.5 }, { reachRadius: 0.5, timeoutSeconds: 5, allowDig: false, allowPillar: false, allowSwim: false });
      } catch {
        // checked below
      }
      await waitFor(ctx, async () => {
        const s = feetOf(await rt.body.self());
        return s.x === side.x && s.z === side.z;
      }, 4000, 50);
      await rt.body.navStop().catch(() => undefined);
      const s = feetOf(await rt.body.self());
      if (s.x === side.x && s.z === side.z) {
        moves++;
        ctx.log(`${why}: moved the shaft over to ${fmtPos(s)}`);
        return "";
      }
    }
    return `${why}, and no other column of the area to move to`;
  };

  /**
   * The cells beside `cell` the player's box (0.6 wide) also stands over: breaking the one under its middle then drops
   * nothing (S1 12-28: "did not go down" at 596.8 1380.9, off the middle of its cell).
   */
  const alsoUnder = (s: Pos, cell: Pos): Pos[] => {
    const fx = s.x - Math.floor(s.x);
    const fz = s.z - Math.floor(s.z);
    const dx = fx < 0.3 ? -1 : fx > 0.7 ? 1 : 0;
    const dz = fz < 0.3 ? -1 : fz > 0.7 ? 1 : 0;
    const out: Pos[] = [];
    if (dx) out.push({ x: cell.x + dx, y: cell.y, z: cell.z });
    if (dz) out.push({ x: cell.x, y: cell.y, z: cell.z + dz });
    if (dx && dz) out.push({ x: cell.x + dx, y: cell.y, z: cell.z + dz });
    return out;
  };
  // Onto the middle of the column first: off it, the player still stands on the next cell's block.
  const s0 = await rt.body.self();
  if (alsoUnder(s0, feetOf(s0)).length) {
    await rt.body.pathTo({ x: start.x + 0.5, y: start.y, z: start.z + 0.5 }, { reachRadius: 0.25, timeoutSeconds: 5, allowDig: false, allowPillar: false, allowSwim: false }).catch(() => undefined);
    await waitNavigation(rt, ctx, 5000).catch(() => undefined);
  }

  let failed = 0;
  let edgeSaid = false;
  let centred = 0;
  for (;;) {
    ctx.checkpoint();
    let self = await rt.body.self();
    // Off the middle of a column two wide (a level where the edge block went too): step to the middle, so that the
    // next level is one block, not two. SPS2 (2027-01-01) broke two blocks a level all the way down, 68 levels at
    // 2.6 s a level.
    if (centred < 8 && alsoUnder(self, up(feetOf(self), -1)).length) {
      centred++;
      await centreInCell(rt, ctx).catch(() => false);
      self = await rt.body.self();
    }
    const feet = feetOf(self);
    if (Date.now() > deadline) throw new JobFailure(summary("time limit reached", feet));
    if (!inArea(feet)) throw new JobFailure(summary(`not over the spot (${x0} ${z0} to ${x1} ${z1}) but at ${fmtPos(feet)}`, feet));
    if (feet.y - 1 < minY) throw new JobFailure(summary(`down to y ${feet.y} and no ${opts.stopAt.source} under it`, feet));
    await guard.check();
    if (dug % 4 === 0) await vitals(rt, minHealth);
    if (dug % 8 === 0) await holdBest(feet);
    ctx.progress(`shaft down at ${feet.x} ${feet.z}: y ${feet.y}, ${dug} dug`);
    const under = up(feet, -1);
    const sides = NEIGHBOURS.filter((n) => n.y === 0).map((n) => add(under, n));
    const below = Array.from({ length: SHAFT_LOOK }, (_, k) => up(under, -1 - k));
    const probes = await rt.body.blocks([under, ...sides, ...below]);
    const u = probes[0]!;
    if (!u.loaded) throw new JobFailure(summary(`${fmtPos(under)} is not loaded`, feet));
    if (opts.stopAt.test(u.id ?? "")) {
      ctx.log(`${shortId(u.id!)} under the feet at ${fmtPos(under)}: breaking through`);
      await holdBest(feet);
      // S1 (12-29 practice): without allowDrop the mod refused this block ("would drop the player into the open
      // space below it") and the job failed one block short of the room.
      const why = await clear(under, true).catch((err: Error) => err.message);
      if (why) throw new JobFailure(summary(`found ${shortId(u.id!)} at ${fmtPos(under)} but ${why}`, feet));
      for (const c of alsoUnder(self, under)) await clear(c);
      if (!(await waitFor(ctx, async () => (await rt.body.self()).y < feet.y - 0.5, 4000, 100))) {
        throw new JobFailure(summary(`broke the ${shortId(u.id!)} at ${fmtPos(under)} but did not drop through it`, feet));
      }
      let last = NaN;
      await waitFor(ctx, async () => {
        const y = (await rt.body.self()).y;
        const still = y === last;
        last = y;
        return still;
      }, 3000, 150);
      const s = feetOf(await rt.body.self());
      return summary(`broke through the ${shortId(u.id!)} at ${fmtPos(under)}; now at ${fmtPos(s)}`, s);
    }
    const wet = probes.slice(0, 1 + sides.length).find((b) => HAZARD.test(b.id ?? ""));
    const k = probes.slice(1 + sides.length).findIndex((b) => !b.loaded || (!b.air && (b.height ?? 1) > 0) || HAZARD.test(b.id ?? ""));
    const land = k >= 0 ? probes[1 + sides.length + k]! : undefined;
    const drop = k + 1;
    let why = "";
    if (wet) why = `${shortId(wet.id!)} at ${fmtPos(wet)}`;
    else if (land && HAZARD.test(land.id ?? "")) why = `${shortId(land.id!)} ${drop} under the next block, at ${fmtPos(land)}`;
    else if (!u.air && (u.height ?? 1) > 0 && !land) why = `a cave over ${SHAFT_LOOK} deep under ${fmtPos(under)}`;
    else if (!u.air && drop > 3 && self.health - (drop - 3) < minHealth + 4) why = `a drop of ${drop} under ${fmtPos(under)} at health ${self.health}`;
    if (why) {
      const no = await moveOver(feet, why);
      if (no) throw new JobFailure(summary(no, feet));
      continue;
    }
    if (drop > 3 && !u.air) ctx.log(`a cave under ${fmtPos(under)}: dropping ${drop} into it`);
    const no = await clear(under, drop > 1, u).catch((err: Error) => err.message);
    if (no) {
      if (++failed >= 3) throw new JobFailure(summary(`stopped: ${no}`, feet));
      continue;
    }
    // Standing on the edge of a block beside it too (off the middle of the cell): break those as well.
    const edge = alsoUnder(self, under);
    for (const c of edge) await clear(c);
    if (edge.length && !edgeSaid) {
      edgeSaid = true;
      ctx.log(`standing over the edge of ${edge.map((c) => `${c.x} ${c.z}`).join(", ")} too: breaking ${edge.length === 1 ? "that block" : "those blocks"} as well`);
    }
    const tf = Date.now();
    const fell = await waitFor(ctx, async () => (await rt.body.self()).y < feet.y - 0.5, 3000, 50);
    spent.fall += Date.now() - tf;
    if (!fell) {
      if (++failed >= 3) throw new JobFailure(summary(`did not go down from ${fmtPos(feet)}`, feet));
      continue;
    }
    failed = 0;
    dug++;
  }
}
