// Analyze collected runs: pulls/segments, button matrix, BL branches,
// defensive-cooldown map anchored to enemy danger-cast waves. Reads runs/*.json,
// writes analysis.json + prints tables.
// Usage: node analyze.mjs --dir <dungeon>
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { args, canonIndex, fmtMs, median, readJson, workDir, writeJson } from './lib.mjs';

const dir = workDir(args().dir);
const cfg = readJson(join(dir, 'config.json'));
const canon = canonIndex(cfg);
const WAVE_GAP = cfg.waveGapMs ?? 6000;
const DEF_LEAD = cfg.defLeadMs ?? 12000;
const DEF_FOLLOW = cfg.defFollowMs ?? 15000;
const BOSS = [];
cfg.bosses.forEach((b, i) => BOSS.push({ ...b, idx: i + 1, re: b.names.map(n => new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')) }));
const byNameDanger = (cfg.danger?.bosses?.byNames ?? []).map(n => new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));

const BTN_KEYS = Object.keys(cfg.buttons ?? {});
const DEF_KEYS = Object.keys(cfg.defs ?? {});
const runsDir = join(dir, 'runs');
const files = readdirSync(runsDir).filter(f => f.endsWith('.json')).map(f => join(runsDir, f));
const baseCodes = existsSync(join(dir, 'base.json')) ? new Set(readJson(join(dir, 'base.json')).rows.map(r => r.code)) : null;
const mineCodes = existsSync(join(dir, 'mine.json')) ? new Set(readJson(join(dir, 'mine.json')).map(r => r.code)) : new Set();

const specOf = icon => (cfg.compIcons ?? []).includes(icon) ? icon : null;

// ---------- per-run ----------
function analyzeRun(d) {
  const nameById = new Map((d.actors ?? []).map(a => [a.id, a]));
  const players = new Map();
  for (const a of d.actors ?? []) {
    if (a.type === 'Player') players.set(a.id, { id: a.id, name: a.name, icon: a.icon, spec: specOf(a.icon) });
  }
  const isPlayer = id => players.has(id);
  const fight = d.fight;
  const evs = (d.events ?? []).slice().sort((x, y) => x.t - y.t);

  // danger event? (ability id in config.danger, or enemy cast by danger-name)
  const isDanger = e => canon.has(e.a) && canon.get(e.a).kind === 'danger'
    || (e.ty === 'cast' && byNameDanger.some(re => re.test(nameById.get(e.s)?.name ?? '')));

  // presses: player cast/applybuff/refreshbuff of tracked (button/def/bl)
  const rawPress = [];
  for (const e of evs) {
    if (!['cast', 'applybuff', 'refreshbuff'].includes(e.ty)) continue;
    if (!isPlayer(e.s)) continue;
    const c = canon.get(e.a);
    if (!c || c.kind === 'danger') continue;
    rawPress.push({ key: c.key, kind: c.kind, player: e.s, t: e.t });
  }
  rawPress.sort((a, b) => a.t - b.t);
  const presses = [];
  for (const p of rawPress) {
    const last = presses[presses.length - 1];
    if (last && last.player === p.player && last.key === p.key && p.t - last.t <= 3000) continue;
    presses.push(p);
  }

  // cd calibration per player+key (min interval >= 45s)
  const calib = {};
  {
    const by = {};
    for (const p of presses) (by[`${p.key}|${p.player}`] ??= []).push(p.t);
    for (const [k, ts] of Object.entries(by)) {
      const [key, pid] = k.split('|');
      let mg = null;
      for (let i = 1; i < ts.length; i++) {
        const g = ts[i] - ts[i - 1];
        if (g >= 45000 && (mg === null || g < mg)) mg = g;
      }
      const def = [...Object.entries(cfg.buttons ?? {}), ...Object.entries(cfg.defs ?? {}), ['bl', cfg.bloodlust ?? {}]]
        .find(([kk]) => kk === key)?.[1]?.cd ?? 120000;
      calib[k] = Math.min(Math.max(mg ?? def, 45000), 600000);
    }
  }

  // pulls: from dungeonPulls; fallback: cluster events (gap 15s)
  let pulls;
  if ((d.pulls ?? []).length) {
    pulls = d.pulls.slice().sort((a, b) => a.start - b.start).map(p => ({
      start: p.start, end: p.end, name: p.name, encounterID: p.encounterID, kill: p.kill,
    }));
  } else {
    console.log(`  !! ${d.code}: no dungeonPulls — fallback clustering (грубо)`);
    const ts = evs.filter(e => isPlayer(e.s) || isDanger(e)).map(e => e.t);
    pulls = [];
    let cur = null;
    for (const t of ts.sort((a, b) => a - b)) {
      if (!cur) cur = { start: t, end: t };
      else if (t - cur.end > 15000) { pulls.push(cur); cur = { start: t, end: t }; }
      else cur.end = t;
    }
    if (cur) pulls.push(cur);
    pulls = pulls.map(p => ({ ...p, name: '?', encounterID: 0 }));
  }

  // classify pulls: boss by name match -> tag; else trash T<k>.<n> (pack before boss k)
  const bossHits = pulls.map(p => BOSS.find(B => B.re.some(re => re.test(p.name ?? ''))) ?? null);
  const nextBossIdx = [];
  {
    let nb = BOSS.length + 1;
    for (let i = pulls.length - 1; i >= 0; i--) {
      nextBossIdx[i] = nb;
      if (bossHits[i]) nb = bossHits[i].idx;
    }
  }
  const segCounters = {};
  const segOf = [];
  for (let i = 0; i < pulls.length; i++) {
    if (bossHits[i]) {
      segOf.push({ label: bossHits[i].tag, kind: 'boss', boss: bossHits[i] });
      Object.keys(segCounters).forEach(k => delete segCounters[k]);
    } else {
      const k = nextBossIdx[i];
      const base = `T${k}`;
      segCounters[base] = (segCounters[base] ?? 0) + 1;
      segOf.push({ label: `${base}.${segCounters[base]}`, kind: 'trash' });
    }
  }

  // waves per pull: danger casts clustered (auto-attacks excluded)
  const dangerCasts = evs.filter(e => e.ty === 'cast' && isDanger(e)
    && e.name !== 'Melee' && e.a !== 1);
  const pullWaves = pulls.map((p, i) => {
    const cs = dangerCasts.filter(e => e.t >= p.start - 2000 && e.t <= p.end + 2000);
    const waves = [];
    let cur = null;
    for (const e of cs) {
      if (!cur) cur = { start: e.t, end: e.t, casts: [e] };
      else if (e.t - cur.end <= WAVE_GAP) { cur.end = e.t; cur.casts.push(e); }
      else { waves.push(cur); cur = { start: e.t, end: e.t, casts: [e] }; }
    }
    if (cur) waves.push(cur);
    return waves.map(w => {
      const comp = {};
      for (const e of w.casts) {
        const label = e.name ?? canon.get(e.a)?.meta?.label ?? `id${e.a}`;
        comp[label] = (comp[label] ?? 0) + 1;
      }
      return { start: w.start, end: w.end, n: w.casts.length, comp };
    });
  });

  // map presses/deaths into pulls
  const inPull = (t, slack = 3000) => {
    for (let i = 0; i < pulls.length; i++) if (t >= pulls[i].start - slack && t <= pulls[i].end + slack) return i;
    return -1;
  };
  const pressIdx = presses.map(p => ({ ...p, pull: inPull(p.t) }));
  const deaths = evs.filter(e => e.ty === 'death' && isPlayer(e.tg))
    .map(e => ({ player: players.get(e.tg)?.name ?? e.tg, t: e.t, kb: e.name ?? `id${e.a}`, pull: inPull(e.t) }))
    .filter(dd => dd.pull >= 0);

  // def press -> wave
  const defPresses = pressIdx.filter(p => p.kind === 'def');
  for (const p of defPresses) {
    p.wave = null; p.off = null;
    const waves = p.pull >= 0 ? pullWaves[p.pull] : [];
    let best = null;
    for (const w of waves) {
      if (p.t >= w.start - DEF_LEAD && p.t <= w.end + DEF_FOLLOW) {
        if (!best || Math.abs(p.t - w.start) < Math.abs(p.t - (best.w.start))) best = { w, off: p.t - w.start };
      }
    }
    if (best) { p.wave = best.w; p.off = best.off; }
  }

  // button hold: ready at pull entry but not pressed
  const holds = [];
  for (let i = 0; i < pulls.length; i++) {
    const seg = segOf[i].label;
    for (const key of BTN_KEYS) {
      const inSeg = pressIdx.some(p => p.key === key && p.pull === i);
      if (inSeg) continue;
      const last = pressIdx.filter(p => p.key === key && p.t < pulls[i].start).at(-1);
      const cd = Math.max(...Object.entries(calib).filter(([k]) => k.startsWith(key + '|')).map(([, v]) => v), 45000);
      const specIcon = cfg.buttons[key]?.spec ? iconOfSpec(cfg.buttons[key].spec) : null;
      const owners = [...players.values()].filter(pl => !specIcon || pl.spec === specIcon);
      if (!owners.length) continue;
      const ready = owners.every(pl => {
        const mine = pressIdx.filter(p => p.key === key && p.player === pl.id && p.t < pulls[i].start).at(-1);
        return !mine || pulls[i].start - mine.t >= (calib[`${key}|${pl.id}`] ?? cd);
      });
      if (ready && pulls[i].end - pulls[i].start > 15000) holds.push({ seg, key });
    }
  }

  return {
    code: d.code, fight, players: [...players.values()], pulls, segOf,
    presses: pressIdx, defPresses, deaths, pullWaves, calib, holds,
    bl: pressIdx.filter(p => p.key === 'bl').map(p => ({
      t: p.t, seg: p.pull >= 0 ? segOf[p.pull].label : 'gap',
      sync: pressIdx.filter(q => q.kind === 'button' && Math.abs(q.t - p.t) <= 6000).map(q => q.key),
    })),
  };
}

function iconOfSpec(spec) {
  const map = {
    'Guardian Druid': 'Druid-Guardian', 'Holy Paladin': 'Paladin-Holy', 'Elemental Shaman': 'Shaman-Elemental',
    'Arms Warrior': 'Warrior-Arms', 'Subtlety Rogue': 'Rogue-Subtlety',
  };
  return map[spec] ?? null;
}

// ---------- aggregate ----------
const runs = files.map(f => readJson(f)).map(analyzeRun);
const baseRuns = runs.filter(r => !mineCodes.has(r.code) && (!baseCodes || baseCodes.has(r.code)));
const mineRuns = runs.filter(r => mineCodes.has(r.code));
console.log(`runs: ${runs.length} (base ${baseRuns.length}, mine ${mineRuns.length})`);

// segment universe: label -> {kind, runs:[], startMedian, durMedian}
const segs = {};
for (const r of baseRuns) {
  for (let i = 0; i < r.pulls.length; i++) {
    const label = r.segOf[i].label;
    const s = (segs[label] ??= { kind: r.segOf[i].kind, runs: 0, starts: [], durs: [] });
    s.runs++;
    s.starts.push(r.pulls[i].start - r.fight.start);
    s.durs.push(r.pulls[i].end - r.pulls[i].start);
  }
}
for (const s of Object.values(segs)) { s.startMed = median(s.starts); s.durMed = median(s.durs); }
const segOrder = Object.keys(segs).sort((a, b) => (segs[a].startMed ?? 0) - (segs[b].startMed ?? 0));

console.log('\n=== СЕГМЕНТЫ (база): метка | тип | ранов | окно (медиана) | длит.');
for (const label of segOrder) {
  const s = segs[label];
  console.log(`  ${label.padEnd(7)} ${s.kind.padEnd(5)} ${String(s.runs).padStart(3)}  ${fmtMs(s.startMed)} (${fmtMs(s.durMed)})`);
}

// ---- button matrix ----
console.log('\n=== КАРТА КНОПОК (база): ×N: медианы | боссы от пулла, паки от старта рана');
const matrix = {};
for (const label of segOrder) {
  const kind = segs[label].kind;
  const row = {};
  for (const key of BTN_KEYS) {
    const counts = [];
    const kth = {};
    for (const r of baseRuns) {
      const idxs = [];
      for (let i = 0; i < r.pulls.length; i++) if (r.segOf[i].label === label) idxs.push(i);
      if (!idxs.length) continue;
      const ps = r.presses.filter(p => p.key === key && idxs.includes(p.pull)).sort((a, b) => a.t - b.t);
      counts.push(ps.length);
      ps.forEach((p, k) => {
        const v = kind === 'boss' ? p.t - r.pulls[p.pull].start : p.t - r.fight.start;
        (kth[k] ??= []).push(v);
      });
    }
    if (!counts.length) continue;
    const cmed = median(counts);
    const kmax = Math.ceil(cmed);
    const ords = [];
    for (let k = 0; k < kmax; k++) {
      const m = median(kth[k]);
      if (m == null) break;
      if (ords.length && m <= ords[ords.length - 1]) break;
      ords.push(m);
    }
    const cmin = Math.min(...counts), cmax = Math.max(...counts);
    row[key] = { n: cmin === cmax ? cmin : `${cmin}–${cmax}`, med: cmed, ords: ords.map(x => Math.round(x)) };
  }
  matrix[label] = row;
}
const BLABEL = { asc: 'Элем(Asc)', ava: 'Вар(Ava)', sb: 'Рога(SB)', inc: 'Гард(Inc)', aw: 'Пал(AW)' };
for (const label of segOrder) {
  const cells = BTN_KEYS.map(k => {
    const c = matrix[label]?.[k];
    if (!c) return null;
    return `${BLABEL[k] ?? k}: ×${c.n} ${c.ords.map(fmtMs).join(' / ')}`;
  }).filter(Boolean);
  if (cells.length) console.log(`  ${label.padEnd(7)} ${cells.join(' | ')}`);
}

// ---- holds (кнопка готова на входе в сегмент, но не нажата) ----
console.log('\n=== ХОЛДЫ (база): сегмент × кнопка = ранов с холдом');
for (const label of segOrder) {
  const hh = {};
  for (const r of baseRuns) for (const h of r.holds) if (h.seg === label) hh[h.key] = (hh[h.key] ?? 0) + 1;
  const cells = Object.entries(hh).filter(([, n]) => n >= 3).map(([k, n]) => `${BLABEL[k] ?? k}: ${n}/${baseRuns.length}`);
  if (cells.length) console.log(`  ${label.padEnd(7)} ${cells.join(' | ')}`);
}

// ---- BL ----
console.log('\n=== БЛ (база)');
const blCount = {};
for (const r of baseRuns) blCount[r.bl.length] = (blCount[r.bl.length] ?? 0) + 1;
console.log(`  кастов за ран: ${JSON.stringify(blCount)}`);
const blSeg = {};
for (const r of baseRuns) for (const b of r.bl) {
  const t = fmtMs(b.t - r.fight.start);
  (blSeg[b.seg] ??= []).push({ t, sync: b.sync });
}
for (const [seg, list] of Object.entries(blSeg)) {
  const syncs = {};
  for (const l of list) for (const s of l.sync) syncs[s] = (syncs[s] ?? 0) + 1;
  console.log(`  BL@${seg}: ${list.length}/${baseRuns.length} ранов, мед=${list.map(l => l.t).sort()[Math.floor(list.length / 2)]}, синк: ${JSON.stringify(syncs)}`);
}
if (cfg.blBranches) {
  for (const [name, pattern] of Object.entries(cfg.blBranches)) {
    const hits = baseRuns.filter(r => {
      const seq = r.bl.map(b => b.seg.split('.')[0]);
      return pattern.every(p => seq.includes(p));
    }).length;
    console.log(`  ветка ${name} (${pattern.join('→')}): ${hits}/${baseRuns.length}`);
  }
}

// ---- defs: waves map ----
console.log('\n=== КАРТА ДЕФОВ (база): волны danger-кастов -> покрытие дефами');
const defMap = {};
for (const label of segOrder) {
  const perRun = baseRuns.map(r => {
    const idxs = [];
    for (let i = 0; i < r.pulls.length; i++) if (r.segOf[i].label === label) idxs.push(i);
    const waves = idxs.flatMap(i => r.pullWaves[i]);
    const defs = r.defPresses.filter(p => idxs.includes(p.pull));
    return { waves, defs, code: r.code, fightStart: r.fight.start };
  }).filter(x => x.waves.length);
  if (!perRun.length) continue;
  const waveCounts = perRun.map(x => x.waves.length);
  const rec = { label, kind: segs[label].kind, runs: perRun.length, wavesMed: median(waveCounts) };
  const wmax = Math.ceil(rec.wavesMed);
  rec.waves = [];
  for (let k = 0; k < wmax; k++) {
    const have = perRun.filter(x => x.waves.length > k);
    const times = have.map(x => x.waves[k].start - x.fightStart);
    const comp = {};
    for (const x of have) for (const [n, c] of Object.entries(x.waves[k].comp)) comp[n] = (comp[n] ?? 0) + c;
    const defs = {};
    let naked = 0;
    for (const x of have) {
      const inWave = x.defs.filter(p => p.wave === x.waves[k]);
      if (!inWave.length) naked++;
      for (const p of inWave) {
        const key = p.key;
        (defs[key] ??= { runs: 0, offs: [], players: {} });
        defs[key].offs.push(p.off);
        defs[key].players[p.player] = (defs[key].players[p.player] ?? 0) + 1;
      }
    }
    for (const d of Object.values(defs)) { d.runs = Object.keys(d.players).length; d.medOff = median(d.offs); delete d.offs; }
    rec.waves.push({
      k: k + 1, runs: have.length, timeMed: median(times), comp,
      naked, defs,
    });
  }
  rec.totalDefPresses = perRun.reduce((a, x) => a + x.defs.length, 0);
  rec.offWave = perRun.reduce((a, x) => a + x.defs.filter(p => !p.wave).length, 0);
  const deaths = baseRuns.flatMap(r => r.deaths.filter(dd => {
    const i = dd.pull;
    return i >= 0 && r.segOf[i].label === label;
  }));
  rec.deaths = deaths.map(dd => `${dd.player}<-${dd.kb}`);
  defMap[label] = rec;
}
for (const rec of Object.values(defMap)) {
  console.log(`  [${rec.label}] ${rec.kind}, ранов=${rec.runs}, волн мед=${rec.wavesMed}, всего нажатий дефов=${rec.totalDefPresses}, мимо волн=${rec.offWave}`);
  for (const w of rec.waves) {
    const ds = Object.entries(w.defs).map(([k, d]) =>
      `${cfg.defs?.[k]?.label ?? k}: ${d.runs}/${w.runs} ранов, offset ${Math.round((d.medOff ?? 0) / 1000)}s`).join('; ');
    const compStr = Object.entries(w.comp)
      .map(([n, c]) => [n, Math.round(c / w.runs)])
      .filter(([, c]) => c > 0)
      .map(([n, c]) => `${n}×${c}`).join(', ');
    console.log(`    волна ${w.k}: ${fmtMs(w.timeMed)} (${compStr || '—'}) naked=${w.naked}/${w.runs}${ds ? ' | ' + ds : ''}`);
  }
  if (rec.deaths.length) console.log(`    смерти: ${rec.deaths.join(', ')}`);
}

// ---- dead buttons ----
console.log('\n=== МЁРТВЫЕ КНОПКИ (база): дефы, не жмущиеся ни в одной волне');
for (const key of DEF_KEYS) {
  const total = baseRuns.reduce((a, r) => a + r.defPresses.filter(p => p.key === key).length, 0);
  const inWave = baseRuns.reduce((a, r) => a + r.defPresses.filter(p => p.key === key && p.wave).length, 0);
  if (total === 0) console.log(`  ${cfg.defs[key].label}: 0 нажатий за всю базу`);
  else if (inWave === 0) console.log(`  ${cfg.defs[key].label}: ${total} нажатий, все мимо волн`);
}

// ---- mine ----
console.log('\n=== МОИ РАНЫ');
for (const r of mineRuns) {
  const dur = fmtMs((r.fight.end - r.fight.start));
  console.log(`  ${r.code} ${dur} БЛ=${r.bl.map(b => `${b.seg}@${fmtMs(b.t - r.fight.start)}`).join(',') || '—'}`);
  for (let i = 0; i < r.pulls.length; i++) {
    const label = r.segOf[i].label;
    const waves = r.pullWaves[i];
    const defs = r.defPresses.filter(p => p.pull === i);
    const btns = r.presses.filter(p => p.kind === 'button' && p.pull === i).map(p => p.key).join(',') || '—';
    if (!waves.length && !defs.length && btns === '—') continue;
    const wstr = waves.map(w => {
      const dw = defs.filter(p => p.wave === w);
      const inner = dw.length
        ? dw.map(p => `${cfg.defs?.[p.key]?.label ?? p.key}@${Math.round(p.off / 1000)}s`).join(',')
        : 'ГОЛАЯ';
      const compStr = Object.entries(w.comp).map(([n, c]) => `${n}×${c}`).join('+');
      return `${fmtMs(w.start - r.fight.start)}[${compStr}]{${inner}}`;
    }).join(' ');
    console.log(`    ${label.padEnd(7)} кнопки=${btns} волны: ${wstr || '—'}${defs.filter(p => !p.wave).length ? ` (мимо волн: ${defs.filter(p => !p.wave).length})` : ''}`);
  }
  const dth = r.deaths.map(dd => `${fmtMs(dd.t - r.fight.start)} ${dd.player}<-${dd.kb}`);
  if (dth.length) console.log(`    смерти: ${dth.join(', ')}`);
}

writeJson(join(dir, 'analysis.json'), {
  generated: new Date().toISOString(),
  segs: Object.fromEntries(segOrder.map(l => [l, segs[l]])),
  matrix, blSeg, defMap,
  runs: runs.map(r => ({
    code: r.code, mine: mineCodes.has(r.code), fight: r.fight,
    pulls: r.pulls.map((p, i) => ({ label: r.segOf[i].label, name: p.name, start: p.start - r.fight.start, end: p.end - r.fight.start })),
    bl: r.bl, calib: r.calib, holds: r.holds,
    defPresses: r.defPresses.map(p => ({ key: p.key, player: p.player, t: p.t - r.fight.start, wave: p.wave ? p.wave.start - r.fight.start : null, off: p.off })),
    deaths: r.deaths,
  })),
});
console.log('\nsaved analysis.json');
