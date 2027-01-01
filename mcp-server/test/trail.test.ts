import assert from "node:assert/strict";
import { test } from "node:test";

import { AgentRuntime } from "../src/agent/runtime.js";
import { travel } from "../src/agent/skills.js";
import { noteTrail, routeLength, TRAIL_KEY, trailLeg, trailRoute, type TrailPoint } from "../src/agent/trail.js";
import { FakeWorld, vanillaRecipes } from "./fake-world.js";

const NETHER = "minecraft:the_nether";

/** The way out from the portal at 0 65 0: 120 blocks east on y 65, then 80 south climbing to y 105. */
function wayOut(): { x: number; y: number; z: number }[] {
  const out: { x: number; y: number; z: number }[] = [];
  for (let x = 0; x <= 120; x += 4) out.push({ x, y: 65, z: 0 });
  for (let z = 4; z <= 80; z += 4) out.push({ x: 120, y: 65 + z / 2, z });
  return out;
}

test("noteTrail keeps a spot every few blocks on the Nether's ground only", () => {
  const pts: TrailPoint[] = [];
  assert.equal(noteTrail(pts, { x: 0.2, y: 65, z: 0.7, dimension: NETHER, onGround: true }), true);
  assert.deepEqual(pts[0], [0.5, 65, 0.5]);
  assert.equal(noteTrail(pts, { x: 2, y: 65, z: 0, dimension: NETHER, onGround: true }), false, "too close to the last");
  assert.equal(noteTrail(pts, { x: 9, y: 65, z: 0, dimension: NETHER, onGround: false }), false, "in the air");
  assert.equal(noteTrail(pts, { x: 9, y: 65, z: 0, dimension: "minecraft:overworld", onGround: true }), false);
  assert.equal(noteTrail(pts, { x: 9, y: 65, z: 0, dimension: NETHER, onGround: true }), true);
  assert.equal(pts.length, 2);
});

test("trailRoute goes back along the walk, joins walks that cross, and not over a gap or far round", () => {
  const pts: TrailPoint[] = [];
  for (const p of wayOut()) noteTrail(pts, { ...p, dimension: NETHER, onGround: true });
  const back = trailRoute(pts, { x: 121, y: 105, z: 79 }, { x: -3, y: 65, z: 1 });
  assert.ok(back, "a route");
  // it starts at a spot near the player and ends at one near the portal (the walker goes the rest straight)
  assert.ok(Math.hypot(back![0]!.x - 121, back![0]!.z - 79) <= 10, JSON.stringify(back![0]));
  assert.ok(Math.hypot(back![back!.length - 1]!.x + 3, back![back!.length - 1]!.z - 1) <= 12, JSON.stringify(back![back!.length - 1]));
  assert.ok(routeLength(back!) > 180 && routeLength(back!) < 215);
  // far from the trail: none
  assert.equal(trailRoute(pts, { x: 60, y: 105, z: 60 }, { x: 0, y: 65, z: 0 }), undefined);
  // a second walk that crosses the first at 60 65 0, going north: the way from its end back to the portal joins them
  for (let z = -4; z >= -80; z -= 4) noteTrail(pts, { x: 60, y: 65, z, dimension: NETHER, onGround: true });
  const joined = trailRoute(pts, { x: 60, y: 65, z: -80 }, { x: 0, y: 65, z: 0 });
  assert.ok(joined && routeLength(joined) < 150, `through the crossing: ${joined && routeLength(joined)}`);
  // a gap (a pearl, a death) does not join
  const gap: TrailPoint[] = [];
  for (const x of [0, 4, 8, 40, 44, 48]) noteTrail(gap, { x, y: 65, z: 0, dimension: NETHER, onGround: true });
  assert.equal(trailRoute(gap, { x: 48, y: 65, z: 0 }, { x: 0, y: 65, z: 0 }), undefined);
});

test("trailLeg walks some 24 blocks along the route at a time and says when the player is off it", () => {
  const route = Array.from({ length: 21 }, (_, i) => ({ x: i * 4, y: 65, z: 0 }));
  assert.deepEqual(trailLeg(route, { x: 1, y: 65, z: 0 }, 0), { at: 0, pos: { x: 24, y: 65, z: 0 } });
  assert.deepEqual(trailLeg(route, { x: 30, y: 65, z: 1 }, 0), { at: 7, pos: { x: 52, y: 65, z: 0 } });
  assert.deepEqual(trailLeg(route, { x: 80, y: 65, z: 0 }, 7), { at: 20 });
  assert.equal(trailLeg(route, { x: 40, y: 65, z: 30 }, 0), undefined);
  // within REJOIN_TRAIL: the way back onto it
  assert.deepEqual(trailLeg(route, { x: 40, y: 65, z: 30 }, 0, 40), { at: 10, pos: { x: 44, y: 65, z: 0 } });
});

test("travel_to along the way walked before goes on to spots further along when the next one has no path", async () => {
  // E3 and SPE1 (2027-01-01): a spot on the way back with no path to it sent the walk straight off it, into the ridges.
  const world = new FakeWorld();
  world.recipes = vanillaRecipes();
  world.followY = true;
  world.player.dimension = NETHER;
  const rt = new AgentRuntime(world, { dbPath: ":memory:" });
  try {
    const out = wayOut();
    await rt.world();
    for (const p of out) {
      Object.assign(world.player, p);
      await rt.body.self();
    }
    Object.assign(world.player, { x: 120.5, y: 105, z: 80.5 });
    const blocked = (t: { x: number; y: number; z: number }) => t.z < 2 && t.x >= 96 && t.x <= 112;
    world.noPath = (_p, t) => blocked(t) || !out.some((q) => Math.hypot(q.x - t.x, q.z - t.z) <= 3 && Math.abs(q.y - t.y) <= 1);
    const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 0, y: 65, z: 0 }, { reach: 3 }));
    for (let i = 0; i < 200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 25));
    const j = rt.jobs.get(job.id)!;
    assert.match(String(j.result), /arrived near 0 65 0/, `${j.result} | ${j.log.join(" | ")}`);
    assert.match(j.log.join(" | "), /no path to the way walked before at (9[6-9]|10[0-9]|11[0-2]) 65 0/);
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("travel_to in the Nether goes back the way the player walked, where the straight way has no path", async () => {
  const run = async (walked: boolean) => {
    const world = new FakeWorld();
    world.recipes = vanillaRecipes();
    world.followY = true;
    world.player.dimension = NETHER;
    const rt = new AgentRuntime(world, { dbPath: ":memory:" });
    try {
      const out = wayOut();
      const w = await rt.world();
      for (const p of walked ? out : []) {
        Object.assign(world.player, p);
        await rt.body.self();
      }
      Object.assign(world.player, { x: 120.5, y: 105, z: 80.5 });
      if (walked) assert.equal(rt.kv.get<TrailPoint[]>(w, TRAIL_KEY)?.length, out.length, "every spot kept");
      // The walker finds a path only to spots by the way out (the netherrack elsewhere is solid, say).
      world.noPath = (_p, t) => !out.some((q) => Math.hypot(q.x - t.x, q.z - t.z) <= 3 && Math.abs(q.y - t.y) <= 1);
      const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 0, y: 65, z: 0 }, { reach: 3 }));
      for (let i = 0; i < 200 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 25));
      return { result: String(rt.jobs.get(job.id)!.result ?? ""), log: rt.jobs.get(job.id)!.log.join("\n"), paths: world.paths.length };
    } finally {
      await rt.jobs.cancel().catch(() => undefined);
      rt.close();
    }
  };
  const back = await run(true);
  assert.match(back.result, /arrived near 0 65 0/, back.result);
  assert.match(back.log, /along the way walked before: \d+ spots/);
  assert.ok(back.paths <= 14, `legs of some 24 blocks: ${back.paths}`);
  const straight = await run(false);
  assert.doesNotMatch(straight.result, /arrived/, "with no trail the walk finds no way");
});

test("travel with stallSeconds gives up on a walk that gets no nearer, as a hunt's search leg does", async () => {
  const world = new FakeWorld();
  world.recipes = vanillaRecipes();
  // Every leg "arrives" without the player moving: a walker going back and forth by a shore.
  world.navFail = () => "reached";
  const rt = new AgentRuntime(world, { dbPath: ":memory:" });
  try {
    const t0 = Date.now();
    const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 190, y: 64, z: 0 }, { reach: 12, stallSeconds: 1 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 25));
    const j = rt.jobs.get(job.id)!;
    assert.equal(j.state, "failed", String(j.result));
    assert.match(String(j.result), /got no nearer to 190 64 0 than/);
    assert.ok(Date.now() - t0 < 8000);
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});

test("travel_to along the way walked before digs down where it climbed a column, with no path down it", async () => {
  // E3's trail (2027-01-01) climbed 24 blocks by pillaring at 163 -218; SPE1 and SPE2 found no path down it.
  const world = new FakeWorld();
  world.recipes = vanillaRecipes();
  world.followY = true;
  world.gravity = true;
  world.player.dimension = NETHER;
  world.give("minecraft:diamond_pickaxe", 1);
  for (let x = -4; x <= 40; x++) world.set({ x, y: 64, z: 0 }, "minecraft:netherrack");
  // The column climbed (and the ground round it, where the walker ends up beside it).
  for (let x = 37; x <= 43; x++) for (let z = -3; z <= 3; z++) for (let y = 64; y <= 84; y++) world.set({ x, y, z }, "minecraft:cobblestone");
  for (let x = 41; x <= 124; x++) for (let z = -3; z <= 3; z++) world.set({ x, y: 84, z }, "minecraft:netherrack");
  const rt = new AgentRuntime(world, { dbPath: ":memory:" });
  try {
    const out: { x: number; y: number; z: number }[] = [];
    for (let x = 0; x <= 36; x += 4) out.push({ x, y: 65, z: 0 });
    for (let y = 69; y <= 85; y += 4) out.push({ x: 40, y, z: 0 });
    for (let x = 44; x <= 120; x += 4) out.push({ x, y: 85, z: 0 });
    await rt.world();
    for (const p of out) {
      Object.assign(world.player, { ...p, x: p.x + 0.5, z: p.z + 0.5 });
      await rt.body.self();
    }
    Object.assign(world.player, { x: 120.5, y: 85, z: 0.5 });
    // From up on the walkway no path goes down; elsewhere only to spots by the way out.
    world.noPath = (p, t) => (p.y > 80 && t.y < 80) || !out.some((q) => Math.hypot(q.x - t.x, q.z - t.z) <= 3 && Math.abs(q.y - t.y) <= 1);
    const job = rt.jobs.start("travel", "test", (ctx) => travel(rt, ctx, { x: 0, y: 65, z: 0 }, { reach: 3 }));
    for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((r) => setTimeout(r, 25));
    const j = rt.jobs.get(job.id)!;
    assert.match(String(j.result), /arrived near 0 65 0/, `${j.result} | ${j.log.join(" | ")}`);
    assert.match(j.log.join(" | "), /the way walked before goes 20 blocks down at 4[01] 85 [01], with no path down: dug down 20 where it stood/);
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
});
