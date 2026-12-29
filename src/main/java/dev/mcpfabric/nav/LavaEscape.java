package dev.mcpfabric.nav;

/**
 * Where a player in lava swims to: the nearest cell it can stand in on solid ground (not lava, fire or
 * magma) with room for the body, about level with the lava, that it can swim to in a straight line. The
 * walking planner never enters lava, so it has no way out of it; holding jump only keeps the head up.
 * Only for shallow lava near its edge: in the Nether's lava sea no shore is within reach, and a burning
 * player in lava has a few seconds.
 */
public final class LavaEscape {
	/** Shore cells this far below the feet (sinking in the lava) to this far above (the bank) are tried. */
	static final int MIN_DY = -1;
	static final int MAX_DY = 2;

	private LavaEscape() {}

	/** @return the nearest standing cell within {@code radius} (horizontally) of the feet, or null */
	public static NavPos shore(NavWorld w, NavPos feet, int radius) {
		NavPos best = null;
		double bestScore = Double.MAX_VALUE;
		for (int dx = -radius; dx <= radius; dx++) {
			for (int dz = -radius; dz <= radius; dz++) {
				if (dx == 0 && dz == 0) continue;
				double flat = dx * dx + dz * dz;
				if (flat > (double) radius * radius || flat >= bestScore) continue;
				for (int dy = MIN_DY; dy <= MAX_DY; dy++) {
					NavPos c = feet.offset(dx, dy, dz);
					// Lower is better at the same distance (less to climb), but distance counts first.
					double score = flat + Math.abs(dy) * 0.01;
					if (score >= bestScore || !stands(w, c) || !clearLine(w, feet, c)) continue;
					best = c;
					bestScore = score;
				}
			}
		}
		return best;
	}

	/** The nearest water cell within {@code radius}, two blocks down to one up from the feet (to put out a fire), or null. */
	public static NavPos water(NavWorld w, NavPos feet, int radius) {
		NavPos best = null;
		double bestD = Double.MAX_VALUE;
		for (int dx = -radius; dx <= radius; dx++) {
			for (int dz = -radius; dz <= radius; dz++) {
				for (int dy = -2; dy <= 1; dy++) {
					NavPos c = feet.offset(dx, dy, dz);
					double d = dx * dx + dz * dz + dy * dy;
					if (d >= bestD || w.cell(c).kind() != NavCell.Kind.WATER || !clearLine(w, feet, c)) continue;
					best = c;
					bestD = d;
				}
			}
		}
		return best;
	}

	/** On solid ground, with the feet and head in air or water. */
	static boolean stands(NavWorld w, NavPos c) {
		return w.cell(c.below()).ground() && open(w.cell(c)) && open(w.cell(c.above()));
	}

	private static boolean open(NavCell c) {
		return c.kind() == NavCell.Kind.OPEN || c.kind() == NavCell.Kind.WATER;
	}

	/**
	 * Nothing solid on the straight line from the feet to the cell, at the cell's height and the height
	 * above it (the body rises to it while it swims); lava on the way is swum through.
	 */
	static boolean clearLine(NavWorld w, NavPos from, NavPos to) {
		double ax = from.x() + 0.5, az = from.z() + 0.5;
		double bx = to.x() + 0.5, bz = to.z() + 0.5;
		double len = Math.hypot(bx - ax, bz - az);
		int steps = Math.max(1, (int) Math.ceil(len * 4));
		for (int i = 1; i < steps; i++) {
			double t = (double) i / steps;
			int x = (int) Math.floor(ax + (bx - ax) * t);
			int z = (int) Math.floor(az + (bz - az) * t);
			if (x == to.x() && z == to.z()) break;
			if (x == from.x() && z == from.z()) continue;
			for (int y = Math.max(from.y(), to.y()); y <= to.y() + 1; y++) {
				NavCell c = w.cell(x, y, z);
				if (!open(c) && c.kind() != NavCell.Kind.LAVA) return false;
			}
		}
		return true;
	}
}
