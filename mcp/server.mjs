import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { openChatStore } from './chat-store.mjs';
import {
  CODEX_PERMISSION_MODES,
  CODEX_SANDBOX_MODES,
  CodexRunFailure,
  DEFAULT_CODEX_PERMISSION_MODE,
  DEFAULT_DISPOSE_GRACE_MS,
  DEFAULT_EOF_GRACE_MS,
  archiveCodexThread,
  compactCodexThread,
  createWarmCodexPool,
  forkCodexThread,
  normalizeCwdPath,
  probeCodexThread,
  resolveThreadPermissionParams,
  startCodexRun,
} from './codex-client.mjs';
import { createDiskJobStore, resolveIsolatedJobsDir } from './disk-job-store.mjs';
import {
  assertUsableCwd,
  resolveAccessibleCwd,
  validateLocalImages,
} from './local-path-guard.mjs';
import {
  CODEX_ERROR_CODES,
  CodexSessionError,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_TTL_MS,
  openCodexSessionStore,
  validateSessionKey,
  validateThreadId,
} from './session-store.mjs';
import { spawnSubprocess } from './subprocess-adapter.mjs';

const SERVER_NAME = 'codex-subagent';
const SERVER_VERSION = '0.4.0';
const DEFAULT_MODEL = undefined;
const PROTOCOL_FALLBACK_VERSION = '2024-11-05';

const DEFAULT_WAIT_MS = 120_000;
const MIN_WAIT_MS = 1_000;
const MAX_WAIT_MS = 150_000;
const JOB_TTL_MS = 30 * 60 * 1000;
const STALE_TEMP_FILE_MS = 5 * 60 * 1000;
const STARTUP_PRUNE_BUDGET_MS = 15_000;
const PROGRESS_THROTTLE_MS = 1_000;
const MAX_OUTPUT_SCHEMA_BYTES = 65_536;
const DEFAULT_WARM_IDLE_MS = 0;
const MAX_RECENT_ACTIVITIES = 5;
const MAX_RECENT_COMPLETED_JOBS = 5;
const MAX_FILE_CHANGE_ENTRIES = 30;
const REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MONITOR_RESOURCE_URI = 'ui://codex-subagent/monitor.html';
const MONITOR_MIME_TYPE = 'text/html;profile=mcp-app';
const MONITOR_HTML_PATH = path.join(pluginRoot, 'ui', 'monitor.html');
const MAX_CHAT_BACKGROUND_BYTES = 700 * 1024;
const MAX_CHAT_AVATAR_BYTES = 200 * 1024;
const CHAT_AVATAR_ROLES = ['gemini', 'codex', 'user'];
const CHAT_AVATAR_FORMAT = /^(png|jpeg|jpg|webp|gif)$/;
const CONVERSATION_ID_SCHEMA = { type: 'string', description: 'Antigravity conversation ID for the group chat room.' };
const DEFAULT_CHAT_BACKGROUND = Object.freeze({
  version: 1, hasImage: false, filename: null, mimeType: null, softness: 35, revision: null,
});
const CHAT_BACKGROUND_MIME_TYPES = new Map([
  ['chat-background.jpg', 'image/jpeg'],
  ['chat-background.png', 'image/png'],
  ['chat-background.webp', 'image/webp'],
  ['chat-background.gif', 'image/gif'],
]);

const TOOL_PARAM_KEYS = new Set([
  'description',
  'prompt',
  'cwd',
  'sessionKey',
  'threadId',
  'targetSessionKey',
  'lastTurnId',
  'action',
  'model',
  'permissionMode',
  'sandbox',
  'images',
  'outputSchema',
  'waitMs',
  'reasoningEffort',
]);

const WAIT_PARAM_KEYS = new Set(['jobId', 'waitMs', 'cancel', 'steer', 'images']);

const SUBAGENT_CODEX_TOOL = Object.freeze({
  name: 'subagent_codex',
  description:
    'Delegate a self-contained coding or analysis task to an independent Codex subagent over the official Codex app-server protocol, with optional cross-turn thread persistence (`sessionKey` / `threadId`), sandbox & permission controls (`sandbox` / `permissionMode`), local image inputs (`images`), JSON Schema `outputSchema`, live progress telemetry & background wait/polling (`waitMs` + `subagent_codex_wait`), context compaction (`action: "compact"`), thread branching (`action: "fork"`), or archiving an owned thread (`action: "close"`).',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['cwd'],
    properties: {
      description: {
        type: 'string',
        description:
          'A short (3-5 word) description of the delegated task, for display. Required when action is "run"; optional when action is "close", "compact", or "fork".',
      },
      prompt: {
        type: 'string',
        description:
          'Complete task instructions when action is "run". Optional (or "") when action is "close", "compact", or "fork".',
      },
      cwd: {
        type: 'string',
        description: 'Absolute local path to the working directory for the Codex run.',
      },
      sessionKey: {
        type: 'string',
        description:
          'Optional task-scoped key (^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$) to create, resume, compact, fork, or close a persistent Codex thread in the same cwd.',
      },
      threadId: {
        type: 'string',
        description: 'Optional owned Codex thread UUID to resume, compact, fork, or close.',
      },
      targetSessionKey: {
        type: 'string',
        description: 'Required when action is "fork": new sessionKey for the forked persistent thread.',
      },
      lastTurnId: {
        type: 'string',
        description: 'Optional when action is "fork": inclusive last turnId to fork through.',
      },
      action: {
        type: 'string',
        enum: ['run', 'close', 'compact', 'fork'],
        default: 'run',
        description:
          'Operation to perform: "run" (default), "compact" (compress long thread context in place), "fork" (branch thread into targetSessionKey), or "close" (archive and unregister a persistent thread).',
      },
      model: {
        type: 'string',
        description: 'Optional Codex model override (defaults to prior session model on resume, else CODEX_MODEL env setting or ~/.codex/config.toml default).',
      },
      permissionMode: {
        type: 'string',
        enum: CODEX_PERMISSION_MODES,
        description:
          'Optional Codex approval/sandbox mode override ("never", "read-only", "approve-for-me", "dangerously-bypass-approvals-and-sandbox").',
      },
      sandbox: {
        type: 'string',
        enum: CODEX_SANDBOX_MODES,
        description:
          'Optional protocol-level Codex sandbox override ("read-only", "workspace-write", "danger-full-access").',
      },
      images: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional list of up to 10 local image file paths (.png, .jpg, .jpeg, .webp, .gif; <= 20MB each; relative to cwd or absolute) attached to the turn as localImage inputs.',
      },
      outputSchema: {
        type: 'object',
        description: 'Optional JSON Schema object constraining Codex final output (only valid when action is "run").',
      },
      waitMs: {
        type: 'number',
        description:
          'Maximum milliseconds to wait synchronously before returning status="running" with a jobId and live telemetry for subagent_codex_wait (default 120000, clamped to 1000..150000).',
      },
      reasoningEffort: {
        type: 'string',
        enum: REASONING_EFFORTS,
        description: 'Optional reasoning effort override ("low", "medium", "high", "xhigh", "max", "ultra").',
      },
    },
  },
});

const SUBAGENT_CODEX_WAIT_TOOL = Object.freeze({
  name: 'subagent_codex_wait',
  description:
    'Wait for, steer, or cancel a background Codex subagent job started by `subagent_codex` when it returned `status: "running"` with a `jobId` (including recovering unclaimed settled jobs across MCP server restarts within 30 minutes).',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['jobId'],
    properties: {
      jobId: {
        type: 'string',
        description: 'The jobId returned by `subagent_codex` (or `subagent_codex_wait`).',
      },
      waitMs: {
        type: 'number',
        description:
          'Maximum milliseconds to wait before returning status="running" again (default 120000, clamped to 1000..150000).',
      },
      cancel: {
        type: 'boolean',
        description: 'Set true to abort and clean up the background Codex run.',
      },
      steer: {
        type: 'string',
        description: 'Optional steering instruction injected into the currently active turn via turn/steer (cannot be combined with cancel: true).',
      },
      images: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional local image paths attached to a steer message (only valid when steer is provided).',
      },
    },
  },
});

const LIST_SESSIONS_TOOL = Object.freeze({
  name: 'subagent_codex_list_sessions',
  description:
    'List persistent Codex subagent threads and any active or unclaimed background Codex jobs (with live telemetry) in the Antigravity codex-subagent registry.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {},
  },
});

const MONITOR_TOOL = Object.freeze({
  name: 'subagent_codex_monitor',
  title: 'Codex 研发群',
  description:
    'Open the Codex collaboration group chat with live jobs, file changes, and steer/cancel controls.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: { cwd: { type: 'string' }, conversationId: CONVERSATION_ID_SCHEMA },
  },
  _meta: {
    ui: { resourceUri: MONITOR_RESOURCE_URI },
    'com.google.antigravity/ui': {
      entrypoints: [{ type: 'aux_pane', title: 'Codex 研发群' }],
    },
  },
});

const APP_SNAPSHOT_TOOL = Object.freeze({
  name: 'app_snapshot',
  description: 'App-only: fetch the current Codex Monitor snapshot (optionally including saved background or avatar images).',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      includeBackground: { type: 'boolean' },
      includeAvatars: { type: 'boolean' },
      conversationId: CONVERSATION_ID_SCHEMA,
    },
  },
  _meta: {
    ui: { visibility: ['app'] },
  },
});

const APP_STEER_TOOL = Object.freeze({
  name: 'app_steer',
  description: 'App-only: steer a running Codex job from the Monitor UI.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['jobId', 'steer'],
    properties: {
      jobId: { type: 'string' },
      steer: { type: 'string' },
    },
  },
  _meta: {
    ui: { visibility: ['app'] },
  },
});

const APP_CANCEL_TOOL = Object.freeze({
  name: 'app_cancel',
  description: 'App-only: cancel a running Codex job from the Monitor UI.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['jobId'],
    properties: {
      jobId: { type: 'string' },
    },
  },
  _meta: {
    ui: { visibility: ['app'] },
  },
});

const APP_CLOSE_SESSION_TOOL = Object.freeze({
  name: 'app_close',
  description: 'App-only: close an idle persistent Codex session or start a fresh group chat topic.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      cwd: { type: 'string' },
      sessionKey: { type: 'string' },
      threadId: { type: 'string' },
      newTopic: { type: 'boolean' },
      conversationId: CONVERSATION_ID_SCHEMA,
    },
  },
  _meta: {
    ui: { visibility: ['app'] },
  },
});

const APP_SET_DEFAULTS_TOOL = Object.freeze({
  name: 'app_config',
  description: 'App-only: update default Codex model, reasoningEffort, or group chat background and avatars.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      model: { type: 'string' },
      reasoningEffort: { type: 'string' },
      bgDataUrl: { type: 'string' },
      bgSoftness: { type: 'number' },
      bgClear: { type: 'boolean' },
      avatarRole: { type: 'string' },
      avatarDataUrl: { type: 'string' },
      avatarClear: { type: 'boolean' },
    },
  },
  _meta: {
    ui: { visibility: ['app'] },
  },
});

const CHAT_TOOL = {
  name: 'subagent_codex_chat',
  description: 'Post a concise architecture update, review verdict, or reply from 哈基米 (Gemini) into the 3-way collaboration group chat.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['message'],
    properties: {
      message: { type: 'string', minLength: 1 },
      kind: { type: 'string', enum: ['chat', 'review', 'status'], default: 'chat' },
      target: { type: 'string', enum: ['user', 'codex', 'all'], default: 'all' },
      sessionKey: { type: 'string' },
      cwd: { type: 'string' },
      conversationId: CONVERSATION_ID_SCHEMA,
    },
  },
};

function appChatTool(name, description, properties, required = []) {
  return {
    name: `app_${name}`,
    description,
    inputSchema: { type: 'object', additionalProperties: false, properties, required },
    _meta: { ui: { visibility: ['app'] } },
  };
}

const APP_CHAT_POST_TOOL = appChatTool('chat_post', 'Post a user message to the Codex group chat.', {
  text: { type: 'string', minLength: 1 },
  quoteSender: { type: 'string' },
  quoteText: { type: 'string' },
  target: { type: 'string', enum: ['gemini', 'codex', 'all'], default: 'gemini' },
  sessionKey: { type: 'string' },
  cwd: { type: 'string' },
  conversationId: CONVERSATION_ID_SCHEMA,
}, ['text']);

const APP_SEND_CODEX_TOOL = appChatTool('send_codex', 'Send a user message (with optional local images or base64 screenshots) to Codex or steer its active turn.', {
  text: { type: 'string' },
  quoteSender: { type: 'string' },
  quoteText: { type: 'string' },
  images: { type: 'array', items: { type: 'string' } },
  imageDataUrls: {
    type: 'array',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['dataUrl'],
      properties: {
        dataUrl: { type: 'string' },
        filename: { type: 'string' },
      },
    },
  },
  cwd: { type: 'string' },
  sessionKey: { type: 'string' },
  sandbox: { type: 'string', enum: ['read-only', 'workspace-write'], default: 'workspace-write' },
  description: { type: 'string' },
  conversationId: CONVERSATION_ID_SCHEMA,
});

const APP_NEW_TOPIC_TOOL = appChatTool('new_topic', 'Start a new topic by closing the current Codex session.', {
  cwd: { type: 'string' },
  sessionKey: { type: 'string' },
  conversationId: CONVERSATION_ID_SCHEMA,
});

const APP_UPLOAD_IMAGE_TOOL = appChatTool('upload_image', 'Save a screenshot for a Codex group chat turn.', {
  dataUrl: { type: 'string', minLength: 1 },
  filename: { type: 'string' },
}, ['dataUrl']);

const APP_CLEAR_CHAT_TOOL = appChatTool('clear_chat', 'Clear a room or the entire group chat history.', {
  roomId: { type: 'string' },
  conversationId: CONVERSATION_ID_SCHEMA,
  deleteConversation: { type: 'boolean', description: 'Delete the conversation room metadata along with its messages.' },
  clearLegacy: { type: 'boolean', description: 'Clear all legacy non-conversation messages.' },
});

const APP_SET_CWD_TOOL = appChatTool('set_cwd', 'Set the default workspace of the group chat.', {
  cwd: { type: 'string' },
}, ['cwd']);

const APP_SET_BACKGROUND_TOOL = appChatTool('set_background', 'Set or clear the group chat background and adjust its softness.', {
  dataUrl: { type: 'string', minLength: 1 },
  softness: { type: 'number' },
  clear: { type: 'boolean' },
});

const APP_GET_BACKGROUND_TOOL = appChatTool('get_background', 'Read the saved group chat background image and softness.', {});

function validateChatArgs(tool, args) {
  if (!isPlainObject(args)) throw new Error(`${tool.name}: arguments must be an object`);
  const { properties, required = [] } = tool.inputSchema;
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) throw new Error(`${tool.name}: unknown argument "${key}"`);
    const schema = properties[key];
    if (schema.type === 'array') continue; // Image paths are validated by validateLocalImages.
    if (typeof value !== schema.type || (schema.type === 'number' && !Number.isFinite(value))) {
      throw new Error(`${tool.name}: "${key}" must be a ${schema.type}`);
    }
    if (schema.enum && !schema.enum.includes(value)) {
      throw new Error(`${tool.name}: "${key}" must be one of ${schema.enum.join(', ')}`);
    }
  }
  for (const key of required) {
    if (!args[key]?.trim()) throw new Error(`${tool.name}: "${key}" must be a non-empty string`);
  }
  if (args.conversationId !== undefined) {
    const conversationId = args.conversationId.trim();
    if (!conversationId || conversationId.length > 128) {
      throw new Error(`${tool.name}: "conversationId" must be non-empty and at most 128 characters`);
    }
    return { ...args, conversationId };
  }
  return args;
}

const convRoomId = (id) => `conv:${id}`;

function isSameOrDescendant(candidate, root) {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function chatQuote(args) {
  return args.quoteSender && args.quoteText
    ? { senderName: args.quoteSender.trim().slice(0, 32), text: args.quoteText.trim().slice(0, 200) }
    : null;
}

function mapChatAvatars(avatars, mapAvatar) {
  return Object.fromEntries(CHAT_AVATAR_ROLES.map((role) => [role, mapAvatar(avatars[role], role)]));
}

function readCodexTomlDefaults(codexHome) {
  const baseDir = codexHome || path.join(os.homedir(), '.codex');
  const tomlPath = path.join(baseDir, 'config.toml');
  try {
    const raw = readFileSync(tomlPath, 'utf8');
    let model = null;
    let reasoningEffort = null;
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) break; // Stop at first TOML table section.
      const mModel = line.match(/^model\s*=\s*"([^"]+)"/);
      if (mModel) model = mModel[1];
      const mEffort = line.match(/^model_reasoning_effort\s*=\s*"([^"]+)"/);
      if (mEffort) reasoningEffort = mEffort[1];
    }
    return { model, reasoningEffort };
  } catch {
    return { model: null, reasoningEffort: null };
  }
}

function readCodexAvailableModels(codexHome) {
  const baseDir = codexHome || path.join(os.homedir(), '.codex');
  const cachePath = path.join(baseDir, 'models_cache.json');
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8'));
    if (!Array.isArray(parsed?.models)) return [];
    return parsed.models
      .filter((m) => m && (!m.visibility || m.visibility === 'list') && typeof m.slug === 'string' && m.slug.trim())
      .map((m) => ({
        slug: m.slug.trim(),
        displayName: typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name.trim() : m.slug.trim(),
        defaultReasoningLevel: typeof m.default_reasoning_level === 'string' ? m.default_reasoning_level : null,
        efforts: Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((lvl) => lvl?.effort).filter((e) => typeof e === 'string' && e)
          : [],
      }));
  } catch {
    return [];
  }
}

function extractResultText(finalResult) {
  return finalResult.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .replace(/\n*\[codex-thread [^\]]*\](?:\n\[CONTEXT_WARNING\][^\n]*)?\s*$/, '')
    .trim();
}

function makeShortDescription(text) {
  return Array.from(text).slice(0, 36).join('').trimEnd();
}

function defaultGroupSessionKeyForCwd(cwd, conversationId = null) {
  const hash = createHash('sha256').update(normalizeCwdPath(cwd));
  if (conversationId) hash.update('\0').update(conversationId);
  const base = path.basename(cwd).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'workspace';
  return `group-${base}-${hash.digest('hex').slice(0, 8)}`;
}

function unquoteGitPath(rawPath) {
  const trimmed = rawPath.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed;
  return trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1');
}

function countFileLinesBounded(filePath, maxBytes = 102_400) {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0) return 0;
    if (st.size > maxBytes) return null;
    const text = readFileSync(filePath, 'utf8');
    const lines = text.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    return lines.length;
  } catch {
    return null;
  }
}

function collectWorkspaceFileChanges(cwd, filesHint = []) {
  const empty = { files: [], totals: { filesChangedCount: 0, totalAdded: 0, totalDeleted: 0 } };
  if (typeof cwd !== 'string' || !cwd.trim()) return empty;

  let repoRoot = null;
  try {
    repoRoot = execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      timeout: 1500,
      windowsHide: true,
    }).trim();
  } catch {
    repoRoot = null;
  }

  if (!repoRoot) {
    const fallbackFiles = (Array.isArray(filesHint) ? filesHint : []).slice(0, MAX_FILE_CHANGE_ENTRIES).map((f) => ({
      path: String(f),
      fullPath: path.resolve(cwd, String(f)),
      added: null,
      deleted: null,
      status: 'modified',
    }));
    return {
      files: fallbackFiles,
      totals: { filesChangedCount: fallbackFiles.length, totalAdded: 0, totalDeleted: 0 },
    };
  }

  const byRelPath = new Map();
  try {
    const numstat = execFileSync('git', ['-C', cwd, 'diff', '--numstat', 'HEAD'], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
    });
    for (const line of numstat.split(/\r?\n/)) {
      if (!line) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;
      const added = parts[0] === '-' ? null : Number.parseInt(parts[0], 10);
      const deleted = parts[1] === '-' ? null : Number.parseInt(parts[1], 10);
      const relPath = unquoteGitPath(parts.slice(2).join('\t'));
      byRelPath.set(relPath, {
        path: relPath,
        fullPath: path.resolve(repoRoot, relPath),
        added: Number.isFinite(added) ? added : null,
        deleted: Number.isFinite(deleted) ? deleted : null,
        status: 'modified',
      });
    }
  } catch {
    // Ignore diff errors on repos without HEAD or transient lock.
  }

  try {
    const porcelain = execFileSync('git', ['-C', cwd, 'status', '--porcelain=v1', '-uall'], {
      encoding: 'utf8',
      timeout: 2000,
      windowsHide: true,
    });
    for (const line of porcelain.split(/\r?\n/)) {
      if (!line || line.length < 4) continue;
      const code = line.slice(0, 2);
      let relPath = line.slice(3);
      const arrowIdx = relPath.indexOf(' -> ');
      if (arrowIdx >= 0) relPath = relPath.slice(arrowIdx + 4);
      relPath = unquoteGitPath(relPath);
      if (code === '??') {
        const fullPath = path.resolve(repoRoot, relPath);
        if (!byRelPath.has(relPath)) {
          byRelPath.set(relPath, {
            path: relPath,
            fullPath,
            added: countFileLinesBounded(fullPath),
            deleted: 0,
            status: 'added',
          });
        }
      } else if (byRelPath.has(relPath)) {
        const entry = byRelPath.get(relPath);
        if (code.includes('A')) entry.status = 'added';
        else if (code.includes('D')) entry.status = 'deleted';
      }
    }
  } catch {
    // Ignore status errors.
  }

  let allFiles;
  if (Array.isArray(filesHint) && filesHint.length > 0) {
    const matched = [];
    const seen = new Set();
    for (const hint of filesHint) {
      const hintStr = String(hint).replace(/\\/g, '/');
      const fullHint = path.resolve(cwd, hintStr);
      const relFromRepo = path.relative(repoRoot, fullHint).replace(/\\/g, '/');
      const entry = byRelPath.get(relFromRepo) ?? byRelPath.get(hintStr) ?? {
        path: hintStr,
        fullPath: fullHint,
        added: null,
        deleted: null,
        status: 'modified',
      };
      if (!seen.has(entry.path)) {
        seen.add(entry.path);
        matched.push(entry);
      }
    }
    allFiles = matched;
  } else {
    allFiles = [...byRelPath.values()];
  }
  let totalAdded = 0;
  let totalDeleted = 0;
  for (const f of allFiles) {
    if (typeof f.added === 'number') totalAdded += f.added;
    if (typeof f.deleted === 'number') totalDeleted += f.deleted;
  }

  return {
    files: allFiles.slice(0, MAX_FILE_CHANGE_ENTRIES),
    totals: {
      filesChangedCount: allFiles.length,
      totalAdded,
      totalDeleted,
    },
  };
}

function logError(message) {
  process.stderr.write(`[${SERVER_NAME}] ${message}\n`);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parsePositiveIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${SERVER_NAME}: ${name} must be a positive finite number (got ${JSON.stringify(raw)})`);
  }
  return Math.floor(parsed);
}

function parseNonNegativeIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${SERVER_NAME}: ${name} must be a non-negative finite number (got ${JSON.stringify(raw)})`);
  }
  return Math.floor(parsed);
}

function clampWaitMs(value, label = 'waitMs') {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${SERVER_NAME}: ${label} must be a positive finite number`);
  }
  return Math.min(MAX_WAIT_MS, Math.max(MIN_WAIT_MS, Math.floor(value)));
}

function buildChildEnv() {
  const env = {};
  const passthroughKeys = [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
    'CODEX_HOME',
  ];
  for (const key of passthroughKeys) {
    const value = process.env[key];
    if (typeof value === 'string' && value.trim() !== '') {
      env[key] = value;
    }
  }
  return env;
}

function formatTextOutput(blocks) {
  return (Array.isArray(blocks) ? blocks : [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

function formatUsageSummary(usage) {
  const used = usage?.totalTokens;
  const window = usage?.modelContextWindow;
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) return null;
  if (typeof window === 'number' && Number.isFinite(window) && window > 0) {
    const ratio = used / window;
    const pctNum = Math.floor(ratio * 1000 + 1e-9) / 10;
    const pctStr = Number.isInteger(pctNum) ? String(pctNum) : pctNum.toFixed(1);
    return {
      used,
      window,
      ratio,
      pct: pctNum,
      pctText: `${pctStr}%`,
      tokenField: `tokens=${used}/${window} (${pctStr}%)`,
      warning: ratio >= 0.8
        ? `[CONTEXT_WARNING] Context window usage is at ${pctStr}% (${used}/${window} tokens). Consider compacting with action: "compact" or starting a fresh sessionKey.`
        : null,
    };
  }
  return {
    used,
    window: null,
    ratio: null,
    pct: null,
    pctText: null,
    tokenField: null,
    warning: null,
  };
}

function formatToolError(error) {
  const messageText = error instanceof Error ? error.message : String(error);
  const code = error instanceof CodexSessionError || error instanceof CodexRunFailure ? error.code : undefined;
  const codePrefix = code ? `[${code}] ` : '';
  const busyHint =
    code === 'CODEX_THREAD_BUSY' && /active writer/i.test(messageText)
      ? '\nHint: Another client (such as Codex Desktop) or a concurrent call may currently hold this thread.'
      : '';
  return {
    isError: true,
    content: [{ type: 'text', text: `${codePrefix}${messageText}${busyHint}` }],
  };
}

function delay(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted')),
    );
  }
  return new Promise((resolve, reject) => {
    let timer;
    let onAbort;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
        onAbort = undefined;
      }
    };
    timer = setTimeout(() => {
      cleanup();
      resolve();
    }, ms);
    timer.unref?.();
    if (signal) {
      onAbort = () => {
        cleanup();
        reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'aborted')));
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

function validateSubagentArgs(args, defaults) {
  if (!isPlainObject(args)) {
    throw new Error('subagent_codex: arguments must be a plain object');
  }
  for (const key of Object.keys(args)) {
    if (!TOOL_PARAM_KEYS.has(key)) {
      throw new Error(`subagent_codex: unknown argument "${key}"`);
    }
  }
  if (typeof args.cwd !== 'string') {
    throw new Error('subagent_codex: "cwd" must be a string');
  }
  for (const opt of [
    'description',
    'prompt',
    'sessionKey',
    'threadId',
    'targetSessionKey',
    'lastTurnId',
    'action',
    'model',
    'permissionMode',
    'sandbox',
    'reasoningEffort',
  ]) {
    if (args[opt] !== undefined && typeof args[opt] !== 'string') {
      throw new Error(`subagent_codex: "${opt}" must be a string`);
    }
  }

  const cwd = assertUsableCwd('cwd', args.cwd);
  const action = args.action ?? 'run';
  if (action !== 'run' && action !== 'close' && action !== 'compact' && action !== 'fork') {
    throw new Error('subagent_codex: "action" must be "run", "close", "compact", or "fork"');
  }

  const sessionKey = args.sessionKey === undefined ? undefined : validateSessionKey(args.sessionKey);
  const threadId = args.threadId === undefined ? undefined : validateThreadId(args.threadId);

  let description;
  let prompt;
  let images = [];
  let outputSchema;
  let targetSessionKey;
  let lastTurnId;

  if (action === 'run') {
    if (args.targetSessionKey !== undefined) {
      throw new Error('subagent_codex: "targetSessionKey" is only allowed when action is "fork"');
    }
    if (args.lastTurnId !== undefined) {
      throw new Error('subagent_codex: "lastTurnId" is only allowed when action is "fork"');
    }
    if (typeof args.description !== 'string' || !args.description.trim()) {
      throw new Error('subagent_codex: "description" must be a non-empty string when action is "run"');
    }
    if (typeof args.prompt !== 'string' || args.prompt.trim().length === 0) {
      throw new Error('subagent_codex: "prompt" must be non-empty when action is "run"');
    }
    description = args.description.trim();
    prompt = args.prompt;
    images = validateLocalImages(args.images, cwd);
    if (args.outputSchema !== undefined) {
      if (!isPlainObject(args.outputSchema)) {
        throw new Error('subagent_codex: "outputSchema" must be a JSON Schema object');
      }
      const serialized = JSON.stringify(args.outputSchema);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_OUTPUT_SCHEMA_BYTES) {
        throw new Error(`subagent_codex: "outputSchema" exceeds maximum size of ${MAX_OUTPUT_SCHEMA_BYTES} bytes`);
      }
      outputSchema = args.outputSchema;
    }
  } else {
    if (args.outputSchema !== undefined) {
      throw new Error('subagent_codex: "outputSchema" is only allowed when action is "run"');
    }
    if (args.prompt !== undefined && args.prompt !== '') {
      throw new Error(`subagent_codex: "prompt" must be "" or omitted when action is "${action}"`);
    }
    if (args.images !== undefined) {
      throw new Error(`subagent_codex: "images" is not allowed when action is "${action}"`);
    }
    if (sessionKey === undefined && threadId === undefined) {
      throw new Error(`subagent_codex: action "${action}" requires sessionKey or threadId`);
    }
    if (action === 'fork') {
      if (args.targetSessionKey === undefined) {
        throw new Error('subagent_codex: action "fork" requires "targetSessionKey"');
      }
      targetSessionKey = validateSessionKey(args.targetSessionKey);
      if (args.lastTurnId !== undefined) {
        if (!args.lastTurnId.trim()) {
          throw new Error('subagent_codex: "lastTurnId" must be a non-empty string when provided');
        }
        lastTurnId = args.lastTurnId.trim();
      }
      description = args.description && args.description.trim() ? args.description.trim() : 'Fork Codex session';
    } else {
      if (args.targetSessionKey !== undefined) {
        throw new Error('subagent_codex: "targetSessionKey" is only allowed when action is "fork"');
      }
      if (args.lastTurnId !== undefined) {
        throw new Error('subagent_codex: "lastTurnId" is only allowed when action is "fork"');
      }
      description =
        args.description && args.description.trim()
          ? args.description.trim()
          : action === 'compact'
            ? 'Compact Codex session'
            : 'Close Codex session';
    }
    prompt = '';
  }

  let explicitModel;
  if (args.model !== undefined) {
    if (!args.model.trim()) {
      throw new Error('subagent_codex: "model" must be non-empty when provided');
    }
    explicitModel = args.model.trim();
  }

  let permissionMode = defaults.permissionMode;
  if (args.permissionMode !== undefined) {
    if (!CODEX_PERMISSION_MODES.includes(args.permissionMode)) {
      throw new Error(`subagent_codex: "permissionMode" must be one of ${CODEX_PERMISSION_MODES.join(', ')}`);
    }
    permissionMode = args.permissionMode;
  }

  let sandbox = defaults.sandbox;
  if (args.sandbox !== undefined) {
    if (!CODEX_SANDBOX_MODES.includes(args.sandbox)) {
      throw new Error(`subagent_codex: "sandbox" must be one of ${CODEX_SANDBOX_MODES.join(', ')}`);
    }
    sandbox = args.sandbox;
  }

  // Validate permissionMode + sandbox compatibility upfront before acquiring any lease.
  resolveThreadPermissionParams(permissionMode, sandbox);

  let reasoningEffort = defaults.reasoningEffort;
  if (args.reasoningEffort !== undefined) {
    if (!REASONING_EFFORTS.includes(args.reasoningEffort)) {
      throw new Error(`subagent_codex: "reasoningEffort" must be one of ${REASONING_EFFORTS.join(', ')}`);
    }
    reasoningEffort = args.reasoningEffort;
  }

  const waitMs =
    args.waitMs === undefined ? defaults.waitMs : clampWaitMs(args.waitMs, 'subagent_codex waitMs');

  return {
    description,
    prompt,
    images,
    outputSchema,
    cwd,
    action,
    sessionKey,
    threadId,
    targetSessionKey,
    lastTurnId,
    explicitModel,
    model: explicitModel ?? defaults.model,
    permissionMode,
    sandbox,
    reasoningEffort,
    waitMs,
  };
}

function validateWaitArgs(args, defaults) {
  if (!isPlainObject(args)) {
    throw new Error('subagent_codex_wait: arguments must be a plain object');
  }
  for (const key of Object.keys(args)) {
    if (!WAIT_PARAM_KEYS.has(key)) {
      throw new Error(`subagent_codex_wait: unknown argument "${key}"`);
    }
  }
  if (typeof args.jobId !== 'string' || !args.jobId.trim()) {
    throw new Error('subagent_codex_wait: "jobId" must be a non-empty string');
  }
  if (args.cancel !== undefined && typeof args.cancel !== 'boolean') {
    throw new Error('subagent_codex_wait: "cancel" must be a boolean');
  }
  if (args.steer !== undefined && (typeof args.steer !== 'string' || !args.steer.trim())) {
    throw new Error('subagent_codex_wait: "steer" must be a non-empty string when provided');
  }
  if (args.cancel === true && args.steer !== undefined) {
    throw new Error('subagent_codex_wait: "steer" cannot be combined with "cancel": true');
  }
  if (args.images !== undefined) {
    if (args.steer === undefined) {
      throw new Error('subagent_codex_wait: "images" is only allowed when "steer" is provided');
    }
    if (!Array.isArray(args.images)) {
      throw new Error('subagent_codex_wait: "images" must be an array of local image file paths');
    }
  }
  const waitMs =
    args.waitMs === undefined ? defaults.waitMs : clampWaitMs(args.waitMs, 'subagent_codex_wait waitMs');

  return {
    jobId: args.jobId.trim(),
    waitMs,
    cancel: args.cancel === true,
    steer: args.steer,
    images: args.images,
  };
}

function loadConfig() {
  const rawModel = process.env.CODEX_MODEL;
  const model = rawModel === undefined ? DEFAULT_MODEL : (rawModel.trim() || undefined);

  const permissionMode = process.env.CODEX_PERMISSION_MODE?.trim() || DEFAULT_CODEX_PERMISSION_MODE;
  if (!CODEX_PERMISSION_MODES.includes(permissionMode)) {
    throw new Error(`${SERVER_NAME}: CODEX_PERMISSION_MODE must be one of ${CODEX_PERMISSION_MODES.join(', ')}`);
  }

  const sandbox = process.env.CODEX_SANDBOX?.trim() || undefined;
  if (sandbox !== undefined && !CODEX_SANDBOX_MODES.includes(sandbox)) {
    throw new Error(`${SERVER_NAME}: CODEX_SANDBOX must be one of ${CODEX_SANDBOX_MODES.join(', ')}`);
  }
  resolveThreadPermissionParams(permissionMode, sandbox);

  const rawEffort = process.env.CODEX_REASONING_EFFORT?.trim() || undefined;
  if (rawEffort !== undefined && !REASONING_EFFORTS.includes(rawEffort)) {
    throw new Error(`${SERVER_NAME}: CODEX_REASONING_EFFORT must be one of ${REASONING_EFFORTS.join(', ')}`);
  }

  const waitMs = clampWaitMs(parsePositiveIntEnv('CODEX_DEFAULT_WAIT_MS', DEFAULT_WAIT_MS), 'CODEX_DEFAULT_WAIT_MS');
  const eofGraceMs = parsePositiveIntEnv('CODEX_EOF_GRACE_MS', DEFAULT_EOF_GRACE_MS);
  const disposeGraceMs = parsePositiveIntEnv('CODEX_DISPOSE_GRACE_MS', DEFAULT_DISPOSE_GRACE_MS);
  const requestTimeoutMs = parsePositiveIntEnv('CODEX_REQUEST_TIMEOUT_MS', undefined);
  const turnTimeoutMs = parsePositiveIntEnv('CODEX_TURN_TIMEOUT_MS', undefined);
  const ttlMs = parsePositiveIntEnv('CODEX_SESSION_TTL_MS', DEFAULT_TTL_MS);
  const maxSessions = parsePositiveIntEnv('CODEX_MAX_SESSIONS', DEFAULT_MAX_SESSIONS);
  const warmIdleMs = parseNonNegativeIntEnv('CODEX_WARM_IDLE_MS', DEFAULT_WARM_IDLE_MS);

  const storePath = process.env.CODEX_SESSION_STORE_PATH?.trim()
    ? path.resolve(process.env.CODEX_SESSION_STORE_PATH.trim())
    : path.join(pluginRoot, 'data', 'codex-subagent-sessions.json');
  const chatStorePath = process.env.CODEX_CHAT_STORE_PATH?.trim()
    ? path.resolve(process.env.CODEX_CHAT_STORE_PATH.trim())
    : path.join(path.dirname(storePath), 'codex-subagent-chat.json');
  const syncEventsPath = process.env.CODEX_SYNC_EVENTS_PATH?.trim() || path.join(path.dirname(chatStorePath), 'ag-sync-events.jsonl');
  const jobsDir = resolveIsolatedJobsDir(storePath);

  const wrapperPath = process.env.CODEX_WRAPPER_PATH?.trim() || undefined;
  const codexAnchorPath = process.env.CODEX_ANCHOR_PATH?.trim() || undefined;
  const codexHome = process.env.CODEX_HOME?.trim() || undefined;
  const childEnv = buildChildEnv();

  return {
    model,
    permissionMode,
    sandbox,
    reasoningEffort: rawEffort,
    waitMs,
    eofGraceMs,
    disposeGraceMs,
    requestTimeoutMs,
    turnTimeoutMs,
    ttlMs,
    maxSessions,
    warmIdleMs,
    storePath,
    chatStorePath,
    syncEventsPath,
    jobsDir,
    wrapperPath,
    codexAnchorPath,
    codexHome,
    childEnv,
  };
}

function notifyJobProgressListeners(job, label) {
  if (!job.progressListeners || job.progressListeners.size === 0) return;
  for (const listener of job.progressListeners) {
    try {
      listener(label);
    } catch {}
  }
}

function phaseFromActivityKind(kind) {
  switch (kind) {
    case 'commandExecution':
      return 'executing';
    case 'fileChange':
      return 'editing';
    case 'mcpToolCall':
      return 'toolCall';
    case 'reasoning':
      return 'thinking';
    case 'plan':
      return 'planning';
    case 'webSearch':
      return 'searching';
    case 'contextCompaction':
      return 'compacting';
    default:
      return 'streaming';
  }
}

function pushLiveNote(job, text) {
  const note = text.trim().slice(0, 180);
  if (!note || job.liveNotes.at(-1) === note) return;
  job.liveNotes.push(note);
  if (job.liveNotes.length > 4) job.liveNotes.shift();
}

function recordJobTelemetry(job, event) {
  if (!isPlainObject(event) || typeof event.type !== 'string') return;
  const nowIso = new Date().toISOString();

  if (event.type === 'turnStarted') {
    const incomingTurnId = typeof event.turnId === 'string' && event.turnId ? event.turnId : null;
    if (incomingTurnId && job.turnId === incomingTurnId) {
      // Idempotent duplicate turn/started for the same turnId: keep active activities intact.
      job.lastActivityMonoMs = performance.now();
      job.lastActivityAt = nowIso;
      return;
    }
    if (incomingTurnId) {
      job.turnId = incomingTurnId;
    }
    job.activeActivities.clear();
    job.phase = null;
    job.lastActivityMonoMs = performance.now();
    job.lastActivityAt = nowIso;
    notifyJobProgressListeners(job, 'turn started');
    return;
  }

  if (event.type === 'heartbeat') {
    if (job.turnId && event.turnId && event.turnId !== job.turnId) return;
    if (typeof event.phase === 'string' && event.phase) {
      job.phase = event.phase;
    }
    job.lastActivityMonoMs = performance.now();
    job.lastActivityAt = nowIso;
    notifyJobProgressListeners(job, job.phase ?? 'running');
    return;
  }

  if (event.type === 'commentary') {
    if (job.turnId && event.turnId && event.turnId !== job.turnId) return;
    pushLiveNote(job, event.text);
    job.lastActivityMonoMs = performance.now();
    job.lastActivityAt = nowIso;
    notifyJobProgressListeners(job, 'commentary updated');
    return;
  }

  if (event.type === 'planUpdated') {
    if (job.turnId && event.turnId && event.turnId !== job.turnId) return;
    job.plan = {
      explanation: typeof event.explanation === 'string' ? event.explanation : null,
      steps: Array.isArray(event.steps)
        ? event.steps.map((s) => ({ step: String(s?.step ?? ''), status: String(s?.status ?? 'pending') }))
        : [],
    };
    job.lastActivityMonoMs = performance.now();
    job.lastActivityAt = nowIso;
    notifyJobProgressListeners(job, `plan updated (${job.plan.steps.length} steps)`);
    return;
  }

  if (event.type === 'diffUpdated') {
    if (job.turnId && event.turnId && event.turnId !== job.turnId) return;
    const files = Array.isArray(event.files) ? event.files.map((f) => String(f)) : [];
    const filesChangedCount = typeof event.filesChangedCount === 'number' ? event.filesChangedCount : files.length;
    job.diffSummary = { filesChangedCount, files };
    const newFiles = [];
    for (const file of files) {
      if (job._seenDiffFiles.has(file)) continue;
      job._seenDiffFiles.add(file);
      newFiles.push(file);
    }
    if (newFiles.length) {
      pushLiveNote(job, `已修改 ${newFiles.slice(0, 3).join('、')}${newFiles.length > 3 ? ` 等 ${newFiles.length} 个文件` : ''}`);
    }
    job.lastActivityMonoMs = performance.now();
    job.lastActivityAt = nowIso;
    notifyJobProgressListeners(job, `diff updated (${filesChangedCount} files)`);
    return;
  }

  if (event.type === 'steered') {
    job.phase = 'steered';
    job.recentActivities.push({ kind: 'steer', phase: 'started', at: nowIso });
    if (job.recentActivities.length > MAX_RECENT_ACTIVITIES) {
      job.recentActivities.splice(0, job.recentActivities.length - MAX_RECENT_ACTIVITIES);
    }
    job.lastActivityMonoMs = performance.now();
    job.lastActivityAt = nowIso;
    notifyJobProgressListeners(job, 'turn steered');
    return;
  }

  if (event.type === 'compacted') {
    job.phase = 'compacted';
    job.recentActivities.push({ kind: 'contextCompaction', phase: 'completed', at: nowIso });
    if (job.recentActivities.length > MAX_RECENT_ACTIVITIES) {
      job.recentActivities.splice(0, job.recentActivities.length - MAX_RECENT_ACTIVITIES);
    }
    job.lastActivityMonoMs = performance.now();
    job.lastActivityAt = nowIso;
    notifyJobProgressListeners(job, 'context compacted');
    return;
  }

  if (event.type === 'activity') {
    if (job.turnId && event.turnId && event.turnId !== job.turnId) return;
    if (typeof event.kind !== 'string' || (event.phase !== 'started' && event.phase !== 'completed')) return;
    const entry = {
      kind: event.kind,
      phase: event.phase,
      at: nowIso,
    };
    if (typeof event.itemId === 'string' && event.itemId) {
      if (event.phase === 'started') {
        job.activeActivities.set(event.itemId, entry);
      } else {
        job.activeActivities.delete(event.itemId);
      }
    }
    if (event.phase === 'started') {
      job.phase = phaseFromActivityKind(event.kind);
    }
    job.recentActivities.push(entry);
    if (job.recentActivities.length > MAX_RECENT_ACTIVITIES) {
      job.recentActivities.splice(0, job.recentActivities.length - MAX_RECENT_ACTIVITIES);
    }
    job.lastActivityMonoMs = performance.now();
    job.lastActivityAt = nowIso;
    notifyJobProgressListeners(job, `${event.kind}:${event.phase}`);
    return;
  }

  if (event.type === 'tokenUsage') {
    if (job.turnId && event.turnId && event.turnId !== job.turnId) return;
    const usage = event.usage;
    if (isPlainObject(usage) && typeof usage.totalTokens === 'number' && Number.isFinite(usage.totalTokens)) {
      const summary = formatUsageSummary(usage);
      job.tokenUsage = {
        totalTokens: usage.totalTokens,
        modelContextWindow:
          typeof usage.modelContextWindow === 'number' && Number.isFinite(usage.modelContextWindow)
            ? usage.modelContextWindow
            : null,
        utilizationPct: summary?.pct ?? null,
      };
      job.lastActivityMonoMs = performance.now();
      job.lastActivityAt = nowIso;
      notifyJobProgressListeners(job, summary?.tokenField ?? `tokens=${usage.totalTokens}`);
    }
    return;
  }

  if (event.type === 'unattended-decision') {
    job.lastActivityMonoMs = performance.now();
    job.lastActivityAt = nowIso;
  }
}

function snapshotTelemetry(job) {
  let currentActivity = null;
  for (const value of job.activeActivities.values()) {
    currentActivity = value;
  }
  return {
    turnId: job.turnId,
    phase: job.phase ?? null,
    lastActivityAt: job.lastActivityAt,
    idleMs: Math.max(0, Math.round(performance.now() - job.lastActivityMonoMs)),
    currentActivity: currentActivity ? { ...currentActivity } : null,
    activeCount: job.activeActivities.size,
    recentActivities: job.recentActivities.map((item) => ({ ...item })),
    plan: job.plan
      ? {
          explanation: job.plan.explanation,
          steps: job.plan.steps.map((s) => ({ ...s })),
        }
      : null,
    diffSummary: job.diffSummary
      ? {
          filesChangedCount: job.diffSummary.filesChangedCount,
          files: [...job.diffSummary.files],
        }
      : null,
    tokenUsage: job.tokenUsage ? { ...job.tokenUsage } : null,
  };
}

async function main() {
  const config = loadConfig();
  const tomlDefaults = readCodexTomlDefaults(config.codexHome);
  const runtimeDefaults = {
    model: config.model ?? null,
    reasoningEffort: config.reasoningEffort ?? null,
  };
  const recentCompletedJobs = [];
  const getEffectiveDefaults = () => ({
    model: runtimeDefaults.model ?? config.model ?? tomlDefaults.model ?? null,
    reasoningEffort: runtimeDefaults.reasoningEffort ?? config.reasoningEffort ?? tomlDefaults.reasoningEffort ?? null,
    modelSource: runtimeDefaults.model ? 'monitor' : config.model ? 'env' : tomlDefaults.model ? 'config.toml' : 'default',
    effortSource: runtimeDefaults.reasoningEffort ? 'monitor' : config.reasoningEffort ? 'env' : tomlDefaults.reasoningEffort ? 'config.toml' : 'default',
  });
  const recordJobChat = (job, record) => {
    try {
      record();
    } catch (error) {
      // Keep model job receipts and waits available when writing chat history fails.
      logError(`failed to write chat history for job ${job.id}: ${error.message}`);
    }
  };

  const store = await openCodexSessionStore({
    file: config.storePath,
    ttlMs: config.ttlMs,
    maxSessions: config.maxSessions,
  });
  const chatStore = openChatStore({ file: config.chatStorePath });
  const chatAssetsDir = path.dirname(config.storePath);
  const chatBackgroundMetaPath = path.join(chatAssetsDir, 'chat-background.json');
  const chatAvatarsMetaPath = path.join(chatAssetsDir, 'chat-avatars.json');

  function readChatBackgroundMeta() {
    try {
      const meta = JSON.parse(readFileSync(chatBackgroundMetaPath, 'utf8'));
      if (!isPlainObject(meta) || meta.version !== 1 || typeof meta.hasImage !== 'boolean'
          || !Number.isInteger(meta.softness) || meta.softness < 0 || meta.softness > 100
          || (meta.hasImage
            ? !CHAT_BACKGROUND_MIME_TYPES.has(meta.filename) || CHAT_BACKGROUND_MIME_TYPES.get(meta.filename) !== meta.mimeType
              || typeof meta.revision !== 'string' || !/^[0-9a-f]{8}$/.test(meta.revision)
            : meta.filename !== null || meta.mimeType !== null || meta.revision !== null)) {
        throw new Error(`Invalid chat background metadata: ${chatBackgroundMetaPath}`);
      }
      if (meta.hasImage && !statSync(path.join(chatAssetsDir, meta.filename)).isFile()) {
        return { ...DEFAULT_CHAT_BACKGROUND };
      }
      return meta;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { ...DEFAULT_CHAT_BACKGROUND };
    }
  }

  function writeChatAsset(file, contents) {
    mkdirSync(chatAssetsDir, { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, contents, { mode: 0o600, flag: 'wx' });
    try {
      renameSync(tmp, file);
    } catch (error) {
      rmSync(tmp, { force: true });
      throw error;
    }
  }

  function writeChatBackgroundMeta(meta) {
    writeChatAsset(chatBackgroundMetaPath, JSON.stringify(meta, null, 2) + '\n');
  }

  function readChatAvatarsMeta() {
    let meta;
    try {
      meta = JSON.parse(readFileSync(chatAvatarsMetaPath, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { gemini: null, codex: null, user: null };
    }
    const invalidMeta = () => new Error(`Invalid chat avatar metadata: ${chatAvatarsMetaPath}`);
    if (!isPlainObject(meta) || meta.version !== 1 || !isPlainObject(meta.avatars)) throw invalidMeta();
    return mapChatAvatars(meta.avatars, (avatar, role) => {
      if (avatar === null) return null;
      if (!isPlainObject(avatar)) throw invalidMeta();
      const { filename, mimeType, revision } = avatar;
      const format = typeof mimeType === 'string' && mimeType.startsWith('image/') ? mimeType.slice(6) : '';
      const extension = format === 'jpeg' ? 'jpg' : format;
      if (!CHAT_AVATAR_FORMAT.test(format) || filename !== `chat-avatar-${role}.${extension}`
          || typeof revision !== 'string' || !/^[0-9a-f]{8}$/.test(revision)) throw invalidMeta();
      return avatar;
    });
  }

  const diskJobs = createDiskJobStore(config.jobsDir, {
    serverName: SERVER_NAME,
    jobTtlMs: JOB_TTL_MS,
    staleTempFileMs: STALE_TEMP_FILE_MS,
    logError,
  });
  diskJobs.sweep();

  const warmPool = createWarmCodexPool({
    idleMs: config.warmIdleMs,
  });

  const makeArchiveFn = (fallbackCwd, signal) => async ({ threadId, cwd: entryCwd }, callSignal) => {
    const effectiveSignal = callSignal ?? signal;
    await warmPool.evict(threadId);
    return archiveCodexThread({
      spawn: spawnSubprocess,
      wrapperPath: config.wrapperPath,
      codexAnchorPath: config.codexAnchorPath,
      threadId,
      cwd: resolveAccessibleCwd(entryCwd ?? fallbackCwd, pluginRoot),
      env: config.childEnv,
      eofGraceMs: config.eofGraceMs,
      disposeGraceMs: config.disposeGraceMs,
      signal: effectiveSignal,
      codexHome: config.codexHome,
      requestTimeoutMs: config.requestTimeoutMs,
    });
  };

  const makeReadReconcileFn = () => async (row, signal) => {
    try {
      await warmPool.evict(row.threadId);
      await archiveCodexThread({
        spawn: spawnSubprocess,
        wrapperPath: config.wrapperPath,
        codexAnchorPath: config.codexAnchorPath,
        threadId: row.threadId,
        cwd: resolveAccessibleCwd(row.cwd, pluginRoot),
        env: config.childEnv,
        eofGraceMs: config.eofGraceMs,
        disposeGraceMs: config.disposeGraceMs,
        signal,
        codexHome: config.codexHome,
        requestTimeoutMs: config.requestTimeoutMs,
      });
      return 'archived';
    } catch {
      return 'uncertain';
    }
  };

  const makeUncertainReconcileFn = () => async (row, signal) => {
    await warmPool.evict(row.threadId);
    return probeCodexThread({
      spawn: spawnSubprocess,
      wrapperPath: config.wrapperPath,
      codexAnchorPath: config.codexAnchorPath,
      threadId: row.threadId,
      cwd: resolveAccessibleCwd(row.cwd, pluginRoot),
      env: config.childEnv,
      eofGraceMs: config.eofGraceMs,
      disposeGraceMs: config.disposeGraceMs,
      signal,
      codexHome: config.codexHome,
      requestTimeoutMs: config.requestTimeoutMs,
    });
  };

  const ownedRuns = new Set();
  const inFlightOps = new Set();
  const jobs = new Map();
  const inFlightRequests = new Map();
  let shuttingDown = false;
  let shutdownPromise;
  let syncOffset = chatStore.getSyncOffset(config.syncEventsPath);

  function resolveConversationId({ explicit, hostConversationId, sessionKey, cwd }) {
    if (explicit) return explicit;
    if (hostConversationId) return hostConversationId;
    if (sessionKey) {
      const conversationId = chatStore.resolveConversationForSession(sessionKey);
      if (conversationId) return conversationId;
    }
    if (cwd) {
      const normalized = normalizeCwdPath(cwd);
      for (const conversation of chatStore.getConversations()) {
        if (!conversation.cwd) continue;
        const other = normalizeCwdPath(conversation.cwd);
        if (isSameOrDescendant(normalized, other) || isSameOrDescendant(other, normalized)) return conversation.id;
      }
    }
    return chatStore.getActiveConversationId();
  }

  function messageRoom({ conversationId, sessionKey, cwd, legacyRoomId = sessionKey || 'default' }) {
    if (!conversationId) return { conversationId: null, roomId: legacyRoomId };
    chatStore.upsertConversation({ id: conversationId, cwd, sessionKey });
    return { conversationId, roomId: convRoomId(conversationId) };
  }

  function applySyncEvent(event) {
    if (!isPlainObject(event) || typeof event.conversationId !== 'string') return;
    const id = event.conversationId.trim();
    if (!id || id.length > 128) return;
    const title = typeof event.title === 'string' ? event.title : null;
    const cwd = typeof event.cwd === 'string' ? event.cwd : null;
    const updatedAt = typeof event.ts === 'string' && Number.isFinite(Date.parse(event.ts))
      ? new Date(event.ts).toISOString() : undefined;
    const metadata = { id, title, cwd, updatedAt };
    switch (event.type) {
      case 'conversation_meta':
        chatStore.upsertConversation(metadata);
        break;
      case 'tool_context': {
        const sessionKey = typeof event.sessionKey === 'string' ? event.sessionKey.trim() : '';
        chatStore.upsertConversation({ ...metadata, sessionKey });
        if (!sessionKey) break;
        chatStore.rebindSessionMessages(sessionKey, id);
        for (const job of jobs.values()) {
          if (job.settled || job.conversationId || job.sessionKey !== sessionKey) continue;
          job.conversationId = id;
          job.roomId = convRoomId(id);
        }
        break;
      }
      case 'user_message': {
        if (typeof event.externalId !== 'string' || !event.externalId || typeof event.text !== 'string') break;
        const images = Array.isArray(event.images)
          ? event.images.filter((image) => typeof image?.name === 'string' && typeof image.path === 'string') : [];
        chatStore.upsertConversation(metadata);
        chatStore.append({
          sender: 'user', senderName: '你', target: 'gemini', kind: 'chat',
          conversationId: id, roomId: convRoomId(id), cwd, externalId: event.externalId, text: event.text,
          images: images.length ? images : null, createdAt: typeof event.createdAt === 'string' ? event.createdAt : updatedAt,
        });
        break;
      }
      case 'bind_sidebar_message':
        if (typeof event.text !== 'string') break;
        chatStore.upsertConversation(metadata);
        chatStore.bindRecentUnboundUserMessage(id, event.text);
        break;
    }
  }

  function ingestSyncEvents() {
    let fd;
    try {
      fd = openSync(config.syncEventsPath, 'r');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    try {
      const { size } = fstatSync(fd);
      let offset = size < syncOffset ? 0 : syncOffset;
      if (size > offset) {
        const buffer = Buffer.alloc(size - offset);
        const bytesRead = readSync(fd, buffer, 0, buffer.length, offset);
        const end = buffer.subarray(0, bytesRead).lastIndexOf(0x0A);
        if (end >= 0) {
          for (const line of buffer.toString('utf8', 0, end).split('\n')) {
            if (!line.trim()) continue;
            let event;
            try {
              event = JSON.parse(line);
            } catch (error) {
              if (!(error instanceof SyntaxError)) throw error;
              continue;
            }
            applySyncEvent(event);
          }
          offset += end + 1;
        }
      }
      if (offset !== syncOffset) {
        // Checkpoint consumed lines so a server restart preserves cleared rooms.
        chatStore.setSyncOffset(config.syncEventsPath, offset);
        syncOffset = offset;
      }
    } finally {
      closeSync(fd);
    }
  }

  const trackOp = (promise) => {
    inFlightOps.add(promise);
    const cleanup = () => inFlightOps.delete(promise);
    promise.then(cleanup, cleanup);
    return promise;
  };

  const sendMessage = (payload) => {
    if (process.stdout.destroyed || process.stdout.writableEnded) return;
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  };

  const sendResult = (id, result) => {
    if (id === undefined) return;
    sendMessage({ jsonrpc: '2.0', id, result });
  };

  const sendError = (id, code, message, data) => {
    if (id === undefined) return;
    sendMessage({
      jsonrpc: '2.0',
      id,
      error: {
        code,
        message,
        ...(data !== undefined ? { data } : {}),
      },
    });
  };

  const persistJobReceiptIfUnclaimed = (job) => {
    if (job.persistedToDisk) return true;
    if (!job.settled || job.claimed || !job.publishedRunning) return true;
    const settledAt = job.settledAt ?? Date.now();
    const ok = diskJobs.writeJob({
      version: 1,
      jobId: job.id,
      startedAt: job.startedAt,
      settledAt,
      expiresAt: settledAt + JOB_TTL_MS,
      description: job.description,
      sessionKey: job.sessionKey ?? null,
      threadId: job.threadId ?? null,
      cwd: job.cwd,
      result: job.result,
    });
    if (ok) {
      job.persistedToDisk = true;
    }
    return ok;
  };

  const persistJobReceiptWithRetry = async (job, { attempts = 3, retryDelayMs = 50 } = {}) => {
    for (let i = 0; i < attempts; i += 1) {
      if (persistJobReceiptIfUnclaimed(job)) return true;
      if (i + 1 < attempts) {
        await delay(retryDelayMs).catch(() => {});
      }
    }
    return false;
  };

  const claimJob = (job) => {
    if (job.claimed) return null;
    job.claimed = true;
    if (job.expiryTimer !== undefined) {
      clearTimeout(job.expiryTimer);
      job.expiryTimer = undefined;
    }
    jobs.delete(job.id);
    if (job.persistedToDisk) {
      // Unify single-claim ownership with disk receipts via atomic rename claim.
      return diskJobs.claimJobFromDisk(job.id);
    }
    diskJobs.deleteJob(job.id);
    return job.result;
  };

  const buildRunningResponse = (job) => {
    if (!job._autoClaimOnSettle) {
      job.publishedRunning = true;
      persistJobReceiptIfUnclaimed(job);
    }
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              status: 'running',
              jobId: job.id,
              description: job.description,
              ...(job.sessionKey !== undefined ? { sessionKey: job.sessionKey } : {}),
              ...(job.threadId !== undefined ? { threadId: job.threadId } : {}),
              cwd: job.cwd,
              elapsedMs: Date.now() - job.startedAt,
              telemetry: snapshotTelemetry(job),
              message:
                'Codex is still running in the background. Call subagent_codex_wait with this jobId to continue waiting (or cancel: true to abort).',
            },
            null,
            2,
          ),
        },
      ],
    };
  };

  const awaitJobWithin = async (job, waitMs, requestSignal) => {
    if (job.settled) {
      const claimed = claimJob(job);
      return claimed === null
        ? { settled: true, alreadyClaimed: true }
        : { settled: true, result: claimed };
    }
    if (requestSignal?.aborted) {
      throw requestSignal.reason instanceof Error
        ? requestSignal.reason
        : new Error(String(requestSignal.reason ?? 'aborted'));
    }

    const waitCancel = new AbortController();
    const onRequestAbort = () => {
      waitCancel.abort(requestSignal.reason ?? new Error('Request cancelled by MCP client'));
    };
    requestSignal?.addEventListener('abort', onRequestAbort, { once: true });

    try {
      const outcome = await Promise.race([
        job.done.then((result) => ({ settled: true, result })),
        delay(waitMs, waitCancel.signal).then(() => ({ settled: false })),
      ]);
      waitCancel.abort();
      if (outcome.settled) {
        if (job._autoClaimOnSettle) return outcome;
        const claimed = claimJob(job);
        return claimed === null
          ? { settled: true, alreadyClaimed: true }
          : { settled: true, result: claimed };
      }
      return { settled: false };
    } finally {
      requestSignal?.removeEventListener('abort', onRequestAbort);
    }
  };

  const attachProgressListener = (job, progressToken) => {
    if (progressToken === undefined || !job?.progressListeners) return () => {};
    let step = 0;
    let lastSentMono = -Infinity;
    const listener = (label) => {
      const nowMono = performance.now();
      if (nowMono - lastSentMono < PROGRESS_THROTTLE_MS) return;
      lastSentMono = nowMono;
      step += 1;
      const elapsedSec = Math.round((Date.now() - job.startedAt) / 1000);
      sendMessage({
        jsonrpc: '2.0',
        method: 'notifications/progress',
        params: {
          progressToken,
          progress: step,
          message: `[${elapsedSec}s] ${label}`,
        },
      });
    };
    job.progressListeners.add(listener);
    return () => {
      job.progressListeners.delete(listener);
    };
  };

  const createJobRecord = (validated, { conversationId, roomId }) => {
    const jobId = randomUUID();
    const jobController = new AbortController();
    const nowMs = Date.now();
    const nowMono = performance.now();
    return {
      id: jobId,
      description: validated.description,
      sessionKey: validated.sessionKey,
      threadId: validated.threadId,
      cwd: validated.cwd,
      conversationId,
      roomId,
      model: validated.model ?? null,
      startedAt: nowMs,
      lastActivityMonoMs: nowMono,
      lastActivityAt: new Date(nowMs).toISOString(),
      turnId: null,
      phase: null,
      plan: null,
      diffSummary: null,
      liveNotes: [],
      _seenDiffFiles: new Set(),
      tokenUsage: null,
      activeActivities: new Map(),
      recentActivities: [],
      progressListeners: new Set(),
      activeRun: null,
      publishedRunning: false,
      persistedToDisk: false,
      claimed: false,
      controller: jobController,
      settled: false,
      settledAt: null,
      result: null,
      expiryTimer: undefined,
      done: null,
    };
  };

  const attachJobCompletion = (job, runPromise) => {
    job.done = runPromise.then((finalResult) => {
      recordJobChat(job, ingestSyncEvents);
      job.settled = true;
      job.settledAt = Date.now();
      job.result = finalResult;
      job.activeActivities.clear();
      job.activeRun = null;
      const changedHint = job.diffSummary?.files ?? [];
      const fileChanges = changedHint.length > 0
        ? collectWorkspaceFileChanges(job.cwd, changedHint)
        : { files: [], totals: { filesChangedCount: 0, totalAdded: 0, totalDeleted: 0 } };
      const fullText = extractResultText(finalResult);
      const summary = fullText.length > 420 ? `${fullText.slice(0, 417)}...` : fullText;
      const elapsedMs = Math.max(0, job.settledAt - job.startedAt);
      const status = finalResult.isError ? 'failed' : 'completed';
      recentCompletedJobs.unshift({
        jobId: job.id,
        description: job.description,
        sessionKey: job.sessionKey ?? null,
        threadId: job.threadId ?? null,
        cwd: job.cwd,
        status,
        elapsedMs,
        finishedAt: new Date(job.settledAt).toISOString(),
        summary,
        fileChanges: fileChanges.files,
        totals: fileChanges.totals,
        tokenUsage: job.tokenUsage ? { ...job.tokenUsage } : null,
      });
      if (recentCompletedJobs.length > MAX_RECENT_COMPLETED_JOBS) {
        recentCompletedJobs.length = MAX_RECENT_COMPLETED_JOBS;
      }
      recordJobChat(job, () => {
        if (!chatStore.hasJobResult(job.id)) {
          chatStore.append({
            sender: 'codex',
            senderName: '啥子龙',
            target: job._initiatedBy === 'user' ? 'user' : 'all',
            kind: 'result',
            text: job._cancelled ? '任务已取消。' : (summary || (finalResult.isError ? '任务执行失败。' : '任务已完成。')),
            detail: fullText.length > 420 ? fullText : null,
            jobId: job.id,
            roomId: job.roomId,
            conversationId: job.conversationId,
            sessionKey: job.sessionKey,
            cwd: job.cwd,
            model: job.model ?? getEffectiveDefaults().model,
            elapsedMs,
            status: job._cancelled ? 'cancelled' : status,
            fileChanges: fileChanges.files,
            totals: fileChanges.totals,
          });
        }
      });
      if (job._autoClaimOnSettle) {
        claimJob(job);
        return finalResult;
      }
      persistJobReceiptIfUnclaimed(job);
      if (jobs.has(job.id) && !job.claimed && job.expiryTimer === undefined) {
        job.expiryTimer = setTimeout(() => {
          jobs.delete(job.id);
          diskJobs.deleteJob(job.id);
        }, JOB_TTL_MS);
        job.expiryTimer.unref?.();
      }
      return finalResult;
    });
    jobs.set(job.id, job);
    return job;
  };

  const startBackgroundCodexJob = (validated, chatRoom, initiatedBy = 'gemini') => {
    const job = createJobRecord(validated, chatRoom);
    job._initiatedBy = initiatedBy;
    job._autoClaimOnSettle = initiatedBy === 'user';
    const jobController = job.controller;

    const runPromise = (async () => {
      const hasSelector = validated.sessionKey !== undefined || validated.threadId !== undefined;
      let lease;
      try {
        if (hasSelector) {
          const existing = await store.getOwnedThread({
            sessionKey: validated.sessionKey,
            threadId: validated.threadId,
            cwd: validated.cwd,
          });
          if (!existing && validated.sessionKey !== undefined && validated.threadId === undefined) {
            await store
              .prune({
                archive: makeArchiveFn(validated.cwd, jobController.signal),
                reconcileClosing: makeReadReconcileFn(),
                reconcileUncertain: makeUncertainReconcileFn(),
                reserveSlots: 1,
                signal: jobController.signal,
              })
              .catch(() => {});
          }
          lease = await store.acquire(
            {
              sessionKey: validated.sessionKey,
              threadId: validated.threadId,
              cwd: validated.cwd,
              model: validated.explicitModel,
              defaultModel: validated.model,
              reconcileUncertain: makeUncertainReconcileFn(),
            },
            jobController.signal,
          );
          if (lease.threadId) {
            job.threadId = lease.threadId;
          }
        }

        const promptBlocks = [
          { type: 'text', text: validated.prompt },
          ...validated.images.map((imagePath) => ({ type: 'localImage', path: imagePath })),
        ];

        let run;
        try {
          run = await startCodexRun(
            {
              cwd: validated.cwd,
              prompt: promptBlocks,
              signal: jobController.signal,
            },
            {
              cwd: validated.cwd,
              model: validated.model,
              explicitModel: validated.explicitModel,
              reasoningEffort: validated.reasoningEffort,
              outputSchema: validated.outputSchema,
              config:
                validated.reasoningEffort !== undefined
                  ? { model_reasoning_effort: validated.reasoningEffort }
                  : undefined,
              permissionMode: validated.permissionMode,
              sandbox: validated.sandbox,
              env: config.childEnv,
              eofGraceMs: config.eofGraceMs,
              disposeGraceMs: config.disposeGraceMs,
              spawn: spawnSubprocess,
              wrapperPath: config.wrapperPath,
              codexAnchorPath: config.codexAnchorPath,
              codexHome: config.codexHome,
              requestTimeoutMs: config.requestTimeoutMs,
              turnTimeoutMs: config.turnTimeoutMs,
              warmPool,
              lease,
              onThreadKnown: (knownId) => {
                job.threadId = knownId;
              },
              onDiagnostic: (event) => {
                recordJobTelemetry(job, event);
              },
              onError: (err, stopReason) => {
                logError(`child run failed (${stopReason}): ${err?.message ?? err}`);
              },
            },
          );
        } catch (error) {
          lease?.release?.();
          throw error;
        }

        job.activeRun = run;
        ownedRuns.add(run);
        const cleanupRun = () => {
          ownedRuns.delete(run);
          if (job.activeRun === run) job.activeRun = null;
        };
        run.result.then(cleanupRun, cleanupRun);

        const res = await run.result;
        if (res.stopReason !== 'completed') {
          const partialText = formatTextOutput(res.output);
          const errorParts = [res.diagnostic || `Codex run failed (${res.stopReason})`];
          if (res.stopReason === 'max-tokens') {
            const usageInfo = formatUsageSummary(res.usage);
            if (usageInfo) {
              errorParts.push(`Context usage: ${usageInfo.tokenField ?? `tokens=${usageInfo.used}`}`);
            }
          }
          if (partialText) {
            errorParts.push(`Partial output:\n${partialText}`);
          }
          return {
            isError: true,
            content: [{ type: 'text', text: errorParts.join('\n\n') }],
          };
        }

        const text = formatTextOutput(res.output);
        let finalText = text;
        if (res.structured?.threadId) {
          job.threadId = res.structured.threadId;
          const usageInfo = formatUsageSummary(res.structured.usage ?? res.usage);
          const footerParts = [
            `threadId=${res.structured.threadId}`,
            `resumed=${Boolean(res.structured.resumed)}`,
          ];
          if (usageInfo?.tokenField) {
            footerParts.push(usageInfo.tokenField);
          }
          const footerLines = [`[codex-thread ${footerParts.join(' ')}]`];
          if (usageInfo?.warning) {
            footerLines.push(usageInfo.warning);
          }
          const footer = footerLines.join('\n');
          finalText = text ? `${text}\n\n${footer}` : footer;
        }

        return {
          content: [{ type: 'text', text: finalText }],
        };
      } catch (error) {
        return formatToolError(error);
      }
    })();

    return attachJobCompletion(job, runPromise);
  };

  const startBackgroundCompactJob = (validated, chatRoom) => {
    const job = createJobRecord(validated, chatRoom);
    const jobController = job.controller;

    const runPromise = (async () => {
      let lease;
      try {
        const existing = await store.getOwnedThread({
          sessionKey: validated.sessionKey,
          threadId: validated.threadId,
          cwd: validated.cwd,
        });
        if (!existing) {
          throw new CodexSessionError(
            CODEX_ERROR_CODES.NOT_FOUND,
            'subagent-codex: target thread was not found in the session store',
          );
        }
        lease = await store.acquire(
          {
            sessionKey: validated.sessionKey,
            threadId: validated.threadId,
            cwd: validated.cwd,
            model: validated.explicitModel,
            defaultModel: validated.model,
            reconcileUncertain: makeUncertainReconcileFn(),
          },
          jobController.signal,
        );

        let run;
        try {
          if (lease.mode !== 'resume' || !lease.threadId) {
            throw new CodexSessionError(
              CODEX_ERROR_CODES.NOT_FOUND,
              'subagent-codex: target thread was not found in the session store',
            );
          }
          job.threadId = lease.threadId;
          await warmPool.evict(lease.threadId);
          run = await compactCodexThread({
            spawn: spawnSubprocess,
            wrapperPath: config.wrapperPath,
            codexAnchorPath: config.codexAnchorPath,
            threadId: lease.threadId,
            cwd: validated.cwd,
            permissionMode: validated.permissionMode,
            sandbox: validated.sandbox,
            explicitModel: validated.explicitModel,
            model: validated.model,
            config:
              validated.reasoningEffort !== undefined
                ? { model_reasoning_effort: validated.reasoningEffort }
                : undefined,
            env: config.childEnv,
            eofGraceMs: config.eofGraceMs,
            disposeGraceMs: config.disposeGraceMs,
            signal: jobController.signal,
            codexHome: config.codexHome,
            requestTimeoutMs: config.requestTimeoutMs,
            turnTimeoutMs: config.turnTimeoutMs,
            lease,
            onDiagnostic: (event) => {
              recordJobTelemetry(job, event);
            },
            onError: (err, stopReason) => {
              logError(`compact run failed (${stopReason}): ${err?.message ?? err}`);
            },
          });
        } catch (error) {
          lease.release?.();
          throw error;
        }

        job.activeRun = run;
        ownedRuns.add(run);
        const cleanupRun = () => {
          ownedRuns.delete(run);
          if (job.activeRun === run) job.activeRun = null;
        };
        run.result.then(cleanupRun, cleanupRun);

        const res = await run.result;
        if (res.stopReason !== 'completed') {
          return {
            isError: true,
            content: [{ type: 'text', text: res.diagnostic || `Codex compaction failed (${res.stopReason})` }],
          };
        }

        const usageInfo = formatUsageSummary(res.structured?.usage ?? res.usage);
        const summary = {
          compacted: true,
          compactedEventObserved: Boolean(res.compacted),
          threadId: lease.threadId,
          ...(validated.sessionKey !== undefined ? { sessionKey: validated.sessionKey } : {}),
          turnId: res.structured?.turnId ?? null,
          ...(usageInfo
            ? {
                used: usageInfo.used,
                contextWindow: usageInfo.window,
                utilizationPct: usageInfo.pct,
              }
            : {}),
          size: res.structured?.size ?? null,
        };
        const footerParts = [`threadId=${lease.threadId}`, 'resumed=true'];
        if (usageInfo?.tokenField) {
          footerParts.push(usageInfo.tokenField);
        }
        return {
          content: [{ type: 'text', text: `${JSON.stringify(summary, null, 2)}\n\n[codex-thread ${footerParts.join(' ')}]` }],
        };
      } catch (error) {
        return formatToolError(error);
      }
    })();

    return attachJobCompletion(job, runPromise);
  };

  const handleSubagentCodex = async (rawArgs, requestSignal, progressToken, hostConversationId) => {
    ingestSyncEvents();
    const validated = validateSubagentArgs(rawArgs, {
      model: runtimeDefaults.model ?? config.model,
      permissionMode: config.permissionMode,
      sandbox: config.sandbox,
      reasoningEffort: runtimeDefaults.reasoningEffort ?? config.reasoningEffort,
      waitMs: config.waitMs,
    });

    if (validated.action === 'close') {
      const closeOp = (async () => {
        const ownedRow = await store.getOwnedThread({
          sessionKey: validated.sessionKey,
          threadId: validated.threadId,
          cwd: validated.cwd,
        });
        if (!ownedRow) {
          throw new CodexSessionError(
            CODEX_ERROR_CODES.NOT_FOUND,
            'subagent-codex: target thread was not found in the session store',
          );
        }
        if (ownedRow.active) {
          throw new CodexSessionError(
            CODEX_ERROR_CODES.BUSY,
            `subagent-codex: thread "${ownedRow.threadId}" has an active run and cannot be closed`,
          );
        }

        const receipt = await store.close(
          {
            sessionKey: validated.sessionKey,
            threadId: validated.threadId,
            cwd: validated.cwd,
          },
          makeArchiveFn(validated.cwd, requestSignal),
        );

        return {
          content: [{ type: 'text', text: JSON.stringify(receipt, null, 2) }],
        };
      })();
      return await trackOp(closeOp);
    }

    if (validated.action === 'fork') {
      const forkOp = (async () => {
        const lease = await store.acquireFork(
          {
            sourceSessionKey: validated.sessionKey,
            sourceThreadId: validated.threadId,
            targetSessionKey: validated.targetSessionKey,
            cwd: validated.cwd,
            model: validated.explicitModel,
            defaultModel: validated.model,
            reconcileUncertain: makeUncertainReconcileFn(),
            prune: (pruneOpts) =>
              store.prune({
                archive: makeArchiveFn(validated.cwd, requestSignal),
                reconcileClosing: makeReadReconcileFn(),
                reconcileUncertain: makeUncertainReconcileFn(),
                ...pruneOpts,
              }),
          },
          requestSignal,
        );
        try {
          await warmPool.evict(lease.sourceThreadId);
          const receipt = await forkCodexThread({
            spawn: spawnSubprocess,
            wrapperPath: config.wrapperPath,
            codexAnchorPath: config.codexAnchorPath,
            sourceThreadId: lease.sourceThreadId,
            lastTurnId: validated.lastTurnId,
            cwd: validated.cwd,
            permissionMode: validated.permissionMode,
            sandbox: validated.sandbox,
            explicitModel: validated.explicitModel,
            model: validated.model,
            config:
              validated.reasoningEffort !== undefined
                ? { model_reasoning_effort: validated.reasoningEffort }
                : undefined,
            env: config.childEnv,
            eofGraceMs: config.eofGraceMs,
            disposeGraceMs: config.disposeGraceMs,
            signal: requestSignal,
            codexHome: config.codexHome,
            requestTimeoutMs: config.requestTimeoutMs,
            lease,
          });
          return {
            content: [
              {
                type: 'text',
                text: `${JSON.stringify(receipt, null, 2)}\n\n[codex-thread threadId=${receipt.threadId} resumed=false]`,
              },
            ],
          };
        } catch (error) {
          lease.release?.();
          throw error;
        }
      })();
      return await trackOp(forkOp);
    }

    const conversationId = resolveConversationId({ ...validated, hostConversationId });
    const chatRoom = messageRoom({ ...validated, conversationId });
    const job =
      validated.action === 'compact'
        ? startBackgroundCompactJob(validated, chatRoom)
        : startBackgroundCodexJob(validated, chatRoom);
    if (validated.action === 'run') {
      recordJobChat(job, () => {
        const preview = validated.prompt.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join('\n');
        chatStore.setDefaultCwd(validated.cwd);
        chatStore.append({
          sender: 'gemini',
          senderName: '哈基米',
          target: 'codex',
          kind: 'dispatch',
          text: `「${validated.description}」\n${preview.slice(0, 220)}`,
          detail: validated.prompt.length > 220 ? validated.prompt : null,
          jobId: job.id,
          ...chatRoom,
          sessionKey: validated.sessionKey,
          cwd: validated.cwd,
          model: validated.model ?? getEffectiveDefaults().model,
          sandbox: validated.sandbox ?? 'workspace-write',
        });
      });
    }

    const detachProgress = attachProgressListener(job, progressToken);
    try {
      const waitRes = await awaitJobWithin(job, validated.waitMs, requestSignal);
      if (waitRes.settled) {
        if (waitRes.alreadyClaimed) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Unknown or already claimed jobId: ${job.id}` }],
          };
        }
        return waitRes.result;
      }
      return buildRunningResponse(job);
    } catch (error) {
      // Explicit client cancellation on the initiating request tears down the job cleanly.
      job._cancelled = true;
      job.controller.abort(error instanceof Error ? error : new Error(String(error)));
      await Promise.race([job.done, delay(5_000).catch(() => {})]);
      claimJob(job);
      throw error;
    } finally {
      detachProgress();
    }
  };

  const waitForJob = async (rawArgs, requestSignal, progressToken, source) => {
    ingestSyncEvents();
    const validated = validateWaitArgs(rawArgs, { waitMs: config.waitMs });
    const job = jobs.get(validated.jobId);
    if (!job) {
      if (validated.steer !== undefined) {
        const peeked = diskJobs.peekJobFromDisk(validated.jobId);
        if (peeked) {
          return {
            isError: true,
            content: [
              {
                type: 'text',
                text: `Cannot steer job ${validated.jobId} because it has already finished (call subagent_codex_wait without steer to retrieve the result).`,
              },
            ],
          };
        }
        return {
          isError: true,
          content: [{ type: 'text', text: `Unknown or already claimed jobId: ${validated.jobId}` }],
        };
      }

      const diskResult = diskJobs.claimJobFromDisk(validated.jobId);
      if (diskResult) {
        if (validated.cancel) {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ status: 'cancelled', jobId: validated.jobId }, null, 2),
              },
            ],
          };
        }
        return diskResult;
      }
      return {
        isError: true,
        content: [{ type: 'text', text: `Unknown or already claimed jobId: ${validated.jobId}` }],
      };
    }

    if (validated.cancel) {
      job._cancelled = true;
      job.controller.abort(new Error('Cancelled via subagent_codex_wait'));
      await Promise.race([job.done, delay(5_000).catch(() => {})]);
      claimJob(job);
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ status: 'cancelled', jobId: validated.jobId }, null, 2),
          },
        ],
      };
    }

    if (validated.steer !== undefined) {
      if (job.settled) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `Cannot steer job ${validated.jobId} because it has already finished (call subagent_codex_wait without steer to retrieve the result).`,
            },
          ],
        };
      }
      const steerImages = validateLocalImages(validated.images, job.cwd, {
        toolName: 'subagent_codex_wait',
        serverName: SERVER_NAME,
      });
      if (!job.activeRun || typeof job.activeRun.steer !== 'function') {
        throw new Error(`subagent_codex_wait: job ${validated.jobId} is not in an active steerable turn`);
      }
      const steerBlocks = [
        { type: 'text', text: validated.steer },
        ...steerImages.map((imagePath) => ({ type: 'localImage', path: imagePath })),
      ];
      await job.activeRun.steer(steerBlocks, { signal: requestSignal });
      recordJobChat(job, () => chatStore.append({
        sender: source === 'app' ? 'user' : 'gemini',
        senderName: source === 'app' ? '你' : '哈基米',
        target: 'codex',
        kind: 'steer',
        text: validated.steer,
        jobId: job.id,
        conversationId: job.conversationId,
        // Legacy model steering was logged by session key, including app group sessions.
        roomId: job.conversationId ? job.roomId : undefined,
        sessionKey: job.sessionKey,
        cwd: job.cwd,
      }));
    }

    const detachProgress = attachProgressListener(job, progressToken);
    try {
      const waitRes = await awaitJobWithin(job, validated.waitMs, requestSignal);
      if (waitRes.settled) {
        if (waitRes.alreadyClaimed) {
          return {
            isError: true,
            content: [{ type: 'text', text: `Unknown or already claimed jobId: ${validated.jobId}` }],
          };
        }
        return waitRes.result;
      }
      return buildRunningResponse(job);
    } finally {
      detachProgress();
    }
  };

  const buildMonitorSnapshot = ({
    includeLiveNotes = true, boundConversationId = null, hostConversationId = null,
  } = {}) => {
    ingestSyncEvents();
    const now = Date.now();
    const sessions = store.list();
    const conversations = chatStore.getConversations();
    const effectiveHostCid = hostConversationId ?? null;
    const effectiveBoundCid = boundConversationId ?? effectiveHostCid ?? chatStore.getActiveConversationId() ?? null;
    const boundRoomId = effectiveBoundCid ? convRoomId(effectiveBoundCid) : null;
    const hasConversationMode = Boolean(effectiveHostCid || boundConversationId || conversations.length > 0);
    const inMemoryIds = new Set();
    const activeJobs = [...jobs.values()].map((job) => {
      inMemoryIds.add(job.id);
      let fileChanges = job._cachedFileChanges ?? null;
      if (job.diffSummary?.files?.length) {
        const sig = `${job.diffSummary.filesChangedCount}:${job.diffSummary.files.join('|')}`;
        if (job._fileChangesSig !== sig) {
          fileChanges = collectWorkspaceFileChanges(job.cwd, job.diffSummary.files);
          job._fileChangesSig = sig;
          job._cachedFileChanges = fileChanges;
        }
      }
      return {
        jobId: job.id,
        description: job.description,
        sessionKey: job.sessionKey ?? null,
        conversationId: job.conversationId,
        roomId: job.roomId,
        threadId: job.threadId ?? null,
        cwd: job.cwd,
        model: job.model ?? getEffectiveDefaults().model,
        status: job.settled ? 'completed_unclaimed' : 'running',
        elapsedMs: now - job.startedAt,
        telemetry: snapshotTelemetry(job),
        ...(includeLiveNotes ? { liveNotes: [...job.liveNotes] } : {}),
        ...(fileChanges ? { fileChanges: fileChanges.files, totals: fileChanges.totals } : {}),
      };
    });
    for (const job of diskJobs.listUnclaimed(inMemoryIds)) {
      const conversationId = job.sessionKey ? chatStore.resolveConversationForSession(job.sessionKey) : null;
      activeJobs.push({ ...job, conversationId, roomId: conversationId ? convRoomId(conversationId) : null });
    }
    const chatMessages = chatStore.listMessages();
    const defaultCwd = chatStore.getMeta().defaultCwd || sessions[0]?.cwd
      || activeJobs[0]?.cwd || recentCompletedJobs[0]?.cwd || null;
    const groupSessionKey = defaultCwd ? defaultGroupSessionKeyForCwd(defaultCwd) : null;
    const knownWorkspaces = [...new Set([
      defaultCwd,
      ...conversations.map((conversation) => conversation.cwd),
      ...[sessions, activeJobs, recentCompletedJobs, chatMessages].flatMap((items) => items.map((item) => item.cwd)),
    ].filter(Boolean))];
    const legacyCount = chatMessages.filter((message) => !message.conversationId).length;
    const chatRooms = [{ id: 'all', label: '全部消息', kind: 'all', count: chatMessages.length }];
    if (hasConversationMode) {
      const messageCounts = new Map();
      for (const { roomId } of chatMessages) {
        messageCounts.set(roomId, (messageCounts.get(roomId) ?? 0) + 1);
      }
      const runningJobs = activeJobs.filter((job) => job.status === 'running');
      const runningRooms = new Set(runningJobs.map((job) => job.roomId));
      const conversationRooms = conversations.map(({ id, title, cwd }) => {
        const roomId = convRoomId(id);
        return {
          id: roomId,
          label: title || (cwd && path.basename(cwd)) || `对话 ${id.slice(0, 6)}`,
          kind: 'conversation',
          conversationId: id,
          isCurrent: id === (effectiveHostCid ?? effectiveBoundCid),
          cwd,
          count: messageCounts.get(roomId) ?? 0,
          running: runningRooms.has(roomId),
        };
      });
      const boundIndex = conversationRooms.findIndex((room) => room.id === boundRoomId);
      if (boundIndex > 0) {
        conversationRooms.unshift(...conversationRooms.splice(boundIndex, 1));
      } else if (boundRoomId && boundIndex === -1) {
        conversationRooms.unshift({
          id: boundRoomId, label: '当前对话', kind: 'conversation', conversationId: effectiveBoundCid,
          isCurrent: true, cwd: null, count: 0, running: false,
        });
      }
      chatRooms.push(...conversationRooms);
      const coveredSessionKeys = new Set(conversations.flatMap((conversation) => conversation.sessionKeys));
      const legacyRunning = runningJobs.some((job) => !job.conversationId)
        || sessions.some((session) => session.active && !coveredSessionKeys.has(session.sessionKey));
      if (legacyCount > 0 || legacyRunning) {
        chatRooms.push({ id: 'legacy', label: '历史归档', kind: 'legacy', cwd: null, count: legacyCount, running: legacyRunning });
      }
    } else {
      const rooms = new Map();
      const getRoom = (id, cwd) => {
        if (!rooms.has(id)) {
          rooms.set(id, { id, label: id === 'default' ? '默认群聊' : id, cwd: null, count: 0, running: false });
        }
        const room = rooms.get(id);
        room.cwd ||= (id === 'default' ? defaultCwd : cwd) || cwd || null;
        return room;
      };
      for (const session of sessions) {
        if (session.sessionKey) {
          getRoom(session.sessionKey === groupSessionKey ? 'default' : session.sessionKey, session.cwd);
        }
      }
      for (const job of activeJobs) {
        if (job.sessionKey || job.status === 'running') {
          const id = job.sessionKey === groupSessionKey ? 'default' : job.sessionKey ?? 'default';
          const room = getRoom(id, job.cwd);
          room.running ||= job.status === 'running';
        }
      }
      for (const message of [...chatMessages].reverse()) {
        getRoom(message.roomId, message.cwd).count += 1;
      }
      rooms.delete('all');
      chatRooms.push(...rooms.values());
    }
    const { hasImage, softness, revision } = readChatBackgroundMeta();
    return {
      sessions,
      activeJobs,
      recentCompletedJobs: [...recentCompletedJobs],
      runtimeDefaults: { ...runtimeDefaults },
      effectiveDefaults: getEffectiveDefaults(),
      availableModels: readCodexAvailableModels(config.codexHome),
      serverTime: now,
      chatMessages,
      defaultCwd,
      groupSessionKey,
      knownWorkspaces,
      hostConversationId: effectiveHostCid,
      activeConversationId: effectiveBoundCid,
      boundRoomId,
      conversations,
      legacyCount,
      chatRooms,
      chatBackground: { hasImage, softness, revision },
      chatAvatars: mapChatAvatars(readChatAvatarsMeta(), (avatar) => avatar?.revision ?? null),
    };
  };

  const handleSubagentCodexWait = async (
    rawArgs, requestSignal, progressToken, hostConversationId, { source = 'model' } = {},
  ) => {
    const result = await waitForJob(rawArgs, requestSignal, progressToken, source);
    return source === 'app' ? { ...result, structuredContent: buildMonitorSnapshot({ hostConversationId }) } : result;
  };

  const handleListSessions = async (rawArgs, hostConversationId) => {
    if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
      throw new Error('subagent_codex_list_sessions: arguments must be an object');
    }
    if (isPlainObject(rawArgs) && Object.keys(rawArgs).length > 0) {
      throw new Error(`subagent_codex_list_sessions: unknown argument "${Object.keys(rawArgs)[0]}"`);
    }
    const snapshot = buildMonitorSnapshot({ includeLiveNotes: false, hostConversationId });
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ sessions: snapshot.sessions, activeJobs: snapshot.activeJobs }, null, 2),
        },
      ],
      structuredContent: snapshot,
    };
  };

  const handleMonitor = async (rawArgs, hostConversationId) => {
    ingestSyncEvents();
    const args = validateChatArgs(MONITOR_TOOL, rawArgs === undefined ? {} : rawArgs);
    const cwd = args.cwd === undefined ? undefined : assertUsableCwd('cwd', args.cwd);
    if (cwd !== undefined) chatStore.setDefaultCwd(cwd);
    const boundConversationId = resolveConversationId({ explicit: args.conversationId, hostConversationId, cwd });
    const snapshot = buildMonitorSnapshot({ includeLiveNotes: false, boundConversationId, hostConversationId });
    const runningCount = snapshot.activeJobs.filter((j) => j.status === 'running').length;
    return {
      content: [
        {
          type: 'text',
          text: `Codex Monitor: ${runningCount} running job(s), ${snapshot.activeJobs.length} active/unclaimed job(s), ${snapshot.sessions.length} persistent session(s).`,
        },
      ],
      structuredContent: snapshot,
    };
  };

  const handleAppSnapshot = async (rawArgs = {}, hostConversationId) => {
    const args = validateChatArgs(APP_SNAPSHOT_TOOL, rawArgs);
    const snapshot = buildMonitorSnapshot({
      hostConversationId, boundConversationId: args.conversationId ?? hostConversationId ?? null,
    });
    if (args.includeBackground === true) {
      snapshot.chatBackgroundData = handleAppGetBackground({}).structuredContent;
    }
    if (args.includeAvatars === true) {
      snapshot.chatAvatarsData = mapChatAvatars(readChatAvatarsMeta(), (avatar) => {
        if (avatar === null) return null;
        const bytes = readFileSync(path.join(chatAssetsDir, avatar.filename));
        return `data:${avatar.mimeType};base64,${bytes.toString('base64')}`;
      });
    }
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: snapshot,
    };
  };

  const chatResponse = (text, isError, includeLiveNotes, hostConversationId) => ({
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text }],
    structuredContent: buildMonitorSnapshot({ includeLiveNotes, hostConversationId }),
  });

  const handleChat = (rawArgs, hostConversationId) => {
    ingestSyncEvents();
    const { message, kind = 'chat', target = 'all', sessionKey, cwd: rawCwd, conversationId: explicit } = validateChatArgs(CHAT_TOOL, rawArgs);
    const cwd = rawCwd === undefined ? undefined : assertUsableCwd('cwd', rawCwd);
    if (cwd !== undefined) chatStore.setDefaultCwd(cwd);
    const conversationId = resolveConversationId({ explicit, hostConversationId, sessionKey, cwd });
    const room = messageRoom({ conversationId, sessionKey, cwd });
    chatStore.append({ sender: 'gemini', senderName: '哈基米', target, kind, text: message.trim(), sessionKey, cwd, ...room });
    return chatResponse('Posted to group chat.', false, false, hostConversationId);
  };

  const handleAppChatPost = (rawArgs, hostConversationId) => {
    ingestSyncEvents();
    const args = validateChatArgs(APP_CHAT_POST_TOOL, rawArgs);
    const { text, target = 'gemini', sessionKey, cwd, conversationId: explicit } = args;
    const conversationId = resolveConversationId({ explicit, hostConversationId, sessionKey, cwd });
    const room = messageRoom({ conversationId, sessionKey, cwd });
    chatStore.append({ sender: 'user', senderName: '你', target, kind: 'chat', text: text.trim(), quote: chatQuote(args), sessionKey, cwd, ...room });
    return chatResponse('已记录群消息。', false, true, hostConversationId);
  };

  const latestJobCwd = () => {
    const candidates = [
      ...[...jobs.values()].map((job) => ({ cwd: job.cwd, at: job.settledAt ?? job.startedAt })),
      ...recentCompletedJobs.map((job) => ({ cwd: job.cwd, at: Date.parse(job.finishedAt) })),
      ...diskJobs.listUnclaimed(new Set(jobs.keys())).map((job) => ({ cwd: job.cwd, at: Date.parse(job.settledAt) })),
    ];
    return candidates.filter((job) => job.cwd).sort((a, b) => b.at - a.at)[0]?.cwd;
  };

  const handleAppSendCodex = async (rawArgs, requestSignal, hostConversationId) => {
    ingestSyncEvents();
    const args = validateChatArgs(APP_SEND_CODEX_TOOL, rawArgs);
    const text = (args.text ?? '').trim();
    const explicitSessionKey = args.sessionKey === undefined ? undefined : validateSessionKey(args.sessionKey);
    const sessionCwd = explicitSessionKey === undefined
      ? undefined : store.list().find((session) => session.sessionKey === explicitSessionKey)?.cwd;
    const conversationId = resolveConversationId({
      explicit: args.conversationId, hostConversationId, sessionKey: explicitSessionKey, cwd: args.cwd ?? sessionCwd,
    });
    const conversationCwd = chatStore.getConversations().find(({ id }) => id === conversationId)?.cwd;
    const targetCwd = args.cwd ?? sessionCwd ?? conversationCwd ?? chatStore.getMeta().defaultCwd ?? latestJobCwd();
    if (targetCwd === undefined) {
      return chatResponse('尚未设置工作区路径，请先在顶部设置工作区目录，或先 @哈基米 发起一次任务。', true, true, hostConversationId);
    }
    const resolvedCwd = assertUsableCwd('cwd', targetCwd);
    const rawImagePaths = Array.isArray(args.images) ? [...args.images] : [];
    if (args.imageDataUrls !== undefined) {
      if (!Array.isArray(args.imageDataUrls)) {
        throw new Error(`${APP_SEND_CODEX_TOOL.name}: "imageDataUrls" must be an array`);
      }
      for (const item of args.imageDataUrls) {
        const uploaded = handleAppUploadImage(item);
        rawImagePaths.push(uploaded.structuredContent.path);
      }
    }
    const validatedImages = validateLocalImages(rawImagePaths, resolvedCwd, { toolName: APP_SEND_CODEX_TOOL.name });
    if (!text && !validatedImages.length) {
      return chatResponse('请输入消息或附带截图。', true, true, hostConversationId);
    }
    const effectiveSessionKey = explicitSessionKey ?? defaultGroupSessionKeyForCwd(resolvedCwd, conversationId);
    const quote = chatQuote(args);
    const message = text || '请查看附带截图。';
    const prompt = quote ? `[引用 ${quote.senderName} 的消息：${quote.text}]\n\n${message}` : message;
    const sandbox = args.sandbox ?? 'workspace-write';
    const runningJobs = [...jobs.values()].filter((job) =>
      !job.settled && !job.controller.signal.aborted && (!conversationId || job.conversationId === conversationId));
    const job = runningJobs.find((item) => item.sessionKey === effectiveSessionKey)
      ?? (explicitSessionKey === undefined && runningJobs.length === 1 ? runningJobs[0] : undefined);
    const getChatRoom = (sessionKey) => messageRoom({ conversationId, sessionKey, cwd: resolvedCwd, legacyRoomId: explicitSessionKey || 'default' });
    const recordUserMessage = (room, sessionKey) => chatStore.append({
      sender: 'user', senderName: '你', target: 'codex', kind: 'chat', text, quote, ...room,
      sessionKey, cwd: resolvedCwd, sandbox,
      images: validatedImages.length ? validatedImages.map((p) => ({ name: path.basename(p), path: p })) : null,
    });
    if (job?.activeRun && typeof job.activeRun.steer === 'function') {
      await job.activeRun.steer([
        { type: 'text', text: prompt },
        ...validatedImages.map((p) => ({ type: 'localImage', path: p })),
      ], { signal: requestSignal });
      const sessionKey = conversationId ? job.sessionKey : effectiveSessionKey;
      recordUserMessage(getChatRoom(sessionKey), sessionKey);
      return chatResponse('已向运行中的啥子龙发送纠偏指令。', false, true, hostConversationId);
    }
    const validated = validateSubagentArgs({
      description: args.description?.trim() || makeShortDescription(message),
      prompt,
      images: validatedImages,
      cwd: resolvedCwd,
      sessionKey: effectiveSessionKey,
      sandbox,
    }, {
      permissionMode: config.permissionMode,
      model: runtimeDefaults.model ?? config.model,
      reasoningEffort: runtimeDefaults.reasoningEffort ?? config.reasoningEffort,
      waitMs: config.waitMs,
    });
    const room = getChatRoom(effectiveSessionKey);
    recordUserMessage(room, effectiveSessionKey);
    startBackgroundCodexJob(validated, room, 'user');
    return chatResponse('已发送给啥子龙开始执行。', false, true, hostConversationId);
  };

  const handleAppNewTopic = async (rawArgs, requestSignal, hostConversationId) => {
    ingestSyncEvents();
    const args = validateChatArgs(APP_NEW_TOPIC_TOOL, rawArgs);
    const cwd = args.cwd ? assertUsableCwd('cwd', args.cwd) : undefined;
    const sessionKey = args.sessionKey ? validateSessionKey(args.sessionKey) : undefined;
    const conversationId = resolveConversationId({ explicit: args.conversationId, hostConversationId, sessionKey, cwd });
    const conversationCwd = chatStore.getConversations().find(({ id }) => id === conversationId)?.cwd;
    const targetCwd = cwd ?? conversationCwd ?? chatStore.getMeta().defaultCwd;
    const targetKey = sessionKey ?? (targetCwd ? defaultGroupSessionKeyForCwd(targetCwd, conversationId) : undefined);
    if (targetCwd && targetKey) {
      const owned = await store.getOwnedThread({ sessionKey: targetKey, cwd: targetCwd });
      if (owned?.active || [...jobs.values()].some((job) => !job.settled && job.sessionKey === targetKey)) {
        return chatResponse('啥子龙正在运行中，请先等待完成或取消后再新开话题。', true, true, hostConversationId);
      }
      if (owned) {
        await handleSubagentCodex({ action: 'close', cwd: targetCwd, sessionKey: targetKey }, requestSignal, undefined, hostConversationId);
      }
    }
    chatStore.append({
      sender: 'system', senderName: '系统', kind: 'status', text: '已开启新话题，啥子龙将重新开始对话',
      ...messageRoom({ conversationId, sessionKey: targetKey, cwd: targetCwd, legacyRoomId: sessionKey || 'default' }),
      sessionKey: conversationId ? targetKey : undefined,
      cwd: targetCwd,
    });
    return chatResponse('已开启新话题。', false, true, hostConversationId);
  };

  const handleAppUploadImage = (rawArgs) => {
    const { dataUrl } = validateChatArgs(APP_UPLOAD_IMAGE_TOOL, rawArgs);
    const match = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
    if (!match) throw new Error('截图必须是 PNG、JPEG、WebP 或 GIF 的 base64 数据。');
    const [, mime, payload] = match;
    const base64 = payload.replace(/\s/g, '');
    const maxBytes = 10 * 1024 * 1024;
    if (base64.length > 4 * Math.ceil(maxBytes / 3)) throw new Error('截图大小必须在 1 字节到 10 MiB 之间。');
    const buf = Buffer.from(base64, 'base64');
    if (buf.toString('base64') !== base64) throw new Error('截图的 base64 数据格式无效。');
    if (buf.length < 1 || buf.length > maxBytes) throw new Error('截图大小必须在 1 字节到 10 MiB 之间。');

    const ext = mime === 'jpeg' ? 'jpg' : mime;
    const dir = path.join(path.dirname(config.storePath), 'chat-images');
    const name = `${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`;
    const savedPath = path.join(dir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(savedPath, buf, { mode: 0o600, flag: 'wx' });
    try {
      const older = readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name !== name)
        .map((entry) => {
          const file = path.join(dir, entry.name);
          return { file, modified: statSync(file).mtimeMs };
        })
        .sort((a, b) => b.modified - a.modified);
      for (const { file } of older.slice(39)) rmSync(file, { force: true });
    } catch (error) {
      logError(`failed to prune chat images: ${error.message}`);
    }
    return {
      content: [{ type: 'text', text: savedPath }],
      structuredContent: { path: savedPath, name, size: buf.length },
    };
  };

  const handleAppClearChat = (rawArgs, hostConversationId) => {
    ingestSyncEvents();
    const { roomId, conversationId, clearLegacy, deleteConversation } = validateChatArgs(APP_CLEAR_CHAT_TOOL, rawArgs);
    if (clearLegacy === true) {
      chatStore.clear('legacy');
      return chatResponse('已清理全部历史归档记录。', false, true, hostConversationId);
    }
    if (deleteConversation === true) {
      if (!conversationId) {
        return chatResponse('删除对话需要指定 conversationId。', true, true, hostConversationId);
      }
      if ([...jobs.values()].some((job) => !job.settled && job.conversationId === conversationId)) {
        return chatResponse('该对话有任务正在运行，请先等待完成或取消后再删除。', true, true, hostConversationId);
      }
      chatStore.deleteConversation(conversationId);
      return chatResponse('已删除该对话记录。', false, true, hostConversationId);
    }
    chatStore.clear(conversationId ? convRoomId(conversationId) : roomId);
    return chatResponse('已清空群聊记录。', false, true, hostConversationId);
  };

  const handleAppSetCwd = (rawArgs, hostConversationId) => {
    const args = validateChatArgs(APP_SET_CWD_TOOL, rawArgs);
    const cwd = assertUsableCwd('cwd', args.cwd);
    chatStore.setDefaultCwd(cwd);
    chatStore.append({ sender: 'system', senderName: '系统', kind: 'status', text: `工作区已切换至 ${cwd}`, cwd });
    return chatResponse('已设置工作区。', false, true, hostConversationId);
  };

  const handleAppSetBackground = (rawArgs, hostConversationId) => {
    const { dataUrl, softness, clear } = validateChatArgs(APP_SET_BACKGROUND_TOOL, rawArgs);
    const meta = readChatBackgroundMeta();
    const previousFilename = meta.filename;
    if (softness !== undefined) meta.softness = Math.round(Math.min(100, Math.max(0, softness)));

    if (clear === true) {
      if (previousFilename) rmSync(path.join(chatAssetsDir, previousFilename), { force: true });
      writeChatBackgroundMeta({
        ...DEFAULT_CHAT_BACKGROUND,
        softness: softness === undefined ? DEFAULT_CHAT_BACKGROUND.softness : meta.softness,
      });
      return chatResponse('已恢复默认背景。', false, true, hostConversationId);
    }

    if (dataUrl !== undefined) {
      const match = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/.exec(dataUrl);
      if (!match) throw new Error('背景图片必须是 PNG、JPEG、WebP 或 GIF 的 base64 数据。');
      const [, format, payload] = match;
      const base64 = payload.replace(/\s/g, '');
      if (base64.length > 4 * Math.ceil(MAX_CHAT_BACKGROUND_BYTES / 3)) {
        throw new Error('背景图片大小必须在 1 字节到 700 KiB 之间。');
      }
      const bytes = Buffer.from(base64, 'base64');
      if (bytes.toString('base64') !== base64) throw new Error('背景图片的 base64 数据格式无效。');
      if (bytes.length < 1 || bytes.length > MAX_CHAT_BACKGROUND_BYTES) {
        throw new Error('背景图片大小必须在 1 字节到 700 KiB 之间。');
      }

      const ext = format === 'jpeg' ? 'jpg' : format;
      const filename = `chat-background.${ext}`;
      writeChatAsset(path.join(chatAssetsDir, filename), bytes);
      Object.assign(meta, {
        hasImage: true, filename, mimeType: CHAT_BACKGROUND_MIME_TYPES.get(filename), revision: randomUUID().slice(0, 8),
      });
    }
    writeChatBackgroundMeta(meta);
    if (previousFilename && previousFilename !== meta.filename) {
      rmSync(path.join(chatAssetsDir, previousFilename), { force: true });
    }
    return chatResponse(dataUrl ? '已更新聊天背景。' : '已调整背景柔化。', false, true, hostConversationId);
  };

  const handleAppGetBackground = (rawArgs) => {
    validateChatArgs(APP_GET_BACKGROUND_TOOL, rawArgs);
    let meta = readChatBackgroundMeta();
    let dataUrl = null;
    if (meta.hasImage) {
      try {
        const bytes = readFileSync(path.join(chatAssetsDir, meta.filename));
        if (bytes.length < 1 || bytes.length > MAX_CHAT_BACKGROUND_BYTES) {
          throw new Error('背景图片大小必须在 1 字节到 700 KiB 之间。');
        }
        dataUrl = `data:${meta.mimeType};base64,${bytes.toString('base64')}`;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        meta = DEFAULT_CHAT_BACKGROUND;
      }
    }
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { hasImage: Boolean(dataUrl), dataUrl, softness: meta.softness, revision: meta.revision },
    };
  };

  const handleAppSteer = async (rawArgs, requestSignal, hostConversationId) => {
    if (!isPlainObject(rawArgs)) {
      throw new Error('subagent_codex_app_steer: arguments must be an object');
    }
    return await handleSubagentCodexWait(
      { jobId: rawArgs.jobId, steer: rawArgs.steer, waitMs: 3000 },
      requestSignal,
      undefined,
      hostConversationId,
      { source: 'app' },
    );
  };

  const handleAppCancel = async (rawArgs, requestSignal, hostConversationId) => {
    if (!isPlainObject(rawArgs)) {
      throw new Error('subagent_codex_app_cancel: arguments must be an object');
    }
    return await handleSubagentCodexWait(
      { jobId: rawArgs.jobId, cancel: true },
      requestSignal,
      undefined,
      hostConversationId,
      { source: 'app' },
    );
  };

  const handleAppCloseSession = async (rawArgs, requestSignal, hostConversationId) => {
    const { cwd, sessionKey, threadId, newTopic, conversationId } = validateChatArgs(APP_CLOSE_SESSION_TOOL, rawArgs);
    if (newTopic === true) {
      return await handleAppNewTopic(
        {
          ...(cwd !== undefined ? { cwd } : {}),
          ...(sessionKey !== undefined ? { sessionKey } : {}),
          ...(conversationId !== undefined ? { conversationId } : {}),
        },
        requestSignal,
        hostConversationId,
      );
    }
    const res = await handleSubagentCodex(
      {
        action: 'close',
        cwd,
        ...(sessionKey ? { sessionKey } : {}),
        ...(threadId ? { threadId } : {}),
      },
      requestSignal,
      undefined,
      hostConversationId,
    );
    return {
      ...(res.isError ? { isError: true } : {}),
      content: res.content ?? [{ type: 'text', text: 'Session closed.' }],
      structuredContent: buildMonitorSnapshot({ boundConversationId: conversationId, hostConversationId }),
    };
  };

  const handleAppSetAvatar = (rawArgs, hostConversationId) => {
    const { avatarRole: role, avatarDataUrl: dataUrl, avatarClear: clear } = rawArgs;
    if (!CHAT_AVATAR_ROLES.includes(role)) throw new Error('avatarRole 必须是 gemini、codex 或 user。');
    if (clear !== undefined && typeof clear !== 'boolean') throw new Error('avatarClear 必须是布尔值。');
    if (dataUrl !== undefined && typeof dataUrl !== 'string') throw new Error('avatarDataUrl 必须是字符串。');

    const avatars = readChatAvatarsMeta();
    const previous = avatars[role];
    let avatar = null;
    if (clear !== true) {
      const match = /^data:image\/(png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
      if (!match) throw new Error('头像必须是 PNG、JPEG、WebP 或 GIF 的 base64 数据。');
      const [, format, base64] = match;
      if (base64.length > 4 * Math.ceil(MAX_CHAT_AVATAR_BYTES / 3)) {
        throw new Error('头像大小不能超过 200 KiB。');
      }
      const bytes = Buffer.from(base64, 'base64');
      const mimeType = `image/${format}`;
      if (dataUrl !== `data:${mimeType};base64,${bytes.toString('base64')}`) {
        throw new Error('头像的 base64 数据格式无效。');
      }
      if (bytes.length > MAX_CHAT_AVATAR_BYTES) throw new Error('头像大小不能超过 200 KiB。');
      const extension = format === 'jpeg' ? 'jpg' : format;
      const filename = `chat-avatar-${role}.${extension}`;
      avatar = { filename, mimeType, revision: randomUUID().slice(0, 8) };
      writeChatAsset(path.join(chatAssetsDir, filename), bytes);
    }
    avatars[role] = avatar;
    writeChatAsset(chatAvatarsMetaPath, JSON.stringify({ version: 1, avatars }, null, 2) + '\n');
    if (previous && previous.filename !== avatar?.filename) {
      rmSync(path.join(chatAssetsDir, previous.filename), { force: true });
    }
    return chatResponse(clear === true ? '已恢复默认头像。' : '已更新成员头像。', false, true, hostConversationId);
  };

  const handleAppSetDefaults = async (rawArgs, hostConversationId) => {
    if (!isPlainObject(rawArgs)) {
      throw new Error('subagent_codex_app_set_defaults: arguments must be an object');
    }
    if ('avatarRole' in rawArgs && rawArgs.avatarRole !== undefined) return handleAppSetAvatar(rawArgs, hostConversationId);
    if ('bgDataUrl' in rawArgs || 'bgSoftness' in rawArgs || 'bgClear' in rawArgs) {
      return handleAppSetBackground({
        ...(rawArgs.bgDataUrl !== undefined ? { dataUrl: rawArgs.bgDataUrl } : {}),
        ...(rawArgs.bgSoftness !== undefined ? { softness: rawArgs.bgSoftness } : {}),
        ...(rawArgs.bgClear !== undefined ? { clear: rawArgs.bgClear } : {}),
      }, hostConversationId);
    }
    if ('background' in rawArgs && rawArgs.background !== undefined) {
      return handleAppSetBackground(rawArgs.background, hostConversationId);
    }
    if ('model' in rawArgs) {
      if (rawArgs.model === null || rawArgs.model === '') {
        runtimeDefaults.model = null;
      } else if (typeof rawArgs.model === 'string' && rawArgs.model.trim()) {
        runtimeDefaults.model = rawArgs.model.trim();
      } else {
        throw new Error('subagent_codex_app_set_defaults: "model" must be a non-empty string or null');
      }
    }
    if ('reasoningEffort' in rawArgs) {
      if (rawArgs.reasoningEffort === null || rawArgs.reasoningEffort === '') {
        runtimeDefaults.reasoningEffort = null;
      } else if (typeof rawArgs.reasoningEffort === 'string' && REASONING_EFFORTS.includes(rawArgs.reasoningEffort)) {
        runtimeDefaults.reasoningEffort = rawArgs.reasoningEffort;
      } else {
        throw new Error(`subagent_codex_app_set_defaults: "reasoningEffort" must be one of ${REASONING_EFFORTS.join(', ')} or null`);
      }
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(runtimeDefaults) }],
      structuredContent: buildMonitorSnapshot({ hostConversationId }),
    };
  };

  const handleRequest = async (message) => {
    const { id, method, params } = message;
    const isRequest = id !== undefined && id !== null;

    if (method === 'notifications/initialized' || method === 'initialized') {
      return;
    }

    if (method === 'notifications/cancelled') {
      const targetId = isPlainObject(params) ? params.requestId : undefined;
      if (targetId !== undefined && inFlightRequests.has(targetId)) {
        inFlightRequests.get(targetId).abort(new Error('Request cancelled by MCP client'));
      }
      return;
    }

    if (method === 'initialize') {
      const protocolVersion =
        isPlainObject(params) && typeof params.protocolVersion === 'string' && params.protocolVersion
          ? params.protocolVersion
          : PROTOCOL_FALLBACK_VERSION;
      sendResult(id, {
        protocolVersion,
        capabilities: {
          tools: {},
          resources: {},
        },
        serverInfo: {
          name: SERVER_NAME,
          version: SERVER_VERSION,
        },
      });
      return;
    }

    if (method === 'ping') {
      sendResult(id, {});
      return;
    }

    if (method === 'resources/list') {
      sendResult(id, {
        resources: [
          {
            uri: MONITOR_RESOURCE_URI,
            name: 'Codex Monitor UI',
            description: 'Live Antigravity side-pane monitor for Codex subagent jobs and sessions.',
            mimeType: MONITOR_MIME_TYPE,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
      return;
    }

    if (method === 'resources/read') {
      if (!isRequest) return;
      const uri = isPlainObject(params) ? params.uri : undefined;
      if (uri !== MONITOR_RESOURCE_URI) {
        sendError(id, -32602, `Unknown resource URI: ${String(uri)}`);
        return;
      }
      let html;
      try {
        html = readFileSync(MONITOR_HTML_PATH, 'utf8');
      } catch (error) {
        sendError(id, -32603, `Failed to read monitor UI HTML: ${error?.message ?? error}`);
        return;
      }
      sendResult(id, {
        contents: [
          {
            uri: MONITOR_RESOURCE_URI,
            mimeType: MONITOR_MIME_TYPE,
            text: html,
            _meta: { ui: { prefersBorder: false } },
          },
        ],
      });
      return;
    }

    if (method === 'tools/list') {
      sendResult(id, {
        tools: [
          SUBAGENT_CODEX_TOOL,
          SUBAGENT_CODEX_WAIT_TOOL,
          LIST_SESSIONS_TOOL,
          MONITOR_TOOL,
          CHAT_TOOL,
          APP_SNAPSHOT_TOOL,
          APP_STEER_TOOL,
          APP_CANCEL_TOOL,
          APP_CLOSE_SESSION_TOOL,
          APP_SET_DEFAULTS_TOOL,
          APP_CHAT_POST_TOOL,
          APP_SEND_CODEX_TOOL,
          APP_CLEAR_CHAT_TOOL,
          APP_SET_CWD_TOOL,
        ],
      });
      return;
    }

    if (method === 'tools/call') {
      if (!isRequest) return;
      if (shuttingDown) {
        sendResult(id, formatToolError(new Error(`${SERVER_NAME}: server is shutting down`)));
        return;
      }
      const toolName = isPlainObject(params) ? params.name : undefined;
      const toolArgs = isPlainObject(params) ? (params.arguments ?? {}) : {};
      const meta = isPlainObject(params) && isPlainObject(params._meta) ? params._meta : undefined;
      const rawConversationId = meta?.['antigravity.google/conversation_id'];
      const trimmedConversationId = typeof rawConversationId === 'string' ? rawConversationId.trim() : '';
      const hostConversationId = trimmedConversationId && trimmedConversationId.length <= 128 ? trimmedConversationId : undefined;
      const progressToken =
        meta && ((typeof meta.progressToken === 'string' && meta.progressToken.length > 0) || Number.isInteger(meta.progressToken))
          ? meta.progressToken
          : undefined;

      const controller = new AbortController();
      inFlightRequests.set(id, controller);
      try {
        let result;
        if (toolName === 'subagent_codex') {
          result = await handleSubagentCodex(toolArgs, controller.signal, progressToken, hostConversationId);
        } else if (toolName === 'subagent_codex_wait') {
          result = await handleSubagentCodexWait(toolArgs, controller.signal, progressToken, hostConversationId);
        } else if (toolName === 'subagent_codex_list_sessions') {
          result = await handleListSessions(toolArgs, hostConversationId);
        } else if (toolName === 'subagent_codex_monitor') {
          result = await handleMonitor(toolArgs, hostConversationId);
        } else if (toolName === CHAT_TOOL.name) {
          result = handleChat(toolArgs, hostConversationId);
        } else if (toolName === APP_SNAPSHOT_TOOL.name || toolName === 'subagent_codex_app_snapshot') {
          result = await handleAppSnapshot(toolArgs, hostConversationId);
        } else if (toolName === APP_STEER_TOOL.name || toolName === 'subagent_codex_app_steer') {
          result = await handleAppSteer(toolArgs, controller.signal, hostConversationId);
        } else if (toolName === APP_CANCEL_TOOL.name || toolName === 'subagent_codex_app_cancel') {
          result = await handleAppCancel(toolArgs, controller.signal, hostConversationId);
        } else if (toolName === APP_CLOSE_SESSION_TOOL.name || toolName === 'subagent_codex_app_close_session') {
          result = await handleAppCloseSession(toolArgs, controller.signal, hostConversationId);
        } else if (toolName === APP_SET_DEFAULTS_TOOL.name || toolName === 'subagent_codex_app_set_defaults') {
          result = await handleAppSetDefaults(toolArgs, hostConversationId);
        } else if (toolName === APP_CHAT_POST_TOOL.name || toolName === 'subagent_codex_app_chat_post') {
          result = handleAppChatPost(toolArgs, hostConversationId);
        } else if (toolName === APP_SEND_CODEX_TOOL.name || toolName === 'subagent_codex_app_send_codex') {
          result = await handleAppSendCodex(toolArgs, controller.signal, hostConversationId);
        } else if (toolName === APP_NEW_TOPIC_TOOL.name || toolName === 'subagent_codex_app_new_topic') {
          result = await handleAppNewTopic(toolArgs, controller.signal, hostConversationId);
        } else if (toolName === APP_UPLOAD_IMAGE_TOOL.name || toolName === 'subagent_codex_app_upload_image') {
          result = handleAppUploadImage(toolArgs);
        } else if (toolName === APP_CLEAR_CHAT_TOOL.name || toolName === 'subagent_codex_app_clear_chat') {
          result = handleAppClearChat(toolArgs, hostConversationId);
        } else if (toolName === APP_SET_CWD_TOOL.name || toolName === 'subagent_codex_app_set_cwd') {
          result = handleAppSetCwd(toolArgs, hostConversationId);
        } else if (toolName === APP_SET_BACKGROUND_TOOL.name || toolName === 'subagent_codex_app_set_background') {
          result = handleAppSetBackground(toolArgs, hostConversationId);
        } else if (toolName === APP_GET_BACKGROUND_TOOL.name || toolName === 'subagent_codex_app_get_background') {
          result = handleAppGetBackground(toolArgs);
        } else {
          sendError(id, -32602, `Unknown tool: ${String(toolName)}`);
          return;
        }
        sendResult(id, result);
      } catch (error) {
        sendResult(id, formatToolError(error));
      } finally {
        inFlightRequests.delete(id);
      }
      return;
    }

    if (isRequest) {
      sendError(id, -32601, `Method not found: ${String(method)}`);
    }
  };

  const startupPruneController = new AbortController();
  let startupPruneTimer;
  let startupPrunePromise = Promise.resolve();

  const shutdown = (reason) => {
    if (shuttingDown) return shutdownPromise;
    shuttingDown = true;
    shutdownPromise = (async () => {
      if (startupPruneTimer !== undefined) {
        clearTimeout(startupPruneTimer);
        startupPruneTimer = undefined;
      }
      startupPruneController.abort(new Error(`Server shutting down (${reason})`));
      for (const controller of inFlightRequests.values()) {
        controller.abort(new Error(`Server shutting down (${reason})`));
      }
      for (const job of jobs.values()) {
        if (job.expiryTimer !== undefined) {
          clearTimeout(job.expiryTimer);
          job.expiryTimer = undefined;
        }
        if (job.settled) {
          persistJobReceiptIfUnclaimed(job);
        } else {
          job.controller.abort(new Error(`Server shutting down (${reason})`));
        }
      }
      const runDisposeResults = await Promise.allSettled([...ownedRuns].map((run) => run.dispose()));
      const runsOk = runDisposeResults.every((r) => r.status === 'fulfilled');
      const drainBudgetMs = Math.max(config.eofGraceMs + config.disposeGraceMs + 2_000, 10_000);
      let drained = false;
      const drainAll = Promise.allSettled([
        ...[...jobs.values()].map((job) => job.done),
        ...inFlightOps,
        startupPrunePromise,
      ]).then(() => {
        drained = true;
      });
      await Promise.race([drainAll, delay(drainBudgetMs).catch(() => {})]);

      // Persist recoverable terminal receipts for all published unclaimed jobs with bounded retry.
      let receiptsOk = true;
      for (const job of jobs.values()) {
        if (!job.settled && job.publishedRunning && !job.claimed) {
          job.settled = true;
          job.settledAt = Date.now();
          job.result = {
            isError: true,
            content: [{ type: 'text', text: `Codex run aborted during server shutdown (${reason})` }],
          };
        }
        if (job.settled && job.publishedRunning && !job.claimed && !job.persistedToDisk) {
          const ok = await persistJobReceiptWithRetry(job);
          if (!ok) {
            receiptsOk = false;
            logError(`failed to persist terminal job receipt ${job.id} during shutdown`);
          }
        }
      }
      if (receiptsOk) {
        jobs.clear();
      }

      let warmOk = true;
      try {
        const warmOutcome = await warmPool.disposeAll();
        if (warmOutcome && warmOutcome.ok === false) {
          warmOk = false;
        }
      } catch (err) {
        warmOk = false;
        logError(`warm pool dispose error: ${err?.message ?? err}`);
      }

      let storeOk = true;
      if (drained && runsOk && warmOk) {
        await store.dispose().catch((err) => {
          storeOk = false;
          logError(`store dispose error: ${err?.message ?? err}`);
        });
      } else {
        // Retain registry lock until process exit so a new server cannot race with
        // unconfirmed teardown or still-running archive operations.
        logError(`dirty shutdown (drained=${drained}, runsOk=${runsOk}, receiptsOk=${receiptsOk}, warmOk=${warmOk}); retaining lock until process exit`);
      }
      return drained && runsOk && receiptsOk && warmOk && storeOk;
    })();
    return shutdownPromise;
  };

  const decoder = new StringDecoder('utf8');
  let buffer = '';

  const processBuffer = () => {
    for (;;) {
      const nl = buffer.indexOf('\n');
      if (nl < 0) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;

      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        sendError(null, -32700, `Parse error: ${error?.message ?? error}`);
        continue;
      }

      if (!isPlainObject(message) || typeof message.method !== 'string') {
        if (isPlainObject(message) && message.id !== undefined && message.id !== null) {
          sendError(message.id, -32600, 'Invalid JSON-RPC request');
        }
        continue;
      }

      void handleRequest(message).catch((error) => {
        logError(`unhandled request error (${message.method}): ${error?.message ?? error}`);
        if (message.id !== undefined && message.id !== null) {
          sendError(message.id, -32603, error instanceof Error ? error.message : String(error));
        }
      });
    }
  };

  process.stdin.on('data', (chunk) => {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    processBuffer();
  });

  const exitAfterShutdown = async (reason, exitCode = 0) => {
    const clean = await shutdown(reason);
    process.exit(clean ? exitCode : 1);
  };

  process.stdin.on('end', () => {
    buffer += decoder.end();
    processBuffer();
    void exitAfterShutdown('stdin end', 0);
  });

  process.stdin.on('close', () => {
    void exitAfterShutdown('stdin close', 0);
  });

  process.on('SIGINT', () => {
    void exitAfterShutdown('SIGINT', 0);
  });

  process.on('SIGTERM', () => {
    void exitAfterShutdown('SIGTERM', 0);
  });

  // Start serving MCP stdio immediately so handshake & signal handlers are never blocked
  // by background session recovery probes.
  process.stdin.resume();

  startupPruneTimer = setTimeout(() => {
    startupPruneController.abort(new Error('startup prune time budget exceeded'));
  }, STARTUP_PRUNE_BUDGET_MS);
  startupPruneTimer.unref?.();

  startupPrunePromise = store
    .prune({
      archive: makeArchiveFn(pluginRoot, startupPruneController.signal),
      reconcileClosing: makeReadReconcileFn(),
      reconcileUncertain: makeUncertainReconcileFn(),
      signal: startupPruneController.signal,
    })
    .catch((err) => {
      if (!shuttingDown) {
        logError(`startup prune skipped: ${err?.message ?? err}`);
      }
    })
    .finally(() => {
      if (startupPruneTimer !== undefined) {
        clearTimeout(startupPruneTimer);
        startupPruneTimer = undefined;
      }
    });
}

main().catch((error) => {
  logError(`fatal startup error: ${error?.stack ?? error}`);
  process.exit(1);
});
