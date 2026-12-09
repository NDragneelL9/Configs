// Ability/damage/death inventory of one run — fills config.buttons/defs/danger.
// Usage: node discover.mjs --dir <dungeon> [--code XXX] [--fight N]
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { args, canonIndex, gql, readJson, workDir, writeJson } from './lib.mjs';

const dir = workDir(args().dir);
const cfg = readJson(join(dir, 'config.json'));
const A = args();

const base = existsSync(join(dir, 'base.json')) ? readJson(join(dir, 'base.json')).rows : [];
const code = A.code ?? base[0]?.code;
if (!code) { console.error('no run: pass --code XXX or run sample.mjs first'); process.exit(1); }
let fid = A.fight ?? base.find(r => r.code === code)?.fightID;
if (fid == null) {
  console.error(`fight unknown for ${code}: pass --fight N`);
  process.exit(1);
}

const Q_MASTER = join(dir, 'q_master.graphql');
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
const Q_CASTS = join(dir, 'q_casts.graphql');
writeFileSync(Q_CASTS, `query C($code: String!, $fid: Int!) {
  rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }
  reportData { report(code: $code) { t: table(dataType: Casts, fightIDs: [$fid]) } }
}`);
const Q_DT = join(dir, 'q_dt.graphql');
writeFileSync(Q_DT, `query DT($code: String!, $fid: Int!) {
  rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }
  reportData { report(code: $code) { t: table(dataType: DamageTaken, fightIDs: [$fid]) } }
}`);
const Q_DEATHS = join(dir, 'q_deaths.graphql');
writeFileSync(Q_DEATHS, `query D($code: String!, $fid: Int!) {
  rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }
  reportData { report(code: $code) { t: table(dataType: Deaths, fightIDs: [$fid]) } }
}`);

const canon = canonIndex(cfg);
const mj = gql(dir, Q_MASTER, { code, fid });
const rep = mj.reportData?.report;
if (!rep) { console.error(`report ${code} not found (hidden/private?)`); process.exit(1); }
const fight = rep.fights[0];
const actors = new Map((rep.masterData?.actors ?? []).map(a => [a.id, a]));
const abil = new Map((rep.masterData?.abilities ?? []).map(a => [a.gameID, a.name]));
console.log(`${code}#f${fid}: k=${fight.keystoneLevel} ilvl=${fight.averageItemLevel?.toFixed?.(1) ?? '?'} dur=${Math.round((fight.endTime - fight.startTime) / 1000)}s pulls=${fight.dungeonPulls?.length ?? 'n/a'}`);

const players = [...actors.values()].filter(a => a.type === 'Player');
for (const p of players) console.log(`  player: ${p.name} [${p.icon}] ${p.subType ?? ''}`);

// ---- casts table (per player, abilities with counts) ----
const cj = gql(dir, Q_CASTS, { code, fid });
const ct = typeof cj.reportData.report.t === 'string' ? JSON.parse(cj.reportData.report.t) : cj.reportData.report.t;
const castInv = {}; // guid -> {name, total, byPlayer: {name:count}}
for (const e of ct?.data?.entries ?? []) {
  if (e.type === 'NPC') continue; // схема WCL: type — класс, отсекаем NPC
  // table entry.type is the CLASS (Rogue/Druid/...) — filter by comp icon instead
  if ((cfg.compIcons ?? []).length && e.icon && !cfg.compIcons.includes(e.icon)) continue;
  for (const ab of e.abilities ?? []) {
    const rec = (castInv[ab.guid] ??= { name: ab.name, total: 0, byPlayer: {} });
    rec.total += ab.total ?? 0;
    rec.byPlayer[e.name] = (rec.byPlayer[e.name] ?? 0) + (ab.total ?? 0);
  }
}

// ---- damage taken table (per player, by ability + sources) ----
const dj = gql(dir, Q_DT, { code, fid });
const dt = typeof dj.reportData.report.t === 'string' ? JSON.parse(dj.reportData.report.t) : dj.reportData.report.t;
const dmgInv = {}; // guid -> {name, total, hits, sources{}}
for (const e of dt?.data?.entries ?? []) {
  if (e.type === 'NPC') continue; // схема WCL: type — класс, отсекаем NPC
  if ((cfg.compIcons ?? []).length && e.icon && !cfg.compIcons.includes(e.icon)) continue;
  for (const ab of e.damage?.abilities ?? e.abilities ?? []) { // abilities поднялись наверх (WCL 2026-12)
    if (ab.total == null) continue;
    const rec = (dmgInv[ab.guid] ??= { name: ab.name, total: 0, byPlayer: {} });
    rec.total += ab.total ?? 0;
    rec.byPlayer[e.name] = (rec.byPlayer[e.name] ?? 0) + (ab.total ?? 0);
  }
}

// ---- deaths table ----
const dh = gql(dir, Q_DEATHS, { code, fid });
const dth = typeof dh.reportData.report.t === 'string' ? JSON.parse(dh.reportData.report.t) : dh.reportData.report.t;
const deaths = (dth?.data?.entries ?? dth?.entries ?? []).map(e => ({
  player: e.name, ts: e.timestamp,
  killingBlow: e.killingBlow?.name ?? '?', kbId: e.killingBlow?.guid ?? null,
}));

// ---- classify ----
const known = id => canon.has(Number(id)) ? `${canon.get(Number(id)).kind}:${canon.get(Number(id)).key}` : '';
console.log('\n=== PLAYER CASTS inventory (sorted by total) — кнопки/дефы/трини кандидаты');
for (const [guid, rec] of Object.entries(castInv).sort((a, b) => b[1].total - a[1].total)) {
  const k = known(guid);
  if (k) console.log(`  ${String(guid).padEnd(8)} ${rec.name.padEnd(32)} ×${String(rec.total).padEnd(4)} ${k}`);
}
console.log('  --- не в config (кандидаты: смотри кд по интерв?/гейм-знанию):');
for (const [guid, rec] of Object.entries(castInv).sort((a, b) => b[1].total - a[1].total)) {
  const k = known(guid);
  if (!k) console.log(`  ${String(guid).padEnd(8)} ${rec.name.padEnd(32)} ×${rec.total}`);
}

console.log('\n=== DAMAGE ON PLAYERS by ability — danger-кандидаты (sorted by total)');
for (const [guid, rec] of Object.entries(dmgInv).sort((a, b) => b[1].total - a[1].total)) {
  if (rec.total < 100000) continue;
  const playersHit = Object.keys(rec.byPlayer).length;
  console.log(`  ${String(guid).padEnd(8)} ${rec.name.padEnd(36)} ${(rec.total / 1e6).toFixed(1)}M по ${playersHit} игрокам ${known(guid)}`);
}

console.log('\n=== DEATHS');
for (const d of deaths) {
  const t = (d.ts - fight.startTime) / 1000;
  console.log(`  ${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')} ${d.player} <- ${d.killingBlow} (${d.kbId})`);
}

writeJson(join(dir, 'discovery.json'), {
  code, fightID: fid, keystoneLevel: fight.keystoneLevel, avgIlvl: fight.averageItemLevel,
  players: players.map(p => ({ name: p.name, icon: p.icon, subType: p.subType })),
  pulls: (fight.dungeonPulls ?? []).map(p => ({ name: p.name, encounterID: p.encounterID, startRel: p.startTime - fight.startTime, endRel: p.endTime - fight.startTime })),
  castInventory: castInv, damageTakenInventory: dmgInv, deaths,
});
console.log('\nsaved discovery.json — обсуди дефы/danger с пользователем и добей config.json');
