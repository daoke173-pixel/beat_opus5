import * as vscode from 'vscode';
import { log } from '../core/logger';
import { getSettings } from '../core/config';
import { isAbort, newId, truncate } from '../core/util';
import type {
  ChatMessage,
  ChatSession,
  CompactionRecord,
  CompletionResult
} from '../core/types';
import { Allowance, ProgressBudget } from '../core/progressBudget';
import type { QwenClient } from '../engine/qwenClient';
import { chatSystemPrompt } from '../engine/prompts';
import { ContextCompactor } from '../engine/compactor';
import {
  ProgressGuard,
  classifyFailure,
  errorText,
  recoveryMessage,
  shrinkToFit,
  totalTokens
} from '../engine/overflowGuard';
import type { ToolRegistry } from '../tools/registry';

/**
 * 履歴を「システム指示 + 直近のユーザー発話」だけに削る最後の手段。
 * 縮小手段を使い切ってもなお収まらない場合に使う。
 * 何も残らない事態を避けるため、user が見つからなければ system だけを返す。
 */
function keepLastUserTurn(messages: ChatMessage[]): ChatMessage[] {
  const head = messages.filter((m) => m.role === 'system' || m.pinned);
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      return [...head, messages[i]];
    }
  }
  return head.length > 0 ? head : messages.slice(-1);
}

export interface ChatStreamCallbacks {
  onReasoning?: (delta: string) => void;
  onContent?: (delta: string) => void;
  onTool?: (name: string, args: string) => void;
  onToolResult?: (name: string, summary: string, ok: boolean) => void;
  onNotice?: (text: string) => void;
  onCompacted?: (record: CompactionRecord) => void;
  onDone?: () => void;
  onError?: (message: string) => void;
}

/**
 * チャット機能。ツールループを回しながら応答を返す。
 * 長さ上限による中断は QwenClient 側の自動継続で吸収されるため、
 * ユーザーが「続けて」と打ち直す必要はない。
 */
export class ChatService {
  private sessions = new Map<string, ChatSession>();
  private activeId: string;
  private controller: AbortController | undefined;
  private busy = false;
  /**
   * 生成中に届いた送信を保持する待ち行列。
   *
   * 以前は生成中の送信を例外で弾いていた。呼び出し元 (パネル) から見ると
   * 指示が消えるので、ユーザーには「送ったのに何も起きない」= 停止に見える。
   * 捨てずに繋ぐことで、指示は必ずいつか実行される。
   */
  private queue: { text: string; cb: ChatStreamCallbacks; resolve: (v: string) => void }[] = [];
  /** 待ち行列の長さ (UI 表示・テスト用) */
  public pendingCount(): number {
    return this.queue.length;
  }

  constructor(
    private readonly client: QwenClient,
    private readonly tools: ToolRegistry,
    private readonly compactor: ContextCompactor = new ContextCompactor({ client })
  ) {
    const s = this.createSession();
    this.activeId = s.id;
  }

  public getCompactor(): ContextCompactor {
    return this.compactor;
  }

  /** 現在のセッションの推定トークン数 (UI 表示用) */
  public tokenUsage(): { tokens: number; threshold: number; ratio: number } {
    const tokens = ContextCompactor.countTokens(this.getActive().messages);
    const threshold = this.compactor.thresholdTokens();
    return { tokens, threshold, ratio: threshold > 0 ? tokens / threshold : 0 };
  }

  public createSession(title = '新しい会話'): ChatSession {
    const session: ChatSession = {
      id: newId('sess'),
      title,
      createdAt: Date.now(),
      messages: [{ role: 'system', content: this.systemPrompt() }]
    };
    this.sessions.set(session.id, session);
    this.activeId = session.id;
    return session;
  }

  private systemPrompt(): string {
    const name = vscode.workspace.workspaceFolders?.[0]?.name;
    return chatSystemPrompt(name);
  }

  public getActive(): ChatSession {
    const s = this.sessions.get(this.activeId);
    if (s) {
      return s;
    }
    return this.createSession();
  }

  public setActive(id: string): void {
    if (this.sessions.has(id)) {
      this.activeId = id;
    }
  }

  public listSessions(): ChatSession[] {
    return [...this.sessions.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  public isBusy(): boolean {
    return this.busy;
  }

  public cancel(): void {
    this.controller?.abort();
  }

  /**
   * コンテキスト長が閾値に達していたら、モデル自身に要約させて履歴を圧縮する。
   * 圧縮が起きてもユーザーの再入力は不要で、そのまま作業が続く。
   */
  private async compact(
    session: ChatSession,
    cb: ChatStreamCallbacks,
    signal?: AbortSignal
  ): Promise<void> {
    const res = await this.compactor.maybeCompact(
      session.messages,
      `chat:${session.id}`,
      signal,
      (text) => cb.onNotice?.(text)
    );
    if (res.compacted) {
      session.messages = res.messages;
      if (res.record) {
        cb.onCompacted?.(res.record);
      }
      log.debug('chat', '履歴を要約して圧縮しました');
    }
  }

  /** 閾値を待たずに手動で圧縮する (コマンド用) */
  public async compactNow(cb: ChatStreamCallbacks = {}): Promise<CompactionRecord | undefined> {
    const session = this.getActive();
    const res = await this.compactor.compact(
      session.messages,
      `chat:${session.id}`,
      undefined,
      (text) => cb.onNotice?.(text)
    );
    if (res.compacted) {
      session.messages = res.messages;
      if (res.record) {
        cb.onCompacted?.(res.record);
      }
    }
    return res.record;
  }

  /**
   * 生成中に届いた送信を待ち行列へ入れ、順番が来たら実行する。
   *
   * 例外を投げないことが要点である。例外は呼び出し元で作業を止める。
   * 待ち行列が異常に伸びた場合だけ、最古を落として通知する
   * (無制限に溜めるとメモリを食い潰し、それ自体が停止要因になる)。
   */
  private enqueue(text: string, cb: ChatStreamCallbacks): Promise<string> {
    const MAX_QUEUE = 100;
    if (this.queue.length >= MAX_QUEUE) {
      const dropped = this.queue.shift();
      dropped?.cb.onNotice?.('待ち行列が上限に達したため、この指示は取り消されました。');
      dropped?.resolve('');
    }
    cb.onNotice?.(
      `前の応答を生成中のため、この指示を待ち行列に入れました ` +
        `(${this.queue.length + 1} 番目)。完了後に自動で実行されます。`
    );
    return new Promise<string>((resolve) => {
      this.queue.push({ text, cb, resolve });
    });
  }

  /**
   * ユーザー発話を送信し、ツールループを回して応答を得る。
   * 応答テキストを返す。
   */
  public async send(
    userText: string,
    cb: ChatStreamCallbacks = {},
    maxIterations?: number
  ): Promise<string> {
    // **稼働中の送信を捨てない。**
    // 以前はここで例外を投げていたため、ユーザーの指示が失われ、
    // 「送ったのに何も起きない」= 停止に見える状態になっていた。
    // 生成中なら待ち行列へ入れ、直前の応答が終わり次第そのまま処理する。
    if (this.busy) {
      return this.enqueue(userText, cb);
    }
    this.busy = true;
    this.controller = new AbortController();
    const signal = this.controller.signal;
    const session = this.getActive();

    if (session.title === '新しい会話') {
      session.title = truncate(userText.replace(/\s+/g, ' '), 40, '…');
    }
    session.messages.push({ role: 'user', content: userText });

    let finalText = '';
    const guard = new ProgressGuard();
    /** 直近に画面へ出した失敗内容。同じものを繰り返し出さないための記録。 */
    let lastFailureNotice = '';

    // **固定の反復上限をやめる。**
    //
    // 以前は `iter < maxIterations` (既定 16) で打ち切っていた。この形は
    // 作業が順調に前進していても回数が尽きた瞬間に止まるため、
    // 「やることが無くなった」ではなく「回数が尽きた」で停止していた。
    //
    // 予算は「無進捗で連続して回せる回数」に置き換える。ツールが
    // 成功するたびに回復するので、前進している限り尽きない。
    const ns = getSettings().neverStop;
    const budget = new ProgressBudget({
      // 呼び出し元が明示した値は「無進捗許容量」の下限として尊重する
      base: Math.max(ns.noProgressBudget, maxIterations ?? 0),
      refill: ns.progressRefill,
      hardCap: ns.hardCapIterations,
      // 回数だけでなく時間でも守る。1 反復が遅い障害時に
      // 「回数は有限だが体感は無限」になるのを防ぐ。
      stallMs: ns.stallSeconds * 1000
    });
    // 継続と復帰は「前進」ではないので前進で回復させない。
    // 回復させると、永久に上限で切れ続けるモデルで無限ループになる。
    const continueAllowance = new Allowance(ns.maxLengthContinuations);
    const recoveryAllowance = new Allowance(ns.maxRecoveries);

    try {
      while (budget.tryConsume()) {
        if (signal.aborted) {
          break;
        }
        await this.compact(session, cb, signal);

        let res: CompletionResult;
        try {
          res = await this.client.complete(
            session.messages,
            { tools: this.tools.schemas() },
            (ev) => {
              if (ev.type === 'reasoning' && ev.delta) {
                cb.onReasoning?.(ev.delta);
              } else if (ev.type === 'content' && ev.delta) {
                cb.onContent?.(ev.delta);
              } else if (ev.type === 'continue' && ev.message) {
                cb.onNotice?.(ev.message);
              } else if (ev.type === 'error' && ev.message) {
                cb.onError?.(ev.message);
              }
            },
            signal
          );
        } catch (err) {
          if (isAbort(err) || signal.aborted) {
            throw err;
          }
          // **ここで例外を投げると会話のターンが終わってしまう。**
          // 原因を判定し、入力過大なら履歴を削ってから次の反復で再試行する。
          // 「足して復帰」は入力過大を悪化させるだけなので絶対にしない。
          const msg = errorText(err);
          const kind = classifyFailure(err);
          const stalled = guard.stalled(session.messages);
          // **同じ失敗を何度も画面に出さない。**
          // 復帰を繰り返す間ここを毎回出していたため、同一の行が
          // 延々と積み上がり「エラーが出続ける」状態になっていた。
          // 同じ内容は 1 回だけ出し、以降はログに任せる。
          // (回復不能かどうかは打ち切り時にまとめて報告される)
          if (msg !== lastFailureNotice) {
            lastFailureNotice = msg;
            cb.onNotice?.(`推論に失敗しました (${kind}) が、自動で復帰します: ${msg}`);
          }
          log.warn('chat', `推論失敗 種別=${kind}: ${msg}`);

          if ((kind === 'overflow' || stalled) && guard.canShrink()) {
            const before = totalTokens(session.messages);
            const shrunk = shrinkToFit(session.messages, {
              maxTokens: Math.max(512, Math.floor(this.compactor.thresholdInfo().windowLimit * 0.7)),
              maxMessageChars: getSettings().context.maxMessageChars,
              attempt: guard.nextShrinkAttempt()
            });
            session.messages = shrunk.messages;
            cb.onNotice?.(
              `文脈が収まらないため履歴を縮小しました ` +
                `(${before.toLocaleString()} → ${shrunk.tokens.toLocaleString()} トークン)`
            );
          } else if (!guard.canShrink()) {
            // 縮小手段を使い切った。ここで諦めずに、最後の発話だけを残して続行する。
            session.messages = keepLastUserTurn(session.messages);
            guard.reset();
            cb.onNotice?.('文脈が限界に達したため、直近の指示だけを残して継続します。');
          } else {
            const recovery = recoveryMessage(kind, msg);
            if (recovery) {
              session.messages.push(recovery);
            }
          }
          // 復帰は作業の前進ではないので作業枠を消費させない。
          // 消費させると、復帰に手間取っただけでツールを呼ぶ余地が消える。
          if (recoveryAllowance.take()) {
            budget.refund();
          }
          continue;
        }

        finalText += res.content;

        if (res.toolCalls.length === 0) {
          session.messages.push({ role: 'assistant', content: res.content });

          // **出力上限で切れたまま終わらせない。**
          //
          // client 側の自動継続には 1 回の complete() あたりの上限
          // (autoContinue.maxRounds) がある。上限を使い切ると
          // finishReason='length' のまま返ってくるが、ここで break すると
          // 「出力上限に達したため自動的に続きを生成します (N 回目)」を
          // N 回出したあと、**書き終わっていないのに黙ってターンが終わる**。
          // 実際にこれが起きていた (4 連続で表示されてから終了)。
          //
          // 上限は client の 1 呼び出し分の予算に過ぎず、作業の終わりではない。
          // 続きがあるなら次の反復でもう一度 complete() を回す。
          if (res.finishReason === 'length' && !signal.aborted) {
            session.messages.push({
              role: 'user',
              content: [
                '[自動継続] 前回の出力は長さ上限で中断されています。',
                '直前の出力の**続きだけ**を書いてください。',
                '- 挨拶・要約・言い直しは不要です。',
                '- 中断された行やコードブロックの途中から、そのまま自然に接続してください。',
                '- 未完了の作業があれば、そのまま続けて完成させてください。',
                '- 作業が本当に完了している場合のみ、その旨を 1 行で述べて終えてください。'
              ].join('\n')
            });
            cb.onNotice?.('出力上限に達したため、続きを生成して作業を継続します。');
            log.info('chat', '出力上限で中断 → 呼び出し元の反復で継続する');
            // 継続は作業の前進ではなく「同じ 1 手の続き」なので反復枠を消費させない。
            // ここを数えると、長い出力を書いただけで作業枠を使い切り、
            // ツールを呼ぶ余地が無くなってしまう。
            if (continueAllowance.take()) {
              budget.refund();
            }
            continue;
          }
          // ここが唯一の「正当な完了」である。
          // ツールを呼ばず、出力も切れていない = モデルが書き終えた。
          break;
        }

        session.messages.push({
          role: 'assistant',
          content: res.content,
          toolCalls: res.toolCalls
        });

        // 成功したツール実行を「検証可能な前進」と数える。
        // 文字を出力したことを前進に数えてはいけない。永久に上限で
        // 切れ続けるモデルも文字を出し続けるので、暴走と区別できなくなる。
        let advanced = 0;
        for (const call of res.toolCalls) {
          if (signal.aborted) {
            break;
          }
          cb.onTool?.(call.name, call.arguments);
          const result = await this.tools.execute(call.name, call.arguments, {
            signal,
            notify: (text) => cb.onNotice?.(text)
          });
          cb.onToolResult?.(call.name, result.summary ?? truncate(result.content, 160), result.ok);
          session.messages.push({
            role: 'tool',
            content: truncate(result.content, 24000),
            toolCallId: call.id,
            name: call.name
          });
          if (result.ok) {
            advanced++;
          }
        }
        if (advanced > 0) {
          budget.recordProgress(advanced);
        }
        // 次のイテレーションでモデルが結果を踏まえて続きを書く
      }

      // **予算を使い切ったときだけここへ来る。黙って終わらせない。**
      // 以前は反復上限に達しても onNotice を 1 行出すだけで作業を捨てていた。
      if (budget.stopReason() !== 'ok' && !signal.aborted) {
        cb.onNotice?.(`作業を一旦区切ります: ${budget.describe()}`);
        log.warn('chat', `前進予算を使い切りました: ${budget.describe()}`);
      }
      cb.onDone?.();
      return finalText;
    } catch (err) {
      if (isAbort(err) || signal.aborted) {
        cb.onNotice?.('生成を停止しました。');
        return finalText;
      }
      // ここへ来るのはツール実行や圧縮など、反復ループ内で拾えなかった失敗のみ。
      // 例外を投げると呼び出し元 (パネル・コマンド) が止まるため、
      // 状況を伝えたうえで**返る**。ユーザーは続けて指示できる。
      const msg = errorText(err);
      log.warn('chat', `ターン処理中に失敗しましたが停止せず復帰します: ${msg}`);
      cb.onError?.(`${msg}\n(作業は停止していません。続けて指示できます。)`);
      cb.onDone?.();
      return finalText;
    } finally {
      this.busy = false;
      this.controller = undefined;
      // 待ち行列に指示が残っていれば、そのまま続けて実行する。
      // ここで実行しないと、待たせた指示が永久に実行されず停止と同じになる。
      this.drainQueue();
    }
  }

  /**
   * 待ち行列の先頭を実行する。
   *
   * `void` で投げっぱなしにするのは、`send()` の `finally` から呼ぶため
   * ここで await すると再帰的に待ち続けて呼び出し元へ戻れなくなるからである。
   * 失敗しても resolve するので、待っている Promise が宙に浮くことはない。
   */
  private drainQueue(): void {
    const next = this.queue.shift();
    if (!next) {
      return;
    }
    void (async () => {
      try {
        const text = await this.send(next.text, next.cb);
        next.resolve(text);
      } catch (err) {
        // send() は基本的に投げないが、万一投げても待ち行列を止めない。
        log.warn('chat', `待ち行列の実行に失敗しましたが継続します: ${errorText(err)}`);
        next.cb.onError?.(`${errorText(err)}\n(作業は停止していません。)`);
        next.resolve('');
      }
    })();
  }

  /** 単発の補助生成 (説明・書き換えコマンド用)。履歴を汚さない。 */
  public async oneShot(
    system: string,
    user: string,
    cb: ChatStreamCallbacks = {}
  ): Promise<string> {
    const ctrl = new AbortController();
    const messages: ChatMessage[] = [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ];
    // 単発生成でも例外でコマンドを落とさない。呼び出し元 (エディタ
     // コマンド等) は文字列を期待しており、例外はそこで作業を止める。
    try {
      const res = await this.client.complete(
        messages,
        {},
        (ev) => {
          if (ev.type === 'content' && ev.delta) {
            cb.onContent?.(ev.delta);
          } else if (ev.type === 'reasoning' && ev.delta) {
            cb.onReasoning?.(ev.delta);
          }
        },
        ctrl.signal
      );
      return res.content;
    } catch (err) {
      if (isAbort(err)) {
        return '';
      }
      const msg = errorText(err);
      log.warn('chat', `単発生成に失敗しましたが停止しません: ${msg}`);
      cb.onError?.(`${msg}\n(作業は停止していません。もう一度実行できます。)`);
      return '';
    }
  }

  public clearActive(): void {
    const s = this.getActive();
    s.messages = [{ role: 'system', content: this.systemPrompt() }];
    s.title = '新しい会話';
  }
}
