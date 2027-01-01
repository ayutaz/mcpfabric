/**
 * MCP tools of the agent runtime. Unlike the bridge catalogue (`../tools.ts`), these run in the
 * server: they read and write long-term memory and start background jobs. Output is compact text
 * built for model context — ids to cite, distances, ages — rather than raw JSON.
 */
import { randomUUID } from "node:crypto";

import { z } from "zod";

import type { BlockProbe, NearbyEntity } from "./body.js";
import { compilePlan, formatPlanSummary, lint, type Plan } from "./build.js";

import {
  distance,
  fmtDistance,
  fmtItems,
  fmtPos,
  fmtSeen,
  fullId,
  horizontalDistance,
  shortDim,
  shortId,
  type Located,
  type Pos,
} from "./format.js";
import { ACT, OVERWRITE, READ, STEER, WRITE, type ToolAnnotations } from "../tools.js";
import { describe, facing, relative } from "./egocentric.js";
import { formatGoalTree, GOAL_STATUSES, isOpen } from "./goals.js";
import { formatJob, JobFailure, type JobContext } from "./jobs.js";
import { formatMemory, MEMORY_KINDS, MEMORY_STATUSES, SentLedger, type Memory, type MemoryKind } from "./memory.js";
import { formatObserveReport } from "./observe.js";
import { SPAWNER_KEY, blazeStand, leaveSpawner, noteBlazes } from "./blaze.js";
import { enderPocket } from "./ender.js";
import { bedBomb, breakCagedCrystals, findStronghold, locateStronghold, shootCrystals } from "./end.js";
import { exploreStronghold } from "./stronghold.js";
import { netherSearch, noteEndermen } from "./nether.js";
import { branchMine, digTunnel } from "./mine.js";
import { castPortal } from "./portal.js";
import { cookFood } from "./cook.js";
import { collectRecipes, formatPlan, plan } from "./planner.js";
import type { AgentRuntime } from "./runtime.js";
import { bedLeftBehind, holdKills, shieldNote, shieldWear, buildStructure, collect, containerItems, craft, digInFromMobs, digUp, explore, fight, leavePestShelter, missingBasics, openContainerAt, pickUpItemsAt, recordContainer, sleepInBed, travel, verifyPlan } from "./skills.js";
import { chunkOf, renderMap, type MapMarker } from "./worldmap.js";
import { briefSkills } from "../script/skills.js";

/** Per-MCP-session state. */
export class AgentSession {
  /** Owner id of the jobs this session starts. */
  readonly id = randomUUID();
  readonly ledger = new SentLedger();
  /** Set while queue_next runs a job tool: the job is queued behind the running one instead of started. */
  queueing = false;
}

export interface AgentToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
  annotations: ToolAnnotations;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (rt: AgentRuntime, session: AgentSession, args: any) => Promise<string>;
}

const coords = {
  x: z.number().describe("X coordinate."),
  y: z.number().describe("Y coordinate."),
  z: z.number().describe("Z coordinate."),
};

const waitSeconds = z
  .number()
  .min(0)
  .max(50)
  .optional()
  .describe(
    "Block up to this many seconds for the job to finish before returning (default 0: return at once). With the mod's reflexes on, returns early on death, damage or low air.",
  );

const planKey = (name: string) => `build.plan.${name}`;

async function loadPlan(rt: AgentRuntime, name: string): Promise<Plan> {
  const plan = rt.kv.get<Plan>(await rt.world(), planKey(name));
  if (!plan) throw new Error(`no plan named "${name}"; create it with build_plan`);
  return plan;
}

/** A context for one-shot helpers that run outside a job. */
function inlineContext(): JobContext {
  const abort = new AbortController();
  return {
    signal: abort.signal,
    log: () => {},
    progress: () => {},
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    checkpoint: () => {},
  };
}

async function hereOrNull(rt: AgentRuntime): Promise<Located | null> {
  try {
    return (await rt.here()).at;
  } catch {
    return null;
  }
}

async function startJob(
  rt: AgentRuntime,
  session: AgentSession,
  kind: string,
  summary: string,
  wait: number | undefined,
  body: (ctx: JobContext) => Promise<string>,
): Promise<string> {
  const inner = PORTAL_JOBS.has(kind) ? body : stayInDimension(rt, body);
  const run = digInWhenLow(rt, async (ctx) => {
    await leavePestShelter(rt, ctx);
    return inner(ctx);
  });
  if (session.queueing) {
    const job = rt.jobs.queue(kind, summary, run, session.id);
    return job.state === "queued"
      ? `${formatJob(job)}\n(starts by itself when the running job ends done; dropped if it fails or is cancelled. job_status follows the running job)`
      : `${formatJob(job)}\n(no job was running: started now) ${FOLLOW}`;
  }
  const job = rt.jobs.start(kind, summary, run, session.id);
  void rt.body.itemCounts().then((c) => ITEMS_AT_START.set(job, c)).catch(() => undefined);
  if (!wait) return `${formatJob(job)}\n${FOLLOW}`;
  return (await waitText(rt, session, job.id, wait, kind)) ?? formatJob(job);
}

const FOLLOW = "(poll job_status to follow it; job_cancel stops it)";

/**
 * A job stopped for safety (low health) with a monster at arm's length digs the player in before it ends, instead
 * of leaving the player standing there while the model works out what to do (see digInFromMobs).
 */
function digInWhenLow(rt: AgentRuntime, run: (ctx: JobContext) => Promise<string>): (ctx: JobContext) => Promise<string> {
  return async (ctx) => {
    try {
      const out = await run(ctx);
      // fight ends "done" at low health once nothing is at arm's length: the monster a step off, about to come back
      if (!/^stopped at health \d+ once nothing was at arm's length/.test(out)) return out;
      const dug = await digInFromMobs(rt, ctx).catch(() => "");
      return dug ? `${out}; ${dug}` : out;
    } catch (err) {
      if (!(err instanceof JobFailure) || !err.message.startsWith("stopped for safety: health")) throw err;
      const dug = await digInFromMobs(rt, ctx).catch(() => "");
      if (!dug) throw err;
      throw new JobFailure(`${err.message}; ${dug}`);
    }
  };
}

/** The lowest minHealth a fight or blaze_stand keeps in the Nether. */
const NETHER_MIN_HEALTH = 6;

/**
 * In the Nether a fight or blaze_stand asked to go on down to health 1-5 stops at NETHER_MIN_HEALTH all the same: a
 * blaze fireball or a wither skeleton's blow takes 5 to 8, so a lower limit is a death before the job can stop. The
 * model asked for 1 to 3 in 62 such jobs in one day (R2 34 times); D4 (12-18 01:49 and 02:40) died in two of them.
 */
async function netherFloor(rt: AgentRuntime, ctx: JobContext, minHealth: number): Promise<number> {
  if (minHealth >= NETHER_MIN_HEALTH) return minHealth;
  if (!/the_nether$/.test((await rt.body.self().catch(() => undefined))?.dimension ?? "")) return minHealth;
  ctx.log(`minHealth ${minHealth} raised to ${NETHER_MIN_HEALTH} in the Nether: one fireball or wither skeleton blow takes 5 to 8`);
  return NETHER_MIN_HEALTH;
}

/** Jobs that may take the player through a portal on purpose (travel_to a portal place). */
const PORTAL_JOBS = new Set(["travel", "cast_portal"]);

/**
 * A job that is not about portals fails once the player is in another dimension. 12-13: in drill D1 a branch_mine
 * for iron at y -50 started beside the Overworld portal at y -52; its tunnel walked through the portal, and in the
 * Nether it went on digging down toward y -50, into a lava lake.
 */
function stayInDimension(rt: AgentRuntime, run: (ctx: JobContext) => Promise<string>): (ctx: JobContext) => Promise<string> {
  return async (ctx) => {
    const start = (await rt.body.self()).dimension;
    let moved: string | undefined;
    const timer = setInterval(() => {
      rt.body.self().then((s) => {
        if (s.dimension && s.dimension !== start) moved ??= s.dimension;
      }).catch(() => undefined);
    }, 1000);
    const check = () => {
      if (moved) {
        void rt.body.navStop().catch(() => undefined);
        throw new JobFailure(`you went through a portal into ${moved} in the middle of the job (it began in ${start}): stopped here; look around before anything else`);
      }
    };
    const guarded: JobContext = {
      signal: ctx.signal,
      log: (m) => ctx.log(m),
      progress: (m) => ctx.progress(m),
      checkpoint: () => {
        ctx.checkpoint();
        check();
      },
      sleep: async (ms) => {
        await ctx.sleep(ms);
        check();
      },
    };
    try {
      return await run(guarded);
    } finally {
      clearInterval(timer);
    }
  };
}

/** Block on a job, waking early on danger when the mod's reflexes are on, and describe it. */
async function waitText(
  rt: AgentRuntime,
  session: AgentSession,
  id: number | undefined,
  wait: number,
  kind?: string,
): Promise<string | undefined> {
  const k = kind ?? rt.jobs.get(id, session.id)?.kind ?? "";
  const watch = wait > 0 ? await rt.jobWatch(k) : undefined;
  const { job, woke } = await rt.jobs.waitWatched(id, wait * 1000, session.id, watch);
  if (!job) return undefined;
  const text = formatJob(job);
  if (woke) return `${text}\nwoke early: ${woke}. The job is still running: deal with it (fight, flee, eat, job_cancel) or job_status to keep waiting.`;
  if (job.state === "running") return `${text}\n${FOLLOW}`;
  if (job.state === "queued") return text;
  const now = await afterJob(rt, job).catch(() => "");
  if (!now) return text;
  // under the result, before the job's log (up to 8 lines), where it is read
  const at = text.indexOf("\nlog:");
  return at < 0 ? `${text}\n${now}` : `${text.slice(0, at)}\n${now}${text.slice(at)}`;
}

/** The inventory as a job started (startJob), for the items it gained and used up. */
const ITEMS_AT_START = new WeakMap<object, Record<string, number>>();

/**
 * The state a job ended in, under its result: where the player is, health and food, the monsters within 16 and the
 * items the job gained or used up. In a3-dragon@E1 (14 h) the model followed a finished job with get_self,
 * surroundings or get_inventory 145 times, each a model call while the player stood still.
 */
export async function afterJob(rt: AgentRuntime, job: object): Promise<string> {
  const [self, mobs, counts] = await Promise.all([
    rt.body.self(),
    rt.body.entities(16, ["hostile"]).catch(() => [] as NearbyEntity[]),
    rt.body.itemCounts().catch(() => undefined),
  ]);
  const near = mobs.filter((e) => e.kind === "hostile").sort((a, b) => a.distance - b.distance);
  const mobText = near.length === 0
    ? "none"
    : near.slice(0, 4).map((e) => `${shortId(e.type)} ${Math.round(e.distance)}m`).join(", ") + (near.length > 4 ? ` +${near.length - 4}` : "");
  const parts = [
    `now: ${fmtPos(self)} in ${shortId(self.dimension || "?")}`,
    `health ${Math.round(self.health)}/${Math.round(self.maxHealth || 20)}`,
    `food ${self.food}`,
    `hostile within 16: ${mobText}`,
  ];
  // A full inventory picks nothing up, and nothing says so: E2 (2027-01-01) took 35 minutes to see why its pearls
  // stayed on the ground.
  const used = await rt.body.inventory().then((inv) => [...inv.hotbar, ...inv.main].filter((it) => it.slot >= 0 && it.slot <= 35).length).catch(() => 0);
  // What to throw, said where the model reads it: A3 E2 (12-31 21:38) and E4 (01-01 23:47) threw twelve whole stacks in
  // the Nether on "throw away blocks you do not need", arrows among them (256 -> 64).
  if (used >= 36) parts.push("inventory FULL: nothing can be picked up — throw away only stone-like blocks (diorite, andesite, granite, gravel, tuff, netherrack, nether bricks, soul sand, dirt; cobblestone last, keeping about 64 cobblestone or netherrack for walls and pillars), never arrows, beds, ender eyes or pearls, food, flint and steel, the water bucket or the shield");
  const before = ITEMS_AT_START.get(job);
  if (before && counts) {
    const delta = [...new Set([...Object.keys(before), ...Object.keys(counts)])]
      .map((id) => [id, (counts[id] ?? 0) - (before[id] ?? 0)] as const)
      .filter(([, d]) => d !== 0)
      .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]));
    if (delta.length > 0) {
      const shown = delta.slice(0, 6).map(([id, d]) => `${d > 0 ? "+" : ""}${d} ${shortId(id)}`).join(", ");
      parts.push(`items: ${shown}${delta.length > 6 ? ` +${delta.length - 6} more` : ""}`);
    }
  }
  return parts.join(" · ");
}

export function markersFor(memories: Memory[]): MapMarker[] {
  const markers: MapMarker[] = [];
  for (const m of memories) {
    if (!m.pos || m.status === "gone") continue;
    let glyph: string | undefined;
    let label = "";
    if (m.tags.includes("base") || m.tags.includes("home")) [glyph, label] = ["B", "base"];
    else if (m.kind === "event" && m.tags.includes("death")) [glyph, label] = ["!", "death"];
    else if (m.tags.includes("portal")) [glyph, label] = ["P", "portal"];
    else if (m.kind === "container") [glyph, label] = ["C", "storage"];
    else if (m.tags.includes("workstation")) [glyph, label] = ["W", "workstation"];
    else if (m.kind === "place" && !m.auto) [glyph, label] = ["+", "remembered place"];
    if (glyph) markers.push({ x: m.pos.x, z: m.pos.z, glyph, label });
  }
  const rank = "B!P+CW";
  return markers.sort((a, b) => rank.indexOf(a.glyph) - rank.indexOf(b.glyph));
}

/** A string that spells a number, a boolean or a JSON list/object, as that value; anything else as it is. */
function coerceArg(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const s = v.trim();
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if (s === "true" || s === "false") return s === "true";
  if (/^[[{]/.test(s)) {
    try {
      return JSON.parse(s);
    } catch {
      return v;
    }
  }
  return v;
}

/** The tools that run as background jobs (queue_next takes these). */
const JOB_TOOLS = [
  "travel_to", "dig_up", "explore", "collect_blocks", "craft_item", "cook_food", "fight", "sleep_in_bed", "cast_portal",
  "locate_stronghold", "find_stronghold", "explore_stronghold", "find_fortress", "find_warped_forest", "shoot_crystals", "break_cages", "bed_bomb", "build_structure", "branch_mine", "dig_tunnel", "blaze_stand", "leave_spawner", "ender_pocket", "pick_up_items",
] as const;

/** job_cancel leaves a blaze_stand running with this many blazes within 16 blocks, unless forced. */
const CANCEL_GUARD_BLAZES = 6;

export const AGENT_TOOLS: AgentToolDef[] = [
  // ===== orientation =========================================================================
  {
    name: "agent_brief",
    title: "Agent brief (resume here)",
    description:
      "One-call situation report for resuming work after a restart or context loss: world id, your position/vitals/inventory, the active goal path, the running job, saved script skills, what was last seen in containers within 48 blocks (a furnace left smelting), remembered places nearby, a bed left standing within 24 blocks while you carry none, basic tools you lack (pickaxe, bed) or a pickaxe nearly worn out, a shield gone or nearly worn out with no spare, and a small map. Call this first in a new session.",
    inputSchema: {},
    annotations: READ,
    run: async (rt, session) => {
      const world = await rt.world();
      const { self, at } = await rt.here();
      const counts = await rt.body.itemCounts().catch(() => ({}));
      const lines = [
        `# brief · world ${world} · memory ${rt.memory.count(world)} entries · map ${rt.map.count(world)} chunks`,
        `you: ${fmtPos(at)} ${shortDim(at.dim)} · health ${self.health.toFixed(0)}/${self.maxHealth.toFixed(0)} · food ${self.food} · ${self.gameMode}`,
        `inventory: ${fmtItems(counts, 20) || "empty"}`,
      ];
      const bed = await bedLeftBehind(rt, at, counts).catch(() => undefined);
      if (bed) lines.push(bed);
      const inv = await rt.body.inventory().catch(() => undefined);
      const uses = inv && [...inv.hotbar, ...inv.main]
        .filter((s) => /_pickaxe$/.test(s.id) && s.maxDamage)
        .map((s) => s.maxDamage! - (s.damage ?? 0));
      const missing = missingBasics(counts, at.dim, bed !== undefined, uses && uses.length > 0 ? Math.max(...uses) : undefined);
      if (missing) lines.push(missing);
      // The shield, read from the hands and the pack, so that a new session knows it broke or is nearly worn out with
      // no spare (SH1 12-31 practice: it broke as a health stop ended the session, and the next one was told nothing).
      const wear = await shieldWear(rt).catch(() => undefined);
      if (wear && (!wear.held ? !wear.spares : !wear.spares && wear.left !== undefined && wear.left <= 20)) lines.push(`shield: ${shieldNote(wear)}`);
      const next = rt.goals.next(world);
      const goals = rt.goals.all(world);
      if (next) {
        const path = [...next.path, next.goal].map((g) => `#${g.id} ${g.title}`).join(" › ");
        lines.push(`goal: ${path}${next.goal.doneWhen ? ` (done when: ${next.goal.doneWhen})` : ""} · ${goals.filter((g) => isOpen(g.status)).length} open`);
      } else {
        lines.push(goals.length ? "goals: all closed — add the next one with goal_add" : "goals: none yet — set one with goal_add");
      }
      const job = rt.jobs.running();
      if (job) lines.push(job.owner === undefined || job.owner === session.id ? formatJob(job) : "job: another MCP session is running one");
      const skills = rt.scripts ? briefSkills(rt.skills.list(world)) : undefined;
      if (skills) lines.push(skills);
      // What was left cooking or stored close by, always (12-12: four raw gold sat in a furnace 17 blocks away and the
      // next session, not told, said "no gold and no furnace" and set off to mine more).
      const stocked = rt.memory
        .recall(world, { near: at, radius: 48, limit: 12, kinds: ["container"] })
        .filter((s) => !!s.memory.body && !/^\s*empty\s*$/.test(s.memory.body))
        .slice(0, 4);
      if (stocked.length > 0) {
        lines.push(`left in containers near you: ${stocked.map((s) => `${s.memory.title}${s.memory.pos ? ` @ ${fmtPos(s.memory.pos)}` : ""}${s.distance !== undefined ? ` (${fmtDistance(s.distance)})` : ""}: ${s.memory.body!.replace(/\s+/g, " ").slice(0, 80)}`).join(" · ")}`);
        // No pickaxe, and what makes one is in a container by you: R2 (12-17 02:29) woke by its bed with oak_planks×13
        // in the furnace beside it, went on with nothing, and dug a staircase by hand at 50 seconds a step.
        const noPickaxe = !Object.entries(counts as Record<string, number>).some(([id, n]) => /_pickaxe$/.test(id) && n > 0);
        const kit = noPickaxe ? stocked.find((s) => s.memory.pos && /_pickaxe|_planks|_log|stick/.test(s.memory.body ?? "")) : undefined;
        // Still there: R2 (12-17 03:24 and 03:50) went twice to a furnace that was gone.
        const still = kit ? (await rt.body.blocks([kit.memory.pos!]).catch(() => []))[0] : undefined;
        if (kit && still && still.loaded && /chest|barrel|furnace|smoker|shulker|hopper|dropper|dispenser/.test(still.id ?? "")) {
          lines.push(`no pickaxe, but the ${kit.memory.title} @ ${fmtPos(kit.memory.pos!)} holds what makes one: open_container there and container_transfer {"direction": "take"}, then craft a wooden_pickaxe (3 planks, 2 sticks) before anything else; never dig by hand`);
        }
      }
      const nearby = rt.memory.recall(world, { near: at, radius: 160, limit: 8, kinds: ["place", "container", "note", "skill"] });
      if (nearby.length > 0) {
        lines.push("nearby memory:");
        for (const s of nearby) {
          lines.push(`  ${formatMemory(s.memory, { ...(s.distance !== undefined ? { distance: s.distance } : {}), bodyChars: 90 }).replace(/\n/g, "\n  ")}`);
          session.ledger.mark(s.memory);
        }
      }
      const radius = 5;
      const { cx, cz } = chunkOf(at);
      const chunks = rt.map.around(world, at.dim, cx, cz, radius);
      if (chunks.size > 0) {
        const marks = markersFor(rt.memory.inBox(world, at.dim, at.x - radius * 16 - 16, at.x + radius * 16 + 16, at.z - radius * 16 - 16, at.z + radius * 16 + 16));
        lines.push(renderMap(chunks, at, radius, marks));
      } else {
        lines.push("map: nothing mapped here yet — run observe");
      }
      return lines.join("\n");
    },
  },
  {
    name: "observe",
    title: "Observe surroundings",
    description:
      "Scan the loaded chunks around you (client-side, works in multiplayer) and update long-term state: the chunk map, remembered workstations/containers/portals/beds (new ones are added, vanished ones marked gone) and ore/wood counts. Optionally locate specific blocks with `find`. Cheap; call it after moving somewhere new.",
    inputSchema: {
      radius: z.number().int().min(1).max(12).optional().default(6).describe("Scan radius in chunks (clamped to what is loaded)."),
      find: z.array(z.string()).optional().describe('Block ids to locate, e.g. ["iron_ore","deepslate_iron_ore"].'),
    },
    annotations: STEER,
    run: async (rt, _s, args: { radius: number; find?: string[] }) => {
      const find = args.find?.map(fullId);
      const { scan, report, at } = await rt.observe({ radius: args.radius, ...(find ? { find, findLimit: 24 } : {}) });
      let text = formatObserveReport(report, at);
      if (find) {
        const found = (scan.found ?? []).sort((a, b) => distance(a, at) - distance(b, at));
        text += found.length
          ? `\nfound: ${found.slice(0, 12).map((b) => `${shortId(b.id)} @ ${fmtPos(b)} (${fmtDistance(distance(b, at))}${b.exposed === false ? ", buried" : ""})`).join(" · ")}${found.length > 12 ? ` +${found.length - 12} more` : ""}`
          : `\nfound: no ${find.map(shortId).join("/")} in the scanned area`;
      }
      return text;
    },
  },
  {
    name: "map_view",
    title: "Show the explored map",
    description:
      "North-up ASCII map of explored chunks around you (1 character = 1 chunk) with remembered places overlaid: base, deaths, portals, storage, workstations, rare ores. Unexplored chunks show as '?'.",
    inputSchema: {
      radius: z.number().int().min(2).max(24).optional().default(10).describe("Radius in chunks."),
    },
    annotations: READ,
    run: async (rt, _s, args: { radius: number }) => {
      const world = await rt.world();
      const { at } = await rt.here();
      const { cx, cz } = chunkOf(at);
      const chunks = rt.map.around(world, at.dim, cx, cz, args.radius);
      const span = args.radius * 16 + 16;
      const marks = markersFor(rt.memory.inBox(world, at.dim, at.x - span, at.x + span, at.z - span, at.z + span));
      return renderMap(chunks, at, args.radius, marks);
    },
  },

  {
    name: "surroundings",
    title: "What is around me, relative to my view",
    description:
      "Nearby mobs, players, dropped items, objects (a thrown eye of ender with the direction it flies, end crystals) and points of interest (containers, workstations, beds, portals), and optionally blocks you name, described relative to where you look: \"zombie: 5 ahead, 2 right · 5.4 m (1 o'clock)\". Easier to act on than world coordinates; each line still ends with the coordinates for tools that need them. Client side, works in multiplayer; needs enableVision.",
    inputSchema: {
      radius: z.number().int().min(4).max(48).optional().default(16).describe("Search radius in blocks."),
      find: z.array(z.string()).max(8).optional().describe('Block ids to locate as well, e.g. ["oak_log","iron_ore"].'),
      limit: z.number().int().min(1).max(40).optional().default(12).describe("Lines per section."),
    },
    annotations: READ,
    run: async (rt, _s, args: { radius: number; find?: string[]; limit: number }) => {
      const self = await rt.body.self();
      const eye = { x: self.x, y: self.y, z: self.z, yaw: self.yaw };
      const line = (label: string, p: Pos) => `  ${label}: ${describe(relative(eye, p))} · ${fmtPos(p)}`;
      const near = (p: Pos) => distance(p, self) <= args.radius;
      const lines = [`facing ${facing(self.yaw)} at ${fmtPos(self)} · ${self.inWater ? "in water" : self.onGround ? "on ground" : "in the air"}`];

      const entities = (await rt.body.entities(args.radius)).sort((a, b) => a.distance - b.distance);
      await noteBlazes(rt, self.dimension, entities.filter((e) => e.kind === "hostile"));
      await noteEndermen(rt, self.dimension, entities.filter((e) => e.kind === "hostile" && Math.abs(e.y - self.y) <= 8));
      const groups: [string, typeof entities][] = [
        ["hostile", entities.filter((e) => e.kind === "hostile")],
        ["players", entities.filter((e) => e.kind === "player")],
        ["passive", entities.filter((e) => e.kind === "passive")],
        ["items", entities.filter((e) => e.kind === "item")],
        ["objects", entities.filter((e) => e.kind === "object")],
      ];
      for (const [name, list] of groups) {
        if (list.length === 0) continue;
        lines.push(`${name}:`);
        for (const e of list.slice(0, args.limit)) {
          const label = e.item ? `${e.item.count} ${shortId(e.item.id)}` : `${shortId(e.type)}${e.health !== undefined ? ` ${e.health.toFixed(0)}hp` : ""}`;
          lines.push(line(label, e) + (e.item ? "" : ` · uuid ${e.uuid}`) + flying(e));
        }
        if (list.length > args.limit) lines.push(`  +${list.length - args.limit} more`);
      }

      const find = args.find?.map(fullId);
      const scan = await rt.body.scan({ radius: Math.min(3, Math.ceil(args.radius / 16)), ...(find ? { find, findLimit: 64 } : {}) });
      const pois = scan.pois.filter(near).sort((a, b) => distance(a, self) - distance(b, self));
      if (pois.length) {
        lines.push("places:");
        for (const p of pois.slice(0, args.limit)) lines.push(line(shortId(p.id), p));
      }
      if (find) {
        const found = (scan.found ?? []).filter(near).sort((a, b) => distance(a, self) - distance(b, self));
        lines.push(found.length ? "blocks:" : `blocks: no ${find.map(shortId).join("/")} within ${args.radius}`);
        for (const b of found.slice(0, args.limit)) lines.push(line(`${shortId(b.id)}${b.exposed === false ? " (buried)" : ""}`, b));
      }
      if (lines.length === 1) lines.push(`nothing notable within ${args.radius} blocks`);
      // Said where it is read: with blazes listed above, the models kept walking the open fortress floor or pillaring
      // up to look for the spawner, and died there (R2 12-13: a blaze 10 m off at 23:44, a seven-block pillar at
      // 23:50, a fall to death at 23:55), with blaze_stand in their instructions.
      if (/the_nether$/.test(self.dimension) && entities.some((e) => e.kind === "hostile" && /blaze$/.test(e.type))) {
        lines.push("→ a blaze is in sight: start blaze_stand now — it walls you in where you stand and fights them there. Do not walk out into the open toward it or pillar up to look around.");
      }
      return lines.join("\n");
    },
  },

  // ===== memory ==============================================================================
  {
    name: "remember",
    title: "Remember something",
    description:
      "Store a long-term memory for this world: a note (facts, player requests, plans), a place worth returning to (base, village, cave entrance — tag 'base' marks home on the map), an event, or a skill (a procedure that worked). Places default to your current position.",
    inputSchema: {
      kind: z.enum(MEMORY_KINDS).optional().default("note"),
      title: z.string().min(1).max(120),
      body: z.string().max(4000).optional().describe("Details."),
      tags: z.array(z.string()).optional().describe('Short tags, e.g. ["base"], ["danger","lava"].'),
      here: z.boolean().optional().describe("Attach your current position (default: true for places)."),
      x: z.number().optional(),
      y: z.number().optional(),
      z: z.number().optional(),
      dimension: z.string().optional(),
      importance: z.number().min(0).max(1).optional().describe("0..1, default 0.5."),
    },
    annotations: ACT,
    run: async (rt, session, args) => {
      const world = await rt.world();
      let pos: Located | undefined;
      if (args.x !== undefined && args.y !== undefined && args.z !== undefined) {
        const dim = args.dimension ? fullId(args.dimension) : (await rt.here()).at.dim;
        pos = { dim, x: args.x, y: args.y, z: args.z };
      } else if (args.here ?? args.kind === "place") {
        pos = (await rt.here()).at;
      }
      const m = rt.memory.add(world, {
        kind: args.kind as MemoryKind,
        title: args.title,
        ...(args.body ? { body: args.body } : {}),
        ...(args.tags ? { tags: args.tags } : {}),
        ...(pos ? { pos } : {}),
        ...(args.importance !== undefined ? { importance: args.importance } : {}),
      });
      session.ledger.mark(m);
      return `remembered #${m.id} ${m.kind} "${m.title}"${m.pos ? ` @ ${fmtPos(m.pos)} ${shortDim(m.pos.dim)}` : ""}`;
    },
  },
  {
    name: "recall",
    title: "Search memory",
    description:
      "Search long-term memory (full-text, BM25) ranked with proximity, recency and importance. Also reports chunks where matching ores/logs were counted and storage holding matching items. Without a query, lists what is remembered near you. Pass ids for full entries. Entries this session already received are listed as 'already sent' — pass fresh:true to repeat them.",
    inputSchema: {
      query: z.string().optional().describe('Free text, e.g. "iron", "village", "where did I leave diamonds".'),
      kind: z.enum(MEMORY_KINDS).optional(),
      tags: z.array(z.string()).optional(),
      radius: z.number().min(1).optional().describe("Only memories within this many blocks of you."),
      limit: z.number().int().min(1).max(50).optional().default(10),
      ids: z.array(z.number().int()).optional().describe("Fetch these entries in full."),
      includeGone: z.boolean().optional().describe("Include places marked gone."),
      fresh: z.boolean().optional().describe("Repeat entries already sent in this session."),
    },
    annotations: READ,
    run: async (rt, session, args) => {
      const world = await rt.world();
      const here = await hereOrNull(rt);
      if (args.ids?.length) {
        const out = (args.ids as number[]).map((id) => {
          const m = rt.memory.get(world, id);
          if (!m) return `#${id}: not found`;
          session.ledger.mark(m);
          const d = here && m.pos && m.pos.dim === here.dim ? distance(here, m.pos) : undefined;
          let text = formatMemory(m, { full: true, ...(d !== undefined ? { distance: d } : {}) });
          if (m.data && Object.keys(m.data).some((k) => k !== "poi")) text += `\n    data: ${JSON.stringify(m.data)}`;
          return text;
        });
        return out.join("\n");
      }
      const results = rt.memory.recall(world, {
        ...(args.query ? { text: args.query } : {}),
        ...(args.kind ? { kinds: [args.kind] } : {}),
        ...(args.tags ? { tags: args.tags } : {}),
        ...(here ? { near: here } : {}),
        ...(args.radius !== undefined ? { radius: args.radius } : {}),
        ...(args.includeGone ? { includeGone: true } : {}),
        limit: args.limit,
      });
      const lines = [`# recall${args.query ? ` "${args.query}"` : " (nearby)"} · ${results.length} hit${results.length === 1 ? "" : "s"}`];
      const skipped: number[] = [];
      for (const r of results) {
        if (!args.fresh && session.ledger.has(r.memory)) {
          skipped.push(r.memory.id);
          continue;
        }
        session.ledger.mark(r.memory);
        lines.push(formatMemory(r.memory, r.distance !== undefined ? { distance: r.distance } : {}));
      }
      if (skipped.length) lines.push(`already sent: ${skipped.map((id) => `#${id}`).join(" ")} (fresh:true repeats them)`);
      if (args.query && here) {
        const terms = (args.query.toLowerCase().match(/[a-z0-9_]+/g) ?? []).filter((t: string) => t.length >= 3);
        const res = rt.map.findResources(world, here.dim, terms, here, 5);
        if (res.length) {
          lines.push("counted in chunk scans:");
          for (const r of res) {
            lines.push(`  ${fmtItems(r.matches, 4)} in chunk ${r.chunk.cx},${r.chunk.cz} (~${r.chunk.cx * 16 + 8} ${r.chunk.cz * 16 + 8}, ${fmtDistance(r.distance)}, ${fmtSeen(r.chunk.seenAt)})`);
          }
        }
      }
      if (lines.length === 1) lines.push("nothing found");
      return lines.join("\n");
    },
  },
  {
    name: "memory_update",
    title: "Edit or delete a memory",
    description: "Correct, re-tag, re-rate or delete a memory by id (e.g. mark a note obsolete, tag a place 'base').",
    inputSchema: {
      id: z.number().int(),
      title: z.string().min(1).max(120).optional(),
      body: z.string().max(4000).optional(),
      tags: z.array(z.string()).optional(),
      importance: z.number().min(0).max(1).optional(),
      status: z.enum(MEMORY_STATUSES).optional(),
      delete: z.boolean().optional(),
    },
    annotations: OVERWRITE,
    run: async (rt, _s, args) => {
      const world = await rt.world();
      if (args.delete) return rt.memory.delete(world, args.id) ? `deleted #${args.id}` : `#${args.id} not found`;
      const m = rt.memory.update(world, args.id, {
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.body !== undefined ? { body: args.body } : {}),
        ...(args.tags !== undefined ? { tags: args.tags } : {}),
        ...(args.importance !== undefined ? { importance: args.importance } : {}),
        ...(args.status !== undefined ? { status: args.status } : {}),
      });
      return m ? `updated ${formatMemory(m)}` : `#${args.id} not found`;
    },
  },
  {
    name: "memory_verify",
    title: "Verify remembered places",
    description:
      "Check remembered positions against the live world (like re-validating cached evidence): each place with a recorded block is reported valid, changed or gone; unloaded ones cannot be checked from here. Defaults to everything within 96 blocks.",
    inputSchema: {
      ids: z.array(z.number().int()).optional(),
      radius: z.number().min(1).max(512).optional().default(96),
    },
    annotations: STEER,
    run: async (rt, _s, args) => {
      const world = await rt.world();
      const { at } = await rt.here();
      const targets = args.ids?.length
        ? (args.ids as number[]).map((id) => rt.memory.get(world, id)).filter((m): m is Memory => !!m)
        : rt.memory.inBox(world, at.dim, at.x - args.radius, at.x + args.radius, at.z - args.radius, at.z + args.radius);
      const checkable = targets.filter((m) => m.pos && m.fingerprint && m.pos.dim === at.dim);
      if (checkable.length === 0) return "nothing to verify (no remembered blocks here)";
      const probes: BlockProbe[] = [];
      for (let i = 0; i < checkable.length; i += 500) {
        probes.push(...(await rt.body.blocks(checkable.slice(i, i + 500).map((m) => m.pos!))));
      }
      const verdicts: string[] = [];
      checkable.forEach((m, i) => {
        const p = probes[i];
        let verdict: string;
        if (!p || !p.loaded) verdict = "unloaded";
        else if (p.id === m.fingerprint) {
          rt.memory.update(world, m.id, { status: "valid", observed: true });
          verdict = "valid";
        } else {
          const status = p.air ? "gone" : "changed";
          rt.memory.update(world, m.id, { status });
          verdict = `${status} (now ${shortId(p.id ?? "?")})`;
        }
        verdicts.push(`#${m.id} ${m.title} @ ${fmtPos(m.pos!)}: ${verdict}`);
      });
      const bad = verdicts.filter((v) => !/: (valid|unloaded)$/.test(v)).length;
      return [`# verify · ${checkable.length} checked · ${bad} invalid`, ...verdicts].join("\n");
    },
  },

  // ===== goals ===============================================================================
  {
    name: "goal_add",
    title: "Add a goal",
    description:
      "Add a goal or a subgoal (with parent) to the persistent goal tree. Break big goals into concrete subgoals with a checkable doneWhen. Goals persist across sessions.",
    inputSchema: {
      title: z.string().min(1).max(160),
      parent: z.number().int().optional().describe("Parent goal id for a subgoal."),
      detail: z.string().max(2000).optional(),
      doneWhen: z.string().max(300).optional().describe('Checkable completion condition, e.g. "iron_pickaxe in inventory".'),
      priority: z.number().int().min(-10).max(10).optional().describe("Higher runs first among siblings."),
      activate: z.boolean().optional().describe("Mark it active right away."),
    },
    annotations: ACT,
    run: async (rt, _s, args) => {
      const world = await rt.world();
      const g = rt.goals.add(world, {
        title: args.title,
        parentId: args.parent ?? null,
        ...(args.detail ? { detail: args.detail } : {}),
        ...(args.doneWhen ? { doneWhen: args.doneWhen } : {}),
        ...(args.priority !== undefined ? { priority: args.priority } : {}),
        ...(args.activate ? { status: "active" as const } : {}),
      });
      const next = rt.goals.next(world);
      return `added #${g.id} [${g.status}] ${g.title}${g.parentId ? ` under #${g.parentId}` : ""}${next ? `\nnext: #${next.goal.id} ${next.goal.title}` : ""}`;
    },
  },
  {
    name: "goal_update",
    title: "Update a goal",
    description:
      "Change a goal's status (pending/active/blocked/done/failed/dropped), record its outcome, edit it, move it under another parent, or delete it with its subgoals. Returns the next goal to work on.",
    inputSchema: {
      id: z.number().int(),
      status: z.enum(GOAL_STATUSES).optional(),
      outcome: z.string().max(1000).optional().describe("What happened / why it failed / what was learned."),
      title: z.string().min(1).max(160).optional(),
      detail: z.string().max(2000).optional(),
      doneWhen: z.string().max(300).optional(),
      priority: z.number().int().min(-10).max(10).optional(),
      parent: z.number().int().nullable().optional().describe("New parent id, or null to make it a root goal."),
      delete: z.boolean().optional(),
    },
    annotations: OVERWRITE,
    run: async (rt, _s, args) => {
      const world = await rt.world();
      if (args.delete) return rt.goals.delete(world, args.id) ? `deleted #${args.id} and its subgoals` : `#${args.id} not found`;
      const g = rt.goals.update(world, args.id, {
        ...(args.status !== undefined ? { status: args.status } : {}),
        ...(args.outcome !== undefined ? { outcome: args.outcome } : {}),
        ...(args.title !== undefined ? { title: args.title } : {}),
        ...(args.detail !== undefined ? { detail: args.detail } : {}),
        ...(args.doneWhen !== undefined ? { doneWhen: args.doneWhen } : {}),
        ...(args.priority !== undefined ? { priority: args.priority } : {}),
        ...(args.parent !== undefined ? { parentId: args.parent } : {}),
      });
      const lines = [`#${g.id} [${g.status}] ${g.title}`];
      if (g.parentId && !isOpen(g.status)) {
        const siblings = rt.goals.all(world).filter((s) => s.parentId === g.parentId);
        if (siblings.every((s) => !isOpen(s.status))) lines.push(`all subgoals of #${g.parentId} are closed — close #${g.parentId} or add more`);
      }
      const next = rt.goals.next(world);
      lines.push(next ? `next: #${next.goal.id} ${next.goal.title}` : "no open goals left");
      return lines.join("\n");
    },
  },
  {
    name: "goal_list",
    title: "List goals",
    description: "The persistent goal tree with statuses; the goal to work on next is marked. Closed goals are hidden unless all=true.",
    inputSchema: { all: z.boolean().optional() },
    annotations: READ,
    run: async (rt, _s, args) => {
      const world = await rt.world();
      const goals = rt.goals.all(world);
      if (goals.length === 0) return "no goals yet — add one with goal_add";
      const next = rt.goals.next(world);
      const tree = formatGoalTree(goals, { all: !!args.all, ...(next ? { nextId: next.goal.id } : {}) });
      const detail = next?.goal.detail ? `\nnext detail: ${next.goal.detail}` : "";
      return tree + detail;
    },
  },

  // ===== planning ============================================================================
  {
    name: "plan_craft",
    title: "Plan a craft",
    description:
      "Expand an item into craft/smelt steps over the game's own recipes (vanilla and modded), using your current inventory, and list the raw materials still missing — plus remembered storage that holds them. On 1.21.2+ multiplayer only unlocked recipes are visible; singleplayer sees all.",
    inputSchema: {
      item: z.string().describe('Item id, e.g. "iron_pickaxe" or "create:cogwheel".'),
      count: z.number().int().min(1).max(4096).optional().default(1),
      knownOnly: z.boolean().optional().describe("Only use recipes you have unlocked (what craft_item can execute)."),
    },
    annotations: READ,
    run: async (rt, _s, args) => {
      const world = await rt.world();
      const item = fullId(args.item);
      const cache = await collectRecipes(item, (ids) => rt.body.recipes(ids), new Map());
      if ((cache.get(item) ?? []).length === 0) return `no recipe produces ${shortId(item)} (it must be gathered, traded or looted)`;
      const inventory = await rt.body.itemCounts();
      const p = plan(item, args.count, inventory, (id) => cache.get(id) ?? [], { knownOnly: !!args.knownOnly });
      let text = formatPlan(p);
      const missing = Object.keys(p.gather);
      if (missing.length > 0) {
        const here = await hereOrNull(rt);
        const stores = rt.memory
          .recall(world, { kinds: ["container"], limit: 100, ...(here ? { near: here } : {}) })
          .map((s) => s.memory)
          .filter((m) => missing.some((id) => ((m.data?.items as Record<string, number> | undefined)?.[id] ?? 0) > 0));
        if (stores.length > 0) {
          text += "\nin remembered storage:";
          for (const m of stores.slice(0, 5)) {
            const items = m.data!.items as Record<string, number>;
            const have = Object.fromEntries(missing.filter((id) => items[id]).map((id) => [id, items[id]!]));
            text += `\n  #${m.id} ${m.title} @ ${m.pos ? fmtPos(m.pos) : "?"}: ${fmtItems(have)} (${fmtSeen(m.observedAt)})`;
          }
        }
      }
      return text;
    },
  },
  {
    name: "get_recipes",
    title: "Get recipes for an item",
    description: "Recipes that produce an item, as reported by the game (crafting, smelting, stonecutting, smithing; vanilla and modded), with ingredient alternatives and whether you have unlocked each one.",
    inputSchema: { item: z.string() },
    annotations: READ,
    run: async (rt, _s, args) => {
      const item = fullId(args.item);
      const recipes = (await rt.body.recipes([item])).filter((r) => r.result.id === item);
      if (recipes.length === 0) return `no recipes produce ${shortId(item)}`;
      return recipes
        .slice(0, 12)
        .map((r) => {
          const ing = r.ingredients.map((alts) => (alts.length > 3 ? `${alts.slice(0, 3).map(shortId).join("|")}|…` : alts.map(shortId).join("|")));
          const shape = r.width && r.height ? ` ${r.width}×${r.height}` : "";
          return `${r.type}${shape}${r.known ? "" : " (locked)"}: ${shortId(r.result.id)}×${r.result.count} ← ${ing.join(", ")}`;
        })
        .join("\n");
    },
  },
  {
    name: "explore_next",
    title: "Suggest where to explore",
    description:
      "Best unexplored frontier chunks from the map (nearest, keeping the previous exploring direction, avoiding water) with a walkable target for each. Does not move; use travel_to, or the explore job to walk there automatically.",
    inputSchema: { count: z.number().int().min(1).max(10).optional().default(3) },
    annotations: READ,
    run: async (rt, _s, args) => {
      const world = await rt.world();
      const { at } = await rt.here();
      const heading = rt.kv.get<{ dx: number; dz: number }>(world, `explore.heading.${at.dim}`);
      const { radius, frontier } = rt.map.frontierOut(world, at.dim, at, heading ? { heading } : {});
      if (frontier.length === 0) return rt.map.count(world, at.dim) === 0 ? "the map is empty here — run observe first" : `no frontier within ${radius} chunks`;
      return frontier
        .slice(0, args.count)
        .map((f) => {
          const dir = compass(f.target.x - at.x, f.target.z - at.z);
          return `chunk ${f.cx},${f.cz} → walk to ${fmtPos(f.target)} (${fmtDistance(distance(at, f.target))} ${dir}${f.via.biome ? `, via ${shortId(f.via.biome)}` : ""})`;
        })
        .join("\n");
    },
  },

  // ===== building ============================================================================
  {
    name: "build_plan",
    title: "Save a build plan",
    description:
      "Save a structure as a plan before building it, and check the plan: palette characters map to blocks with the properties that matter (\"S\": \"oak_stairs[facing=north,half=bottom]\"), layers go bottom-up, each layer is rows north → south and each row is columns west → east. ' ' = any block (not checked), '.' = must stay empty (doorways, head room, the cell a door opens into, windows). Only the properties you write are checked later, so pin facing/half/axis/hinge where they matter. A stair climbs toward its facing: on a roof every stair faces the ridge (the north slope faces south), half=top turns it upside down. spots are places to stand (plan coordinates x = column, y = layer, z = row) that must be reachable on foot from the first one — e.g. an entrance outside, the bed, the chest. rotate turns the whole plan clockwise (properties included); origin is the lowest north-west corner after turning. Answers with size, materials vs inventory and warnings (a door opening into a wall, a torch on nothing, a stair without facing). With only name, shows a saved plan.",
    inputSchema: {
      name: z.string().min(1).max(60).regex(/^[\w.-]+$/),
      origin: z.object(coords).optional(),
      rotate: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional(),
      palette: z.record(z.string(), z.string().max(256)).optional(),
      layers: z.array(z.array(z.string().max(64)).max(64)).max(64).optional(),
      spots: z.array(z.object({ name: z.string().min(1).max(40), ...coords })).max(16).optional(),
    },
    annotations: ACT,
    run: async (rt, _s, args) => {
      const world = await rt.world();
      let plan: Plan;
      if (args.layers || args.palette || args.origin) {
        if (!args.layers || !args.palette || !args.origin) throw new Error("a new plan needs origin, palette and layers");
        const { at } = await rt.here();
        plan = {
          name: args.name,
          dim: at.dim,
          origin: args.origin,
          ...(args.rotate !== undefined ? { rotate: args.rotate } : {}),
          palette: args.palette,
          layers: args.layers,
          ...(args.spots ? { spots: args.spots } : {}),
        };
        const c = compilePlan(plan); // throws on an unknown character or a bad state
        rt.kv.set(world, planKey(plan.name), plan);
        return `saved\n${formatPlanSummary(plan.name, c, await rt.body.itemCounts(), lint(c))}`;
      }
      plan = await loadPlan(rt, args.name);
      const c = compilePlan(plan);
      return formatPlanSummary(plan.name, c, await rt.body.itemCounts(), lint(c));
    },
  },
  {
    name: "build_verify",
    title: "Check a build against its plan",
    description:
      "Compare a saved plan with the world: every block (id and the properties the plan pins, e.g. facing), every cell that must stay empty, and whether each spot can be walked to from the first one — when one cannot, it names the fewest blocks in the way. Call it after building and after every fix; build_structure repairs the plan cells itself.",
    inputSchema: { name: z.string().min(1).max(60) },
    annotations: READ,
    run: async (rt, _s, args) => (await verifyPlan(rt, await loadPlan(rt, args.name))).text,
  },
  {
    name: "build_structure",
    title: "Build a plan (job)",
    description:
      "Background job: build or repair a saved plan. It first clears cells that must be empty and blocks that are wrong (wrong block, or the right one facing the wrong way), then places the blocks bottom-up with the exact properties of the plan (choosing where to stand and how to click), the hanging and standing ones (torches, doors, ladders, beds) last, then runs build_verify. method 'place' builds like a player from the inventory (fails up front when materials are missing); 'set' writes blocks on the server (needs enableWorldWrite) without items.",
    inputSchema: {
      name: z.string().min(1).max(60),
      method: z.enum(["place", "set"]).optional().default("place"),
      maxSeconds: z.number().int().min(10).max(1800).optional().default(900),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) => {
      const plan = await loadPlan(rt, args.name);
      return startJob(rt, session, "build", `${plan.name} (${args.method})`, args.waitSeconds, (ctx) =>
        buildStructure(rt, ctx, plan, { method: args.method, maxSeconds: args.maxSeconds }),
      );
    },
  },

  // ===== jobs ================================================================================
  {
    name: "travel_to",
    title: "Travel to a position (job)",
    description:
      "Background job: go to a position (or a remembered place by id) in path-finding segments, routing around obstacles and stopping if health gets low. Walks, swims, climbs ladders, opens doors, and where needed digs through blocks and pillars up on cobblestone/dirt from the hotbar. Longer range than navigate_to. A walk of more than 16 blocks to somewhere on the surface (or of more than 96 blocks to anywhere) that starts underground in the Overworld climbs out first, rather than going on through caves. One call goes any distance (about 3 blocks a second over hills and water, so 1500 blocks take some 8 minutes): follow it with job_status rather than splitting the trip into legs. Returns a job id at once.",
    inputSchema: {
      x: z.number().optional(),
      y: z.number().optional().describe("Defaults to the mapped surface height there, else your height."),
      z: z.number().optional(),
      place: z.number().int().optional().describe("Memory id of a place to go to instead of coordinates."),
      reach: z.number().min(0.5).max(16).optional().default(2),
      sprint: z.boolean().optional().describe("Defaults to on for walks of more than 48 blocks."),
      allowDig: z.boolean().optional().default(true).describe("Dig through blocks when going around is longer."),
      allowPillar: z.boolean().optional().default(true).describe("Pillar up on throwaway blocks from the hotbar."),
      allowSwim: z.boolean().optional().default(true).describe("Swim across water."),
      minHealth: z.number().min(1).max(19).optional().describe("Stop when health falls to this (default 6). A trip to a remembered portal or bed is a retreat and goes on down to 1."),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) => {
      const world = await rt.world();
      let target: { x: number; y: number; z: number; dim?: string };
      let label: string;
      let retreat = false;
      if (args.place !== undefined) {
        const m = rt.memory.get(world, args.place);
        if (!m?.pos) throw new Error(`#${args.place} is not a remembered place`);
        target = m.pos;
        label = `#${m.id} ${m.title}`;
        // Back to a portal or a bed is how a hurt player gets away: R2 (12-14 17:11) stood at health 6 among blazes
        // with nothing to eat, travel_to the portal stopped twice "for safety", and it burned to death there.
        retreat = (m.tags ?? []).some((t) => /^(portal|bed)$/.test(t)) || /portal|\bbed\b/i.test(m.title);
      } else if (args.x !== undefined && args.z !== undefined) {
        let y = args.y;
        if (y === undefined) {
          const { at } = await rt.here();
          const { cx, cz } = chunkOf({ x: args.x, z: args.z });
          y = rt.map.get(world, at.dim, cx, cz)?.y ?? at.y;
        }
        target = { x: args.x, y: y!, z: args.z };
        label = fmtPos(target);
      } else {
        throw new Error("give x and z (and optionally y), or place");
      }
      // Not up to the blazes: R2 (12-15 20:56) had blaze_stand refuse to walk 25 m to one, then travel_to'd there
      // itself and died within 15 s among two blazes and the zombified piglins by them, the rods it held lost.
      if (!retreat && (await rt.body.self()).dimension === "minecraft:the_nether") {
        const BLAZE_KEEP_OFF = 10; // blocks, level
        const blazes = (await rt.body.entities(48, ["hostile"]).catch(() => [] as NearbyEntity[]))
          .filter((m) => m.type === "minecraft:blaze" && horizontalDistance(m, target) <= BLAZE_KEEP_OFF);
        if (blazes.length) {
          throw new Error(
            `${blazes.length} blaze${blazes.length > 1 ? "s" : ""} within ${BLAZE_KEEP_OFF} blocks of ${label} (${blazes.map((b) => fmtPos(b)).join(", ")}): ` +
              "walking up to blazes in the open is how the player dies; start blaze_stand where you stand (it walls a pocket in and the blazes come to it), or pick a spot farther off",
          );
        }
        // Nor up to the spawner, blazes in sight or not: from the fortress entrance 45 blocks off none are, and the
        // drills travel_to'd beside the spawner 22 times in a day, six of them dead within five minutes (D3 12-18 07:06
        // went to 210 60 -168, was shot down to 11 on arrival and burned there). blaze_stand tunnels in under the floor.
        const SPAWNER_KEEP_OFF = 16;
        const spawner = rt.kv.get<{ x: number; y: number; z: number }>(world, SPAWNER_KEY);
        if (spawner && horizontalDistance(spawner, target) <= SPAWNER_KEEP_OFF && Math.abs(spawner.y - target.y) <= 12) {
          throw new Error(
            `${label} is ${Math.round(horizontalDistance(spawner, target))} blocks from the blaze spawner at ${fmtPos(spawner)}: ` +
              "walking up to it over the open floor is where the blazes shoot the player down; start blaze_stand (it tunnels in under the floor to a walled stand by the spawner), or pick a spot farther off",
          );
        }
      }
      return startJob(rt, session, "travel", `to ${label}`, args.waitSeconds, (ctx) =>
        travel(rt, ctx, target, {
          reach: args.reach,
          ...(args.sprint !== undefined ? { sprint: args.sprint } : {}),
          climbFirst: true,
          allowDig: args.allowDig,
          allowPillar: args.allowPillar,
          allowSwim: args.allowSwim,
          ...(args.minHealth !== undefined ? { minHealth: args.minHealth } : retreat ? { minHealth: 1 } : {}),
          ...(args.place === undefined && args.y === undefined ? { surface: true } : {}),
        }),
      );
    },
  },
  {
    name: "pick_up_items",
    title: "Pick up the items lying around a spot (job)",
    description:
      "Background job: after a death, get your things back. Travels to x y z (sprinting), walks onto every dropped item within `radius` blocks of it (digging a step where needed) and puts on the armor it picked up (golden boots first). Dropped items vanish 5 game minutes after they fall, so start it at once. Returns a job id at once.",
    inputSchema: {
      x: z.number(),
      y: z.number(),
      z: z.number(),
      radius: z.number().min(2).max(16).optional().default(8),
      maxSeconds: z.number().int().min(10).max(600).optional().default(240),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) => {
      const spot = { x: Math.floor(args.x), y: Math.floor(args.y), z: Math.floor(args.z) };
      return startJob(rt, session, "pick_up_items", `around ${fmtPos(spot)}`, args.waitSeconds, (ctx) =>
        pickUpItemsAt(rt, ctx, spot, { radius: args.radius, maxSeconds: args.maxSeconds }));
    },
  },
  {
    name: "dig_up",
    title: "Dig straight up to the surface (job)",
    description:
      "Background job: get out of a cave, a shaft or a sealed shelter by going straight up — digs the blocks overhead and pillars on cobblestone/dirt from the hotbar, a few blocks per hop. Stops at open space above (the surface or a big cave), at the mapped surface height, after maxBlocks, or before water or lava overhead. Use it when travel_to or explore find no path from underground (one long climb is beyond the walker's search).",
    inputSchema: {
      maxBlocks: z.number().int().min(1).max(200).optional().default(80),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "dig_up", `up to ${args.maxBlocks} blocks`, args.waitSeconds, (ctx) => digUp(rt, ctx, { maxBlocks: args.maxBlocks })),
  },
  {
    name: "explore",
    title: "Explore (job)",
    description:
      "Background job: repeatedly walk to the best frontier of the map, observing as it goes (moving like travel_to, digging and pillaring where needed), and report new chunks, places and ores. Unreachable frontiers are remembered and skipped.",
    inputSchema: {
      legs: z.number().int().min(1).max(20).optional().default(4).describe("How many frontier targets to visit."),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "explore", `${args.legs} legs`, args.waitSeconds, (ctx) => explore(rt, ctx, { legs: args.legs })),
  },
  {
    name: "collect_blocks",
    title: "Collect blocks (job)",
    description:
      "Background job: find the nearest exposed blocks of the given types, walk to them, pick the best hotbar tool, mine them and pick up the drops, until `count` are broken. When none are exposed, tunnels to buried ones up to 16 blocks away (dig: false turns that off). Refuses blocks your tools cannot harvest.",
    inputSchema: {
      blocks: z.array(z.string()).min(1).describe('Block ids, e.g. ["oak_log","birch_log"] or ["iron_ore","deepslate_iron_ore"].'),
      count: z.number().int().min(1).max(256),
      radius: z.number().int().min(8).max(128).optional().default(48).describe("Search radius in blocks."),
      maxSeconds: z.number().int().min(10).max(1800).optional().default(300),
      dig: z.boolean().optional().default(true).describe("Tunnel to buried blocks and dig on the way."),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "collect", `${args.count}× ${(args.blocks as string[]).map((b) => shortId(fullId(b))).join("/")}`, args.waitSeconds, (ctx) =>
        collect(rt, ctx, { blocks: args.blocks, count: args.count, radius: args.radius, maxSeconds: args.maxSeconds, dig: args.dig }),
      ),
  },
  {
    name: "fight",
    title: "Fight nearby hostile mobs (job)",
    description:
      "Background job: equip your best sword (or axe), close in on the nearest hostile mob and melee it on the weapon's cooldown, then the next one, until none is left within `radius`. Stops when health falls to `minHealth`. Skips creepers unless `creepers` is true. Leaves zombified piglins, piglins and endermen alone unless they are named in `types`: one hit turns them (and a zombified piglin's whole group) on you. With `types` it also hunts those animals (e.g. [\"sheep\"] for wool, [\"cow\"] for food). Use it when a mob is close instead of attacking by hand. With hold true it does not move: from a roofed alcove by a blaze spawner (or under a 2-high roof against endermen) it hits only what comes within reach, eats when hungry or hurt, picks up blaze rods and ender pearls within 6 blocks and steps back, and runs until maxSeconds rather than until the area is clear. Holding with types [\"enderman\"] it also looks endermen in the eyes to draw them to you; with types [\"ender_dragon\"] beside the exit portal it hits the dragon when it perches. To hunt for food far from where animals were already eaten, pass types [\"cow\",\"pig\",\"sheep\",\"chicken\"] with seek 6 and maxSeconds 300: it explores until it finds them and picks up the meat.",
    inputSchema: {
      radius: z.number().int().min(3).max(32).optional().default(12).describe("Search radius in blocks."),
      types: z.array(z.string()).optional().describe('Only these mob types, e.g. ["zombie"]; animals count too, e.g. ["sheep"].'),
      maxSeconds: z.number().int().min(5).max(900).optional().default(60),
      minHealth: z.number().min(1).max(19).optional().default(6),
      creepers: z.boolean().optional().default(false),
      hold: z.boolean().optional().default(false).describe("Stay on this spot and hit only what comes within reach (hunting from a shelter). A carried shield goes to the off hand and is held up toward blazes, skeletons or ghasts shooting from out of reach."),
      seek: z.number().int().min(0).max(12).optional().default(0).describe("With `types`: when none are in range, explore up to this many legs to find them (hunting for food). Animals only: started underground, it climbs out first. Legs avoid headings the map shows over ocean or river, and ground a search found empty in the last two hours. Fish (salmon, cod): swims a short way toward the nearest one seen within 48 blocks and no deeper than y 57, at least 8 times. A hunt for meat that finds none goes on after the salmon and cod it saw on the way (after three empty legs if it saw three or more)."),
      pearls: z.number().int().min(1).max(16).optional().describe('With types ["enderman"]: stop once you carry this many ender pearls; until then, with none within `radius`, it walks to endermen seen up to 64 blocks off and goes on (one job for the whole hunt).'),
      beds: z.number().int().min(1).max(16).optional().describe('With types ["sheep"]: stop once the beds you carry and the beds your wool makes (3 of one colour a bed) come to this many, before it walks anywhere if they already do.'),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "fight", args.hold ? `holding, within ${args.radius}` : `within ${args.radius}`, args.waitSeconds, async (ctx) =>
        fight(rt, ctx, { radius: args.radius, types: args.types, maxSeconds: args.maxSeconds, minHealth: await netherFloor(rt, ctx, args.minHealth), creepers: args.creepers, hold: args.hold, seek: args.seek, ...(args.pearls ? { pearls: args.pearls } : {}), ...(args.beds ? { beds: args.beds } : {}) }),
      ),
  },
  {
    name: "blaze_stand",
    title: "Take blaze rods from a stand beside a spawner (job)",
    description:
      "Background job, in or by a Nether fortress: finds the blaze spawner (one in sight within about 40 blocks; else the one found in an earlier job; else it walks toward a spawner's bearing in 16-block legs until it sees the cage), picks a stand two blocks from the cage (the cage one block off), walks or digs into it, fills the three closed sides at feet and head and the roof with netherrack/cobblestone from your inventory, digs the opening toward the cage, (with no spawner in sight but a blaze within 24 blocks, it walls you in where you stand, open toward the blaze), then holds there like fight hold true with types [\"blaze\"]: the blazes the spawner puts beside the cage see you only through that opening, come into your sword and drop their rods at your feet. Eats when hurt; stops at minHealth. Carry 8 or more blocks, food, a sword and a shield in the off hand (a spare goes there when it breaks, and an iron ingot with 6 planks makes one; about 84 blocked fireballs wear a shield out, and the result says how much is left). With rods, the hold ends once you carry that many, and it heals in the shut pocket before it ends. Measured elsewhere: fighting from such a pocket took seven rods in 2 to 3 minutes in 9 of 13 runs; in the open round the same cage 9 of 13 died. Start it again when it ends until you hold the rods you need.",
    inputSchema: {
      maxSeconds: z.number().int().min(30).max(900).optional().default(600),
      minHealth: z.number().min(1).max(19).optional().default(8),
      rods: z.number().int().min(1).max(64).optional().describe("stop once you carry this many blaze rods"),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "blaze_stand", `for ${args.maxSeconds}s`, args.waitSeconds, async (ctx) => {
        const r = await blazeStand(rt, ctx, { maxSeconds: args.maxSeconds, minHealth: await netherFloor(rt, ctx, args.minHealth), ...(args.rods ? { rods: args.rods } : {}) });
        const n = holdKills.get(ctx) ?? 0;
        return `${r}; in all, this job killed ${n} from its stands and pockets`;
      }),
  },
  {
    name: "leave_spawner",
    title: "Get away from the blaze spawner under the floor (job)",
    description:
      "Background job, in the Nether with blazes about (by the spawner, after blaze_stand): digs a walled tunnel away from the spawner a few blocks under the floor, out of the blazes' sight, about 40 blocks off, and waits there a moment. Do this before crafting, eating at leisure or setting off for anything else: crafting or walking among the blazes by the spawner burns you down in seconds. With fewer than 2 blazes within 16 blocks it says there is no need.",
    inputSchema: {
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "leave_spawner", "away under the floor", args.waitSeconds, async (ctx) => leaveSpawner(rt, ctx)),
  },
  {
    name: "ender_pocket",
    title: "Take ender pearls from a 2-high shelter (job)",
    description:
      "Background job, with an enderman within 32 blocks (the Nether's warped forest is full of them): walls three sides at your feet and head where you stand and roofs it two blocks up with cobblestone/netherrack/dirt from your inventory (up to 8 blocks), leaving the side toward the nearest enderman open. An enderman is 3 blocks tall and cannot come in. Then holds like fight hold true with types [\"enderman\"]: it looks one in the eyes so it comes, hits its legs at the opening and picks up the pearls that fall close. Eats when hurt; stops at minHealth. Do not build a shelter by hand among endermen. Start it again when it ends until you hold the pearls you need.",
    inputSchema: {
      maxSeconds: z.number().int().min(30).max(900).optional().default(600),
      minHealth: z.number().min(1).max(19).optional().default(8),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "ender_pocket", `for ${args.maxSeconds}s`, args.waitSeconds, async (ctx) => enderPocket(rt, ctx, { maxSeconds: args.maxSeconds, minHealth: await netherFloor(rt, ctx, args.minHealth) })),
  },
  {
    name: "queue_next",
    title: "Queue the next job behind the running one",
    description:
      "Decide your next step while a job runs: queue one job tool call (`tool` with its `args`, e.g. tool \"craft_item\" args {\"item\": \"bucket\"}) and it starts by itself the moment the running job ends done, with no pause for thinking in between. Then job_status as usual: it shows the queued job running, with how the one before it ended. Dropped if the running job fails or is cancelled. One job can wait; queuing again replaces it. With no job running it starts at once.",
    inputSchema: {
      tool: z.enum(JOB_TOOLS).describe("A job tool."),
      args: z.union([z.record(z.string(), z.unknown()), z.string()]).optional().default({}).describe("Its arguments, as you would pass them to it."),
    },
    annotations: WRITE,
    run: async (rt, session, args) => {
      const def = AGENT_TOOLS.find((t) => t.name === args.tool);
      if (!def) throw new Error(`no tool ${args.tool}`);
      const schema = z.object(def.inputSchema);
      const raw = typeof args.args === "string" ? (JSON.parse(args.args || "{}") as Record<string, unknown>) : args.args;
      const first = schema.safeParse({ ...raw, waitSeconds: 0 });
      // Nested arguments are not typed by the MCP client: models send "8" for 8 and "[\"stone\"]" for a list.
      const parsed = first.success ? first.data : schema.parse({ ...Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, coerceArg(v)])), waitSeconds: 0 });
      session.queueing = true;
      try {
        return await def.run(rt, session, parsed);
      } finally {
        session.queueing = false;
      }
    },
  },
  {
    name: "branch_mine",
    title: "Branch mine for ore (job)",
    description:
      "Background job for ore you cannot see from the surface (iron, gold, diamonds, redstone...): from where you stand it digs a staircase down to `y` (never straight down), then 1x2 tunnels back and forth (legs of `length`, three blocks apart), and mines every listed ore that shows in the walls it opens, with the rest of the vein, plus exposed ones close by in caves it breaks into. Turns away from water and lava, fills holes under its feet with cobblestone or dirt, puts a torch down every 10 steps if you carry torches, hits mobs that come close. Ends when `count` ores are broken (picked up) or at maxSeconds; run it again from where it stopped to go on. Needs a pickaxe that can harvest the ore (stone for iron, iron for gold, diamonds and redstone). Good levels: iron y 16, gold y -16, diamonds y -54. Afterwards dig_up or travel_to back up.",
    inputSchema: {
      ores: z.array(z.string()).min(1).describe('Ore ids, e.g. ["iron_ore"] (the deepslate variant is added by itself).'),
      count: z.number().int().min(1).max(64).describe("Ore blocks to mine."),
      y: z.number().int().min(-58).max(120).optional().describe("Level to tunnel at; default by ore (iron 16, gold -16, diamond -54)."),
      direction: z.enum(["north", "south", "east", "west"]).optional().describe("Where to dig first; default the way you face."),
      length: z.number().int().min(8).max(64).optional().default(24).describe("Length of one tunnel leg."),
      stopAtLava: z.boolean().optional().default(false).describe("End as soon as a lava source is in sight and say where (to cast a portal there: lava lakes lie at y -55)."),
      maxSeconds: z.number().int().min(30).max(900).optional().default(420),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "branch_mine", `${args.count}× ${(args.ores as string[]).join("/")}${args.y !== undefined ? ` at y ${args.y}` : ""}`, args.waitSeconds, (ctx) =>
        branchMine(rt, ctx, {
          ores: args.ores,
          count: args.count,
          length: args.length,
          maxSeconds: args.maxSeconds,
          ...(args.y !== undefined ? { y: args.y } : {}),
          ...(args.direction !== undefined ? { direction: args.direction } : {}),
          stopAtLava: args.stopAtLava,
        }),
      ),
  },
  {
    name: "dig_tunnel",
    title: "Dig one straight tunnel (job)",
    description:
      "Background job: digs one straight 1x2 tunnel from where you stand, `length` blocks `direction`, block by block with your best pickaxe (no path search a step: about 2 s a block against 3.5 for branch_mine's tunnels). Ends at water or lava ahead, or as soon as one of `stopAt` shows in the walls, floor or ceiling it opens, and then goes into that block's place and says where (e.g. stopAt stone_bricks to find a stronghold's corridors underground). Fills a hole in the floor ahead with cobblestone or dirt only when it is at most 3 deep onto a block; a deeper drop (a cave, a ravine, the Nether's lava sea) ends the tunnel at its edge with \"a drop ahead at ...\" and a \"way round\" line (floor beside the gap, how long it is): it never bridges over open air. Hurt or knocked out of its cell, it steps back into the tunnel before going on.",
    inputSchema: {
      direction: z.enum(["north", "south", "east", "west"]),
      length: z.number().int().min(1).max(128).optional().default(32),
      stopAt: z.array(z.string()).optional().describe('Block ids that end the tunnel when they show in its walls, e.g. ["stone_bricks", "mossy_stone_bricks"].'),
      maxSeconds: z.number().int().min(10).max(900).optional().default(120),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "dig_tunnel", `${args.length} ${args.direction}`, args.waitSeconds, (ctx) =>
        digTunnel(rt, ctx, {
          direction: args.direction,
          length: args.length,
          maxSeconds: args.maxSeconds,
          ...(args.stopAt !== undefined ? { stopAt: args.stopAt } : {}),
        }),
      ),
  },
  {
    name: "locate_stronghold",
    title: "Find the stronghold with two eye throws (job)",
    description:
      "Background job, in the Overworld with 2+ eyes of ender: throws an eye and reads the exact direction it flies, walks `baseline` blocks at right angles to it, throws a second one, and crosses the two lines. Picks the eyes back up when they fall (about 1 in 5 breaks). Answers with the stronghold's x z and how far it is; travel_to there, throw one more eye to see it go down, and dig a staircase down.",
    inputSchema: {
      baseline: z.number().int().min(40).max(400).optional().default(120).describe("Blocks to walk sideways between the throws."),
      maxSeconds: z.number().int().min(30).max(900).optional().default(600),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "locate_stronghold", `baseline ${args.baseline}`, args.waitSeconds, (ctx) =>
        locateStronghold(rt, ctx, { baseline: args.baseline, maxSeconds: args.maxSeconds }),
      ),
  },
  {
    name: "find_stronghold",
    title: "Find the stronghold and dig down into it (job)",
    description:
      "Background job, in the open Overworld with 2+ eyes of ender (3+ to confirm): finds the stronghold and takes you into it. Throws an eye, walks `baseline` blocks at right angles, throws a second, and crosses the lines; the eyes fly to the corner of the chunk the stronghold starts in, so it takes the chunk corner the lines point at. Travels there (sprinting), throws one more eye beside it to confirm, then digs a 1x1 shaft straight down 3 blocks in from the corner until it meets the stone bricks of the stronghold's first room (a spiral staircase) and drops in. It moves the shaft over around water and lava, and picks the eyes back up when it can. Takes 5-20 minutes, most of it the travel: follow it with job_status.",
    inputSchema: {
      baseline: z.number().int().min(40).max(400).optional().default(120).describe("Blocks to walk sideways between the first two throws."),
      x: z.number().int().optional().describe("With z: the chunk corner a find_stronghold before gave (no first two throws). A run cut off goes on from its own corner without them."),
      z: z.number().int().optional(),
      maxSeconds: z.number().int().min(120).max(3600).optional().default(1500),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "find_stronghold", args.x !== undefined && args.z !== undefined ? `from ${args.x} ${args.z}` : `baseline ${args.baseline}`, args.waitSeconds, (ctx) =>
        findStronghold(rt, ctx, { baseline: args.baseline, maxSeconds: args.maxSeconds, x: args.x, z: args.z }),
      ),
  },
  {
    name: "explore_stronghold",
    title: "Walk the stronghold until the end portal room is in sight (job)",
    description:
      "Background job, inside a stronghold (after find_stronghold): follows its corridors, stairs and rooms until the end portal room comes into sight, then stands beside the stairs of the portal's platform, off the black portal blocks. It sees only what the player could see from the open space it walks through, goes to the nearest part not seen yet each time, breaks the doors and iron bars in the way and hits silverfish that come close. The places it has stood are kept: run again after it stops, it goes on away from them. Takes 2-15 minutes: follow it with job_status.",
    inputSchema: {
      maxSeconds: z.number().int().min(60).max(3600).optional().default(900),
      minHealth: z.number().min(1).max(19).optional().default(8),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "explore_stronghold", "to the portal room", args.waitSeconds, (ctx) =>
        exploreStronghold(rt, ctx, { maxSeconds: args.maxSeconds, minHealth: args.minHealth }),
      ),
  },
  {
    name: "find_fortress",
    title: "Search the Nether for a fortress (job)",
    description:
      "Background job, in the Nether, when you do not know where a fortress is: looks for a spawner's bearing in the rendered chunks (a fortress's blaze spawner), blazes and nether bricks in sight, and where it sees none walks a square spiral out from where it started (your portal), at the height it started (45-85, over the lava sea), with travel and, where that finds no way, a straight tunnel through the netherrack that stops before lava, water and drops. Ends when a spawner's bearing or a blaze is seen (then run blaze_stand, which walks toward the spawner) or at the fortress's bricks. The spiral is kept: run it again after it stops and it goes on. Takes 1-15 minutes: follow it with job_status.",
    inputSchema: {
      maxSeconds: z.number().int().min(60).max(1800).optional().default(900),
      maxDistance: z.number().int().min(100).max(1500).optional().default(480).describe("Blocks from the spiral's start before it gives up."),
      minHealth: z.number().min(1).max(19).optional().default(10),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "find_fortress", `within ${args.maxDistance}`, args.waitSeconds, async (ctx) =>
        netherSearch(rt, ctx, { target: "fortress", maxSeconds: args.maxSeconds, maxDistance: args.maxDistance, minHealth: await netherFloor(rt, ctx, args.minHealth) }),
      ),
  },
  {
    name: "find_warped_forest",
    title: "Search the Nether for a warped forest (job)",
    description:
      "Background job, in the Nether, when you do not know where a warped forest is (blue-green trees and ground; endermen are its only monsters): looks for warped nylium, stems and wart blocks in sight and for warped forest in the map's chunks, and where it sees none walks a square spiral out from where it started (your portal), at the height it started (45-85, over the lava sea), with travel and, where that finds no way, a straight tunnel through the netherrack that stops before lava, water and drops. Ends standing on open warped nylium in the forest, or where `stopForEndermen` endermen are close by on the way (fight them there). Its result also lists the endermen it saw. The spiral is kept: run it again after it stops and it goes on. Takes 1-15 minutes: follow it with job_status.",
    inputSchema: {
      maxSeconds: z.number().int().min(60).max(1800).optional().default(900),
      maxDistance: z.number().int().min(100).max(1500).optional().default(480).describe("Blocks from the spiral's start before it gives up."),
      stopForEndermen: z.number().int().min(0).max(10).optional().default(3).describe("Stop where this many endermen are within 24 blocks (0: only the forest)."),
      minHealth: z.number().min(1).max(19).optional().default(10),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "find_warped_forest", `within ${args.maxDistance}`, args.waitSeconds, async (ctx) =>
        netherSearch(rt, ctx, { target: "warped_forest", maxSeconds: args.maxSeconds, maxDistance: args.maxDistance, stopForEndermen: args.stopForEndermen, minHealth: await netherFloor(rt, ctx, args.minHealth) }),
      ),
  },
  {
    name: "shoot_crystals",
    title: "Shoot the end crystals with the bow (job)",
    description:
      "Background job, in the End with a bow and arrows: shoots every end crystal in sight, nearest first, aiming for the arrow's drop and drawing the bow to full power, and checks each is gone. A crystal missed 3 times (inside an iron cage, or its pillar in the way) is left and reported with its position; for one with no cage it first walks 22 blocks in from that pillar and shoots again. Stand where you can see the pillar tops, 20-60 blocks from them. Crystals heal the dragon: destroy them before fighting it.",
    inputSchema: {
      radius: z.number().int().min(16).max(160).optional().default(128),
      maxSeconds: z.number().int().min(10).max(600).optional().default(300),
      minHealth: z.number().min(1).max(19).optional().default(8),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "shoot_crystals", `within ${args.radius}`, args.waitSeconds, (ctx) =>
        shootCrystals(rt, ctx, { radius: args.radius, maxSeconds: args.maxSeconds, minHealth: args.minHealth }),
      ),
  },
  {
    name: "break_cages",
    title: "Destroy the end crystals inside iron cages (job)",
    description:
      "Background job, in the End with a bow, arrows, a pickaxe and about 50 cobblestone per cage, the way a player does it: for each end crystal inside an iron bar cage (the ones shoot_crystals reports as caged), pillars up on cobblestone beside its pillar until level with the crystal, mines a 3x3 hole in the bars facing out, digs back down, pillars a second column 8 blocks out on the same line and shoots the crystal with the bow through the hole (from next to the cage its blast kills you or throws you off; from 8 blocks it is a few points). Run shoot_crystals first for the open ones.",
    inputSchema: {
      radius: z.number().int().min(16).max(160).optional().default(128),
      maxSeconds: z.number().int().min(30).max(900).optional().default(600),
      minHealth: z.number().min(1).max(19).optional().default(8),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "break_cages", `within ${args.radius}`, args.waitSeconds, (ctx) =>
        breakCagedCrystals(rt, ctx, { radius: args.radius, maxSeconds: args.maxSeconds, minHealth: args.minHealth }),
      ),
  },
  {
    name: "bed_bomb",
    title: "Kill the perched ender dragon with exploding beds (job)",
    description:
      "Background job, in the End with beds, once no end crystal is left (they heal the dragon; it refuses while one is in sight): the speedrunners' kill. A bed used in the End explodes, and the blast takes its damage off the dragon whole when it is by the dragon's head (arrows do nothing to a perched dragon). It waits 16.5 blocks out from the exit fountain (beyond the reach of the sitting dragon's flame), and each time the dragon perches on the fountain dashes in to a spot 10.5 out behind a two-high wall of cobblestone (a shield from the blast), puts a bed under the dragon's head, clicks it and dashes back out: about 60 damage a bed, 3 or 4 beds for a full dragon; a perched dragon that has taken 50 flies off and comes back in a minute or two. It runs out of breath clouds, eats or steps back when hurt, puts out fire, and ends when the dragon dies, the beds run out (finish with fight hold), or maxSeconds. The result says the dragon's health before and after each bed.",
    inputSchema: {
      maxSeconds: z.number().int().min(30).max(1800).optional().default(900),
      minHealth: z.number().min(1).max(19).optional().default(6),
      bombHealth: z.number().min(1).max(20).optional().default(14),
      shield: z.boolean().optional().default(true),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "bed_bomb", "at the fountain", args.waitSeconds, (ctx) =>
        bedBomb(rt, ctx, { maxSeconds: args.maxSeconds, minHealth: args.minHealth, bombHealth: args.bombHealth, shield: args.shield }),
      ),
  },
  {
    name: "cast_portal",
    title: "Cast and light a Nether portal at a lava pool (job)",
    description:
      "Background job: build a Nether portal next to a lava pool with a water bucket and a second bucket — no mined obsidian, no diamond pickaxe. It picks a dry spot 3-10 blocks from a lava source in sight, then casts the 10 frame blocks one at a time (walls the cell in with cobblestone-like blocks from your inventory, pours lava into it, pours water above it so the lava turns into obsidian, picks the water back up, refills the lava bucket at the pool), clears the inside, lights it with flint and steel, remembers it and (enter) walks in. Needs a water bucket, an empty or lava bucket, flint and steel and about 64 cobblestone/cobbled deepslate/stone/dirt (a pickaxe makes clearing much faster). It remembers its site: run it again after a stop (night, damage, a death) and it goes on with the obsidian already cast; newSite starts over somewhere else. With no lava within 32 blocks it looks for a lava source in sight up to searchRadius blocks away (default 128, no x-ray) and walks there first; with none in sight it stops and says so.",
    inputSchema: {
      lava: z.object(coords).optional().describe("A lava source block to build next to; default the nearest one you can see."),
      newSite: z.boolean().optional().default(false),
      enter: z.boolean().optional().default(true).describe("Walk into the lit portal."),
      searchRadius: z.number().int().min(0).max(128).optional().default(128).describe("With no lava within 32 blocks, look this far for lava in sight and walk to it (0: do not)."),
      maxSeconds: z.number().int().min(60).max(1800).optional().default(900),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "portal", "cast a Nether portal", args.waitSeconds, (ctx) =>
        castPortal(rt, ctx, { ...(args.lava ? { lava: args.lava } : {}), newSite: args.newSite, enter: args.enter, maxSeconds: args.maxSeconds, searchRadius: args.searchRadius }),
      ),
  },
  {
    name: "sleep_in_bed",
    title: "Sleep through the night (job)",
    description:
      "Background job: use a bed within 24 blocks, or place one from your inventory next to you (in a dug shelter or a tunnel it first digs a bed-sized space beside you: two cells in a row and the two above them, never your roof), and lie down in it. Flowers and grass where the bed goes or beside it are broken first; with water or a drop all round it walks to a flat dry spot within 8 blocks. Sleeping skips the night (no hostile mobs) and sets your respawn point there. Refused in the Nether and the End, where a bed explodes. Before dusk it waits and retries; 'monsters nearby' starts a short fight (twice) and tries again; 'obstructed' or monsters it cannot reach end the job with the game's message, and a bed the job placed goes back into your inventory. Once asleep, do not move until morning.",
    inputSchema: {
      maxSeconds: z.number().int().min(10).max(300).optional().default(90).describe("How long to keep trying (waiting for dusk included)."),
      setSpawn: z.boolean().optional().default(false).describe("Only set the respawn point, by day too: place the bed (or use one within 24 blocks), click it once and end when the game answers; the bed stays."),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "sleep", args.setSpawn ? "set the respawn point at a bed" : "in a bed", args.waitSeconds, (ctx) => sleepInBed(rt, ctx, { maxSeconds: args.maxSeconds, setSpawn: args.setSpawn })),
  },
  {
    name: "craft_item",
    title: "Craft an item (job)",
    description:
      "Background job: plan and craft an item including intermediates (planks → sticks → tool) with the recipe book, using the 2×2 grid or a crafting table (walks to a nearby one, or places one from the inventory). Fails with the plan if materials are missing or a smelting step is needed.",
    inputSchema: {
      item: z.string(),
      count: z.number().int().min(1).max(640).optional().default(1).describe("How many to have in all: what you carry counts (2 beds carried and count 6 crafts 4)."),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "craft", `${args.count}× ${shortId(fullId(args.item))}`, args.waitSeconds, (ctx) =>
        craft(rt, ctx, { item: args.item, count: args.count }),
      ),
  },
  {
    name: "cook_food",
    title: "Cook all the raw food you carry (job)",
    description:
      "Background job: cooks every raw beef, porkchop, mutton, chicken, rabbit, cod, salmon and potato you carry at once, and smelts the raw iron and raw gold you carry in a furnace of their own (a smoker does not smelt ore). Sets down up to 3 smokers (5 s an item; a furnace takes 10) beside you, one kind of food each and the biggest kind split over two, fuels each with just the planks it needs (made from your logs; coal if you carry it), waits, takes the food out and breaks the smokers again to carry them for the next time. Smokers you carry are used first; missing ones are made from 8 cobblestone and 4 logs each (furnaces when the logs are short). Stand on open, flat ground. 26 raw mutton take about a minute.",
    inputSchema: {
      maxSeconds: z.number().int().min(20).max(600).optional().default(240),
      minHealth: z.number().min(1).max(19).optional().default(8),
      waitSeconds,
    },
    annotations: WRITE,
    run: async (rt, session, args) =>
      startJob(rt, session, "cook_food", "raw food", args.waitSeconds, (ctx) => cookFood(rt, ctx, { maxSeconds: args.maxSeconds, minHealth: args.minHealth })),
  },
  {
    name: "job_status",
    title: "Job status",
    description:
      "Status, progress and log of the running (or last) job. Waits up to waitSeconds for it to finish first; with the mod's reflexes on, the wait ends early on death, damage or low air. A finished job's answer ends with a `now:` line (position, dimension, health, food, monsters within 16, items the job gained or used up): act on it without get_self, surroundings or get_inventory first.",
    inputSchema: {
      id: z.number().int().optional(),
      waitSeconds: z.number().min(0).max(50).optional().default(20),
    },
    annotations: READ,
    run: async (rt, session, args) => {
      const text = await waitText(rt, session, args.id, args.waitSeconds);
      if (text) return text;
      return rt.jobs.running() ? "no job of this session; another MCP session is running one" : "no jobs yet";
    },
  },
  {
    name: "job_cancel",
    title: "Cancel the job",
    description:
      "Stop the running job and release movement. A blaze_stand holding you walled in among blazes is not cancelled unless force is true: out in the open they shoot you down.",
    inputSchema: {
      id: z.number().int().optional(),
      force: z.boolean().optional().describe("cancel a blaze_stand among blazes all the same"),
    },
    annotations: STEER,
    run: async (rt, session, args) => {
      // 25 Nether deaths within four minutes of cancelling a blaze_stand since 12-16 (D3 12-17 09:30 cancelled a
      // pocket at health 20 with 25 blazes about to walk out, and burned 2 minutes later in the open).
      const cur = rt.jobs.running();
      if (cur && cur.kind === "blaze_stand" && !args.force && (args.id === undefined || args.id === cur.id)) {
        const me = await rt.body.self().catch(() => undefined);
        if (me && /the_nether$/.test(me.dimension ?? "")) {
          const n = (await rt.body.entities(16, ["hostile"]).catch(() => [] as NearbyEntity[])).filter((m) => /blaze$/.test(m.type)).length;
          if (n >= CANCEL_GUARD_BLAZES) {
            return `not cancelled: job #${cur.id} blaze_stand holds you walled in with ${n} blazes within 16 blocks, and out in the open they shoot you down. Let it run: it digs away under the floor from a crowd and closes its opening to heal by itself; follow it with job_status. To cancel it all the same: job_cancel with force true.`;
          }
        }
      }
      const job = await rt.jobs.cancel(args.id, session.id);
      if (job) return `cancelled job #${job.id} (${job.kind})`;
      return rt.jobs.running() ? "no running job of this session (another MCP session's job is running)" : "no running job";
    },
  },

  // ===== containers ==========================================================================
  {
    name: "open_container",
    title: "Open a container",
    description:
      "Open the chest/barrel/furnace/crafting table/modded machine at a position within reach, list its contents and remember them (so recall and plan_craft know what is stored where). Leaves the screen open for container_transfer; close_container when done.",
    inputSchema: { ...coords },
    annotations: ACT,
    run: async (rt, _s, args) => {
      if (rt.jobs.running()) throw new Error("a job is running; wait for it or job_cancel it first");
      const world = await rt.world();
      const { at } = await rt.here();
      const pos: Located = { dim: at.dim, x: Math.floor(args.x), y: Math.floor(args.y), z: Math.floor(args.z) };
      try {
        const { state, probe } = await openContainerAt(rt, inlineContext(), pos);
        rt.openContainer = { pos, blockId: probe.id! };
        const m = recordContainer(rt, world, pos, probe.id!, state);
        const items = containerItems(state);
        return `opened ${shortId(probe.id!)} @ ${fmtPos(pos)} (${state.type ? shortId(state.type) : "menu"}, ${state.size} slots) · memory #${m.id}\ncontents: ${fmtItems(items, 60) || "empty"}`;
      } catch (err) {
        if (err instanceof JobFailure) return err.message;
        throw err;
      }
    },
  },
  {
    name: "container_transfer",
    title: "Move items in/out of the open container",
    description:
      "With a container open: take items from it into your inventory, or put items from your inventory into it (whole stacks, shift-click style). Filter by item id and stop after roughly `count` items. Updates the remembered contents.",
    inputSchema: {
      direction: z.enum(["take", "put"]),
      item: z.string().optional().describe("Only this item id (default: everything)."),
      count: z.number().int().min(1).optional().describe("Stop once at least this many were moved."),
    },
    annotations: ACT,
    run: async (rt, _s, args) => {
      const r = await rt.body.containerTransfer(args.direction, args.item ? fullId(args.item) : undefined, args.count);
      const state = await rt.body.containerState();
      let note = "";
      if (rt.openContainer && state.open) {
        const world = await rt.world();
        const m = recordContainer(rt, world, rt.openContainer.pos, rt.openContainer.blockId, state);
        note = ` · memory #${m.id} updated`;
      }
      return `${args.direction === "take" ? "took" : "put"} ${fmtItems(r.moved) || "nothing"}${note}\ncontainer now: ${fmtItems(containerItems(state), 60) || "empty"}`;
    },
  },
  {
    name: "close_container",
    title: "Close the open container",
    description: "Close the currently open container / crafting screen.",
    inputSchema: {},
    annotations: STEER,
    run: async (rt) => {
      await rt.body.containerClose();
      rt.openContainer = undefined;
      return "closed";
    },
  },
];

/** " · flying NE" for a moving eye of ender: it flies toward the nearest stronghold. */
function flying(e: { vx?: number; vz?: number }): string {
  if (e.vx === undefined || e.vz === undefined || Math.hypot(e.vx, e.vz) < 0.01) return "";
  return ` · flying ${compass(e.vx, e.vz)}`;
}

function compass(dx: number, dz: number): string {
  const deg = (Math.atan2(dx, -dz) * 180) / Math.PI;
  const names = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
  return names[((Math.round(deg / 45) % 8) + 8) % 8]!;
}
