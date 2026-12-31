/**
 * The agent runtime: long-term state (memory, goals, chunk map) plus the body and job manager,
 * shared by every MCP session of this server process.
 */
import { homedir } from "node:os";
import { join } from "node:path";

import { BridgeError } from "../bridge.js";
import { Body, type Bridge, type ScanResult, type SelfState } from "./body.js";
import { dangerCheck, formatDanger } from "./danger.js";
import { KeyValue, openDatabase, requireSqlite, type Database } from "./db.js";
import type { Located } from "./format.js";
import { GoalStore } from "./goals.js";
import { JobManager, type Job } from "./jobs.js";
import { MemoryStore } from "./memory.js";
import { NetherTrail } from "./trail.js";
import { ingestScan, type ObserveReport } from "./observe.js";
import { WorldMap } from "./worldmap.js";
import { SkillStore } from "../script/skills.js";

export interface RuntimeOptions {
  /** SQLite file path, or ":memory:". */
  dbPath: string;
  /** Force a world id instead of asking the game (MCPFABRIC_WORLD). */
  worldOverride?: string;
  /** Script tools are served (MCPFABRIC_SCRIPTS), so agent_brief lists the saved skills. Default true. */
  scripts?: boolean;
}

export function defaultDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.MCPFABRIC_DATA_DIR || join(homedir(), ".mcpfabric");
  return join(dir, "agent.db");
}

const WORLD_TTL_MS = 15_000;

interface Stores {
  db: Database;
  memory: MemoryStore;
  goals: GoalStore;
  map: WorldMap;
  kv: KeyValue;
  skills: SkillStore;
}

export class AgentRuntime {
  readonly body: Body;
  readonly jobs: JobManager;
  private worldCache?: { id: string; at: number };
  /** The container the runtime opened last, so transfers can refresh its memory. */
  openContainer?: { pos: Located; blockId: string };

  /** Opened on first use, so a server whose agent tools are never called writes no file. */
  private stores?: Stores;

  /** Where the player has stood in the Nether (travel_to walks back along it). */
  readonly trail = new NetherTrail(() => this.kv);

  /** Whether the script tools are served alongside the runtime. */
  readonly scripts: boolean;
  /** The mod's `reflexes` flag, once read successfully. */
  private reflexes?: boolean;

  constructor(private readonly bridge: Bridge, private readonly opts: RuntimeOptions) {
    requireSqlite();
    this.scripts = opts.scripts ?? true;
    this.body = new Body(bridge);
    // Only once the world is known: a server whose agent tools are never called opens no database.
    this.body.onSelf = (s) => {
      const world = this.worldCache?.id ?? this.opts.worldOverride;
      if (world) this.trail.note(world, s);
    };
    this.jobs = new JobManager(
      (job) => this.recordJob(job),
      async () => {
        // Release the body whatever the job was doing: walking or mining.
        await this.body.navStop().catch(() => undefined);
        await this.body.stopBreaking().catch(() => undefined);
      },
    );
  }

  private open(): Stores {
    if (!this.stores) {
      const db = openDatabase(this.opts.dbPath);
      this.stores = { db, memory: new MemoryStore(db), goals: new GoalStore(db), map: new WorldMap(db), kv: new KeyValue(db), skills: new SkillStore(db) };
    }
    return this.stores;
  }

  get db(): Database {
    return this.open().db;
  }
  get memory(): MemoryStore {
    return this.open().memory;
  }
  get goals(): GoalStore {
    return this.open().goals;
  }
  get map(): WorldMap {
    return this.open().map;
  }
  get kv(): KeyValue {
    return this.open().kv;
  }
  get skills(): SkillStore {
    return this.open().skills;
  }

  /** Id of the world being played; all memory is scoped to it. */
  async world(): Promise<string> {
    if (this.opts.worldOverride) return this.opts.worldOverride;
    const now = Date.now();
    if (this.worldCache && now - this.worldCache.at < WORLD_TTL_MS) return this.worldCache.id;
    try {
      const info = await this.body.session();
      this.worldCache = { id: info.worldId, at: now };
    } catch (err) {
      if (err instanceof BridgeError && err.code === "unknown_method") {
        this.worldCache = { id: "default", at: now }; // mod without session.info
      } else if (this.worldCache) {
        return this.worldCache.id; // bridge hiccup: keep using the last world
      } else {
        throw err;
      }
    }
    return this.worldCache.id;
  }

  /** Whether the mod's `reflexes` are on; asked once, retried while the bridge cannot answer. */
  async reflexesOn(): Promise<boolean> {
    if (this.reflexes !== undefined) return this.reflexes;
    try {
      const caps = (await this.bridge.call("info.capabilities")) as { reflexes?: unknown } | undefined;
      this.reflexes = caps?.reflexes === true;
    } catch {
      return false;
    }
    return this.reflexes;
  }

  /**
   * With `reflexes` on, a check for a tool blocking on a job of `kind`: it reports death, damage
   * (not during a fight, where it is expected) and low air, so the wait ends and the model can react.
   * Undefined when reflexes are off: the wait is then the plain timeout.
   */
  async jobWatch(kind: string): Promise<(() => Promise<string | undefined>) | undefined> {
    if (!(await this.reflexesOn())) return undefined;
    const check = dangerCheck(() => this.body.self(), { ignoreDamage: kind === "fight" });
    return async () => {
      const d = await check();
      return d && formatDanger(d);
    };
  }

  /** Forget the cached world id (e.g. after the player switched worlds). */
  resetWorld(): void {
    this.worldCache = undefined;
  }

  async here(): Promise<{ self: SelfState; at: Located }> {
    const self = await this.body.self();
    return { self, at: { dim: self.dimension, x: self.x, y: self.y, z: self.z } };
  }

  /** Scan the loaded area and fold it into the map and memory. */
  async observe(opts: { radius?: number; find?: string[]; findLimit?: number } = {}): Promise<{
    world: string;
    scan: ScanResult;
    report: ObserveReport;
    at: Located;
  }> {
    const world = await this.world();
    const scan = await this.body.scan(opts);
    const report = ingestScan(world, scan, this.map, this.memory);
    const at: Located = { dim: scan.dimension, ...scan.player };
    return { world, scan, report, at };
  }

  /** Episodic log: every finished job becomes an event memory, so failures inform later plans. */
  private recordJob(job: Job): void {
    const world = this.worldCache?.id ?? this.opts.worldOverride;
    if (!world) return;
    this.memory.add(world, {
      kind: "event",
      title: `${job.kind} ${job.state}: ${job.summary}`,
      body: job.result ?? "",
      tags: ["job", job.kind, job.state],
      importance: job.state === "failed" ? 0.5 : 0.3,
    });
  }

  close(): void {
    this.stores?.db.close();
    this.stores = undefined;
  }
}
