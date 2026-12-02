// ===========================================
// 順豐香港網點查詢客戶端
// 逆向自順豐香港網點頁（ucmp-x.sf-express.com）前端 bundle。
//
// 接口：POST /cx-x-order/xorder/query/serviceNetworkStation
// 簽名：MD5("appId={appId}&nonceStr={nonce}&requestBody={json}&key={key}") 轉大寫，
//       連同 appId / nonceStr 一併放喺 HTTP header。
//
// 注意：呢個接口係「關鍵字／就近」搜尋型，每次最多回 20 筆，冇「一次過 dump 全部」
// 端點。要拎齊全部網點，需要用地區／地段關鍵字掃描，再按 serviceCode 去重。
// 前端憑證寫死喺順豐網頁；若日後失效，可用環境變數覆蓋。
// ===========================================

const crypto = require('crypto');

const SF_API_BASE = (process.env.SF_NETWORK_API_BASE || 'https://ucmp-x.sf-express.com').replace(/\/+$/, '');
const SF_APP_ID = process.env.SF_NETWORK_APP_ID || 'x-valid-fej8df2kj12sf';
const SF_APP_KEY = process.env.SF_NETWORK_KEY || 'al860a8eb1ae49ae93d0079d81515vin';

const SF_PATH = '/cx-x-order/xorder/query/serviceNetworkStation';

// HK 只支援 1（順豐營業點）、2（便利店）、6（智能櫃）；4 於 HK 回失敗。
const SF_DEPT_TYPES = ['1', '2', '6'];
const SF_DEPT_TYPE_NAMES = { 1: '順豐營業點', 2: '便利店', 6: '智能櫃' };

// 香港主要地區／地段關鍵字（用於掃描全部網點；關鍵字亦會成為該網點嘅地區標籤）
const HK_KEYWORDS = [
  // 香港島
  '中環', '上環', '西環', '堅尼地城', '金鐘', '半山', '山頂', '灣仔', '銅鑼灣', '跑馬地',
  '北角', '鰂魚涌', '太古', '西灣河', '筲箕灣', '柴灣', '香港仔', '鴨脷洲', '薄扶林', '赤柱',
  // 九龍
  '尖沙咀', '佐敦', '油麻地', '旺角', '太子', '大角咀', '深水埗', '長沙灣', '荔枝角', '石硤尾',
  '美孚', '九龍城', '紅磡', '土瓜灣', '何文田', '九龍塘', '黃大仙', '鑽石山', '慈雲山', '樂富',
  '新蒲崗', '觀塘', '九龍灣', '牛頭角', '藍田', '油塘',
  // 新界
  '葵涌', '葵芳', '青衣', '荃灣', '屯門', '元朗', '天水圍', '粉嶺', '上水', '大埔',
  '沙田', '大圍', '馬鞍山', '火炭', '西貢', '將軍澳',
  // 離島
  '東涌', '愉景灣', '長洲', '坪洲', '南丫島',
];

function signBody(requestBody) {
  const nonceStr = crypto.randomBytes(16).toString('hex');
  const sign = crypto
    .createHash('md5')
    .update(`appId=${SF_APP_ID}&nonceStr=${nonceStr}&requestBody=${requestBody}&key=${SF_APP_KEY}`)
    .digest('hex')
    .toUpperCase();
  return { nonceStr, sign };
}

async function queryNetworkStation(payload, { timeoutMs = 10000 } = {}) {
  const body = JSON.stringify(payload);
  const { nonceStr, sign } = signBody(body);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${SF_API_BASE}${SF_PATH}`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json;charset=UTF-8',
        appId: SF_APP_ID,
        sign,
        nonceStr,
        fromUIP: '1',
        msgid: crypto.randomUUID(),
        Origin: SF_API_BASE,
        Referer: `${SF_API_BASE}/v2/hk/network/home`,
        'User-Agent': 'Mozilla/5.0',
      },
      body,
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) throw new Error(`順豐網點接口 HTTP ${res.status}`);
  const json = await res.json();
  if (!json) return [];
  if (json.success === true) {
    return Array.isArray(json.obj && json.obj.result) ? json.obj.result : [];
  }
  // success=false 多數係「該關鍵字／類型無網點」（errorMessage 為 null），
  // 唔應視為錯誤而中斷其他類型嘅查詢。
  if (json.errorMessage) {
    throw new Error(`順豐網點接口錯誤：${json.errorMessage}`);
  }
  return [];
}

function normalizePoint(p) {
  const code = p && (p.serviceCode || p.id);
  if (!code) return null;
  return {
    code: String(code),
    name: p.name || '',
    address: p.address || '',
    latitude: p.latitude ?? null,
    longitude: p.longitude ?? null,
    serviceType: p.deptType ?? null,
    telephone: (p.telephone || '').trim() || null,
    serviceTime: (p.serviceTime || '').trim() || null,
  };
}

// 拉取單一關鍵字下、所有支援類型嘅網點，並按 code 去重
async function fetchPointsForKeyword(keyword) {
  const byCode = new Map();
  let lastError = null;
  for (const deptType of SF_DEPT_TYPES) {
    let list = [];
    try {
      list = await queryNetworkStation({
        address: keyword,
        deptType,
        distance: 3000,
        count: 20,
        region: { province: '香港', city: '', district: '' },
      });
    } catch (err) {
      // 單一類型失敗唔應該中斷其餘類型；若全部類型都失敗先向上拋。
      lastError = err;
      continue;
    }
    for (const raw of list) {
      const point = normalizePoint(raw);
      if (point && !byCode.has(point.code)) byCode.set(point.code, point);
    }
  }
  if (byCode.size === 0 && lastError) throw lastError;
  return [...byCode.values()];
}

module.exports = {
  SF_API_BASE,
  SF_DEPT_TYPES,
  SF_DEPT_TYPE_NAMES,
  HK_KEYWORDS,
  fetchPointsForKeyword,
  queryNetworkStation,
};
