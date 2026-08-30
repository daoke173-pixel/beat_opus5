/**
 * 入力が大きすぎて失敗したときに、**必ず前進させる**ための防壁。
 *
 * ── なぜ必要か ────────────────────────────────────────────────
 *
 * これまでの経路には、作業が永久に停止する穴があった。
 *
 *   1. 履歴が窓を超える → サーバーが HTTP 400 を返す
 *   2. `streamOnce` が**同じ messages** で 3 回リトライ → 3 回とも同じ 400
 *   3. `agent` が catch して履歴に「[自動復帰] 続行してください」を**追加**
 *   4. 履歴がさらに増える → また 400 → 以降永久に前進しない
 *
 * 3 が致命的である。入力過大が原因のときに履歴を増やす復帰は、
 * 原因を悪化させる。リトライも復帰も、状態が変わらなければ無意味であり、
 * 状態が悪化するなら有害である。
 *
 * ── 設計の原則 ──────────────────────────────────────────────
 *
 * この module は「縮める」ことだけを行う純関数群である。
 * 最も重要な性質は **全域性 (totality)** である。すなわち:
 *
 *   どんな入力に対しても、必ず「予算内に収まるメッセージ列」を返す。
 *
 * 「収まらないので諦める」「例外を投げる」という分岐を持たない。
 * 分岐を持つと、その分岐が停止点になるからである。
 * 最悪の場合でも、system を切り詰めた 1 通だけを返して前進させる。
 *
 * 情報を捨てることになるが、**停止するより捨てるほうが良い**。
 * 停止は 0 の前進であり、捨てた前進は 0 より大きい。
 */

import type { ChatMessage } from '../core/types';
import { estimateTokens } from '../core/util';

/* -------------------------------------------------------------------------- */
/*                              失敗の分類                                     */
/* -------------------------------------------------------------------------- */

/**
 * 失敗の種類。
 *
 * `overflow` と `transient` を区別することが、この module の存在理由である。
 * 両者を混同すると:
 *   - overflow を transient として扱う → 同じ入力で無限リトライ (今回のバグ)
 *   - transient を overflow として扱う → 無用に履歴を捨てる
 */
export type FailureKind = 'overflow' | 'transient' | 'unknown';

/**
 * 入力過大を示す表現。
 *
 * llama.cpp / Ollama / OpenAI 互換サーバーで文言が違うため、
 * 実際に返ってくる形を幅広く拾う。
 * 大文字小文字は正規化してから判定する。
 */
const OVERFLOW_PATTERNS: RegExp[] = [
  // OpenAI 互換
  /context[_\s-]*length[_\s-]*exceeded/,
  /maximum context length/,
  /reduce the length/,
  /too many tokens/,
  /string too long/,
  // llama.cpp
  /exceeds? the (available |)context size/,
  /n_tokens?\s*[>=]+\s*n_ctx/,
  /prompt is too long/,
  /input is too large/,
  /context (window |)(is )?(full|exceeded)/,
  /kv cache is full/,
  /not enough space in the context/,
  // Ollama
  /request(ed)? (too large|entity too large)/,
  /payload too large/,
  // HTTP ステータス由来 (413 = Payload Too Large)
  /\b413\b/,
  // 汎用
  /too (long|large)/,
  /長すぎ/,
  /大きすぎ/
];

/**
 * 一時的な失敗を示す表現。こちらは同じ入力でのリトライに意味がある。
 */
const TRANSIENT_PATTERNS: RegExp[] = [
  /econnrefused/,
  /econnreset/,
  /enotfound/,
  /etimedout/,
  /socket hang up/,
  /fetch failed/,
  /network/,
  /timeout/,
  /\b50[0234]\b/, // 500 502 503 504
  /\b429\b/, // rate limit
  /temporarily unavailable/,
  /loading model/,
  /server is starting/
];

/**
 * エラーメッセージから失敗の種類を判定する。
 *
 * 判定できないときは `unknown` を返し、呼び出し側は
 * 「まずリトライし、それでも駄目なら縮める」という**両方**を試す。
 * ここで `transient` と決めつけると、未知の overflow 文言で無限ループする。
 */
/**
 * 任意の値を安全に文字列へ変換する。
 *
 * `String(err)` は使えない。`toString` が例外を投げるオブジェクトや、
 * `Symbol` を渡すと **変換自体が例外になる**。
 * 復帰処理の入口で例外が出ると、それがそのまま停止点になるため、
 * ここは絶対に投げてはいけない。
 */
export function errorText(err: unknown): string {
  if (err === null || err === undefined) {
    return '';
  }
  if (err instanceof Error) {
    try {
      return err.message ?? '';
    } catch {
      return 'Error';
    }
  }
  if (typeof err === 'string') {
    return err;
  }
  if (typeof err === 'symbol') {
    // String(symbol) は TypeError にならないが、テンプレート結合では投げる。
    // description だけを使えば安全。
    return err.description ?? 'Symbol';
  }
  // オブジェクトの message を優先し、無ければ JSON、最後に toString。
  // いずれも失敗しうるので個別に囲う。
  if (typeof err === 'object') {
    const m = (err as { message?: unknown }).message;
    if (typeof m === 'string') {
      return m;
    }
    try {
      return JSON.stringify(err) ?? '';
    } catch {
      /* 循環参照など。次へ */
    }
  }
  try {
    return String(err);
  } catch {
    return '(文字列化できない失敗)';
  }
}

export function classifyFailure(err: unknown): FailureKind {
  const msg = errorText(err).toLowerCase();
  // overflow を先に見る。overflow のメッセージが 500 番台と一緒に来ることが
  // あり、その場合は「縮める」ほうが正しい対処になる。
  for (const re of OVERFLOW_PATTERNS) {
    if (re.test(msg)) {
      return 'overflow';
    }
  }
  for (const re of TRANSIENT_PATTERNS) {
    if (re.test(msg)) {
      return 'transient';
    }
  }
  return 'unknown';
}

/** 同じ入力でのリトライに意味があるか。 */
export function isRetryableAsIs(kind: FailureKind): boolean {
  // overflow は状態を変えない限り何度やっても同じ。
  // unknown はリトライを許すが、呼び出し側が回数を制限し、
  // 尽きたら必ず縮める側へ回す。
  return kind !== 'overflow';
}

/* -------------------------------------------------------------------------- */
/*                        メッセージ列の緊急縮小                                */
/* -------------------------------------------------------------------------- */

export interface ShrinkOptions {
  /** 収めるべきトークン数の上限 */
  maxTokens: number;
  /** 1 メッセージあたりの文字数上限 (0 で無制限) */
  maxMessageChars?: number;
  /** 何回目の縮小か (回を追うごとに強く削る) */
  attempt?: number;
}

export interface ShrinkResult {
  messages: ChatMessage[];
  /** 実際に縮んだか */
  changed: boolean;
  /** 縮小後の推定トークン数 */
  tokens: number;
  /** 何をしたかの説明 (ログとユーザー通知用) */
  note: string;
  /** 捨てたメッセージ数 */
  dropped: number;
}

/** メッセージ 1 通の推定トークン数 (ロールや区切りの分を少し足す) */
function msgTokens(m: ChatMessage): number {
  let n = estimateTokens(m.content) + 4;
  if (m.toolCalls) {
    for (const tc of m.toolCalls) {
      n += estimateTokens(tc.name ?? '') + estimateTokens(tc.arguments ?? '') + 8;
    }
  }
  return n;
}

/** メッセージ列全体の推定トークン数 */
export function totalTokens(messages: ChatMessage[]): number {
  let n = 0;
  for (const m of messages) {
    n += msgTokens(m);
  }
  return n;
}

/**
 * 文字列を末尾に印をつけて切る。
 *
 * 前半と後半の両方を残す。会話の途中を捨てるとき、
 * 冒頭 (何をしていたか) と末尾 (どこまで進んだか) の両方が
 * 作業の続行に必要になるためである。
 */
function squeeze(text: string, max: number): string {
  if (max <= 0) {
    return '';
  }
  if (text.length <= max) {
    return text;
  }
  const mark = '\n…(中略)…\n';
  if (max <= mark.length + 2) {
    return text.slice(0, max);
  }
  const room = max - mark.length;
  const head = Math.ceil(room * 0.6);
  const tail = room - head;
  return text.slice(0, head) + mark + (tail > 0 ? text.slice(text.length - tail) : '');
}

/**
 * トークン予算を文字数の予算に変換する。
 *
 * `estimateTokens` は ASCII を 1/4、それ以外 (日本語など) を **1/1.4** で数える。
 * つまり最悪の場合、1 文字が 0.714 トークンになる。
 * ここで「1 トークン = 3 文字」のような楽観的な換算を使うと、
 * 日本語の履歴では**予算の 2 倍**を返してしまい、
 * 「縮めたと言っているのに収まっていない」= 新しい停止点になる。
 * よって最悪値で換算する。
 */
function charBudget(tokens: number): number {
  return Math.max(1, Math.floor(tokens * 1.4));
}

/**
 * **実測して**予算内に収まるまで切り詰める。
 *
 * 換算式を信じるのではなく `estimateTokens` で測り直す。
 * 換算の誤差 (文字種の混在・ツール引数の重み付け等) が
 * 「収まったはず」の取りこぼしになるのを防ぐ。
 */
function squeezeToTokens(text: string, maxTokens: number): string {
  if (maxTokens <= 0) {
    return '';
  }
  let out = text;
  if (estimateTokens(out) <= maxTokens) {
    return out;
  }
  // 上限文字数を段階的に下げる。log 的に収束するので数回で終わる。
  let cap = charBudget(maxTokens);
  for (let i = 0; i < 24 && cap >= 1; i++) {
    out = squeeze(text, cap);
    if (estimateTokens(out) <= maxTokens) {
      return out;
    }
    cap = Math.floor(cap * 0.7);
  }
  // それでも収まらない場合は、先頭から機械的に切る。必ず収まる。
  return text.slice(0, Math.max(1, Math.floor(maxTokens)));
}

/**
 * `tool` の孤立を解消する。
 *
 * `assistant(tool_calls)` を捨てて `tool` だけ残すと、
 * サーバーは**別の理由で** 400 を返す。
 * それは「縮めたのに直らない」という新しい停止点になるため、
 * 縮小のたびに必ず整合性を回復させる。
 */
export function repairToolPairing(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  // 直前の assistant が要求した tool_call_id の集合
  let pending = new Set<string>();
  for (const m of messages) {
    if (m.role === 'assistant') {
      pending = new Set((m.toolCalls ?? []).map((tc) => tc.id).filter((x): x is string => !!x));
      out.push(m);
      continue;
    }
    if (m.role === 'tool') {
      // 対応する assistant が無い tool は捨てる
      if (m.toolCallId && pending.has(m.toolCallId)) {
        out.push(m);
        pending.delete(m.toolCallId);
      }
      continue;
    }
    // user / system が来たら tool 応答の受付は終了
    pending = new Set();
    out.push(m);
  }

  // 応答が返らなかった tool_calls を持つ assistant は、
  // tool_calls を落として通常の発言に変える。
  // (未応答の tool_calls が残っていると、これも 400 の原因になる)
  const answered = new Set(out.filter((m) => m.role === 'tool').map((m) => m.toolCallId));
  return out.map((m) => {
    if (m.role !== 'assistant' || !m.toolCalls || m.toolCalls.length === 0) {
      return m;
    }
    const kept = m.toolCalls.filter((tc) => tc.id && answered.has(tc.id));
    if (kept.length === m.toolCalls.length) {
      return m;
    }
    const rest = { ...m, toolCalls: kept.length > 0 ? kept : undefined };
    if (kept.length === 0 && !rest.content.trim()) {
      // 中身が空になるとサーバーが嫌がるので、何をしていたかを残す
      rest.content = '(ツール呼び出しは中断されました)';
    }
    return rest;
  });
}

/**
 * 予算に収まるまでメッセージ列を縮める。
 *
 * **この関数は必ず予算内の結果を返す。** 失敗の戻り値を持たない。
 * 段階を追って強く削り、最後は 1 通だけにする。
 *
 * 段階:
 *   1. 長い個別メッセージを切り詰める (情報の密度が低い順)
 *   2. 古い会話を捨てる (system / pinned は残す)
 *   3. system / pinned 自体も切り詰める
 *   4. それでも収まらなければ、最小の 1 通に潰す
 */
export function shrinkToFit(messages: ChatMessage[], opts: ShrinkOptions): ShrinkResult {
  const budget = Math.max(256, Math.floor(opts.maxTokens));
  const attempt = Math.max(0, opts.attempt ?? 0);
  const before = totalTokens(messages);
  const beforeCount = messages.length;

  // 1 通あたりの文字数上限は**トークン予算とは別の制約**である。
  // OpenAI 互換サーバーは 1 通が長すぎると `string too long` を返し、
  // Ollama は 413 を返す。トークン数に余裕があっても起こるため、
  // 「予算内だから何もしない」で通してはいけない (取りこぼすと停止する)。
  const charCap = opts.maxMessageChars ?? 0;
  const overLongCap = charCap > 0 && messages.some((m) => m.content.length > charCap);

  if (before <= budget && beforeCount > 0 && !overLongCap) {
    return {
      messages,
      changed: false,
      tokens: before,
      note: '縮小は不要でした。',
      dropped: 0
    };
  }

  const actions: string[] = [];
  let work = repairToolPairing(messages);

  /* ---- 段階 1: 長すぎる個別メッセージを切り詰める ---- */
  // 回を追うごとに厳しくする。1 回目で足りなければ 2 回目はより強く削る。
  const perMsgTokens =
    Math.max(16, Math.floor(budget / Math.max(4, work.length)) >> Math.min(attempt, 8));
  let squeezed = 0;
  work = work.map((m) => {
    // system と pinned はこの段階では触らない (段階 3 で扱う)
    if (m.role === 'system' || m.pinned) {
      return m;
    }
    if (msgTokens(m) <= perMsgTokens) {
      return m;
    }
    squeezed++;
    return { ...m, content: squeezeToTokens(m.content, perMsgTokens) };
  });
  if (squeezed > 0) {
    actions.push(`長い${squeezed}件を切り詰め`);
  }

  /* ---- 段階 2: 古い会話を捨てる ---- */
  let dropped = 0;
  if (totalTokens(work) > budget) {
    const head = work.filter((m) => m.role === 'system' || m.pinned);
    const body = work.filter((m) => !(m.role === 'system' || m.pinned));
    const headTokens = totalTokens(head);

    // 後ろ (新しい方) から入るだけ入れる。
    // 新しい発言のほうが「いまどこまで進んだか」を持っているため。
    const keep: ChatMessage[] = [];
    let used = headTokens;
    for (let i = body.length - 1; i >= 0; i--) {
      const t = msgTokens(body[i]);
      if (used + t > budget) {
        dropped = i + 1;
        break;
      }
      keep.unshift(body[i]);
      used += t;
    }
    work = repairToolPairing([...head, ...keep]);
    if (dropped > 0) {
      actions.push(`古い${dropped}件を要約なしで退避`);
    }
  }

  /* ---- 段階 3: system / pinned も切り詰める ---- */
  if (totalTokens(work) > budget) {
    // ここに来るのは system 自体が大きすぎる場合。
    // system を無条件に守ると永久に収まらないため、守るのをやめる。
    // ただし冒頭 (役割の定義) は最優先で残す。
    const nonHead = totalTokens(work.filter((m) => !(m.role === 'system' || m.pinned)));
    const heads = work.filter((m) => m.role === 'system' || m.pinned);
    // 本文が既に予算を食い切っている場合でも、固定指示に最低枠を与える。
    // 0 にすると役割定義が消えて、モデルが何をすべきか分からなくなる。
    const headBudget = Math.max(64, budget - nonHead);
    const perHeadTokens = Math.max(32, Math.floor(headBudget / Math.max(1, heads.length)));
    work = work.map((m) =>
      m.role === 'system' || m.pinned
        ? { ...m, content: squeezeToTokens(m.content, perHeadTokens) }
        : m
    );
    actions.push('固定指示も切り詰め');
  }

  /* ---- 段階 4: 最後の砦 — 必ず収める ---- */
  if (totalTokens(work) > budget || work.length === 0) {
    // ここは「どうしても収まらない」場合。諦めずに 1 通へ潰す。
    // 停止するより、情報を失っても前進するほうが良い。
    const sys = work.find((m) => m.role === 'system');
    const last = [...work].reverse().find((m) => m.role !== 'system');
    // msgTokens は 1 通あたり +4 の固定費を足すので、2 通ぶん差し引く。
    const usable = Math.max(8, budget - 12);
    const parts: ChatMessage[] = [];
    if (sys) {
      parts.push({
        ...sys,
        pinned: undefined,
        content: squeezeToTokens(sys.content, Math.floor(usable * 0.4))
      });
    }
    parts.push({
      role: 'user',
      content: squeezeToTokens(
        (last?.content ?? '').trim() ||
          '前の文脈は大きすぎたため復元できませんでした。いまできる次の一手を実行してください。',
        Math.floor(usable * (sys ? 0.6 : 1))
      )
    });
    work = parts;
    actions.push('最小構成へ再構築');
  }

  /* ---- 1 メッセージあたりの文字数上限を守る ---- */
  if (charCap > 0) {
    let capped = 0;
    work = work.map((m) => {
      if (m.content.length <= charCap) {
        return m;
      }
      capped++;
      return { ...m, content: squeeze(m.content, charCap) };
    });
    if (capped > 0) {
      actions.push(`1通あたり${charCap.toLocaleString()}文字を超える${capped}件を切り詰め`);
    }
  }

  /* ---- 最終保証: 予算内に収まったことを**測って**確認する ---- */
  // ここまでの各段階は換算誤差を含みうる。約束 (totality) を守るため、
  // 実測して超えていたら最後の 1 通まで機械的に削る。
  // 「収まったはず」で返して呼び出し元が失敗するのが最悪の結果である。
  let safety = 0;
  while (totalTokens(work) > budget && safety++ < 32) {
    if (work.length > 1) {
      // 一番古い非 system を落とす。無ければ末尾以外を落とす。
      const idx = work.findIndex((m) => m.role !== 'system');
      work.splice(idx >= 0 && work.length > 1 ? idx : 0, 1);
      work = repairToolPairing(work);
      if (work.length === 0) {
        work = [{ role: 'user', content: '文脈を復元できませんでした。次の一手を実行してください。' }];
      }
      continue;
    }
    // 1 通しか無い。中身を半分に削る。log 的に収束する。
    const only = work[0];
    const half = Math.max(1, Math.floor(estimateTokens(only.content) / 2));
    work = [{ ...only, content: squeezeToTokens(only.content, half) }];
  }

  const after = totalTokens(work);
  return {
    messages: work,
    changed: true,
    tokens: after,
    note:
      `入力が大きすぎたため縮小しました (${before.toLocaleString()} → ` +
      `${after.toLocaleString()} トークン): ${actions.join(' / ')}。` +
      '作業は継続します。',
    dropped
  };
}

/* -------------------------------------------------------------------------- */
/*                            前進の保証                                       */
/* -------------------------------------------------------------------------- */

/**
 * 「前進しているか」を監視する器。
 *
 * 同じ状態で失敗を繰り返していないかを検出する。
 * リトライは状態が変わってこそ意味があり、
 * 変わらないまま繰り返すのは停止と同じである。
 */
export class ProgressGuard {
  private lastSignature = '';
  private sameCount = 0;
  private shrinkAttempts = 0;

  constructor(
    /** 同じ状態を何回まで許すか */
    private readonly maxSame = 2,
    /** 縮小を何回まで行うか */
    private readonly maxShrinks = 8
  ) {}

  /**
   * いまの状態を登録し、「前進していない」なら true を返す。
   *
   * 署名にはメッセージ数と総トークン数を使う。
   * 内容全体のハッシュを取らないのは、
   * 巨大な履歴で毎回走らせると、それ自体が遅延の原因になるため。
   */
  public stalled(messages: ChatMessage[]): boolean {
    const sig = `${messages.length}:${totalTokens(messages)}`;
    if (sig === this.lastSignature) {
      this.sameCount++;
      return this.sameCount >= this.maxSame;
    }
    this.lastSignature = sig;
    this.sameCount = 0;
    return false;
  }

  /** まだ縮小を試せるか */
  public canShrink(): boolean {
    return this.shrinkAttempts < this.maxShrinks;
  }

  /** 縮小を 1 回消費し、その回数を返す */
  public nextShrinkAttempt(): number {
    return this.shrinkAttempts++;
  }

  public reset(): void {
    this.lastSignature = '';
    this.sameCount = 0;
    this.shrinkAttempts = 0;
  }
}

/**
 * 失敗から復帰するときに履歴へ足す 1 通を作る。
 *
 * **入力過大が原因のときは、何も足さない (undefined を返す)。**
 * これが今回の停止バグの本質だった。原因が「大きすぎる」ことなのに
 * 復帰メッセージを足すと、原因を悪化させて永久に前進しなくなる。
 */
export function recoveryMessage(kind: FailureKind, detail: string): ChatMessage | undefined {
  if (kind === 'overflow') {
    // 足さない。縮小だけを行って、そのまま再試行させる。
    return undefined;
  }
  return {
    role: 'user',
    content:
      '[自動復帰] 直前の推論が中断されました。同じ作業を続行してください。' +
      `完了しているところまでを踏まえ、次の一手を実行してください。(原因: ${squeeze(detail, 200)})`
  };
}
