import { PART_SIZE, CHUNK_SIZE, COVER_LIMIT, WAVEFORM_LIMIT, MUSIC_LABEL, PIPELINE_DEPTH } from './wire.js';
import { StationClient } from './station-client.js';
import { beginImport, errorMessage } from './storage.js';

// 音楽プレイヤー固有の部分: 登録情報の保存先、曲・アートワーク・波形の受信と保存、接続ラベル、画面文言。
// 接続・登録・再接続・依頼の共通処理は station-client.js（共通部品のコピー）。
const STATION_KEY = 'ivm:station:' + new URL('.', import.meta.url).pathname;

const store = {
  load() {
    try { return JSON.parse(localStorage.getItem(STATION_KEY)) || null; }
    catch { return null; }
  },
  save(registration) { localStorage.setItem(STATION_KEY, JSON.stringify(registration)); },
  clear() { localStorage.removeItem(STATION_KEY); },
  savePending(provisional) { sessionStorage.setItem(STATION_KEY + ':pending', JSON.stringify(provisional)); },
  clearPending() { sessionStorage.removeItem(STATION_KEY + ':pending'); },
};

function metadata(value) {
  if (!value || !Number.isSafeInteger(value.size) || value.size < 1 ||
      !/^audio\/[\w.+-]+$/i.test(value.type) || typeof value.originalName !== 'string' || !value.originalName) {
    throw new Error('曲の形式またはサイズが正しくありません。');
  }
  const fields = {};
  for (const key of ['title', 'artist', 'album', 'originalName', 'youtubeId']) {
    fields[key] = typeof value[key] === 'string' ? value[key].slice(0, 1024) : '';
  }
  return { ...fields, type: value.type, size: value.size, duration: Number.isFinite(value.duration) && value.duration > 0 ? value.duration : 0 };
}

class Receiver {
  kinds = ['file', 'cover', 'waveform', 'part', 'finish', 'transfer-reset'];

  constructor(client) {
    this.client = client;
    this.task = Promise.resolve();
  }

  append(data, wire) {
    const file = this.file;
    if (!file || file.controller.signal.aborted) return;
    const limit = file.coverSize || file.peakSize || Math.min(PART_SIZE, file.info.size - file.received);
    if (!file.writer || !data.byteLength || data.byteLength > CHUNK_SIZE || file.bytes + data.byteLength > limit) {
      this.fail(file, wire, new Error('受信したデータのサイズが正しくありません。'));
      return;
    }
    file.chunks.push(data);
    file.bytes += data.byteLength;
    if (!file.coverSize && !file.peakSize) this.progress(file, Math.min(99, Math.floor((file.received + file.bytes) / file.info.size * 100)));
  }

  progress(file, percent) {
    this.client.transfer({ id: file.id, percent });
  }

  handle(message, wire) {
    if (message.kind === 'transfer-reset') {
      const file = this.file;
      if (file?.attempt === message.attempt) {
        this.clear(file);
        this.task = this.task.then(() => file.writer?.close());
      }
      return;
    }
    // part は届いた時点で受信用バッファから取り分ける（保存中に次の part のデータが届いても失われない）。保存は順番どおり 1 つずつ。
    const taken = message.kind === 'part' ? this.take(message) : undefined;
    this.task = this.task.then(async () => {
      if (wire.signal.aborted) return;
      try { await this.store(message, wire, taken); }
      catch (error) {
        const file = this.file;
        if (file?.attempt === message.attempt) this.fail(file, wire, error);
        else if (!file && !wire.signal.aborted && message.kind === 'file') {
          await wire.send({ kind: 'transfer-error', attempt: message.attempt, error: errorMessage(error) }).catch(() => {});
        }
      }
    });
  }

  take(message) {
    const file = this.file;
    if (!file?.writer || file.attempt !== message.attempt || file.controller.signal.aborted) return null;
    if (file.coverSize || file.peakSize || !file.bytes || message.bytes !== file.received + file.bytes ||
        file.queued >= PIPELINE_DEPTH) return { invalid: true };
    const part = { file, bytes: file.bytes, blob: new Blob(file.chunks, { type: file.info.type }) };
    file.received += file.bytes;
    file.queued++;
    file.bytes = 0;
    file.chunks = [];
    return part;
  }

  clear(file) {
    file.controller.abort();
    if (this.file !== file) return;
    this.file = null;
    this.client.keepAwake(false);
    this.progress(file, null);
  }

  fail(file, wire, error) {
    const text = errorMessage(error);
    this.clear(file);
    this.client.log(text);
    void wire.send({ kind: 'transfer-error', attempt: file.attempt, error: text }).catch(() => {});
    this.task = this.task.then(() => {
      file.writer?.close();
      void this.client.libraryChanged();
    });
  }

  async store(message, wire, taken) {
    const ack = (payload = {}) => wire.send({ kind: 'ack', step: message.kind, attempt: message.attempt, ...payload });
    if (message.kind === 'file' && !this.file) {
      if (!/^[0-9a-f]{24}$/.test(message.jobId) || !Number.isSafeInteger(message.coverSize) ||
          message.coverSize < 0 || message.coverSize > COVER_LIMIT || !/^[\da-f-]{36}$/.test(message.attempt) ||
          !Number.isSafeInteger(message.peakSize) || message.peakSize < 0 || message.peakSize > WAVEFORM_LIMIT) {
        throw new Error('曲の受信情報が正しくありません。');
      }
      const info = metadata(message.metadata);
      const peakDuration = Number(message.metadata.waveform?.duration);
      if (message.peakSize && (!Number.isFinite(peakDuration) || peakDuration <= 0)) throw new Error('波形の情報が正しくありません。');
      const file = this.file = { id: message.jobId, attempt: message.attempt, info, coverSize: message.coverSize,
        peakSize: message.peakSize, peakDuration, controller: new AbortController(), chunks: [], bytes: 0, received: 0, queued: 0 };
      const signal = file.controller.signal;
      const pending = () => wire.send({ kind: 'pending', step: 'file', attempt: file.attempt }).catch(() => {});
      const timer = setInterval(pending, 8000);
      let writer;
      try {
        writer = await beginImport(info, {
          jobId: file.id, signal, allowDuplicate: this.client.allowDuplicate,
        });
      } finally { clearInterval(timer); }
      file.writer = writer;
      if (signal.aborted || wire.signal.aborted) { writer.close?.(); return; }
      if (writer.complete || writer.skipped) {
        this.file = null;
        this.progress(file, 100);
        return ack({ bytes: info.size, complete: !!writer.complete, skipped: !!writer.skipped });
      }
      file.savedBytes = file.received = writer.offset;
      this.client.keepAwake(true);
      this.progress(file, Math.min(99, Math.floor(writer.offset / info.size * 100)));
      return ack({ bytes: writer.offset, pipeline: PIPELINE_DEPTH });
    }
    const file = this.file;
    if (!file?.writer || file.attempt !== message.attempt || file.controller.signal.aborted) return;
    if (message.kind === 'cover' && file.coverSize && message.bytes === file.coverSize && file.bytes === file.coverSize) {
      file.artwork = new Blob(file.chunks, { type: 'image/jpeg' });
      file.chunks = [];
      file.bytes = 0;
      file.coverSize = 0;
      return ack({ bytes: message.bytes });
    }
    if (message.kind === 'waveform' && !file.coverSize && file.peakSize && message.bytes === file.peakSize && file.bytes === file.peakSize) {
      const data = await new Blob(file.chunks).arrayBuffer();
      file.waveform = { peaks: new Uint8Array(data), duration: file.peakDuration };
      file.chunks = [];
      file.bytes = file.peakSize = 0;
      return ack({ bytes: message.bytes });
    }
    if (message.kind === 'part') {
      if (taken?.invalid) throw new Error('受信した音声データが正しくありません。');
      if (!taken || taken.file !== file) return;
      await file.writer.addPart(taken.blob);
      if (file.controller.signal.aborted) return;
      file.savedBytes += taken.bytes;
      file.queued--;
      return ack({ bytes: file.savedBytes });
    }
    if (message.kind === 'finish' && !file.coverSize && !file.peakSize && !file.bytes && !file.queued && file.savedBytes === file.info.size &&
        message.bytes === file.savedBytes) {
      await file.writer.finish(file.artwork, file.id, file.waveform);
      void this.client.libraryChanged();
      if (file.controller.signal.aborted) return;
      this.file = null;
      this.progress(file, 100);
      this.client.keepAwake(false);
      return ack({ bytes: file.savedBytes });
    }
    throw new Error('受信した音声データが正しくありません。');
  }

  async close() {
    const file = this.file;
    if (file) this.clear(file);
    await this.task;
    if (!file) return;
    file.writer?.close();
    void this.client.libraryChanged();
  }
}

export function createStationClient(callbacks) {
  return new StationClient(callbacks, {
    label: MUSIC_LABEL,
    pairPrefix: 'ivm-pair-',
    store,
    createReceiver: (client) => new Receiver(client),
    texts: { unauthorized: 'パソコンの登録が解除されました。設定から解除し、番号で登録し直してください。' },
    publishOnStart: true,
  });
}
