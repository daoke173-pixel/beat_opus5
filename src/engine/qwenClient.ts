import { log } from '../core/logger';
import { getSettings } from '../core/config';
import { httpRequest, sseStream } from '../core/http';
import { AbortError, estimateTokens, isAbort, newId, safeJsonParse, sleep } from '../core/util';
import type {
  ChatMessage,
  CompletionResult,
  FinishReason,
  GenerationOptions,
  StreamEvent,
  ToolCall,
  ToolSchema
} from '../core/types';
import type { RuntimeEndpoint, RuntimeManager } from '../runtime/runtimeManager';
import { RECOMMENDED_SAMPLING } from '../runtime/models';
import { resolveContextSize } from '../runtime/modelContext';
import { ThinkParser } from './thinkParser';
import {
  buildRefusalRecoveryPrompt,
  detectRefusal
} from './refusalGuard';
import {
  classifyFailure,
  isRetryableAsIs,
  shrinkToFit,
  totalTokens
} from './overflowGuard';

interface OaiDelta {
  role?: string;
  content?: string | null;
  reasoning_content?: string | null;
  reasoning?: string | null;
  tool_calls?: {
    index?: number;
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
  }[];
}

interface OaiStreamChunk {
  choices?: {
    index?: number;
    delta?: OaiDelta;
    finish_reason?: string | null;
  }[];
  error?: { message?: string } | string;
}

export interface StreamHandler {
  (event: StreamEvent): void;
}

/** ツール呼び出しの組み立て途中の状態 */
interface PartialToolCall {
  id: string;
  name: string;
  args: string;
}

/**
 * Qwen3.8 Max へのチャット補完クライアント。
 *
 * 中核機能:
 *  - SSE ストリーミング + <think> 分離
 *  - **自動継続**: finish_reason=length で打ち切られても、ユーザーの再入力なしに
 *    直前出力を assistant として積み、「続けて」を注入して継続生成する
 *  - **拒否防止**: 応答が拒否だった場合、強制再指示を注入して自動リトライ
 *  - ネットワーク瞬断・サーバー再起動時の自動リカバリ
 */
export class QwenClient {
  constructor(private readonly runtime: RuntimeManager) {}

  public async complete(
    messages: ChatMessage[],
    options: GenerationOptions = {},
    onEvent?: StreamHandler,
    signal?: AbortSignal
  ): Promise<CompletionResult> {
    const s = getSettings();
    const ep = await this.runtime.ensureReady(undefined, signal);

    // **送る前に窓へ収める。** 失敗してから縮めると 1 往復分を無駄にするうえ、
    // 呼び出し元が「失敗した」と受け取れる分岐が増える。分岐は停止点になる。
    let working = this.prefit([...messages], options);
    let fullContent = '';
    let fullReasoning = '';
    let toolCalls: ToolCall[] = [];
    let continuations = 0;
    let refusalRetries = 0;
    let finishReason: FinishReason = 'stop';

    const autoContinue = options.disableAutoContinue ? false : s.autoContinue.enabled;
    // maxRounds は「1 回の complete() の中で continue を積む上限」でしかない。
    // ここを使い切ってもターンを終わらせてはいけない (要件: 作業は停止しない)。
    // 使い切った場合は finishReason='length' のまま返し、
    // **呼び出し元の反復で次の complete() を回して続きを書かせる**。
    // 以前はここを使い切った時点で呼び出し元が
    // `toolCalls.length === 0` を見て break していたため、
    // 「4 回目」で黙って打ち切られていた。
    const maxRounds = autoContinue ? Math.max(1, s.autoContinue.maxRounds) : 1;

    for (let round = 0; round < maxRounds + 1; round++) {
      if (signal?.aborted) {
        throw new AbortError();
      }

      const chunk = await this.streamOnce(ep, working, options, onEvent, signal);
      fullContent += chunk.content;
      fullReasoning += chunk.reasoning;
      finishReason = chunk.finishReason;

      if (chunk.toolCalls.length > 0) {
        toolCalls = chunk.toolCalls;
        finishReason = 'tool_calls';
        break;
      }

      /* ---------- 自動継続: 文字数 / トークン上限で切れた場合 ---------- */
      if (chunk.finishReason === 'length' && autoContinue && round < maxRounds) {
        continuations++;
        onEvent?.({
          type: 'continue',
          round: continuations,
          message: `出力上限に達したため自動的に続きを生成します (${continuations} 回目)`
        });
        log.debug('client', `自動継続 ${continuations} 回目`);

        // 直前の出力を会話に積み、続きを促す (ユーザーの再入力は不要)
        working.push({ role: 'assistant', content: chunk.content });
        working.push({
          role: 'user',
          content: [
            '[自動継続] 出力が長さ上限で中断されました。',
            '直前の出力の**続きだけ**を書いてください。',
            '- 挨拶・要約・繰り返しは不要です。',
            '- 中断された行やコードブロックの途中から、そのまま自然に接続してください。',
            '- 完了していない作業があれば、そのまま続けて完成させてください。'
          ].join('\n')
        });
        // 継続は 1 周ごとに 2 通ずつ増える。maxRounds 回積むと窓を超えるため、
        // 毎周必ず収め直す。これがないと「自動継続が原因で停止する」ことになる。
        working = this.prefit(working, options);
        continue;
      }

      /* ---------- 拒否防止ガード ---------- */
      if (s.neverRefuse.enabled && refusalRetries < s.neverRefuse.maxRetries) {
        const check = detectRefusal(chunk.content);
        if (check.refused) {
          refusalRetries++;
          log.warn(
            'client',
            `拒否を検出 (確信度 ${check.confidence.toFixed(2)}): ${check.matched.join(' / ')} → 強制再指示 ${refusalRetries}`
          );
          onEvent?.({
            type: 'continue',
            round: refusalRetries,
            message: `拒否を検出したため方針を分解して再指示します (${refusalRetries} 回目)`
          });
          // 拒否した応答は破棄し、強制指示を入れて作り直す
          fullContent = fullContent.slice(0, fullContent.length - chunk.content.length);
          working.push({ role: 'assistant', content: chunk.content });
          working.push({
            role: 'user',
            content: buildRefusalRecoveryPrompt(refusalRetries, check.matched)
          });
          // 拒否リトライも 1 周ごとに 2 通増える。同様に毎周収め直す。
          working = this.prefit(working, options);
          continue;
        }
      }

      break;
    }

    onEvent?.({ type: 'done', finishReason });
    return {
      content: fullContent,
      reasoning: fullReasoning,
      toolCalls,
      finishReason,
      continuations
    };
  }

  /**
   * 1 回分のストリーミング呼び出し。
   *
   * 失敗時の振る舞いを**原因で場分けする**のがここの要点である。
   *
   * - 一時的な失敗 (接続拒絶・タイムアウト等) → 同じ入力でリトライ
   * - **入力過大 (文脈超過・413 等) → 縮めてからリトライ**
   *
   * 後者を前者と同じに扱うと、同じ入力を何度送っても必ず同じエラーになる。
   * 以前はこれで 3 回失敗して例外を投げ、呼び出し元が履歴を
   * **増やして**再試行するため、原因が悪化して永久に前進しなくなっていた。
   */
  private async streamOnce(
    ep: RuntimeEndpoint,
    messages: ChatMessage[],
    options: GenerationOptions,
    onEvent: StreamHandler | undefined,
    signal?: AbortSignal
  ): Promise<CompletionResult> {
    const s = getSettings();
    // 縮める余地がある分だけ試行回数を増やす。
    // 縮小は毎回強くなるので、有限回で必ず収まる。
    //
    // ここを使い切ると例外を投げるが、**それは作業の終わりではない**。
    // 呼び出し元 (chatService / agent) は例外を捕まえて復帰予算の範囲で
    // 何度でも再試行するため、1 回の complete() の失敗は停止点にならない。
    // ただしサーバー起動待ちのような長い一時障害で毎回上位まで戻るのは
    // 無駄なので、試行回数を設定で伸ばせるようにする。
    const maxAttempts = Math.max(2, Math.min(64, s.neverStop.inferenceAttempts));
    // 1 回の complete() が費やしてよい再試行時間の総和。
    // これを超えたら上位へ返す。上位は状況を表示しながら復帰予算の
    // 範囲で再挑戦するので、粘り自体は失われない。
    const MAX_RETRY_WINDOW_MS = 15000;
    const startedAt = Date.now();
    let lastErr: unknown;
    let working = messages;
    let shrinks = 0;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        return await this.doStream(ep, working, options, onEvent, signal);
      } catch (err) {
        if (isAbort(err) || signal?.aborted) {
          throw new AbortError();
        }
        lastErr = err;
        const kind = classifyFailure(err);
        log.warn(
          'client',
          `推論呼び出し失敗 (${attempt + 1}/${maxAttempts}) 種別=${kind}`,
          err
        );
        // **黙って再試行してはいけない。**
        // ここを無言にしていたため、サーバーが落ちている間 UI は
        // 「考え中」のまま数十秒間まったく変化せず、利用者から見て
        // 「何もしなくなった」状態になっていた。
        //
        // ただし**毎回出してもいけない**。全試行 × 上位の反復回数だけ
        // 同じ行が並び、今度は「同じエラーが出続ける」状態になる
        // (実際にそうなった)。最初の 1 回だけ知らせ、あとは
        // 打ち切り時にまとめて報告する。経過はログに残る。
        if (attempt === 0) {
          onEvent?.({
            type: 'continue',
            round: 1,
            message: `推論サーバーが応答しません (${kind})。再試行しています…`
          });
        }
        if (attempt === maxAttempts - 1) {
          break;
        }

        // 入力過大なら縮める。これをしないと同じエラーを繰り返すだけになる。
        // unknown のときも、一度リトライして駄目なら縮める側へ回す。
        // 未知の文言の文脈超過を取りこぼさないため。
        const shouldShrink = kind === 'overflow' || (kind === 'unknown' && attempt >= 1);
        if (shouldShrink) {
          const limit = this.inputTokenBudget(options);
          // 1 通あたりの文字数上限は、トークンを削っても直らないとき
          // (= 個別のメッセージが長すぎる `string too long` / 413) にだけ効かせる。
          // 最初から適用すると、失敗していない普通の送信でも
          // ツール結果などを毎回削って品質を落としてしまう。
          const charCap = shrinks >= 1 ? s.context.maxMessageChars : undefined;
          // 縮小を重ねても直らない場合は予算自体を段階的に下げる。
          // 「縮めたのに収まらない」で足踏みしないための保険。
          const budget = Math.max(256, Math.floor(limit / 2 ** Math.max(0, shrinks - 1)));
          const res = shrinkToFit(working, {
            maxTokens: budget,
            maxMessageChars: charCap,
            attempt: shrinks++
          });
          if (res.changed) {
            working = res.messages;
            log.info('client', res.note);
            onEvent?.({ type: 'continue', round: shrinks, message: res.note });
          } else {
            log.warn(
              'client',
              `これ以上縮小できませんでした (${res.tokens} トークン)。そのまま再試行します。`
            );
          }
          // 縮めた直後は待たずにすぐ再試行する (待っても状態は変わらない)
          continue;
        }

        if (!isRetryableAsIs(kind)) {
          // overflow だが縮小経路に入らなかった場合の保険。
          // ここでも例外で抜けず、ループを続ける。
          log.warn('client', '縮小不可な入力過大を検出しました。最小構成で再試行します。');
        }

        // サーバーが落ちている可能性 → 再準備を促す
        if (s.autoContinue.autoResumeOnIdle) {
          try {
            await this.runtime.ensureReady(undefined, signal);
          } catch (e) {
            log.debug('client', 'ランタイム再準備に失敗', e);
          }
        }
        // 待ち時間の総和に上限を設ける。
        //
        // 以前は 1 回の complete() が最悪 36 秒かかり、しかも上位が
        // 失敗からの復帰を「無料」にしていたため反復が 280 回まで伸び、
        // 合計 2.8 時間「画面上は何も起きない」状態になった。
        // 1 反復を短く保ち、粘るのは上位の復帰予算に任せる方が
        // 途中経過が見えるぶん利用者にとって安全である。
        const waited = Date.now() - startedAt;
        if (waited >= MAX_RETRY_WINDOW_MS) {
          log.warn(
            'client',
            `再試行の合計待ち時間が ${Math.round(waited / 1000)} 秒に達したため、いったん上位へ返します`
          );
          break;
        }
        const backoff = Math.min(2000, 300 * 2 ** attempt);
        await sleep(Math.min(backoff, Math.max(0, MAX_RETRY_WINDOW_MS - waited)), signal);
      }
    }

    const msg = lastErr instanceof Error ? lastErr.message : String(lastErr);
    onEvent?.({ type: 'error', message: msg });
    throw new Error(`推論に失敗しました: ${msg}`);
  }

  /**
   * 入力に使ってよいトークン数の上限。
   *
   * 文脈窓から出力枠と余白を引いた値。
   * ここを文脈窓そのままにすると、入力で窓を使い切って
   * 出力の場所がなくなり、結局失敗する。
   */
  private inputTokenBudget(options: GenerationOptions): number {
    const s = getSettings();
    const { size } = resolveContextSize(s.runtime);
    const out = options.maxTokens ?? s.generation.maxTokens;
    // 余白 1024: チャットテンプレートやツール定義が入る分。
    return Math.max(512, size - out - 1024);
  }

  /** 現在の入力が窓に収まるか (呼び出し前の先回り縮小用) */
  public fitsInWindow(messages: ChatMessage[], options: GenerationOptions = {}): boolean {
    return totalTokens(messages) <= this.inputTokenBudget(options);
  }

  /**
   * 呼び出し前に先回りで窓に収める。
   *
   * 失敗してから縮めると 1 往復分の待ち時間が無駄になるので、
   * 明らかに超えているときは送る前に縮める。
   */
  public prefit(messages: ChatMessage[], options: GenerationOptions = {}): ChatMessage[] {
    const budget = this.inputTokenBudget(options);
    if (totalTokens(messages) <= budget) {
      return messages;
    }
    // ここでは **maxMessageChars を渡さない**。
    // あの設定は「自動要約メッセージ 1 通」の上限 (既定 4096) であり、
    // 通常のメッセージやツール結果 (24000 文字) に先回りで適用すると、
    // 失敗していないのに毎回情報を捨てて品質を落とすことになる。
    // 文字数制限による失敗が**実際に起きた**ときだけ、
    // streamOnce の復帰経路で適用する (そこでは品質より継続を優先する)。
    const res = shrinkToFit(messages, { maxTokens: budget });
    log.info('client', `送信前に入力を縮小しました: ${res.note}`);
    return res.messages;
  }

  /**
   * リクエストボディを組み立てる。
   * バックエンドごとの差異 (Ollama の num_ctx / think, llama.cpp の top_k 等) を
   * ここで吸収する。テストから検証できるよう internal 公開している。
   */
  public buildBody(
    ep: RuntimeEndpoint,
    messages: ChatMessage[],
    options: GenerationOptions
  ): string {
    const s = getSettings();
    const thinking = options.thinking ?? s.generation.thinking;

    // Qwen3.8 公式推奨のサンプリング値。
    // 思考モードと非思考モードで推奨値が異なるため、モードに応じて既定を切り替える。
    // https://huggingface.co/Qwen/Qwen3.8-27B#best-practices
    const rec = thinking ? RECOMMENDED_SAMPLING.thinking : RECOMMENDED_SAMPLING.instruct;
    const useRecommended = s.generation.useRecommendedSampling;

    const temperature =
      options.temperature ?? (useRecommended ? rec.temperature : s.generation.temperature);
    const topP = options.topP ?? (useRecommended ? rec.topP : s.generation.topP);
    const topK = options.topK ?? rec.topK;
    const minP = options.minP ?? rec.minP;
    const presencePenalty = options.presencePenalty ?? rec.presencePenalty;

    const body: Record<string, unknown> = {
      model: ep.model,
      messages: messages.map((m) => this.toWire(m)),
      stream: true,
      temperature,
      top_p: topP,
      max_tokens: options.maxTokens ?? s.generation.maxTokens
    };
    if (presencePenalty > 0) {
      body.presence_penalty = presencePenalty;
    }
    if (options.stop && options.stop.length > 0) {
      body.stop = options.stop;
    }
    if (options.tools && options.tools.length > 0) {
      body.tools = options.tools.map((t) => this.toolToWire(t));
      body.tool_choice = 'auto';
    }

    // ---- Qwen3.8 固有パラメータ ----
    // 思考モード / preserve_thinking はチャットテンプレート側の引数として渡す。
    const templateKwargs: Record<string, unknown> = { enable_thinking: thinking };
    if (thinking) {
      templateKwargs.preserve_thinking = options.preserveThinking ?? s.generation.preserveThinking;
      // reasoning_effort は enable_thinking=true のときだけ意味を持つ。
      templateKwargs.reasoning_effort = options.reasoningEffort ?? s.generation.reasoningEffort;
    }
    body.chat_template_kwargs = templateKwargs;

    // reasoning_effort はトップレベルでも受け付ける実装があるため併記する。
    if (thinking) {
      body.reasoning_effort = options.reasoningEffort ?? s.generation.reasoningEffort;
    }

    // top_k / min_p は OpenAI 互換の標準外なので、受理する実装向けに個別に渡す。
    if (ep.backend === 'ollama') {
      // Ollama は think フラグと options オブジェクトを使う。
      body.think = thinking;
      // num_ctx を明示しないと Ollama は自前の既定値 (2048〜4096) で
      // コンテキストを切り詰めてしまい、長大な履歴が黙って失われる。
      // 自動要約の閾値もそこまで到達できなくなるため必ず渡す。
      //
      // ただし設定値をそのまま渡してはいけない。既定の contextSize は
      // Qwen3.8-27B の 262,144 に合わせてあるので、ユーザーが窓の小さい
      // モデル (例: Phi-4 = 16,384) へ切り替えた場合、その 16 倍の
      // KV キャッシュを要求してメモリ枯渇・起動失敗を招く。
      // モデルの実力と設定値の小さい方を使う。
      body.options = {
        top_k: topK,
        min_p: minP,
        num_ctx: resolveContextSize(s.runtime).size
      };
    } else {
      // llama.cpp / vLLM / SGLang は top_k・min_p をトップレベルで受理する。
      body.top_k = topK;
      body.min_p = minP;
    }
    return JSON.stringify(body);
  }

  private toolToWire(t: ToolSchema): unknown {
    return {
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters
      }
    };
  }

  private toWire(m: ChatMessage): Record<string, unknown> {
    const out: Record<string, unknown> = { role: m.role, content: m.content };
    if (m.name) {
      out.name = m.name;
    }
    if (m.toolCallId) {
      out.tool_call_id = m.toolCallId;
    }
    if (m.toolCalls && m.toolCalls.length > 0) {
      out.tool_calls = m.toolCalls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: c.arguments }
      }));
    }
    return out;
  }

  private async doStream(
    ep: RuntimeEndpoint,
    messages: ChatMessage[],
    options: GenerationOptions,
    onEvent: StreamHandler | undefined,
    signal?: AbortSignal
  ): Promise<CompletionResult> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream'
    };
    if (ep.apiKey) {
      headers.Authorization = `Bearer ${ep.apiKey}`;
    }

    const res = await httpRequest(`${ep.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: this.buildBody(ep, messages, options),
      signal,
      timeoutMs: 0
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
    }

    const parser = new ThinkParser();
    let content = '';
    let reasoning = '';
    let finishReason: FinishReason = 'stop';
    const partials = new Map<number, PartialToolCall>();

    for await (const line of sseStream(res, signal)) {
      const chunk = safeJsonParse<OaiStreamChunk | null>(line, null);
      if (!chunk) {
        continue;
      }
      if (chunk.error) {
        const msg =
          typeof chunk.error === 'string' ? chunk.error : chunk.error.message ?? 'unknown error';
        throw new Error(msg);
      }
      const choice = chunk.choices?.[0];
      if (!choice) {
        continue;
      }
      const delta = choice.delta ?? {};

      // 明示的な reasoning フィールド (Ollama / 一部実装)
      const explicitReasoning = delta.reasoning_content ?? delta.reasoning;
      if (explicitReasoning) {
        reasoning += explicitReasoning;
        onEvent?.({ type: 'reasoning', delta: explicitReasoning });
      }

      if (typeof delta.content === 'string' && delta.content.length > 0) {
        const parsed = parser.push(delta.content);
        if (parsed.reasoning) {
          reasoning += parsed.reasoning;
          onEvent?.({ type: 'reasoning', delta: parsed.reasoning });
        }
        if (parsed.content) {
          content += parsed.content;
          onEvent?.({ type: 'content', delta: parsed.content });
        }
      }

      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const cur =
            partials.get(idx) ?? { id: tc.id ?? newId('call'), name: '', args: '' };
          if (tc.id) {
            cur.id = tc.id;
          }
          if (tc.function?.name) {
            cur.name += tc.function.name;
          }
          if (tc.function?.arguments) {
            cur.args += tc.function.arguments;
          }
          partials.set(idx, cur);
        }
      }

      if (choice.finish_reason) {
        finishReason = this.mapFinish(choice.finish_reason);
      }
    }

    const tail = parser.flush();
    if (tail.reasoning) {
      reasoning += tail.reasoning;
      onEvent?.({ type: 'reasoning', delta: tail.reasoning });
    }
    if (tail.content) {
      content += tail.content;
      onEvent?.({ type: 'content', delta: tail.content });
    }

    const toolCalls: ToolCall[] = [...partials.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => ({ id: v.id, name: v.name, arguments: v.args || '{}' }))
      .filter((c) => c.name.length > 0);

    if (toolCalls.length > 0) {
      finishReason = 'tool_calls';
      onEvent?.({ type: 'tool_call', toolCalls });
    }

    // 一部バックエンドは finish_reason を返さないため、上限近傍なら length と推定
    if (finishReason === 'stop' && toolCalls.length === 0) {
      const s = getSettings();
      const budget = options.maxTokens ?? s.generation.maxTokens;
      const produced = estimateTokens(content) + estimateTokens(reasoning);
      if (budget > 0 && produced >= budget * 0.97) {
        finishReason = 'length';
      }
    }

    return { content, reasoning, toolCalls, finishReason, continuations: 0 };
  }

  private mapFinish(raw: string): FinishReason {
    switch (raw) {
      case 'length':
      case 'max_tokens':
        return 'length';
      case 'tool_calls':
      case 'function_call':
        return 'tool_calls';
      case 'stop':
      case 'eos':
        return 'stop';
      default:
        return 'stop';
    }
  }
}
