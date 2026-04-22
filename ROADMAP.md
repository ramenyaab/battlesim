# Land Battle Sim — Phase 1: The Living World Bridge

## 1. The Global State (The "World" Layer)
- Move beyond a `units` array — create a **World** object
- **Nodes**: A list of Settlements (Villages, Cities, Capitals)
- **Empires**: Each has a Leader, a list of Generals, and a list of OwnedNodes
- **Armies**: Each General "owns" a group of soldiers. When an army moves to a node owned by someone else, trigger the Matter.js battle

## 2. The Hero Meritocracy (The "Name" Layer)
Pipeline: Anonymous → Legend

- **The Grunt**: An ID-only unit
- **The Hero**: Once a Grunt hits kill threshold (e.g., 5 kills), added to the Name Queue
- **The General**: If a General dies, the highest-ranking Hero in that army becomes the new General
- **The Inspection**: Clicking a General shows his "Lineage" (who he served before, how many battles he won)

## 3. Garrison Logic
- **Village**: 15–20 Soldiers
- **City**: 40–50 Soldiers
- **Capital**: 80–100 Soldiers
- Note: If an empire's main army is away, a small band of 10 invaders could technically take a Village, but would likely die trying to take a Capital

## 4. Game Loop Flow
1. **The World View** (Text/Node Graph): See empires and their nodes. See "Army of General X" moving from Node A to Node B
2. **The Turn Update**: Click "Next Month." AI makes its moves
3. **The Battle Trigger**: If two armies end up at the same node, screen switches to Matter.js Battle Canvas
4. **The Spectacle**: Watch the battle play out. Heroes are born or killed
5. **The Result**: Winner takes the node. Loser's General might die, flee, or — if loyalty is low — defect

## Status

### Core Battle Simulation
- [x] Hero & Nobility system (kills, naming, traits, ascension)
- [x] General replacement on death (in-battle promotion of highest-kill unit)
- [x] Visual indicators for HighNobility and named heroes
- [x] HighNobility buff (+10% HP, +5 morale)
- [x] Named hero buff (+15% HP, +10% damage)
- [x] Pulse melee system (fight/rest cycles)
- [x] Javelin system (1-2 thrown before melee)
- [x] Directional damage (front 1x, side 1.8x, rear 2.5x)
- [x] Morale shock waves on death
- [x] 4-command AI system (HOLD, ADVANCE, RALLY, PURSUE)
- [x] Formation system (line, block, wedge, crescent)
- [x] Spatial hash grid for O(1) neighbor queries
- [x] Unit inspector panel (click to view unit history)
- [x] Camera system (zoom, pan, auto-follow)
- [x] Simulation speed controls (0.25x–3x)
- [x] Auto-test runner (5-battle AI vs blob comparison)

### Campaign / World Layer
- [x] World layer — 18-node asymmetric map (2 capitals, 6 villages, 10 wilderness)
- [x] Two empires (Red/Rome vs Blue/Barbarians)
- [x] Garrison logic (capitals: 100, villages: 30)
- [x] World view / node graph UI (full-screen canvas map with tooltips)
- [x] Turn system ("Next Month" button advances one turn)
- [x] Auto-turn button (auto-advances every 2 seconds)
- [x] Battle trigger from world map (general vs general, general vs garrison)
- [x] Road dot travel system (multi-turn movement between nodes)
- [x] Road encounters (armies meeting mid-road trigger field battles)
- [x] AI strategic movement (BFS pathfinding, threat detection, trait-based decisions)
- [x] General command traits (aggressive, cautious, relentless, disciplined, reckless)
- [x] Command traits affect both battle AI and campaign map behavior
- [x] Survivor persistence (hero data carries between campaign battles)
- [x] General succession (top hero promoted on general death, with retreat + cooldown)
- [x] Name reuse with Roman numerals (Marcus, Marcus II, Marcus III, etc.)
- [x] Empire collapse (capturing a capital flips all nodes + surviving generals defect)
- [x] Post-battle results (retreat, death, succession, territory capture)
- [x] Event log sidebar (current month + expandable history)
- [x] Domination win condition (75% territory control)
- [x] Dead general respawn timer (3 turns at capital)
- [x] Passive recruitment at friendly nodes
- [x] Garrison recovery for owned settlements
- [x] Comprehensive code comments throughout campaign.js and main.js

### Not Yet Implemented
- [ ] Player-controlled general (click to issue movement orders)
- [ ] Diplomacy / loyalty system (generals defecting based on morale)
- [ ] Multiple generals per empire
- [ ] Unit inspection from campaign map (click general to see army details)
- [ ] Battle replay / statistics summary screen
