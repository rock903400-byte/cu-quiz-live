# 儲互社研習搶答

研習現場用的大螢幕搶答：講師的電腦接投影機開大螢幕，學員用手機掃 QR code 進場，手機出甲乙丙三張牌，大螢幕出題、念題目，每題公布答案後看排名（答對題數多的在前，一樣多比答對那幾題的總秒數）。

- 網址：<https://cu-quiz-live.pages.dev/>
- 講師大螢幕：<https://cu-quiz-live.pages.dev/?host>（加 `&new` 會開新房間）
- 學員：掃大螢幕上的 QR code，或打開網址輸入 4 碼房號
- 題目：沿用《儲互社專職決鬥王》的 6 關 33 題與語音（`public/data/quiz_data.js`，由遊戲主檔產生）

## 架構

| 位置 | 用途 |
| --- | --- |
| `public/` | 網站（Cloudflare Pages）：`index.html` 同一頁兩種畫面（`?host` 大螢幕／手機） |
| `functions/api/[[path]].js` | `/api/room/<房號>/<create\|info\|ws>` 轉給房間服務 |
| `server/` | 房間服務（Cloudflare Durable Object，一個房號一個）：收答案、計時、算排名 |
| `server/wrangler.dev.toml` | 本機測試：一支程式同時提供網站、/api 和房間 |

- 作答秒數以伺服器收到的時間計算；公布答案前，手機收不到正解、法源和提醒。
- 只存學員自己輸入的暱稱，不存任何 LINE 資料；房間結束 1 分鐘、或 24 小時沒動靜就整間刪除。
- 正式網址會先確認是不是來福（LINE 官方帳號 @721byaqh）好友；本機與預覽網址不檢查。

## 本機測試

```
cd server
npx wrangler dev -c wrangler.dev.toml --port 8787
```

打開 <http://localhost:8787/?host> 當大螢幕，另開 <http://localhost:8787/?room=房號> 當手機。

## 部署

```
npx wrangler deploy -c server/wrangler.toml
npx wrangler pages deploy --project-name cu-quiz-live --branch main
```
