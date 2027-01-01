/**
 * Danger checks for long waits (a script's `mc.sleep`, a tool blocking on a job): polled every
 * {@link WAKE_POLL_MS} while waiting, they report the first sign of danger so the wait ends early
 * and the model can react instead of sleeping through an attack. Used only when the mod's
 * `reflexes` are on.
 */

/** What a check reads: the fields of `player.getState` it needs. */
export interface DangerState {
  health?: number;
  maxHealth?: number;
  air?: number;
  maxAir?: number;
}

export type DangerReason = "dead" | "damaged" | "low_air";

export interface Danger {
  reason: DangerReason;
  health: number;
  /** Health at the previous poll, for "damaged". */
  was?: number;
}

/** How often a watched wait polls. */
export const WAKE_POLL_MS = 500;

/**
 * A stateful check over successive states: death, any health loss since the last poll (unless
 * `ignoreDamage`, e.g. during a fight, where damage is expected), or air below a third.
 */
export function dangerCheck(
  read: () => Promise<DangerState | undefined>,
  opts: { ignoreDamage?: boolean } = {},
): () => Promise<Danger | undefined> {
  let last: number | undefined;
  return async () => {
    const s = await read();
    if (!s || typeof s.health !== "number") return undefined;
    if (s.health <= 0) return { reason: "dead", health: s.health };
    const prev = last;
    last = s.health;
    if (!opts.ignoreDamage && prev !== undefined && s.health < prev) return { reason: "damaged", health: s.health, was: prev };
    if (typeof s.air === "number" && typeof s.maxAir === "number" && s.maxAir > 0 && s.air < s.maxAir / 3) {
      return { reason: "low_air", health: s.health };
    }
    return undefined;
  };
}

export function formatDanger(d: Danger): string {
  if (d.reason === "dead") return "dead";
  if (d.reason === "damaged") return `damaged (health ${fmt(d.was!)} → ${fmt(d.health)})`;
  return `low_air (health ${fmt(d.health)})`;
}

const fmt = (n: number) => String(Math.round(n * 10) / 10);

/** Food the use key eats (chorus fruit left out: it takes the player away, out of a cloud too). */
const FOOD = /^minecraft:(cooked_[a-z_]+|beef|porkchop|mutton|chicken|rabbit|cod|salmon|tropical_fish|bread|apple|golden_apple|enchanted_golden_apple|golden_carrot|carrot|potato|baked_potato|poisonous_potato|melon_slice|sweet_berries|glow_berries|beetroot|cookie|pumpkin_pie|dried_kelp|mushroom_stew|rabbit_stew|beetroot_soup|suspicious_stew|honey_bottle|rotten_flesh|spider_eye)$/;

interface BreathBridge {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

/**
 * Why the use key should not eat now: food in hand, in the End, inside a breath cloud (its box: `radius` round its
 * middle, 0.5 high from its y). Eating holds the player there 1.6 s; WB3 (2027-01-02 03:23) ate three times standing
 * in one from health 13 and died. Undefined when eating is fine (or the check cannot be made).
 */
export async function eatInBreath(bridge: BreathBridge): Promise<string | undefined> {
  try {
    const s = await bridge.call<{ x: number; y: number; z: number; dimension?: string; selectedSlot?: number }>("player.getState");
    if (!s || !/the_end$/.test(s.dimension ?? "")) return undefined;
    const inv = await bridge.call<{ selectedSlot: number; hotbar: { slot: number; id: string }[] }>("player.getInventory");
    const held = inv?.hotbar?.find((i) => i.slot === (inv.selectedSlot ?? s.selectedSlot));
    if (!held || !FOOD.test(held.id)) return undefined;
    const r = await bridge.call<{ entities: { type: string; x: number; y: number; z: number; radius?: number }[] }>("perception.entities", { radius: 16, kinds: ["object"] });
    const c = (r?.entities ?? []).find((e) => /area_effect_cloud$/.test(e.type) && Math.hypot(e.x - s.x, e.z - s.z) <= (e.radius ?? 3) + 0.6 && e.y < s.y + 1.8 && e.y + 0.5 > s.y + 0.01);
    if (!c) return undefined;
    return `not eating in the dragon's breath (a cloud of radius ${(c.radius ?? 3).toFixed(1)} at ${Math.floor(c.x)} ${Math.floor(c.y)} ${Math.floor(c.z)}; eating holds you in it 1.6 s): get out of it first, past the radius it grows to (7), then eat`;
  } catch {
    return undefined;
  }
}
