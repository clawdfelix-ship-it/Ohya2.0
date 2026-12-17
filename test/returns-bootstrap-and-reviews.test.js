const test = require('node:test');
const assert = require('node:assert/strict');

const { CORE_BOOTSTRAP_STEPS } = require('../utils/dbBootstrap');

function freshGoogleReviews() {
  const modPath = require.resolve('../utils/googleReviews');
  delete require.cache[modPath];
  return require('../utils/googleReviews');
}

test('db bootstrap 補建 return_requests + order_status_histories（售後管理頁依賴）', () => {
  const names = CORE_BOOTSTRAP_STEPS.map((s) => s.name);
  assert.ok(names.includes('return requests'));
  assert.ok(names.includes('order status histories'));

  const returns = CORE_BOOTSTRAP_STEPS.find((s) => s.name === 'return requests');
  assert.match(returns.sql, /CREATE TABLE IF NOT EXISTS return_requests/i);
  assert.match(returns.sql, /REFERENCES orders\(id\)/i);
  assert.match(returns.sql, /return_method/i);

  const hist = CORE_BOOTSTRAP_STEPS.find((s) => s.name === 'order status histories');
  assert.match(hist.sql, /CREATE TABLE IF NOT EXISTS order_status_histories/i);
  assert.match(hist.sql, /REFERENCES orders\(id\)/i);
});

test('db bootstrap 補建 product_reviews（產品評論功能依賴）', () => {
  const step = CORE_BOOTSTRAP_STEPS.find((s) => s.name === 'product reviews');
  assert.ok(step);
  assert.match(step.sql, /CREATE TABLE IF NOT EXISTS product_reviews/i);
  assert.match(step.sql, /rating INTEGER NOT NULL CHECK/i);
});

test('googleReviews：未設定環境變數回 null（fail-open）', async () => {
  const origKey = process.env.GOOGLE_PLACES_API_KEY;
  const origId = process.env.GOOGLE_PLACE_ID;
  delete process.env.GOOGLE_PLACES_API_KEY;
  delete process.env.GOOGLE_PLACE_ID;
  try {
    const { fetchGoogleReviews } = freshGoogleReviews();
    assert.equal(await fetchGoogleReviews(), null);
  } finally {
    if (origKey !== undefined) process.env.GOOGLE_PLACES_API_KEY = origKey;
    if (origId !== undefined) process.env.GOOGLE_PLACE_ID = origId;
  }
});

test('googleReviews：設定後映射 Google Places 回應', async () => {
  const origKey = process.env.GOOGLE_PLACES_API_KEY;
  const origId = process.env.GOOGLE_PLACE_ID;
  const origFetch = global.fetch;
  process.env.GOOGLE_PLACES_API_KEY = 'test-key';
  process.env.GOOGLE_PLACE_ID = 'ChIJ_test';
  global.fetch = async () => ({
    ok: true,
    json: async () => ({
      displayName: { text: 'OHYA2.0' },
      rating: 4.7,
      userRatingCount: 120,
      googleMapsUri: 'https://maps.google.com/?cid=1',
      reviews: [
        {
          authorAttribution: { displayName: 'Wong', uri: 'https://x' },
          rating: 5,
          text: { text: 'Good' },
          relativePublishTimeDescription: '一個月前',
        },
      ],
    }),
  });
  try {
    const { fetchGoogleReviews } = freshGoogleReviews();
    const data = await fetchGoogleReviews();
    assert.equal(data.placeName, 'OHYA2.0');
    assert.equal(data.rating, 4.7);
    assert.equal(data.total, 120);
    assert.equal(data.reviews.length, 1);
    assert.equal(data.reviews[0].author, 'Wong');
    assert.equal(data.reviews[0].rating, 5);
    assert.equal(data.reviews[0].text, 'Good');
  } finally {
    global.fetch = origFetch;
    if (origKey !== undefined) process.env.GOOGLE_PLACES_API_KEY = origKey; else delete process.env.GOOGLE_PLACES_API_KEY;
    if (origId !== undefined) process.env.GOOGLE_PLACE_ID = origId; else delete process.env.GOOGLE_PLACE_ID;
  }
});
