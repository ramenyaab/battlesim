const fs = require('fs');
const path = require('path');
const vm = require('vm');

const EMPIRES = ['red', 'blue', 'green'];
const EMPIRE_NAMES = { red: 'Roman', blue: 'Germanic', green: 'Persian' };
const CAMPAIGN_CFG = {
  maxArmySize: 300,
  respawnDelay: 3,
  garrisonCapital: 100,
  garrisonCity: 60,
  garrisonTown: 40,
  garrisonVillage: 30,
};
const EMPIRE_CMD_WEIGHTS = {
  red: { disciplined: 4, defensive: 3, tactical: 3, cautious: 2, patient: 2, inspiring_cmd: 2, aggressive: 1, brutal: 1 },
  blue: { aggressive: 4, reckless: 3, bloodthirsty_cmd: 3, brutal: 2, relentless: 2, flanking: 1, inspiring_cmd: 1 },
  green: { tactical: 4, flanking: 3, patient: 3, cautious: 2, inspiring_cmd: 2, disciplined: 1, aggressive: 1 },
};
const GENERAL_TRAIT_POOL = ['aggressive', 'cautious', 'relentless', 'disciplined', 'reckless', 'tactical', 'inspiring_cmd', 'bloodthirsty_cmd', 'defensive', 'flanking', 'patient', 'brutal'];
const TRAIT_BONUS = {
  aggressive: 1.15, reckless: 1.2, relentless: 1.1, disciplined: 1.05, cautious: 0.95,
  brutal: 1.18, bloodthirsty_cmd: 1.22, flanking: 1.12, tactical: 1.08,
  defensive: 0.92, patient: 1.0, inspiring_cmd: 1.1,
};
const STARTING_GENERALS = {
  red: ['Marcus', 'Titus'],
  blue: ['Arminius', 'Wulfric'],
  green: ['Cyrus', 'Darius'],
};

function parseArgs(argv) {
  const out = { runs: 500, maxTurns: 120, json: false, seed: 1337 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--runs') out.runs = Number(argv[++i] || out.runs);
    else if (arg === '--max-turns') out.maxTurns = Number(argv[++i] || out.maxTurns);
    else if (arg === '--seed') out.seed = Number(argv[++i] || out.seed);
    else if (arg === '--json') out.json = true;
  }
  return out;
}

function extractLiteral(source, name) {
  const match = source.match(new RegExp(`const ${name} = ([\\s\\S]*?\\n\\]);`));
  if (!match) throw new Error(`Could not extract ${name}`);
  return vm.runInNewContext(match[1]);
}

function loadCampaignData() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'campaign.js'), 'utf8');
  return {
    MAP_NODES: extractLiteral(src, 'MAP_NODES'),
    MAP_CONNECTIONS: extractLiteral(src, 'MAP_CONNECTIONS'),
  };
}

class RNG {
  constructor(seed) { this.state = seed >>> 0; }
  next() {
    this.state = (1664525 * this.state + 1013904223) >>> 0;
    return this.state / 0x100000000;
  }
  int(max) { return Math.floor(this.next() * max); }
}

function strategicNodeValue(node) {
  if (node.type === 'capital') return 10;
  if (node.type === 'city') return 7;
  if (node.type === 'town') return 5;
  if (node.type === 'village') return 3;
  return 1;
}

function pushStat(map, key, value = 1) { map[key] = (map[key] || 0) + value; }

class CampaignSim {
  constructor(data, seed, maxTurns) {
    this.data = data;
    this.rng = new RNG(seed);
    this.maxTurns = maxTurns;
    this.mapNodes = data.MAP_NODES.map(n => ({ ...n }));
    this.mapConnections = data.MAP_CONNECTIONS.map(c => [...c]);
    this.roadDots = this.mapConnections.map(([aId, bId]) => {
      const a = this.getNode(aId), b = this.getNode(bId);
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      return { from: aId, to: bId, dots: Math.max(1, Math.min(5, Math.round(dist / 0.10))) };
    });
    this.turn = 1;
    this.fallenEmpires = new Set();
    this.empireGeneralSlots = { red: 2, blue: 2, green: 2 };
    this.generalNameIndex = { red: 2, blue: 2, green: 2 };
    this.battleQueue = [];
    this.plans = {};
    this.generals = [];
    this.metrics = this.createMetrics();
    this.initGenerals();
    this.rebuildEmpirePlans();
  }

  createMetrics() {
    return {
      winner: null,
      outcome: null,
      turns: 0,
      battles: 0,
      battleTypes: {},
      attackWins: { red: 0, blue: 0, green: 0 },
      defenseHolds: { red: 0, blue: 0, green: 0, garrison: 0 },
      garrisonSupport: { battles: 0, troops: 0 },
      firstCapitalCaptureTurn: null,
      capitalFalls: {},
      captures: { red: 0, blue: 0, green: 0 },
      retreats: { red: 0, blue: 0, green: 0 },
      deaths: { red: 0, blue: 0, green: 0 },
      respawns: { red: 0, blue: 0, green: 0 },
      oscillations: { red: 0, blue: 0, green: 0 },
      planKinds: { red: {}, blue: {}, green: {} },
      nodeBattleCounts: {},
      nodeCaptureCounts: {},
      traitBattles: {},
      nodeOwnershipTurns: { red: 0, blue: 0, green: 0 },
      monthsWithCapitalThreat: { red: 0, blue: 0, green: 0 },
    };
  }

  initGenerals() {
    for (const team of EMPIRES) {
      const capitalId = `${team}_capital`;
      STARTING_GENERALS[team].forEach((name, idx) => {
        this.generals.push({
          id: `gen_${team}_${idx}`,
          name,
          team,
          currentNode: capitalId,
          roadInfo: null,
          armySize: 80,
          state: 'ready',
          respawnTimer: 0,
          hasMoved: false,
          _battleCooldown: 0,
          _lastVisitedTurn: {},
          commandTrait: this.pickGeneralCommandTrait(team),
        });
      });
    }
  }

  pickGeneralCommandTrait(team) {
    const weights = EMPIRE_CMD_WEIGHTS[team];
    const weighted = GENERAL_TRAIT_POOL.map(key => ({ key, w: weights[key] || 1 }));
    const total = weighted.reduce((s, e) => s + e.w, 0);
    let r = this.rng.next() * total;
    for (const e of weighted) {
      r -= e.w;
      if (r <= 0) return e.key;
    }
    return weighted[weighted.length - 1].key;
  }

  getNode(id) { return this.mapNodes.find(n => n.id === id); }
  neighbors(nodeId) {
    const out = [];
    for (const [a, b] of this.mapConnections) {
      if (a === nodeId) out.push(b);
      else if (b === nodeId) out.push(a);
    }
    return out;
  }
  livingGeneralsForTeam(team) { return this.generals.filter(g => g.team === team && g.state !== 'dead'); }
  generalAnchorNode(gen) { return gen.currentNode || (gen.roadInfo ? (gen.roadInfo.toNode || gen.roadInfo.fromNode) : null); }

  bfsDistance(fromId, toId) {
    if (fromId === toId) return 0;
    const visited = new Set([fromId]);
    const queue = [{ id: fromId, hops: 0 }];
    while (queue.length) {
      const cur = queue.shift();
      for (const next of this.neighbors(cur.id)) {
        if (next === toId) return cur.hops + 1;
        if (visited.has(next)) continue;
        visited.add(next);
        queue.push({ id: next, hops: cur.hops + 1 });
      }
    }
    return Infinity;
  }

  bfsFirstStepToward(fromId, toId) {
    if (!fromId || !toId || fromId === toId) return null;
    const visited = new Set([fromId]);
    const queue = [{ id: fromId, first: null }];
    while (queue.length) {
      const cur = queue.shift();
      for (const next of this.neighbors(cur.id)) {
        if (visited.has(next)) continue;
        visited.add(next);
        const first = cur.first || next;
        if (next === toId) return first;
        queue.push({ id: next, first });
      }
    }
    return null;
  }

  findConnectionIndex(a, b) {
    return this.mapConnections.findIndex(([x, y]) => (x === a && y === b) || (x === b && y === a));
  }

  measureEnemyPressure(team, nodeId, maxHops = 4) {
    let total = 0;
    let closest = Infinity;
    for (const enemy of this.generals) {
      if (enemy.state === 'dead' || enemy.team === team) continue;
      const enemyNode = this.generalAnchorNode(enemy);
      if (!enemyNode) continue;
      const dist = this.bfsDistance(enemyNode, nodeId);
      if (dist > maxHops) continue;
      total += Math.max(1, (maxHops + 1) - dist) * enemy.armySize;
      closest = Math.min(closest, dist);
    }
    return { total, closest };
  }

  findOwnedFrontiers(team) {
    return this.mapNodes.filter(n => n.owner === team && this.neighbors(n.id).some(id => this.getNode(id).owner !== team));
  }

  chooseRallyNode(team) {
    const frontiers = this.findOwnedFrontiers(team);
    const owned = this.mapNodes.filter(n => n.owner === team && n.type !== 'wilderness');
    let best = null;
    let bestScore = -Infinity;
    for (const node of owned) {
      const frontierDist = frontiers.reduce((acc, frontier) => Math.min(acc, this.bfsDistance(node.id, frontier.id)), Infinity);
      const score = strategicNodeValue(node) * 12 - (Number.isFinite(frontierDist) ? frontierDist * 3 : 12);
      if (score > bestScore) { bestScore = score; best = node; }
    }
    return best;
  }

  chooseAttackTarget(team) {
    const anchors = this.livingGeneralsForTeam(team).map(g => this.generalAnchorNode(g)).filter(Boolean);
    let best = null;
    let bestScore = -Infinity;
    for (const node of this.mapNodes) {
      if (node.owner === team) continue;
      const dist = anchors.reduce((acc, anchor) => Math.min(acc, this.bfsDistance(anchor, node.id)), Infinity);
      if (!Number.isFinite(dist)) continue;
      const pressure = this.measureEnemyPressure(team, node.id, 2).total / 40;
      const score = strategicNodeValue(node) * 14 + (node.owner === 'neutral' ? 4 : 0) - dist * 4 - node.garrison / 18 - pressure;
      if (score > bestScore) { bestScore = score; best = node; }
    }
    return best;
  }

  chooseInterceptTarget(team) {
    let best = null;
    let bestScore = -Infinity;
    for (const enemy of this.generals) {
      if (enemy.state === 'dead' || enemy.team === team) continue;
      const enemyNode = this.generalAnchorNode(enemy);
      if (!enemyNode) continue;
      const pressure = this.mapNodes.filter(n => n.owner === team).reduce((acc, n) => {
        const dist = this.bfsDistance(enemyNode, n.id);
        return (!Number.isFinite(dist) || dist > 3) ? acc : acc + Math.max(1, 4 - dist) * strategicNodeValue(n);
      }, 0);
      const score = pressure * 8 + enemy.armySize / 8;
      if (score > bestScore) { bestScore = score; best = { enemy, node: this.getNode(enemyNode) }; }
    }
    return best;
  }

  rebuildEmpirePlans() {
    this.plans = {};
    for (const team of EMPIRES) {
      if (this.fallenEmpires.has(team)) {
        this.plans[team] = { headline: 'Empire shattered', objectives: [] };
        continue;
      }
      const capital = this.getNode(`${team}_capital`);
      const avgArmy = this.livingGeneralsForTeam(team).reduce((s, g) => s + g.armySize, 0) / Math.max(1, this.livingGeneralsForTeam(team).length);
      const capitalPressure = this.measureEnemyPressure(team, capital.id, 4);
      if (capitalPressure.total > 220) this.metrics.monthsWithCapitalThreat[team]++;
      const frontier = this.findOwnedFrontiers(team).reduce((best, node) => {
        const pressure = this.measureEnemyPressure(team, node.id, 3);
        const score = pressure.total + strategicNodeValue(node) * 20;
        return score > (best?.score || -Infinity) ? { node, pressure, score } : best;
      }, null);
      const intercept = this.chooseInterceptTarget(team);
      const attack = this.chooseAttackTarget(team);
      const rally = this.chooseRallyNode(team);
      const objectives = [];
      if (capitalPressure.total > 220) objectives.push({ kind: 'defend', priority: 3, targetNodeId: capital.id, summary: `Defend ${capital.name}` });
      else if (frontier && frontier.pressure.total > 160) objectives.push({ kind: 'defend', priority: 3, targetNodeId: frontier.node.id, summary: `Screen ${frontier.node.name}` });
      if (intercept && !objectives.some(o => o.targetNodeId === intercept.node.id)) objectives.push({ kind: 'intercept', priority: 2, targetNodeId: intercept.node.id, summary: `Shadow ${intercept.enemy.name}` });
      if (attack && !objectives.some(o => o.targetNodeId === attack.id)) objectives.push({ kind: 'seize', priority: 2, targetNodeId: attack.id, summary: `${attack.owner === 'neutral' ? 'Claim' : 'Seize'} ${attack.name}` });
      if (rally && (avgArmy < 120 || objectives.length === 0)) objectives.push({ kind: 'rally', priority: objectives.length === 0 ? 3 : 1, targetNodeId: rally.id, summary: `Rally at ${rally.name}` });
      this.plans[team] = { headline: objectives.slice(0, 3).map(o => o.summary).join(' · ') || 'Hold the realm', objectives: objectives.slice(0, 3) };
      for (const obj of this.plans[team].objectives) pushStat(this.metrics.planKinds[team], obj.kind);
    }
  }

  selectObjectiveForGeneral(gen) {
    const plan = this.plans[gen.team];
    if (!plan || !plan.objectives.length) return null;
    let best = null, bestScore = -Infinity;
    for (const obj of plan.objectives) {
      const dist = this.bfsDistance(gen.currentNode, obj.targetNodeId);
      if (!Number.isFinite(dist)) continue;
      let score = obj.priority * 12 - dist * 2;
      if (obj.kind === 'rally') score += gen.armySize < 110 ? 9 : -4;
      if (obj.kind === 'defend') score += gen.armySize > 80 ? 5 : 0;
      if (obj.kind === 'seize') score += gen.armySize > 115 ? 5 : -2;
      if (obj.kind === 'intercept') score += gen.armySize > 90 ? 4 : 0;
      if (score > bestScore) { bestScore = score; best = obj; }
    }
    return best;
  }

  queueBattle(attackerGen, defenderGen, node, battleType) {
    this.battleQueue.push({ attackerGen, defenderGen, node: { ...node }, battleType });
  }

  moveGeneral(gen, targetNodeId) {
    const connIdx = this.findConnectionIndex(gen.currentNode, targetNodeId);
    if (connIdx < 0) return false;
    const rd = this.roadDots[connIdx];
    const forward = rd.from === gen.currentNode;
    const startDot = forward ? 0 : rd.dots - 1;
    if (gen._lastVisitedTurn[targetNodeId] && (this.turn - gen._lastVisitedTurn[targetNodeId]) <= 2) this.metrics.oscillations[gen.team]++;
    gen.roadInfo = { connIdx, dotIdx: startDot, fromNode: gen.currentNode, toNode: targetNodeId };
    gen.currentNode = null;
    gen.hasMoved = true;
    this.checkRoadEncounter(gen);
    return true;
  }

  checkRoadEncounter(gen) {
    if (!gen.roadInfo) return;
    for (const other of this.generals) {
      if (other === gen || other.state === 'dead' || other.team === gen.team || !other.roadInfo) continue;
      if (other.roadInfo.connIdx !== gen.roadInfo.connIdx) continue;
      const sameDot = other.roadInfo.dotIdx === gen.roadInfo.dotIdx;
      const prevGen = gen._prevDotIdx !== undefined ? gen._prevDotIdx : gen.roadInfo.dotIdx;
      const prevOther = other._prevDotIdx !== undefined ? other._prevDotIdx : other.roadInfo.dotIdx;
      const swapped = (prevGen < prevOther && gen.roadInfo.dotIdx > other.roadInfo.dotIdx) || (prevGen > prevOther && gen.roadInfo.dotIdx < other.roadInfo.dotIdx);
      if (sameDot || swapped) {
        this.queueBattle(gen, other, { id: '_road', name: 'the open road', type: 'field', owner: 'neutral', garrison: 0 }, 'road');
        return;
      }
    }
  }

  handleArrivalAtNode(gen, destNode) {
    const enemyGens = this.generals.filter(g => g.currentNode === destNode.id && g.team !== gen.team && g.state !== 'dead');
    if (enemyGens.length > 0) {
      const primary = enemyGens[0];
      const secondary = enemyGens[1] || null;
      if (secondary) {
        primary._combinedAlly = secondary;
        primary._originalArmySize = primary.armySize;
        secondary._originalArmySize = secondary.armySize;
        secondary.hasMoved = true;
        primary.armySize = Math.min(CAMPAIGN_CFG.maxArmySize, primary.armySize + secondary.armySize);
      }
      if (destNode.owner === primary.team && destNode.garrison > 0 && primary.armySize < CAMPAIGN_CFG.maxArmySize) {
        const support = Math.min(Math.max(0, destNode.garrison - 5), CAMPAIGN_CFG.maxArmySize - primary.armySize);
        if (support > 0) {
          primary.armySize += support;
          destNode.garrison -= support;
          this.metrics.garrisonSupport.battles++;
          this.metrics.garrisonSupport.troops += support;
        }
      }
      this.queueBattle(gen, primary, destNode, 'general');
      return;
    }
    if (destNode.owner !== gen.team && destNode.owner !== 'neutral' && destNode.garrison > 0) {
      this.queueBattle(gen, null, destNode, 'garrison');
      return;
    }
    if (destNode.owner === gen.team && destNode.garrison > 0 && gen.armySize < CAMPAIGN_CFG.maxArmySize) {
      const absorb = Math.min(Math.max(0, destNode.garrison - 5), CAMPAIGN_CFG.maxArmySize - gen.armySize);
      if (absorb > 0) { gen.armySize += absorb; destNode.garrison -= absorb; }
    }
    if (destNode.owner !== gen.team) {
      destNode.owner = gen.team;
      pushStat(this.metrics.captures, gen.team);
      pushStat(this.metrics.nodeCaptureCounts, destNode.name);
    }
  }

  chooseRetreatNode(gen) {
    const startId = this.generalAnchorNode(gen);
    if (!startId) return null;
    const visited = new Set([startId]);
    const queue = [{ id: startId, hops: 0 }];
    while (queue.length) {
      const cur = queue.shift();
      const node = this.getNode(cur.id);
      if (cur.id !== startId && node.owner === gen.team && node.type !== 'wilderness') return cur.id;
      for (const next of this.neighbors(cur.id)) {
        if (visited.has(next)) continue;
        visited.add(next);
        queue.push({ id: next, hops: cur.hops + 1 });
      }
    }
    return null;
  }

  respawnOrRecruit() {
    for (const gen of this.generals) {
      gen.hasMoved = false;
      if (gen._battleCooldown > 0) gen._battleCooldown--;
    }
    for (const team of EMPIRES) {
      if (this.fallenEmpires.has(team)) continue;
      const maxSlots = this.empireGeneralSlots[team] || 2;
      const teamGens = this.generals.filter(g => g.team === team);
      while (teamGens.length < maxSlots) {
        const idx = teamGens.length;
        const capitalId = `${team}_capital`;
        const gen = { id: `gen_${team}_${idx}`, name: `${EMPIRE_NAMES[team]} ${this.generalNameIndex[team]++}`, team, currentNode: null, roadInfo: null, armySize: 0, state: 'dead', respawnTimer: CAMPAIGN_CFG.respawnDelay, hasMoved: false, _battleCooldown: 0, _lastVisitedTurn: {}, commandTrait: this.pickGeneralCommandTrait(team) };
        this.generals.push(gen);
        teamGens.push(gen);
      }
    }
    for (const gen of this.generals) {
      if (gen.state === 'dead') {
        if (this.fallenEmpires.has(gen.team)) continue;
        const aliveCount = this.generals.filter(g => g.team === gen.team && g.state !== 'dead').length;
        if (aliveCount >= (this.empireGeneralSlots[gen.team] || 2)) continue;
        const capital = this.getNode(`${gen.team}_capital`);
        if (!capital || capital.owner !== gen.team) continue;
        gen.respawnTimer--;
        if (gen.respawnTimer <= 0) {
          gen.name = `${EMPIRE_NAMES[gen.team]} ${this.generalNameIndex[gen.team]++}`;
          gen.state = 'ready';
          gen.currentNode = capital.id;
          gen.armySize = 100;
          gen.commandTrait = this.pickGeneralCommandTrait(gen.team);
          pushStat(this.metrics.respawns, gen.team);
        }
        continue;
      }
      if (this.fallenEmpires.has(gen.team) || !gen.currentNode) continue;
      const node = this.getNode(gen.currentNode);
      if (node && node.owner === gen.team && node.type !== 'wilderness') {
        const heal = node.type === 'capital' ? 30 : node.type === 'city' ? 20 : node.type === 'town' ? 15 : 10;
        gen.armySize = Math.min(CAMPAIGN_CFG.maxArmySize, gen.armySize + heal);
      }
    }
    for (const node of this.mapNodes) {
      if (node.owner === 'neutral') continue;
      if (node.type === 'capital') node.garrison = Math.min(CAMPAIGN_CFG.garrisonCapital, node.garrison + 15);
      else if (node.type === 'city') node.garrison = Math.min(CAMPAIGN_CFG.garrisonCity, node.garrison + 10);
      else if (node.type === 'town') node.garrison = Math.min(CAMPAIGN_CFG.garrisonTown, node.garrison + 7);
      else if (node.type === 'village') node.garrison = Math.min(CAMPAIGN_CFG.garrisonVillage, node.garrison + 5);
    }
  }

  advanceRoads() {
    for (const gen of this.generals) {
      if (gen.state === 'dead' || !gen.roadInfo) continue;
      if (this.battleQueue.some(b => b.attackerGen === gen || b.defenderGen === gen)) continue;
      gen.hasMoved = true;
      const ri = gen.roadInfo;
      const rd = this.roadDots[ri.connIdx];
      const forward = ri.fromNode === rd.from;
      gen._prevDotIdx = ri.dotIdx;
      const nextDot = forward ? ri.dotIdx + 1 : ri.dotIdx - 1;
      if ((forward && nextDot >= rd.dots) || (!forward && nextDot < 0)) {
        const dest = this.getNode(ri.toNode);
        gen.currentNode = ri.toNode;
        gen.roadInfo = null;
        this.handleArrivalAtNode(gen, dest);
      } else {
        ri.dotIdx = nextDot;
        this.checkRoadEncounter(gen);
      }
    }
  }

  aiMoveGeneral(gen) {
    if (gen.state === 'dead' || gen.roadInfo || !gen.currentNode || gen.hasMoved || gen._battleCooldown > 0) return;
    const node = this.getNode(gen.currentNode);
    const trait = gen.commandTrait || 'aggressive';
    const atFriendlyBase = node.owner === gen.team && node.type !== 'wilderness';
    const rebuildThresh = (trait === 'cautious' || trait === 'defensive') ? 120 : (trait === 'disciplined' || trait === 'patient') ? 100 : (trait === 'reckless' || trait === 'bloodthirsty_cmd') ? 50 : 80;
    if (gen.armySize < rebuildThresh && atFriendlyBase) return;

    const objective = this.selectObjectiveForGeneral(gen);
    const neighbors = this.neighbors(gen.currentNode);
    const currentPlanDist = objective ? this.bfsDistance(gen.currentNode, objective.targetNodeId) : Infinity;
    let best = null, bestScore = -Infinity;
    for (const nId of neighbors) {
      const n = this.getNode(nId);
      const enemyGens = this.generals.filter(g => g.currentNode === nId && g.state !== 'dead' && g.team !== gen.team);
      const enemyArmy = enemyGens.reduce((s, g) => s + g.armySize, 0);
      let score = 0;
      if (gen._lastVisitedTurn[nId] && (this.turn - gen._lastVisitedTurn[nId]) <= 2) score -= 8;
      if (n.owner !== gen.team) {
        score += strategicNodeValue(n) + (n.owner === 'neutral' ? 1 : 0);
        if (enemyArmy > 0) {
          const ratio = gen.armySize / Math.max(1, enemyArmy);
          score += ratio > 1.3 ? 4 : ratio > 0.8 ? 1 : -5;
        } else if (n.garrison > 0) {
          const ratio = gen.armySize / Math.max(1, n.garrison);
          score += ratio > 2 ? 3 : ratio > 1 ? 1 : -3;
        } else score += 3;
      }
      if ((trait === 'aggressive' || trait === 'reckless' || trait === 'brutal' || trait === 'bloodthirsty_cmd') && n.owner !== gen.team) score += 2;
      if ((trait === 'disciplined' || trait === 'patient' || trait === 'tactical') && n.owner === gen.team && enemyArmy === 0) score -= 2;
      if (objective && Number.isFinite(currentPlanDist)) {
        const nextDist = this.bfsDistance(nId, objective.targetNodeId);
        if (nId === objective.targetNodeId) score += objective.kind === 'defend' ? 10 : objective.kind === 'rally' ? 8 : 12;
        else if (Number.isFinite(nextDist) && nextDist < currentPlanDist) score += objective.kind === 'defend' ? 7 : objective.kind === 'rally' ? 5 : 6;
        else if (Number.isFinite(nextDist) && nextDist > currentPlanDist) score -= 3;
      }
      if (score > bestScore) { bestScore = score; best = nId; }
    }
    if (best && bestScore > 0) {
      this.moveGeneral(gen, best);
      gen._lastVisitedTurn[best] = this.turn;
      return;
    }
    if (objective) {
      const step = this.bfsFirstStepToward(gen.currentNode, objective.targetNodeId);
      if (step) {
        this.moveGeneral(gen, step);
        gen._lastVisitedTurn[step] = this.turn;
      }
    }
  }

  splitCombinedArmy(defenderGen) {
    if (!defenderGen || !defenderGen._combinedAlly) return;
    const ally = defenderGen._combinedAlly;
    const total = (defenderGen._originalArmySize || 0) + (ally._originalArmySize || 0);
    const survivors = defenderGen.armySize;
    if (defenderGen.state !== 'dead' && survivors > 0 && total > 0) {
      const primaryShare = Math.round(survivors * ((defenderGen._originalArmySize || 0) / total));
      defenderGen.armySize = Math.max(1, primaryShare);
      ally.armySize = Math.max(0, survivors - primaryShare);
      if (ally.armySize <= 0) {
        ally.state = 'dead';
        ally.respawnTimer = CAMPAIGN_CFG.respawnDelay;
        ally.currentNode = null;
        ally.roadInfo = null;
      } else {
        ally._battleCooldown = 1;
        ally.hasMoved = true;
      }
    }
    delete defenderGen._combinedAlly;
    delete defenderGen._originalArmySize;
    delete ally._originalArmySize;
  }

  resolveBattle(battle) {
    const { attackerGen, defenderGen, node, battleType } = battle;
    pushStat(this.metrics.battleTypes, battleType);
    pushStat(this.metrics.nodeBattleCounts, node.name);
    this.metrics.battles++;
    const atkSize = attackerGen.armySize;
    const defSize = defenderGen ? defenderGen.armySize : node.garrison;
    let atkPow = atkSize * (TRAIT_BONUS[attackerGen.commandTrait] || 1);
    let defPow = defSize * (defenderGen ? (TRAIT_BONUS[defenderGen.commandTrait] || 1) : 0.85);
    if (node.type === 'capital' || node.type === 'city') defPow *= 1.15;
    else if (node.type === 'town') defPow *= 1.08;
    atkPow *= 0.85 + this.rng.next() * 0.3;
    defPow *= 0.85 + this.rng.next() * 0.3;
    const attackerWon = atkPow >= defPow;
    const winPow = attackerWon ? atkPow : defPow;
    const losePow = attackerWon ? defPow : atkPow;
    const casualtyRatio = losePow / (winPow + losePow);
    const winSurvPct = Math.max(0.2, 1 - casualtyRatio * 0.7);
    const loseSurvPct = Math.max(0, 0.3 - (winPow / (losePow + 1)) * 0.15);
    const attackerSurv = attackerWon ? Math.round(atkSize * winSurvPct) : Math.round(atkSize * loseSurvPct);
    const defenderSurv = attackerWon ? Math.round(defSize * loseSurvPct) : Math.round(defSize * winSurvPct);
    const atkGenFell = attackerSurv === 0 || this.rng.next() < 0.2;
    const defGenFell = defenderGen && (defenderSurv === 0 || this.rng.next() < 0.2);

    pushStat(this.metrics.traitBattles, attackerGen.commandTrait);
    if (attackerWon) pushStat(this.metrics.traitBattles, `${attackerGen.commandTrait}:wins`);
    if (defenderGen) {
      pushStat(this.metrics.traitBattles, defenderGen.commandTrait);
      if (!attackerWon) pushStat(this.metrics.traitBattles, `${defenderGen.commandTrait}:wins`);
    }

    attackerGen.armySize = attackerSurv;
    if (defenderGen) defenderGen.armySize = defenderSurv;

    if (attackerWon) pushStat(this.metrics.attackWins, attackerGen.team);
    else pushStat(this.metrics.defenseHolds, defenderGen ? defenderGen.team : 'garrison');

    const handleDeath = (gen, fell) => {
      if (!gen) return;
      if (fell || gen.armySize <= 0) {
        pushStat(this.metrics.deaths, gen.team);
        if (gen.armySize > 0) {
          gen.commandTrait = this.pickGeneralCommandTrait(gen.team);
          gen._battleCooldown = 2;
        } else {
          gen.state = 'dead';
          gen.respawnTimer = CAMPAIGN_CFG.respawnDelay;
          gen.currentNode = null;
          gen.roadInfo = null;
        }
      }
    };

    const retreatGeneral = gen => {
      if (!gen || gen.state === 'dead' || gen.armySize <= 0) return;
      const retreat = this.chooseRetreatNode(gen);
      if (retreat) {
        gen.currentNode = retreat;
        gen.roadInfo = null;
        pushStat(this.metrics.retreats, gen.team);
      }
    };

    if (attackerWon) {
      if (node.id !== '_road') {
        const realNode = this.getNode(node.id);
        realNode.owner = attackerGen.team;
        realNode.garrison = 0;
        pushStat(this.metrics.captures, attackerGen.team);
        pushStat(this.metrics.nodeCaptureCounts, realNode.name);
      }
      handleDeath(attackerGen, atkGenFell);
      if (defenderGen) {
        handleDeath(defenderGen, defGenFell);
        if (defenderGen.state !== 'dead' && defenderGen.armySize > 0) retreatGeneral(defenderGen);
      } else if (node.id !== '_road') {
        this.getNode(node.id).garrison = 0;
      }
    } else {
      if (!defenderGen && node.id !== '_road') this.getNode(node.id).garrison = defenderSurv;
      if (defenderGen) handleDeath(defenderGen, defGenFell);
      handleDeath(attackerGen, atkGenFell);
      if (attackerGen.state !== 'dead' && attackerGen.armySize > 0) retreatGeneral(attackerGen);
    }

    if (node.type === 'capital' && attackerWon && node.id !== '_road') {
      const fallenTeam = node.id.startsWith('red') ? 'red' : node.id.startsWith('green') ? 'green' : 'blue';
      if (!this.fallenEmpires.has(fallenTeam)) {
        this.fallenEmpires.add(fallenTeam);
        pushStat(this.metrics.capitalFalls, fallenTeam);
        if (this.metrics.firstCapitalCaptureTurn == null) this.metrics.firstCapitalCaptureTurn = this.turn;
        for (const n of this.mapNodes) {
          if (n.owner === fallenTeam) { n.owner = attackerGen.team; n.garrison = 0; }
        }
        this.empireGeneralSlots[attackerGen.team] = (this.empireGeneralSlots[attackerGen.team] || 2) + 2;
        for (const g of this.generals) {
          if (g.team === fallenTeam && g.state !== 'dead') {
            g.team = attackerGen.team;
            g.hasMoved = true;
            g._battleCooldown = 1;
          }
        }
      }
    }

    if (attackerGen.state !== 'dead') { attackerGen._battleCooldown = 1; attackerGen.hasMoved = true; }
    if (defenderGen && defenderGen.state !== 'dead') { defenderGen._battleCooldown = 1; defenderGen.hasMoved = true; }
    this.splitCombinedArmy(defenderGen);
  }

  resolveQueuedBattles() {
    while (this.battleQueue.length) {
      const battle = this.battleQueue.shift();
      this.resolveBattle(battle);
    }
    this.rebuildEmpirePlans();
  }

  scoreOwnershipTurns() {
    for (const team of EMPIRES) {
      this.metrics.nodeOwnershipTurns[team] += this.mapNodes.filter(n => n.owner === team).length;
    }
  }

  runTurn() {
    this.turn++;
    this.respawnOrRecruit();
    this.rebuildEmpirePlans();
    this.advanceRoads();
    for (const gen of this.generals) {
      if (gen.state === 'dead' || gen.roadInfo || this.fallenEmpires.has(gen.team)) continue;
      if (this.battleQueue.some(b => b.attackerGen === gen || b.defenderGen === gen)) continue;
      this.aiMoveGeneral(gen);
    }
    this.resolveQueuedBattles();
    this.scoreOwnershipTurns();
  }

  determineWinner() {
    const aliveTeams = EMPIRES.filter(team => !this.fallenEmpires.has(team));
    if (aliveTeams.length === 1) return { winner: aliveTeams[0], outcome: 'elimination' };
    const ranked = EMPIRES.map(team => ({ team, nodes: this.mapNodes.filter(n => n.owner === team).length, army: this.livingGeneralsForTeam(team).reduce((s, g) => s + g.armySize, 0) }))
      .sort((a, b) => b.nodes - a.nodes || b.army - a.army);
    return { winner: ranked[0].team, outcome: 'points' };
  }

  run() {
    this.scoreOwnershipTurns();
    while (this.turn < this.maxTurns) {
      const aliveTeams = EMPIRES.filter(team => !this.fallenEmpires.has(team));
      if (aliveTeams.length <= 1) break;
      this.runTurn();
    }
    const result = this.determineWinner();
    this.metrics.winner = result.winner;
    this.metrics.outcome = result.outcome;
    this.metrics.turns = this.turn;
    return this.metrics;
  }
}

function aggregateResults(results, runs) {
  const agg = {
    campaigns: runs,
    winners: { red: 0, blue: 0, green: 0 },
    outcomes: {},
    avgTurns: 0,
    avgBattles: 0,
    avgFirstCapitalCaptureTurn: 0,
    capitalCaptureRate: 0,
    battleTypes: {},
    attackWins: { red: 0, blue: 0, green: 0 },
    defenseHolds: { red: 0, blue: 0, green: 0, garrison: 0 },
    avgGarrisonSupportTroops: 0,
    captures: { red: 0, blue: 0, green: 0 },
    retreats: { red: 0, blue: 0, green: 0 },
    deaths: { red: 0, blue: 0, green: 0 },
    respawns: { red: 0, blue: 0, green: 0 },
    oscillations: { red: 0, blue: 0, green: 0 },
    avgOwnedNodesPerTurn: { red: 0, blue: 0, green: 0 },
    monthsWithCapitalThreat: { red: 0, blue: 0, green: 0 },
    planKinds: { red: {}, blue: {}, green: {} },
    nodeBattleHotspots: {},
    nodeCaptureHotspots: {},
    traitWinRates: {},
  };
  let capitalCaptures = 0;
  let garrisonSupportBattles = 0;
  let garrisonSupportTroops = 0;
  const traitSeen = {};
  for (const r of results) {
    pushStat(agg.winners, r.winner);
    pushStat(agg.outcomes, r.outcome);
    agg.avgTurns += r.turns;
    agg.avgBattles += r.battles;
    if (r.firstCapitalCaptureTurn != null) {
      capitalCaptures++;
      agg.avgFirstCapitalCaptureTurn += r.firstCapitalCaptureTurn;
    }
    for (const key of Object.keys(r.battleTypes)) pushStat(agg.battleTypes, key, r.battleTypes[key]);
    for (const team of ['red', 'blue', 'green']) {
      agg.attackWins[team] += r.attackWins[team];
      agg.defenseHolds[team] += r.defenseHolds[team];
      agg.captures[team] += r.captures[team];
      agg.retreats[team] += r.retreats[team];
      agg.deaths[team] += r.deaths[team];
      agg.respawns[team] += r.respawns[team];
      agg.oscillations[team] += r.oscillations[team];
      agg.avgOwnedNodesPerTurn[team] += r.nodeOwnershipTurns[team] / Math.max(1, r.turns);
      agg.monthsWithCapitalThreat[team] += r.monthsWithCapitalThreat[team];
      for (const kind of Object.keys(r.planKinds[team])) pushStat(agg.planKinds[team], kind, r.planKinds[team][kind]);
    }
    agg.defenseHolds.garrison += r.defenseHolds.garrison;
    garrisonSupportBattles += r.garrisonSupport.battles;
    garrisonSupportTroops += r.garrisonSupport.troops;
    for (const name of Object.keys(r.nodeBattleCounts)) pushStat(agg.nodeBattleHotspots, name, r.nodeBattleCounts[name]);
    for (const name of Object.keys(r.nodeCaptureCounts)) pushStat(agg.nodeCaptureHotspots, name, r.nodeCaptureCounts[name]);
    for (const trait of Object.keys(r.traitBattles)) {
      traitSeen[trait] = (traitSeen[trait] || 0) + r.traitBattles[trait];
    }
  }
  agg.avgTurns /= runs;
  agg.avgBattles /= runs;
  agg.avgFirstCapitalCaptureTurn = capitalCaptures ? agg.avgFirstCapitalCaptureTurn / capitalCaptures : null;
  agg.capitalCaptureRate = capitalCaptures / runs;
  agg.avgGarrisonSupportTroops = garrisonSupportBattles ? garrisonSupportTroops / garrisonSupportBattles : 0;
  for (const team of ['red', 'blue', 'green']) agg.avgOwnedNodesPerTurn[team] /= runs;
  for (const trait of GENERAL_TRAIT_POOL) {
    const seen = traitSeen[trait] || 0;
    const wins = traitSeen[`${trait}:wins`] || 0;
    agg.traitWinRates[trait] = seen ? wins / seen : 0;
  }
  agg.nodeBattleHotspots = Object.entries(agg.nodeBattleHotspots).sort((a, b) => b[1] - a[1]).slice(0, 12);
  agg.nodeCaptureHotspots = Object.entries(agg.nodeCaptureHotspots).sort((a, b) => b[1] - a[1]).slice(0, 12);
  return agg;
}

function printReport(agg) {
  console.log(`Campaign analysis across ${agg.campaigns} runs`);
  console.log(`Winners: Roman ${agg.winners.red} | Germanic ${agg.winners.blue} | Persian ${agg.winners.green}`);
  console.log(`Average turns: ${agg.avgTurns.toFixed(1)} | Average battles: ${agg.avgBattles.toFixed(1)} | Capital capture rate: ${(agg.capitalCaptureRate * 100).toFixed(1)}%`);
  console.log(`Average first capital capture turn: ${agg.avgFirstCapitalCaptureTurn ? agg.avgFirstCapitalCaptureTurn.toFixed(1) : 'n/a'}`);
  console.log(`Battle mix: ${Object.entries(agg.battleTypes).map(([k, v]) => `${k}=${v}`).join(' | ')}`);
  console.log(`Average garrison reinforcements committed when called: ${agg.avgGarrisonSupportTroops.toFixed(1)} troops`);
  console.log(`Average owned nodes per turn: Roman ${agg.avgOwnedNodesPerTurn.red.toFixed(2)} | Germanic ${agg.avgOwnedNodesPerTurn.blue.toFixed(2)} | Persian ${agg.avgOwnedNodesPerTurn.green.toFixed(2)}`);
  console.log(`Capital threat months: Roman ${agg.monthsWithCapitalThreat.red} | Germanic ${agg.monthsWithCapitalThreat.blue} | Persian ${agg.monthsWithCapitalThreat.green}`);
  console.log(`Operational churn: retreats ${JSON.stringify(agg.retreats)} | deaths ${JSON.stringify(agg.deaths)} | respawns ${JSON.stringify(agg.respawns)} | oscillations ${JSON.stringify(agg.oscillations)}`);
  console.log(`Plan mix by empire:`);
  for (const team of EMPIRES) console.log(`  ${EMPIRE_NAMES[team]}: ${Object.entries(agg.planKinds[team]).map(([k, v]) => `${k}=${v}`).join(' | ') || 'none'}`);
  console.log(`Top battle hotspots: ${agg.nodeBattleHotspots.map(([k, v]) => `${k}(${v})`).join(' | ')}`);
  console.log(`Top capture hotspots: ${agg.nodeCaptureHotspots.map(([k, v]) => `${k}(${v})`).join(' | ')}`);
  console.log(`Trait battle win rates: ${GENERAL_TRAIT_POOL.map(t => `${t}=${(agg.traitWinRates[t] * 100).toFixed(1)}%`).join(' | ')}`);
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const data = loadCampaignData();
  const results = [];
  const progressEvery = Math.max(1, Math.min(100, Math.floor(opts.runs / 20) || 1));
  console.error(`Running ${opts.runs} campaign simulations (max ${opts.maxTurns} turns each)...`);
  for (let i = 0; i < opts.runs; i++) {
    const sim = new CampaignSim(data, opts.seed + i, opts.maxTurns);
    results.push(sim.run());
    if ((i + 1) % progressEvery === 0 || i === opts.runs - 1) {
      const pct = (((i + 1) / opts.runs) * 100).toFixed(0);
      console.error(`  progress: ${i + 1}/${opts.runs} (${pct}%)`);
    }
  }
  const agg = aggregateResults(results, opts.runs);
  if (opts.json) console.log(JSON.stringify(agg, null, 2));
  else printReport(agg);
}

main();
