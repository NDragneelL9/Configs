// Analyze collected runs: pulls/segments, note tables (КАРТА КНОПОК + КАРТА ДЕФОВ as markdown;
// rows/columns come from config.noteRows / config.defGroups), per-run totals, BL, holds, and
// def coverage per danger-cast wave. Reads runs/*.json, writes analysis.json + prints tables.
// Table contract: references/method.md §4.
// Usage: node analyze.mjs --dir <dungeon> [--tables]   (--tables: only the note tables + totals)
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { args, canonIndex, fmtMs, median, readJson, workDir, writeJson } from './lib.mjs';

const opt = args();
const dir = workDir(opt.dir);
const cfg = readJson(join(dir, 'config.json'));
const ONLY_TABLES = !!opt.tables;
const canon = canonIndex(cfg);
const WAVE_GAP = cfg.waveGapMs ?? 6000;
const DEF_LEAD = cfg.defLeadMs ?? 12000;
const DEF_FOLLOW = cfg.defFollowMs ?? 15000;
const SLACK = cfg.pressSlackMs ?? 3000;       // a press this close to a pull belongs to it
const CHAIN_GAP = cfg.chainGapMs ?? 3000;     // pull -> next pull gap that counts as a chain
const SHOW_SHARE = cfg.defShowShare ?? 0.55;  // a button enters a cell when more than this share of the row's runs press it
const BOSS = [];
cfg.bosses.forEach((b, i) => BOSS.push({ ...b, idx: i + 1, re: b.names.map(n => new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')) }));
const byNameDanger = (cfg.danger?.bosses?.byNames ?? []).map(n => new RegExp(n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));

const BTN_KEYS = Object.keys(cfg.buttons ?? {});
const DEF_KEYS = Object.keys(cfg.defs ?? {});
const GROUPS = Object.entries(cfg.defGroups ?? {});                       // [id, { name, keys, merged }]
const cfgNotes = [];                                                     // config complaints, printed after the runs line
const IN_TABLE = new Set(GROUPS.flatMap(([, g]) => g.keys ?? []));
const ASIDE_KEYS = DEF_KEYS.filter(k => !IN_TABLE.has(k));                // outside the table, counted in totals
for (const k of ASIDE_KEYS) if (!(cfg.defIgnore ?? []).includes(k))
  cfgNotes.push(`  !! defs.${k} нет ни в defGroups, ни в defIgnore — кнопка выпала из таблицы, классифицируйте её`);
for (const [gid, g] of GROUPS) for (const k of g.keys ?? [])
  if (!DEF_KEYS.includes(k)) cfgNotes.push(`  !! defGroups.${gid}: ключ ${k} отсутствует в defs`);
if (!GROUPS.length && DEF_KEYS.length) cfgNotes.push('  !! config.defGroups не задан — у карты дефов нет колонок; пропишите defGroups (method.md §4)');
const shortOf = k => cfg.defs?.[k]?.short ?? cfg.defs?.[k]?.label ?? k;
const colOf = k => cfg.buttons?.[k]?.col ?? cfg.buttons?.[k]?.label ?? k;
const runsDir = join(dir, 'runs');
const files = readdirSync(runsDir).filter(f => f.endsWith('.json')).map(f => join(runsDir, f));
const baseCodes = existsSync(join(dir, 'base.json')) ? new Set(readJson(join(dir, 'base.json')).rows.map(r => r.code)) : null;
const mineCodes = existsSync(join(dir, 'mine.json')) ? new Set(readJson(join(dir, 'mine.json')).map(r => r.code)) : new Set();

// Comp spec of an actor icon: exact ("Rogue-Subtlety"), or the class-only icon WCL leaves when the
// spec is unresolved ("Rogue") — resolved when the comp runs a single spec of that class.
function specOf(icon) {
  const icons = cfg.compIcons ?? [];
  if (icons.includes(icon)) return icon;
  const byClass = icons.filter(i => i.startsWith(`${icon}-`));
  return byClass.length === 1 ? byClass[0] : null;
}

// ---------- per-run ----------
function analyzeRun(d) {
  const nameById = new Map((d.actors ?? []).map(a => [a.id, a]));
  const abById = new Map((d.abilities ?? []).map(a => [a.gameID, a.name]));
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

  // zone of a timestamp = the pull it belongs to. Inside a pull: boss = [start - SLACK, death],
  // trash = [start - SLACK, end + SLACK]; first match wins. Between pulls: after a boss death the
  // press goes to the next pack (pack window = previous boss death -> next boss pull), between
  // packs — to the nearer one.
  const zoneOf = t => {
    for (let i = 0; i < pulls.length; i++) {
      if (t >= pulls[i].start - SLACK && t <= pulls[i].end + (segOf[i].kind === 'boss' ? 0 : SLACK)) return i;
    }
    if (!pulls.length) return -1;
    if (t < pulls[0].start - SLACK) return 0;
    for (let i = 0; i < pulls.length - 1; i++) {
      if (t > pulls[i].end && t < pulls[i + 1].start - SLACK) {
        if (segOf[i].kind === 'boss') return i + 1;
        return t - pulls[i].end <= pulls[i + 1].start - t ? i : i + 1;
      }
    }
    return pulls.length - 1;
  };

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

  const pressIdx = presses.map(p => ({ ...p, pull: zoneOf(p.t) }));
  const deaths = evs.filter(e => e.ty === 'death' && isPlayer(e.tg))
    .map(e => {
      const kb = e.name || abById.get(e.a) || '';
      return { player: players.get(e.tg)?.name ?? e.tg, t: e.t, kb: kb === 'Unknown Ability' ? '' : kb, pull: zoneOf(e.t) };
    })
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
for (const n of cfgNotes) console.log(n);

// pull-label universe: label -> {kind, runs:[], startMedian, durMedian}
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
if (!ONLY_TABLES) {
  console.log('\n=== СЕГМЕНТЫ (база): метка | тип | ранов | окно (медиана) | длит.');
  for (const label of segOrder) {
    const s = segs[label];
    console.log(`  ${label.padEnd(7)} ${s.kind.padEnd(5)} ${String(s.runs).padStart(3)}  ${fmtMs(s.startMed)} (${fmtMs(s.durMed)})`);
  }
}

// ---------- note rows ----------
// One table row = a set of pull labels. A pattern is an exact tag ("B2", "T1.2") or a block
// wildcard ("T2.*" = every trash pack between boss 2 and boss 3).
const labelMatch = (pat, label) => pat.endsWith('.*') ? label.startsWith(pat.slice(0, -1)) : pat === label;
const BOSS_TAGS = new Set(BOSS.map(b => b.tag));
const autoRows = segOrder.map(label => ({ id: label, title: label, kind: segs[label].kind, labels: [label] }));
const hasNoteRows = Array.isArray(cfg.noteRows) && cfg.noteRows.length > 0;
const rows = (hasNoteRows ? cfg.noteRows : autoRows).map(row => ({ ...row, labels: row.labels ?? [row.id] }));
if (!hasNoteRows) console.log('  !! config.noteRows не задан — строки таблиц = отдельные метки пуллов; пропишите noteRows (method.md §4)');
const covered = new Set();
for (const row of rows) {
  if (row.kind !== 'boss' && row.kind !== 'trash') console.log(`  !! строка «${row.id}»: kind должен быть boss|trash`);
  for (const pat of row.labels) {
    if (row.kind === 'boss' && (pat.endsWith('.*') || !BOSS_TAGS.has(pat))) console.log(`  !! строка «${row.id}» (boss): метка ${pat} — в строке boss только метки боссов`);
    const hit = segOrder.filter(l => labelMatch(pat, l));
    if (!hit.length) console.log(`  !! строка «${row.id}»: метка ${pat} не встречается в базе`);
    hit.forEach(l => covered.add(l));
  }
}
const uncovered = segOrder.filter(l => !covered.has(l));
if (uncovered.length) console.log(`  метки пуллов вне строк (в таблицы не попадают): ${uncovered.map(l => `${l} (${segs[l].runs})`).join(', ')}`);

const rowPulls = (r, row) => {
  const out = [];
  for (let i = 0; i < r.pulls.length; i++) if (row.labels.some(pat => labelMatch(pat, r.segOf[i].label))) out.push(i);
  return out;
};

// Row facts over a run set: window (medians), chain into the next pull, pull names, deaths.
function rowInfo(row, runs) {
  const starts = [], ends = [], durs = [], names = {}, kbs = {};
  let withNext = 0, chained = 0, chainTo = null, deaths = 0;
  for (const r of runs) {
    const idxs = rowPulls(r, row);
    if (!idxs.length) continue;
    const first = r.pulls[idxs[0]], last = r.pulls[idxs.at(-1)];
    starts.push(first.start - r.fight.start);
    for (const i of idxs) names[r.pulls[i].name ?? '?'] = (names[r.pulls[i].name ?? '?'] ?? 0) + 1;
    const ni = idxs.at(-1) + 1;
    if (r.pulls[ni]) {
      ends.push(r.pulls[ni].start - r.fight.start);
      withNext++;
      if (r.pulls[ni].start - last.end <= CHAIN_GAP) {
        chained++;
        const nx = r.segOf[ni];
        chainTo = nx.kind === 'boss' ? (nx.boss.short ?? nx.boss.label ?? nx.label)
          : rows.find(R => R !== row && rowPulls(r, R).includes(ni))?.title ?? nx.label;
      }
    } else ends.push(last.end - r.fight.start);
    if (row.kind === 'boss') durs.push(last.end - first.start);
    for (const dd of r.deaths) if (idxs.includes(dd.pull)) { deaths++; if (dd.kb) kbs[dd.kb] = (kbs[dd.kb] ?? 0) + 1; }
  }
  const chain = withNext && chained / withNext >= 0.5 ? { to: chainTo, n: chained, of: withNext } : null;
  const start = median(starts);
  let label;
  if (row.kind === 'boss') label = `**${fmtMs(start)}** ${row.title} (бой ~${fmtMs(median(durs))})`;
  else label = `**${fmtMs(start)}** ${row.title} (${chain ? `чейн → ${chain.to} ${chain.n}/${chain.of}; ` : ''}до ${fmtMs(median(ends))})`;
  return { id: row.id, kind: row.kind, labels: row.labels, runs: starts.length, label, chain, deaths,
    kb: Object.entries(kbs).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`),
    names: Object.entries(names).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ×${n}`) };
}

// Presses of `keys` inside `row`, pooled across owners. N = median presses per run (runs that have
// the row count, also with 0); times = medians of the k-th press, monotonic prefix up to ceil(N).
function cellStat(runs, row, keys) {
  const counts = [], kth = [];
  let runsIn = 0, nz = 0;
  for (const r of runs) {
    const idxs = rowPulls(r, row);
    if (!idxs.length) continue;
    runsIn++;
    const t0 = row.kind === 'boss' ? r.pulls[idxs[0]].start : r.fight.start;
    const ps = r.presses.filter(p => keys.includes(p.key) && idxs.includes(p.pull)).sort((a, b) => a.t - b.t);
    counts.push(ps.length);
    if (ps.length) nz++;
    ps.forEach((p, k) => (kth[k] ??= []).push(p.t - t0));
  }
  const med = runsIn ? median(counts) : null;
  const ords = [];
  for (let k = 0; k < Math.ceil(med ?? 0); k++) {
    const m = median(kth[k]);
    if (m == null || (ords.length && m <= ords.at(-1))) break;
    ords.push(Math.round(m));
  }
  return { runsIn, nz, med, min: runsIn ? Math.min(...counts) : null, max: runsIn ? Math.max(...counts) : null, ords };
}

const fmtCount = med => Math.floor(med) === Math.ceil(med) ? String(med) : `${Math.floor(med)}–${Math.ceil(med)}`;
const fmtCell = (name, st) => st.med < 1 ? null
  : `${name ? name + ' ' : ''}${fmtCount(st.med)} (${st.ords.length ? st.ords.map(t => fmtMs(Math.max(0, t))).join('/') : '—'})`;
const passes = st => st.nz > SHOW_SHARE * st.runsIn;

// Table cells: a button/def enters a cell when more than SHOW_SHARE of the row's runs press it.
function buttonCells(runs, row) {
  const cells = {};
  for (const key of BTN_KEYS) {
    const st = cellStat(runs, row, [key]);
    if (passes(st)) cells[key] = st;
  }
  return cells;
}
// A merged column pools its keys into one count without names; otherwise every key that passes
// the share threshold is listed as "<short> N (times)".
function defCells(runs, row) {
  const cells = {};
  for (const [gid, g] of GROUPS) {
    if (g.merged) {
      const st = cellStat(runs, row, g.keys);
      if (passes(st)) cells[gid] = st;
    } else {
      const parts = g.keys.map(key => ({ key, ...cellStat(runs, row, [key]) })).filter(passes);
      if (parts.length) cells[gid] = { parts };
    }
  }
  return cells;
}
function buildTables(runs, rows, info) {
  return rows.map((row, i) => ({ ...info[i], buttons: buttonCells(runs, row), defs: defCells(runs, row) }));
}
const mdTable = (header, body) => [`| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`, ...body.map(c => `| ${c.join(' | ')} |`)].join('\n');
const BTN_HEAD = ['Сегмент', ...BTN_KEYS.map(colOf)];
const DEF_HEAD = ['Сегмент', ...GROUPS.map(([, g]) => g.name ?? gid)];
const mdButtons = table => mdTable(BTN_HEAD, table.map(r => [r.label, ...BTN_KEYS.map(k => (r.buttons[k] && fmtCell('', r.buttons[k])) || '—')]));
const mdDefs = table => mdTable(DEF_HEAD, table.map(r => [r.label, ...GROUPS.map(([gid, g]) => {
  const c = r.defs[gid];
  if (!c) return '—';
  return g.merged ? fmtCell('', c) : c.parts.map(p => fmtCell(shortOf(p.key), p)).join(' · ');
})]));
const LEGEND = 'Клетка: N — медиана нажатий за сегмент (a–b = медиана x.5), в скобках — медианы времени k-го нажатия; боссы — от пулла, паки — таймер ключа.';

const rowInfoBase = rows.map(row => rowInfo(row, baseRuns));
for (const info of rowInfoBase) if (info.runs < baseRuns.length * 0.5)
  console.log(`  !! строка «${info.id}» есть меньше чем в половине ранов базы (${info.runs}/${baseRuns.length}) — слейте с соседней или уберите`);
const baseTable = buildTables(baseRuns, rows, rowInfoBase);
const mineTable = mineRuns.length ? buildTables(mineRuns, rows, rowInfoBase) : null;

if (!ONLY_TABLES) {
  console.log('\n=== СТРОКИ ТАБЛИЦ (база): id | метки | ранов | чейн | смерти | пуллы');
  if (baseTable.some(r => r.deaths)) console.log('  (чем убило: в events смерти приходят с ability 0 — killingBlow даёт только table Deaths в discover.mjs)');
  baseTable.forEach(r => {
    console.log(`  ${r.id.padEnd(5)} ${r.labels.join('+').padEnd(16)} ${String(r.runs).padStart(2)}/${baseRuns.length}  ${r.chain ? `чейн → ${r.chain.to} ${r.chain.n}/${r.chain.of}  ` : ''}${r.deaths ? `смерти ${r.deaths}${r.kb.length ? ` (${r.kb.join(', ')})` : ''}  ` : ''}`);
    console.log(`        пуллы: ${r.names.join(' · ')}`);
  });
}

console.log(`\n=== КАРТА КНОПОК — таблица для заметки (база, ${baseRuns.length} ранов)`);
console.log(mdButtons(baseTable));
if (GROUPS.length) {
  console.log(`\n=== КАРТА ДЕФОВ — таблица для заметки (база, ${baseRuns.length} ранов; порог — кнопку жмут >${Math.round(SHOW_SHARE * 100)}% ранов строки, в обеих таблицах)`);
  console.log(mdDefs(baseTable));
}
console.log(`\n${LEGEND}`);

// ---- totals per run: base | mine ----
const SPEC_SHORT = { 'Guardian Druid': 'гард', 'Holy Paladin': 'хпал', 'Elemental Shaman': 'шам', 'Arms Warrior': 'вар', 'Subtlety Rogue': 'рог' };
const perRunMed = (runs, keys) => Object.fromEntries(keys.map(k => [k, median(runs.map(r => r.presses.filter(p => p.key === k).length))]));
// merged column per spec ("на юзера"): median over runs of the presses of that spec's keys
const perSpecMed = (runs, keys) => {
  const bySpec = {};
  for (const k of keys) (bySpec[cfg.defs?.[k]?.spec ?? '?'] ??= []).push(k);
  return Object.entries(bySpec).map(([spec, ks]) =>
    `${SPEC_SHORT[spec] ?? spec} ${median(runs.map(r => r.presses.filter(p => ks.includes(p.key)).length))}`).join(' / ');
};
{
  const tb = perRunMed(baseRuns, [...BTN_KEYS, ...DEF_KEYS]);
  const tm = mineRuns.length ? perRunMed(mineRuns, [...BTN_KEYS, ...DEF_KEYS]) : null;
  const pair = k => `${shortOf(k)} ${tb[k]}${tm ? ` | ${tm[k]}` : ''}`;
  const line = keys => keys.map(pair).join(' · ');
  console.log(`\n=== ИТОГО ЗА РАН (медианы нажатий): база ${baseRuns.length}${mineRuns.length ? ` | мои ${mineRuns.length}` : ''}`);
  console.log(`  Кнопки: ${BTN_KEYS.map(k => `${colOf(k)} ${tb[k]}${tm ? ` | ${tm[k]}` : ''}`).join(' · ')}`);
  for (const [gid, g] of GROUPS) {
    const head = g.name ?? gid;
    const per = g.merged ? ` — на юзера: ${perSpecMed(baseRuns, g.keys)}${mineRuns.length ? ` | мои: ${perSpecMed(mineRuns, g.keys)}` : ''}` : '';
    console.log(`  ${head}: ${line(g.keys)}${per}`);
  }
  if (ASIDE_KEYS.length) console.log(`  Вне матрицы: ${line(ASIDE_KEYS)}`);
}

if (mineTable) {
  console.log(`\n=== ТЕ ЖЕ ТАБЛИЦЫ, МОИ РАНЫ (${mineRuns.length}; строки и окна — от базы)`);
  console.log(mdButtons(mineTable));
  if (GROUPS.length) {
    console.log();
    console.log(mdDefs(mineTable));
  }
}

// ---- BL per segment + def coverage per danger wave: always computed (analysis.json), printed in full mode ----
const blCount = {};
for (const r of baseRuns) blCount[r.bl.length] = (blCount[r.bl.length] ?? 0) + 1;
const blSeg = {};
for (const r of baseRuns) for (const b of r.bl) (blSeg[b.seg] ??= []).push({ t: fmtMs(b.t - r.fight.start), sync: b.sync });
function buildDefMap() {
  const defMap = {};
  for (const label of segOrder) {
    const perRun = baseRuns.map(r => {
      const idxs = [];
      for (let i = 0; i < r.pulls.length; i++) if (r.segOf[i].label === label) idxs.push(i);
      return { waves: idxs.flatMap(i => r.pullWaves[i]), defs: r.defPresses.filter(p => idxs.includes(p.pull)), fightStart: r.fight.start };
    }).filter(x => x.waves.length);
    if (!perRun.length) continue;
    const rec = { label, kind: segs[label].kind, runs: perRun.length, wavesMed: median(perRun.map(x => x.waves.length)) };
    rec.waves = [];
    for (let k = 0; k < Math.ceil(rec.wavesMed); k++) {
      const have = perRun.filter(x => x.waves.length > k);
      const comp = {};
      for (const x of have) for (const [n, c] of Object.entries(x.waves[k].comp)) comp[n] = (comp[n] ?? 0) + c;
      const defs = {};
      let naked = 0;
      for (const x of have) {
        const inWave = x.defs.filter(p => p.wave === x.waves[k]);
        if (!inWave.length) naked++;
        for (const p of inWave) {
          const d = (defs[p.key] ??= { offs: [], players: {} });
          d.offs.push(p.off);
          d.players[p.player] = (d.players[p.player] ?? 0) + 1;
        }
      }
      for (const d of Object.values(defs)) { d.runs = Object.keys(d.players).length; d.medOff = median(d.offs); delete d.offs; }
      rec.waves.push({ k: k + 1, runs: have.length, timeMed: median(have.map(x => x.waves[k].start - x.fightStart)), comp, naked, defs });
    }
    rec.totalDefPresses = perRun.reduce((a, x) => a + x.defs.length, 0);
    rec.offWave = perRun.reduce((a, x) => a + x.defs.filter(p => !p.wave).length, 0);
    rec.deaths = baseRuns.flatMap(r => r.deaths.filter(dd => dd.pull >= 0 && r.segOf[dd.pull].label === label)).map(dd => dd.player);
    defMap[label] = rec;
  }
  return defMap;
}
const defMap = buildDefMap();

if (!ONLY_TABLES) {
  // ---- holds (кнопка готова на входе в сегмент, но не нажата) ----
  console.log('\n=== ХОЛДЫ (база): сегмент × кнопка = ранов с холдом');
  for (const label of segOrder) {
    const hh = {};
    for (const r of baseRuns) for (const h of r.holds) if (h.seg === label) hh[h.key] = (hh[h.key] ?? 0) + 1;
    const cells = Object.entries(hh).filter(([, n]) => n >= 3).map(([k, n]) => `${colOf(k)}: ${n}/${baseRuns.length}`);
    if (cells.length) console.log(`  ${label.padEnd(7)} ${cells.join(' | ')}`);
  }

  // ---- BL ----
  console.log('\n=== БЛ (база)');
  console.log(`  кастов за ран: ${JSON.stringify(blCount)}`);
  for (const [seg, list] of Object.entries(blSeg)) {
    const syncs = {};
    for (const l of list) for (const s of l.sync) syncs[s] = (syncs[s] ?? 0) + 1;
    const mid = list.map(l => l.t).sort()[Math.floor(list.length / 2)];
    console.log(`  BL@${seg}: ${list.length}/${baseRuns.length} ранов, мед=${mid}, синк: ${JSON.stringify(syncs)}`);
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

  // ---- defs per wave (diagnostics for the note text) ----
  console.log('\n=== ДЕФЫ ПО ВОЛНАМ (база): волны danger-кастов -> покрытие дефами');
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
    if (rec.deaths.length) console.log(`    смерти: ${rec.deaths.length} (${rec.deaths.join(', ')})`);
  }

  // ---- dead buttons ----
  console.log('\n=== МЁРТВЫЕ КНОПКИ (база): дефы, не жмущиеся ни в одной волне');
  for (const key of DEF_KEYS) {
    const total = baseRuns.reduce((a, r) => a + r.defPresses.filter(p => p.key === key).length, 0);
    const inWave = baseRuns.reduce((a, r) => a + r.defPresses.filter(p => p.key === key && p.wave).length, 0);
    if (total === 0) console.log(`  ${cfg.defs[key].label}: 0 нажатий за всю базу`);
    else if (inWave === 0) console.log(`  ${cfg.defs[key].label}: ${total} нажатий, все мимо волн`);
  }

  // ---- mine, per run ----
  console.log('\n=== МОИ РАНЫ (по одному)');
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
    const dth = r.deaths.map(dd => `${fmtMs(dd.t - r.fight.start)} ${dd.player}${dd.kb ? `<-${dd.kb}` : ''}`);
    if (dth.length) console.log(`    смерти: ${dth.join(', ')}`);
  }
}

const packTable = t => t.map(r => ({ id: r.id, label: r.label, runs: r.runs, deaths: r.deaths,
  buttons: r.buttons, defs: Object.fromEntries(Object.entries(r.defs).map(([gid, c]) => [gid, c.parts ?? c])) }));
// per-label button map (same statistics, one label per row) — for drilling into a single pack
const matrix = Object.fromEntries(buildTables(baseRuns, autoRows, autoRows.map(row => rowInfo(row, baseRuns)))
  .map(r => [r.id, r.buttons]));

writeJson(join(dir, 'analysis.json'), {
  generated: new Date().toISOString(),
  segs: Object.fromEntries(segOrder.map(l => [l, segs[l]])),
  matrix, note: { rows: rows.map(r => ({ id: r.id, kind: r.kind, labels: r.labels })), buttons: packTable(baseTable), defs: packTable(baseTable),
    buttonsMine: mineTable && packTable(mineTable), defsMine: mineTable && packTable(mineTable) },
  blSeg, defMap,
  runs: runs.map(r => ({
    code: r.code, mine: mineCodes.has(r.code), fight: r.fight,
    pulls: r.pulls.map((p, i) => ({ label: r.segOf[i].label, name: p.name, start: p.start - r.fight.start, end: p.end - r.fight.start })),
    bl: r.bl, calib: r.calib, holds: r.holds,
    defPresses: r.defPresses.map(p => ({ key: p.key, player: p.player, t: p.t - r.fight.start, wave: p.wave ? p.wave.start - r.fight.start : null, off: p.off })),
    deaths: r.deaths,
  })),
});
console.log('\nsaved analysis.json');
