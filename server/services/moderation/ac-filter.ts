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
const TRAD_TO_SIMP_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['學', '学'], ['國', '国'], ['體', '体'], ['網', '网'], ['機', '机'], ['電', '电'], ['話', '话'],
  ['發', '发'], ['廣', '广'], ['賣', '卖'], ['買', '买'], ['寫', '写'], ['課', '课'], ['試', '试'],
  ['賬', '账'], ['帳', '帐'], ['號', '号'], ['碼', '码'], ['訊', '讯'], ['聯', '联'], ['繫', '系'],
  ['單', '单'], ['職', '职'], ['賺', '赚'], ['錢', '钱'], ['賭', '赌'], ['槍', '枪'], ['殺', '杀'],
  ['罵', '骂'], ['賤', '贱'], ['滾', '滚'], ['廢', '废'], ['醜', '丑'], ['噁', '恶'], ['惡', '恶'],
  ['媽', '妈'], ['幹', '干'], ['騷', '骚'], ['黃', '黄'], ['約', '约'], ['開', '开'], ['隱', '隐'],
  ['證', '证'], ['個', '个'], ['這', '这'], ['們', '们'], ['說', '说'], ['請', '请'], ['進', '进'],
  ['轉', '转'], ['貸', '贷'], ['詐', '诈'], ['騙', '骗'], ['藥', '药'], ['煙', '烟'], ['違', '违'],
  ['詞', '词'], ['貼', '贴'], ['評', '评'], ['論', '论'], ['舉', '举'], ['報', '报'], ['審', '审'],
  ['刪', '删'], ['師', '师'], ['長', '长'], ['園', '园'], ['牆', '墙'], ['圖', '图'], ['書', '书'],
  ['館', '馆'], ['實', '实'], ['驗', '验'], ['畢', '毕'], ['業', '业'], ['幫', '帮'], ['費', '费'],
  ['價', '价'], ['絡', '络'], ['諮', '咨'], ['詢', '询'], ['優', '优'], ['紅', '红'], ['現', '现'],
  ['領', '领'], ['掃', '扫'], ['維', '维'], ['鏈', '链'], ['點', '点'], ['擊', '击'], ['關', '关'],
  ['註', '注'], ['眾', '众'], ['頻', '频'], ['視', '视'], ['遊', '游'], ['戲', '戏'], ['掛', '挂'],
  ['輔', '辅'], ['腳', '脚'], ['盜', '盗'], ['襲', '袭'], ['極', '极'], ['殘', '残'], ['輕', '轻'],
  ['樓', '楼'], ['負', '负'], ['謠', '谣'], ['誹', '诽'], ['謗', '谤'], ['洩', '泄'], ['檔', '档'],
  ['權', '权'], ['際', '际'], ['會', '会'], ['來', '来'], ['時', '时'], ['對', '对'], ['為', '为'],
  ['過', '过'], ['還', '还'], ['從', '从'], ['經', '经'], ['當', '当'], ['動', '动'], ['頭', '头'],
  ['問', '问'], ['題', '题'], ['後', '后'], ['裏', '里'], ['裡', '里'], ['見', '见'], ['給', '给'],
  ['讓', '让'], ['無', '无'], ['與', '与'], ['區', '区'], ['門', '门'], ['間', '间'], ['東', '东'],
  ['車', '车'], ['馬', '马'], ['風', '风'], ['飛', '飞'], ['魚', '鱼'], ['鳥', '鸟'], ['龍', '龙'],
  ['萬', '万'], ['億', '亿'], ['兩', '两'], ['專', '专'], ['嚴', '严'], ['喪', '丧'], ['豐', '丰'],
  ['臨', '临'], ['麗', '丽'], ['義', '义'], ['樂', '乐'], ['習', '习'], ['鄉', '乡'], ['亂', '乱'],
  ['爭', '争'], ['於', '于'], ['亞', '亚'], ['產', '产'], ['親', '亲'], ['僅', '仅'], ['僕', '仆'],
  ['傳', '传'], ['傷', '伤'], ['倫', '伦'], ['偽', '伪'], ['餘', '余'], ['俠', '侠'], ['偵', '侦'],
  ['側', '侧'], ['僑', '侨'], ['傑', '杰'], ['備', '备'], ['傢', '家'], ['債', '债'], ['傾', '倾'],
  ['償', '偿'], ['儲', '储'], ['兒', '儿'], ['兌', '兑'], ['黨', '党'], ['蘭', '兰'], ['興', '兴'],
  ['養', '养'], ['冊', '册'], ['軍', '军'], ['農', '农'], ['衝', '冲'], ['決', '决'], ['況', '况'],
  ['凍', '冻'], ['淨', '净'], ['準', '准'], ['涼', '凉'], ['減', '减'], ['幾', '几'], ['鳳', '凤'],
  ['憑', '凭'], ['凱', '凯'], ['劉', '刘'], ['則', '则'], ['剛', '刚'], ['創', '创'], ['別', '别'],
  ['劑', '剂'], ['劍', '剑'], ['劇', '剧'], ['勸', '劝'], ['辦', '办'], ['務', '务'], ['勵', '励'],
  ['勁', '劲'], ['勞', '劳'], ['勢', '势'], ['勳', '勋'], ['匯', '汇'], ['醫', '医'], ['華', '华'],
  ['協', '协'], ['衛', '卫'], ['卻', '却'], ['廠', '厂'], ['廳', '厅'], ['歷', '历'], ['厲', '厉'],
  ['壓', '压'], ['厭', '厌'], ['廁', '厕'], ['參', '参'], ['雙', '双'], ['變', '变'], ['敘', '叙'],
  ['疊', '叠'], ['葉', '叶'], ['嘆', '叹'], ['聽', '听'], ['啟', '启'], ['吳', '吴'], ['員', '员'],
  ['響', '响'], ['啞', '哑'], ['嘩', '哗'], ['團', '团'], ['圍', '围'], ['圓', '圆'], ['聖', '圣'],
  ['場', '场'], ['塊', '块'], ['堅', '坚'], ['壇', '坛'], ['壞', '坏'], ['墊', '垫'], ['墮', '堕'],
  ['壯', '壮'], ['聲', '声'], ['殼', '壳'], ['壺', '壶'], ['處', '处'], ['復', '复'], ['夠', '够'],
  ['夢', '梦'], ['夾', '夹'], ['奪', '夺'], ['獎', '奖'], ['奮', '奋'], ['婦', '妇'], ['娛', '娱'],
  ['嬰', '婴'], ['孫', '孙'], ['寧', '宁'], ['寬', '宽'], ['寵', '宠'], ['寶', '宝'], ['將', '将'],
  ['尋', '寻'], ['導', '导'], ['爾', '尔'], ['塵', '尘'], ['層', '层'], ['屬', '属'], ['岡', '冈'],
  ['島', '岛'], ['峽', '峡'], ['嶺', '岭'], ['幣', '币'], ['帥', '帅'], ['帶', '带'], ['庫', '库'],
  ['應', '应'], ['異', '异'], ['棄', '弃'], ['張', '张'], ['強', '强'], ['彈', '弹'], ['歸', '归'],
  ['錄', '录'], ['彥', '彦'], ['徹', '彻'], ['徵', '征'], ['態', '态'], ['總', '总'], ['戀', '恋'],
  ['懇', '恳'], ['惱', '恼'], ['悶', '闷'], ['慣', '惯'], ['慶', '庆'], ['憂', '忧'], ['憲', '宪'],
  ['憶', '忆'], ['懷', '怀'], ['懸', '悬'], ['戰', '战'], ['戶', '户'], ['執', '执'], ['擴', '扩'],
  ['揚', '扬'], ['換', '换'], ['損', '损'], ['搖', '摇'], ['搶', '抢'], ['撲', '扑'], ['擔', '担'],
  ['據', '据'], ['擠', '挤'], ['擬', '拟'], ['擺', '摆'], ['擾', '扰'], ['攝', '摄'], ['攤', '摊'],
  ['攬', '揽'], ['敵', '敌'], ['數', '数'], ['斷', '断'], ['舊', '旧'], ['暢', '畅'], ['暫', '暂'],
  ['曉', '晓'], ['曆', '历'], ['雜', '杂'], ['條', '条'], ['楊', '杨'], ['構', '构'], ['標', '标'],
  ['樣', '样'], ['樹', '树'], ['橋', '桥'], ['檢', '检'], ['櫃', '柜'], ['欄', '栏'], ['歐', '欧'],
  ['歡', '欢'], ['歲', '岁'], ['毀', '毁'], ['氣', '气'], ['漢', '汉'], ['沒', '没'], ['溝', '沟'],
  ['溫', '温'], ['滅', '灭'], ['滿', '满'], ['漁', '渔'], ['漲', '涨'], ['漸', '渐'], ['潔', '洁'],
  ['潛', '潜'], ['潤', '润'], ['濃', '浓'], ['濟', '济'], ['濤', '涛'], ['濫', '滥'], ['濱', '滨'],
  ['灣', '湾'], ['災', '灾'], ['煩', '烦'], ['熱', '热'], ['燈', '灯'], ['燒', '烧'], ['營', '营'],
  ['愛', '爱'], ['爺', '爷'], ['牘', '牍'], ['牽', '牵'], ['獨', '独'], ['獄', '狱'], ['獅', '狮'],
  ['獵', '猎'], ['獸', '兽'], ['獻', '献'], ['環', '环'], ['畫', '画'], ['瘋', '疯'], ['療', '疗'],
  ['監', '监'], ['盤', '盘'], ['盧', '卢'], ['睜', '睁'], ['確', '确'], ['礎', '础'], ['禮', '礼'],
  ['離', '离'], ['種', '种'], ['稱', '称'], ['穩', '稳'], ['積', '积'], ['窮', '穷'], ['竊', '窃'],
  ['競', '竞'], ['筆', '笔'], ['節', '节'], ['範', '范'], ['築', '筑'], ['簡', '简'], ['籌', '筹'],
  ['簽', '签'], ['籃', '篮'], ['類', '类'], ['級', '级'], ['紀', '纪'], ['純', '纯'], ['紙', '纸'],
  ['紛', '纷'], ['細', '细'], ['終', '终'], ['組', '组'], ['結', '结'], ['絕', '绝'], ['統', '统'],
  ['絲', '丝'], ['綜', '综'], ['綠', '绿'], ['緊', '紧'], ['線', '线'], ['練', '练'], ['縣', '县'],
  ['縮', '缩'], ['績', '绩'], ['織', '织'], ['繞', '绕'], ['繪', '绘'], ['繳', '缴'], ['繼', '继'],
  ['續', '续'], ['羅', '罗'], ['罰', '罚'], ['罷', '罢'], ['聞', '闻'], ['聰', '聪'], ['肅', '肃'],
  ['勝', '胜'], ['腦', '脑'], ['脫', '脱'], ['臉', '脸'], ['騰', '腾'], ['臟', '脏'], ['臺', '台'],
  ['艦', '舰'], ['蓋', '盖'], ['藍', '蓝'], ['藝', '艺'], ['蘇', '苏'], ['虛', '虚'], ['虧', '亏'],
  ['蟲', '虫'], ['裝', '装'], ['補', '补'], ['複', '复'], ['褲', '裤'], ['規', '规'], ['覺', '觉'],
  ['覽', '览'], ['觀', '观'], ['觸', '触'], ['計', '计'], ['討', '讨'], ['訓', '训'], ['記', '记'],
  ['設', '设'], ['許', '许'], ['訴', '诉'], ['診', '诊'], ['詩', '诗'], ['該', '该'], ['詳', '详'],
  ['語', '语'], ['誤', '误'], ['誰', '谁'], ['調', '调'], ['談', '谈'], ['諸', '诸'], ['諾', '诺'],
  ['謀', '谋'], ['謂', '谓'], ['講', '讲'], ['謝', '谢'], ['識', '识'], ['譜', '谱'], ['譯', '译'],
  ['議', '议'], ['護', '护'], ['讀', '读'], ['讚', '赞'], ['貝', '贝'], ['貞', '贞'], ['財', '财'],
  ['貢', '贡'], ['貨', '货'], ['貧', '贫'], ['貪', '贪'], ['貫', '贯'], ['責', '责'], ['貴', '贵'],
  ['貿', '贸'], ['賀', '贺'], ['資', '资'], ['賠', '赔'], ['賞', '赏'], ['賦', '赋'], ['質', '质'],
  ['賴', '赖'], ['賽', '赛'], ['贈', '赠'], ['贊', '赞'], ['贏', '赢'], ['趕', '赶'], ['趙', '赵'],
  ['趨', '趋'], ['躍', '跃'], ['軌', '轨'], ['軒', '轩'], ['軟', '软'], ['較', '较'], ['載', '载'],
  ['輛', '辆'], ['輝', '辉'], ['輩', '辈'], ['輪', '轮'], ['輯', '辑'], ['輸', '输'], ['辭', '辞'],
  ['辯', '辩'], ['連', '连'], ['週', '周'], ['運', '运'], ['達', '达'], ['遙', '遥'], ['遠', '远'],
  ['適', '适'], ['選', '选'], ['遺', '遗'], ['邊', '边'], ['邏', '逻'], ['郵', '邮'], ['鄭', '郑'],
  ['鄰', '邻'], ['釋', '释'], ['針', '针'], ['釣', '钓'], ['銀', '银'], ['銷', '销'], ['鋪', '铺'],
  ['鎖', '锁'], ['錯', '错'], ['錦', '锦'], ['鍵', '键'], ['鍾', '钟'], ['鐘', '钟'], ['鎮', '镇'],
  ['鏡', '镜'], ['鐵', '铁'], ['鑑', '鉴'], ['閃', '闪'], ['閉', '闭'], ['閒', '闲'], ['鬧', '闹'],
  ['閣', '阁'], ['閱', '阅'], ['闆', '板'], ['闊', '阔'], ['隊', '队'], ['陽', '阳'], ['陰', '阴'],
  ['陣', '阵'], ['階', '阶'], ['陸', '陆'], ['陳', '陈'], ['險', '险'], ['隨', '随'], ['隻', '只'],
  ['雞', '鸡'], ['難', '难'], ['雲', '云'], ['靈', '灵'], ['靜', '静'], ['頁', '页'], ['頂', '顶'],
  ['項', '项'], ['順', '顺'], ['須', '须'], ['預', '预'], ['頗', '颇'], ['額', '额'], ['顏', '颜'],
  ['願', '愿'], ['顧', '顾'], ['顯', '显'], ['飯', '饭'], ['飲', '饮'], ['飾', '饰'], ['飽', '饱'],
  ['餅', '饼'], ['駐', '驻'], ['駕', '驾'], ['騎', '骑'], ['驅', '驱'], ['驚', '惊'], ['髮', '发'],
  ['鬱', '郁'], ['魯', '鲁'], ['鮮', '鲜'], ['鳴', '鸣'], ['鴨', '鸭'], ['鴻', '鸿'], ['齊', '齐'],
  ['齋', '斋'], ['齒', '齿'], ['齡', '龄'], ['龜', '龟'],
  ['姦', '奸'], ['毆', '殴'], ['綁', '绑'], ['褻', '亵'], ['販', '贩'], ['脅', '胁'], ['嚇', '吓'],
  ['賄', '贿'], ['賂', '赂'], ['窺', '窥'], ['蕩', '荡'], ['髒', '脏'], ['誘', '诱'], ['癮', '瘾'],
];

const TRAD_TO_SIMP_MAP = new Map<string, string>(TRAD_TO_SIMP_PAIRS);

export function toSimplifiedChinese(str: string): string {
  const input = String(str ?? '');
  if (!input) return '';
  let out = '';
  let changed = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const mapped = TRAD_TO_SIMP_MAP.get(ch);
    if (mapped !== undefined) {
      out += mapped;
      changed = true;
    } else {
      out += ch;
    }
  }
  return changed ? out : input;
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
  starts: number[];
  /** Original UTF-16 exclusive end offset for each char in `norm`. */
  ends: number[];
  /** Separator-stripped text (retaining `\n` and `\r`). */
  collapsed: string;
  /** Index in `norm` for each char in `collapsed`. */
  collapsedToNorm: number[];
}

/**
 * Builds both the normalized string and separator-collapsed string while maintaining
 * exact UTF-16 index mappings back into `orig`. Untouched characters (including ZWJ emoji)
 * are never altered during `replace`.
 */
function buildMappedNormalized(orig: string): MappedNormalized {
  let norm = '';
  const starts: number[] = [];
  const ends: number[] = [];
  let collapsed = '';
  const collapsedToNorm: number[] = [];

  let idx = 0;
  while (idx < orig.length) {
    const cp = orig.codePointAt(idx)!;
    const charLen = cp > 0xffff ? 2 : 1;
    const rawChar = orig.slice(idx, idx + charLen);

    const nfkd = rawChar.normalize('NFKD');
    const simp = toSimplifiedChinese(nfkd);
    const folded = foldConfusables(simp).replace(ZERO_WIDTH_RE, '').toLowerCase();

    if (folded) {
      for (const sym of folded) {
        const isSep = STRIP_SEP_SINGLE_RE.test(sym);
        for (let j = 0; j < sym.length; j += 1) {
          const ch = sym[j];
          const normIdx = norm.length;
          norm += ch;
          starts.push(idx);
          ends.push(idx + charLen);

          if (!isSep) {
            collapsed += ch;
            collapsedToNorm.push(normIdx);
          }
        }
      }
    }
    idx += charLen;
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

interface AcRawMatch {
  pattern: CompiledPattern;
  start: number;
  end: number;
}

class AcTrie {
  private readonly nodes: AcNode[] = [{ children: new Map(), fail: 0, outputs: [] }];
  private finalized = false;
  private patternCount = 0;

  get size(): number {
    return this.patternCount;
  }

  addPattern(pattern: string, meta: CompiledPattern): void {
    if (!pattern) return;
    this.finalized = false;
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
    this.patternCount += 1;
  }

  build(): void {
    if (this.finalized) return;
    const queue: number[] = [];
    for (const child of this.nodes[0].children.values()) {
      this.nodes[child].fail = 0;
      queue.push(child);
    }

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
    this.finalized = true;
  }

  search(text: string): AcRawMatch[] {
    if (this.patternCount === 0 || !text) return [];
    if (!this.finalized) this.build();

    const matches: AcRawMatch[] = [];
    let state = 0;

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i];
      while (state !== 0 && !this.nodes[state].children.has(ch)) {
        state = this.nodes[state].fail;
      }
      state = this.nodes[state].children.get(ch) ?? 0;

      const outputs = this.nodes[state].outputs;
      if (outputs.length > 0) {
        const end = i + 1;
        for (let k = 0; k < outputs.length; k += 1) {
          const pattern = outputs[k];
          matches.push({
            pattern,
            start: end - pattern.patternLen,
            end,
          });
        }
      }
    }

    return matches;
  }
}

function mergeSpans(spans: Array<[number, number]>): Array<[number, number]> {
  if (spans.length === 0) return [];
  const sorted = [...spans].sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of sorted) {
    if (merged.length === 0 || s > merged[merged.length - 1][1]) {
      merged.push([s, e]);
    } else if (e > merged[merged.length - 1][1]) {
      merged[merged.length - 1][1] = e;
    }
  }
  return merged;
}

function applySpanReplacement(orig: string, spans: Array<[number, number]>): string {
  if (spans.length === 0) return orig;
  const merged = mergeSpans(spans);
  let out = '';
  let cursor = 0;
  for (const [s, e] of merged) {
    out += orig.slice(cursor, s);
    out += '***';
    cursor = e;
  }
  out += orig.slice(cursor);
  return out;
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
  private readonly collapsedTrie = new AcTrie();
  public readonly ruleCount: number;

  constructor(rules: readonly ForbiddenWordRule[]) {
    let added = 0;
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

      this.exactTrie.addPattern(word, {
        ruleIndex: idx,
        word,
        patternLen: word.length,
        category,
        action,
        isShortAscii: shortAscii,
        allowDigitAdjacency,
      });

      const collapsedWord = word.replace(STRIP_SEP_GLOBAL_RE, '');
      if (collapsedWord.length >= 2) {
        this.collapsedTrie.addPattern(collapsedWord, {
          ruleIndex: idx,
          word,
          patternLen: collapsedWord.length,
          category,
          action,
          isShortAscii: shortAscii,
          allowDigitAdjacency,
        });
      }

      added += 1;
    }

    this.exactTrie.build();
    this.collapsedTrie.build();
    this.ruleCount = added;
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
    const replaceSpans: Array<[number, number]> = [];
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
        const origStart = mapped.starts[nStart];
        const origEnd = mapped.ends[nEnd - 1];
        if (Number.isInteger(origStart) && Number.isInteger(origEnd) && origEnd > origStart) {
          replaceSpans.push([origStart, origEnd]);
        }
      }
    };

    const exactMatches = this.exactTrie.search(mapped.norm);
    for (let i = 0; i < exactMatches.length; i += 1) {
      const m = exactMatches[i];
      recordMatch(m.pattern, m.start, m.end);
    }

    const collapsedMatches = this.collapsedTrie.search(mapped.collapsed);
    for (let i = 0; i < collapsedMatches.length; i += 1) {
      const m = collapsedMatches[i];
      const nStart = mapped.collapsedToNorm[m.start];
      const nEnd = mapped.collapsedToNorm[m.end - 1] + 1;
      recordMatch(m.pattern, nStart, nEnd);
    }

    if (options?.collapseNewlines && state.decision !== 'block' && /[\r\n]/.test(mapped.collapsed)) {
      let noNl = '';
      const noNlToNorm: number[] = [];
      for (let i = 0; i < mapped.collapsed.length; i += 1) {
        const ch = mapped.collapsed[i];
        if (ch !== '\n' && ch !== '\r') {
          noNl += ch;
          noNlToNorm.push(mapped.collapsedToNorm[i]);
        }
      }
      if (noNl) {
        const nlMatches = this.collapsedTrie.search(noNl);
        for (let i = 0; i < nlMatches.length; i += 1) {
          const m = nlMatches[i];
          if (m.pattern.action !== 'block' && m.pattern.action !== 'review') continue;
          const nStart = noNlToNorm[m.start];
          const nEnd = noNlToNorm[m.end - 1] + 1;
          recordMatch(m.pattern, nStart, nEnd);
        }
      }
    }

    const hits = [...hitByRuleIndex.values()];
    const words = [...new Set(hits.map((h) => h.word))];
    const sanitizedText =
      replaceSpans.length > 0 ? applySpanReplacement(orig, replaceSpans) : orig;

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

const automatonCache = new WeakMap<readonly ForbiddenWordRule[], AcAutomaton>();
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
  const cachedByRef = automatonCache.get(rules);
  if (cachedByRef) return cachedByRef;

  const sig = buildRulesSignature(rules);
  const cachedBySig = automatonBySignature.get(sig);
  if (cachedBySig) {
    // Refresh LRU recency
    automatonBySignature.delete(sig);
    automatonBySignature.set(sig, cachedBySig);
    automatonCache.set(rules, cachedBySig);
    return cachedBySig;
  }

  const automaton = new AcAutomaton(rules);
  if (automatonBySignature.size >= AUTOMATON_LRU_MAX) {
    const oldestSig = automatonBySignature.keys().next().value;
    if (oldestSig !== undefined) automatonBySignature.delete(oldestSig);
  }
  automatonBySignature.set(sig, automaton);
  automatonCache.set(rules, automaton);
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
  /(?<![0-9])[1-9](?:[\s.\-/·•_~|]{0,3}\d){16}[\s.\-/·•_~|]{0,3}[0-9x](?![0-9a-z])/gi;

const CN_MOBILE_RE = /(?<![0-9])1[3-9]\d(?:[- ]?\d{4}){2}(?![0-9])/g;

const CN_MOBILE_SEPARATED_RE =
  /(?<![0-9])1[3-9](?:[\s.\-/·•_~|]{0,3}\d){9}(?![0-9])/g;

const SPAM_DIVERSION_PATTERNS: ReadonlyArray<RegExp> = [
  // Contact-add intent with WeChat/QQ/vx variants (bounded quantifiers prevent ReDoS)
  /(?:加|联系|私信|咨询|详情|同号|主页|滴滴|戳|找)(?:\s{0,6}(?:我|个|下|一下))?\s{0,6}(?:vx|v信|微信号?|威信|薇信|wechat|qq号?|扣扣|企鹅号?)/iu,
  /(?:vx|v信|微信号|威信|薇信|wechat|扣扣|企鹅号|qq号|qq群)\s{0,6}(?:[:：号=+]\s{0,6})?[a-z0-9_-]{4,}/iu,
  /(?<![a-z0-9])(?:vx|v信)\s{0,6}[:：=+]\s{0,6}[a-z0-9_-]{3,}/iu,
  /(?<![a-z0-9])(?:加v|加微|加q|v我|微信号|扣扣|企鹅号)(?![a-z0-9])/iu,
  // Common campus spam / gray-market keywords
  /(?:刷单|兼职日结|日结兼职|招代理|代理招募|刷课|代考|代写论文|代写作业|替课|校园贷|裸贷|套现|返现|帮点砍一刀|拉人进群|扫码领红包|高薪日结)/u,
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
  const normalized = normalizeText(text);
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
