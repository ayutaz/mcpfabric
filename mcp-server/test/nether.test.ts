import assert from "node:assert/strict";
import { test } from "node:test";

import { JobCancelled } from "../src/agent/jobs.js";
import { ARM, AVOID_R, awaySide, chooseHeading, detourRoute, endermenToGo, HEADINGS, headingOf, noteLedge, otherSide, spiralCorner, spotsAway, timeBoxed, triangulate, yawCompass, type SearchState } from "../src/agent/nether.js";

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

test("bearings from three spots place the nearest of several spawners", () => {
  // Like the mod: yaw to each spawner, rounded to 15 degrees.
  const spawners = [{ x: 13, z: 40 }, { x: 60, z: -70 }, { x: -110, z: -20 }];
  const view = (at: { x: number; y: number; z: number }) => ({
    at,
    yaws: spawners.map((s) => {
      let yaw = Math.round((Math.atan2(-(s.x - at.x), s.z - at.z) * 180) / Math.PI / 15) * 15;
      if (yaw >= 180) yaw -= 360;
      return yaw;
    }),
  });
  const views = [view({ x: -4, y: 65, z: 11 }), view({ x: 16, y: 65, z: 11 }), view({ x: -4, y: 65, z: 31 })];
  const best = triangulate(views).filter((c) => c.votes >= 3);
  assert.ok(best.length > 0);
  assert.ok(Math.hypot(best[0]!.x - 13, best[0]!.z - 40) <= 14, `nearest placed near 13 40: ${JSON.stringify(best[0])}`);
  // Two spots only: still a crossing, with two votes.
  assert.ok(triangulate(views.slice(0, 2)).some((c) => Math.hypot(c.x - 13, c.z - 40) <= 14));
});

test("a time-boxed part of a job is cancelled at its limit, not the job", async () => {
  const outer = new AbortController();
  const ctx = {
    signal: outer.signal,
    log: () => undefined,
    progress: () => undefined,
    checkpoint: () => undefined,
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  };
  const box = timeBoxed(ctx, 30);
  await assert.rejects(box.sub.sleep(5000), JobCancelled);
  assert.ok(box.timedOut());
  assert.throws(() => box.sub.checkpoint(), JobCancelled);
  assert.equal(outer.signal.aborted, false);
  box.done();
  const quick = timeBoxed(ctx, 5000);
  await quick.sub.sleep(5);
  assert.equal(quick.timedOut(), false);
  quick.done();
});

test("the walk back to a forest goes round blazes seen on the way, not round those at either end", () => {
  const from = { x: 0, y: 60, z: 0 };
  const to = { x: 360, y: 60, z: 50 };
  // nothing in the way: straight there
  assert.deepEqual(detourRoute(from, to, []), [to]);
  // a fortress by the start (where blaze_stand was) and one by the forest: not gone round
  assert.deepEqual(detourRoute(from, to, [{ x: 10, y: 60, z: 30 }, { x: 350, y: 60, z: 60 }]), [to]);
  // E1 12-30: blazes at 93..99 55..60 42..54, about 30 blocks off the line east
  const fort = { x: 96, y: 57, z: 48 };
  const route = detourRoute(from, to, [fort]);
  assert.equal(route.length, 2);
  assert.deepEqual(route.at(-1), to);
  // every leg keeps AVOID_R off the fortress
  const legs: [typeof from, typeof from][] = [[from, route[0]!], [route[0]!, to]];
  for (const [a, b] of legs) {
    for (let i = 0; i <= 100; i++) {
      const p = { x: a.x + ((b.x - a.x) * i) / 100, z: a.z + ((b.z - a.z) * i) / 100 };
      assert.ok(Math.hypot(p.x - fort.x, p.z - fort.z) >= AVOID_R - 0.5, `${p.x} ${p.z}`);
    }
  }
});

test("spotsAway turns a new spiral's first arm from the blazes seen before, east when there are none", () => {
  const portal = { x: -4, y: 65, z: 11 };
  // E1 12-30 16:39: the blazes seen round the second fortress (south-east) and the first spawner
  const e1 = [[72, 63, -39], [95, 58, 45], [105, 58, 59], [9, 58, 54], [24, 57, 42], [124, 57, 62], [105, 69, 81], [48, 57, 42], [138, 57, 52], [129, 70, 111], [9, 60, 43]].map(([x, y, z]) => ({ x: x!, y: y!, z: z! }));
  const e = spotsAway(portal, e1);
  assert.equal(e.first, 2, "west, away from them");
  assert.equal(e.n, 11);
  assert.deepEqual(spotsAway(portal, []), { first: 0, n: 0 });
  // past SPOTS_R: not counted
  assert.equal(spotsAway(portal, [{ x: 400, y: 60, z: 11 }]).first, 0);
  // north of here: south
  assert.equal(spotsAway(portal, [{ x: 0, y: 60, z: -60 }]).first, 1);
  // all round (their middle here): east as before
  assert.equal(spotsAway(portal, [{ x: 46, y: 60, z: 11 }, { x: -54, y: 60, z: 11 }]).first, 0);
});

test("endermenToGo walks back to the latest endermen spot once per sighting, 24 blocks off or more", () => {
  const here = { x: 0, y: 64, z: 0 };
  const old = { x: 200, y: 60, z: 0, at: 1000, n: 2 };
  const north = { x: 0, y: 60, z: -90, at: 2000, n: 3 };
  assert.equal(endermenToGo(undefined, here, 480), undefined);
  assert.deepEqual(endermenToGo({ spots: [old, north] }, here, 480), north);
  // walked there since: not again until seen there anew
  assert.equal(endermenToGo({ spots: [old, north], went: 2000 }, here, 480), undefined);
  assert.deepEqual(endermenToGo({ spots: [old, { ...north, at: 3000 }], went: 2000 }, here, 480)?.at, 3000);
  // standing by it, or past maxDistance: no walk
  assert.equal(endermenToGo({ spots: [north] }, { x: 5, y: 64, z: -80 }, 480), undefined);
  assert.equal(endermenToGo({ spots: [north] }, here, 60), undefined);
});

test("headingOf names the nearest of the eight ways (x east, z south)", () => {
  const o = { x: 0, z: 0 };
  assert.equal(HEADINGS[headingOf(o, { x: 10, z: 0 })]!.name, "east");
  assert.equal(HEADINGS[headingOf(o, { x: 0, z: -10 })]!.name, "north");
  assert.equal(HEADINGS[headingOf(o, { x: -10, z: 10 })]!.name, "south-west");
  assert.equal(HEADINGS[headingOf(o, { x: 12, z: -32 })]!.name, "north");
});

test("a ledge boxed in on twice is given up: steps past it score less, and the other side is past the start, away from it", () => {
  // PA10, PA15B (2027-01-02): back at the ledge at -49 53 -23 from run to run, "down to the floor of the drop, 9 blocks down"
  const st: SearchState = { origin: { x: 10, y: 60, z: 41 }, first: 0, leg: 0 };
  assert.equal(noteLedge(st, { x: -49, y: 53, z: -23 }).n, 1);
  assert.equal(noteLedge(st, { x: -20, y: 58, z: -86 }).n, 1);
  assert.equal(noteLedge(st, { x: -47, y: 50, z: -24 }).n, 2);
  assert.deepEqual(st.ledges?.map((l) => [l.x, l.z, l.n]), [[-49, -23, 2], [-20, -86, 1]]);
  // the other side: 64 past the start on the line from the ledge through it (south-east of it here)
  const away = otherSide(st.origin, { x: -49, z: -23 });
  assert.ok(Math.abs(Math.hypot(away.x - 10, away.z - 41) - 64) < 2 && away.x > 10 && away.z > 41, JSON.stringify(away));
  // a ledge by the start: back against the way walked (east) to 64 off
  assert.deepEqual(otherSide({ x: 0, y: 64, z: 0 }, { x: 4, z: 0 }, 0), { x: -64, y: 64, z: 0 });
  // the way least looked at leads west, to the ledge given up: not that way, nor diagonally past it
  const base = { origin: { x: 0, y: 64, z: 0 }, trail: [{ x: 40, y: 64, z: 0 }, { x: 0, y: 64, z: 40 }, { x: 0, y: 64, z: -40 }], bad: [], blocked: [], blazes: [], edges: [], maxDistance: 480 };
  const here = { x: 0, y: 64, z: 0 };
  assert.equal(HEADINGS[chooseHeading({ ...base, here }).h]!.name, "west");
  const h = HEADINGS[chooseHeading({ ...base, here, shun: [{ x: -50, y: 64, z: 0 }] }).h]!.name;
  assert.doesNotMatch(h, /west/, h);
});

test("chooseHeading walks away from where it looked, keeps its way, and leans out of a bad biome", () => {
  const base = { origin: { x: 0, y: 64, z: 0 }, trail: [] as { x: number; y: number; z: number }[], bad: [], blocked: [], blazes: [], edges: [], maxDistance: 480 };
  const name = (i: Parameters<typeof chooseHeading>[0]) => HEADINGS[chooseHeading(i).h]!.name;
  // E1 12-30: from the spawner (in the soul sand valley) up to the portal, then on: not back down the way it came
  const trail = [{ x: 9, y: 60, z: 43 }, { x: 4, y: 62, z: 27 }, { x: -3, y: 65, z: 11 }];
  assert.equal(name({ ...base, origin: trail[0]!, here: { x: -3, y: 65, z: 11 }, heading: 6, trail, bad: [{ x: 9, y: 60, z: 43 }] }), "north");
  // a step north got nowhere from here: not north again from the same spot
  const blocked = [{ x: -3, z: 11, h: 6 }];
  assert.notEqual(name({ ...base, origin: trail[0]!, here: { x: -3, y: 65, z: 11 }, heading: 6, trail, blocked }), "north");
  // in a soul sand valley 32 blocks east of the last good spot: back west, whatever the way it was going
  const here = { x: 64, y: 64, z: 0 };
  assert.equal(name({ ...base, here, heading: 0, trail: [{ x: 0, y: 64, z: 0 }, { x: 32, y: 64, z: 0 }, here], bad: [here], toward: { x: 32, y: 64, z: 0 } }), "west");
  // out of it (at the last good spot): not back east into it, nor west where it came from
  const out = name({ ...base, here: { x: 32, y: 64, z: 0 }, heading: 4, trail: [{ x: 0, y: 64, z: 0 }, { x: 32, y: 64, z: 0 }, here], bad: [here] });
  assert.match(out, /^(north|south)$/, out);
  // blazes seen ahead: round them
  assert.notEqual(name({ ...base, here: { x: 0, y: 64, z: 0 }, heading: 0, blazes: [{ x: 50, y: 64, z: 0 }] }), "east");
  // a drop's edge found just east: not east, nor diagonally toward it
  assert.doesNotMatch(name({ ...base, here: { x: 0, y: 64, z: 0 }, heading: 0, edges: [{ x: 3, y: 63, z: 0 }] }), /east/);
});
