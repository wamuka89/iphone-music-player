import { loadArtwork, loadTrack, readValue, saveValue, updateTrack } from './storage.js';
import { clamp, emptyCut, timeline, editedTime, sourceTime, playableTime } from './cuts.js';

const queueEntry = (trackId, order) => ({ key: crypto.randomUUID(), trackId, order });
const JUMP_TOLERANCE = 0.3;

function silentAudio() {
  const samples = 800;
  const wave = new Uint8Array(44 + samples).fill(128, 44);
  const view = new DataView(wave.buffer);
  for (const [offset, label] of [[0, 'RIFF'], [8, 'WAVEfmt '], [36, 'data']]) {
    wave.set(new TextEncoder().encode(label), offset);
  }
  for (const [offset, value] of [[4, 36 + samples], [16, 16], [24, 8000], [28, 8000], [40, samples]]) {
    view.setUint32(offset, value, true);
  }
  for (const [offset, value] of [[20, 1], [22, 1], [32, 1], [34, 8]]) view.setUint16(offset, value, true);
  return 'data:audio/wav;base64,' + btoa(String.fromCharCode(...wave));
}

function shuffled(items, previousTrackId) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  if (previousTrackId === undefined || copy.length < 2) return copy;
  if (copy[0].trackId === previousTrackId) {
    const eligible = copy.filter((entry) => entry.trackId !== previousTrackId);
    if (eligible.length) {
      const index = copy.indexOf(eligible[Math.floor(Math.random() * eligible.length)]);
      [copy[0], copy[index]] = [copy[index], copy[0]];
    }
  }
  // A legal shuffle can still reproduce the old order. Change the tail when
  // it contains different tracks, while keeping the permitted first track.
  if (copy.length > 2 && copy.every((entry, index) => entry.trackId === items[index].trackId)) {
    const index = copy.findIndex((entry, index) => index > 1 && entry.trackId !== copy[1].trackId);
    if (index !== -1) [copy[1], copy[index]] = [copy[index], copy[1]];
  }
  return copy;
}

export class Player {
  constructor(audio, { getTrack, state, time, error, durationChanged }) {
    Object.assign(this, { audio, getTrack, state, time, error, durationChanged });
    this.entries = [];
    this.index = -1;
    this.order = 0;
    this.repeat = 'off';
    this.shuffle = false;
    this.position = 0;
    this.version = 0;
    this.cache = new Map();
    this.retiredUrls = new Set();
    this.savedAt = 0;
    this.lastMediaTime = -1;
    audio.addEventListener('timeupdate', () => this.tick());
    audio.addEventListener('seeking', () => this.emitTime());
    audio.addEventListener('ended', () => { if (this.loaded) this.advance(); });
    audio.addEventListener('playing', () => {
      if (this.loaded && this.audio.currentSrc === this.url && this.audio.readyState >= 3) this.releaseRetiredUrls();
      this.syncSession();
      this.state();
      this.frame();
    });
    audio.addEventListener('pause', () => { this.syncSession(); this.state(); this.save(true); });
    audio.addEventListener('error', () => {
      if (!this.url || this.loading) return;
      this.loaded = false;
      this.error(new Error('この音声ファイルを再生できません。'));
    });
    audio.addEventListener('durationchange', () => {
      const track = this.preview?.track || this.current;
      if (this.loaded && track && this.sourceId === track.id) this.measure(track);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.save(true);
      else this.frame();
    });
    window.addEventListener('pagehide', () => this.save(true));
    this.registerSession();
  }

  get current() { return this.getTrack(this.entries[this.index]?.trackId); }
  get playing() { return !!this.loaded && !this.audio.paused && !this.audio.ended; }

  async restore() {
    const saved = await readValue('state', 'player');
    if (!saved) return;
    this.entries = saved.entries.filter((entry) => this.getTrack(entry.trackId));
    this.order = Math.max(0, ...this.entries.map((entry) => entry.order)) + 1;
    this.index = this.entries.findIndex((entry) => entry.key === saved.current);
    if (this.index < 0 && this.entries.length) this.index = 0;
    this.repeat = saved.repeat || 'off';
    this.shuffle = !!saved.shuffle;
    if (this.current) await this.load(false, this.entries[this.index].key === saved.current ? saved.position : 0);
    else this.state();
  }

  save(force = false) {
    if (this.preview || this.loading || (!force && Date.now() - this.savedAt < 1000)) return;
    this.savedAt = Date.now();
    void saveValue('state', 'player', {
      entries: this.entries, current: this.entries[this.index]?.key, position: this.position, repeat: this.repeat, shuffle: this.shuffle,
    }).catch(this.error);
  }

  queue(ids, selected = 0, shuffle = false, repeat = this.repeat) {
    this.preview = null;
    this.entries = ids.map((id, index) => queueEntry(id, index));
    this.order = this.entries.length;
    this.shuffle = shuffle;
    this.repeat = repeat;
    if (shuffle) this.entries = shuffled(this.entries);
    this.index = shuffle ? 0 : selected;
    return this.load(true, 0, true);
  }

  sample(id) {
    if (!this.cache.has(id)) {
      const entry = loadTrack(id).then((result) => result.blob).catch((error) => {
        this.cache.delete(id);
        throw error;
      });
      this.cache.set(id, entry);
    }
    return this.cache.get(id);
  }

  warm() {
    const id = this.current?.id;
    const next = (this.entries[this.index + 1] || (this.repeat === 'all' ? this.entries[0] : null))?.trackId;
    for (const key of this.cache.keys()) if (key !== id && key !== next) this.cache.delete(key);
    if (next) void this.sample(next).catch(() => {});
  }

  clearSource() {
    this.metadataWait?.abort();
    this.loaded = false;
    this.audio.pause();
    this.audio.loop = false;
    this.audio.removeAttribute('src');
    this.audio.load();
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = null;
    this.sourceId = null;
    this.releaseRetiredUrls();
  }

  releaseRetiredUrls() {
    for (const url of this.retiredUrls) URL.revokeObjectURL(url);
    this.retiredUrls.clear();
  }

  prime() {
    if (!this.audio.paused) return;
    this.silence ||= silentAudio();
    this.audio.loop = true;
    this.audio.src = this.silence;
    void this.audio.play()?.catch(() => {});
  }

  async load(autoplay, position = 0, gesture = false, rawPosition = null) {
    const sequence = ++this.version;
    const track = this.preview?.track || this.current;
    const reuse = track && this.sourceId === track.id && this.loaded;
    // Safari grants playback to the element during the tap, before entering IndexedDB.
    if (autoplay && gesture && !reuse) this.prime();
    this.metadataWait?.abort();
    this.loading = true;
    this.pendingSeek = Number(position) || 0;
    this.pendingRawSeek = rawPosition;
    this.position = Number(position) || 0;
    this.duration = track?.duration || 0;
    this.mapping = timeline(this.preview ? this.preview.cut : track?.cut, this.duration);
    this.lastMediaTime = -1;
    this.lastJump = null;
    if (!reuse) this.loaded = false;
    this.state();
    this.emitTime();
    try {
      if (!track) { this.clearSource(); return; }
      if (!autoplay && !reuse) {
        if (this.audio.hasAttribute('src')) this.clearSource();
        return;
      }
      if (!reuse) {
        const blob = await this.sample(track.id);
        if (sequence !== this.version) return;
        if (this.url) this.retiredUrls.add(this.url);
        this.url = URL.createObjectURL(blob);
        this.sourceId = track.id;
        const signal = new AbortController();
        this.metadataWait = signal;
        const ready = new Promise((resolve, reject) => {
          const options = { signal: signal.signal, once: true };
          this.audio.addEventListener('loadedmetadata', resolve, options);
          this.audio.addEventListener('error', () => reject(new Error('この音声ファイルの情報を読み込めません。')), options);
          signal.signal.addEventListener('abort', resolve, { once: true });
        });
        this.audio.loop = false;
        this.audio.src = this.url;
        const playback = this.audio.play();
        playback?.catch(() => {});
        try { await Promise.race([ready, playback ? playback.then(() => ready) : ready]); }
        finally { signal.abort(); }
        if (sequence !== this.version) return;
        this.loaded = true;
        this.measure(track);
        this.applyPendingSeek();
        if (playback) {
          await playback;
          if (sequence === this.version && this.audio.currentSrc === this.url) this.releaseRetiredUrls();
        }
      } else {
        const playback = autoplay ? this.audio.play() : null;
        this.measure(track);
        this.applyPendingSeek();
        if (playback) await playback;
        else this.audio.pause();
      }
    } catch (error) {
      if (sequence === this.version) {
        if (this.audio.src === this.silence) this.clearSource();
        if (error.name !== 'AbortError') this.error(error);
      }
    } finally {
      if (sequence === this.version) {
        if (this.loaded && (this.pendingSeek != null || this.pendingRawSeek != null)) this.applyPendingSeek();
        this.loading = false;
        this.advancing = false;
        this.syncSession();
        this.state();
        this.emitTime(true);
        this.save(true);
        this.warm();
        this.frame();
      }
    }
  }

  measure(track) {
    const duration = this.actualDuration(track.id);
    this.duration = duration || track.duration;
    this.mapping = timeline(this.preview ? this.preview.cut : track.cut, this.duration);
    if (duration && (!track.duration || Math.abs(track.duration - duration) >= 0.5)) {
      track.duration = duration;
      void updateTrack(track.id, { duration }).catch(this.error);
    }
    if (duration) this.durationChanged?.(track, duration);
  }

  actualDuration(id) {
    const value = this.audio.duration;
    return this.loaded && this.sourceId === id && Number.isFinite(value) && value > 0 ? value : 0;
  }

  toggle() {
    if (!this.current || this.preview) return;
    if (this.playing) { this.pause(); return; }
    if (!this.loaded || this.sourceId !== this.current.id) {
      const requested = this.loading ? this.pendingSeek : this.position;
      const position = !this.loading && this.mapping?.duration && requested >= this.mapping.duration - 0.02 ? 0 : requested;
      void this.load(true, position, true);
      return;
    }
    if (this.position >= this.mapping.duration - 0.02) this.seek(0);
    void this.audio.play().catch(this.error);
  }

  pause() {
    if (this.loading) void this.load(false, this.pendingSeek ?? this.position, false, this.pendingRawSeek);
    else this.audio.pause();
  }

  seek(value) {
    if (!this.mapping) return;
    const position = Math.max(0, Number(value) || 0);
    if (this.loading || !this.loaded) {
      this.pendingSeek = position;
      this.pendingRawSeek = null;
      this.position = position;
    } else this.applySeek(position);
    this.emitTime(true);
    this.save(true);
  }

  seekRaw(value) {
    if (this.loading || !this.loaded) { this.pendingRawSeek = value; return; }
    this.seek(editedTime(this.mapping, value));
  }

  applyPendingSeek() {
    const value = this.pendingRawSeek == null ? this.pendingSeek ?? this.position : editedTime(this.mapping, this.pendingRawSeek);
    this.pendingSeek = null;
    this.pendingRawSeek = null;
    this.applySeek(value);
  }

  applySeek(position) {
    this.lastJump = null;
    this.position = clamp(position, 0, this.mapping.duration);
    this.audio.currentTime = sourceTime(this.mapping, this.position);
  }

  tick() {
    if (!this.loaded || this.loading || !this.mapping) return;
    if (this.playing) {
      const raw = this.audio.currentTime;
      const next = playableTime(this.mapping, raw);
      if (next === null) { this.advance(); return; }
      if (this.lastJump && raw > this.lastJump.target + JUMP_TOLERANCE) this.lastJump = null;
      if (next !== raw && !this.audio.seeking) {
        const jump = this.lastJump;
        const same = jump?.target === next;
        if (!same || (!jump.retried && next - raw > JUMP_TOLERANCE && performance.now() - jump.at > 300)) {
          this.lastJump = { target: next, at: performance.now(), retried: same };
          this.audio.currentTime = next;
        }
      }
    }
    this.emitTime();
    this.save();
  }

  frame() {
    if (this.frameId || document.hidden || !this.playing) return;
    this.frameId = requestAnimationFrame(() => { this.frameId = null; this.tick(); this.frame(); });
  }

  advance() {
    if (this.advancing || this.loading) return;
    if (this.preview) {
      this.audio.pause();
      this.position = this.mapping.duration;
      this.emitTime(true);
      return;
    }
    if (this.repeat === 'one') {
      this.seek(0);
      if (!this.playing) void this.audio.play().catch(this.error);
      return;
    }
    this.next(true);
  }

  next(ended = false) {
    if (this.preview || !this.current) return;
    const play = ended || this.playing;
    let index = this.index + 1;
    if (index >= this.entries.length) {
      if (this.repeat === 'all') {
        if (ended && this.shuffle) this.entries = shuffled(this.entries, this.entries[this.index].trackId);
        index = 0;
      } else {
        if (ended) {
          this.audio.pause();
          this.position = this.mapping.duration;
          if (this.loaded && Math.abs(this.audio.currentTime - sourceTime(this.mapping, this.position)) > 0.02) {
            this.audio.currentTime = sourceTime(this.mapping, this.position);
          }
          this.save(true);
          this.time(this.position, this.mapping.duration, this.audio.currentTime);
        }
        return;
      }
    }
    this.advancing = true;
    this.index = index;
    void this.load(play);
  }

  previous() {
    if (this.preview || !this.current) return;
    if (this.position >= 3) { this.seek(0); return; }
    const next = this.index > 0 ? this.index - 1 : this.repeat === 'all' ? this.entries.length - 1 : 0;
    if (next === this.index) { this.seek(0); return; }
    const play = this.playing;
    this.index = next;
    void this.load(play);
  }

  add(id, next = false) {
    const entry = queueEntry(id, this.order++);
    if (!this.current) {
      this.entries.push(entry);
      this.index = this.entries.length - 1;
      void this.load(false);
      return;
    }
    this.entries.splice(next ? this.index + 1 : this.entries.length, 0, entry);
    this.changed(true);
  }

  move(from, to) {
    const tail = this.entries.slice(this.index + 1);
    tail.splice(to, 0, tail.splice(from, 1)[0]);
    this.entries.splice(this.index + 1, tail.length, ...tail);
    this.changed(true);
  }

  removeUpcoming(index) {
    this.entries.splice(this.index + 1 + index, 1);
    this.changed(true);
  }

  removeTracks(ids) {
    const oldIndex = this.index;
    const currentKey = this.entries[this.index]?.key;
    const play = this.playing;
    this.entries = this.entries.filter((entry) => !ids.has(entry.trackId));
    this.index = this.entries.findIndex((entry) => entry.key === currentKey);
    if (this.index < 0) {
      this.index = Math.min(oldIndex, this.entries.length - 1);
      if (!this.preview) void this.load(play);
    } else this.changed();
  }

  changed(reorder = false) {
    if (reorder && !this.shuffle) {
      this.entries.forEach((entry, index) => { entry.order = index; });
      this.order = this.entries.length;
    }
    this.warm();
    this.state();
    this.save(true);
  }

  toggleShuffle() {
    this.shuffle = !this.shuffle;
    const tail = this.entries.slice(this.index + 1);
    this.entries.splice(this.index + 1, tail.length, ...(this.shuffle ? shuffled(tail) : tail.sort((a, b) => a.order - b.order)));
    this.changed();
  }

  cycleRepeat() {
    this.repeat = { off: 'all', all: 'one', one: 'off' }[this.repeat];
    this.changed();
  }

  async previewTrack(track, cut, raw, play = true) {
    if (!this.preview) {
      this.save(true);
      this.resumePosition = this.position;
    }
    this.preview = { track, cut: cut || emptyCut() };
    const position = editedTime(timeline(this.preview.cut, track.duration), raw);
    await this.load(play, position, play, raw);
  }

  async endPreview() {
    if (!this.preview) return;
    this.preview = null;
    await this.load(false, this.resumePosition);
  }

  emitTime(force = false) {
    if (!this.mapping) return;
    const raw = this.loaded ? this.audio.currentTime : sourceTime(this.mapping, this.position);
    if (this.loaded && !this.loading) this.position = editedTime(this.mapping, raw);
    this.time(this.position, this.mapping.duration, raw);
    this.syncPosition(force);
  }

  registerSession() {
    const media = navigator.mediaSession;
    if (!media) return;
    const handlers = {
      play: () => { if (!this.playing) this.toggle(); },
      pause: () => this.pause(),
      stop: () => this.pause(),
      previoustrack: () => this.previous(),
      nexttrack: () => this.next(),
      seekto: ({ seekTime }) => this.seek(seekTime),
      seekbackward: ({ seekOffset = 10 }) => this.seek(this.position - seekOffset),
      seekforward: ({ seekOffset = 10 }) => this.seek(this.position + seekOffset),
    };
    for (const [action, handler] of Object.entries(handlers)) {
      try { media.setActionHandler(action, handler); } catch { /* action unavailable */ }
    }
  }

  syncSession() {
    const media = navigator.mediaSession;
    if (!media) return;
    const track = this.preview?.track || this.current;
    const key = track && JSON.stringify([track.id, track.title, track.artist, track.album]);
    if (key !== this.sessionKey) {
      this.sessionKey = key;
      if (!track || typeof MediaMetadata !== 'function') media.metadata = null;
      else {
        const setMetadata = (src, type) => {
          if (this.sessionKey !== key) return;
          media.metadata = new MediaMetadata({
            title: track.title, artist: track.artist, album: track.album,
            artwork: [{ src, sizes: '512x512', type }],
          });
        };
        setMetadata(new URL('./icons/icon-512.png', import.meta.url).href, 'image/png');
        void loadArtwork(track.id).then((blob) => {
          if (!blob || this.sessionKey !== key) return;
          const reader = new FileReader();
          reader.onload = () => setMetadata(reader.result, blob.type);
          reader.readAsDataURL(blob);
        }).catch(() => { /* keep the app icon if the artwork cannot be loaded */ });
      }
    }
    media.playbackState = !track ? 'none' : this.playing ? 'playing' : 'paused';
    this.syncPosition(true);
  }

  syncPosition(force) {
    const duration = this.mapping?.duration;
    const step = Math.floor(this.position * 2);
    if (!force && step === this.lastMediaTime) return;
    this.lastMediaTime = step;
    try {
      if (duration) navigator.mediaSession?.setPositionState?.({ duration, position: clamp(this.position, 0, duration), playbackRate: 1 });
      else navigator.mediaSession?.setPositionState?.();
    } catch { /* some versions expose only part of Media Session */ }
  }
}
