// ===========================================
// 順豐香港網點客戶端 (SF Express HK service network client)
//   - 打順豐「查詢服務網點」接口，按地區關鍵字掃描蒐集網點
//   - requestBody 必須 JSON.stringify 後同一字串用嚟做 MD5 簽名
//   - 注意：body 唔可以帶 country 欄位（帶咗一律回 success:false）
//   - pageSize 上限 10、pageNo 無效 → 每個關鍵字每類型最多回最近 10 間，
//     所以要靠大量地區關鍵字掃描去覆蓋全港
// ===========================================
'use strict';

const crypto = require('crypto');

const SF_API_BASE = 'https://ucmp-x.sf-express.com';
const SF_QUERY_PATH = '/cx-x-order/xorder/query/serviceNetworkStation';

const SF_APP_ID = process.env.SF_APP_ID || 'x-valid-fej8df2kj12sf';
const SF_APP_KEY = process.env.SF_APP_KEY || 'al860a8eb1ae49ae93d0079d81515vin';

// deptType：1=順豐營業點、2=便利店、6=智能櫃（4 於香港回 failed，唔用）
const SF_DEPT_TYPES = [1, 2, 6];
const SF_DEPT_TYPE_NAMES = { 1: '順豐營業點', 2: '便利店', 6: '智能櫃' };

// 香港地區關鍵字掃描清單（覆蓋港九新界離島主要區域）
const HK_KEYWORDS = [
  // 香港島
  '中環', '上環', '西環', '堅尼地城', '西營盤', '半山', '金鐘',
  '灣仔', '銅鑼灣', '跑馬地', '大坑', '北角', '炮台山',
  '鰂魚涌', '太古', '西灣河', '筲箕灣', '柴灣', '小西灣',
  '香港仔', '鴨脷洲', '薄扶林', '數碼港', '赤柱', '淺水灣', '山頂',
  // 九龍
  '尖沙咀', '佐敦', '油麻地', '旺角', '太子', '大角咀',
  '深水埗', '長沙灣', '荔枝角', '美孚', '石硤尾',
  '九龍城', '土瓜灣', '紅磡', '何文田',
  '黃大仙', '鑽石山', '慈雲山', '新蒲崗',
  '九龍灣', '牛頭角', '觀塘', '藍田', '油塘',
  // 新界東
  '沙田', '大圍', '馬鞍山', '火炭', '大埔', '粉嶺', '上水', '西貢', '沙頭角', '落馬洲',
  '將軍澳', '調景嶺', '坑口', '寶琳',
  // 新界西
  '荃灣', '葵涌', '葵芳', '青衣', '深井', '屯門', '元朗', '天水圍', '錦田', '洪水橋', '大欖',
  // 離島
  '東涌', '愉景灣', '長洲', '坪洲', '南丫島', '梅窩', '大澳',
];

// ===========================================
// 香港三大區域：先分區域（香港／九龍／新界），再分地區
// 每個區域列出所屬地區（中英對照，覆蓋順豐中文關鍵字同後台英文地區清單）
// ===========================================
const HK_REGIONS = ['香港', '九龍', '新界'];

const HK_DISTRICTS_BY_REGION = {
  香港: [
    '中環', '上環', '西環', '堅尼地城', '西營盤', '半山', '金鐘',
    '灣仔', '銅鑼灣', '跑馬地', '大坑', '北角', '炮台山',
    '鰂魚涌', '太古', '西灣河', '筲箕灣', '柴灣', '小西灣',
    '香港仔', '鴨脷洲', '薄扶林', '數碼港', '赤柱', '淺水灣', '山頂',
    'Central', 'Admiralty', 'Mid-Levels', 'Sheung Wan', 'Wan Chai',
    'Causeway Bay', 'North Point', 'Quarry Bay', 'Tai Koo', 'Shau Kei Wan',
    'Chai Wan', 'Pok Fu Lam', 'Aberdeen', 'Stanley', 'Repulse Bay',
  ],
  九龍: [
    '尖沙咀', '佐敦', '油麻地', '旺角', '太子', '大角咀',
    '深水埗', '長沙灣', '荔枝角', '美孚', '石硤尾',
    '九龍城', '土瓜灣', '紅磡', '何文田',
    '黃大仙', '鑽石山', '慈雲山', '新蒲崗',
    '九龍灣', '牛頭角', '觀塘', '藍田', '油塘',
    'Tsim Sha Tsui', 'Jordan', 'Yau Ma Tei', 'Mong Kok', 'Prince Edward',
    'Sham Shui Po', 'Cheung Sha Wan', 'Kowloon City', 'Hung Hom',
    'To Kwa Wan', 'Wong Tai Sin', 'Diamond Hill', 'Kwun Tong',
    'Kowloon Bay', 'Lam Tin', 'Yau Tong',
  ],
  新界: [
    '沙田', '大圍', '馬鞍山', '火炭', '大埔', '粉嶺', '上水', '西貢', '沙頭角', '落馬洲',
    '將軍澳', '調景嶺', '坑口', '寶琳',
    '荃灣', '葵涌', '葵芳', '青衣', '深井', '屯門', '元朗', '天水圍', '錦田', '洪水橋', '大欖',
    '東涌', '愉景灣', '長洲', '坪洲', '南丫島', '梅窩', '大澳',
    'Sha Tin', 'Ma On Shan', 'Tai Wai', 'Fo Tan', 'Tai Po',
    'Fanling', 'Sheung Shui', 'Sai Kung', 'Tseung Kwan O', 'Tiu Keng Leng',
    'Tsuen Wan', 'Kwai Chung', 'Tsing Yi', 'Tuen Mun', 'Yuen Long',
    'Hung Shui Kiu', 'Tin Shui Wai', 'Kam Tin',
    'Tung Chung', 'Discovery Bay', 'Lantau', 'Cheung Chau', 'Lamma Island', 'Peng Chau',
  ],
};

const REGION_OF_DISTRICT = {};
for (const region of HK_REGIONS) {
  for (const d of HK_DISTRICTS_BY_REGION[region]) REGION_OF_DISTRICT[d] = region;
}

function buildSign(nonceStr, requestBody) {
  const raw = `appId=${SF_APP_ID}&nonceStr=${nonceStr}&requestBody=${requestBody}&key=${SF_APP_KEY}`;
  return crypto.createHash('md5').update(raw, 'utf8').digest('hex').toUpperCase();
}

function makeNonce() {
  return String(Date.now()) + String(Math.floor(Math.random() * 100000));
}

/** 將順豐原始網點物件正規化成系統用嘅欄位。 */
function normalizePoint(p) {
  const deptType = Number(p && p.deptType);
  return {
    code: String((p && (p.serviceCode || p.id)) || '').trim(),
    name: String((p && p.name) || '').trim(),
    address: String((p && p.address) || '').trim(),
    latitude: p && p.latitude != null ? Number(p.latitude) : null,
    longitude: p && p.longitude != null ? Number(p.longitude) : null,
    serviceType: SF_DEPT_TYPE_NAMES[deptType] || (p && p.deptType != null ? String(p.deptType) : ''),
    telephone: String((p && p.telephone) || '').trim(),
    serviceTime: String((p && p.serviceTime) || '').trim(),
  };
}

/**
 * 查一個關鍵字 + 一個類型的網點。
 * success:false 一律當「冇資料」回空陣列（唔拋錯）。
 */
async function queryNetworkStation({ address, deptType, pageNo = 1, pageSize = 10 } = {}) {
  const nonceStr = makeNonce();
  const payload = { address, deptType: Number(deptType), pageNo, pageSize };
  const requestBody = JSON.stringify(payload);
  const headers = {
    'Content-Type': 'application/json;charset=UTF-8',
    appId: SF_APP_ID,
    nonceStr,
    sign: buildSign(nonceStr, requestBody),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  let data;
  try {
    const res = await fetch(SF_API_BASE + SF_QUERY_PATH, {
      method: 'POST',
      headers,
      body: requestBody,
      signal: controller.signal,
    });
    if (!res.ok) throw new Error(`順豐接口 HTTP ${res.status}`);
    data = await res.json();
  } finally {
    clearTimeout(timer);
  }

  if (!data || data.success !== true) return [];
  const rows = data.obj && Array.isArray(data.obj.result) ? data.obj.result : [];
  return rows.map(normalizePoint).filter((p) => p.code);
}

/**
 * 由網點名稱／地址推斷地區（配對最長嘅地區關鍵字）。
 * 順豐接口嘅關鍵字定位唔完全準確，直接由地址抽地區標籤更可靠。
 * 搵唔到就回 fallback（通常係搜尋用嘅關鍵字）。
 */
function deriveDistrict(name, address, fallback) {
  const hay = `${name || ''} ${address || ''}`;
  let best = '';
  for (const kw of HK_KEYWORDS) {
    if (kw.length > best.length && hay.includes(kw)) best = kw;
  }
  return best || fallback || '其他';
}

/**
 * 由地區名推斷所屬區域（香港／九龍／新界）。
 * 支援中英地區名；搵唔到回空字串。
 */
function deriveRegion(district) {
  const name = String(district || '').trim();
  if (!name) return '';
  if (REGION_OF_DISTRICT[name]) return REGION_OF_DISTRICT[name];
  // 後備：用最長子字串配對（例如「旺角西」）
  let best = '';
  for (const d of Object.keys(REGION_OF_DISTRICT)) {
    if (d.length > best.length && name.includes(d)) best = d;
  }
  return best ? REGION_OF_DISTRICT[best] : '';
}

/** 掃一個關鍵字（跑齊 1/2/6 三種類型），回傳去重後嘅網點陣列。 */
async function fetchPointsForKeyword(keyword) {
  const seen = new Set();
  const out = [];
  for (const deptType of SF_DEPT_TYPES) {
    let rows = [];
    try {
      rows = await queryNetworkStation({ address: keyword, deptType });
    } catch (e) {
      // 單一類型失敗唔中斷其餘類型
      continue;
    }
    for (const r of rows) {
      if (!r.code || seen.has(r.code)) continue;
      seen.add(r.code);
      out.push(r);
    }
  }
  return out;
}

module.exports = {
  SF_API_BASE,
  SF_QUERY_PATH,
  SF_DEPT_TYPES,
  SF_DEPT_TYPE_NAMES,
  HK_KEYWORDS,
  HK_REGIONS,
  HK_DISTRICTS_BY_REGION,
  buildSign,
  normalizePoint,
  deriveDistrict,
  deriveRegion,
  queryNetworkStation,
  fetchPointsForKeyword,
};
