<p align="center">
  <img width="100%" src="https://repository-images.githubusercontent.com/1368117578/991f49a2-e094-43fa-8641-59a745dfc056" alt="LAN Drop · Anan Island pixel art">
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Built%20with-WebRTC-32699a?style=flat-square&amp;labelColor=1e3553" alt="Built with · WebRTC">
  <img src="https://img.shields.io/badge/Transfer-Peer%20to%20peer-137768?style=flat-square&amp;labelColor=1e3553" alt="Transfer · Peer to peer">
</p>

<p align="center">
  <strong><a href="#user-content-guide">Guide</a> · <a href="server.js">Source</a> · <a href="LICENSE">License</a> · <a href="https://github.com/Anan-up#user-content-01-studio">Anan Island</a></strong><br>
  <sub>English · <a href="README_Simplified_Chinese.md">Simplified Chinese</a> · <a href="README_Classical_Chinese.md">Traditional Chinese</a></sub>
</p>

> **Design note** · A dropped connection shouldn’t erase a long wait. If the browsers reconnect in the same session, the receiver can pick up where the last chunk ended.

<a name="guide"></a>

# LAN P2P File Transfer

LAN Drop lets two devices on the same network send files to each other in a browser. Run the server on one computer. You can queue several files in either direction and track the progress of each file.

## What's new in v0.2

- The sender waits for confirmation from the receiver. A failed write or incomplete file now shows an error with a retry option.
- A reconnect resumes the current file and preserves the queue. If a different device joins the room, you decide whether to retry each pending file.
- The sender limits data awaiting receiver writes to 4 MiB. QR invitations now join the room automatically and include a copyable link.

**Upgrading from v0.1?** Finish any active transfers first. Restart the server and refresh both browsers to use the new transfer protocol.

## Quick Start

Use **Node.js 22 or later** with npm. From the project directory, run

```bash
npm ci --omit=dev
npm start
```

Open `http://localhost:3000` on the server to check that it works. To connect another device, open the server’s LAN address on both devices, for example `http://192.168.1.50:3000`. Replace the example IP with your own.

1. **Pair the devices.** Choose **随机** to generate a room code or enter your own, then select **加入** on both devices with the same code. Alternatively, select **生成二维码邀请** to join and display a QR code in one step. Scan it on the other device. Each room holds two devices.
2. **Send files.** Once the status indicator turns green, drop files into the box or use the file picker. Each browser sends its files in order. Both can send at the same time.
3. **Save the files.** If **保存为…** appears, choose a destination to start receiving. Otherwise the browser receives the file in memory. If the total would exceed 128 MiB, select **继续接收** to proceed. Select **下载** if the download does not start automatically. Once you have saved a copy, select **移除** to free the cached file.
4. **Handle interruptions.** Keep both tabs open to resume when the connection returns. The receiver can decline a file with **拒绝**. If a transfer fails, the sender can select **重试** without picking the file again.

> **Phone can’t open the QR link?** The QR code uses the current page address. A link containing `localhost` points to the phone itself. Open the server’s LAN address on the inviting device, generate a new code, and check that the firewall allows the server port.

![LAN Drop transfer screen](Lan-Drop.png)

## What counts as a completed transfer?

The sender waits for the receiver’s confirmation before marking a file as sent. The receiver processes chunks in order, checks the total byte count against the announced size, and confirms only after one of these steps succeeds.

| Receiving mode | When the receiver confirms |
| --- | --- |
| Stream to disk | The browser finishes writing and closes the file successfully. This requires a browser supporting the File System Access API on HTTPS or `localhost`. |
| Blob download | The browser assembles the complete file in memory. The user may still need to download it. Large files can use substantial memory, especially over plain HTTP on a LAN. |

After a disconnect, the receiver can request the remaining bytes from its last completed write or buffered chunk. Files declined while offline stay declined on reconnect. Resume works within the same page session. Refreshing the page or leaving the room clears transfer state. Save any pending downloads first.

## How It Works

- `server.js` serves the page and coordinates two browsers over WebSocket. It assigns WebRTC negotiation roles, relays SDP and ICE candidates, and uses heartbeat checks to free the room when a connection stops responding.
- `public/app.js` handles pairing, WebRTC connections, reconnects and the interface. `public/vendor/qrcode.js` generates invitations locally.
- `public/transfer.js` sends files over a WebRTC DataChannel in 64 KiB chunks. It pauses when the outgoing buffer fills, tracks progress and handles confirmation, resume and retry. The signaling server does not receive the file contents.

## Deployment

The server listens on port `3000` by default. To change it, set `PORT` before starting the server. In Bash, run `PORT=8080 npm start`. In PowerShell, set `$env:PORT = '8080'` and then run `npm start`.

For HTTPS, use a reverse proxy that forwards WebSocket upgrades. The page automatically uses `wss://` on HTTPS. Use a trusted LAN or add access control for both HTTP and WebSocket requests before exposing the service publicly. A room code alone does not verify who joined.

By default, the browser uses a public STUN server for address discovery. Set `ICE_SERVERS` to `[]` to disable external STUN for an isolated LAN. When a direct connection is unavailable, you can configure a TURN server. TURN relays file traffic if WebRTC selects it.

```bash
ICE_SERVERS='[{"urls":"turn:turn.example.com:3478","username":"user","credential":"temporary-password"}]' npm start
```

The browser reads `ICE_SERVERS` from `/config.json`. Anyone who can access this endpoint can read the configuration. Use short-lived TURN credentials.

## Tests

Run the signaling and transfer tests with Node’s built-in test runner.

```bash
npm test
```

For the Playwright end-to-end tests, include development dependencies, install Chromium once and run the browser suite.

```bash
npm ci
npx playwright install chromium
npm run test:e2e
```

## License

[MIT](LICENSE)
