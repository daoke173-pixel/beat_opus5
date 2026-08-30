/**
 * 「同じ品質のまま RAM 使用量を N 分の 1 にする」を、
 * 情報理論と実測値にもとづいて計画する純粋関数群。
 *
 * ---------------------------------------------------------------------------
 * 結論を先に書く (この設計の根拠)
 * ---------------------------------------------------------------------------
 *
 * 要求は「q8_0 の性能を完全に保ったまま RAM を 1/50 に」だった。
 * これは **2 つの別問題が混ざっている**ため、分けて扱う必要がある。
 *
 * 【不可能】重みの「保存サイズ」を 1/50 にする
 *   Shannon の情報源符号化定理により、可逆圧縮の下限は情報源のエントロピー。
 *   平均符号長 L >= H(X) を下回る可逆符号は存在しない。
 *
 *   BF16 重みは指数部のエントロピーが 8 bit 割当に対し実測 2.6 bit しかなく、
 *   ここに冗長性がある。これを突いた DFloat11 (NeurIPS 2025, arXiv:2504.11651)
 *   が到達したのが **約 1.43 倍 (30% 削減)** で、これが可逆圧縮の実質的な最前線。
 *
 *   さらに悪いことに、**q8_0 は既に量子化で冗長性を捨てた後**の形式であり、
 *   int8 の値分布はほぼ一様に近い。つまり BF16 で使えた 1.43 倍の余地さえ
 *   ほとんど残っていない。50 倍は下限の 35 倍も下を要求しており、
 *   数学的に達成不可能。
 *
 * 【可能】「常駐 RAM (RSS)」を 1/50 にする
 *   ここが本質的な見落としで、**RAM 使用量 ≠ 重みの総バイト数**である。
 *
 *   Transformer の推論は層を順番に 1 つずつ通るだけなので、
 *   ある瞬間に計算が必要な重みは **1 層分だけ**。
 *   残りの層はファイル上にあればよく、mmap しておけば
 *   カーネルが必要なページだけを載せ、メモリ圧がかかれば追い出す。
 *
 *   → 常駐重み ≒ 総重み / 層数。Qwen3-27B 級は 64 層なので約 64 倍。
 *     50 倍の要求を**上回る**。
 *
 *   そして重要なのは、**演算に使う数値は元の q8_0 そのまま**なので、
 *   出力は bit 単位で同一。つまり「性能は完全にそのまま」が本当に成り立つ。
 *
 *   代償は速度。1 トークンごとに全層を読み直すため、ディスク帯域で律速する。
 *
 * ---------------------------------------------------------------------------
 * さらに見落としがちな第 3 の要素: KV キャッシュ
 * ---------------------------------------------------------------------------
 *   重みを 1/64 にしても、KV キャッシュは文脈長に比例して増える。
 *   262,144 トークンの KV は Qwen3-27B 級で 60GB を超え、
 *   **重みより大きくなる**。RAM 目標を達成するには文脈長も併せて決める必要がある。
 *   本モジュールはそこまで含めて「達成可能な組み合わせ」を計算する。
 *
 * 参考文献:
 *   - C. E. Shannon, "A Mathematical Theory of Communication" (1948) — 符号化定理
 *   - T. Zhang et al., "70% Size, 100% Accuracy: Lossless LLM Compression via
 *     Dynamic-Length Float" arXiv:2504.11651 (NeurIPS 2025) — 指数部 2.6 bit, 1.43 倍
 *   - lyogavin/airllm — 層単位ストリーミングで 70B を 4GB GPU で動かす実装例
 */

/** 1 GiB */
const GIB = 1024 ** 3;

/**
 * 「会話が成立する最小限の文脈長」。
 *
 * 低 RAM モードを使うべきかの判定は、この文脈長を基準にする。
 * 設定値 (既定 262,144) で判定してはいけない。
 * 262,144 の KV は単体で 64 GiB を要し、どんな端末でも「載らない」判定になり、
 * 結果として全ユーザーが数十倍遅いモードに落ちてしまう。
 */
export const MIN_VIABLE_CONTEXT = 8192;

/* -------------------------------------------------------------------------- */
/*                        1. 可逆圧縮の理論限界                                */
/* -------------------------------------------------------------------------- */

/** 量子化形式ごとの 1 重みあたりビット数と、可逆圧縮の実測余地 */
export interface QuantFormat {
  name: string;
  /** 1 重みあたりの実効ビット数 */
  bitsPerWeight: number;
  /**
   * 可逆圧縮で到達できる現実的な圧縮率 (>=1.0)。
   * BF16 は指数部の低エントロピー (2.6/8 bit) を突けるため 1.43。
   * 量子化済み形式は冗長性が既に無く、ほぼ 1.0。
   */
  losslessRatio: number;
  note: string;
}

export const QUANT_FORMATS: Record<string, QuantFormat> = {
  // q8_0: 32 重みごとに int8 x32 + fp16 スケール = 34 バイト = 8.5 bit/重み
  q8_0: {
    name: 'q8_0',
    bitsPerWeight: 8.5,
    losslessRatio: 1.02,
    note: '量子化で冗長性を除去済みのため、可逆圧縮の余地はほぼ無い'
  },
  bf16: {
    name: 'BF16',
    bitsPerWeight: 16,
    losslessRatio: 1.43,
    note: '指数部のエントロピーが 8bit 割当に対し実測 2.6bit (DFloat11 が 1.43 倍を達成)'
  },
  q4_k_m: {
    name: 'q4_K_M',
    bitsPerWeight: 4.83,
    losslessRatio: 1.01,
    note: '4bit 量子化。可逆圧縮の余地は無く、これ以上は非可逆'
  }
};

export interface LosslessVerdict {
  /** 要求された削減倍率 */
  requested: number;
  /** 可逆圧縮で到達可能な最大倍率 */
  achievable: number;
  /** 要求は可逆圧縮のみで達成できるか */
  feasible: boolean;
  /** 何倍不足しているか */
  shortfall: number;
  reason: string;
}

/**
 * 「保存サイズを N 倍削減」が可逆圧縮のみで可能かを判定する。
 *
 * Shannon の符号化定理: 可逆符号の平均長 L >= H(X)。
 * よって達成可能倍率は (元のビット数 / エントロピー) が上限。
 */
export function judgeLossless(fmt: QuantFormat, requestedRatio: number): LosslessVerdict {
  const achievable = fmt.losslessRatio;
  const feasible = requestedRatio <= achievable + 1e-9;
  return {
    requested: requestedRatio,
    achievable,
    feasible,
    shortfall: feasible ? 1 : requestedRatio / achievable,
    reason: feasible
      ? `${fmt.name} は可逆圧縮で ${achievable.toFixed(2)} 倍まで縮められる`
      : `Shannon の符号化定理により、${fmt.name} の可逆圧縮は約 ${achievable.toFixed(2)} 倍が限界。` +
        `${requestedRatio} 倍は限界の ${(requestedRatio / achievable).toFixed(1)} 倍を要求しており、` +
        `情報を捨てない限り数学的に不可能 (${fmt.note})`
  };
}

/* -------------------------------------------------------------------------- */
/*                    2. 層ストリーミングによる常駐 RAM 削減                    */
/* -------------------------------------------------------------------------- */

/** モデルの構造。GGUF メタデータから読めるものは読み、無ければ推定する。 */
export interface ModelShape {
  label: string;
  /** 総パラメータ数 */
  params: number;
  /** Transformer 層数 */
  layers: number;
  /** 隠れ次元 */
  hidden: number;
  /** KV ヘッド数 (GQA) */
  kvHeads: number;
  /** 1 ヘッドの次元 */
  headDim: number;
  /** 語彙数 (埋め込み層のサイズ算出用) */
  vocab: number;
  /** 入力埋め込みと出力射影で重みを共有しているか */
  tiedEmbeddings?: boolean;
  quant: QuantFormat;
}

/** Qwen3.8-27B (Qwen3-32B 級アーキテクチャ) の既定値 */
export const QWEN38_27B_Q8: ModelShape = {
  label: 'Qwen3.8-27B q8_0',
  params: 27e9,
  layers: 64,
  hidden: 5120,
  kvHeads: 8,
  headDim: 128,
  vocab: 151936,
  quant: QUANT_FORMATS.q8_0
};

/** 重みの総バイト数 */
export function totalWeightBytes(m: ModelShape): number {
  return (m.params * m.quant.bitsPerWeight) / 8;
}

/**
 * 層に属さない重み (入力埋め込み + 出力射影) の合計バイト数。
 */
export function nonLayerWeightBytes(m: ModelShape): number {
  return embedWeightBytes(m) + lmHeadWeightBytes(m);
}

/**
 * 入力埋め込み行列のバイト数。
 *
 * 重要: これは **gather (行の取り出し)** であって行列積ではない。
 * 触るのは「文脈に実際に出現したトークンの行」だけなので、
 * mmap すると常駐するのは語彙 15 万行のうちごく一部で済む。
 * 全体を常駐扱いすると 1.5GiB を過大計上してしまう。
 */
export function embedWeightBytes(m: ModelShape): number {
  return (m.vocab * m.hidden * m.quant.bitsPerWeight) / 8;
}

/**
 * 出力射影 (lm_head) のバイト数。
 *
 * こちらは毎トークン **全語彙分を読む** 密な行列積なので、
 * 埋め込みとは性質が正反対。ただし読み方は先頭から末尾への
 * 逐次アクセスなので、小さなバッファで流しながら計算できる
 * (常駐させる必要は無い)。
 */
export function lmHeadWeightBytes(m: ModelShape): number {
  if (m.tiedEmbeddings) {
    return 0; // 入力埋め込みと重み共有
  }
  return (m.vocab * m.hidden * m.quant.bitsPerWeight) / 8;
}

/**
 * 入力埋め込みのうち、実際に常駐するバイト数。
 * 文脈に出現する異なるトークン数だけの行が載る (上限は行列全体)。
 */
export function embedResidentBytes(m: ModelShape, distinctTokens: number): number {
  const perRow = (m.hidden * m.quant.bitsPerWeight) / 8;
  return Math.min(embedWeightBytes(m), perRow * Math.max(0, distinctTokens));
}

/** 1 層あたりの重みバイト数 */
export function perLayerWeightBytes(m: ModelShape): number {
  const layerTotal = Math.max(0, totalWeightBytes(m) - nonLayerWeightBytes(m));
  return layerTotal / Math.max(1, m.layers);
}

/**
 * KV キャッシュのバイト数。
 * layers x kvHeads x headDim x 2 (K と V) x bytesPerElem x tokens
 */
export function kvCacheBytes(m: ModelShape, tokens: number, bytesPerElem = 2): number {
  return m.layers * m.kvHeads * m.headDim * 2 * bytesPerElem * tokens;
}

/** 1 トークンあたりの KV バイト数 */
export function kvBytesPerToken(m: ModelShape, bytesPerElem = 2): number {
  return kvCacheBytes(m, 1, bytesPerElem);
}

/* -------------------------------------------------------------------------- */
/*                         3. 達成可能な計画を求める                            */
/* -------------------------------------------------------------------------- */

export interface StreamPlan {
  /** 同時に常駐させる層数 (1 = 最小、2 以上で先読みを効かせる) */
  residentLayers: number;
  /** 常駐する重みのバイト数 */
  weightBytes: number;
  /** KV キャッシュのバイト数 */
  kvBytes: number;
  /** 活性値・実行時のオーバーヘッド */
  overheadBytes: number;
  /** 合計常駐 RAM */
  totalBytes: number;
  /** 使用できる文脈長 (トークン) */
  contextTokens: number;
  /**
   * **重みだけ**の削減倍率 (総重み / 常駐重み)。
   * 「モデルを載せるための RAM」がどれだけ減ったかを表す、
   * 文脈長に左右されない純粋な指標。ここが 50 倍を超えるかが本題。
   */
  weightReduction: number;
  /**
   * **同じ文脈長で比較した**総 RAM の削減倍率。
   * 文脈を短くして稼いだ分を含めないため、こちらが公正な数字。
   */
  reduction: number;
  /** 1 トークン生成に読み出す必要のあるバイト数 (ディスク律速の原因) */
  bytesReadPerToken: number;
}

/** 素朴に全部載せた場合の常駐量 (比較の基準) */
export function baselineBytes(m: ModelShape, contextTokens: number): number {
  return totalWeightBytes(m) + kvCacheBytes(m, contextTokens) + 512 * 1024 ** 2;
}

/**
 * RAM 予算から、達成できる計画を逆算する。
 *
 * 重みは層ストリーミングで削れるが、KV キャッシュは文脈長に比例するため、
 * 「予算 − 常駐重み − オーバーヘッド」で使える文脈長が決まる。
 * ここを明示しないと「重みは減ったのに KV で溢れる」という事故になる。
 */
export function planForBudget(
  m: ModelShape,
  budgetBytes: number,
  opts: {
    residentLayers?: number;
    kvBytesPerElem?: number;
    overheadBytes?: number;
    /** 文脈に出現する異なるトークン数 (埋め込みの常駐量を決める) */
    distinctTokens?: number;
  } = {}
): StreamPlan {
  const residentLayers = Math.max(1, Math.min(m.layers, opts.residentLayers ?? 1));
  const overheadBytes = opts.overheadBytes ?? 256 * 1024 ** 2;
  const kvPerElem = opts.kvBytesPerElem ?? 2;
  // 語彙 15 万に対し、実際の文脈に出る異なるトークンは通常 1 万前後
  const distinct = opts.distinctTokens ?? 16384;

  // 常駐するのは「作業中の層」+「埋め込みの触れた行」だけ。
  // lm_head は毎トークン全部読むが逐次アクセスなので常駐させず流す。
  const layerBytes = perLayerWeightBytes(m) * residentLayers;
  const embedBytes = embedResidentBytes(m, distinct);
  const weightBytes = layerBytes + embedBytes;

  const kvBudget = budgetBytes - weightBytes - overheadBytes;
  const perToken = kvBytesPerToken(m, kvPerElem);
  const contextTokens = Math.max(0, Math.floor(kvBudget / perToken));
  const kvBytes = kvCacheBytes(m, contextTokens, kvPerElem);

  const totalBytes = weightBytes + kvBytes + overheadBytes;

  return {
    residentLayers,
    weightBytes,
    kvBytes,
    overheadBytes,
    totalBytes,
    contextTokens,
    weightReduction: totalWeightBytes(m) / Math.max(1, weightBytes),
    // 同じ文脈長どうしで比べる (文脈を削って稼いだ分を混ぜない)
    reduction: baselineBytes(m, contextTokens) / Math.max(1, totalBytes),
    // 毎トークン、常駐していない層と lm_head を読み直す
    bytesReadPerToken: totalWeightBytes(m) - weightBytes
  };
}

/**
 * 目標削減倍率から計画を作る。
 * 基準は「素朴に全部載せた場合」で、文脈長は基準側と同じ値を使う。
 */
export function planForReduction(
  m: ModelShape,
  targetReduction: number,
  baseContextTokens: number,
  opts: {
    residentLayers?: number;
    kvBytesPerElem?: number;
    overheadBytes?: number;
    distinctTokens?: number;
  } = {}
): StreamPlan {
  const budget = baselineBytes(m, baseContextTokens) / Math.max(1, targetReduction);
  return planForBudget(m, budget, opts);
}

/* -------------------------------------------------------------------------- */
/*                            4. 速度の代償を見積もる                          */
/* -------------------------------------------------------------------------- */

/** ストレージの実効読み出し帯域 (GB/s) */
export const STORAGE_BANDWIDTH_GBPS = {
  nvme_gen4: 5.0,
  nvme_gen3: 3.0,
  sata_ssd: 0.5,
  hdd: 0.15
} as const;

export interface SpeedEstimate {
  /** 秒/トークン (ディスク律速の下限) */
  secondsPerToken: number;
  /** トークン/秒 */
  tokensPerSecond: number;
  /** 全部 RAM に載せた場合に対する減速倍率 */
  slowdown: number;
}

/**
 * 層ストリーミングの速度を見積もる。
 *
 * 毎トークンで `bytesReadPerToken` を読むため、
 * 計算ではなく **ストレージ帯域が律速**する。
 * これがこの手法の唯一かつ重大な代償。
 */
export function estimateSpeed(
  plan: StreamPlan,
  bandwidthGbps: number,
  ramTokensPerSecond = 8
): SpeedEstimate {
  const secondsPerToken = plan.bytesReadPerToken / (bandwidthGbps * 1e9);
  const tokensPerSecond = secondsPerToken > 0 ? 1 / secondsPerToken : Infinity;
  return {
    secondsPerToken,
    tokensPerSecond,
    slowdown: ramTokensPerSecond / Math.max(1e-9, tokensPerSecond)
  };
}

/* -------------------------------------------------------------------------- */
/*                              5. 表示用の整形                                */
/* -------------------------------------------------------------------------- */

export function fmtBytes(b: number): string {
  if (b >= GIB) {
    return `${(b / GIB).toFixed(2)} GiB`;
  }
  if (b >= 1024 ** 2) {
    return `${(b / 1024 ** 2).toFixed(0)} MiB`;
  }
  return `${(b / 1024).toFixed(0)} KiB`;
}

export interface FeasibilityReport {
  /** 保存サイズの可逆圧縮としては達成可能か */
  lossless: LosslessVerdict;
  /** 常駐 RAM としては達成可能か */
  ramFeasible: boolean;
  plan: StreamPlan;
  speed: SpeedEstimate;
  lines: string[];
}

/**
 * 「品質を完全に保ったまま RAM を N 分の 1」の実現可能性を総合判定する。
 * 不可能な部分と可能な部分を切り分けて報告する。
 */
export function assess(
  m: ModelShape,
  targetReduction: number,
  baseContextTokens: number,
  bandwidthGbps: number = STORAGE_BANDWIDTH_GBPS.nvme_gen4
): FeasibilityReport {
  const lossless = judgeLossless(m.quant, targetReduction);
  const plan = planForReduction(m, targetReduction, baseContextTokens);
  const speed = estimateSpeed(plan, bandwidthGbps);
  // 本題は「モデルを載せる RAM」が目標倍率を満たすか
  const ramFeasible = plan.weightReduction >= targetReduction;

  const lines: string[] = [];
  lines.push(`【要求】${m.label} の品質を保ったまま RAM を 1/${targetReduction}`);
  lines.push('');
  lines.push(`― ① 保存サイズを可逆圧縮で 1/${targetReduction} にする ―`);
  lines.push(`  ${lossless.feasible ? '達成可能' : '不可能'}: ${lossless.reason}`);
  lines.push('');
  lines.push('― ② 常駐 RAM を層ストリーミングで削る ―');
  lines.push(`  総重み            : ${fmtBytes(totalWeightBytes(m))}`);
  lines.push(`  1 層あたり        : ${fmtBytes(perLayerWeightBytes(m))} (全 ${m.layers} 層)`);
  lines.push(
    `  常駐重み          : ${fmtBytes(plan.weightBytes)} ` +
      `(${plan.residentLayers} 層 + 埋め込みの触れた行)`
  );
  lines.push(
    `  → 重みの削減      : ${plan.weightReduction.toFixed(1)} 倍 ` +
      `${ramFeasible ? '目標達成' : '目標未達'}`
  );
  lines.push(`  出力の一致        : bit 単位で同一 (同じ q8_0 の値をそのまま計算に使う)`);
  lines.push('');
  lines.push('― ③ 文脈長 (KV キャッシュ) の制約 ―');
  lines.push(`  KV は 1 トークンあたり ${(kvBytesPerToken(m) / 1024).toFixed(0)} KiB で、文脈長に比例する`);
  lines.push(`  予算 ${fmtBytes(plan.totalBytes)} のうち KV に回せるのは ${fmtBytes(plan.kvBytes)}`);
  lines.push(`  → 使える文脈長    : ${plan.contextTokens.toLocaleString()} トークン`);
  lines.push(`     (${baseContextTokens.toLocaleString()} トークンを維持するには KV だけで ` +
    `${fmtBytes(kvCacheBytes(m, baseContextTokens))} 必要)`);
  lines.push('');
  lines.push('― ④ 代償 ―');
  lines.push(`  毎トークンの読み出し: ${fmtBytes(plan.bytesReadPerToken)}`);
  lines.push(
    `  推定速度            : ${speed.tokensPerSecond.toFixed(2)} tok/s ` +
      `(1 トークンあたり ${speed.secondsPerToken.toFixed(1)} 秒)`
  );
  lines.push(`  減速                : 約 ${speed.slowdown.toFixed(0)} 倍`);

  return { lossless, ramFeasible, plan, speed, lines };
}

/* -------------------------------------------------------------------------- */
/*                      6. 実際の端末に適用するための判定                       */
/* -------------------------------------------------------------------------- */

/**
 * 低 RAM モードを使うべきかを、端末の空き RAM とモデルサイズから決める。
 *
 * なぜ「空き」ではなく一部を差し引くのか:
 *   OS・エディタ・他プロセスが使う分を無視すると、
 *   「載る」と判断した直後にスワップで実質停止する。
 *   実測に耐えるよう、利用可能量の 80% までしか勘定に入れない。
 */
export function shouldUseLowMemory(
  modelBytes: number,
  freeBytes: number,
  contextTokens = MIN_VIABLE_CONTEXT,
  m: ModelShape = QWEN38_27B_Q8
): boolean {
  const usable = freeBytes * 0.8;
  // 判定に使う文脈長は「最小限」で止める。
  //
  // ここが設計上の要点である。設定文脈 262,144 をそのまま渡すと
  // KV だけで 64 GiB を要求するため、どんな端末でも「載らない」となり、
  // **全ユーザーが 45 倍遅いモードに落ちる**という最悪の結果になる。
  // 文脈長は重みとは独立に縮められるので、
  // 「設定文脈が載らない」ことは層ストリーミングの根拠にならない。
  // 真の基準は「**重み + 会話が成立する最小限の文脈**が載るか」である。
  const ctx = Math.min(Math.max(0, contextTokens), MIN_VIABLE_CONTEXT);
  const needed = modelBytes + kvCacheBytes(m, ctx);
  return needed > usable;
}

/**
 * 通常モード (重みを全部載せる) で確保できる文脈長。
 *
 * 低 RAM モードを使わない場合でも、設定値 262,144 をそのまま渡すと
 * KV だけで 64 GiB を要求して起動に失敗する。
 * 重みを載せた残りから文脈長を決め直す必要がある。
 */
export function normalModeContextLimit(
  m: ModelShape,
  modelBytes: number,
  freeBytes: number,
  opts: { kvBytesPerElem?: number; overheadBytes?: number } = {}
): number {
  const usable = freeBytes * 0.8;
  const overhead = opts.overheadBytes ?? 512 * 1024 ** 2;
  const perToken = kvBytesPerToken(m, opts.kvBytesPerElem ?? 2);
  const kvBudget = usable - modelBytes - overhead;
  return Math.max(2048, Math.floor(Math.max(0, kvBudget) / perToken));
}

/**
 * 低 RAM モードで実際に使える文脈長を求める。
 *
 * これが無いと「重みは 56 倍減ったのに KV で溢れる」という
 * 最悪の事故になる。重みを削った意味が KV で消えるためである。
 *
 * 返り値は 2,048 を下限とする (これを割ると会話が成立しない)。
 * 予算が足りず 2,048 も確保できない場合も 2,048 を返し、
 * 「無理な予算である」ことは呼び出し側が note で説明する。
 */
export function lowMemoryContextLimit(
  m: ModelShape,
  budgetBytes: number,
  opts: { kvBytesPerElem?: number; residentLayers?: number; distinctTokens?: number } = {}
): number {
  const plan = planForBudget(m, budgetBytes, opts);
  return Math.max(2048, plan.contextTokens);
}

/** KV 量子化型 → 1 要素のバイト数 */
export function kvElemBytes(kvCacheType: 'f16' | 'q8_0' | 'q4_0'): number {
  switch (kvCacheType) {
    case 'q8_0':
      return 1;
    case 'q4_0':
      // q4_0 はブロックごとにスケールを持つので厳密には 0.5 より少し大きい
      return 0.5625;
    default:
      return 2;
  }
}

/**
 * 低 RAM モードで文脈長を絞ったときの説明文。
 *
 * 黙って値を変えると「262,144 に設定したのに要約が発火しない」と
 * 見え方が食い違うため、必ず理由と内訳を示す。
 */
export function lowMemoryClampNote(
  m: ModelShape,
  configured: number,
  applied: number,
  budgetBytes: number,
  opts: { lowMemory?: boolean; kvBytesPerElem?: number } = {}
): string | undefined {
  if (applied >= configured) {
    return undefined;
  }
  const kvElem = opts.kvBytesPerElem ?? 2;
  // 理由を正しく書き分ける。通常モードで絞られたのに
  // 「低 RAM モードのため」と表示すると、原因の切り分けを誤らせる。
  const cause = opts.lowMemory
    ? '低 RAM モードの予算に収めるため'
    : '空き RAM に収めるため';
  return (
    `${cause}、文脈長を ${configured.toLocaleString()} → ` +
    `${applied.toLocaleString()} トークンに制限しました。` +
    `KV キャッシュは 1 トークンあたり ${(kvBytesPerToken(m, kvElem) / 1024).toFixed(0)} KiB を消費し、` +
    `${configured.toLocaleString()} トークンでは ` +
    `${fmtBytes(kvCacheBytes(m, configured, kvElem))} 必要ですが、` +
    `予算は ${fmtBytes(budgetBytes)} です。` +
    'なお重みの精度は落ちていないため、生成される内容は変わりません。'
  );
}

/**
 * 現在の端末で低 RAM モードを使うと何が起きるかを Markdown で説明する。
 *
 * 「不可能な要求」と「達成できる要求」を必ず分けて書く。
 * 数字だけ並べて「50 倍達成」と見せると、
 * 実際には速度が 40 倍以上落ちることが伝わらず、誤解を招くためである。
 */
export function memoryPlanReport(args: {
  model: ModelShape;
  /** 実測のモデルファイルサイズ (取れない場合は 0) */
  modelFileBytes: number;
  totalRamBytes: number;
  freeRamBytes: number;
  configuredContext: number;
  kvCacheType: 'f16' | 'q8_0' | 'q4_0';
  bandwidthGbps?: number;
}): string {
  const m = args.model;
  const bw = args.bandwidthGbps ?? STORAGE_BANDWIDTH_GBPS.nvme_gen4;
  const kvElem = kvElemBytes(args.kvCacheType);
  const budget = args.freeRamBytes * 0.8;
  const plan = planForBudget(m, budget, { kvBytesPerElem: kvElem });
  const speed = estimateSpeed(plan, bw);
  const appliedCtx = Math.max(2048, Math.min(args.configuredContext, plan.contextTokens));

  const L: string[] = [];
  L.push('# RAM 使用量の計画');
  L.push('');
  L.push(`対象モデル: **${m.label}** (${m.layers} 層 / 語彙 ${m.vocab.toLocaleString()})`);
  L.push('');
  L.push('## この端末');
  L.push('');
  L.push('| 項目 | 値 |');
  L.push('| --- | --- |');
  L.push(`| 搭載 RAM | ${fmtBytes(args.totalRamBytes)} |`);
  L.push(`| 空き RAM | ${fmtBytes(args.freeRamBytes)} |`);
  L.push(`| 低 RAM モードの予算 (空きの 80%) | ${fmtBytes(budget)} |`);
  if (args.modelFileBytes > 0) {
    L.push(`| モデルファイル実測 | ${fmtBytes(args.modelFileBytes)} |`);
  }
  L.push(`| KV キャッシュ型 | ${args.kvCacheType} |`);
  L.push('');
  // 「この端末では低 RAM モードが必要なのか」を最初に言う。
  // 表だけ並べると、空き RAM が潤沢な端末でも
  // 「40 倍遅くなる設定が必要」と読めてしまい誤解を招く。
  // 判定に appliedCtx (低 RAM モードの予算から出した文脈長) を
  // 使ってはいけない。循環論法になり、常に「必要」に偵る。
  // shouldUseLowMemory は内部で最小限の文脈長を使う。
  const modelBytes = args.modelFileBytes > 0 ? args.modelFileBytes : totalWeightBytes(m);
  const needed = shouldUseLowMemory(modelBytes, args.freeRamBytes, MIN_VIABLE_CONTEXT, m);
  const normalCtx = normalModeContextLimit(m, modelBytes, args.freeRamBytes, {
    kvBytesPerElem: kvElem
  });
  L.push(
    needed
      ? '> **判定: この端末では低 RAM モードが必要です。** ' +
          '通常モードでは重みと KV が空き RAM に収まらず、' +
          'スワップで実質停止する可能性があります。'
      : '> **判定: この端末では低 RAM モードは不要です。** ' +
          '通常モードで収まるため、`runtime.lowMemory` は `auto` (既定) のままにしてください。' +
          '低 RAM モードは精度を変えませんが、速度を数十分の一に落とします。'
  );
  L.push('');
  L.push('## 通常モード (全部 RAM に載せる)');
  L.push('');
  L.push('| 項目 | 値 |');
  L.push('| --- | --- |');
  L.push(`| 重みの総量 | ${fmtBytes(totalWeightBytes(m))} |`);
  L.push(
    `| 文脈 ${args.configuredContext.toLocaleString()} の KV | ` +
      `${fmtBytes(kvCacheBytes(m, args.configuredContext, kvElem))} |`
  );
  L.push(`| 合計 | ${fmtBytes(baselineBytes(m, args.configuredContext))} |`);
  L.push(
    `| この端末で確保できる文脈長 | ` +
      `${Math.min(args.configuredContext, normalCtx).toLocaleString()} トークン |`
  );
  L.push('');
  L.push('## 低 RAM モード (層ストリーミング)');
  L.push('');
  L.push('| 項目 | 値 |');
  L.push('| --- | --- |');
  L.push(`| 1 層あたりの重み | ${fmtBytes(perLayerWeightBytes(m))} |`);
  L.push(
    `| 常駐する重み | ${fmtBytes(plan.weightBytes)} ` +
      `(${plan.residentLayers} 層 + 埋め込みの触れた行) |`
  );
  L.push(`| **重みの削減倍率** | **${plan.weightReduction.toFixed(1)} 倍** |`);
  L.push(`| 出力の一致 | bit 単位で同一 (量子化重みをそのまま計算に使う) |`);
  L.push(`| 予算内で使える文脈長 | ${plan.contextTokens.toLocaleString()} トークン |`);
  L.push(`| 実際に適用される文脈長 | ${appliedCtx.toLocaleString()} トークン |`);
  L.push(`| 毎トークンのディスク読み出し | ${fmtBytes(plan.bytesReadPerToken)} |`);
  L.push(
    `| 推定速度 (NVMe ${bw} GB/s 想定) | ${speed.tokensPerSecond.toFixed(2)} tok/s ` +
      `(約 ${speed.secondsPerToken.toFixed(1)} 秒/トークン) |`
  );
  L.push(`| 減速 | 約 ${speed.slowdown.toFixed(0)} 倍 |`);
  L.push('');
  L.push('## 「性能をそのままに RAM を 1/50」について');
  L.push('');
  const verdict = judgeLossless(m.quant, 50);
  L.push('この要求は、**数学的に不可能な部分**と**達成可能な部分**に分かれます。');
  L.push('');
  L.push(`### ① 保存サイズを可逆圧縮で 1/50 — ${verdict.feasible ? '可能' : '不可能'}`);
  L.push('');
  L.push(verdict.reason + '。');
  L.push('');
  L.push(
    'Shannon の情報源符号化定理 (1948) により、可逆符号の平均長は情報源のエントロピーを' +
      '下回れません。BF16 は指数部のエントロピーが 8 bit の割当に対し実測 2.6 bit しかなく、' +
      'そこを突いた DFloat11 (arXiv:2504.11651, NeurIPS 2025) が到達したのが約 1.43 倍です。' +
      'q8_0 はすでに量子化で冗長性を捨てた後の形式なので、その余地すら残っていません。'
  );
  L.push('');
  L.push('### ② 常駐 RAM を 1/50 — 可能');
  L.push('');
  L.push(
    'ここが要求の本質的な見落としで、**RAM 使用量 ≠ 重みの総バイト数**です。' +
      'Transformer はある瞬間に 1 層しか計算しないため、mmap でページを固定せずに' +
      '読み込めば、カーネルは「いま必要な層」だけを RAM に置きます。' +
      `この端末では常駐重みが ${fmtBytes(plan.weightBytes)} まで下がり、` +
      `**${plan.weightReduction.toFixed(1)} 倍**の削減になります。` +
      '演算に投入する数値は元の q8_0 そのままなので、出力は bit 単位で同一です。' +
      '(同様の手法の実装例: AirLLM は 70B を 4GB GPU で動かします)'
  );
  L.push('');
  L.push('### ③ 制約 — 文脈長');
  L.push('');
  L.push(
    `KV キャッシュは重みと違い文脈長に比例して増え、1 トークンあたり ` +
      `${(kvBytesPerToken(m, kvElem) / 1024).toFixed(0)} KiB を消費します。` +
      `${args.configuredContext.toLocaleString()} トークンでは KV だけで ` +
      `${fmtBytes(kvCacheBytes(m, args.configuredContext, kvElem))} 必要で、` +
      'これは重みの総量を上回ります。つまり長い文脈では、RAM を占めている主役は重みではなく KV です。' +
      (appliedCtx < args.configuredContext
        ? `この端末の予算では ${appliedCtx.toLocaleString()} トークンまでに絞られます。`
        : 'この端末の予算では設定値のまま収まるため、絞る必要はありません。')
  );
  L.push('');
  L.push('### ④ 代償 — 速度');
  L.push('');
  L.push(
    `「完全にそのままの性能」は **出力が bit 単位で一致する** という意味では達成できますが、` +
      `**スループットの意味では達成できません**。毎トークン ${fmtBytes(plan.bytesReadPerToken)} を` +
      `ディスクから読み直すため、計算ではなくストレージ帯域が律速し、約 ` +
      `${speed.slowdown.toFixed(0)} 倍遅くなります。`
  );
  L.push('');
  L.push('> 上記の数値は構造パラメータからの解析的な試算であり、実機ベンチマークではありません。');
  L.push('');
  L.push('## 参考文献');
  L.push('');
  L.push('- C. E. Shannon, "A Mathematical Theory of Communication", Bell System Technical Journal (1948)');
  L.push('- T. Zhang et al., "70% Size, 100% Accuracy: Lossless LLM Compression for Efficient GPU Inference via Dynamic-Length Float", arXiv:2504.11651 (NeurIPS 2025)');
  L.push('- lyogavin/airllm — 層単位ストリーミングによる大規模モデルの低メモリ実行');
  L.push('');
  return L.join('\n');
}
