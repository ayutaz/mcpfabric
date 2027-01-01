import assert from "node:assert/strict";
import { test } from "node:test";

import { watchEndArrival } from "../src/agent/end-arrival.js";
import { AgentRuntime } from "../src/agent/runtime.js";
import { eatBest, escapeEndBreath, travel, wallEndPlatform } from "../src/agent/skills.js";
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
    if (method === "perception.entities" && (params.kinds as string[] | undefined)?.includes("hostile") && ++looks >= 6) dragon.x = 300;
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

/**
 * The dragon's breath on the platform: a cloud's box is `radius` round its middle and 0.5 high from its y. Each block
 * placed (about 0.8 s in the game, a cloud hits once a second) while the player's box touches it costs 4 health, as
 * in D1 (12-29 19:01: 19.5 → 15.5 → 11.5 → 7.5, dead in 5 s). A jump lifts the player 1.15 until the next placeAt,
 * which lands it on the block put under it, or back down; the walker's pillar step (nav.pathTo a block up with
 * allowPillar) puts one under the feet and stands on it. state.order lists the pillar steps and blocks placed.
 */
function breathWorld() {
  const env = endWorld();
  const { world } = env;
  const p = world.player;
  world.gravity = true;
  let airborne: number | undefined;
  // hurtOnPoll: each nav.status poll of a walk in a cloud costs 4 too (a walk of a block takes about a second).
  // walkerStuck: the walker's pillar step never puts its block in, "navigating pillar" until stopped (E1 12-30 21:42).
  const state = { dead: false, lowest: 20, fadeAfter: 8, order: [] as string[], hurtOnPoll: false, walkerStuck: false };
  let stuck = false;
  let overLooks = 0;
  const inCloud = () => world.mobs.some((m) => /area_effect_cloud$/.test(m.type) && Math.hypot(m.x - p.x, m.z - p.z) <= (m.radius ?? 3) + 0.3 && m.y < p.y + 1.8 && m.y + 0.5 > p.y);
  const hurt = () => {
    if (!inCloud()) return;
    p.health -= 4;
    state.lowest = Math.min(state.lowest, p.health);
    if (p.health <= 0) state.dead = true;
  };
  const call = world.call.bind(world);
  world.call = (async (method: string, params: Record<string, unknown> = {}) => {
    if (state.dead) throw new Error("dead");
    if (method === "control.setInput" && params.jump === true && airborne === undefined) {
      airborne = Math.floor(p.y + 0.01);
      p.y = airborne + 1.15;
    }
    // The walker's pillar step: up a block onto one put under the feet (half a second, before a fresh cloud's first hit).
    if (method === "nav.pathTo" && params.allowPillar === true && Math.floor(Number(params.y)) === Math.floor(p.y + 0.01) + 1 && state.walkerStuck) {
      state.order.push(`pillar stuck ${Math.floor(Number(params.x))},${Math.floor(Number(params.y))},${Math.floor(Number(params.z))}`);
      stuck = true;
      return { started: true, pathLength: 1 };
    }
    if (method === "nav.status" && stuck) return { active: true, state: "navigating", move: "pillar", remainingNodes: 1 };
    if (method === "nav.stop") stuck = false;
    if (method === "nav.pathTo" && params.allowPillar === true && Math.floor(Number(params.y)) === Math.floor(p.y + 0.01) + 1) {
      state.order.push(`pillar ${Math.floor(Number(params.x))},${Math.floor(Number(params.y))},${Math.floor(Number(params.z))}`);
      const cell = `${Math.floor(Number(params.x))},${Math.floor(p.y + 0.01)},${Math.floor(Number(params.z))}`;
      if (!world.blocks.has(cell)) {
        world.blocks.set(cell, "minecraft:cobblestone");
      }
      p.y = Math.floor(p.y + 0.01) + 1;
      return { started: true, pathLength: 1 };
    }
    if (method === "nav.status" && state.hurtOnPoll) hurt();
    if (method === "interact.placeAt") {
      hurt();
      const at = params as { x?: number; y?: number; z?: number };
      state.order.push(`place ${at.x},${at.y},${at.z}`);
    }
    // A cloud runs out once the wall stands and the player has been out of it for fadeAfter looks for entities: its 30 s.
    if (method === "perception.entities" && world.mobs.some((m) => /area_effect_cloud$/.test(m.type)) && !inCloud() && ring(50).every((c) => world.blocks.has(c)) && ++overLooks >= state.fadeAfter) {
      world.mobs = world.mobs.filter((m) => !/area_effect_cloud$/.test(m.type));
      overLooks = 0;
    }
    const out = await call(method, params);
    if (method === "player.getState" && airborne !== undefined) Object.assign(out as object, { onGround: false });
    if (method === "interact.placeAt" && airborne !== undefined) {
      const under = world.blocks.get(`${Math.floor(p.x)},${airborne},${Math.floor(p.z)}`);
      p.y = under ? airborne + 1 : airborne;
      airborne = undefined;
    }
    return out;
  }) as typeof world.call;
  return { ...env, state };
}

const cloudAt = (x: number, y: number, z: number, radius = 3) => ({ uuid: "breath", type: "minecraft:area_effect_cloud", kind: "object", x, y, z, health: 1, radius });

test("a fireball's breath landing on the player while the wall goes up sends it a block up, and the wall is finished", async () => {
  // D1 (12-29 19:01): at the 17th block a cloud came down on the player inside the half-built wall; the job went on
  // placing blocks in it and the player died in 5 s.
  const { world, rt, state } = breathWorld();
  world.player.dimension = "minecraft:the_end";
  Object.assign(world.player, { x: 100.5, y: 49, z: 0.5 });
  world.give("minecraft:cobblestone", 64, 4).give("minecraft:diamond_sword", 1, 1).give("minecraft:shield", 1, 7);
  world.mobs.push({ uuid: "d1", type: "minecraft:ender_dragon", x: 130.5, y: 70, z: 0.5, health: 200 });
  let places = 0;
  let raised = 0;
  const call = world.call.bind(world);
  world.call = (async (method: string, params: Record<string, unknown> = {}) => {
    // The cloud is put at the player's feet (within 4 blocks of the burst), as DragonFireball.onHit does.
    if (method === "interact.placeAt" && ++places === 17) world.mobs.push(cloudAt(world.player.x, world.player.y, world.player.z));
    if (method === "control.startUsing") raised++;
    return call(method, params);
  }) as typeof world.call;
  const job = rt.jobs.start("end_wall", "test", (ctx) => wallEndPlatform(rt, ctx));
  try {
    const j = await waitJob(rt, job.id);
    const log = j.log.join("\n");
    assert.ok(!state.dead, `died in the breath\n${log}`);
    assert.equal(j.state, "done", `${String(j.result)}\n${log}`);
    assert.match(log, /in the dragon's breath \(a cloud of radius 3\.0 at 101 49 1\), health 16\.0: a block up, out of it/, log);
    assert.equal(world.player.y, 49, "back down on the floor once the breath has gone");
    assert.ok(!world.blocks.has("100,49,0") && !world.blocks.has("101,49,0"), "the block under the feet taken back");
    assert.ok(state.lowest >= 16, `at most one hit (lowest ${state.lowest})`);
    for (const cell of [...ring(49), ...ring(50)]) assert.equal(world.blocks.get(cell), "minecraft:cobblestone", cell);
    assert.match(String(j.result), /walled the End platform in, 2 high \(32 blocks placed\)/);
    // Then over the breath, shield up toward the dragon, until it has gone.
    assert.match(log, /the dragon's breath lies on the platform's level at 101 49 1 \(radius 3\.0, up to 33 s left\): waiting out of it for it to go/, log);
    assert.match(log, /the dragon's breath has gone from the platform's level/, log);
    assert.ok(raised > 0, "the shield went up");
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("coming through the portal into breath that lies on the platform, the player goes a block up before walling", async () => {
  // D1 (12-29 19:04): died 4 s after arriving. Nobody was in the End for almost 3 minutes, so the cloud of the death
  // before had stood still there with 10 s of its 30 left.
  const { world, rt, state } = breathWorld();
  world.reflexes = true;
  world.give("minecraft:cobblestone", 64, 4);
  Object.assign(world.player, { dimension: "minecraft:overworld", x: 630.5, y: -21, z: 1367.5 });
  world.mobs.push(cloudAt(100.2, 49, 0.1, 5.7));
  const stop = watchEndArrival(rt, 20);
  try {
    await new Promise((r) => setTimeout(r, 80));
    Object.assign(world.player, { dimension: "minecraft:the_end", x: 100.5, y: 49, z: 0.5 });
    let job = rt.jobs.running();
    for (let i = 0; i < 100 && !job; i++) {
      await new Promise((r) => setTimeout(r, 20));
      job = rt.jobs.running() ?? rt.jobs.get(undefined);
    }
    assert.ok(job, "a job started on arrival");
    assert.equal(job.kind, "end_wall");
    const done = await waitJob(rt, job.id);
    const log = done.log.join("\n");
    assert.ok(!state.dead, `died in the breath\n${log}`);
    assert.equal(done.state, "done", `${String(done.result)}\n${log}`);
    assert.equal(state.order[0], "pillar 100,50,0", `a block up before the first block of the wall: ${state.order.slice(0, 4).join(" ")}`);
    assert.ok(state.lowest >= 16, `at most one hit (lowest ${state.lowest})`);
    assert.equal(world.player.y, 49, "back down once it went");
    for (const cell of [...ring(49), ...ring(50)]) assert.equal(world.blocks.get(cell), "minecraft:cobblestone", cell);
  } finally {
    stop();
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("when the walker's pillar step puts no block in within a second, the player jumps and puts one under its feet", async () => {
  // E1 (12-30 21:42): in a cloud left on the platform the walker's step was "still going, navigating pillar 1 nodes"
  // for 3.4 s, and the hits knocked the player off the platform's edge to the void.
  const { world, rt, state } = breathWorld();
  state.walkerStuck = true;
  world.give("minecraft:cobblestone", 64, 4);
  Object.assign(world.player, { dimension: "minecraft:the_end", x: 100.5, y: 49, z: 0.5 });
  world.mobs.push(cloudAt(100.2, 49, 0.1, 5.7));
  const t0 = Date.now();
  let upAfter: number | undefined;
  const call = world.call.bind(world);
  world.call = (async (method: string, params: Record<string, unknown> = {}) => {
    const out = await call(method, params);
    if (upAfter === undefined && world.player.y >= 50) upAfter = Date.now() - t0;
    return out;
  }) as typeof world.call;
  const job = rt.jobs.start("end_wall", "test", (ctx) => wallEndPlatform(rt, ctx));
  try {
    const j = await waitJob(rt, job.id);
    const log = j.log.join("\n");
    assert.ok(!state.dead, `died in the breath\n${log}`);
    assert.equal(j.state, "done", `${String(j.result)}\n${log}`);
    assert.deepEqual(state.order.slice(0, 2), ["pillar stuck 100,50,0", "place 100,49,0"], state.order.slice(0, 4).join(" "));
    assert.match(log, /the walker's pillar step had no block in after 1\.\d s \(still going, navigating pillar 1 nodes\): jumped and put one under the feet/, log);
    assert.match(log, /came through the portal into the dragon's breath .*: a block up first/, log);
    assert.ok(upAfter !== undefined && upAfter < 2000, `a block up within 2 s (${upAfter} ms)`);
    for (const cell of [...ring(49), ...ring(50)]) assert.equal(world.blocks.get(cell), "minecraft:cobblestone", cell);
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("knocked to the platform's edge, the block up goes in the column nearer the middle", async () => {
  // Knocked off a block on the inner side, the player comes down on the platform, not over the void.
  const { world, rt, state } = breathWorld();
  world.give("minecraft:cobblestone", 64, 4);
  Object.assign(world.player, { dimension: "minecraft:the_end", x: 102.1, y: 49, z: 0.5 });
  world.mobs.push(cloudAt(102, 49, 0.5, 3));
  const job = rt.jobs.start("end_wall", "test", (ctx) => wallEndPlatform(rt, ctx));
  try {
    const j = await waitJob(rt, job.id);
    const log = j.log.join("\n");
    assert.ok(!state.dead, `died in the breath\n${log}`);
    assert.equal(state.order[0], "pillar 101,50,0", state.order.slice(0, 4).join(" "));
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("after the wall, breath coming down on the player starts end_breath, which gets it a block up", async () => {
  const { world, rt, state } = breathWorld();
  world.reflexes = true;
  world.give("minecraft:cobblestone", 64, 4);
  Object.assign(world.player, { dimension: "minecraft:overworld", x: 630.5, y: -21, z: 1367.5 });
  const stop = watchEndArrival(rt, 20);
  try {
    await new Promise((r) => setTimeout(r, 80));
    Object.assign(world.player, { dimension: "minecraft:the_end", x: 100.5, y: 49, z: 0.5 });
    let wall = rt.jobs.running();
    for (let i = 0; i < 100 && !wall; i++) {
      await new Promise((r) => setTimeout(r, 20));
      wall = rt.jobs.running() ?? rt.jobs.get(undefined);
    }
    assert.equal(wall?.kind, "end_wall");
    assert.equal((await waitJob(rt, wall.id)).state, "done");
    assert.equal(world.player.y, 49, "no breath, no block under the feet");
    // The model thinks; a fireball bursts on the player inside the wall.
    world.mobs.push(cloudAt(100.5, 49, 0.5));
    let job = rt.jobs.running();
    for (let i = 0; i < 100 && (!job || job.kind !== "end_breath"); i++) {
      await new Promise((r) => setTimeout(r, 20));
      job = rt.jobs.running() ?? rt.jobs.get(undefined);
    }
    assert.equal(job?.kind, "end_breath");
    const done = await waitJob(rt, job.id);
    assert.ok(!state.dead, "died in the breath");
    assert.equal(done.state, "done", String(done.result));
    assert.match(String(done.result), /got out of the dragon's breath on the End platform and waited over it until it went: now at 101 49 1/);
    assert.equal(world.player.y, 49);
    // Out of it: no more jobs while it lies below.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(rt.jobs.running(), undefined);
  } finally {
    stop();
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("travel from the End platform waits over the breath on the platform's level for it to go, then bridges", async () => {
  const { world, rt, state } = breathWorld();
  world.player.dimension = "minecraft:the_end";
  Object.assign(world.player, { x: 100.5, y: 49, z: 0.5 });
  world.give("minecraft:cobblestone", 64, 4).give("minecraft:diamond_pickaxe", 1, 0);
  world.noPath = (p, t) => p.x > 93 && Math.hypot(t.x - p.x, t.z - p.z) > 2;
  const cloud = cloudAt(100.5, 49, 0.5, 4);
  world.mobs.push(cloud);
  const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 70, y: 49, z: 0 }, { reach: 2 }));
  try {
    const j = await waitJob(rt, job.id, 30_000);
    const log = j.log.join("\n");
    assert.ok(!state.dead, `died in the breath\n${log}`);
    assert.equal(j.state, "done", `${String(j.result)}\n${log}`);
    assert.match(log, /a block up, out of it|into the dragon's breath .*: a block up first/, log);
    assert.match(log, /the dragon's breath lies on the platform's level at 101 49 1 \(radius 4\.0, up to 26 s left\): waiting out of it for it to go/, log);
    assert.ok(log.indexOf("waiting out of it") < log.indexOf("bridged"), log);
    assert.match(log, /bridged 5 blocks from the End platform: island ground at 92 48 0/, log);
    assert.ok(state.lowest >= 16, `at most one hit (lowest ${state.lowest})`);
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("hurt while walling with no cloud in sight, the player goes a block up first and finishes the wall", async () => {
  // A cloud the look missed, or one seen too late: D1 (12-29 19:06) took 19.8 → 6.3 in the first 6 s, 3 blocks laid.
  const { world, rt, state } = breathWorld();
  world.player.dimension = "minecraft:the_end";
  Object.assign(world.player, { x: 100.5, y: 49, z: 0.5 });
  world.give("minecraft:cobblestone", 64, 4);
  let places = 0;
  const call = world.call.bind(world);
  world.call = (async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "interact.placeAt" && ++places === 3) world.player.health -= 4;
    return call(method, params);
  }) as typeof world.call;
  const job = rt.jobs.start("end_wall", "test", (ctx) => wallEndPlatform(rt, ctx));
  try {
    const j = await waitJob(rt, job.id);
    const log = j.log.join("\n");
    assert.ok(!state.dead);
    assert.equal(j.state, "done", `${String(j.result)}\n${log}`);
    assert.match(log, /hurt while walling the End platform in \(health 20\.0 → 16\.0\): a block up first/, log);
    assert.equal(world.player.y, 50);
    assert.equal(places, 32, "the 32 of the wall");
    assert.deepEqual(state.order.filter((o) => o.startsWith("pillar")), ["pillar 100,50,0"], "one block up, after the third block");
    assert.equal(state.order.indexOf("pillar 100,50,0"), 3, state.order.slice(0, 5).join(" "));
    for (const cell of [...ring(49), ...ring(50)]) assert.equal(world.blocks.get(cell), "minecraft:cobblestone", cell);
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("a cloud coming down on the player as it walks onto the bridge stops the walk, and it goes a block up there", async () => {
  // Practice (12-29): a cloud at the feet on the bridge, two hits pushed the player along it and off its end before
  // the next look for the breath, which came only after the walk onto the next block.
  const { world, rt, state } = breathWorld();
  world.player.dimension = "minecraft:the_end";
  Object.assign(world.player, { x: 100.5, y: 49, z: 0.5 });
  world.give("minecraft:cobblestone", 64, 4).give("minecraft:diamond_pickaxe", 1, 0);
  world.noPath = (p, t) => p.x > 93 && Math.hypot(t.x - p.x, t.z - p.z) > 2;
  state.hurtOnPoll = true;
  let dropped = false;
  const call = world.call.bind(world);
  world.call = (async (method: string, params: Record<string, unknown> = {}) => {
    // Walks take three polls; the cloud comes down as the player sets off onto the bridge's second block.
    if (method === "nav.pathTo" && Number(params.x) === 96.5 && Number(params.y) === 49 && !dropped) {
      dropped = true;
      world.navPolls = 3;
      world.mobs.push(cloudAt(97.5, 49, 0.5));
    }
    return call(method, params);
  }) as typeof world.call;
  const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 70, y: 49, z: 0 }, { reach: 2 }));
  try {
    const j = await waitJob(rt, job.id, 40_000);
    const log = j.log.join("\n");
    assert.ok(dropped, log);
    assert.ok(!state.dead, `died in the breath\n${log}`);
    assert.match(log, /in the dragon's breath \(a cloud of radius 3\.0 at 98 49 1\), health 1[26]\.0: a block up, out of it/, log);
    assert.ok(state.lowest >= 16, `at most one hit (lowest ${state.lowest})\n${log}`);
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("the bridge goes on when the eat reflex takes food in hand between holding a block and placing it", async () => {
  // Practice (12-29): hurt on the bridge, the client's eat reflex took food in hand, and travel stopped on "The main
  // hand holds no block" with three blocks laid.
  const { world, rt } = endWorld();
  world.player.dimension = "minecraft:the_end";
  Object.assign(world.player, { x: 100.5, y: 49, z: 0.5 });
  world.give("minecraft:cobblestone", 64, 4).give("minecraft:diamond_pickaxe", 1, 0);
  world.noPath = (p, t) => p.x > 93 && Math.hypot(t.x - p.x, t.z - p.z) > 2;
  let refused = 0;
  const call = world.call.bind(world);
  world.call = (async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "interact.placeAt" && params.x === 95 && params.y === 48 && refused === 0) {
      refused++;
      throw new Error("The main hand holds no block; select the item for minecraft:cobblestone first.");
    }
    return call(method, params);
  }) as typeof world.call;
  const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 70, y: 49, z: 0 }, { reach: 2 }));
  try {
    const j = await waitJob(rt, job.id);
    const log = j.log.join("\n");
    assert.equal(refused, 1, log);
    assert.equal(j.state, "done", `${String(j.result)}\n${log}`);
    assert.match(log, /bridged 5 blocks from the End platform: island ground at 92 48 0/, log);
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("a watch that starts with the player already on the End platform walls it in", async () => {
  // E1 (12-30 21:39): the milestone for entering the End was done on arrival and the next model session's MCP server
  // started with the player on the platform: its watch saw no change of dimension and no wall went up.
  const { world, rt } = endWorld();
  world.reflexes = true;
  world.give("minecraft:cobblestone", 64, 4);
  Object.assign(world.player, { dimension: "minecraft:the_end", x: 99.7, y: 49, z: 0.5 });
  const stop = watchEndArrival(rt, 20);
  try {
    let job = rt.jobs.running();
    for (let i = 0; i < 100 && !job; i++) {
      await new Promise((r) => setTimeout(r, 20));
      job = rt.jobs.running() ?? rt.jobs.get(undefined);
    }
    assert.ok(job, "a job started");
    assert.equal(job.kind, "end_wall");
    const done = await waitJob(rt, job.id);
    assert.match(String(done.result), /walled the End platform in, 2 high/);
  } finally {
    stop();
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("travel in the End stops short of the dragon's breath on its climb and waits for it to go", async () => {
  // Practice on E1's world (12-30): the walker pillared up from the bridge into a cloud lying on the climb at the
  // island's cliff, was knocked back down, and climbed into it again until it died.
  const { world, rt } = endWorld();
  world.give("minecraft:cobblestone", 64, 4);
  Object.assign(world.player, { dimension: "minecraft:the_end", x: 90.5, y: 49, z: 0.5 });
  world.navPolls = 8;
  world.mobs.push({ ...cloudAt(88.5, 51, 0.5), uuid: "climb" });
  let looks = 0;
  let gone = false;
  const call = world.call.bind(world);
  world.call = (async (method: string, params: Record<string, unknown> = {}) => {
    // It lies there for a few looks after the walk stops, then runs out.
    if (method === "perception.entities" && world.paths.length >= 1 && world.navState === "stopped" && ++looks >= 6 && !gone) {
      world.mobs = world.mobs.filter((m) => m.uuid !== "climb");
      gone = true;
    }
    return call(method, params);
  }) as typeof world.call;
  const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 70, y: 49, z: 0 }, { reach: 2 }));
  try {
    const j = await waitJob(rt, job.id, 30_000);
    const log = j.log.join("\n");
    assert.equal(j.state, "done", `${String(j.result)}\n${log}`);
    assert.ok(gone, "the walk waited for the cloud to go");
    assert.match(log, /the dragon's breath lay on the way at 89 51 1 \(radius 3\.0\): waited out of it until it went, now at 91 49 1/, log);
    assert.ok(world.paths.length >= 2, "walked on after it went");
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("travel hits off a mob that stands where its pillar step puts the block, then goes on", async () => {
  // E1 (12-30 21:52): the pillar step at the island's cliff failed four times with an enderman 0.7 blocks off; in
  // practice an enderman there made every step fail until it was hit off.
  const { world, rt } = endWorld();
  world.give("minecraft:diamond_sword", 1, 1).give("minecraft:cobblestone", 64, 4);
  Object.assign(world.player, { dimension: "minecraft:the_end", x: 90.5, y: 49, z: 0.5 });
  world.mobs.push({ uuid: "em", type: "minecraft:enderman", kind: "hostile", x: 90.5, y: 49, z: 1.3, health: 14 });
  world.navFail = "pillar_failed";
  const call = world.call.bind(world);
  world.call = (async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "nav.pathTo" && !world.mobs.some((m) => m.uuid === "em")) world.navFail = undefined;
    return call(method, params);
  }) as typeof world.call;
  const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 70, y: 49, z: 0 }, { reach: 2 }));
  try {
    const j = await waitJob(rt, job.id, 30_000);
    const log = j.log.join("\n");
    assert.equal(j.state, "done", `${String(j.result)}\n${log}`);
    assert.match(log, /an enderman at 91 49 1 stands in the way of the pillar step: fighting it first/, log);
    assert.ok(world.calls.includes("attack:em"), "hit it");
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("travel never hits a zombified piglin that stands where its pillar step puts the block", async () => {
  // FX2 12-31 18:56: the pillar step by the portal fought a zombified piglin in its way five times; its group killed
  // the player 25 s later.
  const { world, rt } = endWorld();
  world.give("minecraft:diamond_sword", 1, 1).give("minecraft:cobblestone", 64, 4);
  Object.assign(world.player, { dimension: "minecraft:the_nether", x: 90.5, y: 49, z: 0.5 });
  world.mobs.push({ uuid: "zp", type: "minecraft:zombified_piglin", kind: "hostile", x: 90.5, y: 49, z: 1.3, health: 20 });
  world.navFail = "pillar_failed";
  const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 70, y: 49, z: 0 }, { reach: 2 }));
  try {
    const j = await waitJob(rt, job.id, 30_000);
    const log = j.log.join("\n");
    assert.doesNotMatch(log, /zombified_piglin .* stands in the way of the pillar step/, log);
    assert.ok(!world.calls.some((c) => c === "attack:zp"), "never hit it");
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("out of the breath, the player never breaks a pillar block with nothing under it", async () => {
  // A walker's bridge step on the way to the island leaves blocks over the void: breaking one to get a level down
  // out of a cloud is a fall.
  const { world, rt } = endWorld();
  world.give("minecraft:cobblestone", 64, 4).give("minecraft:diamond_pickaxe", 1, 1);
  world.set({ x: 95, y: 52, z: 0 }, "minecraft:cobblestone");
  Object.assign(world.player, { dimension: "minecraft:the_end", x: 95.5, y: 53, z: 0.5 });
  world.mobs.push(cloudAt(95.5, 53, 0.5));
  const job = rt.jobs.start("end_breath", "test", (ctx) => escapeEndBreath(rt, ctx));
  try {
    await waitJob(rt, job.id, 15_000);
    assert.equal(world.blocks.get("95,52,0"), "minecraft:cobblestone", "the block over the void is still there");
    assert.ok(world.player.y >= 53, `still on it (y ${world.player.y})`);
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

/** The island's top where the fountain stands is at y 63, far over the platform's level (y 49). */
function raiseIsland(world: FakeWorld) {
  for (let x = 60; x <= 90; x++) for (let z = -8; z <= 8; z++) world.set({ x, y: 62, z }, "minecraft:end_stone");
}

test("a cloud that comes down on the player on the island does not stop the walk there", async () => {
  // E1 (12-31 01:21): a cloud came down on the player on the island, the walk stopped for it and stood in it
  // ("could not get out of it", 20 → 3.5), twice over, until it died.
  const { world, rt } = endWorld();
  world.give("minecraft:cobblestone", 64, 4);
  raiseIsland(world);
  Object.assign(world.player, { dimension: "minecraft:the_end", x: 75.5, y: 63, z: 0.5 });
  world.navPolls = 6;
  world.mobs.push(cloudAt(75.5, 63, 0.5));
  const t0 = Date.now();
  const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 62, y: 63, z: 0 }, { reach: 2 }));
  try {
    const j = await waitJob(rt, job.id, 30_000);
    const log = j.log.join("\n");
    assert.equal(j.state, "done", `${String(j.result)}\n${log}`);
    assert.ok(Date.now() - t0 < 8000, `walked on (${Date.now() - t0} ms)\n${log}`);
    assert.doesNotMatch(log, /could not get out of it|waited out of it/, log);
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("a cloud that comes down on the player on the island: it runs out of it first, not on through its middle", async () => {
  // LC1 (practice 2027-01-01 17:11): a cloud came down on the player on the way to a cage's column, the walk went on
  // past the cloud's middle (20 → 5 in 5 s) and the player died 2 s later.
  const { world, rt } = endWorld();
  world.give("minecraft:cobblestone", 64, 4);
  raiseIsland(world);
  Object.assign(world.player, { dimension: "minecraft:the_end", x: 76.5, y: 63, z: 0.5 });
  world.navPolls = 6;
  world.mobs.push({ ...cloudAt(74.5, 63, 0.5), uuid: "mid" });
  let closest = 99;
  let looks = 0;
  const call = world.call.bind(world);
  world.call = (async (method: string, params: Record<string, unknown> = {}) => {
    if (world.mobs.some((m) => m.uuid === "mid")) {
      closest = Math.min(closest, Math.hypot(world.player.x - 74.5, world.player.z - 0.5));
      if (method === "perception.entities" && ++looks >= 40) world.mobs = world.mobs.filter((m) => m.uuid !== "mid");
    }
    return call(method, params);
  }) as typeof world.call;
  const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 62, y: 63, z: 0 }, { reach: 2 }));
  try {
    const j = await waitJob(rt, job.id, 30_000);
    const log = j.log.join("\n");
    assert.equal(j.state, "done", `${String(j.result)}\n${log}`);
    assert.match(log, /ran out of the dragon's breath/, log);
    assert.ok(closest > 1.5, `came within ${closest.toFixed(1)} of the cloud's middle while it lay there\n${log}`);
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("travel with breathStop off (bed_bomb's walks) does not stop for the breath", async () => {
  const { world, rt } = endWorld();
  world.give("minecraft:cobblestone", 64, 4);
  raiseIsland(world);
  Object.assign(world.player, { dimension: "minecraft:the_end", x: 75.5, y: 63, z: 0.5 });
  world.navPolls = 6;
  world.mobs.push(cloudAt(73.5, 65, 0.5));
  const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 62, y: 63, z: 0 }, { reach: 2, breathStop: false }));
  try {
    const j = await waitJob(rt, job.id, 30_000);
    const log = j.log.join("\n");
    assert.equal(j.state, "done", `${String(j.result)}\n${log}`);
    assert.doesNotMatch(log, /breath/, log);
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

/** The watch on, the player idle on the island's top (y 63) with a fireball's cloud at its feet. */
function idleInBreath(x: number) {
  const env = endWorld();
  const { world } = env;
  raiseIsland(world);
  world.reflexes = true;
  Object.assign(world.player, { dimension: "minecraft:the_end", x, y: 63, z: 0.5 });
  world.mobs.push(cloudAt(x, 63, 0.5));
  // Where the player stood at each movement key pressed.
  const run: { x: number; z: number }[] = [];
  const call = world.call.bind(world);
  world.call = (async (method: string, params: Record<string, unknown> = {}) => {
    const out = await call(method, params);
    if (method === "control.setInput" && params.forward) run.push({ x: world.player.x, z: world.player.z });
    return out;
  }) as typeof world.call;
  return { ...env, run };
}

async function breathJob(rt: AgentRuntime) {
  let job = rt.jobs.running();
  for (let i = 0; i < 100 && !job; i++) {
    await new Promise((r) => setTimeout(r, 20));
    job = rt.jobs.running() ?? rt.jobs.get(undefined);
  }
  return job;
}

test("idle on the island with a cloud coming down under the player, the watch runs it out of the cloud", async () => {
  // E1 (12-31 02:11): idle on the island while the model thought, a fireball's cloud there killed the player from
  // health 20 in 11 s; the watch looked for the breath only on the arrival platform.
  const { world, rt, run } = idleInBreath(75.5);
  const stop = watchEndArrival(rt, 20);
  try {
    const job = await breathJob(rt);
    assert.ok(job, "a job started");
    assert.equal(job.kind, "end_breath");
    const done = await waitJob(rt, job.id);
    const out = Math.hypot(world.player.x - 75.5, world.player.z - 0.5);
    assert.ok(out > 3.6, `out of the cloud's reach (${out.toFixed(1)} off): ${String(done.result)}`);
    assert.match(String(done.result), /ran out of the dragon's breath \(a cloud of radius 3\.0 at 76 63 1\).*out of the dragon's breath at/);
    assert.ok(run.length > 0, "by the movement keys");
    assert.equal(world.player.y, 63);
  } finally {
    stop();
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("at the island's rim, the run out of the breath goes inland, never toward the void", async () => {
  // The island's top ends at x 90: east of it is the void.
  const { world, rt, run } = idleInBreath(89.5);
  const stop = watchEndArrival(rt, 20);
  try {
    const job = await breathJob(rt);
    assert.equal(job?.kind, "end_breath");
    const done = await waitJob(rt, job.id);
    assert.ok(run.length > 0, String(done.result));
    assert.ok(Math.max(...run.map((p) => p.x)) < 90.7, `kept off the rim: ${run.map((p) => p.x.toFixed(1)).join(" ")}`);
    assert.ok(world.player.x < 88 && Math.hypot(world.player.x - 89.5, world.player.z - 0.5) > 3.6, `inland and out of its reach (${world.player.x.toFixed(1)} ${world.player.z.toFixed(1)}): ${String(done.result)}`);
  } finally {
    stop();
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("the run out of the breath stops at a drop that opens ahead", async () => {
  // A blast's crater in the way once the run has started: it stops short of it rather than run on into it.
  const { world, rt, run } = idleInBreath(89.5);
  let opened = false;
  const call = world.call.bind(world);
  world.call = (async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "control.setInput" && params.forward && !opened) {
      opened = true;
      for (let x = 84; x <= 87; x++) for (let z = -8; z <= 8; z++) world.blocks.delete(`${x},62,${z}`);
    }
    return call(method, params);
  }) as typeof world.call;
  const stop = watchEndArrival(rt, 20);
  try {
    const job = await breathJob(rt);
    assert.equal(job?.kind, "end_breath");
    const done = await waitJob(rt, job.id);
    assert.ok(opened, "the run started");
    assert.match(String(done.result), /a drop ahead at 87 62 /, String(done.result));
    assert.ok(Math.min(...run.map((p) => p.x), world.player.x) >= 88, `stopped short of it: ${run.map((p) => p.x.toFixed(1)).join(" ")} → ${world.player.x.toFixed(1)}`);
  } finally {
    stop();
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("the watch leaves the breath to a job that is running (it never takes the keys from one)", async () => {
  const { rt, run } = idleInBreath(75.5);
  const job = rt.jobs.start("bed_bomb", "test", async (ctx) => {
    await ctx.sleep(600);
    return "done";
  });
  const stop = watchEndArrival(rt, 20);
  try {
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(rt.jobs.running()?.id, job.id, "the job runs on");
    assert.equal(run.length, 0, "no movement keys from the watch");
  } finally {
    stop();
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("eating in the End runs out of the dragon's breath first", async () => {
  // WB3 (2027-01-02 03:23): three eats standing in a breath cloud from health 13, dead.
  const { world, rt } = idleInBreath(75.5);
  world.give("minecraft:cooked_beef", 8, 0);
  try {
    const job = rt.jobs.start("eat", "test", async (ctx) => (await eatBest(rt, ctx)) ?? "nothing");
    const done = await waitJob(rt, job.id);
    assert.equal(done.result, "cooked_beef");
    const log = done.log.join("\n");
    assert.match(log, /before eating: ran out of the dragon's breath \(a cloud of radius 3\.0 at 76 63 1\)/, log);
    const out = Math.hypot(world.player.x - 75.5, world.player.z - 0.5);
    assert.ok(out > 3.6, `out of the cloud (${out.toFixed(1)} off)`);
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});
