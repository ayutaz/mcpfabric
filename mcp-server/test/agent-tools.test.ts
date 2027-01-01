import assert from "node:assert/strict";
import { test } from "./shard.js";
import { z } from "zod";

import { AgentRuntime } from "../src/agent/runtime.js";
import { AGENT_TOOLS, AgentSession } from "../src/agent/tools.js";
import { blazeStand, leaveSpawner } from "../src/agent/blaze.js";
import { bowElevation, breakCagedCrystals, dragonHead, shootCrystals } from "../src/agent/end.js";
import { enderPocket } from "../src/agent/ender.js";
import { ENDERMEN_KEY, gapCrossing, netherSearch, type CrossGapInput, type EndermenSpots } from "../src/agent/nether.js";
import { fight, holdItem, pickUpDrops, travel } from "../src/agent/skills.js";
import { FakeWorld, vanillaRecipes } from "./fake-world.js";

function setup(world = new FakeWorld()) {
  world.recipes = vanillaRecipes();
  const rt = new AgentRuntime(world, { dbPath: ":memory:" });
  const session = new AgentSession();
  const tool = (name: string, args: Record<string, unknown> = {}) => {
    const def = AGENT_TOOLS.find((t) => t.name === name);
    if (!def) throw new Error(`no tool ${name}`);
    // Parse like the MCP SDK does, so schema defaults apply and invalid schemas fail the test.
    return def.run(rt, session, z.object(def.inputSchema).parse(args));
  };
  return { world, rt, session, tool };
}

type Harness = ReturnType<typeof setup>;

/**
 * A 3×3 hut at 5 64 5 with a door in the south wall facing south, an empty cell inside and a flat
 * roof; the entrance spot is just outside the door.
 */
const HUT = {
  name: "hut",
  origin: { x: 5, y: 64, z: 5 },
  palette: { "#": "oak_planks", D: "oak_door[facing=south,half=lower]", d: "oak_door[facing=south,half=upper]" },
  layers: [["###", "#.#", "#D#"], ["###", "#.#", "#d#"], ["###", "###", "###"]],
  spots: [{ name: "entrance", x: 1, y: 0, z: 3 }, { name: "inside", x: 1, y: 0, z: 1 }],
};

/** A chest at 2 64 1 holding five raw iron, within reach of the player. */
function withChest(world: FakeWorld): FakeWorld {
  world.set({ x: 2, y: 64, z: 1 }, "minecraft:chest");
  world.containers.set("2,64,1", new Map([[0, { id: "minecraft:raw_iron", count: 5 }]]));
  return world;
}

/**
 * Every agent tool by name, each run against the fake world with a check of its output or effect.
 * A new tool fails the first test until it is added here.
 */
const AGENT_TOOL_CASES: Record<string, (h: Harness) => Promise<void>> = {
  // orientation
  agent_brief: async ({ world, tool }) => {
    world.give("minecraft:oak_log", 3);
    await tool("goal_add", { title: "Build a hut" });
    const brief = await tool("agent_brief");
    assert.match(brief, /^# brief · world sp:test · memory 0 entries · map 0 chunks/);
    assert.match(brief, /inventory: oak_log×3/);
    assert.match(brief, /goal: #1 Build a hut/);
    assert.match(brief, /map: nothing mapped here yet/);
    assert.match(brief, /missing: no pickaxe \(stone, coal and iron need one\)/);
    assert.doesNotMatch(brief, /no bed/, "a fresh start gathers wood and stone before the bed");
    world.give("minecraft:stone_pickaxe", 1);
    assert.match(await tool("agent_brief"), /missing: no bed \(lost when you died\?\)/);
    world.give("minecraft:white_bed", 1);
    assert.doesNotMatch(await tool("agent_brief"), /missing:/);
    for (const [slot, s] of world.slots) if (s.id === "minecraft:stone_pickaxe") world.slots.set(slot, { ...s, damage: 120, maxDamage: 131 });
    assert.match(await tool("agent_brief"), /missing: pickaxe nearly worn out \(11 uses left\): craft a spare now/);
    // E2 12-31 23:10: one blaze rod among 25 kinds went into "+5 more", and the model thought it had none
    for (let i = 0; i < 24; i++) world.give(`minecraft:test_item_${i}`, 64);
    world.give("minecraft:blaze_rod", 1);
    assert.match(await tool("agent_brief"), /inventory: blaze_rod×1 test_item_\d+×64 .* \+\d+ more/);
  },
  observe: async ({ world, rt, tool }) => {
    world.set({ x: 3, y: 64, z: 3 }, "minecraft:crafting_table").set({ x: 8, y: 60, z: 8 }, "minecraft:coal_ore");
    const out = await tool("observe", { radius: 1, find: ["coal_ore"] });
    assert.match(out, /9 chunks \(9 new\)/);
    assert.match(out, /new places: #1 crafting table/);
    assert.match(out, /found: coal_ore @ 8 60 8/);
    assert.equal(rt.map.count("sp:test"), 9);
  },
  map_view: async ({ world, tool }) => {
    world.set({ x: 20, y: 64, z: 4 }, "minecraft:chest");
    await tool("observe", { radius: 1 });
    const rows = (await tool("map_view", { radius: 2 })).split("\n");
    assert.match(rows[0]!, /^north ↑ · 1 char = 1 chunk/);
    assert.deepEqual(rows.slice(1, 6), ["?????", "?...?", "?.@C?", "?...?", "?????"], "a 3×3 explored block, the chest one chunk east");
    assert.match(rows[6]!, /C storage/);
  },
  surroundings: async ({ world, tool }) => {
    world.mobs.push({ uuid: "z1", type: "minecraft:zombie", x: 3.5, y: 64, z: 5.5, health: 20 });
    world.set({ x: 0, y: 64, z: -4 }, "minecraft:crafting_table");
    const out = await tool("surroundings", { radius: 16 });
    assert.match(out, /^facing south at 1 64 1 · on ground/);
    assert.match(out, /hostile:\n  zombie 20hp: 5 ahead, 3 left · 5\.8 m \(11 o'clock\) · 4 64 6 · uuid z1$/m);
    assert.match(out, /places:\n  crafting_table: 5 behind, 1 right · 4\.5 m \(6 o'clock\) · 0 64 -4/);
    world.mobs.push({ uuid: "e1", type: "minecraft:eye_of_ender", kind: "object", x: 1.5, y: 66, z: 3.5, health: 0, vx: 0.3, vz: -0.3 });
    assert.match(await tool("surroundings", { radius: 16 }), /objects:\n  eye_of_ender: .* · uuid e1 · flying NE$/m);
  },
  // memory
  remember: async ({ rt, tool }) => {
    assert.match(await tool("remember", { kind: "place", title: "Home", tags: ["base"] }), /^remembered #1 place "Home" @ 1 64 1 overworld$/);
    assert.match(await tool("remember", { title: "Lava lake", x: 40, y: 12, z: -8 }), /^remembered #2 note "Lava lake" @ 40 12 -8/);
    assert.equal(rt.memory.count("sp:test"), 2);
  },
  recall: async ({ tool }) => {
    await tool("remember", { title: "Village to the east", body: "has a blacksmith" });
    await tool("remember", { title: "Mineshaft entrance" });
    const hits = await tool("recall", { query: "village", fresh: true });
    assert.match(hits, /# recall "village" · 1 hit/);
    assert.match(hits, /#1 note "Village to the east"/);
    assert.doesNotMatch(hits, /Mineshaft/);
    assert.match(await tool("recall", { ids: [2] }), /#2 note "Mineshaft entrance"/);
  },
  memory_update: async ({ rt, tool }) => {
    await tool("remember", { title: "Old note" });
    assert.match(await tool("memory_update", { id: 1, title: "Fixed note", tags: ["base"] }), /^updated #1 note "Fixed note"/);
    assert.equal(rt.memory.get("sp:test", 1)!.title, "Fixed note");
    assert.deepEqual(rt.memory.get("sp:test", 1)!.tags, ["base"]);
    assert.equal(await tool("memory_update", { id: 1, delete: true }), "deleted #1");
    assert.equal(rt.memory.get("sp:test", 1), undefined);
    assert.equal(await tool("memory_update", { id: 9, title: "x" }), "#9 not found");
  },
  memory_verify: async ({ world, tool }) => {
    assert.equal(await tool("memory_verify"), "nothing to verify (no remembered blocks here)");
    withChest(world);
    await tool("observe", { radius: 1 });
    assert.match(await tool("memory_verify"), /1 checked · 0 invalid\n#1 chest @ 2 64 1: valid/);
    world.blocks.delete("2,64,1");
    assert.match(await tool("memory_verify"), /1 invalid\n#1 chest @ 2 64 1: gone \(now air\)/);
  },
  // goals
  goal_add: async ({ rt, tool }) => {
    assert.match(await tool("goal_add", { title: "Iron kit", doneWhen: "iron pickaxe" }), /^added #1 \[pending\] Iron kit\nnext: #1 Iron kit/);
    assert.match(await tool("goal_add", { title: "Mine iron", parent: 1, activate: true }), /^added #2 \[active\] Mine iron under #1/);
    assert.equal(rt.goals.all("sp:test").length, 2);
  },
  goal_update: async ({ tool }) => {
    await tool("goal_add", { title: "Iron kit" });
    await tool("goal_add", { title: "Mine iron", parent: 1 });
    const done = await tool("goal_update", { id: 2, status: "done", outcome: "12 raw iron" });
    assert.match(done, /^#2 \[done\] Mine iron\nall subgoals of #1 are closed/);
    assert.match(await tool("goal_update", { id: 1, status: "done" }), /no open goals left/);
    assert.equal(await tool("goal_update", { id: 1, delete: true }), "deleted #1 and its subgoals");
  },
  goal_list: async ({ tool }) => {
    assert.equal(await tool("goal_list"), "no goals yet — add one with goal_add");
    await tool("goal_add", { title: "Shelter", detail: "before night" });
    await tool("goal_add", { title: "Old plan" });
    await tool("goal_update", { id: 2, status: "dropped" });
    const list = await tool("goal_list");
    assert.match(list, /#1 \[pending\] Shelter ◀ next/);
    assert.match(list, /next detail: before night/);
    assert.doesNotMatch(list, /Old plan/);
    assert.match(await tool("goal_list", { all: true }), /Old plan/);
  },
  // planning
  plan_craft: async ({ world, tool }) => {
    world.give("minecraft:oak_log", 1);
    const plan = await tool("plan_craft", { item: "stick", count: 4 });
    assert.match(plan, /^# plan stick ×4 — craftable now from inventory/);
    assert.match(plan, /uses from inventory: oak_log×1/);
    assert.match(await tool("plan_craft", { item: "oak_log" }), /no recipe produces oak_log/);
  },
  get_recipes: async ({ tool }) => {
    const sticks = await tool("get_recipes", { item: "stick" });
    assert.match(sticks, /^crafting 1×2: stick×4 ← oak_planks\|birch_planks\|spruce_planks, oak_planks\|birch_planks\|spruce_planks$/);
    assert.match(await tool("get_recipes", { item: "iron_pickaxe" }), /crafting 3×3 \(locked\): iron_pickaxe×1/);
    assert.equal(await tool("get_recipes", { item: "diamond" }), "no recipes produce diamond");
  },
  explore_next: async ({ tool }) => {
    assert.equal(await tool("explore_next"), "the map is empty here — run observe first");
    await tool("observe", { radius: 1 });
    const next = (await tool("explore_next", { count: 2 })).split("\n");
    assert.equal(next.length, 2);
    for (const line of next) assert.match(line, /^chunk -?\d+,-?\d+ → walk to -?\d+ \d+ -?\d+ \(\d+ ?m? [NESW]{1,2}, via plains\)$/);
  },
  // jobs
  travel_to: async ({ world, rt, tool }) => {
    const out = await tool("travel_to", { x: 30, z: -12, waitSeconds: 30 });
    assert.match(out, /\[done\]/);
    assert.ok(Math.hypot(world.player.x - 30, world.player.z + 12) < 4, "the player arrived");
    await assert.rejects(tool("travel_to", { x: 5 }), /give x and z/);
    // a wither skeleton on the way: fight it there rather than walk on past it (or hand the stop to the model)
    world.give("minecraft:iron_sword", 1, 0);
    world.give("minecraft:shield", 1, 20);
    world.mobs.push({ uuid: "w1", type: "minecraft:wither_skeleton", x: 2.5, y: 64, z: 0.5, health: 20 });
    const past = await tool("travel_to", { x: 0, z: 0, waitSeconds: 30 });
    assert.match(past, /\[done\]/);
    assert.match(past, /wither_skeleton within 4 blocks: fighting before walking on/);
    // the shield goes up toward it between swings
    assert.match(past, /shield in the off hand[\s\S]*shield raised \d+ time/);
    assert.ok(world.calls.includes("control.startUsing") && world.calls.includes("control.stopUsing"), "raised and lowered");
    assert.ok(!world.mobs.some((m) => m.uuid === "w1"), "the wither skeleton is dead");
    world.mobs.length = 0;
    // in the Nether a wither skeleton on the way is dug in from, not fought (D1 12-18 01:27, 01:55; R2 01:24)
    world.player.dimension = "minecraft:the_nether";
    world.shelterReflex = "on";
    world.mobs.push({ uuid: "w2", type: "minecraft:wither_skeleton", x: 10.5, y: 64, z: 0.5, health: 20 });
    const dugIn = await tool("travel_to", { x: 8, z: 0, waitSeconds: 30 });
    assert.match(dugIn, /\[done\]/, dugIn);
    assert.match(dugIn, /dug in at -?\d+ \d+ -?\d+ and sealed the top/, dugIn);
    assert.doesNotMatch(dugIn, /fighting before walking on/, dugIn);
    world.shelterReflex = "off";
    world.mobs.length = 0;
    await tool("travel_to", { x: 0, z: 0, waitSeconds: 30 });
    // hurt in the Nether with a blaze shooting: stop and say to wall in
    world.player.health = 12;
    world.mobs.push({ uuid: "b9", type: "minecraft:blaze", x: 18.5, y: 66, z: 0.5, health: 20 });
    assert.match(await tool("travel_to", { x: 30, z: 0, waitSeconds: 30 }), /\[failed\][\s\S]*stopped: health 12 with 1 blaze shooting[\s\S]*blaze_stand right here/);
    // not up to the blazes themselves
    await assert.rejects(tool("travel_to", { x: 20, z: 3, waitSeconds: 30 }), /1 blaze within 10 blocks of 20 \d+ 3[\s\S]*start blaze_stand where you stand/);
    world.mobs.length = 0;
    // nor up to the spawner with no blaze in sight (D3 12-18 07:06)
    world.player.health = 20;
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 40, y: 64, z: 0, at: Date.now() });
    await assert.rejects(tool("travel_to", { x: 38, y: 63, z: 3, waitSeconds: 30 }), /38 63 3 is 4 blocks from the blaze spawner at 40 64 0[\s\S]*start blaze_stand/);
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 4000, y: 64, z: 0, at: Date.now() });
    // nor into a crowd of them at full health
    world.player.health = 20;
    const px = Math.floor(world.player.x);
    for (let i = 0; i < 4; i++) world.mobs.push({ uuid: `bc${i}`, type: "minecraft:blaze", x: px - 8.5 + i, y: 66, z: 4.5, health: 20 });
    world.navFail = "moving"; // still under way when it looks round
    assert.match(await tool("travel_to", { x: px - 40, z: 6, waitSeconds: 30 }), /\[failed\][\s\S]*stopped: 4 blazes within 16 blocks[\s\S]*blaze_stand right here/);
    world.navFail = undefined;
    world.mobs.length = 0;
    world.player.health = 20;
    world.player.dimension = "minecraft:overworld";
    // hurt with pillagers shooting: stop too
    world.player.health = 11;
    world.mobs.push({ uuid: "p9", type: "minecraft:pillager", x: 8.5, y: 64, z: 0.5, health: 24 });
    assert.match(await tool("travel_to", { x: 0, z: 0, waitSeconds: 30 }), /stopped: health 11 with 1 pillager shooting[\s\S]*out of their line of sight/);
    world.mobs.length = 0;
    world.player.health = 20;
  },
  leave_spawner: async ({ world, tool }) => {
    assert.match(await tool("leave_spawner", { waitSeconds: 5 }), /\[failed\][\s\S]*not in the Nether/);
    world.player.dimension = "minecraft:the_nether";
    assert.match(await tool("leave_spawner", { waitSeconds: 5 }), /\[done\][\s\S]*0 blazes within 16 blocks: no need/);
  },
  ender_pocket: async ({ tool }) => {
    assert.match(await tool("ender_pocket", { waitSeconds: 5 }), /\[failed\][\s\S]*no enderman within 32 blocks/);
  },
  blaze_stand: async ({ world, tool }) => {
    assert.match(await tool("blaze_stand", { waitSeconds: 5 }), /\[failed\][\s\S]*go to the Nether first/);
    // no spawner in sight, a blaze west: walls in where the player stands without walking
    world.player.dimension = "minecraft:the_nether";
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 16, 2);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -4.5, y: 65, z: 0.5, health: 20 });
    const paths = world.paths.length;
    const out = await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 3 });
    assert.match(out, /no spawner in sight; a pocket here at 0 64 0 open toward the blaze/);
    assert.equal(world.paths.length, paths, "no walk to the cell it stands in");
    await tool("job_cancel", {});
    // knocked off the pocket while it is planned, and the walk back ends a step past it: build it there instead
    world.player = { ...world.player, x: 0.5, y: 64, z: 0.5 };
    world.mobs.length = 0;
    world.mobs.push({ uuid: "b5", type: "minecraft:blaze", x: -4.5, y: 65, z: 0.5, health: 20 });
    let knocked = false;
    world.onBlocks = () => {
      if (!knocked) {
        knocked = true;
        world.player.z += 2;
      }
    };
    world.navNudge = { dx: 0, dz: 1 };
    const nudged = await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 3 });
    world.onBlocks = undefined;
    world.navNudge = undefined;
    assert.match(nudged, /off the pocket by a step: building it here at 0 64 1 instead/);
    assert.doesNotMatch(nudged, /did not reach the stand/);
    await tool("job_cancel", {});
    world.player = { ...world.player, x: 0.5, y: 64, z: 0.5 };
    // a blaze far off: walk up toward it first, then the pocket
    world.mobs.length = 0;
    world.mobs.push({ uuid: "b2", type: "minecraft:blaze", x: 0.5, y: 65, z: 14.5, health: 20 });
    const far = await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 3 });
    assert.match(far, /walked up toward the blaze at \d+ 65 1[45]: now|no way up to the blaze/);
    await tool("job_cancel", {});
    world.mobs.length = 0;
    world.player = { ...world.player, x: 0.5, y: 64, z: 0.5 };
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -4.5, y: 65, z: 0.5, health: 20 });
    // a wither skeleton by the blaze: no walk up, a pocket where the player stands
    world.mobs.length = 0;
    world.player = { ...world.player, x: 0.5, y: 64, z: 0.5 };
    world.mobs.push({ uuid: "b4", type: "minecraft:blaze", x: 0.5, y: 65, z: 12.5, health: 20 });
    world.mobs.push({ uuid: "w4", type: "minecraft:wither_skeleton", x: 2.5, y: 64, z: 14.5, health: 20 });
    const guarded = await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 3 });
    assert.match(guarded, /not walking up to the blaze at \d+ 65 1[23] \(wither skeletons by it\)/);
    await tool("job_cancel", {});
    // a guarded blaze close, a free one further off: it goes for the free one (pockets far from blazes killed none)
    world.mobs.length = 0;
    world.player = { ...world.player, x: 0.5, y: 64, z: 0.5 };
    world.mobs.push({ uuid: "b5", type: "minecraft:blaze", x: 0.5, y: 65, z: 10.5, health: 20 });
    world.mobs.push({ uuid: "w5", type: "minecraft:wither_skeleton", x: 2.5, y: 64, z: 12.5, health: 20 });
    world.mobs.push({ uuid: "b6", type: "minecraft:blaze", x: 0.5, y: 65, z: -20.5, health: 20 });
    const free = await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 5 });
    assert.match(free, /blaze at -?\d+ 65 -2[01] \(2[01] m off, no wither skeleton by it\): going closer first/);
    assert.doesNotMatch(free, /not walking up to the blaze at \d+ 65 10/);
    assert.ok(world.player.z < -5, `it went toward the free blaze (z ${world.player.z})`);
    await tool("job_cancel", {});
    // none in sight now: back to where surroundings saw one
    world.mobs.length = 0;
    world.mobs.push({ uuid: "b3", type: "minecraft:blaze", x: 24.5, y: 65, z: 0.5, health: 20 });
    assert.match(await tool("surroundings", { radius: 32 }), /a blaze is in sight: start blaze_stand now/);
    world.mobs.length = 0;
    const back = await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 5 });
    assert.match(back, /no blaze in sight: going back to where one was seen at 24 65 0/);
    await tool("job_cancel", {});
    world.player = { ...world.player, x: 0.5, y: 64, z: 0.5 };
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -4.5, y: 65, z: 0.5, health: 20 });
    // a fight for blazes in the Nether walls in first too
    const fought = await tool("fight", { types: ["blaze"], radius: 16, maxSeconds: 30, waitSeconds: 3 });
    assert.match(fought, /blazes in the Nether: walling in a stand first/);
    await tool("job_cancel", {});
    world.mobs.length = 0;
    world.player.dimension = "minecraft:overworld";
  },
  dig_up: async ({ world, tool }) => {
    world.give("minecraft:cobblestone", 32, 1); // pillar blocks: without them it climbs a staircase instead
    world.player.y = 40;
    for (let y = 42; y < 64; y++) world.set({ x: 0, y, z: 0 }, "minecraft:stone");
    const out = await tool("dig_up", { waitSeconds: 30 });
    assert.match(out, /\[done\][\s\S]*open space above at 1 64 1 after climbing 24 blocks/);
    assert.deepEqual(world.paths[0], { x: 0, y: 43, z: 0, reachRadius: 0.8, timeoutSeconds: 150, allowDig: true, allowPillar: true, allowSwim: false }, "a short hop, not the whole climb; by hand it may take its time");
    const handHops = world.paths.length;
    world.give("minecraft:stone_pickaxe", 1, 0);
    world.player.x = 0.5;
    world.player.z = 0.5;
    world.player.y = 40;
    for (let y = 42; y < 64; y++) world.set({ x: 0, y, z: 0 }, "minecraft:stone");
    await tool("dig_up", { waitSeconds: 30 });
    assert.equal(world.paths[handHops]!.timeoutSeconds, 60, "with a pickaxe the hop keeps the short limit");
    world.slots.delete(0);
    world.player.y = 40;
    world.set({ x: 0, y: 43, z: 0 }, "minecraft:water");
    // water overhead: it moves one column over and climbs there
    assert.match(await tool("dig_up", { waitSeconds: 30 }), /\[done\][\s\S]*no way up at 0 40 0: moved over to/);
    world.player.x = 0.5;
    world.player.z = 0.5;
    world.player.y = 40;
    world.set({ x: 0, y: 43, z: 0 }, "minecraft:stone");
    world.unreachable.add("0,43,0");
    for (const k of ["1,40,0", "-1,40,0", "0,40,1", "0,40,-1"]) world.unreachable.add(k);
    // nor a staircase step up
    for (const k of ["1,41,0", "-1,41,0", "0,41,1", "0,41,-1", "2,41,1", "0,41,1", "1,41,2", "1,41,0"]) world.unreachable.add(k);
    world.slots.delete(1);
    const stuck = await tool("dig_up", { waitSeconds: 30 });
    assert.match(stuck, /no way up from 1 40 1 \(climbed 0\): you have no pickaxe for the stone overhead: craft one first/);
    assert.match(stuck, /you have no pillar blocks \(cobblestone, dirt...\): mine some first/);
  },
  explore: async ({ world, rt, tool }) => {
    const out = await tool("explore", { legs: 1, waitSeconds: 30 });
    assert.match(out, /\[done\]/);
    assert.match(out, /done: 1 leg, \+\d+ chunks mapped/);
    assert.ok(rt.map.count("sp:test") > 0, "the walked area was mapped");
    assert.ok(world.calls.includes("nav.pathTo"), "it walked to a frontier");
  },
  collect_blocks: async ({ world, tool }) => {
    world.set({ x: 4, y: 64, z: 2 }, "minecraft:oak_log");
    const out = await tool("collect_blocks", { blocks: ["oak_log"], count: 1, waitSeconds: 30 });
    assert.match(out, /\[done\][\s\S]*broke 1\/1 oak_log; inventory \+oak_log×1/);
    assert.equal(world.count("minecraft:oak_log"), 1);
    // A log with lava behind it is left: the hole would let the lava out onto the player.
    world.set({ x: 3, y: 64, z: 2 }, "minecraft:oak_log").set({ x: 3, y: 64, z: 3 }, "minecraft:lava");
    world.set({ x: 5, y: 64, z: -3 }, "minecraft:oak_log");
    const lava = await tool("collect_blocks", { blocks: ["oak_log"], count: 1, waitSeconds: 30 });
    assert.match(lava, /left oak_log @ 3 64 2: lava next to it/);
    assert.match(lava, /\[done\][\s\S]*broke 1\/1 oak_log/);
    assert.equal(world.blocks.get("3,64,2"), "minecraft:oak_log", "the log by the lava is still there");
    world.set({ x: 3, y: 64, z: 2 }, "minecraft:air").set({ x: 3, y: 64, z: 3 }, "minecraft:air");
    // Line of sight: a buried ore is not offered, and the failure says how to find one fairly.
    world.lineOfSight = true;
    world.set({ x: 6, y: 59, z: 6 }, "minecraft:iron_ore");
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      world.set({ x: 6 + dx!, y: 59 + dy!, z: 6 + dz! }, "minecraft:stone");
    }
    const hidden = await tool("collect_blocks", { blocks: ["iron_ore"], count: 1, waitSeconds: 30 });
    assert.match(hidden, /\[failed\][\s\S]*no iron_ore in sight within 48m[\s\S]*branch mine/);
  },
  fight: async ({ world, tool }) => {
    world.give("minecraft:stone_sword", 1, 3);
    world.mobs.push({ uuid: "z1", type: "minecraft:zombie", x: 2, y: 64, z: 1, health: 20 });
    world.mobs.push({ uuid: "c1", type: "minecraft:creeper", x: 6, y: 64, z: 1, health: 20 });
    const out = await tool("fight", { radius: 12, waitSeconds: 30 });
    assert.match(out, /\[done\][\s\S]*no hostile mobs within 12: 3 hits with stone_sword, 1 target killed or gone/);
    assert.deepEqual(world.mobs.map((m) => m.uuid), ["c1"], "the zombie died, the creeper was left alone");
    assert.ok(!world.calls.includes("attack:c1"));
    world.mobs.push({ uuid: "s1", type: "minecraft:sheep", x: 3, y: 64, z: 2, health: 8, kind: "passive" });
    assert.match(await tool("fight", { radius: 12, waitSeconds: 30 }), /no hostile mobs within 12: 0 hits/, "animals are left alone by default");
    const hunt = await tool("fight", { radius: 12, types: ["sheep"], waitSeconds: 30 });
    assert.match(hunt, /\[done\][\s\S]*no sheep within 12: 2 hits/);
    assert.deepEqual(world.mobs.map((m) => m.uuid), ["c1"]);
    // Peaceful until provoked: left alone unless named.
    world.mobs.push({ uuid: "p1", type: "minecraft:zombified_piglin", x: 2, y: 64, z: 2, health: 20 });
    world.mobs.push({ uuid: "e1", type: "minecraft:enderman", x: 3, y: 64, z: 3, health: 40 });
    assert.match(await tool("fight", { radius: 12, waitSeconds: 30 }), /no hostile mobs within 12: 0 hits/, "a zombified piglin and an enderman are left alone by default");
    assert.ok(!world.calls.includes("attack:p1") && !world.calls.includes("attack:e1"));
    const named = await tool("fight", { radius: 12, types: ["zombified_piglin"], waitSeconds: 30 });
    assert.match(named, /\[done\][\s\S]*no zombified_piglin within 12: [1-9]\d* hits/);
    assert.deepEqual(world.mobs.map((m) => m.uuid), ["c1", "e1"]);
    // hold: hit what comes within reach, never chase, eat when hungry, fetch a rod that fell close, keep going.
    world.mobs.length = 0;
    world.player = { ...world.player, x: 0.5, y: 64, z: 0.5, food: 10 };
    world.reach = 4.5;
    world.give("minecraft:cooked_beef", 3, 5).give("minecraft:shield", 1, 7);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: 3.5, y: 65, z: 0.5, health: 20 });
    world.mobs.push({ uuid: "b2", type: "minecraft:blaze", x: 0.5, y: 66, z: 10.5, health: 20 });
    world.drops.push({ uuid: "rod1", id: "minecraft:blaze_rod", count: 1, x: 2.5, y: 64, z: 0.5 });
    world.paths.length = 0;
    const held = await tool("fight", { radius: 16, types: ["blaze"], hold: true, maxSeconds: 6, waitSeconds: 30 });
    assert.match(held, /\[done\][\s\S]*time limit: held 1 64 1; 1 killed, 3 hits with stone_sword, ate [1-9], picked up 1/);
    assert.ok(!world.calls.includes("attack:b2") && world.mobs.some((m) => m.uuid === "b2"), "the far blaze is not chased");
    assert.ok(world.paths.every((pt) => Math.abs(Number(pt.z) - 10.5) > 3), "no path towards it either");
    assert.equal(world.count("minecraft:blaze_rod"), 1);
    assert.ok(world.calls.includes("eat:minecraft:cooked_beef") && world.player.food > 10);
    // the shield goes to the off hand and is held up toward the blaze that stays out of reach
    assert.match(held, /shield raised [1-9]\d* time/);
    assert.match(held, /log:[\s\S]*shield in the off hand/);
    assert.ok(world.looks.some((l) => l.x === 0.5 && l.z === 10.5), "faced the far blaze");
    assert.equal(world.using, false, "the shield is lowered when the job ends");
    // a rod on a ledge the walker cannot reach: tried once, not again and again
    world.mobs.length = 0;
    world.player = { ...world.player, x: 0.5, y: 64, z: 0.5 };
    world.drops.push({ uuid: "rod2", id: "minecraft:blaze_rod", count: 1, x: 3.5, y: 64, z: 0.5 });
    world.unreachable.add("3,64,0");
    const ledge = await tool("fight", { radius: 16, types: ["blaze"], hold: true, maxSeconds: 6, waitSeconds: 30 });
    assert.equal((ledge.match(/fetching 1x blaze_rod/g) ?? []).length, 1, ledge);
    assert.match(ledge, /could not reach the blaze_rod at [34] 64 [01]/);
    world.unreachable.clear();
    world.drops.length = 0;
    // a rod on the spawner's platform, two blocks above the stand: climbed to with a block under the feet
    world.player = { ...world.player, x: 0.5, y: 64, z: 0.5 };
    world.noPathUp = true;
    world.pillarUp = true;
    world.drops.push({ uuid: "rod3", id: "minecraft:blaze_rod", count: 1, x: 2.5, y: 66, z: 1.5 });
    const rods = world.count("minecraft:blaze_rod");
    const up = await tool("fight", { radius: 16, types: ["blaze"], hold: true, maxSeconds: 6, waitSeconds: 30 });
    assert.match(up, /the blaze_rod at [23] 66 [12] is 2 up: climbing to it/, up);
    assert.equal(world.count("minecraft:blaze_rod"), rods + 1, up);
    world.noPathUp = false;
    world.pillarUp = false;
    world.drops.length = 0;
    // a plain fight with a blaze about holds the spot too: no path toward the blaze out of reach
    world.mobs.length = 0;
    world.mobs.push({ uuid: "b3", type: "minecraft:blaze", x: 0.5, y: 66, z: 10.5, health: 20 });
    world.paths.length = 0;
    const plain = await tool("fight", { radius: 16, maxSeconds: 6, waitSeconds: 30 });
    assert.match(plain, /a blaze about: holding this spot instead of chasing/);
    assert.match(plain, /\[done\][\s\S]*held 1 64 1/);
    assert.ok(world.paths.every((pt) => Math.abs(Number(pt.z) - 10.5) > 3), "the blaze is not chased");
    // hold against endermen: one out of reach is looked in the eyes (that draws it), not chased.
    world.mobs.length = 0;
    world.mobs.push({ uuid: "e9", type: "minecraft:enderman", kind: "hostile", x: 10.5, y: 64, z: 0.5, health: 40 });
    world.paths.length = 0;
    world.looks.length = 0;
    assert.match(await tool("fight", { types: ["enderman"], hold: true, radius: 16, maxSeconds: 5, waitSeconds: 30 }), /\[done\][\s\S]*time limit/);
    assert.ok(world.looks.some((l) => l.x === 10.5 && Math.abs(l.y - 66.55) < 0.01), "its eyes were looked at");
    assert.equal(world.paths.length, 0);
    // hunting for food: with none in range it explores up to `seek` legs looking for them
    let seekHunt = await tool("fight", { types: ["cow"], radius: 12, seek: 2, maxSeconds: 60, waitSeconds: 50 });
    // Under load the legs take past the first wait (2027-01-02, CPU at 91%): wait on to the end.
    if (/\[running\]/.test(seekHunt)) seekHunt = await tool("job_status", { waitSeconds: 50 });
    assert.match(seekHunt, /\[done\][\s\S]*no cow within 12: 0 hits with stone_sword, 0 targets killed or gone, 2 legs explored/);
    assert.ok(world.paths.length >= 2, "each leg walked out to look");
    // a search that found nothing turns the next one another way (not the same empty land or sea again)
    const p0 = { x: world.player.x, z: world.player.z };
    if (/\[running\]/.test(await tool("fight", { types: ["cow"], radius: 12, seek: 2, maxSeconds: 60, waitSeconds: 50 }))) await tool("job_status", { waitSeconds: 50 });
    const a1 = Math.atan2(p0.z, p0.x);
    const a2 = Math.atan2(world.player.z - p0.z, world.player.x - p0.x);
    const turn = Math.abs(((((a2 - a1) * 180) / Math.PI + 540) % 360) - 180);
    assert.ok(turn > 60, `the second search went another way (turned ${turn.toFixed(0)} degrees)`);
    // on a coast with no land animals, the hunt goes on after the fish seen on the way
    world.mobs.push({ uuid: "f1", type: "minecraft:salmon", kind: "passive", x: world.player.x + 20, y: 64, z: world.player.z, health: 3 });
    const coast = await tool("fight", { types: ["cow"], radius: 12, maxSeconds: 20, waitSeconds: 30 });
    assert.match(coast, /no cow found: going after the 1 salmon\/cod seen on the way instead/);
    assert.ok(world.calls.includes("attack:f1"), "the hunt went on after the salmon and hit it");
  },
  queue_next: async ({ world, tool }) => {
    world.give("minecraft:oak_planks", 4);
    const travel = await tool("travel_to", { x: 20, y: 64, z: 0, waitSeconds: 0 });
    assert.match(travel, /\[(running|done)\]/);
    const queued = await tool("queue_next", { tool: "craft_item", args: { item: "stick", count: 4 } });
    assert.match(queued, /\[(queued|running|done)\]/);
    assert.match(await tool("job_status", { waitSeconds: 20 }), /craft_item|craft/);
    await assert.rejects(Promise.resolve().then(() => tool("queue_next", { tool: "get_self" })));
    // models send nested numbers as strings, or the whole args as a JSON string
    assert.match(await tool("queue_next", { tool: "craft_item", args: { item: "stick", count: "4" } }), /craft/);
    await tool("job_status", { waitSeconds: 20 });
    assert.match(await tool("queue_next", { tool: "craft_item", args: '{"item": "stick", "count": 4}' }), /craft/);
  },
  pick_up_items: async ({ world, tool }) => {
    // a death spot 30 blocks east: walk there, pick up what lies around it, put the armor back on
    world.player.x = 0.5;
    world.player.z = 0.5;
    world.drops.push(
      { uuid: "d1", id: "minecraft:golden_boots", count: 1, x: 30.5, y: 64, z: 2.5 },
      { uuid: "d2", id: "minecraft:iron_chestplate", count: 1, x: 32.5, y: 64, z: 1.5 },
      { uuid: "d3", id: "minecraft:iron_pickaxe", count: 1, x: 29.5, y: 64, z: 4.5 },
      { uuid: "far", id: "minecraft:dirt", count: 1, x: 60.5, y: 64, z: 0.5 },
    );
    const out = await tool("pick_up_items", { x: 30, y: 64, z: 2, waitSeconds: 20 });
    assert.match(out, /\[done\][\s\S]*picked up 3 items around 30 64 2, put on iron_chestplate, golden_boots; nothing left there/);
    assert.equal(world.worn.boots?.id, "minecraft:golden_boots");
    assert.equal(world.worn.chest?.id, "minecraft:iron_chestplate");
    assert.equal(world.count("minecraft:iron_pickaxe"), 1);
    assert.equal(world.drops.length, 1, "the dirt 30 blocks off stays");
    // what killed the player waits by the spot: armed again, fight it
    world.drops.push({ uuid: "d4", id: "minecraft:iron_sword", count: 1, x: 50.5, y: 64, z: 0.5 });
    world.player.x = 49.5;
    world.player.z = 0.5;
    world.mobs.push({ uuid: "ws", type: "minecraft:wither_skeleton", x: 53.5, y: 64, z: 0.5, health: 20 });
    const fought = await tool("pick_up_items", { x: 50, y: 64, z: 0, waitSeconds: 30 });
    assert.match(fought, /picked up 1 item around 50 64 0; nothing left there; then/);
    assert.ok(!world.mobs.some((m) => m.uuid === "ws"), "the wither skeleton was fought");
    // a pack of zombies still about once the items are back: back the way the player came
    world.drops.push({ uuid: "d5", id: "minecraft:stone_sword", count: 1, x: 80.5, y: 64, z: 0.5 });
    world.player.x = 40.5;
    world.player.z = 0.5;
    world.mobs.push({ uuid: "z1", type: "minecraft:zombie", x: 89.5, y: 64, z: 0.5, health: 20 });
    world.mobs.push({ uuid: "z2", type: "minecraft:zombie", x: 80.5, y: 64, z: 9.5, health: 20 });
    const ran = await tool("pick_up_items", { x: 80, y: 64, z: 0, waitSeconds: 30 });
    assert.match(ran, /2 zombies still about at health \d+: going back the way I came, to 5[67] 64 [01]/, ran);
    assert.ok(world.player.x < 62, `went back west: ${world.player.x}`);
    world.mobs.length = 0;
  },
  branch_mine: async ({ world, tool }) => {
    assert.match(await tool("branch_mine", { ores: ["iron_ore"], count: 2, waitSeconds: 30 }), /\[failed\][\s\S]*no pickaxe/);
    world.followY = true;
    world.lineOfSight = true;
    for (let x = -2; x <= 30; x++) for (let z = -4; z <= 14; z++) for (let y = 40; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    // Water in the staircase's way east (it turns south), then a two-block vein in the east wall of the tunnel.
    world.set({ x: 5, y: 59, z: 0 }, "minecraft:water");
    // Gravel over the first step's opening is brought down before the player steps under it.
    world.set({ x: 1, y: 66, z: 0 }, "minecraft:gravel");
    world.set({ x: 5, y: 57, z: 7 }, "minecraft:iron_ore").set({ x: 5, y: 58, z: 7 }, "minecraft:iron_ore");
    world.give("minecraft:wooden_pickaxe", 1, 0);
    assert.match(await tool("branch_mine", { ores: ["iron_ore"], count: 2, waitSeconds: 30 }), /\[failed\][\s\S]*cannot mine iron_ore\/deepslate_iron_ore: craft a stone_pickaxe first/);
    world.slots.clear();
    // the pickaxe in the main inventory: the job brings it into the hotbar
    world.give("minecraft:stone_pickaxe", 1, 20).give("minecraft:cobblestone", 8, 1);
    const out = await tool("branch_mine", { ores: ["iron_ore"], count: 2, y: 56, direction: "east", waitSeconds: 50 });
    assert.match(out, /\[done\][\s\S]*8 blocks down to y 56, \d+ blocks of tunnel; broke 2\/2 iron_ore\/deepslate_iron_ore at 4 56 \d+/);
    assert.match(out, /turned from water at 5 59 0/);
    assert.equal(world.blocks.get("5,59,0"), "minecraft:water");
    assert.equal(world.blocks.get("1,66,0"), undefined);
    // a worn pickaxe stops the job before it breaks
    world.slots.set(0, { id: "minecraft:stone_pickaxe", count: 1, damage: 125, maxDamage: 131 });
    assert.match(await tool("branch_mine", { ores: ["iron_ore"], count: 2, y: 56, waitSeconds: 30 }), /\[failed\][\s\S]*nearly worn out \(6 uses left\)/);
    // stopAtLava: ends when a lava lake comes into sight (cast_portal needs lava in sight)
    world.slots.set(0, { id: "minecraft:stone_pickaxe", count: 1 });
    world.blocks.delete("10,57,12");
    world.set({ x: 10, y: 56, z: 12 }, "minecraft:lava[level=0]");
    const lava = await tool("branch_mine", { ores: ["iron_ore"], count: 5, y: 56, stopAtLava: true, waitSeconds: 50 });
    assert.match(lava, /\[done\][\s\S]*lava in sight at 10 56 12: cast_portal can use it from here/);
    assert.equal(world.count("minecraft:raw_iron"), 2);
    assert.equal(world.player.y, 56);
    // never straight down: every step down was also a step east
    for (let y = 57; y <= 63; y++) assert.ok(world.blocks.has(`0,${y},0`), `the column under the start is intact at y ${y}`);
    // with a stone and an iron pickaxe it digs with the stone one: the iron one leaves the hotbar until ore needs it
    world.slots.set(1, { id: "minecraft:iron_pickaxe", count: 1 });
    world.blocks.delete("10,56,12");
    await tool("branch_mine", { ores: ["diamond_ore"], count: 1, y: 56, maxSeconds: 30, waitSeconds: 40 });
    const iron = [...world.slots].find(([, it]) => it.id === "minecraft:iron_pickaxe")?.[0];
    assert.ok(iron !== undefined && iron >= 9, `the iron pickaxe was put away (slot ${iron})`);
    // looking for lava it digs with the best one (a stone pickaxe was 3 to 5 times slower in deepslate), and lava
    // behind the wall of the tunnel, out of sight, ends it with the position cast_portal takes
    world.lineOfSight = true;
    const here = { x: Math.floor(world.player.x), y: Math.floor(world.player.y), z: Math.floor(world.player.z) };
    for (const [dx, dz] of [[2, 0], [-2, 0], [0, 2], [0, -2]]) world.set({ x: here.x + dx, y: here.y, z: here.z + dz }, "minecraft:lava[level=0]");
    const hidden = await tool("branch_mine", { ores: ["diamond_ore"], count: 1, y: here.y, stopAtLava: true, maxSeconds: 30, waitSeconds: 40 });
    assert.match(hidden, /\[done\][\s\S]*lava next to the tunnel at -?\d+ -?\d+ -?\d+: call cast_portal with lava/);
    const held = [...world.slots].find(([, it]) => it.id === "minecraft:iron_pickaxe")?.[0];
    assert.ok(held !== undefined && held < 9, `the iron pickaxe is back in the hotbar (slot ${held})`);
    // a zombie comes down the tunnel: the job fights it with the sword first, then digs on
    world.give("minecraft:stone_sword", 1);
    world.mobs.push({ uuid: "zt", type: "minecraft:zombie", x: here.x + 1, y: here.y, z: here.z, health: 20 });
    const fought = await tool("branch_mine", { ores: ["diamond_ore"], count: 1, y: here.y, maxSeconds: 30, waitSeconds: 40 });
    assert.match(fought, /hostile mobs close: fighting them first/);
    assert.ok(!world.mobs.some((m) => m.uuid === "zt"), "the zombie is dead");
    // the walker cannot reach the next steps: after two misses it digs by hand instead of waiting for it each time
    for (const [dx, dz] of [[2, 0], [-2, 0], [0, 2], [0, -2]]) world.set({ x: here.x + dx, y: here.y, z: here.z + dz }, "minecraft:stone");
    const h2 = { x: Math.floor(world.player.x), y: Math.floor(world.player.y), z: Math.floor(world.player.z) };
    for (let k = 1; k <= 4; k++) world.unreachable.add(`${h2.x + k},${h2.y - k},${h2.z}`);
    world.followY = true;
    const byHand = await tool("branch_mine", { ores: ["diamond_ore"], count: 1, y: h2.y - 4, direction: "east", maxSeconds: 40, waitSeconds: 50 });
    assert.match(byHand, /the walker keeps failing here: digging by hand for the next 12 steps/);
    // a creeper is not fought: the job backs away from it
    const hc = { x: Math.floor(world.player.x), y: Math.floor(world.player.y), z: Math.floor(world.player.z) };
    world.mobs.push({ uuid: "cr", type: "minecraft:creeper", x: hc.x + 2, y: hc.y, z: hc.z, health: 20 });
    const fled = await tool("branch_mine", { ores: ["diamond_ore"], count: 1, y: hc.y, maxSeconds: 30, waitSeconds: 40 });
    assert.match(fled, /creeper at [-\d ]+: backing away to/);
    assert.ok(!world.calls.includes("attack:cr"), "the creeper was not hit");
    world.mobs = world.mobs.filter((m) => m.uuid !== "cr");
    assert.ok([...world.slots].some(([slot, it]) => slot < 9 && it.id === "minecraft:stone_pickaxe"), "the stone pickaxe stays in the hotbar");
    // water on every side of the first step (a river bank): it walks away from the water and starts there
    for (let x = 100; x <= 140; x++) for (let z = -10; z <= 10; z++) for (let y = 50; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    for (const [x, z] of [[122, 0], [121, 1], [121, -1], [118, 0]]) world.set({ x, y: 64, z }, "minecraft:water");
    Object.assign(world.player, { x: 120.5, y: 64, z: 0.5 });
    for (const x of [109, 110, 111, 112]) world.set({ x, y: 62, z: 1 }, "minecraft:iron_ore").set({ x, y: 61, z: 1 }, "minecraft:iron_ore");
    const bank = await tool("branch_mine", { ores: ["iron_ore"], count: 1, y: 58, direction: "east", maxSeconds: 45, waitSeconds: 50 });
    assert.match(bank, /water on every side of the step: walking off to/);
    assert.doesNotMatch(bank, /blocked on every side/);
    assert.ok(world.player.x < 115, `the staircase started away from the water (x ${world.player.x})`);
  },
  dig_tunnel: async ({ world, tool }) => {
    assert.match(await tool("dig_tunnel", { direction: "east", waitSeconds: 20 }), /\[failed\][\s\S]*no pickaxe left/);
    world.followY = true;
    for (let x = 0; x <= 40; x++) for (let z = -2; z <= 2; z++) for (let y = 58; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    world.blocks.delete("0,60,0");
    world.blocks.delete("0,61,0");
    Object.assign(world.player, { x: 0.5, y: 60, z: 0.5 });
    // a hole in the floor, and the corridor of a stronghold one block over the tunnel's ceiling
    world.blocks.delete("4,59,0");
    world.set({ x: 9, y: 62, z: 0 }, "minecraft:stone_bricks");
    // a stone pickaxe in hand and the diamond one in the main inventory: it digs with the diamond one
    world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:diamond_pickaxe", 1, 20).give("minecraft:cobblestone", 4, 2);
    const out = await tool("dig_tunnel", { direction: "east", length: 30, stopAt: ["stone_bricks", "mossy_stone_bricks"], waitSeconds: 30 });
    assert.match(out, /\[done\][\s\S]*found stone_bricks at 9 62 0; now at 9 62 0: 9 blocks of tunnel east at y 60 from 0 60 0 to 9 60 0 with the diamond_pickaxe/, out);
    for (let x = 1; x <= 9; x++) for (const y of [60, 61]) assert.equal(world.blocks.get(`${x},${y},0`), undefined, `${x} ${y} 0 is dug`);
    assert.equal(world.blocks.get("4,59,0"), "minecraft:cobblestone");
    assert.equal(world.slots.get(world.player.selected)?.id, "minecraft:diamond_pickaxe");
    // the walker digs nothing on the way: only the last block into the stronghold
    assert.deepEqual(world.paths.filter((p) => p.allowDig).map((p) => `${p.x} ${p.y} ${p.z}`), ["9.5 62 0.5"]);
    // water beside the way ahead ends it
    Object.assign(world.player, { x: 20.5, y: 60, z: 0.5 });
    world.set({ x: 24, y: 60, z: 1 }, "minecraft:water");
    assert.match(await tool("dig_tunnel", { direction: "east", length: 30, waitSeconds: 30 }), /\[failed\][\s\S]*water ahead at 24 60 1: 3 blocks of tunnel east/);
    // to its length when nothing is found
    Object.assign(world.player, { x: 30.5, y: 60, z: -1.5 });
    let probes = 0;
    world.onBlocks = () => void probes++;
    assert.match(await tool("dig_tunnel", { direction: "east", length: 4, stopAt: ["stone_bricks"], waitSeconds: 30 }), /\[done\][\s\S]*end of the tunnel, no stone_bricks in its walls: 4 blocks of tunnel east at y 60 from 30 60 -2 to 34 60 -2/);
    world.onBlocks = undefined;
    // a block of tunnel is one probe of the cells and their walls, one look at each broken cell and one at the floor
    // ahead right before the step (D1 12-29): each bridge call costs about a tick (2.0 s a block on 12-28 with two
    // probes more a cell)
    assert.equal(probes, 4 * 4, `${probes} block probes for 4 blocks`);
  },
  locate_stronghold: async ({ world, tool }) => {
    world.give("minecraft:ender_eye", 3);
    assert.match(await tool("locate_stronghold", { waitSeconds: 30 }), /\[failed\][\s\S]*did not fly/);
    world.stronghold = { x: 1000, z: 300 };
    // Walks take time: the eye is picked up only once the walk to it has ended (S1 12-28 lost all four eyes it threw).
    world.navPolls = 2;
    const out = await tool("locate_stronghold", { baseline: 120, waitSeconds: 50 });
    assert.match(out, /\[done\][\s\S]*stronghold at about (99\d|100\d) (29\d|30\d) \(x z\)/);
    assert.match(out, /0 eyes lost, 3 left/);
    world.player.dimension = "minecraft:the_nether";
    assert.match(await tool("locate_stronghold", { waitSeconds: 30 }), /\[failed\][\s\S]*only fly in the Overworld/);
  },
  explore_stronghold: async ({ world, tool }) => {
    world.followY = true;
    world.give("minecraft:diamond_pickaxe", 1, 0);
    // A small stronghold in solid stone bricks: the first room, a corridor east with a dead end off it to the north,
    // iron bars across the corridor and the portal room past them (frames on a raised platform over lava, stairs up).
    for (let x = -2; x <= 44; x++) for (let z = -20; z <= 20; z++) for (let y = 27; y <= 38; y++) world.set({ x, y, z }, "minecraft:stone_bricks");
    const carve = (x0: number, x1: number, z0: number, z1: number, y0: number, y1: number) => {
      for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) for (let y = y0; y <= y1; y++) world.blocks.delete(`${x},${y},${z}`);
    };
    carve(0, 4, -2, 2, 30, 33);
    carve(5, 41, -1, 1, 30, 32);
    carve(11, 13, -16, -3, 30, 32);
    carve(32, 43, -6, 6, 30, 35);
    for (let z = -1; z <= 1; z++) for (let y = 30; y <= 32; y++) world.set({ x: 30, y, z }, "minecraft:iron_bars");
    for (let x = 36; x <= 40; x++) for (let z = -2; z <= 2; z++) world.set({ x, y: 30, z }, "minecraft:stone_bricks");
    for (let x = 37; x <= 39; x++) {
      world.set({ x, y: 31, z: -2 }, "minecraft:end_portal_frame").set({ x, y: 31, z: 2 }, "minecraft:end_portal_frame");
      for (let z = -1; z <= 1; z++) world.set({ x, y: 31, z }, "minecraft:end_portal").set({ x, y: 30, z }, "minecraft:lava");
    }
    for (let z = -1; z <= 1; z++) {
      world.set({ x: 36, y: 31, z }, "minecraft:end_portal_frame").set({ x: 40, y: 31, z }, "minecraft:end_portal_frame");
      world.set({ x: 35, y: 30, z }, "minecraft:stone_brick_stairs");
    }
    Object.assign(world.player, { x: 2.5, y: 30, z: 0.5 });
    let reads = 0;
    let behind = 0;
    world.onBlocks = (positions) => {
      reads += positions.length;
      // Nothing past the bars is read before they are broken (the room is out of sight behind them).
      const closed = [-1, 0, 1].every((z) => [30, 31].every((y) => world.blocks.get(`30,${y},${z}`)));
      if (closed && positions.some((p) => p.x > 30)) behind++;
    };
    const out = await tool("explore_stronghold", { waitSeconds: 50 });
    world.onBlocks = undefined;
    assert.match(out, /\[done\][\s\S]*opened the iron_bars at 30 3\d -?\d/, out);
    assert.match(out, /found the end portal room: 12 portal frames around 38 31 0; standing beside the stairs of its platform at 3[45] 30 -?\d, off the portal/, out);
    assert.equal(behind, 0, "nothing behind the bars was read before they were opened");
    assert.ok(reads > 0);
    const s = world.player;
    assert.ok(!/end_portal|lava/.test(world.blocks.get(`${Math.floor(s.x)},${Math.floor(s.y) - 1},${Math.floor(s.z)}`) ?? ""), "not on the portal");
  },
  find_stronghold: async ({ world, tool }) => {
    world.give("minecraft:ender_eye", 1);
    assert.match(await tool("find_stronghold", { waitSeconds: 30 }), /\[failed\][\s\S]*need 2 eyes/);
    world.give("minecraft:ender_eye", 3).give("minecraft:diamond_pickaxe", 1);
    world.followY = true;
    world.gravity = true;
    // The eyes fly to the corner of the chunk the stronghold starts in; its first room is 2 to 6 in from it, the
    // inside 3 to 5, its ceiling here at y 20 and its floor at y 10.
    world.stronghold = { x: 192, z: 64 };
    for (let x = 188; x <= 202; x++) for (let z = 60; z <= 74; z++) {
      world.set({ x, y: 63, z }, "minecraft:grass_block");
      for (let y = 21; y < 63; y++) world.set({ x, y, z }, "minecraft:stone");
    }
    for (let x = 194; x <= 198; x++) for (let z = 66; z <= 70; z++) {
      world.set({ x, y: 20, z }, "minecraft:stone_bricks").set({ x, y: 10, z }, "minecraft:mossy_stone_bricks");
    }
    // Lava beside the shaft's first column on the way down: it moves over.
    world.set({ x: 196, y: 50, z: 67 }, "minecraft:lava");
    // The player stands off the middle of its cell, over the next one too (S1 12-28: "did not go down").
    world.hitbox = true;
    world.navNudge = { dx: 0.35, dz: 0.35 };
    // The mod refuses to break the block under the feet over open space without allowDrop (S1 12-29: the room's ceiling).
    world.dropGuard = true;
    // About 200 blocks off: the walk there polls the walker in real time (a 1000-block one took 35 of the 50 s).
    let out = await tool("find_stronghold", { waitSeconds: 50 });
    if (/\[running\]/.test(out)) out = await tool("job_status", { waitSeconds: 50 });
    assert.match(out, /\[done\][\s\S]*the eyes point at the chunk corner 192 64/, out);
    assert.match(out, /a throw beside it flew [\s\S]*: the stronghold starts in the chunk at 192 64/);
    assert.match(out, /lava at 196 50 67: moved the shaft over to 19\d 51 6\d/);
    // Off the middle, it steps to the middle of the column before each level rather than breaking the block beside it
    // too (SPS2 2027-01-01: two blocks a level all the way down).
    assert.doesNotMatch(out, /standing over the edge of/);
    assert.match(out, /in the stronghold's first room at 19\d 11 6\d \(its chunk corner 192 64, confirmed by a throw beside it\): broke through the stone_bricks at 19\d 20 6\d/);
    assert.ok(world.player.y < 12 && world.player.y >= 11, `dropped into the room: ${world.player.y}`);
    // Cut off and started again, it goes on from the corner it took, with no first throws.
    const again = await tool("find_stronghold", { waitSeconds: 1 });
    assert.match(again, /going on to the chunk corner 192 64 \(from the last find_stronghold\), no first throws/, again);
    await tool("job_cancel", {});
  },
  find_fortress: async ({ world, tool, rt }) => {
    assert.match(await tool("find_fortress", { waitSeconds: 30 }), /\[failed\][\s\S]*not in the Nether/);
    world.player.dimension = "minecraft:the_nether";
    // Nothing in the rendered chunks from the portal: a spawner 300 blocks east, past the bearings' reach (160 here).
    world.set({ x: 300, y: 70, z: 0 }, "minecraft:spawner");
    let out = await tool("find_fortress", { waitSeconds: 50 });
    if (/\[running\]/.test(out)) out = await tool("job_status", { waitSeconds: 50 });
    assert.match(out, /a new search for a fortress from 0 64 0: a square spiral, first arm east/, out);
    assert.match(out, /\[done\][\s\S]*a spawner in the rendered chunks (above you )?at yaw -90 \(E\)[\s\S]*Run blaze_stand now/, out);
    assert.ok(world.player.x >= 130 && world.player.x <= 170, `found on the first arm: ${world.player.x}`);
    // Nether bricks in sight with no spawner near: it goes to them.
    world.blocks.delete("300,70,0");
    world.set({ x: 230, y: 63, z: 4 }, "minecraft:nether_bricks");
    out = await tool("find_fortress", { waitSeconds: 50 });
    if (/\[running\]/.test(out)) out = await tool("job_status", { waitSeconds: 50 });
    assert.match(out, /going on with the search from 0 64 0, arm 1 \(east\)/, out);
    assert.match(out, /\[done\][\s\S]*the fortress at 230 63 4 \(nether_bricks in sight\)[\s\S]*no spawner within the rendered chunks yet/, out);
    // Two spawners in the rendered chunks, neither in sight: bearings from three spots tell the nearest, and it walks there.
    world.blocks.delete("230,63,4");
    Object.assign(world.player, { x: 0.5, y: 64, z: 0.5 });
    await tool("job_cancel", {});
    world.set({ x: 70, y: 66, z: 50 }, "minecraft:spawner").set({ x: -120, y: 66, z: -90 }, "minecraft:spawner");
    out = await tool("find_fortress", { waitSeconds: 50 });
    if (/\[running\]/.test(out)) out = await tool("job_status", { waitSeconds: 50 });
    assert.match(out, /2 spawners' bearings from 0 64 0/, out);
    assert.match(out, /the nearest spawner is at about ([5-9]\d) ([3-7]\d)/, out);
    assert.match(out, /\[done\][\s\S]*a spawner in sight at 70 66 50/, out);
    // the cage seen is kept for blaze_stand, whose pocket walls may hide it
    assert.deepEqual(
      (({ x, y, z }) => ({ x, y, z }))(rt.kv.get<{ x: number; y: number; z: number }>(await rt.world(), "blaze_spawner")!),
      { x: 70, y: 66, z: 50 },
    );
    // Under a crowd of blazes (their spawner's room above the floor): it climbs to their height and hands over.
    Object.assign(world.player, { x: 0.5, y: 64, z: 0.5 });
    for (const [i, x] of [2, 4, 6].entries()) world.mobs.push({ uuid: `fb${i}`, type: "minecraft:blaze", x: x + 0.5, y: 70, z: 3.5, health: 20 });
    out = await tool("find_fortress", { waitSeconds: 50 });
    if (/\[running\]/.test(out)) out = await tool("job_status", { waitSeconds: 50 });
    assert.match(out, /\[done\][\s\S]*blazes about you \(round 4 70 3\)[\s\S]*you are by a spawner/, out);
    assert.match(out, /the blazes fly 6 blocks above me: climbing 5 first/, out);
  },
  find_warped_forest: async ({ world, tool }) => {
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:diamond_pickaxe", 1, 0);
    // The forest 13 chunks east (past the scan's 8): open nylium on its floor.
    world.biomes.set("14,0", "minecraft:warped_forest");
    for (let x = 226; x <= 236; x++) for (let z = 2; z <= 12; z++) world.set({ x, y: 63, z }, "minecraft:warped_nylium");
    // Three endermen on the way, 20 blocks off the first arm's second look.
    for (const [i, x] of [60, 62, 64].entries()) world.mobs.push({ uuid: `e${i}`, type: "minecraft:enderman", x: x + 0.5, y: 64, z: 10.5, health: 40 });
    // Started by a spawner (a0-pearls begins where blaze_stand ended): blazes west of the start.
    for (const [i, z] of [-4, 0, 4].entries()) world.mobs.push({ uuid: `b${i}`, type: "minecraft:blaze", x: -12.5, y: 66, z: z + 0.5, health: 20 });
    let out = await tool("find_warped_forest", { waitSeconds: 50 });
    if (/\[running\]/.test(out)) out = await tool("job_status", { waitSeconds: 50 });
    assert.match(out, /blazes about \(round -1[23] 66 0\): the first arm goes east, away from them/, out);
    assert.match(out, /heading east, away from the blazes round -1[23] 66 0/, out);
    assert.match(out, /heading east, toward 3 endermen heard round 6\d 64 10/, out);
    assert.match(out, /\[done\][\s\S]*3 endermen within 24 blocks at [\s\S]*no warped forest in sight yet/, out);
    // Run again: not stopped by the same endermen, on to the forest.
    out = await tool("find_warped_forest", { waitSeconds: 50 });
    if (/\[running\]/.test(out)) out = await tool("job_status", { waitSeconds: 50 });
    assert.match(out, /warped_nylium in sight at 226 63 2: the warped forest/, out);
    assert.match(out, /\[done\][\s\S]*in the warped forest, on warped nylium at 2\d\d 64 \d+\.[\s\S]*Endermen seen on the way: 3/, out);
    // Back at the start (a death, the portal): the next run walks back to that forest, no new spiral.
    world.player = { ...world.player, x: 0.5, y: 64, z: 0.5 };
    out = await tool("find_warped_forest", { waitSeconds: 50 });
    if (/\[running\]/.test(out)) out = await tool("job_status", { waitSeconds: 50 });
    assert.match(out, /back to the warped forest found before at 2\d\d 64 \d+: 2\d\d blocks/, out);
    assert.match(out, /\[done\][\s\S]*in the warped forest, on warped nylium at 2\d\d 64 \d+\./, out);
  },
  shoot_crystals: async ({ world, tool }) => {
    assert.match(await tool("shoot_crystals", { waitSeconds: 30 }), /\[failed\][\s\S]*crystals are in the End/);
    world.player.dimension = "minecraft:the_end";
    world.give("minecraft:bow", 1, 0).give("minecraft:arrow", 10, 9);
    world.mobs.push({ uuid: "c1", type: "minecraft:end_crystal", kind: "object", x: 20.5, y: 80, z: 0.5, health: 1 });
    world.mobs.push({ uuid: "c2", type: "minecraft:end_crystal", kind: "object", x: 40.5, y: 90, z: 0.5, health: 1 });
    world.caged.add("c2");
    // Its cage: shoot_crystals walks nowhere for it.
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) if (Math.abs(dx) === 2 || Math.abs(dz) === 2) world.set({ x: 40 + dx, y: 90, z: dz }, "minecraft:iron_bars");
    // The dragon's breath where the player will stand to shoot (B1 12-28: 17 to 1 health in eight seconds, standing).
    world.mobs.push({ uuid: "b1", type: "minecraft:area_effect_cloud", kind: "object", x: 10.5, y: 64, z: 0.5, health: 1, radius: 2 });
    const out = await tool("shoot_crystals", { waitSeconds: 50 });
    // the caged one takes no arrow; the player leaves the fountain, where the dragon perches, and the breath
    assert.match(out, /\[done\][\s\S]*nothing more to shoot from here: 1 crystal destroyed with 1 arrow; 1 left: 41 90 1 \(caged: break_cages\)/, out);
    assert.match(out, /off the fountain \(the dragon perches there\) to 11 0 to shoot[\s\S]*stepped out of the dragon's breath at 11 64 1 to/);
    assert.ok(Math.hypot(world.player.x - 10.5, world.player.z - 0.5) > 2.8, `out of the cloud: ${world.player.x} ${world.player.z}`);
    assert.equal(world.count("minecraft:arrow"), 9);
    assert.ok(world.looks.every((l) => l.y > 64), "aimed upwards, above the target line");
  },
  break_cages: async ({ world, tool }) => {
    assert.match(await tool("break_cages", { waitSeconds: 30 }), /\[failed\][\s\S]*crystals are in the End/);
    world.player.dimension = "minecraft:the_end";
    assert.match(await tool("break_cages", { waitSeconds: 30 }), /\[failed\][\s\S]*needs a bow and arrows/);
    world.give("minecraft:bow", 1, 0).give("minecraft:arrow", 10, 9);
    assert.match(await tool("break_cages", { waitSeconds: 30 }), /\[failed\][\s\S]*needs cobblestone/);
    world.give("minecraft:cobblestone", 64, 4);
    world.mobs.push({ uuid: "c1", type: "minecraft:end_crystal", kind: "object", x: 20.5, y: 80, z: 0.5, health: 1 });
    assert.match(await tool("break_cages", { waitSeconds: 30 }), /\[done\][\s\S]*no caged crystal in sight[\s\S]*crystals left in sight: 1\. The rest are open: shoot_crystals/);
    // Caged, with cobblestone columns left by earlier tries on every side, a block to either side and two further out
    // too: their tops are not ground to walk to.
    world.set({ x: 22, y: 80, z: 0 }, "minecraft:iron_bars");
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      world.set({ x: 20 + dx, y: 77, z: dz }, "minecraft:obsidian");
      for (const k of [3, 4, 5]) for (const side of [-1, 0, 1]) {
        for (let y = 64; y <= 79; y++) world.set({ x: 20 + dx * k + dz * side, y, z: dz * k + dx * side }, "minecraft:cobblestone");
      }
    }
    const left = await tool("break_cages", { waitSeconds: 30 });
    assert.match(left, /\[done\][\s\S]*gave up on the rest after 3 tries each[\s\S]*caged: 21 80 1/);
    assert.match(left, /no line out from the pillar/);
    assert.match(left, /no line (east|west|north|south) from the pillar of 21 80 1: the near column -?\d+ -?\d+: cobblestone left at y 79 by an earlier try/);
    assert.ok(!world.calls.some((c) => c === "nav.pathTo" || c.startsWith("placeAt:")), "it walked nowhere and placed nothing");
  },
  bed_bomb: async ({ world, tool }) => {
    assert.match(await tool("bed_bomb", { waitSeconds: 30 }), /\[failed\][\s\S]*the dragon is in the End/);
    world.player.dimension = "minecraft:the_end";
    assert.match(await tool("bed_bomb", { waitSeconds: 30 }), /\[failed\][\s\S]*no bed in the inventory/);
    world.give("minecraft:diamond_sword", 1, 0).give("minecraft:white_bed", 3, 2).give("minecraft:cobblestone", 64, 3);
    world.mobs.push({ uuid: "c1", type: "minecraft:end_crystal", kind: "object", x: 40.5, y: 90, z: 0.5, health: 1 });
    assert.match(await tool("bed_bomb", { waitSeconds: 30 }), /\[failed\][\s\S]*1 end crystal left \(41 90 1\)[\s\S]*shoot_crystals and break_cages first/);
    world.mobs = [];
    // The exit fountain: the bedrock column at 0 0 (y 64-67) over the portal; the dragon perches on its top.
    for (let y = 64; y <= 67; y++) world.set({ x: 0, y, z: 0 }, "minecraft:bedrock");
    world.player.x = 15.5;
    // The dragon flies about, perches facing the player (its head 6.5 out toward it, a block under its middle, the neck a
    // block nearer, the tail two apart the other way), and flies off once a perch has cost it more than 50.
    const dragon = { uuid: "dragon", type: "minecraft:ender_dragon", kind: "hostile", x: 60, y: 80, z: 0.5, health: 120 };
    world.mobs.push(dragon);
    const parts = (on: boolean) => {
      world.mobs = world.mobs.filter((m) => !m.uuid.startsWith("part-"));
      if (!on) return;
      const at = (name: string, dx: number, dy: number, dz: number) =>
        world.mobs.push({ uuid: `part-${name}`, type: "minecraft:ender_dragon", kind: "other", x: dragon.x + dx, y: dragon.y + dy, z: dragon.z + dz, health: 0 });
      at("head", 6.5, -1, 0); at("neck", 5.5, -1, 0); at("body", -0.5, 0, 0); at("wing1", 0, 2, 4.5); at("wing2", 0, 2, -4.5);
      at("tail1", -3.5, 1.5, 0); at("tail2", -5.5, 1.5, 0); at("tail3", -7.5, 1.5, 0);
    };
    let polls = 0;
    let perchAt = 3;
    let sitting = 0;
    const call = world.call.bind(world);
    (world as unknown as { call: typeof call }).call = async (method, params = {}) => {
      if (method === "perception.entities" && (params.kinds as string[] | undefined)?.includes("hostile") && ++polls === perchAt) {
        [dragon.x, dragon.y, dragon.z] = [0.5, 68, 0.5];
        parts(true);
      }
      // Health comes back out on the retreat (24 out), not by the fountain.
      if (method === "player.getState" && Math.hypot(world.player.x - 0.5, world.player.z - 0.5) > 20) world.player.health = Math.min(20, world.player.health + 1);
      return call(method, params);
    };
    world.onExplode = (at) => {
      const head = world.mobs.find((m) => m.uuid === "part-head");
      if (!head) return;
      const i = Math.max(0, 1 - Math.hypot(at.x - head.x, at.y - head.y, at.z - head.z) / 10);
      const dmg = ((i * i + i) / 2) * 70 + 1;
      // A sitting dragon a bed kills is gone at once (no death flight at health 1), and the exit portal lights.
      if (dragon.health - dmg <= 0) {
        world.mobs = world.mobs.filter((m) => m.uuid !== "dragon" && !m.uuid.startsWith("part-"));
        for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) world.set({ x, y: 64, z }, "minecraft:end_portal");
        world.player.health -= 2;
        return;
      }
      dragon.health -= dmg;
      // The first blast hurts (no wall in the way yet would be 6 in diamond): too hurt for the next bed, food bar full.
      world.player.health -= world.explosions.length === 1 ? 10 : 2;
      sitting += dmg;
      if (sitting > 50) {
        sitting = 0;
        [dragon.x, dragon.y, dragon.z] = [60, 80, 0.5];
        parts(false);
        perchAt = polls + 4;
      }
    };
    // A blast's fire on the waiting spot (it never goes out in the End with doFireTick off): put out before going there.
    world.set({ x: 11, y: 64, z: 0 }, "minecraft:fire");
    const out = await tool("bed_bomb", { waitSeconds: 50 });
    assert.notEqual(world.blocks.get("11,64,0"), "minecraft:fire", "the fire on the waiting spot is out");
    assert.match(out, /\[done\][\s\S]*the dragon is dead \(the exit portal is lit\): 2 beds set off in 2 perches; dragon health 120 → 0 of 200 \(beds took \d+, \d+\); your health at the lowest 10, stepped back to heal 1 time/, out);
    assert.match(out, /walled the waiting spot's side toward the fountain: 6 cobblestone/);
    assert.match(out, /bed 1 at [78] 66 0 on [12] blocks? \([12]\.\d from the head at [^)]*\): dragon 120 → \d+, your health 20 → 10/);
    // Too hurt for the second bed with a full food bar (nothing to eat then): back 24 out until the health is back.
    assert.match(out, /health 10 with a full food bar: back to 25 64 1 until it is 16[\s\S]*bed 2 at 7 67 0 on [12] blocks? \(0\.5 from the head at [^)]*\): dragon \d+ → 0/);
    assert.match(out, /the head was found among the dragon's parts/);
    // The bed's head half by the dragon's head, raised on two blocks under its foot half (nearer the head than on the
    // ground), its foot toward the player; the wall between the player and the blast.
    const e0 = world.explosions[0]!;
    assert.ok(Math.hypot(e0.x - 7, e0.y - 67, e0.z - 0.5) < 2.5 && e0.y === 66.5, `the first blast by the head: ${JSON.stringify(e0)}`);
    assert.match(String(world.blocks.get(`${e0.x + 0.5},65,0`)), /cobblestone/, "a block under the bed's foot half");
    assert.ok(world.calls.includes(`placeAt:${e0.x + 0.5},66,0`), "the foot half toward the player");
    for (const z of [-1, 0, 1]) for (const y of [64, 65]) assert.match(String(world.blocks.get(`10,${y},${z}`)), /cobblestone/, `the wall at 10 ${y} ${z}`);
    assert.equal(world.count("minecraft:white_bed"), 1, "the third bed is left");
    // Back out past the flame's reach (16.5 out) after the bed, the bed spot at 10.5 out behind the wall.
    assert.ok(Math.hypot(world.player.x - 17, world.player.z - 0.5) < 1.5, `back out at 17 0.5: ${world.player.x} ${world.player.z}`);
    // The head among the parts: not the tail's end, the same distance out the other way.
    const d = { x: 0.5, y: 68, z: 0.5 };
    assert.deepEqual(dragonHead(d, [{ x: -7, y: 69.5, z: 0.5 }, { x: -5, y: 69.5, z: 0.5 }, { x: 0.5, y: 70, z: 5 }, { x: 6, y: 67, z: 0.5 }, { x: 7, y: 67, z: 0.5 }]), { x: 7, y: 67, z: 0.5 });
    assert.equal(dragonHead(d, [{ x: -7, y: 69.5, z: 0.5 }, { x: -5, y: 69.5, z: 0.5 }]), undefined);
  },
  cast_portal: async ({ world, rt, tool }) => {
    // The casting itself needs fluids, which the fake world does not have (it was run in a real game):
    // here only the checks before anything is touched.
    world.player.dimension = "minecraft:the_nether";
    assert.match(await tool("cast_portal", { waitSeconds: 30 }), /\[failed\][\s\S]*cast the portal in the Overworld/);
    world.player.dimension = "minecraft:overworld";
    const bare = await tool("cast_portal", { waitSeconds: 30 });
    assert.match(bare, /\[failed\][\s\S]*missing: a water bucket, a second bucket \(empty or with lava\), flint and steel, mold blocks/);
    world.give("minecraft:water_bucket", 1, 1);
    world.give("minecraft:bucket", 1, 2);
    world.give("minecraft:flint_and_steel", 1, 3);
    world.give("minecraft:cobblestone", 64, 4);
    // No lava near: it looks as far as the sight scan reaches before giving up, and says where to go.
    assert.match(await tool("cast_portal", { waitSeconds: 30 }), /\[failed\][\s\S]*no lava source in sight within 128 blocks: go where you can see lava/);
    assert.match(await tool("cast_portal", { searchRadius: 0, waitSeconds: 30 }), /\[failed\][\s\S]*no lava source in sight within 32 blocks: stand where/);
    // Lava a scan saw before, out of sight now: the failure says where instead of "go where you can see lava".
    rt.map.upsert(await rt.world(), "minecraft:overworld", [{ cx: 20, cz: 0, y: 70, biome: "minecraft:plains", counts: { "minecraft:lava": 6 } }]);
    assert.match(await tool("cast_portal", { waitSeconds: 30 }), /\[failed\][\s\S]*no lava source in sight within 128 blocks; the map saw lava at ~328 70 8 \(\d+m\): travel_to the nearest/);
    assert.ok(!world.calls.some((c) => c.startsWith("placeAt:") || c === "interact.useItem"), "nothing was placed or used");
  },
  sleep_in_bed: async ({ world, tool }) => {
    // A bed explodes in the Nether and the End: the job refuses before placing or clicking anything.
    world.give("minecraft:red_bed", 1, 12);
    for (const dim of ["minecraft:the_nether", "minecraft:the_end"]) {
      world.player.dimension = dim;
      assert.match(await tool("sleep_in_bed", { waitSeconds: 30 }), /\[failed\][\s\S]*beds explode in the_(nether|end)/);
    }
    assert.ok(!world.calls.some((c) => c.startsWith("placeAt:")), "no bed was placed");
    assert.equal(world.count("minecraft:red_bed"), 1);
    world.player.dimension = "minecraft:overworld";
    world.give("minecraft:red_bed", 0);
    const out = await tool("sleep_in_bed", { waitSeconds: 30 });
    assert.match(out, /\[done\][\s\S]*sleeping in the red_bed at[\s\S]*collect_blocks \{"blocks": \["red_bed"\], "count": 1\}/);
    assert.equal(world.count("minecraft:red_bed"), 0, "the bed was placed");
    const wake = () => {
      world.sleeping = false;
      world.player.y = 64;
      world.player.x = 0.5;
      world.player.z = 0.5;
    };
    wake();
    // A new session starts from agent_brief: it names the bed left standing.
    assert.match(await tool("agent_brief"), /\nbed: red_bed at -?\d+ 64 -?\d+ \(\d+ m\) is not in your inventory\. If it is your respawn bed \(your home\), leave it placed[\s\S]*collect_blocks \{"blocks": \["red_bed"\], "count": 1\} only when you move your home/);
    // The advice works: collect_blocks breaks the bed and picks it up.
    assert.match(await tool("collect_blocks", { blocks: ["red_bed"], count: 1, waitSeconds: 30 }), /\[done\][\s\S]*inventory \+.*red_bed/);
    assert.equal(world.count("minecraft:red_bed"), 1, "the bed is back in the inventory");
    assert.doesNotMatch(await tool("agent_brief"), /\nbed: /, "nothing to say once the bed is carried");
    world.give("minecraft:red_bed", 0);
    assert.match(await tool("sleep_in_bed", { waitSeconds: 30 }), /\[done\]/);
    wake();
    world.sleepRefusal = "You may not rest now; there are monsters nearby";
    const refused = await tool("sleep_in_bed", { waitSeconds: 30 });
    assert.match(refused, /\[failed\][\s\S]*monsters nearby/);
    // setSpawn by day: one click, the game's answer ends it, and the bed stays where it is.
    wake();
    world.sleepRefusal = "You can sleep only at night";
    const spawn = await tool("sleep_in_bed", { setSpawn: true, waitSeconds: 30 });
    assert.match(spawn, /\[done\][\s\S]*respawn point set at the red_bed at[\s\S]*leave the bed there/, spawn);
    assert.equal(world.count("minecraft:red_bed"), 0, "the bed stays placed");
    // The game ignores the clicks (seen on a dedicated server): give up on that bed with advice.
    wake();
    world.sleepRefusal = undefined;
    world.bedSilent = true;
    const silent = await tool("sleep_in_bed", { waitSeconds: 40 });
    assert.match(silent, /\[failed\][\s\S]*does not answer clicks on the red_bed[\s\S]*free air above it/);
    // A 1.21.6 dedicated server: placeAt answers "Success[...]" with placed=null. The bed must count as placed.
    const remote = setup();
    remote.world.remote = true;
    remote.world.give("minecraft:blue_bed", 1, 12);
    const out2 = await remote.tool("sleep_in_bed", { waitSeconds: 30 });
    assert.match(out2, /\[done\][\s\S]*sleeping in the blue_bed at[\s\S]*At dawn get the bed back/);
    assert.equal(remote.world.calls.filter((c) => c.startsWith("placeAt:")).length, 1, "placed once, no retry with an empty hand");
    // Sealed in a 1x1 hole (the night shelter): no room for a bed, so it digs a bed-sized space beside
    // the player, away from water, and leaves the roof closed.
    const hole = setup();
    for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) for (let y = 64; y <= 66; y++) {
      if (x !== 0 || z !== 0 || y === 66) hole.world.set({ x, y, z }, "minecraft:dirt");
    }
    hole.world.set({ x: 0, y: 64, z: -3 }, "minecraft:water");
    hole.world.give("minecraft:white_bed", 1, 12);
    hole.world.rayBreaks = true; // as in the game: the cell over the one at your feet takes the first hit
    const dug = await hole.tool("sleep_in_bed", { waitSeconds: 50 });
    assert.match(dug, /\[done\][\s\S]*sleeping in the white_bed at 0 64 1/);
    assert.match(dug, /no bed room to the north: water or lava[\s\S]*digging a bed-sized space \(4 blocks\)[\s\S]*placed white_bed at 0 64 1 facing south/);
    assert.equal(hole.world.count("minecraft:white_bed"), 0, "the bed was placed");
    assert.ok(hole.world.blocks.has("0,66,0"), "the roof over the hole stays");
    // A stone hole is dug with the pickaxe: the bed goes back in hand before it is placed.
    const stone = setup();
    for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) for (let y = 64; y <= 66; y++) {
      if (x !== 0 || z !== 0 || y === 66) stone.world.set({ x, y, z }, "minecraft:stone");
    }
    stone.world.give("minecraft:stone_pickaxe", 1, 1);
    stone.world.give("minecraft:white_bed", 1, 3);
    const picked = await stone.tool("sleep_in_bed", { waitSeconds: 50 });
    assert.match(picked, /\[done\][\s\S]*digging a bed-sized space \(4 blocks\)[\s\S]*placed white_bed at/);
    assert.equal(stone.world.count("minecraft:white_bed"), 0, "the bed was placed");
    // Standing at z = 0.71 the hitbox reaches 0.01 into the free cell to the south (x2-night-rx5-2h@v3):
    // that cell cannot take the bed, so it is not picked as the bed-sized space either.
    const edge = setup();
    for (let x = -2; x <= 2; x++) for (let z = -2; z <= 2; z++) for (let y = 64; y <= 65; y++) {
      if (x !== 0 || z < 0) edge.world.set({ x, y, z }, "minecraft:dirt");
    }
    edge.world.player.z = 0.71;
    edge.world.give("minecraft:white_bed", 1, 12);
    const clear = await edge.tool("sleep_in_bed", { waitSeconds: 50 });
    assert.match(clear, /\[done\][\s\S]*no bed room to the south: you stand over its edge[\s\S]*digging a bed-sized space \(4 blocks\)[\s\S]*placed white_bed at 0 64 -1 facing north/);
    assert.ok(!edge.world.calls.includes("placeAt:0,64,1"), "no click on the cell the player touches");
    // A 1-high nook beside the player (R2 12-15 23:20): the bed is not put under the low ceiling but where there
    // is air over both halves.
    const low = setup();
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) {
      if (z !== 0 || x < 0 || x > 2) low.world.set({ x, y: 65, z }, "minecraft:stone");
    }
    low.world.give("minecraft:white_bed", 1, 12);
    const roomy = await low.tool("sleep_in_bed", { waitSeconds: 50 });
    assert.match(roomy, /\[done\][\s\S]*placed white_bed at 1 64 0 facing east/);
    // A bed already standing under a block: the block over it is dug and the player lies down.
    const under = setup();
    under.world.set({ x: 2, y: 64, z: 0 }, "minecraft:white_bed[part=foot,facing=east]");
    under.world.set({ x: 3, y: 64, z: 0 }, "minecraft:white_bed[part=head,facing=east]");
    under.world.set({ x: 3, y: 65, z: 0 }, "minecraft:dirt");
    const dugOver = await under.tool("sleep_in_bed", { waitSeconds: 50 });
    assert.match(dugOver, /\[done\][\s\S]*sleeping in the white_bed at 2 64 0[\s\S]*digging the dirt over the bed at 3 65 0/);
  },
  cook_food: async ({ world, tool }) => {
    // a smoker carried and the planks for its fuel: the mutton comes out cooked and the smoker back in the bag
    world.give("minecraft:smoker", 1).give("minecraft:mutton", 4).give("minecraft:oak_planks", 3).give("minecraft:diamond_pickaxe", 1);
    const out = await tool("cook_food", { waitSeconds: 30 });
    assert.match(out, /\[done\][\s\S]*cooked cooked_mutton×4 in 1 smoker/);
    assert.equal(world.count("minecraft:cooked_mutton"), 4);
    assert.equal(world.count("minecraft:smoker"), 1);
  },
  craft_item: async ({ world, tool }) => {
    world.give("minecraft:oak_planks", 2);
    const out = await tool("craft_item", { item: "stick", waitSeconds: 30 });
    assert.match(out, /\[done\]/);
    assert.equal(world.count("minecraft:stick"), 4);
    assert.equal(world.count("minecraft:oak_planks"), 0);
    // no free cell beside the player (grass all round): the table goes where the grass was
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
      if (dx === 0 && dz === 0) continue;
      world.set({ x: dx, y: 63, z: dz }, "minecraft:dirt").set({ x: dx, y: 64, z: dz }, "minecraft:short_grass");
    }
    world.give("minecraft:crafting_table", 1).give("minecraft:cobblestone", 3).give("minecraft:stick", 2);
    const pick = await tool("craft_item", { item: "stone_pickaxe", waitSeconds: 30 });
    assert.match(pick, /\[done\][\s\S]*placed crafting_table at/);
    assert.equal(world.count("minecraft:stone_pickaxe"), 1);
    // swimming in a pond: water all round, dry grass 4 blocks east; it steps ashore and places the table there
    world.slots.clear();
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
      world.set({ x: dx, y: 62, z: dz }, "minecraft:water").set({ x: dx, y: 63, z: dz }, "minecraft:water").set({ x: dx, y: 64, z: dz }, "minecraft:water");
    }
    world.give("minecraft:crafting_table", 1).give("minecraft:cobblestone", 3).give("minecraft:stick", 2);
    const wet = await tool("craft_item", { item: "stone_pickaxe", waitSeconds: 30 });
    assert.match(wet, /in water: stepping onto land at -?\d+ 64 -?\d+/);
    assert.match(wet, /\[done\][\s\S]*placed crafting_table at/);
    world.set({ x: 0, y: 64, z: 0 }, "minecraft:air");
    // a full inventory: junk goes until three slots are free, the rest stays
    world.slots.clear();
    world.slots.set(0, { id: "minecraft:oak_planks", count: 2 });
    for (let i = 1; i < 36; i++) world.slots.set(i, { id: i < 30 ? "minecraft:oak_log" : i < 33 ? "minecraft:cobblestone" : "minecraft:dirt", count: i < 30 ? 1 : 64 });
    const full = await tool("craft_item", { item: "stick", waitSeconds: 30 });
    assert.match(full, /\[done\][\s\S]*inventory full: threw away/);
    assert.equal(world.count("minecraft:dirt"), 0, "junk goes first");
    assert.equal(world.count("minecraft:cobblestone"), 192, "three free slots were enough: the cobblestone stays");
    assert.equal(world.count("minecraft:oak_log"), 29);
  },
  job_status: async ({ world, rt, session, tool }) => {
    assert.equal(await tool("job_status", { waitSeconds: 0 }), "no jobs yet");
    await tool("travel_to", { x: 20, z: 20 });
    const status = await tool("job_status", { waitSeconds: 30 });
    assert.match(status, /#1 travel \[done\]/);
    // a finished job ends with the state it left: no get_self / surroundings / get_inventory call to read it
    assert.match(status, /\nnow: 2\d 64 2\d in overworld · health 20\/20 · food \d+ · hostile within 16: none(\n|$)/);
    world.give("minecraft:oak_planks", 2);
    world.mobs.push({ uuid: "z1", type: "minecraft:zombie", kind: "hostile", x: world.player.x + 9, y: 64, z: world.player.z, health: 20 });
    const craft = await tool("craft_item", { item: "stick", waitSeconds: 30 });
    assert.match(craft, /\[done\][\s\S]*\nresult: .*\nnow: .* · hostile within 16: zombie 9m · items: \+4 stick, -2 oak_planks(\nlog:|$)/);
    // a running job says nothing of the kind
    rt.jobs.start("wait", "sleep", (ctx) => ctx.sleep(5_000).then(() => "slept"), session.id);
    assert.doesNotMatch(await tool("job_status", { waitSeconds: 0 }), /now:/);
    await tool("job_cancel");
  },
  job_cancel: async ({ rt, session, tool }) => {
    assert.equal(await tool("job_cancel"), "no running job");
    const job = rt.jobs.start("wait", "sleep", (ctx) => ctx.sleep(10_000).then(() => "slept"), session.id);
    assert.equal(await tool("job_cancel"), `cancelled job #${job.id} (wait)`);
    assert.equal(rt.jobs.get(job.id)!.state, "cancelled");
  },
  // building
  build_plan: async ({ world, tool }) => {
    world.give("minecraft:oak_planks", 10);
    const out = await tool("build_plan", HUT);
    assert.match(out, /^saved\n# plan hut · 3×3×3 \(x×y×z\) · 5 64 5 → 7 66 7 · 25 blocks · 2 must-be-empty/);
    assert.match(out, /materials: oak_planks×23 oak_door×1/);
    assert.match(out, /missing from inventory: oak_planks×13 oak_door×1/);
    assert.match(out, /spots: entrance @ 6 64 8 · inside @ 6 64 6/);
    assert.match(out, /no warnings/);
    assert.match(await tool("build_plan", { name: "hut" }), /^# plan hut/, "a saved plan is shown by name");
    const bad = await tool("build_plan", { ...HUT, name: "bad", layers: [["#D#"], ["###"]] });
    assert.match(bad, /oak_door @ 6 64 5: the cell above is not the upper half of the door/);
  },
  build_verify: async ({ world, tool }) => {
    await tool("build_plan", HUT);
    await tool("build_structure", { name: "hut", method: "set", waitSeconds: 30 });
    assert.match(await tool("build_verify", { name: "hut" }), /ok 27\/27[\s\S]*reach from entrance: inside ✓[\s\S]*the build matches the plan/);
    world.set({ x: 6, y: 64, z: 7 }, "minecraft:oak_door[facing=east,half=lower]").set({ x: 6, y: 64, z: 6 }, "minecraft:dirt");
    const out = await tool("build_verify", { name: "hut" });
    assert.match(out, /wrong state: 6 64 7 oak_door facing=east \(want south\)/);
    assert.match(out, /obstructed \(must be empty\): 6 64 6 dirt/);
    assert.match(out, /reach from entrance: inside ✗ blocked by 6 64 6 dirt/);
  },
  build_structure: async ({ world, tool }) => {
    await tool("build_plan", HUT);
    assert.match(await tool("build_structure", { name: "hut", waitSeconds: 30 }), /\[failed\][\s\S]*missing materials: oak_planks×23 oak_door×1/);
    world.give("minecraft:oak_planks", 23).give("minecraft:oak_door", 1);
    world.set({ x: 6, y: 64, z: 6 }, "minecraft:dirt");
    const out = await tool("build_structure", { name: "hut", waitSeconds: 30 });
    assert.match(out, /\[done\][\s\S]*placed 24\/24 · cleared 1\/1[\s\S]*the build matches the plan/);
    assert.equal(world.count("minecraft:oak_planks"), 0);
    assert.equal(world.calls.filter((c) => c.startsWith("placeAt:")).at(-1), "placeAt:6,64,7", "the door goes in last");
    assert.ok(world.paths.length > 0, "it walked to its building spots");
    assert.ok(
      world.paths.every((a) => a.allowDig === false && a.allowPillar === false),
      "it never digs or pillars on the way, which would break or fill cells of the plan",
    );
  },
  // containers
  open_container: async ({ world, rt, tool }) => {
    withChest(world);
    const out = await tool("open_container", { x: 2, y: 64, z: 1 });
    assert.match(out, /^opened chest @ 2 64 1 \(generic_9x3, 27 slots\) · memory #1\ncontents: raw_iron×5$/);
    assert.deepEqual(rt.openContainer, { pos: { dim: "minecraft:overworld", x: 2, y: 64, z: 1 }, blockId: "minecraft:chest" });
    // the next session is told what was left in it
    await tool("close_container");
    assert.match(await tool("agent_brief"), /left in containers near you: chest @ 2 64 1 \(\d+(\.\d+)? ?m\): raw_iron×5/);
    assert.doesNotMatch(await tool("agent_brief"), /no pickaxe, but/, "raw iron makes no pickaxe");
    // planks in it and no pickaxe on you: the brief says to take them first
    world.containers.set("2,64,1", new Map([[0, { id: "minecraft:oak_planks", count: 13 }]]));
    await tool("open_container", { x: 2, y: 64, z: 1 });
    await tool("close_container");
    assert.match(await tool("agent_brief"), /no pickaxe, but the chest @ 2 64 1 holds what makes one: open_container there/);
    // a container that is gone is not named
    world.blocks.delete("2,64,1");
    assert.doesNotMatch(await tool("agent_brief"), /no pickaxe, but/);
    world.set({ x: 2, y: 64, z: 1 }, "minecraft:chest");
    world.containers.set("2,64,1", new Map([[0, { id: "minecraft:raw_iron", count: 5 }]]));
    // contents that arrive a moment after the menu opens are still read
    world.containerLag = 2;
    assert.match(await tool("open_container", { x: 2, y: 64, z: 1 }), /contents: raw_iron×5$/);
    await tool("close_container");
  },
  container_transfer: async ({ world, rt, tool }) => {
    withChest(world);
    await tool("open_container", { x: 2, y: 64, z: 1 });
    const out = await tool("container_transfer", { direction: "take", item: "raw_iron" });
    assert.match(out, /^took raw_iron×5 · memory #1 updated\ncontainer now: empty$/);
    assert.equal(world.count("minecraft:raw_iron"), 5);
    assert.deepEqual(rt.memory.get("sp:test", 1)!.data?.items, {}, "the remembered contents follow the transfer");
  },
  close_container: async ({ world, rt, tool }) => {
    withChest(world);
    await tool("open_container", { x: 2, y: 64, z: 1 });
    assert.equal(await tool("close_container"), "closed");
    assert.equal(world.open, null);
    assert.equal(rt.openContainer, undefined);
  },
};

test("shoot_crystals lobs an arrow onto a crystal its pillar's top edge hides from a flat arc", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    // B1 (12-28 19:50-20:05): 13 92 40 "missed 3 times" from 21 blocks out and 28 below, every job; not caged
    world.player.dimension = "minecraft:the_end";
    Object.assign(world.player, { x: 20.5, y: 64, z: 0.5 });
    world.give("minecraft:bow", 1, 0).give("minecraft:arrow", 10, 9);
    world.mobs.push({ uuid: "c1", type: "minecraft:end_crystal", kind: "object", x: 41.5, y: 92, z: 0.5, health: 1 });
    world.steepOnly.add("c1");
    const out = await tool("shoot_crystals", { waitSeconds: 50 });
    assert.match(out, /\[done\][\s\S]*no crystal left in sight: 1 crystal destroyed with 2 arrows[\s\S]*crystal at 42 92 1 destroyed with a high arc/, out);
    const [e] = [(() => { const l = world.looks[world.looks.length - 1]!; return (Math.atan2(l.y - 65.62, Math.hypot(l.x - 20.5, l.z - 0.5)) * 180) / Math.PI; })()];
    assert.ok(e! > 75, `the second arrow went up steeply (${e!.toFixed(1)} degrees)`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_stronghold goes on from a given chunk corner and climbs onto the room's column at the ground's height", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    // A world of its own: find_stronghold keeps the corner it took by world.
    world.worldId = "sp:corner-test";
    world.give("minecraft:ender_eye", 2).give("minecraft:diamond_pickaxe", 1);
    world.followY = true;
    world.gravity = true;
    world.stronghold = { x: 992, z: 304 };
    world.player.x = 1000.5;
    world.player.y = 64;
    world.player.z = 311.5;
    for (let x = 988; x <= 1002; x++) for (let z = 300; z <= 314; z++) {
      world.set({ x, y: 63, z }, "minecraft:grass_block");
      for (let y = 21; y < 63; y++) world.set({ x, y, z }, "minecraft:stone");
    }
    for (let x = 994; x <= 998; x++) for (let z = 306; z <= 310; z++) {
      world.set({ x, y: 20, z }, "minecraft:stone_bricks").set({ x, y: 10, z }, "minecraft:mossy_stone_bricks");
      // A rise over the room: its ground is a block higher than where the player stands (P1 12-29: four, after the
      // walk to the confirming eye), and the walker finds no way to a goal inside it.
      world.set({ x, y: 64, z }, "minecraft:dirt");
      world.unreachable.add(`${x},64,${z}`);
    }
    const out = await tool("find_stronghold", { x: 992, z: 304, waitSeconds: 50 });
    assert.match(out, /\[done\][\s\S]*going on to the chunk corner 992 304 \(given\), no first throws/, out);
    assert.match(out, /onto the room's column at 996 65 308/);
    assert.match(out, /in the stronghold's first room at 996 11 308 \(its chunk corner 992 304\): broke through the stone_bricks at 996 20 308/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_stronghold tunnels in to the room's column at its own level when no path climbs onto the ground over it", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.worldId = "sp:tunnel-in-test";
    world.give("minecraft:ender_eye", 2).give("minecraft:diamond_pickaxe", 1);
    world.followY = true;
    world.gravity = true;
    world.headroom = true;
    world.stronghold = { x: 992, z: 304 };
    // SPS6 and SPS8 (2027-01-01): beside the room, the ground over it 6 higher, and no path up there.
    world.player.x = 997.5;
    world.player.y = 64;
    world.player.z = 304.5;
    for (let x = 988; x <= 1002; x++) for (let z = 300; z <= 314; z++) {
      world.set({ x, y: 63, z }, "minecraft:grass_block");
      for (let y = 21; y < 63; y++) world.set({ x, y, z }, "minecraft:stone");
    }
    for (let x = 993; x <= 999; x++) for (let z = 306; z <= 310; z++) {
      for (let y = 64; y <= 69; y++) world.set({ x, y, z }, "minecraft:dirt");
      world.unreachable.add(`${x},70,${z}`);
    }
    for (let x = 994; x <= 998; x++) for (let z = 306; z <= 310; z++) {
      world.set({ x, y: 20, z }, "minecraft:stone_bricks").set({ x, y: 10, z }, "minecraft:mossy_stone_bricks");
    }
    const out = await tool("find_stronghold", { x: 992, z: 304, waitSeconds: 50 });
    // The shaft starts at the feet's level (64) in the room's middle row, not on the ground over it (70).
    assert.match(out, /\[done\][\s\S]*in the stronghold's first room at 997 11 308 \(its chunk corner 992 304\): broke through the stone_bricks at 997 20 308; now at 997 11 308: a shaft of 43 blocks from y 64 to y 11/, out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("dig_tunnel steps on from soul sand with the head a block higher than the tunnel", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    // B2 (12-29 02:54): on soul sand at y 89 the feet are at 89.875 and the head reaches into y 91; the tunnel at
    // y 89 opened 89 and 90 ahead, a block of soul sand at 91 stayed, and every first step failed.
    world.followY = true;
    world.headroom = true;
    for (let x = 95; x <= 106; x++) for (let z = 34; z <= 36; z++) for (let y = 87; y <= 93; y++) world.set({ x, y, z }, "minecraft:netherrack");
    world.set({ x: 104, y: 89, z: 35 }, "minecraft:soul_sand").set({ x: 103, y: 91, z: 35 }, "minecraft:soul_sand");
    for (const y of [90, 91]) world.blocks.delete(`104,${y},35`);
    for (const y of [89, 90]) world.blocks.delete(`103,${y},35`);
    Object.assign(world.player, { x: 104.3, y: 89.875, z: 35.5 });
    world.give("minecraft:diamond_pickaxe", 1, 0);
    const out = await tool("dig_tunnel", { direction: "west", length: 3, waitSeconds: 30 });
    assert.match(out, /\[done\][\s\S]*end of the tunnel: 3 blocks of tunnel west at y 89 from 104 89 35 to 101 89 35/, out);
    assert.equal(world.blocks.get("103,91,35"), undefined, "the block at the head's height is broken");
    assert.equal(world.blocks.get("102,91,35"), "minecraft:netherrack", "only the first step opens a third block");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("dig_tunnel stops at the edge of a drop over the lava sea, and never steps onto a floor that is not there", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    // D1 (12-29 17:06): the tunnel north at y 61 in the Nether came out over the lava sea (open air from y 32 to 64)
    // and went on as a one-block cobblestone bridge for 34 of its 45 blocks; the 46th "placed" floor was never set on
    // the dedicated server, and the player walked off the end into the lava.
    world.followY = true;
    world.remote = true;
    world.player.dimension = "minecraft:the_nether";
    for (let x = 16; x <= 20; x++) for (let z = -5; z <= 0; z++) for (let y = 54; y <= 64; y++) world.set({ x, y, z }, "minecraft:netherrack");
    for (let x = 16; x <= 20; x++) for (let z = -30; z <= 0; z++) world.set({ x, y: 31, z }, "minecraft:lava");
    for (const y of [61, 62]) world.blocks.delete(`18,${y},0`);
    Object.assign(world.player, { x: 18.5, y: 61, z: 0.5 });
    world.give("minecraft:diamond_pickaxe", 1, 0).give("minecraft:cobblestone", 64, 1);
    const out = await tool("dig_tunnel", { direction: "north", length: 20, waitSeconds: 30 });
    assert.match(out, /\[failed\][\s\S]*a drop ahead at 18 60 -6, 29 blocks down to lava at 18 31 -6: the tunnel stops at its edge[\s\S]*5 blocks of tunnel north at y 61 from 18 61 0 to 18 61 -5/, out);
    assert.match(out, /way round: no floor beside the gap \(west or east\); no floor in the next 16 blocks north\./, out);
    assert.equal(world.blocks.get("18,60,-6"), undefined, "no bridge over the lava sea");
    assert.ok(!world.paths.some((p) => (p.z as number) < -5), `never walked over the drop: ${world.paths.map((p) => `${p.x} ${p.y} ${p.z}`).join(", ")}`);
    assert.equal(Math.floor(world.player.z), -5);

    // A gap of 3 with the floor beside it to the east: said, for the next call to go round it.
    for (let x = 16; x <= 20; x++) for (let z = -15; z <= -9; z++) for (let y = 54; y <= 64; y++) world.set({ x, y, z }, "minecraft:netherrack");
    for (let z = -6; z >= -8; z--) for (let y = 54; y <= 60; y++) world.set({ x: 19, y, z }, "minecraft:netherrack");
    Object.assign(world.player, { x: 18.5, y: 61, z: -4.5 });
    const gap = await tool("dig_tunnel", { direction: "north", length: 20, waitSeconds: 30 });
    assert.match(gap, /a drop ahead at 18 60 -6[\s\S]*way round: solid floor beside the gap to the east \(19 60 -6\); the gap is 3 blocks long, the floor comes back at 18 60 -9\./, gap);

    // A short drop is filled as before, but a click the dedicated server refused ("Success[...]" predicted by the
    // client, placed null, no block) is read back: the job stops at the hole instead of stepping into it.
    for (let x = 30; x <= 34; x++) for (let z = -6; z <= 0; z++) for (let y = 58; y <= 63; y++) world.set({ x, y, z }, "minecraft:netherrack");
    for (const y of [61, 62]) world.blocks.delete(`32,${y},0`);
    world.blocks.delete("32,60,-3");
    world.refusedRemote.add("32,60,-3");
    Object.assign(world.player, { x: 32.5, y: 61, z: 0.5 });
    world.paths.length = 0;
    const refused = await tool("dig_tunnel", { direction: "north", length: 6, waitSeconds: 30 });
    assert.match(refused, /\[failed\][\s\S]*a drop under 32 61 -3 and nothing to fill it with \(or the block did not stay\): 2 blocks of tunnel/, refused);
    assert.ok(!world.paths.some((p) => (p.z as number) < -2), `never stepped into the hole: ${world.paths.map((p) => `${p.x} ${p.y} ${p.z}`).join(", ")}`);
    // ... and one the server takes is filled and walked over
    world.refusedRemote.clear();
    Object.assign(world.player, { x: 32.5, y: 61, z: 0.5 });
    assert.match(await tool("dig_tunnel", { direction: "north", length: 5, waitSeconds: 30 }), /\[done\][\s\S]*end of the tunnel: 5 blocks of tunnel north at y 61 from 32 61 0 to 32 61 -5/);
    assert.equal(world.blocks.get("32,60,-3"), "minecraft:cobblestone");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("dig_tunnel does not step on while the player is hurt and knocked out of its cell: it goes back in first", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    for (let x = -2; x <= 2; x++) for (let z = -12; z <= 0; z++) for (let y = 58; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    for (const y of [60, 61]) world.blocks.delete(`0,${y},0`);
    Object.assign(world.player, { x: 0.5, y: 60, z: 0.5 });
    world.give("minecraft:diamond_pickaxe", 1, 0);
    // A blast as the third block is looked at: 1.1 damage and a push of a block back down the tunnel.
    let probes = 0;
    let knockedAt: string | undefined;
    world.onBlocks = () => {
      if (++probes !== 9 || knockedAt) return;
      knockedAt = `${Math.floor(world.player.x)} ${Math.floor(world.player.z)}`;
      world.player.health -= 1.1;
      world.player.z += 1;
    };
    const out = await tool("dig_tunnel", { direction: "north", length: 5, waitSeconds: 30 });
    world.onBlocks = undefined;
    assert.match(out, /\[done\][\s\S]*end of the tunnel: 5 blocks of tunnel north at y 60 from 0 60 0 to 0 60 -5/, out);
    assert.equal(knockedAt, "0 -2", "the blast came at the third block");
    // the walk after the blast goes back into the tunnel's cell (z -2), not on to the next one (z -3); then on
    assert.deepEqual(world.paths.map((p) => p.z), [-0.5, -1.5, -1.5, -2.5, -3.5, -4.5]);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_stronghold digs its shaft from soul sand: the block under the feet is the soul sand", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.worldId = "sp:soul-sand-test";
    world.give("minecraft:ender_eye", 2).give("minecraft:diamond_pickaxe", 1);
    world.followY = true;
    world.gravity = true;
    world.stronghold = { x: 992, z: 304 };
    for (let x = 988; x <= 1002; x++) for (let z = 300; z <= 314; z++) {
      world.set({ x, y: 63, z }, "minecraft:soul_sand");
      for (let y = 21; y < 63; y++) world.set({ x, y, z }, "minecraft:stone");
    }
    for (let x = 994; x <= 998; x++) for (let z = 306; z <= 310; z++) world.set({ x, y: 20, z }, "minecraft:stone_bricks").set({ x, y: 10, z }, "minecraft:mossy_stone_bricks");
    Object.assign(world.player, { x: 1000.5, y: 63.875, z: 311.5 });
    const out = await tool("find_stronghold", { x: 992, z: 304, waitSeconds: 50 });
    const m = /\[done\][\s\S]*in the stronghold's first room at \d+ 11 \d+ \(its chunk corner 992 304\): broke through the stone_bricks at (\d+) 20 (\d+); now at \d+ 11 \d+: a shaft of 43 blocks from y 64/.exec(out);
    assert.ok(m, out);
    assert.equal(world.blocks.get(`${m[1]},63,${m[2]}`), undefined, "the soul sand under the feet is broken");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a job ends the shelter reflex that holds the player for a spawner's silverfish", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    // B1 (12-28 20:03-20:11+): respawned by the end portal room's spawner, dug in, held past dawn with 7 silverfish
    world.reflex = "shelter_hold";
    world.shelterStays = true;
    world.mobs.push({ uuid: "s1", type: "minecraft:silverfish", x: 3.5, y: 64, z: 0.5, health: 8 });
    world.mobs.push({ uuid: "s2", type: "minecraft:silverfish", x: -4.5, y: 64, z: 2.5, health: 8 });
    // with a zombie about too the hole is kept
    world.mobs.push({ uuid: "z1", type: "minecraft:zombie", x: 8.5, y: 64, z: 0.5, health: 20 });
    assert.doesNotMatch(await tool("travel_to", { x: 20, y: 64, z: 0, waitSeconds: 30 }), /ended it/);
    assert.equal(world.reflex, "shelter_hold");
    world.mobs = world.mobs.filter((m) => m.uuid !== "z1");
    const out = await tool("travel_to", { x: 20, y: 64, z: 0, waitSeconds: 30 });
    assert.match(out, /\[done\][\s\S]*the shelter reflex \(shelter_hold\) kept holding with only silverfish about \(2\), at health 20: ended it \(ended\)/, out);
    assert.equal(world.reflex, null);
    // low on health it stays in the hole
    world.reflex = "shelter_hold";
    world.player.health = 10;
    assert.doesNotMatch(await tool("travel_to", { x: 0, y: 64, z: 0, waitSeconds: 30 }), /ended it/);
    assert.equal(world.reflex, "shelter_hold");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("the agent tool table covers exactly AGENT_TOOLS", () => {
  assert.deepEqual(Object.keys(AGENT_TOOL_CASES).sort(), AGENT_TOOLS.map((t) => t.name).sort());
});

test("travel_to climbs with dig_up's staircase when pillaring keeps failing", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.player = { ...world.player, x: 0.5, y: 40, z: 0.5 };
    world.navFail = "pillar_failed";
    const out = await tool("travel_to", { x: 3, y: 70, z: 3, waitSeconds: 50 });
    assert.match(out, /pillaring keeps failing: climbing up to 31 blocks with dig_up's staircase/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine does not walk onto a floor block the dedicated server never set", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.lineOfSight = true;
    world.remote = true;
    // a short corridor of rock east: the hole, then the iron ore the job is after
    for (let x = 0; x <= 8; x++) for (let z = -1; z <= 1; z++) for (let y = 50; y <= 60; y++) world.set({ x, y, z }, "minecraft:stone");
    world.set({ x: 6, y: 57, z: 1 }, "minecraft:iron_ore");
    for (const y of [56, 57]) world.blocks.delete(`0,${y},0`);
    Object.assign(world.player, { x: 0.5, y: 56, z: 0.5 });
    // a hole one block deep in the way east; the click to fill it comes back "Success[...]", placed null, no block
    world.blocks.delete("3,55,0");
    world.refusedRemote.add("3,55,0");
    world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:cobblestone", 8, 1);
    const out = await tool("branch_mine", { ores: ["iron_ore"], count: 1, y: 56, direction: "east", maxSeconds: 30, waitSeconds: 40 });
    assert.match(out, /a drop under 3 56 0 and nothing to fill it with/, out);
    // (the walker's own planner, not the fake one, keeps paths for the ore off the hole: only the tunnel's step counts)
    const into = world.paths.filter((p) => Math.floor(p.x as number) === 3 && p.y === 56 && Math.floor(p.z as number) === 0);
    assert.deepEqual(into, [], `walked into the hole: ${JSON.stringify(into)}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine does not go deep with one pickaxe and no wood for another", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.give("minecraft:iron_pickaxe", 1, 0);
    const out = await tool("branch_mine", { ores: ["iron_ore"], count: 1, y: 16, waitSeconds: 10 });
    assert.match(out, /\[failed\][\s\S]*one pickaxe and no wood for another \(sticks 0, planks 0, logs 0\)/);
    world.give("minecraft:oak_log", 2, 1);
    assert.doesNotMatch(await tool("branch_mine", { ores: ["iron_ore"], count: 1, y: 16, waitSeconds: 1 }), /no wood for another/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine keeps three pickaxe uses a block for the staircase back up", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.lineOfSight = true;
    for (let x = -2; x <= 30; x++) for (let z = -4; z <= 14; z++) for (let y = 40; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    world.set({ x: 5, y: 57, z: 7 }, "minecraft:iron_ore").set({ x: 5, y: 58, z: 7 }, "minecraft:iron_ore");
    // enough for 8 blocks down at one use a block back up, not at three (R2 12-17 18:24: 47 uses 27 blocks down,
    // the pickaxe broke at y 60 and the rest by hand took 25 minutes)
    world.give("minecraft:stone_pickaxe", 1, 0);
    world.slots.set(0, { id: "minecraft:stone_pickaxe", count: 1, damage: 91, maxDamage: 131 });
    const out = await tool("branch_mine", { ores: ["iron_ore"], count: 2, y: 56, direction: "east", waitSeconds: 50 });
    assert.match(out, /\[failed\][\s\S]*40 uses left, about what the \d+ blocks back up need/, out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine for gold with only an iron pickaxe crafts a stone one for the tunnel", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.give("minecraft:iron_pickaxe", 1, 0);
    world.give("minecraft:cobblestone", 16, 1);
    world.give("minecraft:oak_planks", 8, 2);
    world.give("minecraft:stick", 4, 3);
    world.give("minecraft:crafting_table", 1, 4);
    world.slots.delete(2);
    world.slots.delete(3);
    assert.match(await tool("branch_mine", { ores: ["gold_ore"], count: 1, y: 60, maxSeconds: 30, waitSeconds: 20 }), /\[failed\][\s\S]*only iron pickaxes and nothing to craft a stone one/);
    world.give("minecraft:oak_planks", 8, 2);
    world.give("minecraft:stick", 4, 3);
    const out = await tool("branch_mine", { ores: ["gold_ore"], count: 1, y: 60, maxSeconds: 30, waitSeconds: 20 });
    assert.match(out, /only iron pickaxes: crafted a stone_pickaxe for the tunnel/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine walks on when no step down can be taken near the top", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:cobblestone", 16, 2);
    for (let x = 290; x <= 330; x++) for (let z = -5; z <= 5; z++) for (let y = 50; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    for (const x of [313, 314, 315]) world.set({ x, y: 62, z: 1 }, "minecraft:iron_ore");
    // a ledge: none of the four first steps can be walked onto
    for (const [x, z] of [[301, 0], [299, 0], [300, 1], [300, -1]]) world.unreachable.add(`${x},63,${z}`);
    Object.assign(world.player, { x: 300.5, y: 64, z: 0.5 });
    const out = await tool("branch_mine", { ores: ["iron_ore"], count: 1, y: 58, direction: "east", maxSeconds: 40, waitSeconds: 50 });
    assert.match(out, /no way on every side of the step: walking off to 312 64 0 to start the staircase there/, out);
    assert.match(out, /\[done\]/, out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine walks off a pillar over a cave to start its staircase on ground", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.give("minecraft:stone_pickaxe", 1, 0);
    // the player on a lone column, a drop with nothing to set a block against on every side; ground 12 blocks east
    for (let y = 50; y <= 63; y++) world.set({ x: 300, y, z: 0 }, "minecraft:stone");
    for (let x = 310; x <= 330; x++) for (let z = -5; z <= 5; z++) for (let y = 50; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    for (const x of [313, 314, 315]) world.set({ x, y: 62, z: 1 }, "minecraft:iron_ore");
    Object.assign(world.player, { x: 300.5, y: 64, z: 0.5 });
    const out = await tool("branch_mine", { ores: ["iron_ore"], count: 1, y: 58, direction: "east", maxSeconds: 40, waitSeconds: 50 });
    assert.match(out, /a drop on every side of the step: walking off to 312 64 0 to start the staircase there/, out);
    assert.match(out, /\[done\]/, out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a job stopped for safety with a monster at arm's length digs the player in", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:iron_sword", 1, 0);
    world.player.health = 4;
    world.mobs.push({ uuid: "ws", type: "minecraft:wither_skeleton", x: 1.5, y: 64, z: 0.5, health: 20 });
    // the reflex off: the job ends as before
    const off = await tool("travel_to", { x: 40, z: 0, minHealth: 6, waitSeconds: 20 });
    assert.match(off, /\[failed\][\s\S]*stopped for safety: health 4\/20/);
    assert.doesNotMatch(off, /dug you in/);
    world.shelterReflex = "on";
    const out = await tool("travel_to", { x: 40, z: 0, minHealth: 6, waitSeconds: 40 });
    assert.match(out, /stopped for safety: health 4\/20[\s\S]*; with a wither_skeleton 1 blocks off the shelter reflex dug you in at -?\d+ 61 -?\d+ and sealed it \(health 4 → 4\); eat to full, then dig_up/);
    assert.ok(world.calls.includes("shelter"));
    // a fight that ends at low health once the skeleton is a step off: dug in too
    world.reflex = null;
    world.player.y = 64;
    world.mobs.push({ uuid: "ws2", type: "minecraft:wither_skeleton", x: 1.5, y: 64, z: 0.5, health: 20 });
    world.mobs.push({ uuid: "ws3", type: "minecraft:wither_skeleton", x: 5.5, y: 64, z: 0.5, health: 20 });
    const fought = await tool("fight", { types: ["wither_skeleton"], radius: 8, minHealth: 6, waitSeconds: 40 });
    assert.match(fought, /stopped at health 4 once nothing was at arm's length[\s\S]*the shelter reflex dug you in/);
    world.mobs.length = 0;
    // nothing close: no digging in
    world.reflex = null;
    world.calls.length = 0;
    const alone = await tool("travel_to", { x: 40, z: 0, minHealth: 6, waitSeconds: 20 });
    assert.match(alone, /stopped for safety: health 4\/20/);
    assert.ok(!world.calls.includes("shelter"), "no monster close: not dug in");
  } finally {
    h.rt.close();
  }
});

test("blaze_stand holds a pocket that a blaze came into for the rest of the time", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 16, 2).give("minecraft:iron_sword", 1, 0);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -1.5, y: 64, z: 0.5, health: 1 });
    const t0 = Date.now();
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 14, pocketWaitSeconds: 2 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    assert.equal(j.state, "done", String(j.result));
    assert.match(String(j.result), /1 killed/);
    assert.match(String(j.result), /then held on/);
    assert.ok(Date.now() - t0 >= 4_000, "held past the trial");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand moves on from a pocket once the blazes stop coming, keeping what it got", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 16, 2).give("minecraft:iron_sword", 1, 0);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -1.5, y: 64, z: 0.5, health: 1 });
    const t0 = Date.now();
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 60, pocketWaitSeconds: 2 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    assert.equal(j.state, "done", String(j.result));
    assert.ok(j.log.some((l) => /no blaze came into reach in 2s any more: moving the pocket closer \(2\/3\)/.test(l)), j.log.join("\n"));
    assert.match(String(j.result), /1 killed[\s\S]*then held on: [\s\S]*0 killed[\s\S]*then no closer pocket/);
    assert.ok(Date.now() - t0 < 20_000, "not the whole 60 s in an empty pocket");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand gives up a trial pocket early when no blaze comes within 6 m, and its result counts the job's kills in all", async () => {
  // E4 (01-02 00:04-00:08): a pocket 8-9 m from the blazes held 90 s twice with none in reach and the shield gone;
  // the job then ended "0 killed" from its last pocket after kills from two before it
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -2; x <= 4; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    // a crowd 9-10 m off over a drop no walk crosses: a pocket where the player stands, open toward them
    world.noPath = (_p, target) => target.x < -2;
    for (const [i, z] of [-1.5, -0.5, 0.5, 1.5, 2.5].entries()) world.mobs.push({ uuid: `b${i}`, type: "minecraft:blaze", x: -9.5 - (i % 2), y: 64, z, health: 20 });
    const t0 = Date.now();
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 30, pocketWaitSeconds: 8, trialPeekSeconds: 1 }));
    for (let i = 0; i < 700 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.match(log, /no blaze within 6 m in 1s \(nearest \d+ m\): not waiting out the other 7s here/, log);
    assert.ok(Date.now() - t0 < 25_000, "not 8 s in each far pocket");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand's tool result says how many it killed in all the job", async () => {
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 16, 2).give("minecraft:iron_sword", 1, 0);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -1.5, y: 64, z: 0.5, health: 1, drop: "minecraft:blaze_rod" });
    let out = await tool("blaze_stand", { maxSeconds: 30, rods: 1, waitSeconds: 2 });
    for (let i = 0; i < 20 && !/\[(done|failed)\]/.test(out); i++) out = await tool("job_status", { waitSeconds: 2 });
    assert.match(out, /in all, this job killed 1 from its stands and pockets/, out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand steps on to the middle of its stand when the walk ends on its edge", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.lineOfSight = true;
    for (let x = -6; x <= 10; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 4, y: 64, z: 0 }, "minecraft:spawner");
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) world.set({ x: 4 + dx!, y: 64 + dy!, z: dz! }, "minecraft:nether_bricks");
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 4, y: 64, z: 0, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    // the first walk onto a cell ends 0.6 short of its middle, on the cell beside it (D4 12-18 11:51)
    let first: number | undefined;
    Object.defineProperty(world, "navNudge", {
      configurable: true,
      get: () => {
        first ??= world.paths.length;
        return world.paths.length === first ? { dx: -0.6, dz: 0 } : undefined;
      },
      set: () => undefined,
    });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /spawner at 4 64 0; stand at /, log);
    assert.match(log, /stepped on to the middle of the stand at /, log);
    assert.doesNotMatch(`${log}\n${String(rt.jobs.get(job.id)!.result)}`, /did not reach the stand/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand uses a spawner seen before close by when another was found last, far off", async () => {
  // E2 01-01 01:16-01:53: 9 60 43 seen first, 59 62 50 found last; pockets 8 under 9 60 43 as "no spawner in sight"
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.lineOfSight = true;
    for (let x = -6; x <= 10; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 4, y: 64, z: 0 }, "minecraft:spawner");
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) world.set({ x: 4 + dx!, y: 64 + dy!, z: dz! }, "minecraft:nether_bricks");
    const w = await rt.world();
    rt.kv.set(w, "blaze_spawners", [{ x: 60, y: 64, z: 40, at: Date.now() }, { x: 4, y: 64, z: 0, at: Date.now() - 60_000 }]);
    rt.kv.set(w, "blaze_spawner", { x: 60, y: 64, z: 40, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /the spawner found before is at 4 64 0, hidden from sight/, log);
    assert.doesNotMatch(log, /going back to the spawner found at 60 64 40/, log);
    assert.deepEqual((rt.kv.get<{ x: number }[]>(w, "blaze_spawners") ?? []).map((p) => p.x), [4, 60], "the cage used first in the list");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand uses the spawner it found before when it is close but hidden from sight", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.lineOfSight = true;
    for (let x = -6; x <= 10; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    // the cage 4 blocks off, walled in on every side: the scan does not show it
    world.set({ x: 4, y: 64, z: 0 }, "minecraft:spawner");
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) world.set({ x: 4 + dx!, y: 64 + dy!, z: dz! }, "minecraft:nether_bricks");
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 4, y: 64, z: 0, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /the spawner found before is at 4 64 0, hidden from sight/, log);
    assert.match(log, /spawner at 4 64 0; stand at /, log);
    assert.doesNotMatch(log, /walking 16 blocks toward it/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand uses the spawner it found before ten blocks off and hidden from sight", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.lineOfSight = true;
    for (let x = -6; x <= 16; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    // the cage 10 blocks off, walled in on every side: the scan does not show it
    world.set({ x: 10, y: 64, z: 0 }, "minecraft:spawner");
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) world.set({ x: 10 + dx!, y: 64 + dy!, z: dz! }, "minecraft:nether_bricks");
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 10, y: 64, z: 0, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /the spawner found before is at 10 64 0, hidden from sight/, log);
    assert.match(log, /spawner at 10 64 0; stand at /, log);
    assert.doesNotMatch(log, /walking 16 blocks toward it/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand tunnels under the floor to its stand when blazes are about the spawner", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    // a fortress floor three blocks thick over solid netherrack
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /tunnelling to the stand at 1[26] 6[34] -?[01] under the floor \(y 5[89]\)/, log);
    assert.match(log, /came up into the stand at 1[26] 6[34] -?[01] by the tunnel/, log);
    // along the tunnel, not over the floor: the cells under it are dug (below), the bricks over it stay
    const level = Number(/under the floor \(y (\d+)\)/.exec(log)![1]);
    assert.equal(world.blocks.get(`6,${level},0`), undefined, "the tunnel is dug");
    assert.match(world.blocks.get("6,63,0") ?? "", /nether_bricks/, "the floor over it stays");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand takes find_fortress's estimate as the spawner when blazes stop its walk short of it", async () => {
  // E1 12-30: stopped by the crowd 8 blocks short, it held pockets 10 to 15 blocks off the blazes and killed few.
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    world.lineOfSight = true;
    for (let x = -3; x <= 20; x++) for (let z = -4; z <= 4; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    // the cage walled in on every side: the scan does not show it, only its bearing
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) world.set({ x: 14 + dx!, y: 64 + dy!, z: dz! }, "minecraft:nether_bricks");
    rt.kv.set(await rt.world(), "nether_search.spawner_guess", { x: 13, y: 64, z: 1, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    world.player = { ...world.player, x: 2.5, y: 64, z: 0.5 };
    for (let i = 0; i < 5; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 11.5 + i, y: 67, z: 2.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /could not walk on toward it: stopped: 5 blazes within 16 blocks/, log);
    assert.match(log, /stopped \d+ blocks from the spawner find_fortress placed at 13 64 1: a stand beside it, not a pocket here/, log);
    assert.match(log, /the estimated spawner at 13 64 1; stand at /, log);
    assert.doesNotMatch(log, /a pocket where I stand/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest gives up a step away from blazes that gets no farther while they burn the player down", async () => {
  // E1 12-30 14:48: the step away was blocked at a drop, and the player stood under their fire from 20 to 4.8.
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:diamond_pickaxe", 1, 0).give("minecraft:netherrack", 32, 2);
    for (const [i, z] of [-4, 0, 4].entries()) world.mobs.push({ uuid: `b${i}`, type: "minecraft:blaze", x: 10.5, y: 66, z: z + 0.5, health: 20 });
    // the walk never gets anywhere; the fireballs land a moment after it starts
    world.navPolls = 1_000_000;
    setTimeout(() => (world.player.health = 12), 1500);
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, ctx, { target: "warped_forest", maxSeconds: 60 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    assert.equal(j.state, "failed", j.log.join("\n"));
    assert.match(String(j.result), /stopped: health 12 under blaze fire with no way away from them/, j.log.join("\n"));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest starts a new search away from the blazes seen before, not east into them", async () => {
  // E1 12-30: each respawn's spiral went east from the portal into the second fortress (16:38, a fall to lava there).
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:diamond_pickaxe", 1, 0);
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 80, y: 60, z: 40, at: Date.now() });
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, ctx, { target: "warped_forest", maxSeconds: 3 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /blazes seen before round 80 60 40 \(1 spots\): the first arm goes west, away from them/, log);
    assert.match(log, /a new search for a warped forest from 0 64 0: first west/, log);
    assert.match(log, /heading west, away from where it has looked/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest backs off the edge of a deep drop its tunnel stopped at, and steps round it, not toward it", async () => {
  // E1 12-30 16:38: the tunnel stopped at "a drop ahead at 55 49 63, 18 blocks down to lava"; the player stood on the
  // edge and the step round it had it fall into the lava there.
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    world.give("minecraft:diamond_pickaxe", 1, 0).give("minecraft:netherrack", 32, 2);
    // the ground ends at x and z 40 (more than 40 blocks of open air under it); no walk of more than a few blocks
    world.noPath = (p, t) => Math.hypot(t.x - p.x, t.z - p.z) > 3;
    let east = 0;
    const watch = setInterval(() => (east = Math.max(east, world.player.x)), 20);
    const seen: string[] = [];
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, Object.create(ctx, { log: { value: (m: string) => (seen.push(m), ctx.log(m)) } }) as typeof ctx, { target: "warped_forest", maxSeconds: 15 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(watch);
    const log = seen.join("\n");
    assert.match(log, /the tunnel east stopped: a drop ahead at 41 63 \d+, more than \d+ blocks down/, log);
    assert.match(log, /off the edge of the drop at 41 63 \d+: back west to 38 64 \d+/, log);
    // then another way, not east or diagonally toward the edge again from there
    assert.match(log, /off the edge of the drop at 41 63 \d+: back west to 38 64 \d+\n(?:.*\n)*?heading (north|south|north-west|south-west|west)\b/, log);
    assert.equal(log.match(/the tunnel east stopped: a drop ahead at 41 63 0/g)?.length, 1, log);
    assert.ok(east < 41, `never over the drop: ${east}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest boxed in on a ledge goes down to the solid floor under a drop it found, and on from there", async () => {
  // PP1 (2027-01-01 11:16): a ledge by the portal with drops of 7 blocks to netherrack round it; the search gave up
  // three times in four minutes, and a walk down to the floor then went on
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    world.give("minecraft:diamond_pickaxe", 1, 0).give("minecraft:netherrack", 32, 2);
    // the ledge: ground at y 63 within 3 blocks of 0 0; round it, a floor of netherrack at y 55
    for (let x = -40; x <= 40; x++)
      for (let z = -40; z <= 40; z++) {
        if (Math.max(Math.abs(x), Math.abs(z)) <= 3) continue;
        world.blocks.delete(`${x},63,${z}`);
        world.set({ x, y: 55, z }, "minecraft:netherrack");
      }
    // no walk on at the ledge's height; down to the floor, or along it, is fine
    world.noPath = (p, t) => t.y > 57 && Math.hypot(t.x - p.x, t.z - p.z) > 3;
    const seen: string[] = [];
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, Object.create(ctx, { log: { value: (m: string) => (seen.push(m), ctx.log(m)) } }) as typeof ctx, { target: "warped_forest", maxSeconds: 20 }));
    let low = 99;
    for (let i = 0; i < 800 && rt.jobs.get(job.id)!.state === "running" && low > 56; i++) {
      await new Promise((r) => setTimeout(r, 50));
      low = Math.min(low, world.player.y);
    }
    const log = seen.join("\n");
    assert.match(log, /blocks down to netherrack at/, log);
    assert.match(log, /is blocked: down to the floor of the drop at -?\d+ 56 -?\d+, 8 blocks down/, log);
    assert.equal(low, 56, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest boxed in on a ledge steps off into a drop no walk goes down, onto its solid floor, and on from there", async () => {
  // PA5 (2027-01-01): hollows ringed by drops of 5 to 7 blocks, "no way down" and "no route" every way, twice
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    world.give("minecraft:diamond_pickaxe", 1, 0).give("minecraft:netherrack", 32, 2);
    for (let x = -40; x <= 40; x++)
      for (let z = -40; z <= 40; z++) {
        if (Math.max(Math.abs(x), Math.abs(z)) <= 3) continue;
        world.blocks.delete(`${x},63,${z}`);
        world.set({ x, y: 55, z }, "minecraft:netherrack");
      }
    // no walk down at all, and none far along the ledge
    world.noPath = (p, t) => t.y < p.y - 2 || Math.hypot(t.x - p.x, t.z - p.z) > 8;
    const seen: string[] = [];
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, Object.create(ctx, { log: { value: (m: string) => (seen.push(m), ctx.log(m)) } }) as typeof ctx, { target: "warped_forest", maxSeconds: 60 }));
    let low = 99;
    for (let i = 0; i < 1300 && rt.jobs.get(job.id)!.state === "running" && low > 56; i++) {
      await new Promise((r) => setTimeout(r, 50));
      low = Math.min(low, world.player.y);
    }
    for (let i = 0; i < 100 && !seen.some((m) => /stepp/.test(m)); i++) await new Promise((r) => setTimeout(r, 50));
    const log = seen.join("\n");
    assert.match(log, /no way down to -?\d+ 56 -?\d+/, log);
    assert.match(log, /stepped off the edge into the drop at -?\d+ 64 -?\d+, 8 blocks down to -?\d+ 56 -?\d+/, log);
    assert.equal(low, 56, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest goes back first to where endermen were seen by surroundings, and ends there when they are about", async () => {
  // E1 12-30 17:00-17:12: the model fought endermen ~95 blocks north of the portal by itself and got a pearl; after
  // its death the search knew nothing of the place and went west into a basalt delta.
  const h = setup();
  try {
    const { world, rt, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:diamond_pickaxe", 1, 0);
    world.player = { ...world.player, x: 0.5, y: 64, z: -89.5 };
    for (const [i, x] of [-3, 0, 3].entries()) world.mobs.push({ uuid: `e${i}`, type: "minecraft:enderman", x: x + 0.5, y: 64, z: -99.5, health: 40 });
    await tool("surroundings", { radius: 24 });
    const memory = rt.kv.get<EndermenSpots>(await rt.world(), ENDERMEN_KEY);
    assert.equal(memory?.spots.length, 1, JSON.stringify(memory));
    assert.deepEqual({ x: memory!.spots[0]!.x, z: memory!.spots[0]!.z, n: memory!.spots[0]!.n }, { x: 0, z: -100, n: 3 });
    // back at the portal (a death): the search walks there first, and hands over to the fight
    world.player = { ...world.player, x: 0.5, y: 64, z: 0.5 };
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, ctx, { target: "warped_forest", maxSeconds: 30 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.equal(j.state, "done", `${String(j.result)}\n${log}`);
    assert.match(log, /back to where endermen were seen at 0 64 -100: 10[01] blocks/, log);
    assert.match(String(j.result), /3 endermen within 24 blocks at -?\d+ 64 -\d+, back where they were seen before \(0 64 -100\): fight them/, log);
    assert.doesNotMatch(log, /a new search for a warped forest/, log);
    // the next run there does not walk back again for the same sighting
    assert.ok(rt.kv.get<EndermenSpots>(await rt.world(), ENDERMEN_KEY)?.went, "went noted");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest does not give up at once on ways an earlier run found blocked", async () => {
  // FX1 12-31 13:37-13:56: the blocked ways were saved with the search, and seven runs in a row ended in 0 blocks with
  // "no way on from 123 47 -6: every way is blocked".
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:diamond_pickaxe", 1, 0);
    const here = { x: 0, y: 64, z: 0 };
    rt.kv.set(await rt.world(), "nether_search.warped_forest", { origin: here, first: 0, leg: 0, last: here, heading: 0, trail: [here], blocked: [0, 1, 2, 3, 4, 5, 6, 7].map((k) => ({ x: 0, z: 0, h: k })) });
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, ctx, { target: "warped_forest", maxSeconds: 3 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.doesNotMatch(String(j.result), /no way on/, log);
    assert.match(log, /heading east, away from where it has looked/, log);
    assert.ok(world.player.x > 8, `walked: ${world.player.x}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest with no way on a second time goes back to the player's portal and searches on from there", async () => {
  // PA1, PA2 (2027-01-01): ledges by the fortress, 9 and 10 minutes of the model's own scripts; from the portal PP2
  // found a forest in 24 minutes
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    world.give("minecraft:diamond_pickaxe", 1, 0).give("minecraft:netherrack", 32, 2);
    const w = await rt.world();
    const portal = { x: -30, y: 64, z: 0 };
    rt.memory.add(w, { kind: "place", title: "nether portal", fingerprint: "portal:minecraft:nether_portal", pos: { ...portal, dim: "minecraft:the_nether" } });
    // a ledge of 3 blocks round the player at 30 64 0, open air (no floor) round it; ground again round the portal
    for (let x = -40; x <= 40; x++)
      for (let z = -40; z <= 40; z++) {
        const ledge = Math.max(Math.abs(x - 30), Math.abs(z)) <= 3;
        const home = Math.max(Math.abs(x + 30), Math.abs(z)) <= 10;
        if (!ledge && !home) world.blocks.delete(`${x},63,${z}`);
      }
    Object.assign(world.player, { x: 30.5, y: 64, z: 0.5 });
    const here = { x: 30, y: 64, z: 0 };
    rt.kv.set(w, "nether_search.warped_forest", { origin: here, first: 0, leg: 0, last: here, heading: 0, trail: [here], noWayOn: 1 });
    // no walk on from the ledge, but the walk back to the portal (the way the player came) goes
    const seen: string[] = [];
    world.noPath = (p, t) => Math.hypot(t.x - p.x, t.z - p.z) > 3 && p.x > 0 && !(seen.some((m) => /back to the portal/.test(m)) && t.x < p.x);
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, Object.create(ctx, { log: { value: (m: string) => (seen.push(m), ctx.log(m)) } }) as typeof ctx, { target: "warped_forest", maxSeconds: 20 }));
    let back = false;
    for (let i = 0; i < 800 && rt.jobs.get(job.id)!.state === "running" && !back; i++) {
      await new Promise((r) => setTimeout(r, 50));
      back = world.player.x < -20;
    }
    const log = seen.join("\n");
    assert.match(log, /no way on from \d+ 64 -?\d+ \(2 times\): back to the portal at -30 64 0, and the search on from there/, log);
    assert.ok(back, `at the portal: ${JSON.stringify(world.player)}\n${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest down by the lava sea with open air above goes back to a spot of its trail at a safe height", async () => {
  // E3, PA6, PA7 (2027-01-01): down on the lava sea's shore (y 31 to 35), "climbing to y 45 first" climbed 0 blocks
  // under open air and every walk up found no route; 5 minutes and more there
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    world.give("minecraft:diamond_pickaxe", 1, 0).give("minecraft:netherrack", 32, 2);
    // a low shore at y 32 east of x 10; the ground at 63 west of it
    for (let x = 10; x <= 40; x++)
      for (let z = -20; z <= 20; z++) {
        world.blocks.delete(`${x},63,${z}`);
        world.set({ x, y: 32, z }, "minecraft:netherrack");
      }
    Object.assign(world.player, { x: 30.5, y: 33, z: 0.5 });
    const w = await rt.world();
    const here = { x: 30, y: 33, z: 0 };
    rt.kv.set(w, "nether_search.warped_forest", { origin: { x: -10, y: 64, z: 0 }, first: 0, leg: 0, last: here, heading: 0, trail: [{ x: -10, y: 64, z: 0 }, { x: 0, y: 64, z: 0 }] });
    const seen: string[] = [];
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, Object.create(ctx, { log: { value: (m: string) => (seen.push(m), ctx.log(m)) } }) as typeof ctx, { target: "warped_forest", maxSeconds: 20 }));
    let up = false;
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running" && !up; i++) {
      await new Promise((r) => setTimeout(r, 50));
      up = world.player.y >= 60;
    }
    const log = seen.join("\n");
    assert.match(log, /still at y 33 by the lava sea: back to 0 64 0, where it looked from before at a safe height/, log);
    assert.ok(up, `${JSON.stringify(world.player)}\n${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest boxed in walks back along the player's own trail a spot at a time, where one long walk back finds no way", async () => {
  // PA8 (2027-01-01): a ledge with drops of 10 to lava round it, "no route" to any spot it came by 20 to 30 blocks back
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    world.give("minecraft:diamond_pickaxe", 1, 0).give("minecraft:netherrack", 32, 2);
    const w = await rt.world();
    // a ledge of 3 blocks round 0 0 with open air round it, and the way in: stepping stones every 4 blocks west
    const stones = [-28, -24, -20, -16, -12, -8, -4];
    for (let x = -40; x <= 40; x++)
      for (let z = -40; z <= 40; z++) {
        if (Math.max(Math.abs(x), Math.abs(z)) <= 3 || (z === 0 && stones.includes(x))) continue;
        world.blocks.delete(`${x},63,${z}`);
      }
    rt.kv.set(w, "nether_trail", [...stones, 0].map((x) => [x + 0.5, 64, 0.5]));
    Object.assign(world.player, { x: 0.5, y: 64, z: 0.5 });
    // no walk longer than 6 blocks finds a path
    world.noPath = (p, t) => Math.hypot(t.x - p.x, t.z - p.z) > 6;
    const seen: string[] = [];
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, Object.create(ctx, { log: { value: (m: string) => (seen.push(m), ctx.log(m)) } }) as typeof ctx, { target: "warped_forest", maxSeconds: 30, maxDistance: 100 }));
    for (let i = 0; i < 700 && rt.jobs.get(job.id)!.state === "running" && !seen.some((m) => /back along its trail to/.test(m)); i++) await new Promise((r) => setTimeout(r, 50));
    const log = seen.join("\n");
    assert.match(log, /is blocked: back the way it came from -?\d+ 64 -?\d+, a spot of its trail at a time/, log);
    assert.match(log, /back along its trail to -2[0-9] 64 0 \(2\d blocks\), and on from there/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest boxed in again on a ledge it was boxed in on before gives that way up, back the way it came and on toward the other side", async () => {
  // PA10 and PA15B (2027-01-02): back at the ledge at -49 53 -23 from run to run, "down to the floor of the drop, 9
  // blocks down" each time
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    world.give("minecraft:diamond_pickaxe", 1, 0).give("minecraft:netherrack", 32, 2);
    const w = await rt.world();
    // a ledge of 3 blocks round 0 0 with open air round it, and the way in: stepping stones every 4 blocks west
    const stones = [-28, -24, -20, -16, -12, -8, -4];
    for (let x = -40; x <= 40; x++)
      for (let z = -40; z <= 40; z++) {
        if (Math.max(Math.abs(x), Math.abs(z)) <= 3 || (z === 0 && stones.includes(x))) continue;
        world.blocks.delete(`${x},63,${z}`);
      }
    rt.kv.set(w, "nether_trail", [...stones, 0].map((x) => [x + 0.5, 64, 0.5]));
    Object.assign(world.player, { x: 0.5, y: 64, z: 0.5 });
    // an earlier run started west of here and was boxed in here once
    const here = { x: 0, y: 64, z: 0 };
    rt.kv.set(w, "nether_search.warped_forest", { origin: { x: -28, y: 64, z: 0 }, first: 0, leg: 0, last: here, heading: 0, trail: [{ x: -28, y: 64, z: 0 }, here], ledges: [{ ...here, n: 1 }] });
    world.noPath = (p, t) => Math.hypot(t.x - p.x, t.z - p.z) > 6;
    const seen: string[] = [];
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, Object.create(ctx, { log: { value: (m: string) => (seen.push(m), ctx.log(m)) } }) as typeof ctx, { target: "warped_forest", maxSeconds: 30, maxDistance: 200 }));
    for (let i = 0; i < 700 && rt.jobs.get(job.id)!.state === "running" && !seen.some((m) => /toward the other side, -92 64 0, a ledge's way given up/.test(m)); i++) await new Promise((r) => setTimeout(r, 50));
    const log = seen.join("\n");
    assert.match(log, /every way from -?\d 64 -?\d is blocked, time 2 round 0 64 0: that way given up, the search on toward the other side, -92 64 0/, log);
    assert.match(log, /given up round 0 64 0: back the way it came from -?\d 64 -?\d, a spot of its trail at a time/, log);
    assert.match(log, /back along its trail to -2[0-9] 64 0 \(2\d blocks\), and on from there/, log);
    assert.match(log, /heading west, toward the other side, -92 64 0, a ledge's way given up/, log);
    const state = rt.kv.get<{ ledges?: { n: number }[]; away?: unknown }>(w, "nether_search.warped_forest");
    assert.equal(state?.ledges?.[0]?.n, 2, JSON.stringify(state?.ledges));
    assert.deepEqual(state?.away, { x: -92, y: 64, z: 0 });
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest stops where it is hurt to minHealth on a step, not at the end of the walk", async () => {
  // FX4 12-31 20:56: zombified piglins hit the player on the walk, 17.9 to dead in 30 s, and the step went on.
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:diamond_pickaxe", 1, 0);
    world.navPolls = 1_000_000;
    const hit = setInterval(() => {
      if (world.navState === "moving" && world.player.health > 3) world.player.health -= 1;
    }, 250);
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, ctx, { target: "warped_forest", maxSeconds: 30, minHealth: 10 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(hit);
    const j = rt.jobs.get(job.id)!;
    assert.equal(j.state, "failed", j.log.join("\n"));
    assert.match(String(j.result), /stopped for safety: health \d+ \(limit 10\), hurt on the way/, j.log.join("\n"));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest walks to a forest seen far off in steps at its height, not by one travel to it", async () => {
  // FY3 12-31 21:28: a forest seen 120 blocks off over a lava valley; the one travel there followed the map's ground
  // down to y 36 and the player died in the lava sea.
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:diamond_pickaxe", 1, 0);
    for (let x = 70; x <= 80; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 63, z }, "minecraft:warped_nylium");
    const seen: string[] = [];
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, Object.create(ctx, { log: { value: (m: string) => (seen.push(m), ctx.log(m)) } }) as typeof ctx, { target: "warped_forest", maxSeconds: 20 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = seen.join("\n");
    assert.match(log, /the forest at 7\d 63 -?\d is 7\d blocks off: there in steps at the search's height/, log);
    const first = world.paths[0] as { x: number; y: number; z: number };
    assert.ok(first.x < 50, `the first walk went straight to ${first.x} ${first.y} ${first.z}`);
    assert.match(String(j.result), /in the warped forest, on warped nylium at/, `${String(j.result)}\n${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest started in a soul sand valley does not head back to the player's portal to get out of it", async () => {
  // PA8, PA9, E3 (2027-01-01): from the fortress in a soul sand valley the search went "back toward -3 65 11" (the
  // portal in memory, west) into the basalt deltas and ledges past it, 20 minutes, while the forests were north and
  // north-east; PA3 and PA4 with no portal in memory found theirs in 28 and 33 minutes.
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:diamond_pickaxe", 1, 0);
    const w = await rt.world();
    rt.memory.add(w, { kind: "place", title: "nether portal", fingerprint: "portal:minecraft:nether_portal", pos: { x: -40, y: 64, z: 0, dim: "minecraft:the_nether" } });
    for (let cx = -1; cx <= 1; cx++) for (let cz = -1; cz <= 1; cz++) world.biomes.set(`${cx},${cz}`, "minecraft:soul_sand_valley");
    let west = 0;
    const watch = setInterval(() => {
      west = Math.min(west, world.player.x);
    }, 20);
    const seen: string[] = [];
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, Object.create(ctx, { log: { value: (m: string) => (seen.push(m), ctx.log(m)) } }) as typeof ctx, { target: "warped_forest", maxSeconds: 6 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(watch);
    const log = seen.join("\n");
    assert.match(log, /out of the soul_sand_valley/, log);
    assert.doesNotMatch(log, /back toward -40 64 0/, log);
    assert.ok(west > -24, `west to ${west}\n${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest crosses the drop between it and a forest it sees by gapCrossing, toward the forest", async () => {
  // PA9, PA11 (2027-01-01): forests seen 100 blocks east past drops of 17-20 to the lava sea; the searches turned away
  // and walked 380 blocks to the south-west forest.
  const h = setup();
  const calls: CrossGapInput[] = [];
  gapCrossing.cross = async (_rt, _ctx, o) => {
    calls.push(o);
    Object.assign(h.world.player, { x: 26.5, y: 64, z: o.edge.z + 0.5 });
    return { ok: true, at: { x: 26, y: 64, z: o.edge.z }, how: "bridge", why: "12 blocks" };
  };
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    world.give("minecraft:diamond_pickaxe", 1, 0).give("minecraft:netherrack", 32, 2);
    // open air (no floor) from x 13 to 24; the forest's nylium past it
    for (let x = 13; x <= 24; x++) for (let z = -40; z <= 40; z++) world.blocks.delete(`${x},63,${z}`);
    for (let x = 30; x <= 36; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 63, z }, "minecraft:warped_nylium");
    world.noPath = (p, t) => Math.hypot(t.x - p.x, t.z - p.z) > 3 && (p.x < 13) !== (t.x < 13);
    const seen: string[] = [];
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, Object.create(ctx, { log: { value: (m: string) => (seen.push(m), ctx.log(m)) } }) as typeof ctx, { target: "warped_forest", maxSeconds: 20 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = seen.join("\n");
    assert.equal(calls.length, 1, log);
    assert.equal(calls[0]!.direction, "east", log);
    assert.ok(calls[0]!.toward.x >= 30 && calls[0]!.lava, JSON.stringify(calls[0]));
    assert.match(log, /over the drop at 13 63 -?\d+ by a bridge toward 3\d 63 -?\d+: at 26 64 -?\d+ \(12 blocks\)/, log);
    assert.match(String(j.result), /in the warped forest, on warped nylium at 3\d 64/, `${String(j.result)}\n${log}`);
  } finally {
    gapCrossing.cross = undefined;
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest boxed in on a ledge crosses a drop by gapCrossing the way least looked at, and a failed one not again", async () => {
  // E3 19:45-20:06 (2027-01-01) at 63 40 -59: drops every way, the tunnel west stopped at a drop of 20; PA10 -49 51 -23
  // for 20 minutes.
  const h = setup();
  const calls: CrossGapInput[] = [];
  gapCrossing.cross = async (_rt, _ctx, o) => {
    calls.push(o);
    if (calls.length === 1) return { ok: false, at: o.edge, how: "none", why: "gap longer than 12" };
    const d = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] }[o.direction!]!;
    Object.assign(h.world.player, { x: o.edge.x + d[0]! * 14 + 0.5, y: 64, z: o.edge.z + d[1]! * 14 + 0.5 });
    return { ok: true, at: o.edge, how: "bridge", why: "" };
  };
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    world.give("minecraft:diamond_pickaxe", 1, 0).give("minecraft:netherrack", 32, 2);
    // a ledge of 3 round the player, open air round it to 12 off, ground again past that
    for (let x = -40; x <= 40; x++)
      for (let z = -40; z <= 40; z++) {
        const r = Math.max(Math.abs(x), Math.abs(z));
        if (r > 3 && r <= 12) world.blocks.delete(`${x},63,${z}`);
      }
    world.noPath = (p, t) => Math.hypot(t.x - p.x, t.z - p.z) > 3;
    const seen: string[] = [];
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, Object.create(ctx, { log: { value: (m: string) => (seen.push(m), ctx.log(m)) } }) as typeof ctx, { target: "warped_forest", maxSeconds: 25 }));
    let off = false;
    for (let i = 0; i < 800 && rt.jobs.get(job.id)!.state === "running" && !off; i++) {
      await new Promise((r) => setTimeout(r, 50));
      off = Math.max(Math.abs(world.player.x), Math.abs(world.player.z)) > 13;
    }
    const log = seen.join("\n");
    assert.ok(off, `off the ledge: ${JSON.stringify(world.player)}\n${log}`);
    assert.match(log, /every way from -?\d+ 64 -?\d+ is blocked: over the drop at -?\d+ 63 -?\d+ \([a-z-]+\), the way least looked at/, log);
    assert.match(log, /no way over the drop at -?\d+ 63 -?\d+ toward -?\d+ 64 -?\d+: gap longer than 12/, log);
    assert.ok(calls.length >= 2, log);
    const [a, b] = [calls[0]!.edge, calls[1]!.edge];
    assert.ok(Math.hypot(a.x - b.x, a.z - b.z) >= 8, `the failed drop tried again: ${JSON.stringify(calls.map((c) => c.edge))}`);
  } finally {
    gapCrossing.cross = undefined;
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest by a forest's fungus with no open nylium counts its biome as the forest", async () => {
  // PA13 (2027-01-02): "could not reach the warped forest at 214 53 11 (now at 214 54 13)", and the search walked off.
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:diamond_pickaxe", 1, 0);
    world.set({ x: 24, y: 64, z: 4 }, "minecraft:warped_fungus");
    world.biomes.set("1,0", "minecraft:warped_forest");
    const seen: string[] = [];
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, Object.create(ctx, { log: { value: (m: string) => (seen.push(m), ctx.log(m)) } }) as typeof ctx, { target: "warped_forest", maxSeconds: 15 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = seen.join("\n");
    assert.match(log, /warped_fungus in sight at 24 64 4/, log);
    assert.doesNotMatch(log, /could not reach the warped forest/, log);
    assert.match(String(j.result), /in the warped forest, on warped nylium at 2\d 64 -?\d+/, `${String(j.result)}\n${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("find_warped_forest does not walk toward endermen heard from a soul sand valley or by blazes seen", async () => {
  // PA15 (2027-01-02): from the fortress's valley toward one heard round 47 50 27, slain by a wither skeleton at 70 53 38
  for (const where of ["valley", "blazes"] as const) {
    const h = setup();
    try {
      const { world, rt } = h;
      world.player.dimension = "minecraft:the_nether";
      world.give("minecraft:diamond_pickaxe", 1, 0);
      if (where === "valley") for (let cx = -3; cx <= 4; cx++) for (let cz = -3; cz <= 4; cz++) world.biomes.set(`${cx},${cz}`, "minecraft:soul_sand_valley");
      if (where === "blazes") for (const [i, z] of [30, 34].entries()) world.mobs.push({ uuid: `b${i}`, type: "minecraft:blaze", x: 36.5, y: 66, z: z + 0.5, health: 20 });
      world.mobs.push({ uuid: "e", type: "minecraft:enderman", x: 40.5, y: 64, z: 40.5, health: 40 });
      const seen: string[] = [];
      const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, Object.create(ctx, { log: { value: (m: string) => (seen.push(m), ctx.log(m)) } }) as typeof ctx, { target: "warped_forest", maxSeconds: 5 }));
      for (let i = 0; i < 300 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
      const log = seen.join("\n");
      assert.doesNotMatch(log, /toward 1 enderman heard/, `${where}\n${log}`);
    } finally {
      await h.rt.jobs.cancel().catch(() => undefined);
      h.rt.close();
    }
  }
});

test("find_warped_forest gives an arm up in a basalt delta and walks back out the way it came", async () => {
  // E1 12-30 18:17-18:43: the arm west went into a basalt delta, and travel found no route out of it for 20 minutes.
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:diamond_pickaxe", 1, 0);
    for (let cx = 2; cx <= 6; cx++) for (let cz = -3; cz <= 1; cz++) world.biomes.set(`${cx},${cz}`, "minecraft:basalt_deltas");
    let east = 0;
    // the delta: chunks 2-6 by -3-1 (x 32-111, z -48-31); how far into it the walk got
    const watch = setInterval(() => {
      if (world.player.z >= -48 && world.player.z < 32) east = Math.max(east, world.player.x);
    }, 20);
    const seen: string[] = [];
    const job = rt.jobs.start("find_warped_forest", "test", (ctx) => netherSearch(rt, Object.create(ctx, { log: { value: (m: string) => (seen.push(m), ctx.log(m)) } }) as typeof ctx, { target: "warped_forest", maxSeconds: 8 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(watch);
    const log = seen.join("\n");
    assert.match(log, /a new search for a warped forest from 0 64 0: first east/, log);
    assert.match(log, /heading west, out of the basalt_deltas, back toward [0-9] 64 -?\d+/, log);
    assert.ok(east < 40, `not on into the delta: ${east}\n${log}`);
    // out of it, a way that does not lead back in
    assert.match(log, /out of the basalt_deltas[^\n]*\n(?:.*\n)*?heading (north|south|north-west|south-west|west), away from where it has looked/, log);
    assert.equal(log.match(/heading (east|north-east|south-east)/g)?.length, 1, log);
    const state = rt.kv.get<{ basalt?: unknown[] }>(await rt.world(), "nether_search.warped_forest");
    assert.ok(state?.basalt?.length, JSON.stringify(state));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand holds a pocket where its tunnel to the stand stopped under the floor", async () => {
  // R2 12-19 20:28: the tunnel stopped 5 under the cage, it walked on over the floor among the blazes and burned
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    // lava across the way under the floor
    for (let z = -3; z <= 3; z++) for (let y = 54; y <= 61; y++) world.set({ x: 7, y, z }, "minecraft:lava");
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    let onFloor = false;
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 2 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      onFloor ||= world.player.y >= 63 && world.player.x > 4;
    }
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /tunnel stopped/, log);
    assert.match(log, /the tunnel stopped under the floor with 3 blazes about: a pocket here at \d+ 5\d -?\d/, log);
    assert.ok(!onFloor, `walked on over the floor toward the cage\n${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand holds a pocket among blazes rather than walk to a spawner found far off", async () => {
  // R2 12-20 01:28: by a second spawner, back toward the first 60 blocks off under fire, burned
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 106; x++) for (let z = -4; z <= 4; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y === 63 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 100, y: 64, z: 0, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    world.player = { ...world.player, x: 20.5, y: 64, z: 0.5 };
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 26.5 + i, y: 67, z: 2.5, health: 200 });
    let maxX = 0;
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 1 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      maxX = Math.max(maxX, world.player.x);
    }
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /3 blazes within 16 blocks and the spawner found before 80 blocks off at 100 64 0: not walking there under their fire/, log);
    assert.doesNotMatch(log, /going back to the spawner found at/, log);
    assert.ok(maxX < 30, `walked toward the far spawner (x ${maxX})\n${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand walls its tunnel through an open gap under the floor", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    // an open gap two blocks wide across the way under the floor (164 58 -155: 24 stops in the practice runs)
    for (let x = 5; x <= 6; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 61; y++) world.blocks.delete(`${x},${y},${z}`);
    // a cave floor under the gap, not a drop to the lava sea (OPEN_DEEP)
    for (let x = 5; x <= 6; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 53, z }, "minecraft:netherrack");
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 64, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /open space at 5 5\d 0: walling the tunnel through it \(\d blocks\)/, log);
    assert.doesNotMatch(log, /tunnel stopped/, log);
    assert.match(log, /came up into the stand at 1[26] 6[34] -?[01] by the tunnel/, log);
    const level = Number(/under the floor \(y (\d+)\)/.exec(log)![1]);
    assert.match(world.blocks.get(`5,${level - 1},0`) ?? "", /netherrack/, "a floor across the gap");
    assert.match(world.blocks.get(`5,${level + 2},0`) ?? "", /netherrack/, "and a roof over it");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand does not step on a tunnel floor the server refused over open space", async () => {
  // E2 12-31 22:35 and 01-01 00:03: "walling the tunnel through it" over open space, the floor the client showed was
  // not there, and the player fell from y 55 into the lava sea at y 31
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    for (let x = 5; x <= 6; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 61; y++) world.blocks.delete(`${x},${y},${z}`);
    // a cave floor under the gap, not a drop to the lava sea (OPEN_DEEP)
    for (let x = 5; x <= 6; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 53, z }, "minecraft:netherrack");
    for (let x = 5; x <= 6; x++) for (let y = 50; y <= 61; y++) world.refusedRemote.add(`${x},${y},0`);
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 64, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    let overGap = false;
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 2 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const p = world.player;
      overGap ||= Math.floor(p.x) >= 5 && Math.floor(p.x) <= 6 && p.y < 62 && !world.blocks.get(`${Math.floor(p.x)},${Math.floor(p.y) - 1},${Math.floor(p.z)}`);
    }
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /tunnel stopped at open space at [56] 5\d 0 \(could not wall/, log);
    assert.ok(!overGap, `stood over the open gap with no floor\n${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand puts back a tunnel floor that fell when the cell over it was dug", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    // gravel under the tunnel at x 6 drops into a cave when the cell over it is dug (D1 01:35, D2 05:10 fell 20 blocks)
    const call = world.call.bind(world);
    let dropped = 0;
    world.call = (async (method: string, params?: Record<string, unknown>) => {
      const r = await call(method, params);
      if (method === "interact.breakBlock" && Number(params?.x) === 6 && Number(params?.z) === 0 && Number(params?.y) <= 60 && !dropped) {
        dropped = Math.floor(Number(params!.y));
        for (let y = 54; y < dropped; y++) world.blocks.delete(`6,${y},0`);
      }
      return r;
    }) as typeof world.call;
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    const level = Number(/under the floor \(y (\d+)\)/.exec(log)![1]);
    assert.ok(dropped, "the floor fell");
    assert.match(world.blocks.get(`6,${level - 1},0`) ?? "", /netherrack/, "a floor put back under the step");
    assert.match(log, /came up into the stand at 1[26] 6[34] -?[01] by the tunnel/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand puts back a tunnel floor that falls a moment after the cell over it was dug", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    // gravel under the tunnel at x 6 drops into a cave when the cell over it is dug (D1 01:35, D2 05:10 fell 20 blocks)
    const call = world.call.bind(world);
    let dropped = 0;
    world.call = (async (method: string, params?: Record<string, unknown>) => {
      const r = await call(method, params);
      if (method === "interact.breakBlock" && Number(params?.x) === 6 && Number(params?.z) === 0 && Number(params?.y) <= 60 && !dropped) {
        dropped = Math.floor(Number(params!.y));
        // floating gravel falls a couple of ticks after the update, not at once (D1 12-18 08:45 at 228 51 -165)
        setTimeout(() => { for (let y = 54; y < dropped; y++) world.blocks.delete(`6,${y},0`); }, 150);
      }
      return r;
    }) as typeof world.call;
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    const level = Number(/under the floor \(y (\d+)\)/.exec(log)![1]);
    assert.ok(dropped, "the floor fell");
    assert.match(world.blocks.get(`6,${level - 1},0`) ?? "", /netherrack/, "a floor put back under the step");
    assert.match(log, /came up into the stand at 1[26] 6[34] -?[01] by the tunnel/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand waits for the fall down its shaft before it judges the step down", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    // the step down the shaft ends mid-fall, 1.4 over the floor of the tunnel, and lands 0.3 s later
    // (D1-D4 12-17/18: "the step to 199 57 -164 ended at 199.5 59.2 -163.5", tunnel stopped getting down)
    const call = world.call.bind(world);
    let fell = false;
    world.call = (async (method: string, params?: Record<string, unknown>) => {
      const r = await call(method, params);
      if (method === "nav.pathTo" && !fell && Number(params?.y) <= 59) {
        fell = true;
        const y = Math.floor(Number(params!.y));
        world.player.y = y + 1.4;
        setTimeout(() => (world.player.y = y), 300);
      }
      return r;
    }) as typeof world.call;
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.ok(fell, "the step down was taken");
    assert.doesNotMatch(log, /tunnel stopped getting down/, log);
    assert.match(log, /came up into the stand at 1[26] 6[34] -?[01] by the tunnel/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand waits under the floor while a wither skeleton stands by its stand", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    let placed = false;
    let left = false;
    for (let i = 0; i < 900 && rt.jobs.get(job.id)!.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const log = rt.jobs.get(job.id)!.log.join("\n");
      if (!placed && /tunnelling to the stand/.test(log)) {
        const stand = /tunnelling to the stand at (-?\d+) (-?\d+) (-?\d+)/.exec(log)!;
        world.mobs.push({ uuid: "ws", type: "minecraft:wither_skeleton", x: Number(stand[1]) + 1.5, y: Number(stand[2]), z: Number(stand[3]) + 0.5, health: 200 });
        placed = true;
      }
      if (placed && !left && /waiting under the floor until it goes/.test(log)) {
        assert.doesNotMatch(log, /came up into the stand/, log);
        await new Promise((r) => setTimeout(r, 1500));
        world.mobs = world.mobs.filter((m) => m.uuid !== "ws");
        left = true;
      }
    }
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /a wither skeleton by the stand at .*: waiting under the floor until it goes/, log);
    assert.match(log, /came up into the stand at 1[26] 6[34] -?[01] by the tunnel/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand steps along its tunnel by itself where the walker stops short", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    // the walker finds no way into the tunnel's cells (it stopped at their edge in the game)
    for (let x = 1; x <= 11; x++) for (const y of [58, 59]) world.unreachable.add(`${x},${y},0`);
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /tunnelling to the stand/, log);
    assert.doesNotMatch(log, /tunnel stopped/, log);
    assert.match(log, /came up into the stand at 1[26] 6[34] -?[01] by the tunnel/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand starts its tunnel beside a gap under its feet", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    // an open gap between the pillars right under the player, at the tunnel's floor
    for (const y of [55, 56, 57]) world.blocks.delete(`0,${y},0`);
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.doesNotMatch(log, /no floor at/, log);
    assert.match(log, /came up into the stand at 1[26] 6[34] -?[01] by the tunnel/, log);
    assert.equal(world.blocks.get("1,59,0"), undefined, "the shaft went down beside the gap");
    assert.match(world.blocks.get("1,60,0") ?? "", /netherrack/, "and was shut over the head");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand tunnels higher where an open room lies under it at the usual level", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    // an open room under the player and every column beside it, up to y 58
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) for (let y = 54; y <= 58; y++) world.blocks.delete(`${x},${y},${z}`);
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /the tunnel at y 60 instead/, log);
    assert.doesNotMatch(log, /tunnel stopped/, log);
    assert.match(log, /came up into the stand at 1[26] 6[34] -?[01] by the tunnel/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand tunnels up to its stand from under the floor right by the cage", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 20; x++) for (let z = -3; z <= 3; z++) for (let y = 50; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    // a small room under the floor at the tunnel's level, a block from the cage's column, roofed over
    for (const x of [14, 15, 16]) for (const z of [-1, 0, 1]) for (const y of [58, 59]) world.blocks.delete(`${x},${y},${z}`);
    world.player.x = 15.5;
    world.player.y = 58;
    world.player.z = 0.5;
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /tunnelling to the stand/, log);
    assert.match(log, /came up into the stand at 1[26] 6[34] -?[01] by the tunnel/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand goes on along a tunnel it dug before", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    // the tunnel of an earlier try, five blocks under the stand
    for (let x = 3; x <= 6; x++) for (const y of [58, 59]) world.blocks.delete(`${x},${y},0`);
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /under the floor \(y 58\)/, log);
    assert.doesNotMatch(log, /tunnel stopped/, log);
    assert.match(log, /came up into the stand at 1[26] 6[34] -?[01] by the tunnel/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand tunnels up from deep under the spawner it found before, not by its bearing", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 42; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    // a cave deep under the fortress, where the player stands, 18 under the cage
    for (let x = 4; x <= 10; x++) for (let z = -1; z <= 1; z++) for (let y = 46; y <= 49; y++) world.blocks.delete(`${x},${y},${z}`);
    world.player.x = 7.5;
    world.player.y = 46;
    world.player.z = 0.5;
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 14, y: 64, z: 0, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.doesNotMatch(log, /at bearing/, log);
    assert.match(log, /tunnelling to the stand/, log);
    assert.match(log, /came up into the stand at 1[26] 6[34] -?[01] by the tunnel/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand digs up from the open under the fortress before it tunnels to its stand", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 50; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    // the open under the corridor, where the player stands
    for (let x = -3; x <= 1; x++) for (let z = -1; z <= 1; z++) for (let y = 52; y <= 55; y++) world.blocks.delete(`${x},${y},${z}`);
    world.player.x = 0.5;
    world.player.y = 52;
    world.player.z = 0.5;
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    const level = Number(/under the floor \(y (\d+)\)/.exec(log)?.[1]);
    assert.ok(level === 58 || level === 59, log);
    assert.equal(world.blocks.get(`0,${level},0`), undefined, "dug up to the tunnel's level");
    assert.equal(world.blocks.get(`0,${level + 1},0`), undefined, "and the head room over it");
    assert.match(log, /came up into the stand at 1[26] 6[34] -?[01] by the tunnel/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("travel away from a crowded blaze spawner is not stopped by the crowd", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let i = 0; i < 10; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 2.5 + (i % 5), y: 66, z: 2.5 + Math.floor(i / 5), health: 20 });
    world.navFail = "moving";
    const run = (opts: { awayFrom?: { x: number; y: number; z: number } }, x = -60) => rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x, y: 64, z: 0 }, { reach: 4, ...opts }));
    const into = run({}, 60);
    for (let i = 0; i < 60 && rt.jobs.get(into.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(String(rt.jobs.get(into.id)!.result ?? ""), /do not walk on into them/);
    const away = run({ awayFrom: { x: 4, y: 64, z: 3 } });
    await new Promise((r) => setTimeout(r, 2500));
    const job = rt.jobs.get(away.id)!;
    assert.equal(job.state, "running", String(job.result ?? ""));
    // a walk whose end lies away from the crowd goes on without awayFrom (a3-pearls-drill@PA3: stopped at the spawner)
    await h.rt.jobs.cancel().catch(() => undefined);
    const off = run({});
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(rt.jobs.get(off.id)!.state, "running", String(rt.jobs.get(off.id)!.result ?? ""));
    // and so does one out from the middle of the crowd, whichever way
    await h.rt.jobs.cancel().catch(() => undefined);
    world.player = { ...world.player, x: 4.5, z: 3 };
    const out = run({}, 60);
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(rt.jobs.get(out.id)!.state, "running", String(rt.jobs.get(out.id)!.result ?? ""));
    world.player = { ...world.player, x: 0.5, z: 0.5 };
    // nor by blaze fire at low health
    await h.rt.jobs.cancel().catch(() => undefined);
    world.player = { ...world.player, health: 9 };
    const hurt = run({ awayFrom: { x: 4, y: 64, z: 3 } });
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(rt.jobs.get(hurt.id)!.state, "running", String(rt.jobs.get(hurt.id)!.result ?? ""));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand digs away under the floor from a crowd of blazes at the spawner, else holds a pocket", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = 40; x <= 106; x++) for (let z = -4; z <= 4; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y === 63 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 100, y: 64, z: 0 }, "minecraft:spawner");
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 100, y: 64, z: 0, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    world.player = { ...world.player, x: 92.5, y: 64, z: 0.5 };
    for (let i = 0; i < 14; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 96.5 + (i % 7), y: 67, z: 2.5 + Math.floor(i / 7), health: 200 });
    // the shield is up against their fire as the digging begins, and drops a moment later
    world.reflex = "survival_shield";
    setTimeout(() => (world.reflex = null), 600);
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, thinOutSeconds: 1, maxSeconds: 1, minHealth: 4 }));
    let far = false;
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      far ||= world.player.x < 60 && world.player.y < 63;
    }
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /14 blazes within 16 blocks of the spawner: not on in to the stand, nor out under their fire/, log);
    assert.match(log, /tunnelling away from the spawner at 56 64 0 under the floor/, log);
    assert.match(log, /dug away under the floor to 56 59 0/, log);
    assert.match(log, /shut the shaft over my head at 92 61 0/, log);
    assert.match(log, /seen from under the floor: 14/, log);
    assert.match(log, /back to the stand by the tunnel/, log);
    assert.ok(far, "it was under the floor, 40 blocks off");
    assert.doesNotMatch(log, /a pocket where I stand/, log);
    // lava under the floor: no tunnel, a pocket where it stands
    await h.rt.jobs.cancel().catch(() => undefined);
    for (let x = 80; x <= 99; x++) for (let z = -4; z <= 4; z++) for (let y = 56; y <= 62; y++) world.set({ x, y, z }, "minecraft:lava");
    world.player = { ...world.player, x: 92.5, y: 64, z: 0.5 };
    const again = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, thinOutSeconds: 1, maxSeconds: 1, minHealth: 4 }));
    for (let i = 0; i < 600 && rt.jobs.get(again.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log2 = rt.jobs.get(again.id)!.log.join("\n");
    assert.match(log2, /no tunnel away[\s\S]*a pocket where I stand/, log2);
    assert.doesNotMatch(log2, /back to the stand by the tunnel/, log2);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("leave_spawner tunnels away under the floor from the blazes by the spawner", async () => {
  // R2 12-19 14:02: the stage after the rods began by the spawner with 13 blazes about; it crafted there and burned
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = 40; x <= 106; x++) for (let z = -4; z <= 4; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y === 63 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 100, y: 64, z: 0 }, "minecraft:spawner");
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 100, y: 64, z: 0, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    world.player = { ...world.player, x: 98.5, y: 64, z: 0.5 };
    for (let i = 0; i < 6; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 100.5 + (i % 3), y: 67, z: 2.5, health: 200 });
    const job = rt.jobs.start("leave_spawner", "test", (ctx) => leaveSpawner(rt, ctx, { waitSeconds: 1 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.equal(j.state, "done", `${j.result}\n${log}`);
    assert.match(log, /6 blazes within 16 blocks: away from 100 64 0 under the floor/, log);
    assert.match(String(j.result), /away under the floor at \d+ 59 -?\d, \d+ blocks from the spawner/, String(j.result));
    assert.ok(world.player.x < 70, `${world.player.x}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("leave_spawner tunnels another way when the way straight off has lava under the floor", async () => {
  // D1, E1, E2 12-19 14:45-14:56: the way straight away from the spawner was open under the floor every time
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    const rock = (x: number, z: number) => { for (let y = 50; y <= 63; y++) world.set({ x, y, z }, y === 63 ? "minecraft:nether_bricks" : "minecraft:netherrack"); };
    for (let x = 40; x <= 106; x++) for (let z = -4; z <= 4; z++) rock(x, z);
    for (let x = 94; x <= 102; x++) for (let z = 5; z <= 60; z++) rock(x, z);
    for (let x = 40; x <= 95; x++) for (let z = -4; z <= 4; z++) for (let y = 50; y <= 62; y++) world.set({ x, y, z }, "minecraft:lava");
    world.set({ x: 100, y: 64, z: 0 }, "minecraft:spawner");
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 100, y: 64, z: 0, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    world.player = { ...world.player, x: 98.5, y: 64, z: 0.5 };
    for (let i = 0; i < 6; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 100.5 + (i % 3), y: 67, z: -2.5, health: 200 });
    const job = rt.jobs.start("leave_spawner", "test", (ctx) => leaveSpawner(rt, ctx, { waitSeconds: 1 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.equal(j.state, "done", `${j.result}\n${log}`);
    assert.match(log, /no tunnel away/, log);
    assert.ok(world.player.z > 20, `${world.player.x} ${world.player.y} ${world.player.z}\n${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand digs away from a crowd under the rooms below, where there is rock all along", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = 40; x <= 106; x++) for (let z = -4; z <= 4; z++) for (let y = 50; y <= 63; y++) world.set({ x, y, z }, y === 63 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    // a room under the floor on the way out, y 58 to 60
    for (let x = 80; x <= 91; x++) for (let z = -2; z <= 2; z++) for (let y = 58; y <= 60; y++) world.blocks.delete(`${x},${y},${z}`);
    world.set({ x: 100, y: 64, z: 0 }, "minecraft:spawner");
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 100, y: 64, z: 0, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    world.player = { ...world.player, x: 92.5, y: 64, z: 0.5 };
    for (let i = 0; i < 14; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 96.5 + (i % 7), y: 67, z: 2.5 + Math.floor(i / 7), health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, thinOutSeconds: 1, maxSeconds: 1, minHealth: 4 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /rock all along at y 56, not 59: the tunnel goes there/, log);
    assert.match(log, /dug away under the floor to 56 56 0/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand walls a drop beside its tunnel before it steps on", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = 40; x <= 106; x++) for (let z = -4; z <= 4; z++) for (let y = 50; y <= 63; y++) world.set({ x, y, z }, y === 63 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    // a deep hole right beside the way out at the tunnel's level
    for (let x = 84; x <= 87; x++) for (let y = 50; y <= 61; y++) world.blocks.delete(`${x},${y},1`);
    world.set({ x: 100, y: 64, z: 0 }, "minecraft:spawner");
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 100, y: 64, z: 0, at: Date.now() });
    world.give("minecraft:netherrack", 64, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    world.player = { ...world.player, x: 92.5, y: 64, z: 0.5 };
    for (let i = 0; i < 14; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 96.5 + (i % 7), y: 67, z: 2.5 + Math.floor(i / 7), health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, thinOutSeconds: 1, maxSeconds: 1, minHealth: 4 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /dug away under the floor to 56 59 0/, log);
    for (let x = 84; x <= 87; x++) assert.match(world.blocks.get(`${x},59,1`) ?? "", /netherrack/, `walled at ${x} 59 1`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand waits far off a crowded spawner under the floor where there is rock", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 106; x++) for (let z = -4; z <= 4; z++) for (let y = 52; y <= 63; y++) world.set({ x, y, z }, y === 63 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 100, y: 64, z: 0 }, "minecraft:spawner");
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 100, y: 64, z: 0, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 8; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 96.5 + i, y: 67, z: 2.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, thinOutSeconds: 20, maxSeconds: 1 }));
    let under = false;
    for (let i = 0; i < 900 && rt.jobs.get(job.id)!.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      if (!under && rt.jobs.get(job.id)!.log.some((l) => /waiting 56 blocks off/.test(l))) {
        under = world.player.y < 63;
        world.mobs = world.mobs.slice(0, 2);
      }
    }
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /waiting under the floor at -?\d+ 59 -?\d+[\s\S]*waiting 56 blocks off/, log);
    assert.match(log, /on toward the spawner under the floor, to 8\d 59 -?[01]/, log);
    assert.match(log, /came up into the stand at 9\d 6[34] -?[01] by the tunnel/, log);
    assert.ok(under, `under the floor while it waited${"\n"}${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand gives up each thin-out spot whose walk gets no nearer, instead of walking on at it", async () => {
  // E4 (01-02 00:20-00:33): 13 minutes at 10-15 m from two thin-out spots, the 600 s job at 1025 s
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 106; x++) for (let z = -4; z <= 4; z++) for (let y = 52; y <= 63; y++) world.set({ x, y, z }, y === 63 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 100, y: 64, z: 0 }, "minecraft:spawner");
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 100, y: 64, z: 0, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 8; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 96.5 + i, y: 67, z: 2.5, health: 200 });
    // every walk "arrives" where it stands: a walker stuck on a fortress ledge
    world.navFail = () => "reached";
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, thinOutSeconds: 1, thinStallSeconds: 1, maxSeconds: 1 }));
    let log = "";
    for (let i = 0; i < 400 && !/no way off the spawner for its blazes to thin out/.test(log); i++) {
      await new Promise((r) => setTimeout(r, 50));
      log = rt.jobs.get(job.id)!.log.join("\n");
    }
    assert.match(log, /could not stop 56 blocks off the spawner: got no nearer to/, log);
    assert.match(log, /no way off the spawner for its blazes to thin out: on in without it/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand waits in its shaft when the floor under its spot is open and the next column's is not", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 106; x++) for (let z = -4; z <= 4; z++) for (let y = 52; y <= 63; y++) world.set({ x, y, z }, y === 63 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    // a gap under the corridor along z 0 where it waits (the brick pillars of 159 -155)
    for (let x = 30; x <= 60; x++) for (let y = 55; y <= 58; y++) world.blocks.delete(`${x},${y},0`);
    world.set({ x: 100, y: 64, z: 0 }, "minecraft:spawner");
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 100, y: 64, z: 0, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 8; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 96.5 + i, y: 67, z: 2.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, thinOutSeconds: 1, maxSeconds: 1 }));
    for (let i = 0; i < 900 && rt.jobs.get(job.id)!.state === "running" && !rt.jobs.get(job.id)!.log.some((l) => /waiting 56 blocks off/.test(l)); i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /dug away under the floor to -?\d+ 59 -?1\b/, log);
    assert.match(log, /waiting under the floor at -?\d+ 59 /, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand waits far off a crowded spawner for its blazes to despawn", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -3; x <= 106; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 100, y: 64, z: 0 }, "minecraft:spawner");
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 100, y: 64, z: 0, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    for (let i = 0; i < 8; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 96.5 + i, y: 67, z: 2.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, thinOutSeconds: 20, maxSeconds: 2 }));
    let gone = false;
    for (let i = 0; i < 900 && rt.jobs.get(job.id)!.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      if (!gone && rt.jobs.get(job.id)!.log.some((l) => /waiting 56 blocks off/.test(l))) {
        assert.ok(world.player.x < 50, `stopped well short of the spawner (x ${world.player.x})`);
        world.mobs = world.mobs.slice(0, 2);
        gone = true;
      }
    }
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /8 blazes about the spawner at 100 64 0: waiting 56 blocks off/, log);
    assert.match(log, /blazes about the spawner seen from 56 blocks off: 8 → 2/, log);
    // started 40 blocks off it (walked close first), it backs out to wait
    await h.rt.jobs.cancel().catch(() => undefined);
    world.player = { ...world.player, x: 60.5, y: 64, z: 0.5 };
    for (let i = 0; i < 8; i++) world.mobs.push({ uuid: `bb${i}`, type: "minecraft:blaze", x: 96.5 + i, y: 67, z: 2.5, health: 200 });
    const again = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, thinOutSeconds: 1, maxSeconds: 1 }));
    let backed = false;
    for (let i = 0; i < 600 && rt.jobs.get(again.id)!.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      if (rt.jobs.get(again.id)!.log.some((l) => /waiting 56 blocks off/.test(l))) backed ||= world.player.x < 50;
    }
    assert.ok(backed, rt.jobs.get(again.id)!.log.join("\n"));
    // a full list of nearer monsters hides the blazes: it waits all the same
    await h.rt.jobs.cancel().catch(() => undefined);
    world.mobs = world.mobs.filter((m) => !/blaze$/.test(m.type));
    world.player = { ...world.player, x: -60.5, y: 64, z: 0.5 };
    for (let i = 0; i < 70; i++) world.mobs.push({ uuid: `zp${i}`, type: "minecraft:zombified_piglin", x: 30.5 + (i % 10), y: 64, z: 20.5 + Math.floor(i / 10), health: 20 });
    for (let i = 0; i < 8; i++) world.mobs.push({ uuid: `bc${i}`, type: "minecraft:blaze", x: 100.5 + i, y: 67, z: 2.5, health: 200 });
    const third = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, thinOutSeconds: 1, maxSeconds: 1 }));
    for (let i = 0; i < 600 && rt.jobs.get(third.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log3 = rt.jobs.get(third.id)!.log.join("\n");
    assert.match(log3, /monsters hide the rest.*waiting 56 blocks off/, log3);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand heads for a spawner out of sight by its bearing, then remembers it", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -3; x <= 66; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 60, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 4 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.match(log, /a spawner at bearing -90 degrees: walking 16 blocks toward it/, log);
    assert.match(log, /spawner in sight at 60 64 0/, log);
    assert.match(log, /spawner at 60 64 0; stand at 5[78] 6[34] -?[01] facing it/, log);
    assert.ok(world.player.x > 50, `went east to it (x ${world.player.x})`);
    // the next job, started away from it, goes straight back
    await h.rt.jobs.cancel().catch(() => undefined);
    world.player = { ...world.player, x: 0.5, y: 64, z: 0.5 };
    const again = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(again.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(rt.jobs.get(again.id)!.log.some((l) => /going back to the spawner found at 60 64 0/.test(l)), rt.jobs.get(again.id)!.log.join("\n"));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand climbs toward a spawner up on a bridge and halves a leg that has no route", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.set({ x: 60, y: 76, z: 0 }, "minecraft:spawner");
    world.unreachable.add("16,70,0");
    world.give("minecraft:netherrack", 32, 12).give("minecraft:iron_sword", 1, 0);
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /netherrack into the hotbar to climb on/, log);
    assert.match(log, /a spawner above you at bearing -90 degrees: walking 16 blocks toward it, to 16 70 0/, log);
    assert.match(log, /no way the whole leg: trying 8 blocks, to 8 70 0/, log);
    assert.ok(world.paths.some((p) => p.x === 8 && p.y === 70), "walked the half leg, up toward the bridge");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a hold that douses puts out the fire a fireball left in and round its spot", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 63, z }, "minecraft:netherrack");
    world.give("minecraft:iron_sword", 1, 0);
    world.set({ x: 1, y: 64, z: 0 }, "minecraft:fire").set({ x: 0, y: 65, z: 0 }, "minecraft:fire");
    const job = rt.jobs.start("fight", "test", (ctx) => fight(rt, ctx, { hold: true, types: ["blaze"], maxSeconds: 2, douse: true }));
    for (let i = 0; i < 200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    assert.match(j.log.join("\n"), /put out the fire at /, j.log.join("\n"));
    assert.match(String(j.result), /put out fire 1 time/);
    assert.ok(!world.blocks.has("1,64,0") && !world.blocks.has("0,65,0"), "both fires are out");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("the bow reaches a crystal high over a near pillar top with a steep shot", () => {
  const deg = bowElevation(9, 24.5);
  assert.ok(deg !== undefined && deg > 60 && deg < 85, String(deg));
  assert.equal(bowElevation(200, 0), undefined, "still out of range far off");
});

test("travel from the End's arrival platform lays a bridge over the void to the island and walks on", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_end";
    world.followY = true;
    for (let x = 98; x <= 102; x++) for (let z = -2; z <= 2; z++) world.set({ x, y: 48, z }, "minecraft:obsidian");
    for (let x = 60; x <= 92; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 48, z }, "minecraft:end_stone");
    world.give("minecraft:cobblestone", 64, 4);
    world.player.x = 100.5;
    world.player.y = 49;
    world.player.z = 0.5;
    // Void between: no path off the platform or the bridge, but a step onto the next block.
    world.noPath = (p, t) => p.x > 93 && Math.hypot(t.x - p.x, t.z - p.z) > 2;
    const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 70, y: 49, z: 0 }, { reach: 2 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.equal(j.state, "done", `${String(j.result)}\n${log}`);
    assert.match(log, /bridged 5 blocks from the End platform: island ground at 92 48 0/, log);
    for (let x = 93; x <= 97; x++) assert.equal(world.blocks.get(`${x},48,0`), "minecraft:cobblestone", `bridge at ${x}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("shoot_crystals walks in from the pillar of a crystal it cannot hit from here, and shoots it from there", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_end";
    world.give("minecraft:bow", 1, 0).give("minecraft:arrow", 20, 9);
    world.player.x = -30.5;
    world.player.z = 0.5;
    // Behind its pillar from here (no cage): an arrow gets to it only from within 30 blocks.
    world.mobs.push({ uuid: "c1", type: "minecraft:end_crystal", kind: "object", x: 42.5, y: 90, z: 0.5, health: 1 });
    world.caged.add("c1");
    const seen = setInterval(() => {
      if (Math.hypot(world.player.x - 42.5, world.player.z - 0.5) < 30) world.caged.delete("c1");
    }, 5);
    const job = rt.jobs.start("shoot_crystals", "test", (ctx) => shootCrystals(rt, ctx, { maxSeconds: 60 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(seen);
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.match(log, /walking to 21 0 for the crystal at 43 90 1/, log);
    assert.match(String(j.result), /no crystal left in sight: 1 crystal destroyed/, `${String(j.result)}\n${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a sheep hunt with a full inventory throws flowers and odds and ends away first and picks the wool up", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.give("minecraft:diamond_sword", 1, 0);
    // B1 (12-28): 36 slots taken, mutton among them, flowers and Nether odds and ends in the rest.
    world.give("minecraft:mutton", 8, 1);
    const odds = ["rose_bush", "peony", "warped_roots", "shroomlight", "nether_brick_fence", "warped_wart_block", "egg", "raw_copper"];
    for (let slot = 2; slot < 36; slot++) world.give(slot - 2 < odds.length ? `minecraft:${odds[slot - 2]}` : "minecraft:arrow", slot - 2 < odds.length ? 2 : 64, slot);
    world.mobs.push({ uuid: "s1", type: "minecraft:sheep", x: 3.5, y: 64, z: 2.5, health: 8, kind: "passive", drop: "minecraft:white_wool" });
    const job = rt.jobs.start("fight", "test", (ctx) => fight(rt, ctx, { types: ["sheep"], radius: 12, maxSeconds: 20 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.equal(world.count("minecraft:white_wool"), 1, log);
    assert.match(log, /inventory full: threw away/, log);
    assert.equal(world.count("minecraft:arrow"), 26 * 64, "arrows kept");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("break_cages bridges out from the opened cage and shoots from the bridge, with no second column", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_end";
    world.followY = true;
    for (let x = 14; x <= 34; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:end_stone");
    for (let y = 64; y <= 79; y++) for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) world.set({ x: 20 + dx, y, z: dz }, "minecraft:obsidian");
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
      if (Math.abs(dx) === 2 || Math.abs(dz) === 2) for (const y of [79, 80, 81]) world.set({ x: 20 + dx, y, z: dz }, "minecraft:iron_bars");
    }
    world.give("minecraft:bow", 1, 0).give("minecraft:arrow", 10, 9).give("minecraft:cobblestone", 64, 4).give("minecraft:diamond_pickaxe", 1, 1);
    world.mobs.push({ uuid: "c1", type: "minecraft:end_crystal", kind: "object", x: 20.5, y: 80, z: 0.5, health: 1 });
    world.caged.add("c1");
    world.player.x = 30.5;
    world.player.y = 64;
    world.player.z = 0.5;
    // An arrow gets in once the bars on its line are gone.
    const open = setInterval(() => {
      if (!world.blocks.has("22,80,0")) world.caged.delete("c1");
    }, 20);
    const job = rt.jobs.start("break_cages", "test", (ctx) => breakCagedCrystals(rt, ctx, { maxSeconds: 60 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(open);
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.match(log, /caged crystal at 21 80 1 destroyed from the bridge at 28 0/, log + "\n" + String(j.result));
    for (let x = 25; x <= 28; x++) assert.equal(world.blocks.get(`${x},79,0`), "minecraft:cobblestone", `bridge at ${x}`);
    assert.equal(world.blocks.get("24,79,0"), undefined, "its first block taken off before digging down the column");
    assert.ok(!world.paths.some((p) => (p as { x: number }).x === 28 && (p as { y: number }).y < 79), "no walk to a second column's foot");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

const cageSetup = (world: ReturnType<typeof setup>["world"]) => {
  world.player.dimension = "minecraft:the_end";
  world.followY = true;
  for (let x = 14; x <= 34; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:end_stone");
  for (let y = 64; y <= 79; y++) for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) world.set({ x: 20 + dx, y, z: dz }, "minecraft:obsidian");
  for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
    if (Math.abs(dx) === 2 || Math.abs(dz) === 2) for (const y of [79, 80, 81]) world.set({ x: 20 + dx, y, z: dz }, "minecraft:iron_bars");
  }
  world.give("minecraft:bow", 1, 0).give("minecraft:arrow", 10, 9).give("minecraft:cobblestone", 64, 4).give("minecraft:diamond_pickaxe", 1, 1);
  world.mobs.push({ uuid: "c1", type: "minecraft:end_crystal", kind: "object", x: 20.5, y: 80, z: 0.5, health: 1 });
  world.caged.add("c1");
  Object.assign(world.player, { x: 30.5, y: 64, z: 0.5 });
};

test("break_cages climbs a column only once the dragon is well off", async () => {
  // E2 2027-01-01: thrown off the top of the column at a cage by the dragon's body three times, dead from the fall.
  const h = setup();
  try {
    const { world, rt } = h;
    cageSetup(world);
    world.mobs.push({ uuid: "dragon", type: "minecraft:ender_dragon", kind: "hostile", x: 30.5, y: 75, z: 12.5, health: 200 });
    let highWhileNear = 0;
    const t0 = Date.now();
    const watch = setInterval(() => {
      const d = world.mobs.find((m) => m.uuid === "dragon")!;
      if (Date.now() - t0 > 2500) Object.assign(d, { x: 150.5, z: 150.5 });
      else highWhileNear = Math.max(highWhileNear, world.player.y);
      if (!world.blocks.has("22,80,0")) world.caged.delete("c1");
    }, 20);
    const job = rt.jobs.start("break_cages", "test", (ctx) => breakCagedCrystals(rt, ctx, { maxSeconds: 60 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(watch);
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.match(log, /the dragon is \d+ blocks off: waiting before the column at \d+ -?\d+ until it is 40 or more off or by the fountain/, log);
    assert.match(log, /the dragon is (\d+ blocks off|out of sight): on with the column/, log);
    assert.ok(highWhileNear < 67, `climbed to y ${highWhileNear} with the dragon near`);
    assert.match(log, /caged crystal at 21 80 1 destroyed/, log + "\n" + String(j.result));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

/** Jumps in the fake world: up 1.05 into the air; a block put under the feet then is stood on. Returns the top y seen. */
const cageJumps = (world: ReturnType<typeof setup>["world"]) => {
  const seen = { topY: 0 };
  let base = 0;
  const call = world.call.bind(world);
  world.call = (async (method: string, params: Record<string, unknown> = {}) => {
    const p = world.player as typeof world.player & { onGround?: boolean };
    if (method === "control.setInput" && params.jump === true && p.onGround !== false) {
      base = Math.floor(p.y);
      Object.assign(p, { y: base + 1.05, onGround: false });
    }
    const r = await call(method, params);
    if (method === "interact.placeAt" && (r as { placed?: boolean }).placed === true && Number(params.y) === Math.floor(p.y) - 1 && p.onGround === false) {
      Object.assign(p, { y: Number(params.y) + 1, onGround: true });
    }
    // Let go in the air with no block put: back down where the jump began.
    if (method === "control.setInput" && params.jump === false && p.onGround === false) Object.assign(p, { y: base, onGround: true });
    seen.topY = Math.max(seen.topY, p.y);
    if (!world.blocks.has("22,80,0")) world.caged.delete("c1");
    return r;
  }) as typeof world.call;
  return seen;
};

test("break_cages climbs by hand when the walker's hop up the column finds no path", async () => {
  // E2 2027-01-01 05:43: every hop from the ground at -34 27 ended at once, the job gave up on the last cage, and the
  // model then rose three blocks by hand on the same spot.
  const h = setup();
  try {
    const { world, rt } = h;
    cageSetup(world);
    world.noPathUp = true; // the walker finds no path up, pillar or not
    const seen = cageJumps(world);
    const job = rt.jobs.start("break_cages", "test", (ctx) => breakCagedCrystals(rt, ctx, { maxSeconds: 60 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.match(log, /the walker's hop up the column at \d+ -?\d+ got no higher \(no path\): jumping and putting cobblestone under the feet/, log);
    assert.ok(seen.topY >= 80, `got up to y ${seen.topY}:\n${log}\n${String(j.result)}`);
    assert.doesNotMatch(String(j.result), /gave up on the rest/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("break_cages climbs by hand on stone bricks from the main inventory when it has no block the walker pillars with", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    cageSetup(world);
    world.slots.delete(4); // no cobblestone
    world.give("minecraft:stone_bricks", 64, 20);
    const seen = cageJumps(world);
    const job = rt.jobs.start("break_cages", "test", (ctx) => breakCagedCrystals(rt, ctx, { maxSeconds: 60 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.match(log, /got no higher \(no pillar blocks for the walker\): jumping and putting stone_bricks under the feet/, log + "\n" + String(j.result));
    assert.ok(seen.topY >= 80, `got up to y ${seen.topY}:\n${log}\n${String(j.result)}`);
    assert.ok([...world.slots.entries()].some(([slot, st]) => slot < 9 && st.id === "minecraft:stone_bricks"), "stone bricks brought to the hotbar");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("break_cages goes a block aside of the columns and the bridge an earlier try left, and says why each way is out", async () => {
  // E2 2027-01-01 06:16-06:18: "no line out from the pillar of -12 80 -39" in a second, two jobs in a row, after four
  // earlier jobs at that cage left their columns and bridges on the straight lines.
  const h = setup();
  try {
    const { world, rt } = h;
    cageSetup(world);
    for (let y = 64; y <= 79; y++) for (const x of [23, 28]) world.set({ x, y, z: 0 }, "minecraft:cobblestone");
    for (let x = 24; x <= 27; x++) world.set({ x, y: 79, z: 0 }, "minecraft:cobblestone");
    const watch = setInterval(() => {
      if (!world.blocks.has("22,80,0")) world.caged.delete("c1");
    }, 20);
    const job = rt.jobs.start("break_cages", "test", (ctx) => breakCagedCrystals(rt, ctx, { maxSeconds: 60 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(watch);
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.doesNotMatch(log, /no line out from the pillar/, log);
    assert.match(log, /the line east from the pillar of 21 80 1 goes by 23 1 and 28 1 \(the straight one: the near column 23 0: cobblestone left at y 79 by an earlier try\)/, log);
    assert.match(log, /caged crystal at 21 80 1 destroyed/, log + "\n" + String(j.result));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("break_cages logs why each of the four ways from a pillar is out", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    cageSetup(world);
    // A layer left by earlier tries over every column out from the pillar (all but the pillar and its cage).
    for (let x = 8; x <= 32; x++) for (let z = -12; z <= 12; z++) if (Math.abs(x - 20) > 2 || Math.abs(z) > 2) world.set({ x, y: 79, z }, "minecraft:cobblestone");
    const job = rt.jobs.start("break_cages", "test", (ctx) => breakCagedCrystals(rt, ctx, { maxSeconds: 10 }));
    for (let i = 0; i < 200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    for (const way of ["east", "west", "north", "south"]) assert.match(log, new RegExp(`no line ${way} from the pillar of 21 80 1: the near column -?\\d+ -?\\d+: cobblestone left at y 79 by an earlier try`), log);
    assert.match(log, /no line out from the pillar of 21 80 1 with ground under both columns/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("break_cages lays the bridge with stone bricks from the main inventory when the walker's blocks are used up", async () => {
  // E2 2027-01-01 06:14: "out of blocks for the bridge at -34 82 28" with 46 stone bricks in the pack.
  const h = setup();
  try {
    const { world, rt } = h;
    cageSetup(world);
    world.give("minecraft:stone_bricks", 64, 20);
    const call = world.call.bind(world);
    world.call = (async (method: string, params: Record<string, unknown> = {}) => {
      // The cobblestone is gone by the time the bars are open.
      if (method === "interact.breakBlock" && world.blocks.get(`${params.x},${params.y},${params.z}`)?.includes("iron_bars")) world.slots.delete(4);
      const r = await call(method, params);
      if (!world.blocks.has("22,80,0")) world.caged.delete("c1");
      return r;
    }) as typeof world.call;
    const job = rt.jobs.start("break_cages", "test", (ctx) => breakCagedCrystals(rt, ctx, { maxSeconds: 60 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.doesNotMatch(log, /out of blocks for the bridge/, log);
    const bridge = [...world.blocks.entries()].filter(([k, v]) => /^2[4-8],79,0$/.test(k) && v.includes("stone_bricks"));
    assert.ok(bridge.length >= 3, `a bridge of stone bricks at y 79: ${JSON.stringify(bridge)}\n${log}`);
    assert.match(log, /caged crystal at 21 80 1 destroyed from the bridge/, log + "\n" + String(j.result));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("break_cages keeps off a column's foot while a breath cloud is near it, and climbs once it is gone", async () => {
  // E2 2027-01-01: five deaths to the breath by the cage pillars, at the columns' feet or close by.
  const h = setup();
  try {
    const { world, rt } = h;
    cageSetup(world);
    world.mobs.push({ uuid: "cloud", type: "minecraft:area_effect_cloud", kind: "object", x: 27.5, y: 64, z: 0.5, radius: 3, health: 1 } as (typeof world.mobs)[number]);
    let highWithCloud = 0;
    let awayWithCloud = false;
    const t0 = Date.now();
    const watch = setInterval(() => {
      const cloud = world.mobs.some((m) => m.uuid === "cloud");
      if (cloud && Date.now() - t0 > 3000) world.mobs = world.mobs.filter((m) => m.uuid !== "cloud");
      else if (cloud) {
        highWithCloud = Math.max(highWithCloud, world.player.y);
        if (Math.hypot(world.player.x - 27.5, world.player.z - 0.5) >= 8) awayWithCloud = true;
      }
      if (!world.blocks.has("22,80,0")) world.caged.delete("c1");
    }, 20);
    const job = rt.jobs.start("break_cages", "test", (ctx) => breakCagedCrystals(rt, ctx, { maxSeconds: 60 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(watch);
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.match(log, /a breath cloud at 28 64 1 by the foot of the column at 23 0: waiting at -?\d+ \d+ -?\d+ until it is gone/, log);
    assert.ok(highWithCloud < 66, `climbed to y ${highWithCloud} with the cloud by the foot`);
    assert.ok(awayWithCloud, "went 8 or more from the cloud's middle while it was there");
    assert.match(log, /caged crystal at 21 80 1 destroyed/, log + "\n" + String(j.result));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("break_cages lays its bridge with stone bricks rather than netherrack, which a crystal's blast sets burning for good", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    cageSetup(world);
    world.slots.delete(4);
    world.give("minecraft:netherrack", 64, 4).give("minecraft:stone_bricks", 20, 20);
    const watch = setInterval(() => {
      if (!world.blocks.has("22,80,0")) world.caged.delete("c1");
    }, 20);
    const job = rt.jobs.start("break_cages", "test", (ctx) => breakCagedCrystals(rt, ctx, { maxSeconds: 60 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(watch);
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    const bridge = [...world.blocks.entries()].filter(([k]) => /^2[4-8],79,0$/.test(k));
    assert.ok(bridge.length >= 3 && bridge.every(([, v]) => v.includes("stone_bricks")), `a bridge of stone bricks: ${JSON.stringify(bridge)}\n${log}`);
    assert.match(log, /caged crystal at 21 80 1 destroyed from the bridge/, log + "\n" + String(j.result));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("break_cages waits on the column for the dragon to fly off before it goes out on the bridge", async () => {
  // LB1 (practice 2027-01-01 14:56): thrown off the bridge's fourth block by the dragon some 10 s after the column.
  const h = setup();
  try {
    const { world, rt } = h;
    cageSetup(world);
    let opened = 0;
    let bridgedNear = 0;
    // The dragon comes by as the cage opens (on the call itself: the fake world answers without giving timers a turn).
    const call = world.call.bind(world);
    world.call = (async (method: string, params: Record<string, unknown> = {}) => {
      const r = await call(method, params);
      if (method === "interact.breakBlock" && !opened && !world.blocks.has("22,80,0")) {
        opened = Date.now();
        world.mobs.push({ uuid: "dragon", type: "minecraft:ender_dragon", kind: "hostile", x: 30.5, y: 85, z: 12.5, health: 200 });
      }
      return r;
    }) as typeof world.call;
    const watch = setInterval(() => {
      if (!world.blocks.has("22,80,0")) {
        if (opened && Date.now() - opened > 2500) world.mobs = world.mobs.filter((m) => m.uuid !== "dragon");
        if (world.mobs.some((m) => m.uuid === "dragon") && [24, 25, 26, 27, 28].some((x) => world.blocks.has(`${x},79,0`))) bridgedNear++;
        world.caged.delete("c1");
      }
    }, 20);
    const job = rt.jobs.start("break_cages", "test", (ctx) => breakCagedCrystals(rt, ctx, { maxSeconds: 60 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(watch);
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.match(log, /the dragon is \d+ blocks off: waiting before the bridge out from 23 0 until it is 40 or more off or by the fountain/, log);
    assert.equal(bridgedNear, 0, "no bridge block while the dragon was near");
    assert.match(log, /caged crystal at 21 80 1 destroyed from the bridge/, log + "\n" + String(j.result));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("break_cages steps over the column's own cell before it climbs by hand", async () => {
  // LC1 (practice 2027-01-01 17:14): "no column under the body at -13.3 -36.5" by the column -13 -37, three times.
  const h = setup();
  try {
    const { world, rt } = h;
    cageSetup(world);
    world.noPathUp = true;
    const seen = cageJumps(world);
    // The first walker hop that finds no path leaves the feet 0.8 off the column's middle (still on it by standsOn).
    let shifted = false;
    const call = world.call.bind(world);
    world.call = (async (method: string, params: Record<string, unknown> = {}) => {
      try {
        return await call(method, params);
      } catch (err) {
        if (method === "nav.pathTo" && params.allowPillar === true && !shifted) {
          shifted = true;
          world.player.x = Math.floor(world.player.x) + 0.5 + 0.8;
        }
        throw err;
      }
    }) as typeof world.call;
    const job = rt.jobs.start("break_cages", "test", (ctx) => breakCagedCrystals(rt, ctx, { maxSeconds: 60 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.doesNotMatch(log, /no column under the body/, log);
    assert.ok(seen.topY >= 80, `got up to y ${seen.topY}:\n${log}\n${String(j.result)}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("break_cages starts with the cage tried least in earlier jobs", async () => {
  // E2 2027-01-01: each job after a death began again at the first cage in sight, the one it had been thrown off.
  const h = setup();
  try {
    const { world, rt } = h;
    cageSetup(world);
    // A second cage, in bars only, off the island (no ground for a column there).
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
      if (Math.abs(dx) === 2 || Math.abs(dz) === 2) for (const y of [84, 85, 86]) world.set({ x: -40 + dx, y, z: 30 + dz }, "minecraft:iron_bars");
    }
    world.mobs.push({ uuid: "c2", type: "minecraft:end_crystal", kind: "object", x: -39.5, y: 85, z: 30.5, health: 1 });
    rt.kv.set(await rt.world(), "end.cage_tries", { "20,80,0": 2 });
    const job = rt.jobs.start("break_cages", "test", (ctx) => breakCagedCrystals(rt, ctx, { maxSeconds: 5 }));
    for (let i = 0; i < 300 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    const second = log.indexOf("-39 85 31");
    const first = log.indexOf("21 80 1");
    assert.ok(second >= 0 && (first < 0 || second < first), `the untried cage first:\n${log}`);
    const tries = rt.kv.get<Record<string, number>>(await rt.world(), "end.cage_tries")!;
    assert.equal(tries["-40,85,30"], 1, JSON.stringify(tries));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("break_cages pillars and bridges on cobbled deepslate when it carries next to no cobblestone", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_end";
    world.followY = true;
    for (let x = 14; x <= 34; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:end_stone");
    for (let y = 64; y <= 79; y++) for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) world.set({ x: 20 + dx, y, z: dz }, "minecraft:obsidian");
    for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
      if (Math.abs(dx) === 2 || Math.abs(dz) === 2) for (const y of [79, 80, 81]) world.set({ x: 20 + dx, y, z: dz }, "minecraft:iron_bars");
    }
    world.give("minecraft:bow", 1, 0).give("minecraft:arrow", 10, 9).give("minecraft:cobbled_deepslate", 64, 4).give("minecraft:diamond_pickaxe", 1, 1);
    world.mobs.push({ uuid: "c1", type: "minecraft:end_crystal", kind: "object", x: 20.5, y: 80, z: 0.5, health: 1 });
    world.caged.add("c1");
    world.player.x = 30.5;
    world.player.y = 64;
    world.player.z = 0.5;
    const open = setInterval(() => {
      if (!world.blocks.has("22,80,0")) world.caged.delete("c1");
    }, 20);
    const job = rt.jobs.start("break_cages", "test", (ctx) => breakCagedCrystals(rt, ctx, { maxSeconds: 60 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(open);
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.match(log, /caged crystal at 21 80 1 destroyed from the bridge at 28 0/, log + "\n" + String(j.result));
    for (let x = 25; x <= 28; x++) assert.equal(world.blocks.get(`${x},79,0`), "minecraft:cobbled_deepslate", `bridge at ${x}`);
    assert.equal(world.blocks.get("24,79,0"), undefined, "its first block taken off before digging down the column");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("break_cages shoots from the bridge's end and digs down the column when the walker stops half a block off", async () => {
  for (const nudge of [-0.55, 0.45]) {
    const h = setup();
    try {
      const { world, rt } = h;
      world.player.dimension = "minecraft:the_end";
      world.followY = true;
      world.gravity = true;
      world.hitbox = true;
      // The walker stops within 0.6 of a block's centre: 0.55 toward the pillar (on the block before), or 0.45 out (over the edge of the first bridge block, as in F1 12-28 14:31).
      world.navNudge = { dx: nudge, dz: 0 };
      for (let x = 14; x <= 34; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:end_stone");
      for (let y = 64; y <= 79; y++) for (const [dx, dz] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) world.set({ x: 20 + dx, y, z: dz }, "minecraft:obsidian");
      for (let dx = -2; dx <= 2; dx++) for (let dz = -2; dz <= 2; dz++) {
        if (Math.abs(dx) === 2 || Math.abs(dz) === 2) for (const y of [79, 80, 81]) world.set({ x: 20 + dx, y, z: dz }, "minecraft:iron_bars");
      }
      world.give("minecraft:bow", 1, 0).give("minecraft:arrow", 10, 9).give("minecraft:cobblestone", 64, 4).give("minecraft:diamond_pickaxe", 1, 1);
      world.mobs.push({ uuid: "c1", type: "minecraft:end_crystal", kind: "object", x: 20.5, y: 80, z: 0.5, health: 1 });
      world.caged.add("c1");
      world.player.x = 30.5;
      world.player.y = 64;
      world.player.z = 0.5;
      // The near column, once up it (the fake walker places no pillar blocks).
      let built = false;
      const open = setInterval(() => {
        if (!built && world.player.y >= 80) {
          for (let y = 64; y <= 79; y++) world.set({ x: 23, y, z: 0 }, "minecraft:cobblestone");
          built = true;
        }
        if (!world.blocks.has("22,80,0")) world.caged.delete("c1");
      }, 5);
      const job = rt.jobs.start("break_cages", "test", (ctx) => breakCagedCrystals(rt, ctx, { maxSeconds: 60 }));
      for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
      clearInterval(open);
      const j = rt.jobs.get(job.id)!;
      const log = j.log.join("\n");
      assert.match(log, /caged crystal at 21 80 1 destroyed from the bridge at 28 0/, log + "\n" + String(j.result));
      assert.ok(world.player.y < 70, `down the column (at y ${world.player.y})`);
      assert.doesNotMatch(log, /not on the bridge|still \d+ blocks above the ground/, log);
    } finally {
      await h.rt.jobs.cancel().catch(() => undefined);
      h.rt.close();
    }
  }
});

test("a hold on the dragon steps out of its breath on the ground and holds on from there", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_end";
    world.followY = true;
    for (let x = -12; x <= 12; x++) for (let z = -12; z <= 12; z++) world.set({ x, y: 63, z }, "minecraft:end_stone");
    world.give("minecraft:diamond_sword", 1, 0);
    world.mobs.push({ uuid: "d1", type: "minecraft:ender_dragon", x: 0.5, y: 80, z: 0.5, health: 200 });
    world.mobs.push({ uuid: "b1", type: "minecraft:area_effect_cloud", kind: "object", x: 0.5, y: 64, z: 0.5, health: 1, radius: 3 });
    const job = rt.jobs.start("fight", "test", (ctx) => fight(rt, ctx, { hold: true, types: ["ender_dragon"], radius: 32, maxSeconds: 2 }));
    for (let i = 0; i < 200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    assert.match(j.log.join("\n"), /stepped out of the dragon's breath at 1 64 1 to /, j.log.join("\n"));
    assert.match(String(j.result), /stepped out of the dragon's breath 1 time/, String(j.result));
    // Past the radius it will grow to (7), not just out of it as it is (E4 2027-01-02 03:24 was hit on there).
    assert.ok(Math.hypot(world.player.x - 0.5, world.player.z - 0.5) >= 8.5, `past the cloud's full radius (${Math.hypot(world.player.x - 0.5, world.player.z - 0.5).toFixed(1)} out)`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a hold on the dragon does not stand still on one spot for long after a run out of its breath", async () => {
  // E4 (2027-01-02 03:24) and WB3 (03:57): out of a cloud, stood there, and the next fireball's cloud landed on them.
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_end";
    world.followY = true;
    for (let x = -20; x <= 20; x++) for (let z = -20; z <= 20; z++) world.set({ x, y: 63, z }, "minecraft:end_stone");
    world.give("minecraft:diamond_sword", 1, 0);
    world.mobs.push({ uuid: "d1", type: "minecraft:ender_dragon", x: 0.5, y: 90, z: 60.5, health: 200 });
    world.mobs.push({ uuid: "b1", type: "minecraft:area_effect_cloud", kind: "object", x: 0.5, y: 64, z: 0.5, health: 1, radius: 3 });
    const spots = new Set<string>();
    const call = world.call.bind(world);
    (world as unknown as { call: typeof call }).call = async (method, params = {}) => {
      if (method === "player.getState") spots.add(`${Math.round(world.player.x)},${Math.round(world.player.z)}`);
      return call(method, params);
    };
    const job = rt.jobs.start("fight", "test", (ctx) => fight(rt, ctx, { hold: true, types: ["ender_dragon"], radius: 96, maxSeconds: 8 }));
    for (let i = 0; i < 300 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    assert.match(j.log.join("\n"), /stepped out of the dragon's breath/, j.log.join("\n"));
    const hops = world.paths.length;
    assert.ok(hops >= 3, `out of the cloud, then a hop or more to the side (${hops} walks): ${[...spots].join(" ")}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a hold on the dragon leaves a pearl lying in its breath and fetches one out of it", async () => {
  for (const [inCloud, want] of [[true, false], [false, true]] as const) {
    const h = setup();
    try {
      const { world, rt } = h;
      world.player.dimension = "minecraft:the_end";
      world.followY = true;
      for (let x = -12; x <= 12; x++) for (let z = -12; z <= 12; z++) world.set({ x, y: 63, z }, "minecraft:end_stone");
      world.give("minecraft:diamond_sword", 1, 0);
      world.mobs.push({ uuid: "d1", type: "minecraft:ender_dragon", x: 0.5, y: 90, z: 0.5, health: 200 });
      if (inCloud) world.mobs.push({ uuid: "b1", type: "minecraft:area_effect_cloud", kind: "object", x: 4.5, y: 64, z: 0.5, health: 1, radius: 1.5 });
      world.drops.push({ uuid: "p1", id: "minecraft:ender_pearl", count: 1, x: 4.5, y: 64, z: 0.5 });
      const job = rt.jobs.start("fight", "test", (ctx) => fight(rt, ctx, { hold: true, types: ["ender_dragon"], radius: 32, maxSeconds: 2 }));
      for (let i = 0; i < 200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
      const log = rt.jobs.get(job.id)!.log.join("\n");
      assert.equal(/fetching 1x ender_pearl/.test(log), want, `${inCloud ? "in" : "out of"} the breath: ${log}`);
      assert.doesNotMatch(log, /stepped out of the dragon's breath/, "the player itself was never in it");
    } finally {
      await h.rt.jobs.cancel().catch(() => undefined);
      h.rt.close();
    }
  }
});

test("a hold on the dragon reports its health from first to last sight and the part struck", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_end";
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 63, z }, "minecraft:end_stone");
    world.give("minecraft:diamond_sword", 1, 0);
    world.mobs.push({ uuid: "d1", type: "minecraft:ender_dragon", x: 2.5, y: 64, z: 0.5, health: 200 });
    const job = rt.jobs.start("fight", "test", (ctx) => fight(rt, ctx, { hold: true, types: ["ender_dragon"], maxSeconds: 2 }));
    for (let i = 0; i < 200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const m = /dragon health 200 → (\d+) of 200 \(last hit on its head\)/.exec(String(j.result));
    assert.ok(m && Number(m[1]) < 200, String(j.result));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a hold by the fountain waits out of the perched dragon's flame and goes in to strike its head between flames", async () => {
  // E4 (2027-01-02 03:36): bed_bomb ran out of beds and said to hold by the fountain; the hold stood in the perched
  // dragon's flame there and died. The fountain (bedrock 64-67), the dragon perched on it, its head 6.5 out east.
  for (const flame of [false, true]) {
    const h = setup();
    try {
      const { world, rt } = h;
      world.player.dimension = "minecraft:the_end";
      // (the fake measures the reach to the dragon's middle; the mod strikes the head when the head is in reach)
      world.reach = 12;
      for (let y = 64; y <= 67; y++) world.set({ x: 0, y, z: 0 }, "minecraft:bedrock");
      world.give("minecraft:diamond_sword", 1, 0);
      world.player.x = 4.5;
      world.mobs.push({ uuid: "dragon", type: "minecraft:ender_dragon", x: 0.5, y: 68, z: 0.5, health: 200 });
      world.mobs.push({ uuid: "part-head", type: "minecraft:ender_dragon", kind: "other", x: 7, y: 67, z: 0.5, health: 0 });
      world.mobs.push({ uuid: "part-neck", type: "minecraft:ender_dragon", kind: "other", x: 6, y: 67, z: 0.5, health: 0 });
      // A flame: its cloud 2.5 beyond the head.
      if (flame) world.mobs.push({ uuid: "b1", type: "minecraft:area_effect_cloud", kind: "object", x: 9.5, y: 64, z: 0.5, health: 1, radius: 5 });
      const xs: number[] = [];
      const call = world.call.bind(world);
      (world as unknown as { call: typeof call }).call = async (method, params = {}) => {
        if (method === "player.getState") xs.push(world.player.x);
        return call(method, params);
      };
      // The hold's own radius (12): out at the waiting spot the dragon is 16 off (PH2 2027-01-02: the perch "ended" there).
      const job = rt.jobs.start("fight", "test", (ctx) => fight(rt, ctx, { hold: true, types: ["ender_dragon"], radius: 12, maxSeconds: 4 }));
      for (let i = 0; i < 200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
      const j = rt.jobs.get(job.id)!;
      const log = j.log.join("\n");
      assert.doesNotMatch(log, /the dragon left the fountain/, log);
      assert.match(log, /the dragon perched on the fountain \(health \d+\): waiting out of its flame's reach by 1[67] 64 [01], in to strike its head between two flames/, log);
      assert.ok(Math.max(...xs) >= 15, `out of the flame's reach: farthest x ${Math.max(...xs).toFixed(1)}`);
      const struck = world.calls.filter((c) => c === "attack:dragon").length;
      if (flame) {
        assert.equal(struck, 0, "not in while the flame lies by the head");
        assert.ok(world.player.x >= 15, `waiting out of it (x ${world.player.x.toFixed(1)})`);
      } else {
        assert.ok(struck >= 3, `struck its head between flames (${struck})`);
        assert.match(String(j.result), /waited out 1 perch out of the flame's reach and struck the head \d+ times/, String(j.result));
      }
    } finally {
      await h.rt.jobs.cancel().catch(() => undefined);
      h.rt.close();
    }
  }
});

test("a hold does not count a blaze struck once and then out of sight as killed", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 63, z }, "minecraft:netherrack");
    world.give("minecraft:iron_sword", 1, 0);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: 1.5, y: 64, z: 0.5, health: 20 });
    // the opening shuts behind the blaze after one blow: gone from the entity list at 13 health (12-17/18: 79 blazes
    // "killed" from stands, 2 rods)
    const hide = setInterval(() => {
      if (world.calls.includes("attack:b1")) {
        const i = world.mobs.findIndex((m) => m.uuid === "b1");
        if (i >= 0) world.mobs.splice(i, 1);
      }
    }, 20);
    const job = rt.jobs.start("fight", "test", (ctx) => fight(rt, ctx, { hold: true, types: ["blaze"], maxSeconds: 2 }));
    for (let i = 0; i < 200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(hide);
    const j = rt.jobs.get(job.id)!;
    assert.ok(world.calls.includes("attack:b1"), "it was struck");
    assert.match(String(j.result), /time limit: held [^;]*; 0 killed, 1 hit/, String(j.result));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand walls in where it is when it is hurt under fire on the last steps to the stand", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 12; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 8, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    world.player.health = 12;
    world.mobs.push({ uuid: "bz", type: "minecraft:blaze", x: 9.5, y: 66, z: 2.5, health: 20 });
    world.navDetour = { dx: -3, dz: 0 }; // the walk stops short, still under way
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /stopped: health 12 with 1 blaze shooting[^\n]* on the way to the stand: a pocket here at /, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand walls in where it is when hurt as its wait to heal runs out", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 12; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 8, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    world.player.health = 10;
    world.mobs.push({ uuid: "bz", type: "minecraft:blaze", x: 9.5, y: 66, z: 2.5, health: 20 });
    // a fireball in the last second of the wait (D4 12-17 18:25: health 8, then 5, went on and died)
    const hit = setTimeout(() => { world.player.health = 6; }, 600);
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 1, maxSeconds: 2, minHealth: 4 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearTimeout(hit);
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /hurt as the wait ended \(health 6\): a pocket right here/, log);
    assert.doesNotMatch(log, /going on/, log);
    assert.ok(Math.abs(world.player.x - 0.5) < 2, `it stayed where it was: ${world.player.x}
${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand says what the inventory read showed when it has no block for a cell", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 12; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 8, y: 64, z: 0 }, "minecraft:spawner");
    // two blocks for a pocket of several (D1, D2, D4 12-17: "no blocks left" with hundreds carried)
    world.give("minecraft:netherrack", 2, 2).give("minecraft:iron_sword", 1, 0);
    world.player.health = 2;
    world.mobs.push({ uuid: "bz", type: "minecraft:blaze", x: 9.5, y: 66, z: 2.5, health: 20 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 2, minHealth: 4 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /could not fill \d+: [^\n]*no blocks left \(1 stack read: iron_sword×1\)/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand started below its health limit walls in right where it is instead of refusing", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 12; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 8, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:cooked_beef", 8, 4);
    world.player.health = 2;
    world.mobs.push({ uuid: "bz", type: "minecraft:blaze", x: 9.5, y: 66, z: 2.5, health: 20 });
    // a crowd at the spawner found before: no tunnel away at health 2 either (D1 12-17 08:56, 27 blazes, health 4)
    rt.kv.set(await rt.world(), "blaze_spawner", { x: 8, y: 64, z: 0, at: Date.now() });
    for (let i = 0; i < 14; i++) world.mobs.push({ uuid: `bc${i}`, type: "minecraft:blaze", x: 6.5 + (i % 7), y: 67, z: -3.5 + Math.floor(i / 7), health: 20 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 2, minHealth: 4 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.match(log, /health 2 at the start \(limit 4\): a pocket right here first/, log);
    assert.doesNotMatch(log, /not on in to the stand|tunnelling away/, log);
    assert.match(log, /placed \d+ blocks? round the stand/, log);
    assert.doesNotMatch(j.result ?? "", /stopped for safety/, log);
    assert.ok(Math.abs(world.player.x - 0.5) < 2, `it stayed where it was: ${world.player.x}
${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand goes on toward the stand when its pocket on the way gets no blaze in reach", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 12; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 8, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:stone_sword", 1, 0).give("minecraft:bread", 8, 3);
    world.navDetour = { dx: -3, dz: 0 }; // the walk stops short, still under way
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 40, pocketWaitSeconds: 1 }));
    // a crowd of blazes far over the walk, out of reach
    for (let i = 0; i < 40 && !world.calls.some((c) => c.startsWith("nav")); i++) await new Promise((r) => setTimeout(r, 25));
    const p = world.player;
    for (let k = 0; k < 4; k++) world.mobs.push({ uuid: `b${k}`, type: "minecraft:blaze", x: p.x + k - 2, y: p.y + 10, z: p.z + 6, health: 20 });
    const log = () => rt.jobs.get(job.id)!.log.join("@@");
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running" && !/on toward the stand again/.test(log()); i++) await new Promise((r) => setTimeout(r, 25));
    // R2 (12-17 16:32 to 16:53): three pockets on the way under the fortress floor, 600 s each, none killed
    assert.match(log(), /on the way to the stand: a pocket here at /, log());
    assert.match(log(), /no blaze came into reach in 1s: on toward the stand again \(2\/3\)/, `${rt.jobs.get(job.id)!.state} ${String(rt.jobs.get(job.id)!.result)} ${log()}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand walls in instead of fighting two wither skeletons on the last steps to the stand", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 12; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 8, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:stone_sword", 1, 0);
    world.navDetour = { dx: -3, dz: 0 }; // the walk stops short, still under way
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3 }));
    // two wither skeletons wherever the player is on the way
    for (let i = 0; i < 40 && !world.calls.some((c) => c.startsWith("nav")); i++) await new Promise((r) => setTimeout(r, 25));
    const p = world.player;
    world.mobs.push({ uuid: "w1", type: "minecraft:wither_skeleton", x: p.x + 2, y: p.y, z: p.z + 1.5, health: 20 });
    world.mobs.push({ uuid: "w2", type: "minecraft:wither_skeleton", x: p.x + 1.5, y: p.y, z: p.z - 2, health: 20 });
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /stopped: 2 wither_skeleton within 4 blocks[^\n]*: not fighting them in the open/, log);
    assert.match(log, /on the way to the stand: a pocket here at /, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand walls in instead of fighting one wither skeleton when it is hurt already", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 12; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 8, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:stone_sword", 1, 0);
    world.player.health = 11;
    world.navDetour = { dx: -3, dz: 0 }; // the walk stops short, still under way
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    // one wither skeleton wherever the player is on the way
    for (let i = 0; i < 40 && !world.calls.some((c) => c.startsWith("nav")); i++) await new Promise((r) => setTimeout(r, 25));
    const p = world.player;
    world.mobs.push({ uuid: "w1", type: "minecraft:wither_skeleton", x: p.x + 2, y: p.y, z: p.z + 1.5, health: 20 });
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /stopped: 1 wither_skeleton within 4 blocks[^\n]*: not fighting them in the open/, log);
    assert.match(log, /on the way to the stand: a pocket here at /, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand walls in instead of fighting even one wither skeleton at full health", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 12; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 8, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:stone_sword", 1, 0);
        world.navDetour = { dx: -3, dz: 0 }; // the walk stops short, still under way
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    // one wither skeleton wherever the player is on the way
    for (let i = 0; i < 40 && !world.calls.some((c) => c.startsWith("nav")); i++) await new Promise((r) => setTimeout(r, 25));
    const p = world.player;
    world.mobs.push({ uuid: "w1", type: "minecraft:wither_skeleton", x: p.x + 2, y: p.y, z: p.z + 1.5, health: 20 });
    const shut = () => /closed it until it goes|did not shut against/.test(rt.jobs.get(job.id)!.log.join("\n"));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running" && !shut(); i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /stopped: 1 wither_skeleton within 4 blocks[^\n]*: not fighting them in the open/, log);
    assert.match(log, /on the way to the stand: a pocket here at /, log);
    // shut before the hold, not opened toward it first (D4 12-17 12:02 was killed in its pocket by one)
    assert.match(log, /a wither skeleton at the opening: closed it until it goes/, log);
    assert.doesNotMatch(log, /holding this spot[\s\S]*closed it until it goes/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand breaks its own wall toward a rod lying just outside it and puts it back", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 16, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -4.5, y: 65, z: 0.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 8, round: 3 }));
    for (let i = 0; i < 200 && !rt.jobs.get(job.id)!.log.some((l) => /holding this spot/.test(l)); i++) await new Promise((r) => setTimeout(r, 25));
    // the blaze is killed; its rod lies on the floor just past the wall opposite the opening, where no walk gets
    world.mobs.length = 0;
    world.drops.push({ uuid: "r1", id: "minecraft:blaze_rod", count: 1, x: 2.5, y: 64, z: 0.5 });
    world.unreachable.add("2,64,0"); // no walk, not even digging: a step straight at it
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /behind the walls: digging out to it\n[\s\S]*opened the wall at 1 64 0 toward it/, log);
    assert.match(log, /back in the stand: [1-9]\d* of [1-9]\d* wall blocks? put back/, log);
    assert.equal(world.count("minecraft:blaze_rod"), 1, log);
    assert.match(world.blocks.get("1,64,0") ?? "", /netherrack/, "the wall is put back");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand sweeps up the rods between spans of a long hold", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 16, 2).give("minecraft:iron_sword", 1, 0);
    // one blaze in reach dies in the first span and its rod falls 7 blocks off, past the hold's reach; another
    // hovers 5 m off all the time, so the hold itself never fetches
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -1.5, y: 65, z: 0.5, health: 5, drop: "minecraft:blaze_rod", dropAt: { x: 0, y: -1, z: 6 } });
    world.mobs.push({ uuid: "b2", type: "minecraft:blaze", x: -4.5, y: 66, z: 0.5, health: 2000 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 6, sweepEverySeconds: 2, round: 3, healFirstSeconds: 0 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.equal(world.count("minecraft:blaze_rod"), 1, log);
    assert.match(String(j.result), /1 killed[\s\S]*1 rod swept up between spans/, String(j.result));
    assert.match(log, /picked up 1 of the 1 rod drop round the stand/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("job_cancel leaves a blaze_stand running among blazes unless forced", async () => {
  const h = setup();
  try {
    const { world, rt, session, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let i = 0; i < 8; i++) world.mobs.push({ uuid: `b${i}`, type: "minecraft:blaze", x: 5.5 + i, y: 66, z: 0.5, health: 20 });
    const job = rt.jobs.start("blaze_stand", session.id, async (ctx) => {
      for (;;) {
        ctx.checkpoint();
        await ctx.sleep(50);
      }
    });
    const out = await tool("job_cancel", {});
    assert.match(out, /not cancelled: job #\d+ blaze_stand holds you walled in with 8 blazes within 16 blocks/, out);
    assert.equal(rt.jobs.get(job.id)!.state, "running");
    // few blazes about: cancelled as before
    world.mobs = world.mobs.slice(0, 2);
    assert.match(await tool("job_cancel", {}), /cancelled job #/);
    // forced among many
    world.mobs = world.mobs.concat([0, 1, 2, 3, 4, 5].map((i) => ({ uuid: `c${i}`, type: "minecraft:blaze", x: -5.5 - i, y: 66, z: 0.5, health: 20 })));
    const again = rt.jobs.start("blaze_stand", session.id, async (ctx) => {
      for (;;) {
        ctx.checkpoint();
        await ctx.sleep(50);
      }
    });
    assert.match(await tool("job_cancel", { force: true }), /cancelled job #/);
    assert.notEqual(rt.jobs.get(again.id)!.state, "running");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("fight hold does not walk out for a rod with a crowd of blazes in sight", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:iron_sword", 1, 0);
    // four blazes 10 to 13 blocks off: none in reach, all shooting (D1 12-17 09:22 went out with 13 about)
    for (let i = 0; i < 4; i++) world.mobs.push({ uuid: `b${i}`, type: "minecraft:blaze", x: 10.5 + i, y: 66, z: 0.5, health: 2000 });
    world.drops.push({ uuid: "r1", id: "minecraft:blaze_rod", count: 1, x: -2.5, y: 64, z: 0.5 });
    const held = await tool("fight", { radius: 16, types: ["blaze"], hold: true, maxSeconds: 6, waitSeconds: 30 });
    assert.doesNotMatch(held, /fetching 1x blaze_rod/, held);
    assert.equal(world.count("minecraft:blaze_rod"), 0, held);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand leaves a rod lying while many blazes are about", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 16, 2).give("minecraft:iron_sword", 1, 0);
    for (let i = 0; i < 4; i++) world.mobs.push({ uuid: `b${i}`, type: "minecraft:blaze", x: -4.5 - i, y: 66, z: 0.5, health: 2000 });
    world.drops.push({ uuid: "r1", id: "minecraft:blaze_rod", count: 1, x: 0.5, y: 64, z: 6.5 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3, round: 3, healFirstSeconds: 0 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /1 blaze rod drop by the stand, but 4 blazes are within 16 blocks: left there/, log);
    assert.equal(world.count("minecraft:blaze_rod"), 0, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand fetches a rod beside the stand while the crowd stays by the spawner", async () => {
  // R2 12-19 05:30-05:55: 5 kills, every rod left 3 to 5 blocks off "but 11 blazes are within 16 blocks"
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 16, 2).give("minecraft:iron_sword", 1, 0);
    for (let i = 0; i < 4; i++) world.mobs.push({ uuid: `b${i}`, type: "minecraft:blaze", x: -4.5 - i, y: 66, z: 0.5, health: 2000 });
    world.drops.push({ uuid: "r1", id: "minecraft:blaze_rod", count: 1, x: 0.5, y: 64, z: 3.5 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3, round: 3, healFirstSeconds: 0 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /4 blazes within 16 blocks, \d within 6: fetching only the 1 rod within 5 blocks of the stand/, log);
    assert.equal(world.count("minecraft:blaze_rod"), 1, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand makes room for rods in a full inventory before it holds", async () => {
  // R2 12-19 07:44-08:08: 36 slots of dirt, granite and cobblestone, 8 blazes killed and no rod picked up
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.slots.clear();
    world.slots.set(0, { id: "minecraft:iron_sword", count: 1 });
    for (let i = 1; i < 36; i++) world.slots.set(i, { id: i < 6 ? "minecraft:cobblestone" : i < 30 ? "minecraft:oak_log" : "minecraft:dirt", count: i < 6 || i >= 30 ? 64 : 1 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 2, round: 3, healFirstSeconds: 0 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /inventory full: threw away/, log);
    assert.equal(world.count("minecraft:oak_log"), 24, log);
    assert.ok(world.count("minecraft:dirt") < 6 * 64, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand fetches a rod from the deck over the stand by digging up under it", async () => {
  // R2 12-19 07:58-08:08: five of seven rods on the deck 5 blocks over the stand, where the walker had no way up
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.itemsFall = true;
    world.noPathUp = true;
    for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    for (let y = 66; y <= 68; y++) world.set({ x: 0, y, z: 3 }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 16, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:iron_pickaxe", 1, 1);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -4.5, y: 65, z: 0.5, health: 20 });
    world.drops.push({ uuid: "r1", id: "minecraft:blaze_rod", count: 1, x: 0.5, y: 69, z: 3.5 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3, round: 3, healFirstSeconds: 0 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.equal(world.count("minecraft:blaze_rod"), 1, log);
    assert.match(log, /picked up 1 of the 1 rod drop round the stand/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand does not climb onto the deck for a rod it cannot dig down", async () => {
  // R2 09:24 and D3 09:51 on 12-19: up among the blazes on the deck for a rod, burnt and shot down
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.itemsFall = true;
    world.pillarUp = true;
    world.noPathUp = true;
    for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    // bedrock-hard under the rod: nothing to dig through
    for (let y = 64; y <= 68; y++) world.set({ x: 0, y, z: 3 }, "minecraft:bedrock");
    world.give("minecraft:netherrack", 16, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:iron_pickaxe", 1, 1);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -4.5, y: 65, z: 0.5, health: 20 });
    world.drops.push({ uuid: "r1", id: "minecraft:blaze_rod", count: 1, x: 0.5, y: 69, z: 3.5 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3, round: 3, healFirstSeconds: 0 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.ok(!world.paths.some((p) => (p.y as number) > 66 && p.allowPillar === true), JSON.stringify(world.paths));
    assert.match(log, /rod drops not reached: .*over the stand, not reached from under it/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("ender_pocket walls in a 2-high shelter open toward the enderman and holds", async () => {
  // E2 12-19 11:09-11:13: built a shelter by hand among eight endermen and was beaten down and burned
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) for (let y = 60; y <= 63; y++) world.set({ x, y, z }, "minecraft:netherrack");
    world.give("minecraft:cobblestone", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:iron_pickaxe", 1, 1);
    world.mobs.push({ uuid: "e1", type: "minecraft:enderman", x: 10.5, y: 64, z: 0.5, health: 40 });
    // off the middle of the cell (E4 12-19 12:03 stayed on the edge of its hole and the roof would not go in)
    world.player.x = 0.85;
    world.player.z = 0.2;
    const job = rt.jobs.start("ender_pocket", "test", (ctx) => enderPocket(rt, ctx, { maxSeconds: 2 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.match(log, /shelter at 0 64 0: walled in where you stand, placed 8 blocks, open to the east/, log);
    assert.equal(world.player.y, 64, log);
    assert.ok(world.paths.some((p) => p.x === 0.5 && p.z === 0.5 && (p.reachRadius as number) <= 0.2), JSON.stringify(world.paths));
    assert.ok(world.blocks.get("0,66,0"), "a roof two blocks over the feet");
    for (const c of ["-1,64,0", "0,64,1", "0,64,-1", "-1,65,0", "0,65,1", "0,65,-1"]) assert.ok(world.blocks.get(c), `a wall at ${c}`);
    assert.equal(world.blocks.get("1,64,0"), undefined, "the side toward the enderman is open");
    assert.equal(world.blocks.get("1,65,0"), undefined, "open at the head too");
    assert.match(String(j.result), /\+0 ender pearls \(0 carried\) from the shelter at 0 64 0/, String(j.result));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a hold glances into an enderman's eyes once, then looks down at the floor toward it", async () => {
  // B2 12-29 02:13: a shelter held 600 s in the warped forest and struck nothing; looked at, an enderman within 16
  // blocks stands still, and from further it teleports to the player only while not looked at
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -6; x <= 14; x++) for (let z = -6; z <= 6; z++) for (let y = 60; y <= 63; y++) world.set({ x, y, z }, "minecraft:netherrack");
    world.give("minecraft:cobblestone", 32, 2).give("minecraft:diamond_sword", 1, 0).give("minecraft:shield", 1, 3);
    world.mobs.push({ uuid: "e1", type: "minecraft:enderman", x: 10.5, y: 64, z: 0.5, health: 40 });
    world.player.x = 0.5;
    world.player.z = 0.5;
    const job = rt.jobs.start("ender_pocket", "test", (ctx) => enderPocket(rt, ctx, { maxSeconds: 4 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    const eyes = world.looks.filter((l) => Math.abs(l.x - 10.5) < 0.01 && Math.abs(l.y - 66.55) < 0.01);
    assert.equal(eyes.length, 1, `one glance in 4 s: ${JSON.stringify(world.looks)}`);
    // the gaze reflex leaves the view alone only while an item is in use: the shield is up for the glance
    assert.equal(world.lookUsing[world.looks.indexOf(eyes[0]!)], true, "the shield raised for the glance");
    assert.equal(world.using, false, "and lowered after it");
    const after = world.looks.slice(world.looks.indexOf(eyes[0]!) + 1);
    assert.ok(after.length >= 1, log);
    assert.ok(after.every((l) => l.y <= 64), `no look up into the eyes again: ${JSON.stringify(after)}`);
    assert.ok(Math.abs(after[0]!.x - 2.5) < 0.01 && after[0]!.y === 64 && Math.abs(after[0]!.z - 0.5) < 0.01, JSON.stringify(after[0]));
    assert.match(log, /looked an enderman in the eyes at 11 64 1 over the raised shield, then down/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a hold glances only at an enderman whose eyes it can see, not one behind its walls", async () => {
  // PL3 12-29 14:21-14:40: glances over the shield at endermen behind the shelter's walls and up in the trees, none came
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -14; x <= 14; x++) for (let z = -14; z <= 14; z++) for (let y = 60; y <= 63; y++) world.set({ x, y, z }, "minecraft:netherrack");
    for (const y of [64, 65, 66]) world.set({ x: 1, y, z: 0 }, "minecraft:cobblestone"); // the wall to the east
    world.give("minecraft:diamond_sword", 1, 0).give("minecraft:shield", 1, 3);
    world.mobs.push({ uuid: "hid", type: "minecraft:enderman", x: 10.5, y: 64, z: 0.5, health: 40 });
    world.mobs.push({ uuid: "seen", type: "minecraft:enderman", x: 0.5, y: 64, z: 12.5, health: 40 });
    world.player.x = 0.5;
    world.player.z = 0.5;
    const job = rt.jobs.start("fight", "test", (ctx) => fight(rt, ctx, { hold: true, types: ["enderman"], radius: 32, maxSeconds: 3 }));
    for (let i = 0; i < 300 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const eyes = world.looks.filter((l) => Math.abs(l.y - 66.55) < 0.01);
    assert.ok(eyes.some((l) => Math.abs(l.z - 12.5) < 0.01), `the one in sight: ${JSON.stringify(world.looks)}`);
    assert.ok(!eyes.some((l) => Math.abs(l.x - 10.5) < 0.01), `not the one behind the wall: ${JSON.stringify(eyes)}`);
    assert.match(String(rt.jobs.get(job.id)!.result), /looked 1 time into endermen's eyes \(1 enderman stood out of sight\)/, String(rt.jobs.get(job.id)!.result));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("with no shield a hold glances over a drawn bow and lets it go without a shot", async () => {
  // a shield worn out or put away: drawing the bow holds the use key too, and the gaze reflex leaves the view alone
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -6; x <= 14; x++) for (let z = -6; z <= 6; z++) for (let y = 60; y <= 63; y++) world.set({ x, y, z }, "minecraft:netherrack");
    world.give("minecraft:diamond_sword", 1, 0).give("minecraft:bow", 1, 4).give("minecraft:arrow", 64, 5);
    world.mobs.push({ uuid: "e1", type: "minecraft:enderman", x: 10.5, y: 64, z: 0.5, health: 40 });
    world.player.x = 0.5;
    world.player.z = 0.5;
    const job = rt.jobs.start("fight", "test", (ctx) => fight(rt, ctx, { hold: true, types: ["enderman"], radius: 32, maxSeconds: 3 }));
    for (let i = 0; i < 300 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    const at = world.looks.findIndex((l) => Math.abs(l.x - 10.5) < 0.01 && Math.abs(l.y - 66.55) < 0.01);
    assert.ok(at >= 0, JSON.stringify(world.looks));
    assert.equal(world.lookUsing[at], true, "the bow drawn for the glance");
    assert.ok(!world.calls.includes("shoot"), `no arrow loosed: ${world.calls.join(" ")}`);
    assert.equal(world.slots.get(world.player.selected)?.id, "minecraft:diamond_sword", "the sword back in hand");
    assert.match(log, /over a drawn bow, then down/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("ender_pocket refuses with no enderman about", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:cobblestone", 32, 2);
    const job = rt.jobs.start("ender_pocket", "test", (ctx) => enderPocket(rt, ctx, { maxSeconds: 2 }));
    for (let i = 0; i < 100 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(String(rt.jobs.get(job.id)!.result), /no enderman within 32 blocks/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand walks straight at a rod the walker finds no way to", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 16, 2).give("minecraft:iron_sword", 1, 0);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -4.5, y: 65, z: 0.5, health: 20 });
    // a rod 7 blocks off on the spawner's platform, past the hold's reach: no path to it
    world.drops.push({ uuid: "r1", id: "minecraft:blaze_rod", count: 1, x: 0.5, y: 64, z: 7.5 });
    world.unreachable.add("0,64,7");
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3, round: 3, healFirstSeconds: 0 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.equal(world.count("minecraft:blaze_rod"), 1, log);
    assert.match(log, /picked up 1 of the 1 rod drop round the stand/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand picks up the rods left round the stand and shuts the opening when it ends", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 16, 2).give("minecraft:iron_sword", 1, 0);
    // a blaze hovering 5 m off, out of reach, keeps the hold from fetching; a rod from an earlier kill lies 7 blocks off, past the hold's reach
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -4.5, y: 65, z: 0.5, health: 20 });
    world.drops.push({ uuid: "r1", id: "minecraft:blaze_rod", count: 1, x: 6.5, y: 64, z: 3.5 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 4, round: 3 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    assert.equal(j.state, "done", String(j.result));
    assert.ok(j.log.some((l) => /1 blaze rod drop left by the stand: picking it up/.test(l)), j.log.join("\n"));
    assert.equal(world.count("minecraft:blaze_rod"), 1);
    assert.match(String(j.result), /\+1 blaze rods \(1 carried\)[\s\S]*the opening is shut again/);
    assert.match(world.blocks.get("-1,64,0") ?? "", /netherrack/, "the opening toward the blaze is shut");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

for (const [what, wx, wz, fetched] of [
  ["fetches the rods a wither skeleton 9 m off does not come on to", -6.5, -5.5, true],
  ["leaves a rod a wither skeleton stands by", 6.5, 7.5, false],
] as const) {
  test(`blaze_stand ${what}`, async () => {
    // E4 (01-02 00:43): 2 rods left by the stand for a wither skeleton within 10 blocks that never came on
    const h = setup();
    try {
      const { world, rt } = h;
      world.player.dimension = "minecraft:the_nether";
      for (let x = -8; x <= 8; x++) for (let z = -8; z <= 8; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
      world.give("minecraft:netherrack", 16, 2).give("minecraft:iron_sword", 1, 0);
      world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -4.5, y: 65, z: 0.5, health: 20 });
      world.mobs.push({ uuid: "w1", type: "minecraft:wither_skeleton", x: wx, y: 64, z: wz, health: 20 });
      world.drops.push({ uuid: "r1", id: "minecraft:blaze_rod", count: 1, x: 6.5, y: 64, z: 3.5 });
      const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 4, round: 3 }));
      for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
      const log = rt.jobs.get(job.id)!.log.join("\n");
      if (fetched) {
        assert.match(log, /a wither_skeleton within 10 blocks, not coming on in 2.5s: fetching the 1 rod over 5 blocks from it/, log);
        assert.equal(world.count("minecraft:blaze_rod"), 1, log);
      } else {
        assert.match(log, /1 blaze rod drop by the stand, but a wither_skeleton stands by it: left there/, log);
        assert.equal(world.count("minecraft:blaze_rod"), 0, log);
      }
    } finally {
      await h.rt.jobs.cancel().catch(() => undefined);
      h.rt.close();
    }
  });
}

test("blaze_stand stays shut and stops when it is hurt with nothing to eat", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -5.5, y: 64, z: 0.5, health: 20 });
    world.player.health = 9;
    world.player.food = 12;
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 12, pocketWaitSeconds: 12, minHealth: 4 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    assert.equal(j.state, "failed", String(j.result));
    assert.match(String(j.result), /sealed in the stand at 0 64 0 at health 9 with nothing to eat[\s\S]*go back through the portal/);
    assert.match(world.blocks.get("-1,64,0") ?? "", /netherrack/, "still shut");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand puts out fire inside its shut stand while it heals", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:bread", 8, 3);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -5.5, y: 64, z: 0.5, health: 20 });
    world.player.health = 9;
    world.player.food = 12;
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 12, pocketWaitSeconds: 12, minHealth: 4 }));
    const log = () => rt.jobs.get(job.id)!.log.join("@@");
    for (let i = 0; i < 300 && !/closed the opening to heal inside/.test(log()); i++) await new Promise((r) => setTimeout(r, 20));
    // a fireball landed in the stand before it shut: D2 (12-17 16:43) burned on inside its shut pocket
    world.set({ x: 0, y: 64, z: 0 }, "minecraft:fire");
    for (let i = 0; i < 200 && !/put out the fire/.test(log()); i++) await new Promise((r) => setTimeout(r, 20));
    assert.match(log(), /put out the fire at 0 64 0 inside the shut stand/, log());
    assert.equal(world.blocks.get("0,64,0"), undefined);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand says why it is hurt in its shut stand and fills what is open", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:bread", 8, 3);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -5.5, y: 64, z: 0.5, health: 20 });
    world.player.health = 9;
    world.player.food = 12;
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 12, pocketWaitSeconds: 12, minHealth: 4 }));
    const log = () => rt.jobs.get(job.id)!.log.join("\n");
    for (let i = 0; i < 300 && !/closed the opening to heal inside/.test(log()); i++) await new Promise((r) => setTimeout(r, 20));
    // a wall cell gone and a hit through it (D1 12-17 23:19, 23:39 and D2 12-18 01:13 burned on in shut stands)
    world.blocks.delete("0,64,1");
    world.player.health = 8;
    for (let i = 0; i < 200 && !/hurt in the shut stand/.test(log()); i++) await new Promise((r) => setTimeout(r, 20));
    assert.match(log(), /hurt in the shut stand \(health 9\.0 → 8\.0\): open 0 64 1; no fire round; nothing within 4/, log());
    for (let i = 0; i < 100 && !world.blocks.get("0,64,1"); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(world.blocks.get("0,64,1"), "the open cell filled again");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand closes its opening for the heal when the first clicks do not place", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:bread", 8, 3);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -5.5, y: 64, z: 0.5, health: 20 });
    world.player.health = 9;
    world.player.food = 12;
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 12, pocketWaitSeconds: 12, minHealth: 4 }));
    // D1, D2 and D4 (12-17): "could not close the opening (… Pass[]; … NO_SUPPORT)", then burned in the open stand
    world.passBeforePlace.set("-1,64,0", 4).set("-1,65,0", 4);
    const log = () => rt.jobs.get(job.id)!.log.join("\n");
    for (let i = 0; i < 300 && !/closed the opening to heal inside|could not close the opening/.test(log()); i++) await new Promise((r) => setTimeout(r, 20));
    assert.match(log(), /closed the opening to heal inside/, log());
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand bakes the wheat it carries when it is hurt with nothing else to eat", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:wheat", 9, 3).give("minecraft:crafting_table", 1, 4);
    world.recipes.push({ ref: "d:bread", known: true, type: "crafting", result: { id: "minecraft:bread", count: 1 }, ingredients: [["minecraft:wheat"], ["minecraft:wheat"], ["minecraft:wheat"]], width: 3, height: 1 });
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -5.5, y: 64, z: 0.5, health: 20 });
    world.player.health = 9;
    world.player.food = 12;
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 12, pocketWaitSeconds: 12, minHealth: 4 }));
    const baked = () => /crafted bread/.test(rt.jobs.get(job.id)!.log.join("\n"));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running" && !baked(); i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    // D1 (12-17 12:48) gave up "with nothing to eat" with wheat for 6 bread in its pack
    assert.ok(baked(), `${j.log.join("\n")}\n${String(j.result)}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand bakes the hay bale it carries when it is hurt with nothing else to eat", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:hay_block", 1, 3).give("minecraft:crafting_table", 1, 4);
    world.recipes.push({ ref: "d:wheat", known: true, type: "crafting", result: { id: "minecraft:wheat", count: 9 }, ingredients: [["minecraft:hay_block"]], width: 1, height: 1 });
    world.recipes.push({ ref: "d:bread", known: true, type: "crafting", result: { id: "minecraft:bread", count: 1 }, ingredients: [["minecraft:wheat"], ["minecraft:wheat"], ["minecraft:wheat"]], width: 3, height: 1 });
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -5.5, y: 64, z: 0.5, health: 20 });
    world.player.health = 9;
    world.player.food = 12;
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 12, pocketWaitSeconds: 12, minHealth: 4 }));
    const baked = () => /crafted bread/.test(rt.jobs.get(job.id)!.log.join("\n"));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running" && !baked(); i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    // D3 (12-18 05:39) gave up "with nothing to eat" with a hay bale in its pack, made bread out of the stand and died
    assert.ok(baked(), `${j.log.join("\n")}\n${String(j.result)}`);
    // the table stays where it went: D2 and D4 (12-18 10:37, 10:43) walked out after it and the blazes killed them
    const log = j.log.join("\n");
    const left = /left the crafting_table at (-?\d+) (-?\d+) (-?\d+) \(staying put\)/.exec(log);
    assert.ok(left, log);
    assert.equal(world.blocks.get(`${left[1]},${left[2]},${left[3]}`), "minecraft:crafting_table");
    assert.doesNotMatch(log, /took the crafting_table back/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand steps back to the middle when it is pushed off it while the walls go in", async () => {
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: 5.5, y: 65, z: 0.5, health: 20 });
    // a fireball pushes the player toward the west side just as that side is looked at
    let pushed = false;
    world.onBlocks = (positions) => {
      if (!pushed && positions.length === 1 && positions[0]!.x === -1 && positions[0]!.y === 64 && positions[0]!.z === 0) {
        pushed = true;
        world.player.x = 0.1;
      }
    };
    const out = await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 3 });
    world.onBlocks = undefined;
    assert.ok(pushed, "pushed while walling");
    assert.match(out, /a pocket here at 0 64 0 open toward the blaze/);
    assert.doesNotMatch(out, /CANNOT_PLACE|could not fill/);
    assert.ok(/netherrack/.test(world.blocks.get("-1,64,0") ?? ""), "the west side is walled");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("fight fights on at low health with a wither skeleton at arm's length", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:iron_sword", 1, 0);
    world.player.health = 8;
    world.mobs.push({ uuid: "w1", type: "minecraft:wither_skeleton", x: 2.5, y: 64, z: 0.5, health: 20 });
    const out = await tool("fight", { types: ["wither_skeleton"], radius: 6, minHealth: 12, maxSeconds: 20, waitSeconds: 25 });
    assert.match(out, /\[done\][\s\S]*nothing was at arm's length any more/);
    assert.ok(!world.mobs.some((m) => m.uuid === "w1"), "the wither skeleton is dead");
    // nothing close: the limit stops it as before
    world.mobs.push({ uuid: "w2", type: "minecraft:wither_skeleton", x: 5.5, y: 64, z: 0.5, health: 20 });
    assert.match(await tool("fight", { types: ["wither_skeleton"], radius: 8, minHealth: 12, maxSeconds: 20, waitSeconds: 25 }), /stopped for safety/);
    world.mobs.length = 0;
    // two at arm's length: a pack wins the trade, stop at the limit
    world.player.dimension = "minecraft:overworld";
    world.mobs.push({ uuid: "z1", type: "minecraft:zombie", x: 2.5, y: 64, z: 0.5, health: 20 });
    world.mobs.push({ uuid: "z2", type: "minecraft:zombie", x: 0.5, y: 64, z: 2.5, health: 20 });
    const pack = await tool("fight", { types: ["zombie"], radius: 6, minHealth: 12, maxSeconds: 20, waitSeconds: 25 });
    assert.match(pack, /\[failed\][\s\S]*stopped for safety[\s\S]*2 zombies at arm's length: not fighting on/, pack);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a long travel sprints, and from a hilltop its waypoints take the height of the land ahead", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.followY = true;
    world.player.y = 93;
    world.surfaceY.set("0,0", 93);
    for (let cx = 1; cx <= 12; cx++) world.surfaceY.set(`${cx},0`, 70);
    const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 180, y: 70, z: 8 }, { reach: 4 }));
    for (let i = 0; i < 100 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(String(rt.jobs.get(job.id)!.result ?? ""), /arrived near 180 70 8/);
    assert.ok(world.paths.length > 0 && world.paths.every((p) => p.sprint === true), "a walk of 180 blocks sprints");
    // the first leg from y 93 goes to the land ahead at y 70, not to a point in the air at y 93
    assert.equal(world.paths[0]!.y, 70);
    // a short walk does not, nor one told not to
    world.paths.length = 0;
    await rt.jobs.cancel().catch(() => undefined);
    const short = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 200, y: 70, z: 8 }, { reach: 4 }));
    for (let i = 0; i < 100 && rt.jobs.get(short.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(world.paths.every((p) => p.sprint === false));
    world.paths.length = 0;
    const told = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 20, y: 70, z: 8 }, { reach: 4, sprint: false }));
    for (let i = 0; i < 100 && rt.jobs.get(told.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(world.paths.length > 0 && world.paths.every((p) => p.sprint === false));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("travel_to without y follows the mapped surface there and arrives on the level when no path leads closer", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.surfaceY.set("6,0", 80); // the target's chunk: higher than the start, learned on the way
    world.noPath = (p) => Math.abs(p.x - 100) < 10; // the last blocks are open water
    const out = await tool("travel_to", { x: 100, z: 8, waitSeconds: 30 });
    assert.match(out, /\[done\][\s\S]*arrived \d+m from 100 80 8 on the level/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("travel_to a remembered portal goes on at low health (a retreat)", async () => {
  const h = setup();
  try {
    const { world, tool, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.player.health = 5;
    world.mobs.push({ uuid: "z1", type: "minecraft:zombie", x: -11.5, y: 64, z: 0.5, health: 20 });
    const portal = rt.memory.add("sp:test", { kind: "place", title: "Nether portal", tags: ["portal"], pos: { x: 10, y: 64, z: 0, dim: "minecraft:the_nether" } });
    const back = await tool("travel_to", { place: portal.id, waitSeconds: 20 });
    assert.match(back, /\[done\]/);
    assert.doesNotMatch(back, /stopped for safety/);
    // anywhere else the limit still stops it
    world.player.x = 10.5;
    assert.match(await tool("travel_to", { x: 0, y: 64, z: 0, waitSeconds: 20 }), /stopped for safety/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand walls in where it is when it is hurt while it waits to heal", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 12; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 8, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    world.player.health = 10;
    // rock all round where it stands: nothing to place, and nothing to dig open toward the blaze
    for (const [sx, sz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) for (const y of [64, 65]) world.set({ x: sx, y, z: sz }, "minecraft:basalt");
    world.set({ x: 0, y: 66, z: 0 }, "minecraft:basalt");
    world.mobs.push({ uuid: "bz", type: "minecraft:blaze", x: 9.5, y: 66, z: 2.5, health: 20 });
    // a hit a moment after it began to wait (D2 12-17 09:05: health 10, then 7, "going on", dead)
    setTimeout(() => { world.player.health = 7; }, 400);
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 2, minHealth: 4 }));
    const shut = () => /closed the opening to heal inside|did not shut/.test(rt.jobs.get(job.id)!.log.join("\n"));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running" && !shut(); i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    // shut to heal in, not opened toward the blaze first (D3 12-17 10:09 burned in its open pocket at health 5)
    assert.match(log, /health 7: closed the opening to heal inside/, log);
    assert.ok(!world.drops.some((d) => /basalt/.test(d.id)), `the side toward the blaze was not dug open\n${log}`);
    assert.match(log, /hurt while waiting \(health 7\): a pocket right here/, log);
    assert.match(log, /a pocket here at 0 64 0 open toward the blaze at 9 66 2, 0 blocks to place/, log);
    assert.ok(Math.abs(world.player.x - 0.5) < 2, `it stayed where it was: ${world.player.x}\n${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand eats and waits for health 16 before it walks in among the blazes", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 12; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 8, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:cooked_beef", 3, 3);
    world.player.health = 11;
    world.player.food = 14;
    let walkedAt: number | undefined;
    const regen = setInterval(() => {
      if (world.player.food >= 18) world.player.health = Math.min(20, world.player.health + 2);
      if (walkedAt === undefined && world.paths.length) walkedAt = world.player.health;
    }, 100);
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(regen);
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /health 11: eating and waiting for 16 before walking in among the blazes/, log);
    assert.ok(walkedAt === undefined || walkedAt >= 16, `walked in at health ${walkedAt}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand does not wait to heal in the open beside a wither skeleton", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 12; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 8, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:cooked_beef", 3, 3);
    world.player.health = 13;
    world.player.food = 14;
    // D3 (12-18 09:49): a skeleton on it and a wither skeleton 2 m off as it began to wait
    world.mobs.push({ uuid: "w1", type: "minecraft:wither_skeleton", x: -1.5, y: 64, z: 2.5, health: 20 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /health 13 with wither_skeleton 2\.\dm: no waiting in the open, a pocket right here/, log);
    assert.doesNotMatch(log, /eating and waiting for 16/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand does not walk in among the blazes still hurt with nothing to eat", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 12; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 8, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    // D2 (12-18 14:46): health 10, food 6, nothing in the pack; the wait ran out and it went on
    world.player.health = 10;
    world.player.food = 6;
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 1, maxSeconds: 3 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /health 10 after 1s with nothing to eat: not walking in among the blazes, a pocket right here/, log);
    assert.doesNotMatch(log, /going on/, log);
    assert.doesNotMatch(log, /stand at 8 /, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand closes its opening to heal inside when hurt, then opens it again", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -4; x <= 4; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:cooked_beef", 3, 3);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -5.5, y: 64, z: 0.5, health: 20 });
    world.player.health = 11.5; // at 12 already: one fireball and the fire after it take 6 to 8
    world.player.food = 14;
    // health comes back with a full food bar, but only with the opening closed (else a fireball takes it again)
    let sealedSeen = false;
    const regen = setInterval(() => {
      const shut = /netherrack/.test(world.blocks.get("-1,64,0") ?? "") && /netherrack/.test(world.blocks.get("-1,65,0") ?? "");
      if (shut) sealedSeen = true;
      if (shut && world.player.food >= 18) world.player.health = Math.min(20, world.player.health + 3);
    }, 100);
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 12, pocketWaitSeconds: 12 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(regen);
    const j = rt.jobs.get(job.id)!;
    assert.equal(j.state, "done", String(j.result));
    assert.ok(sealedSeen, "the opening was closed");
    assert.ok(world.player.health >= 18, `healed (${world.player.health})`);
    assert.ok(j.log.some((l) => /healed from \d+ to \d+ inside: opened it again/.test(l)), "opened again after healing");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("fight with no sword or axe swings the cheapest pickaxe, not a bare hand", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.give("minecraft:iron_pickaxe", 1, 1).give("minecraft:stone_pickaxe", 1, 20);
    world.mobs.push({ uuid: "z1", type: "minecraft:zombie", x: 2.5, y: 64, z: 0.5, health: 20 });
    const out = await tool("fight", { radius: 6, maxSeconds: 20, waitSeconds: 25 });
    assert.match(out, /weapon: stone_pickaxe/);
    assert.doesNotMatch(out, /bare hand/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand sneaks to the middle when the walker stops short of it", async () => {
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: 5.5, y: 65, z: 0.5, health: 20 });
    // the walker calls 0.31 off the middle "arrived", as the game's does
    world.player.x = 0.1;
    world.navNudge = { dx: -0.31, dz: 0 };
    const out = await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 3 });
    assert.match(out, /a pocket here at 0 64 0 open toward the blaze/);
    assert.doesNotMatch(out, /CANNOT_PLACE|could not fill/);
    assert.ok(/netherrack/.test(world.blocks.get("-1,64,0") ?? ""), "the west side is walled");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand walls its pocket with what is left when the stack in hand runs out", async () => {
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, rt, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -6; x <= 6; x++) world.set({ x, y: 63, z: 0 }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:dirt", 1, 4);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: 5.5, y: 65, z: 0.5, health: 20 });
    // the last dirt goes, and the hand comes back empty: "no dirt in inventory" ended D3's stand (12-17 08:40)
    const place = rt.body.placeAt.bind(rt.body);
    let gone = false;
    rt.body.placeAt = async (cell, item) => {
      if (!gone && /dirt/.test(item ?? "")) {
        gone = true;
        world.slots.delete(4);
        return { result: "The main hand holds no block", placed: false };
      }
      return place(cell, item);
    };
    const out = await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 3 });
    assert.ok(gone, out);
    assert.doesNotMatch(out, /no dirt in inventory/, out);
    assert.match(out, /a pocket here at 0 64 0 open toward the blaze/, out);
    assert.ok(/netherrack/.test(world.blocks.get("0,66,0") ?? ""), out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand walls a pocket in on a bridge with nothing beside it", async () => {
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    world.needsSupport = true;
    // a bridge one block wide running east-west, the blaze to the east
    for (let x = -6; x <= 6; x++) world.set({ x, y: 63, z: 0 }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: 5.5, y: 65, z: 0.5, health: 20 });
    // the guard reflex takes the sword up twice at every cell while the walls go in
    world.swordBeforePlace = 2;
    // standing over the west edge of the cell: the west side cannot take a block until the player steps in
    world.player.x = 0.1;
    const out = await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 3 });
    assert.match(out, /a pocket here at 0 64 0 open toward the blaze/);
    assert.doesNotMatch(out, /could not fill/);
    assert.match(out, /stepped to the middle of the stand/);
    for (const c of [{ x: 0, y: 66, z: 0 }, { x: -1, y: 64, z: 0 }, { x: 0, y: 64, z: 1 }, { x: 0, y: 65, z: -1 }]) {
      assert.ok(/netherrack/.test(world.blocks.get(`${c.x},${c.y},${c.z}`) ?? ""), `filled ${c.x} ${c.y} ${c.z}`);
    }
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand says why its opening did not shut against a wither skeleton standing in it", async () => {
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, tool, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -3; x <= 6; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: 5.5, y: 65, z: 0.5, health: 200 });
    const out = await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 2 });
    assert.match(out, /a pocket here at 0 64 0 open toward the blaze/);
    // in the opening itself: no block goes there (D4 12-17 20:47, D1 21:28 died with nothing in the log)
    world.mobs.push({ uuid: "w1", type: "minecraft:wither_skeleton", x: 1.5, y: 64, z: 0.5, health: 2000 });
    let log = "";
    for (let i = 0; i < 6 && !/could not shut it/.test(log); i++) {
      await tool("job_status", { waitSeconds: 1 });
      log = rt.jobs.running()?.log.join("\n") ?? log;
    }
    assert.match(log, /a wither skeleton at the opening: could not shut it \(1 64 0: [^)]*\): striking it with the shield up/, log);
    assert.equal(log.match(/could not shut it/g)!.length, 1, "said once");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("fight in the Nether keeps a health limit of 6 when asked for less", async () => {
  const h = setup();
  try {
    const { world, tool, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:stone_sword", 1, 0);
    world.player.health = 5;
    world.mobs.push({ uuid: "mc", type: "minecraft:magma_cube", x: 8.5, y: 64, z: 0.5, health: 20 });
    // D4 (12-18 01:49, 02:40) fought on to health 1 in the Nether and died in both
    const out = await tool("fight", { radius: 16, minHealth: 1, maxSeconds: 10, waitSeconds: 20 }).catch((e: Error) => e.message);
    assert.match(out, /minHealth 1 raised to 6 in the Nether/, out);
    assert.match(out, /stopped for safety: health 5\/20 \(limit 6\)/, out);
    // in the Overworld the limit asked for stands
    world.player.dimension = "minecraft:overworld";
    const there = await tool("fight", { radius: 16, minHealth: 1, maxSeconds: 10, waitSeconds: 20 }).catch((e: Error) => e.message);
    assert.doesNotMatch(there, /raised to/, there);
    void rt;
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand goes down under the stand when a wither skeleton in the opening keeps it from shutting", async () => {
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, tool, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.gravity = true;
    world.followY = true;
    // a stand on rock: bricks from y 58 up to the floor at 63
    for (let x = -3; x <= 6; x++) for (let z = -3; z <= 3; z++) for (let y = 58; y <= 63; y++) world.set({ x, y, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_pickaxe", 1, 3);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: 5.5, y: 65, z: 0.5, health: 200 });
    const out = await tool("blaze_stand", { maxSeconds: 40, waitSeconds: 2 });
    assert.match(out, /a pocket here at 0 64 0 open toward the blaze/);
    // in the opening itself (D2 12-17 23:58: could not shut it, died striking it)
    world.mobs.push({ uuid: "w1", type: "minecraft:wither_skeleton", x: 1.5, y: 64, z: 0.5, health: 2000 });
    let log = "";
    for (let i = 0; i < 10 && !/went down two blocks/.test(log); i++) {
      await tool("job_status", { waitSeconds: 1 });
      log = rt.jobs.running()?.log.join("\n") ?? log;
    }
    assert.match(log, /a wither skeleton in the opening: went down two blocks under the stand to 0 62 0 and roofed it over until it goes/, log);
    assert.equal(Math.floor(world.player.y), 62, "down under the stand");
    assert.ok(world.blocks.get("0,64,0"), "a block over the head");
    // it goes: back up into the stand
    world.mobs = world.mobs.filter((m) => m.uuid !== "w1");
    for (let i = 0; i < 15 && !/back up into the stand/.test(log); i++) {
      const st = await tool("job_status", { waitSeconds: 1 });
      log = rt.jobs.running()?.log.join("\n") ?? st;
    }
    assert.match(log, /the wither skeleton went: back up into the stand/, log);
    assert.equal(Math.floor(world.player.y), 64, "back in the stand");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand goes down under the stand to heal when its opening will not shut", async () => {
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, tool, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.gravity = true;
    world.followY = true;
    for (let x = -3; x <= 6; x++) for (let z = -3; z <= 3; z++) for (let y = 58; y <= 63; y++) world.set({ x, y, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_pickaxe", 1, 3).give("minecraft:bread", 8, 4);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: 5.5, y: 65, z: 0.5, health: 200 });
    const out = await tool("blaze_stand", { maxSeconds: 60, waitSeconds: 2 });
    assert.match(out, /a pocket here at 0 64 0 open toward the blaze/);
    // the opening takes no block (150 times "could not close the opening" in the practice runs of 12-17/18)
    world.passBeforePlace.set("1,64,0", 999).set("1,65,0", 999);
    world.player.health = 9;
    let log = "";
    for (let i = 0; i < 30 && !/went down two blocks/.test(log); i++) {
      await tool("job_status", { waitSeconds: 1 });
      log = rt.jobs.running()?.log.join("\n") ?? log;
    }
    assert.match(log, /could not close the opening/, log);
    assert.match(log, /health 9 with the opening open: went down two blocks under the stand to 0 62 0 and roofed it over to heal/, log);
    assert.equal(Math.floor(world.player.y), 62, "down under the stand");
    world.player.health = 19;
    for (let i = 0; i < 15 && !/back up into the stand/.test(log); i++) {
      const st = await tool("job_status", { waitSeconds: 1 });
      log = rt.jobs.running()?.log.join("\n") ?? st;
    }
    assert.match(log, /healed from 9 to 19 under the stand/, log);
    assert.match(log, /healed: back up into the stand/, log);
    assert.equal(Math.floor(world.player.y), 64, "back in the stand");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand goes down under the stand when it is still hurt in the shut stand", async () => {
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, tool, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.gravity = true;
    world.followY = true;
    for (let x = -3; x <= 6; x++) for (let z = -3; z <= 3; z++) for (let y = 58; y <= 63; y++) world.set({ x, y, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_pickaxe", 1, 3).give("minecraft:bread", 8, 4);
    world.player.food = 20;
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: 5.5, y: 65, z: 0.5, health: 200 });
    const out = await tool("blaze_stand", { maxSeconds: 60, waitSeconds: 2 });
    assert.match(out, /a pocket here at 0 64 0 open toward the blaze/);
    world.player.health = 11;
    let log = "";
    for (let i = 0; i < 30 && !/closed the opening to heal inside/.test(log); i++) {
      await tool("job_status", { waitSeconds: 1 });
      log = rt.jobs.running()?.log.join("\n") ?? log;
    }
    assert.match(log, /closed the opening to heal inside/, log);
    // hurt on inside with nothing open or burning (D2 12-18 09:44: 11.6 to 0)
    world.player.health = 6;
    for (let i = 0; i < 30 && !/went down two blocks/.test(log); i++) {
      await tool("job_status", { waitSeconds: 1 });
      log = rt.jobs.running()?.log.join("\n") ?? log;
    }
    assert.match(log, /hurt in the shut stand \(health 11\.0 → 6\.0\): open none; no fire round/, log);
    assert.match(log, /health 6 and still hurt in the shut stand: went down two blocks under the stand to 0 62 0 and roofed it over to heal/, log);
    assert.equal(Math.floor(world.player.y), 62, "down under the stand");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand shuts its opening while a wither skeleton stands at it, and opens it again when it goes", async () => {
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -3; x <= 6; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: 5.5, y: 65, z: 0.5, health: 200 });
    const out = await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 2 });
    assert.match(out, /a pocket here at 0 64 0 open toward the blaze/);
    world.mobs.push({ uuid: "w1", type: "minecraft:wither_skeleton", x: 2.5, y: 64, z: 0.5, health: 20 });
    setTimeout(() => {
      const i = world.mobs.findIndex((m) => m.uuid === "w1");
      if (i >= 0) world.mobs.splice(i, 1);
    }, 2500);
    let later = "";
    for (let i = 0; i < 8 && !/opened it again/.test(later); i++) later = await tool("job_status", { waitSeconds: 2 });
    assert.match(later, /a wither skeleton at the opening: closed it until it goes[\s\S]*the wither skeleton went: opened it again/);
    assert.ok(!/netherrack/.test(world.blocks.get("1,64,0") ?? "air"), "the opening is open again");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand does not swing at a blaze with a zombified piglin beside it", async () => {
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -3; x <= 6; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: 5.5, y: 65, z: 0.5, health: 200 });
    await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 2 });
    world.mobs.push({ uuid: "b2", type: "minecraft:blaze", x: 1.5, y: 64, z: 0.5, health: 200 });
    world.mobs.push({ uuid: "zp", type: "minecraft:zombified_piglin", x: 1.5, y: 64, z: 1.5, health: 200 });
    for (let i = 0; i < 2; i++) await tool("job_status", { waitSeconds: 1 });
    assert.ok(!world.calls.includes("attack:b2"), "no swing at the blaze beside the piglin");
    assert.ok(!world.calls.includes("attack:zp"), "nor at the piglin");
    world.mobs = world.mobs.filter((m) => m.uuid !== "zp");
    for (let i = 0; i < 2; i++) await tool("job_status", { waitSeconds: 1 });
    assert.ok(world.calls.includes("attack:b2"), "struck the blaze once the piglin was gone");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand raises the shield toward the blazes between swings", async () => {
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -3; x <= 6; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2);
    world.give("minecraft:shield", 1, 20);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: 5.5, y: 65, z: 0.5, health: 200 });
    await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 2 });
    world.mobs.push({ uuid: "b2", type: "minecraft:blaze", x: 1.5, y: 65, z: 0.5, health: 200 });
    for (let i = 0; i < 3; i++) await tool("job_status", { waitSeconds: 1 });
    const first = world.calls.indexOf("attack:b2");
    assert.ok(first >= 0, "struck the blaze in reach");
    assert.ok(world.calls.slice(first).includes("control.startUsing"), "the shield went up after the swing");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand strikes a wither skeleton standing in its opening, shield up between swings", async () => {
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -3; x <= 6; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2);
    world.give("minecraft:shield", 1, 20);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: 5.5, y: 65, z: 0.5, health: 200 });
    const out = await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 2 });
    assert.match(out, /a pocket here at 0 64 0 open toward the blaze/);
    // in the opening itself: no block goes there
    world.mobs.push({ uuid: "w1", type: "minecraft:wither_skeleton", x: 1.5, y: 64, z: 0.5, health: 200 });
    let later = "";
    for (let i = 0; i < 4; i++) later = await tool("job_status", { waitSeconds: 1 });
    assert.doesNotMatch(later, /closed it until it goes/);
    assert.ok(world.calls.includes("attack:w1"), "struck the skeleton");
    assert.ok(world.calls.includes("control.startUsing"), "raised the shield");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand walls in where a crowd of blazes stops its walk up to them", async () => {
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -3; x <= 20; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2);
    for (let i = 0; i < 4; i++) world.mobs.push({ uuid: `bc${i}`, type: "minecraft:blaze", x: 10.5 + i, y: 65, z: 0.5, health: 200 });
    world.navFail = "moving"; // the walk up is still under way when it looks round
    const out = await tool("blaze_stand", { maxSeconds: 30, waitSeconds: 4 });
    world.navFail = undefined;
    assert.doesNotMatch(out, /\[failed\]/);
    assert.match(out, /hurt on the way up \(4 blazes within 16 blocks[^\n]*a pocket where I stand\n[\s\S]*a pocket here at 0 64 0 open toward the blaze/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("craft throws junk again from the open grid when thrown stacks come back", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.give("minecraft:cobblestone", 64, 0);
    world.give("minecraft:stick", 4, 1);
    world.give("minecraft:crafting_table", 1, 2);
    for (let s = 3; s < 36; s++) world.give(s % 2 ? "minecraft:cobbled_deepslate" : "minecraft:diorite", 64, s);
    // the thrown stacks are picked up again before the table is open
    let back = false;
    world.onBlocks = () => {
      if (back || world.slots.size >= 36) return;
      back = true;
      for (let s = 3; s < 36; s++) if (!world.slots.has(s)) world.give("minecraft:diorite", 64, s);
    };
    const out = await tool("craft_item", { item: "stone_pickaxe", count: 1, waitSeconds: 20 });
    world.onBlocks = undefined;
    assert.match(out, /\[done\]/);
    assert.match(out, /inventory full again at the grid: threw away/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine for gold crafts another stone pickaxe when the digging one breaks", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.lineOfSight = true;
    for (let x = -2; x <= 30; x++) for (let z = -4; z <= 14; z++) for (let y = 40; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    world.give("minecraft:iron_pickaxe", 1, 0);
    world.give("minecraft:cobblestone", 32, 1);
    world.give("minecraft:oak_planks", 8, 2);
    world.give("minecraft:stick", 8, 3);
    world.give("minecraft:crafting_table", 1, 4);
    // the stone pickaxe breaks a while into the job
    let reads = 0;
    let broke = false;
    world.onBlocks = () => {
      if (broke || ++reads < 40) return;
      for (const [slot, it] of world.slots) {
        if (it.id === "minecraft:stone_pickaxe") {
          world.slots.delete(slot);
          broke = true;
        }
      }
    };
    const out = await tool("branch_mine", { ores: ["gold_ore"], count: 1, y: 56, direction: "east", maxSeconds: 30, waitSeconds: 40 });
    world.onBlocks = undefined;
    assert.ok(broke, "the stone pickaxe broke");
    // the log keeps only its last lines: look at the hotbar instead
    assert.ok([...world.slots].some(([slot, it]) => slot < 9 && it.id === "minecraft:stone_pickaxe"), "a new stone pickaxe digs");
    assert.ok(![...world.slots].some(([slot, it]) => slot < 9 && it.id === "minecraft:iron_pickaxe"), "the iron one stays out of the hotbar");
    assert.doesNotMatch(out, /took the iron_pickaxe/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine takes a stone pickaxe from the inventory when one breaks with a wooden one in the hotbar", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.lineOfSight = true;
    for (let x = -2; x <= 30; x++) for (let z = -4; z <= 14; z++) for (let y = 40; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:cobblestone", 8, 1).give("minecraft:wooden_pickaxe", 1, 3).give("minecraft:stone_pickaxe", 1, 20);
    let reads = 0;
    let broke = false;
    world.onBlocks = () => {
      if (broke || ++reads < 20) return;
      world.slots.delete(0);
      broke = true;
    };
    await tool("branch_mine", { ores: ["iron_ore"], count: 1, y: 56, direction: "east", maxSeconds: 30, waitSeconds: 40 });
    world.onBlocks = undefined;
    assert.ok(broke, "the first stone pickaxe broke");
    assert.ok(![...world.slots].some(([slot, it]) => slot >= 9 && it.id === "minecraft:stone_pickaxe"), "the spare stone pickaxe left the main inventory");
    assert.ok([...world.slots].some(([slot, it]) => slot < 9 && it.id === "minecraft:stone_pickaxe"), "a stone pickaxe digs");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine looks at the ore again with a pickaxe from the inventory when the one in hand just broke", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.lineOfSight = true;
    for (let x = -2; x <= 30; x++) for (let z = -4; z <= 14; z++) for (let y = 40; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    world.set({ x: 11, y: 56, z: 1 }, "minecraft:iron_ore").set({ x: 11, y: 57, z: 1 }, "minecraft:iron_ore");
    world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:cobblestone", 8, 1).give("minecraft:stone_pickaxe", 1, 20);
    // the pickaxe in hand breaks the moment the job looks at the ore
    let broke = false;
    world.onBlocks = (positions, withTool) => {
      if (broke || !withTool || !positions.some((q) => q.x === 11 && q.z === 1 && (q.y === 56 || q.y === 57))) return;
      for (const [slot, it] of world.slots) if (slot < 9 && it.id === "minecraft:stone_pickaxe") world.slots.delete(slot);
      broke = true;
    };
    const out = await tool("branch_mine", { ores: ["iron_ore"], count: 2, y: 56, direction: "east", maxSeconds: 30, waitSeconds: 40 });
    world.onBlocks = undefined;
    assert.ok(broke, "the pickaxe broke at the ore");
    assert.match(out, /\[done\][\s\S]*broke 2\/2 iron_ore/);
    assert.doesNotMatch(out, /needs a better pickaxe/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine stops a walker that goes around instead of digging to the next step", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.lineOfSight = true;
    for (let x = -2; x <= 30; x++) for (let z = -4; z <= 14; z++) for (let y = 40; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    world.set({ x: 5, y: 57, z: 7 }, "minecraft:iron_ore").set({ x: 5, y: 58, z: 7 }, "minecraft:iron_ore");
    world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:cobblestone", 8, 1);
    let reads = 0;
    world.onBlocks = () => {
      if (++reads === 6) world.navDetour = { dx: 20, dz: 15 };
    };
    const t0 = Date.now();
    const out = await tool("branch_mine", { ores: ["iron_ore"], count: 2, y: 56, direction: "east", waitSeconds: 50 });
    world.onBlocks = undefined;
    // the log keeps only its last lines: the walk back is the sign
    assert.ok(world.paths.some((q) => (q as { timeoutSeconds?: number }).timeoutSeconds === 8), "walked back after the detour");
    assert.equal(world.navDetour, undefined);
    assert.match(out, /\[done\]/);
    assert.ok(Date.now() - t0 < 30_000, "no 17 s wait for the walker");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a job stops when the player goes through a portal", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    setTimeout(() => {
      world.player.dimension = "minecraft:the_nether";
    }, 400);
    const out = await tool("fight", { hold: true, maxSeconds: 20, waitSeconds: 15 });
    assert.match(out, /\[failed\][\s\S]*went through a portal into minecraft:the_nether/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("dig_up and travel_to bring a pickaxe kept in the main inventory into the hotbar first", async () => {
  // B1 12-28 15:04-16:12: the stone pickaxe sat in slot 29; the walker digs with the hotbar only, so travel_to found
  // "no route ... even digging" under a hill and dig_up dug by hand
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.player.x = 0.5;
    world.player.z = 0.5;
    world.player.y = 40;
    world.give("minecraft:diamond_sword", 1, 0).give("minecraft:cobblestone", 32, 1);
    world.give("minecraft:diamond_pickaxe", 1, 20).give("minecraft:stone_pickaxe", 1, 29);
    for (let y = 42; y < 64; y++) world.set({ x: 0, y, z: 0 }, "minecraft:stone");
    const out = await tool("dig_up", { maxBlocks: 6, waitSeconds: 30 });
    assert.match(out, /your stone_pickaxe was in the main inventory, where the walker does not dig with it: moved it to hotbar slot 2/);
    assert.doesNotMatch(out, /by hand/);
    assert.equal(world.slots.get(2)?.id, "minecraft:stone_pickaxe", "the cheapest pickaxe that mines stone");
    assert.equal(world.slots.get(0)?.id, "minecraft:diamond_sword", "the item in hand stays");
    assert.equal(world.slots.get(20)?.id, "minecraft:diamond_pickaxe");
    assert.equal(world.paths[0]!.timeoutSeconds, 60, "the hop of a pickaxe, not of bare hands");

    world.slots.delete(2);
    world.give("minecraft:stone_pickaxe", 1, 29);
    const went = await tool("travel_to", { x: 6, y: world.player.y, z: 0.5, waitSeconds: 30 });
    assert.match(went, /your stone_pickaxe was in the main inventory[\s\S]*moved it to hotbar slot 2/);
    assert.equal(world.slots.get(2)?.id, "minecraft:stone_pickaxe");
    world.slots.delete(2);
    world.give("minecraft:stone_pickaxe", 1, 29);
    const walked = await tool("travel_to", { x: 0.5, y: world.player.y, z: 0.5, allowDig: false, waitSeconds: 30 });
    assert.doesNotMatch(walked, /main inventory/, "a walk that digs nothing leaves the inventory alone");
    assert.equal(world.slots.get(29)?.id, "minecraft:stone_pickaxe");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("dig_up with a pickaxe in a pocket of gravel digs its step block by block where the walker turns away", async () => {
  // B1 12-28 16:12 at 460 88 1625 under a hill: gravel in the columns east, south and north, no floor west, and every
  // walker request refused; travel_to's climb-out and dig_up both ended "no way up"
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.player.x = 0.5;
    world.player.z = 0.5;
    world.player.y = 40;
    world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:cobblestone", 32, 1);
    for (let x = -12; x <= 12; x++) for (let z = -12; z <= 12; z++) for (let y = 39; y <= 56; y++) {
      if (!(x === 0 && z === 0 && (y === 40 || y === 41))) world.set({ x, y, z }, "minecraft:stone");
    }
    for (const [gx, gz] of [[1, 0], [0, 1], [0, -1]]) for (let y = 41; y <= 42; y++) world.set({ x: gx!, y, z: gz! }, "minecraft:gravel");
    world.set({ x: -1, y: 39, z: 0 }, "minecraft:air");
    world.noPath = () => world.paths[world.paths.length - 1]!.allowDig === true;
    const out = await tool("dig_up", { maxBlocks: 6, waitSeconds: 30 });
    assert.match(out, /the walker found no step up at 0 40 0: digging the staircase block by block/);
    assert.match(out, /\[done\][\s\S]*climbed 6 blocks/);
    assert.doesNotMatch(out, /no pickaxe/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("dig_up by hand digs its staircase block by block", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.player.x = 0.5;
    world.player.z = 0.5;
    world.player.y = 40;
    // solid rock all round, no pickaxe and no pillar blocks
    for (let x = -12; x <= 12; x++) for (let z = -12; z <= 12; z++) for (let y = 39; y <= 56; y++) {
      if (!(x === 0 && z === 0 && (y === 40 || y === 41))) world.set({ x, y, z }, "minecraft:stone");
    }
    // gravel over every first step: it digs it out rather than turning away
    for (const [gx, gz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) world.set({ x: gx!, y: 43, z: gz! }, "minecraft:gravel");
    const out = await tool("dig_up", { maxBlocks: 6, waitSeconds: 30 });
    assert.match(out, /no pickaxe: digging a staircase by hand from 0 40 0/);
    assert.match(out, /climbed 6 blocks/);
    assert.ok(world.paths.length > 0 && world.paths.every((p) => p.allowDig === false), "no walker search with digging");
    assert.ok(Math.abs(world.player.x) <= 7 && Math.abs(world.player.z) <= 7, "stayed by the column");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("travel_to a place far above climbs in short hops near its column", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.player.y = 20;
    // the walker finds no path straight up to it in one go
    world.unreachable.add("3,64,0");
    const out = await tool("travel_to", { x: 3, y: 64, z: 0, waitSeconds: 40 });
    const ys = world.paths.map((p) => Math.floor(Number(p.y)));
    assert.ok(ys.includes(28) && ys.includes(36), `went up step by step (${ys.join(" ")}): ${out}`);
    assert.ok(world.paths.every((p) => Math.abs(Number(p.x)) <= 6 && Math.abs(Number(p.z)) <= 6), "within a few blocks of the column");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("travel_to a place far below goes down a staircase", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    // the walker finds no path straight down to it in one go
    world.unreachable.add("3,20,0");
    const out = await tool("travel_to", { x: 3, y: 20, z: 0, waitSeconds: 40 });
    const ys = world.paths.map((p) => Math.floor(Number(p.y)));
    assert.ok(ys.includes(56) && ys.includes(48) && ys.includes(40), `went down step by step (${ys.join(" ")}): ${out}`);
    assert.ok(world.player.y <= 28, `ended low (y ${world.player.y})`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("travel_to digs straight down off a spot it finds no path from", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.strandedAbove = 70;
    world.gravity = true;
    for (let y = 40; y <= 89; y++) world.set({ x: 0, y, z: 0 }, "minecraft:oak_log");
    for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) if (x || z) for (let y = 40; y <= 63; y++) world.set({ x, y, z }, "minecraft:dirt");
    Object.assign(world.player, { x: 0.5, y: 90, z: 0.5 });
    world.give("minecraft:stone_axe", 1, 0).give("minecraft:cobblestone", 16, 2);
    let out = await tool("travel_to", { x: 120, y: 64, z: 0, waitSeconds: 50 });
    for (let k = 0; k < 10 && /\[running\]/.test(out); k++) out = await tool("job_status", { waitSeconds: 50 });
    // R2 (12-17 15:43) stood at y 94 over ground at y 70, found no path anywhere, walked off with set_movement and died
    assert.match(out, /dug straight down 4 blocks where it stood/);
    assert.match(out, /\[done\][\s\S]*arrived near 120 64 0/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("travel_to digs a staircase down when the walker finds no path down", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.noPathDown = true;
    for (let x = -4; x <= 30; x++) for (let z = -3; z <= 3; z++) for (let y = 40; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:stone_pickaxe", 1, 1).give("minecraft:cobblestone", 16, 2);
    let out = await tool("travel_to", { x: 3, y: 50, z: 0, waitSeconds: 50 });
    for (let k = 0; k < 6 && /\[running\]/.test(out); k++) out = await tool("job_status", { waitSeconds: 50 });
    assert.match(out, /no path down to 3 50 0: digging a staircase down to y 50, heading east/);
    assert.match(out, /\[done\][\s\S]*arrived near 3 50 0/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("travel_to spirals its staircase down around the target instead of running past it", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.noPathDown = true;
    for (let x = -30; x <= 30; x++) for (let z = -30; z <= 30; z++) for (let y = 30; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:stone_pickaxe", 1, 1).give("minecraft:cobblestone", 16, 2);
    let out = await tool("travel_to", { x: 3, y: 36, z: 0, waitSeconds: 50 });
    for (let k = 0; k < 10 && /\[running\]/.test(out); k++) out = await tool("job_status", { waitSeconds: 50 });
    assert.match(out, /digging a staircase down to y 36/);
    let far = 0;
    for (let x = -30; x <= 30; x++) for (let z = -30; z <= 30; z++) for (let y = 36; y <= 63; y++) {
      if (world.blocks.get(`${x},${y},${z}`) !== "minecraft:stone") far = Math.max(far, Math.abs(x - 3), Math.abs(z));
    }
    assert.ok(far <= 5, `dug at most a few blocks to the side of the target (${far}): ${out}`);
    assert.match(out, /\[done\][\s\S]*arrived near 3 36 0/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("travel_to says why the staircase down stopped", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.noPathDown = true;
    for (let x = -4; x <= 30; x++) for (let z = -3; z <= 3; z++) for (let y = 40; y <= 63; y++) world.set({ x, y, z }, y === 61 ? "minecraft:lava" : "minecraft:stone");
    world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:cobblestone", 16, 2);
    let out = await tool("travel_to", { x: 3, y: 50, z: 0, waitSeconds: 50 });
    for (let k = 0; k < 6 && /\[running\]/.test(out); k++) out = await tool("job_status", { waitSeconds: 50 });
    assert.match(out, /\[failed\][\s\S]*the staircase down stopped: blocked on every side on the way down \(.*turned from lava/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("dig_up climbs a staircase when no hop up works", async () => {
  const h = setup();
  try {
    const { world, rt, tool } = h;
    world.followY = true;
    world.noPathUp = true;
    world.player.y = 50;
    for (let x = -12; x <= 12; x++) for (let z = -12; z <= 12; z++) for (let y = 52; y <= 62; y++) world.set({ x, y, z }, "minecraft:stone");
    rt.map.upsert(await rt.world(), "minecraft:overworld", [{ cx: 0, cz: 0, y: 64 }]);
    const out = await tool("dig_up", { maxBlocks: 40, waitSeconds: 50 });
    assert.match(out, /no hop up at 0 50 0: climbing a staircase instead/);
    assert.match(out, /\[done\]/);
    assert.ok(world.player.y >= 60, `climbed (y ${world.player.y})`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a hunt started underground climbs out before searching", async () => {
  const h = setup();
  try {
    const { world, rt, tool } = h;
    world.followY = true;
    for (let y = 51; y <= 62; y++) world.set({ x: 0, y, z: 0 }, "minecraft:stone");
    world.player.y = 50;
    world.give("minecraft:iron_pickaxe", 1, 0);
    rt.map.upsert(await rt.world(), "minecraft:overworld", [{ cx: 0, cz: 0, y: 64 }]);
    const out = await tool("fight", { types: ["cow"], radius: 8, seek: 1, maxSeconds: 30, waitSeconds: 40 });
    assert.match(out, /underground \(y 50, surface about y 64\): climbing out before searching/);
    assert.ok(world.player.y > 60, `climbed out (y ${world.player.y})`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a hunt's search legs do not swim", async () => {
  const h = setup(new FakeWorld({ radius: 200 }));
  try {
    const { world, tool } = h;
    await tool("fight", { types: ["cow"], radius: 8, seek: 2, maxSeconds: 30, waitSeconds: 40 });
    const legs = world.paths.filter((q) => (q as { reachRadius?: number }).reachRadius === undefined || (q as { reachRadius?: number }).reachRadius! >= 2);
    assert.ok(legs.length > 0, "searched");
    assert.ok(legs.every((q) => (q as { allowSwim?: boolean }).allowSwim === false), JSON.stringify(legs));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a seeking hunt walks to the animals it sees beyond its radius before any blind leg", async () => {
  const h = setup(new FakeWorld({ radius: 200 }));
  try {
    const { world, rt, tool } = h;
    world.give("minecraft:stone_sword", 1, 0);
    // E1 12-30: legs looked only within 12 at their ends and walked past herds in sight; the first leg goes away from them
    rt.kv.set(await rt.world(), "fight.seekHeading", 180);
    world.mobs.push({ uuid: "w1", type: "minecraft:sheep", kind: "passive", x: 36.5, y: 64, z: 4.5, health: 8, drop: "minecraft:white_wool" });
    world.mobs.push({ uuid: "w2", type: "minecraft:sheep", kind: "passive", x: 40.5, y: 64, z: 8.5, health: 8, drop: "minecraft:white_wool" });
    // one deep below (a cave's): not walked to
    world.mobs.push({ uuid: "c1", type: "minecraft:sheep", kind: "passive", x: -30.5, y: 30, z: 0.5, health: 8 });
    let out = await tool("fight", { types: ["sheep"], radius: 12, seek: 2, maxSeconds: 60, waitSeconds: 50 });
    // Under load (2027-01-02: nine render clients, CPU at 91%) the two legs take past the first wait: wait on to the end.
    if (/\[running\]/.test(out)) out = await tool("job_status", { waitSeconds: 50 });
    assert.match(out, /\[done\]/);
    assert.ok(world.calls.includes("attack:w1") && world.calls.includes("attack:w2"), `went over and hit both: ${out}`);
    assert.ok(!world.calls.includes("attack:c1"), "left the one in the cave");
    assert.match(out, /2 targets killed or gone/);
    assert.ok((world.paths[0] as { x: number }).x > 20, `the first walk went to the sheep, not off the other way: ${JSON.stringify(world.paths.slice(0, 3))}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a hunt for animals stops when pillagers are about", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.give("minecraft:stone_sword", 1, 0);
    world.mobs.push({ uuid: "c1", type: "minecraft:cow", kind: "passive", x: 4.5, y: 64, z: 0.5, health: 10 });
    world.mobs.push({ uuid: "p1", type: "minecraft:pillager", x: -10.5, y: 64, z: 3.5, health: 24 });
    world.mobs.push({ uuid: "p2", type: "minecraft:pillager", x: -12.5, y: 64, z: 4.5, health: 24 });
    const out = await tool("fight", { types: ["cow"], radius: 12, maxSeconds: 20, waitSeconds: 30 });
    assert.match(out, /failed/);
    assert.match(out, /stopped: 2 pillagers within 24 blocks/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a hunt for fish goes to one seen further off", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.give("minecraft:stone_sword", 1, 0);
    world.mobs.push({ uuid: "s1", type: "minecraft:salmon", kind: "passive", x: 30.5, y: 64, z: 0.5, health: 3 });
    const out = await tool("fight", { types: ["salmon"], radius: 12, maxSeconds: 40, waitSeconds: 50 });
    assert.match(out, /\[done\]/);
    assert.ok(world.calls.includes("attack:s1"), "went over and hit the salmon");
    assert.ok(!world.mobs.some((m) => m.uuid === "s1"), "the salmon was killed");
    // its drop floats up five blocks and drifts two over: still picked up (R2 12-15: 15 salmon killed, 1 taken)
    world.mobs.push({ uuid: "s2", type: "minecraft:salmon", kind: "passive", x: world.player.x + 3, y: 63, z: world.player.z, health: 3, drop: "minecraft:salmon", dropAt: { x: 2, y: 5, z: 1 } });
    const fished = await tool("fight", { types: ["salmon"], radius: 12, maxSeconds: 20, waitSeconds: 30 });
    assert.match(fished, /\[done\]/);
    assert.equal(world.count("minecraft:salmon"), 1, `the floating salmon was picked up: ${fished} ${JSON.stringify(world.drops)} ${JSON.stringify(world.player)}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a long hunt for meat turns to a shoal seen on the way after three empty legs", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.give("minecraft:stone_sword", 1, 0);
    for (const [i, dx] of [12, 16, 20].entries()) world.mobs.push({ uuid: `s${i}`, type: "minecraft:salmon", kind: "passive", x: dx + 0.5, y: 64, z: 0.5, health: 3 });
    const out = await tool("fight", { types: ["cow", "pig"], radius: 8, seek: 8, maxSeconds: 120, waitSeconds: 50 });
    assert.match(out, /no cow\/pig found: going after the 3 salmon\/cod seen on the way instead/);
    assert.ok(!/leg 5/.test(out), "did not walk the other legs first");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a far walk from underground to a target deep down climbs out first too", async () => {
  const h = setup();
  try {
    const { world, rt, tool } = h;
    world.followY = true;
    for (let y = 51; y <= 62; y++) world.set({ x: 0, y, z: 0 }, "minecraft:stone");
    world.player.y = 50;
    world.give("minecraft:iron_pickaxe", 1, 0);
    rt.map.upsert(await rt.world(), "minecraft:overworld", [{ cx: 0, cz: 0, y: 64 }, { cx: 12, cz: 0, y: 64 }]);
    const out = await tool("travel_to", { x: 200, y: 20, z: 0, waitSeconds: 1 });
    await new Promise((r) => setTimeout(r, 1500));
    const st = await tool("job_status", { waitSeconds: 0 });
    assert.match(out + st, /underground \(y 50, surface about y 64\) with \d+ ?m to go: climbing out first/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("sleep_in_bed breaks the flowers that take the clicks meant for the bed", async () => {
  // B1 12-28 11:52: its bed by the spawn portal stood among peonies and rose bushes; every click answered "air Pass"
  const h = setup();
  try {
    const { world, tool } = h;
    world.plantsHideBeds = true;
    world.set({ x: 2, y: 64, z: 0 }, "minecraft:white_bed[part=foot,facing=east]");
    world.set({ x: 3, y: 64, z: 0 }, "minecraft:white_bed[part=head,facing=east]");
    world.set({ x: 2, y: 64, z: 1 }, "minecraft:peony[half=lower]").set({ x: 2, y: 65, z: 1 }, "minecraft:peony[half=upper]");
    world.set({ x: 3, y: 64, z: -1 }, "minecraft:rose_bush[half=lower]");
    const out = await tool("sleep_in_bed", { waitSeconds: 40 });
    assert.match(out, /\[done\][\s\S]*sleeping in the white_bed/);
    assert.match(out, /broke [23] plants where the bed goes/);
    assert.ok(!world.blocks.has("3,64,-1"), "the rose bush is gone");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("sleep_in_bed walks from the water's edge to a dry spot and places the bed there", async () => {
  // B1 12-28 12:05: "no bed room to the north/south/west/east: water or lava", and the night went to the model
  const h = setup();
  try {
    const { world, tool } = h;
    for (let x = -10; x <= 10; x++) for (let z = -10; z <= 10; z++) {
      world.set({ x, y: 63, z }, "minecraft:grass_block");
      if (Math.abs(x) <= 2 && Math.abs(z) <= 2 && (x !== 0 || z !== 0)) world.set({ x, y: 64, z }, "minecraft:water[level=0]");
    }
    world.give("minecraft:white_bed", 1, 3);
    const out = await tool("sleep_in_bed", { waitSeconds: 50 });
    assert.match(out, /\[done\][\s\S]*sleeping in the white_bed/);
    assert.match(out, /no bed room to the north: water or lava[\s\S]*no room for the bed here[\s\S]*going to/);
    assert.equal(world.count("minecraft:white_bed"), 0, "the bed was placed");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("sleep_in_bed fights off the monsters that keep the player awake, and takes its bed back when it gives up", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.monstersWake = true;
    world.give("minecraft:diamond_sword", 1, 0);
    world.give("minecraft:white_bed", 1, 3);
    world.mobs.push({ uuid: "z1", type: "minecraft:zombie", x: 3.5, y: 64, z: 3.5, health: 20 });
    const out = await tool("sleep_in_bed", { waitSeconds: 50 });
    assert.match(out, /\[done\][\s\S]*sleeping in the white_bed/);
    assert.match(out, /monsters nearby": fighting them off \(1\/2\)/);
    assert.equal(world.mobs.length, 0, "the zombie is dead");
    // Monsters it cannot get at (in a cave below): after two fights the job fails, and the bed it placed comes back.
    const far = setup();
    far.world.sleepRefusal = "You may not rest now; there are monsters nearby";
    far.world.give("minecraft:white_bed", 1, 3);
    const refused = await far.tool("sleep_in_bed", { waitSeconds: 50 });
    assert.match(refused, /\[failed\][\s\S]*monsters nearby[\s\S]*the bed is back in your inventory/);
    assert.equal(far.world.count("minecraft:white_bed"), 1, "the bed is back");
    await far.rt.jobs.cancel().catch(() => undefined);
    far.rt.close();
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("sleep_in_bed finds a bed beside the player that the scan left out", async () => {
  // R2 12-18 and 12-19: at its own respawn bed, "no bed within 24 blocks" seven times
  const h = setup();
  try {
    const { world, tool } = h;
    world.hiddenPois = true;
    world.set({ x: 2, y: 64, z: 0 }, "minecraft:white_bed[part=foot,facing=east]");
    world.set({ x: 3, y: 64, z: 0 }, "minecraft:white_bed[part=head,facing=east]");
    const out = await tool("sleep_in_bed", { waitSeconds: 30 });
    assert.match(out, /using the white_bed at 3 64 0/);
    assert.doesNotMatch(out, /no bed within 24 blocks/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("cast_portal fills an empty bucket at still water in sight before it looks for lava", async () => {
  // R2 12-19 03:29: seven minutes by a pond with two empty buckets, scooping by hand, and never a water bucket
  const h = setup();
  try {
    const { world, tool } = h;
    world.set({ x: 3, y: 63, z: 0 }, "minecraft:water[level=0]");
    world.give("minecraft:bucket", 2, 1).give("minecraft:flint_and_steel", 1, 2).give("minecraft:cobblestone", 64, 3);
    const out = await tool("cast_portal", { searchRadius: 0, waitSeconds: 30 });
    assert.match(out, /filled a bucket with water at 3 63 0/);
    assert.match(out, /\[failed\][\s\S]*no lava source in sight/);
    assert.equal(world.count("minecraft:water_bucket"), 1);
    assert.equal(world.count("minecraft:bucket"), 1);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a crafting table that lands off the cell aimed at is found, not taken for missing", async () => {
  // 12-11 to 12-19: "no crafting_table in inventory" with the table just placed beside the player, a dozen times
  const h = setup();
  try {
    const { world, tool } = h;
    world.placeShift = { x: 0, y: 1, z: 0 };
    world.give("minecraft:crafting_table", 1).give("minecraft:cobblestone", 3).give("minecraft:stick", 2);
    const out = await tool("craft_item", { item: "stone_pickaxe", waitSeconds: 30 });
    assert.match(out, /\[done\][\s\S]*placed crafting_table at -?\d+ 65 -?\d+/);
    assert.equal(world.count("minecraft:stone_pickaxe"), 1);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a long walk under open sky below a hill in the same chunk does not climb out", async () => {
  // R2 12-19 00:25: by a village under a slope the chunk's surface was 20 blocks up; it dug up into the hill
  const h = setup();
  try {
    const { world, rt, tool } = h;
    world.followY = true;
    world.set({ x: 0, y: 64, z: 0 }, "minecraft:stone");
    world.player.y = 65; // on open ground; the chunk's surface (a hill) is 20 blocks higher
    world.give("minecraft:iron_pickaxe", 1, 0);
    rt.map.upsert(await rt.world(), "minecraft:overworld", [{ cx: 0, cz: 0, y: 85 }, { cx: 6, cz: 0, y: 85 }]);
    const out = await tool("travel_to", { x: 100, y: 65, z: 0, waitSeconds: 1 });
    await new Promise((r) => setTimeout(r, 1500));
    const st = await tool("job_status", { waitSeconds: 0 });
    assert.doesNotMatch(out + st, /climbing out first/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a long walk started underground climbs out first", async () => {
  const h = setup();
  try {
    const { world, rt, tool } = h;
    world.followY = true;
    for (let y = 51; y <= 62; y++) world.set({ x: 0, y, z: 0 }, "minecraft:stone");
    world.player.y = 50;
    world.give("minecraft:iron_pickaxe", 1, 0);
    rt.map.upsert(await rt.world(), "minecraft:overworld", [{ cx: 0, cz: 0, y: 64 }, { cx: 6, cz: 0, y: 64 }]);
    const out = await tool("travel_to", { x: 100, y: 64, z: 0, waitSeconds: 50 });
    assert.match(out, /underground \(y 50, surface about y 64\) with \d+ ?m to go: climbing out first/);
    assert.ok(!world.paths.some((p) => (p.y as number) < 60 && (p.x as number) > 10), "walked on the surface, not through the ground");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine starts its staircase under land, not under the sea", async () => {
  const h = setup();
  try {
    const { world, rt, tool } = h;
    const w = await rt.world();
    rt.map.upsert(w, "minecraft:overworld", [
      { cx: 0, cz: 0, y: undefined, biome: "minecraft:cold_ocean" },
      { cx: 1, cz: 0, y: undefined, biome: "minecraft:cold_ocean" },
      { cx: 2, cz: 0, y: 64, biome: "minecraft:plains" },
      { cx: 9, cz: 0, y: 64, biome: "minecraft:plains" },
    ]);
    world.give("minecraft:stone_pickaxe", 1, 0);
    await tool("branch_mine", { ores: ["iron_ore"], count: 1, y: 56, maxSeconds: 30, waitSeconds: 40 });
    const log = rt.jobs.get()!.log.join(" / ");
    assert.match(log, /the cold_ocean is over this spot: going to land at 40 64 8 \(plains\)/, log);
    assert.ok(world.player.x > 30, `went toward the land first (x ${world.player.x})`);
    // nothing mapped but sea: it says so instead of digging
    rt.map.upsert(w, "minecraft:overworld", [{ cx: 2, cz: 0, y: undefined, biome: "minecraft:ocean" }, { cx: 9, cz: 0, y: undefined, biome: "minecraft:ocean" }]);
    world.player.x = 0.5;
    world.player.z = 0.5;
    const out = await tool("branch_mine", { ores: ["iron_ore"], count: 1, y: 56, maxSeconds: 30, waitSeconds: 40 });
    assert.match(out, /\[failed\][\s\S]*no land is mapped within 128 blocks/);
    // deep down (under the sea floor) it digs where it is
    world.player.y = 20;
    await tool("branch_mine", { ores: ["iron_ore"], count: 1, y: 12, maxSeconds: 30, waitSeconds: 20 });
    assert.ok(!rt.jobs.get()!.log.some((l) => /over this spot/.test(l)));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine goes down for lava with pickaxes below the ore's tier", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    for (let x = -10; x <= 20; x++) for (let z = -4; z <= 20; z++) for (let y = 50; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    world.set({ x: 12, y: 56, z: 0 }, "minecraft:lava[level=0]");
    world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:cobblestone", 16, 2);
    assert.match(await tool("branch_mine", { ores: ["diamond_ore"], count: 1, y: 56, waitSeconds: 30 }), /\[failed\][\s\S]*cannot mine diamond_ore/);
    let out = await tool("branch_mine", { ores: ["diamond_ore"], count: 1, y: 56, stopAtLava: true, waitSeconds: 50 });
    for (let k = 0; k < 2 && /\[running\]/.test(out); k++) out = await tool("job_status", { waitSeconds: 50 });
    assert.match(out, /going down for the lava only/);
    assert.match(out, /\[done\][\s\S]*lava in sight at 12 56 0/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine ends when the staircase down already gave the ore", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.lineOfSight = true;
    for (let x = -10; x <= 10; x++) for (let z = -4; z <= 40; z++) for (let y = 30; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    world.set({ x: 1, y: 60, z: 4 }, "minecraft:iron_ore");
    world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:stone_pickaxe", 1, 1).give("minecraft:cobblestone", 16, 2);
    let out = await tool("branch_mine", { ores: ["iron_ore"], count: 1, y: 36, direction: "south", waitSeconds: 50 });
    for (let k = 0; k < 2 && /\[running\]/.test(out); k++) out = await tool("job_status", { waitSeconds: 50 });
    assert.match(out, /\[done\][\s\S]*done: \d+ blocks down to y (\d+), 0 blocks of tunnel; broke 1\/1/);
    assert.ok(world.player.y > 40, `stopped on the way down (y ${world.player.y})`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine crafts a stone pickaxe on the spot when the one in hand wears out", async () => {
  const h = setup();
  try {
    const { world, rt, tool } = h;
    world.followY = true;
    world.lineOfSight = true;
    for (let x = -30; x <= 30; x++) for (let z = -4; z <= 30; z++) for (let y = 50; y <= 62; y++) world.set({ x, y, z }, "minecraft:stone");
    world.player.y = 56;
    world.set({ x: 1, y: 56, z: 12 }, "minecraft:iron_ore");
    world.slots.set(0, { id: "minecraft:stone_pickaxe", count: 1, damage: 125, maxDamage: 131 });
    world.give("minecraft:stick", 4, 6).give("minecraft:crafting_table", 1, 7).give("minecraft:cobblestone", 8, 5);
    let out = await tool("branch_mine", { ores: ["iron_ore"], count: 1, y: 56, direction: "south", maxSeconds: 30, waitSeconds: 50 });
    for (let k = 0; k < 2 && /\[running\]/.test(out); k++) out = await tool("job_status", { waitSeconds: 50 });
    const log = rt.jobs.get()!.log;
    assert.ok(log.some((l) => /nearly worn out \(6 uses left\): crafted a stone_pickaxe here and went on/.test(l)), log.join("\n"));
    assert.doesNotMatch(out, /\[failed\][\s\S]*nearly worn out/);
    // without sticks or wood it stops as before
    world.slots.clear();
    world.slots.set(0, { id: "minecraft:stone_pickaxe", count: 1, damage: 125, maxDamage: 131 });
    world.give("minecraft:cobblestone", 8, 1);
    assert.match(await tool("branch_mine", { ores: ["iron_ore"], count: 1, y: 56, waitSeconds: 30 }), /\[failed\][\s\S]*nearly worn out/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine goes on from where the player stands when it cannot get back onto the tunnel", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.lineOfSight = true;
    for (let x = -30; x <= 30; x++) for (let z = -4; z <= 30; z++) for (let y = 50; y <= 62; y++) world.set({ x, y, z }, "minecraft:stone");
    world.player.y = 56;
    world.set({ x: 3, y: 56, z: 8 }, "minecraft:iron_ore");
    world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:stone_pickaxe", 1, 1).give("minecraft:cobblestone", 16, 2);
    // A step of the walker leaves the player two blocks east of the tunnel, and no path leads back to x 0.
    const call = world.call.bind(world);
    let walks = 0;
    world.call = (async (method: string, params?: Record<string, unknown>) => {
      const r = await call(method, params);
      if (method === "nav.pathTo" && ++walks === 2) {
        world.player.x += 2;
        for (let z = -2; z <= 30; z++) world.unreachable.add(`0,56,${z}`);
      }
      return r;
    }) as typeof world.call;
    let out = await tool("branch_mine", { ores: ["iron_ore"], count: 1, y: 56, direction: "south", length: 20, maxSeconds: 40, waitSeconds: 50 });
    for (let k = 0; k < 4 && /\[running\]/.test(out); k++) out = await tool("job_status", { waitSeconds: 50 });
    assert.match(out, /\[done\][\s\S]*broke 1\/1/);
    assert.ok(h.rt.jobs.get()!.log.some((l) => /off the tunnel at 2 56 \d+ \(meant to be at 0 56 \d+\): going on from here/.test(l)), "went on from where it stood");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a hunt turns toward land that goes on, away from the sea further out", async () => {
  const h = setup();
  try {
    const { rt, tool } = h;
    const w = await rt.world();
    // Dry for the first leg east (heading 0 = +x), the sea from 96 blocks on; land everywhere else.
    rt.map.upsert(w, "minecraft:overworld", Array.from({ length: 20 }, (_, i) => ({ cx: i + 6, cz: 0, y: 62, biome: "minecraft:ocean" })));
    rt.kv.set(w, "fight.seekHeading", 0);
    await tool("fight", { types: ["cow"], radius: 8, seek: 1, maxSeconds: 30, waitSeconds: 40 });
    assert.ok(rt.jobs.get()!.log.some((l) => /leg 1: the sea further on that way, turning/.test(l)), rt.jobs.get()!.log.join(" / "));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a hunt turns away from ground an earlier search found empty", async () => {
  const h = setup();
  try {
    const { world, rt, tool } = h;
    const w = await rt.world();
    rt.kv.set(w, "fight.seekHeading", 0);
    rt.kv.set(w, "fight.emptySpots", [{ x: 64, z: 0, t: Date.now() }, { x: 60, z: 10, t: Date.now() }]);
    const out = await tool("fight", { types: ["cow"], radius: 8, seek: 1, maxSeconds: 30, waitSeconds: 40 });
    assert.match(out, /leg 1: searched ground that way, turning/);
    assert.ok(world.paths.length > 0, "a leg was walked");
    // turned to 315 (the unsearched side), then the empty search moved the next one on by 137.5
    assert.equal(rt.kv.get<number>(w, "fight.seekHeading"), (315 + 137.5) % 360, "turned to the unsearched side");
    const spots = rt.kv.get<{ x: number; z: number }[]>(w, "fight.emptySpots")!;
    assert.ok(spots.some((e) => Math.hypot(e.x, e.z) < 2), "the start, where nothing was in sight, is remembered");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("low health with no food and no hostile near does not stop the jobs", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.player.health = 5;
    world.player.food = 14;
    assert.match(await tool("travel_to", { x: 6, y: 64, z: 0, waitSeconds: 30 }), /\[done\][\s\S]*arrived near 6 64 0/);
    // a zombie in sight: stop as before
    world.mobs.push({ uuid: "z1", type: "minecraft:zombie", x: 10, y: 64, z: 0, health: 20 });
    assert.match(await tool("travel_to", { x: 0, y: 64, z: 0, waitSeconds: 30 }), /stopped for safety: health 5/);
    // food carried: stop and eat it first
    world.mobs.length = 0;
    world.give("minecraft:bread", 2, 3);
    assert.match(await tool("travel_to", { x: 0, y: 64, z: 0, waitSeconds: 30 }), /stopped for safety: health 5/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a hunt turns away from a heading the map shows over water", async () => {
  const h = setup();
  try {
    const { world, rt, tool } = h;
    const w = await rt.world();
    // Ocean to the east (heading 0 = +x) for 8 chunks, land elsewhere.
    rt.map.upsert(w, "minecraft:overworld", Array.from({ length: 8 }, (_, i) => ({ cx: i + 1, cz: 0, y: 62, biome: "minecraft:ocean" })));
    rt.kv.set(w, "fight.seekHeading", 0);
    const out = await tool("fight", { types: ["cow"], radius: 8, seek: 1, maxSeconds: 30, waitSeconds: 40 });
    assert.match(out, /leg 1: the map shows water that way, turning/);
    const leg = world.paths.at(-1)!;
    assert.ok(Math.abs(Number(leg.z)) > 20, `walked away from the sea (${JSON.stringify(leg)})`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("holdItem keeps the pickaxe in hand in the hotbar when it brings a torch out", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.give("minecraft:iron_pickaxe", 1, 0);
    world.give("minecraft:cobblestone", 64, 1);
    world.give("minecraft:torch", 8, 20);
    world.player.selected = 0;
    await holdItem(rt, "minecraft:torch");
    assert.equal(world.slots.get(0)?.id, "minecraft:iron_pickaxe", "the pickaxe stays in the hotbar");
    assert.equal(world.slots.get(world.player.selected)?.id, "minecraft:torch");
  } finally {
    h.rt.close();
  }
});

test("pickUpDrops walks to the ore's drop before the stone lying around it", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.give("minecraft:stone_pickaxe", 1, 0);
    // stone from the digging, nearer than the ore's drop and listed first
    for (const [x, z] of [[1, 1], [2, -1], [1, -1]]) world.drops.push({ uuid: `c${x}${z}`, id: "minecraft:cobblestone", count: 1, x: x + 0.5, y: 64, z: z + 0.5 });
    world.drops.push({ uuid: "iron", id: "minecraft:raw_iron", count: 1, x: 3.5, y: 64, z: 0.5 });
    const job = rt.jobs.start("pick", "pick up", async (ctx) => String(await pickUpDrops(rt, ctx, [{ x: 2, y: 64, z: 0 }], 1, 1)));
    for (let i = 0; i < 100 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(rt.jobs.get(job.id)!.state, "done");
    assert.ok(world.slots.size > 1 && [...world.slots.values()].some((it) => it.id === "minecraft:raw_iron"), "the raw iron was picked up");
    assert.equal(world.drops.filter((d) => d.id === "minecraft:cobblestone").length, 3);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a hold digs out to a rod behind its own walls and puts them back when it is in again", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:stone_pickaxe", 1, 0);
    // the rod lies just outside the stand's wall, a block below it: no walk or climb gets there
    world.drops.push({ uuid: "rod", id: "minecraft:blaze_rod", count: 1, x: 2, y: 63, z: 1 });
    world.needsDig.add("2,63,1");
    let backs = 0;
    const job = rt.jobs.start("fight", "hold", (ctx) =>
      fight(rt, ctx, { hold: true, types: ["blaze"], radius: 16, maxSeconds: 4, digToDrops: true, onBack: async () => void backs++ }),
    );
    for (let i = 0; i < 200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /the blaze_rod at 2 63 1 is behind the walls: digging out to it/, log);
    assert.equal(world.count("minecraft:blaze_rod"), 1, log);
    assert.equal(backs, 1, "the walls are put back once it is in again");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("pickUpDrops digs its way to a drop no walk reaches, and passes a lost one by", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.give("minecraft:stone_pickaxe", 1, 0);
    // the ore's drop lies in the pit under the floor; a second one the walker never reaches
    world.drops.push({ uuid: "lost", id: "minecraft:raw_iron", count: 1, x: 6.5, y: 63, z: 0.5 });
    world.drops.push({ uuid: "pit", id: "minecraft:raw_iron", count: 1, x: 2.5, y: 63, z: 0.5 });
    world.unreachable.add("6,63,0");
    world.needsDig.add("2,63,0");
    const job = rt.jobs.start("pick", "pick up", async (ctx) => String(await pickUpDrops(rt, ctx, [{ x: 2, y: 63, z: 0 }, { x: 6, y: 63, z: 0 }], 1, 3)));
    for (let i = 0; i < 200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(rt.jobs.get(job.id)!.state, "done");
    assert.ok(!world.drops.some((d) => d.uuid === "pit"), "the drop in the pit was picked up");
    assert.ok(world.paths.some((q) => (q as { allowDig?: boolean }).allowDig === true), "dug its way in");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("collect does not go to a shipwreck's logs in an ocean chunk the map counted", async () => {
  const h = setup(new FakeWorld({ radius: 80 }));
  try {
    const { world, rt, tool } = h;
    // a shipwreck's log in an ocean chunk, nearer than the tree in the plains seen earlier
    world.set({ x: 56, y: 50, z: 8 }, "minecraft:oak_log");
    world.biomes.set("3,0", "minecraft:cold_ocean");
    world.set({ x: 72, y: 64, z: 40 }, "minecraft:oak_log");
    rt.map.upsert(await rt.world(), "minecraft:overworld", [{ cx: 4, cz: 2, y: 64, biome: "minecraft:plains", counts: { "minecraft:oak_log": 1 } }]);
    const out = await tool("collect_blocks", { blocks: ["oak_log"], count: 1, waitSeconds: 40 });
    assert.equal(/no oak_log in sight: going to (-?\d+ -?\d+ -?\d+)/.exec(out)?.[1], "72 64 40", out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("collect goes to a chunk the map counted logs in when none are in sight", async () => {
  const h = setup(new FakeWorld({ radius: 80 }));
  try {
    const { world, rt, tool } = h;
    world.set({ x: 72, y: 64, z: 8 }, "minecraft:oak_log");
    rt.map.upsert(await rt.world(), "minecraft:overworld", [{ cx: 4, cz: 0, y: 64, counts: { "minecraft:oak_log": 5 } }]);
    const out = await tool("collect_blocks", { blocks: ["oak_log"], count: 1, waitSeconds: 40 });
    assert.match(out, /no oak_log in sight: going to 72 64 8, where the map counted/);
    assert.match(out, /\[done\][\s\S]*broke 1\/1 oak_log/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("craft_item takes \"bed\" as the bed of the wool carried", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    const wool = ["minecraft:red_wool"];
    const planks = ["minecraft:oak_planks"];
    world.recipes.push({ ref: "t:bed", known: true, type: "crafting", result: { id: "minecraft:red_bed", count: 1 }, ingredients: [wool, wool, wool, planks, planks, planks], width: 3, height: 2 });
    world.give("minecraft:red_wool", 3, 1).give("minecraft:white_wool", 1, 2).give("minecraft:oak_planks", 3, 3).give("minecraft:crafting_table", 1, 4);
    const out = await tool("craft_item", { item: "bed", waitSeconds: 30 });
    assert.match(out, /\[done\][\s\S]*red_bed/);
    assert.equal(world.count("minecraft:red_bed"), 1);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a full inventory is thrown out along the open side of a tunnel", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    for (const y of [64, 65]) for (const p of [{ x: 1, z: 0 }, { x: 0, z: 1 }, { x: 0, z: -1 }]) world.set({ ...p, y }, "minecraft:stone");
    world.set({ x: -3, y: 64, z: 0 }, "minecraft:gravel");
    world.give("minecraft:gravel", 5, 0);
    for (let slot = 1; slot < 36; slot++) world.give(slot % 2 ? "minecraft:diorite" : "minecraft:cobblestone", 64, slot);
    world.looks.length = 0;
    await tool("collect_blocks", { blocks: ["gravel"], count: 1, waitSeconds: 30 });
    const first = world.looks[0];
    assert.ok(first && first.x < -3 && Math.abs(first.z - 0.5) < 0.01 && first.y > 65, `looked toward -x and up first: ${JSON.stringify(first)}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("collect marks a remembered spot gone when none is left there", async () => {
  const h = setup();
  try {
    const { world, rt, tool } = h;
    world.lineOfSight = true;
    const w = await rt.world();
    rt.map.upsert(w, "minecraft:overworld", [{ cx: 0, cz: 0, y: 63, biome: "minecraft:plains" }]);
    const here = rt.memory.add(w, { kind: "place", title: "gravel patch underground", pos: { dim: "minecraft:overworld", x: 4, y: 60, z: 3 } });
    const far = rt.memory.add(w, { kind: "place", title: "gravel by the river", pos: { dim: "minecraft:overworld", x: 200, y: 60, z: 3 } });
    const coal = rt.memory.add(w, { kind: "place", title: "coal seam", pos: { dim: "minecraft:overworld", x: 2, y: 60, z: 2 } });
    const out = await tool("collect_blocks", { blocks: ["gravel"], count: 4, waitSeconds: 30 });
    assert.match(out, /\[failed\][\s\S]*no gravel in sight/);
    assert.equal(rt.memory.get(w, here.id)!.status, "gone");
    assert.equal(rt.memory.get(w, far.id)!.status, "valid", "a spot far away stays");
    assert.equal(rt.memory.get(w, coal.id)!.status, "valid", "another block's spot stays");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("collect makes room in a full inventory first, keeping what it collects", async () => {
  const h = setup();
  try {
    const { world, rt, tool } = h;
    world.set({ x: 3, y: 64, z: 1 }, "minecraft:gravel");
    world.give("minecraft:gravel", 5, 0);
    for (let slot = 1; slot < 36; slot++) world.give(slot % 2 ? "minecraft:diorite" : "minecraft:cobblestone", 64, slot);
    const out = await tool("collect_blocks", { blocks: ["gravel"], count: 1, waitSeconds: 30 });
    assert.match(out, /\[done\]/);
    assert.ok(rt.jobs.get()!.log.some((l) => /inventory full: threw away/.test(l)), rt.jobs.get()!.log.join(" / "));
    assert.ok(world.count("minecraft:gravel") >= 5, "the gravel it collects is kept");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("collect climbs out and aims at the surface for a mapped chunk with no height", async () => {
  const h = setup(new FakeWorld({ radius: 80 }));
  try {
    const { world, rt, tool } = h;
    world.followY = true;
    world.player.y = 40;
    for (let y = 42; y <= 62; y++) world.set({ x: 0, y, z: 0 }, "minecraft:stone");
    world.give("minecraft:stone_pickaxe", 1, 0).give("minecraft:cobblestone", 16, 1);
    world.set({ x: 72, y: 64, z: 8 }, "minecraft:oak_log");
    const w = await rt.world();
    // the chunk with the logs has no surface height (a river); its neighbour does
    rt.map.upsert(w, "minecraft:overworld", [{ cx: 0, cz: 0, y: 64 }, { cx: 4, cz: 0, counts: { "minecraft:oak_log": 5 } }, { cx: 5, cz: 0, y: 64 }]);
    const out = await tool("collect_blocks", { blocks: ["oak_log"], count: 1, waitSeconds: 40 });
    assert.match(out, /no oak_log in sight: going to 72 64 8, where the map counted/);
    assert.ok(h.rt.jobs.get()!.log.some((l) => /underground \(y 40\): climbing out first/.test(l)), "climbed out first");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine walls itself in to heal when a fight leaves it hurt", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    for (let x = -3; x <= 12; x++) for (let z = -3; z <= 3; z++) for (let y = 55; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    world.give("minecraft:iron_pickaxe", 1, 0).give("minecraft:cobblestone", 32, 1).give("minecraft:stone_sword", 1, 2).give("minecraft:stick", 4, 3);
    world.player.health = 10;
    world.mobs.push({ uuid: "z1", type: "minecraft:zombie", x: 2.5, y: 64, z: 0.5, health: 20 });
    // the health comes back while it waits walled in
    const heal = setTimeout(() => {
      world.player.health = 18;
    }, 1500);
    const out = await tool("branch_mine", { ores: ["diamond_ore"], count: 1, y: 60, direction: "east", maxSeconds: 30, waitSeconds: 40 });
    clearTimeout(heal);
    assert.match(out, /hurt \(health 10\): walled in with \d+ blocks to eat and heal/);
    assert.equal(world.blocks.get("0,66,0"), "minecraft:cobblestone", "a block over the head");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine walls a pack of zombies out before they reach it instead of fighting them", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    for (let x = -3; x <= 12; x++) for (let z = -3; z <= 3; z++) for (let y = 55; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    world.give("minecraft:iron_pickaxe", 1, 0).give("minecraft:cobblestone", 32, 1).give("minecraft:stone_sword", 1, 2).give("minecraft:stick", 4, 3);
    // two zombies a few blocks off (R2 12-17 22:55: fought at y 16, 20 to 0 in ten seconds)
    world.mobs.push({ uuid: "z1", type: "minecraft:zombie", x: 3.5, y: 64, z: 0.5, health: 20 });
    world.mobs.push({ uuid: "z2", type: "minecraft:zombie", x: 4.5, y: 64, z: 0.5, health: 20 });
    const leave = setTimeout(() => {
      world.mobs = world.mobs.filter((m) => !/^z[12]$/.test(m.uuid));
    }, 1500);
    const out = await tool("branch_mine", { ores: ["diamond_ore"], count: 1, y: 60, direction: "east", maxSeconds: 30, waitSeconds: 40 });
    clearTimeout(leave);
    assert.match(out, /2 zombies within 6 blocks: walled in before they reach me, not fighting a pack/, out);
    assert.doesNotMatch(out, /fighting them first/, out);
    assert.equal(world.blocks.get("0,66,0"), "minecraft:cobblestone", "a block over the head");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("branch_mine drops into a cave just under a step", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.followY = true;
    world.lineOfSight = true;
    world.needsSupport = true;
    for (let x = -3; x <= 12; x++) for (let z = -3; z <= 3; z++) for (let y = 55; y <= 63; y++) world.set({ x, y, z }, "minecraft:stone");
    // a cave two blocks high under the first step, its floor at y 60: nothing to set a block against at 1 62 0
    for (let x = 0; x <= 2; x++) for (let z = -1; z <= 1; z++) for (const y of [61, 62]) world.blocks.delete(`${x},${y},${z}`);
    world.set({ x: 4, y: 61, z: 0 }, "minecraft:diamond_ore");
    world.give("minecraft:iron_pickaxe", 1, 0).give("minecraft:cobblestone", 16, 1).give("minecraft:stick", 4, 2);
    const out = await tool("branch_mine", { ores: ["diamond_ore"], count: 1, y: 61, direction: "east", maxSeconds: 40, waitSeconds: 50 });
    assert.match(out, /a cave under 1 63 0: dropped 2 to 1 61 0/);
    assert.match(out, /\[done\][\s\S]*broke 1\/1 diamond_ore/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

for (const [name, run] of Object.entries(AGENT_TOOL_CASES)) {
  test(`agent tool ${name}`, async () => {
    const h = setup();
    try {
      await run(h);
    } finally {
      await h.rt.jobs.cancel().catch(() => undefined);
      h.rt.close();
    }
  });
}

test("blaze_stand by find_fortress's estimate takes it as the cage at the blazes' height, not a walk by another spawner's bearing", async () => {
  // SB1 12-31 practice: 2 blocks from the estimate 9 39 (the cage 7 blocks up at 9 60 43) the first bearing led 16 blocks
  // east to another spawner's side, and the pockets there stood 17 blocks off the cage for 10 minutes.
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    world.lineOfSight = true;
    for (let x = -3; x <= 40; x++) for (let z = -6; z <= 6; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    // the near cage walled in (out of sight), and another spawner 60 blocks east whose bearing comes first
    world.set({ x: 61, y: 64, z: 0 }, "minecraft:spawner");
    // the cage on a bridge 5 blocks over the player's floor
    for (let x = -3; x <= 9; x++) for (let z = -3; z <= 5; z++) world.set({ x, y: 68, z }, "minecraft:nether_bricks");
    world.set({ x: 4, y: 69, z: 1 }, "minecraft:spawner");
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]) world.set({ x: 4 + dx!, y: 69 + dy!, z: 1 + dz! }, "minecraft:nether_bricks");
    rt.kv.set(await rt.world(), "nether_search.spawner_guess", { x: 3, y: 64, z: 2, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    world.player = { ...world.player, x: 1.5, y: 64, z: 0.5 };
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 2.5 + i, y: 69.5, z: 3.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /find_fortress placed the nearest spawner at about 3 2, 2 blocks off: it is here, out of sight; not walking off by a bearing/, log);
    assert.doesNotMatch(log, /walking 16 blocks toward it/, log);
    assert.match(log, /the blazes about find_fortress's estimate fly at y 69, not 64: the cage taken to be at y 69/, log);
    assert.match(log, /the estimated spawner at 3 69 2; stand at /, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a hold puts the spare shield in the off hand when the one there breaks, and says what is left", async () => {
  // E1 12-30: the kit's shield broke 40 minutes into the blaze hunt (93 raises) and nothing told the model; the rest of
  // the run had none, and 7 of its 9 blaze and fire deaths came after.
  const h = setup();
  try {
    const { world, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:diamond_sword", 1, 0).give("minecraft:shield", 1, 7);
    world.slots.set(40, { id: "minecraft:shield", count: 1, damage: 300, maxDamage: 336 });
    world.mobs.push({ uuid: "b2", type: "minecraft:blaze", x: 0.5, y: 66, z: 10.5, health: 20 });
    setTimeout(() => world.slots.delete(40), 500); // broke under a fireball
    const held = await tool("fight", { radius: 16, types: ["blaze"], hold: true, maxSeconds: 5, waitSeconds: 30 });
    assert.match(held, /the shield broke: the spare one in the off hand/);
    assert.equal(world.slots.get(40)?.id, "minecraft:shield", "the spare in the off hand");
    assert.match(held, /shield in the off hand; 1 broke and the spare went in its place|shield 336\/336 left/);
    // none left: the result says how to make one
    world.slots.delete(40);
    world.slots.delete(7);
    const bare = await tool("fight", { radius: 16, types: ["blaze"], hold: true, maxSeconds: 5, waitSeconds: 30 });
    assert.match(bare, /no shield left: fireballs land and set you alight; make one \(1 iron ingot \+ 6 planks/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand with rods ends its hold once that many are carried, and heals in the shut stand first", async () => {
  // E1 12-30 13:38: the stand by the cage held on with 5 rods at health 9; the model walked out among 7 blazes and burned.
  const h = setup(new FakeWorld({ ground: -10, radius: 1 }));
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -3; x <= 6; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:diamond_sword", 1, 0).give("minecraft:cooked_beef", 8, 5);
    world.slots.set(40, { id: "minecraft:shield", count: 1, damage: 100, maxDamage: 336 });
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: 5.5, y: 65, z: 0.5, health: 200 });
    setTimeout(() => {
      world.give("minecraft:blaze_rod", 3, 6);
      world.player.health = 13;
      world.player.food = 16;
    }, 2500);
    setTimeout(() => (world.player.health = 20), 5000); // the meals' health back
    const t0 = Date.now();
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 60, rods: 3 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    assert.equal(j.state, "done", `${j.result}\n${j.log.join("\n")}`);
    assert.ok(Date.now() - t0 < 50_000, "not the whole 60 s");
    assert.match(String(j.result), /enough: held/);
    assert.match(String(j.result), /you have the 3 rods asked for/);
    assert.match(String(j.result), /shield 236\/336 left \(about 59 more fireballs\)/);
    assert.match(j.log.join("\n"), /healed from 13 to 20 in the shut stand before ending/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand with no estimate follows the spawner bearing toward the blazes about, not the first in the list", async () => {
  // SA3 12-31 practice: find_fortress was cut short, and the first of four bearings (the list is in the yaws' order) led
  // south-east toward a spawner 30 blocks off while the cage stood 11 blocks west among the blazes.
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    world.lineOfSight = true;
    for (let x = -40; x <= 62; x++) for (let z = -6; z <= 6; z++) for (let y = 60; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 60, y: 64, z: 0 }, "minecraft:spawner"); // east: yaw -90, first in the list, out of sight
    world.set({ x: -12, y: 64, z: 0 }, "minecraft:spawner"); // west: yaw 90, where the blazes are
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) world.set({ x: -12 + dx!, y: 64 + dy!, z: 0 + dz! }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    world.player = { ...world.player, x: 0.5, y: 64, z: 0.5 };
    world.mobs.push({ uuid: "bw", type: "minecraft:blaze", x: -9.5, y: 66, z: 1.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /1 blaze about \(round -10 1\): the spawner's bearing toward them/, log);
    // the first leg goes west, toward the blazes (past the walled cage the bearings then turn back to it)
    assert.match(log.split("\n").find((l) => /walking \d+ blocks toward it/.test(l)) ?? "", /at bearing 90 degrees: walking 16 blocks toward it, to -16 64 0/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand makes a shield only out of the blazes' fire, and a spare while the held one is nearly worn out", async () => {
  // SH1 12-31 practice: a new blaze_stand began crafting at health 12 with blazes overhead, went to 8 over the planks
  // and the table, and the player burned to death after the model cancelled it.
  const shieldRecipe = { ref: "t:shield", known: true, type: "crafting", result: { id: "minecraft:shield", count: 1 }, ingredients: [["minecraft:oak_planks"], ["minecraft:iron_ingot"], ["minecraft:oak_planks"], ["minecraft:oak_planks"], ["minecraft:oak_planks"], ["minecraft:oak_planks"], ["minecraft:oak_planks"]], width: 3, height: 3 };
  const run = async (blaze: boolean, worn: boolean) => {
    const h = setup();
    try {
      const { world, rt } = h;
      world.player.dimension = "minecraft:the_nether";
      world.recipes.push(shieldRecipe as never);
      world.give("minecraft:iron_ingot", 1, 4).give("minecraft:oak_log", 8, 5).give("minecraft:diamond_sword", 1, 0).give("minecraft:netherrack", 32, 2);
      if (worn) world.slots.set(40, { id: "minecraft:shield", count: 1, damage: 320, maxDamage: 336 });
      if (blaze) world.mobs.push({ uuid: "bz", type: "minecraft:blaze", x: 8.5, y: 66, z: 0.5, health: 200 });
      const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
      for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
      return { log: rt.jobs.get(job.id)!.log.join("\n"), shields: [...world.slots.values()].filter((s) => s.id === "minecraft:shield").length };
    } finally {
      await h.rt.jobs.cancel().catch(() => undefined);
      h.rt.close();
    }
  };
  const near = await run(true, false);
  assert.match(near.log, /no shield, but 1 blaze within 24 blocks: not crafting one here; craft_item shield once out of their fire/, near.log);
  assert.equal(near.shields, 0, near.log);
  const worn = await run(false, true);
  assert.match(worn.log, /crafted shield/, worn.log);
  assert.match(worn.log, /shield 16\/336 left \(about 4 more fireballs\), 1 spare/, worn.log);
  assert.equal(worn.shields, 2, worn.log);
});

test("a hold's progress line and agent_brief tell the shield's wear, so a poll or a new session sees it", async () => {
  // SH1 12-31 practice: the shield broke as a health stop ended the session, and the next session was not told; SH2
  // polled 52 s in, when the log's first line with the wear had scrolled away.
  const h = setup();
  try {
    const { world, tool } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:diamond_sword", 1, 0);
    world.slots.set(40, { id: "minecraft:shield", count: 1, damage: 320, maxDamage: 336 });
    world.mobs.push({ uuid: "bp", type: "minecraft:blaze", x: 0.5, y: 66, z: 10.5, health: 20 });
    let out = await tool("fight", { radius: 16, types: ["blaze"], hold: true, maxSeconds: 6, waitSeconds: 2 });
    if (!/progress: .*shield/.test(out)) out = await tool("job_status", { waitSeconds: 2 });
    assert.match(out, /progress: .*· shield 16\/336 \(4 fireballs\), no spare/, out);
    await tool("job_status", { waitSeconds: 30 });
    assert.match(await tool("agent_brief", {}), /shield: shield 16\/336 left \(about 4 more fireballs\); no spare: make one \(1 iron ingot \+ 6 planks/);
    world.slots.delete(40);
    assert.match(await tool("agent_brief", {}), /shield: no shield left: fireballs land/);
    world.slots.set(40, { id: "minecraft:shield", count: 1, damage: 10, maxDamage: 336 });
    assert.doesNotMatch(await tool("agent_brief", {}), /shield:/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand takes find_fortress's estimate as the cage when it was placed from well under the player's height", async () => {
  // SB1 12-31 practice: 2 blocks from the estimate 9 39 (the cage 7 blocks up at 9 60 43) the first bearing led 16 blocks
  // east to another spawner's side, and the pockets there stood 17 blocks off the cage for 10 minutes.
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    world.lineOfSight = true;
    for (let x = -3; x <= 40; x++) for (let z = -6; z <= 6; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    // the near cage walled in (out of sight), and another spawner 60 blocks east whose bearing comes first
    world.set({ x: 61, y: 64, z: 0 }, "minecraft:spawner");
    // the cage on a bridge 5 blocks over the player's floor
    for (let x = -3; x <= 9; x++) for (let z = -3; z <= 5; z++) world.set({ x, y: 68, z }, "minecraft:nether_bricks");
    world.set({ x: 4, y: 69, z: 1 }, "minecraft:spawner");
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]) world.set({ x: 4 + dx!, y: 69 + dy!, z: 1 + dz! }, "minecraft:nether_bricks");
    rt.kv.set(await rt.world(), "nether_search.spawner_guess", { x: 3, y: 50, z: 2, at: Date.now() });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    world.player = { ...world.player, x: 1.5, y: 64, z: 0.5 };
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 2.5 + i, y: 69.5, z: 3.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /find_fortress placed the nearest spawner at about 3 2, 2 blocks off: it is here, out of sight; not walking off by a bearing/, log);
    assert.doesNotMatch(log, /walking 16 blocks toward it/, log);
    assert.match(log, /the blazes about find_fortress's estimate fly at y 69, not 64: the cage taken to be at y 69/, log);
    assert.match(log, /the estimated spawner at 3 69 2; stand at /, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand with no estimate takes the cage where the blazes hover and stands beside it", async () => {
  // SH4 12-31 practice: find_fortress was stopped by the crowd before it placed an estimate; blaze_stand walked a
  // bearing, was stopped 10 blocks off the cage and held a pocket open to the blazes that used up two shields.
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    world.lineOfSight = true;
    for (let x = -16; x <= 62; x++) for (let z = -6; z <= 6; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    world.set({ x: 60, y: 64, z: 0 }, "minecraft:spawner"); // another spawner east, out of sight: the only bearing
    for (let x = -14; x <= -2; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 67, z }, "minecraft:nether_bricks"); // the bridge
    // the near cage on it, walled in (out of sight): its bearing west, toward the blazes
    world.set({ x: -8, y: 68, z: 0 }, "minecraft:spawner");
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) world.set({ x: -8 + dx!, y: 68 + dy!, z: dz! }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    world.player = { ...world.player, x: 1.5, y: 64, z: 0.5 };
    for (const [i, [x, z]] of [[-9, 0], [-8, 2], [-7, -1], [-8, -2]].entries()) world.mobs.push({ uuid: `hv${i}`, type: "minecraft:blaze", x: x! + 0.5, y: 69.5, z: z! + 0.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 3 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /no estimate from find_fortress: 4 blazes hover round -8 69 0, the cage taken to be at -8 68 0/, log);
    assert.match(log, /blocks from the cage the blazes hover over at -8 68 0: a stand beside it/, log);
    assert.match(log, /the estimated spawner at -8 68 0; stand at /, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a blaze_stand pocket shot into with nothing coming to the sword is shut and left for a stand elsewhere", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.give("minecraft:netherrack", 32, 2).give("minecraft:diamond_sword", 1, 0).give("minecraft:shield", 1, 7);
    world.slots.set(40, { id: "minecraft:shield", count: 1, damage: 0, maxDamage: 336 });
    world.mobs.push({ uuid: "far", type: "minecraft:blaze", x: 8.5, y: 66, z: 8.5, health: 200 });
    // fireballs on the shield: 2 a second
    const shots = setInterval(() => {
      const s = world.slots.get(40);
      if (s) world.slots.set(40, { ...s, damage: Math.min(335, (s.damage ?? 0) + 8) });
    }, 1000);
    try {
      const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 40, pocketWaitSeconds: 30, fireLimit: { windowS: 6, blocked: 6, kills: 1 } }));
      for (let i = 0; i < 900 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
      const j = rt.jobs.get(job.id)!;
      const log = j.log.join("\n");
      assert.match(log, /the pocket at -?\d+ \d+ -?\d+ is under fire \(\d+ fireballs taken and 0 killed in 6s\)(: shut it)?; a stand elsewhere \(2\/3\)/, log);
    } finally {
      clearInterval(shots);
    }
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("build_structure counts a block the click reported as not placed when the cell holds it after all", async () => {
  const h = setup();
  try {
    const { world, tool } = h;
    world.give("minecraft:obsidian", 4);
    await tool("build_plan", { name: "frame", origin: { x: 3, y: 64, z: 0 }, palette: { O: "minecraft:obsidian" }, layers: [["OO"], ["OO"]] });
    // the two bottom blocks: placed, but the answer says not (the server confirmed them late)
    world.lateConfirm.add("3,64,0").add("4,64,0");
    const out = await tool("build_structure", { name: "frame", waitSeconds: 30 });
    assert.match(out, /\[done\][\s\S]*placed 4\/4 · cleared 0\/0\n[\s\S]*the build matches the plan/, out);
    assert.doesNotMatch(out, /failed \(/);
    assert.equal(world.count("minecraft:obsidian"), 0, "no block placed twice");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand thins the blazes out where its tunnel stopped in the open under the bridge, not a pocket there", async () => {
  // R3 01-01 practice: three pockets 5 to 10 under 9 60 43 for 20 minutes, 1 rod; thinned out and in over the bridge,
  // 2 rods in 40 seconds
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -60; x <= 18; x++) for (let z = -4; z <= 4; z++) for (let y = 50; y <= 57; y++) world.set({ x, y, z }, "minecraft:netherrack");
    for (let x = 9; x <= 18; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:cobblestone", 4, 4).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    world.player = { ...world.player, x: 0.5, y: 58, z: 0.5 };
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bt${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 66, z: 2.5, health: 200 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 300, thinOutSeconds: 1 }));
    const lines = rt.jobs.get(job.id)!.log;
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running" && !lines.some((l) => /blocks off|thin out/.test(l) && /waiting|despawn|could not stop/.test(l)); i++) await new Promise((r) => setTimeout(r, 50));
    const log = lines.join("\n");
    assert.match(log, /tunnel stopped at open space/, log);
    assert.match(log, /the tunnel stopped \d+ blocks under the stand at \d+ 64 -?\d+ in the open: off 56 blocks for the 3 blazes to thin out, then in over the bridge/, log);
    assert.doesNotMatch(log, /a pocket here at \d+ 5\d -?\d+, not the walk on/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand ends the job when its last pocket is quiet too, not waiting out the time there", async () => {
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -24; x <= 4; x++) for (let z = -4; z <= 4; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    // a wither skeleton by the blaze: no walk up to it, a pocket where I stand, three times
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -10.5, y: 64, z: 0.5, health: 20 });
    world.mobs.push({ uuid: "w1", type: "minecraft:wither_skeleton", x: -13.5, y: 64, z: 0.5, health: 20 });
    const t0 = Date.now();
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 60, pocketWaitSeconds: 2 }));
    for (let i = 0; i < 1200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    assert.equal(j.state, "done", `${String(j.result)}\n${j.log.join("\n")}`);
    assert.ok(j.log.some((l) => /in the last pocket either \(3\/3\): ending here/.test(l)), j.log.join("\n"));
    assert.match(String(j.result), /no blaze came into reach in 3 pockets, so the job ended \d+s early/);
    assert.ok(Date.now() - t0 < 30_000, "not the whole 60 s in the last pocket");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand goes to a stand beside a spawner seen, at its level, after two quiet pockets", async () => {
  // R3, R4 (01-01 practice) and E2: the rods came only from the stand beside 9 60 43 on its bridge
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.lineOfSight = true;
    for (let x = -24; x <= 26; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.set({ x: 20, y: 64, z: 0 }, "minecraft:spawner");
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) world.set({ x: 20 + dx!, y: 64 + dy!, z: dz! }, "minecraft:nether_bricks");
    rt.kv.set(await rt.world(), "blaze_spawners", [{ x: 20, y: 64, z: 0, at: Date.now() }]);
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    // a wither skeleton by the blaze: no walk up to it, a pocket where I stand
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -10.5, y: 64, z: 0.5, health: 20 });
    world.mobs.push({ uuid: "w1", type: "minecraft:wither_skeleton", x: -13.5, y: 64, z: 0.5, health: 20 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 120, pocketWaitSeconds: 2, round: 2 }));
    for (let i = 0; i < 800 && rt.jobs.get(job.id)!.state === "running" && !rt.jobs.get(job.id)!.log.some((l) => /facing it/.test(l)); i++) await new Promise((r) => setTimeout(r, 50));
    const j = rt.jobs.get(job.id)!;
    const log = j.log.join("\n");
    assert.match(log, /no blaze came into reach in 2s in 2 pockets: to the spawner seen at 20 64 0, a stand beside it at its level \(3\/3\)/, log);
    assert.match(log, /spawner at 20 64 0; stand at \d+ 64 -?\d+ facing it/, log);
    assert.doesNotMatch(log, /moving the pocket closer \(3\/3\)/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand never strikes a calm zombified piglin by a hurt player: its whole group would turn on the player", async () => {
  // A85-1 (01-01 practice 22:29): "health 14 with zombified_piglin 9.4m: fighting it first", then three deaths to them
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.player.health = 14;
    for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    world.mobs.push({ uuid: "z1", type: "minecraft:zombified_piglin", x: 3.5, y: 64, z: 0.5, health: 20 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3, healFirstSeconds: 1 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.doesNotMatch(log, /fighting it first/, log);
    assert.doesNotMatch(log, /zombified_piglin [\d.]+m: no waiting in the open/, log);
    assert.equal(world.mobs.find((m) => m.uuid === "z1")?.health, 20, "not struck");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand fights off a skeleton by a hurt player before the wait to heal, not a pocket right there", async () => {
  // R4 (01-01 practice 23:31): walled in at health 15 for a skeleton 4.6 m off, 10 minutes, 0 killed
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.player.health = 14;
    for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    world.mobs.push({ uuid: "s1", type: "minecraft:skeleton", x: 3.5, y: 64, z: 0.5, health: 1 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 3, healFirstSeconds: 1 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /health 14 with skeleton 3\.\dm: fighting it first, not a pocket right here/, log);
    assert.doesNotMatch(log, /no waiting in the open, a pocket right here/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand steps sneaking on to a tunnel floor it laid over open space", async () => {
  // R6 (01-01 practice 06:31): walled the tunnel through open space at -30 49 35, stepped on and fell into the lava at y 31
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    for (let x = 5; x <= 6; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 61; y++) world.blocks.delete(`${x},${y},${z}`);
    // a cave floor under the gap, not a drop to the lava sea (OPEN_DEEP)
    for (let x = 5; x <= 6; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 53, z }, "minecraft:netherrack");
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 64, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    const call = world.call.bind(world);
    const sneaks: number[] = [];
    world.call = (async (method: string, params?: Record<string, unknown>) => {
      if (method === "control.setInput" && params?.forward && params?.sneak) sneaks.push(Math.floor(world.player.x));
      return call(method, params);
    }) as typeof world.call;
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 2 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /open space at [56] 5\d 0: walling the tunnel through it/, log);
    assert.ok(sneaks.some((x) => x >= 4 && x <= 6), `no sneaking step on to the laid floor (${sneaks.join(",")})\n${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand goes to where the blazes hover after two quiet pockets when it has seen no spawner", async () => {
  // D2 (01-01 practice): no spawner seen, the estimate 10 blocks off, the blazes round 10 60 42 by the cage at 9 60 43
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -24; x <= 6; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    for (const [i, [x, z]] of [[-10.5, 0.5], [-10.5, 1.5], [-9.5, -0.5]].entries()) world.mobs.push({ uuid: `b${i}`, type: "minecraft:blaze", x: x!, y: 65, z: z!, health: 20 });
    world.mobs.push({ uuid: "w1", type: "minecraft:wither_skeleton", x: -13.5, y: 64, z: 0.5, health: 20 });
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 120, pocketWaitSeconds: 2, round: 2, thinOutSeconds: 0 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running" && !rt.jobs.get(job.id)!.log.some((l) => /where the blazes hover/.test(l)); i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /no blaze came into reach in 2s in 2 pockets: to where the blazes hover at -1[01] 6\d -?[01], a stand beside it at its level \(3\/3\)/, log);
    assert.doesNotMatch(log, /moving the pocket closer \(3\/3\)/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand stops its tunnel at open space over a deep drop rather than walling a floor over it", async () => {
  // R6, D1, D2 (01-01 practice): walled through the open 20 blocks over the lava sea and fell into it at y 31
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.followY = true;
    for (let x = -3; x <= 16; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 63; y++) world.set({ x, y, z }, y >= 62 ? "minecraft:nether_bricks" : "minecraft:netherrack");
    for (let x = 5; x <= 6; x++) for (let z = -3; z <= 3; z++) for (let y = 54; y <= 61; y++) world.blocks.delete(`${x},${y},${z}`);
    world.set({ x: 14, y: 64, z: 0 }, "minecraft:spawner");
    world.give("minecraft:netherrack", 64, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:stone_pickaxe", 1, 3);
    for (let i = 0; i < 3; i++) world.mobs.push({ uuid: `bz${i}`, type: "minecraft:blaze", x: 13.5 + i, y: 67, z: 2.5, health: 200 });
    let overGap = false;
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 2 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) {
      await new Promise((r) => setTimeout(r, 50));
      const p = world.player;
      overGap ||= Math.floor(p.x) >= 5 && Math.floor(p.x) <= 6 && p.y < 62;
    }
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /tunnel stopped at open space at 5 5\d 0 over a drop of more than 9 blocks/, log);
    assert.doesNotMatch(log, /walling the tunnel through it/, log);
    assert.ok(!overGap, `went into the open gap\n${log}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand goes on from a pocket made to heal in once healed, with the blazes far off, not holding it open", async () => {
  // Y1 (01-01 practice 16:36-16:39): healed in it, opened it toward a blaze 19 m off, held 3 minutes and burned to death
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    for (let x = -24; x <= 6; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0).give("minecraft:cooked_beef", 8, 3);
    world.mobs.push({ uuid: "b1", type: "minecraft:blaze", x: -18.5, y: 64, z: 0.5, health: 20 });
    world.mobs.push({ uuid: "w1", type: "minecraft:wither_skeleton", x: -21.5, y: 64, z: 0.5, health: 20 });
    world.player.health = 6;
    world.player.food = 14;
    const regen = setInterval(() => {
      if (world.player.food >= 18) world.player.health = Math.min(20, world.player.health + 3);
    }, 100);
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { healFirstSeconds: 0, maxSeconds: 120, pocketWaitSeconds: 2 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running" && !rt.jobs.get(job.id)!.log.some((l) => /made to heal in/.test(l)); i++) await new Promise((r) => setTimeout(r, 50));
    clearInterval(regen);
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.match(log, /a pocket right here first, to heal inside/, log);
    assert.match(log, /healed to \d+ in the pocket made to heal in, the nearest blaze 19 m off: on to the stand, not holding it open here/, log);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("blaze_stand stops its walk by the spawner bearings once well past find_fortress's estimate", async () => {
  // Y1 (01-01 practice 16:45, 16:51): came by the estimate 10 47, followed the bearings east 35 blocks to another
  // spawner over broken ground, was shot down and fell to death
  const h = setup();
  try {
    const { world, rt } = h;
    world.player.dimension = "minecraft:the_nether";
    world.lineOfSight = true;
    for (let x = -6; x <= 80; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 63, z }, "minecraft:nether_bricks");
    // the far spawner, walled in: out of sight, only its bearing
    world.set({ x: 64, y: 64, z: 0 }, "minecraft:spawner");
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) world.set({ x: 64 + dx!, y: 64 + dy!, z: dz! }, "minecraft:nether_bricks");
    const w = await rt.world();
    rt.kv.set(w, "nether_search.spawner_guess", { x: 16, y: 64, z: 0, at: Date.now() });
    // an estimate taken for the cage before: not a spawner "found"
    rt.kv.set(w, "blaze_spawner", { x: 16, y: 64, z: 0, at: Date.now(), guess: true });
    world.give("minecraft:netherrack", 32, 2).give("minecraft:iron_sword", 1, 0);
    const job = rt.jobs.start("blaze_stand", "test", (ctx) => blazeStand(rt, ctx, { maxSeconds: 60, healFirstSeconds: 0 }));
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running" && !rt.jobs.get(job.id)!.log.some((l) => /past find_fortress's estimate/.test(l)); i++) await new Promise((r) => setTimeout(r, 50));
    const log = rt.jobs.get(job.id)!.log.join("\n");
    assert.doesNotMatch(log, /going back to the spawner found at 16 64 0/, log);
    assert.match(log, /\d+ blocks past find_fortress's estimate 16 0 by the bearings: not on after another spawner/, log);
    assert.ok(world.player.x < 40, `walked on toward the far spawner (x ${world.player.x.toFixed(1)})`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});
