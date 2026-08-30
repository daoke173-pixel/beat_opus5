import * as os from 'os';
import type { ModelTierSpec } from '../core/types';

/**
 * 「Qwen3.8 Max」= 本拡張が端末内で動かすローカル Qwen3.8 アシスタントの呼称。
 *
 * 本体モデルは **Qwen/Qwen3.8-27B (Apache-2.0)**。
 *   https://huggingface.co/Qwen/Qwen3.8-27B
 *   - 27B dense + Vision encoder / 64 layers
 *   - Gated DeltaNet ⇄ Gated Attention ハイブリッド (model_type: qwen3_5)
 *   - ネイティブ 262,144 トークン (YaRN で最大 1M)
 *   - 思考モード既定 ON、reasoning_effort (xhigh/medium/low) 対応
 *
 * オープンウェイトを端末に取得して動かすため、
 * API キー不要・従量課金なし・オフラインでも動作する = 完全無料で使い続けられる。
 *
 * 端末のメモリに応じて量子化 (tier) を自動選択する。
 * 27B が載らない端末向けには Qwen3.8 蒸留モデル (9B / 2B) にフォールバックする。
 */
export const MODEL_TIERS: ModelTierSpec[] = [
  {
    id: 'nano',
    label: 'Qwen3.8 Max nano (2B 蒸留) — 低スペック端末向け',
    ollamaTag: 'hf.co/empero-ai/Qwen3.8-2B-Distill-GGUF:Q4_K_M',
    ggufRepo: 'empero-ai/Qwen3.8-2B-Distill-GGUF',
    ggufFile: 'Qwen3.8-2B-Q4_K_M.gguf',
    minRamGb: 4,
    approxSizeGb: 1.3,
    upstream: 'https://huggingface.co/empero-ai/Qwen3.8-2B-Distill-GGUF',
    nativeContext: 262144
  },
  {
    id: 'small',
    label: 'Qwen3.8 Max small (9B 蒸留)',
    ollamaTag: 'hf.co/empero-ai/Qwen3.8-9B-Distill-GGUF:Q4_K_M',
    ggufRepo: 'empero-ai/Qwen3.8-9B-Distill-GGUF',
    ggufFile: 'Qwen3.8-9B-Q4_K_M.gguf',
    minRamGb: 12,
    approxSizeGb: 5.8,
    upstream: 'https://huggingface.co/empero-ai/Qwen3.8-9B-Distill-GGUF',
    nativeContext: 262144
  },
  {
    id: 'medium',
    label: 'Qwen3.8 Max medium (27B 本体 / UD-Q2_K_XL) — 省メモリ量子化',
    ollamaTag: 'hf.co/unsloth/Qwen3.8-27B-GGUF:UD-Q2_K_XL',
    ggufRepo: 'unsloth/Qwen3.8-27B-GGUF',
    ggufFile: 'Qwen3.8-27B-UD-Q2_K_XL.gguf',
    minRamGb: 16,
    approxSizeGb: 9.8,
    flagship: true,
    upstream: 'https://huggingface.co/Qwen/Qwen3.8-27B',
    nativeContext: 262144
  },
  {
    id: 'large',
    label: 'Qwen3.8 Max large (27B 本体 / Q4_K_M) — 推奨',
    ollamaTag: 'qwen3.8:27b',
    ggufRepo: 'unsloth/Qwen3.8-27B-GGUF',
    ggufFile: 'Qwen3.8-27B-UD-Q4_K_M.gguf',
    minRamGb: 32,
    approxSizeGb: 16.5,
    flagship: true,
    upstream: 'https://huggingface.co/Qwen/Qwen3.8-27B',
    nativeContext: 262144
  },
  {
    id: 'xlarge',
    label: 'Qwen3.8 Max xlarge (27B 本体 / Q8_0) — 高性能端末向け',
    ollamaTag: 'qwen3.8:27b-q8_0',
    ggufRepo: 'unsloth/Qwen3.8-27B-GGUF',
    ggufFile: 'Qwen3.8-27B-Q8_0.gguf',
    minRamGb: 48,
    approxSizeGb: 29.0,
    flagship: true,
    upstream: 'https://huggingface.co/Qwen/Qwen3.8-27B',
    nativeContext: 262144
  }
];

export function tierById(id: string): ModelTierSpec | undefined {
  return MODEL_TIERS.find((t) => t.id === id);
}

/** 搭載メモリから最適な tier を選ぶ */
export function pickTierAuto(totalRamGb = os.totalmem() / 1024 ** 3): ModelTierSpec {
  // 実メモリの約 70% を重み用の予算とし、さらに KV キャッシュ用に 1GB 残す。
  // Qwen3.8-27B は 262K コンテキストを持つため、実運用では contextSize 設定で調整する。
  const budget = totalRamGb * 0.7;
  const candidates = [...MODEL_TIERS].sort((a, b) => b.approxSizeGb - a.approxSizeGb);
  for (const t of candidates) {
    if (totalRamGb >= t.minRamGb && budget >= t.approxSizeGb + 1.0) {
      return t;
    }
  }
  return MODEL_TIERS[0];
}

export function resolveTier(setting: string): ModelTierSpec {
  if (setting === 'auto') {
    return pickTierAuto();
  }
  return tierById(setting) ?? pickTierAuto();
}

/**
 * Ollama に既に入っているモデル一覧から、使える Qwen 系を優先度順に選ぶ。
 * 既存モデルを再利用できればダウンロードを省略できる。
 */
export function pickInstalledQwen(installed: string[], preferred: string): string | undefined {
  if (installed.includes(preferred)) {
    return preferred;
  }
  const norm = (s: string) => s.toLowerCase();
  const qwen = installed.filter((m) => norm(m).includes('qwen'));
  if (qwen.length === 0) {
    return undefined;
  }
  // Qwen3.8 系を最優先し、次に世代・パラメータ数の大きいものを優先
  const score = (m: string): number => {
    const n = norm(m);
    let s = 0;
    if (n.includes('qwen3.8') || n.includes('qwen3_8')) {
      s += 5000; // 本命: Qwen3.8
    } else if (n.includes('qwen3.7')) {
      s += 2500;
    } else if (n.includes('qwen3.6')) {
      s += 2200;
    } else if (n.includes('qwen3.5')) {
      s += 2000;
    } else if (n.includes('qwen3')) {
      s += 1000;
    } else if (n.includes('qwen2.5')) {
      s += 500;
    }
    // 蒸留版よりも本体 (27B) を優先
    if (n.includes('27b')) {
      s += 300;
    }
    if (n.includes('distill')) {
      s -= 150;
    }
    const match = n.match(/(\d+(?:\.\d+)?)\s*b\b/);
    if (match) {
      s += Math.min(200, parseFloat(match[1]) * 4);
    }
    if (n.includes('coder')) {
      s += 40;
    }
    if (n.includes('instruct') || n.includes('chat')) {
      s += 10;
    }
    return s;
  };
  return qwen.sort((a, b) => score(b) - score(a))[0];
}

/** UI 表示用の呼称 */
export const PRODUCT_NAME = 'Qwen3.8 Max';

/** 本体モデル (Qwen/Qwen3.8-27B) の HuggingFace ページ */
export const UPSTREAM_MODEL_URL = 'https://huggingface.co/Qwen/Qwen3.8-27B';

/** Qwen3.8-27B のネイティブコンテキスト長 */
export const NATIVE_CONTEXT = 262144;

/**
 * Qwen3.8 が公式に推奨するサンプリングパラメータ。
 * https://huggingface.co/Qwen/Qwen3.8-27B#best-practices
 */
export const RECOMMENDED_SAMPLING = {
  thinking: { temperature: 1.0, topP: 0.95, topK: 20, minP: 0.0, presencePenalty: 0.0 },
  instruct: { temperature: 0.7, topP: 0.8, topK: 20, minP: 0.0, presencePenalty: 1.5 }
} as const;

/** reasoning_effort に指定できる値 (Qwen3.8 公式サポート) */
export const REASONING_EFFORTS = ['xhigh', 'medium', 'low'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
