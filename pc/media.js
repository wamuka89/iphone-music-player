'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');

const bin = path.join(__dirname, 'bin');
const processes = new Set();
let youtubeProcesses = 0;
let update;
const tool = (name) => path.join(bin, name + '.exe');
const ytOptions = ['--ignore-config', '--encoding', 'utf-8', '--js-runtimes', 'node',
  '--ffmpeg-location', bin, '--socket-timeout', '15', '--retries', '2'];
const types = { m4a: 'audio/mp4', mp3: 'audio/mpeg', aac: 'audio/aac' };

function killTree(child) {
  if (!child.pid || child.exitCode !== null) return;
  if (process.platform === 'win32') {
    spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      .on('error', () => child.kill());
  } else child.kill();
}

function explainError(message) {
  const hints = [
    [/not a bot|Sign in to confirm you.re not/i, 'YouTube にロボット扱いされました。しばらく時間をおくか、yt-dlp を更新してから試してください。'],
    [/Private video/i, '非公開の動画です。'],
    [/members-only|Join this channel/i, 'メンバー限定の動画です。'],
    [/age.restricted|age restriction|confirm your age|inappropriate/i, '年齢制限のある動画です。'],
    [/unavailable|removed|does not exist|Incomplete YouTube ID/i, '動画が見つかりません（削除・URL違い・地域制限など）。'],
    [/Unsupported URL/i, '対応していない URL です。'],
    [/Unable to download|HTTP Error|timed out|getaddrinfo|Connection|Certificate verify/i, '通信に失敗しました。ネット接続を確認してください。'],
  ];
  return hints.find(([pattern]) => pattern.test(message))?.[1] || 'YouTube の処理に失敗しました。yt-dlp を更新して再試行してください。';
}

function run(name, args, { onLine, onBytes, timeout = 180_000, error } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(tool(name), args, { windowsHide: true });
    processes.add(child);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeout);
    const cleanup = () => { clearTimeout(timer); processes.delete(child); };
    const stdout = [];
    let stderr = '';
    const decoder = new StringDecoder('utf8');
    let lineBuffer = '';
    child.stdout.on('data', (chunk) => {
      if (onBytes) { onBytes(chunk); return; }
      if (!onLine) { stdout.push(chunk); return; }
      lineBuffer += decoder.write(chunk);
      const lines = lineBuffer.split(/[\r\n]/);
      lineBuffer = lines.pop();
      lines.forEach(onLine);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk).slice(-16000); });
    child.once('error', (cause) => {
      cleanup();
      reject(new Error(`${name} を起動できません。pc/bin を確認してください。\n${cause.message}`));
    });
    child.once('close', (code) => {
      cleanup();
      if (onLine && (lineBuffer || decoder.lastNeed)) onLine(lineBuffer + decoder.end());
      if (timedOut) { reject(new Error(`${name} の応答がタイムアウトしました。`)); return; }
      if (code !== 0) {
        const details = stderr.trim().split(/\r?\n/).slice(-5).join('\n') || `終了コード ${code}`;
        const message = error || (name === 'yt-dlp' ? explainError(stderr) : `${name} で音声または画像を処理できませんでした。`);
        reject(new Error(`${message}\n（詳細: ${details}）`));
        return;
      }
      resolve(Buffer.concat(stdout).toString('utf8').trim());
    });
  });
}

async function youtube(args, options) {
  if (update) await update.catch(() => {});
  youtubeProcesses++;
  try { return await run('yt-dlp', [...ytOptions, ...args], options); }
  finally { youtubeProcesses--; }
}

function updateYtDlp() {
  if (update) return update;
  if (youtubeProcesses) throw new Error('検索・取得の終了後に更新してください。');
  update = run('yt-dlp', ['--ignore-config', '-U']).finally(() => { update = null; });
  return update;
}

const videoId = (id) => typeof id === 'string' && /^[\w-]{11}$/.test(id);
const videoUrl = (id) => `https://www.youtube.com/watch?v=${id}`;

function parseYoutubeUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('YouTube の URL を入力してください。'); }
  if (!['http:', 'https:'].includes(url.protocol) || !['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'].includes(url.hostname)) {
    throw new Error('YouTube の動画またはプレイリストの URL を入力してください。');
  }
  const id = url.searchParams.get('v') || url.pathname.match(/^\/(?:shorts\/|live\/|embed\/)?([\w-]{11})\/?$/)?.[1];
  const list = url.searchParams.get('list');
  if ((url.pathname === '/playlist' || !videoId(id)) && list && /^[\w-]{2,100}$/.test(list)) {
    return { url: `https://www.youtube.com/playlist?list=${list}`, playlist: true };
  }
  if (!videoId(id)) throw new Error('YouTube の動画 ID を読み取れません。');
  return { url: videoUrl(id), playlist: false };
}

function thumbnail(info) {
  const items = Array.isArray(info.thumbnails) ? info.thumbnails : [];
  return [info.thumbnail, ...items.map((item) => item.url)]
    .find((url) => typeof url === 'string' && url.startsWith('https://')) || '';
}

async function lookup(value, isUrl) {
  const query = String(value ?? '').trim();
  if (!query || query.length > 2048) throw new Error('検索するキーワードまたは URL を入力してください。');
  const target = isUrl ? parseYoutubeUrl(query) : { url: `ytsearch20:${query}`, playlist: false };
  const args = ['--skip-download', '-J'];
  if (!isUrl || target.playlist) args.push('--flat-playlist');
  else args.push('--no-playlist');
  const info = JSON.parse(await youtube([...args, '--', target.url]));
  return {
    playlist: target.playlist,
    title: info.title || '',
    entries: (info.entries || [info]).filter((item) => item && videoId(item.id) && item.availability !== 'private').map((item) => ({
      id: item.id, title: item.title || item.id, channel: item.channel || item.uploader || '',
      duration: Number(item.duration) || 0, thumbnail: thumbnail(item),
    })),
  };
}

function textTag(value) {
  return typeof value === 'string' ? value.trim().slice(0, 1024) : '';
}

function musicTags(info, fallback) {
  const firstArtist = Array.isArray(info.artist) ? info.artist[0] :
    Array.isArray(info.artists) && info.artists.length ? info.artists[0] : info.artist;
  const artist = (textTag(firstArtist) || textTag(info.creator) ||
    textTag(info.channel || info.uploader)).replace(/\s*- Topic$/i, '').trim();
  const raw = textTag(info.title) || fallback;
  const removeLabel = (value) => value.replace(/[（(【\[]\s*(?:official\s*(?:music\s*video|audio|video|lyric\s*video|mv)|music\s*video|lyric\s*video|audio|mv|歌詞付き)\s*[）)】\]]/gi, ' ').replace(/\s+/g, ' ').trim();
  const cleaned = removeLabel(raw);
  const quoted = cleaned.match(/^.+?[『「]\s*(.+?)\s*[』」]$/);
  const split = cleaned.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  const title = removeLabel(textTag(info.track) || quoted?.[1] || split?.[2] || cleaned) || raw;
  return { title, artist, album: textTag(info.album) };
}

async function probe(file) {
  return JSON.parse(await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]));
}

async function makePeaks(audio, output) {
  const samplesPerPeak = 160; // 8 kHz / 50 Hz
  const peaks = [];
  let peak = 0;
  let samples = 0;
  let lowByte = null;
  let count = 0;
  function addSample(sample) {
    peak = Math.max(peak, Math.abs(sample));
    count++;
    if (++samples < samplesPerPeak) return;
    peaks.push(Math.min(255, Math.round(peak / 32768 * 255)));
    peak = samples = 0;
  }
  await run('ffmpeg', ['-hide_banner', '-v', 'error', '-i', audio, '-map', '0:a:0', '-ac', '1', '-ar', '8000',
    '-f', 's16le', '-'], { timeout: 60 * 60_000, onBytes(chunk) {
    let offset = 0;
    if (lowByte !== null) {
      addSample((lowByte | chunk[0] << 8) << 16 >> 16);
      lowByte = null;
      offset = 1;
    }
    for (; offset + 1 < chunk.length; offset += 2) addSample(chunk.readInt16LE(offset));
    if (offset < chunk.length) lowByte = chunk[offset];
  } });
  if (samples) peaks.push(Math.min(255, Math.round(peak / 32768 * 255)));
  if (!peaks.length) throw new Error('音声の波形を作成できませんでした。');
  await fsp.writeFile(output, Buffer.from(peaks));
  return { bytes: peaks.length, duration: count / 8000 };
}

async function squareImage(source, output, map = '0:v:0', fallback = false) {
  try {
    await run('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-i', source, '-map', map,
      '-vf', "crop=min(iw\\,ih):min(iw\\,ih),scale=512:512,setsar=1", '-frames:v', '1', '-q:v', '3', output],
    { error: 'サムネイルを生成できませんでした。' });
    await fsp.access(output);
    return true;
  } catch (error) {
    if (!fallback) throw error;
    return false;
  }
}

async function download(job, dir, progress) {
  await youtube(['--no-playlist', '--match-filter', '!is_live & live_status!=is_upcoming',
    '--no-mtime', '--newline', '--no-colors', '--write-info-json', '--write-thumbnail',
    '-f', 'bestaudio[ext=m4a]/bestaudio', '-o', path.join(dir, 'source.%(ext)s'), '--', videoUrl(job.youtubeId)],
  { timeout: 60 * 60_000, onLine(line) {
    const percent = line.match(/^\[download\]\s+([\d.]+)%/);
    if (percent) progress(Math.min(99, Number(percent[1])));
  } });
  const files = await fsp.readdir(dir);
  const images = /\.(?:jpe?g|png|webp|avif|gif)$/i;
  const name = files.find((file) => /^source\.\w+$/.test(file) && !images.test(file) && !/\.(?:part|ytdl|json|temp)$/i.test(file));
  if (!name) throw new Error('音声を取得できませんでした。配信中や配信予定の動画は、配信終了後に試してください。');
  const info = JSON.parse(await fsp.readFile(path.join(dir, 'source.info.json'), 'utf8'));
  return { source: path.join(dir, name), originalName: `${textTag(info.title) || job.youtubeId}.m4a`,
    image: files.find((file) => file.startsWith('source.') && images.test(file)), tags: musicTags(info, job.youtubeId) };
}

async function prepare(job, dir, progress) {
  const remote = !!job.youtubeId;
  const input = remote ? await download(job, dir, progress) : {
    source: path.join(dir, 'upload'), originalName: job.originalName,
  };
  const info = await probe(input.source);
  const audio = info.streams?.find((stream) => stream.codec_type === 'audio');
  if (!audio) throw new Error('音声トラックが見つかりません。');
  const tags = Object.fromEntries(Object.entries(info.format?.tags || {}).map(([key, value]) => [key.toLowerCase(), value]));
  const metadata = input.tags || {
    title: textTag(tags.title) || path.parse(input.originalName).name,
    artist: textTag(tags.artist || tags.album_artist), album: textTag(tags.album),
  };
  const extension = path.extname(remote ? input.source : input.originalName).slice(1).toLowerCase();
  const video = info.streams.find((stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const cover = info.streams.find((stream) => stream.disposition?.attached_pic);
  const untouched = remote ? extension === 'm4a' && audio.codec_name === 'aac' : Object.hasOwn(types, extension) && !video;
  const outputExtension = untouched ? extension : 'm4a';
  const output = path.join(dir, 'audio.' + outputExtension);
  if (untouched) await fsp.copyFile(input.source, output);
  else {
    await run('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-i', input.source, '-map', '0:a:0',
      '-metadata', `title=${metadata.title}`, '-metadata', `artist=${metadata.artist}`, '-metadata', `album=${metadata.album}`,
      '-vn', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', output], { timeout: 60 * 60_000 });
  }
  const imagePath = path.join(dir, 'cover.jpg');
  const artwork = input.image ? await squareImage(path.join(dir, input.image), imagePath) :
    (cover || video) ? await squareImage(input.source, imagePath, '0:' + (cover || video).index, true) : false;
  const result = untouched ? info : await probe(output);
  const duration = [result.format?.duration, audio.duration].map(Number).find((value) => Number.isFinite(value) && value > 0) || 0;
  const waveform = await makePeaks(output, path.join(dir, 'waveform.bin'));
  return { ...metadata, duration, originalName: input.originalName, youtubeId: job.youtubeId || '',
    type: types[outputExtension], size: (await fsp.stat(output)).size, artwork, outputExtension, waveform };
}

function safeName(value, fallback) {
  let name = Array.from(String(value || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim())
    .slice(0, 80).join('').replace(/[. ]+$/, '') || fallback;
  if (/^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i.test(name)) name = '_' + name;
  return name;
}

async function keepCopy(file, outDir, metadata) {
  const dir = path.join(outDir, safeName(metadata.artist, '不明なアーティスト'));
  await fsp.mkdir(dir, { recursive: true });
  const base = safeName(metadata.title, '曲名不明');
  for (let count = 1; ; count++) {
    const name = base + (count === 1 ? '' : ` (${count})`) + '.' + metadata.outputExtension;
    try { await fsp.copyFile(file, path.join(dir, name), fs.constants.COPYFILE_EXCL); return; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
}

module.exports = { lookup, prepare, makePeaks, updateYtDlp, videoId, keepCopy,
  version: () => run('yt-dlp', ['--ignore-config', '--version']),
  stop: () => processes.forEach(killTree) };
