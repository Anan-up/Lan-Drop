[English](README.md) | [简体中文](README_Simplified_Chinese.md) | [繁體中文](README_Classical_Chinese.md)

# 區域網點對點傳檔

LAN Drop 者，供同一區域網內兩機互傳文檔之具也。一機啟伺服，兩端各開瀏覽器，即可互傳。數檔可並選，收發可並行，各檔之進度亦可隨時察之。

## v0.2 所新

- 收者回覆已畢，發者方見傳成。檔若不全，或寫入未成，則可重試。
- 斷而復連，續傳其檔，餘檔仍依次待發。若他機代之入室，須手動重試，始發餘檔。
- 已發而待寫者以 4 MiB 為限。生二維碼時即入室，亦可複製邀請連結。

自 v0.1 升級者，宜先俟傳檔畢。更新後重啟伺服，兩端皆重載其頁，以用新制。

## 速用

宜用 **Node.js 22 或其後之版本**，並備 npm。入項目目錄，依次行之。

```bash
npm ci --omit=dev
npm start
```

先於伺服之機開 `http://localhost:3000`，以驗其已啟。欲與他機互傳，兩端皆宜用伺服之內網地址，如 `http://192.168.1.50:3000`。用時當易以本機實有之 IP。

一、**入室**。一端按「隨機」以生室碼，或自書之，乃按「加入」。他端輸同碼而入。亦可按「生成二維碼邀請」，使他端掃碼而入。每室限兩機。

二、**傳檔**。俟燈轉綠，曳檔入框，或按而選之。兩端可同時發檔，各依其次。

三、**存檔**。若見「儲存為…」，先擇所存之處，方始接收。餘則暫存於記憶體。既收而未自動下載者，按「下載」以存之。

四、**續傳與重試**。連若中斷，兩端皆勿閉其頁，俟復連而續傳。收者可按「拒絕」。發者若傳之未成，按「重試」即可，無須重選其檔。

> **手機掃碼而不通，何也？** 二維碼取址於當前之頁。手機所見之 `localhost`，乃手機自身也。宜先以伺服之內網地址開頁，再生其碼，並察防火牆是否許他機通其埠。

![LAN Drop 傳檔之頁](Lan-Drop.png)

## 何時可知傳檔已成？

收者依次處理分片，核其位元組總數，與所報檔案大小相符，乃依下列條件回覆。發者得其回覆，方示傳畢。

| 收檔之法 | 何時回覆 |
| --- | --- |
| 逐片寫入磁碟 | 檔已寫畢，寫入串流亦已順利關閉。瀏覽器須支援 File System Access API，且以 HTTPS 或 `localhost` 開頁。 |
| Blob 下載 | 全檔已合於記憶體中，或尚須按「下載」以存之。若以內網 IP 由 HTTP 開頁，多用此法，檔大則所佔記憶體亦多。 |

連斷而復，收者可據已寫入或已暫存之位元組數請續傳。此法惟兩端原頁尚存時可用。重載其頁或自行離室，則傳檔之記錄清矣。尚有待下載之檔，宜先存之。

## 其理

- `server.js` 託管網頁，藉 WebSocket 分派 WebRTC 協商之職，轉送 SDP 與 ICE 候選資訊。又以心跳察其連通與否，失聯則釋其室中之席。
- `public/app.js` 司配對、WebRTC 連線、斷後復連及介面操作。`public/vendor/qrcode.js` 於本機生邀請之二維碼。
- `public/transfer.js` 以 WebRTC DataChannel 傳檔，每片 64 KiB。發送緩衝區若積壓，則暫停以待之。進度、回覆、續傳、重試，亦皆由此掌之。信令伺服器不收檔案內容。

## 部署

預設之埠為 `3000`。欲易之，啟伺服前設 `PORT` 即可。用 Bash 者行 `PORT=8080 npm start`。用 PowerShell 者先行 `$env:PORT = '8080'`，再行 `npm start`。

欲用 HTTPS，宜令反向代理轉送 WebSocket 升級請求。頁面自用 `wss://`。此具宜用於可信之區域網。室碼不足以驗來者之身分，欲開放於公網，須另為 HTTP 及 WebSocket 設存取之限。

瀏覽器預設藉公用 STUN 探知候選地址。若區域網與外界隔絕，可設 `ICE_SERVERS` 為 `[]`，以停用外部 STUN。兩端不能直連，則可設 TURN。WebRTC 若取此徑，檔案即由 TURN 中繼。

```bash
ICE_SERVERS='[{"urls":"turn:turn.example.com:3478","username":"user","credential":"temporary-password"}]' npm start
```

前端自 `/config.json` 讀取 `ICE_SERVERS`。凡能訪此址者皆得見其所設，故 TURN 之憑證宜用短期者。

## 自動之驗

以 Node 內建測試工具驗信令與傳檔之用。

```bash
npm test
```

欲以 Playwright 行端到端測試，須先安裝開發依賴及 Chromium。

```bash
npm ci
npx playwright install chromium
npm run test:e2e
```

## 許可

[MIT](LICENSE)
