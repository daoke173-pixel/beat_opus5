import * as path from 'path';
import * as fsp from 'fs/promises';
import { spawn, ChildProcess } from 'child_process';
import { log } from '../core/logger';
import { httpRequest } from '../core/http';
import { sleep } from '../core/util';
import {
  binDir,
  chmodExec,
  commandExists,
  downloadFile,
  ensureDir,
  exists,
  extractArchive,
  localBinary,
  modelsDir,
  qwenHome,
  ProgressReport
} from './downloader';
import type { ModelTierSpec } from '../core/types';

/**
 * llama.cpp フォールバックバックエンド。
 * Ollama が使えない環境 (配布物が無い / 権限が無い) でも
 * 端末内で完全無料の推論を継続できるようにする。
 */

function llamaAssetUrl(): string | undefined {
  const base = 'https://github.com/ggml-org/llama.cpp/releases/latest/download';
  const plat = process.platform;
  const arch = process.arch;
  if (plat === 'win32') {
    if (arch === 'arm64') {
      return `${base}/llama-bin-win-cpu-arm64.zip`;
    }
    return `${base}/llama-bin-win-cpu-x64.zip`;
  }
  if (plat === 'darwin') {
    return arch === 'arm64'
      ? `${base}/llama-bin-macos-arm64.zip`
      : `${base}/llama-bin-macos-x64.zip`;
  }
  if (plat === 'linux') {
    if (arch === 'x64') {
      return `${base}/llama-bin-ubuntu-x64.zip`;
    }
    if (arch === 'arm64') {
      return `${base}/llama-bin-ubuntu-arm64.zip`;
    }
  }
  return undefined;
}

export async function resolveLlamaServer(): Promise<string | undefined> {
  if (await commandExists('llama-server')) {
    return 'llama-server';
  }
  return await localBinary('llama-server');
}

export async function installLlamaCpp(
  onProgress: ProgressReport,
  signal?: AbortSignal
): Promise<string> {
  const url = llamaAssetUrl();
  if (!url) {
    throw new Error(
      `この環境 (${process.platform}/${process.arch}) 向けの llama.cpp 配布物が見つかりません。`
    );
  }
  const dir = path.join(binDir(), 'llamacpp');
  await ensureDir(dir);
  const archive = path.join(qwenHome(), 'downloads', path.basename(url));
  onProgress('llama.cpp をダウンロード中…', 0);
  await downloadFile(url, archive, onProgress, signal);
  onProgress('llama.cpp を展開中…');
  await extractArchive(archive, dir);
  const bin = await localBinary('llama-server');
  if (!bin) {
    throw new Error('llama-server が見つかりませんでした');
  }
  await chmodExec(bin);
  onProgress('llama.cpp の準備が完了しました');
  return bin;
}

/** HuggingFace から GGUF をダウンロード (認証不要・無料) */
export async function ensureGguf(
  tier: ModelTierSpec,
  onProgress: ProgressReport,
  signal?: AbortSignal
): Promise<string> {
  return ensureGgufFile(tier.ggufRepo, tier.ggufFile, onProgress, signal, tier.label);
}

/**
 * 任意の HuggingFace リポジトリから任意の GGUF を取得する。
 * 初回セットアップ以外でもモデルを追加できるようにするための汎用版。
 *
 * 分割 GGUF (`-00001-of-00005.gguf`) は呼び出し側で全シャードを順に渡すこと。
 * 戻り値は保存先の絶対パス。
 */
export async function ensureGgufFile(
  repo: string,
  file: string,
  onProgress: ProgressReport,
  signal?: AbortSignal,
  label?: string
): Promise<string> {
  // リポジトリ内のサブディレクトリ構造は保持せず、ファイル名だけで保存する。
  // (llama.cpp はファイルパスしか見ないため、平坦に置いて衝突だけ避ける)
  const flat = file.replace(/\\/g, '/').split('/').pop() ?? file;
  const dest = path.join(modelsDir(), flat);
  if (await exists(dest)) {
    onProgress(`モデルは既に存在します: ${flat}`, 100);
    return dest;
  }
  const url = ggufUrl(repo, file);
  onProgress(`${label ?? flat} をダウンロード中…`, 0);
  await downloadFile(url, dest, onProgress, signal);
  return dest;
}

function ggufUrl(repo: string, file: string): string {
  const encodedFile = file
    .split('/')
    .map((p) => encodeURIComponent(p))
    .join('/');
  return `https://huggingface.co/${encodeURI(repo)}/resolve/main/${encodedFile}?download=true`;
}

export interface LocalGgufEntry {
  file: string;
  fullPath: string;
  sizeBytes: number;
  modifiedAt: number;
  /** `.part` が残っている = ダウンロード未完了 */
  partial: boolean;
}

/**
 * ローカルのモデルディレクトリにある GGUF を列挙する。
 * ダウンロード途中の `.part` も「未完了」として見せることで、
 * 中断したダウンロードがユーザーに見えないまま容量を食う事故を防ぐ。
 */
export async function listLocalGguf(): Promise<LocalGgufEntry[]> {
  const dir = modelsDir();
  if (!(await exists(dir))) {
    return [];
  }
  let names: string[];
  try {
    names = await fsp.readdir(dir);
  } catch (err) {
    log.warn('llamacpp', 'モデルディレクトリの読み取りに失敗', err);
    return [];
  }
  const out: LocalGgufEntry[] = [];
  for (const name of names) {
    const isGguf = /\.gguf$/i.test(name);
    const isPart = /\.gguf\.part$/i.test(name);
    if (!isGguf && !isPart) {
      continue;
    }
    const full = path.join(dir, name);
    try {
      const st = await fsp.stat(full);
      if (!st.isFile()) {
        continue;
      }
      out.push({
        file: isPart ? name.replace(/\.part$/i, '') : name,
        fullPath: full,
        sizeBytes: st.size,
        modifiedAt: st.mtimeMs,
        partial: isPart
      });
    } catch {
      /* 読めないファイルは無視 */
    }
  }
  return out;
}

/**
 * ローカルの GGUF を削除する。
 * `.part` も一緒に消して、中断ダウンロードの残骸を残さない。
 */
export async function deleteLocalGguf(fileOrPath: string): Promise<void> {
  const target = path.isAbsolute(fileOrPath)
    ? fileOrPath
    : path.join(modelsDir(), fileOrPath);
  // モデルディレクトリ外への削除は絶対に許さない (パストラバーサル防止)
  const root = path.resolve(modelsDir());
  const resolved = path.resolve(target);
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(
      `モデルディレクトリ外のファイルは削除できません: ${resolved}\n` +
        '拡張機能が管理しているモデルのみ削除可能です。'
    );
  }
  let removed = false;
  for (const p of [resolved, `${resolved}.part`]) {
    if (await exists(p)) {
      await fsp.rm(p, { force: true });
      removed = true;
      log.info('llamacpp', `削除: ${p}`);
    }
  }
  if (!removed) {
    throw new Error(`削除対象が見つかりません: ${resolved}`);
  }
}

/** GGUF の保存先パスを求める (存在確認はしない) */
export function ggufPathFor(file: string): string {
  const flat = file.replace(/\\/g, '/').split('/').pop() ?? file;
  return path.join(modelsDir(), flat);
}

let proc: ChildProcess | undefined;
/**
 * 現在 llama-server に読み込ませているモデルのパス。
 * llama-server は 1 プロセス 1 モデルなので、モデルを切り替えるには
 * 「今どれが載っているか」を知って再起動する必要がある。
 */
let currentModelPath: string | undefined;

/** 拡張機能が起動した llama-server に載っているモデルのパス */
export function servingModelPath(): string | undefined {
  return proc && !proc.killed ? currentModelPath : undefined;
}

export interface LlamaServerOptions {
  bin: string;
  modelPath: string;
  port: number;
  contextSize: number;
  gpuLayers: number;
  /** 並列スロット数 = 同時推論本数 */
  parallel: number;
  /**
   * 低 RAM モード (層ストリーミング)。
   *
   * 有効にすると重みを RAM に常駐させず、mmap 経由で
   * 「いま計算に必要な層のページ」だけをカーネルに載せさせる。
   * 演算に使う数値は元の量子化重みそのままなので**出力は bit 単位で同一**。
   * 代償はディスク読み出しによる大幅な減速。
   */
  lowMemory?: boolean;
  /** KV キャッシュの量子化型 (低 RAM モードで文脈長を稼ぐ) */
  kvCacheType?: 'f16' | 'q8_0' | 'q4_0';
  /**
   * 投機的デコードの方式 (`--spec-type`)。
   *
   * 出力分布は厳密に同一のまま速くなる (arXiv:2211.17192)。
   * ngram 系はドラフトモデル不要なので RAM もほぼ増えない。
   */
  specType?: string;
  /** 最大ドラフト長 (`--spec-draft-n-max`) */
  specDraftMax?: number;
  /** 前置き計算の再利用の最小チャンク (`--cache-reuse`) */
  cacheReuse?: number;
  /**
   * アテンションのタイル化 (`--flash-attn` / `-fa`)。
   *
   * **これが「代償を一切払わずに RAM を減らす」唯一の手段である。**
   *
   * llama.cpp の既定は QK^T のスコア行列を fp32 で丸ごと確保する:
   *
   *   scratch = qHeads x ubatch x n_kv x 4 バイト
   *           = 64 x 512 x 262144 x 4 = 32 GiB   (文脈 262,144 / 既定 ubatch)
   *
   * この 1 項だけで重み総量 26.72 GiB を上回る。
   * タイル化するとスコア行列を materialize しなくなり、
   * 常駐は文脈長に依存しない 48 MiB になる (arXiv:2205.14135)。
   *
   * 速度の代償は無い。むしろメモリ帯域の往復が減るので**速くなる**。
   * 品質の代償も無い。FlashAttention は近似ではなく厳密なアテンションであり、
   * softmax を分割集計しても代数的には同一の値を計算する。
   * 唯一変わるのは浮動小数の総和順序、つまり最下位ビットの再現性だけである。
   * bit 単位の再現性が要る用途のために `off` を選べるようにしてある。
   */
  flashAttention?: 'auto' | 'on' | 'off';
  /**
   * 物理バッチ長 (`-ub` / `--ubatch-size`)。0 で llama.cpp の既定 (512) に任せる。
   *
   * scratch は ubatch に**線形**なので、ここを小さくすれば RAM は確実に減る。
   * ただし ubatch は前置き計算 (prefill) の並列度そのものなので、
   * 小さくすると**前置きが遅くなる**。つまりこれは代償のある手段であり、
   * 「トレードオフ無し」の既定では絶対に触らない (0 = 既定のまま)。
   * RAM を優先したい利用者が明示的に選んだときだけ渡す。
   */
  ubatch?: number;
}

/**
 * llama-server のビルドが持っているフラグの種類。
 *
 * llama.cpp は `--mmap` / `--mlock` / `--no-mmap` / `--direct-io` を
 * **`-lm, --load-mode MODE` に統合して非推奨化**した
 * (MODE: auto | none | mmap | mlock | mmap+mlock | dio)。
 * ところが利用者の手元にあるバイナリが新旧どちらかは分からず、
 * 知らないフラグを渡すと llama-server は起動時に落ちる。
 * そこで `--help` の出力から実際に受け付けるフラグを判定する。
 */
export interface LlamaCaps {
  /** 新しい `--load-mode` を受け付ける */
  loadMode: boolean;
  /** 旧来の `--mmap` を受け付ける */
  mmap: boolean;
  /** `--cache-type-k` / `--cache-type-v` を受け付ける */
  cacheType: boolean;
  /** 投機的デコードの `--spec-type` を受け付ける */
  specType: boolean;
  /** 前置き計算の再利用 `--cache-reuse` を受け付ける */
  cacheReuse: boolean;
  /**
   * アテンションのタイル化 `--flash-attn` を受け付ける。
   *
   * 新しい llama.cpp では `--flash-attn [on|off|auto]` の値付きになり、
   * 既定が `auto` に変わった。古いビルドは値を取らない真偽フラグである。
   * 値を渡せるかどうかで分岐するため、`flashAttnValue` を別に持つ。
   */
  flashAttn: boolean;
  /** `--flash-attn` が `on|off|auto` の値を取る新しい形式である */
  flashAttnValue: boolean;
  /** `--ubatch-size` を受け付ける */
  ubatch: boolean;
}

/**
 * 起動引数を組み立てる純関数。
 *
 * 副作用が無いのでテストから直接検証できる。
 * ここが低 RAM モードの本体であり、
 * **「ページを固定しない mmap」以外の指定をしてはいけない**。
 * `mlock` はページを RAM に貼り付けてしまい、
 * 層ストリーミング (常駐を 1 層分に抑える仕組み) を完全に無効化する。
 */
export function buildLlamaArgs(opts: LlamaServerOptions, caps: LlamaCaps): string[] {
  // 低 RAM モードでは GPU/RAM へ層を丸ごと載せさせない。
  // -ngl を 2 回渡すと llama.cpp 側の解釈順に依存して壊れるため、
  // ここで 1 つの値に決めてから渡す。
  const gpuLayers = opts.lowMemory ? 0 : opts.gpuLayers < 0 ? 999 : opts.gpuLayers;

  const args = [
    '-m',
    opts.modelPath,
    '--host',
    '127.0.0.1',
    '--port',
    String(opts.port),
    '-c',
    String(opts.contextSize),
    '--parallel',
    String(Math.max(1, opts.parallel)),
    '--cont-batching',
    '-ngl',
    String(gpuLayers),
    '--jinja'
  ];

  if (opts.lowMemory) {
    if (caps.loadMode) {
      // 新しいビルド: mmap で読み込み、ページは固定しない。
      // カーネルがメモリ圧に応じて自由に追い出せる状態を作る。
      args.push('--load-mode', 'mmap');
    } else if (caps.mmap) {
      // 旧ビルド: 非推奨だが `--mmap` はまだ通る。
      args.push('--mmap');
    }
    // どちらも無い極端に古いビルドでは mmap が既定なので何も足さない。
    // (`--no-mlock` は存在しないフラグなので絶対に渡さない。
    //  mlock は元から既定 off であり、渡す必要が無い)
  }
  if (opts.kvCacheType && opts.kvCacheType !== 'f16' && caps.cacheType) {
    // KV を量子化すると、同じ RAM でより長い文脈が持てる。
    // 重みと違い KV は非可逆なので、既定では触らない。
    args.push('--cache-type-k', opts.kvCacheType, '--cache-type-v', opts.kvCacheType);
  }

  // ---- 速度系 (出力を変えないものだけ) ----
  //
  // 投機的デコードは「1 回の重み読み出しで複数トークンを確定させる」手法で、
  // 検証は本体モデルが行うため **出力分布が厳密に同一**であることが
  // 証明されている (Leviathan et al., arXiv:2211.17192)。
  // ngram 系はドラフトモデルを持たないので RAM もほぼ増えない。
  if (opts.specType && opts.specType !== 'none' && caps.specType) {
    args.push('--spec-type', opts.specType);
    if (opts.specDraftMax && opts.specDraftMax > 0) {
      args.push('--spec-draft-n-max', String(Math.min(512, Math.floor(opts.specDraftMax))));
    }
  }
  // 前置き計算の再利用。同じ system prompt の prefill を毎回やり直す無駄を消す。
  // 計算を省くだけなので出力は変わらない。
  if (opts.cacheReuse && opts.cacheReuse > 0 && caps.cacheReuse) {
    args.push('--cache-reuse', String(Math.floor(opts.cacheReuse)));
  }

  // ---- 代償ゼロの RAM 削減 (ここが今回の本体) ----
  //
  // アテンションのスコア行列 QK^T を丸ごと確保するのをやめる。
  //   既定:     64 head x 512 ubatch x 262144 ctx x 4 B = 32 GiB
  //   タイル化: 文脈長に依存しない 48 MiB
  //
  // 速度も品質も落ちない (むしろメモリ帯域の往復が減って速くなる) ため、
  // これだけは既定で有効にしてよい唯一の RAM 削減手段である。
  // 逆に言うと、代償ゼロで削れるのはここまでであり、
  // 重み常駐量を削る手段はすべて速度と交換になる (保存則 R + B*t >= W)。
  const fa = opts.flashAttention ?? 'auto';
  if (fa !== 'off' && caps.flashAttn) {
    if (caps.flashAttnValue) {
      // 新形式。`auto` はビルドが対応していないバックエンドで自動的に切る。
      args.push('--flash-attn', fa === 'on' ? 'on' : 'auto');
    } else if (fa === 'on') {
      // 旧形式は真偽フラグなので、渡した時点で強制 on になる。
      // `auto` の意図 (使えるなら使う) を「強制 on」に読み替えるのは危険なので、
      // 明示的に on を選ばれたときだけ渡す。
      args.push('--flash-attn');
    }
  }

  // 物理バッチ長。scratch に線形に効くが前置き計算が遅くなるので、
  // 明示的に指定されたときだけ渡す (0 = llama.cpp の既定に任せる)。
  if (opts.ubatch && opts.ubatch > 0 && caps.ubatch) {
    const ub = Math.max(1, Math.min(4096, Math.floor(opts.ubatch)));
    args.push('-ub', String(ub));
    // 論理バッチ長は物理バッチ長を下回れない。
    // -ub だけ下げると llama.cpp 側で -b が既定 2048 のまま残り、
    // 「-b >= -ub」の前提が崩れて警告や無駄な確保が出る場合がある。
    args.push('-b', String(Math.max(ub, 512)));
  }

  return args;
}

/** `--help` の出力は変わらないのでプロセスごとに 1 回だけ取る */
const helpCache = new Map<string, string>();

async function llamaHelp(bin: string): Promise<string> {
  const hit = helpCache.get(bin);
  if (hit !== undefined) {
    return hit;
  }
  const text = await new Promise<string>((resolve) => {
    let out = '';
    let done = false;
    const finish = (): void => {
      if (!done) {
        done = true;
        resolve(out);
      }
    };
    try {
      const p = spawn(bin, ['--help'], { stdio: ['ignore', 'pipe', 'pipe'] });
      p.stdout?.on('data', (d: Buffer) => {
        out += d.toString('utf8');
      });
      // llama.cpp はヘルプを stderr に出すビルドもある
      p.stderr?.on('data', (d: Buffer) => {
        out += d.toString('utf8');
      });
      p.on('error', finish);
      p.on('close', finish);
      // ヘルプが返らない壊れたバイナリで固まらないようにする
      setTimeout(() => {
        try {
          p.kill();
        } catch {
          /* すでに終了している */
        }
        finish();
      }, 5000);
    } catch {
      finish();
    }
  });
  helpCache.set(bin, text);
  return text;
}

/**
 * 実際に受け付けるフラグを `--help` から判定する。
 *
 * ヘルプが取れなかった場合は「新しいフラグは無い」と見なす。
 * 未知のフラグで起動失敗するより、非推奨フラグや既定動作に
 * 倒れるほうが安全側だからである。
 */
export async function detectLlamaCaps(bin: string): Promise<LlamaCaps> {
  const help = await llamaHelp(bin);
  const has = (flag: string): boolean => help.includes(flag);
  return {
    loadMode: has('--load-mode'),
    mmap: has('--mmap'),
    // ヘルプが空 (取得失敗) のときは既定で通る想定にしておく
    cacheType: help.length === 0 ? true : has('--cache-type-k'),
    // 速度系は比較的新しいフラグなので、ヘルプが取れないときは
    // **渡さない**側に倒す。低 RAM モードと違い、これらは無くても
    // 正しく動く (単に速くないだけ) ので、起動失敗を避けるほうが安全。
    specType: has('--spec-type'),
    cacheReuse: has('--cache-reuse'),
    // アテンションのタイル化。これは代償ゼロの RAM 削減なので、
    // ヘルプが取れないとき (help.length === 0) にどう倒すかが重要になる。
    // 誤って渡すと起動失敗する = 拡張が使えなくなるので、安全側 (渡さない) に倒す。
    // 32 GiB の節約を逃すのは痛いが、起動しないほうが害が大きい。
    flashAttn: has('--flash-attn') || has('-fa,'),
    // 新しい llama.cpp は `--flash-attn [on|off|auto]` と表示する。
    // 旧ビルドは値を取らないので、値付きで渡すと引数解析が壊れる。
    flashAttnValue: /--flash-attn[^\n]*\b(on|off|auto)\b/i.test(help),
    ubatch: has('--ubatch-size') || has('-ub,')
  };
}

export async function isLlamaServing(port: number, timeoutMs = 1200): Promise<boolean> {
  try {
    const res = await httpRequest(`http://127.0.0.1:${port}/health`, { timeoutMs });
    return res.ok;
  } catch {
    return false;
  }
}

export async function startLlamaServer(
  opts: LlamaServerOptions,
  signal?: AbortSignal
): Promise<void> {
  if (await isLlamaServing(opts.port)) {
    // 既に動いているサーバーが「別のモデル」を載せている場合、
    // llama-server は 1 プロセス 1 モデルなので再起動しないと切り替わらない。
    // 自分が起動したプロセスに限り、安全に落として載せ替える。
    const loaded = servingModelPath();
    if (loaded && loaded !== opts.modelPath) {
      log.info('llamacpp', `モデルを切り替えるため再起動: ${loaded} → ${opts.modelPath}`);
      stopLlamaServer();
      // ポートが解放されるまで待つ
      for (let i = 0; i < 40; i++) {
        if (!(await isLlamaServing(opts.port))) {
          break;
        }
        await sleep(250, signal);
      }
    } else {
      currentModelPath = loaded ?? opts.modelPath;
      return;
    }
  }
  // フラグは llama.cpp のバージョンで変わる (--mmap は --load-mode に統合された)。
  // 手元のバイナリが実際に受け付けるものだけを渡す。
  const caps = await detectLlamaCaps(opts.bin);
  const args = buildLlamaArgs(opts, caps);
  if (opts.lowMemory && !caps.loadMode && !caps.mmap) {
    log.warn(
      'llamacpp',
      'この llama-server は --load-mode / --mmap を持たないため、低 RAM モードは既定の mmap 動作に依存します'
    );
  }
  log.info('llamacpp', `llama-server 起動: ${opts.bin} ${args.join(' ')}`);
  proc = spawn(opts.bin, args, {
    detached: process.platform !== 'win32',
    stdio: 'ignore'
  });
  proc.unref?.();
  currentModelPath = opts.modelPath;

  for (let i = 0; i < 240; i++) {
    if (signal?.aborted) {
      throw new Error('中断されました');
    }
    if (await isLlamaServing(opts.port)) {
      log.info('llamacpp', 'llama-server 起動完了');
      return;
    }
    await sleep(500, signal);
  }
  currentModelPath = undefined;
  throw new Error('llama-server の起動を確認できませんでした');
}

export function stopLlamaServer(): void {
  if (proc && !proc.killed) {
    try {
      proc.kill('SIGTERM');
    } catch (err) {
      log.warn('llamacpp', '停止に失敗', err);
    }
  }
  proc = undefined;
  currentModelPath = undefined;
}
