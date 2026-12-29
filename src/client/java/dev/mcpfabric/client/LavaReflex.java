package dev.mcpfabric.client;

import com.google.gson.JsonObject;
import dev.mcpfabric.McpFabric;
import dev.mcpfabric.client.nav.LevelNavWorld;
import dev.mcpfabric.nav.LavaEscape;
import dev.mcpfabric.nav.NavPos;
import net.minecraft.client.Minecraft;
import net.minecraft.client.Options;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.tags.FluidTags;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.material.FluidState;
import net.minecraft.world.phys.Vec3;

/**
 * Reflex (config {@code reflexes}): the player is in lava. Nothing else moved it there: the survival
 * reflex stands aside in lava, the swim reflex works in water only, and on D1 (12-29) the player sank in
 * the Nether's lava sea for 12 seconds while the model looked around. While the player is in lava this
 * reflex owns the body: it stops the navigation, the mining and the movement a command holds, holds jump
 * and swims to the nearest bank within {@link #RADIUS} blocks ({@link LavaEscape}); outside the Nether
 * it first empties a water bucket at its feet (the water puts the fire out and turns the lava around into
 * stone). Out of the lava and still burning, it puts the fire out with the bucket or walks into water
 * close by; then it takes the water it set back into the bucket when no lava touches it. Only of use in
 * shallow lava near its edge: no bank is within reach in a lava sea. Each start and end is a
 * {@code reflex_lava} event. Ticked by {@link BotController} under its lock, before every other reflex.
 */
final class LavaReflex {
	enum Mode { IDLE, ESCAPE, DOUSE, REFILL }

	/** How far (horizontally) a bank is looked for. */
	static final int RADIUS = 8;
	/** Water this close puts a fire out once out of the lava. */
	private static final int WATER_RADIUS = 4;
	private static final int ESCAPE_MAX_TICKS = 300;
	private static final int DOUSE_MAX_TICKS = 80;
	/** Ticks to wait in the poured water for the fire to go out, then to take the water back. */
	private static final int REFILL_MAX_TICKS = 30;
	/** Ticks between searches for the bank (the body moves, lava flows). */
	private static final int SEARCH_TICKS = 10;
	private static final double REACH = 4.5;

	private Mode mode = Mode.IDLE;
	private int ticks;
	private NavPos target;
	private BlockPos placedWater;
	private boolean bucketTried;
	private int heldSlot = -1;
	private boolean fwd, jump;
	private long escapes;
	private String result;

	boolean active() {
		return mode != Mode.IDLE;
	}

	String state() {
		return mode == Mode.IDLE ? null : "lava_" + mode.name().toLowerCase(java.util.Locale.ROOT);
	}

	/** Times the player fell into lava and the reflex took over, since the client started. */
	long escapes() {
		return escapes;
	}

	/** How the last run ended ("out", "doused", "refilled", "timeout", ...), or null. */
	String lastResult() {
		return result;
	}

	void cancel(Minecraft mc, LocalPlayer p) {
		if (mode != Mode.IDLE) end(mc, p, "cancelled");
	}

	/** @return true when the reflex has just taken the body (the caller stops what else drives it) */
	boolean tick(Minecraft mc, LocalPlayer p) {
		if (mc.level == null || mc.gameMode == null || p.isDeadOrDying() || p.isSpectator() || p.isPassenger()) {
			if (mode != Mode.IDLE) end(mc, p, "interrupted");
			return false;
		}
		boolean started = false;
		if (mode == Mode.IDLE) {
			if (!p.isInLava()) return false;
			begin(p);
			started = true;
		}
		ticks++;
		fwd = false;
		jump = false;
		switch (mode) {
			case ESCAPE -> tickEscape(mc, p);
			case DOUSE -> tickDouse(mc, p);
			case REFILL -> tickRefill(mc, p);
			default -> { }
		}
		return started;
	}

	/** The movement keys while it acts (the caller applies them instead of its own). */
	void applyKeys(Options o) {
		o.keyUp.setDown(fwd);
		o.keyDown.setDown(false);
		o.keyLeft.setDown(false);
		o.keyRight.setDown(false);
		o.keyShift.setDown(false);
		o.keySprint.setDown(false);
		o.keyJump.setDown(jump);
	}

	// --- in the lava ------------------------------------------------------------------------------

	private void tickEscape(Minecraft mc, LocalPlayer p) {
		if (!p.isInLava()) {
			afterLava(mc, p);
			return;
		}
		if (ticks > ESCAPE_MAX_TICKS) {
			end(mc, p, target == null ? "no_bank" : "timeout");
			return;
		}
		jump = true; // keeps the head up and climbs a bank
		if (!bucketTried && waterWorks(mc)) {
			bucketTried = true;
			if (pourWater(mc, p)) return; // the water takes the lava's place: the next tick is out of it
		}
		if (target == null || ticks % SEARCH_TICKS == 0) {
			NavPos t = LavaEscape.shore(new LevelNavWorld(mc.level, p), feet(p), RADIUS);
			if (t != null) target = t;
		}
		if (target == null) return;
		double dx = target.x() + 0.5 - p.getX();
		double dz = target.z() + 0.5 - p.getZ();
		if (dx * dx + dz * dz < 0.04) return;
		BotController.face(p, dx, dz);
		p.setXRot(0.0F);
		fwd = true;
	}

	/** Out of the lava: put a fire out, take the water back, or end. */
	private void afterLava(Minecraft mc, LocalPlayer p) {
		if (p.isOnFire() && !p.isInWater() && mc.level.dimension() != Level.NETHER) {
			mode = Mode.DOUSE;
			ticks = 0;
			tickDouse(mc, p);
			return;
		}
		if (placedWater != null) {
			mode = Mode.REFILL;
			ticks = 0;
			tickRefill(mc, p);
			return;
		}
		end(mc, p, "out");
	}

	// --- burning, out of the lava ------------------------------------------------------------------

	private void tickDouse(Minecraft mc, LocalPlayer p) {
		if (p.isInLava()) {
			mode = Mode.ESCAPE;
			ticks = 0;
			tickEscape(mc, p);
			return;
		}
		if (!p.isOnFire()) {
			if (placedWater != null) {
				mode = Mode.REFILL;
				ticks = 0;
				tickRefill(mc, p);
			} else {
				end(mc, p, "doused");
			}
			return;
		}
		if (ticks > DOUSE_MAX_TICKS) {
			end(mc, p, "still_burning");
			return;
		}
		if (p.isInWater()) return; // the fire goes out next tick
		if (!bucketTried && p.onGround()) {
			bucketTried = true;
			if (pourWater(mc, p)) return;
		}
		NavPos w = LavaEscape.water(new LevelNavWorld(mc.level, p), feet(p), WATER_RADIUS);
		if (w == null) {
			end(mc, p, "no_water");
			return;
		}
		double dx = w.x() + 0.5 - p.getX();
		double dz = w.z() + 0.5 - p.getZ();
		BotController.face(p, dx, dz);
		p.setXRot(0.0F);
		fwd = true;
		jump = p.horizontalCollision;
	}

	// --- the bucket ---------------------------------------------------------------------------------

	/** Water stays where it is poured (it boils away in the Nether). */
	private static boolean waterWorks(Minecraft mc) {
		return mc.level != null && mc.level.dimension() != Level.NETHER;
	}

	/** Empties a water bucket from the hotbar (brought there from the inventory) on the block under the feet. */
	private boolean pourWater(Minecraft mc, LocalPlayer p) {
		if (!waterWorks(mc)) return false;
		int slot = hotbarSlot(p, Items.WATER_BUCKET);
		if (slot < 0 && ShelterReflex.toHotbar(mc, p, s -> s.is(Items.WATER_BUCKET))) slot = hotbarSlot(p, Items.WATER_BUCKET);
		if (slot < 0) return false;
		hold(p, slot);
		p.setXRot(90.0F); // straight down: the bucket's ray passes through the lava to the block under it
		boolean used = mc.gameMode.useItem(p, InteractionHand.MAIN_HAND).consumesAction();
		if (used) {
			placedWater = p.blockPosition();
			McpFabric.LOGGER.info("[lava reflex] poured water at {}", placedWater.toShortString());
		}
		return used;
	}

	/** Takes the poured water back into the empty bucket, when it is still a source with no lava touching it. */
	private void tickRefill(Minecraft mc, LocalPlayer p) {
		if (p.isInLava()) {
			mode = Mode.ESCAPE;
			ticks = 0;
			tickEscape(mc, p);
			return;
		}
		BlockPos at = placedWater;
		if (at == null || ticks > REFILL_MAX_TICKS) {
			end(mc, p, p.isOnFire() ? "still_burning" : "left_water");
			return;
		}
		if (p.isOnFire()) return; // stand in the water until the fire is out
		FluidState f = mc.level.getFluidState(at);
		Vec3 centre = Vec3.atCenterOf(at);
		if (!f.is(FluidTags.WATER) || !f.isSource() || touchesLava(mc, at) || p.getEyePosition().distanceTo(centre) > REACH) {
			end(mc, p, "left_water");
			return;
		}
		int slot = hotbarSlot(p, Items.BUCKET);
		if (slot < 0) {
			end(mc, p, "left_water");
			return;
		}
		hold(p, slot);
		BotController.lookAt(p, centre);
		boolean taken = mc.gameMode.useItem(p, InteractionHand.MAIN_HAND).consumesAction();
		end(mc, p, taken ? "refilled" : "left_water");
	}

	private static boolean touchesLava(Minecraft mc, BlockPos at) {
		for (Direction d : Direction.values()) {
			if (mc.level.getFluidState(at.relative(d)).is(FluidTags.LAVA)) return true;
		}
		for (int dx = -1; dx <= 1; dx += 2) {
			for (int dz = -1; dz <= 1; dz += 2) {
				if (mc.level.getFluidState(at.offset(dx, 0, dz)).is(FluidTags.LAVA)) return true;
			}
		}
		return false;
	}

	private static int hotbarSlot(LocalPlayer p, net.minecraft.world.item.Item item) {
		for (int slot = 0; slot < 9; slot++) {
			ItemStack s = p.getInventory().getItem(slot);
			if (s.is(item)) return slot;
		}
		return -1;
	}

	private void hold(LocalPlayer p, int slot) {
		if (heldSlot < 0) heldSlot = BotController.selectedSlot(p);
		BotController.selectSlot(p, slot);
	}

	private static NavPos feet(LocalPlayer p) {
		BlockPos b = BlockPos.containing(p.getX(), p.getY() + 0.01, p.getZ());
		return new NavPos(b.getX(), b.getY(), b.getZ());
	}

	// --- bookkeeping ------------------------------------------------------------------------------

	private void begin(LocalPlayer p) {
		mode = Mode.ESCAPE;
		ticks = 0;
		target = null;
		placedWater = null;
		bucketTried = false;
		heldSlot = -1;
		escapes++;
		emit(p, "start", null);
	}

	private void end(Minecraft mc, LocalPlayer p, String why) {
		if (heldSlot >= 0) {
			BotController.selectSlot(p, heldSlot);
			heldSlot = -1;
		}
		Options o = mc.options;
		o.keyUp.setDown(false);
		o.keyJump.setDown(false);
		fwd = false;
		jump = false;
		mode = Mode.IDLE;
		result = why;
		emit(p, why, target);
		target = null;
		placedWater = null;
	}

	private static void emit(LocalPlayer p, String result, NavPos bank) {
		JsonObject d = new JsonObject();
		d.addProperty("result", result);
		d.addProperty("health", Math.round(p.getHealth() * 10.0f) / 10.0f);
		d.addProperty("onFire", p.isOnFire());
		BlockPos b = p.blockPosition();
		d.addProperty("x", b.getX());
		d.addProperty("y", b.getY());
		d.addProperty("z", b.getZ());
		if (bank != null) d.addProperty("bank", bank.x() + " " + bank.y() + " " + bank.z());
		McpFabric.events().emit("reflex_lava", d);
	}
}
