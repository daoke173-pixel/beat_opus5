/**
 * 要約を「決められた文字数に必ず収める」ための純粋関数群。
 *
 * なぜ必要か:
 *   要約メッセージは送信先の入力文字数制限 (既定 4,096 文字) を超えると弾かれる。
 *   ところが従来は `truncate()` で**末尾から切っていた**ため、
 *   見出しの並び (目的 → 決定事項 → 完了した作業 → 現在の状態 →
 *   未完了のタスク → 重要な事実) の後ろ半分、つまり
 *   **「未完了のタスク」と「重要な事実」という最も作業再開に必要な部分が
 *   最初に消える**という最悪の壊れ方をしていた。
 *
 *   そこで見出し単位に分解し、重要度の低い節から削る。
 *   「目的」と「未完了のタスク」は最後まで守る。
 *
 * vscode / fs に依存しないため単体テストで全分岐を検証できる。
 */

/** 節を削る順序と最低保証量。数値が小さいほど優先して残す。 */
interface SectionSpec {
  /** 見出し名 (## の後ろ) */
  name: string;
  /** 優先度: 小さいほど重要 (削られにくい) */
  priority: number;
  /** 予算配分の重み */
  weight: number;
}

/**
 * 要約の見出し構成。SUMMARY_SYSTEM の指示と一致させる必要がある。
 *
 * 優先度の考え方:
 *   - 「目的」を失うと何をしていたか分からなくなる → 最優先
 *   - 「未完了のタスク」を失うと次の一手が決められない → 最優先
 *   - 「完了した作業」は既に終わっているので、継続には最も不要 → 最後
 */
export const SUMMARY_SECTIONS: SectionSpec[] = [
  { name: '目的', priority: 0, weight: 2 },
  { name: '未完了のタスク', priority: 1, weight: 3 },
  { name: '現在の状態', priority: 2, weight: 2 },
  { name: '重要な事実', priority: 3, weight: 2 },
  { name: '決定事項', priority: 4, weight: 2 },
  { name: '完了した作業', priority: 5, weight: 2 }
];

export interface SummarySection {
  /** 見出し名 ('' = 見出しの前にある前文) */
  name: string;
  /** 本文 (見出し行は含まない) */
  body: string;
}

/**
 * `## 見出し` 単位に分解する。
 * 見出しが無い / 崩れている場合も落とさず、全体を 1 つの無名節として返す。
 */
export function splitSections(text: string): SummarySection[] {
  const lines = text.split('\n');
  const out: SummarySection[] = [];
  let name = '';
  let buf: string[] = [];

  const flush = (): void => {
    const body = buf.join('\n').trim();
    if (name || body) {
      out.push({ name, body });
    }
    buf = [];
  };

  for (const line of lines) {
    // `## 見出し` または `# 見出し` を節の始まりとみなす
    const m = line.match(/^#{1,3}\s+(.+?)\s*$/);
    if (m) {
      flush();
      name = m[1];
    } else {
      buf.push(line);
    }
  }
  flush();
  return out;
}

/** 分解した節を Markdown に戻す */
export function joinSections(sections: SummarySection[]): string {
  return sections
    .filter((s) => s.name || s.body.trim())
    .map((s) => (s.name ? `## ${s.name}\n${s.body}`.trimEnd() : s.body.trim()))
    .join('\n\n')
    .trim();
}

/** 見出し名から仕様を引く (前後の記号や表記ゆれを許容する) */
function specFor(name: string): SectionSpec | undefined {
  const n = name.replace(/[#\s*:：]/g, '');
  return SUMMARY_SECTIONS.find((s) => n.includes(s.name));
}

/**
 * 行や箇条書きの境界で切る。
 * 単純な `slice` は単語やパスの途中で切れて意味を壊すため、
 * 行 → 文 → 文字 の順に、収まる最大の単位で切る。
 */
export function truncateAtBoundary(text: string, max: number): string {
  const t = text.trim();
  if (max <= 0) {
    return '';
  }
  if (t.length <= max) {
    return t;
  }

  // 1. 行単位で詰められるところまで詰める
  const lines = t.split('\n');
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    // +1 は改行分
    if (used + line.length + 1 > max) {
      break;
    }
    kept.push(line);
    used += line.length + 1;
  }
  if (kept.length > 0) {
    return kept.join('\n').trimEnd();
  }

  // 2. 1 行も入らない場合は文の区切りで切る
  const head = t.slice(0, max);
  const lastStop = Math.max(head.lastIndexOf('。'), head.lastIndexOf('. '));
  if (lastStop > max * 0.5) {
    return head.slice(0, lastStop + 1);
  }

  // 3. それも無理なら文字数で切る
  return head.trimEnd();
}

export interface FitResult {
  /** 収めた結果 */
  text: string;
  /** 収めるために削ったか */
  trimmed: boolean;
  /** 完全に落とした見出し名 */
  dropped: string[];
}

/** 予算配分の作業単位 */
interface Work {
  name: string;
  /** 元の本文 (再配分でやり直せるよう保持する) */
  full: string;
  /** 割り当て後の本文 */
  body: string;
  spec?: SectionSpec;
  /** '## ' + 見出し + 改行 + 節間の空行 */
  overhead: number;
}

const weightOf = (w: Work): number => w.spec?.weight ?? 1;
const priorityOf = (w: Work): number => w.spec?.priority ?? 99;

/**
 * 本文予算を各節へ配る (max-min fair / 水位法)。
 *
 * 単純な「重み比で一律配分」だと、短い節が自分の枠を使い切らず、
 * その余りが**誰にも回らないまま捨てられる**。
 * 実測では上限 3,926 文字に対し 2,191 文字しか使わず 44% を無駄にし、
 * 「未完了のタスク」が 1,909 文字中 821 文字まで削られていた。
 *
 * そこで「枠が余った節を確定させ、余りを残りの節へ配り直す」を
 * 収束するまで繰り返し、予算を使い切る。
 */
function allocate(work: Work[], bodyBudget: number): Map<Work, number> {
  const alloc = new Map<Work, number>();
  const active = new Set(work);
  let remaining = Math.max(0, bodyBudget);

  // 枠が余っている節を確定させ、その余剰を再配分する
  for (;;) {
    const totalWeight = [...active].reduce((n, w) => n + weightOf(w), 0);
    if (active.size === 0 || totalWeight <= 0) {
      break;
    }
    let settled = false;
    for (const w of [...active]) {
      const share = Math.floor((remaining * weightOf(w)) / totalWeight);
      if (w.full.length <= share) {
        alloc.set(w, w.full.length);
        remaining -= w.full.length;
        active.delete(w);
        settled = true;
      }
    }
    if (!settled) {
      break;
    }
  }

  // 残った (どれも枠を超えている) 節へ、残予算を重み比で配る
  const totalWeight = [...active].reduce((n, w) => n + weightOf(w), 0);
  for (const w of active) {
    alloc.set(w, totalWeight > 0 ? Math.floor((remaining * weightOf(w)) / totalWeight) : 0);
  }
  return alloc;
}

/**
 * 割り当てに従って本文を切り、行境界の都合で生じた端数を
 * 重要な節 (優先度の高い順) へ配り直す。
 */
/**
 * 保護節に必ず残す本文の最低量。
 * これが無いと上限が小さいときに「## 未完了のタスク」が見出しだけになり、
 * 節はあるのに中身が無いという最も紛らわしい結果になる。
 */
const MIN_BODY = 24;

function applyAllocation(work: Work[], bodyBudget: number): void {
  // 重要な節から順に最低枠を確保してから、残りを重み比で配る
  const floors = new Map<Work, number>();
  let reserved = 0;
  for (const w of [...work].sort((a, b) => priorityOf(a) - priorityOf(b))) {
    const want = Math.min(w.full.trim().length, MIN_BODY);
    if (want > 0 && reserved + want <= bodyBudget) {
      floors.set(w, want);
      reserved += want;
    }
  }

  const alloc = allocate(work, bodyBudget - reserved);
  for (const w of work) {
    const share = (alloc.get(w) ?? 0) + (floors.get(w) ?? 0);
    w.body = w.full.length <= share ? w.full : truncateAtBoundary(w.full, share);
  }

  // 端数の再配分: 切り詰められた節に、重要な順で余りを足す
  let leftover = bodyBudget - work.reduce((n, w) => n + w.body.length, 0);
  if (leftover <= 0) {
    return;
  }
  const hungry = work
    .filter((w) => w.body.length < w.full.length)
    .sort((a, b) => priorityOf(a) - priorityOf(b));
  for (const w of hungry) {
    if (leftover <= 0) {
      break;
    }
    const before = w.body.length;
    const grown = truncateAtBoundary(w.full, before + leftover);
    if (grown.length > before) {
      w.body = grown;
      leftover -= grown.length - before;
    }
  }
}

/**
 * 省略の注記。
 *
 * 注記は「黙って消さない」ために必要だが、**本文より優先してはいけない**。
 * 全体予算の 15% を超えるなら短い形へ、それも入らないなら記号だけ、
 * それすら入らないなら注記を諦める (上限 5 文字で本文ゼロ・注記だけという
 * 無意味な出力になっていた)。
 */
function noteFor(dropped: string[], maxChars: number): string {
  const allowance = Math.max(0, Math.floor(maxChars * 0.15));
  const candidates =
    dropped.length > 0
      ? [
          `\n\n> 注: 文字数上限のため次の項目を省略しました: ${dropped.join('・')}`,
          `\n\n> 注: 文字数上限のため ${dropped.length} 項目を省略しました。`,
          '\n\n> 注: 一部省略',
          '\n…'
        ]
      : ['\n\n> 注: 文字数上限のため一部を省略しています。', '\n\n> 注: 一部省略', '\n…'];

  for (const c of candidates) {
    if (c.length <= allowance) {
      return c;
    }
  }
  return ''; // 注記を入れる余地が無いほど上限が小さい
}

/**
 * 要約を `maxChars` 以内に必ず収める。
 *
 * 手順:
 *   1. そのまま収まるなら何もしない
 *   2. 重みに応じて各節へ予算を配り、超過している節だけを削る
 *      (余った枠は他の節へ配り直し、予算を使い切る)
 *   3. それでも収まらなければ、優先度の低い節から丸ごと落とし、
 *      **落として空いた予算を残った節へ配り直す**
 *   4. 最後まで残すのは「目的」と「未完了のタスク」
 *
 * 削った場合は必ずその旨を本文に明記する
 * (黙って消すと、後続の作業者が「情報が無い」ことに気づけない)。
 */
export function fitSummary(text: string, maxChars: number): FitResult {
  const src = text.trim();
  if (maxChars <= 0 || src.length <= maxChars) {
    return { text: src, trimmed: false, dropped: [] };
  }

  const sections = splitSections(src);
  if (sections.length === 0) {
    return { text: truncateAtBoundary(src, maxChars), trimmed: true, dropped: [] };
  }

  const work: Work[] = sections.map((s) => ({
    name: s.name,
    full: s.body,
    body: s.body,
    spec: specFor(s.name),
    overhead: s.name ? s.name.length + 6 : 2
  }));

  const render = (items: Work[]): string =>
    joinSections(items.map((w) => ({ name: w.name, body: w.body })));

  let live = work.slice();
  const dropped: string[] = [];

  for (;;) {
    const note = noteFor(dropped, maxChars);
    const budget = maxChars - note.length;
    const overhead = live.reduce((n, w) => n + w.overhead, 0);
    const bodyBudget = budget - overhead;

    // 見出しだけで予算を食い潰すなら、節を落とすしかない
    if (bodyBudget > 0) {
      applyAllocation(live, bodyBudget);

      // 本文が空になった節は「見出しだけ」で情報量ゼロなので捨てる。
      // (上限が小さいと全節の見出しだけが並び、肝心の中身が全て消えて
      //  何も読み取れない出力になっていた)
      //
      // ただし保護節 (目的・未完了のタスク) は落とさず、
      // 優先度の低い節を捨てて予算を空け、本文を取り戻す。
      const empties = live.filter((w) => w.name && !w.body.trim());
      const removable = empties.filter((w) => priorityOf(w) >= 2);
      if (removable.length > 0) {
        live = live.filter((w) => !removable.includes(w));
        for (const e of removable) {
          dropped.push(e.name);
        }
        continue; // 空けた予算を配り直す
      }
      // 保護節が空のままなら、低優先の節を落として予算を回す
      if (empties.length > 0 && live.some((w) => priorityOf(w) >= 2)) {
        const victim = live
          .filter((w) => priorityOf(w) >= 2)
          .sort((a, b) => priorityOf(b) - priorityOf(a))[0];
        live = live.filter((w) => w !== victim);
        if (victim.name) {
          dropped.push(victim.name);
        }
        continue;
      }

      const out = render(live);
      if (out.length + note.length <= maxChars) {
        return { text: (out + note).trim(), trimmed: true, dropped };
      }
    }

    // 優先度が最も低い節を 1 つ落として、予算を配り直す
    const victim = live
      .filter((w) => priorityOf(w) >= 2)
      .sort((a, b) => priorityOf(b) - priorityOf(a))[0];
    if (!victim) {
      break;
    }
    live = live.filter((w) => w !== victim);
    if (victim.name) {
      dropped.push(victim.name);
    }
  }

  // 最後の保険: 保護節だけでも収まらない極端な上限のときは境界で切る。
  // ここでも本文が最優先。注記のために本文が消えるなら注記を捨てる。
  const rendered = render(live);
  const note = noteFor(dropped, maxChars);
  let out = truncateAtBoundary(rendered, Math.max(0, maxChars - note.length));
  if (!out.trim()) {
    // 注記を諦めれば本文が少しでも入る場合はそちらを採る
    return { text: truncateAtBoundary(rendered, maxChars).trim(), trimmed: true, dropped };
  }
  return { text: (out + note).slice(0, maxChars).trim(), trimmed: true, dropped };
}

/**
 * 要約本文に使える文字数を、最終メッセージの上限から逆算する。
 * ラッパー (見出し・前置き・後置きの指示文) の分を必ず差し引く。
 */
export function bodyBudgetFor(messageLimit: number, wrapperChars: number): number {
  if (messageLimit <= 0) {
    return 0; // 0 = 無制限
  }
  return Math.max(200, messageLimit - wrapperChars);
}
