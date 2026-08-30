import { newId, truncate } from '../core/util';
import type { SwarmTask, TaskState } from '../core/types';

export interface CreateTaskInput {
  title: string;
  description: string;
  parentTaskId?: string | null;
  dependsOn?: string[];
  depth?: number;
  /** 外部指定 ID (オーケストレータの t1 等) */
  externalId?: string;
}

/**
 * タスクボード。依存関係を考慮して、実行可能なタスクだけを払い出す。
 * 1000 体が同時に取りに来ても衝突しないよう、払い出し時に即 assigned にする。
 */
export class TaskBoard {
  private readonly tasks = new Map<string, SwarmTask>();
  /** 外部 ID → 内部 ID */
  private readonly aliases = new Map<string, string>();

  public create(input: CreateTaskInput): SwarmTask {
    const id = newId('task');
    const now = Date.now();
    const task: SwarmTask = {
      id,
      title: truncate(input.title || '(無題タスク)', 200, ''),
      description: input.description ?? '',
      state: 'pending',
      assignedTo: null,
      parentTaskId: input.parentTaskId ?? null,
      dependsOn: (input.dependsOn ?? [])
        .map((d) => this.aliases.get(d) ?? d)
        .filter((d) => d !== id),
      createdAt: now,
      updatedAt: now,
      attempts: 0,
      depth: input.depth ?? 0
    };
    this.tasks.set(id, task);
    if (input.externalId) {
      this.aliases.set(input.externalId, id);
    }
    return task;
  }

  public get(id: string): SwarmTask | undefined {
    return this.tasks.get(id) ?? this.tasks.get(this.aliases.get(id) ?? '');
  }

  public all(): SwarmTask[] {
    return [...this.tasks.values()];
  }

  public setState(id: string, state: TaskState, result?: string): SwarmTask | undefined {
    const t = this.get(id);
    if (!t) {
      return undefined;
    }
    t.state = state;
    t.updatedAt = Date.now();
    if (result !== undefined) {
      t.result = result;
    }
    return t;
  }

  /**
   * 途中成果を積む (引き継ぎ用)。
   *
   * エージェントの予算が尽きて未完成のままタスクを差し戻すとき、
   * ここまでの成果を残しておかないと、次に取ったエージェントが
   * ゼロからやり直すことになる。それでは前進が積み上がらず、
   * 「何度やっても終わらない」= 事実上の停止になる。
   */
  public appendProgress(id: string, partial: string): SwarmTask | undefined {
    const t = this.get(id);
    if (!t || !partial.trim()) {
      return t;
    }
    const prev = t.progress ?? '';
    const merged = `${prev}\n${partial.trim()}`.trim();
    // 無制限に積むと入力過大の原因になるので上限を設ける。
    //
    // ここで `truncate` を使ってはいけない。あれは
    //   (a) 先頭を残す → 引き継ぎで必要なのは**直近**の成果である
    //   (b) 末尾に注記を足すので、結果が max を超える
    // という二重に不適な挙動になる。末尾を残し、長さも厳密に守る。
    const LIMIT = 12000;
    t.progress =
      merged.length <= LIMIT
        ? merged
        : `…(前略)\n${merged.slice(merged.length - LIMIT + 8)}`;
    t.updatedAt = Date.now();
    return t;
  }

  /** 依存が全て done なら実行可能 */
  private isReady(t: SwarmTask): boolean {
    if (t.state !== 'pending') {
      return false;
    }
    return t.dependsOn.every((depId) => {
      const dep = this.get(depId);
      // 未知の依存は無視 (計画ミスで永久停止しないように)
      return !dep || dep.state === 'done' || dep.state === 'cancelled' || dep.state === 'failed';
    });
  }

  /** 実行可能なタスクを 1 件取得して assigned にする */
  public claim(agentId: string): SwarmTask | undefined {
    for (const t of this.tasks.values()) {
      if (this.isReady(t)) {
        t.state = 'assigned';
        t.assignedTo = agentId;
        t.attempts++;
        t.updatedAt = Date.now();
        return t;
      }
    }
    return undefined;
  }

  /** 実行可能タスク数 (スケジューラの増員判断に使う) */
  public readyCount(): number {
    let n = 0;
    for (const t of this.tasks.values()) {
      if (this.isReady(t)) {
        n++;
      }
    }
    return n;
  }

  public pendingCount(): number {
    let n = 0;
    for (const t of this.tasks.values()) {
      if (t.state === 'pending' || t.state === 'assigned' || t.state === 'running') {
        n++;
      }
    }
    return n;
  }

  public isAllSettled(): boolean {
    for (const t of this.tasks.values()) {
      if (t.state !== 'done' && t.state !== 'failed' && t.state !== 'cancelled') {
        return false;
      }
    }
    return true;
  }

  /**
   * デッドロック解消: pending のまま依存が満たされないタスクの依存を切る。
   * これにより「相互依存で全員停止」を防ぎ、自動で作業が再開される。
   */
  public breakDeadlocks(): SwarmTask[] {
    const stuck: SwarmTask[] = [];
    const running = [...this.tasks.values()].some(
      (t) => t.state === 'assigned' || t.state === 'running'
    );
    if (running) {
      return stuck;
    }
    for (const t of this.tasks.values()) {
      if (t.state === 'pending' && !this.isReady(t)) {
        t.dependsOn = [];
        t.updatedAt = Date.now();
        stuck.push(t);
      }
    }
    return stuck;
  }

  /**
   * 進めなくなったタスクを強制的に再投入する。
   *
   * `breakDeadlocks` は「依存が満たされない pending」だけを対象にするが、
   * assigned / running のまま取り残されたタスク (担当エージェントが
   * 予算切れや例外で消えた場合) は救えない。それらも pending へ戻す。
   * ここを救わないと、やることが残っているのにスウォームが終了する。
   *
   * @returns 再投入した件数
   */
  public reviveStuck(): number {
    let n = 0;
    for (const t of this.tasks.values()) {
      if (t.state === 'assigned' || t.state === 'running') {
        t.state = 'pending';
        t.assignedTo = null;
        t.dependsOn = [];
        t.updatedAt = Date.now();
        n++;
      } else if (t.state === 'pending' && t.dependsOn.length > 0) {
        t.dependsOn = [];
        t.updatedAt = Date.now();
        n++;
      }
    }
    return n;
  }

  /** 未完了タスクをまとめてキャンセル */
  public cancelAll(): void {
    for (const t of this.tasks.values()) {
      if (t.state === 'pending' || t.state === 'assigned' || t.state === 'running') {
        t.state = 'cancelled';
        t.updatedAt = Date.now();
      }
    }
  }

  public clear(): void {
    this.tasks.clear();
    this.aliases.clear();
  }

  /** 完了済み成果の要約 (後続タスクの文脈として渡す) */
  public completedSummary(limit = 12, maxChars = 3000): string {
    const done = [...this.tasks.values()]
      .filter((t) => t.state === 'done' && t.result)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
    if (done.length === 0) {
      return '';
    }
    const text = done
      .map((t) => `- [完了] ${t.title}: ${truncate(t.result ?? '', 300, '…')}`)
      .join('\n');
    return truncate(text, maxChars);
  }
}
