import { log } from '../core/logger';
import { httpText } from '../core/http';
import { pooledMap, relativeTimeJa, truncate } from '../core/util';
import type { Freshness, SearchResultItem } from '../core/types';

/**
 * API キー不要の Web 検索。
 *
 * 複数の無料エンドポイントを並列に叩き、結果をマージ・重複排除する。
 * 鮮度指定 (hour = 直近1時間) に対応し、「1分前」レベルの最新情報も取得できる。
 *
 * - DuckDuckGo HTML (汎用)
 * - Bing HTML + freshness パラメータ (鮮度が効く)
 * - Google News RSS (分単位の pubDate 付き。最新ニュースに強い)
 * - Hacker News Algolia API (技術系の分単位検索)
 * - Wikipedia API (定義・背景)
 */

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#x2F;/g, '/')
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCharCode(parseInt(d, 10)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

function stripTags(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/[ \t\u00a0]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normalizeUrl(raw: string): string | undefined {
  try {
    let u = raw.trim();
    if (u.startsWith('//')) {
      u = `https:${u}`;
    }
    // DuckDuckGo のリダイレクトを解く
    const ddg = u.match(/uddg=([^&]+)/);
    if (ddg) {
      u = decodeURIComponent(ddg[1]);
    }
    // Bing のリダイレクトを解く
    if (/bing\.com\/ck\/a/.test(u)) {
      const m = u.match(/[?&]u=a1([^&]+)/);
      if (m) {
        try {
          const b64 = m[1].replace(/-/g, '+').replace(/_/g, '/');
          const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
          u = Buffer.from(pad, 'base64').toString('utf-8');
        } catch {
          /* そのまま */
        }
      }
    }
    const parsed = new URL(u);
    if (!/^https?:$/.test(parsed.protocol)) {
      return undefined;
    }
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return undefined;
  }
}

/* ------------------------------ 各プロバイダ ------------------------------ */

async function searchDuckDuckGo(
  query: string,
  freshness: Freshness,
  signal?: AbortSignal
): Promise<SearchResultItem[]> {
  const dfMap: Record<Freshness, string> = {
    any: '',
    hour: 'd',
    day: 'd',
    week: 'w',
    month: 'm'
  };
  const df = dfMap[freshness];
  const url =
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}` +
    (df ? `&df=${df}` : '');
  const html = await httpText(url, { timeoutMs: 15000, retries: 1, signal });
  const out: SearchResultItem[] = [];
  const re =
    /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>)?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const link = normalizeUrl(m[1]);
    if (!link) {
      continue;
    }
    out.push({
      title: stripTags(m[2]).slice(0, 300),
      url: link,
      snippet: stripTags(m[3] ?? '').slice(0, 800),
      source: 'duckduckgo'
    });
    if (out.length >= 20) {
      break;
    }
  }
  return out;
}

async function searchBing(
  query: string,
  freshness: Freshness,
  signal?: AbortSignal
): Promise<SearchResultItem[]> {
  // Bing の freshness: Day / Week / Month。直近1時間は sortby=Date で近似する
  const map: Record<Freshness, string> = {
    any: '',
    hour: '&filters=ex1%3a%22ez5%22&qft=+sortbydate%3d"1"',
    day: '&filters=ex1%3a%22ez1%22',
    week: '&filters=ex1%3a%22ez2%22',
    month: '&filters=ex1%3a%22ez3%22'
  };
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&count=20${map[freshness]}`;
  const html = await httpText(url, { timeoutMs: 15000, retries: 1, signal });
  const out: SearchResultItem[] = [];
  const re = /<li class="b_algo"[\s\S]*?<h2>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<\/li>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const link = normalizeUrl(m[1]);
    if (!link) {
      continue;
    }
    const block = m[0];
    const snipMatch =
      block.match(/<p[^>]*class="[^"]*b_lineclamp[^"]*"[^>]*>([\s\S]*?)<\/p>/i) ??
      block.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    out.push({
      title: stripTags(m[2]).slice(0, 300),
      url: link,
      snippet: stripTags(snipMatch?.[1] ?? '').slice(0, 800),
      source: 'bing'
    });
    if (out.length >= 20) {
      break;
    }
  }
  return out;
}

/** Google News RSS: pubDate が分単位で入るため「1分前」の判定が可能 */
async function searchGoogleNews(
  query: string,
  signal?: AbortSignal
): Promise<SearchResultItem[]> {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(
    query
  )}&hl=ja&gl=JP&ceid=JP:ja`;
  const xml = await httpText(url, { timeoutMs: 15000, retries: 1, signal });
  const out: SearchResultItem[] = [];
  const items = xml.split(/<item>/i).slice(1);
  for (const raw of items) {
    const title = raw.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? '';
    const link = raw.match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? '';
    const pub = raw.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1];
    const desc = raw.match(/<description>([\s\S]*?)<\/description>/i)?.[1] ?? '';
    const normalized = normalizeUrl(decodeEntities(link));
    if (!normalized) {
      continue;
    }
    out.push({
      title: stripTags(title).slice(0, 300),
      url: normalized,
      snippet: stripTags(desc).slice(0, 600),
      publishedAt: pub ? new Date(pub).toISOString() : undefined,
      source: 'google-news'
    });
    if (out.length >= 20) {
      break;
    }
  }
  return out;
}

/** Hacker News: created_at_i で秒単位フィルタが可能 */
async function searchHackerNews(
  query: string,
  freshness: Freshness,
  signal?: AbortSignal
): Promise<SearchResultItem[]> {
  const now = Math.floor(Date.now() / 1000);
  const windowSec: Record<Freshness, number> = {
    any: 0,
    hour: 3600,
    day: 86400,
    week: 604800,
    month: 2592000
  };
  const w = windowSec[freshness];
  const filter = w > 0 ? `&numericFilters=created_at_i>${now - w}` : '';
  const endpoint = w > 0 ? 'search_by_date' : 'search';
  const url = `https://hn.algolia.com/api/v1/${endpoint}?query=${encodeURIComponent(
    query
  )}&hitsPerPage=15${filter}`;
  const text = await httpText(url, { timeoutMs: 12000, retries: 1, signal });
  const data = JSON.parse(text) as {
    hits?: {
      title?: string;
      story_title?: string;
      url?: string;
      story_url?: string;
      objectID?: string;
      created_at?: string;
      story_text?: string;
      comment_text?: string;
    }[];
  };
  const out: SearchResultItem[] = [];
  for (const h of data.hits ?? []) {
    const title = h.title ?? h.story_title ?? '';
    const link =
      normalizeUrl(h.url ?? h.story_url ?? '') ??
      (h.objectID ? `https://news.ycombinator.com/item?id=${h.objectID}` : undefined);
    if (!title || !link) {
      continue;
    }
    out.push({
      title: title.slice(0, 300),
      url: link,
      snippet: stripTags(h.story_text ?? h.comment_text ?? '').slice(0, 600),
      publishedAt: h.created_at,
      source: 'hackernews'
    });
  }
  return out;
}

async function searchWikipedia(query: string, signal?: AbortSignal): Promise<SearchResultItem[]> {
  const url =
    `https://ja.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=4&srsearch=` +
    encodeURIComponent(query);
  const text = await httpText(url, { timeoutMs: 10000, retries: 1, signal });
  const data = JSON.parse(text) as {
    query?: { search?: { title: string; snippet: string; timestamp?: string }[] };
  };
  return (data.query?.search ?? []).map((s) => ({
    title: s.title,
    url: `https://ja.wikipedia.org/wiki/${encodeURIComponent(s.title)}`,
    snippet: stripTags(s.snippet).slice(0, 500),
    publishedAt: s.timestamp,
    source: 'wikipedia'
  }));
}

/* ------------------------------ 統合検索 ------------------------------ */

export interface SearchOptions {
  freshness?: Freshness;
  maxResults?: number;
  fetchContent?: boolean;
  signal?: AbortSignal;
}

/** URL 本文を取得して先頭を抜き出す */
export async function fetchPageText(
  url: string,
  maxChars = 4000,
  signal?: AbortSignal
): Promise<string> {
  try {
    const html = await httpText(url, { timeoutMs: 15000, retries: 1, signal });
    // 本文らしい領域を優先
    const main =
      html.match(/<main[\s\S]*?<\/main>/i)?.[0] ??
      html.match(/<article[\s\S]*?<\/article>/i)?.[0] ??
      html;
    return truncate(stripTags(main), maxChars);
  } catch (err) {
    log.debug('search', `本文取得に失敗: ${url}`, err);
    return '';
  }
}

export async function webSearch(
  query: string,
  opts: SearchOptions = {}
): Promise<SearchResultItem[]> {
  const freshness = opts.freshness ?? 'any';
  const max = opts.maxResults ?? 8;
  const signal = opts.signal;

  const providers: Promise<SearchResultItem[]>[] = [
    searchDuckDuckGo(query, freshness, signal).catch((e) => {
      log.debug('search', 'ddg 失敗', e);
      return [];
    }),
    searchBing(query, freshness, signal).catch((e) => {
      log.debug('search', 'bing 失敗', e);
      return [];
    }),
    searchGoogleNews(query, signal).catch((e) => {
      log.debug('search', 'gnews 失敗', e);
      return [];
    }),
    searchHackerNews(query, freshness, signal).catch((e) => {
      log.debug('search', 'hn 失敗', e);
      return [];
    })
  ];
  if (freshness === 'any') {
    providers.push(
      searchWikipedia(query, signal).catch((e) => {
        log.debug('search', 'wikipedia 失敗', e);
        return [];
      })
    );
  }

  const settled = await Promise.all(providers);
  const merged: SearchResultItem[] = [];
  const seen = new Set<string>();

  // 鮮度優先モードでは、日時が新しいものを前に出す
  const flat = settled.flat();
  const scored = flat.map((item, i) => {
    let score = -i * 0.001;
    if (freshness !== 'any' && item.publishedAt) {
      const age = Date.now() - Date.parse(item.publishedAt);
      if (Number.isFinite(age)) {
        // 新しいほど高スコア (1時間以内を強く優遇)
        score += Math.max(0, 100 - age / 60000);
      }
    }
    if (item.source === 'google-news' && freshness !== 'any') {
      score += 5;
    }
    return { item, score };
  });
  if (freshness !== 'any') {
    scored.sort((a, b) => b.score - a.score);
  }

  for (const { item } of scored) {
    const key = item.url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    merged.push(item);
    if (merged.length >= max) {
      break;
    }
  }

  if (opts.fetchContent) {
    const targets = merged.slice(0, Math.min(5, merged.length));
    await pooledMap(targets, 4, async (item) => {
      item.content = await fetchPageText(item.url, 3000, signal);
      return null;
    });
  }

  return merged;
}

/** モデルに渡すためのテキスト整形 */
export function formatSearchResults(query: string, items: SearchResultItem[]): string {
  if (items.length === 0) {
    return `検索「${query}」の結果は0件でした。別のキーワードを試してください。`;
  }
  const now = new Date().toISOString();
  const lines: string[] = [
    `検索クエリ: ${query}`,
    `取得時刻 (UTC): ${now}`,
    `件数: ${items.length}`,
    ''
  ];
  items.forEach((it, i) => {
    lines.push(`### [${i + 1}] ${it.title}`);
    lines.push(`URL: ${it.url}`);
    if (it.publishedAt) {
      const rel = relativeTimeJa(it.publishedAt);
      lines.push(`公開: ${it.publishedAt}${rel ? ` (${rel})` : ''}`);
    }
    if (it.source) {
      lines.push(`取得元: ${it.source}`);
    }
    if (it.snippet) {
      lines.push(`概要: ${it.snippet}`);
    }
    if (it.content) {
      lines.push(`本文抜粋:\n${truncate(it.content, 1800)}`);
    }
    lines.push('');
  });
  return lines.join('\n');
}
