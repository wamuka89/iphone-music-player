'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { pipeline } = require('node:stream/promises');
const { randomBytes, timingSafeEqual, randomInt } = require('node:crypto');
const media = require('./media.js');

const port = 8790;
const app = 'ivm-station';
const data = path.join(__dirname, 'data');
const outbox = path.join(data, 'outbox');
const defaults = { keepCopy: true, outDir: path.join(process.env.USERPROFILE || os.homedir(), 'Music', 'iPhone音楽'), gap: '10-20' };
const gaps = ['0', '10-20', '20-40', '60-120'];
const logLines = [];
const pendingPairs = new Map();
const pendingWaveforms = new Map();
let queue, devices, settings;
let working = false;
let wakeTimer;
let nextDownload = 0;
let version = '';
let updating = false;

function log(message) {
  const line = `${new Date().toLocaleTimeString('ja-JP')} ${message}`;
  logLines.push(line);
  if (logLines.length > 80) logLines.shift();
  console.log(line);
}

function load(name, fallback) {
  try { return JSON.parse(fs.readFileSync(path.join(data, name), 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw new Error(`${name} を読み込めません。 ${error.message}`);
  }
}

function save(name, value) {
  const file = path.join(data, name);
  fs.writeFileSync(file + '.tmp', JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(file + '.tmp', file);
  return value;
}

const saveQueue = (value) => { queue = save('queue.json', value); };
const saveDevices = (value) => { devices = save('devices.json', value); };
const saveSettings = (value) => { settings = save('settings.json', value); };
const token = () => randomBytes(32).toString('base64url');
const id = () => randomBytes(12).toString('hex');
const jobDir = (job) => path.join(outbox, job.id);
const audioFile = (job) => path.join(jobDir(job), 'audio.' + job.metadata.outputExtension);

async function cleanJob(job, preserve = []) {
  const dir = jobDir(job);
  if (!/^[0-9a-f]{24}$/.test(job.id) || path.dirname(dir) !== outbox) throw new Error('不正な処理番号です。');
  let files;
  try { files = await fsp.readdir(dir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  await Promise.all(files.filter((file) => !file.isDirectory() && !preserve.includes(file.name))
    .map((file) => fsp.unlink(path.join(dir, file.name)).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    })));
  if (!preserve.length) await fsp.rmdir(dir).catch((error) => { if (error.code !== 'ENOENT') throw error; });
}

function info(job) {
  const { id, deviceId, youtubeId, originalName, title, status, percent, error, metadata, skipped,
    transferFailures = 0, transferRevision = 0 } = job;
  return { id, deviceId, youtubeId, originalName, title, status, percent, error, metadata, skipped, transferFailures, transferRevision };
}

function changeJob(id, fields) {
  const current = queue.find((entry) => entry.id === id);
  const job = { ...current, ...fields };
  saveQueue(queue.map((entry) => entry.id === id ? job : entry));
  return job;
}

async function ensureWaveform(job) {
  if (job.metadata.waveform) return info(job);
  if (!pendingWaveforms.has(job.id)) {
    const task = media.makePeaks(audioFile(job), path.join(jobDir(job), 'waveform.bin')).then((waveform) => {
      const latest = queue.find((item) => item.id === job.id);
      if (latest?.status !== 'ready') fail('送信待ちの曲ではありません。', 409);
      return info(changeJob(job.id, { metadata: { ...latest.metadata, waveform } }));
    }).finally(() => pendingWaveforms.delete(job.id));
    pendingWaveforms.set(job.id, task);
  }
  return pendingWaveforms.get(job.id);
}

function enqueue(jobs) {
  saveQueue([...queue, ...jobs]);
  schedule();
}

function schedule() {
  clearTimeout(wakeTimer);
  if (working || !queue.some((job) => job.status === 'waiting')) return;
  const delay = queue.find((job) => job.status === 'waiting').youtubeId ? Math.max(0, nextDownload - Date.now()) : 0;
  wakeTimer = setTimeout(() => { void work(); }, delay);
}

async function work() {
  if (working) return;
  const job = queue.find((entry) => entry.status === 'waiting');
  if (!job) return;
  working = true;
  try {
    changeJob(job.id, { status: 'running', error: '', percent: 0 });
    const dir = jobDir(job);
    await cleanJob(job, job.youtubeId ? [] : ['upload']);
    await fsp.mkdir(dir, { recursive: true });
    const metadata = await media.prepare(job, dir, (percent) => {
      const live = queue.find((entry) => entry.id === job.id);
      if (live) live.percent = percent;
    });
    const ready = { ...job, metadata };
    if (settings.keepCopy) {
      try { await media.keepCopy(audioFile(ready), settings.outDir, metadata); }
      catch (error) { log(`保存先へのコピーに失敗しました（転送用は保持）: ${error.message}`); }
    }
    changeJob(job.id, { title: metadata.title, status: 'ready', percent: 100, metadata });
    const preserve = ['audio.' + metadata.outputExtension, 'waveform.bin', ...(metadata.artwork ? ['cover.jpg'] : [])];
    await cleanJob(job, preserve).catch((error) => log(error.message));
    log(`送信待ち: ${metadata.title}`);
  } catch (error) {
    try { changeJob(job.id, { status: 'error', error: error.message }); }
    catch (failure) { log(failure.message); }
    log(`取得・変換に失敗: ${error.message}`);
  } finally {
    if (job.youtubeId) {
      const [min, max = min] = settings.gap.split('-').map(Number);
      nextDownload = Date.now() + randomInt(min * 1000, max * 1000 + 1);
    }
    working = false;
    schedule();
  }
}

async function updateYtDlp() {
  if (updating) throw new Error('yt-dlp を更新中です。');
  updating = true;
  try {
    const output = await media.updateYtDlp();
    log(`yt-dlp: ${output.split('\n').at(-1)}`);
    return { output };
  } catch (error) {
    log(`yt-dlp の更新に失敗: ${error.message}`);
    throw error;
  } finally {
    try { version = await media.version(); } catch { version = ''; }
    updating = false;
  }
}

function send(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) fail('リクエストが大きすぎます。', 413);
    chunks.push(chunk);
  }
  let value;
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('入力を読み取れません。'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail('入力を読み取れません。');
  return value;
}

function trusted(req) {
  const host = req.headers.host?.toLowerCase();
  return [`localhost:${port}`, `127.0.0.1:${port}`].includes(host) &&
    (!req.headers.origin || req.headers.origin.toLowerCase() === `http://${host}`) &&
    !['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']);
}

async function serve(res, file, type) {
  const stat = await fsp.stat(file);
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff' });
  await pipeline(fs.createReadStream(file), res);
}

const assets = new Map([
  ['/', ['public/index.html', 'text/html; charset=utf-8']],
  ['/station.js', ['public/station.js', 'text/javascript; charset=utf-8']],
  ['/style.css', ['../docs/style.css', 'text/css; charset=utf-8']],
  ['/wire.js', ['../docs/wire.js', 'text/javascript; charset=utf-8']],
  ['/vendor/peerjs.min.js', ['../docs/vendor/peerjs.min.js', 'text/javascript; charset=utf-8']],
]);

function requireDevice(deviceId) {
  const device = devices.find((device) => device.id === deviceId);
  if (!device) fail('登録済みの端末を選んでください。', 404);
  return device;
}

async function upload(req, url) {
  const device = requireDevice(url.searchParams.get('deviceId'));
  const originalName = (url.searchParams.get('name') || '').split(/[\\/]/).at(-1).trim().slice(0, 512);
  const length = Number(req.headers['content-length']);
  if (!originalName || !Number.isSafeInteger(length) || length < 1) fail('音楽または動画ファイルを選んでください。');
  const job = { id: id(), deviceId: device.id, originalName, title: originalName, status: 'waiting', percent: 0 };
  const dir = jobDir(job);
  await fsp.mkdir(dir, { recursive: true });
  try {
    await pipeline(req, fs.createWriteStream(path.join(dir, 'upload'), { flags: 'wx' }));
    requireDevice(device.id);
    enqueue([job]);
  } catch (error) {
    await cleanJob(job).catch((failure) => log(failure.message));
    throw error;
  }
  return info(job);
}

async function api(req, url) {
  const route = url.pathname;
  if (req.method === 'GET') {
    if (route === '/api/ping') return { app };
    if (route === '/api/state') {
      return { queue: queue.map(info), settings, devices: devices.map(({ id, name }) => ({ id, name })),
        version, updating, log: logLines };
    }
    fail('ページが見つかりません。', 404);
  }
  if (req.method !== 'POST') fail('使用できない操作です。', 405);
  if (route === '/api/upload' && req.headers['content-type'] === 'application/octet-stream') return upload(req, url);
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) fail('入力形式が正しくありません。', 415);
  const body = await readJson(req);
  switch (route) {
    case '/api/settings': {
      const { outDir, keepCopy, gap } = body;
      if (outDir !== undefined && (typeof outDir !== 'string' || !path.isAbsolute(outDir.trim()))) fail('保存先を絶対パスで指定してください。');
      if (gap !== undefined && !gaps.includes(gap)) fail('取得間隔が正しくありません。');
      saveSettings({ outDir: outDir?.trim() ?? settings.outDir, keepCopy: typeof keepCopy === 'boolean' ? keepCopy : settings.keepCopy,
        gap: gap ?? settings.gap });
      return settings;
    }
    case '/api/pair': {
      const name = String(body.name || '').trim().slice(0, 80) || 'iPhone';
      const device = { id: id(), name, token: token() };
      const expiry = setTimeout(() => pendingPairs.delete(device.id), 30_000);
      expiry.unref();
      pendingPairs.set(device.id, { device, expiry });
      return device;
    }
    case '/api/pair/confirm': case '/api/pair/cancel': {
      const pending = pendingPairs.get(body.deviceId);
      if (!pending || pending.device.token !== body.token) {
        if (route.endsWith('/cancel')) return { ok: true };
        fail('登録の確認期限が切れました。', 404);
      }
      const { device, expiry } = pending;
      if (route.endsWith('/confirm')) {
        saveDevices([...devices, device]);
        log(`端末を登録: ${device.name}`);
      }
      clearTimeout(expiry);
      pendingPairs.delete(device.id);
      return { ok: true };
    }
    case '/api/auth': {
      if (typeof body.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(body.token)) return { device: null };
      const supplied = Buffer.from(body.token);
      const device = devices.find((device) => timingSafeEqual(supplied, Buffer.from(device.token)));
      return { device: device ? { id: device.id, name: device.name } : null };
    }
    case '/api/unpair': {
      const device = requireDevice(body.deviceId);
      if (queue.some((job) => job.deviceId === device.id && job.status === 'running')) fail('取得・変換の終了後に端末を削除してください。');
      saveDevices(devices.filter((entry) => entry.id !== device.id));
      const removed = queue.filter((job) => job.deviceId === device.id && job.status !== 'sent');
      saveQueue(queue.filter((job) => !removed.includes(job)));
      await Promise.all(removed.map((job) => cleanJob(job).catch((error) => log(error.message))));
      log(`端末を削除: ${device.name}`);
      return { ok: true };
    }
    case '/api/search': return media.lookup(body.query, false);
    case '/api/resolve': return media.lookup(body.url, true);
    case '/api/enqueue': {
      const device = requireDevice(body.deviceId);
      if (!Array.isArray(body.entries) || !body.entries.length || !body.entries.every((item) => media.videoId(item?.id))) fail('追加する動画を選んでください。');
      const seen = new Set(queue.filter((job) => job.deviceId === device.id && job.status !== 'sent').map((job) => job.youtubeId));
      const jobs = [];
      for (const entry of body.entries) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        jobs.push({ id: id(), deviceId: device.id, youtubeId: entry.id, title: String(entry.title || entry.id).slice(0, 1024),
          status: 'waiting', percent: 0 });
      }
      if (jobs.length) enqueue(jobs);
      return jobs.map(info);
    }
    case '/api/update': return updateYtDlp();
    default: {
      const match = route.match(/^\/api\/jobs\/([0-9a-f]{24})\/(retry|remove|receipt|transfer-failed|prepare-waveform)$/);
      const job = match && queue.find((entry) => entry.id === match[1]);
      if (!job) fail('曲が見つかりません。', 404);
      const action = match[2];
      if (action === 'prepare-waveform') {
        if (body.deviceId !== job.deviceId) fail('別の端末の曲です。', 403);
        if (job.status !== 'ready') fail('送信待ちの曲ではありません。', 409);
        return ensureWaveform(job);
      }
      if (action === 'receipt' || action === 'transfer-failed') {
        if (body.deviceId !== job.deviceId) fail('別の端末の曲です。', 403);
        if (job.status === 'sent') return info(job);
        if ((body.revision ?? 0) !== (job.transferRevision ?? 0)) return info(job);
        if (action === 'transfer-failed') {
          if (job.status !== 'ready' || job.lastTransferAttempt === body.attempt) return info(job);
          if (typeof body.attempt !== 'string' || body.attempt.length > 40) fail('転送番号が正しくありません。');
          const attempts = (job.transferFailures || 0) + 1;
          const reason = String(body.error || '転送を完了できませんでした。').slice(0, 500);
          const failed = changeJob(job.id, { transferFailures: attempts, lastTransferAttempt: body.attempt,
            status: attempts >= 3 ? 'error' : 'ready', error: reason });
          log(`転送失敗 ${attempts}/3: ${job.title} / ${reason}`);
          return info(failed);
        }
        if (job.status !== 'ready') return info(job);
        const sent = { ...job, status: 'sent', skipped: body.skipped === true, error: '' };
        const history = queue.filter((item) => item.status === 'sent').slice(-49);
        saveQueue([...queue.filter((item) => item.id !== job.id && item.status !== 'sent'), ...history, sent]);
        await cleanJob(job).catch((error) => log(error.message));
        log(`${sent.skipped ? '重複をスキップ' : '送信完了'}: ${job.title}`);
        return info(sent);
      }
      if (action === 'retry') {
        if (!['ready', 'error'].includes(job.status)) fail('再試行できるのは送信待ちか失敗した項目です。');
        const prepared = !!job.metadata;
        const pending = changeJob(job.id, { status: prepared ? 'ready' : 'waiting', percent: prepared ? 100 : 0,
          error: '', transferFailures: 0, lastTransferAttempt: null,
          transferRevision: (job.transferRevision ?? 0) + 1 });
        schedule();
        return info(pending);
      }
      if (!['error', 'waiting', 'ready'].includes(job.status)) fail('この項目は削除できません。');
      saveQueue(queue.filter((item) => item.id !== job.id));
      await cleanJob(job).catch((error) => log(error.message));
      return { ok: true };
    }
  }
}

async function handle(req, res) {
  if (!trusted(req)) fail('ステーションからの操作だけを受け付けます。', 403);
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET') {
    const asset = assets.get(url.pathname);
    if (asset) return serve(res, path.join(__dirname, asset[0]), asset[1]);
    const file = url.pathname.match(/^\/api\/jobs\/([0-9a-f]{24})\/(audio|cover|waveform)$/);
    if (file) {
      const job = queue.find((entry) => entry.id === file[1] && entry.status === 'ready');
      if (!job || (file[2] === 'cover' && !job.metadata.artwork) || (file[2] === 'waveform' && !job.metadata.waveform)) {
        fail('未送信のファイルが見つかりません。', 404);
      }
      if (file[2] === 'audio') return serve(res, audioFile(job), job.metadata.type);
      if (file[2] === 'waveform') return serve(res, path.join(jobDir(job), 'waveform.bin'), 'application/octet-stream');
      return serve(res, path.join(jobDir(job), 'cover.jpg'), 'image/jpeg');
    }
  }
  send(res, 200, await api(req, url));
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((error) => {
    if (!res.headersSent && !res.destroyed) send(res, error.status || 500, { error: error.message });
    else if (!res.writableEnded) res.destroy();
  });
});

server.on('error', async (error) => {
  if (error.code === 'EADDRINUSE') {
    const existing = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(2500) })
      .then((res) => res.json()).then((state) => state.app === app).catch(() => false);
    if (existing) { console.log(`既存の音楽ステーションを使います。 http://localhost:${port}/`); return; }
    console.error(`ポート ${port} は別のアプリが使っています。`);
  } else console.error(error.message);
  process.exitCode = 1;
});

server.listen(port, '127.0.0.1', () => {
  try {
    fs.mkdirSync(outbox, { recursive: true });
    devices = load('devices.json', []);
    settings = { ...defaults, ...load('settings.json', {}) };
    queue = load('queue.json', []);
    saveQueue(queue.filter((job) => job.status === 'sent' || devices.some((device) => device.id === job.deviceId))
      .map((job) => job.status === 'running' ? { ...job, status: 'waiting', percent: 0 } : job));
    for (const dir of fs.readdirSync(outbox, { withFileTypes: true })) {
      if (dir.isDirectory() && /^[0-9a-f]{24}$/.test(dir.name) && !queue.some((job) => job.id === dir.name && job.status !== 'sent')) {
        void cleanJob({ id: dir.name }).catch((error) => log(error.message));
      }
    }
    log(`音楽ステーションを起動しました。 http://localhost:${port}/`);
    void updateYtDlp().catch(() => {});
    schedule();
  } catch (error) {
    console.error(error.message);
    server.close();
    process.exitCode = 1;
  }
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? ['SIGBREAK'] : [])]) {
  process.on(signal, () => { media.stop(); process.exit(0); });
}
