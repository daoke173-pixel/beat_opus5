import * as os from 'os';
import * as vscode from 'vscode';
import { log } from '../core/logger';
import { getSettings } from '../core/config';
import { formatBytes, isAbort, pooledMap } from '../core/util';
import type { BackendKind, InstalledModel, ModelRef } from '../core/types';
import { ModelManager } from '../runtime/modelManager';
import { MODEL_CATALOG, catalogById, fitsInMemory } from '../runtime/modelCatalog';
import { modelId, modelLabel, parseUserInput, pickGgufFile } from '../runtime/modelRef';
import { headFileSize, listRepoGgufFiles, searchGgufModels } from '../runtime/hfApi';
import { PRODUCT_NAME } from '../runtime/models';
import type { ModelTreeProvider } from './modelsView';

/**
 * 「初回セットアップ以外でも、いつでも他のモデルを入れられる」ための UI フロー。
 *
 * 追加の入口を 4 つ用意する:
 *   1. おすすめ一覧 (カタログ) から選ぶ
 *   2. HuggingFace を検索して GGUF を選ぶ
 *   3. Ollama タグ / HuggingFace URL / repo を直接入力する
 *   4. 端末内の GGUF ファイルを選ぶ (ダウンロード不要)
 */

type Pick = vscode.QuickPickItem & { run?: () => Promise<ModelRef | undefined> };

/* ------------------------------ 追加フロー ------------------------------ */

export async function installModelFlow(models: ModelManager): Promise<void> {
  const source = await vscode.window.showQuickPick<Pick>(
    [
      {
        label: '$(list-selection) おすすめ一覧から選ぶ',
        detail: `${MODEL_CATALOG.length} 個の動作確認しやすいモデルから選択します`,
        run: () => pickFromCatalog()
      },
      {
        label: '$(search) HuggingFace を検索する',
        detail: 'GGUF 形式で配布されているモデルを名前で検索します (APIキー不要)',
        run: () => pickFromHuggingFace()
      },
      {
        label: '$(edit) Ollama タグ / URL を直接入力する',
        detail: '例: qwen3.8:27b, unsloth/Qwen3.8-27B-GGUF, https://huggingface.co/...',
        run: () => pickFromInput()
      },
      {
        label: '$(folder-opened) 端末内の GGUF ファイルを選ぶ',
        detail: '既にダウンロード済みのファイルを使います (ダウンロードしません)',
        run: () => pickFromLocalFile()
      }
    ],
    {
      title: 'モデルを追加',
      placeHolder: '追加方法を選んでください',
      ignoreFocusOut: true
    }
  );
  if (!source?.run) {
    return;
  }

  let ref: ModelRef | undefined;
  try {
    ref = await source.run();
  } catch (err) {
    showError('モデルの選択に失敗しました', err);
    return;
  }
  if (!ref) {
    return;
  }

  // 既に入っている場合は取得を省略して切替だけ提案する
  if (await models.isInstalled(ref)) {
    const pick = await vscode.window.showInformationMessage(
      `${modelLabel(ref)} は既に端末内にあります。`,
      'このモデルに切り替える',
      '閉じる'
    );
    if (pick === 'このモデルに切り替える') {
      await activateModelWithProgress(models, ref);
    }
    return;
  }

  await installWithProgress(models, ref);
}

/** 進捗表示付きでモデルを取得し、完了後に切り替えを提案する */
async function installWithProgress(models: ModelManager, ref: ModelRef): Promise<void> {
  const label = modelLabel(ref);
  const resolved = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `${label} を追加しています`,
      cancellable: true
    },
    async (progress, token) => {
      const ctrl = new AbortController();
      token.onCancellationRequested(() => ctrl.abort());
      try {
        return await models.install(
          ref,
          (message, pct) =>
            progress.report({
              message: pct !== undefined ? `${message} (${Math.round(pct)}%)` : message
            }),
          ctrl.signal
        );
      } catch (err) {
        if (isAbort(err) || ctrl.signal.aborted) {
          void vscode.window.showInformationMessage(
            `${label} の追加を中止しました。途中までのデータは保持され、次回は再開されます。`
          );
          return undefined;
        }
        showError(`${label} の追加に失敗しました`, err);
        return undefined;
      }
    }
  );
  if (!resolved) {
    return;
  }

  const pick = await vscode.window.showInformationMessage(
    `${modelLabel(resolved)} を追加しました。`,
    'このモデルに切り替える',
    'あとで'
  );
  if (pick === 'このモデルに切り替える') {
    await activateModelWithProgress(models, resolved);
  }
}

/* ------------------------------ 選択フロー ------------------------------ */

/** 導入済みモデルから使うものを選ぶ */
export async function selectModelFlow(models: ModelManager): Promise<void> {
  const list = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'モデルを確認中…' },
    () => models.listInstalled()
  );

  const usable = list.filter((m) => !m.partial);
  const items: (vscode.QuickPickItem & { model?: InstalledModel; action?: 'auto' | 'add' })[] = [];

  items.push({
    label: '$(cloud-download) モデルを追加…',
    detail: '一覧・HuggingFace 検索・直接入力から新しいモデルを取得します',
    action: 'add',
    alwaysShow: true
  });
  items.push({
    label: '$(sync) 自動選択に戻す',
    detail: '端末のメモリに応じて Qwen3.8 Max の量子化を自動で選びます',
    action: 'auto',
    alwaysShow: true
  });

  if (usable.length > 0) {
    items.push({ label: '導入済みのモデル', kind: vscode.QuickPickItemKind.Separator });
    for (const m of usable) {
      items.push({
        label: `${m.active ? '$(pass-filled)' : '$(chip)'} ${m.label}`,
        description: m.active ? '使用中' : m.backend,
        detail: [
          m.sizeBytes > 0 ? formatBytes(m.sizeBytes) : 'サイズ不明',
          m.detail,
          m.backend === 'ollama' ? 'Ollama' : 'llama.cpp'
        ]
          .filter(Boolean)
          .join(' · '),
        model: m
      });
    }
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: `使用するモデルを選択 (現在: ${models.activeLabel()})`,
    placeHolder: usable.length > 0 ? 'モデルを選んでください' : 'まだモデルがありません',
    ignoreFocusOut: true,
    matchOnDetail: true
  });
  if (!picked) {
    return;
  }
  if (picked.action === 'add') {
    await installModelFlow(models);
    return;
  }
  if (picked.action === 'auto') {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: '自動選択に戻しています' },
      async (progress) => {
        try {
          await models.resetToAuto((m) => progress.report({ message: m }));
          void vscode.window.showInformationMessage('モデルを自動選択に戻しました。');
        } catch (err) {
          showError('自動選択への切り替えに失敗しました', err);
        }
      }
    );
    return;
  }
  if (picked.model) {
    if (picked.model.active) {
      void vscode.window.showInformationMessage(
        `${picked.model.label} は既に使用中です。`
      );
      return;
    }
    await activateModelWithProgress(models, picked.model.ref);
  }
}

/** id 指定でモデルを有効化 (ツリーのクリックから使う) */
export async function useModelById(
  models: ModelManager,
  tree: ModelTreeProvider,
  id: string
): Promise<void> {
  const found = tree.find(id) ?? (await models.listInstalled()).find((m) => m.id === id);
  if (!found) {
    void vscode.window.showWarningMessage('モデルが見つかりませんでした。一覧を更新してください。');
    return;
  }
  await activateModelWithProgress(models, found.ref);
}

async function activateModelWithProgress(models: ModelManager, ref: ModelRef): Promise<void> {
  const label = modelLabel(ref);
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `${label} に切り替えています`,
      cancellable: true
    },
    async (progress, token) => {
      const ctrl = new AbortController();
      token.onCancellationRequested(() => ctrl.abort());
      try {
        await models.activate(
          ref,
          (message, pct) =>
            progress.report({
              message: pct !== undefined ? `${message} (${Math.round(pct)}%)` : message
            }),
          ctrl.signal
        );
        void vscode.window.showInformationMessage(
          `モデルを ${label} に切り替えました。以降の会話・スウォームはこのモデルで動きます。`
        );
      } catch (err) {
        if (isAbort(err) || ctrl.signal.aborted) {
          void vscode.window.showInformationMessage('切り替えを中止しました。');
          return;
        }
        showError(`${label} への切り替えに失敗しました`, err);
      }
    }
  );
}

/* ------------------------------ 削除フロー ------------------------------ */

export async function removeModelFlow(
  models: ModelManager,
  tree: ModelTreeProvider,
  id?: string
): Promise<void> {
  let target: InstalledModel | undefined;
  if (id) {
    target = tree.find(id) ?? (await models.listInstalled()).find((m) => m.id === id);
  } else {
    const list = await models.listInstalled();
    if (list.length === 0) {
      void vscode.window.showInformationMessage('削除できるモデルがありません。');
      return;
    }
    const picked = await vscode.window.showQuickPick(
      list.map((m) => ({
        label: `${m.active ? '$(pass-filled)' : m.partial ? '$(warning)' : '$(chip)'} ${m.label}`,
        description: [
          m.active ? '使用中 (削除不可)' : '',
          m.partial ? 'ダウンロード未完了' : '',
          m.sizeBytes > 0 ? formatBytes(m.sizeBytes) : ''
        ]
          .filter(Boolean)
          .join(' · '),
        detail: m.backend === 'ollama' ? 'Ollama' : 'llama.cpp',
        model: m
      })),
      {
        title: '削除するモデルを選択',
        placeHolder: '容量を空けたいモデルを選んでください',
        ignoreFocusOut: true
      }
    );
    target = picked?.model;
  }
  if (!target) {
    return;
  }

  // 使用中のモデルは削除できない。
  // 確認ダイアログを出したあとに失敗させると徒労になるので、ここで止める。
  if (target.active) {
    void vscode.window.showWarningMessage(
      `${target.label} は使用中のモデルなので削除できません。` +
        '「使用するモデルを切り替える」で別のモデルに切り替えてから削除してください。'
    );
    return;
  }

  const size = target.sizeBytes > 0 ? formatBytes(target.sizeBytes) : 'サイズ不明';
  const confirm = await vscode.window.showWarningMessage(
    `${target.label} を削除しますか？ (${size} が解放されます)`,
    { modal: true, detail: '削除は取り消せません。必要になったら再度ダウンロードできます。' },
    '削除する'
  );
  if (confirm !== '削除する') {
    return;
  }

  try {
    await models.remove(target);
    void vscode.window.showInformationMessage(
      `${target.label} を削除しました (${size} 解放)。`
    );
  } catch (err) {
    showError('削除に失敗しました', err);
  }
}

/* ------------------------------ 各入口の実装 ------------------------------ */

async function pickFromCatalog(): Promise<ModelRef | undefined> {
  const totalRam = os.totalmem() / 1024 ** 3;
  const items: (vscode.QuickPickItem & { entryId?: string })[] = [];
  let lastFamily = '';
  for (const e of MODEL_CATALOG) {
    if (e.family !== lastFamily) {
      items.push({ label: e.family, kind: vscode.QuickPickItemKind.Separator });
      lastFamily = e.family;
    }
    const fit = fitsInMemory(e, totalRam);
    const badges = [
      `約 ${e.approxSizeGb}GB`,
      `推奨 ${e.minRamGb}GB RAM`,
      e.nativeContext ? `${e.nativeContext.toLocaleString()} ctx` : '',
      e.tools ? 'ツール可' : '',
      e.thinking ? '思考可' : '',
      e.license ?? ''
    ].filter(Boolean);
    items.push({
      label: `${fit.fits ? '$(chip)' : '$(warning)'} ${e.label}`,
      description: badges.join(' · '),
      detail: fit.fits ? e.description : `${e.description}\n⚠ ${fit.note}`,
      entryId: e.id
    });
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: `モデルを選ぶ (この端末のメモリ: 約 ${totalRam.toFixed(1)}GB)`,
    placeHolder: '⚠ が付いているものはメモリ不足の可能性があります',
    ignoreFocusOut: true,
    matchOnDetail: true
  });
  if (!picked?.entryId) {
    return undefined;
  }
  const entry = catalogById(picked.entryId);
  if (!entry) {
    return undefined;
  }

  // メモリ不足なら明示的に確認する (勝手に進めて固まらせない)
  const fit = fitsInMemory(entry, totalRam);
  if (!fit.fits) {
    const go = await vscode.window.showWarningMessage(
      `${entry.label} はこの端末のメモリを超える可能性があります。`,
      { modal: true, detail: fit.note },
      'それでも追加する'
    );
    if (go !== 'それでも追加する') {
      return undefined;
    }
  }

  const backend = await chooseBackend(entry.ollamaTag !== undefined, entry.gguf !== undefined);
  if (!backend) {
    return undefined;
  }
  if (backend === 'ollama') {
    return entry.ollamaTag ? { kind: 'ollama', tag: entry.ollamaTag } : undefined;
  }
  return entry.gguf ? { kind: 'gguf', repo: entry.gguf.repo, file: entry.gguf.file } : undefined;
}

/** どちらのバックエンドで入れるか (片方しか無ければ自動決定) */
async function chooseBackend(
  hasOllama: boolean,
  hasGguf: boolean
): Promise<BackendKind | undefined> {
  if (hasOllama && !hasGguf) {
    return 'ollama';
  }
  if (!hasOllama && hasGguf) {
    return 'llamacpp';
  }
  if (!hasOllama && !hasGguf) {
    return undefined;
  }
  const s = getSettings();
  // backend 設定が明示されているならそれに従い、余計な質問をしない
  if (s.runtime.backend === 'ollama') {
    return 'ollama';
  }
  if (s.runtime.backend === 'llamacpp') {
    return 'llamacpp';
  }
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: '$(server) Ollama で入れる (推奨)',
        detail: 'モデル管理が簡単。複数モデルを保持したまま切り替えられます',
        value: 'ollama' as const
      },
      {
        label: '$(file-binary) llama.cpp (GGUF) で入れる',
        detail: 'GGUF ファイルを直接管理します。量子化を細かく選べます',
        value: 'llamacpp' as const
      }
    ],
    { title: '導入方法を選択', ignoreFocusOut: true }
  );
  return picked?.value;
}

async function pickFromHuggingFace(): Promise<ModelRef | undefined> {
  const query = await vscode.window.showInputBox({
    title: 'HuggingFace で GGUF モデルを検索',
    prompt: 'モデル名の一部を入力してください (APIキー不要)',
    placeHolder: '例: Qwen3.8, llama-3.3, deepseek-r1',
    ignoreFocusOut: true
  });
  if (!query?.trim()) {
    return undefined;
  }

  const hits = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `検索中: ${query}` },
    () => searchGgufModels(query.trim(), 30)
  );
  if (hits.length === 0) {
    void vscode.window.showWarningMessage(
      `「${query}」に一致する GGUF モデルが見つかりませんでした。` +
        '別の語で検索するか、リポジトリ名を直接入力してください。'
    );
    return undefined;
  }

  const picked = await vscode.window.showQuickPick(
    hits.map((h) => ({
      label: `$(repo) ${h.repo}`,
      description: [
        `DL ${h.downloads.toLocaleString()}`,
        `♥ ${h.likes}`,
        h.license ?? '',
        h.gated ? '⚠ 許諾必要' : ''
      ]
        .filter(Boolean)
        .join(' · '),
      repo: h.repo,
      gated: h.gated
    })),
    {
      title: `検索結果 (${hits.length} 件) — ダウンロード数順`,
      placeHolder: 'リポジトリを選ぶと、中の GGUF ファイル一覧から選べます',
      ignoreFocusOut: true
    }
  );
  if (!picked) {
    return undefined;
  }
  if (picked.gated) {
    void vscode.window.showWarningMessage(
      `${picked.repo} は利用許諾が必要 (gated) なため自動ダウンロードできません。` +
        'HuggingFace で許諾後、ダウンロードしたファイルを「端末内の GGUF ファイルを選ぶ」から追加してください。'
    );
    return undefined;
  }
  return await pickFileInRepo(picked.repo);
}

/** リポジトリ内の GGUF ファイルを選ばせる */
async function pickFileInRepo(repo: string): Promise<ModelRef | undefined> {
  const info = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: `${repo} のファイルを取得中…` },
    async () => {
      try {
        return await listRepoGgufFiles(repo);
      } catch (err) {
        showError(`${repo} のファイル一覧を取得できませんでした`, err);
        return undefined;
      }
    }
  );
  if (!info) {
    return undefined;
  }
  if (info.ggufFiles.length === 0) {
    void vscode.window.showWarningMessage(
      `${repo} に GGUF ファイルがありません。GGUF 形式で配布されているリポジトリ (例: 末尾が -GGUF) を選んでください。`
    );
    return undefined;
  }

  const recommended = pickGgufFile(info.ggufFiles);
  const names = info.ggufFiles.slice().sort((a, b) => a.localeCompare(b));

  // 実サイズを HEAD で先に引く。GB 単位のダウンロードを
  // 容量も分からないまま始めさせないため。
  // 取得できなくても選択は続行できる (0 = 不明として扱う)。
  const sizes = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: '容量を確認中…' },
    async () => {
      const entries = await pooledMap(names, 6, async (f) => {
        const bytes = await headFileSize(repo, f);
        return [f, bytes] as const;
      });
      return new Map(entries);
    }
  );

  const freeNote = (bytes: number): string => {
    if (bytes <= 0) {
      return 'サイズ不明';
    }
    const ramGb = os.totalmem() / 1024 ** 3;
    const needGb = bytes / 1024 ** 3;
    // 量子化モデルはおおむねファイルサイズ + 数割のメモリを要する
    return needGb * 1.2 > ramGb
      ? `${formatBytes(bytes)} ⚠ この端末のメモリ (${ramGb.toFixed(0)}GB) では厳しい`
      : formatBytes(bytes);
  };

  const items = names.map((f) => ({
    label: `${f === recommended ? '$(star-full)' : '$(file-binary)'} ${f}`,
    description: freeNote(sizes.get(f) ?? 0),
    detail: f === recommended ? 'おすすめ (品質と容量のバランス)' : undefined,
    file: f
  }));

  const picked = await vscode.window.showQuickPick(items, {
    title: `${repo} の GGUF (${info.ggufFiles.length} 件)`,
    placeHolder: '量子化を選んでください。小さいほど軽量・低品質です',
    ignoreFocusOut: true
  });
  if (!picked) {
    return undefined;
  }
  return { kind: 'gguf', repo, file: picked.file };
}

async function pickFromInput(): Promise<ModelRef | undefined> {
  const input = await vscode.window.showInputBox({
    title: 'モデルを直接指定',
    prompt: 'Ollama タグ / HuggingFace のリポジトリ・URL / ローカル GGUF パス',
    placeHolder: '例: qwen3.8:27b / unsloth/Qwen3.8-27B-GGUF:Q4_K_M / https://huggingface.co/...',
    ignoreFocusOut: true,
    validateInput: (v) => {
      if (!v.trim()) {
        return undefined;
      }
      return parseUserInput(v) ? undefined : '解釈できない形式です。タグ・repo・URL・パスのいずれかを入力してください。';
    }
  });
  if (!input?.trim()) {
    return undefined;
  }
  const parsed = parseUserInput(input);
  if (!parsed) {
    void vscode.window.showWarningMessage('入力を解釈できませんでした。');
    return undefined;
  }

  // repo だけ指定された場合はファイル一覧から選ばせる
  if (parsed.ref.kind === 'gguf' && parsed.ref.repo && !parsed.ref.file) {
    return await pickFileInRepo(parsed.ref.repo);
  }

  // 解釈内容をユーザーに確認する (取り違えたまま大容量DLさせない)
  const ok = await vscode.window.showQuickPick(
    [
      { label: '$(check) この内容で追加する', value: true },
      { label: '$(x) やめる', value: false }
    ],
    {
      title: '解釈を確認',
      placeHolder: parsed.note,
      ignoreFocusOut: true
    }
  );
  return ok?.value ? parsed.ref : undefined;
}

async function pickFromLocalFile(): Promise<ModelRef | undefined> {
  const picked = await vscode.window.showOpenDialog({
    title: '使用する GGUF ファイルを選択',
    canSelectMany: false,
    canSelectFolders: false,
    filters: { 'GGUF モデル': ['gguf'] },
    openLabel: 'このモデルを使う'
  });
  const file = picked?.[0];
  if (!file) {
    return undefined;
  }
  const p = file.fsPath;
  const name = p.replace(/\\/g, '/').split('/').pop() ?? p;
  return { kind: 'gguf', file: name, localPath: p };
}

/* ------------------------------ 一覧表示 ------------------------------ */

export async function showModelsFlow(models: ModelManager): Promise<void> {
  const list = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'モデルを確認中…' },
    () => models.listInstalled()
  );
  const total = ModelManager.totalSize(list);
  const lines = [
    `# ${PRODUCT_NAME} — 端末内のモデル`,
    '',
    `- 使用中: **${models.activeLabel()}**`,
    `- 導入済み: ${list.length} 個`,
    `- 合計容量: ${formatBytes(total)}`,
    '',
    '初回セットアップ以外でも、いつでもモデルを追加・切替・削除できます。',
    'コマンドパレットの「Qwen3.8 Max: モデルを追加」から、',
    'おすすめ一覧 / HuggingFace 検索 / 直接指定 / ローカルファイルのいずれかで追加してください。',
    ''
  ];
  if (list.length === 0) {
    lines.push('---', '', 'まだモデルがありません。');
  } else {
    lines.push(
      '| モデル | バックエンド | 容量 | 状態 | 詳細 |',
      '|---|---|---|---|---|',
      ...list.map((m) =>
        [
          '',
          m.label,
          m.backend === 'ollama' ? 'Ollama' : 'llama.cpp',
          m.sizeBytes > 0 ? formatBytes(m.sizeBytes) : '不明',
          m.active ? '**使用中**' : m.partial ? '⚠ 未完了' : '待機',
          m.detail ?? '',
          ''
        ].join(' | ')
      )
    );
  }
  const doc = await vscode.workspace.openTextDocument({
    content: lines.join('\n'),
    language: 'markdown'
  });
  await vscode.window.showTextDocument(doc, { preview: true });
}

/* -------------------------------- 補助 -------------------------------- */

function showError(title: string, err: unknown): void {
  const msg = err instanceof Error ? err.message : String(err);
  log.warn('models', `${title}: ${msg}`);
  void vscode.window.showErrorMessage(`${title}: ${msg}`);
}

/** 現在アクティブなモデルの id (ツリー選択の初期値などに使う) */
export function activeModelId(models: ModelManager): string | undefined {
  const ref = models.activeRef();
  return ref ? modelId(ref) : undefined;
}
