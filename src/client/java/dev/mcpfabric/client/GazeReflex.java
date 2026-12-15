package dev.mcpfabric.client;

import net.minecraft.client.Minecraft;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.util.Mth;
import net.minecraft.world.entity.monster.EnderMan;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.Vec3;

/**
 * Reflex (config {@code reflexes}): keeps the player's gaze off the eyes of calm endermen. An enderman turns on a
 * player whose view vector points at its eyes ({@code EnderMan.isLookingAtMe}: dot product over 1 - 0.025 / distance),
 * and in a warped forest a dozen stand about the portal. Scripts and jobs that look level (walking into a portal,
 * looking round) set that off; this tilts the view under the eyes of any calm enderman it would meet. Not while an
 * item is in use (a drawn bow aims where it must), and not for an enderman that is already angry. Ticked by
 * {@link BotController} under its lock.
 */
final class GazeReflex {
	private static final double RANGE = 64.0;
	/** Wider than the game's cone, so the tilt comes before the stare. */
	private static final double CONE = 0.1;
	/** Degrees under the enderman's eyes the view is put. */
	private static final float UNDER = 20.0F;

	private GazeReflex() {
	}

	static void tick(Minecraft mc, LocalPlayer p) {
		if (mc.level == null || p.isDeadOrDying() || p.isUsingItem()) return;
		AABB box = p.getBoundingBox().inflate(RANGE);
		for (EnderMan m : mc.level.getEntitiesOfClass(EnderMan.class, box, e -> e.isAlive() && !e.isCreepy())) {
			Vec3 to = new Vec3(m.getX() - p.getX(), m.getEyeY() - p.getEyeY(), m.getZ() - p.getZ());
			double d = to.length();
			if (d < 0.5) continue;
			if (p.getViewVector(1.0F).normalize().dot(to.normalize()) <= 1.0 - CONE / d) continue;
			float pitch = (float) -(Mth.atan2(to.y, Math.sqrt(to.x * to.x + to.z * to.z)) * (180.0 / Math.PI));
			p.setXRot(Mth.clamp(pitch + UNDER, -90.0F, 90.0F));
		}
	}
}
