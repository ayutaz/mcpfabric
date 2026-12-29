import assert from "node:assert/strict";
import { test } from "node:test";

import { watchEndArrival } from "../src/agent/end-arrival.js";
import { AgentRuntime } from "../src/agent/runtime.js";
import { travel } from "../src/agent/skills.js";
import { FakeWorld, vanillaRecipes } from "./fake-world.js";

type Input = Record<string, unknown>;

/** The End's arrival platform (5x5 obsidian at y 48 round 100 0), void around it, the island from x 92 west. */
function endWorld() {
  const world = new FakeWorld();
  world.recipes = vanillaRecipes();
  world.followY = true;
  for (let x = 98; x <= 102; x++) for (let z = -2; z <= 2; z++) world.set({ x, y: 48, z }, "minecraft:obsidian");
  for (let x = 60; x <= 92; x++) for (let z = -6; z <= 6; z++) world.set({ x, y: 48, z }, "minecraft:end_stone");
  // Every control.setInput, in order, with the place calls between them.
  const inputs: { input?: Input; place?: string }[] = [];
  const call = world.call.bind(world);
  world.call = (async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "control.setInput") inputs.push({ input: { ...params } });
    if (method === "interact.placeAt") inputs.push({ place: `${params.x},${params.y},${params.z}` });
    return call(method, params);
  }) as typeof world.call;
  const rt = new AgentRuntime(world, { dbPath: ":memory:" });
  return { world, rt, inputs };
}

function ring(y: number): string[] {
  const cells: string[] = [];
  for (let x = 98; x <= 102; x++) for (let z = -2; z <= 2; z++) if (x === 98 || x === 102 || z === -2 || z === 2) cells.push(`${x},${y},${z}`);
  return cells;
}

async function waitJob(rt: AgentRuntime, id: number, ms = 20_000) {
  for (let i = 0; i < ms / 50 && rt.jobs.get(id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
  return rt.jobs.get(id)!;
}

test("arriving on the End's platform walls it in at once, two high, before the model does anything", async () => {
  // C1 (12-29 14:39): 25 s on the open platform with no tool running, then the dragon's wings flung the player off.
  const { world, rt } = endWorld();
  world.reflexes = true;
  world.give("minecraft:cobblestone", 64, 4);
  world.player.dimension = "minecraft:overworld";
  world.player.x = 630.5;
  world.player.y = -21;
  world.player.z = 1367.5;
  const stop = watchEndArrival(rt, 20);
  try {
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(rt.jobs.running(), undefined, "nothing in the Overworld");
    Object.assign(world.player, { dimension: "minecraft:the_end", x: 100.5, y: 49, z: 0.5 });
    let job = rt.jobs.running();
    for (let i = 0; i < 100 && !job; i++) {
      await new Promise((r) => setTimeout(r, 20));
      job = rt.jobs.running() ?? rt.jobs.get(undefined);
    }
    assert.ok(job, "a job started on arrival");
    assert.equal(job.kind, "end_wall");
    const done = await waitJob(rt, job.id);
    assert.equal(done.state, "done", String(done.result));
    assert.match(String(done.result), /walled the End platform in, 2 high \(32 blocks placed\)/);
    for (const cell of [...ring(49), ...ring(50)]) assert.equal(world.blocks.get(cell), "minecraft:cobblestone", cell);
    for (let x = 99; x <= 101; x++) for (let z = -1; z <= 1; z++) assert.ok(!world.blocks.has(`${x},49,${z}`), `inside free at ${x} ${z}`);
    // Once only for one arrival.
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(rt.jobs.running(), undefined);
  } finally {
    stop();
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("with blocks for one row only, the platform's wall is one high and the rest is kept for the bridge", async () => {
  const { world, rt } = endWorld();
  world.player.dimension = "minecraft:the_end";
  Object.assign(world.player, { x: 100.5, y: 49, z: 0.5 });
  world.give("minecraft:cobblestone", 30, 4);
  world.noPath = (p, t) => p.x > 93 && Math.hypot(t.x - p.x, t.z - p.z) > 2;
  const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 70, y: 49, z: 0 }, { reach: 2 }));
  try {
    const j = await waitJob(rt, job.id);
    const log = j.log.join("\n");
    assert.equal(j.state, "done", `${String(j.result)}\n${log}`);
    assert.match(log, /walled the End platform in, 1 high \(16 blocks placed\)/, log);
    assert.ok(!world.blocks.has("98,50,0") && !world.blocks.has("102,50,0"), "no second row");
    assert.match(log, /bridged 5 blocks from the End platform: island ground at 92 48 0/, log);
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("travel from the End platform breaks out of the wall on the island's side and bridges sneaking", async () => {
  const { world, rt, inputs } = endWorld();
  world.player.dimension = "minecraft:the_end";
  Object.assign(world.player, { x: 100.5, y: 49, z: 0.5 });
  world.give("minecraft:cobblestone", 64, 4).give("minecraft:diamond_pickaxe", 1, 0);
  world.noPath = (p, t) => p.x > 93 && Math.hypot(t.x - p.x, t.z - p.z) > 2;
  const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 70, y: 49, z: 0 }, { reach: 2 }));
  try {
    const j = await waitJob(rt, job.id);
    const log = j.log.join("\n");
    assert.equal(j.state, "done", `${String(j.result)}\n${log}`);
    assert.match(log, /walled the End platform in, 2 high/, log);
    assert.match(log, /bridged 5 blocks from the End platform: island ground at 92 48 0/, log);
    // Out through the wall on the island's side only.
    assert.ok(!world.blocks.has("98,49,0") && !world.blocks.has("98,50,0"), "the way out is open");
    for (const cell of [...ring(49), ...ring(50)].filter((c) => c !== "98,49,0" && c !== "98,50,0")) assert.ok(world.blocks.has(cell), `wall at ${cell}`);
    // Sneak held from before the first bridge block until on the island.
    const firstBridge = inputs.findIndex((e) => e.place === "97,48,0");
    assert.ok(firstBridge > 0, "the bridge was laid");
    const before = inputs.slice(0, firstBridge).filter((e) => e.input && "sneak" in e.input);
    assert.equal(before.at(-1)?.input?.sneak, true, JSON.stringify(inputs.slice(0, firstBridge)));
    const after = inputs.slice(firstBridge).filter((e) => e.input && "sneak" in e.input);
    assert.deepEqual(after.map((e) => e.input!.sneak), [false], "let go only on the island");
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("travel waits inside the wall while the dragon is near, and a hit on the bridge sends the player back in", async () => {
  // C1 (12-29 14:37): hit twice on the platform as travel set out, and flung into the void with none of the bridge laid.
  const { world, rt, inputs } = endWorld();
  world.player.dimension = "minecraft:the_end";
  Object.assign(world.player, { x: 100.5, y: 49, z: 0.5 });
  world.give("minecraft:cobblestone", 64, 4).give("minecraft:diamond_pickaxe", 1, 0).give("minecraft:diamond_sword", 1, 1).give("minecraft:shield", 1, 7);
  // Void between: no path from the platform or the bridge toward the island, but along them (back in, too).
  world.noPath = (p, t) => p.x > 93 && t.x < 93 && Math.hypot(t.x - p.x, t.z - p.z) > 2;
  const dragon = { uuid: "d1", type: "minecraft:ender_dragon", x: 80.5, y: 60, z: 0.5, health: 200 };
  world.mobs.push(dragon);
  // The dragon flies off after the sixth look for it (two go to the wall's order); one hit on the bridge's third block.
  let looks = 0;
  const call = world.call.bind(world);
  world.call = (async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "perception.entities" && ++looks >= 6) dragon.x = 300;
    return call(method, params);
  }) as typeof world.call;
  let hit = false;
  world.onBlocks = () => {
    if (!hit && world.player.x < 96 && world.player.x > 94) {
      hit = true;
      world.player.health -= 4;
    }
  };
  const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 70, y: 49, z: 0 }, { reach: 2 }));
  try {
    const j = await waitJob(rt, job.id, 30_000);
    const log = j.log.join("\n");
    assert.equal(j.state, "done", `${String(j.result)}\n${log}`);
    assert.match(log, /the dragon is 20 blocks off: waiting inside the wall for it to fly off/, log);
    assert.match(log, /shield raised toward the dragon/, log);
    // The wall went up on the dragon's side (west) first.
    const places = inputs.filter((e) => e.place).map((e) => e.place!);
    assert.deepEqual(places.slice(0, 5).map((c) => c.split(",")[0]), ["98", "98", "98", "98", "98"], places.slice(0, 8).join(" "));
    assert.match(log, /hit on the bridge \(health 20\.0 → 16\.0\) at 9[56] 49 [01]: back inside the wall on the End platform/, log);
    assert.match(log, /bridged \d blocks from the End platform: island ground at 92 48 0/, log);
    for (let x = 93; x <= 97; x++) assert.equal(world.blocks.get(`${x},48,0`), "minecraft:cobblestone", `bridge at ${x}`);
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});
