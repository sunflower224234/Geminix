import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const MAX_CHAT_MESSAGES = 200;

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
  return {
    listMessages(roomId) {
      const messages = allRooms(roomId) ? data.messages : data.messages.filter((m) => m.roomId === roomId);
      return messages.map((message) => ({ ...message }));
    },
    append(entry) {
      const message = {
        id: entry.id ?? randomUUID(),
        roomId: entry.roomId || entry.sessionKey || 'default',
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
    hasJobResult(jobId) {
      return data.messages.some((m) => m.kind === 'result' && m.jobId === jobId);
    },
    clear(roomId) {
      const messages = allRooms(roomId) ? [] : data.messages.filter((m) => m.roomId !== roomId);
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
