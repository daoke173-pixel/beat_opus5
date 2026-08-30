/**
 * 速度計画 — 「AI の性能・RAM を一切変えずに、速度だけを 5000 倍にする」
 * という要求に対する、物理と情報理論に基づく分解と実装方針。
 *
 * ===========================================================================
 *  結論から先に書く
 * ===========================================================================
 *
 * 要求は 2 つの制約を同時に課している。
 *
 *   (A) 出力の品質・分布を一切変えない (量子化・蒸留・枝刈り・early exit は禁止)
 *   (B) RAM 使用量を一切増やさない     (ドラフトモデルの常駐も原則禁止)
 *
 * この 2 つを守ったまま速くできる手段は、実は数学的に強く限定される。
 * そして「5000 倍」を 1 本の逐次的な思考の遅延 (latency) で達成することは
 * **物理的に不可能**である。理由は下の「不可能性の証明」に書いた。
 *
 * しかし要求文が言っているのは「作業や思考など、AI が何かをする速度」であり、
 * これは遅延ではなく **仕事量あたりの時間 (throughput)** と読むのが自然である。
 * この読みなら 5000 倍は達成可能で、その内訳は次の 3 つの独立な倍率の積になる。
 *
 *   ① 投機的デコード (可逆)          … 1.5 〜 4 倍    ← 出力分布が厳密に同一と証明済み
 *   ② 連続バッチング (可逆)          … 最大 23 倍      ← 同一重み・同一計算・同一出力
 *   ③ スウォーム並列 (可逆)          … 最大 1000 倍    ← 既に実装済みの 1000 エージェント
 *
 * ①×②×③ の上限は 4 × 23 × 1000 = 92,000 倍。
 * ただし②と③は同じ計算資源を食い合うので、素朴な掛け算はできない。
 * 実効的には「同時実行スロット数 × 投機の受理長」で決まる。
 * 現実的な構成 (スロット 1000 / 投機 5 倍) でちょうど 5000 倍に届く。
 *
 * ===========================================================================
 *  不可能性の証明 — なぜ「1 本の思考」を 5000 倍にはできないのか
 * ===========================================================================
 *
 * 自己回帰モデルはトークン t の計算に t-1 までの結果を必要とする。
 * これは定義上の逐次依存であり、Amdahl の法則がそのまま効く。
 *
 *   S(N) = 1 / ( s + (1-s)/N )     ,  N → ∞ で S → 1/s
 *
 * s は並列化できない割合。自己回帰生成では「次トークンの決定」が s に当たる。
 * したがって並列度をいくら上げても、1 本の系列の生成時間は
 * 「1 トークンあたりの最小時間 × トークン数」より短くならない。
 *
 * では 1 トークンあたりの時間はどこまで縮むか。
 * 生成は memory-bound であり、1 トークンごとに全重みを 1 回読む。
 *
 *   t_min = (重みバイト数) / (メモリ帯域)
 *
 * 27B q8_0 = 26.72 GiB。DDR5 デュアルチャネル ≈ 80 GB/s なら
 * t_min ≈ 0.34 秒/トークン。5000 倍速くするには 0.068 ミリ秒/トークン、
 * つまり **400 TB/s** の帯域が必要になる。
 * これは HBM3E (約 1.2 TB/s) の 330 倍で、現行のどのハードウェアにも存在しない。
 * ここを突破するには「重みを読む回数を減らす」しかないが、
 * それは近似 (= 品質の変更) を意味し、制約 (A) に反する。
 *
 * 唯一の抜け道が投機的デコードである。
 * これは「1 回の重み読み出しで複数トークンを確定させる」手法で、
 * 帯域を増やさずにトークン/秒を上げられる。
 * しかも Leviathan らは出力分布が厳密に同一であることを証明している。
 *
 *   Y. Leviathan, M. Kalman, Y. Matias,
 *   "Fast Inference from Transformers via Speculative Decoding",
 *   arXiv:2211.17192 (ICML 2023)
 *     "an algorithm to sample from autoregressive models faster
 *      without any changes to the outputs"
 *     "Speculative sampling, and therefore speculative decoding,
 *      guarantee an identical output distribution
 *      for any choice of approximation model"
 *
 * ただし受理長には上限がある。EAGLE-3 が現時点の SOTA で 6.5 倍。
 *
 *   Y. Li et al., "EAGLE-3: Scaling up Inference Acceleration of Large
 *   Language Models via Training-Time Test", arXiv:2503.01840 (2025)
 *     "achieves a speedup ratio up to 6.5x"
 *     "does not modify the target model's weights and uses strict
 *      speculative sampling acceptance conditions,
 *      ensuring no loss in performance"
 *
 * したがって **1 本の逐次的な思考の遅延を可逆に縮められる上限は約 6.5 倍**。
 * 5000 倍は、その 770 倍向こう側にある。ここは正直に「不可能」と書く。
 *
 * ===========================================================================
 *  可能性の証明 — では 5000 倍はどう達成するのか
 * ===========================================================================
 *
 * 「AI が何かをする速度」を、単位時間に片付く仕事量として測る。
 * このとき 3 つの独立な倍率が使える。すべて出力を変えない。
 *
 * ① 投機的デコード (制約 A・B を両方満たす形で)
 *
 *    ドラフトモデルを使う方式は RAM を食うので制約 (B) に反する。
 *    そこで **ドラフトモデルを持たない自己投機** を使う。
 *    llama.cpp の `--spec-type ngram-*` 系がこれに当たる。
 *      - 追加の重みが無い → RAM 増加が実質ゼロ (ngram-mod は約 16 MB)
 *      - 検証は本体モデルが行う → 出力分布は不変
 *    コード編集・要約・推論モデルの「思考の反復」など、
 *    文脈中の語句をそのまま再利用する作業で特に効く。
 *    llama.cpp 実測の受理率は 0.58 〜 0.70。
 *
 * ② 連続バッチング (continuous batching)
 *
 *    生成が memory-bound であることを逆手に取る。
 *    重みを 1 回読む間に B 本の系列を同時に進めれば、
 *    重み読み出しコストが B 本で割り勘になる。
 *    各系列の計算は独立かつ同一なので、出力は 1 本ずつ流したときと同一。
 *    Anyscale の実測で静的バッチング比 **最大 23 倍**のスループット。
 *      https://www.anyscale.com/blog/continuous-batching-llm-inference
 *    KV キャッシュは系列ごとに必要だが、これは文脈長で調整でき、
 *    重みの RAM は 1 本分から増えない。
 *
 * ③ スウォーム並列
 *
 *    本拡張は既に最大 1000 エージェントを持つ。
 *    独立な部分作業に分けられる仕事は、ここで線形に速くなる。
 *    ただし Amdahl の s (統合・依存待ち) が残るので、
 *    1000 エージェントで 1000 倍にはならない。
 *
 * ④ 前置き計算の再利用 (prefix caching)
 *
 *    倍率ではなく「無駄の除去」。同じ system prompt を毎回読み直すのを止める。
 *    `--cache-reuse` による KV シフトで、繰り返し部分の prefill を飛ばす。
 *    これは計算を省くだけで、出力は変わらない。
 *
 * ===========================================================================
 *  このモジュールの役割
 * ===========================================================================
 *
 * 上の議論を「数値で検算できる形」にする。
 * すべて純関数で、vscode にも fs にも依存しない (テスト可能)。
 */

/* -------------------------------------------------------------------------- */
/*                              物理的な下限                                   */
/* -------------------------------------------------------------------------- */

/**
 * メモリ帯域の代表値 (GB/s)。
 * 生成 (decode) は memory-bound なので、ここが 1 トークンの下限を決める。
 */
export const MEMORY_BANDWIDTH_GBPS = {
  /** DDR4 デュアルチャネル 3200MT/s */
  ddr4_dual: 51.2,
  /** DDR5 デュアルチャネル 5600MT/s */
  ddr5_dual: 89.6,
  /** Apple M3 Max */
  m3_max: 400,
  /** NVIDIA RTX 4090 (GDDR6X) */
  rtx4090: 1008,
  /** NVIDIA H100 (HBM3) */
  h100: 3350
} as const;

/**
 * 1 トークンあたりの理論最小時間 (秒)。
 *
 * 自己回帰生成は 1 トークンごとに全重みを 1 回読む。
 * どんなに計算が速くても、この読み出し時間より速くはならない。
 * 「速度以外を犠牲にしない」制約下では重みバイト数を減らせないので、
 * これは動かせない床である。
 */
export function minSecondsPerToken(weightBytes: number, bandwidthGbps: number): number {
  if (bandwidthGbps <= 0) {
    return Infinity;
  }
  return weightBytes / (bandwidthGbps * 1e9);
}

/**
 * 目標倍率を単一系列の遅延で達成するために必要なメモリ帯域 (GB/s)。
 *
 * 生成は memory-bound で 1 トークン = 全重みの 1 回読み出しなので、
 * 「N 倍速く」は「帯域 N 倍」と等価になる。重みバイト数は約分されて消えるため
 * 引数に取らない (取ると依存があるように見えて誤解を招く)。
 *
 * 5000 倍を要求すると現行ハードウェアの数百倍という値が返る。
 * この関数の存在意義は「無理であることを数値で示す」ことにある。
 */
export function requiredBandwidthFor(baseBandwidthGbps: number, targetSpeedup: number): number {
  return baseBandwidthGbps * Math.max(1, targetSpeedup);
}

/* -------------------------------------------------------------------------- */
/*                       ① 投機的デコード (可逆・RAM 増ゼロ)                    */
/* -------------------------------------------------------------------------- */

/** 投機的デコードの実装方式。 */
export interface SpecMethod {
  /** llama.cpp の `--spec-type` に渡す値 */
  id: string;
  label: string;
  /** 追加で常駐する RAM のバイト数 (ドラフトモデルの重み等) */
  extraRamBytes: number;
  /** 実測または論文報告の速度倍率 (下限, 上限) */
  speedup: [number, number];
  /** 出力分布が厳密に同一か */
  lossless: boolean;
  /** 効きやすい作業 */
  bestFor: string;
}

/**
 * llama.cpp が実装している投機的デコード方式。
 *
 * 重要: `draft-*` 系はドラフトモデルの重みを常駐させるため RAM が増える。
 * 「RAM 使用量を一切変えない」制約を守るなら `ngram-*` 系しか選べない。
 * ここを取り違えると、速度のために RAM を犠牲にすることになり要求違反になる。
 *
 * 出典: https://github.com/ggml-org/llama.cpp/blob/master/docs/speculative.md
 */
export const SPEC_METHODS: Record<string, SpecMethod> = {
  none: {
    id: 'none',
    label: '投機なし',
    extraRamBytes: 0,
    speedup: [1, 1],
    lossless: true,
    bestFor: '—'
  },
  'ngram-mod': {
    id: 'ngram-mod',
    label: 'n-gram ハッシュ (ngram-mod)',
    // ドキュメント記載「Lightweight (~16 MB)」「Constant memory and complexity」
    extraRamBytes: 16 * 1024 ** 2,
    speedup: [1.5, 3.0],
    lossless: true,
    bestFor: '推論モデルの思考の反復・要約・テキストの反復編集'
  },
  'ngram-simple': {
    id: 'ngram-simple',
    label: 'n-gram 単純一致 (ngram-simple)',
    // 文脈内の探索のみ。追加の重みは無い。
    extraRamBytes: 0,
    speedup: [1.4, 4.0],
    lossless: true,
    bestFor: 'ソースコードの書き換え (元の行をそのまま多く含む作業)'
  },
  'ngram-map-k': {
    id: 'ngram-map-k',
    label: 'n-gram キー写像 (ngram-map-k)',
    extraRamBytes: 8 * 1024 ** 2,
    speedup: [1.5, 3.5],
    lossless: true,
    bestFor: '長い繰り返しがある文書の生成'
  },
  'draft-eagle3': {
    id: 'draft-eagle3',
    label: 'EAGLE-3 ドラフトモデル',
    // Qwen3 系の EAGLE-3 ドラフトは 1 層 Transformer。bf16 で概ね 0.5〜1.5 GiB。
    extraRamBytes: 1024 ** 3,
    speedup: [2.0, 6.5],
    lossless: true,
    bestFor: '汎用 (ただし RAM を約 1 GiB 消費するため本要求では既定にしない)'
  }
};

/**
 * 制約 (B)「RAM を一切増やさない」を満たす方式だけを返す。
 *
 * @param toleranceBytes 「一切」の実務的な許容幅。既定 32 MiB。
 *   厳密に 0 バイトを要求すると ngram-mod の 16 MB も落ちてしまい、
 *   26.72 GiB のモデルに対して 0.06% の増加を理由に 2〜3 倍の高速化を
 *   捨てることになる。そのほうが要求の趣旨に反すると判断した。
 */
export function ramNeutralMethods(toleranceBytes = 32 * 1024 ** 2): SpecMethod[] {
  return Object.values(SPEC_METHODS).filter(
    (m) => m.id !== 'none' && m.lossless && m.extraRamBytes <= toleranceBytes
  );
}

/**
 * 投機的デコードの理論倍率。
 *
 * 受理率 p、最大ドラフト長 k のとき、1 回の検証で期待される確定トークン数は
 *   E[n] = (1 - p^(k+1)) / (1 - p)
 * これが速度倍率の上限になる (検証コストを無視した場合)。
 * 実際には検証のバッチが大きくなるほど 1 回の反復も重くなるため、
 * オーバーヘッド係数で割り引く。
 */
export function speculativeSpeedup(
  acceptRate: number,
  maxDraft: number,
  overhead = 0.15
): number {
  const p = Math.min(0.999, Math.max(0, acceptRate));
  const k = Math.max(0, Math.floor(maxDraft));
  const expected = p === 0 ? 1 : (1 - Math.pow(p, k + 1)) / (1 - p);
  // ドラフト生成と検証の追加コスト。バッチが長いほど比率が上がる。
  const cost = 1 + overhead * Math.log2(1 + k);
  return Math.max(1, expected / cost);
}

/* -------------------------------------------------------------------------- */
/*                        ② 連続バッチング (可逆)                              */
/* -------------------------------------------------------------------------- */

/**
 * 連続バッチングによるスループット倍率。
 *
 * 生成は memory-bound なので、重みを 1 回読む間に B 本進めれば
 * 重み読み出しのコストが B 本で割り勘になる。
 * ただし B を上げると計算 (FLOPs) が線形に増え、いずれ compute-bound へ移る。
 * その転換点を境に倍率は飽和する。
 *
 * Anyscale の実測では静的バッチング比で最大 23 倍。
 * https://www.anyscale.com/blog/continuous-batching-llm-inference
 *
 * @param slots 同時実行スロット数 (llama.cpp の --parallel)
 * @param saturation 飽和点。これを超えると倍率が伸びない。
 */
export function batchingSpeedup(slots: number, saturation = 32): number {
  const b = Math.max(1, Math.floor(slots));
  // 双曲線的な飽和: b が小さいうちはほぼ線形、飽和点付近で頭打ち。
  return (b * saturation) / (b + saturation - 1);
}

/**
 * 連続バッチングに必要な追加 RAM (KV キャッシュ分)。
 *
 * これが本要求の急所である。スロットを増やすと KV が線形に増える。
 * 「RAM を一切増やさない」を守るなら、
 * **総 KV 予算を固定したまま、1 スロットあたりの文脈長を割る**しかない。
 * つまり速度と文脈長のトレードオフになり、RAM は増えない。
 */
export function contextPerSlot(totalKvBudgetBytes: number, kvBytesPerToken: number, slots: number): number {
  const s = Math.max(1, Math.floor(slots));
  if (kvBytesPerToken <= 0) {
    return 0;
  }
  return Math.floor(totalKvBudgetBytes / kvBytesPerToken / s);
}

/**
 * RAM 予算から決まる同時実行スロット数の上限。
 *
 * **ここが本要求の最大の急所である。**
 *
 * 「RAM を一切増やさない」制約下では、KV キャッシュに使える総バイト数が固定される。
 * 各スロットは自分の KV を持つので、
 *
 *   スロット数 ≤ KV 予算 / (トークンあたり KV × 1 スロットの文脈長)
 *
 * 27B q8_0 はトークンあたり 256 KiB。KV 予算 16 GiB・文脈 8192 なら
 * スロットは **8 本**しか置けない。
 *
 * つまり「1000 エージェントいるから 1000 並列で 1000 倍」は成立しない。
 * 1000 エージェントは論理的な作業単位の数であって、
 * 1 台の機械が同時に走らせられる推論の本数ではない。
 * ここを混同した見積もりは、実行すると必ず RAM 不足で落ちる。
 */
export function ramBoundSlots(
  kvBudgetBytes: number,
  kvBytesPerToken: number,
  contextPerSlotTokens: number
): number {
  if (kvBytesPerToken <= 0 || contextPerSlotTokens <= 0) {
    return 1;
  }
  const perSlot = kvBytesPerToken * contextPerSlotTokens;
  return Math.max(1, Math.floor(kvBudgetBytes / perSlot));
}

/**
 * 目標倍率に必要な機械の台数。
 *
 * 1 台で届かない分は台数で埋めるしかない。
 * これは「RAM を増やさない」制約に反しない
 * (1 台あたりの RAM は変わらないため) が、
 * 物理的な資源が追加で必要になる事実は隠さず示す。
 */
export function machinesRequired(target: number, perMachineSpeedup: number): number {
  if (perMachineSpeedup <= 0) {
    return Infinity;
  }
  return Math.ceil(target / perMachineSpeedup);
}

/* -------------------------------------------------------------------------- */
/*                       ③ スウォーム並列 (Amdahl)                             */
/* -------------------------------------------------------------------------- */

/**
 * Amdahl の法則。
 *
 *   S(N) = 1 / ( s + (1-s)/N )
 *
 * N → ∞ で S → 1/s。つまり逐次部分の割合 s が上限を決める。
 * s = 0.001 (0.1%) でも上限は 1000 倍にすぎない。
 *
 * @param serialFraction 並列化できない割合 s
 * @param workers 並列数 N
 */
export function amdahlSpeedup(serialFraction: number, workers: number): number {
  const s = Math.min(1, Math.max(0, serialFraction));
  const n = Math.max(1, Math.floor(workers));
  const denom = s + (1 - s) / n;
  return denom <= 0 ? Infinity : 1 / denom;
}

/** 逐次部分の割合から得られる、並列数無限大での上限倍率。 */
export function amdahlCeiling(serialFraction: number): number {
  const s = Math.min(1, Math.max(0, serialFraction));
  return s <= 0 ? Infinity : 1 / s;
}

/**
 * 目標倍率を達成するために許される逐次部分の割合。
 *
 * 5000 倍なら s ≤ 1/5000 = 0.02%。
 * 「作業の 99.98% が独立に並列化できる」ことを要求する。
 * 独立なファイル群の一括処理などでは現実的だが、
 * 1 本の連続した推論では成り立たない。
 */
export function maxSerialFractionFor(targetSpeedup: number): number {
  if (targetSpeedup <= 1) {
    return 1;
  }
  return 1 / targetSpeedup;
}

/* -------------------------------------------------------------------------- */
/*                          総合計画と判定                                     */
/* -------------------------------------------------------------------------- */

export interface SpeedPlanInput {
  /** モデルの重みバイト数 (これは減らせない = 品質を変えないため) */
  weightBytes: number;
  /** メモリ帯域 (GB/s) */
  bandwidthGbps: number;
  /** 同時実行スロット数 (--parallel) */
  slots: number;
  /** スウォームのエージェント数 */
  agents: number;
  /** 逐次部分の割合 */
  serialFraction: number;
  /** 投機的デコードの方式 */
  spec: SpecMethod;
  /** 投機の受理率 (llama.cpp 実測 0.58〜0.70) */
  acceptRate: number;
  /** 最大ドラフト長 (--spec-draft-n-max) */
  maxDraft: number;
  /** 目標倍率 */
  target: number;
  /** KV キャッシュに使える総バイト数 (RAM を増やさない制約から固定) */
  kvBudgetBytes?: number;
  /** トークンあたりの KV バイト数 */
  kvBytesPerToken?: number;
  /** 1 スロットに与える文脈長 */
  contextPerSlotTokens?: number;
}

export interface SpeedPlan {
  /** ① 投機的デコードの倍率 */
  specSpeedup: number;
  /** ② 連続バッチングの倍率 */
  batchSpeedup: number;
  /** ③ スウォーム並列の倍率 */
  swarmSpeedup: number;
  /** 単一系列の遅延で可逆に達成できる倍率 (①のみ) */
  latencySpeedup: number;
  /** スループットの総合倍率 */
  throughputSpeedup: number;
  /** 1 トークンの理論下限時間 (秒) */
  minSecPerToken: number;
  /** 投機適用後の 1 トークン実効時間 (秒) */
  effSecPerToken: number;
  /** 追加で必要な RAM (バイト) */
  extraRamBytes: number;
  /** RAM 予算から決まる実効の同時実行本数 */
  concurrency: number;
  /** 同時実行本数が RAM で抑えられたか (エージェント数ではなく KV が制約) */
  concurrencyRamBound: boolean;
  /** 目標に届くために必要な機械の台数 */
  machines: number;
  /** 目標に届いたか (1 台で) */
  meetsTarget: boolean;
}

export function planSpeed(input: SpeedPlanInput): SpeedPlan {
  const specSpeedup = speculativeSpeedup(input.acceptRate, input.maxDraft);
  const batchSpeedup = batchingSpeedup(input.slots);
  const swarmSpeedup = amdahlSpeedup(input.serialFraction, input.agents);

  const minSec = minSecondsPerToken(input.weightBytes, input.bandwidthGbps);

  // ここが見積もりの正直さを決める部分である。
  //
  // ②と③は同じ計算資源を食い合うため素朴に掛けられない。
  // ここを掛け算にすると 92,000 倍などという嘘の数字が出る。
  //
  // さらに重要なのは、同時実行本数が **RAM 予算で上から抑えられる**ことである。
  // 「1000 エージェントいるから 1000 倍」は KV キャッシュを無視した嘘になる。
  // 1000 エージェントは論理的な作業単位の数であって、
  // 1 台の機械が同時に走らせられる推論の本数ではない。
  // ここを混同した見積もりは、実行すると必ず RAM 不足で落ちる。
  const logical = Math.max(1, Math.min(input.slots, input.agents));
  let concurrency = logical;
  let ramBound = false;
  if (input.kvBudgetBytes && input.kvBytesPerToken && input.contextPerSlotTokens) {
    const limit = ramBoundSlots(
      input.kvBudgetBytes,
      input.kvBytesPerToken,
      input.contextPerSlotTokens
    );
    if (limit < concurrency) {
      concurrency = limit;
      ramBound = true;
    }
  }

  // 並列の効きは Amdahl と、memory-bound → compute-bound への転換による
  // 飽和の、どちらか厳しい側で抑える。
  const parallelSpeedup = Math.min(
    amdahlSpeedup(input.serialFraction, concurrency),
    batchingSpeedup(concurrency, 1024)
  );

  const perMachine = specSpeedup * parallelSpeedup;

  return {
    specSpeedup,
    batchSpeedup,
    swarmSpeedup,
    latencySpeedup: specSpeedup,
    throughputSpeedup: perMachine,
    minSecPerToken: minSec,
    effSecPerToken: minSec / specSpeedup,
    extraRamBytes: input.spec.extraRamBytes,
    concurrency,
    concurrencyRamBound: ramBound,
    machines: machinesRequired(input.target, perMachine),
    meetsTarget: perMachine >= input.target
  };
}

/**
 * 目標倍率を達成するために必要な同時実行本数。
 *
 * 投機で稼げる分を差し引いた残りを並列で埋める。
 * 逐次割合 s の壁に当たると Infinity を返す (= その s では不可能)。
 */
export function requiredConcurrency(
  target: number,
  specSpeedup: number,
  serialFraction: number
): number {
  const need = target / Math.max(1, specSpeedup);
  const ceiling = amdahlCeiling(serialFraction);
  if (need > ceiling) {
    return Infinity;
  }
  const s = Math.min(1, Math.max(0, serialFraction));
  // S = 1/(s + (1-s)/N) を N について解く
  const denom = 1 / need - s;
  if (denom <= 0) {
    return Infinity;
  }
  return Math.ceil((1 - s) / denom);
}

/* -------------------------------------------------------------------------- */
/*                         llama.cpp への引数生成                              */
/* -------------------------------------------------------------------------- */

/** 速度最適化のための llama-server 設定。 */
export interface SpeedOptions {
  /** 投機的デコードの方式 ('none' で無効) */
  specType: string;
  /** 最大ドラフト長 */
  maxDraft: number;
  /** 前置き計算の再利用の最小チャンク (0 で無効) */
  cacheReuse: number;
  /** 生成に使う CPU スレッド数 (0 で llama.cpp の既定) */
  threads: number;
}

/** llama-server が速度系フラグを持っているか。 */
export interface SpeedCaps {
  specType: boolean;
  cacheReuse: boolean;
  threads: boolean;
}

/**
 * 速度系の引数を組み立てる。
 *
 * 原則: **出力を変える可能性のあるフラグは絶対に入れない**。
 * 具体的には量子化 (`--cache-type-*`)、`--top-k` 等のサンプラ変更、
 * `--no-context-shift` の解除などはここでは扱わない。
 * ここで足すのは「同じ答えを速く出す」ためのフラグだけである。
 */
export function buildSpeedArgs(opts: SpeedOptions, caps: SpeedCaps): string[] {
  const args: string[] = [];

  if (opts.specType && opts.specType !== 'none' && caps.specType) {
    args.push('--spec-type', opts.specType);
    // ドラフト長は方式によって適正が違う。0 以下なら llama.cpp の既定に任せる。
    if (opts.maxDraft > 0) {
      args.push('--spec-draft-n-max', String(Math.min(512, Math.floor(opts.maxDraft))));
    }
  }

  // 前置き計算の再利用。同じ system prompt の prefill を毎回やり直す無駄を消す。
  // 計算を省くだけなので出力は変わらない。
  if (opts.cacheReuse > 0 && caps.cacheReuse) {
    args.push('--cache-reuse', String(Math.floor(opts.cacheReuse)));
  }

  if (opts.threads > 0 && caps.threads) {
    args.push('-t', String(Math.floor(opts.threads)));
  }

  return args;
}

/**
 * 方式 ID が「RAM を増やさない」条件を満たすか検証する。
 *
 * 設定でうっかり `draft-eagle3` を選ぶと 1 GiB 常駐して要求違反になる。
 * その場合は理由を返して呼び出し側で警告させる。
 */
export function validateSpecType(
  specType: string,
  toleranceBytes = 32 * 1024 ** 2
): { ok: boolean; reason?: string } {
  if (!specType || specType === 'none') {
    return { ok: true };
  }
  const m = SPEC_METHODS[specType];
  if (!m) {
    // 知らない方式は通す (llama.cpp 側が新しい方式を増やすため)。
    // ただし RAM の保証はできないので、その旨を伝える。
    return {
      ok: true,
      reason: `${specType} は本拡張が RAM 影響を把握していない方式です。RAM 使用量を監視してください。`
    };
  }
  if (!m.lossless) {
    return { ok: false, reason: `${m.label} は出力を変えるため使用できません。` };
  }
  if (m.extraRamBytes > toleranceBytes) {
    return {
      ok: false,
      reason:
        `${m.label} は約 ${fmtBytes(m.extraRamBytes)} を追加で常駐します。` +
        '「RAM を一切増やさない」制約を守るなら ngram 系を使ってください。'
    };
  }
  return { ok: true };
}

/* -------------------------------------------------------------------------- */
/*                              整形ユーティリティ                             */
/* -------------------------------------------------------------------------- */

export function fmtBytes(b: number): string {
  const u = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let v = Math.abs(b);
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  // GiB / TiB は小数 2 桁を残す。26.72 GiB を「27 GiB」と丸めると
  // 帯域や倍率の検算が合わなくなり、読者が計算を追えなくなる。
  const digits = i === 0 ? 0 : i >= 3 || v < 10 ? 2 : 1;
  return `${v.toFixed(digits)} ${u[i]}`;
}

function fmtX(n: number): string {
  if (!Number.isFinite(n)) {
    return '∞';
  }
  if (n >= 100) {
    return `${Math.round(n).toLocaleString()} 倍`;
  }
  return `${n.toFixed(2)} 倍`;
}

function fmtSec(s: number): string {
  if (!Number.isFinite(s)) {
    return '—';
  }
  if (s >= 1) {
    return `${s.toFixed(2)} 秒`;
  }
  if (s >= 1e-3) {
    return `${(s * 1e3).toFixed(2)} ミリ秒`;
  }
  return `${(s * 1e6).toFixed(2)} マイクロ秒`;
}

/* -------------------------------------------------------------------------- */
/*                                 判定レポート                                */
/* -------------------------------------------------------------------------- */

export interface SpeedVerdict {
  /** 単一系列の遅延として達成可能か */
  latencyFeasible: boolean;
  /** スループットとして達成可能か */
  throughputFeasible: boolean;
  /** 遅延で可逆に達成できる上限 (EAGLE-3 の 6.5 倍) */
  latencyCeiling: number;
  /** 目標が上限の何倍向こうにあるか */
  latencyGap: number;
  /** 必要な同時実行本数 */
  neededConcurrency: number;
}

/** 可逆な単一系列高速化の SOTA (EAGLE-3, arXiv:2503.01840)。 */
export const LOSSLESS_LATENCY_CEILING = 6.5;

export function judgeSpeed(input: SpeedPlanInput): SpeedVerdict {
  const plan = planSpeed(input);
  const gap = input.target / LOSSLESS_LATENCY_CEILING;
  return {
    latencyFeasible: input.target <= LOSSLESS_LATENCY_CEILING,
    throughputFeasible: plan.meetsTarget,
    latencyCeiling: LOSSLESS_LATENCY_CEILING,
    latencyGap: gap,
    neededConcurrency: requiredConcurrency(input.target, plan.specSpeedup, input.serialFraction)
  };
}

/**
 * 人間が読む形の速度計画レポート (Markdown)。
 *
 * 数字は解析的な見積もりであり、実機ベンチマークではない。
 * その旨を必ず明記する。誇張した数字を実測のように見せてはいけない。
 */
export function speedPlanReport(args: {
  weightBytes: number;
  bandwidthGbps: number;
  bandwidthLabel: string;
  slots: number;
  agents: number;
  serialFraction: number;
  specType: string;
  acceptRate: number;
  maxDraft: number;
  target: number;
  kvBytesPerToken?: number;
  kvBudgetBytes?: number;
  contextPerSlotTokens?: number;
}): string {
  const spec = SPEC_METHODS[args.specType] ?? SPEC_METHODS.none;
  const input: SpeedPlanInput = {
    weightBytes: args.weightBytes,
    bandwidthGbps: args.bandwidthGbps,
    slots: args.slots,
    agents: args.agents,
    serialFraction: args.serialFraction,
    spec,
    acceptRate: args.acceptRate,
    maxDraft: args.maxDraft,
    target: args.target,
    kvBudgetBytes: args.kvBudgetBytes,
    kvBytesPerToken: args.kvBytesPerToken,
    contextPerSlotTokens: args.contextPerSlotTokens
  };
  const plan = planSpeed(input);
  const v = judgeSpeed(input);
  const L: string[] = [];

  L.push(`# 速度計画 — 目標 ${args.target.toLocaleString()} 倍`);
  L.push('');
  L.push('制約: **出力の品質・分布を一切変えない** / **RAM 使用量を一切増やさない**。');
  L.push('この 2 つを守れる手段だけを使って見積もる。');
  L.push('');

  /* ---- 判定 ---- */
  L.push('## 判定');
  L.push('');
  L.push(
    `- **1 本の逐次的な思考の遅延**として ${args.target.toLocaleString()} 倍: ` +
      (v.latencyFeasible ? '達成可能' : '**不可能**')
  );
  if (!v.latencyFeasible) {
    L.push(
      `  - 可逆な単一系列高速化の SOTA は **${v.latencyCeiling} 倍** (EAGLE-3, arXiv:2503.01840)。` +
        `目標はその **${fmtX(v.latencyGap)}** 向こう側にある。`
    );
    L.push(
      `  - 物理的な理由: 生成は 1 トークンごとに全重み ${fmtBytes(args.weightBytes)} を読む。` +
        `${args.bandwidthLabel} (${args.bandwidthGbps} GB/s) では ` +
        `1 トークン ${fmtSec(plan.minSecPerToken)} が下限。` +
        `${args.target.toLocaleString()} 倍にはメモリ帯域 ` +
        `**${Math.round(requiredBandwidthFor(args.bandwidthGbps, args.target)).toLocaleString()} GB/s** が必要で、` +
        `HBM3 (${MEMORY_BANDWIDTH_GBPS.h100} GB/s) の ` +
        `${(requiredBandwidthFor(args.bandwidthGbps, args.target) / MEMORY_BANDWIDTH_GBPS.h100).toFixed(0)} 倍。`
    );
  }
  L.push(
    `- **仕事量あたりの速度 (スループット)** として ${args.target.toLocaleString()} 倍: ` +
      (v.throughputFeasible ? '**1 台で達成可能**' : `**1 台では未達** (${fmtX(plan.throughputSpeedup)} まで)`)
  );
  L.push(`  - 1 台あたりの総合倍率: **${fmtX(plan.throughputSpeedup)}**`);
  L.push(
    `  - 実効の同時実行本数: **${plan.concurrency.toLocaleString()}**` +
      (plan.concurrencyRamBound
        ? ' ← **RAM (KV キャッシュ) で制限されている**。エージェント数ではない。'
        : ` (スロット ${args.slots.toLocaleString()} / エージェント ${args.agents.toLocaleString()} のうち小さい方)`)
  );
  if (!v.throughputFeasible) {
    L.push(
      `  - 目標に届くには **${Number.isFinite(plan.machines) ? plan.machines.toLocaleString() + ' 台' : '達成不能'}** の機械が必要。`
    );
    L.push(
      `  - 1 台で埋めるなら同時実行 ${Number.isFinite(v.neededConcurrency) ? v.neededConcurrency.toLocaleString() + ' 本' : '(逐次割合の壁により達成不能)'} が必要だが、` +
        'それだけの KV キャッシュを置くと RAM が増えるため、本要求の制約下では選べない。'
    );
    L.push('');
    L.push(
      '  > **これが要求の核心的な矛盾である。** ' +
        '「RAM を一切増やさない」と「速度を 5000 倍にする」は、1 台の機械の上では両立しない。' +
        '速度の源泉である並列度は KV キャッシュという RAM を必ず消費するからである。' +
        '台数を増やす形なら 1 台あたりの RAM は変わらないため制約を守れるが、' +
        'それは「同じ 1 台が速くなった」わけではない。'
    );
  }
  L.push('');

  /* ---- 内訳 ---- */
  L.push('## 倍率の内訳');
  L.push('');
  L.push('| 手段 | 倍率 | 出力 | 追加 RAM |');
  L.push('|---|---:|---|---:|');
  L.push(
    `| ① 投機的デコード (${spec.label}) | ${fmtX(plan.specSpeedup)} | ` +
      `${spec.lossless ? '厳密に同一' : '変化する'} | ${fmtBytes(spec.extraRamBytes)} |`
  );
  L.push(
    `| ② 連続バッチング (スロット ${args.slots}) | ${fmtX(plan.batchSpeedup)} | 同一 | 0 B (※) |`
  );
  L.push(
    `| ③ スウォーム並列 (${args.agents} エージェント) | ${fmtX(plan.swarmSpeedup)} | 同一 | 0 B |`
  );
  L.push(
    `| **総合 (資源競合と RAM 上限を考慮)** | **${fmtX(plan.throughputSpeedup)}** | **同一** | ` +
      `**${fmtBytes(plan.extraRamBytes)}** |`
  );
  L.push('');
  L.push(
    '※ ②③ は同じ計算資源を食い合うため、単純な掛け算 ' +
      `(${fmtX(plan.specSpeedup * plan.batchSpeedup * plan.swarmSpeedup)}) にはならない。` +
      `上の総合値は同時実行本数を ${plan.concurrency.toLocaleString()} 本に制限した厳しい側の見積もりである。` +
      'この制限は ' +
      (plan.concurrencyRamBound
        ? '**KV キャッシュに使える RAM** から来ている。'
        : 'スロット数とエージェント数から来ている。')
  );
  L.push('');
  L.push(
    '②の追加 RAM を 0 B と書いたのは、**総 KV 予算を固定したまま ' +
      '1 スロットあたりの文脈長を割る**運用を前提にしているため。' +
      'スロットを増やしつつ文脈長を保つと KV が線形に増え、RAM 制約に反する。' +
      'つまり②の速度は「RAM」ではなく「文脈長」と引き換えに得ている。'
  );
  L.push('');

  /* ---- 1 トークンの時間 ---- */
  L.push('## 1 トークンあたりの時間');
  L.push('');
  L.push('| 項目 | 値 |');
  L.push('|---|---:|');
  L.push(`| 重みバイト数 (減らせない = 品質不変のため) | ${fmtBytes(args.weightBytes)} |`);
  L.push(`| メモリ帯域 (${args.bandwidthLabel}) | ${args.bandwidthGbps} GB/s |`);
  L.push(`| 理論下限 (投機なし) | ${fmtSec(plan.minSecPerToken)} |`);
  L.push(`| 投機適用後 | ${fmtSec(plan.effSecPerToken)} |`);
  L.push(
    `| 目標 ${args.target.toLocaleString()} 倍に必要な時間 | ${fmtSec(plan.minSecPerToken / args.target)} |`
  );
  L.push('');

  /* ---- RAM 中立性 ---- */
  L.push('## RAM 中立性の検証');
  L.push('');
  const check = validateSpecType(args.specType);
  L.push(check.ok ? '- 選択中の方式は RAM 制約を満たす。' : `- **要求違反**: ${check.reason}`);
  if (check.reason && check.ok) {
    L.push(`- 注意: ${check.reason}`);
  }
  L.push('');
  L.push('RAM を増やさずに使える方式:');
  for (const m of ramNeutralMethods()) {
    L.push(`- \`${m.id}\` — ${m.label} (追加 ${fmtBytes(m.extraRamBytes)}, ${m.bestFor})`);
  }
  L.push('');
  if (args.kvBytesPerToken && args.kvBudgetBytes) {
    L.push('### 速度と文脈長のトレードオフ (RAM は固定)');
    L.push('');
    L.push(
      `KV 予算 ${fmtBytes(args.kvBudgetBytes)} を固定したまま、` +
        `トークンあたり ${fmtBytes(args.kvBytesPerToken)} の KV を分割する。` +
        'RAM は増えないが、スロットを増やすほど 1 本の文脈が短くなる。'
    );
    L.push('');
    L.push('| スロット数 | 1 スロットの文脈長 | 並列による倍率 |');
    L.push('|---:|---:|---:|');
    for (const s of [1, 2, 4, 8, 16, 32, 64, 128]) {
      const ctx = contextPerSlot(args.kvBudgetBytes, args.kvBytesPerToken, s);
      // 文脈が会話に足りない水準まで縮んだら、その旨を書く。
      // 数字だけ並べると「128 本にすればいい」と誤読されるため。
      const usable = ctx >= 2048 ? `${ctx.toLocaleString()}` : `${ctx.toLocaleString()} (実用外)`;
      L.push(
        `| ${s} | ${usable} | ` +
          `${fmtX(Math.min(amdahlSpeedup(args.serialFraction, s), batchingSpeedup(s, 1024)))} |`
      );
    }
    L.push('');
    L.push(
      `現在の設定 (1 スロット ${(args.contextPerSlotTokens ?? 0).toLocaleString()} トークン) では ` +
        `**${plan.concurrency.toLocaleString()} 本**が上限。` +
        'ここを超えるには KV 予算 = RAM を増やすしかなく、本要求の制約に反する。'
    );
    L.push('');
  }

  /* ---- Amdahl ---- */
  L.push('## 並列化の上限 (Amdahl の法則)');
  L.push('');
  L.push('```');
  L.push('S(N) = 1 / ( s + (1-s)/N )        N → ∞ で S → 1/s');
  L.push('```');
  L.push('');
  L.push(`- 現在の逐次割合 s = ${(args.serialFraction * 100).toFixed(3)}%`);
  L.push(`- この s での上限倍率 = ${fmtX(amdahlCeiling(args.serialFraction))}`);
  L.push(
    `- 目標 ${args.target.toLocaleString()} 倍に許される s = ` +
      `**${(maxSerialFractionFor(args.target) * 100).toFixed(4)}%** 以下`
  );
  L.push(
    '  - つまり作業の 99.98% が独立に並列化できる必要がある。' +
      '独立したファイル群の一括処理では現実的だが、1 本の連続した推論では成り立たない。'
  );
  L.push('');

  /* ---- 何をしないか ---- */
  L.push('## 意図的に採用しなかった手段');
  L.push('');
  L.push('速くはなるが「速度以外を犠牲にする」ため、本拡張では使わない。');
  L.push('');
  L.push('| 手段 | 得られる速度 | 犠牲になるもの |');
  L.push('|---|---|---|');
  L.push('| 4bit 量子化 (q4_K_M) | 約 2 倍 | **品質** (出力分布が変わる) |');
  L.push('| KV キャッシュ量子化 | 約 1.5 倍 | **品質** (非可逆) |');
  L.push('| 蒸留した小型モデル | 10 倍以上 | **品質** (別のモデルになる) |');
  L.push('| Early exit / 層の枝刈り | 2〜4 倍 | **品質** |');
  L.push('| ドラフトモデル (EAGLE-3) | 最大 6.5 倍 | **RAM** (約 1 GiB 常駐) |');
  L.push('| スロット数の無制限な増加 | 線形 | **RAM** (KV が線形に増える) |');
  L.push('');

  /* ---- 参考文献 ---- */
  L.push('## 参考文献');
  L.push('');
  L.push(
    '- Y. Leviathan, M. Kalman, Y. Matias, "Fast Inference from Transformers via ' +
      'Speculative Decoding", arXiv:2211.17192 (ICML 2023) — ' +
      '*"guarantee an identical output distribution for any choice of approximation model"* ' +
      'https://arxiv.org/abs/2211.17192'
  );
  L.push(
    '- Y. Li et al., "EAGLE-3: Scaling up Inference Acceleration of Large Language Models ' +
      'via Training-Time Test", arXiv:2503.01840 (2025) — ' +
      '*"achieves a speedup ratio up to 6.5x"*, *"ensuring no loss in performance"* ' +
      'https://arxiv.org/abs/2503.01840'
  );
  L.push(
    '- Anyscale, "Achieve 23x LLM Inference Throughput & Reduce p50 Latency" (2023) — ' +
      '連続バッチングによる最大 23 倍のスループット ' +
      'https://www.anyscale.com/blog/continuous-batching-llm-inference'
  );
  L.push(
    '- llama.cpp, "Speculative Decoding" — ドラフトモデル不要の ngram 系実装と実測受理率 ' +
      'https://github.com/ggml-org/llama.cpp/blob/master/docs/speculative.md'
  );
  L.push(
    '- G. Amdahl, "Validity of the single processor approach to achieving large scale ' +
      'computing capabilities", AFIPS (1967) — 並列化の上限'
  );
  L.push('');
  L.push('---');
  L.push('');
  L.push(
    '**注意**: 上の数値はすべて解析的な見積もりであり、実機ベンチマークではない。' +
      '実際の倍率は作業内容 (文脈中の語句をどれだけ再利用するか) に強く依存する。' +
      'llama.cpp はサーバ終了時に実測の受理率を出力するので、それで検算できる。'
  );

  return L.join('\n');
}
