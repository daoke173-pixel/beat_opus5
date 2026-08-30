import { log } from './logger';
import { AbortError, isAbort, sleep } from './util';

export interface HttpOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** リトライ回数 (指数バックオフ) */
  retries?: number;
}

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

function mergeSignals(
  external: AbortSignal | undefined,
  timeoutMs: number | undefined
): { signal: AbortSignal; cleanup: () => void } {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  external?.addEventListener('abort', onAbort, { once: true });
  let timer: NodeJS.Timeout | undefined;
  if (timeoutMs && timeoutMs > 0) {
    timer = setTimeout(() => ctrl.abort(), timeoutMs);
  }
  if (external?.aborted) {
    ctrl.abort();
  }
  return {
    signal: ctrl.signal,
    cleanup: () => {
      external?.removeEventListener('abort', onAbort);
      if (timer) {
        clearTimeout(timer);
      }
    }
  };
}

export async function httpRequest(url: string, opts: HttpOptions = {}): Promise<Response> {
  const retries = opts.retries ?? 0;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const { signal, cleanup } = mergeSignals(opts.signal, opts.timeoutMs ?? 60_000);
    try {
      const res = await fetch(url, {
        method: opts.method ?? 'GET',
        headers: {
          'User-Agent': DEFAULT_UA,
          ...(opts.headers ?? {})
        },
        body: opts.body,
        signal,
        redirect: 'follow'
      });
      cleanup();
      return res;
    } catch (err) {
      cleanup();
      if (opts.signal?.aborted) {
        throw new AbortError();
      }
      lastErr = err;
      if (attempt < retries) {
        const wait = Math.min(8000, 400 * 2 ** attempt);
        log.debug('http', `retry ${attempt + 1}/${retries} after ${wait}ms: ${url}`);
        await sleep(wait, opts.signal);
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

export async function httpJson<T>(url: string, opts: HttpOptions = {}): Promise<T> {
  const res = await httpRequest(url, {
    ...opts,
    headers: { Accept: 'application/json', ...(opts.headers ?? {}) }
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`HTTP ${res.status} ${res.statusText}: ${text.slice(0, 500)}`);
  }
  return (await res.json()) as T;
}

export async function httpText(url: string, opts: HttpOptions = {}): Promise<string> {
  const res = await httpRequest(url, opts);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText}`);
  }
  return await res.text();
}

/**
 * Server-Sent Events を行単位で読み出す非同期イテレータ。
 * OpenAI 互換の `data: {...}` 形式を前提とし、`[DONE]` で終了する。
 */
export async function* sseStream(
  res: Response,
  signal?: AbortSignal
): AsyncGenerator<string, void, void> {
  if (!res.body) {
    throw new Error('レスポンスボディがありません');
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    while (true) {
      if (signal?.aborted) {
        throw new AbortError();
      }
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const rawLine = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (!rawLine) {
          continue;
        }
        if (rawLine.startsWith(':')) {
          continue;
        }
        const line = rawLine.startsWith('data:') ? rawLine.slice(5).trim() : rawLine.trim();
        if (!line) {
          continue;
        }
        if (line === '[DONE]') {
          return;
        }
        yield line;
      }
    }
    const tail = buffer.trim();
    if (tail) {
      const line = tail.startsWith('data:') ? tail.slice(5).trim() : tail;
      if (line && line !== '[DONE]') {
        yield line;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch (err) {
      if (!isAbort(err)) {
        log.trace('http', 'reader cancel failed', err);
      }
    }
  }
}
