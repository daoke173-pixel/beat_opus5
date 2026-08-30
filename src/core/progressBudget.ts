/**
 * 前進予算 (ProgressBudget) — 「停止する要因」を潰すための土台。
 *
 * ## なぜ固定の反復上限が停止要因なのか
 *
 * 従来は `for (let iter = 0; iter < maxIterations; iter++)` のように
 * **固定回数**でループを打ち切っていた。この形は次の性質を持つ。
 *
 *   - 作業が順調に前進していても、回数を使い切った瞬間に止まる
 *   - 止まる理由は「やることが無くなった」ではなく「回数が尽きた」
 *
 * つまり固定上限は *成果と無関係に* 作業を殺す。これが要件
 * 「作業が停止しない」に対する最大の違反であり、実際に
 * chat では 16 回、swarm エージェントでは 12 回で黙って終わっていた。
 *
 * ## 置き換えの考え方
 *
 * 上限を消すのではなく、**上限の意味を変える**。
 *
 *   予算は「無進捗で連続して回せる回数」である。
 *   検証可能な前進が 1 件あるたびに予算は回復する。
 *
 * これにより
 *
 *   - 前進し続けている限り予算は尽きない → **作業は止まらない**
 *   - 前進が完全に止まったときだけ、有限回で必ず抜ける → **暴走しない**
 *
 * 停止条件が「回数」から「前進の不在」へ移る。これが要点である。
 *
 * ## 有限性の証明 (無進捗の場合)
 *
 * `recordProgress()` が呼ばれない限り `left` は毎回 1 ずつ単調減少し、
 * 回復経路が存在しない。したがって高々 `base` 回で `tryConsume()` は
 * false を返す。よって「無進捗のループ」は必ず有限回で終わる。
 *
 * ## 回数だけでは足りない — 時間の砦 (stallMs)
 *
 * **これは実際に起こした事故の再発防止である。**
 *
 * 「有限回で終わる」は「有限*時間*で終わる」を意味しない。
 * 1 反復のコストは一定ではないからである。サーバーが落ちている場合、
 * 1 反復が内部再試行で 36 秒かかった。さらに失敗からの復帰を
 * `refund()` で無料にしていたため反復は 280 回まで伸び、
 * 合計 2.8 時間「画面上は何も起きない」状態になった。
 * 利用者から見ればこれは *完全な停止* である。
 *
 * 回数は進捗の代理指標にすぎない。利用者が体感するのは時間である。
 * よって「前進が無いまま経過してよい**時間**」も併せて上限にする。
 *
 *   - 前進があれば時計はリセットされる → 前進中は時間で切られない
 *   - 前進が無いまま stallMs を超えたら打ち切って報告する
 *
 * `refund()` は回数を戻すが**時計は戻さない**。これが要点である。
 * 戻してしまうと、遅い失敗を無限に繰り返す経路が再び開く。
 *
 * ## 「無限に作業し続ける」との関係
 *
 * 前進が続く限りループは続く。これは事実上の無制限である。
 * ただし既定では `hardCap` という絶対上限を残す。理由は
 *
 *   - 真の無限ループは「機能」ではなく「バグ」であり、
 *     以前このリポジトリで実際に起きて作業を破壊した
 *   - 前進の判定自体にバグがあった場合、最後の砦が無いと暴走する
 *
 * `hardCap` は現実には到達しない値を既定とし、
 * **0 を指定すれば文字どおり無制限**にできる。
 * 「事実上無限」と「文字どおり無限」をユーザーが選べる形にした。
 */

/** 予算が尽きた理由。呼び出し元が「黙って止まらない」ために使う。 */
export type BudgetStopReason =
  /** まだ回せる */
  | 'ok'
  /** 前進が無いまま予算を使い切った */
  | 'no_progress'
  /** 前進が無いまま時間上限を超えた (遅い失敗の繰り返し) */
  | 'stalled_time'
  /** 絶対上限に到達した */
  | 'hard_cap';

export interface ProgressBudgetConfig {
  /** 無進捗で連続して回せる回数 */
  base: number;
  /** 検証可能な前進 1 件で回復する量 */
  refill: number;
  /** 予算の上限 (貯め込みすぎて暴走判定が鈍るのを防ぐ) */
  cap: number;
  /** 総反復の絶対上限。0 以下なら無制限 */
  hardCap: number;
  /**
   * 前進が無いまま経過してよいミリ秒。0 以下なら無制限。
   *
   * 回数の上限だけでは「1 反復が非常に遅い」場合に無防備になる。
   * 前進があるたびにリセットされるので、作業が進んでいる限り効かない。
   */
  stallMs: number;
}

export interface ProgressBudgetStats {
  /** 残り予算 */
  left: number;
  /** これまでに消費した総回数 */
  used: number;
  /** 記録された前進の件数 */
  progress: number;
  /** 前進が無いまま連続で回した回数 */
  sinceProgress: number;
  /** 前進が無いまま経過したミリ秒 */
  stalledMs: number;
  reason: BudgetStopReason;
}

export const DEFAULT_PROGRESS_BUDGET: ProgressBudgetConfig = {
  base: 24,
  refill: 8,
  cap: 64,
  // 1 反復 = 1 回のモデル呼び出し。10 万回は現実には到達しない。
  // それでも 0 (無制限) を既定にしないのは、前進判定のバグで
  // 暴走したときに最後の砦が必要だからである。
  hardCap: 100000,
  // 前進ゼロで 3 分沈黙したら報告する。前進があれば時計は戻るので
  // 正常な長時間作業を邪魔しない。「無反応 3 分」は利用者から見て
  // 停止と区別できないので、ここで必ず状況を伝える。
  stallMs: 180000
};

function posInt(v: unknown, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    return fallback;
  }
  const n = Math.floor(v);
  return n > 0 ? n : fallback;
}

/**
 * 前進で回復する予算。
 *
 * 使い方:
 * ```ts
 * const b = new ProgressBudget();
 * while (b.tryConsume()) {
 *   const r = await step();
 *   if (r.didSomethingVerifiable) b.recordProgress();
 *   if (r.wasJustAContinuation) b.refund();  // 同じ 1 手の続きは消費しない
 * }
 * if (b.stopReason() !== 'ok') escalate(b.describe());  // 黙って止まらない
 * ```
 */
export class ProgressBudget {
  private readonly cfg: ProgressBudgetConfig;
  private left: number;
  private used = 0;
  private progress = 0;
  private sinceProgress = 0;
  private reason: BudgetStopReason = 'ok';
  /** 最後に前進した時刻。前進が無いままの経過時間を測るための起点。 */
  private lastProgressAt = Date.now();

  constructor(config: Partial<ProgressBudgetConfig> = {}) {
    const base = posInt(config.base, DEFAULT_PROGRESS_BUDGET.base);
    const refill = posInt(config.refill, DEFAULT_PROGRESS_BUDGET.refill);
    // cap は base 未満にできない。base 未満にすると初期予算がその場で
    // 削られ、「設定を上げたのに動く回数が減る」という直感に反する挙動になる。
    const cap = Math.max(base, posInt(config.cap, DEFAULT_PROGRESS_BUDGET.cap));
    // hardCap だけは 0 を許す (= 無制限)。負値も無制限として扱う。
    const rawHard = config.hardCap;
    const hardCap =
      typeof rawHard === 'number' && Number.isFinite(rawHard)
        ? Math.max(0, Math.floor(rawHard))
        : DEFAULT_PROGRESS_BUDGET.hardCap;

    // stallMs も 0 を許す (= 時間では打ち切らない)。負値も無制限扱い。
    const rawStall = config.stallMs;
    const stallMs =
      typeof rawStall === 'number' && Number.isFinite(rawStall)
        ? Math.max(0, Math.floor(rawStall))
        : DEFAULT_PROGRESS_BUDGET.stallMs;

    this.cfg = { base, refill, cap, hardCap, stallMs };
    this.left = base;
  }

  /** 前進が無いまま経過したミリ秒 */
  public stalledMs(): number {
    return Date.now() - this.lastProgressAt;
  }

  /** 絶対上限が無いか (= 文字どおり無制限で回る設定か) */
  public get unlimited(): boolean {
    return this.cfg.hardCap <= 0;
  }

  /**
   * 予算を 1 消費する。回してよければ true。
   * false を返したときは必ず `stopReason()` が 'ok' 以外になる。
   */
  public tryConsume(): boolean {
    if (!this.unlimited && this.used >= this.cfg.hardCap) {
      this.reason = 'hard_cap';
      return false;
    }
    // **時間の砦。** 回数が残っていても、前進が無いまま長時間
    // 沈黙しているなら打ち切って報告する。1 反復のコストは一定でなく、
    // 遅い失敗を繰り返すと「回数は有限だが体感は無限」になるためである。
    if (this.cfg.stallMs > 0 && this.stalledMs() >= this.cfg.stallMs) {
      this.reason = 'stalled_time';
      return false;
    }
    if (this.left <= 0) {
      this.reason = 'no_progress';
      return false;
    }
    this.left--;
    this.used++;
    this.sinceProgress++;
    return true;
  }

  /**
   * 消費を取り消す。
   *
   * 「同じ 1 手の続き」(出力上限による継続、失敗からの復帰) は
   * 作業の前進ではないが、後退でもない。ここを消費させると
   * 「長い出力を書いただけで作業枠が尽きる」という停止要因になる。
   * ただし取り消しは無制限にはできないので、呼び出し元が
   * 専用の有限予算 (継続予算・復帰予算) と組み合わせて使う。
   */
  public refund(): void {
    this.left = Math.min(this.cfg.cap, this.left + 1);
    if (this.sinceProgress > 0) {
      this.sinceProgress--;
    }
    // **時計は戻さない。**
    // ここで lastProgressAt を更新すると、遅い失敗を延々と繰り返す経路が
    // 開いてしまう (実際にそれで 2.8 時間の無反応を起こした)。
    // refund は「回数を無料にする」だけであり、「時間を無料にする」ものではない。
  }

  /**
   * 検証可能な前進を記録し、予算を回復する。
   *
   * **何を前進と認めるかが設計の核心である。**
   * 「文字を出力した」は前進に数えない。永久に出力上限で切れ続ける
   * モデルは文字を出し続けるので、これを前進に数えると暴走が
   * 前進と区別できなくなる。副作用のある成功したツール実行、
   * タスク完了など、外から検証できる事象だけを前進とする。
   */
  public recordProgress(count = 1): void {
    const n = posInt(count, 1);
    this.progress += n;
    this.sinceProgress = 0;
    this.left = Math.min(this.cfg.cap, this.left + this.cfg.refill * n);
    // 前進したので沈黙時間の時計を戻す。これがあるので、
    // 前進し続ける長時間作業は時間上限で切られない。
    this.lastProgressAt = Date.now();
  }

  /** 予算を初期状態へ戻す (新しい指示を受け取ったときなど) */
  public renew(): void {
    this.left = Math.max(this.left, this.cfg.base);
    this.reason = 'ok';
    this.sinceProgress = 0;
    this.lastProgressAt = Date.now();
  }

  public stopReason(): BudgetStopReason {
    return this.reason;
  }

  public stats(): ProgressBudgetStats {
    return {
      left: this.left,
      used: this.used,
      progress: this.progress,
      sinceProgress: this.sinceProgress,
      stalledMs: this.stalledMs(),
      reason: this.reason
    };
  }

  /** 何が起きたかを人間が読める 1 行にする (黙って止まらないため) */
  public describe(): string {
    if (this.reason === 'hard_cap') {
      return (
        `絶対上限 ${this.cfg.hardCap.toLocaleString()} 反復に到達しました ` +
        `(前進 ${this.progress} 件)。設定 neverStop.hardCapIterations を 0 にすると無制限になります。`
      );
    }
    if (this.reason === 'stalled_time') {
      const sec = Math.round(this.stalledMs() / 1000);
      return (
        `前進が無いまま ${sec} 秒経過したため、いったん報告します ` +
        `(総反復 ${this.used} 回 / 前進 ${this.progress} 件)。` +
        `推論サーバーが応答していない可能性があります。`
      );
    }
    if (this.reason === 'no_progress') {
      return (
        `${this.cfg.base} 回連続で検証可能な前進が無かったため、いったん報告します ` +
        `(総反復 ${this.used} 回 / 前進 ${this.progress} 件)`
      );
    }
    return `反復 ${this.used} 回 / 前進 ${this.progress} 件`;
  }
}

/**
 * 有限回だけ許す単純な予算 (継続予算・復帰予算・再試行予算)。
 *
 * `ProgressBudget` と分けてあるのは、こちらは
 * 「前進では回復しない」性質を持つためである。
 * 出力上限による継続は何回続いても作業を前へ進めないので、
 * 前進で回復させると永久に回り続けてしまう。
 */
export class Allowance {
  private used = 0;
  constructor(private readonly limit: number) {}

  /** 1 回使う。使えたら true */
  public take(): boolean {
    if (this.limit > 0 && this.used >= this.limit) {
      return false;
    }
    this.used++;
    return true;
  }

  public get spent(): number {
    return this.used;
  }

  public get remaining(): number {
    return this.limit <= 0 ? Number.POSITIVE_INFINITY : Math.max(0, this.limit - this.used);
  }

  public get exhausted(): boolean {
    return this.limit > 0 && this.used >= this.limit;
  }

  public reset(): void {
    this.used = 0;
  }
}
