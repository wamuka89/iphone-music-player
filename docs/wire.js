// 共通部品のコピー。直接編集せず iphoneステーション/shared/ を直して tools/sync-shared.mjs を実行する。
import './vendor/peerjs.min.js';

export const PART_SIZE = 4 * 1024 * 1024;
export const CHUNK_SIZE = 64 * 1024;
export const COVER_LIMIT = 1024 * 1024;
export const WAVEFORM_LIMIT = 8 * 1024 * 1024;
export const CONNECTION_TIMEOUT = 20_000;
const TRANSFER_TIMEOUT = 45_000;
// 送信バッファの上限。bufferedamountlow（半分まで減ったら通知）で待つ。通知が来ない環境のため BUFFER_POLL ごとにも確認する。
const BUFFER_LIMIT = 4 * 1024 * 1024;
const BUFFER_POLL = 25;
// iPhone が ack で pipeline: 2 以上を名乗ったときだけ、ack 待ちの part をこの数まで先に送る。
export const PIPELINE_DEPTH = 2;
export const MUSIC_LABEL = 'ivm-music-v1';
export const VIDEO_LABEL = 'ivp-video-v2';
const FRAGMENT = 12000;
const MESSAGE_LIMIT = 32 * 1024 * 1024;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createPeer(id) {
  // PeerJS Cloud performs signaling. No ICE relay is configured.
  return new window.Peer(id, { config: { iceServers: [] } });
}

// label は MUSIC_LABEL（音楽プレイヤー）か VIDEO_LABEL（動画プレイヤー）。アプリごとに固定で、変えると旧版と接続できなくなる。
export function connect(peer, id, label) {
  if (label !== MUSIC_LABEL && label !== VIDEO_LABEL) throw new Error('端末間の接続を開始できませんでした。');
  return peer.connect(id, { label, serialization: 'raw', reliable: true });
}

export const compatible = (connection, label = MUSIC_LABEL) => connection.label === label && connection.serialization === 'raw';

// 接続してきた端末がどちらのアプリか。どちらでもなければ undefined。
export function appOf(connection) {
  if (compatible(connection, MUSIC_LABEL)) return 'music';
  if (compatible(connection, VIDEO_LABEL)) return 'video';
}

export function peerError(error) {
  if (error.type === 'peer-unavailable') return 'パソコンが見つかりません（PC転送が起動しているか確認）。';
  if (['network', 'socket-error', 'socket-closed', 'server-error'].includes(error.type)) {
    return '接続サービスにつながりません。インターネット接続を確認してください。';
  }
  if (error.type === 'unavailable-id') return '別のPC転送の画面で待ち受け中です。';
  return error.message || '端末間で接続できません。同じ Wi-Fi に接続しているか確認してください。';
}

export class Wire {
  constructor(connection, { onOpen, onMessage, onBinary, onRaw, onClose }) {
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
        if (onRaw && typeof value === 'string' && value.startsWith('{')) { onRaw(value); return; }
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
      await this.drained(channel);
    }
    channel.send(data);
  }

  // バッファが半分まで減る（bufferedamountlow）か BUFFER_POLL 経つか、接続が閉じるまで待つ。
  drained(channel) {
    return new Promise((resolve) => {
      channel.bufferedAmountLowThreshold = BUFFER_LIMIT / 2;
      const timer = setTimeout(done, BUFFER_POLL);
      function done() {
        clearTimeout(timer);
        channel.removeEventListener?.('bufferedamountlow', done);
        resolve();
      }
      channel.addEventListener?.('bufferedamountlow', done);
    });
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

// iPhone からの返事（ack / pending）を、送った順に待つ列。ack は送った順に返ってくる前提で、先頭の待ちと突き合わせる。
// タイムアウトは「最後に iPhone から何か（ack・pending）を受けてから TRANSFER_TIMEOUT」で判定する（待ちが重なっても誤って切れない）。
export class AckQueue {
  constructor(wire, mismatch = 'iPhone からの保存結果が一致しません。') {
    this.wire = wire;
    this.mismatch = mismatch;
    this.items = [];
    this.rejected = null;
    this.transfer = null;
    this.timer = null;
  }

  // 新しい転送の開始。前の転送の待ちは捨てる。
  begin(signal) {
    this.fail(new Error('転送がやり直されました。'), false);
    this.rejected = null;
    this.transfer = signal;
  }

  rearm() {
    clearTimeout(this.timer);
    this.timer = this.items.length ? setTimeout(() => this.fail(new Error('iPhone から保存の応答がありません。')), TRANSFER_TIMEOUT) : null;
  }

  settle(item, callback, value) {
    const index = this.items.indexOf(item);
    if (index < 0) return;
    this.items.splice(index, 1);
    item.cleanup();
    this.rearm();
    callback(value);
  }

  // 失敗にする。以後の expect も remember=true なら同じ理由で即失敗する。
  fail(error, remember = true) {
    if (remember) this.rejected ??= error;
    for (const item of [...this.items]) this.settle(item, item.reject, error);
  }

  // step の ack を待つ列へ加え、send() で制御メッセージを送る。
  expect(step, send, valid = () => true) {
    if (this.rejected) return Promise.reject(this.rejected);
    const { signal } = this.wire;
    const transfer = this.transfer;
    let sent;
    const promise = new Promise((resolve, reject) => {
      const item = { step, valid, resolve, reject };
      const abort = () => this.settle(item, reject, transfer?.reason || signal.reason);
      item.cleanup = () => {
        signal.removeEventListener('abort', abort);
        transfer?.removeEventListener('abort', abort);
      };
      if (signal.aborted || transfer?.aborted) { reject(transfer?.reason || signal.reason); return; }
      signal.addEventListener('abort', abort, { once: true });
      transfer?.addEventListener('abort', abort, { once: true });
      this.items.push(item);
      if (this.items.length === 1) this.rearm();
      // 制御メッセージを送り終えたことは promise.sent で分かる（次の part のデータは、これを待ってから送る）
      sent = new Promise((done) => done(send()));
      sent.catch((error) => this.settle(item, reject, error));
    });
    promise.sent = sent;
    return promise;
  }

  get waiting() { return this.items.length > 0; }

  // pending / ack を受けたとき。待ちがなければ false。
  receive(message) {
    if (!this.items.length) return false;
    this.rearm();
    const head = this.items[0];
    if (message.step === head.step && message.kind === 'pending') return true;
    if (message.step === head.step && message.kind === 'ack' && head.valid(message)) this.settle(head, head.resolve, message);
    else this.fail(new Error(this.mismatch));
    return true;
  }
}

export class Sender {
  constructor(wire) {
    this.wire = wire;
    this.queue = new AckQueue(wire);
    this.maxInflight = 0; // 試験用: 同時に ack 待ちになった part 数の最大
  }

  get rejected() { return this.queue.rejected; }

  onMessage(message) {
    if (!['ack', 'pending', 'transfer-error'].includes(message.kind)) return false;
    if (message.attempt !== this.attempt) return true;
    if (message.kind === 'transfer-error') this.queue.fail(new Error(String(message.error).slice(0, 300)));
    else this.queue.receive(message);
    return true;
  }

  expect(control, valid) {
    return this.queue.expect(control.kind, () => this.wire.send({ ...control, attempt: this.attempt }), valid);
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

  startTransfer(attempt, signal) {
    this.attempt = attempt;
    this.transferSignal = signal;
    this.queue.begin(signal);
  }

  async sendVideo(job, attempt, readPart, progress, signal) {
    this.startTransfer(attempt, signal);
    const reply = await this.expect({ kind: 'file', jobId: job.id, folderId: job.folderId, metadata: job.metadata });
    const size = job.metadata.size;
    const ahead = pipelineDepth(reply) > 1;
    let next = null; // 先送り時は、次の part の読み出しを今の part の送信と重ねる
    const read = (start) => {
      const end = Math.min(start + PART_SIZE, size);
      const promise = readPart(start, end);
      promise.catch(() => {});
      return { start, promise };
    };
    return this.sendParts(reply, size, async (start, end) => {
      const current = next?.start === start ? next : read(start);
      next = ahead && end < size ? read(end) : null;
      await this.chunks(await current.promise, 0, end - start);
    }, progress);
  }

  async send(job, attempt, audio, cover, waveform, progress, signal) {
    this.startTransfer(attempt, signal);
    if (audio.size !== job.metadata.size || cover?.size > COVER_LIMIT || waveform?.size > WAVEFORM_LIMIT ||
        (waveform?.size || 0) !== (job.metadata.waveform?.bytes || 0)) throw new Error('送信ファイルのサイズが正しくありません。');
    const reply = await this.expect({ kind: 'file', jobId: job.id, metadata: job.metadata, coverSize: cover?.size || 0,
      peakSize: waveform?.size || 0 });
    const sendExtras = async () => {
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
    };
    return this.sendParts(reply, audio.size, (start, end) => this.chunks(audio, start, end), progress, sendExtras);
  }

  async sendParts(reply, size, writePart, progress, sendExtras) {
    if (reply.skipped === true) return { skipped: true };
    if (reply.complete === true && reply.bytes === size) return { skipped: false };
    const offset = reply.bytes;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size || (offset !== size && offset % PART_SIZE)) {
      throw new Error('iPhone の保存済み位置が正しくありません。');
    }
    await sendExtras?.();
    // Speed counts only the main file, so the clock starts after the artwork and waveform.
    const startedAt = performance.now();
    progress(Math.min(99, Math.floor(offset / size * 100)));
    // ack 待ちの part を depth 個まで先に送る。depth 1 なら従来どおり 1 つずつ。
    const depth = pipelineDepth(reply);
    const inflight = [];
    const settle = async () => {
      const { promise, end } = inflight.shift();
      const saved = await promise;
      if (saved.bytes !== end) throw new Error('iPhone の保存済み位置が一致しません。');
      progress(Math.min(99, Math.floor(end / size * 100)));
    };
    for (let start = offset; start < size; start += PART_SIZE) {
      this.transferSignal.throwIfAborted();
      const end = Math.min(start + PART_SIZE, size);
      await writePart(start, end);
      const promise = this.expect({ kind: 'part', bytes: end }, (ack) => ack.bytes === end);
      promise.catch(() => {});
      inflight.push({ promise, end });
      await promise.sent;
      this.maxInflight = Math.max(this.maxInflight, inflight.length);
      while (inflight.length >= depth) await settle();
    }
    while (inflight.length) await settle();
    const saved = await this.expect({ kind: 'finish', bytes: size });
    if (saved.bytes !== size) throw new Error('iPhone の保存結果が一致しません。');
    progress(100);
    // 今回の接続で送った分（再開したときは続きから）の記録
    return { skipped: false, stats: { bytes: size - offset, ms: Math.round(performance.now() - startedAt), pipelined: depth > 1, resumed: offset > 0 } };
  }
}

// iPhone が ack で名乗った「ack 待ちの part を受けられる数」から、実際に使う先送りの数を決める。
export function pipelineDepth(reply) {
  return Number.isSafeInteger(reply?.pipeline) && reply.pipeline >= 2 ? PIPELINE_DEPTH : 1;
}
