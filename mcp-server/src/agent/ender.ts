/**
 * Ender pearls from a 2-high shelter (ender_pocket). The models were told to build one by hand in the warped forest
 * and died building it: E2 (12-19 11:09-11:13) laid cobblestone among eight endermen, was beaten down to 0.5 health
 * and burned. This job walls three sides at the feet and the head where the player stands, roofs it two blocks up
 * and leaves the side toward the nearest enderman open. Nothing is dug: its first form dug one down first, and the
 * block under the feet did not break twice in two (E1, E4 12-19 12:46). An enderman is 3 blocks tall and cannot come in; it stands at
 * the opening with its legs at the player's eyes. Then it holds like fight hold true with types ["enderman"]: it
 * looks one in the eyes for a moment over the raised shield (the client's gaze reflex keeps the view off calm
 * endermen's eyes unless an item is in use) and then down at the floor (one stared at stands still within 16 blocks
 * and teleports away within 4), hits what comes and picks up the pearls that fall close. It looks out to 32 blocks:
 * an angered enderman further than 16 teleports toward the player.
 */
import type { NearbyEntity } from "./body.js";
import { WALL_BLOCK } from "./blaze.js";
import { fmtPos, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { fight, holdItem, makeRoom, waitNavigation } from "./skills.js";

const SIDES: [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
/** Blocks a whole shelter can take: three sides at feet and head, a post and the roof. */
const SHELTER_BLOCKS = 8;
/** Close enough to a cell's middle for the walls beside it to go in (the player's hitbox is 0.6 wide). */
const MIDDLE = 0.15;
/** How far endermen are looked for before the shelter is built. */
const SEEK_R = 32;

export interface EnderPocketOptions {
  maxSeconds?: number;
  minHealth?: number;
}

/** Onto the middle of a cell: the walker first, then a few steps straight at it. */
async function toMiddle(rt: AgentRuntime, ctx: JobContext, cell: Pos): Promise<void> {
  const mid = { x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 };
  const off = async () => {
    const me = await rt.body.self();
    return Math.hypot(me.x - mid.x, me.z - mid.z);
  };
  if ((await off()) <= MIDDLE) return;
  await rt.body.pathTo(mid, { reachRadius: 0.2, timeoutSeconds: 4, allowDig: false, allowPillar: false, allowSwim: false }).catch(() => undefined);
  await waitNavigation(rt, ctx, 5000).catch(() => undefined);
  try {
    for (let i = 0; i < 12 && (await off()) > MIDDLE; i++) {
      const me = await rt.body.self();
      await rt.body.lookAt({ x: mid.x, y: me.y + 1.62, z: mid.z }).catch(() => undefined);
      await rt.body.setMovement({ forward: true, sneak: true });
      await ctx.sleep(100);
    }
  } finally {
    await rt.body.stopMovement().catch(() => undefined);
  }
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
  // From the middle of the cell: off it, the player's hitbox reaches into a wall's cell and the block will not go in
  // (E4 12-19 12:03 left a cell "CANNOT_PLACE").
  const floor = top;
  await toMiddle(rt, ctx, top);
  // Lowest first, so each block has one under or beside it to go on: the feet, the head, a post, the roof.
  const cells: Pos[] = [
    ...walls.map(([sx, sz]) => ({ x: top.x + sx, y: top.y, z: top.z + sz })),
    ...walls.map(([sx, sz]) => ({ x: top.x + sx, y: top.y + 1, z: top.z + sz })),
    { x: top.x + walls[0]![0], y: top.y + 2, z: top.z + walls[0]![1] },
    { x: top.x, y: top.y + 2, z: top.z },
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
  ctx.log(`shelter at ${fmtPos(floor)}: walled in where you stand, placed ${placed} block${placed === 1 ? "" : "s"}, open to the ${side} toward the enderman at ${fmtPos(near)}`);
  if (missed.length) ctx.log(`could not place ${missed.length}: ${missed.slice(0, 3).join(", ")}`);
  const held = await fight(rt, ctx, { radius: SEEK_R, types: ["enderman"], hold: true, maxSeconds, minHealth: opts.minHealth });
  const got = (await pearls(rt)) - start;
  return `+${got} ender pearl${got === 1 ? "" : "s"} (${await pearls(rt)} carried) from the shelter at ${fmtPos(floor)} — ${held}`;
}
