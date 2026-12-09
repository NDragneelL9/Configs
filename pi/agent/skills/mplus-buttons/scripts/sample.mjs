// Build the run base for a dungeon: leaderboard (fightRankings) exact-comp pool
// + the user's own runs (characterData.recentReports). Writes base.json, mine.json.
// Usage: node sample.mjs --dir <dungeon> [--pages N] [--no-enrich]
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { args, gql, median, readJson, workDir, writeJson } from './lib.mjs';

const dir = workDir(args().dir);
const cfg = readJson(join(dir, 'config.json'));
const A = args();

const Q_LB = join(dir, 'q_lb.graphql');
writeFileSync(Q_LB, `query LB($bracket: Int!, $page: Int!) {
  rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }
  worldData {
    encounter(id: ${cfg.encounterId}) {
      name
      fightRankings(bracket: $bracket, difficulty: 10, size: 5, partition: ${cfg.partition ?? 1}, page: $page, leaderboard: LogsOnly)
    }
  }
}`);

const Q_FIGHTS = join(dir, 'q_fights.graphql');
writeFileSync(Q_FIGHTS, `query F($code: String!, $fid: Int!) {
  rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }
  reportData {
    report(code: $code) {
      fights(fightIDs: [$fid]) { id encounterID kill startTime endTime averageItemLevel keystoneLevel }
    }
  }
}`);

const Q_REP = join(dir, 'q_rep.graphql');
writeFileSync(Q_REP, `query Rep($code: String!) {
  rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }
  reportData {
    report(code: $code) {
      fights { id encounterID kill startTime endTime averageItemLevel keystoneLevel }
    }
  }
}`);

const Q_USER = join(dir, 'q_user.graphql');
writeFileSync(Q_USER, `query U($id: Int!, $page: Int!) {
  rateLimitData { limitPerHour pointsSpentThisHour pointsResetIn }
  characterData {
    character(id: $id) {
      name
      recentReports(limit: 100, page: $page) {
        data { code startTime zone { id name } }
        has_more_pages
      }
    }
  }
}`);

const targetKey = cfg.comp.map(([c, s]) => `${c}|${s}`).sort().join(',');
const compKey = team => (team ?? []).map(t => `${t.class}|${t.spec}`).sort().join(',');

// ---- 1. leaderboard pages ----
const maxPages = Number(A.pages ?? 15);
const rows = [];
for (let page = 1; page <= maxPages; page++) {
  const j = gql(dir, Q_LB, { bracket: cfg.bracket, page });
  const fr = j.worldData?.encounter?.fightRankings;
  const pageRows = fr?.rankings ?? [];
  console.log(`page ${page}: ${pageRows.length} rows, hasMore=${fr?.hasMorePages ?? '?'}`);
  rows.push(...pageRows);
  if (!fr?.hasMorePages || !pageRows.length) break;
}

// dedup + exact comp
const seen = new Set();
const exact = [];
const partialHist = {};
for (const r of rows) {
  if (!r.report?.code) { continue; } // hidden log
  const key = `${r.report.code}|${r.report.fightID}`;
  if (seen.has(key)) continue;
  seen.add(key);
  if ((r.team ?? []).length !== 5) continue;
  if (compKey(r.team) === targetKey) exact.push(r);
  else {
    const set = new Set(r.team.map(t => `${t.class}|${t.spec}`));
    const hits = cfg.comp.filter(([c, s]) => set.has(`${c}|${s}`)).length;
    partialHist[hits] = (partialHist[hits] ?? 0) + 1;
  }
}
console.log(`unique=${seen.size} exact-comp=${exact.length} (partial: ${JSON.stringify(partialHist)})`);

// ---- 2. pool ----
const pool = cfg.pool === 'top'
  ? exact.slice().sort((a, b) => b.score - a.score)
  : exact.slice().sort((a, b) => b.startTime - a.startTime);
const n = Number(cfg.n ?? 20);
const candidates = pool.slice(0, Math.min(pool.length, n * 2)); // reserve for enrich dropouts

// ---- 3. enrich (keystoneLevel / ilvl / kill) ----
const base = [];
for (const r of A['no-enrich'] ? candidates.slice(0, n) : candidates) {
  if (base.length >= n) break;
  let en = null;
  try {
    const j = gql(dir, Q_FIGHTS, { code: r.report.code, fid: r.report.fightID }, { quiet: true });
    en = j.reportData?.report?.fights?.[0] ?? null;
  } catch { en = null; }
  if (!en || !en.kill) { console.log(`skip ${r.report.code}#f${r.report.fightID}: no kill fight`); continue; }
  if (en.encounterID !== cfg.encounterId) { console.log(`skip ${r.report.code}: fight ${en.encounterID} != ${cfg.encounterId}`); continue; }
  if (cfg.ilvlCorridor && en.averageItemLevel != null &&
      (en.averageItemLevel < cfg.ilvlCorridor[0] || en.averageItemLevel > cfg.ilvlCorridor[1])) {
    console.log(`skip ${r.report.code}: ilvl ${en.averageItemLevel.toFixed(1)} outside corridor`);
    continue;
  }
  base.push({
    code: r.report.code, fightID: r.report.fightID,
    score: Math.round(r.score * 100) / 100,
    durationSec: Math.round(r.duration / 1000),
    date: new Date(r.startTime).toISOString().slice(0, 10),
    startTime: r.startTime,
    region: r.region ?? null,
    keystoneLevel: en.keystoneLevel ?? r.bracketData ?? null,
    avgIlvl: en.averageItemLevel != null ? Math.round(en.averageItemLevel * 10) / 10 : null,
    team: (r.team ?? []).map(t => `${t.name} (${t.spec} ${t.class} ${t.role})`),
  });
}
const durs = base.map(b => b.durationSec);
console.log(`\nBASE (${cfg.pool}, n=${base.length}): dur med=${median(durs)}s range=${Math.min(...durs)}–${Math.max(...durs)}s`);
for (const b of base) console.log(`  ${b.date} ${b.code}#f${b.fightID} ${b.score} ${Math.floor(b.durationSec / 60)}:${String(b.durationSec % 60).padStart(2, '0')} k=${b.keystoneLevel} ilvl=${b.avgIlvl ?? '?'} ${b.region ?? '?'}`);
writeJson(join(dir, 'base.json'), { config: { pool: cfg.pool, n, bracket: cfg.bracket, encounterId: cfg.encounterId }, rows: base });

// ---- 4. user's runs ----
if (cfg.userCharId) {
  const zoneOk = new Set(cfg.seasonZoneIds ?? []);
  const codes = [];
  for (let page = 1; page <= 4; page++) {
    const j = gql(dir, Q_USER, { id: cfg.userCharId, page }, { quiet: true });
    const rr = j.characterData?.character?.recentReports;
    console.log(`user reports page ${page}: ${rr?.data?.length ?? 0}`);
    for (const d of rr?.data ?? []) {
      if (zoneOk.size && d.zone && !zoneOk.has(d.zone.id)) continue;
      if (!codes.some(c => c.code === d.code)) codes.push({ code: d.code, startTime: d.startTime });
    }
    if (!rr?.has_more_pages) break;
  }
  console.log(`user candidate reports: ${codes.length}`);
  const mine = [];
  for (const c of codes) {
    if (mine.length >= (cfg.userRuns ?? 5) * 2) break;
    try {
      const j = gql(dir, Q_REP, { code: c.code }, { quiet: true });
      const fs = j.reportData?.report?.fights ?? [];
      const runs = fs.filter(f => f.encounterID === cfg.encounterId && f.kill);
      if (!runs.length) continue;
      const run = runs.sort((a, b) => (b.endTime - b.startTime) - (a.endTime - a.startTime))[0];
      mine.push({
        code: c.code, fightID: run.id, date: new Date(c.startTime).toISOString().slice(0, 10),
        durationSec: Math.round((run.endTime - run.startTime) / 1000),
        keystoneLevel: run.keystoneLevel ?? null,
        avgIlvl: run.averageItemLevel != null ? Math.round(run.averageItemLevel * 10) / 10 : null,
        startTime: c.startTime,
      });
    } catch (e) { console.log(`  ${c.code}: ${String(e.message).slice(0, 100)}`); }
  }
  mine.sort((a, b) => (b.keystoneLevel ?? 0) - (a.keystoneLevel ?? 0) || b.startTime - a.startTime);
  const keep = mine.slice(0, cfg.userRuns ?? 5);
  console.log(`MINE (${keep.length}):`);
  for (const m of keep) console.log(`  ${m.date} ${m.code}#f${m.fightID} +${m.keystoneLevel} ${Math.floor(m.durationSec / 60)}:${String(m.durationSec % 60).padStart(2, '0')} ilvl=${m.avgIlvl ?? '?'}`);
  writeJson(join(dir, 'mine.json'), keep);
}
console.log('\ndone.');
