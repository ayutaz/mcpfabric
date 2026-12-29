import assert from "node:assert/strict";
import { test } from "node:test";
import { EdgeGuard } from "../src/edge-guard.js";

/** A player on a ledge at y 64 facing +z (yaw 0): ground for z < `edge`, nothing below it beyond. */
function world(edge: number, state: Record<string, unknown> = {}) {
  const calls: { method: string; params?: Record<string, unknown> }[] = [];
  const call = async (method: string, params?: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === "player.getState") return { x: 0.5, y: 64, z: 0.5, yaw: 0, onGround: true, inWater: false, ...state };
    if (method === "perception.blocks") {
      const positions = params!.positions as { x: number; y: number; z: number }[];
      return { blocks: positions.map((p) => ({ ...p, loaded: true, ...(p.z < edge && p.y === 63 ? { id: "minecraft:stone", air: false, height: 1 } : { id: "minecraft:air", air: true, height: 0 }) })) };
    }
    return { ok: true };
  };
  return { calls, call };
}

test("the edge guard releases the movement keys before a drop ahead", async () => {
  const w = world(2);
  const guard = new EdgeGuard(w.call);
  guard.onSetInput({ forward: true });
  await guard.tick();
  guard.close();
  const release = w.calls.find((c) => c.method === "control.setInput");
  assert.deepEqual(release?.params, { forward: false, back: false, left: false, right: false, sprint: false });
  assert.match(guard.lastStop ?? "", /a drop of more than 3 blocks ahead at 0 2/);
});

test("the edge guard leaves flat ground, sneaking, a fall into water and a step back alone", async () => {
  const flat = world(100);
  let guard = new EdgeGuard(flat.call);
  guard.onSetInput({ forward: true });
  await guard.tick();
  guard.close();
  assert.ok(!flat.calls.some((c) => c.method === "control.setInput"), "flat ground: keys held");

  const sneak = world(2);
  guard = new EdgeGuard(sneak.call);
  guard.onSetInput({ forward: true, sneak: true });
  await guard.tick();
  guard.close();
  assert.ok(!sneak.calls.some((c) => c.method === "control.setInput"), "sneaking stops at edges by itself");

  const back = world(2);
  guard = new EdgeGuard(back.call);
  guard.onSetInput({ back: true }); // walking away from the edge (toward -z)
  await guard.tick();
  guard.close();
  assert.ok(!back.calls.some((c) => c.method === "control.setInput"));

  const wet = world(2);
  const call = wet.call;
  guard = new EdgeGuard(async (method, params) => {
    const r = (await call(method, params)) as { blocks?: { y: number; z: number; id?: string; air?: boolean }[] };
    if (method === "perception.blocks") for (const b of r.blocks!) if (b.z >= 2 && b.y === 61) Object.assign(b, { id: "minecraft:water", air: false, height: 0 });
    return r;
  });
  guard.onSetInput({ forward: true });
  await guard.tick();
  guard.close();
  assert.ok(!wet.calls.some((c) => c.method === "control.setInput"), "water below: a safe landing");

  const stop = world(2);
  guard = new EdgeGuard(stop.call);
  guard.onSetInput({ forward: true });
  guard.onStop();
  await guard.tick();
  assert.equal(stop.calls.length, 0, "released: nothing to watch");
});

test("the edge guard releases the movement keys when a portal takes the player to another dimension", async () => {
  // D4 (12-18 05:16) held forward into the Overworld portal and walked on, in the Nether, off the ledge into lava
  let dim = "minecraft:overworld";
  const w = world(100);
  const call = async (method: string, params?: Record<string, unknown>) => {
    const r = await w.call(method, params);
    return method === "player.getState" ? { ...(r as object), dimension: dim } : r;
  };
  const guard = new EdgeGuard(call);
  guard.onSetInput({ forward: true });
  await guard.tick();
  assert.ok(!w.calls.some((c) => c.method === "control.setInput"), "same dimension: keys held");
  dim = "minecraft:the_nether";
  await guard.tick();
  guard.close();
  const release = w.calls.find((c) => c.method === "control.setInput");
  assert.deepEqual(release?.params, { forward: false, back: false, left: false, right: false, sprint: false, jump: false });
  assert.match(guard.lastStop ?? "", /released the movement keys on arriving in the_nether at 0 64 0/);
});

test("the edge guard lets go of the walking keys and jump on arriving through a portal while sneaking, and keeps sneak", async () => {
  // C1 (12-29): the End's arrival platform is 5 by 5 over the void; a held walk goes on there, sneaking or not.
  let dim = "minecraft:overworld";
  const w = world(100);
  const call = async (method: string, params?: Record<string, unknown>) => {
    const r = await w.call(method, params);
    return method === "player.getState" ? { ...(r as object), dimension: dim } : r;
  };
  const guard = new EdgeGuard(call);
  guard.onSetInput({ forward: true, sneak: true, jump: true });
  await guard.tick();
  assert.ok(!w.calls.some((c) => c.method === "control.setInput"), "same dimension: keys held");
  dim = "minecraft:the_end";
  await guard.tick();
  guard.close();
  const release = w.calls.find((c) => c.method === "control.setInput");
  assert.deepEqual(release?.params, { forward: false, back: false, left: false, right: false, sprint: false, jump: false });
  assert.match(guard.lastStop ?? "", /released the movement keys on arriving in the_end/);
});

test("letting go of sneak after a sneaking walk lets go of the walking keys first and keeps sneaking until the player stopped", async () => {
  // C1 (12-29 14:43): a script crept to the platform's edge, timed out, and control.stop let go of sneak and forward in
  // one tick: the walk's speed slid the player on off the edge into the void.
  const sleeps: number[] = [];
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  for (const [method, params] of [["control.stop", {}], ["control.setInput", { forward: false, sneak: false }]] as const) {
    const w = world(100);
    const guard = new EdgeGuard(w.call, sleep);
    sleeps.length = 0;
    guard.onSetInput({ forward: true, sneak: true });
    await guard.beforeSend(method, params);
    guard.close();
    assert.deepEqual(w.calls.map((c) => [c.method, c.params]), [["control.setInput", { forward: false, back: false, left: false, right: false, sprint: false }]], method);
    assert.equal(sleeps.length, 1, method);
    assert.ok(sleeps[0]! > 300 && sleeps[0]! <= 400, String(sleeps[0]));
  }

  // Walking on unsneaked, or not sneaking at all: nothing to wait for.
  const w = world(100);
  let guard = new EdgeGuard(w.call, sleep);
  sleeps.length = 0;
  guard.onSetInput({ forward: true, sneak: true });
  await guard.beforeSend("control.setInput", { sneak: false });
  guard.close();
  guard = new EdgeGuard(w.call, sleep);
  guard.onSetInput({ forward: true });
  await guard.beforeSend("control.stop", {});
  guard.close();
  assert.equal(w.calls.length, 0);
  assert.equal(sleeps.length, 0);

  // Keys let go a while ago: sneak goes at once.
  guard = new EdgeGuard(w.call, sleep);
  guard.onSetInput({ forward: true, sneak: true });
  guard.onSetInput({ forward: false });
  await new Promise((r) => setTimeout(r, 450));
  await guard.beforeSend("control.setInput", { sneak: false });
  guard.close();
  assert.equal(sleeps.length, 0, "stopped long enough");
});
