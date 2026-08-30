import type { ModelRef } from '../core/types';
import { MODEL_CATALOG } from './modelCatalog';
import { deserializeRef } from './modelRef';

/**
 * 「そのモデルが実際に扱えるコンテキスト長」を推定する純粋関数群。
 *
 * なぜ必要か:
 *   既定の `runtime.contextSize` は Qwen3.8-27B のネイティブ窓 262,144 に
 *   合わせてある。ところがユーザーが窓の小さいモデル (例: Phi-4 = 16,384) に
 *   切り替えると、その値のまま
 *     - Ollama へ `num_ctx: 262144`
 *     - llama.cpp へ `-c 262144`
 *   を渡してしまい、KV キャッシュを 16 倍要求して起動失敗・メモリ枯渇を招く。
 *
 *   そこで「設定値」と「モデルの実力」の**小さい方**を採用する。
 *   モデルが不明な場合は設定値を尊重する (勝手に絞ると Qwen3.8 が損をするため)。
 */

/** 判定できなかったときに使う保守的な既定値 */
export const FALLBACK_CONTEXT = 32768;

/**
 * ModelRef からネイティブコンテキスト長を推定する。
 * 判定できない場合は undefined (= 設定値をそのまま使う)。
 */
export function nativeContextFor(ref: ModelRef | undefined): number | undefined {
  if (!ref) {
    return undefined;
  }

  if (ref.kind === 'ollama') {
    const tag = normalize(ref.tag);
    if (!tag) {
      return undefined;
    }
    const hit = MODEL_CATALOG.find(
      (e) => e.nativeContext && normalize(e.ollamaTag) === tag
    );
    return hit?.nativeContext ?? contextFromName(tag);
  }

  // GGUF: ファイル名 → リポジトリ名 の順に照合する
  // (ファイル名の方が量子化まで含んでいて具体的なため)
  const file = normalize(ref.file);
  const repo = normalize(ref.repo);
  if (!file && !repo) {
    return undefined;
  }
  const hit = MODEL_CATALOG.find((e) => {
    if (!e.nativeContext || !e.gguf) {
      return false;
    }
    // カタログの file はサブディレクトリを含むことがあるので basename でも比較する
    const catFile = normalize(e.gguf.file);
    if (file && (catFile === file || basename(catFile) === basename(file))) {
      return true;
    }
    return Boolean(repo && normalize(e.gguf.repo) === repo);
  });
  // 名前から系列を推定する (カタログ外のモデル・任意の GGUF 向け)
  return hit?.nativeContext ?? contextFromName(file || repo);
}

function normalize(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

function basename(path: string): string {
  const parts = path.split('/');
  return parts[parts.length - 1] ?? path;
}

/**
 * モデル名の断片から既知のコンテキスト長を引く。
 * 過大に見積もると起動失敗につながるため、控えめな値を返す。
 */
export function contextFromName(rawName: string): number | undefined {
  const n = rawName.toLowerCase();

  // 判定は「より具体的なものを先に」評価する
  const rules: [RegExp, number][] = [
    // Qwen3.8 系は 262,144 (YaRN で 1M まで拡張可)
    [/qwen3[._]?8|qwen3_5|qwen35/, 262144],
    [/qwen3/, 32768],
    [/qwen2[._]?5/, 32768],
    [/qwen2/, 32768],
    // Llama 3.x は 128K
    [/llama-?3\.[123]|llama3\.[123]|llama-?3_[123]/, 131072],
    [/llama-?3/, 8192],
    [/gemma-?3/, 131072],
    [/gemma-?2/, 8192],
    [/deepseek-?r1/, 131072],
    [/deepseek/, 65536],
    [/devstral/, 131072],
    [/mistral-?small/, 32768],
    [/mixtral/, 32768],
    [/mistral/, 32768],
    [/phi-?4/, 16384],
    [/phi-?3/, 131072],
    [/command-?r/, 131072],
    [/nomic-embed/, 8192]
  ];
  for (const [re, ctx] of rules) {
    if (re.test(n)) {
      return ctx;
    }
  }
  return undefined;
}

/**
 * 実際にランタイムへ渡すコンテキスト長を決める。
 *
 * - モデルの窓が判明していれば `min(設定値, モデルの窓)`
 * - 不明なら設定値をそのまま使う
 * - 下限 2,048 は割らない (これを下回ると会話が成立しない)
 */
export function effectiveContextSize(
  configured: number,
  nativeLimit: number | undefined
): number {
  const base = Number.isFinite(configured) && configured > 0 ? configured : FALLBACK_CONTEXT;
  if (!nativeLimit || !Number.isFinite(nativeLimit) || nativeLimit <= 0) {
    return Math.max(2048, base);
  }
  return Math.max(2048, Math.min(base, nativeLimit));
}

/**
 * 設定文字列 (`runtime.selectedModel`) から直接ネイティブ窓を引く。
 * 呼び出し側が ModelRef を組み立てる必要をなくすための薄いラッパー。
 * 未選択 (自動選択) の場合は undefined = 設定値をそのまま尊重する。
 */
export function nativeContextForSelection(selected: string | undefined): number | undefined {
  const raw = (selected ?? '').trim();
  if (!raw) {
    return undefined;
  }
  return nativeContextFor(deserializeRef(raw));
}

/**
 * 設定とモデル選択から、実際に使うコンテキスト長を 1 回で求める。
 *
 * `getSettings().runtime` をそのまま渡せるようにしてあるので、
 * 呼び出し側 (qwenClient / runtimeManager / compactor) が
 * 別々の計算をしてズレることがない。
 */
export function resolveContextSize(runtime: {
  contextSize: number;
  selectedModel: string;
}): { size: number; nativeLimit: number | undefined; clamped: boolean } {
  const nativeLimit = nativeContextForSelection(runtime.selectedModel);
  const size = effectiveContextSize(runtime.contextSize, nativeLimit);
  return { size, nativeLimit, clamped: size < runtime.contextSize };
}

/**
 * 設定値がモデルの窓を超えていて、実際には絞られた場合の説明文。
 * 黙って値を変えると「250,000 で要約されるはずなのにされない」と
 * 見え方が食い違うため、必ずユーザーに理由を示す。
 */
export function contextClampNote(
  configured: number,
  nativeLimit: number | undefined,
  modelLabel: string
): string | undefined {
  if (!nativeLimit || configured <= nativeLimit) {
    return undefined;
  }
  return (
    `設定 runtime.contextSize は ${configured.toLocaleString()} ですが、` +
    `${modelLabel} が扱えるのは ${nativeLimit.toLocaleString()} トークンまでのため、` +
    `${nativeLimit.toLocaleString()} に制限しました。` +
    'これに伴い、自動要約が発火するトークン数もこの窓の内側まで下がります。'
  );
}
