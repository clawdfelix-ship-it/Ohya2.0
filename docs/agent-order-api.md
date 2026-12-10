# Agent 訂單 API 使用指引

呢份文件係俾自動化 agent（或你手動 curl）用嚟代客建立／查詢／取消訂單。

Base URL：`https://<你嘅生產網域>`

---

## 1. 認證

所有 `/api/agent/orders*` 請求都要帶 Bearer 憑證：

```
Authorization: Bearer <TOKEN>
Content-Type: application/json
```

- TOKEN 由後台 **API 憑證** 頁建立（`/admin/agent-credentials`，限超管），**只會顯示一次**。
- 憑證唔會過期前有效；過期或被撤銷就會回 `401 AGENT_AUTH_REQUIRED`。
- 憑證帶有 scope，缺 scope 會回 `403 SCOPE_REQUIRED`。

### Scope 一覽
| Scope | 用途 |
|---|---|
| `orders:write` | 建立訂單、取消訂單 |
| `orders:read` | 查詢訂單 |

### 用 script 建立憑證（無後台帳號時）
```bash
DATABASE_URL="postgres://..." node scripts/create-agent-credential.js \
  --name "Agent 客服" --scopes orders:read,orders:write --expires 2027-12-31
```
執行後畫面會印出一次性明文 token，即刻複製保存。

---

## 2. 建立訂單

```
POST /api/agent/orders
Authorization: Bearer <TOKEN>
Content-Type: application/json
Idempotency-Key: <每次請求唯一嘅字串，例如 UUID>
```

### Request body
```json
{
  "customer_email": "buyer@example.com",
  "contact_name": "陳大文",
  "contact_phone": "91234567",
  "contact_address": "香港沙田石門安群街3號",
  "note": "順豐站取件",
  "payment_method_code": "fps",
  "items": [
    { "product_id": 123, "quantity": 2 },
    { "product_id": 456, "quantity": 1 }
  ]
}
```

| 欄位 | 必填 | 規則 |
|---|---|---|
| `customer_email` | 否 | 有效 email、≤100 字。**有**且對到帳戶就掛返該帳戶；冇／對唔到就做 guest 單 |
| `contact_name` | **是** | 1–100 字 |
| `contact_phone` | **是** | 1–20 字 |
| `contact_address` | **是** | 1–500 字 |
| `note` | 否 | ≤2000 字，唔可以含 `<` `>` |
| `payment_method_code` | **是** | 只准 `bank_transfer` / `fps` / `payme` |
| `items` | **是** | 1–50 項；每項只准 `product_id`（正整數）同 `quantity`（1–999）；同一單唔可重複 `product_id` |

> **價格由系統按現價計算**，唔需要亦唔可以喺 request 傳任何價格。金額四捨五入到 1 位小數。

### 成功回應 `201`
```json
{
  "order_id": 101,
  "order_number": "OHYA-261210-000101",
  "user_id": 42,
  "total_amount": 280.0,
  "status": "pending"
}
```
（`user_id` 為 `null` 表示 guest 單。）

### curl 範例
```bash
curl -X POST "https://<網域>/api/agent/orders" \
  -H "Authorization: Bearer <TOKEN>" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{
    "contact_name":"陳大文","contact_phone":"91234567",
    "contact_address":"香港沙田石門安群街3號",
    "customer_email":"buyer@example.com",
    "payment_method_code":"fps",
    "items":[{"product_id":123,"quantity":2}]
  }'
```

---

## 3. 查詢訂單

需要 scope `orders:read`。

**按 order_id**
```
GET /api/agent/orders/<order_id>
```

**按訂單編號**
```
GET /api/agent/orders?order_number=OHYA-261210-000101
```

成功回應：
```json
{ "order": { "...": "..." }, "items": [ { "...": "..." } ] }
```
（回應帶 `Cache-Control: private, no-store`。）

---

## 4. 取消訂單

需要 scope `orders:write` 同 `Idempotency-Key`。

```
POST /api/agent/orders/<order_id>/cancel
Authorization: Bearer <TOKEN>
Idempotency-Key: <唯一字串>
```

成功回應 `200`：
```json
{ "success": true, "order_id": 101, "status": "cancelled" }
```

---

## 5. 幂等性（Idempotency-Key）

- **所有寫請求**（建立、取消）都**必須**帶 `Idempotency-Key`。
- 同一個 key + 完全相同嘅 body → 回放原本結果，唔會重複執行（回應會帶 `Idempotent-Replay: true`）。
- 同一個 key 但唔同 body → `409 IDEMPOTENCY_CONFLICT`。
- 建議每次請求用一個新 UUID。

---

## 6. 錯誤碼

| HTTP | code | 意思 |
|---|---|---|
| 401 | `AGENT_AUTH_REQUIRED` | 憑證缺失／無效／過期／被撤銷 |
| 403 | `SCOPE_REQUIRED` | 憑證缺所需 scope |
| 409 | `IDEMPOTENCY_CONFLICT` | 同一 key 用咗喺唔同 body |
| 422 | `VALIDATION_ERROR` | body 校驗失敗（`fields` 指出問題欄位） |
| 422 | `UNKNOWN_FIELDS` | 有未允許嘅欄位 |
| 422 | `DUPLICATE_ITEM` | items 有重複 `product_id` |
| 422 | `PRODUCT_UNAVAILABLE` | 有商品唔存在／唔係 active（`fields` 列出 id） |
| 422 | `INVALID_ID` / `INVALID_ORDER_NUMBER` | id／訂單編號格式錯 |
| 422 | `INVALID_ORDER_TRANSITION` | 訂單狀態唔准取消 |
| 404 | `ORDER_NOT_FOUND` | 訂單唔存在 |
| 429 | `AGENT_RATE_LIMITED` | 寫入太頻繁（每憑證每分鐘 30 次） |
| 500/503 | `AGENT_OPERATION_FAILED` / `AGENT_AUTH_UNAVAILABLE` | 伺服器暫時問題，可重試 |

---

## 7. 交帶 Agent 嘅一句話

> 你可唔可以幫我用以下 API 新增訂單？
> - `POST https://<網域>/api/agent/orders`
> - Header：`Authorization: Bearer <TOKEN>`、`Content-Type: application/json`、`Idempotency-Key: <每次唯一>`
> - Body：`{"contact_name":"...","contact_phone":"...","contact_address":"...","customer_email":"...","payment_method_code":"fps","items":[{"product_id":123,"quantity":2}]}`
> - 金額由系統按現價計，唔需要傳價。成功回 `201` 帶 `order_id` 同 `order_number`。
