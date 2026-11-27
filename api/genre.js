import { fetchGenreData, setCommonHeaders, getQueryParam } from './_note.js';

export default async function handler(req, res) {
  setCommonHeaders(res);
  if (req.method === 'OPTIONS') return res.status(204).end();
  const q = getQueryParam(req, 'q');
  if (!q) return res.status(400).json({ error: 'q（ジャンル名）が必要です' });
  // mode=free で無料記事モード。有料とはURLが変わるためCDNキャッシュも別キーになる
  const mode = getQueryParam(req, 'mode') === 'free' ? 'free' : 'paid';
  try {
    const data = await fetchGenreData(q, { mode });
    return res.status(200).json(data);
  } catch (e) {
    return res.status(502).json({ error: `取得に失敗しました: ${e.message}` });
  }
}
