import { log } from '../core/logger';
import { getSettings } from '../core/config';
import { estimateTokens, newId, truncate } from '../core/util';
import type {
  ChatMessage,
  CompactionRecord,
  CompactionResult
} from '../core/types';
import type { QwenClient } from './qwenClient';
import { resolveContextSize } from '../runtime/modelContext';
import { bodyBudgetFor, fitSummary } from './summaryBudget';

/**
 * コンテキスト長が閾値 (既定 250,000 トークン) に達したら、
 * それ以前の会話履歴・作業内容をモデル自身に要約させて圧縮する。
 *
 * 設計上の要点:
 *  - **要約は Qwen3.8 自身が行う** (単なる切り詰めではない)。
 *    要約に失敗した場合のみ機械的圧縮にフォールバックし、絶対に処理を止めない。
 *  - **tool メッセージの整合性を守る**。OpenAI 互換 API では
 *    `assistant(tool_calls)` と対応する `tool` メッセージが揃っていないと
 *    400 になるため、境界をペア単位で調整する。
 *  - **要約は累積する**。前回の要約を「これまでの要約」として引き継ぐので、
 *    何度圧縮されても最初の目的が失われない。
 *  - **pinned メッセージは絶対に消さない**。
 */

/** モデルに渡す要約指示。抜けやすい情報を明示的に列挙する。 */
const SUMMARY_SYSTEM = `あなたは長時間の開発セッションを引き継ぐための記録係です。
これまでの会話と作業ログを、後続の作業者が**何も失わずに作業を続けられる**ように要約してください。

必ず以下の見出しで、日本語の Markdown で出力してください:

## 目的
ユーザーが最終的に達成したいこと。原文の表現・制約・禁止事項を省略せず残す。

## 決定事項
採用した方針・設計・技術選定と、その理由。却下した案とその理由も含める。

## 完了した作業
作成・変更したファイルのパスと、その内容の要点。実行したコマンドと結果。

## 現在の状態
ビルド・テストの成否、動作している機能、既知のバグや未解決のエラー(エラーメッセージ原文を含む)。

## 未完了のタスク
残っている作業を、着手できる粒度で列挙する。

## 重要な事実
API キー以外の設定値、URL、バージョン番号、ファイル名、関数名など、
記憶から失われると再調査が必要になる具体的な値。

制約:
- 推測で埋めず、ログにあった事実のみを書く。
- ファイルパス・コマンド・エラー文・数値は**逐語で**残す。
- 「〜について話し合った」のような内容のない要約は禁止。必ず結論を書く。
- 挨拶や相槌は捨てる。
- 出力は要約のみ。前置きや後書きを書かない。`;

export interface CompactorDeps {
  client: QwenClient;
  /** 圧縮が起きたことを UI へ通知する */
  onCompacted?: (record: CompactionRecord) => void;
  /** 進行中の通知 (「圧縮しています…」) */
  notify?: (text: string) => void;
}

export class ContextCompactor {
  private readonly history: CompactionRecord[] = [];
  /** scope ごとの圧縮回数 */
  private readonly rounds = new Map<string, number>();
  /** 同一 scope の圧縮を同時に走らせない */
  private readonly inflight = new Map<string, Promise<CompactionResult>>();

  constructor(private readonly deps: CompactorDeps) {}

  /** 記録の閲覧 (UI 用) */
  public records(): CompactionRecord[] {
    return [...this.history];
  }

  public lastRecord(scope?: string): CompactionRecord | undefined {
    for (let i = this.history.length - 1; i >= 0; i--) {
      if (!scope || this.history[i].scope === scope) {
        return this.history[i];
      }
    }
    return undefined;
  }

  /** メッセージ列の推定トークン数 (ツール定義などは含まない概算) */
  public static countTokens(messages: ChatMessage[]): number {
    let total = 0;
    for (const m of messages) {
      // role や区切りトークンの分を 1 件あたり 4 トークン上乗せする
      total += estimateTokens(m.content) + 4;
      if (m.toolCalls) {
        for (const c of m.toolCalls) {
          total += estimateTokens(c.name) + estimateTokens(c.arguments) + 8;
        }
      }
    }
    return total;
  }

  /**
   * 圧縮が必要かどうか。
   * 閾値は「設定値」と「モデルのコンテキスト窓から出力枠を引いた値」の
   * **小さい方**を採る。250,000 に設定していても窓が 32k なら 32k 側で先に発火する。
   */
  public thresholdTokens(): number {
    return this.thresholdInfo().effective;
  }

  /**
   * 閾値の内訳。設定した値がモデルの窓に収まらず引き下げられた場合、
   * その理由を UI や警告に出せるようにする。
   */
  public thresholdInfo(): {
    configured: number;
    /** 実際にランタイムへ渡しているコンテキスト長 */
    contextSize: number;
    windowLimit: number;
    effective: number;
    /** 選択中モデルのネイティブ窓により contextSize が絞られたか */
    clampedByModel: boolean;
    /** 設定値どおりに発火できるか */
    reachable: boolean;
  } {
    const s = getSettings();
    const configured = s.context.compactAtTokens;
    // 設定の contextSize をそのまま使ってはいけない。
    // 選択中モデルの窓の方が小さければ、実際に使えるのはそちらであり、
    // 閾値も同じ根拠で計算しないと「発火するはずが発火しない」ズレが出る。
    const { size: contextSize, clamped } = resolveContextSize(s.runtime);
    // 出力用の枠と、要約プロンプト自身の余白を確保する
    const windowLimit = contextSize - s.generation.maxTokens - 2000;
    const effective = Math.max(4000, Math.min(configured, windowLimit));
    return {
      configured,
      contextSize,
      windowLimit,
      effective,
      clampedByModel: clamped,
      reachable: effective >= configured
    };
  }

  /**
   * 設定した閾値に到達できない場合の説明文。到達できるなら undefined。
   * ユーザーが「250000 に設定したのに発火しない」と混乱しないための説明。
   */
  public unreachableReason(): string | undefined {
    const info = this.thresholdInfo();
    if (info.reachable) {
      return undefined;
    }
    const s = getSettings();
    // 窓が縮んだ原因が「設定」なのか「選択したモデル」なのかで
    // 取るべき対処が変わるため、書き分ける。
    const cause = info.clampedByModel
      ? `選択中のモデルが扱えるコンテキスト窓が ${info.contextSize.toLocaleString()} までのため` +
        ` (設定 qwen38max.runtime.contextSize = ${s.runtime.contextSize.toLocaleString()} は` +
        'モデルの上限を超えるため自動的に引き下げられています)'
      : `コンテキスト窓 (${info.contextSize.toLocaleString()}) が小さいため`;
    const remedy = info.clampedByModel
      ? `設定どおり ${info.configured.toLocaleString()} で発火させるには、` +
        `コンテキスト窓が ${(
          info.configured +
          s.generation.maxTokens +
          2000
        ).toLocaleString()} 以上あるモデル (例: Qwen3.8-27B) に切り替えてください。`
      : `設定どおり ${info.configured.toLocaleString()} で発火させるには、` +
        `qwen38max.runtime.contextSize を ${(
          info.configured +
          s.generation.maxTokens +
          2000
        ).toLocaleString()} 以上にしてください。`;
    return (
      `自動要約の閾値は ${info.configured.toLocaleString()} に設定されていますが、` +
      `実際には ${info.effective.toLocaleString()} トークンで発火します。` +
      `${cause}、` +
      `出力枠 (${s.generation.maxTokens.toLocaleString()}) と余白 2,000 を引いた` +
      `${info.windowLimit.toLocaleString()} を超えて履歴を蓄積できないためです。` +
      remedy
    );
  }

  public shouldCompact(messages: ChatMessage[]): boolean {
    if (!getSettings().context.autoCompact) {
      return false;
    }
    return ContextCompactor.countTokens(messages) >= this.thresholdTokens();
  }

  /**
   * 必要なら圧縮する。閾値未満なら `compacted: false` で即座に返る。
   * どんな失敗でも例外を投げず、必ず使用可能なメッセージ列を返す。
   */
  public async maybeCompact(
    messages: ChatMessage[],
    scope: string,
    signal?: AbortSignal,
    notify?: (text: string) => void
  ): Promise<CompactionResult> {
    if (!this.shouldCompact(messages)) {
      return { compacted: false, messages };
    }
    const pending = this.inflight.get(scope);
    if (pending) {
      return pending;
    }
    const task = this.compact(messages, scope, signal, notify).finally(() => {
      this.inflight.delete(scope);
    });
    this.inflight.set(scope, task);
    return task;
  }

  /** 閾値を無視して強制的に圧縮する (コマンド用) */
  public async compact(
    messages: ChatMessage[],
    scope: string,
    signal?: AbortSignal,
    notify?: (text: string) => void
  ): Promise<CompactionResult> {
    const s = getSettings();
    const tokensBefore = ContextCompactor.countTokens(messages);
    const round = (this.rounds.get(scope) ?? 0) + 1;

    const plan = splitForCompaction(messages, s.context.keepRecentMessages);
    if (plan.fold.length === 0) {
      log.debug('compact', `${scope}: 畳み込めるメッセージが無いためスキップ`);
      return { compacted: false, messages };
    }

    const tell = (text: string) => {
      if (!getSettings().context.notifyOnCompact) {
        return;
      }
      notify?.(text);
      this.deps.notify?.(text);
    };

    tell(
      `コンテキストが${tokensBefore.toLocaleString()}トークンに達したため、` +
        `これまでの${plan.fold.length}件を自動要約しています…`
    );

    // 要約の文字数上限は「設定値」「要約トークン枠」「畳み込む量の 1/4」の
    // **最小値**を採る。これが無いと、機械的圧縮のときに要約が元とほぼ同じ
    // 大きさになり、圧縮したのにトークンが減らないという事故が起きる。
    const foldedChars = plan.fold.reduce((n, m) => n + m.content.length, 0);
    // 送信先の入力文字数制限があるなら、生成の段階からその枠に合わせる。
    // あとで切るだけだと「書かせたのに捨てる」無駄と、
    // 節が途中で途切れた要約になるため。
    const messageLimit = s.context.maxMessageChars;
    const hardLimit = messageLimit > 0 ? bodyBudgetFor(messageLimit, 200) : Number.MAX_SAFE_INTEGER;
    const summaryBudget = Math.max(
      500,
      Math.min(
        s.context.maxSummaryChars,
        s.context.summaryMaxTokens * 4,
        Math.floor(foldedChars / 4),
        hardLimit
      )
    );

    let summary = '';
    let method: 'llm' | 'mechanical' = 'llm';
    try {
      summary = await this.summarize(plan, summaryBudget, signal);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('compact', `${scope}: LLM 要約に失敗 → 機械的圧縮 (${msg})`);
      summary = '';
    }
    if (!summary.trim()) {
      summary = mechanicalDigest(plan.fold, summaryBudget);
      method = 'mechanical';
    }

    const summaryMsg: ChatMessage = {
      role: 'user',
      content: buildSummaryMessage(summary, round, plan.fold.length, messageLimit),
      summaryOf: plan.fold.length,
      summaryRound: round
    };

    const next: ChatMessage[] = [
      ...plan.head,
      summaryMsg,
      ...plan.keep
    ];

    const tokensAfter = ContextCompactor.countTokens(next);
    this.rounds.set(scope, round);

    const record: CompactionRecord = {
      id: newId('cmp'),
      at: Date.now(),
      scope,
      tokensBefore,
      tokensAfter,
      messagesFolded: plan.fold.length,
      messagesAfter: next.length,
      round,
      method,
      summary
    };
    this.history.push(record);
    if (this.history.length > 200) {
      this.history.splice(0, this.history.length - 200);
    }

    const saved = Math.max(0, tokensBefore - tokensAfter);
    const pct = tokensBefore > 0 ? Math.round((saved / tokensBefore) * 100) : 0;
    log.info(
      'compact',
      `${scope}: 第${round}回圧縮 ${tokensBefore.toLocaleString()} → ` +
        `${tokensAfter.toLocaleString()} トークン (-${pct}%, ${plan.fold.length}件を要約, ${method})`
    );
    tell(
      `自動要約が完了しました: ${tokensBefore.toLocaleString()} → ` +
        `${tokensAfter.toLocaleString()} トークン (-${pct}%)。作業を継続します。`
    );
    this.deps.onCompacted?.(record);

    return { compacted: true, messages: next, record };
  }

  /** 畳み込む部分をモデルに要約させる */
  private async summarize(
    plan: CompactionPlan,
    summaryBudget: number,
    signal?: AbortSignal
  ): Promise<string> {
    const s = getSettings();
    const transcript = renderTranscript(plan.fold, s.context.maxTranscriptChars);
    const carry = plan.previousSummary
      ? `# 前回までの要約 (これも統合して 1 つの要約にすること)\n${plan.previousSummary}\n\n`
      : '';

    const res = await this.deps.client.complete(
      [
        { role: 'system', content: SUMMARY_SYSTEM },
        {
          role: 'user',
          content:
            carry +
            `# 今回要約する会話ログ (${plan.fold.length}件)\n` +
            transcript +
            '\n\n上記すべてを、指定の見出し構成で 1 つの要約にまとめてください。\n' +
            // 上限を先に伝える。伝えずに後で切ると節が途中で途切れるため。
            `**全体で ${summaryBudget.toLocaleString()} 文字以内**に収めてください。` +
            '字数が厳しい場合は「完了した作業」「決定事項」を短くし、' +
            '「目的」と「未完了のタスク」は削らないでください。'
        }
      ],
      {
        // 要約は事実の圧縮なので低温・浅い思考で十分かつ高速
        temperature: 0.3,
        topP: 0.9,
        thinking: false,
        reasoningEffort: 'low',
        maxTokens: s.context.summaryMaxTokens,
        // 要約自体が長さ切れで自動継続を始めると入れ子になるため無効化
        disableAutoContinue: true
      },
      undefined,
      signal
    );
    // 上限超過は末尾を切るのではなく、見出し単位で重要度の低い節から削る。
    // 末尾切りだと「未完了のタスク」「重要な事実」が最初に消えてしまう。
    return fitSummary(res.content.trim(), summaryBudget).text;
  }
}

/* --------------------------- 分割ロジック --------------------------- */

export interface CompactionPlan {
  /** 先頭に残すもの (system と pinned) */
  head: ChatMessage[];
  /** 要約に畳み込むもの */
  fold: ChatMessage[];
  /** そのまま残す直近のもの */
  keep: ChatMessage[];
  /** fold の中に含まれていた前回の要約 */
  previousSummary?: string;
}

/**
 * メッセージ列を head / fold / keep に分割する。
 *
 * - `system` と `pinned` は必ず head へ (順序を保つ)
 * - 末尾 `keepRecent` 件は keep へ
 * - keep の先頭が `tool` になると対応する `assistant(tool_calls)` を失って
 *   API エラーになるため、境界を前方へずらしてペアを保つ
 */
export function splitForCompaction(
  messages: ChatMessage[],
  keepRecent: number
): CompactionPlan {
  const head: ChatMessage[] = [];
  const body: ChatMessage[] = [];
  for (const m of messages) {
    if (m.role === 'system' || m.pinned) {
      head.push(m);
    } else {
      body.push(m);
    }
  }

  const keepCount = Math.max(0, Math.min(keepRecent, body.length));
  let boundary = body.length - keepCount;

  // 境界が tool メッセージ、または tool_calls を持つ assistant の直後に
  // 来ている場合は、ペアが壊れないよう前方へ下げる
  boundary = adjustBoundary(body, boundary);

  const fold = body.slice(0, boundary);
  const keep = body.slice(boundary);

  // fold 内の最後の要約を引き継ぎ対象として取り出す
  let previousSummary: string | undefined;
  for (let i = fold.length - 1; i >= 0; i--) {
    if (fold[i].summaryOf !== undefined) {
      previousSummary = fold[i].content;
      break;
    }
  }

  return { head, fold, keep, previousSummary };
}

/**
 * keep の先頭が孤立した `tool` にならないように境界を調整する。
 * `assistant(tool_calls)` とそれに続く `tool` 群は 1 かたまりとして扱う。
 */
function adjustBoundary(body: ChatMessage[], boundary: number): number {
  let b = Math.max(0, Math.min(boundary, body.length));
  // keep 側の先頭から tool を取り除く方向 (= 境界を前へ) に動かす
  while (b > 0 && body[b]?.role === 'tool') {
    b--;
  }
  // 直前が tool_calls 付き assistant なら、それも fold 側ではなく
  // keep 側に含めるため境界をさらに 1 つ前へ
  if (b > 0 && body[b - 1]?.role === 'assistant' && body[b - 1]?.toolCalls?.length) {
    b--;
  }
  // 逆に fold 側の末尾が tool_calls 付き assistant で終わると、
  // その応答 tool が keep 側に取り残されるので境界を後ろへ送る
  while (
    b > 0 &&
    body[b - 1]?.role === 'assistant' &&
    body[b - 1]?.toolCalls?.length &&
    body[b]?.role === 'tool'
  ) {
    b--;
  }
  return b;
}

/* --------------------------- 整形ヘルパ --------------------------- */

/** 畳み込むメッセージ列を、モデルに読ませる転写テキストにする */
export function renderTranscript(messages: ChatMessage[], maxChars: number): string {
  const label: Record<string, string> = {
    system: 'システム',
    user: 'ユーザー',
    assistant: 'アシスタント',
    tool: 'ツール結果'
  };
  // 1 件あたりの上限を全体予算から動的に決める (件数が多いほど短く)
  const per = Math.max(400, Math.floor(maxChars / Math.max(1, messages.length)));
  const parts: string[] = [];
  for (const m of messages) {
    const head = m.name ? `${label[m.role] ?? m.role}(${m.name})` : label[m.role] ?? m.role;
    let text = m.content.trim();
    if (m.toolCalls?.length) {
      const calls = m.toolCalls
        .map((c) => `${c.name}(${truncate(c.arguments, 300, '…')})`)
        .join(', ');
      text = text ? `${text}\n[ツール呼び出し] ${calls}` : `[ツール呼び出し] ${calls}`;
    }
    if (!text) {
      continue;
    }
    parts.push(`### ${head}\n${truncate(text, per, '\n…(中略)')}`);
  }
  return truncate(parts.join('\n\n'), maxChars, '\n\n…(古い部分は省略)');
}

/** LLM 要約が使えないときの最終フォールバック */
export function mechanicalDigest(messages: ChatMessage[], maxChars: number): string {
  const per = Math.max(120, Math.floor(maxChars / Math.max(1, messages.length)));
  const lines = messages
    .filter((m) => m.content.trim())
    .map((m) => `- ${m.role}: ${truncate(m.content.replace(/\s+/g, ' '), per, '…')}`);
  return (
    '(モデルによる要約が利用できなかったため、機械的に短縮した記録です)\n' +
    truncate(lines.join('\n'), maxChars, '\n…(省略)')
  );
}

/**
 * 要約をメッセージとして履歴に差し込む形に整える。
 *
 * `messageLimit` を渡すと、**戻り値の全体**がその文字数以内に収まることを保証する。
 * 収めるための削減は `fitSummary` が見出し単位で行うため、
 * 「未完了のタスク」「目的」といった作業再開に必須の節は最後まで残る。
 * (従来は末尾から切っていたため、最も必要な節が最初に消えていた)
 */
export function buildSummaryMessage(
  summary: string,
  round: number,
  folded: number,
  messageLimit = 0
): string {
  const header =
    `# これまでの経緯 (自動要約 第${round}回 / ${folded}件を圧縮)\n\n` +
    'コンテキスト長の上限に達したため、ここまでの会話と作業内容を要約しました。\n' +
    'この要約が唯一の記録です。以下を事実として扱い、作業を継続してください。\n\n';
  const footer =
    '\n\n---\n' +
    '上記を踏まえ、**ユーザーへの確認や再指示を待たずに**、' +
    '「未完了のタスク」の先頭から作業を再開してください。';

  if (messageLimit <= 0) {
    return header + summary + footer;
  }

  const budget = bodyBudgetFor(messageLimit, header.length + footer.length);
  const fitted = fitSummary(summary, budget);
  if (fitted.trimmed) {
    log.info(
      'compact',
      `要約を ${messageLimit} 文字以内に収めました` +
        (fitted.dropped.length > 0 ? ` (省略した節: ${fitted.dropped.join('・')})` : '')
    );
  }
  const out = header + fitted.text + footer;
  // ラッパー込みで超えることは無い想定だが、上限は物理的に守る
  return out.length <= messageLimit ? out : out.slice(0, messageLimit);
}
