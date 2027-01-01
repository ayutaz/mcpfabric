/**
 * blaze_stand: take blaze rods at a fortress spawner from a pocket beside the cage.
 *
 * Measured elsewhere (jevcraft's spawner drill, MIT): fighting from a hole two high and one wide beside the cage,
 * with the cage one block off and only that side open, 9 of 13 runs had seven rods in 1.6 to 3.3 minutes with
 * health at 20; in the open round the same cage 4 of 13 had them and 9 died. A blaze attacks in melee only within
 * two blocks and takes targets only in sight, so a pocket that is open toward the cage alone is seen by the
 * blazes the spawner puts beside it, and they come into the sword. Here the model was asked to build that spot
 * itself with place_block_at; R2 found the fortress five times in 60 hours and never held a rod.
 */
import type { BlockProbe, NearbyEntity } from "./body.js";
import { fmtDistance, fmtPos, horizontalDistance, shortId, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { type FireTally, PackStop, centerOf, craft, eatBest, fight, holdItem, isNotFound, makeRoom, shieldNote, shieldToOffhand, shieldWear, touchesYou, travel, vitals, waitFor, waitNavigation } from "./skills.js";

export interface BlazeStandOptions {
  maxSeconds?: number;
  /** The hold's spans between rod sweeps (SWEEP_EVERY_S). */
  sweepEverySeconds?: number;
  minHealth?: number;
  /** Pockets tried so far in this job (a pocket that sees no blaze come close is moved). */
  round?: number;
  /** How long a pocket is given before it is moved (s); tests shorten it. */
  pocketWaitSeconds?: number;
  /** When a trial pocket with no blaze near is given up early (s, TRIAL_PEEK_S); tests shorten it. */
  trialPeekSeconds?: number;
  /** How long it waits, THIN_AT blocks off, for the blazes about the spawner to despawn (s); tests shorten it. */
  thinOutSeconds?: number;
  /** A walk to a thin-out spot that gets no nearer for this long (s) gives that spot up (THIN_STALL_S); tests shorten it. */
  thinStallSeconds?: number;
  /** How long it eats and waits for START_HEALTH before walking in (s); tests shorten it. */
  healFirstSeconds?: number;
  /** Stop holding once this many blaze rods are carried (the stage's count): no more minutes under fire for rods not needed. */
  rods?: number;
  /** A pocket under fire was left: look for the cage again (the estimate, or where the blazes hover) as on the first round. */
  relocate?: boolean;
  /** Back in after thinning the blazes out where the tunnel to the stand stopped in the open under it: walk, no tunnel. */
  thinned?: boolean;
  /** A spawner seen to go to after quiet pockets (DECK_AFTER): a stand beside it, at its level. */
  toSpawner?: Pos;
  /** toSpawner is where the blazes hover (no spawner seen yet), taken for the cage as find_fortress's estimate is. */
  toGuess?: boolean;
  /** Healed once in a pocket made to heal in and gone on from it: the next such pocket is held. */
  healedOnce?: boolean;
  /** The feet of the stand left under fire: not picked again. */
  avoid?: Pos;
  /** When a hold counts as under fire (FIRE_LIMIT; shorter in tests). */
  fireLimit?: { windowS: number; blocked: number; kills: number };
}

/** kv key: the blaze spawner found last ({x, y, z, at}). */
export const SPAWNER_KEY = "blaze_spawner";
/**
 * kv key: every spawner block seen ({x, y, z, at}[], newest first). SPAWNER_KEY holds one: E2 (12-31) saw 9 60 43
 * first, then 59 62 50 took its place, and for 2 hours blaze_stand went back to that far one (no way to its stand)
 * and held pockets 8 blocks under 9 60 43 as "no spawner in sight" (1 rod in 45 minutes).
 */
export const SPAWNERS_KEY = "blaze_spawners";
const SPAWNERS_MAX = 8;

/** Remembers a spawner block seen: the one found last (SPAWNER_KEY) and in the list of all of them. */
export function rememberSpawner(rt: AgentRuntime, world: string, at: Pos): void {
  const p = { x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z), at: Date.now() };
  try {
    rt.kv.set(world, SPAWNER_KEY, p);
    const old = rt.kv.get<(Pos & { at: number })[]>(world, SPAWNERS_KEY) ?? [];
    rt.kv.set(world, SPAWNERS_KEY, [p, ...old.filter((o) => Math.hypot(o.x - p.x, o.y - p.y, o.z - p.z) > 2)].slice(0, SPAWNERS_MAX));
  } catch {
    // no memory database
  }
}

/** The spawner blocks seen in this world (not find_fortress's estimates), nearest to `near` first. */
export function seenSpawners(rt: AgentRuntime, world: string, near: Pos): (Pos & { at: number })[] {
  let out: (Pos & { at: number })[] = [];
  try {
    out = [...(rt.kv.get<(Pos & { at: number })[]>(world, SPAWNERS_KEY) ?? [])];
  } catch {
    // no memory database
  }
  return out.sort((a, b) => horizontalDistance(a, near) - horizontalDistance(b, near));
}

/** The spawners seen in this world, nearest to `near` first (the list, and the one found last). */
export function knownSpawners(rt: AgentRuntime, world: string, near: Pos): (Pos & { at: number })[] {
  const out: (Pos & { at: number })[] = [];
  try {
    out.push(...(rt.kv.get<(Pos & { at: number })[]>(world, SPAWNERS_KEY) ?? []));
    const last = rt.kv.get<Pos & { at: number; guess?: boolean }>(world, SPAWNER_KEY);
    // Not an estimate taken for the cage: Y1 (01-01 practice 16:41, 16:48) went "back to the spawner found at 10 57 47",
    // find_fortress's, 10 blocks off the cage at 9 60 43, twice, and wandered off east from there to die.
    if (last && !last.guess && !out.some((o) => Math.hypot(o.x - last.x, o.y - last.y, o.z - last.z) <= 2)) out.push(last);
  } catch {
    // no memory database
  }
  return out.sort((a, b) => horizontalDistance(a, near) - horizontalDistance(b, near));
}
/** Legs of SEEK_LEG blocks walked toward a spawner's bearing before giving up. */
/** Mobs that shut a blaze stand's opening while they are by it, and how long to wait for one to go (s). */
/** The walk stops that mean "wall in right here" (blaze fire at low health, a crowd of blazes): skills.ts waitNavigation. */
const STOP_HERE = /^stopped: (health \d+ with \d+ blaze|\d+ blazes within)/;
/** Health below which blaze_stand walls in rather than fight even one wither skeleton on the way. */
const FIGHT_GUARD_HEALTH = 14;
/** Health blaze_stand waits for (eating) before it walks in, and how long at most. */
const START_HEALTH = 16;
/** At most this long a tunnel to the stand (blocks along x and z). */
/** The tunnel runs this far under the stand's feet (the stand stands on the room's floor). */
const TUNNEL_UNDER = 5;
/** At most this far below the tunnel's level, a player digs up to it first. */
const TUNNEL_CLIMB_MAX = 14;
const TUNNEL_MAX = 52;
/** Open cells (a cave or a gap under the fortress) a tunnel walls itself through: floor, both sides and a roof each. */
const OPEN_WALL_MAX = 12;
/** Health at which a hurt player in a shut stand with nothing open goes down under it to heal. */
const SINK_AT = 8;
/** No waiting to heal in the open with a hostile other than a blaze this near (blocks). */
const HEAL_CLEAR = 6;
/** How long after digging a tunnel cell its floor is read again (ms): falling blocks take a few ticks to go. */
const FLOOR_SETTLE_MS = 400;
/** A hold by the spawner goes in spans this long, the rods swept up between them (an item lasts 300 s). */
const SWEEP_EVERY_S = 120;
/** No sweep out of the stand with this many blazes about. */
const SWEEP_MAX_BLAZES = 3;
/**
 * Drops this near the stand (blocks, horizontally) are fetched with a crowd about all the same, at health
 * SWEEP_NEAR_HEALTH or more and fewer than SWEEP_MAX_BLAZES blazes within SWEEP_CLOSE: by a working spawner the crowd
 * never thins, and R2 (12-19 05:30-05:55) left every rod it killed for, four of them 3 to 5 blocks from the stand,
 * "but 11 blazes are within 16 blocks", and ended a 600 s hold with 5 kills and no rod.
 */
const SWEEP_NEAR = 5;
/** Highest a rod may lie over the stand's feet and still be fetched: from under it, by {@link dropItDown}. */
const UNDER_MAX = 5.2;
/** Free inventory slots made before a stand: rods, and what zombified piglins drop besides. */
const ROD_ROOM = 3;
const SWEEP_NEAR_HEALTH = 16;
const SWEEP_CLOSE = 6;
/** A tunnel begins at least this far from the cage (horizontally), out of the blazes' cloud. */
const TUNNEL_FROM = 7;
/** Blazes about the spawner that send the walk in under the floor. */
const TUNNEL_BLAZES = 2;
const HEAL_FIRST_S = 45;
/**
 * Blazes from a spawner despawn a while after no player is within 32 blocks of them, and the spawner spawns none with
 * no player within 16. 44 to 58 of them hung about the spawner at 212 63 -165 in the drill worlds (12-16 20:00-21:00)
 * and all 11 Nether deaths of 15:00-21:00 were there. Coming from further than THIN_FROM, wait THIN_AT blocks off for
 * up to THIN_WAIT_S until at most THIN_LEFT are left (walking back out to it when closer).
 */
// From further than THIN_FROM, back out to THIN_AT if need be: R2 (12-16 21:53) walked to the fortress with
// travel_to first and started blaze_stand 50 blocks off the spawner.
const THIN_FROM = 24;
/** Waits between the probes that confirm a tunnel floor or wall the server took (three of them). */
const FLOOR_CONFIRM_MS = 150;
const THIN_AT = 56;
const THIN_WAIT_S = 150;
/** The time a hold needs left for the thinning out (THIN_AT off and back) where a tunnel stopped under a bridge. */
const THIN_MIN_LEFT_S = 240;
const THIN_LEFT = 4;
/** Air under a tunnel's open cell (blocks, under its floor) that stops it rather than walling a floor over the drop. */
const OPEN_DEEP = 8;
/**
 * Nearer spots (blocks off the spawner, past the 32 within which its blazes never despawn) tried when THIN_AT has no
 * way: R4 (01-01 practice) found "no route toward 26 57 86" and walled in where it stood among them.
 */
const THIN_FALLBACK = [44, 36];
/**
 * Quiet pockets (no blaze came into reach) after which the job goes to a stand beside a spawner seen, at its level,
 * within DECK_R blocks. The rods of R3, R4 (01-01 practice) and E2 (12-31) all came from the stand beside 9 60 43 on
 * its bridge; the pockets under it, or by blazes 20 m off, gave 1 rod in 20, 41 and 45 minutes.
 */
const DECK_AFTER = 2;
const DECK_R = 64;
/** Health from which one or two monsters (no wither skeleton) by a hurt player are fought, not walled in for. */
const HEAL_FIGHT_AT = 12;
/** A blaze this near (m) keeps a healed pocket held; further off, the job goes on to the stand. */
const HEALED_HOLD_R = 10;
/** Blocks off find_fortress's estimate, once a leg came by it, at which the walk by the bearings stops (checked before each leg of up to SEEK_LEG). */
const SEEK_PAST_GUESS = 12;
/** Blazes within 16 blocks of the spawner that make the hunt hold a pocket where it stands. */
const HORDE_BLAZES = 12;
/**
 * How far off the spawner a crowd is dug away from, under the floor, and how long it waits there. 34 off left the
 * blazes on its side of the cage within 32 blocks of it: D2 and D4 (12-17 02:50-03:10) waited 150 s there, came back
 * by the tunnel and found 17 and 21 about the spawner again.
 */
const ESCAPE_AT = 44;
const ESCAPE_WAIT_S = 240;
/** Cells along the way out probed for rock, and the levels tried (down from TUNNEL_UNDER under the feet). */
const ESCAPE_PROBE = 10;
const ESCAPE_LEVELS = 9;
/** More open cells than this along the way out at the best level: no tunnel away. */
const ESCAPE_GAPS_MAX = 4;
/** perception.entities returns at most this many, nearest first. */
const ENTITY_LIST_CAP = 64;
/** Health at which a held stand shuts its opening and heals inside. */
const LOW_AT = 12;
const GUARD_MOB = /^minecraft:(wither_skeleton|piglin_brute)$/;
const THREAT_WAIT_S = 45;
const SEEK_LEGS = 8;
const SEEK_LEG = 16;

/** kv key: where a blaze was last seen in the Nether ({x, y, z, at}). */
export const BLAZE_SEEN_KEY = "blaze_seen";

/** Remembers the nearest blaze among `mobs` (Nether only), so blaze_stand can go back to where they fly. */
export async function noteBlazes(rt: AgentRuntime, dimension: string, mobs: { type: string; x: number; y: number; z: number; distance: number }[]): Promise<void> {
  if (!/the_nether$/.test(dimension)) return;
  const b = mobs.filter((m) => /blaze$/.test(m.type)).sort((a, c) => a.distance - c.distance)[0];
  if (!b) return;
  try {
    rt.kv.set(await rt.world(), BLAZE_SEEN_KEY, { x: Math.floor(b.x), y: Math.floor(b.y), z: Math.floor(b.z), at: Date.now() });
  } catch {
    // no memory database: nothing to remember with
  }
}

/** A pocket with no blaze in reach for this long (s) is moved closer to them. */
const POCKET_WAIT_S = 90;
/**
 * A trial pocket is looked at after this long (s): with no kill and no blaze within TRIAL_NEAR_M it is moved closer then,
 * not after POCKET_WAIT_S. E4 (01-02 00:04-00:08) held a pocket 8 to 9 m from the blazes for 90 s twice, none came,
 * and the fireballs came in all the while with the shield gone.
 */
const TRIAL_PEEK_S = 30;
const TRIAL_NEAR_M = 6;
/** Pockets at most in one job. */
const POCKET_ROUNDS = 3;
/** How long a hurt player heals in its closed pocket before it opens it again (s). */
const HEAL_IN_S = 90;
/** How far from the stand (blocks, level) the rods left lying are picked up when the hold ends. */
const SWEEP_RADIUS = 8;
/**
 * A wither skeleton or brute within 10 blocks leaves the rods lying only when it comes on (GUARD_WATCH_MS) or stands
 * within GUARD_DROP_R of a rod or GUARD_ME_R of the player; the rods farther from it are fetched. E4 (01-02 00:43)
 * left 2 rods by its stand for a wither skeleton up on the deck by the blazes, and the stage ended 8 minutes later.
 */
const GUARD_WATCH_MS = 2500;
const GUARD_DROP_R = 5;
const GUARD_ME_R = 5;
/** A guard this much higher or lower than the rod or the player is on another floor. */
const GUARD_FLOOR_DY = 3;

export const WALL_BLOCK = /^minecraft:(netherrack|cobblestone|cobbled_deepslate|blackstone|basalt|nether_bricks|dirt|andesite|diorite|granite|tuff|stone|deepslate)$/;
const DANGER = /lava|fire|magma|soul_sand_fire/;
const SIDES = [[1, 0], [-1, 0], [0, 1], [0, -1]] as const;

export interface Stand {
  feet: Pos;
  /** Unit step from the stand toward the cage. */
  face: [number, number];
  /** Cells to fill (walls on the three closed sides at feet and head, the roof). */
  fill: Pos[];
}

const solidProbe = (b: BlockProbe | undefined) => !!b && b.loaded && !b.air && (b.height ?? 1) > 0 && !DANGER.test(b.id ?? "");
const openable = (b: BlockProbe | undefined) => !!b && b.loaded && !DANGER.test(b.id ?? "") && !/water|spawner|bedrock|chest/.test(b.id ?? "");

/**
 * The stands beside a cage at `cage`, best first: two blocks off along an axis (the cage one block off), feet at
 * the cage's level or one below, on solid ground, and needing the fewest blocks placed.
 */
export function planStands(cage: Pos, probe: (p: Pos) => BlockProbe | undefined): Stand[] {
  const out: (Stand & { cost: number })[] = [];
  for (const [fx, fz] of SIDES) {
    for (const side of [0, 1, -1]) {
      for (const dy of [0, -1]) {
        // stand at cage - 2*face (+ side offset across)
        const feet = { x: cage.x - 2 * fx + side * fz, y: cage.y + dy, z: cage.z - 2 * fz + side * fx };
        const head = { ...feet, y: feet.y + 1 };
        const gap = [{ x: feet.x + fx, y: feet.y, z: feet.z + fz }, { x: feet.x + fx, y: feet.y + 1, z: feet.z + fz }];
        if (!solidProbe(probe({ ...feet, y: feet.y - 1 }))) continue;
        if (!openable(probe(feet)) || !openable(probe(head)) || !gap.every((g) => openable(probe(g)))) continue;
        const walls: Pos[] = [{ ...feet, y: feet.y + 2 }];
        for (const [sx, sz] of SIDES) {
          if (sx === fx && sz === fz) continue;
          for (const h of [0, 1]) walls.push({ x: feet.x + sx, y: feet.y + h, z: feet.z + sz });
        }
        if (walls.some((w) => DANGER.test(probe(w)?.id ?? ""))) continue; // lava behind a wall we would dig next to
        const fill = walls.filter((w) => !solidProbe(probe(w)));
        out.push({ feet, face: [fx, fz], fill, cost: fill.length + (side !== 0 ? 0.5 : 0) + (dy !== 0 ? 0.25 : 0) });
      }
    }
  }
  return out.sort((a, b) => a.cost - b.cost).map(({ cost: _cost, ...s }) => s);
}

/**
 * A pocket where the player stands, open toward `toward` (the blazes, when no spawner is in sight): the three other
 * sides at feet and head and the roof to fill. 12-13: in 60 hours R2 never saw the fortress's spawner (walls hide it
 * from the scan), and drill D1 killed blazes by chasing them in the open, then died.
 */
export function pocketAt(feet: Pos, toward: Pos, probe: (p: Pos) => BlockProbe | undefined): Stand {
  const dx = toward.x - (feet.x + 0.5);
  const dz = toward.z - (feet.z + 0.5);
  const face: [number, number] = Math.abs(dx) >= Math.abs(dz) ? [Math.sign(dx) || 1, 0] : [0, Math.sign(dz) || 1];
  const walls: Pos[] = [{ ...feet, y: feet.y + 2 }];
  for (const [sx, sz] of SIDES) {
    if (sx === face[0] && sz === face[1]) continue;
    for (const h of [0, 1]) walls.push({ x: feet.x + sx, y: feet.y + h, z: feet.z + sz });
  }
  return { feet, face, fill: walls.filter((w) => !solidProbe(probe(w))) };
}

/** Cells around a cage that planStands reads. */
function standCells(cage: Pos): Pos[] {
  const cells: Pos[] = [];
  for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) for (let dy = -2; dy <= 2; dy++) {
    if (Math.abs(dx) + Math.abs(dz) <= 5) cells.push({ x: cage.x + dx, y: cage.y + dy, z: cage.z + dz });
  }
  return cells;
}

const key = (p: Pos) => `${p.x},${p.y},${p.z}`;

async function seenSpawner(rt: AgentRuntime, near: Pos): Promise<Pos | undefined> {
  const scan = await rt.body.scan({ radius: 2, find: ["minecraft:spawner"], findLimit: 8 });
  return (scan.found ?? []).filter((f) => /spawner$/.test(f.id)).sort((a, b) => horizontalDistance(a, near) - horizontalDistance(b, near))[0];
}

/**
 * Walk toward a spawner the line-of-sight scan does not show, by its bearing (what the debug screen's pie gives a
 * player), in legs of SEEK_LEG blocks, looking for it after each. Fortress spawners stand on raised platforms in
 * the open bridge part; in 47 blaze_stand jobs of R2 and D1 (12-12 to 12-15) the scan never saw one, and the
 * pockets they held instead kept 6 rods. Returns the spawner when it came into sight.
 */
/** Blocks the walker can pillar up on (LevelNavWorld.THROWAWAY); it takes them from the hotbar only. */
const PILLAR_BLOCK = /^minecraft:(netherrack|cobblestone|cobbled_deepslate|dirt|andesite|diorite|granite|tuff|blackstone)$/;

/** A stack of pillar blocks into the hotbar (a free slot, else one holding no tool, never the one in hand). */
export async function pillarBlocksAtHand(rt: AgentRuntime, ctx: JobContext): Promise<void> {
  const inv = await rt.body.inventory().catch(() => undefined);
  if (!inv || inv.hotbar.some((s) => PILLAR_BLOCK.test(s.id))) return;
  const stack = inv.main.filter((s) => PILLAR_BLOCK.test(s.id)).sort((a, b) => b.count - a.count)[0];
  if (!stack) return;
  const used = new Set(inv.hotbar.map((s) => s.slot));
  const slot = [...Array(9).keys()].find((i) => !used.has(i) && i !== inv.selectedSlot)
    ?? inv.hotbar.find((s) => s.slot !== inv.selectedSlot && !/_(pickaxe|sword|axe|shovel)$|shield|food|bread|cooked|bow|arrow|bucket/.test(s.id))?.slot;
  if (slot === undefined) return;
  await rt.body.swapSlots(stack.slot, slot).catch(() => undefined);
  ctx.log(`${shortId(stack.id)} into the hotbar to climb on`);
}

/** find_fortress's estimate of the nearest spawner (nether.ts SPAWNER_GUESS_KEY), placed from bearings at three spots. */
const SPAWNER_GUESS_KEY = "nether_search.spawner_guess";
/** Within this many blocks of that estimate (horizontally) the spawner is taken to be there, not looked for by a bearing. */
const GUESS_HERE = 6;
/** How close (blocks, horizontally) to that estimate a walk stopped by blazes takes it as the cage. */
const GUESS_CAGE_R = 16;
/** Blazes in one group (within 6 blocks of one another) that place the cage where they hover, with no estimate. */
const HOVER_MIN = 3;
/** A hold under fire: more than 20 fireballs taken and fewer than 2 kills in 2 minutes (about 85 in 9 minutes in SH4). */
const FIRE_LIMIT = { windowS: 120, blocked: 20, kills: 2 };

async function seekSpawner(rt: AgentRuntime, ctx: JobContext, minHealth: number, stopped: { here: boolean; near?: boolean }): Promise<Pos | undefined> {
  let heading: number | undefined;
  /** find_fortress's estimate, and whether a leg came within GUESS_HERE of it (see SEEK_PAST_GUESS). */
  let estimate: Pos | undefined;
  let reached = false;
  // The first bearing: toward the spawner find_fortress placed, when it has (F1 12-29 followed the first of four bearings,
  // the yaws' order, to a spawner 70 blocks off and missed the fortress's near one).
  try {
    const guess = rt.kv.get<Pos & { at: number }>(await rt.world(), SPAWNER_GUESS_KEY);
    const me = await rt.body.self();
    // Right by it already: no leg by a bearing, which from here points anywhere and the first of them to another
    // spawner. SB1 (12-31 practice) stood 2 blocks from find_fortress's 9 39 (the cage at 9 60 43, over the floor),
    // walked 16 blocks east by the first bearing and held pockets 17 blocks off the cage for 10 minutes. The caller
    // takes the estimate as the cage.
    if (guess && Date.now() - guess.at < 3_600_000 && horizontalDistance(guess, me) <= GUESS_HERE) {
      ctx.log(`find_fortress placed the nearest spawner at about ${guess.x} ${guess.z}, ${Math.round(horizontalDistance(guess, me))} blocks off: it is here, out of sight; not walking off by a bearing`);
      stopped.near = true;
      const seen = await seenSpawner(rt, me);
      return seen && horizontalDistance(seen, me) <= 40 ? seen : undefined;
    }
    if (guess && Date.now() - guess.at < 3_600_000 && horizontalDistance(guess, me) > 4 && horizontalDistance(guess, me) <= 160) {
      estimate = guess;
      heading = Math.round((Math.atan2(-(guess.x + 0.5 - me.x), guess.z + 0.5 - me.z) * 180) / Math.PI);
      ctx.log(`find_fortress placed the nearest spawner at about ${guess.x} ${guess.z}: following the bearing toward it`);
    }
  } catch {
    // no memory database
  }
  await pillarBlocksAtHand(rt, ctx);
  for (let leg = 0; leg < SEEK_LEGS; leg++) {
    ctx.checkpoint();
    const me = await rt.body.self();
    const seen = await seenSpawner(rt, me);
    if (seen && horizontalDistance(seen, me) <= 40) return seen;
    // Past the estimate by the bearings, which then lead to another spawner: Y1 (01-01 practice 16:45 and 16:51) came by
    // find_fortress's 10 47, followed the bearings east 35 blocks on over broken ground, was shot down and fell to death.
    if (estimate) {
      const off = horizontalDistance(estimate, me);
      if (off <= GUESS_HERE) reached = true;
      else if (reached && off > SEEK_PAST_GUESS) {
        ctx.log(`${Math.round(off)} blocks past find_fortress's estimate ${estimate.x} ${estimate.z} by the bearings: not on after another spawner`);
        stopped.near = true;
        return undefined;
      }
    }
    const { spawners } = await rt.body.spawnerBearings().catch(() => ({ spawners: [] as { yaw: number; vertical: string }[] }));
    if (!spawners.length) {
      if (leg === 0) ctx.log("no spawner in the rendered chunks");
      return undefined;
    }
    // Keep after the one already followed: the bearing nearest the last heading.
    const diff = (a: number, b: number) => Math.abs(((a - b + 540) % 360) - 180);
    let byBlazes = false;
    if (heading === undefined && spawners.length > 1) {
      // No estimate: the bearing toward the blazes about, whose spawner is the near one (the list is in the yaws'
      // order, not by distance: SA3 12-31 walked the first of four, SE toward a spawner 30 blocks off, with the cage
      // 11 blocks west among the blazes it then held a pocket open to).
      const blazes = (await rt.body.entities(24, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => /blaze$/.test(m.type));
      if (blazes.length) {
        const cx = blazes.reduce((t, m) => t + m.x, 0) / blazes.length;
        const cz = blazes.reduce((t, m) => t + m.z, 0) / blazes.length;
        if (Math.hypot(cx - me.x, cz - me.z) >= 3) {
          heading = Math.round((Math.atan2(-(cx - me.x), cz - me.z) * 180) / Math.PI);
          byBlazes = true;
          ctx.log(`${blazes.length} blaze${blazes.length === 1 ? "" : "s"} about (round ${Math.floor(cx)} ${Math.floor(cz)}): the spawner's bearing toward them`);
        }
      }
    }
    const b = heading === undefined ? spawners[0]! : [...spawners].sort((x, y) => diff(x.yaw, heading!) - diff(y.yaw, heading!))[0]!;
    // A bearing that swings a lot after a leg: the spawner is close, take shorter steps.
    const turned = !byBlazes && heading !== undefined && diff(b.yaw, heading) > 75;
    if (turned) ctx.log(`the spawner's bearing turned from ${heading} to ${b.yaw} degrees: it is close by`);
    heading = b.yaw;
    const rad = (b.yaw * Math.PI) / 180;
    // "above" is more than 6 blocks up: the cages stand on the bridges, well over the Nether floor the walk starts
    // on, so each leg climbs (D1 12-16 00:40: legs at the player's height ended under the bridge, "no route").
    const rise = b.vertical === "above" ? 6 : b.vertical === "below" ? -4 : 0;
    const legTo = (len: number): Pos => ({
      x: Math.floor(me.x - Math.sin(rad) * len),
      y: Math.floor(me.y) + rise,
      z: Math.floor(me.z + Math.cos(rad) * len),
    });
    let step = turned ? SEEK_LEG / 2 : SEEK_LEG;
    let to = legTo(step);
    ctx.log(`a spawner ${b.vertical === "level" ? "" : `${b.vertical} you `}at bearing ${b.yaw} degrees: walking ${step} blocks toward it, to ${fmtPos(to)}`);
    ctx.progress(`toward the spawner at bearing ${b.yaw}`);
    for (let tries = 0; ; tries++) {
      try {
        await travel(rt, ctx, to, { reach: 3, minHealth });
        break;
      } catch (err) {
        if (!(err instanceof JobFailure) || (err.message.startsWith("stopped") && !STOP_HERE.test(err.message))) throw err;
        if (tries === 0 && !err.message.startsWith("stopped") && step > 4) {
          // a wall or a drop in the way of the whole leg: half of it often goes round (then the next leg goes on)
          step = Math.floor(step / 2);
          to = legTo(step);
          ctx.log(`no way the whole leg: trying ${step} blocks, to ${fmtPos(to)}`);
          continue;
        }
        ctx.log(`could not walk on toward it: ${err.message.slice(0, 120)}`);
        if (STOP_HERE.test(err.message)) stopped.here = true;
        const there = await seenSpawner(rt, await rt.body.self());
        return there && horizontalDistance(there, await rt.body.self()) <= 40 ? there : undefined;
      }
    }
  }
  const last = await rt.body.self();
  const seen = await seenSpawner(rt, last);
  return seen && horizontalDistance(seen, last) <= 40 ? seen : undefined;
}

async function rods(rt: AgentRuntime): Promise<number> {
  return (await rt.body.itemCounts().catch(() => ({} as Record<string, number>)))["minecraft:blaze_rod"] ?? 0;
}

/** Break one cell with a pickaxe in hand; whether it is air now. */
export async function digCell(rt: AgentRuntime, ctx: JobContext, cell: Pos): Promise<boolean> {
  const [b] = await rt.body.blocks([cell], { tool: true });
  if (!b || !b.loaded) return false;
  if (b.air || (b.height ?? 1) === 0) return true;
  if ((b.hardness ?? 0) < 0 || DANGER.test(b.id ?? "")) return false;
  // A pickaxe kept in the main inventory is no best slot: D4 (12-16 10:32) stood over nether bricks with its
  // sword in hand and gave up after 6 s. Take one into the hand.
  let byHand = false;
  // The best slot is a tool's only when a tool is in the hotbar: with the pickaxe in the main inventory it named the
  // netherrack in hand (D4 12-17 05:30 "nether_quartz_ore ... did not break (holding netherrack)", a wooden pickaxe
  // in the main inventory).
  const inv = await rt.body.inventory();
  const best = b.bestSlot !== undefined ? inv.hotbar.find((st) => st.slot === b.bestSlot) : undefined;
  if (best && /_(pickaxe|shovel|axe|hoe)$|shears/.test(best.id)) await rt.body.selectHotbar(b.bestSlot!).catch(() => undefined);
  else {
    const pick = [...inv.hotbar, ...inv.main].find((st) => /_pickaxe$/.test(st.id));
    if (pick) await holdItem(rt, pick.id).catch(() => undefined);
    else if (b.bestSlot !== undefined) await rt.body.selectHotbar(b.bestSlot).catch(() => undefined);
    byHand = !pick;
  }
  // Under fire the client's shield reflex takes the use key and turns the head to each fireball, and no block breaks
  // (D2, D3, D4 12-17 03:20-03:50 each stopped at the first cell of the tunnel away from 13 to 32 blazes): aim and
  // swing again in each gap it leaves.
  // Only after the shield went up: a new swing starts the block's breaking over.
  let cut = false;
  const swing = async (): Promise<void> => {
    await rt.body.lookAt(centerOf(cell)).catch(() => undefined);
    await rt.body.breakBlock(cell).catch(() => undefined);
  };
  await swing();
  const gone = await waitFor(ctx, async () => {
    if ((await rt.body.blocks([cell]))[0]?.air) return true;
    const shielding = /shield/.test((await rt.body.self()).reflex ?? "");
    if (shielding) cut = true;
    else if (cut) {
      cut = false;
      await swing();
    }
    return false;
    // By hand a block takes five times its hardness in seconds: D4 (12-17 03:55), its pickaxe worn out, gave up on
    // nether bricks (10 s) after 10 s.
  }, byHand ? Math.min(30_000, 3000 + (b.hardness ?? 1) * 5500) : Math.min(20_000, 2000 + (b.hardness ?? 1) * 4000), 150);
  if (!gone) {
    await rt.body.stopBreaking().catch(() => undefined);
    // Why, for the record: D2 and D4 (12-17 03:20) each stopped "digging at 212 64 -176", their own cobbled_deepslate
    // wall, with a wooden pickaxe in the inventory.
    const eq = (await rt.body.equipment().catch(() => undefined)) as { mainHand?: { id?: string } } | undefined;
    const me = await rt.body.self().catch(() => undefined);
    ctx.log(`${shortId(b.id ?? "?")} at ${fmtPos(cell)} did not break (holding ${shortId(eq?.mainHand?.id ?? "nothing")}${me ? `, at ${me.x.toFixed(1)} ${me.y.toFixed(1)} ${me.z.toFixed(1)}` : ""})`);
  }
  return gone;
}

/**
 * A drop straight over the player's head (the walker took the tunnel under the floor: D4 12-16 12:30 stood 0.3 m
 * under three rods, each on the floor two blocks up): break what lies between, and the rod falls in.
 */
async function dropItDown(rt: AgentRuntime, ctx: JobContext, drop: { x: number; y: number; z: number }): Promise<boolean> {
  const me = await rt.body.self();
  if (Math.hypot(me.x - drop.x, me.z - drop.z) > 1 || drop.y < me.y + 1.5 || drop.y > me.y + 5) return false;
  const had = await rods(rt);
  const col = { x: Math.floor(me.x), z: Math.floor(me.z) };
  for (let y = Math.floor(me.y) + 2; y < Math.floor(drop.y); y++) if (!(await digCell(rt, ctx, { ...col, y }))) break;
  await waitFor(ctx, async () => (await rods(rt)) > had, 2500);
  return (await rods(rt)) > had;
}

/**
 * Straight at a drop a few blocks off, not by the walker, jumping when it lies higher: the walker found no way to
 * a rod 2 blocks off and one down (D1 12-16 08:14), nor to rods on the spawner's platform one up (D1 11:33, three
 * of them, "picked up 0 of the 3"). An item is picked up within about a block, so a few steps are enough.
 */
async function straightTo(rt: AgentRuntime, ctx: JobContext, drop: { x: number; y: number; z: number }): Promise<boolean> {
  const [under] = await rt.body.blocks([{ x: Math.floor(drop.x), y: Math.floor(drop.y) - 1, z: Math.floor(drop.z) }]).catch(() => [] as BlockProbe[]);
  if (under && DANGER.test(under.id ?? "")) return false;
  const start = await rt.body.self();
  if (Math.hypot(start.x - drop.x, start.z - drop.z) > SWEEP_RADIUS) return false;
  const had = await rods(rt);
  try {
    for (let i = 0; i < 40; i++) {
      const me = await rt.body.self();
      if ((await rods(rt)) > had) return true;
      if (Math.hypot(me.x - drop.x, me.z - drop.z) < 0.5) break;
      await rt.body.lookAt({ x: drop.x, y: me.y + 1.62, z: drop.z }).catch(() => undefined);
      await rt.body.setMovement({ forward: true, jump: drop.y > me.y + 0.5 });
      await ctx.sleep(150);
    }
  } finally {
    await rt.body.stopMovement().catch(() => undefined);
  }
  await ctx.sleep(250);
  return (await rods(rt)) > had;
}

/**
 * The rods a hold left lying round the stand, picked up before the job ends. Over 12-12 to 12-15 R2 and D1 killed
 * about 31 blazes from stands and kept 6 rods: the hold fetches a drop only with every blaze 8 m off, and a rod
 * left there was walked away from when the job ended.
 */
async function sweepRods(rt: AgentRuntime, ctx: JobContext, feet: Pos): Promise<number> {
  if ((await rt.body.self()).health < 10) return 0;
  const about = await rt.body.entities(16, ["hostile"]).catch(() => [] as NearbyEntity[]);
  const guards = about.filter((m) => /wither_skeleton|piglin_brute/.test(m.type) && m.distance <= 10);
  // Not out among a swarm: D4 (12-16 15:52, 16:26) walked out of its pocket for a rod with 22 and 31 blazes about and
  // died within seconds, burnt once and once beaten down from 20 health by zombified piglins on the way.
  const blazes = about.filter((m) => /blaze$/.test(m.type)).length;
  let drops = (await rt.body.entities(14, ["item"]).catch(() => [] as NearbyEntity[]))
    .filter((e) => e.item?.id === "minecraft:blaze_rod" && horizontalDistance(e, feet) <= SWEEP_RADIUS && e.y - feet.y >= -4 && e.y - feet.y <= UNDER_MAX)
    .sort((a, b) => horizontalDistance(a, feet) - horizontalDistance(b, feet))
    .slice(0, 4);
  if (!drops.length) return 0;
  const near = drops.filter((d) => horizontalDistance(d, feet) <= SWEEP_NEAR);
  const close = about.filter((m) => /blaze$/.test(m.type) && m.distance <= SWEEP_CLOSE).length;
  if (blazes >= SWEEP_MAX_BLAZES && !guards.length && near.length && (await rt.body.self()).health >= SWEEP_NEAR_HEALTH && close < SWEEP_MAX_BLAZES) {
    ctx.log(`${blazes} blazes within 16 blocks, ${close} within ${SWEEP_CLOSE}: fetching only the ${near.length} rod${near.length > 1 ? "s" : ""} within ${SWEEP_NEAR} blocks of the stand`);
    drops = near;
  } else if (blazes >= SWEEP_MAX_BLAZES && !guards.length) {
    ctx.log(`${drops.length} blaze rod drop${drops.length > 1 ? "s" : ""} by the stand, but ${blazes} blazes are within 16 blocks: left there`);
    return 0;
  }
  if (guards.length) {
    const what = guards[0]!.type.replace("minecraft:", "");
    const sameFloor = (g: NearbyEntity, p: Pos, r: number) => horizontalDistance(g, p) <= r && Math.abs(g.y - p.y) <= GUARD_FLOOR_DY;
    const me0 = await rt.body.self();
    await ctx.sleep(GUARD_WATCH_MS);
    const later = (await rt.body.entities(16, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => GUARD_MOB.test(m.type) && m.distance <= 12);
    const coming = later.find((g) => {
      const was = guards.find((o) => o.uuid === g.uuid);
      return (was && g.distance < was.distance - 1) || sameFloor(g, me0, GUARD_ME_R);
    });
    if (coming) {
      ctx.log(`${drops.length} blaze rod drop${drops.length > 1 ? "s" : ""} by the stand, but a ${coming.type.replace("minecraft:", "")} ${fmtDistance(coming.distance)} off is coming on: left there`);
      return 0;
    }
    const clear = drops.filter((d) => !later.some((g) => sameFloor(g, d, GUARD_DROP_R)));
    if (!clear.length) {
      ctx.log(`${drops.length} blaze rod drop${drops.length > 1 ? "s" : ""} by the stand, but a ${what} stands by ${drops.length > 1 ? "them" : "it"}: left there`);
      return 0;
    }
    ctx.log(`a ${what} within 10 blocks, not coming on in ${GUARD_WATCH_MS / 1000}s: fetching the ${clear.length} rod${clear.length > 1 ? "s" : ""} over ${GUARD_DROP_R} blocks from it`);
    drops = clear;
  }
  const start = await rods(rt);
  ctx.log(`${drops.length} blaze rod drop${drops.length > 1 ? "s" : ""} left by the stand: picking ${drops.length > 1 ? "them" : "it"} up`);
  const misses: string[] = [];
  for (const d of drops) {
    ctx.checkpoint();
    const had = await rods(rt);
    let why = "";
    // A rod on top of a wall or a bridge deck over the stand: in under it at the feet's height, then up through
    // what lies between, and it falls in. R2 (12-19 07:58-08:08) saw five of seven rods land on the deck 5 blocks
    // over its stand, by the blazes, where the walker had no way up.
    const high = d.y >= feet.y + 1.5;
    if (high) {
      try {
        await rt.body.pathTo({ x: Math.floor(d.x) + 0.5, y: feet.y, z: Math.floor(d.z) + 0.5 }, { reachRadius: 0.4, timeoutSeconds: 8, allowDig: true, allowPillar: false, allowSwim: false });
        await waitNavigation(rt, ctx, 12_000);
      } catch (err) {
        if (!isNotFound(err) && !(err instanceof JobFailure)) throw err;
      }
      await dropItDown(rt, ctx, d);
      // Never up onto the deck after it: R2 (09:24) and D3 (09:51) on 12-19 climbed to a rod among the blazes on it,
      // the walker pillaring and the straight walk jumping, and were burnt and shot down from 13 and 20 health.
      if ((await rods(rt)) <= had) why = "over the stand, not reached from under it";
    }
    if (!high && (await rods(rt)) <= had) {
      try {
        await rt.body.pathTo({ x: d.x, y: d.y, z: d.z }, { reachRadius: 0.5, timeoutSeconds: 8, allowDig: true, allowPillar: d.y > feet.y + 0.9, allowSwim: false });
        await waitNavigation(rt, ctx, 12_000);
      } catch (err) {
        if (!isNotFound(err) && !(err instanceof JobFailure)) throw err;
        why = String((err as Error).message ?? err).slice(0, 80);
      }
    }
    await ctx.sleep(400);
    if (!high && (await rods(rt)) <= had) await dropItDown(rt, ctx, d);
    if (!high && (await rods(rt)) <= had) await straightTo(rt, ctx, d);
    if ((await rods(rt)) <= had) {
      const me = await rt.body.self();
      misses.push(`${fmtPos(d)} (${why || `walked to ${Math.hypot(me.x - d.x, me.z - d.z).toFixed(1)} m of it`})`);
    }
    if ((await rt.body.self()).health < 10) break;
    if (guards.length) {
      const me = await rt.body.self();
      const g = (await rt.body.entities(8, ["hostile"]).catch(() => [] as NearbyEntity[])).find((m) => GUARD_MOB.test(m.type) && horizontalDistance(m, me) <= GUARD_ME_R && Math.abs(m.y - me.y) <= GUARD_FLOOR_DY);
      if (g) {
        ctx.log(`a ${g.type.replace("minecraft:", "")} came within ${GUARD_ME_R} blocks: back to the stand`);
        break;
      }
    }
  }
  if (misses.length) ctx.log(`rod drops not reached: ${misses.join("; ")}`);
  try {
    await rt.body.pathTo({ x: feet.x + 0.5, y: feet.y, z: feet.z + 0.5 }, { reachRadius: 0.4, timeoutSeconds: 8, allowDig: true, allowPillar: false, allowSwim: false });
    await waitNavigation(rt, ctx, 10_000);
  } catch (err) {
    if (!isNotFound(err) && !(err instanceof JobFailure)) throw err;
  }
  const got = (await rods(rt)) - start;
  ctx.log(`picked up ${got} of the ${drops.length} rod drop${drops.length > 1 ? "s" : ""} round the stand`);
  return got;
}

/**
 * Under the floor to the stand, out of the blazes' sight: down to TUNNEL_UNDER blocks under the stand, along x
 * then z at that level, then up into the stand. The fortress floors are two or three blocks of brick over brick
 * pillars and netherrack (D4's world, 12-16: x 191 to 214 under the spawner's corridor solid at y 57-58), and 16 of
 * the 20 Nether deaths of 12-16 06:00-10:00 fell in that open corridor and room (x 199-216), on the walk in or while
 * a pocket went up there. Gives up (false) at lava, at open space ahead, or when a step is not taken; the walk in
 * then goes on from where the tunnel ended.
 */
async function tunnelTo(rt: AgentRuntime, ctx: JobContext, to: Pos, opts: { stayUnder?: boolean; stopped?: { why: string } } = {}): Promise<boolean> {
  const me = await rt.body.self();
  let start = { x: Math.floor(me.x), y: Math.floor(me.y), z: Math.floor(me.z) };
  // Under the stand's floor, not under the player: D1 and D3 (12-16 10:25) started from y 57 and dug to 54 and 52,
  // into the open gaps between the brick pillars under the corridor. A player lower than that, in the open under the
  // fortress, digs up to it first: D1 (12-16 10:55-11:12) tunnelled from y 55 five times into the same open space.
  let level = to.y - TUNNEL_UNDER;
  if (Math.abs(to.x - start.x) + Math.abs(to.z - start.z) > TUNNEL_MAX) return false;
  if (level - start.y > TUNNEL_CLIMB_MAX) return false;
  const probe = async (cells: Pos[]) => new Map((await rt.body.blocks(cells)).map((b) => [key(b), b]));
  const around = (c: Pos): Pos[] => [
    { ...c, y: c.y - 1 }, { ...c, y: c.y + 2 },
    ...[0, 1].flatMap((h) => SIDES.map(([sx, sz]) => ({ x: c.x + sx, y: c.y + h, z: c.z + sz }))),
  ];
  const lava = (m: Map<string, BlockProbe>, cells: Pos[]) => cells.find((c) => DANGER.test(m.get(key(c))?.id ?? ""));
  const dig = (cell: Pos) => digCell(rt, ctx, cell);
  const goTo = async (cell: Pos, allowPillar = false): Promise<boolean> => {
    try {
      // To the middle of the cell: a target at its corner left D4 (12-16 12:20) at x 201.98 for the cell at 202, and
      // the step counted as not taken (D2 11:40 the same).
      await rt.body.pathTo({ x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 }, { reachRadius: 0.4, timeoutSeconds: 8, allowDig: true, allowPillar, allowSwim: false });
      await waitNavigation(rt, ctx, 12_000);
    } catch {
      // checked by where the player is
    }
    let s = await rt.body.self();
    // Over the cell in its own column: still falling down the shaft dug for it. The step was judged mid-fall, "the
    // step to 199 57 -164 ended at 199.5 59.2 -163.5" and the tunnel given up (D1-D4 12-17/18, 14 times "getting down
    // to y 57"), and the hunt walked on over the floor among the blazes.
    if (Math.floor(s.x) === cell.x && Math.floor(s.z) === cell.z && s.y > cell.y && s.y < cell.y + 4) {
      await waitFor(ctx, async () => Math.floor((await rt.body.self()).y) <= cell.y, 2000, 100);
      s = await rt.body.self();
    }
    const there = Math.floor(s.x) === cell.x && Math.floor(s.z) === cell.z && Math.floor(s.y) === cell.y;
    // Where the step ended, for the record: 30 of the 60 tunnels of 12-16 stopped "on the step to" or "climbing".
    if (!there) ctx.log(`the step to ${fmtPos(cell)} ended at ${s.x.toFixed(1)} ${s.y.toFixed(1)} ${s.z.toFixed(1)}`);
    return there;
  };
  // One step along the dug tunnel, straight at the cell's middle: the walker stopped at the cell's edge (x 210.0 for
  // the cell at 210, "the step to 210 57 -162 ended at 210.0 57.0 -161.5", D1 D3 D4 R2 12-16 21:00-22:30).
  const stepInto = async (cell: Pos, sneak = false): Promise<boolean> => {
    const mid = { x: cell.x + 0.5, z: cell.z + 0.5 };
    try {
      for (let i = 0; i < 24; i++) {
        const s = await rt.body.self();
        if (Math.hypot(s.x - mid.x, s.z - mid.z) < 0.3) break;
        await rt.body.lookAt({ x: mid.x, y: s.y + 1.62, z: mid.z }).catch(() => undefined);
        await rt.body.setMovement({ forward: true, ...(sneak ? { sneak: true } : {}) });
        await ctx.sleep(100);
      }
    } finally {
      await rt.body.stopMovement().catch(() => undefined);
    }
    const s = await rt.body.self();
    return Math.floor(s.x) === cell.x && Math.floor(s.z) === cell.z && Math.floor(s.y) === cell.y;
  };
  const floorAt = async (cell: Pos): Promise<boolean> => {
    const inv = await rt.body.inventory();
    const item = [...inv.hotbar, ...inv.main].find((st) => WALL_BLOCK.test(st.id));
    if (!item) return false;
    if (!(await holdItem(rt, item.id).then(() => true, () => false))) return false;
    const r = await rt.body.placeAt(cell, item.id).catch(() => ({ result: "failed", placed: false }));
    if (r.placed === true) return true;
    // A dedicated server answers with the client's guess ("Success[...]", placed null), and the client shows the block
    // until the server's refusal comes back: a floor only once a probe after that still finds it. E2 (12-31 22:35 and
    // 01-01 00:03) walled the tunnel through open space at 104 55 77 and 100 55 75, stepped on and fell into the lava
    // sea at y 31, the same in practice EB1 (120 31 93).
    for (let i = 0; i < 3; i++) {
      await ctx.sleep(FLOOR_CONFIRM_MS);
      if (!solidProbe((await rt.body.blocks([cell]))[0])) return false;
    }
    return true;
  };
  const stop = (why: string) => {
    if (opts.stopped) opts.stopped.why = why;
    ctx.log(`tunnel stopped ${why}: walking on from here`);
    return false;
  };
  const toWhat = opts.stayUnder ? "away from the spawner" : "to the stand";
  ctx.log(`tunnelling ${toWhat} at ${fmtPos(to)} under the floor (y ${level}), out of the blazes' sight`);
  ctx.progress(`tunnelling ${toWhat} at ${fmtPos(to)}`);
  // Down where the player stands, or beside it: the corridor's floor stands on brick pillars with open gaps under it
  // (R2 12-16 12:02: "no floor at y 56 under 200 -163", the next column had one).
  if (start.y >= level) {
    const cols = [start, ...SIDES.map(([sx, sz]) => ({ x: start.x + sx, y: start.y, z: start.z + sz }))]
      .sort((a, b) => Math.abs(a.x - to.x) + Math.abs(a.z - to.z) - (Math.abs(b.x - to.x) + Math.abs(b.z - to.z)));
    // Up to two higher, still under the stand's floor, when nothing holds at the usual level: the rooms under the
    // second spawner are open from y 63 down (D1 12-17 06:21 and 06:24 "no floor at y 62 under 202 -172", D4 06:00).
    const levels = [level, level + 1, level + 2].filter((l) => l <= to.y - 3 && l <= start.y);
    const floors = await probe(cols.flatMap((c) => [...levels.map((l) => ({ ...c, y: l - 1 })), c, { ...c, y: c.y + 1 }]));
    const held = levels.find((l) => cols.some((c) => solidProbe(floors.get(key({ ...c, y: l - 1 })))));
    if (held !== undefined && held !== level) {
      ctx.log(`no floor at y ${level - 1} here: the tunnel at y ${held} instead`);
      level = held;
    }
    const under = (c: Pos) => solidProbe(floors.get(key({ ...c, y: level - 1 })));
    if (!under(start)) {
      const col = cols.find((c) => c !== start && under(c) && !DANGER.test(floors.get(key(c))?.id ?? "") && !DANGER.test(floors.get(key({ ...c, y: c.y + 1 }))?.id ?? ""));
      if (col && (await goTo(col))) start = col;
    }
  }
  // Down where the player stands, or up from the open below.
  const shaft: Pos[] = [];
  if (start.y >= level) for (let y = start.y - 1; y >= level; y--) shaft.push({ x: start.x, y, z: start.z });
  else for (let y = start.y + 2; y <= level + 1; y++) shaft.push({ x: start.x, y, z: start.z });
  const cellsOf = (m: Map<string, BlockProbe>) => [...m.keys()].map((k) => { const [x, y, z] = k.split(",").map(Number); return { x: x!, y: y!, z: z! }; });
  let m = await probe([...shaft, { ...start, y: level - 1 }, ...shaft.flatMap((c) => SIDES.map(([sx, sz]) => ({ x: c.x + sx, y: c.y, z: c.z + sz })))]);
  if (start.y >= level && !solidProbe(m.get(key({ ...start, y: level - 1 })))) return stop(`before it began: no floor at y ${level - 1} under ${start.x} ${start.z}`);
  const hot = lava(m, cellsOf(m));
  if (hot) return stop(`before it began: lava at ${fmtPos(hot)}`);
  // In the middle of the column first: on its edge the player stays up on the next block as the shaft goes down and
  // reaches no further (D4 12-17 04:20 at 212.5 58.0 -162.0, the cell 5 under it "did not break"; D4 03:55 at 198.0).
  if (start.y >= level) await stepInto(start);
  for (const c of shaft) {
    // Up: climb as it goes, a cell more than three over the feet is out of reach (D3 12-17 04:25 from y 56 "did not
    // break" 201 64 -169, eight up).
    if (start.y < level && c.y > Math.floor((await rt.body.self()).y) + 3) {
      await pillarBlocksAtHand(rt, ctx);
      const step = { ...start, y: c.y - 3 }; // a jump there wants the two cells over the head clear
      if (!(await goTo(step, true)) && !(await climbTo(rt, ctx, step))) return stop(`climbing up to ${fmtPos(step)}`);
    }
    // Down: let the player fall into what is dug before digging past reach (D2 12-17 04:55 stood at y 70.0 in the
    // middle of its column and "did not break" the cell at y 65).
    if (start.y >= level && c.y < Math.floor((await rt.body.self()).y) - 3) {
      const fell = async () => c.y >= Math.floor((await rt.body.self()).y) - 3;
      // Not fallen: to the middle, else walk down the shaft dug so far.
      if (!(await waitFor(ctx, fell, 1500, 100))) {
        await stepInto(start);
        if (!(await waitFor(ctx, fell, 1500, 100))) await goTo({ ...start, y: c.y + 1 });
      }
    }
    if (!(await dig(c))) return stop(`digging ${start.y >= level ? "down" : "up"} at ${fmtPos(c)}`);
  }
  if (start.y < level) {
    await pillarBlocksAtHand(rt, ctx);
    const top = { ...start, y: level };
    if (!(await goTo(top, true)) && !(await climbTo(rt, ctx, top))) return stop(`climbing up to y ${level}`);
  } else if (!(await goTo({ ...start, y: level }))) return stop(`getting down to y ${level}`);
  // The shaft shut over the head: the blazes about the spawner shoot down it (D2 12-17 03:58 burned to death at
  // 198 58 -165, two cells into its tunnel away from 13 of them).
  if (start.y >= level + 3) {
    const lid = { ...start, y: level + 2 };
    if (await floorAt(lid)) ctx.log(`shut the shaft over my head at ${fmtPos(lid)}`);
  }
  // Along x, then z.
  let opened = 0;
  const steps: Pos[] = [];
  for (let x = start.x; x !== to.x; ) steps.push({ x: (x += Math.sign(to.x - x)), y: level, z: start.z });
  for (let z = start.z; z !== to.z; ) steps.push({ x: to.x, y: level, z: (z += Math.sign(to.z - z)) });
  // Under the floor where the player stands (thinOut): a shaft a column or two over, for the floor under it, is that
  // already. The step back to the spot itself, which has no floor, was never taken: "the step to 159 58 -155 ended at
  // 161.0 60.0 -153.6" over 120 times in the drills of 12-17/18, out of the shaft and back up on the corridor, where the
  // player then waited among the wither skeletons (D4 12-18 06:59).
  if (opts.stayUnder && steps.length <= 2 && (start.x !== to.x || start.z !== to.z)) steps.length = 0;
  for (const next of steps) {
    ctx.checkpoint();
    const head = { ...next, y: level + 1 };
    /** A floor or wall laid for this step: stepped on sneaking, so that a floor the server took away is not a fall. */
    let laid = false;
    m = await probe([next, head, ...around(next)]);
    const hit = lava(m, [next, head, ...around(next)]);
    if (hit) return stop(`at lava by ${fmtPos(hit)}`);
    // Open ahead: a cave or a room, unless it is a tunnel dug before (walls both sides, a floor): D2 (12-16 11:20)
    // came back along its own tunnel and stopped at it.
    if (m.get(key(next))?.air && m.get(key(head))?.air) {
      const prev = steps.indexOf(next) > 0 ? steps[steps.indexOf(next) - 1]! : { ...start, y: level };
      const across: [number, number][] = next.x !== prev.x ? [[0, 1], [0, -1]] : [[1, 0], [-1, 0]];
      const walls = [0, 1].flatMap((hy) => across.map(([ax, az]) => ({ x: next.x + ax, y: level + hy, z: next.z + az })));
      const floored = solidProbe(m.get(key({ ...next, y: level - 1 })));
      const dug = walls.every((c) => solidProbe(m.get(key(c)))) && floored;
      // A room under the floor, roofed over: out of the blazes' sight as well (R2 12-16 15:18 started in one at
      // 215 57 -169 and stopped on its first step, at 214 57 -169).
      const roofed = floored && solidProbe(m.get(key({ ...next, y: level + 2 })));
      if (!dug && !roofed) {
        // Not over a deep drop: R6, D1 and D2 (01-01 practice, 06:31-06:54) walled through the open west of the
        // spawner at 10 60 43, 20 blocks over the lava sea, and all three fell into it at -27..-31 31.
        const below = Array.from({ length: OPEN_DEEP }, (_, i) => ({ ...next, y: level - 2 - i }));
        const depth = await probe(below);
        if (below.every((c) => !solidProbe(depth.get(key(c))))) return stop(`at open space at ${fmtPos(next)} over a drop of more than ${OPEN_DEEP + 1} blocks`);
        // Wall a tunnel through it rather than walk on over the floor: the practice runs of 12-17/18 stopped at the
        // same open gaps under the fortress again and again (164 58 -155 24 times, 206 57 -154 14 times) and the
        // walk on from there met wither skeletons and magma cubes (D3 04:11, D4 03:22).
        const shell = [{ ...next, y: level - 1 }, ...walls, { ...next, y: level + 2 }];
        let placed = 0;
        for (const c of shell) {
          if (opened >= OPEN_WALL_MAX) break;
          if (solidProbe(m.get(key(c)))) continue;
          if (!(await floorAt(c))) return stop(`at open space at ${fmtPos(next)} (could not wall ${fmtPos(c)})`);
          placed++;
          laid = true;
        }
        if (opened >= OPEN_WALL_MAX) return stop(`at open space at ${fmtPos(next)} (${OPEN_WALL_MAX} open cells walled already)`);
        opened++;
        if (opened === 1) ctx.log(`open space at ${fmtPos(next)}: walling the tunnel through it (${placed} blocks)`);
        m = await probe([next, head, ...around(next)]);
      }
    }
    if (!solidProbe(m.get(key({ ...next, y: level - 1 })))) {
      if (!(await floorAt({ ...next, y: level - 1 }))) return stop(`with no floor at ${fmtPos({ ...next, y: level - 1 })}`);
      laid = true;
    }
    // A drop beside the step: wall it at the feet first. D3 (12-17 05:01) and D2 (05:20) each fell from y 63 to 37,
    // "the step to" 211 63 -172 and 210 63 -171 over the room under the second spawner.
    {
      const prev = steps.indexOf(next) > 0 ? steps[steps.indexOf(next) - 1]! : { ...start, y: level };
      const across: [number, number][] = next.x !== prev.x ? [[0, 1], [0, -1]] : [[1, 0], [-1, 0]];
      for (const [ax, az] of across) {
        const side = { x: next.x + ax, y: level, z: next.z + az };
        const sideFloor = { ...side, y: level - 1 };
        if (solidProbe(m.get(key(side)))) continue;
        if (solidProbe((await rt.body.blocks([sideFloor]).catch(() => [] as BlockProbe[]))[0])) continue;
        if (!(await floorAt(side)) && !(await floorAt(sideFloor))) return stop(`by a drop at ${fmtPos(sideFloor)} it could not wall`);
        laid = true;
      }
    }
    if (!(await dig(head)) || !(await dig(next))) return stop(`digging at ${fmtPos(next)}`);
    // The floor again, after the dig: a floor that fell when the cell over it was dug (gravel) let D1 (12-18 01:35)
    // and D2 (05:10) through at 227-229 51 -164, 20 blocks down into the lava under the fortress.
    {
      const under = { ...next, y: level - 1 };
      // After the falling blocks have had their ticks: floating gravel starts to fall a couple of ticks after the dig
      // beside it, and read at once it was still there; D1 (12-18 08:45) stepped on and fell at 228 51 -165 again.
      await ctx.sleep(FLOOR_SETTLE_MS);
      const [fl] = await rt.body.blocks([under]).catch(() => [] as BlockProbe[]);
      if (!solidProbe(fl)) {
        if (!(await floorAt(under))) return stop(`with the floor gone at ${fmtPos(under)} after digging over it`);
        laid = true;
      }
    }
    // Over a floor laid here, sneaking, and no walker after it if the step did not take: R6 (01-01 practice 06:31)
    // walled the tunnel through open space at -30 49 35, stepped on to -32 49 35 and fell into the lava at y 31.
    if (laid) {
      if (!(await stepInto(next, true))) {
        const [fl] = await rt.body.blocks([{ ...next, y: level - 1 }]).catch(() => [] as BlockProbe[]);
        if (!solidProbe(fl)) return stop(`with no floor at ${fmtPos({ ...next, y: level - 1 })} (gone on the step)`);
        if (!(await goTo(next))) return stop(`on the step to ${fmtPos(next)}`);
      }
    } else if (!(await stepInto(next)) && !(await goTo(next))) return stop(`on the step to ${fmtPos(next)}`);
  }
  if (opts.stayUnder) {
    ctx.log(`dug away under the floor to ${fmtPos(steps[steps.length - 1] ?? { ...start, y: level })}`);
    return true;
  }
  // Up into the stand.
  const up: Pos[] = [];
  for (let y = level + 2; y <= to.y + 1; y++) up.push({ x: to.x, y, z: to.z });
  m = await probe([...up, ...up.flatMap((c) => SIDES.map(([sx, sz]) => ({ x: c.x + sx, y: c.y, z: c.z + sz })))]);
  const hotUp = lava(m, cellsOf(m));
  if (hotUp) return stop(`under the stand: lava at ${fmtPos(hotUp)}`);
  // A wither skeleton on the stand: wait under the floor until it goes. D3 and D4 (12-16 15:14, 15:17) came up by a
  // wither skeleton at 215 63 -164 and died there within a minute.
  if (!(await guardGone(rt, ctx, to))) return stop(`under the stand: a wither skeleton stayed by it for ${THREAT_WAIT_S}s`);
  for (const c of up) if (!(await dig(c))) return stop(`digging up at ${fmtPos(c)}`);
  // The walker pillars only with blocks in the hotbar (D3 12-16 10:27 came under the stand and could not climb).
  await pillarBlocksAtHand(rt, ctx);
  if (!(await goTo(to, true)) && !(await climbTo(rt, ctx, to))) return stop(`climbing into the stand`);
  ctx.log(`came up into the stand at ${fmtPos(to)} by the tunnel`);
  return true;
}

/**
 * Under the floor ESCAPE_AT blocks off the spawner along x or z (the side the player is on), out of the blazes'
 * sight and past the 32 blocks within which they do not despawn, and waits there for them to go. False when the
 * tunnel stopped on the way (the player is then wherever it stopped).
 */
async function digAway(rt: AgentRuntime, ctx: JobContext, cage: Pos, seconds: number): Promise<boolean> {
  const me = await rt.body.self();
  const dx = me.x - (cage.x + 0.5);
  const dz = me.z - (cage.z + 0.5);
  const alongX = Math.abs(dx) >= Math.abs(dz);
  const sign = (alongX ? dx : dz) < 0 ? -1 : 1;
  // The level: the first one down from TUNNEL_UNDER under the feet with rock all along the first ESCAPE_PROBE cells.
  // Under the spawner at 216 69 -176, 5 under the cage was the floor of the fortress's lower rooms: D3 (12-17 03:20)
  // came to "open space at 201 64 -171".
  const feet = Math.floor(me.y);
  const sx = Math.floor(me.x);
  const sz = Math.floor(me.z);
  const lane = (lv: number): Pos[] => Array.from({ length: ESCAPE_PROBE }, (_, i) => (alongX ? { x: sx + sign * (i + 1), y: lv, z: sz } : { x: sx, y: lv, z: sz + sign * (i + 1) }))
    .flatMap((c) => [{ ...c, y: lv - 1 }, c, { ...c, y: lv + 1 }])
    // and a floor under the foot of the shaft (D4 12-17 04:10: "no floor at y 49 under 212 -162")
    .concat([{ x: sx, y: lv - 1, z: sz }]);
  const levels = Array.from({ length: ESCAPE_LEVELS }, (_, i) => feet - TUNNEL_UNDER - i);
  const seen = new Map((await rt.body.blocks(levels.flatMap(lane)).catch(() => [] as BlockProbe[])).map((b) => [key(b), b]));
  // With rock all along at none, the level with the fewest gaps (D3 12-17 04:05 took the first and met open space
  // five cells on).
  const gaps = (lv: number) => lane(lv).filter((c) => !solidProbe(seen.get(key(c)))).length;
  const level = levels.find((lv) => gaps(lv) === 0) ?? [...levels].sort((a, b) => gaps(a) - gaps(b))[0]!;
  // Open under the floor all the way down: no tunnel (D4 12-17 04:20 found 23 gaps in 31 cells at its best level).
  if (gaps(level) > ESCAPE_GAPS_MAX) {
    ctx.log(`open under the floor on the way out (${gaps(level)} gaps at the best level, y ${level}): no tunnel away`);
    return false;
  }
  if (level !== levels[0]) ctx.log(`${gaps(level) === 0 ? "rock all along" : `fewest gaps (${gaps(level)})`} at y ${level}, not ${levels[0]}: the tunnel goes there`);
  const away = alongX
    ? { x: cage.x + sign * ESCAPE_AT, y: level + TUNNEL_UNDER, z: cage.z }
    : { x: cage.x, y: level + TUNNEL_UNDER, z: cage.z + sign * ESCAPE_AT };
  // In line with the cage: the way back to the stand is then within the tunnel's TUNNEL_MAX.
  if (!(await tunnelTo(rt, ctx, away, { stayUnder: true }))) return false;
  await waitDespawn(rt, ctx, cage, seconds, "under the floor");
  return true;
}

/** THIN_AT blocks off the spawner, waits for the blazes about it to despawn (see THIN_FROM). */
/** Backs off to THIN_AT from the cage and waits there for its blazes to despawn; true when it waited under the floor. */
/**
 * A walk to a thin-out spot that gets no nearer for THIN_STALL_S gives that spot up, and no spot is tried after
 * THIN_WALK_S of walking. E4 (01-02 00:20-00:33) walked 13 minutes at 10 to 15 m from two spots, the job's 600 s long
 * gone, while the model waited on it: travel has no time limit of its own.
 */
const THIN_STALL_S = 45;
const THIN_WALK_S = 150;
async function thinOut(rt: AgentRuntime, ctx: JobContext, cage: Pos, minHealth: number, seconds: number, stallSeconds = THIN_STALL_S): Promise<boolean> {
  if (seconds <= 0) return false;
  const walkEnd = Date.now() + THIN_WALK_S * 1000;
  // To a point THIN_AT off it on the way in: travel's own reach is checked only between its legs.
  const me = await rt.body.self();
  const d = horizontalDistance(cage, me);
  // Right by (or under) the cage the line out has no direction: along x then.
  const [ux, uz] = d >= 2 ? [(me.x - cage.x) / d, (me.z - cage.z) / d] : [1, 0];
  // Nearer on the same line, then aside, when that has no way (THIN_FALLBACK).
  const spots: [number, number, number][] = [[ux, uz, THIN_AT], ...THIN_FALLBACK.map((r): [number, number, number] => [ux, uz, r]), [-uz, ux, THIN_FALLBACK[0]!], [uz, -ux, THIN_FALLBACK[0]!]];
  let went = false;
  for (const [vx, vz, r] of spots) {
    if (Date.now() > walkEnd) {
      ctx.log(`walked ${THIN_WALK_S}s for a spot off the spawner: no more tries`);
      break;
    }
    const at = { x: Math.floor(cage.x + vx * r), y: cage.y, z: Math.floor(cage.z + vz * r) };
    try {
      await travel(rt, ctx, at, { reach: 4, minHealth, awayFrom: cage, stallSeconds });
      if (r !== THIN_AT || vx !== ux || vz !== uz) ctx.log(`off ${r} blocks at ${fmtPos(at)} instead`);
      went = true;
      break;
    } catch (err) {
      if (!(err instanceof JobFailure)) throw err;
      ctx.log(`could not stop ${r} blocks off the spawner: ${err.message.slice(0, 100)}`);
      // stopped for safety or by blaze fire: no more walks about under it
      if (err.message.startsWith("stopped")) break;
    }
  }
  if (!went) {
    ctx.log("no way off the spawner for its blazes to thin out: on in without it");
    return false;
  }
  // Under the floor there, not in the open: blazes roam that far along the fortress, and four players died where they
  // waited or dug in 40-56 blocks west of the spawners (R2 12-17 06:27, D4 06:46, D3 07:34 and 07:59).
  const here = await rt.body.self();
  let under = false;
  if (/the_nether$/.test(here.dimension ?? "")) {
    const spot = { x: Math.floor(here.x), y: Math.floor(here.y), z: Math.floor(here.z) };
    under = await tunnelTo(rt, ctx, spot, { stayUnder: true }).catch(() => false);
    if (under) ctx.log(`waiting under the floor at ${fmtPos(await rt.body.self())}`);
  }
  await waitDespawn(rt, ctx, cage, seconds, `${THIN_AT} blocks off`);
  return under;
}

/** Waits (up to `seconds`, or until hurt) for the blazes about the spawner to despawn, out of their reach. */
async function waitDespawn(rt: AgentRuntime, ctx: JobContext, cage: Pos, seconds: number, where: string): Promise<void> {
  // The game hands over the 64 nearest entities: with zombified piglins about, the blazes 56 blocks off are left
  // out (D2 12-16 23:05 counted 1 there and RCON 53 a minute later). A full list says nothing: wait all the same.
  let full = false;
  const count = async (): Promise<number> => {
    const seen = await rt.body.entities(96, ["hostile"]).catch(() => [] as NearbyEntity[]);
    full = seen.length >= ENTITY_LIST_CAP;
    return seen.filter((m) => /blaze$/.test(m.type) && Math.hypot(m.x - (cage.x + 0.5), m.z - (cage.z + 0.5)) <= 24).length;
  };
  const was = await count();
  let n = was;
  if (n > THIN_LEFT || full) {
    const what = full ? `${n} blazes and more (the ${ENTITY_LIST_CAP} nearest monsters hide the rest)` : `${n} blazes`;
    ctx.log(`${what} about the spawner at ${fmtPos(cage)}: waiting ${where}, out of their reach, for them to despawn (up to ${seconds}s)`);
    ctx.progress(`${n} blazes about the spawner: waiting for them to despawn`);
    const until = Date.now() + seconds * 1000;
    let best = (await rt.body.self()).health;
    while (Date.now() < until && (n > THIN_LEFT || full)) {
      ctx.checkpoint();
      await ctx.sleep(3000);
      const me = await rt.body.self();
      if (me.health < best - 3) {
        ctx.log(`hurt while waiting (health ${me.health.toFixed(0)}): going on`);
        break;
      }
      best = Math.max(best, me.health);
      if (me.food < 20 && me.health < 20) await eatBest(rt, ctx);
      n = await count();
    }
  }
  ctx.log(`blazes about the spawner seen from ${where}: ${was}${n !== was ? ` → ${n}` : ""}${full ? " (list full)" : ""}`);
}

/** Waits (up to THREAT_WAIT_S) until no wither skeleton or brute is by `at`; true when none is. */
async function guardGone(rt: AgentRuntime, ctx: JobContext, at: Pos): Promise<boolean> {
  const near = async () =>
    (await rt.body.entities(16, ["hostile"]).catch(() => [] as NearbyEntity[])).some(
      (m) => GUARD_MOB.test(m.type) && Math.hypot(m.x - (at.x + 0.5), m.z - (at.z + 0.5)) <= 5 && Math.abs(m.y - at.y) <= 3,
    );
  if (!(await near())) return true;
  ctx.log(`a wither skeleton by the stand at ${fmtPos(at)}: waiting under the floor until it goes`);
  const until = Date.now() + THREAT_WAIT_S * 1000;
  let clear = 0;
  while (Date.now() < until && clear < 2) {
    ctx.checkpoint();
    await ctx.sleep(1000);
    clear = (await near()) ? 0 : clear + 1;
  }
  return clear >= 2;
}

/** Up a dug shaft to `to` by jumping and placing a block under the feet, as a player does. */
async function climbTo(rt: AgentRuntime, ctx: JobContext, to: Pos): Promise<boolean> {
  for (let i = 0; i < 2 * (TUNNEL_UNDER + 4); i++) {
    ctx.checkpoint();
    const me = await rt.body.self();
    const fy = Math.floor(me.y);
    if (fy >= to.y) break;
    const inv = await rt.body.inventory();
    const item = [...inv.hotbar, ...inv.main].find((st) => WALL_BLOCK.test(st.id));
    if (!item) return false;
    if (!(await holdItem(rt, item.id).then(() => true, () => false))) continue;
    const under = { x: to.x, y: fy, z: to.z };
    await rt.body.lookAt({ x: to.x + 0.5, y: fy, z: to.z + 0.5 }).catch(() => undefined);
    try {
      await rt.body.setMovement({ jump: true });
      await ctx.sleep(280);
    } finally {
      await rt.body.stopMovement().catch(() => undefined);
    }
    await rt.body.placeAt(under, item.id).catch(() => undefined);
    await ctx.sleep(250);
  }
  const s = await rt.body.self();
  const up = Math.floor(s.y) >= to.y && Math.floor(s.x) === to.x && Math.floor(s.z) === to.z;
  if (!up) ctx.log(`climbing to ${fmtPos(to)} ended at ${s.x.toFixed(1)} ${s.y.toFixed(1)} ${s.z.toFixed(1)}`);
  return up;
}

/**
 * Eat and wait for START_HEALTH before walking in among the blazes; stops waiting when something hurts the player.
 * D4 (12-16 08:35 and 08:52) started at health 11 and 12 and died on the way or while the pocket went up.
 */
/** True when it was hurt while it waited: the caller walls in where the player is instead of going on. */
async function healFirst(rt: AgentRuntime, ctx: JobContext, seconds: number): Promise<boolean> {
  let me = await rt.body.self();
  if (me.health >= START_HEALTH) return false;
  // Not in the open beside something that hits: 24 of 171 such waits in the drills of 12-17/18 ended dead within 90 s,
  // D3 (12-18 09:49) at health 13 with a skeleton on it and a wither skeleton 2 m off.
  // Zombified piglins left alone (neutral until struck): A85-1 (01-01 practice 22:29) struck a calm one here as one of
  // "one or two to fight", and its angry group killed the player three times by the portal in 3 minutes.
  const near = async () =>
    (await rt.body.entities(HEAL_CLEAR, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => !/blaze$|zombified_piglin$/.test(m.type));
  let close = await near();
  // One or two of them, no wither skeleton, health to spare: fought, not a pocket right here that holds the job.
  // R4 (01-01 practice 23:31) walled in at health 15 for a skeleton 4.6 m off, held it 10 minutes and killed nothing.
  if (close.length && close.length <= 2 && me.health >= HEAL_FIGHT_AT && !close.some((m) => GUARD_MOB.test(m.type))) {
    ctx.log(`health ${me.health.toFixed(0)} with ${close.map((m) => `${shortId(m.type)} ${m.distance.toFixed(1)}m`).join(", ")}: fighting ${close.length === 1 ? "it" : "them"} first, not a pocket right here`);
    ctx.log(await fight(rt, ctx, { types: [...new Set(close.map((m) => m.type))], radius: HEAL_CLEAR + 2, maxSeconds: 30, minHealth: Math.max(6, HEAL_FIGHT_AT - 6) }));
    me = await rt.body.self();
    if (me.health >= START_HEALTH) return false;
    close = await near();
  }
  if (close.length) {
    ctx.log(`health ${me.health.toFixed(0)} with ${close.map((m) => `${shortId(m.type)} ${m.distance.toFixed(1)}m`).join(", ")}: no waiting in the open, a pocket right here`);
    return true;
  }
  ctx.log(`health ${me.health.toFixed(0)}: eating and waiting for ${START_HEALTH} before walking in among the blazes`);
  ctx.progress(`healing to ${START_HEALTH} first`);
  const until = Date.now() + seconds * 1000;
  let last = me.health;
  while (Date.now() < until) {
    ctx.checkpoint();
    me = await rt.body.self();
    if (me.health >= START_HEALTH) return false;
    if (me.health < last - 0.5) {
      ctx.log(`hurt while waiting (health ${me.health.toFixed(0)}): a pocket right here, to heal inside`);
      return true;
    }
    const came = await near();
    if (came.length) {
      ctx.log(`${came.map((m) => `${shortId(m.type)} ${m.distance.toFixed(1)}m`).join(", ")} came up while waiting: a pocket right here, to heal inside`);
      return true;
    }
    if (me.food < 20) await eatBest(rt, ctx).catch(() => undefined);
    last = Math.max(last, (await rt.body.self()).health);
    await ctx.sleep(1000);
  }
  const end = (await rt.body.self()).health;
  // Hurt in the last second of the wait: D4 (12-17 18:25) waited at health 8, was hit to 5 as the time ran out,
  // went on in among the blazes and died.
  if (end < last - 0.5) {
    ctx.log(`hurt as the wait ended (health ${end.toFixed(0)}): a pocket right here, to heal inside`);
    return true;
  }
  // Nothing to eat and the food bar under 18: health is not coming back, and walking in among the blazes still
  // hurt is a death (D2 12-18 14:46 went on at health 10 with nothing to eat and burned in the stand at health 2).
  // The pocket right here is shut, and it bakes bread from any wheat carried.
  if (end < START_HEALTH && (await rt.body.self()).food < 18 && !(await eatBest(rt, ctx).catch(() => false))) {
    ctx.log(`health ${end.toFixed(0)} after ${seconds}s with nothing to eat: not walking in among the blazes, a pocket right here`);
    return true;
  }
  ctx.log(`health ${end.toFixed(0)} after ${seconds}s: going on`);
  return false;
}

/** Blazes within 16 blocks that make leave_spawner tunnel away rather than say there is no need. */
const LEAVE_CROWD = 2;
/** Blocks from the spawner under the floor that count as away, though the tunnel stopped short of its end. */
const LEAVE_FAR = 20;

/**
 * Away from the blaze spawner under the floor, out of the blazes' sight, before anything else is done in the Nether
 * (leave_spawner). R2 (12-19 14:02) took its seventh rod, the stage after began in the pocket by the spawner with 13
 * blazes about, the model crafted a pickaxe and a sword there (the table went outside the walls) and burned from 19
 * health to 0 in 40 seconds; E3 and E4 died so at the start of the same stage. With the walls of blaze_stand's
 * tunnel round it, the player can craft and set off from there.
 */
export async function leaveSpawner(rt: AgentRuntime, ctx: JobContext, opts: { waitSeconds?: number } = {}): Promise<string> {
  const me = await rt.body.self();
  if (!/the_nether$/.test(me.dimension ?? "")) throw new JobFailure("you are not in the Nether: no spawner to leave");
  const blazes = (await rt.body.entities(16, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => /blaze$/.test(m.type));
  if (blazes.length < LEAVE_CROWD) return `${blazes.length} blaze${blazes.length === 1 ? "" : "s"} within 16 blocks: no need to leave under the floor, go on`;
  let cage: Pos | undefined;
  try {
    const known = rt.kv.get<Pos & { at: number }>(await rt.world(), SPAWNER_KEY);
    if (known && horizontalDistance(known, me) <= 24) cage = { x: known.x, y: known.y, z: known.z };
  } catch {
    cage = undefined;
  }
  // No spawner known close by: away from where the blazes are.
  if (!cage) {
    const n = blazes.length;
    cage = { x: Math.floor(blazes.reduce((s, b) => s + b.x, 0) / n), y: Math.floor(me.y), z: Math.floor(blazes.reduce((s, b) => s + b.z, 0) / n) };
  }
  ctx.log(`${blazes.length} blazes within 16 blocks: away from ${fmtPos(cage)} under the floor`);
  // Straight away from the spawner first, then the sides, then back past it: the first way out went through the
  // fortress's open rooms below in four runs out of four (D1, E1, E2 12-19 14:45-14:56: "open under the floor",
  // "tunnel stopped at open space"). A tunnel that stopped LEAVE_FAR or more from the spawner is away enough.
  const from = { x: me.x - (cage.x + 0.5), z: me.z - (cage.z + 0.5) };
  const dirs = ([[1, 0], [-1, 0], [0, 1], [0, -1]] as const).slice().sort((a, b) => b[0] * from.x + b[1] * from.z - (a[0] * from.x + a[1] * from.z));
  let away = false;
  for (const [ux, uz] of dirs) {
    ctx.checkpoint();
    const now = await rt.body.self();
    // digAway goes along the axis from this point to the player: two cells behind the player, the way chosen.
    const behind = { x: Math.floor(now.x) - ux * 2, y: Math.floor(now.y), z: Math.floor(now.z) - uz * 2 };
    away = await digAway(rt, ctx, behind, opts.waitSeconds ?? 20);
    if (away || horizontalDistance(await rt.body.self(), cage) >= LEAVE_FAR) break;
  }
  if (!away && horizontalDistance(await rt.body.self(), cage) < LEAVE_FAR) {
    throw new JobFailure("no tunnel away under the floor here (open or lava below on every side): stay in the pocket, blaze_stand again shuts it round you; do not craft or fight out among the blazes");
  }
  const at = await rt.body.self();
  const left = (await rt.body.entities(16, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => /blaze$/.test(m.type)).length;
  return `away under the floor at ${fmtPos(at)}, ${Math.round(horizontalDistance(at, cage))} blocks from the spawner, ${left} blaze${left === 1 ? "" : "s"} within 16 blocks: craft and set off from here`;
}

/** Health a stand that ends heals back to inside its shut walls before handing back (s at most). */
const END_HEALTH = 18;
const END_HEAL_S = 45;

/**
 * The shield in the off hand before the blazes: a spare carried goes there, and with none an iron ingot and planks (or
 * logs) in the pack make one. The client's shield reflex raises only the off hand's shield toward a fireball; without
 * one each fireball lands and sets the player alight (E1 12-30: the kit's shield broke at 11:33 and 7 of the 9 blaze
 * and fire deaths came after). Says what is left.
 */
/** A shield is made only with no blaze this close and at least this health: crafting stands still in the open. */
const SHIELD_CRAFT_CLEAR = 24;
const SHIELD_CRAFT_HEALTH = 14;
/** Points left on the held shield under which a spare is made while it is safe (about 5 fireballs on easy). */
const SHIELD_SPARE_AT = 20;
async function shieldReady(rt: AgentRuntime, ctx: JobContext): Promise<string> {
  let w = await shieldWear(rt);
  if (!w.held && w.spares) {
    await shieldToOffhand(rt, ctx).catch(() => false);
    w = await shieldWear(rt);
  }
  const worn = w.held && !w.spares && (w.left ?? Infinity) <= SHIELD_SPARE_AT;
  if (!w.held || worn) {
    const n = await rt.body.itemCounts().catch(() => ({}) as Record<string, number>);
    const sum = (re: RegExp) => Object.entries(n).filter(([id]) => re.test(id)).reduce((a, [, c]) => a + c, 0);
    if ((n["minecraft:iron_ingot"] ?? 0) >= 1 && (sum(/_planks$/) >= 6 || sum(/_(log|stem)$/) >= 2)) {
      // Not under their fire: SH1 (12-31 practice) began one at health 12 with blazes overhead, went from 12 to 8
      // over the planks and the table, and burned to death after the model cancelled it.
      const me = await rt.body.self();
      const blazes = (await rt.body.entities(SHIELD_CRAFT_CLEAR, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => /blaze$/.test(m.type)).length;
      if (blazes || me.health < SHIELD_CRAFT_HEALTH) {
        ctx.log(`${w.held ? "the shield nearly worn out" : "no shield"}, but ${blazes ? `${blazes} blaze${blazes === 1 ? "" : "s"} within ${SHIELD_CRAFT_CLEAR} blocks` : `health ${me.health.toFixed(0)}`}: not crafting one here; craft_item shield once out of their fire`);
      } else {
        try {
          ctx.log(await craft(rt, ctx, { item: "minecraft:shield", count: 1 }));
          if (!w.held) await shieldToOffhand(rt, ctx).catch(() => false);
          w = await shieldWear(rt);
        } catch (err) {
          if (!(err instanceof JobFailure)) throw err;
          ctx.log(`no shield made: ${err.message.slice(0, 100)}`);
        }
      }
    }
  }
  const note = shieldNote(w);
  ctx.log(note);
  return note;
}

export async function blazeStand(rt: AgentRuntime, ctx: JobContext, opts: BlazeStandOptions = {}): Promise<string> {
  let minHealth = opts.minHealth ?? 8;
  // Too hurt to start: travel tells the model "blaze_stand right here walls you in" at health 2 with blazes shooting,
  // and the job refused it (D3 12-17 03:18 "health 2/20 (limit 4)", dead on the walk on a moment later). A pocket
  // right here, shut to heal inside, is what is left.
  const start = await rt.body.self();
  let sealFirst = start.health <= minHealth && /the_nether$/.test(start.dimension ?? "");
  if (sealFirst) {
    ctx.log(`health ${start.health.toFixed(0)} at the start (limit ${minHealth}): a pocket right here first, to heal inside`);
    minHealth = 1;
  }
  if (!/the_nether$/.test((await vitals(rt, minHealth)).dimension)) throw new JobFailure("blaze spawners are in Nether fortresses: go to the Nether first");
  // Room for the rods first: a full inventory picks none up. R2 (12-19 07:44-08:08) held the stand three times with
  // 36 slots of dirt, granite and cobblestone, killed 8 blazes and carried no rod while one lay 4 blocks off for 5 min.
  await makeRoom(rt, ctx, ROD_ROOM);
  if ((opts.round ?? 1) === 1) await shieldReady(rt, ctx);
  // Hurt while it waits to heal: the same pocket right here, not on in among them (D2 12-17 09:05 went on at
  // health 7 from "hurt while waiting" and withered away to a wither skeleton on the way).
  if ((opts.round ?? 1) === 1 && !sealFirst && (await healFirst(rt, ctx, opts.healFirstSeconds ?? HEAL_FIRST_S))) {
    sealFirst = true;
    minHealth = 1;
  }
  const self = await vitals(rt, minHealth);
  const scan = await rt.body.scan({ radius: 2, find: ["minecraft:spawner"], findLimit: 8 });
  const cages = (scan.found ?? []).filter((f) => /spawner$/.test(f.id)).sort((a, b) => horizontalDistance(a, self) - horizontalDistance(b, self));
  const inv = await rt.body.inventory();
  const blocks = [...inv.hotbar, ...inv.main].filter((s) => WALL_BLOCK.test(s.id)).sort((a, b) => b.count - a.count);
  const have = blocks.reduce((n, s) => n + s.count, 0);
  let cage: Pos | undefined = !sealFirst && cages[0] && horizontalDistance(cages[0], self) <= 40 ? cages[0] : undefined;
  // After the quiet pockets (DECK_AFTER): the spawner seen, a stand beside it at its level, walked to (no tunnel).
  if (opts.toSpawner && !sealFirst) {
    cage = { x: opts.toSpawner.x, y: opts.toSpawner.y, z: opts.toSpawner.z };
    if (horizontalDistance(cage, self) > 14) {
      ctx.progress(`to the spawner at ${fmtPos(cage)}`);
      try {
        await travel(rt, ctx, cage, { reach: 12, minHealth });
      } catch (err) {
        if (!(err instanceof JobFailure) || (err.message.startsWith("stopped") && !STOP_HERE.test(err.message))) throw err;
        ctx.log(`could not get near it: ${err.message.slice(0, 120)}`);
      }
    }
  }
  /** Stopped on the way by blaze fire or a crowd of blazes: no more walking, the pocket goes where the player is. */
  const stopped: { here: boolean; near?: boolean } = { here: sealFirst };
  const world = await rt.world().catch(() => "");
  // The spawner found before, when it is close: walls hide it from the scan even two blocks off, and the seek
  // that followed walked into the blazes (D4 12-16 07:52 held a pocket 2 blocks from the remembered cage as "no
  // spawner in sight", open toward a blaze 6 blocks up, and killed none in 180 s). The block itself tells.
  const knownClose = async (): Promise<Pos | undefined> => {
    const me = await rt.body.self();
    // 16: D3 (08:45) held a pocket 10 blocks off the remembered cage, open toward a blaze 5 blocks up, 1 kill in 560 s.
    // Any spawner seen, not only the last: E2 (01-01 01:16) held 8 blocks under 9 60 43 with 59 62 50 remembered.
    for (const known of knownSpawners(rt, world, me)) {
      if (horizontalDistance(known, me) > 16) break;
      if (Math.abs(known.y - me.y) > 8) continue;
      const [b] = await rt.body.blocks([known]).catch(() => [] as BlockProbe[]);
      if (b && b.loaded && /spawner$/.test(b.id ?? "")) return { x: known.x, y: known.y, z: known.z };
    }
    return undefined;
  };
  const guessClose = async (): Promise<Pos | undefined> => {
    let guess: (Pos & { at: number }) | undefined;
    try {
      guess = rt.kv.get<Pos & { at: number }>(world, SPAWNER_GUESS_KEY);
    } catch {
      guess = undefined;
    }
    const me = await rt.body.self();
    if (!guess || Date.now() - guess.at > 3_600_000 || horizontalDistance(guess, me) > GUESS_CAGE_R) return undefined;
    // Its height is only where the player stood for the bearings: SH3 (12-31 practice) placed it from y 46, climbed to
    // the blazes at y 56 and, 10 blocks off it, took it for no estimate (a pocket 4 under the cage, 2 kills in 13 min).
    if (Math.abs(guess.y - me.y) > 8) guess = { ...guess, y: Math.floor(me.y) };
    // The estimate's height is the player's when find_fortress placed it; the blazes about it fly at the cage's (a
    // spawner puts them out within a block of its level). E1 and SB1 stood 6 to 7 blocks under the cage on its bridge.
    const ys = (await rt.body.entities(24, ["hostile"]).catch(() => [] as NearbyEntity[]))
      .filter((m) => /blaze$/.test(m.type) && horizontalDistance(m, guess) <= 10)
      .map((m) => m.y)
      .sort((a, b) => a - b);
    const mid = ys.length >= 2 ? Math.floor(ys[Math.floor(ys.length / 2)]!) : guess.y;
    // Only when they fly well over (or under) it: they hover a block or three over the cage itself.
    const y = Math.abs(mid - guess.y) > 3 ? Math.floor(Math.max(me.y - 2, Math.min(me.y + 10, mid))) : guess.y;
    if (y !== guess.y) ctx.log(`the blazes about find_fortress's estimate fly at y ${mid}, not ${guess.y}: the cage taken to be at y ${y}`);
    return { x: guess.x, y, z: guess.z };
  };
  // Under its health limit at the start: the pocket right here, not back to the spawner found before nor on to its
  // stand (D1 12-17 08:56 started at health 4 by a crowd of 27, went for a tunnel away and was fireballed).
  if (!cage && !sealFirst) {
    cage = await knownClose();
    if (cage) ctx.log(`the spawner found before is at ${fmtPos(cage)}, hidden from sight`);
  }
  // A crowd already at the spawner: a pocket where the player stands, neither on in to the stand nor out under their
  // fire. On in: D3 (12-17 01:10) went up the tunnel to the stand with 13 about and burned. Out (back off 56 blocks
  // for them to despawn): they follow and shoot; D1 burned 41 blocks out (00:50) and 21 blocks out (01:47), R2 and
  // D3 were stopped among them; not one got out.
  let holdHere = sealFirst;
  // Walled in for a wither skeleton at arm's length: shut until it goes, then opened (see onThreat).
  let guardShut = false;
  const hordeAway = async (at: Pos): Promise<void> => {
    const crowd = (await rt.body.entities(16, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => /blaze$/.test(m.type)).length;
    if (crowd >= HORDE_BLAZES) {
      ctx.log(`${crowd} blazes within 16 blocks of the spawner: not on in to the stand, nor out under their fire`);
      // Away under the floor instead, out of their sight: the spawner puts more out while a player is within 16
      // blocks and they despawn only with none within 32 (D4 12-17 02:30 held a pocket by it, 17 → 18 → 23 about).
      // Then back by the tunnel to the stand. Where the tunnel stops, a pocket where the player is.
      if (await digAway(rt, ctx, at, opts.thinOutSeconds ?? ESCAPE_WAIT_S)) {
        ctx.log("back to the stand by the tunnel");
      } else {
        cage = undefined;
        stopped.here = true;
        holdHere = true;
      }
    }
  };
  if (cage && !sealFirst && (opts.round ?? 1) === 1) await hordeAway(cage);
  /**
   * No estimate (find_fortress stopped by the crowd before it placed one): the cage where the blazes hover, the
   * middle of the biggest group within 6 blocks of one another, a block under their median height (a spawner puts
   * them out within a block or two over its level). SH4 (12-31 practice) walked a bearing toward them, was stopped
   * 10 blocks off the cage and held a pocket open to 6 to 15 blazes that used up two shields in 9 minutes.
   */
  const hoverCage = async (): Promise<Pos | undefined> => {
    const me = await rt.body.self();
    const bl = (await rt.body.entities(24, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => /blaze$/.test(m.type));
    if (bl.length < HOVER_MIN) return undefined;
    const near = (a: NearbyEntity) => bl.filter((b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) <= 6);
    const mid = (g: NearbyEntity[]) => ({ x: Math.floor(g.reduce((t, b) => t + b.x, 0) / g.length), z: Math.floor(g.reduce((t, b) => t + b.z, 0) / g.length) });
    // the biggest group close enough for a stand by it (PA1 12-31: 18 about, the biggest group past 16 blocks)
    const group = bl
      .map(near)
      .filter((g) => g.length >= HOVER_MIN && horizontalDistance({ ...mid(g), y: 0 }, { ...me, y: 0 }) <= GUESS_CAGE_R)
      .sort((a, b) => b.length - a.length)[0];
    if (!group) {
      ctx.log(`no group of ${HOVER_MIN} blazes within ${GUESS_CAGE_R} blocks to place the cage by (${bl.length} about)`);
      return undefined;
    }
    const ys = group.map((b) => b.y).sort((a, b) => a - b);
    const { x, z } = mid(group);
    const y = Math.floor(Math.max(me.y - 4, Math.min(me.y + 12, ys[Math.floor(ys.length / 2)]! - 1)));
    ctx.log(`no estimate from find_fortress: ${group.length} blazes hover round ${x} ${Math.floor(ys[Math.floor(ys.length / 2)]!)} ${z}, the cage taken to be at ${x} ${y} ${z}`);
    return { x, y, z };
  };
  /** The cage is find_fortress's estimate, not a spawner seen: with no stand beside it, the pocket where the player is. */
  let guessed = !!(opts.toSpawner && opts.toGuess && !sealFirst);
  if (!cage && !holdHere && ((opts.round ?? 1) === 1 || opts.relocate)) {
    // Blazes about here and the spawner found before far off: a pocket here, not the walk to it under their fire. R2
    // (12-20 01:28) hunted by a second spawner, the next blaze_stand went back to the first, 60 blocks off, was shot
    // from 20 to 0 on the way and burned.
    const far: (Pos & { at: number }) | undefined = knownSpawners(rt, world, self)[0];
    if (far && horizontalDistance(far, self) > THIN_FROM) {
      const near = (await rt.body.entities(16, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => /blaze$/.test(m.type)).length;
      if (near >= TUNNEL_BLAZES) {
        ctx.log(`${near} blazes within 16 blocks and the spawner found before ${Math.round(horizontalDistance(far, self))} blocks off at ${fmtPos(far)}: not walking there under their fire`);
        stopped.here = true;
        holdHere = true;
      }
    }
  }
  if (!cage && !holdHere && (opts.round ?? 1) === 1) {
    // The spawner found before (the nearest of them): back to it.
    const known: (Pos & { at: number }) | undefined = knownSpawners(rt, world, self)[0];
    if (known && horizontalDistance(known, self) > 6 && horizontalDistance(known, self) <= 400) {
      ctx.log(`going back to the spawner found at ${fmtPos(known)}`);
      ctx.progress(`to the spawner at ${fmtPos(known)}`);
      try {
        const under = (opts.round ?? 1) === 1 && horizontalDistance(known, self) > THIN_FROM
          ? await thinOut(rt, ctx, known, minHealth, opts.thinOutSeconds ?? THIN_WAIT_S, opts.thinStallSeconds)
          : false;
        // From under the floor, on under it to 16 blocks short: wither skeletons walk the corridors in between (D3
        // 12-17 08:14 met two at 191 60 -165 on the walk from its wait under the floor, and died).
        let on = false;
        if (under) {
          const at = await rt.body.self();
          const d = horizontalDistance(known, at);
          let [vx, vz] = [(known.x + 0.5 - at.x) * Math.max(0, (d - 16) / d), (known.z + 0.5 - at.z) * Math.max(0, (d - 16) / d)];
          const man = Math.abs(vx) + Math.abs(vz);
          if (man > TUNNEL_MAX - 2) [vx, vz] = [vx * (TUNNEL_MAX - 2) / man, vz * (TUNNEL_MAX - 2) / man];
          const go = { x: Math.floor(at.x + vx), y: Math.floor(at.y) + TUNNEL_UNDER, z: Math.floor(at.z + vz) };
          ctx.log(`on toward the spawner under the floor, to ${fmtPos({ ...go, y: go.y - TUNNEL_UNDER })}`);
          on = await tunnelTo(rt, ctx, go, { stayUnder: true }).catch(() => false);
        }
        // Stop 14 blocks short: the rest goes under the floor (tunnelTo) when blazes are about.
        if (!on) await travel(rt, ctx, known, { reach: 14, minHealth });
      } catch (err) {
        if (!(err instanceof JobFailure) || (err.message.startsWith("stopped") && !STOP_HERE.test(err.message))) throw err;
        ctx.log(`could not get back to it: ${err.message.slice(0, 120)}`);
      }
      const seen = await seenSpawner(rt, await rt.body.self());
      if (seen && horizontalDistance(seen, await rt.body.self()) <= 40) cage = seen;
    }
    // Under it, in the open under the fortress: not by its bearing through that open (D4 12-16 19:04 walked so from
    // 208 45 -171 and fell to y 30; D1 13:24 and R2 15:18 fell there too), but up by the tunnel to the stand.
    const me = await rt.body.self();
    if (!cage && known && me.y <= known.y - 4 && horizontalDistance(known, me) <= 24) {
      const [b] = await rt.body.blocks([known]).catch(() => [] as BlockProbe[]);
      if (b && b.loaded && /spawner$/.test(b.id ?? "")) {
        cage = { x: known.x, y: known.y, z: known.z };
        ctx.log(`the spawner found before is ${Math.round(known.y - me.y)} blocks over you at ${fmtPos(cage)}: not walking the open under it`);
      }
    }
    if (!cage) cage = await seekSpawner(rt, ctx, minHealth, stopped);
    if (cage) ctx.log(`spawner in sight at ${fmtPos(cage)}`);
    else if ((cage = await knownClose())) ctx.log(`the spawner found before is at ${fmtPos(cage)}, hidden from sight`);
    // Stopped by the crowd short of the spawner find_fortress placed by its bearings: that estimate as the cage, so
    // the stand goes beside it (under the floor with blazes about) and a horde is dug away from first. E1 (12-30
    // 10:53-12:10) held pockets where the walk stopped, 10 to 15 blocks off the blazes about the spawner, which shot
    // from there and never came into the sword: 2 rods in 78 minutes, two deaths, all 64 cooked beef eaten.
    if (!cage && (stopped.here || stopped.near || opts.relocate)) {
      const placed = await guessClose();
      const guess = placed ?? (await hoverCage());
      if (guess) {
        ctx.log(`${stopped.here ? "stopped" : opts.relocate && !stopped.near ? "now" : "standing"} ${Math.round(horizontalDistance(guess, await rt.body.self()))} blocks from the ${placed ? "spawner find_fortress placed" : "cage the blazes hover over"} at ${fmtPos(guess)}: a stand beside it, not a pocket here`);
        cage = guess;
        guessed = true;
        stopped.here = false;
        await hordeAway(guess);
      }
    }
  }
  if (cage) {
    if (!guessed) rememberSpawner(rt, world, cage);
    else {
      try {
        rt.kv.set(world, SPAWNER_KEY, { x: cage.x, y: cage.y, z: cage.z, at: Date.now(), guess: true });
      } catch {
        // no memory database
      }
    }
  }
  let stands: Stand[] = [];
  if (cage) {
    const probes = new Map((await rt.body.blocks(standCells(cage))).map((b) => [key(b), b]));
    stands = planStands(cage, (p) => probes.get(key(p)));
    if (opts.avoid) stands = stands.filter((s) => Math.abs(s.feet.x - opts.avoid!.x) + Math.abs(s.feet.z - opts.avoid!.z) > 1 || Math.abs(s.feet.y - opts.avoid!.y) > 1);
    if (!stands.length && guessed) {
      ctx.log(`no stand beside the estimate ${fmtPos(cage)}: a pocket where I stand`);
      cage = undefined;
      stopped.here = true;
    }
  }
  const pocket = !cage;
  const round = opts.round ?? 1;
  /** The walk to the stand by the cage was stopped and the pocket went where the player was instead. */
  let aside = false;
  const started = Date.now();
  let stand: Stand;
  if (cage) {
    if (!stands.length) throw new JobFailure(`no stand beside the spawner at ${fmtPos(cage)}: no floor two blocks off it, or lava next to every one`);
    stand = stands.find((s) => s.fill.length <= have) ?? stands[0]!;
    ctx.log(`${guessed ? "the estimated spawner" : "spawner"} at ${fmtPos(cage)}; stand at ${fmtPos(stand.feet)} facing it, ${stand.fill.length} block${stand.fill.length === 1 ? "" : "s"} to place (${have} carried)`);
  } else {
    // No spawner in sight: a pocket right here, open toward the nearest blaze.
    const seen = async () => (await rt.body.entities(24, ["hostile"])).filter((m) => /blaze$/.test(m.type)).sort((a, b) => a.distance - b.distance);
    let blazes = await seen();
    // None in sight: go back to where one was last seen (R2, 12-13: in the fortress it looked for the spawner the
    // walls hide from scans, wandered 110 blocks off and explored with nothing found, with blazes seen there before).
    if (!blazes.length && round === 1) {
      let last: (Pos & { at: number }) | undefined;
      try {
        last = rt.kv.get<Pos & { at: number }>(await rt.world(), BLAZE_SEEN_KEY);
      } catch {
        last = undefined;
      }
      if (last && horizontalDistance(last, self) > 6 && horizontalDistance(last, self) <= 300) {
        ctx.log(`no blaze in sight: going back to where one was seen at ${fmtPos(last)}`);
        ctx.progress(`to the blazes last seen at ${fmtPos(last)}`);
        try {
          await travel(rt, ctx, last, { reach: 8, minHealth });
        } catch (err) {
          if (!(err instanceof JobFailure) || (err.message.startsWith("stopped") && !STOP_HERE.test(err.message))) throw err;
          ctx.log(`could not get there: ${err.message.slice(0, 120)}`);
        }
        blazes = await seen();
      }
    }
    if (!blazes.length) {
      throw new JobFailure("no spawner and no blaze within sight: go into the fortress where blazes fly (they gather by the spawner) and start blaze_stand again");
    }
    await noteBlazes(rt, self.dimension, blazes);
    // A pocket far below or off the blazes never sees one come into the sword: D1 (12-13) held one 12 blocks under
    // a blaze 15 m away for 196 s and killed nothing. Walk up to about 4 blocks of the nearest one first.
    // Only a short walk, and never toward wither skeletons: R2 (12-13 19:56) walked 20 blocks across an open
    // fortress floor to a blaze 22 m off, with a wither skeleton 10 blocks from the stand, and died there 18 s after
    // the job started (health 18 to 0) — a death in the Nether sends the run back two hours.
    const lookout = async () => (await rt.body.entities(32, ["hostile"]).catch(() => [] as { type: string; x: number; y: number; z: number }[])).filter((m) => /wither_skeleton|piglin_brute/.test(m.type));
    let guards = await lookout();
    const guardedAt = (b: { x: number; z: number }) => guards.some((g) => Math.hypot(g.x - b.x, g.z - b.z) <= 12);
    // The nearest blaze with no wither skeleton by it, not only the nearest one: no spawner was ever found by the
    // scans (walls hide it), and over 12-13 and 12-14 pockets where the player stood killed 5 blazes in 18 jobs
    // (0 rods) while walking up to one killed 9 in 10 jobs (3 rods). Further than 16 m, a walk there first.
    const pick = blazes.find((b) => !guardedAt(b));
    if (pick && pick !== blazes[0]) blazes = [pick, ...blazes.filter((b) => b !== pick)];
    if (pick && pick.distance > 16 && round === 1 && !stopped.here) {
      ctx.log(`blaze at ${fmtPos(pick)} (${Math.round(pick.distance)} m off, no wither skeleton by it): going closer first`);
      ctx.progress(`toward the blaze at ${fmtPos(pick)}`);
      try {
        await travel(rt, ctx, { x: Math.floor(pick.x), y: Math.floor(pick.y), z: Math.floor(pick.z) }, { reach: 10, minHealth });
      } catch (err) {
        if (!(err instanceof JobFailure) || (err.message.startsWith("stopped") && !STOP_HERE.test(err.message))) throw err;
        ctx.log(`could not get closer: ${err.message.slice(0, 120)}`);
      }
      guards = await lookout();
      const again = await seen();
      const free = again.find((b) => !guardedAt(b));
      if (again.length) blazes = free ? [free, ...again.filter((b) => b !== free)] : again;
    }
    const b0 = blazes[0]!;
    const guarded = guardedAt(b0);
    if (b0.distance > 6 && (b0.distance > 16 || guarded)) {
      ctx.log(`not walking up to the blaze at ${fmtPos(b0)} (${b0.distance > 16 ? `${Math.round(b0.distance)} m off` : "wither skeletons by it"}): a pocket where I stand`);
    }
    if (stopped.here) ctx.log("stopped on the way with blazes about: a pocket where I stand");
    else if (b0.distance > 6 && b0.distance <= 16 && !guarded) {
      const b = blazes[0]!;
      try {
        await rt.body.pathTo({ x: Math.floor(b.x), y: Math.floor(b.y), z: Math.floor(b.z) }, { reachRadius: 4, timeoutSeconds: 30, allowDig: true, allowPillar: true, allowSwim: false });
        await waitNavigation(rt, ctx, 40_000, { stopForPacks: true });
        const now = await rt.body.self();
        ctx.log(`walked up toward the blaze at ${fmtPos(b)}: now ${fmtPos(now)}`);
        blazes = (await seen()).length ? await seen() : blazes;
      } catch (err) {
        // Hurt under fire on the way (waitNavigation's blaze stop): wall in here instead.
        if (err instanceof JobFailure && STOP_HERE.test(err.message)) {
          await rt.body.navStop().catch(() => undefined);
          ctx.log(`hurt on the way up (${err.message.split(" — ")[0].replace("stopped: ", "")}): a pocket where I stand`);
        } else {
          if (!isNotFound(err)) throw err;
          ctx.log(`no way up to the blaze at ${fmtPos(b)}: a pocket where I stand`);
        }
      }
    }
    const there = await rt.body.self();
    const feet = { x: Math.floor(there.x), y: Math.floor(there.y), z: Math.floor(there.z) };
    const near = [{ ...feet, y: feet.y + 2 }, ...SIDES.flatMap(([sx, sz]) => [0, 1].map((h) => ({ x: feet.x + sx, y: feet.y + h, z: feet.z + sz })))];
    const probes = new Map((await rt.body.blocks(near)).map((b) => [key(b), b]));
    stand = pocketAt(feet, blazes[0]!, (p) => probes.get(key(p)));
    cage = { x: Math.floor(blazes[0]!.x), y: Math.floor(blazes[0]!.y), z: Math.floor(blazes[0]!.z) };
    ctx.log(`no spawner in sight; a pocket here at ${fmtPos(feet)} open toward the blaze at ${fmtPos(cage)}, ${stand.fill.length} block${stand.fill.length === 1 ? "" : "s"} to place (${have} carried)`);
  }

  // Into the stand: the walker digs the pocket where it is rock.
  ctx.progress(`to the stand at ${fmtPos(stand.feet)}`);
  let here = await rt.body.self();
  // A spawner with blazes about it and the stand more than a few blocks off: under the floor to it.
  // Not from among them: D1 (12-16 11:49) stood 2 blocks from the cage, began a shaft there and was killed in it
  // 8 s later, the blazes over its open top. Under the floor already it is out of their sight: R2 (12-16 14:00-14:55)
  // stood at 215 57 -169, 5 blocks from the cage and 6 under it, and walled in there eight times running, the walk
  // up to the stand stopped by 19 blazes each time.
  const under = here.y <= cage!.y - 4;
  if (!pocket && !opts.thinned && round === 1 && horizontalDistance(stand.feet, here) > (under ? 1 : 4) && (under || horizontalDistance(cage!, here) > TUNNEL_FROM)) {
    const about = (await rt.body.entities(32, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => /blaze$/.test(m.type) && Math.hypot(m.x - cage!.x, m.z - cage!.z) <= 20);
    if (about.length >= TUNNEL_BLAZES) {
      const stopped = { why: "" };
      if (await tunnelTo(rt, ctx, stand.feet, { stopped })) here = await rt.body.self();
      else {
        // Stopped under the floor: a pocket there, not the walk on over the floor among them. R2 (12-19 20:28): "tunnel
        // stopped on the step to 214 64 -166: walking on from here", 5 under the cage with blazes about, walked up
        // into them and burned within a minute.
        const me = await rt.body.self();
        // In the open under a bridge the stand is on: no tunnel reaches it, and a pocket down there kills next to
        // nothing (R3 01-01 practice: 20 minutes in three pockets 5 to 10 blocks under 9 60 43, 1 rod). Off THIN_AT
        // blocks for the blazes to despawn and in over the bridge: R3 then stood beside the cage and had 2 rods in
        // 40 seconds.
        const left = (opts.maxSeconds ?? 600) - (Date.now() - started) / 1000;
        if (stand.feet.y - Math.floor(me.y) >= 3 && /^(at open space|with no floor|by a drop)/.test(stopped.why) && left >= THIN_MIN_LEFT_S) {
          ctx.log(`the tunnel stopped ${stand.feet.y - Math.floor(me.y)} blocks under the stand at ${fmtPos(stand.feet)} in the open: off ${THIN_AT} blocks for the ${about.length} blazes to thin out, then in over the bridge`);
          await thinOut(rt, ctx, cage!, minHealth, opts.thinOutSeconds ?? THIN_WAIT_S, opts.thinStallSeconds);
          return blazeStand(rt, ctx, { ...opts, thinned: true, maxSeconds: Math.max(30, (opts.maxSeconds ?? 600) - (Date.now() - started) / 1000) });
        }
        if (me.y <= cage!.y - 3) {
          const feet = { x: Math.floor(me.x), y: Math.floor(me.y), z: Math.floor(me.z) };
          const near = [{ ...feet, y: feet.y + 2 }, ...SIDES.flatMap(([sx, sz]) => [0, 1].map((h) => ({ x: feet.x + sx, y: feet.y + h, z: feet.z + sz })))];
          const probes = new Map((await rt.body.blocks(near)).map((b) => [key(b), b]));
          stand = pocketAt(feet, cage!, (p) => probes.get(key(p)));
          aside = true;
          here = me;
          ctx.log(`the tunnel stopped under the floor with ${about.length} blazes about: a pocket here at ${fmtPos(feet)}, not the walk on over the floor among them`);
        }
      }
    }
  }
  // Already on it (the pocket where the player stands): asking the walker for the cell it stands in failed
  // "no way to the stand" twice in D1 on 12-13.
  const onIt = Math.floor(here.x) === stand.feet.x && Math.floor(here.z) === stand.feet.z && Math.floor(here.y) === stand.feet.y;
  if (!onIt) try {
    await rt.body.pathTo(stand.feet, { reachRadius: 0.4, timeoutSeconds: 45, allowDig: true, allowPillar: false, allowSwim: false });
  } catch (err) {
    if (!isNotFound(err)) throw err;
    throw new JobFailure(`no way to the stand at ${fmtPos(stand.feet)} beside the spawner at ${fmtPos(cage)}: come closer along the fortress walls and start blaze_stand again`);
  }
  if (!onIt) {
    // The last steps to the stand cross the open where the blazes gather: D4 (12-16) walked on from 15 to 1.5
    // health toward a stand 2 blocks from the cage and was fireballed, D3 the same way. Hurt under fire, or with
    // wither skeletons at arm's length, wall in where the player is (after fighting the skeletons off).
    try {
      await waitNavigation(rt, ctx, 50_000, { stopForPacks: true });
    } catch (err) {
      if (!(err instanceof JobFailure) || !cage) throw err;
      // One of them: fight it. Two or more: a stone sword loses (D3 12-16 06:48 fought three wither skeletons on the
      // way to the stand, health 20 to 0 in 12 s); wall in at once, and the hold strikes the one in the opening.
      // Hurt already, not even one: D4 (12-16 08:35) fought one at health 11 on the way and walled in at 5, burned.
      // A wither skeleton, any number at any health: R2 (12-16 09:39) met one at health 15 by the cage, fought it,
      // had three about it in seconds and died 6 s later (19 to 0). More come from the fortress while one is fought.
      const many = err instanceof PackStop && (Number(/^stopped: (\d+)/.exec(err.message)?.[1] ?? 1) >= 2 || err.types.some((t) => GUARD_MOB.test(t)) || (await rt.body.self()).health < FIGHT_GUARD_HEALTH);
      if (err instanceof PackStop && !many) ctx.log(await fight(rt, ctx, { types: err.types, radius: 6, maxSeconds: 45, minHealth }));
      else if (many) ctx.log(`${err.message.split(" — ")[0]}: not fighting them in the open`);
      const me = await rt.body.self();
      const feet = { x: Math.floor(me.x), y: Math.floor(me.y), z: Math.floor(me.z) };
      const near = [{ ...feet, y: feet.y + 2 }, ...SIDES.flatMap(([sx, sz]) => [0, 1].map((h) => ({ x: feet.x + sx, y: feet.y + h, z: feet.z + sz })))];
      const probes = new Map((await rt.body.blocks(near)).map((b) => [key(b), b]));
      stand = pocketAt(feet, cage, (p) => probes.get(key(p)));
      aside = true;
      ctx.log(`${err.message.split(" — ")[0]} on the way to the stand: a pocket here at ${fmtPos(feet)} instead`);
      // Not opened toward them: D4 (12-17 12:02) walled in 4 blocks from a wither skeleton at 202 60 -163, the side
      // toward the spawner dug open, and was killed in the pocket by it.
      if (err instanceof PackStop && err.types.some((t) => GUARD_MOB.test(t))) guardShut = true;
    }
  }
  let at = await rt.body.self();
  // A pocket is only "where I stand": knocked a block off it (a fireball, a step on the walk up), build it where
  // the player is now. D1 (12-14 00:45) failed "did not reach the stand at 171 61 -124 (at 172 61 -123)", held the
  // bare spot instead and burned to death.
  const off = { x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z) };
  if (pocket && cage && (off.x !== stand.feet.x || off.z !== stand.feet.z || off.y !== stand.feet.y) && Math.abs(off.x - stand.feet.x) <= 3 && Math.abs(off.z - stand.feet.z) <= 3 && Math.abs(off.y - stand.feet.y) <= 2) {
    const near = [{ ...off, y: off.y + 2 }, ...SIDES.flatMap(([sx, sz]) => [0, 1].map((h) => ({ x: off.x + sx, y: off.y + h, z: off.z + sz })))];
    const probes = new Map((await rt.body.blocks(near)).map((b) => [key(b), b]));
    stand = pocketAt(off, cage, (p) => probes.get(key(p)));
    ctx.log(`off the pocket by a step: building it here at ${fmtPos(off)} instead`);
    at = await rt.body.self();
  }
  // On the edge of the stand, or a cell beside it: step on to its middle. The walk there ends on a fraction of a block
  // short as often as not, and the job failed "did not reach the stand at 209 63 -164 (at 209 63 -164)" (rounded):
  // over 30 times in the drills of 12-17/18; D4 (12-18 11:51) started it again and was dead 4 s later.
  const offStand = () => Math.floor(at.x) !== stand.feet.x || Math.floor(at.z) !== stand.feet.z || Math.floor(at.y) !== stand.feet.y;
  if (offStand() && Math.abs(at.x - (stand.feet.x + 0.5)) <= 1.6 && Math.abs(at.z - (stand.feet.z + 0.5)) <= 1.6 && Math.abs(Math.floor(at.y) - stand.feet.y) <= 1) {
    try {
      await rt.body.pathTo({ x: stand.feet.x + 0.5, y: stand.feet.y, z: stand.feet.z + 0.5 }, { reachRadius: 0.3, timeoutSeconds: 5, allowDig: false, allowPillar: false, allowSwim: false });
      await waitNavigation(rt, ctx, 6000);
    } catch {
      // judged below
    }
    at = await rt.body.self();
    if (!offStand()) ctx.log(`stepped on to the middle of the stand at ${fmtPos(stand.feet)}`);
  }
  if (offStand()) {
    throw new JobFailure(`did not reach the stand at ${fmtPos(stand.feet)} (at ${fmtPos(at)}): a blaze or the path stopped it; start blaze_stand again`);
  }
  // Off the middle of the cell, the player's hitbox reaches into a side cell and the game refuses a block there
  // (CANNOT_PLACE), and the block above it then has nothing to rest on (NO_SUPPORT): R2 and D1 on 12-14 each held
  // pockets with one side open that way. Step to the middle first.
  const sideCells = stand.fill.filter((c) => c.x !== stand.feet.x || c.z !== stand.feet.z);
  const toMiddle = async (): Promise<void> => {
    try {
      await rt.body.pathTo({ x: stand.feet.x + 0.5, y: stand.feet.y, z: stand.feet.z + 0.5 }, { reachRadius: 0.1, timeoutSeconds: 5, allowDig: false, allowPillar: false, allowSwim: false });
      await waitNavigation(rt, ctx, 6000);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
    at = await rt.body.self();
    // The walker counts anything within 0.6 of the target as arrived, so it does not move a player standing 0.3
    // off the middle (D1 12-14 19:44 "stepped to the middle (166.19 -133.44)" three times, the side still open).
    // Sneak toward the middle in short steps instead.
    const mid = { x: stand.feet.x + 0.5, z: stand.feet.z + 0.5 };
    for (let step = 0; step < 6 && sideCells.some((c) => touchesYou(c, at)); step++) {
      const off = Math.hypot(at.x - mid.x, at.z - mid.z);
      await rt.body.lookAt({ x: mid.x, y: stand.feet.y + 1.62, z: mid.z }).catch(() => undefined);
      try {
        await rt.body.setMovement({ forward: true, sneak: true });
        await ctx.sleep(Math.min(400, Math.max(80, (off / 1.3) * 1000)));
      } finally {
        await rt.body.stopMovement().catch(() => undefined);
      }
      at = await rt.body.self();
    }
    ctx.log(`stepped to the middle of the stand (${at.x.toFixed(2)} ${at.z.toFixed(2)}) so that the sides can be walled`);
  };
  if (sideCells.some((c) => touchesYou(c, at))) await toMiddle();

  // Walls and roof, from the bottom up so that each block rests on one placed before it. On the open fortress
  // bridges a cell with nothing beside it fails NO_SUPPORT: D1 burned to death three times on 12-13/12-14 in
  // pockets whose roof (and a side or two) could not be placed. A block under such a side, or one above a side
  // for the roof, gives it something to rest on; a second pass catches cells that a later block supports.
  let placed = 0;
  let recentred = 0;
  let missed: string[] = [];
  // What the inventory read showed when it had no wall block: D1, D2 and D4 (12-17, seven times) said "no blocks
  // left" with 700 to 900 netherrack carried, and a cell of the pocket stayed open.
  const invSeen = (inv: { hotbar: { id: string; count: number }[]; main: { id: string; count: number }[] }): string => {
    const all = [...inv.hotbar, ...inv.main];
    return `${all.length} stack${all.length === 1 ? "" : "s"} read: ${all.slice(0, 6).map((st) => `${shortId(st.id)}×${st.count}`).join(" ") || "none"}`;
  };
  const place = async (cell: Pos): Promise<string> => {
    const now = (await rt.body.blocks([cell]))[0];
    if (solidProbe(now)) return "ok";
    const inv2 = await rt.body.inventory();
    // Netherrack last: fire on top of it never goes out, and the fireballs that hit the stand light it.
    const walls = [...inv2.hotbar, ...inv2.main].filter((s) => WALL_BLOCK.test(s.id));
    const item = walls.find((s) => s.id !== "minecraft:netherrack") ?? walls[0];
    if (!item) return `no blocks left (${invSeen(inv2)})`;
    // The guard reflex takes the sword up when a blaze comes close, between holding the block and the click
    // (R2 12-13, D1 12-13/12-14: "The main hand holds no block", and the pocket stayed open): hold it again.
    let r: { result: string; placed?: boolean | null } = { result: "", placed: false };
    for (let attempt = 0; attempt < 3; attempt++) {
      // The stack may be gone since (the last dirt went into the cell before): "no dirt in inventory" ended D3's
      // pocket half built, a wither skeleton at the opening (12-17 08:40, 209 64 -167). Look again each time.
      const inv3 = attempt === 0 ? inv2 : await rt.body.inventory();
      const left = [...inv3.hotbar, ...inv3.main].filter((s) => WALL_BLOCK.test(s.id));
      const use = left.find((s) => s.id !== "minecraft:netherrack") ?? left[0];
      if (!use) return `no blocks left (${invSeen(inv3)})`;
      try {
        await holdItem(rt, use.id);
      } catch {
        continue;
      }
      r = await rt.body.placeAt(cell, use.id).catch((e) => ({ result: String((e as Error).message ?? e), placed: false }));
      // "Pass[]": the click went in with the sword the guard had just raised, not the block (D1 12:48, D2 16:05 and
      // D4 16:06 on 12-17 each left the opening of the heal open that way, then burned).
      if (!/holds no block|^pass/i.test(r.result)) break;
    }
    // Pushed off the middle while the walls go in (a fireball, the shield going up; D1 14:14 and R2 16:11 and
    // 16:21 on 12-14 each left two cells of one side CANNOT_PLACE): step back to the middle and place it again.
    if (/CANNOT_PLACE/i.test(r.result) && recentred < 2 && touchesYou(cell, await rt.body.self())) {
      recentred++;
      await toMiddle();
      return place(cell);
    }
    if (/success|consume/i.test(r.result) || r.placed) {
      placed++;
      return "ok";
    }
    return r.result;
  };
  const feetY = stand.feet.y;
  const sides = SIDES.filter(([sx, sz]) => !(sx === stand.face[0] && sz === stand.face[1]));
  const supports = (cell: Pos): Pos[] =>
    cell.y >= feetY + 2 && cell.x === stand.feet.x && cell.z === stand.feet.z
      ? sides.map(([sx, sz]) => ({ x: stand.feet.x + sx, y: feetY + 2, z: stand.feet.z + sz }))
      : [{ ...cell, y: cell.y - 1 }];
  // With nothing under it (NO_SUPPORT), the block under it first.
  const placeHeld = async (cell: Pos): Promise<string> => {
    let r = await place(cell);
    if (/NO_SUPPORT|NO_FACE/i.test(r)) {
      for (const under of supports(cell)) {
        if ((await place(under)) === "ok") {
          r = await place(cell);
          if (r === "ok") break;
        }
      }
    }
    return r;
  };
  let todo = [...stand.fill].sort((a, b) => a.y - b.y);
  for (let pass = 0; pass < 2 && todo.length; pass++) {
    const left: Pos[] = [];
    missed = [];
    for (const cell of todo) {
      ctx.checkpoint();
      const r = await placeHeld(cell);
      if (r !== "ok") {
        left.push(cell);
        missed.push(`${fmtPos(cell)} (${r})`);
      }
    }
    todo = left;
  }
  if (placed) ctx.log(`placed ${placed} block${placed === 1 ? "" : "s"} round the stand`);
  if (missed.length) ctx.log(`could not fill ${missed.length}: ${missed.slice(0, 3).join(", ")}`);

  // The opening toward the cage: rock left there hides the blazes from the stand, and the stand from them.
  const gaps = [0, 1].map((h) => ({ x: stand.feet.x + stand.face[0], y: stand.feet.y + h, z: stand.feet.z + stand.face[1] }));
  // Not opened when the pocket is there to heal in: shut first, opened when healed (onLow below).
  for (const gap of sealFirst || guardShut ? [] : gaps) {
    const [b] = await rt.body.blocks([gap], { tool: true });
    if (!b || !b.loaded || b.air || (b.height ?? 1) === 0) continue;
    if (b.bestSlot !== undefined) await rt.body.selectHotbar(b.bestSlot).catch(() => undefined);
    await rt.body.lookAt(centerOf(gap)).catch(() => undefined);
    await rt.body.breakBlock(gap).catch(() => undefined);
    const gone = await waitFor(ctx, async () => !!(await rt.body.blocks([gap]))[0]?.air, Math.min(20_000, 3000 + (b.hardness ?? 1) * 6000));
    if (!gone) {
      await rt.body.stopBreaking().catch(() => undefined);
      missed.push(`${fmtPos(gap)} (the opening, not dug)`);
    }
  }

  // At the estimate's stand, the real cage in sight now (level with it, the opening dug): a stand beside that one.
  if (guessed && (round < POCKET_ROUNDS || opts.toSpawner)) {
    const real = await seenSpawner(rt, await rt.body.self());
    if (real && horizontalDistance(real, stand.feet) <= 16 && Math.hypot(real.x - cage.x, real.y - cage.y, real.z - cage.z) > 1.5) {
      ctx.log(`the spawner is in sight at ${fmtPos(real)} from the stand by the estimate: a stand beside it instead (${round + 1}/${POCKET_ROUNDS})`);
      rememberSpawner(rt, world, real);
      return blazeStand(rt, ctx, { ...opts, maxSeconds: Math.max(30, (opts.maxSeconds ?? 600) - (Date.now() - started) / 1000), round: round + 1, ...(opts.toSpawner ? { toSpawner: real, toGuess: false } : {}) });
    }
  }
  // Face the cage and hold: the blazes the spawner puts beside it come into the sword.
  await rt.body.lookAt({ x: cage.x + 0.5, y: cage.y + 0.5, z: cage.z + 0.5 }).catch(() => undefined);
  const before = await rods(rt);
  const total = opts.maxSeconds ?? 600;
  // A pocket made on the way, not at the stand, is tried like one with no spawner in sight: R2 (12-17 16:32 to
  // 16:53) held three of them under the fortress floor, 10 blocks below the blazes, for the whole 600 s each and
  // killed none.
  // The last one too: R4 (01-01 23:34 and 23:45) held its third pocket, 19-28 m from the blazes, for the other 7
  // minutes of the job with none in reach, twice, 0 killed; a quiet last pocket ends the job (see the end).
  const trial = pocket || aside;
  let spend = trial ? Math.min(total, opts.pocketWaitSeconds ?? POCKET_WAIT_S) : total;
  // Hurt in the stand: close its opening and heal inside, then open it again. Eating out in the opening, or leaving
  // for a hole dug elsewhere, is how the blaze hunt died: 10 of the 12-14 deaths were blaze fire, two of them
  // while the heal dug a hole ten seconds long with a blaze five blocks away.
  const onLow = async (): Promise<boolean> => {
    let shut = 0;
    const why: string[] = [];
    // A click that did not place (Pass[] with the guard's sword up, CANNOT_PLACE with a blaze in the cell) leaves the
    // cell over it with nothing to rest on: D1 (12-17 12:48), D2 (16:05) and D4 (16:06) each gave up on the heal that
    // way, and D2 and D4 burned in the open stand. Try again a few times, the lower cell first.
    for (let round = 0; round < 4; round++) {
      shut = 0;
      why.length = 0;
      for (const gap of [...gaps].sort((g1, g2) => g1.y - g2.y)) {
        const r = await placeHeld(gap);
        if (r === "ok") shut++;
        else why.push(`${fmtPos(gap)}: ${r.slice(0, 60)}`);
      }
      if (shut === gaps.length) break;
      await ctx.sleep(600);
    }
    // Said, not silent: D1 (12-17 12:08) went from health 9 to 0 in its stand by the spawner with no word of it.
    if (shut < gaps.length) {
      ctx.log(`health ${(await rt.body.self()).health.toFixed(0)}: could not close the opening (${why.join("; ")})`);
      // Down under the stand to heal instead: the opening by the spawner at 212 63 -165 would not take a block 150
      // times in the practice runs of 12-17/18 (Pass[], CANNOT_PLACE with a blaze in it, NO_SUPPORT), and the hunt
      // fought on at low health in the open stand (D3 12-18 04:52 burned to death there, health 11 to 0).
      const sunk = await sinkOut(true);
      if (sunk !== undefined) return sunk;
      return false;
    }
    const low = (await rt.body.self()).health;
    ctx.log(`health ${low.toFixed(0)}: closed the opening to heal inside`);
    const until = Date.now() + HEAL_IN_S * 1000;
    let starving = false;
    let baked = false;
    const inside = [stand.feet, { ...stand.feet, y: stand.feet.y + 1 }];
    let lastHp = low;
    let hurtSaid = 0;
    while (Date.now() < until) {
      ctx.checkpoint();
      const me = await rt.body.self();
      if (me.health >= 18) break;
      // Hurt with the opening shut: D1 (12-17 23:19, 23:39) and D2 (12-18 01:13) went on losing health in a shut
      // stand and burned to death with nothing in the log. Say what is open, burning or close, and fill what is open.
      if (me.health < lastHp - 0.5 && hurtSaid < 3) {
        hurtSaid++;
        const cells = [...gaps, ...stand.fill];
        const probes = await rt.body.blocks(cells).catch(() => [] as Awaited<ReturnType<typeof rt.body.blocks>>);
        const open = cells.filter((_, k) => probes[k] && probes[k]!.loaded && !solidProbe(probes[k]));
        const round = [...inside, { ...stand.feet, y: stand.feet.y - 1 }, ...SIDES.map(([sx, sz]) => ({ x: stand.feet.x + sx, y: stand.feet.y, z: stand.feet.z + sz }))];
        const fire = (await rt.body.blocks(round).catch(() => [] as Awaited<ReturnType<typeof rt.body.blocks>>))
          .map((b, k) => (/fire|lava|magma/.test(b.id ?? "") ? `${shortId(b.id ?? "?")} at ${fmtPos(round[k]!)}` : ""))
          .filter(Boolean);
        const mobs = (await rt.body.entities(4, ["hostile"]).catch(() => [] as NearbyEntity[])).map((m) => `${shortId(m.type)} ${m.distance.toFixed(1)}m`);
        ctx.log(`hurt in the shut stand (health ${lastHp.toFixed(1)} → ${me.health.toFixed(1)}): open ${open.map(fmtPos).join(", ") || "none"}; ${fire.join(", ") || "no fire round"}; ${mobs.join(", ") || "nothing within 4"}`);
        for (const c of open) await placeHeld(c);
        // Still hurt and low with nothing found open or burning: under the stand, where nothing outside reaches. The
        // shut stand lost health with "open none; no fire round" 29 times in the drills of 12-17/18, D2 (12-18 09:44)
        // from 11.6 to 0 with two blazes at 2.6 and 4.7 m.
        if (me.health <= SINK_AT && !open.length && !fire.length) {
          const sunk = await sinkOut(true, "and still hurt in the shut stand");
          if (sunk !== undefined) return sunk;
        }
      }
      lastHp = me.health;
      // A fireball that landed in the stand before it shut leaves fire where the player stands, and it burns on
      // inside: "burned to a crisp while fighting Blaze" was 22 of the last day's deaths, D2 (12-17 16:43) losing
      // health in its shut pocket. Put it out.
      const lit = await rt.body.blocks(inside).catch(() => [] as Awaited<ReturnType<typeof rt.body.blocks>>);
      for (const [k, b] of lit.entries()) {
        if (!/(^|:)(soul_)?fire$/.test(b.id ?? "")) continue;
        await rt.body.lookAt(centerOf(inside[k]!)).catch(() => undefined);
        await rt.body.breakBlock(inside[k]!).catch(() => undefined);
        ctx.log(`put out the fire at ${fmtPos(inside[k]!)} inside the shut stand`);
      }
      if (me.food < 20 && (await eatBest(rt, ctx))) continue;
      // Wheat carried is bread: D1 (12-17 12:48) gave up "with nothing to eat" at food 17, then made 6 bread from the
      // wheat in its pack by hand a moment later.
      if (me.food < 18 && !baked) {
        baked = true;
        // A hay bale is nine wheat: D3 (12-18 05:39) gave up "with nothing to eat" carrying hay, then made bread from it
        // by hand out of the stand and died to the blazes there (D1 04:32 the same).
        const counts = await rt.body.itemCounts().catch(() => ({}) as Record<string, number>);
        const wheat = (counts["minecraft:wheat"] ?? 0) + 9 * (counts["minecraft:hay_block"] ?? 0);
        if (wheat >= 3) {
          try {
            ctx.log(await craft(rt, ctx, { item: "minecraft:bread", count: Math.min(6, Math.floor(wheat / 3)), stay: true }));
            continue;
          } catch (err) {
            ctx.log(`no bread from the wheat: ${err instanceof Error ? err.message.slice(0, 80) : String(err)}`);
          }
        }
      }
      if (me.food < 18) {
        starving = true; // nothing left to eat: health will not come back here
        break;
      }
      await ctx.sleep(1000);
    }
    const now = (await rt.body.self()).health;
    // Opening it again at low health with nothing to eat is how the hunt burned to death (R2 12-14 17:14 waited at
    // health 5 for 57 s after the heal found no food). Stay shut and say so.
    if (starving && now < 14) {
      throw new JobFailure(
        `sealed in the stand at ${fmtPos(stand.feet)} at health ${now.toFixed(0)} with nothing to eat: health does not come back below food 18 — ` +
          "the pocket stays shut; go back through the portal for food (travel_to the portal)",
      );
    }
    for (const gap of gaps) {
      const [b] = await rt.body.blocks([gap], { tool: true });
      if (!b || b.air) continue;
      if (b.bestSlot !== undefined) await rt.body.selectHotbar(b.bestSlot).catch(() => undefined);
      await rt.body.lookAt(centerOf(gap)).catch(() => undefined);
      await rt.body.breakBlock(gap).catch(() => undefined);
      await waitFor(ctx, async () => !!(await rt.body.blocks([gap]))[0]?.air, 5000);
    }
    ctx.log(`healed from ${low.toFixed(0)} to ${now.toFixed(0)} inside: opened it again`);
    return now > low;
  };
  // A wither skeleton at the opening: shut it until the skeleton goes, then open it again. The hold strikes only
  // blazes, and a stone sword loses to a wither skeleton (D1 12-16 05:07 withered away in its pocket, shield up).
  let threatMiss = "";
  /**
   * Two blocks down under the stand with a block over the head, out of reach of a wither skeleton standing in the
   * opening: D2 (12-17 23:58) could not shut it (its body in the lower cell, the upper one with nothing to hold a
   * block) and died striking it, from health 14 to 0. Only into rock: walls all round both cells and a floor under,
   * no lava. Undefined when it did not go down (then the shield as before); true back up once it went.
   */
  let sinkMiss = "";
  const sinkOut = async (toHeal = false, why = "with the opening open"): Promise<boolean | undefined> => {
    const from = toHeal ? "to heal" : "from the wither skeleton";
    const f = stand.feet;
    const down = [{ ...f, y: f.y - 1 }, { ...f, y: f.y - 2 }];
    const floor = { ...f, y: f.y - 3 };
    const walls = down.flatMap((c) => SIDES.map(([sx, sz]) => ({ x: c.x + sx, y: c.y, z: c.z + sz })));
    const probes = await rt.body.blocks([...down, floor, ...walls], { tool: true });
    const hot = probes.find((b) => DANGER.test(b.id ?? ""));
    const open = probes.slice(3).find((b) => !solidProbe(b));
    const no = hot ? `lava at ${fmtPos(hot)}` : !solidProbe(probes[2]) ? "no floor two blocks down" : open ? `open at ${fmtPos(open)}` : "";
    if (no) {
      if (no !== sinkMiss) ctx.log(`not going down under the stand ${from}: ${no}`);
      sinkMiss = no;
      return undefined;
    }
    // digCell swings again in the gaps the shield reflex leaves (it is up against the skeleton by now).
    for (const [i, c] of down.entries()) if (!probes[i]!.air) await digCell(rt, ctx, c);
    if (!(await waitFor(ctx, async () => Math.floor((await rt.body.self()).y) <= f.y - 2, 3000))) {
      ctx.log(`not going down under the stand ${from}: still at y ${Math.floor((await rt.body.self()).y)} after digging`);
      return undefined;
    }
    const roof = await place(f);
    const low = (await rt.body.self()).health;
    ctx.log(`${toHeal ? `health ${low.toFixed(0)} ${why}` : "a wither skeleton in the opening"}: went down two blocks under the stand to ${fmtPos(down[1]!)}${roof === "ok" ? " and roofed it over" : ` (no roof: ${roof.slice(0, 40)})`} ${toHeal ? "to heal" : "until it goes"}`);
    if (toHeal) {
      const healUntil = Date.now() + HEAL_IN_S * 1000;
      let starving = false;
      while (Date.now() < healUntil) {
        ctx.checkpoint();
        const me = await rt.body.self();
        if (me.health >= 18) break;
        if (me.food < 20 && (await eatBest(rt, ctx))) continue;
        if (me.food < 18) {
          starving = true;
          break;
        }
        await ctx.sleep(1000);
      }
      const now = (await rt.body.self()).health;
      if (starving && now < 14) {
        throw new JobFailure(
          `sealed under the stand at ${fmtPos(down[1]!)} at health ${now.toFixed(0)} with nothing to eat: health does not come back below food 18 — ` +
            "stay down here; go back through the portal for food (travel_to the portal)",
        );
      }
      ctx.log(`healed from ${low.toFixed(0)} to ${now.toFixed(0)} under the stand`);
    }
    const until = Date.now() + THREAT_WAIT_S * 1000;
    let clear = toHeal ? 3 : 0;
    while (Date.now() < until && clear < 3) {
      ctx.checkpoint();
      await ctx.sleep(1000);
      const close = (await rt.body.entities(8, ["hostile"]).catch(() => [] as NearbyEntity[])).some((m) => GUARD_MOB.test(m.type) && m.distance <= 6);
      clear = close ? 0 : clear + 1;
      const me = await rt.body.self();
      if (me.food < 20 && me.health < 18) await eatBest(rt, ctx);
    }
    if (clear < 3) {
      throw new JobFailure(`sealed under the stand at ${fmtPos(down[1]!)}: a wither skeleton stayed by it for ${THREAT_WAIT_S}s — stay down here; blaze_stand again later climbs back up`);
    }
    if (!(await rt.body.blocks([f]))[0]?.air) await digCell(rt, ctx, f);
    await pillarBlocksAtHand(rt, ctx);
    // The walker pillars up the shaft; by jumping and placing when it does not.
    try {
      await rt.body.pathTo({ x: f.x + 0.5, y: f.y, z: f.z + 0.5 }, { reachRadius: 0.4, timeoutSeconds: 8, allowDig: false, allowPillar: true, allowSwim: false });
      await waitNavigation(rt, ctx, 12_000);
    } catch {
      // checked by where the player is
    }
    const at = await rt.body.self();
    const back = Math.floor(at.y) >= f.y && Math.floor(at.x) === f.x && Math.floor(at.z) === f.z;
    if (!back && !(await climbTo(rt, ctx, f))) throw new JobFailure(`could not climb back up into the stand at ${fmtPos(f)} ${toHeal ? "after healing under it" : "after the wither skeleton went"} — blaze_stand again`);
    ctx.log(toHeal ? "healed: back up into the stand" : "the wither skeleton went: back up into the stand");
    return true;
  };
  const onThreat = async (): Promise<boolean> => {
    let shut = 0;
    const why: string[] = [];
    for (const gap of gaps) {
      const r = await place(gap);
      if (r === "ok") shut++;
      else why.push(`${fmtPos(gap)}: ${r.slice(0, 40)}`);
    }
    if (shut < gaps.length) {
      // Said once for each reason: D4 (12-17 20:47) and D1 (21:28) died to a wither skeleton in the same stand with
      // nothing in the log after "holding this spot".
      const miss = why.join(", ");
      const sunk = await sinkOut();
      if (sunk !== undefined) return sunk;
      if (miss !== threatMiss) ctx.log(`a wither skeleton at the opening: could not shut it (${miss}): striking it with the shield up`);
      threatMiss = miss;
      return false;
    }
    ctx.log("a wither skeleton at the opening: closed it until it goes");
    const until = Date.now() + THREAT_WAIT_S * 1000;
    let clear = 0;
    while (Date.now() < until && clear < 3) {
      ctx.checkpoint();
      await ctx.sleep(1000);
      const close = (await rt.body.entities(8, ["hostile"]).catch(() => [] as NearbyEntity[])).some((m) => GUARD_MOB.test(m.type) && m.distance <= 6);
      clear = close ? 0 : clear + 1;
      const me = await rt.body.self();
      if (me.food < 20 && me.health < 18) await eatBest(rt, ctx);
    }
    if (clear < 3) {
      throw new JobFailure(`sealed in the stand at ${fmtPos(stand.feet)}: a wither skeleton stayed by it for ${THREAT_WAIT_S}s — the pocket stays shut; fight it with the shield (fight types ["minecraft:wither_skeleton"]) or blaze_stand again later`);
    }
    for (const gap of gaps) {
      const [b] = await rt.body.blocks([gap], { tool: true });
      if (!b || b.air) continue;
      if (b.bestSlot !== undefined) await rt.body.selectHotbar(b.bestSlot).catch(() => undefined);
      await rt.body.lookAt(centerOf(gap)).catch(() => undefined);
      await rt.body.breakBlock(gap).catch(() => undefined);
      await waitFor(ctx, async () => !!(await rt.body.blocks([gap]))[0]?.air, 5000);
    }
    ctx.log("the wither skeleton went: opened it again");
    return true;
  };
  // A rod just outside the walls: the walker's own digging found no way out of the pocket (D3 12-16 07:15 killed 20
  // blazes from one pocket, every rod 2 to 3 blocks off on the floor of the spawner's room, "could not reach" each).
  // Break the wall on the rod's side, feet and head; onBack puts it back.
  const openFor = async (drop: { x: number; y: number; z: number }): Promise<void> => {
    const sides = SIDES.map(([sx, sz]) => ({ sx, sz, x: stand.feet.x + sx, z: stand.feet.z + sz }))
      .sort((a, b) => Math.hypot(a.x + 0.5 - drop.x, a.z + 0.5 - drop.z) - Math.hypot(b.x + 0.5 - drop.x, b.z + 0.5 - drop.z));
    const side = sides[0]!;
    const open = side.sx === stand.face[0] && side.sz === stand.face[1]; // the opening is that way already
    let opened = 0;
    for (const h of open ? [] : [0, 1]) {
      const cell = { x: side.x, y: stand.feet.y + h, z: side.z };
      const [b] = await rt.body.blocks([cell], { tool: true });
      if (!b || !b.loaded || b.air || !openable(b)) continue;
      if (b.bestSlot !== undefined) await rt.body.selectHotbar(b.bestSlot).catch(() => undefined);
      await rt.body.lookAt(centerOf(cell)).catch(() => undefined);
      await rt.body.breakBlock(cell).catch(() => undefined);
      if (await waitFor(ctx, async () => !!(await rt.body.blocks([cell]))[0]?.air, 5000)) opened++;
    }
    if (opened) ctx.log(`opened the wall at ${side.x} ${stand.feet.y} ${side.z} toward it`);
    // Then straight at it, not by the walker: it found no way even through the open wall (D1 12-16 08:14, a rod
    // 2 blocks off and one down). An item is picked up within about a block, so a step or two is enough.
    if (!open && !opened) return;
    await straightTo(rt, ctx, drop);
  };
  // Back from digging out to a rod: put back the walls and the roof the walk broke (the opening stays open).
  const onBack = async (): Promise<void> => {
    const holes = (await rt.body.blocks(stand.fill)).filter((b) => b.loaded && b.air);
    let put = 0;
    const why: string[] = [];
    // Each time back, the step to the middle may be taken again: with the job's two used up, R2 (12-17 02:10) logged
    // "0 of 1 wall block put back" six times over and burned through the hole.
    recentred = 0;
    for (const cell of holes) {
      // The block under it as the walls first went up: D1 (12-17 02:50) "0 of 1 wall block put back (212 64 -165:
      // NO_SUPPORT)" and burned to death through it.
      const r = await placeHeld({ x: cell.x, y: cell.y, z: cell.z });
      if (r === "ok") put++;
      else why.push(`${fmtPos(cell)}: ${r.slice(0, 60)}`);
    }
    if (holes.length) ctx.log(`back in the stand: ${put} of ${holes.length} wall block${holes.length === 1 ? "" : "s"} put back${why.length ? ` (${why.join("; ")})` : ""}`);
  };
  // 12, not 10: a fireball and the fire after it take 6 to 8 at once, and five pockets of 12-16 (D2 06:36 and 07:28,
  // D4 06:47 and 08:52, D1 08:13) burned to death, D4 closing its opening at health 5 and burning on inside.
  const hurt = { onLow, lowAt: Math.max(minHealth + 4, LOW_AT), douse: true, threat: GUARD_MOB, onThreat, digToDrops: true, openFor, onBack };
  // A pocket made to heal in is shut before the hold: D3 (12-17 10:09) walled in at health 8 from "hurt while waiting",
  // the pocket's side toward a blaze 6 blocks off left open, and burned to death in it at health 5 a few seconds on.
  if (sealFirst && !(await onLow())) ctx.log("the pocket to heal in did not shut, or no health came back in it: holding as it is");
  // A pocket made only to heal in, healed now, with no blaze near it: on to the stand (the spawner seen, the estimate)
  // rather than hold it open toward blazes far off. Y1 (01-01 practice 16:36-16:39) held such a pocket open toward a
  // blaze 19 m off for 3 minutes, health 20 → 8 → 17 → 12 → 20 → 3, and burned to death in it.
  else if (sealFirst && pocket && !opts.healedOnce) {
    const me = await rt.body.self();
    const near = (await rt.body.entities(24, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => /blaze$/.test(m.type)).sort((a, b) => a.distance - b.distance)[0];
    const rest = total - (Date.now() - started) / 1000;
    if (me.health >= START_HEALTH && (!near || near.distance > HEALED_HOLD_R) && rest > 60) {
      ctx.log(`healed to ${me.health.toFixed(0)} in the pocket made to heal in, the nearest blaze ${near ? `${Math.round(near.distance)} m off` : "out of sight"}: on to the stand, not holding it open here`);
      return blazeStand(rt, ctx, { ...opts, maxSeconds: rest, healedOnce: true });
    }
  }
  else if (guardShut && !sealFirst && !(await onThreat())) ctx.log("the pocket did not shut against the wither skeleton: holding as it is");
  // In spans of SWEEP_EVERY_S, the rods swept up between them: a dropped item is gone after five minutes, and the
  // hold fetches a drop only with every blaze 8 m off, never by a spawner. D4 (12-16 10:10) held 624 s by the
  // spawner, killed 16 blazes and found 1 rod at the end; over the morning 40-odd kills by the cage kept 3 rods.
  // Enough rods carried (the rods asked for, or picked up lying by the stand): the hold ends (E1 12-30 13:38 held on
  // with 5 rods at health 9, then walked out among 7 blazes and burned).
  const enough = opts.rods ? async () => (await rods(rt)) >= opts.rods! : undefined;
  // A pocket or a stand by an estimate that is shot into while nothing comes to the sword is left (see the end).
  const fire: FireTally = { start: Date.now(), events: [] };
  const watchFire = (pocket || aside || guessed) && round < POCKET_ROUNDS ? { fireTally: fire, fireLimit: opts.fireLimit ?? FIRE_LIMIT } : {};
  const hold = async (seconds: number): Promise<string> => {
    const end = Date.now() + seconds * 1000;
    let kills = 0;
    let hits = 0;
    let swept = 0;
    let spans = 0;
    for (;;) {
      const r = await fight(rt, ctx, { hold: true, types: ["blaze"], radius: 16, maxSeconds: Math.max(1, Math.min((end - Date.now()) / 1000, opts.sweepEverySeconds ?? SWEEP_EVERY_S)), minHealth, ...hurt, ...watchFire, ...(enough ? { until: enough } : {}) });
      spans++;
      const k = Number(/(\d+) killed/.exec(r)?.[1] ?? 0);
      kills += k;
      hits += Number(/(\d+) hits? with/.exec(r)?.[1] ?? 0);
      const left = (end - Date.now()) / 1000;
      if (!/time limit/.test(r) || left <= 1) {
        if (spans === 1) return r;
        return `${r.replace(/\d+ killed, \d+ hits?/, `${kills} killed, ${hits} hit${hits === 1 ? "" : "s"}`)}${swept ? `, ${swept} rod${swept === 1 ? "" : "s"} swept up between spans` : ""}`;
      }
      if (k > 0) {
        const got = await sweepRods(rt, ctx, stand.feet);
        swept += got;
        if (got > 0 || (await rt.body.blocks(stand.fill)).some((b) => b.loaded && b.air)) await onBack();
      }
    }
  };
  const peekS = opts.trialPeekSeconds ?? TRIAL_PEEK_S;
  const peek = trial && spend > peekS;
  let held = await hold(peek ? peekS : spend);
  if (peek && /\b0 killed\b/.test(held) && /time limit/.test(held) && !(enough && (await enough()))) {
    const blazes = (await rt.body.entities(24, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => /blaze$/.test(m.type));
    const nearest = blazes.length ? Math.min(...blazes.map((m) => m.distance)) : undefined;
    if (nearest === undefined || nearest > TRIAL_NEAR_M) {
      ctx.log(`no blaze within ${TRIAL_NEAR_M} m in ${peekS}s (${nearest === undefined ? "none in sight" : `nearest ${nearest.toFixed(0)} m`}): not waiting out the other ${Math.round(spend - peekS)}s here`);
      spend = peekS;
    } else {
      held = await hold(spend - peekS);
    }
  }
  let last = held;
  // A pocket that a blaze came into is a good one: hold it for the rest of the time instead of ending the job
  // after the trial (12-14: ten jobs of about 100 s, 13 blazes killed, each job a new walk and a new pocket).
  // In spans of the trial's length, while blazes keep coming: R2 (12-15 07:52) killed one in the trial and then
  // waited the other 506 s with none in reach.
  let rest = total - (Date.now() - started) / 1000;
  if (spend < total && !/\b0 killed\b/.test(held) && /time limit/.test(held) && rest > 10 && !(enough && (await enough()))) {
    ctx.log(`a blaze came into reach: holding this pocket for the remaining ${Math.round(rest)}s`);
    const span = Math.max(spend, opts.pocketWaitSeconds ?? POCKET_WAIT_S);
    while (rest > 10) {
      last = await hold(Math.min(rest, span));
      held = `${held}; then held on: ${last}`;
      rest = total - (Date.now() - started) / 1000;
      if (/\b0 killed\b/.test(last) || !/time limit/.test(last) || (enough && (await enough()))) break;
    }
  }
  await sweepRods(rt, ctx, stand.feet);
  const after = await rods(rt);
  const left = total - (Date.now() - started) / 1000;
  const quiet = last === held ? after === before && /\b0 killed\b/.test(held) : /\b0 killed\b/.test(last) && /time limit/.test(last);
  if (/^under fire/.test(last) && round < POCKET_ROUNDS && left > 30 && !(enough && (await enough()))) {
    const me = await rt.body.self();
    const there = Math.floor(me.x) === stand.feet.x && Math.floor(me.z) === stand.feet.z;
    const shutNow = there && (await Promise.all(gaps.map((g) => place(g)))).every((r) => r === "ok");
    ctx.log(`the ${pocket || aside ? "pocket" : "stand"} at ${fmtPos(stand.feet)} is under fire (${last.split(":")[1]?.trim() ?? "shot at"})${shutNow ? ": shut it" : ""}; a stand elsewhere (${round + 1}/${POCKET_ROUNDS})`);
    const next = await blazeStand(rt, ctx, { ...opts, maxSeconds: left, round: round + 1, relocate: true, avoid: stand.feet }).catch((err) => {
      if (!(err instanceof JobFailure)) throw err;
      return `no other stand (${err.message.slice(0, 160)})`;
    });
    const got = (await rods(rt)) - before;
    return `${got >= 0 ? `+${got}` : got} blaze rods (${before + got} carried) from the ${pocket || aside ? "pocket" : "stand"} at ${fmtPos(stand.feet)} — ${held}; then ${next}`;
  }
  /**
   * The nearest spawner seen within DECK_R (see DECK_AFTER), else where the blazes hover: D2 (01-01 practice) had seen
   * none, find_fortress placed it at 10 60 33, and the blazes flew round 10 60 42 by the cage at 9 60 43.
   */
  const deckSpawner = async (): Promise<{ at: Pos; guess: boolean } | undefined> => {
    const me = await rt.body.self();
    const seen = seenSpawners(rt, world, me).find((s) => horizontalDistance(s, me) <= DECK_R);
    if (seen) return { at: seen, guess: false };
    const hover = await hoverCage();
    return hover ? { at: hover, guess: true } : undefined;
  };
  let gaveUp = "";
  let deckAt: { at: Pos; guess: boolean } | undefined;
  if (trial && quiet && left > 30 && round >= POCKET_ROUNDS && !(enough && (await enough()))) {
    ctx.log(`no blaze came into reach in ${spend}s in the last pocket either (${round}/${POCKET_ROUNDS}): ending here, not waiting out the other ${Math.round(left)}s`);
    gaveUp = `; no blaze came into reach in ${POCKET_ROUNDS} pockets, so the job ended ${Math.round(left)}s early: a stand by the spawner itself is next (blaze_stand again)`;
  } else if (trial && quiet && left > 30 && round >= DECK_AFTER && !opts.toSpawner && !(enough && (await enough())) && (deckAt = await deckSpawner())) {
    const deck = deckAt.at;
    ctx.log(`no blaze came into reach in ${spend}s in ${round} pockets: to ${deckAt.guess ? "where the blazes hover" : "the spawner seen"} at ${fmtPos(deck)}, a stand beside it at its level (${round + 1}/${POCKET_ROUNDS})`);
    const crowd = (await rt.body.entities(64, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => /blaze$/.test(m.type) && Math.hypot(m.x - (deck.x + 0.5), m.z - (deck.z + 0.5)) <= 24).length;
    if (crowd > THIN_LEFT && left >= THIN_MIN_LEFT_S) {
      ctx.log(`${crowd} blazes about it: off ${THIN_AT} blocks for them to thin out first`);
      await thinOut(rt, ctx, deck, minHealth, opts.thinOutSeconds ?? THIN_WAIT_S, opts.thinStallSeconds);
    }
    const next = await blazeStand(rt, ctx, { ...opts, maxSeconds: Math.max(30, total - (Date.now() - started) / 1000), round: round + 1, toSpawner: deck, toGuess: deckAt.guess, thinned: true, relocate: false, avoid: undefined }).catch((err) => {
      if (!(err instanceof JobFailure)) throw err;
      return `no stand beside it (${err.message.slice(0, 160)})`;
    });
    const got = (await rods(rt)) - before;
    return `${got >= 0 ? `+${got}` : got} blaze rods (${before + got} carried) from the pocket at ${fmtPos(stand.feet)} — ${held}; then ${next}`;
  } else if (trial && quiet && left > 30 && !(enough && (await enough()))) {
    ctx.log(`no blaze came into reach in ${spend}s${last === held ? "" : " any more"}: ${aside ? "on toward the stand again" : "moving the pocket closer"} (${round + 1}/${POCKET_ROUNDS})`);
    if (last === held) return blazeStand(rt, ctx, { ...opts, maxSeconds: left, round: round + 1 });
    // the rods this pocket gave stay counted: a failure of the next one ends the job with them
    const next = await blazeStand(rt, ctx, { ...opts, maxSeconds: left, round: round + 1 }).catch((err) => {
      if (!(err instanceof JobFailure)) throw err;
      return `no closer pocket (${err.message.slice(0, 160)})`;
    });
    const got = (await rods(rt)) - before;
    return `${got >= 0 ? `+${got}` : got} blaze rods (${before + got} carried) from the stand at ${fmtPos(stand.feet)} — ${held}; then ${next}`;
  }
  // Shut again: between jobs the model thinks for seconds to minutes, and an open pocket is a target (R2 12-14
  // 17:23 waited in the open by its stand and burned). The next blaze_stand opens it again.
  const me = await rt.body.self();
  let shut = false;
  if (Math.floor(me.x) === stand.feet.x && Math.floor(me.z) === stand.feet.z && Math.abs(Math.floor(me.y) - stand.feet.y) <= 0) {
    shut = (await Promise.all(gaps.map((g) => place(g)))).every((r) => r === "ok");
  }
  // Healed in the shut walls before handing back: the model's next step starts from here, among the blazes.
  let healed = "";
  if (shut && (await rt.body.self()).health < END_HEALTH) {
    const from = (await rt.body.self()).health;
    const until = Date.now() + END_HEAL_S * 1000;
    while (Date.now() < until) {
      ctx.checkpoint();
      const me = await rt.body.self();
      if (me.health >= END_HEALTH) break;
      if (me.food < 20 && (await eatBest(rt, ctx))) continue;
      if (me.food < 18) break;
      await ctx.sleep(1000);
    }
    const to = (await rt.body.self()).health;
    healed = `; healed from ${from.toFixed(0)} to ${to.toFixed(0)} in the shut stand`;
    ctx.log(`healed from ${from.toFixed(0)} to ${to.toFixed(0)} in the shut stand before ending`);
  }
  const wear = shieldNote(await shieldWear(rt));
  return `${after - before >= 0 ? `+${after - before}` : after - before} blaze rods (${after} carried) from the stand at ${fmtPos(stand.feet)} by the spawner at ${fmtPos(cage)}${missed.length ? `; not done: ${missed.slice(0, 3).join(", ")}` : ""} — ${held}${gaveUp}${shut ? "; the opening is shut again (blaze_stand opens it)" : ""}${healed}; ${wear}${after >= 7 ? "; you have the 7 rods" : opts.rods && after >= opts.rods ? `; you have the ${opts.rods} rods asked for` : ""}`;
}
