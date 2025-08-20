
# Snake Arena Pro

多人連線吞食蛇（Node.js + Socket.IO），功能：
- 公開配對大廳（自動配桌）
- 觀戰模式（超過 4 人自動進觀戰）
- 簡易聊天室
- 伺服器權威狀態 + 指令節流（防外掛基礎）
- 延遲補償：client-side prediction + server reconciliation
- 排行榜（預設本機 JSON，亦可選 Supabase）

## 本機執行
```bash
npm i
npm start
# 開啟 http://localhost:3000
```

## 部署（Render / Fly.io）
- **Render**：Web Service，Build: `npm install`、Start: `node server.js`
- **Fly.io**：`fly launch` 產生設定；或用 Dockerfile 自行建置（此專案不附 Dockerfile，Render 可直接跑）

## 排行榜（可選 Supabase）
1. 建立一個 table（預設 `snake_leaderboard`），欄位：`name:text`, `score:int8`, `wins:int8`, `ts:timestamp`。
2. 設定 RLS 允許匿名 key `insert`/`select`（或你自行用 Service Key 跑 Server-Side）。
3. 複製 `.env.sample` → `.env`，填 `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_TABLE`。
4. 若不設定，預設使用 `leaderboard.json` 本機檔案記錄（部署在無法持久存儲的免費服務上會重置）。

## 反外掛說明
- 客戶端只送指令（方向 + 序號），伺服器才是唯一真實狀態。
- 每個玩家輸入節流（預設 30ms），過快的方向變更會被丟棄。
- 禁止 180 度直接反向（伺服器端驗證）。

## 延遲補償
- 客戶端送出帶序號的輸入並立即本地預測移動。
- 伺服器週期廣播完整快照（包含該客戶端被確認的最後序號 ack）。
- 客戶端收到 ack 後，重新套用未被伺服器處理的輸入，達到平順且回正。

