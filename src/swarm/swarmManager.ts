import * as vscode from 'vscode';
import { log } from '../core/logger';
import { getSettings } from '../core/config';
import { extractJson, isAbort, pooledMap, sleep, truncate } from '../core/util';
import type {
  AgentInfo,
  SwarmSnapshot,
  SwarmTask,
  ToolResult
} from '../core/types';
import type { QwenClient } from '../engine/qwenClient';
import { errorText } from '../engine/overflowGuard';
import { consultPrompt, orchestratorPrompt, reviewerPrompt, taskInstruction } from '../engine/prompts';
import type { Tool, ToolContext, ToolRegistry } from '../tools/registry';
import { Agent, isIncompleteWork, type IncompleteWorkError } from './agent';
import { SwarmEventBus } from './eventBus';
import { Mailbox } from './mailbox';
import { TaskBoard } from './taskBoard';
import { ContextCompactor } from '../engine/compactor';
import { ROLE_LIBRARY, pickRole } from './roles';

export interface SwarmDeps {
  client: QwenClient;
  tools: ToolRegistry;
  bus: SwarmEventBus;
  /**
   * コンテキスト自動圧縮器。チャットと共有することで、
   * 圧縮履歴を 1 か所で閲覧できる。
   */
  compactor: ContextCompactor;
}

export interface StartOptions {
  objective: string;
  /** 初期エージェント数 */
  agentCount?: number;
}

/**
 * 最大 1000 体の Qwen3.8 Max を協調動作させる統括層。
 *
 * 設計:
 *  - エージェント "存在数" は最大 1000 (setting: swarm.maxAgents)
 *  - 同時 "推論数" は concurrency で制限し、端末を溢れさせない
 *  - タスクは TaskBoard が依存解決して払い出す
 *  - 相談は Mailbox (非同期) と consult ラウンド (同期) の 2 系統
 *  - 全イベントは SwarmEventBus 経由で UI に流れ、思考も会話も閲覧できる
 *  - 中断・失敗・デッドロックは自動検出して再開する (ユーザーの再入力は不要)
 */
export class SwarmManager implements vscode.Disposable {
  private readonly agents = new Map<string, Agent>();
  private readonly board = new TaskBoard();
  private readonly mailbox = new Mailbox();
  private objective: string | null = null;
  private running = false;
  private startedAt: number | null = null;
  private controller: AbortController | undefined;
  private loopPromise: Promise<void> | undefined;
  private nameCounter = 0;

  private readonly changeEmitter = new vscode.EventEmitter<SwarmSnapshot>();
  public readonly onDidChange = this.changeEmitter.event;

  constructor(private readonly deps: SwarmDeps) {
    this.registerSwarmTools();
  }

  /* ------------------------------ スナップショット ------------------------------ */

  public snapshot(): SwarmSnapshot {
    const s = getSettings();
    return {
      running: this.running,
      objective: this.objective,
      agents: [...this.agents.values()].map((a) => a.info()),
      tasks: this.board.all(),
      maxAgents: s.swarm.maxAgents,
      concurrency: s.swarm.concurrency,
      startedAt: this.startedAt
    };
  }

  public agentInfos(): AgentInfo[] {
    return [...this.agents.values()].map((a) => a.info());
  }

  public isRunning(): boolean {
    return this.running;
  }

  private notifyChange(): void {
    this.changeEmitter.fire(this.snapshot());
  }

  /* ------------------------------ エージェント生成 ------------------------------ */

  private nextName(roleTitle: string): string {
    this.nameCounter++;
    return `Qwen-${String(this.nameCounter).padStart(3, '0')} (${roleTitle})`;
  }

  public spawn(roleTitle: string, parentId: string | null = null): Agent | undefined {
    const s = getSettings();
    if (this.agents.size >= s.swarm.maxAgents) {
      log.warn('swarm', `上限 ${s.swarm.maxAgents} 体に達しているため増員しません`);
      return undefined;
    }
    const agent = new Agent(
      { name: this.nextName(roleTitle), roleTitle, parentId },
      {
        client: this.deps.client,
        tools: this.deps.tools,
        bus: this.deps.bus,
        mailbox: this.mailbox,
        compactor: this.deps.compactor,
        teammates: () => [...this.agents.values()].map((a) => a.name),
        objective: () => this.objective ?? '(目標未設定)'
      }
    );
    this.agents.set(agent.id, agent);
    this.deps.bus.emit('agent_spawned', `${agent.name} が起動しました`, {
      agentId: agent.id,
      agentName: agent.name
    });
    this.notifyChange();
    return agent;
  }

  public getAgent(id: string): Agent | undefined {
    return this.agents.get(id);
  }

  /* ------------------------------ スウォーム用ツール ------------------------------ */

  /**
   * エージェントが自ら使えるスウォーム操作ツールを登録する。
   * これにより「相談する」「分担する」「増員する」をモデル自身が判断できる。
   */
  private registerSwarmTools(): void {
    const self = this;

    const sendMessage: Tool = {
      schema: {
        name: 'send_message',
        description:
          '他のエージェントに相談・依頼・情報共有のメッセージを送る。to を省略すると全体に共有される。返信待ちで作業を止めないこと。',
        parameters: {
          type: 'object',
          properties: {
            to: {
              type: 'string',
              description: '宛先エージェント名 (例 Qwen-003)。全体宛なら省略。'
            },
            subject: { type: 'string', description: '件名 (短く)' },
            body: { type: 'string', description: '本文' },
            expects_reply: { type: 'boolean', description: '返信を求めるか' }
          },
          required: ['subject', 'body']
        }
      },
      async run(args, ctx: ToolContext): Promise<ToolResult> {
        const toName = args.to ? String(args.to) : '';
        let target: Agent | undefined;
        if (toName) {
          target = [...self.agents.values()].find(
            (a) => a.name === toName || a.name.startsWith(toName) || a.id === toName
          );
          if (!target) {
            return {
              ok: false,
              content: `宛先 "${toName}" が見つかりません。稼働中: ${[...self.agents.values()]
                .map((a) => a.name)
                .slice(0, 30)
                .join(', ')}\n全体宛にするなら to を省略してください。`
            };
          }
        }
        const msg = self.mailbox.send({
          from: ctx.agentId ?? 'system',
          fromName: ctx.agentName ?? 'system',
          to: target?.id ?? null,
          toName: target?.name ?? null,
          subject: String(args.subject ?? ''),
          body: String(args.body ?? ''),
          expectsReply: args.expects_reply === true
        });
        self.deps.bus.emit(
          'message',
          `${msg.fromName} → ${msg.toName ?? '全体'}: 「${msg.subject}」 ${truncate(msg.body, 400)}`,
          {
            agentId: msg.from,
            agentName: msg.fromName,
            toAgentId: msg.to ?? undefined,
            toAgentName: msg.toName ?? undefined
          }
        );
        return {
          ok: true,
          content: `${msg.toName ?? '全体'} へ送信しました。相手は次の作業開始時に受け取ります。返信待ちで止まらず作業を続けてください。`,
          summary: `送信 → ${msg.toName ?? '全体'}`
        };
      }
    };

    const consult: Tool = {
      schema: {
        name: 'consult_team',
        description:
          '複数のエージェントに同じ論点を同時に問い、意見を集約して結論を得る (同期的な相談)。設計判断で迷ったときに使う。',
        parameters: {
          type: 'object',
          properties: {
            topic: { type: 'string', description: '相談したい論点' },
            participants: {
              type: 'number',
              description: '相談相手の人数 (既定 3、最大 12)'
            }
          },
          required: ['topic']
        }
      },
      async run(args, ctx: ToolContext): Promise<ToolResult> {
        const topic = String(args.topic ?? '');
        const n = Math.min(12, Math.max(1, Number(args.participants ?? 3)));
        const text = await self.runConsultRound(topic, n, ctx.agentId, ctx.signal);
        return { ok: true, content: text, summary: `相談: ${truncate(topic, 60)}` };
      }
    };

    const createTask: Tool = {
      schema: {
        name: 'create_task',
        description:
          '新しいタスクをタスクボードに登録する。自分のタスクが大きすぎる場合の分割や、他分野の作業を任せたい場合に使う。',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'タスク名' },
            description: {
              type: 'string',
              description: '担当者が即着手できる具体的な指示'
            },
            role: { type: 'string', description: '必要な専門性 (例 フロントエンド開発)' }
          },
          required: ['title', 'description']
        }
      },
      async run(args, ctx: ToolContext): Promise<ToolResult> {
        const parent = ctx.taskId ? self.board.get(ctx.taskId) : undefined;
        const depth = (parent?.depth ?? 0) + 1;
        if (depth > 4) {
          return {
            ok: false,
            content:
              'タスク分割の深さ上限に達しました。これ以上分割せず、自分で実装を完了させてください。'
          };
        }
        const task = self.board.create({
          title: String(args.title ?? ''),
          description:
            String(args.description ?? '') +
            (args.role ? `\n\n(必要な専門性: ${String(args.role)})` : ''),
          parentTaskId: parent?.id ?? null,
          depth
        });
        self.deps.bus.emit('task_created', `新規タスク: ${task.title}`, {
          agentId: ctx.agentId,
          agentName: ctx.agentName,
          taskId: task.id
        });
        self.notifyChange();
        return {
          ok: true,
          content: `タスク "${task.title}" (${task.id}) を登録しました。空いているエージェントが自動で着手します。`,
          summary: `タスク作成: ${task.title}`
        };
      }
    };

    const spawnAgent: Tool = {
      schema: {
        name: 'spawn_agent',
        description:
          '不足している専門性のエージェントを増員する (最大1000体まで)。作業量が多いときに使う。',
        parameters: {
          type: 'object',
          properties: {
            role: { type: 'string', description: '必要な専門性 (例 テスト自動化)' },
            count: { type: 'number', description: '増員数 (既定 1、最大 50)' }
          },
          required: ['role']
        }
      },
      async run(args, ctx: ToolContext): Promise<ToolResult> {
        const s = getSettings();
        if (!s.swarm.allowSpawn) {
          return {
            ok: false,
            content: '増員は設定で無効化されています。既存メンバーで作業を進めてください。'
          };
        }
        const role = String(args.role ?? '汎用開発');
        const count = Math.min(50, Math.max(1, Number(args.count ?? 1)));
        const created: string[] = [];
        for (let i = 0; i < count; i++) {
          const a = self.spawn(role, ctx.agentId ?? null);
          if (!a) {
            break;
          }
          created.push(a.name);
        }
        if (created.length === 0) {
          return {
            ok: false,
            content: `エージェント上限 (${s.swarm.maxAgents}) に達しています。既存メンバーで進めてください。`
          };
        }
        return {
          ok: true,
          content: `${created.length} 体を増員しました: ${created.join(', ')} (現在 ${self.agents.size} / ${s.swarm.maxAgents} 体)`,
          summary: `増員 ${created.length} 体 (${role})`
        };
      }
    };

    const finishTask: Tool = {
      schema: {
        name: 'finish_task',
        description:
          '自分の担当タスクが完了したことを報告する。成果と残課題を必ず書く。',
        parameters: {
          type: 'object',
          properties: {
            summary: { type: 'string', description: '成果の要約 (作成/変更したファイルを含める)' },
            remaining: { type: 'string', description: '残課題 (無ければ "なし")' },
            success: { type: 'boolean', description: '成功したか (既定 true)' }
          },
          required: ['summary']
        }
      },
      async run(args, ctx: ToolContext): Promise<ToolResult> {
        const summary = String(args.summary ?? '');
        const remaining = String(args.remaining ?? 'なし');
        const success = args.success !== false;
        if (ctx.taskId) {
          self.board.setState(
            ctx.taskId,
            success ? 'done' : 'failed',
            `${summary}\n残課題: ${remaining}`
          );
          self.deps.bus.emit(
            'task_state',
            `${success ? '完了' : '失敗'}: ${self.board.get(ctx.taskId)?.title ?? ctx.taskId}`,
            {
              agentId: ctx.agentId,
              agentName: ctx.agentName,
              taskId: ctx.taskId,
              level: success ? 'info' : 'warn'
            }
          );
          self.notifyChange();
        }
        return {
          ok: true,
          content: '報告を受け付けました。',
          summary
        };
      }
    };

    const listTeam: Tool = {
      schema: {
        name: 'list_team',
        description: '稼働中のエージェントと、タスクボードの状況を確認する。',
        parameters: { type: 'object', properties: {} }
      },
      async run(): Promise<ToolResult> {
        const agents = [...self.agents.values()].map((a) => a.info());
        const byState = agents.reduce<Record<string, number>>((acc, a) => {
          acc[a.state] = (acc[a.state] ?? 0) + 1;
          return acc;
        }, {});
        const tasks = self.board.all();
        const taskByState = tasks.reduce<Record<string, number>>((acc, t) => {
          acc[t.state] = (acc[t.state] ?? 0) + 1;
          return acc;
        }, {});
        const lines = [
          `エージェント: ${agents.length} 体 (${Object.entries(byState)
            .map(([k, v]) => `${k}=${v}`)
            .join(', ')})`,
          `タスク: ${tasks.length} 件 (${Object.entries(taskByState)
            .map(([k, v]) => `${k}=${v}`)
            .join(', ')})`,
          '',
          '主なメンバー:',
          ...agents
            .slice(0, 40)
            .map((a) => `- ${a.name} [${a.state}] ${a.currentTaskTitle ?? '待機'}`),
          '',
          '未完了タスク:',
          ...tasks
            .filter((t) => t.state !== 'done' && t.state !== 'cancelled')
            .slice(0, 30)
            .map((t) => `- [${t.state}] ${t.title}`)
        ];
        return { ok: true, content: lines.join('\n'), summary: 'チーム状況' };
      }
    };

    for (const t of [sendMessage, consult, createTask, spawnAgent, finishTask, listTeam]) {
      this.deps.tools.register(t);
    }
  }

  /* ------------------------------ 相談ラウンド ------------------------------ */

  /** 複数エージェントに同じ論点を同時に問い、意見を集約する */
  public async runConsultRound(
    topic: string,
    participantCount: number,
    excludeAgentId?: string,
    signal?: AbortSignal
  ): Promise<string> {
    const s = getSettings();
    const pool = [...this.agents.values()].filter((a) => a.id !== excludeAgentId);
    if (pool.length === 0) {
      return '相談できる仲間がいません。自分の判断で最善案を選び、根拠を明記して進めてください。';
    }
    // 状態が idle/waiting のものを優先
    const sorted = pool.sort((a, b) => {
      const rank = (st: string) => (st === 'idle' || st === 'waiting' ? 0 : 1);
      return rank(a.getState()) - rank(b.getState());
    });
    const participants = sorted.slice(0, Math.min(participantCount, sorted.length));
    const names = participants.map((p) => p.name);

    this.deps.bus.emit('consult', `相談を開始: ${truncate(topic, 120)} (${names.length} 体)`, {
      level: 'info'
    });

    const rounds = Math.max(1, s.swarm.consultRounds);
    let transcript = '';

    for (let r = 0; r < rounds; r++) {
      const prompt =
        r === 0
          ? `論点: ${topic}\n\nあなたの意見を述べてください。`
          : `論点: ${topic}\n\nこれまでの議論:\n${truncate(transcript, 4000)}\n\n` +
            '他者の意見を踏まえ、合意に近づける形で意見を更新してください。';

      const opinions = await pooledMap(
        participants,
        Math.max(1, Math.min(s.swarm.concurrency, participants.length)),
        async (agent) => {
          try {
            const text = await agent.ask(
              consultPrompt(topic, names),
              prompt,
              signal ?? new AbortController().signal
            );
            this.deps.bus.emit('consult', `${agent.name}: ${truncate(text, 600)}`, {
              agentId: agent.id,
              agentName: agent.name
            });
            return `【${agent.name}】\n${text}`;
          } catch (err) {
            if (isAbort(err)) {
              throw err;
            }
            return `【${agent.name}】(応答できませんでした)`;
          }
        }
      );
      transcript += `\n--- ラウンド ${r + 1} ---\n${opinions.join('\n\n')}\n`;
    }

    return `相談結果 (${names.length} 体 / ${rounds} ラウンド):\n${truncate(transcript, 8000)}`;
  }

  /* ------------------------------ 計画立案 ------------------------------ */

  private async plan(objective: string, signal: AbortSignal): Promise<void> {
    const s = getSettings();
    this.deps.bus.emit('system', '目標をタスクへ分解しています…');

    // 計画立案は単一障害点である。ここで例外が抜けるとスウォームが
    // 一体も動かないまま終わる。失敗しても「目標そのものを 1 タスクにする」
    // 経路へ必ず合流させる。
    let planText = '';
    try {
      const res = await this.deps.client.complete(
        [
          { role: 'system', content: orchestratorPrompt(objective, s.swarm.maxAgents) },
          { role: 'user', content: `目標: ${objective}\n\nJSON のみを出力してください。` }
        ],
        { maxTokens: 3000, thinking: true },
        (ev) => {
          if (ev.type === 'reasoning' && ev.delta && s.swarm.showThoughts) {
            this.deps.bus.emit('thought', ev.delta, { agentName: '統括' });
          }
        },
        signal
      );
      planText = res.content;
    } catch (err) {
      if (isAbort(err) || signal.aborted) {
        throw err;
      }
      const msg = errorText(err);
      log.warn('swarm', `計画立案に失敗しましたが停止しません: ${msg}`);
      this.deps.bus.emit(
        'system',
        `計画立案に失敗しましたが停止しません (${msg})。目標を直接タスクとして投入します。`,
        { level: 'warn' }
      );
      // planText は空のまま → 下の「tasks.length === 0」経路で単一タスク化される
    }

    interface PlanShape {
      plan_summary?: string;
      tasks?: {
        id?: string;
        title?: string;
        description?: string;
        role?: string;
        depends_on?: string[];
      }[];
    }
    const parsed = extractJson(planText) as PlanShape | undefined;
    const tasks = parsed?.tasks ?? [];

    if (parsed?.plan_summary) {
      this.deps.bus.emit('system', `方針: ${parsed.plan_summary}`);
    }

    if (tasks.length === 0) {
      // 計画が取れなくても止まらない: 目標そのものを 1 タスクとして着手させる
      log.warn('swarm', '計画 JSON を解析できなかったため、目標を単一タスクとして投入します');
      this.deps.bus.emit(
        'system',
        '計画の構造化に失敗したため、目標を直接タスクとして投入します',
        { level: 'warn' }
      );
      const t = this.board.create({
        title: truncate(objective, 80, '…'),
        description: objective
      });
      this.deps.bus.emit('task_created', `タスク: ${t.title}`, { taskId: t.id });
      return;
    }

    for (const raw of tasks) {
      const t = this.board.create({
        title: String(raw.title ?? '(無題)'),
        description:
          String(raw.description ?? '') +
          (raw.role ? `\n\n(必要な専門性: ${raw.role})` : ''),
        dependsOn: Array.isArray(raw.depends_on) ? raw.depends_on.map(String) : [],
        externalId: raw.id ? String(raw.id) : undefined
      });
      this.deps.bus.emit('task_created', `タスク: ${t.title}`, { taskId: t.id });
    }
    this.notifyChange();

    // 役割に合わせて初期エージェントを用意
    const roles = tasks
      .map((t) => String(t.role ?? ''))
      .filter(Boolean)
      .map((r) => pickRole(r).title);
    const unique = [...new Set(roles)];
    const target = Math.max(
      1,
      Math.min(s.swarm.maxAgents, Math.max(unique.length, s.swarm.defaultAgents))
    );
    while (this.agents.size < target) {
      const roleTitle =
        unique[this.agents.size % Math.max(1, unique.length)] ??
        ROLE_LIBRARY[this.agents.size % ROLE_LIBRARY.length].title;
      if (!this.spawn(roleTitle)) {
        break;
      }
    }
  }

  /* ------------------------------ 実行ループ ------------------------------ */

  public async start(opts: StartOptions): Promise<void> {
    if (this.running) {
      // **稼働中の開始要求を例外で捨てない。**
      // 例外はコマンド側で作業を止めるうえ、ユーザーの目標が失われる。
      // 稼働中なら「追加の目標」として投入すれば、作業は止まらず取り込まれる。
      const t = this.injectTask(
        truncate(opts.objective, 80, '…'),
        opts.objective
      );
      this.deps.bus.emit(
        'system',
        `スウォームは既に稼働中のため、この目標を追加タスクとして投入しました: ${t.title}`,
        { level: 'warn' }
      );
      log.info('swarm', '稼働中の開始要求を追加タスクへ振り替えました');
      return;
    }
    const s = getSettings();
    this.objective = opts.objective;
    this.running = true;
    this.startedAt = Date.now();
    this.controller = new AbortController();
    const signal = this.controller.signal;

    this.deps.bus.emit('system', `スウォーム開始: ${truncate(opts.objective, 200)}`);
    this.notifyChange();

    // 初期エージェント (計画前でも最低 1 体)
    const initial = Math.max(1, Math.min(s.swarm.maxAgents, opts.agentCount ?? s.swarm.defaultAgents));
    while (this.agents.size < initial) {
      const role = ROLE_LIBRARY[this.agents.size % ROLE_LIBRARY.length].title;
      if (!this.spawn(role)) {
        break;
      }
    }

    this.loopPromise = this.mainLoop(signal).catch((err) => {
      if (!isAbort(err)) {
        const msg = errorText(err);
        log.error('swarm', 'メインループ異常終了', err);
        this.deps.bus.emit('system', `スウォームが異常終了しました: ${msg}`, { level: 'error' });
      }
    });
  }

  private async mainLoop(signal: AbortSignal): Promise<void> {
    try {
      await this.plan(this.objective ?? '', signal);

      let idleTicks = 0;
      const s0 = getSettings();
      let reviewDone = false;

      while (!signal.aborted) {
        const s = getSettings();

        // 実行可能タスクを、空きエージェントに並列で割り当てる
        const free = [...this.agents.values()].filter((a) => {
          const st = a.getState();
          return st === 'idle' || st === 'waiting' || st === 'done';
        });

        const batch: { agent: Agent; task: SwarmTask }[] = [];
        for (const agent of free) {
          if (batch.length >= s.swarm.concurrency) {
            break;
          }
          const task = this.board.claim(agent.id);
          if (!task) {
            break;
          }
          batch.push({ agent, task });
        }

        if (batch.length === 0) {
          // 実行可能タスクが無い → 完了判定 or デッドロック解消 or レビュー
          if (this.board.isAllSettled()) {
            if (!reviewDone && s0.swarm.consultRounds >= 0) {
              reviewDone = true;
              await this.runReview(signal);
              if (!this.board.isAllSettled()) {
                continue;
              }
            }
            this.deps.bus.emit('system', '全タスクが完了しました。');
            break;
          }

          const busy = [...this.agents.values()].some((a) =>
            ['thinking', 'working', 'consulting'].includes(a.getState())
          );
          if (!busy) {
            idleTicks++;
            const broken = this.board.breakDeadlocks();
            if (broken.length > 0) {
              this.deps.bus.emit(
                'system',
                `依存の停滞を検出したため ${broken.length} 件の依存を解除して再開します`,
                { level: 'warn' }
              );
              idleTicks = 0;
              continue;
            }
            // **\u3053\u3053\u306f\u9577\u3089\u304f\u9ed9\u3063\u305f\u505c\u6b62\u70b9\u3060\u3063\u305f\u3002**
            // 20 tick \u00d7 600ms \u2248 12 \u79d2\u3082\u52d5\u304b\u306a\u3044\u3068\u3001\u672a\u5b8c\u4e86\u30bf\u30b9\u30af\u304c\u6b8b\u3063\u3066\u3044\u3066\u3082
            // \u30b9\u30a6\u30a9\u30fc\u30e0\u5168\u4f53\u3092\u7d42\u4e86\u3057\u3066\u3044\u305f\u3002\u3057\u304b\u3082\u3053\u3053\u3078\u6765\u308b\u306e\u306f
            // isAllSettled() \u304c false = **\u3084\u308b\u3053\u3068\u304c\u6b8b\u3063\u3066\u3044\u308b**\u3068\u304d\u3060\u3051\u3067\u3042\u308b\u3002
            //
            // \u30bf\u30b9\u30af\u304c\u6b8b\u3063\u3066\u3044\u308b\u306e\u306b\u9032\u3081\u306a\u3044\u306e\u306a\u3089\u3001\u3084\u308b\u3053\u3068\u304c\u306a\u3044\u306e\u3067\u306f\u306a\u304f
            // \u4f55\u304b\u304c\u8a70\u307e\u3063\u3066\u3044\u308b\u3002\u7d42\u4e86\u3067\u306f\u306a\u304f**\u5f37\u5236\u5f15\u304d\u6238\u3057**\u3067\u5bfe\u51e6\u3059\u308b\u3002
            if (idleTicks > 20) {
              const revived = this.board.reviveStuck();
              if (revived > 0) {
                this.deps.bus.emit(
                  'system',
                  `${revived} \u4ef6\u306e\u30bf\u30b9\u30af\u304c\u9032\u3081\u306a\u3044\u72b6\u614b\u3060\u3063\u305f\u305f\u3081\u3001\u5f37\u5236\u7684\u306b\u518d\u6295\u5165\u3057\u3066\u4f5c\u696d\u3092\u7d9a\u3051\u307e\u3059`,
                  { level: 'warn' }
                );
                idleTicks = 0;
                continue;
              }
              // \u518d\u6295\u5165\u3067\u304d\u308b\u30bf\u30b9\u30af\u3082\u7121\u3044 = \u672a\u5b8c\u4e86\u306f failed \u3060\u3051\u3002
              // \u3053\u306e\u5834\u5408\u306f\u672c\u5f53\u306b\u9032\u3080\u5148\u304c\u306a\u3044\u306e\u3067\u629c\u3051\u308b\u304c\u3001**\u7406\u7531\u3092\u660e\u793a\u3059\u308b**\u3002
              if (!getSettings().neverStop.autoEscalate) {
                this.deps.bus.emit('system', '\u9032\u884c\u3067\u304d\u308b\u30bf\u30b9\u30af\u304c\u7121\u3044\u305f\u3081\u7d42\u4e86\u3057\u307e\u3059', {
                  level: 'warn'
                });
                break;
              }
              const stuck = this.board.all().filter((t) => t.state === 'failed');
              this.deps.bus.emit(
                'system',
                `\u9032\u884c\u3067\u304d\u308b\u30bf\u30b9\u30af\u304c\u3042\u308a\u307e\u305b\u3093\u3002\u5931\u6557\u3068\u3057\u3066\u8a18\u9332\u3055\u308c\u305f ${stuck.length} \u4ef6\u306f\u3001` +
                  `\u30bf\u30b9\u30af\u3092\u8ffd\u52a0\u6295\u5165\u3059\u308c\u3070\u518d\u958b\u3057\u307e\u3059\u3002`,
                { level: 'warn' }
              );
              break;
            }
          } else {
            idleTicks = 0;
          }
          await sleep(600, signal);
          continue;
        }

        idleTicks = 0;
        await pooledMap(batch, batch.length, async ({ agent, task }) => {
          await this.executeTask(agent, task, signal);
          return null;
        });
        this.notifyChange();
      }
    } finally {
      this.running = false;
      this.notifyChange();
      this.deps.bus.emit('system', 'スウォームを終了しました。');
    }
  }

  private async executeTask(agent: Agent, task: SwarmTask, signal: AbortSignal): Promise<void> {
    this.board.setState(task.id, 'running');
    agent.setTask(task.id, task.title);
    this.deps.bus.emit('task_state', `${agent.name} が「${task.title}」に着手`, {
      agentId: agent.id,
      agentName: agent.name,
      taskId: task.id
    });
    this.notifyChange();

    try {
      const context = this.board.completedSummary();
      const result = await agent.run(
        taskInstruction(task.title, task.description, context, task.progress),
        signal
      );
      const current = this.board.get(task.id);
      if (current && current.state === 'running') {
        // finish_task が呼ばれなかった場合も完了扱いにして前へ進める
        this.board.setState(task.id, 'done', truncate(result, 2000));
        this.deps.bus.emit('task_state', `「${task.title}」を完了として記録しました`, {
          agentId: agent.id,
          agentName: agent.name,
          taskId: task.id
        });
      }
    } catch (err) {
      if (isAbort(err) || signal.aborted) {
        this.board.setState(task.id, 'pending');
        return;
      }
      const msg = errorText(err);
      const incomplete = isIncompleteWork(err);

      if (incomplete) {
        // 失敗でなく「予算切れ」。途中成果をタスクに積んでから差し戻すと、
        // 次に取ったエージェントがゼロからでなく続きから再開できる。
        const partial = (err as IncompleteWorkError).partial;
        this.board.appendProgress(task.id, partial);
        log.info('swarm', `${agent.name} の予算切れ → 引き継ぎ: ${msg}`);
      } else {
        log.warn('swarm', `${agent.name} のタスク失敗: ${msg}`);
      }

      this.deps.bus.emit(
        'task_state',
        incomplete
          ? `「${task.title}」は未完成のまま予算切れ: ${msg}`
          : `「${task.title}」で問題が発生: ${msg}`,
        {
          agentId: agent.id,
          agentName: agent.name,
          taskId: task.id,
          level: 'warn'
        }
      );

      // 自動リトライ。以前は 3 回で failed にして**永久に見捨てていた**。
      // 上限を設定可能にし (既定 12)、0 で無制限にできるようにする。
      // さらに未完成 (予算切れ) はそもそも失敗でないので、
      // 試行回数を食わせずに必ず差し戻す。
      const maxAttempts = getSettings().neverStop.maxTaskAttempts;
      const mayRetry = incomplete || maxAttempts <= 0 || task.attempts < maxAttempts;
      if (mayRetry) {
        this.board.setState(task.id, 'pending');
        this.deps.bus.emit(
          'system',
          `「${task.title}」を再キューしました (試行 ${task.attempts})。作業は継続します。`,
          { level: 'warn' }
        );
      } else {
        // failed にしても黙って消さない。人間が見て判断できるように残す。
        this.board.setState(task.id, 'failed', `失敗 (${task.attempts} 回試行): ${msg}`);
        this.deps.bus.emit(
          'system',
          `「${task.title}」は ${task.attempts} 回試行しても完了できなかったため、` +
            `失敗として記録しました。neverStop.maxTaskAttempts を 0 にすると無制限に再試行します。`,
          { level: 'error' }
        );
      }
    } finally {
      agent.setTask(null, null);
      if (['thinking', 'working', 'consulting'].includes(agent.getState())) {
        agent.setState('idle');
      }
      this.notifyChange();
    }
  }

  /** 最終レビュー: 成果を確認し、不足があれば修正タスクを作る */
  private async runReview(signal: AbortSignal): Promise<void> {
    this.deps.bus.emit('system', '成果物のレビューを実施します…');
    const reviewer = this.spawn('レビュー');
    if (!reviewer) {
      return;
    }
    try {
      const summary = this.board.completedSummary(30, 6000);
      const res = await this.deps.client.complete(
        [
          { role: 'system', content: reviewerPrompt(this.objective ?? '') },
          {
            role: 'user',
            content:
              `完了したタスクの一覧です。\n${summary}\n\n` +
              '成果物を read_file / run_command で実際に確認し、不足やバグがあれば create_task で修正タスクを作ってください。' +
              '問題なければ「承認」と述べてください。'
          }
        ],
        { tools: this.deps.tools.schemas() },
        undefined,
        signal
      );

      // レビューがツールを要求した場合はエージェント経由で実行
      if (res.toolCalls.length > 0) {
        await reviewer.run(
          `完了タスクのレビューを行ってください。\n${summary}\n` +
            '実際にファイルを確認し、不足があれば create_task で修正タスクを登録してください。',
          signal,
          6
        );
      } else if (res.content) {
        this.deps.bus.emit('result', truncate(res.content, 2000), {
          agentId: reviewer.id,
          agentName: reviewer.name
        });
      }
    } catch (err) {
      if (!isAbort(err)) {
        log.warn('swarm', 'レビュー中にエラー', err);
      }
    }
  }

  /* ------------------------------ 停止・破棄 ------------------------------ */

  public async stop(): Promise<void> {
    if (!this.running && !this.controller) {
      return;
    }
    this.deps.bus.emit('system', 'スウォームの停止を要求しました…', { level: 'warn' });
    this.controller?.abort();
    this.board.cancelAll();
    for (const a of this.agents.values()) {
      a.setState('stopped');
    }
    try {
      await this.loopPromise;
    } catch {
      /* 停止時の例外は無視 */
    }
    this.running = false;
    this.controller = undefined;
    this.notifyChange();
  }

  public async reset(): Promise<void> {
    await this.stop();
    for (const a of this.agents.values()) {
      a.dispose();
    }
    this.agents.clear();
    this.board.clear();
    this.mailbox.clear();
    this.objective = null;
    this.startedAt = null;
    this.nameCounter = 0;
    this.notifyChange();
  }

  /** 稼働中でもタスクを追加投入できる (ユーザーからの追撃指示用) */
  public injectTask(title: string, description: string): SwarmTask {
    const t = this.board.create({ title, description });
    this.deps.bus.emit('task_created', `ユーザー指示によるタスク: ${t.title}`, { taskId: t.id });
    this.notifyChange();
    return t;
  }

  public dispose(): void {
    this.controller?.abort();
    for (const a of this.agents.values()) {
      a.dispose();
    }
    this.agents.clear();
    this.changeEmitter.dispose();
  }
}
