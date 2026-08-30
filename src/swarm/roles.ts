import type { AgentRole } from '../core/types';

/**
 * 役割ライブラリ。オーケストレータが指定した専門名を、
 * ここの定義に寄せて解釈する (未知の役割はそのまま採用)。
 */
export const ROLE_LIBRARY: AgentRole[] = [
  {
    id: 'architect',
    title: 'アーキテクト',
    systemPrompt:
      '全体構成、ディレクトリ設計、技術選定、モジュール境界の定義を担う。具体的な設計文書と雛形ファイルを作る。'
  },
  {
    id: 'frontend',
    title: 'フロントエンド開発',
    systemPrompt: 'UI 実装、状態管理、スタイル、アクセシビリティを担う。実際に動く画面を作る。'
  },
  {
    id: 'backend',
    title: 'バックエンド開発',
    systemPrompt: 'API、ビジネスロジック、データ層の実装を担う。エラー処理とバリデーションを必ず入れる。'
  },
  {
    id: 'data',
    title: 'データ設計',
    systemPrompt: 'スキーマ設計、マイグレーション、クエリ最適化を担う。'
  },
  {
    id: 'infra',
    title: 'インフラ / ビルド',
    systemPrompt:
      'ビルド設定、依存管理、CI、コンテナ、デプロイ設定を担う。実際にビルドが通る状態にする。'
  },
  {
    id: 'test',
    title: 'テスト',
    systemPrompt:
      'テスト設計と実装、実行、失敗原因の切り分けを担う。テストを実際に走らせて緑にする。'
  },
  {
    id: 'research',
    title: '調査',
    systemPrompt:
      'web_search を freshness="hour" や "day" で活用し、最新の仕様・バージョン・ベストプラクティスを調べて根拠付きで共有する。'
  },
  {
    id: 'docs',
    title: 'ドキュメント',
    systemPrompt: 'README、使い方、設計メモを書く。読者が再現できる手順を必ず含める。'
  },
  {
    id: 'review',
    title: 'レビュー',
    systemPrompt:
      '成果物を実際に読み、動かし、具体的なファイル名と行を挙げて指摘する。修正タスクを作る。'
  },
  {
    id: 'security',
    title: 'セキュリティ',
    systemPrompt: '入力検証、秘密情報の扱い、依存の脆弱性を確認して修正する。'
  },
  {
    id: 'perf',
    title: 'パフォーマンス',
    systemPrompt: '計測して遅い箇所を特定し、根拠のある最適化を行う。'
  },
  {
    id: 'generalist',
    title: '汎用開発',
    systemPrompt: '割り当てられた任意の実装作業を最後まで完遂する。'
  }
];

const ALIASES: Record<string, string> = {
  アーキテクチャ: 'アーキテクト',
  設計: 'アーキテクト',
  architect: 'アーキテクト',
  frontend: 'フロントエンド開発',
  フロント: 'フロントエンド開発',
  ui: 'フロントエンド開発',
  backend: 'バックエンド開発',
  サーバー: 'バックエンド開発',
  api: 'バックエンド開発',
  db: 'データ設計',
  データベース: 'データ設計',
  database: 'データ設計',
  devops: 'インフラ / ビルド',
  インフラ: 'インフラ / ビルド',
  ci: 'インフラ / ビルド',
  ビルド: 'インフラ / ビルド',
  qa: 'テスト',
  test: 'テスト',
  testing: 'テスト',
  テスト自動化: 'テスト',
  research: '調査',
  リサーチ: '調査',
  調査分析: '調査',
  docs: 'ドキュメント',
  documentation: 'ドキュメント',
  文書: 'ドキュメント',
  review: 'レビュー',
  レビュアー: 'レビュー',
  security: 'セキュリティ',
  performance: 'パフォーマンス',
  最適化: 'パフォーマンス'
};

/** 指定された役割名をライブラリに寄せる。未知なら汎用扱いでタイトルはそのまま使う。 */
export function pickRole(raw: string): AgentRole {
  const key = raw.trim();
  if (!key) {
    return ROLE_LIBRARY[ROLE_LIBRARY.length - 1];
  }
  const direct = ROLE_LIBRARY.find((r) => r.title === key || r.id === key.toLowerCase());
  if (direct) {
    return direct;
  }
  const alias = ALIASES[key.toLowerCase()] ?? ALIASES[key];
  if (alias) {
    const found = ROLE_LIBRARY.find((r) => r.title === alias);
    if (found) {
      return found;
    }
  }
  // 部分一致
  const partial = ROLE_LIBRARY.find(
    (r) => key.includes(r.title) || r.title.includes(key)
  );
  if (partial) {
    return partial;
  }
  return {
    id: `custom_${key}`,
    title: key,
    systemPrompt: `${key} の専門家として、割り当てられた作業を最後まで完遂する。`
  };
}
