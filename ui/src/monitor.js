import {
  App,
  McpUiOpenLinkResultSchema,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps/app-with-deps';
import { escHtml as esc, renderMarkdown } from './markdown.js';
import { createInteractController } from './whip.js';

const POLL_INTERVAL_MS = 2000;
const MAX_PENDING_IMAGES = 4;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPE = /^image\/(?:png|jpe?g|webp|gif)$/;
const FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const EFFORT_LABELS = {
  low: '低 (low)', medium: '中 (medium)', high: '高 (high)',
  xhigh: '极高 (xhigh)', max: '最大 (max)', ultra: '极限 (ultra)',
};
const PHASE_LABELS = {
  executing: '执行命令中', editing: '正在写代码', toolCall: '调用工具中',
  thinking: '思考中', planning: '规划步骤中', searching: '检索信息中',
  compacting: '压缩上下文', steered: '已接收纠偏', compacted: '压缩完成', streaming: '整理输出',
};
const ACTIVITY_LABELS = {
  commandExecution: '命令执行', fileChange: '文件变更', mcpToolCall: '工具调用',
  reasoning: '推理', plan: '计划更新', webSearch: '检索', contextCompaction: '上下文压缩', steer: '中途纠偏',
};
const RESULT_LABELS = { completed: '已完成', failed: '执行失败', cancelled: '已取消' };
const AGENTS = { gemini: '哈基米', codex: '啥子龙' };
const AVATAR_NAMES = { user: '你', ...AGENTS };
const AVATAR_ROLES = Object.keys(AVATAR_NAMES);
const SLASH_COMMANDS = [
  { cmd: '/验收', desc: '让哈基米审查 diff 并测试验收', recipient: 'gemini', text: '请帮我审查当前工作区的 git diff 并跑测试验收，把结论发回研发群。' },
  { cmd: '/审查diff', desc: '让啥子龙只读审查未提交改动', recipient: 'codex', sandbox: 'read-only', text: '请只读审查当前工作区的 git diff，指出潜在 bug、边界遗漏和可简化之处，不要修改文件。' },
  { cmd: '/跑测试', desc: '让啥子龙运行项目构建与测试', recipient: 'codex', sandbox: 'workspace-write', text: '请运行当前项目的构建和测试命令，汇报完整结果。' },
  { cmd: '/总结改动', desc: '让啥子龙只读总结当前改动', recipient: 'codex', sandbox: 'read-only', text: '请简洁总结当前工作区里所有未提交改动的要点和影响范围。' },
  { cmd: '/新话题', desc: '重置啥子龙的群聊上下文记忆', action: 'new-topic' },
];
const LEADING_MENTION = /^@(哈基米|啥子龙)/;
const TIME_FORMAT = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const ICONS = {
  gemini: '<path fill="currentColor" d="M12 1l3.2 7.8L23 12l-7.8 3.2L12 23l-3.2-7.8L1 12l7.8-3.2Z"/>',
  codex: '<path d="m5 6 6 6-6 6m9 0h5"/>',
  folder: '<path d="M3 7V5h6l2 2h10v12H3z"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="m3 17 5-5 4 4 4-5 5 6"/>',
  whip: '<path d="m3 21 5-5m0 0 2-2c2.5-2.5-1-4.5 1.5-7s5.5 1 8-1.5L22 3m-2 7 2 1"/>',
};

function icon(name) {
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
}

const app = new App({ name: 'Codex 研发群', version: '0.5.0' }, {});
const state = {
  snapshot: {
    sessions: [], activeJobs: [], recentCompletedJobs: [], chatMessages: [],
    chatRooms: [{ id: 'all', label: '全部消息', count: 0 }],
    knownWorkspaces: [], defaultCwd: null, groupSessionKey: null, availableModels: [], legacyCount: 0,
    runtimeDefaults: { model: null, reasoningEffort: null },
    effectiveDefaults: { model: null, reasoningEffort: null },
    chatBackground: { hasImage: false, softness: 35, revision: null },
    chatAvatars: { user: null, gemini: null, codex: null },
    serverTime: null,
  },
  roomId: 'all',
  boundConversationId: null,
  userPinnedRoom: false,
  renderedRoomId: null,
  recipient: 'gemini',
  replyQuote: null,
  slashIndex: 0,
  slashDismissed: false,
  whipOverheated: false,
  pendingImages: [],
  readingImages: 0,
  connected: false,
  canSendMessage: false,
  pollInFlight: false,
  bgDataUrl: null,
  bgRevisionLoaded: null,
  bgFetchInFlight: false,
  bgSoftnessDraft: null,
  customAvatars: { user: null, gemini: null, codex: null },
  avatarRevisions: { user: null, gemini: null, codex: null },
  avatarPendingRole: null,
  avatarsFetchInFlight: false,
  openDetailIds: new Set(),
  actions: new Set(),
};
let pollTimer;
let bannerTimer;
let avatarClickTimer;
let nextImageId = 0;
let appliedBgDataUrl = null;

document.getElementById('app').innerHTML = `
  <div class="shell">
    <header class="topbar">
      <div class="brand">
        <h1>研发群 <span>(3)</span></h1>
        <span class="live-status" id="top-status"><span class="dot"></span><span id="top-status-text">空闲</span></span>
      </div>
      <div class="top-controls">
        <select id="room-select" aria-label="群聊房间"></select>
        <button id="workspace-toggle" class="workspace-button" type="button" aria-controls="workspace-drawer" aria-expanded="false">
          ${icon('folder')}<span id="workspace-label">设置工作区</span>
        </button>
      </div>
    </header>
    <section id="workspace-drawer" class="workspace-drawer" aria-label="工作区和持久会话" hidden>
      <div class="drawer-actions">
        <button id="new-topic-btn" type="button" data-lock="new-topic">新开话题</button>
        <button id="refresh-btn" type="button">刷新</button>
        <button id="clear-btn" type="button" data-lock="clear">清空群聊</button>
        <label class="toggle-label"><input id="auto-refresh-toggle" type="checkbox" checked />自动刷新</label>
        <label class="toggle-label"><input id="whip-sound-toggle" type="checkbox" checked />互动音效</label>
      </div>
      <form id="workspace-form" class="workspace-form">
        <label for="workspace-input">工作区目录</label>
        <div class="workspace-fields">
          <input id="workspace-input" type="text" placeholder="输入本地绝对路径" spellcheck="false" required />
          <select id="workspace-select" aria-label="最近的工作区"></select>
          <button type="submit" data-lock="cwd">设置</button>
        </div>
      </form>
      <section class="bg-controls" aria-labelledby="bg-controls-title">
        <div class="bg-actions">
          <h2 id="bg-controls-title">聊天背景</h2>
          <button id="bg-upload-btn" type="button" data-lock="bg">上传图片</button>
          <input id="bg-file-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden />
          <button id="bg-clear-btn" type="button" data-lock="bg" disabled>恢复默认</button>
        </div>
        <div id="bg-softness-row" class="bg-softness-row" hidden>
          <label for="bg-softness-range">背景柔化 <span id="bg-softness-val">35%</span></label>
          <input id="bg-softness-range" type="range" min="0" max="100" step="5" value="35" />
        </div>
      </section>
      <section class="avatar-controls" aria-labelledby="avatar-controls-title">
        <h2 id="avatar-controls-title">成员头像</h2>
        <div id="avatar-settings" class="avatar-settings"></div>
        <input id="avatar-file-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden />
        <button id="avatar-reset-btn" type="button" data-lock="avatars">重置头像</button>
      </section>
      <section id="rooms-region" aria-label="对话管理"></section>
      <div id="sessions-region"></div>
    </section>
    <div id="banner" class="banner" role="status" hidden></div>
    <div id="chat-stage" class="chat-stage">
      <div id="chat-bg-layer" class="chat-bg-layer" aria-hidden="true"></div>
      <div id="chat-bg-veil" class="chat-bg-veil" aria-hidden="true"></div>
      <main id="chat-stream" aria-label="群聊消息" tabindex="0">
        <div id="chat-history"></div>
        <div id="live-jobs"></div>
        <div id="whip-notice" class="system-message whip-notice" hidden></div>
      </main>
    </div>
    <footer class="bottom-dock">
      <div id="slash-menu" class="slash-menu" role="listbox" aria-label="快捷命令" hidden></div>
      <div class="composer-toolbar">
        <div class="recipient-group" aria-label="收件人">
          <button class="recipient" id="target-gemini" type="button" aria-pressed="true">@哈基米</button>
          <button class="recipient" id="target-codex" type="button" aria-pressed="false">@啥子龙<span id="steer-dot" class="dot steer-dot" title="纠偏中" aria-label="纠偏中" hidden></span></button>
        </div>
        <select id="sandbox-select" aria-label="啥子龙执行权限" hidden>
          <option value="workspace-write">写代码</option>
          <option value="read-only">只读</option>
        </select>
      </div>
      <div id="pending-images" class="pending-images" aria-label="待发送截图" hidden></div>
      <div id="reply-quote-bar" class="reply-quote-bar" hidden>
        <span id="reply-quote-text"></span><button id="reply-quote-clear" type="button" aria-label="取消引用">×</button>
      </div>
      <form class="composer-box" id="composer-form">
        <button id="attach-image-btn" class="icon-button" type="button" aria-label="附带截图" title="附带截图">${icon('image')}</button>
        <input id="image-file-input" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden />
        <textarea id="composer-input" rows="1" aria-label="群聊消息" aria-controls="slash-menu" aria-autocomplete="list" placeholder="发消息给哈基米…"></textarea>
        <button id="send-btn" class="send-btn" type="submit" disabled>发送</button>
      </form>
      <div class="dock-footer">
        <span id="dock-meta">连接中…</span>
        <div class="selector-group">
          <select id="model-select" aria-label="默认 Codex 模型" title="默认 Codex 模型" data-lock="defaults"></select>
          <select id="effort-select" aria-label="默认推理强度" title="默认推理强度" data-lock="defaults"></select>
        </div>
      </div>
    </footer>
  </div>
`;

const byId = (id) => document.getElementById(id);
const stream = byId('chat-stream');
const input = byId('composer-input');
const drawer = byId('workspace-drawer');
const workspaceInput = byId('workspace-input');
const banner = byId('banner');
const autoRefresh = byId('auto-refresh-toggle');
const pendingImages = byId('pending-images');
const imageFileInput = byId('image-file-input');
const chatStage = byId('chat-stage');
const bgLayer = byId('chat-bg-layer');
const bgVeil = byId('chat-bg-veil');
const bgFileInput = byId('bg-file-input');
const bgSoftnessRange = byId('bg-softness-range');
const bgSoftnessValue = byId('bg-softness-val');
const avatarFileInput = byId('avatar-file-input');
const slashMenu = byId('slash-menu');
const whipSound = byId('whip-sound-toggle');
const whipNotice = byId('whip-notice');
const whipNoticeText = whipNotice.appendChild(document.createElement('span'));
let whipNoticeTimer;
const interact = createInteractController({
  isSoundEnabled: () => whipSound.checked,
  onOverheatChange(overheated) {
    state.whipOverheated = overheated;
    syncOverheat();
  },
  onNotice(text) {
    const wasNearBottom = isNearBottom();
    whipNoticeText.textContent = text;
    whipNotice.hidden = false;
    clearTimeout(whipNoticeTimer);
    whipNoticeTimer = setTimeout(() => { whipNotice.hidden = true; }, 12_000);
    if (wasNearBottom) scrollToBottom();
  },
});

function formatDuration(ms) {
  const sec = Math.max(0, Math.round(ms / 1000));
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${sec % 60}s`;
}

function formatTime(value) {
  return value ? TIME_FORMAT.format(new Date(value)) : '–';
}

function folderName(cwd) {
  return cwd ? cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || cwd : '';
}

function setBanner(kind, message, duration = 0) {
  clearTimeout(bannerTimer);
  banner.className = `banner ${kind}`;
  banner.textContent = message;
  banner.hidden = !message;
  if (duration) bannerTimer = setTimeout(() => setBanner('', ''), duration);
}

const renderedHtml = new WeakMap();
function syncHtml(element, html) {
  if (renderedHtml.get(element) === html) return;
  element.innerHTML = html;
  renderedHtml.set(element, html);
}

function syncSelect(id, options, value) {
  const select = byId(id);
  syncHtml(select, options.map(({ value, label, title }) =>
    `<option value="${esc(value)}"${title ? ` title="${esc(title)}"` : ''}>${esc(label)}</option>`).join(''));
  if (select.value !== value) select.value = value;
}

function syncRoomSelect(chatRooms, convRooms) {
  const option = ({ id, label, count }) => `<option value="${esc(id)}">${esc(label)} (${count})</option>`;
  const group = (label, rooms) => rooms.length
    ? `<optgroup label="${label}">${rooms.map(option).join('')}</optgroup>`
    : '';
  const select = byId('room-select');
  const html = convRooms.length
    ? group('当前对话', convRooms.filter((room) => room.conversationId === state.boundConversationId))
      + group('其他对话', convRooms.filter((room) => room.conversationId !== state.boundConversationId))
      + group('汇总与归档', chatRooms.filter(({ id }) => id === 'all' || id === 'legacy'))
    : chatRooms.map(option).join('') + (chatRooms.some(({ id }) => id === state.roomId)
      ? '' : option({ id: state.roomId, label: state.roomId, count: 0 }));
  syncHtml(select, html);
  if (select.value !== state.roomId) select.value = state.roomId;
}

function findModel(slug) {
  return state.snapshot.availableModels.find((model) => model.slug === slug);
}

function modelLabel(slug) {
  return slug ? findModel(slug)?.displayName ?? slug : 'config.toml';
}

function effortLabel(effort) {
  return EFFORT_LABELS[effort] ?? effort ?? '默认';
}

function syncModelSelectors() {
  const { runtimeDefaults: rt, effectiveDefaults: eff, availableModels } = state.snapshot;
  const models = new Map(availableModels.map((model) => [model.slug, model.displayName]));
  for (const slug of [eff.model, rt.model]) {
    if (slug && !models.has(slug)) models.set(slug, slug);
  }
  const defaultModel = eff.model && !rt.model ? `默认 (${modelLabel(eff.model)})` : '默认 (跟随配置)';
  syncSelect('model-select', [
    { value: '', label: defaultModel },
    ...Array.from(models, ([value, label]) => ({ value, label })),
  ], rt.model ?? '');

  const modelEfforts = findModel(rt.model ?? eff.model)?.efforts;
  const efforts = new Set(modelEfforts?.length ? modelEfforts : FALLBACK_EFFORTS);
  if (rt.reasoningEffort) efforts.add(rt.reasoningEffort);
  const defaultEffort = eff.reasoningEffort && !rt.reasoningEffort ? `默认 (${effortLabel(eff.reasoningEffort)})` : '默认强度';
  syncSelect('effort-select', [
    { value: '', label: defaultEffort },
    ...Array.from(efforts, (value) => ({ value, label: effortLabel(value) })),
  ], rt.reasoningEffort ?? '');
}

const AVATARS = typeof __AVATAR_DATA__ !== 'undefined' ? __AVATAR_DATA__ : {};

function avatar(sender, settings = false) {
  const src = state.customAvatars[sender] ?? AVATARS[sender];
  const imgClass = src ? ' has-img' : '';
  const label = AVATAR_NAMES[sender];
  const inner = src ? `<img src="${esc(src)}" alt="" draggable="false" />` : sender === 'user' ? label : icon(sender);
  if (settings) {
    return `<button class="avatar avatar-${sender}${imgClass}" type="button" data-avatar-role="${sender}" data-lock="avatars" title="更换${label}的头像" aria-label="更换${label}的头像">${inner}</button>`;
  }
  if (sender === 'user') {
    return `<span class="avatar avatar-user${imgClass}" aria-hidden="true">${inner}</span>`;
  }
  const title = sender === 'codex' ? '单击 @啥子龙 · 双击抽一鞭' : '单击 @哈基米 · 双击摸猫耳';
  return `<button class="avatar avatar-${sender}${imgClass}" type="button" data-recipient="${sender}" title="${title}" aria-label="@${label}">${inner}</button>`;
}

function renderBubble({ sender, senderName, body, key }) {
  const senderHeader = sender === 'user' ? '' : `
    <div class="message-heading">
      <span class="sender-name">${esc(senderName)}</span>
    </div>`;
  return `
    <article class="message message-${sender}" data-stream-key="${esc(key)}">
      ${avatar(sender)}
      <div class="message-content">
        ${senderHeader}
        <div class="bubble">
          ${body}
          <div class="msg-hover-actions">
            <button type="button" data-quote-msg="${esc(key)}">引用</button>
            <button type="button" data-copy-msg="${esc(key)}">复制</button>
          </div>
        </div>
      </div>
    </article>`;
}

function renderFileChanges(files, totals, label = '已编辑') {
  if (!files?.length) return '';
  return `
    <div class="files-box">
      <div class="files-heading">
        <span>${label} ${totals.filesChangedCount} 个文件</span>
        <span class="diff-counts"><span class="diff-add">+${totals.totalAdded}</span><span class="diff-del">−${totals.totalDeleted}</span></span>
      </div>
      ${files.map((file) => `
        <button type="button" class="file-row" data-open-file="${esc(file.fullPath)}" title="${esc(file.fullPath)}">
          <span class="file-path">${esc(file.path)}</span>
          <span class="diff-counts">
            ${file.added === null ? '' : `<span class="diff-add">+${file.added}</span>`}
            ${file.deleted === null ? '' : `<span class="diff-del">−${file.deleted}</span>`}
          </span>
        </button>`).join('')}
    </div>`;
}

function renderMessageImages(images) {
  if (!images?.length) return '';
  return `<div class="msg-images">${images.map(({ name, path }, index) => `
    <button type="button" data-open-file="${esc(path)}" title="${esc(name)}">
      ${icon('image')}截图${images.length > 1 ? ` ${index + 1}` : ''}
    </button>`).join('')}</div>`;
}

function renderMessage(message) {
  const { id, sender, senderName, target, kind, text, quote, detail, fileChanges, totals, status, elapsedMs } = message;
  if (sender === 'system') {
    return `<div class="system-message" data-stream-key="${esc(id)}"><span>${esc(text)}</span></div>`;
  }

  const addressedTo = sender === 'user' && AGENTS[target] ? `<span class="addressed-to">@${AGENTS[target]}</span>` : '';
  const hasFiles = Boolean(fileChanges?.length);
  const showFooter = sender === 'codex' && kind === 'result' && (hasFiles || status === 'failed' || status === 'cancelled');
  const body = `
    ${quote ? `<div class="msg-quote">${esc(quote.senderName)}：${esc(quote.text)}</div>` : ''}
    <div class="prose">${addressedTo}${renderMarkdown(text)}</div>
    ${renderMessageImages(message.images)}
    ${detail ? `<details class="msg-detail" data-detail-id="${esc(id)}" ${state.openDetailIds.has(id) ? 'open' : ''}>
      <summary>查看完整内容</summary>
      <div class="details-body prose">${renderMarkdown(detail)}</div>
    </details>` : ''}
    ${renderFileChanges(fileChanges, totals)}
    ${showFooter ? `
      <div class="result-actions">
        <span class="result-meta">${esc(RESULT_LABELS[status] ?? '已完成')} · ${formatDuration(elapsedMs)}</span>
        ${hasFiles ? `<button type="button" data-review="${esc(id)}" data-lock="send">@哈基米验收</button>` : ''}
      </div>` : ''}`;
  return renderBubble({ sender, senderName, body, key: id });
}

function renderPlan(plan) {
  if (!plan?.steps.length) return '';
  return `
    <ul class="plan-list" aria-label="执行步骤">
      ${plan.steps.map(({ step, status }) => {
        const current = status === 'in_progress' || status === 'inProgress';
        const marker = status === 'completed' ? '✓' : current ? '▸' : '○';
        const markClass = status === 'completed' ? 'done' : current ? 'current' : '';
        return `<li><span class="plan-mark ${markClass}">${marker}</span><span>${esc(step)}</span></li>`;
      }).join('')}
    </ul>`;
}

function renderRunningJob(job) {
  const { jobId, telemetry: tel } = job;
  const key = `live:${jobId}`;
  const phase = PHASE_LABELS[tel.phase] ?? tel.phase ?? '启动中';
  const recent = [...tel.recentActivities].reverse();
  const usage = tel.tokenUsage;
  const body = `
    <div class="running-heading">
      <span class="live-status running"><span class="dot"></span>${esc(phase)} · ${formatDuration(job.elapsedMs)}</span>
      <span class="overheat-badge" hidden>🔥 红温中</span>
      <div class="running-actions">
        <button class="whip-btn" type="button" data-whip-job="${esc(jobId)}" title="拿小皮鞭催一催（纯解压不耗 Token）">${icon('whip')}鞭策</button>
        <button class="cancel-btn" type="button" data-cancel-job="${esc(jobId)}" data-lock="cancel:${esc(jobId)}">取消</button>
      </div>
    </div>
    <div class="job-title">${esc(job.description)}</div>
    ${job.liveNotes?.length ? `<ul class="live-notes" aria-label="实时进度">${job.liveNotes.slice(-4).map((note) => `<li>${esc(note)}</li>`).join('')}</ul>` : ''}
    ${renderPlan(tel.plan)}
    ${renderFileChanges(job.fileChanges, job.totals, '实时变更')}
    <details class="msg-detail" data-detail-id="${esc(key)}" ${state.openDetailIds.has(key) ? 'open' : ''}>
      <summary>执行明细</summary>
      <div class="details-body">
        ${usage ? `<div class="telemetry-row"><span>Token 消耗</span><span>${esc(usage.totalTokens)}${usage.modelContextWindow ? ` / ${esc(usage.modelContextWindow)}` : ''}</span></div>` : ''}
        ${recent.map((item) => `
          <div class="telemetry-row">
            <span>${esc(ACTIVITY_LABELS[item.kind] ?? item.kind)} · ${esc(item.phase)}</span>
            <time>${formatTime(item.at)}</time>
          </div>`).join('')}
        ${recent.length || usage ? '' : '<span>等待首个执行事件…</span>'}
      </div>
    </details>`;
  return renderBubble({ sender: 'codex', senderName: AGENTS.codex, meta: job.model ? modelLabel(job.model) : '编码', body, key });
}

function renderHistory(messages) {
  let lastTime;
  return messages.map((message) => {
    const time = Date.parse(message.createdAt);
    const stamp = lastTime === undefined || time - lastTime >= 5 * 60_000
      ? `<time class="timestamp" datetime="${esc(message.createdAt)}">${formatTime(time)}</time>`
      : '';
    lastTime = time;
    return stamp + renderMessage(message);
  }).join('');
}

function renderRooms(convRooms, legacyCount) {
  return `
    <div class="rooms-heading">
      <h2>对话管理 (${convRooms.length})</h2>
      ${legacyCount > 0 ? `<button type="button" data-clear-legacy data-lock="clear">清理历史归档 (${legacyCount})</button>` : ''}
    </div>
    ${convRooms.length ? `<div class="sessions-list">
      ${convRooms.map((room) => `
        <div class="session-row session-top">
          <div class="session-label">
            <div class="room-title"><strong title="${esc(room.label)}">${esc(room.label)}</strong>${room.isCurrent ? '<span class="room-current">当前</span>' : ''}</div>
            <span title="${esc(room.cwd ?? '')}">${room.cwd ? `${esc(folderName(room.cwd))} · ` : ''}${room.count} 条消息</span>
          </div>
          <div class="room-actions">
            ${room.id !== state.roomId ? `<button type="button" data-switch-room="${esc(room.id)}">切换</button>` : ''}
            ${room.count > 0 ? `<button type="button" data-clear-room="${esc(room.conversationId)}" data-lock="clear">清空</button>` : ''}
            <button type="button" data-delete-conv="${esc(room.conversationId)}" data-lock="delete:${esc(room.conversationId)}"${room.running ? ' data-unavailable disabled' : ''}>删除</button>
          </div>
        </div>`).join('')}
    </div>` : ''}`;
}

function renderSessions(sessions) {
  if (!sessions.length) return '<p class="session-empty">暂无持久会话</p>';
  return `
    <h2>持久会话 (${sessions.length})</h2>
    <div class="sessions-list">
      ${sessions.map((session, index) => {
        const key = session.sessionKey ?? session.threadId;
        const pct = session.contextWindow > 0 && typeof session.used === 'number'
          ? Math.round((session.used / session.contextWindow) * 100)
          : null;
        return `
          <div class="session-row">
            <div class="session-top">
              <div class="session-label">
                <strong title="${esc(key)}">${esc(session.sessionKey ?? session.threadId.slice(0, 8))}</strong>
                <span title="${esc(session.cwd)}">${esc(folderName(session.cwd))} · ${esc(modelLabel(session.model))}${pct === null ? '' : ` · 上下文 ${pct}%`}</span>
              </div>
              <button type="button" data-close-session="${index}" data-lock="sess:${esc(key)}" ${session.active ? 'data-unavailable' : ''}>关闭</button>
            </div>
            ${pct === null ? '' : `<progress class="context-meter" max="100" value="${Math.min(100, Math.max(0, pct))}" aria-label="上下文用量"></progress>`}
          </div>`;
      }).join('')}
    </div>`;
}

function runningInRoom() {
  const { activeJobs, groupSessionKey } = state.snapshot;
  const runningJobs = activeJobs.filter((job) => job.status === 'running');
  if (state.roomId === 'all') return runningJobs;
  if (state.roomId === 'legacy') return runningJobs.filter((job) => !job.conversationId);
  if (state.roomId.startsWith('conv:')) {
    const conversationId = state.roomId.slice(5);
    return runningJobs.filter((job) => job.conversationId === conversationId || job.roomId === state.roomId);
  }
  return runningJobs.filter((job) => {
    const roomId = job.sessionKey === groupSessionKey ? 'default' : job.sessionKey ?? 'default';
    return !job.conversationId && roomId === state.roomId;
  });
}

function syncOverheat() {
  const overheated = state.whipOverheated || runningInRoom().some((job) => job.elapsedMs >= 120_000);
  for (const avatar of document.querySelectorAll('.avatar-codex')) avatar.classList.toggle('overheated', overheated);
  for (const badge of document.querySelectorAll('.overheat-badge')) badge.hidden = !overheated;
}

function canSteer() {
  const jobs = runningInRoom();
  if (state.roomId === 'legacy') return false;
  if (state.roomId.startsWith('conv:')) return jobs.length === 1;
  if (roomArgs().sessionKey !== undefined) return jobs.length > 0;
  return jobs.some((job) => job.sessionKey === state.snapshot.groupSessionKey)
    || state.snapshot.activeJobs.filter((job) => job.status === 'running').length === 1;
}

function draftMessage() {
  const text = input.value.trim();
  const mention = text.match(LEADING_MENTION);
  if (!mention) return { recipient: state.recipient, text };
  return {
    recipient: mention[1] === AGENTS.codex ? 'codex' : 'gemini',
    text: text.slice(mention[0].length).replace(/^[\s:：,，]+/, ''),
  };
}

function syncComposer() {
  const { recipient, text } = draftMessage();
  byId('target-gemini').setAttribute('aria-pressed', recipient === 'gemini');
  byId('target-codex').setAttribute('aria-pressed', recipient === 'codex');
  byId('sandbox-select').hidden = recipient !== 'codex';
  const steering = canSteer();
  byId('steer-dot').hidden = !steering;
  const canSend = text || (recipient === 'codex' && state.pendingImages.length > 0);
  input.placeholder = recipient === 'codex'
    ? (steering ? '发送纠偏指令，Ctrl+V 贴图…' : '发消息给啥子龙，Ctrl+V 贴图…')
    : '发消息给哈基米…';
  byId('attach-image-btn').disabled = state.pendingImages.length + state.readingImages >= MAX_PENDING_IMAGES;
  byId('send-btn').disabled = !state.connected || !canSend || state.readingImages > 0 || state.actions.has('send');
}

function setReplyQuote(quote) {
  state.replyQuote = quote;
  byId('reply-quote-bar').hidden = quote === null;
  const preview = quote ? quote.text.replace(/\s+/g, ' ').trim() : '';
  byId('reply-quote-text').textContent = quote ? `回复 ${quote.senderName}：${preview}` : '';
}

function quoteArgs(quote) {
  return quote ? { quoteSender: quote.senderName, quoteText: quote.text } : {};
}

function matchingSlashCommands() {
  const query = input.value.slice(1).trim().toLowerCase();
  return SLASH_COMMANDS.filter(({ cmd }) => cmd.slice(1).includes(query));
}

function syncSlashMenu() {
  slashMenu.hidden = state.slashDismissed || !input.value.startsWith('/') || /[\r\n]/.test(input.value);
  input.removeAttribute('aria-activedescendant');
  if (slashMenu.hidden) return;
  const commands = matchingSlashCommands();
  const markup = commands.map(({ cmd, desc }, index) => `
    <div class="slash-option" id="slash-option-${index}" role="option" aria-selected="${index === state.slashIndex}" data-slash-index="${index}">
      <strong>${esc(cmd)}</strong><span>${esc(desc)}</span>
    </div>`).join('');
  syncHtml(slashMenu, markup || '<div class="slash-empty">没有匹配的命令</div>');
  if (commands.length) input.setAttribute('aria-activedescendant', `slash-option-${state.slashIndex}`);
}

function selectSlashCommand(command) {
  state.slashDismissed = true;
  if (command.action === 'new-topic') {
    const draft = input.value;
    startNewTopic(() => {
      if (input.value === draft) setComposerText('');
    });
    syncSlashMenu();
    return;
  }
  setComposerText(command.text);
  if (command.sandbox) byId('sandbox-select').value = command.sandbox;
  selectRecipient(command.recipient);
}

function setComposerText(text) {
  input.value = text;
  fitTextarea();
  syncComposer();
  syncSlashMenu();
}

function renderPendingImages() {
  pendingImages.hidden = state.pendingImages.length === 0;
  syncHtml(pendingImages, state.pendingImages.map(({ id, name, dataUrl }) => `
    <div class="thumb-chip" title="${esc(name)}">
      <img src="${esc(dataUrl)}" alt="${esc(name)}" />
      <button type="button" data-remove-image="${id}" aria-label="移除截图 ${esc(name)}">×</button>
    </div>`).join(''));
  syncComposer();
}

function readImageDataUrl(file, label) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener('load', () => resolve(reader.result));
    reader.addEventListener('error', () => reject(new Error(`无法读取${label}：${file.name}`)));
    reader.readAsDataURL(file);
  });
}

async function readImage(file) {
  const dataUrl = await readImageDataUrl(file, '截图');
  return { id: ++nextImageId, name: file.name, dataUrl };
}

async function compressBackgroundImage(file) {
  if (!/^image\/(?:png|jpeg|webp|gif)$/.test(file.type) || file.size === 0) {
    throw new Error('请选择非空的 PNG、JPEG、WebP 或 GIF 背景图片。');
  }
  const image = new Image();
  image.src = await readImageDataUrl(file, '背景图片');
  await image.decode().catch(() => {
    throw new Error('无法解码背景图片。');
  });

  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  for (const [maxEdge, quality] of [[1280, 0.82], [960, 0.70], [720, 0.62]]) {
    const scale = Math.min(1, maxEdge / Math.max(image.naturalWidth, image.naturalHeight));
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    const padding = base64.endsWith('==') ? 2 : Number(base64.endsWith('='));
    if (base64.length * 3 / 4 - padding <= 600 * 1024) return dataUrl;
  }
  throw new Error('背景图片压缩后仍超过 600 KiB。');
}

async function cropAvatarImage(file) {
  if (!IMAGE_TYPE.test(file.type) || file.size === 0) {
    throw new Error('请选择非空的 PNG、JPEG、WebP 或 GIF 头像图片。');
  }
  const image = new Image();
  image.src = await readImageDataUrl(file, '头像图片');
  await image.decode().catch(() => { throw new Error('无法解码头像图片。'); });
  const { naturalWidth: width, naturalHeight: height } = image;
  const edge = Math.min(width, height);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 144;
  const context = canvas.getContext('2d');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, 144, 144);
  context.drawImage(image, (width - edge) / 2, (height - edge) / 2, edge, edge, 0, 0, 144, 144);
  const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
  if (!dataUrl.startsWith('data:image/jpeg;base64,') || dataUrl.split(',')[1].length > 150 * 1024 * 4 / 3) {
    throw new Error('头像必须压缩为 150 KiB 以内的 JPEG。');
  }
  return dataUrl;
}

async function addPendingImages(files) {
  const capacity = MAX_PENDING_IMAGES - state.pendingImages.length - state.readingImages;
  if (!capacity) throw new Error('最多附带 4 张截图。');
  const supported = files.filter((file) => IMAGE_TYPE.test(file.type) && file.size > 0 && file.size <= MAX_IMAGE_BYTES);
  const selected = supported.slice(0, capacity);
  if (!selected.length) throw new Error('请选择 10 MiB 以内的 PNG、JPEG、WebP 或 GIF 截图。');

  state.readingImages += selected.length;
  syncComposer();
  try {
    state.pendingImages.push(...await Promise.all(selected.map(readImage)));
    if (draftMessage().recipient === 'gemini') {
      selectRecipient('codex');
      setBanner('ok', '已附带截图，已切换为 @啥子龙', 2500);
    } else if (files.length > selected.length) {
      setBanner('ok', `已添加 ${selected.length} 张符合格式、大小及数量限制的截图。`, 2500);
    }
    renderPendingImages();
  } finally {
    state.readingImages -= selected.length;
    syncComposer();
  }
}

function fitTextarea() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 80)}px`;
}

function messageInRoom(message) {
  if (state.roomId === 'all') return true;
  if (state.roomId === 'legacy') return !message.conversationId;
  return message.roomId === state.roomId;
}

function syncActionButtons() {
  for (const element of document.querySelectorAll('[data-lock]')) {
    element.disabled = !state.connected || state.actions.has(element.dataset.lock) || element.hasAttribute('data-unavailable');
  }
  byId('clear-btn').disabled ||= !state.snapshot.chatMessages.some(messageInRoom);
  byId('bg-clear-btn').disabled ||= !state.snapshot.chatBackground.hasImage;
  byId('avatar-reset-btn').disabled ||= !AVATAR_ROLES.some((role) => state.snapshot.chatAvatars[role] !== null);
  bgSoftnessRange.disabled = !state.connected || state.actions.has('bg') || !state.snapshot.chatBackground.hasImage;
  syncComposer();
}

function applyChatBackground() {
  const softness = state.bgSoftnessDraft ?? state.snapshot.chatBackground.softness;
  if (state.bgSoftnessDraft === null) bgSoftnessRange.value = softness;
  bgSoftnessValue.textContent = `${softness}%`;
  chatStage.classList.toggle('has-custom-bg', Boolean(state.bgDataUrl));
  if (state.bgDataUrl !== appliedBgDataUrl) {
    bgLayer.style.backgroundImage = state.bgDataUrl ? `url("${state.bgDataUrl}")` : '';
    appliedBgDataUrl = state.bgDataUrl;
  }
  if (state.bgDataUrl) {
    bgLayer.style.setProperty('--chat-bg-blur', `${(softness / 100 * 10).toFixed(1)}px`);
    bgVeil.style.setProperty('--chat-bg-veil-opacity', (0.08 + softness / 100 * 0.72).toFixed(2));
  }
}

function syncChatBackground() {
  const { hasImage, revision } = state.snapshot.chatBackground;
  byId('bg-softness-row').hidden = !hasImage;
  if (!hasImage) {
    state.bgDataUrl = null;
    state.bgRevisionLoaded = null;
    state.bgSoftnessDraft = null;
  }
  applyChatBackground();
  if (hasImage && revision !== state.bgRevisionLoaded && !state.bgFetchInFlight && state.connected) {
    void fetchChatBackground(revision);
  }
}

async function fetchChatBackground(revision) {
  state.bgFetchInFlight = true;
  try {
    const result = await callTool('snapshot', { includeBackground: true });
    const background = result.structuredContent.chatBackgroundData;
    if (background && background.revision === state.snapshot.chatBackground.revision) {
      state.bgDataUrl = background.dataUrl;
      state.bgRevisionLoaded = background.revision;
      applyChatBackground();
    }
  } catch (error) {
    setBanner('error', `读取聊天背景失败：${error.message}`);
  } finally {
    state.bgFetchInFlight = false;
    if (revision !== state.snapshot.chatBackground.revision) syncChatBackground();
  }
}

function syncChatAvatars() {
  if (state.connected && !state.avatarsFetchInFlight && AVATAR_ROLES.some((role) =>
    role !== state.avatarPendingRole && state.avatarRevisions[role] !== state.snapshot.chatAvatars[role])) {
    void fetchChatAvatars();
  }
}

async function fetchChatAvatars() {
  state.avatarsFetchInFlight = true;
  try {
    const { structuredContent: { chatAvatars, chatAvatarsData } } = await callTool('snapshot', { includeAvatars: true });
    for (const role of AVATAR_ROLES) {
      if (role === state.avatarPendingRole || chatAvatars[role] !== state.snapshot.chatAvatars[role]) continue;
      state.avatarRevisions[role] = chatAvatars[role];
      state.customAvatars[role] = chatAvatarsData[role];
    }
    renderSnapshot();
  } catch (error) {
    setBanner('error', `读取成员头像失败：${error.message}`);
    return;
  } finally {
    state.avatarsFetchInFlight = false;
  }
  syncChatAvatars();
}

function scrollToBottom() {
  stream.scrollTop = stream.scrollHeight;
}

function isNearBottom() {
  return stream.scrollHeight - stream.scrollTop - stream.clientHeight <= 80;
}

function ownRoomId() {
  return state.boundConversationId ? `conv:${state.boundConversationId}` : 'all';
}

function selectRoom(roomId) {
  state.roomId = roomId;
  state.userPinnedRoom = roomId !== ownRoomId();
  renderSnapshot();
}

function renderSnapshot() {
  const { chatMessages, chatRooms, sessions, defaultCwd, knownWorkspaces, serverTime, legacyCount } = state.snapshot;
  const convRooms = chatRooms.filter((room) => room.kind === 'conversation');
  if (!chatRooms.some((room) => room.id === state.roomId)) {
    if (convRooms.length) {
      state.roomId = chatRooms.some((room) => room.id === ownRoomId()) ? ownRoomId() : 'all';
      state.userPinnedRoom = false;
    } else if (!state.userPinnedRoom && !state.boundConversationId) {
      state.roomId = 'all';
    }
  }
  const selectedRoom = chatRooms.find((room) => room.id === state.roomId);
  const roomChanged = state.renderedRoomId !== state.roomId;
  syncRoomSelect(chatRooms, convRooms);

  const workspaceCwd = state.roomId.startsWith('conv:') ? selectedRoom?.cwd ?? defaultCwd : defaultCwd;
  const workspaceValue = workspaceCwd ?? '';
  if (roomChanged || workspaceInput.defaultValue !== workspaceValue) {
    workspaceInput.defaultValue = workspaceValue;
    workspaceInput.value = workspaceValue;
  }
  const workspaceLabel = byId('workspace-label');
  workspaceLabel.textContent = folderName(workspaceCwd) || '设置工作区';
  byId('workspace-toggle').title = workspaceCwd ?? '设置工作区';
  syncSelect('workspace-select', [
    { value: '', label: '最近目录' },
    ...knownWorkspaces.map((cwd) => ({ value: cwd, label: folderName(cwd), title: cwd })),
  ], '');
  syncHtml(byId('rooms-region'), renderRooms(convRooms, legacyCount));
  syncHtml(byId('sessions-region'), renderSessions(sessions));
  syncHtml(byId('avatar-settings'), AVATAR_ROLES.map((role) => `
    <div class="avatar-setting">${avatar(role, true)}<span>${AVATAR_NAMES[role]}</span></div>`).join(''));

  const runningJobs = runningInRoom();
  byId('top-status').classList.toggle('running', runningJobs.length > 0);
  byId('top-status-text').textContent = runningJobs.length ? '施工中…' : '空闲';
  const messages = chatMessages.filter(messageInRoom);
  const wasNearBottom = isNearBottom();
  const scrollTop = stream.scrollTop;
  const emptyText = state.roomId.startsWith('conv:')
    ? '当前对话还没有群聊消息，可以直接 @哈基米 或 @啥子龙 开始' : '还没有消息';
  syncHtml(byId('chat-history'), renderHistory(messages) || (runningJobs.length ? '' : `<p class="chat-empty">${emptyText}</p>`));
  syncHtml(byId('live-jobs'), runningJobs.map(renderRunningJob).join(''));
  syncOverheat();
  if (roomChanged || wasNearBottom) scrollToBottom();
  else stream.scrollTop = scrollTop;
  state.renderedRoomId = state.roomId;

  byId('dock-meta').textContent = state.connected
    ? formatTime(serverTime)
    : '连接中…';
  syncModelSelectors();
  syncChatBackground();
  syncChatAvatars();
  syncActionButtons();
}

function ingestSnapshot(result, { fromToolResult = false } = {}) {
  const next = result.structuredContent;
  if (!next?.chatRooms || (!fromToolResult && next.serverTime < state.snapshot.serverTime)) return;
  let hostChanged = false;
  if (next.hostConversationId) {
    hostChanged = state.boundConversationId !== next.hostConversationId;
    if (hostChanged) {
      state.boundConversationId = next.hostConversationId;
      state.userPinnedRoom = false;
      state.roomId = ownRoomId();
    }
    if (!state.userPinnedRoom && next.boundRoomId) state.roomId = next.boundRoomId;
  } else {
    if (fromToolResult) {
      if (next.activeConversationId) state.boundConversationId = next.activeConversationId;
      if (!state.userPinnedRoom && next.boundRoomId) state.roomId = next.boundRoomId;
    }
    if (state.roomId === 'all' && !state.userPinnedRoom && next.boundRoomId && !state.boundConversationId) {
      state.roomId = next.boundRoomId;
      state.boundConversationId = next.activeConversationId;
    }
  }
  if (hostChanged || next.serverTime >= state.snapshot.serverTime || !state.snapshot.chatRooms.some(({ id }) => id === state.roomId)) {
    state.snapshot = next;
  }
  renderSnapshot();
}

async function callTool(name, args) {
  const result = await app.callServerTool({ name: `app_${name}`, arguments: args });
  ingestSnapshot(result);
  if (result.isError) throw new Error(toolText(result) ?? '操作失败');
  return result;
}

function toolText(result) {
  return result.content?.find((item) => item.type === 'text')?.text;
}

async function performAction(key, action) {
  if (!state.connected || state.actions.has(key)) return;
  state.actions.add(key);
  syncActionButtons();
  try {
    await action();
  } catch (error) {
    setBanner('error', error.message);
  } finally {
    state.actions.delete(key);
    syncActionButtons();
  }
}

function roomArgs(roomId = state.roomId) {
  if (roomId === 'all' || roomId === 'legacy') return {};
  const room = state.snapshot.chatRooms.find((item) => item.id === roomId);
  if (roomId.startsWith('conv:')) {
    return { conversationId: roomId.slice(5), ...(room?.cwd ? { cwd: room.cwd } : {}) };
  }
  const isSession = roomId !== 'default' || state.snapshot.sessions.some((session) => session.sessionKey === roomId);
  return {
    ...(isSession ? { sessionKey: roomId } : {}),
    ...(room?.cwd ? { cwd: room.cwd } : {}),
  };
}

async function sendToGemini(text, context, onPosted, quote = null) {
  if (!state.canSendMessage) {
    setBanner('error', '当前视图不支持直接唤醒哈基米，请在右侧边栏打开');
    return;
  }
  const conversationId = context.conversationId ?? (state.roomId.startsWith('conv:') ? state.roomId.slice(5) : undefined);
  await callTool('chat_post', { text, target: 'gemini', ...context, ...(conversationId ? { conversationId } : {}), ...quoteArgs(quote) });
  onPosted();
  scrollToBottom();
  let result;
  try {
    const quotedText = quote ? `[引用 ${quote.senderName}: ${quote.text}]\n${text}` : text;
    result = await app.sendMessage({ role: 'user', content: [{ type: 'text', text: `[研发群消息] ${quotedText}` }] });
  } catch (error) {
    throw new Error(`群消息已记录，唤醒哈基米失败：${error.message}`, { cause: error });
  }
  if (result.isError) throw new Error('群消息已记录，当前视图未能唤醒哈基米。');
  setBanner('ok', '已发送给哈基米。');
  scrollToBottom();
}

function selectRecipient(recipient) {
  clearTimeout(avatarClickTimer);
  const mention = input.value.trimStart().match(LEADING_MENTION);
  if (mention && mention[1] !== AGENTS[recipient]) {
    input.value = input.value.replace(mention[0], `@${AGENTS[recipient]}`);
    fitTextarea();
  }
  state.recipient = recipient;
  syncComposer();
  input.focus();
}

function submitMessage() {
  const { text, recipient } = draftMessage();
  const images = recipient === 'codex' ? [...state.pendingImages] : [];
  if ((!text && !images.length) || state.readingImages > 0) return;
  const draft = input.value;
  const quote = state.replyQuote;
  const clearSentDraft = () => {
    if (input.value === draft) setComposerText('');
    if (state.replyQuote === quote) setReplyQuote(null);
  };
  const context = roomArgs();
  void performAction('send', async () => {
    if (recipient === 'gemini') {
      await sendToGemini(text, { ...context, cwd: context.cwd ?? state.snapshot.defaultCwd ?? undefined }, clearSentDraft, quote);
    } else {
      const sandbox = byId('sandbox-select').value;
      const imageDataUrls = images.map(({ name, dataUrl }) => ({ dataUrl, ...(name ? { filename: name } : {}) }));
      const result = await callTool('send_codex', {
        text,
        ...(imageDataUrls.length ? { imageDataUrls } : {}),
        ...context,
        ...quoteArgs(quote),
        sandbox,
      });
      state.pendingImages = state.pendingImages.filter((image) => !images.includes(image));
      renderPendingImages();
      clearSentDraft();
      setBanner('ok', toolText(result));
      scrollToBottom();
    }
  });
}

function startNewTopic(onOpened) {
  const context = roomArgs();
  void performAction('new-topic', async () => {
    const result = await callTool('close', { newTopic: true, ...context, cwd: context.cwd ?? state.snapshot.defaultCwd ?? undefined });
    onOpened?.();
    setBanner('ok', toolText(result));
    scrollToBottom();
  });
}

function reviewResult(message) {
  const { recentCompletedJobs, chatMessages } = state.snapshot;
  const description = recentCompletedJobs.find((job) => job.jobId === message.jobId)?.description
    ?? chatMessages.find((item) => item.jobId === message.jobId && item.kind === 'dispatch')?.text.split('\n')[0]
    ?? message.text.slice(0, 80);
  const files = message.fileChanges?.map((file) => file.path);
  const text = [
    `请验收啥子龙的任务「${description}」（任务 ${message.jobId}）。`,
    message.cwd && `工作区：${message.cwd}`,
    message.sessionKey && `会话：${message.sessionKey}`,
    files?.length && `变更文件：${files.join('、')}`,
    '请检查结果并用 subagent_codex_chat 把验收结论发回研发群。',
  ].filter(Boolean).join('\n');
  void performAction('send', () => sendToGemini(text, {
    sessionKey: message.roomId === 'default' && message.sessionKey !== 'default' ? undefined : message.sessionKey ?? undefined,
    cwd: message.cwd ?? undefined,
    conversationId: message.conversationId ?? undefined,
  }, () => {}));
}

function copyWithTextarea(code) {
  const field = document.createElement('textarea');
  field.value = code;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
  const focused = document.activeElement;
  document.body.append(field);
  try {
    field.select();
    if (!document.execCommand('copy')) throw new Error('复制失败，请手动选中代码复制。');
  } finally {
    field.remove();
    focused.focus({ preventScroll: true });
  }
}

async function copyText(button, text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text).catch(() => copyWithTextarea(text));
  } else {
    copyWithTextarea(text);
  }
  button.textContent = '已复制';
  button.disabled = true;
  setTimeout(() => {
    button.textContent = '复制';
    button.disabled = false;
  }, 1500);
}

async function openFile(fullPath) {
  const path = fullPath.replace(/\\/g, '/');
  const encoded = encodeURI(path).replace(/[?#]/g, encodeURIComponent);
  const uri = `file://${path.startsWith('/') ? '' : '/'}${encoded}`;
  const result = await app.request({
    method: 'com.google.antigravity/toggle-aux-pane',
    params: { tabType: 'fileView', uri },
  }, McpUiOpenLinkResultSchema);
  if (result.isError) throw new Error(`无法打开文件视图：${fullPath}`);
}

function applyHostContext(context) {
  if (context?.theme) applyDocumentTheme(context.theme);
  if (context?.styles?.variables) applyHostStyleVariables(context.styles.variables);
}

async function refreshSnapshot(manual = false) {
  if (!state.connected || state.pollInFlight) return;
  const refresh = byId('refresh-btn');
  state.pollInFlight = true;
  refresh.disabled = true;
  try {
    const { boundConversationId, snapshot } = state;
    await callTool('snapshot', !snapshot.hostConversationId && boundConversationId ? { conversationId: boundConversationId } : {});
    if (manual) setBanner('', '');
  } catch (error) {
    setBanner('error', `刷新失败：${error.message}`);
  } finally {
    state.pollInFlight = false;
    refresh.disabled = false;
  }
}

function syncPollTimer() {
  clearInterval(pollTimer);
  if (state.connected && autoRefresh.checked && !document.hidden) {
    pollTimer = setInterval(refreshSnapshot, POLL_INTERVAL_MS);
  }
}

byId('room-select').addEventListener('change', (event) => selectRoom(event.target.value));
byId('workspace-toggle').addEventListener('click', () => {
  drawer.hidden = !drawer.hidden;
  byId('workspace-toggle').setAttribute('aria-expanded', !drawer.hidden);
  if (!drawer.hidden) {
    workspaceInput.value = workspaceInput.defaultValue;
    workspaceInput.focus();
  }
});
byId('workspace-select').addEventListener('change', (event) => {
  if (event.target.value) workspaceInput.value = event.target.value;
});
byId('workspace-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void performAction('cwd', async () => {
    const result = await callTool('set_cwd', { cwd: workspaceInput.value.trim() });
    workspaceInput.value = workspaceInput.defaultValue;
    setBanner('ok', toolText(result));
  });
});
byId('bg-upload-btn').addEventListener('click', () => bgFileInput.click());
bgFileInput.addEventListener('change', () => {
  const [file] = bgFileInput.files;
  bgFileInput.value = '';
  if (!file) return;
  void performAction('bg', async () => {
    const dataUrl = await compressBackgroundImage(file);
    const result = await callTool('config', { bgDataUrl: dataUrl });
    state.bgDataUrl = dataUrl;
    state.bgRevisionLoaded = state.snapshot.chatBackground.revision;
    applyChatBackground();
    setBanner('ok', toolText(result), 2500);
  });
});
byId('bg-clear-btn').addEventListener('click', () => {
  void performAction('bg', async () => {
    const result = await callTool('config', { bgClear: true });
    setBanner('ok', toolText(result), 2500);
  });
});
bgSoftnessRange.addEventListener('input', () => {
  state.bgSoftnessDraft = bgSoftnessRange.valueAsNumber;
  applyChatBackground();
});
bgSoftnessRange.addEventListener('change', () => {
  const softness = bgSoftnessRange.valueAsNumber;
  void performAction('bg', async () => {
    try {
      await callTool('config', { bgSoftness: softness });
    } finally {
      state.bgSoftnessDraft = null;
      applyChatBackground();
    }
  });
});
avatarFileInput.addEventListener('change', () => {
  const [file] = avatarFileInput.files;
  const role = avatarFileInput.dataset.role;
  avatarFileInput.value = '';
  if (!file) return;
  void performAction('avatars', async () => {
    const dataUrl = await cropAvatarImage(file);
    const previous = state.customAvatars[role];
    state.avatarPendingRole = role;
    state.customAvatars[role] = dataUrl;
    renderSnapshot();
    try {
      const result = await callTool('config', { avatarRole: role, avatarDataUrl: dataUrl });
      state.avatarRevisions[role] = result.structuredContent.chatAvatars[role];
      setBanner('ok', toolText(result), 2500);
    } catch (error) {
      state.customAvatars[role] = previous;
      throw error;
    } finally {
      state.avatarPendingRole = null;
      renderSnapshot();
    }
  });
});
byId('avatar-reset-btn').addEventListener('click', () => {
  void performAction('avatars', async () => {
    for (const role of AVATAR_ROLES) {
      if (state.snapshot.chatAvatars[role] !== null) await callTool('config', { avatarRole: role, avatarClear: true });
    }
    setBanner('ok', '已恢复默认头像。', 2500);
  });
});
byId('new-topic-btn').addEventListener('click', () => startNewTopic());
byId('refresh-btn').addEventListener('click', () => void refreshSnapshot(true));
function clearChat(args) {
  void performAction('clear', async () => {
    const result = await callTool('clear_chat', args);
    setBanner('ok', toolText(result));
  });
}

byId('clear-btn').addEventListener('click', () => {
  const { roomId } = state;
  if (roomId === 'legacy') clearChat({ clearLegacy: true });
  else clearChat(roomId.startsWith('conv:') ? { conversationId: roomId.slice(5) } : { roomId });
});
byId('target-gemini').addEventListener('click', () => selectRecipient('gemini'));
byId('target-codex').addEventListener('click', () => selectRecipient('codex'));
autoRefresh.addEventListener('change', () => {
  syncPollTimer();
  if (autoRefresh.checked) void refreshSnapshot();
});
document.addEventListener('visibilitychange', () => {
  syncPollTimer();
  if (!document.hidden && autoRefresh.checked) void refreshSnapshot();
});
input.addEventListener('input', () => {
  state.slashIndex = 0;
  state.slashDismissed = false;
  fitTextarea();
  syncComposer();
  syncSlashMenu();
});
byId('reply-quote-clear').addEventListener('click', () => {
  setReplyQuote(null);
  input.focus();
});
slashMenu.addEventListener('click', (event) => {
  const option = event.target.closest('[data-slash-index]');
  if (option) selectSlashCommand(matchingSlashCommands()[Number(option.dataset.slashIndex)]);
});
input.addEventListener('paste', (event) => {
  const files = Array.from(event.clipboardData.items)
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter(Boolean);
  if (!files.length) return;
  event.preventDefault();
  void addPendingImages(files).catch((error) => setBanner('error', error.message));
});
byId('attach-image-btn').addEventListener('click', () => imageFileInput.click());
imageFileInput.addEventListener('change', () => {
  const files = Array.from(imageFileInput.files);
  imageFileInput.value = '';
  if (files.length) void addPendingImages(files).catch((error) => setBanner('error', error.message));
});
pendingImages.addEventListener('click', (event) => {
  const button = event.target.closest('[data-remove-image]');
  if (!button) return;
  state.pendingImages = state.pendingImages.filter((image) => image.id !== Number(button.dataset.removeImage));
  renderPendingImages();
  input.focus();
});
input.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (!slashMenu.hidden) {
    if (event.key === 'Escape') {
      event.preventDefault();
      state.slashDismissed = true;
      syncSlashMenu();
      return;
    }
    const commands = matchingSlashCommands();
    if (commands.length && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
      event.preventDefault();
      const step = event.key === 'ArrowUp' ? -1 : 1;
      state.slashIndex = (state.slashIndex + step + commands.length) % commands.length;
      syncSlashMenu();
      byId(`slash-option-${state.slashIndex}`).scrollIntoView({ block: 'nearest' });
      return;
    }
    if (commands.length && event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      selectSlashCommand(commands[state.slashIndex]);
      return;
    }
  }
  if (event.key === 'Escape' && state.replyQuote) {
    event.preventDefault();
    setReplyQuote(null);
    return;
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    submitMessage();
  }
});
byId('composer-form').addEventListener('submit', (event) => {
  event.preventDefault();
  submitMessage();
});
for (const [id, property] of [['model-select', 'model'], ['effort-select', 'reasoningEffort']]) {
  byId(id).addEventListener('change', (event) => {
    const value = event.target.value;
    void performAction('defaults', async () => {
      try {
        await callTool('config', { [property]: value });
        setBanner('ok', '已更新后续任务的默认配置。');
      } finally {
        syncModelSelectors();
      }
    });
  });
}

stream.addEventListener('toggle', (event) => {
  const { detailId } = event.target.dataset;
  if (!detailId) return;
  if (event.target.open) state.openDetailIds.add(detailId);
  else state.openDetailIds.delete(detailId);
}, true);
stream.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  const { recipient, openFile: file, cancelJob, review, copyCode, quoteMsg, copyMsg } = button.dataset;
  if (copyCode !== undefined) {
    void copyText(button, copyCode).catch((error) => setBanner('error', error.message));
  } else if (quoteMsg || copyMsg) {
    const key = quoteMsg ?? copyMsg;
    const message = key.startsWith('live:')
      ? { senderName: AGENTS.codex, text: button.closest('.message').querySelector('.job-title').textContent }
      : state.snapshot.chatMessages.find(({ id }) => id === key);
    const text = message.text || message.images?.map(({ name }) => name).join('、') || '';
    if (quoteMsg) {
      setReplyQuote({ id: key, senderName: message.senderName.slice(0, 32), text: text.slice(0, 200) });
      input.focus();
    } else {
      void copyText(button, text).catch((error) => setBanner('error', error.message));
    }
  } else if (button.matches('[data-whip-job]')) {
    interact.whip({
      anchorEl: button,
      avatarEl: button.closest('.message')?.querySelector('.avatar-codex'),
      isRunning: true,
    });
  } else if (recipient) {
    if (event.detail > 0) {
      // Give a second pointer click time to arrive before changing the draft or focus.
      clearTimeout(avatarClickTimer);
      if (event.detail === 1) avatarClickTimer = setTimeout(() => selectRecipient(recipient), 240);
    } else {
      selectRecipient(recipient);
    }
  } else if (file) {
    void performAction('file', () => openFile(file));
  } else if (cancelJob) {
    void performAction(`cancel:${cancelJob}`, async () => {
      await callTool('cancel', { jobId: cancelJob });
      setBanner('ok', '已取消啥子龙的任务。');
    });
  } else if (review) {
    reviewResult(state.snapshot.chatMessages.find((message) => message.id === review));
  }
});
stream.addEventListener('dblclick', (event) => {
  const avatarBtn = event.target.closest('.avatar[data-recipient]');
  if (!avatarBtn) return;
  event.preventDefault();
  clearTimeout(avatarClickTimer);
  const target = { anchorEl: avatarBtn, avatarEl: avatarBtn };
  if (avatarBtn.dataset.recipient === 'gemini') interact.pet(target);
  else interact.whip({ ...target, isRunning: runningInRoom().length > 0 });
});
drawer.addEventListener('click', (event) => {
  const roomButton = event.target.closest('[data-switch-room], [data-clear-room], [data-clear-legacy], [data-delete-conv]');
  if (roomButton) {
    const { switchRoom, clearRoom, clearLegacy, deleteConv, lock } = roomButton.dataset;
    if (switchRoom !== undefined) selectRoom(switchRoom);
    else if (clearRoom !== undefined) clearChat({ conversationId: clearRoom });
    else if (clearLegacy !== undefined) clearChat({ clearLegacy: true });
    else {
      void performAction(lock, async () => {
        const result = await callTool('clear_chat', { conversationId: deleteConv, deleteConversation: true });
        if (state.roomId === `conv:${deleteConv}` && deleteConv !== state.snapshot.hostConversationId) {
          selectRoom(state.snapshot.hostConversationId ? ownRoomId() : 'all');
        }
        setBanner('ok', toolText(result));
      });
    }
    return;
  }
  const avatarButton = event.target.closest('[data-avatar-role]');
  if (avatarButton) {
    avatarFileInput.dataset.role = avatarButton.dataset.avatarRole;
    avatarFileInput.click();
    return;
  }
  const button = event.target.closest('[data-close-session]');
  if (!button) return;
  const { sessionKey, threadId, cwd } = state.snapshot.sessions[Number(button.dataset.closeSession)];
  const args = sessionKey ? { sessionKey, cwd } : { threadId, cwd };
  void performAction(button.dataset.lock, async () => {
    await callTool('close', args);
    setBanner('ok', `已关闭会话 ${sessionKey ?? threadId.slice(0, 8)}。`);
  });
});

app.ontoolresult = (result) => ingestSnapshot(result, { fromToolResult: true });
app.onhostcontextchanged = applyHostContext;

async function boot() {
  renderSnapshot();
  try {
    await app.connect();
    const caps = app.getHostCapabilities();
    state.canSendMessage = Boolean(caps?.message);
    state.connected = true;
    applyHostContext(app.getHostContext());
    renderSnapshot();
    syncPollTimer();
    await refreshSnapshot();
  } catch (error) {
    setBanner('error', `MCP App 连接失败：${error.message}`);
  }
}

void boot();
