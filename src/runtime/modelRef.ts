import type { InstalledModel, ModelRef } from '../core/types';

/**
 * モデル参照 (ModelRef) の解釈・正規化・表示を担う純粋関数群。
 *
 * 初回セットアップ以外でもモデルを追加できるようにすると、ユーザーは
 *   - `qwen3.8:27b` のような Ollama タグ
 *   - `https://huggingface.co/unsloth/Qwen3.8-27B-GGUF` のような URL
 *   - `unsloth/Qwen3.8-27B-GGUF:Q4_K_M` のような repo:量子化
 *   - `/path/to/model.gguf` のようなローカルパス
 * を混在して入力してくる。ここで 1 つの型に落とし込む。
 *
 * vscode / fs に依存しないため単体テストで全分岐を検証できる。
 */

/** ModelRef から一意キーを作る */
export function modelId(ref: ModelRef): string {
  if (ref.kind === 'ollama') {
    return `ollama:${ref.tag}`;
  }
  if (ref.localPath) {
    return `gguf:${ref.localPath}`;
  }
  return ref.repo ? `gguf:${ref.repo}/${ref.file}` : `gguf:${ref.file}`;
}

/** UI 表示用の短い名前 */
export function modelLabel(ref: ModelRef): string {
  if (ref.kind === 'ollama') {
    return ref.tag;
  }
  return ref.file;
}

/** ModelRef を設定に保存できる 1 行の文字列にする (round-trip 可能) */
export function serializeRef(ref: ModelRef): string {
  if (ref.kind === 'ollama') {
    return `ollama:${ref.tag}`;
  }
  if (ref.localPath) {
    return `gguf-file:${ref.localPath}`;
  }
  // repo が無いときに `gguf:/file.gguf` としてはいけない。
  // 復元時にファイル名へ先頭の "/" が混入し、ggufPathFor が
  // 誤ったパスを組み立ててしまう。
  return ref.repo ? `gguf:${ref.repo}/${ref.file}` : `gguf:${ref.file}`;
}

/** serializeRef の逆変換 */
export function deserializeRef(text: string): ModelRef | undefined {
  const t = text.trim();
  if (!t) {
    return undefined;
  }
  if (t.startsWith('ollama:')) {
    const tag = t.slice('ollama:'.length).trim();
    return tag ? { kind: 'ollama', tag } : undefined;
  }
  if (t.startsWith('gguf-file:')) {
    const p = t.slice('gguf-file:'.length).trim();
    return p ? { kind: 'gguf', file: baseName(p), localPath: p } : undefined;
  }
  if (t.startsWith('gguf:')) {
    // 旧版が書き出した `gguf:/file.gguf` (repo 無し) も読めるよう、
    // 先頭の "/" は落としてから解釈する。既存の設定値を壊さないため。
    const rest = t.slice('gguf:'.length).trim().replace(/^\/+/, '');
    const idx = rest.lastIndexOf('/');
    if (idx <= 0) {
      return rest ? { kind: 'gguf', file: rest } : undefined;
    }
    const repo = rest.slice(0, idx);
    const file = rest.slice(idx + 1);
    return file ? { kind: 'gguf', repo: repo || undefined, file } : undefined;
  }
  // 接頭辞なしはユーザー入力として解釈を試みる
  return parseUserInput(t)?.ref;
}

export interface ParsedInput {
  ref: ModelRef;
  /** どう解釈したかの説明 (UI 確認用) */
  note: string;
}

const GGUF_RE = /\.gguf$/i;
/** HuggingFace の `owner/name` 形式 */
const REPO_RE = /^[A-Za-z0-9][\w.-]*\/[\w.-]+$/;

/**
 * ユーザーが自由入力した 1 行からモデル参照を推定する。
 *
 * 対応する形:
 *   1. `https://huggingface.co/owner/repo`                  → GGUF リポジトリ
 *   2. `https://huggingface.co/owner/repo/blob/main/x.gguf` → GGUF ファイル直指定
 *   3. `hf.co/owner/repo:Q4_K_M`                            → Ollama の HF 直参照
 *   4. `owner/repo:Q4_K_M`                                  → GGUF (量子化指定)
 *   5. `owner/repo`                                         → GGUF リポジトリ
 *   6. `/abs/path/model.gguf`                               → ローカル GGUF
 *   7. `qwen3.8:27b` など                                   → Ollama タグ
 */
export function parseUserInput(raw: string): ParsedInput | undefined {
  const input = raw.trim().replace(/^["']|["']$/g, '');
  if (!input) {
    return undefined;
  }

  /* --- ローカルの GGUF ファイルパス --- */
  if (looksLikePath(input) && GGUF_RE.test(input)) {
    return {
      ref: { kind: 'gguf', file: baseName(input), localPath: input },
      note: 'ローカルの GGUF ファイルとして読み込みます (ダウンロードしません)'
    };
  }

  /* --- URL --- */
  if (/^https?:\/\//i.test(input)) {
    const parsed = parseHuggingFaceUrl(input);
    if (parsed) {
      return parsed;
    }
    return undefined;
  }

  /* --- Ollama の hf.co 直参照 --- */
  const hfco = input.match(/^hf\.co\/(.+)$/i);
  if (hfco) {
    return {
      ref: { kind: 'ollama', tag: input },
      note: 'Ollama の HuggingFace 直接参照として扱います'
    };
  }

  /* --- owner/repo[:quant] または owner/repo/file.gguf --- */
  if (input.includes('/')) {
    // owner/repo/path/to/file.gguf
    if (GGUF_RE.test(input)) {
      const idx = input.indexOf('/', input.indexOf('/') + 1);
      if (idx > 0) {
        const repo = input.slice(0, idx);
        const file = input.slice(idx + 1);
        if (REPO_RE.test(repo)) {
          return {
            ref: { kind: 'gguf', repo, file },
            note: `HuggingFace ${repo} から ${file} を取得します`
          };
        }
      }
      // owner/file.gguf のような 2 要素はファイル名として扱えない → repo 扱いにしない
      return {
        ref: { kind: 'gguf', file: baseName(input) },
        note: 'GGUF ファイル名として扱います'
      };
    }

    const colonIdx = input.lastIndexOf(':');
    if (colonIdx > input.indexOf('/')) {
      const repo = input.slice(0, colonIdx);
      const quant = input.slice(colonIdx + 1);
      if (REPO_RE.test(repo) && quant) {
        return {
          ref: { kind: 'gguf', repo, file: quantToFileHint(repo, quant) },
          note: `HuggingFace ${repo} の ${quant} 量子化を探します`
        };
      }
    }

    if (REPO_RE.test(input)) {
      return {
        ref: { kind: 'gguf', repo: input, file: '' },
        note: `HuggingFace ${input} 内の GGUF から選択します`
      };
    }
  }

  /* --- 単体の GGUF ファイル名 --- */
  if (GGUF_RE.test(input)) {
    return {
      ref: { kind: 'gguf', file: input },
      note: '既にダウンロード済みの GGUF ファイル名として扱います'
    };
  }

  /* --- それ以外は Ollama タグ --- */
  if (/^[\w.\-/]+(:[\w.\-]+)?$/.test(input)) {
    return {
      ref: { kind: 'ollama', tag: input.includes(':') ? input : `${input}:latest` },
      note: 'Ollama のモデルタグとして取得します'
    };
  }

  return undefined;
}

/**
 * HuggingFace の各種 URL 形式を解釈する。
 * `/blob/`・`/resolve/`・`/tree/` のいずれも受け付ける。
 */
export function parseHuggingFaceUrl(url: string): ParsedInput | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (!/(^|\.)huggingface\.co$/i.test(u.hostname) && !/(^|\.)hf\.co$/i.test(u.hostname)) {
    return undefined;
  }
  const parts = u.pathname.split('/').filter(Boolean);
  // `models/` 接頭辞は取り除く
  if (parts[0] === 'models') {
    parts.shift();
  }
  if (parts.length < 2) {
    return undefined;
  }
  const repo = `${parts[0]}/${parts[1]}`;
  const rest = parts.slice(2);

  // /blob/main/foo.gguf, /resolve/main/foo.gguf
  const marker = rest.findIndex((p) => p === 'blob' || p === 'resolve');
  if (marker >= 0) {
    // marker+1 はリビジョン (main など)
    const file = rest.slice(marker + 2).join('/');
    if (file && GGUF_RE.test(file)) {
      return {
        ref: { kind: 'gguf', repo, file },
        note: `HuggingFace ${repo} から ${file} を取得します`
      };
    }
  }

  return {
    ref: { kind: 'gguf', repo, file: '' },
    note: `HuggingFace ${repo} 内の GGUF から選択します`
  };
}

/**
 * `owner/Repo-GGUF` + `Q4_K_M` から想定ファイル名を組み立てる。
 * 実在確認はできないため「候補」であり、呼び出し側でリポジトリの
 * ファイル一覧と突き合わせる。
 */
export function quantToFileHint(repo: string, quant: string): string {
  const name = repo.split('/').pop() ?? repo;
  const base = name.replace(/-GGUF$/i, '');
  return `${base}-${quant}.gguf`;
}

/**
 * リポジトリのファイル一覧から、希望の量子化に最も近い GGUF を選ぶ。
 * 分割ファイル (`-00001-of-00003.gguf`) は先頭のみを候補にする。
 */
export function pickGgufFile(files: string[], preferred?: string): string | undefined {
  const ggufs = files.filter((f) => GGUF_RE.test(f));
  if (ggufs.length === 0) {
    return undefined;
  }
  // 分割ファイルは 1 個目だけ残す (llama.cpp は残りを自動で読む)
  const shards = new Map<string, string>();
  const singles: string[] = [];
  for (const f of ggufs) {
    const m = f.match(/^(.*)-(\d{5})-of-(\d{5})\.gguf$/i);
    if (m) {
      const key = m[1];
      const idx = parseInt(m[2], 10);
      const cur = shards.get(key);
      if (!cur || idx < parseInt(cur.match(/-(\d{5})-of-/)?.[1] ?? '99999', 10)) {
        shards.set(key, f);
      }
    } else {
      singles.push(f);
    }
  }
  const candidates = [...singles, ...shards.values()];

  if (preferred) {
    const exact = candidates.find((f) => f.toLowerCase() === preferred.toLowerCase());
    if (exact) {
      return exact;
    }
    // 量子化名だけ抜き出して部分一致
    const quant = extractQuant(preferred);
    if (quant) {
      const near = candidates.find((f) => f.toLowerCase().includes(quant.toLowerCase()));
      if (near) {
        return near;
      }
    }
  }

  // 希望が無い / 見つからない場合は「使いやすい量子化」を優先する。
  // Q4_K_M は品質と容量のバランスが良く、ローカル実行の実質標準。
  const priority = [
    'ud-q4_k_xl',
    'q4_k_m',
    'q4_k_s',
    'q5_k_m',
    'ud-q2_k_xl',
    'q3_k_m',
    'q6_k',
    'q8_0',
    'q4_0'
  ];
  for (const p of priority) {
    const hit = candidates.find((f) => f.toLowerCase().includes(p));
    if (hit) {
      return hit;
    }
  }
  // 最後は名前順で最小のものを返す (決定的に振る舞わせる)
  return candidates.slice().sort((a, b) => a.localeCompare(b))[0];
}

/** ファイル名から量子化名 (Q4_K_M など) を抽出 */
export function extractQuant(fileName: string): string | undefined {
  const m = fileName.match(/(UD-)?(IQ|Q)\d+(_[A-Z0-9]+)*(_[SML])?/i);
  return m ? m[0] : undefined;
}

function looksLikePath(input: string): boolean {
  return (
    input.startsWith('/') ||
    input.startsWith('~') ||
    input.startsWith('./') ||
    input.startsWith('..') ||
    /^[A-Za-z]:[\\/]/.test(input) ||
    input.includes('\\')
  );
}

function baseName(p: string): string {
  const norm = p.replace(/\\/g, '/');
  return norm.slice(norm.lastIndexOf('/') + 1);
}

/**
 * 同一モデルの重複を排除する。
 * Ollama タグと GGUF ファイルは別物として扱う (実体が別なので統合しない)。
 */
export function dedupeModels(models: InstalledModel[]): InstalledModel[] {
  const seen = new Map<string, InstalledModel>();
  for (const m of models) {
    const prev = seen.get(m.id);
    if (!prev) {
      seen.set(m.id, m);
      continue;
    }
    // active な方、サイズが判明している方を優先して残す
    const better =
      (m.active && !prev.active) || (!prev.active && m.sizeBytes > prev.sizeBytes) ? m : prev;
    seen.set(m.id, better);
  }
  return [...seen.values()];
}

/** 一覧の並び順: アクティブ → サイズ大 → 名前 */
export function sortModels(models: InstalledModel[]): InstalledModel[] {
  return models.slice().sort((a, b) => {
    if (a.active !== b.active) {
      return a.active ? -1 : 1;
    }
    if (a.partial !== b.partial) {
      return a.partial ? 1 : -1;
    }
    if (b.sizeBytes !== a.sizeBytes) {
      return b.sizeBytes - a.sizeBytes;
    }
    return a.label.localeCompare(b.label);
  });
}
