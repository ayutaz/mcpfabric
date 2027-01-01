/**
 * cook_food: cook every piece of raw meat (and potatoes) carried, in smokers set down beside the player, one kind of
 * food a smoker (the biggest kind split over two), then take the smokers back.
 *
 * Why (a3-dragon@E1, 12-30): the start kit's 64 cooked beef were gone in the blaze fights, and each trip up for food
 * took 26 to 32 minutes. The hunt for the beds' wool had left 26 raw mutton in the inventory that were never cooked,
 * and when the model cooked by hand it was a dozen open_container / container_transfer / sleep calls a batch in one
 * furnace (10 s an item). A smoker cooks food in 5 s, and two or three side by side divide that again.
 */
import { fmtItems, fmtPos, shortId, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { craft, openContainerAt, pickUpDrops, pillarReserve, placeNextToPlayer, TICK_SCALE, totalItems, travel, waitFor } from "./skills.js";

/** Raw food and what a smoker (or furnace) makes of it. */
export const RAW_FOOD: Record<string, string> = {
  "minecraft:beef": "minecraft:cooked_beef",
  "minecraft:porkchop": "minecraft:cooked_porkchop",
  "minecraft:mutton": "minecraft:cooked_mutton",
  "minecraft:chicken": "minecraft:cooked_chicken",
  "minecraft:rabbit": "minecraft:cooked_rabbit",
  "minecraft:cod": "minecraft:cooked_cod",
  "minecraft:salmon": "minecraft:cooked_salmon",
  "minecraft:potato": "minecraft:baked_potato",
};
/**
 * Raw ore a furnace (never a smoker) smelts, and what it makes. ST1 (01-01 practice): the spare shield's one iron took
 * a0-stock to 16 minutes, with a furnace the model could not set down underground and a climb out before smelting by
 * hand; with the ore in the bag, the cook by the spawn smelts it with the meat.
 */
export const RAW_ORE: Record<string, string> = {
  "minecraft:raw_iron": "minecraft:iron_ingot",
  "minecraft:raw_gold": "minecraft:gold_ingot",
};
/** Food that needs no cooking, for the count in the result. */
const COOKED = /^minecraft:(cooked_[a-z]+|bread|baked_potato|golden_carrot)$/;
const SMOKER = "minecraft:smoker";
const FURNACE = "minecraft:furnace";
/** Most stations set down at once (each is 8 cobblestone, a smoker 4 logs more; they come back afterwards). */
const MAX_STATIONS = 4;
/** Items one plank (or log) burns; coal and charcoal burn 8. */
const PLANK_BURNS = 1.5;
const COAL_BURNS = 8;
/** Game ticks a smoker takes for one item (a furnace takes twice as long). */
const SMOKER_TICKS = 100;
/** A kind of food with more than this goes into two stations, if one is free. */
const SPLIT_FROM = 8;

export interface CookOptions {
  maxSeconds?: number;
  minHealth?: number;
}

interface Load {
  raw: string;
  count: number;
  /** The stations this kind goes into, and how many items each gets (the first takes the bigger half). */
  shares: number[];
}

/**
 * Split the raw food over at most `stations` stations: one kind each (the most first), then the biggest kinds over
 * two while a station is free. A3-food-new@A1 (12-31): 50 mutton, 19 beef and 10 porkchop in three smokers, the
 * mutton alone, took 250 s where two halves take 125.
 */
export function planLoads(raw: Record<string, number>, stations = MAX_STATIONS): Load[] {
  const kinds = Object.entries(raw).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
  const loads: Load[] = kinds.slice(0, stations).map(([id, n]) => ({ raw: id, count: n, shares: [n] }));
  let used = loads.length;
  for (const l of loads) {
    if (used >= stations) break;
    if (l.count > SPLIT_FROM) {
      const first = Math.ceil(l.count / 2);
      l.shares = [first, l.count - first];
      used++;
    }
  }
  return loads;
}

/**
 * Odds and ends of a hunt or a dig that only fill the bag (thrown when a craft wants room; cobblestone is kept). SK1
 * (01-01 practice): after branch_mine for the spare shield's iron, the bag held diorite, dirt and gravel, and craft
 * made room by throwing 230 cobblestone; the smokers then found no room to come back.
 */
const HUNT_JUNK = /^minecraft:(leather|feather|egg|rabbit_hide|rabbit_foot|rotten_flesh|string|bone|stick|wheat_seeds|[a-z_]+_sapling|[a-z_]+_wool|dirt|oxeye_daisy|dandelion|poppy|short_grass|diorite|andesite|granite|gravel|tuff|calcite|flint)$/;
/** Free slots wanted before crafting the stations and the planks (craft throws stacks of cobblestone to make room), and for the stations coming back. */
const ROOM = 6;

const isLog = (id: string) => /_(log|stem)$/.test(id) || /^minecraft:(bamboo_block)$/.test(id);
const isPlanks = (id: string) => /_planks$/.test(id);

/** The planks a log of this kind makes (oak_log → oak_planks, crimson_stem → crimson_planks). */
const planksOf = (log: string) => log.replace(/_(log|stem)$/, "_planks").replace(/bamboo_block$/, "bamboo_planks");

export async function cookFood(rt: AgentRuntime, ctx: JobContext, opts: CookOptions = {}): Promise<string> {
  const t0 = Date.now();
  const deadline = t0 + (opts.maxSeconds ?? 240) * 1000;
  // What an earlier cook left standing (its job was stopped, as by the supervisor at nightfall): take out what is in
  // it and the station first (A3 12-31: two smokers left full at 13:14, opened by hand after the night).
  const fetched = await collectLeft(rt, ctx);
  let counts = await rt.body.itemCounts();
  const raw: Record<string, number> = {};
  for (const id of Object.keys(RAW_FOOD)) if ((counts[id] ?? 0) > 0) raw[id] = counts[id]!;
  const ores = Object.keys(RAW_ORE).filter((id) => (counts[id] ?? 0) > 0);
  if (Object.keys(raw).length === 0 && ores.length === 0) return `${fetched ? `${fetched}; ` : ""}nothing raw to cook${cookedNote(counts)}`;
  // Each ore in a furnace of its own, not split; the food in what is left of MAX_STATIONS.
  const loads = [...planLoads(raw, MAX_STATIONS - ores.length), ...ores.map((id) => ({ raw: id, count: counts[id]!, shares: [counts[id]!] }))];
  const stations = loads.reduce((n, l) => n + l.shares.length, 0);
  const smelts = loads.reduce((n, l) => n + l.count, 0);
  const needFurnaces = ores.length;

  // Room first: a hunt fills the bag with leather, feathers and wool, and craft then makes room by throwing stacks
  // of cobblestone (A1 12-31: 168 thrown away).
  await clearHuntJunk(rt, ctx);
  // Stations: the ones carried, then furnaces from cobblestone, of which as many become smokers (4 logs each) as the
  // logs allow after the fuel. The smoker's recipe is known only once a furnace has been held (A1: "no recipe for
  // smoker is known yet" before the first furnace).
  const carried = () => (counts[SMOKER] ?? 0) + (counts[FURNACE] ?? 0);
  if (carried() < stations || (counts[FURNACE] ?? 0) < needFurnaces) {
    const logs = Object.entries(counts).filter(([id]) => isLog(id)).reduce((n, [, c]) => n + c, 0);
    const planks = Object.entries(counts).filter(([id]) => isPlanks(id)).reduce((n, [, c]) => n + c, 0);
    const coal = (counts["minecraft:coal"] ?? 0) + (counts["minecraft:charcoal"] ?? 0);
    const fuelLogs = Math.max(0, Math.ceil((smelts - coal * COAL_BURNS - planks * PLANK_BURNS) / PLANK_BURNS / 4));
    const want = Math.max(stations - carried(), needFurnaces - (counts[FURNACE] ?? 0));
    const smokers = Math.max(0, Math.min(want, Math.floor((logs - fuelLogs - 1) / 4)));
    const stone = (counts["minecraft:cobblestone"] ?? 0) + (counts["minecraft:cobbled_deepslate"] ?? 0) + (counts["minecraft:blackstone"] ?? 0);
    const make = Math.min(want, Math.floor(stone / 8));
    try {
      if (make > 0) ctx.log(await craft(rt, ctx, { item: FURNACE, count: (counts[FURNACE] ?? 0) + make }));
      counts = await rt.body.itemCounts();
      const turn = Math.min(smokers, Math.max(0, (counts[FURNACE] ?? 0) - needFurnaces));
      if (turn > 0) ctx.log(await craft(rt, ctx, { item: SMOKER, count: (counts[SMOKER] ?? 0) + turn }));
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      ctx.log(`stations: ${err.message.slice(0, 140)}`);
    }
    counts = await rt.body.itemCounts();
  }
  // A station for each share: the ore's furnaces kept for it, the food in smokers first, then the furnaces over.
  const plan: { l: Load; i: number; share: number; kind: string }[] = [];
  let smokersLeft = counts[SMOKER] ?? 0;
  let furnacesLeft = counts[FURNACE] ?? 0;
  let foodFurnaces = Math.max(0, furnacesLeft - needFurnaces);
  for (const l of loads) {
    const ore = l.raw in RAW_ORE;
    for (const [i, share] of l.shares.entries()) {
      if (ore && furnacesLeft > 0) {
        plan.push({ l, i, share, kind: FURNACE });
        furnacesLeft--;
      } else if (!ore && smokersLeft > 0) {
        plan.push({ l, i, share, kind: SMOKER });
        smokersLeft--;
      } else if (!ore && foodFurnaces > 0) {
        plan.push({ l, i, share, kind: FURNACE });
        foodFurnaces--;
        furnacesLeft--;
      }
    }
  }
  const kinds = plan.map((p) => p.kind);
  if (kinds.length === 0) throw new JobFailure(`no ${ores.length && !Object.keys(raw).length ? "furnace to smelt in" : "smoker or furnace to cook in"}, and none could be made (8 cobblestone a furnace)`);

  // Set them down beside the player; in a tunnel or a staircase into its walls (A2 12-31: one cell free in a 1-wide
  // staircase, the second smoker found none "not walking off for one", and 20 mutton stayed raw).
  const placed: { at: Pos; kind: string }[] = [];
  try {
    for (const kind of kinds) placed.push({ at: await placeNextToPlayer(rt, ctx, kind), kind });
  } catch (err) {
    if (!(err instanceof JobFailure) || placed.length === 0) {
      await takeBack(rt, ctx, placed);
      throw err;
    }
    ctx.log(`set down ${placed.length} of ${kinds.length}: ${err.message.slice(0, 100)}`);
  }
  await rememberStations(rt, placed);

  // Load: the raw food, then just the fuel it needs (fuel goes in whole stacks, so make it to measure first).
  /** `burns`: the items its fuel cooks; `by`: when those should be done (a station with no fuel is done at once). */
  const filled: { at: Pos; kind: string; raw: string; n: number; burns: number; by: number }[] = [];
  let shortFuel = 0;
  try {
    for (const [k, station] of placed.entries()) {
      const { l, i, share } = plan[k]!;
      const { state } = await openContainerAt(rt, ctx, station.at);
      const size = state.size;
      if (i === 0 && l.shares.length > 1) {
        // Half the stack: right-click picks up the bigger half, a click on the input slot puts it down.
        const inv = await rt.body.inventory();
        const stack = [...inv.hotbar, ...inv.main].find((s) => s.id === l.raw);
        if (!stack) throw new JobFailure(`the ${shortId(l.raw)} went missing`);
        await rt.body.containerClick(menuSlot(stack.slot, size), "pickup", 1);
        await rt.body.containerClick(0, "pickup", 0);
      } else {
        await rt.body.containerTransfer("put", l.raw);
      }
      const fuel = await fuelFor(rt, ctx, station.at, share);
      shortFuel += fuel.short;
      await rt.body.containerClose();
      const burns = share - fuel.short;
      filled.push({ ...station, raw: l.raw, n: share, burns, by: Date.now() + itemMs(station.kind) * burns * 1.3 + 4000 * Math.sign(burns) });
      ctx.log(`${shortId(station.kind)} at ${fmtPos(station.at)}: ${share} ${shortId(l.raw)}, ${fuel.text}`);
    }
    if (filled.length === 0) throw new JobFailure("could not load any station");

    // Look into each station every few seconds and empty it once its input is all cooked (its fuel too); stop
    // waiting at the slowest one's time and a half, the job's limit or low health, and take out what is done.
    const waitMs = Math.max(...filled.map((f) => itemMs(f.kind) * f.burns));
    ctx.progress(`cooking ${fmtItems(Object.fromEntries(filled.map((f) => [f.raw, f.n])))} in ${filled.length} station${filled.length === 1 ? "" : "s"}: about ${Math.round(waitMs / 1000)} s`);
    const until = Math.min(deadline, Math.max(...filled.map((f) => f.by)));
    const before = await rt.body.itemCounts();
    const open = new Set(filled.map((_, i) => i));
    for (let round = 0; open.size > 0; round++) {
      ctx.checkpoint();
      const last = Date.now() >= until;
      const me = await rt.body.self();
      const low = opts.minHealth !== undefined && me.health <= opts.minHealth;
      if (low) ctx.log(`health ${me.health.toFixed(0)}: taking out what is done`);
      for (const i of [...open]) {
        const f = filled[i]!;
        try {
          const { state } = await openContainerAt(rt, ctx, f.at);
          const input = state.slots.find((it) => it.slot === 0 && !!it.id);
          if (!input || last || low || Date.now() >= f.by) {
            await rt.body.containerTransfer("take");
            open.delete(i);
          }
        } catch (err) {
          ctx.log(`${shortId(f.kind)} at ${fmtPos(f.at)}: ${(err as Error).message.slice(0, 100)}`);
          open.delete(i);
        } finally {
          await rt.body.containerClose().catch(() => undefined);
        }
      }
      if (last || low || open.size === 0) break;
      await ctx.sleep(Math.min(3000, Math.max(1000, until - Date.now())));
    }
    counts = await rt.body.itemCounts();
    const made: Record<string, number> = {};
    for (const out of new Set([...Object.values(RAW_FOOD), ...Object.values(RAW_ORE)])) {
      const d = (counts[out] ?? 0) - (before[out] ?? 0);
      if (d > 0) made[out] = d;
    }
    const left: Record<string, number> = {};
    for (const id of [...Object.keys(RAW_FOOD), ...Object.keys(RAW_ORE)]) if ((counts[id] ?? 0) > 0) left[id] = counts[id]!;
    await takeBack(rt, ctx, placed);
    placed.length = 0;
    counts = await rt.body.itemCounts();
    const secs = Math.round((Date.now() - t0) / 1000);
    const logsShort = Math.ceil(shortFuel / PLANK_BURNS / 4);
    const more = Object.keys(left).length
      ? `; still raw: ${fmtItems(left)} (${logsShort > 0 ? `short of fuel: get ${logsShort + 1} or more logs (collect_blocks oak_log or any log), then ` : ""}run cook_food again)`
      : "";
    return `${fetched ? `${fetched}; ` : ""}cooked ${Object.keys(made).length ? fmtItems(made) : "nothing"} in ${filled.length} ${filled.every((f) => f.kind === SMOKER) ? "smoker" : "station"}${filled.length === 1 ? "" : "s"} (${secs} s)${more}${cookedNote(counts)}; ${stationNote(counts)}`;
  } finally {
    await rt.body.containerClose().catch(() => undefined);
    if (placed.length) await takeBack(rt, ctx, placed);
  }
}

/** The player-inventory slot (0-8 hotbar, 9-35 main) as a slot of a menu whose container has `size` slots. */
export function menuSlot(invSlot: number, size: number): number {
  return invSlot < 9 ? size + 27 + invSlot : size + invSlot - 9;
}

/**
 * Put fuel for `items` into the open station: coal or charcoal if carried, else planks made to measure from logs
 * (fuel moves in whole stacks, so the planks carried before are counted in and only what is short is made). Never
 * fails: with too little fuel the station gets what there is, and `short` says how many items it cannot burn for.
 */
async function fuelFor(rt: AgentRuntime, ctx: JobContext, at: Pos, items: number): Promise<{ text: string; short: number }> {
  let counts = await rt.body.itemCounts();
  for (const coal of ["minecraft:charcoal", "minecraft:coal"]) {
    if ((counts[coal] ?? 0) * COAL_BURNS >= items) {
      const r = await rt.body.containerTransfer("put", coal);
      return { text: `${r.moved[coal] ?? 0} ${shortId(coal)}`, short: 0 };
    }
  }
  const need = Math.ceil(items / PLANK_BURNS);
  let plank = Object.keys(counts).find(isPlanks);
  if ((plank ? (counts[plank] ?? 0) : 0) < need) {
    const log = Object.keys(counts).find(isLog);
    if (log) {
      const id = plank ?? planksOf(log);
      const logs = Object.entries(counts).filter(([k]) => isLog(k)).reduce((n, [, c]) => n + c, 0);
      const can = (counts[id] ?? 0) + logs * 4;
      await rt.body.containerClose();
      try {
        ctx.log(await craft(rt, ctx, { item: id, count: Math.min(need, can) }));
      } catch (err) {
        if (!(err instanceof JobFailure)) throw err;
        ctx.log(`fuel: ${err.message.slice(0, 120)}`);
      }
      await openContainerAt(rt, ctx, at);
      counts = await rt.body.itemCounts();
      plank = id in counts ? id : Object.keys(counts).find(isPlanks);
    }
  }
  if (!plank || !counts[plank]) return { text: `no fuel (${need} planks, logs or coal wanted)`, short: items };
  const r = await rt.body.containerTransfer("put", plank);
  const moved = r.moved[plank] ?? 0;
  const short = Math.max(0, items - Math.floor(moved * PLANK_BURNS));
  return { text: `${moved} ${shortId(plank)}${short ? ` (fuel for ${items - short} of ${items})` : ""}`, short };
}

/** How long a station takes for one item (ms, at the game's tick rate). */
const itemMs = (kind: string) => (SMOKER_TICKS / 20) * 1000 * TICK_SCALE * (kind === SMOKER ? 1 : 2);

/** Throw the hunt's odds and ends while fewer than ROOM slots are free (never food, tools, blocks for building). */
async function clearHuntJunk(rt: AgentRuntime, ctx: JobContext): Promise<void> {
  const inv = await rt.body.inventory();
  const items = [...inv.hotbar, ...inv.main].filter((it) => it.slot >= 0 && it.slot <= 35);
  let free = 36 - items.length;
  if (free >= ROOM) return;
  const thrown: Record<string, number> = {};
  const reserve = pillarReserve(items); // dirt among them: the walker and break_cages pillar with it
  for (const it of items.filter((i) => HUNT_JUNK.test(i.id) && !reserve.has(i.slot)).sort((a, b) => b.slot - a.slot)) {
    if (free >= ROOM) break;
    await rt.body.dropSlot(it.slot);
    thrown[it.id] = (thrown[it.id] ?? 0) + it.count;
    free++;
  }
  if (Object.keys(thrown).length) ctx.log(`room for the stations: threw away ${fmtItems(thrown)}`);
}

/**
 * Break the stations set down and pick them up again (the next cook, after a trip, needs no new ones). All are broken
 * first and picked up together: the stage that wants a smoker carried is met the moment one is back, and the episode
 * ends then.
 */
async function takeBack(rt: AgentRuntime, ctx: JobContext, placed: { at: Pos; kind: string }[]): Promise<void> {
  const carried = totalItems(await rt.body.itemCounts());
  const broken: Pos[] = [];
  for (const { at, kind } of placed) {
    try {
      const [b] = await rt.body.blocks([at], { tool: true });
      if (b?.id !== kind) continue;
      if (b.bestSlot !== undefined) await rt.body.selectHotbar(b.bestSlot);
      await rt.body.lookAt({ x: at.x + 0.5, y: at.y + 0.5, z: at.z + 0.5 });
      await rt.body.breakBlock(at);
      const gone = await waitFor(ctx, async () => (await rt.body.blocks([at]))[0]?.air === true, 8000, 100);
      if (!gone) {
        await rt.body.stopBreaking().catch(() => undefined);
        ctx.log(`left the ${shortId(kind)} at ${fmtPos(at)}`);
        continue;
      }
      broken.push(at);
    } catch (err) {
      ctx.log(`left the ${shortId(kind)} at ${fmtPos(at)}: ${(err as Error).message.slice(0, 80)}`);
    }
  }
  if (broken.length) await pickUpDrops(rt, ctx, broken, carried, broken.length + 2).catch(() => false);
  await forgetStations(rt, broken);
}

/** The memory tag of a station cook_food set down and has not taken back yet. */
const LEFT_TAG = "cook_food";
/** How far from the player a station left by an earlier cook is fetched. */
const LEFT_RANGE = 32;

/** Remember the stations set down, so a cook stopped before taking them back (the job killed) finds them again. */
async function rememberStations(rt: AgentRuntime, placed: { at: Pos; kind: string }[]): Promise<void> {
  if (!placed.length) return;
  const world = await rt.world();
  const dim = (await rt.body.self()).dimension;
  for (const { at, kind } of placed) {
    rt.memory.add(world, {
      kind: "place",
      title: `${shortId(kind)} set down by cook_food`,
      body: "cooking: run cook_food again near it to take out the food and the station",
      tags: [LEFT_TAG],
      pos: { dim, ...at },
      fingerprint: kind,
      importance: 0.5,
    });
  }
}

async function forgetStations(rt: AgentRuntime, at: Pos[]): Promise<void> {
  if (!at.length) return;
  const world = await rt.world();
  const dim = (await rt.body.self()).dimension;
  for (const p of at) {
    const m = rt.memory.findAt(world, { dim, ...p }, ["place"]);
    if (m?.tags.includes(LEFT_TAG)) rt.memory.delete(world, m.id);
  }
}

/** Fetch the stations an earlier cook left within LEFT_RANGE: walk to each, take all it holds, break and pick it up. */
async function collectLeft(rt: AgentRuntime, ctx: JobContext): Promise<string> {
  const world = await rt.world();
  const me = await rt.body.self();
  const left = rt.memory
    .inBox(world, me.dimension, me.x - LEFT_RANGE, me.x + LEFT_RANGE, me.z - LEFT_RANGE, me.z + LEFT_RANGE)
    .filter((m) => m.kind === "place" && m.tags.includes(LEFT_TAG) && m.pos);
  if (!left.length) return "";
  const got: Record<string, number> = {};
  let back = 0;
  for (const m of left) {
    const at = { x: m.pos!.x, y: m.pos!.y, z: m.pos!.z };
    try {
      const [b] = await rt.body.blocks([at]);
      if (!b?.loaded) continue;
      if (b.id !== m.fingerprint) {
        rt.memory.delete(world, m.id);
        continue;
      }
      const self = await rt.body.self();
      if (Math.hypot(self.x - (at.x + 0.5), self.y + 1.6 - (at.y + 0.5), self.z - (at.z + 0.5)) > 4) {
        await travel(rt, ctx, at, { reach: 2 });
      }
      await openContainerAt(rt, ctx, at);
      const r = await rt.body.containerTransfer("take");
      for (const [id, n] of Object.entries(r.moved)) got[id] = (got[id] ?? 0) + n;
      await rt.body.containerClose().catch(() => undefined);
      const before = (await rt.body.itemCounts())[m.fingerprint!] ?? 0;
      await takeBack(rt, ctx, [{ at, kind: m.fingerprint! }]);
      if (((await rt.body.itemCounts())[m.fingerprint!] ?? 0) > before) back++;
    } catch (err) {
      await rt.body.containerClose().catch(() => undefined);
      ctx.log(`the ${shortId(m.fingerprint ?? "station")} left at ${fmtPos(at)}: ${(err as Error).message.slice(0, 100)}`);
    }
  }
  const took = Object.keys(got).length ? fmtItems(got) : "nothing";
  const note = `fetched ${back} station${back === 1 ? "" : "s"} an earlier cook left standing (took ${took})`;
  ctx.log(note);
  return note;
}

function cookedNote(counts: Record<string, number>): string {
  const n = Object.entries(counts).filter(([id]) => COOKED.test(id)).reduce((a, [, c]) => a + c, 0);
  return `; cooked food carried: ${n}`;
}

function stationNote(counts: Record<string, number>): string {
  const s = counts[SMOKER] ?? 0;
  const f = counts[FURNACE] ?? 0;
  return s + f > 0 ? `carrying ${[s && `${s} smoker${s === 1 ? "" : "s"}`, f && `${f} furnace${f === 1 ? "" : "s"}`].filter(Boolean).join(" and ")} for the next time` : "no smoker carried";
}
