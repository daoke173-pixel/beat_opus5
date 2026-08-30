import * as vscode from 'vscode';
import type { AgentInfo, AgentState, RuntimeStatus } from '../core/types';
import type { SwarmManager } from '../swarm/swarmManager';
import type { RuntimeManager } from '../runtime/runtimeManager';
import { PRODUCT_NAME } from '../runtime/models';

const STATE_ICON: Record<AgentState, string> = {
  idle: 'circle-outline',
  thinking: 'lightbulb',
  working: 'tools',
  consulting: 'comment-discussion',
  waiting: 'watch',
  blocked: 'debug-pause',
  done: 'pass-filled',
  failed: 'error',
  stopped: 'debug-stop'
};

class AgentTreeItem extends vscode.TreeItem {
  constructor(public readonly agent: AgentInfo) {
    super(agent.name, vscode.TreeItemCollapsibleState.None);
    this.description = `${agent.state}${agent.currentTaskTitle ? ` — ${agent.currentTaskTitle}` : ''}`;
    this.tooltip = new vscode.MarkdownString(
      [
        `**${agent.name}**`,
        '',
        `- 役割: ${agent.roleTitle}`,
        `- 状態: ${agent.state}`,
        `- 担当: ${agent.currentTaskTitle ?? '(待機)'}`,
        `- 生成トークン: ${agent.tokensOut}`,
        `- ツール呼び出し: ${agent.toolCalls}`,
        `- 自動継続: ${agent.continuations}`,
        `- 拒否からの復帰: ${agent.refusalsRecovered}`,
        `- コンテキスト: ${agent.contextTokens.toLocaleString()} トークン`,
        `- 自動要約: ${agent.compactions} 回`
      ].join('\n')
    );
    this.iconPath = new vscode.ThemeIcon(STATE_ICON[agent.state] ?? 'circle-outline');
    this.contextValue = 'qwenAgent';
    this.command = {
      command: 'qwen38max.agents.focus',
      title: '思考を見る',
      arguments: [agent.id]
    };
  }
}

/** サイドバーのエージェント一覧 */
export class AgentTreeProvider implements vscode.TreeDataProvider<AgentTreeItem> {
  private readonly emitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeTreeData = this.emitter.event;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly swarm: SwarmManager) {
    // 高頻度更新を間引く
    this.swarm.onDidChange(() => {
      if (this.timer) {
        return;
      }
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.emitter.fire();
      }, 500);
    });
  }

  public refresh(): void {
    this.emitter.fire();
  }

  public getTreeItem(element: AgentTreeItem): vscode.TreeItem {
    return element;
  }

  public getChildren(): AgentTreeItem[] {
    const agents = this.swarm.agentInfos();
    if (agents.length === 0) {
      const placeholder = new vscode.TreeItem(
        'エージェントはまだいません',
        vscode.TreeItemCollapsibleState.None
      );
      placeholder.iconPath = new vscode.ThemeIcon('info');
      placeholder.command = {
        command: 'qwen38max.startSwarmTask',
        title: 'スウォームにタスクを依頼する'
      };
      return [placeholder as AgentTreeItem];
    }
    const order: Record<string, number> = {
      thinking: 0,
      working: 1,
      consulting: 2,
      waiting: 3,
      blocked: 4,
      idle: 5,
      done: 6,
      failed: 7,
      stopped: 8
    };
    return agents
      .sort((a, b) => {
        const d = (order[a.state] ?? 9) - (order[b.state] ?? 9);
        return d !== 0 ? d : b.updatedAt - a.updatedAt;
      })
      .slice(0, 400)
      .map((a) => new AgentTreeItem(a));
  }

  public dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.emitter.dispose();
  }
}

/** サイドバーのランタイム状態表示 */
export class RuntimeTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  private readonly emitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeTreeData = this.emitter.event;
  private status: RuntimeStatus;

  constructor(runtime: RuntimeManager) {
    this.status = runtime.getStatus();
    runtime.onDidChangeStatus((st) => {
      this.status = st;
      this.emitter.fire();
    });
  }

  public getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  public getChildren(): vscode.TreeItem[] {
    const st = this.status;
    const items: vscode.TreeItem[] = [];

    const head = new vscode.TreeItem(
      st.ready ? `${PRODUCT_NAME}: 稼働中` : st.installing ? '準備中…' : '未起動',
      vscode.TreeItemCollapsibleState.None
    );
    head.iconPath = new vscode.ThemeIcon(
      st.ready ? 'pass-filled' : st.installing ? 'sync~spin' : 'circle-outline'
    );
    head.description = st.detail;
    head.tooltip = st.detail;
    if (!st.ready && !st.installing) {
      head.command = {
        command: 'qwen38max.setupRuntime',
        title: '初回セットアップを実行'
      };
    }
    items.push(head);

    if (st.backend) {
      const b = new vscode.TreeItem(`バックエンド: ${st.backend}`, vscode.TreeItemCollapsibleState.None);
      b.iconPath = new vscode.ThemeIcon('server-process');
      items.push(b);
    }
    if (st.model) {
      const m = new vscode.TreeItem(`モデル: ${st.model}`, vscode.TreeItemCollapsibleState.None);
      m.iconPath = new vscode.ThemeIcon('chip');
      m.description = 'クリックで切替';
      m.tooltip = '別のモデルに切り替える、または新しいモデルを追加します。';
      m.command = { command: 'qwen38max.models.select', title: 'モデルを切り替える' };
      items.push(m);
    }
    if (st.baseUrl) {
      const u = new vscode.TreeItem(st.baseUrl, vscode.TreeItemCollapsibleState.None);
      u.iconPath = new vscode.ThemeIcon('plug');
      u.description = 'ローカル (無料)';
      items.push(u);
    }

    const actions: [string, string, string][] = [
      ['初回セットアップ (ダウンロード)', 'qwen38max.setupRuntime', 'cloud-download'],
      ['モデルを追加…', 'qwen38max.models.install', 'add'],
      ['モデルを切り替える…', 'qwen38max.models.select', 'chip'],
      ['エンジンを起動', 'qwen38max.startRuntime', 'play'],
      ['エンジンを停止', 'qwen38max.stopRuntime', 'debug-stop'],
      ['ログを表示', 'qwen38max.showLogs', 'output']
    ];
    for (const [label, command, icon] of actions) {
      const it = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.None);
      it.iconPath = new vscode.ThemeIcon(icon);
      it.command = { command, title: label };
      items.push(it);
    }
    return items;
  }

  public dispose(): void {
    this.emitter.dispose();
  }
}
