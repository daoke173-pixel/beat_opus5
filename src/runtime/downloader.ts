import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { pipeline } from 'stream/promises';
import { Readable } from 'stream';
import { log } from '../core/logger';
import { httpRequest } from '../core/http';
import { formatBytes } from '../core/util';

export interface ProgressReport {
  (message: string, percent?: number): void;
}

/** 拡張機能が使うホームディレクトリ (グローバルストレージ外にも共有できる場所) */
export function qwenHome(): string {
  const override = process.env.QWEN38MAX_HOME;
  if (override) {
    return override;
  }
  return path.join(os.homedir(), '.qwen38max');
}

export function binDir(): string {
  return path.join(qwenHome(), 'bin');
}

export function modelsDir(): string {
  return path.join(qwenHome(), 'models');
}

export async function ensureDir(dir: string): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * レジューム対応のファイルダウンロード。
 * 途中で失敗しても `.part` から再開でき、初回セットアップの失敗に強い。
 */
export async function downloadFile(
  url: string,
  dest: string,
  onProgress?: ProgressReport,
  signal?: AbortSignal
): Promise<void> {
  await ensureDir(path.dirname(dest));
  const part = `${dest}.part`;
  let existingBytes = 0;
  if (await exists(part)) {
    existingBytes = (await fsp.stat(part)).size;
  }

  const headers: Record<string, string> = {};
  if (existingBytes > 0) {
    headers.Range = `bytes=${existingBytes}-`;
  }

  const res = await httpRequest(url, { headers, signal, timeoutMs: 0, retries: 3 });
  if (!res.ok && res.status !== 206) {
    // Range 非対応でエラーになった場合は最初から取り直す
    if (existingBytes > 0) {
      await fsp.rm(part, { force: true });
      return downloadFile(url, dest, onProgress, signal);
    }
    throw new Error(`ダウンロード失敗 HTTP ${res.status}: ${url}`);
  }
  if (existingBytes > 0 && res.status === 200) {
    // サーバーが Range を無視 → 先頭から書き直す
    await fsp.rm(part, { force: true });
    existingBytes = 0;
  }

  const totalHeader = res.headers.get('content-length');
  const total = totalHeader ? parseInt(totalHeader, 10) + existingBytes : 0;
  let received = existingBytes;
  let lastTick = 0;

  if (!res.body) {
    throw new Error('レスポンスボディがありません');
  }

  const nodeStream = Readable.fromWeb(res.body as never);
  nodeStream.on('data', (chunk: Buffer) => {
    received += chunk.length;
    const now = Date.now();
    if (now - lastTick > 400) {
      lastTick = now;
      const pct = total > 0 ? (received / total) * 100 : undefined;
      onProgress?.(
        `${path.basename(dest)} ${formatBytes(received)}${total ? ` / ${formatBytes(total)}` : ''}`,
        pct
      );
    }
  });

  const out = fs.createWriteStream(part, { flags: existingBytes > 0 ? 'a' : 'w' });
  await pipeline(nodeStream, out);
  await fsp.rename(part, dest);
  onProgress?.(`${path.basename(dest)} ダウンロード完了 (${formatBytes(received)})`, 100);
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function execCapture(
  cmd: string,
  args: string[],
  opts: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {}
): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: { ...process.env, ...(opts.env ?? {}) },
        shell: false
      });
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: String(err) });
      return;
    }

    const finish = (code: number) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      resolve({ code, stdout, stderr });
    };

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          child.kill('SIGKILL');
          finish(-2);
        }, opts.timeoutMs)
      : undefined;

    opts.signal?.addEventListener(
      'abort',
      () => {
        child.kill('SIGKILL');
        finish(-3);
      },
      { once: true }
    );

    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      stderr += String(err);
      finish(-1);
    });
    child.on('close', (code) => finish(code ?? -1));
  });
}

/** コマンドが PATH 上に存在するか */
export async function commandExists(cmd: string): Promise<boolean> {
  const probe = process.platform === 'win32' ? 'where' : 'which';
  const res = await execCapture(probe, [cmd], { timeoutMs: 6000 });
  return res.code === 0 && res.stdout.trim().length > 0;
}

/** 拡張機能が管理する bin ディレクトリ内の実行ファイル解決 */
export async function localBinary(name: string): Promise<string | undefined> {
  const exe = process.platform === 'win32' ? `${name}.exe` : name;
  const direct = path.join(binDir(), exe);
  if (await exists(direct)) {
    return direct;
  }
  // 展開されたアーカイブ内を 3 階層まで探す
  const found = await findFileShallow(binDir(), exe, 3);
  return found;
}

async function findFileShallow(
  dir: string,
  fileName: string,
  depth: number
): Promise<string | undefined> {
  if (depth < 0 || !(await exists(dir))) {
    return undefined;
  }
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const e of entries) {
    if (e.isFile() && e.name === fileName) {
      return path.join(dir, e.name);
    }
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      const r = await findFileShallow(path.join(dir, e.name), fileName, depth - 1);
      if (r) {
        return r;
      }
    }
  }
  return undefined;
}

/** zip / tar.gz を展開する (OS 標準ツールを使用) */
export async function extractArchive(archive: string, destDir: string): Promise<void> {
  await ensureDir(destDir);
  const lower = archive.toLowerCase();
  if (lower.endsWith('.zip')) {
    if (process.platform === 'win32') {
      const ps = `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${destDir}' -Force`;
      const r = await execCapture('powershell', ['-NoProfile', '-Command', ps], {
        timeoutMs: 600_000
      });
      if (r.code !== 0) {
        throw new Error(`zip 展開に失敗: ${r.stderr || r.stdout}`);
      }
      return;
    }
    const r = await execCapture('unzip', ['-o', archive, '-d', destDir], { timeoutMs: 600_000 });
    if (r.code !== 0) {
      throw new Error(`unzip に失敗: ${r.stderr || r.stdout}`);
    }
    return;
  }
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz') || lower.endsWith('.tar')) {
    const r = await execCapture('tar', ['-xf', archive, '-C', destDir], { timeoutMs: 600_000 });
    if (r.code !== 0) {
      throw new Error(`tar 展開に失敗: ${r.stderr || r.stdout}`);
    }
    return;
  }
  throw new Error(`未対応のアーカイブ形式: ${archive}`);
}

export async function chmodExec(file: string): Promise<void> {
  if (process.platform === 'win32') {
    return;
  }
  try {
    await fsp.chmod(file, 0o755);
  } catch (err) {
    log.warn('downloader', `chmod 失敗: ${file}`, err);
  }
}
