import assert from "node:assert/strict";
import { test } from "node:test";

import { CLEAR, CLICKED, FRAME, MOLD, NEAR_LAVA, SEARCH_LAVA, STAND, clickable, nearestLava } from "../src/agent/portal.js";

const key = (l: { a: number; y: number; b: number }) => `${l.a},${l.y},${l.b}`;
const add = (p: { a: number; y: number; b: number }, q: { a: number; y: number; b: number }) => ({ a: p.a + q.a, y: p.y + q.y, b: p.b + q.b });

test("the frame is a 2x3 opening in 10 cells, cast bottom row first", () => {
  assert.equal(FRAME.length, 10);
  assert.equal(new Set(FRAME.map(key)).size, 10);
  assert.deepEqual(FRAME.slice(0, 2).map((f) => f.y), [-1, -1], "the bottom row first: the columns stand on it");
  for (const f of FRAME) assert.equal(f.a, 0);
});

test("the water is poured into a basin walled on every side", () => {
  // Relative to the cell P: the water goes into P + up and runs into the standing spot; every horizontal
  // neighbour of those two and the floor under them has to be a wall (MOLD), the cell itself (lava) or the
  // other one. In the game an open side let the water fall down a step and reach the lava pool.
  const up = { a: 0, y: 1, b: 0 };
  const basin = new Set([key(up), key(STAND)]);
  const walls = new Set(MOLD.map(key));
  for (const c of [up, STAND]) {
    for (const d of [{ a: 1, y: 0, b: 0 }, { a: -1, y: 0, b: 0 }, { a: 0, y: 0, b: 1 }, { a: 0, y: 0, b: -1 }, { a: 0, y: -1, b: 0 }]) {
      const n = add(c, d);
      if (key(n) === "0,0,0" || basin.has(key(n))) continue;
      assert.ok(walls.has(key(n)), `${key(n)} next to ${key(c)} is no wall`);
    }
  }
  for (const c of CLEAR) assert.ok(!walls.has(key(c)), `${key(c)} is both cleared and a wall`);
  for (const c of CLICKED) assert.ok(walls.has(key(c)), "the clicked faces are walls");
});

test("buckets are clicked only on blocks without a use action", () => {
  assert.ok(clickable("minecraft:cobblestone"));
  assert.ok(clickable("minecraft:deepslate"));
  assert.ok(clickable("minecraft:iron_ore"));
  assert.ok(!clickable("minecraft:deepslate_redstone_ore"), "lights up and keeps the click");
  assert.ok(!clickable("minecraft:chest"));
  assert.ok(!clickable(undefined));
});

test("with no lava close by the job walks to the nearest lava in sight, within the sight scan's reach", () => {
  const self = { x: 0, y: 64, z: 0 };
  assert.deepEqual(nearestLava([{ x: 90, y: 20, z: 0 }, { x: -40, y: 60, z: 10 }, { x: 0, y: -50, z: 100 }], self), { x: -40, y: 60, z: 10 });
  assert.equal(nearestLava([], self), undefined);
  assert.ok(NEAR_LAVA < SEARCH_LAVA && SEARCH_LAVA <= 128, "128 is the sight scan's maximum: no x-ray past it");
});
