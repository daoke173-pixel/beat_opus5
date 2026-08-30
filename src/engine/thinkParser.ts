/**
 * Qwen3.8 の思考タグ (<think> ... </think>) をストリーミング中に分離するパーサ。
 * チャンクがタグの途中で切れても壊れないよう、境界文字列をバッファする。
 */
const OPEN = '<think>';
const CLOSE = '</think>';

export interface ThinkChunk {
  reasoning: string;
  content: string;
}

export class ThinkParser {
  private inThink = false;
  private pending = '';

  public reset(): void {
    this.inThink = false;
    this.pending = '';
  }

  public get isInsideThink(): boolean {
    return this.inThink;
  }

  /** タグの前方一致部分 (途中で切れた可能性) を残すため、保持すべき末尾長を返す */
  private holdLength(text: string): number {
    const target = this.inThink ? CLOSE : OPEN;
    const max = Math.min(target.length - 1, text.length);
    for (let len = max; len > 0; len--) {
      if (target.startsWith(text.slice(text.length - len))) {
        return len;
      }
    }
    return 0;
  }

  public push(delta: string): ThinkChunk {
    let reasoning = '';
    let content = '';
    let buf = this.pending + delta;
    this.pending = '';

    while (buf.length > 0) {
      if (this.inThink) {
        const idx = buf.indexOf(CLOSE);
        if (idx >= 0) {
          reasoning += buf.slice(0, idx);
          buf = buf.slice(idx + CLOSE.length);
          this.inThink = false;
          continue;
        }
        const hold = this.holdLength(buf);
        reasoning += hold > 0 ? buf.slice(0, buf.length - hold) : buf;
        this.pending = hold > 0 ? buf.slice(buf.length - hold) : '';
        buf = '';
      } else {
        const idx = buf.indexOf(OPEN);
        if (idx >= 0) {
          content += buf.slice(0, idx);
          buf = buf.slice(idx + OPEN.length);
          this.inThink = true;
          continue;
        }
        const hold = this.holdLength(buf);
        content += hold > 0 ? buf.slice(0, buf.length - hold) : buf;
        this.pending = hold > 0 ? buf.slice(buf.length - hold) : '';
        buf = '';
      }
    }

    return { reasoning, content };
  }

  /** ストリーム終了時に残りを吐き出す */
  public flush(): ThinkChunk {
    const rest = this.pending;
    this.pending = '';
    if (!rest) {
      return { reasoning: '', content: '' };
    }
    return this.inThink ? { reasoning: rest, content: '' } : { reasoning: '', content: rest };
  }
}

/** 非ストリーミングのテキストから思考と本文を分離する */
export function splitThinking(text: string): ThinkChunk {
  const p = new ThinkParser();
  const a = p.push(text);
  const b = p.flush();
  return {
    reasoning: a.reasoning + b.reasoning,
    content: a.content + b.content
  };
}
