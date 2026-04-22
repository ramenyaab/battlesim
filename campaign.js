// ═══════════════════════════════════════════════════════════════════════════════
// CAMPAIGN.JS — Strategic Map / Campaign Layer
// ═══════════════════════════════════════════════════════════════════════════════
// This file sits ABOVE the battle simulator (main.js). It manages:
//   - An 18-node strategic map with capitals, villages, and wilderness nodes
//   - Two AI-controlled empires (red and blue) that move generals, fight battles
//   - Turn-based progression: each "month" generals move, recruit, and may clash
//   - Battle triggering: when armies meet, main.js runs the real-time battle
//   - Post-battle resolution: survivors persist, generals die/succeed/respawn
//   - Capital capture triggers empire collapse (all territory flips)
//
// The campaign and battle layers communicate through:
//   - window._campaignBattle: config object passed to main.js for battle setup
//   - campaignSurvivors: hero/unit data that persists between campaign battles
//   - resolveCampaignBattle(): called when a battle ends (player presses M)
// ═══════════════════════════════════════════════════════════════════════════════

// ── Game Mode State ──
// Controls which screen is active. Only one mode can be active at a time.
// 'menu'            = main menu is showing
// 'map'             = campaign map is showing, player watches AI take turns
// 'battle'          = standalone (non-campaign) battle is running
// 'campaign_battle' = a campaign-triggered battle is running in main.js
let gameMode = 'menu';

// Empire display names for campaign log messages
const EMPIRE_DISPLAY = { red: 'Roman', blue: 'Germanic', green: 'Persian' };
function empireAdj(team) { return EMPIRE_DISPLAY[team] || team; }

// ── World Map Data ──
// Global campaign configuration constants.
// These control the pacing and balance of the entire campaign.
const CAMPAIGN = {
  turn: 1,              // Current month number — incremented each turn
  maxArmySize: 300,     // Hard cap on how large any general's army can grow
  respawnDelay: 3,      // How many turns a dead general's army takes to respawn
  garrisonCapital: 100,  // Maximum garrison size for capital nodes
  garrisonCity: 60,      // Maximum garrison size for city nodes
  garrisonTown: 40,      // Maximum garrison size for town nodes
  garrisonVillage: 30,   // Maximum garrison size for village nodes
};

// ── Map Node Definitions ──
// Each node is a location on the strategic map. Positions are in % of screen
// width/height (0.0 to 1.0) so the map scales with window size.
//
// Node types:
//   'capital'    — empire HQ. Double-circle icon. Garrison 100. Capturing
//                  the enemy capital causes their entire empire to collapse.
//   'city'       — large settlement. Hexagon icon. Garrison 60. Strong recruitment.
//   'town'       — medium settlement. Rounded-square icon. Garrison 40.
//   'village'    — small settlement. Square icon. Garrison 30. Light recruitment.
//   'wilderness' — unclaimed land. Diamond icon. No garrison. No recruitment.
//
// Owner: 'red', 'blue', 'green', or 'neutral'. Changes when captured.
// Garrison: NPC defenders that fight when an enemy army attacks without a general.
//
// Three empires on an asymmetric map:
//   Red (Rome)     — west / southwest
//   Blue (Barbarians) — north / northeast
//   Green (Persia) — east / southeast
// The center is a contested wilderness with ruins, mountains, and forests.
const MAP_NODES = [
  // ════════════ RED EMPIRE (west / southwest) ════════════
  { id: 'red_capital',  name: 'Roma',           type: 'capital',    owner: 'red',     x: 0.05, y: 0.45, garrison: 100 },
  { id: 'red_city1',    name: 'Mediolanum',     type: 'city',       owner: 'red',     x: 0.10, y: 0.25, garrison: 60 },
  { id: 'red_city2',    name: 'Neapolis',       type: 'city',       owner: 'red',     x: 0.08, y: 0.70, garrison: 60 },
  { id: 'red_town1',    name: 'Antium',         type: 'town',       owner: 'red',     x: 0.14, y: 0.42, garrison: 40 },
  { id: 'red_town2',    name: 'Brundisium',     type: 'town',       owner: 'red',     x: 0.15, y: 0.60, garrison: 40 },
  { id: 'red_village1', name: 'Capua',          type: 'village',    owner: 'red',     x: 0.12, y: 0.82, garrison: 30 },
  { id: 'red_village2', name: 'Ariminum',       type: 'village',    owner: 'red',     x: 0.18, y: 0.15, garrison: 30 },
  { id: 'red_village3', name: 'Ravenna',        type: 'village',    owner: 'red',     x: 0.20, y: 0.35, garrison: 30 },
  { id: 'red_village4', name: 'Tarentum',       type: 'village',    owner: 'red',     x: 0.19, y: 0.72, garrison: 30 },

  // ════════════ BLUE EMPIRE (north / northeast) ════════════
  { id: 'blue_capital', name: 'Allobrogia',     type: 'capital',    owner: 'blue',    x: 0.55, y: 0.04, garrison: 100 },
  { id: 'blue_city1',   name: 'Venta',          type: 'city',       owner: 'blue',    x: 0.42, y: 0.08, garrison: 60 },
  { id: 'blue_city2',   name: 'Colonia',        type: 'city',       owner: 'blue',    x: 0.68, y: 0.07, garrison: 60 },
  { id: 'blue_town1',   name: 'Alesia',         type: 'town',       owner: 'blue',    x: 0.48, y: 0.16, garrison: 40 },
  { id: 'blue_town2',   name: 'Lutetia',        type: 'town',       owner: 'blue',    x: 0.60, y: 0.15, garrison: 40 },
  { id: 'blue_village1',name: 'Gergovia',       type: 'village',    owner: 'blue',    x: 0.35, y: 0.15, garrison: 30 },
  { id: 'blue_village2',name: 'Bibracte',       type: 'village',    owner: 'blue',    x: 0.52, y: 0.12, garrison: 30 },
  { id: 'blue_village3',name: 'Argentoratum',   type: 'village',    owner: 'blue',    x: 0.72, y: 0.15, garrison: 30 },
  { id: 'blue_village4',name: 'Mogontiacum',    type: 'village',    owner: 'blue',    x: 0.78, y: 0.10, garrison: 30 },

  // ════════════ GREEN EMPIRE (east / southeast — Persia) ════════════
  { id: 'green_capital',  name: 'Persepolis',   type: 'capital',    owner: 'green',   x: 0.93, y: 0.55, garrison: 100 },
  { id: 'green_city1',    name: 'Susa',         type: 'city',       owner: 'green',   x: 0.88, y: 0.38, garrison: 60 },
  { id: 'green_city2',    name: 'Ecbatana',     type: 'city',       owner: 'green',   x: 0.90, y: 0.72, garrison: 60 },
  { id: 'green_town1',    name: 'Pasargadae',   type: 'town',       owner: 'green',   x: 0.85, y: 0.52, garrison: 40 },
  { id: 'green_town2',    name: 'Babylon',      type: 'town',       owner: 'green',   x: 0.82, y: 0.68, garrison: 40 },
  { id: 'green_village1', name: 'Sardis',       type: 'village',    owner: 'green',   x: 0.80, y: 0.35, garrison: 30 },
  { id: 'green_village2', name: 'Bactra',       type: 'village',    owner: 'green',   x: 0.88, y: 0.85, garrison: 30 },
  { id: 'green_village3', name: 'Taxila',       type: 'village',    owner: 'green',   x: 0.82, y: 0.82, garrison: 30 },
  { id: 'green_village4', name: 'Maracanda',    type: 'village',    owner: 'green',   x: 0.78, y: 0.22, garrison: 30 },

  // ════════════ CONTESTED WILDERNESS (center) ════════════
  // Western wilderness (between Red and center)
  { id: 'wild_w1',  name: 'Silva Magna',        type: 'wilderness', owner: 'neutral', x: 0.26, y: 0.28, garrison: 0 },
  { id: 'wild_w2',  name: 'Stagnum',            type: 'wilderness', owner: 'neutral', x: 0.25, y: 0.52, garrison: 0 },
  { id: 'wild_w3',  name: 'Palus Mortis',       type: 'wilderness', owner: 'neutral', x: 0.24, y: 0.80, garrison: 0 },
  // Central wilderness (the contested heart of the map)
  { id: 'wild_c1',  name: 'Mons Ferrum',        type: 'wilderness', owner: 'neutral', x: 0.38, y: 0.35, garrison: 0 },
  { id: 'wild_c2',  name: 'Pons Vetum',         type: 'wilderness', owner: 'neutral', x: 0.42, y: 0.52, garrison: 0 },
  { id: 'wild_c3',  name: 'Castra Ruina',       type: 'wilderness', owner: 'neutral', x: 0.35, y: 0.65, garrison: 0 },
  { id: 'wild_c4',  name: 'Lucus Sacrum',       type: 'wilderness', owner: 'neutral', x: 0.50, y: 0.40, garrison: 0 },
  { id: 'wild_c5',  name: 'Vallis Mortis',      type: 'wilderness', owner: 'neutral', x: 0.50, y: 0.58, garrison: 0 },
  { id: 'wild_c6',  name: 'Flumen Nigrum',      type: 'wilderness', owner: 'neutral', x: 0.45, y: 0.75, garrison: 0 },
  // Northern wilderness (between Blue and center)
  { id: 'wild_n1',  name: 'Saltus Boreus',      type: 'wilderness', owner: 'neutral', x: 0.32, y: 0.22, garrison: 0 },
  { id: 'wild_n2',  name: 'Mons Glacialis',     type: 'wilderness', owner: 'neutral', x: 0.45, y: 0.25, garrison: 0 },
  { id: 'wild_n3',  name: 'Nemus Umbra',        type: 'wilderness', owner: 'neutral', x: 0.58, y: 0.28, garrison: 0 },
  // Eastern wilderness (between Green and center)
  { id: 'wild_e1',  name: 'Desertum Rubrum',    type: 'wilderness', owner: 'neutral', x: 0.65, y: 0.42, garrison: 0 },
  { id: 'wild_e2',  name: 'Oasis Ignis',        type: 'wilderness', owner: 'neutral', x: 0.72, y: 0.50, garrison: 0 },
  { id: 'wild_e3',  name: 'Rupes Solis',        type: 'wilderness', owner: 'neutral', x: 0.70, y: 0.65, garrison: 0 },
  // Southern wilderness (between Red, Green, and bottom)
  { id: 'wild_s1',  name: 'Aridus Ventus',      type: 'wilderness', owner: 'neutral', x: 0.35, y: 0.88, garrison: 0 },
  { id: 'wild_s2',  name: 'Fons Perditus',      type: 'wilderness', owner: 'neutral', x: 0.55, y: 0.85, garrison: 0 },
  { id: 'wild_s3',  name: 'Tumulus Regum',       type: 'wilderness', owner: 'neutral', x: 0.68, y: 0.82, garrison: 0 },
  // Connecting wilderness (bridge nodes)
  { id: 'wild_b1',  name: 'Porta Occidentis',   type: 'wilderness', owner: 'neutral', x: 0.60, y: 0.50, garrison: 0 },
  { id: 'wild_b2',  name: 'Bivium Bellum',      type: 'wilderness', owner: 'neutral', x: 0.55, y: 0.70, garrison: 0 },
  { id: 'wild_b3',  name: 'Iter Antiquum',      type: 'wilderness', owner: 'neutral', x: 0.68, y: 0.30, garrison: 0 },
];

// ── Road Connections (Adjacency List) ──
// Each entry is a pair of node IDs that are directly connected by a road.
// Three empires feed into a messy central wilderness with multiple routes.
const MAP_CONNECTIONS = [
  // ──── Red internal ────
  ['red_capital', 'red_city1'],
  ['red_capital', 'red_city2'],
  ['red_capital', 'red_town1'],
  ['red_capital', 'red_town2'],
  ['red_city1', 'red_village2'],
  ['red_city1', 'red_town1'],
  ['red_city2', 'red_village1'],
  ['red_city2', 'red_town2'],
  ['red_town1', 'red_village3'],
  ['red_town2', 'red_village4'],
  ['red_village3', 'red_village2'],

  // ──── Red → wilderness ────
  ['red_village2', 'wild_w1'],
  ['red_village3', 'wild_w1'],
  ['red_village3', 'wild_w2'],
  ['red_town1', 'wild_w2'],
  ['red_town2', 'wild_w2'],
  ['red_village4', 'wild_w3'],
  ['red_village1', 'wild_w3'],

  // ──── Blue internal ────
  ['blue_capital', 'blue_city1'],
  ['blue_capital', 'blue_city2'],
  ['blue_capital', 'blue_town1'],
  ['blue_capital', 'blue_town2'],
  ['blue_capital', 'blue_village2'],
  ['blue_city1', 'blue_village1'],
  ['blue_city1', 'blue_town1'],
  ['blue_city2', 'blue_village3'],
  ['blue_city2', 'blue_town2'],
  ['blue_town2', 'blue_village3'],
  ['blue_village3', 'blue_village4'],
  ['blue_village4', 'green_village4'],

  // ──── Blue → wilderness ────
  ['blue_village1', 'wild_n1'],
  ['blue_town1', 'wild_n2'],
  ['blue_village2', 'wild_n2'],
  ['blue_town2', 'wild_n3'],
  ['blue_village3', 'wild_b3'],

  // ──── Green internal ────
  ['green_capital', 'green_city1'],
  ['green_capital', 'green_city2'],
  ['green_capital', 'green_town1'],
  ['green_city1', 'green_town1'],
  ['green_city1', 'green_village1'],
  ['green_city2', 'green_town2'],
  ['green_city2', 'green_village2'],
  ['green_town1', 'green_village1'],
  ['green_town2', 'green_village3'],
  ['green_village2', 'green_village3'],
  ['green_village1', 'green_village4'],

  // ──── Green → wilderness ────
  ['green_village4', 'wild_b3'],
  ['green_village1', 'wild_e1'],
  ['green_village1', 'wild_e2'],
  ['green_town1', 'wild_e2'],
  ['green_town2', 'wild_e3'],
  ['green_village3', 'wild_s3'],
  ['green_village2', 'wild_s3'],

  // ──── Western wilderness web ────
  ['wild_w1', 'wild_n1'],
  ['wild_w1', 'wild_c1'],
  ['wild_w2', 'wild_c1'],
  ['wild_w2', 'wild_c2'],
  ['wild_w2', 'wild_c3'],
  ['wild_w3', 'wild_c3'],
  ['wild_w3', 'wild_s1'],

  // ──── Northern wilderness web ────
  ['wild_n1', 'wild_n2'],
  ['wild_n1', 'wild_c1'],
  ['wild_n2', 'wild_n3'],
  ['wild_n2', 'wild_c4'],
  ['wild_n3', 'wild_b3'],
  ['wild_n3', 'wild_c4'],

  // ──── Central wilderness web (the contested heart) ────
  ['wild_c1', 'wild_c2'],
  ['wild_c1', 'wild_c4'],
  ['wild_c2', 'wild_c4'],
  ['wild_c2', 'wild_c5'],
  ['wild_c2', 'wild_c3'],
  ['wild_c3', 'wild_c5'],
  ['wild_c3', 'wild_c6'],
  ['wild_c4', 'wild_c5'],
  ['wild_c4', 'wild_b1'],
  ['wild_c5', 'wild_b1'],
  ['wild_c5', 'wild_b2'],
  ['wild_c6', 'wild_b2'],
  ['wild_c6', 'wild_s1'],

  // ──── Eastern wilderness web ────
  ['wild_e1', 'wild_b1'],
  ['wild_e1', 'wild_e2'],
  ['wild_e2', 'wild_e3'],
  ['wild_e2', 'wild_b1'],
  ['wild_e3', 'wild_b2'],
  ['wild_e3', 'wild_s3'],

  // ──── Southern wilderness web ────
  ['wild_s1', 'wild_s2'],
  ['wild_s2', 'wild_b2'],
  ['wild_s2', 'wild_s3'],
  ['wild_s3', 'wild_b2'],

  // ──── Bridge connections (cross-region shortcuts) ────
  ['wild_b1', 'wild_b2'],
  ['wild_b1', 'wild_b3'],
  ['wild_b3', 'wild_e1'],
];

// ── Road Dots (Travel Stops Between Nodes) ──
// Each road connection is divided into intermediate "dots" — a general must
// pass through each dot before arriving at the destination node. This means
// longer roads take more turns to traverse.
//
// roadDots[i] corresponds to mapConnections[i].
// Each entry: { from: nodeId, to: nodeId, dots: number }
//   - 'dots' = number of intermediate stops on the road
//   - Travel from A to B takes (dots) turns on the road + 1 turn to arrive
//   - A general on the road is at a specific dotIdx (0 to dots-1)
//
// Dots are spaced evenly between the two endpoint nodes for rendering.
let roadDots = []; // populated by computeRoadDots() during initCampaign

// Calculates how many road dots each connection should have based on the
// euclidean distance between its endpoint nodes. Longer roads = more dots.
function computeRoadDots() {
  roadDots = [];
  for (let i = 0; i < mapConnections.length; i++) {
    const [aId, bId] = mapConnections[i];
    const a = getNode(aId), b = getNode(bId);
    // Euclidean distance in map-space (0.0 to 1.0 coordinates)
    const dist = Math.hypot(a.x - b.x, a.y - b.y);
    // ~1 dot per 0.10 map-units of distance, clamped between 1 and 5
    const dots = Math.max(1, Math.min(5, Math.round(dist / 0.10)));
    roadDots.push({ from: aId, to: bId, dots });
  }
}

// Returns the map-space position (x, y in 0-1 range) of a specific road dot.
// dotIdx 0 = first dot after 'from' node, dotIdx (dots-1) = last dot before 'to'
// Uses linear interpolation between the two endpoint node positions.
function getRoadDotPos(connIdx, dotIdx) {
  const rd = roadDots[connIdx];
  const a = getNode(rd.from), b = getNode(rd.to);
  // t ranges from 0 (at 'from') to 1 (at 'to')
  // dotIdx+1 and dots+1 ensure dots are evenly spaced BETWEEN the two nodes
  const t = (dotIdx + 1) / (rd.dots + 1);
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
}

// Looks up which connection index (into mapConnections/roadDots) connects
// two nodes. Direction-agnostic: (A,B) and (B,A) return the same index.
// Returns -1 if the nodes are not directly connected.
function findConnectionIndex(nodeA, nodeB) {
  for (let i = 0; i < mapConnections.length; i++) {
    const [a, b] = mapConnections[i];
    if ((a === nodeA && b === nodeB) || (a === nodeB && b === nodeA)) return i;
  }
  return -1;
}

// ── Runtime State (reset each campaign) ──
// These are deep-cloned from the template arrays at campaign start so that
// ownership changes during a campaign don't mutate the original definitions.
let mapNodes = [];       // Working copy of MAP_NODES — node.owner changes here
let mapConnections = []; // Working copy of MAP_CONNECTIONS

// ── Campaign Generals ──
// Array of general objects that persist across the entire campaign.
// Each general has:
//   id:            unique identifier ('gen_red', 'gen_blue')
//   name:          display name (changes on succession)
//   team:          'red' or 'blue' (can change if defecting after capital capture)
//   currentNode:   id of the node they're standing at (null if on a road)
//   roadInfo:      null if at a node, or { connIdx, dotIdx, fromNode, toNode }
//   armySize:      number of soldiers (determines battle unit count)
//   state:         'ready' (can act), 'dead' (waiting for respawn)
//   targetNode:    unused (AI decides each turn)
//   moveQueue:     unused (AI decides each turn)
//   respawnTimer:  turns remaining until a dead general respawns
//   kills:         lifetime kill count
//   traits:        personality traits (e.g. 'brave', 'headstrong')
//   commandTrait:  battle command bias ('aggressive', 'cautious', etc.)
//   hasMoved:      true if this general already acted this turn
//   _battleCooldown: turns remaining before the general can move (after battle)
let campaignGenerals = [];
let empireGeneralSlots = { red: 2, blue: 2, green: 2 }; // 2 per capital owned

// ── Event Log (World Log) ──
// Array of { turn: number, html: string } entries displayed in the sidebar.
// New entries are appended here, and the UI can toggle between showing only
// the current month's entries or expanding to show historical ones.
let worldLogEntries = [];

// ── Campaign Survivors (Hero Persistence) ──
// Keyed by general id (e.g. 'gen_red'). After each campaign battle, surviving
// unit data is saved here. When the next battle starts, these survivors are
// restored into the battle with their kills, names, traits, and hero buffs intact.
// Each entry is an array of objects:
//   { kills, identity, socialClass, traits, _persistKills, _history,
//     wasLeader, _heroDmgMul }
let campaignSurvivors = {};

// Tracks which empire teams have been eliminated (capital captured).
// Fallen empires cannot respawn generals, recruit, or act independently.
let fallenEmpires = new Set();

// ── General Name Index ──
// Tracks which index in NAME_BANK_RED / NAME_BANK_BLUE to use next when a
// brand-new general name is needed (after army wipe + respawn, or unnamed
// successor promotion). Incremented each time a name is pulled from the bank.
let _generalNameIndex = { red: 0, blue: 0, green: 0 };

// ── Campaign Initialization ──
// Called once when the player clicks "Campaign" from the main menu.
// Resets ALL campaign state to fresh defaults: nodes, generals, logs, survivors.
function initCampaign() {
  CAMPAIGN.turn = 1; // Start at month 1

  // Deep clone the template arrays so we can mutate owners/garrisons freely
  mapNodes = MAP_NODES.map(n => ({ ...n }));
  mapConnections = MAP_CONNECTIONS.map(c => [...c]);

  // Clear all transient state from any previous campaign
  worldLogEntries = [];       // Wipe the event log
  battleQueue = [];           // No pending battles
  pendingBattle = null;       // No active battle
  campaignSurvivors = {};     // No saved hero data
  fallenEmpires = new Set();  // No fallen empires yet
  _generalNameIndex = { red: 0, blue: 0, green: 0 }; // Reset name bank pointers

  // Reset the used-name ledger (tracks name reuse for numerals like "Marcus II")
  _usedNames.red = {};
  _usedNames.blue = {};
  _usedNames.green = {};

  // General slot tracking: each empire starts with 2 slots (per capital).
  // Capturing an enemy capital grants +2 slots from that capital's generals.
  empireGeneralSlots = { red: 2, blue: 2, green: 2 };

  // Helper to create a general object
  function makeGen(id, name, team, nodeId, traits) {
    return {
      id, name, team,
      currentNode: nodeId,
      roadInfo: null,
      armySize: 80,
      state: 'ready',
      targetNode: null,
      moveQueue: [],
      respawnTimer: 0,
      kills: 0,
      traits: traits || ['brave'],
      commandTrait: pickGeneralCommandTrait(team),
    };
  }

  // Create 2 starting generals per empire
  campaignGenerals = [
    makeGen('gen_red_0',   'Marcus',   'red',   'red_capital',   ['brave']),
    makeGen('gen_red_1',   'Titus',    'red',   'red_capital',   ['stalwart']),
    makeGen('gen_blue_0',  'Arminius', 'blue',  'blue_capital',  ['headstrong']),
    makeGen('gen_blue_1',  'Wulfric',  'blue',  'blue_capital',  ['berserker']),
    makeGen('gen_green_0', 'Cyrus',    'green', 'green_capital', ['brave']),
    makeGen('gen_green_1', 'Darius',   'green', 'green_capital', ['flanker']),
  ];

  // Register starting names so reuse gets numerals (Marcus II, Arminius II, etc.)
  _usedNames.red['Marcus'] = 1; _usedNames.red['Titus'] = 1;
  _usedNames.blue['Arminius'] = 1; _usedNames.blue['Wulfric'] = 1;
  _usedNames.green['Cyrus'] = 1; _usedNames.green['Darius'] = 1;

  computeRoadDots();
  rebuildEmpirePlans();

  addWorldLog(`The campaign begins. Three empires clash for dominance.`);
  for (const gen of campaignGenerals) {
    addWorldLog(`<span class="wl-${gen.team}">General ${gen.name}</span> musters ${gen.armySize} warriors at ${getNode(gen.currentNode).name}. <span style="color:#667">(${GENERAL_COMMAND_TRAITS[gen.commandTrait].desc})</span>`);
  }

  updateMapTurnLabel();
}

// ── Map Lookup Helpers ──
// These are called extensively by movement, AI, rendering, and battle logic.

// Find a node object by its unique id string (e.g. 'red_capital', 'wild3')
function getNode(id) { return mapNodes.find(n => n.id === id); }

// Get all node IDs directly connected to the given node (direction-agnostic).
// Returns an array of node ID strings.
function getNeighbors(nodeId) {
  const neighbors = [];
  for (const [a, b] of mapConnections) {
    if (a === nodeId) neighbors.push(b);      // This node is the 'from' side
    else if (b === nodeId) neighbors.push(a);  // This node is the 'to' side
  }
  return neighbors;
}

// Find a living general currently standing at a specific node.
// Returns the general object, or undefined if no one is there.
function getGeneralAt(nodeId) {
  return campaignGenerals.find(g => g.currentNode === nodeId && g.state !== 'dead');
}
// Find ALL living generals at a node (for multi-general support).
function getGeneralsAt(nodeId) {
  return campaignGenerals.filter(g => g.currentNode === nodeId && g.state !== 'dead');
}
// Find first ENEMY general at a node.
function getEnemyGeneralAt(nodeId, myTeam) {
  return campaignGenerals.find(g => g.currentNode === nodeId && g.state !== 'dead' && g.team !== myTeam);
}

// Find the general belonging to a specific team (red or blue).
// Note: there's only one general per team in the current design.
function getGeneralByTeam(team) {
  return campaignGenerals.find(g => g.team === team);
}

function strategicNodeValue(node) {
  if (!node) return 0;
  if (node.type === 'capital') return 10;
  if (node.type === 'city') return 7;
  if (node.type === 'town') return 5;
  if (node.type === 'village') return 3;
  return 1;
}

function generalAnchorNode(gen) {
  if (!gen) return null;
  if (gen.currentNode) return gen.currentNode;
  if (gen.roadInfo) return gen.roadInfo.toNode || gen.roadInfo.fromNode || null;
  return null;
}

function livingGeneralsForTeam(team) {
  return campaignGenerals.filter(g => g.team === team && g.state !== 'dead');
}

function findOwnedFrontierNodes(team) {
  return mapNodes.filter(n => n.owner === team && getNeighbors(n.id).some(id => getNode(id).owner !== team));
}

function measureEnemyPressure(team, nodeId, maxHops = 4) {
  let total = 0;
  let closestEnemy = null;
  let closestDist = Infinity;
  for (const enemy of campaignGenerals) {
    if (enemy.state === 'dead' || enemy.team === team) continue;
    const enemyNode = generalAnchorNode(enemy);
    if (!enemyNode) continue;
    const dist = bfsDistance(enemyNode, nodeId);
    if (dist > maxHops) continue;
    total += Math.max(1, (maxHops + 1) - dist) * enemy.armySize;
    if (dist < closestDist) {
      closestDist = dist;
      closestEnemy = enemy;
    }
  }
  return { total, closestEnemy, closestDist };
}

function chooseRallyNode(team) {
  const owned = mapNodes.filter(n => n.owner === team && n.type !== 'wilderness');
  if (owned.length === 0) return null;
  let best = null;
  let bestScore = -Infinity;
  for (const node of owned) {
    const frontierDist = findOwnedFrontierNodes(team).reduce((bestDist, frontier) => {
      const d = bfsDistance(node.id, frontier.id);
      return Number.isFinite(d) ? Math.min(bestDist, d) : bestDist;
    }, Infinity);
    const score = strategicNodeValue(node) * 12 - (Number.isFinite(frontierDist) ? frontierDist * 3 : 12);
    if (score > bestScore) {
      bestScore = score;
      best = node;
    }
  }
  return best;
}

function chooseAttackTarget(team) {
  const friendlyAnchors = livingGeneralsForTeam(team).map(g => generalAnchorNode(g)).filter(Boolean);
  let best = null;
  let bestScore = -Infinity;
  for (const node of mapNodes) {
    if (node.owner === team) continue;
    const nearestDist = friendlyAnchors.reduce((bestDist, anchor) => Math.min(bestDist, bfsDistance(anchor, node.id)), Infinity);
    if (!Number.isFinite(nearestDist)) continue;
    const enemyPressure = measureEnemyPressure(team, node.id, 2).total / 40;
    const score = strategicNodeValue(node) * 14
      + (node.owner === 'neutral' ? 4 : 0)
      - nearestDist * 4
      - node.garrison / 18
      - enemyPressure;
    if (score > bestScore) {
      bestScore = score;
      best = { node, score };
    }
  }
  return best;
}

function chooseInterceptTarget(team) {
  let best = null;
  let bestScore = -Infinity;
  for (const enemy of campaignGenerals) {
    if (enemy.state === 'dead' || enemy.team === team) continue;
    const enemyNode = generalAnchorNode(enemy);
    if (!enemyNode) continue;
    const threat = mapNodes
      .filter(n => n.owner === team)
      .reduce((acc, node) => {
        const dist = bfsDistance(enemyNode, node.id);
        if (!Number.isFinite(dist) || dist > 3) return acc;
        return acc + Math.max(1, 4 - dist) * strategicNodeValue(node);
      }, 0);
    const score = threat * 8 + enemy.armySize / 8;
    if (score > bestScore) {
      bestScore = score;
      best = { enemy, node: getNode(enemyNode), score };
    }
  }
  return best;
}

function rebuildEmpirePlans() {
  CAMPAIGN.empirePlans = {};
  for (const team of ['red', 'blue', 'green']) {
    if (fallenEmpires.has(team)) {
      CAMPAIGN.empirePlans[team] = {
        team,
        headline: 'Empire shattered',
        objectives: [],
      };
      continue;
    }

    const capital = getNode(`${team}_capital`);
    const generals = livingGeneralsForTeam(team);
    const avgArmy = generals.length > 0 ? generals.reduce((sum, g) => sum + g.armySize, 0) / generals.length : 0;
    const capitalPressure = capital ? measureEnemyPressure(team, capital.id, 4) : { total: 0, closestEnemy: null, closestDist: Infinity };
    const frontiers = findOwnedFrontierNodes(team);
    const threatenedFrontier = frontiers.reduce((best, node) => {
      const pressure = measureEnemyPressure(team, node.id, 3);
      const score = pressure.total + strategicNodeValue(node) * 20;
      return score > (best?.score || -Infinity) ? { node, pressure, score } : best;
    }, null);
    const attackTarget = chooseAttackTarget(team);
    const intercept = chooseInterceptTarget(team);
    const rallyNode = chooseRallyNode(team);

    const objectives = [];
    if (capital && capital.owner === team && capitalPressure.total > 220) {
      objectives.push({
        kind: 'defend',
        priority: 3,
        targetNodeId: capital.id,
        summary: `Defend ${capital.name}`,
      });
    } else if (threatenedFrontier && threatenedFrontier.pressure.total > 160) {
      objectives.push({
        kind: 'defend',
        priority: 3,
        targetNodeId: threatenedFrontier.node.id,
        summary: `Screen ${threatenedFrontier.node.name}`,
      });
    }

    if (intercept && (!objectives.some(o => o.targetNodeId === intercept.node.id))) {
      objectives.push({
        kind: 'intercept',
        priority: 2,
        targetNodeId: intercept.node.id,
        summary: `Shadow ${intercept.enemy.name} near ${intercept.node.name}`,
      });
    }

    if (attackTarget && (!objectives.some(o => o.targetNodeId === attackTarget.node.id))) {
      objectives.push({
        kind: 'seize',
        priority: 2,
        targetNodeId: attackTarget.node.id,
        summary: `${attackTarget.node.owner === 'neutral' ? 'Claim' : 'Seize'} ${attackTarget.node.name}`,
      });
    }

    if (rallyNode && (avgArmy < 120 || objectives.length === 0)) {
      objectives.push({
        kind: 'rally',
        priority: objectives.length === 0 ? 3 : 1,
        targetNodeId: rallyNode.id,
        summary: `Rally at ${rallyNode.name}`,
      });
    }

    CAMPAIGN.empirePlans[team] = {
      team,
      headline: objectives.slice(0, 3).map(o => o.summary).join(' · ') || 'Hold the realm',
      objectives: objectives.slice(0, 3),
    };
  }
}

function renderEmpirePlanHeader() {
  if (!CAMPAIGN.empirePlans) return '';
  const rows = ['red', 'blue', 'green'].map(team => {
    const plan = CAMPAIGN.empirePlans[team];
    if (!plan) return '';
    return `<div class="wl-entry" style="margin-bottom:4px;">
      <span class="wl-${team}" style="font-weight:700;">${empireAdj(team).toUpperCase()}</span>
      <span style="color:#778;">:</span>
      <span style="color:#b7c2bc;">${plan.headline}</span>
    </div>`;
  }).join('');
  return `<div style="margin-bottom:8px;padding:8px 10px;border:1px solid rgba(255,255,255,0.05);border-radius:6px;background:rgba(255,255,255,0.025);">
    <div style="font-size:9px;font-weight:700;text-transform:uppercase;letter-spacing:0.12em;color:#667;margin-bottom:6px;">Current War Plans</div>
    ${rows}
  </div>`;
}

// ── Event Log (sidebar UI) ──
// The event log shows campaign events (battles, captures, deaths, etc.) in
// the right sidebar. By default it only shows the current month's entries.
// The player can click "Show More" to expand and see previous months.
let _eventLogExpanded = false; // false = show current month only, true = show all

// Append a new HTML entry to the event log for the current turn.
// Automatically refreshes the visible log in the DOM.
function addWorldLog(html) {
  worldLogEntries.push({ turn: CAMPAIGN.turn, html });
  refreshEventLog();
}

// Rebuilds the event log DOM from the worldLogEntries array.
// Shows entries in reverse chronological order (newest at top).
// If expanded, shows the last 60 entries; otherwise only the current month.
function refreshEventLog() {
  const container = document.getElementById('worldLogEntries');
  if (!container) return;
  container.innerHTML = ''; // Clear existing entries

  const currentTurn = CAMPAIGN.turn;

  // Decide which entries to display based on expanded/collapsed state
  let entriesToShow;
  if (_eventLogExpanded) {
    entriesToShow = worldLogEntries.slice(-60); // Cap at 60 to prevent DOM bloat
  } else {
    // Only show entries from the current month
    entriesToShow = worldLogEntries.filter(e => e.turn === currentTurn);
  }

  const planMarkup = renderEmpirePlanHeader();
  if (planMarkup) {
    const planDiv = document.createElement('div');
    planDiv.innerHTML = planMarkup;
    container.appendChild(planDiv);
  }

  // Render entries in chronological order so battles read as a coherent sequence.
  for (const e of entriesToShow) {
    const div = document.createElement('div');
    div.className = 'wl-entry';
    // Prefix each entry with "M<turn>" (e.g. "M3" for month 3)
    div.innerHTML = `<span class="wl-turn">M${e.turn}</span>${e.html}`;
    container.appendChild(div);
  }

  // Create or update the "Show More / Show Less" toggle button at the bottom
  let btn = document.getElementById('eventLogToggle');
  if (!btn) {
    btn = document.createElement('div');
    btn.id = 'eventLogToggle';
    btn.style.cssText = 'text-align:center;padding:4px 0;cursor:pointer;color:#556;font-size:9px;font-family:monospace;letter-spacing:0.08em;';
    btn.addEventListener('click', () => {
      _eventLogExpanded = !_eventLogExpanded; // Toggle between expanded/collapsed
      refreshEventLog();                      // Re-render with new state
    });
    container.parentNode.appendChild(btn);
  }

  // Show the toggle only if there are older entries to reveal
  const olderCount = worldLogEntries.filter(e => e.turn < currentTurn).length;
  if (_eventLogExpanded) {
    btn.textContent = '▲ SHOW LESS';
    btn.style.display = 'block';
  } else if (olderCount > 0) {
    btn.textContent = `▼ SHOW MORE (${olderCount} older)`;
    btn.style.display = 'block';
  } else {
    btn.style.display = 'none'; // No older entries to show
  }
}

// Updates the "Month X" label in the campaign HUD header.
function updateMapTurnLabel() {
  const el = document.getElementById('mapTurnLabel');
  if (el) el.textContent = `Month ${CAMPAIGN.turn}`;
}

// ── Map View Show/Hide ──
// These functions toggle between the campaign map view and other screens.
// showMapView() makes the map canvas, HUD, and event log visible.
// hideMapView() hides the map overlay and HUD (but NOT the event log,
// which stays visible during campaign battles).
function showMapView() {
  gameMode = 'map';
  document.getElementById('mapOverlay').classList.add('active');
  document.getElementById('mapHUD').classList.add('active');
  document.getElementById('worldLog').classList.add('active');
  document.getElementById('mainMenu').classList.add('hidden');
  const wlToggle = document.getElementById('toggleWorldLog');
  if (wlToggle) wlToggle.style.display = 'block';
  // Hide battle canvas
  document.getElementById('battleCanvas').style.display = 'none';
  document.getElementById('unitInspector').style.display = 'none';
  resizeMapCanvas();
  renderMap();
}

function hideMapView() {
  document.getElementById('mapOverlay').classList.remove('active');
  document.getElementById('mapHUD').classList.remove('active');
  // Don't hide world log — it stays during battles
}

// Transition from campaign map to a campaign battle.
// Hides the map, shows the battle canvas, but keeps the event log visible
// so the player can see battle-related log entries.
function showBattleFromMap() {
  gameMode = 'campaign_battle';
  hideMapView();
  document.getElementById('battleCanvas').style.display = 'block';
  document.getElementById('worldLog').classList.add('active'); // keep log visible
}

// Transition from a completed campaign battle back to the campaign map.
// Hides the battle canvas and unit inspector, then shows the map.
function returnToMapFromBattle() {
  gameMode = 'map';
  document.getElementById('battleCanvas').style.display = 'none';
  document.getElementById('unitInspector').style.display = 'none';
  showMapView();
}

// ── Map Canvas Rendering ──
// The campaign map is drawn on a full-screen canvas element (#mapCanvas).
// It renders: road lines, road dots, node shapes (circle/square/diamond),
// node labels, garrison counts, general banners, and dead general indicators.
const mapCanvas = document.getElementById('mapCanvas');
const mapCtx = mapCanvas ? mapCanvas.getContext('2d') : null;

// Resize the map canvas to fill the window. Called on init and window resize.
function resizeMapCanvas() {
  if (!mapCanvas) return;
  mapCanvas.width = window.innerWidth;
  mapCanvas.height = window.innerHeight;
}
// Auto-resize and re-render when the browser window changes size.
window.addEventListener('resize', () => { if (gameMode === 'map') { resizeMapCanvas(); renderMap(); } });

// Mouse interaction state for the map canvas
let hoveredNode = null;          // Node ID currently under the cursor (for tooltip)
let selectedGeneral = null;      // Reserved for future player-controlled general selection
let mapMouseX = 0, mapMouseY = 0; // Live cursor position for potential dashed-line UI

// Main map rendering function. Called ~30 times per second (see setInterval below)
// to animate general movement. Draws everything: background, roads, nodes, generals.
function renderMap() {
  if (!mapCtx) return;
  const W = mapCanvas.width, H = mapCanvas.height;
  const ctx = mapCtx;

  // Clear the entire canvas with a dark background
  ctx.fillStyle = '#0a0c0e';
  ctx.fillRect(0, 0, W, H);

  // Subtle random noise texture to make the background less flat
  ctx.fillStyle = 'rgba(255,255,255,0.01)';
  for (let i = 0; i < 300; i++) {
    const rx = Math.random() * W, ry = Math.random() * H;
    ctx.fillRect(rx, ry, 2, 2);
  }

  const topPad = 60; // Vertical padding below the HUD bar at the top

  // Convert a node's fractional (0-1) coordinates to pixel coordinates on canvas.
  // Accounts for the topPad so nodes don't overlap the HUD, and leaves a small
  // bottom margin (20px) so nodes aren't flush with the screen edge.
  function nodePos(n) {
    return { x: n.x * W, y: topPad + n.y * (H - topPad - 20) };
  }

  // ── Territory Influence Layer ──
  // Draw radial gradients around owned nodes to create a soft territorial glow
  // that bleeds outward. Larger/more important nodes have a bigger radius.
  for (const node of mapNodes) {
    if (node.owner === 'neutral') continue;
    const tc = TEAM_COLORS[node.owner];
    if (!tc) continue;
    const p = nodePos(node);
    const baseR = node.type === 'capital' ? 120 : node.type === 'city' ? 90 : node.type === 'town' ? 65 : node.type === 'village' ? 50 : 35;
    const grad = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, baseR);
    grad.addColorStop(0, `rgba(${tc.rgb},0.12)`);
    grad.addColorStop(0.5, `rgba(${tc.rgb},0.05)`);
    grad.addColorStop(1, `rgba(${tc.rgb},0)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(p.x, p.y, baseR, 0, Math.PI * 2);
    ctx.fill();
  }

  // ── Draw Road Lines and Road Dots ──
  // Each connection is drawn as a faint white line with small dots along it.
  // The dots represent the intermediate stops that generals must traverse.
  for (let ci = 0; ci < mapConnections.length; ci++) {
    const [aId, bId] = mapConnections[ci];
    const a = getNode(aId), b = getNode(bId);
    const pa = nodePos(a), pb = nodePos(b);
    // Road line
    ctx.strokeStyle = 'rgba(255,255,255,0.06)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pa.x, pa.y);
    ctx.lineTo(pb.x, pb.y);
    ctx.stroke();
    // Road dots
    const rd = roadDots[ci];
    if (rd) {
      for (let di = 0; di < rd.dots; di++) {
        const dp = getRoadDotPos(ci, di);
        const sp = nodePos({ x: dp.x, y: dp.y });
        ctx.beginPath();
        ctx.arc(sp.x, sp.y, 3, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(255,255,255,0.15)';
        ctx.fill();
      }
    }
  }

  // ── Draw Map Nodes ──
  // Each node is drawn as a shape based on its type:
  //   Capital   = double circle (large, 28px radius)
  //   Village   = square (medium, 20px radius)
  //   Wilderness = diamond (small, 14px radius)
  // Color reflects the current owner: red, blue, or neutral gray.
  for (const node of mapNodes) {
    const p = nodePos(node);
    // Node size scales with importance: capitals > cities > towns > villages > wilderness
    const r = node.type === 'capital' ? 28 : node.type === 'city' ? 24 : node.type === 'town' ? 20 : node.type === 'village' ? 17 : 14;

    // Pick fill and stroke colors based on who owns this node (two-tone empire colors)
    let fill, stroke, strokeSec;
    if (node.owner !== 'neutral' && typeof TEAM_COLORS !== 'undefined' && TEAM_COLORS[node.owner]) {
      const tc = TEAM_COLORS[node.owner];
      fill = tc.mapFill; stroke = tc.mapStroke; strokeSec = tc.mapStrokeSec;
    } else {
      fill = 'rgba(100,100,80,0.2)'; stroke = '#666644'; strokeSec = null;
    }

    // Hover glow
    if (hoveredNode === node.id) {
      ctx.beginPath();
      ctx.arc(p.x, p.y, r + 8, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255,255,200,0.08)';
      ctx.fill();
    }

    // Node shape — varies by type
    if (node.type === 'capital') {
      // Double circle for capitals — outer primary, inner secondary
      ctx.beginPath();
      ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 3;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(p.x, p.y, r - 6, 0, Math.PI * 2);
      ctx.strokeStyle = strokeSec || stroke;
      ctx.lineWidth = 1.8;
      ctx.stroke();
    } else if (node.type === 'city') {
      // Hexagon for cities
      ctx.beginPath();
      for (let i = 0; i < 6; i++) {
        const angle = Math.PI / 3 * i - Math.PI / 6;
        const hx = p.x + r * Math.cos(angle);
        const hy = p.y + r * Math.sin(angle);
        if (i === 0) ctx.moveTo(hx, hy);
        else ctx.lineTo(hx, hy);
      }
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 2.5;
      ctx.stroke();
      // Secondary inner hexagon accent
      if (strokeSec) {
        ctx.beginPath();
        for (let i = 0; i < 6; i++) {
          const angle = Math.PI / 3 * i - Math.PI / 6;
          const hx = p.x + (r - 5) * Math.cos(angle);
          const hy = p.y + (r - 5) * Math.sin(angle);
          if (i === 0) ctx.moveTo(hx, hy);
          else ctx.lineTo(hx, hy);
        }
        ctx.closePath();
        ctx.strokeStyle = strokeSec;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    } else if (node.type === 'town') {
      // Rounded rectangle for towns
      const hw = r * 0.85, hh = r * 0.85, cr = 4;
      ctx.beginPath();
      ctx.moveTo(p.x - hw + cr, p.y - hh);
      ctx.lineTo(p.x + hw - cr, p.y - hh);
      ctx.quadraticCurveTo(p.x + hw, p.y - hh, p.x + hw, p.y - hh + cr);
      ctx.lineTo(p.x + hw, p.y + hh - cr);
      ctx.quadraticCurveTo(p.x + hw, p.y + hh, p.x + hw - cr, p.y + hh);
      ctx.lineTo(p.x - hw + cr, p.y + hh);
      ctx.quadraticCurveTo(p.x - hw, p.y + hh, p.x - hw, p.y + hh - cr);
      ctx.lineTo(p.x - hw, p.y - hh + cr);
      ctx.quadraticCurveTo(p.x - hw, p.y - hh, p.x - hw + cr, p.y - hh);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 2;
      ctx.stroke();
      // Secondary center dot
      if (strokeSec) {
        ctx.fillStyle = strokeSec;
        ctx.beginPath(); ctx.arc(p.x, p.y, 3, 0, Math.PI * 2); ctx.fill();
      }
    } else if (node.type === 'village') {
      // Square for villages
      ctx.fillStyle = fill;
      ctx.fillRect(p.x - r * 0.8, p.y - r * 0.8, r * 1.6, r * 1.6);
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 2;
      ctx.strokeRect(p.x - r * 0.8, p.y - r * 0.8, r * 1.6, r * 1.6);
      // Secondary center dot
      if (strokeSec) {
        ctx.fillStyle = strokeSec;
        ctx.beginPath(); ctx.arc(p.x, p.y, 2.5, 0, Math.PI * 2); ctx.fill();
      }
    } else {
      // Diamond for wilderness
      ctx.beginPath();
      ctx.moveTo(p.x, p.y - r);
      ctx.lineTo(p.x + r, p.y);
      ctx.lineTo(p.x, p.y + r);
      ctx.lineTo(p.x - r, p.y);
      ctx.closePath();
      ctx.fillStyle = fill;
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    // Node name
    const nameSize = node.type === 'capital' ? 'bold 10px' : node.type === 'wilderness' ? '8px' : '9px';
    ctx.font = `${nameSize} monospace`;
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ccc';
    ctx.fillText(node.name, p.x, p.y + r + 14);

    // Garrison count
    if (node.garrison > 0) {
      ctx.font = '8px monospace';
      ctx.fillStyle = '#778';
      ctx.fillText(`⚔${node.garrison}`, p.x, p.y + r + 24);
    }

    // Type label (skip for wilderness to reduce clutter)
    if (node.type !== 'wilderness') {
      ctx.font = '7px monospace';
      ctx.fillStyle = '#445';
      ctx.fillText(node.type.toUpperCase(), p.x, p.y - r - 4);
    }
  }

  // ── General Position Calculation (with animation) ──
  // Generals smoothly animate between positions using eased interpolation.
  // When a general moves (from node to road dot, between dots, or to a node),
  // we store the start/end positions and animate over ~1.4 seconds.
  function getGenVisualPos(gen) {
    // If there's an active animation, interpolate between old and new positions
    if (gen._animFrom && gen._animStart) {
      const elapsed = Date.now() - gen._animStart;
      const t = Math.min(1, elapsed / (gen._animDuration || 1400));
      const eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
      if (t < 1) {
        const fp = gen._animFromPos;
        const tp = gen._animToPos;
        if (fp && tp) return { x: fp.x + (tp.x - fp.x) * eased, y: fp.y + (tp.y - fp.y) * eased };
      } else {
        gen._animFrom = null;
      }
    }
    // Static position
    if (gen.roadInfo) {
      const dp = getRoadDotPos(gen.roadInfo.connIdx, gen.roadInfo.dotIdx);
      return nodePos({ x: dp.x, y: dp.y });
    }
    if (gen.currentNode) {
      const node = getNode(gen.currentNode);
      if (node) return nodePos(node);
    }
    return { x: 0, y: 0 };
  }

  // ── Draw General Banners ──
  // Each living general is drawn as a colored banner with their name, army size,
  // command trait, and current status (RESTING, moving toward X, MOVED).
  for (const gen of campaignGenerals) {
    if (gen.state === 'dead') continue;       // Dead generals shown separately below
    if (!gen.currentNode && !gen.roadInfo) continue; // No valid position to render

    let gp = getGenVisualPos(gen);
    let gx = gp.x, gy = gp.y;

    const _tc = (typeof TEAM_COLORS !== 'undefined' && TEAM_COLORS[gen.team]) ? TEAM_COLORS[gen.team] : null;
    const col = _tc ? _tc.hud : '#aaa';
    const colSec = _tc ? _tc.sec : '#777';
    const bgCol = _tc ? _tc.mapFill : 'rgba(100,100,100,0.2)';

    // General marker — offset vertically when multiple generals share a node
    if (gen.currentNode) {
      const sameNode = campaignGenerals.filter(g => g !== gen && g.state !== 'dead' && g.currentNode === gen.currentNode);
      if (sameNode.length > 0) {
        const allHere = [gen, ...sameNode];
        const idx = allHere.indexOf(gen);
        const spacing = 32;  // Increased from 22 for better visibility
        gy += (idx - (allHere.length - 1) / 2) * spacing;
      }
    }

    // Banner — two-tone: primary border, secondary accent line at bottom
    ctx.fillStyle = bgCol;
    ctx.fillRect(gx - 40, gy - 42, 80, 18);
    ctx.strokeStyle = col;
    ctx.lineWidth = 1;
    ctx.strokeRect(gx - 40, gy - 42, 80, 18);
    // Secondary accent line at bottom of banner
    ctx.strokeStyle = colSec;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(gx - 38, gy - 24);
    ctx.lineTo(gx + 38, gy - 24);
    ctx.stroke();

    ctx.font = 'bold 10px monospace';
    ctx.textAlign = 'center';
    ctx.fillStyle = colSec;
    ctx.fillText('★', gx - ctx.measureText(`★ ${gen.name}`).width / 2 + 4, gy - 29);
    ctx.fillStyle = col;
    ctx.fillText(` ${gen.name}`, gx + 4, gy - 29);

    // Army size + command trait
    ctx.font = '9px monospace';
    ctx.fillStyle = '#aab';
    const traitTag = gen.commandTrait ? ` · ${gen.commandTrait}` : '';
    ctx.fillText(`${gen.armySize}${traitTag}`, gx, gy - 16);

    // State indicator
    if (gen._battleCooldown > 0) {
      ctx.font = '8px monospace';
      ctx.fillStyle = '#e8a040';
      ctx.fillText('RESTING', gx, gy - 6);
    } else if (gen.roadInfo) {
      const dest = getNode(gen.roadInfo.toNode);
      const rd = roadDots[gen.roadInfo.connIdx];
      const dotsLeft = gen.roadInfo.fromNode === rd.from
        ? rd.dots - gen.roadInfo.dotIdx
        : gen.roadInfo.dotIdx + 1;
      ctx.font = '8px monospace';
      ctx.fillStyle = '#7ecba1';
      ctx.fillText(`→ ${dest ? dest.name : '?'} (${dotsLeft})`, gx, gy - 6);
    } else if (gen.hasMoved) {
      ctx.font = '8px monospace';
      ctx.fillStyle = '#888';
      ctx.fillText('MOVED', gx, gy - 6);
    }
  }

  // ── Dead General Respawn Indicators ──
  // For dead generals, show a faded skull icon with their name and remaining
  // respawn turns at their team's capital node.
  {
    const deadByTeam = {};
    for (const gen of campaignGenerals) {
      if (gen.state !== 'dead') continue;
      if (!deadByTeam[gen.team]) deadByTeam[gen.team] = [];
      deadByTeam[gen.team].push(gen);
    }
    for (const team of Object.keys(deadByTeam)) {
      const capId = team + '_capital';
      const node = getNode(capId);
      if (!node) continue;
      const p = nodePos(node);
      const col = (typeof TEAM_COLORS !== 'undefined' && TEAM_COLORS[team]) ? TEAM_COLORS[team].hud : '#aaa';
      deadByTeam[team].forEach((gen, i) => {
        ctx.font = '9px monospace';
        ctx.textAlign = 'center';
        ctx.fillStyle = col;
        ctx.globalAlpha = 0.5;
        ctx.fillText(`☠ ${gen.name} — ${gen.respawnTimer} months`, p.x, p.y + 44 + i * 12);
        ctx.globalAlpha = 1;
      });
    }
  }
}

// ── Map Render Loop (for animations) ──
// Redraws the map canvas ~33 times per second to animate general movement.
// Only runs when the game is in 'map' mode to avoid wasted rendering.
setInterval(() => { if (gameMode === 'map') renderMap(); }, 30);

// ── Map Mouse Interaction ──
// Handles mouse movement (for tooltips) and clicks on the map canvas.
// Currently both teams are AI-controlled, so clicking is informational only.
if (mapCanvas) {
  // Track mouse position and detect which node (if any) the cursor is hovering over.
  // When hovering a node, show a tooltip with the node's name, type, owner, garrison,
  // and any general present.
  mapCanvas.addEventListener('mousemove', (e) => {
    if (gameMode !== 'map') return;
    const rect = mapCanvas.getBoundingClientRect();
    const W = mapCanvas.width, H = mapCanvas.height;
    const scaleX = W / rect.width, scaleY = H / rect.height;
    const topPad = 60;
    const mx = (e.clientX - rect.left) * scaleX;
    const my = (e.clientY - rect.top) * scaleY;
    mapMouseX = mx;
    mapMouseY = my;
    hoveredNode = null;

    for (const node of mapNodes) {
      const px = node.x * W, py = topPad + node.y * (H - topPad - 20);
      const r = node.type === 'capital' ? 28 : node.type === 'city' ? 24 : node.type === 'town' ? 20 : node.type === 'village' ? 17 : 14;
      if (Math.hypot(mx - px, my - py) < r + 20) {
        hoveredNode = node.id;
        // Update tooltip — use clientX/Y for CSS position
        const tt = document.getElementById('nodeTooltip');
        tt.style.display = 'block';
        tt.style.left = (e.clientX + 16) + 'px';
        tt.style.top = (e.clientY - 10) + 'px';
        tt.querySelector('.tt-name').textContent = node.name;
        tt.querySelector('.tt-type').textContent = `${node.type} — ${node.owner === 'neutral' ? 'Neutral' : empireAdj(node.owner)}`;
        const gen = getGeneralAt(node.id);
        let details = `Garrison: ${node.garrison}`;
        if (gen) details += ` | ★ ${gen.name} (${gen.armySize})`;
        tt.querySelector('.tt-details').textContent = details;
        break;
      }
    }
    if (!hoveredNode) {
      document.getElementById('nodeTooltip').style.display = 'none';
    }
  });

  // Click handler — currently a no-op since both teams are AI-controlled.
  // Reserved for future features like clicking to select generals or issue orders.
  mapCanvas.addEventListener('click', (e) => {
    if (gameMode !== 'map') return;
    // No player controls — AI handles all movement
    // Could add tooltip/info panel click here in the future
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// MOVEMENT & ENCOUNTER LOGIC
// ═══════════════════════════════════════════════════════════════════════════════
// Handles general movement between nodes via road dots, arrival encounters,
// road encounters (two generals meeting on the same road dot), and peaceful
// captures of undefended territory.
// ═══════════════════════════════════════════════════════════════════════════════

// Start marching a general toward an adjacent node.
// Removes them from their current node, places them on the first road dot,
// sets up animation, and checks for immediate road encounters.
function moveGeneral(gen, targetNodeId) {
  const fromNodeId = gen.currentNode;
  const connIdx = findConnectionIndex(fromNodeId, targetNodeId);
  if (connIdx < 0) return; // not connected
  const rd = roadDots[connIdx];

  // Determine direction: are we going from→to or to→from?
  const goingForward = rd.from === fromNodeId; // forward = dot 0 → dots-1
  const startDot = goingForward ? 0 : rd.dots - 1;

  // Store animation: from node position to first dot position
  const fromNode = getNode(fromNodeId);
  const dp = getRoadDotPos(connIdx, startDot);
  gen._animFromPos = nodePos_static(fromNode);
  gen._animToPos = nodePos_static({ x: dp.x, y: dp.y });
  gen._animFrom = true;
  gen._animStart = Date.now();
  gen._animDuration = 1400;

  gen.currentNode = null; // no longer at a node
  gen.roadInfo = { connIdx, dotIdx: startDot, fromNode: fromNodeId, toNode: targetNodeId };
  gen.hasMoved = true;

  const toNode = getNode(targetNodeId);
  addWorldLog(`<span class="wl-${gen.team}">★ ${gen.name}</span> marches toward ${toNode.name}`);

  // Check for enemy on the same road dot
  checkRoadEncounter(gen);

  renderMap();
}

// Advance a marching general by one road dot toward their destination.
// Called once per turn for each general currently on a road.
// If the general passes all dots, they arrive at the destination node and
// handleArrivalAtNode() is called to process encounters/captures.
function advanceGeneralOnRoad(gen) {
  if (!gen.roadInfo) return;
  gen.hasMoved = true; // counts as this turn's move
  const ri = gen.roadInfo;
  const rd = roadDots[ri.connIdx];
  const goingForward = ri.fromNode === rd.from;
  gen._prevDotIdx = ri.dotIdx; // save for swap detection
  const prevDotIdx = ri.dotIdx;

  // Store old pos for animation
  const oldDp = getRoadDotPos(ri.connIdx, ri.dotIdx);
  gen._animFromPos = nodePos_static({ x: oldDp.x, y: oldDp.y });

  const nextDot = goingForward ? ri.dotIdx + 1 : ri.dotIdx - 1;

  // Check if we've passed all dots — arrive at destination
  if ((goingForward && nextDot >= rd.dots) || (!goingForward && nextDot < 0)) {
    // Arrive at destination node
    const destNodeId = ri.toNode;
    const destNode = getNode(destNodeId);
    gen.currentNode = destNodeId;
    gen.roadInfo = null;

    gen._animToPos = nodePos_static(destNode);
    gen._animFrom = true;
    gen._animStart = Date.now();
    gen._animDuration = 1400;

    // Arrival encounters
    handleArrivalAtNode(gen, destNode);
    return;
  }

  // Move to next dot
  ri.dotIdx = nextDot;
  const newDp = getRoadDotPos(ri.connIdx, ri.dotIdx);
  gen._animToPos = nodePos_static({ x: newDp.x, y: newDp.y });
  gen._animFrom = true;
  gen._animStart = Date.now();
  gen._animDuration = 1400;

  // Check for enemy on the same road dot
  checkRoadEncounter(gen);
}

// Check if two opposing generals collide on a road.
// Detects: (1) same dot, (2) swap-past (they crossed each other between turns).
// For swap detection, we compare previous dot positions — if gen was behind other
// last turn but is now ahead (or vice versa), they passed through each other.
function checkRoadEncounter(gen) {
  if (!gen.roadInfo) return;
  for (const other of campaignGenerals) {
    if (other === gen || other.state === 'dead' || other.team === gen.team) continue;
    if (!other.roadInfo) continue;
    if (other.roadInfo.connIdx !== gen.roadInfo.connIdx) continue;

    const sameDot = other.roadInfo.dotIdx === gen.roadInfo.dotIdx;

    // Swap detection: if they're on the same road going opposite directions
    // and their positions swapped (one was at lower dot, now at higher or vice versa)
    const prevGen = gen._prevDotIdx !== undefined ? gen._prevDotIdx : gen.roadInfo.dotIdx;
    const prevOther = other._prevDotIdx !== undefined ? other._prevDotIdx : other.roadInfo.dotIdx;
    const swapped = (prevGen < prevOther && gen.roadInfo.dotIdx > other.roadInfo.dotIdx)
      || (prevGen > prevOther && gen.roadInfo.dotIdx < other.roadInfo.dotIdx);

    if (sameDot || swapped) {
      // Field battle on the road!
      const fakeNode = { id: '_road', name: 'the open road', type: 'field', owner: 'neutral', garrison: 0 };
      addWorldLog(`<span class="wl-battle">⚔ BATTLE on the road!</span> <span class="wl-${gen.team}">${gen.name}</span> vs <span class="wl-${other.team}">${other.name}</span>`);
      startCampaignBattle(gen, other, fakeNode);
      return;
    }
  }
}

// Handle what happens when a general arrives at their destination node.
// Checks (in priority order):
//   1. Is there an enemy general here? → Fight them (campaign battle)
//   2. Is there an enemy garrison here? → Fight the garrison
//   3. Is this a friendly node? → Absorb garrison troops (up to max army size)
//   4. Is this an enemy/neutral undefended node? → Peacefully capture it
function handleArrivalAtNode(gen, destNode) {
  addWorldLog(`<span class="wl-${gen.team}">★ ${gen.name}</span> arrives at ${destNode.name}`);

  // 1. Enemy general at node — always fight first
  // If multiple allied generals defend, combine their armies
  const enemyGens = campaignGenerals.filter(g => g.currentNode === destNode.id && g.team !== gen.team && g.state !== 'dead');
  if (enemyGens.length > 0) {
    const primaryDef = enemyGens[0];
    const secondaryDef = enemyGens.length > 1 ? enemyGens[1] : null;
    if (secondaryDef) {
      // Combine armies: secondary's troops join primary for the battle
      primaryDef._combinedAlly = secondaryDef;
      primaryDef._originalArmySize = primaryDef.armySize;
      secondaryDef._originalArmySize = secondaryDef.armySize;
      secondaryDef.hasMoved = true;
      primaryDef.armySize = Math.min(CAMPAIGN.maxArmySize, primaryDef.armySize + secondaryDef.armySize);
      addWorldLog(`<span class="wl-${primaryDef.team}">${primaryDef.name}</span> and <span class="wl-${secondaryDef.team}">${secondaryDef.name}</span> combine forces to defend ${destNode.name}! (${primaryDef.armySize})`);
    }
    if (destNode.owner === primaryDef.team && destNode.garrison > 0 && primaryDef.armySize < CAMPAIGN.maxArmySize) {
      const canTake = CAMPAIGN.maxArmySize - primaryDef.armySize;
      const support = Math.min(Math.max(0, destNode.garrison - 5), canTake);
      if (support > 0) {
        primaryDef.armySize += support;
        destNode.garrison -= support;
        addWorldLog(`<span class="wl-${primaryDef.team}">${primaryDef.name}</span> rallies ${support} garrison troops from ${destNode.name} (${primaryDef.armySize})`);
      }
    }
    startCampaignBattle(gen, primaryDef, destNode);
    return;
  }

  // 2. Enemy garrison battle
  if (destNode.owner !== gen.team && destNode.owner !== 'neutral' && destNode.garrison > 0) {
    startCampaignBattle(gen, null, destNode);
    return;
  }

  // 2b. Friendly garrison absorption — pick up garrison troops when passing through
  if (destNode.owner === gen.team && destNode.garrison > 0 && gen.armySize < CAMPAIGN.maxArmySize) {
    const canTake = CAMPAIGN.maxArmySize - gen.armySize;
    const absorb = Math.min(destNode.garrison - 5, canTake); // leave 5 behind as skeleton crew
    if (absorb > 0) {
      gen.armySize += absorb;
      destNode.garrison -= absorb;
      addWorldLog(`<span class="wl-${gen.team}">${gen.name}</span> absorbs ${absorb} garrison troops at ${destNode.name} (army: ${gen.armySize})`);
    }
  }

  // 3. Peaceful capture (wilderness, ungarrisoned village, etc.)
  if (destNode.owner !== gen.team) {
    const prevOwner = destNode.owner;
    destNode.owner = gen.team;
    if (destNode.type === 'wilderness') {
      addWorldLog(`<span class="wl-${gen.team}">${gen.name}</span> claims ${prevOwner === 'neutral' ? 'the wilderness of' : ''} <span class="wl-battle">${destNode.name}</span>${prevOwner !== 'neutral' ? ` from ${prevOwner}` : ''}`);
    } else {
      addWorldLog(`<span class="wl-${gen.team}">${gen.name}</span> captures <span class="wl-battle">${destNode.name}</span> unopposed`);
    }
  }

  // 4. City cohabitation: only cities/capitals can hold 2+ allied generals.
  //    At other node types, if an ally is already here, cap combined army at 300 
  //    with priority: garrison > heroes/kills > random, and redistribute.
  const alliedHere = getGeneralsAt(destNode.id).filter(g => g.team === gen.team && g !== gen);
  if (alliedHere.length > 0 && (destNode.type === 'city' || destNode.type === 'capital')) {
    // Allowed — enforce combined army cap of 300
    const totalArmy = alliedHere.reduce((s, g) => s + g.armySize, 0) + gen.armySize;
    if (totalArmy > CAMPAIGN.maxArmySize) {
      // Distribute proportionally, capped
      const excess = totalArmy - CAMPAIGN.maxArmySize;
      const ratio = gen.armySize / totalArmy;
      const genCut = Math.ceil(excess * ratio);
      gen.armySize -= genCut;
      let remaining = excess - genCut;
      for (const ally of alliedHere) {
        const allyCut = Math.min(remaining, Math.ceil(excess * (ally.armySize / totalArmy)));
        ally.armySize -= allyCut;
        remaining -= allyCut;
      }
      addWorldLog(`<span class="wl-${gen.team}">${gen.name}</span> and allies at ${destNode.name} trim to combined ${CAMPAIGN.maxArmySize}`);
    }
  }
}

// Static version of nodePos() that can be called from anywhere (not just renderMap).
// Used for animation position calculations outside the render loop.
// Same math as the local nodePos() inside renderMap.
function nodePos_static(n) {
  if (!mapCanvas) return { x: 0, y: 0 };
  const W = mapCanvas.width, H = mapCanvas.height;
  const topPad = 60;
  return { x: n.x * W, y: topPad + n.y * (H - topPad - 20) };
}

// ═══════════════════════════════════════════════════════════════════════════════
// CAMPAIGN BATTLE SYSTEM
// ═══════════════════════════════════════════════════════════════════════════════
// This section handles:
//   1. Queuing and launching campaign battles (startCampaignBattle / launchNextBattle)
//   2. Setting up the battle in main.js via window._campaignBattle config
//   3. Spawning armies with proper survivor restoration (resetFleetCampaign)
//   4. Resolving battle outcomes (resolveCampaignBattle)
//   5. General death, succession, retreat, and empire collapse
// ═══════════════════════════════════════════════════════════════════════════════

// The current battle being fought (set when battle starts, cleared when resolved)
let pendingBattle = null; // { attackerGen, defenderGen, node }
// Queue of battles waiting to be fought. Multiple battles can be queued in a single
// turn if multiple armies arrive at contested nodes. They're fought sequentially.
let battleQueue = []; // array of { attackerGen, defenderGen, node }
let _campaignTurnInProgress = false; // defer battle launch until monthly processing is done
let _queuedBattleLaunchTimer = null; // delay queued battles until the current result UI is finished

function queueNextBattleLaunch(delay = 0) {
  if (_queuedBattleLaunchTimer) clearTimeout(_queuedBattleLaunchTimer);
  _queuedBattleLaunchTimer = setTimeout(() => {
    _queuedBattleLaunchTimer = null;
    launchNextBattle();
  }, delay);
}

// Queue a campaign battle between an attacker and either an enemy general or garrison.
// If defenderGen is null, the defender is the node's garrison (leaderless army).
// If a monthly update is still in progress, launch is deferred until the end of the turn.
function startCampaignBattle(attackerGen, defenderGen, node) {
  const defName = defenderGen ? defenderGen.name : `garrison of ${node.name}`;
  addWorldLog(`<span class="wl-battle">⚔ BATTLE at ${node.name}!</span> <span class="wl-${attackerGen.team}">${attackerGen.name}</span> vs ${defenderGen ? `<span class="wl-${defenderGen.team}">${defName}</span>` : defName}`);

  battleQueue.push({ attackerGen, defenderGen, node });

  // If this is the only queued battle, start it immediately unless we're mid-turn
  if (!_campaignTurnInProgress && !pendingBattle && battleQueue.length === 1) {
    launchNextBattle();
  }
}

// Show the battle popup so the player can choose auto-sim or view battle.
// Garrison-only battles (no general on defender side) auto-resolve during auto-turn.
// If Auto-Battle checkbox is checked, ALL battles auto-resolve.
function launchNextBattle() {
  if (_campaignTurnInProgress || pendingBattle || battleQueue.length === 0) return;
  const battle = battleQueue[0];
  pendingBattle = battle;
  const { attackerGen, defenderGen, node } = battle;

  const autoBattleChecked = document.getElementById('chkAutoBattle')?.checked;

  // Auto-resolve all battles only when the checkbox is on
  if (autoBattleChecked) {
    autoResolveBattle();
    return;
  }

  // Populate popup matchup info
  const popup = document.getElementById('battlePopup');
  const atkTc = TEAM_COLORS[attackerGen.team] || TEAM_COLORS.red;
  const defTeam = defenderGen ? defenderGen.team : node.owner;
  const defTc = TEAM_COLORS[defTeam] || TEAM_COLORS.blue;
  const defName = defenderGen ? defenderGen.name : `Garrison`;
  const defSize = defenderGen ? defenderGen.armySize : node.garrison;

  document.getElementById('bpTitle').textContent = `⚔ BATTLE at ${node.name}`;
  document.getElementById('bpSubtitle').textContent = node.type.toUpperCase();
  document.getElementById('bpLeft').innerHTML = `<div style="font-size:14px;font-weight:700;color:${atkTc.hud}">${attackerGen.name}</div>
    <div style="font-size:11px;color:${atkTc.sec}">${empireAdj(attackerGen.team)} · ${attackerGen.armySize} troops</div>`;
  document.getElementById('bpRight').innerHTML = `<div style="font-size:14px;font-weight:700;color:${defTc.hud}">${defName}</div>
    <div style="font-size:11px;color:${defTc.sec}">${empireAdj(defTeam)} · ${defSize} troops</div>`;

  popup.style.display = 'flex';
}

// Actually build and start the battle (called after popup choice)
function _launchBattleReal() {
  if (!pendingBattle) return;
  const { attackerGen, defenderGen, node } = pendingBattle;

  const attackerCount = attackerGen.armySize;
  const defenderCount = defenderGen ? defenderGen.armySize : node.garrison;

  const attackerCampaignTeam = attackerGen.team;
  const defenderCampaignTeam = defenderGen ? defenderGen.team : node.owner;

  const battleTerrain = node.type === 'capital' ? 'capital'
    : node.type === 'city' ? 'capital'
    : node.type === 'town' ? 'village'
    : node.type === 'village' ? 'village'
    : node.type === 'wilderness' ? 'wilderness'
    : 'field';

  const garrisonTeam = !defenderGen ? 'blue' : null;

  window._campaignBattle = {
    redCount: attackerCount,
    blueCount: defenderCount,
    redGeneralName: attackerGen.name,
    blueGeneralName: defenderGen ? defenderGen.name : null,
    attackerTeam: 'red',
    defenderTeam: 'blue',
    campaignTeamRed: attackerCampaignTeam,
    campaignTeamBlue: defenderCampaignTeam,
    terrain: battleTerrain,
    garrisonTeam,
    redCommandTrait: attackerGen.commandTrait,
    blueCommandTrait: defenderGen ? defenderGen.commandTrait : null,
  };

  buildGround(battleTerrain);
  resetFleetCampaign();
}

// Display victory stats after an auto-resolved battle
function showAutoResolveVictoryPopup(stats) {
  const popup = document.createElement('div');
  popup.style.cssText = `
    position: fixed; inset: 0; z-index: 1000;
    background: rgba(0,0,0,0.8); display: flex;
    align-items: center; justify-content: center;
  `;
  
  const winnerTC = stats.winner === 'red' ? TEAM_COLORS.red : stats.winner === 'blue' ? TEAM_COLORS.blue : stats.winner === 'green' ? TEAM_COLORS.green : {hud: '#aaa', bright: '#ddd', sec: '#888'};
  const attackerTC = stats.attackerTeam === 'red' ? TEAM_COLORS.red : stats.attackerTeam === 'blue' ? TEAM_COLORS.blue : TEAM_COLORS.green;
  const defenderTC = stats.defenderTeam === 'red' ? TEAM_COLORS.red : stats.defenderTeam === 'blue' ? TEAM_COLORS.blue : stats.defenderTeam === 'green' ? TEAM_COLORS.green : {hud: '#667', bright: '#778', sec: '#556'};
  const attackerEmpire = empireAdj(stats.attackerTeam);
  const defenderEmpire = stats.defenderTeam === 'garrison' ? 'Garrison' : empireAdj(stats.defenderTeam);
  
  const popupInner = document.createElement('div');
  popupInner.style.cssText = `
    background: rgba(10,14,16,0.96); border: 2px solid ${winnerTC.bright};
    border-radius: 12px; padding: 28px 36px; min-width: 380px; max-width: 520px;
    font-family: monospace; text-align: center;
  `;
  
  popupInner.innerHTML = `
    <div style="font-size:18px;font-weight:700;color:${winnerTC.bright};margin-bottom:6px;">⚔ BATTLE CONCLUDED</div>
    <div style="font-size:12px;color:#8a9590;margin-bottom:18px;font-style:italic;">${stats.location}</div>
    
    <div style="display:flex;justify-content:center;align-items:center;gap:16px;margin-bottom:24px;font-size:13px;">
      <div style="text-align:right;flex:1;">
        <div style="font-weight:700;color:${attackerTC.hud};">${stats.attacker}</div>
        <div style="font-size:11px;color:#667;margin-top:2px;">${attackerEmpire}</div>
      </div>
      <div style="color:#556;font-weight:700;font-size:16px;">
        ${stats.winner === stats.attackerTeam ? '✓' : '✗'}
      </div>
      <div style="text-align:left;flex:1;">
        <div style="font-weight:700;color:${defenderTC.hud};">${stats.defender}</div>
        <div style="font-size:11px;color:#667;margin-top:2px;">${defenderEmpire}</div>
      </div>
    </div>
    
    <div style="background:rgba(255,255,255,0.03);border-radius:8px;padding:14px;margin-bottom:18px;font-size:12px;text-align:left;">
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:6px;">
        <div><span style="color:#667;">Attacker:</span> <span style="color:${attackerTC.hud};font-weight:600;">${stats.attackerStarted}</span> → <span style="color:#7ecba1;font-weight:600;">${stats.attackerSurvived}</span></div>
        <div><span style="color:#667;">Defender:</span> <span style="color:${defenderTC.hud};font-weight:600;">${stats.defenderStarted}</span> → <span style="color:#7ecba1;font-weight:600;">${stats.defenderSurvived}</span></div>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;">
        <div><span style="color:#667;">Attacker Casualties:</span> <span style="color:#cc6666;font-weight:600;">${stats.attackerCasualties}</span></div>
        <div><span style="color:#667;">Defender Casualties:</span> <span style="color:#cc6666;font-weight:600;">${stats.defenderCasualties}</span></div>
      </div>
    </div>
    
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:18px;font-size:11px;">
      <div style="background:rgba(255,255,255,0.03);padding:8px;border-radius:6px;">
        <div style="color:#667;">Kills by ${stats.attacker.split(' ')[0]}</div>
        <div style="color:${attackerTC.hud};font-weight:700;font-size:14px;">${stats.attacker_Kills}</div>
      </div>
      <div style="background:rgba(255,255,255,0.03);padding:8px;border-radius:6px;">
        <div style="color:#667;">Kills by ${stats.defender.split(' ')[0]}</div>
        <div style="color:${defenderTC.hud};font-weight:700;font-size:14px;">${stats.defender_Kills}</div>
      </div>
    </div>
    
    <button id="closeAutoResolvePopup" style="
      width:100%;padding:10px;font-size:13px;font-weight:700;
      font-family:inherit;background:#7ecba1;color:#0a0e0c;
      border:none;border-radius:8px;cursor:pointer;transition:opacity 0.15s;
    ">
      Continue →
    </button>
  `;
  
  popup.appendChild(popupInner);
  document.body.appendChild(popup);
  
  document.getElementById('closeAutoResolvePopup').addEventListener('click', () => {
    popup.remove();
    if (battleQueue.length > 0) queueNextBattleLaunch();
  });
}

// Auto-resolve: simulate a battle without rendering it.
// Uses army sizes, general traits, and garrison bonuses to determine outcome.
// Heroes are promoted, generals can fall, traits matter — just no visual rendering.
function autoResolveBattle() {
  if (!pendingBattle) return;
  const { attackerGen, defenderGen, node } = pendingBattle;

  const atkSize = attackerGen.armySize;
  const defSize = defenderGen ? defenderGen.armySize : node.garrison;

  // Base power: army size + trait modifiers
  const traitBonus = {
    aggressive: 1.15, reckless: 1.2, relentless: 1.1, disciplined: 1.05, cautious: 0.95,
    brutal: 1.18, bloodthirsty_cmd: 1.22, flanking: 1.12, tactical: 1.08,
    defensive: 0.92, patient: 1.0, inspiring_cmd: 1.1,
  };
  let atkPow = atkSize * (traitBonus[attackerGen.commandTrait] || 1.0);
  let defPow = defSize * (defenderGen ? (traitBonus[defenderGen.commandTrait] || 1.0) : 0.85); // garrison penalty

  // Defender bonus at fortified nodes
  if (node.type === 'capital' || node.type === 'city') defPow *= 1.15;
  else if (node.type === 'town') defPow *= 1.08;

  // Add some randomness (±15%)
  atkPow *= 0.85 + Math.random() * 0.3;
  defPow *= 0.85 + Math.random() * 0.3;

  const attackerWon = atkPow >= defPow;
  const winPow = attackerWon ? atkPow : defPow;
  const losePow = attackerWon ? defPow : atkPow;
  const casualtyRatio = losePow / (winPow + losePow); // how much damage the loser inflicted

  // Survivors
  const winSurvPct = Math.max(0.2, 1 - casualtyRatio * 0.7);
  const loseSurvPct = Math.max(0, 0.3 - (winPow / (losePow + 1)) * 0.15);

  const attackerSurv = attackerWon
    ? Math.round(atkSize * winSurvPct)
    : Math.round(atkSize * loseSurvPct);
  const defenderSurv = attackerWon
    ? Math.round(defSize * loseSurvPct)
    : Math.round(defSize * winSurvPct);

  // General death chance: 20% base, +15% if army wiped
  const atkGenFell = attackerSurv === 0 || Math.random() < 0.2;
  const defGenFell = defenderGen && (defenderSurv === 0 || Math.random() < 0.2);

  // ── Simulate survivor persistence and hero tracking ──
  // Mirrors what resolveCampaignBattle does: distribute kills, kill heroes,
  // promote new heroes, preserve named survivors with updated stats.
  const totalKilled = (atkSize - attackerSurv) + (defSize - defenderSurv);
  heroKillFeed = [];

  function simulateSurvivors(genId, startSize, survCount, isWinner, enemyStartSize) {
    const saved = campaignSurvivors[genId] || [];
    const killsForSide = isWinner
      ? (enemyStartSize - (isWinner ? (attackerWon ? defenderSurv : attackerSurv) : 0))
      : Math.round(totalKilled * 0.3);

    // Sort by value: leaders first, then named heroes, then by kills
    saved.sort((a, b) => (b.wasLeader ? 1 : 0) - (a.wasLeader ? 1 : 0)
      || (b.identity ? 1 : 0) - (a.identity ? 1 : 0) || b._persistKills - a._persistKills);

    // Determine who dies (proportional from the bottom of the sorted list)
    const deathCount = Math.max(0, saved.length - survCount);
    const dead = saved.splice(saved.length - deathCount, deathCount);

    // Log named hero deaths
    for (const d of dead) {
      if (d.identity && !d.wasLeader) {
        heroKillFeed.push({
          victimName: d.identity,
          victimTeam: genId.includes('red') ? 'red' : genId.includes('green') ? 'green' : 'blue',
          wasLeader: false,
          killerName: null,
        });
      }
    }

    // Distribute kills among survivors
    const killsEach = saved.length > 0 ? Math.floor(killsForSide / saved.length) : 0;
    const killsExtra = saved.length > 0 ? killsForSide % saved.length : 0;
    for (let i = 0; i < saved.length; i++) {
      const bonus = killsEach + (i < killsExtra ? 1 : 0);
      saved[i].kills = (saved[i].kills || 0) + bonus;
      saved[i]._persistKills = (saved[i]._persistKills || 0) + bonus;
    }

    // Promote new heroes: unnamed survivors with enough kills get names
    for (const s of saved) {
      if (!s.identity && s._persistKills >= HERO_ASCEND_KILLS) {
        const team = genId.includes('red') ? 'red' : genId.includes('green') ? 'green' : 'blue';
        const bank = team === 'red' ? NAME_BANK_RED : team === 'green' ? NAME_BANK_GREEN : NAME_BANK_BLUE;
        const idx = Math.floor(Math.random() * bank.length);
        s.identity = bank[idx];
        s.socialClass = 'HighNobility';
      }
    }

    // If fewer saved than survivors, pad with fresh troops
    while (saved.length < survCount) {
      saved.push({ kills: 0, identity: null, socialClass: 'Commoner', traits: [],
        _persistKills: 0, _history: [], wasLeader: false, _heroDmgMul: 0 });
    }

    return saved;
  }

  campaignSurvivors[attackerGen.id] = simulateSurvivors(
    attackerGen.id, atkSize, attackerSurv, attackerWon, defSize);
  if (defenderGen) {
    campaignSurvivors[defenderGen.id] = simulateSurvivors(
      defenderGen.id, defSize, defenderSurv, !attackerWon, atkSize);
  }

  // Update general kill counters
  attackerGen.kills = (attackerGen.kills || 0) + (attackerWon ? (defSize - defenderSurv) : Math.round(totalKilled * 0.3));
  if (defenderGen) {
    defenderGen.kills = (defenderGen.kills || 0) + (!attackerWon ? (atkSize - attackerSurv) : Math.round(totalKilled * 0.3));
  }

  // Update army sizes
  attackerGen.armySize = attackerSurv;
  if (defenderGen) defenderGen.armySize = defenderSurv;

  // Update GlobalStats.heroLedger with named survivor kills so the leaderboard stays current
  if (!GlobalStats.heroLedger) GlobalStats.heroLedger = {};
  function updateLedgerFromSurvivors(genId) {
    const survs = campaignSurvivors[genId] || [];
    for (const s of survs) {
      if (s.identity && s._persistKills) {
        const key = `${s.identity}`;
        GlobalStats.heroLedger[key] = Math.max(GlobalStats.heroLedger[key] || 0, s._persistKills);
      }
    }
  }
  updateLedgerFromSurvivors(attackerGen.id);
  if (defenderGen) updateLedgerFromSurvivors(defenderGen.id);

  // Node capture
  if (attackerWon && node.id !== '_road') {
    node.owner = attackerGen.team;
    node.garrison = 0;
    addWorldLog(`<span class="wl-${attackerGen.team}">${attackerGen.name}</span> wins the <span class="wl-battle">Battle of ${node.name}</span>! (auto) ${attackerSurv} survive.`);
  } else if (!attackerWon) {
    if (!defenderGen) node.garrison = defenderSurv;
    addWorldLog(`Defenders hold <span class="wl-battle">${node.name}</span>! (auto) <span class="wl-${attackerGen.team}">${attackerGen.name}</span> repelled.`);
  }

  // General deaths
  if (atkGenFell) {
    const oldName = attackerGen.name;
    addWorldLog(`<span class="wl-${attackerGen.team}">☠ ${oldName}</span> fell in the Battle of ${node.name}! (auto)`);
    if (attackerSurv > 0) {
      const bank = attackerGen.team === 'red' ? NAME_BANK_RED : attackerGen.team === 'green' ? NAME_BANK_GREEN : NAME_BANK_BLUE;
      const idx = _generalNameIndex[attackerGen.team]++;
      attackerGen.name = getNumberedName(bank[idx % bank.length], attackerGen.team);
      attackerGen.commandTrait = pickGeneralCommandTrait(attackerGen.team);
      attackerGen._battleCooldown = 2;
    } else {
      attackerGen.state = 'dead';
      attackerGen.respawnTimer = CAMPAIGN.respawnDelay;
      attackerGen.currentNode = null;
      attackerGen.roadInfo = null;
    }
  }

  if (defGenFell && defenderGen) {
    const oldName = defenderGen.name;
    addWorldLog(`<span class="wl-${defenderGen.team}">☠ ${oldName}</span> fell in the Battle of ${node.name}! (auto)`);
    if (defenderSurv > 0) {
      const bank = defenderGen.team === 'red' ? NAME_BANK_RED : defenderGen.team === 'green' ? NAME_BANK_GREEN : NAME_BANK_BLUE;
      const idx = _generalNameIndex[defenderGen.team]++;
      defenderGen.name = getNumberedName(bank[idx % bank.length], defenderGen.team);
      defenderGen.commandTrait = pickGeneralCommandTrait(defenderGen.team);
      defenderGen._battleCooldown = 2;
    } else {
      defenderGen.state = 'dead';
      defenderGen.respawnTimer = CAMPAIGN.respawnDelay;
      defenderGen.currentNode = null;
      defenderGen.roadInfo = null;
    }
  }

  // Log notable named hero deaths from auto-resolve
  for (const h of heroKillFeed) {
    if (!h.victimName) continue;
    addWorldLog(`<span class="wl-${h.victimTeam}">† ${h.victimName}</span> fell at the Battle of ${node.name} (auto)`);
  }

  // Retreat losing general
  if (attackerWon && defenderGen && defenderGen.state !== 'dead') {
    const retreatId = findRetreatNode(defenderGen);
    if (retreatId) { defenderGen.currentNode = retreatId; defenderGen.roadInfo = null; }
    addWorldLog(`<span class="wl-${defenderGen.team}">${defenderGen.name}</span> retreats with ${defenderSurv} troops.`);
  } else if (!attackerWon && attackerGen.state !== 'dead') {
    const retreatId = findRetreatNode(attackerGen);
    if (retreatId) { attackerGen.currentNode = retreatId; attackerGen.roadInfo = null; }
    addWorldLog(`<span class="wl-${attackerGen.team}">${attackerGen.name}</span> retreats with ${attackerSurv} troops.`);
  }

  // Capital capture check
  if (node.type === 'capital' && attackerWon) {
    const fallenTeam = node.id.startsWith('red') ? 'red' : node.id.startsWith('green') ? 'green' : 'blue';
    const conqueror = attackerGen.team;
    fallenEmpires.add(fallenTeam);
    addWorldLog(`<span class="wl-${conqueror}">⚔ THE ${empireAdj(fallenTeam).toUpperCase()} EMPIRE HAS FALLEN!</span> ${node.name} is taken — all territories surrender.`);
    for (const n of mapNodes) { if (n.owner === fallenTeam) { n.owner = conqueror; n.garrison = 0; } }
    empireGeneralSlots[conqueror] = (empireGeneralSlots[conqueror] || 2) + 2;
    addWorldLog(`<span class="wl-${conqueror}">⚜ ${empireAdj(conqueror)} empire</span> gains 2 additional general slots (now ${empireGeneralSlots[conqueror]})`);
    for (const g of campaignGenerals) {
      if (g.team === fallenTeam && g.state !== 'dead') {
        g.team = conqueror;
        g.hasMoved = true;
        g._battleCooldown = 1;
        addWorldLog(`<span class="wl-${conqueror}">⚜ ${g.name}</span> pledges allegiance to the ${empireAdj(conqueror)} empire!`);
      }
    }
  }

  // Cooldowns
  if (attackerGen.state !== 'dead') { attackerGen._battleCooldown = 1; attackerGen.hasMoved = true; }
  if (defenderGen && defenderGen.state !== 'dead') { defenderGen._battleCooldown = 1; defenderGen.hasMoved = true; }

  // Split combined army back to secondary general after battle (auto-resolve)
  if (defenderGen && defenderGen._combinedAlly) {
    const ally = defenderGen._combinedAlly;
    const origPrimary = defenderGen._originalArmySize || 0;
    const origSecondary = ally._originalArmySize || 0;
    const origTotal = origPrimary + origSecondary;
    const survivors = defenderGen.armySize;
    if (defenderGen.state !== 'dead' && survivors > 0 && origTotal > 0) {
      const primaryShare = Math.round(survivors * (origPrimary / origTotal));
      defenderGen.armySize = Math.max(1, primaryShare);
      ally.armySize = Math.max(0, survivors - primaryShare);
      if (ally.armySize <= 0) { ally.state = 'dead'; ally.respawnTimer = CAMPAIGN.respawnDelay; ally.currentNode = null; ally.roadInfo = null; }
      else { ally._battleCooldown = 1; ally.hasMoved = true; }
    } else if (defenderGen.state === 'dead') {
      ally.armySize = Math.max(0, survivors);
      if (ally.armySize <= 0) { ally.state = 'dead'; ally.respawnTimer = CAMPAIGN.respawnDelay; ally.currentNode = null; ally.roadInfo = null; }
    }
    delete defenderGen._combinedAlly;
    delete defenderGen._originalArmySize;
    delete ally._originalArmySize;
  }

  // Store auto-resolved battle stats for popup display
  const autoResolveStats = {
    attacker: attackerGen.name,
    defender: defenderGen ? defenderGen.name : 'Garrison',
    attackerTeam: attackerGen.team,
    defenderTeam: defenderGen ? defenderGen.team : 'garrison',
    attackerStarted: atkSize,
    defenderStarted: defSize,
    attackerSurvived: attackerSurv,
    defenderSurvived: defenderSurv,
    attackerCasualties: atkSize - attackerSurv,
    defenderCasualties: defSize - defenderSurv,
    attacker_Kills: attackerWon ? (defSize - defenderSurv) : Math.round((defSize - defenderSurv) * 0.3),
    defender_Kills: !attackerWon ? (atkSize - attackerSurv) : Math.round((atkSize - attackerSurv) * 0.3),
    winner: attackerWon ? attackerGen.team : (defenderGen ? defenderGen.team : 'garrison'),
    location: node.name,
  };

  // Clean up
  rebuildEmpirePlans();
  refreshEventLog();
  pendingBattle = null;
  window._campaignBattle = null;
  battleQueue.shift();
  
  // Show victory popup with stats
  showAutoResolveVictoryPopup(autoResolveStats);
}

// Battle popup button handlers
document.getElementById('bpViewBattle').addEventListener('click', () => {
  document.getElementById('battlePopup').style.display = 'none';
  if (!pendingBattle) return;
  const { node } = pendingBattle;

  // Cinematic zoom into the battle node on the map, then fade to battle
  const p = nodePos_static(node);
  const mc = document.getElementById('mapCanvas');
  if (!mc) { showBattleFromMap(); _launchBattleReal(); return; }

  const W = mc.width, H = mc.height;
  const startTime = Date.now();
  const duration = 1200; // ms

  // Take a snapshot of the current map to use during zoom animation
  const snapCanvas = document.createElement('canvas');
  snapCanvas.width = W; snapCanvas.height = H;
  snapCanvas.getContext('2d').drawImage(mc, 0, 0);

  const ctx = mc.getContext('2d');

  function animateZoom() {
    const t = Math.min(1, (Date.now() - startTime) / duration);
    const ease = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; // ease in-out

    // Zoom from 1x to 3x, centering on the battle node
    const scale = 1 + ease * 2;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.translate(W / 2, H / 2);
    ctx.scale(scale, scale);
    ctx.translate(-p.x, -p.y);
    ctx.drawImage(snapCanvas, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);

    // Fade overlay
    ctx.fillStyle = `rgba(0,0,0,${ease * 0.85})`;
    ctx.fillRect(0, 0, W, H);

    // Battle title text fading in
    if (ease > 0.3) {
      const textAlpha = Math.min(1, (ease - 0.3) / 0.4);
      ctx.globalAlpha = textAlpha;
      ctx.fillStyle = '#ffd700';
      ctx.font = 'bold 20px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(`⚔ Battle of ${node.name}`, W / 2, H / 2);
      ctx.globalAlpha = 1;
    }

    if (t < 1) {
      requestAnimationFrame(animateZoom);
    } else {
      // Done zooming — switch to battle
      showBattleFromMap();
      _launchBattleReal();
    }
  }
  animateZoom();
});

document.getElementById('bpAutoSim').addEventListener('click', () => {
  document.getElementById('battlePopup').style.display = 'none';
  autoResolveBattle();
});

// A modified version of resetFleet() specifically for campaign battles.
// Unlike standalone battles, campaign battles have:
//   - Asymmetric army sizes (attacker vs defender may have very different counts)
//   - Survivor persistence (heroes from previous battles are restored)
//   - Named generals as leaders (not randomly assigned)
//   - Garrison battles where one side has no leader
// This function resets all battle state, spawns units for both sides,
// restores survivor data, assigns leaders, and sets up the camera.
function resetFleetCampaign() {
  const cfg = window._campaignBattle;
  if (!cfg) return;

  winner = null;
  statLogged = false;
  roundStartTime = Date.now();
  battleTick = 0;
  selectedUnitId = null;
  namedHeroQueue = [];
  heroKillFeed = [];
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
  units.forEach(u => { if (u.body) World.remove(world, u.body); });
  units.length = 0;

  for (const team of ['red', 'blue']) {
    const count = team === 'red' ? cfg.redCount : cfg.blueCount;
    const spacing = UNIT_R * 2.6;
    const cols = Math.max(2, Math.round(Math.sqrt(count * 2)));
    const rows = Math.ceil(count / cols);
    const formD = (rows - 1) * spacing;
    const PAD_X = Math.max(220, Math.round(WIDTH * 0.13));

    // Get saved survivors for this general's army
    const gen = team === cfg.attackerTeam ? pendingBattle.attackerGen : pendingBattle.defenderGen;
    const saved = gen ? (campaignSurvivors[gen.id] || []) : [];
    const survivorCount = Math.min(saved.length, count);

    // Swap leader to midCol slot
    const midCol = Math.floor(cols / 2);
    if (survivorCount > 0 && saved[0].wasLeader && midCol < survivorCount) {
      const tmp = saved[0]; saved[0] = saved[midCol]; saved[midCol] = tmp;
    } else if (survivorCount > 0 && saved[0].wasLeader && midCol >= survivorCount) {
      saved.splice(midCol, 0, saved.splice(0, 1)[0]);
    }

    for (let i = 0; i < count; i++) {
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

      // Restore survivor data
      if (i < survivorCount) {
        const s = saved[i];
        u.kills = s.kills;
        u.identity = s.identity;
        u.socialClass = s.socialClass;
        u.traits = s.traits;
        u._persistKills = s._persistKills;
        u._history = s._history;
        u._wasLeader = s.wasLeader;
        u._heroDmgMul = s._heroDmgMul || 0;
        if (u.identity) namedHeroQueue.push(u);
        // Re-apply hero HP buff for named survivors
        if (u._heroDmgMul) {
          u.health = Math.round(u.health * 1.15);
          u.maxHP = Math.round(u.maxHP * 1.15);
        }
        logHistory(u, 'Survived previous battle — marches again');
      }
      units.push(u);
    }
  }

  updateCentroids();
  for (const u of units) {
    const tc = teamCentroids[u.team];
    u.formationX = u.body.position.x - tc.x;
    u.formationY = u.body.position.y - tc.y;
  }

  // Assign leaders (skip for garrison side — they fight leaderless)
  for (const team of ['red', 'blue']) {
    if (cfg.garrisonTeam === team) continue; // garrison has no leader
    const teamUnits = units.filter(u => u.team === team);
    if (teamUnits.length === 0) continue;
    const cols = Math.max(2, Math.round(Math.sqrt(teamUnits.length * 2)));
    const midCol = Math.floor(cols / 2);
    // Prefer previously-promoted leader, then top kills
    const prevLeader = teamUnits.find(u => u._wasLeader);
    const leader = prevLeader || teamUnits.reduce((best, u) => (u.kills > best.kills ? u : best), teamUnits[0]);
    leader.isLeader = true;
    leader.health = Math.round(TUNE.unitHP * TUNE.leaderHpMul);
    leader.maxHP = leader.health;
    teamLeaders[team] = leader;

    // Name from campaign general
    const genName = team === 'red' ? cfg.redGeneralName : cfg.blueGeneralName;
    if (genName) {
      leader.identity = genName;
      if (!namedHeroQueue.includes(leader)) namedHeroQueue.push(leader);
    } else if (!leader.identity) {
      assignHeroName(leader);
    }
    logHistory(leader, `Leads the ${team} army at the Battle of ${pendingBattle.node.name}`);

    // Move leader to center-front if not already there
    const centerUnit = teamUnits[midCol];
    if (centerUnit && centerUnit !== leader) {
      const lx = leader.body.position.x, ly = leader.body.position.y;
      Body.setPosition(leader.body, { x: centerUnit.body.position.x, y: centerUnit.body.position.y });
      Body.setPosition(centerUnit.body, { x: lx, y: ly });
      const tmpFX = leader._formSlotX, tmpFY = leader._formSlotY;
      leader._formSlotX = centerUnit._formSlotX; leader._formSlotY = centerUnit._formSlotY;
      centerUnit._formSlotX = tmpFX; centerUnit._formSlotY = tmpFY;
    }
  }

  targetZoom = currentZoom = Math.min(window.innerWidth / WIDTH, window.innerHeight / HEIGHT) * 0.92;
  camX = WIDTH / 2 - window.innerWidth / 2 / currentZoom;
  camY = HEIGHT / 2 - window.innerHeight / 2 / currentZoom;
  refreshInfoPanel();
}

// ═══════════════════════════════════════════════════════════════════════════════
// BATTLE RESULT RESOLUTION
// ═══════════════════════════════════════════════════════════════════════════════
// Called when a campaign battle ends (player presses M or battle concludes).
// Determines the outcome: who survived, who died, territory changes,
// general succession, empire collapse, and cooldowns.
// ═══════════════════════════════════════════════════════════════════════════════
function resolveCampaignBattle() {
  if (!pendingBattle) return;
  const { attackerGen, defenderGen, node } = pendingBattle;
  const cfg = window._campaignBattle;

  // Collect surviving units from the battle for each team.
  // Saves their kills, identity, traits, etc. so they can be restored
  // in the next campaign battle (hero persistence system).
  // Fleeing non-leader units have a 50% chance of escaping (deserted).
  function collectSurvivors(battleTeam) {
    const alive = [];
    for (const u of units) {
      if (u.team !== battleTeam || !u.alive) continue;
      const isFleeing = u.state === 'FLEEING';
      if (isFleeing && !u.isLeader && Math.random() >= 0.5) continue;
      alive.push({
        kills: u.kills,
        identity: u.identity,
        socialClass: u.socialClass,
        traits: u.traits.slice(),
        _persistKills: (u._persistKills || 0) + u.kills,
        _history: u._history ? u._history.slice() : [],
        wasLeader: u.isLeader,
        _heroDmgMul: u._heroDmgMul || 0,
      });
    }
    alive.sort((a, b) => (b.wasLeader ? 1 : 0) - (a.wasLeader ? 1 : 0) || b.kills - a.kills);
    return alive;
  }

  const redSurvived = collectSurvivors('red');
  const blueSurvived = collectSurvivors('blue');

  const attackerSurvived = cfg.attackerTeam === 'red' ? redSurvived : blueSurvived;
  const defenderSurvived = cfg.attackerTeam === 'red' ? blueSurvived : redSurvived;
  const attackerAlive = attackerSurvived.length;
  const defenderAlive = defenderSurvived.length;

  // Check if each general's leader unit fell during battle
  // Use flags set in die() at the moment of death, before in-battle promotion replaces teamLeaders
  const attackerGeneralFell = cfg.attackerTeam === 'red' ? !!cfg._redGeneralFell : !!cfg._blueGeneralFell;
  const defenderGeneralFell = defenderGen
    ? (cfg.defenderTeam === 'red' ? !!cfg._redGeneralFell : !!cfg._blueGeneralFell)
    : false;

  // Collect named unit deaths for the event log
  // Resolve battle teams (red/blue) to campaign empire teams for correct colors
  const namedDead = heroKillFeed.filter(h => h.victimName).map(h => ({
    name: h.victimName,
    team: h.victimTeam === 'red' ? cfg.campaignTeamRed : cfg.campaignTeamBlue,
    wasLeader: h.wasLeader,
    killer: h.killerName,
  }));

  // Update general army sizes
  attackerGen.armySize = attackerAlive;
  if (defenderGen) defenderGen.armySize = defenderAlive;

  // Save survivors for next battle
  campaignSurvivors[attackerGen.id] = attackerSurvived;
  if (defenderGen) campaignSurvivors[defenderGen.id] = defenderSurvived;

  // ── General Succession ──
  // Called when the original general dies but some of their army survives.
  // Promotes the best surviving named hero as the new general, gives them
  // a new random command trait, and retreats them to the nearest friendly node.
  // If no one survived, the general's army is considered annihilated and
  // will respawn at the capital after CAMPAIGN.respawnDelay turns.
  function succeedGeneral(gen, survived) {
    const oldName = gen.name;
    addWorldLog(`<span class="wl-${gen.team}">☠ ${oldName}</span> fell in battle!`);

    if (survived.length > 0) {
      // Find best candidate: named hero with most kills, prefer non-leader survivors
      const candidates = survived.filter(s => !s.wasLeader && s.identity);
      const best = candidates.length > 0
        ? candidates.reduce((a, b) => b._persistKills > a._persistKills ? b : a)
        : survived.reduce((a, b) => b.kills > a.kills ? b : a);

      if (best.identity) {
        gen.name = best.identity;
      } else {
        // No named hero — pick a new name from the bank with numeral
        const bank = gen.team === 'red' ? NAME_BANK_RED : gen.team === 'green' ? NAME_BANK_GREEN : NAME_BANK_BLUE;
        const idx = _generalNameIndex[gen.team]++;
        gen.name = getNumberedName(bank[idx % bank.length], gen.team);
      }
      gen.state = 'ready';
      gen.commandTrait = pickGeneralCommandTrait(gen.team);
      gen._battleCooldown = 2; // successor needs time to reorganize
      // Mark the promoted survivor as the new leader
      best.wasLeader = true;
      best.identity = gen.name;
      // Retreat successor to nearest friendly node
      const retreatId = findRetreatNode(gen);
      if (retreatId) {
        gen.currentNode = retreatId;
        gen.roadInfo = null;
        addWorldLog(`<span class="wl-${gen.team}">★ ${gen.name}</span> takes command and falls back to ${getNode(retreatId).name} to regroup! <span style="color:#667">(${GENERAL_COMMAND_TRAITS[gen.commandTrait].desc})</span>`);
      } else {
        addWorldLog(`<span class="wl-${gen.team}">★ ${gen.name}</span> takes command of the ${empireAdj(gen.team)} army! <span style="color:#667">(${GENERAL_COMMAND_TRAITS[gen.commandTrait].desc})</span>`);
      }
    } else {
      // Entire army wiped — need a completely new general at capital after delay
      gen.state = 'dead';
      gen.respawnTimer = CAMPAIGN.respawnDelay;
      gen.currentNode = null;
      gen.roadInfo = null;
      addWorldLog(`<span class="wl-${gen.team}">★ ${oldName}</span> — army annihilated!`);
    }
  }

  // ── Death Handler ──
  // Routes to the appropriate death outcome:
  //   - General fell + army survives → promote a successor (succeedGeneral)
  //   - Army wiped (0 survivors) → general dies, starts respawn timer
  function handleGeneralDeath(gen, survived, generalFell) {
    if (generalFell) {
      // General's leader unit died in battle → succession
      succeedGeneral(gen, survived);
    } else if (survived.length === 0) {
      // Army entirely wiped but general unit survived — treat as annihilated
      const oldName = gen.name;
      gen.state = 'dead';
      gen.respawnTimer = CAMPAIGN.respawnDelay;
      gen.currentNode = null;
      gen.roadInfo = null;
      addWorldLog(`<span class="wl-${gen.team}">☠ ${oldName}</span> — army annihilated!`);
    }
    // If !generalFell && survived.length > 0: general lives, army retreats via retreatGeneral()
  }

  // ── Retreat Helper ──
  // Moves a defeated general to the nearest friendly node. Called when
  // the losing side's general survives but lost the battle.
  function retreatGeneral(gen, survivorCount) {
    const retreatNodeId = findRetreatNode(gen);
    if (retreatNodeId) {
      gen.currentNode = retreatNodeId;
      gen.roadInfo = null;
      addWorldLog(`<span class="wl-${gen.team}">${gen.name}</span> retreats to ${getNode(retreatNodeId).name} with ${survivorCount} soldiers.`);
    }
  }

  const attackerWon = winner === cfg.attackerTeam.toUpperCase();

  // Log notable named unit deaths before the outcome so the battle reads
  // as: battle declared -> fallen heroes -> victor -> succession/retreat.
  for (const d of namedDead) {
    if (d.wasLeader) continue; // general death already logged below
    const killStr = d.killer ? ` slain by ${d.killer}` : '';
    addWorldLog(`<span class="wl-${d.team}">† ${d.name}</span>${killStr} at the Battle of ${node.name}`);
  }

  if (attackerWon) {
    // Attacker won the field
    if (node.id !== '_road') { node.owner = attackerGen.team; node.garrison = 0; }
    addWorldLog(`<span class="wl-${attackerGen.team}">${attackerGen.name}</span> wins the <span class="wl-battle">Battle of ${node.name}</span>! ${attackerAlive} survive.`);

    // Attacker general
    if (attackerGeneralFell || attackerAlive === 0) {
      handleGeneralDeath(attackerGen, attackerSurvived, attackerGeneralFell);
    }

    // Defender
    if (defenderGen) {
      if (defenderGeneralFell || defenderAlive === 0) {
        handleGeneralDeath(defenderGen, defenderSurvived, defenderGeneralFell);
      } else {
        retreatGeneral(defenderGen, defenderAlive);
      }
    }
  } else {
    // Defender won the field
    addWorldLog(`Defenders hold <span class="wl-battle">${node.name}</span>! <span class="wl-${attackerGen.team}">${attackerGen.name}</span> repelled.`);
    if (!defenderGen) node.garrison = defenderAlive;

    // Defender general
    if (defenderGen) {
      if (defenderGeneralFell || defenderAlive === 0) {
        handleGeneralDeath(defenderGen, defenderSurvived, defenderGeneralFell);
      }
    }

    // Attacker
    if (attackerGeneralFell || attackerAlive === 0) {
      handleGeneralDeath(attackerGen, attackerSurvived, attackerGeneralFell);
    } else {
      retreatGeneral(attackerGen, attackerAlive);
    }
  }

  // ── Capital Capture → Empire Collapse ──
  // If a capital was just captured, the entire empire falls
  if (node.type === 'capital' && attackerWon) {
    const fallenTeam = node.id.startsWith('red') ? 'red' : node.id.startsWith('green') ? 'green' : 'blue';
    const conqueror = attackerGen.team;
    fallenEmpires.add(fallenTeam);
    addWorldLog(`<span class="wl-${conqueror}">⚔ THE ${empireAdj(fallenTeam).toUpperCase()} EMPIRE HAS FALLEN!</span> ${node.name} is taken — all territories surrender.`);
    // Flip all nodes owned by the fallen empire
    for (const n of mapNodes) {
      if (n.owner === fallenTeam) {
        n.owner = conqueror;
        n.garrison = 0;
      }
    }
    // Conqueror gains +2 general slots from captured capital
    empireGeneralSlots[conqueror] = (empireGeneralSlots[conqueror] || 2) + 2;
    addWorldLog(`<span class="wl-${conqueror}">⚜ ${empireAdj(conqueror)} empire</span> gains 2 additional general slots (now ${empireGeneralSlots[conqueror]})`);
    // Any surviving general of the fallen team defects — can't move this turn
    for (const gen of campaignGenerals) {
      if (gen.team === fallenTeam && gen.state !== 'dead') {
        const oldName = gen.name;
        gen.team = conqueror;
        gen.hasMoved = true;
        gen._battleCooldown = 1;
        addWorldLog(`<span class="wl-${conqueror}">⚜ ${oldName}</span> pledges allegiance to the ${empireAdj(conqueror)} empire! Their army joins the conqueror.`);
      }
    }
  }

  // Cooldowns
  if (attackerGen.state !== 'dead') {
    attackerGen._battleCooldown = 1;
    attackerGen.hasMoved = true;
  }
  if (defenderGen && defenderGen.state !== 'dead') {
    defenderGen._battleCooldown = 1;
    defenderGen.hasMoved = true;
  }

  // Split combined army back to secondary general after battle
  if (defenderGen && defenderGen._combinedAlly) {
    const ally = defenderGen._combinedAlly;
    const origPrimary = defenderGen._originalArmySize || 0;
    const origSecondary = ally._originalArmySize || 0;
    const origTotal = origPrimary + origSecondary;
    const survivors = defenderGen.armySize;
    if (defenderGen.state !== 'dead' && survivors > 0 && origTotal > 0) {
      const primaryShare = Math.round(survivors * (origPrimary / origTotal));
      const secondaryShare = survivors - primaryShare;
      defenderGen.armySize = Math.max(1, primaryShare);
      ally.armySize = Math.max(0, secondaryShare);
      if (ally.armySize <= 0) {
        ally.state = 'dead';
        ally.respawnTimer = CAMPAIGN.respawnDelay;
        ally.currentNode = null;
        ally.roadInfo = null;
      } else {
        ally._battleCooldown = 1;
        ally.hasMoved = true;
      }
    } else if (defenderGen.state === 'dead') {
      // Primary died — give leftovers to secondary
      ally.armySize = Math.max(0, survivors);
      if (ally.armySize <= 0) {
        ally.state = 'dead';
        ally.respawnTimer = CAMPAIGN.respawnDelay;
        ally.currentNode = null;
        ally.roadInfo = null;
      }
    }
    delete defenderGen._combinedAlly;
    delete defenderGen._originalArmySize;
    delete ally._originalArmySize;
  }

  pendingBattle = null;
  window._campaignBattle = null;
  rebuildEmpirePlans();
  refreshEventLog();

  // Dequeue this battle and check for more
  battleQueue.shift();
  returnToMapFromBattle();
  if (battleQueue.length > 0) queueNextBattleLaunch();
}

// Finds the best node for a general to retreat to after a lost battle.
// BFS retreat: find the nearest friendly city or capital for the general.
// Relentless generals can also retreat to a village if it's closer than any city.
// Fallback: the team's capital even if captured.
function findRetreatNode(gen) {
  // If on a road, retreat to the 'from' node (where they came from)
  if (gen.roadInfo) {
    const fromId = gen.roadInfo.fromNode;
    gen.roadInfo = null;
    return fromId;
  }
  const startId = gen.currentNode;
  if (!startId) {
    const ownedCap = mapNodes.find(n => n.type === 'capital' && n.owner === gen.team);
    if (ownedCap) return ownedCap.id;
    const anyOwned = mapNodes.find(n => n.owner === gen.team);
    return anyOwned ? anyOwned.id : null;
  }

  const isRelentless = gen.commandTrait === 'relentless';

  // BFS from current node to find nearest qualifying retreat target
  const visited = new Set([startId]);
  const queue = [{ id: startId, firstStep: null }];
  let bestVillage = null; // only used for relentless fallback

  let bestTown = null; // nearest friendly town — used if no city/capital found

  while (queue.length > 0) {
    const cur = queue.shift();
    const neighbors = getNeighbors(cur.id);
    for (const nId of neighbors) {
      if (visited.has(nId)) continue;
      visited.add(nId);
      const firstStep = cur.firstStep || nId;
      const n = getNode(nId);
      if (n.owner !== gen.team) {
        queue.push({ id: nId, firstStep });
        continue;
      }
      // Friendly node — check type
      if (n.type === 'capital' || n.type === 'city') {
        return firstStep; // BFS guarantees nearest
      }
      if (n.type === 'town' && !bestTown) bestTown = firstStep;
      if (n.type === 'village' && !bestVillage) bestVillage = firstStep;
      queue.push({ id: nId, firstStep });
    }
  }

  // Fallbacks in order: town → village (relentless) → any owned node
  if (bestTown) return bestTown;
  if (bestVillage) return bestVillage;

  // Last resort: find any owned node on the map
  const anyOwned = mapNodes.find(n => n.owner === gen.team && n.id !== startId);
  if (anyOwned) return anyOwned.id;

  // Truly no owned territory — stay put
  return startId;
}

// ═══════════════════════════════════════════════════════════════════════════════
// TURN ADVANCEMENT (NEXT MONTH)
// ═══════════════════════════════════════════════════════════════════════════════
// The core turn loop. Each call to advanceTurn() represents one month passing.
// Order of operations:
//   0. Refuse to advance while unresolved battles are queued
//   1. Start the month, reset per-turn flags, decrement cooldowns
//   2. Respawn dead generals / passive recruitment at friendly nodes
//   3. Garrison recovery for owned settlements
//   4. Advance marching generals (already on roads) by one dot
//   5. AI movement decisions for stationary generals
//   6. Check win condition (domination threshold)
//   7. Launch any queued battles after monthly state is finalized
// ═══════════════════════════════════════════════════════════════════════════════
function advanceTurn() {
  if (pendingBattle || battleQueue.length > 0) {
    if (!pendingBattle && battleQueue.length > 0) launchNextBattle();
    return;
  }

  _campaignTurnInProgress = true;
  CAMPAIGN.turn++;
  _eventLogExpanded = false;
  updateMapTurnLabel();
  addWorldLog(`<span style="color:#556">— Month ${CAMPAIGN.turn} begins —</span>`);

  try {
    for (const gen of campaignGenerals) {
      gen.hasMoved = false;
      if (gen._battleCooldown > 0) gen._battleCooldown--;
    }

    for (const team of ['red', 'blue', 'green']) {
      if (fallenEmpires.has(team)) continue;
      const maxSlots = empireGeneralSlots[team] || 2;
      const teamGens = campaignGenerals.filter(g => g.team === team);
      if (teamGens.length < maxSlots) {
        const spawnCap = mapNodes.find(n => n.type === 'capital' && n.owner === team);
        if (spawnCap) {
          const newIdx = teamGens.length;
          const bank = team === 'red' ? NAME_BANK_RED : team === 'green' ? NAME_BANK_GREEN : NAME_BANK_BLUE;
          const idx = _generalNameIndex[team]++;
          const newName = getNumberedName(bank[idx % bank.length], team);
          const newGen = {
            id: `gen_${team}_${newIdx}`,
            name: newName, team,
            currentNode: null, roadInfo: null,
            armySize: 0, state: 'dead',
            respawnTimer: CAMPAIGN.respawnDelay,
            targetNode: null, moveQueue: [],
            kills: 0, traits: ['brave'],
            commandTrait: pickGeneralCommandTrait(team),
            hasMoved: false, _battleCooldown: 0,
          };
          campaignGenerals.push(newGen);
          campaignSurvivors[newGen.id] = [];
        }
      }
    }

    for (const gen of campaignGenerals) {
      if (gen.state === 'dead') {
        if (fallenEmpires.has(gen.team)) continue;
        const aliveCount = campaignGenerals.filter(g => g.team === gen.team && g.state !== 'dead').length;
        const maxSlots = empireGeneralSlots[gen.team] || 2;
        if (aliveCount >= maxSlots) continue;
        const spawnCap = mapNodes.find(n => n.type === 'capital' && n.owner === gen.team);
        if (!spawnCap) continue;
        gen.respawnTimer--;
        if (gen.respawnTimer <= 0) {
          const bank = gen.team === 'red' ? NAME_BANK_RED : gen.team === 'green' ? NAME_BANK_GREEN : NAME_BANK_BLUE;
          const idx = _generalNameIndex[gen.team]++;
          const newName = getNumberedName(bank[idx % bank.length], gen.team);
          gen.name = newName;
          gen.state = 'ready';
          gen.currentNode = spawnCap.id;
          gen.roadInfo = null;
          gen.armySize = 100;
          gen.commandTrait = pickGeneralCommandTrait(gen.team);
          gen.traits = ['brave'];
          campaignSurvivors[gen.id] = [];
          addWorldLog(`<span class="wl-${gen.team}">★ ${newName}</span> rises as new ${empireAdj(gen.team)} general at ${spawnCap.name}! <span style="color:#667">(${GENERAL_COMMAND_TRAITS[gen.commandTrait].desc})</span>`);
        }
        continue;
      }

      gen.state = 'ready';
      if (fallenEmpires.has(gen.team)) continue;
      if (gen.currentNode) {
        const node = getNode(gen.currentNode);
        if (node && node.type !== 'wilderness' && node.owner === gen.team) {
          const maxArmy = CAMPAIGN.maxArmySize;
          if (gen.armySize < maxArmy) {
            const heal = node.type === 'capital' ? 30 : node.type === 'city' ? 20 : node.type === 'town' ? 15 : 10;
            const prev = gen.armySize;
            gen.armySize = Math.min(maxArmy, gen.armySize + heal);
            if (gen.armySize > prev) {
              addWorldLog(`<span class="wl-${gen.team}">${gen.name}</span> recruits ${gen.armySize - prev} soldiers at ${node.name} (${gen.armySize})`);
            }
          }
        }
      }
    }

    for (const node of mapNodes) {
      if (node.owner === 'neutral') continue;
      if (node.type === 'capital' && node.garrison < CAMPAIGN.garrisonCapital) {
        node.garrison = Math.min(CAMPAIGN.garrisonCapital, node.garrison + 15);
      } else if (node.type === 'city' && node.garrison < CAMPAIGN.garrisonCity) {
        node.garrison = Math.min(CAMPAIGN.garrisonCity, node.garrison + 10);
      } else if (node.type === 'town' && node.garrison < CAMPAIGN.garrisonTown) {
        node.garrison = Math.min(CAMPAIGN.garrisonTown, node.garrison + 7);
      } else if (node.type === 'village' && node.garrison < CAMPAIGN.garrisonVillage) {
        node.garrison = Math.min(CAMPAIGN.garrisonVillage, node.garrison + 5);
      }
    }

    rebuildEmpirePlans();

    for (const gen of campaignGenerals) {
      if (gen.state === 'dead') continue;
      if (battleQueue.some(b => b.attackerGen === gen || b.defenderGen === gen)) continue;
      if (gen.roadInfo) advanceGeneralOnRoad(gen);
    }

    for (const gen of campaignGenerals) {
      if (gen.state === 'dead' || gen.roadInfo) continue;
      if (fallenEmpires.has(gen.team)) continue;
      if (battleQueue.some(b => b.attackerGen === gen || b.defenderGen === gen)) continue;
      aiMoveGeneral(gen);
    }

    const redNodes = mapNodes.filter(n => n.owner === 'red').length;
    const blueNodes = mapNodes.filter(n => n.owner === 'blue').length;
    const totalNodes = mapNodes.length;
    const domThresh = Math.floor(totalNodes * 0.75);
    const greenNodes = mapNodes.filter(n => n.owner === 'green').length;
    if (redNodes >= domThresh) addWorldLog(`<span class="wl-red">RED DOMINATES!</span> Red controls ${redNodes}/${totalNodes} territories.`);
    if (blueNodes >= domThresh) addWorldLog(`<span class="wl-blue">BLUE DOMINATES!</span> Blue controls ${blueNodes}/${totalNodes} territories.`);
    if (greenNodes >= domThresh) addWorldLog(`<span class="wl-green">GREEN DOMINATES!</span> Green controls ${greenNodes}/${totalNodes} territories.`);
  } finally {
    _campaignTurnInProgress = false;
  }

  renderMap();
  if (!pendingBattle && battleQueue.length > 0) launchNextBattle();
}

// ═══════════════════════════════════════════════════════════════════════════════
// STRATEGIC AI (both teams)
// ═══════════════════════════════════════════════════════════════════════════════
// AI decision-making for general movement on the campaign map.
// Each general evaluates their situation each turn and decides whether to:
//   - Stay and rebuild (low army at friendly base)
//   - Hold position (cautious/disciplined with nearby enemies)
//   - Retreat (threatened by stronger enemy)
//   - Attack a nearby target (scored by value, risk, and trait)
//   - March toward distant frontier (BFS pathfinding)
//
// Command traits heavily influence behavior:
//   cautious    → holds at friendly bases if enemy within 5 hops
//   disciplined → fortifies if enemy within 3 hops
//   aggressive  → rarely retreats, bonus for attacking
//   reckless    → never retreats, always attacks
//   relentless  → hunts enemy generals aggressively
// ═══════════════════════════════════════════════════════════════════════════════

// BFS pathfinding: find the nearest non-friendly node and return the first
// step toward it. Used as a fallback when no adjacent target is worth attacking.
// Returns { targetId, firstStep, target } or null if all nodes are friendly.
function bfsFrontierPath(startNodeId, team) {
  const visited = new Set([startNodeId]);
  const queue = [{ id: startNodeId, firstStep: null }];
  while (queue.length > 0) {
    const cur = queue.shift();
    const neighbors = getNeighbors(cur.id);
    for (const nId of neighbors) {
      if (visited.has(nId)) continue;
      visited.add(nId);
      const firstStep = cur.firstStep || nId; // remember which neighbor we left through
      const n = getNode(nId);
      if (n.owner !== team) {
        return { targetId: nId, firstStep, target: n };
      }
      queue.push({ id: nId, firstStep });
    }
  }
  return null; // all nodes are ours
}

// BFS: find the hop distance between two nodes. Returns Infinity if unreachable.
function bfsDistance(fromId, toId) {
  if (fromId === toId) return 0;
  const visited = new Set([fromId]);
  const queue = [{ id: fromId, hops: 0 }];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const nId of getNeighbors(cur.id)) {
      if (nId === toId) return cur.hops + 1;
      if (visited.has(nId)) continue;
      visited.add(nId);
      queue.push({ id: nId, hops: cur.hops + 1 });
    }
  }
  return Infinity;
}

// BFS: find the nearest enemy general within maxHops of a starting node.
// Returns { gen, hops } where gen is the enemy general object and hops is
// how many nodes away they are. Returns null if no enemy is within range.
// Used by cautious/disciplined AI to detect nearby threats before moving.
function bfsNearestEnemy(startNodeId, team, maxHops) {
  const visited = new Set([startNodeId]);
  const queue = [{ id: startNodeId, hops: 0 }];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur.hops >= maxHops) continue;
    for (const nId of getNeighbors(cur.id)) {
      if (visited.has(nId)) continue;
      visited.add(nId);
      const eg = getGeneralAt(nId);
      if (eg && eg.team !== team) return { gen: eg, hops: cur.hops + 1 };
      queue.push({ id: nId, hops: cur.hops + 1 });
    }
  }
  return null;
}

function bfsFirstStepToward(startNodeId, targetNodeId) {
  if (!startNodeId || !targetNodeId || startNodeId === targetNodeId) return null;
  const visited = new Set([startNodeId]);
  const queue = [{ id: startNodeId, firstStep: null }];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const nId of getNeighbors(cur.id)) {
      if (visited.has(nId)) continue;
      visited.add(nId);
      const firstStep = cur.firstStep || nId;
      if (nId === targetNodeId) return firstStep;
      queue.push({ id: nId, firstStep });
    }
  }
  return null;
}

function selectEmpireObjectiveForGeneral(gen, plan) {
  if (!plan || !plan.objectives || plan.objectives.length === 0) return null;
  let best = null;
  let bestScore = -Infinity;
  for (const objective of plan.objectives) {
    const dist = bfsDistance(gen.currentNode, objective.targetNodeId);
    if (!Number.isFinite(dist)) continue;
    let score = objective.priority * 12 - dist * 2;
    if (objective.kind === 'rally') score += gen.armySize < 110 ? 9 : -4;
    if (objective.kind === 'defend') score += gen.armySize > 80 ? 5 : 0;
    if (objective.kind === 'seize') score += gen.armySize > 115 ? 5 : -2;
    if (objective.kind === 'intercept') score += gen.armySize > 90 ? 4 : 0;
    if (score > bestScore) {
      bestScore = score;
      best = objective;
    }
  }
  return best;
}

// Main AI decision function for a single general. Called once per turn.
// Evaluates the general's situation and decides the best action.
//
// Decision priority (evaluated top to bottom, first match wins):
//   1. Skip if dead, on road, already moved, or on battle cooldown
//   2. Stay to rebuild if army is weak and at a friendly base
//   3. Hold position if cautious/disciplined and enemy detected nearby (BFS)
//   4. Retreat if a stronger enemy threatens nearby (trait-dependent threshold)
//   5. Attack the best-scoring adjacent enemy target
//   6. March toward nearest frontier via BFS pathfinding
//   7. Hold position if all territory is secured
function aiMoveGeneral(gen) {
  // ── Early exits: can't act this turn ──
  if (!gen || gen.state === 'dead') return;  // Dead generals don't move
  if (gen.roadInfo) return;                   // Already marching on a road
  if (!gen.currentNode) return;               // No valid position (shouldn't happen)
  if (gen.hasMoved) return;                   // Already acted this turn
  if (gen._battleCooldown > 0) return;        // Resting after a battle

  // Initialize position history (to avoid endless loops)
  if (!gen._lastVisited) gen._lastVisited = {};
  if (!gen._lastVisitedTurn) gen._lastVisitedTurn = {};

  const node = getNode(gen.currentNode);
  // Default to 'aggressive' if no trait assigned (shouldn't happen but safe)
  const trait = gen.commandTrait || 'aggressive';
  const empirePlan = CAMPAIGN.empirePlans ? CAMPAIGN.empirePlans[gen.team] : null;
  const planObjective = selectEmpireObjectiveForGeneral(gen, empirePlan);

  // Recruitment: stay if army is weak AND at a friendly recruitment node
  const atFriendlyBase = node && node.owner === gen.team && node.type !== 'wilderness';
  const rebuildThresh = (trait === 'cautious' || trait === 'defensive') ? 120 : (trait === 'disciplined' || trait === 'patient') ? 100 : (trait === 'reckless' || trait === 'bloodthirsty_cmd') ? 50 : 80;
  if (gen.armySize < rebuildThresh && atFriendlyBase) {
    addWorldLog(`<span class="wl-${gen.team}">${gen.name}</span> rests at ${node.name} to rebuild (${gen.armySize})`);
    return;
  }
  
  // PRIORITY: Check if capital is under serious threat — defend home first
  const capitalId = gen.team + '_capital';
  const capitalNode = getNode(capitalId);
  if (capitalNode && capitalNode.owner === gen.team && gen.currentNode !== capitalId) {
    const capitalThreat = bfsNearestEnemy(capitalId, gen.team, 2);
    if (capitalThreat && gen.armySize > capitalThreat.gen.armySize * 0.8) {
      // Strong enough to defend — path toward capital
      const distToCap = bfsDistance(gen.currentNode, capitalId);
      if (distToCap <= 4 && distToCap > 0) {
        const tempNeighbors = getNeighbors(gen.currentNode);
        let bestStep = null, bestDist = Infinity;
        for (const nId of tempNeighbors) {
          const d = bfsDistance(nId, capitalId);
          if (d < bestDist) { bestDist = d; bestStep = nId; }
        }
        if (bestStep && !gen._lastVisitedTurn[bestStep]) {
          moveGeneral(gen, bestStep);
          addWorldLog(`<span class="wl-${gen.team}">${gen.name}</span> rushes to defend ${capitalNode.name}!`);
          gen._lastVisitedTurn[bestStep] = CAMPAIGN.turn;
          return;
        }
      }
    }
  }

  const neighbors = getNeighbors(gen.currentNode);

  // ── Trait: cautious/disciplined — stay at friendly base if enemy nearby ──
  // But NOT if we massively outnumber them — holding when 2:1+ is wasteful.
  const nearestEnemy = bfsNearestEnemy(gen.currentNode, gen.team, 5);
  if (trait === 'cautious' && atFriendlyBase && nearestEnemy && nearestEnemy.hops <= 5) {
    const ourRatio = gen.armySize / Math.max(1, nearestEnemy.gen.armySize);
    if (ourRatio < 2.0) {
      addWorldLog(`<span class="wl-${gen.team}">🧠 ${gen.name}</span> holds ${node.name} — ${nearestEnemy.gen.name} detected nearby <span style="color:#667">(cautious)</span>`);
      return;
    }
  }
  if ((trait === 'disciplined' || trait === 'defensive' || trait === 'patient') && atFriendlyBase && nearestEnemy && nearestEnemy.hops <= 3) {
    const ourRatio = gen.armySize / Math.max(1, nearestEnemy.gen.armySize);
    if (ourRatio < 2.0) {
      addWorldLog(`<span class="wl-${gen.team}">🧠 ${gen.name}</span> fortifies ${node.name} — enemy within ${nearestEnemy.hops} <span style="color:#667">(${trait})</span>`);
      return;
    }
  }

  // ── Capital defense: rush home if enemy threatens our capital ──
  // But only if the enemy is actually closer to our capital than we are,
  // and we don't massively outnumber them (3:1 or better → attack instead).
  if (capitalNode && capitalNode.owner === gen.team) {
    const capitalThreat = bfsNearestEnemy(capitalId, gen.team, 2);
    if (capitalThreat && gen.currentNode !== capitalId) {
      // BFS: how far are WE from our capital?
      const myDistToCap = bfsDistance(gen.currentNode, capitalId);
      const enemyDistToCap = capitalThreat.hops; // already from BFS starting at capital
      // Only rush if enemy is closer or same distance, and we don't massively outnumber
      const outnumberRatio = gen.armySize / Math.max(1, capitalThreat.gen.armySize);
      if (enemyDistToCap <= myDistToCap && outnumberRatio < 3) {
        // BFS toward capital
        const capNeighbors = getNeighbors(gen.currentNode);
        if (capNeighbors.includes(capitalId)) {
          addWorldLog(`<span class="wl-${gen.team}">🧠 ${gen.name}</span> rushes to defend ${capitalNode.name}! <span style="color:#667">(${capitalThreat.gen.name} threatens)</span>`);
          moveGeneral(gen, capitalId);
          return;
        }
        const visited = new Set([gen.currentNode]);
        const queue = [{ id: gen.currentNode, firstStep: null }];
        let stepTowardCap = null;
        while (queue.length > 0 && !stepTowardCap) {
          const cur = queue.shift();
          for (const nId of getNeighbors(cur.id)) {
            if (visited.has(nId)) continue;
            visited.add(nId);
            const fs = cur.firstStep || nId;
            if (nId === capitalId) { stepTowardCap = fs; break; }
            queue.push({ id: nId, firstStep: fs });
          }
        }
        if (stepTowardCap) {
          addWorldLog(`<span class="wl-${gen.team}">🧠 ${gen.name}</span> marches to defend ${capitalNode.name}! <span style="color:#667">(${capitalThreat.gen.name} threatens)</span>`);
          moveGeneral(gen, stepTowardCap);
          return;
        }
      }
    }
  }

  // ── Threat check: sense nearby enemy generals ──
  let biggestThreat = null;
  // Cautious generals sense threats further; reckless/aggressive barely notice
  const threatSensitivity = (trait === 'cautious' || trait === 'defensive') ? 1.2
    : (trait === 'disciplined' || trait === 'patient') ? 1.3
    : (trait === 'reckless' || trait === 'bloodthirsty_cmd') ? 2.5
    : (trait === 'aggressive' || trait === 'brutal') ? 1.8
    : 1.5;
  for (const nId of neighbors) {
    const enemyGen = getGeneralAt(nId);
    if (enemyGen && enemyGen.team !== gen.team) {
      const ratio = enemyGen.armySize / Math.max(1, gen.armySize);
      if (ratio > threatSensitivity && (!biggestThreat || ratio > biggestThreat.ratio)) {
        biggestThreat = { gen: enemyGen, ratio, nodeId: nId };
      }
    }
    for (const n2Id of getNeighbors(nId)) {
      if (n2Id === gen.currentNode) continue;
      const eg2 = getGeneralAt(n2Id);
      if (eg2 && eg2.team !== gen.team) {
        const ratio = eg2.armySize / Math.max(1, gen.armySize);
        if (ratio > threatSensitivity * 1.3 && (!biggestThreat || ratio > biggestThreat.ratio)) {
          biggestThreat = { gen: eg2, ratio, nodeId: n2Id };
        }
      }
    }
  }

  // If threatened, retreat toward safest friendly node (away from threat)
  // Reckless generals never retreat; aggressive rarely retreat
  const willRetreat = (trait === 'reckless' || trait === 'bloodthirsty_cmd') ? false
    : (trait === 'aggressive' || trait === 'brutal') ? (biggestThreat && biggestThreat.ratio > 2.5)
    : (trait === 'relentless' || trait === 'flanking') ? (biggestThreat && biggestThreat.ratio > 2.0)
    : !!biggestThreat;
  if (willRetreat && !atFriendlyBase) {
    let bestRetreat = null;
    let bestDist = -1;
    for (const nId of neighbors) {
      const n = getNode(nId);
      if (n.owner === gen.team) {
        const threatNeighbors = getNeighbors(biggestThreat.nodeId);
        const distFromThreat = threatNeighbors.includes(nId) ? 0 : 1;
        const safetyBonus = (n.type === 'capital' ? 4 : n.type === 'city' ? 3 : n.type === 'town' ? 2.5 : n.type === 'village' ? 2 : 1);
        const score = distFromThreat + safetyBonus;
        if (score > bestDist) { bestDist = score; bestRetreat = nId; }
      }
    }
    if (bestRetreat) {
      const retreatNode = getNode(bestRetreat);
      const reason = `retreating from ${biggestThreat.gen.name} (${biggestThreat.gen.armySize} vs ${gen.armySize})`;
      console.log(`%c🧠 ${gen.name} AI:`, `color:${(TEAM_COLORS[gen.team] || TEAM_COLORS.red).light};font-weight:bold`, reason);
      addWorldLog(`<span class="wl-${gen.team}">🧠 ${gen.name}</span> falls back to ${retreatNode.name} <span style="color:#667">(${reason})</span>`);
      moveGeneral(gen, bestRetreat);
      return;
    }
  }

  // Score each immediate neighbor
  let scored = [];
  const planDistNow = planObjective ? bfsDistance(gen.currentNode, planObjective.targetNodeId) : Infinity;
  for (const nId of neighbors) {
    const n = getNode(nId);
    const enemyGen = getEnemyGeneralAt(nId, gen.team);
    // Sum all enemy generals' armies at this node
    const allEnemyGens = campaignGenerals.filter(g => g.currentNode === nId && g.state !== 'dead' && g.team !== gen.team);
    const totalEnemyArmy = allEnemyGens.reduce((s, g) => s + g.armySize, 0);
    let score = 0;
    let reason = '';
    
    // Penalty if this node was visited in the last 2 turns (prevent ping-ponging between same nodes)
    const visitedTurnsAgo = gen._lastVisitedTurn[nId] ? CAMPAIGN.turn - gen._lastVisitedTurn[nId] : Infinity;
    if (visitedTurnsAgo <= 2) {
      score -= 8;
      reason = `recently visited(-8)`;
    }

    if (n.owner !== gen.team) {
      // ── Offensive target ──
      const typeVal = n.type === 'capital' ? 5 : n.type === 'city' ? 4 : n.type === 'town' ? 3 : n.type === 'village' ? 2 : 1;
      score += typeVal;
      reason = `${n.type}(+${typeVal})`;

      if (enemyGen) {
        const ratio = gen.armySize / Math.max(1, totalEnemyArmy);
        if (ratio > 1.3) { score += 4; reason += `, outnumber ${enemyGen.name}${allEnemyGens.length > 1 ? '+allies' : ''}(+4)`; }
        else if (ratio > 0.8) { score += 1; reason += `, even vs ${enemyGen.name}(+1)`; }
        else { score -= 5; reason += `, ${enemyGen.name}${allEnemyGens.length > 1 ? '+allies' : ''} too strong(-5)`; }
      } else if (n.garrison > 0) {
        const gR = gen.armySize / Math.max(1, n.garrison);
        if (gR > 2) { score += 3; reason += `, weak garrison(+3)`; }
        else if (gR > 1) { score += 1; reason += `, garrison beatable(+1)`; }
        else { score -= 3; reason += `, garrison risky(-3)`; }
      } else {
        score += 3; reason += `, undefended(+3)`;
      }
      if (n.owner === 'neutral') { score += 1; reason += `, neutral(+1)`; }
    }

    // ── Command trait scoring modifiers ──
    if (trait === 'aggressive' || trait === 'reckless' || trait === 'brutal' || trait === 'bloodthirsty_cmd') {
      if (enemyGen) { score += 3; reason += `, wants a fight(+3)`; }
      if (n.owner !== gen.team) { score += 2; reason += `, ${trait}(+2)`; }
    }
    if (trait === 'relentless' && enemyGen && gen.armySize > enemyGen.armySize * 0.6) {
      score += 5; reason += `, hunting ${enemyGen.name}(+5)`;
    }
    if (trait === 'flanking' && enemyGen && gen.armySize > enemyGen.armySize * 0.8) {
      score += 3; reason += `, flanking ${enemyGen.name}(+3)`;
    }
    if ((trait === 'cautious' || trait === 'defensive') && enemyGen) {
      const ratio = gen.armySize / Math.max(1, enemyGen.armySize);
      if (ratio < 1.5) { score -= 4; reason += `, not confident(-4)`; }
    }
    if ((trait === 'disciplined' || trait === 'patient' || trait === 'tactical') && n.owner === gen.team && !enemyGen) {
      score -= 2; reason += `, avoids idle shuffling(-2)`;
    }
    if (trait === 'inspiring_cmd' && enemyGen) {
      // Inspiring commanders push forward when army is above 60%
      if (gen.armySize > 180) { score += 2; reason += `, inspiring push(+2)`; }
    }

    if (planObjective && Number.isFinite(planDistNow)) {
      const planDistNext = bfsDistance(nId, planObjective.targetNodeId);
      if (nId === planObjective.targetNodeId) {
        const bonus = planObjective.kind === 'defend' ? 10 : planObjective.kind === 'rally' ? 8 : 12;
        score += bonus; reason += `, plan target(+${bonus})`;
      } else if (Number.isFinite(planDistNext) && planDistNext < planDistNow) {
        const bonus = planObjective.kind === 'defend' ? 7 : planObjective.kind === 'rally' ? 5 : 6;
        score += bonus; reason += `, on plan(+${bonus})`;
      } else if (Number.isFinite(planDistNext) && planDistNext > planDistNow) {
        score -= 3; reason += `, off plan(-3)`;
      }
    }

    // Dedup: big penalty if an allied general is already targeting this node (unless capital)
    if (n.type !== 'capital') {
      const allyTargeting = campaignGenerals.some(g =>
        g !== gen && g.team === gen.team && g.state !== 'dead' &&
        ((g.roadInfo && g.roadInfo.toNode === nId) || g.currentNode === nId)
      );
      if (allyTargeting) { score -= 6; reason += `, ally already targeting(-6)`; }
    }

    if (score > 0) scored.push({ id: nId, score, reason, name: n.name });
  }

  scored.sort((a, b) => b.score - a.score);

  // If we have an offensive target, take it
  if (scored.length > 0 && scored[0].score > 0) {
    const choice = scored[0];
    const top3 = scored.slice(0, 3).map(s => `${s.name}(+${s.score}: ${s.reason})`).join(' | ');
    console.log(`%c🧠 ${gen.name} AI:`, `color:${(TEAM_COLORS[gen.team] || TEAM_COLORS.red).light};font-weight:bold`, top3);
    moveGeneral(gen, choice.id);
    gen._lastVisitedTurn[choice.id] = CAMPAIGN.turn;  // Track this move to prevent loops
    return;
  }

  if (planObjective) {
    const step = bfsFirstStepToward(gen.currentNode, planObjective.targetNodeId);
    if (step && (!gen._lastVisitedTurn[step] || (CAMPAIGN.turn - gen._lastVisitedTurn[step]) > 1)) {
      moveGeneral(gen, step);
      gen._lastVisitedTurn[step] = CAMPAIGN.turn;
      return;
    }
  }

  // ── No adjacent enemy/neutral — BFS toward nearest frontier ──
  const frontier = bfsFrontierPath(gen.currentNode, gen.team);
  if (frontier) {
    const stepNode = getNode(frontier.firstStep);
    const reason = `marching toward ${frontier.target.name} via ${stepNode.name}`;
    console.log(`%c🧠 ${gen.name} AI:`, `color:${(TEAM_COLORS[gen.team] || TEAM_COLORS.red).light};font-weight:bold`, reason);
    moveGeneral(gen, frontier.firstStep);
    gen._lastVisitedTurn[frontier.firstStep] = CAMPAIGN.turn;  // Track this move
    return;
  }

  // Truly no targets — we own everything
  addWorldLog(`<span class="wl-${gen.team}">${gen.name}</span> holds position at ${node.name} — all territory secured`);
}

// ═══════════════════════════════════════════════════════════════════════════════
// BUTTON WIRING & AUTO-TURN
// ═══════════════════════════════════════════════════════════════════════════════

// "Campaign" button on main menu → start a new campaign
document.getElementById('btnCampaign')?.addEventListener('click', () => {
  initCampaign();   // Reset all campaign state
  hideMainMenu();   // Hide the main menu
  showMapView();    // Show the campaign map
});

// "Next Month" button → advance the campaign by one turn
document.getElementById('btnNextMonth')?.addEventListener('click', () => {
  if (gameMode === 'map') advanceTurn();
});

// ── Auto-Turn System ──
// When enabled, automatically calls advanceTurn() every 2 seconds.
// Pauses automatically when a battle is triggered (gameMode leaves 'map')
// or when the player returns to the main menu.
let _autoTurnInterval = null;       // setInterval handle (null when not running)
const AUTO_TURN_MS = 2000;          // Milliseconds between auto-advances

// Start auto-advancing turns. Updates the button to show it's active.
function startAutoTurn() {
  if (_autoTurnInterval) return; // Already running
  const btn = document.getElementById('btnAutoTurn');
  if (btn) btn.classList.add('active');     // Highlight the button green
  if (btn) btn.textContent = 'AUTO ▶';     // Show play icon
  _autoTurnInterval = setInterval(() => {
    if (gameMode !== 'map') {
      stopAutoTurn(); // Auto-pause if a battle starts or we leave the map
      return;
    }
    // Pause if battle popup is showing (waiting for player choice)
    const bp = document.getElementById('battlePopup');
    if (bp && bp.style.display === 'flex') return;
    if (battleQueue.length > 0) return; // battles pending
    advanceTurn(); // Advance one month
  }, AUTO_TURN_MS);
}

// Stop auto-advancing turns. Clears the interval and resets the button.
function stopAutoTurn() {
  if (_autoTurnInterval) {
    clearInterval(_autoTurnInterval);
    _autoTurnInterval = null;
  }
  const btn = document.getElementById('btnAutoTurn');
  if (btn) btn.classList.remove('active');  // Remove green highlight
  if (btn) btn.textContent = 'AUTO';        // Reset label
}

// "Auto" button → toggle auto-turn on/off
document.getElementById('btnAutoTurn')?.addEventListener('click', () => {
  if (_autoTurnInterval) stopAutoTurn(); // Currently running → stop
  else startAutoTurn();                   // Currently stopped → start
});

// "Main Menu" button → stop auto-turn and return to main menu
document.getElementById('btnMapMenu')?.addEventListener('click', () => {
  if (gameMode === 'map') {
    stopAutoTurn(); // Always stop auto-turn when leaving the map
    hideMapView();
    document.getElementById('worldLog').classList.remove('active');
    document.getElementById('battleCanvas').style.display = 'block';
    const wlToggle = document.getElementById('toggleWorldLog');
    if (wlToggle) wlToggle.style.display = 'none';
    const hpToggle = document.getElementById('toggleHeroPanel');
    if (hpToggle) hpToggle.style.display = 'none';
    const hp = document.getElementById('heroPanel');
    if (hp) hp.classList.remove('active');
    gameMode = 'menu';
    showMainMenu();
  }
});
