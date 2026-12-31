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
import { craft, openContainerAt, pickUpDrops, placeNextToPlayer, TICK_SCALE, totalItems, waitFor } from "./skills.js";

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
/** Food that needs no cooking, for the count in the result. */
const COOKED = /^minecraft:(cooked_[a-z]+|bread|baked_potato|golden_carrot)$/;
const SMOKER = "minecraft:smoker";
const FURNACE = "minecraft:furnace";
/** Most stations set down at once (each is 8 cobblestone, a smoker 4 logs more; they come back afterwards). */
const MAX_STATIONS = 3;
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

/** Split the raw food over at most `stations` stations: one kind each, the biggest kind over two when one is free. */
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

const isLog = (id: string) => /_(log|stem)$/.test(id) || /^minecraft:(bamboo_block)$/.test(id);
const isPlanks = (id: string) => /_planks$/.test(id);

/** The planks a log of this kind makes (oak_log → oak_planks, crimson_stem → crimson_planks). */
const planksOf = (log: string) => log.replace(/_(log|stem)$/, "_planks").replace(/bamboo_block$/, "bamboo_planks");

export async function cookFood(rt: AgentRuntime, ctx: JobContext, opts: CookOptions = {}): Promise<string> {
  const t0 = Date.now();
  const deadline = t0 + (opts.maxSeconds ?? 240) * 1000;
  let counts = await rt.body.itemCounts();
  const raw: Record<string, number> = {};
  for (const id of Object.keys(RAW_FOOD)) if ((counts[id] ?? 0) > 0) raw[id] = counts[id]!;
  if (Object.keys(raw).length === 0) return `nothing raw to cook${cookedNote(counts)}`;
  const loads = planLoads(raw);
  const stations = loads.reduce((n, l) => n + l.shares.length, 0);
  const smelts = loads.reduce((n, l) => n + l.count, 0);

  // Stations: the ones carried, then smokers made from logs (a smoker is a furnace and 4 logs) where the logs also
  // leave enough to burn, else furnaces.
  const carried = () => (counts[SMOKER] ?? 0) + (counts[FURNACE] ?? 0);
  if (carried() < stations) {
    const logs = Object.entries(counts).filter(([id]) => isLog(id)).reduce((n, [, c]) => n + c, 0);
    const planks = Object.entries(counts).filter(([id]) => isPlanks(id)).reduce((n, [, c]) => n + c, 0);
    const coal = (counts["minecraft:coal"] ?? 0) + (counts["minecraft:charcoal"] ?? 0);
    const fuelLogs = Math.max(0, Math.ceil((smelts - coal * COAL_BURNS - planks * PLANK_BURNS) / PLANK_BURNS / 4));
    const want = stations - carried();
    const smokers = Math.max(0, Math.min(want, Math.floor((logs - fuelLogs - 1) / 4)));
    if ((counts["minecraft:cobblestone"] ?? 0) + (counts["minecraft:cobbled_deepslate"] ?? 0) + (counts["minecraft:blackstone"] ?? 0) < 8 * want) {
      throw new JobFailure(`${want} more smoker${want === 1 ? "" : "s"} or furnaces needed and fewer than ${8 * want} cobblestone to make them`);
    }
    if (smokers > 0) ctx.log(await craft(rt, ctx, { item: SMOKER, count: (counts[SMOKER] ?? 0) + smokers }));
    counts = await rt.body.itemCounts();
    if (carried() < stations) ctx.log(await craft(rt, ctx, { item: FURNACE, count: (counts[FURNACE] ?? 0) + stations - carried() }));
    counts = await rt.body.itemCounts();
  }
  const kinds: string[] = [];
  for (let i = 0; i < Math.min(stations, counts[SMOKER] ?? 0); i++) kinds.push(SMOKER);
  while (kinds.length < Math.min(stations, carried())) kinds.push(FURNACE);
  if (kinds.length === 0) throw new JobFailure("no smoker or furnace to cook in, and none could be made");

  // Set them down beside the player (staying on this spot: no wall broken, no walk).
  const placed: { at: Pos; kind: string }[] = [];
  try {
    for (const kind of kinds) placed.push({ at: await placeNextToPlayer(rt, ctx, kind, false, true), kind });
  } catch (err) {
    if (!(err instanceof JobFailure) || placed.length === 0) {
      await takeBack(rt, ctx, placed);
      throw err;
    }
    ctx.log(`set down ${placed.length} of ${kinds.length}: ${err.message.slice(0, 100)}`);
  }

  // Load: the raw food, then just the fuel it needs (fuel goes in whole stacks, so make it to measure first).
  const filled: { at: Pos; kind: string; raw: string; n: number }[] = [];
  const slots = [...placed];
  try {
    for (const l of loads) {
      for (const [i, share] of l.shares.entries()) {
        const station = slots.shift();
        if (!station) break;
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
        await rt.body.containerClose();
        filled.push({ ...station, raw: l.raw, n: share });
        ctx.log(`${shortId(station.kind)} at ${fmtPos(station.at)}: ${share} ${shortId(l.raw)}, ${fuel}`);
      }
    }
    if (filled.length === 0) throw new JobFailure("could not load any station");

    // Look into each station every few seconds and empty it once its input is all cooked (its fuel too); stop
    // waiting at the slowest one's time and a half, the job's limit or low health, and take out what is done.
    const longest = Math.max(...filled.map((f) => f.n * SMOKER_TICKS * (f.kind === SMOKER ? 1 : 2)));
    const waitMs = (longest / 20) * 1000 * TICK_SCALE;
    ctx.progress(`cooking ${fmtItems(Object.fromEntries(filled.map((f) => [f.raw, f.n])))} in ${filled.length} station${filled.length === 1 ? "" : "s"}: about ${Math.round(waitMs / 1000)} s`);
    const until = Math.min(deadline, Date.now() + waitMs * 1.5 + 5000);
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
          if (!input || last || low) {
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
    for (const out of new Set(Object.values(RAW_FOOD))) {
      const d = (counts[out] ?? 0) - (before[out] ?? 0);
      if (d > 0) made[out] = d;
    }
    const left: Record<string, number> = {};
    for (const id of Object.keys(RAW_FOOD)) if ((counts[id] ?? 0) > 0) left[id] = counts[id]!;
    await takeBack(rt, ctx, placed);
    placed.length = 0;
    counts = await rt.body.itemCounts();
    const secs = Math.round((Date.now() - t0) / 1000);
    const more = Object.keys(left).length ? `; still raw: ${fmtItems(left)} (run cook_food again)` : "";
    return `cooked ${Object.keys(made).length ? fmtItems(made) : "nothing"} in ${filled.length} ${filled.every((f) => f.kind === SMOKER) ? "smoker" : "station"}${filled.length === 1 ? "" : "s"} (${secs} s)${more}${cookedNote(counts)}; ${stationNote(counts)}`;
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
 * (fuel moves in whole stacks, so the planks carried before are counted in and only what is short is made).
 */
async function fuelFor(rt: AgentRuntime, ctx: JobContext, at: Pos, items: number): Promise<string> {
  let counts = await rt.body.itemCounts();
  for (const coal of ["minecraft:charcoal", "minecraft:coal"]) {
    if ((counts[coal] ?? 0) * COAL_BURNS >= items) {
      const r = await rt.body.containerTransfer("put", coal);
      return `${r.moved[coal] ?? 0} ${shortId(coal)}`;
    }
  }
  const need = Math.ceil(items / PLANK_BURNS);
  const plank = Object.keys(counts).find(isPlanks);
  let have = plank ? (counts[plank] ?? 0) : 0;
  if (have < need) {
    const log = Object.keys(counts).find(isLog);
    // Out of fuel (the planks carried all went into the station before): this one cooks nothing, and its food
    // comes back out raw at the end.
    if (!log && !plank) return `no fuel left (${need} planks, logs or coal wanted)`;
    if (log) {
      await rt.body.containerClose();
      ctx.log(await craft(rt, ctx, { item: plank ?? planksOf(log), count: need }));
      await openContainerAt(rt, ctx, at);
      counts = await rt.body.itemCounts();
      have = counts[plank ?? planksOf(log)] ?? 0;
    }
  }
  const id = plank ?? Object.keys(counts).find(isPlanks);
  if (!id) return "no planks for fuel";
  const r = await rt.body.containerTransfer("put", id);
  return `${r.moved[id] ?? 0} ${shortId(id)}${have < need ? ` (only ${have} of ${need})` : ""}`;
}

/** Break the stations set down and pick them up again (the next cook, after a trip, needs no new ones). */
async function takeBack(rt: AgentRuntime, ctx: JobContext, placed: { at: Pos; kind: string }[]): Promise<void> {
  for (const { at, kind } of placed) {
    try {
      const carried = totalItems(await rt.body.itemCounts());
      const [b] = await rt.body.blocks([at], { tool: true });
      if (b?.id !== kind) continue;
      if (b.bestSlot !== undefined) await rt.body.selectHotbar(b.bestSlot);
      await rt.body.lookAt({ x: at.x + 0.5, y: at.y + 0.5, z: at.z + 0.5 });
      await rt.body.breakBlock(at);
      const gone = await waitFor(ctx, async () => (await rt.body.blocks([at]))[0]?.air === true, 8000);
      if (!gone) {
        await rt.body.stopBreaking().catch(() => undefined);
        ctx.log(`left the ${shortId(kind)} at ${fmtPos(at)}`);
        continue;
      }
      await pickUpDrops(rt, ctx, [at], carried);
    } catch (err) {
      ctx.log(`left the ${shortId(kind)} at ${fmtPos(at)}: ${(err as Error).message.slice(0, 80)}`);
    }
  }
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
