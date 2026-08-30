import * as vscode from 'vscode';
import { log } from '../core/logger';
import { PRODUCT_NAME } from '../runtime/models';
import type { RuntimeManager } from '../runtime/runtimeManager';
import type { ChatService } from '../chat/chatService';
import type { SwarmManager } from '../swarm/swarmManager';
import { MARKDOWN_SCRIPT, renderShell } from './webviewUtil';

interface InboundMessage {
  type: string;
  text?: string;
  agents?: number;
}

/**
 * サイドバーのチャットビュー。
 * - Qwen3.8 Max と直接会話できる
 * - 思考 (<think>) を折りたたみで閲覧できる
 * - 自動継続やツール利用の状況が通知として流れる
 * - そのままスウォームへタスクを投げられる
 */
export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'qwen38max.chatView';
  private view: vscode.WebviewView | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly chat: ChatService,
    private readonly runtime: RuntimeManager,
    private readonly swarm: SwarmManager
  ) {
    this.runtime.onDidChangeStatus((st) => {
      this.post({ type: 'runtime', status: st });
    });
  }

  public resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [this.extensionUri]
    };
    view.webview.html = this.html(view.webview);

    view.webview.onDidReceiveMessage(async (msg: InboundMessage) => {
      try {
        await this.handle(msg);
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        log.error('chatView', text);
        this.post({ type: 'error', text });
      }
    });

    this.post({ type: 'runtime', status: this.runtime.getStatus() });
    this.post({ type: 'ready' });
  }

  public reveal(): void {
    void vscode.commands.executeCommand('qwen38max.chatView.focus');
  }

  private post(msg: unknown): void {
    void this.view?.webview.postMessage(msg);
  }

  /** 外部 (コマンド) からプロンプトを送り込む */
  public async sendExternal(text: string): Promise<void> {
    this.post({ type: 'external_input', text });
    await this.handle({ type: 'send', text });
  }

  private async handle(msg: InboundMessage): Promise<void> {
    switch (msg.type) {
      case 'send': {
        const text = (msg.text ?? '').trim();
        if (!text) {
          return;
        }
        await this.runChat(text);
        return;
      }
      case 'stop':
        this.chat.cancel();
        return;
      case 'new_session':
        this.chat.createSession();
        this.post({ type: 'cleared' });
        return;
      case 'setup_runtime':
        await vscode.commands.executeCommand('qwen38max.setupRuntime');
        return;
      case 'open_swarm':
        await vscode.commands.executeCommand('qwen38max.openSwarm');
        return;
      case 'to_swarm': {
        const text = (msg.text ?? '').trim();
        if (!text) {
          return;
        }
        if (this.swarm.isRunning()) {
          this.swarm.injectTask(text.slice(0, 60), text);
          this.post({ type: 'notice', text: 'スウォームに追加タスクを投入しました。' });
        } else {
          await this.swarm.start({ objective: text, agentCount: msg.agents });
          this.post({ type: 'notice', text: 'スウォームを開始しました。監視パネルを開きます。' });
        }
        await vscode.commands.executeCommand('qwen38max.openSwarm');
        return;
      }
      case 'show_logs':
        log.show();
        return;
      default:
        return;
    }
  }

  private async runChat(text: string): Promise<void> {
    this.post({ type: 'user', text });
    this.post({ type: 'assistant_start' });

    // ランタイム未準備なら準備状況を通知しながら待つ
    if (!this.runtime.getStatus().ready) {
      this.post({
        type: 'notice',
        text: `${PRODUCT_NAME} を端末内で準備しています (初回のみ時間がかかります)…`
      });
      try {
        await this.runtime.ensureReady((m) => this.post({ type: 'notice', text: m }));
      } catch (err) {
        const m = err instanceof Error ? err.message : String(err);
        this.post({ type: 'error', text: m });
        this.post({ type: 'assistant_end' });
        return;
      }
    }

    try {
      await this.chat.send(text, {
        onReasoning: (d) => this.post({ type: 'reasoning', text: d }),
        onContent: (d) => this.post({ type: 'content', text: d }),
        onTool: (name, args) => this.post({ type: 'tool', name, args }),
        onToolResult: (name, summary, ok) =>
          this.post({ type: 'tool_result', name, text: summary, ok }),
        onNotice: (t) => this.post({ type: 'notice', text: t }),
        onCompacted: (rec) =>
          this.post({
            type: 'compacted',
            round: rec.round,
            before: rec.tokensBefore,
            after: rec.tokensAfter,
            folded: rec.messagesFolded,
            method: rec.method,
            summary: rec.summary
          }),
        onError: (t) => this.post({ type: 'error', text: t })
      });
    } catch (err) {
      const m = err instanceof Error ? err.message : String(err);
      this.post({ type: 'error', text: m });
    } finally {
      this.post({ type: 'assistant_end' });
    }
  }

  private html(webview: vscode.Webview): string {
    const body = `
<div id="app">
  <div id="topbar" class="row">
    <span id="rt-dot" class="dot"></span>
    <span id="rt-text" class="muted">初期化中…</span>
    <span class="spacer"></span>
    <button id="btn-setup" class="secondary" title="ランタイムとモデルを端末内に用意します">初回セットアップ</button>
    <button id="btn-swarm" class="secondary" title="最大1000体で並列作業">スウォーム</button>
    <button id="btn-new" class="secondary" title="新しい会話">新規</button>
  </div>

  <div id="log" class="scroll"></div>

  <div id="composer">
    <div class="row" id="quick">
      <button class="chip" data-tpl="このワークスペースの構成を調べて説明して">構成を調べる</button>
      <button class="chip" data-tpl="次の要件で新しいプロジェクトを作って: ">プロジェクト作成</button>
      <button class="chip" data-tpl="最新情報をWeb検索して調べて: ">最新情報を検索</button>
    </div>
    <textarea id="input" rows="3" placeholder="${PRODUCT_NAME} に依頼する… (Enter で送信 / Shift+Enter で改行)"></textarea>
    <div class="row">
      <label class="muted row" style="gap:4px;">
        <span>スウォーム体数</span>
        <input id="agents" type="number" min="1" max="1000" value="8" style="width:70px;">
      </label>
      <span class="spacer"></span>
      <button id="btn-toswarm" class="secondary" title="この依頼を最大1000体のスウォームに実行させます">スウォームで実行</button>
      <button id="btn-stop" class="secondary" disabled>停止</button>
      <button id="btn-send">送信</button>
    </div>
  </div>
</div>`;

    const style = `
#app { display: flex; flex-direction: column; height: 100vh; }
#topbar {
  padding: 6px 8px;
  border-bottom: 1px solid var(--vscode-panel-border);
  flex: 0 0 auto;
  flex-wrap: wrap;
}
.dot {
  width: 8px; height: 8px; border-radius: 50%;
  background: var(--vscode-charts-red);
  flex: 0 0 auto;
}
.dot.ready { background: var(--vscode-charts-green); }
.dot.busy { background: var(--vscode-charts-yellow); }
#log { flex: 1 1 auto; padding: 8px; }
#composer {
  flex: 0 0 auto;
  padding: 8px;
  border-top: 1px solid var(--vscode-panel-border);
  display: flex; flex-direction: column; gap: 6px;
}
#quick { flex-wrap: wrap; }
.chip {
  font-size: 11px; padding: 2px 8px;
  background: var(--vscode-badge-background);
  color: var(--vscode-badge-foreground);
  border: none;
}
.msg { margin-bottom: 10px; border-radius: var(--radius); padding: 7px 9px; }
.msg.user {
  background: var(--vscode-textBlockQuote-background);
  border-left: 3px solid var(--vscode-charts-blue);
}
.msg.assistant { background: transparent; padding-left: 0; }
.msg .who { font-size: 10px; font-weight: 600; opacity: 0.75; margin-bottom: 3px; letter-spacing: .04em; }
.msg .content p { margin: 0 0 6px; }
.msg .content h1, .msg .content h2, .msg .content h3 { font-size: 1.03em; margin: 8px 0 4px; }
.msg .content ul { margin: 4px 0; padding-left: 18px; }
.think {
  margin: 4px 0 6px;
  border: 1px dashed var(--vscode-panel-border);
  border-radius: var(--radius);
  padding: 4px 7px;
  font-size: 11px;
  color: var(--vscode-descriptionForeground);
}
.think pre { background: transparent; border: none; padding: 0; margin: 4px 0 0; font-size: 11px; }
.notice, .toolline, .errline {
  font-size: 11px; margin: 3px 0; padding: 3px 7px;
  border-radius: var(--radius);
}
.notice { background: var(--vscode-editorWidget-background); color: var(--vscode-descriptionForeground); }
.toolline { background: var(--vscode-editorWidget-background); }
.toolline .name { font-weight: 600; }
.toolline.ng { border-left: 2px solid var(--vscode-charts-red); }
.toolline.ok { border-left: 2px solid var(--vscode-charts-green); }
.errline { background: var(--vscode-inputValidation-errorBackground); color: var(--vscode-errorForeground); }
.compacted {
  font-size: 11px; margin: 8px 0; padding: 6px 8px;
  border-radius: var(--radius);
  background: var(--vscode-editorWidget-background);
  border-left: 3px solid var(--vscode-charts-blue);
}
.compacted .head { font-weight: 600; color: var(--vscode-foreground); }
.compacted .stat { color: var(--vscode-descriptionForeground); margin-top: 2px; }
.compacted details { margin-top: 5px; }
.compacted summary { cursor: pointer; color: var(--vscode-textLink-foreground); }
.compacted pre {
  white-space: pre-wrap; margin: 5px 0 0; font-size: 11px;
  max-height: 320px; overflow: auto;
}
.cursor::after { content: '▋'; opacity: .55; animation: blink 1s steps(2) infinite; }
@keyframes blink { 50% { opacity: 0; } }
.empty { text-align: center; padding: 24px 12px; }
.empty h3 { margin: 0 0 6px; font-size: 13px; }
.empty ul { text-align: left; display: inline-block; font-size: 11px; }
`;

    const script = `
${MARKDOWN_SCRIPT}
(function () {
  const vscodeApi = acquireVsCodeApi();
  const logEl = document.getElementById('log');
  const inputEl = document.getElementById('input');
  const sendBtn = document.getElementById('btn-send');
  const stopBtn = document.getElementById('btn-stop');
  const agentsEl = document.getElementById('agents');
  const rtDot = document.getElementById('rt-dot');
  const rtText = document.getElementById('rt-text');

  let current = null;   // { contentEl, thinkEl, thinkPre, raw, reasoning }
  let busy = false;

  function showEmpty() {
    logEl.innerHTML =
      '<div class="empty muted">' +
      '<h3>${PRODUCT_NAME} — 端末内で完全無料で動作</h3>' +
      '<ul>' +
      '<li>初回に自動でランタイムとモデルを端末へ用意します</li>' +
      '<li>Web検索で数分前の最新情報まで調べられます</li>' +
      '<li>文字数上限に達しても自動で続きを生成します</li>' +
      '<li>「スウォームで実行」で最大1000体が分担・相談します</li>' +
      '</ul></div>';
  }
  showEmpty();

  function atBottom() {
    return logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 60;
  }
  function scrollToEnd(force) {
    if (force || atBottom()) { logEl.scrollTop = logEl.scrollHeight; }
  }
  function clearEmpty() {
    const e = logEl.querySelector('.empty');
    if (e) { e.remove(); }
  }

  function addUser(text) {
    clearEmpty();
    const div = document.createElement('div');
    div.className = 'msg user';
    div.innerHTML = '<div class="who">あなた</div><div class="content"></div>';
    div.querySelector('.content').textContent = text;
    logEl.appendChild(div);
    scrollToEnd(true);
  }

  function addLine(cls, text) {
    clearEmpty();
    const div = document.createElement('div');
    div.className = cls;
    div.textContent = text;
    logEl.appendChild(div);
    scrollToEnd();
  }

  function startAssistant() {
    clearEmpty();
    const div = document.createElement('div');
    div.className = 'msg assistant';
    div.innerHTML =
      '<div class="who">${PRODUCT_NAME}</div>' +
      '<details class="think" style="display:none"><summary>思考を見る</summary><pre></pre></details>' +
      '<div class="content cursor"></div>';
    logEl.appendChild(div);
    current = {
      root: div,
      thinkEl: div.querySelector('.think'),
      thinkPre: div.querySelector('.think pre'),
      contentEl: div.querySelector('.content'),
      raw: '',
      reasoning: ''
    };
    scrollToEnd(true);
  }

  function endAssistant() {
    if (current) {
      current.contentEl.classList.remove('cursor');
      if (!current.raw.trim() && !current.reasoning.trim()) {
        current.contentEl.innerHTML = '<span class="muted">(応答なし)</span>';
      }
    }
    current = null;
    busy = false;
    sendBtn.disabled = false;
    stopBtn.disabled = true;
    rtDot.classList.remove('busy');
  }

  function onReasoning(text) {
    if (!current) { startAssistant(); }
    current.reasoning += text;
    current.thinkEl.style.display = '';
    current.thinkPre.textContent = current.reasoning;
    scrollToEnd();
  }

  function onContent(text) {
    if (!current) { startAssistant(); }
    current.raw += text;
    current.contentEl.innerHTML = renderMarkdown(current.raw);
    current.contentEl.classList.add('cursor');
    scrollToEnd();
  }

  function doSend() {
    const text = inputEl.value.trim();
    if (!text || busy) { return; }
    inputEl.value = '';
    busy = true;
    sendBtn.disabled = true;
    stopBtn.disabled = false;
    rtDot.classList.add('busy');
    vscodeApi.postMessage({ type: 'send', text: text });
  }

  sendBtn.addEventListener('click', doSend);
  stopBtn.addEventListener('click', function () {
    vscodeApi.postMessage({ type: 'stop' });
  });
  document.getElementById('btn-new').addEventListener('click', function () {
    vscodeApi.postMessage({ type: 'new_session' });
  });
  document.getElementById('btn-setup').addEventListener('click', function () {
    vscodeApi.postMessage({ type: 'setup_runtime' });
  });
  document.getElementById('btn-swarm').addEventListener('click', function () {
    vscodeApi.postMessage({ type: 'open_swarm' });
  });
  document.getElementById('btn-toswarm').addEventListener('click', function () {
    const text = inputEl.value.trim();
    if (!text) {
      addLine('notice', '依頼内容を入力してから「スウォームで実行」を押してください。');
      return;
    }
    inputEl.value = '';
    addUser('[スウォームへ] ' + text);
    vscodeApi.postMessage({
      type: 'to_swarm',
      text: text,
      agents: Number(agentsEl.value) || 8
    });
  });
  Array.prototype.forEach.call(document.querySelectorAll('.chip'), function (btn) {
    btn.addEventListener('click', function () {
      inputEl.value = btn.getAttribute('data-tpl');
      inputEl.focus();
      inputEl.setSelectionRange(inputEl.value.length, inputEl.value.length);
    });
  });
  inputEl.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      doSend();
    }
  });

  window.addEventListener('message', function (event) {
    const m = event.data;
    switch (m.type) {
      case 'user': addUser(m.text); break;
      case 'assistant_start': startAssistant(); break;
      case 'assistant_end': endAssistant(); break;
      case 'reasoning': onReasoning(m.text); break;
      case 'content': onContent(m.text); break;
      case 'notice': addLine('notice', m.text); break;
      case 'compacted': {
        clearEmpty();
        const pct = m.before > 0 ? Math.round(((m.before - m.after) / m.before) * 100) : 0;
        const div = document.createElement('div');
        div.className = 'compacted';
        div.innerHTML =
          '<div class="head"></div><div class="stat"></div>' +
          '<details><summary>要約の全文を見る</summary><pre></pre></details>';
        div.querySelector('.head').textContent =
          '📦 コンテキストが上限に達したため、これまでの会話を自動要約しました (第' + m.round + '回)';
        div.querySelector('.stat').textContent =
          m.before.toLocaleString() + ' → ' + m.after.toLocaleString() +
          ' トークン (-' + pct + '%) / ' + m.folded + '件を圧縮 / ' +
          (m.method === 'llm' ? 'Qwen3.8 による要約' : '機械的圧縮') +
          ' — 作業はこのまま自動で続きます';
        div.querySelector('pre').textContent = m.summary || '';
        logEl.appendChild(div);
        scrollToEnd(true);
        break;
      }
      case 'error': addLine('errline', m.text); endAssistant(); break;
      case 'tool': {
        clearEmpty();
        const div = document.createElement('div');
        div.className = 'toolline';
        div.innerHTML = '<span class="name"></span> <span class="args muted"></span>';
        div.querySelector('.name').textContent = '⚙ ' + m.name;
        let args = m.args || '';
        if (args.length > 220) { args = args.slice(0, 220) + '…'; }
        div.querySelector('.args').textContent = args;
        logEl.appendChild(div);
        scrollToEnd();
        break;
      }
      case 'tool_result': {
        addLine('toolline ' + (m.ok ? 'ok' : 'ng'), (m.ok ? '✔ ' : '✖ ') + m.name + ': ' + (m.text || ''));
        break;
      }
      case 'cleared': showEmpty(); endAssistant(); break;
      case 'external_input': inputEl.value = ''; break;
      case 'runtime': {
        const st = m.status || {};
        rtDot.classList.toggle('ready', !!st.ready);
        let label = st.ready
          ? (st.backend || '') + ' / ' + (st.model || '')
          : (st.detail || '未準備');
        if (st.installing) { label = st.detail || '準備中…'; }
        rtText.textContent = label;
        rtText.title = (st.detail || '') + (st.baseUrl ? ' @ ' + st.baseUrl : '');
        break;
      }
      default: break;
    }
  });
})();
`;

    return renderShell({ webview, title: `${PRODUCT_NAME} チャット`, style, script, body });
  }
}
