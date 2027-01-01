package dev.mcpfabric.client;

import com.google.gson.JsonObject;
import dev.mcpfabric.McpFabric;
import dev.mcpfabric.client.nav.LevelNavWorld;
import dev.mcpfabric.nav.FallLanding;
import net.minecraft.client.Minecraft;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.BlockPos;
import net.minecraft.tags.FluidTags;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.material.FluidState;
import net.minecraft.world.phys.Vec3;

/**
 * Reflex (config {@code reflexes}): a fall that would hurt lands in water. While the player falls with a
 * water bucket on it, the landing is worked out every tick ({@link FallLanding}); once the fall there would
 * be {@link #MIN_FALL} blocks or more and the landing block's top is within reach, it looks at that top and
 * empties the bucket on it. The client places the water at once (its block prediction) and the server has it
 * before the landing's move: a landing in water takes no fall damage. Once down it takes the water back into
 * the bucket. Not in the Nether (water boils away there), not over the void. A3-dragon@E3 (2027-01-01 20:48
 * and 20:51) died twice "doomed to fall by Ender Dragon": the dragon's body threw the player off a cage's
 * pillar; a script that tried the same from TypeScript takes 40-50 ms a call against a window of about one
 * tick. Each pour and its end is a {@code reflex_fall} event. Ticked by {@link BotController} at the end of
 * the client tick, after the move, so the use packet goes out after that tick's position.
 */
final class FallReflex {
	/** A fall this long or longer is met with water (3 blocks take no damage; 5 take 2). */
	static final double MIN_FALL = 5.0;
	/** The landing block's top must be this close to the eyes (the reach is 4.5). */
	private static final double REACH = 4.3;
	/** Ticks of flight looked ahead. */
	private static final int LOOK_TICKS = 60;
	/** Ticks after the landing it may take to pick the water up again. */
	private static final int REFILL_TICKS = 40;

	private boolean poured;
	private BlockPos placedWater;
	private int downTicks;
	private int heldSlot = -1;
	private long pours;
	private String result;

	/** Times it emptied the bucket under a fall, since the client started. */
	long pours() {
		return pours;
	}

	String lastResult() {
		return result;
	}

	void cancel(LocalPlayer p) {
		restoreSlot(p);
		poured = false;
		placedWater = null;
	}

	void tick(Minecraft mc, LocalPlayer p) {
		if (mc.level == null || mc.gameMode == null || p.isDeadOrDying() || p.isSpectator() || p.isPassenger() || mc.screen != null) {
			cancel(p);
			return;
		}
		if (placedWater != null) {
			refill(mc, p);
			return;
		}
		boolean falling = !p.onGround() && !p.isInWater() && !p.isInLava() && !p.getAbilities().flying && !p.isFallFlying()
				&& p.getDeltaMovement().y < -0.2 && (double) p.fallDistance >= 1.0;
		if (!falling) {
			poured = false;
			restoreSlot(p);
			return;
		}
		if (poured || mc.level.dimension() == Level.NETHER) return;
		Vec3 v = p.getDeltaMovement();
		FallLanding.Landing l = FallLanding.predict(new LevelNavWorld(mc.level, p), p.getX(), p.getY(), p.getZ(), v.x, v.y, v.z, LOOK_TICKS);
		if (l == null || l.water()) return;
		double fall = (double) p.fallDistance + (p.getY() - l.y());
		if (fall < MIN_FALL) return;
		// The bucket to the hotbar as soon as the fall is seen (a click in the inventory), used once in reach.
		int slot = hotbarSlot(p, Items.WATER_BUCKET);
		if (slot < 0 && ShelterReflex.toHotbar(mc, p, s -> s.is(Items.WATER_BUCKET))) slot = hotbarSlot(p, Items.WATER_BUCKET);
		if (slot < 0) return;
		BlockPos ground = new BlockPos(l.ground().x(), l.ground().y(), l.ground().z());
		Vec3 top = new Vec3(ground.getX() + 0.5, ground.getY() + 1.0, ground.getZ() + 0.5);
		if (p.getEyePosition().distanceTo(top) > REACH) return;
		if (!mc.level.getBlockState(ground.above()).canBeReplaced()) return;
		if (heldSlot < 0) heldSlot = BotController.selectedSlot(p);
		BotController.selectSlot(p, slot);
		BotController.lookAt(p, top);
		boolean used = mc.gameMode.useItem(p, InteractionHand.MAIN_HAND).consumesAction();
		if (!used) return; // again next tick, nearer
		poured = true;
		pours++;
		placedWater = ground.above();
		downTicks = 0;
		McpFabric.LOGGER.info("[fall reflex] poured water at {} (a fall of {} blocks, {} tick(s) to go)", placedWater.toShortString(),
				Math.round(fall * 10) / 10.0, l.ticks());
		emit(p, "poured", fall);
	}

	/** Down (in the water or on the ground): take the water back into the empty bucket. */
	private void refill(Minecraft mc, LocalPlayer p) {
		BlockPos at = placedWater;
		boolean down = p.onGround() || p.isInWater();
		if (!down) {
			if (++downTicks > REFILL_TICKS * 3) end(p, "never_down");
			return;
		}
		if (++downTicks > REFILL_TICKS) {
			end(p, "left_water");
			return;
		}
		FluidState f = mc.level.getFluidState(at);
		Vec3 centre = Vec3.atCenterOf(at);
		if (!f.is(FluidTags.WATER) || !f.isSource()) {
			end(p, "water_gone");
			return;
		}
		if (p.getEyePosition().distanceTo(centre) > REACH) {
			end(p, "left_water");
			return;
		}
		int slot = hotbarSlot(p, Items.BUCKET);
		if (slot < 0) {
			end(p, "no_bucket");
			return;
		}
		BotController.selectSlot(p, slot);
		BotController.lookAt(p, centre);
		boolean taken = mc.gameMode.useItem(p, InteractionHand.MAIN_HAND).consumesAction();
		if (taken) end(p, "refilled");
	}

	private void end(LocalPlayer p, String why) {
		restoreSlot(p);
		result = why;
		emit(p, why, -1);
		placedWater = null;
	}

	private void restoreSlot(LocalPlayer p) {
		if (heldSlot >= 0) {
			BotController.selectSlot(p, heldSlot);
			heldSlot = -1;
		}
	}

	private static int hotbarSlot(LocalPlayer p, net.minecraft.world.item.Item item) {
		for (int slot = 0; slot < 9; slot++) {
			ItemStack s = p.getInventory().getItem(slot);
			if (s.is(item)) return slot;
		}
		return -1;
	}

	private void emit(LocalPlayer p, String what, double fall) {
		JsonObject d = new JsonObject();
		d.addProperty("result", what);
		d.addProperty("health", Math.round(p.getHealth() * 10.0f) / 10.0f);
		if (fall >= 0) d.addProperty("fall", Math.round(fall * 10) / 10.0);
		if (placedWater != null) {
			d.addProperty("x", placedWater.getX());
			d.addProperty("y", placedWater.getY());
			d.addProperty("z", placedWater.getZ());
		}
		McpFabric.events().emit("reflex_fall", d);
	}
}
