import * as vscode from 'vscode';
import * as os from 'os';
import * as fs from 'fs';
import { log } from './core/logger';
import { getSettings } from './core/config';
import { truncate } from './core/util';
import { PRODUCT_NAME } from './runtime/models';
import { RuntimeManager } from './runtime/runtimeManager';
import {
  QWEN38_27B_Q8,
  kvBytesPerToken,
  kvElemBytes,
  memoryPlanReport,
  totalWeightBytes
} from './runtime/memoryPlan';
import { MEMORY_BANDWIDTH_GBPS, speedPlanReport } from './runtime/speedPlan';
import { QWEN38_27B_RESIDENCY, residencyPlanReport } from './runtime/residencyPlan';
import { servingModelPath } from './runtime/llamacpp';
import { ModelManager } from './runtime/modelManager';
import { QwenClient } from './engine/qwenClient';
import { chatSystemPrompt, projectPlanPrompt } from './engine/prompts';
import { ContextCompactor } from './engine/compactor';
import type { CompactionRecord } from './core/types';
import { ToolRegistry } from './tools/registry';
import {
  copyPathTool,
  createDirTool,
  deleteFileTool,
  editFileTool,
  listDirTool,
  movePathTool,
  openFileTool,
  readFileTool,
  searchCodeTool,
  treeTool,
  writeFileTool
} from './tools/fileTools';
import { openTerminalTool, shellTool } from './tools/shellTool';
import { currentTimeTool, fetchUrlTool, webSearchTool } from './tools/searchTool';
import { formatSearchResults, webSearch } from './tools/webSearch';
import { SwarmEventBus } from './swarm/eventBus';
import { SwarmManager } from './swarm/swarmManager';
import { ChatService } from './chat/chatService';
import { ChatViewProvider } from './ui/chatView';
import { SwarmPanel } from './ui/swarmPanel';
import { AgentTreeProvider, RuntimeTreeProvider } from './ui/treeViews';
import { ModelTreeProvider } from './ui/modelsView';
import {
  installModelFlow,
  removeModelFlow,
  selectModelFlow,
  showModelsFlow,
  useModelById
} from './ui/modelCommands';

let runtime: RuntimeManager | undefined;
let swarm: SwarmManager | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  log.init();
  log.info('extension', `${PRODUCT_NAME} 拡張機能を有効化します`);

  /* --------------------------- コア構築 --------------------------- */
  runtime = new RuntimeManager();
  // モデル管理: 初回セットアップ以外でも任意のモデルを追加・切替・削除できる
  const models = new ModelManager(runtime);
  const client = new QwenClient(runtime);
  const tools = new ToolRegistry();
  const bus = new SwarmEventBus();
  // コンテキスト自動圧縮器はチャットとスウォームで共有し、
  // 圧縮の履歴を 1 か所にまとめて閲覧できるようにする
  const compactor = new ContextCompactor({
    client,
    onCompacted: (rec) => {
      bus.emit(
        'system',
        `[自動要約] ${rec.scope}: ${rec.tokensBefore.toLocaleString()} → ` +
          `${rec.tokensAfter.toLocaleString()} トークン ` +
          `(${rec.messagesFolded}件を第${rec.round}回圧縮 / ${rec.method === 'llm' ? 'モデル要約' : '機械圧縮'})`,
        { level: 'info' }
      );
    }
  });
  swarm = new SwarmManager({ client, tools, bus, compactor });
  const chat = new ChatService(client, tools, compactor);

  // 基本ツールを登録 (スウォーム用ツールは SwarmManager が自分で登録する)
  for (const t of [
    readFileTool,
    writeFileTool,
    editFileTool,
    listDirTool,
    searchCodeTool,
    deleteFileTool,
    openFileTool,
    // フォルダ操作: 作成・移動 (改名)・複製・木構造の一覧
    createDirTool,
    movePathTool,
    copyPathTool,
    treeTool,
    shellTool,
    openTerminalTool,
    webSearchTool,
    fetchUrlTool,
    currentTimeTool
  ]) {
    tools.register(t);
  }
  log.info('extension', `ツール登録完了: ${tools.names().join(', ')}`);

  context.subscriptions.push(runtime, swarm, bus, models);

  /* --------------------------- UI 登録 --------------------------- */
  const chatView = new ChatViewProvider(context.extensionUri, chat, runtime, swarm);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, chatView, {
      webviewOptions: { retainContextWhenHidden: true }
    })
  );

  const agentTree = new AgentTreeProvider(swarm);
  const runtimeTree = new RuntimeTreeProvider(runtime);
  const modelTree = new ModelTreeProvider(models, runtime);
  context.subscriptions.push(
    vscode.window.createTreeView('qwen38max.agentsView', { treeDataProvider: agentTree }),
    vscode.window.createTreeView('qwen38max.runtimeView', { treeDataProvider: runtimeTree }),
    vscode.window.createTreeView('qwen38max.modelsView', { treeDataProvider: modelTree }),
    agentTree,
    runtimeTree,
    modelTree
  );

  /* --------------------------- ステータスバー --------------------------- */
  const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  statusBar.command = 'qwen38max.openChat';
  const updateStatusBar = (): void => {
    const st = runtime!.getStatus();
    const agents = swarm!.agentInfos().length;
    const icon = st.ready ? '$(check)' : st.installing ? '$(sync~spin)' : '$(circle-outline)';
    statusBar.text = `${icon} Qwen3.8 Max${agents > 0 ? ` (${agents})` : ''}`;
    statusBar.tooltip = new vscode.MarkdownString(
      [
        `**${PRODUCT_NAME}** — 端末内で完全無料稼働`,
        '',
        `- 状態: ${st.detail}`,
        st.backend ? `- バックエンド: ${st.backend}` : '',
        st.model ? `- モデル: ${st.model}` : '',
        `- 稼働エージェント: ${agents} 体`,
        '',
        '[モデルを切り替える](command:qwen38max.models.select) · ' +
          '[モデルを追加](command:qwen38max.models.install)'
      ]
        .filter(Boolean)
        .join('\n')
    );
    statusBar.tooltip.isTrusted = true;
    statusBar.show();
  };
  context.subscriptions.push(
    statusBar,
    runtime.onDidChangeStatus(updateStatusBar),
    swarm.onDidChange(updateStatusBar)
  );
  updateStatusBar();

  /* --------------------------- コマンド --------------------------- */

  const register = (id: string, fn: (...args: never[]) => unknown): void => {
    context.subscriptions.push(vscode.commands.registerCommand(id, fn));
  };

  register('qwen38max.openChat', async () => {
    await vscode.commands.executeCommand('workbench.view.extension.qwen38max');
    await vscode.commands.executeCommand('qwen38max.chatView.focus');
  });

  register('qwen38max.openSwarm', () => {
    SwarmPanel.show(context.extensionUri, swarm!, bus);
  });

  register('qwen38max.showLogs', () => log.show());

  register('qwen38max.showMemoryPlan', async () => {
    const s = getSettings();
    // 実際に載っているモデルファイルのサイズが取れれば使う。
    // 取れない場合 (Ollama 経由・未ダウンロード) は 0 を渡し、
    // 表からその行を省く。推測値を実測のように見せてはいけない。
    let modelFileBytes = 0;
    const loaded = servingModelPath();
    if (loaded) {
      try {
        modelFileBytes = fs.statSync(loaded).size;
      } catch {
        modelFileBytes = 0;
      }
    }
    const body = memoryPlanReport({
      model: QWEN38_27B_Q8,
      modelFileBytes,
      totalRamBytes: os.totalmem(),
      freeRamBytes: os.freemem(),
      configuredContext: s.runtime.contextSize,
      kvCacheType: s.runtime.kvCacheType
    });
    const doc = await vscode.workspace.openTextDocument({
      content: body,
      language: 'markdown'
    });
    await vscode.window.showTextDocument(doc, { preview: true });
  });

  register('qwen38max.showResidencyPlan', async () => {
    const s = getSettings();
    let modelFileBytes = 0;
    const loaded = servingModelPath();
    if (loaded) {
      try {
        modelFileBytes = fs.statSync(loaded).size;
      } catch {
        modelFileBytes = 0;
      }
    }
    // 依頼された削減倍率を選ばせる。
    // ここを 100 に決め打ちすると「100 倍は無理」しか読めなくなるが、
    // 実際に知りたいのは「では何倍なら代償ゼロで行けるのか」なので、
    // 倍率を変えて何度も読めるようにしておく。
    const pick = await vscode.window.showQuickPick(
      [
        { label: '1 倍 (代償ゼロで削れる分だけを見る)', target: 1 },
        { label: '2 倍', target: 2 },
        { label: '10 倍', target: 10 },
        { label: '50 倍 (前回の目標)', target: 50 },
        { label: '100 倍 (今回の依頼)', target: 100 },
        { label: '1000 倍 (上限を超えるので拒否される)', target: 1000 }
      ],
      { title: '目標とする RAM 削減倍率を選んでください' }
    );
    if (!pick) {
      return;
    }
    const body = residencyPlanReport({
      model: QWEN38_27B_RESIDENCY,
      modelFileBytes,
      totalRamBytes: os.totalmem(),
      freeRamBytes: os.freemem(),
      configuredContext: s.runtime.contextSize,
      targetReduction: pick.target
    });
    const doc = await vscode.workspace.openTextDocument({
      content: body,
      language: 'markdown'
    });
    await vscode.window.showTextDocument(doc, { preview: true });
  });

  register('qwen38max.showSpeedPlan', async () => {
    const s = getSettings();
    // 重みバイト数は実測が取れるならそれを使う。
    // 取れない場合はモデル形状からの解析値で代用するが、
    // どちらを使ったかは帯域ラベルと合わせて読み手に伝わるようにしている。
    let weightBytes = 0;
    const loaded = servingModelPath();
    if (loaded) {
      try {
        weightBytes = fs.statSync(loaded).size;
      } catch {
        weightBytes = 0;
      }
    }
    if (weightBytes === 0) {
      weightBytes = totalWeightBytes(QWEN38_27B_Q8);
    }

    // メモリ帯域は端末から直接読めないので、ユーザーに選ばせる。
    // ここを勝手に決め打ちすると、1 トークンの下限が実機と大きくずれる。
    const pick = await vscode.window.showQuickPick(
      [
        { label: 'DDR4 デュアルチャネル (約 51 GB/s)', gbps: MEMORY_BANDWIDTH_GBPS.ddr4_dual },
        { label: 'DDR5 デュアルチャネル (約 90 GB/s)', gbps: MEMORY_BANDWIDTH_GBPS.ddr5_dual },
        { label: 'Apple M3 Max (約 400 GB/s)', gbps: MEMORY_BANDWIDTH_GBPS.m3_max },
        { label: 'RTX 4090 (約 1008 GB/s)', gbps: MEMORY_BANDWIDTH_GBPS.rtx4090 },
        { label: 'H100 / HBM3 (約 3350 GB/s)', gbps: MEMORY_BANDWIDTH_GBPS.h100 }
      ],
      { title: 'メモリ帯域を選択してください (1 トークンの下限を決めます)' }
    );
    if (!pick) {
      return;
    }

    // KV 予算は「空き RAM の 80% から重みを引いた残り」。
    // ここが同時実行本数の上限を決める、要求の急所である。
    const kvBudget = Math.max(0, os.freemem() * 0.8 - weightBytes);
    const body = speedPlanReport({
      weightBytes,
      bandwidthGbps: pick.gbps,
      bandwidthLabel: pick.label,
      slots: Math.max(2, Math.min(64, s.swarm.concurrency)),
      agents: s.swarm.maxAgents,
      // 逐次割合は作業内容で変わる。目標倍率をちょうど許す値を既定にすると
      // 「達成できる」という誤った印象を与えるため、
      // 現実的な 0.1% (上限 1000 倍) を使う。
      serialFraction: 0.001,
      specType: s.runtime.specType,
      // llama.cpp のドキュメントに載っている実測受理率の中央付近。
      acceptRate: 0.65,
      maxDraft: s.runtime.specDraftMax,
      target: 5000,
      kvBytesPerToken: kvBytesPerToken(QWEN38_27B_Q8, kvElemBytes(s.runtime.kvCacheType)),
      kvBudgetBytes: kvBudget,
      contextPerSlotTokens: s.runtime.contextSize
    });
    const doc = await vscode.workspace.openTextDocument({
      content: body,
      language: 'markdown'
    });
    await vscode.window.showTextDocument(doc, { preview: true });
  });

  register('qwen38max.newSession', () => {
    chat.createSession();
    void vscode.window.showInformationMessage('新しいチャットセッションを開始しました。');
  });

  /* -------- コンテキスト自動要約 -------- */

  register('qwen38max.compactNow', async () => {
    const usage = chat.tokenUsage();
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `会話履歴を要約しています (${usage.tokens.toLocaleString()} トークン)…`,
        cancellable: false
      },
      async () => {
        const rec = await chat.compactNow({
          onNotice: (text) => log.info('compact', text)
        });
        if (!rec) {
          void vscode.window.showInformationMessage(
            '要約できる履歴がまだありません。会話が進んでから再度実行してください。'
          );
          return;
        }
        const saved = rec.tokensBefore - rec.tokensAfter;
        const pct = rec.tokensBefore > 0 ? Math.round((saved / rec.tokensBefore) * 100) : 0;
        const pick = await vscode.window.showInformationMessage(
          `要約が完了しました: ${rec.tokensBefore.toLocaleString()} → ` +
            `${rec.tokensAfter.toLocaleString()} トークン (-${pct}%)`,
          '要約を表示'
        );
        if (pick === '要約を表示') {
          await showSummaryDocument(rec);
        }
      }
    );
  });

  register('qwen38max.showContextUsage', async () => {
    const usage = chat.tokenUsage();
    const s = getSettings();
    const records = compactor.records();
    const pct = Math.round(usage.ratio * 100);
    const warn = compactor.unreachableReason();
    const info = compactor.thresholdInfo();
    // 実効の窓を出す。設定値をそのまま出すと、モデル切替で絞られた場合に
    // 「窓は 262,144 なのに 32,000 で要約される」と辻褄が合わなく見える。
    const windowText = info.clampedByModel
      ? `${info.contextSize.toLocaleString()} (設定 ${s.runtime.contextSize.toLocaleString()} をモデル上限に合わせて縮小)`
      : info.contextSize.toLocaleString();
    const lines = [
      `現在のチャット: ${usage.tokens.toLocaleString()} トークン`,
      `自動要約の閾値: ${usage.threshold.toLocaleString()} トークン (${pct}% 到達)`,
      `設定値: ${s.context.compactAtTokens.toLocaleString()} / モデル窓: ${windowText}`,
      `使用モデル: ${models.activeLabel()}`,
      `自動要約: ${s.context.autoCompact ? '有効' : '無効'}`,
      `これまでの圧縮回数: ${records.length}`
    ];
    const items: vscode.QuickPickItem[] = [
      { label: '$(info) 状態', detail: lines.join(' / '), alwaysShow: true },
      ...(warn
        ? [{ label: '$(warning) 設定の注意', detail: warn, alwaysShow: true }]
        : []),
      ...records
        .slice()
        .reverse()
        .map((r) => ({
          label: `$(archive) ${r.scope} 第${r.round}回`,
          description:
            `${r.tokensBefore.toLocaleString()} → ${r.tokensAfter.toLocaleString()} トークン` +
            ` / ${r.method === 'llm' ? 'モデル要約' : '機械圧縮'}`,
          detail: truncate(r.summary.replace(/\s+/g, ' '), 160, '…')
        }))
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: 'コンテキスト使用状況と自動要約の履歴',
      placeHolder: '要約を選ぶと全文を開きます'
    });
    if (!picked || picked.label === '$(info) 状態' || picked.label === '$(warning) 設定の注意') {
      return;
    }
    const headerCount = warn ? 2 : 1;
    const rec = records.slice().reverse()[items.indexOf(picked) - headerCount];
    if (rec) {
      await showSummaryDocument(rec);
    }
  });

  /* -------- モデル管理 (初回セットアップ以外でも追加できる) -------- */

  register('qwen38max.models.install', async () => {
    await installModelFlow(models);
  });

  register('qwen38max.models.select', async () => {
    await selectModelFlow(models);
  });

  register('qwen38max.models.show', async () => {
    await showModelsFlow(models);
  });

  register('qwen38max.models.refresh', () => modelTree.refresh());

  // ツリー項目のクリック / インラインボタンから呼ばれる。
  // 引数は id 文字列 (クリック時) か TreeItem (メニュー時) の両方があり得る。
  register('qwen38max.models.use', async (arg?: unknown) => {
    const id = extractModelId(arg);
    if (!id) {
      await selectModelFlow(models);
      return;
    }
    await useModelById(models, modelTree, id);
  });

  register('qwen38max.models.remove', async (arg?: unknown) => {
    await removeModelFlow(models, modelTree, extractModelId(arg));
  });

  register('qwen38max.agents.refresh', () => agentTree.refresh());

  register('qwen38max.agents.focus', (agentId?: string) => {
    const panel = SwarmPanel.show(context.extensionUri, swarm!, bus);
    if (typeof agentId === 'string') {
      panel.focusAgent(agentId);
    }
  });

  /* -------- ランタイム管理 -------- */

  register('qwen38max.setupRuntime', async () => {
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `${PRODUCT_NAME} を端末内に用意しています`,
        cancellable: true
      },
      async (progress, token) => {
        const ctrl = new AbortController();
        token.onCancellationRequested(() => ctrl.abort());
        try {
          const ep = await runtime!.ensureReady(
            (message, pct) => progress.report({ message, increment: undefined, ...(pct ? {} : {}) }),
            ctrl.signal
          );
          void vscode.window.showInformationMessage(
            `${PRODUCT_NAME} の準備が完了しました (${ep.backend} / ${ep.model})。以後はオフラインでも無料で使えます。`
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          void vscode.window.showErrorMessage(`セットアップに失敗しました: ${msg}`);
        }
      }
    );
  });

  register('qwen38max.startRuntime', async () => {
    await vscode.commands.executeCommand('qwen38max.setupRuntime');
  });

  register('qwen38max.stopRuntime', () => {
    runtime!.stop();
    void vscode.window.showInformationMessage('ローカルエンジンを停止しました。');
  });

  register('qwen38max.runtimeStatus', () => {
    const st = runtime!.getStatus();
    void vscode.window.showInformationMessage(
      `${PRODUCT_NAME}: ${st.ready ? '稼働中' : '未起動'} / ${st.detail}` +
        (st.backend ? ` (${st.backend} / ${st.model})` : '')
    );
  });

  /* -------- プロジェクト作成 / スウォーム -------- */

  register('qwen38max.createProject', async () => {
    const request = await vscode.window.showInputBox({
      title: `${PRODUCT_NAME} にプロジェクトを作らせる`,
      prompt: '作りたいものを書いてください (規模は問いません)',
      placeHolder: '例: Next.js + SQLite で在庫管理アプリを認証つきで一式作って',
      ignoreFocusOut: true
    });
    if (!request) {
      return;
    }
    const mode = await vscode.window.showQuickPick(
      [
        {
          label: '$(organization) スウォームで作る (推奨)',
          detail: '複数体が分担・相談しながら並列で構築します',
          value: 'swarm'
        },
        {
          label: '$(comment-discussion) 単体で作る',
          detail: '1 体が順番に構築します',
          value: 'single'
        }
      ],
      { title: '実行方法を選択', ignoreFocusOut: true }
    );
    if (!mode) {
      return;
    }

    if (mode.value === 'swarm') {
      const s = getSettings();
      const countInput = await vscode.window.showInputBox({
        title: 'エージェント数',
        prompt: `いくつの ${PRODUCT_NAME} で作業しますか (1〜${s.swarm.maxAgents})`,
        value: String(s.swarm.defaultAgents),
        ignoreFocusOut: true,
        validateInput: (v) => {
          const n = Number(v);
          return Number.isInteger(n) && n >= 1 && n <= s.swarm.maxAgents
            ? undefined
            : `1〜${s.swarm.maxAgents} の整数を入力してください`;
        }
      });
      if (!countInput) {
        return;
      }
      SwarmPanel.show(context.extensionUri, swarm!, bus);
      await swarm!.start({
        objective: projectPlanPrompt(request),
        agentCount: Number(countInput)
      });
    } else {
      await vscode.commands.executeCommand('qwen38max.openChat');
      await chatView.sendExternal(projectPlanPrompt(request));
    }
  });

  register('qwen38max.startSwarmTask', async () => {
    const objective = await vscode.window.showInputBox({
      title: `${PRODUCT_NAME} スウォームに依頼`,
      prompt: '最終目標を書いてください',
      placeHolder: '例: 既存コードにテストを一通り追加してCIも整えて',
      ignoreFocusOut: true
    });
    if (!objective) {
      return;
    }
    const s = getSettings();
    SwarmPanel.show(context.extensionUri, swarm!, bus);
    if (swarm!.isRunning()) {
      swarm!.injectTask(truncate(objective, 60, '…'), objective);
      void vscode.window.showInformationMessage('稼働中のスウォームにタスクを追加しました。');
      return;
    }
    await swarm!.start({ objective, agentCount: s.swarm.defaultAgents });
  });

  register('qwen38max.stopSwarm', async () => {
    await swarm!.stop();
    void vscode.window.showInformationMessage('スウォームを停止しました。');
  });

  /* -------- Web 検索 -------- */

  register('qwen38max.webSearch', async () => {
    const query = await vscode.window.showInputBox({
      title: 'Web 検索 (APIキー不要)',
      prompt: '検索したい内容',
      ignoreFocusOut: true
    });
    if (!query) {
      return;
    }
    const fresh = await vscode.window.showQuickPick(
      [
        { label: '直近1時間 (数分前の情報まで)', value: 'hour' as const },
        { label: '24時間以内', value: 'day' as const },
        { label: '1週間以内', value: 'week' as const },
        { label: '1か月以内', value: 'month' as const },
        { label: '指定なし', value: 'any' as const }
      ],
      { title: '情報の鮮度', ignoreFocusOut: true }
    );
    if (!fresh) {
      return;
    }

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `検索中: ${query}` },
      async () => {
        const items = await webSearch(query, {
          freshness: fresh.value,
          maxResults: getSettings().search.maxResults,
          fetchContent: false
        });
        const doc = await vscode.workspace.openTextDocument({
          content: formatSearchResults(query, items),
          language: 'markdown'
        });
        await vscode.window.showTextDocument(doc, { preview: true });
      }
    );
  });

  /* -------- エディタ連携 -------- */

  register('qwen38max.explainSelection', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) {
      void vscode.window.showWarningMessage('説明させたいコードを選択してください。');
      return;
    }
    const code = editor.document.getText(editor.selection);
    const lang = editor.document.languageId;
    await vscode.commands.executeCommand('qwen38max.openChat');
    await chatView.sendExternal(
      `次の ${lang} コードを説明してください。処理の流れ、想定される問題点、改善案を含めてください。\n\n\`\`\`${lang}\n${code}\n\`\`\``
    );
  });

  register('qwen38max.editSelection', async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.selection.isEmpty) {
      void vscode.window.showWarningMessage('書き換えたいコードを選択してください。');
      return;
    }
    const instruction = await vscode.window.showInputBox({
      title: '選択範囲の書き換え指示',
      prompt: 'どう書き換えますか',
      placeHolder: '例: 型を厳格にしてエラー処理を追加',
      ignoreFocusOut: true
    });
    if (!instruction) {
      return;
    }
    const selection = editor.selection;
    const code = editor.document.getText(selection);
    const lang = editor.document.languageId;

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `${PRODUCT_NAME} が書き換えています…` },
      async () => {
        try {
          const result = await chat.oneShot(
            chatSystemPrompt(vscode.workspace.workspaceFolders?.[0]?.name),
            [
              `次の ${lang} コードを指示に従って書き換えてください。`,
              `指示: ${instruction}`,
              '',
              '**出力ルール (厳守)**: 説明や前置きを書かず、書き換え後のコードのみを 1 つのコードブロックで出力してください。',
              '',
              '```' + lang,
              code,
              '```'
            ].join('\n')
          );

          const fence = result.match(/```[\w-]*\n?([\s\S]*?)```/);
          const replacement = (fence?.[1] ?? result).replace(/\s+$/, '');
          if (!replacement.trim()) {
            void vscode.window.showWarningMessage('書き換え結果を取得できませんでした。');
            return;
          }
          await editor.edit((eb) => eb.replace(selection, replacement));
          void vscode.window.showInformationMessage('選択範囲を書き換えました。');
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          void vscode.window.showErrorMessage(`書き換えに失敗しました: ${msg}`);
        }
      }
    );
  });

  /* --------------------------- 設定変更の追従 --------------------------- */
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('qwen38max.log.level')) {
        log.refreshLevel();
      }
    })
  );

  /* --------------------------- 自動起動 --------------------------- */
  const settings = getSettings();
  if (settings.runtime.autoStart) {
    // 起動をブロックしないよう非同期で走らせる
    void (async () => {
      try {
        await runtime!.ensureReady((m) => log.info('startup', m));
        log.info('startup', `${PRODUCT_NAME} は使用可能です`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.warn('startup', `自動起動に失敗: ${msg}`);
        const pick = await vscode.window.showWarningMessage(
          `${PRODUCT_NAME} のローカルエンジンを自動起動できませんでした。`,
          '初回セットアップを実行',
          'ログを見る'
        );
        if (pick === '初回セットアップを実行') {
          await vscode.commands.executeCommand('qwen38max.setupRuntime');
        } else if (pick === 'ログを見る') {
          log.show();
        }
      }
    })();
  }

  log.info('extension', '有効化が完了しました');
}

/**
 * コマンド引数からモデル id を取り出す。
 * ツリー項目クリックでは文字列、メニュー経由では TreeItem が渡ってくる。
 */
function extractModelId(arg: unknown): string | undefined {
  if (typeof arg === 'string' && arg.length > 0) {
    return arg;
  }
  if (arg && typeof arg === 'object' && 'model' in arg) {
    const m = (arg as { model?: { id?: string } }).model;
    if (m && typeof m.id === 'string') {
      return m.id;
    }
  }
  return undefined;
}

/** 要約全文を読み取り専用のエディタで開く */
async function showSummaryDocument(rec: CompactionRecord): Promise<void> {
  const when = new Date(rec.at).toLocaleString('ja-JP');
  const saved = rec.tokensBefore - rec.tokensAfter;
  const pct = rec.tokensBefore > 0 ? Math.round((saved / rec.tokensBefore) * 100) : 0;
  const body =
    `# 自動要約 第${rec.round}回 (${rec.scope})\n\n` +
    `- 日時: ${when}\n` +
    `- 圧縮前: ${rec.tokensBefore.toLocaleString()} トークン\n` +
    `- 圧縮後: ${rec.tokensAfter.toLocaleString()} トークン (-${pct}%)\n` +
    `- 要約したメッセージ: ${rec.messagesFolded} 件\n` +
    `- 圧縮後のメッセージ: ${rec.messagesAfter} 件\n` +
    `- 方式: ${rec.method === 'llm' ? 'Qwen3.8 による要約' : '機械的圧縮 (フォールバック)'}\n\n` +
    '---\n\n' +
    rec.summary +
    '\n';
  const doc = await vscode.workspace.openTextDocument({
    content: body,
    language: 'markdown'
  });
  await vscode.window.showTextDocument(doc, { preview: true });
}

export async function deactivate(): Promise<void> {
  log.info('extension', '拡張機能を無効化します');
  try {
    await swarm?.stop();
  } catch {
    /* 停止時の例外は無視 */
  }
  runtime?.stop();
  log.dispose();
}
