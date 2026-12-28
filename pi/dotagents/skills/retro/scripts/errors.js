// Классы ошибок инструментов, повторённые команды и перечитанные файлы за период.
// Usage: node errors.js <sinceISO> [file...]   (без файлов — как в overview.js)
// Примеры ошибок, неудачные edit и реплики пользователя — JSON в $OUT (по умолчанию %TEMP%/retro-errors.json).
const fs = require("fs");
const readline = require("readline");
const os = require("os"), path = require("path");
if (!process.argv[2]) { console.error("usage: node errors.js <sinceISO> [file...]"); process.exit(2); }
const since = Date.parse(process.argv[2]);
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
const textOf = (c) => (Array.isArray(c) ? c.filter((x) => x.type === "text").map((x) => x.text).join("\n") : String(c ?? ""));
const trunc = (s, n) => s.replace(/\s+/g, " ").slice(0, n);

(async () => {
  const agg = { errClass: {}, errEx: {}, repCmds: [], repReads: [], editFailEx: [], userCorrections: [], psInvocations: 0, inlineNodeE: 0, heredoc: 0 };
  for (const file of files) {
    const calls = {}; // id -> {name, args}
    const cmdCount = {}; const readCount = {};
    const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
    let prevUser = null;
    for await (const line of rl) {
      let o; try { o = JSON.parse(line); } catch { continue; }
      const ts = o.timestamp ? Date.parse(o.timestamp) : 0; if (ts && ts < since) continue;
      if (o.type !== "message") continue;
      const m = o.message; if (!m) continue;
      const short = file.replace(/^.*\/(\d{4}-\d\d-\d\dT[\d-]+Z)_.*/, "$1");
      if (m.role === "assistant") {
        for (const c of Array.isArray(m.content) ? m.content : []) {
          if (c.type !== "toolCall") continue;
          calls[c.id] = c;
          const a = c.arguments || {};
          if (c.name === "bash") {
            const cmd = String(a.command || "");
            if (/pwsh /.test(cmd)) agg.psInvocations++;
            if (/node -e /.test(cmd)) agg.inlineNodeE++;
            if (/<<\s*['"]?EOF/.test(cmd)) agg.heredoc++;
            const key = trunc(cmd.replace(/\/tmp\/tmp\.[A-Za-z0-9]+/g, "TMP"), 140);
            (cmdCount[key] = cmdCount[key] || { n: 0, errs: 0, cmd }).n++;
          }
          if (c.name === "read") { const k = a.path; readCount[k] = (readCount[k] || 0) + 1; }
        }
      } else if (m.role === "toolResult") {
        const txt = textOf(m.content);
        const call = calls[m.toolCallId];
        const isErr = !!m.isError || /^\s*(Error|ERR:|Traceback|Command exited with code [1-9]|Script error|No such file|Text to find not found)/i.test(txt);
        if (isErr) {
          let cls;
          const mm = txt.match(/Command exited with code (\d+)/);
          if (/No tool calls were made|api is not initialized|ReferenceError|TypeError|SyntaxError/.test(txt)) cls = "codemode-js:" + (txt.match(/(ReferenceError|TypeError|SyntaxError|api is not initialized|No tool calls)/)?.[1]);
          else if (/No such file|ENOENT/.test(txt)) cls = "enoent";
          else if (/Text to find not found|oldText|not found in/i.test(txt) && call?.name === "edit") cls = "edit-notfound";
          else if (/MethodInvocationException|PowerShell|pwsh|ParserError|NotSpecified: /.test(txt)) cls = "powershell";
          else if (/bad option|unknown option|unrecognized option|extra operands|unexpected argument/i.test(txt)) cls = "msys-argv-mangling";
          else if (/syntax error|attempt to|stack traceback|\.lua:\d+:/.test(txt)) cls = "lua-runtime";
          else if (/npm ERR|ERR_MODULE|Cannot find module|TS\d{4}|ELIFECYCLE/.test(txt)) cls = "node-build";
          else if (/timed out|Timeout|ETIMEDOUT|ECONN|fetch failed|403|429/.test(txt)) cls = "network-timeout";
          else if (mm) cls = "exit" + (mm[1] === "1" ? "1(grep/no-match/test-fail?)" : mm[1]);
          else cls = "other";
          agg.errClass[cls] = (agg.errClass[cls] || 0) + 1;
          (agg.errEx[cls] = agg.errEx[cls] || []).push(`[${short}] ${call?.name}: ${trunc((call?.arguments?.command || call?.arguments?.path || JSON.stringify(call?.arguments || "")).slice(0, 160), 160)} => ${trunc(txt, 200)}`);
          if (call?.name === "bash") { const key = trunc(String(call.arguments.command || "").replace(/\/tmp\/tmp\.[A-Za-z0-9]+/g, "TMP"), 140); if (cmdCount[key]) cmdCount[key].errs++; }
          if (call?.name === "edit") agg.editFailEx.push(`[${short}] ${trunc(JSON.stringify(call.arguments.edits?.[0]?.oldText || ""), 100)} => ${trunc(txt, 160)}`);
        }
      } else if (m.role === "user") {
        const t = textOf(m.content);
        if (/\b(нет|не так|стоп|опять|неправильно|не то|why|нет,|не нужно|зачем|wrong|стоп)\b/i.test(t) && !/^<skill/.test(t)) agg.userCorrections.push(`[${short}] ${trunc(t, 330)}`);
      }
    }
    const short = file.replace(/^.*\/(\d{4}-\d\d-\d\dT[\d-]+Z)_.*/, "$1");
    for (const [k, v] of Object.entries(cmdCount)) if (v.n >= 3) agg.repCmds.push({ n: v.n, errs: v.errs, s: short, cmd: k });
    for (const [k, v] of Object.entries(readCount)) if (v >= 3) agg.repReads.push({ n: v, s: short, path: k });
  }
  console.log("ERR CLASSES", JSON.stringify(agg.errClass, null, 1));
  console.log("\nREPEATED CMDS (>=3):"); agg.repCmds.sort((a, b) => b.n - a.n).slice(0, 40).forEach((r) => console.log(`${r.n}x errs=${r.errs} ${r.s} :: ${r.cmd}`));
  console.log("\nREPEATED READS (>=3):"); agg.repReads.sort((a, b) => b.n - a.n).slice(0, 40).forEach((r) => console.log(`${r.n}x ${r.s} :: ${r.path}`));
  console.log("\nPS invocations:", agg.psInvocations, "inline node -e:", agg.inlineNodeE, "heredocs:", agg.heredoc);
  fs.writeFileSync(process.env.OUT || path.join(os.tmpdir(), "retro-errors.json"), JSON.stringify({ errEx: agg.errEx, editFailEx: agg.editFailEx, userCorrections: agg.userCorrections }, null, 1));
  console.log("\nUSER CORRECTIONS:"); agg.userCorrections.forEach((u) => console.log(u));
})();
