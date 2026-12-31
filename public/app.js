/* LAN Drop · 房间与 WebRTC */
'use strict';

const $ = id => document.getElementById(id);
const roomInput = $('roomInput');
const joinBtn = $('joinBtn');
const randomBtn = $('randomBtn');
const leaveBtn = $('leaveBtn');
const dropzone = $('dropzone');
const fileInput = $('fileInput');
const lists = $('lists');
const qrBox = $('qrBox');
const qrUrl = $('qrUrl');
const transfers = new Transfers(createRow);
const downloads = new Map(); // Blob URL -> 暂存字节数
const AUTO_RECEIVE_BYTES = 128 * 1024 * 1024;
let ws = null;
let pc = null;
let room = '';
let retries = 0;
let reconnectTimer;
let rejoinUntil = 0;

const iceConfig = (async () => {
  try {
    const response = await fetch('/config.json', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
    if (response.ok) {
      const config = await response.json();
      if (Array.isArray(config.iceServers)) return config.iceServers;
    }
  } catch { /* 配置不可用时仍允许局域网直连 */ }
  return [];
})();

function status(text, state = 'off') {
  $('statusText').textContent = text;
  $('statusDot').className = 'dot ' + state;
}

function showTransfer(connected) {
  $('transferSection').hidden = !connected && !lists.childElementCount;
  dropzone.hidden = !connected;
  fileInput.disabled = !connected;
}

function resetPeer() {
  transfers.disconnect();
  if (pc) {
    const old = pc;
    pc = null;
    old.close();
  }
  showTransfer(false);
}

function leave(message = '未连接', clearDownloads = false) {
  clearTimeout(reconnectTimer);
  room = '';
  retries = rejoinUntil = 0;
  const old = ws;
  ws = null;
  old?.close();
  resetPeer();
  transfers.reset();
  // 满房或协商失败导致的自动离房不能让尚未保存的文件消失。
  if (clearDownloads) {
    for (const url of downloads.keys()) URL.revokeObjectURL(url);
    downloads.clear();
  }
  for (const item of Array.from(lists.children)) {
    if (clearDownloads || !item.querySelector('.dl')) item.remove();
  }
  showTransfer(false);
  roomInput.disabled = joinBtn.disabled = randomBtn.disabled = false;
  $('joinForm').hidden = false;
  $('roomInfo').hidden = true;
  qrBox.hidden = true;
  status(message);
}

function join() {
  if (room) return;
  const value = roomInput.value.trim();
  if (!value || value.length > 64) {
    roomInput.setCustomValidity('请输入 1 至 64 个字符的房间码');
    return roomInput.reportValidity();
  }
  room = roomInput.value = value;
  roomInput.disabled = joinBtn.disabled = randomBtn.disabled = true;
  $('joinForm').hidden = true;
  $('roomInfo').hidden = false;
  $('roomCode').textContent = room;
  status('正在加入房间…', 'wait');
  connect();
}

async function connect() {
  // 入房前再等待配置，确保 peer-ready 后立刻可以处理对方发来的 SDP。
  const iceServers = await iceConfig;
  if (!room || ws) return;
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = ws = new WebSocket(protocol + '//' + location.host);
  socket.onopen = () => {
    if (ws === socket) socket.send(JSON.stringify({ type: 'join', room }));
  };
  socket.onclose = () => {
    if (ws !== socket) return;
    ws = null;
    resetPeer();
    status('连接中断，正在重连…', 'wait');
    reconnectTimer = setTimeout(connect, Math.min(1000 * 2 ** retries++, 10000));
  };
  socket.onmessage = event => {
    if (ws !== socket || socket.readyState !== WebSocket.OPEN) return;
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    switch (msg?.type) {
      case 'joined':
        retries = 0;
        rejoinUntil = Infinity;
        status(msg.peers === 1 ? '等待对方加入…' : '正在连接…', 'wait');
        break;
      case 'peer-ready':
        if (!pc) createPeer(socket, msg.polite, iceServers);
        break;
      case 'signal':
        if (msg.data) pc?.handleSignal(msg.data);
        break;
      case 'peer-left':
        resetPeer();
        status('对方已离开，等待重新加入…', 'wait');
        break;
      case 'full':
        // 断网后旧连接可能仍占用一个名额，等服务端心跳清理。
        if (rejoinUntil === Infinity) rejoinUntil = Date.now() + 65000;
        if (Date.now() < rejoinUntil) socket.close();
        else leave('房间已满，请更换房间码');
        break;
      case 'bad-room':
        leave('房间码无效，请重新输入');
        break;
    }
  };
}

function createPeer(socket, polite, iceServers) {
  let peer;
  try {
    peer = pc = new RTCPeerConnection({ iceServers });
  } catch {
    leave('无法建立 WebRTC 连接，请检查浏览器和网络配置');
    return;
  }
  let peerId;
  let signals = Promise.resolve();
  const candidates = [];
  const signal = data => {
    if (peer === pc && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: 'signal', data }));
    }
  };

  function restart() {
    if (peer === pc) socket.close();
  }

  async function describe() {
    await peer.setLocalDescription();
    signal({ description: peer.localDescription, sessionId: transfers.sessionId });
  }

  // 由先入房者建立一条双向、有序的数据通道，避免双方同时发 offer。
  function bind(channel) {
    channel.binaryType = 'arraybuffer';
    channel.onopen = () => {
      if (peer !== pc) return;
      transfers.connect(channel, peerId);
      status('已连接 · 可传输文件', 'on');
      showTransfer(true);
      qrBox.hidden = true;
    };
    channel.onmessage = event => {
      if (peer === pc) transfers.handle(event.data);
    };
    channel.onclose = restart;
  }

  peer.onicecandidate = ({ candidate }) => {
    if (candidate) signal({ candidate });
  };
  peer.onconnectionstatechange = () => {
    if (peer !== pc) return;
    switch (peer.connectionState) {
      case 'failed': restart(); break;
      case 'disconnected': status('连接不稳定…', 'wait'); break;
      case 'connecting': status('正在建立连接…', 'wait'); break;
      case 'connected':
        if (transfers.channel) status('已连接 · 可传输文件', 'on');
        break;
    }
  };
  peer.handleSignal = data => {
    signals = signals.then(async () => {
      if (peer !== pc) return;
      const { candidate, description, sessionId } = data;
      if (description) {
        if (description.type !== (polite ? 'offer' : 'answer')) return;
        if (typeof sessionId !== 'string' || !sessionId) {
          return leave('请在两台设备上刷新页面后重试');
        }
        peerId = sessionId;
        await peer.setRemoteDescription(description);
        for (const c of candidates.splice(0)) await peer.addIceCandidate(c);
        if (polite) await describe();
      } else if (candidate) {
        if (peer.remoteDescription) await peer.addIceCandidate(candidate);
        else candidates.push(candidate);
      }
    }).catch(restart);
  };
  if (polite) {
    peer.ondatachannel = event => bind(event.channel);
  } else {
    bind(peer.createDataChannel('file'));
    describe().catch(restart);
  }
}

/* 文件列表。逐帧合并进度更新，终态总是立即渲染。 */
function formatSize(size) {
  if (size < 1024) return size + ' B';
  if (size < 1024 ** 2) return (size / 1024).toFixed(1) + ' KB';
  if (size < 1024 ** 3) return (size / 1024 ** 2).toFixed(1) + ' MB';
  return (size / 1024 ** 3).toFixed(2) + ' GB';
}

function addDownload(actions, meta, blob) {
  const link = document.createElement('a');
  const url = URL.createObjectURL(blob);
  link.className = 'dl';
  link.href = url;
  link.download = meta.name;
  link.textContent = '下载';
  const remove = document.createElement('button');
  remove.className = 'plain remove-download';
  remove.textContent = '移除';
  remove.onclick = () => {
    if (!confirm('移除后将无法再次下载，请确认已保存「' + meta.name + '」。')) return;
    URL.revokeObjectURL(url);
    downloads.delete(url);
    actions.closest('.item').remove();
    showTransfer(!!transfers.channel);
  };
  actions.append(link, remove);
  downloads.set(url, blob.size);
  if (meta.size < 50 * 1024 * 1024) link.click();
}

function createRow(meta, incoming) {
  const template = $('itemTemplate').content.firstElementChild;
  const item = template.cloneNode(true);
  item.dataset.id = meta.id;
  item.dataset.name = meta.name;
  item.dataset.size = meta.size;
  item.querySelector('.dir').textContent = incoming ? '接收' : '发送';
  item.querySelector('.filename').textContent = meta.name;
  item.querySelector('.filename').title = meta.name;
  const size = formatSize(meta.size);
  item.querySelector('.size').textContent = size;
  const description = item.querySelector('.item-meta');
  const bar = item.querySelector('.bar > i');
  const actions = item.querySelector('.item-actions');
  const prev = incoming && lists.querySelector('.incoming[data-id="' + CSS.escape(meta.id) + '"]:not(.done)');
  if (incoming) item.classList.add('incoming');
  if (prev) prev.replaceWith(item);
  else lists.prepend(item);

  let pendingFrame = 0;
  let latest = 0;
  function action(name, label, handler) {
    const button = document.createElement('button');
    button.className = name;
    button.textContent = label;
    button.onclick = handler;
    actions.append(button);
    return button;
  }
  function status(text, lockActions = false) {
    if (pendingFrame) cancelAnimationFrame(pendingFrame);
    pendingFrame = 0;
    description.textContent = text;
    if (lockActions) actions.replaceChildren();
  }
  return {
    status,
    progress(bytes) {
      latest = bytes;
      if (bytes === meta.size) {
        status(size + ' / ' + size);
        bar.style.width = '100%';
        return;
      }
      if (pendingFrame) return;
      pendingFrame = requestAnimationFrame(() => {
        pendingFrame = 0;
        bar.style.width = (100 * latest / meta.size) + '%';
        description.textContent = formatSize(latest) + ' / ' + size;
      });
    },
    offer(accept, reject, fail) {
      if (typeof window.showSaveFilePicker === 'function') {
        status('等待选择保存位置');
        const save = action('save', '保存为…', async () => {
          save.disabled = true;
          try {
            const handle = await window.showSaveFilePicker({ suggestedName: meta.name });
            if (!save.isConnected) return;
            const writer = await handle.createWritable();
            save.remove();
            accept(writer);
          } catch (error) {
            if (error.name === 'AbortError') save.disabled = false;
            else fail();
          }
        });
      } else {
        // 自动下载可能被浏览器拦截。保留旧链接，累计缓存较大时先等用户确认。
        let total = meta.size;
        for (const size of downloads.values()) total += size;
        if (total > AUTO_RECEIVE_BYTES) {
          status('接收后将暂存 ' + formatSize(total) + '，请确认空间充足');
          const proceed = action('save', '继续接收', () => {
            proceed.remove();
            accept();
          });
        } else {
          accept();
        }
      }
      action('reject', '拒绝', reject);
    },
    fail(reason, retry) {
      status(reason);
      item.classList.add('failed');
      actions.replaceChildren();
      if (retry) action('retry', '重试', () => {
        actions.replaceChildren();
        item.classList.remove('failed');
        bar.style.width = '0%';
        retry();
      });
    },
    complete(text, blob) {
      status(text);
      actions.replaceChildren();
      if (blob) addDownload(actions, meta, blob);
      bar.style.width = '100%';
      item.classList.add('done');
    }
  };
}

/* 配对与文件选择 */
function randomRoom() {
  roomInput.setCustomValidity('');
  const alphabet = '23456789abcdefghijkmnpqrstuvwxyz';
  const values = crypto.getRandomValues(new Uint8Array(6));
  roomInput.value = Array.from(values, v => alphabet[v % alphabet.length]).join('');
}

$('joinForm').addEventListener('submit', event => {
  event.preventDefault();
  join();
});
roomInput.oninput = () => roomInput.setCustomValidity('');
randomBtn.onclick = randomRoom;
leaveBtn.onclick = () => {
  leave('未连接', true);
  const url = new URL(location.href);
  if (url.searchParams.has('room')) {
    url.searchParams.delete('room');
    history.replaceState(null, '', url);
  }
  roomInput.value = '';
  roomInput.focus();
};

function invite() {
  if (!roomInput.value.trim()) randomRoom();
  if (!room) join();
  if (!room) return;
  const url = new URL(location.pathname, location.origin);
  url.searchParams.set('room', room);
  const qr = qrcode(0, 'M');
  qr.addData(url.href);
  qr.make();
  const image = new Image();
  image.src = qr.createDataURL(6, 24);
  image.alt = '加入房间的二维码';
  $('qrImg').replaceChildren(image);
  qrUrl.textContent = url.href;
  $('localHint').hidden = !['localhost', '127.0.0.1', '[::1]', '0.0.0.0'].includes(location.hostname);
  $('copyBtn').textContent = '复制链接';
  qrBox.hidden = false;
}

$('qrBtn').onclick = $('inviteBtn').onclick = invite;
$('qrClose').onclick = () => { qrBox.hidden = true; };
$('copyBtn').onclick = async () => {
  try {
    await navigator.clipboard.writeText(qrUrl.textContent);
    $('copyBtn').textContent = '已复制';
  } catch {
    const selection = window.getSelection();
    selection.selectAllChildren(qrUrl);
    $('copyBtn').textContent = '已选中，请手动复制';
  }
};

let pickingFor = null;
fileInput.onchange = () => {
  // 文件选择器可能打开很久，期间新设备加入时不能把原本选给别人的文件发过去。
  if (pickingFor && pickingFor !== transfers.peerId) {
    status('对方已更换，请重新选择文件', 'wait');
  } else if (transfers.peerId) {
    if (transfers.channel) status('已连接 · 可传输文件', 'on');
    for (const file of fileInput.files) transfers.enqueue(file);
  }
  pickingFor = null;
  fileInput.value = '';
};
fileInput.oncancel = () => { pickingFor = null; };
dropzone.onclick = () => {
  pickingFor = transfers.peerId;
  fileInput.click();
};
for (const type of ['dragover', 'drop', 'dragleave']) {
  dropzone.addEventListener(type, event => {
    event.preventDefault();
    dropzone.classList.toggle('drag', type === 'dragover');
    if (type === 'drop' && transfers.channel) {
      for (const file of event.dataTransfer.files) transfers.enqueue(file);
    }
  });
}

const urlRoom = new URLSearchParams(location.search).get('room');
if (urlRoom) {
  roomInput.value = urlRoom;
  join();
}
