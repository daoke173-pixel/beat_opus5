import type { ToolResult, ToolSchema } from '../core/types';
import { log } from '../core/logger';
import { safeJsonParse } from '../core/util';

export interface ToolContext {
  /** 呼び出し元エージェント (スウォーム時) */
  agentId?: string;
  agentName?: string;
  taskId?: string;
  signal?: AbortSignal;
  /** UI へ通知するためのフック */
  notify?: (text: string, level?: 'info' | 'warn' | 'error') => void;
}

export interface Tool {
  schema: ToolSchema;
  /** 危険操作かどうか (承認フローの対象) */
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  public register(tool: Tool): void {
    this.tools.set(tool.schema.name, tool);
  }

  public unregister(name: string): void {
    this.tools.delete(name);
  }

  public get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  public has(name: string): boolean {
    return this.tools.has(name);
  }

  public schemas(only?: string[]): ToolSchema[] {
    const all = [...this.tools.values()].map((t) => t.schema);
    if (!only) {
      return all;
    }
    return all.filter((s) => only.includes(s.name));
  }

  public names(): string[] {
    return [...this.tools.keys()];
  }

  /** ツールを実行。例外は必ず ToolResult に変換して返す (モデルが停止しないように) */
  public async execute(
    name: string,
    rawArgs: string,
    ctx: ToolContext
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        ok: false,
        content: `ツール "${name}" は存在しません。利用可能: ${this.names().join(', ')}`,
        summary: `未知のツール: ${name}`
      };
    }
    const args = safeJsonParse<Record<string, unknown>>(rawArgs, {});
    try {
      const res = await tool.run(args, ctx);
      log.debug('tools', `${name} -> ok=${res.ok}`);
      return res;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn('tools', `${name} 実行エラー: ${msg}`);
      return {
        ok: false,
        content:
          `ツール "${name}" の実行に失敗しました: ${msg}\n` +
          '別の手段や引数で再試行してください。作業は中断しないでください。',
        summary: `${name} 失敗: ${msg.slice(0, 120)}`
      };
    }
  }
}
