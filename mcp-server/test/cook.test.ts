import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";

import { menuSlot, planLoads } from "../src/agent/cook.js";
import { AgentRuntime } from "../src/agent/runtime.js";
import { AGENT_TOOLS, AgentSession } from "../src/agent/tools.js";
import { FakeWorld, vanillaRecipes } from "./fake-world.js";

const planks = ["minecraft:oak_planks", "minecraft:birch_planks", "minecraft:spruce_planks"];
const cobble = ["minecraft:cobblestone"];

/** A field with the start kit's cobblestone and logs, and the furnace and smoker recipes. */
function field() {
  const world = new FakeWorld();
  world.recipes = [
    ...vanillaRecipes(),
    { ref: "c:1", known: true, type: "crafting", result: { id: "minecraft:furnace", count: 1 }, ingredients: Array.from({ length: 8 }, () => cobble), width: 3, height: 3 },
    { ref: "c:2", known: true, type: "crafting", result: { id: "minecraft:smoker", count: 1 }, ingredients: [["minecraft:oak_log"], ["minecraft:oak_log"], ["minecraft:furnace"], ["minecraft:oak_log"], ["minecraft:oak_log"]], width: 3, height: 3 },
  ];
  void planks;
  world.give("minecraft:diamond_sword", 1, 0).give("minecraft:diamond_pickaxe", 1, 1).give("minecraft:cobblestone", 64, 2).give("minecraft:oak_log", 28, 3).give("minecraft:cooked_beef", 55, 4);
  const rt = new AgentRuntime(world, { dbPath: ":memory:" });
  const session = new AgentSession();
  const def = AGENT_TOOLS.find((t) => t.name === "cook_food")!;
  const cook = (args: Record<string, unknown>) => def.run(rt, session, z.object(def.inputSchema).parse(args));
  return { world, rt, cook };
}

test("cook_food splits the biggest kind over two smokers and gives each kind its own", () => {
  assert.deepEqual(planLoads({ "minecraft:mutton": 26, "minecraft:beef": 7 }), [
    { raw: "minecraft:mutton", count: 26, shares: [13, 13] },
    { raw: "minecraft:beef", count: 7, shares: [7] },
  ]);
  // three kinds in three: no split; with the fourth free the mutton goes over two (A1 12-31: 50 mutton alone took 250 s)
  assert.equal(planLoads({ "minecraft:mutton": 20, "minecraft:beef": 7, "minecraft:chicken": 2 }, 3).every((l) => l.shares.length === 1), true);
  assert.deepEqual(planLoads({ "minecraft:mutton": 50, "minecraft:beef": 19, "minecraft:porkchop": 10 }).map((l) => l.shares), [[25, 25], [19], [10]]);
  // a small batch stays in one
  assert.deepEqual(planLoads({ "minecraft:mutton": 6 })[0]!.shares, [6]);
  // the furnace menu's player slots: main 9-35 at 3-29, hotbar 0-8 at 30-38
  assert.equal(menuSlot(9, 3), 3);
  assert.equal(menuSlot(35, 3), 29);
  assert.equal(menuSlot(0, 3), 30);
});

test("cook_food makes smokers from the kit, cooks all the raw meat and carries the smokers away", async () => {
  // E1 12-30: the beds' hunt left 26 raw mutton never cooked, and the kit's beef ran out in the blaze fights
  const h = field();
  try {
    const { world, cook } = h;
    world.give("minecraft:mutton", 26, 5).give("minecraft:beef", 7, 6);
    const out = await cook({ waitSeconds: 50 });
    assert.match(out, /\[done\]/, out);
    assert.equal(world.count("minecraft:cooked_mutton"), 26, out);
    assert.equal(world.count("minecraft:cooked_beef"), 62, out);
    assert.equal(world.count("minecraft:mutton") + world.count("minecraft:beef"), 0, "nothing left raw");
    assert.equal(world.count("minecraft:smoker"), 3, `the three smokers came back: ${out}`);
    assert.equal([...world.blocks.values()].filter((id) => /smoker|furnace|crafting_table/.test(id)).length, 0, "none left standing");
    assert.match(out, /cooked food carried: 88/);
    // logs: 3 smokers (12), fuel for 13 + 13 + 7 (9 + 9 + 5 planks, made in 4s), a table (1); some left
    assert.ok(world.count("minecraft:oak_log") >= 4, `logs left: ${world.count("minecraft:oak_log")}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("cook_food uses the smokers carried and makes none", async () => {
  const h = field();
  try {
    const { world, cook } = h;
    world.give("minecraft:smoker", 2, 7).give("minecraft:porkchop", 5, 5).give("minecraft:chicken", 3, 6);
    const out = await cook({ waitSeconds: 50 });
    assert.match(out, /\[done\]/, out);
    assert.equal(world.count("minecraft:cooked_porkchop"), 5, out);
    assert.equal(world.count("minecraft:cooked_chicken"), 3, out);
    assert.equal(world.count("minecraft:smoker"), 2, out);
    assert.equal(world.count("minecraft:oak_log"), 28 - 2, `only fuel was made (8 planks from 2 logs): ${out}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("cook_food smelts the raw iron carried in a furnace of its own (made from cobblestone), beside the smokers for the meat", async () => {
  // ST1 (01-01 practice): one iron for a spare shield took a0-stock to 16 minutes, smelted by hand after a climb out
  const h = field();
  try {
    const { world, cook } = h;
    world.give("minecraft:smoker", 2, 7).give("minecraft:mutton", 10, 5).give("minecraft:raw_iron", 1, 6);
    const out = await cook({ waitSeconds: 50 });
    assert.match(out, /\[done\]/, out);
    assert.equal(world.count("minecraft:iron_ingot"), 1, out);
    assert.equal(world.count("minecraft:raw_iron"), 0, out);
    assert.equal(world.count("minecraft:cooked_mutton"), 10, out);
    assert.equal(world.count("minecraft:smoker"), 2, `the smokers came back and none was made of the furnace: ${out}`);
    assert.equal(world.count("minecraft:furnace"), 1, out);
    assert.match(out, /iron_ingot/, out);
    assert.equal([...world.blocks.values()].filter((id) => /smoker|furnace/.test(id)).length, 0, "none left standing");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("cook_food with only raw iron and smokers carried makes a furnace for it", async () => {
  const h = field();
  try {
    const { world, cook } = h;
    world.give("minecraft:smoker", 3, 7).give("minecraft:raw_iron", 2, 6);
    const out = await cook({ waitSeconds: 50 });
    assert.match(out, /\[done\]/, out);
    assert.equal(world.count("minecraft:iron_ingot"), 2, out);
    assert.equal(world.count("minecraft:furnace"), 1, out);
    assert.equal(world.count("minecraft:smoker"), 3, out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("cook_food after a dig throws the diorite, gravel and dirt before any cobblestone, and the smokers come back", async () => {
  // SK1 (01-01 practice): 230 cobblestone thrown and the smokers left behind in a bag full of branch_mine's stone
  const h = field();
  try {
    const { world, cook } = h;
    world.give("minecraft:smoker", 2, 7).give("minecraft:mutton", 20, 5).give("minecraft:raw_iron", 1, 6);
    for (let s = 8; s < 36; s++) world.give(s % 4 === 0 ? "minecraft:cobblestone" : s % 4 === 1 ? "minecraft:diorite" : s % 4 === 2 ? "minecraft:gravel" : "minecraft:andesite", s % 4 === 0 ? 64 : 20, s);
    const stone = world.count("minecraft:cobblestone");
    const out = await cook({ waitSeconds: 50 });
    assert.match(out, /\[done\]/, out);
    assert.equal(world.count("minecraft:iron_ingot"), 1, out);
    assert.equal(world.count("minecraft:smoker"), 2, `the smokers came back: ${out}`);
    assert.equal(world.count("minecraft:cobblestone"), stone - 8, `only the furnace's cobblestone went: ${out}`);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("cook_food with nothing raw says so", async () => {
  const h = field();
  try {
    const out = await h.cook({ waitSeconds: 20 });
    assert.match(out, /nothing raw to cook; cooked food carried: 55/);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("cook_food short of logs uses furnaces, cooks what its fuel burns, says how many logs to get, and throws the hunt's leather before the cobblestone", async () => {
  const h = field();
  try {
    const { world, cook } = h;
    world.slots.delete(3);
    world.give("minecraft:oak_log", 3, 3).give("minecraft:mutton", 20, 5);
    // a full bag: cobblestone in stacks, and the hunt's leather and feathers
    for (let s = 6; s < 36; s++) world.give(s % 3 === 0 ? "minecraft:cobblestone" : s % 3 === 1 ? "minecraft:arrow" : "minecraft:torch", 64, s);
    world.slots.set(30, { id: "minecraft:leather", count: 11 });
    world.slots.set(31, { id: "minecraft:feather", count: 5 });
    world.slots.set(32, { id: "minecraft:white_wool", count: 4 });
    world.slots.set(33, { id: "minecraft:stick", count: 2 });
    const stone = world.count("minecraft:cobblestone");
    const out = await cook({ waitSeconds: 50 });
    assert.match(out, /\[done\]/, out);
    assert.equal(world.count("minecraft:leather"), 0, "the leather went");
    assert.equal(world.count("minecraft:cobblestone"), stone - 16, `only the two furnaces' cobblestone went: ${out}`);
    assert.equal(world.count("minecraft:furnace"), 2, out);
    assert.ok(world.count("minecraft:cooked_mutton") === 10 && world.count("minecraft:mutton") === 10, out);
    assert.match(out, /short of fuel: get \d+ or more logs/, out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("cook_food first fetches the smokers an earlier cook left standing when its job was killed (nightfall), with the food in them", async () => {
  // A3 12-31: the supervisor's night interrupt killed the MCP server at 13:14 with two smokers full of mutton
  const h = field();
  try {
    const { world, rt, cook } = h;
    const at = { x: 6, y: 64, z: 3 };
    world.blocks.set(`${at.x},${at.y},${at.z}`, "minecraft:smoker");
    world.containers.set(`${at.x},${at.y},${at.z}`, new Map([[0, { id: "minecraft:mutton", count: 4 }], [1, { id: "minecraft:oak_planks", count: 3 }], [2, { id: "minecraft:cooked_mutton", count: 17 }]]));
    const w = await rt.world();
    rt.memory.add(w, { kind: "place", title: "smoker set down by cook_food", tags: ["cook_food"], pos: { dim: "minecraft:overworld", ...at }, fingerprint: "minecraft:smoker" });
    const out = await cook({ waitSeconds: 50 });
    assert.match(out, /\[done\]/, out);
    assert.match(out, /fetched 1 station an earlier cook left standing/, out);
    assert.equal(world.count("minecraft:cooked_mutton"), 21, `the 17 cooked and the 4 raw, cooked now: ${out}`);
    assert.equal(world.count("minecraft:mutton"), 0, out);
    assert.equal(world.blocks.get(`${at.x},${at.y},${at.z}`) ?? "minecraft:air", "minecraft:air", "the smoker was taken");
    assert.ok(world.count("minecraft:smoker") >= 1, out);
    assert.equal(rt.memory.inBox(w, "minecraft:overworld", -50, 50, -50, 50).filter((m) => m.tags.includes("cook_food")).length, 0, "nothing left to fetch");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

