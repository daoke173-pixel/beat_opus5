import { log } from '../core/logger';
import { httpJson, httpRequest } from '../core/http';

/**
 * HuggingFace の公開 API を叩く薄いラッパー。
 * 認証不要の公開エンドポイントのみを使うため、APIキーは一切不要。
 */

const HF_API = 'https://huggingface.co/api';

interface HfSibling {
  rfilename?: string;
}

interface HfModelInfo {
  id?: string;
  siblings?: HfSibling[];
  gated?: boolean | string;
  tags?: string[];
  downloads?: number;
  likes?: number;
  cardData?: { license?: string };
}

export interface HfRepoFiles {
  repo: string;
  /** GGUF ファイルのみ (パス付き) */
  ggufFiles: string[];
  /** 全ファイル数 */
  totalFiles: number;
  gated: boolean;
  license?: string;
}

/**
 * リポジトリ内の GGUF ファイル一覧を取得する。
 * ユーザーが repo だけを指定した場合に、実在するファイルから選ばせるために使う。
 */
export async function listRepoGgufFiles(
  repo: string,
  signal?: AbortSignal
): Promise<HfRepoFiles> {
  const url = `${HF_API}/models/${encodeURI(repo)}`;
  const info = await httpJson<HfModelInfo>(url, { timeoutMs: 20_000, retries: 2, signal });
  const files = (info.siblings ?? [])
    .map((s) => s.rfilename ?? '')
    .filter((f) => f.length > 0);
  return {
    repo,
    ggufFiles: files.filter((f) => /\.gguf$/i.test(f)),
    totalFiles: files.length,
    gated: Boolean(info.gated) && info.gated !== 'false',
    license: info.cardData?.license
  };
}

export interface HfSearchHit {
  repo: string;
  downloads: number;
  likes: number;
  gated: boolean;
  license?: string;
}

/**
 * GGUF 形式で配布されているモデルを検索する。
 * `library=gguf` で絞ることで、ローカル実行できるものだけが返る。
 */
export async function searchGgufModels(
  query: string,
  limit = 25,
  signal?: AbortSignal
): Promise<HfSearchHit[]> {
  const params = new URLSearchParams({
    search: query,
    library: 'gguf',
    sort: 'downloads',
    direction: '-1',
    limit: String(Math.min(100, Math.max(1, limit)))
  });
  const url = `${HF_API}/models?${params.toString()}`;
  try {
    const list = await httpJson<HfModelInfo[]>(url, {
      timeoutMs: 20_000,
      retries: 2,
      signal
    });
    return (Array.isArray(list) ? list : [])
      .map((m) => ({
        repo: m.id ?? '',
        downloads: m.downloads ?? 0,
        likes: m.likes ?? 0,
        gated: Boolean(m.gated) && m.gated !== 'false',
        license: m.cardData?.license
      }))
      .filter((m) => m.repo.length > 0);
  } catch (err) {
    log.warn('hf', 'GGUF 検索に失敗', err);
    return [];
  }
}

/**
 * ファイルの実サイズを HEAD で取得する (ダウンロード前の容量確認用)。
 * 取得できない場合は 0 を返す。
 */
export async function headFileSize(
  repo: string,
  file: string,
  signal?: AbortSignal
): Promise<number> {
  const url = ggufDownloadUrl(repo, file);
  try {
    const res = await httpRequest(url, { method: 'HEAD', timeoutMs: 15_000, signal });
    // HF は実体を CDN にリダイレクトするが、fetch は follow するので
    // 最終レスポンスの content-length が実サイズになる。
    const len = res.headers.get('content-length');
    // LFS ファイルは x-linked-size に本来のサイズが入ることがある
    const linked = res.headers.get('x-linked-size');
    const n = parseInt(linked ?? len ?? '0', 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch (err) {
    log.debug('hf', `サイズ取得に失敗: ${repo}/${file}`, err);
    return 0;
  }
}

/** GGUF の直接ダウンロード URL */
export function ggufDownloadUrl(repo: string, file: string): string {
  const encodedFile = file
    .split('/')
    .map((p) => encodeURIComponent(p))
    .join('/');
  return `https://huggingface.co/${encodeURI(repo)}/resolve/main/${encodedFile}?download=true`;
}

/**
 * 分割 GGUF (`-00001-of-00003.gguf`) の全シャードを列挙する。
 * llama.cpp は 1 個目を指定すれば残りを自動で読むが、
 * ファイル自体は全部ダウンロードしておく必要がある。
 */
export function shardFilesFor(first: string, all: string[]): string[] {
  const m = first.match(/^(.*)-(\d{5})-of-(\d{5})\.gguf$/i);
  if (!m) {
    return [first];
  }
  const prefix = m[1];
  const total = parseInt(m[3], 10);
  const found = all.filter((f) => {
    const mm = f.match(/^(.*)-(\d{5})-of-(\d{5})\.gguf$/i);
    return mm !== null && mm[1] === prefix && parseInt(mm[3], 10) === total;
  });
  return found.length > 0 ? found.slice().sort((a, b) => a.localeCompare(b)) : [first];
}
