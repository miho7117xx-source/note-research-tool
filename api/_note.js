// note.com 公開データ取得の共通ロジック
// 取得方法（2026-11-27 実証済み）:
// - 検索（有料）: GET https://note.com/api/v3/searches?context=note_for_sale&q=<query>&size=20&start=<n>
// → data.notes_for_sale.contents[] に有料記事だけが返り、name / price / like_count / key / user.urlname が入る
// (v2 は 404 で使えない。v3 が現行)
// - 検索（無料）: GET https://note.com/api/v3/searches?context=note&q=<query>&size=20&start=<n>
// → data.notes.contents[] に全記事が返る（2026-11-27 実証：大半は無料だが有料も混ざる）。
// price === 0 のものを無料記事として仕分ける。無料記事は /api/v3/notes/<key> で全文が取れ、
// separator は null（有料ラインなし）。
// - 記事: GET https://note.com/api/v3/notes/<key>
// → data.body は HTML。有料記事では無料部分までが返り、data.separator が境目の目印
// 注意: note検索は緩いマッチングで無関係な記事が混ざることがある（仕様として UI に明記）

// 実ブラウザ（現行Chrome・日本語環境）に寄せたヘッダー。
// 本番（Vercel iad1）から note API が 403 を返したため、bot判定を避ける目的で追加した。
const UA =
'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';

async function noteFetch(url) {
const r = await fetch(url, {
headers: {
'User-Agent': UA,
Accept: 'application/json, text/plain, */*',
'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
Referer: 'https://note.com/',
},
});
if (!r.ok) throw new Error(`note API ${r.status} for ${url}`);
return r.json();
}

function stripHtml(html) {
return (html || '')
.replace(/<br\s*\/?>/gi, '\n')
.replace(/<\/(p|h2|h3|li|blockquote)>/gi, '\n')
.replace(/<[^>]+>/g, '')
.replace(/&nbsp;/g, ' ')
.replace(/&amp;/g, '&')
.replace(/&lt;/g, '<')
.replace(/&gt;/g, '>')
.replace(/&quot;/g, '"')
.replace(/\n{3,}/g, '\n\n')
.trim();
}

function median(nums) {
if (!nums.length) return null;
const s = [...nums].sort((a, b) => a - b);
const m = Math.floor(s.length / 2);
return s.length % 2? s[m]: Math.round((s[m - 1] + s[m]) / 2);
}

function normalizeNote(n) {
return {
key: n.key,
title: n.name || '',
author: (n.user && (n.user.nickname || n.user.name)) || '',
urlname: (n.user && n.user.urlname) || '',
price: n.price || 0,
likes: n.like_count || 0,
publishAt: n.publish_at || null,
url:
n.user && n.user.urlname && n.key
? `https://note.com/${n.user.urlname}/n/${n.key}`
: null,
};
}

// ---- 構成マップ（推定） ----
// すべてルールベースの推定。役割ラベルは見出し・冒頭文のキーワードと位置から付ける。
const ROLE_RE = {
cta: /フォロー|購入|有料記事|有料note|公式LINE|LINE登録|登録して|申し込|メンバーシップ|マガジン|購読|プロフィール|リンクから|こちらから|チェックして/,
proof: /実績|結果|収益|売上|達成|事例|証拠|データ|数字で|万円|績を|績は/,
solution: /方法|コツ|手順|ステップ|やり方|ポイント|秘訣|解決策|対策|改善する|ノウハウ|テクニック|すれば/,
problem: /なぜ|原因|理由|問題|間違|落とし穴|失敗する|できない理由|本当は|実は、|実は「/,
empathy: /悩み|悩ん|困って|つらい|辛い|不安|こんな人|こんな方|こんな経験|あなたも|していませんか|疲れて/,
story: /体験談|体験し|私の経験|当時|例えば|実際に|エピソード|具体例|実例|ストーリー/,
summary: /まとめ|最後に|結論|おわりに|以上、|さいごに/,
};

function assignRole(text, index, total) {
const has = (re) => re.test(text);
const isFirst = index === 0;
const isLast = index === total - 1;
if (isLast && total > 1) {
if (has(ROLE_RE.cta)) return '行動・誘導';
return 'まとめ・締め';
}
if (isFirst) {
if (has(ROLE_RE.empathy)) return '共感・悩みの言語化';
return '冒頭フック';
}
if (index >= total - 2 && has(ROLE_RE.cta)) return '行動・誘導';
if (has(ROLE_RE.proof)) return '実績・証拠';
if (has(ROLE_RE.solution)) return '解決策・方法の提示';
if (has(ROLE_RE.problem)) return '問題提起・原因';
if (has(ROLE_RE.empathy)) return '共感・悩みの言語化';
if (has(ROLE_RE.story)) return '体験談・具体例';
if (has(ROLE_RE.summary)) return 'まとめ・締め';
return '本文ブロック';
}

// raw: [{ title, level, text|null, paid, chars? }] → 表示用ブロック配列
function buildMapBlocks(raw) {
const total = raw.length;
return raw.slice(0, 40).map((b, i) => {
const roleText = (b.title || '') + '\n' + (b.text? b.text.slice(0, 300): '');
return {
no: i + 1,
title: b.title,
level: b.level || 2,
role: assignRole(roleText, i, total),
paid: !!b.paid,
chars: b.text? b.text.length: b.chars || 0,
};
});
}

// ---- タイトル解剖（ルールベース推定） ----
// タイトル文字列から訴求要素を機械的に抽出する。カテゴリ間で重なった部分は
// 優先度（実績＞価格＞特典＞原因提示・呼びかけ＞対象者＞行動＞数字）の高い方を残す。
const TITLE_ELEMENT_DEFS = [
{
kind: 'proof', label: '実績', priority: 0,
desc: '実績や規模を数字・言葉で示し、信頼感を作っている',
patterns: [
/\d[\d,，]*\s*万円?/g,
/\d[\d,，]*\s*部突破/g,
/\d[\d,，]*\s*人/g,
/\d[\d,，]*\s*位/g,
/フォロワー\s*\d[\d,，]*/g,
/実績|達成|収益化|稼げた|売れた/g,
],
},
{
kind: 'price', label: '価格・無料訴求', priority: 1,
desc: '価格や無料を打ち出し、読む・買うハードルを下げている',
patterns: [
/ほぼ無料/g,
/無料/g,
/期間限定/g,
/限定/g,
/0円/g,
/\d[\d,，]*円/g,
],
},
{
kind: 'bonus', label: '特典訴求', priority: 2,
desc: 'プロンプトやテンプレートなど具体的な提供物を打ち出し、読む価値を具体化している',
patterns: [
/プロンプト(あり|付き|つき)/g,
/(テンプレ|テンプレート)(付き|つき|あり)/g,
/特典(付き|つき|あり)?/g,
/プレゼント/g,
/ワークシート/g,
/チェックリスト(付き|つき|あり)/g,
],
},
{
kind: 'cause', label: '原因提示', priority: 3,
desc: '読者が気づいていない原因を提示し、「なぜ？」を作っている',
patterns: [
/原因は「[^」]{1,20}」/g,
/原因は[^、。・｜|\s]{1,15}/g,
/理由は「[^」]{1,20}」/g,
/理由は[^、。・｜|\s]{1,15}/g,
],
},
{
kind: 'appeal', label: '呼びかけ', priority: 3,
desc: '特定の読者に直接呼びかけ、「自分のことだ」と思わせている',
patterns: [
/[^\s、。・【】［］｜|]{2,24}人へ/g,
],
},
{
kind: 'target', label: '対象者', priority: 4,
desc: '誰に向けた記事かがタイトルで分かる',
patterns: [
/[^\s、。・【】［］｜|／/]{1,8}向け/g,
/な人(へ|に|こそ)?/g,
/したい人/g,
/初心者/g,
/ワーママ/g,
/ママ/g,
/パパ/g,
/主婦/g,
/会社員/g,
/女性/g,
/男性/g,
/学生/g,
/フリーランス/g,
],
},
{
kind: 'action', label: '行動・手順', priority: 5,
desc: '読んだ後にやること・手順がイメージできる',
patterns: [
/やるべきこと/g,
/やるべき/g,
/やること/g,
/方法/g,
/手順/g,
/ステップ/g,
/やり方/g,
/コツ/g,
/始め方/g,
/書き方/g,
/作り方/g,
/ロードマップ/g,
/チェックリスト/g,
],
},
{
kind: 'number', label: '数字', priority: 6,
desc: '具体的な数字で、内容の量や規模がひと目で伝わる',
patterns: [
/[0-9０-９][0-9０-９,，]*\s*(?:記事|つ|個|歳|才|年分|年|ヶ月|か月|カ月|日|時間|分|選|回|冊|本|件|問|%|％|倍|ステップ)/g,
/\d{2,}/g,
],
},
];

export function analyzeTitle(title) {
const t = String(title || '');
const candidates = [];
for (const def of TITLE_ELEMENT_DEFS) {
for (const re of def.patterns) {
re.lastIndex = 0;
let m;
while ((m = re.exec(t))!== null) {
if (!m[0]) { re.lastIndex++; continue; }
candidates.push({
kind: def.kind, label: def.label, desc: def.desc,
priority: def.priority, text: m[0],
start: m.index, end: m.index + m[0].length,
});
}
}
}
candidates.sort((a, b) => a.priority - b.priority || a.start - b.start);
const claimed = [];
const elements = [];
for (const c of candidates) {
if (claimed.some(([s, e]) => c.start < e && s < c.end)) continue;
claimed.push([c.start, c.end]);
elements.push(c);
}
elements.sort((a, b) => a.start - b.start);

let type = 'その他';
if (/vs|VS|比較|違い|どっち|対決/.test(t)) type = '比較型';
else if (elements.some((e) => e.kind === 'cause')) type = '原因提示型';
else if (/体験談|体験記|実録|やってみた|してみた|やったこと/.test(t)) type = '体験談型';
else if (elements.some((e) => e.kind === 'proof')) type = '実績型';
else if (elements.some((e) => e.kind === 'appeal')) type = '呼びかけ型';
else if (/悩み|困っ|解決|できない|やめたい|不安|つらい|なぜ|どうして/.test(t)) type = '悩み解決型';
else if (elements.some((e) => e.kind === 'bonus')) type = '特典訴求型';
else if (elements.some((e) => e.kind === 'action')) type = '手順型';

return {
type,
elements: elements.map((e) => ({ kind: e.kind, label: e.label, text: e.text, desc: e.desc })),
};
}

// ---- 設計図（構成マップの圧縮・推定） ----
// 連続する同じ役割を統合し、7段階を超える場合は文字数の小さい隣接ペアから
// さらに統合して全体を5〜7段階程度に収める。
export function buildBlueprint(mapBlocks) {
if (!mapBlocks ||!mapBlocks.length) return [];
const stages = [];
for (const b of mapBlocks) {
const last = stages[stages.length - 1];
if (last && last.role === b.role) {
last.chars += b.chars || 0;
last.blockNos.push(b.no);
} else {
stages.push({ role: b.role, repTitle: b.title, chars: b.chars || 0, blockNos: [b.no] });
}
}
while (stages.length > 7) {
let mi = 0;
let mv = Infinity;
for (let i = 0; i < stages.length - 1; i++) {
const s = (stages[i].chars || 0) + (stages[i + 1].chars || 0);
if (s < mv) { mv = s; mi = i; }
}
const a = stages[mi];
const c = stages[mi + 1];
const main = (c.chars || 0) > (a.chars || 0)? c: a;
stages.splice(mi, 2, {
role: main.role,
repTitle: main.repTitle,
chars: (a.chars || 0) + (c.chars || 0),
blockNos: [...a.blockNos, ...c.blockNos],
});
}
const total = stages.reduce((s, x) => s + (x.chars || 0), 0);
return stages.map((s, i) => ({
no: i + 1,
role: s.role,
repTitle: s.repTitle,
chars: s.chars,
share: total? Math.round((s.chars / total) * 100): null,
blockNos: s.blockNos,
}));
}

// ---- 読者心理の流れ（推定） ----
// 設計図の段階の役割から、読者の心理変化の流れを推定する。
// 連続する同じ心理は1つにまとめ、段階番号と対応付ける。
const PSYCH_BY_ROLE = {
'冒頭フック': '興味',
'共感・悩みの言語化': '共感',
'体験談・具体例': '共感',
'実績・証拠': '納得',
'解決策・方法の提示': '期待',
'まとめ・締め': '期待',
'行動・誘導': '行動',
};

export function buildPsychFlow(blueprint) {
const stages = blueprint || [];
const total = stages.length;
const flow = [];
stages.forEach((s, i) => {
let psych;
if (s.role === '問題提起・原因') {
// 問題提起は前半では「気づき」、後半に置かれると「危機感」として働く
psych = i >= Math.ceil(total / 2)? '危機感': '気づき';
} else {
psych = PSYCH_BY_ROLE[s.role] || '納得';
}
if (!flow.length || flow[flow.length - 1].psych!== psych) {
flow.push({ psych, role: s.role, stageNo: s.no });
}
});
return flow;
}

// ---- 有料ライン解剖（有料記事のみ・推定） ----
// 無料部分で何を渡しているか（役割の集計と代表見出し）、有料ライン直前の
// 締め方（無料部分の最後のブロックと末尾の文）、有料側の見出し一覧
// （＝有料部分で予告されていること）を組み立てる。
export function buildPaywallAnalysis(mapBlocks, headings, freeText, boundaryFound) {
const freeBlocks = (mapBlocks || []).filter((b) =>!b.paid);
const freeRoles = [];
const byRole = new Map();
for (const b of freeBlocks) {
if (!byRole.has(b.role)) {
const entry = { role: b.role, count: 0, titles: [] };
byRole.set(b.role, entry);
freeRoles.push(entry);
}
const entry = byRole.get(b.role);
entry.count++;
if (b.title && b.title!== '（冒頭）' && entry.titles.length < 3) {
entry.titles.push(b.title);
}
}
const lastFree = freeBlocks[freeBlocks.length - 1] || null;
// 無料部分の締めの文：末尾300字から最後の2文を取り出す
let closingText = '';
if (freeText) {
const sentences = freeText
.slice(-300)
.split(/(?<=[。！？\n])/)
.map((s) => s.trim())
.filter(Boolean);
closingText = sentences.slice(-2).join('');
if (closingText.length > 160) closingText = closingText.slice(-160);
}
return {
freeRoles,
lastFreeBlock: lastFree
? { no: lastFree.no, title: lastFree.title, role: lastFree.role }
: null,
closingText,
paidHeadings: (headings || [])
.filter((h) => h.paid)
.map((h) => ({ level: h.level, text: h.text })),
boundaryFound: !!boundaryFound,
};
}

// ---- 記事の解剖 ----
export function extractKey(input) {
if (!input) return null;
const m = String(input).match(/\/n\/([a-z0-9]+)/i);
if (m) return m[1];
if (/^[a-z0-9]{10,}$/i.test(String(input).trim())) return String(input).trim();
return null;
}

export async function fetchArticleData(input) {
const key = extractKey(input);
if (!key) throw new Error('note記事のURL（…/n/xxxxx の形）が必要です');
const j = await noteFetch(`https://note.com/api/v3/notes/${key}`);
const d = j.data || {};
const body = d.body || '';
const separator = d.separator || null;
const isPaidArticle = (d.price || 0) > 0;

// separator が body 内にあれば、そこが無料/有料の境目。
// ただし無料記事（価格0）では有料ラインは存在しないものとして扱う。
// 無料記事の body に separator が残っているケースでも、見出し・推定ブロックに
// paid フラグが付いて「有料ライン」等の文言が漏れるのを防ぐため。
// 無料記事では本文全文が無料部分になる。
let sepIndex = -1;
if (separator && isPaidArticle) sepIndex = body.indexOf(separator);

const headings = [];
const headingMatches = [];
const re = /<h([23])[^>]*>([\s\S]*?)<\/h\1>/g;
let m;
while ((m = re.exec(body))!== null) {
const text = stripHtml(m[2]);
if (!text) continue;
const paid = sepIndex >= 0? m.index > sepIndex: false;
headings.push({
level: Number(m[1]),
text,
paid,
});
headingMatches.push({
level: Number(m[1]),
text,
paid,
start: m.index,
end: m.index + m[0].length,
});
}

// separator はタグの属性値として現れるため、slice すると末尾がタグの途中で
// 切れることがある。閉じていないタグの残骸は取り除いてからテキスト化する。
const freeHtml = (sepIndex >= 0? body.slice(0, sepIndex): body).replace(
/<[^>]*$/,
''
);
const freeText = stripHtml(freeHtml);

// 見出しが取れない記事向け：段落の冒頭文から構成ブロックを推定する。
// 無料部分・有料側（separator以降に本文が含まれている場合）の両方を段落に割り、
// paid フラグで有料ラインの位置も推定できるようにする。
let estimatedBlocks = [];
let estimatedRaw = [];
let structureSource = headings.length? 'headings': 'none';
if (!headings.length && body) {
// separator は有料側先頭段落の属性値（UUID）として現れるため、
// その属性を含むタグの先頭から切り始めないと属性の残骸がテキストに混ざる
let paidHtml = '';
if (sepIndex >= 0) {
const tagStart = body.lastIndexOf('<', sepIndex);
paidHtml = body.slice(tagStart >= 0? tagStart: sepIndex);
}
const paras = [];
for (const [html, paid] of [
[freeHtml, false],
[paidHtml, true],
]) {
if (!html) continue;
for (const line of stripHtml(html).split('\n')) {
const t = line.trim();
if (t) paras.push({ text: t, paid });
}
}
const blocks = [];
let cur = null;
for (const p of paras) {
if (!cur || cur.paid!== p.paid) {
if (cur) blocks.push(cur);
cur = { lead: '', chars: 0, paid: p.paid, _text: '' };
}
cur._text += p.text;
cur.chars += p.text.length;
if (cur.chars >= 120) {
blocks.push(cur);
cur = null;
}
}
if (cur) blocks.push(cur);
// 先頭文を lead にし、ブロック数を上限で抑える（超過分は末尾に寄せる）
estimatedRaw = blocks;
estimatedBlocks = blocks.slice(0, 20).map((b, i, arr) => {
if (i === arr.length - 1 && blocks.length > 20) {
b.chars = blocks.slice(19).reduce((s, x) => s + x.chars, 0);
b._text = blocks[19]._text;
}
const m = b._text.match(/^[^。！？\n]{1,60}[。！？]?/);
return {
lead: (m? m[0]: b._text.slice(0, 60)).trim(),
chars: b.chars,
paid: b.paid,
};
});
if (estimatedBlocks.length) structureSource = 'estimated';
}

// 構成マップ用ブロックを組み立てる。
// 有料ライン以降のブロックは見出し（または冒頭文）だけを載せ、本文は使わない。
let mapBlocks = [];
if (headingMatches.length) {
const raw = [];
const firstStart = headingMatches[0].start;
const preEnd = sepIndex >= 0? Math.min(firstStart, sepIndex): firstStart;
const preText = stripHtml(body.slice(0, preEnd));
if (preText.trim().length >= 10) {
raw.push({ title: '（冒頭）', level: 2, text: preText, paid: false });
}
headingMatches.forEach((hm, i) => {
const segStart = hm.end;
const segEnd = i + 1 < headingMatches.length? headingMatches[i + 1].start: body.length;
let text = null;
if (!hm.paid) {
const end = sepIndex >= 0? Math.min(segEnd, sepIndex): segEnd;
text = stripHtml(body.slice(segStart, end));
}
raw.push({ title: hm.text, level: hm.level, text, paid: hm.paid });
});
mapBlocks = buildMapBlocks(raw);
} else if (estimatedRaw.length) {
const raw = estimatedRaw.map((b) => {
const mm = b._text.match(/^[^。！？\n]{1,60}[。！？]?/);
return {
title: (mm? mm[0]: b._text.slice(0, 60)).trim(),
level: 2,
text: b.paid? null: b._text,
paid: b.paid,
chars: b.chars,
};
});
mapBlocks = buildMapBlocks(raw);
}

const titleAnalysis = analyzeTitle(d.name || '');
const blueprint = buildBlueprint(mapBlocks);
const psychFlow = buildPsychFlow(blueprint);
const paywallAnalysis = isPaidArticle
? buildPaywallAnalysis(mapBlocks, headings, freeText, sepIndex >= 0)
: null;

return {
key,
mapBlocks,
titleAnalysis,
blueprint,
psychFlow,
paywallAnalysis,
title: d.name || '',
author: (d.user && (d.user.nickname || d.user.name)) || '',
urlname: (d.user && d.user.urlname) || '',
price: d.price || 0,
likes: d.like_count || 0,
publishAt: d.publish_at || null,
url:
d.user && d.user.urlname
? `https://note.com/${d.user.urlname}/n/${key}`
: `https://note.com/n/${key}`,
isPaid: isPaidArticle,
freeTextChars: freeText.length,
freeText,
headings,
estimatedBlocks,
structureSource,
boundaryFound: sepIndex >= 0,
};
}

// ---- ジャンル分析 ----
const FEATURE_DEFS = [
{
id: 'pain_opening',
label: '冒頭に読者の悩みがある',
test: (text) =>
/悩|困っ|つら|不安|疲れ|どうすれば|ませんか|ないですか|でしょうか/.test(
text.slice(0, 300)
),
},
{
id: 'personal_story',
label: '書き手の体験談がある',
test: (text) => /私(は|も)|当時|経験|実は私/.test(text),
},
{
id: 'solution_tease',
label: '解決策・方法を予告している',
test: (text) => /方法|コツ|手順|ステップ|ポイント|やり方|秘訣/.test(text),
},
{
id: 'benefit_clear',
label: '読むとどうなるかが明示されている',
test: (text) => /できるよう|わかる|学べる|得られる|身につ|変わります/.test(text),
},
{
id: 'numbers_proof',
label: '数字や実績を提示している',
test: (text, title) => /\d/.test(title) || /\d{2,}/.test(text),
},
{
id: 'bonus',
label: '購入特典がある',
test: (text) => /特典|プレゼント|限定/.test(text),
},
];

const HOOK_WORDS = [
'完全', '教科書', '方法', 'コツ', '初心者', '秘密', '全公開', 'ロードマップ',
'まとめ', '実録', '体験', '保存版', '入門', '攻略', '大全', '解説',
];

// 無料記事の共通点（全文が公開情報として取得できる前提で数える）
const FEATURE_DEFS_FREE = [
{
id: 'pain_opening',
label: '冒頭に読者の悩みがある',
test: (text) =>
/悩|困っ|つら|不安|疲れ|どうすれば|ませんか|ないですか|でしょうか/.test(
text.slice(0, 300)
),
},
{
id: 'personal_story',
label: '書き手の体験談がある',
test: (text) => /私(は|も)|当時|経験|実は私/.test(text),
},
{
id: 'solution_tease',
label: '解決策・方法を予告している',
test: (text) => /方法|コツ|手順|ステップ|ポイント|やり方|秘訣/.test(text),
},
{
id: 'benefit_clear',
label: '読むとどうなるかが明示されている',
test: (text) => /できるよう|わかる|学べる|得られる|身につ|変わります/.test(text),
},
{
id: 'numbers_proof',
label: '数字や実績を提示している',
test: (text, title) => /\d/.test(title) || /\d{2,}/.test(text),
},
{
id: 'cta_induction',
label: '締めにフォロー・有料記事・LINE等への誘導がある',
test: (text) =>
/フォロー|有料記事|有料note|メンバーシップ|公式LINE|LINE登録|マガジン|購読|メルマガ|プロフィール(から|のリンク)/.test(
text.slice(-600)
),
},
];

function computeTitlePatterns(articles) {
const titles = articles.map((a) => a.title);
return {
base: titles.length,
withNumbers: titles.filter((t) => /\d/.test(t)).length,
withQuestion: titles.filter((t) => /？|\?|でしょうか|ませんか/.test(t)).length,
withBrackets: titles.filter((t) => /|「|」/.test(t)).length,
avgLength: titles.length
? Math.round(titles.reduce((s, t) => s + t.length, 0) / titles.length)
: null,
hookWords: HOOK_WORDS.map((w) => ({
word: w,
count: titles.filter((t) => t.includes(w)).length,
}))
.filter((x) => x.count > 0)
.sort((a, b) => b.count - a.count)
.slice(0, 8),
};
}

async function fetchDetails(articles, detailTop) {
if (!articles.length) return [];
const details = await Promise.all(
articles
.slice(0, detailTop)
.map((a) => fetchArticleData(a.key).catch(() => null))
);
return details.filter(Boolean);
}

export async function fetchGenreData(query, opts = {}) {
const mode = opts.mode === 'free'? 'free': 'paid';
const perPage = 20;
const top = opts.top?? 30;
const detailTop = opts.detailTop?? 10;

const seen = new Map();
if (mode === 'paid') {
const pages = opts.pages?? 5;
for (let p = 0; p < pages; p++) {
const start = p * perPage;
const url = `https://note.com/api/v3/searches?context=note_for_sale&q=${encodeURIComponent(
query
)}&size=${perPage}&start=${start}`;
const j = await noteFetch(url);
const contents = (j.data && j.data.notes_for_sale && j.data.notes_for_sale.contents) || [];
if (!contents.length) break;
for (const n of contents) {
if ((n.price || 0) > 0 && n.key &&!seen.has(n.key)) {
seen.set(n.key, normalizeNote(n));
}
}
if (j.data.notes_for_sale.is_last_page) break;
}
} else {
// 無料: context=note の data.notes.contents から price===0 を仕分ける。
// 有料が混ざるため、有料モードより多めにページをめくる。
const pages = opts.pages?? 8;
for (let p = 0; p < pages; p++) {
const start = p * perPage;
const url = `https://note.com/api/v3/searches?context=note&q=${encodeURIComponent(
query
)}&size=${perPage}&start=${start}`;
const j = await noteFetch(url);
const bucket = (j.data && j.data.notes) || {};
const contents = bucket.contents || [];
if (!contents.length) break;
for (const n of contents) {
if ((n.price || 0) === 0 && n.key &&!seen.has(n.key)) {
seen.set(n.key, normalizeNote(n));
}
}
if (bucket.is_last_page) break;
}
}

const articles = [...seen.values()]
.sort((a, b) => b.likes - a.likes)
.slice(0, top);

const titlePatterns = computeTitlePatterns(articles);

if (mode === 'free') {
// 無料記事は全文（＝freeText）が公開情報として取れるので、
// 本文文字数の中央値と全文ベースの共通点を算出する
const valid = await fetchDetails(articles, detailTop);
const featureBase = valid.length;
const features = featureBase
? FEATURE_DEFS_FREE.map((f) => ({
id: f.id,
label: f.label,
count: valid.filter((d) => f.test(d.freeText, d.title)).length,
}))
: null;
return {
query,
mode,
source: 'note.com公開検索（api/v3）',
fetchedAt: new Date().toISOString(),
collectedFree: seen.size,
summary: {
articleCount: articles.length,
priceMedian: null,
likesMedian: median(articles.map((a) => a.likes)),
bodyCharsMedian: featureBase
? median(valid.map((d) => d.freeTextChars))
: null,
bodyCharsBase: featureBase,
freeCharsAvg: null,
freeCharsBase: 0,
},
articles,
titlePatterns,
features,
featureBase,
note: 'noteの公開検索は緩いマッチングのため、ジャンルと無関係な記事が混ざる場合があります。スキ数は「売れた数」ではありません。共通点は無料記事の全文（公開情報）から数えたものです。',
};
}

// 有料: 無料部分の文字数と特徴は、上位 detailTop 件の本文を読んで算出
let freeCharsAvg = null;
let features = null;
let featureBase = 0;
if (articles.length) {
const valid = await fetchDetails(articles, detailTop);
featureBase = valid.length;
if (valid.length) {
freeCharsAvg = Math.round(
valid.reduce((s, d) => s + d.freeTextChars, 0) / valid.length
);
features = FEATURE_DEFS.map((f) => ({
id: f.id,
label: f.label,
count: valid.filter((d) => f.test(d.freeText, d.title)).length,
}));
}
}

return {
query,
mode,
source: 'note.com公開検索（api/v3）',
fetchedAt: new Date().toISOString(),
collectedPaid: seen.size,
summary: {
articleCount: articles.length,
priceMedian: median(articles.map((a) => a.price)),
likesMedian: median(articles.map((a) => a.likes)),
freeCharsAvg,
freeCharsBase: featureBase,
},
articles,
titlePatterns,
features,
featureBase,
note: 'noteの公開検索は緩いマッチングのため、ジャンルと無関係な記事が混ざる場合があります。スキ数は「売れた数」ではありません。',
};
}

// ---- HTTP ハンドラ共通 ----
export function setCommonHeaders(res) {
res.setHeader('Access-Control-Allow-Origin', '*');
res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
// 24時間キャッシュ（CDN側）
res.setHeader(
'Cache-Control',
'public, s-maxage=86400, stale-while-revalidate=604800'
);
}

export function getQueryParam(req, name) {
if (req.query && req.query[name]) return req.query[name];
try {
const u = new URL(req.url, 'http://localhost');
return u.searchParams.get(name);
} catch {
return null;
}
}
