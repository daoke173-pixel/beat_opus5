import * as vscode from 'vscode';
import * as os from 'os';
import * as fs from 'fs';
import { log } from '../core/logger';
import { getSettings } from '../core/config';
import type { BackendKind, ModelRef, ModelTierSpec, RuntimeStatus } from '../core/types';
import { PRODUCT_NAME, pickInstalledQwen, resolveTier } from './models';
import { deserializeRef, serializeRef } from './modelRef';
import { contextClampNote, effectiveContextSize, nativeContextFor } from './modelContext';
import {
  QWEN38_27B_Q8,
  kvElemBytes,
  lowMemoryClampNote,
  lowMemoryContextLimit,
  normalModeContextLimit,
  shouldUseLowMemory
} from './memoryPlan';
import { validateSpecType } from './speedPlan';
import { findLmStudio, pickLmStudioModel, probeLmStudio } from './lmstudio';
import {
  OLLAMA_BASE,
  installOllama,
  isOllamaServing,
  listOllamaModels,
  pullOllamaModel,
  resolveOllamaBinary,
  startOllamaServer,
  stopOllamaServer
} from './ollama';
import {
  ensureGguf,
  ensureGgufFile,
  ggufPathFor,
  installLlamaCpp,
  isLlamaServing,
  resolveLlamaServer,
  servingModelPath,
  startLlamaServer,
  stopLlamaServer
} from './llamacpp';

/** ModelRef を人が読める 1 行にする (エラーメッセージ・状態表示用) */
function describeRef(ref: ModelRef): string {
  if (ref.kind === 'ollama') {
    return `${ref.tag} (Ollama)`;
  }
  if (ref.localPath) {
    return `${ref.file} (ローカルファイル)`;
  }
  return ref.repo ? `${ref.repo} / ${ref.file}` : ref.file;
}

export interface RuntimeEndpoint {
  backend: BackendKind;
  baseUrl: string;
  model: string;
  apiKey?: string;
}

/**
 * 「初回に端末内へ Qwen3.8 Max を用意し、以後ずっと完全無料で使う」ための管理層。
 *
 * 1. すでに動いているローカルエンジンがあれば再利用
 * 2. 実行ファイルがあれば起動
 * 3. 無ければ公式配布物を自動ダウンロード (Ollama → llama.cpp フォールバック)
 * 4. モデル重みも未取得なら自動取得
 *
 * どの経路でも API キー・課金・サインインは不要。
 */
export class RuntimeManager implements vscode.Disposable {
  private endpoint: RuntimeEndpoint | undefined;
  private preparing: Promise<RuntimeEndpoint> | undefined;
  private status: RuntimeStatus = {
    ready: false,
    backend: null,
    baseUrl: null,
    model: null,
    detail: '未初期化',
    installing: false
  };
  private readonly emitter = new vscode.EventEmitter<RuntimeStatus>();
  public readonly onDidChangeStatus = this.emitter.event;

  public getStatus(): RuntimeStatus {
    return { ...this.status };
  }

  public getEndpoint(): RuntimeEndpoint | undefined {
    return this.endpoint;
  }

  /* --------------------------- モデルの明示選択 --------------------------- */

  /**
   * ユーザーが明示的に選択したモデル。
   * 設定 `qwen38max.runtime.selectedModel` に永続化されるため、
   * VS Code を再起動しても選択が保たれる。
   * 未設定なら undefined = 端末メモリに応じた自動選択。
   */
  public selectedModel(): ModelRef | undefined {
    const raw = getSettings().runtime.selectedModel;
    return raw ? deserializeRef(raw) : undefined;
  }

  /**
   * アクティブモデルを切り替える。
   *
   * llama.cpp は 1 プロセス 1 モデルなので、切り替えにはサーバー再起動が必要。
   * Ollama は複数モデルを保持できるため、エンドポイントの model 名を変えるだけで済む。
   *
   * `ref` に undefined を渡すと明示選択を解除し、自動選択に戻す。
   */
  public async switchModel(
    ref: ModelRef | undefined,
    progress?: (msg: string, pct?: number) => void,
    signal?: AbortSignal
  ): Promise<RuntimeEndpoint> {
    const config = vscode.workspace.getConfiguration('qwen38max');
    await config.update(
      'runtime.selectedModel',
      ref ? serializeRef(ref) : '',
      vscode.ConfigurationTarget.Global
    );

    // llama.cpp で別モデルに載せ替える場合はサーバーを落として再構築する。
    // Ollama の場合はサーバーを落とす必要がない (モデルは要求時にロードされる)。
    if (this.endpoint?.backend === 'llamacpp') {
      stopLlamaServer();
    }
    this.endpoint = undefined;
    this.setStatus({
      ready: false,
      detail: ref ? `モデルを切り替えています: ${describeRef(ref)}` : 'モデルを自動選択に戻しています'
    });
    return await this.ensureReady(progress, signal);
  }

  private setStatus(patch: Partial<RuntimeStatus>): void {
    this.status = { ...this.status, ...patch };
    this.emitter.fire(this.getStatus());
  }

  /** 準備済みならそのまま、未準備なら準備を開始して待つ (多重呼び出しは共有) */
  public async ensureReady(
    progress?: (msg: string, pct?: number) => void,
    signal?: AbortSignal
  ): Promise<RuntimeEndpoint> {
    if (this.endpoint) {
      return this.endpoint;
    }
    if (!this.preparing) {
      this.preparing = this.prepare(progress, signal).finally(() => {
        this.preparing = undefined;
      });
    }
    return this.preparing;
  }

  private report(
    progress: ((msg: string, pct?: number) => void) | undefined,
    msg: string,
    pct?: number
  ): void {
    log.info('runtime', msg);
    this.setStatus({ detail: msg });
    progress?.(msg, pct);
  }

  private async prepare(
    progress?: (msg: string, pct?: number) => void,
    signal?: AbortSignal
  ): Promise<RuntimeEndpoint> {
    const s = getSettings();
    this.setStatus({ installing: true, ready: false });
    try {
      // --- custom: ユーザー指定の OpenAI 互換エンドポイント ---
      if (s.runtime.backend === 'custom') {
        const ep: RuntimeEndpoint = {
          backend: 'custom',
          baseUrl: s.runtime.customBaseUrl.replace(/\/+$/, ''),
          model: s.runtime.customModel || 'qwen3',
          apiKey: s.runtime.customApiKey || undefined
        };
        this.commit(ep, 'カスタムエンドポイントを使用します');
        return ep;
      }

      const tier = resolveTier(s.runtime.modelTier);
      const selected = this.selectedModel();

      // ユーザーがモデルを明示選択している場合、そのモデルが動く
      // バックエンドを最優先する。選択を勝手に無視して別モデルを
      // 起動してしまうと「切り替えたのに変わらない」事故になる。
      const order: BackendKind[] = selected
        ? selected.kind === 'ollama'
          ? ['ollama']
          : ['llamacpp']
        : s.runtime.backend === 'auto'
          ? // **LM Studio を最優先で探す。**
            // 既に起動しているなら、それは利用者が「これで動かしたい」と
            // 意思表示している状態である。勝手に別のエンジンを入れて
            // 二重にモデルを常駐させるのは失礼だし RAM も食う。
            // 見つからなければ従来どおり Ollama → llama.cpp と進む。
            ['lmstudio', 'ollama', 'llamacpp']
          : [s.runtime.backend as BackendKind];

      const errors: string[] = [];
      for (const backend of order) {
        try {
          const ep =
            backend === 'lmstudio'
              ? await this.prepareLmStudio(progress, signal)
              : backend === 'ollama'
                ? await this.prepareOllama(tier, progress, signal, selected)
                : await this.prepareLlamaCpp(tier, progress, signal, selected);
          this.commit(ep, `${PRODUCT_NAME} 準備完了 (${backend} / ${ep.model})`);
          return ep;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn('runtime', `${backend} の準備に失敗: ${msg}`);
          errors.push(`${backend}: ${msg}`);
          if (signal?.aborted) {
            throw err;
          }
        }
      }
      throw new Error(
        `ローカルエンジンを準備できませんでした。\n${errors.join('\n')}\n` +
          (selected
            ? `選択中のモデル: ${describeRef(selected)}\n` +
              'このモデルを使えない場合は「モデルを選択」から別のモデルに切り替えてください。\n'
            : '') +
          '設定 qwen38max.runtime.backend を custom にして、既存の OpenAI 互換エンドポイントを指定することもできます。'
      );
    } finally {
      this.setStatus({ installing: false });
    }
  }

  private commit(ep: RuntimeEndpoint, detail: string): void {
    this.endpoint = ep;
    this.setStatus({
      ready: true,
      backend: ep.backend,
      baseUrl: ep.baseUrl,
      model: ep.model,
      detail
    });
    log.info('runtime', detail);
  }

  /* ----------------------------- LM Studio ------------------------------ */

  /**
   * LM Studio / LM Studio Bionic の OpenAI 互換サーバーに接続する。
   *
   * ここでは**何も起動しない**。LM Studio は GUI アプリであり、
   * 拡張が勝手にプロセスを立てるべきものではない。
   * 起動済みのものを見つけて使うだけにする。
   *
   * モデル識別子は `/v1/models` から自動で決める。
   * 手で転記させると綴り違いで 404 になり、上位からは
   * 「接続に失敗」としか見えない事故になるためである。
   */
  private async prepareLmStudio(
    progress?: (msg: string, pct?: number) => void,
    signal?: AbortSignal
  ): Promise<RuntimeEndpoint> {
    const s = getSettings();
    this.report(progress, 'LM Studio を探しています…');

    const configured = s.runtime.lmStudioBaseUrl;
    const found = configured
      ? // 明示指定がある場合は候補探索の前にその URL を尊重する
        (await probeLmStudio(configured, 2500, signal)) ??
        (await findLmStudio(configured, signal))
      : await findLmStudio('', signal);

    if (!found) {
      throw new Error(
        'LM Studio が見つかりませんでした。\n' +
          '- LM Studio (または LM Studio Bionic) を起動してください\n' +
          '- LM Studio の「Developer」タブでローカルサーバーを開始してください\n' +
          '- 既定以外のポートを使っている場合は設定 ' +
          'qwen38max.runtime.lmStudioBaseUrl に指定してください ' +
          '(例: http://127.0.0.1:1234/v1)'
      );
    }

    const model = pickLmStudioModel(found.models, s.runtime.lmStudioModel);
    if (!model) {
      throw new Error(
        `LM Studio (${found.baseUrl}) に接続できましたが、使えるモデルがありません。\n` +
          'LM Studio でモデルを 1 つロードしてください。\n' +
          '(埋め込み専用モデルは会話に使えないため除外しています)\n' +
          '特定のモデルを使いたい場合は設定 qwen38max.runtime.lmStudioModel に識別子を指定してください。'
      );
    }

    // LM Studio は API キーを要求しないが、実装によっては任意の値を要る場合がある。
    // 送っても無害なのでダミーを入れておく (未設定で 401 になる事故を避ける)。
    return {
      backend: 'lmstudio',
      baseUrl: found.baseUrl,
      model,
      apiKey: s.runtime.customApiKey || 'lm-studio'
    };
  }

  /* ------------------------------- Ollama ------------------------------- */

  private async prepareOllama(
    tier: ModelTierSpec,
    progress?: (msg: string, pct?: number) => void,
    signal?: AbortSignal,
    selected?: ModelRef
  ): Promise<RuntimeEndpoint> {
    const s = getSettings();

    let serving = await isOllamaServing();
    if (!serving) {
      let bin = await resolveOllamaBinary();
      if (!bin) {
        if (!s.runtime.autoDownload) {
          throw new Error(
            'Ollama が見つかりません (自動ダウンロードが無効です)。qwen38max.runtime.autoDownload を有効にしてください。'
          );
        }
        this.report(progress, `${PRODUCT_NAME} の実行環境を端末内に導入します…`);
        bin = await installOllama((m, p) => this.report(progress, m, p), signal);
      }
      this.report(progress, 'ローカル推論サーバーを起動中…');
      await startOllamaServer(bin, signal);
      serving = true;
    }

    const installed = await listOllamaModels();

    /* --- ユーザーが明示選択したモデルを最優先で使う --- */
    if (selected && selected.kind === 'ollama') {
      let model = selected.tag;
      if (!installed.includes(model)) {
        if (!s.runtime.autoDownload) {
          throw new Error(
            `選択中のモデル ${model} が未取得です (自動ダウンロードが無効)。`
          );
        }
        this.report(progress, `${model} をダウンロードします…`);
        await pullOllamaModel(model, (m, p) => this.report(progress, m, p), signal);
      }
      return { backend: 'ollama', baseUrl: `${OLLAMA_BASE}/v1`, model };
    }

    // モデル解決: 既存の Qwen があれば再利用、無ければ pull
    let model = pickInstalledQwen(installed, tier.ollamaTag);
    if (!model) {
      if (!s.runtime.autoDownload) {
        throw new Error(
          `モデル ${tier.ollamaTag} が未取得です (自動ダウンロードが無効)。`
        );
      }
      this.report(progress, `${tier.label} を端末内にダウンロードします…`);
      await pullOllamaModel(tier.ollamaTag, (m, p) => this.report(progress, m, p), signal);
      model = tier.ollamaTag;
    }

    return {
      backend: 'ollama',
      baseUrl: `${OLLAMA_BASE}/v1`,
      model
    };
  }

  /* ------------------------------ llama.cpp ----------------------------- */

  private async prepareLlamaCpp(
    tier: ModelTierSpec,
    progress?: (msg: string, pct?: number) => void,
    signal?: AbortSignal,
    selected?: ModelRef
  ): Promise<RuntimeEndpoint> {
    const s = getSettings();
    const port = s.runtime.llamaServerPort;

    // 外部で既に llama-server が動いている場合 (拡張機能の管理外) は
    // モデルを載せ替えられないため、そのまま使う。
    // 自分が起動したプロセスなら startLlamaServer が載せ替えを行う。
    const externalServing = (await isLlamaServing(port)) && !servingModelPath();
    if (externalServing) {
      const label = selected && selected.kind === 'gguf' ? selected.file : tier.ggufFile;
      this.report(
        progress,
        `既存の llama-server (ポート ${port}) を使用します。` +
          'モデルの切り替えには、そのサーバーを停止してから再実行してください。'
      );
      return {
        backend: 'llamacpp',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: label
      };
    }

    let bin = await resolveLlamaServer();
    if (!bin) {
      if (!s.runtime.autoDownload) {
        throw new Error('llama.cpp が見つかりません (自動ダウンロードが無効)。');
      }
      this.report(progress, 'llama.cpp を端末内に導入します…');
      bin = await installLlamaCpp((m, p) => this.report(progress, m, p), signal);
    }

    /* --- 使用するモデルファイルを決める --- */
    let modelPath: string;
    let modelName: string;
    if (selected && selected.kind === 'gguf') {
      modelName = selected.file || tier.ggufFile;
      if (selected.localPath) {
        // ユーザー指定のローカルファイルをそのまま使う
        modelPath = selected.localPath;
      } else if (selected.repo) {
        this.report(progress, `${modelName} を準備中…`);
        modelPath = await ensureGgufFile(
          selected.repo,
          selected.file,
          (m, p) => this.report(progress, m, p),
          signal,
          modelName
        );
      } else {
        // repo 不明 = 既にダウンロード済みのファイル名指定
        modelPath = ggufPathFor(selected.file);
      }
    } else {
      this.report(progress, `${tier.label} の重みを準備中…`);
      modelPath = await ensureGguf(tier, (m, p) => this.report(progress, m, p), signal);
      modelName = tier.ggufFile;
    }

    // llama-server の `-c` はそのまま KV キャッシュの確保量になる。
    // 設定値 (既定 262,144 = Qwen3.8-27B の窓) を窓の小さいモデルに
    // 渡すと起動できないか、確保に失敗するため、モデルの実力で頭打ちにする。
    const nativeLimit = selected
      ? nativeContextFor(selected) ?? tier.nativeContext
      : tier.nativeContext;
    let contextSize = effectiveContextSize(s.runtime.contextSize, nativeLimit);
    const clampNote = contextClampNote(
      s.runtime.contextSize,
      nativeLimit,
      selected ? describeRef(selected) : tier.label
    );
    if (clampNote) {
      log.info('runtime', clampNote);
      this.report(progress, clampNote);
    }

    // ---- 低 RAM モード (層ストリーミング) の判定 ----
    // 重みを RAM に常駐させず mmap 経由で「いま必要な層」だけ載せる。
    // 演算に使う数値は元の量子化重みそのままなので出力は bit 単位で同一。
    const lowMemory = this.resolveLowMemory(s.runtime.lowMemory, modelPath);
    const freeBytes = os.freemem();
    const budget = freeBytes * 0.8;
    const kvElem = kvElemBytes(s.runtime.kvCacheType);

    // KV キャッシュは文脈長に比例して膨らみ、長い文脈では重みより大きくなる。
    // 262,144 トークンの KV は 27B 級で 64 GiB に達するため、
    // **低 RAM モードかどうかに関係なく**予算内に収める必要がある。
    // ここを低 RAM モード限定にすると、通常モードで起動失敗する。
    const ramLimit = lowMemory
      ? lowMemoryContextLimit(QWEN38_27B_Q8, budget, { kvBytesPerElem: kvElem })
      : normalModeContextLimit(QWEN38_27B_Q8, this.modelBytesOf(modelPath), freeBytes, {
          kvBytesPerElem: kvElem
        });
    const applied = Math.min(contextSize, ramLimit);
    const note = lowMemoryClampNote(QWEN38_27B_Q8, contextSize, applied, budget, {
      lowMemory,
      kvBytesPerElem: kvElem
    });
    if (note) {
      log.info('runtime', note);
      this.report(progress, note);
    }
    contextSize = applied;

    if (lowMemory) {
      log.info(
        'runtime',
        '低 RAM モードで起動します (重みは mmap でストリーミング / 精度は無変更 / 速度は大幅に低下)'
      );
    }

    this.report(
      progress,
      lowMemory ? 'ローカル推論サーバーを起動中… (低 RAM モード)' : 'ローカル推論サーバーを起動中…'
    );
    await startLlamaServer(
      {
        bin,
        modelPath,
        port,
        contextSize,
        gpuLayers: s.runtime.gpuLayers,
        parallel: Math.max(2, Math.min(64, s.swarm.concurrency)),
        lowMemory,
        kvCacheType: s.runtime.kvCacheType,
        // 速度系: 出力を変えずに速くする設定だけを渡す。
        // 低 RAM モードのときはディスク読み出しが律速なので、
        // 投機的デコードの効果は薄いが害も無い (受理されれば読み出し回数が減る)。
        specType: this.resolveSpecType(s.runtime.specType, progress),
        specDraftMax: s.runtime.specDraftMax,
        cacheReuse: s.runtime.cacheReuse,
        // 代償ゼロの RAM 削減。アテンションのスコア行列を materialize しない。
        // 文脈 262,144 では 32 GiB → 48 MiB になり、速度は落ちるどころか上がる。
        // 低 RAM モードかどうかに関係なく有効にする (無効にする理由が無い)。
        flashAttention: s.runtime.flashAttention,
        ubatch: s.runtime.ubatch
      },
      signal
    );

    return {
      backend: 'llamacpp',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: modelName
    };
  }

  /**
   * 低 RAM モードを使うかを決める。
   *
   * `auto` のときだけ端末を見て判定する。
   * ファイルサイズが取れない場合は「載る」側 (=低 RAM モードを使わない) に倒す。
   * 使わなくても mmap のおかげで多くの環境では動くのに対し、
   * 使うと 40 倍以上遅くなるため、迷ったら速い側を選ぶのが正しい。
   */
  /**
   * 投機的デコードの方式を検証してから返す。
   *
   * 設定でうっかり `draft-eagle3` を選ぶと約 1 GiB を追加で常駐してしまう。
   * 「速度以外を犠牲にしない」という前提が崩れるので、
   * その場合は黙って無効化せず、理由を伝えたうえで投機なしに落とす。
   * 黙って落とすと「設定したのに速くならない」という不可解な状態になる。
   */
  private resolveSpecType(
    specType: string,
    progress?: (msg: string, pct?: number) => void
  ): string {
    const check = validateSpecType(specType);
    if (check.ok) {
      if (check.reason) {
        log.warn('runtime', check.reason);
      }
      return specType;
    }
    const msg =
      `投機的デコードの方式 "${specType}" は使用しません: ${check.reason} ` +
      '設定 qwen38max.runtime.specType を ngram-mod などに変更してください。';
    log.warn('runtime', msg);
    this.report(progress, msg);
    return 'none';
  }

  private resolveLowMemory(mode: 'auto' | 'on' | 'off', modelPath: string): boolean {
    if (mode === 'on') {
      return true;
    }
    if (mode === 'off') {
      return false;
    }
    const modelBytes = this.modelBytesOf(modelPath);
    if (modelBytes === 0) {
      // サイズ不明。勝手に極端な減速を招かないよう通常モードにする。
      return false;
    }
    // 判定には設定文脈ではなく最小限の文脈を使う (shouldUseLowMemory 内で担保)。
    // 設定値 262,144 を渡すと KV だけで 64 GiB を要求し、
    // どんな端末でも「低 RAM モードが必要」になってしまう。
    const decided = shouldUseLowMemory(modelBytes, os.freemem());
    if (decided) {
      log.info(
        'runtime',
        `空き RAM が不足しているため低 RAM モードを自動選択しました ` +
          `(モデル ${(modelBytes / 1024 ** 3).toFixed(1)} GiB / ` +
          `空き ${(os.freemem() / 1024 ** 3).toFixed(1)} GiB)`
      );
    }
    return decided;
  }

  /** モデルファイルの実測サイズ。取れない場合は 0 (= 不明)。 */
  private modelBytesOf(modelPath: string): number {
    try {
      return fs.statSync(modelPath).size;
    } catch {
      return 0;
    }
  }

  /* -------------------------------- 停止 -------------------------------- */

  public stop(): void {
    stopOllamaServer();
    stopLlamaServer();
    this.endpoint = undefined;
    this.setStatus({
      ready: false,
      backend: null,
      baseUrl: null,
      model: null,
      detail: '停止しました'
    });
  }

  public dispose(): void {
    this.emitter.dispose();
  }
}
