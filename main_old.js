// ═══════════════════════════════════════════════════════════════════════════════
// Land Battle Simulator — Regiment Edition
// Total War–style regiment blocks: move, clash, flank, rout
// ═══════════════════════════════════════════════════════════════════════════════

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
// Shield Wall metrics — tracks whether line warfare mechanics are functioning correctly
function makeTeamStats() {
  return {
    // ── Line Health ──
    lineRatio: 0,       // % of alive units that have inLine=true (higher = shield wall holding)
    avgNeighbors: 0,    // average neighbor count (L+R). 2.0 = perfect interior line
    isolatedCount: 0,   // units with 0 neighbors and 0 nearby allies
    
    // ── Combat State Distribution ──
    stateDist: { FORM_UP: 0, BRACE: 0, PUSH: 0, FIGHT: 0, FLANK: 0, CHARGE: 0, FLEEING: 0, IDLE: 0 },
    engagementRatio: 0, // % in PUSH+FIGHT+CHARGE (actively fighting)
    
    // ── Push Mechanics ──
    avgPushWeight: 0,   // average pushWeight of front-line units (higher = rear ranks supporting)
    pushWinning: 0,     // % of push-engaged units whose pushWeight > enemy's (who's shoving who)
    
    // ── Facing & Damage ──
    dmgDealtFront: 0,   // damage dealt to enemy front arc (normal)
    dmgDealtFlank: 0,   // damage dealt to enemy side/rear arcs (bonus damage)
    dmgTakenFront: 0,   // damage taken from front (expected)
    dmgTakenFlank: 0,   // damage taken from side/rear (bad — means being flanked)
    flankKills: 0,      // kills from side/rear hits (decisive flanking impact)
    
    // ── Morale & Cohesion ──
    avgPersonalMorale: 0,  // average personalMorale across army
    flankExposure: 0,      // % of units with enemiesOnFlank >= 2
    avgMeleeContact: 0,    // average meleeContactTicks of fighting units (fatigue indicator)
    
    // ── Aggregate ──
    totalDmgDealt: 0,   // per-tick damage dealt
    totalDmgTaken: 0,   // per-tick damage taken
    damageBalance: 0,   // EMA of net damage (positive = winning)
    aliveCount: 0,
    fleeingCount: 0,
    // ── Cumulative (whole battle) ──
    cumDmgDealt: 0,
    cumDmgTaken: 0,
    cumFlankDmg: 0,
    kills: 0,
    flankKillsTotal: 0,
  };
}
let battleStats = { red: makeTeamStats(), blue: makeTeamStats() };
// Rolling history for damage differential (EMA smoothing)
let damageHistory = { red: 0, blue: 0 };
// Per-tick damage accumulators (reset each tick, fed from takeDamage)
let tickDamage = { red: { dealt: 0, taken: 0, dealtFront: 0, dealtFlank: 0, takenFront: 0, takenFlank: 0, flankKills: 0 }, blue: { dealt: 0, taken: 0, dealtFront: 0, dealtFlank: 0, takenFront: 0, takenFlank: 0, flankKills: 0 } };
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
  crescent: { name: 'Crescent', xMul: 1.08, yMul: 1.30, curve: -3.20, wedge: 0.00 },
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
  const reserveCount = troops.filter(u => u.state !== 'PUSH' && u.state !== 'FIGHT' && u.rankIndex > 0).length;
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
  const engagedTroops = troops.filter(u => u.state === 'PUSH' || u.state === 'FIGHT' || u.state === 'CHARGE').length;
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
    console.log(`%c${team} %cEMERGENCY leader ${(leaderHealthPercent*100).toFixed(0)}%HP`, `color:${team==='red'?'#ff8866':'#6699ff'};font-weight:bold`, 'color:#e07070');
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
  
  // Log decision-making (only on actual switches)
  const shouldLog = best.type !== current.type;
  if (shouldLog) {
    const tCol = team === 'red' ? '#ff8866' : '#6699ff';
    console.log(`%c${team} %c${current.type} → ${best.type} %c(${ctx.phase} int:${ctx.integrity.toFixed(0)} gap:${ctx.moraleGap.toFixed(0)} score:${best.score.toFixed(0)}${emergency ? ' !' : ''})`,
      `color:${tCol};font-weight:bold`, 'color:#7ecba1', 'color:#667');
  }
  
  if (!emergency && best.score < TUNE.commandScoreMinNonEmergency) return null;  // Reduced from 54 to 45
  if (!emergency && baseImprovement < neededImprovement && current.type !== 'NONE' && current.until > battleTick) return null;
  best.currentScore = currentScore;
  best.baseImprovement = baseImprovement;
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
  let integrity = clamp(100 - drift * 1.65, 0, 100);
  
  // Fragmentation penalty: detect large gaps in the line
  if (alive.length > 3) {
    const ys = alive.map(u => u.body.position.y).sort((a, b) => a - b);
    let maxGap = 0;
    for (let i = 1; i < ys.length; i++) maxGap = Math.max(maxGap, ys[i] - ys[i - 1]);
    const expectedGap = UNIT_R * 3.5;
    if (maxGap > expectedGap * 4) {
      integrity *= Math.max(0.2, 1.0 - (maxGap - expectedGap * 4) / (expectedGap * 10));
    } else if (maxGap > expectedGap * 2.5) {
      integrity *= 0.8;
    }
  }
  return integrity;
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
  // Don't issue commands during approach phase — they have no effect on movement
  // Save cooldowns for when armies are actually in contact
  if (teamBattleState[team].phase === 'approach') return;

  const cmd = teamCommands[team];
  const commanderState = teamCommanderState[team];
  const ticksSinceEval = battleTick - commanderState.lastEvalTick;
  const evalInterval = TUNE.commandEvalTicks + commanderState.evalJitter;
  const interruptible = ['PRESS_ADVANCE', 'EXTEND_FLANKS', 'ALL_OUT_ATTACK', 'CRUSH_POCKET', 'PURSUE', 'HOLD_LINE', 'COMMIT_RESERVE'].includes(cmd.type);
  let next = null;
  if (ticksSinceEval >= evalInterval) {
    commanderState.lastEvalTick = battleTick;
    commanderState.shoutFatigue = Math.max(0, commanderState.shoutFatigue - 0.25);
    next = chooseTeamCommand(team);
  } else if (interruptible && ticksSinceEval % 30 === 0) {
    const emergencyProbe = chooseTeamCommand(team);
    if (emergencyProbe && (
      ['RALLY_ON_ME', 'REFUSE_FLANK', 'FIGHTING_WITHDRAWAL', 'STABILIZE_CORE'].includes(emergencyProbe.type) ||
      (emergencyProbe.baseImprovement >= 80 && (battleTick - cmd.issuedAt) >= 60)
    )) {
      next = emergencyProbe;
    }
  }
  if (!next) return;
  const emergency = ['RALLY_ON_ME', 'REFUSE_FLANK', 'FIGHTING_WITHDRAWAL', 'STABILIZE_CORE'].includes(next.type);
  // Tactical override: if the improvement is overwhelming, allow early switch
  const tacticalOverride = next.baseImprovement >= 80 && (battleTick - cmd.issuedAt) >= 60;
  if (!emergency && !tacticalOverride && cmd.until > battleTick) return;
  if (!emergency && !tacticalOverride && battleTick - commanderState.lastSwitchTick < TUNE.commandSwitchCooldown) return;
  if (!emergency && !tacticalOverride && battleTick - cmd.issuedAt < TUNE.commandMinDuration) return;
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
  // Shield Wall metrics: tracks whether line warfare mechanics are working correctly
  for (const team of ['red', 'blue']) {
    const all = units.filter(u => u.team === team);
    const alive = all.filter(u => u.alive);
    const nonFleeing = alive.filter(u => u.state !== 'FLEEING');
    const stats = battleStats[team];
    const td = tickDamage[team];
    
    stats.aliveCount = alive.length;
    stats.fleeingCount = alive.filter(u => u.state === 'FLEEING').length;
    
    if (nonFleeing.length === 0) {
      Object.assign(stats, { lineRatio: 0, avgNeighbors: 0, isolatedCount: 0,
        engagementRatio: 0, avgPushWeight: 0, pushWinning: 0,
        avgPersonalMorale: 0, flankExposure: 0, avgMeleeContact: 0 });
      stats.stateDist = { FORM_UP: 0, BRACE: 0, PUSH: 0, FIGHT: 0, FLANK: 0, CHARGE: 0, FLEEING: 0, IDLE: 0 };
      continue;
    }
    
    // ── 1. Line Health (with fragmentation penalty) ──
    const inLine = nonFleeing.filter(u => u.inLine).length;
    let rawLineRatio = nonFleeing.length > 0 ? inLine / nonFleeing.length : 0;
    
    // Detect fragmentation: sort units by Y, find largest gap
    if (nonFleeing.length > 3) {
      const ys = nonFleeing.map(u => u.body.position.y).sort((a, b) => a - b);
      let maxGap = 0;
      for (let i = 1; i < ys.length; i++) maxGap = Math.max(maxGap, ys[i] - ys[i - 1]);
      // If the biggest gap is much larger than expected spacing, the line is fragmented
      const expectedGap = UNIT_R * 3.5;
      if (maxGap > expectedGap * 4) {
        // Heavy fragmentation penalty
        rawLineRatio *= Math.max(0.2, 1.0 - (maxGap - expectedGap * 4) / (expectedGap * 10));
      } else if (maxGap > expectedGap * 2.5) {
        // Moderate fragmentation penalty  
        rawLineRatio *= 0.8;
      }
    }
    stats.lineRatio = rawLineRatio;
    
    let totalNeighbors = 0;
    stats.isolatedCount = 0;
    nonFleeing.forEach(u => {
      const nc = (u.neighborL ? 1 : 0) + (u.neighborR ? 1 : 0);
      totalNeighbors += nc;
      if (nc === 0 && u.nearbyAllies <= 1) stats.isolatedCount++;
    });
    stats.avgNeighbors = totalNeighbors / nonFleeing.length;
    
    // ── 2. State Distribution ──
    const dist = { FORM_UP: 0, BRACE: 0, PUSH: 0, FIGHT: 0, FLANK: 0, CHARGE: 0, FLEEING: 0, IDLE: 0 };
    alive.forEach(u => { if (dist[u.state] !== undefined) dist[u.state]++; });
    stats.stateDist = dist;
    const fighting = dist.PUSH + dist.FIGHT + dist.CHARGE;
    stats.engagementRatio = alive.length ? fighting / alive.length : 0;
    
    // ── 3. Push Mechanics ──
    const pushUnits = nonFleeing.filter(u => u.state === 'PUSH');
    if (pushUnits.length > 0) {
      stats.avgPushWeight = pushUnits.reduce((s, u) => s + u.pushWeight, 0) / pushUnits.length;
      let winning = 0;
      pushUnits.forEach(u => {
        if (u.enemy && u.pushWeight > (u.enemy.pushWeight || 0)) winning++;
      });
      stats.pushWinning = winning / pushUnits.length;
    } else {
      stats.avgPushWeight = 0;
      stats.pushWinning = 0;
    }
    
    // ── 4. Facing & Damage (from per-tick accumulators) ──
    stats.dmgDealtFront = td.dealtFront;
    stats.dmgDealtFlank = td.dealtFlank;
    stats.dmgTakenFront = td.takenFront;
    stats.dmgTakenFlank = td.takenFlank;
    stats.flankKills = td.flankKills;
    stats.totalDmgDealt = td.dealt;
    stats.totalDmgTaken = td.taken;
    
    // Accumulate cumulative stats
    stats.cumDmgDealt += td.dealt;
    stats.cumDmgTaken += td.taken;
    stats.cumFlankDmg += td.dealtFlank;
    stats.flankKillsTotal += td.flankKills;
    
    // Count kills: enemy dead units that are no longer alive
    const enemyTeam = team === 'red' ? 'blue' : 'red';
    stats.kills = UNIT_COUNT - units.filter(u => u.team === enemyTeam && u.alive).length;
    
    // EMA damage balance — decay faster when no combat is happening
    const netDmg = td.dealt - td.taken;
    const emaAlpha = (td.dealt > 0 || td.taken > 0) ? 0.08 : 0.25;
    damageHistory[team] = lerp(damageHistory[team], netDmg, emaAlpha);
    stats.damageBalance = damageHistory[team];
    
    // Reset tick accumulators
    td.dealt = 0; td.taken = 0;
    td.dealtFront = 0; td.dealtFlank = 0;
    td.takenFront = 0; td.takenFlank = 0;
    td.flankKills = 0;
    
    // ── 5. Morale & Fatigue ──
    stats.avgPersonalMorale = nonFleeing.reduce((s, u) => s + u.personalMorale, 0) / nonFleeing.length;
    stats.flankExposure = nonFleeing.filter(u => u.enemiesOnFlank >= 2).length / nonFleeing.length;
    
    const fightingUnits = nonFleeing.filter(u => u.meleeContactTicks > 0);
    stats.avgMeleeContact = fightingUnits.length > 0 
      ? fightingUnits.reduce((s, u) => s + u.meleeContactTicks, 0) / fightingUnits.length : 0;
  }
}

function updateBattlePhaseState() {
  // Team phase transitions:
  // - approach: pre-contact / low-contact
  // - clash: sustained contact but still mostly line-shaped
  // - fragmented: line broken for long enough, pocket-fight logic takes over
  for (const team of ['red', 'blue']) {
    const alive = units.filter(u => u.team === team && u.alive && u.state !== 'FLEEING');
    const meleeCount = alive.filter(u => u.state === 'PUSH' || u.state === 'FIGHT' || u.state === 'CHARGE').length;
    const meleeRatio = alive.length ? meleeCount / alive.length : 0;
    const state = teamBattleState[team];
    
    // Only track line integrity once in contact (clash+)
    // During approach, units intentionally ignore slots so integrity is meaningless
    if (meleeRatio > 0.14) {
      const integrity = getLineIntegrity(team);
      const lineBreaking = integrity < 48 || (integrity < 60 && meleeRatio > 0.36);
      state.lineBrokenTicks = lineBreaking ? state.lineBrokenTicks + 1 : Math.max(0, state.lineBrokenTicks - 2);
      if (state.lineBrokenTicks > TUNE.lineBreakConfirmTicks) state.phase = 'fragmented';
      else state.phase = 'clash';
    } else {
      // No meaningful contact yet — stay in approach
      // Don't accumulate lineBrokenTicks during approach
      state.lineBrokenTicks = Math.max(0, state.lineBrokenTicks - 2);
      state.phase = 'approach';
    }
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
  meleeDmg:    0.12,  // HP per frame when in melee range
  chargeDmg:   8,     // burst damage when a charge lands
  fleeAt:      55,    // route when team alive% drops below this
  rallyAt:     68,    // rally when alive% recovers above this
  unitHP:      250,   // starting HP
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
    // States: FORM_UP, BRACE, PUSH, FIGHT, FLANK, CHARGE, FLEE, IDLE, DEAD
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

    // ── Shield Wall / Facing system ──
    // Facing angle in radians (0 = right, PI = left). Red faces right, Blue faces left.
    this.facing = team === 'red' ? 0 : Math.PI;
    // Neighbor references (units to the left/right along the battle line)
    this.neighborL = null;  // ally to the "left" (lower Y)
    this.neighborR = null;  // ally to the "right" (higher Y)
    // Whether this unit is currently part of a coherent line (has at least one neighbor)
    this.inLine = false;
    // Number of nearby allies within shield-wall range
    this.nearbyAllies = 0;
    // Number of enemies in front arc vs side/rear
    this.enemiesInFront = 0;
    this.enemiesOnFlank = 0;
    // Accumulated push pressure from rear ranks
    this.pushWeight = 0;
    // How long this unit has been in continuous melee contact
    this.meleeContactTicks = 0;
    // Personal morale modifier (local fear/courage on top of team morale)
    this.personalMorale = 0;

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

  // ── Local awareness: detect neighbors, enemies, line status ──
  updateLocalAwareness() {
    const { x, y } = this.body.position;
    const attackDir = getTeamAttackDir(this.team);
    
    // Find left/right neighbors along the battle line (perpendicular to attack direction)
    // Red attacks right (+X), so the line runs along Y. Blue attacks left (-X), same.
    // "Same rank" means similar position along the attack axis (X).
    // "Adjacent" means nearby along the line axis (Y).
    let bestL = null, bestLDist = UNIT_R * 4;
    let bestR = null, bestRDist = UNIT_R * 4;
    this.nearbyAllies = 0;
    
    for (const u of units) {
      if (u === this || !u.alive || u.team !== this.team || u.state === 'FLEEING') continue;
      const dx = u.body.position.x - x;
      const dy = u.body.position.y - y;
      const d = Math.hypot(dx, dy);
      
      // Count nearby allies for cohesion
      if (d < UNIT_R * 6) this.nearbyAllies++;
      
      // Neighbor detection: must be on the same rank (tight X tolerance along attack axis)
      // and adjacent along the line axis (Y)
      const xDist = Math.abs(dx);  // how far ahead/behind
      const yDist = Math.abs(dy);  // how far along the line
      
      // Must be nearly same rank: very tight X tolerance
      if (xDist > UNIT_R * 2.5) continue;
      // Must be primarily offset along Y (line direction), not X
      if (yDist < xDist * 0.5) continue;
      if (d > UNIT_R * 4) continue;
      
      if (dy < 0 && d < bestLDist) { bestL = u; bestLDist = d; }
      if (dy > 0 && d < bestRDist) { bestR = u; bestRDist = d; }
    }
    
    this.neighborL = bestL;
    this.neighborR = bestR;
    // In-line requires BOTH neighbors (interior unit in a proper line)
    // Edge units (1 neighbor) only count if tight AND they have enough nearby allies
    if (bestL && bestR && bestLDist < UNIT_R * 3.5 && bestRDist < UNIT_R * 3.5) {
      this.inLine = true;
    } else if ((bestL || bestR) && this.nearbyAllies >= 2) {
      const nd = bestL ? bestLDist : bestRDist;
      this.inLine = nd < UNIT_R * 3;
    } else {
      this.inLine = false;
    }
    
    // Count enemies in front arc vs flank/rear
    this.enemiesInFront = 0;
    this.enemiesOnFlank = 0;
    
    for (const u of units) {
      if (u.team === this.team || !u.alive || u.state === 'FLEEING') continue;
      const dx = u.body.position.x - x;
      const dy = u.body.position.y - y;
      const d = Math.hypot(dx, dy);
      if (d > UNIT_R * 8) continue;
      
      // Angle from this unit to enemy, relative to facing
      const angleToEnemy = Math.atan2(dy, dx);
      let angleDiff = angleToEnemy - this.facing;
      // Normalize to [-PI, PI]
      while (angleDiff > Math.PI) angleDiff -= Math.PI * 2;
      while (angleDiff < -Math.PI) angleDiff += Math.PI * 2;
      
      if (Math.abs(angleDiff) < Math.PI / 3) {  // ±60° front arc
        this.enemiesInFront++;
      } else {
        this.enemiesOnFlank++;
      }
    }
    
    // Calculate push weight from rear ranks
    this.pushWeight = 0;
    for (const u of units) {
      if (u === this || !u.alive || u.team !== this.team || u.state === 'FLEEING') continue;
      const dx = u.body.position.x - x;
      const dy = u.body.position.y - y;
      const d = Math.hypot(dx, dy);
      if (d > UNIT_R * 5 || d < 0.1) continue;
      
      // Unit is behind us (in the direction opposite to our facing)
      const behindDot = -(dx * Math.cos(this.facing) + dy * Math.sin(this.facing));
      if (behindDot > 0) {
        // Closer = more push, 2nd rank = 25%, 3rd+ = 10%
        const rankWeight = behindDot < UNIT_R * 3 ? 0.25 : 0.10;
        this.pushWeight += rankWeight * (1 - d / (UNIT_R * 5));
      }
    }
    
    // Update personal morale based on local situation
    let moraleDelta = 0;
    if (this.inLine && this.neighborL && this.neighborR) moraleDelta += 3;  // shielded on both sides
    else if (this.inLine) moraleDelta += 1;  // one neighbor
    else moraleDelta -= 4;  // isolated — terrifying
    if (this.enemiesOnFlank >= 2) moraleDelta -= 6;  // being flanked
    if (this.nearbyAllies >= 4) moraleDelta += 2;  // safety in numbers
    if (this.nearbyAllies <= 1) moraleDelta -= 3;  // alone
    this.personalMorale = clamp(this.personalMorale + moraleDelta * 0.02, -30, 15);
  }
  
  // Damage multiplier based on which arc the attack comes from
  getFacingDamageMul(attackerX, attackerY) {
    const { x, y } = this.body.position;
    const dx = attackerX - x;
    const dy = attackerY - y;
    const angleToAttacker = Math.atan2(dy, dx);
    let angleDiff = angleToAttacker - this.facing;
    while (angleDiff > Math.PI) angleDiff -= Math.PI * 2;
    while (angleDiff < -Math.PI) angleDiff += Math.PI * 2;
    
    if (Math.abs(angleDiff) < Math.PI / 3) return 1.0;      // front: normal damage
    if (Math.abs(angleDiff) < Math.PI * 2/3) return 1.8;     // side: 1.8× damage
    return 2.5;                                                 // rear: 2.5× damage
  }
  
  // Force that keeps units dressed in line with their neighbors
  getLineDressingForce() {
    let fx = 0, fy = 0;
    const { x, y } = this.body.position;
    
    // Attractive force toward neighbors (maintain line cohesion)
    const idealGap = UNIT_R * 3.2;  // Ideal spacing between neighbors in line (wider = visible structure)
    
    for (const n of [this.neighborL, this.neighborR]) {
      if (!n || !n.alive) continue;
      const dx = n.body.position.x - x;
      const dy = n.body.position.y - y;
      const d = Math.hypot(dx, dy);
      if (d < 0.1) continue;
      
      // Pull toward ideal gap distance
      const gap = d - idealGap;
      const strength = gap * 0.07;  // strong pull to maintain structure
      fx += (dx / d) * strength;
      fy += (dy / d) * strength;
    }
    
    // Repulsion from all nearby allies (prevent overlap and blobbing)
    for (const u of units) {
      if (u === this || !u.alive || u.team !== this.team) continue;
      const dx = x - u.body.position.x;
      const dy = y - u.body.position.y;
      const d = Math.hypot(dx, dy);
      if (d <= 0 || d > UNIT_R * 3.5) continue;
      const push = (1 - d / (UNIT_R * 3.5)) * TUNE.allyRepel * 1.4;
      fx += (dx / d) * push;
      fy += (dy / d) * push;
    }
    
    return { x: fx, y: fy };
  }

  findEnemy() {
    // Targeting priority:
    // 1) Keep lock on valid target (stability)
    // 2) Prefer enemies directly in front arc (shield wall engagement)
    // 3) Prefer enemies already engaged with allies (support)
    // 4) Nearest non-routing enemy
    let best = null, bestDist = this.aggroRadius;
    let bestFront = null, bestFrontDist = this.aggroRadius;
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
      if (u.team === this.team || !u.alive || u.state === 'FLEEING') continue;
      const dx = u.body.position.x - x;
      const dy = u.body.position.y - y;
      const d = Math.hypot(dx, dy);
      
      if (d < bestDist) { best = u; bestDist = d; }
      
      // Check if enemy is in our front arc
      const angleToEnemy = Math.atan2(dy, dx);
      let angleDiff = angleToEnemy - this.facing;
      while (angleDiff > Math.PI) angleDiff -= Math.PI * 2;
      while (angleDiff < -Math.PI) angleDiff += Math.PI * 2;
      const inFront = Math.abs(angleDiff) < Math.PI / 3;
      
      if (inFront && d < bestFrontDist) {
        bestFront = u; bestFrontDist = d;
      }
      
      const notFarBehind = attackDir * dx > -UNIT_R * 4;
      if (u.enemy && u.enemy.team === this.team && d < bestEngagedDist && notFarBehind) {
        bestEngaged = u; bestEngagedDist = d;
      }
    }
    
    // Priority: front-arc enemy > engaged enemy > nearest
    if (bestFront && bestFrontDist <= bestDist * 1.4) return bestFront;
    if (bestEngaged && bestEngagedDist <= bestDist * 1.15) return bestEngaged;
    return best;
  }

  steer(tx, ty, opts = {}) {
    const { x, y } = this.body.position;
    const dressing = this.getLineDressingForce();
    // Line dressing is stronger when in formation, weaker in melee
    const dressStr = (this.state === 'FORM_UP' || this.state === 'BRACE') ? 45 : 
                     (this.state === 'PUSH') ? 28 : 12;
    const dx = tx - x + dressing.x * dressStr;
    const dy = ty - y + dressing.y * dressStr;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) return;
    const base = this.speed || TUNE.speed;
    const staminaMod = this.stamina > 50 ? 1.0 : this.stamina > 20 ? 0.75 : 0.45;
    const spd = base * staminaMod * (opts.speedMul || 1);
    Body.setVelocity(this.body, { x: (dx / dist) * spd, y: (dy / dist) * spd });
    
    // Update facing toward movement direction (smoothed)
    if (dist > 2) {
      const targetFacing = Math.atan2(dy, dx);
      let faceDiff = targetFacing - this.facing;
      while (faceDiff > Math.PI) faceDiff -= Math.PI * 2;
      while (faceDiff < -Math.PI) faceDiff += Math.PI * 2;
      this.facing += faceDiff * 0.15;  // smooth turn rate
    }
  }

  // Unified damage entry point. facingMul indicates attack arc (1=front, >1=flank/rear).
  // attackerTeam is the team dealing damage (for stat tracking).
  takeDamage(amt, facingMul = 1, attackerTeam = null) {
    if (!this.alive) return;
    this.health -= amt;
    
    // Record damage into tick accumulators for battle metrics
    const myTeam = this.team;
    const srcTeam = attackerTeam || (myTeam === 'red' ? 'blue' : 'red');
    if (tickDamage[srcTeam]) {
      tickDamage[srcTeam].dealt += amt;
      if (facingMul <= 1.0) tickDamage[srcTeam].dealtFront += amt;
      else tickDamage[srcTeam].dealtFlank += amt;
    }
    if (tickDamage[myTeam]) {
      tickDamage[myTeam].taken += amt;
      if (facingMul <= 1.0) tickDamage[myTeam].takenFront += amt;
      else tickDamage[myTeam].takenFlank += amt;
    }
    
    if (this.health <= 0) {
      // Track flank kills
      if (facingMul > 1.0 && tickDamage[srcTeam]) tickDamage[srcTeam].flankKills++;
      this.die();
    }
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
    // Shield Wall behavior model:
    // 1) Resolve life/rout state
    // 2) Update local awareness (neighbors, enemies, line status)
    // 3) Choose behavior state based on distance, phase, and local geometry
    // 4) Execute state-specific movement and combat
    if (!this.alive) {
      this.deathAlpha = Math.max(0, this.deathAlpha - 0.004);
      return;
    }

    this.stamina = Math.min(100, this.stamina + 0.07);
    this.localShock *= 0.985;
    if (this.lockTimer > 0) this.lockTimer--;

    // Update local situational awareness (every frame for responsiveness)
    this.updateLocalAwareness();

    // ── Morale resolution ──
    const myLeader = teamLeaders[this.team];
    const hasLeader = !!(myLeader && myLeader.alive);
    const commandActive = isCommandActiveForUnit(this);
    const commandFx = commandActive ? getCommandEffects(this.team) : COMMAND_DEFS.NONE;
    const nearLeader = myLeader && myLeader.alive &&
      Math.hypot(this.body.position.x - myLeader.body.position.x,
                 this.body.position.y - myLeader.body.position.y) < TUNE.leaderAura;
    const staminaPenalty = this.stamina < 20 ? 8 : 0;
    const effectiveMorale = teamMorale[this.team] + moraleModifier[this.team]
                            + (nearLeader ? TUNE.leaderBonus : 0) + commandFx.morale
                            + this.localShock + this.personalMorale - staminaPenalty;

    // Flanked units break much faster
    const flankMoralePenalty = this.enemiesOnFlank >= 2 ? 12 : this.enemiesOnFlank >= 1 ? 5 : 0;
    const routeThreshold = TUNE.fleeAt + flankMoralePenalty;

    if (effectiveMorale < routeThreshold && this.state !== 'FLEEING' && battleTick > this.postRallyGuardUntil) {
      this.state = 'FLEEING';
      this.routeLockUntil = battleTick + TUNE.routeCommitFrames;
      this.routStartTick = battleTick;
      this.rallyFrames = 0;
      this.meleeContactTicks = 0;
    }
    if (this.state === 'FLEEING') {
      const rallyAssist = commandActive && ['RALLY_ON_ME', 'STABILIZE_CORE'].includes(teamCommands[this.team].type);
      const rallyThreshold = TUNE.rallyAt + (rallyAssist ? 2 : 8);
      if (effectiveMorale > rallyThreshold) this.rallyFrames += rallyAssist ? 2 : 1;
      else this.rallyFrames = Math.max(0, this.rallyFrames - 2);

      if (battleTick > this.routeLockUntil && this.rallyFrames >= TUNE.rallyConfirmFrames) {
        this.state = 'FORM_UP';
        this.postRallyGuardUntil = battleTick + TUNE.postRallyGuardFrames;
        this.routStartTick = null;
        this.rallyFrames = 0;
      }
    }

    // ── FLEEING behavior ──
    if (this.state === 'FLEEING') {
      if (this.routStartTick !== null && battleTick - this.routStartTick > TUNE.routFadeAfterTicks) {
        this.takeDamage(this.health + 1);
        return;
      }
      const { x, y } = this.body.position;
      const attackDir = getTeamAttackDir(this.team);
      // Flee toward own rear (opposite of attack direction) with slight scatter
      // Use a stable scatter angle seeded from unit ID so they don't all bunch
      const scatterAngle = ((this.body.id * 7919) % 100) / 100 * 0.8 - 0.4; // -0.4 to +0.4 rad
      const fleeX = x - attackDir * 200;
      const fleeY = y + Math.sin(scatterAngle) * 120;
      this.steer(fleeX, fleeY, { speedMul: 1.1 });
      this.stamina = Math.max(0, this.stamina - 0.04);
      return;
    }

    // ── Target acquisition ──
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
    const ex = this.enemy.body.position.x, ey = this.enemy.body.position.y;
    const dist = Math.hypot(ex - x, ey - y);
    const attackDir = getTeamAttackDir(this.team);
    const oc = teamCentroids[this.team];
    const ec = teamCentroids[this.team === 'red' ? 'blue' : 'red'];
    const cmd = teamCommands[this.team];
    const phase = teamBattleState[this.team]?.phase || 'approach';
    const slotX = oc.x + this.formationX;
    const slotY = oc.y + this.formationY;

    // ── TEST MODE: Blob team ──
    if (testModeEnabled && this.team === testModeBlobTeam) {
      if (dist <= UNIT_R * 2.2) {
        this.state = 'PUSH';
        this.lockedEnemy = this.enemy;
        this.lockTimer = TUNE.lockFrames;
        this.steer(ex, ey, { speedMul: 1.0 });
        this.stamina = Math.max(0, this.stamina - 0.05);
        if (this.enemy.alive) {
          const facingMul = this.enemy.getFacingDamageMul(x, y);
          this.enemy.takeDamage(TUNE.meleeDmg * facingMul, facingMul, this.team);
        }
      } else {
        this.state = 'FORM_UP';
        this.stamina = Math.max(0, this.stamina - 0.03);
        this.steer(ex, ey, { speedMul: 1.02 });
      }
      this.meleeContactTicks = dist <= UNIT_R * 2.2 ? this.meleeContactTicks + 1 : 0;
      return;
    }

    // ── Winner reform: if enemy is mostly broken, hold formation ──
    const enemyTeam = this.team === 'red' ? 'blue' : 'red';
    const enemyAlive = units.filter(u => u.team === enemyTeam && u.alive);
    const enemyRouting = enemyAlive.filter(u => u.state === 'FLEEING').length;
    const enemyBroken = enemyAlive.length > 0 && (enemyRouting / enemyAlive.length) > 0.6;
    const pursuing = cmd.type === 'PURSUE' || cmd.type === 'ALL_OUT_ATTACK';
    
    if (enemyBroken && !pursuing && dist > UNIT_R * 3) {
      // Enemy is broken — reform instead of chasing
      this.state = 'FORM_UP';
      const tx = slotX;
      const ty = slotY;
      this.steer(tx, ty, { speedMul: 0.8 });
      return;
    }

    // ── Determine role from formation position ──
    const front = getFormationFront(this.team);
    const frontness = attackDir * this.formationX;
    const role = frontness > front - UNIT_R * 3 ? 'front'
      : frontness > front - UNIT_R * 7 ? 'support'
      : 'rear';
    
    // Edge units can attempt flanking maneuvers
    const edge = getFormationEdge(this.team);
    const edgeRatio = Math.min(1, Math.abs(this.formationY) / edge);
    const isEdgeUnit = edgeRatio > 0.7 && role !== 'rear';
    const flankSuppressed = ['HOLD_LINE', 'RALLY_ON_ME', 'FIGHTING_WITHDRAWAL', 'STABILIZE_CORE', 'CONVERGE_ON_CONTACT'].includes(cmd.type);

    // ── MELEE CONTACT: PUSH state (the core shield wall mechanic) ──
    if (dist <= UNIT_R * 2.2) {
      this.meleeContactTicks++;
      this.lockedEnemy = this.enemy;
      this.lockTimer = TUNE.lockFrames;
      this.stamina = Math.max(0, this.stamina - 0.05);
      
      // Determine if this is a disciplined PUSH (in line) or chaotic FIGHT
      if (this.inLine && this.enemiesOnFlank < 2) {
        this.state = 'PUSH';
        // Push mechanic: front rank + rear rank weight determine push direction
        const pushForce = 1.0 + this.pushWeight;
        const enemyPush = 1.0 + (this.enemy.pushWeight || 0);
        const netPush = (pushForce - enemyPush) * 0.3;
        
        // STATIC PUSH: hold position, only drift slowly based on net push
        // The line advances/retreats as a whole, not individual units sprinting
        const holdX = x + attackDir * netPush * 3;  // tiny drift in push direction
        const holdY = y + (ey - y) * 0.05;  // barely track enemy Y
        this.steer(holdX, holdY, { speedMul: 0.3 + Math.abs(netPush) * 0.1 });
      } else {
        // Not in line — chaotic individual fight (still slower than before)
        this.state = 'FIGHT';
        this.steer(ex, ey, { speedMul: 0.5 });
      }
      
      // Deal damage (facing-aware)
      if (this.enemy.alive) {
        const facingMul = this.enemy.getFacingDamageMul(x, y);
        // Units in line with push support deal bonus damage
        const pushBonus = this.state === 'PUSH' ? 1.0 + this.pushWeight * 0.5 : 1.0;
        // Prolonged melee exhaustion: slightly less damage over time
        const fatigueMul = this.meleeContactTicks > 300 ? 0.8 : 1.0;
        this.enemy.takeDamage(TUNE.meleeDmg * facingMul * pushBonus * fatigueMul, facingMul, this.team);
        // Being hit from the flank/rear causes morale shock
        if (facingMul > 1.5) {
          this.enemy.localShock = clamp(this.enemy.localShock - 0.4 * facingMul, -45, 30);
        }
      }
      return;
    }

    // ── NOT IN MELEE: movement states ──
    this.meleeContactTicks = 0;
    
    // Determine movement target and state
    let tx, ty, speedMul = commandFx.speed;
    const enemyClose = dist < UNIT_R * 15;  // enemy within "about to clash" range
    const enemyNear = dist < UNIT_R * 8;    // very close

    // ── CHARGE: burst attack when conditions are right ──
    const aggressiveCmd = ['PRESS_ADVANCE', 'ALL_OUT_ATTACK', 'CRUSH_POCKET', 'PURSUE', 'COMMIT_RESERVE', 'EXTEND_FLANKS'].includes(cmd.type);
    const canCharge = commandActive && aggressiveCmd
      && role !== 'rear' && !isEdgeUnit
      && dist < UNIT_R * 12 && dist > UNIT_R * 2.6
      && attackDir * (ex - x) > 0
      && battleTick - this.lastChargeTick > 180
      && this.stamina > 30
      && this.inLine;  // only charge from a formed line

    if (canCharge) {
      this.state = 'CHARGE';
      this.lockedEnemy = this.enemy;
      this.lockTimer = TUNE.lockFrames;
      this.chargeTargetId = this.enemy.body.id;
      speedMul *= 1.25 * commandFx.charge;
      tx = ex;
      ty = ey;
      this.stamina = Math.max(0, this.stamina - 0.08);
      
      // Charge impact
      if (dist < UNIT_R * 3.1 && this.chargeTargetId === this.enemy.body.id) {
        const facingMul = this.enemy.getFacingDamageMul(x, y);
        this.enemy.takeDamage(TUNE.chargeDmg * facingMul, facingMul, this.team);
        this.enemy.localShock = clamp(this.enemy.localShock - 18 * facingMul, -45, 30);
        this.localShock = clamp(this.localShock + 8, -45, 30);
        this.lastChargeTick = battleTick;
        this.chargeTargetId = null;
      }
      
      this.steer(tx, ty, { speedMul });
      return;
    }
    if (this.state !== 'CHARGE') this.chargeTargetId = null;

    // ── FLANK: edge units try to wrap around ──
    if (isEdgeUnit && !flankSuppressed && !enemyNear && phase !== 'approach') {
      const flankSide = Math.sign(this.formationY || 1);
      // Leash: don't go too far from own centroid
      const dFromCenter = Math.hypot(x - oc.x, y - oc.y);
      const maxLeash = UNIT_R * 25;
      if (dFromCenter < maxLeash) {
        this.state = 'FLANK';
        // Target: enemy centroid's side, not past it — wrap around the edge
        tx = ec.x;
        ty = ec.y + flankSide * (UNIT_R * 8 + edgeRatio * UNIT_R * 6);
        speedMul *= 1.05;
        this.stamina = Math.max(0, this.stamina - 0.03);
        this.steer(tx, ty, { speedMul });
        return;
      }
      // If past leash, fall through to FORM_UP to rejoin
    }

    // ── BRACE: slow down and tighten line just before contact ──
    if (enemyClose && !enemyNear && this.inLine && phase !== 'approach') {
      this.state = 'BRACE';
      // Move toward enemy but slowly, maintaining line dress
      tx = ex;
      ty = ey;
      // Blend toward slot Y to keep line straight
      ty = ty + (slotY - ty) * 0.4;
      speedMul *= 0.6;
      this.stamina = Math.max(0, this.stamina - 0.015);
      this.steer(tx, ty, { speedMul });
      return;
    }

    // ── FORM_UP: march toward enemy in formation ──
    this.state = 'FORM_UP';
    this.stamina = Math.max(0, this.stamina - 0.02);
    
    if (phase === 'approach') {
      // March toward enemy in formation — strong line dress
      // X: advance toward enemy centroid, not individual target
      tx = x + attackDir * 60;
      tx = tx + (ec.x - tx) * 0.25;
      // Y: use fixed center (HEIGHT/2) + formation offset during approach
      // This prevents centroid feedback where drifting units shift all slots
      const anchorY = HEIGHT / 2 + this.formationY;
      ty = anchorY;
      speedMul *= 1.0;
    } else {
      // Post-contact: advance toward enemy, but keep line structure
      tx = ex;
      ty = ey;
      // Blend heavily toward slot Y to prevent collapsing into a blob
      ty = ty + (slotY - ty) * 0.5;
      speedMul *= 0.75;  // measured advance, not a sprint
      
      // Command-specific movement modifications
      if (cmd.type === 'RALLY_ON_ME' && commandActive) {
        const squadAnchor = getSquadAnchor(this.team, this.squadId);
        const targetX = squadAnchor ? squadAnchor.x : myLeader.body.position.x;
        const targetY = squadAnchor ? squadAnchor.y : myLeader.body.position.y;
        tx = tx + (targetX - tx) * 0.25;
        ty = ty + (targetY - ty) * 0.25;
      }
      if (cmd.type === 'STABILIZE_CORE' && commandActive) {
        tx = tx + (oc.x - tx) * 0.3;
        ty = ty + (oc.y - ty) * 0.3;
      }
      if (cmd.type === 'FIGHTING_WITHDRAWAL' && commandActive) {
        tx = x - attackDir * 60;
        ty = ty + (oc.y - ty) * 0.2;
      }
      if (cmd.type === 'REFUSE_FLANK' && commandActive && cmd.flankSide) {
        if (Math.sign(this.formationY || cmd.flankSide) === cmd.flankSide) {
          tx = tx - attackDir * 20;
          ty = ty - cmd.flankSide * 30;
        }
      }
    }

    this.steer(tx, ty, { speedMul });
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
  battleStats = { red: makeTeamStats(), blue: makeTeamStats() };
  damageHistory = { red: 0, blue: 0 };
  tickDamage = { red: { dealt: 0, taken: 0, dealtFront: 0, dealtFlank: 0, takenFront: 0, takenFlank: 0, flankKills: 0 }, blue: { dealt: 0, taken: 0, dealtFront: 0, dealtFlank: 0, takenFront: 0, takenFlank: 0, flankKills: 0 } };
  teamCommands.red    = { type: 'HOLD_LINE', label: 'Hold Line', reason: 'steadying the line', affected: 0, until: 0, issuedAt: 0, flankSide: 0 };
  teamCommands.blue   = { type: 'HOLD_LINE', label: 'Hold Line', reason: 'steadying the line', affected: 0, until: 0, issuedAt: 0, flankSide: 0 };
  units.forEach(u => { if (u.body) World.remove(world, u.body); });
  units.length = 0;

  // Horizontal layout: Red at left, Blue at right, ranks spread vertically
  const PAD_Y = 120;
  const PAD_X = Math.max(220, Math.round(WIDTH * 0.13));
  const maxRowsByHeight = Math.max(8, Math.floor((HEIGHT - PAD_Y * 2) / (UNIT_R * 2.4)));
  const preferredRows = Math.min(UNIT_COUNT, Math.ceil(Math.sqrt(UNIT_COUNT * 2.2)));
  const ROW_MAX = clamp(preferredRows, Math.min(8, UNIT_COUNT), maxRowsByHeight);
  const rankGap = UNIT_R * 3.6;
  // Use a comfortable fixed gap, only expand if screen has room and army is large enough
  const idealRowGap = UNIT_R * 2.8;
  const maxRowGap = (HEIGHT - PAD_Y * 2) / ROW_MAX;
  const rowGap = Math.min(idealRowGap, maxRowGap);
  const jitter = () => (Math.random() - 0.5) * 4;
  const formationNames = Object.keys(FORMATIONS);
  const pickFormation = side => {
    // In test mode, both teams use block formation for fair comparison
    if (testModeEnabled) return 'block';
    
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
  // Pure visual representation of one unit: body, facing indicator, HP bar, leader marker, rout glyph.
  let { x, y } = u.body.position;
  const r = u.isLeader ? UNIT_R * 1.5 : UNIT_R;
  // Melee jitter — fast sinusoidal wobble when fighting
  if (u.state === 'PUSH' || u.state === 'FIGHT') {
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

  // Body — color reflects state
  let fill, ring;
  if (u.team === 'red') {
    fill = u.state === 'FLEEING'  ? '#e07070'
         : u.state === 'CHARGE'   ? '#ff9a00'
         : u.state === 'PUSH'     ? '#ff2200'
         : u.state === 'FIGHT'    ? '#ee4411'
         : u.state === 'BRACE'    ? '#cc4400'
         : u.state === 'FLANK'    ? '#ff6633'
         : '#cc2200';  // FORM_UP / IDLE
    ring = '#ff7755';
  } else {
    fill = u.state === 'FLEEING'  ? '#7070e0'
         : u.state === 'CHARGE'   ? '#55b8ff'
         : u.state === 'PUSH'     ? '#2244ff'
         : u.state === 'FIGHT'    ? '#3355ee'
         : u.state === 'BRACE'    ? '#2244aa'
         : u.state === 'FLANK'    ? '#4477ff'
         : '#1133cc';  // FORM_UP / IDLE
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

  // Facing direction indicator (small shield-front line)
  const fx = Math.cos(u.facing) * r * 1.3;
  const fy = Math.sin(u.facing) * r * 1.3;
  ctx.strokeStyle = u.inLine ? 'rgba(255,255,255,0.6)' : 'rgba(255,255,255,0.25)';
  ctx.lineWidth = u.inLine ? 2 : 1;
  ctx.beginPath();
  ctx.moveTo(x + fx * 0.5, y + fy * 0.5);
  ctx.lineTo(x + fx, y + fy);
  ctx.stroke();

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
  // Diagnostics overlay:
  // - neighbor links (green = in line)
  // - enemy target linkage
  // - charge indicator
  // - flank warning
  if (!DEBUG_VISUALS) return;

  for (const u of units) {
    if (!u.alive) continue;
    const ux = u.body.position.x, uy = u.body.position.y;

    // Neighbor links (line cohesion visualization)
    if (u.neighborR && u.neighborR.alive) {
      ctx.strokeStyle = 'rgba(100,255,100,0.2)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(ux, uy);
      ctx.lineTo(u.neighborR.body.position.x, u.neighborR.body.position.y);
      ctx.stroke();
    }

    // Enemy target line
    if (u.enemy && u.enemy.alive && u.enemy.state !== 'FLEEING') {
      ctx.strokeStyle = u.lockedEnemy === u.enemy ? 'rgba(255,255,255,0.28)' : 'rgba(255,255,255,0.08)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(ux, uy);
      ctx.lineTo(u.enemy.body.position.x, u.enemy.body.position.y);
      ctx.stroke();
    }

    // Charge burst ring
    if (u.state === 'CHARGE') {
      ctx.strokeStyle = 'rgba(255,210,90,0.75)';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(ux, uy, UNIT_R * 2, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Flank warning (red dots on flanked units)
    if (u.enemiesOnFlank >= 2) {
      ctx.fillStyle = 'rgba(255,50,50,0.6)';
      ctx.beginPath();
      ctx.arc(ux, uy - UNIT_R * 1.8, 2, 0, Math.PI * 2);
      ctx.fill();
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
  // Populates inspector panel with current tactical/debug fields for selected unit.
  const inspectorPanel = document.getElementById('unitInspector');
  const els = [
    document.getElementById('selectedUnitInfo'),
    document.getElementById('selectedUnitSticky')
  ].filter(Boolean);
  if (!els.length) return;
  const u = getSelectedUnit();
  if (!u) {
    if (inspectorPanel) inspectorPanel.style.display = 'none';
    return;
  }
  if (inspectorPanel) inspectorPanel.style.display = 'block';

  const enemy = u.enemy && u.enemy.alive ? `${u.enemy.team}#${u.enemy.body.id}` : '—';
  const inCommand = isCommandActiveForUnit(u);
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
  const facingDeg = Math.round(u.facing * 180 / Math.PI);
  const nL = u.neighborL ? `#${u.neighborL.body.id}` : '—';
  const nR = u.neighborR ? `#${u.neighborR.body.id}` : '—';
  const teamColor = u.team === 'red' ? '#ff8866' : '#6699ff';
  const stateColor = u.state === 'FLEEING' ? '#e07070' : u.state === 'PUSH' ? '#ff6633' : u.state === 'CHARGE' ? '#ffaa44' : '#7ecba1';
  const lineTag = u.inLine ? '<span style="color:#7ecba1">IN LINE</span>' : '<span style="color:#996">broken</span>';

  const row = (l, v) => `<div style="display:flex;justify-content:space-between;padding:1px 0"><span style="color:#667">${l}</span><span>${v}</span></div>`;
  const html = `
    <div style="margin-bottom:6px">
      <span style="color:${teamColor};font-weight:700">${u.team.toUpperCase()} #${u.body.id}</span>
      ${u.isLeader ? '<span style="color:#f5d76e;margin-left:6px">General</span>' : ''}
      <span style="float:right;color:${stateColor};font-weight:600">${u.state}</span>
    </div>
    ${row('HP', `${health}/${u.maxHP}`)}
    ${row('Stamina', stamina)}
    ${row('Role', role)}
    <div style="border-top:1px solid rgba(255,255,255,0.04);margin:5px 0"></div>
    ${row('Facing', `${facingDeg}°`)}
    ${row('Line', lineTag)}
    ${row('Neighbors', `L${nL}  R${nR}`)}
    ${row('Allies', u.nearbyAllies)}
    <div style="border-top:1px solid rgba(255,255,255,0.04);margin:5px 0"></div>
    ${row('Front enemies', u.enemiesInFront)}
    ${row('Flank enemies', u.enemiesOnFlank)}
    ${row('Push weight', u.pushWeight.toFixed(2))}
    ${row('Contact', `${u.meleeContactTicks}t`)}
    <div style="border-top:1px solid rgba(255,255,255,0.04);margin:5px 0"></div>
    ${row('Shock', Math.round(u.localShock))}
    ${row('Personal morale', u.personalMorale.toFixed(1))}
    ${row('Target', enemy)}
    ${row('Locked', u.lockedEnemy ? 'yes' : '—')}
    ${row('Command', inCommand ? `<span style="color:#7ecba1">${teamCommands[u.team].label}</span>` : '<span style="color:#556">out of range</span>')}
  `;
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
  ctx.fillStyle = 'rgba(0,0,0,0.72)';
  ctx.fillRect(0, 0, W, 68);

  ctx.font = 'bold 14px monospace';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#ff6644';
  ctx.fillText(`RED [${redAlive}] ${teamMorale.red}%${redFleeing ? ' ROUT' : ''}`, 16, 22);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#4488ff';
  ctx.fillText(`${blueFleeing ? 'ROUT ' : ''}${teamMorale.blue}% [${blueAlive}] BLUE`, W - 16, 22);

  ctx.textAlign = 'center';
  ctx.fillStyle = '#9aa';
  ctx.font = '12px monospace';
  ctx.fillText(`${elapsed}s  ·  ${getSimSpeed()}x`, W / 2, 22);

  ctx.font = '10px monospace';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#cc8866';
  ctx.fillText(`${FORMATIONS[teamFormations.red].name} · ${teamCommands.red.label} · Line ${redIntegrity}%`, 16, 40);
  ctx.fillStyle = '#667';
  ctx.fillText(`${teamCommands.red.reason}`, 16, 54);

  ctx.textAlign = 'right';
  ctx.fillStyle = '#6699cc';
  ctx.fillText(`Line ${blueIntegrity}% · ${teamCommands.blue.label} · ${FORMATIONS[teamFormations.blue].name}`, W - 16, 40);
  ctx.fillStyle = '#667';
  ctx.fillText(`${teamCommands.blue.reason}`, W - 16, 54);

  // Bottom legend
  ctx.textAlign = 'left';
  ctx.font = '11px monospace';
  ctx.fillStyle = '#ff2200'; ctx.fillText('● Push',    16, H - 12);
  ctx.fillStyle = '#ee4411'; ctx.fillText('● Fight',   72, H - 12);
  ctx.fillStyle = '#ff9a00'; ctx.fillText('● Charge', 128, H - 12);
  ctx.fillStyle = '#cc4400'; ctx.fillText('● Brace',  194, H - 12);
  ctx.fillStyle = '#ff6633'; ctx.fillText('● Flank',  252, H - 12);
  ctx.fillStyle = '#e07070'; ctx.fillText('● Rout',   312, H - 12);
  ctx.fillStyle = '#cc2200'; ctx.fillText('● March',  366, H - 12);

  // Losses counter (center, subtle)
  const totalRed  = units.filter(u => u.team === 'red').length;
  const totalBlue = units.filter(u => u.team === 'blue').length;
  const deadRed   = totalRed  - redAlive;
  const deadBlue  = totalBlue - blueAlive;
  ctx.textAlign = 'center';
  ctx.fillStyle = '#445';
  ctx.font = '10px monospace';
  ctx.fillText(`killed: ${deadRed} red · ${deadBlue} blue`, W / 2, 40);

  // ── BATTLE STATUS PANEL ─────────────────────────────────────────────────────
  if (!winner) {
    const r = battleStats.red, b = battleStats.blue;
    const panelW = 280;
    const panelX = W - panelW - 12;
    const panelY = 76;
    const lh = 15;
    let y = panelY;

    // Background
    const rows = 14;
    const panelH = rows * lh + 16;
    ctx.fillStyle = 'rgba(0,0,0,0.72)';
    ctx.fillRect(panelX, panelY, panelW, panelH);
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    ctx.strokeRect(panelX, panelY, panelW, panelH);

    y += 4;
    const px = panelX + 10;
    const pw = panelW - 20;
    const mid = px + pw / 2;

    // Helper: draw a comparison row
    function cmpRow(label, rv, bv, opts = {}) {
      y += lh;
      ctx.font = '10px monospace';
      ctx.textAlign = 'center';
      ctx.fillStyle = '#556';
      ctx.fillText(label, mid, y);
      ctx.textAlign = 'left';
      ctx.fillStyle = opts.redWarn ? '#e07070' : '#cc8866';
      ctx.fillText(rv, px, y);
      ctx.textAlign = 'right';
      ctx.fillStyle = opts.blueWarn ? '#e07070' : '#6699cc';
      ctx.fillText(bv, px + pw, y);
    }

    // Header
    y += lh;
    ctx.font = 'bold 10px monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = '#ff6644';
    ctx.fillText(`RED`, px, y);
    ctx.textAlign = 'right';
    ctx.fillStyle = '#4488ff';
    ctx.fillText(`BLUE`, px + pw, y);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#667';
    ctx.fillText('vs', mid, y);

    // Strength bar
    y += lh + 2;
    const barW = pw - 4;
    const barH = 6;
    const rPct = UNIT_COUNT > 0 ? r.aliveCount / UNIT_COUNT : 0;
    const bPct = UNIT_COUNT > 0 ? b.aliveCount / UNIT_COUNT : 0;
    ctx.fillStyle = 'rgba(255,255,255,0.05)';
    ctx.fillRect(px, y - 4, barW, barH);
    ctx.fillStyle = '#cc4422';
    ctx.fillRect(px, y - 4, barW * rPct * 0.5, barH);
    ctx.fillStyle = '#2266cc';
    ctx.fillRect(px + barW - barW * bPct * 0.5, y - 4, barW * bPct * 0.5, barH);
    y += 2;

    // Core stats
    cmpRow('alive', `${r.aliveCount}`, `${b.aliveCount}`);
    cmpRow('kills', `${r.kills}`, `${b.kills}`);
    cmpRow('line', `${Math.round(r.lineRatio * 100)}%`, `${Math.round(b.lineRatio * 100)}%`,
      { redWarn: r.lineRatio < 0.3, blueWarn: b.lineRatio < 0.3 });
    cmpRow('push win', `${Math.round(r.pushWinning * 100)}%`, `${Math.round(b.pushWinning * 100)}%`);
    cmpRow('morale', `${Math.round(r.avgPersonalMorale)}`, `${Math.round(b.avgPersonalMorale)}`,
      { redWarn: r.avgPersonalMorale < 40, blueWarn: b.avgPersonalMorale < 40 });
    
    // Damage dealt (cumulative)
    const rDmg = Math.round(r.cumDmgDealt);
    const bDmg = Math.round(b.cumDmgDealt);
    cmpRow('dmg dealt', rDmg.toString(), bDmg.toString());
    
    // Flank damage %
    const rFlankPct = r.cumDmgDealt > 0 ? Math.round(r.cumFlankDmg / r.cumDmgDealt * 100) : 0;
    const bFlankPct = b.cumDmgDealt > 0 ? Math.round(b.cumFlankDmg / b.cumDmgDealt * 100) : 0;
    cmpRow('flank dmg', `${rFlankPct}%`, `${bFlankPct}%`);
    
    // Warnings row
    y += lh;
    ctx.font = '9px monospace';
    ctx.textAlign = 'left';
    if (r.fleeingCount > 0) { ctx.fillStyle = '#e07070'; ctx.fillText(`${r.fleeingCount} routing`, px, y); }
    else if (r.isolatedCount > 3) { ctx.fillStyle = '#aa8844'; ctx.fillText(`${r.isolatedCount} isolated`, px, y); }
    else if (r.flankExposure > 0.25) { ctx.fillStyle = '#aa8844'; ctx.fillText(`flanked ${Math.round(r.flankExposure * 100)}%`, px, y); }
    ctx.textAlign = 'right';
    if (b.fleeingCount > 0) { ctx.fillStyle = '#e07070'; ctx.fillText(`${b.fleeingCount} routing`, px + pw, y); }
    else if (b.isolatedCount > 3) { ctx.fillStyle = '#aa8844'; ctx.fillText(`${b.isolatedCount} isolated`, px + pw, y); }
    else if (b.flankExposure > 0.25) { ctx.fillStyle = '#aa8844'; ctx.fillText(`flanked ${Math.round(b.flankExposure * 100)}%`, px + pw, y); }
    
    // Momentum indicator (only when armies are actually engaged)
    y += lh;
    const engaged = r.engagementRatio > 0.1 || b.engagementRatio > 0.1;
    const bal = engaged ? r.damageBalance - b.damageBalance : 0;
    const mom = !engaged ? 'Approaching' : bal > 1.0 ? 'Red pushing' : bal < -1.0 ? 'Blue pushing' : 'Contested';
    const momCol = !engaged ? '#445' : bal > 1.0 ? '#cc8866' : bal < -1.0 ? '#6699cc' : '#556';
    ctx.textAlign = 'center';
    ctx.fillStyle = momCol;
    ctx.font = 'bold 10px monospace';
    ctx.fillText(mom, mid, y);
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
  const redInfo = document.getElementById('infoRed');
  const blueInfo = document.getElementById('infoBlue');
  if (!redInfo || !blueInfo) return;

  function teamLine(team) {
    const form = FORMATIONS[teamFormations[team]].name;
    const cmd = teamCommands[team];
    const line = Math.round(getLineIntegrity(team));
    const leader = teamLeaders[team] && teamLeaders[team].alive;
    const isBlob = testModeEnabled && team === testModeBlobTeam;
    if (isBlob) return `${form} · Blob · Line ${line}%`;
    return `${form} · ${cmd.label} · Line ${line}%${leader ? '' : ' · No leader'}`;
  }

  redInfo.textContent = teamLine('red');
  blueInfo.textContent = teamLine('blue');
  updateSelectedUnitPanel();
}

// ── Main Menu (replaces old overlay) ─────────────────────────────────────────
const mainMenu = document.getElementById('mainMenu');
const menuConfig = document.getElementById('menuConfig');

function sliderRow(id, label, min, max, step, val, fmt) {
  return `<div style="margin-bottom:10px">
    <div style="display:flex;justify-content:space-between;margin-bottom:4px">
      <span style="font-size:11px;color:#8a9090">${label}</span>
      <span id="val${id}" style="font-size:11px;color:#7ecba1;font-weight:600">${fmt(val)}</span>
    </div>
    <input type="range" id="sl${id}" min="${min}" max="${max}" step="${step}" value="${val}"
      style="width:100%;height:4px;accent-color:#7ecba1;cursor:pointer">
  </div>`;
}
const selectStyle = 'width:100%;padding:6px 8px;background:rgba(255,255,255,0.04);color:#cdd;border:1px solid rgba(255,255,255,0.08);border-radius:6px;font-size:11px;font-family:inherit;cursor:pointer';
menuConfig.innerHTML = `
  <div class="menu-section-label">Configuration</div>

  ${sliderRow('Units','Units per side',1,500,1,UNIT_COUNT,v=>v)}

  <div style="font-size:9px;font-weight:700;text-transform:uppercase;letter-spacing:0.1em;color:#556;margin-bottom:8px">Formations</div>
  <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:14px">
    <div>
      <div style="font-size:10px;color:#ff8866;margin-bottom:4px;font-weight:600">Red</div>
      <select id="selRedForm" style="${selectStyle}">
        <option value="random">Random</option>
        <option value="line">Line</option>
        <option value="block">Block</option>
        <option value="wedge">Wedge</option>
        <option value="crescent">Crescent</option>
      </select>
    </div>
    <div>
      <div style="font-size:10px;color:#6699ff;margin-bottom:4px;font-weight:600">Blue</div>
      <select id="selBlueForm" style="${selectStyle}">
        <option value="random">Random</option>
        <option value="line">Line</option>
        <option value="block">Block</option>
        <option value="wedge">Wedge</option>
        <option value="crescent">Crescent</option>
      </select>
    </div>
  </div>

  <div style="border-top:1px solid rgba(255,255,255,0.04);padding-top:12px;margin-bottom:12px">
    <div style="font-size:9px;font-weight:700;text-transform:uppercase;letter-spacing:0.1em;color:#556;margin-bottom:8px">Test Mode</div>
    <label style="display:flex;align-items:center;gap:8px;margin-bottom:8px;cursor:pointer">
      <input type="checkbox" id="testModeToggle" style="cursor:pointer;width:14px;height:14px;accent-color:#7ecba1">
      <span style="font-size:11px;color:#9aa">AI commands vs simple blob</span>
    </label>
    <div id="testModeOptions" style="display:none;margin-bottom:10px;padding:8px 10px;background:rgba(255,255,255,0.02);border-radius:6px;border:1px solid rgba(255,255,255,0.04)">
      <label style="display:flex;align-items:center;gap:6px;margin-bottom:3px;font-size:11px;color:#9aa;cursor:pointer">
        <input type="radio" name="blobTeam" value="red" style="cursor:pointer;accent-color:#7ecba1"> Red is blob
      </label>
      <label style="display:flex;align-items:center;gap:6px;font-size:11px;color:#9aa;cursor:pointer">
        <input type="radio" name="blobTeam" value="blue" checked style="cursor:pointer;accent-color:#7ecba1"> Blue is blob
      </label>
    </div>
  </div>

  <div style="border-top:1px solid rgba(255,255,255,0.04);padding-top:12px">
    <div style="font-size:9px;font-weight:700;text-transform:uppercase;letter-spacing:0.1em;color:#556;margin-bottom:8px">Tuning</div>
    ${sliderRow('Speed','Speed',0.5,5,0.1,TUNE.speed,v=>v.toFixed(1))}
    ${sliderRow('Dmg','Melee dmg/frame',0.05,1.0,0.01,TUNE.meleeDmg,v=>v.toFixed(2))}
    ${sliderRow('HP','HP per unit',20,300,5,TUNE.unitHP,v=>v)}
    ${sliderRow('FleeAt','Route threshold',10,90,5,TUNE.fleeAt,v=>v+'%')}
    ${sliderRow('RallyAt','Rally threshold',10,95,5,TUNE.rallyAt,v=>v+'%')}
  </div>
`;

const redFormSelect = document.getElementById('selRedForm');
const blueFormSelect = document.getElementById('selBlueForm');
if (redFormSelect) redFormSelect.value = formationSelection.red;
if (blueFormSelect) blueFormSelect.value = formationSelection.blue;

function showMainMenu() {
  mainMenu.classList.remove('hidden');
  refreshOverlayStats();
}
function hideMainMenu() {
  mainMenu.classList.add('hidden');
}
function isMenuOpen() {
  return !mainMenu.classList.contains('hidden');
}

function refreshOverlayStats() {
  const r = document.getElementById('statR'); if (r) r.textContent = GlobalStats.winsRed;
  const b = document.getElementById('statB'); if (b) b.textContent = GlobalStats.winsBlue;
  const t = document.getElementById('statT'); if (t) t.textContent = GlobalStats.totalRounds;
}

function wireSlider(id, parse, apply) {
  const el = document.getElementById('sl' + id);
  if (!el) return;
  el.addEventListener('input', e => {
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
  hideMainMenu();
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
// Peak stats sampled during combat (not end-of-battle snapshots)
let testPeakStats = { red: null, blue: null };
let testStatSamples = { red: [], blue: [] };

function runAutoTest() {
  if (testRunning) return;
  testRunning = true;
  testBattleCount = 0;
  testResults = [];
  hideMainMenu();
  
  console.log('%c AUTO-TEST: AI vs BLOB (5 battles) ', 'background:#1a2a1a;color:#7ecba1;font-weight:bold;padding:4px 8px;border-radius:4px');
  
  runNextAutoTestBattle();
}

function runNextAutoTestBattle() {
  if (testBattleCount >= 5) {
    console.log('%c TEST RESULTS ', 'background:#1a2a1a;color:#7ecba1;font-weight:bold;padding:4px 8px;border-radius:4px');
    
    // Build table data for console.table
    const tableData = testResults.map((r, i) => ({
      '#': i + 1,
      'Units': r.unitCount,
      'Winner': r.winner,
      'Time': `${r.duration}s`,
      'R.alive': r.redAlive,
      'B.alive': r.blueAlive,
      'R.Line%': r.redStats.lineRatio,
      'B.Line%': r.blueStats.lineRatio,
      'R.PushW': r.redStats.avgPushWeight,
      'B.PushW': r.blueStats.avgPushWeight,
      'R.Flank%': r.redStats.flankDmgPct,
      'B.Flank%': r.blueStats.flankDmgPct,
    }));
    console.table(tableData);
    
    const redWins = testResults.filter(r => r.winner === 'RED').length;
    const blueWins = testResults.filter(r => r.winner === 'BLUE').length;
    const pct = (redWins * 20).toFixed(0);
    console.log(`%c RED ${redWins} - ${blueWins} BLUE  (AI win rate: ${pct}%) `, 
      `background:${redWins > blueWins ? '#2a1a1a' : '#1a1a2a'};color:${redWins > blueWins ? '#ff8866' : '#6699ff'};font-weight:bold;padding:4px 8px;border-radius:4px`);
    
    testRunning = false;
    return;
  }
  
  // Run battle with varying unit count
  const sizes = [40, 60, 80, 100, 120];
  UNIT_COUNT = sizes[testBattleCount];
  testModeEnabled = true;
  testModeBlobTeam = 'blue';  // Blue is blob, Red is AI
  testModeCommandTeam = 'red';
  
  console.log(`%c Battle ${testBattleCount + 1}/5  ${UNIT_COUNT}v${UNIT_COUNT} `, 'color:#8a9090;font-weight:bold');
  testStatSamples = { red: [], blue: [] };
  resetFleet();
  refreshInfoPanel();
  
  // Wait for battle to complete, sampling stats during combat
  const checkBattle = setInterval(() => {
    // Sample stats while battle is active (captures mid-combat metrics)
    if (!winner && battleTick > 0) {
      for (const team of ['red', 'blue']) {
        const s = battleStats[team];
        if (s.engagementRatio > 0.05) {  // Only sample when actually fighting
          testStatSamples[team].push({
            lineRatio: s.lineRatio,
            engagementRatio: s.engagementRatio,
            avgPushWeight: s.avgPushWeight,
            pushWinning: s.pushWinning,
            flankExposure: s.flankExposure,
            dmgDealtFlank: s.dmgDealtFlank,
            dmgDealtFront: s.dmgDealtFront,
            isolatedCount: s.isolatedCount,
            avgPersonalMorale: s.avgPersonalMorale,
          });
        }
      }
    }
    if (winner) {
      clearInterval(checkBattle);
      recordTestBattle(UNIT_COUNT, winner);
      testBattleCount++;
      setTimeout(runNextAutoTestBattle, 500);
    }
  }, 100);
}

function recordTestBattle(unitCount, winnerTeam) {
  // Use averaged mid-combat samples (not end-of-battle snapshots)
  const duration = Math.round((Date.now() - roundStartTime) / 1000);
  const redAlive = units.filter(u => u.team === 'red' && u.alive).length;
  const blueAlive = units.filter(u => u.team === 'blue' && u.alive).length;
  
  function avgSamples(team) {
    const samples = testStatSamples[team];
    if (!samples.length) return {
      lineRatio: 0, engagementRatio: 0, avgPushWeight: 0, pushWinning: 0,
      flankExposure: 0, flankDmgPct: 0, isolatedCount: 0, avgPersonalMorale: 0
    };
    const n = samples.length;
    const totalFront = samples.reduce((s, x) => s + x.dmgDealtFront, 0);
    const totalFlank = samples.reduce((s, x) => s + x.dmgDealtFlank, 0);
    const totalDmg = totalFront + totalFlank;
    return {
      lineRatio: Math.round(samples.reduce((s, x) => s + x.lineRatio, 0) / n * 100),
      engagementRatio: Math.round(samples.reduce((s, x) => s + x.engagementRatio, 0) / n * 100),
      avgPushWeight: (samples.reduce((s, x) => s + x.avgPushWeight, 0) / n).toFixed(2),
      pushWinning: Math.round(samples.reduce((s, x) => s + x.pushWinning, 0) / n * 100),
      flankExposure: Math.round(samples.reduce((s, x) => s + x.flankExposure, 0) / n * 100),
      flankDmgPct: totalDmg > 0 ? Math.round(totalFlank / totalDmg * 100) : 0,
      isolatedCount: Math.round(samples.reduce((s, x) => s + x.isolatedCount, 0) / n),
      avgPersonalMorale: (samples.reduce((s, x) => s + x.avgPersonalMorale, 0) / n).toFixed(1),
    };
  }
  
  testResults.push({
    unitCount,
    winner: winnerTeam,
    duration,
    redAlive,
    blueAlive,
    redStats: avgSamples('red'),
    blueStats: avgSamples('blue'),
  });
  
  const wCol = winnerTeam === 'RED' ? '#ff8866' : '#6699ff';
  console.log(`%c ${winnerTeam} wins %c ${redAlive}v${blueAlive} (${duration}s) `, 
    `background:${winnerTeam === 'RED' ? '#2a1a1a' : '#1a1a2a'};color:${wCol};font-weight:bold;padding:2px 6px;border-radius:3px`,
    'color:#8a9090');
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
    if (isMenuOpen()) hideMainMenu();
    else showMainMenu();
  }
  if (e.key === 'Escape' && isMenuOpen()) hideMainMenu();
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
    if (!isPaused && !winner && !isMenuOpen() && units.length > 0) {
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
// Don't auto-start — show main menu and wait for user
showMainMenu();
