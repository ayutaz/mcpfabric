package dev.mcpfabric.nav;

import org.junit.jupiter.api.Test;

import java.util.HashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;

class LavaEscapeTest {
	private static final NavCell STONE = NavCell.solid(12, false);

	/** Stone below y 0, air from y 0 up, unless set. */
	private static final class Grid implements NavWorld {
		final Map<Long, NavCell> cells = new HashMap<>();

		@Override
		public NavCell cell(int x, int y, int z) {
			if (Math.abs(x) > 40 || Math.abs(z) > 40) return NavCell.UNKNOWN;
			return cells.getOrDefault(NavPos.key(x, y, z), y < 0 ? STONE : NavCell.AIR);
		}

		Grid fill(int x0, int y0, int z0, int x1, int y1, int z1, NavCell c) {
			for (int x = x0; x <= x1; x++) {
				for (int y = y0; y <= y1; y++) {
					for (int z = z0; z <= z1; z++) cells.put(NavPos.key(x, y, z), c);
				}
			}
			return this;
		}
	}

	private static final NavPos FEET = new NavPos(0, -1, 0);

	@Test
	void climbsOutOfAPoolOntoTheNearestBank() {
		// A pool two deep (y -2, -1) from x -1 to 3 and z -1 to 1, the ground around it at y 0: the player stands
		// in it at x 0, one block from its west bank and three from its east one.
		Grid g = new Grid().fill(-1, -2, -1, 3, -1, 1, NavCell.LAVA);
		assertEquals(new NavPos(-2, 0, 0), LavaEscape.shore(g, FEET, 8));
	}

	@Test
	void walksOutOnTheSameLevelFromALayerOfLava() {
		// A single block of lava lying on the ground (the feet in it at y 0): the cell beside it is level ground.
		Grid g = new Grid().fill(0, 0, 0, 0, 0, 0, NavCell.LAVA);
		NavPos shore = LavaEscape.shore(g, new NavPos(0, 0, 0), 8);
		assertEquals(0, shore.y(), "on the ground beside the lava: " + shore);
		assertEquals(1, Math.abs(shore.x()) + Math.abs(shore.z()), "next to it: " + shore);
	}

	@Test
	void doesNotPickABankBehindAWall() {
		// The west bank is closer but a wall two high stands between it and the lava.
		Grid g = new Grid().fill(-1, -2, -1, 3, -1, 1, NavCell.LAVA).fill(-2, 0, -3, -2, 1, 3, STONE)
				.fill(-3, -1, -3, -3, -1, 3, STONE);
		NavPos shore = LavaEscape.shore(g, FEET, 8);
		assertEquals(0, shore.x(), "over the pool's north or south side, not behind the wall: " + shore);
		assertEquals(2, Math.abs(shore.z()), "over the pool's north or south side, not behind the wall: " + shore);
	}

	@Test
	void standsOnNoMagmaFireOrLava() {
		// A ring of magma around the pool, and fire on the ground beyond the east side.
		Grid g = new Grid().fill(-1, -2, -1, 1, -1, 1, NavCell.LAVA).fill(-2, -1, -2, 2, -1, 2, NavCell.DANGER)
				.fill(-1, -2, -1, 1, -1, 1, NavCell.LAVA).fill(3, 0, -3, 3, 0, 3, NavCell.DANGER);
		NavPos shore = LavaEscape.shore(g, FEET, 8);
		assertEquals(0, shore.y());
		assertEquals(3, Math.max(Math.abs(shore.x()), Math.abs(shore.z())), "past the magma ring: " + shore);
		assertEquals(true, shore.x() != 3, "not into the fire: " + shore);
	}

	@Test
	void findsNothingInTheMiddleOfALavaSea() {
		// D1 (12-29): the Nether's lava sea, ten blocks deep and no bank within 40 blocks.
		Grid g = new Grid().fill(-40, -10, -40, 40, -1, 40, NavCell.LAVA);
		assertNull(LavaEscape.shore(g, FEET, 8));
	}

	@Test
	void findsWaterToPutOutAFire() {
		Grid g = new Grid().fill(3, -1, 1, 3, -1, 1, NavCell.WATER);
		assertEquals(new NavPos(3, -1, 1), LavaEscape.water(g, new NavPos(0, 0, 0), 4));
		assertNull(LavaEscape.water(g, new NavPos(0, 0, 0), 2));
	}
}
