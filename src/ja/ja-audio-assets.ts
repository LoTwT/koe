/**
 * Static NSH asset imports for all 106 offline-generated JA audio clips:
 * - 46 seion hiragana (`assets/ja/kana/*.m4a`)
 * - 60 beginner real words (`assets/ja/words/*.m4a`)
 *
 * Kept strictly separate from `src/ja/kana-manifest.ts` so the manifest stays
 * pure TypeScript (zero `nsh/*`, `node:*`, or binary asset imports) for Node
 * scripts and unit tests.
 */
import type { JaAudioAssetMap } from "./ja-audio.ts";

// 46 seion hiragana clips
import kanaA from "../../assets/ja/kana/a.m4a";
import kanaI from "../../assets/ja/kana/i.m4a";
import kanaU from "../../assets/ja/kana/u.m4a";
import kanaE from "../../assets/ja/kana/e.m4a";
import kanaO from "../../assets/ja/kana/o.m4a";
import kanaKa from "../../assets/ja/kana/ka.m4a";
import kanaKi from "../../assets/ja/kana/ki.m4a";
import kanaKu from "../../assets/ja/kana/ku.m4a";
import kanaKe from "../../assets/ja/kana/ke.m4a";
import kanaKo from "../../assets/ja/kana/ko.m4a";
import kanaSa from "../../assets/ja/kana/sa.m4a";
import kanaShi from "../../assets/ja/kana/shi.m4a";
import kanaSu from "../../assets/ja/kana/su.m4a";
import kanaSe from "../../assets/ja/kana/se.m4a";
import kanaSo from "../../assets/ja/kana/so.m4a";
import kanaTa from "../../assets/ja/kana/ta.m4a";
import kanaChi from "../../assets/ja/kana/chi.m4a";
import kanaTsu from "../../assets/ja/kana/tsu.m4a";
import kanaTe from "../../assets/ja/kana/te.m4a";
import kanaTo from "../../assets/ja/kana/to.m4a";
import kanaNa from "../../assets/ja/kana/na.m4a";
import kanaNi from "../../assets/ja/kana/ni.m4a";
import kanaNu from "../../assets/ja/kana/nu.m4a";
import kanaNe from "../../assets/ja/kana/ne.m4a";
import kanaNo from "../../assets/ja/kana/no.m4a";
import kanaHa from "../../assets/ja/kana/ha.m4a";
import kanaHi from "../../assets/ja/kana/hi.m4a";
import kanaFu from "../../assets/ja/kana/fu.m4a";
import kanaHe from "../../assets/ja/kana/he.m4a";
import kanaHo from "../../assets/ja/kana/ho.m4a";
import kanaMa from "../../assets/ja/kana/ma.m4a";
import kanaMi from "../../assets/ja/kana/mi.m4a";
import kanaMu from "../../assets/ja/kana/mu.m4a";
import kanaMe from "../../assets/ja/kana/me.m4a";
import kanaMo from "../../assets/ja/kana/mo.m4a";
import kanaYa from "../../assets/ja/kana/ya.m4a";
import kanaYu from "../../assets/ja/kana/yu.m4a";
import kanaYo from "../../assets/ja/kana/yo.m4a";
import kanaRa from "../../assets/ja/kana/ra.m4a";
import kanaRi from "../../assets/ja/kana/ri.m4a";
import kanaRu from "../../assets/ja/kana/ru.m4a";
import kanaRe from "../../assets/ja/kana/re.m4a";
import kanaRo from "../../assets/ja/kana/ro.m4a";
import kanaWa from "../../assets/ja/kana/wa.m4a";
import kanaWo from "../../assets/ja/kana/wo.m4a";
import kanaN from "../../assets/ja/kana/n.m4a";

// 60 beginner real word clips
import wordAi from "../../assets/ja/words/ai.m4a";
import wordAo from "../../assets/ja/words/ao.m4a";
import wordIe from "../../assets/ja/words/ie.m4a";
import wordUe from "../../assets/ja/words/ue.m4a";
import wordAka from "../../assets/ja/words/aka.m4a";
import wordKao from "../../assets/ja/words/kao.m4a";
import wordEki from "../../assets/ja/words/eki.m4a";
import wordKaku from "../../assets/ja/words/kaku.m4a";
import wordKiku from "../../assets/ja/words/kiku.m4a";
import wordKoe from "../../assets/ja/words/koe.m4a";
import wordAki from "../../assets/ja/words/aki.m4a";
import wordKoko from "../../assets/ja/words/koko.m4a";
import wordKuuki from "../../assets/ja/words/kuuki.m4a";
import wordAsa from "../../assets/ja/words/asa.m4a";
import wordSushi from "../../assets/ja/words/sushi.m4a";
import wordSuki from "../../assets/ja/words/suki.m4a";
import wordKasa from "../../assets/ja/words/kasa.m4a";
import wordIsu from "../../assets/ja/words/isu.m4a";
import wordAshi from "../../assets/ja/words/ashi.m4a";
import wordSekai from "../../assets/ja/words/sekai.m4a";
import wordOkashi from "../../assets/ja/words/okashi.m4a";
import wordUta from "../../assets/ja/words/uta.m4a";
import wordKuchi from "../../assets/ja/words/kuchi.m4a";
import wordShita from "../../assets/ja/words/shita.m4a";
import wordAshita from "../../assets/ja/words/ashita.m4a";
import wordTokei from "../../assets/ja/words/tokei.m4a";
import wordTakai from "../../assets/ja/words/takai.m4a";
import wordAtsui from "../../assets/ja/words/atsui.m4a";
import wordChikai from "../../assets/ja/words/chikai.m4a";
import wordNatsu from "../../assets/ja/words/natsu.m4a";
import wordInu from "../../assets/ja/words/inu.m4a";
import wordNeko from "../../assets/ja/words/neko.m4a";
import wordNiku from "../../assets/ja/words/niku.m4a";
import wordKuni from "../../assets/ja/words/kuni.m4a";
import wordSakana from "../../assets/ja/words/sakana.m4a";
import wordKinou from "../../assets/ja/words/kinou.m4a";
import wordHito from "../../assets/ja/words/hito.m4a";
import wordHana from "../../assets/ja/words/hana.m4a";
import wordHoshi from "../../assets/ja/words/hoshi.m4a";
import wordFune from "../../assets/ja/words/fune.m4a";
import wordHeya from "../../assets/ja/words/heya.m4a";
import wordYama from "../../assets/ja/words/yama.m4a";
import wordUmi from "../../assets/ja/words/umi.m4a";
import wordAme from "../../assets/ja/words/ame.m4a";
import wordKami from "../../assets/ja/words/kami.m4a";
import wordKuma from "../../assets/ja/words/kuma.m4a";
import wordMushi from "../../assets/ja/words/mushi.m4a";
import wordMono from "../../assets/ja/words/mono.m4a";
import wordYuki from "../../assets/ja/words/yuki.m4a";
import wordYume from "../../assets/ja/words/yume.m4a";
import wordYoru from "../../assets/ja/words/yoru.m4a";
import wordSora from "../../assets/ja/words/sora.m4a";
import wordSakura from "../../assets/ja/words/sakura.m4a";
import wordTori from "../../assets/ja/words/tori.m4a";
import wordKirei from "../../assets/ja/words/kirei.m4a";
import wordShiro from "../../assets/ja/words/shiro.m4a";
import wordKawa from "../../assets/ja/words/kawa.m4a";
import wordHon from "../../assets/ja/words/hon.m4a";
import wordTenki from "../../assets/ja/words/tenki.m4a";
import wordSensei from "../../assets/ja/words/sensei.m4a";

export const JA_BUNDLED_AUDIO_ASSETS: JaAudioAssetMap = Object.freeze({
  "ja/kana/a.m4a": kanaA,
  "ja/kana/i.m4a": kanaI,
  "ja/kana/u.m4a": kanaU,
  "ja/kana/e.m4a": kanaE,
  "ja/kana/o.m4a": kanaO,
  "ja/kana/ka.m4a": kanaKa,
  "ja/kana/ki.m4a": kanaKi,
  "ja/kana/ku.m4a": kanaKu,
  "ja/kana/ke.m4a": kanaKe,
  "ja/kana/ko.m4a": kanaKo,
  "ja/kana/sa.m4a": kanaSa,
  "ja/kana/shi.m4a": kanaShi,
  "ja/kana/su.m4a": kanaSu,
  "ja/kana/se.m4a": kanaSe,
  "ja/kana/so.m4a": kanaSo,
  "ja/kana/ta.m4a": kanaTa,
  "ja/kana/chi.m4a": kanaChi,
  "ja/kana/tsu.m4a": kanaTsu,
  "ja/kana/te.m4a": kanaTe,
  "ja/kana/to.m4a": kanaTo,
  "ja/kana/na.m4a": kanaNa,
  "ja/kana/ni.m4a": kanaNi,
  "ja/kana/nu.m4a": kanaNu,
  "ja/kana/ne.m4a": kanaNe,
  "ja/kana/no.m4a": kanaNo,
  "ja/kana/ha.m4a": kanaHa,
  "ja/kana/hi.m4a": kanaHi,
  "ja/kana/fu.m4a": kanaFu,
  "ja/kana/he.m4a": kanaHe,
  "ja/kana/ho.m4a": kanaHo,
  "ja/kana/ma.m4a": kanaMa,
  "ja/kana/mi.m4a": kanaMi,
  "ja/kana/mu.m4a": kanaMu,
  "ja/kana/me.m4a": kanaMe,
  "ja/kana/mo.m4a": kanaMo,
  "ja/kana/ya.m4a": kanaYa,
  "ja/kana/yu.m4a": kanaYu,
  "ja/kana/yo.m4a": kanaYo,
  "ja/kana/ra.m4a": kanaRa,
  "ja/kana/ri.m4a": kanaRi,
  "ja/kana/ru.m4a": kanaRu,
  "ja/kana/re.m4a": kanaRe,
  "ja/kana/ro.m4a": kanaRo,
  "ja/kana/wa.m4a": kanaWa,
  "ja/kana/wo.m4a": kanaWo,
  "ja/kana/n.m4a": kanaN,

  "ja/words/ai.m4a": wordAi,
  "ja/words/ao.m4a": wordAo,
  "ja/words/ie.m4a": wordIe,
  "ja/words/ue.m4a": wordUe,
  "ja/words/aka.m4a": wordAka,
  "ja/words/kao.m4a": wordKao,
  "ja/words/eki.m4a": wordEki,
  "ja/words/kaku.m4a": wordKaku,
  "ja/words/kiku.m4a": wordKiku,
  "ja/words/koe.m4a": wordKoe,
  "ja/words/aki.m4a": wordAki,
  "ja/words/koko.m4a": wordKoko,
  "ja/words/kuuki.m4a": wordKuuki,
  "ja/words/asa.m4a": wordAsa,
  "ja/words/sushi.m4a": wordSushi,
  "ja/words/suki.m4a": wordSuki,
  "ja/words/kasa.m4a": wordKasa,
  "ja/words/isu.m4a": wordIsu,
  "ja/words/ashi.m4a": wordAshi,
  "ja/words/sekai.m4a": wordSekai,
  "ja/words/okashi.m4a": wordOkashi,
  "ja/words/uta.m4a": wordUta,
  "ja/words/kuchi.m4a": wordKuchi,
  "ja/words/shita.m4a": wordShita,
  "ja/words/ashita.m4a": wordAshita,
  "ja/words/tokei.m4a": wordTokei,
  "ja/words/takai.m4a": wordTakai,
  "ja/words/atsui.m4a": wordAtsui,
  "ja/words/chikai.m4a": wordChikai,
  "ja/words/natsu.m4a": wordNatsu,
  "ja/words/inu.m4a": wordInu,
  "ja/words/neko.m4a": wordNeko,
  "ja/words/niku.m4a": wordNiku,
  "ja/words/kuni.m4a": wordKuni,
  "ja/words/sakana.m4a": wordSakana,
  "ja/words/kinou.m4a": wordKinou,
  "ja/words/hito.m4a": wordHito,
  "ja/words/hana.m4a": wordHana,
  "ja/words/hoshi.m4a": wordHoshi,
  "ja/words/fune.m4a": wordFune,
  "ja/words/heya.m4a": wordHeya,
  "ja/words/yama.m4a": wordYama,
  "ja/words/umi.m4a": wordUmi,
  "ja/words/ame.m4a": wordAme,
  "ja/words/kami.m4a": wordKami,
  "ja/words/kuma.m4a": wordKuma,
  "ja/words/mushi.m4a": wordMushi,
  "ja/words/mono.m4a": wordMono,
  "ja/words/yuki.m4a": wordYuki,
  "ja/words/yume.m4a": wordYume,
  "ja/words/yoru.m4a": wordYoru,
  "ja/words/sora.m4a": wordSora,
  "ja/words/sakura.m4a": wordSakura,
  "ja/words/tori.m4a": wordTori,
  "ja/words/kirei.m4a": wordKirei,
  "ja/words/shiro.m4a": wordShiro,
  "ja/words/kawa.m4a": wordKawa,
  "ja/words/hon.m4a": wordHon,
  "ja/words/tenki.m4a": wordTenki,
  "ja/words/sensei.m4a": wordSensei,
});
