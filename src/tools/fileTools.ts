import * as vscode from 'vscode';
import * as path from 'path';
import { getSettings } from '../core/config';
import { truncate } from '../core/util';
import type { ToolResult } from '../core/types';
import type { Tool, ToolContext } from './registry';

/** ワークスペースルート。無い場合は明示エラーにする。 */
export function workspaceRoot(): vscode.Uri {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    throw new Error(
      'ワークスペースが開かれていません。フォルダを開いてから再実行してください。'
    );
  }
  return folders[0].uri;
}

/** 相対パスを安全に解決 (ワークスペース外への脱出を禁止) */
export function resolveInWorkspace(rel: string): vscode.Uri {
  const root = workspaceRoot();
  const cleaned = String(rel ?? '').replace(/^[/\\]+/, '');
  const target = vscode.Uri.joinPath(root, cleaned);
  const rootPath = path.resolve(root.fsPath);
  const targetPath = path.resolve(target.fsPath);
  if (targetPath !== rootPath && !targetPath.startsWith(rootPath + path.sep)) {
    throw new Error(`ワークスペース外へのアクセスは禁止されています: ${rel}`);
  }
  return target;
}

async function confirmWrite(pathLabel: string): Promise<boolean> {
  const s = getSettings();
  if (!s.tools.writeRequireApproval) {
    return true;
  }
  const pick = await vscode.window.showWarningMessage(
    `Qwen3.8 Max がファイルを書き込みます: ${pathLabel}`,
    { modal: true },
    '許可',
    '今後は確認しない',
    '拒否'
  );
  if (pick === '今後は確認しない') {
    await vscode.workspace
      .getConfiguration('qwen38max')
      .update('tools.writeRequireApproval', false, vscode.ConfigurationTarget.Global);
    return true;
  }
  return pick === '許可';
}

export const readFileTool: Tool = {
  schema: {
    name: 'read_file',
    description:
      'ワークスペース内のファイルを読み取る。行範囲を指定すると該当部分のみ返す。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'ワークスペース相対パス' },
        start_line: { type: 'number', description: '開始行 (1始まり、省略可)' },
        end_line: { type: 'number', description: '終了行 (省略可)' }
      },
      required: ['path']
    }
  },
  async run(args): Promise<ToolResult> {
    const rel = String(args.path ?? '');
    const uri = resolveInWorkspace(rel);
    const bytes = await vscode.workspace.fs.readFile(uri);
    const text = Buffer.from(bytes).toString('utf-8');
    const start = typeof args.start_line === 'number' ? Math.max(1, args.start_line) : undefined;
    const end = typeof args.end_line === 'number' ? args.end_line : undefined;
    let body = text;
    if (start !== undefined || end !== undefined) {
      const lines = text.split('\n');
      body = lines.slice((start ?? 1) - 1, end ?? lines.length).join('\n');
    }
    return {
      ok: true,
      content: `${rel} の内容:\n\`\`\`\n${truncate(body, 40000)}\n\`\`\``,
      summary: `読み取り: ${rel}`
    };
  }
};

export const writeFileTool: Tool = {
  schema: {
    name: 'write_file',
    description:
      'ワークスペース内にファイルを新規作成または全体上書きする。親ディレクトリは自動作成される。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'ワークスペース相対パス' },
        content: { type: 'string', description: 'ファイル全体の内容' }
      },
      required: ['path', 'content']
    }
  },
  async run(args, ctx: ToolContext): Promise<ToolResult> {
    const rel = String(args.path ?? '');
    const content = String(args.content ?? '');
    if (!rel) {
      return { ok: false, content: 'path が指定されていません。' };
    }
    if (!(await confirmWrite(rel))) {
      return { ok: false, content: `ユーザーが ${rel} への書き込みを拒否しました。別の方法を検討してください。` };
    }
    const uri = resolveInWorkspace(rel);
    const dir = uri.with({ path: path.posix.dirname(uri.path) });
    await vscode.workspace.fs.createDirectory(dir);
    await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf-8'));
    ctx.notify?.(`ファイル書き込み: ${rel} (${content.length} 文字)`);
    return {
      ok: true,
      content: `${rel} に ${content.length} 文字を書き込みました。`,
      summary: `書き込み: ${rel}`
    };
  }
};

export const editFileTool: Tool = {
  schema: {
    name: 'edit_file',
    description:
      'ファイル内の文字列を置換する。old_string は一意に一致する必要がある。部分的な修正に使う。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'ワークスペース相対パス' },
        old_string: { type: 'string', description: '置換対象の既存文字列' },
        new_string: { type: 'string', description: '置換後の文字列' },
        replace_all: { type: 'boolean', description: '全件置換するか (既定 false)' }
      },
      required: ['path', 'old_string', 'new_string']
    }
  },
  async run(args, ctx: ToolContext): Promise<ToolResult> {
    const rel = String(args.path ?? '');
    const oldStr = String(args.old_string ?? '');
    const newStr = String(args.new_string ?? '');
    const all = args.replace_all === true;
    if (!oldStr) {
      return { ok: false, content: 'old_string が空です。' };
    }
    const uri = resolveInWorkspace(rel);
    const bytes = await vscode.workspace.fs.readFile(uri);
    const text = Buffer.from(bytes).toString('utf-8');
    const count = text.split(oldStr).length - 1;
    if (count === 0) {
      return {
        ok: false,
        content: `${rel} に old_string が見つかりません。read_file で現在の内容を確認してから再試行してください。`
      };
    }
    if (count > 1 && !all) {
      return {
        ok: false,
        content: `${rel} に old_string が ${count} 箇所あります。より長い文脈を含めるか replace_all=true を指定してください。`
      };
    }
    if (!(await confirmWrite(rel))) {
      return { ok: false, content: `ユーザーが ${rel} の編集を拒否しました。` };
    }
    const updated = all ? text.split(oldStr).join(newStr) : text.replace(oldStr, newStr);
    await vscode.workspace.fs.writeFile(uri, Buffer.from(updated, 'utf-8'));
    ctx.notify?.(`ファイル編集: ${rel}`);
    return {
      ok: true,
      content: `${rel} を編集しました (${all ? count : 1} 箇所)。`,
      summary: `編集: ${rel}`
    };
  }
};

export const listDirTool: Tool = {
  schema: {
    name: 'list_dir',
    description: 'ディレクトリの内容を一覧する。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'ワークスペース相対パス (省略時はルート)' }
      }
    }
  },
  async run(args): Promise<ToolResult> {
    const rel = String(args.path ?? '');
    const uri = rel ? resolveInWorkspace(rel) : workspaceRoot();
    const entries = await vscode.workspace.fs.readDirectory(uri);
    const lines = entries
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, type]) => `${type === vscode.FileType.Directory ? '[dir] ' : '[file]'} ${name}`);
    return {
      ok: true,
      content: `${rel || '.'} の内容 (${entries.length} 件):\n${lines.join('\n')}`,
      summary: `一覧: ${rel || '.'}`
    };
  }
};

export const searchCodeTool: Tool = {
  schema: {
    name: 'search_code',
    description:
      'ワークスペース内をテキスト検索し、一致した箇所をファイル名と行番号付きで返す。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '検索文字列 (正規表現可)' },
        include: { type: 'string', description: 'glob 絞り込み (例 **/*.ts)' },
        max_results: { type: 'number', description: '最大件数 (既定 60)' }
      },
      required: ['query']
    }
  },
  async run(args): Promise<ToolResult> {
    const query = String(args.query ?? '');
    const include = args.include ? String(args.include) : '**/*';
    const max = typeof args.max_results === 'number' ? args.max_results : 60;
    if (!query) {
      return { ok: false, content: 'query が空です。' };
    }
    let re: RegExp;
    try {
      re = new RegExp(query, 'gi');
    } catch {
      re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    }
    const files = await vscode.workspace.findFiles(
      include,
      '**/{node_modules,dist,out,.git,build,target,vendor}/**',
      3000
    );
    const hits: string[] = [];
    for (const f of files) {
      if (hits.length >= max) {
        break;
      }
      let text: string;
      try {
        const bytes = await vscode.workspace.fs.readFile(f);
        if (bytes.byteLength > 2_000_000) {
          continue;
        }
        text = Buffer.from(bytes).toString('utf-8');
      } catch {
        continue;
      }
      if (!re.test(text)) {
        re.lastIndex = 0;
        continue;
      }
      re.lastIndex = 0;
      const relPath = vscode.workspace.asRelativePath(f, false);
      const lines = text.split('\n');
      for (let i = 0; i < lines.length && hits.length < max; i++) {
        re.lastIndex = 0;
        if (re.test(lines[i])) {
          hits.push(`${relPath}:${i + 1}: ${lines[i].trim().slice(0, 240)}`);
        }
      }
    }
    return {
      ok: true,
      content:
        hits.length > 0
          ? `検索「${query}」の一致 ${hits.length} 件:\n${hits.join('\n')}`
          : `検索「${query}」に一致はありませんでした。`,
      summary: `コード検索: ${query} (${hits.length}件)`
    };
  }
};

export const deleteFileTool: Tool = {
  schema: {
    name: 'delete_path',
    description: 'ワークスペース内のファイルまたはディレクトリを削除する。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'ワークスペース相対パス' },
        recursive: { type: 'boolean', description: 'ディレクトリを再帰削除するか' }
      },
      required: ['path']
    }
  },
  async run(args, ctx: ToolContext): Promise<ToolResult> {
    const rel = String(args.path ?? '');
    const uri = resolveInWorkspace(rel);
    const pick = await vscode.window.showWarningMessage(
      `Qwen3.8 Max が削除しようとしています: ${rel}`,
      { modal: true },
      '削除を許可',
      '拒否'
    );
    if (pick !== '削除を許可') {
      return { ok: false, content: `ユーザーが ${rel} の削除を拒否しました。` };
    }
    await vscode.workspace.fs.delete(uri, {
      recursive: args.recursive === true,
      useTrash: true
    });
    ctx.notify?.(`削除: ${rel}`, 'warn');
    return { ok: true, content: `${rel} を削除しました。`, summary: `削除: ${rel}` };
  }
};

export const openFileTool: Tool = {
  schema: {
    name: 'open_in_editor',
    description: 'ファイルを VS Code のエディタで開いてユーザーに見せる。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'ワークスペース相対パス' }
      },
      required: ['path']
    }
  },
  async run(args): Promise<ToolResult> {
    const rel = String(args.path ?? '');
    const uri = resolveInWorkspace(rel);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc, { preview: false });
    return { ok: true, content: `${rel} をエディタで開きました。`, summary: `開く: ${rel}` };
  }
};

/* -------------------------------------------------------------------------- */
/*                          フォルダ操作 (作成・移動・複製)                     */
/* -------------------------------------------------------------------------- */

/** ディレクトリかどうか。存在しない場合は undefined。 */
async function statType(uri: vscode.Uri): Promise<vscode.FileType | undefined> {
  try {
    const st = await vscode.workspace.fs.stat(uri);
    return st.type;
  } catch {
    return undefined;
  }
}

export const createDirTool: Tool = {
  schema: {
    name: 'create_dir',
    description:
      'ワークスペース内にフォルダを作成する。親フォルダも同時に作成される。' +
      '既に存在する場合は成功として扱う。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'ワークスペース相対パス' }
      },
      required: ['path']
    }
  },
  async run(args, ctx: ToolContext): Promise<ToolResult> {
    const rel = String(args.path ?? '');
    if (!rel) {
      return { ok: false, content: 'path が指定されていません。' };
    }
    const uri = resolveInWorkspace(rel);
    const existing = await statType(uri);
    if (existing === vscode.FileType.File) {
      // 同名ファイルがあるとフォルダは作れない。
      // ここを黙って成功にすると、以降の書き込みが謎のエラーになる。
      return {
        ok: false,
        content: `${rel} は既にファイルとして存在します。別の名前を使ってください。`
      };
    }
    if (existing === vscode.FileType.Directory) {
      return {
        ok: true,
        content: `${rel} は既に存在します。`,
        summary: `フォルダ確認: ${rel}`
      };
    }
    if (!(await confirmWrite(rel))) {
      return { ok: false, content: `ユーザーが ${rel} の作成を拒否しました。` };
    }
    await vscode.workspace.fs.createDirectory(uri);
    ctx.notify?.(`フォルダ作成: ${rel}`);
    return { ok: true, content: `${rel} を作成しました。`, summary: `フォルダ作成: ${rel}` };
  }
};

export const movePathTool: Tool = {
  schema: {
    name: 'move_path',
    description:
      'ワークスペース内のファイルまたはフォルダを移動・改名する。' +
      '移動先の親フォルダは自動作成される。',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: '移動元のワークスペース相対パス' },
        to: { type: 'string', description: '移動先のワークスペース相対パス' },
        overwrite: { type: 'boolean', description: '既存を上書きするか (既定 false)' }
      },
      required: ['from', 'to']
    }
  },
  async run(args, ctx: ToolContext): Promise<ToolResult> {
    const relFrom = String(args.from ?? '');
    const relTo = String(args.to ?? '');
    if (!relFrom || !relTo) {
      return { ok: false, content: 'from と to の両方が必要です。' };
    }
    const src = resolveInWorkspace(relFrom);
    const dst = resolveInWorkspace(relTo);
    if (src.path === dst.path) {
      return { ok: false, content: '移動元と移動先が同じです。' };
    }
    if ((await statType(src)) === undefined) {
      return { ok: false, content: `${relFrom} が存在しません。` };
    }
    const overwrite = args.overwrite === true;
    if (!overwrite && (await statType(dst)) !== undefined) {
      return {
        ok: false,
        content: `${relTo} は既に存在します。上書きするなら overwrite=true を指定してください。`
      };
    }
    // フォルダを自分の子孫へ移動すると無限ループやデータ消失を招く。
    // fs API が防いでくれる保証は無いので明示的に弾く。
    if (dst.path.startsWith(src.path.replace(/\/*$/, '') + '/')) {
      return {
        ok: false,
        content: `${relTo} は ${relFrom} の内部です。フォルダを自分の中へ移動できません。`
      };
    }
    if (!(await confirmWrite(`${relFrom} → ${relTo}`))) {
      return { ok: false, content: `ユーザーが ${relFrom} の移動を拒否しました。` };
    }
    const parent = dst.with({ path: path.posix.dirname(dst.path) });
    await vscode.workspace.fs.createDirectory(parent);
    await vscode.workspace.fs.rename(src, dst, { overwrite });
    ctx.notify?.(`移動: ${relFrom} → ${relTo}`);
    return {
      ok: true,
      content: `${relFrom} を ${relTo} へ移動しました。`,
      summary: `移動: ${relFrom} → ${relTo}`
    };
  }
};

export const copyPathTool: Tool = {
  schema: {
    name: 'copy_path',
    description:
      'ワークスペース内のファイルまたはフォルダを複製する。フォルダは中身ごとコピーされる。',
    parameters: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'コピー元のワークスペース相対パス' },
        to: { type: 'string', description: 'コピー先のワークスペース相対パス' },
        overwrite: { type: 'boolean', description: '既存を上書きするか (既定 false)' }
      },
      required: ['from', 'to']
    }
  },
  async run(args, ctx: ToolContext): Promise<ToolResult> {
    const relFrom = String(args.from ?? '');
    const relTo = String(args.to ?? '');
    if (!relFrom || !relTo) {
      return { ok: false, content: 'from と to の両方が必要です。' };
    }
    const src = resolveInWorkspace(relFrom);
    const dst = resolveInWorkspace(relTo);
    if (src.path === dst.path) {
      return { ok: false, content: 'コピー元とコピー先が同じです。' };
    }
    if ((await statType(src)) === undefined) {
      return { ok: false, content: `${relFrom} が存在しません。` };
    }
    const overwrite = args.overwrite === true;
    if (!overwrite && (await statType(dst)) !== undefined) {
      return {
        ok: false,
        content: `${relTo} は既に存在します。上書きするなら overwrite=true を指定してください。`
      };
    }
    // 自分の中へのコピーは無限再帰になる
    if (dst.path.startsWith(src.path.replace(/\/*$/, '') + '/')) {
      return {
        ok: false,
        content: `${relTo} は ${relFrom} の内部です。フォルダを自分の中へコピーできません。`
      };
    }
    if (!(await confirmWrite(`${relFrom} → ${relTo}`))) {
      return { ok: false, content: `ユーザーが ${relFrom} の複製を拒否しました。` };
    }
    const parent = dst.with({ path: path.posix.dirname(dst.path) });
    await vscode.workspace.fs.createDirectory(parent);
    await vscode.workspace.fs.copy(src, dst, { overwrite });
    ctx.notify?.(`複製: ${relFrom} → ${relTo}`);
    return {
      ok: true,
      content: `${relFrom} を ${relTo} へ複製しました。`,
      summary: `複製: ${relFrom} → ${relTo}`
    };
  }
};

export const treeTool: Tool = {
  schema: {
    name: 'list_tree',
    description:
      'フォルダ構造を再帰的に一覧する。深さと件数に上限があるため、' +
      '大きなプロジェクトの全体像を把握するのに使う。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'ワークスペース相対パス (省略時はルート)' },
        max_depth: { type: 'number', description: '最大の深さ (既定 3、上限 10)' },
        max_entries: { type: 'number', description: '最大の表示件数 (既定 400、上限 5000)' }
      }
    }
  },
  async run(args): Promise<ToolResult> {
    const rel = String(args.path ?? '');
    const root = rel ? resolveInWorkspace(rel) : workspaceRoot();
    const maxDepth = clampNum(args.max_depth, 1, 10, 3);
    const maxEntries = clampNum(args.max_entries, 10, 5000, 400);
    // 巨大フォルダを丸ごと読むとコンテキストを食い潰すので、常に除外する。
    const skip = new Set([
      'node_modules',
      '.git',
      'dist',
      'out',
      'build',
      '.next',
      'target',
      '__pycache__',
      '.venv',
      'venv'
    ]);

    const lines: string[] = [];
    let count = 0;
    let truncated = false;
    let skipped = 0;

    const walk = async (uri: vscode.Uri, prefix: string, depth: number): Promise<void> => {
      if (depth > maxDepth || truncated) {
        return;
      }
      let entries: [string, vscode.FileType][];
      try {
        entries = await vscode.workspace.fs.readDirectory(uri);
      } catch {
        return; // 権限が無いフォルダは黙って飛ばす
      }
      // フォルダを先に、次にファイル。それぞれ名前順。
      entries.sort((a, b) => {
        const da = a[1] === vscode.FileType.Directory ? 0 : 1;
        const db = b[1] === vscode.FileType.Directory ? 0 : 1;
        return da !== db ? da - db : a[0].localeCompare(b[0]);
      });
      for (const [name, type] of entries) {
        if (count >= maxEntries) {
          truncated = true;
          return;
        }
        const isDir = type === vscode.FileType.Directory;
        if (isDir && skip.has(name)) {
          skipped++;
          lines.push(`${prefix}${name}/ (省略)`);
          count++;
          continue;
        }
        lines.push(`${prefix}${name}${isDir ? '/' : ''}`);
        count++;
        if (isDir) {
          await walk(vscode.Uri.joinPath(uri, name), prefix + '  ', depth + 1);
        }
      }
    };

    await walk(root, '', 1);

    const notes: string[] = [];
    if (truncated) {
      notes.push(
        `${maxEntries} 件で打ち切りました。max_entries を増やすか、` +
          'path を指定して範囲を絞ってください。'
      );
    }
    if (skipped > 0) {
      notes.push(`${skipped} 個の大容量フォルダ (node_modules 等) を省略しました。`);
    }
    return {
      ok: true,
      content:
        `${rel || '.'} の構造 (${count} 件, 深さ ${maxDepth} まで):\n` +
        lines.join('\n') +
        (notes.length > 0 ? `\n\n注: ${notes.join(' ')}` : ''),
      summary: `構造一覧: ${rel || '.'} (${count}件)`
    };
  }
};

/** ツール引数の数値を安全に丸める (不正値は既定へ) */
function clampNum(raw: unknown, min: number, max: number, fallback: number): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(n)));
}
