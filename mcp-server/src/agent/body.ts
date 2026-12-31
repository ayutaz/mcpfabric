/**
 * Typed access to the in-game bridge for the agent runtime: the "body" the runtime drives. Each
 * method maps to one bridge RPC; the shapes mirror the Java handlers in the mod.
 */
import type { Pos } from "./format.js";

/** The subset of `BridgeClient` the runtime needs (a fake implements it in tests). */
export interface Bridge {
  call<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
}

export interface SessionInfo {
  /** Stable id of the world / server, used to key all memory. */
  worldId: string;
  kind: "singleplayer" | "multiplayer" | "server";
  name: string;
  player?: string;
  dimension?: string;
}

export interface SelfState extends Pos {
  yaw: number;
  pitch: number;
  health: number;
  maxHealth: number;
  food: number;
  dimension: string;
  gameMode: string;
  onGround: boolean;
  inWater: boolean;
  selectedSlot: number;
  /** Lying in a bed (absent from older mods). */
  sleeping?: boolean;
  /** What a client reflex is doing ("shelter_hold", "survival_flee", ...), null when none acts. */
  reflex?: string | null;
  /** How the last shelter reflex ended ("clear", "no_site", ...). */
  reflexShelterResult?: string | null;
}

export interface InvItem {
  slot: number;
  id: string;
  count: number;
  name?: string;
  damage?: number;
  maxDamage?: number;
}

export interface Inventory {
  selectedSlot: number;
  hotbar: InvItem[];
  main: InvItem[];
}

export interface ScanPoi extends Pos {
  id: string;
  /** The block entity holds items (chest, barrel, furnace, modded machine...). */
  container?: boolean;
}

export interface ScanResult {
  dimension: string;
  player: Pos;
  radius: number;
  chunks: { cx: number; cz: number; y?: number; biome?: string; counts?: Record<string, number> }[];
  pois: ScanPoi[];
  found?: (Pos & { id: string; exposed?: boolean })[];
  truncated?: boolean;
  /**
   * The mod's `visionLineOfSight` is on: ore counts, `found` and `pois` only hold blocks the player can see
   * (within `sightRange`). A block missing from the scan may still be there, out of sight.
   */
  lineOfSight?: boolean;
  sightRange?: number;
}

export interface BlockProbe extends Pos {
  loaded: boolean;
  id?: string;
  /** The id with all its properties, e.g. `minecraft:oak_stairs[facing=east,half=bottom,...]`. */
  state?: string;
  air?: boolean;
  /** Top of the collision box: 0 when it can be walked through, above 1 for fences and walls. */
  height?: number;
  climbable?: boolean;
  requiresTool?: boolean;
  hardness?: number;
  /** Best hotbar slot (0-8) to mine this block with, when requested. */
  bestSlot?: number;
  /** Whether the best hotbar tool (or bare hand) actually gets drops from this block. */
  canHarvest?: boolean;
}

export interface NearbyEntity extends Pos {
  uuid: string;
  type: string;
  kind: "item" | "player" | "hostile" | "passive" | "object" | "other";
  distance: number;
  /** Horizontal motion of a thrown eye of ender (blocks per tick). */
  vx?: number;
  vz?: number;
  health?: number;
  /** An area effect cloud's radius (the dragon's breath on the ground). */
  radius?: number;
  item?: { id: string; count: number };
}

export interface NavStatus {
  active: boolean;
  state: string;
  target?: Pos;
  remainingNodes?: number;
  /** Kind of the current step: walk, jump, fall, swim, climb, pillar, dig or door. */
  move?: string;
  distance?: number;
}

/** What the walker may do on the way; the bridge allows all three by default. */
export interface NavMoves {
  allowDig?: boolean;
  allowPillar?: boolean;
  allowSwim?: boolean;
}

export interface SlotItem {
  slot: number;
  id: string;
  count: number;
}

export interface ContainerState {
  open: boolean;
  containerId: number;
  type?: string;
  title?: string;
  /** Number of menu slots that belong to the container (not the player inventory). */
  size: number;
  slots: SlotItem[];
}

export interface Recipe {
  /** Opaque reference for `craft.place` (only meaningful while the session lasts). */
  ref: string;
  /** The player has unlocked it, so the recipe book can place it. */
  known: boolean;
  type: string;
  result: { id: string; count: number };
  /** One entry per filled slot, each listing the item ids accepted there. */
  ingredients: string[][];
  width?: number;
  height?: number;
  station?: string;
}

export interface PlaceAtResult {
  /**
   * The click's InteractionResult as the game prints it (1.21.2+: "Success[...]", "Consume[...]"; older:
   * "SUCCESS", "CONSUME"), or NO_SUPPORT, OUT_OF_REACH, OCCUPIED, CANNOT_PLACE, NO_CLICK_GIVES_THAT_STATE.
   * Compare case-insensitively.
   */
  result: string;
  /** null on a remote server (only the prediction is known). */
  placed: boolean | null;
  matches?: boolean | null;
  predicted?: string;
  serverState?: string;
  reachable?: string[];
  note?: string;
}

export class Body {
  /** Told every state read (the runtime keeps the Nether trail from them); must not throw. */
  onSelf?: (s: SelfState) => void;

  constructor(private readonly bridge: Bridge) {}

  session(): Promise<SessionInfo> {
    return this.bridge.call("session.info");
  }

  async self(): Promise<SelfState> {
    const s = await this.bridge.call<SelfState>("player.getState");
    try {
      this.onSelf?.(s);
    } catch {
      // the trail is a help, never a reason for a state read to fail
    }
    return s;
  }

  inventory(): Promise<Inventory> {
    return this.bridge.call("player.getInventory");
  }

  /** Start the client's shelter reflex here (dig three blocks down, seal the top): result "armed", "running", "off" or "dead". */
  shelter(): Promise<{ result: string }> {
    return this.bridge.call("control.shelter", {});
  }

  /** End the client's shelter reflex at once (the hole stays): result "ended" or "idle". */
  shelterEnd(): Promise<{ result: string }> {
    return this.bridge.call("control.shelterEnd", {});
  }

  /** What is worn and held: mainHand, offHand, helmet, chest, legs, boots (each `{ empty: true }` or `{ id, count }`). */
  equipment(): Promise<unknown> {
    return this.bridge.call("player.getEquipment");
  }

  /** Item id → total count over hotbar and main inventory. */
  async itemCounts(): Promise<Record<string, number>> {
    const inv = await this.inventory();
    const counts: Record<string, number> = {};
    for (const it of [...inv.hotbar, ...inv.main]) counts[it.id] = (counts[it.id] ?? 0) + it.count;
    return counts;
  }

  scan(opts: { radius?: number; find?: string[]; findLimit?: number } = {}): Promise<ScanResult> {
    return this.bridge.call("perception.scan", opts);
  }

  /** Directions of the spawners in the rendered chunks (yaw in 15-degree steps; no positions, no distances). */
  spawnerBearings(): Promise<{ spawners: { yaw: number; vertical: "above" | "level" | "below" }[]; renderDistance: number }> {
    return this.bridge.call("perception.spawnerBearings", {});
  }

  async blocks(positions: Pos[], opts: { tool?: boolean } = {}): Promise<BlockProbe[]> {
    const r = await this.bridge.call<{ blocks: BlockProbe[] }>("perception.blocks", { positions, ...opts });
    return r.blocks;
  }

  /** Entities around the player, nearest first; `kinds` filters (item, hostile, passive, player). */
  async entities(radius: number, kinds: NearbyEntity["kind"][] = []): Promise<NearbyEntity[]> {
    const r = await this.bridge.call<{ entities: NearbyEntity[] }>("perception.entities", { radius, kinds });
    return r.entities;
  }

  /** Attack an entity; ok is false when it was out of reach and nothing was sent. */
  /** `part`: the part of a many-part mob the hit landed on (the ender dragon: head, neck, body, wings, tail). */
  attack(uuid: string): Promise<{ ok?: boolean; part?: string }> {
    return this.bridge.call("interact.attackEntity", { uuid });
  }

  pathTo(
    target: Pos,
    opts: { reachRadius?: number; sprint?: boolean; timeoutSeconds?: number } & NavMoves = {},
  ): Promise<{ pathLength: number; moves?: Record<string, number> }> {
    return this.bridge.call("nav.pathTo", { ...target, ...opts });
  }

  navStatus(): Promise<NavStatus> {
    return this.bridge.call("nav.status");
  }

  navStop(): Promise<unknown> {
    return this.bridge.call("nav.stop");
  }

  lookAt(p: Pos): Promise<unknown> {
    return this.bridge.call("control.lookAt", { ...p });
  }

  /** Hold movement keys (released by {@link stopMovement}). */
  setMovement(keys: { forward?: boolean; back?: boolean; left?: boolean; right?: boolean; jump?: boolean; sneak?: boolean; sprint?: boolean }): Promise<unknown> {
    return this.bridge.call("control.setInput", { ...keys });
  }

  stopMovement(): Promise<unknown> {
    return this.bridge.call("control.stop", {});
  }

  /** Right-click with the held item: the block or entity under the crosshair first. */
  useItem(): Promise<{ target?: string; result?: string }> {
    return this.bridge.call("interact.useItem", {});
  }

  /** Recent game events from the mod's ring buffer, newer than `sinceId` when given. */
  events(opts: { sinceId?: number; types?: string[]; limit?: number } = {}): Promise<{ events: { id: number; type: string; data?: Record<string, unknown> }[]; lastId: number }> {
    return this.bridge.call("events.getRecent", { limit: opts.limit ?? 50, ...(opts.types ? { types: opts.types } : {}), ...(opts.sinceId !== undefined ? { sinceId: opts.sinceId } : {}) });
  }

  /**
   * `allowDrop`: break the block under the feet even with open space under it (the mod refuses that by default); a
   * fall that would kill is refused all the same.
   */
  breakBlock(p: Pos, opts: { allowDrop?: boolean } = {}): Promise<unknown> {
    return this.bridge.call("interact.breakBlock", { ...p, mode: "survival", ...(opts.allowDrop ? { allowDrop: true } : {}) });
  }

  stopBreaking(): Promise<unknown> {
    return this.bridge.call("interact.stopBreaking");
  }

  placeBlock(against: Pos, face: "up" | "down" | "north" | "south" | "east" | "west"): Promise<unknown> {
    return this.bridge.call("interact.placeBlock", { x: against.x, y: against.y, z: against.z, face });
  }

  /** Place the held block into `target` so that it gets the properties in `state`; the bridge picks the click. */
  placeAt(target: Pos, state: string): Promise<PlaceAtResult> {
    return this.bridge.call("interact.placeAt", { x: target.x, y: target.y, z: target.z, state });
  }

  /** Server-side block write (needs enableWorldWrite); answers with the block read back. */
  setBlock(p: Pos, blockId: string, dimension?: string): Promise<{ success: boolean; state?: string; output?: string[] }> {
    return this.bridge.call("world.setBlock", { x: p.x, y: p.y, z: p.z, blockId, ...(dimension ? { dimension } : {}) });
  }

  /** Hold the use key (eat, draw a bow) until {@link stopUsing}. */
  startUsing(): Promise<unknown> {
    return this.bridge.call("control.startUsing", {});
  }

  stopUsing(): Promise<unknown> {
    return this.bridge.call("control.stopUsing", {});
  }

  selectHotbar(slot: number): Promise<unknown> {
    return this.bridge.call("inventory.selectHotbar", { slot });
  }

  /** Throw a player-inventory slot (0-8 hotbar, 9-35 main) on the ground, the whole stack by default. */
  dropSlot(slot: number, wholeStack = true): Promise<unknown> {
    return this.bridge.call("inventory.dropSlot", { slot, wholeStack });
  }

  /** Swap two player-inventory slots (0-8 hotbar, 9-35 main). */
  swapSlots(slotA: number, slotB: number): Promise<unknown> {
    return this.bridge.call("inventory.swapSlots", { slotA, slotB });
  }

  containerOpen(p: Pos): Promise<unknown> {
    return this.bridge.call("container.open", { ...p });
  }

  containerState(): Promise<ContainerState> {
    return this.bridge.call("container.state");
  }

  containerClick(slot: number, mode: "pickup" | "quick_move" | "throw", button = 0): Promise<unknown> {
    return this.bridge.call("container.click", { slot, mode, button });
  }

  containerTransfer(direction: "take" | "put", item?: string, count?: number): Promise<{ moved: Record<string, number> }> {
    return this.bridge.call("container.transfer", { direction, item, count });
  }

  containerClose(): Promise<unknown> {
    return this.bridge.call("container.close");
  }

  async recipes(items: string[], includeUnknown = true): Promise<Recipe[]> {
    const r = await this.bridge.call<{ recipes: Recipe[] }>("recipes.query", { items, includeUnknown });
    return r.recipes;
  }

  placeRecipe(ref: string, all: boolean): Promise<unknown> {
    return this.bridge.call("craft.place", { ref, all });
  }
}
