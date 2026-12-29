import assert from "node:assert/strict";
import { test } from "node:test";

import { ARM, awaySide, openSide, spiralCorner, yawCompass } from "../src/agent/nether.js";

test("the search spiral turns clockwise with arms one ARM longer every two turns", () => {
  const o = { x: 10, y: 64, z: -5 };
  const corners = [0, 1, 2, 3, 4, 5].map((i) => spiralCorner(o, 0, i));
  assert.deepEqual(corners.map((c) => [c.x - o.x, c.z - o.z]), [
    [ARM, 0], // east
    [ARM, ARM], // south
    [-ARM, ARM], // west, twice as long
    [-ARM, -ARM], // north
    [2 * ARM, -ARM], // east, three times
    [2 * ARM, 2 * ARM], // south
  ]);
  // Starting north: north, east, south, west.
  const n = [0, 1, 2].map((i) => spiralCorner(o, 3, i));
  assert.deepEqual(n.map((c) => [c.x - o.x, c.z - o.z]), [[0, -ARM], [ARM, -ARM], [ARM, ARM]]);
  assert.ok(corners.every((c) => c.y === 64));
});

test("the first arm goes where the floor lies at the player's height", () => {
  const at = { x: 8, y: 64, z: 8 };
  const chunks = [
    // west: open at this height
    { cx: -1, cz: 0, y: 64 }, { cx: -2, cz: 0, y: 66 }, { cx: -3, cz: 1, y: 60 },
    // east: the floor far below (a drop) or none found
    { cx: 1, cz: 0, y: 35 }, { cx: 2, cz: 0 }, { cx: 3, cz: 0, y: 90 },
    // north: one
    { cx: 0, cz: -2, y: 64 },
  ];
  assert.equal(openSide(chunks, at), 2);
  assert.equal(openSide([], at), 0, "east when nothing tells");
});

test("a spawner's yaw reads as a compass direction (yaw 0 is south, 90 west)", () => {
  assert.equal(yawCompass(0), "S");
  assert.equal(yawCompass(90), "W");
  assert.equal(yawCompass(-90), "E");
  assert.equal(yawCompass(180), "N");
  assert.equal(yawCompass(-135), "NE");
});

test("by a spawner the first arm goes away from its blazes", () => {
  assert.equal(awaySide({ x: 10, y: 60, z: 40 }, { x: 15, y: 58, z: 42 }), 2, "blazes east: west");
  assert.equal(awaySide({ x: 10, y: 60, z: 40 }, { x: 11, y: 58, z: 50 }), 3, "blazes south: north");
  assert.equal(awaySide({ x: 0, y: 60, z: 0 }, { x: 0, y: 60, z: -9 }), 1);
});
