package dev.mcpfabric.nav;

/**
 * Where a falling player comes down: its flight is stepped a tick at a time as the game moves a body in the
 * air with no keys held (move by the velocity, then gravity 0.08 and drag 0.98 on y, drag 0.91 on x and z),
 * and the landing is the first tick the feet cross the top of ground under any corner of the body (0.3 out
 * from its middle), or reach water. Walls in the way are not looked at. Used by the fall reflex, which
 * empties a water bucket on the landing block: a body hit by the dragon flies sideways off a pillar or a
 * bridge (a3-dragon@E3 2027-01-01 20:48 and 20:51, "doomed to fall by Ender Dragon").
 */
public final class FallLanding {
	/** Half the body's width. */
	static final double HALF = 0.3;

	private FallLanding() {}

	/**
	 * Where it lands: {@code ground} is the cell under the feet at the landing (solid, or the water the feet
	 * reach), {@code y} the height of the feet then, {@code ticks} the ticks until then (1: the next tick).
	 */
	public record Landing(NavPos ground, double y, int ticks, boolean water) {}

	/**
	 * @return the landing within {@code maxTicks} ticks, or null (the void under it, cells not loaded, or
	 *     still in the air after them)
	 */
	public static Landing predict(NavWorld w, double x, double y, double z, double vx, double vy, double vz, int maxTicks) {
		for (int t = 1; t <= maxTicks; t++) {
			double nx = x + vx, ny = y + vy, nz = z + vz;
			Landing l = crossing(w, nx, nz, y, ny, t);
			if (l == UNKNOWN) return null;
			if (l != null) return l;
			x = nx;
			y = ny;
			z = nz;
			vy = (vy - 0.08) * 0.98;
			vx *= 0.91;
			vz *= 0.91;
		}
		return null;
	}

	private static final Landing UNKNOWN = new Landing(new NavPos(0, 0, 0), 0, 0, false);

	/**
	 * The highest ground top (or water) the feet pass going down from {@code fromY} to {@code toY} over the
	 * body's corners at {@code x z}, or null; UNKNOWN when a cell on the way is not loaded.
	 */
	private static Landing crossing(NavWorld w, double x, double z, double fromY, double toY, int t) {
		if (toY >= fromY) return null;
		int top = (int) Math.floor(fromY);
		int bottom = (int) Math.floor(toY);
		for (int cy = top; cy >= bottom; cy--) {
			// The cell the feet stand in at height cy: its floor (cy) is crossed when toY <= cy <= fromY.
			for (double[] c : CORNERS) {
				int cx = (int) Math.floor(x + c[0] * HALF);
				int cz = (int) Math.floor(z + c[1] * HALF);
				NavCell in = w.cell(cx, cy, cz);
				if (in.kind() == NavCell.Kind.UNKNOWN) return UNKNOWN;
				if (in.kind() == NavCell.Kind.WATER && toY <= cy + 1) return new Landing(new NavPos(cx, cy, cz), Math.max(toY, cy), t, true);
				if (cy < toY || cy > fromY) continue;
				NavCell under = w.cell(cx, cy - 1, cz);
				if (under.kind() == NavCell.Kind.UNKNOWN) return UNKNOWN;
				if (under.ground() || under.kind() == NavCell.Kind.TALL) return new Landing(new NavPos(cx, cy - 1, cz), cy, t, false);
			}
		}
		return null;
	}

	/** The body's middle first, then its four corners. */
	private static final double[][] CORNERS = { { 0, 0 }, { -1, -1 }, { -1, 1 }, { 1, -1 }, { 1, 1 } };
}
