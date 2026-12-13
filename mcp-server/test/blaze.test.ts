import assert from "node:assert/strict";
import { test } from "node:test";

import { planStands, pocketAt } from "../src/agent/blaze.js";
import type { BlockProbe } from "../src/agent/body.js";
import type { Pos } from "../src/agent/format.js";

/** A world of air over a floor at y 63, plus the given blocks. */
function world(blocks: Record<string, string>) {
  return (p: Pos): BlockProbe => {
    const id = blocks[`${p.x},${p.y},${p.z}`] ?? (p.y <= 63 ? "minecraft:nether_bricks" : "minecraft:air");
    return { ...p, loaded: true, id, air: id === "minecraft:air", height: id === "minecraft:air" ? 0 : 1 };
  };
}

test("blaze_stand picks a stand two blocks from the cage, open toward it", () => {
  const cage = { x: 0, y: 64, z: 0 };
  const stands = planStands(cage, world({ "0,64,0": "minecraft:spawner" }));
  assert.ok(stands.length > 0);
  const s = stands[0]!;
  assert.equal(Math.abs(s.feet.x - cage.x) + Math.abs(s.feet.z - cage.z), 2, "the cage one block off");
  assert.equal(s.feet.y, 63, "sunk one block into the floor: the floor is the wall at the feet");
  assert.deepEqual({ x: s.feet.x + 2 * s.face[0], z: s.feet.z + 2 * s.face[1] }, { x: 0, z: 0 }, "facing the cage");
  assert.equal(s.fill.length, 4, "three sides at head height and the roof");
  assert.ok(!s.fill.some((c) => c.x === s.feet.x + s.face[0] && c.z === s.feet.z + s.face[1]), "the side toward the cage stays open");
});

test("blaze_stand prefers a pocket in a wall and keeps away from lava", () => {
  const cage = { x: 0, y: 64, z: 0 };
  // a wall of nether bricks east of the cage, from x 2 on: the stand (2,64,0) is dug into it
  const blocks: Record<string, string> = { "0,64,0": "minecraft:spawner" };
  for (let x = 2; x <= 4; x++) for (let z = -3; z <= 3; z++) for (let y = 64; y <= 67; y++) blocks[`${x},${y},${z}`] = "minecraft:nether_bricks";
  const stands = planStands(cage, world(blocks));
  assert.deepEqual(stands[0]!.feet, { x: 2, y: 64, z: 0 });
  assert.equal(stands[0]!.fill.length, 0, "rock on every closed side and overhead");
  blocks["3,64,0"] = "minecraft:lava";
  assert.notDeepEqual(planStands(cage, world(blocks))[0]!.feet, { x: 2, y: 64, z: 0 }, "not next to lava");
});

test("blaze_stand without a spawner in sight walls the player in, open toward the blaze", () => {
  const feet = { x: 0, y: 64, z: 0 };
  const s = pocketAt(feet, { x: -6.3, y: 66, z: 1.2 }, world({}));
  assert.deepEqual(s.face, [-1, 0], "the blaze is west");
  assert.equal(s.fill.length, 7, "east, north and south at feet and head, and the roof");
  assert.ok(!s.fill.some((c) => c.x === -1 && c.z === 0), "the west side stays open");
});
