const crypto = require('crypto');
const { put, get } = require('@vercel/blob');

const MAX_BODY_BYTES = 262144; // 256 KB

function sanitizeKey(raw) {
  const s = String(raw || '').trim();
  if (s.length < 4 || s.length > 64) return null;
  return s;
}

function blobPathForKey(key) {
  const hash = crypto.createHash('sha256').update(`civil-cbt-sync:${key}`).digest('hex');
  return `sync/${hash}.json`;
}

function mergeMetaMap(a, b) {
  const out = {};
  for (const src of [a, b]) {
    if (!src || typeof src !== 'object') continue;
    for (const [id, entry] of Object.entries(src)) {
      if (typeof id !== 'string' || id.length > 24 || !entry || typeof entry !== 'object') continue;
      const v = entry.v ? 1 : 0;
      const t = Number(entry.t) || 0;
      if (!out[id] || t >= out[id].t) {
        out[id] = { v, t };
      }
    }
  }
  return out;
}

function mergePayloads(existing, incoming) {
  if (!existing || typeof existing !== 'object') return incoming;
  if (!incoming || typeof incoming !== 'object') return existing;

  const wrongMeta = mergeMetaMap(existing.wrongMeta, incoming.wrongMeta);
  const bmMeta = mergeMetaMap(existing.bmMeta, incoming.bmMeta);

  const exQuizT = Number(existing.activeQuizUpdatedAt || 0);
  const inQuizT = Number(incoming.activeQuizUpdatedAt || 0);
  const useIncomingQuiz = inQuizT >= exQuizT;

  return {
    v: 1,
    updatedAt: Math.max(Number(existing.updatedAt || 0), Number(incoming.updatedAt || 0), Date.now()),
    wrongMeta,
    bmMeta,
    activeQuiz: useIncomingQuiz ? (incoming.activeQuiz || null) : (existing.activeQuiz || null),
    activeQuizUpdatedAt: useIncomingQuiz ? inQuizT : exQuizT,
  };
}

async function readCloudState(pathname) {
  try {
    const res = await get(pathname, { access: 'private', useCache: false });
    if (!res || res.statusCode !== 200 || !res.stream) return null;
    const text = await new Response(res.stream).text();
    return JSON.parse(text);
  } catch (err) {
    if (err && (err.status === 404 || /not\s*found/i.test(String(err.message || '')))) {
      return null;
    }
    throw err;
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  try {
    if (req.method === 'GET') {
      const key = sanitizeKey(req.query && req.query.key);
      if (!key) {
        return res.status(400).json({ error: '동기화 코드는 4~64자로 입력해 주세요.' });
      }
      const pathname = blobPathForKey(key);
      const data = await readCloudState(pathname);
      return res.status(200).json({ exists: Boolean(data), data });
    }

    if (req.method === 'POST') {
      const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
      if (!body || typeof body !== 'object') {
        return res.status(400).json({ error: 'Invalid JSON body' });
      }
      const rawSize = Buffer.byteLength(JSON.stringify(body), 'utf8');
      if (rawSize > MAX_BODY_BYTES) {
        return res.status(413).json({ error: 'Payload too large' });
      }

      const key = sanitizeKey(body.key);
      if (!key) {
        return res.status(400).json({ error: '동기화 코드는 4~64자로 입력해 주세요.' });
      }
      const incoming = body.data;
      if (!incoming || typeof incoming !== 'object') {
        return res.status(400).json({ error: 'Missing sync data' });
      }

      const pathname = blobPathForKey(key);
      const existing = await readCloudState(pathname);
      const merged = mergePayloads(existing, incoming);

      await put(pathname, JSON.stringify(merged), {
        access: 'private',
        allowOverwrite: true,
        addRandomSuffix: false,
        contentType: 'application/json',
      });

      return res.status(200).json({ ok: true, data: merged });
    }

    return res.status(405).json({ error: 'Method Not Allowed' });
  } catch (err) {
    console.error('[api/sync] error:', err);
    return res.status(500).json({ error: '동기화 서버 오류가 발생했습니다.' });
  }
};
