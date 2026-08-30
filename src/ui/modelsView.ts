import * as vscode from 'vscode';
import { formatBytes, relativeTimeJa } from '../core/util';
import type { InstalledModel } from '../core/types';
import { ModelManager } from '../runtime/modelManager';
import type { RuntimeManager } from '../runtime/runtimeManager';

/**
 * サイドバーの「モデル」ツリー。
 * 初回セットアップ以外でも、ここからいつでもモデルを追加・切替・削除できる。
 */

class ModelTreeItem extends vscode.TreeItem {
  constructor(public readonly model: InstalledModel) {
    super(model.label, vscode.TreeItemCollapsibleState.None);

    const size = model.sizeBytes > 0 ? formatBytes(model.sizeBytes) : 'サイズ不明';
    const when = model.modifiedAt > 0 ? relativeTimeJa(model.modifiedAt) : '';
    this.description = [
      model.active ? '● 使用中' : '',
      model.partial ? '⚠ 未完了' : '',
      size,
      when
    ]
      .filter(Boolean)
      .join(' · ');

    this.tooltip = new vscode.MarkdownString(
      [
        `**${model.label}**`,
        '',
        `- バックエンド: ${model.backend}`,
        `- 容量: ${size}`,
        model.detail ? `- 詳細: ${model.detail}` : '',
        when ? `- 更新: ${when}` : '',
        `- 状態: ${model.active ? '使用中' : model.partial ? 'ダウンロード未完了' : '待機'}`,
        '',
        model.partial
          ? '_ダウンロードが中断されています。もう一度追加すると再開できます。_'
          : model.active
            ? '_これが現在の推論に使われているモデルです。_'
            : '_クリックすると、このモデルに切り替えます。_'
      ]
        .filter(Boolean)
        .join('\n')
    );

    this.iconPath = new vscode.ThemeIcon(
      model.partial ? 'warning' : model.active ? 'pass-filled' : 'chip'
    );
    // package.json の menus から「切替」「削除」を出すための識別子
    this.contextValue = model.active ? 'qwenModelActive' : 'qwenModel';
    if (!model.active && !model.partial) {
      this.command = {
        command: 'qwen38max.models.use',
        title: 'このモデルに切り替える',
        arguments: [model.id]
      };
    }
  }
}

export class ModelTreeProvider implements vscode.TreeDataProvider<vscode.TreeItem> {
  private readonly emitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeTreeData = this.emitter.event;
  private cache: InstalledModel[] = [];
  private loading = false;
  private loaded = false;

  constructor(
    private readonly models: ModelManager,
    runtime: RuntimeManager
  ) {
    this.models.onDidChange(() => void this.reload());
    // ランタイムの状態が変わるとアクティブ表示も変わる
    runtime.onDidChangeStatus(() => void this.reload());
  }

  public refresh(): void {
    void this.reload();
  }

  /** 最新の一覧を取得して再描画する */
  private async reload(): Promise<void> {
    if (this.loading) {
      return;
    }
    this.loading = true;
    try {
      this.cache = await this.models.listInstalled();
      this.loaded = true;
    } finally {
      this.loading = false;
      this.emitter.fire();
    }
  }

  public getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  public getChildren(): vscode.TreeItem[] {
    if (!this.loaded) {
      // 初回は非同期で読み込み、読み込み中の表示を出す
      void this.reload();
      const it = new vscode.TreeItem('モデルを確認中…', vscode.TreeItemCollapsibleState.None);
      it.iconPath = new vscode.ThemeIcon('sync~spin');
      return [it];
    }

    const items: vscode.TreeItem[] = [];

    /* --- 現在使用中のモデル --- */
    const head = new vscode.TreeItem(
      `使用中: ${this.models.activeLabel()}`,
      vscode.TreeItemCollapsibleState.None
    );
    head.iconPath = new vscode.ThemeIcon('star-full');
    head.tooltip = '推論に使われているモデル。クリックで別のモデルに切り替えられます。';
    head.command = { command: 'qwen38max.models.select', title: 'モデルを選択' };
    items.push(head);

    /* --- 追加アクション --- */
    const add = new vscode.TreeItem('モデルを追加…', vscode.TreeItemCollapsibleState.None);
    add.iconPath = new vscode.ThemeIcon('cloud-download');
    add.tooltip =
      '一覧から選ぶ / HuggingFace を検索 / Ollama タグや URL を直接指定して追加します。';
    add.command = { command: 'qwen38max.models.install', title: 'モデルを追加' };
    items.push(add);

    /* --- 導入済み一覧 --- */
    if (this.cache.length === 0) {
      const empty = new vscode.TreeItem(
        'まだモデルがありません',
        vscode.TreeItemCollapsibleState.None
      );
      empty.iconPath = new vscode.ThemeIcon('info');
      empty.description = '「モデルを追加…」から導入できます';
      items.push(empty);
      return items;
    }

    const total = ModelManager.totalSize(this.cache);
    const sep = new vscode.TreeItem(
      `導入済み (${this.cache.length} 個 / ${formatBytes(total)})`,
      vscode.TreeItemCollapsibleState.None
    );
    sep.iconPath = new vscode.ThemeIcon('database');
    sep.tooltip = '端末内のモデルが使っている容量の合計です。';
    items.push(sep);

    for (const m of this.cache) {
      items.push(new ModelTreeItem(m));
    }
    return items;
  }

  /** id からモデルを引く (コマンド側で使う) */
  public find(id: string): InstalledModel | undefined {
    return this.cache.find((m) => m.id === id);
  }

  public current(): InstalledModel[] {
    return this.cache.slice();
  }

  public dispose(): void {
    this.emitter.dispose();
  }
}
