/**
 * 拡張機能全体で共有する型定義。
 */

export type Role = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatMessage {
  role: Role;
  content: string;
  /** 思考モードで生成された内部思考 (UI で閲覧可能・モデルへは再投入しない) */
  reasoning?: string;
  /** tool ロールのとき、どの tool_call への応答か */
  toolCallId?: string;
  /** assistant がツール呼び出しを要求したとき */
  toolCalls?: ToolCall[];
  name?: string;
  /**
   * true の場合、自動要約・圧縮の対象から常に除外される。
   * 元の目的や絶対に忘れてはいけない要件を固定するために使う。
   */
  pinned?: boolean;
  /**
   * このメッセージが自動要約の結果である場合、圧縮した元メッセージ件数。
   * 次回の圧縮ではこの内容を「前回までの要約」として引き継ぐ。
   */
  summaryOf?: number;
  /** 何回目の自動圧縮で生成された要約か (1 起点) */
  summaryRound?: number;
}

export interface ToolCall {
  id: string;
  name: string;
  /** JSON 文字列 */
  arguments: string;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: JsonSchema;
}

export interface JsonSchema {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
}

export interface ToolResult {
  ok: boolean;
  /** モデルに返す文字列 */
  content: string;
  /** UI 表示用の短い要約 */
  summary?: string;
}

export interface GenerationOptions {
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
  maxTokens?: number;
  stop?: string[];
  thinking?: boolean;
  /**
   * Qwen3.8 の推論深度 (公式サポート)。
   * xhigh = 複雑タスク向けの徹底分析 (既定) / medium = 精度と速度の両立 / low = 速度優先。
   */
  reasoningEffort?: 'xhigh' | 'medium' | 'low';
  /**
   * Qwen3.8 の preserve_thinking。
   * 既定 true で過去メッセージの思考ブロックも保持し、エージェント用途で
   * 判断の一貫性と KV キャッシュ効率を高める。
   */
  preserveThinking?: boolean;
  tools?: ToolSchema[];
  /** 自動継続を無効化したい単発呼び出し用 */
  disableAutoContinue?: boolean;
}

export type StreamEventType =
  | 'reasoning'
  | 'content'
  | 'tool_call'
  | 'continue'
  | 'done'
  | 'error';

export interface StreamEvent {
  type: StreamEventType;
  /** reasoning / content の差分テキスト */
  delta?: string;
  toolCalls?: ToolCall[];
  /** 自動継続が発生した回数 */
  round?: number;
  message?: string;
  finishReason?: FinishReason;
}

export type FinishReason = 'stop' | 'length' | 'tool_calls' | 'error' | 'aborted';

export interface CompletionResult {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason: FinishReason;
  /** 自動継続を行った回数 */
  continuations: number;
}

export type BackendKind = 'ollama' | 'llamacpp' | 'lmstudio' | 'custom';

export interface RuntimeStatus {
  ready: boolean;
  backend: BackendKind | null;
  baseUrl: string | null;
  model: string | null;
  /** 導入・起動の進行メッセージ */
  detail: string;
  installing: boolean;
}

export interface ModelTierSpec {
  id: string;
  /** Ollama 用のタグ */
  ollamaTag: string;
  /** llama.cpp 用 GGUF の HuggingFace repo とファイル名 */
  ggufRepo: string;
  ggufFile: string;
  /** 必要な概算メモリ (GB) */
  minRamGb: number;
  approxSizeGb: number;
  label: string;
  /**
   * 本家 Qwen3.8-27B (Apache-2.0) そのものか、
   * 低スペック端末向けの Qwen3.8 蒸留モデルか。
   * `true` の場合のみ「Qwen3.8-27B 本体」を指す。
   */
  flagship?: boolean;
  /** 上流の HuggingFace モデルページ (README/ログ表示用) */
  upstream?: string;
  /** ネイティブ最大コンテキスト長 (トークン) */
  nativeContext?: number;
}

/* --------------------------- モデル管理 --------------------------- */

/**
 * モデルの参照。初回セットアップ以外でも任意のモデルを追加できるようにするため、
 * 「Ollama のタグ」と「GGUF ファイル (HuggingFace / ローカル)」の 2 系統を
 * 1 つの型で表現する。
 */
export type ModelRef =
  | {
      kind: 'ollama';
      /** 例: `qwen3.8:27b` / `hf.co/unsloth/Qwen3.8-27B-GGUF:Q4_K_M` */
      tag: string;
    }
  | {
      kind: 'gguf';
      /** HuggingFace のリポジトリ (`owner/name`)。ローカルファイル指定時は undefined */
      repo?: string;
      /** GGUF ファイル名 */
      file: string;
      /** 既にローカルにあるファイルを直接使う場合の絶対パス */
      localPath?: string;
    };

export type ModelKind = ModelRef['kind'];

/** 端末に入っているモデル 1 件 */
export interface InstalledModel {
  /** 一意キー (`ollama:qwen3.8:27b` / `gguf:Qwen3.8-27B-Q4_K_M.gguf`) */
  id: string;
  ref: ModelRef;
  /** UI 表示名 */
  label: string;
  /** 実サイズ (バイト)。取得できなければ 0 */
  sizeBytes: number;
  /** 最終更新時刻 (epoch ms)。取得できなければ 0 */
  modifiedAt: number;
  /** このモデルを動かすバックエンド */
  backend: BackendKind;
  /** 現在アクティブ (推論に使われている) か */
  active: boolean;
  /** ダウンロード途中の `.part` が残っている GGUF か */
  partial?: boolean;
  /** パラメータ数などの補足情報 (Ollama から取得できた場合) */
  detail?: string;
}

/**
 * 「いつでも追加できるモデル」のカタログ項目。
 * Qwen 系に限らず、ローカルで動く主要なオープンウェイトを列挙する。
 */
export interface ModelCatalogEntry {
  id: string;
  label: string;
  /** 一言説明 */
  description: string;
  /** Ollama で入れる場合のタグ */
  ollamaTag?: string;
  /** llama.cpp で入れる場合の GGUF */
  gguf?: { repo: string; file: string };
  approxSizeGb: number;
  minRamGb: number;
  /** 最大コンテキスト長 (トークン) */
  nativeContext?: number;
  /** 上流のモデルページ */
  upstream?: string;
  /** ライセンス表記 */
  license?: string;
  /** 分類タグ (UI のグルーピング用) */
  family: string;
  /** ツール呼び出し (function calling) に対応しているか */
  tools?: boolean;
  /** 思考モードに対応しているか */
  thinking?: boolean;
}

/** モデル導入の進捗 */
export interface ModelInstallProgress {
  message: string;
  percent?: number;
}

/* ------------------------------ スウォーム ------------------------------ */

export type AgentState =
  | 'idle'
  | 'thinking'
  | 'working'
  | 'consulting'
  | 'waiting'
  | 'blocked'
  | 'done'
  | 'failed'
  | 'stopped';

export interface AgentRole {
  id: string;
  title: string;
  systemPrompt: string;
}

export interface AgentInfo {
  id: string;
  name: string;
  roleTitle: string;
  state: AgentState;
  parentId: string | null;
  taskId: string | null;
  currentTaskTitle: string | null;
  createdAt: number;
  updatedAt: number;
  tokensIn: number;
  tokensOut: number;
  toolCalls: number;
  continuations: number;
  refusalsRecovered: number;
  /** コンテキスト自動圧縮が実行された回数 */
  compactions: number;
  /** 現在の履歴の推定トークン数 */
  contextTokens: number;
}

export type SwarmEventKind =
  | 'agent_spawned'
  | 'agent_state'
  | 'thought'
  | 'message'
  | 'tool'
  | 'task_created'
  | 'task_state'
  | 'consult'
  | 'system'
  | 'result';

export interface SwarmEvent {
  id: string;
  kind: SwarmEventKind;
  at: number;
  agentId?: string;
  agentName?: string;
  toAgentId?: string;
  toAgentName?: string;
  taskId?: string;
  text: string;
  level?: 'info' | 'warn' | 'error';
}

export type TaskState =
  | 'pending'
  | 'assigned'
  | 'running'
  | 'review'
  | 'done'
  | 'failed'
  | 'cancelled';

export interface SwarmTask {
  id: string;
  title: string;
  description: string;
  state: TaskState;
  assignedTo: string | null;
  parentTaskId: string | null;
  dependsOn: string[];
  createdAt: number;
  updatedAt: number;
  attempts: number;
  result?: string;
  /**
   * 未完成のまま差し戻されたときの途中成果。
   * 次に担当するエージェントへ引き継ぎ、ゼロからやり直させないために使う。
   */
  progress?: string;
  /** 深さ (無限再帰防止) */
  depth: number;
}

export interface SwarmSnapshot {
  running: boolean;
  objective: string | null;
  agents: AgentInfo[];
  tasks: SwarmTask[];
  maxAgents: number;
  concurrency: number;
  startedAt: number | null;
}

/* ------------------------------ チャット ------------------------------ */

export interface ChatSession {
  id: string;
  title: string;
  createdAt: number;
  messages: ChatMessage[];
}

export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
  publishedAt?: string;
  source?: string;
  /** 取得できた本文 (先頭 N 文字) */
  content?: string;
}

export type Freshness = 'any' | 'hour' | 'day' | 'week' | 'month';

/* --------------------------- 自動要約・圧縮 --------------------------- */

/** 1 回の自動圧縮の記録 (UI 表示・監査用) */
export interface CompactionRecord {
  id: string;
  at: number;
  /** 圧縮の対象スコープ ('chat' / エージェント名など) */
  scope: string;
  /** 圧縮前の推定トークン数 */
  tokensBefore: number;
  /** 圧縮後の推定トークン数 */
  tokensAfter: number;
  /** 要約に畳み込まれたメッセージ件数 */
  messagesFolded: number;
  /** 圧縮後に残ったメッセージ件数 */
  messagesAfter: number;
  /** 何回目の圧縮か */
  round: number;
  /** LLM による要約か、フォールバックの機械的圧縮か */
  method: 'llm' | 'mechanical';
  /** 生成された要約本文 (閲覧用) */
  summary: string;
}

export interface CompactionResult {
  /** 圧縮が実行されたか (閾値未満なら false) */
  compacted: boolean;
  messages: ChatMessage[];
  record?: CompactionRecord;
}
