import { readValue, saveValue, updateTrack } from './storage.js';
import { clamp, emptyCut, normalizeCut, timeline } from './cuts.js';

export const LOCAL_WAVEFORM_MAX = 15 * 60;

export function readAudioDuration(source, signal) {
  if (signal?.aborted) return Promise.resolve(0);
  return new Promise((resolve) => {
    // This detached element reads only the container metadata. Playback uses the player element.
    const probe = document.createElement('audio');
    const url = URL.createObjectURL(source);
    const timer = setTimeout(finish, 6000);
    function finish() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      const duration = probe.duration;
      probe.onloadedmetadata = probe.onerror = null;
      probe.removeAttribute('src');
      probe.load();
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(duration) && duration > 0 ? duration : 0);
    }
    signal?.addEventListener('abort', finish, { once: true });
    probe.onloadedmetadata = probe.onerror = finish;
    probe.preload = 'metadata';
    probe.src = url;
    probe.load();
  });
}

export async function waveformFor(track, duration, source) {
  if (!track.jobId && duration > LOCAL_WAVEFORM_MAX) return null;
  const cached = await readValue('waveforms', track.id);
  if (cached || track.jobId || !source || !duration) return cached || null;
  const Context = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!Context) return null;
  const context = new Context(1, 1, 8000);
  const decoded = await context.decodeAudioData(await source.arrayBuffer());
  if (decoded.duration > LOCAL_WAVEFORM_MAX) return null;
  const channels = Array.from({ length: decoded.numberOfChannels }, (_, index) => decoded.getChannelData(index));
  const samplesPerPeak = 160;
  const peaks = new Uint8Array(Math.ceil(decoded.length / samplesPerPeak));
  for (let index = 0; index < peaks.length; index++) {
    const first = index * samplesPerPeak;
    const end = Math.min(first + samplesPerPeak, decoded.length);
    let peak = 0;
    for (const channel of channels) {
      for (let sample = first; sample < end; sample++) peak = Math.max(peak, Math.abs(channel[sample]));
    }
    peaks[index] = Math.min(255, Math.round(peak * 255));
  }
  const result = { duration: decoded.duration, peaks };
  await saveValue('waveforms', track.id, result);
  return result;
}

const time = (seconds) => {
  const tenths = Math.round(seconds * 10);
  return `${Math.floor(tenths / 600)}:${String(Math.floor(tenths / 10) % 60).padStart(2, '0')}.${tenths % 10}`;
};

export class CutEditor {
  constructor(view, { player, el, button, report, saved }) {
    Object.assign(this, { player, el, button, report, saved });
    this.view = view;
    this.canvas = view.querySelector('canvas');
    this.wave = view.querySelector('.wave');
    this.rangeList = view.querySelector('#cut-ranges');
    this.scroll = view.querySelector('#wave-scroll');
    this.resize = new ResizeObserver(() => this.draw());
    this.resize.observe(this.wave);
    this.scroll.oninput = () => {
      this.center = Number(this.scroll.value);
      this.draw();
    };
    this.wave.addEventListener('pointerdown', (event) => this.pointerDown(event));
    this.wave.addEventListener('pointermove', (event) => this.pointerMove(event));
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      this.wave.addEventListener(name, (event) => {
        if (this.drag?.pointer !== event.pointerId) return;
        const { edge, moved } = this.drag;
        this.drag = null;
        if (name === 'pointerup' && edge && !moved) this.setCursor(this.pointerPosition(event));
        this.render();
      });
    }
    view.querySelector('#cut-zoom-in').onclick = () => this.zoomBy(2);
    view.querySelector('#cut-zoom-out').onclick = () => this.zoomBy(0.5);
    view.querySelector('#cut-start-here').onclick = () => this.setEdge('start', this.cursor);
    view.querySelector('#cut-end-here').onclick = () => this.setEdge('end', this.cursor);
    for (const control of view.querySelectorAll('[data-cut-edge]')) {
      control.onclick = () => this.setEdge(control.dataset.cutEdge, this.draft[control.dataset.cutEdge] + Number(control.dataset.delta));
    }
    view.querySelector('#cut-range-start').onclick = () => {
      this.rangeStart = this.cursor;
      this.render();
    };
    view.querySelector('#cut-range-end').onclick = () => {
      const start = this.rangeStart;
      if (start == null) return;
      const bounds = [Math.min(start, this.cursor), Math.max(start, this.cursor)];
      if (bounds[1] - bounds[0] < 0.099) { this.report(new Error('0.1秒以上のカット範囲を選んでください。')); return; }
      this.update({ ...this.draft, ranges: [...this.draft.ranges, bounds] });
      this.rangeStart = null;
      this.render();
    };
    view.querySelector('#cut-raw').onclick = () => this.play(false);
    view.querySelector('#cut-preview').onclick = () => this.play(true);
    view.querySelector('#cut-stop').onclick = () => this.player.pause();
    view.querySelector('#cut-reset').onclick = () => {
      this.draft = normalizeCut(emptyCut(), this.duration);
      this.edited = true;
      this.fullEnd = true;
      this.rangeStart = null;
      this.render();
    };
    view.querySelector('#cut-save').onclick = () => { void this.save().catch(this.report); };
  }

  async open(track) {
    this.opening?.abort();
    const opening = this.opening = new AbortController();
    this.track = track;
    this.peaks = null;
    this.waitingForDuration = false;
    this.measuredDuration = 0;
    this.duration = track.duration || 0;
    this.zoom = 1;
    this.center = this.duration / 2;
    this.cursor = 0;
    this.rangeStart = null;
    this.fullEnd = track.cut?.end == null;
    this.edited = false;
    this.draft = normalizeCut(track.cut, this.duration);
    this.view.querySelector('h1').textContent = track.title;
    const status = this.view.querySelector('#wave-status');
    status.textContent = '音声の長さを確認しています…';
    this.render();
    try {
      const blob = await this.player.sample(track.id);
      const duration = this.player.actualDuration(track.id) || await readAudioDuration(blob, opening.signal);
      if (opening.signal.aborted) return;
      if (duration) this.setDuration(track, duration);
      this.waitingForDuration = !track.jobId && !this.measuredDuration;
      await this.loadWave(track, blob, opening.signal);
    } catch (error) {
      if (opening.signal.aborted) return;
      status.textContent = '時間軸で編集できます。波形を読み込めませんでした。';
    }
    this.render();
  }

  close() {
    this.opening?.abort();
    this.measuredDuration = 0;
    this.track = null;
    this.drag = null;
    return this.player.endPreview();
  }

  noWaveStatus(track) {
    if (!track.jobId && this.duration > LOCAL_WAVEFORM_MAX) return '15分を超えるファイルは時間軸で編集できます。';
    return this.duration ? '波形なし。時間軸で編集できます。' : '音声を再生すると長さを確認できます。';
  }

  async loadWave(track, blob, signal) {
    const status = this.view.querySelector('#wave-status');
    status.textContent = '波形を読み込んでいます…';
    const wave = await waveformFor(track, this.measuredDuration, blob);
    if (signal.aborted) return;
    this.peaks = wave?.peaks;
    this.peakDuration = wave?.duration;
    status.textContent = wave ? '' : this.noWaveStatus(track);
    this.draw();
  }

  setDuration(track, duration) {
    if (this.track?.id !== track.id || !(duration > 0)) return;
    this.measuredDuration = duration;
    if (!track.jobId && duration > LOCAL_WAVEFORM_MAX) this.peaks = null;
    if (this.waitingForDuration) {
      this.waitingForDuration = false;
      const { signal } = this.opening;
      void this.player.sample(track.id).then((blob) => {
        if (!signal.aborted) return this.loadWave(track, blob, signal);
      }).catch((error) => { if (!signal.aborted) this.report(error); });
    }
    if (Math.abs((track.duration || 0) - duration) >= 0.5 || !track.duration) {
      track.duration = duration;
      void updateTrack(track.id, { duration }).catch(this.report);
    }
    if (duration === this.duration) return;
    this.duration = duration;
    if (!this.edited) this.center = duration / 2;
    this.cursor = clamp(this.cursor, 0, duration);
    const cut = this.edited ? { ...this.draft, end: this.fullEnd ? null : this.draft.end } : track.cut;
    this.draft = normalizeCut(cut, duration);
    this.render();
  }

  window() {
    const width = this.duration / this.zoom;
    return { width, from: clamp(this.center - width / 2, 0, Math.max(0, this.duration - width)) };
  }

  zoomBy(factor) {
    this.zoom = clamp(this.zoom * factor, 1, 64);
    this.center = this.cursor;
    this.render();
  }

  setEdge(edge, value) {
    if (!this.duration) return;
    this.update({ ...this.draft, [edge]: value });
  }

  update(candidate) {
    const draft = normalizeCut(candidate, this.duration);
    if (timeline(draft, this.duration).duration < Math.min(this.duration, 0.099)) {
      this.report(new Error('再生できる部分を0.1秒以上残してください。'));
      return;
    }
    this.draft = draft;
    this.edited = true;
    this.fullEnd = draft.end >= this.duration - 0.001;
    if (this.drag) this.draw();
    else this.render();
  }

  pointerDown(event) {
    if (!this.duration || !event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    const edge = event.target.closest('[data-handle]')?.dataset.handle;
    const position = this.pointerPosition(event);
    this.drag = { pointer: event.pointerId, edge, origin: event.clientX, offset: edge ? this.draft[edge] - position : 0 };
    this.wave.setPointerCapture(event.pointerId);
    if (!edge) this.setCursor(position);
  }

  pointerPosition(event) {
    const rect = this.wave.getBoundingClientRect();
    const { from, width } = this.window();
    return from + (event.clientX - rect.left) / rect.width * width;
  }

  setCursor(position) {
    this.cursor = clamp(position, 0, this.duration);
    if (this.player.preview) this.player.seekRaw(this.cursor);
    this.draw();
  }

  pointerMove(event) {
    if (this.drag?.pointer !== event.pointerId) return;
    const position = this.pointerPosition(event);
    if (!this.drag.edge) { this.setCursor(position); return; }
    if (!this.drag.moved && Math.abs(event.clientX - this.drag.origin) < 4) return;
    this.drag.moved = true;
    this.setEdge(this.drag.edge, Math.round((position + this.drag.offset) * 10) / 10);
  }

  async play(edited) {
    if (!this.track) return;
    const start = edited || this.cursor >= this.duration - 0.02 ? 0 : this.cursor;
    const cut = edited && this.duration ? { ...this.draft, end: this.fullEnd ? null : this.draft.end } : emptyCut();
    await this.player.previewTrack(this.track, cut, start);
  }

  onTime(raw) {
    if (!this.track || !this.player.preview || this.drag) return;
    this.cursor = clamp(raw, 0, this.duration);
    const { from, width } = this.window();
    if (this.cursor < from || this.cursor > from + width) this.center = this.cursor;
    this.draw();
  }

  async save() {
    if (!this.track || !this.duration) return;
    const track = this.track;
    const cut = { ...this.draft, end: this.draft.end >= this.duration - 0.001 ? null : this.draft.end };
    await updateTrack(track.id, { cut });
    await this.saved(track.id);
  }

  draw() {
    if (!this.track || !this.draft) return;
    const rect = this.canvas.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    const width = Math.round(rect.width * ratio);
    const height = Math.round(rect.height * ratio);
    if (!width || !height) return;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    const ctx = this.canvas.getContext('2d');
    const colors = getComputedStyle(this.wave);
    const visible = this.window();
    const x = (position) => (position - visible.from) / (visible.width || 1) * width;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = colors.getPropertyValue('--line');
    for (let tick = 1; tick < 5; tick++) ctx.fillRect(width * tick / 5, 0, ratio, height);
    const end = x(this.draft.end);
    ctx.fillStyle = colors.getPropertyValue('--wave-cut');
    ctx.fillRect(0, 0, x(this.draft.start), height);
    ctx.fillRect(end, 0, width - end, height);
    for (const [from, to] of this.draft.ranges) ctx.fillRect(x(from), 0, x(to) - x(from), height);
    ctx.fillStyle = colors.getPropertyValue('--accent');
    const peaks = this.peaks;
    if (peaks && this.peakDuration) {
      for (let pixel = 0; pixel < width; pixel += Math.max(1, Math.round(2 * ratio))) {
        const position = visible.from + pixel / width * visible.width;
        if (position >= this.peakDuration) break;
        const index = Math.min(peaks.length - 1, Math.floor(position / this.peakDuration * peaks.length));
        const amplitude = peaks[index] / 255 * height * 0.43;
        ctx.fillRect(pixel, height / 2 - amplitude, Math.max(1, ratio), Math.max(1, amplitude * 2));
      }
    }
    ctx.fillStyle = colors.color;
    ctx.fillRect(clamp(x(this.cursor), 0, width - 1), 0, Math.max(1, ratio), height);
    for (const handle of this.wave.querySelectorAll('[data-handle]')) {
      const position = x(this.draft[handle.dataset.handle]);
      handle.hidden = position < -0.5 || position > width + 0.5;
      handle.style.left = (position / width * 100) + '%';
    }
    this.view.querySelector('#cut-position').textContent = `位置 ${time(this.cursor)} / ${time(this.duration)}`;
    this.view.querySelector('#cut-length').textContent = `仕上がり ${time(timeline(this.draft, this.duration).duration)}`;
    this.view.querySelector('#cut-start-value').textContent = time(this.draft.start);
    this.view.querySelector('#cut-end-value').textContent = time(this.draft.end);
  }

  render() {
    if (!this.draft) return;
    this.scroll.max = this.duration;
    this.scroll.value = this.center;
    this.scroll.disabled = this.zoom === 1;
    this.view.querySelector('#cut-range-end').disabled = this.rangeStart == null;
    this.view.querySelector('#cut-range-start').textContent = this.rangeStart == null ? 'カット範囲の始め' : `始め ${time(this.rangeStart)}`;
    this.rangeList.replaceChildren(...this.draft.ranges.map(([from, to], index) => {
      const row = this.el('li', '', 'cut-range row');
      const move = (edge, delta) => {
        const ranges = this.draft.ranges.map((range) => [...range]);
        const current = ranges[index];
        current[edge] = edge === 0 ? Math.min(current[1] - 0.1, current[0] + delta) : Math.max(current[0] + 0.1, current[1] + delta);
        this.update({ ...this.draft, ranges });
      };
      const values = this.el('div', `${time(from)} – ${time(to)}`);
      const controls = this.el('div', '', 'toolbar');
      for (const [edge, label] of [[0, '始め'], [1, '終わり']]) {
        for (const [delta, sign] of [[-0.1, '−'], [0.1, '＋']]) {
          controls.append(this.button(`${label} ${sign}0.1`, () => move(edge, delta)));
        }
      }
      row.append(values, controls, this.button('範囲を削除', () => {
        this.update({ ...this.draft, ranges: this.draft.ranges.filter((_, i) => i !== index) });
      }));
      return row;
    }));
    this.draw();
  }
}
