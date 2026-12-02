import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_WORK_DIR = path.join(os.tmpdir(), `codex-subagent-test-${Date.now()}`);
const MOCK_WRAPPER = path.join(PLUGIN_ROOT, 'test', 'mock-codex-wrapper.mjs');
const SERVER_PATH = path.join(PLUGIN_ROOT, 'mcp', 'server.mjs');
const UNIT_ONLY = process.argv.includes('--unit-only');

mkdirSync(TEST_WORK_DIR, { recursive: true });

const wireMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'mcp', 'codex-wire.mjs')).href);
const clientMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'mcp', 'codex-client.mjs')).href);
const storeMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'mcp', 'session-store.mjs')).href);
const pathGuardMod = await import(pathToFileURL(path.join(PLUGIN_ROOT, 'mcp', 'local-path-guard.mjs')).href);

// Minimal valid 1x1 red PNG
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function isolatedJobsDirFor(storePath) {
  const baseName = (path.basename(storePath, path.extname(storePath)) || 'sessions')
    .replace(/[^A-Za-z0-9._-]/g, '_');
  const hash = createHash('sha256')
    .update(clientMod.normalizeCwdPath(storePath))
    .digest('hex')
    .slice(0, 12);
  return path.join(path.dirname(storePath), 'jobs', `${baseName}-${hash}`);
}

function startMcpServer(extraEnv = {}) {
  const child = spawn(process.execPath, [SERVER_PATH], {
    cwd: TEST_WORK_DIR,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...extraEnv },
  });

  const pending = new Map();
  const notifications = [];
  let seq = 0;
  let stderr = '';
  const decoder = new StringDecoder('utf8');
  let buf = '';

  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  child.stdout.on('data', (chunk) => {
    buf += decoder.write(chunk);
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(`RPC error ${msg.error.code}: ${msg.error.message}`));
        else entry.resolve(msg.result);
      } else if (msg.id === undefined && typeof msg.method === 'string') {
        notifications.push(msg);
      }
    }
  });

  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  const callTool = (name, args = {}, meta = undefined) => request('tools/call', {
    name,
    arguments: args,
    ...(meta !== undefined ? { _meta: meta } : {}),
  });

  const stop = () => new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve();
    }, 8000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try { child.stdin.end(); } catch {}
  });

  return {
    child,
    request,
    callTool,
    stop,
    getStderr: () => stderr,
    getNotifications: () => notifications,
  };
}

function toolText(res) {
  return (res?.content ?? []).map((c) => c.text ?? '').join('');
}

let passed = 0;
async function test(name, fn) {
  process.stdout.write(`  [RUN]  ${name} ... `);
  const t0 = Date.now();
  try {
    await fn();
    passed += 1;
    console.log(`PASS (${Date.now() - t0}ms)`);
  } catch (err) {
    console.log(`FAIL (${Date.now() - t0}ms)`);
    console.error(err);
    process.exitCode = 1;
    throw err;
  }
}

console.log('=== Part A: Unit, Mock MCP Server & Geminix v0.5 Feature Tests ===');

await test('1. codex-wire stale prior-turn isolation, 300+ early telemetry bursts preserving turn/completed, & turnTimeoutMs', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const diagnostics = [];
  const wire = wireMod.createCodexWire({
    stdin,
    stdout,
    permissionMode: 'never',
    onDiagnostic: (ev) => diagnostics.push(ev),
  });

  const sent = [];
  let inBuf = '';
  let turnCall = 0;
  stdin.on('data', (chunk) => {
    inBuf += chunk.toString('utf8');
    for (;;) {
      const nl = inBuf.indexOf('\n');
      if (nl < 0) break;
      const line = inBuf.slice(0, nl).trim();
      inBuf = inBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      sent.push(msg);

      if (msg.method === 'initialize') {
        assert.equal(msg.params.clientInfo.name, 'codex-subagent');
        assert.equal(msg.params.clientInfo.version, '0.4.0');
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
      } else if (msg.method === 'thread/start') {
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-1', ephemeral: false } } })}\n`);
      } else if (msg.method === 'turn/interrupt') {
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`);
      } else if (msg.method === 'turn/start') {
        turnCall += 1;
        if (turnCall === 1) {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't1' } } })}\n`);
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'th-1', turnId: 't1', item: { id: 'c1', type: 'commandExecution', status: 'declined' } } })}\n`);
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'th-1', turnId: 't1', tokenUsage: { last: { totalTokens: 111 }, modelContextWindow: 1000 } } })}\n`);
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'th-1', turnId: 't1', item: { id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'ans1' } } })}\n`);
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 't1', status: 'completed' } } })}\n`);
        } else if (turnCall === 2) {
          for (let i = 0; i < 300; i += 1) {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'th-1', turnId: `hist-${i}`, tokenUsage: { last: { totalTokens: i }, modelContextWindow: 100000 } } })}\n`);
          }
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'th-1', turnId: 't1', item: { id: 'stale-c', type: 'commandExecution', status: 'declined' } } })}\n`);
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 't2', status: 'completed' } } })}\n`);
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't2' } } })}\n`);
        } else if (turnCall === 3) {
          for (let i = 0; i < 300; i += 1) {
            stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'th-1', turnId: `hist-burst-${i}`, tokenUsage: { last: { totalTokens: i }, modelContextWindow: 100000 } } })}\n`);
          }
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'th-1', turnId: 't3', item: { id: 'a3', type: 'agentMessage', phase: 'final_answer', text: 'ans3-survived-burst' } } })}\n`);
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'thread/tokenUsage/updated', params: { threadId: 'th-1', turnId: 't3', tokenUsage: { last: { totalTokens: 333 }, modelContextWindow: 3000 } } })}\n`);
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 't3', status: 'completed' } } })}\n`);
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't3' } } })}\n`);
        } else if (turnCall === 4) {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't4' } } })}\n`);
        }
      }
    }
  });

  await wire.initialize();
  await wire.startThread({ cwd: TEST_WORK_DIR, ephemeral: false });
  const r1 = await wire.startTurn({ threadId: 'th-1', input: [{ type: 'text', text: 'hello' }] });
  assert.equal(r1.output[0].text, 'ans1');
  assert.ok(wire.collectDiagnostic()?.includes('declined'));

  await assert.rejects(
    wire.startTurn({ threadId: 'th-1', input: [{ type: 'text', text: 'hello 2' }] }),
    /without an answer/,
  );

  diagnostics.length = 0;
  const r3 = await wire.startTurn({
    threadId: 'th-1',
    input: [{ type: 'text', text: 'hello 3' }, { type: 'localImage', path: 'C:\\tmp\\img.png' }],
  });
  assert.equal(r3.output[0].text, 'ans3-survived-burst');
  assert.equal(r3.diagnostic, undefined, 'diagnostic must reset on reused wire');
  assert.equal(r3.usage.totalTokens, 333);
  const t3Req = sent.filter((m) => m.method === 'turn/start')[2];
  assert.deepEqual(t3Req.params.input[1], { type: 'localImage', path: 'C:\\tmp\\img.png' });

  await assert.rejects(
    wire.startTurn({ threadId: 'th-1', input: [{ type: 'text', text: 'hang' }] }, { timeoutMs: 200 }),
    (err) => err?.code === 'ETIMEDOUT',
  );
  assert.ok(sent.some((m) => m.method === 'turn/interrupt' && m.params?.turnId === 't4'));
  wire.close();
});

await test('2. Live telemetry concurrency, duplicate turn/started idempotency, privacy redaction, monotonic idleMs', async () => {
  const dir = path.join(TEST_WORK_DIR, 'case2');
  mkdirSync(dir, { recursive: true });
  const srv = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: path.join(dir, 'sessions.json'),
    MOCK_CODEX_STATE_DIR: path.join(dir, 'mock'),
  });
  try {
    const init = await srv.request('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.serverInfo.version, '0.4.0');

    const runRes = await srv.callTool('subagent_codex', {
      description: 'Telemetry test run',
      prompt: JSON.stringify({ mode: 'telemetry_concurrent' }),
      cwd: dir,
      sessionKey: 'tel-sess',
      waitMs: 1000,
    });
    assert.ok(!runRes.isError, toolText(runRes));
    const runningText = toolText(runRes);
    assert.ok(!runningText.includes('SECRET_CMD_LEAK'), 'must not leak raw command');
    assert.ok(!runningText.includes('SECRET_DIFF'), 'must not leak diff');
    assert.ok(!runningText.includes('SECRET_ARG'), 'must not leak MCP args');
    assert.ok(!runningText.includes('SECRET_COMMENTARY'), 'must not leak commentary');
    assert.ok(!runningText.includes('/secret/'), 'must not leak paths');

    const payload = JSON.parse(runningText);
    assert.equal(payload.status, 'running');
    assert.ok(payload.threadId, 'threadId should be populated via onThreadKnown');
    assert.equal(payload.telemetry.currentActivity.kind, 'fileChange');
    assert.equal(payload.telemetry.activeCount, 1);
    assert.equal(payload.telemetry.recentActivities.length, 5);
    assert.deepEqual(payload.telemetry.tokenUsage, {
      totalTokens: 45000,
      modelContextWindow: 100000,
      utilizationPct: 45,
    });
    assert.ok(payload.telemetry.idleMs >= 400);

    const waitRes = await srv.callTool('subagent_codex_wait', { jobId: payload.jobId, waitMs: 5000 });
    assert.ok(!waitRes.isError, toolText(waitRes));
    assert.ok(toolText(waitRes).includes('tokens=45000/100000 (45%)'));
  } finally {
    await srv.stop();
  }
});

await test('3. Fail-closed approvalPolicy + sandbox + turn/start policy overrides + strict explicitModel verification', async () => {
  const dir = path.join(TEST_WORK_DIR, 'case3');
  mkdirSync(dir, { recursive: true });
  const storePath = path.join(dir, 'sessions.json');
  const mockState = path.join(dir, 'mock');
  const srv = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: storePath,
    MOCK_CODEX_STATE_DIR: mockState,
    CODEX_MODEL: 'default-model',
  });
  try {
    const conflict = await srv.callTool('subagent_codex', {
      description: 'Conflict test',
      prompt: 'hi',
      cwd: dir,
      sessionKey: 'perm-sess',
      permissionMode: 'read-only',
      sandbox: 'workspace-write',
    });
    assert.equal(conflict.isError, true);
    const listAfterConflict = JSON.parse(toolText(await srv.callTool('subagent_codex_list_sessions', {})));
    assert.equal(listAfterConflict.sessions.length, 0);

    const t1 = await srv.callTool('subagent_codex', {
      description: 'Turn 1 read-only',
      prompt: JSON.stringify({ note: 't1' }),
      cwd: dir,
      sessionKey: 'perm-sess',
      permissionMode: 'read-only',
      model: 'model-a',
      reasoningEffort: 'low',
    });
    assert.ok(!t1.isError, toolText(t1));
    const body1 = JSON.parse(toolText(t1).split('\n\n[codex-thread')[0]);
    assert.equal(body1.sandbox.type, 'readOnly');
    assert.equal(body1.turnApprovalPolicy, 'never');
    assert.equal(body1.turnSandboxPolicy.type, 'readOnly');
    assert.equal(body1.turnModel, 'model-a');
    assert.equal(body1.effort, 'low');

    const t2 = await srv.callTool('subagent_codex', {
      description: 'Turn 2 workspace-write',
      prompt: JSON.stringify({ note: 't2' }),
      cwd: dir,
      sessionKey: 'perm-sess',
      sandbox: 'workspace-write',
    });
    assert.ok(!t2.isError, toolText(t2));
    const body2 = JSON.parse(toolText(t2).split('\n\n[codex-thread')[0]);
    assert.equal(body2.sandbox.type, 'workspaceWrite');
    assert.equal(body2.turnSandboxPolicy.type, 'workspaceWrite');
    assert.equal(body2.model, 'model-a');
    assert.equal(body2.excludeTurns, true);

    const t3 = await srv.callTool('subagent_codex', {
      description: 'Turn 3 switch model',
      prompt: JSON.stringify({ note: 't3' }),
      cwd: dir,
      sessionKey: 'perm-sess',
      model: 'model-b',
    });
    assert.ok(!t3.isError, toolText(t3));
    const body3 = JSON.parse(toolText(t3).split('\n\n[codex-thread')[0]);
    assert.equal(body3.model, 'model-b');
    assert.equal(body3.turnModel, 'model-b');
  } finally {
    await srv.stop();
  }

  const srvBadApproval = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: storePath,
    MOCK_CODEX_STATE_DIR: mockState,
    MOCK_CODEX_BAD_APPROVAL: 'on-request',
  });
  try {
    const badStart = await srvBadApproval.callTool('subagent_codex', {
      description: 'Bad approval start',
      prompt: 'hi',
      cwd: dir,
      permissionMode: 'read-only',
    });
    assert.equal(badStart.isError, true);
    assert.ok(toolText(badStart).includes('approvalPolicy'), toolText(badStart));

    const badResume = await srvBadApproval.callTool('subagent_codex', {
      description: 'Bad approval resume',
      prompt: 'hi',
      cwd: dir,
      sessionKey: 'perm-sess',
      permissionMode: 'read-only',
    });
    assert.equal(badResume.isError, true);
    assert.ok(toolText(badResume).includes('approvalPolicy'), toolText(badResume));
  } finally {
    await srvBadApproval.stop();
  }

  const srvBadSandbox = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: storePath,
    MOCK_CODEX_STATE_DIR: mockState,
    MOCK_CODEX_BAD_SANDBOX: 'omit',
  });
  try {
    const badWs = await srvBadSandbox.callTool('subagent_codex', {
      description: 'Omitted workspace-write sandbox',
      prompt: 'hi',
      cwd: dir,
      sandbox: 'workspace-write',
    });
    assert.equal(badWs.isError, true);
    assert.ok(toolText(badWs).includes('workspace-write sandbox'), toolText(badWs));
  } finally {
    await srvBadSandbox.stop();
  }

  const srvWrongModel = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: storePath,
    MOCK_CODEX_STATE_DIR: mockState,
    MOCK_CODEX_WRONG_MODEL: 'chosen-mini',
  });
  try {
    const badModelStart = await srvWrongModel.callTool('subagent_codex', {
      description: 'Wrong model start',
      prompt: 'hi',
      cwd: dir,
      model: 'chosen',
    });
    assert.equal(badModelStart.isError, true);
    assert.ok(toolText(badModelStart).includes('chosen'), toolText(badModelStart));

    const badModelResume = await srvWrongModel.callTool('subagent_codex', {
      description: 'Wrong model resume',
      prompt: 'hi',
      cwd: dir,
      sessionKey: 'perm-sess',
      model: 'chosen',
    });
    assert.equal(badModelResume.isError, true);
    assert.ok(toolText(badModelResume).includes('chosen'), toolText(badModelResume));

    const badReviewer = await srvWrongModel.callTool('subagent_codex', {
      description: 'Missing approvalsReviewer',
      prompt: 'hi',
      cwd: dir,
      permissionMode: 'approve-for-me',
      model: 'chosen-mini',
    });
    assert.equal(badReviewer.isError, true);
    assert.ok(toolText(badReviewer).includes('approvalsReviewer'), toolText(badReviewer));
  } finally {
    await srvWrongModel.stop();
  }
});

await test('4. Non-blocking startup recovery + full rollout validation', async () => {
  const dir = path.join(TEST_WORK_DIR, 'case4');
  const mockState = path.join(dir, 'mock');
  const sessionsDir = path.join(mockState, 'sessions');
  const archivedDir = path.join(mockState, 'archived_sessions');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(archivedDir, { recursive: true });

  const idIntact = randomUUID();
  const idArchived = randomUUID();
  const idMissing = randomUUID();
  const idMiddleCorrupt = randomUUID();
  const idWrongThread = randomUUID();
  const idSystemError = randomUUID();
  const idAmbiguousNotFound = randomUUID();
  const idTimeout = randomUUID();
  const idLazy = randomUUID();

  const writeRollout = (p, content) => writeFileSync(p, content, 'utf8');
  const saveMeta = (meta) => writeFileSync(path.join(mockState, `meta-${meta.id}.json`), JSON.stringify(meta, null, 2), 'utf8');

  const intactPath = path.join(sessionsDir, `rollout-${idIntact}.jsonl`);
  writeRollout(intactPath, `${JSON.stringify({ type: 'session_meta', payload: { id: idIntact } })}\n${JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } })}\n`);
  saveMeta({ id: idIntact, cwd: dir, model: 'mock-codex-model', path: intactPath, archived: false });

  const archivedPath = path.join(archivedDir, `rollout-${idArchived}.jsonl`);
  writeRollout(archivedPath, `${JSON.stringify({ type: 'session_meta', payload: { id: idArchived } })}\n`);
  saveMeta({ id: idArchived, cwd: dir, model: 'mock-codex-model', path: archivedPath, archived: true });

  const midCorruptPath = path.join(sessionsDir, `rollout-${idMiddleCorrupt}.jsonl`);
  writeRollout(midCorruptPath, `${JSON.stringify({ type: 'session_meta', payload: { id: idMiddleCorrupt } })}\n{broken-middle-json\n{"type":"tail","ok":true}\n`);
  saveMeta({ id: idMiddleCorrupt, cwd: dir, model: 'mock-codex-model', path: midCorruptPath, archived: false });

  const wrongThreadPath = path.join(sessionsDir, `rollout-${idWrongThread}.jsonl`);
  writeRollout(wrongThreadPath, `${JSON.stringify({ type: 'session_meta', payload: { id: randomUUID() } })}\n`);
  saveMeta({ id: idWrongThread, cwd: dir, model: 'mock-codex-model', path: wrongThreadPath, archived: false });

  const sysErrPath = path.join(sessionsDir, `rollout-${idSystemError}.jsonl`);
  writeRollout(sysErrPath, `${JSON.stringify({ type: 'session_meta', payload: { id: idSystemError } })}\n`);
  saveMeta({ id: idSystemError, cwd: dir, model: 'mock-codex-model', path: sysErrPath, archived: false, status: { type: 'systemError' } });

  saveMeta({ id: idAmbiguousNotFound, cwd: dir, model: 'mock-codex-model', path: intactPath, archived: false, simulateReadRpcError: 'generic endpoint not found' });

  const timeoutPath = path.join(sessionsDir, `rollout-${idTimeout}.jsonl`);
  writeRollout(timeoutPath, `${JSON.stringify({ type: 'session_meta', payload: { id: idTimeout } })}\n`);
  saveMeta({ id: idTimeout, cwd: dir, model: 'mock-codex-model', path: timeoutPath, archived: false, simulateReadTimeout: true });

  const lazyPath = path.join(sessionsDir, `rollout-${idLazy}.jsonl`);
  writeRollout(lazyPath, '{bad');
  saveMeta({ id: idLazy, cwd: dir, model: 'mock-codex-model', path: lazyPath, archived: false });

  const nowIso = new Date().toISOString();
  const storePath = path.join(dir, 'sessions.json');
  writeFileSync(storePath, JSON.stringify({
    version: 1,
    sessions: [
      { sessionKey: 's-timeout', threadId: idTimeout, cwd: dir, model: 'mock-codex-model', lastUsedAt: nowIso, used: null, size: null, state: 'uncertain' },
      { sessionKey: 's-intact', threadId: idIntact, cwd: dir, model: 'mock-codex-model', lastUsedAt: nowIso, used: null, size: null, state: 'uncertain' },
      { sessionKey: 's-archived', threadId: idArchived, cwd: dir, model: 'mock-codex-model', lastUsedAt: nowIso, used: null, size: null, state: 'uncertain' },
      { sessionKey: 's-missing', threadId: idMissing, cwd: dir, model: 'mock-codex-model', lastUsedAt: nowIso, used: null, size: null, state: 'uncertain' },
      { sessionKey: 's-mid-corrupt', threadId: idMiddleCorrupt, cwd: dir, model: 'mock-codex-model', lastUsedAt: nowIso, used: null, size: null, state: 'uncertain' },
      { sessionKey: 's-wrong-id', threadId: idWrongThread, cwd: dir, model: 'mock-codex-model', lastUsedAt: nowIso, used: null, size: null, state: 'uncertain' },
      { sessionKey: 's-syserr', threadId: idSystemError, cwd: dir, model: 'mock-codex-model', lastUsedAt: nowIso, used: null, size: null, state: 'uncertain' },
      { sessionKey: 's-ambig', threadId: idAmbiguousNotFound, cwd: dir, model: 'mock-codex-model', lastUsedAt: nowIso, used: null, size: null, state: 'uncertain' },
      { sessionKey: 's-lazy', threadId: idLazy, cwd: dir, model: 'mock-codex-model', lastUsedAt: nowIso, used: null, size: null, state: 'uncertain' },
    ],
  }, null, 2), 'utf8');

  const tStart = Date.now();
  const srv = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: storePath,
    MOCK_CODEX_STATE_DIR: mockState,
    CODEX_REQUEST_TIMEOUT_MS: '800',
  });
  try {
    const init = await srv.request('initialize', { protocolVersion: '2024-11-05' });
    const initElapsed = Date.now() - tStart;
    assert.equal(init.serverInfo.version, '0.4.0');
    assert.ok(initElapsed < 700, `startup initialize (${initElapsed}ms) must not block on slow uncertain probes`);

    let byKey = {};
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const listed = JSON.parse(toolText(await srv.callTool('subagent_codex_list_sessions', {})));
      byKey = Object.fromEntries(listed.sessions.map((s) => [s.sessionKey, s]));
      if (byKey['s-intact']?.state === 'ready' && !byKey['s-archived'] && !byKey['s-missing']) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    assert.equal(byKey['s-intact']?.state, 'ready');
    assert.equal(byKey['s-intact']?.contextWindow, null);
    assert.equal(byKey['s-archived'], undefined);
    assert.equal(byKey['s-missing'], undefined);
    assert.equal(byKey['s-mid-corrupt']?.state, 'uncertain');
    assert.equal(byKey['s-wrong-id']?.state, 'uncertain');
    assert.equal(byKey['s-syserr']?.state, 'uncertain');
    assert.equal(byKey['s-ambig']?.state, 'uncertain');
    assert.equal(byKey['s-timeout']?.state, 'uncertain');

    writeRollout(lazyPath, `${JSON.stringify({ type: 'session_meta', payload: { id: idLazy } })}\n`);
    const lazyRes = await srv.callTool('subagent_codex', {
      description: 'Lazy uncertain resume',
      prompt: JSON.stringify({ note: 'lazy-ok' }),
      cwd: dir,
      sessionKey: 's-lazy',
    });
    assert.ok(!lazyRes.isError, toolText(lazyRes));
    assert.ok(toolText(lazyRes).includes(`threadId=${idLazy} resumed=true`));
  } finally {
    await srv.stop();
  }
});

await test('5. Isolated disk jobs per storePath, unified single-claim, graceful shutdown persistence, and TTL expiry', async () => {
  const dir = path.join(TEST_WORK_DIR, 'case5');
  mkdirSync(dir, { recursive: true });
  const storePathA = path.join(dir, 'store-a.json');
  const storePathB = path.join(dir, 'store-b.json');
  const jobsDirA = isolatedJobsDirFor(storePathA);
  const mockState = path.join(dir, 'mock');

  let jobId;
  const srvA1 = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: storePathA,
    MOCK_CODEX_STATE_DIR: mockState,
  });
  const srvB = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: storePathB,
    MOCK_CODEX_STATE_DIR: mockState,
  });
  try {
    const runRes = await srvA1.callTool('subagent_codex', {
      description: 'Persist job test',
      prompt: JSON.stringify({ delayMs: 1300, note: 'SURVIVED_RESTART' }),
      cwd: dir,
      waitMs: 1000,
    });
    const running = JSON.parse(toolText(runRes));
    assert.equal(running.status, 'running');
    jobId = running.jobId;

    const receiptPath = path.join(jobsDirA, `${jobId}.json`);
    const deadline = Date.now() + 5000;
    while (!existsSync(receiptPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(existsSync(receiptPath), 'job receipt persisted to isolated jobsDir');

    const listB = JSON.parse(toolText(await srvB.callTool('subagent_codex_list_sessions', {})));
    assert.equal(listB.activeJobs.length, 0);
    const waitB = await srvB.callTool('subagent_codex_wait', { jobId });
    assert.equal(waitB.isError, true);
  } finally {
    await srvA1.stop();
    await srvB.stop();
  }

  const activeClaimPath = path.join(jobsDirA, `${randomUUID()}.json.${process.pid}.${randomUUID()}.claim`);
  writeFileSync(activeClaimPath, '{}', 'utf8');
  const expiredId = randomUUID();
  const expiredPath = path.join(jobsDirA, `${expiredId}.json`);
  writeFileSync(expiredPath, JSON.stringify({
    version: 1,
    jobId: expiredId,
    startedAt: Date.now() - 40 * 60 * 1000,
    settledAt: Date.now() - 35 * 60 * 1000,
    expiresAt: Date.now() - 5 * 60 * 1000,
    description: 'Expired job',
    cwd: dir,
    result: { content: [{ type: 'text', text: 'expired' }] },
  }), 'utf8');

  const srvA2 = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: storePathA,
    MOCK_CODEX_STATE_DIR: mockState,
  });
  try {
    const listed = JSON.parse(toolText(await srvA2.callTool('subagent_codex_list_sessions', {})));
    assert.equal(existsSync(expiredPath), false);
    assert.equal(existsSync(activeClaimPath), true);
    rmSync(activeClaimPath, { force: true });

    const found = listed.activeJobs.find((j) => j.jobId === jobId);
    assert.ok(found && found.status === 'completed_unclaimed' && found.persisted === true);

    const [w1, w2] = await Promise.all([
      srvA2.callTool('subagent_codex_wait', { jobId }),
      srvA2.callTool('subagent_codex_wait', { jobId }),
    ]);
    assert.equal([w1, w2].filter((r) => !r.isError).length, 1);
    assert.equal([w1, w2].filter((r) => r.isError).length, 1);
    assert.ok(toolText([w1, w2].find((r) => !r.isError)).includes('SURVIVED_RESTART'));
  } finally {
    await srvA2.stop();
  }
});

await test('6. Context window footer (unknown, 79.9%, exact 80% warning, max-tokens usage)', async () => {
  const dir = path.join(TEST_WORK_DIR, 'case6');
  mkdirSync(dir, { recursive: true });
  const srv = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: path.join(dir, 'sessions.json'),
    MOCK_CODEX_STATE_DIR: path.join(dir, 'mock'),
  });
  try {
    const r0 = await srv.callTool('subagent_codex', {
      description: 'Unknown window',
      prompt: JSON.stringify({ usage: { totalTokens: 5000, modelContextWindow: null } }),
      cwd: dir,
      sessionKey: 'ctx-sess',
    });
    assert.ok(/\[codex-thread threadId=[^\]]+ resumed=false\]$/.test(toolText(r0)));

    const r1 = await srv.callTool('subagent_codex', {
      description: 'Just below 80',
      prompt: JSON.stringify({ usage: { totalTokens: 79999, modelContextWindow: 100000 } }),
      cwd: dir,
      sessionKey: 'ctx-sess',
    });
    assert.ok(toolText(r1).includes('tokens=79999/100000 (79.9%)'));
    assert.ok(!toolText(r1).includes('[CONTEXT_WARNING]'));

    const r2 = await srv.callTool('subagent_codex', {
      description: 'Exact 80 pct',
      prompt: JSON.stringify({ usage: { totalTokens: 80000, modelContextWindow: 100000 } }),
      cwd: dir,
      sessionKey: 'ctx-sess',
    });
    assert.ok(toolText(r2).includes('tokens=80000/100000 (80%)'));
    assert.ok(toolText(r2).includes('[CONTEXT_WARNING]'));

    const r3 = await srv.callTool('subagent_codex', {
      description: 'Max tokens hit',
      prompt: JSON.stringify({ mode: 'max_tokens', usage: { totalTokens: 100000, modelContextWindow: 100000 } }),
      cwd: dir,
    });
    assert.equal(r3.isError, true);
    assert.ok(toolText(r3).includes('Context usage: tokens=100000/100000 (100%)'));
  } finally {
    await srv.stop();
  }
});

await test('7. Multimodal images validation + Windows UNC/device rejection + action: "close" ergonomics', async () => {
  const dir = path.join(TEST_WORK_DIR, 'case7');
  mkdirSync(dir, { recursive: true });
  const imgRel = 'sample.png';
  const imgAbs = path.join(dir, imgRel);
  writeFileSync(imgAbs, Buffer.from(PNG_1X1_BASE64, 'base64'));
  writeFileSync(path.join(dir, 'empty.png'), Buffer.alloc(0));
  writeFileSync(path.join(dir, 'note.txt'), 'hello');

  const srv = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: path.join(dir, 'sessions.json'),
    MOCK_CODEX_STATE_DIR: path.join(dir, 'mock'),
  });
  try {
    for (const badCwd of ['\\\\server\\share\\dir', '//server/share/dir', '\\\\?\\C:\\Windows', '\\\\.\\C:\\Windows']) {
      const res = await srv.callTool('subagent_codex', {
        description: 'Bad UNC cwd',
        prompt: 'hi',
        cwd: badCwd,
      });
      assert.equal(res.isError, true, `expected UNC/device cwd rejection for ${badCwd}`);
    }

    for (const bad of [
      ['missing.png'],
      ['empty.png'],
      ['note.txt'],
      [dir],
      ['https://example.com/a.png'],
      ['file:///C:/a.png'],
      ['data:image/png;base64,abc'],
      ['\\\\server\\share\\a.png'],
      ['//server/share/a.png'],
      ['\\\\?\\C:\\a.png'],
      ['\\\\.\\C:\\a.png'],
      ['\\root-rel.png'],
    ]) {
      const res = await srv.callTool('subagent_codex', {
        description: 'Bad image',
        prompt: 'inspect',
        cwd: dir,
        sessionKey: 'img-sess',
        images: bad,
      });
      assert.equal(res.isError, true, `expected rejection for ${JSON.stringify(bad)}`);
    }
    const listBefore = JSON.parse(toolText(await srv.callTool('subagent_codex_list_sessions', {})));
    assert.equal(listBefore.sessions.length, 0);

    const ok = await srv.callTool('subagent_codex', {
      description: 'Valid images',
      prompt: JSON.stringify({ note: 'with-images' }),
      cwd: dir,
      sessionKey: 'img-sess',
      images: [imgRel, imgAbs],
    });
    assert.ok(!ok.isError, toolText(ok));
    const parsed = JSON.parse(toolText(ok).split('\n\n[codex-thread')[0]);
    assert.equal(parsed.images.length, 2);

    const closeNew = await srv.callTool('subagent_codex', {
      action: 'close',
      cwd: dir,
      sessionKey: 'img-sess',
    });
    assert.ok(!closeNew.isError, toolText(closeNew));
    assert.equal(JSON.parse(toolText(closeNew)).closed, true);
  } finally {
    await srv.stop();
  }
});

await test('8. Opt-in warm pool reuse, current-turn rollout flush proof, config-signature eviction, and clean close', async () => {
  const dir = path.join(TEST_WORK_DIR, 'case8');
  mkdirSync(dir, { recursive: true });
  const srv = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: path.join(dir, 'sessions.json'),
    MOCK_CODEX_STATE_DIR: path.join(dir, 'mock'),
    CODEX_WARM_IDLE_MS: '15000',
  });
  try {
    const r1 = await srv.callTool('subagent_codex', {
      description: 'Warm turn 1',
      prompt: JSON.stringify({ note: 'w1' }),
      cwd: dir,
      sessionKey: 'warm-sess',
    });
    assert.ok(!r1.isError, toolText(r1));
    const b1 = JSON.parse(toolText(r1).split('\n\n[codex-thread')[0]);

    const r2 = await srv.callTool('subagent_codex', {
      description: 'Warm turn 2',
      prompt: JSON.stringify({ note: 'w2' }),
      cwd: dir,
      sessionKey: 'warm-sess',
    });
    assert.ok(!r2.isError, toolText(r2));
    const b2 = JSON.parse(toolText(r2).split('\n\n[codex-thread')[0]);
    assert.equal(b2.pid, b1.pid);

    const r2b = await srv.callTool('subagent_codex', {
      description: 'Warm turn without task_complete',
      prompt: JSON.stringify({ note: 'w2b', skipRolloutTaskComplete: true }),
      cwd: dir,
      sessionKey: 'warm-sess',
    });
    assert.equal(r2b.isError, true);
    assert.ok(toolText(r2b).includes('task_complete'), toolText(r2b));

    const r3 = await srv.callTool('subagent_codex', {
      description: 'Warm turn 3 after fallback',
      prompt: JSON.stringify({ note: 'w3' }),
      cwd: dir,
      sessionKey: 'warm-sess',
    });
    assert.ok(!r3.isError, toolText(r3));
    const b3 = JSON.parse(toolText(r3).split('\n\n[codex-thread')[0]);
    assert.notEqual(b3.pid, b1.pid);

    const r4 = await srv.callTool('subagent_codex', {
      description: 'Warm turn 4 read-only',
      prompt: JSON.stringify({ note: 'w4' }),
      cwd: dir,
      sessionKey: 'warm-sess',
      sandbox: 'read-only',
    });
    assert.ok(!r4.isError, toolText(r4));
    const b4 = JSON.parse(toolText(r4).split('\n\n[codex-thread')[0]);
    assert.notEqual(b4.pid, b3.pid);
    assert.equal(b4.sandbox.type, 'readOnly');

    const closed = await srv.callTool('subagent_codex', {
      action: 'close',
      cwd: dir,
      sessionKey: 'warm-sess',
    });
    assert.ok(!closed.isError, toolText(closed));
    assert.equal(JSON.parse(toolText(closed)).closed, true);
  } finally {
    await srv.stop();
  }
});

await test('9. Session store: maxSessions reservation, close() rollback, TTL re-check during prune, & atomic stale lock takeover', async () => {
  const dir = path.join(TEST_WORK_DIR, 'case9');
  mkdirSync(dir, { recursive: true });
  const storePath = path.join(dir, 'sessions.json');
  writeFileSync(`${storePath}.lock`, JSON.stringify({ pid: 99999999, startedAt: new Date(0).toISOString(), token: 'dead' }), 'utf8');
  let clock = 1_000_000;
  const store = await storeMod.openCodexSessionStore({ file: storePath, maxSessions: 1, ttlMs: 1000, now: () => clock });
  try {
    await assert.rejects(
      storeMod.openCodexSessionStore({ file: storePath }),
      (err) => err?.code === storeMod.CODEX_ERROR_CODES.STORAGE_UNAVAILABLE,
    );

    const lease1 = await store.acquire({ sessionKey: 'k1', cwd: dir });
    await assert.rejects(
      store.acquire({ sessionKey: 'k2', cwd: dir }),
      (err) => err?.code === storeMod.CODEX_ERROR_CODES.STORAGE_UNAVAILABLE,
    );
    lease1.release();

    const lease2 = await store.acquire({ sessionKey: 'k2', cwd: dir });
    const tid = randomUUID();
    await lease2.commit({ threadId: tid, model: 'mock-codex-model' });
    lease2.release();

    rmSync(storePath, { force: true });
    mkdirSync(storePath);
    await assert.rejects(
      store.close({ sessionKey: 'k2', cwd: dir }, async () => {}),
      (err) => err?.code === storeMod.CODEX_ERROR_CODES.STORAGE_UNAVAILABLE,
    );
    const row = await store.getOwnedThread({ sessionKey: 'k2', cwd: dir });
    assert.equal(row.state, 'ready');
    assert.equal(row.active, false);
    rmSync(storePath, { recursive: true, force: true });
  } finally {
    await store.dispose();
  }

  const storePath2 = path.join(dir, 'sessions-ttl.json');
  let t = 1_000_000;
  const store2 = await storeMod.openCodexSessionStore({ file: storePath2, maxSessions: 5, ttlMs: 1000, now: () => t });
  try {
    const la = await store2.acquire({ sessionKey: 'a', cwd: dir });
    await la.commit({ threadId: randomUUID(), model: 'm' });
    la.release();
    t += 10;
    const lb = await store2.acquire({ sessionKey: 'b', cwd: dir });
    await lb.commit({ threadId: randomUUID(), model: 'm' });
    lb.release();

    t += 5000;
    const archivedKeys = [];
    await store2.prune({
      archive: async (snap) => {
        archivedKeys.push(snap.sessionKey);
        if (snap.sessionKey === 'a') {
          const freshB = await store2.acquire({ sessionKey: 'b', cwd: dir });
          await freshB.commit({ model: 'm' });
          freshB.release();
        }
      },
    });
    assert.deepEqual(archivedKeys, ['a']);
    const bAfter = await store2.getOwnedThread({ sessionKey: 'b', cwd: dir });
    assert.equal(bAfter?.state, 'ready');
  } finally {
    await store2.dispose();
  }

  const peer = spawn(
    process.execPath,
    ['-e', "process.stdout.write('READY\\n'); setInterval(() => {}, 1000);"],
    { stdio: ['ignore', 'pipe', 'ignore'] },
  );
  try {
    await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('peer process did not become ready in time')), 5000);
      const cleanup = () => {
        clearTimeout(timer);
        peer.stdout.off('data', onData);
        peer.off('error', onErr);
        peer.off('exit', onExit);
      };
      const onData = (chunk) => {
        out += chunk.toString('utf8');
        if (out.includes('READY')) {
          cleanup();
          resolve();
        }
      };
      const onErr = (err) => { cleanup(); reject(err); };
      const onExit = (code) => { cleanup(); reject(new Error(`peer exited early (${code})`)); };
      peer.stdout.on('data', onData);
      peer.once('error', onErr);
      peer.once('exit', onExit);
    });

    const storePath3 = path.join(dir, 'sessions-pid-reuse.json');
    writeFileSync(
      `${storePath3}.lock`,
      JSON.stringify({ pid: peer.pid, startedAt: new Date(Date.now() - 60_000).toISOString(), token: 'reused-pid' }),
      'utf8',
    );
    const store3 = await storeMod.openCodexSessionStore({ file: storePath3 });
    try {
      const lockOwner = JSON.parse(readFileSync(`${storePath3}.lock`, 'utf8'));
      assert.equal(lockOwner.pid, process.pid);
    } finally {
      await store3.dispose();
    }

    writeFileSync(
      `${storePath3}.lock`,
      JSON.stringify({ pid: peer.pid, startedAt: new Date().toISOString(), token: 'live-peer' }),
      'utf8',
    );
    await assert.rejects(
      storeMod.openCodexSessionStore({ file: storePath3 }),
      (err) => err?.code === storeMod.CODEX_ERROR_CODES.STORAGE_UNAVAILABLE,
    );
  } finally {
    if (peer.exitCode === null && peer.signalCode === null) {
      await new Promise((resolve) => {
        const tKill = setTimeout(resolve, 2000);
        peer.once('exit', () => {
          clearTimeout(tKill);
          resolve();
        });
        try {
          peer.kill();
        } catch {
          clearTimeout(tKill);
          resolve();
        }
      });
    }
  }
});

await test('12. Streaming delta heartbeats, turn/plan/updated, turn/diff/updated privacy, & MCP notifications/progress', async () => {
  const dir = path.join(TEST_WORK_DIR, 'case12');
  mkdirSync(dir, { recursive: true });
  const srv = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: path.join(dir, 'sessions.json'),
    MOCK_CODEX_STATE_DIR: path.join(dir, 'mock'),
  });
  try {
    const runRes = await srv.callTool(
      'subagent_codex',
      {
        description: 'Stream plan diff test',
        prompt: JSON.stringify({ mode: 'stream_plan_diff' }),
        cwd: dir,
        sessionKey: 'stream-sess',
        waitMs: 1100,
      },
      { progressToken: 'prog-1' },
    );
    const runningText = toolText(runRes);
    assert.ok(!runningText.includes('SECRET_THOUGHT_DELTA'), 'must not leak reasoning delta');
    assert.ok(!runningText.includes('SECRET_CMD_DELTA_LINE'), 'must not leak command output delta');
    assert.ok(!runningText.includes('SECRET_DIFF_BODY'), 'must not leak raw diff content');

    const payload = JSON.parse(runningText);
    assert.equal(payload.status, 'running');
    assert.ok(['thinking', 'executing', 'streaming'].includes(payload.telemetry.phase), `unexpected phase=${payload.telemetry.phase}`);
    assert.ok(payload.telemetry.idleMs < 700, `streaming deltas should refresh idleMs (got ${payload.telemetry.idleMs})`);
    assert.equal(payload.telemetry.plan?.steps?.length, 2);
    assert.equal(payload.telemetry.plan?.steps?.[0]?.status, 'completed');
    assert.equal(payload.telemetry.diffSummary?.filesChangedCount, 1);
    assert.deepEqual(payload.telemetry.diffSummary?.files, ['src/app.mjs']);

    const waitRes = await srv.callTool(
      'subagent_codex_wait',
      { jobId: payload.jobId, waitMs: 5000 },
      { progressToken: 'prog-1' },
    );
    assert.ok(!waitRes.isError, toolText(waitRes));

    const progressMsgs = srv.getNotifications().filter((n) => n.method === 'notifications/progress');
    assert.ok(progressMsgs.length >= 1, 'should emit throttled MCP notifications/progress when progressToken is set');
    assert.equal(progressMsgs[0].params.progressToken, 'prog-1');

    // Non-integer numeric progressToken must NOT trigger progress notifications
    const floatRes = await srv.callTool(
      'subagent_codex',
      {
        description: 'Float progressToken ignored',
        prompt: JSON.stringify({ delayMs: 1200, note: 'float-pt' }),
        cwd: dir,
        waitMs: 1500,
      },
      { progressToken: 1.5 },
    );
    assert.ok(!floatRes.isError, toolText(floatRes));
    const floatProgress = srv.getNotifications().filter((n) => n.method === 'notifications/progress' && n.params.progressToken === 1.5);
    assert.equal(floatProgress.length, 0, 'fractional progressToken must be ignored per MCP spec');
  } finally {
    await srv.stop();
  }
});

await test('13. outputSchema validation, images count/size limits, and Windows fsutil drive-type cache', async () => {
  const dir = path.join(TEST_WORK_DIR, 'case13');
  mkdirSync(dir, { recursive: true });
  const imgPath = path.join(dir, 'ok.png');
  writeFileSync(imgPath, Buffer.from(PNG_1X1_BASE64, 'base64'));
  const bigImgPath = path.join(dir, 'too-big.png');
  const fd = openSync(bigImgPath, 'w');
  ftruncateSync(fd, 20 * 1024 * 1024 + 1);
  closeSync(fd);

  // Verify fsutil drive-type helper on Windows
  if (process.platform === 'win32') {
    pathGuardMod.clearWindowsDriveTypeCache();
    const letter = path.win32.parse(dir).root[0];
    const dtype1 = pathGuardMod.getWindowsDriveType(letter);
    const dtype2 = pathGuardMod.getWindowsDriveType(letter);
    assert.equal(dtype1, 'Fixed');
    assert.equal(dtype2, 'Fixed');
  }

  // Max image count (>10) & max image size (>20MB) guardrails
  assert.throws(
    () => pathGuardMod.validateLocalImages(Array(11).fill('ok.png'), dir),
    /at most 10/,
  );
  assert.throws(
    () => pathGuardMod.validateLocalImages(['too-big.png'], dir),
    /maximum size of 20MB/,
  );

  const srv = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: path.join(dir, 'sessions.json'),
    MOCK_CODEX_STATE_DIR: path.join(dir, 'mock'),
  });
  try {
    // Reject outputSchema on close
    const badActionSchema = await srv.callTool('subagent_codex', {
      action: 'close',
      cwd: dir,
      sessionKey: 'nonexistent',
      outputSchema: { type: 'object' },
    });
    assert.equal(badActionSchema.isError, true);

    // Reject oversized outputSchema (>64KB)
    const hugeSchema = { type: 'object', description: 'x'.repeat(70_000) };
    const badHugeSchema = await srv.callTool('subagent_codex', {
      description: 'Huge schema',
      prompt: 'hi',
      cwd: dir,
      outputSchema: hugeSchema,
    });
    assert.equal(badHugeSchema.isError, true);

    // Valid outputSchema forwarded into turn/start
    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['verdict'],
      properties: { verdict: { type: 'string' } },
    };
    const ok = await srv.callTool('subagent_codex', {
      description: 'Valid schema test',
      prompt: JSON.stringify({ note: 'schema-ok' }),
      cwd: dir,
      outputSchema: schema,
    });
    assert.ok(!ok.isError, toolText(ok));
    const parsed = JSON.parse(toolText(ok));
    assert.deepEqual(parsed.outputSchema, schema);
  } finally {
    await srv.stop();
  }
});

await test('14. Live subagent_codex_wait steering (with image) + non-destructive settled-job steer rejection', async () => {
  const dir = path.join(TEST_WORK_DIR, 'case14');
  mkdirSync(dir, { recursive: true });
  const steerImg = path.join(dir, 'steer.png');
  writeFileSync(steerImg, Buffer.from(PNG_1X1_BASE64, 'base64'));

  const srv = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: path.join(dir, 'sessions.json'),
    MOCK_CODEX_STATE_DIR: path.join(dir, 'mock'),
  });
  try {
    // Live steer while turn is waiting
    const run1 = await srv.callTool('subagent_codex', {
      description: 'Steer target turn',
      prompt: JSON.stringify({ mode: 'wait_for_steer', maxWaitMs: 6000 }),
      cwd: dir,
      sessionKey: 'steer-sess',
      waitMs: 1000,
    });
    const running1 = JSON.parse(toolText(run1));
    assert.equal(running1.status, 'running');

    const steered = await srv.callTool('subagent_codex_wait', {
      jobId: running1.jobId,
      steer: 'Pivot to step B immediately',
      images: ['steer.png'],
      waitMs: 5000,
    });
    assert.ok(!steered.isError, toolText(steered));
    const body = JSON.parse(toolText(steered).split('\n\n[codex-thread')[0]);
    assert.equal(body.steeredInputs.length, 1);
    assert.equal(body.steeredInputs[0].text, 'Pivot to step B immediately');
    assert.equal(body.steeredInputs[0].images.length, 1);

    // Non-destructive error when steering an already-settled unclaimed job
    const run2 = await srv.callTool('subagent_codex', {
      description: 'Settled job for steer check',
      prompt: JSON.stringify({ delayMs: 1200, note: 'SETTLED_RESULT_PRESERVED' }),
      cwd: dir,
      waitMs: 1000,
    });
    const running2 = JSON.parse(toolText(run2));
    await new Promise((r) => setTimeout(r, 600));

    const badSteer = await srv.callTool('subagent_codex_wait', {
      jobId: running2.jobId,
      steer: 'too late',
    });
    assert.equal(badSteer.isError, true);
    assert.ok(toolText(badSteer).includes('already finished'), toolText(badSteer));

    // Must still be able to claim the settled result normally!
    const claimed = await srv.callTool('subagent_codex_wait', { jobId: running2.jobId, waitMs: 2000 });
    assert.ok(!claimed.isError, toolText(claimed));
    assert.ok(toolText(claimed).includes('SETTLED_RESULT_PRESERVED'), toolText(claimed));
  } finally {
    await srv.stop();
  }
});

await test('15. action: "compact" in-place compression + pre-start RPC rejection rollback', async () => {
  const dir = path.join(TEST_WORK_DIR, 'case15');
  mkdirSync(dir, { recursive: true });
  const storePath = path.join(dir, 'sessions.json');
  const mockState = path.join(dir, 'mock');

  const srv1 = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: storePath,
    MOCK_CODEX_STATE_DIR: mockState,
  });
  try {
    const startRes = await srv1.callTool('subagent_codex', {
      description: 'Initial high-token turn',
      prompt: JSON.stringify({ usage: { totalTokens: 85000, modelContextWindow: 100000 } }),
      cwd: dir,
      sessionKey: 'cmp-sess',
    });
    assert.ok(!startRes.isError, toolText(startRes));
    assert.ok(toolText(startRes).includes('[CONTEXT_WARNING]'));

    const cmpRes = await srv1.callTool('subagent_codex', {
      action: 'compact',
      cwd: dir,
      sessionKey: 'cmp-sess',
    });
    assert.ok(!cmpRes.isError, toolText(cmpRes));
    const cmpText = toolText(cmpRes);
    const cmpJson = JSON.parse(cmpText.split('\n\n[codex-thread')[0]);
    assert.equal(cmpJson.compacted, true);
    assert.equal(cmpJson.compactedEventObserved, true);
    assert.equal(cmpJson.used, 12000);
    assert.equal(cmpJson.contextWindow, 100000);
    assert.ok(cmpText.includes('tokens=12000/100000 (12%)'));

    const listed = JSON.parse(toolText(await srv1.callTool('subagent_codex_list_sessions', {})));
    assert.equal(listed.sessions[0].used, 12000);
    assert.equal(listed.sessions[0].state, 'ready');
  } finally {
    await srv1.stop();
  }

  // Verify pre-start compact rejection rolls state back from uncertain -> ready
  const srv2 = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: storePath,
    MOCK_CODEX_STATE_DIR: mockState,
    MOCK_CODEX_REJECT_COMPACT: '1',
  });
  try {
    const failCmp = await srv2.callTool('subagent_codex', {
      action: 'compact',
      cwd: dir,
      sessionKey: 'cmp-sess',
    });
    assert.equal(failCmp.isError, true);
    const listed = JSON.parse(toolText(await srv2.callTool('subagent_codex_list_sessions', {})));
    assert.equal(listed.sessions[0].state, 'ready', 'pre-start compact rejection must roll back to ready');
  } finally {
    await srv2.stop();
  }

  // Verify missing compaction confirmation fails closed without returning compacted: true
  const srv3 = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: storePath,
    MOCK_CODEX_STATE_DIR: mockState,
    MOCK_CODEX_OMIT_COMPACT_PROOF: '1',
  });
  try {
    const noProofCmp = await srv3.callTool('subagent_codex', {
      action: 'compact',
      cwd: dir,
      sessionKey: 'cmp-sess',
    });
    assert.equal(noProofCmp.isError, true, 'compact without confirmation must fail closed');
    assert.ok(toolText(noProofCmp).includes('confirmation'), toolText(noProofCmp));
  } finally {
    await srv3.stop();
  }

  // Verify stale-turn thread/compacted notification cannot count for current turn
  const srv4 = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: storePath,
    MOCK_CODEX_STATE_DIR: mockState,
    MOCK_CODEX_COMPACT_STALE_NOTIFY: '1',
  });
  try {
    const staleNotifyCmp = await srv4.callTool('subagent_codex', {
      action: 'compact',
      cwd: dir,
      sessionKey: 'cmp-sess',
    });
    assert.equal(staleNotifyCmp.isError, true, 'stale-turn thread/compacted must NOT validate current turn');
    assert.ok(toolText(staleNotifyCmp).includes('confirmation'), toolText(staleNotifyCmp));
  } finally {
    await srv4.stop();
  }

  // Verify live notification + missing rollout ContextCompaction evidence fails closed
  const srv5 = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: storePath,
    MOCK_CODEX_STATE_DIR: mockState,
    MOCK_CODEX_OMIT_COMPACT_ROLLOUT: '1',
  });
  try {
    const noRolloutCmp = await srv5.callTool('subagent_codex', {
      action: 'compact',
      cwd: dir,
      sessionKey: 'cmp-sess',
    });
    assert.equal(noRolloutCmp.isError, true, 'compact without turn-scoped rollout compaction record must fail closed');
    assert.ok(toolText(noRolloutCmp).includes('compaction evidence'), toolText(noRolloutCmp));
  } finally {
    await srv5.stop();
  }
});

await test('16. action: "fork" branching with lastTurnId, source protection under maxSessions=2, collision rejection, & independent turns', async () => {
  const dir = path.join(TEST_WORK_DIR, 'case16');
  mkdirSync(dir, { recursive: true });
  const srv = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: path.join(dir, 'sessions.json'),
    MOCK_CODEX_STATE_DIR: path.join(dir, 'mock'),
    CODEX_MAX_SESSIONS: '2',
  });
  try {
    const t1 = await srv.callTool('subagent_codex', {
      description: 'Base thread turn 1',
      prompt: JSON.stringify({ note: 'base-1' }),
      cwd: dir,
      sessionKey: 'base-sess',
    });
    assert.ok(!t1.isError, toolText(t1));
    const b1 = JSON.parse(toolText(t1).split('\n\n[codex-thread')[0]);

    // Seed an extra idle thread so maxSessions (2) is full, then verify conflicting fork fails WITHOUT pruning anything!
    const tExtra = await srv.callTool('subagent_codex', {
      description: 'Extra thread',
      prompt: JSON.stringify({ note: 'extra' }),
      cwd: dir,
      sessionKey: 'extra-sess',
    });
    assert.ok(!tExtra.isError, toolText(tExtra));

    // Target collision with existing key fails cleanly before pruning
    const dup = await srv.callTool('subagent_codex', {
      action: 'fork',
      cwd: dir,
      sessionKey: 'base-sess',
      targetSessionKey: 'base-sess',
    });
    assert.equal(dup.isError, true);
    assert.ok(toolText(dup).includes('CODEX_THREAD_SELECTOR_CONFLICT'), toolText(dup));
    const afterDupList = JSON.parse(toolText(await srv.callTool('subagent_codex_list_sessions', {})));
    assert.equal(afterDupList.sessions.length, 2, 'conflicting fork must not trigger LRU pruning');

    // Fork into branch-a: LRU prunes extra-sess (NOT base-sess even though base-sess is older!), protecting source thread!
    const forkRes = await srv.callTool('subagent_codex', {
      action: 'fork',
      cwd: dir,
      sessionKey: 'base-sess',
      targetSessionKey: 'branch-a',
      lastTurnId: b1.turnId,
      sandbox: 'read-only',
    });
    assert.ok(!forkRes.isError, toolText(forkRes));
    const forkReceipt = JSON.parse(toolText(forkRes).split('\n\n[codex-thread')[0]);
    assert.equal(forkReceipt.forked, true);
    assert.equal(forkReceipt.sourceThreadId, b1.threadId);
    assert.notEqual(forkReceipt.threadId, b1.threadId);
    assert.equal(forkReceipt.sessionKey, 'branch-a');

    // Run independent turn on forked sessionKey
    const branchRun = await srv.callTool('subagent_codex', {
      description: 'Forked branch turn',
      prompt: JSON.stringify({ note: 'on-branch-a' }),
      cwd: dir,
      sessionKey: 'branch-a',
      sandbox: 'read-only',
    });
    assert.ok(!branchRun.isError, toolText(branchRun));
    const branchBody = JSON.parse(toolText(branchRun).split('\n\n[codex-thread')[0]);
    assert.equal(branchBody.threadId, forkReceipt.threadId);
    assert.equal(branchBody.forkedFrom, b1.threadId);
    assert.equal(branchBody.lastTurnId, b1.turnId);

    // Cleanly close both sessions
    assert.equal(JSON.parse(toolText(await srv.callTool('subagent_codex', { action: 'close', cwd: dir, sessionKey: 'base-sess' }))).closed, true);
    assert.equal(JSON.parse(toolText(await srv.callTool('subagent_codex', { action: 'close', cwd: dir, sessionKey: 'branch-a' }))).closed, true);
  } finally {
    await srv.stop();
  }

  // Test fork returning an already-registered threadId (target ID collision must fail without overwriting!)
  const dir2 = path.join(TEST_WORK_DIR, 'case16b');
  mkdirSync(dir2, { recursive: true });
  const store2 = await storeMod.openCodexSessionStore({ file: path.join(dir2, 'sessions.json'), maxSessions: 5 });
  try {
    const idA = randomUUID();
    const idB = randomUUID();
    const la = await store2.acquire({ sessionKey: 'src', cwd: dir2 });
    await la.commit({ threadId: idA, model: 'm' });
    la.release();
    const lb = await store2.acquire({ sessionKey: 'existing', cwd: dir2 });
    await lb.commit({ threadId: idB, model: 'm' });
    lb.release();

    const forkLease = await store2.acquireFork({ sourceSessionKey: 'src', targetSessionKey: 'new-branch', cwd: dir2 });
    try {
      await assert.rejects(
        forkLease.markUncertain({ threadId: idB, model: 'm' }),
        (err) => err?.code === storeMod.CODEX_ERROR_CODES.SELECTOR_CONFLICT,
      );
      const existingRow = await store2.getOwnedThread({ sessionKey: 'existing', cwd: dir2 });
      assert.equal(existingRow?.threadId, idB);
      assert.equal(existingRow?.sessionKey, 'existing');
    } finally {
      forkLease.release();
    }

    // Also verify reserved active targetSessionKey fails with BUSY WITHOUT running prune(),
    // AND verify concurrent acquire() cannot steal a slot freed by acquireFork()'s prune()!
    const dir3 = path.join(TEST_WORK_DIR, 'case16c');
    mkdirSync(dir3, { recursive: true });
    const store4 = await storeMod.openCodexSessionStore({ file: path.join(dir3, 'sessions.json'), maxSessions: 3 });
    try {
      const l1 = await store4.acquire({ sessionKey: 'src', cwd: dir3 });
      await l1.commit({ threadId: randomUUID(), model: 'm' });
      l1.release();
      const l2 = await store4.acquire({ sessionKey: 'idle-other', cwd: dir3 });
      await l2.commit({ threadId: randomUUID(), model: 'm' });
      l2.release();
      const reserved = await store4.acquire({ sessionKey: 'busy-target', cwd: dir3 });
      let pruneCalled = false;
      try {
        await assert.rejects(
          store4.acquireFork({
            sourceSessionKey: 'src',
            targetSessionKey: 'busy-target',
            cwd: dir3,
            prune: async () => {
              pruneCalled = true;
            },
          }),
          (err) => err?.code === storeMod.CODEX_ERROR_CODES.BUSY,
        );
        assert.equal(pruneCalled, false, 'busy targetSessionKey must reject BEFORE pruning');
      } finally {
        reserved.release();
      }
    } finally {
      await store4.dispose();
    }

    const dir4 = path.join(TEST_WORK_DIR, 'case16d');
    mkdirSync(dir4, { recursive: true });
    const store5 = await storeMod.openCodexSessionStore({ file: path.join(dir4, 'sessions.json'), maxSessions: 2 });
    try {
      const l1 = await store5.acquire({ sessionKey: 'src', cwd: dir4 });
      await l1.commit({ threadId: randomUUID(), model: 'm' });
      l1.release();
      const l2 = await store5.acquire({ sessionKey: 'idle-victim', cwd: dir4 });
      await l2.commit({ threadId: randomUUID(), model: 'm' });
      l2.release();

      let racerRejected = false;
      const fl = await store5.acquireFork({
        sourceSessionKey: 'src',
        targetSessionKey: 'forked-winner',
        cwd: dir4,
        prune: async (opts) => {
          await store5.prune({
            archive: async () => {},
            ...opts,
          });
          // Right after pruning frees a slot, a concurrent run tries to steal it -> MUST fail!
          await assert.rejects(
            store5.acquire({ sessionKey: 'racer', cwd: dir4 }),
            (err) => err?.code === storeMod.CODEX_ERROR_CODES.STORAGE_UNAVAILABLE,
          );
          racerRejected = true;
        },
      });
      try {
        assert.equal(racerRejected, true);
        await fl.commit({ threadId: randomUUID(), model: 'm' });
      } finally {
        fl.release();
      }
    } finally {
      await store5.dispose();
    }
  } finally {
    await store2.dispose();
  }
});

await test('9b. Windows native .exe argv resolution & MCP App Monitor resources/tools', async () => {
  const dir = path.join(TEST_WORK_DIR, 'case9b');
  mkdirSync(dir, { recursive: true });

  const jsArgv = clientMod.resolveCodexAppServerArgv({ wrapperPath: MOCK_WRAPPER });
  assert.deepEqual(jsArgv, [process.execPath, path.resolve(MOCK_WRAPPER), 'app-server', '--stdio']);

  if (process.platform === 'win32') {
    const dummyExe = path.join(dir, 'codex.exe');
    writeFileSync(dummyExe, '');
    const exeArgv = clientMod.resolveCodexAppServerArgv({ wrapperPath: dummyExe });
    assert.deepEqual(exeArgv, [path.resolve(dummyExe), 'app-server', '--stdio']);
  }

  const srv = startMcpServer({
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    CODEX_SESSION_STORE_PATH: path.join(dir, 'sessions.json'),
    MOCK_CODEX_STATE_DIR: path.join(dir, 'mock'),
  });
  try {
    const init = await srv.request('initialize', { protocolVersion: '2024-11-05' });
    assert.deepEqual(init.capabilities.resources, {});
    assert.deepEqual(init.capabilities.tools, {});

    const resList = await srv.request('resources/list', {});
    const monitorRes = resList.resources.find((r) => r.uri === 'ui://codex-subagent/monitor.html');
    assert.ok(monitorRes, 'monitor resource must be listed');
    assert.equal(monitorRes.mimeType, 'text/html;profile=mcp-app');

    const resRead = await srv.request('resources/read', { uri: 'ui://codex-subagent/monitor.html' });
    assert.equal(resRead.contents.length, 1);
    assert.equal(resRead.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(resRead.contents[0].text.includes('<script>'), 'monitor.html must inline bundled script');
    assert.ok(Buffer.byteLength(resRead.contents[0].text, 'utf8') < 1_048_576, 'monitor.html must stay under 1 MiB');

    const toolsList = await srv.request('tools/list', {});
    const byName = new Map(toolsList.tools.map((t) => [t.name, t]));
    assert.deepEqual([...byName.keys()], [
      'subagent_codex', 'subagent_codex_wait', 'subagent_codex_list_sessions',
      'subagent_codex_monitor', 'subagent_codex_chat',
      'app_snapshot', 'app_steer', 'app_cancel', 'app_close', 'app_config',
      'app_chat_post', 'app_send_codex', 'app_clear_chat', 'app_set_cwd',
    ]);
    const monitorTool = byName.get('subagent_codex_monitor');
    assert.ok(monitorTool, 'subagent_codex_monitor tool must exist');
    assert.equal(monitorTool._meta?.ui?.resourceUri, 'ui://codex-subagent/monitor.html');
    assert.deepEqual(monitorTool._meta?.['com.google.antigravity/ui']?.entrypoints, [
      { type: 'aux_pane', title: 'Codex 研发群' },
    ]);
    assert.deepEqual(monitorTool.inputSchema.properties.cwd, { type: 'string' });
    const chatTool = byName.get('subagent_codex_chat');
    assert.ok(chatTool, 'subagent_codex_chat must be registered');
    assert.deepEqual(chatTool.inputSchema.required, ['message']);
    assert.notDeepEqual(chatTool._meta?.ui?.visibility, ['app']);

    for (const tool of toolsList.tools) {
      assert.doesNotMatch(JSON.stringify(tool.inputSchema), /"(?:minimum|maximum|maxItems)"\s*:|"type"\s*:\s*\[/);
      assert.ok(
        `mcp_codex-subagent_codex-subagent_${tool.name}`.length <= 64,
        `Tool name ${tool.name} exceeds Antigravity 64-char prefixed limit`,
      );
    }

    for (const appToolName of [
      'app_snapshot',
      'app_steer',
      'app_cancel',
      'app_close',
      'app_config',
      'app_chat_post',
      'app_send_codex',
      'app_clear_chat',
      'app_set_cwd',
    ]) {
      const t = byName.get(appToolName);
      assert.ok(t, `${appToolName} must be registered`);
      assert.deepEqual(t._meta?.ui?.visibility, ['app']);
    }

    const monCall = await srv.callTool('subagent_codex_monitor', {});
    assert.ok(!monCall.isError, toolText(monCall));
    assert.ok(Array.isArray(monCall.structuredContent?.sessions));
    assert.ok(Array.isArray(monCall.structuredContent?.activeJobs));
    assert.ok(Array.isArray(monCall.structuredContent?.recentCompletedJobs));
    assert.deepEqual(monCall.structuredContent?.chatMessages, []);
    const withCwd = await srv.callTool('subagent_codex_monitor', { cwd: dir });
    assert.ok(!withCwd.isError, toolText(withCwd));
    const defaultChatFile = path.join(dir, 'codex-subagent-chat.json');
    assert.equal(JSON.parse(readFileSync(defaultChatFile, 'utf8')).defaultCwd, withCwd.structuredContent.defaultCwd);

    const snapCall = await srv.callTool('subagent_codex_app_snapshot', {});
    assert.ok(!snapCall.isError, toolText(snapCall));
    assert.ok(Array.isArray(snapCall.structuredContent?.sessions));
    assert.ok(Array.isArray(snapCall.structuredContent?.activeJobs));
    assert.ok(Array.isArray(snapCall.structuredContent?.recentCompletedJobs));
    assert.ok(Array.isArray(snapCall.structuredContent?.availableModels));
    assert.ok('runtimeDefaults' in snapCall.structuredContent);

    const setDefCall = await srv.callTool('subagent_codex_app_set_defaults', {
      model: 'gpt-6.2-astra',
      reasoningEffort: 'ultra',
    });
    assert.ok(!setDefCall.isError, toolText(setDefCall));
    assert.deepEqual(setDefCall.structuredContent?.runtimeDefaults, {
      model: 'gpt-6.2-astra',
      reasoningEffort: 'ultra',
    });
    assert.equal(setDefCall.structuredContent?.effectiveDefaults?.model, 'gpt-6.2-astra');
    assert.equal(setDefCall.structuredContent?.effectiveDefaults?.reasoningEffort, 'ultra');

    const resetDefCall = await srv.callTool('subagent_codex_app_set_defaults', {
      model: null,
      reasoningEffort: null,
    });
    assert.ok(!resetDefCall.isError, toolText(resetDefCall));
    assert.deepEqual(resetDefCall.structuredContent?.runtimeDefaults, {
      model: null,
      reasoningEffort: null,
    });
  } finally {
    await srv.stop();
  }
});

await test('9c. Group chat persistence, dispatch, direct send, auto-claim, quotes, avatars and live notes', async () => {
  const dir = path.join(TEST_WORK_DIR, 'case9c');
  mkdirSync(dir, { recursive: true });
  const chatFile = path.join(dir, 'chat', 'history.json');
  const cwd = path.resolve(dir);
  const echoWrapper = path.join(dir, 'echo-wrapper.mjs');
  // Return plain prompts through the mock's existing final answer "note" field.
  writeFileSync(echoWrapper, readFileSync(MOCK_WRAPPER, 'utf8')
    .replace("return { mode: 'echo', text: raw };", "return { mode: 'echo', note: raw };"));
  const env = {
    CODEX_WRAPPER_PATH: echoWrapper,
    CODEX_SESSION_STORE_PATH: path.join(dir, 'sessions.json'),
    CODEX_CHAT_STORE_PATH: chatFile,
    MOCK_CODEX_STATE_DIR: path.join(dir, 'mock'),
    CODEX_DEFAULT_WAIT_MS: '15000',
    CODEX_WARM_IDLE_MS: '0',
  };
  const room = 'dev-chat';
  const backgroundFile = path.join(dir, 'chat-background.png');
  const backgroundMetaFile = path.join(dir, 'chat-background.json');
  const backgroundDataUrl = `data:image/png;base64,${PNG_1X1_BASE64}`;
  const defaultBackground = { hasImage: false, softness: 35, revision: null };
  const avatarFile = path.join(dir, 'chat-avatar-codex.png');
  const avatarMetaFile = path.join(dir, 'chat-avatars.json');
  const avatarDataUrl = backgroundDataUrl;
  const noAvatars = { gemini: null, codex: null, user: null };
  let savedBackground;
  let savedAvatars;
  let persisted;
  const srv = startMcpServer(env);

  const call = async (server, name, args = {}) => {
    const result = await server.callTool(name, args);
    assert.ok(!result.isError, toolText(result));
    return result.structuredContent;
  };
  const waitForSnapshot = async (predicate) => {
    const deadline = Date.now() + 8000;
    do {
      const snapshot = await call(srv, 'app_snapshot');
      if (predicate(snapshot)) return snapshot;
      await new Promise((resolve) => setTimeout(resolve, 75));
    } while (Date.now() < deadline);
    assert.fail('Expected group chat state did not arrive before timeout');
  };

  try {
    await srv.request('initialize', { protocolVersion: '2024-11-05' });
    const noCwd = await srv.callTool('subagent_codex_app_send_codex', { text: '没有工作区' });
    assert.equal(noCwd.isError, true);
    assert.match(toolText(noCwd), /尚未设置工作区路径/);
    assert.deepEqual(noCwd.structuredContent.chatMessages, []);
    assert.deepEqual(noCwd.structuredContent.chatBackground, defaultBackground);
    assert.deepEqual(noCwd.structuredContent.chatAvatars, noAvatars);

    for (const args of [
      { avatarRole: '../codex', avatarDataUrl },
      { avatarRole: null, avatarDataUrl },
      { avatarRole: 'codex', avatarClear: 'true' },
      { avatarRole: 'codex' },
      { avatarRole: 'codex', avatarDataUrl: 42 },
      { avatarRole: 'codex', avatarDataUrl: 'data:image/svg+xml;base64,YQ==' },
      { avatarRole: 'codex', avatarDataUrl: 'data:image/png;base64,YQ=' },
      { avatarRole: 'codex', avatarDataUrl: 'data:image/png;base64,YR==' },
      { avatarRole: 'codex', avatarDataUrl: `${avatarDataUrl}\n` },
      { avatarRole: 'codex', avatarDataUrl: `data:image/png;base64,${Buffer.alloc(200 * 1024 + 1).toString('base64')}` },
    ]) {
      const rejected = await srv.callTool('app_config', args);
      assert.equal(rejected.isError, true, toolText(rejected));
    }
    assert.equal(existsSync(avatarMetaFile), false);
    const avatarSaved = await call(srv, 'app_config', { avatarRole: 'codex', avatarDataUrl });
    savedAvatars = avatarSaved.chatAvatars;
    assert.match(savedAvatars.codex, /^[0-9a-f]{8}$/);
    assert.deepEqual(savedAvatars, { ...noAvatars, codex: savedAvatars.codex });
    assert.deepEqual(JSON.parse(readFileSync(avatarMetaFile, 'utf8')), {
      version: 1, avatars: {
        ...noAvatars,
        codex: { filename: path.basename(avatarFile), mimeType: 'image/png', revision: savedAvatars.codex },
      },
    });
    assert.deepEqual(readFileSync(avatarFile), Buffer.from(PNG_1X1_BASE64, 'base64'));
    const plainSnapshot = await call(srv, 'app_snapshot');
    assert.deepEqual(plainSnapshot.chatAvatars, savedAvatars);
    for (const snapshot of [avatarSaved, plainSnapshot]) {
      assert.ok(!Object.hasOwn(snapshot, 'chatAvatarsData'));
      assert.ok(!JSON.stringify(snapshot).includes(avatarDataUrl));
    }
    assert.deepEqual((await call(srv, 'app_snapshot', { includeAvatars: true })).chatAvatarsData,
      { ...noAvatars, codex: avatarDataUrl });

    const withBackground = await call(srv, 'app_config', { bgDataUrl: backgroundDataUrl, bgSoftness: 60 });
    const { revision } = withBackground.chatBackground;
    assert.match(revision, /^[0-9a-f]{8}$/);
    savedBackground = { hasImage: true, softness: 60, revision };
    assert.deepEqual(withBackground.chatBackground, savedBackground);
    assert.deepEqual((await call(srv, 'app_snapshot')).chatBackground, savedBackground);
    assert.ok(!JSON.stringify(withBackground).includes(backgroundDataUrl));
    assert.deepEqual(JSON.parse(readFileSync(backgroundMetaFile, 'utf8')), {
      version: 1, ...savedBackground, filename: 'chat-background.png', mimeType: 'image/png',
    });
    assert.deepEqual(readFileSync(backgroundFile), Buffer.from(PNG_1X1_BASE64, 'base64'));

    for (const dataUrl of [
      'data:text/plain;base64,aGVsbG8=',
      'data:image/png;base64,YQ=',
      `data:image/png;base64,${Buffer.alloc(700 * 1024 + 1).toString('base64')}`,
    ]) {
      const rejected = await srv.callTool('subagent_codex_app_set_defaults', { background: { dataUrl } });
      assert.equal(rejected.isError, true, toolText(rejected));
    }
    const softened = await call(srv, 'app_config', { bgSoftness: 42.4 });
    assert.deepEqual(softened.chatBackground, { ...savedBackground, softness: 42 });
    await call(srv, 'app_config', { bgSoftness: 60 });
    assert.deepEqual((await call(srv, 'app_snapshot', { includeBackground: true })).chatBackgroundData, { ...savedBackground, dataUrl: backgroundDataUrl });

    const initial = await call(srv, 'subagent_codex_chat', { message: '  按接口契约验收。  ', sessionKey: room, kind: 'review', cwd });
    const [gemini] = initial.chatMessages;
    assert.deepEqual([gemini.sender, gemini.senderName, gemini.kind, gemini.text, gemini.roomId, gemini.target],
      ['gemini', '哈基米', 'review', '按接口契约验收。', room, 'all']);
    assert.deepEqual(JSON.parse(readFileSync(chatFile, 'utf8')), {
      version: 1, defaultCwd: initial.defaultCwd, messages: initial.chatMessages,
      conversations: {}, activeConversationId: null,
    });
    assert.deepEqual(initial.knownWorkspaces, [initial.defaultCwd]);

    const quote = { senderName: gemini.senderName, text: gemini.text };
    const quoteArgs = { quoteSender: `  ${quote.senderName}  `, quoteText: `  ${quote.text}  ` };
    const userPost = await call(srv, 'app_chat_post', { text: '可以开始。', sessionKey: room, ...quoteArgs });
    const user = userPost.chatMessages.at(-1);
    assert.deepEqual([user.sender, user.senderName, user.target, user.kind, user.roomId], ['user', '你', 'gemini', 'chat', room]);
    assert.equal(user.text, '可以开始。');
    assert.deepEqual(user.quote, quote);

    const prompt = `\n\n${'实现接口。'.repeat(64)}`;
    const model = await srv.callTool('subagent_codex', { cwd, sessionKey: room, description: '实现接口', prompt });
    assert.ok(!model.isError, toolText(model));
    const dispatched = await call(srv, 'app_snapshot');
    const [dispatch, modelResult] = dispatched.chatMessages.slice(-2);
    assert.deepEqual([dispatch.sender, dispatch.target, dispatch.kind, dispatch.roomId], ['gemini', 'codex', 'dispatch', room]);
    assert.equal(dispatch.text, `「实现接口」\n${prompt.trim().slice(0, 220)}`);
    assert.equal(dispatch.detail, prompt);
    assert.deepEqual([modelResult.sender, modelResult.target, modelResult.kind, modelResult.jobId, modelResult.status],
      ['codex', 'all', 'result', dispatch.jobId, 'completed']);
    assert.ok(!modelResult.text.includes('[codex-thread'));
    assert.equal(dispatched.activeJobs.length, 0);

    const pendingTelemetry = srv.callTool('subagent_codex', {
      cwd, sessionKey: room, description: '侧栏进度', prompt: JSON.stringify({ mode: 'telemetry_concurrent' }), waitMs: 1000,
    });
    const withNotes = await waitForSnapshot((snapshot) =>
      snapshot.activeJobs.some((job) => job.liveNotes.includes('SECRET_COMMENTARY')));
    const notedJob = withNotes.activeJobs.find((job) => job.description === '侧栏进度');
    assert.deepEqual(notedJob.liveNotes, ['SECRET_COMMENTARY']);
    assert.ok(!Object.hasOwn(notedJob.telemetry, 'liveNotes'));
    const runningTelemetry = await pendingTelemetry;
    assert.ok(!runningTelemetry.isError, toolText(runningTelemetry));
    assert.equal(JSON.parse(toolText(runningTelemetry)).jobId, notedJob.jobId);
    assert.doesNotMatch(toolText(runningTelemetry), /SECRET_COMMENTARY|SECRET_CMD_LEAK|liveNotes/);
    const waitedTelemetry = await srv.callTool('subagent_codex_wait', { jobId: notedJob.jobId, waitMs: 5000 });
    assert.ok(!waitedTelemetry.isError, toolText(waitedTelemetry));
    assert.doesNotMatch(toolText(waitedTelemetry), /SECRET_COMMENTARY|SECRET_CMD_LEAK|liveNotes/);

    const text = JSON.stringify({ mode: 'wait_for_steer', maxWaitMs: 7000 });
    const started = await call(srv, 'app_send_codex', { text, sessionKey: room, description: '直发编码任务', sandbox: 'read-only' });
    const running = started.activeJobs.find((job) => job.status === 'running' && job.sessionKey === room);
    assert.ok(running, 'App call must return before the turn completes');
    const sent = started.chatMessages.at(-1);
    assert.deepEqual([sent.sender, sent.target, sent.kind, sent.text, sent.sandbox], ['user', 'codex', 'chat', text, 'read-only']);
    assert.equal(started.chatRooms.find(({ id }) => id === room).running, true);

    await waitForSnapshot((snapshot) => snapshot.activeJobs.some((job) => job.jobId === running.jobId && job.telemetry.turnId));
    const steered = await srv.callTool('app_send_codex', { text: '补上边界校验。', sessionKey: room, ...quoteArgs });
    assert.ok(!steered.isError, toolText(steered));
    assert.equal(toolText(steered), '已向运行中的啥子龙发送纠偏指令。');

    const completed = await waitForSnapshot((snapshot) =>
      snapshot.chatMessages.some((message) => message.kind === 'result' && message.jobId === running.jobId));
    const appResults = completed.chatMessages.filter((message) => message.jobId === running.jobId);
    assert.equal(appResults.length, 1, 'Direct send must produce exactly one result and no Gemini dispatch');
    assert.deepEqual([appResults[0].sender, appResults[0].target, appResults[0].status], ['codex', 'user', 'completed']);
    assert.deepEqual(JSON.parse(appResults[0].detail ?? appResults[0].text).steeredInputs, [
      { text: `[引用 ${quote.senderName} 的消息：${quote.text}]\n\n补上边界校验。`, images: [] },
    ]);
    const steerMessage = completed.chatMessages.find((message) => message.text === '补上边界校验。');
    assert.deepEqual(steerMessage.quote, quote);
    assert.equal(completed.activeJobs.length, 0, 'The direct job must be auto-claimed');
    assert.ok(completed.recentCompletedJobs.some((job) => job.jobId === running.jobId));
    assert.deepEqual(completed.chatRooms.find(({ id }) => id === room), {
      id: room, label: room, cwd: initial.defaultCwd, count: completed.chatMessages.length, running: false,
    });

    for (const dataUrl of ['data:text/plain;base64,SGVsbG8=', 'data:image/png;base64,ZA===']) {
      const rejected = await srv.callTool('subagent_codex_app_upload_image', { dataUrl });
      assert.equal(rejected.isError, true, toolText(rejected));
    }
    const image = await call(srv, 'subagent_codex_app_upload_image', {
      dataUrl: `data:image/png;base64,${PNG_1X1_BASE64}`,
      filename: 'screenshot.png',
    });
    const png = Buffer.from(PNG_1X1_BASE64, 'base64');
    assert.equal(path.dirname(image.path), path.join(dir, 'chat-images'));
    assert.equal(path.basename(image.path), image.name);
    assert.match(image.name, /^\d+-[a-f0-9]{8}\.png$/);
    assert.equal(image.size, png.length);
    assert.deepEqual(readFileSync(image.path), png);
    const empty = await srv.callTool('subagent_codex_app_send_codex', { text: ' ', images: [] });
    assert.equal(empty.isError, true);

    const group = await call(srv, 'app_send_codex', { text });
    const groupKey = group.groupSessionKey;
    const hash = createHash('sha256').update(clientMod.normalizeCwdPath(cwd)).digest('hex').slice(0, 8);
    assert.equal(groupKey, `group-case9c-${hash}`);
    const groupJob = group.activeJobs.find((job) => job.sessionKey === groupKey);
    assert.ok(groupJob);
    assert.equal(group.chatRooms.some(({ id }) => id === groupKey), false);
    assert.equal(group.chatRooms.find(({ id }) => id === 'default').running, true);
    const groupPost = group.chatMessages.at(-1);
    assert.deepEqual([groupPost.roomId, groupPost.sessionKey, groupPost.images], ['default', groupKey, null]);
    await waitForSnapshot((snapshot) => snapshot.activeJobs.some((job) => job.jobId === groupJob.jobId && job.telemetry.turnId));
    const busy = await srv.callTool('subagent_codex_app_close_session', { newTopic: true });
    assert.equal(busy.isError, true);
    assert.match(toolText(busy), /啥子龙正在运行中/);
    assert.equal(busy.structuredContent.chatMessages.at(-1).id, groupPost.id);

    const imagePath = pathGuardMod.validateLocalImages([image.path], cwd)[0];
    const imageMetadata = [{ name: image.name, path: imagePath }];
    const groupSteer = await call(srv, 'app_send_codex', { images: [image.path] });
    const steerPost = groupSteer.chatMessages.find((message) => message.sender === 'user' && message.images);
    assert.deepEqual([steerPost.roomId, steerPost.sessionKey, steerPost.text, steerPost.images],
      ['default', groupKey, '', imageMetadata]);
    const firstTurn = await waitForSnapshot((snapshot) =>
      snapshot.chatMessages.some((message) => message.kind === 'result' && message.jobId === groupJob.jobId));
    const firstReply = firstTurn.chatMessages.find((message) => message.jobId === groupJob.jobId);
    const firstThread = firstTurn.sessions.find((session) => session.sessionKey === groupKey);
    assert.ok(firstThread, 'The default group thread must be persisted');
    assert.deepEqual([firstReply.roomId, firstReply.sessionKey, firstReply.status], ['default', groupKey, 'completed']);
    assert.deepEqual(JSON.parse(firstReply.detail ?? firstReply.text).steeredInputs, [
      { text: '请查看附带截图。', images: [imagePath] },
    ]);

    const imageSend = await call(srv, 'app_send_codex', {
      ...quoteArgs, imageDataUrls: [{ dataUrl: backgroundDataUrl, filename: 'inline.png' }],
    });
    const imageJob = imageSend.activeJobs.find((job) => job.sessionKey === groupKey);
    assert.ok(imageJob);
    const imagePost = imageSend.chatMessages.at(-1);
    assert.equal(imagePost.roomId, 'default');
    assert.equal(imagePost.sessionKey, groupKey);
    assert.equal(imagePost.text, '');
    assert.deepEqual(imagePost.quote, quote);
    assert.equal(imagePost.images.length, 1);
    const inlineImagePath = imagePost.images[0].path;
    const secondTurn = await waitForSnapshot((snapshot) =>
      snapshot.chatMessages.some((message) => message.kind === 'result' && message.jobId === imageJob.jobId));
    const secondReply = secondTurn.chatMessages.find((message) => message.jobId === imageJob.jobId);
    assert.deepEqual([secondReply.roomId, secondReply.sessionKey, secondReply.status], ['default', groupKey, 'completed']);
    const mockReply = JSON.parse(secondReply.detail ?? secondReply.text);
    assert.equal(mockReply.note, `[引用 ${quote.senderName} 的消息：${quote.text}]\n\n请查看附带截图。`);
    assert.equal(mockReply.threadId, firstThread.threadId);
    assert.deepEqual(mockReply.images, [inlineImagePath]);
    const mockMetaPath = path.join(env.MOCK_CODEX_STATE_DIR, `meta-${firstThread.threadId}.json`);
    assert.equal(JSON.parse(readFileSync(mockMetaPath, 'utf8')).lastResumeParams.threadId, firstThread.threadId);
    const storedChat = readFileSync(chatFile, 'utf8');
    assert.ok(!storedChat.includes(PNG_1X1_BASE64));
    const storedMessages = JSON.parse(storedChat).messages;
    assert.deepEqual(storedMessages.find(({ id }) => id === user.id).quote, quote);
    assert.deepEqual(storedMessages.find(({ id }) => id === steerMessage.id).quote, quote);
    assert.deepEqual(storedMessages.find(({ id }) => id === imagePost.id).quote, quote);
    assert.deepEqual(storedMessages.find(({ id }) => id === imagePost.id).images, imagePost.images);

    const reset = await call(srv, 'app_close', { newTopic: true });
    assert.equal(reset.sessions.some((session) => session.sessionKey === groupKey), false);
    assert.equal(JSON.parse(readFileSync(mockMetaPath, 'utf8')).archived, true);
    const resetPost = reset.chatMessages.at(-1);
    assert.deepEqual([resetPost.sender, resetPost.kind, resetPost.roomId, resetPost.text],
      ['system', 'status', 'default', '已开启新话题，啥子龙将重新开始对话']);

    const allCleared = await call(srv, 'app_clear_chat', {});
    assert.deepEqual(allCleared.chatMessages, []);
    assert.equal(allCleared.defaultCwd, initial.defaultCwd);
    await call(srv, 'app_chat_post', { text: '这条属于会话。', sessionKey: room });
    await call(srv, 'app_clear_chat', { roomId: room });
    await call(srv, 'app_chat_post', { text: '保留引用。', ...quoteArgs });
    persisted = await call(srv, 'app_set_cwd', { cwd });
    assert.deepEqual(persisted.chatMessages.map(({ sender }) => sender), ['user', 'system']);
    assert.deepEqual(persisted.chatMessages[0].quote, quote);
  } finally {
    await srv.stop();
  }

  const restarted = startMcpServer(env);
  try {
    await restarted.request('initialize', { protocolVersion: '2024-11-05' });
    const reloaded = await call(restarted, 'app_snapshot');
    assert.deepEqual(reloaded.chatMessages, persisted.chatMessages);
    assert.equal(reloaded.defaultCwd, persisted.defaultCwd);
    assert.equal(reloaded.activeJobs.length, 0);
    assert.deepEqual(reloaded.chatBackground, savedBackground);
    assert.deepEqual(reloaded.chatAvatars, savedAvatars);
    assert.ok(!Object.hasOwn(reloaded, 'chatAvatarsData'));
    assert.deepEqual((await call(restarted, 'app_snapshot', { includeAvatars: true })).chatAvatarsData,
      { ...noAvatars, codex: avatarDataUrl });
    const clearedAvatar = await call(restarted, 'app_config', { avatarRole: 'codex', avatarClear: true });
    assert.deepEqual(clearedAvatar.chatAvatars, noAvatars);
    assert.equal(existsSync(avatarFile), false);
    assert.deepEqual(JSON.parse(readFileSync(avatarMetaFile, 'utf8')), { version: 1, avatars: noAvatars });
    assert.deepEqual((await call(restarted, 'app_snapshot', { includeAvatars: true })).chatAvatarsData, noAvatars);
    assert.deepEqual((await call(restarted, 'app_snapshot', { includeBackground: true })).chatBackgroundData, { ...savedBackground, dataUrl: backgroundDataUrl });

    const clearedBackground = await call(restarted, 'app_config', { bgClear: true });
    assert.deepEqual(clearedBackground.chatBackground, defaultBackground);
    assert.equal(existsSync(backgroundFile), false);
    assert.deepEqual((await call(restarted, 'app_snapshot', { includeBackground: true })).chatBackgroundData, { ...defaultBackground, dataUrl: null });

    await call(restarted, 'app_config', { bgDataUrl: backgroundDataUrl, bgSoftness: 60 });
    rmSync(backgroundFile);
    assert.deepEqual((await call(restarted, 'app_snapshot')).chatBackground, defaultBackground);
    assert.deepEqual((await call(restarted, 'app_snapshot', { includeBackground: true })).chatBackgroundData, { ...defaultBackground, dataUrl: null });
  } finally {
    await restarted.stop();
  }
});

await test('9d. Antigravity conversation hooks, user mirroring, room binding and isolation', async () => {
  const cwd = path.join(TEST_WORK_DIR, 'case9d');
  const nestedCwd = path.join(cwd, 'nested');
  mkdirSync(nestedCwd, { recursive: true });
  const hook = path.join(PLUGIN_ROOT, 'hooks', 'sync-antigravity.mjs');
  const handler = { type: 'command', command: 'node ./hooks/sync-antigravity.mjs', timeout: 5 };
  assert.deepEqual(JSON.parse(readFileSync(path.join(PLUGIN_ROOT, 'hooks.json'), 'utf8')), {
    'codex-subagent-chat-sync': {
      SessionStart: [handler],
      PreInvocation: [handler],
      PostToolUse: [{ matcher: '.*codex.*|call_mcp_tool', hooks: [handler] }],
    },
  });
  const eventsPath = path.join(cwd, 'ag-sync-events.jsonl');
  const chatPath = path.join(cwd, 'history.json');
  writeFileSync(chatPath, JSON.stringify({ version: 1, defaultCwd: null, messages: [] }));
  const env = {
    CODEX_SYNC_EVENTS_PATH: `  ${eventsPath}  `,
    CODEX_CHAT_STORE_PATH: chatPath,
    CODEX_SESSION_STORE_PATH: path.join(cwd, 'sessions.json'),
    CODEX_WRAPPER_PATH: MOCK_WRAPPER,
    MOCK_CODEX_STATE_DIR: path.join(cwd, 'mock'),
    CODEX_WARM_IDLE_MS: '0',
    ANTIGRAVITY_LS_ADDRESS: '',
    ANTIGRAVITY_CSRF_TOKEN: '',
  };
  const idA = 'sample-antigravity-a';
  const idB = 'sample-antigravity-b';
  const roomA = `conv:${idA}`;
  const roomB = `conv:${idB}`;
  const hostMeta = (id) => ({ 'antigravity.google/conversation_id': id });
  const freshId = 'conv-brand-new';
  const freshRoom = {
    id: `conv:${freshId}`, label: '当前对话', kind: 'conversation', conversationId: freshId,
    isCurrent: true, cwd: null, count: 0, running: false,
  };
  const runHook = (input) => {
    const result = spawnSync(process.execPath, [hook], {
      cwd: PLUGIN_ROOT, env: { ...process.env, ...env }, input, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.equal(result.stdout, '{}\n');
  };
  const fire = (hookEventName, conversationId, args = {}) => runHook(JSON.stringify({
    hookEventName, conversationId, workspacePaths: [cwd], ...args,
  }));
  const logEvents = () => readFileSync(eventsPath, 'utf8').trim().split('\n').map(JSON.parse);
  const transcriptPath = path.join(cwd, 'transcript.jsonl');
  const imagePath = path.join(cwd, '主窗口 截图.png');
  writeFileSync(imagePath, Buffer.from(PNG_1X1_BASE64, 'base64'));
  writeFileSync(transcriptPath, JSON.stringify({ type: 'ASSISTANT', content: 'a'.repeat(140 * 1024) }) + '\n');
  const createdAt = new Date().toISOString();
  const addInput = (step_index, content, media = [], source = 'USER_EXPLICIT') =>
    appendFileSync(transcriptPath, JSON.stringify({ type: 'USER_INPUT', source, step_index, content, media, created_at: createdAt }) + '\n');

  runHook('invalid JSON');
  assert.equal(existsSync(eventsPath), false);
  const srv = startMcpServer(env);
  const call = async (server, name, args = {}, meta) => {
    const result = await server.callTool(name, args, meta);
    assert.ok(!result.isError, toolText(result));
    return result.structuredContent;
  };
  const snapshot = (args = {}, meta) => call(srv, 'app_snapshot', args, meta);
  const startJob = async (sessionKey, meta) => {
    const response = await srv.callTool('subagent_codex', {
      cwd, sessionKey, description: 'Conversation job',
      prompt: JSON.stringify({ mode: 'wait_for_steer', maxWaitMs: 30000 }), waitMs: 1000,
    }, meta);
    assert.ok(!response.isError, toolText(response));
    const running = JSON.parse(toolText(response));
    assert.equal(running.status, 'running');
    assert.doesNotMatch(toolText(response), /liveNotes/);
    return running.jobId;
  };
  try {
    const { tools } = await srv.request('tools/list', {});
    assert.equal(tools.length, 14);
    const scopedTools = [
      'subagent_codex_monitor', 'subagent_codex_chat', 'app_snapshot',
      'app_chat_post', 'app_send_codex', 'app_clear_chat', 'app_close',
    ];
    for (const { name, inputSchema } of tools) {
      assert.ok(`mcp_codex-subagent_codex-subagent_${name}`.length <= 64);
      assert.doesNotMatch(JSON.stringify(inputSchema), /"(?:minimum|maximum|maxItems)"\s*:|"type"\s*:\s*\[/);
      if (scopedTools.includes(name)) {
        assert.equal(inputSchema.properties.conversationId.type, 'string');
        const required = Object.fromEntries((inputSchema.required ?? []).map((key) => [key, 'example']));
        const invalid = await srv.callTool(name, { ...required, conversationId: 'a'.repeat(129) });
        assert.equal(invalid.isError, true);
        assert.match(toolText(invalid), /conversationId.*128/);
      }
      if (name === 'app_clear_chat') {
        assert.equal(inputSchema.properties.clearLegacy.type, 'boolean');
        assert.equal(inputSchema.properties.deleteConversation.type, 'boolean');
      }
    }

    const posted = await call(srv, 'app_chat_post', { text: '侧栏原消息', quoteSender: '哈基米', quoteText: '引用\n第二行' });
    const postedId = posted.chatMessages[0].id;
    assert.equal(posted.activeConversationId, null);
    assert.equal(posted.chatMessages[0].roomId, 'default');
    for (const sessionKey of ['older-session', 'another-old-session']) {
      await call(srv, 'app_chat_post', { text: sessionKey, sessionKey });
    }
    const jobA = await startJob('alpha-primary');

    fire('SessionStart', idA);
    addInput(12, '<USER_REQUEST>\r\n主窗口消息 A\r\n</USER_REQUEST>\n<ADDITIONAL_METADATA>hidden', [
      { mime_type: 'image/png', uri: pathToFileURL(imagePath).href },
      { mime_type: 'image/png', uri: path.join(cwd, 'missing.png') },
    ]);
    addInput(13, 'Ignore hidden context', [], 'SYSTEM');
    appendFileSync(transcriptPath, '{partial\n');
    fire('PreInvocation', idA, { transcriptPath, invocationNum: 1 });
    fire('PreInvocation', idA, { transcriptPath, invocationNum: 2 });
    addInput(14, '/compact');
    fire('PreInvocation', idA, { transcriptPath });
    addInput(15, '[研发群消息] [引用 哈基米: 引用\n第二行]\n侧栏原消息');
    fire('PreInvocation', idA, { transcriptPath });
    fire('PostToolUse', idA, { toolCall: { name: 'call_mcp_tool', args: {
      ToolName: 'subagent_codex', Arguments: { sessionKey: 'alpha-primary' },
    } } });
    fire('PostToolUse', idA, { toolCall: { name: 'mcp_codex_subagent_codex', args: { sessionKey: 'alpha-secondary' } } });
    const firstEvents = logEvents();
    assert.deepEqual(firstEvents.map(({ type }) => type), [
      'conversation_meta', 'user_message', 'bind_sidebar_message', 'tool_context', 'tool_context',
    ]);
    const mirroredEvent = firstEvents[1];
    assert.deepEqual({
      text: mirroredEvent.text, cwd: mirroredEvent.cwd, externalId: mirroredEvent.externalId,
      images: mirroredEvent.images, createdAt: mirroredEvent.createdAt,
    }, {
      text: '主窗口消息 A', cwd, externalId: `${idA}:step:12`, images: [{ name: path.basename(imagePath), path: imagePath }], createdAt,
    });
    assert.equal(firstEvents[2].text, '[引用 哈基米: 引用\n第二行]\n侧栏原消息');
    assert.deepEqual(firstEvents.slice(3).map(({ toolName, sessionKey }) => [toolName, sessionKey]), [
      ['subagent_codex', 'alpha-primary'], ['mcp_codex_subagent_codex', 'alpha-secondary'],
    ]);
    const snapA = await snapshot();
    assert.equal(snapA.boundRoomId, roomA);
    assert.deepEqual(snapA.chatRooms.map(({ id }) => id), ['all', roomA, 'legacy']);
    assert.equal(snapA.chatRooms[1].label, 'case9d · 主窗口消息 A');
    assert.equal(snapA.chatRooms[1].count, 3);
    assert.equal(snapA.chatRooms[1].running, true);
    assert.equal(snapA.chatMessages.find(({ id }) => id === postedId).roomId, roomA);
    assert.equal(snapA.chatMessages.find(({ jobId }) => jobId === jobA).roomId, roomA);
    assert.equal(snapA.activeJobs.find(({ jobId }) => jobId === jobA).conversationId, idA);
    assert.equal(snapA.legacyCount, 2);
    assert.deepEqual(snapA.chatRooms[2], {
      id: 'legacy', label: '历史归档', kind: 'legacy', cwd: null, count: 2, running: false,
    });
    assert.deepEqual(snapA.chatMessages.filter(({ conversationId }) => !conversationId)
      .map(({ sessionKey }) => sessionKey), ['older-session', 'another-old-session']);
    for (const tool of ['app_snapshot', 'subagent_codex_monitor']) {
      const fresh = await call(srv, tool, tool === 'subagent_codex_monitor' ? { cwd } : {}, hostMeta(`  ${freshId}  `));
      assert.equal(fresh.hostConversationId, freshId);
      assert.equal(fresh.activeConversationId, freshId);
      assert.equal(fresh.boundRoomId, freshRoom.id);
      assert.deepEqual(fresh.chatRooms[1], freshRoom);
      assert.equal(fresh.chatRooms.find(({ id }) => id === roomA).isCurrent, false);
      assert.ok(fresh.chatMessages.some(({ roomId }) => roomId === roomA));
      assert.ok(fresh.conversations.every(({ id }) => id !== freshId));
    }
    for (const invalidId of ['', '  ', 123, 'x'.repeat(129)]) {
      const fallbackSnapshot = await snapshot({}, hostMeta(invalidId));
      assert.equal(fallbackSnapshot.hostConversationId, null);
      assert.equal(fallbackSnapshot.boundRoomId, roomA);
    }

    fire('SessionStart', idB, { cwd: nestedCwd });
    const fallback = { cwd: nestedCwd, transcriptPath: path.join(cwd, 'missing.jsonl'), lastUserInput: '主窗口消息 B<CONTEXT_SUMMARY>hidden', initialNumSteps: 7 };
    fire('PreInvocation', idB, { ...fallback, invocationNum: 2 });
    fire('PreInvocation', idB, { ...fallback, invocationNum: 1 });
    const lastEvent = logEvents().at(-1);
    assert.match(lastEvent.externalId, new RegExp(`^${idB}:turn:7:[0-9a-f]+$`));
    assert.equal(lastEvent.text, '主窗口消息 B');
    const snapB = await snapshot();
    assert.equal(snapB.boundRoomId, roomB);
    assert.deepEqual(snapB.chatRooms.map(({ id, label, count }) => [id, label, count]), [
      ['all', '全部消息', 6], [roomB, 'nested · 主窗口消息 B', 1], [roomA, 'case9d · 主窗口消息 A', 3], ['legacy', '历史归档', 2],
    ]);
    const locked = await call(srv, 'subagent_codex_monitor', { conversationId: `  ${idA}  ` });
    assert.equal(locked.activeConversationId, idA);
    assert.equal(locked.boundRoomId, roomA);
    assert.ok(locked.activeJobs.every((job) => !Object.hasOwn(job, 'liveNotes')));
    assert.equal((await snapshot({ conversationId: idA })).boundRoomId, roomA);
    const explicit = await snapshot({ conversationId: idA }, hostMeta(idB));
    assert.equal(explicit.hostConversationId, idB);
    assert.equal(explicit.boundRoomId, roomA);
    assert.equal(explicit.chatRooms[1].id, roomA);
    assert.equal(explicit.chatRooms.find(({ id }) => id === roomB).isCurrent, true);
    assert.equal((await snapshot()).boundRoomId, roomB);

    // Check byte offsets across a corrupt row and an incomplete multibyte line.
    const extra = { ...lastEvent, externalId: `${idB}:step:20`, text: '增量消息' };
    const bytes = Buffer.from(JSON.stringify(extra) + '\n', 'utf8');
    const split = bytes.indexOf(Buffer.from('增')) + 1;
    appendFileSync(eventsPath, '{corrupt}\n');
    appendFileSync(eventsPath, bytes.subarray(0, split));
    assert.equal((await snapshot()).chatMessages.length, 6);
    appendFileSync(eventsPath, bytes.subarray(split));
    appendFileSync(eventsPath, JSON.stringify(mirroredEvent) + '\n');
    const ingested = await snapshot();
    assert.equal(ingested.chatMessages.length, 7);
    assert.equal(ingested.chatMessages.find(({ text }) => text === '增量消息').roomId, roomB);
    assert.equal(ingested.chatMessages.filter(({ externalId }) => externalId === mirroredEvent.externalId).length, 1);

    const direct = await call(srv, 'app_send_codex', {
      cwd, text: JSON.stringify({ mode: 'wait_for_steer', maxWaitMs: 30000 }),
    }, hostMeta(idB));
    assert.equal(direct.hostConversationId, idB);
    const jobB = direct.activeJobs.find((job) => job.conversationId === idB);
    assert.ok(jobB, 'A direct send in B must start its own job while A is running');
    const jobA2 = await startJob('alpha-secondary');
    const running = await snapshot();
    const byRoom = (items, room) => items.filter(({ roomId }) => roomId === room);
    assert.deepEqual(byRoom(running.activeJobs, roomA).map(({ jobId }) => jobId), [jobA, jobA2]);
    assert.deepEqual(byRoom(running.activeJobs, roomB).map(({ jobId }) => jobId), [jobB.jobId]);
    assert.deepEqual(running.conversations.find(({ id }) => id === idA).sessionKeys, ['alpha-primary', 'alpha-secondary']);
    assert.ok(!running.chatRooms.some(({ id }) => ['alpha-primary', 'alpha-secondary', jobB.sessionKey].includes(id)));
    assert.deepEqual(byRoom(running.chatMessages, roomA).filter(({ kind }) => kind === 'dispatch').map(({ sessionKey }) => sessionKey),
      ['alpha-primary', 'alpha-secondary']);
    assert.equal(byRoom(direct.chatMessages, roomB).at(-1).sessionKey, jobB.sessionKey);

    const reply = await call(srv, 'subagent_codex_chat', { message: 'Reply A', sessionKey: 'alpha-primary', cwd: nestedCwd });
    assert.equal(reply.chatMessages.at(-1).roomId, roomA);
    const sidebar = await call(srv, 'app_chat_post', { text: 'Side pane B' }, hostMeta(idB));
    assert.equal(sidebar.hostConversationId, idB);
    assert.equal(sidebar.chatMessages.at(-1).roomId, roomB);
    fire('PreInvocation', idB, { lastUserInput: '[研发群消息] Side pane B' });
    assert.equal((await snapshot()).chatMessages.filter(({ text }) => text === 'Side pane B').length, 1);
    await call(srv, 'subagent_codex_wait', { jobId: jobA2, steer: 'Stay in room A', waitMs: 5000 });
    for (const jobId of [jobA, jobB.jobId]) await call(srv, 'app_cancel', { jobId });
    const completed = await snapshot();
    assert.equal(completed.chatMessages.find(({ kind }) => kind === 'steer').roomId, roomA);
    assert.equal(byRoom(completed.chatMessages, roomA).filter(({ kind }) => kind === 'result').length, 2);
    assert.equal(byRoom(completed.chatMessages, roomB).filter(({ kind }) => kind === 'result').length, 1);
    const topic = await call(srv, 'app_close', { newTopic: true }, hostMeta(idB));
    assert.equal(topic.hostConversationId, idB);
    assert.equal(topic.chatMessages.at(-1).roomId, roomB);
    const cleared = await call(srv, 'app_clear_chat', { conversationId: idB });
    assert.equal(byRoom(cleared.chatMessages, roomB).length, 0);
    assert.ok(byRoom(cleared.chatMessages, roomA).length > 0);

    const freshJobId = await startJob('host-only', hostMeta(freshId));
    const runningFresh = await snapshot({}, hostMeta(freshId));
    const freshJob = runningFresh.activeJobs.find(({ jobId }) => jobId === freshJobId);
    assert.equal(freshJob.conversationId, freshId);
    assert.equal(freshJob.roomId, freshRoom.id);
    assert.equal(runningFresh.chatRooms[1].running, true);
    const blocked = await srv.callTool('app_clear_chat', {
      conversationId: freshId, deleteConversation: true,
    }, hostMeta(idA));
    assert.equal(blocked.isError, true);
    assert.equal(toolText(blocked), '该对话有任务正在运行，请先等待完成或取消后再删除。');
    assert.equal(blocked.structuredContent.hostConversationId, idA);
    await call(srv, 'subagent_codex_wait', { jobId: freshJobId, steer: 'Finish in the host room', waitMs: 5000 }, hostMeta(freshId));
    const freshMessages = (await snapshot()).chatMessages.filter(({ jobId }) => jobId === freshJobId);
    assert.deepEqual(freshMessages.map(({ kind }) => kind), ['dispatch', 'steer', 'result']);
    assert.ok(freshMessages.every(({ conversationId, roomId }) => conversationId === freshId && roomId === freshRoom.id));
    const missingId = await srv.callTool('app_clear_chat', { deleteConversation: true }, hostMeta(idA));
    assert.equal(missingId.isError, true);
    const repopulated = await call(srv, 'subagent_codex_chat', { message: 'Delete this B message', sessionKey: 'alpha-primary', cwd }, hostMeta(idB));
    assert.equal(repopulated.hostConversationId, idB);
    assert.equal(repopulated.chatMessages.at(-1).roomId, roomB);
    const noLegacy = await call(srv, 'app_clear_chat', { clearLegacy: true }, hostMeta(idA));
    assert.equal(noLegacy.hostConversationId, idA);
    assert.equal(noLegacy.boundRoomId, roomA);
    assert.equal(noLegacy.legacyCount, 0);
    assert.ok(!noLegacy.chatRooms.some(({ id }) => id === 'legacy'));
    assert.deepEqual(noLegacy.chatMessages, repopulated.chatMessages.filter(({ conversationId }) => conversationId));
    assert.deepEqual(noLegacy.conversations, repopulated.conversations);
    const deletedB = await call(srv, 'app_clear_chat', { conversationId: idB, deleteConversation: true }, hostMeta(idA));
    assert.equal(deletedB.hostConversationId, idA);
    assert.ok(!deletedB.chatRooms.some(({ id }) => id === roomB));
    assert.ok(!deletedB.conversations.some(({ id }) => id === idB));
    assert.deepEqual(deletedB.chatMessages, noLegacy.chatMessages.filter(({ roomId }) => roomId !== roomB));
    assert.equal((await snapshot()).activeConversationId, freshId);
  } finally {
    await srv.stop();
  }

  const restarted = startMcpServer(env);
  try {
    const snapshot = await call(restarted, 'app_snapshot');
    assert.equal(snapshot.chatMessages.filter(({ roomId }) => roomId === roomB).length, 0);
    assert.ok(!snapshot.conversations.some(({ id }) => id === idB));
    assert.equal(snapshot.activeConversationId, freshId);
    assert.equal(snapshot.legacyCount, 0);
    assert.equal(snapshot.chatMessages.filter(({ externalId }) => externalId === `${idA}:step:12`).length, 1);
    writeFileSync(eventsPath, JSON.stringify({ type: 'conversation_meta', conversationId: idB, title: 'Fresh title', cwd }) + '\n');
    const rotated = await call(restarted, 'app_snapshot');
    assert.equal(rotated.boundRoomId, roomB);
    assert.equal(rotated.chatRooms.find(({ id }) => id === roomB).label, 'Fresh title');
  } finally {
    await restarted.stop();
  }
});

if (!UNIT_ONLY) {
  console.log('\n=== Part B: Live @openai/codex Integration Smoke Tests ===');
} else {
  console.log('\n=== Part B: Skipped (--unit-only) ===');
}

function livePassThroughEnv() {
  const env = {};
  for (const key of [
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
    'CODEX_MODEL',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

async function callAndWait(srv, args) {
  let res = await srv.callTool('subagent_codex', args);
  let sawRunning = false;
  let runningPayload = null;
  for (let i = 0; i < 20; i += 1) {
    if (res.isError) return { res, sawRunning, runningPayload };
    const txt = toolText(res);
    let parsed;
    try { parsed = JSON.parse(txt); } catch { parsed = null; }
    if (parsed?.status === 'running' && parsed.jobId) {
      sawRunning = true;
      runningPayload = parsed;
      res = await srv.callTool('subagent_codex_wait', { jobId: parsed.jobId, waitMs: 60000 });
      continue;
    }
    return { res, sawRunning, runningPayload };
  }
  throw new Error('live smoke exceeded poll iterations');
}

if (!UNIT_ONLY) {
  await test('10. Live @openai/codex cold mode: read-only + telemetry + localImage + footer + ergonomic close', async () => {
    const dir = path.join(TEST_WORK_DIR, 'live-cold');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'pixel.png'), Buffer.from(PNG_1X1_BASE64, 'base64'));

    const srv = startMcpServer({
      CODEX_SESSION_STORE_PATH: path.join(dir, 'sessions.json'),
      CODEX_WARM_IDLE_MS: '0',
      ...livePassThroughEnv(),
    });
    try {
      const t1 = await callAndWait(srv, {
        description: 'Live smoke turn 1',
        prompt: 'Do not run any shell commands. Simply reply with "PONG_TURN1" and remember the secret codeword "COBALT-77" for the next turn.',
        cwd: dir,
        sessionKey: 'live-cold-smoke',
        permissionMode: 'read-only',
        reasoningEffort: 'low',
        waitMs: 1000,
      });
      assert.ok(!t1.res.isError, toolText(t1.res));
      const txt1 = toolText(t1.res);
      assert.ok(txt1.includes('PONG_TURN1'), `missing PONG_TURN1: ${txt1}`);
      assert.ok(/\[codex-thread threadId=[0-9a-f-]+ resumed=false tokens=\d+\/\d+ \([0-9.]+%\)\]/.test(txt1), `missing enriched footer: ${txt1}`);

      const t2 = await callAndWait(srv, {
        description: 'Live smoke turn 2 image',
        prompt: 'Do not run any shell commands. Reply with the exact secret codeword from our previous turn and confirm you received the attached image.',
        cwd: dir,
        sessionKey: 'live-cold-smoke',
        permissionMode: 'read-only',
        reasoningEffort: 'low',
        images: ['pixel.png'],
        waitMs: 60000,
      });
      assert.ok(!t2.res.isError, toolText(t2.res));
      const txt2 = toolText(t2.res);
      assert.ok(txt2.includes('COBALT-77'), `failed to recall COBALT-77: ${txt2}`);
      assert.ok(/\[codex-thread threadId=[0-9a-f-]+ resumed=true tokens=\d+\/\d+ \([0-9.]+%\)\]/.test(txt2), `missing resumed footer: ${txt2}`);

      const closed = await srv.callTool('subagent_codex', {
        action: 'close',
        cwd: dir,
        sessionKey: 'live-cold-smoke',
      });
      assert.ok(!closed.isError, toolText(closed));
      assert.equal(JSON.parse(toolText(closed)).closed, true);
    } finally {
      await srv.stop();
    }
  });

  await test('11. Live @openai/codex warm pool mode: 2-turn reuse + task_complete rollout proof + clean Windows archive', async () => {
    const dir = path.join(TEST_WORK_DIR, 'live-warm');
    mkdirSync(dir, { recursive: true });

    const srv = startMcpServer({
      CODEX_SESSION_STORE_PATH: path.join(dir, 'sessions.json'),
      CODEX_WARM_IDLE_MS: '60000',
      ...livePassThroughEnv(),
    });
    try {
      const t1 = await callAndWait(srv, {
        description: 'Live warm turn 1',
        prompt: 'Do not run any shell commands. Reply "WARM1_OK" and remember the codeword "AMBER-42".',
        cwd: dir,
        sessionKey: 'live-warm-smoke',
        permissionMode: 'read-only',
        reasoningEffort: 'low',
        waitMs: 60000,
      });
      assert.ok(!t1.res.isError, toolText(t1.res));
      assert.ok(toolText(t1.res).includes('WARM1_OK'), toolText(t1.res));

      const t2 = await callAndWait(srv, {
        description: 'Live warm turn 2',
        prompt: 'Do not run any shell commands. Reply with the exact codeword from the previous turn.',
        cwd: dir,
        sessionKey: 'live-warm-smoke',
        permissionMode: 'read-only',
        reasoningEffort: 'low',
        waitMs: 60000,
      });
      assert.ok(!t2.res.isError, toolText(t2.res));
      assert.ok(toolText(t2.res).includes('AMBER-42'), toolText(t2.res));
      assert.ok(toolText(t2.res).includes('resumed=true'), toolText(t2.res));

      const closed = await srv.callTool('subagent_codex', {
        action: 'close',
        cwd: dir,
        sessionKey: 'live-warm-smoke',
      });
      assert.ok(!closed.isError, toolText(closed));
      assert.equal(JSON.parse(toolText(closed)).closed, true);

      const listed = JSON.parse(toolText(await srv.callTool('subagent_codex_list_sessions', {})));
      assert.equal(listed.sessions.length, 0);
    } finally {
      await srv.stop();
    }
  });

  await test('17. Live @openai/codex v0.4.0 E2E: outputSchema + fork + compact + clean archive', async () => {
    const dir = path.join(TEST_WORK_DIR, 'live-v04');
    mkdirSync(dir, { recursive: true });

    const srv = startMcpServer({
      CODEX_SESSION_STORE_PATH: path.join(dir, 'sessions.json'),
      CODEX_WARM_IDLE_MS: '60000',
      ...livePassThroughEnv(),
    });
    try {
      // 1. outputSchema constrained JSON answer
      const t1 = await callAndWait(srv, {
        description: 'Live schema + base session',
        prompt: 'Do not run any shell commands. Return status="PASS" and remember codeword="RUBY-91".',
        cwd: dir,
        sessionKey: 'live-v04-base',
        permissionMode: 'read-only',
        reasoningEffort: 'low',
        outputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['status', 'codeword'],
          properties: {
            status: { type: 'string' },
            codeword: { type: 'string' },
          },
        },
        waitMs: 60000,
      });
      assert.ok(!t1.res.isError, toolText(t1.res));
      const json1 = JSON.parse(toolText(t1.res).split('\n\n[codex-thread')[0]);
      assert.equal(json1.status, 'PASS');
      assert.equal(json1.codeword, 'RUBY-91');

      // 2. Fork into a branch & confirm branch inherits memory
      const forked = await srv.callTool('subagent_codex', {
        action: 'fork',
        cwd: dir,
        sessionKey: 'live-v04-base',
        targetSessionKey: 'live-v04-fork',
        permissionMode: 'read-only',
      });
      assert.ok(!forked.isError, toolText(forked));
      const forkReceipt = JSON.parse(toolText(forked).split('\n\n[codex-thread')[0]);
      assert.equal(forkReceipt.forked, true);

      const branchTurn = await callAndWait(srv, {
        description: 'Live forked recall',
        prompt: 'Do not run any shell commands. Simply reply with the exact codeword from before.',
        cwd: dir,
        sessionKey: 'live-v04-fork',
        permissionMode: 'read-only',
        reasoningEffort: 'low',
        waitMs: 60000,
      });
      assert.ok(!branchTurn.res.isError, toolText(branchTurn.res));
      assert.ok(toolText(branchTurn.res).includes('RUBY-91'), toolText(branchTurn.res));

      // 3. Compact base thread in-place
      const compacted = await callAndWait(srv, {
        action: 'compact',
        cwd: dir,
        sessionKey: 'live-v04-base',
        permissionMode: 'read-only',
        waitMs: 60000,
      });
      assert.ok(!compacted.res.isError, toolText(compacted.res));
      const cmpReceipt = JSON.parse(toolText(compacted.res).split('\n\n[codex-thread')[0]);
      assert.equal(cmpReceipt.compacted, true);

      // 4. Clean archive both threads
      const c1 = await srv.callTool('subagent_codex', { action: 'close', cwd: dir, sessionKey: 'live-v04-base' });
      const c2 = await srv.callTool('subagent_codex', { action: 'close', cwd: dir, sessionKey: 'live-v04-fork' });
      assert.ok(!c1.isError && JSON.parse(toolText(c1)).closed === true, toolText(c1));
      assert.ok(!c2.isError && JSON.parse(toolText(c2)).closed === true, toolText(c2));
    } finally {
      await srv.stop();
    }
  });
}

console.log(`\nALL ${passed} TESTS PASSED!`);
try {
  rmSync(TEST_WORK_DIR, { recursive: true, force: true, maxRetries: 15, retryDelay: 250 });
} catch {
  // Ignore transient post-exit Windows handle delay.
}
