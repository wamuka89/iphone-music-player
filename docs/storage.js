import { PART_SIZE } from './wire.js';

const dbName = `ivm:${new URL('.', import.meta.url).pathname}`;
const activeImports = new Set();
let database;

function openDatabase() {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, 1);
    request.onupgradeneeded = ({ oldVersion }) => {
      const db = request.result;
      if (oldVersion < 1) {
        const tracks = db.createObjectStore('tracks', { keyPath: 'id' });
        tracks.createIndex('identity', 'identity');
        tracks.createIndex('state', 'state');
        db.createObjectStore('parts', { keyPath: ['id', 'index'] });
        db.createObjectStore('playlists', { keyPath: 'id' });
        db.createObjectStore('state');
        db.createObjectStore('waveforms');
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); database = null; };
      resolve(db);
    };
    request.onerror = () => reject(request.error);
  }).catch((error) => { database = null; throw error; });
  return database;
}

function read(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function write(stores, work) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, 'readwrite');
    let failure;
    const abort = (error) => { failure = error; tx.abort(); };
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(failure || tx.error || new Error('保存処理が中断されました。'));
    try { work(tx, abort); }
    catch (error) { abort(error); }
  });
}

const partRange = (id) => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);

export function hasActiveImports() { return activeImports.size > 0; }

export async function listLibrary() {
  const db = await openDatabase();
  const tx = db.transaction(['tracks', 'playlists']);
  const states = tx.objectStore('tracks').index('state');
  const [tracks, playlists, pending] = await Promise.all([
    read(states.getAll('ready')), read(tx.objectStore('playlists').getAll()), read(states.getAll('writing')),
  ]);
  return { tracks, playlists, pending: pending.filter((track) => !activeImports.has(track.identity)) };
}

export async function loadTrack(id) {
  const db = await openDatabase();
  const tx = db.transaction(['tracks', 'parts']);
  const [track, parts] = await Promise.all([
    read(tx.objectStore('tracks').get(id)), read(tx.objectStore('parts').getAll(partRange(id))),
  ]);
  if (track?.state !== 'ready') throw new Error('曲が見つかりません。');
  const blob = new Blob(parts.map((part) => part.blob), { type: track.type });
  if (blob.size !== track.size || parts.length !== Math.ceil(track.size / PART_SIZE)) throw new Error('保存した音声データが不足しています。');
  return { track, blob };
}

function patch(store, id, apply, abort) {
  const request = store.get(id);
  request.onsuccess = () => {
    if (request.result) store.put(apply(request.result));
    else if (abort) abort(new Error('対象が見つかりません。'));
  };
}

export function updateTrack(id, changes) {
  return write('tracks', (tx, abort) => patch(tx.objectStore('tracks'), id, (track) => ({ ...track, ...changes }), abort));
}

export const artistName = (track) => track?.artist || '不明なアーティスト';

export async function renameArtist(from, to, confirmedCount) {
  let result;
  await write('tracks', (tx) => {
    const store = tx.objectStore('tracks');
    const request = store.index('state').getAll('ready');
    request.onsuccess = () => {
      const source = request.result.filter((track) => artistName(track) === from);
      const count = source.length;
      // Check the destination and count again if the library changed during confirmation.
      const needsConfirmation = count > 0 && count !== confirmedCount &&
        request.result.some((track) => artistName(track) === to);
      result = { count, needsConfirmation };
      if (!needsConfirmation) {
        for (const track of source) store.put({ ...track, artist: to });
      }
    };
  });
  return result;
}

export function deleteTracks(ids) {
  const removed = new Set(ids);
  return write(['tracks', 'parts', 'waveforms', 'playlists'], (tx) => {
    for (const id of removed) {
      tx.objectStore('tracks').delete(id);
      tx.objectStore('parts').delete(partRange(id));
      tx.objectStore('waveforms').delete(id);
    }
    const request = tx.objectStore('playlists').openCursor();
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return;
      const list = cursor.value;
      const tracks = list.tracks.filter((id) => !removed.has(id));
      if (tracks.length !== list.tracks.length) cursor.update({ ...list, tracks });
      cursor.continue();
    };
  });
}

export async function createPlaylist(name, tracks = []) {
  const id = crypto.randomUUID();
  await write('playlists', (tx) => tx.objectStore('playlists').add({ id, name, tracks }));
  return id;
}

export function changePlaylist(id, apply) {
  return write('playlists', (tx, abort) => patch(tx.objectStore('playlists'), id, apply, abort));
}

export const deletePlaylist = (id) => write('playlists', (tx) => tx.objectStore('playlists').delete(id));

export async function readValue(store, key) {
  const db = await openDatabase();
  return read(db.transaction(store).objectStore(store).get(key));
}

export function saveValue(store, key, value) {
  return write(store, (tx) => tx.objectStore(store).put(value, key));
}

async function lockImport(identity) {
  if (activeImports.has(identity)) throw new Error('同じ曲を取り込み中です。');
  activeImports.add(identity);
  let release = () => {};
  try {
    if (navigator.locks) {
      const held = new Promise((resolve) => { release = resolve; });
      await new Promise((resolve, reject) => {
        navigator.locks.request(`${dbName}:import:${identity}`, { ifAvailable: true }, (lock) => {
          if (!lock) throw new Error('同じ曲を別の画面で取り込み中です。');
          resolve();
          return held;
        }).catch(reject);
      });
    }
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      activeImports.delete(identity);
      release();
    };
  } catch (error) {
    activeImports.delete(identity);
    throw error;
  }
}

export async function beginImport(metadata, { allowDuplicate, signal, jobId } = {}) {
  const { originalName, size, youtubeId } = metadata;
  const identity = youtubeId ? `yt:${youtubeId}` : `file:${size}:${originalName}`;
  const release = await lockImport(identity);
  try {
    const db = await openDatabase();
    const tracks = db.transaction('tracks').objectStore('tracks');
    const matches = await read(tracks.index('identity').getAll(identity));
    signal?.throwIfAborted();
    if (jobId && matches.some((track) => track.state === 'ready' && track.jobId === jobId)) {
      release();
      return { complete: true };
    }
    let track = matches.filter((item) => item.state === 'writing' && item.size === size && (!item.jobId || !jobId || item.jobId === jobId))
      .sort((a, b) => b.savedBytes - a.savedBytes)[0];
    if (!track && matches.some((item) => item.state === 'ready')) {
      const allowed = await allowDuplicate?.(metadata.title, signal);
      signal?.throwIfAborted();
      if (!allowed) {
        release();
        return { skipped: true };
      }
    }
    signal?.throwIfAborted();
    if (!track) {
      track = { ...metadata, identity, jobId, id: crypto.randomUUID(), state: 'writing', savedBytes: 0, cut: { start: 0, end: null, ranges: [] } };
      await write('tracks', (tx) => tx.objectStore('tracks').add(track));
    }
    return writer(track, release);
  } catch (error) { release(); throw error; }
}

function writer(track, close) {
  const { id, size, savedBytes } = track;
  let offset = savedBytes;
  const commit = (apply, stores = ['tracks', 'parts']) => write(stores, (tx, abort) => {
    const tracks = tx.objectStore('tracks');
    const request = tracks.get(id);
    request.onsuccess = () => {
      const entry = request.result;
      if (entry?.state !== 'writing' || entry.savedBytes !== offset) {
        abort(new Error('途中の曲が別の画面で変更されました。'));
        return;
      }
      apply(tracks, tx, entry);
    };
  });
  return {
    id, offset: savedBytes, close,
    async addPart(blob) {
      if (!blob.size || blob.size !== Math.min(PART_SIZE, size - offset)) throw new Error('音声データの分割サイズが正しくありません。');
      const next = offset + blob.size;
      await commit((tracks, tx, entry) => {
        tx.objectStore('parts').add({ id, index: offset / PART_SIZE, blob });
        tracks.put({ ...entry, savedBytes: next });
      });
      offset = next;
    },
    async finish(artwork, jobId = track.jobId, waveform) {
      if (offset !== size) throw new Error('音声データが途中で途切れました。');
      await commit((tracks, tx, entry) => {
        tracks.put({ ...entry, artwork, jobId, state: 'ready', addedAt: Date.now() });
        if (waveform) tx.objectStore('waveforms').put(waveform, id);
      }, ['tracks', 'waveforms']);
      close();
    },
  };
}

const audioTypes = {
  m4a: 'audio/mp4', mp4: 'audio/mp4', mp3: 'audio/mpeg', aac: 'audio/aac', wav: 'audio/wav',
  flac: 'audio/flac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', aif: 'audio/aiff',
  aiff: 'audio/aiff', caf: 'audio/x-caf', webm: 'audio/webm', m4b: 'audio/mp4',
};

export function localMetadata(file) {
  const extension = file.name.split('.').pop().toLowerCase();
  const type = audioTypes[extension] || (file.type.startsWith('audio/') ? file.type : '');
  if (!type || !file.size) throw new Error(`「${file.name}」は取り込める音楽ファイルではありません。`);
  return { originalName: file.name, title: file.name.replace(/\.[^.]+$/, '') || file.name, artist: '', album: '',
    size: file.size, type, duration: 0, youtubeId: '' };
}

export const errorMessage = (error) => error.name === 'QuotaExceededError' ? '保存領域の空き容量が不足しています。' : error.message;
