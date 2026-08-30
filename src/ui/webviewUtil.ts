import * as vscode from 'vscode';

export function nonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  for (let i = 0; i < 32; i++) {
    out += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return out;
}

export interface WebviewShellOptions {
  webview: vscode.Webview;
  title: string;
  /** インライン CSS */
  style: string;
  /** インライン JS */
  script: string;
  /** body の中身 */
  body: string;
}

export function renderShell(opts: WebviewShellOptions): string {
  const n = nonce();
  const csp = [
    "default-src 'none'",
    `style-src 'nonce-${n}' ${opts.webview.cspSource}`,
    `script-src 'nonce-${n}'`,
    `font-src ${opts.webview.cspSource}`,
    `img-src ${opts.webview.cspSource} data:`
  ].join('; ');

  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${opts.title}</title>
<style nonce="${n}">${BASE_STYLE}${opts.style}</style>
</head>
<body>
${opts.body}
<script nonce="${n}">${opts.script}</script>
</body>
</html>`;
}

export const BASE_STYLE = `
:root {
  --gap: 8px;
  --radius: 6px;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  font-family: var(--vscode-font-family);
  font-size: var(--vscode-font-size);
  color: var(--vscode-foreground);
  background: var(--vscode-editor-background);
}
button {
  font-family: inherit;
  font-size: 12px;
  border: 1px solid var(--vscode-button-border, transparent);
  border-radius: var(--radius);
  background: var(--vscode-button-background);
  color: var(--vscode-button-foreground);
  padding: 5px 10px;
  cursor: pointer;
}
button:hover { background: var(--vscode-button-hoverBackground); }
button.secondary {
  background: var(--vscode-button-secondaryBackground);
  color: var(--vscode-button-secondaryForeground);
}
button.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
button:disabled { opacity: 0.5; cursor: default; }
input, textarea, select {
  font-family: inherit;
  font-size: var(--vscode-font-size);
  color: var(--vscode-input-foreground);
  background: var(--vscode-input-background);
  border: 1px solid var(--vscode-input-border, var(--vscode-panel-border));
  border-radius: var(--radius);
  padding: 6px 8px;
  width: 100%;
}
textarea { resize: vertical; }
input:focus, textarea:focus, select:focus {
  outline: 1px solid var(--vscode-focusBorder);
  border-color: var(--vscode-focusBorder);
}
pre, code {
  font-family: var(--vscode-editor-font-family, monospace);
  font-size: 12px;
}
pre {
  background: var(--vscode-textCodeBlock-background);
  border: 1px solid var(--vscode-panel-border);
  border-radius: var(--radius);
  padding: 8px;
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
}
a { color: var(--vscode-textLink-foreground); }
.muted { color: var(--vscode-descriptionForeground); }
.row { display: flex; align-items: center; gap: var(--gap); }
.spacer { flex: 1; }
.badge {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 10px;
  font-size: 10px;
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
}
details > summary { cursor: pointer; user-select: none; }
.scroll { overflow-y: auto; }
`;

/** Markdown を安全に最小限だけレンダリングする Webview 側スクリプト */
export const MARKDOWN_SCRIPT = `
function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
function renderMarkdown(text) {
  if (!text) { return ''; }
  const blocks = [];
  // コードブロックを退避
  let src = String(text).replace(/\\u0060\\u0060\\u0060([\\w-]*)\\n?([\\s\\S]*?)\\u0060\\u0060\\u0060/g, function (_m, lang, code) {
    blocks.push('<pre><code data-lang="' + escapeHtml(lang) + '">' + escapeHtml(code) + '</code></pre>');
    return '\\u0000BLOCK' + (blocks.length - 1) + '\\u0000';
  });
  src = escapeHtml(src);
  // インラインコード
  src = src.replace(/\\u0060([^\\u0060\\n]+)\\u0060/g, function (_m, c) { return '<code>' + c + '</code>'; });
  // 見出し
  src = src.replace(/^######\\s+(.*)$/gm, '<h6>$1</h6>')
           .replace(/^#####\\s+(.*)$/gm, '<h5>$1</h5>')
           .replace(/^####\\s+(.*)$/gm, '<h4>$1</h4>')
           .replace(/^###\\s+(.*)$/gm, '<h3>$1</h3>')
           .replace(/^##\\s+(.*)$/gm, '<h2>$1</h2>')
           .replace(/^#\\s+(.*)$/gm, '<h1>$1</h1>');
  // 強調
  src = src.replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>')
           .replace(/(^|[^*])\\*([^*\\n]+)\\*/g, '$1<em>$2</em>');
  // リンク
  src = src.replace(/\\[([^\\]]+)\\]\\((https?:\\/\\/[^)\\s]+)\\)/g, '<a href="$2">$1</a>');
  // リスト
  src = src.replace(/^\\s*[-*]\\s+(.*)$/gm, '<li>$1</li>');
  src = src.replace(/(<li>[\\s\\S]*?<\\/li>)(?!\\s*<li>)/g, function (m) { return '<ul>' + m + '</ul>'; });
  // 段落改行
  src = src.replace(/\\n{2,}/g, '</p><p>');
  src = '<p>' + src + '</p>';
  src = src.replace(/<p>\\s*<\\/p>/g, '');
  // コードブロック復元
  src = src.replace(/\\u0000BLOCK(\\d+)\\u0000/g, function (_m, i) { return blocks[Number(i)] || ''; });
  return src;
}
`;
