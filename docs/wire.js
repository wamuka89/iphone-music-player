import './vendor/peerjs.min.js';

export const PART_SIZE = 4 * 1024 * 1024;
export const CHUNK_SIZE = 64 * 1024;
export const COVER_LIMIT = 1024 * 1024;
export const WAVEFORM_LIMIT = 8 * 1024 * 1024;
export const CONNECTION_TIMEOUT = 20_000;
const TRANSFER_TIMEOUT = 45_000;
const BUFFER_LIMIT = 1024 * 1024;
const LABEL = 'ivm-music-v1';
const FRAGMENT = 12000;
const MESSAGE_LIMIT = 32 * 1024 * 1024;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createPeer(id) {
  // PeerJS Cloud performs signaling. No ICE relay is configured.
  return new window.Peer(id, { config: { iceServers: [] } });
}

export function connect(peer, id) {
  return peer.connect(id, { label: LABEL, serialization: 'raw', reliable: true });
}

export const compatible = (connection) => connection.label === LABEL && connection.serialization === 'raw';

export function peerError(error) {
  if (error.type === 'peer-unavailable') return 'パソコンが見つかりません（ステーションが起動しているか確認）。';
  if (['network', 'socket-error', 'socket-closed', 'server-error'].includes(error.type)) {
    return '接続サービスにつながりません。インターネット接続を確認してください。';
  }
  if (error.type === 'unavailable-id') return '別のステーション画面で待ち受け中です。';
  return error.message || '端末間で接続できません。同じ Wi-Fi に接続しているか確認してください。';
}

export class Wire {
  constructor(connection, { onOpen, onMessage, onBinary, onClose }) {
    this.connection = connection;
    this.controller = new AbortController();
    this.signal = this.controller.signal;
    this.controls = Promise.resolve();
    this.fragments = [];
    this.fragmentLength = 0;
    this.onClose = onClose;
    if (!connection) throw new Error('端末間の接続を開始できませんでした。');
    this.timer = setTimeout(() => this.close(new Error('端末間で接続できません。同じ Wi-Fi に接続しているか確認してください。')), CONNECTION_TIMEOUT);
    connection.on('open', () => {
      if (this.signal.aborted) return;
      clearTimeout(this.timer);
      Promise.resolve().then(() => onOpen?.(this)).catch((error) => this.close(error));
    });
    connection.on('data', (value) => {
      if (this.signal.aborted) return;
      try {
        if (value instanceof ArrayBuffer) {
          if (!onBinary) throw new Error('予期しないファイルデータを受信しました。');
          onBinary(value);
          return;
        }
        if (typeof value !== 'string' || !['+', '='].includes(value[0])) throw new Error('受信したメッセージが正しくありません。');
        this.fragmentLength += value.length - 1;
        if (this.fragmentLength > MESSAGE_LIMIT) throw new Error('受信したメッセージが大きすぎます。');
        this.fragments.push(value.slice(1));
        if (value[0] === '+') return;
        const message = JSON.parse(this.fragments.join(''));
        this.fragments = [];
        this.fragmentLength = 0;
        if (typeof message?.kind !== 'string') throw new Error('受信したメッセージが正しくありません。');
        Promise.resolve(onMessage(message, this)).catch((error) => this.close(error));
      } catch (error) { this.close(error); }
    });
    connection.on('close', () => this.close(new Error('端末との接続が切れました。')));
    connection.on('error', (error) => this.close(error));
  }

  close(error = new Error('端末との接続を閉じました。')) {
    if (this.signal.aborted) return;
    clearTimeout(this.timer);
    this.controller.abort(error);
    this.connection.close();
    this.onClose?.(error, this);
  }

  async write(data) {
    const bytes = typeof data === 'string' ? data.length * 4 : data.byteLength;
    const channel = this.connection.dataChannel;
    const start = performance.now();
    for (;;) {
      this.signal.throwIfAborted();
      if (channel?.readyState !== 'open') throw new Error('端末との接続が切れました。');
      if (channel.bufferedAmount + bytes <= BUFFER_LIMIT) break;
      if (performance.now() - start > TRANSFER_TIMEOUT) throw new Error('データを送信できませんでした。');
      await sleep(15);
    }
    channel.send(data);
  }

  send(message) {
    const json = JSON.stringify(message);
    const max = this.connection.peerConnection?.sctp?.maxMessageSize;
    const size = max > 0 ? Math.min(FRAGMENT, Math.floor((max - 8) / 4)) : FRAGMENT;
    const task = this.controls.then(async () => {
      if (size < 2 || json.length > MESSAGE_LIMIT) throw new Error('メッセージを送信できません。');
      for (let start = 0; start < json.length;) {
        let end = Math.min(start + size, json.length);
        const last = json.charCodeAt(end - 1);
        if (end < json.length && last >= 0xd800 && last <= 0xdbff) end--;
        await this.write((end < json.length ? '+' : '=') + json.slice(start, end));
        start = end;
      }
    });
    this.controls = task.catch(() => {});
    return task;
  }
}

export class Sender {
  constructor(wire) { this.wire = wire; }

  onMessage(message) {
    if (!['ack', 'pending', 'transfer-error'].includes(message.kind)) return false;
    if (message.attempt !== this.attempt) return true;
    if (message.kind === 'transfer-error') this.rejected = new Error(String(message.error).slice(0, 300));
    this.pending?.(message);
    return true;
  }

  expect(control) {
    if (this.rejected) return Promise.reject(this.rejected);
    return new Promise((resolve, reject) => {
      const { signal } = this.wire;
      const transfer = this.transferSignal;
      let timer;
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        transfer?.removeEventListener('abort', abort);
        this.pending = null;
        callback(value);
      };
      const abort = () => finish(reject, transfer?.reason || signal.reason);
      const wait = () => {
        clearTimeout(timer);
        timer = setTimeout(() => finish(reject, new Error('iPhone から保存の応答がありません。')), TRANSFER_TIMEOUT);
      };
      if (signal.aborted || transfer?.aborted) { abort(); return; }
      signal.addEventListener('abort', abort, { once: true });
      transfer?.addEventListener('abort', abort, { once: true });
      this.pending = (message) => {
        if (message.kind === 'transfer-error') finish(reject, new Error(String(message.error).slice(0, 300)));
        else if (message.step === control.kind && message.kind === 'pending') wait();
        else if (message.step === control.kind && message.kind === 'ack') finish(resolve, message);
        else finish(reject, new Error('iPhone からの保存結果が一致しません。'));
      };
      wait();
      this.wire.send({ ...control, attempt: this.attempt }).catch((error) => finish(reject, error));
    });
  }

  async chunks(blob, start, end) {
    const max = this.wire.connection.peerConnection?.sctp?.maxMessageSize;
    const chunkSize = max > 0 ? Math.min(CHUNK_SIZE, max) : CHUNK_SIZE;
    while (start < end) {
      this.transferSignal?.throwIfAborted();
      if (this.rejected) throw this.rejected;
      const next = Math.min(start + chunkSize, end);
      await this.wire.write(await blob.slice(start, next).arrayBuffer());
      start = next;
    }
  }

  async send(job, attempt, audio, cover, waveform, progress, signal) {
    this.attempt = attempt;
    this.rejected = null;
    this.transferSignal = signal;
    if (audio.size !== job.metadata.size || cover?.size > COVER_LIMIT || waveform?.size > WAVEFORM_LIMIT ||
        (waveform?.size || 0) !== (job.metadata.waveform?.bytes || 0)) throw new Error('送信ファイルのサイズが正しくありません。');
    const reply = await this.expect({ kind: 'file', jobId: job.id, metadata: job.metadata, coverSize: cover?.size || 0,
      peakSize: waveform?.size || 0 });
    if (reply.skipped === true) return { skipped: true };
    if (reply.complete === true && reply.bytes === audio.size) return { skipped: false };
    const offset = reply.bytes;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > audio.size || (offset !== audio.size && offset % PART_SIZE)) {
      throw new Error('iPhone の保存済み位置が正しくありません。');
    }
    if (cover?.size) {
      await this.chunks(cover, 0, cover.size);
      const saved = await this.expect({ kind: 'cover', bytes: cover.size });
      if (saved.bytes !== cover.size) throw new Error('アートワークの受信結果が一致しません。');
    }
    if (waveform?.size) {
      await this.chunks(waveform, 0, waveform.size);
      const saved = await this.expect({ kind: 'waveform', bytes: waveform.size });
      if (saved.bytes !== waveform.size) throw new Error('波形の受信結果が一致しません。');
    }
    progress(Math.min(99, Math.floor(offset / audio.size * 100)));
    for (let start = offset; start < audio.size; start += PART_SIZE) {
      const end = Math.min(start + PART_SIZE, audio.size);
      await this.chunks(audio, start, end);
      const saved = await this.expect({ kind: 'part', bytes: end });
      if (saved.bytes !== end) throw new Error('iPhone の保存済み位置が一致しません。');
      progress(Math.min(99, Math.floor(end / audio.size * 100)));
    }
    const saved = await this.expect({ kind: 'finish', bytes: audio.size });
    if (saved.bytes !== audio.size) throw new Error('iPhone の保存結果が一致しません。');
    progress(100);
    return { skipped: false };
  }
}
