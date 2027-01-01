package dev.mcpfabric.nav;

import org.junit.jupiter.api.Test;

import java.util.HashMap;
import java.util.Map;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

class FallLandingTest {
	private static final NavCell STONE = NavCell.solid(12, false);

	/** Ground (stone) below y 60, air from y 60 up, the void (not loaded) below y 0 and beyond 40 out. */
	private static final class Grid implements NavWorld {
		final Map<Long, NavCell> cells = new HashMap<>();

		@Override
		public NavCell cell(int x, int y, int z) {
			if (Math.abs(x) > 40 || Math.abs(z) > 40 || y < 0) return NavCell.UNKNOWN;
			return cells.getOrDefault(NavPos.key(x, y, z), y < 60 ? STONE : NavCell.AIR);
		}

		Grid set(int x, int y, int z, NavCell c) {
			cells.put(NavPos.key(x, y, z), c);
			return this;
		}
	}

	@Test
	void straightDownLandsOnTheGroundUnderTheFeet() {
		// Off the top of a pillar at y 80, falling at 1 block a tick.
		FallLanding.Landing l = FallLanding.predict(new Grid(), 0.5, 80, 0.5, 0, -1.0, 0, 60);
		assertNotNull(l);
		assertEquals(new NavPos(0, 59, 0), l.ground());
		assertEquals(60.0, l.y(), 1e-9);
		assertTrue(l.ticks() >= 8 && l.ticks() <= 20, "ticks " + l.ticks());
	}

	@Test
	void aBodyThrownSidewaysLandsWhereItsFlightTakesIt() {
		// Thrown off a pillar at 0 80 0 at 1 block a tick east: it comes down several blocks east, not under the pillar.
		FallLanding.Landing l = FallLanding.predict(new Grid(), 0.5, 80, 0.5, 1.0, 0.2, 0, 80);
		assertNotNull(l);
		assertTrue(l.ground().x() >= 5, "landed at " + l.ground());
		assertEquals(59, l.ground().y());
	}

	@Test
	void aBlockOnTheWayCatchesItFirst() {
		// A cobblestone block at 0 70 0 (a bridge) under the body: it lands on it, at y 71.
		Grid g = new Grid().set(0, 70, 0, STONE);
		FallLanding.Landing l = FallLanding.predict(g, 0.5, 80, 0.5, 0, -0.5, 0, 60);
		assertEquals(new NavPos(0, 70, 0), l.ground());
		assertEquals(71.0, l.y(), 1e-9);
	}

	@Test
	void theEdgeOfTheBodyCatchesOnABlockBesideIt() {
		// The middle is over 1 0 (air down to the ground) but the body's west edge is over 0 0, a block at y 70.
		Grid g = new Grid().set(0, 70, 0, STONE);
		FallLanding.Landing l = FallLanding.predict(g, 1.2, 80, 0.5, 0, -0.5, 0, 60);
		assertEquals(new NavPos(0, 70, 0), l.ground());
	}

	@Test
	void waterOnTheWayIsALandingInWater() {
		Grid g = new Grid().set(0, 60, 0, NavCell.WATER);
		FallLanding.Landing l = FallLanding.predict(g, 0.5, 70, 0.5, 0, -0.5, 0, 60);
		assertTrue(l.water(), "in the water: " + l);
	}

	@Test
	void theVoidIsNoLanding() {
		// Off the island's edge: nothing under the flight (not loaded past 40 out, nothing below y 0).
		assertNull(FallLanding.predict(new Grid(), 39.5, 80, 0.5, 1.5, 0, 0, 100));
	}
}
