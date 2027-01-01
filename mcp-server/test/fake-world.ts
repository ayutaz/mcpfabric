/**
 * A tiny simulated Minecraft behind the bridge RPC contract, for testing the agent runtime without
 * a game: a flat world of blocks, an inventory, instant navigation, mining with drops, containers
 * and recipe-book crafting.
 */
import { BridgeError } from "../src/bridge.js";
import type { Bridge, Recipe } from "../src/agent/body.js";

type P = { x: number; y: number; z: number };
const key = (p: P) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
/** The top of a solid block lower than a full one (the player stands on it there), else 1. */
const partialHeight = (id: string) => (/soul_sand$|:mud$/.test(id) ? 0.875 : /farmland$|dirt_path$/.test(id) ? 0.9375 : 1);

const POI = /(chest|barrel|crafting_table|furnace|_bed|spawner|nether_portal)$/;
const DROPS: Record<string, string> = {
  "minecraft:iron_ore": "minecraft:raw_iron",
  "minecraft:stone": "minecraft:cobblestone",
  "minecraft:coal_ore": "minecraft:coal",
};
const HARD_NEEDS_PICK = /(stone|_ore)$/;

export class FakeWorld implements Bridge {
  blocks = new Map<string, string>();
  player = { x: 0.5, y: 64, z: 0.5, health: 20, food: 20, dimension: "minecraft:overworld", selected: 0 };
  /** Attack reach (blocks); further attacks answer OUT_OF_REACH like the mod. */
  reach = Infinity;
  /** The use key is held (eating, drawing a bow). */
  using = false;
  /** Where thrown eyes of ender fly (x z); none: they do not fly. */
  stronghold?: { x: number; z: number };
  /** Entity queries a thrown eye stays in the air for, by uuid; then it drops as an item. */
  eyeLife = new Map<string, number>();
  /** End crystals arrows cannot reach (a cage). */
  caged = new Set<string>();
  /** Crystals behind their pillar's top edge: only an arrow coming down steeply (shot 70+ degrees up) hits them. */
  steepOnly = new Set<string>();
  /** Every control.lookAt target. */
  looks: { x: number; y: number; z: number }[] = [];
  /** Whether the use key was held at each control.lookAt (the client's gaze reflex lets the view be only then). */
  lookUsing: boolean[] = [];
  /** Inventory slot → stack (0-8 hotbar, 9-35 main). */
  slots = new Map<number, { id: string; count: number; damage?: number; maxDamage?: number }>();
  containers = new Map<string, Map<number, { id: string; count: number }>>();
  recipes: Recipe[] = [];
  unreachable = new Set<string>();
  /** Cells the walker reaches only when it may dig. */
  needsDig = new Set<string>();
  calls: string[] = [];
  /** Params of every nav.pathTo call. */
  paths: Record<string, unknown>[] = [];
  worldId = "sp:test";
  navState = "idle";
  /** Reads of an open container that come back empty before its contents arrive. */
  containerLag = 0;
  /** Every navigation ends with this state without moving the player (e.g. "pillar_failed"). */
  navFail: string | ((p: P) => string | undefined) | undefined;
  /** Called on each block read (e.g. to knock the player off a cell between reads). */
  onBlocks: ((positions: P[], tool: boolean) => void) | undefined;
  /** Added to where a walk to stand on a cell ends (a step short or past it). */
  navNudge: { dx: number; dz: number } | undefined;
  /** With gravity: the player stands on any block under its 0.6-wide box, not only the one under its centre. */
  hitbox = false;
  /**
   * A step by nav.pathTo into the next column needs room there for the player's box (1.8 high) at its present height:
   * from soul sand (y .875) that is three blocks.
   */
  headroom = false;
  /** When it returns true, nav.pathTo from the player's spot to that target finds no path. */
  noPath: ((p: { x: number; y: number; z: number }, target: { x: number; y: number; z: number }) => boolean) | undefined;
  /** pathTo walks the player this far off the target and keeps "moving" (a walker going around), once per set. */
  navDetour: { dx: number; dz: number } | undefined;
  /** interact.breakBlock refuses the block under the feet with open space under it unless `allowDrop` (the mod's guard). */
  dropGuard = false;
  /** nav.pathTo arrives only after this many nav.status polls (a walk takes time); 0: at once. */
  navPolls = 0;
  private arriving: { polls: number; arrive: () => void } | undefined;
  /** The first placeAt calls at each cell find the sword in hand (the guard reflex took it up). */
  swordBeforePlace = 0;
  private swordSeen = new Map<string, number>();
  /** Dropped items lying in the world. */
  drops: { uuid: string; id: string; count: number; x: number; y: number; z: number }[] = [];
  /** Armor worn: helmet, chest, legs, boots. */
  worn: Record<string, { id: string; count: number }> = {};
  /** Hostile mobs around the player. */
  /** `drop`: what the mob leaves when killed, `dropAt` how far from where it died (a fish's floats up and drifts). */
  mobs: { uuid: string; type: string; x: number; y: number; z: number; health: number; kind?: string; radius?: number; vx?: number; vy?: number; vz?: number; drop?: string; dropAt?: { x: number; y: number; z: number } }[] = [];
  /** Game messages for events.getRecent; `sleepRefusal` makes a bed answer with that message instead. */
  events: { id: number; type: string; data: Record<string, unknown> }[] = [];
  sleepRefusal?: string;
  /** Answer like a dedicated server on 1.21.6: "Success[...]" click results, `placed: null`. */
  remote = false;
  /** Beds take clicks but the server never answers (no message, no sleep). */
  bedSilent = false;
  /** A plant beside a bed (or over it) takes the click meant for the bed, as flowers do in the game. */
  plantsHideBeds = false;
  /** A bed refuses "monsters nearby" while a hostile mob is within 8 blocks of it, as in the game. */
  monstersWake = false;
  /** Like the mod's `visionLineOfSight`: the scan only reports exposed blocks (a stand-in for "visible"). */
  lineOfSight = false;
  /** Biome of a chunk by "cx,cz" in perception.scan (plains otherwise). */
  biomes = new Map<string, string>();
  /** Surface height of a chunk by "cx,cz" in perception.scan (64 otherwise; null for water). */
  surfaceY = new Map<string, number | null>();
  /** nav.pathTo puts the player at the target's height (else always on y 64). */
  followY = false;
  /** Blocks placed land this far from the cell aimed at (as when the game takes another face of the block). */
  placeShift: P = { x: 0, y: 0, z: 0 };
  /** Beds left out of the scan's places, as the sight scan leaves out a bed with no face in view. */
  hiddenPois = false;
  /** nav.pathTo finds no path to a goal more than two blocks below the player. */
  noPathDown = false;
  /** interact.placeAt answers "Pass[]" for the first n clicks on these cells (the guard's sword raised in between). */
  passBeforePlace = new Map<string, number>();
  /**
   * interact.placeAt on these cells answers like a dedicated server that refused the click: the client predicted
   * "Success[...]", `placed` is null, and no block is set (D1 12-29, the end of a bridge over the lava sea).
   */
  refusedRemote = new Set<string>();
  /**
   * interact.placeAt on these cells sets the block but answers that it did not (CANNOT_PLACE), as when the server's
   * confirmation came after the click's answer; the next click there then finds the cell OCCUPIED.
   */
  lateConfirm = new Set<string>();
  /** Breaking the block under the player drops it onto the next block down. */
  gravity = false;
  /**
   * Items keep their height: one is picked up only within 1.5 blocks up or down, and one lying on a broken block
   * falls onto the next block down.
   */
  itemsFall = false;
  /** nav.pathTo finds no path at all while the player stands above this height. */
  strandedAbove?: number;
  /** nav.pathTo finds no path to a goal more than one block above the player. */
  noPathUp = false;
  /** With noPathUp: a path that may pillar (allowPillar true) still gets there. */
  pillarUp = false;
  /** interact.placeAt needs a block next to the cell to set it against, as in the game. */
  needsSupport = false;
  /** Breaking a block at your feet beside you hits the solid block over it first (the ray from your eyes passes there). */
  rayBreaks = false;
  /** The player lies in a bed (player.getState `sleeping`). */
  sleeping = false;
  /** Beds set off in the Nether or the End: the centre of each blast (the bed's head half), and a hook per blast. */
  explosions: P[] = [];
  onExplode: ((at: P) => void) | undefined;
  /** The shelter reflex: "off" refuses it; else a request digs in 3 down, holds while a hostile is within 6, then ends. */
  shelterReflex: "on" | "off" = "off";
  reflex: string | null = null;
  shelterResult: string | null = null;
  /** The hold does not end by itself (a spawner's silverfish keep coming); the walker is refused meanwhile. */
  shelterStays = false;
  /** What info.capabilities reports as the mod's `reflexes` flag. */
  reflexes = false;
  private seq = 0;
  open: { type: string; pos?: P; grid?: { result: { id: string; count: number } | null } } | null = null;

  constructor(opts: { ground?: number; radius?: number } = {}) {
    const g = opts.ground ?? 63;
    const r = opts.radius ?? 40;
    for (let x = -r; x <= r; x++) for (let z = -r; z <= r; z++) this.blocks.set(key({ x, y: g, z }), "minecraft:grass_block");
  }

  set(p: P, id: string): this {
    this.blocks.set(key(p), id);
    return this;
  }

  /** Sealed in, the hostiles around lose the player and wander off: the hold ends once none is within 6. */
  private shelterTick(): string | null {
    if (this.reflex !== "shelter_hold" || this.shelterStays) return this.reflex;
    const p = this.player;
    this.mobs = this.mobs.filter((m) => !(m.type !== "minecraft:end_crystal" && Math.hypot(m.x - p.x, m.z - p.z) <= 6));
    this.reflex = null;
    this.shelterResult = "clear";
    return "shelter_hold";
  }

  give(id: string, count: number, slot?: number): this {
    const s = slot ?? this.freeSlot();
    const cur = this.slots.get(s);
    this.slots.set(s, { id, count: (cur?.id === id ? cur.count : 0) + count });
    return this;
  }

  count(id: string): number {
    let n = 0;
    for (const s of this.slots.values()) if (s.id === id) n += s.count;
    return n;
  }

  private freeSlot(): number {
    for (let i = 0; i < 36; i++) if (!this.slots.has(i)) return i;
    throw new Error("inventory full");
  }

  /** Whether a picked-up stack of `id` has a place: one of the same, or a free slot (a full inventory leaves it lying). */
  private canAdd(id: string): boolean {
    for (const s of this.slots.values()) if (s.id === id) return true;
    for (let i = 0; i < 36; i++) if (!this.slots.has(i)) return true;
    return false;
  }

  private addItem(id: string, n: number): void {
    for (const [slot, s] of this.slots) {
      // a shield does not stack, and nothing goes onto the off hand's
      if (s.id === id && slot < 36 && id !== "minecraft:shield") {
        this.slots.set(slot, { id, count: s.count + n });
        return;
      }
    }
    this.slots.set(this.freeSlot(), { id, count: n });
  }

  private removeItem(id: string, n: number): boolean {
    if (this.count(id) < n) return false;
    for (const [slot, s] of [...this.slots]) {
      if (s.id !== id || n <= 0) continue;
      const used = Math.min(s.count, n);
      n -= used;
      if (s.count - used <= 0) this.slots.delete(slot);
      else this.slots.set(slot, { id, count: s.count - used });
    }
    return true;
  }

  private blockAt(p: P): string | undefined {
    return this.blocks.get(key(p));
  }

  private exposed(p: P): boolean {
    return [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(
      ([dx, dy, dz]) => !this.blockAt({ x: p.x + dx!, y: p.y + dy!, z: p.z + dz! }),
    );
  }

  /** Some neighbour of the cell is a block. */
  private exposedAll(p: P): boolean {
    return [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]].some(
      ([dx, dy, dz]) => !!this.blockAt({ x: p.x + dx!, y: p.y + dy!, z: p.z + dz! }),
    );
  }

  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.calls.push(method);
    return this.handle(method, params) as T;
  }

  private handle(method: string, a: Record<string, any>): unknown {
    const p = this.player;
    switch (method) {
      case "info.capabilities":
        return { reflexes: this.reflexes };
      case "session.info":
        return { worldId: this.worldId, kind: "singleplayer", name: "test" };
      case "player.getState":
        return { x: p.x, y: p.y, z: p.z, yaw: 0, pitch: 0, health: p.health, maxHealth: 20, food: p.food, dimension: p.dimension, gameMode: "survival", onGround: (p as { onGround?: boolean }).onGround ?? true, inWater: /water/.test(this.blocks.get(key(p)) ?? ""), selectedSlot: p.selected, sleeping: this.sleeping, reflex: this.shelterTick(), reflexShelterResult: this.shelterResult };
      case "player.getInventory": {
        const items = [...this.slots].map(([slot, s]) => ({ slot, ...s }));
        // As in the mod: the off hand (slot 40) is not in the list; player.getEquipment shows it.
        return { selectedSlot: p.selected, hotbar: items.filter((i) => i.slot < 9), main: items.filter((i) => i.slot >= 9 && i.slot < 36) };
      }
      case "perception.scan": {
        const radius = a.radius ?? 6;
        const pcx = Math.floor(p.x / 16);
        const pcz = Math.floor(p.z / 16);
        const chunks = [];
        for (let cx = pcx - radius; cx <= pcx + radius; cx++) {
          for (let cz = pcz - radius; cz <= pcz + radius; cz++) {
            const counts: Record<string, number> = {};
            for (const [k, id] of this.blocks) {
              const [x, , z] = k.split(",").map(Number);
              if (Math.floor(x! / 16) === cx && Math.floor(z! / 16) === cz && /_ore$|_log$/.test(id)) counts[id] = (counts[id] ?? 0) + 1;
            }
            const sy = this.surfaceY.get(`${cx},${cz}`);
            chunks.push({ cx, cz, y: sy === undefined ? 64 : sy ?? undefined, biome: this.biomes.get(`${cx},${cz}`) ?? "minecraft:plains", counts });
          }
        }
        const inArea = (x: number, z: number) => Math.abs(Math.floor(x / 16) - pcx) <= radius && Math.abs(Math.floor(z / 16) - pcz) <= radius;
        const pois = [];
        const found = [];
        const find: string[] = a.find ?? [];
        for (const [k, id] of this.blocks) {
          const [x, y, z] = k.split(",").map(Number) as [number, number, number];
          if (!inArea(x, z)) continue;
          const base = id.replace(/\[.*$/, "");
          if (POI.test(base) && !(this.hiddenPois && /_bed$/.test(base))) pois.push({ id: base, x, y, z, ...(/chest|barrel/.test(base) ? { container: true } : {}) });
          if (find.includes(base) && (!this.lineOfSight || this.exposed({ x, y, z }))) found.push({ id: base, x, y, z, exposed: this.exposed({ x, y, z }) });
        }
        return { dimension: p.dimension, player: { x: p.x, y: p.y, z: p.z }, radius, chunks, pois, found, ...(this.lineOfSight ? { lineOfSight: true, sightRange: 48 } : {}) };
      }
      case "perception.spawnerBearings": {
        const spawners = [];
        for (const [k, id] of this.blocks) {
          if (!/spawner/.test(id)) continue;
          const [x, y, z] = k.split(",").map(Number) as [number, number, number];
          if (Math.hypot(x + 0.5 - p.x, z + 0.5 - p.z) > 160) continue;
          let yaw = Math.round((Math.atan2(-(x + 0.5 - p.x), z + 0.5 - p.z) * 180) / Math.PI / 15) * 15;
          if (yaw >= 180) yaw -= 360;
          const dy = y + 0.5 - (p.y + 1.62);
          spawners.push({ yaw, vertical: dy > 6 ? "above" : dy < -6 ? "below" : "level" });
        }
        return { spawners, renderDistance: 10 };
      }
      case "perception.blocks": {
        this.onBlocks?.(a.positions as P[], !!a.tool);
        // As in the mod: one call takes at most 512 positions.
        if ((a.positions as P[]).length > 512) throw new Error("Param 'positions' takes at most 512 positions.");
        const blocks = (a.positions as P[]).map((pos) => {
          const state = this.blockAt(pos);
          const id = state?.replace(/\[.*$/, "");
          const out: Record<string, unknown> = { ...pos, loaded: true, air: !id, id: id ?? "minecraft:air", state: state ?? "minecraft:air" };
          if (id) {
            out.height = /torch|flower|short_grass|tall_grass|peony|rose_bush|poppy|dandelion|_sign|rail|_button|_pressure_plate/.test(id) ? 0 : /_carpet$/.test(id) ? 0.0625 : /_fence$|_wall$/.test(id) ? 1.5 : partialHeight(id);
            out.climbable = /ladder|vine|scaffolding/.test(id);
          }
          if (a.tool && id) {
            const needs = HARD_NEEDS_PICK.test(id);
            const pickSlot = [...this.slots].find(([slot, s]) => slot < 9 && s.id.endsWith("_pickaxe"))?.[0];
            out.requiresTool = needs;
            out.bestSlot = needs && pickSlot !== undefined ? pickSlot : p.selected;
            out.canHarvest = !needs || pickSlot !== undefined;
            out.hardness = needs ? 3 : 2;
          }
          return out;
        });
        return { blocks };
      }
      case "nav.pathTo": {
        if (this.shelterStays && this.reflex?.startsWith("shelter_")) throw new BridgeError({ code: "reflex_shelter", message: "The respawn shelter reflex is running (shelter_hold)" });
        this.paths.push({ ...a });
        const target = { x: a.x, y: a.y, z: a.z };
        if (this.unreachable.has(key(target))) throw new BridgeError({ code: "not_found", message: "No path found" });
        if (this.noPath?.(p, target)) throw new BridgeError({ code: "not_found", message: "No path found" });
        if (this.needsDig.has(key(target)) && !a.allowDig) throw new BridgeError({ code: "not_found", message: "No path found" });
        if (this.headroom && Math.abs(Math.floor(a.x) - Math.floor(p.x)) + Math.abs(Math.floor(a.z) - Math.floor(p.z)) === 1) {
          for (let y = Math.floor(p.y + 0.01); y <= Math.floor(p.y + 1.79); y++) {
            if (this.blockAt({ x: Math.floor(a.x), y, z: Math.floor(a.z) } as P)) throw new BridgeError({ code: "not_found", message: "No path found" });
          }
        }
        if (this.strandedAbove !== undefined && p.y > this.strandedAbove) throw new BridgeError({ code: "not_found", message: "No path found" });
        if (this.noPathDown && a.y < p.y - 2) throw new BridgeError({ code: "not_found", message: "No path found" });
        if (this.noPathUp && a.y > p.y + 1 && !(this.pillarUp && a.allowPillar === true)) throw new BridgeError({ code: "not_found", message: "No path found" });
        const navFail = typeof this.navFail === "function" ? this.navFail(p) : this.navFail;
        if (navFail) {
          this.navState = navFail;
          return { started: true, pathLength: 5 };
        }
        // Arrive on the target when asked to get closer than a block, else next to it.
        const onTop = (a.reachRadius ?? 1) < 1;
        if (this.navPolls > 0 && !this.arriving) {
          const params = { ...a, reachRadius: a.reachRadius };
          this.arriving = { polls: this.navPolls, arrive: () => {
            const polls = this.navPolls;
            this.navPolls = 0;
            try {
              this.paths.pop();
              this.handle("nav.pathTo", params);
            } finally {
              this.navPolls = polls;
            }
          } };
          this.navState = "moving";
          return { started: true, pathLength: 5 };
        }
        p.x = Math.floor(a.x) + (onTop ? 0.5 : 1.5);
        p.z = Math.floor(a.z) + 0.5;
        p.y = this.followY ? Math.floor(a.y) : 64;
        // On a block lower than a full one (soul sand): on its top.
        const floorId = this.followY ? this.blockAt({ x: Math.floor(a.x), y: p.y - 1, z: Math.floor(a.z) } as P)?.replace(/\[.*$/, "") : undefined;
        if (floorId && partialHeight(floorId) < 1) p.y = p.y - 1 + partialHeight(floorId);
        this.navState = "reached";
        if (onTop && this.navNudge) {
          p.x += this.navNudge.dx;
          p.z += this.navNudge.dz;
        }
        if (onTop && this.navDetour) {
          p.x += this.navDetour.dx;
          p.z += this.navDetour.dz;
          this.navDetour = undefined;
          this.navState = "moving";
        }
        // Like vanilla: items are picked up only when the player is right on them.
        for (const d of [...this.drops]) {
          if (Math.hypot(d.x - p.x, d.z - p.z) <= 0.8 && (!this.itemsFall || Math.abs(d.y - p.y) <= 1.5) && this.canAdd(d.id)) {
            this.addItem(d.id, d.count);
            this.drops.splice(this.drops.indexOf(d), 1);
          }
        }
        return { started: true, pathLength: 5 };
      }
      case "nav.status":
        if (this.arriving && --this.arriving.polls <= 0) {
          const { arrive } = this.arriving;
          this.arriving = undefined;
          arrive();
        }
        return { active: this.navState === "moving", state: this.navState };
      case "nav.stop":
        this.navState = "stopped";
        return "ok";
      case "perception.entities": {
        for (const [uuid, life] of [...this.eyeLife]) {
          const eye = this.mobs.find((m) => m.uuid === uuid);
          if (!eye) continue;
          if (life > 1) {
            this.eyeLife.set(uuid, life - 1);
            // On along its flight: up toward a point 12 blocks on, or down to the mark when that is nearer.
            eye.x += eye.vx ?? 0;
            eye.y += eye.vy ?? 0;
            eye.z += eye.vz ?? 0;
          } else {
            this.eyeLife.delete(uuid);
            this.mobs.splice(this.mobs.indexOf(eye), 1);
            this.drops.push({ uuid: `drop-${++this.seq}`, id: "minecraft:ender_eye", count: 1, x: eye.x + (eye.vx ?? 0) * 8, y: 64, z: eye.z + (eye.vz ?? 0) * 8 });
          }
        }
        const kinds: string[] = a.kinds ?? [];
        const all = [
          ...this.drops.map((d) => ({ uuid: d.uuid, type: "minecraft:item", kind: "item", x: d.x, y: d.y, z: d.z, item: { id: d.id, count: d.count } })),
          ...this.mobs.map((m) => ({ uuid: m.uuid, type: m.type, kind: m.kind ?? "hostile", x: m.x, y: m.y, z: m.z, health: m.kind === "object" ? undefined : m.health, vx: m.vx, vz: m.vz, ...(m.radius !== undefined ? { radius: m.radius } : {}) })),
        ]
          .map((e) => ({ ...e, distance: Math.hypot(e.x - p.x, e.y - p.y, e.z - p.z) }))
          .filter((e) => e.distance <= (a.radius ?? 16) && (kinds.length === 0 || kinds.includes(e.kind)))
          .sort((x, y) => x.distance - y.distance)
          // like the mod: the 64 nearest
          .slice(0, 64);
        return { entities: all };
      }
      case "interact.attackEntity": {
        const mob = this.mobs.find((m) => m.uuid === a.uuid);
        if (mob && Math.hypot(mob.x - p.x, mob.y - p.y, mob.z - p.z) > this.reach) {
          this.calls.push(`miss:${a.uuid}`);
          return { ok: false, result: "OUT_OF_REACH" };
        }
        if (mob) {
          mob.health -= 7;
          if (mob.health <= 0) {
            this.mobs.splice(this.mobs.indexOf(mob), 1);
            const o = mob.dropAt ?? { x: 0, y: 0, z: 0 };
            if (mob.drop) this.drops.push({ uuid: `drop-${++this.seq}`, id: mob.drop, count: 1, x: mob.x + o.x, y: mob.y + o.y, z: mob.z + o.z });
          }
        }
        this.calls.push(`attack:${a.uuid}`);
        // like the mod: a hit on the dragon lands on one of its parts
        return mob && /ender_dragon$/.test(mob.type) ? { ok: true, part: "head" } : "ok";
      }
      case "player.getEquipment": {
        const off = this.slots.get(40);
        return { ...this.worn, ...(off ? { offHand: { ...off } } : {}) };
      }
      case "interact.useItem": {
        const inHand = this.slots.get(p.selected);
        const armorSlot = inHand && ([["_helmet", "helmet"], ["_chestplate", "chest"], ["_leggings", "legs"], ["_boots", "boots"]] as const).find(([s]) => inHand.id.endsWith(s))?.[1];
        if (inHand && armorSlot && !this.worn[armorSlot]) {
          this.worn[armorSlot] = { id: inHand.id, count: 1 };
          this.slots.delete(p.selected);
          return { target: "air", result: "SUCCESS" };
        }
        if (inHand?.id === "minecraft:bucket") {
          // Still water within reach: the bucket takes it (the fake world has no ray; any source near will do).
          const src = [...this.blocks].map(([k, id]) => ({ id, pos: k.split(",").map(Number) as [number, number, number] }))
            .find((b) => b.id === "minecraft:water[level=0]" && Math.hypot(b.pos[0] + 0.5 - p.x, b.pos[1] + 0.5 - (p.y + 1.62), b.pos[2] + 0.5 - p.z) < 4.5);
          if (src) {
            this.blocks.delete(key({ x: src.pos[0], y: src.pos[1], z: src.pos[2] }));
            this.removeItem("minecraft:bucket", 1);
            this.give("minecraft:water_bucket", 1);
            return { target: "block", result: "SUCCESS" };
          }
        }
        if (inHand?.id === "minecraft:ender_eye" && this.stronghold && /overworld$/.test(p.dimension)) {
          this.removeItem("minecraft:ender_eye", 1);
          const d = Math.hypot(this.stronghold.x - p.x, this.stronghold.z - p.z);
          const uuid = `eye-${++this.seq}`;
          this.mobs.push({ uuid, type: "minecraft:eye_of_ender", kind: "object", x: p.x, y: p.y + 1.5, z: p.z, health: 1,
            vx: ((this.stronghold.x - p.x) / d) * 0.5, vy: d <= 12 ? -0.5 : 0.2, vz: ((this.stronghold.z - p.z) / d) * 0.5 });
          this.eyeLife.set(uuid, 3);
          return { target: "air", result: "SUCCESS" };
        }
        const bed = [...this.blocks].map(([k, id]) => ({ id, pos: k.split(",").map(Number) as [number, number, number] }))
          .find((b) => /_bed\b/.test(b.id) && Math.hypot(b.pos[0] + 0.5 - p.x, b.pos[2] + 0.5 - p.z) < 3);
        if (!bed) return { target: "air", result: "PASS" };
        if (this.plantsHideBeds) {
          for (const [k, id] of this.blocks) {
            const [x, y, z] = k.split(",").map(Number) as [number, number, number];
            if (/peony|rose_bush|poppy|tall_grass/.test(id) && Math.abs(x - bed.pos[0]) <= 1 && Math.abs(z - bed.pos[2]) <= 1 && y >= bed.pos[1] && y <= bed.pos[1] + 1) {
              return { target: "air", result: "PASS" };
            }
          }
        }
        const ok = this.remote ? "Success[swingSource=SERVER, itemContext=ItemContext[wasItemInteraction=true, heldItemTransformedTo=null]]" : "SUCCESS";
        if (this.bedSilent) return { target: "block", result: ok };
        const awake = this.monstersWake && this.mobs.some((m) => (m.kind ?? "hostile") === "hostile" && Math.hypot(m.x - bed.pos[0], m.z - bed.pos[2]) <= 8)
          ? "You may not rest now; there are monsters nearby" : this.sleepRefusal;
        if (awake) {
          this.events.push({ id: this.events.length + 1, type: "system_message", data: { text: awake, overlay: true } });
          return { target: "block", result: ok };
        }
        // The game wants no solid block over either half (Player.bedBlocked).
        const facing = /facing=(north|south|west|east)/.exec(bed.id)?.[1];
        const [hx, hz] = facing === "north" ? [0, -1] : facing === "south" ? [0, 1] : facing === "west" ? [-1, 0] : facing === "east" ? [1, 0] : [0, 0];
        const solid = (x: number, y: number, z: number) => {
          const id = this.blocks.get(`${x},${y},${z}`);
          return !!id && !/torch|flower|short_grass|_sign|rail|_button|_pressure_plate|_carpet$/.test(id);
        };
        if (solid(bed.pos[0], bed.pos[1] + 1, bed.pos[2]) || solid(bed.pos[0] + hx, bed.pos[1] + 1, bed.pos[2] + hz)) {
          this.events.push({ id: this.events.length + 1, type: "system_message", data: { text: "This bed is obstructed", overlay: true } });
          return { target: "block", result: ok };
        }
        this.events.push({ id: this.events.length + 1, type: "system_message", data: { text: "Respawn point set", overlay: false } });
        [p.x, p.y, p.z] = [bed.pos[0] + 0.5, bed.pos[1] + 0.5625, bed.pos[2] + 0.5];
        this.sleeping = true;
        return { target: "block", result: ok };
      }
      case "events.getRecent": {
        const since = a.sinceId ?? 0;
        const types: string[] | undefined = a.types;
        return { events: this.events.filter((e) => e.id > since && (!types || types.includes(e.type))), lastId: this.events.length };
      }
      case "control.lookAt":
        this.looks.push({ x: a.x, y: a.y, z: a.z });
        this.lookUsing.push(this.using);
        return "ok";
      case "control.setInput": {
        // Holding forward: a sneaking step of up to 0.25 toward where the player last looked.
        const look = this.looks[this.looks.length - 1];
        if (a.forward && look) {
          const dx = look.x - p.x;
          const dz = look.z - p.z;
          const d = Math.hypot(dx, dz);
          const step = Math.min(d, 0.25);
          if (d > 0) {
            p.x += (dx / d) * step;
            p.z += (dz / d) * step;
          }
          // Off an edge (the map followed in height): down to the first solid block below.
          if (this.followY) {
            const fx = Math.floor(p.x);
            const fz = Math.floor(p.z);
            let y = Math.floor(p.y);
            while (y > -64 && !this.blockAt({ x: fx, y: y - 1, z: fz } as P)) y--;
            if (y > -64) p.y = y;
          }
          // Like vanilla: an item within about a block is picked up.
          for (const dr of [...this.drops]) {
            if (Math.hypot(dr.x - p.x, dr.z - p.z) <= 1 && (!this.itemsFall || Math.abs(dr.y - p.y) <= 1.5) && this.canAdd(dr.id)) {
              this.addItem(dr.id, dr.count);
              this.drops.splice(this.drops.indexOf(dr), 1);
            }
          }
        }
        return "ok";
      }
      case "control.stop":
        return "ok";
      case "interact.stopBreaking":
        return "ok";
      case "inventory.selectHotbar":
        p.selected = a.slot;
        return "ok";
      case "control.startUsing": {
        // Eating: one item of the held food, 6 food points (the fake does not time the 32 ticks).
        const held = this.slots.get(p.selected);
        if (held && /cooked_|bread/.test(held.id) && p.food < 20) {
          this.removeItem(held.id, 1);
          p.food = Math.min(20, p.food + 6);
          this.calls.push(`eat:${held.id}`);
        }
        this.using = true;
        return "ok";
      }
      case "control.shelter": {
        if (this.shelterReflex === "off") return { result: "off" };
        if (this.reflex) return { result: "running" };
        p.y -= 3;
        this.reflex = "shelter_hold";
        this.calls.push("shelter");
        return { result: "armed" };
      }
      case "control.shelterEnd": {
        if (!this.reflex) return { result: "idle" };
        this.reflex = null;
        this.calls.push("shelterEnd");
        return { result: "ended" };
      }
      case "control.stopUsing": {
        // Releasing a drawn bow: the arrow hits the nearest crystal that is not caged.
        const held = this.slots.get(p.selected);
        if (this.using && held?.id === "minecraft:bow" && this.removeItem("minecraft:arrow", 1)) {
          this.calls.push("shoot");
          const crystal = this.mobs.filter((m) => m.type === "minecraft:end_crystal")
            .sort((x, y) => Math.hypot(x.x - p.x, x.z - p.z) - Math.hypot(y.x - p.x, y.z - p.z))[0];
          const look = this.looks[this.looks.length - 1];
          const up = look ? (Math.atan2(look.y - (p.y + 1.62), Math.hypot(look.x - p.x, look.z - p.z)) * 180) / Math.PI : 0;
          if (crystal && !this.caged.has(crystal.uuid) && (!this.steepOnly.has(crystal.uuid) || up >= 70)) this.mobs.splice(this.mobs.indexOf(crystal), 1);
        }
        this.using = false;
        return "ok";
      }
      case "inventory.dropSlot": {
        this.slots.delete(a.slot as number);
        return "dropped slot";
      }
      case "inventory.swapSlots": {
        const sa = this.slots.get(a.slotA);
        const sb = this.slots.get(a.slotB);
        if (sb) this.slots.set(a.slotA, sb);
        else this.slots.delete(a.slotA);
        if (sa) this.slots.set(a.slotB, sa);
        else this.slots.delete(a.slotB);
        return "ok";
      }
      case "interact.breakBlock": {
        // The shield reflex holds the use key: nothing breaks while it is up.
        if (this.reflex === "survival_shield") return { started: false };
        // Like the mod with reflexes on: the block under the feet with open space under it only with allowDrop.
        if (this.dropGuard && !a.allowDrop && Math.floor(a.x) === Math.floor(p.x) && Math.floor(a.z) === Math.floor(p.z)
          && Math.floor(a.y) === Math.floor(p.y) - 1 && !this.blockAt({ x: a.x, y: a.y - 1, z: a.z } as P)) {
          throw new BridgeError({ code: "unsafe_dig_drop", message: `Breaking the block under the player at ${Math.floor(a.x)}, ${Math.floor(a.y)}, ${Math.floor(a.z)} would drop the player into the open space below it` });
        }
        if (this.rayBreaks && Math.floor(a.y) === Math.floor(p.y) && Math.abs(Math.floor(a.x) - Math.floor(p.x)) + Math.abs(Math.floor(a.z) - Math.floor(p.z)) === 1) {
          const over = { x: a.x, y: a.y + 1, z: a.z };
          if (this.blockAt(over)) a = { ...a, ...over };
        }
        const id = this.blockAt(a as P)?.replace(/\[.*$/, "");
        if (id && /^minecraft:(soul_)?fire$/.test(id)) this.blocks.delete(key(a as P));
        else if (id) {
          this.blocks.delete(key(a as P));
          this.drops.push({ uuid: `drop-${++this.seq}`, id: DROPS[id] ?? id, count: 1, x: Math.floor(a.x) + 0.5, y: Math.floor(a.y), z: Math.floor(a.z) + 0.5 });
          if (this.itemsFall) {
            for (const dr of [...this.drops]) {
              if (Math.floor(dr.x) !== Math.floor(a.x) || Math.floor(dr.z) !== Math.floor(a.z) || dr.y <= Math.floor(a.y)) continue;
              let y = Math.floor(dr.y);
              while (y > -64 && !this.blockAt({ x: dr.x, y: y - 1, z: dr.z } as P)) y--;
              dr.y = y;
              if (Math.hypot(dr.x - p.x, dr.z - p.z) <= 1 && Math.abs(dr.y - p.y) <= 1.5) {
                this.addItem(dr.id, dr.count);
                this.drops.splice(this.drops.indexOf(dr), 1);
              }
            }
          }
          if (this.gravity && !this.hitbox && Math.floor(a.x) === Math.floor(p.x) && Math.floor(a.z) === Math.floor(p.z) && Math.floor(a.y) === Math.ceil(p.y - 0.05) - 1) {
            let y = Math.floor(a.y);
            while (y > -64 && !this.blockAt({ x: a.x, y: y - 1, z: a.z } as P)) y--;
            p.y = y;
          } else if (this.gravity && this.hitbox && Math.floor(a.y) === Math.ceil(p.y - 0.05) - 1) {
            // With hitbox: the player (0.6 wide) stands on any block under its box, and falls once none is left.
            const under = (y: number) => [[-0.3, -0.3], [-0.3, 0.3], [0.3, -0.3], [0.3, 0.3]].some(([ox, oz]) => this.blockAt({ x: Math.floor(p.x + ox!), y, z: Math.floor(p.z + oz!) } as P));
            if (!under(Math.floor(a.y))) {
              let y = Math.floor(a.y);
              while (y > -64 && !under(y - 1)) y--;
              p.y = y;
            }
          }
        }
        return { started: true };
      }
      case "interact.placeBlock": {
        // A click on a bed outside the Overworld: it explodes at its head half (BedBlock.useWithoutItem).
        const clicked = this.blockAt(a as P);
        if (clicked && /_bed\b/.test(clicked) && /the_(nether|end)$/.test(p.dimension)) {
          let foot = { x: Math.floor(a.x), y: Math.floor(a.y), z: Math.floor(a.z) };
          const facing = /facing=(north|south|west|east)/.exec(clicked)?.[1];
          const [fx, fz] = facing === "north" ? [0, -1] : facing === "south" ? [0, 1] : facing === "west" ? [-1, 0] : facing === "east" ? [1, 0] : [0, 0];
          if (/part=head/.test(clicked)) foot = { x: foot.x - fx, y: foot.y, z: foot.z - fz };
          const head = { x: foot.x + fx, y: foot.y, z: foot.z + fz };
          this.blocks.delete(key(foot));
          if (/_bed\b/.test(this.blockAt(head) ?? "")) this.blocks.delete(key(head));
          const at = { x: head.x + 0.5, y: head.y + 0.5, z: head.z + 0.5 };
          this.explosions.push(at);
          this.calls.push(`explode:${key(head)}`);
          this.onExplode?.(at);
          return { result: "SUCCESS" };
        }
        const held = this.slots.get(p.selected);
        if (!held) return { result: "PASS" };
        const target = { x: (a.x as number) + this.placeShift.x, y: (a.y as number) + 1 + this.placeShift.y, z: (a.z as number) + this.placeShift.z };
        this.blocks.set(key(target), held.id);
        this.removeItem(held.id, 1);
        return { result: "SUCCESS" };
      }
      case "interact.placeAt": {
        const tries = (this.swordSeen.get(key(a as P)) ?? 0) + 1;
        this.swordSeen.set(key(a as P), tries);
        if (tries <= this.swordBeforePlace) {
          throw new BridgeError({ code: "bad_request", message: "The main hand holds no block; select the item first." });
        }
        if (this.passBeforePlace.has(key(a as P)) && tries <= this.passBeforePlace.get(key(a as P))!) return { result: "Pass[]", placed: false };
        if (this.refusedRemote.has(key(a as P))) return { result: "Success[swingSource=CLIENT, itemContext=ItemContext[wasItemInteraction=true, heldItemTransformedTo=null]]", placed: null, matches: null };
        const held = this.slots.get(p.selected);
        if (!held) throw new BridgeError({ code: "bad_request", message: "The main hand holds no block" });
        if (Math.hypot(a.x + 0.5 - p.x, a.y + 0.5 - (p.y + 1.62), a.z + 0.5 - p.z) > 5.5) return { result: "OUT_OF_REACH", placed: false };
        if (this.blockAt(a as P)) return { result: "OCCUPIED", placed: false };
        if (this.needsSupport && !this.exposedAll(a as P)) return { result: "NO_FACE", placed: false };
        // The game refuses a block whose cell the player's hitbox (0.6 wide, 1.8 high) reaches into.
        const e = 1e-6;
        if (p.x + 0.3 > a.x + e && p.x - 0.3 < a.x + 1 - e && p.z + 0.3 > a.z + e && p.z - 0.3 < a.z + 1 - e && p.y + 1.8 > a.y + e && p.y < a.y + 1 - e) {
          return { result: "CANNOT_PLACE", placed: false };
        }
        // ... and one a mob stands in.
        if (this.mobs.some((m) => (m.kind ?? "hostile") !== "object" && Math.floor(m.x) === a.x && Math.floor(m.z) === a.z && a.y >= Math.floor(m.y) && a.y <= Math.floor(m.y) + 1)) {
          return { result: "CANNOT_PLACE", placed: false };
        }
        const wanted = String(a.state).includes(":") ? String(a.state) : `minecraft:${a.state}`;
        const base = wanted.replace(/\[.*$/, "");
        if (base.replace(/wall_torch$/, "torch") !== held.id) return { result: "NO_CLICK_GIVES_THAT_STATE", placed: false, reachable: [held.id] };
        this.blocks.set(key(a as P), wanted);
        if (/_door$/.test(base)) this.blocks.set(key({ x: a.x, y: a.y + 1, z: a.z }), wanted.replace("half=lower", "half=upper"));
        this.removeItem(held.id, 1);
        this.calls.push(`placeAt:${key(a as P)}`);
        if (this.remote) return { result: "Success[swingSource=CLIENT, itemContext=ItemContext[wasItemInteraction=true, heldItemTransformedTo=null]]", placed: null, matches: null, predicted: wanted };
        if (this.lateConfirm.has(key(a as P))) return { result: "CANNOT_PLACE", placed: false };
        return { result: "SUCCESS", placed: true, matches: true, serverState: wanted };
      }
      case "world.setBlock": {
        const id = String(a.blockId);
        if (id === "minecraft:air") this.blocks.delete(key(a as P));
        else this.blocks.set(key(a as P), id);
        return { command: "setblock", success: true, resultValue: 1, output: [], state: id };
      }
      case "container.open": {
        const id = this.blockAt(a as P);
        if (id === "minecraft:crafting_table") this.open = { type: "minecraft:crafting", pos: a as P, grid: { result: null } };
        else if (id && /chest|barrel/.test(id)) this.open = { type: "minecraft:generic_9x3", pos: a as P };
        else if (id === "minecraft:smoker" || id === "minecraft:furnace") this.open = { type: id, pos: a as P };
        return { result: "SUCCESS" };
      }
      case "container.state": {
        if (!this.open) {
          const grid = this.inventoryGrid;
          return { open: false, containerId: 0, size: 5, slots: grid?.result ? [{ slot: 0, ...grid.result }] : [] };
        }
        if (this.open.type === "minecraft:crafting") {
          const r = this.open.grid?.result;
          return { open: true, containerId: 1, type: this.open.type, size: 10, slots: r ? [{ slot: 0, ...r }] : [] };
        }
        if (this.isStation()) {
          const st = this.cookStation();
          return { open: true, containerId: 1, type: this.open.type, size: 3, slots: [...st].map(([slot, s]) => ({ slot, ...s })) };
        }
        const items = this.containers.get(key(this.open.pos!)) ?? new Map();
        if (this.containerLag > 0) {
          this.containerLag--; // the server has not sent the contents yet
          return { open: true, containerId: 1, type: this.open.type, size: 27, slots: [] };
        }
        return { open: true, containerId: 1, type: this.open.type, size: 27, slots: [...items].map(([slot, s]) => ({ slot, ...s })) };
      }
      case "container.close":
        this.open = null;
        return "ok";
      case "container.transfer": {
        const moved: Record<string, number> = {};
        if (this.isStation() && a.direction === "put") {
          // quick_move as the game's furnace menu does it: what it can cook into the input, fuel into the fuel slot
          const st = this.cookStation();
          for (const [slot, s] of [...this.slots]) {
            if (a.item && s.id !== a.item) continue;
            const to = RAW_COOKED[s.id] || (this.open!.type === "minecraft:furnace" && FURNACE_ONLY[s.id]) ? 0 : /_planks$|_log$|^minecraft:(coal|charcoal)$/.test(s.id) ? 1 : -1;
            if (to < 0) continue;
            const cur = st.get(to);
            if (cur && cur.id !== s.id) continue;
            st.set(to, { id: s.id, count: (cur?.count ?? 0) + s.count });
            this.slots.delete(slot);
            moved[s.id] = (moved[s.id] ?? 0) + s.count;
          }
          return { moved };
        }
        if (this.isStation()) this.cookStation();
        if (this.open?.pos && a.direction === "take") {
          const items = this.containers.get(key(this.open.pos)) ?? new Map();
          for (const [slot, s] of [...items]) {
            if (a.item && s.id !== a.item) continue;
            this.addItem(s.id, s.count);
            moved[s.id] = (moved[s.id] ?? 0) + s.count;
            items.delete(slot);
          }
        }
        return { moved };
      }
      case "recipes.query": {
        const want = new Set(a.items as string[]);
        return { source: "fake", recipes: this.recipes.filter((r) => want.has(r.result.id)) };
      }
      case "craft.place": {
        const recipe = this.recipes.find((r) => r.ref === a.ref);
        if (!recipe) throw new BridgeError({ code: "not_found", message: "unknown recipe" });
        const table = this.open?.type === "minecraft:crafting";
        const big = (recipe.width ?? 0) > 2 || (recipe.height ?? 0) > 2;
        if (big && !table) return { placed: false };
        // As in the game: with every slot taken the recipe book does not fill the grid.
        if (this.slots.size >= 36) return { placed: false };
        const need: Record<string, number> = {};
        for (const alts of recipe.ingredients) {
          const pick = alts.find((id) => this.count(id) > (need[id] ?? 0)) ?? alts[0]!;
          need[pick] = (need[pick] ?? 0) + 1;
        }
        let times = 0;
        const max = a.all ? 64 : 1;
        while (times < max && Object.entries(need).every(([id, n]) => this.count(id) >= n)) {
          for (const [id, n] of Object.entries(need)) this.removeItem(id, n);
          times++;
        }
        if (times === 0) return { placed: false };
        const result = { id: recipe.result.id, count: recipe.result.count * times };
        if (table) this.open!.grid = { result };
        else this.inventoryGrid = { result };
        return { placed: true };
      }
      case "container.click": {
        if (this.isStation() && a.mode === "pickup") {
          // a station's menu: 0 input, 1 fuel, 2 output, then the main inventory (3-29) and the hotbar (30-38)
          const st = this.cookStation();
          const slot = a.slot as number;
          if (slot >= 3) {
            const inv = slot >= 30 ? slot - 30 : slot - 3 + 9;
            const s = this.slots.get(inv);
            if (!this.cursor && s) {
              const n = a.button === 1 ? Math.ceil(s.count / 2) : s.count;
              this.cursor = { id: s.id, count: n };
              if (s.count - n > 0) this.slots.set(inv, { id: s.id, count: s.count - n });
              else this.slots.delete(inv);
            } else if (this.cursor && !s) {
              this.slots.set(inv, this.cursor);
              this.cursor = null;
            }
          } else if (this.cursor && !st.get(slot) && a.button === 0) {
            st.set(slot, this.cursor);
            this.cursor = null;
          }
          return "ok";
        }
        if (a.mode === "throw") {
          const table = this.open?.type === "minecraft:crafting";
          const slot = table ? (a.slot >= 37 ? a.slot - 37 : a.slot - 1) : a.slot >= 36 ? a.slot - 36 : a.slot;
          this.slots.delete(slot);
          return "ok";
        }
        if (a.slot === 0 && a.mode === "quick_move") {
          const grid = this.open?.type === "minecraft:crafting" ? this.open.grid : this.inventoryGrid;
          if (grid?.result) {
            this.addItem(grid.result.id, grid.result.count);
            grid.result = null;
          }
        }
        return "ok";
      }
      default:
        throw new BridgeError({ code: "unknown_method", message: `fake: ${method}` });
    }
  }

  inventoryGrid: { result: { id: string; count: number } | null } | null = null;
  /** What a station's menu click holds on the cursor. */
  cursor: { id: string; count: number } | null = null;

  private isStation(): boolean {
    return this.open?.type === "minecraft:smoker" || this.open?.type === "minecraft:furnace";
  }

  /** The open smoker or furnace, with all its input cooked that its fuel burns for (1.5 items a plank, 8 a coal). */
  private cookStation(): Map<number, { id: string; count: number }> {
    const k = key(this.open!.pos!);
    let st = this.containers.get(k);
    if (!st) this.containers.set(k, (st = new Map()));
    const input = st.get(0);
    const fuel = st.get(1);
    const made = RAW_COOKED[input?.id ?? ""] ?? (this.open!.type === "minecraft:furnace" ? FURNACE_ONLY[input?.id ?? ""] : undefined);
    if (input && fuel && made) {
      const per = /coal|charcoal/.test(fuel.id) ? 8 : 1.5;
      const n = Math.min(input.count, Math.floor(fuel.count * per));
      if (n > 0) {
        const burnt = Math.ceil(n / per);
        if (fuel.count - burnt > 0) st.set(1, { id: fuel.id, count: fuel.count - burnt });
        else st.delete(1);
        if (input.count - n > 0) st.set(0, { id: input.id, count: input.count - n });
        else st.delete(0);
        const out = st.get(2);
        st.set(2, { id: made, count: (out?.count ?? 0) + n });
      }
    }
    return st;
  }
}

/** Raw food and what a smoker makes of it (the fake station's recipes). */
const RAW_COOKED: Record<string, string> = {
  "minecraft:beef": "minecraft:cooked_beef",
  "minecraft:mutton": "minecraft:cooked_mutton",
  "minecraft:porkchop": "minecraft:cooked_porkchop",
  "minecraft:chicken": "minecraft:cooked_chicken",
};

/** Ore only a furnace smelts (a smoker leaves it as it is). */
const FURNACE_ONLY: Record<string, string> = { "minecraft:raw_iron": "minecraft:iron_ingot" };

/** Vanilla-like recipes for the planner and craft tests. */
export function vanillaRecipes(): Recipe[] {
  const planks = ["minecraft:oak_planks", "minecraft:birch_planks", "minecraft:spruce_planks"];
  return [
    { ref: "d:1", known: true, type: "crafting", result: { id: "minecraft:oak_planks", count: 4 }, ingredients: [["minecraft:oak_log"]], width: 1, height: 1 },
    { ref: "d:2", known: true, type: "crafting", result: { id: "minecraft:birch_planks", count: 4 }, ingredients: [["minecraft:birch_log"]], width: 1, height: 1 },
    { ref: "d:3", known: true, type: "crafting", result: { id: "minecraft:stick", count: 4 }, ingredients: [planks, planks], width: 1, height: 2 },
    { ref: "d:4", known: true, type: "crafting", result: { id: "minecraft:crafting_table", count: 1 }, ingredients: [planks, planks, planks, planks], width: 2, height: 2 },
    { ref: "d:5", known: true, type: "crafting", result: { id: "minecraft:wooden_pickaxe", count: 1 }, ingredients: [planks, planks, planks, ["minecraft:stick"], ["minecraft:stick"]], width: 3, height: 3 },
    { ref: "d:6", known: true, type: "crafting", result: { id: "minecraft:stone_pickaxe", count: 1 }, ingredients: [["minecraft:cobblestone"], ["minecraft:cobblestone"], ["minecraft:cobblestone"], ["minecraft:stick"], ["minecraft:stick"]], width: 3, height: 3 },
    { ref: "d:7", known: false, type: "crafting", result: { id: "minecraft:iron_pickaxe", count: 1 }, ingredients: [["minecraft:iron_ingot"], ["minecraft:iron_ingot"], ["minecraft:iron_ingot"], ["minecraft:stick"], ["minecraft:stick"]], width: 3, height: 3 },
    { ref: "d:8", known: true, type: "smelting", result: { id: "minecraft:iron_ingot", count: 1 }, ingredients: [["minecraft:raw_iron"]] },
    { ref: "d:9", known: true, type: "crafting", result: { id: "minecraft:iron_ingot", count: 9 }, ingredients: [["minecraft:iron_block"]], width: 1, height: 1 },
    { ref: "d:10", known: true, type: "crafting", result: { id: "minecraft:iron_block", count: 1 }, ingredients: Array.from({ length: 9 }, () => ["minecraft:iron_ingot"]), width: 3, height: 3 },
    { ref: "d:11", known: true, type: "crafting", result: { id: "minecraft:iron_ingot", count: 1 }, ingredients: Array.from({ length: 9 }, () => ["minecraft:iron_nugget"]), width: 3, height: 3 },
    { ref: "d:12", known: true, type: "crafting", result: { id: "minecraft:iron_nugget", count: 9 }, ingredients: [["minecraft:iron_ingot"]], width: 1, height: 1 },
  ];
}
