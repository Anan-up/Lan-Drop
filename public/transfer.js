/* 单个房间的收发状态。信令重连时保留队列，主动离开时销毁。 */
'use strict';

const CHUNK = 64 * 1024;
const HIGH_WATER = 1024 * 1024;
const LOW_WATER = 256 * 1024;
const WRITE_WINDOW = 4 * 1024 * 1024;
const WAIT_MS = 5 * 60 * 1000;

function randomId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, x => x.toString(16).padStart(2, '0')).join('');
}

class Transfers {
  constructor(createRow) {
    this.createRow = createRow;
    this.sessionId = randomId();
    this.generation = 0;
    this.peerId = null;
    this.channel = null;
    this.queue = [];
    this.active = null;
    this.incoming = null;
    this.lastCompleted = null;
    this.lastRejected = null;
    this.writes = Promise.resolve();
  }

  connect(channel, peerId) {
    if (this.peerId && this.peerId !== peerId) {
      // 同一房间可能换了设备，不自动把之前的队列发给新加入者。
      this.reset('对方已更换，请确认后重试');
    }
    this.peerId = peerId;
    this.channel = channel;
    channel.bufferedAmountLowThreshold = LOW_WATER;
    channel.onbufferedamountlow = () => this.active?.wake?.();
    this.pump();
  }

  disconnect() {
    if (this.channel) this.channel.onbufferedamountlow = null;
    this.channel = null;
    if (this.active) {
      this.active.row.status('等待重连');
      this.stop();
    }
    if (this.incoming?.ready) this.incoming.row.status('等待重连');
  }

  reset(reason) {
    this.disconnect();
    for (const job of this.queue.splice(0)) {
      if (reason) this.failJob(job, reason);
    }
    if (this.incoming) this.reject(this.incoming, reason || '已取消');
    this.lastCompleted = null;
    this.lastRejected = null;
    this.peerId = null;
    // 已排队的异步回调只能操作原来的会话。
    this.writes = Promise.resolve();
    this.generation++;
    // 被动换人时，本轮 SDP 已经包含本地会话 ID，不能再改。
    if (!reason) this.sessionId = randomId();
  }

  send(message) {
    const channel = this.channel;
    if (channel?.readyState !== 'open') return false;
    try {
      channel.send(JSON.stringify(message));
      return true;
    } catch {
      // 发送控制帧失败时走正常重连，保留当前文件和队列。
      this.disconnect();
      channel.close();
      return false;
    }
  }

  enqueue(file) {
    const meta = { id: randomId(), name: file.name, size: file.size, mime: file.type, attempt: 0 };
    const job = { meta, file, row: this.createRow(meta, false) };
    this.schedule(job);
  }

  schedule(job) {
    job.row.status('排队中');
    this.queue.push(job);
    this.pump();
  }

  pump() {
    if (this.active || !this.queue.length || this.channel?.readyState !== 'open') return;
    const run = this.active = { ...this.queue[0], phase: 'ready' };
    run.row.status('等待对方接收');
    // 重新提议同一个 id，接收方会在之前的写入结束后回复真实断点。
    this.armTimeout(run, '对方未确认接收');
    this.send({ type: 'file-meta', ...run.meta, version: 2 });
  }

  armTimeout(run, message) {
    clearTimeout(run.timer);
    run.timer = setTimeout(() => {
      if (this.active !== run) return;
      this.send({ type: 'file-cancel', id: run.meta.id });
      this.finish(run, message);
    }, WAIT_MS);
  }

  stop() {
    const run = this.active;
    this.active = null;
    clearTimeout(run.timer);
    run.wake?.();
  }

  failJob(job, reason) {
    job.row.fail(reason, () => {
      // 自动重连沿用原请求，只有发送方主动重试才开启下一次请求。
      job.meta.attempt++;
      this.schedule(job);
    });
  }

  finish(run, error) {
    if (this.active !== run) return;
    this.stop();
    const job = this.queue.shift();
    if (error) this.failJob(job, error);
    else run.row.complete('已发送');
    this.pump();
  }

  async stream(run, msg) {
    const { file, meta, row } = run;
    const ch = this.channel;
    let offset = msg.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size) {
      return this.finish(run, '续传位置无效');
    }
    run.phase = 'sending';
    run.confirmed = run.sent = offset;
    clearTimeout(run.timer);
    row.progress(offset);
    try {
      while (offset < file.size) {
        // 同时限制本机发送缓冲和对端尚未写完的字节，慢磁盘不会积压整个文件。
        while (ch.bufferedAmount > HIGH_WATER ||
               (msg.version === 2 && offset - run.confirmed >= WRITE_WINDOW)) {
          this.armTimeout(run, '传输超时');
          await new Promise(resolve => { run.wake = resolve; });
          if (this.active !== run) return;
          run.wake = null;
          clearTimeout(run.timer);
        }
        const end = Math.min(offset + CHUNK, file.size);
        const bytes = await file.slice(offset, end).arrayBuffer();
        if (this.active !== run) return;
        if (bytes.byteLength !== end - offset) throw new Error('文件读取不完整');
        ch.send(bytes);
        run.sent = offset = end;
        row.progress(offset);
      }
      if (!this.send({ type: 'file-done', id: meta.id })) return;
      this.queue[0].sentDone = true;
      run.phase = 'ack';
      row.status('等待对方确认');
      this.armTimeout(run, '未收到完成确认');
    } catch {
      if (this.active !== run) return;
      if (ch.readyState !== 'open') return this.disconnect();
      this.send({ type: 'file-cancel', id: meta.id });
      this.finish(run, '发送失败');
    }
  }

  // 控制消息不排在本地写盘队列之后，双向互传时两端可以独立推进。
  handle(data) {
    if (typeof data !== 'string') return this.receive(data);
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (!msg || typeof msg.id !== 'string' || !msg.id || msg.id.length > 128) return;
    if (['file-meta', 'file-done', 'file-cancel'].includes(msg.type)) {
      return this.receive(msg);
    }
    const run = this.active;
    if (!run || msg.id !== run.meta.id) return;
    switch (msg.type) {
      case 'recv-ready':
        if (run.phase === 'ready') this.stream(run, msg);
        break;
      case 'recv-progress':
        if (run.phase === 'sending' && Number.isSafeInteger(msg.offset) &&
            msg.offset > run.confirmed && msg.offset <= run.sent) {
          run.confirmed = msg.offset;
          run.wake?.();
        }
        break;
      case 'recv-complete':
        // 断线前已落盘但确认丢失时，重复的 file-meta 也可以直接得到确认。
        if (run.phase === 'ack' || (run.phase === 'ready' && run.sentDone)) this.finish(run);
        break;
      case 'recv-reject':
        if (msg.attempt != null && msg.attempt !== run.meta.attempt) return;
        this.finish(run, msg.failed ? '对方接收失败' : '对方拒绝接收');
        break;
    }
  }

  receive(data) {
    const generation = this.generation;
    this.writes = this.writes.then(async () => {
      if (this.generation !== generation) return;
      if (data.type === 'file-meta') return this.offer(data);
      const ctx = this.incoming;
      if (!ctx) return;
      if (data instanceof ArrayBuffer) {
        if (!ctx.ready || ctx.received + data.byteLength > ctx.meta.size) {
          return this.reject(ctx, '文件大小不符');
        }
        if (ctx.writer) await ctx.writer.write(data);
        else ctx.chunks.push(data);
        if (ctx !== this.incoming) return;
        ctx.received += data.byteLength;
        ctx.row.progress(ctx.received);
        if (ctx.received - ctx.reported >= HIGH_WATER) {
          ctx.reported = ctx.received;
          this.send({ type: 'recv-progress', id: ctx.meta.id, offset: ctx.received });
        }
      } else if (data.id === ctx.meta.id) {
        if (data.type === 'file-cancel') this.reject(ctx, '发送已取消');
        else if (data.type === 'file-done') await this.save(ctx);
      }
    }).catch(() => {
      if (this.generation === generation && this.incoming) this.reject(this.incoming, '保存失败');
    });
    return this.writes;
  }

  offer(meta) {
    if (!Number.isSafeInteger(meta.size) || meta.size < 0 || typeof meta.name !== 'string' ||
        !meta.name || meta.name.length > 1024 || (meta.mime && typeof meta.mime !== 'string')) {
      return this.send({ type: 'recv-reject', id: meta.id, failed: true });
    }
    if (this.lastCompleted === meta.id) return this.send({ type: 'recv-complete', id: meta.id });
    // 在断线时拒绝，或拒绝回复丢失，重连后均保持原选择。
    if (this.lastRejected?.id === meta.id && this.lastRejected.attempt === meta.attempt) {
      return this.send(this.lastRejected);
    }
    const current = this.incoming;
    if (current && current.meta.id === meta.id) {
      if (current.meta.size !== meta.size || current.meta.name !== meta.name) {
        return this.reject(current, '文件信息不一致');
      }
      if (current.ready) this.ready(current);
      return;
    }
    if (current) this.reject(current, '传输已中断');
    const row = this.createRow(meta, true);
    const ctx = this.incoming = { meta, row, chunks: [], received: 0, ready: false };
    row.offer(writer => {
      if (ctx !== this.incoming || ctx.ready) {
        if (writer) this.abort(writer);
        return;
      }
      ctx.writer = writer;
      this.ready(ctx);
    }, () => this.reject(ctx), () => this.reject(ctx, '无法打开文件'));
  }

  ready(ctx) {
    ctx.ready = true;
    ctx.reported = ctx.received;
    ctx.row.status('接收中');
    this.send({ type: 'recv-ready', id: ctx.meta.id, offset: ctx.received, version: 2 });
  }

  async abort(writer) {
    try { await writer.abort(); } catch { /* 流可能已经关闭 */ }
  }

  reject(ctx, reason) {
    if (ctx !== this.incoming) return;
    this.incoming = null;
    if (ctx.writer) this.abort(ctx.writer);
    ctx.row.fail(reason || '已拒绝');
    this.lastRejected = {
      type: 'recv-reject', id: ctx.meta.id, attempt: ctx.meta.attempt, failed: !!reason,
    };
    this.send(this.lastRejected);
  }

  async save(ctx) {
    if (!ctx.ready || ctx.received !== ctx.meta.size) return this.reject(ctx, '文件不完整');
    ctx.row.status('正在保存', true);
    let blob;
    if (ctx.writer) await ctx.writer.close();
    else blob = new Blob(ctx.chunks, { type: ctx.meta.mime || '' });
    if (ctx !== this.incoming) return;
    ctx.row.complete(blob ? '接收完成' : '已保存到本地', blob);
    this.incoming = null;
    this.lastCompleted = ctx.meta.id;
    this.send({ type: 'recv-complete', id: ctx.meta.id });
  }
}

if (typeof module !== 'undefined') module.exports = { Transfers };
