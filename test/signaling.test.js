'use strict';

const assert = require('node:assert/strict');
const { on, once } = require('node:events');
const { test } = require('node:test');
const WebSocket = require('ws');
const { createServer } = require('../server');

// 每个用例独占临时端口；按实际到达顺序断言，避免漏掉紧挨着 joined 的 peer-ready。
async function start(t, options) {
  const server = createServer(options);
  const clients = [];
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const ws of clients) ws.terminate();
    await new Promise(resolve => server.close(resolve));
  });

  return async function connect(clientOptions) {
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`, clientOptions);
    clients.push(ws);
    const messages = on(ws, 'message');
    await once(ws, 'open');
    return {
      ws,
      send: msg => ws.send(JSON.stringify(msg)),
      async expect(expected) {
        const { value: [raw] } = await messages.next();
        assert.deepEqual(JSON.parse(raw.toString()), expected);
      },
    };
  };
}

async function joinPair(a, b) {
  a.send({ type: 'join', room: 'demo' });
  await a.expect({ type: 'joined', peers: 1 });
  b.send({ type: 'join', room: 'demo' });
  await b.expect({ type: 'joined', peers: 2 });
  await a.expect({ type: 'peer-ready', polite: false });
  await b.expect({ type: 'peer-ready', polite: true });
}

test('双人房间限制、信令隔离与成员替换', { timeout: 5000 }, async t => {
  const connect = await start(t);
  const a = await connect();
  const b = await connect();
  const c = await connect();
  await joinPair(a, b);

  c.send({ type: 'join', room: 'demo' });
  await c.expect({ type: 'full' });
  c.send({ type: 'join', room: 'other' });
  await c.expect({ type: 'joined', peers: 1 });
  c.send({ type: 'signal', data: { sessionId: 'other' } });
  c.send({ type: 'join', room: 'other' });
  await c.expect({ type: 'joined', peers: 1 });

  // 同房重复加入不应触发对端的 peer-left 或新的 peer-ready。
  a.send({ type: 'join', room: ' demo ' });
  await a.expect({ type: 'joined', peers: 2 });
  const offer = { type: 'signal', data: { description: { type: 'offer', sdp: 'v=0' }, sessionId: 'a' } };
  a.send(offer);
  await b.expect(offer);

  b.send({ type: 'bye' });
  await a.expect({ type: 'peer-left' });
  c.send({ type: 'join', room: 'demo' });
  await c.expect({ type: 'joined', peers: 2 });
  await c.expect({ type: 'peer-ready', polite: true });
  await a.expect({ type: 'peer-ready', polite: false });
  c.ws.close();
  await a.expect({ type: 'peer-left' });
});

test('无效消息不会中断服务或转发给对端', { timeout: 5000 }, async t => {
  const connect = await start(t);
  const a = await connect();
  const b = await connect();
  a.ws.send('{');
  a.ws.send(Buffer.from('{"type":"join","room":"binary"}'));
  for (const msg of [null, [], 42, 'join']) a.send(msg);
  for (const room of [null, { toString: 1 }, ['demo'], ' ', 'a'.repeat(65)]) {
    a.send({ type: 'join', room });
    await a.expect({ type: 'bad-room' });
  }

  await joinPair(a, b);
  for (const data of [undefined, null, [], 'bad']) b.send({ type: 'signal', data });
  const signal = { type: 'signal', data: { candidate: { candidate: 'test' }, sessionId: 'b' } };
  b.send(signal);
  await a.expect(signal);
});

test('心跳释放失联设备的名额，保留仍在响应的设备', { timeout: 5000 }, async t => {
  const connect = await start(t, { heartbeatMs: 150 });
  const a = await connect();
  const b = await connect({ autoPong: false });
  await joinPair(a, b);
  await a.expect({ type: 'peer-left' });

  const replacement = await connect();
  replacement.send({ type: 'join', room: 'demo' });
  await replacement.expect({ type: 'joined', peers: 2 });
  await a.expect({ type: 'peer-ready', polite: false });
  await replacement.expect({ type: 'peer-ready', polite: true });
});
