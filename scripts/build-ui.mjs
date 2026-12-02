import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entryFile = path.join(rootDir, 'ui', 'src', 'monitor.js');
const outFile = path.join(rootDir, 'ui', 'monitor.html');
const assetsDir = path.join(rootDir, 'ui', 'assets');
const sdkEntry = new URL(import.meta.resolve('@modelcontextprotocol/ext-apps/app-with-deps'));
const bundledImports = new Map([
  ['@modelcontextprotocol/ext-apps/app-with-deps', sdkEntry],
  ['./markdown.js', path.join(path.dirname(entryFile), 'markdown.js')],
  ['./whip.js', path.join(path.dirname(entryFile), 'whip.js')],
]);

const avatarData = {};
for (const key of ['gemini', 'codex', 'user']) {
  const filePath = path.join(assetsDir, `${key}.jpg`);
  if (existsSync(filePath)) {
    avatarData[key] = `data:image/jpeg;base64,${readFileSync(filePath).toString('base64')}`;
  }
}

const result = await esbuild.build({
  stdin: { sourcefile: 'ui/src/monitor.js', contents: readFileSync(entryFile, 'utf8') },
  define: { __AVATAR_DATA__: JSON.stringify(avatarData) },
  // Resolve imports explicitly so esbuild can bundle from restricted Windows workspaces.
  plugins: [{
    name: 'monitor-imports',
    setup(build) {
      build.onResolve({ filter: /^(?:@modelcontextprotocol\/ext-apps\/app-with-deps|\.\/(?:markdown|whip)\.js)$/ },
        ({ path }) => ({ path, namespace: 'monitor-imports' }));
      build.onLoad({ filter: /.*/, namespace: 'monitor-imports' },
        ({ path }) => ({ contents: readFileSync(bundledImports.get(path), 'utf8') }));
    },
  }],
  bundle: true,
  minify: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  write: false,
  logLevel: 'silent',
});

const bundledJs = result.outputFiles[0].text;
if (!bundledJs) throw new Error('build-ui: esbuild produced empty output');

// Keep the bundled script from terminating its containing HTML element.
const safeJs = bundledJs.replace(/<\/script/gi, '<\\/script');

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>Codex 研发群</title>
<style>
  :root {
    color-scheme: light;
    --surface: var(--color-background-primary, #fff);
    --canvas: var(--color-background-secondary, #f5f6f7);
    --hover: var(--color-background-tertiary, #eaedf0);
    --text: var(--color-text-primary, #18181b);
    --muted: var(--color-text-secondary, #545963);
    --quiet: var(--color-text-tertiary, #666d78);
    --border: var(--color-border-primary, #d9dde2);
    --border-soft: var(--color-border-secondary, #e6e8eb);
    --link: var(--color-text-info, #2455a6);
    --focus: var(--color-ring-primary, #2563eb);
    --positive: var(--color-text-success, #14683e);
    --negative: var(--color-text-danger, #b22d43);
    --warning: var(--color-text-warning, #8c5008);
    --accent: #07c160;
    --send-bg: #087b40;
    --send-hover: #076536;
    --white: #fff;
    --user-bg: #95ec69;
    --user-fg: #141414;
    --user-border: transparent;
    --code-bg: #f3f5f7;
    --code-fg: #20252b;
    --code-border: #c6cdd4;
    --code-hover: #e3e8ed;
    --gemini: #2563eb;
    --codex: #0f766e;
    --font-ui: var(--font-sans, system-ui, "Microsoft YaHei UI", sans-serif);
    --font-code: var(--font-mono, ui-monospace, Consolas, monospace);
  }

  :root[data-theme="dark"] {
    color-scheme: dark;
    --surface: var(--color-background-primary, #191b1f);
    --canvas: var(--color-background-secondary, #111317);
    --hover: var(--color-background-tertiary, #272a30);
    --text: var(--color-text-primary, #f4f4f5);
    --muted: var(--color-text-secondary, #b4bac3);
    --quiet: var(--color-text-tertiary, #a1a7b1);
    --border: var(--color-border-primary, #3b414a);
    --border-soft: var(--color-border-secondary, #2c3139);
    --link: var(--color-text-info, #9ebfff);
    --focus: var(--color-ring-primary, #82aeff);
    --positive: var(--color-text-success, #6bdb9d);
    --negative: var(--color-text-danger, #ff95a8);
    --warning: var(--color-text-warning, #eab66f);
    --user-bg: #235d39;
    --user-fg: #f4f4f5;
    --user-border: #2b6e43;
    --code-bg: #16191e;
    --code-fg: #f0f2f5;
    --code-border: #505760;
    --code-hover: #2c333b;
    --gemini: #3b82f6;
    --codex: #14b8a6;
  }

  *, *::before, *::after { box-sizing: border-box; }
  [hidden] { display: none !important; }
  html, body { height: 100%; margin: 0; overflow-x: clip; }
  body { background: var(--canvas); color: var(--text); font: 13px/1.5 var(--font-ui); }
  h1, h2, p, ul { margin: 0; }
  button, input, textarea, select { font: inherit; color: inherit; min-width: 0; }
  button, select {
    min-height: 24px;
    border: 1px solid var(--border-soft);
    border-radius: 8px;
    background: var(--surface);
    padding: 0 8px;
    font-size: 12px;
    white-space: nowrap;
  }
  button, select, summary, input[type="checkbox"] { cursor: pointer; }
  button:hover:enabled, select:hover:enabled { background: var(--hover); }
  button:disabled, select:disabled { cursor: default; opacity: .55; }
  :focus-visible { outline: 2px solid var(--focus); outline-offset: 1px; }
  svg { display: block; width: 16px; height: 16px; flex: none; }

  .shell { height: 100vh; height: 100dvh; display: flex; flex-direction: column; }
  .topbar, .bottom-dock {
    position: sticky;
    z-index: 1;
    flex: none;
    background: var(--surface);
  }
  .topbar {
    top: 0;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--border-soft);
  }
  .brand, .top-controls, .workspace-button, .live-status, .composer-toolbar,
  .recipient-group, .toggle-label, .dock-footer, .selector-group, .drawer-actions {
    display: flex;
    align-items: center;
    gap: 4px;
    min-width: 0;
  }
  .brand, .top-controls { gap: 8px; }
  .brand h1 { font-size: 14px; font-weight: 700; white-space: nowrap; }
  .brand h1 span { color: var(--muted); font-weight: 550; }
  .live-status { color: var(--quiet); white-space: nowrap; font-size: 11px; }
  .live-status.running { color: var(--positive); }
  .dot {
    display: inline-block;
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
  }
  .running .dot { animation: pulse 1.6s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: .38; transform: scale(.8); } }
  #room-select { max-width: 176px; text-overflow: ellipsis; }
  .workspace-button { max-width: 136px; }
  .workspace-button span { overflow: hidden; text-overflow: ellipsis; }
  .icon-button { display: grid; place-items: center; flex: none; width: 24px; height: 24px; padding: 0; color: var(--muted); }

  .workspace-drawer {
    flex: none;
    max-height: 42dvh;
    overflow: auto;
    display: grid;
    gap: 12px;
    padding: 8px 12px 12px;
    background: var(--surface);
    border-bottom: 1px solid var(--border-soft);
  }
  .drawer-actions { flex-wrap: wrap; }
  .drawer-actions .toggle-label { margin-left: 4px; }
  .workspace-form { display: grid; gap: 4px; }
  .workspace-form label, #rooms-region h2, #sessions-region h2 { font-size: 12px; font-weight: 650; }
  .workspace-fields { display: flex; gap: 4px; }
  .workspace-fields input { flex: 1; padding: 4px 8px; background: var(--canvas); border: 1px solid var(--border); border-radius: 8px; }
  .workspace-fields select { max-width: 128px; }
  .bg-controls, .avatar-controls {
    display: grid;
    gap: 4px;
    padding: 8px;
    border: 1px solid var(--border-soft);
    border-radius: 8px;
    background: var(--canvas);
  }
  .bg-actions, .bg-softness-row { display: flex; align-items: center; gap: 4px; }
  .bg-actions { flex-wrap: wrap; }
  .bg-actions h2 { margin-right: auto; padding-right: 4px; font-size: 12px; font-weight: 650; }
  .bg-softness-row { gap: 8px; color: var(--muted); font-size: 12px; }
  .bg-softness-row label { white-space: nowrap; }
  #bg-softness-val { display: inline-block; min-width: 4ch; font-variant-numeric: tabular-nums; }
  #bg-softness-range { flex: 1; margin: 0; accent-color: var(--focus); }
  .avatar-controls { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
  .avatar-controls h2 { margin-right: auto; font-size: 12px; font-weight: 650; }
  .avatar-settings { display: flex; align-items: center; gap: 8px; }
  .avatar-setting { display: grid; justify-items: center; gap: 2px; color: var(--muted); font-size: 10px; }
  .avatar-setting .avatar { width: 32px; height: 32px; }
  .session-empty { font-size: 11px; color: var(--quiet); }
  .sessions-list { display: grid; gap: 4px; margin-top: 4px; }
  .session-row { padding: 4px 8px; background: var(--canvas); border-radius: 8px; }
  .session-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .session-label { display: grid; min-width: 0; font-size: 11px; color: var(--muted); }
  .session-label :is(strong, span) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .session-label strong { color: var(--text); }
  .rooms-heading, .room-title, .room-actions { display: flex; align-items: center; gap: 4px; }
  .rooms-heading { justify-content: space-between; flex-wrap: wrap; }
  .room-actions { flex: none; }
  .rooms-heading button, .room-actions button { min-height: 22px; padding: 0 6px; font-size: 11px; }
  .room-current { flex: none; padding: 0 5px; border-radius: 999px; background: var(--hover); font-size: 10px; }
  .context-meter { display: block; width: 100%; height: 8px; margin-top: 4px; accent-color: var(--focus); }
  .banner {
    flex: none;
    padding: 4px 12px;
    border-bottom: 1px solid var(--border-soft);
    background: var(--surface);
    color: var(--muted);
    font-size: 12px;
    overflow-wrap: anywhere;
  }
  .banner.ok { color: var(--positive); }
  .banner.error { color: var(--negative); }

  .chat-stage {
    position: relative;
    flex: 1;
    min-height: 0;
    overflow: hidden;
    isolation: isolate;
  }
  .chat-bg-layer {
    position: absolute;
    inset: -16px;
    background-size: cover;
    background-position: center;
    background-repeat: no-repeat;
    filter: blur(var(--chat-bg-blur, 0px));
    opacity: 0;
    transition: opacity 180ms ease;
    pointer-events: none;
  }
  .chat-stage.has-custom-bg .chat-bg-layer { opacity: 1; }
  .chat-bg-veil {
    position: absolute;
    inset: 0;
    background: var(--canvas);
    opacity: 0;
    pointer-events: none;
  }
  .chat-stage.has-custom-bg .chat-bg-veil { opacity: var(--chat-bg-veil-opacity, 0.35); }
  #chat-stream {
    position: relative;
    z-index: 1;
    height: 100%;
    overflow-y: auto;
    overflow-anchor: none;
    scrollbar-color: var(--border) transparent;
    padding: 12px;
  }
  #chat-history, #live-jobs { display: grid; gap: 12px; max-width: 720px; margin: 0 auto; }
  #chat-history:not(:empty) + #live-jobs:not(:empty) { margin-top: 12px; }
  .timestamp, .chat-empty, .system-message { text-align: center; color: var(--quiet); font-size: 11px; }
  .chat-stage.has-custom-bg :is(.sender-name, .timestamp) {
    padding: 0 6px;
    border-radius: 6px;
    background: color-mix(in srgb, var(--surface) 78%, transparent);
  }
  .chat-stage.has-custom-bg .timestamp { justify-self: center; }
  .chat-empty { padding: 16px 0; }
  .system-message span { display: inline-block; border-radius: 999px; padding: 4px 8px; background: var(--hover); overflow-wrap: anywhere; }
  .whip-notice { max-width: 720px; margin: 8px auto 0; }
  .message { display: flex; align-items: flex-start; gap: 8px; min-width: 0; }
  .message-user { flex-direction: row-reverse; }
  .avatar {
    display: grid;
    place-items: center;
    width: 36px;
    height: 36px;
    flex: none;
    border: 1px solid var(--border-soft);
    border-radius: 8px;
    padding: 0;
    overflow: hidden;
    color: var(--white);
    background: var(--surface);
  }
  .avatar svg { width: 20px; height: 20px; }
  .avatar img { display: block; width: 100%; height: 100%; object-fit: cover; user-select: none; }
  .avatar-gemini, .avatar-gemini:hover:enabled { background: var(--gemini); }
  .avatar-codex, .avatar-codex:hover:enabled { background: var(--codex); }
  .avatar-codex { user-select: none; }
  .avatar.has-img, .avatar.has-img:hover:enabled { background: #fff; }
  button.avatar:hover:enabled { filter: brightness(1.06); }
  .avatar-codex.overheated {
    position: relative;
    border-color: #f16b52;
    box-shadow: 0 0 0 2px color-mix(in srgb, #f16b52 44%, transparent);
  }
  .avatar-codex.overheated::after {
    position: absolute;
    inset: 0;
    background: linear-gradient(0deg, #f16b5240, transparent 75%);
    pointer-events: none;
    content: '';
  }
  .avatar.whip-hit { animation: whip-shake 360ms ease-out; }
  .avatar.pet-hit { animation: pet-bounce 360ms ease-out; }
  @keyframes whip-shake {
    0%, 100% { transform: translateX(0) rotate(0) scale(1); }
    18% { transform: translateX(-4px) rotate(-9deg) scale(0.96); }
    38% { transform: translateX(4px) rotate(8deg) scale(1.05); }
    60% { transform: translateX(-4px) rotate(-5deg) scale(0.98); }
    80% { transform: translateX(0) rotate(3deg) scale(1.02); }
  }
  @keyframes pet-bounce {
    0%, 100% { transform: translateY(0) scale(1); }
    24% { transform: translateY(2px) scale(1.12, 0.88); }
    54% { transform: translateY(-4px) scale(0.91, 1.11); }
    78% { transform: translateY(1px) scale(1.04, 0.97); }
  }
  .whip-pop, .pet-pop {
    position: fixed;
    inset: 0 auto auto 0;
    z-index: 20;
    pointer-events: none;
    max-width: calc(100% - 8px);
    padding: 4px 8px;
    border-radius: 8px;
    background: var(--surface);
    color: var(--warning);
    font-size: 12px;
    font-weight: 700;
    text-align: center;
    overflow-wrap: anywhere;
    transform: translate(-50%, -50%);
    animation: interaction-pop-rise 750ms ease-out forwards;
  }
  .pet-pop { background: #ede9fe; color: #4c1d95; }
  :root[data-theme="dark"] .pet-pop { background: #33265b; color: #ddd6fe; }
  @keyframes interaction-pop-rise {
    0% { opacity: 1; }
    100% { transform: translate(-50%, calc(-50% - 24px)); opacity: 0; }
  }
  .avatar-user { color: var(--text); background: var(--hover); font-size: 12px; font-weight: 650; }
  .message-content { min-width: 0; max-width: min(calc(100% - 44px), 600px); }
  .message-user .message-content { max-width: min(calc(100% - 52px), 500px); }
  .message-heading { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px; margin-bottom: 4px; }
  .sender-name { font-size: 12px; font-weight: 650; }
  .sender-meta, .message-tag { font-size: 11px; color: var(--quiet); }
  .message-tag { padding: 0 4px; border-radius: 4px; background: var(--hover); }
  .bubble {
    position: relative;
    display: grid;
    gap: 8px;
    padding: 8px 12px;
    border: 1px solid var(--border-soft);
    border-radius: 4px 12px 12px 12px;
    background: var(--surface);
    overflow-wrap: anywhere;
  }
  .message-user .bubble {
    border-radius: 12px 4px 12px 12px;
    border-color: var(--user-border);
    background: var(--user-bg);
    color: var(--user-fg);
  }
  .msg-hover-actions {
    position: absolute;
    z-index: 1;
    inset-inline-end: 0;
    inset-block-end: 0;
    display: flex;
    gap: 2px;
    padding: 2px;
    border: 1px solid var(--border-soft);
    border-radius: 7px;
    background: var(--surface);
    color: var(--muted);
    opacity: 0;
    pointer-events: none;
    transform: translateY(50%);
  }
  .message:hover .msg-hover-actions, .message:focus-within .msg-hover-actions { opacity: 1; pointer-events: auto; }
  .msg-hover-actions button { min-height: 18px; padding: 0 5px; border: 0; border-radius: 4px; font-size: 11px; }
  .msg-quote {
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    padding: 3px 6px;
    border-inline-start: 2px solid var(--border);
    border-radius: 4px;
    background: var(--canvas);
    color: var(--muted);
    font-size: 11px;
  }
  .message-user .msg-quote {
    border-color: color-mix(in srgb, currentColor 32%, transparent);
    background: color-mix(in srgb, currentColor 9%, transparent);
    color: inherit;
  }
  .prose { min-width: 0; }
  .prose > :not(.addressed-to) + :is(p, ul, ol, .code-block) { margin-top: 8px; }
  .prose > .addressed-to + p { display: inline; }
  .prose :is(ul, ol) { margin: 0; padding-inline-start: 24px; }
  .prose li + li { margin-top: 4px; }
  .prose code { font-family: var(--font-code); }
  .prose :not(pre) > code {
    padding: 0 4px;
    border-radius: 4px;
    background: var(--code-bg);
    color: var(--code-fg);
    white-space: break-spaces;
  }
  .code-block {
    min-width: 0;
    border: 1px solid var(--code-border);
    border-radius: 8px;
    overflow: hidden;
    background: var(--code-bg);
    color: var(--code-fg);
  }
  .code-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    padding: 4px 8px;
    border-bottom: 1px solid var(--code-border);
    font: 11px var(--font-code);
  }
  .code-head span { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .code-block pre { margin: 0; padding: 8px; overflow-x: auto; font-size: 12px; overflow-wrap: normal; }
  .copy-code-btn, .msg-images button {
    border-color: var(--code-border);
    background: var(--code-bg);
    color: var(--code-fg);
    font: 11px var(--font-ui);
  }
  .copy-code-btn:hover:enabled, .msg-images button:hover:enabled { background: var(--code-hover); }
  .copy-code-btn:disabled { opacity: 1; }
  .msg-images { display: flex; gap: 4px; flex-wrap: wrap; }
  .msg-images button { display: flex; align-items: center; gap: 4px; border-radius: 999px; }
  .msg-images svg { width: 12px; height: 12px; }
  .mention { color: var(--link); font-weight: 650; }
  .message-user .mention { color: inherit; }
  .addressed-to { margin-right: 8px; font-size: 12px; font-weight: 650; }

  .msg-detail { font-size: 12px; color: var(--muted); min-width: 0; }
  .msg-detail summary { width: fit-content; }
  .details-body, .plan-list {
    display: grid;
    gap: 4px;
    margin-top: 4px;
    padding: 4px 8px;
    border-radius: 8px;
    background: var(--canvas);
  }
  .plan-list { margin: 0; list-style: none; font-size: 12px; }
  .plan-list li, .telemetry-row { display: flex; gap: 8px; }
  .plan-mark { flex: none; color: var(--quiet); }
  .plan-mark.done { color: var(--positive); }
  .plan-mark.current { color: var(--link); }
  .telemetry-row { justify-content: space-between; color: var(--quiet); font-size: 11px; }
  .running-heading { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 4px 12px; }
  .running-heading .live-status { background: var(--canvas); border-radius: 999px; padding: 4px 8px; }
  .overheat-badge {
    margin-inline-end: auto;
    padding: 2px 6px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--negative) 12%, var(--surface));
    color: var(--negative);
    font-size: 11px;
    white-space: nowrap;
  }
  .running-actions { display: flex; align-items: center; gap: 4px; }
  .whip-btn { display: inline-flex; align-items: center; gap: 4px; color: var(--warning); }
  .whip-btn:active { transform: scale(0.95); }
  .job-title { font-weight: 600; }
  .live-notes {
    display: grid;
    gap: 3px;
    padding: 0 0 0 8px;
    border-inline-start: 2px solid var(--border);
    list-style: none;
    color: var(--muted);
    font-size: 12px;
    white-space: pre-line;
  }
  .cancel-btn { color: var(--negative); }
  .files-box { min-width: 0; border: 1px solid var(--border-soft); border-radius: 8px; overflow: hidden; }
  .files-heading, .file-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 4px 8px; }
  .files-heading { font-size: 12px; background: var(--canvas); }
  .file-row { width: 100%; border: 0; border-top: 1px solid var(--border-soft); border-radius: 0; text-align: left; }
  .file-path { overflow: hidden; text-overflow: ellipsis; font: 11px var(--font-code); }
  .diff-counts { display: flex; gap: 4px; flex: none; font: 11px var(--font-code); }
  .diff-add { color: var(--positive); }
  .diff-del { color: var(--negative); }
  .result-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; padding-top: 4px; border-top: 1px solid var(--border-soft); }
  .result-meta { margin-right: auto; color: var(--quiet); font-size: 11px; }
  .result-actions button { color: var(--link); font-size: 11px; }

  .bottom-dock { bottom: 0; display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; padding: 8px 12px; border-top: 1px solid var(--border-soft); }
  .slash-menu {
    position: absolute;
    inset-inline: 12px;
    bottom: calc(100% + 4px);
    max-height: min(240px, 40dvh);
    overflow: auto;
    padding: 4px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--surface);
    box-shadow: 0 6px 20px #0002;
  }
  .slash-option { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; padding: 5px 8px; border-radius: 5px; cursor: pointer; }
  .slash-option[aria-selected="true"], .slash-option:hover { background: var(--hover); }
  .slash-option span, .slash-empty { color: var(--muted); font-size: 12px; }
  .slash-empty { padding: 5px 8px; }
  .composer-toolbar, .dock-footer { justify-content: space-between; flex-wrap: wrap; }
  .recipient { display: flex; align-items: center; gap: 4px; border-radius: 999px; }
  .recipient[aria-pressed="true"] { border-color: var(--accent); background: var(--canvas); color: var(--positive); font-weight: 650; }
  .steer-dot { color: var(--accent); }
  .toggle-label { font-size: 11px; color: var(--muted); white-space: nowrap; }
  .toggle-label input { margin: 0; accent-color: var(--positive); }
  .pending-images { display: flex; flex-wrap: wrap; gap: 8px; }
  .thumb-chip {
    position: relative;
    width: 44px;
    height: 44px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--canvas);
  }
  .thumb-chip img { display: block; width: 100%; height: 100%; object-fit: cover; border-radius: 8px; }
  .thumb-chip button {
    position: absolute;
    top: 0;
    right: 0;
    display: grid;
    place-items: center;
    width: 16px;
    height: 16px;
    min-height: 16px;
    padding: 0;
    border: 0;
    border-radius: 4px;
    background: #21262e;
    color: #fff;
    font-size: 14px;
    line-height: 1;
  }
  .thumb-chip button:hover:enabled { background: #39414d; }
  .reply-quote-bar {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    padding: 2px 4px 2px 8px;
    border-inline-start: 2px solid var(--border);
    border-radius: 4px;
    background: var(--canvas);
    color: var(--muted);
    font-size: 11px;
  }
  #reply-quote-text { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  #reply-quote-clear {
    flex: none;
    display: grid;
    place-items: center;
    width: 20px;
    height: 20px;
    min-height: 20px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--muted);
    font-size: 14px;
    line-height: 1;
  }
  #reply-quote-clear:hover:enabled { background: var(--hover); color: var(--text); }
  .composer-box {
    display: flex;
    align-items: flex-end;
    gap: 8px;
    padding: 4px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--canvas);
  }
  .composer-box:focus-within { border-color: var(--focus); }
  .composer-box .icon-button { align-self: center; background: transparent; border-color: transparent; }
  .composer-box .icon-button:hover:enabled { background: var(--hover); }
  #composer-input {
    flex: 1;
    min-height: 28px;
    max-height: 80px;
    resize: none;
    padding: 4px;
    border: 0;
    outline: none;
    line-height: 20px;
    background: transparent;
  }
  #composer-input::placeholder { color: var(--quiet); }
  .send-btn { min-height: 28px; padding: 0 12px; border-color: transparent; background: var(--send-bg); color: var(--white); font-weight: 700; }
  .send-btn:hover:enabled { background: var(--send-hover); }
  #dock-meta { flex: 1 1 auto; min-width: 0; font-size: 11px; color: var(--quiet); overflow-wrap: anywhere; }
  .selector-group { margin-left: auto; }
  .selector-group select { max-width: 144px; border-radius: 999px; font-size: 11px; text-overflow: ellipsis; }

  @media (max-width: 450px) {
    .topbar, .workspace-drawer, .bottom-dock, #chat-stream { padding-left: 8px; padding-right: 8px; }
    .topbar { flex-wrap: wrap; }
    .top-controls { gap: 4px; }
    .brand { gap: 4px; }
    #room-select { max-width: 104px; }
    .workspace-button { max-width: 92px; }
    .workspace-fields select { max-width: 92px; }
    .selector-group select { max-width: 120px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .running .dot, .avatar.whip-hit, .avatar.pet-hit, .whip-pop, .pet-pop { animation: none; }
    .whip-btn:active { transform: none; }
    .chat-bg-layer { transition: none; }
  }
</style>
</head>
<body>
  <div id="app"></div>
  <script>${safeJs}</script>
</body>
</html>
`;

const bytes = Buffer.byteLength(html, 'utf8');
if (bytes >= 1_048_576) throw new Error(`build-ui: Monitor must stay below 1 MiB (${bytes} bytes)`);
mkdirSync(path.dirname(outFile), { recursive: true });
writeFileSync(outFile, html, 'utf8');
console.log(`Built ${outFile} (${bytes} bytes)`);
