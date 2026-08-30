import * as vscode from 'vscode';

export type LogLevel = 'error' | 'warn' | 'info' | 'debug' | 'trace';

const ORDER: Record<LogLevel, number> = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
  trace: 4
};

/**
 * 出力チャネルへのロガー。VS Code に依存しないテストのため、
 * チャネルは遅延生成する。
 */
class Logger {
  private channel: vscode.OutputChannel | undefined;
  private level: LogLevel = 'info';

  public init(): void {
    if (!this.channel) {
      this.channel = vscode.window.createOutputChannel('Qwen3.8 Max');
    }
    this.refreshLevel();
  }

  public refreshLevel(): void {
    const cfg = vscode.workspace.getConfiguration('qwen38max');
    this.level = cfg.get<LogLevel>('log.level', 'info');
  }

  public show(): void {
    this.channel?.show(true);
  }

  public dispose(): void {
    this.channel?.dispose();
    this.channel = undefined;
  }

  private write(level: LogLevel, scope: string, msg: unknown, ...rest: unknown[]): void {
    if (ORDER[level] > ORDER[this.level]) {
      return;
    }
    const ts = new Date().toISOString().replace('T', ' ').replace('Z', '');
    const text = [msg, ...rest]
      .map((v) => {
        if (typeof v === 'string') {
          return v;
        }
        if (v instanceof Error) {
          return `${v.message}\n${v.stack ?? ''}`;
        }
        try {
          return JSON.stringify(v);
        } catch {
          return String(v);
        }
      })
      .join(' ');
    const line = `[${ts}] [${level.toUpperCase()}] [${scope}] ${text}`;
    this.channel?.appendLine(line);
  }

  public error(scope: string, msg: unknown, ...rest: unknown[]): void {
    this.write('error', scope, msg, ...rest);
  }
  public warn(scope: string, msg: unknown, ...rest: unknown[]): void {
    this.write('warn', scope, msg, ...rest);
  }
  public info(scope: string, msg: unknown, ...rest: unknown[]): void {
    this.write('info', scope, msg, ...rest);
  }
  public debug(scope: string, msg: unknown, ...rest: unknown[]): void {
    this.write('debug', scope, msg, ...rest);
  }
  public trace(scope: string, msg: unknown, ...rest: unknown[]): void {
    this.write('trace', scope, msg, ...rest);
  }
}

export const log = new Logger();
