package dev.mcpfabric.client;

import com.google.gson.JsonObject;
import dev.mcpfabric.McpFabric;
import net.minecraft.client.Minecraft;
import net.minecraft.client.Options;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.BlockPos;
import net.minecraft.core.component.DataComponents;
import net.minecraft.util.Mth;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.AreaEffectCloud;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.entity.monster.AbstractSkeleton;
import net.minecraft.world.entity.monster.Creeper;
import net.minecraft.world.entity.monster.EnderMan;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.entity.monster.Pillager;
import net.minecraft.world.entity.monster.ZombifiedPiglin;
import net.minecraft.world.entity.monster.piglin.AbstractPiglin;
import net.minecraft.world.entity.projectile.Projectile;
import net.minecraft.world.food.FoodProperties;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.Vec3;

/**
 * Reflex (config {@code reflexes}): keeps the player alive between model turns and inside jobs, through
 * normal player input only. Survival runs died 53 times in 55 on the surface to zombies, skeletons,
 * drowned and creepers while the model was thinking or a job had stopped "for safety"; the other reflexes
 * only hit what is in reach. In order of priority:
 * <ul>
 *   <li><b>flee</b>: a creeper that is swelling (or right next to the player), or low health with a monster
 *   close: runs away from it on the safest of eight directions (no lava, fire or deep drop ahead), sprinting,
 *   until it is far enough or the time is up;</li>
 *   <li><b>shield</b>: with a shield in the off hand, raises it toward a projectile flying at the player
 *   (arrow, fireball), a skeleton or pillager drawing at it, or a swelling creeper too close to outrun;</li>
 *   <li><b>eat</b>: hurt with room in the food bar, or hungry: eats the best food in the hotbar (moved there
 *   from the main inventory when the hotbar has none), unless a monster is in melee reach and health allows
 *   fighting first.</li>
 * </ul>
 * While it flees or shields, it owns the movement keys and the navigation waits (the path is kept); while it
 * eats, mining and the guard reflex wait. Each start and end is a {@code reflex_survival} event. Ticked by
 * {@link BotController} under its lock, after the shelter and air reflexes (it stays idle while they run).
 */
final class SurvivalReflex {
	enum Mode { IDLE, EAT, FLEE, SHIELD }

	/** Hurt down to this health with room in the food bar: eat. */
	private static final float EAT_HEALTH = 14.0f;
	/** Food bar at or below this: eat even at full health (no sprinting at 6, no healing below 18). */
	private static final int EAT_FOOD = 8;
	/** At or below this health, eat even with a monster in reach (after fleeing it if possible). */
	private static final float DESPERATE_HEALTH = 6.0f;
	private static final int EAT_MAX_TICKS = 60;
	/** A creeper this close and swelling, or {@link #CREEPER_TOUCH} close at all: flee. */
	private static final double CREEPER_FLEE = 7.0;
	private static final double CREEPER_TOUCH = 2.5;
	/** Flee from a creeper until this far. */
	private static final double CREEPER_SAFE = 9.0;
	/** Low health and a monster this close: flee. */
	private static final float FLEE_HEALTH = 6.0f;
	private static final double FLEE_ENEMY = 5.0;
	private static final double FLEE_SAFE = 12.0;
	private static final int FLEE_MAX_TICKS = 60;
	/** Projectiles within this distance heading at the player raise the shield. */
	private static final double PROJECTILE_RADIUS = 10.0;
	/** Skeletons and pillagers drawing within this distance raise the shield. */
	private static final double SHOOTER_RADIUS = 16.0;
	private static final int SHIELD_MAX_TICKS = 40;
	private static final int COOLDOWN_TICKS = 10;

	private Mode mode = Mode.IDLE;
	private int ticks;
	private int cooldown;
	private int heldSlot = -1;
	/** Started using an item this run (eating or blocking): the use key is ours to release. */
	private boolean using;
	private String reason = "";
	private Entity threat;
	/** Flee direction (unit, horizontal). */
	private double fleeX, fleeZ;
	private long eats, flees, shields;

	boolean active() {
		return mode != Mode.IDLE;
	}

	/** It owns the movement keys (flee, shield): the navigation must not steer this tick. */
	boolean ownsMovement() {
		return mode == Mode.FLEE || mode == Mode.SHIELD;
	}

	boolean eating() {
		return mode == Mode.EAT;
	}

	String state() {
		return mode == Mode.IDLE ? null : "survival_" + mode.name().toLowerCase(java.util.Locale.ROOT);
	}

	long eats() {
		return eats;
	}

	long flees() {
		return flees;
	}

	long shields() {
		return shields;
	}

	/** Stops whatever it does (another reflex took over, reflexes off, death). */
	void cancel(Minecraft mc, LocalPlayer p) {
		if (mode != Mode.IDLE) end(mc, p, "cancelled");
	}

	void tick(Minecraft mc, LocalPlayer p) {
		if (cooldown > 0) cooldown--;
		if (mc.level == null || mc.gameMode == null || p.isDeadOrDying() || p.isSpectator() || p.isSleeping()
				|| p.isInLava() || p.isPassenger() || mc.screen != null) {
			if (mode != Mode.IDLE) end(mc, p, "interrupted");
			return;
		}
		ticks++;
		switch (mode) {
			case FLEE -> tickFlee(mc, p);
			case SHIELD -> tickShield(mc, p);
			case EAT -> tickEat(mc, p);
			case IDLE -> {
				if (cooldown == 0) decide(mc, p);
			}
		}
	}

	/** Writes the movement keys while it owns them. */
	void applyKeys(Options o) {
		boolean run = mode == Mode.FLEE;
		o.keyUp.setDown(run);
		o.keyDown.setDown(false);
		o.keyLeft.setDown(false);
		o.keyRight.setDown(false);
		o.keyShift.setDown(false);
		o.keySprint.setDown(run);
		o.keyJump.setDown(run && jumpWanted);
	}

	private boolean jumpWanted;

	// --- deciding --------------------------------------------------------------------------------

	private void decide(Minecraft mc, LocalPlayer p) {
		if (p.isUsingItem()) return; // a job draws a bow or eats by itself: leave it alone
		float health = p.getHealth();
		Creeper creeper = nearestCreeper(mc.level, p);
		if (creeper != null) {
			double d = p.distanceTo(creeper);
			boolean swelling = creeper.getSwelling(1.0F) > 0.0F;
			if (swelling && d < 3.0 && hasShield(p)) {
				startShield(mc, p, creeper, "creeper_close");
				return;
			}
			if ((swelling && d < CREEPER_FLEE) || d < CREEPER_TOUCH) {
				startFlee(mc, p, creeper, "creeper");
				return;
			}
		}
		LivingEntity enemy = nearestEnemy(mc.level, p, FLEE_ENEMY);
		if (health <= FLEE_HEALTH && enemy != null && !p.isInWater()) {
			startFlee(mc, p, enemy, "low_health");
			return;
		}
		if (hasShield(p)) {
			Entity shot = incomingProjectile(mc.level, p);
			if (shot != null) {
				startShield(mc, p, shot, "projectile");
				return;
			}
			LivingEntity shooter = drawingShooter(mc.level, p);
			if (shooter != null && nearestEnemy(mc.level, p, 3.5) == null) {
				startShield(mc, p, shooter, "shooter");
				return;
			}
		}
		int food = p.getFoodData().getFoodLevel();
		boolean wantFood = food < 20 && (health <= EAT_HEALTH || food <= EAT_FOOD);
		// Not in a lingering cloud (the dragon's breath): eating does not stop its hits, and the item in use slowed the
		// player to a crawl and kept the block for getting up out of it out of hand (D1 12-30 00:26, dead on the End
		// platform with the walker's pillar step "still going" while it ate).
		if (wantFood && inCloud(mc.level, p)) return;
		if (wantFood && (nearestEnemy(mc.level, p, 3.5) == null || health <= DESPERATE_HEALTH)) {
			startEat(mc, p, health <= EAT_HEALTH ? "hurt" : "hungry");
		}
	}

	// --- eat --------------------------------------------------------------------------------------

	private void startEat(Minecraft mc, LocalPlayer p, String why) {
		int slot = foodSlot(p);
		if (slot < 0) {
			if (ShelterReflex.toHotbar(mc, p, SurvivalReflex::edible)) cooldown = 2; // swapped: eat next tick
			else cooldown = 100; // nothing to eat: do not search every tick
			return;
		}
		heldSlot = BotController.selectedSlot(p);
		BotController.selectSlot(p, slot);
		mc.gameMode.useItem(p, InteractionHand.MAIN_HAND);
		mc.options.keyUse.setDown(true);
		using = true;
		begin(p, Mode.EAT, why, null);
		eats++;
	}

	private void tickEat(Minecraft mc, LocalPlayer p) {
		// Ends when the item is used up (the client stops using it) or the time is up.
		if (ticks > 3 && !p.isUsingItem() || ticks > EAT_MAX_TICKS) {
			end(mc, p, ticks > EAT_MAX_TICKS ? "timeout" : "ate");
			return;
		}
		if (inCloud(mc.level, p)) {
			end(mc, p, "cloud");
			return;
		}
		mc.options.keyUse.setDown(true);
		Creeper creeper = nearestCreeper(mc.level, p);
		if (creeper != null && creeper.getSwelling(1.0F) > 0.0F && p.distanceTo(creeper) < CREEPER_FLEE) {
			end(mc, p, "creeper");
		}
	}

	/**
	 * In an area effect cloud, or a block over one: its box is its radius round and half a block high, and a player
	 * a block up from it is out of reach of its hits only once standing there.
	 */
	static boolean inCloud(Level level, LocalPlayer p) {
		AABB box = p.getBoundingBox().inflate(0.6, 0.0, 0.6).expandTowards(0.0, -1.0, 0.0);
		for (AreaEffectCloud c : level.getEntitiesOfClass(AreaEffectCloud.class, box.inflate(8.0, 1.0, 8.0))) {
			double r = c.getRadius() + 0.6;
			double dx = c.getX() - p.getX();
			double dz = c.getZ() - p.getZ();
			if (dx * dx + dz * dz <= r * r && c.getY() < box.maxY && c.getY() + 0.5 > box.minY) return true;
		}
		return false;
	}

	private static int foodSlot(LocalPlayer p) {
		int best = -1;
		int bestNutrition = -1;
		for (int slot = 0; slot < 9; slot++) {
			ItemStack s = p.getInventory().getItem(slot);
			if (!edible(s)) continue;
			FoodProperties f = s.get(DataComponents.FOOD);
			int n = f == null ? 0 : f.nutrition();
			if (n > bestNutrition) {
				bestNutrition = n;
				best = slot;
			}
		}
		return best;
	}

	/** Food that does no harm (no rotten flesh, spider eyes, poisonous potatoes, pufferfish, raw chicken). */
	static boolean edible(ItemStack s) {
		if (s.isEmpty() || !s.has(DataComponents.FOOD)) return false;
		return !(s.is(Items.ROTTEN_FLESH) || s.is(Items.SPIDER_EYE) || s.is(Items.POISONOUS_POTATO) || s.is(Items.PUFFERFISH)
				|| s.is(Items.CHICKEN) || s.is(Items.SUSPICIOUS_STEW) || s.is(Items.CHORUS_FRUIT));
	}

	// --- shield -----------------------------------------------------------------------------------

	private static boolean hasShield(LocalPlayer p) {
		return p.getOffhandItem().is(Items.SHIELD);
	}

	private void startShield(Minecraft mc, LocalPlayer p, Entity from, String why) {
		BotController.lookAt(p, from.getEyePosition());
		mc.gameMode.useItem(p, InteractionHand.OFF_HAND);
		mc.options.keyUse.setDown(true);
		using = true;
		begin(p, Mode.SHIELD, why, from);
		shields++;
	}

	private void tickShield(Minecraft mc, LocalPlayer p) {
		boolean still = threat != null && threat.isAlive() && !threat.isRemoved()
				&& (threat instanceof Projectile ? heading(p, threat) : threat instanceof Creeper c ? c.getSwelling(1.0F) > 0.0F && p.distanceTo(c) < 4.0
						: drawing(threat) && p.distanceTo(threat) < SHOOTER_RADIUS);
		if (!still) {
			Entity next = incomingProjectile(mc.level, p);
			if (next == null) next = drawingShooter(mc.level, p);
			threat = next;
		}
		if (threat == null || ticks > SHIELD_MAX_TICKS || nearestEnemy(mc.level, p, 2.5) != null && !(threat instanceof Creeper)) {
			end(mc, p, threat == null ? "clear" : ticks > SHIELD_MAX_TICKS ? "timeout" : "melee");
			return;
		}
		BotController.lookAt(p, threat.getEyePosition());
		mc.options.keyUse.setDown(true);
		if (!p.isUsingItem()) mc.gameMode.useItem(p, InteractionHand.OFF_HAND);
	}

	// --- flee -------------------------------------------------------------------------------------

	private void startFlee(Minecraft mc, LocalPlayer p, Entity from, String why) {
		if (!pickFleeDirection(mc.level, p, from)) {
			cooldown = COOLDOWN_TICKS; // boxed in: the guard reflex fights instead
			return;
		}
		begin(p, Mode.FLEE, why, from);
		flees++;
	}

	private void tickFlee(Minecraft mc, LocalPlayer p) {
		double safe = threat instanceof Creeper ? CREEPER_SAFE : FLEE_SAFE;
		if (threat == null || !threat.isAlive() || threat.isRemoved() || p.distanceTo(threat) > safe) {
			end(mc, p, "safe");
			return;
		}
		if (ticks > FLEE_MAX_TICKS) {
			end(mc, p, "timeout");
			return;
		}
		if (ticks % 10 == 0 || p.horizontalCollision && ticks % 4 == 0) {
			if (!pickFleeDirection(mc.level, p, threat)) {
				end(mc, p, "boxed_in");
				return;
			}
		}
		BotController.face(p, fleeX, fleeZ);
		p.setXRot(0.0F);
		jumpWanted = p.horizontalCollision || p.isInWater();
	}

	/**
	 * The best of eight horizontal directions away from {@code from}: the cells 1 and 2 blocks ahead must be
	 * passable at the feet and head, with ground at most 3 blocks down that is not lava, fire or magma.
	 */
	private boolean pickFleeDirection(Level level, LocalPlayer p, Entity from) {
		double ax = p.getX() - from.getX();
		double az = p.getZ() - from.getZ();
		double len = Math.sqrt(ax * ax + az * az);
		if (len < 1.0E-3) {
			ax = -Mth.sin(p.getYRot() * Mth.DEG_TO_RAD);
			az = Mth.cos(p.getYRot() * Mth.DEG_TO_RAD);
			len = 1.0;
		}
		ax /= len;
		az /= len;
		double bestScore = -2.0;
		double bx = 0, bz = 0;
		for (int i = 0; i < 8; i++) {
			double ang = i * Math.PI / 4.0;
			double dx = Math.cos(ang), dz = Math.sin(ang);
			double score = dx * ax + dz * az; // 1 straight away, -1 straight at it
			if (score < -0.1) continue;
			if (!safeAhead(level, p, dx, dz)) continue;
			if (score > bestScore) {
				bestScore = score;
				bx = dx;
				bz = dz;
			}
		}
		if (bestScore < -1.0) return false;
		fleeX = bx;
		fleeZ = bz;
		return true;
	}

	private static boolean safeAhead(Level level, LocalPlayer p, double dx, double dz) {
		for (int step = 1; step <= 2; step++) {
			BlockPos feet = BlockPos.containing(p.getX() + dx * step, p.getY() + 0.1, p.getZ() + dz * step);
			BlockState f = level.getBlockState(feet);
			BlockState h = level.getBlockState(feet.above());
			boolean feetOpen = f.getCollisionShape(level, feet).isEmpty();
			boolean headOpen = h.getCollisionShape(level, feet.above()).isEmpty();
			if (!headOpen) return false;
			if (!feetOpen) {
				// A one-block step up is fine (jump), if the cell above it is open.
				BlockPos up = feet.above(2);
				if (!level.getBlockState(up).getCollisionShape(level, up).isEmpty()) return false;
				continue;
			}
			if (hazard(f)) return false;
			int drop = 0;
			BlockPos below = feet.below();
			while (drop < 4 && level.getBlockState(below).getCollisionShape(level, below).isEmpty()) {
				if (hazard(level.getBlockState(below))) return false;
				below = below.below();
				drop++;
			}
			if (drop >= 4 || hazard(level.getBlockState(below))) return false;
		}
		return true;
	}

	private static boolean hazard(BlockState s) {
		return s.is(net.minecraft.world.level.block.Blocks.LAVA) || s.is(net.minecraft.world.level.block.Blocks.FIRE)
				|| s.is(net.minecraft.world.level.block.Blocks.SOUL_FIRE) || s.is(net.minecraft.world.level.block.Blocks.MAGMA_BLOCK)
				|| s.is(net.minecraft.world.level.block.Blocks.CACTUS) || s.is(net.minecraft.world.level.block.Blocks.SWEET_BERRY_BUSH)
				|| s.is(net.minecraft.world.level.block.Blocks.POWDER_SNOW);
	}

	// --- looking around -------------------------------------------------------------------------------

	private static Creeper nearestCreeper(Level level, LocalPlayer p) {
		Creeper best = null;
		double bestD = CREEPER_FLEE * CREEPER_FLEE;
		for (Creeper c : level.getEntitiesOfClass(Creeper.class, p.getBoundingBox().inflate(CREEPER_FLEE), Entity::isAlive)) {
			double d = p.distanceToSqr(c);
			if (d < bestD) {
				bestD = d;
				best = c;
			}
		}
		return best;
	}

	/** The nearest monster within {@code radius} that attacks the player (not neutral piglins or calm endermen). */
	private static LivingEntity nearestEnemy(Level level, LocalPlayer p, double radius) {
		LivingEntity best = null;
		double bestD = radius * radius;
		for (LivingEntity e : level.getEntitiesOfClass(LivingEntity.class, p.getBoundingBox().inflate(radius),
				e -> e instanceof Enemy && e.isAlive() && !(e instanceof ZombifiedPiglin) && !(e instanceof AbstractPiglin)
						&& !(e instanceof EnderMan m && !m.isCreepy()))) {
			double d = p.distanceToSqr(e);
			if (d < bestD) {
				bestD = d;
				best = e;
			}
		}
		return best;
	}

	private static Entity incomingProjectile(Level level, LocalPlayer p) {
		AABB box = p.getBoundingBox().inflate(PROJECTILE_RADIUS);
		for (Projectile e : level.getEntitiesOfClass(Projectile.class, box, e -> e.isAlive() && !e.isRemoved())) {
			if (heading(p, e)) return e;
		}
		return null;
	}

	/** Moving fast toward the player (within about 15 degrees of its eyes or body). */
	private static boolean heading(LocalPlayer p, Entity e) {
		Vec3 v = e.getDeltaMovement();
		double speed = v.length();
		if (speed < 0.3) return false; // lying in the ground, or a slow potion
		Vec3 to = p.getBoundingBox().getCenter().subtract(e.position());
		double dist = to.length();
		if (dist < 1.0E-3 || dist > PROJECTILE_RADIUS) return false;
		return v.dot(to) / (speed * dist) > 0.96;
	}

	private static LivingEntity drawingShooter(Level level, LocalPlayer p) {
		for (LivingEntity e : level.getEntitiesOfClass(LivingEntity.class, p.getBoundingBox().inflate(SHOOTER_RADIUS),
				e -> e.isAlive() && drawing(e))) {
			if (p.hasLineOfSight(e)) return e;
		}
		return null;
	}

	private static boolean drawing(Entity e) {
		return e instanceof AbstractSkeleton s && s.isUsingItem() || e instanceof Pillager pl && pl.isChargingCrossbow();
	}

	// --- bookkeeping ------------------------------------------------------------------------------

	private void begin(LocalPlayer p, Mode m, String why, Entity from) {
		mode = m;
		ticks = 0;
		reason = why;
		threat = from;
		jumpWanted = false;
		emit(p, m, "start", why);
	}

	private void end(Minecraft mc, LocalPlayer p, String result) {
		Mode was = mode;
		if (using) {
			mc.options.keyUse.setDown(false);
			if (p.isUsingItem() && mc.gameMode != null) mc.gameMode.releaseUsingItem(p);
			using = false;
		}
		if (heldSlot >= 0) {
			BotController.selectSlot(p, heldSlot);
			heldSlot = -1;
		}
		if (was == Mode.FLEE || was == Mode.SHIELD) {
			Options o = mc.options;
			o.keyUp.setDown(false);
			o.keySprint.setDown(false);
			o.keyJump.setDown(false);
		}
		mode = Mode.IDLE;
		threat = null;
		cooldown = COOLDOWN_TICKS;
		emit(p, was, result, reason);
	}

	private static void emit(LocalPlayer p, Mode m, String result, String why) {
		JsonObject d = new JsonObject();
		d.addProperty("action", m.name().toLowerCase(java.util.Locale.ROOT));
		d.addProperty("result", result);
		d.addProperty("reason", why);
		d.addProperty("health", Math.round(p.getHealth() * 10.0f) / 10.0f);
		d.addProperty("food", p.getFoodData().getFoodLevel());
		BlockPos b = p.blockPosition();
		d.addProperty("x", b.getX());
		d.addProperty("y", b.getY());
		d.addProperty("z", b.getZ());
		McpFabric.events().emit("reflex_survival", d);
	}
}
