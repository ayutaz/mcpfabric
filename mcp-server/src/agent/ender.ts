/**
 * Ender pearls from a 2-high shelter (ender_pocket). The models were told to build one by hand in the warped forest
 * and died building it: E2 (12-19 11:09-11:13) laid cobblestone among eight endermen, was beaten down to 0.5 health
 * and burned. This job digs one block down where the player stands, walls three sides at head height, roofs it and
 * leaves the side toward the nearest enderman open. An enderman is 3 blocks tall and cannot come in; it stands at
 * the opening with its legs at the player's eyes. Then it holds like fight hold true with types ["enderman"]: it
 * looks one in the eyes, hits what comes and picks up the pearls that fall close.
 */
import type { NearbyEntity } from "./body.js";
import { WALL_BLOCK, digCell } from "./blaze.js";
import { fmtPos, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { fight, holdItem, makeRoom, waitFor } from "./skills.js";

const SIDES: [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
/** Blocks a whole shelter can take: three sides at feet and head, the open side's floor, a post and the roof. */
const SHELTER_BLOCKS = 9;
/** How far endermen are looked for before the shelter is built. */
const SEEK_R = 32;

export interface EnderPocketOptions {
  maxSeconds?: number;
  minHealth?: number;
}

async function pearls(rt: AgentRuntime): Promise<number> {
  return (await rt.body.itemCounts())["minecraft:ender_pearl"] ?? 0;
}

export async function enderPocket(rt: AgentRuntime, ctx: JobContext, opts: EnderPocketOptions = {}): Promise<string> {
  const maxSeconds = opts.maxSeconds ?? 600;
  const enders = (await rt.body.entities(SEEK_R, ["hostile"]).catch(() => [] as NearbyEntity[]))
    .filter((m) => /enderman$/.test(m.type))
    .sort((a, b) => a.distance - b.distance);
  if (!enders.length) {
    throw new JobFailure(`no enderman within ${SEEK_R} blocks: go where they are (the Nether's warped forest, blue-green ground and trees: observe find ["warped_nylium"]) and start ender_pocket again`);
  }
  await makeRoom(rt, ctx, 3);
  const inv = await rt.body.inventory();
  const have = [...inv.hotbar, ...inv.main].filter((s) => WALL_BLOCK.test(s.id)).reduce((n, s) => n + s.count, 0);
  if (have < SHELTER_BLOCKS) throw new JobFailure(`${have} building blocks carried: the shelter takes up to ${SHELTER_BLOCKS} (cobblestone, netherrack, dirt)`);
  const start = await pearls(rt);
  const me = await rt.body.self();
  const top = { x: Math.floor(me.x), y: Math.floor(me.y), z: Math.floor(me.z) };
  const near = enders[0]!;
  const dx = near.x - (top.x + 0.5);
  const dz = near.z - (top.z + 0.5);
  const open: [number, number] = Math.abs(dx) >= Math.abs(dz) ? [dx >= 0 ? 1 : -1, 0] : [0, dz >= 0 ? 1 : -1];
  const walls = SIDES.filter(([sx, sz]) => !(sx === open[0] && sz === open[1]));
  // One down: the feet go where the floor was, the head where the feet were, the roof one over that.
  const floor = { ...top, y: top.y - 1 };
  if (!(await digCell(rt, ctx, floor))) throw new JobFailure(`could not dig the block under you at ${fmtPos(floor)}`);
  await waitFor(ctx, async () => (await rt.body.self()).y < top.y - 0.5, 3000);
  // Lowest first, so each block has one under or beside it to go on.
  const cells: Pos[] = [
    { x: top.x + open[0], y: floor.y, z: top.z + open[1] },
    ...walls.map(([sx, sz]) => ({ x: top.x + sx, y: floor.y, z: top.z + sz })),
    ...walls.map(([sx, sz]) => ({ x: top.x + sx, y: top.y, z: top.z + sz })),
    { x: top.x + walls[0]![0], y: top.y + 1, z: top.z + walls[0]![1] },
    { x: top.x, y: top.y + 1, z: top.z },
  ];
  let placed = 0;
  const missed: string[] = [];
  for (const cell of cells) {
    ctx.checkpoint();
    const [b] = await rt.body.blocks([cell]).catch(() => []);
    if (b && b.loaded && !b.air && (b.height ?? 1) > 0) continue;
    const bag = await rt.body.inventory();
    const use = [...bag.hotbar, ...bag.main].filter((s) => WALL_BLOCK.test(s.id)).sort((a, b) => b.count - a.count)[0];
    if (!use) {
      missed.push(`${fmtPos(cell)} (no blocks left)`);
      continue;
    }
    try {
      await holdItem(rt, use.id);
      const r = await rt.body.placeAt(cell, use.id);
      if (/success|consume/i.test(r.result) || r.placed) placed++;
      else missed.push(`${fmtPos(cell)} (${r.result.slice(0, 30)})`);
    } catch (err) {
      missed.push(`${fmtPos(cell)} (${String((err as Error).message ?? err).slice(0, 40)})`);
    }
  }
  const side = open[0] ? (open[0] > 0 ? "east" : "west") : open[1] > 0 ? "south" : "north";
  ctx.log(`shelter at ${fmtPos(floor)}: dug one down, placed ${placed} block${placed === 1 ? "" : "s"}, open to the ${side} toward the enderman at ${fmtPos(near)}`);
  if (missed.length) ctx.log(`could not place ${missed.length}: ${missed.slice(0, 3).join(", ")}`);
  const held = await fight(rt, ctx, { radius: 16, types: ["enderman"], hold: true, maxSeconds, minHealth: opts.minHealth });
  const got = (await pearls(rt)) - start;
  return `+${got} ender pearl${got === 1 ? "" : "s"} (${await pearls(rt)} carried) from the shelter at ${fmtPos(floor)} — ${held}`;
}
