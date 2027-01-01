import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";

import { AgentRuntime } from "../src/agent/runtime.js";
import { makeRoom, PILLAR_BLOCK } from "../src/agent/skills.js";
import { AGENT_TOOLS, AgentSession } from "../src/agent/tools.js";
import { FakeWorld, vanillaRecipes } from "./fake-world.js";

/**
 * a3-dragon@E2 (2027-01-01): out of the rods with a full inventory (184 nether bricks, soul sand, soul soil, bones,
 * the kit's cobblestone), the pearls of five endermen lay at the player's feet for 35 minutes: fight left them where
 * they fell and pick_up_items walked onto them eight times, "picked up 0 items".
 */
function full() {
  const world = new FakeWorld();
  world.recipes = vanillaRecipes();
  world.give("minecraft:diamond_sword", 1, 0).give("minecraft:diamond_pickaxe", 1, 1).give("minecraft:cooked_beef", 30, 2);
  const fill = ["minecraft:cobblestone", "minecraft:arrow", "minecraft:nether_bricks", "minecraft:torch", "minecraft:soul_sand", "minecraft:bone"];
  for (let s = 3; s < 36; s++) world.give(fill[s % fill.length]!, s % fill.length === 5 ? 12 : 64, s);
  const rt = new AgentRuntime(world, { dbPath: ":memory:" });
  const session = new AgentSession();
  const tool = (name: string, args: Record<string, unknown> = {}) => {
    const def = AGENT_TOOLS.find((t) => t.name === name)!;
    return def.run(rt, session, z.object(def.inputSchema).parse(args));
  };
  return { world, rt, tool };
}

test("a fight for endermen with a full inventory throws the fortress's junk first and picks up each pearl where its enderman died", async () => {
  const h = full();
  try {
    const { world, tool } = h;
    const stone = world.count("minecraft:cobblestone");
    const junk = () => world.count("minecraft:nether_bricks") + world.count("minecraft:soul_sand") + world.count("minecraft:bone");
    const junk0 = junk();
    world.mobs.push({ uuid: "e1", type: "minecraft:enderman", x: 3, y: 64, z: 3, health: 14, drop: "minecraft:ender_pearl", dropAt: { x: 1.5, y: 0, z: 0.5 } });
    world.mobs.push({ uuid: "e2", type: "minecraft:enderman", x: -4, y: 64, z: 2, health: 14, drop: "minecraft:ender_pearl", dropAt: { x: -1.2, y: 0, z: 1.4 } });
    const out = await tool("fight", { types: ["enderman"], radius: 12, waitSeconds: 40 });
    assert.match(out, /\[done\]/, out);
    assert.equal(world.count("minecraft:ender_pearl"), 2, `both pearls picked up by the fight: ${out}`);
    assert.equal(world.drops.filter((d) => d.id === "minecraft:ender_pearl").length, 0, "none left lying");
    assert.equal(world.count("minecraft:cobblestone"), stone, "the kit's cobblestone is kept");
    assert.ok(junk() < junk0, "junk went");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("pick_up_items with a full inventory makes room and picks up the pearl, and a job's result says when the inventory is full", async () => {
  const h = full();
  try {
    const { world, tool } = h;
    const out0 = await tool("pick_up_items", { x: 0, y: 64, z: 0, radius: 6, waitSeconds: 20 });
    assert.match(out0, /inventory FULL: nothing can be picked up/, out0);
    assert.match(out0, /cobblestone last, keeping about 64 cobblestone or netherrack for walls and pillars\), never arrows/, out0);
    assert.match(out0, /throw away only stone-like blocks[^\n]*never arrows, beds, ender eyes or pearls, food, flint and steel, the water bucket or the shield/, out0);
    world.drops.push({ uuid: "p1", id: "minecraft:ender_pearl", count: 1, x: 3.5, y: 64, z: 2.5 });
    const out = await tool("pick_up_items", { x: 3, y: 64, z: 2, radius: 6, waitSeconds: 20 });
    assert.match(out, /picked up 1 item/, out);
    assert.equal(world.count("minecraft:ender_pearl"), 1, out);
    assert.doesNotMatch(out, /inventory FULL/, out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a fight lets an enderman it gets no nearer to be after 15 s and goes on to the one it can reach", async () => {
  // FA1 (2027-01-01): three fights of two to three minutes at "enderman 40hp at 27m" on a ledge with no path
  const h = full();
  try {
    const { world, tool } = h;
    world.noPathUp = true;
    world.mobs.push({ uuid: "ledge", type: "minecraft:enderman", x: 6, y: 70, z: 6, health: 40, drop: "minecraft:ender_pearl" });
    world.mobs.push({ uuid: "low", type: "minecraft:enderman", x: -9, y: 64, z: -8, health: 14, drop: "minecraft:ender_pearl" });
    const out = await tool("fight", { types: ["enderman"], radius: 16, maxSeconds: 60, waitSeconds: 50 });
    assert.match(out, /\[done\]/, out);
    assert.match(out, /1 left out of reach/, out);
    assert.match(out, /stayed .* off for 15 s: out of reach/, out);
    assert.deepEqual(world.mobs.map((m) => m.uuid), ["ledge"], out);
    assert.equal(world.count("minecraft:ender_pearl"), 1, out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("with a shield, a fight first looks an enderman it gets no nearer to in the eyes to call it over, then lets it be", async () => {
  // FA3 (2027-01-01): endermen let be at once sent the model to fight hold, 10 minutes for 2 kills
  const h = full();
  try {
    const { world, tool } = h;
    world.slots.set(33, { id: "minecraft:shield", count: 1 });
    world.noPathUp = true;
    world.mobs.push({ uuid: "ledge", type: "minecraft:enderman", x: 6, y: 70, z: 6, health: 40, drop: "minecraft:ender_pearl" });
    const out = await tool("fight", { types: ["enderman"], radius: 16, maxSeconds: 45, waitSeconds: 50 });
    assert.match(out, /\[done\]/, out);
    assert.match(out, /looked it in the eyes to call it over/, out);
    assert.match(out, /1 left out of reach/, out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("travel_to steps to the middle of its cell when a pillar step fails off it, and then climbs", async () => {
  // PA1 (2027-01-01 10:20): 0.22 off the middle under a low ceiling over the next column, every pillar step failed
  const h = full();
  try {
    const { world, tool } = h;
    Object.assign(world.player, { x: 0.5, y: 64, z: 0.78 });
    world.navFail = (p) => (Math.abs(p.z - Math.floor(p.z) - 0.5) > 0.15 ? "pillar_failed" : undefined);
    const out = await tool("travel_to", { x: 0, y: 64, z: 8, waitSeconds: 50 });
    assert.match(out, /stepped to its middle/, out);
    assert.match(out, /arrived near/, out);
    assert.doesNotMatch(out, /dig_up's staircase/, out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a fight holds its swing at an enderman while a zombified piglin stands next to it, and strikes once it stands clear", async () => {
  // PP1 (2027-01-01 11:37): zombified piglins turned on the player fighting endermen among them, and slew it
  const h = full();
  try {
    const { world, tool } = h;
    world.mobs.push({ uuid: "e1", type: "minecraft:enderman", x: 2, y: 64, z: 0, health: 40, drop: "minecraft:ender_pearl" });
    world.mobs.push({ uuid: "zp", type: "minecraft:zombified_piglin", x: 2.5, y: 64, z: 1.5, health: 20 });
    const zp = world.mobs[world.mobs.length - 1]!;
    setTimeout(() => (zp.x = 14), 2500);
    const out = await tool("fight", { types: ["enderman"], radius: 16, maxSeconds: 30, waitSeconds: 35 });
    assert.match(out, /held the swing at the enderman: a zombified_piglin stands next to it/, out);
    assert.match(out, /1 target killed or gone/, out);
    assert.ok(!world.calls.includes("attack:zp"), "the zombified piglin was never struck");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("making room never throws the last 64 pillar blocks (the End's cages), and throws the fortress's blocks first", async () => {
  // a3-dragon@E2 (2027-01-01) ran out of blocks to pillar with at the End's cages
  const world = new FakeWorld();
  world.give("minecraft:diamond_sword", 1, 0).give("minecraft:dirt", 40, 3).give("minecraft:cobblestone", 20, 4).give("minecraft:cobblestone", 10, 5);
  world.give("minecraft:cobblestone", 5, 6).give("minecraft:andesite", 30, 7);
  for (let s = 8; s < 36; s++) world.give(s % 2 ? "minecraft:nether_bricks" : "minecraft:soul_sand", 64, s);
  const rt = new AgentRuntime(world, { dbPath: ":memory:" });
  try {
    const job = rt.jobs.start("room", "test", (ctx) => makeRoom(rt, ctx, 36).then(() => "ok"));
    for (let i = 0; i < 200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 20));
    const left = [...world.slots.values()];
    const pillars = left.filter((s) => PILLAR_BLOCK.test(s.id)).reduce((t, s) => t + s.count, 0);
    assert.ok(pillars >= 64, `pillar blocks left: ${pillars} (${JSON.stringify(left)})`);
    assert.ok(!left.some((s) => /nether_bricks|soul_sand/.test(s.id)), JSON.stringify(left));
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("a fight for pearls walks to endermen seen beyond its radius, calls them over first, and stops once it has enough", async () => {
  // FA2, FA3 (2027-01-01): 8 and 11 fights ended "no enderman within 32", each followed by a model turn and a walk
  const h = full();
  try {
    const { world, tool } = h;
    world.slots.set(33, { id: "minecraft:shield", count: 1 });
    world.mobs.push({ uuid: "near", type: "minecraft:enderman", x: 10, y: 64, z: 0, health: 40, drop: "minecraft:ender_pearl" });
    world.mobs.push({ uuid: "far", type: "minecraft:enderman", x: 0, y: 64, z: 40, health: 40, drop: "minecraft:ender_pearl" });
    world.mobs.push({ uuid: "spare", type: "minecraft:enderman", x: -30, y: 64, z: -30, health: 40, drop: "minecraft:ender_pearl" });
    const out = await tool("fight", { types: ["enderman"], radius: 16, maxSeconds: 45, pearls: 2, waitSeconds: 50 });
    assert.match(out, /the enderman at 10 64 0 10m off: looked it in the eyes to call it over/, out);
    assert.match(out, /no enderman within 16: walking to one seen at 0 64 40/, out);
    assert.match(out, /enough: 2 ender pearls/, out);
    assert.ok(world.mobs.some((m) => m.uuid === "spare"), "the third is left alone");
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a fight for pearls eats and heals before walking to an enderman further off, and calls none over while low", async () => {
  // FA4 (2027-01-01): walked to endermen 50 to 65 blocks off at health 11 to 14, called more over, slain by them
  const h = full();
  try {
    const { world, tool } = h;
    world.slots.set(33, { id: "minecraft:shield", count: 1 });
    Object.assign(world.player, { health: 12, food: 10 });
    setTimeout(() => (world.player.health = 20), 5000);
    world.mobs.push({ uuid: "far", type: "minecraft:enderman", x: 0, y: 64, z: 40, health: 40, drop: "minecraft:ender_pearl" });
    const out = await tool("fight", { types: ["enderman"], radius: 16, maxSeconds: 40, pearls: 1, waitSeconds: 45 });
    assert.match(out, /ate cooked_beef before walking on \(health 12, food 10\)/, out);
    assert.match(out, /walking to one seen at 0 64 40/, out);
    assert.match(out, /enough: 1 ender pearls/, out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a fight steps to open ground an enderman up on a ledge is in sight from, when it is out of reach and out of sight, and calls it over from there", async () => {
  // PA4 (2027-01-01): 15 minutes in a forest of ledges letting endermen 30 blocks up be, none in sight from where it stood
  const h = full();
  try {
    const { world, tool } = h;
    world.slots.set(33, { id: "minecraft:shield", count: 1 });
    world.noPathUp = true;
    // a roof over the player hides the enderman up the ledge
    for (let x = -1; x <= 2; x++) for (let z = -1; z <= 3; z++) world.blocks.set(`${x},66,${z}`, "minecraft:stone");
    world.mobs.push({ uuid: "ledge", type: "minecraft:enderman", x: 0.5, y: 80, z: 12.5, health: 40, drop: "minecraft:ender_pearl" });
    const out = await tool("fight", { types: ["enderman"], radius: 24, maxSeconds: 45, waitSeconds: 50 });
    assert.match(out, /the enderman at 1 80 13 is out of reach and out of sight: stepping to -?\d+(\.5)? 64 -?\d+(\.5)?, where its eyes are in sight/, out);
    assert.match(out, /off, up out of reach: looked it in the eyes to call it over/, out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a fight for pearls faces an enderman close by and out of reach with the shield up, neither letting it be nor eating", async () => {
  // E4 (2027-01-02 01:45): dug 4 blocks down, "the enderman at 26 55 -267 stayed 3m off for 15 s: out of reach, let be",
  // then "ate cooked_beef between endermen" three times at health 15 to 14, and slain by that enderman
  const h = full();
  try {
    const { world, tool } = h;
    world.slots.set(33, { id: "minecraft:shield", count: 1 });
    world.noPathUp = true;
    Object.assign(world.player, { health: 15, food: 14 });
    world.mobs.push({ uuid: "rim", type: "minecraft:enderman", x: 2.5, y: 68, z: 0.5, health: 40, drop: "minecraft:ender_pearl" });
    const out = await tool("fight", { types: ["enderman"], radius: 24, maxSeconds: 8, pearls: 6, waitSeconds: 20 });
    assert.match(out, /the enderman at 3 68 1 is \d(\.\d)?m off and out of reach: shield up toward it, not let be/, out);
    assert.doesNotMatch(out, /let be for now/, out);
    assert.doesNotMatch(out, /between endermen/, out);
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});

test("a fight for wool stops once the beds carried and the beds its wool makes come to `beds`, before walking if they already do", async () => {
  // E3 (2027-01-01): 14 white wool and 2 beds 145 s before its 300 s hunt ended, then 171 s more with wool for the last 2.
  const h = full();
  try {
    const { world, tool } = h;
    world.give("minecraft:white_bed", 1, 20).give("minecraft:white_bed", 1, 21).give("minecraft:white_wool", 11, 22).give("minecraft:gray_wool", 2, 23);
    world.mobs.push({ uuid: "s1", type: "minecraft:sheep", x: 3, y: 64, z: 0, health: 8, kind: "passive", drop: "minecraft:white_wool" });
    world.mobs.push({ uuid: "s2", type: "minecraft:sheep", x: 0, y: 64, z: 20, health: 8, kind: "passive", drop: "minecraft:white_wool" });
    const out = await tool("fight", { types: ["sheep"], radius: 24, seek: 8, maxSeconds: 60, beds: 6, waitSeconds: 50 });
    assert.match(out, /enough for 6 beds: 2 carried and wool for 4 more \(12 white_wool\) — craft_item the beds now with count 6/, out);
    assert.ok(world.mobs.some((m) => m.uuid === "s2"), "the second sheep is left alone");
    assert.ok(world.player.z < 10, `it did not walk on toward the second sheep (at z ${world.player.z})`);
    const again = await tool("fight", { types: ["sheep"], radius: 24, seek: 8, maxSeconds: 60, beds: 6, waitSeconds: 50 });
    assert.match(again, /enough for 6 beds: 2 carried[\s\S]*: 0 hits/, again);
    assert.ok(world.mobs.some((m) => m.uuid === "s2"));
  } finally {
    await h.rt.jobs.cancel().catch(() => undefined);
    h.rt.close();
  }
});
