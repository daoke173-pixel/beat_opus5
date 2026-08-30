import * as vscode from 'vscode';
import type { BackendKind, Freshness } from './types';
import type { LogLevel } from './logger';

/**
 * 設定へのアクセスを 1 か所に集約する。
 * 数値設定は不正値でも壊れないようクランプする。
 */
export interface Settings {
  runtime: {
    backend: 'auto' | BackendKind;
    modelTier: 'auto' | 'nano' | 'small' | 'medium' | 'large' | 'xlarge';
    /**
     * ユーザーが明示的に選択したモデル (serializeRef 形式)。
     * 空文字なら端末メモリに応じた自動選択。
     * 例: `ollama:qwen3.8:27b` / `gguf:unsloth/X-GGUF/x-Q4_K_M.gguf` / `gguf-file:/path/x.gguf`
     */
    selectedModel: string;
    customBaseUrl: string;
    customApiKey: string;
    customModel: string;
    /**
     * LM Studio / LM Studio Bionic のベース URL。
     * 空なら既定 (127.0.0.1:1234) と localhost を自動で探す。
     */
    lmStudioBaseUrl: string;
    /**
     * LM Studio で使うモデル識別子。
     * 空ならロード済みモデルから自動選択する (Qwen 系を優先)。
     */
    lmStudioModel: string;
    llamaServerPort: number;
    contextSize: number;
    gpuLayers: number;
    autoStart: boolean;
    autoDownload: boolean;
    /**
     * 低 RAM モード (層ストリーミング)。
     *
     * `auto` は端末の空き RAM とモデルサイズを比べて自動判定する。
     * `on` は常駐 RAM を「計算中の 1 層 + 触れた埋め込み行」だけに抑え、
     * 演算に使う数値は元の量子化重みそのままなので**出力は bit 単位で同一**。
     * 代償はディスク読み出しによる大幅な減速。
     */
    lowMemory: 'auto' | 'on' | 'off';
    /**
     * KV キャッシュの量子化型。
     * 低 RAM モードで文脈長を稼ぐために使う。
     * 重みと違い KV は**非可逆**なので、既定 (f16) では触らない。
     */
    kvCacheType: 'f16' | 'q8_0' | 'q4_0';
    /**
     * 投機的デコードの方式 (`--spec-type`)。
     *
     * 投機的デコードは「1 回の重み読み出しで複数トークンを確定させる」手法で、
     * **出力分布が厳密に同一であることが証明されている**
     * (Leviathan et al., arXiv:2211.17192)。つまり品質を一切変えずに速くなる。
     *
     * 既定の `ngram-mod` はドラフトモデルを持たない自己投機なので、
     * 追加 RAM が約 16 MB しかない (モデル 26.72 GiB に対して 0.06%)。
     * `draft-eagle3` は最大 6.5 倍まで伸びるが約 1 GiB を常駐するため、
     * 「RAM を増やさない」ことを優先して既定にはしない。
     */
    specType: 'none' | 'ngram-mod' | 'ngram-simple' | 'ngram-map-k' | 'draft-eagle3';
    /** 最大ドラフト長 (`--spec-draft-n-max`)。0 で llama.cpp の既定に任せる。 */
    specDraftMax: number;
    /**
     * 前置き計算の再利用の最小チャンク (`--cache-reuse`)。
     * 同じ system prompt の prefill を毎回やり直す無駄を消す。
     * 計算を省くだけなので出力は変わらない。0 で無効。
     */
    cacheReuse: number;
    /**
     * アテンションのタイル化 (`--flash-attn`)。
     *
     * **代償を一切払わずに RAM を減らせる唯一の設定である。**
     *
     * llama.cpp の既定は QK^T のスコア行列を fp32 で丸ごと確保するため、
     * 文脈 262,144 では 64 x 512 x 262144 x 4 = **32 GiB** を消費する。
     * これはモデルの重み総量 26.72 GiB より大きい。
     * タイル化すると文脈長に依存しない 48 MiB になる (arXiv:2205.14135)。
     *
     * 速度は落ちない (メモリ帯域の往復が減るので上がる)。
     * 品質も落ちない (近似ではなく厳密なアテンションを計算する)。
     * 変わるのは浮動小数の総和順序、つまり最下位ビットの再現性だけなので、
     * bit 単位の再現性が要る用途のために `off` を選べるようにしてある。
     */
    flashAttention: 'auto' | 'on' | 'off';
    /**
     * 物理バッチ長 (`-ub` / `--ubatch-size`)。0 で llama.cpp の既定 (512) に任せる。
     *
     * スコア行列は ubatch に**線形**なので、ここを下げれば RAM は確実に減る。
     * ただし ubatch は前置き計算 (prefill) の並列度そのものなので、
     * 下げると**前置きが遅くなる**。つまり代償のある手段であり、
     * 既定は 0 (触らない)。RAM を優先したい場合だけ明示的に設定する。
     */
    ubatch: number;
  };
  generation: {
    temperature: number;
    topP: number;
    maxTokens: number;
    thinking: boolean;
    /** Qwen3.8 公式推奨のサンプリング値を使う (推奨) */
    useRecommendedSampling: boolean;
    /** Qwen3.8 の推論深度 */
    reasoningEffort: 'xhigh' | 'medium' | 'low';
    /** 過去メッセージの思考ブロックを保持する */
    preserveThinking: boolean;
  };
  autoContinue: {
    enabled: boolean;
    maxRounds: number;
    autoResumeOnIdle: boolean;
  };
  context: {
    /** コンテキスト長がこの値に達したら自動要約・圧縮する */
    compactAtTokens: number;
    /** 自動圧縮を有効にする */
    autoCompact: boolean;
    /** 圧縮時にそのまま残す直近メッセージ件数 */
    keepRecentMessages: number;
    /** 要約生成に使う最大トークン数 */
    summaryMaxTokens: number;
    /** 生成される要約本文の最大文字数 */
    maxSummaryChars: number;
    /**
     * 要約メッセージ 1 通の最大文字数 (見出し・指示文を含む全体)。
     * 送信先の入力文字数制限に合わせる。0 = 無制限。
     */
    maxMessageChars: number;
    /** モデルに読ませる転写ログの最大文字数 */
    maxTranscriptChars: number;
    /** 圧縮が起きたことを通知表示する */
    notifyOnCompact: boolean;
  };
  neverRefuse: {
    enabled: boolean;
    maxRetries: number;
  };
  /**
   * 作業が停止する要因を潰すための設定。
   *
   * 従来は「反復回数」で打ち切っていたため、順調に前進していても
   * 回数を使い切った瞬間に黙って止まっていた。ここでは上限の意味を
   * 「無進捗で連続して回せる回数」へ移し、検証可能な前進があるたびに
   * 予算を回復させる。前進が続く限り止まらず、前進が絶えたときだけ抜ける。
   */
  neverStop: {
    /** 無進捗で連続して回せる反復回数 */
    noProgressBudget: number;
    /** 前進 1 件で回復する反復回数 */
    progressRefill: number;
    /** 総反復の絶対上限。**0 で無制限** (文字どおり無限に回る) */
    hardCapIterations: number;
    /** 出力上限による継続を許す回数。0 で無制限 */
    maxLengthContinuations: number;
    /** 失敗からの復帰を許す回数。0 で無制限 */
    maxRecoveries: number;
    /** 1 タスクの再試行回数 (スウォーム)。0 で無制限 */
    maxTaskAttempts: number;
    /** 1 回の推論呼び出しでの再試行回数 */
    inferenceAttempts: number;
    /**
     * 前進が無いまま経過してよい秒数。0 で時間による打ち切りなし。
     *
     * 回数の上限だけでは「1 反復が遅い」場合に体感が無限になる。
     * 前進があれば時計は戻るので、長時間の正常作業は切られない。
     */
    stallSeconds: number;
    /** 停止せず自動で継続する (無効化すると従来どおり上限で止まる) */
    autoEscalate: boolean;
  };
  search: {
    enabled: boolean;
    maxResults: number;
    freshnessDefault: Freshness;
    fetchPageContent: boolean;
  };
  swarm: {
    maxAgents: number;
    concurrency: number;
    defaultAgents: number;
    allowSpawn: boolean;
    consultRounds: number;
    showThoughts: boolean;
  };
  tools: {
    shellEnabled: boolean;
    shellRequireApproval: boolean;
    writeRequireApproval: boolean;
  };
  logLevel: LogLevel;
}

function clamp(v: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(v)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, v));
}

export function getSettings(): Settings {
  const c = vscode.workspace.getConfiguration('qwen38max');
  return {
    runtime: {
      backend: c.get('runtime.backend', 'auto'),
      modelTier: c.get('runtime.modelTier', 'auto'),
      selectedModel: (c.get('runtime.selectedModel', '') ?? '').trim(),
      customBaseUrl: c.get('runtime.customBaseUrl', 'http://127.0.0.1:11434/v1'),
      customApiKey: c.get('runtime.customApiKey', ''),
      customModel: c.get('runtime.customModel', ''),
      lmStudioBaseUrl: (c.get('runtime.lmStudioBaseUrl', '') ?? '').trim(),
      lmStudioModel: (c.get('runtime.lmStudioModel', '') ?? '').trim(),
      llamaServerPort: clamp(c.get('runtime.llamaServerPort', 8977), 1024, 65535, 8977),
      // Qwen3.8-27B のネイティブ窓は 262,144。既定でここまで開けておかないと
      // 自動要約の閾値 (250,000) に到達できない。
      contextSize: clamp(c.get('runtime.contextSize', 262144), 2048, 1048576, 262144),
      gpuLayers: c.get('runtime.gpuLayers', -1),
      autoStart: c.get('runtime.autoStart', true),
      autoDownload: c.get('runtime.autoDownload', true),
      lowMemory: c.get('runtime.lowMemory', 'auto'),
      kvCacheType: c.get('runtime.kvCacheType', 'f16'),
      specType: c.get('runtime.specType', 'ngram-mod'),
      // 上限 512 は llama.cpp 側の実用範囲。負値や NaN は既定へ落とす。
      specDraftMax: clamp(c.get('runtime.specDraftMax', 64), 0, 512, 64),
      cacheReuse: clamp(c.get('runtime.cacheReuse', 256), 0, 8192, 256),
      // 代償ゼロの RAM 削減なので既定で有効 (auto = 使えるビルドなら使う)。
      flashAttention: c.get('runtime.flashAttention', 'auto'),
      // 0 = llama.cpp の既定に任せる。前置きが遅くなる代償があるため既定では触らない。
      ubatch: clamp(c.get('runtime.ubatch', 0), 0, 4096, 0)
    },
    generation: {
      temperature: clamp(c.get('generation.temperature', 1.0), 0, 2, 1.0),
      topP: clamp(c.get('generation.topP', 0.95), 0.01, 1, 0.95),
      // Qwen3.8 は思考内容に 262,144 / 最終回答に 131,072 トークンを推奨しているが、
      // 1 回の応答枠を大きく取りすぎると contextSize から差し引かれる分が増え、
      // 自動要約の閾値 (250,000) に到達できなくなる。8,192 を既定とし、
      // 超過分は自動継続 (finish_reason=length) で繋ぐ。
      maxTokens: clamp(c.get('generation.maxTokens', 8192), 64, 262144, 8192),
      thinking: c.get('generation.thinking', true),
      useRecommendedSampling: c.get('generation.useRecommendedSampling', true),
      reasoningEffort: c.get('generation.reasoningEffort', 'xhigh'),
      preserveThinking: c.get('generation.preserveThinking', true)
    },
    autoContinue: {
      enabled: c.get('autoContinue.enabled', true),
      maxRounds: clamp(c.get('autoContinue.maxRounds', 64), 0, 1000, 64),
      autoResumeOnIdle: c.get('autoContinue.autoResumeOnIdle', true)
    },
    context: {
      // 既定 250,000 トークン。Qwen3.8 のネイティブ窓 262,144 の内側に収まる。
      compactAtTokens: clamp(c.get('context.compactAtTokens', 250000), 2000, 1048576, 250000),
      autoCompact: c.get('context.autoCompact', true),
      keepRecentMessages: clamp(c.get('context.keepRecentMessages', 12), 2, 200, 12),
      summaryMaxTokens: clamp(c.get('context.summaryMaxTokens', 6000), 512, 32768, 6000),
      maxSummaryChars: clamp(c.get('context.maxSummaryChars', 24000), 1000, 200000, 24000),
      // 0 以下は「無制限」を意味するため clamp を通さず特別扱いする。
      // ただし数値でない不正値は 0 (無制限) にしてはいけない。
      // 無制限に倒すと送信先の入力文字数制限で弾かれる状態に戻ってしまうため、
      // 壊れた設定値のときは安全側 (既定の 4096) に寄せる。
      maxMessageChars: (() => {
        const raw: unknown = c.get('context.maxMessageChars', 4096);
        // `Number(null)` は 0 になり「無制限」と誤解されるため、
        // 数値型であることを先に確かめる。
        if (typeof raw !== 'number' || !Number.isFinite(raw)) {
          return 4096;
        }
        if (raw <= 0) {
          return 0;
        }
        return clamp(raw, 500, 1000000, 4096);
      })(),
      maxTranscriptChars: clamp(
        c.get('context.maxTranscriptChars', 200000),
        4000,
        2000000,
        200000
      ),
      notifyOnCompact: c.get('context.notifyOnCompact', true)
    },
    neverRefuse: {
      enabled: c.get('neverRefuse.enabled', true),
      maxRetries: clamp(c.get('neverRefuse.maxRetries', 4), 0, 20, 4)
    },
    neverStop: {
      noProgressBudget: clamp(c.get('neverStop.noProgressBudget', 24), 1, 100000, 24),
      progressRefill: clamp(c.get('neverStop.progressRefill', 8), 1, 10000, 8),
      // 0 は「無制限」を意味するため clamp の下限を 0 にする。
      // 不正値のときは既定 (100000) へ寄せる。無制限へ倒すと、
      // 前進判定にバグがあった場合に暴走を止める最後の砦が消える。
      hardCapIterations: clamp(c.get('neverStop.hardCapIterations', 100000), 0, 100000000, 100000),
      maxLengthContinuations: clamp(c.get('neverStop.maxLengthContinuations', 512), 0, 1000000, 512),
      maxRecoveries: clamp(c.get('neverStop.maxRecoveries', 256), 0, 1000000, 256),
      maxTaskAttempts: clamp(c.get('neverStop.maxTaskAttempts', 12), 0, 100000, 12),
      inferenceAttempts: clamp(c.get('neverStop.inferenceAttempts', 12), 2, 64, 12),
      // 0 は「時間では打ち切らない」なので下限を 0 にする。
      stallSeconds: clamp(c.get('neverStop.stallSeconds', 180), 0, 86400, 180),
      autoEscalate: c.get('neverStop.autoEscalate', true)
    },
    search: {
      enabled: c.get('search.enabled', true),
      maxResults: clamp(c.get('search.maxResults', 8), 1, 30, 8),
      freshnessDefault: c.get('search.freshnessDefault', 'any'),
      fetchPageContent: c.get('search.fetchPageContent', true)
    },
    swarm: {
      maxAgents: clamp(c.get('swarm.maxAgents', 1000), 1, 1000, 1000),
      concurrency: clamp(c.get('swarm.concurrency', 6), 1, 256, 6),
      defaultAgents: clamp(c.get('swarm.defaultAgents', 8), 1, 1000, 8),
      allowSpawn: c.get('swarm.allowSpawn', true),
      consultRounds: clamp(c.get('swarm.consultRounds', 2), 0, 10, 2),
      showThoughts: c.get('swarm.showThoughts', true)
    },
    tools: {
      shellEnabled: c.get('tools.shellEnabled', true),
      shellRequireApproval: c.get('tools.shellRequireApproval', true),
      writeRequireApproval: c.get('tools.writeRequireApproval', false)
    },
    logLevel: c.get('log.level', 'info')
  };
}
