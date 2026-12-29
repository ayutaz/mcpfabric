/**
 * Releases held movement keys before the player walks off a drop.
 *
 * `set_movement` holds keys until they are changed, with no look at the ground ahead. On 12-12 a model held
 * "forward" twice to get out of a spot the walker could not leave: once the player fell 10 blocks next to a creeper,
 * once 29 blocks to its death. While movement keys are held (not sneaking, which already stops at edges), the guard
 * polls the player and the ground up to two blocks ahead along the way it moves, and releases the keys when that
 * ground has no floor within FALL_BLOCKS below the feet (water counts as a floor).
 *
 * Sneaking is let go only once the player has stopped: a sneaking walk keeps its speed while the edge holds the player
 * back, and with sneak and the walking keys let go in the same tick that speed slides the player on off the edge. On
 * 12-29 (C1 14:43) a script crept to the east edge of the End's arrival platform, ran into its time limit, and the
 * clean-up's control.stop let go of both at once: the player slid 0.14 blocks on, off the obsidian, into the void.
 */

type Call = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

const MOVE_KEYS = ["forward", "back", "left", "right"] as const;
const POLL_MS = 100;
/** A floor this many blocks below the feet or nearer is safe (fall damage starts past 3). */
const FALL_BLOCKS = 4;
const AHEAD = [0.7, 1.4, 2.1];
/** After the walking keys are let go, sneak stays held this long (8 ticks at 20 per second) so the player stops first. */
export const SNEAK_SETTLE_MS = 400;

interface State {
  x: number;
  y: number;
  z: number;
  yaw: number;
  onGround?: boolean;
  inWater?: boolean;
  dimension?: string;
}

interface Probe {
  loaded: boolean;
  id?: string;
  air?: boolean;
  height?: number;
}

export class EdgeGuard {
  private keys: Record<string, boolean> = {};
  private timer: ReturnType<typeof setInterval> | undefined;
  private busy = false;
  /** The dimension the keys were first held in; a portal crossing releases them. */
  private dim: string | undefined;
  /** What the guard did last (for the next status read), or undefined. */
  lastStop: string | undefined;
  /** When a walking key was last seen held (ms), for how long sneak must stay held after it. */
  private movedAt = 0;

  constructor(
    private readonly call: Call,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  /** Called after control.setInput succeeded with these params. */
  onSetInput(params: Record<string, unknown>): void {
    if (MOVE_KEYS.some((k) => this.keys[k])) this.movedAt = Date.now();
    for (const k of [...MOVE_KEYS, "sneak", "jump"]) if (typeof params[k] === "boolean") this.keys[k] = params[k] as boolean;
    this.sync();
  }

  /** Called after control.stop: every key released. */
  onStop(): void {
    if (MOVE_KEYS.some((k) => this.keys[k])) this.movedAt = Date.now();
    this.keys = {};
    this.sync();
  }

  /**
   * Called before control.setInput or control.stop is sent. When it lets go of sneak and leaves no walking key held,
   * let go of the walking keys first and keep sneaking until the player has stopped (SNEAK_SETTLE_MS after the last
   * walking key was held).
   */
  async beforeSend(method: string, params: Record<string, unknown>): Promise<void> {
    if (!this.keys.sneak) return;
    if (method === "control.setInput") {
      if (params.sneak !== false) return;
      if (MOVE_KEYS.some((k) => (typeof params[k] === "boolean" ? params[k] : this.keys[k]))) return; // walks on: watched as usual
    } else if (method !== "control.stop") {
      return;
    }
    if (MOVE_KEYS.some((k) => this.keys[k])) {
      this.movedAt = Date.now();
      await this.call("control.setInput", { forward: false, back: false, left: false, right: false, sprint: false });
    }
    const wait = this.movedAt + SNEAK_SETTLE_MS - Date.now();
    if (wait > 0) await this.sleep(wait);
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private moving(): boolean {
    return MOVE_KEYS.some((k) => this.keys[k]) && !this.keys.sneak;
  }

  /** Keys that a portal crossing lets go of are held: walking (sneaking too) or jump. */
  private held(): boolean {
    return MOVE_KEYS.some((k) => this.keys[k]) || !!this.keys.jump;
  }

  private sync(): void {
    if (this.held() && !this.timer) {
      this.dim = undefined;
      this.timer = setInterval(() => void this.tick(), POLL_MS);
      this.timer.unref?.();
    } else if (!this.held()) {
      this.close();
    }
  }

  /** One look ahead; public for tests. */
  async tick(): Promise<void> {
    if (this.busy || !this.held()) return;
    this.busy = true;
    try {
      const s = (await this.call("player.getState")) as State;
      // Through a portal with "forward" still held: the new side is not loaded yet when the player arrives, so the
      // look ahead below sees nothing, and the walk went on off the ledge by the Nether portal into the lava 12 blocks
      // under it (D1 12-13, 12-14 and 12-17, D4 12-18 05:16, all at 143-156 27 -6). Stop on arrival, sneaking or not
      // (the End's arrival platform is 5 by 5 over the void); sneak itself stays held.
      if (s.dimension && this.dim && s.dimension !== this.dim) {
        await this.call("control.setInput", { forward: false, back: false, left: false, right: false, sprint: false, jump: false });
        this.keys = { ...(this.keys.sneak ? { sneak: true } : {}) };
        this.close();
        this.lastStop = `released the movement keys on arriving in ${s.dimension.replace(/^minecraft:/, "")} at ${Math.floor(s.x)} ${Math.floor(s.y)} ${Math.floor(s.z)}: look round before walking on`;
        return;
      }
      this.dim ??= s.dimension;
      if (!this.moving() || !s.onGround || s.inWater) return;
      const dir = this.direction(s.yaw);
      if (!dir) return;
      const feetY = Math.floor(s.y + 0.01);
      const columns = AHEAD.map((d) => ({ x: Math.floor(s.x + dir.x * d), z: Math.floor(s.z + dir.z * d) }));
      const positions = columns.flatMap((c) => Array.from({ length: FALL_BLOCKS + 1 }, (_, k) => ({ x: c.x, y: feetY - k, z: c.z })));
      const { blocks } = (await this.call("perception.blocks", { positions })) as { blocks: Probe[] };
      for (let i = 0; i < columns.length; i++) {
        const col = blocks.slice(i * (FALL_BLOCKS + 1), (i + 1) * (FALL_BLOCKS + 1));
        if (col.some((b) => !b.loaded)) return;
        // A block at the feet' level ahead is a wall or a step up: nothing to fall from there.
        if (solid(col[0]!)) return;
        if (!col.slice(1).some((b) => solid(b) || /water/.test(b.id ?? ""))) {
          await this.call("control.setInput", { forward: false, back: false, left: false, right: false, sprint: false });
          this.keys = {};
          this.close();
          this.lastStop = `released the movement keys at ${Math.floor(s.x)} ${feetY} ${Math.floor(s.z)}: a drop of more than ${FALL_BLOCKS - 1} blocks ahead at ${columns[i]!.x} ${columns[i]!.z}`;
          return;
        }
      }
    } catch {
      // the game is busy or gone: look again next time
    } finally {
      this.busy = false;
    }
  }

  /** Unit vector of the held keys on the ground (yaw 0 faces +z; left is +x then). */
  private direction(yaw: number): { x: number; z: number } | undefined {
    const r = (yaw * Math.PI) / 180;
    const f = (this.keys.forward ? 1 : 0) - (this.keys.back ? 1 : 0);
    const l = (this.keys.left ? 1 : 0) - (this.keys.right ? 1 : 0);
    const x = f * -Math.sin(r) + l * Math.cos(r);
    const z = f * Math.cos(r) + l * Math.sin(r);
    const n = Math.hypot(x, z);
    return n < 1e-6 ? undefined : { x: x / n, z: z / n };
  }
}

function solid(b: Probe): boolean {
  return b.loaded && !b.air && (b.height ?? 1) > 0 && !/water|lava/.test(b.id ?? "");
}
