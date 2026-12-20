// 共通部品のコピー。直接編集せず iphoneステーション/shared/ を直して tools/sync-shared.mjs を実行する。
import { Wire, createPeer, connect, peerError, CONNECTION_TIMEOUT } from './wire.js';

// iPhone 側（動画・音楽プレイヤー共通）の PC転送への接続・登録（ペアリング）・再接続・依頼。
// 保存の中身（Receiver）と、アプリごとに違う部分は options で渡す。
//   label           接続ラベル（wire.js の MUSIC_LABEL / VIDEO_LABEL）
//   pairPrefix      登録番号用の接続先IDの前置き（番号6桁をつなげる）
//   store           登録情報の保存先: { load(), save(registration), clear(), migrate?(registration), savePending?(p), clearPending?() }
//   createReceiver  (client) => Receiver。Receiver は kinds（受け付けるメッセージ種別）, file, handle(message, wire), append(data, wire), close() を持つ
//   folderReceiver  動画のPCフォルダ受信（任意）: attach(connection), append(data), close()
//   texts           アプリごとの文言: { unauthorized }
//   publishOnStart  作成直後に状態を1度通知するか
// callbacks（Object.assign で this に載せる）: state, queue, log, keepAwake, allowDuplicate など
const OFFLINE = 'パソコンが見つかりません（PC転送が起動しているか確認）';
const REPLACED = 'この端末は別の画面で接続中です';
export const ID_PATTERN = /^ivm-station-[A-Za-z0-9]{22}$/;
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export class StationClient {
  constructor(callbacks, { label, pairPrefix, store, createReceiver, folderReceiver, texts, publishOnStart = false }) {
    Object.assign(this, callbacks);
    this.label = label;
    this.pairPrefix = pairPrefix;
    this.store = store;
    this.texts = texts;
    this.registration = store.load();
    this.needsRegistration = store.migrate ? store.migrate(this.registration) : false;
    this.pending = new Map();
    this.receiver = createReceiver(this);
    this.folderReceiver = folderReceiver;
    this.retryDelay = 2000;
    this.replaced = false;
    document.addEventListener('visibilitychange', () => { if (!document.hidden) this.ensure(true); });
    window.addEventListener('online', () => this.ensure(true));
    window.addEventListener('offline', () => this.stop(OFFLINE));
    if (publishOnStart) this.publish();
  }

  get receiving() { return !!this.receiver.file; }

  publish(message = this.message) {
    this.message = this.replaced ? REPLACED : message;
    this.state({ registered: this.registration, connected: this.ready, pairing: this.pairing, needsRegistration: this.needsRegistration,
      replaced: this.replaced, message: this.message || '' });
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
    this.open(this.pairPrefix + code, true);
  }

  forget() {
    this.registration = null;
    this.rejected = false;
    this.replaced = false;
    this.store.clear();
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
        const connection = connect(peer, id, this.label);
        this.wire = new Wire(connection, {
          onOpen: (wire) => wire.send(pairing ? { kind: 'pair', name: this.deviceName } :
            { kind: 'auth', token: this.registration.token }),
          onMessage: (message, wire) => this.receive(message, wire),
          onBinary: (data) => {
            if (!this.ready) throw new Error('認証が完了していません。');
            this.lastPacket = Date.now();
            if (this.folderTransfer) this.folderReceiver.append(data);
            else this.receiver.append(data, this.wire);
          },
          onRaw: this.folderReceiver ? (data) => {
            if (!this.ready) throw new Error('認証が完了していません。');
            this.lastPacket = Date.now();
            this.folderTransfer = true;
            this.folderReceiver.append(data);
          } : undefined,
          onClose: (error) => { if (this.peer === peer) this.stop(pairing ? '番号の有効期限を確認して入力し直してください。' : OFFLINE, !pairing, error); },
        });
      } catch (error) { this.stop(peerError(error), !pairing); }
    });
    peer.on('error', (error) => {
      if (this.peer !== peer) return;
      if (this.ready && !peer.destroyed) { this.log(peerError(error)); return; }
      const message = pairing && error.type === 'peer-unavailable' ? 'その番号が見つかりません。PC転送の番号を確認してください。' : peerError(error);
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
    this.folderTransfer = false;
    this.pairing = false;
    if (this.provisional) this.store.clearPending?.();
    this.provisional = null;
    wire?.close();
    peer?.destroy();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error || new Error(message || 'パソコンとの接続を閉じました。'));
    }
    this.pending.clear();
    this.cleanup = this.folderReceiver ? Promise.all([this.receiver.close(), this.folderReceiver.close()]) : this.receiver.close();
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
      this.publish('PC転送でこの端末の登録を許可してください。');
      return;
    }
    if (this.pairing && message.kind === 'pair-denied') {
      this.stop('PC転送で登録が拒否されました。');
      return;
    }
    if (this.pairing && message.kind === 'paired') {
      if (!ID_PATTERN.test(message.id) || !TOKEN_PATTERN.test(message.token)) {
        throw new Error('登録情報を確認できませんでした。');
      }
      this.provisional = { id: message.id, token: message.token, name: String(message.name || 'PC転送').slice(0, 80) };
      this.store.savePending?.(this.provisional);
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.stop('パソコンの登録確認を受け取れませんでした。'), CONNECTION_TIMEOUT);
      await wire.send({ kind: 'pair-saved' });
      return;
    }
    if (this.pairing && message.kind === 'pair-committed' && this.provisional) {
      this.store.save(this.provisional);
      this.registration = this.provisional;
      this.needsRegistration = false;
      this.rejected = false;
      this.stop('ペアリングが完了しました。');
      this.log('パソコンを登録しました。');
      this.ensure(true);
      return;
    }
    if (!this.pairing && !this.ready && message.kind === 'unauthorized') {
      this.rejected = true;
      this.stop(this.texts.unauthorized);
      return;
    }
    if (!this.pairing && !this.ready && message.kind === 'authorized') {
      await this.cleanup;
      if (this.wire !== wire) return;
      if (document.hidden) { this.stop(OFFLINE); return; }
      clearTimeout(this.timer);
      this.retryDelay = 2000;
      this.folderReceiver?.attach(wire.connection);
      this.ready = true;
      // Announce the connection only after the station has been told we are ready; requests sent earlier close the link.
      await wire.send({ kind: 'ready' });
      if (this.wire !== wire) return;
      this.publish('パソコンに接続中');
      this.log('PC転送に接続しました。');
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
    if (message.kind === 'file') this.folderTransfer = false;
    if (this.receiver.kinds.includes(message.kind)) this.receiver.handle(message, wire);
  }

  request(action, args = {}, { timeout = 200_000 } = {}) {
    if (!this.ready) return Promise.reject(new Error(OFFLINE));
    const id = crypto.randomUUID();
    const wire = this.wire;
    return new Promise((resolve, reject) => {
      const timer = timeout && setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('パソコンから応答がありません。'));
      }, timeout);
      this.pending.set(id, { timer, resolve, reject });
      wire.send({ kind: 'request', id, action, args }).catch((error) => wire.close(error));
    });
  }
}
