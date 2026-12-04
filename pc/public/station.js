import { Wire, Sender, createPeer, compatible, peerError, CONNECTION_TIMEOUT } from './wire.js';

const $ = (id) => document.getElementById(id);
const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const button = (text, action) => {
  const node = el('button', text);
  node.type = 'button';
  node.onclick = () => { void Promise.resolve().then(action).catch(report); };
  return node;
};

function randomId() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  return Array.from(crypto.getRandomValues(new Uint8Array(22)), (byte) => alphabet[byte % alphabet.length]).join('');
}

let stationId = localStorage.getItem('ivm:station-id');
if (!/^ivm-station-[A-Za-z0-9]{22}$/.test(stationId)) {
  stationId = 'ivm-station-' + randomId();
  localStorage.setItem('ivm:station-id', stationId);
}

let mainPeer, pairingPeer, pairTimer, retryTimer;
let pairingLink, decidePair, pairUntil;
let serverState;
let settingsDirty = false;
let polling = false;
const connected = new Map();
const sending = new Map();
const transferProgress = new Map();
const retryAt = new Map();
const localLog = [];

function log(text) {
  localLog.push(new Date().toLocaleTimeString('ja-JP') + ' ' + text);
  if (localLog.length > 30) localLog.shift();
}

function report(error) {
  $('notice').textContent = error.message;
  log(error.message);
}

async function api(route, value, options = {}) {
  const response = await fetch('/api/' + route, value === undefined ? options : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value), ...options,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'ステーションの処理に失敗しました。');
  return result;
}

function shutdownPair() {
  clearTimeout(pairTimer);
  pairUntil = 0;
  const peer = pairingPeer;
  pairingPeer = null;
  decidePair?.(null);
  decidePair = null;
  pairingLink?.close();
  pairingLink = null;
  peer?.destroy();
  $('code').textContent = '';
  $('pair-window').hidden = true;
}

function newNumber(attempt = 0, deadline = Date.now() + 300_000) {
  shutdownPair();
  if (!mainPeer?.open || Date.now() >= deadline) return;
  pairUntil = deadline;
  const number = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0');
  const peer = createPeer('ivm-pair-' + number);
  pairingPeer = peer;
  pairTimer = setTimeout(shutdownPair, Math.min(CONNECTION_TIMEOUT, deadline - Date.now()));
  peer.on('open', () => {
    if (pairingPeer !== peer) return;
    clearTimeout(pairTimer);
    $('pair-window').hidden = false;
    $('code').textContent = number;
    pairTimer = setTimeout(shutdownPair, Math.max(0, deadline - Date.now()));
  });
  peer.on('error', (error) => {
    if (pairingPeer !== peer) return;
    if (error.type === 'unavailable-id' && attempt < 5) { newNumber(attempt + 1, deadline); return; }
    report(new Error(peerError(error)));
    shutdownPair();
  });
  peer.on('connection', (connection) => {
    if (!compatible(connection) || pairingLink || pairingPeer !== peer || Date.now() >= pairUntil) { connection.close(); return; }
    let device;
    let started = false;
    let confirming = false;
    let timer;
    const cancel = () => device && api('pair/cancel', { deviceId: device.id, token: device.token }).catch(report);
    const wire = pairingLink = new Wire(connection, {
      onOpen: () => { timer = setTimeout(() => wire.close(), CONNECTION_TIMEOUT); },
      async onMessage(message) {
        if (message.kind === 'pair' && !started) {
          started = true;
          clearTimeout(timer);
          const name = typeof message.name === 'string' && message.name.trim().slice(0, 80) || 'iPhone';
          await wire.send({ kind: 'pair-waiting', remaining: pairUntil - Date.now() });
          if (wire.signal.aborted) return;
          const allowed = await new Promise((resolve) => {
            $('pair-name').textContent = `「${name}」から登録の要求が届きました。`;
            $('pair-request').hidden = false;
            decidePair = (accepted) => {
              decidePair = null;
              $('pair-request').hidden = true;
              resolve(accepted);
            };
          });
          if (wire.signal.aborted || Date.now() >= pairUntil) return;
          if (!allowed) {
            await wire.send({ kind: 'pair-denied' });
            timer = setTimeout(() => wire.close(), 500);
            return;
          }
          device = await api('pair', { name });
          if (wire.signal.aborted) { await cancel(); return; }
          timer = setTimeout(() => wire.close(), CONNECTION_TIMEOUT);
          await wire.send({ kind: 'paired', id: stationId, name: '音楽ステーション', token: device.token });
          return;
        }
        if (message.kind === 'pair-saved' && device && !confirming && Date.now() < pairUntil) {
          confirming = true;
          clearTimeout(timer);
          await api('pair/confirm', { deviceId: device.id, token: device.token });
          log(`${device.name} を登録しました。`);
          void refresh();
          await wire.send({ kind: 'pair-committed' });
          if (pairingPeer === peer) {
            clearTimeout(pairTimer);
            pairTimer = setTimeout(shutdownPair, 500);
          }
          return;
        }
        wire.close(new Error('番号の認証に失敗しました。'));
      },
      onClose() {
        clearTimeout(timer);
        if (pairingLink === wire) {
          pairingLink = null;
          decidePair?.(null);
        }
        if (!confirming) void cancel();
      },
    });
  });
}

function startStation() {
  clearTimeout(retryTimer);
  shutdownPair();
  const previous = mainPeer;
  mainPeer = null;
  previous?.destroy();
  try { mainPeer = createPeer(stationId); }
  catch (error) {
    showSignaling('接続サービスに再接続しています…');
    report(error);
    retryTimer = setTimeout(startStation, 8000);
    return;
  }
  const peer = mainPeer;
  showSignaling('接続サービスに接続中…');
  const retry = (error) => {
    if (mainPeer !== peer) return;
    mainPeer = null;
    peer.destroy();
    shutdownPair();
    showSignaling('接続サービスとの接続が切れました。再接続します…');
    report(new Error(peerError(error)));
    retryTimer = setTimeout(startStation, 8000);
  };
  let timer = setTimeout(() => retry(new Error('接続サービスから応答がありません。')), CONNECTION_TIMEOUT);
  peer.on('open', () => {
    if (mainPeer !== peer) return;
    clearTimeout(timer);
    showSignaling('PeerJS Cloudに接続済み。iPhoneからの接続を待っています。', true);
  });
  peer.on('error', (error) => { clearTimeout(timer); retry(error); });
  peer.on('disconnected', () => {
    if (mainPeer !== peer) return;
    shutdownPair();
    showSignaling('接続サービスに再接続しています…');
    timer = setTimeout(() => retry(new Error('接続サービスとの接続が切れました。')), CONNECTION_TIMEOUT);
    try { peer.reconnect(); } catch (error) { clearTimeout(timer); retry(error); }
  });
  peer.on('connection', acceptPhone);
}

function showSignaling(message, online = false) {
  $('signaling-status').textContent = message;
  $('signaling-status').dataset.connected = String(online);
  $('renew').disabled = !online;
}

function acceptPhone(connection) {
  if (!compatible(connection)) { connection.close(); return; }
  let device, authStarted, timer;
  const wire = new Wire(connection, {
    onOpen: () => { timer = setTimeout(() => wire.close(), CONNECTION_TIMEOUT); },
    async onMessage(message) {
      if (!device) {
        if (message.kind !== 'auth' || authStarted) { wire.close(); return; }
        authStarted = true;
        ({ device } = await api('auth', { token: message.token }));
        if (wire.signal.aborted) return;
        if (!device) {
          await wire.send({ kind: 'unauthorized' });
          setTimeout(() => wire.close(), 700);
          return;
        }
        await wire.send({ kind: 'authorized' });
        return;
      }
      if (message.kind === 'ready') {
        clearTimeout(timer);
        connected.get(device.id)?.wire.close();
        connected.set(device.id, { device, wire, sender, lastStatus: '' });
        log(`${device.name} に接続しました。`);
        syncPhone(connected.get(device.id));
        void refresh();
        return;
      }
      if (connected.get(device.id)?.wire !== wire) { wire.close(); return; }
      if (sender.onMessage(message)) return;
      if (message.kind === 'ping') { await wire.send({ kind: 'pong' }); return; }
      if (message.kind === 'request') await request(device, message, wire);
    },
    onClose() {
      clearTimeout(timer);
      if (connected.get(device?.id)?.wire !== wire) return;
      connected.delete(device.id);
      log(`${device.name} との接続が切れました。`);
      if (serverState) render();
    },
  });
  const sender = new Sender(wire);
}

async function request(device, message, wire) {
  const args = message.args || {};
  let result, error;
  try {
    switch (message.action) {
      case 'search': result = await api('search', { query: args.query }); break;
      case 'resolve': result = await api('resolve', { url: args.url }); break;
      case 'enqueue': result = await api('enqueue', { deviceId: device.id, entries: args.entries }); break;
      case 'gap': result = await api('settings', { gap: args.gap }); break;
      case 'retry': case 'remove': {
        const job = serverState?.queue.find((job) => job.id === args.id && job.deviceId === device.id);
        if (!job) throw new Error('操作する曲が見つかりません。');
        result = await changeJob(job, message.action);
        break;
      }
      default: throw new Error('対応していない操作です。');
    }
  } catch (failure) { error = failure.message; }
  await wire.send({ kind: 'response', id: message.id, result, error });
  void refresh();
}

function syncPhone(link) {
  if (!serverState) return;
  const jobs = serverState.queue.filter((job) => job.deviceId === link.device.id).map((job) => ({
    id: job.id, title: job.title, youtubeId: job.youtubeId, status: job.status, percent: job.percent, error: job.error,
    skipped: job.skipped, transferFailures: job.transferFailures,
  }));
  const message = { kind: 'status', jobs, gap: serverState.settings.gap };
  const encoded = JSON.stringify(message);
  if (encoded !== link.lastStatus) {
    link.lastStatus = encoded;
    link.wire.send(message).catch((error) => link.wire.close(error));
  }
}

async function sendNext(link) {
  if (sending.has(link.device.id) || !serverState || link.wire.signal.aborted) return;
  const job = serverState.queue.find((job) => job.deviceId === link.device.id && job.status === 'ready');
  if (!job || (retryAt.get(job.id) || 0) > Date.now()) return;
  const controller = new AbortController();
  const onDisconnect = () => controller.abort(link.wire.signal.reason);
  link.wire.signal.addEventListener('abort', onDisconnect, { once: true });
  sending.set(link.device.id, { id: job.id, controller });
  const attempt = crypto.randomUUID();
  const update = (updated) => {
    if (serverState) serverState.queue = serverState.queue.map((item) => item.id === job.id ? updated : item);
  };
  const file = async (name) => {
    const response = await fetch(`/api/jobs/${job.id}/${name}`, { signal: controller.signal });
    if (!response.ok) throw new Error('未送信ファイルを読み込めません。');
    return response.blob();
  };
  try {
    const prepared = job.metadata.waveform ? job : await api(`jobs/${job.id}/prepare-waveform`, { deviceId: link.device.id },
      { signal: controller.signal });
    controller.signal.throwIfAborted();
    const [audio, cover, waveform] = await Promise.all([file('audio'), prepared.metadata.artwork ? file('cover') : null, file('waveform')]);
    const result = await link.sender.send(prepared, attempt, audio, cover, waveform,
      (percent) => transferProgress.set(job.id, percent), controller.signal);
    controller.signal.throwIfAborted();
    update(await api(`jobs/${job.id}/receipt`, { deviceId: link.device.id, skipped: result.skipped, revision: job.transferRevision }));
    retryAt.delete(job.id);
  } catch (error) {
    log(`${job.title} の送信を中断: ${error.message}`);
    if (!link.wire.signal.aborted) {
      await link.wire.send({ kind: 'transfer-reset', attempt }).catch(() => {});
      if (!controller.signal.aborted) {
        retryAt.set(job.id, Date.now() + 2500);
        try {
          const failed = await api(`jobs/${job.id}/transfer-failed`, {
            deviceId: link.device.id, attempt, revision: job.transferRevision, error: error.message,
          });
          update(failed);
          if (failed.status !== 'ready' || failed.transferRevision !== job.transferRevision) retryAt.delete(job.id);
        } catch (failure) { report(failure); }
      }
    }
  } finally {
    link.wire.signal.removeEventListener('abort', onDisconnect);
    sending.delete(link.device.id);
    transferProgress.delete(job.id);
    void refresh();
  }
}

function fillList(id, rows) {
  const node = $(id);
  // Leave focused controls in place on polling ticks unless the content changes.
  const markup = rows.map((row) => row.outerHTML).join('');
  if (node.dataset.markup !== markup) {
    node.dataset.markup = markup;
    node.replaceChildren(...rows);
  }
  $(id + '-empty').hidden = !!rows.length;
}

function jobRow(job, status, actions = []) {
  const row = el('li', '', 'row station-row');
  row.dataset.job = job.id;
  const label = el('div', job.title);
  label.append(el('small', status));
  if (job.error) label.append(el('small', job.error, 'error'));
  row.append(label, ...actions);
  return row;
}

async function changeJob(job, action) {
  const active = sending.get(job.deviceId);
  if (active?.id === job.id) active.controller.abort(new Error('送信待ちの操作で転送を中断しました。'));
  const result = await api(`jobs/${job.id}/${action}`, {});
  retryAt.delete(job.id);
  void refresh();
  return result;
}

const transferActions = (job) => [button('再試行', () => changeJob(job, 'retry')), button('削除', () => changeJob(job, 'remove'))];

function render() {
  const { queue, devices, settings, version, updating } = serverState;
  $('device-empty').hidden = !!devices.length;
  const rows = devices.map((device) => {
    const row = el('li', '', 'row station-row');
    row.dataset.device = device.id;
    const label = el('div', device.name);
    label.append(el('small', connected.has(device.id) ? '接続中' : '未接続'));
    row.append(label, button('削除', async () => {
      if (!window.confirm(`「${device.name}」の登録と、この端末への取得待ち・未送信の曲を削除しますか？`)) return;
      await api('unpair', { deviceId: device.id });
      const link = connected.get(device.id);
      if (link) {
        await link.wire.send({ kind: 'revoked' });
        setTimeout(() => link.wire.close(), 700);
      }
      void refresh();
    }));
    return row;
  });
  const deviceMarkup = rows.map((row) => row.outerHTML).join('');
  if ($('devices').dataset.markup !== deviceMarkup) {
    $('devices').dataset.markup = deviceMarkup;
    $('devices').replaceChildren(...rows);
  }
  const target = $('target');
  if (target.dataset.ids !== JSON.stringify(devices)) {
    const selected = target.value;
    target.replaceChildren(...devices.map((device) => Object.assign(el('option', device.name), { value: device.id })));
    if (devices.some((device) => device.id === selected)) target.value = selected;
    target.dataset.ids = JSON.stringify(devices);
  }
  $('choose').disabled = !target.value;
  fillList('queue', queue.filter((job) => ['waiting', 'running', 'error'].includes(job.status)).map((job) => {
    const actions = job.status === 'error' ? transferActions(job) :
      job.status === 'waiting' ? [button('削除', () => changeJob(job, 'remove'))] : [];
    return jobRow(job, job.status === 'running' ? `取得・変換中 ${job.percent}%` : job.status === 'waiting' ? '待ち' : '失敗', actions);
  }));
  fillList('outbox', queue.filter((job) => job.status === 'ready').map((job) =>
    jobRow(job, transferProgress.has(job.id) ? `転送中 ${transferProgress.get(job.id)}%` :
      job.transferFailures ? `再試行待ち（${job.transferFailures}/3回失敗）` : '送信待ち', transferActions(job))));
  fillList('recent', queue.filter((job) => job.status === 'sent').slice(-12).reverse().map((job) =>
    jobRow(job, job.skipped ? 'スキップ（重複）' : '送信完了')));
  if (!settingsDirty) {
    $('keep-copy').checked = settings.keepCopy;
    $('outdir').value = settings.outDir;
    $('gap').value = settings.gap;
  }
  $('version').textContent = version || 'バージョンを取得できません';
  $('update').textContent = updating ? '更新中…' : '更新';
  $('update').disabled = updating;
  $('debug-log').textContent = [...serverState.log, ...localLog].sort((a, b) => a.slice(0, 8).localeCompare(b.slice(0, 8))).slice(-80).join('\n');
}

async function refresh() {
  if (polling) return;
  polling = true;
  try {
    serverState = await api('state');
    render();
    for (const link of connected.values()) {
      if (!serverState.devices.some((device) => device.id === link.device.id)) {
        await link.wire.send({ kind: 'revoked' });
        setTimeout(() => link.wire.close(), 700);
        continue;
      }
      syncPhone(link);
      void sendNext(link);
    }
  } catch (error) { report(error); }
  finally { polling = false; }
}

async function addFiles(files) {
  const deviceId = $('target').value;
  if (!deviceId) throw new Error('先に iPhone を登録してください。');
  for (const file of files) {
    try {
      $('notice').textContent = `読み込み中: ${file.name}`;
      const params = new URLSearchParams({ deviceId, name: file.name });
      await api('upload?' + params, null, {
        headers: { 'Content-Type': 'application/octet-stream' }, body: file,
      });
    } catch (error) { report(error); }
  }
  void refresh();
}

$('renew').onclick = () => { if (mainPeer?.open) newNumber(); };
$('pair-close').onclick = shutdownPair;
$('pair-accept').onclick = () => decidePair?.(true);
$('pair-deny').onclick = () => decidePair?.(false);
$('settings').oninput = () => { settingsDirty = true; };
$('settings').onsubmit = async (event) => {
  event.preventDefault();
  try {
    await api('settings', { keepCopy: $('keep-copy').checked, outDir: $('outdir').value, gap: $('gap').value });
    settingsDirty = false;
    $('notice').textContent = '設定を保存しました。';
    void refresh();
  } catch (error) { report(error); }
};
$('update').onclick = async () => {
  $('update').disabled = true;
  try { const result = await api('update', {}); $('notice').textContent = result.output || 'yt-dlp を更新しました。'; }
  catch (error) { report(error); }
  finally { void refresh(); }
};
$('choose').onclick = () => $('files').click();
$('files').onchange = () => {
  void addFiles([...$('files').files]).catch(report);
  $('files').value = '';
};
const drop = $('drop');
drop.ondragover = (event) => { event.preventDefault(); drop.dataset.dragging = 'true'; };
drop.ondragleave = () => { delete drop.dataset.dragging; };
drop.ondrop = (event) => {
  event.preventDefault();
  delete drop.dataset.dragging;
  void addFiles([...event.dataTransfer.files]).catch(report);
};
window.addEventListener('pagehide', () => { shutdownPair(); mainPeer?.destroy(); });
void refresh();
setInterval(refresh, 1000);
startStation();
