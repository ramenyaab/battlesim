// Land Battle Simulator — Phase 1: Swarm Sandbox
// Red (Rome) vs Blue (Barbarians) — melee, morale, routing

const { Engine, Render, Runner, Bodies, Body, World, Events } = Matter;

// ── World dimensions ──────────────────────────────────────────────────────────
const WIDTH  = 2800;
const HEIGHT = 1400;
const UNIT_R = 10;

// ── Engine & renderer ─────────────────────────────────────────────────────────
const engine = Engine.create({ gravity: { x: 0, y: 0 } });
const world  = engine.world;

const canvas = document.getElementById('battleCanvas');
canvas.width  = window.innerWidth;
canvas.height = window.innerHeight;

const render = Render.create({
  canvas,
  engine,
  options: {
    width:      window.innerWidth,
    height:     window.innerHeight,
    wireframes: false,
    background: '#1a2a0a',
  }
});

// ── Collision categories ──────────────────────────────────────────────────────
const CAT_RED  = 0x0001;
const CAT_BLUE = 0x0002;
const CAT_WALL = 0x0004;

// ── Boundary walls ────────────────────────────────────────────────────────────
const wallOpts = {
  isStatic: true, label: 'wall',
  render: { visible: false },
  collisionFilter: { category: CAT_WALL, mask: CAT_RED | CAT_BLUE }
};
World.add(world, [
  Bodies.rectangle(WIDTH / 2, -25,       WIDTH,  50,     wallOpts),
  Bodies.rectangle(WIDTH / 2, HEIGHT+25, WIDTH,  50,     wallOpts),
  Bodies.rectangle(-25,       HEIGHT/2,  50,     HEIGHT, wallOpts),
  Bodies.rectangle(WIDTH+25,  HEIGHT/2,  50,     HEIGHT, wallOpts),
]);

// ── Global state ──────────────────────────────────────────────────────────────
// `units` contains every combat entity (alive or dead) for both teams.
// Most systems (rendering, AI, morale) derive state from this single source.
let units = [];
// Set once one side is declared victor; freezes simulation updates.
let winner = null;
// Millisecond timestamp for round duration display/stat recording.
let roundStartTime = 0;
// Guard so we only write round stats one time when a winner appears.
let statLogged = false;
// Toggle that pauses simulation stepping while keeping rendering active.
let isPaused = false;
// Unit count per side (changed from settings overlay).
let UNIT_COUNT = 80;

// Team-wide morale (shared per side — entire army routes together)
let teamMorale    = { red: 100, blue: 100 };
let moraleModifier = { red: 0, blue: 0 };  // persistent bonus/malus (e.g. leader death)
let teamLeaders   = { red: null, blue: null };
let teamCentroids = { red: { x: 400, y: HEIGHT/2 }, blue: { x: WIDTH-400, y: HEIGHT/2 } };
let teamSpreads   = { red: HEIGHT * 0.3, blue: HEIGHT * 0.3 }; // max Y deviation from centroid
// Current formation keyword actually used for this round.
let teamFormations = { red: 'line', blue: 'line' };
// User-selected formation preference ("random" or explicit shape).
let formationSelection = { red: 'random', blue: 'random' };
// Last issued command metadata per team for AI + UI + command effects.
let teamCommands = {
  red:  { type: 'HOLD_LINE', label: 'Hold Line', reason: 'steadying the line', affected: 0, until: 0, issuedAt: 0, flankSide: 0 },
  blue: { type: 'HOLD_LINE', label: 'Hold Line', reason: 'steadying the line', affected: 0, until: 0, issuedAt: 0, flankSide: 0 }
};
let teamCommanderState = {
  red:  { lastEvalTick: -9999, lastSwitchTick: -9999, shoutFatigue: 0, evalJitter: 0 },
  blue: { lastEvalTick: -9999, lastSwitchTick: -9999, shoutFatigue: 0, evalJitter: 0 }
};
// Per-team high-level battle phase, used to shift behavior from line warfare
// into fragmented pocket fighting once structure is gone.
let teamBattleState = {
  red:  { phase: 'approach', lineBrokenTicks: 0 },
  blue: { phase: 'approach', lineBrokenTicks: 0 }
};
// Tracks how long a side has been effectively combat-collapsed (for winner logic).
let teamCollapseTicks = { red: 0, blue: 0 };
// Monotonic simulation tick counter (60 ticks ~= 1 second at 1x speed).
let battleTick = 0;
// Per-team smoothed signals (EMA) to reduce frame-to-frame jitter in AI decisions
let teamSignals = {
  red:  { integrity: 80, moraleGap: 0, enemyMorale: 100, centerThreat: 0, leftThreat: 0, rightThreat: 0, integrityStableTicks: 0 },
  blue: { integrity: 80, moraleGap: 0, enemyMorale: 100, centerThreat: 0, leftThreat: 0, rightThreat: 0, integrityStableTicks: 0 }
};
// Debug overlay toggle (slot lines, target lines, command radii, etc).
let DEBUG_VISUALS = true;
// Test mode: compare commanded team vs. simple blob team
let testModeEnabled = false;

// ── Battle Telemetry / Analytics ──────────────────────────────────────────────
// Comprehensive per-frame metrics to diagnose tactical vs statistical problems
let battleStats = {
  red: {
    // Connectivity: how clustered is the army? (0=scattered, 1=tight)
    cohesion: 0,
    // Number of separate combat groups detected
    fragmentCount: 0,
    // % of units actively in melee combat (vs idle/running)
    engagementRatio: 0,
    // Average distance from centroid (smaller = tighter)
    spreadDeviation: 0,
    // % of units that have line of sight to squad leader
    leaderVisionRatio: 0,
    // % of units exposed to flank (more enemies on side than front)
    flankExposure: 0,
    // Count of isolated units (no allies within close range)
    isolatedCount: 0,
    // Average enemies per unit within melee range
    combatDensity: 0,
    // Cumulative HP damage dealt this tick
    damageDealt: 0,
    // Cumulative HP damage taken this tick
    damageTaken: 0,
    // Running average of historical damage differential
    damageBalance: 0,  // positive = winning, negative = losing
  },
  blue: {
    cohesion: 0, fragmentCount: 0, engagementRatio: 0, spreadDeviation: 0,
    leaderVisionRatio: 0, flankExposure: 0, isolatedCount: 0, combatDensity: 0,
    damageDealt: 0, damageTaken: 0, damageBalance: 0
  }
};
// Rolling history for damage differential (EMA smoothing)
let damageHistory = { red: 0, blue: 0 };
let testModeBlobTeam = 'blue';  // Which team acts as a simple blob (no commands/formations)
let testModeCommandTeam = 'red'; // Which team uses full command system
// Body id of currently selected unit for inspector panel/highlight.
let selectedUnitId = null;
// Index into SIM_SPEEDS; controls simulation catch-up multiplier.
let simSpeedIndex = 2;
const SIM_SPEEDS = [0.25, 0.5, 1, 1.5, 2, 3];

// Convenience accessor used by simulation stepping + HUD display.
function getSimSpeed() {
  return SIM_SPEEDS[simSpeedIndex];
}

// Formation templates:
// - xMul/yMul control horizontal/vertical spread
// - curve bows lines inward/outward (crescent behavior)
// - wedge pushes edge rows further forward/backward
const FORMATIONS = {
  line:     { name: 'Line',     xMul: 1.28, yMul: 1.22, curve: 0.00, wedge: 0.00 },
  block:    { name: 'Block',    xMul: 0.70, yMul: 0.72, curve: 0.00, wedge: 0.00 },
  wedge:    { name: 'Wedge',    xMul: 1.00, yMul: 0.88, curve: 0.00, wedge: 1.12 },
  crescent: { name: 'Crescent', xMul: 1.08, yMul: 1.30, curve: -1.08, wedge: 0.00 },
};

// Command behavior presets consumed in three places:
// 1) commander feasibility/priority filtering
// 2) per-unit movement/combat multipliers when in command range
// 3) HUD/shout labels
const COMMAND_DEFS = {
  NONE:               { label: 'Leader Down',         morale: 0,  speed: 1.00, flank: 0.00,  charge: 1.00, forward: 1.00, pullToLeader: 0.00, pushReserve: 0.00, closeGap: 1.00, withdraw: 0.00, minTroops: 0, priority: 0, steeringMode: 'default', debugColor: '#666' },
  HOLD_LINE:          { label: 'Hold Line',           morale: 16, speed: 1.00, flank: -0.05, charge: 1.00, forward: 1.00, pullToLeader: 0.00, pushReserve: 0.00, closeGap: 1.00, withdraw: 0.00, minTroops: 8, priority: 56, steeringMode: 'holdSlots', debugColor: '#0a4' },
  PRESS_ADVANCE:      { label: 'Press Advance',       morale: 8,  speed: 1.00, flank: 0.00,  charge: 1.00, forward: 1.00, pullToLeader: 0.00, pushReserve: 0.00, closeGap: 1.00, withdraw: 0.00, minTroops: 8, priority: 45, steeringMode: 'pushForward', debugColor: '#aa0' },
  EXTEND_FLANKS:      { label: 'Extend Flanks',       morale: 4,  speed: 1.00, flank: 0.08,  charge: 1.00, forward: 1.00, pullToLeader: 0.00, pushReserve: 0.00, closeGap: 1.00, withdraw: 0.00, minTroops: 12, priority: 20, steeringMode: 'flankWrap', debugColor: '#a60' },
  RALLY_ON_ME:        { label: 'Rally On Me',         morale: 28, speed: 1.00, flank: -0.05, charge: 1.00, forward: 1.00, pullToLeader: 0.15, pushReserve: 0.00, closeGap: 1.00, withdraw: 0.00, minTroops: 8, priority: 62, steeringMode: 'pullToLeader', debugColor: '#44a' },
  COMMIT_RESERVE:     { label: 'Commit Reserve',      morale: 6,  speed: 1.00, flank: 0.00, charge: 1.00, forward: 1.00, pullToLeader: 0.00, pushReserve: 0.20, closeGap: 1.00, withdraw: 0.00, minTroops: 12, priority: 52, steeringMode: 'pushReserves', debugColor: '#a04' },
  REFUSE_FLANK:       { label: 'Refuse Flank',        morale: 12, speed: 1.00, flank: -0.18, charge: 1.00, forward: 1.00, pullToLeader: 0.08, pushReserve: 0.00, closeGap: 1.00, withdraw: 0.00, minTroops: 12, priority: 70, steeringMode: 'refuseFlank', debugColor: '#0aa' },
  ALL_OUT_ATTACK:     { label: 'All-Out Attack',      morale: 14, speed: 1.00, flank: 0.05, charge: 1.00, forward: 1.00, pullToLeader: 0.00, pushReserve: 0.10, closeGap: 1.00, withdraw: 0.00, minTroops: 8, priority: 38, steeringMode: 'chargeEnemy', debugColor: '#a00' },
  FIGHTING_WITHDRAWAL:{ label: 'Fighting Withdrawal', morale: 14, speed: 1.00, flank: -0.30, charge: 1.00, forward: 1.00, pullToLeader: 0.10, pushReserve: 0.00, closeGap: 1.00, withdraw: 0.00, minTroops: 12, priority: 40, steeringMode: 'pullBack', debugColor: '#808' },
  CONVERGE_ON_CONTACT:{ label: 'Converge On Contact', morale: 11, speed: 1.00, flank: -0.05, charge: 1.00, forward: 1.00, pullToLeader: 0.15, pushReserve: 0.05, closeGap: 1.00, withdraw: 0.00, minTroops: 8, priority: 64, steeringMode: 'pullToContact', debugColor: '#4a4' },
  CRUSH_POCKET:       { label: 'Crush Pocket',        morale: 10, speed: 1.00, flank: 0.08,  charge: 1.00, forward: 1.00, pullToLeader: 0.00, pushReserve: 0.08, closeGap: 1.00, withdraw: 0.00, minTroops: 8, priority: 66, steeringMode: 'chargeEnemy', debugColor: '#c00' },
  STABILIZE_CORE:     { label: 'Stabilize Core',      morale: 22, speed: 1.00, flank: -0.10, charge: 1.00, forward: 1.00, pullToLeader: 0.15, pushReserve: 0.00, closeGap: 1.00, withdraw: 0.00, minTroops: 8, priority: 58, steeringMode: 'pullToLeader', debugColor: '#44a' },
  PURSUE:             { label: 'Pursue',              morale: 12, speed: 1.00, flank: 0.08,  charge: 1.00, forward: 1.00, pullToLeader: 0.00, pushReserve: 0.05, closeGap: 1.00, withdraw: 0.00, minTroops: 8, priority: 54, steeringMode: 'chargeEnemy', debugColor: '#f44' },
};

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function lerp(current, target, alpha) {
  return current + (target - current) * alpha;
}

// Centralized team forward direction helper.
// Red advances to the right (+x), blue advances to the left (-x).
// Keeping this in one place avoids subtle sign mistakes in movement logic.
function getTeamAttackDir(team) {
  return team === 'red' ? 1 : -1;
}

function getLineUnits(team) {
  // Prefer non-routed frontline if available; otherwise include all alive.
  // This keeps line calculations meaningful during partial routs.
  const active = units.filter(u => u.team === team && u.alive && u.state !== 'FLEEING');
  return active.length ? active : units.filter(u => u.team === team && u.alive);
}

// Approximate half-width of a team's line from formation offsets.
function getFormationEdge(team) {
  const lineUnits = getLineUnits(team);
  return lineUnits.reduce((m, u) => Math.max(m, Math.abs(u.formationY || 0)), UNIT_R * 2);
}

// Furthest forward formation offset for role classification.
function getFormationFront(team) {
  const alive = getLineUnits(team);
  const dir = getTeamAttackDir(team);
  return alive.reduce((m, u) => Math.max(m, dir * (u.formationX || 0)), UNIT_R * 2);
}

// Returns active command tuning blob for a team (or neutral NONE values).
function getCommandEffects(team) {
  return COMMAND_DEFS[teamCommands[team].type] || COMMAND_DEFS.NONE;
}

// Returns living leader reference if present, else null.
function getCommandLeader(team) {
  const leader = teamLeaders[team];
  return leader && leader.alive ? leader : null;
}

// True if a unit is currently inside its team's live command aura.
function isCommandActiveForUnit(unit) {
  const leader = getCommandLeader(unit.team);
  if (!leader) return false;
  const cmd = teamCommands[unit.team];
  if (!cmd || cmd.type === 'NONE' || cmd.until <= battleTick) return false;
  return Math.hypot(
    unit.body.position.x - leader.body.position.x,
    unit.body.position.y - leader.body.position.y
  ) <= TUNE.commandRadius;
}

// Collects command-eligible troops (alive, not fleeing, inside leader radius).
function getUnitsInCommandRadius(team) {
  const leader = getCommandLeader(team);
  if (!leader) return [];
  return units.filter(u =>
    u.team === team &&
    u.alive &&
    u.state !== 'FLEEING' &&
    Math.hypot(u.body.position.x - leader.body.position.x, u.body.position.y - leader.body.position.y) <= TUNE.commandRadius
  );
}

function getClusterStats(group) {
  // Lightweight connected-components over nearby units.
  // Used by commander AI to recognize when the original line has dissolved
  // into multiple local fights ("pockets"/clusters).
  if (!group.length) return { clusters: 0, largest: 0, isolated: 0 };
  const threshold = TUNE.clusterLinkDist;
  const seen = new Set();
  const members = group.map(u => u.body.position);
  let clusters = 0;
  let largest = 0;
  let isolated = 0;
  for (let i = 0; i < group.length; i++) {
    if (seen.has(i)) continue;
    clusters++;
    let size = 0;
    const stack = [i];
    seen.add(i);
    while (stack.length) {
      const idx = stack.pop();
      size++;
      const p = members[idx];
      for (let j = 0; j < group.length; j++) {
        if (seen.has(j)) continue;
        const q = members[j];
        if (Math.hypot(p.x - q.x, p.y - q.y) <= threshold) {
          seen.add(j);
          stack.push(j);
        }
      }
    }
    if (size === 1) isolated++;
    largest = Math.max(largest, size);
  }
  return { clusters, largest, isolated };
}

function getTeamCommandContext(team) {
  // Build one "battlefield snapshot" for command scoring.
  // This combines classic line-war metrics with fragmented-fight metrics.
  const enemy = team === 'red' ? 'blue' : 'red';
  const leader = getCommandLeader(team);
  const troops = getUnitsInCommandRadius(team);
  const enemies = units.filter(u =>
    u.team === enemy &&
    u.alive &&
    u.state !== 'FLEEING' &&
    leader &&
    Math.hypot(u.body.position.x - leader.body.position.x, u.body.position.y - leader.body.position.y) <= TUNE.commandRadius + 110
  );
  const integrity = getLineIntegrity(team);
  const moraleGap = teamMorale[team] - teamMorale[enemy];
  const avgStamina = troops.length ? troops.reduce((s, u) => s + u.stamina, 0) / troops.length : 0;
  const avgShock = troops.length ? troops.reduce((s, u) => s + u.localShock, 0) / troops.length : 0;
  const reserveCount = troops.filter(u => u.state !== 'MELEE' && u.rankIndex > 0).length;
  const falteringCount = troops.filter(u => (teamMorale[team] + moraleModifier[team] + u.localShock) < TUNE.fleeAt + 10).length;
  const frontEdge = getFormationEdge(team) * 0.68;
  const leftThreat = enemies.filter(u => (u.body.position.y - teamCentroids[team].y) < -frontEdge).length;
  const rightThreat = enemies.filter(u => (u.body.position.y - teamCentroids[team].y) > frontEdge).length;
  const centerThreat = enemies.filter(u => Math.abs(u.body.position.y - teamCentroids[team].y) < frontEdge * 0.66).length;
  const dir = getTeamAttackDir(team);
  const breakthroughs = enemies.filter(u => dir * (u.body.position.x - teamCentroids[team].x) > 70).length;
  const ownAhead = troops.filter(u => dir * (u.body.position.x - teamCentroids[team].x) > 40).length;
  const overextended = Math.max(0, ownAhead - reserveCount);
  const enemyMorale = teamMorale[enemy] + moraleModifier[enemy];
  const enemyRouted = units.filter(u => u.team === enemy && u.alive && u.state === 'FLEEING').length;
  const ownRouted = units.filter(u => u.team === team && u.alive && u.state === 'FLEEING').length;
  const numericalEdge = troops.length - enemies.length;
  const engagedTroops = troops.filter(u => u.state === 'MELEE' || u.state === 'CHARGE').length;
  const contactRatio = troops.length ? engagedTroops / troops.length : 0;
  const nearestEnemyToLeader = (leader && enemies.length)
    ? enemies.reduce((m, u) => Math.min(m, Math.hypot(u.body.position.x - leader.body.position.x, u.body.position.y - leader.body.position.y)), Infinity)
    : Infinity;
  const hasMeaningfulContact = contactRatio >= TUNE.commandContactRatio || nearestEnemyToLeader < TUNE.commandContactDist;
  const ownClusters = getClusterStats(troops);
  const enemyClusters = getClusterStats(enemies);
  const phase = teamBattleState[team]?.phase || 'approach';
  const lineBroken = phase === 'fragmented';
  const affected = troops.length;
  return {
    team, enemy, leader, troops, enemies, integrity, moraleGap, avgStamina, avgShock,
    reserveCount, falteringCount, leftThreat, rightThreat, centerThreat, breakthroughs,
    overextended, enemyMorale, enemyRouted, ownRouted, numericalEdge, engagedTroops,
    contactRatio, nearestEnemyToLeader, hasMeaningfulContact, ownClusters, enemyClusters,
    phase, lineBroken, affected
  };
}

function chooseTeamCommand(team) {
  // Command selection pipeline:
  // 1) generate candidates from current battlefield signals,
  // 2) filter by feasibility (affected troops in radius),
  // 3) apply anti-mirroring and anti-spam gates,
  // 4) only switch when expected tactical gain is meaningful.
  const ctx = getTeamCommandContext(team);
  const enemyTeam = team === 'red' ? 'blue' : 'red';
  const enemyCmd = teamCommands[enemyTeam];
  const current = teamCommands[team];
  const commanderState = teamCommanderState[team];
  if (!ctx.leader) {
    return { type: 'NONE', reason: 'leader down', affected: 0, flankSide: 0, score: 999 };
  }
  if (ctx.affected < 8) return null;

  // EMERGENCY: Leader is critically wounded — force protective formation
  const leaderHealthPercent = ctx.leader.health / ctx.leader.maxHP;
  if (leaderHealthPercent < 0.25 && ctx.affected >= 5) {
    console.log(`[${team}:${battleTick}] EMERGENCY: Leader at ${(leaderHealthPercent*100).toFixed(0)}% HP — forcing protective rally!`);
    return {
      type: 'RALLY_ON_ME',
      reason: 'leader critically wounded',
      affected: ctx.affected,
      flankSide: 0,
      score: 200  // Overwhelming priority for leader protection
    };
  }

  const candidates = [];
  const flankSide = ctx.leftThreat > ctx.rightThreat ? -1 : 1;
  const majorThreat = Math.max(ctx.leftThreat, ctx.rightThreat);
  const preContact = !ctx.hasMeaningfulContact && ctx.phase === 'approach';

  if (
    ctx.falteringCount >= Math.max(3, Math.floor(ctx.affected * 0.3))
    || ctx.integrity < 48
    || ctx.ownRouted >= Math.max(2, Math.floor(ctx.affected * 0.22))
  ) {
    const rallyScore = 72 + ctx.falteringCount * 3.2 + ctx.ownRouted * 4.5 + (52 - ctx.integrity)
      - (ctx.moraleGap > 5 ? 14 : 0)
      - (ctx.enemyRouted > 0 ? 8 : 0);
    candidates.push({
      type: 'RALLY_ON_ME',
      reason: 'morale faltering nearby',
      affected: ctx.affected,
      flankSide: 0,
      score: rallyScore
    });
  }
  if (!preContact && majorThreat >= 4 && ctx.integrity < 68) {
    candidates.push({ type: 'REFUSE_FLANK', reason: `${flankSide < 0 ? 'left' : 'right'} wing threatened`, affected: ctx.affected, flankSide, score: 62 + majorThreat * 4 + (68 - ctx.integrity) * 0.7 });
  }
  if (
    !preContact &&
    ctx.phase !== 'approach' &&
    ctx.engagedTroops >= Math.max(2, Math.floor(ctx.affected * 0.08)) &&
    (ctx.breakthroughs >= 3 || (ctx.integrity < 60 && ctx.reserveCount >= 3))
  ) {
    candidates.push({ type: 'COMMIT_RESERVE', reason: 'breach forming', affected: ctx.affected, flankSide: 0, score: 64 + ctx.reserveCount * 3 + ctx.breakthroughs * 6 });
  }
  if (!ctx.lineBroken && !preContact && ctx.integrity < 70 && ctx.centerThreat >= Math.max(2, ctx.affected * 0.18)) {
    candidates.push({ type: 'HOLD_LINE', reason: 'center wavering', affected: ctx.affected, flankSide: 0, score: 60 + ctx.centerThreat * 3.5 + (74 - ctx.integrity) * 0.8 });
  }
  if (ctx.integrity > 56 && ctx.avgStamina > 24 && ctx.centerThreat <= ctx.affected * 0.76 && ctx.numericalEdge >= -2) {
    candidates.push({
      type: 'PRESS_ADVANCE',
      reason: 'enemy center softening',
      affected: ctx.affected,
      flankSide: 0,
      score: 76 + Math.max(0, ctx.moraleGap) * 2.8 + (ctx.integrity - 56) * 0.9 + ctx.enemyRouted * 6 - ctx.falteringCount * 2 + (majorThreat <= 2 ? 8 : 0)
    });
  }
  if (ctx.integrity > 55 && ctx.avgStamina > 26 && (ctx.enemyRouted >= 1 || ctx.moraleGap >= 8) && ctx.falteringCount <= Math.max(2, Math.floor(ctx.affected * 0.2))) {
    candidates.push({
      type: 'PRESS_ADVANCE',
      reason: 'enemy recoiling',
      affected: ctx.affected,
      flankSide: 0,
      score: 92 + ctx.enemyRouted * 6 + Math.max(0, ctx.moraleGap - 6) * 1.5
    });
  }
  if (!ctx.lineBroken && ctx.integrity > 70 && ctx.avgStamina > 42 && ctx.centerThreat < ctx.affected * 0.55 && majorThreat <= 2) {
    candidates.push({ type: 'EXTEND_FLANKS', reason: 'enemy wing exposed', affected: ctx.affected, flankSide, score: 52 + (ctx.integrity - 70) * 0.5 + ctx.reserveCount * 2 });
  }
  if (
    (ctx.enemyMorale < TUNE.fleeAt + 10 || ctx.enemyRouted >= Math.max(2, Math.floor(ctx.affected * 0.18)))
    && ctx.integrity > 54
    && ctx.avgStamina > 34
    && ctx.affected >= 8
  ) {
    candidates.push({
      type: 'ALL_OUT_ATTACK',
      reason: 'enemy near breaking',
      affected: ctx.affected,
      flankSide: 0,
      score: 86 + (TUNE.fleeAt + 10 - ctx.enemyMorale) * 2.8 + ctx.enemyRouted * 5
    });
  }
  if (ctx.enemyMorale < 70 && ctx.numericalEdge > 0 && ctx.integrity > 50 && ctx.avgStamina > 26) {
    candidates.push({
      type: 'ALL_OUT_ATTACK',
      reason: 'enemy near breaking',
      affected: ctx.affected,
      flankSide: 0,
      score: 88 + ctx.numericalEdge * 2 + (70 - ctx.enemyMorale) * 1.4
    });
  }
  if (ctx.enemyRouted >= Math.max(2, Math.floor(ctx.affected * 0.2)) && ctx.integrity > 52 && ctx.avgStamina > 30) {
    candidates.push({
      type: 'ALL_OUT_ATTACK',
      reason: 'enemy near breaking',
      affected: ctx.affected,
      flankSide: 0,
      score: 96 + ctx.enemyRouted * 5
    });
  }
  if (!preContact && ((ctx.integrity < 40 && ctx.falteringCount >= 4) || (teamMorale[team] < TUNE.fleeAt - 6 && ctx.centerThreat > ctx.affected * 0.55))) {
    candidates.push({ type: 'FIGHTING_WITHDRAWAL', reason: 'line cannot hold', affected: ctx.affected, flankSide: 0, score: 88 + ctx.centerThreat * 3 });
  }
  if (ctx.phase === 'fragmented') {
    if (ctx.ownClusters.clusters >= 2 || ctx.ownClusters.isolated >= 1 || ctx.overextended > 0) {
      candidates.push({
        type: 'CONVERGE_ON_CONTACT',
        reason: 'line broken, regrouping',
        affected: ctx.affected,
        flankSide: 0,
        score: 96 + ctx.ownClusters.clusters * 4 + ctx.ownClusters.isolated * 5 + (ctx.integrity < 55 ? 6 : 0)
      });
    }
    if (ctx.numericalEdge >= 0 && ctx.enemyClusters.clusters >= 2 && ctx.avgStamina > 24) {
      candidates.push({
        type: 'CRUSH_POCKET',
        reason: 'isolated enemy pocket',
        affected: ctx.affected,
        flankSide: 0,
        score: 98 + ctx.numericalEdge * 2.8 + ctx.enemyClusters.isolated * 4 + ctx.enemyRouted * 2
      });
    }
    if (ctx.falteringCount >= 3 || ctx.integrity < 42 || (ctx.ownClusters.clusters >= 4 && ctx.numericalEdge < 0)) {
      candidates.push({
        type: 'STABILIZE_CORE',
        reason: 'fragmented center unstable',
        affected: ctx.affected,
        flankSide: 0,
        score: 78 + ctx.falteringCount * 3 + (46 - ctx.integrity) + (ctx.numericalEdge < 0 ? 8 : 0)
      });
    }
    if ((ctx.enemyRouted >= Math.max(2, Math.floor(ctx.affected * 0.2)) || ctx.enemyMorale < TUNE.fleeAt + 10) && ctx.numericalEdge >= 0) {
      candidates.push({
        type: 'PURSUE',
        reason: 'enemy recoiling',
        affected: ctx.affected,
        flankSide: 0,
        score: 86 + ctx.enemyRouted * 4 + (ctx.numericalEdge > 0 ? 6 : 0)
      });
    }
  }

  const feasible = candidates
    .filter(c => c.affected >= COMMAND_DEFS[c.type].minTroops)
    .sort((a, b) => (b.score + COMMAND_DEFS[b.type].priority) - (a.score + COMMAND_DEFS[a.type].priority));

  if (!feasible.length) return null;
  for (const c of feasible) {
    if (
      enemyCmd &&
      enemyCmd.type === c.type &&
      battleTick - enemyCmd.issuedAt < TUNE.commandMirrorWindow &&
      !['RALLY_ON_ME', 'REFUSE_FLANK', 'FIGHTING_WITHDRAWAL'].includes(c.type)
    ) {
      c.score -= TUNE.commandMirrorPenalty;
    }
  }
  feasible.sort((a, b) => (b.score + COMMAND_DEFS[b.type].priority) - (a.score + COMMAND_DEFS[a.type].priority));
  let best = feasible[0];
  if (best.type === 'RALLY_ON_ME') {
    const pressAlt = feasible.find(c => c.type === 'PRESS_ADVANCE');
    if (pressAlt && pressAlt.score >= best.score - 6 && ctx.moraleGap >= 0) best = pressAlt;
  }
  const collapseWindow =
    (ctx.enemyMorale < TUNE.fleeAt + 8 || ctx.enemyRouted >= Math.max(3, Math.floor(ctx.affected * 0.22)))
    && ctx.integrity > 60
    && ctx.avgStamina > 40;
  if (collapseWindow) {
    const allOut = feasible.find(c => c.type === 'ALL_OUT_ATTACK');
    if (allOut) best = allOut;
  }
  const currentScore = current.type === best.type
    ? best.score
    : ((feasible.find(c => c.type === current.type)?.score) || (current.type === 'NONE' ? 0 : 40));
  const baseImprovement = current.type === best.type ? 0 : best.score - currentScore;
  const spamPenalty = commanderState.shoutFatigue * 1.75;
  const neededImprovement = 2 + spamPenalty * 1.2;  // Reduced from 4 + spamPenalty * 1.75
  const emergency = ['RALLY_ON_ME', 'REFUSE_FLANK', 'FIGHTING_WITHDRAWAL', 'STABILIZE_CORE'].includes(best.type);
  
  // Log decision-making for debugging (shows when better commands were almost chosen but rejected)
  if (baseImprovement > 1 || best.type !== current.type) {
    console.log(`[${team}:${battleTick}] phase=${ctx.phase} integrity=${ctx.integrity.toFixed(1)} moraleGap=${ctx.moraleGap.toFixed(1)} enemyMorale=${ctx.enemyMorale.toFixed(0)}`, {
      current: current.type,
      chosen: best.type,
      currentScore: currentScore.toFixed(1),
      bestScore: best.score.toFixed(1),
      baseImprovement: baseImprovement.toFixed(1),
      neededImprovement: neededImprovement.toFixed(1),
      spamPenalty: spamPenalty.toFixed(1),
      emergency,
      triggered: !emergency && best.score >= TUNE.commandScoreMinNonEmergency && baseImprovement >= neededImprovement
    });
  }
  
  if (!emergency && best.score < TUNE.commandScoreMinNonEmergency) return null;  // Reduced from 54 to 45
  if (!emergency && baseImprovement < neededImprovement && current.type !== 'NONE' && current.until > battleTick) return null;
  return best;
}

function applyShock(x, y, sourceTeam, radius, allyDelta, enemyDelta) {
  // Shock is a local morale-pressure layer that decays over time.
  // Positive values calm units; negative values destabilize them.
  for (const u of units) {
    if (!u.alive) continue;
    const d = Math.hypot(u.body.position.x - x, u.body.position.y - y);
    if (d > radius) continue;
    const falloff = 1 - d / radius;
    const delta = (u.team === sourceTeam ? allyDelta : enemyDelta) * falloff;
    u.localShock = clamp(u.localShock + delta, -45, 30);
  }
}

// Estimates how coherent a team still is versus intended formation slots.
// Higher is tighter/cleaner line; lower indicates drift/fracture.
function getLineIntegrity(team) {
  const alive = getLineUnits(team);
  if (!alive.length) return 0;
  const c = teamCentroids[team];
  const dir = getTeamAttackDir(team);
  const drift = alive.reduce((sum, u) => {
    const slotX = c.x + u.formationX;
    const slotY = c.y + u.formationY;
    const dy = Math.abs(u.body.position.y - slotY);
    const dx = Math.abs(dir * (u.body.position.x - slotX));
    return sum + dy + dx * 0.6;
  }, 0) / alive.length;
  return clamp(100 - drift * 1.65, 0, 100);
}

function updateTeamCommand(team) {
  // Commander loop intentionally runs slower than per-unit logic.
  // That keeps orders readable and prevents "every tick command thrash".
  
  // TEST MODE: Blob team doesn't use commands
  if (testModeEnabled && team === testModeBlobTeam) {
    teamCommands[team] = { type: 'NONE', label: 'Blob Attack', reason: 'swarm', affected: 0, until: 0, issuedAt: battleTick, flankSide: 0 };
    return;
  }
  
  const leader = teamLeaders[team];
  if (!leader || !leader.alive) {
    teamCommands[team] = { type: 'NONE', label: 'Leader Down', reason: 'leader down', affected: 0, until: 0, issuedAt: battleTick, flankSide: 0 };
    return;
  }
  const activeEnemies = units.filter(u => u.team !== team && u.alive && u.state !== 'FLEEING').length;
  if (activeEnemies === 0) {
    teamCommands[team] = { ...teamCommands[team], reason: 'enemy routed', affected: 0, until: battleTick };
    return;
  }

  const cmd = teamCommands[team];
  const commanderState = teamCommanderState[team];
  const ticksSinceEval = battleTick - commanderState.lastEvalTick;
  const evalInterval = TUNE.commandEvalTicks + commanderState.evalJitter;
  const interruptible = ['PRESS_ADVANCE', 'EXTEND_FLANKS', 'ALL_OUT_ATTACK', 'CRUSH_POCKET', 'PURSUE'].includes(cmd.type);
  let next = null;
  if (ticksSinceEval >= evalInterval) {
    commanderState.lastEvalTick = battleTick;
    commanderState.shoutFatigue = Math.max(0, commanderState.shoutFatigue - 0.25);
    next = chooseTeamCommand(team);
  } else if (interruptible) {
    const emergencyProbe = chooseTeamCommand(team);
    if (emergencyProbe && ['RALLY_ON_ME', 'REFUSE_FLANK', 'FIGHTING_WITHDRAWAL', 'STABILIZE_CORE'].includes(emergencyProbe.type)) {
      next = emergencyProbe;
    }
  }
  if (!next) return;
  const emergency = ['RALLY_ON_ME', 'REFUSE_FLANK', 'FIGHTING_WITHDRAWAL', 'STABILIZE_CORE'].includes(next.type);
  if (!emergency && cmd.until > battleTick) return;
  if (!emergency && battleTick - commanderState.lastSwitchTick < TUNE.commandSwitchCooldown) return;
  if (!emergency && battleTick - cmd.issuedAt < TUNE.commandMinDuration) return;
  if (cmd.type === next.type && cmd.until > battleTick) return;

  const def = COMMAND_DEFS[next.type];
  teamCommands[team] = {
    type: next.type,
    label: def.label,
    reason: next.reason,
    affected: next.affected,
    flankSide: next.flankSide || 0,
    issuedAt: battleTick,
    until: battleTick + (next.type === 'ALL_OUT_ATTACK' ? 420 : TUNE.commandMinDuration)
  };
  commanderState.lastSwitchTick = battleTick;
  commanderState.shoutFatigue = Math.min(6, commanderState.shoutFatigue + 1);

  const allyShock = next.type === 'RALLY_ON_ME'
    ? TUNE.commandMoraleBoost + TUNE.rallyMoraleBonus
    : TUNE.commandMoraleBoost;
  applyShock(leader.body.position.x, leader.body.position.y, team, TUNE.commandRadius, allyShock, 0);
}

function updateCentroids() {
  // Dynamic team center is used for slot projection, threat scoring, and routing vectoring.
  for (const team of ['red', 'blue']) {
    const alive = getLineUnits(team);
    if (alive.length === 0) continue;
    const cx = alive.reduce((s, u) => s + u.body.position.x, 0) / alive.length;
    const cy = alive.reduce((s, u) => s + u.body.position.y, 0) / alive.length;
    teamCentroids[team] = { x: cx, y: cy };
    teamSpreads[team] = alive.reduce((m, u) => Math.max(m, Math.abs(u.body.position.y - cy)), UNIT_R * 2);
  }
}

function updateRoutCollapseState() {
  // If a side has no combat-capable troops left (all routed), we increment
  // a collapse timer used as an alternate win condition.
  for (const team of ['red', 'blue']) {
    const alive = units.filter(u => u.team === team && u.alive).length;
    const combatCapable = units.filter(u => u.team === team && u.alive && u.state !== 'FLEEING').length;
    const likelyCollapsed = alive > 0 && combatCapable === 0 && (teamMorale[team] + moraleModifier[team]) < TUNE.rallyAt - 4;
    teamCollapseTicks[team] = likelyCollapsed ? teamCollapseTicks[team] + 1 : 0;
  }
}

function updateTeamSignals() {
  // Maintain smoothed/hysteresis signals for each team.
  // This reduces frame-to-frame jitter from raw battlefield metrics.
  for (const team of ['red', 'blue']) {
    const ctx = getTeamCommandContext(team);
    const signals = teamSignals[team];
    
    // Smooth key metrics using EMA (exponential moving average)
    signals.integrity = lerp(signals.integrity, ctx.integrity, TUNE.signalEMAAlpha);
    signals.moraleGap = lerp(signals.moraleGap, ctx.moraleGap, TUNE.signalEMAAlpha);
    signals.enemyMorale = lerp(signals.enemyMorale, ctx.enemyMorale, TUNE.signalEMAAlpha);
    signals.centerThreat = lerp(signals.centerThreat, ctx.centerThreat, TUNE.signalEMAAlpha);
    signals.leftThreat = lerp(signals.leftThreat, ctx.leftThreat, TUNE.signalEMAAlpha);
    signals.rightThreat = lerp(signals.rightThreat, ctx.rightThreat, TUNE.signalEMAAlpha);
    
    // Hysteresis: track how long integrity has been below threshold
    // This reduces command thrashing when integrity hovers near boundaries
    if (signals.integrity < 48) {
      signals.integrityStableTicks = Math.min(500, signals.integrityStableTicks + 1);
    } else {
      signals.integrityStableTicks = Math.max(0, signals.integrityStableTicks - 2);
    }
  }
  updateBattleMetrics();  // Calculate detailed cohesion/engagement/fragmentation stats
}

function updateBattleMetrics() {
  // Calculate detailed tactical metrics for both teams
  for (const team of ['red', 'blue']) {
    const alive = units.filter(u => u.team === team && u.alive);
    const stats = battleStats[team];
    
    if (alive.length === 0) {
      stats.cohesion = 0;
      stats.fragmentCount = 0;
      stats.engagementRatio = 0;
      stats.spreadDeviation = 0;
      stats.leaderVisionRatio = 0;
      stats.flankExposure = 0;
      stats.isolatedCount = 0;
      stats.combatDensity = 0;
      continue;
    }
    
    const leader = teamLeaders[team];
    const centeroid = teamCentroids[team];
    
    // 1. Engagement Ratio: % of units in active melee
    const inMelee = alive.filter(u => u.state === 'MELEE' || u.state === 'CHARGE').length;
    stats.engagementRatio = inMelee / alive.length;
    
    // 2. Spread Deviation: measure formation tightness
    // Calculate avg distance from centroid
    let totalDist = 0;
    alive.forEach(u => {
      const dx = u.body.position.x - centeroid.x;
      const dy = u.body.position.y - centeroid.y;
      totalDist += Math.sqrt(dx * dx + dy * dy);
    });
    stats.spreadDeviation = totalDist / alive.length;
    
    // 3. Leader Vision Ratio: can units "see" the leader?
    // Simple heuristic: units within 300 units of leader + not fleeing
    const canSeeLeader = leader ? alive.filter(u => {
      const dx = u.body.position.x - leader.body.position.x;
      const dy = u.body.position.y - leader.body.position.y;
      const dist = Math.sqrt(dx * dx + dy * dy);
      return dist < 300;
    }).length : 0;
    stats.leaderVisionRatio = leader ? canSeeLeader / alive.length : 0;
    
    // 4. Isolated Units: units with no nearby allies
    stats.isolatedCount = 0;
    alive.forEach(u => {
      const nearby = alive.filter(other => {
        const dx = u.body.position.x - other.body.position.x;
        const dy = u.body.position.y - other.body.position.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        return dist < 80 && other !== u;
      });
      if (nearby.length === 0) stats.isolatedCount++;
    });
    
    // 5. Cohesion: 1 - (avg distance to nearest 5 allies / formation width)
    // Higher = more clustered
    let totalNearest5 = 0;
    alive.forEach(u => {
      const dists = alive
        .filter(o => o !== u)
        .map(o => {
          const dx = u.body.position.x - o.body.position.x;
          const dy = u.body.position.y - o.body.position.y;
          return Math.sqrt(dx * dx + dy * dy);
        })
        .sort((a, b) => a - b)
        .slice(0, 5);
      totalNearest5 += dists.reduce((s, d) => s + d, 0) / Math.max(1, dists.length);
    });
    const avgNearest5 = totalNearest5 / alive.length;
    const formationWidth = 400;  // expected spread
    stats.cohesion = Math.max(0, Math.min(1, 1 - avgNearest5 / formationWidth));
    
    // 6. Combat Density: avg enemies within melee range
    const enemies = units.filter(u => u.team !== team && u.alive);
    let totalNearbyEnemies = 0;
    alive.forEach(u => {
      const nearby = enemies.filter(e => {
        const dx = u.body.position.x - e.body.position.x;
        const dy = u.body.position.y - e.body.position.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        return dist < 120;  // melee range
      });
      totalNearbyEnemies += nearby.length;
    });
    stats.combatDensity = alive.length ? totalNearbyEnemies / alive.length : 0;
    
    // 7. Flank Exposure: units with more enemies on sides than front
    const enemy = team === 'red' ? 'blue' : 'red';
    let exposedCount = 0;
    const advanceDir = team === 'red' ? 1 : -1;  // red goes right, blue goes left
    alive.forEach(u => {
      const frontEnemies = enemies.filter(e => {
        const dx = u.body.position.x - e.body.position.x;
        const dy = u.body.position.y - e.body.position.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist > 150) return false;
        return dx * advanceDir > 0;  // in front
      }).length;
      const sideEnemies = enemies.filter(e => {
        const dx = u.body.position.x - e.body.position.x;
        const dy = u.body.position.y - e.body.position.y;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist > 150) return false;
        return Math.abs(dy) > Math.abs(dx) * 0.7;  // on side
      }).length;
      if (sideEnemies > frontEnemies && sideEnemies > 1) exposedCount++;
    });
    stats.flankExposure = alive.length ? exposedCount / alive.length : 0;
    
    // 8. Fragment Count: detect separate combat groups using simple clustering
    // Group units that are within ~150 units of each other
    const visited = new Set();
    let fragmentCount = 0;
    alive.forEach(u => {
      if (visited.has(u)) return;
      fragmentCount++;
      const group = [u];
      visited.add(u);
      const frontier = [u];
      while (frontier.length > 0) {
        const current = frontier.pop();
        alive.forEach(other => {
          if (visited.has(other)) return;
          const dx = current.body.position.x - other.body.position.x;
          const dy = current.body.position.y - other.body.position.y;
          const dist = Math.sqrt(dx * dx + dy * dy);
          if (dist < 150) {
            visited.add(other);
            frontier.push(other);
          }
        });
      }
    });
    stats.fragmentCount = fragmentCount;
    
    // 9. Damage differential: track who's winning in total HP loss
    stats.damageDealt = 0;  // Will be accumulated in collision callbacks
    stats.damageTaken = 0;  // Will be accumulated in collision callbacks
    // Update rolling EMA
    const netDamage = stats.damageDealt - stats.damageTaken;
    damageHistory[team] = lerp(damageHistory[team], netDamage, 0.1);
    stats.damageBalance = damageHistory[team];
  }
}

function updateBattlePhaseState() {
  // Team phase transitions:
  // - approach: pre-contact / low-contact
  // - clash: sustained contact but still mostly line-shaped
  // - fragmented: line broken for long enough, pocket-fight logic takes over
  for (const team of ['red', 'blue']) {
    const alive = units.filter(u => u.team === team && u.alive && u.state !== 'FLEEING');
    const meleeCount = alive.filter(u => u.state === 'MELEE' || u.state === 'CHARGE').length;
    const meleeRatio = alive.length ? meleeCount / alive.length : 0;
    const integrity = getLineIntegrity(team);
    const state = teamBattleState[team];
    const lineBreaking = integrity < 48 || (integrity < 60 && meleeRatio > 0.36);
    state.lineBrokenTicks = lineBreaking ? state.lineBrokenTicks + 1 : Math.max(0, state.lineBrokenTicks - 2);
    if (state.lineBrokenTicks > TUNE.lineBreakConfirmTicks) state.phase = 'fragmented';
    else if (meleeRatio > 0.14) state.phase = 'clash';
    else state.phase = 'approach';
  }
}

function getSquadAnchor(team, squadId) {
  // Local center for a small group.
  // This preserves cohesion after line break without snapping units back to
  // their original formation coordinates.
  const squad = units.filter(u => u.team === team && u.alive && u.state !== 'FLEEING' && u.squadId === squadId);
  if (!squad.length) return null;
  return {
    x: squad.reduce((s, u) => s + u.body.position.x, 0) / squad.length,
    y: squad.reduce((s, u) => s + u.body.position.y, 0) / squad.length
  };
}

// ── Live tuning knobs (read by Unit methods every frame) ──────────────────────
// Single place to tune simulation feel without touching logic code.
// Most values are intentionally coarse "design knobs" for quick iteration.
const TUNE = {
  speed:       1.8,   // world units/frame max velocity
  meleeDmg:    0.22,  // HP per frame when in melee range
  chargeDmg:   14,    // burst damage when a charge lands
  fleeAt:      55,    // route when team alive% drops below this
  rallyAt:     68,    // rally when alive% recovers above this
  unitHP:      140,   // starting HP
  leaderAura:  200,   // px radius of leader morale boost
  leaderBonus: 15,    // morale boost to units near leader
  leaderDeath: 12,    // permanent moraleModifier penalty when leader dies
  commandRadius: 300,
  commandMoraleBoost: 12,  // Increased from 10: morale is now the primary command effect
  allyRepel:   0.9,
  lockFrames:  90,
  chargeFrames: 55,
  commandVisualFrames: 110,
  commandEvalTicks: 240,    // Increased from 150: evaluate commands less frequently
  commandMinDuration: 300,  // Increased from 180: keep commands stable longer
  commandSwitchCooldown: 180,  // Increased from 120: reduce command thrashing
  commandMirrorWindow: 240,
  commandMirrorPenalty: 7,
  routeCommitFrames: 140,
  rallyConfirmFrames: 70,
  postRallyGuardFrames: 120,
  leaderHpMul: 3.5,
  rallyMoraleBonus: 20,  // Increased from 16: rally is now morale-focused
  collapseConfirmTicks: 420,
  lineBreakConfirmTicks: 140,
  clusterLinkDist: 48,
  engageRadius: 180,
  retargetTicks: 14,
  squadSize: 6,
  routFadeAfterTicks: 900,
  commandContactRatio: 0.10,
  commandContactDist: 240,
  commandScoreMinNonEmergency: 45,
  signalEMAAlpha: 0.15,
};

// Persistent cross-round stats saved to localStorage.
let GlobalStats = {
  totalRounds: 0, winsRed: 0, winsBlue: 0,
  durations: [], totalKills: 0,
};
try { const s = localStorage.getItem('LandSim_Stats'); if (s) GlobalStats = JSON.parse(s); } catch(e) {}
// Small wrapper to keep storage writes consistent and discoverable.
function saveStats() { localStorage.setItem('LandSim_Stats', JSON.stringify(GlobalStats)); }

// ── Pre-rendered ground texture ───────────────────────────────────────────────
const groundCanvas = document.createElement('canvas');
groundCanvas.width = WIDTH; groundCanvas.height = HEIGHT;
(function buildGround() {
  const g = groundCanvas.getContext('2d');
  g.fillStyle = '#2d4a1a';
  g.fillRect(0, 0, WIDTH, HEIGHT);
  // Subtle terrain patches
  for (let i = 0; i < 180; i++) {
    const px = Math.random() * WIDTH, py = Math.random() * HEIGHT;
    const r  = 30 + Math.random() * 80;
    const alpha = 0.03 + Math.random() * 0.05;
    g.fillStyle = `rgba(0,0,0,${alpha})`;
    g.beginPath(); g.ellipse(px, py, r, r * 0.6, Math.random()*Math.PI, 0, Math.PI*2); g.fill();
  }
  // Faint grid
  g.strokeStyle = 'rgba(255,255,255,0.025)';
  g.lineWidth = 1;
  for (let x = 0; x < WIDTH; x += 200)  { g.beginPath(); g.moveTo(x,0); g.lineTo(x,HEIGHT); g.stroke(); }
  for (let y = 0; y < HEIGHT; y += 200) { g.beginPath(); g.moveTo(0,y); g.lineTo(WIDTH,y); g.stroke(); }
  // Border
  g.strokeStyle = 'rgba(200,200,150,0.15)';
  g.lineWidth = 3;
  g.strokeRect(3, 3, WIDTH-6, HEIGHT-6);
})();

// ── Unit class ────────────────────────────────────────────────────────────────
class Unit {
  constructor(x, y, team, opts = {}) {
    // Core identity/state.
    this.team        = team;
    this.health      = opts.health      || TUNE.unitHP;
    this.maxHP       = this.health;
    this.stamina     = 100;
    this.morale      = 100;
    this.state       = 'IDLE';
    this.enemy       = null;
    this.lockedEnemy = null;
    this.lockTimer   = 0;
    this.alive       = true;
    this.deathAlpha  = 1.0;
    this.isLeader    = false;
    this.formationX  = 0;   // X offset from formation center at spawn
    this.formationY  = 0;   // Y offset from formation center at spawn
    this.localShock  = 0;
    this.lastChargeTick = -9999;
    this.chargeTargetId = null;
    this.rankIndex = 0;
    this.rowIndex  = 0;
    this.squadId = 0;
    this.routeLockUntil = 0;
    this.routStartTick = null;
    this.rallyFrames = 0;
    this.postRallyGuardUntil = 0;
    this.retargetAt = 0;

    // Optional per-unit overrides (default to global TUNE values).
    // Combat params (override with opts for future mode differentiation)
    this.speed       = opts.speed       || null; // null = use TUNE.speed live
    this.meleeDmg    = opts.meleeDmg    || null; // null = use TUNE.meleeDmg live
    this.aggroRadius = opts.aggroRadius || 9999;

    const cat = team === 'red' ? CAT_RED : CAT_BLUE;
    this.body = Bodies.circle(x, y, UNIT_R, {
      label: 'unit',
      frictionAir: 0.18,
      friction: 0,
      restitution: 0.08,
      mass: 1,
      render: { visible: false },
      collisionFilter: { category: cat, mask: CAT_RED | CAT_BLUE | CAT_WALL }
    });
    this.body.unitRef = this;
    World.add(world, this.body);
  }

  // Short-range ally repulsion keeps blobs from collapsing into a single point.
  getSpacingForce() {
    let fx = 0, fy = 0;
    const { x, y } = this.body.position;
    for (const u of units) {
      if (u === this || !u.alive || u.team !== this.team) continue;
      const dx = x - u.body.position.x;
      const dy = y - u.body.position.y;
      const d = Math.hypot(dx, dy);
      if (d <= 0 || d > UNIT_R * 3.2) continue;
      const push = (1 - d / (UNIT_R * 3.2)) * TUNE.allyRepel;
      fx += (dx / d) * push;
      fy += (dy / d) * push;
    }
    return { x: fx, y: fy };
  }

  findEnemy() {
    // Targeting order is intentional:
    // 1) keep a short lock on a valid target (stability, fewer jitter swaps),
    // 2) prefer nearby enemies already engaged with allies (local support),
    // 3) otherwise pick nearest live, non-routed enemy.
    // The "notFarBehind" guard prevents a unit in ADVANCE from selecting a
    // backward enemy and visually drifting away from the current front.
    let best = null, bestDist = this.aggroRadius;
    let bestEngaged = null, bestEngagedDist = this.aggroRadius;
    const { x, y } = this.body.position;
    const attackDir = getTeamAttackDir(this.team);
    if (this.lockedEnemy && this.lockedEnemy.alive && this.lockedEnemy.state !== 'FLEEING') {
      const ld = Math.hypot(this.lockedEnemy.body.position.x - x, this.lockedEnemy.body.position.y - y);
      if ((this.lockTimer > 0 || ld < UNIT_R * 15) && ld < TUNE.engageRadius * 1.5) return this.lockedEnemy;
    }
    if (this.lockedEnemy && (!this.lockedEnemy.alive || this.lockedEnemy.state === 'FLEEING')) {
      this.lockedEnemy = null;
      this.lockTimer = 0;
    }
    for (const u of units) {
      // Don't chase routing enemies — victors hold position
      if (u.team === this.team || !u.alive || u.state === 'FLEEING') continue;
      const d = Math.hypot(u.body.position.x - x, u.body.position.y - y);
      if (d < bestDist) { best = u; bestDist = d; }
      const notFarBehind = attackDir * (u.body.position.x - x) > -UNIT_R * 4;
      if (u.enemy && u.enemy.team === this.team && d < bestEngagedDist && notFarBehind) {
        bestEngaged = u;
        bestEngagedDist = d;
      }
    }
    if (bestEngaged && bestEngagedDist <= bestDist * 1.15) return bestEngaged;
    return best;
  }

  steer(tx, ty, opts = {}) {
    // Applies steering with spacing compensation + stamina-based speed scaling.
    const { x, y } = this.body.position;
    const sep = this.getSpacingForce();
    const dx = tx - x + sep.x * 28;
    const dy = ty - y + sep.y * 28;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) return;
    const base = this.speed || TUNE.speed;
    const staminaMod = this.stamina > 50 ? 1.0 : this.stamina > 20 ? 0.75 : 0.45;
    const spd = base * staminaMod * (opts.speedMul || 1);
    Body.setVelocity(this.body, { x: (dx / dist) * spd, y: (dy / dist) * spd });
  }

  // Unified damage entry point (so all kill side-effects stay centralized in die()).
  takeDamage(amt) {
    if (!this.alive) return;
    this.health -= amt;
    if (this.health <= 0) this.die();
  }

  // Handles kill-side consequences: body state, morale updates, leader penalty, shock pulse.
  die() {
    if (!this.alive) return;
    this.alive = false;
    this.state = 'DEAD';
    Body.setStatic(this.body, true);
    // Zero out collision so dead bodies don't block rear ranks filling the gap
    this.body.collisionFilter = { category: 0, mask: 0 };
    GlobalStats.totalKills = (GlobalStats.totalKills || 0) + 1;
    // Team morale = % of army still alive (auto-scales with any army size)
    const teamUnits = units.filter(u => u.team === this.team);
    const alive = teamUnits.filter(u => u.alive).length;
    teamMorale[this.team] = Math.round((alive / teamUnits.length) * 100);
    applyShock(this.body.position.x, this.body.position.y, this.team, 150, -12, 5);
    // Leader death — permanent morale penalty
    if (this.isLeader) {
      teamLeaders[this.team] = null;
      moraleModifier[this.team] -= TUNE.leaderDeath;
      applyShock(this.body.position.x, this.body.position.y, this.team, 260, -22, 10);
    }
  }

  update() {
    // Per-frame behavior order:
    // 1) resolve life/rout state
    // 2) refresh/validate target
    // 3) choose movement/combat mode from command + phase + local geometry
    if (!this.alive) {
      this.deathAlpha = Math.max(0, this.deathAlpha - 0.004);
      return;
    }

    this.stamina = Math.min(100, this.stamina + 0.07);
    this.localShock *= 0.985;
    if (this.lockTimer > 0) this.lockTimer--;

    // Effective morale: base% + persistent modifier + leader aura if nearby
    const myLeader = teamLeaders[this.team];
    const hasLeader = !!(myLeader && myLeader.alive);
    const commandActive = isCommandActiveForUnit(this);
    const commandFx = commandActive ? getCommandEffects(this.team) : COMMAND_DEFS.NONE;
    const nearLeader = myLeader && myLeader.alive &&
      Math.hypot(this.body.position.x - myLeader.body.position.x,
                 this.body.position.y - myLeader.body.position.y) < TUNE.leaderAura;
    // Low stamina makes routing more likely
    const staminaPenalty = this.stamina < 20 ? 8 : 0;
    const effectiveMorale = teamMorale[this.team] + moraleModifier[this.team]
                            + (nearLeader ? TUNE.leaderBonus : 0) + commandFx.morale
                            + this.localShock - staminaPenalty;

    if (effectiveMorale < TUNE.fleeAt && this.state !== 'FLEEING' && battleTick > this.postRallyGuardUntil) {
      this.state = 'FLEEING';
      this.routeLockUntil = battleTick + TUNE.routeCommitFrames;
      this.routStartTick = battleTick;
      this.rallyFrames = 0;
    }
    if (this.state === 'FLEEING') {
      const rallyAssist = commandActive && ['RALLY_ON_ME', 'STABILIZE_CORE'].includes(teamCommands[this.team].type);
      const rallyThreshold = TUNE.rallyAt + (rallyAssist ? 2 : 8);
      if (effectiveMorale > rallyThreshold) this.rallyFrames += rallyAssist ? 2 : 1;
      else this.rallyFrames = Math.max(0, this.rallyFrames - 2);

      if (battleTick > this.routeLockUntil && this.rallyFrames >= TUNE.rallyConfirmFrames) {
        this.state = 'ADVANCE';
        this.postRallyGuardUntil = battleTick + TUNE.postRallyGuardFrames;
        this.routStartTick = null;
        this.rallyFrames = 0;
      }
    }

    if (this.state === 'FLEEING') {
      // Units that rout for too long are treated as having left the field,
      // reducing late-fight visual clutter from endless off-battle runners.
      if (this.routStartTick !== null && battleTick - this.routStartTick > TUNE.routFadeAfterTicks) {
        this.takeDamage(this.health + 1);
        return;
      }
      // Flee in the general direction away from enemy centroid (stream, not scatter)
      const ec = teamCentroids[this.team === 'red' ? 'blue' : 'red'];
      const { x, y } = this.body.position;
      const dx = x - ec.x, dy = y - ec.y;
      const d  = Math.hypot(dx, dy) || 1;
      this.steer(x + (dx / d) * 300, y + (dy / d) * 300);
      this.stamina = Math.max(0, this.stamina - 0.04);
      return;
    }

    // Periodic retargeting avoids stale goals while still being stable enough
    // to prevent jitter from frame-to-frame micro changes.
    const enemyInvalid = !this.enemy || !this.enemy.alive || this.enemy.state === 'FLEEING';
    if (enemyInvalid || battleTick >= this.retargetAt) {
      this.enemy = this.findEnemy();
      this.retargetAt = battleTick + TUNE.retargetTicks;
    }
    if (!this.enemy) {
      this.lockedEnemy = null;
      this.state = 'IDLE';
      return;
    }

    const { x, y } = this.body.position;
    const dist = Math.hypot(
      this.enemy.body.position.x - x,
      this.enemy.body.position.y - y
    );
    const attackDir = getTeamAttackDir(this.team);
    const oc = teamCentroids[this.team];
    const ec = teamCentroids[this.team === 'red' ? 'blue' : 'red'];

    // TEST MODE: Blob team — no formations, commands, or tactics; just swarm & attack
    if (testModeEnabled && this.team === testModeBlobTeam) {
      if (dist <= UNIT_R * 2.2) {
        this.state = 'MELEE';
        this.lockedEnemy = this.enemy;
        this.lockTimer = TUNE.lockFrames;
        this.steer(this.enemy.body.position.x, this.enemy.body.position.y, { speedMul: 1.0 });
        this.stamina = Math.max(0, this.stamina - 0.05);
        if (this.enemy.alive) this.enemy.takeDamage(TUNE.meleeDmg);
      } else {
        this.state = 'ADVANCE';
        this.stamina = Math.max(0, this.stamina - 0.03);
        this.steer(this.enemy.body.position.x, this.enemy.body.position.y, { speedMul: 1.02 });
      }
      return;
    }

    if (!hasLeader) {
      if (dist <= UNIT_R * 2.2) {
        this.state = 'MELEE';
        this.lockedEnemy = this.enemy;
        this.lockTimer = TUNE.lockFrames;
        this.steer(this.enemy.body.position.x, this.enemy.body.position.y, { speedMul: 1.02 });
        this.stamina = Math.max(0, this.stamina - 0.05);
        if (this.enemy.alive) this.enemy.takeDamage(TUNE.meleeDmg);
      } else {
        this.state = 'ADVANCE';
        this.stamina = Math.max(0, this.stamina - 0.03);
        const chaseY = this.enemy.body.position.y + clamp(ec.y - y, -UNIT_R * 3, UNIT_R * 3) * 0.25;
        this.steer(this.enemy.body.position.x, chaseY, { speedMul: 1.04 });
      }
      return;
    }

    const slotX = oc.x + this.formationX;
    const slotY = oc.y + this.formationY;
    // Phase strongly modulates formation rigidity:
    // approach keeps slots tight, clash loosens, fragmented largely abandons
    // strict slot restoration in favor of local pocket cohesion.
    const phase = teamBattleState[this.team]?.phase || 'approach';
    const squadAnchor = getSquadAnchor(this.team, this.squadId);
    const front = getFormationFront(this.team);
    const frontness = attackDir * this.formationX;
    const role = frontness > front - UNIT_R * 3 ? 'front'
      : frontness > front - UNIT_R * 7 ? 'support'
      : 'rear';
    const cmd = teamCommands[this.team];
    const commandFlankBias = commandFx.flank;
    const localSupportGap = Math.abs(y - slotY);
    const beingFlanked = Math.abs(y - slotY) > UNIT_R * 4.5 && dist < UNIT_R * 8;
    const engagementDepth = clamp((UNIT_R * 18 - dist) / (UNIT_R * 14), 0, 1);
    // CRITICAL FIX: In approach phase, ignore formation slots and chase enemy instead
    // Only apply slot constraints once in contact (clash/fragmented)
    const phaseSlotMul = phase === 'approach' ? 0 : phase === 'clash' ? 0.62 : 0.28;
    const ySlotWeight = (1 - engagementDepth * 0.72) * phaseSlotMul;
    const xSlotWeight = (1 - engagementDepth * 0.94) * phaseSlotMul;
    const battleLineX = (oc.x + ec.x) * 0.5;
    const baseSlotX = x + (slotX - x) * xSlotWeight;
    const baseSlotY = y + (slotY - y) * ySlotWeight;
    const softSlotX = squadAnchor ? baseSlotX + (squadAnchor.x - baseSlotX) * (phase === 'fragmented' ? 0.55 : 0.24) : baseSlotX;
    const softSlotY = squadAnchor ? baseSlotY + (squadAnchor.y - baseSlotY) * (phase === 'fragmented' ? 0.55 : 0.24) : baseSlotY;
    if (beingFlanked) this.localShock = clamp(this.localShock - 0.18, -45, 30);

    if (dist <= UNIT_R * 2.2) {
      // MELEE: press directly into enemy
      this.state = 'MELEE';
      this.lockedEnemy = this.enemy;
      this.lockTimer = TUNE.lockFrames;
      this.steer(this.enemy.body.position.x, this.enemy.body.position.y, { speedMul: 0.96 });
      this.stamina = Math.max(0, this.stamina - 0.05);
      // Distance-based damage — no collisionActive needed
      if (this.enemy.alive) this.enemy.takeDamage(TUNE.meleeDmg);
    } else {
      // ADVANCE: keep formation slots while outer units opportunistically wrap
      const edge = getFormationEdge(this.team);
      const edgeRatio = Math.min(1, Math.abs(this.formationY) / edge);
      const frontProgress = attackDir * (x - ec.x);
      const flankDepth = clamp((edgeRatio - (0.62 - commandFlankBias)) / 0.38, 0, 1);
      const closeEnemy = dist < UNIT_R * 8;  // Increased from 6 to prevent flank units from charging past nearby enemies
      const passedLine = frontProgress > UNIT_R * 6;
      const flankSuppressed = cmd.type === 'HOLD_LINE' || cmd.type === 'RALLY_ON_ME' || cmd.type === 'FIGHTING_WITHDRAWAL' || cmd.type === 'STABILIZE_CORE' || cmd.type === 'CONVERGE_ON_CONTACT';
      const shouldFlank = !flankSuppressed && role !== 'rear' && flankDepth > 0 && !closeEnemy && !passedLine;
      const canCharge = commandActive
        && ['PRESS_ADVANCE', 'ALL_OUT_ATTACK', 'CRUSH_POCKET', 'PURSUE'].includes(cmd.type)
        && role !== 'rear'
        && dist < UNIT_R * 12
        && dist > UNIT_R * 2.6
        && attackDir * (this.enemy.body.position.x - x) > 0
        && battleTick - this.lastChargeTick > 150
        && localSupportGap < UNIT_R * 3.5
        && !['HOLD_LINE', 'RALLY_ON_ME', 'STABILIZE_CORE', 'CONVERGE_ON_CONTACT'].includes(cmd.type);

      this.state = canCharge ? 'CHARGE' : 'ADVANCE';
      this.stamina = Math.max(0, this.stamina - 0.025);
      
      // During APPROACH phase, units ignore formation slots and chase enemy directly.
      // Commands are only applied once armies are in contact (clash/fragmented).
      let tx, ty, speedMul = commandFx.speed;
      
      if (phase === 'approach') {
        // Pure approach: no formation or command-based movement, just chase directly to enemy
        // CRITICAL: use + attackDir to move TOWARD enemy, not away
        tx = this.enemy.body.position.x + attackDir * (role === 'support' ? 6 : 0);
        ty = this.enemy.body.position.y + clamp(y - this.enemy.body.position.y, -UNIT_R * 4, UNIT_R * 4) * 0.3;
      } else {
        // CLASH/FRAGMENTED: formations matter, apply commands
        tx = softSlotX + attackDir * (role === 'rear' ? 26 : role === 'support' ? 54 : 88);
        ty = softSlotY;

        // Command-specific movements (only in contact/clash phases)
        if (cmd.type === 'RALLY_ON_ME' && commandActive) {
          const targetX = squadAnchor ? squadAnchor.x : myLeader.body.position.x;
          const targetY = squadAnchor ? squadAnchor.y : myLeader.body.position.y;
          const pullStrength = 0.15;
          tx = tx + (targetX - tx) * pullStrength;
          ty = ty + (targetY - ty) * pullStrength;
        }
        if (cmd.type === 'STABILIZE_CORE' && commandActive) {
          tx = softSlotX + (oc.x - softSlotX) * 0.72;
          ty = softSlotY + (oc.y - softSlotY) * 0.72;
          speedMul *= 0.9;
        }
        if (cmd.type === 'CONVERGE_ON_CONTACT' && commandActive && squadAnchor) {
          tx = softSlotX + (squadAnchor.x - softSlotX) * 0.75 + attackDir * 30;
          ty = softSlotY + (squadAnchor.y - softSlotY) * 0.75;
        }
        if (cmd.type === 'FIGHTING_WITHDRAWAL' && commandActive) {
          tx = x - attackDir * 110 * commandFx.withdraw;
          ty = softSlotY;
        }
        if (cmd.type === 'COMMIT_RESERVE' && role !== 'front') {
          tx = softSlotX + attackDir * (95 + commandFx.pushReserve * 28);
        }
        if (cmd.type === 'HOLD_LINE' && role === 'front') {
          tx = softSlotX + attackDir * 18;
          ty = softSlotY + (oc.y - softSlotY) * 0.18;
        }
        if (cmd.type === 'REFUSE_FLANK' && cmd.flankSide && Math.sign(this.formationY || cmd.flankSide) === cmd.flankSide) {
          tx = softSlotX - attackDir * 34 * commandFx.withdraw;
          ty = softSlotY - cmd.flankSide * 28;
        }
        if (cmd.type === 'ALL_OUT_ATTACK') {
          tx = softSlotX + attackDir * (role === 'rear' ? 48 : 120);
        }
        if (cmd.type === 'CRUSH_POCKET' || cmd.type === 'PURSUE') {
          tx = this.enemy.body.position.x - attackDir * 2;
          ty = this.enemy.body.position.y;
        }

        // Override with smart positioning if no special command movement
        const commandHasSpecialMovement = ['RALLY_ON_ME', 'STABILIZE_CORE', 'CONVERGE_ON_CONTACT', 'FIGHTING_WITHDRAWAL'].includes(cmd.type) && commandActive;
        if (!commandHasSpecialMovement) {
          if (shouldFlank) {
            tx = ec.x + attackDir * (110 + flankDepth * 180);
            ty = softSlotY + Math.sign(this.formationY || 1) * (50 + flankDepth * 70);
          } else if (role === 'rear' && dist > UNIT_R * 5) {
            ty = softSlotY + clamp(this.enemy.body.position.y - softSlotY, -UNIT_R * 1.5, UNIT_R * 1.5);
          } else {
            tx = this.enemy.body.position.x - attackDir * (role === 'support' ? 14 : 6);
            ty = softSlotY + clamp(this.enemy.body.position.y - softSlotY, -UNIT_R * 5.5, UNIT_R * 5.5);
          }
        }

        // Forward clamp (only during formation fighting)
        if (cmd.type !== 'PURSUE' && cmd.type !== 'CRUSH_POCKET') {
          const minForwardX = battleLineX - attackDir * (cmd.type === 'FIGHTING_WITHDRAWAL' ? 160 : 70);
          tx = attackDir === 1 ? Math.max(tx, Math.min(x + 2, minForwardX)) : Math.min(tx, Math.max(x - 2, minForwardX));
        }
      }

      if (canCharge) {
        this.lockedEnemy = this.enemy;
        this.lockTimer = TUNE.lockFrames;
        this.chargeTargetId = this.enemy.body.id;
        speedMul *= 1.18 * commandFx.charge;
      }

      if (this.state === 'CHARGE' && this.chargeTargetId === this.enemy.body.id && dist < UNIT_R * 3.1) {
        this.enemy.takeDamage(TUNE.chargeDmg);
        this.enemy.localShock = clamp(this.enemy.localShock - 14, -45, 30);
        this.localShock = clamp(this.localShock + 6, -45, 30);
        this.lastChargeTick = battleTick;
        this.chargeTargetId = null;
      }
      if (!canCharge && this.state !== 'CHARGE') this.chargeTargetId = null;

      this.steer(tx, ty, { speedMul });
    }
  }
}


// ── Fleet reset ───────────────────────────────────────────────────────────────
function resetFleet() {
  // Full round reset:
  // - clears world/entities
  // - reseeds formations/commander phase state
  // - respawns armies and leaders
  // - recenters camera
  winner    = null;
  statLogged = false;
  roundStartTime = Date.now();
  battleTick = 0;
  selectedUnitId = null;
  teamCommanderState.red = { lastEvalTick: -9999, lastSwitchTick: -9999, shoutFatigue: 0, evalJitter: Math.floor(Math.random() * 90) };
  teamCommanderState.blue = { lastEvalTick: -9999, lastSwitchTick: -9999, shoutFatigue: 0, evalJitter: Math.floor(Math.random() * 90) };
  teamBattleState.red = { phase: 'approach', lineBrokenTicks: 0 };
  teamBattleState.blue = { phase: 'approach', lineBrokenTicks: 0 };
  teamCollapseTicks.red = 0;
  teamCollapseTicks.blue = 0;
  teamMorale.red      = 100; teamMorale.blue      = 100;
  moraleModifier.red  = 0;   moraleModifier.blue  = 0;
  teamLeaders.red     = null; teamLeaders.blue    = null;
  teamCommands.red    = { type: 'HOLD_LINE', label: 'Hold Line', reason: 'steadying the line', affected: 0, until: 0, issuedAt: 0, flankSide: 0 };
  teamCommands.blue   = { type: 'HOLD_LINE', label: 'Hold Line', reason: 'steadying the line', affected: 0, until: 0, issuedAt: 0, flankSide: 0 };
  units.forEach(u => { if (u.body) World.remove(world, u.body); });
  units.length = 0;

  // Horizontal layout: Red at left, Blue at right, ranks spread vertically
  const PAD_Y = 120;
  const PAD_X = Math.max(220, Math.round(WIDTH * 0.13));
  const maxRowsByHeight = Math.max(8, Math.floor((HEIGHT - PAD_Y * 2) / (UNIT_R * 2.4)));
  const preferredRows = Math.ceil(Math.sqrt(UNIT_COUNT * 2.2));
  const ROW_MAX = clamp(preferredRows, 8, maxRowsByHeight);
  const rankGap = UNIT_R * 3.6;
  const rowGap = clamp((HEIGHT - PAD_Y * 2) / ROW_MAX, UNIT_R * 2.5, UNIT_R * 4.8);
  const jitter = () => (Math.random() - 0.5) * 4;
  const formationNames = Object.keys(FORMATIONS);
  const pickFormation = side => {
    // In test mode, blob team uses simple block formation
    if (testModeEnabled && side === testModeBlobTeam) return 'block';
    
    const choice = formationSelection[side];
    if (choice && choice !== 'random' && FORMATIONS[choice]) return choice;
    return formationNames[Math.floor(Math.random() * formationNames.length)];
  };
  teamFormations.red = pickFormation('red');
  teamFormations.blue = pickFormation('blue');
  for (let i = 0; i < UNIT_COUNT; i++) {
    const row  = i % ROW_MAX;
    const rank = Math.floor(i / ROW_MAX);
    const rowCenter = row - (ROW_MAX - 1) / 2;
    const redForm = FORMATIONS[teamFormations.red];
    const blueForm = FORMATIONS[teamFormations.blue];
    const redFx = rank * rankGap * redForm.xMul + Math.abs(rowCenter) * rankGap * redForm.wedge + rowCenter * rowCenter * redForm.curve * 0.42;
    const blueFx = rank * rankGap * blueForm.xMul + Math.abs(rowCenter) * rankGap * blueForm.wedge + rowCenter * rowCenter * blueForm.curve * 0.42;
    const redFy = HEIGHT / 2 + rowCenter * rowGap * redForm.yMul;
    const blueFy = HEIGHT / 2 + rowCenter * rowGap * blueForm.yMul;
    const red  = new Unit(PAD_X + redFx + jitter(), redFy + jitter(), 'red');
    const blue = new Unit(WIDTH - PAD_X - blueFx + jitter(), blueFy + jitter(), 'blue');
    red.rankIndex = blue.rankIndex = rank;
    red.rowIndex  = blue.rowIndex = row;
    red.squadId = Math.floor(i / TUNE.squadSize);
    blue.squadId = Math.floor(i / TUNE.squadSize);
    units.push(red, blue);
  }

  // Lock every unit to a formation slot relative to its side's initial centroid
  updateCentroids();
  for (const u of units) {
    const tc = teamCentroids[u.team];
    u.formationX = u.body.position.x - tc.x;
    u.formationY = u.body.position.y - tc.y;
  }

  // Assign leader: nearest to the middle-front of the formation
  for (const team of ['red', 'blue']) {
    const frontUnits = units.filter(u => u.team === team);
    const leader = frontUnits.reduce((best, u) => {
      const d  = Math.hypot(u.formationX * 1.35, u.formationY);
      const bd = Math.hypot(best.formationX * 1.35, best.formationY);
      return d < bd ? u : best;
    }, frontUnits[0]);
    if (leader) {
      leader.isLeader = true;
      leader.health = Math.round(leader.health * TUNE.leaderHpMul);
      leader.maxHP = leader.health;
      teamLeaders[team] = leader;
    }
  }

  // Fit camera to world width (landscape)
  targetZoom = currentZoom = Math.min(window.innerWidth / WIDTH, window.innerHeight / HEIGHT) * 0.92;
  camX = WIDTH  / 2 - window.innerWidth  / 2 / currentZoom;
  camY = HEIGHT / 2 - window.innerHeight / 2 / currentZoom;
}

// ── Drawing ───────────────────────────────────────────────────────────────────
function drawUnit(ctx, u) {
  // Pure visual representation of one unit: body, ring, HP bar, leader marker, rout glyph.
  let { x, y } = u.body.position;
  const r = u.isLeader ? UNIT_R * 1.5 : UNIT_R;
  // Melee jitter — fast sinusoidal wobble per unit
  if (u.state === 'MELEE') {
    const t = Date.now() * 0.018;
    const id = u.body.id;
    x += Math.sin(t + id * 2.3) * 1.8;
    y += Math.cos(t * 1.2 + id * 1.7) * 1.8;
  }

  if (!u.alive) {
    if (u.deathAlpha <= 0.01) return;
    ctx.globalAlpha = u.deathAlpha * 0.35;
    ctx.fillStyle = '#333';
    ctx.beginPath(); ctx.arc(x, y, r * 0.75, 0, Math.PI * 2); ctx.fill();
    ctx.globalAlpha = 1;
    return;
  }

  // Drop shadow
  ctx.fillStyle = 'rgba(0,0,0,0.28)';
  ctx.beginPath(); ctx.arc(x + 2, y + 3, r, 0, Math.PI * 2); ctx.fill();

  // Body
  let fill, ring;
  if (u.team === 'red') {
    fill = u.state === 'FLEEING' ? '#e07070'
         : u.state === 'CHARGE'  ? '#ff9a00'
         : u.state === 'MELEE'   ? '#ff2200'
         : '#cc2200';
    ring = '#ff7755';
  } else {
    fill = u.state === 'FLEEING' ? '#7070e0'
         : u.state === 'CHARGE'  ? '#55b8ff'
         : u.state === 'MELEE'   ? '#2244ff'
         : '#1133cc';
    ring = '#5588ff';
  }

  ctx.fillStyle = fill;
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();

  // Leader: gold outer ring
  if (u.isLeader) {
    ctx.strokeStyle = '#ffd700';
    ctx.lineWidth = 2.5;
    ctx.beginPath(); ctx.arc(x, y, r + 2, 0, Math.PI * 2); ctx.stroke();
  }

  ctx.strokeStyle = ring;
  ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke();

  // Shine highlight
  ctx.fillStyle = 'rgba(255,255,255,0.18)';
  ctx.beginPath(); ctx.arc(x - r*0.28, y - r*0.28, r * 0.42, 0, Math.PI * 2); ctx.fill();

  // Leader crown symbol
  if (u.isLeader) {
    ctx.fillStyle = '#ffd700';
    ctx.font = `${r + 3}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText('★', x, y - r - 5);
  }

  // Health bar
  const bw = r * 3, bh = 2.5;
  const bx = x - bw/2, by = y - r - 7;
  ctx.fillStyle = 'rgba(0,0,0,0.55)';
  ctx.fillRect(bx - 0.5, by - 0.5, bw + 1, bh + 1);
  const hpColor = u.health > 60 ? '#44dd44' : u.health > 30 ? '#ddcc22' : '#ee2222';
  ctx.fillStyle = hpColor;
  ctx.fillRect(bx, by, bw * (u.health / u.maxHP), bh);

  // Routing arrow
  if (u.state === 'FLEEING') {
    ctx.fillStyle = 'rgba(255,220,40,0.9)';
    ctx.font = `${r + 2}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText('↑', x, by - 3);
  }
}

function drawCommandVisuals(ctx, team) {
  // Renders command aura pulse + floating shout card near leader.
  const leader = getCommandLeader(team);
  if (!leader) return;
  const cmd = teamCommands[team];
  const age = battleTick - cmd.issuedAt;
  const activeShout = cmd.type !== 'NONE' && age >= 0 && age < TUNE.commandVisualFrames;
  const color = team === 'red' ? '255,120,90' : '120,170,255';

  if (DEBUG_VISUALS && cmd.type !== 'NONE') {
    ctx.strokeStyle = `rgba(${color},0.18)`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(leader.body.position.x, leader.body.position.y, TUNE.commandRadius, 0, Math.PI * 2);
    ctx.stroke();
  }

  if (!activeShout) return;

  const pulse = 1 + age / TUNE.commandVisualFrames;
  ctx.strokeStyle = `rgba(${color},${0.42 - age / TUNE.commandVisualFrames * 0.34})`;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(leader.body.position.x, leader.body.position.y, TUNE.commandRadius * pulse, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = team === 'red' ? 'rgba(60,0,0,0.92)' : 'rgba(10,20,60,0.92)';
  ctx.fillRect(leader.body.position.x - 116, leader.body.position.y - 98, 232, 66);
  ctx.strokeStyle = team === 'red' ? '#ff8f76' : '#8eb7ff';
  ctx.lineWidth = 2;
  ctx.strokeRect(leader.body.position.x - 116, leader.body.position.y - 98, 232, 66);
  ctx.fillStyle = '#fff';
  ctx.font = 'bold 14px monospace';
  ctx.textAlign = 'center';
  ctx.fillText(cmd.label.toUpperCase(), leader.body.position.x, leader.body.position.y - 78);
  ctx.font = '11px monospace';
  ctx.fillText(`Reason: ${cmd.reason}`, leader.body.position.x, leader.body.position.y - 61);
  ctx.fillText(`Affecting: ${cmd.affected} troops`, leader.body.position.x, leader.body.position.y - 45);
}

function drawDebugVisuals(ctx) {
  // Diagnostics overlay for movement reasoning:
  // - slot linkage
  // - enemy target linkage
  // - charge indicator
  if (!DEBUG_VISUALS) return;

  for (const u of units) {
    if (!u.alive) continue;
    const tc = teamCentroids[u.team];
    const slotX = tc.x + u.formationX;
    const slotY = tc.y + u.formationY;

    ctx.strokeStyle = u.team === 'red' ? 'rgba(255,120,90,0.15)' : 'rgba(120,170,255,0.15)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(u.body.position.x, u.body.position.y);
    ctx.lineTo(slotX, slotY);
    ctx.stroke();

    ctx.fillStyle = u.team === 'red' ? 'rgba(255,160,120,0.22)' : 'rgba(150,190,255,0.22)';
    ctx.fillRect(slotX - 2, slotY - 2, 4, 4);

    if (u.enemy && u.enemy.alive && u.enemy.state !== 'FLEEING') {
      ctx.strokeStyle = u.lockedEnemy === u.enemy ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.12)';
      ctx.beginPath();
      ctx.moveTo(u.body.position.x, u.body.position.y);
      ctx.lineTo(u.enemy.body.position.x, u.enemy.body.position.y);
      ctx.stroke();
    }

    if (u.state === 'CHARGE') {
      ctx.strokeStyle = 'rgba(255,210,90,0.75)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(u.body.position.x, u.body.position.y, UNIT_R * 2, 0, Math.PI * 2);
      ctx.stroke();
    }
  }
}

function getSelectedUnit() {
  // Selection lookup by Matter body id.
  return units.find(u => u.body.id === selectedUnitId) || null;
}

function drawSelectedUnitHighlight(ctx) {
  // Draws ring under selected unit for quick on-field identification.
  const u = getSelectedUnit();
  if (!u || !u.alive) return;
  const { x, y } = u.body.position;
  ctx.strokeStyle = 'rgba(255,255,120,0.95)';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(x, y, (u.isLeader ? UNIT_R * 1.5 : UNIT_R) + 6, 0, Math.PI * 2);
  ctx.stroke();
}

function updateSelectedUnitPanel() {
  // Populates inspector cards with current tactical/debug fields for selected unit.
  const els = [
    document.getElementById('selectedUnitInfo'),
    document.getElementById('selectedUnitSticky')
  ].filter(Boolean);
  if (!els.length) return;
  const u = getSelectedUnit();
  if (!u) {
    for (const el of els) {
      el.innerHTML = 'Click a unit to inspect its state, morale, target, and command reach.';
    }
    return;
  }

  const enemy = u.enemy && u.enemy.alive ? `${u.enemy.team}#${u.enemy.body.id}` : 'none';
  const inCommand = isCommandActiveForUnit(u) ? 'yes' : 'no';
  const shock = Math.round(u.localShock);
  const health = Math.round(u.health);
  const stamina = Math.round(u.stamina);
  const role = (() => {
    const front = getFormationFront(u.team);
    const attackDir = u.team === 'red' ? 1 : -1;
    const frontness = attackDir * u.formationX;
    if (frontness > front - UNIT_R * 3) return 'front';
    if (frontness > front - UNIT_R * 7) return 'support';
    return 'rear';
  })();

  const html = [
    `<strong>${u.team.toUpperCase()} #${u.body.id}</strong>${u.isLeader ? ' · General' : ''}`,
    `State: ${u.state} · Role: ${role}`,
    `HP: ${health}/${u.maxHP} · Stamina: ${stamina}`,
    `Shock: ${shock} · Locked: ${u.lockedEnemy ? 'yes' : 'no'}`,
    `Target: ${enemy}`,
    `Command in range: ${inCommand} · Team cmd: ${teamCommands[u.team].label}`,
    `Slot: ${Math.round(u.formationX)}, ${Math.round(u.formationY)}`
  ].join('<br>');
  for (const el of els) el.innerHTML = html;
}

function drawHUD(ctx) {
  // Top/bottom battle HUD: team status, commands, line integrity, controls, winner banner.
  const W = render.options.width;
  const H = render.options.height;

  const redAlive  = units.filter(u => u.team === 'red'  && u.alive).length;
  const blueAlive = units.filter(u => u.team === 'blue' && u.alive).length;
  const redFleeing  = teamMorale.red  < TUNE.fleeAt;
  const blueFleeing = teamMorale.blue < TUNE.fleeAt;
  const elapsed   = Math.round((Date.now() - roundStartTime) / 1000);
  const redIntegrity = Math.round(getLineIntegrity('red'));
  const blueIntegrity = Math.round(getLineIntegrity('blue'));

  // Top bar
  ctx.fillStyle = 'rgba(0,0,0,0.68)';
  ctx.fillRect(0, 0, W, 82);

  ctx.font = 'bold 15px monospace';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#ff4422';
  ctx.fillText(`× RED  [${redAlive}]  STR:${teamMorale.red}%${redFleeing ? '  ROUTING' : ''}`, 16, 30);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#4477ff';
  ctx.fillText(`${blueFleeing ? 'ROUTING  ' : ''}STR:${teamMorale.blue}%  [${blueAlive}]  BLUE ×`, W - 16, 30);

  ctx.textAlign = 'center';
  ctx.fillStyle = '#ddd';
  ctx.fillText(`${elapsed}s`, W / 2, 30);

  ctx.font = '10px monospace';
  ctx.fillStyle = '#555';
  ctx.fillText(`Q/E: Zoom  ·  WASD/Drag: Pan  ·  R: Settings  ·  G: Debug  ·  [ / ] Speed ${getSimSpeed()}x`, W / 2, 78);

  ctx.font = '11px monospace';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#ffad99';
  ctx.fillText(`Form: ${FORMATIONS[teamFormations.red].name}  ·  Cmd: ${teamCommands.red.label}  ·  Line ${redIntegrity}%`, 16, 46);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#9fc0ff';
  ctx.fillText(`Line ${blueIntegrity}%  ·  Cmd: ${teamCommands.blue.label}  ·  Form: ${FORMATIONS[teamFormations.blue].name}`, W - 16, 46);

  ctx.textAlign = 'left';
  ctx.fillStyle = '#ffad99';
  ctx.fillText(`Red Cmd: ${teamCommands.red.label} | Reason: ${teamCommands.red.reason} | ${teamCommands.red.affected} troops`, 16, 60);
  ctx.fillStyle = '#9fc0ff';
  ctx.fillText(`Blue Cmd: ${teamCommands.blue.label} | Reason: ${teamCommands.blue.reason} | ${teamCommands.blue.affected} troops`, 16, 72);

  // Bottom legend
  ctx.textAlign = 'left';
  ctx.font = '11px monospace';
  ctx.fillStyle = '#ff2200'; ctx.fillText('● Melee',   16, H - 12);
  ctx.fillStyle = '#ff9a00'; ctx.fillText('● Charge',  76, H - 12);
  ctx.fillStyle = '#e07070'; ctx.fillText('● Routing', 146, H - 12);
  ctx.fillStyle = '#cc2200'; ctx.fillText('● Advance', 222, H - 12);

  // Stats panel (top-right corner, small)
  const totalRed  = units.filter(u => u.team === 'red').length;
  const totalBlue = units.filter(u => u.team === 'blue').length;
  const deadRed   = totalRed  - redAlive;
  const deadBlue  = totalBlue - blueAlive;
  ctx.textAlign = 'right';
  ctx.fillStyle = 'rgba(255,255,255,0.3)';
  ctx.font = '10px monospace';
  ctx.fillText(`losses: R ${deadRed}  B ${deadBlue}`, W - 16, 62);

  // ── TACTICAL METRICS PANEL ─────────────────────────────────────────────────
  // Display detailed cohesion, engagement, and fragmentation statistics
  if (!winner) {
    const panelW = 520;
    const panelH = 260;
    const panelX = W - panelW - 16;
    const panelY = 90;
    
    ctx.fillStyle = 'rgba(0, 0, 0, 0.75)';
    ctx.fillRect(panelX, panelY, panelW, panelH);
    ctx.strokeStyle = 'rgba(100, 100, 100, 0.6)';
    ctx.lineWidth = 1;
    ctx.strokeRect(panelX, panelY, panelW, panelH);
    
    ctx.font = 'bold 12px monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#aaa';
    ctx.fillText('TACTICAL METRICS', panelX + 8, panelY + 16);
    
    let y = panelY + 32;
    const lineH = 20;
    
    // Red team metrics
    ctx.fillStyle = '#ff6644';
    ctx.font = 'bold 11px monospace';
    ctx.fillText('RED', panelX + 8, y);
    
    y += lineH;
    const redStats = battleStats.red;
    ctx.fillStyle = '#ffaa77';
    ctx.font = '10px monospace';
    ctx.fillText(`Cohesion: ${(redStats.cohesion * 100).toFixed(0)}% | Fragments: ${redStats.fragmentCount}`, panelX + 12, y);
    
    y += lineH;
    ctx.fillText(`Engagement: ${(redStats.engagementRatio * 100).toFixed(0)}% | Isolated: ${redStats.isolatedCount}`, panelX + 12, y);
    
    y += lineH;
    ctx.fillText(`Combat Density: ${redStats.combatDensity.toFixed(2)} | Flank Exposed: ${(redStats.flankExposure * 100).toFixed(0)}%`, panelX + 12, y);
    
    y += lineH;
    ctx.fillText(`Leader Vision: ${(redStats.leaderVisionRatio * 100).toFixed(0)}% | Spread: ${Math.round(redStats.spreadDeviation)}`, panelX + 12, y);
    
    y += lineH;
    ctx.fillText(`Damage Balance (EMA): ${redStats.damageBalance.toFixed(1)}`, panelX + 12, y);
    
    // Blue team metrics
    y += lineH + 8;
    ctx.fillStyle = '#4488ff';
    ctx.font = 'bold 11px monospace';
    ctx.fillText('BLUE', panelX + 8, y);
    
    y += lineH;
    const blueStats = battleStats.blue;
    ctx.fillStyle = '#77aaff';
    ctx.font = '10px monospace';
    ctx.fillText(`Cohesion: ${(blueStats.cohesion * 100).toFixed(0)}% | Fragments: ${blueStats.fragmentCount}`, panelX + 12, y);
    
    y += lineH;
    ctx.fillText(`Engagement: ${(blueStats.engagementRatio * 100).toFixed(0)}% | Isolated: ${blueStats.isolatedCount}`, panelX + 12, y);
    
    y += lineH;
    ctx.fillText(`Combat Density: ${blueStats.combatDensity.toFixed(2)} | Flank Exposed: ${(blueStats.flankExposure * 100).toFixed(0)}%`, panelX + 12, y);
    
    y += lineH;
    ctx.fillText(`Leader Vision: ${(blueStats.leaderVisionRatio * 100).toFixed(0)}% | Spread: ${Math.round(blueStats.spreadDeviation)}`, panelX + 12, y);
    
    y += lineH;
    ctx.fillText(`Damage Balance (EMA): ${blueStats.damageBalance.toFixed(1)}`, panelX + 12, y);
  }

  // Winner banner
  if (winner) {
    if (!statLogged) {
      GlobalStats.totalRounds++;
      if (winner === 'RED') GlobalStats.winsRed++; else GlobalStats.winsBlue++;
      GlobalStats.durations.push(Date.now() - roundStartTime);
      saveStats();
      statLogged = true;
    }
    ctx.fillStyle = 'rgba(0,0,0,0.78)';
    ctx.fillRect(W/2 - 230, H/2 - 52, 460, 104);
    ctx.strokeStyle = winner === 'RED' ? '#ff4422' : '#4477ff';
    ctx.lineWidth = 2;
    ctx.strokeRect(W/2 - 230, H/2 - 52, 460, 104);
    ctx.fillStyle = winner === 'RED' ? '#ff4422' : '#4477ff';
    ctx.font = 'bold 34px monospace';
    ctx.textAlign = 'center';
    ctx.fillText(`${winner} VICTORIOUS`, W / 2, H/2 + 10);
    ctx.font = '13px monospace';
    ctx.fillStyle = '#999';
    ctx.fillText('Press R to fight again', W / 2, H/2 + 36);
  }
}

function refreshInfoPanel() {
  // Updates compact "How This Works" live team summary lines.
  const redInfo = document.getElementById('infoRed');
  const blueInfo = document.getElementById('infoBlue');
  if (!redInfo || !blueInfo) return;

  const redLeader = teamLeaders.red && teamLeaders.red.alive ? 'Leader alive' : 'Leader down';
  const blueLeader = teamLeaders.blue && teamLeaders.blue.alive ? 'Leader alive' : 'Leader down';
  
  let redText, blueText;
  if (testModeEnabled && 'red' === testModeBlobTeam) {
    redText = `${FORMATIONS[teamFormations.red].name} · 🌊 BLOB MODE (no AI) · Line ${Math.round(getLineIntegrity('red'))}% · ${redLeader}`;
  } else {
    redText = `${FORMATIONS[teamFormations.red].name} · ${teamCommands.red.label} (${teamCommands.red.reason}, ${teamCommands.red.affected} troops) · Line ${Math.round(getLineIntegrity('red'))}% · ${redLeader}`;
  }
  
  if (testModeEnabled && 'blue' === testModeBlobTeam) {
    blueText = `${FORMATIONS[teamFormations.blue].name} · 🌊 BLOB MODE (no AI) · Line ${Math.round(getLineIntegrity('blue'))}% · ${blueLeader}`;
  } else {
    blueText = `${FORMATIONS[teamFormations.blue].name} · ${teamCommands.blue.label} (${teamCommands.blue.reason}, ${teamCommands.blue.affected} troops) · Line ${Math.round(getLineIntegrity('blue'))}% · ${blueLeader}`;
  }
  
  redInfo.textContent = redText;
  blueInfo.textContent = blueText;
  updateSelectedUnitPanel();
}

// ── Settings overlay ──────────────────────────────────────────────────────────
const overlay = document.createElement('div');
overlay.style.cssText = [
  'display:none', 'position:fixed', 'top:50%', 'left:50%',
  'transform:translate(-50%,-50%)', 'background:rgba(8,18,4,0.96)',
  'border:2px solid #44aa44', 'padding:24px', 'border-radius:10px',
  'color:#fff', 'font-family:monospace', 'min-width:330px',
  'text-align:center', 'z-index:100', 'box-shadow:0 0 40px rgba(0,180,0,0.25)',
].join(';');
function sliderRow(id, label, min, max, step, val, fmt) {
  // HTML helper for settings sliders.
  return `<div style="margin-bottom:12px;text-align:left">
    <label style="font-size:12px;color:#aaa">${label}: <span id="val${id}" style="color:#88ff44">${fmt(val)}</span></label>
    <input type="range" id="sl${id}" min="${min}" max="${max}" step="${step}" value="${val}"
      style="width:100%;margin-top:4px;accent-color:#44aa44">
  </div>`;
}
overlay.innerHTML = `
  <h2 style="color:#88ff44;margin-bottom:16px;font-size:17px">⚔ BATTLE CONFIG</h2>
  ${sliderRow('Units','Units per side',1,500,1,UNIT_COUNT,v=>v)}
  <div style="margin-bottom:8px;text-align:left;font-size:11px;color:#7aa97a;text-transform:uppercase;letter-spacing:1px">Formation Presets</div>
  <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px">
    <label style="font-size:12px;color:#aaa">Red formation
      <select id="selRedForm" style="width:100%;margin-top:4px;padding:5px;background:#142414;color:#d4f5d4;border:1px solid #2e5a2e;border-radius:4px">
        <option value="random">Random each round</option>
        <option value="line">Line</option>
        <option value="block">Block</option>
        <option value="wedge">Wedge</option>
        <option value="crescent">Crescent</option>
      </select>
    </label>
    <label style="font-size:12px;color:#aaa">Blue formation
      <select id="selBlueForm" style="width:100%;margin-top:4px;padding:5px;background:#142414;color:#d4f5d4;border:1px solid #2e5a2e;border-radius:4px">
        <option value="random">Random each round</option>
        <option value="line">Line</option>
        <option value="block">Block</option>
        <option value="wedge">Wedge</option>
        <option value="crescent">Crescent</option>
      </select>
    </label>
  </div>
  <hr style="border-color:#2a4a2a;margin:10px 0">
  <div style="font-size:11px;color:#7aa97a;text-transform:uppercase;letter-spacing:1px;margin-bottom:8px">TEST MODE: AI vs Blob</div>
  <label style="display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:12px;color:#aaa;cursor:pointer">
    <input type="checkbox" id="testModeToggle" style="cursor:pointer;width:16px;height:16px;accent-color:#44aa44">
    Enable Test Mode (Commands vs Simple Swarm)
  </label>
  <div id="testModeOptions" style="display:none;margin-bottom:12px;padding:8px;background:rgba(68,170,68,0.1);border-radius:4px;border:1px solid #2e5a2e">
    <div style="font-size:11px;color:#7aa97a;margin-bottom:6px;text-transform:uppercase;letter-spacing:0.5px">Blob Team (no AI):</div>
    <label style="display:flex;align-items:center;gap:8px;margin-bottom:4px;font-size:12px;color:#aaa;cursor:pointer">
      <input type="radio" name="blobTeam" value="red" style="cursor:pointer;width:14px;height:14px;accent-color:#44aa44">
      Red (Blue has commands)
    </label>
    <label style="display:flex;align-items:center;gap:8px;font-size:12px;color:#aaa;cursor:pointer">
      <input type="radio" name="blobTeam" value="blue" checked style="cursor:pointer;width:14px;height:14px;accent-color:#44aa44">
      Blue (Red has commands)
    </label>
  </div>
  <hr style="border-color:#2a4a2a;margin:10px 0">
  <div style="font-size:11px;color:#556;margin-bottom:8px;text-transform:uppercase;letter-spacing:1px">Combat Tuning</div>
  ${sliderRow('Speed','Unit speed',0.5,5,0.1,TUNE.speed,v=>v.toFixed(1))}
  ${sliderRow('Dmg','Melee damage/frame',0.05,1.0,0.01,TUNE.meleeDmg,v=>v.toFixed(2))}
  ${sliderRow('HP','HP per unit',20,300,5,TUNE.unitHP,v=>v)}
  ${sliderRow('FleeAt','Route below % strength',10,90,5,TUNE.fleeAt,v=>v+'%')}
  ${sliderRow('RallyAt','Rally above % strength',10,95,5,TUNE.rallyAt,v=>v+'%')}
  <hr style="border-color:#2a4a2a;margin:10px 0">
  <div style="margin-bottom:10px;text-align:left;font-size:11px;color:#666">
    Rounds: Red <span id="statR">0</span> — Blue <span id="statB">0</span> &nbsp;|&nbsp; Total: <span id="statT">0</span>
  </div>
  <button id="btnStart" style="padding:11px 20px;font-size:15px;background:#44aa44;color:#fff;border:none;border-radius:6px;cursor:pointer;width:100%;font-weight:bold;margin-bottom:8px">▶ START BATTLE</button>
  <button id="btnTestRun" style="padding:8px 15px;font-size:12px;background:#6644cc;color:#fff;border:none;border-radius:4px;cursor:pointer;width:100%;margin-bottom:8px">⚡ RUN AUTO-TEST (5x)</button>
  <button id="btnClear" style="padding:5px;font-size:11px;background:#553333;color:#fff;border:none;border-radius:4px;cursor:pointer;width:100%">RESET STATISTICS</button>
`;
document.body.appendChild(overlay);
const redFormSelect = document.getElementById('selRedForm');
const blueFormSelect = document.getElementById('selBlueForm');
if (redFormSelect) redFormSelect.value = formationSelection.red;
if (blueFormSelect) blueFormSelect.value = formationSelection.blue;

function refreshOverlayStats() {
  // Refreshes persisted scoreboard numbers in settings overlay.
  const r = document.getElementById('statR'); if (r) r.textContent = GlobalStats.winsRed;
  const b = document.getElementById('statB'); if (b) b.textContent = GlobalStats.winsBlue;
  const t = document.getElementById('statT'); if (t) t.textContent = GlobalStats.totalRounds;
}

function wireSlider(id, parse, apply) {
  // Shared slider wiring helper for parse -> display -> apply flow.
  document.getElementById('sl' + id).addEventListener('input', e => {
    const v = parse(e.target.value);
    document.getElementById('val' + id).textContent = typeof v === 'number' && !Number.isInteger(v) ? v.toFixed(id === 'Dmg' ? 2 : 1) : v;
    apply(v);
  });
}
wireSlider('Units',   parseInt,   v => { UNIT_COUNT = v; });
wireSlider('Speed',   parseFloat, v => { TUNE.speed = v; });
wireSlider('Dmg',     parseFloat, v => { TUNE.meleeDmg = v; });
wireSlider('HP',      parseInt,   v => { TUNE.unitHP = v; });
wireSlider('FleeAt',  parseInt,   v => { TUNE.fleeAt = v; });
wireSlider('RallyAt', parseInt,   v => { TUNE.rallyAt = v; });
document.getElementById('btnStart').addEventListener('click', () => {
  if (redFormSelect) formationSelection.red = redFormSelect.value;
  if (blueFormSelect) formationSelection.blue = blueFormSelect.value;
  overlay.style.display = 'none';
  resetFleet();
  refreshInfoPanel();
});
document.getElementById('btnClear').addEventListener('click', () => {
  GlobalStats = { totalRounds: 0, winsRed: 0, winsBlue: 0, durations: [], totalKills: 0 };
  saveStats();
  refreshOverlayStats();
});
document.getElementById('btnTestRun').addEventListener('click', () => {
  runAutoTest();
});

// ── AUTO TEST RUNNER ──────────────────────────────────────────────────────────
// Run multiple battles with different army sizes and collect metrics
let testRunning = false;
let testBattleCount = 0;
let testResults = [];

function runAutoTest() {
  if (testRunning) return;
  testRunning = true;
  testBattleCount = 0;
  testResults = [];
  overlay.style.display = 'none';
  
  console.log('═══════════════════════════════════════════════════════════');
  console.log('  AUTO-TEST: AI vs BLOB (5 battles with varying sizes)');
  console.log('═══════════════════════════════════════════════════════════');
  
  runNextAutoTestBattle();
}

function runNextAutoTestBattle() {
  if (testBattleCount >= 5) {
    // Analysis complete
    console.log('═══════════════════════════════════════════════════════════');
    console.log('  TEST COMPLETE - ANALYSIS');
    console.log('═══════════════════════════════════════════════════════════');
    
    testResults.forEach((r, idx) => {
      console.log(`\n▼ BATTLE ${idx + 1}: ${r.unitCount} units/side (${r.duration}s)`);
      console.log(`  Winner: ${r.winner === 'RED' ? '🔴 RED' : '🔵 BLUE'}`);
      console.log(`  Red  - Cohesion: ${r.redStats.cohesion}% | Fragments: ${r.redStats.fragmentCount} | Engagement: ${r.redStats.engagementRatio}%`);
      console.log(`  Blue - Cohesion: ${r.blueStats.cohesion}% | Fragments: ${r.blueStats.fragmentCount} | Engagement: ${r.blueStats.engagementRatio}%`);
      console.log(`  Red Combat Density: ${r.redStats.combatDensity.toFixed(2)} | Blue: ${r.blueStats.combatDensity.toFixed(2)}`);
      console.log(`  Red Flank Exposed: ${r.redStats.flankExposure}% | Blue: ${r.blueStats.flankExposure}%`);
    });
    
    const redWins = testResults.filter(r => r.winner === 'RED').length;
    const blueWins = testResults.filter(r => r.winner === 'BLUE').length;
    console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
    console.log(`SUMMARY: RED ${redWins}-${blueWins} BLUE (AI win rate: ${(redWins * 20).toFixed(0)}%)`);
    console.log(`━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
    
    testRunning = false;
    return;
  }
  
  // Run battle with varying unit count
  const sizes = [40, 60, 80, 100, 120];
  UNIT_COUNT = sizes[testBattleCount];
  testModeEnabled = true;
  testModeBlobTeam = 'blue';  // Blue is blob, Red is AI
  testModeCommandTeam = 'red';
  
  console.log(`\n⚙️  Battle ${testBattleCount + 1}: Starting ${UNIT_COUNT} units/side...`);
  resetFleet();
  refreshInfoPanel();
  
  // Wait for battle to complete
  const checkBattle = setInterval(() => {
    if (winner) {
      clearInterval(checkBattle);
      recordTestBattle(UNIT_COUNT, winner);
      testBattleCount++;
      setTimeout(runNextAutoTestBattle, 500);
    }
  }, 100);
}

function recordTestBattle(unitCount, winnerTeam) {
  // Capture final metrics when battle ends
  const duration = Math.round((Date.now() - roundStartTime) / 1000);
  const redAlive = units.filter(u => u.team === 'red' && u.alive).length;
  const blueAlive = units.filter(u => u.team === 'blue' && u.alive).length;
  
  testResults.push({
    unitCount,
    winner: winnerTeam,
    duration,
    redAlive,
    blueAlive,
    redStats: {
      cohesion: Math.round(battleStats.red.cohesion * 100),
      fragmentCount: battleStats.red.fragmentCount,
      engagementRatio: Math.round(battleStats.red.engagementRatio * 100),
      combatDensity: battleStats.red.combatDensity,
      flankExposure: Math.round(battleStats.red.flankExposure * 100),
    },
    blueStats: {
      cohesion: Math.round(battleStats.blue.cohesion * 100),
      fragmentCount: battleStats.blue.fragmentCount,
      engagementRatio: Math.round(battleStats.blue.engagementRatio * 100),
      combatDensity: battleStats.blue.combatDensity,
      flankExposure: Math.round(battleStats.blue.flankExposure * 100),
    }
  });
  
  console.log(`✓ Battle ${testBattleCount + 1} ended: ${winnerTeam} wins (${redAlive}/${unitCount} vs ${blueAlive}/${unitCount})`);
}

document.getElementById('testModeToggle').addEventListener('change', e => {
  testModeEnabled = e.target.checked;
  document.getElementById('testModeOptions').style.display = testModeEnabled ? 'block' : 'none';
});

document.querySelectorAll('input[name="blobTeam"]').forEach(radio => {
  radio.addEventListener('change', e => {
    if (e.target.checked) {
      testModeBlobTeam = e.target.value;
      testModeCommandTeam = e.target.value === 'red' ? 'blue' : 'red';
    }
  });
});

// ── Camera ────────────────────────────────────────────────────────────────────
let currentZoom = 0.44, targetZoom = 0.44;
let camX = WIDTH / 2 - window.innerWidth / 2 / currentZoom;
let camY = HEIGHT / 2 - window.innerHeight / 2 / currentZoom;
let lastManualPan = 0;

function updateCamera() {
  // Camera model:
  // - smooth zoom interpolation
  // - gentle auto-follow when user isn't manually panning
  // - hard world bounds clamp
  if (Math.abs(currentZoom - targetZoom) > 0.001) {
    const ow = window.innerWidth / currentZoom, oh = window.innerHeight / currentZoom;
    currentZoom += (targetZoom - currentZoom) * 0.12;
    const nw = window.innerWidth / currentZoom, nh = window.innerHeight / currentZoom;
    camX += (ow - nw) / 2;
    camY += (oh - nh) / 2;
  }

  // Auto-follow battle centroid
  if (Date.now() - lastManualPan > 3000 && !winner) {
    const alive = units.filter(u => u.alive);
    if (alive.length > 0) {
      const ax = alive.reduce((s, u) => s + u.body.position.x, 0) / alive.length;
      const ay = alive.reduce((s, u) => s + u.body.position.y, 0) / alive.length;
      camX += (ax - window.innerWidth / 2 / currentZoom - camX) * 0.05;
      camY += (ay - window.innerHeight / 2 / currentZoom - camY) * 0.05;
    }
  }

  camX = Math.max(-500, Math.min(camX, WIDTH  + 500 - window.innerWidth  / currentZoom));
  camY = Math.max(-500, Math.min(camY, HEIGHT + 500 - window.innerHeight / currentZoom));

  Render.lookAt(render, {
    min: { x: camX, y: camY },
    max: { x: camX + window.innerWidth / currentZoom, y: camY + window.innerHeight / currentZoom }
  });
}

// ── Main render loop (drawing only — AI runs in physics loop) ─────────────────
// Rendering is decoupled from simulation stepping:
// this callback only draws current world state and UI every frame.
Events.on(render, 'afterRender', () => {
  const ctx = render.context;

  // World-space render (apply camera transform)
  const bounds = render.bounds;
  const sx = render.options.width  / (bounds.max.x - bounds.min.x);
  const sy = render.options.height / (bounds.max.y - bounds.min.y);

  // Fill entire canvas with field colour so no black shows outside world bounds
  ctx.fillStyle = '#2d4a1a';
  ctx.fillRect(0, 0, render.options.width, render.options.height);

  ctx.save();
  ctx.scale(sx, sy);
  ctx.translate(-bounds.min.x, -bounds.min.y);

  ctx.drawImage(groundCanvas, 0, 0);
  drawDebugVisuals(ctx);
  units.forEach(u => drawUnit(ctx, u));
  drawSelectedUnitHighlight(ctx);
  drawCommandVisuals(ctx, 'red');
  drawCommandVisuals(ctx, 'blue');

  ctx.restore();

  drawHUD(ctx);
  refreshInfoPanel();
  updateCamera();
});

// ── Input ─────────────────────────────────────────────────────────────────────
// Keyboard controls:
// - R toggles settings
// - Q/E zoom
// - WASD pan
// - [ ] sim speed
// - G debug overlays
// - Space pause
const keys = {};
document.addEventListener('keydown', e => {
  keys[e.key] = true;
  if (e.key === 'r' || e.key === 'R') {
    if (overlay.style.display === 'none') {
      overlay.style.display = 'block';
      refreshOverlayStats();
    } else {
      overlay.style.display = 'none';
    }
  }
  if (e.key === 'Escape') overlay.style.display = 'none';
  if (e.key === 'q' || e.key === 'Q') { targetZoom = Math.min(3, targetZoom + 0.15); lastManualPan = Date.now(); }
  if (e.key === 'e' || e.key === 'E') { targetZoom = Math.max(0.1, targetZoom - 0.15); lastManualPan = Date.now(); }
  if (e.key === 'g' || e.key === 'G') DEBUG_VISUALS = !DEBUG_VISUALS;
  if (e.key === '[') simSpeedIndex = Math.max(0, simSpeedIndex - 1);
  if (e.key === ']') simSpeedIndex = Math.min(SIM_SPEEDS.length - 1, simSpeedIndex + 1);
  if (e.key === ' ')                    isPaused = !isPaused;
});
document.addEventListener('keyup', e => { keys[e.key] = false; });

setInterval(() => {
  const spd = 18 / currentZoom;
  if (keys['w'] || keys['W']) { camY -= spd; lastManualPan = Date.now(); }
  if (keys['s'] || keys['S']) { camY += spd; lastManualPan = Date.now(); }
  if (keys['a'] || keys['A']) { camX -= spd; lastManualPan = Date.now(); }
  if (keys['d'] || keys['D']) { camX += spd; lastManualPan = Date.now(); }
}, 16);

// Mouse drag pan
// Left click both starts drag and performs nearest-unit selection for inspector.
let drag = false, dsx = 0, dsy = 0, dcx = 0, dcy = 0;
canvas.addEventListener('mousedown', e => {
  if (e.button !== 0) return;
  drag = true; dsx = e.clientX; dsy = e.clientY; dcx = camX; dcy = camY;
  const wx = render.bounds.min.x + e.clientX / render.options.width * (render.bounds.max.x - render.bounds.min.x);
  const wy = render.bounds.min.y + e.clientY / render.options.height * (render.bounds.max.y - render.bounds.min.y);
  let best = null;
  let bestDist = UNIT_R * 3.2;
  for (const u of units) {
    if (!u.alive) continue;
    const d = Math.hypot(u.body.position.x - wx, u.body.position.y - wy);
    if (d < bestDist) {
      best = u;
      bestDist = d;
    }
  }
  selectedUnitId = best ? best.body.id : null;
  updateSelectedUnitPanel();
});
canvas.addEventListener('mousemove', e => {
  if (!drag) return;
  camX = dcx - (e.clientX - dsx) / currentZoom;
  camY = dcy - (e.clientY - dsy) / currentZoom;
  lastManualPan = Date.now();
});
canvas.addEventListener('mouseup', () => { drag = false; });
canvas.addEventListener('wheel', e => {
  targetZoom = Math.max(0.1, Math.min(3, targetZoom - e.deltaY * 0.001));
  e.preventDefault();
}, { passive: false });

window.addEventListener('resize', () => {
  render.options.width  = canvas.width  = window.innerWidth;
  render.options.height = canvas.height = window.innerHeight;
});

// ── Boot ──────────────────────────────────────────────────────────────────────
// Time-accumulator loop: compensates for throttled setInterval in preview iframes
// This keeps simulation deterministic-ish across variable frame scheduling:
// elapsed wall time is accumulated and converted into bounded fixed-timestep steps.
const TICK_MS = 1000 / 60;
let _lastTime = Date.now();
let _simCarry = 0;
setInterval(() => {
  const now = Date.now();
  const elapsed = now - _lastTime;
  _lastTime = now;
  _simCarry += elapsed * getSimSpeed();
  const steps = Math.min(Math.floor(_simCarry / TICK_MS), 60);
  if (steps > 0) _simCarry -= steps * TICK_MS;
  for (let i = 0; i < steps; i++) {
    if (!isPaused && !winner) {
      battleTick++;
      updateCentroids();
      updateBattlePhaseState();
      updateTeamSignals();  // Maintain smoothed signals for command AI
      updateRoutCollapseState();
      updateTeamCommand('red');
      updateTeamCommand('blue');
      units.forEach(u => u.update());
      Engine.update(engine, TICK_MS);
    }
  }
  // Winner check once per render frame
  if (!winner && units.length > 0) {
    const ra = units.filter(u => u.team === 'red'  && u.alive).length;
    const ba = units.filter(u => u.team === 'blue' && u.alive).length;
    if (ra === 0) winner = 'BLUE';
    else if (ba === 0) winner = 'RED';
    else if (teamCollapseTicks.red >= TUNE.collapseConfirmTicks && teamCollapseTicks.blue < TUNE.collapseConfirmTicks) winner = 'BLUE';
    else if (teamCollapseTicks.blue >= TUNE.collapseConfirmTicks && teamCollapseTicks.red < TUNE.collapseConfirmTicks) winner = 'RED';
  }
  Render.world(render);
}, 16);
resetFleet();
refreshInfoPanel();
