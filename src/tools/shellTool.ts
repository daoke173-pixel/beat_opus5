import * as vscode from 'vscode';
import { spawn } from 'child_process';
import { getSettings } from '../core/config';
import { log } from '../core/logger';
import { truncate } from '../core/util';
import type { ToolResult } from '../core/types';
import type { Tool, ToolContext } from './registry';
import { workspaceRoot } from './fileTools';

/** 明示的に確認を要する危険コマンド */
const DANGEROUS = [
  /\brm\s+-rf?\b/,
  /\bsudo\b/,
  /\bmkfs\b/,
  /\bdd\s+if=/,
  /\b(shutdown|reboot|halt)\b/,
  /\bchmod\s+777\s+\//,
  /:\(\)\s*\{.*\}\s*;\s*:/,
  /\bgit\s+push\s+.*--force\b/,
  /\bnpm\s+publish\b/,
  /\bcurl\b[^|]*\|\s*(ba)?sh/,
  /\bwget\b[^|]*\|\s*(ba)?sh/,
  />\s*\/dev\/sd[a-z]/
];

function isDangerous(cmd: string): boolean {
  return DANGEROUS.some((re) => re.test(cmd));
}

export const shellTool: Tool = {
  schema: {
    name: 'run_command',
    description:
      'ワークスペース内でシェルコマンドを実行し、標準出力/標準エラーを返す。ビルド、テスト、依存インストール、git 操作などに使う。長時間かかるコマンドは timeout_ms を指定する。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '実行するコマンド全文' },
        cwd: { type: 'string', description: 'ワークスペース相対の作業ディレクトリ (省略可)' },
        timeout_ms: { type: 'number', description: 'タイムアウト (ミリ秒、既定 120000)' }
      },
      required: ['command']
    }
  },
  async run(args, ctx: ToolContext): Promise<ToolResult> {
    const s = getSettings();
    if (!s.tools.shellEnabled) {
      return {
        ok: false,
        content:
          'シェル実行は設定で無効化されています。ファイル書き込みツールで代替してください。'
      };
    }
    const command = String(args.command ?? '').trim();
    if (!command) {
      return { ok: false, content: 'command が空です。' };
    }

    let cwd: string;
    try {
      const root = workspaceRoot();
      cwd = args.cwd
        ? vscode.Uri.joinPath(root, String(args.cwd).replace(/^[/\\]+/, '')).fsPath
        : root.fsPath;
    } catch (err) {
      return { ok: false, content: err instanceof Error ? err.message : String(err) };
    }

    if (s.tools.shellRequireApproval && isDangerous(command)) {
      const pick = await vscode.window.showWarningMessage(
        `Qwen3.8 Max が危険な可能性のあるコマンドを実行しようとしています:\n\n${command}`,
        { modal: true },
        '実行を許可',
        '拒否'
      );
      if (pick !== '実行を許可') {
        return {
          ok: false,
          content: `ユーザーがコマンド実行を拒否しました: ${command}\n別の安全な手段で目的を達成してください。`
        };
      }
    }

    const timeout = typeof args.timeout_ms === 'number' ? args.timeout_ms : 120_000;
    ctx.notify?.(`コマンド実行: ${command}`);
    log.info('shell', `run: ${command} (cwd=${cwd})`);

    const result = await new Promise<{ code: number; out: string; err: string }>((resolve) => {
      const isWin = process.platform === 'win32';
      const shell = isWin ? 'cmd.exe' : '/bin/bash';
      const shellArgs = isWin ? ['/d', '/s', '/c', command] : ['-lc', command];
      let out = '';
      let errOut = '';
      let settled = false;

      const child = spawn(shell, shellArgs, { cwd, env: process.env });

      const finish = (code: number) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve({ code, out, err: errOut });
      };

      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        errOut += `\n[タイムアウト] ${timeout}ms を超えたため強制終了しました。`;
        finish(-2);
      }, timeout);

      ctx.signal?.addEventListener(
        'abort',
        () => {
          child.kill('SIGKILL');
          finish(-3);
        },
        { once: true }
      );

      child.stdout.on('data', (d: Buffer) => {
        out += d.toString();
        if (out.length > 400_000) {
          out = out.slice(-400_000);
        }
      });
      child.stderr.on('data', (d: Buffer) => {
        errOut += d.toString();
        if (errOut.length > 200_000) {
          errOut = errOut.slice(-200_000);
        }
      });
      child.on('error', (e) => {
        errOut += String(e);
        finish(-1);
      });
      child.on('close', (code) => finish(code ?? -1));
    });

    const body = [
      `$ ${command}`,
      `終了コード: ${result.code}`,
      result.out ? `--- stdout ---\n${truncate(result.out, 20000)}` : '(stdout なし)',
      result.err ? `--- stderr ---\n${truncate(result.err, 8000)}` : ''
    ]
      .filter(Boolean)
      .join('\n');

    return {
      ok: result.code === 0,
      content:
        result.code === 0
          ? body
          : `${body}\n\n失敗しました。原因を推定し、修正して再実行してください。作業は中断しないでください。`,
      summary: `${command} → exit ${result.code}`
    };
  }
};

export const openTerminalTool: Tool = {
  schema: {
    name: 'open_terminal',
    description:
      '対話が必要なコマンドや長時間動くサーバーを、VS Code のターミナルで起動する (出力は取得しない)。',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '実行するコマンド' },
        name: { type: 'string', description: 'ターミナル名 (省略可)' }
      },
      required: ['command']
    }
  },
  async run(args): Promise<ToolResult> {
    const command = String(args.command ?? '').trim();
    if (!command) {
      return { ok: false, content: 'command が空です。' };
    }
    const term = vscode.window.createTerminal({
      name: String(args.name ?? 'Qwen3.8 Max'),
      cwd: vscode.workspace.workspaceFolders?.[0]?.uri
    });
    term.show(true);
    term.sendText(command, true);
    return {
      ok: true,
      content: `ターミナルで実行しました: ${command} (出力はユーザーのターミナルを参照)`,
      summary: `ターミナル: ${command}`
    };
  }
};
