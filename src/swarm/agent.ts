import { log } from '../core/logger';
import { getSettings } from '../core/config';
import { estimateTokens, isAbort, newId, truncate } from '../core/util';
import type {
  AgentInfo,
  AgentState,
  ChatMessage,
  CompletionResult,
  ToolSchema
} from '../core/types';
import { Allowance, ProgressBudget } from '../core/progressBudget';
import type { QwenClient } from '../engine/qwenClient';
import { workerPrompt } from '../engine/prompts';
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
import { ThoughtCoalescer, SwarmEventBus } from './eventBus';
import { Mailbox } from './mailbox';

export interface AgentDeps {
  client: QwenClient;
  tools: ToolRegistry;
  bus: SwarmEventBus;
  mailbox: Mailbox;
  /** 稼働中の仲間名を得る */
  teammates: () => string[];
  objective: () => string;
  /** 全エージェントで共有するコンテキスト圧縮器 */
  compactor: ContextCompactor;
}

/**
 * 「作業は未完成だが、このエージェントの予算は尽きた」ことを表す。
 *
 * 普通の文字列を返すと呼び出し元が完了と区別できず、
 * 未完成の作業が黙って完了扱いになる。型で区別できるようにして、
 * 上位が**必ず引き継ぎ**へ回せるようにする。
 */
export class IncompleteWorkError extends Error {
  public readonly incomplete = true;
  constructor(
    message: string,
    /** ここまでの途中成果。引き継ぎの文脈として使う */
    public readonly partial: string
  ) {
    super(message);
    this.name = 'IncompleteWorkError';
  }
}

/** 未完成による中断か (instanceof はバンドル境界を越えると壊れるので値で見る) */
export function isIncompleteWork(err: unknown): err is IncompleteWorkError {
  return !!err && typeof err === 'object' && (err as { incomplete?: boolean }).incomplete === true;
}

export interface AgentOptions {
  id?: string;
  name: string;
  roleTitle: string;
  parentId?: string | null;
  /** このエージェントに開放するツール名 (未指定なら全て) */
  allowedTools?: string[];
}

/**
 * Qwen3.8 Max の実体 1 体。
 * 会話履歴を自分で保持し、ツール呼び出しループを回して作業する。
 */
export class Agent {
  public readonly id: string;
  public readonly name: string;
  public readonly roleTitle: string;
  public readonly parentId: string | null;

  private state: AgentState = 'idle';
  private taskId: string | null = null;
  private taskTitle: string | null = null;
  private history: ChatMessage[] = [];
  private readonly createdAt = Date.now();
  private updatedAt = Date.now();
  private tokensIn = 0;
  private tokensOut = 0;
  private toolCallCount = 0;
  private continuations = 0;
  private refusalsRecovered = 0;
  private compactions = 0;
  private readonly allowedTools: string[] | undefined;

  constructor(
    opts: AgentOptions,
    private readonly deps: AgentDeps
  ) {
    this.id = opts.id ?? newId('ag');
    this.name = opts.name;
    this.roleTitle = opts.roleTitle;
    this.parentId = opts.parentId ?? null;
    this.allowedTools = opts.allowedTools;
    this.deps.mailbox.register(this.id);
    this.resetHistory();
  }

  private resetHistory(): void {
    const objective = this.deps.objective();
    this.history = [
      {
        role: 'system',
        content: workerPrompt(
          this.name,
          this.roleTitle,
          objective,
          this.deps.teammates().filter((n) => n !== this.name)
        )
      }
    ];
    // 目的は自動圧縮でも絶対に失わせない
    if (objective.trim()) {
      this.history.push({
        role: 'user',
        content: `# 最終目的 (変更されない前提条件)\n${objective}`,
        pinned: true
      });
    }
  }

  public info(): AgentInfo {
    return {
      id: this.id,
      name: this.name,
      roleTitle: this.roleTitle,
      state: this.state,
      parentId: this.parentId,
      taskId: this.taskId,
      currentTaskTitle: this.taskTitle,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      tokensIn: this.tokensIn,
      tokensOut: this.tokensOut,
      toolCalls: this.toolCallCount,
      continuations: this.continuations,
      refusalsRecovered: this.refusalsRecovered,
      compactions: this.compactions,
      contextTokens: this.contextTokens()
    };
  }

  public getState(): AgentState {
    return this.state;
  }

  public setState(state: AgentState, note?: string): void {
    if (this.state === state && !note) {
      return;
    }
    this.state = state;
    this.updatedAt = Date.now();
    this.deps.bus.emit('agent_state', note ?? state, {
      agentId: this.id,
      agentName: this.name,
      taskId: this.taskId ?? undefined
    });
  }

  public setTask(taskId: string | null, title: string | null): void {
    this.taskId = taskId;
    this.taskTitle = title;
    this.updatedAt = Date.now();
  }

  private toolSchemas(): ToolSchema[] {
    return this.deps.tools.schemas(this.allowedTools);
  }

  /**
   * コンテキスト長が閾値に達したら、モデル自身に要約させて履歴を圧縮する。
   * 圧縮の事実と削減量はイベントバスに流すので、UI から閲覧できる。
   */
  private async compactHistory(signal: AbortSignal): Promise<void> {
    const res = await this.deps.compactor.maybeCompact(
      this.history,
      this.name,
      signal,
      (text) =>
        this.deps.bus.emit('system', text, {
          agentId: this.id,
          agentName: this.name,
          level: 'info'
        })
    );
    if (!res.compacted) {
      return;
    }
    this.history = res.messages;
    this.compactions++;
    if (res.record) {
      this.deps.bus.emit(
        'system',
        `コンテキスト自動圧縮 第${res.record.round}回: ` +
          `${res.record.tokensBefore.toLocaleString()} → ` +
          `${res.record.tokensAfter.toLocaleString()} トークン ` +
          `(${res.record.messagesFolded}件を要約)`,
        { agentId: this.id, agentName: this.name, level: 'info' }
      );
    }
    log.debug('agent', `${this.name}: 履歴を要約して圧縮しました`);
  }

  /** 現在の推定コンテキスト使用量 */
  public contextTokens(): number {
    return ContextCompactor.countTokens(this.history);
  }

  /**
   * 履歴を強制的に縮める。要約 (compactHistory) と違ってモデルを呼ばないので、
   * **推論が失敗している状況でも必ず成功する**。失敗しうる手段しか持たないと、
   * 「復帰しようとして復帰に失敗する」という停止点ができてしまう。
   *
   * @param attempt 何回目の縮小か。大きいほど強く削る。
   */
  private shrinkHistory(attempt: number): void {
    const before = totalTokens(this.history);
    const info = this.deps.compactor.thresholdInfo();
    // 閾値ではなく**窓そのもの**を基準にする。閾値は「そろそろ要約しよう」の
    // 目安であり、ここで必要なのは「確実に入る大きさ」である。
    const budget = Math.max(512, Math.floor(info.windowLimit * 0.7));
    const res = shrinkToFit(this.history, {
      maxTokens: budget,
      maxMessageChars: getSettings().context.maxMessageChars,
      attempt
    });
    this.history = res.messages;
    const note =
      `文脈が収まらないため履歴を強制的に縮小しました ` +
      `(${before.toLocaleString()} → ${res.tokens.toLocaleString()} トークン` +
      (res.dropped > 0 ? ` / ${res.dropped}件を破棄` : '') +
      `)`;
    log.warn('agent', `${this.name}: ${note}`);
    this.deps.bus.emit('system', note, {
      agentId: this.id,
      agentName: this.name,
      level: 'warn'
    });
  }

  /**
   * 最後の手段。履歴を「システム指示 + 元の指示」だけに戻す。
   * 途中経過は失うが、**作業は必ず続行できる**。
   * 停止するより、やり直せる状態に戻すほうが要件に適う。
   */
  private resetHistoryToMinimum(instruction: string): void {
    const system = this.history.find((m) => m.role === 'system');
    this.history = [
      ...(system ? [system] : []),
      {
        role: 'user' as const,
        content:
          '[復帰] 文脈が限界に達したため、途中経過を破棄して作業をやり直します。\n' +
          '以下の指示を、最初から順に実行してください。\n\n' +
          truncate(instruction, 8000)
      }
    ];
    const note = '文脈が限界に達したため、履歴を最小構成に戻して作業を継続します。';
    log.warn('agent', `${this.name}: ${note}`);
    this.deps.bus.emit('system', note, {
      agentId: this.id,
      agentName: this.name,
      level: 'warn'
    });
  }

  /**
   * 1 つの指示を与えて、ツールループが収束するまで作業させる。
   * 「finish_task」ツールが呼ばれる、もしくはツール呼び出しが止まったら終了。
   */
  public async run(
    instruction: string,
    signal: AbortSignal,
    maxIterations?: number
  ): Promise<string> {
    // 受信箱の連絡をプロンプトへ差し込む
    const inbox = this.deps.mailbox.drain(this.id);
    const inboxText = Mailbox.format(inbox);
    if (inbox.length > 0) {
      for (const m of inbox) {
        this.deps.bus.emit('message', `${m.fromName} → ${this.name}: ${m.subject}`, {
          agentId: m.from,
          agentName: m.fromName,
          toAgentId: this.id,
          toAgentName: this.name
        });
      }
    }

    this.history.push({
      role: 'user',
      content: inboxText ? `${inboxText}\n\n---\n\n${instruction}` : instruction
    });
    this.tokensIn += estimateTokens(instruction);

    let finalText = '';
    // 「履歴が増えも減りもしていないのに失敗が続く」状態を検出する見張り。
    // 検出したら削る側へ回すので、同じ場所で足踏みし続けることがない。
    const guard = new ProgressGuard();

    // **固定の反復上限 (既定 12) をやめる。**
    // 12 回で打ち切る形は、順調にファイルを書いていても
    // 12 回目で止まる。さらに悪いのは、上位 (swarmManager) がその
    // 戻り値を取ってタスクを done にしてしまう点である。
    // つまり**未完成の作業が完了扱いで消えていた**。
    const ns = getSettings().neverStop;
    const budget = new ProgressBudget({
      base: Math.max(ns.noProgressBudget, maxIterations ?? 0),
      refill: ns.progressRefill,
      hardCap: ns.hardCapIterations,
      // 回数だけでなく時間でも守る。1 反復が遅い障害時に
      // 「回数は有限だが体感は無限」になるのを防ぐ。
      stallMs: ns.stallSeconds * 1000
    });
    // 失敗による再試行と出力上限の継続は**作業枠を消費させない**。
    // 消費させると、復帰に手間取っただけで作業枠を使い切り、
    // 一度も仕事をせずに終わってしまう。ただし前進では回復しない
    // 専用の有限予算と組み合わせて、暴走も防ぐ。
    const continueAllowance = new Allowance(ns.maxLengthContinuations);
    const recoveryAllowance = new Allowance(ns.maxRecoveries);

    while (budget.tryConsume()) {
      if (signal.aborted) {
        this.setState('stopped');
        throw new Error('停止されました');
      }
      await this.compactHistory(signal);
      this.setState('thinking');

      const coalescer = new ThoughtCoalescer((text) => {
        if (getSettings().swarm.showThoughts) {
          this.deps.bus.emit('thought', text, {
            agentId: this.id,
            agentName: this.name,
            taskId: this.taskId ?? undefined
          });
        }
      });

      let result: CompletionResult;
      try {
        result = await this.deps.client.complete(
          this.history,
          { tools: this.toolSchemas() },
          (ev) => {
            if (ev.type === 'reasoning' && ev.delta) {
              coalescer.push(ev.delta);
            } else if (ev.type === 'continue') {
              this.continuations++;
              this.deps.bus.emit('system', ev.message ?? '自動継続', {
                agentId: this.id,
                agentName: this.name,
                level: 'info'
              });
            }
          },
          signal
        );
      } catch (err) {
        coalescer.dispose();
        if (isAbort(err) || signal.aborted) {
          this.setState('stopped');
          throw err;
        }
        // 推論失敗でも死なせない。ただし**原因によって対処を変える**必要がある。
        //
        // 入力過大が原因のときに「[自動復帰]」を履歴へ足すと、原因である
        // 入力がさらに大きくなる。これが以前の無限ループの正体だった:
        //   窓超過 → 400 → 履歴に 1 通足す → もっと窓超過 → 400 → …
        // よってこの場合は**足すのではなく削る**。
        const msg = errorText(err);
        const kind = classifyFailure(err);
        log.warn('agent', `${this.name}: 推論失敗 → 自動再試行 種別=${kind} (${msg})`);
        this.deps.bus.emit('system', `推論失敗のため自動再試行します (${kind}): ${msg}`, {
          agentId: this.id,
          agentName: this.name,
          level: 'warn'
        });

        const recovery = recoveryMessage(kind, msg);
        if (recovery) {
          this.history.push(recovery);
        }

        // 状態が前回と同じ (= 前進していない) なら、原因が何であれ削る。
        // 未知の文言の窓超過を取りこぼしても、ここで必ず前進に転じる。
        const noProgress = guard.stalled(this.history);
        if ((!recovery || noProgress) && guard.canShrink()) {
          this.shrinkHistory(guard.nextShrinkAttempt());
        } else if (!recovery && !guard.canShrink()) {
          // 縮小回数を使い切った。最小構成へ落として必ず前進させる。
          this.resetHistoryToMinimum(instruction);
          guard.reset();
        }
        // 復帰に使った回は作業枠を食い潰さない
        if (recoveryAllowance.take()) {
          budget.refund();
        }
        continue;
      }
      coalescer.flush();
      coalescer.dispose();

      this.continuations += result.continuations;
      this.tokensOut += estimateTokens(result.content) + estimateTokens(result.reasoning);

      if (result.content.trim()) {
        finalText = result.content;
        this.deps.bus.emit('result', truncate(result.content, 2000), {
          agentId: this.id,
          agentName: this.name,
          taskId: this.taskId ?? undefined
        });
      }

      // ツール呼び出しが無ければ完了
      if (result.toolCalls.length === 0) {
        this.history.push({ role: 'assistant', content: result.content });

        // **出力上限で切れたまま「完了」にしない。**
        // client 側の自動継続の上限 (autoContinue.maxRounds) を使い切ると
        // finishReason='length' のまま返る。ここで return すると、
        // 書き終わっていないのにタスクが成功扱いで終わってしまう。
        // 上限は 1 呼び出し分の予算であって作業の終わりではない。
        if (result.finishReason === 'length' && !signal.aborted) {
          this.history.push({
            role: 'user',
            content: [
              '[自動継続] 前回の出力は長さ上限で中断されています。',
              '直前の出力の**続きだけ**を書いてください。',
              '- 挨拶・要約・言い直しは不要です。',
              '- 中断された箇所からそのまま自然に接続してください。',
              '- 未完了の作業があれば、そのまま続けて完成させてください。'
            ].join('\n')
          });
          this.deps.bus.emit('system', '出力上限に達したため、続きを生成して作業を継続します。', {
            agentId: this.id,
            agentName: this.name,
            level: 'info'
          });
          // 継続は前進ではなく同じ 1 手の続きなので作業枠を消費させない
          if (continueAllowance.take()) {
            budget.refund();
          }
          continue;
        }

        this.setState('idle');
        return finalText;
      }

      this.history.push({
        role: 'assistant',
        content: result.content,
        toolCalls: result.toolCalls
      });

      this.setState('working');
      let finished = false;
      // 成功したツール実行だけを「検証可能な前進」と数える。
      let advanced = 0;

      for (const call of result.toolCalls) {
        if (signal.aborted) {
          throw new Error('停止されました');
        }
        this.toolCallCount++;
        this.deps.bus.emit('tool', `${call.name}(${truncate(call.arguments, 300, '…')})`, {
          agentId: this.id,
          agentName: this.name,
          taskId: this.taskId ?? undefined
        });

        const res = await this.deps.tools.execute(call.name, call.arguments, {
          agentId: this.id,
          agentName: this.name,
          taskId: this.taskId ?? undefined,
          signal,
          notify: (text, level) =>
            this.deps.bus.emit('tool', text, {
              agentId: this.id,
              agentName: this.name,
              level
            })
        });

        this.history.push({
          role: 'tool',
          content: truncate(res.content, 24000),
          toolCallId: call.id,
          name: call.name
        });

        if (res.ok) {
          advanced++;
        }

        if (call.name === 'finish_task' && res.ok) {
          finished = true;
          finalText = res.summary ?? finalText;
        }
      }

      if (advanced > 0) {
        budget.recordProgress(advanced);
      }

      if (finished) {
        this.setState('done');
        return finalText;
      }

      // 拒否防止: ツールも使わず成果も無い空回りを検出したら強制指示
      if (!result.content.trim() && result.toolCalls.length === 0) {
        this.refusalsRecovered++;
        this.history.push({
          role: 'user',
          content:
            '[強制指示] 出力が空でした。言い訳や保留は不要です。' +
            'ただちにツールを使って具体的な成果物を作ってください。'
        });
      }
    }

    /* ------------------ 予算を使い切った場合 ------------------ */
    //
    // **ここで「完了」と区別できない値を返してはいけない。**
    //
    // 以前はここで普通の文字列を返していた。呼び出し元
    // (swarmManager.executeTask) は戻り値を見てタスクを done にするので、
    // **未完成の作業が完了扱いで黙って消えていた**。
    // これは「停止しない」としては最も悪い形である。作業は止まるのに
    // 止まったことさえ報告されない。
    //
    // そこで例外を投げる。swarmManager は例外を受けとって
    // タスクを pending へ戻し、別のエージェントが続きを引き継いで進める。
    // つまりこのエージェントは止まるが、**作業は止まらない**。
    this.setState('waiting');
    const detail = budget.describe();
    this.deps.bus.emit('system', `${detail} → タスクを差し戻して続きを引き継ぎます`, {
      agentId: this.id,
      agentName: this.name,
      level: 'warn'
    });
    log.warn('agent', `${this.name}: ${detail}`);

    if (!getSettings().neverStop.autoEscalate) {
      // 自動継続を切っている場合だけ、従来どおり途中成果を返す。
      return finalText || `(${detail})`;
    }
    throw new IncompleteWorkError(detail, finalText);
  }

  /** 単発の質問 (相談ラウンド用)。履歴は汚さない。 */
  public async ask(
    systemPrompt: string,
    userPrompt: string,
    signal: AbortSignal
  ): Promise<string> {
    this.setState('consulting');
    const coalescer = new ThoughtCoalescer((text) => {
      if (getSettings().swarm.showThoughts) {
        this.deps.bus.emit('thought', text, { agentId: this.id, agentName: this.name });
      }
    });
    try {
      const res = await this.deps.client.complete(
        [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt }
        ],
        { maxTokens: 900 },
        (ev) => {
          if (ev.type === 'reasoning' && ev.delta) {
            coalescer.push(ev.delta);
          }
        },
        signal
      );
      this.tokensOut += estimateTokens(res.content);
      return res.content;
    } finally {
      coalescer.flush();
      coalescer.dispose();
      this.setState('idle');
    }
  }

  public dispose(): void {
    this.deps.mailbox.unregister(this.id);
  }
}
