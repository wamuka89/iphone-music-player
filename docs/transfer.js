import { Wire, createPeer, connect, peerError, PART_SIZE, CHUNK_SIZE, COVER_LIMIT, WAVEFORM_LIMIT, CONNECTION_TIMEOUT } from './wire.js';
import { beginImport, errorMessage } from './storage.js';

const OFFLINE = 'パソコンが見つかりません（ステーションが起動しているか確認）';
const REPLACED = 'この端末は別の画面で接続中です';
const STATION_KEY = 'ivm:station:' + new URL('.', import.meta.url).pathname;

function registration() {
  try { return JSON.parse(localStorage.getItem(STATION_KEY)) || null; }
  catch { return null; }
}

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
  constructor(client) {
    this.client = client;
    this.task = Promise.resolve();
  }

  append(data, wire) {
    const file = this.file;
    if (!file || file.controller.signal.aborted) return;
    const limit = file.coverSize || file.peakSize || Math.min(PART_SIZE, file.info.size - file.savedBytes);
    if (!file.writer || !data.byteLength || data.byteLength > CHUNK_SIZE || file.bytes + data.byteLength > limit) {
      this.fail(file, wire, new Error('受信したデータのサイズが正しくありません。'));
      return;
    }
    file.chunks.push(data);
    file.bytes += data.byteLength;
    if (!file.coverSize && !file.peakSize) this.progress(file, Math.min(99, Math.floor((file.savedBytes + file.bytes) / file.info.size * 100)));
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
    this.task = this.task.then(async () => {
      if (wire.signal.aborted) return;
      try { await this.store(message, wire); }
      catch (error) {
        const file = this.file;
        if (file?.attempt === message.attempt) this.fail(file, wire, error);
        else if (!file && !wire.signal.aborted && message.kind === 'file') {
          await wire.send({ kind: 'transfer-error', attempt: message.attempt, error: errorMessage(error) }).catch(() => {});
        }
      }
    });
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

  async store(message, wire) {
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
        peakSize: message.peakSize, peakDuration, controller: new AbortController(), chunks: [], bytes: 0 };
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
      file.savedBytes = writer.offset;
      this.client.keepAwake(true);
      this.progress(file, Math.min(99, Math.floor(writer.offset / info.size * 100)));
      return ack({ bytes: writer.offset });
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
    if (message.kind === 'part' && !file.coverSize && !file.peakSize && file.bytes && message.bytes === file.savedBytes + file.bytes) {
      const part = new Blob(file.chunks, { type: file.info.type });
      await file.writer.addPart(part);
      file.savedBytes += file.bytes;
      file.bytes = 0;
      file.chunks = [];
      if (!file.controller.signal.aborted) return ack({ bytes: file.savedBytes });
      return;
    }
    if (message.kind === 'finish' && !file.coverSize && !file.peakSize && !file.bytes && file.savedBytes === file.info.size &&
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

export class StationClient {
  constructor(callbacks) {
    Object.assign(this, callbacks);
    this.registration = registration();
    this.pending = new Map();
    this.receiver = new Receiver(this);
    this.retryDelay = 2000;
    this.replaced = false;
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.ensure(true); });
    window.addEventListener('online', () => this.ensure(true));
    window.addEventListener('offline', () => this.stop(OFFLINE));
    this.publish();
  }

  get receiving() { return !!this.receiver.file; }

  publish(message = this.message) {
    this.message = this.replaced ? REPLACED : message;
    this.state({ registered: this.registration, connected: this.ready, replaced: this.replaced, message: this.message || '' });
  }

  ensure(force = false) {
    if (!this.registration || this.pairing || this.rejected || this.replaced || document.hidden || !navigator.onLine) return;
    if (force && this.ready && Date.now() - this.lastPacket > 16_000) {
      this.stop(OFFLINE);
      this.open(this.registration.id, false);
    } else if (!this.peer && (!this.retryTimer || force)) {
      this.open(this.registration.id, false);
    }
  }

  reconnectHere() {
    if (!this.replaced) return;
    this.replaced = false;
    this.retryDelay = 2000;
    if (navigator.onLine) this.ensure(true);
    else this.publish(OFFLINE);
  }

  pair(code, name) {
    if (!/^\d{6}$/.test(code)) return;
    this.stop();
    this.deviceName = name || 'iPhone';
    this.open('ivm-pair-' + code, true);
  }

  forget() {
    this.registration = null;
    this.rejected = false;
    this.replaced = false;
    localStorage.removeItem(STATION_KEY);
    this.stop();
    this.queue([], '');
  }

  open(id, pairing) {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.pairing = pairing;
    this.publish(pairing ? '番号でパソコンを探しています…' : 'パソコンに接続中…');
    let peer;
    try { peer = createPeer(); } catch (error) { this.stop(peerError(error), !pairing); return; }
    this.peer = peer;
    this.timer = setTimeout(() => this.stop(OFFLINE, !pairing), CONNECTION_TIMEOUT);
    peer.on('open', () => {
      if (this.peer !== peer) return;
      try {
        const connection = connect(peer, id);
        this.wire = new Wire(connection, {
          onOpen: (wire) => wire.send(pairing ? { kind: 'pair', name: this.deviceName } :
            { kind: 'auth', token: this.registration.token }),
          onMessage: (message, wire) => this.receive(message, wire),
          onBinary: (data) => { if (!this.ready) throw new Error('認証が完了していません。'); this.receiver.append(data, this.wire); },
          onClose: (error) => { if (this.peer === peer) this.stop(pairing ? '番号の有効期限を確認して入力し直してください。' : OFFLINE, !pairing, error); },
        });
      } catch (error) { this.stop(peerError(error), !pairing); }
    });
    peer.on('error', (error) => {
      if (this.peer !== peer) return;
      if (this.ready && !peer.destroyed) { this.log(peerError(error)); return; }
      const message = pairing && error.type === 'peer-unavailable' ? 'その番号が見つかりません。ステーションの番号を確認してください。' : peerError(error);
      this.stop(message, !pairing);
    });
    peer.on('disconnected', () => {
      if (this.peer === peer && !this.ready) this.stop(OFFLINE, !pairing);
    });
  }

  stop(message = '', retry = false, error) {
    clearTimeout(this.timer);
    clearTimeout(this.retryTimer);
    clearInterval(this.heartbeat);
    this.retryTimer = null;
    const peer = this.peer;
    const wire = this.wire;
    this.peer = this.wire = null;
    this.ready = false;
    this.pairing = false;
    if (this.provisional) sessionStorage.removeItem(STATION_KEY + ':pending');
    this.provisional = null;
    wire?.close();
    peer?.destroy();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error || new Error(message || 'パソコンとの接続を閉じました。'));
    }
    this.pending.clear();
    this.cleanup = this.receiver.close();
    this.publish(message);
    if (error) this.log(error.message);
    if (retry && this.registration && !this.replaced && !document.hidden && navigator.onLine) {
      this.retryTimer = setTimeout(() => { this.retryTimer = null; this.ensure(); }, this.retryDelay);
      this.retryDelay = Math.min(this.retryDelay * 2, 16_000);
    }
  }

  async receive(message, wire) {
    this.lastPacket = Date.now();
    if (this.pairing && message.kind === 'pair-waiting') {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.stop('登録番号の有効期限が切れました。'), Math.min(300_000, Math.max(1000, Number(message.remaining) || 0)));
      this.publish('ステーションでこの端末の登録を許可してください。');
      return;
    }
    if (this.pairing && message.kind === 'pair-denied') {
      this.stop('ステーションで登録が拒否されました。');
      return;
    }
    if (this.pairing && message.kind === 'paired') {
      if (!/^ivm-station-[A-Za-z0-9]{22}$/.test(message.id) || !/^[A-Za-z0-9_-]{43}$/.test(message.token)) {
        throw new Error('登録情報を確認できませんでした。');
      }
      this.provisional = { id: message.id, token: message.token, name: String(message.name || 'iPhoneステーション').slice(0, 80) };
      sessionStorage.setItem(STATION_KEY + ':pending', JSON.stringify(this.provisional));
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.stop('パソコンの登録確認を受け取れませんでした。'), CONNECTION_TIMEOUT);
      await wire.send({ kind: 'pair-saved' });
      return;
    }
    if (this.pairing && message.kind === 'pair-committed' && this.provisional) {
      this.registration = this.provisional;
      localStorage.setItem(STATION_KEY, JSON.stringify(this.registration));
      this.rejected = false;
      this.stop('ペアリングが完了しました。');
      this.log('パソコンを登録しました。');
      this.ensure(true);
      return;
    }
    if (!this.ready && message.kind === 'unauthorized') {
      this.rejected = true;
      this.stop('パソコンの登録が解除されました。設定から解除し、番号で登録し直してください。');
      return;
    }
    if (!this.ready && message.kind === 'authorized') {
      await this.cleanup;
      if (this.wire !== wire) return;
      if (document.hidden) { this.stop(OFFLINE); return; }
      clearTimeout(this.timer);
      this.retryDelay = 2000;
      this.ready = true;
      // Announce the connection only after the station has been told we are ready; requests sent earlier close the link.
      await wire.send({ kind: 'ready' });
      if (this.wire !== wire) return;
      this.publish('パソコンに接続中');
      this.log('iPhoneステーションに接続しました。');
      this.heartbeat = setInterval(() => {
        if (Date.now() - this.lastPacket > 16_000) { this.stop(OFFLINE, true); return; }
        wire.send({ kind: 'ping' }).catch((error) => wire.close(error));
      }, 5000);
      return;
    }
    if (!this.ready) throw new Error('認証が完了していません。');
    if (message.kind === 'replaced') {
      this.replaced = true;
      this.stop(REPLACED);
      return;
    }
    if (message.kind === 'status') { this.queue(message.jobs, message.gap); return; }
    if (message.kind === 'pong') return;
    if (message.kind === 'revoked') {
      this.rejected = true;
      this.stop('パソコンの登録が解除されました。設定から解除し、番号で登録し直してください。');
      return;
    }
    if (message.kind === 'response') {
      const request = this.pending.get(message.id);
      if (!request) return;
      clearTimeout(request.timer);
      this.pending.delete(message.id);
      if (message.error) request.reject(new Error(message.error));
      else request.resolve(message.result);
      return;
    }
    if (['file', 'cover', 'waveform', 'part', 'finish', 'transfer-reset'].includes(message.kind)) this.receiver.handle(message, wire);
  }

  request(action, args = {}) {
    if (!this.ready) return Promise.reject(new Error(OFFLINE));
    const id = crypto.randomUUID();
    const wire = this.wire;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('パソコンから応答がありません。'));
      }, 200_000);
      this.pending.set(id, { timer, resolve, reject });
      wire.send({ kind: 'request', id, action, args }).catch((error) => wire.close(error));
    });
  }
}
