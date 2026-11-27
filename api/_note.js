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

// separator が body 内にあれば、そこが無料/有料の境目
let sepIndex = -1;
if (separator) sepIndex = body.indexOf(separator);

const headings = [];
const re = /<h([23])[^>]*>([\s\S]*?)<\/h\1>/g;
let m;
while ((m = re.exec(body))!== null) {
const text = stripHtml(m[2]);
if (!text) continue;
headings.push({
level: Number(m[1]),
text,
paid: sepIndex >= 0? m.index > sepIndex: false,
});
}

const freeHtml = sepIndex >= 0? body.slice(0, sepIndex): body;
const freeText = stripHtml(freeHtml);

// 見出しが取れない記事向け：段落の冒頭文から構成ブロックを推定する。
// 無料部分・有料側（separator以降に本文が含まれている場合）の両方を段落に割り、
// paid フラグで有料ラインの位置も推定できるようにする。
let estimatedBlocks = [];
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

return {
key,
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
isPaid: (d.price || 0) > 0,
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
