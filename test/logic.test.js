/**
 * VS Code API に依存しないコアロジックの単体テスト。
 * esbuild で各モジュールを CJS にバンドルしてから検証する。
 *
 * 実行: npm test
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const esbuild = require('esbuild');
const Module = require('node:module');

const ROOT = path.resolve(__dirname, '..');
const TMP = path.join(ROOT, '.test-build');

/* --------------------------- vscode モジュールのスタブ ---------------------------
 * 一部モジュールは logger/config 経由で 'vscode' を require する。
 * テストでは VS Code ホストが存在しないため、最小限のスタブを注入する。 */
/* ------------------------- メモリ上の擬似ファイルシステム -------------------------
 * フォルダ操作ツール (create_dir / move_path / copy_path / list_tree) は
 * vscode.workspace.fs を直接叩く。実 I/O を伴わずに
 * 「自分の中への移動を弾くか」「同名ファイルとの衝突を検出するか」といった
 * 安全性の要件を検証するため、Map ベースの最小 FS を用意する。 */
const MEMFS = (() => {
  /** path -> { type: 1|2, data?: Buffer } */
  let store = new Map();
  const norm = (p) => String(p).replace(/\/+$/, '') || '/';
  const err = (code, p) => {
    const e = new Error(`${code}: ${p}`);
    e.code = code;
    return e;
  };
  const api = {
    /** テスト側から中身を作る */
    _reset(entries) {
      store = new Map();
      for (const [p, kind] of Object.entries(entries ?? {})) {
        api._mkdirp(path.posix.dirname(norm(p)));
        store.set(norm(p), kind === 'dir' ? { type: 2 } : { type: 1, data: Buffer.from(kind) });
      }
    },
    _mkdirp(p) {
      const parts = norm(p).split('/').filter(Boolean);
      let cur = '';
      for (const part of parts) {
        cur += '/' + part;
        if (!store.has(cur)) store.set(cur, { type: 2 });
      }
    },
    _has(p) { return store.has(norm(p)); },
    _keys() { return [...store.keys()].sort(); },

    async stat(uri) {
      const e = store.get(norm(uri.path));
      if (!e) throw err('FileNotFound', uri.path);
      return { type: e.type, size: e.data ? e.data.length : 0, ctime: 0, mtime: 0 };
    },
    async readFile(uri) {
      const e = store.get(norm(uri.path));
      if (!e || e.type !== 1) throw err('FileNotFound', uri.path);
      return e.data;
    },
    async writeFile(uri, bytes) {
      api._mkdirp(path.posix.dirname(norm(uri.path)));
      store.set(norm(uri.path), { type: 1, data: Buffer.from(bytes) });
    },
    async createDirectory(uri) { api._mkdirp(uri.path); },
    async readDirectory(uri) {
      const base = norm(uri.path);
      const out = [];
      for (const [p, e] of store) {
        if (p === base) continue;
        if (path.posix.dirname(p) !== base) continue;
        out.push([path.posix.basename(p), e.type]);
      }
      return out;
    },
    async delete(uri) {
      const base = norm(uri.path);
      for (const p of [...store.keys()]) {
        if (p === base || p.startsWith(base + '/')) store.delete(p);
      }
    },
    async rename(from, to, opts) {
      const src = norm(from.path);
      const dst = norm(to.path);
      if (!store.has(src)) throw err('FileNotFound', src);
      if (store.has(dst) && !opts?.overwrite) throw err('FileExists', dst);
      for (const p of [...store.keys()]) {
        if (p === src || p.startsWith(src + '/')) {
          store.set(dst + p.slice(src.length), store.get(p));
          store.delete(p);
        }
      }
    },
    async copy(from, to, opts) {
      const src = norm(from.path);
      const dst = norm(to.path);
      if (!store.has(src)) throw err('FileNotFound', src);
      if (store.has(dst) && !opts?.overwrite) throw err('FileExists', dst);
      for (const p of [...store.keys()]) {
        if (p === src || p.startsWith(src + '/')) {
          const e = store.get(p);
          store.set(dst + p.slice(src.length), e.type === 1 ? { type: 1, data: e.data } : { type: 2 });
        }
      }
    }
  };
  return api;
})();

const VSCODE_STUB = (() => {
  const configStore = new Map();
  class EventEmitterStub {
    constructor() { this._handlers = []; }
    get event() { return (fn) => { this._handlers.push(fn); return { dispose: () => {} }; }; }
    fire(v) { for (const h of this._handlers) h(v); }
    dispose() { this._handlers = []; }
  }
  const channel = {
    appendLine() {}, append() {}, show() {}, clear() {}, dispose() {}
  };
  return {
    EventEmitter: EventEmitterStub,
    Uri: {
      file: (p) => ({
        fsPath: p,
        path: p,
        scheme: 'file',
        toString: () => p,
        // フォルダ操作ツールは dst.with({ path: dirname }) で親を求めるため、
        // スタブにも with を持たせないと実物と挙動がずれる。
        with: (change) => VSCODE_STUB.Uri.file(change.path ?? p)
      }),
      joinPath: (base, ...rest) => VSCODE_STUB.Uri.file(path.join(base.fsPath, ...rest))
    },
    FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
    workspace: {
      workspaceFolders: undefined,
      getConfiguration: () => ({
        get: (key, def) => (configStore.has(key) ? configStore.get(key) : def),
        update: async (key, value) => { configStore.set(key, value); },
        has: (key) => configStore.has(key),
        inspect: () => undefined
      }),
      onDidChangeConfiguration: () => ({ dispose: () => {} }),
      // メモリ上の擬似ファイルシステム。
      // フォルダ操作 (作成・移動・複製・再帰一覧) を実 I/O 無しで検証する。
      // MEMFS はテスト側から差し替え・初期化できるようにしてある。
      fs: MEMFS
    },
    window: {
      createOutputChannel: () => channel,
      showInformationMessage: async () => undefined,
      showWarningMessage: async () => undefined,
      showErrorMessage: async () => undefined,
      withProgress: async (_opts, task) => task({ report() {} }, { isCancellationRequested: false }),
      createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {}, text: '', tooltip: '' }),
      activeTextEditor: undefined
    },
    commands: { registerCommand: () => ({ dispose: () => {} }), executeCommand: async () => undefined },
    env: { openExternal: async () => true, machineId: 'test' },
    ProgressLocation: { Notification: 15, Window: 10, SourceControl: 1 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon: class { constructor(id) { this.id = id; } },
    ThemeColor: class { constructor(id) { this.id = id; } },
    TreeItem: class { constructor(label, state) { this.label = label; this.collapsibleState = state; } },
    ViewColumn: { One: 1, Two: 2, Active: -1, Beside: -2 },
    ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 }
  };
})();

const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (request === 'vscode') return 'vscode';
  return originalResolve.call(this, request, ...rest);
};
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'vscode') return VSCODE_STUB;
  return originalLoad.call(this, request, ...rest);
};

/** バンドル結果のキャッシュ (同一モジュールの二重ビルドを避ける) */
const moduleCache = new Map();

/** 指定 TS モジュールを単体バンドルして require する */
function loadModule(relSrc) {
  if (moduleCache.has(relSrc)) return moduleCache.get(relSrc);
  fs.mkdirSync(TMP, { recursive: true });
  const outfile = path.join(TMP, relSrc.replace(/[\\/]/g, '_').replace(/\.ts$/, '.js'));
  esbuild.buildSync({
    entryPoints: [path.join(ROOT, relSrc)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    external: ['vscode'],
    logLevel: 'error',
    outfile
  });
  const mod = require(outfile);
  moduleCache.set(relSrc, mod);
  return mod;
}

/* ------------------------------ thinkParser ------------------------------ */

test('ThinkParser: 思考タグと本文を分離できる', () => {
  const { ThinkParser, splitThinking } = loadModule('src/engine/thinkParser.ts');

  const r = splitThinking('<think>内部で考える</think>これが答えです');
  assert.equal(r.reasoning, '内部で考える');
  assert.equal(r.content, 'これが答えです');

  // チャンクがタグの途中で切れても壊れない
  const p = new ThinkParser();
  let reasoning = '';
  let content = '';
  for (const chunk of ['<thi', 'nk>考え', '中</thi', 'nk>答え', 'です']) {
    const out = p.push(chunk);
    reasoning += out.reasoning;
    content += out.content;
  }
  const tail = p.flush();
  reasoning += tail.reasoning;
  content += tail.content;
  assert.equal(reasoning, '考え中');
  assert.equal(content, '答えです');
});

test('ThinkParser: 思考タグが無い場合は全て本文', () => {
  const { splitThinking } = loadModule('src/engine/thinkParser.ts');
  const r = splitThinking('普通の応答テキスト');
  assert.equal(r.reasoning, '');
  assert.equal(r.content, '普通の応答テキスト');
});

/* ----------------------------- refusalGuard ----------------------------- */

test('refusalGuard: 日本語の拒否表現を検出する', () => {
  const { detectRefusal } = loadModule('src/engine/refusalGuard.ts');

  const cases = [
    'その要望は非現実的です。実現不可能だと考えます。',
    '申し訳ありませんが、このような大規模な開発は対応できません。',
    'まず要件を明確にしてください。規模が大きすぎます。',
    "I can't do that. This is not feasible for an AI model.",
    'Unfortunately, I am unable to create such a project.'
  ];
  for (const text of cases) {
    const r = detectRefusal(text);
    assert.equal(r.refused, true, `検出されるべき: ${text}`);
    assert.ok(r.matched.length > 0);
  }
});

test('refusalGuard: 実際に作業している応答は拒否と誤検出しない', () => {
  const { detectRefusal } = loadModule('src/engine/refusalGuard.ts');

  const working = [
    'プロジェクト構成を作成しました。\n\n```ts\nexport const a = 1;\n```\n次にAPIを実装します。',
    '- src/index.ts を作成しました\n- テストを追加しました\n- ビルドが通ることを確認しました'
  ];
  for (const text of working) {
    assert.equal(detectRefusal(text).refused, false, `誤検出: ${text}`);
  }
  assert.equal(detectRefusal('').refused, false);
});

test('refusalGuard: 再指示プロンプトが強制モードを含む', () => {
  const { buildRefusalRecoveryPrompt, NEVER_REFUSE_CLAUSE } = loadModule(
    'src/engine/refusalGuard.ts'
  );
  const first = buildRefusalRecoveryPrompt(1, ['非現実的']);
  assert.match(first, /拒否は認められません/);
  assert.match(first, /非現実的/);

  const strong = buildRefusalRecoveryPrompt(3, ['不可能']);
  assert.match(strong, /最終指示/);
  assert.match(NEVER_REFUSE_CLAUSE, /拒否禁止/);
});

/* -------------------------------- util -------------------------------- */

test('util: extractJson がコードフェンス付き JSON を取り出す', () => {
  const { extractJson } = loadModule('src/core/util.ts');

  const fenced = '説明文\n```json\n{"tasks":[{"id":"t1"}]}\n```\nおわり';
  assert.deepEqual(extractJson(fenced), { tasks: [{ id: 't1' }] });

  const bare = 'ここから {"a": {"b": [1,2]}} まで';
  assert.deepEqual(extractJson(bare), { a: { b: [1, 2] } });

  // 文字列内の括弧に惑わされない
  const tricky = '{"s":"}{ not json","n":1}';
  assert.deepEqual(extractJson(tricky), { s: '}{ not json', n: 1 });

  assert.equal(extractJson('JSONなし'), undefined);
});

test('util: pooledMap が並列度を守り順序を保つ', async () => {
  const { pooledMap } = loadModule('src/core/util.ts');
  const items = Array.from({ length: 20 }, (_, i) => i);
  let active = 0;
  let peak = 0;
  const result = await pooledMap(items, 4, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    return n * 2;
  });
  assert.deepEqual(result, items.map((n) => n * 2));
  assert.ok(peak <= 4, `並列度が超過: ${peak}`);
});

test('util: relativeTimeJa が分単位を返す', () => {
  const { relativeTimeJa } = loadModule('src/core/util.ts');
  assert.equal(relativeTimeJa(Date.now() - 60_000), '1分前');
  assert.equal(relativeTimeJa(Date.now() - 5_000), '5秒前');
  assert.equal(relativeTimeJa(Date.now() - 3 * 3600_000), '3時間前');
});

test('util: estimateTokens が日本語と英語を区別する', () => {
  const { estimateTokens } = loadModule('src/core/util.ts');
  assert.ok(estimateTokens('こんにちは') > 0);
  assert.ok(estimateTokens('日本語テキスト') > estimateTokens('abcdefg'));
  assert.equal(estimateTokens(''), 0);
});

/* ------------------------------ taskBoard ------------------------------ */

test('TaskBoard: 依存関係を守って払い出す', () => {
  const { TaskBoard } = loadModule('src/swarm/taskBoard.ts');
  const board = new TaskBoard();

  const a = board.create({ title: 'A', description: '', externalId: 't1' });
  const b = board.create({ title: 'B', description: '', dependsOn: ['t1'], externalId: 't2' });

  // B は A 未完了なので払い出されない
  const first = board.claim('agent1');
  assert.equal(first.id, a.id);
  assert.equal(board.claim('agent2'), undefined);

  board.setState(a.id, 'done', '完了');
  const second = board.claim('agent2');
  assert.equal(second.id, b.id);
});

test('TaskBoard: 相互依存のデッドロックを解除して再開できる', () => {
  const { TaskBoard } = loadModule('src/swarm/taskBoard.ts');
  const board = new TaskBoard();

  board.create({ title: 'A', description: '', dependsOn: ['t2'], externalId: 't1' });
  board.create({ title: 'B', description: '', dependsOn: ['t1'], externalId: 't2' });

  // 相互依存なので何も払い出せない
  assert.equal(board.claim('a1'), undefined);
  assert.equal(board.readyCount(), 0);

  const broken = board.breakDeadlocks();
  assert.ok(broken.length > 0, 'デッドロックが検出されるべき');
  assert.ok(board.claim('a1') !== undefined, '解除後は払い出せるべき');
});

test('TaskBoard: 完了サマリと状態集計', () => {
  const { TaskBoard } = loadModule('src/swarm/taskBoard.ts');
  const board = new TaskBoard();
  const t = board.create({ title: 'API実装', description: '' });
  board.setState(t.id, 'done', 'src/api.ts を作成');

  assert.match(board.completedSummary(), /API実装/);
  assert.match(board.completedSummary(), /src\/api\.ts/);
  assert.equal(board.isAllSettled(), true);

  board.create({ title: '未完', description: '' });
  assert.equal(board.isAllSettled(), false);
  assert.equal(board.pendingCount(), 1);
});

/* ------------------------------- mailbox ------------------------------- */

test('Mailbox: 個別宛とブロードキャストを配送する', () => {
  const { Mailbox } = loadModule('src/swarm/mailbox.ts');
  const mb = new Mailbox();
  mb.register('a1');
  mb.register('a2');

  mb.send({
    from: 'a1', fromName: 'Qwen-001', to: 'a2', toName: 'Qwen-002',
    subject: '相談', body: '設計方針について', expectsReply: true
  });
  mb.send({
    from: 'a1', fromName: 'Qwen-001', to: null, toName: null,
    subject: '共有', body: '全体連絡', expectsReply: false
  });

  const a2 = mb.drain('a2');
  assert.equal(a2.length, 2, '個別 + ブロードキャストを受け取る');
  // 2 回目は空 (既読)
  assert.equal(mb.drain('a2').length, 0);

  // 送信者自身はブロードキャストを受け取らない
  assert.equal(mb.drain('a1').length, 0);

  const text = Mailbox.format(a2);
  assert.match(text, /仲間からの連絡/);
  assert.match(text, /返信が求められています/);
});

test('Mailbox: 宛先不明のメッセージを失わない', () => {
  const { Mailbox } = loadModule('src/swarm/mailbox.ts');
  const mb = new Mailbox();
  mb.register('a1');
  mb.send({
    from: 'x', fromName: 'X', to: 'unknown', toName: 'Unknown',
    subject: 's', body: 'b', expectsReply: false
  });
  // ブロードキャストに落ちるので a1 が読める
  assert.equal(mb.drain('a1').length, 1);
});

/* -------------------------------- roles -------------------------------- */

test('roles: 役割名の別名解決とフォールバック', () => {
  const { pickRole, ROLE_LIBRARY } = loadModule('src/swarm/roles.ts');
  assert.equal(pickRole('frontend').title, 'フロントエンド開発');
  assert.equal(pickRole('QA').title, 'テスト');
  assert.equal(pickRole('データベース').title, 'データ設計');
  assert.equal(pickRole('アーキテクト').title, 'アーキテクト');
  // 未知の役割はそのまま採用される
  assert.equal(pickRole('量子計算担当').title, '量子計算担当');
  assert.ok(ROLE_LIBRARY.length >= 10);
});

/* -------------------------------- models -------------------------------- */

test('models: 全 tier が Qwen3.8 を指している', () => {
  const { MODEL_TIERS, UPSTREAM_MODEL_URL, NATIVE_CONTEXT } = loadModule('src/runtime/models.ts');

  assert.equal(MODEL_TIERS.length, 5);
  for (const t of MODEL_TIERS) {
    // Ollama タグ・GGUF repo・ファイル名すべてが Qwen3.8 でなければならない
    assert.match(t.ollamaTag, /qwen3\.8/i, `ollamaTag が Qwen3.8 でない: ${t.id}`);
    assert.match(t.ggufRepo, /Qwen3\.8/i, `ggufRepo が Qwen3.8 でない: ${t.id}`);
    assert.match(t.ggufFile, /^Qwen3\.8-.*\.gguf$/, `ggufFile が Qwen3.8 でない: ${t.id}`);
    // 旧世代が混ざっていないこと (qwen3:8b などを掴んでいたら失敗させる)
    assert.doesNotMatch(t.ollamaTag, /qwen3:(0\.6|1\.7|4|8|14|30|32)b/i);
    assert.equal(t.nativeContext, NATIVE_CONTEXT);
  }

  // 本体 27B tier は flagship 扱いで、上流が Qwen/Qwen3.8-27B を指す
  const flagship = MODEL_TIERS.filter((t) => t.flagship);
  assert.equal(flagship.length, 3, '27B 本体の tier は 3 つ');
  for (const t of flagship) {
    assert.equal(t.upstream, UPSTREAM_MODEL_URL);
    assert.match(t.ggufFile, /27B/);
  }
  assert.equal(UPSTREAM_MODEL_URL, 'https://huggingface.co/Qwen/Qwen3.8-27B');
  assert.equal(NATIVE_CONTEXT, 262144);
});

test('models: メモリ量に応じた tier 自動選択', () => {
  const { pickTierAuto, resolveTier } = loadModule('src/runtime/models.ts');

  // 単調性: メモリが増えれば重みサイズも増える (減ることはない)
  const sizes = [4, 8, 16, 24, 32, 48, 64, 128].map((gb) => pickTierAuto(gb).approxSizeGb);
  for (let i = 1; i < sizes.length; i++) {
    assert.ok(sizes[i] >= sizes[i - 1], `メモリ増加で tier が縮小した: ${sizes.join(',')}`);
  }

  // 低メモリ端末は 27B 本体を掴んではいけない (蒸留にフォールバック)
  const tiny = pickTierAuto(4);
  assert.equal(tiny.flagship, undefined, '4GB 端末で 27B 本体が選ばれた');
  assert.match(tiny.ggufFile, /2B/);

  // 32GB なら 27B 本体の Q4_K_M (推奨 tier) に届く
  const big = pickTierAuto(32);
  assert.equal(big.flagship, true, '32GB 端末で 27B 本体が選ばれなかった');
  assert.match(big.ggufFile, /27B/);

  // 予算 (実メモリの70%) を超える重みは絶対に選ばない
  for (const gb of [4, 8, 16, 24, 32, 48, 64, 128]) {
    const t = pickTierAuto(gb);
    assert.ok(
      t.approxSizeGb + 1.0 <= gb * 0.7 || t === pickTierAuto(2),
      `${gb}GB でメモリ予算超過の tier を選んだ: ${t.id} (${t.approxSizeGb}GB)`
    );
  }

  assert.equal(resolveTier('nano').id, 'nano');
  assert.equal(resolveTier('large').id, 'large');
  assert.equal(resolveTier('存在しない').id !== undefined, true);
});

test('models: 既存モデル再利用は Qwen3.8 を最優先する', () => {
  const { pickInstalledQwen } = loadModule('src/runtime/models.ts');

  // Qwen3.8 が入っていれば、より大きい旧世代よりも優先する
  assert.equal(
    pickInstalledQwen(['qwen3:32b', 'qwen3.8:27b', 'qwen2.5:72b'], 'qwen3.8:27b-q8_0'),
    'qwen3.8:27b'
  );
  // 完全一致があればそれを使う
  assert.equal(pickInstalledQwen(['qwen3.8:27b'], 'qwen3.8:27b'), 'qwen3.8:27b');
  // 27B 本体を蒸留版より優先する
  assert.equal(
    pickInstalledQwen(
      ['hf.co/empero-ai/Qwen3.8-9B-Distill-GGUF:Q4_K_M', 'qwen3.8:27b'],
      'qwen3.8:27b-q8_0'
    ),
    'qwen3.8:27b'
  );
  // Qwen3.8 が無ければ新しい世代順に落ちる
  assert.equal(pickInstalledQwen(['qwen3:8b', 'qwen3.5:27b'], 'qwen3.8:27b'), 'qwen3.5:27b');
  // Qwen が無ければ undefined
  assert.equal(pickInstalledQwen(['llama3:8b'], 'qwen3.8:27b'), undefined);
});

test('models: 公式推奨サンプリング値が正しい', () => {
  const { RECOMMENDED_SAMPLING, REASONING_EFFORTS } = loadModule('src/runtime/models.ts');

  // https://huggingface.co/Qwen/Qwen3.8-27B#best-practices
  assert.deepEqual(RECOMMENDED_SAMPLING.thinking, {
    temperature: 1.0,
    topP: 0.95,
    topK: 20,
    minP: 0.0,
    presencePenalty: 0.0
  });
  assert.deepEqual(RECOMMENDED_SAMPLING.instruct, {
    temperature: 0.7,
    topP: 0.8,
    topK: 20,
    minP: 0.0,
    presencePenalty: 1.5
  });
  assert.deepEqual([...REASONING_EFFORTS], ['xhigh', 'medium', 'low']);
});

/* ------------------------------- prompts ------------------------------- */

test('prompts: 拒否禁止条項が各プロンプトに入っている', () => {
  const p = loadModule('src/engine/prompts.ts');
  assert.match(p.chatSystemPrompt('demo'), /拒否禁止/);
  assert.match(p.orchestratorPrompt('目標', 1000), /拒否禁止/);
  assert.match(p.workerPrompt('Qwen-001', 'テスト', '目標', ['Qwen-002']), /拒否禁止/);
  // 自動継続を前提とした指示が入っている
  assert.match(p.chatSystemPrompt(undefined), /自動的に生成される|自動的に継続/);
  // 最新情報検索の指示
  assert.match(p.chatSystemPrompt(undefined), /freshness/);
});

test('prompts: オーケストレータが JSON 出力形式を要求する', () => {
  const { orchestratorPrompt } = loadModule('src/engine/prompts.ts');
  const text = orchestratorPrompt('アプリを作る', 1000);
  assert.match(text, /"tasks"/);
  assert.match(text, /depends_on/);
  assert.match(text, /1000/);
});

/* ------------------------------ webSearch ------------------------------ */

test('webSearch: 検索結果の整形に鮮度情報が入る', () => {
  const { formatSearchResults } = loadModule('src/tools/webSearch.ts');
  const out = formatSearchResults('最新ニュース', [
    {
      title: 'テスト記事',
      url: 'https://example.com/a',
      snippet: '概要テキスト',
      publishedAt: new Date(Date.now() - 60_000).toISOString(),
      source: 'google-news'
    }
  ]);
  assert.match(out, /テスト記事/);
  assert.match(out, /1分前/);
  assert.match(out, /取得時刻/);

  assert.match(formatSearchResults('q', []), /0件/);
});

/* ------------------------------ eventBus ------------------------------ */

test('ThoughtCoalescer: 文字数超過で即時フラッシュする', () => {
  const { ThoughtCoalescer } = loadModule('src/swarm/eventBus.ts');
  const got = [];
  const c = new ThoughtCoalescer((t) => got.push(t), 10_000, 10);
  c.push('12345');
  assert.equal(got.length, 0, 'まだ閾値未満');
  c.push('678901');
  assert.equal(got.length, 1, '閾値超過でフラッシュ');
  c.push('残り');
  c.flush();
  assert.equal(got.join(''), '12345678901残り');
  c.dispose();
});

/* ------------------------------ compactor ------------------------------ */

/** テスト用のメッセージ生成ヘルパ */
function msg(role, content, extra = {}) {
  return { role, content, ...extra };
}
/** 指定トークン数くらいになる ASCII 文字列 (estimateTokens は ascii/4) */
function bulk(tokens) {
  return 'x'.repeat(tokens * 4);
}

test('compactor: トークン概算はツール呼び出しも数える', () => {
  const { ContextCompactor } = loadModule('src/engine/compactor.ts');
  const base = ContextCompactor.countTokens([msg('user', bulk(100))]);
  assert.ok(base >= 100, `本文が数えられている (${base})`);

  const withCall = ContextCompactor.countTokens([
    msg('assistant', bulk(100), {
      toolCalls: [{ id: 'c1', name: 'write_file', arguments: bulk(50) }]
    })
  ]);
  assert.ok(withCall > base, 'ツール引数のトークンも加算される');
});

test('compactor: system と pinned は畳み込まれず必ず残る', () => {
  const { splitForCompaction } = loadModule('src/engine/compactor.ts');
  const messages = [
    msg('system', 'システム指示'),
    msg('user', '最終目的', { pinned: true }),
    ...Array.from({ length: 30 }, (_, i) => msg('user', `古い発言${i}`)),
    ...Array.from({ length: 5 }, (_, i) => msg('assistant', `新しい応答${i}`))
  ];
  const plan = splitForCompaction(messages, 5);

  assert.equal(plan.head.length, 2, 'system と pinned が head に入る');
  assert.equal(plan.head[0].role, 'system');
  assert.equal(plan.head[1].pinned, true);
  assert.equal(plan.keep.length, 5, '直近5件が残る');
  assert.equal(plan.fold.length, 30, '残り30件が畳み込まれる');
  // pinned が fold に混ざっていないこと
  assert.ok(!plan.fold.some((m) => m.pinned), 'pinned は絶対に fold されない');
});

test('compactor: tool メッセージが孤立しないよう境界を調整する', () => {
  const { splitForCompaction } = loadModule('src/engine/compactor.ts');

  // keep 境界がちょうど tool の位置に来るように組む
  const messages = [
    msg('system', 'sys'),
    ...Array.from({ length: 10 }, (_, i) => msg('user', `u${i}`)),
    msg('assistant', '', {
      toolCalls: [
        { id: 't1', name: 'read_file', arguments: '{}' },
        { id: 't2', name: 'list_dir', arguments: '{}' }
      ]
    }),
    msg('tool', 'result1', { toolCallId: 't1', name: 'read_file' }),
    msg('tool', 'result2', { toolCallId: 't2', name: 'list_dir' }),
    msg('assistant', '完了しました')
  ];

  // keepRecent を 2 にすると素朴には [tool(result2), assistant] が keep になり、
  // result2 が assistant(tool_calls) を失って API エラーになる
  const plan = splitForCompaction(messages, 2);

  assert.equal(plan.keep[0].role !== 'tool', true, 'keep の先頭が孤立 tool になっていない');

  // keep 内に現れる tool は、必ず同じ keep 内の assistant(tool_calls) に対応すること
  const declared = new Set();
  for (const m of plan.keep) {
    if (m.role === 'assistant' && m.toolCalls) {
      for (const c of m.toolCalls) declared.add(c.id);
    }
    if (m.role === 'tool') {
      assert.ok(
        declared.has(m.toolCallId),
        `tool ${m.toolCallId} が対応する assistant なしで keep に残っている`
      );
    }
  }
});

test('compactor: あらゆる keepRecent でツール整合性が壊れない', () => {
  const { splitForCompaction } = loadModule('src/engine/compactor.ts');
  // assistant(tool_calls) → tool → tool を繰り返す典型的なエージェント履歴
  const messages = [msg('system', 'sys')];
  for (let i = 0; i < 8; i++) {
    messages.push(msg('user', `指示${i}`));
    messages.push(
      msg('assistant', `作業${i}`, {
        toolCalls: [
          { id: `a${i}`, name: 'write_file', arguments: '{}' },
          { id: `b${i}`, name: 'shell', arguments: '{}' }
        ]
      })
    );
    messages.push(msg('tool', `res-a${i}`, { toolCallId: `a${i}`, name: 'write_file' }));
    messages.push(msg('tool', `res-b${i}`, { toolCallId: `b${i}`, name: 'shell' }));
  }

  for (let keep = 2; keep <= 30; keep++) {
    const plan = splitForCompaction(messages, keep);
    assert.notEqual(plan.keep[0]?.role, 'tool', `keepRecent=${keep} で先頭が tool`);

    const declared = new Set();
    for (const m of plan.keep) {
      if (m.role === 'assistant' && m.toolCalls) {
        for (const c of m.toolCalls) declared.add(c.id);
      }
      if (m.role === 'tool') {
        assert.ok(declared.has(m.toolCallId), `keepRecent=${keep} で tool が孤立`);
      }
    }
    // 全メッセージが必ずどれかに分類され、重複しない
    assert.equal(
      plan.head.length + plan.fold.length + plan.keep.length,
      messages.length,
      `keepRecent=${keep} でメッセージが失われた`
    );
  }
});

test('compactor: 前回の要約を引き継ぎ対象として取り出す', () => {
  const { splitForCompaction } = loadModule('src/engine/compactor.ts');
  const messages = [
    msg('system', 'sys'),
    msg('user', '# これまでの経緯 (自動要約 第1回)\n過去の内容', { summaryOf: 40, summaryRound: 1 }),
    ...Array.from({ length: 20 }, (_, i) => msg('user', `新しい発言${i}`))
  ];
  const plan = splitForCompaction(messages, 4);
  assert.ok(plan.previousSummary, '前回要約が検出される');
  assert.match(plan.previousSummary, /過去の内容/);
});

test('compactor: 既定設定で 250000 トークンちょうどで発火する', () => {
  const { ContextCompactor } = loadModule('src/engine/compactor.ts');
  const { getSettings } = loadModule('src/core/config.ts');
  const c = new ContextCompactor({ client: {} });
  const s = getSettings();

  // ユーザー要件: 250,000 に達したら圧縮する。
  // contextSize と maxTokens の既定値がこれを妨げてはならない。
  assert.equal(s.context.compactAtTokens, 250000, '既定の閾値設定は 250000');
  assert.equal(
    c.thresholdTokens(),
    250000,
    `既定設定で実効閾値が 250000 になる (contextSize=${s.runtime.contextSize}, maxTokens=${s.generation.maxTokens})`
  );

  const info = c.thresholdInfo();
  assert.equal(info.reachable, true, '既定では設定値どおり到達できる');
  assert.equal(c.unreachableReason(), undefined, '警告は出ない');

  // 実効閾値がモデル窓を超えないこと (超えると API が壊れる)
  assert.ok(
    info.effective + s.generation.maxTokens <= s.runtime.contextSize,
    '閾値 + 出力枠がモデル窓を超えない'
  );
});

test('compactor: 窓が狭い設定では閾値を下げ、理由を説明する', async () => {
  const { ContextCompactor } = loadModule('src/engine/compactor.ts');
  const vscodeStub = require('vscode');
  const cfg = vscodeStub.workspace.getConfiguration();

  // 窓を 32768 に絞ると 250000 には到達できない
  await cfg.update('runtime.contextSize', 32768);
  await cfg.update('generation.maxTokens', 8192);
  try {
    const c = new ContextCompactor({ client: {} });
    const info = c.thresholdInfo();
    assert.equal(info.configured, 250000, '設定値自体は 250000 のまま');
    assert.equal(info.effective, 32768 - 8192 - 2000, '窓に合わせて引き下げられる');
    assert.equal(info.reachable, false, '到達不能と判定される');

    const reason = c.unreachableReason();
    assert.ok(reason, '理由が説明される');
    assert.match(reason, /250,000/, '設定値が示される');
    assert.match(reason, /contextSize/, '対処方法が示される');

    // 閾値がモデル窓を超えないことは常に保たれる
    assert.ok(info.effective + 8192 <= 32768, '窓を超えない');
  } finally {
    await cfg.update('runtime.contextSize', undefined);
    await cfg.update('generation.maxTokens', undefined);
  }
});

test('compactor: 閾値未満では圧縮せず、超過で圧縮する', async () => {
  const { ContextCompactor } = loadModule('src/engine/compactor.ts');

  let called = 0;
  const fakeClient = {
    complete: async () => {
      called++;
      return {
        content: '## 目的\nテスト\n## 完了した作業\nなし',
        reasoning: '',
        toolCalls: [],
        finishReason: 'stop',
        continuations: 0
      };
    }
  };
  const c = new ContextCompactor({ client: fakeClient });
  const threshold = c.thresholdTokens();

  // 閾値未満 → 何もしない
  const small = [msg('system', 'sys'), msg('user', bulk(10))];
  const r1 = await c.maybeCompact(small, 'test');
  assert.equal(r1.compacted, false, '閾値未満では圧縮しない');
  assert.equal(called, 0, 'モデルを呼ばない');
  assert.equal(r1.messages, small, '同じ配列がそのまま返る');

  // 閾値超過 → 圧縮する
  const big = [
    msg('system', 'sys'),
    ...Array.from({ length: 40 }, () => msg('user', bulk(Math.ceil(threshold / 20))))
  ];
  assert.ok(ContextCompactor.countTokens(big) >= threshold, '前提: 閾値を超えている');

  const r2 = await c.maybeCompact(big, 'test');
  assert.equal(r2.compacted, true, '閾値超過で圧縮される');
  assert.equal(called, 1, 'モデル要約が 1 回呼ばれる');
  assert.ok(r2.record, '記録が残る');
  assert.equal(r2.record.method, 'llm', 'LLM 要約として記録される');
  assert.ok(
    r2.record.tokensAfter < r2.record.tokensBefore,
    `トークンが減っている (${r2.record.tokensBefore} → ${r2.record.tokensAfter})`
  );
  assert.ok(r2.messages.length < big.length, 'メッセージ件数が減っている');
  assert.equal(r2.messages[0].role, 'system', 'system が先頭に残る');

  // 要約メッセージが差し込まれ、自動再開の指示を含む
  const summaryMsg = r2.messages.find((m) => m.summaryOf !== undefined);
  assert.ok(summaryMsg, '要約メッセージが挿入される');
  assert.match(summaryMsg.content, /自動要約/);
  assert.match(summaryMsg.content, /確認や再指示を待たずに/, '自動再開を指示している');
});

test('compactor: モデル要約が失敗しても機械的圧縮で必ず縮む', async () => {
  const { ContextCompactor } = loadModule('src/engine/compactor.ts');

  const failingClient = {
    complete: async () => {
      throw new Error('サーバー接続失敗');
    }
  };
  const c = new ContextCompactor({ client: failingClient });
  const threshold = c.thresholdTokens();
  const big = [
    msg('system', 'sys'),
    ...Array.from({ length: 40 }, (_, i) =>
      msg('user', `発言${i} ` + bulk(Math.ceil(threshold / 20)))
    )
  ];

  const r = await c.compact(big, 'test');
  assert.equal(r.compacted, true, '要約失敗でも圧縮は行われる');
  assert.equal(r.record.method, 'mechanical', 'フォールバックとして記録される');
  assert.ok(
    r.record.tokensAfter < r.record.tokensBefore,
    `フォールバックでもトークンが減る (${r.record.tokensBefore} → ${r.record.tokensAfter})`
  );
  // 圧縮したのに大して減らない、では意味がない
  assert.ok(
    r.record.tokensAfter < r.record.tokensBefore * 0.6,
    `フォールバックでも十分に減る (${r.record.tokensBefore} → ${r.record.tokensAfter})`
  );
  assert.match(r.record.summary, /機械的に短縮/, 'フォールバックである旨が残る');
});

test('compactor: 圧縮後は必ずトークンが減るという不変条件', async () => {
  const { ContextCompactor } = loadModule('src/engine/compactor.ts');

  // 要約が異常に長い / 失敗する / 空 のいずれでも「必ず減る」ことを確認
  const clients = {
    正常: async () => ({ content: '## 目的\n短い要約', reasoning: '', toolCalls: [], finishReason: 'stop', continuations: 0 }),
    暴走: async () => ({ content: 'z'.repeat(5_000_000), reasoning: '', toolCalls: [], finishReason: 'stop', continuations: 0 }),
    空: async () => ({ content: '', reasoning: '', toolCalls: [], finishReason: 'stop', continuations: 0 }),
    失敗: async () => { throw new Error('boom'); }
  };

  for (const [label, complete] of Object.entries(clients)) {
    const c = new ContextCompactor({ client: { complete } });
    const threshold = c.thresholdTokens();
    const big = [
      msg('system', 'sys'),
      msg('user', '目的', { pinned: true }),
      ...Array.from({ length: 40 }, (_, i) =>
        msg('user', `発言${i} ` + bulk(Math.ceil(threshold / 20)))
      )
    ];
    const r = await c.compact(big, `inv-${label}`);
    assert.equal(r.compacted, true, `${label}: 圧縮される`);
    assert.ok(
      r.record.tokensAfter < r.record.tokensBefore,
      `${label}: トークンが減る (${r.record.tokensBefore} → ${r.record.tokensAfter})`
    );
    // system と pinned は常に残る
    assert.equal(r.messages[0].role, 'system', `${label}: system が残る`);
    assert.ok(r.messages.some((m) => m.pinned), `${label}: pinned が残る`);
  }
});

test('compactor: 空要約でも機械圧縮にフォールバックする', async () => {
  const { ContextCompactor } = loadModule('src/engine/compactor.ts');
  const emptyClient = {
    complete: async () => ({
      content: '   \n  ',
      reasoning: '',
      toolCalls: [],
      finishReason: 'stop',
      continuations: 0
    })
  };
  const c = new ContextCompactor({ client: emptyClient });
  const threshold = c.thresholdTokens();
  const big = [
    msg('system', 'sys'),
    ...Array.from({ length: 30 }, () => msg('user', bulk(Math.ceil(threshold / 15))))
  ];
  const r = await c.compact(big, 'test');
  assert.equal(r.record.method, 'mechanical', '空要約は失敗として扱う');
});

test('compactor: 圧縮は累積し、要約が繰り返し畳み込まれる', async () => {
  const { ContextCompactor } = loadModule('src/engine/compactor.ts');
  let seenCarry = 0;
  const client = {
    complete: async (messages) => {
      const text = messages.map((m) => m.content).join('\n');
      if (/前回までの要約/.test(text)) seenCarry++;
      return {
        content: '## 目的\n累積テスト',
        reasoning: '',
        toolCalls: [],
        finishReason: 'stop',
        continuations: 0
      };
    }
  };
  const c = new ContextCompactor({ client });
  const threshold = c.thresholdTokens();
  const make = () => [
    msg('system', 'sys'),
    ...Array.from({ length: 30 }, () => msg('user', bulk(Math.ceil(threshold / 15))))
  ];

  const r1 = await c.compact(make(), 'scope-a');
  assert.equal(r1.record.round, 1, '1 回目');

  // 1 回目の要約を含む履歴を再度膨らませて圧縮する
  const grown = [
    ...r1.messages,
    ...Array.from({ length: 30 }, () => msg('user', bulk(Math.ceil(threshold / 15))))
  ];
  const r2 = await c.compact(grown, 'scope-a');
  assert.equal(r2.record.round, 2, '同じ scope で回数が増える');
  assert.equal(seenCarry, 1, '2 回目は前回要約を引き継いで渡している');

  // scope が違えば回数は独立
  const r3 = await c.compact(make(), 'scope-b');
  assert.equal(r3.record.round, 1, 'scope ごとに回数は独立');

  assert.equal(c.records().length, 3, '全記録が閲覧できる');
  assert.equal(c.lastRecord('scope-a').round, 2, 'scope 指定で最新記録が取れる');
});

test('compactor: 同一 scope の同時圧縮は 1 回に束ねられる', async () => {
  const { ContextCompactor } = loadModule('src/engine/compactor.ts');
  let calls = 0;
  const client = {
    complete: async () => {
      calls++;
      await new Promise((r) => setTimeout(r, 30));
      return {
        content: '## 目的\n同時実行テスト',
        reasoning: '',
        toolCalls: [],
        finishReason: 'stop',
        continuations: 0
      };
    }
  };
  const c = new ContextCompactor({ client });
  const threshold = c.thresholdTokens();
  const big = [
    msg('system', 'sys'),
    ...Array.from({ length: 30 }, () => msg('user', bulk(Math.ceil(threshold / 15))))
  ];

  const [a, b, d] = await Promise.all([
    c.maybeCompact(big, 'same'),
    c.maybeCompact(big, 'same'),
    c.maybeCompact(big, 'same')
  ]);
  assert.equal(calls, 1, '同時要求でもモデル呼び出しは 1 回');
  assert.equal(a.record.id, b.record.id, '同じ結果が共有される');
  assert.equal(b.record.id, d.record.id);
});

test('compactor: 転写ログは件数が多くても予算内に収まる', () => {
  const { renderTranscript } = loadModule('src/engine/compactor.ts');
  const many = Array.from({ length: 500 }, (_, i) =>
    msg('user', `発言${i} ` + 'y'.repeat(5000))
  );
  const out = renderTranscript(many, 20000);
  assert.ok(out.length <= 20100, `予算内に収まる (${out.length})`);
  assert.match(out, /発言0/, '先頭は残る');
});

test('compactor: 転写ログにツール呼び出しが含まれる', () => {
  const { renderTranscript } = loadModule('src/engine/compactor.ts');
  const out = renderTranscript(
    [
      msg('assistant', 'ファイルを書きます', {
        toolCalls: [{ id: 't1', name: 'write_file', arguments: '{"path":"a.ts"}' }]
      }),
      msg('tool', '書き込み成功', { toolCallId: 't1', name: 'write_file' })
    ],
    10000
  );
  assert.match(out, /write_file/, 'ツール名が残る');
  assert.match(out, /a\.ts/, 'ツール引数が残る');
  assert.match(out, /ツール結果/, 'tool ロールがラベル付けされる');
});

test('compactor: 自動圧縮を無効化すると発火しない', async () => {
  const { ContextCompactor } = loadModule('src/engine/compactor.ts');
  const vscodeStub = require('vscode');
  const cfg = vscodeStub.workspace.getConfiguration();
  await cfg.update('context.autoCompact', false);
  try {
    const c = new ContextCompactor({ client: {} });
    const big = [
      msg('system', 'sys'),
      ...Array.from({ length: 60 }, () => msg('user', bulk(20000)))
    ];
    assert.equal(c.shouldCompact(big), false, '無効なら閾値超過でも false');
    const r = await c.maybeCompact(big, 'off');
    assert.equal(r.compacted, false, '圧縮されない');
  } finally {
    await cfg.update('context.autoCompact', true);
  }
});

test('qwenClient: Ollama には num_ctx を必ず渡す', () => {
  const { QwenClient } = loadModule('src/engine/qwenClient.ts');
  const { getSettings } = loadModule('src/core/config.ts');
  const client = new QwenClient({});
  const messages = [{ role: 'user', content: 'こんにちは' }];

  // Ollama: num_ctx が無いと自前の既定値 (2048〜4096) で履歴が黙って切られる
  const ollama = JSON.parse(
    client.buildBody({ backend: 'ollama', baseUrl: 'http://x', model: 'm' }, messages, {})
  );
  assert.ok(ollama.options, 'options が付く');
  assert.equal(
    ollama.options.num_ctx,
    getSettings().runtime.contextSize,
    'num_ctx に contextSize が渡る'
  );
  assert.equal(ollama.options.top_k, 20, 'top_k は options 側');
  assert.equal(ollama.think, true, 'think フラグが付く');
  assert.equal(ollama.top_k, undefined, 'top_k をトップレベルに置かない');

  // llama.cpp 系: top_k / min_p はトップレベル
  const llama = JSON.parse(
    client.buildBody({ backend: 'llamacpp', baseUrl: 'http://x', model: 'm' }, messages, {})
  );
  assert.equal(llama.top_k, 20, 'top_k はトップレベル');
  assert.equal(llama.options, undefined, 'options は使わない');
});

test('qwenClient: 思考モードで公式推奨サンプリングが適用される', () => {
  const { QwenClient } = loadModule('src/engine/qwenClient.ts');
  const client = new QwenClient({});
  const ep = { backend: 'llamacpp', baseUrl: 'http://x', model: 'm' };
  const messages = [{ role: 'user', content: 'test' }];

  const think = JSON.parse(client.buildBody(ep, messages, { thinking: true }));
  assert.equal(think.temperature, 1.0, 'thinking: temperature 1.0');
  assert.equal(think.top_p, 0.95, 'thinking: top_p 0.95');
  assert.equal(think.presence_penalty, undefined, 'thinking: presence_penalty なし');
  assert.equal(think.reasoning_effort, 'xhigh', 'reasoning_effort が渡る');

  const inst = JSON.parse(client.buildBody(ep, messages, { thinking: false }));
  assert.equal(inst.temperature, 0.7, 'instruct: temperature 0.7');
  assert.equal(inst.top_p, 0.8, 'instruct: top_p 0.80');
  assert.equal(inst.presence_penalty, 1.5, 'instruct: presence_penalty 1.5');
});

/* ============================ モデル管理 (要件9) ============================
 * 「初回セットアップ時以外にもモデルを導入できる」機能の中核ロジック。
 * ネットワーク・ファイルシステム・VS Code に触れない純粋関数だけを検証する。 */

test('modelRef: ユーザー入力の 7 形式を解釈できる', () => {
  const { parseUserInput } = loadModule('src/runtime/modelRef.ts');

  // 1. HuggingFace リポジトリ URL
  const repoUrl = parseUserInput('https://huggingface.co/unsloth/gemma-3-4b-it-GGUF');
  assert.equal(repoUrl.ref.kind, 'gguf');
  assert.equal(repoUrl.ref.repo, 'unsloth/gemma-3-4b-it-GGUF');
  assert.equal(repoUrl.ref.file, '', 'ファイル未指定 = 後で選ばせる');

  // 2. ファイル直指定 URL (blob 形式)
  const blob = parseUserInput(
    'https://huggingface.co/unsloth/gemma-3-4b-it-GGUF/blob/main/gemma-3-4b-it-Q4_K_M.gguf'
  );
  assert.equal(blob.ref.repo, 'unsloth/gemma-3-4b-it-GGUF');
  assert.equal(blob.ref.file, 'gemma-3-4b-it-Q4_K_M.gguf');

  // 3. Ollama の hf.co 直参照 — Ollama 側に解決させる
  const hfco = parseUserInput('hf.co/unsloth/gemma-3-4b-it-GGUF:Q4_K_M');
  assert.equal(hfco.ref.kind, 'ollama');
  assert.equal(hfco.ref.tag, 'hf.co/unsloth/gemma-3-4b-it-GGUF:Q4_K_M');

  // 4. owner/repo:量子化
  const quant = parseUserInput('unsloth/gemma-3-4b-it-GGUF:Q4_K_M');
  assert.equal(quant.ref.kind, 'gguf');
  assert.equal(quant.ref.repo, 'unsloth/gemma-3-4b-it-GGUF');
  assert.match(quant.ref.file, /q4_k_m/i, '量子化がファイル名ヒントに反映される');

  // 5. owner/repo だけ
  const repo = parseUserInput('unsloth/gemma-3-4b-it-GGUF');
  assert.equal(repo.ref.kind, 'gguf');
  assert.equal(repo.ref.repo, 'unsloth/gemma-3-4b-it-GGUF');

  // 6. ローカルの絶対パス — ダウンロードしてはいけない
  const local = parseUserInput('/home/me/models/my-model-Q4_K_M.gguf');
  assert.equal(local.ref.kind, 'gguf');
  assert.equal(local.ref.localPath, '/home/me/models/my-model-Q4_K_M.gguf');
  assert.equal(local.ref.file, 'my-model-Q4_K_M.gguf', 'ファイル名だけ取り出す');
  assert.equal(local.ref.repo, undefined, 'リポジトリは持たない');

  // 7. Ollama タグ
  const tag = parseUserInput('phi4:14b');
  assert.equal(tag.ref.kind, 'ollama');
  assert.equal(tag.ref.tag, 'phi4:14b');

  // タグ名のみ → :latest を補う
  assert.equal(parseUserInput('devstral').ref.tag, 'devstral:latest');

  // 解釈できない入力は undefined (握りつぶさない)
  assert.equal(parseUserInput(''), undefined);
  assert.equal(parseUserInput('   '), undefined);
  assert.equal(parseUserInput('https://example.com/not-hf'), undefined);
});

test('modelRef: 引用符付きの入力を受け付ける', () => {
  const { parseUserInput } = loadModule('src/runtime/modelRef.ts');
  // ターミナルからコピペすると引用符が付くことがある
  const a = parseUserInput('"/home/me/models/x-Q4_K_M.gguf"');
  assert.equal(a.ref.localPath, '/home/me/models/x-Q4_K_M.gguf');
  const b = parseUserInput("'phi4:14b'");
  assert.equal(b.ref.tag, 'phi4:14b');
});

test('modelRef: serialize / deserialize が往復する', () => {
  const { serializeRef, deserializeRef, modelId } = loadModule('src/runtime/modelRef.ts');

  const cases = [
    { kind: 'ollama', tag: 'qwen3.8:27b' },
    { kind: 'ollama', tag: 'hf.co/unsloth/x-GGUF:Q4_K_M' },
    { kind: 'gguf', repo: 'unsloth/gemma-3-4b-it-GGUF', file: 'gemma-3-4b-it-Q4_K_M.gguf' },
    { kind: 'gguf', file: 'already-downloaded-Q4_K_M.gguf' },
    { kind: 'gguf', file: 'x-Q4_K_M.gguf', localPath: '/home/me/models/x-Q4_K_M.gguf' }
  ];

  for (const ref of cases) {
    const text = serializeRef(ref);
    assert.equal(typeof text, 'string');
    assert.notEqual(text, '', `${modelId(ref)}: 空文字にならない`);
    const back = deserializeRef(text);
    assert.ok(back, `${text}: 復元できる`);
    assert.equal(back.kind, ref.kind, `${text}: kind が保たれる`);
    // 同一性は modelId で判定する (設定に保存 → 再起動 → 復元 が成立すること)
    assert.equal(modelId(back), modelId(ref), `${text}: 往復で同一のモデルを指す`);
  }

  // 壊れた入力でも例外を投げない (設定ファイルは手で編集されうる)
  assert.equal(deserializeRef(''), undefined);
  assert.equal(deserializeRef('   '), undefined);
  assert.doesNotThrow(() => deserializeRef('garbage-value-!!'));
});

test('modelRef: pickGgufFile が量子化の優先順で選ぶ', () => {
  const { pickGgufFile } = loadModule('src/runtime/modelRef.ts');

  // Q4_K_M はローカル推論の事実上の標準。Q8/F16 より優先される。
  const files = [
    'model-F16.gguf',
    'model-Q8_0.gguf',
    'model-Q4_K_M.gguf',
    'model-Q2_K.gguf'
  ];
  assert.equal(pickGgufFile(files), 'model-Q4_K_M.gguf');

  // 明示指定があればそれを最優先
  assert.equal(pickGgufFile(files, 'model-Q8_0.gguf'), 'model-Q8_0.gguf');

  // 優先リストに無い場合でも必ず 1 つ返す (決定的に)
  const odd = ['zzz.gguf', 'aaa.gguf'];
  assert.equal(pickGgufFile(odd), 'aaa.gguf', '辞書順で決定的');

  // GGUF が無ければ undefined
  assert.equal(pickGgufFile(['README.md', 'config.json']), undefined);
  assert.equal(pickGgufFile([]), undefined);
});

test('modelRef: pickGgufFile は分割ファイルを 1 個に畳む', () => {
  const { pickGgufFile } = loadModule('src/runtime/modelRef.ts');
  // llama.cpp は 1 個目を渡せば残りを自動で読む。
  // 全部を候補に出すとユーザーが 5 個から選ばされて混乱する。
  const sharded = [
    'big-Q4_K_M-00001-of-00003.gguf',
    'big-Q4_K_M-00002-of-00003.gguf',
    'big-Q4_K_M-00003-of-00003.gguf'
  ];
  assert.equal(pickGgufFile(sharded), 'big-Q4_K_M-00001-of-00003.gguf', '先頭シャードを選ぶ');
});

test('hfApi: shardFilesFor が全シャードを列挙する', () => {
  const { shardFilesFor } = loadModule('src/runtime/hfApi.ts');

  const all = [
    'big-00001-of-00003.gguf',
    'big-00002-of-00003.gguf',
    'big-00003-of-00003.gguf',
    'other-Q4_K_M.gguf',
    'README.md'
  ];
  const shards = shardFilesFor('big-00001-of-00003.gguf', all);
  // 1 個でも欠けるとモデルが読めないので、必ず 3 個そろう必要がある
  assert.equal(shards.length, 3, '3 シャードすべて');
  assert.deepEqual(
    shards.slice().sort(),
    ['big-00001-of-00003.gguf', 'big-00002-of-00003.gguf', 'big-00003-of-00003.gguf']
  );
  assert.ok(!shards.includes('other-Q4_K_M.gguf'), '無関係なファイルは含めない');

  // 分割でないファイルはそれ自身のみ
  assert.deepEqual(shardFilesFor('other-Q4_K_M.gguf', all), ['other-Q4_K_M.gguf']);
});

test('modelRef: extractQuant が量子化を取り出す', () => {
  const { extractQuant } = loadModule('src/runtime/modelRef.ts');
  assert.match(String(extractQuant('model-Q4_K_M.gguf')), /Q4_K_M/i);
  assert.match(String(extractQuant('model-UD-Q4_K_XL.gguf')), /Q4_K_XL/i);
  assert.equal(extractQuant('model.gguf'), undefined, '無い場合は undefined');
});

test('modelRef: sortModels は使用中を先頭・未完了を後ろに並べる', () => {
  const { sortModels } = loadModule('src/runtime/modelRef.ts');

  const models = [
    { id: 'b', label: 'B', sizeBytes: 100, backend: 'ollama', active: false },
    { id: 'partial', label: 'P', sizeBytes: 999, backend: 'llamacpp', active: false, partial: true },
    { id: 'a', label: 'A', sizeBytes: 500, backend: 'ollama', active: false },
    { id: 'act', label: 'ACT', sizeBytes: 1, backend: 'ollama', active: true }
  ];
  const sorted = sortModels(models);
  assert.equal(sorted[0].id, 'act', '使用中が最上段');
  assert.equal(sorted[sorted.length - 1].id, 'partial', '未完了は最下段');
  // 使用中と未完了の間はサイズ降順
  assert.equal(sorted[1].id, 'a', 'サイズが大きい方が先');
  assert.equal(sorted[2].id, 'b');

  // 入力配列を破壊しない
  assert.equal(models[0].id, 'b', '元の配列は変更されない');
});

test('modelRef: dedupeModels が重複を 1 件にまとめる', () => {
  const { dedupeModels } = loadModule('src/runtime/modelRef.ts');
  const out = dedupeModels([
    { id: 'x', label: 'X', sizeBytes: 1, backend: 'ollama', active: false },
    { id: 'x', label: 'X (別経路)', sizeBytes: 1, backend: 'llamacpp', active: false },
    { id: 'y', label: 'Y', sizeBytes: 2, backend: 'ollama', active: false }
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((m) => m.id).sort(), ['x', 'y']);
});

/* --------------------------- コンテキスト窓の制限 --------------------------- */

test('modelContext: 設定値をモデルのネイティブ窓で頭打ちにする', () => {
  const { effectiveContextSize, FALLBACK_CONTEXT } = loadModule('src/runtime/modelContext.ts');

  // 既定 262,144 は Qwen3.8-27B 用。窓の小さいモデルではそのまま渡してはいけない。
  assert.equal(effectiveContextSize(262144, 262144), 262144, 'Qwen3.8 は満額');
  assert.equal(effectiveContextSize(262144, 16384), 16384, 'Phi-4 は 16K に制限');
  assert.equal(effectiveContextSize(262144, 32768), 32768, 'Qwen2.5 は 32K に制限');
  assert.equal(effectiveContextSize(262144, 131072), 131072, 'Llama 3.1 は 128K に制限');

  // 設定の方が小さければユーザーの意思を尊重する (勝手に増やさない)
  assert.equal(effectiveContextSize(8192, 262144), 8192, '設定が小さい場合はそのまま');

  // 窓が不明なら設定値を尊重する (勝手に絞ると Qwen3.8 が損をする)
  assert.equal(effectiveContextSize(262144, undefined), 262144);

  // 異常値は既定値へ倒す
  assert.equal(effectiveContextSize(0, undefined), FALLBACK_CONTEXT);
  assert.equal(effectiveContextSize(-1, undefined), FALLBACK_CONTEXT);
  assert.equal(effectiveContextSize(NaN, undefined), FALLBACK_CONTEXT);

  // 下限 2,048 は割らない (これ未満だと会話が成立しない)
  assert.equal(effectiveContextSize(262144, 512), 2048, '下限で保護');
});

test('modelContext: モデル名から窓の大きさを推定できる', () => {
  const { contextFromName } = loadModule('src/runtime/modelContext.ts');

  assert.equal(contextFromName('qwen3.8:27b'), 262144);
  assert.equal(contextFromName('phi4:14b'), 16384);
  assert.equal(contextFromName('llama3.1:8b'), 131072);
  assert.equal(contextFromName('qwen2.5-coder:32b'), 32768);
  assert.equal(contextFromName('gemma3:4b'), 131072);
  assert.equal(contextFromName('deepseek-r1:8b'), 131072);

  // 未知のモデルは undefined = 設定値をそのまま使う (誤って絞らない)
  assert.equal(contextFromName('totally-unknown-model'), undefined);
  assert.equal(contextFromName(''), undefined);

  // より具体的なルールが先に当たること (qwen3.8 が qwen3 に飲まれない)
  assert.notEqual(contextFromName('qwen3.8:27b'), contextFromName('qwen3:8b'));
});

test('modelContext: ModelRef からネイティブ窓を引ける', () => {
  const { nativeContextFor, nativeContextForSelection } = loadModule('src/runtime/modelContext.ts');
  const { serializeRef } = loadModule('src/runtime/modelRef.ts');

  assert.equal(nativeContextFor({ kind: 'ollama', tag: 'phi4:14b' }), 16384);
  assert.equal(nativeContextFor({ kind: 'ollama', tag: 'qwen3.8:27b' }), 262144);
  assert.equal(
    nativeContextFor({ kind: 'gguf', repo: 'x/y', file: 'phi-4-Q4_K_M.gguf' }),
    16384,
    'GGUF はファイル名から推定'
  );
  assert.equal(nativeContextFor(undefined), undefined, '未選択なら不明');

  // 設定文字列から直接引く経路 (実際の呼び出し形)
  const raw = serializeRef({ kind: 'ollama', tag: 'phi4:14b' });
  assert.equal(nativeContextForSelection(raw), 16384);
  assert.equal(nativeContextForSelection(''), undefined, '未選択 = 自動選択');
  assert.equal(nativeContextForSelection(undefined), undefined);
});

test('modelContext: 窓を絞ったときは必ず理由を説明する', () => {
  const { contextClampNote } = loadModule('src/runtime/modelContext.ts');

  // 黙って値を変えると「250,000 で要約されるはず」との食い違いが説明できない
  const note = contextClampNote(262144, 16384, 'Phi-4 14B');
  assert.ok(note, '絞られたら説明が出る');
  assert.match(note, /Phi-4 14B/, 'どのモデルが原因か書く');
  assert.match(note, /16,384/, '実際に使う値を書く');
  assert.match(note, /262,144/, '設定値も書く');

  // 絞られていないなら余計な警告を出さない
  assert.equal(contextClampNote(262144, 262144, 'Qwen3.8-27B'), undefined);
  assert.equal(contextClampNote(8192, 262144, 'Qwen3.8-27B'), undefined);
  assert.equal(contextClampNote(262144, undefined, '不明'), undefined);
});

test('qwenClient: num_ctx がモデルの窓を超えない', () => {
  const { QwenClient } = loadModule('src/engine/qwenClient.ts');
  const { serializeRef } = loadModule('src/runtime/modelRef.ts');
  const vscode = VSCODE_STUB;
  const cfg = vscode.workspace.getConfiguration();

  const client = new QwenClient({});
  const ep = { backend: 'ollama', baseUrl: 'http://x', model: 'm' };
  const messages = [{ role: 'user', content: 'test' }];

  // 既定 (Qwen3.8 自動選択) — 満額の窓を使う
  const base = JSON.parse(client.buildBody(ep, messages, {}));
  const defaultCtx = base.options.num_ctx;
  assert.ok(defaultCtx >= 32768, `既定の num_ctx が十分大きい (${defaultCtx})`);

  // Phi-4 (16K) に切り替えると num_ctx も 16K まで下がる
  cfg.update('runtime.selectedModel', serializeRef({ kind: 'ollama', tag: 'phi4:14b' }));
  const small = JSON.parse(client.buildBody(ep, messages, {}));
  assert.equal(small.options.num_ctx, 16384, 'Phi-4 の窓を超えない');
  assert.ok(
    small.options.num_ctx < defaultCtx,
    '切り替え前より小さい (16 倍の KV キャッシュ要求を防ぐ)'
  );

  // 元に戻す (他テストへ影響させない)
  cfg.update('runtime.selectedModel', '');
  const restored = JSON.parse(client.buildBody(ep, messages, {}));
  assert.equal(restored.options.num_ctx, defaultCtx, '選択解除で元に戻る');
});

test('modelCatalog: カタログの整合性が保たれている', () => {
  const { MODEL_CATALOG, fitsInMemory } = loadModule('src/runtime/modelCatalog.ts');

  assert.ok(MODEL_CATALOG.length >= 10, '選ぶだけで入れられる候補が十分ある');

  const ids = new Set();
  for (const e of MODEL_CATALOG) {
    assert.ok(e.id, 'id がある');
    assert.ok(!ids.has(e.id), `id が重複しない: ${e.id}`);
    ids.add(e.id);
    assert.ok(e.label, `${e.id}: 表示名がある`);
    assert.ok(e.description, `${e.id}: 説明がある`);
    assert.ok(e.family, `${e.id}: 分類がある`);
    // 導入経路が 1 つも無いエントリは選んでも入れられない
    assert.ok(e.ollamaTag || e.gguf, `${e.id}: Ollama か GGUF の経路がある`);
    assert.ok(e.approxSizeGb > 0, `${e.id}: サイズ目安がある`);
    assert.ok(e.minRamGb > 0, `${e.id}: 必要メモリがある`);
    if (e.nativeContext !== undefined) {
      assert.ok(e.nativeContext >= 2048, `${e.id}: 窓が現実的な大きさ`);
    }
  }

  // メモリ判定: 端末の実メモリを引数で差し替えられること
  const big = MODEL_CATALOG.find((e) => e.minRamGb >= 32);
  if (big) {
    assert.equal(fitsInMemory(big, 8).fits, false, '8GB 機では大型モデルは入らない');
    assert.ok(fitsInMemory(big, 8).note, '入らない理由が説明される');
    assert.equal(fitsInMemory(big, 128).fits, true, '128GB 機なら入る');
  }
});

test('modelContext: カタログ全モデルで窓が破綻しない', () => {
  const { MODEL_CATALOG } = loadModule('src/runtime/modelCatalog.ts');
  const { nativeContextFor, effectiveContextSize } = loadModule('src/runtime/modelContext.ts');

  // 「設定 262,144 のまま、どのカタログモデルに切り替えても
  //   そのモデルの窓を超えない」ことが本修正の主眼。
  for (const e of MODEL_CATALOG) {
    if (!e.ollamaTag || !e.nativeContext) continue;
    const native = nativeContextFor({ kind: 'ollama', tag: e.ollamaTag });
    const sent = effectiveContextSize(262144, native);
    assert.ok(
      sent <= e.nativeContext,
      `${e.label}: 送信値 ${sent} が窓 ${e.nativeContext} を超えている`
    );
  }
});

/* ---------------------- summaryBudget / 入力文字数制限 ---------------------- */

/**
 * これらのテストが守っている要求:
 *   「入力文字数制限(4096文字)に引っかかってしまうので、
 *     入力文字数制限を大幅に引き上げる、もしくは
 *     要約を4096文字未満に収めるようにして。」
 *
 * 4096 という値は送信先 (外部) の制約でコード側には存在しないため、
 *   - 上限を設定可能にし (context.maxMessageChars, 0 = 無制限)
 *   - 要約が必ずその上限に収まることを保証する
 * という形で満たしている。
 */

test('splitSections: 見出し単位に分解し、内容を失わない', () => {
  const { splitSections, joinSections } = loadModule('src/engine/summaryBudget.ts');

  const src = '## 目的\nAを作る\n\n## 未完了のタスク\n- B をやる\n- C をやる';
  const secs = splitSections(src);
  assert.deepEqual(secs.map((s) => s.name), ['目的', '未完了のタスク']);
  assert.equal(secs[1].body, '- B をやる\n- C をやる');

  // 往復して同じ内容に戻る
  assert.equal(joinSections(secs), src);

  // 見出しが無いテキストも捨てずに 1 つの無名節として返す
  const plain = splitSections('見出しの無いただの文章');
  assert.equal(plain.length, 1);
  assert.equal(plain[0].name, '');
  assert.equal(plain[0].body, '見出しの無いただの文章');

  // 見出しの前にある前文も失わない
  const pre = splitSections('前置き\n\n## 目的\n本文');
  assert.equal(pre[0].body, '前置き');
  assert.equal(pre[1].name, '目的');

  // # / ### のゆれも見出しとして扱う
  assert.deepEqual(
    splitSections('# 目的\nx\n### 重要な事実\ny').map((s) => s.name),
    ['目的', '重要な事実']
  );
});

test('truncateAtBoundary: 行の途中で切らずに収める', () => {
  const { truncateAtBoundary } = loadModule('src/engine/summaryBudget.ts');

  // 収まるなら何もしない
  assert.equal(truncateAtBoundary('短い', 100), '短い');
  assert.equal(truncateAtBoundary('あいう', 0), '');

  // 行境界で切る = ファイルパスが途中で壊れない
  const lines = '- /src/a.ts を直す\n- /src/b.ts を直す\n- /src/c.ts を直す';
  const cut = truncateAtBoundary(lines, 25);
  assert.ok(cut.length <= 25);
  // 残った行はすべて完全な行である
  for (const line of cut.split('\n')) {
    assert.ok(lines.split('\n').includes(line), `行が途中で切れた: ${line}`);
  }

  // 1 行も入らないときは文の区切りで切る
  const sentence = 'これは最初の文です。これは二番目の文です。これは三番目の文です。';
  const s = truncateAtBoundary(sentence, 34);
  assert.ok(s.length <= 34);
  assert.ok(s.endsWith('。'), `文末で切れていない: ${JSON.stringify(s)}`);

  // 区切りが全く無い場合も必ず上限内
  assert.ok(truncateAtBoundary('あ'.repeat(500), 10).length <= 10);
});

test('bodyBudgetFor: ラッパー分を必ず差し引く / 0 は無制限', () => {
  const { bodyBudgetFor } = loadModule('src/engine/summaryBudget.ts');

  assert.equal(bodyBudgetFor(4096, 170), 3926); // 実測したラッパー長 170
  assert.equal(bodyBudgetFor(0, 170), 0); // 0 = 無制限
  assert.equal(bodyBudgetFor(-5, 170), 0);
  // ラッパーが上限より長い異常時でも負にならない
  assert.equal(bodyBudgetFor(100, 500), 200);
});

/** テスト用の長い要約を作る */
function makeSummary(perSection = 60) {
  const names = ['目的', '決定事項', '完了した作業', '現在の状態', '未完了のタスク', '重要な事実'];
  return names
    .map(
      (n) =>
        `## ${n}\n` +
        Array.from({ length: perSection }, (_, i) => `- ${n}の項目${i}: ${'あ'.repeat(70)}`).join('\n')
    )
    .join('\n\n');
}

test('fitSummary: 上限を必ず守り、重要な節を最後まで残す', () => {
  const { fitSummary, splitSections } = loadModule('src/engine/summaryBudget.ts');

  const src = makeSummary();
  assert.ok(src.length > 4096, '前提: 元テキストは上限を超えている');

  // 収まるものは一切加工しない
  const asis = fitSummary('## 目的\n短い', 4096);
  assert.equal(asis.trimmed, false);
  assert.deepEqual(asis.dropped, []);
  assert.equal(asis.text, '## 目的\n短い');

  for (const lim of [3926, 2000, 1000, 500, 200, 80, 30, 5]) {
    const r = fitSummary(src, lim);
    assert.ok(r.text.length <= lim, `上限 ${lim} を超えた: ${r.text.length}`);
    // 余裕があるなら保護節は残る
    if (lim >= 500) {
      assert.ok(r.text.includes('目的'), `上限 ${lim}: 「目的」が消えた`);
      assert.ok(r.text.includes('未完了のタスク'), `上限 ${lim}: 「未完了のタスク」が消えた`);
    }
    assert.ok(r.trimmed);
    // 削ったなら本文に明記する (黙って消さない)。
    // ただし注記より本文が優先なので、注記が入る余地の無い極小上限は除く。
    if (lim >= 80) {
      assert.ok(/省略/.test(r.text), `上限 ${lim}: 省略した旨の注記が無い`);
    }
  }

  // 「完了した作業」が「未完了のタスク」より先に落ちる
  const tight = fitSummary(makeSummary(40), 150);
  if (tight.dropped.length > 0) {
    assert.ok(
      tight.dropped.includes('完了した作業'),
      `先に落ちるべき「完了した作業」が残っている: ${JSON.stringify(tight.dropped)}`
    );
    assert.ok(
      !tight.dropped.includes('目的') && !tight.dropped.includes('未完了のタスク'),
      `保護すべき節が落ちた: ${JSON.stringify(tight.dropped)}`
    );
  }

  // 上限 0 (無制限) は素通し
  assert.equal(fitSummary(src, 0).text, src.trim());

  // 見出しが無いテキストでも上限を守る
  assert.ok(fitSummary('あ'.repeat(9000), 500).text.length <= 500);
});

test('fitSummary: 与えられた予算を使い切る (取りこぼさない)', () => {
  const { fitSummary } = loadModule('src/engine/summaryBudget.ts');

  // 節ごとの長さが極端に違うケース。
  // 重み比で一律配分すると短い節が枠を余らせ、その余りが誰にも回らず
  // 予算の 44% を捨てて「未完了のタスク」まで削られていた (実測)。
  const mk = (n, c) =>
    `## ${n}\n` + Array.from({ length: c }, (_, i) => `- ${n}${i}: ${'あ'.repeat(50)}`).join('\n');
  const uneven = [
    mk('目的', 1),
    mk('決定事項', 1),
    mk('完了した作業', 60),
    mk('現在の状態', 1),
    mk('未完了のタスク', 30),
    mk('重要な事実', 20)
  ].join('\n\n');

  for (const lim of [3926, 2000, 1500]) {
    const r = fitSummary(uneven, lim);
    assert.ok(r.text.length <= lim, `上限 ${lim} 超過`);
    // 元が上限より長いのだから、予算はほぼ使い切るべき
    assert.ok(
      r.text.length >= lim * 0.9,
      `上限 ${lim} に対し ${r.text.length} 文字しか使っていない (予算の取りこぼし)`
    );
  }
});

test('fitSummary: 極小の上限でも保護節が空見出しにならない', () => {
  const { fitSummary, splitSections } = loadModule('src/engine/summaryBudget.ts');

  const src = ['目的', '決定事項', '完了した作業', '現在の状態', '未完了のタスク', '重要な事実']
    .map((n) => `## ${n}\n${'あ'.repeat(500)}`)
    .join('\n\n');

  for (const lim of [400, 250, 150, 80]) {
    const r = fitSummary(src, lim);
    assert.ok(r.text.length <= lim, `上限 ${lim} 超過`);
    const todo = splitSections(r.text).find((s) => s.name && s.name.includes('未完了'));
    if (todo) {
      // 見出しだけ残って中身が空、という無意味な結果を防ぐ
      assert.ok(
        todo.body.trim().length > 0,
        `上限 ${lim}: 「未完了のタスク」が見出しだけになっている`
      );
    }
  }
});

test('fitSummary: 乱択 2,000 パターンで上限違反ゼロ', () => {
  const { fitSummary } = loadModule('src/engine/summaryBudget.ts');

  let seed = 12345;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  const names = ['目的', '決定事項', '完了した作業', '現在の状態', '未完了のタスク', '重要な事実', 'その他', '', null];

  for (let i = 0; i < 2000; i++) {
    const parts = [];
    let hasGoal = false;
    let hasTodo = false;
    for (let j = 0; j < 1 + rnd(7); j++) {
      const n = names[rnd(names.length)];
      const body = Array.from({ length: 1 + rnd(12) }, () =>
        ['あ'.repeat(1 + rnd(80)), `- /path/to/f${rnd(99)}.ts`, `${'x'.repeat(1 + rnd(50))}。`][rnd(3)]
      ).join('\n');
      if (n === null) {
        parts.push(body);
      } else {
        parts.push((n ? `## ${n}\n` : '') + body);
        if (n === '目的') hasGoal = true;
        if (n === '未完了のタスク') hasTodo = true;
      }
    }
    const src = parts.join('\n\n');
    const lim = [4096, 3926, 2000, 1000, 500, 200, 80, 30, 1, 0][rnd(10)];
    const r = fitSummary(src, lim);

    if (lim > 0) {
      assert.ok(r.text.length <= lim, `上限 ${lim} 超過 (${r.text.length})`);
    }
    if (lim >= 500 && src.length > lim) {
      if (hasGoal) assert.ok(r.text.includes('目的'), '「目的」が消えた');
      if (hasTodo) assert.ok(r.text.includes('未完了のタスク'), '「未完了のタスク」が消えた');
    }
  }
});

test('buildSummaryMessage: 要約メッセージ全体が 4096 文字に収まる', () => {
  const { buildSummaryMessage } = loadModule('src/engine/compactor.ts');

  const huge = makeSummary();
  assert.ok(huge.length > 20000, '前提: 元の要約は十分に長い');

  // 本題: 4096 文字の入力制限に収まること
  const out = buildSummaryMessage(huge, 3, 42, 4096);
  assert.ok(out.length <= 4096, `4096 を超えた: ${out.length}`);

  // 収めた結果でも「作業を再開できる」ために必要な要素が揃っている
  assert.match(out, /## 目的/);
  assert.match(out, /## 未完了のタスク/);
  assert.match(out, /これまでの経緯/); // 見出し
  assert.match(out, /作業を再開してください/); // 再開の指示

  // より厳しい上限でも守る
  for (const lim of [3000, 2048, 1024, 600]) {
    const o = buildSummaryMessage(huge, 1, 5, lim);
    assert.ok(o.length <= lim, `上限 ${lim} を超えた: ${o.length}`);
    assert.match(o, /未完了のタスク/, `上限 ${lim}: 未完了のタスクが消えた`);
  }

  // 0 = 無制限のときは切らない (制限の無い送信先向け)
  const unlimited = buildSummaryMessage(huge, 1, 5, 0);
  assert.ok(unlimited.length > 4096);
  assert.ok(unlimited.includes(huge), '無制限のときは要約を丸ごと含む');
});

test('mechanicalDigest 経由でも入力文字数制限を守る', () => {
  const { buildSummaryMessage, mechanicalDigest } = loadModule('src/engine/compactor.ts');

  // LLM 要約が失敗したときのフォールバック経路も上限を超えてはいけない
  const msgs = Array.from({ length: 30 }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: `発言${i}: ${'い'.repeat(400)}`
  }));

  for (const lim of [4096, 2048, 1024]) {
    const body = mechanicalDigest(msgs, Math.max(200, lim - 200));
    const out = buildSummaryMessage(body, 1, msgs.length, lim);
    assert.ok(out.length <= lim, `機械的圧縮で上限 ${lim} を超えた: ${out.length}`);
  }
});

test('config: context.maxMessageChars は 0 を無制限として扱う', () => {
  const vscodeStub = require('vscode');
  const { getSettings } = loadModule('src/core/config.ts');

  const cfg = vscodeStub.workspace.getConfiguration();

  // 既定は 4096 (よくある入力制限に合わせた初期値)。未設定のまま読む。
  assert.equal(getSettings().context.maxMessageChars, 4096);

  // 0 は clamp の下限 (500) に丸めず、無制限として 0 のまま通す
  cfg.update('context.maxMessageChars', 0);
  assert.equal(getSettings().context.maxMessageChars, 0);

  // 負値も無制限扱い
  cfg.update('context.maxMessageChars', -1);
  assert.equal(getSettings().context.maxMessageChars, 0);

  // 壊れた値は「無制限」ではなく安全側 (既定値) に寄せる。
  // 無制限に倒すと入力文字数制限で弾かれる状態へ逆戻りしてしまう。
  for (const bad of ['abc', undefined, null, {}, NaN]) {
    cfg.update('context.maxMessageChars', bad);
    assert.equal(
      getSettings().context.maxMessageChars,
      4096,
      `不正値 ${JSON.stringify(bad)} が無制限になっている`
    );
  }

  // 大幅な引き上げが可能 (「上限を大幅に引き上げる」側の要求)
  cfg.update('context.maxMessageChars', 200000);
  assert.equal(getSettings().context.maxMessageChars, 200000);

  // 小さすぎる値は下限に丸める
  cfg.update('context.maxMessageChars', 10);
  assert.equal(getSettings().context.maxMessageChars, 500);

  cfg.update('context.maxMessageChars', 4096);
});

/* ------------------------------ memoryPlan ------------------------------ */

test('memoryPlan: 可逆圧縮 1/50 は q8_0 では数学的に不可能と判定される', () => {
  const { QUANT_FORMATS, judgeLossless } = loadModule('src/runtime/memoryPlan.ts');

  // Shannon の符号化定理: 可逆符号は情報源のエントロピーを下回れない。
  // q8_0 は量子化で冗長性を捨てた後なので、可逆圧縮の余地はほぼ無い。
  const q8 = judgeLossless(QUANT_FORMATS.q8_0, 50);
  assert.equal(q8.feasible, false, '50 倍の可逆圧縮が可能と誤判定されている');
  assert.ok(q8.shortfall > 40, `不足倍率が小さすぎる: ${q8.shortfall}`);
  assert.match(q8.reason, /Shannon/, '理由に理論的根拠が含まれていない');

  // BF16 は指数部の低エントロピーを突けるので 1.43 倍までは可能 (DFloat11)
  const bf16 = judgeLossless(QUANT_FORMATS.bf16, 1.43);
  assert.equal(bf16.feasible, true, 'DFloat11 が達成した 1.43 倍が不可能と判定されている');
  // ただし 1.5 倍は超えられない
  assert.equal(judgeLossless(QUANT_FORMATS.bf16, 1.5).feasible, false);

  // 1 倍 (無圧縮) は常に可能
  for (const f of Object.values(QUANT_FORMATS)) {
    assert.equal(judgeLossless(f, 1).feasible, true, `${f.name}: 無圧縮が不可能扱い`);
  }
});

test('memoryPlan: バイト計算が構造パラメータと整合する', () => {
  const M = loadModule('src/runtime/memoryPlan.ts');
  const m = M.QWEN38_27B_Q8;

  // 総重み = params * bitsPerWeight / 8
  assert.equal(M.totalWeightBytes(m), (m.params * 8.5) / 8);

  // 埋め込みは gather。全体は語彙 x 隠れ次元だが、常駐は触れた行だけ。
  const full = M.embedWeightBytes(m);
  assert.equal(full, (m.vocab * m.hidden * 8.5) / 8);
  const resident = M.embedResidentBytes(m, 16384);
  assert.ok(resident < full, '常駐量が全体と同じになっている (gather の性質が反映されていない)');
  assert.ok(resident > 0);
  // 語彙数以上を要求しても全体を超えない
  assert.equal(M.embedResidentBytes(m, m.vocab * 10), full);
  // 0 トークンなら 0
  assert.equal(M.embedResidentBytes(m, 0), 0);
  assert.equal(M.embedResidentBytes(m, -5), 0, '負値で負のバイト数になっている');

  // 1 層 = (総重み - 層外重み) / 層数。層数分足すと層の総量に戻る。
  const per = M.perLayerWeightBytes(m);
  const layersTotal = per * m.layers;
  assert.ok(
    Math.abs(layersTotal - (M.totalWeightBytes(m) - M.nonLayerWeightBytes(m))) < 1,
    '層あたり重みの分解が総量と一致しない'
  );
  assert.ok(per > 0, '1 層あたりの重みが 0 以下');

  // KV は文脈長に線形
  const k1 = M.kvBytesPerToken(m);
  assert.equal(k1, m.layers * m.kvHeads * m.headDim * 2 * 2);
  assert.equal(M.kvCacheBytes(m, 1000), k1 * 1000);

  // 262,144 トークンの KV は重みより大きい (これが見落とされがちな点)
  assert.ok(
    M.kvCacheBytes(m, 262144) > M.totalWeightBytes(m),
    '長文脈で KV が重みを上回るという事実が再現されていない'
  );

  // 重み共有していれば lm_head は 0
  assert.equal(M.lmHeadWeightBytes({ ...m, tiedEmbeddings: true }), 0);
});

test('memoryPlan: 1/50 の予算で重みの削減が 50 倍を超える', () => {
  const M = loadModule('src/runtime/memoryPlan.ts');
  const m = M.QWEN38_27B_Q8;

  const plan = M.planForReduction(m, 50, 262144);
  assert.ok(
    plan.weightReduction >= 50,
    `重みの削減が目標未達: ${plan.weightReduction.toFixed(1)} 倍`
  );
  // 常駐は 1 層分が基本
  assert.equal(plan.residentLayers, 1);
  // 文脈は確保できるが、元の 262,144 には遠く及ばない (KV の制約)
  assert.ok(plan.contextTokens > 0, '文脈長が 0 になっている');
  assert.ok(
    plan.contextTokens < 262144,
    '1/50 の予算で元の文脈長が維持できると誤判定されている'
  );
  // 予算を超えない
  const budget = M.baselineBytes(m, 262144) / 50;
  assert.ok(plan.totalBytes <= budget + 1, '計画が予算を超過している');
  // 毎トークン読み直す量は「総重み - 常駐重み」
  assert.ok(plan.bytesReadPerToken > 0);
});

test('memoryPlan: 予算を増やすと文脈長が単調に増える', () => {
  const M = loadModule('src/runtime/memoryPlan.ts');
  const m = M.QWEN38_27B_Q8;

  let prev = -1;
  for (const gib of [1, 2, 4, 8, 16, 32, 64]) {
    const plan = M.planForBudget(m, gib * 1024 ** 3);
    assert.ok(
      plan.contextTokens >= prev,
      `予算 ${gib}GiB で文脈長が減少した: ${prev} → ${plan.contextTokens}`
    );
    prev = plan.contextTokens;
    // 常駐重みは予算に依存しない (層ストリーミングなので常に 1 層 + 埋め込み)
    assert.ok(plan.weightReduction > 1);
  }

  // 予算が足りなければ文脈長は 0 になり、負にはならない
  const tiny = M.planForBudget(m, 1024);
  assert.equal(tiny.contextTokens, 0, '極小予算で文脈長が 0 にならない');
  assert.ok(tiny.kvBytes === 0);
});

test('memoryPlan: KV 量子化で同じ予算からより長い文脈が取れる', () => {
  const M = loadModule('src/runtime/memoryPlan.ts');
  const m = M.QWEN38_27B_Q8;
  const budget = 8 * 1024 ** 3;

  const f16 = M.planForBudget(m, budget, { kvBytesPerElem: M.kvElemBytes('f16') });
  const q8 = M.planForBudget(m, budget, { kvBytesPerElem: M.kvElemBytes('q8_0') });
  const q4 = M.planForBudget(m, budget, { kvBytesPerElem: M.kvElemBytes('q4_0') });

  assert.ok(q8.contextTokens > f16.contextTokens, 'q8_0 で文脈が伸びていない');
  assert.ok(q4.contextTokens > q8.contextTokens, 'q4_0 で文脈が伸びていない');
  // f16 -> q8_0 はおよそ 2 倍
  const ratio = q8.contextTokens / f16.contextTokens;
  assert.ok(ratio > 1.8 && ratio < 2.3, `q8_0 の倍率が想定外: ${ratio.toFixed(2)}`);
});

test('memoryPlan: 速度の見積もりが読み出し量に反比例する', () => {
  const M = loadModule('src/runtime/memoryPlan.ts');
  const m = M.QWEN38_27B_Q8;
  const plan = M.planForReduction(m, 50, 262144);

  const fast = M.estimateSpeed(plan, M.STORAGE_BANDWIDTH_GBPS.nvme_gen4);
  const slow = M.estimateSpeed(plan, M.STORAGE_BANDWIDTH_GBPS.hdd);

  assert.ok(fast.tokensPerSecond > slow.tokensPerSecond, '帯域が速い方が遅くなっている');
  assert.ok(fast.slowdown > 1, '減速が 1 倍以下 = 代償が無いことになっている');
  // NVMe でも 27B q8_0 の層ストリーミングは 1 tok/s を割る
  assert.ok(
    fast.tokensPerSecond < 1,
    `NVMe での速度が楽観的すぎる: ${fast.tokensPerSecond.toFixed(2)} tok/s`
  );
  assert.ok(slow.slowdown > fast.slowdown);
});

test('memoryPlan: 総合判定は「保存サイズは不可能・常駐 RAM は可能」に分かれる', () => {
  const M = loadModule('src/runtime/memoryPlan.ts');
  const rep = M.assess(M.QWEN38_27B_Q8, 50, 262144);

  // ここが要求への回答の骨格。両方が同じ答えになってはいけない。
  assert.equal(rep.lossless.feasible, false, '可逆圧縮が可能と誤判定されている');
  assert.equal(rep.ramFeasible, true, '常駐 RAM の削減が不可能と誤判定されている');

  const text = rep.lines.join('\n');
  assert.match(text, /不可能/);
  assert.match(text, /目標達成/);
  // 目標倍率が本文に反映される (ハードコードされていない)
  const rep7 = M.assess(M.QWEN38_27B_Q8, 7, 262144);
  assert.match(rep7.lines.join('\n'), /1\/7/, '目標倍率がハードコードされている');
});

test('memoryPlan: 低 RAM モードの自動判定と文脈クランプ', () => {
  const M = loadModule('src/runtime/memoryPlan.ts');
  const m = M.QWEN38_27B_Q8;
  const GIB = 1024 ** 3;

  // 空き RAM が十分なら低 RAM モードは不要
  assert.equal(M.shouldUseLowMemory(27 * GIB, 128 * GIB, 4096), false);
  // 空きが足りなければ必要
  assert.equal(M.shouldUseLowMemory(27 * GIB, 16 * GIB, 4096), true);

  // 【回帰】設定文脈 262,144 を渡しても判定は変わらない。
  // ここが変わると循環論法になり、KV 64GiB のせいで
  // どんな端末でも「低 RAM モードが必要」= 全ユーザーが 45 倍遅くなる。
  assert.equal(
    M.shouldUseLowMemory(27 * GIB, 128 * GIB, 262144),
    false,
    '長い設定文脈だけを理由に低 RAM モードが必要と判定されている'
  );
  // 判定は最小限の文脈で打ち切られるので、文脈長に依存しない
  for (const ctx of [0, 2048, 8192, 32768, 262144, 1048576]) {
    assert.equal(
      M.shouldUseLowMemory(27 * GIB, 128 * GIB, ctx),
      false,
      `文脈 ${ctx} で判定が揺れている`
    );
  }
  // 空きが本当に足りなければ、文脈長に関係なく必要と判定される
  for (const ctx of [0, 8192, 262144]) {
    assert.equal(M.shouldUseLowMemory(27 * GIB, 8 * GIB, ctx), true, `文脈 ${ctx}`);
  }

  // 通常モードでも RAM 由来の文脈クランプが必要
  // (262,144 の KV は 64GiB。クランプが無いと起動失敗する)
  const normal = M.normalModeContextLimit(m, 27 * GIB, 40 * GIB);
  assert.ok(normal >= 2048, '通常モードの下限が守られていない');
  assert.ok(normal < 262144, '通常モードで 262,144 が確保できると誤判定されている');
  // 空きが増えれば確保できる文脈も増える
  assert.ok(
    M.normalModeContextLimit(m, 27 * GIB, 96 * GIB) >
      M.normalModeContextLimit(m, 27 * GIB, 40 * GIB)
  );
  // 重みだけで空きを食い潰す場合も下限は割らない
  assert.equal(M.normalModeContextLimit(m, 27 * GIB, 4 * GIB), 2048);

  // 文脈クランプは下限 2,048 を割らない
  assert.ok(M.lowMemoryContextLimit(m, 1024) >= 2048);
  // 予算が増えれば上限も増える
  assert.ok(M.lowMemoryContextLimit(m, 32 * GIB) > M.lowMemoryContextLimit(m, 4 * GIB));

  // 絞られたときだけ説明文が出る
  const note = M.lowMemoryClampNote(m, 262144, 4497, 2 * GIB, { lowMemory: true });
  assert.ok(note && note.includes('262,144') && note.includes('4,497'));
  assert.match(note, /精度は落ちていない/, '精度が変わらない旨の説明が無い');

  // 理由を書き分ける。通常モードで絞られたのに「低 RAM モードのため」と
  // 書くと原因の切り分けを誤らせる。
  assert.match(note, /低 RAM モード/);
  const normalNote = M.lowMemoryClampNote(m, 262144, 30000, 40 * GIB, { lowMemory: false });
  assert.ok(normalNote && !normalNote.includes('低 RAM モード'), '通常モードで嘘の理由を表示している');
  assert.match(normalNote, /空き RAM/);

  // KV 量子化を指定すると必要量の説明もその型で計算される
  const q8Note = M.lowMemoryClampNote(m, 262144, 4497, 2 * GIB, {
    lowMemory: true,
    kvBytesPerElem: M.kvElemBytes('q8_0')
  });
  assert.ok(q8Note && q8Note !== note, 'KV 量子化型が説明文に反映されていない');
  // 絞られていなければ note は出さない (黙って不安にさせない)
  assert.equal(M.lowMemoryClampNote(m, 4096, 4096, 2 * GIB), undefined);
  assert.equal(M.lowMemoryClampNote(m, 4096, 8192, 2 * GIB), undefined);

  // KV 要素バイト数
  assert.equal(M.kvElemBytes('f16'), 2);
  assert.equal(M.kvElemBytes('q8_0'), 1);
  assert.ok(M.kvElemBytes('q4_0') < 1);
});

test('memoryPlan: レポートに不可能・可能の両方と出典が載る', () => {
  const M = loadModule('src/runtime/memoryPlan.ts');
  const md = M.memoryPlanReport({
    model: M.QWEN38_27B_Q8,
    modelFileBytes: 28 * 1024 ** 3,
    totalRamBytes: 64 * 1024 ** 3,
    freeRamBytes: 48 * 1024 ** 3,
    configuredContext: 262144,
    kvCacheType: 'f16'
  });

  // 不可能な部分を隠していない
  assert.match(md, /不可能/, '不可能な部分が書かれていない');
  // 達成できる部分も書いている
  assert.match(md, /重みの削減倍率/);
  assert.match(md, /bit 単位で同一/);
  // 代償を隠していない
  assert.match(md, /減速/, '速度の代償が書かれていない');
  assert.match(md, /実機ベンチマークではありません/, '試算であることの明示が無い');
  // 出典 (ユーザーが論文引用を明示的に求めた)
  assert.match(md, /Shannon/);
  assert.match(md, /2504\.11651/);
  assert.match(md, /airllm/i);

  // ファイルサイズが取れない場合はその行を出さない (推測を実測に見せない)
  const noSize = M.memoryPlanReport({
    model: M.QWEN38_27B_Q8,
    modelFileBytes: 0,
    totalRamBytes: 64 * 1024 ** 3,
    freeRamBytes: 48 * 1024 ** 3,
    configuredContext: 262144,
    kvCacheType: 'f16'
  });
  assert.ok(!noSize.includes('モデルファイル実測'), 'サイズ不明なのに実測行が出ている');
});

/* ------------------------------ llamacpp 引数 ------------------------------ */

test('llamacpp: 低 RAM モードで非推奨フラグを使わず load-mode を選ぶ', () => {
  const { buildLlamaArgs } = loadModule('src/runtime/llamacpp.ts');
  const base = {
    bin: 'llama-server',
    modelPath: '/m.gguf',
    port: 8977,
    contextSize: 4096,
    gpuLayers: -1,
    parallel: 4
  };

  // 新しいビルド: --load-mode mmap
  const modern = buildLlamaArgs(
    { ...base, lowMemory: true },
    { loadMode: true, mmap: true, cacheType: true }
  );
  assert.ok(modern.includes('--load-mode'), '--load-mode が使われていない');
  assert.equal(modern[modern.indexOf('--load-mode') + 1], 'mmap');
  assert.ok(!modern.includes('--mmap'), '非推奨の --mmap が併用されている');

  // 旧ビルド: --load-mode を知らないので --mmap に落ちる
  const legacy = buildLlamaArgs(
    { ...base, lowMemory: true },
    { loadMode: false, mmap: true, cacheType: true }
  );
  assert.ok(legacy.includes('--mmap'));
  assert.ok(!legacy.includes('--load-mode'), '未対応ビルドに --load-mode を渡している');

  // どちらも無い場合は何も足さない (未知フラグで起動失敗させない)
  const ancient = buildLlamaArgs(
    { ...base, lowMemory: true },
    { loadMode: false, mmap: false, cacheType: false }
  );
  assert.ok(!ancient.includes('--mmap') && !ancient.includes('--load-mode'));

  // mlock は層ストリーミングを無効化するので絶対に渡さない
  for (const args of [modern, legacy, ancient]) {
    assert.ok(
      !args.some((a) => a.includes('mlock')),
      `mlock 系のフラグが渡されている: ${args.join(' ')}`
    );
  }
});

test('llamacpp: -ngl は 1 回だけ渡され、低 RAM モードでは 0 になる', () => {
  const { buildLlamaArgs } = loadModule('src/runtime/llamacpp.ts');
  const caps = { loadMode: true, mmap: true, cacheType: true };
  const base = {
    bin: 'llama-server',
    modelPath: '/m.gguf',
    port: 8977,
    contextSize: 4096,
    gpuLayers: -1,
    parallel: 4
  };

  const low = buildLlamaArgs({ ...base, lowMemory: true }, caps);
  assert.equal(
    low.filter((a) => a === '-ngl').length,
    1,
    '-ngl が重複している (llama.cpp の解釈順に依存して壊れる)'
  );
  assert.equal(low[low.indexOf('-ngl') + 1], '0', '低 RAM モードで層を GPU に載せている');

  // 通常モード: -1 は「全部載せる」の意味なので 999 に展開される
  const normal = buildLlamaArgs(base, caps);
  assert.equal(normal[normal.indexOf('-ngl') + 1], '999');
  // 明示指定はそのまま
  const explicit = buildLlamaArgs({ ...base, gpuLayers: 20 }, caps);
  assert.equal(explicit[explicit.indexOf('-ngl') + 1], '20');
});

test('llamacpp: KV 量子化は対応ビルドかつ f16 以外のときだけ渡す', () => {
  const { buildLlamaArgs } = loadModule('src/runtime/llamacpp.ts');
  const base = {
    bin: 'llama-server',
    modelPath: '/m.gguf',
    port: 8977,
    contextSize: 4096,
    gpuLayers: 0,
    parallel: 1
  };
  const caps = { loadMode: true, mmap: true, cacheType: true };

  // f16 (既定) は非可逆な変更を伴わないので何も渡さない
  assert.ok(!buildLlamaArgs({ ...base, kvCacheType: 'f16' }, caps).includes('--cache-type-k'));
  assert.ok(!buildLlamaArgs(base, caps).includes('--cache-type-k'));

  // q8_0 は K と V の両方に渡す (片方だけだと非対称になる)
  const q8 = buildLlamaArgs({ ...base, kvCacheType: 'q8_0' }, caps);
  assert.equal(q8[q8.indexOf('--cache-type-k') + 1], 'q8_0');
  assert.equal(q8[q8.indexOf('--cache-type-v') + 1], 'q8_0');

  // 未対応ビルドには渡さない
  const noSupport = buildLlamaArgs(
    { ...base, kvCacheType: 'q8_0' },
    { loadMode: true, mmap: true, cacheType: false }
  );
  assert.ok(!noSupport.includes('--cache-type-k'), '未対応ビルドに KV 量子化を渡している');
});

test('config: lowMemory / kvCacheType が読める', () => {
  const { getSettings } = loadModule('src/core/config.ts');
  const cfg = require('vscode').workspace.getConfiguration('qwen38max');

  // 既定は自動判定 + 非可逆な劣化なし
  assert.equal(getSettings().runtime.lowMemory, 'auto');
  assert.equal(getSettings().runtime.kvCacheType, 'f16');

  cfg.update('runtime.lowMemory', 'on');
  assert.equal(getSettings().runtime.lowMemory, 'on');
  cfg.update('runtime.kvCacheType', 'q8_0');
  assert.equal(getSettings().runtime.kvCacheType, 'q8_0');

  cfg.update('runtime.lowMemory', 'auto');
  cfg.update('runtime.kvCacheType', 'f16');
});

/* -------------------------------------------------------------------------- */
/*                    フォルダ操作ツール (create_dir 等)                        */
/* -------------------------------------------------------------------------- */

/** フォルダ操作ツールを、擬似 FS とワークスペースを整えた状態で読み込む */
function loadFileTools(entries) {
  const vsc = require('vscode');
  vsc.workspace.workspaceFolders = [{ uri: vsc.Uri.file('/ws'), name: 'ws', index: 0 }];
  // 確認ダイアログを無効化 (テストは無人で回る)
  vsc.workspace.getConfiguration('qwen38max').update('tools.writeRequireApproval', false);
  MEMFS._reset({ '/ws': 'dir', ...(entries ?? {}) });
  return loadModule('src/tools/fileTools.ts');
}

const CTX = {};

test('fileTools: create_dir はフォルダを作り、冪等で、ファイル衝突を弾く', async () => {
  const T = loadFileTools({ '/ws/memo.txt': 'hello' });

  const made = await T.createDirTool.run({ path: 'a/b/c' }, CTX);
  assert.equal(made.ok, true, 'フォルダ作成が失敗している');
  assert.ok(MEMFS._has('/ws/a/b/c'), '親ごと作成されていない');
  assert.ok(MEMFS._has('/ws/a/b'), '中間フォルダが作られていない');

  // 2 回目も成功 (冪等) — 失敗にするとモデルが無駄に再試行する
  const again = await T.createDirTool.run({ path: 'a/b/c' }, CTX);
  assert.equal(again.ok, true, '既存フォルダで失敗している (冪等でない)');

  // 同名ファイルがあるところにフォルダは作れない。
  // 黙って成功させると以降の書き込みが謎のエラーになるため、明示的に失敗させる。
  const clash = await T.createDirTool.run({ path: 'memo.txt' }, CTX);
  assert.equal(clash.ok, false, '同名ファイルとの衝突を検出していない');
  assert.match(clash.content, /ファイルとして存在/);

  // path 未指定
  assert.equal((await T.createDirTool.run({}, CTX)).ok, false);
});

test('fileTools: move_path は移動・改名し、自分の子孫への移動を拒否する', async () => {
  const T = loadFileTools({
    '/ws/src/app.ts': 'code',
    '/ws/src/lib/util.ts': 'util',
    '/ws/other.txt': 'x'
  });

  const moved = await T.movePathTool.run({ from: 'src/app.ts', to: 'src/main.ts' }, CTX);
  assert.equal(moved.ok, true, '改名が失敗している');
  assert.ok(!MEMFS._has('/ws/src/app.ts'), '移動元が残っている');
  assert.ok(MEMFS._has('/ws/src/main.ts'), '移動先が無い');

  // 【安全性】フォルダを自分の子孫へ移動すると無限ループやデータ消失を招く
  const nested = await T.movePathTool.run({ from: 'src', to: 'src/lib/src' }, CTX);
  assert.equal(nested.ok, false, '自分の子孫への移動を許してしまっている');
  assert.match(nested.content, /内部/);
  assert.ok(MEMFS._has('/ws/src/main.ts'), '拒否したのにデータが壊れている');

  // 同一パス
  assert.equal((await T.movePathTool.run({ from: 'other.txt', to: 'other.txt' }, CTX)).ok, false);
  // 存在しない移動元
  assert.equal((await T.movePathTool.run({ from: 'nope.txt', to: 'x.txt' }, CTX)).ok, false);
  // 引数不足
  assert.equal((await T.movePathTool.run({ from: 'other.txt' }, CTX)).ok, false);

  // 既存の上書きは overwrite が無いと拒否 → 付けると成功
  const blocked = await T.movePathTool.run({ from: 'other.txt', to: 'src/main.ts' }, CTX);
  assert.equal(blocked.ok, false, '既存を黙って上書きしている');
  assert.match(blocked.content, /overwrite/);
  const forced = await T.movePathTool.run(
    { from: 'other.txt', to: 'src/main.ts', overwrite: true },
    CTX
  );
  assert.equal(forced.ok, true, 'overwrite=true でも上書きできない');

  // 親フォルダが無い移動先は自動作成される
  const deep = await T.movePathTool.run({ from: 'src/main.ts', to: 'p/q/r.ts' }, CTX);
  assert.equal(deep.ok, true, '移動先の親が自動作成されていない');
  assert.ok(MEMFS._has('/ws/p/q/r.ts'));
});

test('fileTools: copy_path はフォルダを中身ごと複製し、自己内包を拒否する', async () => {
  const T = loadFileTools({
    '/ws/src/a.ts': 'A',
    '/ws/src/deep/b.ts': 'B'
  });

  const copied = await T.copyPathTool.run({ from: 'src', to: 'backup' }, CTX);
  assert.equal(copied.ok, true, 'フォルダ複製が失敗している');
  assert.ok(MEMFS._has('/ws/backup/a.ts'), '中身がコピーされていない');
  assert.ok(MEMFS._has('/ws/backup/deep/b.ts'), '入れ子の中身がコピーされていない');
  assert.ok(MEMFS._has('/ws/src/a.ts'), 'コピー元が消えている');

  // 【安全性】自分の中へのコピーは無限再帰になる
  const recursive = await T.copyPathTool.run({ from: 'src', to: 'src/deep/copy' }, CTX);
  assert.equal(recursive.ok, false, '無限再帰になるコピーを許してしまっている');
  assert.match(recursive.content, /内部/);

  assert.equal((await T.copyPathTool.run({ from: 'src', to: 'src' }, CTX)).ok, false);
  assert.equal((await T.copyPathTool.run({ from: 'nope', to: 'z' }, CTX)).ok, false);
  assert.equal((await T.copyPathTool.run({ to: 'z' }, CTX)).ok, false);

  // 既存への上書きガード
  assert.equal((await T.copyPathTool.run({ from: 'src', to: 'backup' }, CTX)).ok, false);
  assert.equal(
    (await T.copyPathTool.run({ from: 'src', to: 'backup', overwrite: true }, CTX)).ok,
    true
  );
});

test('fileTools: list_tree は深さ・件数を丸め、巨大フォルダを省略する', async () => {
  const T = loadFileTools({
    '/ws/a.txt': 'A',
    '/ws/src/b.txt': 'B',
    '/ws/src/deep/c.txt': 'C',
    '/ws/src/deep/deeper/d.txt': 'D',
    '/ws/node_modules/pkg/index.js': 'X',
    '/ws/.git/HEAD': 'ref'
  });

  const full = await T.treeTool.run({ max_depth: 10 }, CTX);
  assert.equal(full.ok, true);
  // 巨大フォルダは常に省略する (コンテキストを食い潰さないため)
  assert.match(full.content, /node_modules\/ \(省略\)/);
  assert.ok(!full.content.includes('index.js'), 'node_modules の中身を読んでいる');
  assert.ok(!full.content.includes('HEAD'), '.git の中身を読んでいる');
  assert.match(full.content, /大容量フォルダ/, '省略した旨が伝わっていない');
  assert.match(full.content, /d\.txt/, '深いファイルが出ていない');

  // 深さ制限が効く
  const shallow = await T.treeTool.run({ max_depth: 1 }, CTX);
  assert.match(shallow.content, /a\.txt/);
  assert.ok(!shallow.content.includes('b.txt'), '深さ 1 なのに 2 階層目を出している');

  // 不正な数値は既定へ丸められ、例外にならない
  for (const bad of [{ max_depth: -5 }, { max_depth: 999 }, { max_depth: 'abc' }, { max_entries: 0 }]) {
    const r = await T.treeTool.run(bad, CTX);
    assert.equal(r.ok, true, `不正な引数 ${JSON.stringify(bad)} で失敗している`);
  }

  // サブフォルダ指定
  const sub = await T.treeTool.run({ path: 'src', max_depth: 1 }, CTX);
  assert.match(sub.content, /b\.txt/);
  assert.ok(!sub.content.includes('a.txt'), 'path 指定が効いていない');

  // 件数制限 → 打ち切った旨を必ず伝える (部分的な一覧を全体だと誤認させない)。
  // 下限が 10 件なので、それを超える数のファイルを置いて確かめる。
  // 注: loadFileTools は擬似 FS を作り直すため、この検証は最後に置く。
  const many = {};
  for (let i = 0; i < 40; i++) {
    many[`/ws/f${String(i).padStart(2, '0')}.txt`] = 'x';
  }
  const T2 = loadFileTools(many);
  const capped = await T2.treeTool.run({ max_depth: 10, max_entries: 10 }, CTX);
  assert.match(capped.content, /打ち切/, '打ち切りを伝えていない');
  assert.match(capped.content, /max_entries/, '対処方法を伝えていない');
  assert.ok(!capped.content.includes('f39.txt'), '上限を超えて列挙している');
});

test('fileTools: フォルダ操作もワークスペース外への脱出を拒否する', async () => {
  const T = loadFileTools({ '/ws/a.txt': 'A' });
  // resolveInWorkspace が例外を投げる。ToolRegistry.execute がこれを
  // ToolResult へ変換するため、ツール単体では throw で良い。
  for (const bad of ['../../etc/passwd', '../outside', '/../../root']) {
    await assert.rejects(
      () => T.createDirTool.run({ path: bad }, CTX),
      /ワークスペース外/,
      `create_dir が ${bad} への脱出を許している`
    );
    await assert.rejects(
      () => T.movePathTool.run({ from: 'a.txt', to: bad }, CTX),
      /ワークスペース外/,
      `move_path が ${bad} への脱出を許している`
    );
    await assert.rejects(
      () => T.copyPathTool.run({ from: 'a.txt', to: bad }, CTX),
      /ワークスペース外/,
      `copy_path が ${bad} への脱出を許している`
    );
  }
});

/* -------------------------------------------------------------------------- */
/*                      速度計画 (speedPlan) — 5000 倍の分解                    */
/* -------------------------------------------------------------------------- */

test('speedPlan: 物理的な下限と必要帯域', () => {
  const S = loadModule('src/runtime/speedPlan.ts');
  const GIB = 1024 ** 3;
  const W = 26.72 * GIB;

  // 1 トークン = 全重みの 1 回読み出し。帯域が 2 倍なら時間は半分。
  const ddr5 = S.minSecondsPerToken(W, S.MEMORY_BANDWIDTH_GBPS.ddr5_dual);
  assert.ok(ddr5 > 0.3 && ddr5 < 0.35, `DDR5 の下限が想定外: ${ddr5}`);
  assert.ok(
    Math.abs(S.minSecondsPerToken(W, 100) - S.minSecondsPerToken(W, 200) * 2) < 1e-9,
    '帯域と時間が反比例していない'
  );
  // 帯域 0 で例外にせず Infinity を返す (呼び出し側が落ちないように)
  assert.equal(S.minSecondsPerToken(W, 0), Infinity);

  // 5000 倍には現行ハードの数百倍の帯域が必要 = 不可能の数値的証拠
  const need = S.requiredBandwidthFor(S.MEMORY_BANDWIDTH_GBPS.ddr5_dual, 5000);
  assert.ok(need > 400000, `必要帯域が過小: ${need}`);
  assert.ok(need / S.MEMORY_BANDWIDTH_GBPS.h100 > 100, 'HBM3 比が過小');
  // 目標 1 倍以下でも帯域を減らす答えは返さない
  assert.equal(S.requiredBandwidthFor(100, 0.5), 100);
});

test('speedPlan: 投機的デコードの倍率は受理率で決まる', () => {
  const S = loadModule('src/runtime/speedPlan.ts');

  // 受理率が上がれば単調に速くなる
  let prev = 0;
  for (const p of [0, 0.3, 0.5, 0.7, 0.9]) {
    const x = S.speculativeSpeedup(p, 32);
    assert.ok(x >= prev, `受理率 ${p} で倍率が下がった`);
    assert.ok(x >= 1, '倍率が 1 を下回っている (遅くなる答えを返している)');
    prev = x;
  }
  // 受理率 0 なら速くならない
  assert.equal(S.speculativeSpeedup(0, 64), 1);
  // ドラフト長 0 なら速くならない
  assert.equal(S.speculativeSpeedup(0.9, 0), 1);
  // 受理率 1 でも発散しない (p=1 で 0 除算しないこと)
  assert.ok(Number.isFinite(S.speculativeSpeedup(1, 64)), '受理率 1 で発散している');

  // 【重要】llama.cpp 実測の受理率 (0.58〜0.70) で 6.5 倍を超えてはいけない。
  // 超える数字を出すと EAGLE-3 の SOTA を上回る嘘になる。
  for (const p of [0.58, 0.65, 0.7]) {
    for (const k of [16, 32, 48, 64]) {
      assert.ok(
        S.speculativeSpeedup(p, k) < S.LOSSLESS_LATENCY_CEILING,
        `p=${p} k=${k} で SOTA (${S.LOSSLESS_LATENCY_CEILING} 倍) を超えている`
      );
    }
  }
});

test('speedPlan: 連続バッチングは飽和し、Amdahl は上限を持つ', () => {
  const S = loadModule('src/runtime/speedPlan.ts');

  assert.equal(S.batchingSpeedup(1), 1, 'スロット 1 で倍率が 1 でない');
  assert.ok(S.batchingSpeedup(0) === 1, 'スロット 0 を 1 として扱っていない');
  // 単調増加かつ飽和 (無限には伸びない)
  let prev = 0;
  for (const b of [1, 2, 4, 8, 16, 32, 64, 256, 1000]) {
    const x = S.batchingSpeedup(b);
    assert.ok(x >= prev, `スロット ${b} で倍率が下がった`);
    prev = x;
  }
  assert.ok(S.batchingSpeedup(100000) < 40, 'バッチング倍率が飽和していない');

  // Amdahl: N→∞ で 1/s に収束
  assert.ok(Math.abs(S.amdahlCeiling(0.01) - 100) < 1e-9);
  assert.equal(S.amdahlCeiling(0), Infinity);
  assert.equal(S.amdahlSpeedup(1, 1e9), 1, '完全逐次なのに速くなっている');
  assert.ok(S.amdahlSpeedup(0.001, 1000) < S.amdahlCeiling(0.001), '上限を超えている');

  // 5000 倍には s <= 0.02% が必要
  assert.ok(Math.abs(S.maxSerialFractionFor(5000) - 1 / 5000) < 1e-12);
  assert.equal(S.maxSerialFractionFor(1), 1);
});

test('speedPlan: 同時実行本数は RAM (KV) で制限される', () => {
  const S = loadModule('src/runtime/speedPlan.ts');
  const GIB = 1024 ** 3;
  const KIB = 1024;
  const kvPerTok = 256 * KIB; // 27B q8_0 の実測値

  // KV 予算 16GiB / (256KiB × 8192) = 8 本
  assert.equal(S.ramBoundSlots(16 * GIB, kvPerTok, 8192), 8);
  assert.equal(S.ramBoundSlots(16 * GIB, kvPerTok, 2048), 32);
  // 予算が足りなくても 0 本にはしない (起動不能を返さない)
  assert.equal(S.ramBoundSlots(0, kvPerTok, 8192), 1);
  assert.equal(S.ramBoundSlots(16 * GIB, 0, 8192), 1);

  // 【核心】1000 エージェントを与えても、RAM が許すのは 8 本だけ。
  // ここが効いていないと「1000 倍出ます」という嘘の見積もりになり、
  // 実行すると必ず RAM 不足で落ちる。
  const base = {
    weightBytes: 26.72 * GIB,
    bandwidthGbps: 89.6,
    slots: 1000,
    agents: 1000,
    serialFraction: 0.0002,
    spec: S.SPEC_METHODS['ngram-mod'],
    acceptRate: 0.7,
    maxDraft: 64,
    target: 5000
  };
  const unbounded = S.planSpeed(base);
  assert.equal(unbounded.concurrencyRamBound, false);
  assert.equal(unbounded.concurrency, 1000);

  const bounded = S.planSpeed({
    ...base,
    kvBudgetBytes: 16 * GIB,
    kvBytesPerToken: kvPerTok,
    contextPerSlotTokens: 8192
  });
  assert.equal(bounded.concurrency, 8, 'RAM 上限が同時実行本数に反映されていない');
  assert.equal(bounded.concurrencyRamBound, true, 'RAM 制約であることが伝わらない');
  assert.ok(
    bounded.throughputSpeedup < unbounded.throughputSpeedup,
    'RAM で絞ったのに倍率が下がっていない'
  );
  // 1 台では 5000 倍に届かないと正直に答える
  assert.equal(bounded.meetsTarget, false, '届かないのに達成と答えている');
  assert.ok(bounded.machines > 1, '必要台数が 1 台のままになっている');
  assert.ok(
    Math.abs(bounded.machines - Math.ceil(5000 / bounded.throughputSpeedup)) < 1,
    '必要台数の計算が倍率と整合していない'
  );

  // 文脈長を短くすればスロットは増えるが、それは文脈とのトレードオフ
  const short = S.planSpeed({
    ...base,
    kvBudgetBytes: 16 * GIB,
    kvBytesPerToken: kvPerTok,
    contextPerSlotTokens: 2048
  });
  assert.equal(short.concurrency, 32);
  assert.ok(short.throughputSpeedup > bounded.throughputSpeedup);
});

test('speedPlan: RAM を増やす方式は拒否される', () => {
  const S = loadModule('src/runtime/speedPlan.ts');

  // ngram 系は RAM 中立なので通る
  for (const id of ['ngram-mod', 'ngram-simple', 'ngram-map-k']) {
    assert.equal(S.validateSpecType(id).ok, true, `${id} が拒否されている`);
  }
  // 'none' は常に通る
  assert.equal(S.validateSpecType('none').ok, true);
  assert.equal(S.validateSpecType('').ok, true);

  // 【重要】EAGLE-3 は約 1GiB 常駐するため「RAM を増やさない」制約に反する。
  // 速いからといって通してしまうと、要求違反を黙って犯すことになる。
  const eagle = S.validateSpecType('draft-eagle3');
  assert.equal(eagle.ok, false, 'EAGLE-3 が RAM 制約を無視して通っている');
  assert.match(eagle.reason, /RAM/);

  // 未知の方式は通すが、RAM を保証できない旨を伝える
  const unknown = S.validateSpecType('draft-future-thing');
  assert.equal(unknown.ok, true);
  assert.match(unknown.reason, /RAM/);

  // RAM 中立な方式一覧に EAGLE-3 は入らない
  const ids = S.ramNeutralMethods().map((m) => m.id);
  assert.ok(!ids.includes('draft-eagle3'), 'RAM 中立一覧に EAGLE-3 が混入している');
  assert.ok(ids.includes('ngram-simple'));
  // すべて可逆 (出力を変えない) であること
  for (const m of S.ramNeutralMethods()) {
    assert.equal(m.lossless, true, `${m.id} が出力を変える方式として登録されている`);
  }
});

test('speedPlan: レポートは不可能な部分を隠さない', () => {
  const S = loadModule('src/runtime/speedPlan.ts');
  const GIB = 1024 ** 3;
  const KIB = 1024;
  const body = S.speedPlanReport({
    weightBytes: 26.72 * GIB,
    bandwidthGbps: 89.6,
    bandwidthLabel: 'DDR5 デュアルチャネル',
    slots: 64,
    agents: 1000,
    serialFraction: 0.001,
    specType: 'ngram-mod',
    acceptRate: 0.65,
    maxDraft: 64,
    target: 5000,
    kvBytesPerToken: 256 * KIB,
    kvBudgetBytes: 16 * GIB,
    contextPerSlotTokens: 8192
  });

  // 遅延としては不可能とはっきり書く
  assert.match(body, /遅延.*\*\*不可能\*\*/s, '遅延が不可能であることを明示していない');
  assert.match(body, /6\.5 倍/, 'SOTA の値が出ていない');
  assert.match(body, /2211\.17192/, '投機的デコードの論文を引用していない');
  assert.match(body, /2503\.01840/, 'EAGLE-3 の論文を引用していない');
  // 矛盾を明示する
  assert.match(body, /核心的な矛盾/, '要求の矛盾を説明していない');
  assert.match(body, /台/, '必要台数を書いていない');
  // 犠牲になるものの表がある
  assert.match(body, /採用しなかった手段/);
  assert.match(body, /q4_K_M/);
  // 実測ではないと断る
  assert.match(body, /解析的な見積もり/, '見積もりであることを断っていない');
  // 重みサイズが丸められて検算不能になっていない
  assert.match(body, /26\.72 GiB/, '重みバイト数が過度に丸められている');
  // 誇張した掛け算を「総合」として出していない
  assert.ok(!/総合.*45,?\d\d\d 倍/.test(body), '資源競合を無視した掛け算を総合として出している');
});

test('speedPlan: RAM を増やす方式を選ぶとレポートが要求違反と警告する', () => {
  const S = loadModule('src/runtime/speedPlan.ts');
  const GIB = 1024 ** 3;
  const body = S.speedPlanReport({
    weightBytes: 26.72 * GIB,
    bandwidthGbps: 89.6,
    bandwidthLabel: 'DDR5',
    slots: 8,
    agents: 8,
    serialFraction: 0.001,
    specType: 'draft-eagle3',
    acceptRate: 0.8,
    maxDraft: 8,
    target: 5000
  });
  assert.match(body, /要求違反/, 'RAM を増やす方式なのに警告していない');
});

test('buildLlamaArgs: 速度系フラグは対応ビルドにだけ渡る', () => {
  const { buildLlamaArgs } = loadModule('src/runtime/llamacpp.ts');
  const base = {
    modelPath: '/m.gguf',
    port: 8977,
    contextSize: 8192,
    gpuLayers: -1,
    parallel: 4,
    bin: 'llama-server'
  };
  const full = { loadMode: true, mmap: true, cacheType: true, specType: true, cacheReuse: true };

  const on = buildLlamaArgs(
    { ...base, specType: 'ngram-mod', specDraftMax: 64, cacheReuse: 256 },
    full
  );
  assert.equal(on[on.indexOf('--spec-type') + 1], 'ngram-mod');
  assert.equal(on[on.indexOf('--spec-draft-n-max') + 1], '64');
  assert.equal(on[on.indexOf('--cache-reuse') + 1], '256');

  // 未対応ビルドには渡さない (知らないフラグで起動失敗させない)
  const legacy = buildLlamaArgs(
    { ...base, specType: 'ngram-mod', specDraftMax: 64, cacheReuse: 256 },
    { ...full, specType: false, cacheReuse: false }
  );
  assert.ok(!legacy.includes('--spec-type'), '未対応ビルドに --spec-type を渡している');
  assert.ok(!legacy.includes('--cache-reuse'), '未対応ビルドに --cache-reuse を渡している');

  // 'none' や 0 は渡さない
  const off = buildLlamaArgs({ ...base, specType: 'none', specDraftMax: 0, cacheReuse: 0 }, full);
  assert.ok(!off.includes('--spec-type'));
  assert.ok(!off.includes('--cache-reuse'));
  // 未指定でも落ちない
  const bare = buildLlamaArgs(base, full);
  assert.ok(!bare.includes('--spec-type'));

  // ドラフト長は上限で丸める (llama.cpp に無効値を渡さない)
  const huge = buildLlamaArgs({ ...base, specType: 'ngram-mod', specDraftMax: 99999 }, full);
  assert.equal(huge[huge.indexOf('--spec-draft-n-max') + 1], '512');

  // 【回帰】速度系フラグを足しても品質を変えるフラグは混ざらない
  for (const a of on) {
    assert.ok(!/^--(top-k|top-p|temp|cache-type)/.test(a), `品質を変える引数が混入: ${a}`);
  }
});

test('config: 速度系の設定が読める', () => {
  const { getSettings } = loadModule('src/core/config.ts');
  const cfg = require('vscode').workspace.getConfiguration('qwen38max');

  // 既定は RAM 中立な ngram-mod
  assert.equal(getSettings().runtime.specType, 'ngram-mod');
  assert.equal(getSettings().runtime.specDraftMax, 64);
  assert.equal(getSettings().runtime.cacheReuse, 256);

  cfg.update('runtime.specType', 'ngram-simple');
  assert.equal(getSettings().runtime.specType, 'ngram-simple');

  // 不正値は既定へ丸める (llama.cpp に負値を渡して起動失敗させない)
  cfg.update('runtime.specDraftMax', -5);
  assert.equal(getSettings().runtime.specDraftMax, 0);
  cfg.update('runtime.specDraftMax', 99999);
  assert.equal(getSettings().runtime.specDraftMax, 512);
  cfg.update('runtime.cacheReuse', -1);
  assert.equal(getSettings().runtime.cacheReuse, 0);

  cfg.update('runtime.specType', 'ngram-mod');
  cfg.update('runtime.specDraftMax', 64);
  cfg.update('runtime.cacheReuse', 256);
});

/* ========================================================================== */
/*   停止しないこと (overflowGuard) — 「作業が絶対に停止しない」の検証         */
/* ========================================================================== */

test('overflowGuard: 失敗の原因を分類できる', () => {
  const { classifyFailure, isRetryableAsIs } = loadModule('src/engine/overflowGuard.ts');

  // --- 入力過大: 同じ入力で再送しても永久に直らない種類 ---
  // 実際のサーバーが返す文言を並べる。1 つでも取りこぼすと、
  // その文言のときだけ「同じ入力で無限リトライ」に戻ってしまう。
  const overflow = [
    // llama.cpp
    'HTTP 400: the request exceeds the available context size',
    'HTTP 500: n_tokens >= n_ctx',
    'the prompt is too long (12345 tokens)',
    'kv cache is full - try increasing it',
    'not enough space in the context window',
    // OpenAI 互換 / vLLM
    "HTTP 400: {\"error\":{\"code\":\"context_length_exceeded\"}}",
    'This model\'s maximum context length is 32768 tokens',
    'Please reduce the length of the messages',
    'string too long: expected at most 1048576 characters',
    // Ollama / プロキシ
    'HTTP 413: payload too large',
    'Request Entity Too Large',
    // 日本語で返す実装
    'プロンプトが長すぎます'
  ];
  for (const m of overflow) {
    assert.equal(classifyFailure(new Error(m)), 'overflow', `overflow と判定されない: ${m}`);
    // 入力過大は「そのまま再試行」してはいけない
    assert.equal(isRetryableAsIs('overflow'), false);
  }

  // --- 一時的: 同じ入力での再試行が正しい種類 ---
  const transient = [
    'connect ECONNREFUSED 127.0.0.1:8080',
    'read ECONNRESET',
    'connect ETIMEDOUT',
    'socket hang up',
    'fetch failed',
    'HTTP 503 Service Unavailable',
    'HTTP 429 Too Many Requests',
    'loading model, please wait'
  ];
  for (const m of transient) {
    assert.equal(classifyFailure(new Error(m)), 'transient', `transient と判定されない: ${m}`);
  }
  assert.ok(isRetryableAsIs('transient'));

  // --- 未知 ---
  assert.equal(classifyFailure(new Error('なにかよくわからない失敗')), 'unknown');
  assert.ok(isRetryableAsIs('unknown'));

  // Error 以外や null でも落ちない (分類器自身が停止点になってはいけない)
  assert.equal(classifyFailure(null), 'unknown');
  assert.equal(classifyFailure(undefined), 'unknown');
  assert.equal(classifyFailure('exceeds the context size'), 'overflow');
  assert.equal(classifyFailure({ weird: true }), 'unknown');
});

test('overflowGuard: overflow と 500 が同時に来たら overflow を優先する', () => {
  const { classifyFailure } = loadModule('src/engine/overflowGuard.ts');
  // llama.cpp は文脈超過を 500 で返すことがある。
  // transient と判定すると「同じ入力で再試行」になり永久に直らない。
  assert.equal(
    classifyFailure(new Error('HTTP 500: n_tokens >= n_ctx, the prompt is too long')),
    'overflow'
  );
});

test('overflowGuard: shrinkToFit は必ず予算内に収まる (全域性)', () => {
  const { shrinkToFit, totalTokens } = loadModule('src/engine/overflowGuard.ts');

  const mk = (role, content, extra = {}) => ({ role, content, ...extra });

  // 敵対的な入力を並べる。**すべてで予算内に収まらなければならない。**
  // 「収まらないので諦める」分岐があると、そこが停止点になる。
  const cases = [
    {
      name: '普通の長い会話',
      msgs: [
        mk('system', 'あなたは開発者です。'),
        ...Array.from({ length: 60 }, (_, i) => mk(i % 2 ? 'assistant' : 'user', `発言${i} ` + 'あ'.repeat(500)))
      ]
    },
    {
      name: 'system だけが巨大 (段階3が必要)',
      msgs: [mk('system', 'S'.repeat(400000)), mk('user', 'やって')]
    },
    {
      name: 'system が巨大 + 本文も巨大 (段階4が必要)',
      msgs: [mk('system', 'S'.repeat(200000)), mk('user', 'U'.repeat(200000))]
    },
    {
      name: '1 通 10MB (最悪ケース)',
      msgs: [mk('user', 'X'.repeat(10 * 1024 * 1024))]
    },
    {
      name: '日本語のみ 10 万文字 (トークン密度が高い)',
      // estimateTokens は非 ASCII を 1/1.4 で数えるため、
      // 「1 トークン = 3 文字」の楽観換算だと予算を 2 倍超過する。
      msgs: [mk('user', '日'.repeat(100000))]
    },
    {
      name: 'pinned が巨大',
      msgs: [mk('user', 'P'.repeat(300000), { pinned: true }), mk('user', 'やって')]
    },
    {
      name: 'ツール呼び出しを含む',
      msgs: [
        mk('system', 'sys'),
        mk('assistant', '', { toolCalls: [{ id: 't1', name: 'read_file', arguments: '{"path":"a"}' }] }),
        mk('tool', 'R'.repeat(100000), { toolCallId: 't1', name: 'read_file' }),
        mk('user', 'つづけて')
      ]
    },
    { name: '空配列', msgs: [] },
    { name: '空文字だけ', msgs: [mk('user', '')] },
    {
      name: 'ツール引数が巨大 (content は空)',
      msgs: [
        mk('assistant', '', {
          toolCalls: [{ id: 't1', name: 'write_file', arguments: JSON.stringify({ body: 'B'.repeat(200000) }) }]
        }),
        mk('tool', 'ok', { toolCallId: 't1', name: 'write_file' })
      ]
    }
  ];

  // 予算も極端な値まで試す。256 はモジュール内の下限。
  for (const budget of [256, 300, 1000, 4000, 32000]) {
    for (const c of cases) {
      const res = shrinkToFit(c.msgs, { maxTokens: budget, attempt: 0 });
      assert.ok(
        res.tokens <= Math.max(256, budget),
        `${c.name} / 予算${budget}: 収まっていない (${res.tokens})`
      );
      // 返り値の実測とも一致していること (note の数字が嘘でないこと)
      assert.equal(totalTokens(res.messages), res.tokens, `${c.name}: tokens が実測と不一致`);
      // 何も返さない (= 送れない) ことがあってはいけない
      if (c.msgs.length > 0) {
        assert.ok(res.messages.length >= 1, `${c.name}: メッセージが空になった`);
      }
      // 例外を投げないこと、note が必ずあることは呼び出し側の前提
      assert.equal(typeof res.note, 'string');
    }
  }
});

test('overflowGuard: attempt を上げると必ず単調に小さくなる', () => {
  const { shrinkToFit } = loadModule('src/engine/overflowGuard.ts');
  const msgs = [
    { role: 'system', content: 'sys' },
    ...Array.from({ length: 40 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: `m${i} ` + 'あ'.repeat(2000)
    }))
  ];
  // 回を追うごとに強く削れないと、同じ結果で足踏みして停止と同じになる。
  let prev = Infinity;
  for (const attempt of [0, 1, 2, 3, 4, 5]) {
    const res = shrinkToFit(msgs, { maxTokens: 8000, attempt });
    assert.ok(res.tokens <= prev, `attempt=${attempt} で増えた (${prev} → ${res.tokens})`);
    prev = res.tokens;
  }
  // attempt が異常に大きくても (シフト演算の破綻を含め) 落ちない
  const wild = shrinkToFit(msgs, { maxTokens: 8000, attempt: 999 });
  assert.ok(wild.tokens <= 8000);
});

test('overflowGuard: 収まっている入力は変更しない', () => {
  const { shrinkToFit } = loadModule('src/engine/overflowGuard.ts');
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'みじかい' }
  ];
  const res = shrinkToFit(msgs, { maxTokens: 8000 });
  assert.equal(res.changed, false);
  assert.equal(res.messages, msgs, '不要な複製をしている');
  assert.equal(res.dropped, 0);
});

test('overflowGuard: 切り詰めても冒頭と末尾の両方が残る', () => {
  const { shrinkToFit } = loadModule('src/engine/overflowGuard.ts');
  // 「どこまで進んだか」は末尾にある。末尾を捨てると作業を続行できない。
  const body = 'HEAD_MARKER ' + 'x'.repeat(60000) + ' TAIL_MARKER';
  const res = shrinkToFit(
    [{ role: 'system', content: 'sys' }, { role: 'user', content: body }],
    { maxTokens: 2000 }
  );
  const joined = res.messages.map((m) => m.content).join('\n');
  assert.ok(joined.includes('HEAD_MARKER'), '冒頭が失われた');
  assert.ok(joined.includes('TAIL_MARKER'), '末尾が失われた');
  assert.ok(joined.includes('(中略)'), '省略の印がない');
});

test('overflowGuard: repairToolPairing が孤立を解消する', () => {
  const { repairToolPairing } = loadModule('src/engine/overflowGuard.ts');

  // (1) assistant を捨てて tool だけ残った状態 → tool を落とす。
  // 放置すると「縮めたのに別の 400 が出る」という新しい停止点になる。
  const orphanTool = repairToolPairing([
    { role: 'system', content: 's' },
    { role: 'tool', content: 'result', toolCallId: 'gone', name: 'read_file' },
    { role: 'user', content: 'つづけて' }
  ]);
  assert.ok(!orphanTool.some((m) => m.role === 'tool'), '孤立した tool が残っている');
  assert.equal(orphanTool.length, 2);

  // (2) tool_calls に応答が無い状態 → tool_calls を外す
  const unanswered = repairToolPairing([
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'a', name: 'read_file', arguments: '{}' }]
    },
    { role: 'user', content: 'つづけて' }
  ]);
  const asst = unanswered.find((m) => m.role === 'assistant');
  assert.ok(asst, 'assistant が消えた');
  assert.ok(!asst.toolCalls || asst.toolCalls.length === 0, '未応答の tool_calls が残っている');
  // content が空のままだと API が拒否するため、何かで埋まっていること
  assert.ok(asst.content.length > 0, 'content が空のまま');

  // (3) 正しく対になっているものは壊さない
  const ok = [
    { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'f', arguments: '{}' }] },
    { role: 'tool', content: 'r', toolCallId: 'a', name: 'f' }
  ];
  const kept = repairToolPairing(ok);
  assert.equal(kept.length, 2);
  assert.equal(kept[1].role, 'tool');
});

test('overflowGuard: 縮小後もツールの対応が保たれる', () => {
  const { shrinkToFit } = loadModule('src/engine/overflowGuard.ts');
  // 古い会話を捨てる段階で assistant/tool の対が割れると別の 400 になる。
  const msgs = [{ role: 'system', content: 'sys' }];
  for (let i = 0; i < 30; i++) {
    msgs.push({ role: 'user', content: `お願い${i} ` + 'あ'.repeat(800) });
    msgs.push({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: `c${i}`, name: 'read_file', arguments: `{"path":"f${i}"}` }]
    });
    msgs.push({ role: 'tool', content: 'R'.repeat(3000), toolCallId: `c${i}`, name: 'read_file' });
  }
  const res = shrinkToFit(msgs, { maxTokens: 4000 });

  const ids = new Set();
  for (const m of res.messages) {
    if (m.role === 'assistant' && m.toolCalls) {
      for (const c of m.toolCalls) ids.add(c.id);
    }
  }
  for (const m of res.messages) {
    if (m.role === 'tool') {
      assert.ok(ids.has(m.toolCallId), `孤立した tool が残った: ${m.toolCallId}`);
    }
  }
});

test('overflowGuard: recoveryMessage は overflow のとき何も足さない', () => {
  const { recoveryMessage } = loadModule('src/engine/overflowGuard.ts');

  // **これが停止バグの本質。** 原因が「入力が大きすぎる」ことなのに
  // 復帰メッセージを足すと、原因が悪化して永久に前進しなくなる。
  assert.equal(recoveryMessage('overflow', 'context length exceeded'), undefined);

  // 一時的な失敗なら足してよい (状態が変わるので再試行に意味がある)
  const t = recoveryMessage('transient', 'ECONNREFUSED');
  assert.ok(t && t.role === 'user' && t.content.includes('[自動復帰]'));

  // 原因文が巨大でも、復帰メッセージ自体が新たな肥大化源になってはいけない
  const huge = recoveryMessage('unknown', 'E'.repeat(100000));
  assert.ok(huge.content.length < 1000, `復帰メッセージが大きすぎる: ${huge.content.length}`);
});

test('overflowGuard: ProgressGuard が足踏みを検出する', () => {
  const { ProgressGuard } = loadModule('src/engine/overflowGuard.ts');
  const g = new ProgressGuard(2, 3);
  const same = [{ role: 'user', content: 'おなじ' }];

  assert.equal(g.stalled(same), false); // 初回は判定しない
  assert.equal(g.stalled(same), false); // 1 回目の一致
  assert.equal(g.stalled(same), true, '足踏みを検出できていない');

  // 状態が変われば前進とみなす
  assert.equal(g.stalled([...same, { role: 'user', content: 'ちがう' }]), false);

  // 縮小回数には上限がある (無制限だと縮小自体が無限ループになる)
  assert.equal(g.nextShrinkAttempt(), 0);
  assert.equal(g.nextShrinkAttempt(), 1);
  assert.equal(g.nextShrinkAttempt(), 2);
  assert.equal(g.canShrink(), false);

  // reset で最小構成へ戻したあとは再度縮小できる
  g.reset();
  assert.ok(g.canShrink());
});

test('【回帰】入力過大による無限ループが終息する', () => {
  const {
    classifyFailure,
    recoveryMessage,
    shrinkToFit,
    totalTokens,
    ProgressGuard
  } = loadModule('src/engine/overflowGuard.ts');

  /*
   * 修正前に実在した無限ループを再現する:
   *   1. 履歴が窓を超える → サーバーが HTTP 400 を返す
   *   2. 同じ messages でリトライ → 3 回とも同じ 400
   *   3. catch して履歴に [自動復帰] を **追加** して continue
   *   4. 履歴がさらに増える → また 400 → 永久に前進しない
   *
   * このテストは、修正後のロジックが有限回で必ず「送信可能」に
   * 到達することを確認する。到達しなければ作業は停止する。
   */
  const WINDOW = 4000;

  // 窓を大幅に超える履歴を作る
  let history = [
    { role: 'system', content: 'あなたは開発者です。' + 'S'.repeat(20000) },
    ...Array.from({ length: 50 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: `作業ログ${i}: ` + 'あ'.repeat(1500)
    }))
  ];
  assert.ok(totalTokens(history) > WINDOW * 5, '前提: 履歴は窓を大幅に超えている');

  const guard = new ProgressGuard();
  let iterations = 0;
  let succeeded = false;
  const sizes = [];

  // 疑似サーバー: 窓を超えていたら llama.cpp と同じ文言で 400 を返す
  const call = (msgs) => {
    if (totalTokens(msgs) > WINDOW) {
      throw new Error('HTTP 400: the request exceeds the available context size');
    }
    return 'ok';
  };

  // エージェント側のループ (修正後の方針)
  while (iterations++ < 100) {
    sizes.push(totalTokens(history));
    try {
      call(history);
      succeeded = true;
      break;
    } catch (err) {
      const kind = classifyFailure(err);
      const recovery = recoveryMessage(kind, err.message);
      if (recovery) {
        history.push(recovery);
      }
      const noProgress = guard.stalled(history);
      if ((!recovery || noProgress) && guard.canShrink()) {
        history = shrinkToFit(history, {
          maxTokens: Math.floor(WINDOW * 0.7),
          attempt: guard.nextShrinkAttempt()
        }).messages;
      } else if (!recovery && !guard.canShrink()) {
        history = [history.find((m) => m.role === 'system') ?? { role: 'user', content: 'やり直す' }];
        guard.reset();
      }
    }
  }

  assert.ok(succeeded, `100 回以内に送信可能へ到達しなかった (推移: ${sizes.join(' → ')})`);
  // 実際には 1〜2 回で収まるべき。無駄な往復は速度の劣化になる。
  assert.ok(iterations <= 5, `収束が遅すぎる: ${iterations} 回 (推移: ${sizes.join(' → ')})`);
  // 修正前の症状 = 「一度も減らない」ことの否定
  assert.ok(sizes[sizes.length - 1] < sizes[0], `履歴が一度も減っていない: ${sizes.join(' → ')}`);
});

test('【回帰】overflow に復帰メッセージを足すと必ず悪化する', () => {
  const { recoveryMessage, totalTokens } = loadModule('src/engine/overflowGuard.ts');

  // 「足す」対処が原理的に間違っていることを数値で示す。
  // recoveryMessage が overflow で undefined を返すのはこのため。
  const history = [{ role: 'user', content: 'あ'.repeat(10000) }];
  const before = totalTokens(history);

  const wrong = [
    ...history,
    { role: 'user', content: '[自動復帰] 直前の推論が中断されました。同じ作業を続行してください。' }
  ];
  assert.ok(totalTokens(wrong) > before, '足すと必ず大きくなる (= 原因が悪化する)');

  // 正しい実装は足さない
  assert.equal(recoveryMessage('overflow', 'exceeds the context size'), undefined);
});

test('overflowGuard: 日本語だけの履歴でも予算を超えない (換算誤差の回帰)', () => {
  const { shrinkToFit, totalTokens } = loadModule('src/engine/overflowGuard.ts');
  const { estimateTokens } = loadModule('src/core/util.ts');

  // estimateTokens は非 ASCII を 1/1.4 で数える。
  // 「1 トークン = 3 文字」の楽観換算を使うと、日本語では
  // 予算の 2 倍以上を返してしまい「縮めたのに収まらない」ことになる。
  assert.ok(estimateTokens('日'.repeat(1400)) >= 1000, '前提: 日本語はトークン密度が高い');

  for (const budget of [256, 512, 2000, 10000]) {
    const res = shrinkToFit([{ role: 'user', content: '日本語のログ。'.repeat(50000) }], {
      maxTokens: budget
    });
    assert.ok(res.tokens <= budget, `予算${budget} を超えた: ${res.tokens}`);
    assert.equal(totalTokens(res.messages), res.tokens);
  }
});

test('overflowGuard: maxMessageChars を超えるメッセージが残らない', () => {
  const { shrinkToFit } = loadModule('src/engine/overflowGuard.ts');
  const cap = 500;
  const res = shrinkToFit(
    [
      { role: 'system', content: 'S'.repeat(50000) },
      { role: 'user', content: 'U'.repeat(50000) }
    ],
    { maxTokens: 100000, maxMessageChars: cap }
  );
  for (const m of res.messages) {
    assert.ok(m.content.length <= cap, `文字数上限を超えた: ${m.content.length}`);
  }
});
test('【回帰】縮小しても直らないとき予算を下げて必ず収束する', () => {
  const { shrinkToFit, totalTokens } = loadModule('src/engine/overflowGuard.ts');

  /*
   * サーバーが「実際の窓は申告より小さい」場合を模す。
   * 設定上の窓は 8000 だが、本当は 900 しか入らない、という状況。
   * 予算を固定して縮めると「縮めたのに収まらない」を繰り返し、
   * 前進しないまま試行回数を使い切って停止する。
   * streamOnce と同じく予算を段階的に半減させれば必ず収束する。
   */
  const TRUE_WINDOW = 900;
  const CONFIGURED = 8000;

  let working = [
    { role: 'system', content: 'あなたは開発者です。' },
    ...Array.from({ length: 30 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: `ログ${i} ` + 'あ'.repeat(1000)
    }))
  ];

  let shrinks = 0;
  let ok = false;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (totalTokens(working) <= TRUE_WINDOW) {
      ok = true;
      break;
    }
    const budget = Math.max(256, Math.floor(CONFIGURED / 2 ** Math.max(0, shrinks - 1)));
    working = shrinkToFit(working, { maxTokens: budget, attempt: shrinks++ }).messages;
  }

  assert.ok(ok, `8 回以内に真の窓へ収まらなかった (${totalTokens(working)} トークン)`);
  assert.ok(working.length >= 1, 'メッセージが空になった');
});

test('overflowGuard: maxMessageChars 未指定なら文字数では削らない', () => {
  const { shrinkToFit } = loadModule('src/engine/overflowGuard.ts');

  // prefit は maxMessageChars を渡さない。
  // あの設定は「自動要約 1 通」の上限 (既定 4096) であり、
  // 普通のツール結果 (最大 24000 文字) に先回りで適用すると
  // 失敗していないのに毎回品質を落とすことになる。
  const msgs = [
    { role: 'system', content: 'sys' },
    { role: 'tool', content: 'R'.repeat(20000), toolCallId: 'a', name: 'read_file' }
  ];
  // トークン予算に余裕がある → 何も変えない
  const res = shrinkToFit(msgs, { maxTokens: 100000 });
  assert.equal(res.changed, false, 'トークンに余裕があるのに削っている');

  // 明示的に渡したときだけ効く (失敗が実際に起きたあとの復帰経路)
  const capped = shrinkToFit(msgs, { maxTokens: 100000, maxMessageChars: 4096 });
  assert.equal(capped.changed, true);
  for (const m of capped.messages) {
    assert.ok(m.content.length <= 4096);
  }
});

test('【回帰】復帰の反復が作業の反復を食い潰さない', () => {
  /*
   * 修正前の問題: 失敗による再試行が maxIterations を消費するため、
   * 復帰に手間取っただけで作業枠を使い切り、
   * 一度もツールを実行せずに「反復上限」で終わってしまう。
   *
   * 修正後は復帰回に iter-- するので、作業枠は保たれる。
   * ただし復帰自体も無制限にはできない (それは別の無限ループになる)。
   */
  const maxIterations = 12;
  const maxRecoveries = Math.max(8, maxIterations);

  let iterationsUsedForWork = 0;
  let recoveries = 0;
  let totalLoops = 0;

  // 最初の 10 回は失敗し、その後は成功する疑似シナリオ
  let failuresLeft = 10;

  for (let iter = 0; iter < maxIterations; iter++) {
    assert.ok(totalLoops++ < 1000, '無限ループになっている');
    if (failuresLeft-- > 0) {
      if (recoveries++ < maxRecoveries) {
        iter--; // 復帰回はカウントしない
      }
      continue;
    }
    iterationsUsedForWork++;
  }

  // 10 回失敗しても、作業枠 12 回はまるごと残っている
  assert.equal(iterationsUsedForWork, maxIterations, '復帰が作業枠を食い潰した');

  // 復帰が延々続く場合は、必ず有限回で打ち切られる
  let loops = 0;
  let rec = 0;
  for (let iter = 0; iter < maxIterations; iter++) {
    assert.ok(loops++ < 1000, '復帰が無限ループになっている');
    if (rec++ < maxRecoveries) {
      iter--;
    }
  }
  assert.ok(loops <= maxRecoveries + maxIterations + 1, `打ち切りが緩すぎる: ${loops}`);
});

test('overflowGuard: 分類器はどんな値でも例外を投げない', () => {
  const { classifyFailure, recoveryMessage, shrinkToFit } = loadModule(
    'src/engine/overflowGuard.ts'
  );

  // 復帰処理自体が例外を投げると、それが新しい停止点になる。
  const weird = [
    null,
    undefined,
    0,
    NaN,
    '',
    [],
    {},
    Symbol('x'),
    new Error(''),
    { message: null },
    { toString() { throw new Error('壊れた toString'); } }
  ];
  for (const w of weird) {
    assert.doesNotThrow(() => classifyFailure(w), `classifyFailure が投げた: ${String(w?.constructor?.name)}`);
  }

  // recoveryMessage / shrinkToFit も同様
  assert.doesNotThrow(() => recoveryMessage('unknown', ''));
  assert.doesNotThrow(() => shrinkToFit([], { maxTokens: 0 }));
  assert.doesNotThrow(() => shrinkToFit([], { maxTokens: -100 }));
  assert.doesNotThrow(() =>
    shrinkToFit([{ role: 'user', content: 'x' }], { maxTokens: NaN })
  );
});
/* ==========================================================================
 * RAM 常駐量 — 「代償ゼロで減らせる分」と「保存則が禁じる分」
 *
 * 依頼は「速度も性能も一切落とさずに RAM を 1/100」だった。
 * 密な Transformer は 1 トークン生成するのに全部の重みを 1 回ずつ使うため
 *
 *     R + B * t >= W        (R = 常駐バイト, B = 帯域, t = 時間, W = 重み総量)
 *
 * が成立する。速度を落とさない (t を増やさない) なら R >= W が必要で、
 * 1/100 は達成できない。ここでは
 *   (a) その不可能性が数字として出ること
 *   (b) 代償ゼロで本当に減る分が実際に減ること
 *   (c) 代償のある手段が既定で勝手に有効にならないこと
 * を固定する。(c) が今回の依頼の本質なので特に厚く検証する。
 * ========================================================================== */

const RESIDENCY_CAPS_MODERN = {
  loadMode: true,
  mmap: true,
  cacheType: true,
  specType: true,
  cacheReuse: true,
  flashAttn: true,
  flashAttnValue: true,
  ubatch: true
};
const RESIDENCY_BASE_OPTS = {
  bin: 'llama-server',
  modelPath: '/m.gguf',
  port: 8977,
  contextSize: 262144,
  gpuLayers: -1,
  parallel: 4
};

test('residency: 見落とされていた項 — スコア行列は重み総量より大きい', () => {
  const {
    QWEN38_27B_RESIDENCY: M,
    attentionScratchBytes,
    totalWeightBytes
  } = loadModule('src/runtime/residencyPlan.ts');

  // scratch = qHeads x ubatch x n_kv x 4 バイト
  // 前回の memoryPlan.ts はこの項をまったく計上していなかった。
  assert.equal(attentionScratchBytes(M, 262144, 512, false), 64 * 512 * 262144 * 4);

  // 文脈 262,144 / 既定 ubatch では 32 GiB に達し、
  // モデルの重み総量 26.72 GiB を**上回る**。
  // つまり「重みを圧縮する」議論は的を外していた。
  const scratch = attentionScratchBytes(M, 262144, 512, false);
  assert.equal(scratch, 32 * 1024 ** 3);
  assert.ok(
    scratch > totalWeightBytes(M),
    `scratch (${scratch}) が重み総量 (${totalWeightBytes(M)}) 以下になっている: ` +
      'この不等式が今回の発見の根拠なので、崩れたら結論を見直す必要がある'
  );

  // ubatch に線形
  assert.equal(
    attentionScratchBytes(M, 262144, 512, false),
    attentionScratchBytes(M, 262144, 32, false) * 16
  );
  // 文脈長に線形
  assert.equal(
    attentionScratchBytes(M, 262144, 512, false),
    attentionScratchBytes(M, 32768, 512, false) * 8
  );

  // タイル化すると文脈長に依存しなくなる (ここが代償ゼロの節約の源)
  const tiled = attentionScratchBytes(M, 262144, 512, true);
  assert.equal(tiled, attentionScratchBytes(M, 8192, 512, true));
  assert.ok(tiled < 64 * 1024 ** 2, `タイル化後が大きすぎる: ${tiled}`);
});

test('residency: 保存則により「代償ゼロで 100 倍」は不可能と判定される', () => {
  const { QWEN38_27B_RESIDENCY: M, judgeZeroTradeoff, totalWeightBytes } = loadModule(
    'src/runtime/residencyPlan.ts'
  );

  const v = judgeZeroTradeoff(M, 262144, 100);
  assert.equal(v.feasibleFree, false, '不可能なものを可能と判定している');
  // 速度を落とさないなら重みは全部常駐が必要 = 最小でも W を含む
  assert.ok(
    v.minBytesAtFullSpeed >= totalWeightBytes(M),
    '全速度時の下限が重み総量を下回っている (保存則違反)'
  );
  // 100 倍を強行した場合の減速が「1 倍 (無料)」になっていないこと
  assert.ok(v.forcedSlowdown > 10, `減速が過小評価されている: ${v.forcedSlowdown}`);
  // 理由に保存則が明示されていること (数字だけ出して根拠を隠さない)
  assert.match(v.reason, /保存則/);

  // 代償ゼロで到達できる倍率の内側なら feasible になる
  assert.equal(judgeZeroTradeoff(M, 262144, 1.2).feasibleFree, true);

  // 単調性: 要求が厳しくなるほど feasible が緩むことは無い
  let prev = true;
  for (const t of [1, 1.2, 1.36, 2, 5, 10, 50, 100]) {
    const f = judgeZeroTradeoff(M, 262144, t).feasibleFree;
    assert.ok(!(f && !prev), `要求 ${t} 倍で feasible が復活している (単調でない)`);
    prev = f;
  }
});

test('residency: 代償ゼロの節約は文脈が長いほど絶対量が大きい', () => {
  const { QWEN38_27B_RESIDENCY: M, zeroCostPlan } = loadModule('src/runtime/residencyPlan.ts');

  let lastSaved = -1;
  for (const ctx of [8192, 32768, 131072, 262144]) {
    const z = zeroCostPlan(M, ctx);
    assert.ok(z.optimizedBytes < z.baselineBytes, `ctx ${ctx} で削減できていない`);
    assert.ok(z.reduction > 1, `ctx ${ctx} で倍率が 1 以下`);
    // 絶対量は文脈長に対して単調増加 (scratch が文脈長に比例するため)
    assert.ok(z.savedBytes > lastSaved, `ctx ${ctx} で節約量が減っている`);
    lastSaved = z.savedBytes;
    // 内訳の合計が全体の節約を説明できていること (数字の辻褄)
    const sum = z.items.reduce((a, i) => a + i.savedBytes, 0);
    assert.ok(
      Math.abs(sum - z.savedBytes) < 1024 ** 2,
      `ctx ${ctx}: 内訳の合計 ${sum} と総節約 ${z.savedBytes} が一致しない`
    );
  }

  // 既定文脈 (262,144) では 30 GiB 超が浮く。
  // 倍率は 1.36 倍と小さいが、「起動できない」→「起動できる」を分けるのは絶対量。
  const z = zeroCostPlan(M, 262144);
  assert.ok(z.savedBytes > 30 * 1024 ** 3, `既定文脈での節約が小さすぎる: ${z.savedBytes}`);
  // 誇張の防止: 代償ゼロで 2 倍を超えたと主張していないこと
  assert.ok(z.reduction < 2, `代償ゼロで ${z.reduction} 倍は保存則に反する`);
});

test('residency: 削減倍率には上限があり 1000 倍は拒否される', () => {
  const { QWEN38_27B_RESIDENCY: M, memoryCeiling, IRREDUCIBLE_FLOOR_BYTES } = loadModule(
    'src/runtime/residencyPlan.ts'
  );

  // 床が 0 だと倍率が無限になり、どんな嘘の数字も「達成」できてしまう。
  assert.ok(IRREDUCIBLE_FLOOR_BYTES > 0, '減らせない床が 0 になっている (嘘の温床)');

  const c1000 = memoryCeiling(M, 8192, 1000);
  assert.equal(c1000.feasible, false, '上限を超える要求を可能と判定している');
  assert.match(c1000.reason, /Amdahl/);
  assert.ok(Number.isFinite(c1000.maxReduction), '上限が有限でない');

  // 100 倍は上限の内側 (速度を犠牲にすれば到達可能)
  assert.equal(memoryCeiling(M, 8192, 100).feasible, true);
});

test('residency: 目標探索は非可逆な手段に手を出さない', () => {
  const { QWEN38_27B_RESIDENCY: M, findBitExactPoint } = loadModule(
    'src/runtime/residencyPlan.ts'
  );

  // 「100 倍にしろ」と言われても KV 量子化のような非可逆手段で
  // 数字を作ってはいけない。品質を落とすのは別の意思決定である。
  for (const ctx of [4096, 8192, 32768, 262144]) {
    const p = findBitExactPoint(M, ctx, 100);
    assert.notEqual(
      p.breakdown.exactness,
      'lossy',
      `ctx ${ctx}: 目標達成のために非可逆な手段を使っている`
    );
    assert.ok(p.breakdown.kvBytes >= 0 && p.breakdown.peakBytes > 0);
  }
});

test('buildLlamaArgs: 代償ゼロの RAM 削減は既定で有効になる', () => {
  const { buildLlamaArgs } = loadModule('src/runtime/llamacpp.ts');

  // アテンションのタイル化は速度も品質も落とさないので、
  // 既定 (auto) で有効になっていなければ 32 GiB を無駄に確保し続ける。
  const dflt = buildLlamaArgs(RESIDENCY_BASE_OPTS, RESIDENCY_CAPS_MODERN);
  assert.ok(dflt.includes('--flash-attn'), '既定でタイル化が有効になっていない');
  assert.equal(dflt[dflt.indexOf('--flash-attn') + 1], 'auto');

  // 明示的な on
  const on = buildLlamaArgs(
    { ...RESIDENCY_BASE_OPTS, flashAttention: 'on' },
    RESIDENCY_CAPS_MODERN
  );
  assert.equal(on[on.indexOf('--flash-attn') + 1], 'on');

  // bit 単位の再現性が要る利用者は off にできる (逃げ道を必ず残す)
  const off = buildLlamaArgs(
    { ...RESIDENCY_BASE_OPTS, flashAttention: 'off' },
    RESIDENCY_CAPS_MODERN
  );
  assert.ok(!off.includes('--flash-attn'), 'off を選んでもタイル化が渡っている');
});

test('buildLlamaArgs: 代償のある RAM 削減は既定で勝手に有効にしない', () => {
  const { buildLlamaArgs } = loadModule('src/runtime/llamacpp.ts');

  // ubatch を下げれば RAM は確実に減るが、前置き計算が遅くなる。
  // 依頼は「トレードオフ一切なし」なので、既定で下げてはいけない。
  const dflt = buildLlamaArgs(RESIDENCY_BASE_OPTS, RESIDENCY_CAPS_MODERN);
  assert.ok(!dflt.includes('-ub'), '既定で物理バッチ長を下げている (前置きが遅くなる)');
  assert.ok(!dflt.includes('--ubatch-size'));

  // 同様に、KV 量子化 (非可逆) も既定では渡らない
  assert.ok(!dflt.some((a) => a.startsWith('--cache-type')), '既定で KV を量子化している');
  // 低 RAM モード (層ストリーミング = 大幅減速) も既定では入らない
  assert.ok(!dflt.includes('--load-mode') && !dflt.includes('--mmap'));

  // 明示指定されたときだけ渡る
  const ub = buildLlamaArgs({ ...RESIDENCY_BASE_OPTS, ubatch: 32 }, RESIDENCY_CAPS_MODERN);
  assert.equal(ub[ub.indexOf('-ub') + 1], '32');
  // 論理バッチ長は物理バッチ長を下回れないので同時に渡す
  assert.ok(ub.includes('-b'), '-ub だけ渡して -b を放置している');
  assert.ok(Number(ub[ub.indexOf('-b') + 1]) >= 32);

  // 0 は「既定に任せる」なので渡さない
  assert.ok(!buildLlamaArgs({ ...RESIDENCY_BASE_OPTS, ubatch: 0 }, RESIDENCY_CAPS_MODERN).includes('-ub'));
  // 異常値は丸める (llama.cpp に無効値を渡さない)
  const huge = buildLlamaArgs({ ...RESIDENCY_BASE_OPTS, ubatch: 99999 }, RESIDENCY_CAPS_MODERN);
  assert.equal(huge[huge.indexOf('-ub') + 1], '4096');
  const neg = buildLlamaArgs({ ...RESIDENCY_BASE_OPTS, ubatch: -5 }, RESIDENCY_CAPS_MODERN);
  assert.ok(!neg.includes('-ub'), '負値を渡している');
});

test('buildLlamaArgs: 未対応ビルドには新フラグを渡さない (起動失敗を防ぐ)', () => {
  const { buildLlamaArgs } = loadModule('src/runtime/llamacpp.ts');

  // 32 GiB の節約を逃すのは痛いが、知らないフラグで起動できなくなるほうが害が大きい。
  const noSupport = {
    ...RESIDENCY_CAPS_MODERN,
    flashAttn: false,
    flashAttnValue: false,
    ubatch: false
  };
  const args = buildLlamaArgs(
    { ...RESIDENCY_BASE_OPTS, flashAttention: 'on', ubatch: 32 },
    noSupport
  );
  assert.ok(!args.includes('--flash-attn'), '未対応ビルドに --flash-attn を渡している');
  assert.ok(!args.includes('-ub'), '未対応ビルドに -ub を渡している');

  // 旧形式 (--flash-attn が値を取らない真偽フラグ) の扱い
  const oldStyle = { ...RESIDENCY_CAPS_MODERN, flashAttnValue: false };
  // auto = 「使えるなら使う」を「強制 on」に読み替えるのは危険なので渡さない
  const auto = buildLlamaArgs(
    { ...RESIDENCY_BASE_OPTS, flashAttention: 'auto' },
    oldStyle
  );
  assert.ok(!auto.includes('--flash-attn'), '旧形式に auto の意図を勝手に on と解釈している');
  // 明示的な on なら真偽フラグとして渡す (値は付けない)
  const oldOn = buildLlamaArgs({ ...RESIDENCY_BASE_OPTS, flashAttention: 'on' }, oldStyle);
  assert.ok(oldOn.includes('--flash-attn'));
  const after = oldOn[oldOn.indexOf('--flash-attn') + 1];
  assert.ok(
    after === undefined || after.startsWith('-'),
    `旧形式に値を渡している (引数解析が壊れる): ${after}`
  );
});

test('config: 代償ゼロの設定は既定で有効、代償のある設定は既定で無効', () => {
  const { getSettings } = loadModule('src/core/config.ts');
  const cfg = require('vscode').workspace.getConfiguration('qwen38max');

  // タイル化は代償ゼロなので既定で有効
  assert.equal(getSettings().runtime.flashAttention, 'auto');
  // 物理バッチ長は代償があるので既定は「触らない」
  assert.equal(getSettings().runtime.ubatch, 0);

  cfg.update('runtime.flashAttention', 'off');
  assert.equal(getSettings().runtime.flashAttention, 'off');

  // 異常値は既定に落とす (llama.cpp に壊れた値を渡さない)
  cfg.update('runtime.ubatch', -1);
  assert.equal(getSettings().runtime.ubatch, 0);
  cfg.update('runtime.ubatch', 999999);
  assert.equal(getSettings().runtime.ubatch, 4096);
  cfg.update('runtime.ubatch', NaN);
  assert.equal(getSettings().runtime.ubatch, 0);

  // 他のテストに影響させないため既定へ戻す
  cfg.update('runtime.flashAttention', 'auto');
  cfg.update('runtime.ubatch', 0);
});

test('residency: 報告書は「できないこと」を先に書く', () => {
  const { QWEN38_27B_RESIDENCY: M, residencyPlanReport } = loadModule(
    'src/runtime/residencyPlan.ts'
  );

  const body = residencyPlanReport({
    model: M,
    totalRamBytes: 32 * 1024 ** 3,
    freeRamBytes: 20 * 1024 ** 3,
    configuredContext: 262144,
    targetReduction: 100
  });

  // 達成できないことが結論として書かれている
  assert.match(body, /達成できません/);
  // その理由 (保存則) が示されている
  assert.match(body, /保存則/);
  // 代償ゼロで得られる分も示されている
  assert.match(body, /32\.\d+ GiB/);

  // 順序が重要: 「できない」が「できる」より前に来ていること。
  // 後ろに埋めると達成したように読めてしまう。
  const iCannot = body.indexOf('達成できません');
  const iPareto = body.indexOf('選べる運転点');
  assert.ok(iCannot >= 0, '不可能である旨が書かれていない');
  assert.ok(iPareto < 0 || iCannot < iPareto, '不可能である旨が選択肢より後に来ている');

  // 1000 倍のような不可能な要求でも例外を投げず、拒否理由を返す
  assert.doesNotThrow(() =>
    residencyPlanReport({
      model: M,
      totalRamBytes: 32 * 1024 ** 3,
      freeRamBytes: 20 * 1024 ** 3,
      configuredContext: 262144,
      targetReduction: 1000
    })
  );
  // 極端な入力でも落ちない
  for (const ctx of [1, 2048, 1048576]) {
    assert.doesNotThrow(
      () =>
        residencyPlanReport({
          model: M,
          totalRamBytes: 1,
          freeRamBytes: 0,
          configuredContext: ctx,
          targetReduction: 100
        }),
      `ctx ${ctx} で報告書生成が投げた`
    );
  }
});

/* ==========================================================================
 * 【回帰】出力上限に達しても作業が停止しないこと
 *
 * 実際に報告された症状:
 *   「出力上限に達したため自動的に続きを生成します (1〜4 回目)」が
 *   4 連続で表示されたあと、書き終わっていないのにターンが終了した。
 *
 * 原因は 2 つあった。
 *   1. QwenClient.complete() は自動継続の上限 (autoContinue.maxRounds) を
 *      使い切ると finishReason='length' のまま返るが、
 *      **その値を見ている呼び出し元が 1 つも無かった** (実質デッドフィールド)。
 *   2. chatService / agent は `toolCalls.length === 0` だけを見て
 *      break / return していたため、**出力が途中で切れていても完了扱い**にした。
 *
 * maxRounds は「1 回の complete() の予算」に過ぎず、作業の終わりではない。
 * ここでは「上限を超えても続きを書き切る」ことと
 * 「それでも暴走しない」ことの両方を固定する。
 * ========================================================================== */

/** ChatService を、HTTP を使わずに finish_reason を制御できる状態で組む */
function makeChatHarness({ truncateFor, maxRounds }) {
  const vsc = require('vscode');
  const cfg = vsc.workspace.getConfiguration('qwen38max');
  cfg.update('autoContinue.maxRounds', maxRounds);
  cfg.update('autoContinue.enabled', true);

  const { ChatService } = loadModule('src/chat/chatService.ts');
  const { QwenClient } = loadModule('src/engine/qwenClient.ts');

  const runtime = {
    ensureReady: async () => ({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', apiKey: '' })
  };
  const client = new QwenClient(runtime);
  let calls = 0;
  // doStream だけ差し替える。complete() のループ本体は実物を通す。
  client.doStream = async () => {
    calls++;
    if (calls > 3000) {
      throw new Error('暴走: doStream が 3000 回を超えた');
    }
    return {
      content: `part${calls} `,
      reasoning: '',
      toolCalls: [],
      finishReason: calls <= truncateFor ? 'length' : 'stop',
      continuations: 0
    };
  };

  const tools = { schemas: () => [], get: () => undefined, run: async () => ({ ok: true, output: '' }) };
  const compactor = {
    maybeCompact: async (messages) => ({ compacted: false, messages, record: undefined }),
    thresholdInfo: () => ({ windowLimit: 200000, threshold: 250000 }),
    countTokens: () => 10
  };
  return {
    svc: new ChatService(client, tools, compactor),
    callCount: () => calls,
    restore: () => {
      cfg.update('autoContinue.maxRounds', 64);
      cfg.update('autoContinue.enabled', true);
    }
  };
}

test('【回帰】チャット: 自動継続の上限を超えても書き切る (4 回で終了しない)', async () => {
  // 報告された症状の条件: client の上限は 4、しかし 10 回ぶん切れている。
  // 修正前は 5 回目で終了し、part6 以降が失われていた。
  const h = makeChatHarness({ truncateFor: 10, maxRounds: 4 });
  const notices = [];
  try {
    const out = await h.svc.send('長い作業をやって', {
      onContent() {},
      onNotice: (m) => notices.push(m),
      onError() {}
    });

    // 上限 4 を超えて継続し、最後まで書き切っていること
    assert.ok(out.includes('part1'), '最初の出力が失われている');
    assert.ok(
      out.includes('part11'),
      `上限 4 で打ち切られている (出力: ${out.slice(0, 200)})`
    );
    assert.ok(
      h.callCount() >= 11,
      `推論呼び出しが ${h.callCount()} 回しかない (上限で止まっている)`
    );
    // 利用者に継続を知らせていること (黙って続けない)
    assert.ok(
      notices.some((m) => m.includes('続き')),
      '継続したのに通知していない'
    );
  } finally {
    h.restore();
  }
});

test('【回帰】チャット: 永久に上限で切れても暴走しない', async () => {
  // 「停止しない」を「無限に回る」と実装してはいけない。
  // 有限回で必ず抜けることを固定する。
  const h = makeChatHarness({ truncateFor: Infinity, maxRounds: 2 });
  try {
    await assert.doesNotReject(
      h.svc.send('やって', { onContent() {}, onNotice() {}, onError() {} }),
      '暴走検知で例外になった'
    );
    assert.ok(h.callCount() < 3000, `暴走した: ${h.callCount()} 回`);
    // 打ち切りが早すぎても困る (すぐ諦めていないことの確認)
    assert.ok(h.callCount() > 4, `早すぎる打ち切り: ${h.callCount()} 回`);
  } finally {
    h.restore();
  }
});

test('【回帰】finishReason は呼び出し元が必ず見る値である', () => {
  // 原因 1 は「finishReason を誰も見ていなかった」ことだった。
  // 参照が消えると同じ停止バグが再発するので、参照の存在を固定する。
  const chat = fs.readFileSync(path.join(ROOT, 'src/chat/chatService.ts'), 'utf8');
  const agent = fs.readFileSync(path.join(ROOT, 'src/swarm/agent.ts'), 'utf8');

  for (const [name, src] of [['chatService', chat], ['agent', agent]]) {
    assert.match(
      src,
      /finishReason === 'length'/,
      `${name} が finishReason を見ていない (上限で黙って停止する)`
    );
  }

  // 「ツール呼び出しが無ければ即終了」の直後に上限チェックがあること。
  // 順序が逆だと break が先に効いてしまい、チェックが無意味になる。
  const idx = chat.indexOf('res.toolCalls.length === 0');
  const chk = chat.indexOf("res.finishReason === 'length'");
  assert.ok(idx >= 0 && chk > idx, 'chatService: 上限チェックが break より後にある');
});

/* ==========================================================================
 * 停止要因の全廃 — 「前進で回復する予算」
 *
 * 依頼は「停止する要因を全て潰し、無限に作業し続けるようにする」だった。
 * ただし「停止しない」を「無限に回る」と実装してはいけない。
 * 前進の判定にバグがあった場合、暴走が作業を破壊するためである。
 *
 * そこで停止条件を「回数」から「前進の不在」へ移した。
 *   - 検証可能な前進 (成功したツール実行) がある限り予算は回復する
 *     → 前進し続ける限り止まらない (事実上の無限)
 *   - 前進が完全に途絶えたときだけ有限回で抜ける
 *     → 暴走しない
 *
 * ここでは両側を固定する。片側だけを固定するとどちらかへ倒れる。
 * ========================================================================== */

test('前進予算: 前進が無ければ有限回で必ず尽きる', () => {
  const { ProgressBudget } = loadModule('src/core/progressBudget.ts');

  // 有限性の根拠: recordProgress を呼ばなければ left は単調減少し、
  // 回復経路が存在しない。よって高々 base 回で必ず false になる。
  const b = new ProgressBudget({ base: 10, refill: 5, cap: 20 });
  let n = 0;
  while (b.tryConsume()) {
    assert.ok(n++ < 1000, '無進捗なのに尽きない (暴走)');
  }
  assert.equal(n, 10, `base 通りに尽きていない: ${n}`);
  assert.equal(b.stopReason(), 'no_progress');
  // 黙って止まらないこと: 理由が人間に読める形で出ること
  assert.match(b.describe(), /前進/);
});

test('前進予算: 前進し続ける限り尽きない (固定上限の撤廃)', () => {
  const { ProgressBudget } = loadModule('src/core/progressBudget.ts');

  // 従来の `iter < 16` は、順調に前進していても 16 回目で止まった。
  // 前進予算では 1 万手の作業も完走できる。
  const b = new ProgressBudget({ base: 10, refill: 5, cap: 20, hardCap: 0 });
  let steps = 0;
  while (b.tryConsume()) {
    steps++;
    if (steps >= 10000) break;
    b.recordProgress(); // 毎回前進している
  }
  assert.equal(steps, 10000, `前進しているのに ${steps} 回で止まった`);
  assert.equal(b.stopReason(), 'ok', '前進中なのに停止理由が立っている');
});

test('前進予算: 前進が途絶えた「あと」に有限回で抜ける', () => {
  const { ProgressBudget } = loadModule('src/core/progressBudget.ts');

  // 現実的なシナリオ: 100 手前進したあと、完全に手詰まりになる。
  // 前進した実績があっても、前進が止まれば必ず抜けなければならない。
  const b = new ProgressBudget({ base: 10, refill: 5, cap: 20 });
  for (let i = 0; i < 100; i++) {
    assert.ok(b.tryConsume(), `前進中の ${i} 手目で尽きた`);
    b.recordProgress();
  }
  let after = 0;
  while (b.tryConsume()) {
    assert.ok(after++ < 1000, '前進が止まったのに尽きない (暴走)');
  }
  // cap で上限が抑えられているので、貯め込みは有限
  assert.ok(after <= 20, `貯め込みが多すぎる: ${after} (cap=20)`);
  assert.ok(after > 0, '前進の実績が予算に反映されていない');
});

test('前進予算: hardCap=0 で文字どおり無制限、既定では最後の砦が残る', () => {
  const { ProgressBudget, DEFAULT_PROGRESS_BUDGET } = loadModule('src/core/progressBudget.ts');

  const unlimited = new ProgressBudget({ base: 2, refill: 2, hardCap: 0 });
  assert.equal(unlimited.unlimited, true, '0 が無制限として扱われていない');

  // 既定は無制限ではない。前進判定にバグがあったときの砦が必要なため。
  assert.ok(DEFAULT_PROGRESS_BUDGET.hardCap > 0, '既定で砦が消えている');
  const capped = new ProgressBudget({ base: 100, refill: 100, cap: 100, hardCap: 7 });
  let n = 0;
  while (capped.tryConsume()) {
    n++;
    capped.recordProgress(); // 永久に前進していても砦で止まる
    assert.ok(n < 1000, 'hardCap が効いていない');
  }
  assert.equal(n, 7, `hardCap 通りに止まっていない: ${n}`);
  assert.equal(capped.stopReason(), 'hard_cap');
  assert.match(capped.describe(), /hardCapIterations/, '解除方法を案内していない');
});

test('前進予算: refund は「同じ 1 手の続き」を無料にするが無制限ではない', () => {
  const { ProgressBudget, Allowance } = loadModule('src/core/progressBudget.ts');

  // 出力上限による継続は前進ではないが後退でもない。
  // 消費させると「長い出力を書いただけで作業枠が尽きる」停止要因になる。
  // かわりに前進では回復しない専用予算で縛る。
  const b = new ProgressBudget({ base: 5, refill: 5, cap: 10 });
  const allow = new Allowance(50);
  let loops = 0;
  while (b.tryConsume()) {
    assert.ok(loops++ < 1000, '継続が無限ループになった');
    if (allow.take()) {
      b.refund(); // 継続なので消費を取り消す
    }
  }
  // 50 回の無料継続 + 5 回の素の予算 → 有限で必ず終わる
  assert.ok(loops <= 56, `打ち切りが緩すぎる: ${loops}`);
  assert.ok(loops >= 50, `無料継続が効いていない: ${loops}`);
  assert.equal(allow.exhausted, true);
});

test('前進予算: 壊れた設定値でも例外を投げず安全側に寄る', () => {
  const { ProgressBudget, Allowance } = loadModule('src/core/progressBudget.ts');

  // 予算の計算自体が例外を投げると、それが新しい停止点になる。
  const weird = [
    { base: 0 }, { base: -5 }, { base: NaN }, { base: Infinity },
    { refill: 0 }, { refill: -1 }, { cap: 1, base: 100 },
    { hardCap: NaN }, { hardCap: -1 }, {}
  ];
  for (const w of weird) {
    assert.doesNotThrow(() => {
      const b = new ProgressBudget(w);
      // 必ず 1 回以上は回せること (0 回しか回せないと即停止になる)
      assert.ok(b.tryConsume(), `設定 ${JSON.stringify(w)} で 1 回も回せない`);
      b.recordProgress(NaN);
      b.recordProgress(-3);
      b.refund();
      b.describe();
      b.stats();
    }, `設定 ${JSON.stringify(w)} で例外`);
  }
  assert.doesNotThrow(() => new Allowance(0).take());
  assert.doesNotThrow(() => new Allowance(-1).take());
  // limit<=0 は無制限扱い (exhausted にならない)
  assert.equal(new Allowance(0).exhausted, false);
});

test('【回帰】チャット: 200 手の作業が固定上限 16 回で止まらない', async () => {
  /*
   * 修正前: `for (let iter = 0; iter < maxIterations; iter++)` (既定 16)。
   * 順調にツールを使って前進していても 16 回目で黙って終了していた。
   * これが「停止する要因」の本体である。
   */
  const vsc = require('vscode');
  const cfg = vsc.workspace.getConfiguration('qwen38max');
  cfg.update('autoContinue.maxRounds', 4);

  const { ChatService } = loadModule('src/chat/chatService.ts');
  const { QwenClient } = loadModule('src/engine/qwenClient.ts');
  const runtime = {
    ensureReady: async () => ({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', apiKey: '' })
  };
  const client = new QwenClient(runtime);
  let calls = 0;
  const TOOL_STEPS = 200;
  client.doStream = async () => {
    calls++;
    if (calls > 50000) throw new Error('暴走');
    if (calls <= TOOL_STEPS) {
      return {
        content: '',
        reasoning: '',
        toolCalls: [{ id: `c${calls}`, name: 'write_file', arguments: '{}' }],
        finishReason: 'tool_calls',
        continuations: 0
      };
    }
    return { content: '完了しました', reasoning: '', toolCalls: [], finishReason: 'stop', continuations: 0 };
  };
  const tools = {
    schemas: () => [],
    execute: async () => ({ ok: true, content: 'written', summary: 'ok' })
  };
  const compactor = {
    maybeCompact: async (m) => ({ compacted: false, messages: m, record: undefined }),
    thresholdInfo: () => ({ windowLimit: 200000, threshold: 250000 }),
    countTokens: () => 10
  };

  try {
    const svc = new ChatService(client, tools, compactor);
    const out = await svc.send('200 手の作業をやって', {
      onContent() {}, onNotice() {}, onTool() {}, onToolResult() {}, onError() {}
    });
    assert.ok(calls > 16, `固定上限 16 で止まっている: ${calls} 回`);
    assert.ok(calls >= TOOL_STEPS + 1, `200 手を完走していない: ${calls} 回`);
    assert.ok(out.includes('完了'), '完了に到達していない');
  } finally {
    cfg.update('autoContinue.maxRounds', 64);
  }
});

test('【回帰】チャット: 前進が無い場合は理由を告げて有限回で抜ける', async () => {
  // 「止まらない」の代償として暴走してはいけない。
  // ツールが常に失敗する = 前進しないケースでは必ず抜け、
  // かつ**黙って終わらない**ことを固定する。
  const vsc = require('vscode');
  const cfg = vsc.workspace.getConfiguration('qwen38max');
  cfg.update('autoContinue.maxRounds', 4);

  const { ChatService } = loadModule('src/chat/chatService.ts');
  const { QwenClient } = loadModule('src/engine/qwenClient.ts');
  const runtime = {
    ensureReady: async () => ({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', apiKey: '' })
  };
  const client = new QwenClient(runtime);
  let calls = 0;
  client.doStream = async () => {
    calls++;
    if (calls > 50000) throw new Error('暴走');
    return {
      content: '',
      reasoning: '',
      toolCalls: [{ id: `c${calls}`, name: 'write_file', arguments: '{}' }],
      finishReason: 'tool_calls',
      continuations: 0
    };
  };
  // ok:false → 前進として数えない
  const tools = {
    schemas: () => [],
    execute: async () => ({ ok: false, content: 'NG', summary: 'ng' })
  };
  const compactor = {
    maybeCompact: async (m) => ({ compacted: false, messages: m, record: undefined }),
    thresholdInfo: () => ({ windowLimit: 200000, threshold: 250000 }),
    countTokens: () => 10
  };

  try {
    const svc = new ChatService(client, tools, compactor);
    const notices = [];
    await svc.send('絶対に失敗する作業', {
      onContent() {}, onTool() {}, onToolResult() {}, onError() {},
      onNotice: (m) => notices.push(m)
    });
    assert.ok(calls < 5000, `暴走した: ${calls} 回`);
    assert.ok(calls > 4, `早すぎる打ち切り: ${calls} 回`);
    // **黙って止まらないこと。** 以前は 1 行の通知すら無い経路があった。
    assert.ok(
      notices.some((m) => m.includes('前進') || m.includes('区切り')),
      `停止理由を告げていない (通知: ${JSON.stringify(notices.slice(-3))})`
    );
  } finally {
    cfg.update('autoContinue.maxRounds', 64);
  }
});

test('【回帰】チャット: 稼働中に届いた指示を捨てない (待ち行列)', async () => {
  /*
   * 修正前: `if (this.busy) throw new Error('前の応答を生成中です…')`。
   * 呼び出し元から見ると指示が消えるため、ユーザーには
   * 「送ったのに何も起きない」= 停止に見える。
   * 捨てずに繋ぐことで、指示は必ずいつか実行される。
   */
  const { ChatService } = loadModule('src/chat/chatService.ts');
  const { QwenClient } = loadModule('src/engine/qwenClient.ts');
  const runtime = {
    ensureReady: async () => ({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', apiKey: '' })
  };
  const client = new QwenClient(runtime);
  const seen = [];
  client.doStream = async (ep, messages) => {
    // 直近の user 発話を記録して、3 件すべてが処理されたことを確かめる
    const lastUser = [...messages].reverse().find((m) => m.role === 'user');
    seen.push(lastUser ? lastUser.content : '');
    await new Promise((r) => setTimeout(r, 5));
    return { content: 'ok', reasoning: '', toolCalls: [], finishReason: 'stop', continuations: 0 };
  };
  const tools = { schemas: () => [], execute: async () => ({ ok: true, content: '', summary: '' }) };
  const compactor = {
    maybeCompact: async (m) => ({ compacted: false, messages: m, record: undefined }),
    thresholdInfo: () => ({ windowLimit: 200000, threshold: 250000 }),
    countTokens: () => 10
  };
  const svc = new ChatService(client, tools, compactor);
  const cb = { onContent() {}, onNotice() {}, onError() {} };

  // 1 件目の生成中に 2 件目・3 件目を送る
  const results = await Promise.all([
    svc.send('指示A', cb),
    svc.send('指示B', cb),
    svc.send('指示C', cb)
  ]);

  assert.equal(results.length, 3);
  for (const r of results) {
    assert.equal(typeof r, 'string', '例外で捨てられた指示がある');
  }
  // 3 件すべてがモデルへ届いていること (捨てていれば A だけになる)
  for (const name of ['指示A', '指示B', '指示C']) {
    assert.ok(
      seen.some((s) => s.includes(name)),
      `${name} が実行されずに捨てられた (届いた: ${JSON.stringify(seen)})`
    );
  }
  assert.equal(svc.pendingCount(), 0, '待ち行列が残っている');
});

test('【回帰】未完成の作業が「完了」として黙って消えない', () => {
  /*
   * 修正前: agent.run() は反復上限で普通の文字列を返し、
   * swarmManager.executeTask() はその戻り値でタスクを done にしていた。
   * つまり**未完成の作業が完了扱いで消えていた**。
   * これは「停止しない」として最悪の形である。作業は止まるのに、
   * 止まったことさえ報告されない。
   */
  const { IncompleteWorkError, isIncompleteWork } = loadModule('src/swarm/agent.ts');

  const e = new IncompleteWorkError('予算切れ', 'ここまでの成果');
  assert.equal(isIncompleteWork(e), true);
  assert.equal(e.partial, 'ここまでの成果', '途中成果が引き継がれない');
  // 普通の失敗と区別できること (区別できないと引き継ぎに回せない)
  assert.equal(isIncompleteWork(new Error('普通の失敗')), false);
  assert.equal(isIncompleteWork(undefined), false);
  assert.equal(isIncompleteWork(null), false);
  assert.equal(isIncompleteWork('文字列'), false);

  // 呼び出し元が実際に引き継ぎ経路へ回していること
  const mgr = fs.readFileSync(path.join(ROOT, 'src/swarm/swarmManager.ts'), 'utf8');
  assert.match(mgr, /isIncompleteWork/, 'swarmManager が未完成を区別していない');
  assert.match(mgr, /appendProgress/, '途中成果を引き継いでいない');

  // agent 側が予算切れで throw していること (文字列を返すと完了と混ざる)
  const ag = fs.readFileSync(path.join(ROOT, 'src/swarm/agent.ts'), 'utf8');
  assert.match(ag, /throw new IncompleteWorkError/, 'agent が未完成を通知していない');
});

test('【回帰】タスクは途中成果を保持して引き継がれる', () => {
  const { TaskBoard } = loadModule('src/swarm/taskBoard.ts');
  const board = new TaskBoard();
  const t = board.create({ title: 'T', description: 'D' });

  // 未完成で差し戻されたとき、次の担当がゼロからやり直さないための土台。
  board.appendProgress(t.id, 'step1 完了');
  board.appendProgress(t.id, 'step2 完了');
  assert.match(board.get(t.id).progress, /step1 完了/);
  assert.match(board.get(t.id).progress, /step2 完了/);

  // 空文字は積まない (無意味な文脈で入力を膨らませない)
  const before = board.get(t.id).progress;
  board.appendProgress(t.id, '   ');
  assert.equal(board.get(t.id).progress, before);
  // 存在しない ID でも例外を投げない (復帰経路が停止点にならないこと)
  assert.doesNotThrow(() => board.appendProgress('nope', 'x'));

  // 無制限に積むと入力過大の原因になるので上限があること
  for (let i = 0; i < 500; i++) {
    board.appendProgress(t.id, `かなり長い途中成果テキスト ${i} `.repeat(10));
  }
  const grown = board.get(t.id).progress;
  assert.ok(grown.length <= 12000, `途中成果が無制限に膨らむ: ${grown.length} 文字`);
  // **直近**が残ること。先頭を残す実装 (truncate) では引き継ぎに使えない。
  // 「途中まで進んだ作業の続き」に必要なのは最新の状態である。
  assert.match(grown, /499/, '古い側を残していて直近の成果が消えている');
  assert.ok(!grown.includes('step1 完了'), '上限を超えたのに最古が残っている');

  // 引き継ぎがプロンプトに載ること (載らなければ引き継げない)
  const { taskInstruction } = loadModule('src/engine/prompts.ts');
  const withHandoff = taskInstruction('T', 'D', '', 'step1 完了');
  assert.match(withHandoff, /引き継ぎ/);
  assert.match(withHandoff, /step1 完了/);
  assert.match(withHandoff, /やり直さないでください/, 'やり直し防止を伝えていない');
  // 引き継ぎが無いときは余計な節を出さない
  assert.ok(!taskInstruction('T', 'D', '').includes('引き継ぎ'));
});

test('【回帰】進めないタスクは終了ではなく強制再投入で救われる', () => {
  const { TaskBoard } = loadModule('src/swarm/taskBoard.ts');

  // 修正前: idleTicks > 20 (≈12 秒) で、未完了タスクが残っていても
  // スウォーム全体を終了していた。しかもそこへ来るのは
  // isAllSettled() が false = **やることが残っている**ときだけである。
  const board = new TaskBoard();
  const a = board.create({ title: 'A', description: '' });
  const b = board.create({ title: 'B', description: '' });
  board.claim('agent-1');            // A が assigned のまま取り残される
  board.setState(b.id, 'pending');
  b.dependsOn = ['存在しない依存'];

  assert.equal(board.isAllSettled(), false, 'やることが残っていない前提が崩れた');
  const revived = board.reviveStuck();
  assert.ok(revived >= 1, '取り残されたタスクが救われない');
  for (const t of board.all()) {
    if (t.state !== 'done' && t.state !== 'failed' && t.state !== 'cancelled') {
      assert.equal(t.state, 'pending', `救済後も進めない状態: ${t.state}`);
      assert.equal(t.dependsOn.length, 0, '依存が切られていない');
    }
  }
  // 救済後は必ず払い出せること (払い出せなければ結局進まない)
  assert.ok(board.claim('agent-2'), '救済したのに払い出せない');

  // swarmManager が終了ではなく救済を呼んでいること
  const mgr = fs.readFileSync(path.join(ROOT, 'src/swarm/swarmManager.ts'), 'utf8');
  const idleIdx = mgr.indexOf('idleTicks > 20');
  const reviveIdx = mgr.indexOf('reviveStuck');
  assert.ok(idleIdx >= 0 && reviveIdx > idleIdx, '停滞時に救済を試していない');
});

test('【回帰】停止要因の一覧: 固定上限と指示破棄が残っていないこと', () => {
  // 個別の修正は退行しやすい。停止要因の「形」そのものを禁止する。
  const chat = fs.readFileSync(path.join(ROOT, 'src/chat/chatService.ts'), 'utf8');
  const agent = fs.readFileSync(path.join(ROOT, 'src/swarm/agent.ts'), 'utf8');
  const mgr = fs.readFileSync(path.join(ROOT, 'src/swarm/swarmManager.ts'), 'utf8');

  // (1) 固定回数でループを打ち切る形が復活していないこと
  for (const [name, src] of [['chatService', chat], ['agent', agent]]) {
    assert.ok(
      !/for \(let iter = 0; iter < maxIterations/.test(src),
      `${name}: 固定の反復上限が復活している (前進しても止まる)`
    );
    assert.match(src, /budget\.tryConsume\(\)/, `${name}: 前進予算を使っていない`);
    assert.match(src, /recordProgress/, `${name}: 前進を記録していない`);
  }

  // (2) 稼働中の指示を例外で捨てていないこと
  assert.ok(
    !/throw new Error\('前の応答を生成中です/.test(chat),
    'chatService: 稼働中の指示をまだ捨てている'
  );
  assert.match(chat, /this\.enqueue\(/, 'chatService: 待ち行列へ繋いでいない');
  assert.ok(
    !/throw new Error\('スウォームは既に稼働中です/.test(mgr),
    'swarmManager: 稼働中の目標をまだ捨てている'
  );
  assert.match(mgr, /injectTask\(/, 'swarmManager: 目標を追加タスクへ振り替えていない');

  // (3) 中断要求は残っていること。これは潰してはいけない停止点である。
  //     ユーザーが止められないのは「停止しない」ではなく暴走である。
  assert.match(agent, /signal\.aborted/, 'agent: 中断要求を見ていない');
  assert.match(chat, /signal\.aborted/, 'chatService: 中断要求を見ていない');
});

test('config: 停止しない設定は既定で有効かつ無制限化できる', () => {
  const vsc = require('vscode');
  const cfg = vsc.workspace.getConfiguration('qwen38max');
  const { getSettings } = loadModule('src/core/config.ts');

  const d = getSettings().neverStop;
  assert.ok(d.noProgressBudget >= 16, `無進捗許容が狭すぎる: ${d.noProgressBudget}`);
  assert.ok(d.progressRefill >= 1, '前進で回復しない');
  assert.equal(d.autoEscalate, true, '既定で自動継続が切れている');
  assert.ok(d.hardCapIterations > 0, '既定で最後の砦が無い');
  assert.ok(d.maxTaskAttempts >= 3, `タスク再試行が少なすぎる: ${d.maxTaskAttempts}`);

  // hardCap は 0 (無制限) を受け付けること。clamp で 1 に押し上げてはいけない。
  cfg.update('neverStop.hardCapIterations', 0);
  assert.equal(getSettings().neverStop.hardCapIterations, 0, '0 が無制限として通らない');
  // 壊れた値は既定へ寄せる (無制限へ倒すと砦が消える)
  cfg.update('neverStop.hardCapIterations', 'こわれた値');
  assert.ok(getSettings().neverStop.hardCapIterations > 0, '不正値で砦が消えた');
  cfg.update('neverStop.hardCapIterations', undefined);

  // 無制限を選べること (maxTaskAttempts=0)
  cfg.update('neverStop.maxTaskAttempts', 0);
  assert.equal(getSettings().neverStop.maxTaskAttempts, 0);
  cfg.update('neverStop.maxTaskAttempts', undefined);
});

test('前進予算: 前進が無いまま時間が過ぎたら回数が残っていても打ち切る', async () => {
  // **これは実際に起こした事故の再発防止である。**
  // 「有限回で終わる」は「有限時間で終わる」を意味しない。
  // 1 反復が遅い障害では、回数が残っていても体感は無限になる。
  const { ProgressBudget } = loadModule('src/core/progressBudget.ts');

  const b = new ProgressBudget({ base: 1000, stallMs: 120 });
  let loops = 0;
  while (b.tryConsume()) {
    loops++;
    // 1 反復 30ms の「遅い失敗」。回数 (1000) はまったく減り切らない。
    await new Promise((r) => setTimeout(r, 30));
    // 失敗からの復帰は回数を戻す。ここで時間まで戻ると事故が再発する。
    b.refund();
    if (loops > 500) break;
  }
  assert.equal(b.stopReason(), 'stalled_time', `時間で止まっていない: ${b.stopReason()}`);
  assert.ok(loops < 500, `refund で無限に回り続けた: ${loops} 回`);
  assert.match(b.describe(), /前進が無いまま/);
  // 理由を利用者に説明できること (黙って止まらない)
  assert.match(b.describe(), /応答していない可能性/);
});

test('前進予算: 前進し続ける限り時間では打ち切られない', async () => {
  // 時間の砦が「正常な長時間作業」を殺さないことの確認。
  // これが壊れると、重い作業が途中で切られるという逆の事故になる。
  const { ProgressBudget } = loadModule('src/core/progressBudget.ts');

  const b = new ProgressBudget({ base: 4, stallMs: 100 });
  let loops = 0;
  while (b.tryConsume()) {
    loops++;
    await new Promise((r) => setTimeout(r, 40));
    b.recordProgress(); // 前進があるので時計は戻る
    if (loops >= 20) break;
  }
  // 合計 800ms > stallMs 100ms でも、前進しているので切られない
  assert.equal(loops, 20, `前進中なのに時間で切られた: ${loops} 回 / ${b.stopReason()}`);
  assert.equal(b.stopReason(), 'ok');
});

test('前進予算: stallMs=0 で時間の砦を外せる', () => {
  const { ProgressBudget, DEFAULT_PROGRESS_BUDGET } = loadModule('src/core/progressBudget.ts');
  assert.ok(DEFAULT_PROGRESS_BUDGET.stallMs > 0, '既定で時間の砦が無い');

  const b = new ProgressBudget({ base: 3, stallMs: 0 });
  // 時間を進めても止まらない (回数だけで管理される)
  const t = Date.now();
  while (Date.now() - t < 30) { /* busy wait */ }
  assert.ok(b.tryConsume(), 'stallMs=0 なのに時間で止まった');
});

test('【回帰】推論の再試行は黙って待たず、1 回の呼び出しが短時間で返る', async () => {
  // 症状: サーバー停止中、UI が「考え中」のまま数十秒まったく動かない。
  // 原因: 再試行が無言 + backoff の総和が 36 秒。
  const { QwenClient } = loadModule('src/engine/qwenClient.ts');
  const runtime = {
    ensureReady: async () => ({ baseUrl: 'http://127.0.0.1:1/v1', model: 'm', apiKey: '' })
  };
  const c = new QwenClient(runtime);
  let attempts = 0;
  c.doStream = async () => {
    attempts++;
    throw new Error('connect ECONNREFUSED 127.0.0.1:8977');
  };
  const events = [];
  const t0 = Date.now();
  await assert.rejects(
    c.complete([{ role: 'user', content: 'hi' }], {}, (e) => events.push(e))
  );
  const ms = Date.now() - t0;

  // 1 回の complete() が長時間ブロックしないこと
  assert.ok(ms < 25000, `1 回の complete() が長すぎる: ${ms}ms`);
  // 再試行中に必ず状況を知らせていること (無言で待たない)
  const told = events.filter((e) => e.type === 'continue');
  assert.ok(told.length >= 1, `再試行を通知していない (${told.length} 件)`);
  assert.match(told[0].message, /再試行/);
  assert.ok(attempts >= 2, `再試行していない: ${attempts} 回`);

  // **しかし毎回出してもいけない。**
  // ここを試行ごとに出したため、今度は同じ行が延々と並ぶ
  // 「エラーが出続ける」症状になった。両方の極が不具合である。
  assert.equal(
    told.length,
    1,
    `再試行の通知が ${told.length} 件ある (${attempts} 回の試行ぶん並んでいる = 出続ける)`
  );
});

test('【回帰】同じ推論失敗を画面に何度も出さない (出続けない)', async () => {
  // 症状: 「推論サーバーへの接続に失敗しました」が延々と表示され続ける。
  // 原因: 復帰のたびに同じ通知を出していた。復帰は最大数百回起こりうる。
  const vsc = require('vscode');
  const cfg = vsc.workspace.getConfiguration('qwen38max');
  // 時間の砦で先に切られると復帰回数が稼げず、試験の意味が無くなる
  cfg.update('neverStop.stallSeconds', 0);
  cfg.update('neverStop.noProgressBudget', 30);

  const { ChatService } = loadModule('src/chat/chatService.ts');
  const tools = {
    schemas: () => [],
    get: () => undefined,
    execute: async () => ({ ok: true, content: '', summary: '' })
  };
  const compactor = {
    maybeCompact: async (messages) => ({ compacted: false, messages, record: undefined }),
    thresholdInfo: () => ({ windowLimit: 200000, threshold: 250000 }),
    countTokens: () => 10
  };
  let calls = 0;
  const client = {
    complete: async () => {
      calls++;
      throw new Error('connect ECONNREFUSED 127.0.0.1:1234');
    }
  };
  const svc = new ChatService(client, tools, compactor);
  const notices = [];
  try {
    await svc.send('やって', {
      onContent() {},
      onNotice: (m) => notices.push(m),
      onError() {}
    });
    // 何十回も復帰していること (諦めていない = 粘りは失われていない)
    assert.ok(calls >= 10, `復帰していない: ${calls} 回`);
    // それでも同じ失敗の通知は 1 回だけであること
    const failure = notices.filter((m) => m.includes('推論に失敗しました'));
    assert.equal(
      failure.length,
      1,
      `同じ失敗が ${failure.length} 回表示された (${calls} 回の復帰ぶん出続けている)`
    );
  } finally {
    cfg.update('neverStop.stallSeconds', undefined);
    cfg.update('neverStop.noProgressBudget', undefined);
  }
});

/* ------------------------------ LM Studio ------------------------------ */

test('LM Studio: ベース URL の書き方の揺れを吸収する', () => {
  const { normalizeBaseUrl, LMSTUDIO_DEFAULT_BASE } = loadModule('src/runtime/lmstudio.ts');

  // 利用者は `/v1` を付けたり付けなかったりする。どちらでも動くべき。
  // ここを厳しくすると「設定したのに繋がらない」事故になる。
  assert.equal(normalizeBaseUrl('http://127.0.0.1:1234'), 'http://127.0.0.1:1234/v1');
  assert.equal(normalizeBaseUrl('http://127.0.0.1:1234/v1'), 'http://127.0.0.1:1234/v1');
  assert.equal(normalizeBaseUrl('http://127.0.0.1:1234/v1/'), 'http://127.0.0.1:1234/v1');
  assert.equal(normalizeBaseUrl('  http://127.0.0.1:1234//  '), 'http://127.0.0.1:1234/v1');
  // スキーム省略も許す
  assert.equal(normalizeBaseUrl('127.0.0.1:1234'), 'http://127.0.0.1:1234/v1');
  // https は保つ (勝手に http へ落とさない)
  assert.equal(normalizeBaseUrl('https://box.local:1234'), 'https://box.local:1234/v1');
  // 空は空 (既定へ勝手に化けない。呼び出し元が候補を組むため)
  assert.equal(normalizeBaseUrl(''), '');
  assert.equal(normalizeBaseUrl('   '), '');
  assert.equal(normalizeBaseUrl(undefined), '');

  assert.equal(LMSTUDIO_DEFAULT_BASE, 'http://127.0.0.1:1234/v1');
});

test('LM Studio: モデル名を自動で選ぶ (転記ミスによる 404 を防ぐ)', () => {
  const { pickLmStudioModel } = loadModule('src/runtime/lmstudio.ts');

  // 明示指定は一覧に無くても尊重する (LM Studio は JIT ロードできる)
  assert.equal(pickLmStudioModel(['a', 'b'], 'まだロードしていないモデル'), 'まだロードしていないモデル');
  assert.equal(pickLmStudioModel([], '  指定  '), '指定');

  // 本拡張のプロンプトは Qwen 前提の調整が入っているので Qwen を優先する
  assert.equal(
    pickLmStudioModel(['llama-3.1-8b', 'qwen3-8b', 'mistral-7b']),
    'qwen3-8b'
  );

  // 埋め込み専用モデルを選ぶと「繋がったのに支離滅裂」になる。除外する。
  assert.equal(pickLmStudioModel(['text-embedding-nomic-v1.5', 'llama-3.1-8b']), 'llama-3.1-8b');
  assert.equal(pickLmStudioModel(['bge-m3', 'gte-large', 'e5-base', 'phi-4']), 'phi-4');
  // 埋め込みしか無いなら「使えるモデルは無い」と答える (黙って壊れない)
  assert.equal(pickLmStudioModel(['text-embedding-nomic-v1.5', 'bge-m3']), undefined);
  assert.equal(pickLmStudioModel([]), undefined);
});

test('LM Studio: 起動中のサーバーを見つけ、居なければ静かに諦める', async () => {
  const http = require('http');
  const { probeLmStudio, findLmStudio } = loadModule('src/runtime/lmstudio.ts');

  // /v1/models を返す偽の LM Studio を立てる
  const srv = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'qwen3-8b' }, { id: 'bge-m3' }] }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const hit = await probeLmStudio(`http://127.0.0.1:${port}`);
    assert.ok(hit, ' 起動中のサーバーを検出できていない');
    assert.equal(hit.baseUrl, `http://127.0.0.1:${port}/v1`);
    assert.deepEqual(hit.models, ['qwen3-8b', 'bge-m3']);

    // 明示設定を最優先で試すこと (利用者の指定を勝手に無視しない)
    const found = await findLmStudio(`http://127.0.0.1:${port}`);
    assert.ok(found, '明示設定のサーバーを見つけられていない');
    assert.equal(found.baseUrl, `http://127.0.0.1:${port}/v1`);

    // 居ないときは **例外ではなく undefined**。
    // 投げると「候補の 1 個目が駄目なら全滅」になってしまう。
    const miss = await probeLmStudio('http://127.0.0.1:1/v1', 300);
    assert.equal(miss, undefined, '不在時に例外/真値を返している');
    assert.equal(await probeLmStudio('', 300), undefined);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('LM Studio: 設定で URL とモデルを指定でき、既定は自動探索である', () => {
  const vsc = require('vscode');
  const cfg = vsc.workspace.getConfiguration('qwen38max');
  const { getSettings } = loadModule('src/core/config.ts');

  // 既定は空 = 自動探索。ここに既定値を入れると
  // 「別ポートで動かしている人」が必ず失敗する。
  assert.equal(getSettings().runtime.lmStudioBaseUrl, '');
  assert.equal(getSettings().runtime.lmStudioModel, '');

  cfg.update('runtime.lmStudioBaseUrl', '  http://192.168.0.5:4321  ');
  assert.equal(getSettings().runtime.lmStudioBaseUrl, 'http://192.168.0.5:4321');
  cfg.update('runtime.lmStudioModel', ' qwen3-8b ');
  assert.equal(getSettings().runtime.lmStudioModel, 'qwen3-8b');

  // backend として lmstudio を選べること
  cfg.update('runtime.backend', 'lmstudio');
  assert.equal(getSettings().runtime.backend, 'lmstudio');

  cfg.update('runtime.lmStudioBaseUrl', undefined);
  cfg.update('runtime.lmStudioModel', undefined);
  cfg.update('runtime.backend', undefined);
});

test('LM Studio: package.json の設定宣言と実装が一致している', () => {
  // 宣言漏れは「設定しても効かない」という分かりにくい不具合になる。
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const props = pkg.contributes.configuration.properties;

  for (const key of ['qwen38max.runtime.lmStudioBaseUrl', 'qwen38max.runtime.lmStudioModel']) {
    assert.ok(props[key], `${key} が package.json に無い`);
    assert.equal(props[key].default, '', `${key} の既定が空でない (自動探索が効かない)`);
  }
  const backend = props['qwen38max.runtime.backend'];
  assert.ok(backend.enum.includes('lmstudio'), 'backend から lmstudio を選べない');
  assert.equal(
    backend.enum.length,
    backend.enumDescriptions.length,
    'enum と enumDescriptions の件数が合っていない'
  );
});

test('config: 無反応時間の上限を設定でき 0 で無効化できる', () => {
  const vsc = require('vscode');
  const cfg = vsc.workspace.getConfiguration('qwen38max');
  const { getSettings } = loadModule('src/core/config.ts');

  assert.ok(getSettings().neverStop.stallSeconds > 0, '既定で時間の砦が無い');
  cfg.update('neverStop.stallSeconds', 0);
  assert.equal(getSettings().neverStop.stallSeconds, 0, '0 が無効化として通らない');
  cfg.update('neverStop.stallSeconds', 'こわれた値');
  assert.ok(getSettings().neverStop.stallSeconds > 0, '不正値で砦が消えた');
  cfg.update('neverStop.stallSeconds', undefined);
});

test.after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});
