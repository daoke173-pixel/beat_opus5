import { newId, truncate } from '../core/util';

export interface AgentMessage {
  id: string;
  from: string;
  fromName: string;
  /** 宛先エージェント ID。null は全体宛 (ブロードキャスト) */
  to: string | null;
  toName: string | null;
  subject: string;
  body: string;
  at: number;
  /** 返信要求かどうか */
  expectsReply: boolean;
  replyToId?: string;
}

/**
 * エージェント間のメッセージ受け渡し。
 * 各エージェントは自分の受信箱を作業開始時にドレインし、
 * プロンプトへ「仲間からの連絡」として差し込む。
 */
export class Mailbox {
  private readonly inboxes = new Map<string, AgentMessage[]>();
  private readonly broadcast: AgentMessage[] = [];
  /** 各エージェントがブロードキャストをどこまで読んだか */
  private readonly broadcastCursor = new Map<string, number>();

  public register(agentId: string): void {
    if (!this.inboxes.has(agentId)) {
      this.inboxes.set(agentId, []);
    }
    if (!this.broadcastCursor.has(agentId)) {
      // 新規参加者は過去ログの直近だけ見る
      this.broadcastCursor.set(agentId, Math.max(0, this.broadcast.length - 5));
    }
  }

  public unregister(agentId: string): void {
    this.inboxes.delete(agentId);
    this.broadcastCursor.delete(agentId);
  }

  public send(msg: Omit<AgentMessage, 'id' | 'at'>): AgentMessage {
    const full: AgentMessage = { ...msg, id: newId('msg'), at: Date.now() };
    if (full.to === null) {
      this.broadcast.push(full);
      if (this.broadcast.length > 500) {
        this.broadcast.splice(0, this.broadcast.length - 500);
      }
    } else {
      const box = this.inboxes.get(full.to);
      if (box) {
        box.push(full);
        if (box.length > 100) {
          box.splice(0, box.length - 100);
        }
      } else {
        // 宛先不明はブロードキャストに落とす (メッセージを失わない)
        this.broadcast.push(full);
      }
    }
    return full;
  }

  /** 受信箱を読み出して空にする */
  public drain(agentId: string): AgentMessage[] {
    const direct = this.inboxes.get(agentId) ?? [];
    const taken = direct.splice(0, direct.length);

    const cursor = this.broadcastCursor.get(agentId) ?? this.broadcast.length;
    const bcast = this.broadcast.slice(cursor).filter((m) => m.from !== agentId);
    this.broadcastCursor.set(agentId, this.broadcast.length);

    return [...taken, ...bcast].sort((a, b) => a.at - b.at);
  }

  public peekCount(agentId: string): number {
    const direct = (this.inboxes.get(agentId) ?? []).length;
    const cursor = this.broadcastCursor.get(agentId) ?? this.broadcast.length;
    return direct + Math.max(0, this.broadcast.length - cursor);
  }

  public clear(): void {
    this.inboxes.clear();
    this.broadcast.length = 0;
    this.broadcastCursor.clear();
  }

  /** プロンプトに差し込むためのテキスト整形 */
  public static format(messages: AgentMessage[]): string {
    if (messages.length === 0) {
      return '';
    }
    const lines = ['# 仲間からの連絡'];
    for (const m of messages) {
      const scope = m.to === null ? '全体宛' : 'あなた宛';
      lines.push(
        `- [${scope}] ${m.fromName} 「${m.subject}」: ${truncate(m.body, 700, '…')}` +
          (m.expectsReply ? ' (返信が求められています)' : '')
      );
    }
    lines.push(
      '',
      '必要なら send_message で返信してください。ただし返信待ちで作業を止めないこと。'
    );
    return lines.join('\n');
  }
}
