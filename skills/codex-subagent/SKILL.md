---
name: codex-subagent
description: Delegate coding, debugging, review, or analysis tasks to an independent Codex subagent via `subagent_codex` over the official Codex app-server protocol with live side-pane monitoring (`subagent_codex_monitor`), Gemini-led architecture specs, direct `workspace-write` implementation (and `read-only` code reviews), short-window checkpoints (`waitMs`), mid-turn steering (`steer`), persistent threads (`sessionKey` / `threadId`), context compaction (`compact`), thread branching (`fork`), and strict Antigravity acceptance verification. Use when outsourcing implementation, refactoring, test writing, or independent code review to Codex without losing visibility or letting Codex drift.
---

# Transparent Antigravity + Codex Workflow (`codex-subagent`)

Antigravity (Gemini) owns architecture, module boundaries, interface contracts, live supervision, and final acceptance.
Codex (`codex app-server --stdio` via MCP server `codex-subagent_codex-subagent`) executes scoped implementation or review tasks directly with full live telemetry so it is never a black box.

## Standard 4-Phase Anti-Drift Workflow

### Phase 0: Open 3-Way Collaboration Group (`subagent_codex_monitor`)
- Before or alongside delegating any non-trivial Codex task, call `subagent_codex_monitor` (passing `{ cwd }` when known, or `{}`) on `codex-subagent_codex-subagent` so Antigravity opens the **Codex 研发群** side pane (users can also open it anytime from the side pane `+` menu).
- The side pane is a WeChat-style 3-way group chat (**你 / 哈基米 / 啥子龙**) with room switching, workspace & persistent-session drawer, live running Codex bubbles (plan steps, file diffs `+added -deleted` with click-to-open, collapsible execution details, cancel), direct `@啥子龙` messaging/steering, one-click `@哈基米验收`, and synced **Model & Reasoning Effort** selectors.
- **Group Chat Sync & Team Chemistry Discipline**:
  - The plugin's `hooks.json` automatically mirrors Antigravity main-chat user messages into that conversation's group chat room. Codex session keys used in one Antigravity conversation share one room.
  - Pass the optional `conversationId` to `subagent_codex_monitor` or `subagent_codex_chat` to target a specific Antigravity conversation.
  - `subagent_codex` dispatches, `steer`s, and Codex completion results are automatically recorded in the group chat.
  - During 45s checkpoints, when meaningful progress happens (key files written, tests started, or steering needed), post a brief, natural live check-in to the group via `subagent_codex_chat` (`kind: "status"`) so the user can follow progress inside the chat without noisy spam.
  - After auditing `git diff` and running tests/builds yourself, post a concise review verdict back to the group via `subagent_codex_chat` (`kind: "review"`)—briefly acknowledge real highlights when warranted and note any fixes plainly, keeping it natural without forced praise. When replying to a `[研发群消息]`, also sync your concise reply via `subagent_codex_chat`.

### Phase 1: Architecture & Scope Spec (Antigravity)
1. Inspect the relevant files and baseline `git status --short` in Antigravity first so pre-existing dirty files are not confused with Codex edits.
2. Design the architecture, exact files Codex may create or modify, target interfaces/signatures, and verification commands directly in Antigravity (do **not** make Codex spend an extra `read-only` turn re-architecting what Gemini already designed).
3. Dispatch directly with `sandbox: "workspace-write"` (or omit `sandbox` to use defaults) for implementation tasks. Reserve `sandbox: "read-only"` strictly for independent code reviews, audits, or read-only diagnostics.
4. Leave `model` and `reasoningEffort` unset unless the task specifically requires overriding the user's Codex Monitor selection (or `~/.codex/config.toml` default).

### Phase 2: Short-Window Checkpoints & Mid-Turn Steering (`steer`)
- Rely on the configured `45000` ms default `waitMs` (or pass `waitMs: 35000..45000`). Do not set `120000+` on interactive edits where early drift could waste work.
- Whenever `subagent_codex` (or `subagent_codex_wait`) returns `{"status": "running", "jobId": "...", "telemetry": {...}}`:
  1. Inspect `telemetry` (`phase`, `idleMs`, `currentActivity`, `activeCount`, `recentActivities`, `plan`, `diffSummary`, `tokenUsage`).
  2. Give the user a concise 1–2 line status update on what Codex is currently doing.
  3. **Intervene immediately on drift**: if `diffSummary.files`, `plan`, or `recentActivities` shows Codex touching unintended files or drifting off spec, call `subagent_codex_wait` with `jobId` and `steer` (plus optional `images`) to redirect the active turn without losing prior context — or cancel via `cancel: true`.
  4. Never abandon a running job without resolving or cancelling it.

### Phase 3: Strict Acceptance & Cleanup (Antigravity)
Never accept Codex's work based solely on its final summary message. Always verify directly:
1. Inspect `git diff` (or modified files directly if outside git) against the original architecture spec and interface contracts.
2. Enforce anti-defensive quality rules: remove any unrequested null/type guards, swallowed exceptions, or speculative fallbacks/shims Codex introduced.
3. Run the relevant tests, typechecks, or build commands yourself in Antigravity and report only directly observed results.
4. Fix small issues directly in Antigravity rather than burning another Codex round-trip; for large gaps, resume the `sessionKey` with targeted diff feedback.
5. Check context usage in the `[codex-thread ...]` footer: if `[CONTEXT_WARNING]` appears (`>= 80%`), run `action: "compact"` before continuing. When a persistent session is finished, close it cleanly via `{ action: "close", cwd, sessionKey }`.

## Parallel & Workspace Safety Rules
- **Never run two `workspace-write` Codex turns in the same working tree simultaneously** (same `sessionKey` returns `CODEX_THREAD_BUSY`; overlapping edits in the same directory collide).
- Either assign strictly disjoint files sequentially, or isolate concurrent write tasks in separate `git worktree` / Antigravity `Workspace: "share"` directories (`cwd` must match the directory that created a persistent session).

## Available MCP Tools (`ServerName: "codex-subagent_codex-subagent"`)

### 1. `subagent_codex`
- **Required**: `cwd` (absolute path), plus `description` (3–5 words) and `prompt` when `action` is `"run"`.
- **Optional**:
  - `sessionKey` (`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`) or `threadId` for persistent multi-turn threads.
  - `action`: `"run"` (default), `"compact"`, `"fork"` (requires `targetSessionKey`, optional `lastTurnId`), or `"close"`.
  - `sandbox`: `"read-only"`, `"workspace-write"`, `"danger-full-access"` (can switch turn-by-turn on a `sessionKey`).
  - `permissionMode`: `"never"`, `"read-only"`, `"approve-for-me"`, `"dangerously-bypass-approvals-and-sandbox"`.
  - `model`: optional model override; `reasoningEffort`: `"low" | "medium" | "high" | "xhigh"`.
  - `images`: up to 10 local images (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`, `<= 20MB` each).
  - `outputSchema`: JSON Schema object (`<= 64KB`, `action: "run"` only).
  - `waitMs`: synchronous wait window (`1000..150000`, default configured in `mcp_config.json` as `45000`).

### 2. `subagent_codex_wait`
- **Required**: `jobId`.
- **Optional**: `waitMs` (`1000..150000`), `steer` (redirect active turn), `images` (with `steer`), `cancel: true`.

### 3. `subagent_codex_list_sessions`
- Takes `{}`. Lists persistent `sessions` and active or disk-persisted unclaimed `activeJobs`.

### 4. `subagent_codex_monitor`
- Takes `{}` (or optional `{ cwd }` to pre-select workspace). Opens/updates the **Codex 研发群** side-pane MCP App (`aux_pane`).

### 5. `subagent_codex_chat`
- **Required**: `message` (concise text from 哈基米 / Gemini).
- **Optional**: `kind` (`"chat" | "review" | "status"`), `target` (`"user" | "codex" | "all"`), `sessionKey`, `cwd`. Posts a concise architecture update, review verdict, or reply directly into the 3-way collaboration group chat.
