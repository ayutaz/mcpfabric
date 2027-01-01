/**
 * The Nether trail: the spots the player has stood on in the Nether, kept across sessions, and a route along them.
 *
 * travel_to plans its legs straight at the target from the player's own height. In the Nether that height can be the
 * wrong one: a3-dragon@E2 (2027-01-01 03:42) chased an enderman up to y 111 in a warped forest 300 blocks from the
 * portal, and travel_to the portal tunnelled through the netherrack at that height at 0.25 blocks a second for 17
 * minutes, to stop 48 blocks above the portal; the walk out to the forest had taken 103 s. The way the player came is
 * ground it has walked on, so the walk back follows it.
 */
import type { KeyValue } from "./db.js";
import type { Pos } from "./format.js";

export const TRAIL_KEY = "nether_trail";
/** A spot is kept once the player stands this far from the last one kept. */
const SPACING = 4;
/** The most spots kept (the oldest go first): about 6000 blocks of walking. */
const CAP = 1500;
/** Spots kept one after the other this close are one walk (farther: a pearl, a fall, a death between them). */
const LINK = 20;
/** Spots of different walks this close (and this little apart in height) join them. */
const CROSS = 4;
const CROSS_Y = 2;
/** How far from the player, and from the target, the trail may start and end. */
const START_R = 10;
const END_R = 12;
const NEAR_Y = 6;
/** A route along the trail longer than this many times the straight distance (plus a little) is not taken. */
const DETOUR = 4;

export type TrailPoint = [number, number, number];

interface Spot {
  x: number;
  y: number;
  z: number;
  dimension?: string;
  onGround?: boolean;
  inWater?: boolean;
}

const d3 = (a: Pos, b: Pos) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const dh = (a: Pos, b: Pos) => Math.hypot(a.x - b.x, a.z - b.z);
const toPos = (p: TrailPoint): Pos => ({ x: p[0], y: p[1], z: p[2] });

/** Adds where the player stands to `points` when it is a new spot on the Nether's ground; true when added. */
export function noteTrail(points: TrailPoint[], s: Spot): boolean {
  if (!/the_nether$/.test(s.dimension ?? "") || s.onGround === false || s.inWater) return false;
  const here: TrailPoint = [Math.floor(s.x) + 0.5, Math.floor(s.y), Math.floor(s.z) + 0.5];
  const last = points[points.length - 1];
  if (last && d3(toPos(last), toPos(here)) < SPACING) return false;
  points.push(here);
  if (points.length > CAP) points.splice(0, points.length - CAP);
  return true;
}

/** The trail kept for a world, and a writer that keeps it up to date as the player walks. */
export class NetherTrail {
  private cache?: { world: string; points: TrailPoint[] };

  constructor(private readonly kv: () => KeyValue) {}

  points(world: string): TrailPoint[] {
    if (this.cache?.world !== world) this.cache = { world, points: this.kv().get<TrailPoint[]>(world, TRAIL_KEY) ?? [] };
    return this.cache.points;
  }

  note(world: string, s: Spot): void {
    if (!/the_nether$/.test(s.dimension ?? "")) return;
    const points = this.points(world);
    if (noteTrail(points, s)) this.kv().set(world, TRAIL_KEY, points);
  }
}

/**
 * The way along the trail from near `from` to near `to`, as the spots to walk through in order; undefined when the
 * trail passes near neither or does not join them, or goes far round.
 */
export function trailRoute(points: TrailPoint[], from: Pos, to: Pos): Pos[] | undefined {
  const n = points.length;
  if (n < 2) return undefined;
  const nodes = points.map(toPos);
  const near = (p: Pos, q: Pos, r: number) => dh(p, q) <= r && Math.abs(p.y - q.y) <= NEAR_Y;
  const ends = nodes.map((p, i) => (near(p, to, END_R) ? i : -1)).filter((i) => i >= 0);
  if (!ends.length) return undefined;
  const links: number[][] = nodes.map(() => []);
  const join = (a: number, b: number) => {
    links[a]!.push(b);
    links[b]!.push(a);
  };
  for (let i = 0; i + 1 < n; i++) if (d3(nodes[i]!, nodes[i + 1]!) <= LINK) join(i, i + 1);
  // Crossings: a grid of CROSS-block cells, each spot checked against the cells around it.
  const grid = new Map<string, number[]>();
  const cell = (p: Pos) => [Math.floor(p.x / CROSS), Math.floor(p.z / CROSS)] as const;
  nodes.forEach((p, i) => {
    const [cx, cz] = cell(p);
    const k = `${cx},${cz}`;
    const list = grid.get(k) ?? [];
    for (const dx of [-1, 0, 1]) {
      for (const dz of [-1, 0, 1]) {
        for (const j of grid.get(`${cx + dx},${cz + dz}`) ?? []) {
          if (j !== i - 1 && dh(nodes[j]!, p) <= CROSS && Math.abs(nodes[j]!.y - p.y) <= CROSS_Y) join(i, j);
        }
      }
    }
    list.push(i);
    grid.set(k, list);
  });
  // Dijkstra from every spot near the player (it walks to the first one), to the best spot near the target.
  const dist = new Array<number>(n).fill(Infinity);
  const prev = new Array<number>(n).fill(-1);
  const done = new Array<boolean>(n).fill(false);
  for (let i = 0; i < n; i++) if (near(nodes[i]!, from, START_R)) dist[i] = d3(nodes[i]!, from);
  for (;;) {
    let u = -1;
    for (let i = 0; i < n; i++) if (!done[i] && dist[i]! < Infinity && (u < 0 || dist[i]! < dist[u]!)) u = i;
    if (u < 0) break;
    done[u] = true;
    for (const v of links[u]!) {
      const alt = dist[u]! + d3(nodes[u]!, nodes[v]!);
      if (alt < dist[v]!) {
        dist[v] = alt;
        prev[v] = u;
      }
    }
  }
  let best = -1;
  let bestCost = Infinity;
  for (const i of ends) {
    const cost = dist[i]! + d3(nodes[i]!, to);
    if (cost < bestCost) {
      best = i;
      bestCost = cost;
    }
  }
  if (best < 0 || bestCost > DETOUR * d3(from, to) + 48) return undefined;
  const route: Pos[] = [];
  for (let i = best; i >= 0; i = prev[i]!) route.unshift(nodes[i]!);
  return route;
}

/** The player strays off the route once it is farther than this from every spot still ahead. */
const OFF_TRAIL = 16;
/**
 * Off the route by up to this much, travel walks back onto it (a few times) rather than leaving it for good: E3 and
 * SPE1 (2027-01-01) left it 60 s into a 300-block walk back to the portal, at 143 76 -185, some 30 blocks from it, and
 * walked straight on through the ridges: 2 minutes for 6 blocks in E3, "no route" in SPE1.
 */
export const REJOIN_TRAIL = 40;
/** Each leg along the route goes this far along it (and no farther from the player in a straight line). */
const LEG = 24;

/** Length of a route walked spot to spot. */
export function routeLength(route: Pos[]): number {
  let len = 0;
  for (let i = 1; i < route.length; i++) len += d3(route[i - 1]!, route[i]!);
  return len;
}

/**
 * The next leg along `route` for the player at `self`, from spot `from` on: `at` is the spot it is nearest, `pos` the
 * spot to walk to (none once at the last spot). Undefined when the player is off the route.
 */
export function trailLeg(route: Pos[], self: Pos, from: number, off = OFF_TRAIL): { at: number; pos?: Pos } | undefined {
  let at = -1;
  for (let i = Math.max(0, from); i < route.length; i++) if (at < 0 || d3(route[i]!, self) < d3(route[at]!, self)) at = i;
  if (at < 0 || d3(route[at]!, self) > off) return undefined;
  if (at === route.length - 1) return { at };
  let k = at + 1;
  let along = d3(route[at]!, route[k]!);
  while (k + 1 < route.length && along + d3(route[k]!, route[k + 1]!) <= LEG && dh(route[k + 1]!, self) <= LEG) {
    along += d3(route[k]!, route[k + 1]!);
    k++;
  }
  return { at, pos: route[k]! };
}
