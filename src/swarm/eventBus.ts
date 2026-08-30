import * as vscode from 'vscode';
import { newId } from '../core/util';
import type { SwarmEvent, SwarmEventKind } from '../core/types';

/**
 * スウォームの全イベント (思考・会話・ツール利用・状態変化) を集約するバス。
 * UI はここを購読するだけで、エージェントの思考と相互会話を閲覧できる。
 *
 * 1000 体規模でも UI が破綻しないよう、リングバッファで保持件数を制限する。
 */
export class SwarmEventBus implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<SwarmEvent>();
  public readonly onEvent = this.emitter.event;

  private readonly buffer: SwarmEvent[] = [];
  private readonly capacity: number;

  constructor(capacity = 4000) {
    this.capacity = capacity;
  }

  public emit(
    kind: SwarmEventKind,
    text: string,
    extra: Partial<Omit<SwarmEvent, 'id' | 'kind' | 'at' | 'text'>> = {}
  ): SwarmEvent {
    const ev: SwarmEvent = {
      id: newId('ev'),
      kind,
      at: Date.now(),
      text,
      ...extra
    };
    this.buffer.push(ev);
    if (this.buffer.length > this.capacity) {
      this.buffer.splice(0, this.buffer.length - this.capacity);
    }
    this.emitter.fire(ev);
    return ev;
  }

  /** 直近のイベント (UI 初期化用) */
  public history(limit = 500): SwarmEvent[] {
    return this.buffer.slice(-limit);
  }

  public clear(): void {
    this.buffer.length = 0;
  }

  public dispose(): void {
    this.emitter.dispose();
  }
}

/**
 * 思考ストリームの差分を UI へ送る際、1 トークンごとに発火すると
 * 1000 体では大量のメッセージになるため、時間・文字数でまとめる。
 */
export class ThoughtCoalescer {
  private pending = '';
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly flushFn: (text: string) => void,
    private readonly intervalMs = 350,
    private readonly maxChars = 400
  ) {}

  public push(delta: string): void {
    this.pending += delta;
    if (this.pending.length >= this.maxChars) {
      this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.intervalMs);
    }
  }

  public flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.pending) {
      const text = this.pending;
      this.pending = '';
      this.flushFn(text);
    }
  }

  public dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pending = '';
  }
}
