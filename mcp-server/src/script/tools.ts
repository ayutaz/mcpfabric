/**
 * Code mode: the model writes a short JavaScript program that drives the game through the bridge,
 * instead of dozens of tool round trips, and can keep a program that worked as a skill.
 *
 * Scripts run in the QuickJS sandbox (sandbox.ts) and reach the game only through `mc.call`, which
 * accepts the bridge methods of the tool catalogue (`../tools.ts`) and checks their parameters like
 * the tools do. The mod's capability locks still apply, as every call goes through the bridge.
 * Supervised methods are refused: they belong to the supervisor session (`../supervised.ts`).
 */
import { z } from "zod";

import { BridgeError, BridgeUnreachableError } from "../bridge.js";
import type { Bridge } from "../agent/body.js";
import { dangerCheck, eatInBreath, type DangerState } from "../agent/danger.js";
import { SNEAK_SETTLE_MS } from "../edge-guard.js";
import type { AgentRuntime } from "../agent/runtime.js";
import { OVERWRITE, READ, TOOLS, type ToolAnnotations, type ToolDef } from "../tools.js";
import { compileScript, DEFAULT_LIMITS, HostError, MAX_CODE_CHARS, MAX_TIMEOUT_MS, runScript, type ScriptLimits, type ScriptRun } from "./sandbox.js";
import { SKILL_NAME, type ScriptSkill } from "./skills.js";

/** Runs and saves programs that can reach other people (chat, commands, kicks): open world. */
const SCRIPT: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

/** Bridge tools a script may call, by tool name and by RPC method. */
function scriptable(): Map<string, ToolDef> {
  const byName = new Map<string, ToolDef>();
  for (const def of TOOLS) {
    if (def.supervised || def.method.startsWith("supervised.")) continue;
    byName.set(def.name, def);
    byName.set(def.method, def);
  }
  return byName;
}

/** Held inputs a script's end lets go of; sneak is let go only after a failed script, and only once the player stopped. */
const SCRIPT_KEYS = ["forward", "back", "left", "right", "jump", "sprint"] as const;

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Runs scripts for every MCP session of this server process. One script runs at a time, because
 * there is one body; with the agent runtime, a script also holds the body against jobs.
 */
export class ScriptHost {
  private readonly tools = scriptable();
  private readonly schemas = new Map<string, z.ZodType>();
  private active?: { owner: string; abort: AbortController };

  constructor(
    private readonly bridge: Bridge,
    /** Agent runtime, if served: skills and the job lock. */
    readonly runtime?: AgentRuntime,
    private readonly limits: Partial<ScriptLimits> = {},
  ) {}

  /** Helper names exposed as `mc.<name>()`: the tool names. */
  helpers(): string[] {
    return TOOLS.filter((t) => this.tools.get(t.name) === t).map((t) => t.name);
  }

  /** One call from a script: checked against the catalogue and the tool's schema, then forwarded. */
  private async invoke(name: string, params: unknown): Promise<unknown> {
    if (name.startsWith("supervised")) {
      throw new HostError("forbidden", `${name} is not available to scripts: supervised actions need the supervisor session; use the supervised_* tools`);
    }
    const def = this.tools.get(name);
    if (!def) throw new HostError("unknown_method", `unknown method "${name}": use a bridge tool name (get_self) or its method (player.getState)`);
    if (!isPlainObject(params)) throw new HostError("invalid_params", `${def.name} takes an object of parameters`);
    let schema = this.schemas.get(def.name);
    if (!schema) {
      schema = z.object(def.inputSchema);
      this.schemas.set(def.name, schema);
    }
    const parsed = schema.safeParse(params);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "params"}: ${i.message}`).join("; ");
      throw new HostError("invalid_params", `invalid parameters for ${def.name}: ${issues}`);
    }
    // Not eating in the dragon's breath, a script's loop of eats among them (WB3 2027-01-02 03:23).
    if (def.method === "control.startUsing") {
      const why = await eatInBreath(this.bridge);
      if (why) throw new HostError("in_breath", why);
    }
    try {
      return await this.bridge.call(def.method, parsed.data as Record<string, unknown>);
    } catch (err) {
      if (err instanceof BridgeError) throw new HostError(err.code, err.message, err.data);
      if (err instanceof BridgeUnreachableError) throw new HostError("unreachable", err.message);
      throw err;
    }
  }

  /** Runs one program; refuses while another script or a job is running. */
  async run(code: string, opts: { args?: unknown; timeoutMs?: number; owner: string }): Promise<ScriptRun> {
    if (this.active) {
      throw new Error(
        this.active.owner === opts.owner ? "a script of this session is still running; wait for it to finish" : "another MCP session is running a script; wait for it to finish",
      );
    }
    const release = this.runtime?.jobs.hold("A script", opts.owner) ?? (() => {});
    const abort = new AbortController();
    this.active = { owner: opts.owner, abort };
    try {
      const timeoutMs = Math.min(opts.timeoutMs ?? this.limits.timeoutMs ?? DEFAULT_LIMITS.timeoutMs, MAX_TIMEOUT_MS);
      // Asked once, at the first watched sleep, so scripts that never sleep long make no extra call.
      let reflexes: Promise<boolean> | undefined;
      const reflexesOn = () =>
        (reflexes ??= this.bridge
          .call("info.capabilities")
          .then((c) => (c as { reflexes?: unknown } | undefined)?.reflexes === true)
          .catch(() => false));
      // The inputs the script holds when it ends (set_movement persists): see releaseKeys.
      const keys: Record<string, boolean> = {};
      const call = async (name: string, params: unknown) => {
        const out = await this.invoke(name, params);
        const method = this.tools.get(name)?.method;
        if (method === "control.setInput" && isPlainObject(params)) {
          for (const k of [...SCRIPT_KEYS, "sneak"]) if (typeof params[k] === "boolean") keys[k] = params[k] as boolean;
        } else if (method === "control.stop") {
          for (const k of Object.keys(keys)) delete keys[k];
        }
        return out;
      };
      const run = await runScript(
        code,
        {
          call,
          helpers: this.helpers(),
          watchSleep: () => {
            const check = sleepWatch(this.bridge);
            return async () => ((await reflexesOn()) ? check() : undefined);
          },
        },
        { args: opts.args, limits: { ...this.limits, timeoutMs }, signal: abort.signal },
      );
      if (!run.ok && run.calls > 0) await this.releaseBody(keys);
      else if (run.ok) await this.releaseKeys(run, keys);
      return run;
    } finally {
      this.active = undefined;
      release();
    }
  }

  /**
   * After a failed or stopped script: stop movement, navigation and mining it may have left on. A script that held
   * sneak may have crept to an edge: the walking keys go first and sneak only once the player has stopped (C1 12-29
   * 14:43: a script on the End's arrival platform hit its time limit at the east edge, control.stop let go of sneak and
   * forward together, and the player slid off into the void).
   */
  private async releaseBody(keys: Record<string, boolean> = {}): Promise<void> {
    if (keys.sneak) {
      await this.bridge.call("control.setInput", { forward: false, back: false, left: false, right: false, jump: false, sprint: false }).catch(() => undefined);
    } else {
      await this.bridge.call("control.stop").catch(() => undefined);
    }
    await this.bridge.call("nav.stop").catch(() => undefined);
    await this.bridge.call("interact.stopBreaking").catch(() => undefined);
    if (keys.sneak) {
      await new Promise((r) => setTimeout(r, SNEAK_SETTLE_MS));
      await this.bridge.call("control.stop").catch(() => undefined);
    }
  }

  /**
   * After a script that ended well with walking keys, jump or sprint still held: let go of them, so the walk does not
   * go on unwatched while the model reads the result (sneak stays as it was: it stops the player at edges).
   */
  private async releaseKeys(run: ScriptRun, keys: Record<string, boolean>): Promise<void> {
    const left = SCRIPT_KEYS.filter((k) => keys[k]);
    if (left.length === 0) return;
    await this.bridge.call("control.setInput", Object.fromEntries(left.map((k) => [k, false]))).catch(() => undefined);
    run.logs.push(`[host] the script ended holding ${left.join(", ")}: released${keys.sneak ? " (still sneaking)" : ""}. Hold keys only inside a script, and let go before it returns`);
  }

  /** Stops the script `owner` started (its MCP session closed). */
  cancelOwnedBy(owner: string): void {
    if (this.active?.owner === owner) this.active.abort.abort();
  }
}

export interface ScriptToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodRawShape;
  annotations: ToolAnnotations;
  /** Needs the agent runtime (its database). */
  needsRuntime?: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  run: (host: ScriptHost, owner: string, args: any) => Promise<{ text: string; isError?: boolean }>;
}

/**
 * With the mod's `reflexes` on, a long `mc.sleep` wakes early when the player dies, takes damage,
 * or runs low on air, so a script waiting out the night does not sleep through an attack.
 */
export function sleepWatch(bridge: Bridge): () => Promise<string | undefined> {
  const check = dangerCheck(() => bridge.call("player.getState") as Promise<DangerState | undefined>);
  return async () => (await check())?.reason;
}

/** Compact report of a run, for model context. */
export function formatRun(run: ScriptRun, label = "script"): string {
  const secs = (run.durationMs / 1000).toFixed(1);
  const head = run.ok
    ? `${label} ok · ${run.calls} call${run.calls === 1 ? "" : "s"} · ${secs} s`
    : `${label} failed · ${run.calls} call${run.calls === 1 ? "" : "s"} · ${secs} s`;
  const lines = [head];
  if (run.error) {
    lines.push(`error: ${run.error.name}${run.error.code ? ` [${run.error.code}]` : ""}: ${run.error.message}`);
    if (run.error.stack) lines.push(...run.error.stack.split("\n").map((l) => `  ${l.trim()}`));
  }
  if (run.ok) lines.push(`result: ${run.result ?? "null"}${run.resultTruncated ? " …(truncated)" : ""}`);
  if (run.logs.length > 0) {
    lines.push(`log (${run.logs.length} line${run.logs.length === 1 ? "" : "s"}${run.logTruncated ? ", truncated" : ""}):`);
    for (const l of run.logs) lines.push(`  ${l.replace(/\n/g, "\n  ")}`);
  }
  return lines.join("\n");
}

function formatSkill(s: ScriptSkill): string {
  const last = s.lastOk === undefined ? "never run" : `${s.runs} run${s.runs === 1 ? "" : "s"}, last ${s.lastOk ? "ok" : "failed"}`;
  return `${s.name} — ${s.description || "(no description)"} · ${last}`;
}

const code = z.string().min(1).max(MAX_CODE_CHARS);
const args = z.unknown().optional().describe("JSON value the program reads as mc.args.");
const timeoutSeconds = z
  .number()
  .min(1)
  .max(MAX_TIMEOUT_MS / 1000)
  .optional()
  .describe(`Wall-clock limit of the run in seconds (default ${DEFAULT_LIMITS.timeoutMs / 1000}, max ${MAX_TIMEOUT_MS / 1000}).`);
const skillName = z.string().regex(SKILL_NAME, "lowercase letters, digits and _, starting with a letter, at most 48 characters");

function runtimeOf(host: ScriptHost): AgentRuntime {
  if (!host.runtime) throw new Error("skills need the agent runtime (MCPFABRIC_AGENT)");
  return host.runtime;
}

const RUN_DESCRIPTION =
  "Run a short JavaScript program (ES2023 in a QuickJS sandbox: no Node, files, network or timers) that drives the game through the bridge, instead of many tool calls; top-level await and return work. " +
  "API: `await mc.call(method, params)` calls a bridge tool by name or RPC method (mc.call(\"get_self\") = mc.call(\"player.getState\")); every bridge tool is also a helper with the same parameters and checks, e.g. `await mc.get_self()`, `await mc.get_inventory()`, `await mc.break_block({ x, y, z })`. supervised_* tools are refused; agent tools (observe, surroundings, collect_blocks, travel_to, ...) are not helpers, and world scans (find_blocks, get_blocks_region) need an integrated server (no_server on a remote one). " +
  "A failed call throws an Error with `code` (e.g. capability_disabled) and `data`; the mod's enable* locks apply. `mc.log(...)` / console.log record output, `await mc.sleep(ms)` waits (with the mod's reflexes on it wakes early on death, damage or low air and resolves to \"dead\", \"damaged\" or \"low_air\"), `mc.args` holds args. Return a JSON value as the result. " +
  `Limits: timeoutSeconds (default ${DEFAULT_LIMITS.timeoutMs / 1000}, max ${MAX_TIMEOUT_MS / 1000}), ${DEFAULT_LIMITS.memoryBytes / 1048576} MiB memory, ${DEFAULT_LIMITS.maxCalls} calls, ${DEFAULT_LIMITS.maxSliceMs / 1000} s of computation between awaits, ${DEFAULT_LIMITS.maxLogChars / 1000} KB of log. ` +
  "A failed or stopped script makes no more calls and movement, navigation and mining are released (sneak last, once the player has stopped); a script that ends well with walking keys, jump or sprint still held has them released. One script at a time, never during an agent job. Keep a program that worked with save_skill.";

export const SCRIPT_TOOLS: ScriptToolDef[] = [
  {
    name: "run_script",
    title: "Run a script",
    description: RUN_DESCRIPTION,
    inputSchema: { code: code.describe("The program: the body of an async function."), args, timeoutSeconds },
    annotations: SCRIPT,
    run: async (host, owner, a) => {
      const run = await host.run(a.code, { args: a.args, owner, ...(a.timeoutSeconds ? { timeoutMs: a.timeoutSeconds * 1000 } : {}) });
      return { text: formatRun(run), isError: !run.ok };
    },
  },
  {
    name: "save_skill",
    title: "Save a script as a skill",
    description:
      "Keep a program that worked as a named skill of this world, to run again with run_skill and new args (read them from mc.args). The code is compiled first; a syntax error is refused. Saving under an existing name replaces it.",
    inputSchema: {
      name: skillName.describe("Skill name, e.g. mine_vein or build_wall."),
      description: z.string().min(1).max(300).describe("What it does and which args it takes."),
      code: code.describe("The program, as for run_script."),
    },
    annotations: OVERWRITE,
    needsRuntime: true,
    run: async (host, _owner, a) => {
      const rt = runtimeOf(host);
      const err = await compileScript(a.code);
      if (err) return { text: `not saved: ${err.name}: ${err.message}${err.stack ? `\n  ${err.stack.trim()}` : ""}`, isError: true };
      const world = await rt.world();
      const created = rt.skills.save(world, { name: a.name, description: a.description, code: a.code });
      return { text: `${created ? "saved" : "replaced"} skill ${a.name} (${a.code.length} chars)` };
    },
  },
  {
    name: "list_skills",
    title: "List skills",
    description: "The saved skills of this world with their descriptions and last outcome. With name, also that skill's code.",
    inputSchema: { name: skillName.optional().describe("Show this skill's code too.") },
    annotations: READ,
    needsRuntime: true,
    run: async (host, _owner, a) => {
      const rt = runtimeOf(host);
      const world = await rt.world();
      if (a.name) {
        const s = rt.skills.get(world, a.name);
        if (!s) return { text: `no skill ${a.name}`, isError: true };
        return { text: `${formatSkill(s)}\n---\n${s.code}` };
      }
      const all = rt.skills.list(world);
      if (all.length === 0) return { text: "no skills yet; keep a program that worked with save_skill" };
      return { text: [`# skills · ${all.length}`, ...all.map(formatSkill)].join("\n") };
    },
  },
  {
    name: "run_skill",
    title: "Run a skill",
    description: "Run a saved skill with args (its mc.args), under the same sandbox and limits as run_script.",
    inputSchema: { name: skillName, args, timeoutSeconds },
    annotations: SCRIPT,
    needsRuntime: true,
    run: async (host, owner, a) => {
      const rt = runtimeOf(host);
      const world = await rt.world();
      const skill = rt.skills.get(world, a.name);
      if (!skill) return { text: `no skill ${a.name}; list_skills shows the saved ones`, isError: true };
      const run = await host.run(skill.code, { args: a.args, owner, ...(a.timeoutSeconds ? { timeoutMs: a.timeoutSeconds * 1000 } : {}) });
      rt.skills.recordRun(world, skill.name, run.ok);
      return { text: formatRun(run, `skill ${skill.name}`), isError: !run.ok };
    },
  },
  {
    name: "delete_skill",
    title: "Delete a skill",
    description: "Delete a saved skill of this world.",
    inputSchema: { name: skillName },
    annotations: OVERWRITE,
    needsRuntime: true,
    run: async (host, _owner, a) => {
      const rt = runtimeOf(host);
      const world = await rt.world();
      return rt.skills.delete(world, a.name) ? { text: `deleted skill ${a.name}` } : { text: `no skill ${a.name}`, isError: true };
    },
  },
];
