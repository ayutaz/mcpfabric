/**
 * The perched dragon's geometry, shared by bed_bomb (end.ts) and a fight hold on the dragon (skills.ts).
 */
import type { Pos } from "./format.js";

/** The perched dragon's head: this far out from its middle (EnderDragon.aiStep's head part). */
export const HEAD_OUT = 6.5;
/** A dragon within this many blocks of the fountain's axis, near the perch height and still, has perched. */
export const PERCH_NEAR = 3;
/**
 * The sitting dragon's flame: a breath cloud of radius 5, 2.5 beyond its head, 6 a second through any armour, covers
 * 4 to 14 out from the fountain toward the player it faces (it turns to face the nearest one).
 */
export const FLAME_REACH = 14;
/**
 * Where to wait out of the flame, out from the fountain. BB1 (12-29) died to it twice waiting at the bed spot 10.5 out;
 * from here a dash in sets a bed off, or strikes the head, in the 3 s between the landing (or a flame's end) and the
 * next flame.
 */
export const SAFE_OUT = 16.5;

/**
 * The head among the dragon's parts (perception lists them as entities of the dragon's type with no health): the
 * head and the neck stand 6.5 and 5.5 blocks out from its middle on one bearing, a block apart; the tail's parts are
 * two apart, the wings 4.5 out to the sides.
 */
export function dragonHead(drag: Pos, parts: Pos[]): Pos | undefined {
  const out = parts.map((p) => ({ p, d: Math.hypot(p.x - drag.x, p.z - drag.z) })).filter((o) => o.d >= 4.5 && o.d <= 8.5);
  for (const a of out) {
    for (const b of out) {
      if (a === b || a.d <= b.d) continue;
      const gap = Math.hypot(a.p.x - b.p.x, a.p.z - b.p.z);
      const dot = ((a.p.x - drag.x) * (b.p.x - drag.x) + (a.p.z - drag.z) * (b.p.z - drag.z)) / (a.d * b.d);
      if (gap >= 0.5 && gap <= 1.5 && dot > 0.95) return a.p;
    }
  }
  return undefined;
}

/** The point `r` out from the fountain's axis (0.5 0.5) on the bearing of `from` (east when `from` is on the axis). */
export function outFromFountain(from: { x: number; z: number }, r: number, y: number): Pos {
  const dx = from.x - 0.5;
  const dz = from.z - 0.5;
  const d = Math.hypot(dx, dz);
  const [ux, uz] = d < 0.5 ? [1, 0] : [dx / d, dz / d];
  return { x: 0.5 + ux * r, y, z: 0.5 + uz * r };
}
