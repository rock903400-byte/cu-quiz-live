# 儲互社研習搶答

研習現場用的大螢幕派對遊戲：講師的電腦接投影機開大螢幕，學員用手機掃 QR code 進場，每人用自己的手機作答，大螢幕出題、主持人來福念題目，每題公布答案和個人排名。

- 網址：<https://cu-quiz-live.pages.dev/>
- 講師大螢幕：<https://cu-quiz-live.pages.dev/?host>（加 `&new` 會開新房間）
- 學員：掃大螢幕上的 QR code，或打開網址輸入 4 碼房號

## 玩法

一場分上下半場（上半場：選務；下半場：年度結算與選後交接），每個半場四輪小遊戲：

| 小遊戲 | 手機上怎麼玩 | 計分（每題最多 1000 分） |
| --- | --- | --- |
| 搶答 | 甲乙丙三選一 | 答對 500＋速度分 |
| 排時程順序 | 依序點出步驟，按送出 | 全對 500＋速度分；沒全對，每排對一個位置 100 分 |
| 找錯 | 文件分甲乙丙丁四區，點有問題的那一區 | 答對 500＋速度分 |
| 猜數字 | 拉桿猜一個數字，按送出 | 猜中 500＋速度分；沒猜中，越接近分數越高（最多 400） |

排名：總分高的在前；一樣，比有得分那幾題的總秒數；再一樣，比較早進場的在前。

- 題目依據《儲蓄互助社法》、相關辦法、章程範例與 116 年選務表單；每題附法源，文件上的姓名都是虛構的。
- 作答秒數以伺服器收到的時間計算；公布答案前，手機收不到正解、重點和法源。
- 只存學員自己輸入的暱稱，不存任何 LINE 資料；房間結束 1 分鐘、或 24 小時沒動靜就整間刪除。
- 正式網址會先確認是不是來福（LINE 官方帳號 @721byaqh）好友；本機與預覽網址不檢查。

## 架構

| 位置 | 用途 |
| --- | --- |
| `public/index.html` | 網站（Cloudflare Pages）：同一頁兩種畫面（`?host` 大螢幕／手機） |
| `public/data/party_data.js` | 題庫（由講師本機的題目檔產生） |
| `public/assets_voice/`、`assets_audio/` | 主持人來福的語音、配樂（只在大螢幕播） |
| `functions/api/[[path]].js` | `/api/room/<房號>/<create\|info\|ws>` 轉給房間服務 |
| `server/` | 房間服務（Cloudflare Durable Object，一個房號一個）：收答案、計時、計分、排名 |
| `server/wrangler.dev.toml` | 本機測試：一支程式同時提供網站、/api 和房間 |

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

第一版（大螢幕搶答，沿用《專職決鬥王》33 題）在 git 標籤 `v1-quiz`。
