// Shared helpers for the mplus-buttons skill scripts.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SKILL_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
export const WORK_DIR = join(SKILL_DIR, 'work');

const WCL_CANDIDATES = [
  join(SKILL_DIR, 'scripts', 'wcl.mjs'), // if ever vendored here
  resolve(SKILL_DIR, '..', 'warcraftlogs', 'scripts', 'wcl.mjs'),
  'C:/Users/JohnDoe_it/.pi/agent/skills/warcraftlogs/scripts/wcl.mjs',
];
export const WCL = WCL_CANDIDATES.find(p => existsSync(p));
if (!WCL) {
  console.error('wcl.mjs runner not found (warcraftlogs skill missing?)');
  process.exit(1);
}

export function readJson(p) { return JSON.parse(readFileSync(p, 'utf8')); }
export function writeJson(p, v) { writeFileSync(p, JSON.stringify(v, null, 1)); }
export function ensureDir(p) { mkdirSync(p, { recursive: true }); }

// Resolve --dir <dungeon>: absolute path or name under work/.
export function workDir(name) {
  const d = resolve(name.startsWith('/') || /^[A-Za-z]:[\\/]/.test(name) ? name : join(WORK_DIR, name));
  if (!existsSync(join(d, 'config.json'))) {
    console.error(`config.json not found in ${d}\n(copy references/config.example.json -> <dungeon>/config.json first)`);
    process.exit(1);
  }
  return d;
}

// Run one GraphQL query via the warcraftlogs runner. Returns parsed JSON.
export function gql(dir, queryFile, vars, { out, quiet } = {}) {
  const vf = join(dir, 'vars.json');
  writeFileSync(vf, JSON.stringify(vars ?? {}));
  const args = [WCL, 'query', queryFile, '--vars', vf];
  if (out) args.push('--out', out);
  const stdout = execFileSync('node', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const text = out && existsSync(out) ? readFileSync(out, 'utf8') : stdout;
  let j;
  try { j = JSON.parse(text); } catch { j = JSON.parse(stdout); }
  const rate = j.rateLimitData;
  if (rate && !quiet) {
    console.log(`  [rate ${rate.pointsSpentThisHour}/${rate.limitPerHour}]`);
  }
  if (rate && rate.pointsSpentThisHour > 3200) {
    console.error(`rate limit guard: ${rate.pointsSpentThisHour}/${rate.limitPerHour} — stop, resume after reset (${rate.pointsResetIn}s)`);
    process.exit(2);
  }
  return j;
}

export function median(a) {
  const b = a.filter(x => x != null).sort((x, y) => x - y);
  if (!b.length) return null;
  const m = Math.floor(b.length / 2);
  return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
}

export function fmtMs(ms) {
  if (ms == null) return null;
  const s = Math.round(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}
export const fmtS = s => (s == null ? null : fmtMs(s * 1000));

// Canonical key lookup: map of id -> key built from config sections.
export function canonIndex(config) {
  const idx = new Map();
  for (const [k, v] of Object.entries(config.buttons ?? {})) for (const id of v.ids) idx.set(id, { key: k, kind: 'button', meta: v });
  for (const id of config.bloodlust?.ids ?? []) idx.set(id, { key: 'bl', kind: 'bl', meta: config.bloodlust });
  for (const [k, v] of Object.entries(config.defs ?? {})) for (const id of v.ids) idx.set(id, { key: k, kind: 'def', meta: v });
  for (const [k, v] of Object.entries(config.danger ?? {})) for (const id of v.ids ?? []) idx.set(id, { key: k, kind: 'danger', meta: v });
  return idx;
}

export function args() {
  const out = { _: [] };
  for (let i = 2; i < process.argv.length; i++) {
    const a = process.argv[i];
    if (a.startsWith('--')) out[a.slice(2)] = process.argv[i + 1]?.startsWith('--') ? true : (process.argv[++i] ?? true);
    else out._.push(a);
  }
  return out;
}
