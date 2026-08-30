import * as vscode from 'vscode';
import { log } from '../core/logger';
import { formatBytes } from '../core/util';
import type {
  BackendKind,
  InstalledModel,
  ModelCatalogEntry,
  ModelRef
} from '../core/types';
import { PRODUCT_NAME, resolveTier } from './models';
import { getSettings } from '../core/config';
import {
  deleteOllamaModel,
  installOllama,
  isOllamaServing,
  listOllamaModelsDetailed,
  pullOllamaModel,
  resolveOllamaBinary,
  startOllamaServer
} from './ollama';
import {
  deleteLocalGguf,
  ensureGgufFile,
  ggufPathFor,
  listLocalGguf,
  servingModelPath
} from './llamacpp';
import { exists, ProgressReport } from './downloader';
import { listRepoGgufFiles, shardFilesFor } from './hfApi';
import { modelId, modelLabel, pickGgufFile, sortModels } from './modelRef';
import type { RuntimeManager } from './runtimeManager';

/**
 * 「初回セットアップ以外でも、いつでも他のモデルを入れられる」ようにする管理層。
 *
 * 責務:
 *   - 端末に入っているモデルの一覧 (Ollama + ローカル GGUF) を統合して返す
 *   - 任意のモデルを追加インストールする (Ollama タグ / HuggingFace GGUF / ローカル GGUF)
 *   - モデルを削除して容量を空ける
 *   - アクティブモデルを切り替える (設定に永続化し、ランタイムを載せ替える)
 *
 * どの操作も API キー不要・課金なしで完結する。
 */
export class ModelManager {
  private readonly emitter = new vscode.EventEmitter<void>();
  /** モデル一覧が変化したとき (追加・削除・切替) に発火 */
  public readonly onDidChange = this.emitter.event;

  constructor(private readonly runtime: RuntimeManager) {}

  private changed(): void {
    this.emitter.fire();
  }

  /* --------------------------------- 一覧 --------------------------------- */

  /**
   * 端末に入っているモデルを列挙する。
   * Ollama が起動していない場合でもローカル GGUF は返すため、
   * 「エンジン未起動だと何も見えない」という状態にはならない。
   */
  public async listInstalled(): Promise<InstalledModel[]> {
    const activeRef = this.activeRef();
    const activeId = activeRef ? modelId(activeRef) : undefined;
    const out: InstalledModel[] = [];

    /* --- Ollama --- */
    if (await isOllamaServing()) {
      try {
        for (const m of await listOllamaModelsDetailed()) {
          const ref: ModelRef = { kind: 'ollama', tag: m.name };
          out.push({
            id: modelId(ref),
            ref,
            label: m.name,
            sizeBytes: m.sizeBytes,
            modifiedAt: m.modifiedAt,
            backend: 'ollama',
            active: modelId(ref) === activeId,
            detail: m.detail
          });
        }
      } catch (err) {
        log.warn('models', 'Ollama 一覧取得に失敗', err);
      }
    }

    /* --- ローカル GGUF (llama.cpp) --- */
    const serving = servingModelPath();
    try {
      for (const g of await listLocalGguf()) {
        const ref: ModelRef = { kind: 'gguf', file: g.file };
        const id = modelId(ref);
        out.push({
          id,
          ref,
          label: g.file,
          sizeBytes: g.sizeBytes,
          modifiedAt: g.modifiedAt,
          backend: 'llamacpp',
          // 明示選択されている、あるいは実際に llama-server に載っている
          active: id === activeId || (!g.partial && serving === g.fullPath),
          partial: g.partial,
          detail: g.partial ? 'ダウンロード未完了' : undefined
        });
      }
    } catch (err) {
      log.warn('models', 'ローカル GGUF 一覧取得に失敗', err);
    }

    return sortModels(out);
  }

  /** 一覧の合計サイズ (容量把握用) */
  public static totalSize(models: InstalledModel[]): number {
    return models.reduce((n, m) => n + m.sizeBytes, 0);
  }

  /* ------------------------------ アクティブ ------------------------------ */

  /**
   * 現在アクティブに選択されているモデル参照。
   * 未設定 (= 自動選択) の場合は undefined を返す。
   */
  public activeRef(): ModelRef | undefined {
    return this.runtime.selectedModel();
  }

  /**
   * アクティブモデルを切り替える。
   * 設定に永続化してからランタイムを載せ替えるため、VS Code を再起動しても保たれる。
   */
  public async activate(
    ref: ModelRef,
    onProgress?: ProgressReport,
    signal?: AbortSignal
  ): Promise<void> {
    // 未取得なら先に取得する (「選んだのに動かない」を防ぐ)
    const present = await this.isInstalled(ref);
    if (!present) {
      onProgress?.(`${modelLabel(ref)} が未取得のため先にダウンロードします…`);
      await this.install(ref, onProgress, signal);
    }
    await this.runtime.switchModel(ref, onProgress, signal);
    this.changed();
    log.info('models', `アクティブモデルを切り替え: ${modelId(ref)}`);
  }

  /** 明示選択を解除して自動選択 (端末メモリに応じた既定) に戻す */
  public async resetToAuto(
    onProgress?: ProgressReport,
    signal?: AbortSignal
  ): Promise<void> {
    await this.runtime.switchModel(undefined, onProgress, signal);
    this.changed();
  }

  /** そのモデルが既に端末にあるか */
  public async isInstalled(ref: ModelRef): Promise<boolean> {
    if (ref.kind === 'ollama') {
      if (!(await isOllamaServing())) {
        return false;
      }
      const list = await listOllamaModelsDetailed();
      return list.some((m) => m.name === ref.tag);
    }
    if (ref.localPath) {
      return await exists(ref.localPath);
    }
    if (!ref.file) {
      return false;
    }
    return await exists(ggufPathFor(ref.file));
  }

  /* -------------------------------- 追加 -------------------------------- */

  /**
   * 任意のモデルを端末に追加する。
   *
   * - `ollama` 参照: Ollama を (必要なら導入・起動して) pull する
   * - `gguf` 参照 (repo あり): HuggingFace から取得。file 未指定なら
   *   リポジトリのファイル一覧から最適な量子化を自動選択する
   * - `gguf` 参照 (localPath): 既にあるファイルなので何もしない
   *
   * 戻り値は実際に確定した参照 (file が自動選択で埋まる場合があるため)。
   */
  public async install(
    ref: ModelRef,
    onProgress?: ProgressReport,
    signal?: AbortSignal
  ): Promise<ModelRef> {
    const report: ProgressReport = (m, p) => {
      log.info('models', m);
      onProgress?.(m, p);
    };

    if (ref.kind === 'ollama') {
      await this.installOllamaTag(ref.tag, report, signal);
      this.changed();
      return ref;
    }

    /* --- ローカルファイル指定: ダウンロード不要 --- */
    if (ref.localPath) {
      if (!(await exists(ref.localPath))) {
        throw new Error(`ファイルが見つかりません: ${ref.localPath}`);
      }
      report(`ローカルファイルを使用します: ${ref.localPath}`, 100);
      this.changed();
      return ref;
    }

    if (!ref.repo) {
      // repo が無く file だけ → 既にダウンロード済みの想定
      if (ref.file && (await exists(ggufPathFor(ref.file)))) {
        report(`既に存在します: ${ref.file}`, 100);
        this.changed();
        return ref;
      }
      throw new Error(
        `${ref.file || '(不明)'} の取得元が分かりません。` +
          'HuggingFace のリポジトリ (owner/name) か URL を指定してください。'
      );
    }

    /* --- HuggingFace から取得 --- */
    report(`${ref.repo} のファイル一覧を取得中…`);
    const info = await listRepoGgufFiles(ref.repo, signal);
    if (info.gated) {
      throw new Error(
        `${ref.repo} は利用許諾が必要な (gated) リポジトリのため、` +
          'このまま自動ダウンロードできません。HuggingFace で許諾したうえで、' +
          'ダウンロード済みの GGUF をローカルパス指定で追加してください。'
      );
    }
    if (info.ggufFiles.length === 0) {
      throw new Error(
        `${ref.repo} に GGUF ファイルが見つかりませんでした。` +
          'GGUF 形式で配布されているリポジトリ (例: *-GGUF) を指定してください。'
      );
    }

    const chosen = pickGgufFile(info.ggufFiles, ref.file || undefined);
    if (!chosen) {
      throw new Error(`${ref.repo} から使用する GGUF を決定できませんでした。`);
    }

    // 分割 GGUF は全シャードを取得する必要がある
    const shards = shardFilesFor(chosen, info.ggufFiles);
    if (shards.length > 1) {
      report(`分割モデルを検出: ${shards.length} 個のファイルを順に取得します`);
    }
    let first = '';
    for (let i = 0; i < shards.length; i++) {
      const f = shards[i];
      const prefix = shards.length > 1 ? `[${i + 1}/${shards.length}] ` : '';
      const p = await ensureGgufFile(
        ref.repo,
        f,
        (m, pct) => report(`${prefix}${m}`, pct),
        signal,
        f
      );
      if (i === 0) {
        first = p;
      }
    }
    report(`${chosen} の取得が完了しました`, 100);
    this.changed();
    return { kind: 'gguf', repo: ref.repo, file: shards[0], localPath: first || undefined };
  }

  /** カタログ項目から追加する (バックエンドは設定と実現可能性から選ぶ) */
  public async installFromCatalog(
    entry: ModelCatalogEntry,
    preferred: BackendKind | 'auto',
    onProgress?: ProgressReport,
    signal?: AbortSignal
  ): Promise<ModelRef> {
    const ref = this.catalogToRef(entry, preferred);
    if (!ref) {
      throw new Error(
        `${entry.label} は選択したバックエンドで導入できません。` +
          (entry.ollamaTag ? 'Ollama を選択してください。' : 'llama.cpp を選択してください。')
      );
    }
    return await this.install(ref, onProgress, signal);
  }

  /**
   * カタログ項目を、指定バックエンドで導入可能な ModelRef に変換する。
   * `auto` の場合は現在の設定・利用可能性に沿って決める。
   */
  public catalogToRef(
    entry: ModelCatalogEntry,
    preferred: BackendKind | 'auto'
  ): ModelRef | undefined {
    const wantOllama = preferred === 'ollama';
    const wantGguf = preferred === 'llamacpp';
    if (wantOllama) {
      return entry.ollamaTag ? { kind: 'ollama', tag: entry.ollamaTag } : undefined;
    }
    if (wantGguf) {
      return entry.gguf ? { kind: 'gguf', repo: entry.gguf.repo, file: entry.gguf.file } : undefined;
    }
    // auto: 設定の backend を優先し、無ければあるほうを使う
    const s = getSettings();
    if (s.runtime.backend === 'llamacpp' && entry.gguf) {
      return { kind: 'gguf', repo: entry.gguf.repo, file: entry.gguf.file };
    }
    if (entry.ollamaTag) {
      return { kind: 'ollama', tag: entry.ollamaTag };
    }
    if (entry.gguf) {
      return { kind: 'gguf', repo: entry.gguf.repo, file: entry.gguf.file };
    }
    return undefined;
  }

  private async installOllamaTag(
    tag: string,
    report: ProgressReport,
    signal?: AbortSignal
  ): Promise<void> {
    if (!(await isOllamaServing())) {
      let bin = await resolveOllamaBinary();
      if (!bin) {
        if (!getSettings().runtime.autoDownload) {
          throw new Error(
            'Ollama が見つかりません (自動ダウンロードが無効です)。' +
              'qwen38max.runtime.autoDownload を有効にしてください。'
          );
        }
        report('Ollama を端末内に導入します…');
        bin = await installOllama(report, signal);
      }
      report('Ollama サーバーを起動中…');
      await startOllamaServer(bin, signal);
    }
    report(`${tag} をダウンロードします…`, 0);
    await pullOllamaModel(tag, report, signal);
  }

  /* -------------------------------- 削除 -------------------------------- */

  /**
   * モデルを削除して容量を空ける。
   * アクティブモデルを削除しようとした場合は、事故防止のため拒否する。
   */
  public async remove(model: InstalledModel): Promise<void> {
    const active = this.activeRef();
    if (active && modelId(active) === model.id) {
      throw new Error(
        `${model.label} は現在アクティブなモデルです。\n` +
          '先に別のモデルへ切り替えてから削除してください。'
      );
    }
    if (model.ref.kind === 'ollama') {
      await deleteOllamaModel(model.ref.tag);
    } else {
      await deleteLocalGguf(model.ref.localPath ?? model.ref.file);
    }
    this.changed();
    log.info('models', `削除完了: ${model.id} (${formatBytes(model.sizeBytes)})`);
  }

  /* ------------------------------ 表示補助 ------------------------------ */

  /** 現在アクティブなモデルの表示名 (未選択なら自動選択の内容) */
  public activeLabel(): string {
    const ref = this.activeRef();
    if (ref) {
      return modelLabel(ref);
    }
    const st = this.runtime.getStatus();
    if (st.model) {
      return `${st.model} (自動選択)`;
    }
    const tier = resolveTier(getSettings().runtime.modelTier);
    return `${tier.label} (自動選択・未起動)`;
  }

  /** UI 用の一言サマリ */
  public async summary(): Promise<string> {
    const list = await this.listInstalled();
    const total = ModelManager.totalSize(list);
    return `${PRODUCT_NAME}: ${list.length} 個のモデル / 合計 ${formatBytes(total)}`;
  }

  public dispose(): void {
    this.emitter.dispose();
  }
}
