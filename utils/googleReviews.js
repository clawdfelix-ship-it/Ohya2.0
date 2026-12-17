// Google 商家評價（Google Places API "New"）— 選用。
// 需要環境變數：
//   GOOGLE_PLACES_API_KEY  — Google Cloud 有啟用 Places API (New) 嘅 API Key
//   GOOGLE_PLACE_ID        — 商家嘅 Google Place ID（Places API 格式，例如 ChIJ...）
// 未設定或出錯時一律回 null（fail-open），前台元件唔會顯示。

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 小時
let cache = { at: 0, data: null };
let inFlight = null;

function getConfig() {
  const apiKey = String(process.env.GOOGLE_PLACES_API_KEY || '').trim();
  const placeId = String(process.env.GOOGLE_PLACE_ID || '').trim();
  if (!apiKey || !placeId) return null;
  return { apiKey, placeId };
}

function mapReview(review) {
  const r = review || {};
  const attribution = r.authorAttribution || {};
  return {
    author: attribution.displayName || 'Google 用戶',
    authorUrl: attribution.uri || null,
    rating: typeof r.rating === 'number' ? r.rating : 0,
    text: (r.text && r.text.text) || (r.originalText && r.originalText.text) || '',
    relativeTime: r.relativePublishTimeDescription || '',
    publishTime: r.publishTime || null,
  };
}

async function fetchGoogleReviews() {
  const config = getConfig();
  if (!config) return null;

  const now = Date.now();
  if (cache.data && now - cache.at < CACHE_TTL_MS) return cache.data;
  if (inFlight) return inFlight;

  const url = `https://places.googleapis.com/v1/places/${encodeURIComponent(config.placeId)}?languageCode=zh-HK`;

  inFlight = (async () => {
    try {
      const resp = await fetch(url, {
        headers: {
          'X-Goog-Api-Key': config.apiKey,
          'X-Goog-FieldMask': 'displayName,rating,userRatingCount,googleMapsUri,reviews',
        },
      });
      if (!resp.ok) {
        console.warn('Google reviews fetch failed:', resp.status);
        return cache.data || null;
      }
      const json = await resp.json();
      const data = {
        placeName: (json.displayName && json.displayName.text) || null,
        rating: typeof json.rating === 'number' ? json.rating : null,
        total: typeof json.userRatingCount === 'number' ? json.userRatingCount : 0,
        mapsUri: json.googleMapsUri || null,
        reviews: Array.isArray(json.reviews) ? json.reviews.map(mapReview) : [],
      };
      cache = { at: Date.now(), data };
      return data;
    } catch (err) {
      console.warn('Google reviews error:', err && err.message ? err.message : String(err));
      return cache.data || null;
    } finally {
      inFlight = null;
    }
  })();

  return inFlight;
}

module.exports = { fetchGoogleReviews };
