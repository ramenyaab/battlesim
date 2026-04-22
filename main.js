// ═══════════════════════════════════════════════════════════════════════════════
// LAND BATTLE SIMULATOR
// ═══════════════════════════════════════════════════════════════════════════════
// Red (Rome) vs Blue (Barbarians) — melee combat with morale, routing,
// formations, command AI, hero ascension, and campaign integration.
//
// Uses Matter.js for physics (collision between warriors).
// Each warrior is a Unit with health, morale, stamina, and a state machine.
// Battles are resolved by simulating unit-level combat at 60 ticks/sec.
// ═══════════════════════════════════════════════════════════════════════════════

// Destructure Matter.js modules for convenience
const { Engine, Render, Runner, Bodies, Body, World, Events } = Matter;

// ── World Dimensions ──
// The battlefield is a 2800x1400 pixel arena. All units spawn and fight
// within these bounds. Invisible walls at the edges prevent units from
// leaving the map.
const WIDTH  = 2800;  // Battlefield width in pixels
const HEIGHT = 1400;  // Battlefield height in pixels
const UNIT_R = 10;    // Physics radius of each unit circle (pixels)

// ── Spatial Hash Grid ──
// A performance optimization for neighbor queries. Instead of checking every
// unit against every other unit (O(n²)), we divide the world into cells and
// only check units in nearby cells. This makes findEnemy(), local awareness,
// and separation queries run in near-O(1) time.
// Rebuilt from scratch every tick from the living units list.
class SpatialGrid {
  constructor(cellSize) {
    this.cellSize = cellSize;
    this.cells = new Map();
  }
  clear() { this.cells.clear(); }
  _key(cx, cy) { return cx * 73856093 ^ cy * 19349663; }
  insert(u) {
    const cx = Math.floor(u.body.position.x / this.cellSize);
    const cy = Math.floor(u.body.position.y / this.cellSize);
    const k = this._key(cx, cy);
    let cell = this.cells.get(k);
    if (!cell) { cell = []; this.cells.set(k, cell); }
    cell.push(u);
  }
  // Query all units within radius of (x,y)
  query(x, y, radius, out) {
    const r = radius;
    const cs = this.cellSize;
    const minCX = Math.floor((x - r) / cs);
    const maxCX = Math.floor((x + r) / cs);
    const minCY = Math.floor((y - r) / cs);
    const maxCY = Math.floor((y + r) / cs);
    for (let cx = minCX; cx <= maxCX; cx++) {
      for (let cy = minCY; cy <= maxCY; cy++) {
        const cell = this.cells.get(this._key(cx, cy));
        if (cell) {
          for (let i = 0; i < cell.length; i++) out.push(cell[i]);
        }
      }
    }
    return out;
  }
  rebuild(unitList) {
    this.clear();
    for (let i = 0; i < unitList.length; i++) {
      if (unitList[i].alive) this.insert(unitList[i]);
    }
  }
}
// Create the global spatial grid with 80px cells (good tradeoff between
// cell count and units per cell for typical army sizes of 40-120).
const grid = new SpatialGrid(80);
// Per-tick cached counts to avoid re-filtering the units array constantly.
// Updated at the start of each simulation tick in the boot loop.
const _tickCache = { redAlive: 0, blueAlive: 0, redFleeing: 0, blueFleeing: 0, redBroken: false, blueBroken: false };

// ── Matter.js Engine & Renderer Setup ──
// Zero gravity — this is a top-down 2D battlefield, not a platformer.
// We only use Matter.js for circle-circle collision between warriors.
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

// ── Collision Categories (bitmask) ──
// Matter.js uses bitmask categories to control which bodies can collide.
// Red units collide with blue units and walls (but not other red units at
// the physics level — same-team separation is handled via steering forces).
const CAT_RED  = 0x0001;  // Red team units
const CAT_BLUE = 0x0002;  // Blue team units
const CAT_WALL = 0x0004;  // Invisible boundary walls

// ── Invisible Boundary Walls ──
// Four static rectangles around the edges of the battlefield.
// Prevent units from walking off the map during fleeing or charges.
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
  red:  { type: 'HOLD', label: 'Hold!', reason: 'holding position', affected: 0, until: 0, issuedAt: 0, flankSide: 0 },
  blue: { type: 'HOLD', label: 'Hold!', reason: 'holding position', affected: 0, until: 0, issuedAt: 0, flankSide: 0 }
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

// ── Team Color Mapping ──
// In standalone battles, red=red, blue=blue. In campaign battles, battle teams
// are remapped to empire colors (red=Rome, blue=Barbarians, green=Persia).
// All rendering should use these helpers instead of hardcoded colors.
const TEAM_COLORS = {
  // Rome: deep crimson primary, antique gold secondary
  red: {
    pri: '#8B1A1A', priLight: '#B22222', priBright: '#DC3545',
    sec: '#D1AB72', secLight: '#E0C992', secBright: '#F0DCA8',
    charge: '#C04020', melee: '#A01010', flee: '#C07070', march: '#8B1A1A',
    hud: '#DC3545', hudSec: '#D1AB72', stat: '#C09060', dim: '#A05540',
    bright: '#DC3545', light: '#E06050', accent: '#B22222',
    bg: '#2a1210', rgb: '220,53,69', ring: '#D1AB72',
    mapFill: 'rgba(139,26,26,0.3)', mapStroke: '#B22222', mapStrokeSec: '#D1AB72',
  },
  // Germania: dark forest green primary, iron grey secondary
  blue: {
    pri: '#2B4A2B', priLight: '#3D6B3D', priBright: '#4E8C4E',
    sec: '#8A8D8E', secLight: '#A8ABAC', secBright: '#C0C3C4',
    charge: '#4A7A30', melee: '#1E3E1E', flee: '#6A8A6A', march: '#2B4A2B',
    hud: '#4E8C4E', hudSec: '#A8ABAC', stat: '#6A8A6A', dim: '#4A6A4A',
    bright: '#4E8C4E', light: '#6AA06A', accent: '#3D6B3D',
    bg: '#141E14', rgb: '78,140,78', ring: '#8A8D8E',
    mapFill: 'rgba(43,74,43,0.3)', mapStroke: '#3D6B3D', mapStrokeSec: '#8A8D8E',
  },
  // Persia: royal blue primary, gold secondary
  green: {
    pri: '#1A3A6B', priLight: '#2856A0', priBright: '#3470CC',
    sec: '#D4A843', secLight: '#E0C060', secBright: '#F0D878',
    charge: '#2860A0', melee: '#102850', flee: '#6080B0', march: '#1A3A6B',
    hud: '#3470CC', hudSec: '#D4A843', stat: '#5588AA', dim: '#3A6090',
    bright: '#3470CC', light: '#5090DD', accent: '#2856A0',
    bg: '#101828', rgb: '52,112,204', ring: '#D4A843',
    mapFill: 'rgba(26,58,107,0.3)', mapStroke: '#2856A0', mapStrokeSec: '#D4A843',
  },
};
// Resolve the display empire for a battle team. During campaign battles,
// battle-red is the attacker's empire and battle-blue is the defender's empire.
function getEmpire(battleTeam) {
  const cfg = window._campaignBattle;
  if (!cfg) return battleTeam; // standalone battle — red=red, blue=blue
  return battleTeam === 'red' ? (cfg.campaignTeamRed || 'red') : (cfg.campaignTeamBlue || 'blue');
}
function tc(battleTeam) { return TEAM_COLORS[getEmpire(battleTeam)] || TEAM_COLORS.red; }
// Empire display name for HUD labels
function empireName(battleTeam) {
  const e = getEmpire(battleTeam);
  return e === 'red' ? 'ROME' : e === 'green' ? 'PERSIA' : 'GERMANIA';
}

// ── Battle Telemetry / Analytics ──────────────────────────────────────────────
function makeTeamStats() {
  return {
    stateDist: { MARCH: 0, MELEE: 0, CHARGE: 0, FLEEING: 0, IDLE: 0 },
    engagementRatio: 0,
    dmgDealtFront: 0,
    dmgDealtFlank: 0,
    dmgTakenFront: 0,
    dmgTakenFlank: 0,
    flankKills: 0,
    avgPersonalMorale: 0,
    flankExposure: 0,
    avgMeleeContact: 0,
    totalDmgDealt: 0,
    totalDmgTaken: 0,
    damageBalance: 0,
    aliveCount: 0,
    fleeingCount: 0,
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
// Kill feed: last N named hero deaths for HUD display
let heroKillFeed = []; // { tick, killerName, killerTeam, victimName, victimTeam }
// Index into SIM_SPEEDS; controls simulation catch-up multiplier.
let simSpeedIndex = 2;
const SIM_SPEEDS = [0.25, 0.5, 1, 1.5, 2, 3];

// Convenience accessor used by simulation stepping + HUD display.
function getSimSpeed() {
  return SIM_SPEEDS[simSpeedIndex];
}

// ── Formation Templates ──
// Define how units are arranged when spawning. Each formation has multipliers
// that control the shape:
//   xMul  → horizontal spacing between ranks (depth)
//   yMul  → vertical spacing between columns (width)
//   curve → bows the line inward (positive) or outward (negative, crescent)
//   wedge → pushes edge rows forward/backward to form a V shape
const FORMATIONS = {
  line:     { name: 'Line',     xMul: 1.28, yMul: 1.22, curve: 0.00, wedge: 0.00 },  // Standard line
  block:    { name: 'Block',    xMul: 0.70, yMul: 0.72, curve: 0.00, wedge: 0.00 },  // Dense square
  wedge:    { name: 'Wedge',    xMul: 1.00, yMul: 0.88, curve: 0.00, wedge: 1.12 },  // V-shaped point
  crescent: { name: 'Crescent', xMul: 1.08, yMul: 1.30, curve: -3.20, wedge: 0.00 }, // Curved wings
};

// ── Command Definitions ──
// The 5-command system represents orders a general shouts to their army.
// Each command defines stat modifiers that affect all units within the
// general's command radius. The command AI (chooseTeamCommand) picks
// the best command based on battlefield situation + general's personality.
//
// Fields:
//   label     → displayed in the HUD next to the general's name
//   morale    → bonus morale added to units within command radius
//   speed     → movement speed multiplier (1.0 = normal)
//   charge    → charge damage multiplier (0 = charges disabled)
//   minTroops → minimum troops needed for the command to be issued
//   debugColor → color used for debug overlay visualization
//
// Commands in order of aggression:
//   NONE    → leader dead, army has no commander — no bonuses at all
//   HOLD    → stay compact, slow advance, take less damage. Default when uncertain.
//   ADVANCE → full speed, +30% damage, charges enabled. When winning.
//   RALLY   → disengage and regroup toward centroid. When army is scattered.
//   PURSUE  → chase broken enemies at +15% speed. When enemy is routing.
const COMMAND_DEFS = {
  NONE:    { label: 'Leader Down', morale: 0,  speed: 1.00, charge: 0.80, minTroops: 0, debugColor: '#666' },
  HOLD:    { label: 'Hold!',      morale: 16, speed: 0.90, charge: 1.00, minTroops: 5, debugColor: '#0a4' },
  ADVANCE: { label: 'Advance!',   morale: 10, speed: 1.00, charge: 1.20, minTroops: 5, debugColor: '#aa0' },
  RALLY:   { label: 'Rally!',     morale: 20, speed: 1.10, charge: 0.00, minTroops: 5, debugColor: '#4af' },
  PURSUE:  { label: 'Pursue!',    morale: 8,  speed: 1.15, charge: 1.00, minTroops: 5, debugColor: '#f44' },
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

// ── Cluster Analysis ──
// Lightweight connected-components algorithm over a group of units.
// Groups nearby units (within clusterLinkDist) into clusters and returns
// stats: total clusters, size of the largest one, and how many are isolated
// (cluster of 1). Used by the command AI to detect when the organized
// battle line has broken into scattered pocket fights.
function getClusterStats(group) {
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

// ── Battlefield Context Builder ──
// Builds a comprehensive snapshot of the current battlefield situation for a team.
// This data feeds into chooseTeamCommand() to decide what order the general gives.
// Includes: integrity, morale gap, stamina, shock, flanking threats, breakthroughs,
// enemy routing counts, and cluster analysis for fragmented-fight detection.
function getTeamCommandContext(team) {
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

// ── Command Decision AI ──
// The general's "brain" — evaluates the battlefield context and picks the best
// command from { HOLD, ADVANCE, RALLY, PURSUE }.
//
// Each command is scored based on the situation, then modified by the general's
// command trait (from campaign). Highest score wins. Commands affect unit behavior:
//   HOLD    — default, compact, defensive. Units take -20% damage. "Stay together."
//   ADVANCE — offensive, +30% damage, charges enabled. "Press the attack!"
//   RALLY   — regroup toward centroid. "Come back, form up!"
//   PURSUE  — chase broken enemy at +15% speed. "Run them down!"
function chooseTeamCommand(team) {
  const ctx = getTeamCommandContext(team);
  const current = teamCommands[team];
  
  if (!ctx.leader) {
    return { type: 'NONE', reason: 'leader down', affected: 0, flankSide: 0, score: 999 };
  }
  if (ctx.affected < 5) return null;

  const enemyRouting = ctx.enemyRouted >= Math.max(2, Math.floor(ctx.affected * 0.15));
  const enemyNearBreak = ctx.enemyMorale < TUNE.fleeAt + 12;
  const winning = ctx.moraleGap > 5 || ctx.numericalEdge > 3;
  const strong = ctx.integrity > 50 && ctx.avgStamina > 25;
  const tooSpread = ctx.integrity < 35;  // army is scattered
  const inCombat = ctx.contactRatio > 0.1;

  // Score all commands
  const candidates = [];

  // RALLY
  if (tooSpread && inCombat && current.type !== 'RALLY') {
    candidates.push({ type: 'RALLY', reason: 'army scattered', affected: ctx.affected, flankSide: 0, score: 110 });
  }
  // PURSUE
  if (enemyRouting && strong) {
    candidates.push({ type: 'PURSUE', reason: 'enemy breaking', affected: ctx.affected, flankSide: 0, score: 100 });
  }
  // ADVANCE (pressing)
  if ((winning || enemyNearBreak) && strong && !tooSpread && inCombat) {
    candidates.push({ type: 'ADVANCE', reason: winning ? 'pressing advantage' : 'enemy weakening', affected: ctx.affected, flankSide: 0, score: 80 });
  }
  // HOLD
  if (!inCombat && ctx.phase !== 'approach') {
    candidates.push({ type: 'HOLD', reason: 'reforming', affected: ctx.affected, flankSide: 0, score: 60 });
  }
  // Default advance
  candidates.push({ type: 'ADVANCE', reason: inCombat ? 'engaged' : 'marching', affected: ctx.affected, flankSide: 0, score: 50 });

  // Apply general command trait bias (campaign battles)
  if (window._campaignBattle) {
    const traitName = team === 'red' ? window._campaignBattle.redCommandTrait : window._campaignBattle.blueCommandTrait;
    if (traitName && GENERAL_COMMAND_TRAITS[traitName]) {
      const bias = GENERAL_COMMAND_TRAITS[traitName];
      for (const c of candidates) c.score += (bias[c.type] || 0);
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const chosen = candidates[0];

  // Don't switch if already on same command
  if (chosen.type === current.type && current.until > battleTick) return null;
  
  // Log switches
  if (chosen.type !== current.type) {
    const tCol = tc(team).light;
    console.log(`%c${team} %c${current.type} → ${chosen.type} %c(${chosen.reason})`,
      `color:${tCol};font-weight:bold`, 'color:#7ecba1', 'color:#667');
  }
  
  return chosen;
}

// ── Shock Wave System ──
// Emits a localized morale shock wave centered at (x, y).
// Nearby allies of sourceTeam receive allyDelta to their localShock (usually negative,
// meaning they lose morale from seeing a comrade fall). Enemies receive enemyDelta
// (usually positive, encouraging them). Used when units die or leaders fall.
function applyShock(x, y, sourceTeam, radius, allyDelta, enemyDelta) {
  const nearby = grid.query(x, y, radius, []);
  for (let i = 0; i < nearby.length; i++) {
    const u = nearby[i];
    const d = Math.hypot(u.body.position.x - x, u.body.position.y - y);
    if (d > radius) continue;
    const falloff = 1 - d / radius;
    const delta = (u.team === sourceTeam ? allyDelta : enemyDelta) * falloff;
    u.localShock = clamp(u.localShock + delta, -45, 30);
  }
}

// Estimates how cohesive a team is — how spread out units are from their centroid.
function getLineIntegrity(team) {
  const alive = getLineUnits(team);
  if (!alive.length) return 0;
  const c = teamCentroids[team];
  const avgDist = alive.reduce((sum, u) => {
    return sum + Math.hypot(u.body.position.x - c.x, u.body.position.y - c.y);
  }, 0) / alive.length;
  // Low spread = high integrity, high spread = low integrity
  return clamp(100 - avgDist * 0.5, 0, 100);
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
  
  if (ticksSinceEval < evalInterval) return;
  commanderState.lastEvalTick = battleTick;

  const next = chooseTeamCommand(team);
  if (!next) return;
  if (next.type === cmd.type && cmd.until > battleTick) return;
  if (battleTick - commanderState.lastSwitchTick < TUNE.commandSwitchCooldown) return;

  const def = COMMAND_DEFS[next.type];
  teamCommands[team] = {
    type: next.type,
    label: def.label,
    reason: next.reason,
    affected: next.affected,
    flankSide: next.flankSide || 0,
    issuedAt: battleTick,
    until: battleTick + TUNE.commandMinDuration
  };
  commanderState.lastSwitchTick = battleTick;
  applyShock(leader.body.position.x, leader.body.position.y, team, TUNE.commandRadius, TUNE.commandMoraleBoost, 0);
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

// Force all alive units on a team to rout. Called on leader death or morale collapse.
function routeEntireTeam(team) {
  for (const u of units) {
    if (u.team === team && u.alive && u.state !== 'FLEEING') {
      u.state = 'FLEEING';
      u.routStartTick = battleTick;
      u.meleeContactTicks = 0;
    }
  }
}

function updateRoutCollapseState() {
  // If a side has no combat-capable troops left (all routed), we increment
  // a collapse timer used as an alternate win condition.
  for (const team of ['red', 'blue']) {
    const alive = team === 'red' ? _tickCache.redAlive : _tickCache.blueAlive;
    const fleeing = team === 'red' ? _tickCache.redFleeing : _tickCache.blueFleeing;
    const combatCapable = alive - fleeing;
    const likelyCollapsed = alive > 0 && combatCapable === 0;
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
      Object.assign(stats, { engagementRatio: 0, avgPersonalMorale: 0, flankExposure: 0, avgMeleeContact: 0 });
      stats.stateDist = { MARCH: 0, MELEE: 0, CHARGE: 0, FLEEING: 0, IDLE: 0 };
      continue;
    }
    
    // ── State Distribution ──
    const dist = { MARCH: 0, MELEE: 0, CHARGE: 0, FLEEING: 0, IDLE: 0 };
    alive.forEach(u => { if (dist[u.state] !== undefined) dist[u.state]++; });
    stats.stateDist = dist;
    const fighting = dist.MELEE + dist.CHARGE;
    stats.engagementRatio = alive.length ? fighting / alive.length : 0;
    
    // ── Facing & Damage (from per-tick accumulators) ──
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
    const meleeCount = alive.filter(u => u.state === 'MELEE' || u.state === 'CHARGE').length;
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
  speed:       1.8,
  meleeDmg:    0.06,     // low: melee grind is slow, rout is where kills happen
  chargeDmg:   10,       // charge impact is devastating
  fleeAt:      55,
  unitHP:      300,      // higher HP = longer melee grind before rout
  // Chief aura
  leaderAura:  350,
  leaderBonus: 25,
  leaderDeath: 12,
  commandRadius: 600,
  commandMoraleBoost: 14,
  lockFrames:  90,
  commandVisualFrames: 110,
  commandEvalTicks: 240,
  commandMinDuration: 300,
  commandSwitchCooldown: 180,
  leaderHpMul: 4.0,
  collapseConfirmTicks: 420,
  lineBreakConfirmTicks: 140,
  clusterLinkDist: 48,
  retargetTicks: 14,
  squadSize: 6,
  routFadeAfterTicks: 1200,  // longer: fleeing takes time, more massacre
  commandContactRatio: 0.10,
  commandContactDist: 240,
  signalEMAAlpha: 0.15,
  // Rout massacre — fleeing units get cut down by nearby enemies
  routMassacreDist: 4,   // must be close — no phantom damage
  routMassacreDmg:  1.2, // heavy: exposed backs = fast death
};

// ── Hero & Nobility System ────────────────────────────────────────────────────
const HERO_ASCEND_KILLS = 3;
const NAME_BANK_RED = [
  // Roman praenomina & cognomina
  'Titus','Gaius','Lucius','Quintus','Publius','Gnaeus','Decimus','Aulus','Spurius',
  'Sextus','Manius','Servius','Appius','Numerius','Caeso','Vibius','Statius','Volusus','Postumus',
  'Primus','Secundus','Tertius','Quartus','Maximus','Felix','Victor','Crassus','Brutus','Cassius',
  'Corvus','Scipio','Nero','Drusus','Regulus','Camillus','Fabius','Varro','Marius','Sulla',
  'Cicero','Cato','Rufus','Aquila','Flaccus','Balbus','Longus','Piso','Lentulus','Pulcher',
  // Extended Roman
  'Aurelius','Valentinus','Severus','Germanicus','Agricola','Lepidus','Gracchus','Horatius','Lucullus','Metellus',
  'Torquatus','Marcellus','Paullus','Ahenobarbus','Labienus','Dolabella','Vatia','Scaurus','Cinna','Carbo',
  'Saturninus','Catilina','Verres','Murena','Silanus','Galba','Otho','Vitellius','Vespasian','Domitian',
  'Trajan','Hadrian','Pertinax','Julianus','Commodus','Caracalla','Geta','Macrinus','Elagabalus','Gordian',
  'Decius','Valerian','Gallienus','Aurelian','Probus','Diocletian','Constantius','Licinius','Stilicho','Aetius',
  // Greek/Eastern
  'Leonidas','Themistocles','Pericles','Alcibiades','Xenophon','Demosthenes','Philopoemen','Pyrrhus','Epaminondas','Lysander',
  'Agesilaus','Cleomenes','Nicias','Thrasybulus','Timoleon','Aratus','Philotas','Parmenion','Antipater','Seleucus',
  'Antigonus','Ptolemy','Eumenes','Craterus','Perdiccas','Cassander','Demetrius','Agathocles','Hiero','Archimedes',
  'Aristides','Miltiades','Cimon','Brasidas','Gylippus','Callimachus','Myronides','Tolmides','Iphicrates','Chabrias',
  'Phocion','Leosthenes','Olympiodorus','Aristomenes','Pelopidas','Cleitus','Nearchus','Hephaestion','Laomedon','Taxiles',
];
const NAME_BANK_BLUE = [
  // Germanic chieftains & warriors
  'Alaric','Theodoric','Genseric','Fritigern','Odovacar','Clovis','Widukind','Marbod','Segimer',
  'Ingomer','Catualda','Vannius','Sido','Italicus','Chariovalda','Mallobaudes','Sunno','Marcomir','Pharamond',
  'Merovech','Childeric','Gundahar','Attila','Bleda','Ruga','Uldin','Radagaisus','Stilicho','Ricimer',
  'Gundobad','Sigismund','Gelimer','Totila','Teia','Baduila','Witiges','Vitigis','Ermaneric','Cniva',
  'Kniva','Airmanareiks','Athanaric','Vithimiris','Alatheus','Saphrax','Gainas','Tribigild','Fravitta','Sarus',
  // Extended Germanic & Norse
  'Theodahad','Hildebad','Eraric','Ildibad','Theudigisel','Agila','Athanagild','Leovigild','Reccared','Wamba',
  'Roderic','Ermanaric','Geberic','Aoric','Segeric','Walia','Euric','Thorismund','Theodoric','Huneric',
  'Thrasamund','Hilderic','Godomar','Gunthar','Gaiseric','Hunimund','Valamir','Thiudimer','Vidimer','Turisind',
  'Alboin','Cleph','Authari','Agilulf','Rothari','Grimoald','Liutprand','Aistulf','Desiderius','Wacho',
  'Audoin','Tato','Warnefrid','Helmichis','Rosamund','Gundoald','Droctulf','Zotto','Arechis','Arichis',
  // Celtic chieftains
  'Vercingetorix','Ambiorix','Dumnorix','Orgetorix','Cassivellaunus','Caractacus','Togodumnus','Boudicca','Prasutagus','Cunobelin',
  'Caratacus','Commius','Diviciacus','Indutiomarus','Critognatus','Luernios','Bituitus','Brennus','Belgios','Bolgios',
  'Cerethrios','Viridomarus','Britomartus','Ducarius','Crixus','Oenomaus','Spartacus','Castus','Gannicus','Ariovistus',
  // Norse saga names
  'Ragnar','Bjorn','Ivar','Sigurd','Halfdan','Rollo','Harald','Guthrum','Olaf','Sweyn',
  'Canute','Erik','Leif','Thorvald','Thorkell','Ulf','Styrbjorn','Hastein','Hrolf','Ingvar',
  'Rurik','Askold','Oleg','Sviatoslav','Vladimir','Gudfred','Hemming','Horik','Sigfred','Godfred',
];
const NAME_BANK_GREEN = [
  // Achaemenid kings & nobles
  'Cyrus','Darius','Xerxes','Artaxerxes','Cambyses','Bardiya','Vishtaspa','Arsham','Farnaka','Teispes',
  'Ariaramna','Atossa','Mardonius','Hydarnes','Gobryas','Vindafarna','Utana','Bagabuksha','Artafarna','Datam',
  'Mazda','Bessos','Spitamana','Vahyazdata','Nabarzana','Artabaz','Farnabaz','Chitrafarna','Ariobarzana','Rakhsh',
  'Mehrdad','Tigran','Arshak','Frahata','Urud','Suren','Vanan','Ardavan','Gudarz','Valakhsh',
  // Median & Elamite
  'Astyag','Huvakhshatara','Fravartish','Dayukku','Harpag','Mazara','Ubara','Parshunda','Bagaius','Sisam',
  'Mitrabarzana','Autfradat','Arvand','Tiribaz','Abrukam','Arbak','Fratafarna','Satibarz','Barsant','Aturpat',
  // Eastern Iranian
  'Rustam','Zal','Kaveh','Rostam','Bizhan','Giv','Tus','Gudarz','Fariborz','Ashkbous',
  'Bahman','Piran','Afrasiyab','Siyavash','Faramarz','Shahrgir','Gazhdaham','Nariman','Manuchehr','Isfandiyar',
  // Parthian & Sassanid
  'Ardashir','Shapur','Hormizd','Narseh','Bahram','Yazdegerd','Kavad','Khosrow','Peroz','Balash',
  'Jamasp','Valash','Pakur','Sanatruq','Mihran','Mehrdad','Frahat','Tiridot','Vologash','Kisra',
];
let namedHeroQueue = [];   // Active named heroes currently alive in the battle
let _nameIndexRed = 0, _nameIndexBlue = 0, _nameIndexGreen = 0;

// ── Kill-Threshold Veteran System ──
// Veteran progression is always active and continues past 20 kills, but each
// extra tier grants smaller returns per kill so legendary survivors matter
// without turning into runaway stat monsters.
const VETERAN_TIERS = [
  { kills: 3,   label: 'Blooded',         dmgMul: 1.08, hpMul: 1.05, spdMul: 1.00, morale: 3  },
  { kills: 7,   label: 'Veteran',         dmgMul: 1.15, hpMul: 1.10, spdMul: 1.03, morale: 6  },
  { kills: 12,  label: 'Elite',           dmgMul: 1.25, hpMul: 1.18, spdMul: 1.06, morale: 10 },
  { kills: 20,  label: 'Legendary',       dmgMul: 1.40, hpMul: 1.30, spdMul: 1.10, morale: 15 },
  { kills: 30,  label: 'Heroic',          dmgMul: 1.44, hpMul: 1.33, spdMul: 1.11, morale: 17 },
  { kills: 40,  label: 'Battle-Hardened', dmgMul: 1.48, hpMul: 1.36, spdMul: 1.12, morale: 19 },
  { kills: 50,  label: 'Unbreakable',     dmgMul: 1.52, hpMul: 1.39, spdMul: 1.12, morale: 21 },
  { kills: 60,  label: 'Warlord',         dmgMul: 1.56, hpMul: 1.42, spdMul: 1.13, morale: 23 },
  { kills: 70,  label: 'Paragon',         dmgMul: 1.60, hpMul: 1.45, spdMul: 1.13, morale: 25 },
  { kills: 80,  label: 'Living Legend',   dmgMul: 1.64, hpMul: 1.48, spdMul: 1.14, morale: 27 },
  { kills: 90,  label: 'Mythic',          dmgMul: 1.68, hpMul: 1.51, spdMul: 1.14, morale: 29 },
  { kills: 100, label: 'Immortal',        dmgMul: 1.72, hpMul: 1.54, spdMul: 1.15, morale: 31 },
];
// Returns the highest tier the unit qualifies for, or null.
function getVeteranTier(killCount) {
  let best = null;
  for (const t of VETERAN_TIERS) {
    if (killCount >= t.kills) best = t;
  }
  return best;
}

function totalUnitKills(unit) {
  return (unit ? unit.kills : 0) + (unit ? (unit._persistKills || 0) : 0);
}

const TRAIT_DEFS = {
  // ── Combat traits ──
  headstrong:    { desc: '15% chance to ignore RALLY/HOLD, charges instead' },
  brave:         { desc: 'Morale shock halved' },
  craven:        { desc: 'Flees at 40% morale instead of normal threshold' },
  stalwart:      { desc: 'Takes 15% less damage from frontal attacks' },
  bloodthirsty:  { desc: '+20% melee damage, −10% morale when idle' },
  shield_breaker: { desc: '10% chance to deal double damage on hit' },
  swift:         { desc: '+12% movement speed' },
  inspiring:     { desc: 'Nearby allies gain +5 morale per tick in combat' },
  stubborn:      { desc: 'Cannot be forced to flee until morale < 10' },
  vengeful:      { desc: '+30% damage when below 40% health' },
  // ── New combat traits ──
  ironside:      { desc: '+25% max HP but −8% speed' },
  berserker:     { desc: '+35% damage when below 30% HP, ignores pain' },
  flanker:       { desc: '+40% flank damage dealt' },
  shieldwall:    { desc: '−20% damage taken when near 3+ allies' },
  duelist:       { desc: '+25% damage in 1v1 (no other enemies nearby)' },
  second_wind:   { desc: 'Recovers stamina 2× faster when not in melee' },
  warcry:        { desc: '−8 morale to nearby enemies when entering combat' },
  tireless:      { desc: 'Stamina drains 40% slower' },
  // ── Personality traits ──
  loyal:         { desc: '+15 personal morale when near leader' },
  formation_fighter: { desc: '+10% damage when 4+ allies nearby' },
  defiant:       { desc: '+20% damage and speed when last 25% of team alive' },
  resolute:      { desc: 'Takes 30% less morale damage from ally deaths' },
  opportunist:   { desc: '+20% charge damage' },
  sluggish:      { desc: '−10% speed, +10% HP' },
  frail:         { desc: '−15% HP, +15% speed' },
};
const TRAIT_POOL = Object.keys(TRAIT_DEFS);

// Empire trait preferences — weighted pools. Any trait can appear for any empire,
// but each empire's culture favors certain traits more heavily.
// Format: { trait: weight }. Higher weight = more likely to be picked.
const EMPIRE_TRAIT_WEIGHTS = {
  // Rome: disciplined, formation-based, loyal soldiers
  red: {
    stalwart: 4, shieldwall: 4, loyal: 3, resolute: 3, brave: 3,
    stubborn: 2, ironside: 2, inspiring: 2, duelist: 1, tireless: 1,
  },
  // Germania: fierce, wild, individual prowess
  blue: {
    berserker: 4, headstrong: 4, bloodthirsty: 3, warcry: 3, vengeful: 3,
    defiant: 2, brave: 2, flanker: 2, swift: 1, opportunist: 1,
  },
  // Persia: mobile, ranged, tactical
  green: {
    formation_fighter: 3, swift: 4, flanker: 3, second_wind: 3, tireless: 3,
    opportunist: 2, duelist: 2, inspiring: 2, loyal: 1, resolute: 1,
  },
};

// ── General Command Traits (Battle AI Personality) ──
// Each general has a command trait that biases their battle AI's decision-making.
// During battle, the commander AI scores possible commands (HOLD, ADVANCE, RALLY,
// PURSUE). These traits add weight modifiers to those scores, making certain
// commands more or less likely.
//
// In addition to battle AI, these traits also affect campaign map movement:
//   aggressive  → rarely retreats on map, prefers attacking
//   cautious    → holds at friendly bases if enemy nearby, rebuilds to 120
//   relentless  → hunts enemy generals on the map
//   disciplined → fortifies positions, prefers order
//   reckless    → never retreats, always charges into battle
//
// Format: { COMMAND_TYPE: score_modifier, desc: 'human-readable description' }
const GENERAL_COMMAND_TRAITS = {
  // ── Original ──
  aggressive:  { ADVANCE: +30, PURSUE: +20, HOLD: -15, RALLY: -10, desc: 'Favors aggressive charges' },
  cautious:    { HOLD: +25, RALLY: +15, ADVANCE: -15, PURSUE: -10, desc: 'Prefers defensive formations' },
  relentless:  { PURSUE: +35, ADVANCE: +10, RALLY: -20, desc: 'Never lets broken enemies escape' },
  disciplined: { HOLD: +20, RALLY: +20, ADVANCE: -5, desc: 'Keeps tight formations' },
  reckless:    { ADVANCE: +40, PURSUE: +15, HOLD: -25, RALLY: -20, desc: 'Charges at every opportunity' },
  // ── New ──
  tactical:    { HOLD: +15, RALLY: +10, ADVANCE: +5, PURSUE: -10, desc: 'Reads the battle, adapts flexibly' },
  inspiring_cmd: { RALLY: +25, HOLD: +10, ADVANCE: +5, desc: 'Rallies broken men back into the fight' },
  bloodthirsty_cmd: { ADVANCE: +25, PURSUE: +30, HOLD: -20, RALLY: -25, desc: 'Seeks slaughter above all' },
  defensive:   { HOLD: +35, RALLY: +15, ADVANCE: -20, PURSUE: -15, desc: 'Prefers to let the enemy come' },
  flanking:    { ADVANCE: +15, PURSUE: +10, HOLD: -5, desc: 'Maneuvers for flank attacks' },
  patient:     { HOLD: +20, ADVANCE: -10, PURSUE: -5, RALLY: +10, desc: 'Waits for the perfect moment' },
  brutal:      { ADVANCE: +20, PURSUE: +25, RALLY: -15, HOLD: -10, desc: 'Crushes enemies with overwhelming force' },
};
const GENERAL_TRAIT_POOL = Object.keys(GENERAL_COMMAND_TRAITS);

// Empire commander preferences — weighted pools for general command traits.
const EMPIRE_CMD_WEIGHTS = {
  // Rome: disciplined, defensive, tactical
  red: {
    disciplined: 4, defensive: 3, tactical: 3, cautious: 2, patient: 2,
    inspiring_cmd: 2, aggressive: 1, brutal: 1,
  },
  // Germania: aggressive, reckless, bloodthirsty
  blue: {
    aggressive: 4, reckless: 3, bloodthirsty_cmd: 3, brutal: 2, relentless: 2,
    flanking: 1, inspiring_cmd: 1,
  },
  // Persia: tactical, flanking, patient
  green: {
    tactical: 4, flanking: 3, patient: 3, cautious: 2, inspiring_cmd: 2,
    disciplined: 1, aggressive: 1,
  },
};

// Weighted random pick from a { key: weight } map.
// Falls back to uniform random from pool if no weights match.
function _weightedPick(weights, pool) {
  if (!weights) return pool[Math.floor(Math.random() * pool.length)];
  const entries = Object.entries(weights);
  // Include all pool entries not in weights with weight 1
  const allWeights = [];
  for (const key of pool) {
    const w = weights[key] || 1;
    allWeights.push({ key, w });
  }
  const total = allWeights.reduce((s, e) => s + e.w, 0);
  let r = Math.random() * total;
  for (const e of allWeights) {
    r -= e.w;
    if (r <= 0) return e.key;
  }
  return allWeights[allWeights.length - 1].key;
}

// Randomly assign personal traits to a unit.
// ~40% chance of getting one trait, ~10% of getting two.
// Uses empire-weighted selection if a campaign team is known.
function pickTraits(campaignTeam) {
  const traits = [];
  const weights = campaignTeam ? EMPIRE_TRAIT_WEIGHTS[campaignTeam] : null;
  if (Math.random() < 0.40) {
    traits.push(_weightedPick(weights, TRAIT_POOL));
    if (Math.random() < 0.25) {
      const t2 = _weightedPick(weights, TRAIT_POOL);
      if (!traits.includes(t2)) traits.push(t2);
    }
  }
  return traits;
}

// Randomly pick a command trait for a new/respawned general.
// Uses empire-weighted selection for campaign generals.
function pickGeneralCommandTrait(campaignTeam) {
  const weights = campaignTeam ? EMPIRE_CMD_WEIGHTS[campaignTeam] : null;
  return _weightedPick(weights, GENERAL_TRAIT_POOL);
}

// Append a timestamped message to a unit's personal history log.
// Used for debugging and the unit inspector panel to trace a unit's life story.
function logHistory(unit, message) {
  if (!unit._history) unit._history = [];
  unit._history.push({ tick: typeof battleTick !== 'undefined' ? battleTick : 0, msg: message });
}

// ── Name Reuse Tracking (Numeral Suffixes) ──
// Global ledger that tracks how many times each base name has been used per team.
// When a name is reused (e.g. a new hero gets the same base name as a dead one),
// it gets a numeral suffix: Marcus, Marcus II, Marcus III, etc.
// This ledger is reset at the start of each campaign in initCampaign().
const _usedNames = { red: {}, blue: {}, green: {} };
// Roman numeral suffixes for reused names (index 0 = first use = no suffix)
const NUMERALS = ['', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X'];

// Get a display name with an appropriate numeral suffix.
// First use of 'Marcus' returns 'Marcus'. Second use returns 'Marcus II', etc.
// Automatically increments the usage count in the ledger.
function getNumberedName(baseName, team) {
  if (!_usedNames[team]) _usedNames[team] = {};
  const count = _usedNames[team][baseName] || 0;   // How many times this name was used before
  _usedNames[team][baseName] = count + 1;           // Record this new usage
  // First use (count=0): no suffix. Second use (count=1): 'II'. And so on.
  return count > 0 ? `${baseName} ${NUMERALS[count] || (count + 1)}` : baseName;
}

// ── Hero Naming & Ascension ──
// When a unit reaches enough kills (HERO_ASCEND_KILLS), they "ascend" to hero
// status: they get a name from the name bank, a stat boost (+15% HP, +10% damage),
// and are added to the named hero queue for tracking.
//
// The name bank cycles through historical names (NAME_BANK_RED for Rome,
// NAME_BANK_BLUE for barbarians). If the bank wraps, names get numeral suffixes.
function assignHeroName(unit) {
  const bank = unit.team === 'red' ? NAME_BANK_RED : unit.team === 'green' ? NAME_BANK_GREEN : NAME_BANK_BLUE;
  const idx = unit.team === 'red' ? _nameIndexRed++ : unit.team === 'green' ? _nameIndexGreen++ : _nameIndexBlue++;
  const baseName = bank[idx % bank.length];   // Cycle through the bank
  unit.identity = getNumberedName(baseName, unit.team); // Apply numeral if reused

  // Preserve campaign persistence first; otherwise fall back to the standalone ledger.
  if (!unit._persistKills) {
    const ledger = GlobalStats.heroLedger || {};
    const key = `${unit.team}_${unit.identity}`;
    unit._persistKills = ledger[key] || 0;
  }

  if (!namedHeroQueue.includes(unit)) namedHeroQueue.push(unit); // Add to the active hero roster

  // Named hero stat buffs: heroes are slightly stronger than regular units
  unit.health = Math.round(unit.health * 1.15);   // +15% HP
  unit.maxHP = Math.round(unit.maxHP * 1.15);
  unit._heroDmgMul = 1.10;                         // +10% damage multiplier

  logHistory(unit, `Named "${unit.identity}" after ${unit.kills} kills${unit._persistKills ? ` (${unit._persistKills} from prior battles)` : ''}`);
  console.log(`%c⚔ HERO %c${unit.identity} %c(${unit.team}) ascends with ${unit.kills} kills`,
    'color:#ffd700;font-weight:bold', 'color:#fff;font-weight:bold', 'color:#888');
}

// Check if an unnamed unit has earned enough kills to become a named hero.
// Called after each kill. If the hero queue isn't full, ascend immediately.
// If the queue is full, the unit waits until a hero dies and frees a slot.
function tryHeroAscension(unit) {
  if (unit.identity) return;                       // Already a named hero
  const totalKills = totalUnitKills(unit);
  if (totalKills < HERO_ASCEND_KILLS) return;      // Not enough kills yet
  assignHeroName(unit);                            // Veterans who earn it are always named
}

// Called when a named hero unit dies. Removes them from the hero queue,
// logs their death, and promotes the highest-kill unnamed unit to fill
// the empty hero slot (if one qualifies).
function onHeroDied(deadUnit) {
  // Remove the dead hero from the active hero roster
  namedHeroQueue = namedHeroQueue.filter(u => u !== deadUnit);
  logHistory(deadUnit, `Fell in battle as "${deadUnit.identity}"`);
  console.log(`%c☠ HERO %c${deadUnit.identity} %c(${deadUnit.team}) has fallen — ${deadUnit.kills} kills`,
    'color:#ff4444;font-weight:bold', 'color:#fff;font-weight:bold', 'color:#888');

  // No replacement-slot system is needed now that naming is no longer capped.
}

// ── In-Battle General Promotion ──
// Called when the current battle leader dies (in the die() method).
// Finds the highest-kill surviving unit on the same team and promotes them
// to general. The new general gets a health boost and becomes the team leader.
//
// Special cases:
//   - Garrison teams (no general) cannot promote a new leader
//   - If a LowNobility unit is promoted, HighNobility units on the same team
//     resent it (cosmetic flag, could affect morale in future versions)
//   - If the promoted unit isn't already a named hero, they get a name
function promoteNewGeneral(team) {
  // Garrison sides fight leaderless — they can't promote a new general
  if (window._campaignBattle && window._campaignBattle.garrisonTeam === team) return null;

  // Find the highest-kill alive non-leader unit on this team
  let best = null, bestKills = -1;
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    if (u.team !== team || !u.alive || u.isLeader) continue;
    if (u.kills > bestKills) { best = u; bestKills = u.kills; }
  }
  if (!best) return null; // No one left to promote

  // Promote this unit to general
  best.isLeader = true;
  best.health = Math.min(best.health + TUNE.unitHP, best.maxHP * TUNE.leaderHpMul); // Health boost
  best.maxHP = Math.round(TUNE.unitHP * TUNE.leaderHpMul);
  teamLeaders[team] = best;  // Register as the new team leader
  logHistory(best, `Promoted to General of ${team} army`);
  if (!best.identity) assignHeroName(best); // Ensure they have a name
  console.log(`%c👑 NEW GENERAL %c${best.identity || 'Unknown'} %c(${team}) — ${best.kills} kills`,
    'color:#ffd700;font-weight:bold', 'color:#fff;font-weight:bold', 'color:#888');

  // Social tension: if a commoner is promoted, nobles resent it
  if (best.socialClass === 'LowNobility') {
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u.team === team && u.alive && u.socialClass === 'HighNobility' && u !== best) {
        u.respistedLeader = true; // Flag for potential morale penalty
        logHistory(u, `Resents ${best.identity || 'new general'} — a commoner promoted above them`);
      }
    }
  }
  return best;
}

// ── Persistent Cross-Round Statistics (localStorage) ──
// Tracks lifetime stats across all standalone battles (not campaign battles).
// Saved to localStorage so they persist between browser sessions.
let GlobalStats = {
  totalRounds: 0,    // Total number of standalone battles played
  winsRed: 0,        // How many times red won
  winsBlue: 0,       // How many times blue won
  durations: [],     // Array of battle duration times (ms)
  totalKills: 0,     // Lifetime kills across all battles
};
try { const s = localStorage.getItem('LandSim_Stats'); if (s) GlobalStats = JSON.parse(s); } catch(e) {}
// Write current stats to localStorage.
function saveStats() { localStorage.setItem('LandSim_Stats', JSON.stringify(GlobalStats)); }

// ── Pre-rendered Ground Texture ──
// The battle background is pre-rendered to an offscreen canvas to avoid
// re-drawing terrain features every frame. Different terrain types (field,
// village, capital, wilderness) have different color palettes and features.
const groundCanvas = document.createElement('canvas');
groundCanvas.width = WIDTH; groundCanvas.height = HEIGHT;
let _currentTerrainBase = '#2d4a1a'; // tracks current terrain base color for canvas fill

// Color palettes for each terrain type. Used by buildGround() to paint
// the background with terrain-appropriate colors and features.
const TERRAIN_PALETTES = {
  field:      { base: '#2d4a1a', patch: 'rgba(0,0,0,',  border: 'rgba(200,200,150,0.15)', name: 'Grassland' },
  village:    { base: '#3a3a28', patch: 'rgba(80,60,20,', border: 'rgba(180,160,100,0.20)', name: 'Farmland' },
  capital:    { base: '#2a2a30', patch: 'rgba(40,30,20,', border: 'rgba(200,180,120,0.25)', name: 'City Outskirts' },
  wilderness: { base: '#1a3020', patch: 'rgba(0,20,0,',   border: 'rgba(80,120,60,0.15)',   name: 'Dense Forest' },
};

// Build the battle ground texture for a specific terrain type.
// Paints the offscreen canvas with the terrain's base color, random patches,
// and terrain-specific features (farm plots, stone roads, tree clusters).
// Called once at the start of each battle.
function buildGround(terrain) {
  const pal = TERRAIN_PALETTES[terrain] || TERRAIN_PALETTES.field;
  _currentTerrainBase = pal.base; // store for canvas background fill
  const g = groundCanvas.getContext('2d');
  g.fillStyle = pal.base;
  g.fillRect(0, 0, WIDTH, HEIGHT);
  // Subtle terrain patches
  for (let i = 0; i < 180; i++) {
    const px = Math.random() * WIDTH, py = Math.random() * HEIGHT;
    const r  = 30 + Math.random() * 80;
    const alpha = 0.03 + Math.random() * 0.05;
    g.fillStyle = `${pal.patch}${alpha})`;
    g.beginPath(); g.ellipse(px, py, r, r * 0.6, Math.random()*Math.PI, 0, Math.PI*2); g.fill();
  }
  // Terrain-specific features
  if (terrain === 'village') {
    // Farm plots
    for (let i = 0; i < 12; i++) {
      const px = 100 + Math.random() * (WIDTH - 200), py = 100 + Math.random() * (HEIGHT - 200);
      g.strokeStyle = 'rgba(120,100,50,0.08)';
      g.lineWidth = 1;
      g.strokeRect(px, py, 60 + Math.random() * 80, 40 + Math.random() * 60);
    }
  } else if (terrain === 'capital') {
    // Stone road through center
    g.fillStyle = 'rgba(100,90,70,0.12)';
    g.fillRect(0, HEIGHT/2 - 30, WIDTH, 60);
    // Wall remnants
    for (let i = 0; i < 6; i++) {
      const px = Math.random() * WIDTH, py = Math.random() * HEIGHT;
      g.fillStyle = 'rgba(80,75,65,0.10)';
      g.fillRect(px, py, 4 + Math.random() * 30, 4 + Math.random() * 8);
    }
  } else if (terrain === 'wilderness') {
    // Tree clusters
    for (let i = 0; i < 40; i++) {
      const px = Math.random() * WIDTH, py = Math.random() * HEIGHT;
      const r = 8 + Math.random() * 20;
      g.fillStyle = `rgba(15,50,15,${0.06 + Math.random() * 0.08})`;
      g.beginPath(); g.arc(px, py, r, 0, Math.PI * 2); g.fill();
    }
  }
  // Faint grid
  g.strokeStyle = 'rgba(255,255,255,0.025)';
  g.lineWidth = 1;
  for (let x = 0; x < WIDTH; x += 200)  { g.beginPath(); g.moveTo(x,0); g.lineTo(x,HEIGHT); g.stroke(); }
  for (let y = 0; y < HEIGHT; y += 200) { g.beginPath(); g.moveTo(0,y); g.lineTo(WIDTH,y); g.stroke(); }
  // Border
  g.strokeStyle = pal.border;
  g.lineWidth = 3;
  g.strokeRect(3, 3, WIDTH-6, HEIGHT-6);
}
buildGround('field'); // default

// ═══════════════════════════════════════════════════════════════════════════════
// UNIT CLASS
// ═══════════════════════════════════════════════════════════════════════════════
// The core entity in the battle simulator. Each Unit represents a single
// warrior on the battlefield. Units have:
//   - Health, stamina, morale (personal + team)
//   - A state machine: IDLE → MARCH → MELEE/CHARGE → FLEEING → DEAD
//   - Social class (HighNobility = 10% chance, gets buffs)
//   - Optional hero identity (name, earned through kills)
//   - A Matter.js physics body for collision and movement
//   - Formation slot tracking for organized line formations
//   - Pulse melee system: fight briefly, pull back, repeat
//   - Javelin system: 1-2 javelins thrown before melee contact
// ═══════════════════════════════════════════════════════════════════════════════
class Unit {
  constructor(x, y, team, opts = {}) {
    // ── Core Identity & State ──
    this.team        = team;                        // 'red' or 'blue'
    this.health      = opts.health || TUNE.unitHP;  // Current HP
    this.maxHP       = this.health;                 // Maximum HP (for health bars)
    this.stamina     = 100;                         // Affects combat effectiveness
    this.morale      = 100;                         // Personal morale (0 = rout)

    // ── State Machine ──
    // Possible states: IDLE, MARCH, MELEE, MELEE_REST, CHARGE, FLEEING, DEAD
    this.state       = 'IDLE';
    this.enemy       = null;       // Current target enemy unit
    this.lockedEnemy = null;       // Target-locked enemy (prevents constant retargeting)
    this.lockTimer   = 0;          // Ticks remaining on target lock
    this.alive       = true;       // False once killed
    this.deathAlpha  = 1.0;        // Fade-out alpha for death animation
    this.isLeader    = false;      // True if this unit is the team's general/leader

    // ── Formation Tracking ──
    this.formationX  = 0;          // X offset from team centroid (formation slot)
    this.formationY  = 0;          // Y offset from team centroid (formation slot)
    this.localShock  = 0;          // Local disruption level from nearby combat
    this.lastChargeTick = -9999;   // Last tick this unit charged (cooldown)
    this.chargeTargetId = null;    // Body ID of charge target
    this.rankIndex = 0;            // Row in formation (0 = front rank)
    this.rowIndex  = 0;            // Column in formation
    this.squadId = 0;              // Which squad this unit belongs to
    this.routStartTick = null;     // Tick when this unit started fleeing
    this.retargetAt = 0;           // Tick when next retarget is allowed
    this.facing = team === 'red' ? 0 : Math.PI; // Direction unit faces (radians)

    // ── Local Awareness (updated each tick) ──
    this.nearbyAllies = 0;         // Count of friendly units within awareness radius
    this.enemiesInFront = 0;       // Enemies in the unit's forward arc
    this.enemiesOnFlank = 0;       // Enemies on the unit's sides/rear
    this.meleeContactTicks = 0;    // How many ticks this unit has been in melee
    this.personalMorale = 0;       // Bonus/malus to morale (from nobility, etc.)

    // ── Pulse Melee System ──
    // Warriors don't just stand and hack — they fight briefly, pull back to
    // catch their breath, then re-engage. This creates realistic ebb-and-flow.
    this.pulseFightTicks = 0;      // Ticks spent fighting in current burst
    this.pulseRestTicks  = 0;      // Ticks spent resting between bursts
    this.pulseResting    = false;  // Currently in a rest phase?

    // ── Javelin System ──
    // Each warrior carries 1-2 javelins, thrown at enemies before melee contact.
    this.javelins = 1 + Math.floor(Math.random() * 2); // 1 or 2 javelins
    this.lastJavTick = -9999;      // Last tick a javelin was thrown (cooldown)

    // ── Leader Proximity ──
    this.distToLeader = Infinity;  // Distance to team leader (affects morale)

    // ── Hero & Nobility System ──
    this.kills = 0;                // Kill count this battle
    // 10% chance of being HighNobility (gets buffs), 90% LowNobility
    this.socialClass = Math.random() < 0.10 ? 'HighNobility' : 'LowNobility';
    this.identity = null;          // null = anonymous grunt, string = named hero
    // Determine campaign team for empire-weighted trait selection
    const _cTeam = window._campaignBattle
      ? (team === 'red' ? window._campaignBattle.campaignTeamRed : window._campaignBattle.campaignTeamBlue)
      : null;
    this.traits = pickTraits(_cTeam); // Empire-weighted personal traits
    this.respitedLeader = false;   // True if this noble resents a commoner being promoted
    this._history = [];            // Personal history log for inspector panel

    // ── Nobility Buff ──
    // HighNobility units are better equipped: +10% HP and +5 base personal morale.
    // This makes them slightly tougher and less likely to break.
    if (this.socialClass === 'HighNobility') {
      this.health = Math.round(this.health * 1.10);
      this.maxHP = Math.round(this.maxHP * 1.10);
      this.personalMorale = 5;
    }
    logHistory(this, `Born as ${this.socialClass}`);

    // ── Trait-Based Stat Modifiers ──
    if (this.traits.includes('ironside'))  { this.health = Math.round(this.health * 1.25); this.maxHP = Math.round(this.maxHP * 1.25); }
    if (this.traits.includes('sluggish'))  { this.health = Math.round(this.health * 1.10); this.maxHP = Math.round(this.maxHP * 1.10); }
    if (this.traits.includes('frail'))     { this.health = Math.round(this.health * 0.85); this.maxHP = Math.round(this.maxHP * 0.85); }

    // ── Veteran Kill-Threshold Bonuses ──
    // Persisted kill count (from previous campaign battles) grants HP/morale buffs.
    const _vetTier = getVeteranTier(this.kills);
    if (_vetTier) {
      this.health = Math.round(this.health * _vetTier.hpMul);
      this.maxHP  = Math.round(this.maxHP  * _vetTier.hpMul);
      this.personalMorale += _vetTier.morale;
    }

    // Optional per-unit overrides (default to global TUNE values).
    // Combat params (override with opts for future mode differentiation)
    this.speed       = opts.speed       || null; // null = use TUNE.speed live
    this.meleeDmg    = opts.meleeDmg    || null; // null = use TUNE.meleeDmg live
    this.aggroRadius = opts.aggroRadius || 9999;

    const cat = team === 'red' ? CAT_RED : CAT_BLUE;
    this.body = Bodies.circle(x, y, UNIT_R, {
      label: 'unit',
      frictionAir: 0.35,    // high drag: warriors don't slide/spin
      friction: 0.4,
      restitution: 0,       // no bouncing
      mass: 1,
      render: { visible: false },
      collisionFilter: { category: cat, mask: CAT_RED | CAT_BLUE | CAT_WALL }
    });
    this.body.unitRef = this;
    World.add(world, this.body);
  }

  // ── Local Awareness (called every tick) ──
  // Scans the spatial grid around this unit to count:
  //   - nearbyAllies:    friendly units within 6 radii (affects morale positively)
  //   - enemiesInFront:  enemies in the forward 60° arc (normal threat)
  //   - enemiesOnFlank:  enemies outside the forward arc (morale-damaging flanking)
  // Also calculates distance to leader and updates personalMorale based on
  // isolation, flanking pressure, and proximity to the general.
  updateLocalAwareness() {
    const { x, y } = this.body.position;
    this.nearbyAllies = 0;
    this.enemiesInFront = 0;
    this.enemiesOnFlank = 0;
    
    const nearby = grid.query(x, y, UNIT_R * 8, []);
    for (let i = 0; i < nearby.length; i++) {
      const u = nearby[i];
      if (u === this || u.state === 'FLEEING') continue;
      const dx = u.body.position.x - x;
      const dy = u.body.position.y - y;
      const d = Math.hypot(dx, dy);
      
      if (u.team === this.team && d < UNIT_R * 6) {
        this.nearbyAllies++;
      } else if (u.team !== this.team && d < UNIT_R * 8) {
        const angle = Math.atan2(dy, dx);
        let diff = angle - this.facing;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        if (Math.abs(diff) < Math.PI / 3) this.enemiesInFront++;
        else this.enemiesOnFlank++;
      }
    }
    
    // Chief proximity — being near the chief is everything
    const leader = teamLeaders[this.team];
    this.distToLeader = (leader && leader.alive)
      ? Math.hypot(leader.body.position.x - x, leader.body.position.y - y)
      : Infinity;
    
    // Personal morale: allies nearby, chief nearby = courage. Isolated/flanked = fear.
    let moraleDelta = 0;
    if (this.nearbyAllies >= 4) moraleDelta += 3;
    else if (this.nearbyAllies >= 2) moraleDelta += 1;
    else moraleDelta -= 4;
    if (this.enemiesOnFlank >= 2) moraleDelta -= 6;
    // Chief's presence: strong bonus when close, penalty when far
    if (this.distToLeader < TUNE.leaderAura) {
      moraleDelta += TUNE.leaderBonus * (1 - this.distToLeader / TUNE.leaderAura) * 0.3;
    } else if (this.distToLeader > TUNE.leaderAura * 2) {
      moraleDelta -= 3;  // too far from chief, losing courage
    }
    this.personalMorale = clamp(this.personalMorale + moraleDelta * 0.02, -30, 20);
  }
  
  // ── Directional Damage Multiplier ──
  // Determines how much extra damage a unit takes based on the angle of attack.
  // Attacks from the front (within 60° arc) deal normal damage (1.0x).
  // Attacks from the side (60°-120°) deal 1.8x damage.
  // Attacks from the rear (behind 120°) deal 2.5x damage.
  // This makes flanking and rear charges devastatingly effective.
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
  
  // ── Enemy Targeting ──
  // Finds the closest living enemy unit that isn't fleeing.
  // Uses a tiered search strategy for performance:
  //   1. Check within 200px (spatial grid query) — fast, covers nearby melee
  //   2. Check within 800px — wider scan for approaching enemies
  //   3. Full array scan — last resort, catches stragglers
  // The `exclude` param lets us skip a specific unit (e.g. current target).
  findEnemy(exclude) {
    const { x, y } = this.body.position;
    // Search nearby first (200px), fallback to wider if nothing found
    let best = null, bestDist = Infinity;
    const nearby = grid.query(x, y, 200, []);
    for (let i = 0; i < nearby.length; i++) {
      const u = nearby[i];
      if (u === exclude || u.team === this.team || u.state === 'FLEEING') continue;
      const d = Math.hypot(u.body.position.x - x, u.body.position.y - y);
      if (d < bestDist) { best = u; bestDist = d; }
    }
    if (best) return best;
    // Wider search if no enemy nearby
    const wide = grid.query(x, y, 800, []);
    for (let i = 0; i < wide.length; i++) {
      const u = wide[i];
      if (u === exclude || u.team === this.team || u.state === 'FLEEING') continue;
      const d = Math.hypot(u.body.position.x - x, u.body.position.y - y);
      if (d < bestDist) { best = u; bestDist = d; }
    }
    if (best) return best;
    // Last resort: full scan
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u === exclude || u.team === this.team || !u.alive || u.state === 'FLEEING') continue;
      const d = Math.hypot(u.body.position.x - x, u.body.position.y - y);
      if (d < bestDist) { best = u; bestDist = d; }
    }
    return best;
  }

  // ── Movement Steering ──
  // Moves this unit toward (tx, ty) while applying:
  //   1. Same-team separation: gently pushes overlapping allies apart
  //   2. Leader magnetism: pulls unit toward its general (stronger at range edge)
  //   3. Stamina modifier: exhausted units move slower
  //   4. Trait bonuses: 'swift' trait gives +12% speed
  // Also gradually rotates the unit's facing toward the target direction.
  steer(tx, ty, opts = {}) {
    const { x, y } = this.body.position;
    // Soft same-team separation: nudge away from overlapping allies
    let sepX = 0, sepY = 0;
    const sepNear = grid.query(x, y, UNIT_R * 2.5, []);
    for (let i = 0; i < sepNear.length; i++) {
      const u = sepNear[i];
      if (u === this || u.team !== this.team) continue;
      const sx = x - u.body.position.x;
      const sy = y - u.body.position.y;
      const sd = Math.hypot(sx, sy);
      if (sd > 0 && sd < UNIT_R * 2.5) {
        const strength = (1 - sd / (UNIT_R * 2.5)) * 1.5;
        sepX += (sx / sd) * strength;
        sepY += (sy / sd) * strength;
      }
    }
    // Magnetic pull toward leader — stronger near edge of command radius
    let chiefX = 0, chiefY = 0;
    if (this.state !== 'FLEEING' && this.distToLeader < Infinity) {
      const leader = teamLeaders[this.team];
      if (leader && leader.alive) {
        const ratio = this.distToLeader / TUNE.commandRadius; // 0=at chief, 1=at edge
        const lx = leader.body.position.x - x;
        const ly = leader.body.position.y - y;
        const ld = Math.hypot(lx, ly);
        if (ld > 1) {
          let pull = 0;
          if (ratio > 1.0) {
            // Beyond command radius — hard snap back
            pull = 8.0 + (ratio - 1.0) * 20.0;
          } else if (ratio > 0.2) {
            // 20%-100%: ramps from 0 → 6.0
            pull = (ratio - 0.2) * 7.5;
          }
          if (pull > 0) {
            chiefX = (lx / ld) * pull;
            chiefY = (ly / ld) * pull;
          }
        }
      }
    }
    const dx = tx - x + sepX + chiefX;
    const dy = ty - y + sepY + chiefY;
    const dist = Math.hypot(dx, dy);
    if (dist < 1) return;
    const base = this.speed || TUNE.speed;
    const staminaMod = this.stamina > 50 ? 1.0 : this.stamina > 20 ? 0.75 : 0.45;
    let traitSpd = 1.0;
    if (this.traits) {
      if (this.traits.includes('swift')) traitSpd *= 1.12;
      if (this.traits.includes('ironside')) traitSpd *= 0.92;
      if (this.traits.includes('sluggish')) traitSpd *= 0.90;
      if (this.traits.includes('frail')) traitSpd *= 1.15;
      if (this.traits.includes('defiant')) {
        const alive = units.filter(u => u.team === this.team && u.alive).length;
        const total = units.filter(u => u.team === this.team).length;
        if (total > 0 && alive / total <= 0.25) traitSpd *= 1.20;
      }
    }
    // Veteran speed bonus
    const _vt = getVeteranTier(this.kills);
    if (_vt) traitSpd *= _vt.spdMul;
    const spd = base * staminaMod * (opts.speedMul || 1) * traitSpd;
    Body.setVelocity(this.body, { x: (dx / dist) * spd, y: (dy / dist) * spd });
    // Kill spin — warriors don't rotate like tops
    Body.setAngularVelocity(this.body, 0);
    
    // Update facing toward target (not separation-adjusted direction)
    const tdx = tx - x, tdy = ty - y;
    if (Math.hypot(tdx, tdy) > 2) {
      const targetFacing = Math.atan2(tdy, tdx);
      let faceDiff = targetFacing - this.facing;
      while (faceDiff > Math.PI) faceDiff -= Math.PI * 2;
      while (faceDiff < -Math.PI) faceDiff += Math.PI * 2;
      this.facing += faceDiff * 0.15;
    }
  }

  // ── Damage Entry Point ──
  // ALL damage goes through this method. It applies:
  //   1. Defender trait: 'stalwart' = -15% frontal damage
  //   2. Attacker trait: hero damage multiplier (+10% for named heroes)
  //   3. Attacker trait: 'shield_breaker' = 10% chance for double damage
  //   4. Attacker trait: 'vengeful' = +30% damage when attacker is below 40% HP
  //   5. Attacker trait: 'bloodthirsty' = +20% melee damage
  //
  // After applying modifiers, subtracts from health. If health <= 0:
  //   - Credits the kill to the attacker (increments their kill count)
  //   - Checks if the attacker qualifies for hero ascension
  //   - Logs named hero deaths to the kill feed
  //   - Calls die() to handle death consequences
  //
  // facingMul: 1.0 = frontal, 1.8 = side, 2.5 = rear (from getFacingDamageMul)
  // attackerTeam: team dealing damage (for stat tracking)
  // attackerUnit: the specific unit dealing damage (for kill credit + trait checks)
  takeDamage(amt, facingMul = 1, attackerTeam = null, attackerUnit = null) {
    if (!this.alive) return;
    // ── Defender traits ──
    // Stalwart: 15% less frontal damage
    if (this.traits.includes('stalwart') && facingMul <= 1.0) amt *= 0.85;
    // Shieldwall: -20% damage when 3+ allies nearby
    if (this.traits.includes('shieldwall')) {
      const { x, y } = this.body.position;
      const nearby = grid.query(x, y, UNIT_R * 5, []);
      let allyCount = 0;
      for (let i = 0; i < nearby.length; i++) { if (nearby[i].team === this.team && nearby[i] !== this && nearby[i].alive) allyCount++; }
      if (allyCount >= 3) amt *= 0.80;
    }

    // ── Attacker traits ──
    if (attackerUnit) {
      // Hero damage multiplier
      if (attackerUnit._heroDmgMul) amt *= attackerUnit._heroDmgMul;
      // Shield breaker: 10% crit for double damage
      if (attackerUnit.traits.includes('shield_breaker') && Math.random() < 0.10) amt *= 2;
      // Vengeful: +30% dmg when below 40% hp
      if (attackerUnit.traits.includes('vengeful') && attackerUnit.health < attackerUnit.maxHP * 0.4) amt *= 1.3;
      // Bloodthirsty: +20% melee damage
      if (attackerUnit.traits.includes('bloodthirsty')) amt *= 1.2;
      // Berserker: +35% damage when below 30% HP
      if (attackerUnit.traits.includes('berserker') && attackerUnit.health < attackerUnit.maxHP * 0.3) amt *= 1.35;
      // Flanker: +40% flank damage dealt
      if (attackerUnit.traits.includes('flanker') && facingMul > 1.0) amt *= 1.40;
      // Duelist: +25% damage in 1v1 (no other enemies within radius)
      if (attackerUnit.traits.includes('duelist')) {
        const { x: ax, y: ay } = attackerUnit.body.position;
        const nearbyE = grid.query(ax, ay, UNIT_R * 6, []);
        let enemyCount = 0;
        for (let i = 0; i < nearbyE.length; i++) { if (nearbyE[i].team !== attackerUnit.team && nearbyE[i].alive) enemyCount++; }
        if (enemyCount <= 1) amt *= 1.25;
      }
      // Opportunist: +20% charge damage
      if (attackerUnit.traits.includes('opportunist') && attackerUnit.state === 'CHARGE') amt *= 1.20;
      // Formation fighter: +10% damage when 4+ allies nearby
      if (attackerUnit.traits.includes('formation_fighter')) {
        if (attackerUnit.nearbyAllies >= 4) amt *= 1.10;
      }
      // Defiant: +20% damage when last 25% of team alive
      if (attackerUnit.traits.includes('defiant')) {
        const alive = units.filter(u => u.team === attackerUnit.team && u.alive).length;
        const total = units.filter(u => u.team === attackerUnit.team).length;
        if (total > 0 && alive / total <= 0.25) amt *= 1.20;
      }
      // Veteran kill-threshold damage bonus
      const _avt = getVeteranTier(attackerUnit.kills);
      if (_avt) amt *= _avt.dmgMul;
    }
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
      // Credit kill to attacker
      if (attackerUnit && attackerUnit.alive) {
        attackerUnit.kills++;
        logHistory(attackerUnit, `Slew ${this.identity || 'a warrior'} (${this.team})`);
        tryHeroAscension(attackerUnit);
      }
      // Kill feed: log named hero deaths
      if (this.identity) {
        heroKillFeed.push({
          tick: battleTick,
          killerName: attackerUnit && attackerUnit.identity ? attackerUnit.identity : null,
          killerTeam: attackerUnit ? attackerUnit.team : srcTeam,
          victimName: this.identity,
          victimTeam: this.team,
          wasLeader: this.isLeader,
        });
        if (heroKillFeed.length > 30) heroKillFeed.shift();
      }
      this.die();
    }
  }

  // ── Death Handler ──
  // Called when this unit's health drops to 0 or below.
  // Handles all death consequences:
  //   1. Sets alive=false, state='DEAD', makes physics body static
  //   2. Zeroes collision so dead bodies don't block living units
  //   3. Updates team morale (% of army still alive)
  //   4. Emits a morale shock wave to nearby allies (they see a comrade fall)
  //   5. If this was a named hero, calls onHeroDied() for replacement
  //   6. If this was the leader/general:
  //      a. Sets the campaign death flag BEFORE promoting a replacement
  //         (critical for campaign.js to detect original general death)
  //      b. Tries to promote a replacement general (promoteNewGeneral)
  //      c. If no replacement found: guaranteed army rout (-100 morale)
  //      d. If replacement found: moderate morale hit + local shock wave
  //   7. Checks if team morale has dropped below the flee threshold
  die() {
    if (!this.alive) return;
    this.alive = false;
    this.state = 'DEAD';
    Body.setStatic(this.body, true);
    // Zero out collision so dead bodies don't block rear ranks filling the gap
    this.body.collisionFilter = { category: 0, mask: 0 };
    GlobalStats.totalKills = (GlobalStats.totalKills || 0) + 1;
    // Team morale = % of army still alive (uses cached counts for speed)
    const totalTeam = this.team === 'red' ? units.filter(u => u.team === 'red').length : units.filter(u => u.team === 'blue').length;
    const aliveCount = this.team === 'red' ? _tickCache.redAlive : _tickCache.blueAlive;
    teamMorale[this.team] = totalTeam > 0 ? Math.round((aliveCount / totalTeam) * 100) : 0;
    applyShock(this.body.position.x, this.body.position.y, this.team, 150, -12, 5);
    
    // Named hero death logging
    if (this.identity) {
      onHeroDied(this);
    }
    
    // Leader death — try to promote replacement, rout if none found
    if (this.isLeader) {
      this.isLeader = false;
      // Track campaign general death before promotion replaces teamLeaders
      if (window._campaignBattle) {
        const cfg = window._campaignBattle;
        if (this.identity && this.identity === cfg.redGeneralName && this.team === 'red') {
          cfg._redGeneralFell = true;
        }
        if (this.identity && this.identity === cfg.blueGeneralName && this.team === 'blue') {
          cfg._blueGeneralFell = true;
        }
      }
      teamLeaders[this.team] = null;
      const replacement = promoteNewGeneral(this.team);
      if (!replacement) {
        moraleModifier[this.team] -= 100;  // no replacement = guaranteed rout
        routeEntireTeam(this.team);
      } else {
        // Leader died but replaced — moderate morale hit, no rout
        moraleModifier[this.team] -= TUNE.leaderDeath;
        applyShock(this.body.position.x, this.body.position.y, this.team, 200, -15, 3);
      }
    }
    
    // Check if team morale has dropped below threshold — cohesive army rout
    if (teamMorale[this.team] + moraleModifier[this.team] < TUNE.fleeAt) {
      routeEntireTeam(this.team);
    }
  }

  // ── Per-Tick Update (called every simulation tick) ──
  // The main behavior function for each unit. Runs the state machine:
  //
  // Priority (evaluated top to bottom, first match wins):
  //   1. Dead → fade out animation, skip everything
  //   2. Fleeing → run away from enemies, can be chased and killed
  //   3. Rally command → move toward team centroid to regroup
  //   4. Melee combat → fight/rest in pulse pattern, deal damage
  //   5. Charge → sprint at a target enemy for bonus impact damage
  //   6. March → advance toward the nearest enemy in formation
  //
  // Also handles:
  //   - Stamina regeneration (slow, constant)
  //   - Local shock decay (disruption fades over time)
  //   - Target lock cooldown
  //   - Local awareness updates (allies, enemies, leader distance)
  //   - Trait effects (inspiring aura, stubborn morale floor)
  update() {
    if (!this.alive) {
      this.deathAlpha = Math.max(0, this.deathAlpha - 0.006);
      return;
    }

    this.stamina = Math.min(100, this.stamina + 0.07);
    this.localShock *= 0.985;
    if (this.lockTimer > 0) this.lockTimer--;
    this.updateLocalAwareness();

    // ── Trait effects ──
    // Brave: halve morale penalty from shock
    if (this.traits.includes('brave')) {
      this.localShock = this.localShock * 0.5;
    }
    // Craven: flee at higher morale threshold (40% instead of team-level)
    if (this.traits.includes('craven') && this.state !== 'FLEEING') {
      const effectiveMorale = teamMorale[this.team] + moraleModifier[this.team] + this.personalMorale + this.localShock;
      if (effectiveMorale < 40) {
        this.state = 'FLEEING';
        this.routStartTick = battleTick;
        this.meleeContactTicks = 0;
        return;
      }
    }
    // Stubborn: cannot be forced to flee until morale < 10
    if (this.traits.includes('stubborn') && this.state === 'FLEEING') {
      const effectiveMorale = teamMorale[this.team] + moraleModifier[this.team] + this.personalMorale + this.localShock;
      if (effectiveMorale >= 10) {
        this.state = 'MARCH'; // refuse to flee
      }
    }
    // Bloodthirsty: morale slowly drains when not in combat
    if (this.traits.includes('bloodthirsty') && this.state !== 'MELEE' && this.state !== 'CHARGE') {
      this.personalMorale = Math.max(-30, this.personalMorale - 0.15);
    }
    // Inspiring: nearby allies gain morale when this unit is in combat
    if (this.traits.includes('inspiring') && (this.state === 'MELEE' || this.state === 'CHARGE') && battleTick % 10 === 0) {
      const { x, y } = this.body.position;
      const nearby = grid.query(x, y, UNIT_R * 6, []);
      for (let ni = 0; ni < nearby.length; ni++) {
        const n = nearby[ni];
        if (n.team === this.team && n !== this && n.alive) n.personalMorale = Math.min(30, n.personalMorale + 0.5);
      }
    }
    // Loyal: +15 morale when near leader
    if (this.traits.includes('loyal') && !this.isLeader) {
      const leader = teamLeaders[this.team];
      if (leader && leader.alive) {
        const d = Math.hypot(this.body.position.x - leader.body.position.x, this.body.position.y - leader.body.position.y);
        if (d < UNIT_R * 12) this.personalMorale = Math.min(30, this.personalMorale + 0.3);
      }
    }
    // Warcry: -8 morale to nearby enemies when first entering combat (once per battle)
    if (this.traits.includes('warcry') && !this._warcriedDone && (this.state === 'MELEE' || this.state === 'CHARGE')) {
      this._warcriedDone = true;
      const { x, y } = this.body.position;
      applyShock(x, y, this.team, UNIT_R * 8, 0, -8);
    }
    // Resolute: takes 30% less morale damage from ally deaths (reduced localShock)
    if (this.traits.includes('resolute') && this.localShock < 0) {
      this.localShock *= 0.70;
    }
    // Tireless: stamina drains 40% slower (add back 40% of stamina cost)
    if (this.traits.includes('tireless') && this.stamina < 100) {
      this.stamina = Math.min(100, this.stamina + 0.028);
    }
    // Second wind: recovers stamina 2× faster when not in melee
    if (this.traits.includes('second_wind') && this.state !== 'MELEE' && this.state !== 'CHARGE') {
      this.stamina = Math.min(100, this.stamina + 0.07); // double the base 0.07
    }
    // Berserker: below 30% HP, refuse to flee (ignore morale)
    if (this.traits.includes('berserker') && this.health < this.maxHP * 0.3 && this.state === 'FLEEING') {
      this.state = 'MARCH';
      this.personalMorale = Math.max(this.personalMorale, 5);
    }

    let cmd = teamCommands[this.team];
    const commandActive = isCommandActiveForUnit(this);
    // Headstrong: 15% chance per tick to override RALLY/HOLD with ADVANCE behavior
    if (this.traits.includes('headstrong') && commandActive && (cmd.type === 'RALLY' || cmd.type === 'HOLD')) {
      if (Math.random() < 0.15) {
        cmd = { ...cmd, type: 'ADVANCE' }; // local override only
      }
    }
    const commandFx = commandActive ? getCommandEffects(this.team) : COMMAND_DEFS.NONE;

    // ── FLEEING + ROUT MASSACRE ──
    // 80%+ of ancient casualties happened during the rout.
    // Fleeing warriors expose their backs — nearby enemies cut them down.
    if (this.state === 'FLEEING') {
      if (this.routStartTick !== null && battleTick - this.routStartTick > TUNE.routFadeAfterTicks) {
        this.takeDamage(this.health + 1);
        return;
      }
      const { x, y } = this.body.position;
      const attackDir = getTeamAttackDir(this.team);
      const scatter = ((this.body.id * 7919) % 100) / 100 * 0.8 - 0.4;
      this.steer(x - attackDir * 200, y + Math.sin(scatter) * 120, { speedMul: 1.1 });
      this.stamina = Math.max(0, this.stamina - 0.04);
      
      // Rout massacre: only nearby enemies actually pursuing/idle deal damage
      let massacreHits = 0;
      const nearby = grid.query(x, y, UNIT_R * TUNE.routMassacreDist, []);
      for (let i = 0; i < nearby.length; i++) {
        const u = nearby[i];
        if (u.team === this.team || u.state === 'FLEEING') continue;
        const d = Math.hypot(u.body.position.x - x, u.body.position.y - y);
        if (d < UNIT_R * TUNE.routMassacreDist) {
          massacreHits++;
          if (massacreHits > 3) break;
        }
      }
      if (massacreHits > 0) {
        this.takeDamage(TUNE.routMassacreDmg * massacreHits, 2.5, this.team === 'red' ? 'blue' : 'red');
        if (!this.alive) return;
      }
      return;
    }

    // ── Target acquisition ──
    const { x, y } = this.body.position;
    const enemyInvalid = !this.enemy || !this.enemy.alive || this.enemy.state === 'FLEEING';
    const ticksSincePick = battleTick - (this._targetPickedAt || 0);
    let shouldRetarget = false;
    if (this.state !== 'MELEE' && ticksSincePick > 60) {
      // If we haven't gotten closer, switch to someone else
      if (this.enemy && this.enemy.alive) {
        const curDist = Math.hypot(this.enemy.body.position.x - x, this.enemy.body.position.y - y);
        if (curDist > (this._targetPickDist || Infinity) * 0.7) {
          shouldRetarget = true;
          this._excludeTarget = this.enemy; // try to pick someone different
        }
      }
      shouldRetarget = true;
    }
    if (enemyInvalid || shouldRetarget) {
      const exclude = this._excludeTarget;
      this.enemy = this.findEnemy(exclude);
      // If only option is the excluded one, take it
      if (!this.enemy) this.enemy = this.findEnemy();
      this._excludeTarget = null;
      this._targetPickedAt = battleTick;
      if (this.enemy) {
        this._targetPickDist = Math.hypot(this.enemy.body.position.x - x, this.enemy.body.position.y - y);
      }
    }
    if (!this.enemy) {
      this.lockedEnemy = null;
      this.state = 'IDLE';
      return;
    }

    const ex = this.enemy.body.position.x, ey = this.enemy.body.position.y;
    const dist = Math.hypot(ex - x, ey - y);
    const attackDir = getTeamAttackDir(this.team);
    const oc = teamCentroids[this.team];

    // ── TEST MODE: Blob team ──
    if (testModeEnabled && this.team === testModeBlobTeam) {
      if (dist <= UNIT_R * 2.5) {
        this.state = 'MELEE';
        this.lockedEnemy = this.enemy;
        this.lockTimer = TUNE.lockFrames;
        this.steer(ex, ey, { speedMul: 0.5 });
        if (this.enemy.alive) this.enemy.takeDamage(TUNE.meleeDmg, 1.0, this.team, this);
      } else {
        this.state = 'MARCH';
        this.steer(ex, ey, { speedMul: 1.0 });
      }
      return;
    }

    // ── RALLY: chief orders regroup — units rally AROUND leader, tight radius ──
    if (cmd.type === 'RALLY' && commandActive && this.state !== 'MELEE' && this.distToLeader < UNIT_R * 25) {
      const leader = teamLeaders[this.team];
      if (leader && leader.alive) {
        this.state = 'MARCH';
        this.lockedEnemy = null;
        this.lockTimer = 0;
        this.meleeContactTicks = 0;
        // Steer toward leader but stop when within tight rally radius
        const lx = leader.body.position.x, ly = leader.body.position.y;
        const rallyR = UNIT_R * 8; // tight rally circle
        if (this.distToLeader > rallyR) {
          this.steer(lx, ly, { speedMul: 1.15 });
        } else {
          // Already within rally radius — hold position
          this.state = 'IDLE';
          Body.setVelocity(this.body, { x: 0, y: 0 });
        }
        this.stamina = Math.max(0, this.stamina - 0.01);
        return;
      }
    }

    // ── HOLD: return to formation slot around leader ──
    if (cmd.type === 'HOLD' && commandActive && this.state !== 'MELEE') {
      const leader = teamLeaders[this.team];
      if (leader && leader.alive) {
        const slotX = leader.body.position.x + (this._formSlotX || 0);
        const slotY = leader.body.position.y + (this._formSlotY || 0);
        const slotDist = Math.hypot(slotX - x, slotY - y);
        if (slotDist > UNIT_R * 1.5) {
          this.state = 'MARCH';
          this.steer(slotX, slotY, { speedMul: 0.8 });
        } else {
          this.state = 'IDLE';
          Body.setVelocity(this.body, { x: 0, y: 0 });
        }
      } else {
        this.state = 'IDLE';
        Body.setVelocity(this.body, { x: 0, y: 0 });
      }
      return;
    }

    // ── Winner reform: if enemy is mostly broken, stop chasing ──
    const enemyBroken = this.team === 'red' ? _tickCache.blueBroken : _tickCache.redBroken;
    
    if (enemyBroken && cmd.type !== 'PURSUE' && dist > UNIT_R * 4) {
      this.state = 'IDLE';
      Body.setVelocity(this.body, { x: 0, y: 0 });
      return;
    }

    // ── MELEE: continuous close combat ──
    if (dist <= UNIT_R * 2.8) {
      this.state = 'MELEE';
      this.meleeContactTicks++;
      this.lockedEnemy = this.enemy;
      this.lockTimer = TUNE.lockFrames;
      this.stamina = Math.max(0, this.stamina - 0.04);
      
      this.steer(ex, ey, { speedMul: 0.4 });
      
      if (this.enemy.alive) {
        const facingMul = this.enemy.getFacingDamageMul(x, y);
        let cmdDmgMul = 1.0;
        if (commandActive && cmd.type === 'ADVANCE') cmdDmgMul = 1.3;
        const fatigueMul = this.stamina < 20 ? 0.7 : 1.0;
        this.enemy.takeDamage(TUNE.meleeDmg * facingMul * cmdDmgMul * fatigueMul, facingMul, this.team, this);
        
        if (facingMul > 1.5) {
          this.enemy.localShock = clamp(this.enemy.localShock - 0.4 * facingMul, -45, 30);
        }
      }
      return;
    }

    // ── NOT IN MELEE ──
    this.meleeContactTicks = 0;
    let speedMul = commandFx.speed;

    // ── CHARGE: war cry! Chief orders the charge ──
    const aggressiveCmd = cmd.type === 'ADVANCE' || cmd.type === 'PURSUE';
    const canCharge = aggressiveCmd
      && dist < UNIT_R * 14 && dist > UNIT_R * 3
      && attackDir * (ex - x) > 0
      && battleTick - this.lastChargeTick > 200
      && this.stamina > 30;

    if (canCharge) {
      this.state = 'CHARGE';
      this.lockedEnemy = this.enemy;
      this.lockTimer = TUNE.lockFrames;
      this.chargeTargetId = this.enemy.body.id;
      speedMul *= 1.4 * commandFx.charge;
      this.stamina = Math.max(0, this.stamina - 0.1);
      
      if (dist < UNIT_R * 3.5 && this.chargeTargetId === this.enemy.body.id) {
        const facingMul = this.enemy.getFacingDamageMul(x, y);
        this.enemy.takeDamage(TUNE.chargeDmg * facingMul, facingMul, this.team, this);
        applyShock(x, y, this.team, UNIT_R * 8, 5, -12);
        this.lastChargeTick = battleTick;
        this.chargeTargetId = null;
      }
      
      this.steer(ex, ey, { speedMul });
      return;
    }
    if (this.state !== 'CHARGE') this.chargeTargetId = null;

    // ── MARCH: walk toward enemy ──
    this.state = 'MARCH';
    this.stamina = Math.max(0, this.stamina - 0.02);
    this.steer(ex, ey, { speedMul });
  }
}


// ── Fleet reset ───────────────────────────────────────────────────────────────
function resetFleet() {
  buildGround('field'); // default terrain for non-campaign battles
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
  namedHeroQueue = [];
  heroKillFeed = [];
  _nameIndexRed = 0;
  _nameIndexBlue = 0;
  _nameIndexGreen = 0;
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
  teamCommands.red    = { type: 'ADVANCE', label: 'Advance!', reason: 'opening march', affected: 0, until: 0, issuedAt: 0, flankSide: 0 };
  teamCommands.blue   = { type: 'ADVANCE', label: 'Advance!', reason: 'opening march', affected: 0, until: 0, issuedAt: 0, flankSide: 0 };
  units.forEach(u => { if (u.body) World.remove(world, u.body); });
  units.length = 0;

  // Rectangle formation: 2:1 width:height ratio
  // cols (width along Y) ≈ 2× rows (depth along X)
  const spacing = UNIT_R * 2.6;
  const cols = Math.max(2, Math.round(Math.sqrt(UNIT_COUNT * 2)));  // wide side
  const rows = Math.ceil(UNIT_COUNT / cols);                         // depth
  const formW = (cols - 1) * spacing;  // total width
  const formD = (rows - 1) * spacing;  // total depth
  const PAD_X = Math.max(220, Math.round(WIDTH * 0.13));
  teamFormations.red = 'rectangle';
  teamFormations.blue = 'rectangle';
  for (let i = 0; i < UNIT_COUNT; i++) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    // Formation offsets: X = depth (front-back), Y = width (left-right)
    const fxOff = -row * spacing;              // front row = 0, deeper rows = negative
    const fyOff = (col - (cols - 1) / 2) * spacing; // centered on Y=0
    // Slight jitter so it doesn't look robotic
    const jx = (Math.random() - 0.5) * spacing * 0.3;
    const jy = (Math.random() - 0.5) * spacing * 0.3;
    const redX  = PAD_X + formD / 2 + fxOff + jx;
    const redY  = HEIGHT / 2 + fyOff + jy;
    const blueX = WIDTH - PAD_X - formD / 2 - fxOff - jx;
    const blueY = HEIGHT / 2 + fyOff + jy;
    const red  = new Unit(redX, redY, 'red');
    const blue = new Unit(blueX, blueY, 'blue');
    red.rankIndex = row; blue.rankIndex = row;
    red.rowIndex  = col; blue.rowIndex = col;
    red.squadId = Math.floor(i / TUNE.squadSize);
    blue.squadId = Math.floor(i / TUNE.squadSize);
    // Store formation slot offset from leader (set after leader chosen)
    red._formSlotX = fxOff;
    red._formSlotY = fyOff;
    blue._formSlotX = -fxOff;  // mirror for blue (faces left)
    blue._formSlotY = fyOff;
    units.push(red, blue);
  }

  // Lock every unit's formation slot relative to its side's centroid
  updateCentroids();
  for (const u of units) {
    const tCen = teamCentroids[u.team];
    u.formationX = u.body.position.x - tCen.x;
    u.formationY = u.body.position.y - tCen.y;
  }

  // Assign leader: center of front row (slot index = middle column)
  const midCol = Math.floor(cols / 2);
  for (const team of ['red', 'blue']) {
    const teamUnits = units.filter(u => u.team === team);
    const leader = teamUnits[midCol] || teamUnits[0]; // midCol = center of front row
    if (leader) {
      leader.isLeader = true;
      leader.health = Math.round(leader.health * TUNE.leaderHpMul);
      leader.maxHP = leader.health;
      teamLeaders[team] = leader;
      if (!leader.identity) assignHeroName(leader);
      logHistory(leader, `Chosen as General of the ${team} army`);
    }
  }

  // Fit camera to world width (landscape)
  targetZoom = currentZoom = Math.min(window.innerWidth / WIDTH, window.innerHeight / HEIGHT) * 0.92;
  camX = WIDTH  / 2 - window.innerWidth  / 2 / currentZoom;
  camY = HEIGHT / 2 - window.innerHeight / 2 / currentZoom;
}

// ── Next Round (survivors carry over) ─────────────────────────────────────────
function nextRound() {
  if (!winner) return; // only after a battle ends

  // Collect survivors from each team — keep their kills, identity, traits, socialClass, history
  const survivors = { red: [], blue: [] };
  for (const u of units) {
    if (!u.alive) continue;
    // Generals always survive. Standing units always survive. Fleeing = 50/50 (except generals).
    const isFleeing = u.state === 'FLEEING';
    if (isFleeing && !u.isLeader && Math.random() >= 0.5) continue;
    survivors[u.team].push({
      kills: u.kills,
      identity: u.identity,
      socialClass: u.socialClass,
      traits: u.traits,
      _persistKills: u._persistKills || 0,
      _history: u._history || [],
      wasLeader: u.isLeader,
    });
  }
  // Sort each team: general first (center-front), then by kills descending
  for (const team of ['red', 'blue']) {
    survivors[team].sort((a, b) => (b.wasLeader ? 1 : 0) - (a.wasLeader ? 1 : 0) || b.kills - a.kills);
  }

  // Clear world
  units.forEach(u => { if (u.body) World.remove(world, u.body); });
  units.length = 0;

  // Reset battle state
  winner = null;
  statLogged = false;
  roundStartTime = Date.now();
  battleTick = 0;
  selectedUnitId = null;
  namedHeroQueue = [];
  teamCommanderState.red = { lastEvalTick: -9999, lastSwitchTick: -9999, shoutFatigue: 0, evalJitter: Math.floor(Math.random() * 90) };
  teamCommanderState.blue = { lastEvalTick: -9999, lastSwitchTick: -9999, shoutFatigue: 0, evalJitter: Math.floor(Math.random() * 90) };
  teamBattleState.red = { phase: 'approach', lineBrokenTicks: 0 };
  teamBattleState.blue = { phase: 'approach', lineBrokenTicks: 0 };
  teamCollapseTicks.red = 0;
  teamCollapseTicks.blue = 0;
  teamMorale.red = 100; teamMorale.blue = 100;
  moraleModifier.red = 0; moraleModifier.blue = 0;
  teamLeaders.red = null; teamLeaders.blue = null;
  battleStats = { red: makeTeamStats(), blue: makeTeamStats() };
  damageHistory = { red: 0, blue: 0 };
  tickDamage = { red: { dealt: 0, taken: 0, dealtFront: 0, dealtFlank: 0, takenFront: 0, takenFlank: 0, flankKills: 0 }, blue: { dealt: 0, taken: 0, dealtFront: 0, dealtFlank: 0, takenFront: 0, takenFlank: 0, flankKills: 0 } };
  teamCommands.red = { type: 'ADVANCE', label: 'Advance!', reason: 'opening march', affected: 0, until: 0, issuedAt: 0, flankSide: 0 };
  teamCommands.blue = { type: 'ADVANCE', label: 'Advance!', reason: 'opening march', affected: 0, until: 0, issuedAt: 0, flankSide: 0 };
  teamFormations.red = 'rectangle';
  teamFormations.blue = 'rectangle';

  // Build formation grid
  const spacing = UNIT_R * 2.6;
  const cols = Math.max(2, Math.round(Math.sqrt(UNIT_COUNT * 2)));
  const rows = Math.ceil(UNIT_COUNT / cols);
  const formD = (rows - 1) * spacing;
  const PAD_X = Math.max(220, Math.round(WIDTH * 0.13));

  const midCol = Math.floor(cols / 2);
  for (const team of ['red', 'blue']) {
    const saved = survivors[team];
    const survivorCount = Math.min(saved.length, UNIT_COUNT);
    const newCount = UNIT_COUNT - survivorCount;
    // Swap general (index 0) to midCol so they spawn center-front
    if (survivorCount > 0 && saved[0].wasLeader && midCol < survivorCount) {
      const tmp = saved[0]; saved[0] = saved[midCol]; saved[midCol] = tmp;
    } else if (survivorCount > 0 && saved[0].wasLeader && midCol >= survivorCount) {
      // General goes to midCol slot but that's beyond survivors — just reorder
      // Put general at the end of survivors so we can place them at midCol
      saved.splice(midCol, 0, saved.splice(0, 1)[0]);
    }

    for (let i = 0; i < UNIT_COUNT; i++) {
      const col = i % cols;
      const row = Math.floor(i / cols);
      const fxOff = -row * spacing;
      const fyOff = (col - (cols - 1) / 2) * spacing;
      const jx = (Math.random() - 0.5) * spacing * 0.3;
      const jy = (Math.random() - 0.5) * spacing * 0.3;
      const ux = team === 'red'
        ? PAD_X + formD / 2 + fxOff + jx
        : WIDTH - PAD_X - formD / 2 - fxOff - jx;
      const uy = HEIGHT / 2 + fyOff + jy;

      const u = new Unit(ux, uy, team);
      u.rankIndex = row;
      u.rowIndex = col;
      u.squadId = Math.floor(i / TUNE.squadSize);
      u._formSlotX = team === 'red' ? fxOff : -fxOff;
      u._formSlotY = fyOff;

      // Restore survivor data if available (front rows first)
      if (i < survivorCount) {
        const s = saved[i];
        u.kills = s.kills;
        u.identity = s.identity;
        u.socialClass = s.socialClass;
        u.traits = s.traits;
        u._persistKills = s._persistKills;
        u._history = s._history;
        u._wasLeader = s.wasLeader;
        logHistory(u, 'Survived previous battle — marches again');
        // Re-register named heroes
        if (u.identity) {
          namedHeroQueue.push(u);
        }
      }
      units.push(u);
    }

    console.log(`%c${team} %c${survivorCount} survivors + ${UNIT_COUNT - survivorCount} recruits`,
      `color:${tc(team).light};font-weight:bold`, 'color:#9aa');
  }

  // Assign formation offsets and leaders
  updateCentroids();
  for (const u of units) {
    const tCen = teamCentroids[u.team];
    u.formationX = u.body.position.x - tCen.x;
    u.formationY = u.body.position.y - tCen.y;
  }
  for (const team of ['red', 'blue']) {
    const teamUnits = units.filter(u => u.team === team);
    // General is at midCol slot (swapped earlier)
    const prevGeneral = teamUnits.find(u => u._wasLeader);
    const leader = prevGeneral || teamUnits.reduce((best, u) => (u.kills > best.kills ? u : best), teamUnits[0]);
    if (leader) {
      leader.isLeader = true;
      leader.health = Math.round(TUNE.unitHP * TUNE.leaderHpMul);
      leader.maxHP = leader.health;
      teamLeaders[team] = leader;
      if (!leader.identity) assignHeroName(leader);
      logHistory(leader, `Leads the ${team} army into battle`);
      // Physically move leader to center-front if not already there
      const centerUnit = teamUnits[midCol];
      if (centerUnit && centerUnit !== leader) {
        const lx = leader.body.position.x, ly = leader.body.position.y;
        Body.setPosition(leader.body, { x: centerUnit.body.position.x, y: centerUnit.body.position.y });
        Body.setPosition(centerUnit.body, { x: lx, y: ly });
        // Swap formation slots too
        const tmpFX = leader._formSlotX, tmpFY = leader._formSlotY;
        leader._formSlotX = centerUnit._formSlotX; leader._formSlotY = centerUnit._formSlotY;
        centerUnit._formSlotX = tmpFX; centerUnit._formSlotY = tmpFY;
      }
    }
  }

  targetZoom = currentZoom = Math.min(window.innerWidth / WIDTH, window.innerHeight / HEIGHT) * 0.92;
  camX = WIDTH / 2 - window.innerWidth / 2 / currentZoom;
  camY = HEIGHT / 2 - window.innerHeight / 2 / currentZoom;
  refreshInfoPanel();
}

// ── Drawing ───────────────────────────────────────────────────────────────────
function drawUnit(ctx, u) {
  // Two-tone empire rendering: primary body + secondary outline + secondary center emblem.
  let { x, y } = u.body.position;
  const r = u.isLeader ? UNIT_R * 1.5 : UNIT_R;
  // Melee jitter — fast sinusoidal wobble when fighting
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

  const _tc = tc(u.team);

  // Drop shadow
  ctx.fillStyle = 'rgba(0,0,0,0.32)';
  ctx.beginPath(); ctx.arc(x + 2, y + 3, r, 0, Math.PI * 2); ctx.fill();

  // 1. Primary body circle — color shifts with state
  let fill = u.state === 'FLEEING' ? _tc.flee
           : u.state === 'CHARGE'  ? _tc.charge
           : u.state === 'MELEE'   ? _tc.melee
           : _tc.pri;
  ctx.fillStyle = fill;
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();

  // 2. Secondary outline — semi-thick, slightly shiny
  const outlineW = u.isLeader ? 2.8 : 2.0;
  ctx.strokeStyle = _tc.sec;
  ctx.lineWidth = outlineW;
  ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.stroke();
  // Shine on the outline (lighter secondary along top-left arc)
  ctx.strokeStyle = _tc.secLight;
  ctx.lineWidth = outlineW * 0.5;
  ctx.beginPath(); ctx.arc(x, y, r, -Math.PI * 0.8, -Math.PI * 0.2); ctx.stroke();

  // 3. Center emblem — varies by role
  if (u.isLeader) {
    // General: secondary-colored star in center
    const sr = r * 0.48;
    ctx.fillStyle = _tc.secBright;
    ctx.beginPath();
    for (let i = 0; i < 5; i++) {
      const a = -Math.PI / 2 + i * Math.PI * 2 / 5;
      const ai = a + Math.PI / 5;
      ctx.lineTo(x + Math.cos(a) * sr, y + Math.sin(a) * sr);
      ctx.lineTo(x + Math.cos(ai) * sr * 0.4, y + Math.sin(ai) * sr * 0.4);
    }
    ctx.closePath();
    ctx.fill();
    // General: extra bright outer ring
    ctx.strokeStyle = _tc.secBright;
    ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(x, y, r + outlineW * 0.7, 0, Math.PI * 2); ctx.stroke();
  } else if (u.socialClass === 'HighNobility') {
    // Nobility: unfilled secondary ring in center
    ctx.strokeStyle = _tc.secLight;
    ctx.lineWidth = 1.3;
    ctx.beginPath(); ctx.arc(x, y, r * 0.38, 0, Math.PI * 2); ctx.stroke();
  } else {
    // Regular soldier: small filled secondary dot in center
    ctx.fillStyle = _tc.sec;
    ctx.beginPath(); ctx.arc(x, y, r * 0.28, 0, Math.PI * 2); ctx.fill();
  }

  // Named hero: secondary diamond marker (drawn on top of center emblem)
  if (u.identity && !u.isLeader) {
    ctx.fillStyle = _tc.secBright;
    ctx.globalAlpha = 0.9;
    ctx.beginPath();
    const dr = r * 0.42;
    ctx.moveTo(x, y - dr);
    ctx.lineTo(x + dr * 0.65, y);
    ctx.lineTo(x, y + dr);
    ctx.lineTo(x - dr * 0.65, y);
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  // Facing direction indicator
  const fx = Math.cos(u.facing) * r * 1.3;
  const fy = Math.sin(u.facing) * r * 1.3;
  ctx.strokeStyle = 'rgba(255,255,255,0.3)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x + fx * 0.5, y + fy * 0.5);
  ctx.lineTo(x + fx, y + fy);
  ctx.stroke();

  // Shine highlight
  ctx.fillStyle = 'rgba(255,255,255,0.12)';
  ctx.beginPath(); ctx.arc(x - r*0.26, y - r*0.26, r * 0.36, 0, Math.PI * 2); ctx.fill();

  // Leader crown above unit
  if (u.isLeader) {
    ctx.fillStyle = _tc.secBright;
    ctx.font = `${r + 3}px sans-serif`;
    ctx.textAlign = 'center';
    ctx.fillText('★', x, y - r - 5);
  }

  // Health bar
  const bw = r * 3, bh = 2.5;
  const bx = x - bw/2, by = y - r - 7;
  const hpPct = u.health / u.maxHP;
  if (hpPct < 0.99 || u.isLeader) {
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(bx - 0.5, by - 0.5, bw + 1, bh + 1);
    // HP bar uses empire secondary color when healthy, transitions to red
    const hpColor = hpPct > 0.5 ? _tc.secLight : hpPct > 0.25 ? '#ddcc22' : '#ee2222';
    ctx.fillStyle = hpColor;
    ctx.fillRect(bx, by, bw * hpPct, bh);
  }

  // Named hero name label
  if (u.identity) {
    ctx.fillStyle = _tc.secBright;
    ctx.font = '7px monospace';
    ctx.textAlign = 'center';
    ctx.fillText(u.identity, x, y + r + 10);
  }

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
  const color = tc(team).rgb;

  // Rally uses a tighter visual radius than other commands
  const visualRadius = cmd.type === 'RALLY' ? UNIT_R * 8 : TUNE.commandRadius;

  if (DEBUG_VISUALS && cmd.type !== 'NONE') {
    ctx.strokeStyle = `rgba(${color},0.18)`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(leader.body.position.x, leader.body.position.y, visualRadius, 0, Math.PI * 2);
    ctx.stroke();
  }

  if (!activeShout) return;

  const pulse = 1 + age / TUNE.commandVisualFrames;
  ctx.strokeStyle = `rgba(${color},${0.42 - age / TUNE.commandVisualFrames * 0.34})`;
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.arc(leader.body.position.x, leader.body.position.y, visualRadius * pulse, 0, Math.PI * 2);
  ctx.stroke();

  const _cmdTc = tc(team);
  const cx = leader.body.position.x, cy = leader.body.position.y;
  ctx.fillStyle = _cmdTc.bg;
  ctx.globalAlpha = 0.92;
  ctx.fillRect(cx - 116, cy - 98, 232, 66);
  ctx.globalAlpha = 1;
  ctx.strokeStyle = _cmdTc.bright;
  ctx.lineWidth = 2;
  ctx.strokeRect(cx - 116, cy - 98, 232, 66);
  // Secondary accent line
  ctx.strokeStyle = _cmdTc.sec;
  ctx.lineWidth = 1;
  ctx.strokeRect(cx - 114, cy - 96, 228, 62);
  ctx.fillStyle = _cmdTc.secBright;
  ctx.font = 'bold 14px monospace';
  ctx.textAlign = 'center';
  ctx.fillText(cmd.label.toUpperCase(), cx, cy - 78);
  ctx.fillStyle = '#ccc';
  ctx.font = '11px monospace';
  ctx.fillText(`Reason: ${cmd.reason}`, cx, cy - 61);
  ctx.fillText(`Affecting: ${cmd.affected} troops`, cx, cy - 45);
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

let _heroPanelUserHidden = false;
function updateHeroPanel() {
  const panel = document.getElementById('heroPanel');
  const content = document.getElementById('heroPanelContent');
  const toggleBtn = document.getElementById('toggleHeroPanel');
  if (!panel || !content) return;

  // Show panel and toggle during battle (but respect user's hide preference)
  if (units.length > 0 && !isMenuOpen()) {
    if (toggleBtn) toggleBtn.style.display = 'block';
    if (!_heroPanelUserHidden && !panel.classList.contains('active')) panel.classList.add('active');
  } else {
    if (toggleBtn) toggleBtn.style.display = 'none';
    panel.classList.remove('active');
    _heroPanelUserHidden = false; // reset on new battle
    return;
  }

  // Gather heroes
  const heroes = [];
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    if (u.identity && u.alive) {
      heroes.push({ name: u.identity, team: u.team, kills: u.kills + (u._persistKills || 0), isLeader: u.isLeader });
    }
  }
  heroes.sort((a, b) => b.kills - a.kills);
  const top5 = heroes.slice(0, 5);

  let html = '';
  if (top5.length === 0) {
    html += '<div class="hp-muted">No heroes yet...</div>';
  } else {
    for (let i = 0; i < top5.length; i++) {
      const h = top5[i];
      const cls = 'hp-' + getEmpire(h.team);
      const tag = h.isLeader ? ' ★' : '';
      html += `<div class="hp-entry"><span class="hp-rank">${i+1}.</span><span class="hp-name ${cls}">${h.name}${tag}</span><span class="hp-kills">${h.kills}</span></div>`;
    }
  }

  // Kill feed
  html += '<div class="hp-sep"></div><div class="hp-feed-head">Kill Feed</div>';
  const feedSlice = heroKillFeed.slice(-5).reverse();
  if (feedSlice.length === 0) {
    html += '<div class="hp-muted">No hero deaths yet</div>';
  } else {
    for (const f of feedSlice) {
      const age = battleTick - f.tick;
      const opacity = Math.max(0.3, 1 - age / 1800);
      const vCls = 'hp-' + getEmpire(f.victimTeam);
      const kCls = 'hp-' + getEmpire(f.killerTeam);
      const tag = f.wasLeader ? ' [GEN]' : '';
      if (f.killerName) {
        html += `<div class="hp-feed" style="opacity:${opacity}"><span class="${kCls}">${f.killerName}</span> <span class="hp-muted">slew</span> <span class="${vCls}">${f.victimName}${tag}</span></div>`;
      } else {
        html += `<div class="hp-feed" style="opacity:${opacity}"><span class="${vCls}">${f.victimName}${tag}</span> <span class="hp-muted">fell</span></div>`;
      }
    }
  }
  content.innerHTML = html;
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
  const teamColor = tc(u.team).light;
  const stateColor = u.state === 'FLEEING' ? '#e07070' : u.state === 'MELEE' ? '#ff6633' : u.state === 'CHARGE' ? '#ffaa44' : '#7ecba1';

  const row = (l, v) => `<div style="display:flex;justify-content:space-between;padding:1px 0"><span style="color:#667">${l}</span><span>${v}</span></div>`;
  const sep = '<div style="border-top:1px solid rgba(255,255,255,0.04);margin:5px 0"></div>';

  // Identity section
  const nameStr = u.identity ? `<span style="color:#ffd700;font-weight:700">${u.identity}</span>` : `<span style="color:#556">Anonymous</span>`;
  const nobilityColor = u.socialClass === 'HighNobility' ? '#ffd700' : '#888';
  const nobilityStr = `<span style="color:${nobilityColor}">${u.socialClass === 'HighNobility' ? 'High Nobility' : 'Low Nobility'}</span>`;
  const traitStr = u.traits.length ? u.traits.map(t => `<span style="color:#c8a2d4">${t}</span>`).join(', ') : '<span style="color:#556">none</span>';

  // General info
  const leader = teamLeaders[u.team];
  let generalInfo = '';
  if (leader && leader.alive) {
    const gName = leader.identity || 'Unknown';
    const gTraits = leader.traits.length ? leader.traits.join(', ') : 'none';
    generalInfo = row('General', `<span style="color:#ffd700">${gName}</span>`) + row('Gen. traits', `<span style="color:#c8a2d4">${gTraits}</span>`);
  } else {
    generalInfo = row('General', '<span style="color:#e07070">DEAD</span>');
  }

  // Persistent kill count
  const totalKills = u.kills + (u._persistKills || 0);

  const html = `
    <div style="margin-bottom:6px">
      <span style="color:${teamColor};font-weight:700">${u.team.toUpperCase()} #${u.body.id}</span>
      ${u.isLeader ? '<span style="color:#f5d76e;margin-left:6px">General</span>' : ''}
      <span style="float:right;color:${stateColor};font-weight:600">${u.state}</span>
    </div>
    ${row('Name', nameStr)}
    ${row('Class', nobilityStr)}
    ${row('Traits', traitStr)}
    ${row('Kills', `<span style="color:#ff9">${totalKills}</span>${u._persistKills ? ` <span style="color:#556">(${u._persistKills} prior)</span>` : ''}`)}
    ${(() => { const vt = getVeteranTier(totalKills); return vt ? row('Rank', `<span style="color:#ffa;font-weight:700">${vt.label}</span> <span style="color:#667">(+${Math.round((vt.dmgMul-1)*100)}% dmg, +${Math.round((vt.hpMul-1)*100)}% hp)</span>`) : ''; })()}
    ${sep}
    ${generalInfo}
    ${sep}
    ${row('HP', `${health}/${u.maxHP}`)}
    ${row('Stamina', stamina)}
    ${sep}
    ${row('Nearby allies', u.nearbyAllies)}
    ${row('Front enemies', u.enemiesInFront)}
    ${row('Flank enemies', u.enemiesOnFlank)}
    ${row('Contact', `${u.meleeContactTicks}t`)}
    ${sep}
    ${row('Morale', u.personalMorale.toFixed(1))}
    ${row('Chief dist', u.distToLeader === Infinity ? '—' : Math.round(u.distToLeader))}
    ${row('Target', enemy)}
    ${row('Command', inCommand ? `<span style="color:#7ecba1">${teamCommands[u.team].label}</span>` : '<span style="color:#556">out of range</span>')}
    ${sep}
    <div style="display:flex;gap:4px;margin-top:4px">
      <button onclick="inspectorAction('kill')" style="flex:1;padding:3px 0;background:#cc2222;color:#fff;border:1px solid #ff4444;border-radius:3px;cursor:pointer;font:bold 10px monospace">KILL</button>
      <button onclick="inspectorAction('heal')" style="flex:1;padding:3px 0;background:#22aa44;color:#fff;border:1px solid #44dd66;border-radius:3px;cursor:pointer;font:bold 10px monospace">HEAL</button>
      <button onclick="inspectorAction('rout')" style="flex:1;padding:3px 0;background:#aa8822;color:#fff;border:1px solid #ddaa44;border-radius:3px;cursor:pointer;font:bold 10px monospace">ROUT</button>
    </div>
  `;
  for (const el of els) el.innerHTML = html;
}

function inspectorAction(action) {
  const u = getSelectedUnit();
  if (!u || !u.alive) return;
  if (action === 'kill') {
    u.takeDamage(u.health + 1);
  } else if (action === 'heal') {
    u.health = u.maxHP;
    u.stamina = 100;
    u.personalMorale = 20;
    u.localShock = 0;
    if (u.state === 'FLEEING') {
      u.state = 'IDLE';
      u.routStartTick = null;
    }
  } else if (action === 'rout') {
    if (u.state !== 'FLEEING') {
      u.state = 'FLEEING';
      u.routStartTick = battleTick;
      u.meleeContactTicks = 0;
    }
  }
  updateSelectedUnitPanel();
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

  const _tcR = tc('red'), _tcB = tc('blue');
  const _enR = empireName('red'), _enB = empireName('blue');

  // Left: attacker empire (two-tone: name in primary, stats in secondary)
  ctx.font = 'bold 14px monospace';
  ctx.textAlign = 'left';
  ctx.fillStyle = _tcR.hud;
  const _rLabel = `${_enR}`;
  ctx.fillText(_rLabel, 16, 22);
  ctx.fillStyle = _tcR.hudSec || _tcR.sec;
  ctx.fillText(` [${redAlive}] ${teamMorale.red}%${redFleeing ? ' ROUT' : ''}`, 16 + ctx.measureText(_rLabel).width, 22);

  // Right: defender empire
  ctx.textAlign = 'right';
  ctx.fillStyle = _tcB.hud;
  const _bLabel = `${_enB}`;
  const _bStats = `${blueFleeing ? 'ROUT ' : ''}${teamMorale.blue}% [${blueAlive}] `;
  ctx.fillText(_bLabel, W - 16, 22);
  ctx.fillStyle = _tcB.hudSec || _tcB.sec;
  ctx.textAlign = 'right';
  ctx.fillText(_bStats, W - 16 - ctx.measureText(_bLabel).width, 22);

  ctx.textAlign = 'center';
  ctx.fillStyle = '#9aa';
  ctx.font = '12px monospace';
  ctx.fillText(`${elapsed}s  ·  ${getSimSpeed()}x`, W / 2, 22);

  ctx.font = '10px monospace';
  ctx.textAlign = 'left';
  ctx.fillStyle = _tcR.stat;
  const redFormName = FORMATIONS[teamFormations.red] ? FORMATIONS[teamFormations.red].name : (teamFormations.red === 'rectangle' ? 'Rectangle' : 'Warband');
  ctx.fillText(`${redFormName} · ${teamCommands.red.label} · Cohesion ${redIntegrity}%`, 16, 40);
  ctx.fillStyle = '#667';
  ctx.fillText(`${teamCommands.red.reason}`, 16, 54);

  ctx.textAlign = 'right';
  ctx.fillStyle = _tcB.stat;
  const blueFormName = FORMATIONS[teamFormations.blue] ? FORMATIONS[teamFormations.blue].name : (teamFormations.blue === 'rectangle' ? 'Rectangle' : 'Warband');
  ctx.fillText(`Cohesion ${blueIntegrity}% · ${teamCommands.blue.label} · ${blueFormName}`, W - 16, 40);
  ctx.fillStyle = '#667';
  ctx.fillText(`${teamCommands.blue.reason}`, W - 16, 54);

  // Update HTML hero panel (throttled — every 30 frames)
  if (battleTick % 30 === 0) updateHeroPanel();

  // Bottom legend — uses attacker (red-side) empire colors as reference
  ctx.textAlign = 'left';
  ctx.font = '11px monospace';
  ctx.fillStyle = _tcR.pri;    ctx.fillText('● March',   16, H - 12);
  ctx.fillStyle = _tcR.melee;  ctx.fillText('● Melee',   80, H - 12);
  ctx.fillStyle = _tcR.charge; ctx.fillText('● Charge', 144, H - 12);
  ctx.fillStyle = _tcR.flee;   ctx.fillText('● Rout',   216, H - 12);

  // Losses counter (center, subtle)
  const totalRed  = units.filter(u => u.team === 'red').length;
  const totalBlue = units.filter(u => u.team === 'blue').length;
  const deadRed   = totalRed  - redAlive;
  const deadBlue  = totalBlue - blueAlive;
  ctx.textAlign = 'center';
  ctx.fillStyle = '#445';
  ctx.font = '10px monospace';
  ctx.fillText(`killed: ${deadRed} ${_enR.toLowerCase()} · ${deadBlue} ${_enB.toLowerCase()}`, W / 2, 40);

  // Winner banner + post-match stats
  if (winner) {
    if (!statLogged) {
      GlobalStats.totalRounds++;
      if (winner === 'RED') GlobalStats.winsRed++; else GlobalStats.winsBlue++;
      GlobalStats.durations.push(Date.now() - roundStartTime);
      // Persist named hero kills across rounds
      if (!GlobalStats.heroLedger) GlobalStats.heroLedger = {};
      for (const u of namedHeroQueue) {
        if (u.identity) {
          const key = `${u.team}_${u.identity}`;
          GlobalStats.heroLedger[key] = (GlobalStats.heroLedger[key] || 0) + u.kills;
        }
      }
      saveStats();
      statLogged = true;
    }

    // ── Post-match stats panel (centered) ──
    const r = battleStats.red, b = battleStats.blue;
    const panelW = 340;
    const namedFallen = heroKillFeed.filter(h => h.victimName);
    const panelH = 260 + Math.min(namedFallen.length, 5) * 14;
    const panelX = W / 2 - panelW / 2;
    const panelY = H / 2 - panelH / 2;
    const lh = 17;

    ctx.fillStyle = 'rgba(0,0,0,0.85)';
    ctx.fillRect(panelX, panelY, panelW, panelH);
    const winTeamKey = winner === 'RED' ? 'red' : 'blue';
    const _tcW = tc(winTeamKey);
    // Outer border in primary, inner border in secondary
    ctx.strokeStyle = _tcW.bright;
    ctx.lineWidth = 2;
    ctx.strokeRect(panelX, panelY, panelW, panelH);
    ctx.strokeStyle = _tcW.sec;
    ctx.lineWidth = 1;
    ctx.strokeRect(panelX + 3, panelY + 3, panelW - 6, panelH - 6);

    let y = panelY + 8;
    const px = panelX + 16;
    const pw = panelW - 32;
    const mid = panelX + panelW / 2;

    // Title — empire name in primary, "VICTORIOUS" in secondary
    y += lh + 4;
    ctx.font = 'bold 22px monospace';
    ctx.textAlign = 'center';
    ctx.fillStyle = _tcW.bright;
    const _winName = empireName(winTeamKey);
    ctx.fillText(_winName, mid - ctx.measureText(' VICTORIOUS').width / 2, y);
    ctx.fillStyle = _tcW.secBright;
    ctx.fillText(' VICTORIOUS', mid + ctx.measureText(_winName).width / 2, y);

    // Column headers
    y += lh + 6;
    ctx.font = 'bold 11px monospace';
    ctx.textAlign = 'left';
    ctx.fillStyle = _tcR.hud;
    ctx.fillText(_enR, px, y);
    ctx.textAlign = 'right';
    ctx.fillStyle = _tcB.hud;
    ctx.fillText(_enB, px + pw, y);
    ctx.textAlign = 'center';
    ctx.fillStyle = '#556';
    ctx.fillText('vs', mid, y);

    // Helper: draw a comparison row
    function cmpRow(label, rv, bv) {
      y += lh;
      ctx.font = '11px monospace';
      ctx.textAlign = 'center';
      ctx.fillStyle = '#556';
      ctx.fillText(label, mid, y);
      ctx.textAlign = 'left';
      ctx.fillStyle = _tcR.stat;
      ctx.fillText(rv, px, y);
      ctx.textAlign = 'right';
      ctx.fillStyle = _tcB.stat;
      ctx.fillText(bv, px + pw, y);
    }

    // Strength bar
    y += lh;
    const barW = pw;
    const barH = 6;
    const rPct = totalRed > 0 ? r.aliveCount / totalRed : 0;
    const bPct = totalBlue > 0 ? b.aliveCount / totalBlue : 0;
    ctx.fillStyle = 'rgba(255,255,255,0.05)';
    ctx.fillRect(px, y - 4, barW, barH);
    ctx.fillStyle = _tcR.accent;
    ctx.fillRect(px, y - 4, barW * rPct * 0.5, barH);
    ctx.fillStyle = _tcB.accent;
    ctx.fillRect(px + barW - barW * bPct * 0.5, y - 4, barW * bPct * 0.5, barH);

    // Stats rows
    cmpRow('survivors', `${r.aliveCount}`, `${b.aliveCount}`);
    cmpRow('kills', `${r.kills}`, `${b.kills}`);
    cmpRow('morale', `${Math.round(r.avgPersonalMorale)}`, `${Math.round(b.avgPersonalMorale)}`);

    const rDmg = Math.round(r.cumDmgDealt);
    const bDmg = Math.round(b.cumDmgDealt);
    cmpRow('dmg dealt', rDmg.toString(), bDmg.toString());

    // Duration
    y += lh;
    ctx.font = '10px monospace';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#445';
    ctx.fillText(`Battle lasted ${elapsed}s`, mid, y);

    // Named deaths
    if (namedFallen.length > 0) {
      y += lh;
      ctx.font = 'bold 10px monospace';
      ctx.fillStyle = '#886655';
      ctx.fillText('— Fallen —', mid, y);
      const shown = namedFallen.slice(-5);
      for (const f of shown) {
        y += 14;
        ctx.font = '10px monospace';
        const col = tc(f.victimTeam).dim;
        ctx.fillStyle = col;
        const killBy = f.killerName ? ` slain by ${f.killerName}` : '';
        const leaderTag = f.wasLeader ? ' ★' : '';
        ctx.fillText(`† ${f.victimName}${leaderTag}${killBy}`, mid, y);
      }
    }

    // Controls hint
    y += lh + 4;
    ctx.font = '11px monospace';
    ctx.fillStyle = '#8a9590';
    if (typeof gameMode !== 'undefined' && gameMode === 'campaign_battle') {
      ctx.fillText('M — Return to Campaign Map', mid, y);
    } else {
      ctx.fillText('N — Next Round  |  R — Menu', mid, y);
    }
  }
}

function refreshInfoPanel() {
  const redInfo = document.getElementById('infoRed');
  const blueInfo = document.getElementById('infoBlue');
  if (!redInfo || !blueInfo) return;

  function teamLine(team) {
    const form = FORMATIONS[teamFormations[team]] ? FORMATIONS[teamFormations[team]].name : (teamFormations[team] === 'rectangle' ? 'Rectangle' : 'Warband');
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
      <div style="font-size:10px;color:${TEAM_COLORS.red.hud};margin-bottom:4px;font-weight:600">Rome</div>
      <select id="selRedForm" style="${selectStyle}">
        <option value="random">Random</option>
        <option value="line">Line</option>
        <option value="block">Block</option>
        <option value="wedge">Wedge</option>
        <option value="crescent">Crescent</option>
      </select>
    </div>
    <div>
      <div style="font-size:10px;color:${TEAM_COLORS.blue.hud};margin-bottom:4px;font-weight:600">Germania</div>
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

document.getElementById('btnStart').addEventListener('click', () => {
  if (redFormSelect) formationSelection.red = redFormSelect.value;
  if (blueFormSelect) formationSelection.blue = blueFormSelect.value;
  hideMainMenu();
  resetFleet();
  refreshInfoPanel();
});
document.getElementById('btnClear').addEventListener('click', () => {
  GlobalStats = { totalRounds: 0, winsRed: 0, winsBlue: 0, durations: [], totalKills: 0, heroLedger: {} };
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
      'R.Flank%': r.redStats.flankDmgPct,
      'B.Flank%': r.blueStats.flankDmgPct,
    }));
    console.table(tableData);
    
    const redWins = testResults.filter(r => r.winner === 'RED').length;
    const blueWins = testResults.filter(r => r.winner === 'BLUE').length;
    const pct = (redWins * 20).toFixed(0);
    console.log(`%c RED ${redWins} - ${blueWins} BLUE  (AI win rate: ${pct}%) `, 
      `background:${redWins > blueWins ? tc('red').bg : tc('blue').bg};color:${redWins > blueWins ? tc('red').light : tc('blue').light};font-weight:bold;padding:4px 8px;border-radius:4px`);
    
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
            engagementRatio: s.engagementRatio,
            flankExposure: s.flankExposure,
            dmgDealtFlank: s.dmgDealtFlank,
            dmgDealtFront: s.dmgDealtFront,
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
      engagementRatio: 0, flankExposure: 0, flankDmgPct: 0, avgPersonalMorale: 0
    };
    const n = samples.length;
    const totalFront = samples.reduce((s, x) => s + x.dmgDealtFront, 0);
    const totalFlank = samples.reduce((s, x) => s + x.dmgDealtFlank, 0);
    const totalDmg = totalFront + totalFlank;
    return {
      engagementRatio: Math.round(samples.reduce((s, x) => s + x.engagementRatio, 0) / n * 100),
      flankExposure: Math.round(samples.reduce((s, x) => s + x.flankExposure, 0) / n * 100),
      flankDmgPct: totalDmg > 0 ? Math.round(totalFlank / totalDmg * 100) : 0,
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
  
  const _wTc = tc(winnerTeam === 'RED' ? 'red' : 'blue');
  console.log(`%c ${winnerTeam} wins %c ${redAlive}v${blueAlive} (${duration}s) `, 
    `background:${_wTc.bg};color:${_wTc.light};font-weight:bold;padding:2px 6px;border-radius:3px`,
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

// ═══════════════════════════════════════════════════════════════════════════════
// CAMERA SYSTEM
// ═══════════════════════════════════════════════════════════════════════════════
// Controls the viewport into the battlefield. Features:
//   - Smooth zoom interpolation (targetZoom → currentZoom)
//   - Auto-follow: gently tracks the battle centroid if the player
//     hasn't manually panned in the last 3 seconds
//   - Hard world bounds clamping (can't pan too far off-map)
//   - WASD keyboard panning + mouse drag + scroll wheel zoom
// ═══════════════════════════════════════════════════════════════════════════════
let currentZoom = 0.44, targetZoom = 0.44; // Zoom level (0.1 = zoomed out, 3 = zoomed in)
let camX = WIDTH / 2 - window.innerWidth / 2 / currentZoom;  // Camera top-left X in world coords
let camY = HEIGHT / 2 - window.innerHeight / 2 / currentZoom; // Camera top-left Y in world coords
let lastManualPan = 0; // Timestamp of last manual camera movement (for auto-follow delay)

// Called every render frame. Smoothly interpolates zoom, auto-follows the battle,
// and clamps the camera to world bounds.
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

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN RENDER LOOP (drawing only — simulation runs in the boot loop below)
// ═══════════════════════════════════════════════════════════════════════════════
// Runs after Matter.js renders physics bodies (which are invisible).
// This callback draws the actual visible game: ground texture, units (as colored
// circles with health bars), leaders (with crowns), command visuals, HUD, etc.
// Rendering is fully decoupled from simulation stepping.
Events.on(render, 'afterRender', () => {
  const ctx = render.context;

  // World-space render (apply camera transform)
  const bounds = render.bounds;
  const sx = render.options.width  / (bounds.max.x - bounds.min.x);
  const sy = render.options.height / (bounds.max.y - bounds.min.y);

  // Fill entire canvas with terrain colour so no mismatch shows outside world bounds
  ctx.fillStyle = _currentTerrainBase;
  ctx.fillRect(0, 0, render.options.width, render.options.height);

  ctx.save();
  ctx.scale(sx, sy);
  ctx.translate(-bounds.min.x, -bounds.min.y);

  ctx.drawImage(groundCanvas, 0, 0);
  drawDebugVisuals(ctx);
  // Draw regular units first, leaders on top so they're always visible
  // Viewport culling: skip units outside visible bounds + margin
  const _vm = 400; // margin in world px — large enough for fleeing units
  const _vx0 = bounds.min.x - _vm, _vx1 = bounds.max.x + _vm;
  const _vy0 = bounds.min.y - _vm, _vy1 = bounds.max.y + _vm;
  for (let _i = 0; _i < units.length; _i++) {
    const _u = units[_i];
    if (_u.isLeader) continue;
    const _p = _u.body.position;
    if (_p.x < _vx0 || _p.x > _vx1 || _p.y < _vy0 || _p.y > _vy1) continue;
    if (!_u.alive && _u.deathAlpha <= 0.01) continue;
    drawUnit(ctx, _u);
  }
  for (let _i = 0; _i < units.length; _i++) {
    const _u = units[_i];
    if (!_u.isLeader) continue;
    drawUnit(ctx, _u);
  }
  drawSelectedUnitHighlight(ctx);
  drawCommandVisuals(ctx, 'red');
  drawCommandVisuals(ctx, 'blue');

  ctx.restore();

  drawHUD(ctx);
  refreshInfoPanel();
  updateCamera();
});

// ═══════════════════════════════════════════════════════════════════════════════
// INPUT HANDLING
// ═══════════════════════════════════════════════════════════════════════════════
// Keyboard controls:
//   R     → toggle settings menu (blocked during campaign battles)
//   Q/E   → zoom in/out
//   WASD  → pan camera
//   [ ]   → decrease/increase simulation speed
//   G     → toggle debug overlays (formation lines, leader radius, etc.)
//   Space → pause/unpause simulation
//   N     → next round (after battle ends, standalone mode)
//   M     → return to map (after campaign battle ends)
//   Esc   → close settings menu
const keys = {};
document.addEventListener('keydown', e => {
  keys[e.key] = true;
  if (e.key === 'r' || e.key === 'R') {
    if (typeof gameMode !== 'undefined' && gameMode === 'campaign_battle') return; // block during campaign battle
    if (isMenuOpen()) hideMainMenu();
    else showMainMenu();
  }
  if (e.key === 'n' || e.key === 'N') {
    if (typeof gameMode !== 'undefined' && gameMode === 'campaign_battle') return;
    if (winner) nextRound();
  }
  if (e.key === 'm' || e.key === 'M') {
    if (typeof gameMode !== 'undefined' && gameMode === 'campaign_battle' && winner) {
      resolveCampaignBattle();
    }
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

// ── Mouse Controls ──
// Left click: starts camera drag AND selects nearest unit for the inspector panel.
// Mouse move while dragging: pans the camera.
// Scroll wheel: zooms in/out.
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

// ═══════════════════════════════════════════════════════════════════════════════
// SIMULATION BOOT LOOP
// ═══════════════════════════════════════════════════════════════════════════════
// The core game loop. Uses a time-accumulator pattern to compensate for
// throttled setInterval in preview iframes. Wall clock time is accumulated
// and converted into bounded fixed-timestep simulation steps.
//
// Each step at 60 FPS (TICK_MS = ~16.67ms):
//   1. Increment battleTick
//   2. Update team centroids (average position of all units)
//   3. Update battle phase state (approach → engaged → fragmented)
//   4. Update smoothed signals for command AI
//   5. Update rout/collapse detection
//   6. Issue team commands (HOLD/ADVANCE/RALLY/PURSUE)
//   7. Rebuild spatial grid for fast neighbor queries
//   8. Cache alive/fleeing/broken counts per team
//   9. Call update() on every unit (the main behavior function)
//  10. Step the Matter.js physics engine
//
// After all sim steps, check for a winner:
//   - One side has 0 alive units
//   - One side has been in full collapse for enough ticks
const TICK_MS = 1000 / 60; // Fixed timestep: ~16.67ms per tick (60 FPS)
let _lastTime = Date.now();  // Wall clock timestamp of last loop iteration
let _simCarry = 0;           // Accumulated time not yet consumed by sim steps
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
      // Per-tick caches: team counts + spatial grid
      grid.rebuild(units);
      _tickCache.redAlive = 0; _tickCache.blueAlive = 0;
      _tickCache.redFleeing = 0; _tickCache.blueFleeing = 0;
      for (let i = 0; i < units.length; i++) {
        const u = units[i];
        if (!u.alive) continue;
        if (u.team === 'red') { _tickCache.redAlive++; if (u.state === 'FLEEING') _tickCache.redFleeing++; }
        else { _tickCache.blueAlive++; if (u.state === 'FLEEING') _tickCache.blueFleeing++; }
      }
      _tickCache.redBroken = _tickCache.redAlive > 0 && (_tickCache.redFleeing / _tickCache.redAlive) > 0.6;
      _tickCache.blueBroken = _tickCache.blueAlive > 0 && (_tickCache.blueFleeing / _tickCache.blueAlive) > 0.6;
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
// Don't auto-start a battle — show the main menu and wait for the player
// to either start a standalone battle or launch a campaign.
showMainMenu();
