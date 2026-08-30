import * as os from 'os';
import type { ModelCatalogEntry } from '../core/types';
import { MODEL_TIERS } from './models';

/**
 * 「初回セットアップ以外でも、いつでも追加できるモデル」のカタログ。
 *
 * ここに無いモデルも、ユーザーが Ollama タグ / HuggingFace URL /
 * ローカル GGUF パスを直接入力すれば追加できる (modelRef.parseUserInput)。
 * カタログはあくまで「よく使われるものを選ぶだけで入れられる」ための入口。
 *
 * 注意: タグやファイル名は上流の配布状況によって変わり得る。
 * 実在しない場合は導入時にエラーとして表示され、ユーザーは
 * 「HuggingFace / Ollama から直接指定」に切り替えられる。
 */
export const MODEL_CATALOG: ModelCatalogEntry[] = [
  /* ------------------------- Qwen3.8 (本拡張の既定) ------------------------- */
  ...MODEL_TIERS.map<ModelCatalogEntry>((t) => ({
    id: `qwen38-${t.id}`,
    label: t.label,
    description: t.flagship
      ? 'Qwen3.8-27B 本体。思考モード・262K コンテキスト・ツール呼び出し対応'
      : 'Qwen3.8 蒸留版。低スペック端末でも動く軽量モデル',
    ollamaTag: t.ollamaTag,
    gguf: { repo: t.ggufRepo, file: t.ggufFile },
    approxSizeGb: t.approxSizeGb,
    minRamGb: t.minRamGb,
    nativeContext: t.nativeContext,
    upstream: t.upstream,
    license: 'Apache-2.0',
    family: 'Qwen3.8',
    tools: true,
    thinking: true
  })),

  /* ------------------------------ Qwen (他世代) ----------------------------- */
  {
    id: 'qwen25-coder-7b',
    label: 'Qwen2.5-Coder 7B',
    description: 'コード生成に特化。軽量でツール呼び出しにも対応',
    ollamaTag: 'qwen2.5-coder:7b',
    approxSizeGb: 4.7,
    minRamGb: 8,
    nativeContext: 32768,
    upstream: 'https://huggingface.co/Qwen/Qwen2.5-Coder-7B-Instruct',
    license: 'Apache-2.0',
    family: 'Qwen',
    tools: true
  },
  {
    id: 'qwen25-coder-32b',
    label: 'Qwen2.5-Coder 32B',
    description: 'コード生成特化の大型版。実装力が高い',
    ollamaTag: 'qwen2.5-coder:32b',
    approxSizeGb: 19.9,
    minRamGb: 32,
    nativeContext: 32768,
    upstream: 'https://huggingface.co/Qwen/Qwen2.5-Coder-32B-Instruct',
    license: 'Apache-2.0',
    family: 'Qwen',
    tools: true
  },
  {
    id: 'qwen3-8b',
    label: 'Qwen3 8B',
    description: '思考モード対応の汎用モデル。省メモリで扱いやすい',
    ollamaTag: 'qwen3:8b',
    approxSizeGb: 5.2,
    minRamGb: 10,
    nativeContext: 32768,
    upstream: 'https://huggingface.co/Qwen/Qwen3-8B',
    license: 'Apache-2.0',
    family: 'Qwen',
    tools: true,
    thinking: true
  },
  {
    id: 'qwen3-30b-a3b',
    label: 'Qwen3 30B-A3B (MoE)',
    description: 'MoE で実効計算量が小さく、大型モデルの割に高速',
    ollamaTag: 'qwen3:30b-a3b',
    approxSizeGb: 18.6,
    minRamGb: 32,
    nativeContext: 32768,
    upstream: 'https://huggingface.co/Qwen/Qwen3-30B-A3B',
    license: 'Apache-2.0',
    family: 'Qwen',
    tools: true,
    thinking: true
  },

  /* -------------------------------- Llama -------------------------------- */
  {
    id: 'llama31-8b',
    label: 'Llama 3.1 8B Instruct',
    description: 'Meta の定番。日本語もある程度こなす汎用モデル',
    ollamaTag: 'llama3.1:8b',
    approxSizeGb: 4.9,
    minRamGb: 8,
    nativeContext: 131072,
    upstream: 'https://huggingface.co/meta-llama/Llama-3.1-8B-Instruct',
    license: 'Llama 3.1 Community License',
    family: 'Llama',
    tools: true
  },
  {
    id: 'llama33-70b',
    label: 'Llama 3.3 70B Instruct',
    description: '高性能だが非常に重い。64GB 以上のメモリ推奨',
    ollamaTag: 'llama3.3:70b',
    approxSizeGb: 42.5,
    minRamGb: 64,
    nativeContext: 131072,
    upstream: 'https://huggingface.co/meta-llama/Llama-3.3-70B-Instruct',
    license: 'Llama 3.3 Community License',
    family: 'Llama',
    tools: true
  },

  /* -------------------------------- Gemma -------------------------------- */
  {
    id: 'gemma3-4b',
    label: 'Gemma 3 4B',
    description: 'Google の軽量モデル。画像入力にも対応',
    ollamaTag: 'gemma3:4b',
    approxSizeGb: 3.3,
    minRamGb: 6,
    nativeContext: 131072,
    upstream: 'https://huggingface.co/google/gemma-3-4b-it',
    license: 'Gemma Terms of Use',
    family: 'Gemma'
  },
  {
    id: 'gemma3-27b',
    label: 'Gemma 3 27B',
    description: 'Gemma 3 の最大版。単体 GPU でも動く高性能モデル',
    ollamaTag: 'gemma3:27b',
    approxSizeGb: 17.0,
    minRamGb: 32,
    nativeContext: 131072,
    upstream: 'https://huggingface.co/google/gemma-3-27b-it',
    license: 'Gemma Terms of Use',
    family: 'Gemma'
  },

  /* ------------------------------- DeepSeek ------------------------------- */
  {
    id: 'deepseek-r1-8b',
    label: 'DeepSeek-R1 Distill 8B',
    description: '推論特化の蒸留モデル。思考の可視化と相性が良い',
    ollamaTag: 'deepseek-r1:8b',
    approxSizeGb: 4.9,
    minRamGb: 8,
    nativeContext: 131072,
    upstream: 'https://huggingface.co/deepseek-ai/DeepSeek-R1-Distill-Llama-8B',
    license: 'MIT',
    family: 'DeepSeek',
    thinking: true
  },
  {
    id: 'deepseek-r1-32b',
    label: 'DeepSeek-R1 Distill 32B',
    description: '推論特化の大型蒸留版。数学・アルゴリズムに強い',
    ollamaTag: 'deepseek-r1:32b',
    approxSizeGb: 19.9,
    minRamGb: 32,
    nativeContext: 131072,
    upstream: 'https://huggingface.co/deepseek-ai/DeepSeek-R1-Distill-Qwen-32B',
    license: 'MIT',
    family: 'DeepSeek',
    thinking: true
  },

  /* -------------------------------- Mistral ------------------------------- */
  {
    id: 'mistral-small',
    label: 'Mistral Small 3',
    description: '24B クラスで応答が速い。ツール呼び出し対応',
    ollamaTag: 'mistral-small:24b',
    approxSizeGb: 14.0,
    minRamGb: 24,
    nativeContext: 32768,
    upstream: 'https://huggingface.co/mistralai/Mistral-Small-24B-Instruct-2501',
    license: 'Apache-2.0',
    family: 'Mistral',
    tools: true
  },
  {
    id: 'devstral',
    label: 'Devstral Small',
    description: 'ソフトウェア開発エージェント向けに調整されたモデル',
    ollamaTag: 'devstral:latest',
    approxSizeGb: 14.0,
    minRamGb: 24,
    nativeContext: 131072,
    upstream: 'https://huggingface.co/mistralai/Devstral-Small-2505',
    license: 'Apache-2.0',
    family: 'Mistral',
    tools: true
  },

  /* --------------------------------- Phi --------------------------------- */
  {
    id: 'phi4',
    label: 'Phi-4 14B',
    description: 'Microsoft の小型高性能モデル。推論タスクに強い',
    ollamaTag: 'phi4:14b',
    approxSizeGb: 9.1,
    minRamGb: 16,
    nativeContext: 16384,
    upstream: 'https://huggingface.co/microsoft/phi-4',
    license: 'MIT',
    family: 'Phi'
  },

  /* -------------------------------- 埋め込み ------------------------------- */
  {
    id: 'nomic-embed',
    label: 'nomic-embed-text (埋め込み)',
    description: '検索・類似度用の埋め込みモデル。チャットには使えません',
    ollamaTag: 'nomic-embed-text:latest',
    approxSizeGb: 0.3,
    minRamGb: 2,
    upstream: 'https://huggingface.co/nomic-ai/nomic-embed-text-v1.5',
    license: 'Apache-2.0',
    family: 'Embedding'
  }
];

export function catalogById(id: string): ModelCatalogEntry | undefined {
  return MODEL_CATALOG.find((e) => e.id === id);
}

/**
 * 端末のメモリで無理なく動くかを判定する。
 * 「動かない」ではなく「警告する」ために使う。ユーザーの選択は妨げない。
 */
export function fitsInMemory(
  entry: ModelCatalogEntry,
  totalRamGb = os.totalmem() / 1024 ** 3
): { fits: boolean; note: string } {
  if (totalRamGb >= entry.minRamGb) {
    return { fits: true, note: '' };
  }
  return {
    fits: false,
    note:
      `推奨メモリ ${entry.minRamGb}GB に対し、この端末は約 ${totalRamGb.toFixed(1)}GB です。` +
      '動作が極端に遅くなる、または起動に失敗する可能性があります。'
  };
}
