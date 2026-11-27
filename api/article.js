import { fetchArticleData, setCommonHeaders, getQueryParam } from './_note.js';

export default async function handler(req, res) {
  setCommonHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  const url = getQueryParam(req, 'url') || getQueryParam(req, 'key');
  if (!url)
    return res
      .status(400)
      .json({ error: 'url（note記事のURL）が必要です' });
  try {
    const data = await fetchArticleData(url);
    // 解剖表示に必要な範囲だけ返す（本文は抜粋のみ）
    const { freeText, ...rest } = data;
    return res.status(200).json({
      ...rest,
      freeExcerpt: freeText.slice(0, 400),
    });
  } catch (e) {
    return res.status(502).json({ error: `取得に失敗しました: ${e.message}` });
  }
}
