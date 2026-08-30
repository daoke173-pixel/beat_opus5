import { getSettings } from '../core/config';
import type { Freshness, ToolResult } from '../core/types';
import type { Tool, ToolContext } from './registry';
import { fetchPageText, formatSearchResults, webSearch } from './webSearch';

/**
 * Web 検索ツール。API キー不要。
 * freshness="hour" を指定すると直近1時間 (数分前) の情報を優先取得する。
 */
export const webSearchTool: Tool = {
  schema: {
    name: 'web_search',
    description:
      'インターネットを検索して最新情報を取得する。API キーは不要。最新ニュースやリリース直後の情報を調べる場合は freshness に "hour" や "day" を指定すると、数分前の情報まで取得できる。事実確認・バージョン確認・最新仕様の調査に必ず使うこと。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '検索クエリ' },
        freshness: {
          type: 'string',
          enum: ['any', 'hour', 'day', 'week', 'month'],
          description:
            '情報の鮮度。"hour" は直近1時間 (1分前の情報も含む)。最新情報が必要な場合に指定する。'
        },
        max_results: { type: 'number', description: '取得件数 (既定は設定値)' },
        fetch_content: {
          type: 'boolean',
          description: '上位ページの本文も取得するか (既定は設定値)'
        }
      },
      required: ['query']
    }
  },
  async run(args, ctx: ToolContext): Promise<ToolResult> {
    const s = getSettings();
    if (!s.search.enabled) {
      return {
        ok: false,
        content: 'Web 検索は設定で無効化されています。既知の知識で作業を続行してください。'
      };
    }
    const query = String(args.query ?? '').trim();
    if (!query) {
      return { ok: false, content: 'query が空です。' };
    }
    const freshness = (
      typeof args.freshness === 'string' ? args.freshness : s.search.freshnessDefault
    ) as Freshness;
    const maxResults =
      typeof args.max_results === 'number' ? args.max_results : s.search.maxResults;
    const fetchContent =
      typeof args.fetch_content === 'boolean' ? args.fetch_content : s.search.fetchPageContent;

    ctx.notify?.(`Web 検索: ${query} (鮮度: ${freshness})`);

    const items = await webSearch(query, {
      freshness,
      maxResults,
      fetchContent,
      signal: ctx.signal
    });

    return {
      ok: items.length > 0,
      content: formatSearchResults(query, items),
      summary: `検索「${query}」 ${items.length} 件`
    };
  }
};

export const fetchUrlTool: Tool = {
  schema: {
    name: 'fetch_url',
    description: '指定 URL の本文テキストを取得する。ドキュメントや記事を精読する際に使う。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '取得する URL' },
        max_chars: { type: 'number', description: '最大取得文字数 (既定 8000)' }
      },
      required: ['url']
    }
  },
  async run(args, ctx: ToolContext): Promise<ToolResult> {
    const url = String(args.url ?? '').trim();
    if (!/^https?:\/\//i.test(url)) {
      return { ok: false, content: 'http/https の URL を指定してください。' };
    }
    const max = typeof args.max_chars === 'number' ? args.max_chars : 8000;
    ctx.notify?.(`URL 取得: ${url}`);
    const text = await fetchPageText(url, max, ctx.signal);
    if (!text) {
      return {
        ok: false,
        content: `${url} の本文を取得できませんでした。別の URL や web_search を試してください。`
      };
    }
    return {
      ok: true,
      content: `${url} の本文 (先頭 ${text.length} 文字):\n\n${text}`,
      summary: `取得: ${url}`
    };
  }
};

/** 現在時刻ツール: 「1分前」の判断に必要な基準時刻をモデルへ与える */
export const currentTimeTool: Tool = {
  schema: {
    name: 'current_time',
    description:
      '現在の日時を取得する。最新情報の鮮度を判断する基準として、Web 検索の前後で使う。',
    parameters: { type: 'object', properties: {} }
  },
  async run(): Promise<ToolResult> {
    const now = new Date();
    const jst = new Intl.DateTimeFormat('ja-JP', {
      timeZone: 'Asia/Tokyo',
      dateStyle: 'full',
      timeStyle: 'medium'
    }).format(now);
    return {
      ok: true,
      content: `現在時刻 (UTC ISO): ${now.toISOString()}\n現在時刻 (JST): ${jst}\nUnix秒: ${Math.floor(
        now.getTime() / 1000
      )}`,
      summary: '現在時刻取得'
    };
  }
};
