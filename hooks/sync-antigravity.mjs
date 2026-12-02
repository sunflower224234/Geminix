import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginRoot = fileURLToPath(new URL('../', import.meta.url));
const TITLE_TTL_MS = 60_000;
const TAIL_BYTES = 256 * 1024;
const SIDEBAR_PREFIX = '[研发群消息]';

function eventsPath() {
  const store = process.env.CODEX_CHAT_STORE_PATH?.trim() || process.env.CODEX_SESSION_STORE_PATH?.trim();
  return process.env.CODEX_SYNC_EVENTS_PATH?.trim()
    || path.join(store ? path.dirname(store) : path.join(pluginRoot, 'data'), 'ag-sync-events.jsonl');
}

function cleanText(value) {
  if (typeof value !== 'string') return '';
  const request = value.match(/<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/);
  return (request ? request[1] : value.replace(/<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY)>[\s\S]*/, '')).trim();
}

function* recentRows(file) {
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, start);
    const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
    for (let i = lines.length - 1; i >= (start ? 1 : 0); i -= 1) {
      if (!lines[i].trim()) continue;
      try {
        const row = JSON.parse(lines[i]);
        if (row && typeof row === 'object') yield row;
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // A writer can still be appending the final row.
      }
    }
  } finally {
    closeSync(fd);
  }
}

function imageAttachments(media) {
  if (!Array.isArray(media)) return [];
  return media.flatMap((item) => {
    const uri = typeof item === 'string' ? item : item?.uri ?? item?.path;
    if (typeof uri !== 'string') return [];
    try {
      const file = uri.startsWith('file:///') ? fileURLToPath(uri) : uri;
      if (path.isAbsolute(file) && /\.(?:png|jpe?g|webp|gif|bmp|avif|tiff?|heic|svg)$/i.test(file)
          && statSync(file, { throwIfNoEntry: false })?.isFile()) {
        return [{ name: path.basename(file), path: file }];
      }
    } catch (error) {
      if (!(error instanceof URIError) && !error.code) throw error;
    }
    return [];
  });
}

function readUserMessage(payload) {
  const { conversationId, transcriptPath, invocationNum, initialNumSteps, lastUserInput } = payload;
  if (transcriptPath) {
    const file = transcriptPath.startsWith('~/') ? path.join(homedir(), transcriptPath.slice(2)) : transcriptPath;
    try {
      for (const entry of recentRows(file)) {
        if (entry.type !== 'USER_INPUT' || entry.source !== 'USER_EXPLICIT' || !Number.isInteger(entry.step_index)) continue;
        return {
          text: cleanText(entry.content ?? entry.text),
          images: imageAttachments(entry.media),
          externalId: `${conversationId}:step:${entry.step_index}`,
          createdAt: entry.created_at || new Date().toISOString(),
        };
      }
    } catch (error) {
      if (!error.code) throw error;
      // Use host input if its transcript file cannot be read.
    }
  }
  if (invocationNum !== 0 && invocationNum !== 1 && invocationNum !== undefined) return null;
  const text = cleanText(lastUserInput);
  const hash = createHash('sha256').update(text).digest('hex').slice(0, 12);
  return {
    text, images: [], createdAt: new Date().toISOString(),
    externalId: `${conversationId}:turn:${initialNumSteps ?? 'x'}:${hash}`,
    isFallback: true,
  };
}

async function fetchTitle(conversationId, address, token) {
  try {
    const response = await fetch(`http://${address}/product.v1.ConversationService/GetConversation`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': token,
      },
      body: JSON.stringify({ conversationId }),
      signal: AbortSignal.timeout(500),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const data = await response.json();
    const conversation = data?.conversation ?? data;
    return conversation?.annotations?.title?.trim() || conversation?.state?.summary?.trim() || null;
  } catch {
    return null;
  }
}

async function resolveTitle(dir, conversationId, cwd, firstText) {
  const file = path.join(dir, 'ag-conv-titles.json');
  let cache;
  try {
    cache = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
    cache = {};
  }
  const cached = Object.hasOwn(cache, conversationId) ? cache[conversationId] : null;
  let checkedAt = cached?.checkedAt ?? 0;
  let title = cached?.title ?? null;
  let hasUserText = cached?.hasUserText ?? false;
  const { ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: token } = process.env;
  if (address && token && Date.now() - checkedAt >= TITLE_TTL_MS) {
    checkedAt = Date.now();
    const fetched = await fetchTitle(conversationId, address, token);
    if (fetched) {
      title = fetched;
      hasUserText = true;
    }
  }
  const folder = cwd ? path.basename(cwd) : '';
  if (!hasUserText && firstText) {
    title = [folder, firstText.replace(/\s+/g, ' ')].filter(Boolean).join(' · ');
    hasUserText = true;
  }
  title = (title || folder).slice(0, 60) || null;
  if (!cached || cached.title !== title || cached.checkedAt !== checkedAt || cached.hasUserText !== hasUserText) {
    const next = { ...cache, [conversationId]: { title, checkedAt, hasUserText } };
    const temp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
      renameSync(temp, file);
    } catch {
      // A title cache write is optional; the event can still be appended.
      rmSync(temp, { force: true });
    }
  }
  return title;
}

function lastLoggedConversationId(file) {
  try {
    for (const row of recentRows(file)) {
      if (typeof row.conversationId === 'string' && row.conversationId) return row.conversationId;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return null;
}

function lastUserTextForConversation(file, conversationId) {
  try {
    for (const row of recentRows(file)) {
      if (row.conversationId !== conversationId) continue;
      if (row.type === 'user_message' || row.type === 'bind_sidebar_message') {
        return typeof row.text === 'string' ? row.text.trim() : null;
      }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return null;
}

function alreadyLogged(file, externalId) {
  try {
    for (const row of recentRows(file)) {
      if (row.externalId === externalId) return true;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return false;
}

async function main() {
  const payload = JSON.parse(readFileSync(0, 'utf8'));
  const { hookEventName, conversationId } = payload;
  if (typeof conversationId !== 'string' || !conversationId.trim() || conversationId.length > 128) return;
  const cwd = payload.cwd || payload.workspacePaths?.[0] || null;
  const file = eventsPath();
  let event;
  if (hookEventName === 'SessionStart') {
    event = { type: 'conversation_meta' };
  } else if (hookEventName === 'PreInvocation') {
    const message = readUserMessage(payload);
    if (!message || (!message.text && !message.images.length) || /^\/[a-zA-Z0-9_-]+$/.test(message.text)) {
      if (lastLoggedConversationId(file) === conversationId) return;
      event = { type: 'conversation_meta' };
    } else if (message.text.startsWith(SIDEBAR_PREFIX)) {
      event = { type: 'bind_sidebar_message', text: message.text.slice(SIDEBAR_PREFIX.length).trim() };
    } else if (alreadyLogged(file, message.externalId)
        || (message.isFallback && lastUserTextForConversation(file, conversationId) === message.text)) {
      if (lastLoggedConversationId(file) === conversationId) return;
      event = { type: 'conversation_meta' };
    } else {
      const { isFallback: _ignore, ...cleanMessage } = message;
      event = { type: 'user_message', ...cleanMessage };
    }
  } else if (hookEventName === 'PostToolUse') {
    const { name, args } = payload.toolCall ?? {};
    const toolName = name === 'call_mcp_tool' ? args?.ToolName ?? name : name ?? null;
    const sessionKey = name === 'call_mcp_tool' ? args?.Arguments?.sessionKey : args?.sessionKey;
    event = { type: 'tool_context', toolName, sessionKey: sessionKey ?? null };
  } else {
    return;
  }
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const lastText = cleanText(payload.lastUserInput);
  const firstText = event.text || (lastText.startsWith(SIDEBAR_PREFIX) ? lastText.slice(SIDEBAR_PREFIX.length).trim() : lastText);
  const title = await resolveTitle(dir, conversationId, cwd, firstText);
  appendFileSync(file, JSON.stringify({ ...event, conversationId, title, cwd, ts: new Date().toISOString() }) + '\n', { mode: 0o600 });
}

try {
  await main();
} catch {
  // Observation failures must never interrupt Antigravity.
}
process.stdout.write('{}\n');
