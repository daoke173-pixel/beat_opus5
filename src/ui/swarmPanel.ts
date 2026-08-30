import * as vscode from 'vscode';
import { log } from '../core/logger';
import { PRODUCT_NAME } from '../runtime/models';
import type { SwarmEvent, SwarmSnapshot } from '../core/types';
import type { SwarmEventBus } from '../swarm/eventBus';
import type { SwarmManager } from '../swarm/swarmManager';
import { renderShell } from './webviewUtil';

interface Inbound {
  type: string;
  objective?: string;
  agents?: number;
  agentId?: string;
  topic?: string;
}

/**
 * スウォーム監視パネル。
 * - 全エージェントの状態を一覧表示
 * - 思考 (thought) / エージェント間会話 (message, consult) / ツール利用をライブ表示
 * - 特定エージェントに絞り込んで、その思考だけを追える
 * - 稼働中でも追加タスクを投入できる
 */
export class SwarmPanel {
  private static instance: SwarmPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  /** UI へ送るイベントのバッファ (高頻度更新を間引く) */
  private queue: SwarmEvent[] = [];
  private flushTimer: NodeJS.Timeout | undefined;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly swarm: SwarmManager,
    private readonly bus: SwarmEventBus
  ) {
    this.panel.webview.html = this.html(this.panel.webview);

    this.disposables.push(
      this.panel.webview.onDidReceiveMessage(async (msg: Inbound) => {
        try {
          await this.handle(msg);
        } catch (err) {
          const text = err instanceof Error ? err.message : String(err);
          log.error('swarmPanel', text);
          void this.panel.webview.postMessage({ type: 'error', text });
        }
      })
    );

    this.disposables.push(
      this.bus.onEvent((ev) => {
        this.queue.push(ev);
        this.scheduleFlush();
      })
    );

    this.disposables.push(this.swarm.onDidChange((snap) => this.postSnapshot(snap)));

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

    void this.panel.webview.postMessage({ type: 'history', events: this.bus.history(300) });
    this.postSnapshot(this.swarm.snapshot());
  }

  public static show(
    extensionUri: vscode.Uri,
    swarm: SwarmManager,
    bus: SwarmEventBus
  ): SwarmPanel {
    if (SwarmPanel.instance) {
      SwarmPanel.instance.panel.reveal(vscode.ViewColumn.Active);
      return SwarmPanel.instance;
    }
    const panel = vscode.window.createWebviewPanel(
      'qwen38max.swarmPanel',
      `${PRODUCT_NAME} スウォーム`,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [extensionUri]
      }
    );
    SwarmPanel.instance = new SwarmPanel(panel, swarm, bus);
    return SwarmPanel.instance;
  }

  private scheduleFlush(): void {
    if (this.flushTimer) {
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      if (this.queue.length === 0) {
        return;
      }
      const batch = this.queue.splice(0, this.queue.length);
      void this.panel.webview.postMessage({ type: 'events', events: batch });
    }, 200);
  }

  private postSnapshot(snap: SwarmSnapshot): void {
    void this.panel.webview.postMessage({ type: 'snapshot', snapshot: snap });
  }

  /** 特定エージェントを UI で選択状態にする */
  public focusAgent(agentId: string): void {
    void this.panel.webview.postMessage({ type: 'focus_agent', agentId });
    this.panel.reveal(vscode.ViewColumn.Active);
  }

  private async handle(msg: Inbound): Promise<void> {
    switch (msg.type) {
      case 'start': {
        const objective = (msg.objective ?? '').trim();
        if (!objective) {
          void this.panel.webview.postMessage({
            type: 'error',
            text: '目標を入力してください。'
          });
          return;
        }
        await this.swarm.start({ objective, agentCount: msg.agents });
        return;
      }
      case 'stop':
        await this.swarm.stop();
        return;
      case 'reset':
        await this.swarm.reset();
        this.bus.clear();
        void this.panel.webview.postMessage({ type: 'cleared' });
        return;
      case 'inject': {
        const text = (msg.objective ?? '').trim();
        if (!text) {
          return;
        }
        this.swarm.injectTask(text.slice(0, 60), text);
        return;
      }
      case 'consult': {
        const topic = (msg.topic ?? '').trim();
        if (!topic) {
          return;
        }
        const n = Math.max(2, Math.min(12, msg.agents ?? 4));
        void this.swarm
          .runConsultRound(topic, n)
          .catch((err) => log.warn('swarmPanel', '相談失敗', err));
        return;
      }
      case 'show_logs':
        log.show();
        return;
      default:
        return;
    }
  }

  public dispose(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
    }
    while (this.disposables.length) {
      this.disposables.pop()?.dispose();
    }
    SwarmPanel.instance = undefined;
  }

  private html(webview: vscode.Webview): string {
    const body = `
<div id="app">
  <header id="hdr">
    <div class="row">
      <strong>${PRODUCT_NAME} スウォーム</strong>
      <span id="status" class="badge">停止中</span>
      <span class="spacer"></span>
      <span id="counts" class="muted"></span>
      <button id="btn-logs" class="secondary">ログ</button>
    </div>
    <div class="row" id="startbar">
      <input id="objective" placeholder="最終目標を入力 (例: Reactでタスク管理アプリを一式作って)">
      <label class="muted row" style="gap:4px; white-space:nowrap;">
        <span>体数</span>
        <input id="agents" type="number" min="1" max="1000" value="8" style="width:72px;">
      </label>
      <button id="btn-start">開始</button>
      <button id="btn-inject" class="secondary" title="稼働中に追加のタスクを投入します">追加投入</button>
      <button id="btn-stop" class="secondary">停止</button>
      <button id="btn-reset" class="secondary">リセット</button>
    </div>
    <div class="row" id="consultbar">
      <input id="topic" placeholder="エージェント同士に相談させる論点 (例: 状態管理は何を使うべきか)">
      <button id="btn-consult" class="secondary">相談させる</button>
    </div>
  </header>

  <div id="main">
    <aside id="agents-pane">
      <div class="pane-title row">
        <span>エージェント</span>
        <span class="spacer"></span>
        <span id="agent-count" class="badge">0</span>
      </div>
      <div id="agent-list" class="scroll"></div>
      <div class="pane-title">タスク</div>
      <div id="task-list" class="scroll"></div>
    </aside>

    <section id="stream-pane">
      <div class="pane-title row" id="filters">
        <span id="focus-label" class="muted">全エージェント</span>
        <span class="spacer"></span>
        <label class="chk"><input type="checkbox" class="f" data-k="thought" checked> 思考</label>
        <label class="chk"><input type="checkbox" class="f" data-k="message" checked> 会話</label>
        <label class="chk"><input type="checkbox" class="f" data-k="consult" checked> 相談</label>
        <label class="chk"><input type="checkbox" class="f" data-k="tool" checked> ツール</label>
        <label class="chk"><input type="checkbox" class="f" data-k="result" checked> 成果</label>
        <label class="chk"><input type="checkbox" class="f" data-k="task" checked> タスク</label>
        <label class="chk"><input type="checkbox" class="f" data-k="system" checked> 系</label>
        <label class="chk"><input type="checkbox" id="autoscroll" checked> 追従</label>
        <button id="btn-clear" class="secondary">表示クリア</button>
      </div>
      <div id="stream" class="scroll"></div>
    </section>
  </div>
</div>`;

    const style = `
#app { display: flex; flex-direction: column; height: 100vh; }
#hdr {
  flex: 0 0 auto; padding: 8px 10px;
  border-bottom: 1px solid var(--vscode-panel-border);
  display: flex; flex-direction: column; gap: 6px;
}
#startbar, #consultbar { gap: 6px; }
#startbar input#objective, #consultbar input#topic { flex: 1 1 auto; }
#main { flex: 1 1 auto; display: flex; min-height: 0; }
#agents-pane {
  width: 290px; flex: 0 0 290px;
  border-right: 1px solid var(--vscode-panel-border);
  display: flex; flex-direction: column; min-height: 0;
}
#agent-list { flex: 1 1 60%; min-height: 0; }
#task-list { flex: 1 1 40%; min-height: 0; }
.pane-title {
  font-size: 10px; font-weight: 700; letter-spacing: .06em;
  text-transform: uppercase;
  padding: 5px 8px;
  color: var(--vscode-descriptionForeground);
  background: var(--vscode-editorWidget-background);
  border-bottom: 1px solid var(--vscode-panel-border);
  flex: 0 0 auto;
}
#stream-pane { flex: 1 1 auto; display: flex; flex-direction: column; min-width: 0; }
#filters { flex-wrap: wrap; gap: 8px; }
.chk { display: inline-flex; align-items: center; gap: 3px; font-size: 11px; text-transform: none; font-weight: 400; }
.chk input { width: auto; }
#stream { flex: 1 1 auto; padding: 6px 8px; font-size: 12px; }

.agent-item {
  padding: 5px 8px; cursor: pointer;
  border-bottom: 1px solid var(--vscode-panel-border);
  display: flex; flex-direction: column; gap: 2px;
}
.agent-item:hover { background: var(--vscode-list-hoverBackground); }
.agent-item.sel {
  background: var(--vscode-list-activeSelectionBackground);
  color: var(--vscode-list-activeSelectionForeground);
}
.agent-item .nm { font-size: 11px; font-weight: 600; }
.agent-item .st { font-size: 10px; opacity: .8; }
.st-dot { display:inline-block; width:7px; height:7px; border-radius:50%; margin-right:4px; }
.st-idle { background: var(--vscode-descriptionForeground); }
.st-thinking { background: var(--vscode-charts-purple); }
.st-working { background: var(--vscode-charts-blue); }
.st-consulting { background: var(--vscode-charts-orange); }
.st-waiting, .st-blocked { background: var(--vscode-charts-yellow); }
.st-done { background: var(--vscode-charts-green); }
.st-failed { background: var(--vscode-charts-red); }
.st-stopped { background: var(--vscode-descriptionForeground); }

.task-item { padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border); font-size: 11px; }
.task-item .tt { font-weight: 600; }
.task-item .ts { font-size: 10px; opacity: .75; }

.ev {
  margin-bottom: 3px; padding: 3px 6px; border-radius: 4px;
  border-left: 2px solid transparent;
  white-space: pre-wrap; word-break: break-word;
}
.ev .who { font-weight: 700; font-size: 11px; }
.ev .t { font-size: 10px; opacity: .5; margin-right: 5px; }
.ev.thought {
  border-left-color: var(--vscode-charts-purple);
  color: var(--vscode-descriptionForeground);
  font-style: italic;
}
.ev.message { border-left-color: var(--vscode-charts-blue); background: var(--vscode-textBlockQuote-background); }
.ev.consult { border-left-color: var(--vscode-charts-orange); background: var(--vscode-textBlockQuote-background); }
.ev.tool { border-left-color: var(--vscode-charts-green); }
.ev.result { border-left-color: var(--vscode-charts-yellow); background: var(--vscode-editorWidget-background); }
.ev.task_created, .ev.task_state { border-left-color: var(--vscode-charts-blue); }
.ev.agent_spawned, .ev.agent_state, .ev.system { color: var(--vscode-descriptionForeground); }
.ev.lv-warn { background: var(--vscode-inputValidation-warningBackground); }
.ev.lv-error { background: var(--vscode-inputValidation-errorBackground); color: var(--vscode-errorForeground); }
.hint { padding: 20px; text-align: center; }
`;

    const script = `
(function () {
  const vscodeApi = acquireVsCodeApi();
  const streamEl = document.getElementById('stream');
  const agentListEl = document.getElementById('agent-list');
  const taskListEl = document.getElementById('task-list');
  const statusEl = document.getElementById('status');
  const countsEl = document.getElementById('counts');
  const focusLabel = document.getElementById('focus-label');
  const autoscrollEl = document.getElementById('autoscroll');

  let focusedAgent = null;
  let lastAgents = [];
  const filters = {
    thought: true, message: true, consult: true,
    tool: true, result: true, task: true, system: true
  };
  const MAX_NODES = 1200;

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function hhmmss(ts) {
    const d = new Date(ts);
    return String(d.getHours()).padStart(2, '0') + ':' +
           String(d.getMinutes()).padStart(2, '0') + ':' +
           String(d.getSeconds()).padStart(2, '0');
  }
  function kindGroup(kind) {
    if (kind === 'thought') { return 'thought'; }
    if (kind === 'message') { return 'message'; }
    if (kind === 'consult') { return 'consult'; }
    if (kind === 'tool') { return 'tool'; }
    if (kind === 'result') { return 'result'; }
    if (kind === 'task_created' || kind === 'task_state') { return 'task'; }
    return 'system';
  }
  function visible(ev) {
    if (!filters[kindGroup(ev.kind)]) { return false; }
    if (focusedAgent && ev.agentId !== focusedAgent && ev.toAgentId !== focusedAgent) {
      return false;
    }
    return true;
  }

  function showHint() {
    if (!streamEl.querySelector('.ev')) {
      streamEl.innerHTML =
        '<div class="hint muted">目標を入力して「開始」を押すと、' +
        'エージェントの思考と相互会話がここに流れます。</div>';
    }
  }
  showHint();

  function appendEvent(ev) {
    if (!visible(ev)) { return; }
    const hint = streamEl.querySelector('.hint');
    if (hint) { hint.remove(); }

    const div = document.createElement('div');
    div.className = 'ev ' + ev.kind + (ev.level ? ' lv-' + ev.level : '');
    div.setAttribute('data-kind', ev.kind);
    if (ev.agentId) { div.setAttribute('data-agent', ev.agentId); }
    if (ev.toAgentId) { div.setAttribute('data-to', ev.toAgentId); }

    let who = ev.agentName ? esc(ev.agentName) : 'システム';
    if (ev.toAgentName) { who += ' → ' + esc(ev.toAgentName); }
    let prefix = '';
    if (ev.kind === 'thought') { prefix = '\\u{1F4AD} '; }
    else if (ev.kind === 'message') { prefix = '\\u{1F4AC} '; }
    else if (ev.kind === 'consult') { prefix = '\\u{1F5E3} '; }
    else if (ev.kind === 'tool') { prefix = '\\u2699 '; }
    else if (ev.kind === 'result') { prefix = '\\u{1F4E6} '; }

    div.innerHTML = '<span class="t">' + hhmmss(ev.at) + '</span>' +
      '<span class="who">' + prefix + who + '</span>: ' + esc(ev.text);
    streamEl.appendChild(div);

    while (streamEl.childElementCount > MAX_NODES) {
      streamEl.removeChild(streamEl.firstElementChild);
    }
    if (autoscrollEl.checked) { streamEl.scrollTop = streamEl.scrollHeight; }
  }

  function reapplyFilters() {
    const nodes = streamEl.querySelectorAll('.ev');
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      n.style.display = visible({
        kind: n.getAttribute('data-kind'),
        agentId: n.getAttribute('data-agent'),
        toAgentId: n.getAttribute('data-to')
      }) ? '' : 'none';
    }
  }

  const AGENT_ORDER = {
    thinking: 0, working: 1, consulting: 2, waiting: 3,
    blocked: 4, idle: 5, done: 6, failed: 7, stopped: 8
  };

  function renderAgents(agents) {
    lastAgents = agents;
    document.getElementById('agent-count').textContent = String(agents.length);
    const sorted = agents.slice().sort(function (a, b) {
      const ra = AGENT_ORDER[a.state] === undefined ? 9 : AGENT_ORDER[a.state];
      const rb = AGENT_ORDER[b.state] === undefined ? 9 : AGENT_ORDER[b.state];
      return ra !== rb ? ra - rb : b.updatedAt - a.updatedAt;
    });
    const shown = sorted.slice(0, 300);
    let html = '';
    for (let i = 0; i < shown.length; i++) {
      const a = shown[i];
      html += '<div class="agent-item' + (focusedAgent === a.id ? ' sel' : '') +
        '" data-id="' + esc(a.id) + '">' +
        '<div class="nm"><span class="st-dot st-' + esc(a.state) + '"></span>' + esc(a.name) + '</div>' +
        '<div class="st">' + esc(a.state) +
        (a.currentTaskTitle ? ' — ' + esc(a.currentTaskTitle) : '') + '</div>' +
        '<div class="st muted">out ' + a.tokensOut + ' tok / tool ' + a.toolCalls +
        (a.continuations ? ' / 自動継続 ' + a.continuations : '') +
        (a.contextTokens ? ' / ctx ' + a.contextTokens.toLocaleString() : '') +
        (a.compactions ? ' / 要約 ' + a.compactions + '回' : '') + '</div>' +
        '</div>';
    }
    if (sorted.length > shown.length) {
      html += '<div class="agent-item muted">…ほか ' + (sorted.length - shown.length) + ' 体</div>';
    }
    agentListEl.innerHTML = html || '<div class="hint muted">エージェントはまだいません</div>';

    Array.prototype.forEach.call(
      agentListEl.querySelectorAll('.agent-item[data-id]'),
      function (el) {
        el.addEventListener('click', function () {
          const id = el.getAttribute('data-id');
          focusedAgent = (focusedAgent === id) ? null : id;
          let name = null;
          for (let i = 0; i < lastAgents.length; i++) {
            if (lastAgents[i].id === focusedAgent) { name = lastAgents[i].name; break; }
          }
          focusLabel.textContent = name ? ('絞り込み: ' + name) : '全エージェント';
          renderAgents(lastAgents);
          reapplyFilters();
        });
      }
    );
  }

  const TASK_ORDER = {
    running: 0, assigned: 1, pending: 2, review: 3,
    done: 4, failed: 5, cancelled: 6
  };

  function renderTasks(tasks) {
    const sorted = tasks.slice().sort(function (a, b) {
      const ra = TASK_ORDER[a.state] === undefined ? 9 : TASK_ORDER[a.state];
      const rb = TASK_ORDER[b.state] === undefined ? 9 : TASK_ORDER[b.state];
      return ra !== rb ? ra - rb : b.updatedAt - a.updatedAt;
    }).slice(0, 200);
    let html = '';
    for (let i = 0; i < sorted.length; i++) {
      const t = sorted[i];
      html += '<div class="task-item"><div class="tt">' + esc(t.title) + '</div>' +
        '<div class="ts muted">' + esc(t.state) +
        (t.attempts > 1 ? ' / 試行 ' + t.attempts : '') + '</div></div>';
    }
    taskListEl.innerHTML = html || '<div class="hint muted">タスクはまだありません</div>';
  }

  function renderSnapshot(s) {
    statusEl.textContent = s.running ? '稼働中' : '停止中';
    let done = 0;
    for (let i = 0; i < s.tasks.length; i++) {
      if (s.tasks[i].state === 'done') { done++; }
    }
    countsEl.textContent = s.agents.length + ' / ' + s.maxAgents + ' 体  ·  タスク ' +
      done + '/' + s.tasks.length + ' 完了  ·  同時推論 ' + s.concurrency;
    renderAgents(s.agents);
    renderTasks(s.tasks);
  }

  document.getElementById('btn-start').addEventListener('click', function () {
    vscodeApi.postMessage({
      type: 'start',
      objective: document.getElementById('objective').value,
      agents: Number(document.getElementById('agents').value) || 8
    });
  });
  document.getElementById('btn-inject').addEventListener('click', function () {
    const el = document.getElementById('objective');
    if (!el.value.trim()) { return; }
    vscodeApi.postMessage({ type: 'inject', objective: el.value });
    el.value = '';
  });
  document.getElementById('btn-stop').addEventListener('click', function () {
    vscodeApi.postMessage({ type: 'stop' });
  });
  document.getElementById('btn-reset').addEventListener('click', function () {
    vscodeApi.postMessage({ type: 'reset' });
  });
  document.getElementById('btn-consult').addEventListener('click', function () {
    const el = document.getElementById('topic');
    if (!el.value.trim()) { return; }
    vscodeApi.postMessage({
      type: 'consult',
      topic: el.value,
      agents: Number(document.getElementById('agents').value) || 4
    });
    el.value = '';
  });
  document.getElementById('btn-logs').addEventListener('click', function () {
    vscodeApi.postMessage({ type: 'show_logs' });
  });
  document.getElementById('btn-clear').addEventListener('click', function () {
    streamEl.innerHTML = '';
    showHint();
  });
  Array.prototype.forEach.call(document.querySelectorAll('input.f'), function (cb) {
    cb.addEventListener('change', function () {
      filters[cb.getAttribute('data-k')] = cb.checked;
      reapplyFilters();
    });
  });
  document.getElementById('objective').addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.isComposing) {
      document.getElementById('btn-start').click();
    }
  });

  window.addEventListener('message', function (event) {
    const m = event.data;
    if (m.type === 'events') {
      for (let i = 0; i < m.events.length; i++) { appendEvent(m.events[i]); }
    } else if (m.type === 'history') {
      streamEl.innerHTML = '';
      for (let i = 0; i < m.events.length; i++) { appendEvent(m.events[i]); }
      showHint();
    } else if (m.type === 'snapshot') {
      renderSnapshot(m.snapshot);
    } else if (m.type === 'cleared') {
      streamEl.innerHTML = '';
      showHint();
    } else if (m.type === 'focus_agent') {
      focusedAgent = m.agentId;
      reapplyFilters();
      renderAgents(lastAgents);
    } else if (m.type === 'error') {
      appendEvent({ kind: 'system', at: Date.now(), text: m.text, level: 'error' });
    }
  });
})();
`;

    return renderShell({
      webview,
      title: `${PRODUCT_NAME} スウォーム`,
      style,
      script,
      body
    });
  }
}
