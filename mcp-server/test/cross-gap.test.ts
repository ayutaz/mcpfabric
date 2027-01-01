import assert from "node:assert/strict";
import { test } from "./shard.js";

import { crossGap, type CrossGapOptions, type CrossGapResult } from "../src/agent/mine.js";
import { AgentRuntime } from "../src/agent/runtime.js";
import { FakeWorld } from "./fake-world.js";

async function cross(world: FakeWorld, o: Omit<CrossGapOptions, "maxSeconds" | "minHealth">): Promise<{ r?: CrossGapResult; state: string; err?: string }> {
  const rt = new AgentRuntime(world, { dbPath: ":memory:" });
  try {
    let r: CrossGapResult | undefined;
    const job = rt.jobs.start("cross_gap", "test", async (ctx) => {
      r = await crossGap(rt, ctx, { maxSeconds: 60, minHealth: 8, allowBridge: true, ...o });
      return JSON.stringify(r);
    });
    for (let i = 0; i < 600 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((res) => setTimeout(res, 50));
    const j = rt.jobs.get(job.id)!;
    return { r, state: j.state, err: j.state === "done" ? undefined : String(j.result) };
  } finally {
    await rt.jobs.cancel().catch(() => undefined);
    rt.close();
  }
}

/** A netherrack ledge (feet at y 61) that ends at z -6, lava at y 31 under the drop, the floor back from z -14 on. */
function ledge(gapEnd = -14): FakeWorld {
  const world = new FakeWorld();
  world.followY = true;
  world.remote = true;
  world.player.dimension = "minecraft:the_nether";
  for (let x = 16; x <= 20; x++) for (let z = -5; z <= 0; z++) for (let y = 54; y <= 60; y++) world.set({ x, y, z }, "minecraft:netherrack");
  for (let x = 16; x <= 20; x++) for (let z = gapEnd - 6; z <= gapEnd; z++) for (let y = 54; y <= 60; y++) world.set({ x, y, z }, "minecraft:netherrack");
  for (let x = 16; x <= 20; x++) for (let z = -30; z <= 0; z++) world.set({ x, y: 31, z }, "minecraft:lava");
  Object.assign(world.player, { x: 18.5, y: 61, z: -4.5 });
  world.give("minecraft:diamond_pickaxe", 1, 0);
  return world;
}

test("crossGap bridges a gap of 8 over the lava sea to where the floor comes back, each block set before the step", async () => {
  // E3 (2027-01-01 19:56 to 20:03): four searches stood on a ledge at 62 53 -60, "no path" every way, the tunnel
  // west stopped at "a drop ahead, 20 blocks down": 0 blocks walked in 85 s each.
  const world = ledge();
  world.give("minecraft:cobblestone", 16, 1);
  // Past 48 blocks a ghast does not hold the bridge back, though the entity read returns it.
  world.mobs.push({ uuid: "g0", type: "minecraft:ghast", x: 18, y: 70, z: 58, health: 10 });
  const { r, state, err } = await cross(world, { edge: { x: 18, y: 60, z: -6 }, toward: { x: 18, y: 61, z: -60 }, lava: true });
  assert.equal(state, "done", err ?? "");
  assert.equal(r!.ok, true, r!.why);
  assert.equal(r!.how, "bridge");
  assert.match(r!.why, /bridged 8 blocks north over the drop at 18 60 -6 \(lava under it\)[\s\S]*\(8 of them a bridge over the drop\)/, r!.why);
  for (let z = -6; z >= -13; z--) assert.equal(world.blocks.get(`18,60,${z}`), "minecraft:cobblestone", `floor at z ${z}`);
  assert.deepEqual(r!.at, { x: 18, y: 61, z: -14 });
});

test("crossGap builds no bridge with a ghast near, nor with too few blocks, nor past 12", async () => {
  const ghast = ledge();
  ghast.give("minecraft:cobblestone", 16, 1);
  ghast.mobs.push({ uuid: "g1", type: "minecraft:ghast", x: 18, y: 70, z: -20, health: 10 });
  const g = await cross(ghast, { edge: { x: 18, y: 60, z: -6 }, toward: { x: 18, y: 61, z: -60 }, lava: true });
  assert.equal(g.r!.ok, false);
  assert.match(g.r!.why, /a ghast \d+ blocks off: no bridge and no digging down beside the drop with it near/, g.r!.why);
  assert.equal(ghast.blocks.get("18,60,-6"), undefined);

  const few = ledge();
  few.give("minecraft:cobblestone", 7, 1);
  const f = await cross(few, { edge: { x: 18, y: 60, z: -6 }, toward: { x: 18, y: 61, z: -60 }, lava: true });
  assert.match(f.r!.why, /7 throwaway blocks carried, 10 wanted for a gap of 8/, f.r!.why);

  const far = ledge(-25);
  far.give("minecraft:cobblestone", 64, 1);
  const l = await cross(far, { edge: { x: 18, y: 60, z: -6 }, toward: { x: 18, y: 61, z: -60 }, lava: true });
  assert.match(l.r!.why, /the floor does not come back within 12 blocks north/, l.r!.why);
  assert.equal(Math.floor(far.player.z), -5, "not a step onto the drop");
});

test("crossGap digs down the column beside a deep drop onto a solid floor and steps out onto it", async () => {
  const world = new FakeWorld();
  world.followY = true;
  world.gravity = true;
  world.player.dimension = "minecraft:the_nether";
  // A ledge (feet at 61) over a floor of netherrack at y 45 (feet 46), 15 blocks down.
  for (let x = 30; x <= 34; x++) for (let z = -12; z <= 0; z++) world.set({ x, y: 45, z }, "minecraft:netherrack");
  for (let x = 30; x <= 34; x++) for (let z = -5; z <= 0; z++) for (let y = 46; y <= 60; y++) world.set({ x, y, z }, "minecraft:netherrack");
  Object.assign(world.player, { x: 32.5, y: 61, z: -4.5 });
  world.give("minecraft:diamond_pickaxe", 1, 0);
  const { r, state, err } = await cross(world, { edge: { x: 32, y: 60, z: -6 }, floor: { x: 32, y: 45, z: -6 }, toward: { x: 32, y: 46, z: -40 }, lava: false });
  assert.equal(state, "done", err ?? "");
  assert.equal(r!.ok, true, r!.why);
  assert.equal(r!.how, "down");
  assert.match(r!.why, /dug down 15 blocks beside the drop at 32 60 -6 and stepped out onto the floor at 32 46 -6/, r!.why);

  // Lava beside the column: no way down (and no bridge: the floor never comes back at the ledge's height).
  const lava = new FakeWorld();
  lava.followY = true;
  lava.player.dimension = "minecraft:the_nether";
  for (let x = 30; x <= 34; x++) for (let z = -12; z <= 0; z++) lava.set({ x, y: 45, z }, "minecraft:netherrack");
  for (let x = 30; x <= 34; x++) for (let z = -5; z <= 0; z++) for (let y = 46; y <= 60; y++) lava.set({ x, y, z }, "minecraft:netherrack");
  lava.set({ x: 33, y: 52, z: -5 }, "minecraft:lava");
  Object.assign(lava.player, { x: 32.5, y: 61, z: -4.5 });
  const l = await cross(lava, { edge: { x: 32, y: 60, z: -6 }, floor: { x: 32, y: 45, z: -6 }, toward: { x: 32, y: 46, z: -40 }, lava: false });
  assert.equal(l.r!.ok, false);
  assert.match(l.r!.why, /no way down \(lava at 33 52 -5 by the way down\)/, l.r!.why);
  assert.equal(lava.blocks.get("32,60,-5"), "minecraft:netherrack", "nothing dug");
});

test("crossGap does not dig down to a floor by the Nether's lava sea", async () => {
  const world = ledge();
  for (let x = 16; x <= 20; x++) for (let z = -13; z <= -6; z++) world.set({ x, y: 33, z }, "minecraft:netherrack");
  for (let x = 16; x <= 20; x++) for (let z = -5; z <= 0; z++) for (let y = 34; y <= 53; y++) world.set({ x, y, z }, "minecraft:netherrack");
  const { r } = await cross(world, { edge: { x: 18, y: 60, z: -6 }, floor: { x: 18, y: 33, z: -6 }, toward: { x: 18, y: 34, z: -40 }, lava: false, prefer: "down" });
  assert.equal(r!.ok, false);
  assert.match(r!.why, /no way down \(the floor at y 33 is by the lava sea\)/, r!.why);
});

test("digDownHere does not open a cell with lava beside it, and digs on where the lava lies past the landing", async () => {
  // E4 (2027-01-02 01:25) died in the lava sea after a walk went down from y 61 to 28 in the Nether: not a dig (no
  // block was broken then), but a dig down beside lava would flood the player all the same.
  const { digDownHere } = await import("../src/agent/skills.js");
  const column = (lavaAt: number): FakeWorld => {
    const w = new FakeWorld();
    w.followY = true;
    w.gravity = true;
    w.player.dimension = "minecraft:the_nether";
    for (let y = 50; y <= 60; y++) for (let x = 9; x <= 11; x++) for (let z = 9; z <= 11; z++) w.set({ x, y, z }, "minecraft:netherrack");
    w.set({ x: 11, y: lavaAt, z: 10 }, "minecraft:lava");
    Object.assign(w.player, { x: 10.5, y: 61, z: 10.5 });
    w.give("minecraft:diamond_pickaxe", 1, 0);
    return w;
  };
  const run = async (w: FakeWorld, max: number) => {
    const rt = new AgentRuntime(w, { dbPath: ":memory:" });
    try {
      let went = -1;
      const job = rt.jobs.start("dig", "test", async (ctx) => String((went = await digDownHere(rt, ctx, max))));
      for (let i = 0; i < 400 && rt.jobs.get(job.id)!.state === "running"; i++) await new Promise((res) => setTimeout(res, 50));
      return { went, log: rt.jobs.get(job.id)!.log.join("\n") };
    } finally {
      await rt.jobs.cancel().catch(() => undefined);
      rt.close();
    }
  };
  const beside = column(60);
  const a = await run(beside, 3);
  assert.equal(a.went, 0, a.log);
  assert.match(a.log, /not digging down at 10 61 10: lava beside the way down at 11 60 10/, a.log);
  assert.equal(beside.blocks.get("10,60,10"), "minecraft:netherrack", "the cell beside the lava stays");

  const lower = column(57);
  const b = await run(lower, 2);
  assert.equal(b.went, 2, b.log);
});

test("crossGap bridges onto ground only: not onto a one-block pillar or a spur over the same drop", async () => {
  // PE1 (2027-01-02 01:48): bridged 4 blocks east onto the floor at 201 57 15, stepped one on and fell 28 blocks into
  // the lava sea.
  const world = new FakeWorld();
  world.followY = true;
  world.remote = true;
  world.player.dimension = "minecraft:the_nether";
  for (let x = 16; x <= 20; x++) for (let z = -5; z <= 0; z++) for (let y = 54; y <= 60; y++) world.set({ x, y, z }, "minecraft:netherrack");
  for (let x = 16; x <= 20; x++) for (let z = -30; z <= 0; z++) world.set({ x, y: 31, z }, "minecraft:lava");
  for (let y = 40; y <= 60; y++) world.set({ x: 18, y, z: -10 }, "minecraft:netherrack");
  Object.assign(world.player, { x: 18.5, y: 61, z: -4.5 });
  world.give("minecraft:diamond_pickaxe", 1, 0).give("minecraft:cobblestone", 16, 1);
  const { r } = await cross(world, { edge: { x: 18, y: 60, z: -6 }, toward: { x: 18, y: 61, z: -60 }, lava: true });
  assert.equal(r!.ok, false);
  assert.match(r!.why, /no bridge \(the floor past the gap at 18 60 -10 is 1 block wide in line, 0 of the 8 round it solid\)/, r!.why);
  assert.equal(world.blocks.get("18,60,-6"), undefined, "no block set");
});

test("crossGap builds no bridge unless allowBridge is set (off in the real runs for now)", async () => {
  const world = ledge();
  world.give("minecraft:cobblestone", 16, 1);
  const { r } = await cross(world, { edge: { x: 18, y: 60, z: -6 }, toward: { x: 18, y: 61, z: -60 }, lava: true, allowBridge: undefined });
  assert.equal(r!.ok, false);
  assert.match(r!.why, /no bridge \(bridges are off\) and no way down \(lava under the drop\)/, r!.why);
  assert.equal(world.blocks.get("18,60,-6"), undefined);
});
