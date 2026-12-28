// Обзор сессий pi за период: стоимость, ходы, ошибки инструментов, дорогие вызовы, сообщения пользователя.
// Usage: node overview.js <sinceISO> [file...]   (без файлов — все главные сессии ~/.pi/agent/sessions/*/*.jsonl новее <sinceISO>)
// Вывод: таблица на stdout, полный разбор — JSON в файл $OUT (по умолчанию %TEMP%/retro-overview.json).
const fs = require("fs");
const readline = require("readline");
const since = new Date(process.argv[2]).getTime();
if (!process.argv[2]) { console.error("usage: node overview.js <sinceISO> [file...]"); process.exit(2); }
const os = require("os"), path = require("path");
const sessionsDir = path.join(os.homedir(), ".pi", "agent", "sessions");
let files = process.argv.slice(3);
if (!files.length) {
  files = [];
  for (const d of fs.readdirSync(sessionsDir)) {
    const p = path.join(sessionsDir, d);
    if (!fs.statSync(p).isDirectory()) continue;
    for (const f of fs.readdirSync(p)) if (f.endsWith(".jsonl") && fs.statSync(path.join(p, f)).mtimeMs >= since) files.push(path.join(p, f));
  }
}

const trunc = (s, n) => (typeof s === "string" ? s.replace(/\s+/g, " ").slice(0, n) : JSON.stringify(s).slice(0, n));
const textOf = (content) =>
  Array.isArray(content) ? content.filter((c) => c.type === "text").map((c) => c.text).join("\n") : String(content ?? "");

async function scan(file) {
  const s = { file, cwd: "", models: new Set(), start: 0, end: 0, user: 0, assistant: 0, tools: {}, errors: 0, errByTool: {},
    cost: 0, inTok: 0, outTok: 0, cacheRead: 0, bigResults: [], failCmds: {}, editFails: 0, compactions: 0, custom: {},
    userMsgs: [], sysPromptLen: 0, searchCalls: 0, lastAssistant: "", firstUser: "", types: {}, otherRoles: {}, errSamples: [] };
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    s.types[o.type] = (s.types[o.type] || 0) + 1;
    const ts = o.timestamp ? Date.parse(o.timestamp) : 0;
    if (ts && ts < since) continue;
    if (ts) { if (!s.start || ts < s.start) s.start = ts; if (ts > s.end) s.end = ts; }
    if (o.type === "session") s.cwd = o.cwd;
    if (o.type === "model_change") s.models.add(o.provider + "/" + o.modelId);
    if (o.type === "compaction") s.compactions++;
    if (o.type === "custom") s.custom[o.customType || o.name || "?"] = (s.custom[o.customType || o.name || "?"] || 0) + 1;
    if (o.type !== "message") continue;
    const m = o.message; if (!m) continue;
    const t = Date.parse(o.timestamp) || 0;
    if (m.role === "system") {
      const secs = m.sections || {};
      const len = Object.values(secs).map((v) => (typeof v === "string" ? v.length : JSON.stringify(v || "").length)).reduce((a, b) => a + b, 0);
      if (len > s.sysPromptLen) s.sysPromptLen = len;
      continue;
    }
    if (m.role === "user") {
      s.user++;
      const txt = textOf(m.content);
      if (!s.firstUser) s.firstUser = trunc(txt, 160);
      s.userMsgs.push({ t, txt });
      continue;
    }
    if (m.role === "assistant") {
      s.assistant++;
      const u = m.usage || {};
      s.cost += u.cost?.total || 0; s.inTok += u.input || 0; s.outTok += u.output || 0; s.cacheRead += u.cacheRead || 0;
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c.type === "text") s.lastAssistant = trunc(c.text, 200);
        if (c.type !== "toolCall") continue;
        s.tools[c.name] = (s.tools[c.name] || 0) + 1;
        const a = c.arguments || {};
        if (c.name === "bash" && /\b(rg|grep -r|find)\b/.test(a.command || "")) s.searchCalls++;
      }
      continue;
    }
    if (m.role === "toolResult") {
      const txt = textOf(m.content);
      const size = txt.length + (Array.isArray(m.content) ? m.content.length : 0);
      const isErr = !!m.isError || /^\s*(Error|ERR:|Traceback|Command exited with code [1-9]|Script error|No such file|Text to find not found|edit.*not found)/i.test(txt) || /No tool calls were made/.test(txt);
      const tn = m.toolName || m.tool_name || "?";
      if (size > 30000) s.bigResults.push({ size, tool: tn, head: trunc(txt, 100) });
      if (isErr) {
        s.errors++; s.errByTool[tn] = (s.errByTool[tn] || 0) + 1;
        if (s.errSamples.length < 12) s.errSamples.push(trunc(txt, 220));
      }
      continue;
    }
    s.otherRoles[m.role] = (s.otherRoles[m.role] || 0) + 1;
  }
  return s;
}

(async () => {
  const out = [];
  for (const f of files) { try { out.push(await scan(f)); } catch (e) { out.push({ file: f, err: String(e) }); } }
  fs.writeFileSync(process.env.OUT || path.join(os.tmpdir(), "retro-overview.json"), JSON.stringify(out, null, 1));
  // Summary table
  for (const s of out) {
    if (s.err) { console.log("ERR", s.file, s.err); continue; }
    const dur = ((s.end - s.start) / 60000).toFixed(0);
    const top = Object.entries(s.tools).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v}`).join(" ");
    console.log(`\n## ${s.file.replace(/^.*sessions[\\/]/, "")}`);
    console.log(`cwd=${s.cwd} models=${[...s.models].join(",")} dur=${dur}m user=${s.user} asst=${s.assistant} errors=${s.errors} ${JSON.stringify(s.errByTool)} cost=$${s.cost.toFixed(2)} in=${s.inTok} cacheRead=${s.cacheRead} out=${s.outTok} compactions=${s.compactions} sysPrompt=${s.sysPromptLen} search=${s.searchCalls}`);
    console.log(`tools: ${top}`);
    console.log(`custom: ${JSON.stringify(s.custom)} other: ${JSON.stringify(s.otherRoles)}`);
    console.log(`firstUser: ${s.firstUser}`);
    console.log(`lastAsst: ${s.lastAssistant}`);
    if (s.bigResults.length) console.log(`bigResults(${s.bigResults.length}): ${s.bigResults.sort((a, b) => b.size - a.size).slice(0, 3).map((b) => b.size + ":" + b.tool + ":" + b.head).join(" | ")}`);
    s.userMsgs.forEach((u, i) => console.log(`  U${i + 1} ${u.txt.slice(0, 260)}`));
  }
})();
