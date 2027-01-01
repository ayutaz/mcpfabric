import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";

import { AgentRuntime } from "../src/agent/runtime.js";
import { AGENT_TOOLS, AgentSession } from "../src/agent/tools.js";
import { FakeWorld, vanillaRecipes } from "./fake-world.js";

/**
 * The exit fountain (bedrock at 0 0, y 64-67) with the player 15 out east, three beds, cobblestone and food, and a
 * dragon that perches with its head 6.5 out `headX` (+1 east toward the player, -1 west away from it). A bed's blast
 * takes 1 + 70 scaled by its distance from the head; one that kills it lights the exit portal.
 */
function fountain(headX: 1 | -1) {
  const world = new FakeWorld();
  world.recipes = vanillaRecipes();
  world.player.dimension = "minecraft:the_end";
  world.give("minecraft:diamond_sword", 1, 0).give("minecraft:white_bed", 3, 2).give("minecraft:cobblestone", 64, 3).give("minecraft:cooked_beef", 8, 4);
  for (let y = 64; y <= 67; y++) world.set({ x: 0, y, z: 0 }, "minecraft:bedrock");
  world.player.x = 15.5;
  const dragon = { uuid: "dragon", type: "minecraft:ender_dragon", kind: "hostile", x: 60, y: 80, z: 0.5, health: 40 };
  world.mobs.push(dragon);
  const parts = (on: boolean) => {
    world.mobs = world.mobs.filter((m) => !m.uuid.startsWith("part-"));
    if (!on) return;
    const at = (name: string, dx: number, dy: number, dz: number) =>
      world.mobs.push({ uuid: `part-${name}`, type: "minecraft:ender_dragon", kind: "other", x: dragon.x + dx * headX, y: dragon.y + dy, z: dragon.z + dz, health: 0 });
    at("head", 6.5, -1, 0); at("neck", 5.5, -1, 0); at("body", -0.5, 0, 0); at("wing1", 0, 2, 4.5); at("wing2", 0, 2, -4.5);
    at("tail1", -3.5, 1.5, 0); at("tail2", -5.5, 1.5, 0); at("tail3", -7.5, 1.5, 0);
  };
  let polls = 0;
  const call = world.call.bind(world);
  (world as unknown as { call: typeof call }).call = async (method, params = {}) => {
    if (method === "perception.entities" && (params.kinds as string[] | undefined)?.includes("hostile") && ++polls === 3) {
      [dragon.x, dragon.y, dragon.z] = [0.5, 68, 0.5];
      parts(true);
    }
    // The game's own healing: with 18 food or more, the health comes back; below it, never.
    if (method === "player.getState" && world.player.food >= 18 && world.player.health < 20) world.player.health = Math.min(20, world.player.health + 0.25);
    return call(method, params);
  };
  world.onExplode = (at) => {
    const head = world.mobs.find((m) => m.uuid === "part-head");
    if (!head) return;
    const i = Math.max(0, 1 - Math.hypot(at.x - head.x, at.y - head.y, at.z - head.z) / 10);
    dragon.health -= ((i * i + i) / 2) * 70 + 1;
    if (dragon.health <= 0) {
      world.mobs = world.mobs.filter((m) => m.uuid !== "dragon" && !m.uuid.startsWith("part-"));
      for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) world.set({ x, y: 64, z }, "minecraft:end_portal");
    }
  };
  const rt = new AgentRuntime(world, { dbPath: ":memory:" });
  const session = new AgentSession();
  const def = AGENT_TOOLS.find((t) => t.name === "bed_bomb")!;
  const bedBomb = (args: Record<string, unknown>) => def.run(rt, session, z.object(def.inputSchema).parse(args));
  return { world, rt, bedBomb };
}

test("bed_bomb goes round to the side of a head turned away from its wall, eats first, and walls the side spot before the bed", async () => {
  // E1 (12-31 02:13-02:19): three perches with the head away from the wall spot, health 16 and food 17 (no healing by
  // itself), and the job only re-announced the side spot ("faces away from 11 63 1: to its side, -15 63 2") for 5.5
  // minutes without a bed; the model cancelled it and finished the dragon with the sword.
  const { world, rt, bedBomb } = fountain(-1);
  world.player.health = 16;
  world.player.food = 16;
  const xs: number[] = [];
  const call = world.call.bind(world);
  (world as unknown as { call: typeof call }).call = async (method, params = {}) => {
    if (method === "player.getState") xs.push(world.player.x);
    return call(method, params);
  };
  try {
    const out = await bedBomb({ maxSeconds: 40, waitSeconds: 50 });
    assert.match(out, /faces away from 12 64 1: ate cooked_beef before going round to its side \(health 16\)/, out);
    assert.match(out, /faces away from 12 64 1: going round to its side \(the bed from -9 64 1, waiting at -15 64 1\)/, out);
    assert.match(out, /bed 1 at -[67] 6\d 0[^\n]*: dragon 40 → 0/, out);
    assert.match(out, /\[done\][\s\S]*the dragon is dead \(the exit portal is lit\): 1 bed set off in 1 perch/, out);
    assert.ok(Math.min(...xs) < -8, `it went round to the west side: lowest x ${Math.min(...xs).toFixed(1)}`);
    // Walled on the fountain's side first, as home is: a bed there without it took 20 → 2 in diamond (practice 12-31).
    for (const z of [-1, 0, 1]) for (const y of [64, 65]) assert.match(String(world.blocks.get(`-9,${y},${z}`)), /cobblestone/, `the side spot's wall at -9 ${y} ${z}`);
  } finally {
    rt.close();
  }
});

test("bed_bomb with nothing to eat and no healing goes to the head's side at 16 rather than never", async () => {
  const { world, rt, bedBomb } = fountain(-1);
  world.slots.delete(4);
  world.player.health = 16;
  world.player.food = 16;
  try {
    const out = await bedBomb({ maxSeconds: 40, waitSeconds: 50 });
    assert.doesNotMatch(out, /ate cooked_beef/, out);
    assert.match(out, /going round to its side[\s\S]*bed 1 at -[67] 6\d 0[^\n]*: dragon 40 → 0, your health 16 →/, out);
  } finally {
    rt.close();
  }
});

test("bed_bomb strikes a dragon a bed could kill once with the sword before the click, so the kill is the player's", async () => {
  // LH1 (2027-01-01): the third bed took the dragon 57 -> 0 and the exit portal lit, but a bed's blast has no attacker
  // and the player had not hit it in the 5 s before: no one had the kill and end/kill_dragon never came.
  const { world, rt, bedBomb } = fountain(1);
  try {
    const t0 = Date.now();
    const stamps: [string, number][] = [];
    const call = world.call.bind(world);
    (world as unknown as { call: typeof call }).call = async (method, params = {}) => {
      if (method === "interact.attackEntity" || method === "interact.placeBlock") stamps.push([method, Date.now() - t0]);
      return call(method, params);
    };
    const out = await bedBomb({ maxSeconds: 40, waitSeconds: 50 });
    assert.match(out, /bed 1 at [^\n]*: dragon 40 → 0[^\n]*; the sword struck its head first \(a kill by the bed is yours\)/, out);
    const hit = world.calls.indexOf("attack:dragon");
    const boom = world.calls.findIndex((c) => c.startsWith("explode:"));
    assert.ok(hit >= 0 && hit < boom, `the strike before the blast: ${world.calls.join(" ")}`);
    const tHit = stamps.find(([m]) => m === "interact.attackEntity")![1];
    const tClick = stamps.find(([m, t]) => m === "interact.placeBlock" && t > tHit)![1];
    assert.ok(tClick - tHit >= 600, `the click ${tClick - tHit} ms after the strike: past the 10 ticks in which the blast would lose the strike's damage`);
  } finally {
    rt.close();
  }
});
