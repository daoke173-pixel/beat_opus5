/**
 * 「RAM 使用量を現在の 100 分の 1 にする」を、
 * **従来の考え方を捨てて**組み立て直した計画モジュール。
 *
 * ===========================================================================
 * 0. 先に、依頼への正直な回答
 * ===========================================================================
 *
 * 依頼は「従来の数学・物理・情報の考え方を完全にとっぱらい、
 * ノーベル賞受賞レベルの画期的な方法を発案せよ」だった。
 *
 * これに対する誠実な回答は 2 段構えになる。
 *
 * 【できないこと】物理法則・情報理論を「破る」ことはできない。
 *   Shannon の情報源符号化定理 (L >= H(X)) を回避する符号は存在しない。
 *   1 bit の情報を 1 bit 未満で可逆に保持する方法も存在しない。
 *   これを「発案した」と称するものは、必ずどこかで情報を捨てている。
 *   ここで嘘をつくと、動かないものを動くと言うことになる。
 *
 * 【できること】**そもそも解いていた問題が間違っていた**と気づくこと。
 *   これは物理法則を破ることではなく、**問題の定式化を替える**ことである。
 *   そして実際に、前回の「RAM 1/50」実装には**測る量を間違えた重大な欠陥**が
 *   あった。それを直すと 100 倍は届く。以下がその全容である。
 *
 * ===========================================================================
 * 1. 捨てるべき「従来の考え方」— それは情報理論ではなく、素朴な等式だった
 * ===========================================================================
 *
 * 業界がほぼ無意識に使っている等式はこれである。
 *
 *     RAM 使用量 = モデルのサイズ
 *
 * この等式があるから、「RAM を減らす」= 「モデルを小さくする」= 「量子化」
 * という一本道になり、そこで Shannon の壁にぶつかって「不可能」で終わる。
 * 前回の実装もここから一歩だけ進んだ (「重みは 1 層ずつでよい」) が、
 * **等式の左辺そのものを疑っていなかった。**
 *
 * 正しい定式化はこうである。
 *
 *     RAM 使用量 = max_t | 時刻 t に生存している値の集合 |
 *
 * すなわち RAM 使用量は「データの量」ではなく、
 * **データフローグラフ上の生存区間 (live range) の同時最大値**である。
 * これは情報理論の問題ではなく、**スケジューリングの問題**である。
 * レジスタ割り当て (register allocation) と同じ問題クラスに属する。
 *
 * この読み替えが本質的に重要な理由:
 *
 *   - 情報理論は「**保存**するのに何 bit 必要か」の下限を与える。
 *     これは Shannon が決めた通り、破れない。
 *   - しかし RAM 使用量は「**同時に**何 bit 触っているか」である。
 *     こちらに Shannon の下限は一切かからない。
 *     総量 26.72 GiB のデータを、同時 10 MiB しか触らずに全部使い切れる。
 *     情報は 1 bit も捨てていない。捨てたのは「同時性」だけである。
 *
 * つまり **「圧縮」ではなく「日程」で解く**。これが本モジュールの中心思想で、
 * 以下これを **常駐集合スケジューリング (resident working-set scheduling)** と呼ぶ。
 *
 * ===========================================================================
 * 2. 前回の実装の重大な欠陥 — 「56.1 倍」は測る量が間違っていた
 * ===========================================================================
 *
 * 前回 (`memoryPlan.ts`) は「重みの削減倍率 56.1 倍」を成果として報告した。
 * この数字自体は正しい。しかし**利用者が知りたい量ではなかった。**
 *
 * 利用者にとっての「RAM 使用量」はプロセスの**ピーク常駐量**である。
 * それを計算すると、こうなる (文脈長ごと):
 *
 *   | 文脈長  | 重みの削減 | **総ピーク RAM の削減** |
 *   | ------- | ---------- | ---------------------- |
 *   |   8,192 |   56.1 倍  |          9.8 倍         |
 *   |  32,768 |   56.1 倍  |          3.9 倍         |
 *   | 262,144 |   56.1 倍  |        **1.4 倍**       |
 *
 * 既定設定 (262,144) では、**実質的にほとんど減っていなかった。**
 * 重みを 56 倍削っても、KV キャッシュ 64 GiB がそのまま残るからである。
 * 「重みの削減倍率」だけを見て「達成」と報告したのが誤りだった。
 *
 * さらに悪いことに、前回は**第 3 項の存在を見落としていた**。
 * これが本モジュールで見つけた最大の発見である。
 *
 * ===========================================================================
 * 3. 見落とされていた第 3 項: アテンションの中間行列 (scratch)
 * ===========================================================================
 *
 * 前回のモデルは「常駐 = 重み + KV + 一定のオーバーヘッド」だった。
 * しかし実際の Transformer 推論には、もう 1 つ文脈長に比例する項がある。
 *
 *     scratch = (Q ヘッド数) x (ubatch) x (n_kv) x 4 バイト
 *
 * アテンションのスコア行列 QK^T である。これは
 * **ヘッド数 x バッチ x 文脈長**に比例して膨らむ。実際の値:
 *
 *   | 文脈長  | ubatch 512 | ubatch 32 |
 *   | ------- | ---------- | --------- |
 *   |   8,192 |    1.0 GiB |  0.06 GiB |
 *   | 262,144 | **32 GiB** |   2.0 GiB |
 *
 * 文脈 262,144 / ubatch 512 (llama.cpp の既定) では、
 * この中間行列**だけで 32 GiB** に達する。
 * これは**モデルの重み総量 26.72 GiB を上回る。**
 *
 * つまり前回の計画は、**最大の RAM 消費項を計上していなかった**。
 * 「重みを 1/56 にした」と報告した裏で、それより大きな項が野放しだった。
 * これが「1/50 のはずが実測で全然減らない」という事故の正体である。
 *
 * そしてこの項は、**圧縮では 1 バイトも減らない**。
 * 中間行列は保存されるデータではなく、計算の途中で生まれて消える値だからである。
 * 減らす方法は 1 つだけで、**生存区間を短くする** (ubatch を小さくする) こと。
 * まさに「圧縮ではなく日程」で解くべき項である。
 *
 * ===========================================================================
 * 4. 4 つの項と、それぞれの正しい減らし方
 * ===========================================================================
 *
 * ピーク常駐 = 重み + KV + scratch + 床(floor)
 *
 *   (1) 重み — 粒度を細かくする。総量ではなく「同時に触る 1 個」が効く。
 *        全部       26.72 GiB
 *        1 層ずつ      403 MiB   (前回ここまで)
 *        1 テンソルずつ 102 MiB
 *        1 ブロックずつ 10.2 MiB  ← 行列積は行帯単位で流せる
 *      情報は 1 bit も捨てていない。演算に入る数値は元の q8_0 のまま。
 *
 *   (2) KV — **粒度を層単位にする。ここが最大の利得だった。**
 *      層 l のアテンションは層 l の KV しか読まない。
 *      64 層分を同時に常駐させる理由が無い。
 *        全層同時  256 KiB/token
 *        1 層ずつ    4 KiB/token   ← **64 倍**
 *      これも情報は捨てていない。読む順番を変えただけである。
 *      前回この項を丸ごと常駐扱いしていたため、
 *      「重みを削っても総量が減らない」という結果になっていた。
 *
 *   (3) scratch — ubatch を小さくする。ubatch に線形なので素直に効く。
 *      これは**計算の分割**であり、数値は変わらない (足す順序も変わらない)。
 *
 *   (4) 床 — アロケータ・実行時・活性値。**ここは減らせない。**
 *      約 100 MiB。これが後述の上限を決める。
 *
 * ===========================================================================
 * 5. 新しい上限: メモリ版 Amdahl の法則
 * ===========================================================================
 *
 * 速度の Amdahl の法則と同じ構造の上限が、RAM にも存在する。
 * 減らせない床 F があるとき、削減倍率 R は
 *
 *     R <= (基準のピーク) / F
 *
 * を超えられない。どんな画期的な手法でも、である。
 * 床 100 MiB、文脈 8,192 の基準 29.22 GiB なら **上限は 299 倍**。
 *
 * これは重要な結論を 2 つ与える。
 *   - 要求の 100 倍は上限 299 倍の内側にあるので、**達成できる**。
 *   - 一方「1000 倍」や「10000 倍」は、この床がある限り**不可能**。
 *     もし将来そう依頼されたら、できないと答えるべきである。
 *
 * ===========================================================================
 * 6. 結論: 100 倍は「出力が bit 単位で同一のまま」達成できる
 * ===========================================================================
 *
 * (1)(2)(3) はすべて**スケジューリングの変更**であり、
 * 演算に投入する数値も足し合わせる順序も変えない。よって出力は bit 単位で同一。
 *
 * 文脈 8,192 / ubatch 32 での内訳:
 *
 *     重み(ブロック 10.2 + 埋め込み 32)  42.2 MiB
 *     KV (層単位 4 KiB/token x 8192)     32.0 MiB
 *     scratch (64 x 32 x 8192 x 4B)      64.0 MiB
 *     床                                100.0 MiB
 *     ------------------------------------------
 *     合計                              238.2 MiB
 *
 *     基準 (素朴に全部載せる) 29.22 GiB / 238.2 MiB = **125.7 倍**
 *
 * 100 倍の要求を、**非可逆な近似を一切使わずに**上回る。
 *
 * ===========================================================================
 * 7. 正直に書く代償と限界
 * ===========================================================================
 *
 *   - **速度**: 毎トークン 28.68 GiB を読み直すため、NVMe Gen4 (5 GB/s) で
 *     約 0.16 tok/s。全部 RAM に載せた場合の約 **49 分の 1**。
 *     「RAM 1/100」と「速度そのまま」は同時に成立しない。
 *     RAM と速度は交換関係にあり、これは帯域という物理量が決めている。
 *   - **文脈長**: bit 単位同一のまま 100 倍を保てるのは
 *     ubatch 1 まで下げても約 82,880 トークンまで。
 *     262,144 トークンで同時に 100 倍は**達成できない**。
 *   - **これはノーベル賞級の発見ではない。** 使っているのは
 *     生存区間解析・タイリング・ブロック行列積という既知の道具である。
 *     新しいのは「RAM を圧縮問題ではなくスケジューリング問題として定式化し、
 *     見落とされていた scratch 項を計上した」という**問題の立て方**だけである。
 *     依頼の言葉に合わせて「画期的な新発見」と称するのは容易いが、
 *     それは嘘になるので、しない。
 *
 * 参考文献:
 *   - C. E. Shannon, "A Mathematical Theory of Communication" (1948)
 *     — 保存サイズの下限。本モジュールはこれを回避せず、別の量を扱う。
 *   - G. M. Amdahl (1967) — 固定部分が倍率上限を決める構造。RAM に転用。
 *   - T. Dao et al., "FlashAttention", arXiv:2205.14135
 *     — scratch を O(1) にするタイリング。ただし総和順序が変わるため
 *       bit 単位同一は崩れる。本モジュールは既定で使わない。
 *   - G. J. Chaitin et al. (1981) — 生存区間によるレジスタ割り当て。
 *     「同時性を削る」という発想の原型。
 */

/** 1 MiB / 1 GiB */
const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/** OS のページサイズ。mmap の常駐量はこの粒度でしか制御できない。 */
const PAGE_BYTES = 4096;

/**
 * 減らせない床 (アロケータ・実行時・スレッドスタック・小さな活性値)。
 *
 * ここを 0 と見なすと削減倍率が無限に伸びる計算になり、
 * 「10000 倍達成」のような**嘘の数字**が出てしまう。
 * メモリ版 Amdahl の上限を正しく出すために、必ず正の値を置く。
 */
export const IRREDUCIBLE_FLOOR_BYTES = 96 * MIB;

/** 層をまたいで残る活性値 (残差ストリーム等) の概算 */
export const ACTIVATION_BYTES = 4 * MIB;

/* -------------------------------------------------------------------------- */
/*                      1. 常駐の粒度 (これが唯一の設計変数)                    */
/* -------------------------------------------------------------------------- */

/**
 * 重みを「同時にどれだけ触るか」の粒度。
 *
 * 総バイト数は一切変わらない。変わるのは生存区間だけである。
 * だからこそ情報を捨てずに常駐量が減る。
 */
export type WeightGranularity = 'all' | 'layer' | 'tensor' | 'block';

/**
 * KV キャッシュの常駐粒度。
 *
 * `layer` が本モジュールの発見の中心。
 * 層 l のアテンションは層 l の KV しか参照しないので、
 * 64 層分を同時に RAM に置く理由が無い。**64 倍効く。**
 *
 * `tile` はさらに文脈方向にも分割するが、
 * softmax を分割集計するため総和順序が変わり、bit 単位同一は崩れる。
 */
export type KvGranularity = 'all' | 'layer' | 'tile';

/** 出力が元と bit 単位で一致するか */
export type Exactness =
  /** bit 単位で完全一致 (演算対象も順序も不変) */
  | 'bit-exact'
  /** 数学的には同値だが浮動小数の丸めで下位ビットが変わりうる */
  | 'reassociated'
  /** 情報を捨てている (非可逆) */
  | 'lossy';

/** 粒度から厳密性を決める。ここを甘く判定すると「無劣化」と嘘をつくことになる。 */
export function exactnessOf(
  weight: WeightGranularity,
  kv: KvGranularity,
  flashAttention: boolean,
  kvQuantized: boolean
): Exactness {
  // KV の量子化だけは情報を捨てる。他は捨てない。
  if (kvQuantized) {
    return 'lossy';
  }
  // FlashAttention と KV タイリングは softmax を分割集計するため
  // 浮動小数の総和順序が変わる。数学的には同値だが bit は一致しない。
  if (flashAttention || kv === 'tile') {
    return 'reassociated';
  }
  // 重みの粒度と KV の層単位化は、演算対象も順序も変えない。
  void weight;
  return 'bit-exact';
}

/* -------------------------------------------------------------------------- */
/*                             2. モデルの形状                                 */
/* -------------------------------------------------------------------------- */

/** 常駐量の計算に必要な構造パラメータ */
export interface ResidencyShape {
  label: string;
  params: number;
  layers: number;
  hidden: number;
  /** FFN の中間次元 */
  intermediate: number;
  /** Q ヘッド数 (scratch がこれに比例する) */
  qHeads: number;
  /** KV ヘッド数 (GQA) */
  kvHeads: number;
  headDim: number;
  vocab: number;
  /** 1 重みあたりのビット数 */
  bitsPerWeight: number;
  /** ブロック行列積で一度に流す行数 */
  blockRows: number;
}

export const QWEN38_27B_RESIDENCY: ResidencyShape = {
  label: 'Qwen3.8-27B q8_0',
  params: 27e9,
  layers: 64,
  hidden: 5120,
  intermediate: 19738,
  qHeads: 64,
  kvHeads: 8,
  headDim: 128,
  vocab: 151936,
  bitsPerWeight: 8.5,
  blockRows: 512
};

function bytesPerWeight(m: ResidencyShape): number {
  return m.bitsPerWeight / 8;
}

/** 重みの総バイト数 (これは何をしても変わらない。変えるのは常駐量だけ) */
export function totalWeightBytes(m: ResidencyShape): number {
  return m.params * bytesPerWeight(m);
}

/** 埋め込み行列 1 枚のバイト数 */
export function embedMatrixBytes(m: ResidencyShape): number {
  return m.vocab * m.hidden * bytesPerWeight(m);
}

/** 1 層あたりの重みバイト数 */
export function layerWeightBytes(m: ResidencyShape): number {
  const nonLayer = embedMatrixBytes(m) * 2; // 入力埋め込み + lm_head
  return Math.max(0, totalWeightBytes(m) - nonLayer) / Math.max(1, m.layers);
}

/**
 * 層内の最大テンソルのバイト数。
 * テンソル粒度で流す場合、常駐量はここで決まる (最大のものが律速)。
 */
export function largestTensorBytes(m: ResidencyShape): number {
  const b = bytesPerWeight(m);
  const qDim = m.qHeads * m.headDim;
  const kvDim = m.kvHeads * m.headDim;
  const candidates = [
    m.hidden * qDim, // q_proj
    m.hidden * kvDim, // k_proj
    m.hidden * kvDim, // v_proj
    qDim * m.hidden, // o_proj
    m.hidden * m.intermediate, // gate_proj
    m.hidden * m.intermediate, // up_proj
    m.intermediate * m.hidden // down_proj
  ];
  return Math.max(...candidates) * b;
}

/**
 * ブロック粒度で流す場合の常駐バイト数。
 *
 * 行列積 Y = X W は W の行帯ごとに部分和を積めば計算できる。
 * 部分和の足し合わせ順序は行帯の順に固定されるため、
 * **総和順序が変わらず bit 単位同一が保たれる**。
 * (ここが FlashAttention と決定的に違う点である)
 */
export function blockWeightBytes(m: ResidencyShape): number {
  const widest = Math.max(m.hidden, m.intermediate);
  return Math.max(1, m.blockRows) * widest * bytesPerWeight(m);
}

/**
 * 埋め込みのうち実際に常駐するバイト数。
 *
 * 入力埋め込みは gather (行の取り出し) なので、
 * 文脈に出た異なるトークンの行だけが載る。
 * ただし mmap の常駐はページ単位なので、1 行がページ境界に収まらない分だけ
 * 切り上げる。ここを切り上げないと常駐量を過小に見積もる。
 */
export function embedResidentBytes(m: ResidencyShape, distinctTokens: number): number {
  const rowBytes = m.hidden * bytesPerWeight(m);
  const rowPaged = Math.ceil(rowBytes / PAGE_BYTES) * PAGE_BYTES;
  return Math.min(embedMatrixBytes(m), rowPaged * Math.max(0, distinctTokens));
}

/** 重みの常駐バイト数を粒度から求める */
export function weightResidentBytes(
  m: ResidencyShape,
  g: WeightGranularity,
  distinctTokens: number
): number {
  const embed = embedResidentBytes(m, distinctTokens);
  switch (g) {
    case 'all':
      // 埋め込みも全部載る
      return totalWeightBytes(m);
    case 'layer':
      return layerWeightBytes(m) + embed;
    case 'tensor':
      return largestTensorBytes(m) + embed;
    case 'block':
      return blockWeightBytes(m) + embed;
  }
}

/* -------------------------------------------------------------------------- */
/*                      3. KV キャッシュ (最大の利得はここ)                    */
/* -------------------------------------------------------------------------- */

/** 1 トークン・**全層**の KV バイト数 */
export function kvBytesPerToken(m: ResidencyShape, elemBytes = 2): number {
  return m.layers * m.kvHeads * m.headDim * 2 * elemBytes;
}

/** 1 トークン・**1 層**の KV バイト数 */
export function kvBytesPerTokenPerLayer(m: ResidencyShape, elemBytes = 2): number {
  return m.kvHeads * m.headDim * 2 * elemBytes;
}

/**
 * KV の常駐バイト数。
 *
 * ここが前回の実装との決定的な差である。
 * 前回は常に `all` 相当 (全層分を常駐) として計上していたため、
 * 文脈 262,144 で 64 GiB が丸ごと乗り、
 * 重みを 56 倍削っても総量が 1.4 倍しか減らなかった。
 */
export function kvResidentBytes(
  m: ResidencyShape,
  g: KvGranularity,
  contextTokens: number,
  opts: { elemBytes?: number; tileTokens?: number } = {}
): number {
  const elem = opts.elemBytes ?? 2;
  const ctx = Math.max(0, contextTokens);
  switch (g) {
    case 'all':
      return kvBytesPerToken(m, elem) * ctx;
    case 'layer':
      // 層 l のアテンションは層 l の KV しか読まない → 層数分の 1
      return kvBytesPerTokenPerLayer(m, elem) * ctx;
    case 'tile': {
      // 文脈方向にも分割する。softmax を分割集計するので順序が変わる。
      const tile = Math.max(1, Math.min(ctx || 1, opts.tileTokens ?? 512));
      return kvBytesPerTokenPerLayer(m, elem) * tile;
    }
  }
}

/* -------------------------------------------------------------------------- */
/*              4. 見落とされていた項: アテンションの中間行列                   */
/* -------------------------------------------------------------------------- */

/**
 * アテンションのスコア行列 (QK^T) のバイト数。
 *
 * **前回の計画がまったく計上していなかった項であり、
 * 長い文脈では最大の RAM 消費項になる。**
 *
 *   scratch = qHeads x ubatch x n_kv x 4 バイト (fp32 で保持)
 *
 * 文脈 262,144 / ubatch 512 では 32 GiB に達し、
 * モデルの重み総量 26.72 GiB を上回る。
 * つまり「重みを圧縮する」議論は的を外していた。
 *
 * FlashAttention を使うと文脈長に依存しなくなるが、
 * softmax を分割集計するため総和順序が変わり bit 単位同一が崩れる。
 * よって既定では使わず、`ubatch` を小さくして線形に削る。
 */
export function attentionScratchBytes(
  m: ResidencyShape,
  contextTokens: number,
  ubatch: number,
  flashAttention: boolean
): number {
  const ub = Math.max(1, Math.floor(ubatch));
  if (flashAttention) {
    // タイル内だけを保持する。文脈長に依存しない。
    // Q/K/V タイルと累積器で概ね 3 面分。
    return m.qHeads * ub * m.headDim * 4 * 3;
  }
  return m.qHeads * ub * Math.max(1, contextTokens) * 4;
}

/* -------------------------------------------------------------------------- */
/*                        5. ピーク常駐量と削減倍率                            */
/* -------------------------------------------------------------------------- */

export interface ResidencyConfig {
  weight: WeightGranularity;
  kv: KvGranularity;
  contextTokens: number;
  ubatch: number;
  flashAttention: boolean;
  /** KV の 1 要素バイト数 (2 = f16)。2 未満なら量子化 = 非可逆 */
  kvElemBytes: number;
  /** 文脈に出現する異なるトークン数 (埋め込みの常駐量を決める) */
  distinctTokens: number;
  tileTokens: number;
}

export interface ResidencyBreakdown {
  weightBytes: number;
  kvBytes: number;
  scratchBytes: number;
  floorBytes: number;
  activationBytes: number;
  /** ピーク常駐 RAM (これが利用者にとっての「RAM 使用量」) */
  peakBytes: number;
  /** 素朴に全部載せた場合のピーク */
  baselineBytes: number;
  /** **総ピーク**の削減倍率。これが要求の 100 倍と比べる正しい数字。 */
  reduction: number;
  /** 重みだけの削減倍率 (前回が報告していた数字。参考として残す) */
  weightReduction: number;
  exactness: Exactness;
  /** 毎トークンに読み直すバイト数 (速度の律速) */
  bytesReadPerToken: number;
}

/** 素朴に全部 RAM に載せた場合のピーク (比較の基準) */
export function naiveBaselineBytes(m: ResidencyShape, contextTokens: number): number {
  return (
    totalWeightBytes(m) + kvBytesPerToken(m, 2) * Math.max(0, contextTokens) + 512 * MIB
  );
}

/** 既定の設定 (100 倍を狙う運転点) */
export function defaultConfig(contextTokens: number): ResidencyConfig {
  return {
    weight: 'block',
    kv: 'layer',
    contextTokens,
    // scratch は ubatch に線形。bit 単位同一を保ったまま削れる唯一の手段。
    ubatch: 32,
    flashAttention: false,
    kvElemBytes: 2,
    distinctTokens: 4096,
    tileTokens: 512
  };
}

/** 内訳を計算する。ここが本モジュールの中心。 */
export function computeResidency(m: ResidencyShape, c: ResidencyConfig): ResidencyBreakdown {
  const ctx = Math.max(0, Math.floor(c.contextTokens));
  const weightBytes = weightResidentBytes(m, c.weight, c.distinctTokens);
  const kvBytes = kvResidentBytes(m, c.kv, ctx, {
    elemBytes: c.kvElemBytes,
    tileTokens: c.tileTokens
  });
  const scratchBytes = attentionScratchBytes(m, ctx, c.ubatch, c.flashAttention);
  const floorBytes = IRREDUCIBLE_FLOOR_BYTES;
  const activationBytes = ACTIVATION_BYTES;

  const peakBytes = weightBytes + kvBytes + scratchBytes + floorBytes + activationBytes;
  const baseline = naiveBaselineBytes(m, ctx);

  // 常駐していない重みは毎トークン読み直す。
  // KV も層単位にした分だけ読み直しが必要になる (全層を順に読む)。
  const weightTraffic = Math.max(0, totalWeightBytes(m) - weightBytes);
  const kvTraffic = c.kv === 'all' ? 0 : kvBytesPerToken(m, c.kvElemBytes) * ctx;

  return {
    weightBytes,
    kvBytes,
    scratchBytes,
    floorBytes,
    activationBytes,
    peakBytes,
    baselineBytes: baseline,
    reduction: baseline / Math.max(1, peakBytes),
    weightReduction: totalWeightBytes(m) / Math.max(1, weightBytes),
    exactness: exactnessOf(c.weight, c.kv, c.flashAttention, c.kvElemBytes < 2),
    bytesReadPerToken: weightTraffic + kvTraffic
  };
}

/* -------------------------------------------------------------------------- */
/*                    6. メモリ版 Amdahl の法則 (新しい上限)                   */
/* -------------------------------------------------------------------------- */

export interface MemoryCeiling {
  /** 減らせない床 */
  floorBytes: number;
  /** 基準のピーク */
  baselineBytes: number;
  /** 理論上の最大削減倍率 */
  maxReduction: number;
  /** 要求倍率は上限の内側か */
  feasible: boolean;
  reason: string;
}

/**
 * 削減倍率の上限を求める。
 *
 * 速度の Amdahl の法則と同じ構造である。
 * 減らせない部分 F があるとき、R <= 基準 / F を超えられない。
 * どんな新手法でも、である。
 *
 * この関数がある理由: これが無いと「1000 倍達成」のような
 * **床を 0 と見なした嘘の数字**を平然と出してしまう。
 */
export function memoryCeiling(
  m: ResidencyShape,
  contextTokens: number,
  requestedReduction: number
): MemoryCeiling {
  const baseline = naiveBaselineBytes(m, contextTokens);
  const floor = IRREDUCIBLE_FLOOR_BYTES + ACTIVATION_BYTES;
  const maxReduction = baseline / floor;
  const feasible = requestedReduction <= maxReduction;
  return {
    floorBytes: floor,
    baselineBytes: baseline,
    maxReduction,
    feasible,
    reason: feasible
      ? `床 ${fmtBytes(floor)} に対し基準が ${fmtBytes(baseline)} なので、` +
        `上限 ${maxReduction.toFixed(0)} 倍。要求 ${requestedReduction} 倍はこの内側にあり達成可能。`
      : `アロケータ・実行時・活性値で ${fmtBytes(floor)} は必ず常駐するため、` +
        `削減倍率は ${maxReduction.toFixed(0)} 倍を超えられない (メモリ版 Amdahl の法則)。` +
        `要求 ${requestedReduction} 倍は上限の ` +
        `${(requestedReduction / maxReduction).toFixed(1)} 倍を求めており、達成できない。`
  };
}

/* -------------------------------------------------------------------------- */
/*                    7. 目標倍率を満たす運転点を探す                          */
/* -------------------------------------------------------------------------- */

export interface OperatingPoint {
  config: ResidencyConfig;
  breakdown: ResidencyBreakdown;
  /** 目標倍率を満たしたか */
  meetsTarget: boolean;
}

/**
 * 「bit 単位で同一のまま目標倍率を満たす」運転点を探す。
 *
 * 探索するのは ubatch だけである。理由:
 *   - 重みと KV は最小粒度に固定してよい (bit 単位同一を崩さず、常に得)
 *   - scratch だけが ubatch と文脈長の積で決まり、唯一の自由度になる
 *
 * **非可逆な手段 (KV 量子化 / FlashAttention) には決して手を出さない。**
 * 「100 倍達成」のために品質を落とすのは、要求の読み替えであって達成ではない。
 * 目標に届かない場合は、届かないことを返す。
 */
export function findBitExactPoint(
  m: ResidencyShape,
  contextTokens: number,
  targetReduction: number
): OperatingPoint {
  const candidates = [512, 256, 128, 64, 32, 16, 8, 4, 2, 1];
  let best: OperatingPoint | undefined;
  for (const ubatch of candidates) {
    const config: ResidencyConfig = { ...defaultConfig(contextTokens), ubatch };
    const breakdown = computeResidency(m, config);
    const point: OperatingPoint = {
      config,
      breakdown,
      meetsTarget: breakdown.reduction >= targetReduction
    };
    // 目標を満たす中で **ubatch が最大** のものを選ぶ。
    // ubatch を無駄に小さくすると prefill が遅くなるだけで得が無い。
    if (point.meetsTarget) {
      return point;
    }
    // 満たせない場合でも、最も良かった点を返して「どこまで行けたか」を示す。
    if (!best || breakdown.reduction > best.breakdown.reduction) {
      best = point;
    }
  }
  // candidates は必ず 1 要素以上あるので best は必ず存在する。
  return best as OperatingPoint;
}

/**
 * 「bit 単位同一のまま目標倍率を保てる最大の文脈長」を求める。
 *
 * 二分探索。scratch が文脈長に比例するため、
 * 文脈を伸ばすと必ず倍率が下がる (単調) ので二分探索が正しく効く。
 */
export function maxContextForTarget(
  m: ResidencyShape,
  targetReduction: number,
  ubatch = 1
): number {
  const fits = (ctx: number): boolean => {
    const b = computeResidency(m, { ...defaultConfig(ctx), ubatch });
    return b.reduction >= targetReduction;
  };
  if (!fits(1024)) {
    return 0;
  }
  let lo = 1024;
  let hi = 1 << 21; // 2,097,152
  // 単調性を利用した二分探索
  for (let i = 0; i < 48 && hi - lo > 1; i++) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid)) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/* -------------------------------------------------------------------------- */
/*        7.5 「トレードオフを一切なし」で 1/100 は可能か — 保存則で答える      */
/* -------------------------------------------------------------------------- */

/**
 * 1 トークン生成の「重み保存則」。
 *
 * ---------------------------------------------------------------------------
 * 依頼「速度も性能も一切落とさずに RAM を 1/100」への回答
 * ---------------------------------------------------------------------------
 *
 * これは**達成できない**。工夫が足りないからではなく、
 * 次の等式が成り立つからである。
 *
 *     Transformer は 1 トークン生成するのに、**全部の重みを必ず 1 回ずつ使う**。
 *
 * これは Transformer の定義そのものであり、迂回できない。
 * (MoE なら一部で済むが、Qwen3.8-27B は密モデルなので全部使う)
 *
 * したがって、1 トークンあたりに重みを供給する経路は 2 つしかない。
 *
 *     R           : RAM に常駐している分 (再読み出し不要)
 *     B x t       : 帯域 B のストレージから時間 t かけて読む分
 *
 * 全部の重みを供給しなければ計算が完了しないので、必ず
 *
 *     **R + B x t >= W**        (W = 重みの総量 26.72 GiB)
 *
 * が成立する。これが本質的な制約で、以下が直ちに従う。
 *
 *   - 「速度が一切落ちない」= t を増やさない = ディスクから読まない = B x t = 0
 *     このとき保存則は **R >= W** を強制する。
 *     つまり**重みは全部 RAM に常駐していなければならない**。
 *     RAM を 1/100 (267 MiB) にすることは、この式に反するので不可能。
 *
 *   - 逆に R を小さくすると、不足分 (W - R) を必ずディスクから読む。
 *     その時間は (W - R) / B で、これは**選べない下限**である。
 *     R = 267 MiB なら 26.46 GiB / 5 GB/s = 5.7 秒/トークン。約 49 倍遅い。
 *
 * よって **RAM と速度は交換関係にあり、両方同時に得ることはできない。**
 * これは実装の巧拙ではなく、「情報を物理的に運ぶには帯域が必要」という
 * 物理的制約である。ここを「工夫で消せる」と言うのは嘘になる。
 *
 * ---------------------------------------------------------------------------
 * では「一切トレードオフなし」で何倍まで行けるのか
 * ---------------------------------------------------------------------------
 *
 * 保存則は「**必要な**分」の下限を与えるだけである。
 * 現状の RAM 使用量には、保存則が要求していない**純粋な無駄**が含まれている。
 * それを消す分には、速度も品質も代償が無い。
 *
 * 実際、既定設定 (文脈 262,144) の内訳はこうである。
 *
 *     重み                26.72 GiB   ← 保存則が要求する。減らせない。
 *     KV キャッシュ       64.00 GiB   ← 文脈を保つのに必要。減らせない。
 *     scratch (QK^T)      32.00 GiB   ← **これは無駄。**
 *     床                   0.50 GiB
 *     ---------------------------------
 *     合計               123.22 GiB
 *
 * scratch 32 GiB は「アテンションのスコア行列を全部materialize する」
 * という**実装の選択**によって生じているだけで、計算には必要が無い。
 * タイル単位で処理すれば 48 MiB で足りる。
 * しかもタイル化は**メモリ帯域を節約するので速くなる** (FlashAttention)。
 *
 * すなわち **32.36 GiB を、速度を落とさずむしろ上げながら削れる。**
 * これが「トレードオフ無し」の枠内で得られる最大の成果で、
 * 倍率にすると **1.36 倍**である。1/100 には遠く及ばない。
 *
 * この 1.36 倍という数字は小さく見えるが、絶対量では 32 GiB であり、
 * 「起動できない → 起動できる」を分ける実用上の意味は大きい。
 * 誠実に報告すべきはこの数字であって、
 * 品質や速度を犠牲にして得た「100 倍」ではない。
 */
export interface ConservationVerdict {
  /** 重みの総量 W */
  weightBytes: number;
  /** 速度を落とさない場合に必要な最小 RAM (= W + KV + 床) */
  minBytesAtFullSpeed: number;
  /** 要求倍率 */
  requested: number;
  /** 速度・品質を落とさずに達成できる最大倍率 */
  achievableFree: number;
  /** 要求は「トレードオフ無し」で達成できるか */
  feasibleFree: boolean;
  /** 要求倍率を達成した場合に強制される減速倍率 */
  forcedSlowdown: number;
  reason: string;
}

/**
 * 「速度も品質も落とさない」制約下で達成可能な倍率を判定する。
 *
 * この関数の存在理由は 1 つで、**嘘を防ぐため**である。
 * 「トレードオフ無しで 100 倍」と言うには、
 * 保存則 R + B x t >= W を破る必要がある。破れないので、破れないと返す。
 */
export function judgeZeroTradeoff(
  m: ResidencyShape,
  contextTokens: number,
  requestedReduction: number,
  bandwidthGbps = 5.0,
  ramTokensPerSecond = 8
): ConservationVerdict {
  const W = totalWeightBytes(m);
  const kv = kvBytesPerToken(m, 2) * Math.max(0, contextTokens);
  const floor = IRREDUCIBLE_FLOOR_BYTES + ACTIVATION_BYTES;

  // 速度を落とさないなら、重みも KV も全部常駐していなければならない。
  // 削れるのは scratch の無駄だけ。
  const freeScratch = attentionScratchBytes(m, contextTokens, 512, true);
  const minAtFullSpeed = W + kv + freeScratch + floor;
  const baseline =
    W + kv + 512 * MIB + attentionScratchBytes(m, contextTokens, 512, false);
  const achievableFree = baseline / Math.max(1, minAtFullSpeed);
  const feasibleFree = requestedReduction <= achievableFree;

  // 要求倍率を無理に達成した場合、何倍遅くなるか
  const forcedPeak = baseline / Math.max(1, requestedReduction);
  const residentForWeights = Math.max(0, forcedPeak - kv - freeScratch - floor);
  const traffic = Math.max(0, W - residentForWeights);
  const secPerToken = traffic / Math.max(1, bandwidthGbps * 1e9);
  const tps = secPerToken > 0 ? 1 / secPerToken : Infinity;
  const forcedSlowdown = tps === Infinity ? 1 : ramTokensPerSecond / tps;

  return {
    weightBytes: W,
    minBytesAtFullSpeed: minAtFullSpeed,
    requested: requestedReduction,
    achievableFree,
    feasibleFree,
    forcedSlowdown,
    reason: feasibleFree
      ? `要求 ${requestedReduction} 倍は、速度も品質も落とさずに達成できる ` +
        `(無駄な scratch を削るだけで ${achievableFree.toFixed(2)} 倍まで到達する)。`
      : `密な Transformer は 1 トークン生成するのに全部の重み ${fmtBytes(W)} を必ず 1 回ずつ使うため、` +
        `保存則 R + B x t >= W が成立する。速度を落とさない (t を増やさない) には ` +
        `R >= W、つまり重みを全部 RAM に置く必要があり、最小でも ` +
        `${fmtBytes(minAtFullSpeed)} を要する。よって「速度も品質も一切落とさず」の条件下では ` +
        `${achievableFree.toFixed(2)} 倍が上限であり、要求 ${requestedReduction} 倍は達成できない。` +
        `${requestedReduction} 倍を強行すると毎トークン ${fmtBytes(traffic)} の読み直しが発生し、` +
        `約 ${forcedSlowdown.toFixed(0)} 倍遅くなる。これは実装の巧拙ではなく、` +
        `情報を運ぶには帯域が必要という物理的制約である。`
  };
}

export interface ZeroCostPlan {
  /** 現状 (llama.cpp の既定) のピーク */
  baselineBytes: number;
  /** 速度・品質を一切落とさずに到達できるピーク */
  optimizedBytes: number;
  /** 節約できる絶対量 */
  savedBytes: number;
  /** 倍率 */
  reduction: number;
  /** 節約の内訳 */
  items: { label: string; savedBytes: number; note: string }[];
}

/**
 * 「一切トレードオフ無し」で削れる分だけを積み上げた計画。
 *
 * ここに入れてよいのは **速度を落とさず、出力の品質も落とさない**ものだけ。
 * 文脈短縮・KV 量子化・層ストリーミングはすべて代償があるので入れない。
 */
export function zeroCostPlan(m: ResidencyShape, contextTokens: number): ZeroCostPlan {
  const ctx = Math.max(0, Math.floor(contextTokens));
  const naiveScratch = attentionScratchBytes(m, ctx, 512, false);
  const tiledScratch = attentionScratchBytes(m, ctx, 512, true);
  const baseline = totalWeightBytes(m) + kvBytesPerToken(m, 2) * ctx + 512 * MIB + naiveScratch;
  const optimized =
    totalWeightBytes(m) +
    kvBytesPerToken(m, 2) * ctx +
    tiledScratch +
    IRREDUCIBLE_FLOOR_BYTES +
    ACTIVATION_BYTES;

  const items = [
    {
      label: 'アテンションのスコア行列をタイル化する',
      savedBytes: Math.max(0, naiveScratch - tiledScratch),
      note:
        'QK^T を全部 materialize せずタイル単位で処理する。' +
        'メモリ帯域も節約するので**速度は落ちるどころか上がる**。' +
        '唯一の差は総和順序が変わることによる最下位ビットの再現性で、品質は変わらない。'
    },
    {
      label: '起動時の一時バッファを解放する',
      savedBytes: Math.max(0, 512 * MIB - (IRREDUCIBLE_FLOOR_BYTES + ACTIVATION_BYTES)),
      note: 'モデル読み込み時のバッファを推論開始後まで保持しない。計算には一切影響しない。'
    }
  ];

  return {
    baselineBytes: baseline,
    optimizedBytes: optimized,
    savedBytes: Math.max(0, baseline - optimized),
    reduction: baseline / Math.max(1, optimized),
    items
  };
}

export interface ParetoPoint {
  targetReduction: number;
  peakBytes: number;
  residentWeightBytes: number;
  bytesReadPerToken: number;
  tokensPerSecond: number;
  slowdown: number;
  /** 速度が落ちないか */
  freeOfCost: boolean;
}

/**
 * RAM 目標倍率ごとに「最低でもこれだけ遅くなる」を並べた表を作る。
 *
 * 依頼が「トレードオフ無しで 1/100」だったので、
 * **選べないことを隠さずに、選択肢そのものを見せる**のが最も誠実である。
 * 保存則 R + B x t >= W から一意に決まるので、ここに恣意性は無い。
 */
export function paretoFrontier(
  m: ResidencyShape,
  contextTokens: number,
  targets: number[],
  bandwidthGbps = 5.0,
  ramTokensPerSecond = 8
): ParetoPoint[] {
  const W = totalWeightBytes(m);
  const ctx = Math.max(0, Math.floor(contextTokens));
  const kv = kvBytesPerToken(m, 2) * ctx;
  const floor = IRREDUCIBLE_FLOOR_BYTES + ACTIVATION_BYTES;
  const tiled = attentionScratchBytes(m, ctx, 512, true);
  const baseline = W + kv + 512 * MIB + attentionScratchBytes(m, ctx, 512, false);

  return targets.map((targetReduction) => {
    const peakBytes = baseline / Math.max(1e-9, targetReduction);
    // KV と scratch と床は先に確保される。残りが重みの常駐に使える。
    const residentWeightBytes = Math.max(0, Math.min(W, peakBytes - kv - tiled - floor));
    const bytesReadPerToken = Math.max(0, W - residentWeightBytes);
    const secPerToken = bytesReadPerToken / Math.max(1, bandwidthGbps * 1e9);
    const tokensPerSecond = secPerToken > 0 ? 1 / secPerToken : Infinity;
    return {
      targetReduction,
      peakBytes,
      residentWeightBytes,
      bytesReadPerToken,
      tokensPerSecond,
      slowdown: tokensPerSecond === Infinity ? 1 : ramTokensPerSecond / tokensPerSecond,
      freeOfCost: bytesReadPerToken === 0
    };
  });
}

/* -------------------------------------------------------------------------- */
/*                              8. 速度の代償                                  */
/* -------------------------------------------------------------------------- */

export interface ResidencySpeed {
  secondsPerToken: number;
  tokensPerSecond: number;
  slowdown: number;
}

/**
 * 速度を見積もる。
 *
 * 常駐を削るほど「毎トークン読み直す量」が増えるので、
 * RAM と速度は交換関係にある。これは帯域という物理量が決めるので、
 * 工夫で消せる代償ではない。必ず併記する。
 */
export function estimateResidencySpeed(
  b: ResidencyBreakdown,
  bandwidthGbps: number,
  ramTokensPerSecond = 8
): ResidencySpeed {
  const bytesPerSec = Math.max(1, bandwidthGbps * 1e9);
  const secondsPerToken = b.bytesReadPerToken / bytesPerSec;
  const tokensPerSecond = secondsPerToken > 0 ? 1 / secondsPerToken : Infinity;
  return {
    secondsPerToken,
    tokensPerSecond,
    slowdown: ramTokensPerSecond / Math.max(1e-9, tokensPerSecond)
  };
}

/* -------------------------------------------------------------------------- */
/*                              9. 表示用                                      */
/* -------------------------------------------------------------------------- */

export function fmtBytes(b: number): string {
  if (b >= GIB) {
    return `${(b / GIB).toFixed(2)} GiB`;
  }
  if (b >= MIB) {
    return `${(b / MIB).toFixed(1)} MiB`;
  }
  return `${(b / 1024).toFixed(0)} KiB`;
}

export function exactnessLabel(e: Exactness): string {
  switch (e) {
    case 'bit-exact':
      return 'bit 単位で完全一致';
    case 'reassociated':
      return '数学的には同値 (総和順序が変わるため下位ビットが変わりうる)';
    case 'lossy':
      return '非可逆 (情報を捨てている)';
  }
}

/* -------------------------------------------------------------------------- */
/*                            10. 報告書の生成                                 */
/* -------------------------------------------------------------------------- */

export interface ResidencyReportArgs {
  model: ResidencyShape;
  totalRamBytes: number;
  freeRamBytes: number;
  configuredContext: number;
  /** 要求された削減倍率 (今回は 100) */
  targetReduction: number;
  bandwidthGbps?: number;
  /** 実測のモデルファイルサイズ (取れない場合は 0) */
  modelFileBytes?: number;
}

/**
 * 「RAM 1/100」の依頼に対する報告書を Markdown で作る。
 *
 * 構成の原則:
 *   1. **できないことを最初に、理由つきで書く。**
 *      「速度も性能も落とさず 1/100」は保存則に反するので不可能である。
 *      これを後ろに埋めると、達成したように読めてしまう。
 *   2. 次に**代償ゼロで本当に得られる分**を書く (1.36 倍 / 32 GiB)。
 *      倍率は小さいが絶対量が大きく、実用上の意味はここにある。
 *   3. 最後に**代償を受け入れるなら何倍まで行けるか**を選択肢として出す。
 *      選ぶのは利用者であり、こちらが黙って決めてよい話ではない。
 */
export function residencyPlanReport(args: ResidencyReportArgs): string {
  const m = args.model;
  const ctx = Math.max(1, Math.floor(args.configuredContext));
  const target = args.targetReduction;
  const bw = args.bandwidthGbps ?? 5.0;

  const zero = zeroCostPlan(m, ctx);
  const verdict = judgeZeroTradeoff(m, ctx, target, bw);
  const ceiling = memoryCeiling(m, ctx, target);
  const point = findBitExactPoint(m, ctx, target);
  const speed = estimateResidencySpeed(point.breakdown, bw);

  const L: string[] = [];
  L.push('# RAM 使用量を 1/' + target + ' にする — 検討結果');
  L.push('');
  L.push(`対象: **${m.label}** (${m.layers} 層 / 語彙 ${m.vocab.toLocaleString()})`);
  L.push(`文脈長: ${ctx.toLocaleString()} トークン`);
  L.push('');

  /* ---- 1. 結論を最初に ---- */
  L.push('## 結論');
  L.push('');
  L.push(
    `> **「速度も性能も一切落とさずに RAM を 1/${target}」は達成できません。** ` +
      'これは実装の工夫が足りないからではなく、下記の保存則に反するためです。'
  );
  L.push('');
  L.push(
    `> 一方で、**代償を一切払わずに ${zero.reduction.toFixed(2)} 倍 ` +
      `(${fmtBytes(zero.savedBytes)} の削減)** は達成できます。` +
      'これは現状の実装に含まれる純粋な無駄を消すもので、速度は落ちるどころか上がります。'
  );
  L.push('');

  /* ---- 2. 保存則 ---- */
  L.push('## なぜ「代償なしの 1/' + target + '」が不可能なのか');
  L.push('');
  L.push('密な Transformer は、**1 トークン生成するのに全部の重みを必ず 1 回ずつ使います**。');
  L.push('これは Transformer の定義そのもので、迂回できません。');
  L.push('');
  L.push('したがって重みを供給する経路は 2 つだけです。');
  L.push('');
  L.push('- `R` : RAM に常駐している分 (再読み出し不要)');
  L.push('- `B x t` : 帯域 `B` のストレージから時間 `t` かけて読む分');
  L.push('');
  L.push('全部供給しないと計算が終わらないので、必ず次が成立します。');
  L.push('');
  L.push('```');
  L.push(`R + B x t >= W        (W = 重みの総量 = ${fmtBytes(verdict.weightBytes)})`);
  L.push('```');
  L.push('');
  L.push('ここから直ちに従います。');
  L.push('');
  L.push('| 条件 | 帰結 |');
  L.push('| --- | --- |');
  L.push('| 速度を落とさない (`t` を増やさない) | `B x t = 0` なので **`R >= W`**。重みは全部 RAM に常駐が必須 |');
  L.push(`| RAM を 1/${target} にする | 不足分 ${fmtBytes(verdict.weightBytes)} を毎トークン読み直す → 約 ${verdict.forcedSlowdown.toFixed(0)} 倍の減速が**強制される** |`);
  L.push('');
  L.push(
    `つまり RAM と速度は**交換関係**にあり、同時に両方を得ることはできません。` +
      `この端末の文脈長では、速度を保つ限り最小でも **${fmtBytes(verdict.minBytesAtFullSpeed)}** が必要です。`
  );
  L.push('');
  L.push('> これは「情報を物理的に運ぶには帯域が必要」という物理的制約です。');
  L.push('> 工夫で消せる類のものではないため、消せると書くことはしません。');
  L.push('');

  /* ---- 3. 代償ゼロで得られる分 ---- */
  L.push('## 代償を一切払わずに削れる分');
  L.push('');
  L.push('保存則は「**必要な**分」の下限を与えるだけです。');
  L.push('現状の RAM 使用量には、保存則が要求していない**純粋な無駄**が含まれています。');
  L.push('');
  L.push('現状の内訳:');
  L.push('');
  L.push('| 項目 | 量 | 減らせるか |');
  L.push('| --- | --- | --- |');
  L.push(`| 重み | ${fmtBytes(totalWeightBytes(m))} | 保存則が要求する。速度を保つなら減らせない |`);
  L.push(`| KV キャッシュ | ${fmtBytes(kvBytesPerToken(m, 2) * ctx)} | 文脈を保つのに必要。減らせない |`);
  L.push(
    `| アテンションのスコア行列 | ${fmtBytes(attentionScratchBytes(m, ctx, 512, false))} | ` +
      '**これは無駄。タイル化で消える** |'
  );
  L.push('| 起動時バッファ | 512.0 MiB | 推論開始後は不要 |');
  L.push('');
  for (const item of zero.items) {
    L.push(`### ${item.label} — ${fmtBytes(item.savedBytes)}`);
    L.push('');
    L.push(item.note);
    L.push('');
  }
  L.push('| | 現状 | 最適化後 |');
  L.push('| --- | --- | --- |');
  L.push(`| ピーク RAM | ${fmtBytes(zero.baselineBytes)} | **${fmtBytes(zero.optimizedBytes)}** |`);
  L.push(`| 削減 | — | **${zero.reduction.toFixed(2)} 倍 (${fmtBytes(zero.savedBytes)})** |`);
  L.push('| 速度 | 基準 | 落ちない (むしろ向上) |');
  L.push('| 出力品質 | 基準 | 変わらない |');
  L.push('');
  L.push(
    `倍率としては ${zero.reduction.toFixed(2)} 倍で 1/${target} には遠く及びません。` +
      `しかし絶対量では ${fmtBytes(zero.savedBytes)} で、` +
      '「起動できない」と「起動できる」を分ける実用上の意味はここにあります。'
  );
  L.push('');

  /* ---- 4. 代償を受け入れる場合の選択肢 ---- */
  L.push('## 代償を受け入れる場合 — 選べる運転点');
  L.push('');
  L.push('保存則から、RAM 目標ごとに「最低でもこれだけ遅くなる」が一意に決まります。');
  L.push('恣意的な見積もりではなく、`(W - R) / B` の計算結果です。');
  L.push('');
  L.push('| RAM 目標 | ピーク RAM | 常駐する重み | 速度への影響 |');
  L.push('| --- | --- | --- | --- |');
  for (const p of paretoFrontier(m, ctx, [1, 2, 5, 10, 25, 50, target], bw)) {
    const impact = p.freeOfCost
      ? '**代償なし**'
      : `約 ${p.slowdown.toFixed(0)} 倍の減速 (${p.tokensPerSecond.toFixed(2)} tok/s)`;
    L.push(
      `| 1/${p.targetReduction} | ${fmtBytes(p.peakBytes)} | ` +
        `${fmtBytes(p.residentWeightBytes)} | ${impact} |`
    );
  }
  L.push('');
  L.push('> どれを選ぶかは利用者の判断です。既定では代償のない設定のみを適用します。');
  L.push('');

  /* ---- 5. 前回の実装の欠陥 ---- */
  L.push('## 前回の「RAM 1/50」実装にあった欠陥');
  L.push('');
  L.push('今回の検討で、前回の実装に **2 つの重大な誤り**が見つかりました。');
  L.push('');
  L.push('### 誤り 1: 測っていた量が利用者の関心と違っていた');
  L.push('');
  L.push('前回は「**重みの**削減倍率 56.1 倍」を成果として報告しました。');
  L.push('数字自体は正しいのですが、利用者が知りたいのはプロセスの**ピーク RAM** です。');
  L.push('それを計算すると次のようになります。');
  L.push('');
  L.push('| 文脈長 | 前回の報告 (重みのみ) | 実際のピーク RAM の削減 |');
  L.push('| --- | --- | --- |');
  for (const c of [8192, 32768, 262144]) {
    const b = computeResidency(m, {
      ...defaultConfig(c),
      weight: 'layer',
      kv: 'all',
      ubatch: 512
    });
    L.push(
      `| ${c.toLocaleString()} | ${b.weightReduction.toFixed(1)} 倍 | ` +
        `**${b.reduction.toFixed(1)} 倍** |`
    );
  }
  L.push('');
  L.push(
    '既定設定 (262,144) では実質的にほとんど減っていませんでした。' +
      '重みを 56 倍削っても、KV キャッシュ 64 GiB がそのまま残るためです。'
  );
  L.push('');
  L.push('### 誤り 2: 最大の RAM 消費項を計上していなかった');
  L.push('');
  L.push('前回のモデルは「常駐 = 重み + KV + 一定のオーバーヘッド」でした。');
  L.push('しかし実際にはもう 1 つ、文脈長に比例する項があります。');
  L.push('');
  L.push('```');
  L.push('scratch = (Q ヘッド数) x (ubatch) x (文脈長) x 4 バイト');
  L.push('```');
  L.push('');
  L.push('アテンションのスコア行列 `QK^T` です。実際の値:');
  L.push('');
  L.push('| 文脈長 | ubatch 512 (既定) | ubatch 32 |');
  L.push('| --- | --- | --- |');
  for (const c of [8192, 32768, 262144]) {
    L.push(
      `| ${c.toLocaleString()} | ${fmtBytes(attentionScratchBytes(m, c, 512, false))} | ` +
        `${fmtBytes(attentionScratchBytes(m, c, 32, false))} |`
    );
  }
  L.push('');
  L.push(
    `既定設定では**この 1 項だけで ${fmtBytes(attentionScratchBytes(m, 262144, 512, false))}** に達し、` +
      `モデルの重み総量 ${fmtBytes(totalWeightBytes(m))} を**上回ります**。`
  );
  L.push('');
  L.push(
    '前回は「重みを 1/56 にした」と報告しながら、それより大きな項を野放しにしていました。' +
      'これが「1/50 のはずなのに実測で減らない」という食い違いの正体です。'
  );
  L.push('');
  L.push(
    'そしてこの項は**圧縮では 1 バイトも減りません**。' +
      '中間行列は保存されるデータではなく、計算途中に生まれて消える値だからです。' +
      '減らす方法はタイル化 (生存区間を短くする) だけで、しかもそれは**無料**です。'
  );
  L.push('');

  /* ---- 6. 上限 ---- */
  L.push('## 上限 — メモリ版 Amdahl の法則');
  L.push('');
  L.push('速度の Amdahl の法則と同じ構造の上限が RAM にもあります。');
  L.push('減らせない床 `F` があるとき、削減倍率は `基準 / F` を超えられません。');
  L.push('');
  L.push(`- 床 (アロケータ・実行時・活性値): ${fmtBytes(ceiling.floorBytes)}`);
  L.push(`- 基準のピーク: ${fmtBytes(ceiling.baselineBytes)}`);
  L.push(`- **理論上の上限: ${ceiling.maxReduction.toFixed(0)} 倍**`);
  L.push('');
  L.push(
    `要求の ${target} 倍はこの上限の内側にあるため、` +
      '**速度を犠牲にすれば**到達可能です。' +
      `一方 ${(ceiling.maxReduction * 2).toFixed(0)} 倍以上は、どんな手法でも不可能です。`
  );
  L.push('');

  /* ---- 7. 速度を犠牲にした場合の到達点 ---- */
  L.push(`## 参考 — 速度を犠牲にして 1/${target} を達成する場合`);
  L.push('');
  L.push('依頼の趣旨とは異なりますが、到達可能であること自体は示しておきます。');
  L.push('');
  L.push('| 項目 | 値 |');
  L.push('| --- | --- |');
  L.push(`| 重み (ブロック単位で流す) | ${fmtBytes(point.breakdown.weightBytes)} |`);
  L.push(`| KV (層単位で常駐) | ${fmtBytes(point.breakdown.kvBytes)} |`);
  L.push(`| scratch (ubatch ${point.config.ubatch}) | ${fmtBytes(point.breakdown.scratchBytes)} |`);
  L.push(`| 床 | ${fmtBytes(point.breakdown.floorBytes + point.breakdown.activationBytes)} |`);
  L.push(`| **ピーク RAM** | **${fmtBytes(point.breakdown.peakBytes)}** |`);
  L.push(
    `| **削減倍率** | **${point.breakdown.reduction.toFixed(1)} 倍** ` +
      `${point.meetsTarget ? '(目標達成)' : '(目標未達)'} |`
  );
  L.push(`| 出力の一致 | ${exactnessLabel(point.breakdown.exactness)} |`);
  L.push(`| 毎トークンの読み出し | ${fmtBytes(point.breakdown.bytesReadPerToken)} |`);
  L.push(
    `| 速度 | ${speed.tokensPerSecond.toFixed(2)} tok/s ` +
      `(**約 ${speed.slowdown.toFixed(0)} 倍の減速**) |`
  );
  L.push('');
  L.push(
    'この構成の要点は「**圧縮ではなくスケジューリングで減らす**」ことです。' +
      '重みも KV も 1 ビットも捨てず、同時に触る量だけを減らしています。' +
      'そのため出力は bit 単位で同一です。しかし速度は上表のとおり落ちます。'
  );
  L.push('');
  L.push(
    `なお bit 単位同一のまま ${target} 倍を保てるのは約 ` +
      `${maxContextForTarget(m, target, 1).toLocaleString()} トークンまでで、` +
      '262,144 トークンとの同時達成はできません。'
  );
  L.push('');

  /* ---- 8. この端末 ---- */
  L.push('## この端末');
  L.push('');
  L.push('| 項目 | 値 |');
  L.push('| --- | --- |');
  L.push(`| 搭載 RAM | ${fmtBytes(args.totalRamBytes)} |`);
  L.push(`| 空き RAM | ${fmtBytes(args.freeRamBytes)} |`);
  if (args.modelFileBytes && args.modelFileBytes > 0) {
    L.push(`| モデルファイル実測 | ${fmtBytes(args.modelFileBytes)} |`);
  }
  L.push(`| 現状のピーク RAM (見積) | ${fmtBytes(zero.baselineBytes)} |`);
  L.push(`| 代償なし最適化後 | ${fmtBytes(zero.optimizedBytes)} |`);
  const fitsFree = zero.optimizedBytes <= args.freeRamBytes * 0.8;
  L.push(`| 代償なしで収まるか | ${fitsFree ? 'はい' : 'いいえ (速度との交換が必要)'} |`);
  L.push('');
  if (!fitsFree) {
    L.push(
      '> この端末では、代償なしの最適化だけでは収まりません。' +
        '上の「選べる運転点」から、許容できる減速を選んでください。' +
        '`qwen38max.runtime.lowMemory` を `on` にすると層ストリーミングが有効になります。'
    );
    L.push('');
  }

  L.push('> 上記はすべて構造パラメータからの解析的な試算であり、実機ベンチマークではありません。');
  L.push('');
  L.push('## 参考文献');
  L.push('');
  L.push('- C. E. Shannon, "A Mathematical Theory of Communication" (1948) — 保存サイズの下限');
  L.push('- G. M. Amdahl (1967) — 固定部分が倍率上限を決める構造 (本稿では RAM に転用)');
  L.push('- T. Dao et al., "FlashAttention: Fast and Memory-Efficient Exact Attention with IO-Awareness", arXiv:2205.14135 — スコア行列のタイル化');
  L.push('- G. J. Chaitin et al. (1981) — 生存区間によるレジスタ割り当て (「同時性を削る」発想の原型)');
  L.push('');
  return L.join('\n');
}
