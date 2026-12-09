// Collect runs: master (fights+dungeonPulls+actors) + events stream
// (tracked player casts/buffs + danger casts/damage + player deaths).
// Usage: node collect.mjs --dir <dungeon> [--codes a,b] [--fight 0] [--force] [--limit N] [--mine]
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { args, canonIndex, ensureDir, gql, readJson, workDir, writeJson } from './lib.mjs';

const dir = workDir(args().dir);
const cfg = readJson(join(dir, 'config.json'));
const A = args();
const runsDir = join(dir, 'runs');
ensureDir(runsDir);

const canon = canonIndex(cfg);
const TRACKED = [...canon.entries()].filter(([, v]) => v.kind !== 'danger').map(([id]) => id);
const DANGER = [...canon.entries()].filter(([, v]) => v.kind === 'danger').map(([id]) => id);
const DANGER_NAMES = (cfg.danger?.bosses?.byNames ?? []).map(n => n.replace(/"/g, ''));
if (!TRACKED.length) { console.error('config: no buttons/defs ids'); process.exit(1); }
if (!DANGER.length && !DANGER_NAMES.length) console.log('NOTE: config.danger is empty — волн дефов не будет (кнопки/БЛ соберутся)');

const FEXP =
  `(((type='cast' or type='applybuff' or type='refreshbuff') and ability.id in (${TRACKED.join(',')})) ` +
  (DANGER.length ? `or (ability.id in (${DANGER.join(',')})) ` : '') +
  (DANGER_NAMES.length ? `or (type='cast' and source.name in (${DANGER_NAMES.map(n => `"${n}"`).join(',')})) ` : '') +
  `or (type='death' and target.type='player'))`;

const Q_MASTER = join(dir, 'q_master.graphql');
if (!existsSync(Q_MASTER)) {
  writeFileSync(Q_MASTER, `query M($code: String!, $fid: Int!) {
  rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }
  reportData {
    report(code: $code) {
      fights(fightIDs: [$fid]) {
        id encounterID kill startTime endTime averageItemLevel keystoneLevel
        dungeonPulls { id name encounterID startTime endTime kill }
      }
      masterData { actors { id name type subType icon } abilities { gameID name } }
    }
  }
}`);
}
const Q_EV = join(dir, 'q_events.graphql');
writeFileSync(Q_EV, `query Ev($code: String!, $fid: Int!, $fexp: String!, $startTime: Float, $endTime: Float) {
  rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }
  reportData {
    report(code: $code) {
      events(fightIDs: [$fid], filterExpression: $fexp, limit: 10000, translate: true, startTime: $startTime, endTime: $endTime) {
        data
        nextPageTimestamp
      }
    }
  }
}`);

function eventsPages(code, fid, endTime) {
  const all = [];
  const seen = new Set();
  let start = undefined;
  for (let page = 0; page < 60; page++) {
    const vars = { code, fid, fexp: FEXP, endTime };
    if (start != null) vars.startTime = start;
    const j = gql(dir, Q_EV, vars, { quiet: true });
    const r = j.reportData?.report;
    if (!r?.events) { console.log(`    !! events null at page ${page}`); break; }
    const raw = typeof r.events.data === 'string' ? JSON.parse(r.events.data) : r.events.data;
    for (const e of raw) {
      const k = `${e.timestamp}|${e.type}|${e.sourceID}|${e.targetID}|${e.abilityGameID}`;
      if (seen.has(k)) continue;
      seen.add(k);
      all.push({
        t: e.timestamp, ty: e.type, s: e.sourceID, tg: e.targetID,
        a: e.abilityGameID, name: e.ability?.name ?? null,
        srcType: e.source?.type ?? null, tgtType: e.target?.type ?? null,
        amount: e.amount ?? null,
      });
    }
    const npt = r.events.nextPageTimestamp;
    if (!npt || !raw.length) break;
    start = npt;
    if (page % 5 === 4) console.log(`    page ${page}: total=${all.length} next=${npt}`);
  }
  return all;
}

const base = readJson(join(dir, 'base.json')).rows;
let list = base;
if (A.codes) {
  const want = String(A.codes).split(',');
  list = base.filter(r => want.includes(r.code));
  if (!list.length) { console.error('no base rows match --codes'); process.exit(1); }
}
if (A.mine && existsSync(join(dir, 'mine.json'))) list = readJson(join(dir, 'mine.json'));
if (A.limit) list = list.slice(0, Number(A.limit));
if (A.fight) list = list.map(r => ({ ...r, fightID: Number(A.fight) }));

console.log(`collecting ${list.length} runs; tracked=${TRACKED.length} ids, danger=${DANGER.length} ids + ${DANGER_NAMES.length} names`);
for (const r of list) {
  const out = join(runsDir, `${r.code}.json`);
  if (existsSync(out) && !A.force) { console.log(`${r.code}: cached`); continue; }
  const mj = gql(dir, Q_MASTER, { code: r.code, fid: r.fightID }, { quiet: true });
  const rep = mj.reportData?.report;
  if (!rep || !rep.fights?.length) { console.log(`${r.code}: no fight ${r.fightID} (hidden/private?) — skip`); continue; }
  const fight = rep.fights[0];
  if (fight.encounterID !== cfg.encounterId) {
    console.log(`${r.code}: fight encounterID ${fight.encounterID} != ${cfg.encounterId} — skip`);
    continue;
  }
  const events = eventsPages(r.code, r.fightID, fight.endTime);
  writeJson(out, {
    code: r.code, fightID: r.fightID, date: r.date ?? null, mine: !!A.mine,
    fight: {
      start: fight.startTime, end: fight.endTime, kill: fight.kill,
      keystoneLevel: fight.keystoneLevel ?? r.keystoneLevel ?? null,
      avgIlvl: fight.averageItemLevel ?? r.avgIlvl ?? null,
      durationSec: Math.round((fight.endTime - fight.startTime) / 1000),
    },
    pulls: (fight.dungeonPulls ?? []).map(p => ({
      id: p.id, name: p.name, encounterID: p.encounterID,
      start: p.startTime, end: p.endTime, kill: p.kill,
    })),
    actors: rep.masterData?.actors ?? [],
    abilities: rep.masterData?.abilities ?? [],
    events,
  });
  console.log(`${r.code}: pulls=${(fight.dungeonPulls ?? []).length} events=${events.length} (dur ${Math.round((fight.endTime - fight.startTime) / 1000)}s)`);
}
console.log('done.');
