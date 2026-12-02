import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const MAX_CHAT_MESSAGES = 500;

export function openChatStore({ file, maxMessages = MAX_CHAT_MESSAGES }) {
  if (!Number.isSafeInteger(maxMessages) || maxMessages < 1) {
    throw new Error('Chat store maxMessages must be a positive integer');
  }

  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    data = { version: 1, defaultCwd: null, messages: [] };
  }
  if (data?.version !== 1 || !Array.isArray(data.messages)
      || (data.defaultCwd !== null && typeof data.defaultCwd !== 'string')) {
    throw new Error(`Invalid chat store: ${file}`);
  }
  data = {
    ...data,
    conversations: data.conversations ?? {},
    activeConversationId: data.activeConversationId ?? null,
    messages: data.messages.map((message) => ({ conversationId: null, externalId: null, ...message })),
  };

  function persist(next) {
    const json = JSON.stringify(next, null, 2) + '\n';
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${randomUUID()}.tmp`;
    writeFileSync(tmp, json, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    try {
      renameSync(tmp, file);
    } catch (error) {
      try {
        if (process.platform !== 'win32' || !['EACCES', 'EBUSY', 'EEXIST', 'EPERM'].includes(error.code)) {
          throw error;
        }
        writeFileSync(file, json, { encoding: 'utf8', mode: 0o600 });
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    data = next;
  }

  const allRooms = (roomId) => roomId === undefined || roomId === 'all';
  const sortedConversations = () => Object.values(data.conversations)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return {
    listMessages(roomId) {
      const messages = allRooms(roomId) ? data.messages : data.messages.filter((m) => m.roomId === roomId);
      return messages.map((message) => ({ ...message }));
    },
    append(entry) {
      if (typeof entry.externalId === 'string' && entry.externalId) {
        const existing = data.messages.find((message) => message.externalId === entry.externalId);
        if (existing) return { ...existing };
      }
      const message = {
        id: entry.id ?? randomUUID(),
        roomId: entry.roomId || entry.sessionKey || 'default',
        conversationId: entry.conversationId ?? null,
        externalId: entry.externalId ?? null,
        sender: entry.sender,
        senderName: entry.senderName,
        target: entry.target ?? null,
        kind: entry.kind,
        text: entry.text,
        detail: entry.detail ?? null,
        jobId: entry.jobId ?? null,
        sessionKey: entry.sessionKey ?? null,
        cwd: entry.cwd ?? null,
        model: entry.model ?? null,
        sandbox: entry.sandbox ?? null,
        elapsedMs: entry.elapsedMs ?? null,
        status: entry.status ?? null,
        fileChanges: entry.fileChanges ?? null,
        images: entry.images ?? null,
        quote: entry.quote ?? null,
        totals: entry.totals ?? null,
        createdAt: entry.createdAt ?? new Date().toISOString(),
      };
      persist({ ...data, messages: [...data.messages, message].slice(-maxMessages) });
      return { ...message };
    },
    upsertConversation({ id, title, cwd, updatedAt = new Date().toISOString(), sessionKey, setActive = true }) {
      const previous = Object.hasOwn(data.conversations, id) ? data.conversations[id] : null;
      const sessionKeys = previous?.sessionKeys ?? [];
      const conversation = {
        id,
        title: title?.trim() || previous?.title || null,
        cwd: cwd?.trim() || previous?.cwd || null,
        updatedAt: previous && previous.updatedAt > updatedAt ? previous.updatedAt : updatedAt,
        sessionKeys: sessionKey && !sessionKeys.includes(sessionKey) ? [...sessionKeys, sessionKey] : sessionKeys,
      };
      persist({
        ...data,
        conversations: { ...data.conversations, [id]: conversation },
        activeConversationId: setActive ? id : data.activeConversationId,
      });
    },
    setActiveConversation(id) {
      if (id !== data.activeConversationId) persist({ ...data, activeConversationId: id });
    },
    getActiveConversationId() {
      return data.activeConversationId;
    },
    deleteConversation(id) {
      const conversations = { ...data.conversations };
      delete conversations[id];
      const roomId = `conv:${id}`;
      const messages = data.messages.filter((message) => message.conversationId !== id && message.roomId !== roomId);
      const activeConversationId = data.activeConversationId === id
        ? sortedConversations().find((conversation) => conversation.id !== id)?.id ?? null
        : data.activeConversationId;
      persist({ ...data, conversations, messages, activeConversationId });
    },
    getSyncOffset(file) {
      return data.syncCursor?.file === file ? data.syncCursor.offset : 0;
    },
    setSyncOffset(file, offset) {
      persist({ ...data, syncCursor: { file, offset } });
    },
    getConversations() {
      return sortedConversations().map((conversation) => ({ ...conversation, sessionKeys: [...conversation.sessionKeys] }));
    },
    resolveConversationForSession(sessionKey) {
      return sortedConversations().find((conversation) => conversation.sessionKeys.includes(sessionKey))?.id ?? null;
    },
    bindRecentUnboundUserMessage(conversationId, text) {
      const cutoff = Date.now() - 60_000;
      const strippedText = text.replace(/^\[引用 [\s\S]*?\]\r?\n/, '').trim();
      const index = data.messages.findLastIndex((message) =>
        message.sender === 'user' && !message.conversationId && Date.parse(message.createdAt) >= cutoff
        && (message.text.trim() === text.trim() || message.text.trim() === strippedText));
      if (index === -1) return;
      const messages = [...data.messages];
      messages[index] = { ...messages[index], conversationId, roomId: `conv:${conversationId}` };
      persist({ ...data, messages });
    },
    rebindSessionMessages(sessionKey, conversationId) {
      const cutoff = Date.now() - 120_000;
      let changed = false;
      const messages = data.messages.map((message) => {
        if (message.sessionKey !== sessionKey || message.conversationId || Date.parse(message.createdAt) < cutoff) return message;
        changed = true;
        return { ...message, conversationId, roomId: `conv:${conversationId}` };
      });
      if (changed) persist({ ...data, messages });
    },
    hasJobResult(jobId) {
      return data.messages.some((m) => m.kind === 'result' && m.jobId === jobId);
    },
    clear(roomId) {
      const messages = allRooms(roomId) ? [] : data.messages.filter((message) =>
        roomId === 'legacy' ? Boolean(message.conversationId) : message.roomId !== roomId);
      persist({ ...data, messages });
    },
    getMeta() {
      return { defaultCwd: data.defaultCwd };
    },
    setDefaultCwd(cwd) {
      if (typeof cwd === 'string' && cwd.trim() && cwd !== data.defaultCwd) {
        persist({ ...data, defaultCwd: cwd });
      }
    },
  };
}
