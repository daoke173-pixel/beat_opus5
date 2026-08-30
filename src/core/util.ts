import { randomUUID } from 'crypto';

export function newId(prefix = ''): string {
  const id = randomUUID().replace(/-/g, '').slice(0, 12);
  return prefix ? `${prefix}_${id}` : id;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AbortError());
      return;
    }
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new AbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class AbortError extends Error {
  constructor(message = 'aborted') {
    super(message);
    this.name = 'AbortError';
  }
}

export function isAbort(err: unknown): boolean {
  return (
    err instanceof AbortError ||
    (typeof err === 'object' &&
      err !== null &&
      'name' in err &&
      (err as { name?: string }).name === 'AbortError')
  );
}

export function truncate(text: string, max: number, tail = '\n…(省略)'): string {
  if (text.length <= max) {
    return text;
  }
  return text.slice(0, max) + tail;
}

/** ざっくりしたトークン概算 (日本語混在を考慮した控えめな見積り) */
export function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  let ascii = 0;
  let wide = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) < 128) {
      ascii++;
    } else {
      wide++;
    }
  }
  return Math.ceil(ascii / 4 + wide / 1.4);
}

export function safeJsonParse<T>(text: string, fallback: T): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

/**
 * モデルが JSON をコードフェンスや前置き付きで返すことがあるため、
 * 最初に現れる完全な JSON オブジェクト / 配列を抽出する。
 */
export function extractJson(text: string): unknown | undefined {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates: string[] = [];
  if (fenced?.[1]) {
    candidates.push(fenced[1].trim());
  }
  candidates.push(text.trim());

  for (const cand of candidates) {
    const direct = tryParse(cand);
    if (direct !== undefined) {
      return direct;
    }
    const sliced = sliceBalanced(cand);
    if (sliced !== undefined) {
      const parsed = tryParse(sliced);
      if (parsed !== undefined) {
        return parsed;
      }
    }
  }
  return undefined;
}

function tryParse(text: string): unknown | undefined {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function sliceBalanced(text: string): string | undefined {
  const startIdx = text.search(/[[{]/);
  if (startIdx < 0) {
    return undefined;
  }
  const open = text[startIdx];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) {
        esc = false;
      } else if (ch === '\\') {
        esc = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === open) {
      depth++;
    } else if (ch === close) {
      depth--;
      if (depth === 0) {
        return text.slice(startIdx, i + 1);
      }
    }
  }
  return undefined;
}

/** 並列度を制限しながら非同期処理を流す簡易プール */
export async function pooledMap<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = new Array(Math.min(Math.max(1, limit), items.length || 1))
    .fill(0)
    .map(async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) {
          return;
        }
        results[idx] = await fn(items[idx], idx);
      }
    });
  await Promise.all(workers);
  return results;
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) {
    return '0 B';
  }
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 相対時刻を日本語で表す (「1分前」など) */
export function relativeTimeJa(iso: string | number | undefined): string {
  if (iso === undefined) {
    return '';
  }
  const t = typeof iso === 'number' ? iso : Date.parse(iso);
  if (!Number.isFinite(t)) {
    return '';
  }
  const diff = Date.now() - t;
  if (diff < 0) {
    return 'たった今';
  }
  const sec = Math.floor(diff / 1000);
  if (sec < 60) {
    return `${sec}秒前`;
  }
  const min = Math.floor(sec / 60);
  if (min < 60) {
    return `${min}分前`;
  }
  const hour = Math.floor(min / 60);
  if (hour < 24) {
    return `${hour}時間前`;
  }
  const day = Math.floor(hour / 24);
  if (day < 30) {
    return `${day}日前`;
  }
  const month = Math.floor(day / 30);
  if (month < 12) {
    return `${month}か月前`;
  }
  return `${Math.floor(month / 12)}年前`;
}
