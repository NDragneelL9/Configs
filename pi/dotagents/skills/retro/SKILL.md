---
name: retro
description: "Retrospective on pi coding sessions of a period: reads session logs (~/.pi/agent/sessions), Configs drift and the subagent watchdog, then proposes improvements to the agent's environment (steering files, checks, skills, tooling). Use for «retro», «ретро по сессиям недели», weekly review, «что улучшить в конфигурации агента»."
---

# Retro

The user asked for a **retrospective**: you suggest improvements to the coding agent's **environment** so future runs go better. Evidence first — every candidate names the session, count or diff it rests on.

## Steps

1. **Style guide.** Read `~/.agents/skills/writing-for-agents/SKILL.md` before writing any proposed change to a skill, `AGENTS.md` or doc. Done when the guide is read.

2. **Sources.** Done when each of a–c has been read.

   a. **Session logs** — two scripts over the period (default: all main sessions under `~/.pi/agent/sessions/*/*.jsonl`, no subagent artifacts):

   ```bash
   node ~/.agents/skills/retro/scripts/overview.js <sinceISO>   # per session: cost, turns, errors by tool, big results, user messages
   node ~/.agents/skills/retro/scripts/errors.js <sinceISO>     # error classes, commands repeated ≥3×, files re-read ≥3×
   ```

   Read both outputs; samples (error texts, failed `edit`, user replies) are in the JSON named in the header of each script (`$OUT`).

   b. **Configs drift**: `bash D:/GitHub/Configs/pi/backup.sh --check` and `bash D:/GitHub/Configs/sync.sh --check` — setup changes that never reached the backup; they belong in the findings.

   c. **Watchdog**: in codemode `tools.subagent_watchdog({ op: "status" })` (find it with `searchTools("watchdog", { namespace: "subagents" })`). Its findings from the period's other sessions are persisted nowhere — name that gap in the report.

3. **Candidates**, by category. A category earns its place only with a fact from step 2 behind it.

   - **Navigation**: hard to find the right file; hidden dependencies; a **navigation pointer** would help.
   - **Automated checks**: a mistake a check could have caught. Read the repo's own check command first (`package.json` scripts, CI workflow): an existing check that sits unwired is the finding. A repo with no **guardrail** (no pre-commit hook, no CI job) is a finding only for a repo that is published or shared — local projects are the operator's call.
   - **Coding standards**: a **mechanical** violation (fixed syntactic pattern, banned API, file-location rule) gets a deterministic check in the repo's own tooling; `CODING_STANDARDS.md` keeps only **judgement calls**.
   - **Global AGENTS.md**: steering that belongs in checks or standards; a file too large to stay legible.
   - **Tool economy**: expensive calls — one file re-read many times, a tool whose output is mostly boilerplate, a repeated command that a script would replace.
   - **No-ops**: instructions that do not change behaviour against the default.
   - **Information access**: a fact the agent could not reach and needed.

4. **Report**: candidates by severity; each with evidence, the change, and where it lands. Ask the operator to pick. Done when the operator has picked.

5. **Land and snapshot**: after the picked changes are in — `bash D:/GitHub/Configs/pi/backup.sh`, then `git -C D:/GitHub/Configs add pi && git commit -m "pi: snapshot after retro <date>"`; the push runs only after the operator confirms it in this session.

## Reference

### Implementation vs Review

Implementation agents carry the most **context pressure**: exploration, code, debugging. Review agents get a diff and no exploration — so standards are imposed at review, not during implementation.

### Files

- `AGENTS.md` / `CLAUDE.md`: always in context — **navigation pointers** only.
- `CODING_STANDARDS.md`: read at review. Add pointers to docs folders past ~1,000 lines.
- Docs: reference material reached by a pointer; look for an existing doc before writing one.
- Skills: for docs whose description must sit in context, and for user-invoked commands — written by `writing-for-agents`.
