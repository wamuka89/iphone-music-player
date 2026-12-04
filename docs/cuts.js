export const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
export const emptyCut = () => ({ start: 0, end: null, ranges: [] });
const minimum = 0.1;

export function normalizeCut(cut, duration) {
  duration = Math.max(0, duration || 0);
  const start = clamp(Number(cut?.start) || 0, 0, Math.max(0, duration - minimum));
  const end = clamp(cut?.end == null ? duration : Number(cut.end), Math.min(duration, start + minimum), duration);
  const ranges = (cut?.ranges || []).map(([from, to]) => [clamp(from, 0, duration), clamp(to, 0, duration)])
    .filter(([from, to]) => to > from).sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last && last[1] >= range[0]) last[1] = Math.max(last[1], range[1]);
    else merged.push(range);
  }
  return { start, end, ranges: merged };
}

export function timeline(cut, duration) {
  const { start, end, ranges } = normalizeCut(cut, duration);
  const segments = [];
  let cursor = start;
  for (const [from, to] of ranges) {
    if (to <= cursor || from >= end) continue;
    if (from > cursor) segments.push([cursor, from]);
    cursor = Math.min(to, end);
  }
  if (cursor < end) segments.push([cursor, end]);
  return { segments, duration: segments.reduce((total, [from, to]) => total + to - from, 0) };
}

export function editedTime({ segments }, raw) {
  let elapsed = 0;
  for (const [from, to] of segments) {
    elapsed += clamp(raw - from, 0, to - from);
    if (raw < to) break;
  }
  return elapsed;
}

export function sourceTime({ segments, duration }, edited) {
  if (!segments.length) return 0;
  let elapsed = clamp(edited, 0, duration);
  for (const [from, to] of segments) {
    if (elapsed < to - from) return from + elapsed;
    elapsed -= to - from;
  }
  return segments.at(-1)[1];
}

export function playableTime({ segments }, raw) {
  for (const [from, to] of segments) {
    if (raw < to) return Math.max(raw, from);
  }
  return null;
}
