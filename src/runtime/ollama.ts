import * as path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { log } from '../core/logger';
import { httpJson, httpRequest } from '../core/http';
import { sleep } from '../core/util';
import {
  binDir,
  chmodExec,
  commandExists,
  downloadFile,
  ensureDir,
  execCapture,
  extractArchive,
  localBinary,
  qwenHome,
  ProgressReport
} from './downloader';

const OLLAMA_HOST = '127.0.0.1';
const OLLAMA_PORT = 11434;
export const OLLAMA_BASE = `http://${OLLAMA_HOST}:${OLLAMA_PORT}`;

/** Ollama の公式リリース資産 (無料・OSS) */
function ollamaAssetUrl(): string | undefined {
  const plat = process.platform;
  const arch = process.arch;
  const base = 'https://github.com/ollama/ollama/releases/latest/download';
  if (plat === 'linux') {
    if (arch === 'x64') {
      return `${base}/ollama-linux-amd64.tgz`;
    }
    if (arch === 'arm64') {
      return `${base}/ollama-linux-arm64.tgz`;
    }
    return undefined;
  }
  if (plat === 'darwin') {
    return `${base}/Ollama-darwin.zip`;
  }
  if (plat === 'win32') {
    if (arch === 'arm64') {
      return `${base}/ollama-windows-arm64.zip`;
    }
    return `${base}/ollama-windows-amd64.zip`;
  }
  return undefined;
}

export async function isOllamaServing(timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await httpRequest(`${OLLAMA_BASE}/api/tags`, { timeoutMs });
    return res.ok;
  } catch {
    return false;
  }
}

/** ollama 実行ファイルの場所を解決 (PATH → 拡張機能管理 bin) */
export async function resolveOllamaBinary(): Promise<string | undefined> {
  if (await commandExists('ollama')) {
    return 'ollama';
  }
  return await localBinary('ollama');
}

/** Ollama 本体を端末内にダウンロードして配置する */
export async function installOllama(
  onProgress: ProgressReport,
  signal?: AbortSignal
): Promise<string> {
  const url = ollamaAssetUrl();
  if (!url) {
    throw new Error(
      `この環境 (${process.platform}/${process.arch}) 向けの Ollama 配布物が見つかりません。llama.cpp バックエンドを使用します。`
    );
  }
  const dir = binDir();
  await ensureDir(dir);
  const archive = path.join(qwenHome(), 'downloads', path.basename(url));
  onProgress('Ollama ランタイムをダウンロード中…', 0);
  await downloadFile(url, archive, onProgress, signal);
  onProgress('Ollama を展開中…');
  await extractArchive(archive, dir);

  const bin = await localBinary('ollama');
  if (!bin) {
    throw new Error('Ollama の展開後に実行ファイルが見つかりませんでした');
  }
  await chmodExec(bin);
  onProgress('Ollama の準備が完了しました');
  return bin;
}

let serverProc: ChildProcess | undefined;

/** ollama serve をバックグラウンドで起動する */
export async function startOllamaServer(bin: string, signal?: AbortSignal): Promise<void> {
  if (await isOllamaServing()) {
    return;
  }
  log.info('ollama', `serve を起動: ${bin}`);
  serverProc = spawn(bin, ['serve'], {
    detached: process.platform !== 'win32',
    stdio: 'ignore',
    env: { ...process.env, OLLAMA_HOST: `${OLLAMA_HOST}:${OLLAMA_PORT}` }
  });
  serverProc.unref?.();

  for (let i = 0; i < 60; i++) {
    if (signal?.aborted) {
      throw new Error('中断されました');
    }
    if (await isOllamaServing()) {
      log.info('ollama', 'serve 起動完了');
      return;
    }
    await sleep(500, signal);
  }
  throw new Error('Ollama サーバーの起動を確認できませんでした');
}

export function stopOllamaServer(): void {
  if (serverProc && !serverProc.killed) {
    try {
      serverProc.kill('SIGTERM');
    } catch (err) {
      log.warn('ollama', 'serve 停止に失敗', err);
    }
  }
  serverProc = undefined;
}

interface TagsResponse {
  models?: {
    name?: string;
    model?: string;
    size?: number;
    modified_at?: string;
    details?: { parameter_size?: string; quantization_level?: string; family?: string };
  }[];
}

export async function listOllamaModels(): Promise<string[]> {
  return (await listOllamaModelsDetailed()).map((m) => m.name);
}

/** Ollama に入っているモデルの詳細 (サイズ・更新日時・量子化) */
export interface OllamaModelEntry {
  name: string;
  sizeBytes: number;
  modifiedAt: number;
  detail: string;
}

/**
 * サイズや量子化まで含めた一覧を取得する。
 * モデル管理 UI で「何がどれだけ容量を使っているか」を出すために使う。
 */
export async function listOllamaModelsDetailed(): Promise<OllamaModelEntry[]> {
  try {
    const data = await httpJson<TagsResponse>(`${OLLAMA_BASE}/api/tags`, { timeoutMs: 8000 });
    return (data.models ?? [])
      .map((m) => {
        const name = m.name ?? m.model ?? '';
        const parts = [m.details?.parameter_size, m.details?.quantization_level].filter(Boolean);
        return {
          name,
          sizeBytes: typeof m.size === 'number' ? m.size : 0,
          modifiedAt: m.modified_at ? Date.parse(m.modified_at) || 0 : 0,
          detail: parts.join(' / ')
        };
      })
      .filter((m) => m.name.length > 0);
  } catch (err) {
    log.debug('ollama', 'モデル一覧取得に失敗', err);
    return [];
  }
}

/**
 * Ollama からモデルを削除して容量を空ける。
 * 削除は取り消せないため、呼び出し側で必ず確認を取ること。
 */
export async function deleteOllamaModel(tag: string): Promise<void> {
  const res = await httpRequest(`${OLLAMA_BASE}/api/delete`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: tag }),
    timeoutMs: 30_000
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`モデル削除に失敗 HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  log.info('ollama', `モデルを削除: ${tag}`);
}

/** 指定タグが Ollama に存在するか */
export async function hasOllamaModel(tag: string): Promise<boolean> {
  const list = await listOllamaModels();
  return list.includes(tag);
}

/**
 * モデルの重みを取得する。/api/pull のストリーミング進捗を購読して UI に流す。
 */
export async function pullOllamaModel(
  tag: string,
  onProgress: ProgressReport,
  signal?: AbortSignal
): Promise<void> {
  onProgress(`${tag} の重みを取得中…`, 0);
  const res = await httpRequest(`${OLLAMA_BASE}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: tag, stream: true }),
    signal,
    timeoutMs: 0
  });
  if (!res.ok || !res.body) {
    throw new Error(`モデル取得に失敗 HTTP ${res.status}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) {
        continue;
      }
      try {
        const ev = JSON.parse(line) as {
          status?: string;
          completed?: number;
          total?: number;
          error?: string;
        };
        if (ev.error) {
          throw new Error(ev.error);
        }
        const pct =
          ev.total && ev.completed ? Math.min(100, (ev.completed / ev.total) * 100) : undefined;
        onProgress(`${tag}: ${ev.status ?? '取得中'}`, pct);
      } catch (err) {
        if (err instanceof Error && err.message && !err.message.startsWith('Unexpected')) {
          throw err;
        }
      }
    }
  }
  onProgress(`${tag} の取得が完了しました`, 100);
}

/** ollama create でカスタムモデル名を作る (未使用時も将来用に保持) */
export async function ollamaVersion(bin: string): Promise<string> {
  const r = await execCapture(bin, ['--version'], { timeoutMs: 8000 });
  return (r.stdout || r.stderr).trim();
}
