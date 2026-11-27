// note.com 公開データ取得の共通ロジック
// 取得方法（2026-11-27 実証済み）:
// - 検索: GET https://note.com/api/v3/searches?context=note_for_sale&q=<query>&size=20&start=<n>
// → data.notes_for_sale.contents[] に有料記事だけが返り、name / price / like_count / key / user.urlname が入る
// (v2 は 404 で使えない。v3 が現行)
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

export async function fetchGenreData(query, opts = {}) {
const pages = opts.pages?? 5;
const perPage = 20;
const top = opts.top?? 30;
const detailTop = opts.detailTop?? 10;

const seen = new Map();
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

const articles = [...seen.values()]
.sort((a, b) => b.likes - a.likes)
.slice(0, top);

// タイトルの型（収集した有料記事すべてが対象）
const titles = articles.map((a) => a.title);
const titlePatterns = {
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

// 無料部分の文字数と特徴は、上位 detailTop 件の本文を読んで算出
let freeCharsAvg = null;
let features = null;
let featureBase = 0;
if (articles.length) {
const details = await Promise.all(
articles
.slice(0, detailTop)
.map((a) => fetchArticleData(a.key).catch(() => null))
);
const valid = details.filter(Boolean);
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
