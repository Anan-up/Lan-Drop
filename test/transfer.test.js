'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { Transfers } = require('../public/transfer');

const bytes = (...values) => Uint8Array.from(values).buffer;
const meta = { type: 'file-meta', id: 'a', name: 'a.bin', size: 2, version: 2 };
const done = { type: 'file-done', id: meta.id };

// 只模拟界面与 DataChannel。由测试逐帧投递，精确控制断线和确认丢失的时机。
function endpoint(t) {
  const rows = [];
  const sent = [];
  const events = new EventEmitter();
  const transfers = new Transfers(() => {
    const row = {
      offer(accept, reject) { Object.assign(this, { accept, reject }); },
      status(text) { this.text = text; },
      progress(offset) { this.offset = offset; },
      complete(text, blob) { this.completed = true; this.blob = blob; },
      fail(error, retry) { Object.assign(this, { error, retry }); },
    };
    rows.push(row);
    return row;
  });
  const channel = {
    readyState: 'open',
    bufferedAmount: 0,
    send(data) {
      const frame = typeof data === 'string' ? JSON.parse(data) : data;
      sent.push(frame);
      if (frame.type) events.emit(frame.type);
    },
  };
  const connect = (peer = 'peer') => transfers.connect(channel, peer);
  const receive = frame => transfers.handle(frame instanceof ArrayBuffer ? frame : JSON.stringify(frame));
  async function stream(ready) {
    const sentDone = once(events, 'file-done', { signal: AbortSignal.timeout(3000) });
    receive(ready);
    await sentDone;
  }
  connect();
  t.after(() => transfers.reset());
  return { transfers, rows, sent, connect, receive, stream };
}

test('按序写盘，写完并关闭文件后才确认完成', async t => {
  const rx = endpoint(t);
  const first = Promise.withResolvers();
  const close = Promise.withResolvers();
  const calls = [];
  await rx.receive(meta);
  rx.rows[0].accept({
    async write(chunk) {
      calls.push(new Uint8Array(chunk)[0]);
      if (calls.length === 1) await first.promise;
    },
    close() { calls.push('close'); return close.promise; },
  });
  rx.receive(bytes(1));
  rx.receive(bytes(2));
  const saved = rx.receive(done);
  await nextTurn();
  assert.deepEqual(calls, [1]);
  first.resolve();
  await nextTurn();
  assert.deepEqual(calls, [1, 2, 'close']);
  assert.deepEqual(rx.sent.map(m => m.type), ['recv-ready']);
  assert.ok(!rx.rows[0].completed);
  close.resolve();
  await saved;
  assert.equal(rx.rows[0].completed, true);
  assert.deepEqual(rx.sent.at(-1), { type: 'recv-complete', id: meta.id });
});

for (const method of ['write', 'close']) {
  test(`写入流 ${method} 失败时中止文件，通知对方且不报告成功`, async t => {
    const rx = endpoint(t);
    let aborted = 0;
    await rx.receive(meta);
    rx.rows[0].accept({
      async write() {},
      async close() {},
      async [method]() { throw new Error('disk full'); },
      async abort() { aborted++; },
    });
    rx.receive(bytes(1, 2));
    await rx.receive(done);
    assert.equal(aborted, 1);
    assert.ok(rx.rows[0].error);
    assert.ok(!rx.rows[0].completed);
    assert.deepEqual(rx.sent.slice(1), [{ type: 'recv-reject', id: meta.id, failed: true }]);
  });
}

for (const size of [1, 3]) {
  test(`实际 ${size} 字节与声明的 2 字节不符时拒绝生成下载`, async t => {
    const rx = endpoint(t);
    await rx.receive(meta);
    rx.rows[0].accept();
    await rx.receive(new ArrayBuffer(size));
    await rx.receive(done);
    assert.ok(rx.rows[0].error);
    assert.ok(!rx.rows[0].completed);
    assert.deepEqual(rx.sent.slice(1), [{ type: 'recv-reject', id: meta.id, failed: true }]);
  });
}

test('忽略其他文件的完成消息，匹配的消息到达后才组装 Blob', async t => {
  const rx = endpoint(t);
  await rx.receive(meta);
  rx.rows[0].accept();
  await rx.receive(bytes(1, 2));
  await rx.receive({ ...done, id: 'other' });
  assert.equal(rx.sent.length, 1);
  assert.ok(!rx.rows[0].completed);
  await rx.receive(done);
  assert.deepEqual(await rx.rows[0].blob.arrayBuffer(), bytes(1, 2));
});

test('重连等待在途写入，发送端仅补发断点后的字节', async t => {
  const tx = endpoint(t);
  const rx = endpoint(t);
  const first = Promise.withResolvers();
  const written = [];
  const head = new Uint8Array(64 * 1024).fill(1).buffer;
  tx.transfers.enqueue(new File([head, bytes(3)], 'resume.bin'));
  const offer = tx.sent.shift();
  await rx.receive(offer);
  rx.rows[0].accept({
    async write(chunk) { await first.promise; written.push(chunk); },
    async close() {},
  });
  await tx.stream(rx.sent.shift());
  rx.receive(tx.sent.shift());
  tx.sent.length = 0; // 首片仍在写盘，其余分片和结束帧在断线时丢失
  tx.transfers.disconnect();
  rx.transfers.disconnect();
  tx.connect();
  rx.connect();
  const resumed = rx.receive(tx.sent.shift());
  await nextTurn();
  assert.equal(rx.sent.length, 0);
  first.resolve();
  await resumed;
  const ready = rx.sent.shift();
  assert.equal(ready.offset, head.byteLength);
  await tx.stream(ready);
  assert.deepEqual(tx.sent, [bytes(3), { type: 'file-done', id: offer.id }]);
  for (const frame of tx.sent) await rx.receive(frame);
  assert.deepEqual(written, [head, bytes(3)]);
  assert.ok(!tx.rows[0].completed);
  tx.receive(rx.sent.shift());
  assert.equal(tx.rows[0].completed, true);
});

test('空文件丢失完成确认后只补发确认，不重复接收', async t => {
  const tx = endpoint(t);
  const rx = endpoint(t);
  tx.transfers.enqueue(new File([], 'empty.bin'));
  const offer = tx.sent.shift();
  await rx.receive(offer);
  rx.rows[0].accept();
  await tx.stream(rx.sent.shift());
  await rx.receive(tx.sent.shift());
  assert.equal(rx.rows[0].blob.size, 0);
  const lost = rx.sent.shift();
  assert.equal(lost.type, 'recv-complete');
  assert.ok(!tx.rows[0].completed);
  tx.transfers.disconnect();
  rx.transfers.disconnect();
  tx.connect();
  rx.connect();
  assert.deepEqual(tx.sent, [offer]);
  await rx.receive(tx.sent.shift());
  assert.equal(rx.rows.length, 1);
  assert.deepEqual(rx.sent, [lost]);
  tx.receive(rx.sent.shift());
  assert.equal(tx.rows[0].completed, true);
  assert.equal(tx.sent.length, 0);
});

test('断线时拒绝的文件重连后仍被拒绝，只有手动重试才再次询问', async t => {
  const tx = endpoint(t);
  const rx = endpoint(t);
  tx.transfers.enqueue(new File([bytes(12)], 'declined.bin'));
  const offer = tx.sent.shift();
  await rx.receive(offer);
  tx.transfers.disconnect();
  rx.transfers.disconnect();
  rx.rows[0].reject();
  rx.connect();
  tx.connect();
  await rx.receive(tx.sent.shift());
  assert.equal(rx.rows.length, 1);
  const rejection = rx.sent.shift();
  assert.equal(rejection.type, 'recv-reject');
  tx.receive(rejection);
  tx.rows[0].retry();
  const retry = tx.sent.shift();
  assert.equal(retry.id, offer.id);
  await rx.receive(retry);
  assert.equal(rx.rows.length, 2);
  // 旧回复迟到也不能终止这次重试。
  tx.receive(rejection);
  rx.rows[1].accept();
  await tx.stream(rx.sent.shift());
  assert.deepEqual(tx.sent[0], bytes(12));
});

test('拒绝后可重试同一文件，成功时无需再次选择', async t => {
  const tx = endpoint(t);
  const rx = endpoint(t);
  tx.transfers.enqueue(new File([bytes(42)], 'retry.bin'));
  const offer = tx.sent.shift();
  await rx.receive(offer);
  rx.rows[0].reject();
  tx.receive(rx.sent.shift());
  assert.match(tx.rows[0].error, /拒绝/);
  tx.rows[0].retry();
  assert.deepEqual(tx.sent, [{ ...offer, attempt: 1 }]);
  await rx.receive(tx.sent.shift());
  rx.rows[1].accept();
  await tx.stream(rx.sent.shift());
  for (const frame of tx.sent) await rx.receive(frame);
  assert.deepEqual(await rx.rows[1].blob.arrayBuffer(), bytes(42));
  tx.receive(rx.sent.shift());
  assert.equal(tx.rows[0].completed, true);
});

test('对方更换后，进行中和排队中的文件均需手动重试', t => {
  const tx = endpoint(t);
  const local = tx.transfers.sessionId;
  tx.transfers.enqueue(new File([], 'first.bin'));
  tx.transfers.enqueue(new File([], 'next.bin'));
  assert.equal(tx.sent.length, 1);
  tx.transfers.disconnect();
  tx.connect('different-peer');
  assert.equal(tx.transfers.sessionId, local);
  assert.equal(tx.sent.length, 1);
  for (const row of tx.rows) assert.equal(typeof row.retry, 'function');
  tx.rows[1].retry();
  assert.equal(tx.sent.length, 2);
  assert.equal(tx.sent[1].name, 'next.bin');
});

test('发送过结束帧前忽略提前到达的完成确认', async t => {
  const tx = endpoint(t);
  tx.transfers.enqueue(new File([bytes(7)], 'early.bin'));
  const { id } = tx.sent.shift();
  tx.receive({ type: 'recv-complete', id });
  assert.ok(!tx.rows[0].completed);
  await tx.stream({ type: 'recv-ready', id, version: 2 });
  assert.deepEqual(tx.sent[0], bytes(7));
  tx.receive({ type: 'recv-complete', id });
  assert.equal(tx.rows[0].completed, true);
});

test('控制消息发送异常会关闭通道，重连后仍能提议同一文件', t => {
  const tx = endpoint(t);
  tx.transfers.disconnect();
  let closed = false;
  tx.transfers.connect({
    readyState: 'open',
    send() { throw new Error('channel closed'); },
    close() { closed = true; },
  }, 'peer');
  tx.transfers.enqueue(new File([], 'offline.bin'));
  assert.equal(closed, true);
  tx.connect();
  assert.equal(tx.sent[0].name, 'offline.bin');
  assert.equal(tx.rows.length, 1);
});

test('旧房间的保存框返回后释放写入流，不影响新文件', async t => {
  const rx = endpoint(t);
  await rx.receive(meta);
  rx.transfers.reset();
  rx.connect('new-peer');
  await rx.receive({ ...meta, id: 'next' });
  let aborted = false;
  rx.rows[0].accept({ async abort() { aborted = true; } });
  assert.equal(aborted, true);
  assert.equal(rx.sent.length, 0);
  rx.rows[1].accept();
  assert.equal(rx.sent[0].id, 'next');
});

test('对方尚未写完 4 MiB 时暂停发送，收到写入进度后继续', async t => {
  const tx = endpoint(t);
  const limit = 4 * 1024 * 1024;
  const full = Promise.withResolvers();
  tx.transfers.enqueue(new File([new Uint8Array(limit), bytes(42)], 'slow.bin'));
  const { id } = tx.sent.shift();
  tx.rows[0].progress = offset => { if (offset === limit) full.resolve(); };
  const streamed = tx.stream({ type: 'recv-ready', version: 2, id, offset: 0 });
  await Promise.race([full.promise, streamed]);
  await nextTurn();
  const before = tx.sent.slice();
  tx.receive({ type: 'recv-progress', id, offset: limit });
  await streamed;
  assert.equal(before.reduce((size, chunk) => size + chunk.byteLength, 0), limit);
  assert.deepEqual(tx.sent.slice(before.length), [bytes(42), { type: 'file-done', id }]);
  tx.receive({ type: 'recv-complete', id });
  assert.equal(tx.rows[0].completed, true);
});
