const fs = require('fs');
const src = fs.readFileSync('dist/extension.js', 'utf8');

// esbuild は既定で非 ASCII を \uXXXX へエスケープする。
// **16 進は大文字** (\u30C8) なので、小文字で照合すると全件 MISSING になる。
// 実装差に備えて大小両方を試す。
function escapeNonAscii(s, upper) {
  let out = '';
  for (const ch of s) {
    const code = ch.codePointAt(0);
    if (code < 128) {
      out += ch;
      continue;
    }
    const hex = code.toString(16).padStart(4, '0');
    out += '\\u' + (upper ? hex.toUpperCase() : hex);
  }
  return out;
}

const targets = [
  // --- エラー分類のパターン (英語) ---
  // 正規表現リテラルとして出るため、文字クラスをそのまま含む形で照合する
  'context[_\\s-]*length[_\\s-]*exceeded',
  'kv cache is full',
  'not enough space in the context',
  'payload too large',
  'maximum context length',
  'n_tokens?\\s*[>=]+\\s*n_ctx',
  // --- 復帰処理のメッセージ (日本語) ---
  '入力が大きすぎたため縮小しました',
  '作業は継続します',
  '最小構成へ再構築',
  '文字列化できない失敗',
  '自動復帰',
  '履歴を強制的に縮小しました',
  '計画立案に失敗しましたが停止しません',
  '送信前に入力を縮小しました',
  // --- 既存機能 (壊していないことの確認) ---
  'create_dir',
  'list_tree',
  'spec-type',
  'cache-reuse',
  'showSpeedPlan',
  // --- 代償ゼロの RAM 削減 (今回の追加) ---
  // アテンションのタイル化。文脈 262,144 で 32 GiB → 48 MiB。
  // これがバンドルから消えると、既定で 32 GiB を無駄に確保し続ける。
  '--flash-attn',
  'flashAttention',
  '--ubatch-size',
  'showResidencyPlan',
  // 保存則 R + B*t >= W が報告書に残っていること。
  // ここが消えると「なぜ 1/100 が無理なのか」の根拠を示せなくなり、
  // 数字だけを出す不誠実な報告になる。
  '保存則',
  '達成できません',
  // --- 出力上限で停止しないこと (実際に報告された停止バグ) ---
  // 「自動的に続きを生成します (4 回目)」で終了する症状の修正。
  // finishReason の参照が消えると同じ停止バグが再発する。
  // 圧縮後は空白が消え引用符が " になるため、その形で照合する。
  'finishReason==="length"',
  '続きを生成して作業を継続します',
  // --- 停止要因の全廃: 前進で回復する予算 (今回の追加) ---
  // 固定の反復上限は「前進していても回数で殺す」停止要因だった。
  // これらが消えると固定上限に戻り、順調な作業が途中で止まる。
  'tryConsume',
  'recordProgress',
  'noProgressBudget',
  'hardCapIterations',
  // 未完成を完了と区別する型。消えると未完成が黙って完了扱いになる。
  'IncompleteWorkError',
  'appendProgress',
  // 停滞したタスクの強制再投入 (終了の代わり)
  'reviveStuck',
  'stalled_time',
  'stallSeconds',
  // 無言の再試行に戻っていないことの監視 (利用者に見える文言)
  '再試行しています',
  // --- 同じエラーが「出続ける」ことへの監視 ---
  // 無言 (何もしない) と毎回 (出続ける) はどちらも不具合である。
  // 重複抑止は局所変数なので圧縮で名前が消える。ここでは残る文言、
  // すなわち「1 回だけ出す」側の実装が参照する利用者向け文字列を見る。
  '自動で復帰します',
  // --- LM Studio / LM Studio Bionic 連携 (今回の追加) ---
  // これらが消えると LM Studio を選んでも接続できなくなる。
  // モデル名の自動取得が消えると、転記ミスで 404 になり
  // 上位には「接続に失敗」としか見えない事故に戻る。
  'lmstudio',
  'lmStudioBaseUrl',
  'lmStudioModel',
  'LM Studio',
  '/models',
  // 稼働中の指示を捨てずに絡ぐ待ち行列
  '待ち行列',
  '引き継ぎ'
];

let missing = 0;
for (const t of targets) {
  const raw = src.includes(t);
  const escUp = src.includes(escapeNonAscii(t, true));
  const escLo = src.includes(escapeNonAscii(t, false));
  const ok = raw || escUp || escLo;
  if (!ok) missing++;
  const how = raw ? '(raw)' : escUp ? '(\\uXXXX 大文字)' : escLo ? '(\\uxxxx 小文字)' : '';
  console.log((ok ? 'OK      ' : 'MISSING ') + t + ' ' + how);
}
console.log(
  '\n' +
    (missing === 0
      ? `全 ${targets.length} 件を確認しました。`
      : `${missing} 件が見つかりません。`)
);
process.exit(missing === 0 ? 0 : 1);
