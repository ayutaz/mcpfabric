/**
 * Inside a stronghold: walk its corridors until the end portal room comes into sight, then stop beside the stairs of
 * its platform. The job only reads what the player can see: blocks are probed outward from the air the player stands
 * in, a cell only once an open cell next to it is known, so nothing behind a wall is ever read.
 */
import type { BlockProbe } from "./body.js";
import { fmtPos, shortId, type Pos } from "./format.js";
import { JobFailure, type JobContext } from "./jobs.js";
import type { AgentRuntime } from "./runtime.js";
import { centerOf, Guard, holdItem, vitals, waitFor, waitNavigation } from "./skills.js";

/** How far a look reaches (blocks, horizontally) and up or down from the feet. */
const LOOK_RADIUS = 16;
const LOOK_DOWN = 8;
const LOOK_UP = 8;
/** One probe call takes at most this many positions (the mod's limit is 512). */
const PROBE_BATCH = 500;
/** Doors and bars between the pieces of a stronghold: the job opens them by breaking them. */
const GATE = /^minecraft:(iron_bars|iron_door|oak_door|[a-z_]+_door)$/;
const FRAME = "minecraft:end_portal_frame";
/** The black blocks of a lit portal: walking onto them sends the player to the End. */
const PORTAL = /^minecraft:end_portal$/;
const FLUID = /water|lava|bubble_column/;
/** Blocks of a stronghold's walls, floors and fittings (to tell its corridors from a cave crossing them). */
const STRONGHOLD = /^minecraft:((infested_)?(mossy_|cracked_|chiseled_)?stone_bricks|stone_brick_(stairs|slab|wall)|iron_bars|iron_door|oak_door|oak_planks|bookshelf|cobweb|end_portal_frame|smooth_stone_slab|cobblestone|stone_button|torch|wall_torch|ladder)$/;
const STAIRS = /stone_brick_stairs$/;
/** The coarse cells (8 blocks) the player has stood in, by world: a run cut off goes on where it was. */
const VISITED_KEY = "explore_stronghold.visited";
const COARSE = 8;
const PICKS = ["minecraft:netherite_pickaxe", "minecraft:diamond_pickaxe", "minecraft:iron_pickaxe", "minecraft:stone_pickaxe", "minecraft:wooden_pickaxe"];

const add = (a: Pos, b: Pos): Pos => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const up = (p: Pos, n = 1): Pos => ({ x: p.x, y: p.y + n, z: p.z });
const key = (p: Pos) => `${p.x},${p.y},${p.z}`;
const coarse = (p: Pos) => `${Math.floor(p.x / COARSE)},${Math.floor(p.y / COARSE)},${Math.floor(p.z / COARSE)}`;
const SIDES: Pos[] = [{ x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 }];
const NEIGHBOURS: Pos[] = [...SIDES, { x: 0, y: 1, z: 0 }, { x: 0, y: -1, z: 0 }];
const flat = (a: Pos, b: Pos) => Math.hypot(a.x - b.x, a.z - b.z);
const dist = (a: Pos, b: Pos) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** What a look found in a cell: open (air, a torch), solid (with its id), or a gate (a door, bars). */
interface Seen {
  t: "o" | "s" | "g";
  id?: string;
}

export interface ExploreOptions {
  maxSeconds?: number;
  minHealth?: number;
}

export async function exploreStronghold(rt: AgentRuntime, ctx: JobContext, opts: ExploreOptions = {}): Promise<string> {
  const t0 = Date.now();
  const deadline = t0 + (opts.maxSeconds ?? 900) * 1000;
  const minHealth = opts.minHealth ?? 8;
  const guard = new Guard(rt, ctx);
  const world = await rt.world();
  const self0 = await rt.body.self();
  if (!/overworld/.test(self0.dimension)) throw new JobFailure(`not in the Overworld (${self0.dimension}): a stronghold is under the Overworld`);
  const visited = new Set(rt.kv.get<string[]>(world, VISITED_KEY) ?? []);
  const known = new Map<string, Seen>();
  /** Targets the walker found no way to, or did not reach. */
  const skip = new Set<string>();
  let stops = 0;
  let gates = 0;
  let walked = 0;

  const feetOf = (s: Pos): Pos => ({ x: Math.floor(s.x), y: Math.floor(s.y + 0.01), z: Math.floor(s.z) });
  const minutes = () => ((Date.now() - t0) / 60_000).toFixed(1);
  const tally = () => `${stops} stop${stops === 1 ? "" : "s"}, ${known.size} cells seen, ${gates} door${gates === 1 ? "" : "s"} or bars broken, ${walked} blocks walked, ${minutes()} min`;
  const save = () => rt.kv.set(world, VISITED_KEY, [...visited].slice(-2000));

  const classify = (b: BlockProbe): Seen => {
    const id = b.id ?? "minecraft:air";
    if (b.air) return { t: "o" };
    if (GATE.test(id)) return { t: "g", id };
    if (PORTAL.test(id) || FLUID.test(id) || id === FRAME) return { t: "s", id };
    if ((b.height ?? 1) === 0) return { t: "o", id };
    return { t: "s", id };
  };

  /** Probe outward through the open cells around the player; returns how many new cells it saw. */
  const look = async (): Promise<number> => {
    const s = await rt.body.self();
    const feet = feetOf(s);
    const near = (p: Pos) => flat(p, feet) <= LOOK_RADIUS && p.y >= feet.y - LOOK_DOWN && p.y <= feet.y + LOOK_UP;
    const queued = new Set<string>();
    let ring: Pos[] = [feet, up(feet), up(feet, 2)];
    for (const p of ring) queued.add(key(p));
    let fresh = 0;
    while (ring.length) {
      const next: Pos[] = [];
      for (let i = 0; i < ring.length; i += PROBE_BATCH) {
        const probes = await rt.body.blocks(ring.slice(i, i + PROBE_BATCH));
        for (const b of probes) {
          if (!b.loaded) continue;
          const seen = classify(b);
          const k = key(b);
          if (!known.has(k)) fresh++;
          known.set(k, seen);
          if (seen.t !== "o") continue;
          for (const n of NEIGHBOURS) {
            const p = add(b, n);
            const pk = key(p);
            if (queued.has(pk) || !near(p)) continue;
            queued.add(pk);
            next.push(p);
          }
        }
      }
      ring = next;
    }
    return fresh;
  };

  const isOpen = (p: Pos) => known.get(key(p))?.t === "o";
  /** Room to stand in the cell, on a floor that is not lava, water or the portal. */
  const standable = (p: Pos) => {
    if (!isOpen(p) || !isOpen(up(p))) return false;
    const f = known.get(key(up(p, -1)));
    return !!f && f.t === "s" && !FLUID.test(f.id ?? "") && !PORTAL.test(f.id ?? "") && f.id !== FRAME;
  };
  const cellOf = (k: string): Pos => {
    const [x, y, z] = k.split(",").map(Number);
    return { x: x!, y: y!, z: z! };
  };
  /** Stronghold blocks within two blocks of the cell: its corridors, not a cave crossing them. */
  const inStronghold = (p: Pos) => {
    for (let dx = -2; dx <= 2; dx++) for (let dy = -1; dy <= 3; dy++) for (let dz = -2; dz <= 2; dz++) {
      const id = known.get(key({ x: p.x + dx, y: p.y + dy, z: p.z + dz }))?.id;
      if (id && STRONGHOLD.test(id)) return true;
    }
    return false;
  };

  const frames = () => [...known.entries()].filter(([, v]) => v.id === FRAME).map(([k]) => cellOf(k));

  /** Where to go next: the nearest open cell at the edge of what has been seen, or a gate with unseen space past it. */
  const pickTarget = (from: Pos): { cell: Pos; gate?: Pos } | undefined => {
    let best: { cell: Pos; gate?: Pos; score: number } | undefined;
    const consider = (cell: Pos, gate: Pos | undefined, extra: number) => {
      const k = key(gate ?? cell);
      if (skip.has(k)) return;
      const score = dist(from, cell) + extra + (visited.has(coarse(cell)) ? 24 : 0) + (inStronghold(cell) ? 0 : 30);
      if (!best || score < best.score) best = { cell, gate, score };
    };
    for (const [k, v] of known) {
      const c = cellOf(k);
      if (v.t === "g") {
        // A gate is worth opening while some side of it is not seen yet; it is opened from a cell beside it.
        const sides = SIDES.map((d) => add(c, d));
        if (!sides.some((p) => !known.has(key(p)))) continue;
        const stand = [...sides, ...sides.map((p) => up(p, -1))].find(standable);
        if (stand) consider(stand, c, -4);
        continue;
      }
      if (v.t !== "o" || !standable(c)) continue;
      const edge = [...NEIGHBOURS.map((d) => add(c, d)), ...SIDES.map((d) => add(up(c), d))].some((p) => !known.has(key(p)));
      if (edge) consider(c, undefined, 0);
    }
    return best;
  };

  const holdPick = async (): Promise<void> => {
    const inv = await rt.body.inventory();
    const have = new Set([...inv.hotbar, ...inv.main].map((s) => s.id));
    const pick = PICKS.find((p) => have.has(p));
    if (pick) await holdItem(rt, pick);
  };

  /** Break the gate at `g` and the gate blocks above and below it (a door is two high, bars up to three). */
  const openGate = async (g: Pos): Promise<void> => {
    const what = shortId(known.get(key(g))?.id ?? "gate");
    await holdPick();
    for (const dy of [-1, 0, 1, 2]) {
      const c = up(g, dy);
      const [b] = await rt.body.blocks([c]);
      if (!b?.loaded || !GATE.test(b.id ?? "")) continue;
      await rt.body.lookAt(centerOf(c));
      await rt.body.breakBlock(c);
      const ok = await waitFor(ctx, async () => {
        const [n] = await rt.body.blocks([c]);
        return !!n && (n.air === true || n.id !== b.id);
      }, 8000, 50);
      if (!ok) await rt.body.stopBreaking().catch(() => undefined);
      known.delete(key(c));
    }
    gates++;
    ctx.log(`opened the ${what} at ${fmtPos(g)}`);
  };

  /** Walk to stand in `cell`; whether it got within two blocks. */
  const walkTo = async (cell: Pos): Promise<boolean> => {
    const before = await rt.body.self();
    try {
      await rt.body.pathTo({ x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 }, { reachRadius: 0.9, timeoutSeconds: 20, allowDig: false, allowPillar: false, allowSwim: false });
    } catch {
      return false;
    }
    await waitNavigation(rt, ctx, 40_000).catch((err) => {
      if (err instanceof JobFailure && /stopped for safety/.test(err.message)) throw err;
    });
    await rt.body.navStop().catch(() => undefined);
    const s = await rt.body.self();
    walked += Math.round(flat(before, s));
    return dist(feetOf(s), cell) <= 2;
  };

  /** The portal room is in sight: go and stand beside the stairs up to its platform, off the portal. */
  const finish = async (): Promise<string> => {
    let fs = frames();
    for (let tries = 0; tries < 3; tries++) {
      fs = frames();
      const c = { x: fs.reduce((t, f) => t + f.x, 0) / fs.length, y: Math.min(...fs.map((f) => f.y)), z: fs.reduce((t, f) => t + f.z, 0) / fs.length };
      const stairs = [...known.entries()].filter(([, v]) => STAIRS.test(v.id ?? "")).map(([k]) => cellOf(k)).filter((s) => flat(s, c) <= 9 && s.y <= c.y);
      const stands: Pos[] = [];
      for (const s of stairs) for (const d of SIDES) {
        const p = add(s, d);
        if (p.y === s.y && standable(p) && flat(p, c) >= 3 && !skip.has(key(p))) stands.push(p);
      }
      const here = feetOf(await rt.body.self());
      const centre = `${Math.round(c.x)} ${c.y} ${Math.round(c.z)}`;
      if (stands.length) {
        // On the room's floor first (beside the bottom of the stairs), not up on the platform by the portal.
        const onPlatform = (p: Pos) => (p.y >= c.y ? 1 : 0);
        stands.sort((a, b) => onPlatform(a) - onPlatform(b) || flat(a, c) - flat(b, c) || dist(a, here) - dist(b, here));
        const stand = stands[0]!;
        if (await walkTo(stand)) {
          save();
          const s = feetOf(await rt.body.self());
          return `found the end portal room: ${fs.length} portal frames around ${centre}; standing beside the stairs of its platform at ${fmtPos(s)}, off the portal. ${tally()}`;
        }
        skip.add(key(stand));
        continue;
      }
      // The stairs are not in sight yet: closer to the platform, on the room's floor, and look again.
      const floor = [...known.keys()].map(cellOf).filter((p) => standable(p) && p.y < c.y && flat(p, c) >= 3 && !skip.has(key(p)));
      floor.sort((a, b) => flat(a, c) - flat(b, c));
      const nearer = floor[0];
      if (!nearer || !(await walkTo(nearer))) {
        if (nearer) skip.add(key(nearer));
        break;
      }
      await look();
    }
    save();
    const s = feetOf(await rt.body.self());
    return `found the end portal room: ${fs.length} portal frames in sight; no stairs of its platform seen from ${fmtPos(s)} (stay off the portal's black blocks and walk to its stairs by hand). ${tally()}`;
  };

  for (;;) {
    ctx.checkpoint();
    if (Date.now() > deadline) {
      save();
      throw new JobFailure(`time limit reached with no portal room in sight: ${tally()}. Run explore_stronghold again: it goes on away from where it has been.`);
    }
    await guard.check();
    await vitals(rt, minHealth);
    const s = await rt.body.self();
    const feet = feetOf(s);
    visited.add(coarse(feet));
    ctx.progress(`exploring the stronghold at ${fmtPos(feet)}: ${tally()}`);
    await look();
    stops++;
    if (frames().length) return finish();
    const target = pickTarget(feet);
    if (!target) {
      save();
      throw new JobFailure(`no corridor left to follow and no portal room in sight: ${tally()}. The rest of the stronghold is past a wall: dig toward the parts not walked yet (dig_tunnel), then run explore_stronghold again.`);
    }
    if (stops % 5 === 0) save();
    if (target.gate) {
      if (!(await walkTo(target.cell))) {
        skip.add(key(target.gate));
        continue;
      }
      await openGate(target.gate);
      skip.add(key(target.gate));
      continue;
    }
    // Reached or not, not this cell again: from there the look has seen what it can.
    await walkTo(target.cell);
    skip.add(key(target.cell));
  }
}
