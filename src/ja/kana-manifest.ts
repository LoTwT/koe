/**
 * Static Japanese (JA) beginner learning manifest:
 * - 46 seion hiragana laid out on the traditional 5x10 gojuon grid (with 4 empty slots)
 * - 60 high-frequency pure-seion real words unlocked as their constituent kana become "lit"
 *
 * Pure TypeScript (zero nsh/* or node:* dependencies) so it can be imported by
 * the NSH QuickJS app, Node.js test runner, and offline VOICEVOX audio pipeline scripts.
 */

export const JA_GRID_ROWS = 10 as const;
export const JA_GRID_COLS = 5 as const;
export const JA_SEION_COUNT = 46 as const;
export const JA_EMPTY_SLOT_COUNT = 4 as const;
export const JA_BEGINNER_WORD_COUNT = 60 as const;

export const JA_KANA_GROUPS = [
  "a",
  "ka",
  "sa",
  "ta",
  "na",
  "ha",
  "ma",
  "ya",
  "ra",
  "wa",
] as const;

export type JaKanaGroup = (typeof JA_KANA_GROUPS)[number];

export const JA_KANA_VOWEL_COLS = ["a", "i", "u", "e", "o"] as const;
export type JaKanaVowelCol = (typeof JA_KANA_VOWEL_COLS)[number];

export type JaWordTag =
  | "adj"
  | "animal"
  | "body"
  | "color"
  | "daily"
  | "emotion"
  | "food"
  | "nature"
  | "place"
  | "time"
  | "verb";

export interface JaKanaEntry {
  readonly id: string;
  readonly row: number;
  readonly col: number;
  readonly group: JaKanaGroup;
  readonly kana: string;
  readonly romaji: string;
  readonly katakanaRef: string;
  /** AquesTalk-style Katakana reading with accent mark (`'`) for VOICEVOX `/accent_phrases?is_kana=true`. */
  readonly voicevoxKana: string;
  readonly mnemonicHint: string;
  readonly audioAssetPath: string;
}

export interface JaKanaEmptySlot {
  readonly row: number;
  readonly col: number;
  readonly group: JaKanaGroup;
  readonly historicalRomaji: string;
}

export type JaKanaGridCell =
  | { readonly kind: "kana"; readonly entry: JaKanaEntry }
  | { readonly kind: "empty"; readonly slot: JaKanaEmptySlot };

export interface JaBeginnerWord {
  readonly id: string;
  readonly kana: string;
  readonly romaji: string;
  readonly meaningZh: string;
  readonly requiredKana: readonly string[];
  readonly audioAssetPath: string;
  readonly tag: JaWordTag;
  /** Optional AquesTalk-style override if OpenJTalk default pitch needs adjustment. */
  readonly voicevoxKana?: string;
}

export interface JaManifestValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

export const JA_KANA_EMPTY_SLOTS: readonly JaKanaEmptySlot[] = [
  { row: 7, col: 1, group: "ya", historicalRomaji: "yi" },
  { row: 7, col: 3, group: "ya", historicalRomaji: "ye" },
  { row: 9, col: 1, group: "wa", historicalRomaji: "wi" },
  { row: 9, col: 3, group: "wa", historicalRomaji: "we" },
];

export const JA_SEION_KANA: readonly JaKanaEntry[] = [
  // Row 0: a-group (あ行)
  {
    id: "ja:kana:a",
    row: 0,
    col: 0,
    group: "a",
    kana: "あ",
    romaji: "a",
    katakanaRef: "ア",
    voicevoxKana: "ア'",
    mnemonicHint: "口张大发“啊”，字形像“安”的草书（注意区别于 お 右上有一点）",
    audioAssetPath: "ja/kana/a.m4a",
  },
  {
    id: "ja:kana:i",
    row: 0,
    col: 1,
    group: "a",
    kana: "い",
    romaji: "i",
    katakanaRef: "イ",
    voicevoxKana: "イ'",
    mnemonicHint: "短促清脆发“衣”，左长右短像“以”的草书",
    audioAssetPath: "ja/kana/i.m4a",
  },
  {
    id: "ja:kana:u",
    row: 0,
    col: 2,
    group: "a",
    kana: "う",
    romaji: "u",
    katakanaRef: "ウ",
    voicevoxKana: "ウ'",
    mnemonicHint: "双唇放松不撅嘴的“乌”，字形像“宇”的顶部",
    audioAssetPath: "ja/kana/u.m4a",
  },
  {
    id: "ja:kana:e",
    row: 0,
    col: 3,
    group: "a",
    kana: "え",
    romaji: "e",
    katakanaRef: "エ",
    voicevoxKana: "エ'",
    mnemonicHint: "短发“诶”，字形像“衣”的草书或“元”字连笔",
    audioAssetPath: "ja/kana/e.m4a",
  },
  {
    id: "ja:kana:o",
    row: 0,
    col: 4,
    group: "a",
    kana: "お",
    romaji: "o",
    katakanaRef: "オ",
    voicevoxKana: "オ'",
    mnemonicHint: "圆唇发“哦”，像“於”的草书，右上角带一点以区分 あ",
    audioAssetPath: "ja/kana/o.m4a",
  },

  // Row 1: ka-group (か行)
  {
    id: "ja:kana:ka",
    row: 1,
    col: 0,
    group: "ka",
    kana: "か",
    romaji: "ka",
    katakanaRef: "カ",
    voicevoxKana: "カ'",
    mnemonicHint: "清音“卡”，像“加”字（力字旁加一点）",
    audioAssetPath: "ja/kana/ka.m4a",
  },
  {
    id: "ja:kana:ki",
    row: 1,
    col: 1,
    group: "ka",
    kana: "き",
    romaji: "ki",
    katakanaRef: "キ",
    voicevoxKana: "キ'",
    mnemonicHint: "发“ki”，两横一斜下带弧像一把钥匙（key），比 さ 多一横",
    audioAssetPath: "ja/kana/ki.m4a",
  },
  {
    id: "ja:kana:ku",
    row: 1,
    col: 2,
    group: "ka",
    kana: "く",
    romaji: "ku",
    katakanaRef: "ク",
    voicevoxKana: "ク'",
    mnemonicHint: "不撅嘴的“库”，一笔折角像鸟嘴或小于号 <",
    audioAssetPath: "ja/kana/ku.m4a",
  },
  {
    id: "ja:kana:ke",
    row: 1,
    col: 3,
    group: "ka",
    kana: "け",
    romaji: "ke",
    katakanaRef: "ケ",
    voicevoxKana: "ケ'",
    mnemonicHint: "发“ke”，左竖微弯右十字，源自“計”的草书",
    audioAssetPath: "ja/kana/ke.m4a",
  },
  {
    id: "ja:kana:ko",
    row: 1,
    col: 4,
    group: "ka",
    kana: "こ",
    romaji: "ko",
    katakanaRef: "コ",
    voicevoxKana: "コ'",
    mnemonicHint: "发“阔/ko”，上下两短弧像“己”的上下两笔",
    audioAssetPath: "ja/kana/ko.m4a",
  },

  // Row 2: sa-group (さ行)
  {
    id: "ja:kana:sa",
    row: 2,
    col: 0,
    group: "sa",
    kana: "さ",
    romaji: "sa",
    katakanaRef: "サ",
    voicevoxKana: "サ'",
    mnemonicHint: "发“撒”，只有一横（比 き 少一横），开口朝左与 ち 镜像相反",
    audioAssetPath: "ja/kana/sa.m4a",
  },
  {
    id: "ja:kana:shi",
    row: 2,
    col: 1,
    group: "sa",
    kana: "し",
    romaji: "shi",
    katakanaRef: "シ",
    voicevoxKana: "シ'",
    mnemonicHint: "读“西(shi)”，一笔竖弯像鱼钩（注意不是英语 si）",
    audioAssetPath: "ja/kana/shi.m4a",
  },
  {
    id: "ja:kana:su",
    row: 2,
    col: 2,
    group: "sa",
    kana: "す",
    romaji: "su",
    katakanaRef: "ス",
    voicevoxKana: "ス'",
    mnemonicHint: "接近“思(su)”但不撅嘴，源自“寸”字带一个小圈",
    audioAssetPath: "ja/kana/su.m4a",
  },
  {
    id: "ja:kana:se",
    row: 2,
    col: 3,
    group: "sa",
    kana: "せ",
    romaji: "se",
    katakanaRef: "セ",
    voicevoxKana: "セ'",
    mnemonicHint: "发“塞(se)”，源自“世”字少一竖",
    audioAssetPath: "ja/kana/se.m4a",
  },
  {
    id: "ja:kana:so",
    row: 2,
    col: 4,
    group: "sa",
    kana: "そ",
    romaji: "so",
    katakanaRef: "ソ",
    voicevoxKana: "ソ'",
    mnemonicHint: "发“索(so)”，一笔写成的 Z+C 曲线，源自“曽”",
    audioAssetPath: "ja/kana/so.m4a",
  },

  // Row 3: ta-group (た行)
  {
    id: "ja:kana:ta",
    row: 3,
    col: 0,
    group: "ta",
    kana: "た",
    romaji: "ta",
    katakanaRef: "タ",
    voicevoxKana: "タ'",
    mnemonicHint: "发“他(ta)”，左“十”右“こ”，像“太”的草书",
    audioAssetPath: "ja/kana/ta.m4a",
  },
  {
    id: "ja:kana:chi",
    row: 3,
    col: 1,
    group: "ta",
    kana: "ち",
    romaji: "chi",
    katakanaRef: "チ",
    voicevoxKana: "チ'",
    mnemonicHint: "读“七(chi)”，像数字 5，与 さ 开口方向相反",
    audioAssetPath: "ja/kana/chi.m4a",
  },
  {
    id: "ja:kana:tsu",
    row: 3,
    col: 2,
    group: "ta",
    kana: "つ",
    romaji: "tsu",
    katakanaRef: "ツ",
    voicevoxKana: "ツ'",
    mnemonicHint: "读“次(tsu)”，圆弧像海浪，比 う 少顶上一点",
    audioAssetPath: "ja/kana/tsu.m4a",
  },
  {
    id: "ja:kana:te",
    row: 3,
    col: 3,
    group: "ta",
    kana: "て",
    romaji: "te",
    katakanaRef: "テ",
    voicevoxKana: "テ'",
    mnemonicHint: "发“te”，像“天”的一笔连写，顶部平横接左弯弧",
    audioAssetPath: "ja/kana/te.m4a",
  },
  {
    id: "ja:kana:to",
    row: 3,
    col: 4,
    group: "ta",
    kana: "と",
    romaji: "to",
    katakanaRef: "ト",
    voicevoxKana: "ト'",
    mnemonicHint: "发“托(to)”，像脚趾(toe)上扎了一根小刺，源自“止”",
    audioAssetPath: "ja/kana/to.m4a",
  },

  // Row 4: na-group (な行)
  {
    id: "ja:kana:na",
    row: 4,
    col: 0,
    group: "na",
    kana: "な",
    romaji: "na",
    katakanaRef: "ナ",
    voicevoxKana: "ナ'",
    mnemonicHint: "发“那(na)”，源自“奈”，左上“十”+ 右上点 + 下方打结",
    audioAssetPath: "ja/kana/na.m4a",
  },
  {
    id: "ja:kana:ni",
    row: 4,
    col: 1,
    group: "na",
    kana: "に",
    romaji: "ni",
    katakanaRef: "ニ",
    voicevoxKana: "ニ'",
    mnemonicHint: "发“尼(ni)”，源自“仁”，左竖弯 + 右边一个 こ",
    audioAssetPath: "ja/kana/ni.m4a",
  },
  {
    id: "ja:kana:nu",
    row: 4,
    col: 2,
    group: "na",
    kana: "ぬ",
    romaji: "nu",
    katakanaRef: "ヌ",
    voicevoxKana: "ヌ'",
    mnemonicHint: "发“奴(nu)”，源自“奴”，尾部多打一个小圈以区别于 め",
    audioAssetPath: "ja/kana/nu.m4a",
  },
  {
    id: "ja:kana:ne",
    row: 4,
    col: 3,
    group: "na",
    kana: "ね",
    romaji: "ne",
    katakanaRef: "ネ",
    voicevoxKana: "ネ'",
    mnemonicHint: "发“内(ne)”，与 れ/わ 同源左竖，唯独 ね 结尾向内打圈",
    audioAssetPath: "ja/kana/ne.m4a",
  },
  {
    id: "ja:kana:no",
    row: 4,
    col: 4,
    group: "na",
    kana: "の",
    romaji: "no",
    katakanaRef: "ノ",
    voicevoxKana: "ノ'",
    mnemonicHint: "发“诺(no)”，源自“乃”，一笔绕圆像禁止标志“NO”",
    audioAssetPath: "ja/kana/no.m4a",
  },

  // Row 5: ha-group (は行)
  {
    id: "ja:kana:ha",
    row: 5,
    col: 0,
    group: "ha",
    kana: "は",
    romaji: "ha",
    katakanaRef: "ハ",
    voicevoxKana: "ハ'",
    mnemonicHint: "清音读“哈(ha)”（作助词时才读 wa），右侧只有一横以区别于 ほ",
    audioAssetPath: "ja/kana/ha.m4a",
  },
  {
    id: "ja:kana:hi",
    row: 5,
    col: 1,
    group: "ha",
    kana: "ひ",
    romaji: "hi",
    katakanaRef: "ヒ",
    voicevoxKana: "ヒ'",
    mnemonicHint: "发“hi”，一笔弧线像咧嘴大笑（hee-hee）",
    audioAssetPath: "ja/kana/hi.m4a",
  },
  {
    id: "ja:kana:fu",
    row: 5,
    col: 2,
    group: "ha",
    kana: "ふ",
    romaji: "fu",
    katakanaRef: "フ",
    voicevoxKana: "フ'",
    mnemonicHint: "双唇轻吹气发“fu”（不咬下唇），字形像富士山(Fuji)的轮廓",
    audioAssetPath: "ja/kana/fu.m4a",
  },
  {
    id: "ja:kana:he",
    row: 5,
    col: 3,
    group: "ha",
    kana: "へ",
    romaji: "he",
    katakanaRef: "ヘ",
    voicevoxKana: "ヘ'",
    mnemonicHint: "清音读“嘿(he)”（作方向助词时读 e），平片假名几乎同形像小山坡",
    audioAssetPath: "ja/kana/he.m4a",
  },
  {
    id: "ja:kana:ho",
    row: 5,
    col: 4,
    group: "ha",
    kana: "ほ",
    romaji: "ho",
    katakanaRef: "ホ",
    voicevoxKana: "ホ'",
    mnemonicHint: "发“豁(ho)”，比 は 右侧多一横（且竖画不出头）",
    audioAssetPath: "ja/kana/ho.m4a",
  },

  // Row 6: ma-group (ま行)
  {
    id: "ja:kana:ma",
    row: 6,
    col: 0,
    group: "ma",
    kana: "ま",
    romaji: "ma",
    katakanaRef: "マ",
    voicevoxKana: "マ'",
    mnemonicHint: "发“妈(ma)”，源自“末”，两横一竖底打结（区分于 ほ 无左竖）",
    audioAssetPath: "ja/kana/ma.m4a",
  },
  {
    id: "ja:kana:mi",
    row: 6,
    col: 1,
    group: "ma",
    kana: "み",
    romaji: "mi",
    katakanaRef: "ミ",
    voicevoxKana: "ミ'",
    mnemonicHint: "发“米(mi)”，像手写数字 21 连笔，源自“美”",
    audioAssetPath: "ja/kana/mi.m4a",
  },
  {
    id: "ja:kana:mu",
    row: 6,
    col: 2,
    group: "ma",
    kana: "む",
    romaji: "mu",
    katakanaRef: "ム",
    voicevoxKana: "ム'",
    mnemonicHint: "不撅嘴的“木(mu)”，左下打圈右带一点，像牛叫(moo)的牛头",
    audioAssetPath: "ja/kana/mu.m4a",
  },
  {
    id: "ja:kana:me",
    row: 6,
    col: 3,
    group: "ma",
    kana: "め",
    romaji: "me",
    katakanaRef: "メ",
    voicevoxKana: "メ'",
    mnemonicHint: "发“妹(me)”，源自“女”，结尾开放不打小圈以区别于 ぬ",
    audioAssetPath: "ja/kana/me.m4a",
  },
  {
    id: "ja:kana:mo",
    row: 6,
    col: 4,
    group: "ma",
    kana: "も",
    romaji: "mo",
    katakanaRef: "モ",
    voicevoxKana: "モ'",
    mnemonicHint: "发“摸(mo)”，源自“毛”，竖弯钩穿过两横",
    audioAssetPath: "ja/kana/mo.m4a",
  },

  // Row 7: ya-group (や行, cols 1 & 3 are traditional empty slots)
  {
    id: "ja:kana:ya",
    row: 7,
    col: 0,
    group: "ya",
    kana: "や",
    romaji: "ya",
    katakanaRef: "ヤ",
    voicevoxKana: "ヤ'",
    mnemonicHint: "发“呀(ya)”，源自“也”，上方加一点",
    audioAssetPath: "ja/kana/ya.m4a",
  },
  {
    id: "ja:kana:yu",
    row: 7,
    col: 2,
    group: "ya",
    kana: "ゆ",
    romaji: "yu",
    katakanaRef: "ユ",
    voicevoxKana: "ユ'",
    mnemonicHint: "发“优(yu)”，像一条小鱼或“由”字草书",
    audioAssetPath: "ja/kana/yu.m4a",
  },
  {
    id: "ja:kana:yo",
    row: 7,
    col: 4,
    group: "ya",
    kana: "よ",
    romaji: "yo",
    katakanaRef: "ヨ",
    voicevoxKana: "ヨ'",
    mnemonicHint: "发“哟(yo)”，竖下打结像悠悠球(yo-yo)",
    audioAssetPath: "ja/kana/yo.m4a",
  },

  // Row 8: ra-group (ら行)
  {
    id: "ja:kana:ra",
    row: 8,
    col: 0,
    group: "ra",
    kana: "ら",
    romaji: "ra",
    katakanaRef: "ラ",
    voicevoxKana: "ラ'",
    mnemonicHint: "轻弹舌读接近“拉(la/ra)”，像数字 5 带顶上一点（区分于 ち）",
    audioAssetPath: "ja/kana/ra.m4a",
  },
  {
    id: "ja:kana:ri",
    row: 8,
    col: 1,
    group: "ra",
    kana: "り",
    romaji: "ri",
    katakanaRef: "リ",
    voicevoxKana: "リ'",
    mnemonicHint: "轻弹舌读接近“里(li/ri)”，左短右长像“利”的立刀旁（区分于 い）",
    audioAssetPath: "ja/kana/ri.m4a",
  },
  {
    id: "ja:kana:ru",
    row: 8,
    col: 2,
    group: "ra",
    kana: "る",
    romaji: "ru",
    katakanaRef: "ル",
    voicevoxKana: "ル'",
    mnemonicHint: "轻弹舌读接近“路(lu/ru)”，结尾卷个小圆圈以区别于 ろ",
    audioAssetPath: "ja/kana/ru.m4a",
  },
  {
    id: "ja:kana:re",
    row: 8,
    col: 3,
    group: "ra",
    kana: "れ",
    romaji: "re",
    katakanaRef: "レ",
    voicevoxKana: "レ'",
    mnemonicHint: "轻弹舌读接近“勒(le/re)”，右笔向外翘起不内收（区别于 ね/わ）",
    audioAssetPath: "ja/kana/re.m4a",
  },
  {
    id: "ja:kana:ro",
    row: 8,
    col: 4,
    group: "ra",
    kana: "ろ",
    romaji: "ro",
    katakanaRef: "ロ",
    voicevoxKana: "ロ'",
    mnemonicHint: "轻弹舌读接近“洛(lo/ro)”，像数字 3，结尾无小圈以区别于 る",
    audioAssetPath: "ja/kana/ro.m4a",
  },

  // Row 9: wa-group (わ行 + 拨音ん + を)
  // Traditional empty slots remain at (9, 1) [wi] and (9, 3) [we];
  // `を` sits in col 4 (`o` vowel column, matching its /o/ pronunciation), while the
  // independent moraic nasal `ん` occupies the freed center slot at col 2 in this 5x10 chart.
  {
    id: "ja:kana:wa",
    row: 9,
    col: 0,
    group: "wa",
    kana: "わ",
    romaji: "wa",
    katakanaRef: "ワ",
    voicevoxKana: "ワ'",
    mnemonicHint: "发“哇(wa)”，右侧圆弧向内收拢但不打结（区别于 ね/れ）",
    audioAssetPath: "ja/kana/wa.m4a",
  },
  {
    id: "ja:kana:wo",
    row: 9,
    col: 4,
    group: "wa",
    kana: "を",
    romaji: "wo",
    katakanaRef: "ヲ",
    voicevoxKana: "オ'",
    mnemonicHint: "现代日语作宾语助词，实际发音同 お(o)，源自“遠”的草书",
    audioAssetPath: "ja/kana/wo.m4a",
  },
  {
    id: "ja:kana:n",
    row: 9,
    col: 2,
    group: "wa",
    kana: "ん",
    romaji: "n",
    katakanaRef: "ン",
    voicevoxKana: "ン'",
    mnemonicHint: "拨音“嗯(n)”，闭口鼻音占一拍，字形像手写字母 h（5×10 紧凑表置于 わ行中位）",
    audioAssetPath: "ja/kana/n.m4a",
  },
];

export const JA_BEGINNER_WORDS: readonly JaBeginnerWord[] = [
  // Pure a-group words (unlockable immediately from row 0!)
  {
    id: "ja:word:ai",
    kana: "あい",
    romaji: "ai",
    meaningZh: "爱",
    requiredKana: ["あ", "い"],
    audioAssetPath: "ja/words/ai.m4a",
    tag: "emotion",
  },
  {
    id: "ja:word:ao",
    kana: "あお",
    romaji: "ao",
    meaningZh: "蓝色",
    requiredKana: ["あ", "お"],
    audioAssetPath: "ja/words/ao.m4a",
    tag: "color",
  },
  {
    id: "ja:word:ie",
    kana: "いえ",
    romaji: "ie",
    meaningZh: "家、房子",
    requiredKana: ["い", "え"],
    audioAssetPath: "ja/words/ie.m4a",
    tag: "daily",
  },
  {
    id: "ja:word:ue",
    kana: "うえ",
    romaji: "ue",
    meaningZh: "上面",
    requiredKana: ["う", "え"],
    audioAssetPath: "ja/words/ue.m4a",
    tag: "place",
  },

  // Unlocked with ka-group
  {
    id: "ja:word:aka",
    kana: "あか",
    romaji: "aka",
    meaningZh: "红色",
    requiredKana: ["あ", "か"],
    audioAssetPath: "ja/words/aka.m4a",
    tag: "color",
  },
  {
    id: "ja:word:kao",
    kana: "かお",
    romaji: "kao",
    meaningZh: "脸",
    requiredKana: ["か", "お"],
    audioAssetPath: "ja/words/kao.m4a",
    tag: "body",
  },
  {
    id: "ja:word:eki",
    kana: "えき",
    romaji: "eki",
    meaningZh: "车站",
    requiredKana: ["え", "き"],
    audioAssetPath: "ja/words/eki.m4a",
    tag: "place",
  },
  {
    id: "ja:word:kaku",
    kana: "かく",
    romaji: "kaku",
    meaningZh: "写、画",
    requiredKana: ["か", "く"],
    audioAssetPath: "ja/words/kaku.m4a",
    tag: "verb",
  },
  {
    id: "ja:word:kiku",
    kana: "きく",
    romaji: "kiku",
    meaningZh: "听、询问",
    requiredKana: ["き", "く"],
    audioAssetPath: "ja/words/kiku.m4a",
    tag: "verb",
  },
  {
    id: "ja:word:koe",
    kana: "こえ",
    romaji: "koe",
    meaningZh: "声音",
    requiredKana: ["こ", "え"],
    audioAssetPath: "ja/words/koe.m4a",
    tag: "daily",
  },
  {
    id: "ja:word:aki",
    kana: "あき",
    romaji: "aki",
    meaningZh: "秋天",
    requiredKana: ["あ", "き"],
    audioAssetPath: "ja/words/aki.m4a",
    tag: "nature",
  },
  {
    id: "ja:word:koko",
    kana: "ここ",
    romaji: "koko",
    meaningZh: "这里",
    requiredKana: ["こ"],
    audioAssetPath: "ja/words/koko.m4a",
    tag: "place",
  },
  {
    id: "ja:word:kuuki",
    kana: "くうき",
    romaji: "kuuki",
    meaningZh: "空气",
    requiredKana: ["く", "う", "き"],
    audioAssetPath: "ja/words/kuuki.m4a",
    tag: "nature",
  },

  // Unlocked with sa-group
  {
    id: "ja:word:asa",
    kana: "あさ",
    romaji: "asa",
    meaningZh: "早晨",
    requiredKana: ["あ", "さ"],
    audioAssetPath: "ja/words/asa.m4a",
    tag: "time",
  },
  {
    id: "ja:word:sushi",
    kana: "すし",
    romaji: "sushi",
    meaningZh: "寿司",
    requiredKana: ["す", "し"],
    audioAssetPath: "ja/words/sushi.m4a",
    tag: "food",
  },
  {
    id: "ja:word:suki",
    kana: "すき",
    romaji: "suki",
    meaningZh: "喜欢",
    requiredKana: ["す", "き"],
    audioAssetPath: "ja/words/suki.m4a",
    tag: "emotion",
  },
  {
    id: "ja:word:kasa",
    kana: "かさ",
    romaji: "kasa",
    meaningZh: "雨伞",
    requiredKana: ["か", "さ"],
    audioAssetPath: "ja/words/kasa.m4a",
    tag: "daily",
  },
  {
    id: "ja:word:isu",
    kana: "いす",
    romaji: "isu",
    meaningZh: "椅子",
    requiredKana: ["い", "す"],
    audioAssetPath: "ja/words/isu.m4a",
    tag: "daily",
  },
  {
    id: "ja:word:ashi",
    kana: "あし",
    romaji: "ashi",
    meaningZh: "脚、腿",
    requiredKana: ["あ", "し"],
    audioAssetPath: "ja/words/ashi.m4a",
    tag: "body",
  },
  {
    id: "ja:word:sekai",
    kana: "せかい",
    romaji: "sekai",
    meaningZh: "世界",
    requiredKana: ["せ", "か", "い"],
    audioAssetPath: "ja/words/sekai.m4a",
    tag: "daily",
  },
  {
    id: "ja:word:okashi",
    kana: "おかし",
    romaji: "okashi",
    meaningZh: "点心、零食",
    requiredKana: ["お", "か", "し"],
    audioAssetPath: "ja/words/okashi.m4a",
    tag: "food",
  },

  // Unlocked with ta-group
  {
    id: "ja:word:uta",
    kana: "うた",
    romaji: "uta",
    meaningZh: "歌、歌曲",
    requiredKana: ["う", "た"],
    audioAssetPath: "ja/words/uta.m4a",
    tag: "daily",
  },
  {
    id: "ja:word:kuchi",
    kana: "くち",
    romaji: "kuchi",
    meaningZh: "嘴",
    requiredKana: ["く", "ち"],
    audioAssetPath: "ja/words/kuchi.m4a",
    tag: "body",
  },
  {
    id: "ja:word:shita",
    kana: "した",
    romaji: "shita",
    meaningZh: "下面",
    requiredKana: ["し", "た"],
    audioAssetPath: "ja/words/shita.m4a",
    tag: "place",
  },
  {
    id: "ja:word:ashita",
    kana: "あした",
    romaji: "ashita",
    meaningZh: "明天",
    requiredKana: ["あ", "し", "た"],
    audioAssetPath: "ja/words/ashita.m4a",
    tag: "time",
  },
  {
    id: "ja:word:tokei",
    kana: "とけい",
    romaji: "tokei",
    meaningZh: "钟表",
    requiredKana: ["と", "け", "い"],
    audioAssetPath: "ja/words/tokei.m4a",
    tag: "daily",
  },
  {
    id: "ja:word:takai",
    kana: "たかい",
    romaji: "takai",
    meaningZh: "高的、贵的",
    requiredKana: ["た", "か", "い"],
    audioAssetPath: "ja/words/takai.m4a",
    tag: "adj",
  },
  {
    id: "ja:word:atsui",
    kana: "あつい",
    romaji: "atsui",
    meaningZh: "热的、炎热的",
    requiredKana: ["あ", "つ", "い"],
    audioAssetPath: "ja/words/atsui.m4a",
    tag: "adj",
  },
  {
    id: "ja:word:chikai",
    kana: "ちかい",
    romaji: "chikai",
    meaningZh: "近的",
    requiredKana: ["ち", "か", "い"],
    audioAssetPath: "ja/words/chikai.m4a",
    tag: "adj",
  },

  // Unlocked with na-group
  {
    id: "ja:word:natsu",
    kana: "なつ",
    romaji: "natsu",
    meaningZh: "夏天",
    requiredKana: ["な", "つ"],
    audioAssetPath: "ja/words/natsu.m4a",
    tag: "nature",
  },
  {
    id: "ja:word:inu",
    kana: "いぬ",
    romaji: "inu",
    meaningZh: "狗",
    requiredKana: ["い", "ぬ"],
    audioAssetPath: "ja/words/inu.m4a",
    tag: "animal",
  },
  {
    id: "ja:word:neko",
    kana: "ねこ",
    romaji: "neko",
    meaningZh: "猫",
    requiredKana: ["ね", "こ"],
    audioAssetPath: "ja/words/neko.m4a",
    tag: "animal",
  },
  {
    id: "ja:word:niku",
    kana: "にく",
    romaji: "niku",
    meaningZh: "肉",
    requiredKana: ["に", "く"],
    audioAssetPath: "ja/words/niku.m4a",
    tag: "food",
  },
  {
    id: "ja:word:kuni",
    kana: "くに",
    romaji: "kuni",
    meaningZh: "国家",
    requiredKana: ["く", "に"],
    audioAssetPath: "ja/words/kuni.m4a",
    tag: "place",
  },
  {
    id: "ja:word:sakana",
    kana: "さかな",
    romaji: "sakana",
    meaningZh: "鱼",
    requiredKana: ["さ", "か", "な"],
    audioAssetPath: "ja/words/sakana.m4a",
    tag: "food",
  },
  {
    id: "ja:word:kinou",
    kana: "きのう",
    romaji: "kinou",
    meaningZh: "昨天",
    requiredKana: ["き", "の", "う"],
    audioAssetPath: "ja/words/kinou.m4a",
    tag: "time",
  },

  // Unlocked with ha-group
  {
    id: "ja:word:hito",
    kana: "ひと",
    romaji: "hito",
    meaningZh: "人",
    requiredKana: ["ひ", "と"],
    audioAssetPath: "ja/words/hito.m4a",
    tag: "daily",
  },
  {
    id: "ja:word:hana",
    kana: "はな",
    romaji: "hana",
    meaningZh: "花",
    requiredKana: ["は", "な"],
    audioAssetPath: "ja/words/hana.m4a",
    tag: "nature",
  },
  {
    id: "ja:word:hoshi",
    kana: "ほし",
    romaji: "hoshi",
    meaningZh: "星星",
    requiredKana: ["ほ", "し"],
    audioAssetPath: "ja/words/hoshi.m4a",
    tag: "nature",
  },
  {
    id: "ja:word:fune",
    kana: "ふね",
    romaji: "fune",
    meaningZh: "船",
    requiredKana: ["ふ", "ね"],
    audioAssetPath: "ja/words/fune.m4a",
    tag: "daily",
  },
  {
    id: "ja:word:heya",
    kana: "へや",
    romaji: "heya",
    meaningZh: "房间",
    requiredKana: ["へ", "や"],
    audioAssetPath: "ja/words/heya.m4a",
    tag: "place",
  },

  // Unlocked with ma-group
  {
    id: "ja:word:yama",
    kana: "やま",
    romaji: "yama",
    meaningZh: "山",
    requiredKana: ["や", "ま"],
    audioAssetPath: "ja/words/yama.m4a",
    tag: "nature",
  },
  {
    id: "ja:word:umi",
    kana: "うみ",
    romaji: "umi",
    meaningZh: "大海",
    requiredKana: ["う", "み"],
    audioAssetPath: "ja/words/umi.m4a",
    tag: "nature",
  },
  {
    id: "ja:word:ame",
    kana: "あめ",
    romaji: "ame",
    meaningZh: "雨、糖果",
    requiredKana: ["あ", "め"],
    audioAssetPath: "ja/words/ame.m4a",
    tag: "nature",
  },
  {
    id: "ja:word:kami",
    kana: "かみ",
    romaji: "kami",
    meaningZh: "纸、头发",
    requiredKana: ["か", "み"],
    audioAssetPath: "ja/words/kami.m4a",
    tag: "daily",
  },
  {
    id: "ja:word:kuma",
    kana: "くま",
    romaji: "kuma",
    meaningZh: "熊",
    requiredKana: ["く", "ま"],
    audioAssetPath: "ja/words/kuma.m4a",
    tag: "animal",
  },
  {
    id: "ja:word:mushi",
    kana: "むし",
    romaji: "mushi",
    meaningZh: "虫子",
    requiredKana: ["む", "し"],
    audioAssetPath: "ja/words/mushi.m4a",
    tag: "animal",
  },
  {
    id: "ja:word:mono",
    kana: "もの",
    romaji: "mono",
    meaningZh: "东西、物品",
    requiredKana: ["も", "の"],
    audioAssetPath: "ja/words/mono.m4a",
    tag: "daily",
  },

  // Unlocked with ya/ra/wa/n groups
  {
    id: "ja:word:yuki",
    kana: "ゆき",
    romaji: "yuki",
    meaningZh: "雪",
    requiredKana: ["ゆ", "き"],
    audioAssetPath: "ja/words/yuki.m4a",
    tag: "nature",
  },
  {
    id: "ja:word:yume",
    kana: "ゆめ",
    romaji: "yume",
    meaningZh: "梦、梦想",
    requiredKana: ["ゆ", "め"],
    audioAssetPath: "ja/words/yume.m4a",
    tag: "emotion",
  },
  {
    id: "ja:word:yoru",
    kana: "よる",
    romaji: "yoru",
    meaningZh: "夜晚",
    requiredKana: ["よ", "る"],
    audioAssetPath: "ja/words/yoru.m4a",
    tag: "time",
  },
  {
    id: "ja:word:sora",
    kana: "そら",
    romaji: "sora",
    meaningZh: "天空",
    requiredKana: ["そ", "ら"],
    audioAssetPath: "ja/words/sora.m4a",
    tag: "nature",
  },
  {
    id: "ja:word:sakura",
    kana: "さくら",
    romaji: "sakura",
    meaningZh: "樱花",
    requiredKana: ["さ", "く", "ら"],
    audioAssetPath: "ja/words/sakura.m4a",
    tag: "nature",
  },
  {
    id: "ja:word:tori",
    kana: "とり",
    romaji: "tori",
    meaningZh: "鸟",
    requiredKana: ["と", "り"],
    audioAssetPath: "ja/words/tori.m4a",
    tag: "animal",
  },
  {
    id: "ja:word:kirei",
    kana: "きれい",
    romaji: "kirei",
    meaningZh: "漂亮、干净",
    requiredKana: ["き", "れ", "い"],
    audioAssetPath: "ja/words/kirei.m4a",
    tag: "adj",
  },
  {
    id: "ja:word:shiro",
    kana: "しろ",
    romaji: "shiro",
    meaningZh: "白色",
    requiredKana: ["し", "ろ"],
    audioAssetPath: "ja/words/shiro.m4a",
    tag: "color",
  },
  {
    id: "ja:word:kawa",
    kana: "かわ",
    romaji: "kawa",
    meaningZh: "河流",
    requiredKana: ["か", "わ"],
    audioAssetPath: "ja/words/kawa.m4a",
    tag: "nature",
  },
  {
    id: "ja:word:hon",
    kana: "ほん",
    romaji: "hon",
    meaningZh: "书",
    requiredKana: ["ほ", "ん"],
    audioAssetPath: "ja/words/hon.m4a",
    tag: "daily",
  },
  {
    id: "ja:word:tenki",
    kana: "てんき",
    romaji: "tenki",
    meaningZh: "天气",
    requiredKana: ["て", "ん", "き"],
    audioAssetPath: "ja/words/tenki.m4a",
    tag: "nature",
  },
  {
    id: "ja:word:sensei",
    kana: "せんせい",
    romaji: "sensei",
    meaningZh: "老师、先生",
    requiredKana: ["せ", "ん", "い"],
    audioAssetPath: "ja/words/sensei.m4a",
    tag: "daily",
  },
];

// Fast lookup maps built once from the canonical manifest arrays.
export const JA_KANA_BY_CHAR: ReadonlyMap<string, JaKanaEntry> = new Map(
  JA_SEION_KANA.map((entry) => [entry.kana, entry]),
);

export const JA_KANA_BY_ID: ReadonlyMap<string, JaKanaEntry> = new Map(
  JA_SEION_KANA.map((entry) => [entry.id, entry]),
);

export const JA_KANA_BY_ROMAJI: ReadonlyMap<string, JaKanaEntry> = new Map(
  JA_SEION_KANA.map((entry) => [entry.romaji, entry]),
);

export const JA_WORD_BY_ID: ReadonlyMap<string, JaBeginnerWord> = new Map(
  JA_BEGINNER_WORDS.map((word) => [word.id, word]),
);

/**
 * Returns the canonical 10x5 gojuon grid containing all 46 seion kana and 4 empty slots.
 */
export function buildJaKanaGrid(): readonly (readonly JaKanaGridCell[])[] {
  const byCoord = new Map<string, JaKanaGridCell>();
  for (const entry of JA_SEION_KANA) {
    byCoord.set(`${entry.row}:${entry.col}`, { kind: "kana", entry });
  }
  for (const slot of JA_KANA_EMPTY_SLOTS) {
    byCoord.set(`${slot.row}:${slot.col}`, { kind: "empty", slot });
  }

  const rows: JaKanaGridCell[][] = [];
  for (let r = 0; r < JA_GRID_ROWS; r += 1) {
    const row: JaKanaGridCell[] = [];
    for (let c = 0; c < JA_GRID_COLS; c += 1) {
      const cell = byCoord.get(`${r}:${c}`);
      if (!cell) {
        throw new Error(`Missing JA gojuon grid cell at (${r}, ${c})`);
      }
      row.push(cell);
    }
    rows.push(row);
  }
  return rows;
}

/**
 * Normalizes a collection of lit kana characters (`"あ"`) or canonical kana IDs (`"ja:kana:a"`)
 * into a Set of recognized seion hiragana characters.
 */
export function normalizeLitKanaSet(
  litKana: ReadonlySet<string> | readonly string[] | Iterable<string>,
): Set<string> {
  const normalized = new Set<string>();
  for (const item of litKana) {
    if (JA_KANA_BY_CHAR.has(item)) {
      normalized.add(item);
      continue;
    }
    const byId = JA_KANA_BY_ID.get(item);
    if (byId) {
      normalized.add(byId.kana);
    }
  }
  return normalized;
}

/**
 * Computes all beginner words whose entire `requiredKana` set is present in `litKanaSet`.
 * Accepts either hiragana characters (e.g. `"あ"`) or canonical kana IDs (e.g. `"ja:kana:a"`).
 */
export function getUnlockedWords(
  litKanaSet: ReadonlySet<string> | readonly string[] | Iterable<string>,
  words: readonly JaBeginnerWord[] = JA_BEGINNER_WORDS,
): readonly JaBeginnerWord[] {
  const lit = normalizeLitKanaSet(litKanaSet);
  if (lit.size === 0) {
    return [];
  }
  return words.filter((word) =>
    word.requiredKana.every((kanaChar) => lit.has(kanaChar)),
  );
}

/**
 * Converts a pure-seion hiragana string into its expected romaji spelling
 * using the 46-seion kana table. Returns null if any character is not in the 46 seion set.
 */
export function seionKanaToRomaji(
  kanaWord: string,
  kanaMap: ReadonlyMap<string, JaKanaEntry> = JA_KANA_BY_CHAR,
): string | null {
  const parts: string[] = [];
  for (const ch of Array.from(kanaWord)) {
    const entry = kanaMap.get(ch);
    if (!entry) {
      return null;
    }
    parts.push(entry.romaji);
  }
  return parts.join("");
}

const VOICEVOX_KANA_RE = /^[ァ-ヴー]+'[ァ-ヴー]*$/;
const KANA_ASSET_PATH_RE = /^ja\/kana\/[a-z]+\.m4a$/;
const WORD_ASSET_PATH_RE = /^ja\/words\/[a-z0-9_-]+\.m4a$/;

/**
 * Validates the integrity of the JA 46-seion + 60-beginner-word manifest.
 * Checks:
 * - Exactly 46 seion kana + 4 empty slots covering every cell of the 10x5 grid without overlap
 * - Unique id, kana, romaji, katakanaRef, audioAssetPath, and (row, col)
 * - Valid AquesTalk-style voicevoxKana with accent mark (`'`) for `/accent_phrases?is_kana=true`
 * - Exactly 60 beginner words with unique id, kana, romaji, audioAssetPath
 * - Every word's kana characters and requiredKana belong strictly to the 46 seion set,
 *   requiredKana matches the exact deduplicated characters in word.kana,
 *   and word.romaji matches the kana-to-romaji reading.
 */
export function validateJaManifest(
  kanaList: readonly JaKanaEntry[] = JA_SEION_KANA,
  wordList: readonly JaBeginnerWord[] = JA_BEGINNER_WORDS,
  emptySlots: readonly JaKanaEmptySlot[] = JA_KANA_EMPTY_SLOTS,
): JaManifestValidationResult {
  const errors: string[] = [];

  if (kanaList.length !== JA_SEION_COUNT) {
    errors.push(
      `Expected exactly ${JA_SEION_COUNT} seion kana, got ${kanaList.length}`,
    );
  }
  if (emptySlots.length !== JA_EMPTY_SLOT_COUNT) {
    errors.push(
      `Expected exactly ${JA_EMPTY_SLOT_COUNT} empty slots, got ${emptySlots.length}`,
    );
  }
  if (kanaList.length + emptySlots.length !== JA_GRID_ROWS * JA_GRID_COLS) {
    errors.push(
      `Expected kana + emptySlots === ${JA_GRID_ROWS * JA_GRID_COLS}, got ${kanaList.length + emptySlots.length}`,
    );
  }

  const seenIds = new Set<string>();
  const seenKana = new Set<string>();
  const seenRomaji = new Set<string>();
  const seenKatakana = new Set<string>();
  const seenAudioPaths = new Set<string>();
  const seenCoords = new Set<string>();
  const localKanaMap = new Map<string, JaKanaEntry>();

  for (const entry of kanaList) {
    if (seenIds.has(entry.id)) {
      errors.push(`Duplicate kana id: ${entry.id}`);
    }
    seenIds.add(entry.id);

    if (seenKana.has(entry.kana)) {
      errors.push(`Duplicate kana character: ${entry.kana}`);
    }
    seenKana.add(entry.kana);
    localKanaMap.set(entry.kana, entry);

    if (seenRomaji.has(entry.romaji)) {
      errors.push(`Duplicate kana romaji: ${entry.romaji}`);
    }
    seenRomaji.add(entry.romaji);

    if (seenKatakana.has(entry.katakanaRef)) {
      errors.push(`Duplicate katakanaRef: ${entry.katakanaRef}`);
    }
    seenKatakana.add(entry.katakanaRef);

    if (seenAudioPaths.has(entry.audioAssetPath)) {
      errors.push(`Duplicate audioAssetPath: ${entry.audioAssetPath}`);
    }
    seenAudioPaths.add(entry.audioAssetPath);

    if (!KANA_ASSET_PATH_RE.test(entry.audioAssetPath)) {
      errors.push(
        `Invalid kana audioAssetPath for ${entry.id}: ${entry.audioAssetPath}`,
      );
    }

    if (
      !Number.isInteger(entry.row) ||
      entry.row < 0 ||
      entry.row >= JA_GRID_ROWS
    ) {
      errors.push(`Out-of-range row for ${entry.id}: ${entry.row}`);
    } else if (JA_KANA_GROUPS[entry.row] !== entry.group) {
      errors.push(
        `Group mismatch for ${entry.id}: row ${entry.row} expects "${JA_KANA_GROUPS[entry.row]}", got "${entry.group}"`,
      );
    }

    if (
      !Number.isInteger(entry.col) ||
      entry.col < 0 ||
      entry.col >= JA_GRID_COLS
    ) {
      errors.push(`Out-of-range col for ${entry.id}: ${entry.col}`);
    } else if (entry.romaji === "n") {
      if (entry.row !== 9 || entry.col !== 2) {
        errors.push(
          `Moraic nasal ${entry.id} must be placed at (9, 2), got (${entry.row}, ${entry.col})`,
        );
      }
    } else {
      const expectedVowel = JA_KANA_VOWEL_COLS[entry.col];
      if (!entry.romaji.endsWith(expectedVowel)) {
        errors.push(
          `Vowel column mismatch for ${entry.id} (${entry.romaji}): col ${entry.col} expects "${expectedVowel}"`,
        );
      }
    }

    const coord = `${entry.row}:${entry.col}`;
    if (seenCoords.has(coord)) {
      errors.push(`Duplicate grid coordinate (${coord}) for ${entry.id}`);
    }
    seenCoords.add(coord);

    if (!VOICEVOX_KANA_RE.test(entry.voicevoxKana)) {
      errors.push(
        `Invalid voicevoxKana for ${entry.id}: "${entry.voicevoxKana}" (expected Katakana with accent mark ')`,
      );
    }

    if (entry.mnemonicHint.trim().length === 0) {
      errors.push(`Empty mnemonicHint for ${entry.id}`);
    }
  }

  for (const slot of emptySlots) {
    if (
      !Number.isInteger(slot.row) ||
      slot.row < 0 ||
      slot.row >= JA_GRID_ROWS ||
      !Number.isInteger(slot.col) ||
      slot.col < 0 ||
      slot.col >= JA_GRID_COLS
    ) {
      errors.push(`Out-of-range empty slot (${slot.row}, ${slot.col})`);
    } else if (JA_KANA_GROUPS[slot.row] !== slot.group) {
      errors.push(
        `Empty slot group mismatch at (${slot.row}, ${slot.col}): expected "${JA_KANA_GROUPS[slot.row]}", got "${slot.group}"`,
      );
    }
    const coord = `${slot.row}:${slot.col}`;
    if (seenCoords.has(coord)) {
      errors.push(`Empty slot overlaps occupied cell (${coord})`);
    }
    seenCoords.add(coord);
  }

  for (let r = 0; r < JA_GRID_ROWS; r += 1) {
    for (let c = 0; c < JA_GRID_COLS; c += 1) {
      if (!seenCoords.has(`${r}:${c}`)) {
        errors.push(`Grid cell (${r}, ${c}) is neither kana nor empty slot`);
      }
    }
  }

  if (wordList.length !== JA_BEGINNER_WORD_COUNT) {
    errors.push(
      `Expected exactly ${JA_BEGINNER_WORD_COUNT} beginner words, got ${wordList.length}`,
    );
  }

  const seenWordIds = new Set<string>();
  const seenWordKana = new Set<string>();
  const seenWordRomaji = new Set<string>();

  for (const word of wordList) {
    if (seenWordIds.has(word.id)) {
      errors.push(`Duplicate word id: ${word.id}`);
    }
    seenWordIds.add(word.id);

    if (seenWordKana.has(word.kana)) {
      errors.push(`Duplicate word kana: ${word.kana}`);
    }
    seenWordKana.add(word.kana);

    if (seenWordRomaji.has(word.romaji)) {
      errors.push(`Duplicate word romaji: ${word.romaji}`);
    }
    seenWordRomaji.add(word.romaji);

    if (seenAudioPaths.has(word.audioAssetPath)) {
      errors.push(`Duplicate word audioAssetPath: ${word.audioAssetPath}`);
    }
    seenAudioPaths.add(word.audioAssetPath);

    if (!WORD_ASSET_PATH_RE.test(word.audioAssetPath)) {
      errors.push(
        `Invalid word audioAssetPath for ${word.id}: ${word.audioAssetPath}`,
      );
    }

    if (word.meaningZh.trim().length === 0) {
      errors.push(`Empty meaningZh for ${word.id}`);
    }

    const chars = Array.from(word.kana);
    if (chars.length === 0) {
      errors.push(`Empty kana string for ${word.id}`);
      continue;
    }

    const expectedUnique: string[] = [];
    const expectedSet = new Set<string>();
    for (const ch of chars) {
      if (!localKanaMap.has(ch)) {
        errors.push(
          `Word ${word.id} (${word.kana}) contains non-seion character "${ch}"`,
        );
      } else if (!expectedSet.has(ch)) {
        expectedSet.add(ch);
        expectedUnique.push(ch);
      }
    }

    const seenRequired = new Set<string>();
    for (const req of word.requiredKana) {
      if (!localKanaMap.has(req)) {
        errors.push(
          `Word ${word.id} requiredKana contains non-seion character "${req}"`,
        );
      }
      if (seenRequired.has(req)) {
        errors.push(`Word ${word.id} requiredKana has duplicate "${req}"`);
      }
      seenRequired.add(req);
      if (!expectedSet.has(req)) {
        errors.push(
          `Word ${word.id} requiredKana contains extra character "${req}" not present in "${word.kana}"`,
        );
      }
    }

    for (const req of expectedUnique) {
      if (!seenRequired.has(req)) {
        errors.push(
          `Word ${word.id} requiredKana is missing character "${req}" from "${word.kana}"`,
        );
      }
    }

    const derivedRomaji = seionKanaToRomaji(word.kana, localKanaMap);
    if (derivedRomaji !== word.romaji) {
      errors.push(
        `Word ${word.id} (${word.kana}) romaji mismatch: expected "${derivedRomaji}", got "${word.romaji}"`,
      );
    }

    if (
      word.voicevoxKana !== undefined &&
      !VOICEVOX_KANA_RE.test(word.voicevoxKana)
    ) {
      errors.push(
        `Invalid word voicevoxKana for ${word.id}: "${word.voicevoxKana}"`,
      );
    }
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}

export function assertValidJaManifest(
  kanaList: readonly JaKanaEntry[] = JA_SEION_KANA,
  wordList: readonly JaBeginnerWord[] = JA_BEGINNER_WORDS,
  emptySlots: readonly JaKanaEmptySlot[] = JA_KANA_EMPTY_SLOTS,
): void {
  const result = validateJaManifest(kanaList, wordList, emptySlots);
  if (!result.ok) {
    throw new Error(`Invalid JA manifest:\n- ${result.errors.join("\n- ")}`);
  }
}
