/**
 * LM Studio / LM Studio Bionic 連携。
 *
 * ## なぜ専用のバックエンドにするのか
 *
 * LM Studio は OpenAI 互換サーバーを立てるので、原理的には
 * `backend: custom` + `customBaseUrl` で使える。しかし実際には
 * 利用者が次の 3 つを手で正しく埋めない限り動かない。
 *
 *   1. ベース URL (既定は `http://127.0.0.1:1234/v1`)
 *   2. **モデル識別子** (LM Studio 側でロード中のモデル名と完全一致が必要)
 *   3. サーバーが起動していること
 *
 * とくに 2 が事故になりやすい。モデル名が違うと LM Studio は 404 を返し、
 * 上位には「接続に失敗」としか見えない。ここを自動化する。
 *
 * `/v1/models` を問い合わせれば**ロード済みのモデル名は機械的に分かる**。
 * 人間に転記させる必要はない。
 *
 * ## Bionic について
 *
 * 「LM Studio Bionic」は LM Studio が出したエージェント用アプリで、
 * 推論の口は LM Studio 本体と同じ OpenAI 互換サーバーである。
 * したがって本モジュールは Bionic 利用時にもそのまま機能する。
 * Bionic 側でポートを変えている場合は `lmStudioBaseUrl` で指定する。
 */

import { log } from '../core/logger';
import { httpRequest } from '../core/http';

/** LM Studio の既定ポート (公式ドキュメントの既定値) */
export const LMSTUDIO_DEFAULT_BASE = 'http://127.0.0.1:1234/v1';

/**
 * 探索するベース URL の候補。
 *
 * 利用者が `localhost` を使う場合と `127.0.0.1` を使う場合があり、
 * IPv6 環境では前者が `::1` に解決されて繋がらないことがある。
 * また Bionic / LM Studio でポートを変えている例もあるため、
 * よく使われるものを順に試す。
 */
function candidates(configured: string): string[] {
  const list: string[] = [];
  const push = (u: string): void => {
    const norm = normalizeBaseUrl(u);
    if (norm && !list.includes(norm)) {
      list.push(norm);
    }
  };
  // 明示設定を最優先 (利用者の指定を勝手に無視しない)
  if (configured.trim()) {
    push(configured);
  }
  push(LMSTUDIO_DEFAULT_BASE);
  push('http://localhost:1234/v1');
  return list;
}

/**
 * ベース URL を `/v1` 終端に正規化する。
 *
 * 利用者は `http://127.0.0.1:1234` と書くことも
 * `http://127.0.0.1:1234/v1/` と書くこともある。どちらでも動くべきである。
 * ここを厳しくすると「設定したのに繋がらない」事故になる。
 */
export function normalizeBaseUrl(raw: string): string {
  let u = (raw ?? '').trim();
  if (!u) {
    return '';
  }
  // スキーム省略を許す (127.0.0.1:1234 のような入力)
  if (!/^https?:\/\//i.test(u)) {
    u = `http://${u}`;
  }
  u = u.replace(/\/+$/, '');
  if (!/\/v1$/i.test(u)) {
    u = `${u}/v1`;
  }
  return u;
}

export interface LmStudioProbe {
  baseUrl: string;
  /** ロード済み (= 即時に使える) モデル識別子 */
  models: string[];
}

/**
 * 指定のベース URL に LM Studio がいるか調べ、モデル一覧を取る。
 *
 * 失敗は例外にせず undefined を返す。呼び出し元は候補を順に試すため、
 * ここで投げると「1 個目が駄目なら全滅」になってしまう。
 */
export async function probeLmStudio(
  baseUrl: string,
  timeoutMs = 1500,
  signal?: AbortSignal
): Promise<LmStudioProbe | undefined> {
  const base = normalizeBaseUrl(baseUrl);
  if (!base) {
    return undefined;
  }
  try {
    const res = await httpRequest(`${base}/models`, { timeoutMs, signal });
    if (!res.ok) {
      log.debug('lmstudio', `${base}/models が ${res.status} を返しました`);
      return undefined;
    }
    const body = (await res.json()) as { data?: { id?: string }[] };
    const models = (body.data ?? [])
      .map((m) => (m.id ?? '').trim())
      .filter((id) => id.length > 0);
    return { baseUrl: base, models };
  } catch (err) {
    log.debug('lmstudio', `${base} への接続に失敗`, err);
    return undefined;
  }
}

/**
 * 起動中の LM Studio を探す。候補を順に試して最初に応答したものを返す。
 */
export async function findLmStudio(
  configuredBaseUrl = '',
  signal?: AbortSignal
): Promise<LmStudioProbe | undefined> {
  for (const base of candidates(configuredBaseUrl)) {
    const hit = await probeLmStudio(base, 1500, signal);
    if (hit) {
      log.info(
        'lmstudio',
        `LM Studio を検出しました: ${hit.baseUrl} (モデル ${hit.models.length} 件)`
      );
      return hit;
    }
  }
  return undefined;
}

/**
 * 使うモデルを選ぶ。
 *
 * 優先順位:
 *   1. 利用者が明示指定したモデル (一覧に無くても尊重する。
 *      LM Studio は JIT ロードでき、一覧に出ないモデルも指定可能なため)
 *   2. Qwen 系 (本拡張のプロンプトは Qwen 前提の調整が入っている)
 *   3. 埋め込み専用モデルを除いた最初のもの
 */
export function pickLmStudioModel(models: string[], preferred = ''): string | undefined {
  const want = (preferred ?? '').trim();
  if (want) {
    return want;
  }
  // 埋め込みモデルは会話に使えないので候補から外す。
  // これを混ぜると「繋がったのに支離滅裂」という分かりにくい不具合になる。
  const usable = models.filter((m) => !/embed|bge-|e5-|gte-|reranker/i.test(m));
  const qwen = usable.find((m) => /qwen/i.test(m));
  return qwen ?? usable[0];
}
