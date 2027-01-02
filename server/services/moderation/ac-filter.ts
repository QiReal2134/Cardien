/**
 * Layer 1 Content Moderation: Aho-Corasick Automaton, Normalization & Campus Detectors
 *
 * Features:
 * - O(text_length) Aho-Corasick automaton (`AcAutomaton`) compiled from enabled forbidden words
 * - Full normalization chain:
 *   NFKC -> Traditional-to-Simplified Chinese -> Cyrillic/Greek confusable folding
 *   -> zero-width/invisible stripping -> separator stripping (preserving `\n` / `\r`)
 * - UTF-16 span-mapped `replace` mode preserving ZWJ emoji and formatting
 * - Built-in campus regex detectors:
 *   - Mainland China mobile phone numbers
 *   - 18-digit Resident ID card numbers (with GB 11643-1999 ISO 7064 checksum validation)
 *   - WeChat / QQ / spam diversion variants (`vx`/`微信`/`扣扣`/`刷单`, etc.)
 * - 5-minute content-hash duplicate spam detection backed by `KvStore`
 */

import type { ForbiddenWordAction, ForbiddenWordCategory } from '@shared/constants';
import type { KvStore } from '../cache-kv.js';
import { sha256Hex } from '../password.js';

export type { ForbiddenWordCategory, ForbiddenWordAction };
export type AcDecision = 'pass' | 'replace' | 'review' | 'block';

export interface ForbiddenWordRule {
  id?: string;
  word: string;
  normalizedWord?: string;
  category?: string;
  action?: string;
  isEnabled?: boolean;
}

export interface AcMatchHit {
  word: string;
  category: ForbiddenWordCategory;
  action: ForbiddenWordAction;
  field?: 'title' | 'content' | 'text';
}

export interface AcScanResult {
  decision: AcDecision;
  hits: AcMatchHit[];
  words: string[];
  sanitizedText: string;
}

export interface AcEvaluateResult {
  decision: AcDecision;
  hits: AcMatchHit[];
  words: string[];
  /** Internal admin-only summary (MUST NEVER be returned to regular users). */
  internalReason: string | null;
  sanitizedTitle: string;
  sanitizedContent: string;
}

export type CampusPatternCode = 'cn_mobile' | 'cn_id_card' | 'spam_diversion';

export interface CampusPatternHit {
  code: CampusPatternCode;
  category: 'privacy' | 'spam';
  action: 'review';
  /** Masked excerpt safe for admin audit logs (never exposes full ID/phone). */
  maskedSample: string;
}

export interface DuplicateSpamCheckParams {
  userId: string;
  content: string;
  scope?: string;
  /** Window duration in seconds (default 300 = 5 minutes). */
  windowSeconds?: number;
  /** Number of identical submissions allowed in window before flagging (default 1). */
  maxAllowed?: number;
  /** Minimum normalized character length to apply duplicate check (default 6). */
  minLength?: number;
}

export interface DuplicateSpamResult {
  isDuplicate: boolean;
  count: number;
  contentHash: string | null;
  skipped?: boolean;
}

export const VALID_CATEGORIES: ReadonlySet<string> = new Set<ForbiddenWordCategory>([
  'general',
  'spam',
  'abuse',
  'sensitive',
]);

export const VALID_ACTIONS: ReadonlySet<string> = new Set<ForbiddenWordAction>([
  'block',
  'review',
  'replace',
]);

const ACTION_PRIORITY: Record<AcDecision, number> = {
  pass: 0,
  replace: 1,
  review: 2,
  block: 3,
};

/**
 * Zero-width, BiDi overrides, control/format chars, combining marks, and invisible fillers
 * (U+3164, U+115F, U+1160, U+FFA0, U+2800). Preserves `\n`, `\r`, `\t`.
 */
export const ZERO_WIDTH_RE =
  /(?![\n\r\t])[\u115F\u1160\u17B4\u17B5\u180E\u200B-\u200F\u2028\u2029\u2060-\u206F\u2800\u3164\uFEFF\uFFA0\p{Cf}\p{Mn}\p{Cc}\p{Co}\p{Mc}\p{Me}]/gu;

/**
 * Separator characters stripped during collapsed matching.
 * Explicitly excludes `\n` and `\r` to prevent false positives across line breaks.
 */
const STRIP_SEP_SINGLE_RE = /^[ \t\f\v\p{P}\p{S}\p{Z}]$/u;
const STRIP_SEP_GLOBAL_RE = /[ \t\f\v\p{P}\p{S}\p{Z}]+/gu;

/**
 * Cyrillic & Greek homoglyph folding map (ported from v1.x `src/shared/moderation.js`
 * with extended common lookalikes).
 */
export const CONFUSABLE_MAP: Readonly<Record<string, string>> = {
  '\u0430': 'a', '\u0410': 'a', '\u03B1': 'a', '\u0391': 'a',
  '\u0432': 'b', '\u0412': 'b', '\u0392': 'b',
  '\u0441': 'c', '\u0421': 'c', '\u03F2': 'c',
  '\u0435': 'e', '\u0415': 'e', '\u0451': 'e', '\u0401': 'e', '\u03B5': 'e', '\u0395': 'e',
  '\u043D': 'h', '\u041D': 'h', '\u0397': 'h',
  '\u0456': 'i', '\u0406': 'i', '\u03B9': 'i', '\u0399': 'i',
  '\u0458': 'j', '\u0408': 'j',
  '\u043A': 'k', '\u041A': 'k', '\u03BA': 'k', '\u039A': 'k',
  '\u04CF': 'l', '\u04C0': 'l',
  '\u043C': 'm', '\u041C': 'm', '\u039C': 'm',
  '\u043E': 'o', '\u041E': 'o', '\u03BF': 'o', '\u039F': 'o',
  '\u0440': 'p', '\u0420': 'p', '\u03C1': 'p', '\u03A1': 'p',
  '\u0455': 's', '\u0405': 's',
  '\u0442': 't', '\u0422': 't', '\u03C4': 't', '\u03A4': 't',
  '\u0443': 'y', '\u0423': 'y', '\u03A5': 'y',
  '\u0445': 'x', '\u0425': 'x', '\u03C7': 'x', '\u03A7': 'x',
  '\u03BD': 'v', '\u0475': 'v', '\u0474': 'v',
  '\u0461': 'w', '\u03C9': 'w',
};

const CONFUSABLE_RE = new RegExp(`[${Object.keys(CONFUSABLE_MAP).join('')}]`, 'g');

/**
 * Curated high-frequency Traditional -> Simplified Chinese 1-to-1 character pairs
 * covering everyday campus writing, moderation, spam, privacy, and sensitive vocabulary.
 */
const TRAD_TO_SIMP_MAP = new Map<string, string>();
for (const pair of `
  學学 國国 體体 網网 機机 電电 話话 發发 廣广 賣卖 買买 寫写 課课 試试 賬账 帳帐 號号 碼码
  訊讯 聯联 繫系 單单 職职 賺赚 錢钱 賭赌 槍枪 殺杀 罵骂 賤贱 滾滚 廢废 醜丑 噁恶 惡恶 媽妈
  幹干 騷骚 黃黄 約约 開开 隱隐 證证 個个 這这 們们 說说 請请 進进 轉转 貸贷 詐诈 騙骗 藥药
  煙烟 違违 詞词 貼贴 評评 論论 舉举 報报 審审 刪删 師师 長长 園园 牆墙 圖图 書书 館馆 實实
  驗验 畢毕 業业 幫帮 費费 價价 絡络 諮咨 詢询 優优 紅红 現现 領领 掃扫 維维 鏈链 點点 擊击
  關关 註注 眾众 頻频 視视 遊游 戲戏 掛挂 輔辅 腳脚 盜盗 襲袭 極极 殘残 輕轻 樓楼 負负 謠谣
  誹诽 謗谤 洩泄 檔档 權权 際际 會会 來来 時时 對对 為为 過过 還还 從从 經经 當当 動动 頭头
  問问 題题 後后 裏里 裡里 見见 給给 讓让 無无 與与 區区 門门 間间 東东 車车 馬马 風风 飛飞
  魚鱼 鳥鸟 龍龙 萬万 億亿 兩两 專专 嚴严 喪丧 豐丰 臨临 麗丽 義义 樂乐 習习 鄉乡 亂乱 爭争
  於于 亞亚 產产 親亲 僅仅 僕仆 傳传 傷伤 倫伦 偽伪 餘余 俠侠 偵侦 側侧 僑侨 傑杰 備备 傢家
  債债 傾倾 償偿 儲储 兒儿 兌兑 黨党 蘭兰 興兴 養养 冊册 軍军 農农 衝冲 決决 況况 凍冻 淨净
  準准 涼凉 減减 幾几 鳳凤 憑凭 凱凯 劉刘 則则 剛刚 創创 別别 劑剂 劍剑 劇剧 勸劝 辦办 務务
  勵励 勁劲 勞劳 勢势 勳勋 匯汇 醫医 華华 協协 衛卫 卻却 廠厂 廳厅 歷历 厲厉 壓压 厭厌 廁厕
  參参 雙双 變变 敘叙 疊叠 葉叶 嘆叹 聽听 啟启 吳吴 員员 響响 啞哑 嘩哗 團团 圍围 圓圆 聖圣
  場场 塊块 堅坚 壇坛 壞坏 墊垫 墮堕 壯壮 聲声 殼壳 壺壶 處处 復复 夠够 夢梦 夾夹 奪夺 獎奖
  奮奋 婦妇 娛娱 嬰婴 孫孙 寧宁 寬宽 寵宠 寶宝 將将 尋寻 導导 爾尔 塵尘 層层 屬属 岡冈 島岛
  峽峡 嶺岭 幣币 帥帅 帶带 庫库 應应 異异 棄弃 張张 強强 彈弹 歸归 錄录 彥彦 徹彻 徵征 態态
  總总 戀恋 懇恳 惱恼 悶闷 慣惯 慶庆 憂忧 憲宪 憶忆 懷怀 懸悬 戰战 戶户 執执 擴扩 揚扬 換换
  損损 搖摇 搶抢 撲扑 擔担 據据 擠挤 擬拟 擺摆 擾扰 攝摄 攤摊 攬揽 敵敌 數数 斷断 舊旧 暢畅
  暫暂 曉晓 曆历 雜杂 條条 楊杨 構构 標标 樣样 樹树 橋桥 檢检 櫃柜 欄栏 歐欧 歡欢 歲岁 毀毁
  氣气 漢汉 沒没 溝沟 溫温 滅灭 滿满 漁渔 漲涨 漸渐 潔洁 潛潜 潤润 濃浓 濟济 濤涛 濫滥 濱滨
  灣湾 災灾 煩烦 熱热 燈灯 燒烧 營营 愛爱 爺爷 牘牍 牽牵 獨独 獄狱 獅狮 獵猎 獸兽 獻献 環环
  畫画 瘋疯 療疗 監监 盤盘 盧卢 睜睁 確确 礎础 禮礼 離离 種种 稱称 穩稳 積积 窮穷 竊窃 競竞
  筆笔 節节 範范 築筑 簡简 籌筹 簽签 籃篮 類类 級级 紀纪 純纯 紙纸 紛纷 細细 終终 組组 結结
  絕绝 統统 絲丝 綜综 綠绿 緊紧 線线 練练 縣县 縮缩 績绩 織织 繞绕 繪绘 繳缴 繼继 續续 羅罗
  罰罚 罷罢 聞闻 聰聪 肅肃 勝胜 腦脑 脫脱 臉脸 騰腾 臟脏 臺台 艦舰 蓋盖 藍蓝 藝艺 蘇苏 虛虚
  虧亏 蟲虫 裝装 補补 複复 褲裤 規规 覺觉 覽览 觀观 觸触 計计 討讨 訓训 記记 設设 許许 訴诉
  診诊 詩诗 該该 詳详 語语 誤误 誰谁 調调 談谈 諸诸 諾诺 謀谋 謂谓 講讲 謝谢 識识 譜谱 譯译
  議议 護护 讀读 讚赞 貝贝 貞贞 財财 貢贡 貨货 貧贫 貪贪 貫贯 責责 貴贵 貿贸 賀贺 資资 賠赔
  賞赏 賦赋 質质 賴赖 賽赛 贈赠 贊赞 贏赢 趕赶 趙赵 趨趋 躍跃 軌轨 軒轩 軟软 較较 載载 輛辆
  輝辉 輩辈 輪轮 輯辑 輸输 辭辞 辯辩 連连 週周 運运 達达 遙遥 遠远 適适 選选 遺遗 邊边 邏逻
  郵邮 鄭郑 鄰邻 釋释 針针 釣钓 銀银 銷销 鋪铺 鎖锁 錯错 錦锦 鍵键 鍾钟 鐘钟 鎮镇 鏡镜 鐵铁
  鑑鉴 閃闪 閉闭 閒闲 鬧闹 閣阁 閱阅 闆板 闊阔 隊队 陽阳 陰阴 陣阵 階阶 陸陆 陳陈 險险 隨随
  隻只 雞鸡 難难 雲云 靈灵 靜静 頁页 頂顶 項项 順顺 須须 預预 頗颇 額额 顏颜 願愿 顧顾 顯显
  飯饭 飲饮 飾饰 飽饱 餅饼 駐驻 駕驾 騎骑 驅驱 驚惊 髮发 鬱郁 魯鲁 鮮鲜 鳴鸣 鴨鸭 鴻鸿 齊齐
  齋斋 齒齿 齡龄 龜龟 姦奸 毆殴 綁绑 褻亵 販贩 脅胁 嚇吓 賄贿 賂赂 窺窥 蕩荡 髒脏 誘诱 癮瘾
`.trim().split(/\s+/)) {
  TRAD_TO_SIMP_MAP.set(pair[0], pair[1]);
}
const TRAD_TO_SIMP_RE = new RegExp(`[${[...TRAD_TO_SIMP_MAP.keys()].join('')}]`, 'g');

export function toSimplifiedChinese(str: string): string {
  return String(str ?? '').replace(TRAD_TO_SIMP_RE, ch => TRAD_TO_SIMP_MAP.get(ch)!);
}

export function foldConfusables(str: string): string {
  return String(str ?? '').replace(CONFUSABLE_RE, (ch) => CONFUSABLE_MAP[ch] ?? ch);
}

/**
 * Full normalization chain for text/word canonicalization:
 * NFKD (compatibility + canonical decomposition) -> Traditional-to-Simplified
 * -> Cyrillic/Greek confusable folding -> zero-width/invisible & combining-mark stripping -> lowercase.
 */
export function normalizeText(raw: string | null | undefined): string {
  const s = String(raw ?? '');
  if (!s) return '';
  const nfkd = s.normalize('NFKD');
  const simp = toSimplifiedChinese(nfkd);
  const folded = foldConfusables(simp);
  return folded.replace(ZERO_WIDTH_RE, '').toLowerCase();
}

export function normalizeWord(raw: string | null | undefined): string {
  return normalizeText(raw).trim();
}

function isPureShortAscii(word: string): boolean {
  return /^[a-z0-9_-]{1,3}$/i.test(word);
}

function isAsciiAlnumChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 97 && code <= 122) || // a-z
    (code >= 65 && code <= 90) // A-Z
  );
}

function isAsciiLetterChar(ch: string | undefined): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90);
}

/**
 * 短 ASCII 词的词边界校验。
 * - `allowDigitAdjacency`（规则本身含字母，如 `sb`）：仅相邻 ASCII 字母算越界，
 *   因此 `sb666` / `加sb123` 仍会命中，而 `absbc` 不会误判。
 * - 纯数字短规则（如 `110`）：保持严格字母数字边界，避免在长数字串中误报。
 */
function hasAsciiWordBoundaries(
  norm: string,
  start: number,
  end: number,
  allowDigitAdjacency: boolean,
): boolean {
  const prev = start > 0 ? norm[start - 1] : undefined;
  const next = end < norm.length ? norm[end] : undefined;
  if (allowDigitAdjacency) {
    return !isAsciiLetterChar(prev) && !isAsciiLetterChar(next);
  }
  return !isAsciiAlnumChar(prev) && !isAsciiAlnumChar(next);
}

interface MappedNormalized {
  norm: string;
  /** Original UTF-16 start offset for each char in `norm`. */
  starts?: number[];
  /** Original UTF-16 exclusive end offset for each char in `norm`. */
  ends?: number[];
  /** Separator-stripped text (retaining `\n` and `\r`). */
  collapsed: string;
  /** Index in `norm` for each char in `collapsed`. */
  collapsedToNorm?: number[];
}

/**
 * Builds both the normalized string and separator-collapsed string while maintaining
 * exact UTF-16 index mappings back into `orig`. Untouched characters (including ZWJ emoji)
 * are never altered during `replace`.
 */
function buildMappedNormalized(orig: string): MappedNormalized {
  // These ranges normalize one-to-one without contextual case folding, so offsets stay intact.
  if (!/[^\t\n\r\x20-\x7e\u3000-\u3002\u4e00-\u9fff\uff01-\uff5e]/.test(orig)) {
    const norm = normalizeText(orig);
    const collapsed = norm.replace(STRIP_SEP_GLOBAL_RE, '');
    if (norm === collapsed) return { norm, collapsed };
    const collapsedToNorm: number[] = [];
    // All occurrences of a separator are removed, so each retained character matches greedily.
    for (let i = 0; i < norm.length; i++) {
      if (norm[i] === collapsed[collapsedToNorm.length]) collapsedToNorm.push(i);
    }
    return { norm, collapsed, collapsedToNorm };
  }

  let norm = '';
  const starts: number[] = [];
  const ends: number[] = [];
  let collapsed = '';
  const collapsedToNorm: number[] = [];

  let idx = 0;
  for (const raw of orig) {
    // A single emoji or combining mark should not require NFKD for every ordinary character.
    const folded = /^[\t\n\r\x20-\x7e\u4e00-\u9fff]$/.test(raw)
      ? TRAD_TO_SIMP_MAP.get(raw) ?? raw.toLowerCase()
      : normalizeText(raw);
    for (const sym of folded) {
      if (!STRIP_SEP_SINGLE_RE.test(sym)) {
        collapsed += sym;
        for (let j = 0; j < sym.length; j++) collapsedToNorm.push(norm.length + j);
      }
      norm += sym;
      for (let j = 0; j < sym.length; j++) {
        starts.push(idx);
        ends.push(idx + raw.length);
      }
    }
    idx += raw.length;
  }

  return { norm, starts, ends, collapsed, collapsedToNorm };
}

interface CompiledPattern {
  ruleIndex: number;
  word: string;
  patternLen: number;
  category: ForbiddenWordCategory;
  action: ForbiddenWordAction;
  isShortAscii: boolean;
  /** 短 ASCII 规则含字母时允许与数字相邻（防止 `sb666` 绕过）。 */
  allowDigitAdjacency: boolean;
}

interface AcNode {
  children: Map<string, number>;
  fail: number;
  outputs: CompiledPattern[];
}

class AcTrie {
  private readonly nodes: AcNode[] = [{ children: new Map(), fail: 0, outputs: [] }];

  addPattern(pattern: string, meta: CompiledPattern): void {
    let state = 0;
    for (let i = 0; i < pattern.length; i += 1) {
      const ch = pattern[i];
      let next = this.nodes[state].children.get(ch);
      if (next === undefined) {
        next = this.nodes.length;
        this.nodes.push({ children: new Map(), fail: 0, outputs: [] });
        this.nodes[state].children.set(ch, next);
      }
      state = next;
    }
    this.nodes[state].outputs.push(meta);
  }

  build(): void {
    const queue = [...this.nodes[0].children.values()];

    let head = 0;
    while (head < queue.length) {
      const curr = queue[head++];
      for (const [ch, next] of this.nodes[curr].children.entries()) {
        let f = this.nodes[curr].fail;
        while (f !== 0 && !this.nodes[f].children.has(ch)) {
          f = this.nodes[f].fail;
        }
        const failTarget = this.nodes[f].children.get(ch) ?? 0;
        this.nodes[next].fail = failTarget;
        if (this.nodes[failTarget].outputs.length > 0) {
          this.nodes[next].outputs.push(...this.nodes[failTarget].outputs);
        }
        queue.push(next);
      }
    }
  }

  search(
    text: string,
    record: (pattern: CompiledPattern, start: number, end: number) => void,
    toNorm?: number[],
  ): void {
    if (this.nodes.length === 1) return;
    let state = 0;

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      while (state !== 0 && !this.nodes[state].children.has(ch)) {
        state = this.nodes[state].fail;
      }
      state = this.nodes[state].children.get(ch) ?? 0;

      for (const pattern of this.nodes[state].outputs) {
        const start = i + 1 - pattern.patternLen;
        record(pattern, toNorm ? toNorm[start] : start, (toNorm ? toNorm[i] : i) + 1);
      }
    }
  }
}

function applySpanReplacement(orig: string, ends: Uint32Array): string {
  let out = '';
  let cursor = 0;
  // Merge adjacent/overlapping replacements from all passes in original UTF-16 order.
  for (let i = 0; i < ends.length; i++) {
    if (!ends[i]) continue;
    if (!cursor || i > cursor) out += orig.slice(cursor, i) + '***';
    cursor = Math.max(cursor, ends[i]);
  }
  return out + orig.slice(cursor);
}

export interface AcScanOptions {
  /**
   * When true, also runs a newline-collapsed pass for `block`/`review` rules so
   * splitting a forbidden word with `\n`/`\r` (e.g. `刷\n单`) cannot bypass filtering.
   */
  collapseNewlines?: boolean;
}

/**
 * Compiled O(text_length) Aho-Corasick forbidden-word matcher supporting exact & collapsed
 * scanning, short-ASCII word boundary checks, and UTF-16 span-mapped `replace`.
 */
export class AcAutomaton {
  private readonly exactTrie = new AcTrie();
  private readonly collapsedTrie: AcTrie;
  public readonly ruleCount: number;

  constructor(rules: readonly ForbiddenWordRule[]) {
    const patterns: CompiledPattern[] = [];
    for (let idx = 0; idx < rules.length; idx += 1) {
      const rule = rules[idx];
      if (!rule || rule.isEnabled === false) continue;

      const word = rule.normalizedWord ? normalizeWord(rule.normalizedWord) : normalizeWord(rule.word);
      if (!word) continue;

      const action: ForbiddenWordAction = VALID_ACTIONS.has(rule.action ?? '')
        ? (rule.action as ForbiddenWordAction)
        : 'review';
      const category: ForbiddenWordCategory = VALID_CATEGORIES.has(rule.category ?? '')
        ? (rule.category as ForbiddenWordCategory)
        : 'general';
      const shortAscii = isPureShortAscii(word);
      const allowDigitAdjacency = shortAscii && /[a-z]/i.test(word);

      const pattern = {
        ruleIndex: idx,
        word,
        patternLen: word.length,
        category,
        action,
        isShortAscii: shortAscii,
        allowDigitAdjacency,
      };
      this.exactTrie.addPattern(word, pattern);
      patterns.push(pattern);
    }

    this.exactTrie.build();
    this.collapsedTrie = this.exactTrie;
    // Rules without separators and with at least two code units are identical in both tries.
    if (patterns.some(({ word }) => word.length < 2 || word.search(STRIP_SEP_GLOBAL_RE) >= 0)) {
      this.collapsedTrie = new AcTrie();
      for (const pattern of patterns) {
        const collapsed = pattern.word.replace(STRIP_SEP_GLOBAL_RE, '');
        if (collapsed.length < 2) continue;
        this.collapsedTrie.addPattern(collapsed, collapsed === pattern.word
          ? pattern : { ...pattern, patternLen: collapsed.length });
      }
      this.collapsedTrie.build();
    }
    this.ruleCount = patterns.length;
  }

  /**
   * Scans a single string in O(text_length), returning decision, unique rule hits,
   * and UTF-16 span-sanitized text (with ZWJ emoji preserved).
   */
  scan(
    text: string | null | undefined,
    field: 'title' | 'content' | 'text' = 'text',
    options?: AcScanOptions,
  ): AcScanResult {
    const orig = String(text ?? '');
    if (!orig || this.ruleCount === 0) {
      return { decision: 'pass', hits: [], words: [], sanitizedText: orig };
    }

    const mapped = buildMappedNormalized(orig);
    if (!mapped.norm) {
      return { decision: 'pass', hits: [], words: [], sanitizedText: orig };
    }

    const hitByRuleIndex = new Map<number, AcMatchHit>();
    let replaceEnds: Uint32Array | undefined;
    const state: { decision: AcDecision } = { decision: 'pass' };

    const recordMatch = (pattern: CompiledPattern, nStart: number, nEnd: number): void => {
      if (nStart < 0 || nEnd <= nStart || nEnd > mapped.norm.length) return;
      if (
        pattern.isShortAscii &&
        !hasAsciiWordBoundaries(mapped.norm, nStart, nEnd, pattern.allowDigitAdjacency)
      ) {
        return;
      }

      if (!hitByRuleIndex.has(pattern.ruleIndex)) {
        hitByRuleIndex.set(pattern.ruleIndex, {
          word: pattern.word,
          category: pattern.category,
          action: pattern.action,
          field,
        });
      }

      if (ACTION_PRIORITY[pattern.action] > ACTION_PRIORITY[state.decision]) {
        state.decision = pattern.action;
      }

      if (pattern.action === 'replace') {
        const origStart = mapped.starts?.[nStart] ?? nStart;
        const origEnd = mapped.ends?.[nEnd - 1] ?? nEnd;
        replaceEnds ??= new Uint32Array(orig.length);
        replaceEnds[origStart] = Math.max(replaceEnds[origStart], origEnd);
      }
    };

    this.exactTrie.search(mapped.norm, recordMatch);
    if (this.collapsedTrie !== this.exactTrie || mapped.collapsed !== mapped.norm) {
      this.collapsedTrie.search(mapped.collapsed, recordMatch, mapped.collapsedToNorm);
    }

    if (options?.collapseNewlines && state.decision !== 'block' && /[\r\n]/.test(mapped.collapsed)) {
      let noNl = '';
      const noNlToNorm: number[] = [];
      for (let i = 0; i < mapped.collapsed.length; i += 1) {
        const ch = mapped.collapsed[i];
        if (ch !== '\n' && ch !== '\r') {
          noNl += ch;
          noNlToNorm.push(mapped.collapsedToNorm?.[i] ?? i);
        }
      }
      this.collapsedTrie.search(noNl, recordMatch, noNlToNorm);
    }

    const hits = [...hitByRuleIndex.values()];
    const words = [...new Set(hits.map((h) => h.word))];
    const sanitizedText = replaceEnds ? applySpanReplacement(orig, replaceEnds) : orig;

    return {
      decision: state.decision,
      hits,
      words,
      sanitizedText,
    };
  }

  /**
   * Evaluates title + content together, computing aggregate decision and sanitized outputs.
   */
  evaluate(
    payload: { title?: string; content?: string } = {},
    options?: AcScanOptions,
  ): AcEvaluateResult {
    const titleRes = this.scan(payload.title ?? '', 'title', options);
    const contentRes = this.scan(payload.content ?? '', 'content', options);

    let decision: AcDecision = titleRes.decision;
    if (ACTION_PRIORITY[contentRes.decision] > ACTION_PRIORITY[decision]) {
      decision = contentRes.decision;
    }

    const hits: AcMatchHit[] = [...titleRes.hits, ...contentRes.hits];
    const words = [...new Set(hits.map((h) => h.word))];
    const internalReason =
      words.length > 0
        ? `命中违禁词：${words.slice(0, 5).join('、')}${words.length > 5 ? ' 等' : ''}`
        : null;

    return {
      decision,
      hits,
      words,
      internalReason,
      sanitizedTitle: titleRes.sanitizedText,
      sanitizedContent: contentRes.sanitizedText,
    };
  }
}

const AUTOMATON_LRU_MAX = 16;
const automatonBySignature = new Map<string, AcAutomaton>();

function buildRulesSignature(rules: readonly ForbiddenWordRule[]): string {
  const parts: string[] = [];
  for (let i = 0; i < rules.length; i += 1) {
    const r = rules[i];
    if (!r || r.isEnabled === false) continue;
    parts.push(`${r.normalizedWord ?? r.word}\x1f${r.category ?? ''}\x1f${r.action ?? ''}`);
  }
  const joined = parts.join('\x1e');
  return joined.length > 256 ? `${parts.length}:${sha256Hex(joined)}` : `${parts.length}:${joined}`;
}

export function compileForbiddenWords(rules: readonly ForbiddenWordRule[]): AcAutomaton {
  const sig = buildRulesSignature(rules);
  const cachedBySig = automatonBySignature.get(sig);
  if (cachedBySig) {
    // Refresh LRU recency
    automatonBySignature.delete(sig);
    automatonBySignature.set(sig, cachedBySig);
    return cachedBySig;
  }

  const automaton = new AcAutomaton(rules);
  if (automatonBySignature.size >= AUTOMATON_LRU_MAX) {
    const oldestSig = automatonBySignature.keys().next().value;
    if (oldestSig !== undefined) automatonBySignature.delete(oldestSig);
  }
  automatonBySignature.set(sig, automaton);
  return automaton;
}

export function evaluateForbiddenWords(
  rulesOrAutomaton: readonly ForbiddenWordRule[] | AcAutomaton,
  payload: { title?: string; content?: string } = {},
  options?: AcScanOptions,
): AcEvaluateResult {
  const automaton =
    rulesOrAutomaton instanceof AcAutomaton
      ? rulesOrAutomaton
      : compileForbiddenWords(rulesOrAutomaton);
  return automaton.evaluate(payload, options);
}

/* ==========================================================================
   Built-in Campus Regex Detectors (Phone / 18-Digit China ID / Spam Diversion)
   ========================================================================== */

const VALID_CHINA_PROVINCE_CODES = new Set([
  11, 12, 13, 14, 15,
  21, 22, 23,
  31, 32, 33, 34, 35, 36, 37,
  41, 42, 43, 44, 45, 46,
  50, 51, 52, 53, 54,
  61, 62, 63, 64, 65,
  71, 81, 82,
]);

const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2] as const;
const ID_CHECK_CODES = ['1', '0', 'X', '9', '8', '7', '6', '5', '4', '3', '2'] as const;

/**
 * Validates a Mainland China 18-digit Resident ID card number against:
 * 1. Provincial area code prefix
 * 2. Real Gregorian calendar date (including leap years)
 * 3. GB 11643-1999 / ISO 7064:1983.MOD 11-2 checksum digit
 */
export function isValidChinaIdCard(raw: string): boolean {
  const id = String(raw || '').trim().toUpperCase();
  if (!/^[1-9]\d{16}[0-9X]$/.test(id)) return false;

  const prov = Number(id.slice(0, 2));
  if (!VALID_CHINA_PROVINCE_CODES.has(prov)) return false;

  const year = Number(id.slice(6, 10));
  const month = Number(id.slice(10, 12));
  const day = Number(id.slice(12, 14));
  if (year < 1900 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return false;
  }

  let sum = 0;
  for (let i = 0; i < 17; i += 1) {
    sum += Number(id[i]) * ID_WEIGHTS[i];
  }
  const expectedCheck = ID_CHECK_CODES[sum % 11];
  return id[17] === expectedCheck;
}

const CN_ID_CARD_CANDIDATE_RE =
  /(?<![0-9])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[0-9x](?![0-9])/gi;

const CN_ID_CARD_SEPARATED_RE =
  /(?<![0-9])[1-9](?:[^0-9a-z\r\n]{0,3}\d){16}[^0-9a-z\r\n]{0,3}[0-9x](?![0-9a-z])/gi;

const CN_MOBILE_RE = /(?<![0-9])1[3-9]\d(?:[- ]?\d{4}){2}(?![0-9])/g;

const CN_MOBILE_SEPARATED_RE =
  /(?<![0-9])1[3-9](?:[^0-9a-z\r\n]{0,3}\d){9}(?![0-9])/g;

// A timetable such as "13:30–15:20 在101" also yields eleven digits when
// collapsed. Only discount a complete pair of clock times with a separate room.
const TIME_RANGE_PREFIX_RE =
  /^1[3-9][:点时][0-5]\d分?\s*[-~–—至到]\s*(?:[01]\d|2[0-3])[:点时][0-5]\d\D{1,3}(?=\d{3}$)/u;

const SPAM_DIVERSION_PATTERNS: ReadonlyArray<RegExp> = [
  // 参加 / 增加 are not requests to add a contact. A platform name alone
  // (e.g. "微信号怎么改") needs a handle or a request to exchange details.
  /(?:(?<![参增])加|联系|私信|咨询|详情|同号|主页|滴滴|戳|找)(?:\s{0,6}(?:我|个|下|一下))?\s{0,6}(?:vx|v信|微信号?|威信|薇信|wechat|qq号?|扣扣|企鹅号?)/iu,
  /(?<![a-z0-9参增])加(?:[vq]|微(?!量|积分))(?![a-z0-9])|(?<![a-z0-9])v我(?![a-z0-9])/iu,
  /(?:留[下个]?|交换|求|给我|发我)(?:微信号|扣扣|企鹅号)|(?:微信号|扣扣|企鹅号)(?:私聊|私信|联系|同号|详聊|发我)/u,
  // Match the label only. Keep the handle out of maskedSample, and require
  // a separator or a non-letter in a handle joined to a Latin label (VxWorks).
  /(?:v信|微信号|威信|薇信|扣扣|企鹅号|qq号|qq群)(?=\s{0,6}(?:[:号=+]\s{0,6})?[a-z0-9_-]{4})/iu,
  /(?<![a-z0-9])(?:vx|wechat)(?=[\s:号=+]|[a-z]*[0-9_-])(?=\s{0,6}(?:[:号=+]\s{0,6})?[a-z0-9_-]{4})/iu,
  /(?<![a-z0-9])(?:vx|v信|微信号|扣扣|企鹅号)(?=\s{0,6}[:=+]\s{0,6}[a-z0-9_-]{3})/iu,
  // Disambiguate individual matches only: "线代考试，找人代考" must still match.
  /(?<!印)刷单(?!词|选题|元[测练])|刷课(?!程?表)/u,
  /(?<![线古近])代考(?!古)|在线代考(?!试)/u,
  /套现(?!代)|套现代[理办]/u,
  /(?:兼职日结|日结兼职|招代理|代理招募|代写论文|代写作业|替课|校园贷|裸贷|返现|帮点砍一刀|拉人进群|扫码领红包|高薪日结)/u,
];

function maskMobile(digits: string): string {
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
}

function maskIdCard(id: string): string {
  return `${id.slice(0, 6)}********${id.slice(-4).toUpperCase()}`;
}

/**
 * Runs built-in campus privacy & spam-diversion detectors over normalized text.
 */
export function detectCampusPatterns(text: string | null | undefined): CampusPatternHit[] {
  const raw = String(text ?? '');
  if (!raw) return [];

  const norm = normalizeText(raw);
  if (!norm) return [];

  const hits: CampusPatternHit[] = [];
  const validIdRanges: Array<[number, number]> = [];

  // 1. 18-digit China ID card (contiguous & separator-obfuscated, with strict checksum validation)
  let idFound = false;
  const checkIdRegex = (re: RegExp): void => {
    re.lastIndex = 0;
    let idMatch: RegExpExecArray | null;
    while ((idMatch = re.exec(norm)) !== null) {
      const stripped = idMatch[0].replace(/[^0-9xX]/g, '');
      if (stripped.length === 18 && isValidChinaIdCard(stripped)) {
        validIdRanges.push([idMatch.index, idMatch.index + idMatch[0].length]);
        if (!idFound) {
          hits.push({
            code: 'cn_id_card',
            category: 'privacy',
            action: 'review',
            maskedSample: maskIdCard(stripped),
          });
          idFound = true;
        }
      }
    }
  };
  checkIdRegex(CN_ID_CARD_CANDIDATE_RE);
  checkIdRegex(CN_ID_CARD_SEPARATED_RE);

  // 2. Mainland China mobile numbers (contiguous & separator-obfuscated, skipping validated ID ranges)
  let mobileFound = false;
  const checkMobileRegex = (re: RegExp): void => {
    if (mobileFound) return;
    re.lastIndex = 0;
    let mobileMatch: RegExpExecArray | null;
    while ((mobileMatch = re.exec(norm)) !== null) {
      const start = mobileMatch.index;
      const timetable = TIME_RANGE_PREFIX_RE.exec(mobileMatch[0]);
      if (timetable) {
        // The final three digits may also start a separately formatted phone.
        re.lastIndex = start + timetable[0].length;
        continue;
      }
      const end = start + mobileMatch[0].length;
      const overlapsId = validIdRanges.some(([s, e]) => start < e && end > s);
      if (overlapsId) continue;

      const digits = mobileMatch[0].replace(/[^0-9]/g, '');
      if (digits.length === 11 && /^1[3-9]\d{9}$/.test(digits)) {
        hits.push({
          code: 'cn_mobile',
          category: 'privacy',
          action: 'review',
          maskedSample: maskMobile(digits),
        });
        mobileFound = true;
        break;
      }
    }
  };
  checkMobileRegex(CN_MOBILE_RE);
  checkMobileRegex(CN_MOBILE_SEPARATED_RE);

  // 3. WeChat / QQ / campus spam diversion variants (also checking newline-collapsed text)
  const collapsed = norm.replace(STRIP_SEP_GLOBAL_RE, '');
  const collapsedNoNewlines = collapsed.replace(/[\r\n]+/g, '');
  let spamSample: string | null = null;
  for (const re of SPAM_DIVERSION_PATTERNS) {
    const m = re.exec(norm) ?? re.exec(collapsed) ?? re.exec(collapsedNoNewlines);
    if (m) {
      spamSample = m[0].slice(0, 24);
      break;
    }
  }
  if (spamSample) {
    hits.push({
      code: 'spam_diversion',
      category: 'spam',
      action: 'review',
      maskedSample: spamSample,
    });
  }

  return hits;
}

const EXTERNAL_URL_RE =
  /(?:https?:\/\/[^\s<>"'`]+)|(?:(?<![a-z0-9:/])\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>"'`]*)?)|(?:(?<![a-z0-9@])www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+)|(?:(?<![a-z0-9@/.])[a-z0-9-]{2,}\.(?:com|cn|net|org|io|top|xyz|me|cc|tv|gg|vip|shop|club|site|online|app|dev|ly|co|ai|icu|hk|ru|to|link)(?:\/[^\s<>"'`]*)?(?![a-z0-9-]))/gi;

/**
 * Detects whether text contains external URLs (used by `strict_anon` moderation policy).
 */
export function hasExternalLinks(
  text: string | null | undefined,
  ownSiteHostname?: string,
): boolean {
  // Separate prose and Markdown delimiters before scanning, so a site URL
  // cannot absorb the next link. Keep dots inside domain names (校园。中国).
  const normalized = normalizeText(text)
    .replace(/[(),;!、【】《》“”‘’]/g, ' ')
    .replace(/[.。](?=\s|$|https?:\/\/)/g, ' ');
  if (!normalized) return false;

  const ownHost = ownSiteHostname?.trim().toLowerCase();
  EXTERNAL_URL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EXTERNAL_URL_RE.exec(normalized)) !== null) {
    const candidate = m[0];
    if (ownHost) {
      try {
        const urlStr = /^https?:\/\//i.test(candidate)
          ? candidate
          : candidate.startsWith('//')
            ? `https:${candidate}`
            : `https://${candidate}`;
        const parsed = new URL(urlStr);
        if (parsed.hostname.toLowerCase() === ownHost) continue;
      } catch {
        // treat unparseable match as external
      }
    }
    return true;
  }
  return false;
}

/**
 * Detects repeated identical submissions by the same user within a 5-minute KV window.
 */
export async function checkDuplicateSpam(
  kv: KvStore | null | undefined,
  params: DuplicateSpamCheckParams,
): Promise<DuplicateSpamResult> {
  const minLength = params.minLength ?? 6;
  const windowSeconds = Math.max(10, Math.floor(params.windowSeconds ?? 300));
  const maxAllowed = Math.max(1, Math.floor(params.maxAllowed ?? 1));
  const scope = params.scope ?? 'content';

  const normalized = normalizeText(params.content).replace(/[\s\p{P}\p{S}]+/gu, '');
  if (!kv || !params.userId || normalized.length < minLength) {
    return { isDuplicate: false, count: 0, contentHash: null, skipped: true };
  }

  const contentHash = sha256Hex(normalized);
  const key = `mod:dup:${scope}:${params.userId}:${contentHash.slice(0, 24)}`;
  const count = await kv.incrWithTtl(key, windowSeconds, 1);

  return {
    isDuplicate: count > maxAllowed,
    count,
    contentHash,
  };
}
