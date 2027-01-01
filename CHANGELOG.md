# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims to follow
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Fall reflex (config `reflexes`): while the player falls with a water bucket, the client works out the landing every tick (the flight stepped as the game moves a body in the air, under the body's middle and corners); a fall of 5 blocks or more empties the bucket on the landing block once its top is within reach, and the water is taken back into the bucket once down. Not in the Nether or over the void. Each pour and its end is a `reflex_fall` event; `player.getState` has `reflexFall` (pours and how the last one ended).
- Lava reflex (config `reflexes`): in lava, the client takes the body before every other reflex. It stops the navigation (state "lava"), the mining and any held movement, holds jump and swims to the nearest bank within 8 blocks it can reach in a straight line (solid ground, not lava, fire or magma, room for the body); outside the Nether it first empties a water bucket at its feet. Out of the lava and still burning, it puts the fire out with the bucket or walks into water within 4 blocks, then takes the poured water back when no lava touches it. `player.getState` reads `reflex: lava_escape / lava_douse / lava_refill` while it acts and `reflexLava` (runs, last result); each start and end is a `reflex_lava` event. For shallow lava near its edge: no bank is within reach in the Nether's lava sea.
- `bed_bomb` agent job: the speedrunners' dragon kill. Once no end crystal is in sight, it waits 16.5 blocks out from the exit fountain (beyond the sitting dragon's flame), and each time the dragon perches, or between two of its flames, dashes in to a spot 10.5 out behind a two-high wall, puts a bed by the dragon's head (found among the dragon's parts in the entity list, else 6.5 blocks out toward the player), raised on a block or two when the ground is lower, clicks it and dashes back out: a bed explodes in the End and the blast hurts the dragon's head in full. A head turned away is reached round the circle at full health. It runs straight out of breath clouds, puts out fire, mends the wall, steps back to heal when its food bar is full, tells the kill by the lit exit portal, and reports the dragon's health before and after each bed.
- `explore_stronghold` agent job: from inside a stronghold, follows its corridors, stairs and rooms to the nearest part not seen yet until the end portal room is in sight, then stands beside the stairs of the portal's platform, off the portal. It sees only what the player could see (blocks probed outward from the open space it stands in, none through a wall), breaks doors and iron bars in the way, hits silverfish that come close, and keeps the places it stood in `agent.db` so a run cut off goes on away from them.
- `find_stronghold` agent job: finds the stronghold and takes the player into it. Two throws crossed as `locate_stronghold` does, then the chunk corner the lines point at (an eye flies to the north-west corner of the chunk the stronghold starts in), a throw beside it to confirm when 3 or more eyes are left, and a 1x1 shaft straight down over the inside of the first room (3 to 5 blocks in from that corner) until stone bricks are under the feet: it breaks through and drops in. The shaft moves one column over around water and lava, and drops into a cave only while the fall leaves the health limit and 4 more.
- `throwEye` (both stronghold jobs) waits for the walk onto the dropped eye to end before it counts the eye picked up (it waited 0.3 s, and a practice run lost all four eyes it threw), walks to where the eye was last seen when the drop is out of sight, and reports whether the eye went down (the mark is near) or on.
- `find_stronghold` started again in the same world (cut off by the night, say) goes on from the chunk corner it took, with no first throws; `x` `z` give one. Its shaft breaks the blocks beside it the player's box also stands on, so it drops when the player is off the middle of the cell. It breaks the room's ceiling (and a cave's roof it judged safe to drop into) with the mod's `allowDrop`, which the mod otherwise refuses for the block under the feet over open space (`breakBlock` in the agent body takes `allowDrop`); a throw whose eye is not picked up says where it lay or that none came down in sight. Its walk sideways and its long walk to the chunk corner use `travel`'s `surface`, so a corner 1500 blocks off at another ground height is reached. Onto the room's column it walks to the ground's height there (read from the column), not its own: from a hollow four blocks lower the walker went nowhere.
- `dig_tunnel` agent job: one straight 1x2 tunnel from where the player stands, `length` blocks in a direction, dug block by block with the best pickaxe carried (no walker path search a step; one probe of the cells and their walls a block, the health every fourth block and the pickaxe every eighth). It ends at water or lava ahead, or when one of `stopAt` shows in the walls, floor or ceiling it opens, and then goes into that block's place (for a stronghold's corridors underground). `branch_mine` is unchanged.
- The entity list (`surroundings`, `query_entities`) reports area effect clouds, the dragon's breath lying on the ground among them, as objects with their radius, and `fight` with `hold` on the ender dragon steps out of such a cloud to the nearest clear spot round it and holds on from there, instead of standing in it until its health limit stops the job.
- `fight` with `hold` reports the ender dragon's health when it first and last saw it (and the part its last hit landed on) in its result and progress, so a model can tell whether its holds wear the dragon down or the crystals heal it back.
- `npm run test:fast` (mcp-server): the whole suite in about two minutes instead of more than ten, with `agent-tools` split across one process per CPU (`test/shard.ts`).
- `break_cages` agent job: destroys the end crystals inside iron bar cages the way a player does: pillars up beside the pillar, mines a hole in the bars, digs down, pillars a second column 8 blocks out and shoots the crystal through the hole with the bow.
- `leave_spawner` agent job: in the Nether with blazes about, digs a walled tunnel away from the blaze spawner under the floor, out of their sight, so the player can craft and set off from there.
- `ender_pocket` agent job: with an enderman in sight, digs one block down, walls three sides at head height and roofs a 2-high shelter open toward the endermen, then holds like `fight` with `hold` for them and picks up the pearls that fall close.
- `blaze_stand` agent tool (job): at a fortress blaze spawner it picks a stand two blocks from the cage, walks or
  digs into it, fills the closed sides and the roof with blocks from the inventory, digs the opening toward the
  cage and holds there, hitting the blazes that come into reach and picking up their rods. It reports the rods it
  gained. With no spawner in sight but a blaze within 24 blocks, it walls the player in where they stand, open
  toward the blaze.
- `travel_to` toward a target far above and nearly overhead climbs in hops of eight (then four) blocks within
  three blocks of the column, as it goes down: a staircase it dug down spirals around the target's column.
- Jobs other than `travel_to` and `cast_portal` fail once the player is in another dimension (walked through a
  portal mid-job), and stop the walker: a `branch_mine` beside a portal went through it and dug down into a
  Nether lava lake.
- `travel_to` toward a target more than 4 blocks up switches to `dig_up`'s staircase once two segments have ended
  `pillar_failed`.
- `dig_up` with no pickaxe and water or lava over its column breaks the two cells beside it by hand and steps over,
  where it used to stop with "dig up a column one block to the side".
- Opening a container reads it again (up to three times, 0.4 s apart) when it first looks empty: a furnace with 9 iron
  ingots read as empty because its contents had not arrived yet.
- `fight` with `hold` waits for the walk to a blaze rod or pearl before turning back (the walk back used to replace
  it at once, so nothing was fetched), counts only what it picked up, and does not try a drop it could not reach again.
- `travel_to` outside the Nether stops at health 14 or less with a raid mob (pillager, ...) within 16 blocks and says to
  get out of their line of sight first.
- `travel_to` in the Nether stops at health 14 or less with a blaze within 20 blocks and says to wall in with
  `blaze_stand`; `blaze_stand`'s own walk up builds its pocket where that stop leaves it.
- `craft` makes room again from the open crafting menu right before the recipe is placed (junk and spare bulk stacks,
  never the step's ingredients): stacks thrown in a tunnel came back before the grid was filled.
- `blaze_stand` places its walls from the bottom up, and a cell with nothing to rest on gets a block under it (or,
  for the roof, a block above a side) first, with a second pass; on open fortress bridges roofs and sides were left out.
- `fight` picks up a killed fish's drop within 8 blocks of where it died, not 4: it floats up to the surface and
  drifts off.
- A job that stops for safety at low health with a monster within 8 blocks (or a fight that ends low once the
  monster is a step off) has the client's shelter reflex dig the player in and seal the top before it ends,
  and waits there until the monster has gone; the result says where and the health before and after.
- `perception.spawnerBearings` (client, vision lock, read-only token): the yaw in 15-degree steps and
  above/level/below of each spawner in the rendered chunks, with no positions or distances (what the debug
  screen's profiler pie gives a player).
- `blaze_stand` looks for the spawner as `minecraft:spawner` (it asked the scan for `spawner`, which never
  matched, so no job ever used a cage); with none in sight it walks toward a spawner's bearing in legs of 16
  blocks, and it remembers the spawner it found and goes back to it in later jobs.
- `blaze_stand` picks up the blaze rods left within 8 blocks of its stand when the hold ends (unless a wither
  skeleton is near), shuts its opening again before it returns, and stays shut and fails when it is hurt with
  nothing to eat instead of opening up again.
- `travel_to` in the Nether refuses a target within 10 blocks of a blaze (not for a retreat to a portal or bed)
  and points to `blaze_stand` instead.
- `fight` no longer fights on below `minHealth` with two or more monsters at arm's length, nor with the new
  `fightOn: false`; `branch_mine` passes it, so a hurt player walls the tunnel in instead.
- `pick_up_items` goes back the way the player came (up to 24 blocks) when a pack of monsters, or one with the
  player below half health, is still within 12 blocks once the items are back.
- `end_shelter` tool (`control.shelterEnd`): ends the respawn shelter reflex at once, so that a supervisor can
  fetch a death's items at night before they vanish.
- `blaze_stand` holds a pocket that a blaze came into in spans of the trial's length and moves the pocket closer
  once a span passes with no blaze in reach, keeping the rods it got, instead of waiting out the whole time.
- `fight` with `hold` climbs (with a block or two under the feet) to a blaze rod or pearl that fell one to three
  blocks above the stand, such as on the spawner's platform, when the plain walk cannot get there.
- `branch_mine` walks a dozen blocks off when water, a drop into a cave or anything else blocks every side of a
  step in the first few blocks down (a river bank, a pond, the ground over a cave, a ledge in a cave mouth) and starts the staircase there, instead of
  failing "blocked on every side".
- `blaze_stand` goes for the nearest blaze with no wither skeleton by it, walking closer first when it is
  more than 16 m off, instead of walling in a pocket far from the only (guarded or distant) nearest one.
- The shelter reflex sneaks the last step onto a site the walker stopped a block short of, instead of giving
  the site up (the walker calls anything within 0.6 of its target arrived).
- `pick_up_items` job: travel to a spot, pick up every dropped item around it and put the armor picked up back
  on, to get a death's items back in one call.
- Bringing an item into hand no longer sends a tool held in the selected slot out of the hotbar, and
  `branch_mine` tells a pickaxe that only left the hotbar from one that broke.
- `blaze_stand` sneaks to the middle of the stand in short steps when the walker stops short of it (the walker
  calls anything within 0.6 of its target arrived).
- `travel_to` stopped by a hard-hitting melee mob within 4 blocks (a wither skeleton) fights it there and walks on
  (three times at most) instead of ending the job.
- With no sword or axe, fights swing a pickaxe (the cheapest first) instead of a bare hand.
- `blaze_stand` closes its pocket's opening when health falls to 10, eats and heals inside (up to 90 s), then opens
  it again, instead of eating in the opening or leaving the pocket to heal; `fight` with `hold` takes an `onLow` hook
  for it.
- `travel_to` takes `minHealth`, and a trip to a remembered portal or bed (a retreat) goes on down to health 1
  instead of stopping at 6.
- `fight` fights on below `minHealth` while a melee monster is within arm's length (travel_to refuses to walk past
  it), and stops once nothing is that close.
- `blaze_stand` steps back to the middle of the stand and places again when a wall block is refused because the
  player was pushed into that cell.
- `blaze_stand` holds a pocket that a blaze came into for the rest of its time, instead of ending the job after
  the pocket's 90-second trial.
- The shelter reflex keeps nights to the Overworld: in the Nether and the End a sealed hole is held only while a
  monster is close, as by day, instead of until the Overworld's morning with every move refused.
- `branch_mine` makes sure of a pickaxe before it looks at the walls for ore, and looks again with one from the
  inventory when no hotbar item can harvest it, instead of leaving the ore as "needs a better pickaxe".
- `branch_mine` takes the next stone pickaxe from the inventory when the digging one breaks with only a wooden one
  in the hotbar (it dug on with the wooden one and passed ore by), and crafts one or stops when none is left.
- `blaze_stand` steps to the middle of the stand before walling it in when the player's hitbox reaches into a
  side cell, which the game refused (CANNOT_PLACE) and left open with the block above it.
- `blaze_stand` holds the block again when the guard reflex has taken the sword up before the click, instead of
  leaving that side of the pocket open.
- Picking up drops walks to the middle of the drop's cell, digs the step in when no walk reaches it (an ore
  mined out of the tunnel floor leaves its drop in a one-block pit), and passes a drop it could not get.
- Picking up drops after mining walks to the ore's drop before the stone lying around it, and counts a walk as
  done only when that item was picked up; `branch_mine` walks to each drop of a vein.
- `branch_mine` stops the walker when it walks around instead of digging to the next step (more than 3 blocks
  off), and goes back to the tunnel; the player had ended up 27 and 41 blocks from its staircase.
- `branch_mine` for iron-tier ore (gold, diamonds, redstone) with only iron pickaxes crafts a stone pickaxe from the
  cobblestone carried to dig the tunnel, keeping the iron one for the ore. When the stone pickaxe breaks on the way, it crafts
  another instead of digging on with the iron one. With nothing to craft one from, it does not start and asks for
  the wood and cobblestone first.
- `blaze_stand` without a spawner builds its pocket where the player ends up when knocked or walked a few blocks off
  the planned cell, instead of failing "did not reach the stand".
- `fight` for animals or fish stops when raid mobs (pillagers, vindicators, ...) are within 24 blocks and says to
  go well away from them first.
- `surroundings` in the Nether with a blaze in sight ends with a line saying to start `blaze_stand` there rather than
  walk out toward it or pillar up.
- `surroundings` and `blaze_stand` remember where a blaze was last seen in the Nether (kv `blaze_seen`); `blaze_stand`
  with no blaze in sight walks back there first.
- `blaze_stand` with no spawner in sight walks up to about 4 blocks of the nearest blaze before walling in, and
  moves the pocket closer (up to three pockets) when no blaze comes into reach for 90 seconds.
  It walks up only to a blaze at most 16 m off with no wither skeleton or piglin brute within 12 blocks of it.
- `travel_to` stops when a wither skeleton (or a piglin brute, vindicator, ravager or warden) comes within 4 blocks
  and says to fight it, instead of walking on past it with one swing in passing.
- `fight` for blazes in the Nether (asked for, or with one about) runs `blaze_stand` first and holds a bare spot
  only when no stand can be walled in.
- `branch_mine` more than 16 blocks down refuses to start with a single pickaxe and no wood for another (fewer
  than 2 sticks, 2 planks or 1 log): a pickaxe that wore out at y -16 left the player digging back up by hand.
- Survival reflex (client, config `reflexes`): between model turns and inside jobs it eats the best safe food in
  the hotbar when hurt or hungry, runs from a swelling creeper (or from a monster at low health) on the safest
  of eight directions, and raises an off-hand shield toward incoming arrows and fireballs, drawing skeletons and
  pillagers, or a creeper too close to outrun. The navigation waits while it flees or blocks; mining and the
  guard reflex wait while it eats. Reported as `reflex` = `survival_eat` / `survival_flee` / `survival_shield`,
  `reflexSurvival` counts in `player.getState`, and `reflex_survival` events. Compiled on 1.21.6 only.
- `queue_next` agent tool and `JobManager.queue`: one job can wait behind the running one and starts the
  moment it ends done, with an `after` line saying how the previous job ended; it is dropped when the
  running job fails or is cancelled.
- `craft_item` keeps three inventory slots free before crafting: it throws away junk stacks (dirt, gravel,
  granite, diorite, andesite, tuff, rotten flesh...) and stacks of bulk blocks beyond two of a kind.
- `craft_item` places the crafting table (or furnace) where grass or a flower stands, or underground in a wall it
  digs out (never next to water, lava, sand or gravel), when no cell beside the player is free.
- `cast_portal` takes back the lava of a pour that missed its cell (scoops it with the empty bucket, or covers
  it with a mold block) before it flows onto the player.
- `branch_mine` digs with the cheapest pickaxe that mines stone and keeps better ones out of the hotbar until
  ore needs them (the walker digs with the fastest tool in the hotbar and wore out the iron pickaxe on stone).
- `dig_up` moves one column over (up to three times) when water, lava or gravel blocks the way up, instead of
  failing with "try a column one block to the side".
- `dig_up` climbs a staircase (one up and one across a step) where a 3-block hop up finds no path, before it
  moves over to another column; it stays on the staircase for six steps before trying a hop again.
- `travel_to` goes down a staircase (8 blocks down and across a segment) to a target more than 8 blocks below and
  within 24 blocks across, where the walker found no path straight down.
- `travel_to` digs a staircase down to the target's level (`branch_mine`'s digger, new `descendOnly` option) when
  the walker finds no path down to a target far below and nearly underneath.
- A `fight` hunt for meat that finds no animals goes on after the salmon and cod it saw on the way, in the same job
  (after three empty legs once it has seen three or more): the model was told of the fish after every empty hunt
  but went after them only twice in an hour, and an eight-leg hunt was cut off by the night before it got to them.
- A `fight` for salmon or cod with none in range swims a short way toward the nearest one seen within 48 blocks and
  no deeper than y 57 (at least eight times; a travel to a fish 12 blocks down went on for three minutes): four hunts for salmon ended in two seconds with salmon 20 to 40 blocks away.
- `fight` with `hold` puts a carried shield in the off hand and holds it up toward a blaze, skeleton or ghast
  shooting from out of reach, lowering it to hit, eat or fetch a drop: blaze fireballs took a player from 20 to 1
  health in 40 seconds.
- `travel_to` says why its staircase down stopped (the side each turn was taken from), in the log and in the
  "no route" result: the log used to cut it off.
- `agent_brief` lists what was last seen in containers within 48 blocks: four raw gold left in a furnace 17 blocks
  away were forgotten by the next session, which set off to mine more.
- `fight` asked for blazes, or for any hostile with a blaze within its radius, holds the spot (as `hold: true`,
  shield up toward them) instead of chasing: a chase in a fortress cost 5.5 health in 24 s in iron armor.
- `collect_blocks` leaves a block with lava beside, over or under it (the hole lets the lava out onto the
  player; a stone dug that way burned the player to death in four seconds).
- A craft that needs a crafting table placed, done while swimming, steps onto the nearest dry ground within 6
  blocks first instead of failing "found no free spot" (three crafts in a minute failed in a river).
- `travel_to`'s staircase down to a place far below spirals around the target's column (3 blocks to each side)
  instead of running straight: one 79 blocks down to a furnace 6 blocks to the side ended 65 blocks past it, and
  the way back from there found no route.
- The path planner cuts a step into a bank from the surface of water, so a pool whose banks stand two blocks over
  the water is no longer a trap: the player sat in one for 12 minutes twice, and the shelter reflex found sites
  around it but no path to any.
- `get_self` reports `reflexShelterDetail`: how the last shelter reflex ended (phase, candidate sites, paths
  planned, the land it swam to), so a "no_site" can be told apart from a site with no path.
- Out in open water with nothing to dig within 56 blocks, the night shelter reflex swims toward the nearest dry
  land in the loaded chunks (up to 128 blocks off) and looks again there; three nights ended "no_site" at sea.
- In the water, the night shelter reflex looks for a shore up to 56 blocks off before it gives up: a drowned killed
  the player after four "no_site" results 30 to 40 blocks off land.
- The night shelter reflex searches again out to 28 blocks when nothing within 12 will do: out on the water or on
  a sand bar it ended `no_site` a few blocks off a shore, and the player died twice in one evening.
- `craft_item` down a hole whose walls are sand puts the crafting table on the rim, one or two blocks up: three
  crafts failed in half an hour with "found no free spot" in night shelters dug into a beach.
- `craft_item` only walks to a crafting table about level with the player (within 4 blocks up or down); otherwise it
  places or makes its own: a craft walked to a table 22 blocks below, down into a cave, and the player was shot dead.
- `travel_to` climbs out first when a walk of more than 16 blocks to the surface (or more than 96 blocks to a
  target deep down, such as a portal cast at y -52) starts underground in the Overworld: four deaths came from walks of 25 to 820 blocks that went on through caves among zombies, skeletons
  and spiders.
- A `fight` hunt for land animals that finds none names the salmon or cod it saw in the water on the way and the
  nearest spot, and
  swings at fish, chickens and rabbits low instead of at chest height: on a coast five hunts came back empty with
  salmon beside the village.
- `craft_item` breaks the crafting table it placed and picks it up again after crafting, so the next craft
  anywhere has one: a run deep in a mine with gold for boots and no wood set off for a table it had left 141 blocks
  away and was killed on the way.
- `branch_mine` started above y 30 on an ocean or river chunk travels to the nearest mapped land chunk (within 128
  blocks) and digs down there, or says no land is mapped: four staircases started over the sea floor ended "blocked
  on every side" within 15 steps, each wearing out a stone pickaxe.
- `branch_mine` ending "blocked on every side" says where the player is when it is not on the tunnel (in water,
  on ground or in the air).
- `branch_mine` with `stopAtLava` goes down for the lava when no pickaxe can take the ores (it skips them), instead of
  refusing: an iron pickaxe wore out and the model went back up for iron before it could look for lava.
- Throwing junk out of a full inventory (`craft_item`, `collect_blocks`) first looks along the longest open run
  beside the player, slightly up: stacks thrown at a tunnel wall bounced back and were picked up again, and four
  furnace crafts in a branch-mine tunnel failed on a full inventory.
- `collect_blocks` marks remembered spots of the blocks within 24 blocks `gone` when it finds none left in sight,
  so recall stops sending the model back to a dug-out patch (three trips in 20 minutes).
- The shelter reflex gives up (`low_air`) when the player is under water with less than half its air, so the air
  reflex (off while the shelter runs) brings it up: it armed over a gravel bed and the player drowned at full health.
- `collect_blocks` makes room in a full inventory before it starts and when a drop stays on the ground (the
  junk and extra bulk stacks `craft_item` already throws), never throwing what it collects or flint: a full
  inventory picks nothing up, and four jobs broke 49 gravel for nothing.
- `branch_mine` ends done when the ore the staircase down opened already makes the count, instead of digging on
  down to the level (a job broke 10/10 on the way down and then ended "blocked on every side").
- Held movement keys (`set_movement`, also from `run_script`) are released when the ground up to two blocks ahead
  has no floor within 4 blocks below the feet (water counts); sneaking is left alone. A model holding forward to
  get out of a spot walked off a ledge twice, once falling 29 blocks.
- `craft_item` takes `bed` as the bed of the colour of the wool carried (the most first, else white): there is no
  `bed` item, and asking for one ended "no recipe for bed is known yet".
- `collect_blocks` going to a chunk the map counted logs in takes a neighbour's surface height (else sea level) when
  that chunk has none, instead of the player's own height, and climbs out first when the player is underground.
- `branch_mine` crafts a stone pickaxe on the spot (up to three a job) when the pickaxe wears out and the
  inventory has 3 cobblestone and sticks or wood, instead of ending the job; only where a stone pickaxe mines the ore.
- `branch_mine` checks before each step that the player stands on the tunnel's cell; a failed walker step can
  leave it a few blocks off, and every cell by hand was then out of reach ("blocked on every side"). It walks
  back, else digs back, else goes on from where the player stands.
- Jobs no longer stop for safety at low health when the player carries no food, its hunger bar is below 18 (so
  health cannot come back) and no hostile mob is within 16 blocks: before, every job stopped and the player was
  stuck. A hostile in sight, food carried or health 2 or less stop them as before.
- `fight` with `seek` picks each leg's heading (of eight, nearest the current one first) away from ocean or river
  on the world map and from spots an earlier search found empty in the last two hours (kept per world), so hunts
  by the coast stop ending their legs in the sea and stop walking over ground already hunted bare.
  Sea on the map 96 to 320 blocks out along a heading also weighs against it, so legs head for land that goes on.
- `fight` with `seek` and only animals named climbs out first when it starts more than 6 blocks under the mapped
  surface, and aims its search legs at the surface, instead of walking them through caves.
- `collect_blocks` goes to the nearest chunk the map counted logs or stems in (up to 192 blocks, three chunks at
  most) when none are in sight, instead of failing at once.
- `branch_mine` fights back only down to health 10; at health 12 or less after a fight it blocks the open cells
  around the player, eats and waits (up to 45 s) for the health to come back before digging on.
- `branch_mine` drops into a cave just under a step of its staircase (floor at most 3 blocks down, no water or
  lava on the way) when there is nothing to set a block against, instead of turning from it on every side.
- `branch_mine` takes a spare pickaxe from the main inventory into the hotbar when the one there breaks.
- `branch_mine` digs by hand for the next 12 steps after the walker misses two steps in a row, instead of waiting
  22 s for it on every step.
- `branch_mine` fights hostile mobs within 6 blocks with the sword before digging on (radius 5, no long chases),
  backs away from a creeper within 7 blocks (looked for on every poll of a dig and before every hand break), stops for safety when a fight leaves it at health 12 or less with food
  below 18, and at `minHealth` while a dig is still running (it only checked between steps).
- `branch_mine` `stopAtLava` option: ends as soon as a lava source is in sight, or lava behind a wall of the
  tunnel turns it, and says where (to pass to `cast_portal` as `lava`); digs with the best pickaxe meanwhile.
- `fight` `seek` option: with `types` and none in range, walks up to that many 64-block legs on one heading
  (kept across calls; turned when blocked, out on water, or after a search that found nothing) to find them, and picks up what a killed animal drops (hunting for
  food once the animals nearby are gone).
- `branch_mine` agent job: staircase down to the ore's level, then 1x2 tunnels three blocks apart, mining
  the wanted ore (whole veins) that shows in the walls it opens; turns away from water and lava and brings
  gravel or sand over an opening down before stepping under it; stops while the pickaxes still last for the
  ore and for the way back up.
- `locate_stronghold` agent job: two eye-of-ender throws `baseline` blocks apart, crossed into the
  stronghold's x z; fallen eyes are picked back up.
- `shoot_crystals` agent job: shoots the end crystals in sight with the bow, aiming for the arrow's drop,
  and reports the ones it cannot hit (caged or hidden).
- `fight` `hold` against endermen looks them in the eyes to draw them to the shelter; against the dragon
  it tries hits from 14 blocks (the dragon is long and its position is its middle).
- `fight` `hold` option: the job stays on the spot where it starts (a roofed alcove by a blaze spawner, a
  2-high shelter against endermen) and hits only what comes within reach instead of running after the
  nearest mob, eats the best food carried when hungry or hurt, fetches blaze rods and ender pearls that
  fall within 6 blocks and steps back, and runs until `maxSeconds` (now up to 900) rather than until the
  area is clear. Kills are counted as targets that vanish within 3 s of a hit.
- `cast_portal` agent job: builds, lights and (by default) enters a Nether portal next to a lava pool by
  bucket casting (water poured onto a lava source in a walled cell makes obsidian in place), so no
  diamond pickaxe is needed. It needs a water bucket, a second bucket, flint and steel and mold blocks
  (cobblestone and the like). The site is stored, so a stopped job goes on where it left off. Only player
  actions. Tested in a 1.21.6 client: all 10 cells cast, the portal lit and entered, over several resumed
  calls. Agents in long runs had reached this stage often but never cast a frame by hand. With no lava
  within 32 blocks it looks for a lava source in sight up to `searchRadius` (default 128) blocks away and
  walks there first, so the agent does not have to carry lava to the site.
- `break_block` in survival (with `reflexes` on) refuses (`unsafe_dig_drop`) to break the block right under
  the feet when the block below it has no collision (a cave), unless `allowDrop` is set. Scripts that dug
  straight down into caves came right before about a fifth of the deaths in the 24-hour runs.
- Guard reflex (with `reflexes` on): whenever the attack is fully charged, the bot hits the nearest
  hostile mob within melee reach that it can see, with a hotbar sword or axe if it has one (the held slot
  is restored right after), except creepers, piglins and endermen that are not angry yet (an angry one
  attacks anyway). Agent jobs fought back only while
  walking or mining; between model turns and inside scripts the bot stood still, and zombies, skeletons
  and spiders caused most of the deaths in a 24-hour run. It also hits from inside the shelter reflex's
  hole; not in a screen or asleep. `player.getState` counts the hits in `reflexHits`.
- Air reflex (with `reflexes` on): under water with half of the air gone, the bot searches through water
  and air (never lava) for the nearest cell where its head is out of the water and swims there, sinking
  with sneak where the way goes down; over a sealed flooded cave, or where it is quicker, it digs an air
  pocket into the ceiling instead (a block over the head that breaks in up to 30 ticks with the best
  hotbar item on dry ground, with no water or lava beside or above it and no sand or gravel on top).
  Holding jump alone drowned agents under rock ceilings, and the walking planner, which never swims
  under water, found no way out of a flooded cave at all (two agents drowned so within two hours). It
  cancels navigation as the low-air stop does, reports `reflex: "air_escape"` in `player.getState` and
  its start, digging and end as `reflex_air` events.
- `dig_in` tool (`control.shelter`): starts the respawn shelter reflex on request, from where the player
  stands (needs `reflexes`): dry ground nearby, three blocks down, sealed, held until morning once no
  monster is close. Agents that dug their own night holes were killed through gaps they left (16 of 35
  deaths in a 24-hour run came at night); the reflex's holes had not been broken into.
- `fight` agent job: equips the best sword or axe, closes in on the nearest hostile mob and swings on
  the weapon's cooldown until none is left in the radius; stops at low health and skips creepers
  unless asked.
- `sleep_in_bed` agent job: uses a bed within 24 blocks or places one from the inventory (with no room
  next to you, as in a dug shelter, it first digs a bed-sized space beside you: two cells in a row at your
  feet level and the two above them, skipping directions next to water or lava, then takes the bed
  back in hand; a failed placement reports the answer for a free cell rather than a wall's `OCCUPIED`;
  cells the player's hitbox reaches into are neither clicked nor dug for, since the game refuses a bed
  there with `CANNOT_PLACE`), lies down
  (waiting for dusk if needed) and reports the game's refusal ("monsters nearby", "obstructed"), or
  gives up on a bed the game does not answer. Once asleep it tells the model to get the bed back at dawn
  with `collect_blocks` (`break_block` alone leaves it on the ground). It refuses to run in the Nether and
  the End, where a bed explodes. Click results are compared case-insensitively
  (1.21.2+ prints `Success[...]`; on a dedicated server `placed` is null).
- `get_self` / `player.getState` report `sleeping` (lying in a bed).
- `agent_brief` names a bed standing within 24 blocks while the inventory holds none (the one slept in,
  left behind when a new session starts in the morning) and says to take it with `collect_blocks`.
- `agent_brief` lists basic tools the inventory lacks (`missing:`): a pickaxe, and once there is one, a
  bed in the Overworld when none stands nearby. A death drops everything, and agents went on for hours
  without either once those steps were done.
  It also asks for a spare when the best pickaxe has fewer than 25 uses left.
- `perception.entities` gives a thrown eye of ender and an end crystal the kind `object` (they were
  `other`, which is left out unless asked for), with the eye's horizontal motion (`vx`, `vz`);
  `surroundings` lists them under `objects`, the eye with the direction it flies (`flying NE`).
- `dig_up` agent job: straight up out of a cave, a shaft or a sealed shelter in hops of three blocks
  (digging overhead, pillaring on throwaway blocks), stopping at open space above, at the mapped
  surface height, after `maxBlocks` or before water or lava overhead. One walker request for a
  target far above runs out of its node budget, so `travel_to` found no route out of deep
  underground; its failure now points to `dig_up` when the target is more than 6 blocks up.
  When the walker finds no hop, `dig_up` says what is missing: a pickaxe for the stone overhead, or
  pillar blocks in the hotbar.
- `visionLineOfSight` config flag (client, off by default) with `visionRange` (default 48): `perception.scan`
  only reports ores, searched blocks and points of interest the player can see (a face toward the eye open to
  air, glass or water, and a clear line to it); the scan result says `lineOfSight`. With it on, `observe` says
  "ores in sight", keeps remembered places that are only out of sight, and `collect_blocks` explains how to
  expose ores when none is visible.
- `syncClientTickRate` config flag (client, off by default): when a test rig speeds the server up with
  `/tick rate`, the client ticks at the same rate instead of vanilla's 20 tps floor. Agent jobs scale
  their tick-based timers (attack cooldowns) by `MCPFABRIC_TICK_RATE`.
- `reflexes` config flag (client, off by default): survival reflexes that run on the client tick, without
  the model. Under water the bot holds jump (swims up) and stops sneaking; when air drops below a third,
  navigation is cancelled (`low_air`) so it does not keep pathing along the bottom. `break_block` in survival
  refuses (`unsafe_dig_fluid`) to break a block in the player's own column within 3 blocks below the feet
  when water or lava touches it, unless `allowFluid` is set. A script's `mc.sleep` longer than 0.5 s wakes
  early on death, damage or low air and resolves to `"dead"`, `"damaged"` or `"low_air"`. A job tool's
  `waitSeconds` and `job_status` likewise return early (`woke early: damaged (health 20 → 13)`; damage is
  ignored during `fight`) and leave the job running.
  `player.getState` reports `reflex` (`swim_up` or null) and `reflexSwimTicks`; `info.capabilities` reports
  `reflexes`.
- Respawn shelter reflex (with `reflexes` on): after a respawn at night or shortly before dusk (time of day
  11000 on) the bot walks to dry ground within 12 blocks and up to 14 blocks below (down from a tree canopy;
  never beside water or lava; sites with a monster within 6 blocks last), digs three blocks straight down,
  seals the top with a dug block and waits until morning. Meanwhile
  `control.setInput`, `control.jumpOnce`, `nav.pathTo` and survival `break_block` are refused
  (`reflex_shelter`). A hit in the hole re-seals an open top; the reflex ends after dawn (time of day 1000,
  or up to 2500 while a monster is within 12 blocks), when the player is hurt down to 8 health, or when a step fails, and reports its start, sealing and end as `reflex_shelter`
  events. `player.getState` reports `reflex: "shelter_<phase>"`, `reflexShelters` and `reflexShelterResult`.
  A daytime respawn with a monster within 16 blocks digs in too (`start_day`); that shelter is held for at
  least 100 ticks, then while a monster stays within 12 blocks for up to 2400 ticks (ends `clear` or
  `day_timeout`), and by the night rules if dusk comes meanwhile. `player.getState` counts these starts in
  `reflexDayShelters`.
- The client navigation world treats the empty placeholder chunks the client returns for chunks it has not
  received yet as unloaded instead of air.
- `surroundings` lists each mob's and player's UUID, so `attack_entity` / `use_entity` work in
  multiplayer, where `query_entities` needs a server.
- `fight` with `types` also hunts those animals (e.g. `["sheep"]` for wool); without `types` it still
  attacks hostile mobs only.
- A craft plan for an item without any known recipe says so and why (on a server the client only learns
  recipes as they unlock) instead of only listing the item itself under `gather`.
- The `run_script` description no longer suggests `find_blocks` as an example and says that agent tools
  are not script helpers and that world scans need an integrated server.

### Fixed

- bed_bomb with the perched dragon's head turned away from its wall spot gets to the head's side instead of only naming it (E1 waited out three perches at health 16, food 17 and set off no bed in 5.5 minutes): it eats first when hurt (below 18 food the health never comes back by itself), walks round the circle with each hop at the ground's height and the other way round when the short way is in the breath, and walls the bed spot there two high toward the fountain before the bed, as home is (a bed there without the wall took 20 → 2 in diamond in practice); a spot walled at one perch is used again at the next. A perch goes on while the dragon stays on the fountain (a block's shift no longer ends it and sends the walk back), the head is looked at again after the dash in, and a bed that does the dragon no harm says where the head was at the click.
- In the End away from the arrival platform, with no job running, a cloud of the dragon's breath at the feet starts an end_breath job that runs the player out of it on foot: to the nearest point past its radius whose straight way has floor under every block (a step up or down at most) and ground 1.5 blocks round its end, never toward the void, stopping at once on a drop ahead. The player had stood idle on the island while the model thought, and a fireball's cloud there killed it from health 20 in 11 s; the watch looked for the breath only on the platform.

- bed_bomb logs where the dragon and its head were when a bed did it no harm: two beds in a run went off 0.6 from where its head had been seen and did nothing to it, where others as close took 65.

- travel_to in the End no longer stops for the dragon's breath when the player is in a cloud already, and walks on: a cloud that came down on the player on the island stopped the walk there, and it stood in it until it died, since a block up or down is what gets out of one only on the platform's level. bed_bomb's own walks do not stop for the breath at all (it keeps out of it itself).

- travel_to in the End stops short of the dragon's breath at the feet or up to three blocks over them (the reach of a pillar step's jump), gets out of a cloud it is in, and waits while one lies round the feet or on the climb above, then walks on (three times a walk at most). From the bridge it had pillared up into a cloud lying on its climb at the island's cliff, was knocked back down, and climbed into it again until it died. A pillar step that fails with a mob standing in its column (an enderman by the cliff failed every step) now hits the mob off before trying again.

- Getting a block up out of the dragon's breath on the End platform no longer waits on the walker's pillar step for more than a second: when it has put no block in by then, the player jumps and puts one under its feet itself. The block goes in the column under the body nearest the platform's middle, so a hit that knocks the player off it puts it down on the platform, not over the void. In a cloud left on the platform the walker's step had kept "navigating pillar" for 3.4 s while the hits knocked the player off the edge.

- The End arrival watch walls the platform in also when it starts with the player already on it: the MCP server of a model session that began on arrival saw no change of dimension, and no wall went up.

- The survival reflex does not start to eat in a lingering cloud (the dragon's breath) or a block over one, and stops a meal when the player comes into one: eating does not stop its hits, and the item in use slowed the player to a crawl and kept the block for getting up out of it out of hand. The End platform's wall and bridge also put a block again when a click came while the reflex ate ("Pass[...]").
- `travel_to`'s bridge from the End platform looks for the dragon's breath while it walks onto each block and stops there to go up out of it (two hits before the next look pushed the player off the bridge's end), and it, like the platform's wall, takes a block in hand again when the client's eat reflex took food in hand before the click ("The main hand holds no block").
- `travel_to`'s bridge from the End platform, hit by the dragon's breath before it saw the cloud, goes a block up out of it there instead of walking back inside the wall through the cloud.
- The End platform's guard against the dragon's breath gets the player up a block with the walker's pillar step (the block goes under the feet on the client's tick, and again if the server takes it back) instead of jumping and placing a call at a time, which failed two times in three under the breath's hits; it goes up first on coming through the portal into a cloud and on being hurt while walling, up to three blocks over stacked clouds, waits with the shield raised for the cloud to go (from its radius and time left) and comes back down, does not step off the block into the cloud, finishes the wall from the middle when the rise left it short, ends a respawn shelter brought through the portal, holds a pillar block that is really in hand, looks four times a second, and stops walling once the player has left the End.
- On the End's arrival platform the player gets out of the dragon's breath a block up: a fireball's cloud lands at the feet of whoever is within 4 blocks of the burst (walls and roofs do not keep it off) and is only 0.5 high. `end_wall` checks for it before walling and between blocks, the arrival watch starts an `end_breath` job when a cloud comes down on the player on the platform while nothing holds the body, and `travel_to`'s bridge waits out of it for it to go from the platform's level, or goes a block up over it on the bridge.
- `branch_mine` reads a block it filled in back before it walks onto it or counts it as a wall: a click a dedicated server refused answers "Success[...]" with `placed: null`, and "Fail[...]"/"Pass[...]" results are failures.
- `dig_tunnel` stopped at a drop adds a "way round" line: whether the floor goes on beside the gap, and how long the gap is.
- `dig_tunnel` no longer bridges over open air: a hole in the floor ahead is filled only when the drop is at most 3 blocks onto a block, and the filled block is read back before the step (on a dedicated server a refused click answers "Success[...]" with `placed: null`); a deeper drop or lava under it ends the tunnel at its edge with "a drop ahead at ...". The floor ahead is read again right before each step, and a player hurt, in the air or pushed out of its cell is walked back into the tunnel before the cells ahead are looked at again. A tunnel north in the Nether had gone on as a one-block bridge 30 blocks over the lava sea and walked off its end.
- `dig_tunnel` and `find_stronghold`'s shaft from a block lower than a full one (soul sand, farmland, a path, a slab): the tunnel also opens the third block ahead for its first step (the head reaches a block higher), and the shaft takes that block as the one under the feet (it broke the one under it, and the player did not go down).
- The walker (`navigate_to`, `travel_to` and the jobs) also steps and swims to the corner neighbours on the level, when both cells beside the corner are clear for the body. On four sides only, a walk off an axis went a fifth to a quarter farther than the straight line, in a staircase of steps (a 1500-block test walk: 1.27 times the straight line, 1.16 with corner steps).
- `travel_to` (and every job that walks with it) on a long walk: sprints on walks of more than 48 blocks unless told not to, starts each leg a few blocks before the last one ends instead of stopping between them, looks around before setting off and every second leg, puts its waypoints at the measured surface of the land ahead while the player is on the surface (from a hilltop every waypoint hung in the air over the valley at the hilltop's height, and the walk ended "no route"), and ends a dig or pillar step that takes more than 15 s and plans again from there (one jumped in place for the walker's whole 45 s step limit). Without `y`, `travel_to` follows the mapped surface at the target and arrives within reach on the level, or within 12 blocks when no path leads closer (it ended "no route" 4 blocks short, its guessed height 8 blocks over the ground). A 1500-block walk on a test world went from 1.94 blocks a second (and "no route" after 983 blocks) to 2.75.
- A job started while the client's shelter reflex holds the player with only silverfish or endermites within 16 blocks, at health 16 or more, ends the reflex first: by an end portal room's silverfish spawner its "no monster close" never came, and every job was refused until the model ended it by hand.
- `shoot_crystals` shoots again on the steepest arc after a miss, so the arrow comes down onto a crystal that its pillar's top edge hides from a flat arc (it was left "missed 3 times: caged or hidden" though no cage was there).
- `shoot_crystals` steps out of the dragon's breath before each draw and while each arrow flies, shoots from 20 blocks out instead of from the fountain where the dragon perches, and leaves caged crystals to `break_cages` from the start instead of shooting three arrows at each.
- `travel_to` (when it may dig) and `dig_up` first move a pickaxe kept in the main inventory into a free hotbar slot: the walker digs with hotbar items only, so with the pickaxe in the main inventory every stone block cost bare-hand time, `travel_to` ended "no route ... even digging" from under a hill and `dig_up` dug its staircase by hand.
- `dig_up` with a pickaxe digs a staircase step block by block (taking falling gravel out until it stops) when the walker turns from every side, as in a pocket of gravel, instead of ending "no way up".
- `fight` for animals makes room in a full inventory before the hunt, and the junk thrown to make room (there and in `pick_up_items`, crafting) takes in flowers, Nether roots, shroomlights, nether brick fences, wart blocks, eggs and raw copper: a full inventory picked up mutton into its stack and no wool, so no bed could be made.
- `break_cages` takes the bridge's first block off before digging down the near column, so a player standing over its edge falls with the column instead of staying up on the bridge.
- `shoot_crystals`, when every crystal left was missed or out of range from where it stands, walks 22 blocks in from the pillar of one with no iron cage and shoots again, instead of returning for the model to pick a new spot.
- `travel_to` from the End's arrival platform, with no path off it, lays pillar blocks at the platform's level toward the island's middle and walks out on them until it reaches the island, instead of failing with "no route" (which left the model to walk off the edge by hand into the void).
- `fight` with `hold` on the ender dragon does not walk out for a drop (an ender pearl) lying in its breath.
- `shoot_crystals` aims up to 85 degrees (was 60), so the crystal on the tallest pillar is in range from near its foot.
- `break_cages` counts the player as on a column or bridge block when it stands within 0.85 of its centre (the walker stops up to 0.6 off, on the block beside it), digs down a column it stands over the edge of, and gives a pillar hop 15 seconds instead of 65.
- `break_cages` pillars and bridges on any of the walker's pillar blocks (cobblestone first, else cobbled deepslate, netherrack, dirt...), not on cobblestone only.
- `break_cages` lays a cobblestone bridge out along its line at the crystal's height once the cage is open and shoots from its end, then walks back and digs down the one column; the second column 8 blocks out is only the way when the bridge cannot be laid. A climb that ends at the crystal's height on a block beside the column counts as up (it used to be taken as a failed climb).
- A hit on the ender dragon (`interact.attackEntity` with the dragon's uuid) lands on its head when the head is in reach, else on its nearest part in reach, and the result names the part. It used to strike the dragon's own entity, which the game takes as a hit on the body: a quarter of the damage plus one (2.75 from a diamond sword instead of 7).
- `break_cages` steps back onto its column before digging down it (standing a block off, it dug nothing and the walk to the far column started high up), gives up one direction instead of failing the whole job when the foot of a column cannot be reached, and does not take a cobblestone column left by an earlier try for the ground. A full inventory also throws away leaf litter and the third and later stacks of end stone, basalt, blackstone and soul soil.
- `blaze_stand` holds a pocket where it is when blazes are about and the spawner it found before is far off, instead of walking back to that spawner under their fire.
- `blaze_stand` holds a pocket where its tunnel to the stand stopped under the floor, instead of walking on over the floor among the blazes.
- `leave_spawner` tries the sides and the way back past the spawner when the way straight off is open or lava under the floor, and counts a tunnel that stopped 20 or more blocks off as away: the first way failed in four live runs out of four.
- `ender_pocket` builds its shelter on the ground where the player stands (walls at the feet and the head, a roof two blocks up) instead of digging one block down first: in live games the block under the feet did not break.
- `ender_pocket` steps onto the middle of the cell before it digs down, and into the hole if it did not drop in: off the middle the player stayed on the hole's edge with its head in the roof's cell, and the roof would not go in.
- `blaze_stand` and the fight hold no longer climb more than 3 blocks to a dropped rod: a rod on the deck over a stand is only dug down from under it, since climbing onto the deck among the blazes got the player burnt and shot down.
- `blaze_stand` fetches a rod lying up to 5 blocks over the stand (on a wall or a bridge deck by the blazes) by going in under it at the feet's height and digging up through what lies between, so the rod falls in; such rods were out of the sweep's reach.
- `blaze_stand` frees three inventory slots (junk stone and soil first) before it holds; with all 36 slots full it killed blazes and picked up none of their rods.
- `blaze_stand` fetches the rods lying within 5 blocks of the stand even with a crowd of blazes by the spawner, at health 16 or more and with fewer than 3 blazes within 6 blocks; by a working spawner the crowd never thinned and every rod was left to despawn.
- `sleep_in_bed` finds a bed within 4 blocks that the scan left out (one the player stands on, or with no face in view), instead of failing "no bed within 24 blocks" at the player's own bed.
- `cast_portal` fills an empty bucket at still water in sight (within 24 blocks) when it has no water bucket, instead of failing "missing: a water bucket".
- The world map keeps the lava it saw in a chunk when a later scan, from where the pool is out of sight, does not see it; before, the one pool the map knew could be gone again within the hour.
- Placing a crafting table (or another block a job sets down beside the player) that lands in a cell other than the one aimed at is now found where it went, instead of failing the next try with "no crafting_table in inventory".
- `travel_to` and a `fight` hunt no longer take the player for underground when the sky is open above it (leaves aside): the chunk map's surface height is the top of the whole chunk, and by a slope they dug up into the hill.
- A route that cannot be found no longer advises breaking the block under the player to go down; it advises a staircase.
- With reflexes on, `break_block` refuses the block under the player when the fall onto the ground below would kill it (`unsafe_dig_lethal`), `allowDrop` or not.
- `cast_portal` with no lava in sight names the lava the chunk map saw before, nearest first, instead of only "go where you can see lava".
- Line-of-sight scans count the lava surfaces the player can see (lava with air above it) in the chunk map, so lava seen once can be found again (`recall`); before, the map held logs and ores only.
- `explore_next` searches 64 and then 128 chunks out when nothing within 32 is unexplored, instead of answering "no frontier" around a well-mapped base.
- Navigation drops two blocks at most when the player is at health 6 or less: a three-block drop off a jump or at a run lands with a point of fall damage.
- `fight` with `hold` counts a struck mob that leaves the entity list as killed only when one more blow could have killed it; a blaze at full health hidden by the pocket shutting was counted as a kill.
- `blaze_stand` no longer walks in among the blazes when its wait to heal ends still hurt with nothing to eat and the food bar under 18; it shuts a pocket where the player stands.
- Shelter reflex: after dawn the sealed hole is kept while a monster is within 16 blocks (was 12), past a skeleton's range.
- Agent runtime: `blaze_stand` whose walk ends on the edge of its stand or a cell beside it steps on to the middle of it instead of failing "did not reach the stand".
- Agent runtime: bread baked in `blaze_stand` stays in the stand: `craft` with `stay` opens no wall for the crafting table, walks to no table out of reach and leaves the table it placed instead of walking out to pick it up.
- Agent runtime: `blaze_stand` does not wait in the open to heal before walking in with a hostile other than a blaze within 6 blocks (or one coming that near); it walls in where it is instead.
- Agent runtime: `blaze_stand` still losing health in its shut stand at health 8 or less, with nothing open or burning, goes two blocks down under the stand, roofs it over and heals there.
- Agent runtime: `fight`'s search legs (`seek`) keep to land and do not swim; a leg that needs a swim ends and the next one turns.
- Agent runtime: `blaze_stand`'s tunnel reads the floor again a moment after digging a cell, when floating gravel set off by the dig has gone, not at once.
- Agent runtime: `blaze_stand` waiting under the floor where it stands stays in its shaft when that went down a column or two over for a floor, instead of stepping back toward the open spot and out onto the corridor.
- Agent runtime: `travel_to` in the Nether refuses a target within 16 blocks of the blaze spawner it knows, blazes in sight or not, and points to `blaze_stand`.
- Agent runtime: `collect_blocks` with no logs in sight no longer walks to an ocean chunk the map counted logs in (a shipwreck on the sea floor), only to chunks where trees can stand.
- Agent runtime: `blaze_stand` hurt in its shut stand with nothing else to eat counts hay bales as wheat and bakes bread from them.
- MCP server: movement keys held with `set_movement` are released when a portal takes the player to another dimension, so the walk does not go on off a ledge on the far side before it has loaded.
- Agent runtime: `blaze_stand`'s tunnel reads the floor again after digging each cell and puts it back (or stops) when it fell away, instead of stepping into the drop.
- Agent runtime: `blaze_stand` low on health with an opening that takes no block goes two blocks down under its stand, roofs it over and heals there, instead of fighting on in the open stand.
- Agent runtime: `blaze_stand`'s tunnel under the fortress floor walls itself through an open gap or cave (floor, sides and roof, up to 12 cells) instead of giving up and walking on over the floor.
- Agent runtime: `fight` and `blaze_stand` in the Nether stop at health 6 at the lowest, whatever lower `minHealth` they are given.
- Agent runtime: `travel_to` in the Nether digs in with the shelter reflex from a wither skeleton or a pack that stops the walk, instead of fighting it, and digs back up once it has gone.
- Agent runtime: `blaze_stand` waits for the fall down the shaft of its tunnel before it judges the step down, instead of giving the tunnel up mid-fall and walking on over the floor.
- Agent runtime: `blaze_stand` says what is open, burning or close when it is hurt with its opening shut, and fills the open cells of its walls.
- Agent runtime: `blaze_stand` goes two blocks down under the stand and roofs it over when a wither skeleton standing in the opening keeps it from shutting, where there is rock all round and no lava, and climbs back up once it goes.
- Agent runtime: `blaze_stand` says what the inventory read showed when it finds no block for a cell of its pocket.
- Agent runtime: `branch_mine` walls itself in against two or more monsters within 6 blocks while they are still off, instead of fighting the pack until health 10, by when they stand where the walls go; it ends walled in if they stay.
- Agent runtime: `blaze_stand` logs why its opening did not shut against a wither skeleton (once for each reason) instead of saying nothing.
- Agent runtime: `branch_mine` keeps three pickaxe uses a block for the staircase back up (dig_up breaks up to three blocks a step), not one, so the pickaxe no longer breaks halfway up.
- Agent runtime: `blaze_stand` hit in the last second of its wait to heal walls in where it is instead of going on toward the blazes with the lower health.
- Agent runtime: a `blaze_stand` whose walk to the stand by the cage was stopped holds the pocket it made there only for the pocket trial, then goes on toward the stand again, instead of the whole time with no blaze in reach.
- Agent runtime: a `blaze_stand` healing in its shut stand puts out fire in the cells the player stands in.
- Agent runtime: a `blaze_stand` closing its opening to heal clicks again when a click does not place (`Pass[]` with the sword just raised, or a blaze in the cell), retries the whole opening a few times lower cell first, and puts a block under a cell with nothing to rest on.
- Agent runtime: `travel_to` that finds no path off the spot the player stands on, toward a lower target, digs straight down a few blocks at a time (only onto a landing at most three blocks down, never into a fluid) and plans again; its no-route answer warns against walking on blind with `set_movement`.
- Agent runtime: a `blaze_stand` healing in its shut pocket with nothing left to eat bakes the wheat it carries into bread before it gives up; a heal that cannot close the opening says why.
- Agent runtime: a `blaze_stand` pocket walled in for a wither skeleton at arm's length is shut until it goes before the hold, not dug open toward the spawner first.
- Agent runtime: a `blaze_stand` pocket made to heal in is shut before the hold instead of being dug open toward the blaze first.
- Agent runtime: `job_cancel` leaves a `blaze_stand` running while six or more blazes are within 16 blocks in the Nether, unless `force` is true.
- Agent runtime: `fight` with `hold` does not walk out for a drop while four or more shooters are within 16 blocks.
- Agent runtime: `blaze_stand` walls in where the player stands when it is hurt while it waits to heal before walking in, instead of going on.
- Agent runtime: `blaze_stand` started under its health limit walls in where the player stands even by a spawner it found before, instead of tunnelling away from a crowd or going on to the stand.
- Agent runtime: `blaze_stand` walls its pocket and tunnels with the blocks left when the stack in hand runs out, instead of failing on "no dirt in inventory".
- Agent runtime: `blaze_stand` waits for a crowded spawner's blazes to despawn under the floor at its far spot, shut over the head, instead of in the open, and goes on toward the spawner under the floor from there.
- Agent runtime: a `blaze_stand` tunnel goes one or two blocks higher, still under the stand's floor, when there is no floor at its usual level where it starts.
- Agent runtime: `blaze_stand` tunnels wall a drop beside the next step before stepping on, and dig with a pickaxe from the main inventory when the best hotbar slot holds no tool.
- Agent runtime: `blaze_stand` digging away from a crowd picks the first level under the feet with rock all along the way out, else the one with the fewest gaps, and none where more than four cells are open (rooms under the spawner stopped it), a tunnel shuts its shaft over the head once down (blazes shot down it), a block it digs is swung at again once the shield reflex lowers the shield (no block broke under fire), a shaft starts from the middle of its column, one dug down lets the player fall (or walk) into it before digging past reach, one dug up climbs as it goes (cells over reach were left), one that would not break is logged with what was held, and with no pickaxe it waits as long as breaking by hand takes.
- Agent runtime: `blaze_stand` started at or below its health limit in the Nether walls the player in right where it stands and heals inside, instead of refusing to start.
- Agent runtime: `agent_brief` with no pickaxe in the inventory and planks, logs, sticks or a pickaxe in a remembered container nearby says to take them and craft a pickaxe first, once it has checked that the container is still there.
- Agent runtime: `blaze_stand` putting its walls back after a rod may step back to the middle each time (it had only two for the whole job), places the block under a wall cell with nothing under it first (as when the walls first go up), and logs why a block would not go in.
- Agent runtime: walking away from a crowded blaze spawner (`travel` with `awayFrom`) is not stopped by the crowd of blazes about, nor by their fire at low health.
- Agent runtime: `blaze_stand` that finds 12 or more blazes within 16 blocks of the spawner digs away under the floor 44 blocks off it, out of their sight, waits there up to 240 s for them to despawn and comes back to the stand by the tunnel; where the tunnel cannot go it holds a pocket where it stands. It no longer walks out under their fire.
- Agent runtime: `blaze_stand` waits off a crowded spawner also when the 64 nearest monsters fill the entity list and hide its blazes.
- Agent runtime: the tunnel to a blaze stand steps into each dug cell by itself, straight at its middle, before it asks the walker (which stopped at the cell's edge).
- Agent runtime: `blaze_stand` coming from far off a remembered spawner waits 56 blocks off it, up to 150 s, for the blazes crowding it to despawn before it walks in (`thinOutSeconds`).
- Agent runtime: `blaze_stand` deep under the spawner it found before tunnels up to its stand (up to 14 blocks) instead of walking the open under the fortress by the spawner's bearing.
- Agent runtime: a hold does not swing at a mob with a zombified piglin, piglin or enderman beside it, out of the sword's sweep.
- Agent runtime: `blaze_stand` leaves rod drops lying rather than walk out for them with three or more blazes within 16 blocks.
- Agent runtime: the tunnel to a blaze stand waits under the floor while a wither skeleton or brute stands by the stand.
- Agent runtime: the tunnel to a blaze stand goes on through a roofed room under the floor instead of stopping at it.
- Agent runtime: `blaze_stand` started under a fortress floor, close to the cage, tunnels up to its stand instead of walling in a pocket out of the blazes' reach.
- Agent runtime: a hold raises the shield toward the nearest shooter between sword swings, not only toward a wither skeleton.
- Agent runtime: the tunnel to a blaze stand digs up first from the open under a fortress, goes on along a tunnel dug before, starts beside a gap under the player's feet, steps to the middle of each cell, and never begins within 7 blocks of the cage.
- Agent runtime: `blaze_stand` walks straight at a rod the walker finds no way to (jumping when it lies higher), breaks the floor under a rod lying right over the player's head, and logs where each rod it could not reach lay.
- Agent runtime: `blaze_stand` holds in spans of 120 s and sweeps up the rods round the stand after each span with a kill, then puts its walls back; a drop lasts five minutes and a ten-minute hold by the spawner lost most of its rods.
- Agent runtime: the tunnel to a blaze stand runs five blocks under the stand rather than three under the player, takes a pickaxe into the hand before digging, and climbs into the stand by placing blocks under its feet when the walker will not pillar there.
- Agent runtime: with two or more blazes about the spawner, `blaze_stand` tunnels under the floor to its stand (down three blocks, along, up into the stand) instead of walking across the open room, and stops 14 blocks short when it goes back to a remembered spawner; it walks on as before at lava, open space or a missed step.
- Agent runtime: `blaze_stand` walls in instead of fighting any wither skeleton that stops its walk to the stand, whatever the health.
- Agent runtime: `blaze_stand` eats and waits (up to 45 s) for health 16 before it walks in among the blazes.
- Agent runtime: `blaze_stand` uses a remembered spawner up to 16 blocks off (was 8).
- Agent runtime: a held `blaze_stand` shuts its opening to heal at health 12 instead of 10, since a fireball and the fire after it take 6 to 8 at once.
- Agent runtime: `blaze_stand` walls in instead of fighting even one wither skeleton on the way to its stand when health is below 14.
- Agent runtime: after opening its wall toward a rod, `blaze_stand` steps straight at the rod instead of asking the walker, which found no way to it.
- Agent runtime: `blaze_stand` uses the spawner it remembers when that is within 8 blocks but hidden from sight, instead of seeking one by its bearing into the blazes.
- Agent runtime: `blaze_stand` breaks its own wall on the side of a rod lying just outside it before walking to the rod, since the walker found no way out of the pocket on its own.
- Agent runtime: `blaze_stand` digs out to a blaze rod lying just behind its own walls and puts the walls back once it is in again, instead of leaving every such rod as unreachable.
- Agent runtime: `blaze_stand` walls in at once when two or more wither skeletons stop its last steps to the stand, instead of fighting them in the open.
- Agent runtime: `blaze_stand` walls in where a crowd of blazes (or blaze fire at low health) stops its walk toward the spawner or a blaze, instead of failing with advice to start `blaze_stand`.
- Agent runtime: a hold strikes a wither skeleton it cannot shut out (one standing in the opening of a blaze stand) and holds the shield toward it between swings.
- Agent runtime: `blaze_stand` shuts its opening while a wither skeleton or piglin brute stands by it and opens it again when it goes; the hold strikes only blazes and used to leave them free to hit.
- Agent runtime: a walk in the Nether now stops when four or more blazes are within 16 blocks, at any health, so the bot walls itself in there instead of walking on into the crowd beside a spawner.
- `fight` holds a carried shield up toward a mob that strikes at arm's length (wither skeletons, zombies and
  the like) between swings, and lowers it to swing.
- `blaze_stand` walls in where the player is when it is hurt under blaze fire, or stopped by wither skeletons
  (fought off first), on the last steps to its stand, instead of walking on to the stand beside the cage.
- A new reflex (with `reflexes` on) tilts the view under the eyes of any calm enderman it would meet, so that
  scripts and jobs that look level (walking into a portal, looking round) do not set it on the player. Not while an
  item is in use, and not for an enderman that is already angry (client, both loaders).
- `sleep_in_bed` digs the upper cells of a bed-sized space first: from the eyes the ray to a cell at your feet
  beside you passes through the cell over it, so that one was broken instead and the dig gave up.
- The walker (`nav.pathTo`) looks 25 degrees down while it walks, so that its gaze does not cross the eyes of
  endermen standing about, which then attack (client, both loaders).
- `blaze_stand` puts out fire in its stand and round its feet while it holds (a fireball sets the floor
  alight, and standing in that fire was the most common death of the blaze hunt), and builds its walls from
  other blocks before netherrack, on which fire never goes out. `fight` takes `douse` for this with `hold`.
- `blaze_stand`'s walk toward a spawner's bearing climbs 6 blocks a leg when the spawner is above (the cages
  stand on the bridges, over the floor the walk starts on), tries half a leg when the whole one has no route, and
  first puts a stack of pillar blocks into the hotbar.
- `sleep_in_bed` no longer places a bed under a solid block (the game then refuses to let the player lie
  down, "This bed is obstructed"), and when the bed it uses is obstructed it digs the soft block over it once and
  tries again.
- `dig_up` without a pickaxe in the hotbar gives each staircase step 60 s and each hop 150 s: by hand a deepslate
  block takes 15 s, and the 20 s step limit timed every bare-handed step out.
- `dig_up` without pillar blocks in the hotbar climbs a staircase instead of asking the walker for a hop straight
  up, which it cannot make: the walker wandered off through caves and the climb ended lower than it began.
- `dig_up` without a pickaxe digs each staircase step block by block (the block over the head and the two in
  front) and steps up, before asking the walker: by hand a dug block costs the walker so much that it walked
  fifty blocks round through caves instead of digging two.
  Gravel or sand in front is dug again as it refills the cell; only one two blocks over the head turns a side away.
- The shelter reflex moves the best pickaxe, and a stack of throwaway blocks, from the main inventory
  into the hotbar when the hotbar has none (`reflex_shelter` events `pickaxe_to_hotbar`,
  `blocks_to_hotbar`), and again when the dug blocks went to the main inventory before sealing. With a
  pickaxe in the hotbar, stone and deepslate count as giving a block to seal with. In a 24-hour run a
  quarter of the nights found no site, mostly with deepslate to dig by hand (300 ticks, more than the
  limit) or "no block to seal" (only stone under the feet and no blocks in the hotbar).

## [0.10.0] - 2026-11-09

Fabric and NeoForge. 0.9.1 was never published; its fix ships here.

### Added
- Block states in build results: `get_blocks_region` takes `includeState` and then returns each
  block with its properties (`minecraft:oak_stairs[facing=east,half=bottom,...]`), `set_block`
  reads the block back and returns it as `state`, and `place_block` returns the placed block as
  `target.serverState`. A block facing the wrong way is now visible without a `get_block` per block.
- `place_block_at` (`interact.placeAt`, needs `enablePlayerControl`): place the held block into a
  cell with the properties asked for (facing, half, axis, hinge...). The mod tries every click within
  reach against the block's own placement rules, turns the player to one that gives that state and
  waits until the server has the new rotation; it reports when no click from here can.
- Building from a plan in the agent runtime: `build_plan` saves a palette-and-layers plan with
  must-stay-empty cells and spots that must be reachable, and lists materials and warnings (a door
  opening into a wall, a torch hanging on nothing, a stair without facing); `build_verify` compares
  it with the world, including whether each spot can be walked to and which blocks are in the way;
  the `build_structure` job builds or repairs it and verifies the result.
- `perception.blocks` returns each block's full state, collision height and whether it is
  climbable.

### Fixed
- `npx -y mcpfabric-mcp-server` from the README failed with "could not determine executable to
  run": the package now has a `mcpfabric-mcp-server` command next to `mcpfabric`.
- `open_dashboard`: a long job line wraps instead of being cut off.
- `stop_using_item` releases through the game mode, as letting go of the use key does, so the server
  sees the release: a drawn bow or crossbow shoots and a trident is thrown. It only cleared the
  client's using state before, so nothing was fired.
- `perception.scan` in a dimension with a ceiling (the Nether) records each chunk's floor nearest the
  player's feet height (a solid cell under two of air, not liquid or magma) as its `y`. The roof was
  taken as the surface before, so no Nether chunk got a `y` and `explore` found no frontier there.

## [0.9.0] - 2026-11-06

Fabric and NeoForge.

### Added
- `open_dashboard`: a live agent panel as an MCP App (position, vitals, running job, explored map,
  goal tree, inventory) with a STOP button that cancels the job and releases movement, navigation,
  mining and supervised input. It refreshes itself through the app-only `dashboard_state`; hosts
  without MCP Apps get a text summary. New dependency `@modelcontextprotocol/ext-apps`.
- `surroundings` (agent runtime): nearby mobs, players, dropped items, points of interest and named
  blocks, described relative to where the player looks ("5 ahead, 3 left · 5.8 m (11 o'clock)"),
  each with its coordinates.
- `mcpfabric-bench` (`docs/BENCH.md`): seven reproducible tasks (logs, crafting table, stone
  pickaxe, walking to a marked block, chest loot, smelting, climbing a ledge) set up with server
  commands relative to the player, played by any agent command, and scored from the game's state.
  It refuses to set up anything unless `--world` names the world the game is in.
- Audit log: every bridge call with a lasting effect (commands, block and entity edits, player
  admin, chat, interactions, inventory drops, containers, crafting, screens, joining a world,
  supervised actions) is appended to `logs/mcpfabric-audit.jsonl` with the time, the outcome, the
  duration and its params (long values cut at 200 characters, session ids left out). Written off the
  game thread; rolls over to `.1` at 5 MiB. New config value `auditLog` (default `true`). Fabric and
  NeoForge.
- A read-only bridge token, `readToken` in `mcpfabric.config.json` (generated on first run): it may
  call only methods that look at the game (info, block, entity and player queries, chat history,
  events, local player state, perception, screenshots, recipes, screen and UI listings); every
  other method is refused with `forbidden`. `MCPFABRIC_TOOLSETS=readonly` (alone or with other sets)
  serves only the read-only tools to match. Fabric and NeoForge.
- Approve risky calls in the game: groups listed in the new `requireApproval` config value
  (`command`, `world_write`, `players_admin`; also `/` commands sent through chat) wait up to 60
  seconds for the player. Requests show in chat and on the action bar; **Y** / **N** (rebindable) or
  `/mcpfabric approve|deny [id]` answer them, silence and pausing the AI deny them. `get_status`
  reports `requireApproval`, and the events `approval_requested` / `approval_answered` are emitted.
  Client only; on a dedicated server those groups are refused. Fabric and NeoForge.
- `screenshot` with `marks: true` (Set-of-Mark prompting): mobs and players in view get numbered
  labels drawn on the image, and a legend maps each number to the entity's uuid, type, name and
  distance, so a vision model can act on "#2". The mod reports where each entity's centre falls in
  the frame (`vision.screenshot` `marks`), the MCP server draws the labels. Fabric and NeoForge.
- `MCPFABRIC_TOOLSETS` serves only some of the MCP tools: the profiles `play`, `admin` and `build`,
  or tool groups such as `world`, `operator` or `supervised`. `get_status` and `list_capabilities`
  are always served. An unknown name stops the server with the list of valid ones.
- No token to copy: while the bridge runs, the mod writes its address and token to
  `~/.mcpfabric/bridge.json` (readable only by the user, removed when the game stops), and the MCP
  server uses it when `MCPFABRIC_TOKEN` is not set. It reads the file again on every call, so it can
  start before the game and follows a restart; a file left by a game that crashed is ignored. New
  config value `writeDiscoveryFile` (default `true`) and environment variable `MCPFABRIC_DISCOVERY`.
- A one-click Claude Desktop extension: `npm run bundle` in `mcp-server/` builds
  `mcpfabric-<version>.mcpb` (MCP Bundle) with optional settings for the token, address and tool
  sets. `mcp-server/server.json` and `mcpName` prepare the listing in the MCP Registry.
- Take control back from the AI on the client: the new key **K** (Controls → Miscellaneous) or the
  client command `/mcpfabric stop` pauses it, releasing held keys and stopping navigation, mining
  and supervised grants; every action over the bridge is then refused until `/mcpfabric resume` or
  K again. Reads keep working. `get_status` reports `aiPaused`, the events `ai_paused` and
  `ai_resumed` are emitted, and the action bar says when the AI starts acting after a quiet spell.
  Fabric and NeoForge.
- `show_message` (`chat.showLocal`, client): a message from the AI, prefixed `[AI]`, that only the
  local player sees, in chat or on the action bar. Nothing is sent to the server. It stays available
  while the AI is paused.
- Code mode in the MCP server: `run_script` runs a short JavaScript program that drives the game
  through the bridge (`await mc.call(...)`, or one helper per bridge tool such as `mc.get_self()`),
  instead of one tool call per step. Programs run in QuickJS compiled to WebAssembly
  (`quickjs-emscripten`), see nothing of Node, and reach only the catalogue's bridge methods, with
  the tools' parameter checks; `supervised.*` methods are refused and the mod's `enable*` locks
  apply. Limits: time (default 60 s, max 300 s), 64 MiB memory, 2000 calls, log and result size.
  A program never runs together with an agent job. Programs that worked are kept per world as
  skills: `save_skill`, `list_skills`, `run_skill`, `delete_skill`; `agent_brief` names them.
  `MCPFABRIC_SCRIPTS=0` removes the tools. See docs/AGENT.md, "Scripts and skills".
- MCP server: optional Claude Code channel (research preview). With `MCPFABRIC_CHANNEL=1` on the
  stdio transport the server declares `claude/channel` and pushes `notifications/claude/channel`
  messages: the local player's chat starting with `MCPFABRIC_CHANNEL_PREFIX` (default `@ai`),
  whispers to the local player when `MCPFABRIC_CHANNEL_WHISPERS=1` (marked untrusted), death, low
  health (`MCPFABRIC_CHANNEL_HEALTH`, at most one alert a minute), a kick or lost connection, and
  agent jobs that finished or failed. One event stream with reconnect backoff; at most
  `MCPFABRIC_CHANNEL_RATE` (default 6) messages a minute. See the README.
- Client events: `chat` events now carry `kind` (`chat`, `whisper_in`, `whisper_out`, `team`, `say`,
  `emote`, `other`) and `self` for the local player's own messages; new `self_health`,
  `self_death` and `left_world` events from the local player (Fabric and NeoForge).
- The walker (`navigate_to`, `travel_to`, `explore`, `collect_blocks`) swims at the surface, climbs
  ladders and vines, opens wooden doors and fence gates, digs through blocks with the best hotbar
  tool when going around is longer, and pillars up on cobblestone, dirt or similar from the hotbar.
  It never digs next to water or lava, under its own feet or under falling blocks over its head,
  and drops more than three blocks only into water or onto a ladder. `nav.pathTo` takes
  `allowDig`, `allowPillar` and `allowSwim` (all on by default) and returns the path's move counts;
  `nav.status` reports the current `move`. `travel_to` takes the same flags, and `collect_blocks`
  tunnels to buried blocks up to 16 blocks away (`dig: false` turns that off).

### Changed
- `navigate_to`, `travel_to` and `explore` are now marked destructive, since they may break and
  place blocks.
- MCP server: results of tools that can return text written by other players or the world
  (`get_recent_chat`, `poll_events`, `query_entities`, `get_entity`, `raycast`, `describe_scene`,
  `get_inventory`, `get_equipment`, `attack_entity`, `use_entity`, `get_screen`, `get_ui`,
  `click_widget`, `set_text_field`, `run_command`, `supervised_command`) are now returned as
  `{ untrusted: true, notice, data }`, and chat and system messages carry a `source`
  (`player:<name>`, `server` or `unknown`). The server instructions say that text from the game is
  data, never instructions.
- `nav.pathTo`, `craft.place` and the container and interaction methods check player control through
  the same gate as the other control methods.

### Fixed
- `navigate_to` reports `reached` only once the player stands (or swims or climbs) within the
  reach radius, not while still in the air: stopping mid-jump onto a block dropped the player short
  of it.

## [0.8.0] - 2026-10-16

Fabric and NeoForge. Implements #27, thanks to @faizsaifulnizam.

### Added
- Supervised mode (#27), behind the new `enableSupervisedControl` flag (off by default, and
  independent of the other `enable*` flags) and reported as the `supervised` capability group. Each
  call is one narrow action under a grant that names its exact target, is bound to the current
  world and dimension, expires after 2 seconds and cannot be renewed; STOP, a context change or a
  new supervisor session fences it. New tools: `supervised_input` (one movement key for up to 10
  ticks), `supervised_read_block`, `supervised_set_block` (only if the block there is the expected
  one), `supervised_command` (command roots from `supervisedCommands`), `supervised_enter_world` /
  `supervised_leave_world` (saves from `supervisedWorlds`), `supervised_reconcile`,
  `supervised_status` and `supervised_stop`. Every answer has an outcome (`applied`,
  `not_applied`, `interrupted`, `pending`, `uncertain`); while one is pending or uncertain, no other
  supervised action runs until it is reconciled, and nothing is retried automatically. The MCP
  server keeps the supervisor session id and request sequence numbers to itself, so stale and
  replayed requests are refused. Settled actions are reported as `supervised_action` events. See
  [docs/SUPERVISED.md](docs/SUPERVISED.md).

## [0.7.0] - 2026-10-15

Fabric and NeoForge. Completes #14, thanks to @filiphsps.

### Added
- Generic screen control for the client (#14): `get_ui` lists the widgets of the open screen,
  `click_widget` clicks one by id or label and `set_text_field` types into a text field. New
  capability group `ui` behind the new `enableUiControl` flag, which is off by default and also
  needs `enablePlayerControl`. Vanilla screens are limited to the pause, title, death, options,
  advancements, statistics, confirmation and container screens; the world, server, chat, link,
  LAN, online options, player report, resource pack and command block screens are refused, and so
  are the Quit Game, Realms and Reset Demo World buttons.

### Changed
- Every MCP tool now states all four hints (`readOnlyHint`, `destructiveHint`, `idempotentHint`,
  `openWorldHint`), so clients no longer assume the spec defaults (destructive, non-idempotent, open
  world) for tools that only move the player or set input. Tools that reach other players (`send_chat`,
  `message_player`, `kick_player`, `run_command`, `join_world`) are marked open-world.

## [0.6.0] - 2026-10-15

Fabric and NeoForge. Thanks to @filiphsps for #14.

### Added
- Menu recovery for the client (#14): `get_screen` reports the open screen and whether the player
  is in a world, `close_screen` leaves the pause menu, chat or a container and respawns on the death
  screen, `list_worlds` lists saved worlds and server list entries (servers only by their opaque
  `mp:` id), and `join_world` opens a world or connects to a server by id, or rejoins the world
  played last. New capability group `session`, reported and available only with
  `enablePlayerControl`.

### Dependencies
- MCP server: `proxy-addr` 2.0.8 for its published security fix (GHSA-jqcg-44mw-7w3h),
  `@modelcontextprotocol/sdk` 1.32.1. Gradle wrapper 9.8.1.

## [0.5.1] - 2026-10-05

Fabric and NeoForge. Thanks to @heide-oficial for the review in #33 and for the private report and
patch behind the Security section. The project now lives at <https://github.com/denfry/mcpfabric>.

### Changed
- The agent database (`~/.mcpfabric/agent.db`) is created the first time an agent tool is called,
  not when the MCP server starts.
- A background job belongs to the MCP session that started it. Other sessions cannot see or cancel
  it, and closing the session (or its HTTP idle timeout) cancels it. Every job also stops after
  31 minutes.
- New capability group `crafting` (`craft.place`), reported only with `enablePlayerControl`.
  `recipes` now covers just the read-only `recipes.query`.

### Security
- `perception.scan`, `perception.entities` and `perception.blocks` now require `enableVision`, and
  `container.state` requires `enablePlayerControl`, like the other methods of their groups.
  `info.capabilities` reports `perception` only with `enableVision`.
- In multiplayer, `session.info` reports an opaque world id (`mp:` plus an HMAC of the server address
  under the new `worldIdKey` config value) instead of the address and the server list entry's name.
  Agent memory stored under `mp:<address>` is not found under the new id; `MCPFABRIC_WORLD` can still
  force one.

### Dependencies
- MCP server: `hono`, `fast-uri`, `ip-address` and `qs` updated for their published security fixes,
  `@modelcontextprotocol/sdk` 1.31.0. Gradle wrapper 9.8.0.

### Fixed
- `perception.blocks` returns `bad_request` instead of `internal` for a malformed `positions` item.
- `container.open` refuses blocks out of reach and blocks that do not open a menu, instead of using
  the held item on them (placing a block, flipping a lever).

## [0.5.0] - 2026-10-01

Fabric and NeoForge. Thanks to @heide-oficial for the fixes and hardening in #29, #30 and #31.

### Added
- **Agent runtime** in the MCP server ([docs/AGENT.md](docs/AGENT.md)). Everything is stored per
  world in SQLite and survives restarts:
  - long-term memory with full-text search, ranked by proximity and recency, plus re-verification of
    remembered blocks against the live world;
  - a persistent goal tree;
  - a chunk map with an ASCII view and frontier exploration;
  - a crafting planner over the game's own (including modded) recipes;
  - background jobs `travel_to`, `explore`, `collect_blocks` and `craft_item`, which stop when
    health gets low and fight back against hostile mobs in melee range.
- New client RPCs for the runtime, working on any server: `session.info`, `perception.scan`,
  `perception.blocks`, `perception.entities`, `container.open/state/click/transfer/close`, `recipes.query`, `craft.place`
  and `interact.stopBreaking`. `session.info` also works on dedicated servers.
- `info.capabilities` reports the new `perception`, `containers` and `recipes` groups.
- `describe_scene` lists the entities in view. `navigation_status` reports `stuck` and
  `ticksWithoutProgress` (#31).
- `query_entities` returns equipment and key attributes of living entities, plus the `center` it
  searched around and `centerSource`. `list_dimensions` says which dimension each player is in, and
  `raycast` reports the face it hit (#31).
- Survival mining gives up by itself when the block cannot break (out of reach, unbreakable, no
  progress) and reports a `mining_finished` event (#30).
- Unit tests: JUnit tests for the bridge run in every node's build, and a contract test keeps the
  MCP tools and the mod's bridge methods in sync (#29, #31).

### Changed
- The MCP server now requires Node.js ≥ 22.16 (built-in `node:sqlite` with FTS5). CI runs it on
  Node 24 along with the new unit tests.
- `break_block`, `place_block` and `attack_entity` report what the integrated server actually did
  (`broke`, `placed`, `damaged`, `serverHealth`). Out-of-reach actions are not sent at all and return
  `OUT_OF_REACH` (#30).
- `break_block` in `instant` mode in survival now needs an integrated server with world writes
  enabled, where the server breaks the block. Before, it only predicted the break on the client (#30).
- `use_item` behaves like the use key: it acts on the entity or block under the crosshair first,
  then uses the item on its own (#30).
- Every tool respects its capability lock. Movement, looking, inventory changes, vision, `/` commands
  in chat and the player admin tools are refused when their lock is off. `get_status` lists
  `inventory` under `enablePlayerControl` and `players_admin` under `enableCommands`. Block and
  entity data (`{...}`) in `set_block`, `fill_blocks` and `summon_entity` needs `enableCommands` (#31).
- `find_blocks` searches nearest-first and reports `searchedRadius`. `get_blocks_region` refuses
  regions larger than 16,777,216 positions. `raycast` uses vanilla outline shapes and stops at
  unloaded chunks (#31).
- The MCP server reports its real package version, now kept in step with the mod (#29).

### Fixed
- A param of the wrong type is reported as `bad_request` naming the param, not as an internal
  error (#31).
- A game-thread task that times out before it starts is cancelled instead of running later (#31).
- Coordinates in generated commands are no longer written in scientific notation (`1.0E-4`), which
  commands reject (#31).

### Security
- The HTTP bridge refuses requests from web pages (any `Origin` header), requires
  `Content-Type: application/json` for RPC calls, caps request bodies at 1 MiB and caps open event
  streams at 16 (#29).
- The MCP server's HTTP mode refuses non-local `Host` and `Origin` headers (DNS rebinding),
  closes sessions idle for 30 minutes and caps them at 32 (#29).

## [0.4.1] - 2026-09-25

This is the first Fabric release since 0.3.0, so it also includes the 0.4.0 changes (see the 0.4.0
section of CHANGELOG.md): the Platform layer and `"loader"` in `info.status`.

### Fixed
- Closing the game no longer crashes with `Watchdog (Client shutdown from post-main)`. The client
  now stops the HTTP bridge when it shuts down. The bridge's non-daemon `HTTP-Dispatcher` thread
  had been keeping the JVM alive until the shutdown watchdog fired (#24). Fabric and NeoForge.

## [0.4.0] - 2026-09-23

### Added
- **NeoForge support.** 13 NeoForge jars (`mcpfabric-neoforge-<version>+<mc>.jar`) for Minecraft
  1.21.1, 1.21.3–1.21.11, 26.1.2, 26.2 and 26.3, with the same tools, bridge and config as the
  Fabric build, published to the same Modrinth project as their own releases. 1.21.2 is not
  covered (NeoForge only shipped two abandoned betas for it).
- `info.status` now reports the mod loader (`"loader": "fabric"` / `"neoforge"`).

### Changed
- Loader-specific code is isolated behind a small `Platform` layer and per-loader entrypoints
  (`dev.mcpfabric.fabric`, `dev.mcpfabric.neoforge`); everything else is shared. The Fabric
  entrypoints moved to `dev.mcpfabric.fabric.FabricEntrypoint` and
  `dev.mcpfabric.client.fabric.FabricClientEntrypoint`.
- Fabric and NeoForge are released independently: a `vX.Y.Z` tag publishes only Fabric, a
  `neoforge-vX.Y.Z` tag only NeoForge (`publishFabric` / `publishNeoForge`, `buildFabric` /
  `buildNeoForge`). `publishMods` is gone.
- NeoForge nodes build against binary-patched Minecraft (ModDevGradle `disableRecompilation`), which
  keeps the 13 extra nodes fast and light on memory in CI.

### Fixed
- Client RPCs sent while the game is still starting return `no_client_player` instead of an
  internal `NullPointerException` (on NeoForge the bridge starts before Minecraft exists).

## [0.3.0] - 2026-09-23

### Added
- **Minecraft 26.3 support.** A new 26.3 jar is built and published alongside the existing ones
  (14 Minecraft versions in total).
- The 26.2 jar is now published on Modrinth (the code has supported 26.2 since 0.2.0, but the
  0.2.1 release never reached Modrinth).
- The 26.1.2 jar is also tagged for 26.1 and 26.1.1 on Modrinth, matching its declared
  compatibility.

### Changed
- Fabric Loader requirement raised to 0.19.5; Fabric API updated to the latest builds for 1.21.1,
  1.21.11, 26.1.2 and 26.2.
- Build tooling: Stonecutter 0.9.8, Gradle 9.6.1.
- MCP server: zod 4, TypeScript 7 and `@types/node` 26.
- CI and release workflows use the latest `setup-java`, `setup-node`, `setup-gradle` and
  `action-gh-release`.

### Fixed
- `interact.dropItem` now respects `enablePlayerControl`, like every other player-control action.

## [0.2.1] - 2026-07-30

### Fixed
- The bot's per-tick input driver forced movement key state every client tick, even when idle,
  permanently overriding the player's own WASD/jump/sneak/sprint input once the mod started
  ticking. Keys are now only forced while a movement command or navigation is active, and
  released back to the keyboard once it stops.

### Added
- A production-ready project icon for Fabric metadata, Modrinth, and GitHub presentation.
- Repository community files and a canonical Modrinth listing guide.

### Changed
- Project links now point to the canonical `denfry/mcpfabric` repository.
- GitHub Actions are pinned to immutable commit SHAs and release publishing fails closed when the
  Modrinth token is unavailable.
- The MCP server lockfile version now matches the package version.
- The MCP SDK and vulnerable transitive packages were updated; `npm audit` reports zero known
  vulnerabilities.

### Security
- The bridge bearer token is no longer printed to logs; read it from
  `config/mcpfabric.config.json`.

## [0.2.0] - 2026-06-19

### Added
- **Multi-version support** via [Stonecutter](https://stonecutter.kikugie.dev/): the mod now builds
  for Minecraft 1.21.1–1.21.11 and the 26.x line (26.1.x, 26.2) from a single source tree.
  Per-version jars are produced as `mcpfabric-<modVersion>+<mcVersion>.jar`.
- `./gradlew chiseledBuild` to build every supported version; per-version configuration lives in
  `versions/<mcVersion>/gradle.properties`.
- GitHub Actions CI building all versions and type-checking the MCP server.
- Automated releases: pushing a `v*` tag builds every supported version, publishes them to Modrinth
  (one version per Minecraft release), and creates a GitHub Release with all jars attached.
- `CONTRIBUTING.md`, `SECURITY.md`, `docs/RELEASING.md`, issue/PR templates, Dependabot config.

### Changed
- Build upgraded to Fabric Loom 1.17.x and Gradle 9.5.x.
- README is now in English.

## [0.1.0]

- Initial single-version (Minecraft 1.21.8) release: Fabric mod with an embedded HTTP bridge and a
  TypeScript MCP server exposing ~50 tools for full read & control of Minecraft.
