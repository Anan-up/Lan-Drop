'use strict';

const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { readFile } = require('node:fs/promises');
const { chromium } = require('playwright');
const { createServer } = require('../server');

let browser, server, origin;
before(async () => {
  process.env.ICE_SERVERS = '[]';
  browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
  server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
});

after(async () => {
  await browser?.close();
  server?.close();
});

async function pair(t, disk = false) {
  const a = await browser.newPage();
  const b = await browser.newPage({ viewport: { width: 320, height: 700 }, isMobile: true });
  const errors = [];
  t.after(async () => {
    await Promise.all([a.close(), b.close()]);
    assert.deepEqual(errors, []);
  });
  for (const page of [a, b]) {
    page.setDefaultTimeout(15000);
    page.on('pageerror', err => errors.push(err.message));
    await page.addInitScript(streaming => {
      if (streaming) {
        // 用浏览器私有文件系统替代系统选择器，保留真实可写流。
        window.showSaveFilePicker = async ({ suggestedName }) =>
          (await navigator.storage.getDirectory()).getFileHandle(suggestedName, { create: true });
      } else {
        delete window.showSaveFilePicker;
      }
    }, disk && page === b);
  }
  await a.goto(origin);
  await a.fill('#roomInput', '传输 & ' + t.name.slice(0, 8));
  await a.click('#qrBtn');
  await a.waitForFunction(() => document.querySelector('#qrImg img')?.naturalWidth > 0);
  await b.goto(await a.textContent('#qrUrl'));
  await Promise.all([a.waitForSelector('#dropzone'), b.waitForSelector('#dropzone')]);
  return { a, b };
}

function file(name, length) {
  const buffer = Buffer.alloc(length);
  for (let i = 0; i < length; i++) buffer[i] = (i * 13 + (i >>> 16)) & 255;
  return { name, buffer, mimeType: 'application/octet-stream' };
}

async function download(page, expected) {
  const link = page.locator('a.dl[download="' + expected.name + '"]');
  await link.waitFor();
  const [result] = await Promise.all([
    page.waitForEvent('download', d => d.suggestedFilename() === expected.name),
    link.click(),
  ]);
  assert.ok((await readFile(await result.path())).equals(expected.buffer), expected.name);
}

test('扫码链接配对、双向批量收发、空文件与移动端排版', async t => {
  const { a, b } = await pair(t);
  const batch = [file('文档.bin', 1024 * 1024 + 3), file('empty.bin', 0)];
  const reverse = file('reverse.bin', 256 * 1024);
  await Promise.all([a.setInputFiles('#fileInput', batch), b.setInputFiles('#fileInput', reverse)]);
  await download(a, reverse);
  for (const f of batch) await download(b, f);
  assert.ok(await b.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await b.click('#leaveBtn');
  assert.equal(await b.locator('.item').count(), 0);
  assert.equal(new URL(b.url()).searchParams.has('room'), false);
});

test('拒绝后重试，流式写入并验证保存的文件', async t => {
  const { a, b } = await pair(t, true);
  const f = file('stream.bin', 128 * 1024 + 17);
  await a.setInputFiles('#fileInput', f);
  await b.click('.reject');
  await a.click('.retry');
  await b.click('.save');
  await a.waitForSelector('.item.done');
  const actual = await b.evaluate(async name => {
    const handle = await (await navigator.storage.getDirectory()).getFileHandle(name);
    return Array.from(new Uint8Array(await (await handle.getFile()).arrayBuffer()));
  }, f.name);
  assert.ok(Buffer.from(actual).equals(f.buffer));
  assert.equal(await b.locator('.item').count(), 1);
});

test('传输中断后从非零偏移续传，队列里的下一个文件仍可下载', async t => {
  const { a, b } = await pair(t);
  // 仅断开一次 WebSocket。让页面自行重建 WebRTC 通道并协商断点。
  await b.evaluate(() => {
    window.offsets = [];
    const send = RTCDataChannel.prototype.send;
    let interrupted = false;
    RTCDataChannel.prototype.send = function (data) {
      if (typeof data === 'string') {
        const msg = JSON.parse(data);
        if (msg.type === 'recv-ready') window.offsets.push(msg.offset);
        if (msg.type === 'recv-progress' && !interrupted) {
          interrupted = true;
          ws.close();
        }
      }
      return send.call(this, data);
    };
  });
  const large = file('resume.bin', 8 * 1024 * 1024 + 51);
  const next = file('queued.bin', 65537);
  await a.setInputFiles('#fileInput', [large, next]);
  await download(b, large);
  await download(b, next);
  const offsets = await b.evaluate(() => window.offsets);
  assert.ok(offsets.some(n => n > 0 && n < large.buffer.length));
});

test('完成确认在断线时丢失，重连补发确认且仅保存一次', async t => {
  const { a, b } = await pair(t);
  await b.evaluate(() => {
    const send = RTCDataChannel.prototype.send;
    window.acks = 0;
    RTCDataChannel.prototype.send = function (data) {
      if (typeof data === 'string' && JSON.parse(data).type === 'recv-complete') {
        if (++window.acks === 1) return ws.close();
      }
      return send.call(this, data);
    };
  });
  const f = file('ack.bin', 8192);
  await a.setInputFiles('#fileInput', f);
  await a.waitForSelector('.item.done');
  assert.equal(await b.evaluate(() => window.acks), 2);
  assert.equal(await b.locator('.item').count(), 1);
  await download(b, f);
});
