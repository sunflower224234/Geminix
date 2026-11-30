export function escHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

function renderInline(text) {
  const parts = escHtml(text).split(/(\x60[^\x60]+\x60|\*\*)/);
  let boldStart = -1;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === '**') {
      if (boldStart === -1) {
        boldStart = i;
      } else {
        parts[boldStart] = '<strong>';
        parts[i] = '</strong>';
        boldStart = -1;
      }
    } else if (i % 2 === 1) {
      parts[i] = '<code>' + part.slice(1, -1) + '</code>';
    } else {
      parts[i] = part.replace(/@(哈基米|啥子龙)/g, '<span class="mention">@$1</span>');
    }
  }
  return parts.join('');
}

function renderCode(language, lines) {
  const code = escHtml(lines.join('\n'));
  return '<div class="code-block"><div class="code-head"><span>' + escHtml(language) +
    '</span><button type="button" class="copy-code-btn" data-copy-code="' + code +
    '">复制</button></div><pre><code>' + code + '</code></pre></div>';
}

export function renderMarkdown(text) {
  const blocks = [];
  let tag;
  let language;
  let lines = [];
  const flush = () => {
    if (language !== undefined) {
      blocks.push(renderCode(language, lines));
      language = undefined;
    } else if (lines.length) {
      const body = tag === 'p' ? lines.join('<br>') : '<li>' + lines.join('</li><li>') + '</li>';
      blocks.push('<' + tag + '>' + body + '</' + tag + '>');
    }
    lines = [];
  };
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (language !== undefined) {
      if (/^\x60{3}[ \t]*$/.test(line)) flush();
      else lines.push(line);
      continue;
    }
    const fence = /^\x60{3}([^\x60]*)$/.exec(line);
    if (fence || !line.trim()) {
      flush();
      if (fence) language = fence[1].trim();
      continue;
    }
    const list = /^\s*(?:([-*])|\d+\.)[ \t]+(.+)$/.exec(line);
    const nextTag = list ? (list[1] ? 'ul' : 'ol') : 'p';
    if (nextTag !== tag) flush();
    tag = nextTag;
    lines.push(renderInline(list ? list[2] : line));
  }
  flush();
  return blocks.join('');
}
