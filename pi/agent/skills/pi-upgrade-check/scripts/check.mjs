#!/usr/bin/env node
// pi-upgrade-check: read-only compatibility check of the pi agent dir against the CURRENT release.
//
//   node check.mjs                 full check (ends with a VERDICT block)
//   node check.mjs --smoke-only    only step 8: start pi once in RPC mode, no model call
//   node check.mjs --no-smoke      everything except step 8
//   node check.mjs --no-registry   skip the "newer package on npm?" lookup (step 7)
//
// Reads ~/.pi/agent, writes only ~/tmp/pi-upgrade-check/<current>-from-<previous>/.
// Never opens auth.json, *.env, .token.json, *.crt; prints file:line (no line text) for JSON config.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const args = new Set(process.argv.slice(2));
const HOME = os.homedir();
const AGENT = process.env.PI_CODING_AGENT_DIR || path.join(HOME, ".pi", "agent");
const INSTALL = path.join(AGENT, "install");
const NPM = path.join(AGENT, "npm");
const HOST_PACKAGES = ["pi-coding-agent", "pi-tui", "pi-ai", "pi-agent-core", "pi-mcp", "pi-schema", "pi-codemode"];
const SMOKE_COMMANDS = ["get_state", "get_commands", "get_available_models"];
const SMOKE_TIMEOUT_MS = 150_000;

const lines = [];
const say = (s = "") => {
	lines.push(s);
	console.log(s);
};
const rel = (p) => (path.isAbsolute(p) ? path.relative(HOME, p).split(path.sep).join("/") : p);
const counts = { FAIL: 0, WARN: 0, INFO: 0 };
const skipped = [];
const findings = [];
const mark = (level, step, msg, hint) => {
	counts[level] = (counts[level] ?? 0) + 1;
	if (level === "FAIL" || level === "WARN") findings.push({ level, step, msg, hint });
	say(`  [${level}] ${msg}${hint ? `\n         → ${hint}` : ""}`);
};
const skip = (step, reason) => {
	skipped.push(`${step}: ${reason}`);
	say(`  [SKIPPED] ${step}: ${reason}`);
};
const ok = (msg) => say(`  [ok] ${msg}`);
const readText = (p) => readFileSync(p, "utf8").replace(/^\uFEFF/, "");
const readJson = (p) => {
	try {
		return JSON.parse(readText(p));
	} catch {
		return undefined;
	}
};
const SKIP_DIRS = new Set(["node_modules", ".git", "sessions", "install", "web-search-cache", "missions"]);
const SENSITIVE = /^(auth\.json|\.token\.json|.*\.env|secrets.*|.*\.crt|.*\.pem|.*\.key|.*\.kdbx)$/i;

function walk(dir, acc = []) {
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return acc;
	}
	for (const e of entries) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) {
			if (!SKIP_DIRS.has(e.name)) walk(p, acc);
		} else if (e.isFile() && !SENSITIVE.test(e.name)) acc.push(p);
	}
	return acc;
}
function cmpVer(a, b) {
	const x = a.split(/[.-]/).map(Number);
	const y = b.split(/[.-]/).map(Number);
	for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
	return 0;
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ───────────────────────── 1. versions ─────────────────────────
say(`# pi-upgrade-check  ${new Date().toISOString()}`);
say(`agent dir: ${rel(AGENT)}`);

let current;
try {
	current = readText(path.join(INSTALL, "current-version")).trim();
} catch {
	say(`FATAL: cannot read ${rel(path.join(INSTALL, "current-version"))} — is this a managed pi install?`);
	process.exit(2);
}
const releases = readdirSync(path.join(INSTALL, "releases")).filter((v) => /^\d+\.\d+\.\d+/.test(v) && statSync(path.join(INSTALL, "releases", v)).isDirectory());
const older = releases.filter((v) => cmpVer(v, current) < 0).sort(cmpVer);
const previous = older.at(-1);
const curPkg = path.join(INSTALL, "releases", current, "node_modules", "@earendil-works", "pi-coding-agent");
const REPORT_DIR = path.join(HOME, "tmp", "pi-upgrade-check", previous ? `${current}-from-${previous}` : current);
mkdirSync(REPORT_DIR, { recursive: true });

say(`\n## 1. Versions`);
say(`  current:  ${current}   (${rel(curPkg)})`);
if (previous) ok(`previous release kept for diffing: ${previous}`);
else skip("changelog/type delta", `no older release dir under ${rel(path.join(INSTALL, "releases"))} (${releases.join(", ") || "empty"})`);

// Shared by the delta steps (2–7) and the smoke run (8).
const settings = readJson(path.join(AGENT, "settings.json"));
const modelsPath = path.join(AGENT, "models.json");
const configured = (settings?.packages ?? []).map((p) => (typeof p === "string" ? p : p?.source)).filter((p) => typeof p === "string" && p.startsWith("npm:"));
const npmNames = configured.map((s) => s.slice(4).split("@").slice(0, s.slice(4).startsWith("@") ? 2 : 1).join("@"));
// Everything we maintain ourselves: extensions, skills, agent docs, JSON config, launcher, themes.
const configFiles = [];
for (const f of walk(path.join(AGENT, "extensions"))) configFiles.push(f);
for (const root of [path.join(AGENT, "skills"), path.join(HOME, ".agents", "skills")]) for (const f of walk(root)) if (/\.(md|sh|bash|mjs|cjs|js|ts|ps1|py)$/i.test(f)) configFiles.push(f);
for (const f of ["AGENTS.md", "WATCHDOG.md", "settings.json", "models.json", "mcp.json", "web-search.json", "trust.json", path.join("npm", "package.json")]) {
	const p = path.join(AGENT, f);
	if (existsSync(p) && statSync(p).isFile()) configFiles.push(p);
}
for (const f of walk(path.join(AGENT, "bin"))) configFiles.push(f);
for (const f of walk(path.join(AGENT, "themes"))) configFiles.push(f);
const texts = new Map();
for (const f of configFiles) {
	try {
		const t = readText(f);
		if (t.slice(0, 2000).includes("\0")) continue;
		texts.set(f, t.split(/\r?\n/));
	} catch {
		/* binary or unreadable */
	}
}
const userExt = [...texts.keys()].filter((f) => f.startsWith(path.join(AGENT, "extensions")));

fullChecks: {
if (args.has("--smoke-only")) {
	skip("steps 2–7", "--smoke-only");
	break fullChecks;
}

// ───────────────────────── 2. changelog delta ─────────────────────────
say(`\n## 2. Changelog delta`);
const deltaIdentifiers = new Set();
const deltaText = { level3: {} };
if (previous) {
	const log = readText(path.join(curPkg, "CHANGELOG.md")).split(/\r?\n/);
	const sections = [];
	let sec;
	let sub;
	for (const line of log) {
		const h2 = /^## \[?(\d+\.\d+\.\d+)\]?\s*(?:-.*)?$/.exec(line);
		if (h2) {
			const v = h2[1];
			if (cmpVer(v, current) > 0) continue;
			if (cmpVer(v, previous) <= 0) break;
			sec = { version: v, subs: {}, order: [] };
			sections.push(sec);
			sub = undefined;
			continue;
		}
		const h3 = /^### (.+)$/.exec(line);
		if (h3 && sec) {
			sub = h3[1].trim();
			sec.subs[sub] = [];
			sec.order.push(sub);
			continue;
		}
		if (sec && sub) sec.subs[sub].push(line);
	}
	const full = [];
	for (const s of sections) {
		full.push(`## [${s.version}]`);
		for (const name of s.order) {
			full.push(`### ${name}`);
			full.push(...s.subs[name].filter((l) => l.trim()), "");
		}
	}
	writeFileSync(path.join(REPORT_DIR, "changelog-delta.md"), full.join("\n"));
	ok(`${sections.length} release section(s) between ${previous} and ${current}: ${sections.map((s) => s.version).join(", ")}`);
	for (const name of ["Breaking Changes", "Removed", "Deprecated", "Changed"]) {
		const body = sections.flatMap((s) => s.subs[name] ?? []).filter((l) => l.trim());
		if (!body.length) continue;
		deltaText.level3[name] = body;
		say(`\n  ### ${name}`);
		for (const l of body.slice(0, 40)) say(`  ${l.length > 400 ? l.slice(0, 400) + " …" : l}`);
		if (body.length > 40) say(`  … (+${body.length - 40} lines, see changelog-delta.md)`);
	}
	for (const name of ["Added", "Fixed"]) {
		const body = sections.flatMap((s) => s.subs[name] ?? []).filter((l) => l.trim());
		if (!body.length) continue;
		say(`\n  ### ${name} (${body.length} items, titles only)`);
		for (const l of body.slice(0, 12)) say(`  ${l.replace(/^[-*]\s*/, "").slice(0, 150)}${l.length > 150 ? " …" : ""}`);
		if (body.length > 12) say(`  … (+${body.length - 12})`);
	}
	// Identifiers worth grepping for: backticked code-like tokens in the sections that remove or change things.
	for (const body of Object.values(deltaText.level3)) {
		for (const l of body) {
			for (const m of l.matchAll(/`([^`\n]{2,80})`/g)) {
				const t = m[1].trim();
				if (/\s/.test(t) || /^[\d.]+$/.test(t) || /^v?\d+\.\d+/.test(t)) continue;
				if (/^[./~]/.test(t) || /\.(md|json|ts|js|mjs|txt|sh|cmd)$/i.test(t)) continue;
				const s = t.replace(/\(.*\)$/, "").replace(/\[\]$/, "");
				if (!/^[A-Za-z_$@][\w$@./-]*$/.test(s)) continue;
				deltaIdentifiers.add(s);
				const last = s.split(".").pop();
				if (last && last.length >= 3 && /^[A-Za-z_$][\w$]*$/.test(last)) deltaIdentifiers.add(last);
			}
		}
	}
	ok(`${deltaIdentifiers.size} identifier(s) to grep for: ${[...deltaIdentifiers].slice(0, 25).join(", ")}${deltaIdentifiers.size > 25 ? " …" : ""}`);
}

// ───────────────────────── 3. type delta ─────────────────────────
say(`\n## 3. Extension-facing type delta (.d.ts, removed/changed declarations only)`);
const removedIds = new Map(); // identifier -> Set(file)
const changedIds = new Map();
if (previous) {
	const typeLines = [];
	let changedFiles = 0;
	for (const pkg of HOST_PACKAGES) {
		const newRoot = path.join(INSTALL, "releases", current, "node_modules", "@earendil-works", pkg, "dist");
		const oldRoot = path.join(INSTALL, "releases", previous, "node_modules", "@earendil-works", pkg, "dist");
		if (!existsSync(newRoot) || !existsSync(oldRoot)) continue;
		const oldFiles = new Map(walk(oldRoot).filter((f) => f.endsWith(".d.ts")).map((f) => [path.relative(oldRoot, f), f]));
		const newFiles = new Map(walk(newRoot).filter((f) => f.endsWith(".d.ts")).map((f) => [path.relative(newRoot, f), f]));
		for (const relPath of new Set([...oldFiles.keys(), ...newFiles.keys()])) {
			const o = oldFiles.has(relPath) ? readText(oldFiles.get(relPath)).split(/\r?\n/) : [];
			const n = newFiles.has(relPath) ? readText(newFiles.get(relPath)).split(/\r?\n/) : [];
			const count = (arr) => {
				const m = new Map();
				for (const l of arr) if (l.trim()) m.set(l, (m.get(l) ?? 0) + 1);
				return m;
			};
			const oc = count(o);
			const nc = count(n);
			const removed = [...oc.keys()].filter((l) => !nc.has(l));
			const added = [...nc.keys()].filter((l) => !oc.has(l));
			if (!removed.length && !added.length) continue;
			if (!removed.length) continue; // additions cannot break existing code
			changedFiles++;
			typeLines.push(`## ${pkg}/dist/${relPath.split(path.sep).join("/")}`);
			for (const l of removed) typeLines.push(`-${l}`);
			for (const l of added) typeLines.push(`+${l}`);
			const KEYWORDS = new Set("if for while switch return export import declare class function const let var type interface enum new this super typeof keyof readonly static get set async default from as extends implements constructor private protected public abstract override in of else case do try catch finally throw void never string number boolean object unknown any true false null undefined".split(" "));
			const idents = (l) => {
				const out = new Set();
				const decl = /^\s*(?:export\s+)?declare\s+(?:const|let|var|function|class|interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(l);
				if (decl) out.add(decl[1]);
				const kw = /\b(?:function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(l);
				if (kw) out.add(kw[1]);
				const method = /^\s*(?:static\s+|readonly\s+|get\s+|set\s+|async\s+|\*\s*)*([A-Za-z_$][\w$]*)\??\s*\(/.exec(l);
				if (method) out.add(method[1]);
				const prop = /^\s*(?:readonly\s+)?([A-Za-z_$][\w$]*)\??\s*:/.exec(l);
				if (prop) out.add(prop[1]);
				const named = /export\s*\{([^}]*)\}/.exec(l);
				if (named) for (const part of named[1].split(",")) out.add(part.trim().split(/\s+as\s+/).pop());
				return [...out].filter((i) => i && !KEYWORDS.has(i));
			};
			const isDecl = (l) => /^\s*(?:export|declare|readonly|public|private|protected|static|abstract|override|get |set |async )/.test(l) || /^\s*[A-Za-z_$][\w$]*\??\s*\(/.test(l) || /^\s*(?:readonly\s+)?[A-Za-z_$][\w$]*\??\s*:/.test(l);
			const addedText = added.join("\n");
			for (const l of removed.filter(isDecl)) {
				for (const id of idents(l)) {
					const target = new RegExp(`\\b${escapeRe(id)}\\b`).test(addedText) ? changedIds : removedIds;
					if (!target.has(id)) target.set(id, new Set());
					target.get(id).add(`${pkg}/dist/${relPath.split(path.sep).join("/")}`);
				}
			}
		}
	}
	writeFileSync(path.join(REPORT_DIR, "types-delta.txt"), typeLines.join("\n") || "(no removed or changed declaration lines)");
	// A removed/changed name is worth grepping for when it is specific: camelCase or UPPER_CASE after the first
	// character, or a package specifier. All-lowercase members (status, headers, body) name too much to test.
	const specific = (id) => /[A-Z_]/.test(id.slice(1)) || id.startsWith("@") || /[./]/.test(id);
	ok(`${changedFiles} .d.ts file(s) with removed lines; identifiers removed=${removedIds.size}, changed=${changedIds.size}`);
	const all = new Set();
	for (const [id, files] of removedIds) {
		if (specific(id)) all.add(id);
		say(`  [info] type removed: ${id}  (${[...files].join(", ")})`);
	}
	for (const [id, files] of changedIds) {
		if (specific(id)) all.add(id);
		say(`  [info] type changed: ${id}  (${[...files].join(", ")})`);
	}
	for (const id of all) deltaIdentifiers.add(id);
} else {
	skip("type delta", "no previous release dir");
}

// ───────────────────────── 4. grep our config ─────────────────────────
say(`\n## 4. Our config vs removed/changed identifiers and version-pinned paths`);
const showLineText = (f) => /\.(ts|js|mjs|cjs|md|sh|ps1|cmd)$/i.test(f) || path.basename(f) === "pi";
say(`  scanned ${texts.size} text file(s): ${userExt.length} extension(s), ${[...texts.keys()].filter((f) => f.includes(`${path.sep}skills${path.sep}`)).length} skill file(s), plus config/launcher/theme files`);
if (deltaIdentifiers.size) {
	let referenced = 0;
	for (const id of [...deltaIdentifiers].sort()) {
		const re = new RegExp(/^\w+$/.test(id) ? `\\b${escapeRe(id)}\\b` : escapeRe(id));
		const hits = [];
		for (const [f, ls] of texts) for (let i = 0; i < ls.length; i++) if (re.test(ls[i])) hits.push(`${rel(f)}:${i + 1}${showLineText(f) ? `  ${ls[i].trim().slice(0, 140)}` : ""}`);
		if (!hits.length) continue;
		referenced++;
		const inRemoved = removedIds.has(id);
		const inChanged = changedIds.has(id);
		mark(inRemoved ? "FAIL" : inChanged ? "WARN" : "INFO", 4, `${inRemoved ? "removed" : inChanged ? "changed" : "mentioned"} identifier referenced: ${id}`, hits.slice(0, 8).map((h) => `    ${h}`).join("\n"));
	}
	if (!referenced) ok(`none of the ${deltaIdentifiers.size} identifier(s) is referenced anywhere in the scanned config`);
}
let pinned = 0;
for (const [f, ls] of texts) {
	for (let i = 0; i < ls.length; i++) {
		for (const m of ls[i].matchAll(/releases[\\/]+(\d+\.\d+\.\d+)/g)) {
			if (m[1] !== current) {
				pinned++;
				mark("WARN", 4, `version-pinned install path: ${rel(f)}:${i + 1}`, `points at release ${m[1]}, current is ${current}`);
			}
		}
	}
}
if (!pinned) ok("no path pinned to an old release dir");

// ───────────────────────── 5. schema validation ─────────────────────────
say(`\n## 5. Config files against the schemas of ${current}`);
const schemasDir = path.join(curPkg, "schemas");
let ajv;
try {
	const req = createRequire(path.join(NPM, "package.json"));
	const mod = req("ajv/dist/2020");
	const Ajv = mod.default ?? mod;
	ajv = new Ajv({ strict: false, allErrors: true });
} catch {
	/* falls back to "skipped" below */
}
const validateWithAjv = (label, schemaFile, file) => {
	const data = readJson(file);
	if (!data) return mark("FAIL", 5, `${label}: not readable as JSON`, rel(file));
	delete data.$schema;
	let validate;
	try {
		validate = ajv.compile(readJson(path.join(schemasDir, schemaFile)));
	} catch (e) {
		return skip(`${label} (ajv)`, `schema ${schemaFile} does not compile: ${String(e.message).slice(0, 120)}`);
	}
	if (validate(data)) return ok(`${label}: valid`);
	mark("FAIL", 5, `${label}: invalid`, validate.errors.slice(0, 10).map((e) => `${e.instancePath} ${e.message}`).join("\n"));
};
if (existsSync(modelsPath)) {
	// pi validates models.json itself with its TypeBox schema; ask pi's own loader first.
	let piError;
	let viaPi = false;
	try {
		const mod = await import(pathToFileURL(path.join(curPkg, "dist/core/model-config.js")).href);
		if (mod.ModelConfig?.load) {
			viaPi = true;
			piError = (await mod.ModelConfig.load(modelsPath)).error ?? null;
		}
	} catch {
		/* internal module shape changed */
	}
	if (viaPi) {
		if (piError) mark("FAIL", 5, "models.json: pi reports a schema error", String(piError).split("\n").slice(0, 12).join("\n"));
		else ok("models.json: valid (checked by pi's own ModelConfig.load)");
	} else if (ajv) validateWithAjv("models.json", "models.schema.json", modelsPath);
	else skip("models.json", "pi's model-config module not importable and ajv absent from the package tree");
} else say("  [info] models.json: absent");
if (existsSync(path.join(AGENT, "settings.json"))) {
	if (ajv) validateWithAjv("settings.json", "settings.schema.json", path.join(AGENT, "settings.json"));
	else skip("settings.json", "ajv absent from the package tree");
} else say("  [info] settings.json: absent");
const themes = walk(path.join(AGENT, "themes")).filter((f) => f.endsWith(".json"));
for (const t of themes) {
	if (ajv) validateWithAjv(`themes/${path.basename(t)}`, "theme.schema.json", t);
	else skip(`themes/${path.basename(t)}`, "ajv absent from the package tree");
}

// ───────────────────────── 6. dead settings keys ─────────────────────────
say(`\n## 6. settings.json keys unknown to ${current} (pi does not validate settings: stale keys live on silently)`);
const settingsSchema = readJson(path.join(schemasDir, "settings.schema.json"));
if (settings && settingsSchema?.properties) {
	const deltaProse = Object.values(deltaText.level3).flat().join("\n");
	for (const key of Object.keys(settings)) {
		if (key in settingsSchema.properties) continue;
		const hit = deltaIdentifiers.has(key) || removedIds.has(key) || new RegExp(`\\b${escapeRe(key)}\\b`).test(deltaProse);
		mark(hit ? "WARN" : "INFO", 6, `top-level key "${key}" is not a pi setting`, hit ? "named in this release's delta — probably removed; delete it after confirming" : "extension-owned namespace or leftover; pi preserves it (additionalProperties: true)");
	}
	if (Object.keys(settings).every((k) => k in settingsSchema.properties)) ok("every top-level key is a known pi setting");
} else skip("dead settings keys", "settings.json or settings.schema.json unreadable");

// ───────────────────────── 7. packages ─────────────────────────
say(`\n## 7. Packages`);
for (const name of npmNames) {
	const pj = readJson(path.join(NPM, "node_modules", ...name.split("/"), "package.json"));
	if (!pj) {
		mark("FAIL", 7, `package ${name}: not installed under ${rel(NPM)}`);
		continue;
	}
	const host = Object.keys(pj.dependencies ?? {}).filter((d) => d.startsWith("@earendil-works/"));
	if (host.length) mark("FAIL", 7, `package ${name}@${pj.version} lists host packages in dependencies`, `${host.join(", ")} — pi warns; ask the maintainer for peerDependencies`);
	const peers = Object.keys(pj.peerDependencies ?? {}).filter((d) => d.startsWith("@earendil-works/"));
	say(`  [info] ${name}@${pj.version}  peerDependencies on host: ${peers.map((d) => `${d} (${pj.peerDependencies[d]})`).join(", ") || "(none)"}`);
}
const stale = [];
const hostDir = path.join(NPM, "node_modules", "@earendil-works");
for (const pkg of existsSync(hostDir) ? readdirSync(hostDir).sort() : []) {
	const v = readJson(path.join(NPM, "node_modules", "@earendil-works", pkg, "package.json"))?.version;
	if (v && v !== current) stale.push(`${pkg}@${v}`);
}
if (!stale.length) ok(`no physical copies of @earendil-works/* other than ${current} in the package tree`);
else {
	// Copies are inert while every host import of every package is covered by pi's jiti alias map.
	const aliasKeys = (() => {
		const loader = readText(path.join(curPkg, "dist/core/extensions/loader.js"));
		const block = /_aliases\s*=\s*\{([\s\S]*?)\n\s*\};/.exec(loader)?.[1];
		if (block) return new Set([...block.matchAll(/^\s*"([^"]+)"\s*:/gm)].map((m) => m[1]));
		const virt = readText(path.join(curPkg, "dist/core/extensions/virtual-modules.js"));
		return new Set([...virt.matchAll(/"(@earendil-works\/[^"]+)"\s*:/g)].map((m) => m[1]));
	})();
	if (!aliasKeys.size) skip("alias coverage", "could not read pi's jiti alias map from dist/core/extensions/loader.js");
	const uncovered = new Map(); // "name: spec" -> Set(file)
	if (aliasKeys.size) {
		for (const name of npmNames) {
			const dir = path.join(NPM, "node_modules", ...name.split("/"));
			// Import-like occurrences only: a package's own alias table (object keys) is data, not an import.
			const importRe = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'](@earendil-works\/[a-z0-9-]+(?:\/[a-z0-9./-]+)?)["']/g;
			for (const f of walk(dir).filter((x) => /\.(js|mjs|cjs|ts)$/i.test(x))) {
				for (const m of readText(f).matchAll(importRe)) {
					const spec = m[1];
					if ([...aliasKeys].some((k) => spec === k || spec.startsWith(`${k}/`))) continue;
					const key = `${name}: ${spec}`;
					if (!uncovered.has(key)) uncovered.set(key, new Set());
					uncovered.get(key).add(rel(f));
				}
			}
		}
	}
	if (uncovered.size) mark("FAIL", 7, `stale host copies ${stale.join(", ")} AND host imports outside pi's alias map`, `${[...uncovered].map(([k, fs]) => `    ${k}  (${[...fs].join(", ")})`).join("\n")}\n    these imports resolve to the stale copy, not to pi ${current}`);
	else mark("WARN", 7, `stale auto-installed peer copies in the package tree: ${stale.join(", ")}`, `inert: every host import of the configured packages is covered by pi's jiti alias map (verified above). To purge: delete ${rel(NPM)}/node_modules and package-lock.json, then \`pi update --extensions\` (network)`);
}
if (!args.has("--no-registry")) {
	const installed = npmNames.map((name) => ({ name, version: readJson(path.join(NPM, "node_modules", ...name.split("/"), "package.json"))?.version }));
	const newer = [];
	for (const { name, version } of installed) {
		const latest = await new Promise((resolve) => {
			// npm.cmd cannot be spawned without a shell (EINVAL); run npm's cli.js with this node instead.
			const npmCli = [path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"), "C:/Program Files/nodejs/node_modules/npm/bin/npm-cli.js"].find((p) => existsSync(p));
			const c = npmCli ? spawn(process.execPath, [npmCli, "view", name, "version", "--json"], { cwd: HOME, timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] }) : spawn("cmd.exe", ["/d", "/s", "/c", `npm view "${name}" version --json`], { cwd: HOME, timeout: 20_000, stdio: ["ignore", "pipe", "pipe"] });
			let out = "";
			let err = "";
			c.stdout.on("data", (d) => (out += d));
			c.stderr.on("data", (d) => (err += d));
			c.on("error", () => resolve(undefined));
			c.on("close", () => resolve(out.trim().replace(/"/g, "") || undefined));
		});
		if (!latest) skip(`registry check ${name}`, "npm view returned nothing (offline?)");
		else if (latest !== version) newer.push(`${name}: installed ${version}, latest ${latest}`);
	}
	if (installed.length && !skipped.some((s) => s.startsWith("registry check"))) {
		if (newer.length) mark("WARN", 7, `newer package version(s) on npm`, `${newer.join("; ")} — check the package changelog for pi ${current} support, then \`pi update <source>\` (ask first)`);
		else ok(`installed = latest on npm: ${installed.map((i) => `${i.name}@${i.version}`).join(", ")}`);
	}
}

} // fullChecks (steps 2–7)

// ───────────────────────── 8. smoke run ─────────────────────────
say(`\n## 8. Smoke run: pi --mode rpc --no-session --offline (loads everything, no model call)`);
const smokeCwd = path.join(REPORT_DIR, "cwd");
mkdirSync(smokeCwd, { recursive: true });
if (args.has("--no-smoke")) skip("smoke run", "--no-smoke");
else {
	const env = { ...process.env };
	for (const k of ["PI_SESSION_FILE", "PI_SESSION_ID", "PI_MODEL", "PI_PROVIDER", "PI_REASONING_LEVEL"]) delete env[k];
	const launcher = path.join(AGENT, "bin", "pi-launcher.js");
	const cliArgs = ["--mode", "rpc", "--no-session", "--offline"];
	const child = existsSync(launcher) ? spawn(process.execPath, [launcher, ...cliArgs], { cwd: smokeCwd, env, stdio: ["pipe", "pipe", "pipe"] }) : spawn("pi", cliArgs, { cwd: smokeCwd, env, stdio: ["pipe", "pipe", "pipe"], shell: true });
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stderr.setEncoding("utf8");
	child.stdout.on("data", (d) => (stdout += d));
	child.stderr.on("data", (d) => (stderr += d));
	// If this script is interrupted, take pi down with it (stdin EOF also asks pi to shut down).
	for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => {
		child.kill();
		process.exit(130);
	});
	process.on("exit", () => child.kill());
	const closed = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
	const timer = setTimeout(() => child.kill(), SMOKE_TIMEOUT_MS);
	const answered = new Promise((resolve) => {
		const seen = new Set();
		child.stdout.on("data", (d) => {
			for (const c of SMOKE_COMMANDS) if (d.includes(`"command":"${c}"`)) seen.add(c);
			if (seen.size === SMOKE_COMMANDS.length) resolve("answered");
		});
		setTimeout(() => resolve("30s wait"), 30_000);
		child.on("close", () => resolve("exited"));
	});
	child.stdin.on("error", () => {});
	try {
		child.stdin.write(SMOKE_COMMANDS.map((c, i) => JSON.stringify({ id: `r${i}`, type: c })).join("\n") + "\n");
	} catch {
		/* process already gone; the close event carries the exit code */
	}
	const how = await answered;
	child.stdin.end();
	const exit = await closed;
	clearTimeout(timer);
	writeFileSync(path.join(REPORT_DIR, "smoke-stdout.jsonl"), stdout);
	writeFileSync(path.join(REPORT_DIR, "smoke-stderr.txt"), stderr);
	say(`  exit code ${exit.code}${exit.signal ? ` (${exit.signal})` : ""}; stdin closed after: ${how}`);
	if (exit.code !== 0) mark("FAIL", 8, `pi exited with code ${exit.code}`, "see smoke-stderr.txt in the report dir");
	const records = stdout.split(/\r?\n/).filter((l) => l.startsWith("{")).map((l) => {
		try {
			return JSON.parse(l);
		} catch {
			return undefined;
		}
	}).filter(Boolean);
	const responses = new Map(records.filter((r) => r.type === "response").map((r) => [r.command, r]));
	for (const c of SMOKE_COMMANDS) {
		const r = responses.get(c);
		if (!r) mark("FAIL", 8, `RPC command ${c}: no response`);
		else if (!r.success) mark("FAIL", 8, `RPC command ${c}: ${r.error}`);
	}
	if (responses.get("get_state")?.success) ok(`get_state: model ${responses.get("get_state").data.model?.provider ?? "?"}/${responses.get("get_state").data.model?.id ?? "?"}, sessionFile ${responses.get("get_state").data.sessionFile ?? "(in-memory)"}`);
	const diag = stderr.trim();
	if (diag) mark("WARN", 8, "pi wrote diagnostics to stderr", diag.split(/\r?\n/).slice(0, 30).join("\n"));
	else ok("stderr is empty: no extension, package or models.json diagnostics");
	const commands = responses.get("get_commands")?.data?.commands ?? [];
	const byPath = new Map();
	for (const c of commands) {
		const p = c.sourceInfo?.path ?? "(no path)";
		if (!byPath.has(p)) byPath.set(p, []);
		byPath.get(p).push(c.name);
	}
	if (responses.get("get_commands")?.success) {
		ok(`${commands.length} command(s) registered in total`);
		for (const name of npmNames) {
			// A package is alive when anything of its shows up: a command or a skill command from under its directory.
			const prefix = path.join(`${path.sep}node_modules`, ...name.split("/")) + path.sep;
			const n = commands.filter((c) => c.sourceInfo?.path?.includes(prefix)).length;
			if (n) say(`  [info] package ${name}: ${n} command(s)/skill(s)`);
			else mark("WARN", 8, `package ${name} registered neither a command nor a skill`, "expected only for a tools-only extension; then the empty stderr above is the proof it loaded");
		}
		for (const f of userExt) {
			const names = byPath.get(f);
			if (!names) mark("WARN", 8, `extension ${rel(f)} registered no command`, "fine if it registers none; otherwise it failed to load — check the stderr above");
			else say(`  [info] ${path.basename(f)}: /${names.join(" /")}`);
		}
		const skillFiles = [...texts.keys()].filter((f) => path.basename(f) === "SKILL.md" && (f.startsWith(path.join(AGENT, "skills")) || f.startsWith(path.join(HOME, ".agents", "skills"))));
		const missing = skillFiles.filter((f) => !commands.some((c) => c.name === `skill:${path.basename(path.dirname(f))}`)).map((f) => rel(f));
		if (!missing.length) ok(`${skillFiles.length} skill(s) all exposed as skill: commands`);
		else mark("WARN", 8, "skill(s) not exposed as commands", missing.join("\n"));
	}
	const models = responses.get("get_available_models")?.data?.models ?? [];
	if (responses.get("get_available_models")?.success) {
		const wanted = new Set();
		if (settings?.defaultProvider && settings.defaultModel) wanted.add(`${settings.defaultProvider}/${settings.defaultModel}`);
		for (const id of settings?.enabledModels ?? []) wanted.add(id);
		const sub = settings?.subagents ?? {};
		if (typeof sub.defaultModel === "string") wanted.add(sub.defaultModel);
		for (const o of Object.values(sub.agentOverrides ?? {})) if (o?.model) wanted.add(o.model);
		for (const scope of ["main", "children"]) if (sub.watchdog?.[scope]?.model) wanted.add(sub.watchdog[scope].model);
		for (const [provider, p] of Object.entries(readJson(modelsPath)?.providers ?? {})) for (const m of p.models ?? []) wanted.add(`${provider}/${m.id}`);
		const missing = [];
		for (const id of wanted) {
			const slash = id.indexOf("/");
			const provider = id.slice(0, slash);
			const model = id.slice(slash + 1); // model ids may themselves contain "/"
			if (!models.some((m) => m.provider === provider && m.id === model)) missing.push(id);
		}
		if (!missing.length) ok(`all ${wanted.size} model(s) referenced by settings.json/models.json are available (${models.length} total)`);
		else mark("WARN", 8, "model(s) referenced in settings not available", `${missing.join(", ")} — provider not logged in, catalog offline, or id renamed`);
	}
}

// ───────────────────────── 9. verdict ─────────────────────────
say(`\n## VERDICT`);
say(`  FAIL: ${counts.FAIL}   WARN: ${counts.WARN}   skipped steps: ${skipped.length}`);
for (const f of findings) say(`  ${f.level} [step ${f.step}] ${f.msg}`);
for (const s of skipped) say(`  SKIPPED ${s}`);
say(counts.FAIL ? "  → NOT compatible as-is: fix the FAIL items" : skipped.length ? "  → no failures, but some checks did not run — say so" : "  → compatible");
say(`  report: ${rel(REPORT_DIR)}`);
writeFileSync(path.join(REPORT_DIR, "report.txt"), lines.join("\n"));
process.exit(counts.FAIL ? 1 : 0);
