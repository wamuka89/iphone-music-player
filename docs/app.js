import * as storage from './storage.js';
import { PART_SIZE } from './wire.js';
import { ask, askName } from './dialog.js';
import { ScreenAwake } from './wake-lock.js';
import { createStationClient } from './station-app.js';
import { Player } from './player.js';
import { watchForUpdates } from './app-update.js';
import { CutEditor, readAudioDuration, waveformFor } from './editor.js';

const $ = (id) => document.getElementById(id);
const collator = new Intl.Collator('ja', { numeric: true, sensitivity: 'base' });
const compare = collator.compare;
const settingsKey = 'ivm:preferences:' + new URL('.', import.meta.url).pathname;
const defaults = { mode: 'artists', sort: 'artist', skipDuplicates: false };
let preferences;
try { preferences = { ...defaults, ...JSON.parse(localStorage.getItem(settingsKey)) }; }
catch { preferences = { ...defaults }; }
const setPreference = (key, value) => {
  preferences[key] = value;
  localStorage.setItem(settingsKey, JSON.stringify(preferences));
};

let tracks = [];
let playlists = [];
let byId = new Map();
let pending = [];
let activeView = '';
let activeRecord = '';
let libraryVersion = 0;
let selecting = false;
let initialized = false;
let playingKey;
let pendingSeek = false;
let jobs = [];
let results = null;
let resultSelection = new Set();
let folderEntries = null;
let folderSelection = new Set();
let folderLoading = false;
let folderReceiving = false;
const folderOpen = new Map();
let connected;
let registered;
let replaced;
let connectionMessage = '';
let gap = '10-20';
let resultRequest = 0;
let reportTimer;
let playbackStatusTimer;
let renamingArtist = false;
let localAwake = 0;
let choosingFiles = false;
let receiveAwake = false;
const selected = new Set();
const transfers = new Map();
const covers = new Map();
const debug = [];
const { artistName } = storage;
const titleSort = (a, b) => compare(a.title, b.title);
const artistSort = (a, b) => compare(artistName(a), artistName(b)) || titleSort(a, b);
const repeatLabels = { off: 'オフ', all: '全曲', one: '1曲' };
const actionConfirm = [['yes', '削除'], ['', 'キャンセル']];
const gapLabels = { '0': '間隔なし', '10-20': '10〜20秒', '20-40': '20〜40秒', '60-120': '60〜120秒' };

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(label, action, className = '') {
  const node = el('button', label, className);
  node.type = 'button';
  node.onclick = () => {
    try { void Promise.resolve(action()).catch(report); }
    catch (error) { report(error); }
  };
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#icon-' + name);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}

function link(target, label, className = '') {
  const a = el('a', label, className);
  a.href = target;
  return a;
}

function formatTime(value) {
  const seconds = Math.floor(Math.max(0, value || 0) + 0.001);
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, '0')}`;
}

function log(message) {
  debug.push(new Date().toLocaleTimeString('ja-JP') + ' ' + message);
  if (debug.length > 30) debug.shift();
  $('debug-log').textContent = debug.join('\n');
}

function report(error) {
  const message = storage.errorMessage(error) || String(error);
  log(message);
  $('app-error').textContent = message;
  $('app-error').hidden = false;
  clearTimeout(reportTimer);
  reportTimer = setTimeout(() => { $('app-error').hidden = true; }, 7000);
}

function showPlaybackStatus(message) {
  $('playback-status').textContent = message;
  clearTimeout(playbackStatusTimer);
  playbackStatusTimer = setTimeout(() => { $('playback-status').textContent = ''; }, 1600);
}

const awake = new ScreenAwake($('wake-video'), log);
const keepAwake = () => awake.setActive(localAwake > 0 || receiveAwake);

function artworkUrl(id) {
  if (!covers.has(id)) {
    const cover = storage.loadArtwork(id).then((blob) => blob ? URL.createObjectURL(blob) : '').catch(() => {
      if (covers.get(id) === cover) covers.delete(id);
      return '';
    });
    covers.set(id, cover);
  }
  return covers.get(id);
}

function artwork(track) {
  const frame = el('span', '', 'artwork');
  frame.append(icon('note'));
  if (track) {
    const cover = artworkUrl(track.id);
    void cover.then((src) => {
      if (!src || covers.get(track.id) !== cover) return;
      const image = el('img');
      image.src = src;
      image.alt = '';
      image.draggable = false;
      frame.replaceChildren(image);
    });
  }
  return frame;
}

const player = new Player($('audio'), {
  getTrack: (id) => byId.get(id), state: renderPlayer, time: renderTime, error: report,
  durationChanged: (track, value) => editor.setDuration(track, value),
});
const editor = new CutEditor($('cut-view'), {
  player, el, button, report,
  saved: async () => {
    await refreshLibrary();
    if (player.current && !player.preview && player.loaded) {
      player.measure(player.current);
      player.tick();
    }
    closeDetail('cut');
  },
});
const client = createStationClient({
  state(update) {
    const wasConnected = connected;
    ({ registered, connected, replaced, message: connectionMessage } = update);
    if (!connected) transfers.clear();
    renderConnection();
    renderJobs();
    renderResults();
    if (connected && !wasConnected) void loadFolder();
    else if (!connected) renderFolder();
  },
  queue(value, interval) {
    if (Array.isArray(value)) jobs = value;
    if (gapLabels[interval]) gap = interval;
    $('station-gap').value = gap;
    for (const job of jobs) {
      if (job.status === 'sent') transfers.delete(job.id);
    }
    renderJobs();
    renderResults();
    renderFolder();
  },
  transfer(value) {
    if (value.percent == null) transfers.delete(value.id);
    else {
      if (transfers.get(value.id)?.percent === value.percent) return;
      transfers.set(value.id, value);
    }
    renderJobs();
  },
  keepAwake(value) { receiveAwake = value; keepAwake(); },
  allowDuplicate, log, libraryChanged: changedLibrary,
});

function allowDuplicate(name, signal) {
  if (preferences.skipDuplicates) return false;
  return ask({ title: '同じ曲があります', text: `「${name}」をもう一度取り込みますか？`,
    choices: [['add', '取り込む'], ['', 'スキップ']], signal }).then((value) => value === 'add');
}

async function changedLibrary() {
  try { await refreshLibrary(); }
  catch (error) { report(error); }
}

async function refreshLibrary() {
  const revision = ++libraryVersion;
  const library = await storage.listLibrary();
  if (revision !== libraryVersion) return;
  ({ tracks, playlists, pending } = library);
  byId = new Map(tracks.map((track) => [track.id, track]));
  for (const [id, cover] of covers) {
    if (!byId.has(id)) {
      covers.delete(id);
      void cover.then((url) => { if (url) URL.revokeObjectURL(url); });
    }
  }
  renderLibrary();
  renderPending();
  renderResults();
  renderFolder();
  renderPlayer();
  player.syncSession();
  if (activeView === 'settings') void capacity();
}

function parseRoute() {
  const [view, value] = location.hash.slice(1).split('/');
  let id = '';
  try { id = decodeURIComponent(value || ''); } catch { /* invalid hash */ }
  return { view: ['artist', 'playlist', 'discover', 'settings', 'player', 'cut'].includes(view) ? view : 'library', id };
}

function openDetail(view, id = '') {
  const from = location.hash || '#library';
  history.pushState({ ivmBack: from }, '', '#' + view + (id ? '/' + encodeURIComponent(id) : ''));
  void route();
}

function closeDetail(view) {
  if (parseRoute().view !== view) return;
  if (history.state?.ivmBack) history.back();
  else location.hash = 'library';
}

async function route() {
  if (!initialized) return;
  const { view, id } = parseRoute();
  if (view === activeView && id === activeRecord) return;
  const previous = activeView;
  activeView = view;
  activeRecord = id;
  if (previous === 'cut') void editor.close().catch(report);
  const detail = ['artist', 'playlist'].includes(view);
  $('library-view').hidden = !(view === 'library' || detail);
  $('discover-view').hidden = view !== 'discover';
  $('settings-view').hidden = view !== 'settings';
  $('player-view').hidden = view !== 'player';
  $('cut-view').hidden = view !== 'cut';
  const showTabs = !['player', 'cut'].includes(view);
  $('bottom-bar').hidden = !showTabs;
  document.body.classList.toggle('with-tabs', showTabs);
  for (const a of $('tabs').querySelectorAll('a')) {
    if (a.hash === '#' + (detail ? 'library' : view)) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
  selecting = false;
  selected.clear();
  window.scrollTo(0, 0);
  if (view === 'discover') client.ensure(true);
  if (view === 'settings') { renderConnection(); void capacity(); }
  if (view === 'player' && !player.current) { closeDetail('player'); return; }
  if (view === 'cut') {
    if (!byId.has(id)) { location.hash = 'library'; return; }
    await editor.open(byId.get(id));
  }
  renderLibrary();
  renderPlayer();
}

function match(track, query) {
  if (!query) return true;
  const values = [track.title, artistName(track), track.album].join(' ').normalize('NFKC').toLocaleLowerCase('ja');
  return query.split(/\s+/).every((word) => values.includes(word));
}

function rowLabel(title, description) {
  const label = el('span', '', 'row-label');
  label.append(el('span', title));
  if (description) label.append(el('small', description));
  return label;
}

function songRow(track, rowIndex, playback, { list, playlistIndex, canReorder } = {}) {
  const row = el('li', '', 'split-row');
  const label = rowLabel(track.title, [artistName(track), track.album].filter(Boolean).join(' · '));
  if (selecting) {
    const select = el('label', '', 'row check');
    const checkbox = el('input');
    checkbox.type = 'checkbox';
    checkbox.checked = selected.has(track.id);
    checkbox.onchange = () => { if (checkbox.checked) selected.add(track.id); else selected.delete(track.id); renderSelection(); };
    select.append(checkbox, artwork(track), label);
    row.append(select);
  } else {
    const play = button('', () => player.queue(playback, rowIndex), 'row song-row');
    play.append(artwork(track), label);
    row.append(play);
    if (canReorder) row.append(reorderHandle(`${track.title}を並べ替え`, playlistIndex, (from, to) => movePlaylist(list.id, from, to)));
    const more = button('…', () => songMenu(track, list, playlistIndex), 'more');
    more.setAttribute('aria-label', `${track.title}の操作`);
    row.append(more);
  }
  return row;
}

function sectionRow(destination, title, count, symbol) {
  const row = el('li');
  const target = link(destination, null, 'row category-row');
  const badge = el('span', '', 'list-icon');
  badge.append(icon(symbol));
  target.append(badge, el('span', title), el('span', `${count}曲`, 'trailing chevron'));
  row.append(target);
  return row;
}

function renderLibrary() {
  if (!['library', 'artist', 'playlist'].includes(activeView)) return;
  const isArtist = activeView === 'artist';
  const isList = activeView === 'playlist';
  const view = isArtist || isList ? 'songs' : preferences.mode;
  const list = isList ? playlists.find((item) => item.id === activeRecord) : null;
  const query = $('library-search').value.trim().normalize('NFKC').toLocaleLowerCase('ja');
  const playlistTracks = list?.tracks.map((id, index) => ({ track: byId.get(id), index })).filter((entry) => entry.track) || [];
  let filtered = isList ? playlistTracks.filter(({ track }) => match(track, query)).map(({ track }) => track) :
    tracks.filter((track) => (!isArtist || artistName(track) === activeRecord) && match(track, query));
  $('library-title').textContent = list?.name || (isArtist ? activeRecord : isList ? 'プレイリスト' : 'ライブラリ');
  $('library-back').hidden = !(isArtist || isList);
  $('library-tabs').hidden = isArtist || isList;
  for (const tab of $('library-tabs').children) tab.setAttribute('aria-pressed', String(tab.dataset.library === preferences.mode));
  const actions = $('library-actions');
  const tools = $('library-tools');
  actions.replaceChildren();
  tools.replaceChildren();
  if (activeView === 'library' && (view === 'artists' || view === 'songs')) {
    const playLibrary = (shuffle, repeat) => {
      const ids = [...tracks].sort(artistSort).map((track) => track.id);
      return player.queue(ids, 0, shuffle, repeat);
    };
    const shuffleAll = button('全曲シャッフル', () => playLibrary(true), 'primary');
    const repeatAll = button('全曲リピート', () => playLibrary(false, 'all'), 'action');
    shuffleAll.disabled = repeatAll.disabled = !tracks.length;
    tools.append(shuffleAll, repeatAll);
  }
  let rows = [];
  if (view === 'artists') {
    const artists = new Map();
    for (const track of filtered) artists.set(artistName(track), (artists.get(artistName(track)) || 0) + 1);
    rows = [...artists].sort(([a], [b]) => compare(a, b)).map(([artist, count]) =>
      sectionRow('#artist/' + encodeURIComponent(artist), artist, count, 'person'));
  } else if (view === 'playlists') {
    actions.append(button('新規作成', newPlaylist));
    const ids = new Set(filtered.map((track) => track.id));
    rows = [...playlists].sort((a, b) => compare(a.name, b.name)).filter((item) =>
      !query || item.name.normalize('NFKC').toLocaleLowerCase('ja').includes(query) || item.tracks.some((id) => ids.has(id)))
      .map((item) => sectionRow('#playlist/' + item.id, item.name, item.tracks.length, 'list'));
  } else {
    if (!isList) {
      const sort = isArtist || preferences.sort === 'title' ? titleSort :
        preferences.sort === 'recent' ? (a, b) => b.addedAt - a.addedAt || artistSort(a, b) : artistSort;
      filtered = filtered.sort(sort);
    }
    if (isArtist || isList) {
      const ids = (isList ? playlistTracks.map(({ track }) => track) : tracks.filter((track) => artistName(track) === activeRecord).sort(titleSort))
        .map((track) => track.id);
      const playAll = button('再生', () => player.queue(ids), 'primary');
      const shuffle = button('シャッフル', () => player.queue(ids, 0, true), 'action');
      playAll.disabled = shuffle.disabled = !ids.length;
      tools.append(playAll, shuffle);
      if (isArtist && ids.length) {
        const artist = activeRecord;
        actions.append(button('名前を変更', () => renameArtist(artist)));
      }
    } else {
      const select = el('select');
      select.setAttribute('aria-label', '曲の並び順');
      for (const [value, text] of [['artist', 'アーティスト名'], ['title', '曲名'], ['recent', '追加日の新しい順']]) {
        select.append(Object.assign(el('option', text), { value }));
      }
      select.value = preferences.sort;
      select.onchange = () => { setPreference('sort', select.value); renderLibrary(); };
      tools.append(select);
    }
    if (list) {
      actions.append(button('…', () => playlistMenu(list), 'more'));
      actions.firstElementChild.setAttribute('aria-label', 'プレイリストの操作');
      tools.append(button('曲を追加', () => choosePlaylistTracks(list)));
    }
    if (filtered.length || selecting) {
      actions.append(button(selecting ? '完了' : '選択', () => {
        selecting = !selecting;
        selected.clear();
        renderLibrary();
      }));
    }
    const ids = filtered.map((track) => track.id);
    const visible = isList ? playlistTracks.filter(({ track }) => match(track, query)) : [];
    rows = filtered.map((track, index) => songRow(track, index, ids, {
      list, playlistIndex: visible[index]?.index, canReorder: !!list && !query,
    }));
  }
  $('library-list').replaceChildren(...rows);
  $('library-empty').hidden = !!rows.length;
  if (!rows.length) {
    const text = query ? '検索条件に一致する曲はありません。' : view === 'playlists' ? 'プレイリストがありません。' :
      isList ? 'このプレイリストには曲がありません。' : 'ライブラリに曲がありません。';
    const badge = el('span', '', 'empty-icon');
    badge.append(icon(view === 'playlists' || isList ? 'list' : 'note'));
    $('library-empty').replaceChildren(badge, el('p', text));
    if (!query && !isList && view !== 'playlists') $('library-empty').append(link('#discover', '曲を探す', 'back'));
  }
  renderSelection();
}

function renderSelection() {
  const bar = $('selection-tools');
  bar.hidden = !selecting;
  if (!selecting) return;
  const ids = [...selected];
  const add = button('プレイリストに追加', () => addToPlaylist(ids));
  const remove = button('削除', () => removeTracks(ids));
  add.disabled = remove.disabled = !ids.length;
  bar.replaceChildren(el('span', `${ids.length}曲を選択`), add, remove);
}

async function newPlaylist() {
  const name = await askName('新規プレイリスト', '');
  if (!name) return;
  const id = await storage.createPlaylist(name);
  await refreshLibrary();
  location.hash = 'playlist/' + id;
}

async function addToPlaylist(ids) {
  const lists = [...playlists].sort((a, b) => compare(a.name, b.name));
  const choice = await ask({ title: 'プレイリストに追加',
    choices: [...lists.map((item) => [item.id, item.name]), ['new', '新規プレイリスト'], ['', 'キャンセル']] });
  if (!choice) return;
  if (choice === 'new') {
    const name = await askName('新規プレイリスト', '');
    if (!name) return;
    await storage.createPlaylist(name, ids);
  } else await storage.changePlaylist(choice, (list) => ({ ...list, tracks: [...list.tracks, ...ids] }));
  selecting = false;
  selected.clear();
  await refreshLibrary();
}

async function choosePlaylistTracks(list) {
  const choices = el('div', '', 'pick-list');
  for (const track of [...tracks].sort(artistSort)) {
    const item = el('label', '', 'row check');
    const input = el('input');
    input.type = 'checkbox';
    input.value = track.id;
    item.append(input, rowLabel(track.title, artistName(track)));
    choices.append(item);
  }
  if (!tracks.length) choices.append(el('p', 'ライブラリに追加できる曲がありません。'));
  const ids = await ask({ title: '曲を追加', content: choices,
    readValue: () => [...choices.querySelectorAll(':checked')].map((input) => input.value),
    choices: [['add', '追加'], ['', 'キャンセル']] });
  if (!ids?.length) return;
  await storage.changePlaylist(list.id, (entry) => ({ ...entry, tracks: [...entry.tracks, ...ids] }));
  await refreshLibrary();
}

async function playlistMenu(list) {
  const action = await ask({ title: list.name, choices: [['rename', '名前を変更'], ['delete', 'プレイリストを削除'], ['', 'キャンセル']] });
  if (action === 'rename') {
    const name = await askName('プレイリストの名前', list.name);
    if (name) await storage.changePlaylist(list.id, (entry) => ({ ...entry, name }));
  }
  if (action === 'delete') {
    const answer = await ask({ title: 'プレイリストを削除', text: `「${list.name}」を削除しますか？ 曲はライブラリに残ります。`, choices: actionConfirm });
    if (answer) {
      await storage.deletePlaylist(list.id);
      location.hash = 'library';
    }
  }
  await refreshLibrary();
}

async function movePlaylist(id, from, to) {
  if (from === to) return;
  await storage.changePlaylist(id, (list) => {
    const tracks = [...list.tracks];
    if (from >= 0 && from < tracks.length && to >= 0 && to < tracks.length) tracks.splice(to, 0, tracks.splice(from, 1)[0]);
    return { ...list, tracks };
  });
  await refreshLibrary();
}

function reorderHandle(label, index, move) {
  const handle = button('', () => {}, 'icon-button drag-handle');
  handle.append(icon('drag'));
  handle.title = 'ドラッグ、または上下矢印キーで並べ替え';
  handle.setAttribute('aria-label', label);
  handle.onkeydown = (event) => {
    const offset = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
    const rows = handle.closest('ul')?.children;
    if (!offset || !rows?.[index + offset]) return;
    event.preventDefault();
    void Promise.resolve(move(index, index + offset)).then(() => rows[index + offset]?.querySelector('.drag-handle')?.focus()).catch(report);
  };
  let drag;
  handle.onpointerdown = (event) => {
    if (event.button !== 0 || !event.isPrimary) return;
    handle.setPointerCapture(event.pointerId);
    drag = { pointer: event.pointerId, row: handle.closest('li'), to: index, y: event.clientY };
    drag.row.classList.add('drag-source');
  };
  handle.onpointermove = (event) => {
    if (drag?.pointer !== event.pointerId) return;
    drag.y = event.clientY;
    const list = drag.row.parentElement;
    const rows = [...list.children];
    const next = rows.findIndex((row) => drag.y < row.getBoundingClientRect().bottom);
    drag.to = next < 0 ? rows.length - 1 : next;
    rows.forEach((row, i) => row.classList.toggle('drag-target', i === drag.to && i !== index));
    if (drag.y < 75) window.scrollBy(0, -20);
    if (drag.y > window.innerHeight - 105) window.scrollBy(0, 20);
  };
  const stop = (event) => {
    if (drag?.pointer !== event.pointerId) return;
    for (const row of drag.row.parentElement.children) row.classList.remove('drag-source', 'drag-target');
    const to = drag.to;
    drag = null;
    if (event.type === 'pointerup' && index !== to) void Promise.resolve(move(index, to)).catch(report);
  };
  handle.onpointerup = handle.onpointercancel = handle.onlostpointercapture = stop;
  return handle;
}

async function songMenu(track, list, index) {
  const choices = [
    ['next', '次に再生'], ['later', '後で再生'], ['playlist', 'プレイリストに追加'],
    ['edit', '情報を編集'], ['cut', 'カット編集'],
  ];
  if (list) choices.push(['exclude', 'プレイリストから除外']);
  choices.push(['delete', 'ライブラリから削除'], ['', 'キャンセル']);
  const action = await ask({ title: track.title, choices });
  if (action === 'next' || action === 'later') player.add(track.id, action === 'next');
  if (action === 'playlist') await addToPlaylist([track.id]);
  if (action === 'edit') await editTrack(track);
  if (action === 'cut') openDetail('cut', track.id);
  if (action === 'exclude') {
    await storage.changePlaylist(list.id, (entry) => ({ ...entry, tracks: entry.tracks.filter((_, i) => i !== index) }));
    await refreshLibrary();
  }
  if (action === 'delete') await removeTracks([track.id]);
}

async function editTrack(track) {
  const content = el('div', '', 'edit-fields');
  const fields = [['title', '曲名'], ['artist', 'アーティスト'], ['album', 'アルバム']].map(([key, label]) => {
    const row = el('label', label, 'field');
    const input = Object.assign(el('input'), { value: track[key] || '', maxLength: 1024, required: key === 'title' });
    row.append(input);
    content.append(row);
    return [key, input];
  });
  const values = await ask({ title: '情報を編集', content,
    readValue: () => fields[0][1].value.trim() && Object.fromEntries(fields.map(([key, input]) => [key, input.value.trim()])),
    choices: [['save', '保存'], ['', 'キャンセル']] });
  if (!values) return;
  await storage.updateTrack(track.id, values);
  await refreshLibrary();
}

async function renameArtist(artist) {
  if (renamingArtist) return;
  renamingArtist = true;
  try {
    const name = await askName('アーティスト名を変更', artist);
    if (!name || name === artist) return;

    let result = await storage.renameArtist(artist, name);
    while (result.needsConfirmation) {
      const { count } = result;
      const answer = await ask({ title: 'アーティストをまとめる', text: `${name}にまとめます（${count}曲）`,
        choices: [['merge', 'まとめる'], ['', 'キャンセル']] });
      if (!answer) return;
      result = await storage.renameArtist(artist, name, count);
    }
    if (!result.count) throw new Error('変更するアーティストの曲が見つかりません。');

    const currentRoute = parseRoute();
    if (currentRoute.view === 'artist' && currentRoute.id === artist) {
      history.replaceState(history.state, '', '#artist/' + encodeURIComponent(name));
      activeRecord = name;
    }
    await refreshLibrary();
  } finally { renamingArtist = false; }
}

async function removeTracks(ids) {
  const answer = await ask({ title: 'ライブラリから削除', text: `${ids.length}曲を削除します。プレイリストからも除外されます。`, choices: actionConfirm });
  if (!answer) return;
  await storage.deleteTracks(ids);
  selecting = false;
  selected.clear();
  await refreshLibrary();
  player.removeTracks(new Set(ids));
  if (!player.current && activeView === 'player') closeDetail('player');
}

function renderPlayer() {
  const track = player.current;
  $('mini-player').hidden = !track;
  document.body.classList.toggle('has-mini', !!track && !$('bottom-bar').hidden);
  if (!track) { playingKey = null; return; }
  const active = player.playing && !player.preview;
  for (const id of ['play-toggle', 'mini-toggle']) {
    const control = $(id);
    if (control.dataset.playing !== String(active)) {
      control.dataset.playing = active;
      control.replaceChildren(icon(active ? 'pause' : 'play'));
      control.setAttribute('aria-label', active ? '停止' : '再生');
    }
  }
  const key = JSON.stringify([track.id, track.title, track.artist]);
  if (playingKey !== key) {
    playingKey = key;
    $('mini-art').replaceChildren(artwork(track));
    $('player-art').replaceChildren(artwork(track));
    $('playing-title').textContent = $('mini-title').textContent = track.title;
    $('playing-artist').textContent = $('mini-artist').textContent = artistName(track);
  }
  $('shuffle').setAttribute('aria-pressed', String(player.shuffle));
  $('repeat').setAttribute('aria-pressed', String(player.repeat !== 'off'));
  $('shuffle-state').textContent = `シャッフル：${player.shuffle ? 'オン' : 'オフ'}`;
  $('repeat-state').textContent = `リピート：${repeatLabels[player.repeat]}`;
  $('repeat-one').hidden = player.repeat !== 'one';
  if (activeView === 'player') renderPlayQueue();
}

function renderPlayQueue() {
  const upcoming = player.entries.slice(player.index + 1);
  const list = $('play-queue');
  const key = JSON.stringify(upcoming.map((entry) => {
    const track = byId.get(entry.trackId);
    return [entry.key, track?.title, track?.artist];
  }));
  if (list.dataset.entries === key) return;
  list.dataset.entries = key;
  $('queue-empty').hidden = !!upcoming.length;
  list.replaceChildren(...upcoming.map((entry, index) => {
    const track = byId.get(entry.trackId);
    const row = el('li', '', 'row queue-row');
    const title = track?.title || '曲が見つかりません';
    const remove = button('除外', () => player.removeUpcoming(index));
    remove.setAttribute('aria-label', `${title}を再生待ちから除外`);
    row.append(artwork(track), rowLabel(title, track ? artistName(track) : ''),
      reorderHandle(`${title}を再生待ちで並べ替え`, index, (from, to) => player.move(from, to)), remove);
    return row;
  }));
}

function renderTime(position, duration, raw) {
  if (activeView === 'cut') { editor.onTime(raw); return; }
  const seek = $('seek');
  if (!pendingSeek) {
    seek.max = duration;
    seek.value = position;
  }
  $('played-time').textContent = formatTime(position);
  $('remaining-time').textContent = '−' + formatTime(duration - position);
}

function renderConnection() {
  $('pair-form').hidden = !!registered;
  $('youtube-tools').hidden = !registered;
  $('folder-tools').hidden = !registered;
  $('connection').textContent = connectionMessage || (registered ? 'パソコンに接続中…' : 'PC転送を登録してください。');
  $('connection').dataset.connected = String(!!connected);
  $('station-reconnect').hidden = !replaced;
  for (const control of document.querySelectorAll('#youtube-tools form button')) control.disabled = !connected;
  $('station-gap').disabled = !connected;
  const setting = $('registered');
  const displayName = registered?.name === 'iPhoneステーション' ? 'PC転送' : registered?.name;
  setting.replaceChildren(el('span', displayName || 'パソコンは未登録です。'));
  if (registered) {
    setting.append(button('解除', async () => {
      const value = await ask({ title: 'パソコンの登録を解除', text: '再び接続するには、PC転送の番号で登録してください。',
        choices: [['forget', '解除'], ['', 'キャンセル']] });
      if (!value) return;
      results = null;
      transfers.clear();
      client.forget();
      location.hash = 'discover';
    }));
  }
}

$('station-reconnect').onclick = () => client.reconnectHere();

function capacityText(value) {
  if (!Number.isFinite(value)) return '不明';
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  return `${(value / 1024 ** 2).toFixed(1)} MB`;
}

async function capacity() {
  const estimate = await navigator.storage?.estimate?.().catch(() => null);
  $('capacity').textContent = estimate ? `使用中 ${capacityText(estimate.usage)} ／ 上限の目安 ${capacityText(estimate.quota)}` :
    `曲の合計 ${capacityText(tracks.reduce((sum, track) => sum + track.size, 0))}`;
}

async function search(action, args) {
  const request = ++resultRequest;
  $('search-status').textContent = action === 'search' ? '検索中…' : '曲を確認しています…';
  results = null;
  renderResults();
  try {
    const value = await client.request(action, args);
    if (request !== resultRequest) return;
    results = value;
    resultSelection = new Set();
    $('search-status').textContent = value.entries.length ? (value.playlist ? value.title || 'プレイリスト' : '') : '曲が見つかりませんでした。';
    renderResults();
  } catch (error) {
    if (request === resultRequest) $('search-status').textContent = error.message;
    log(error.message);
  }
}

async function enqueue(entries) {
  if (!entries.length) return;
  const queued = await client.request('enqueue', { entries: entries.map(({ id, title }) => ({ id, title })) });
  for (const job of queued) {
    if (!jobs.some((item) => item.id === job.id)) jobs.push(job);
    resultSelection.delete(job.youtubeId);
  }
  renderJobs();
  renderResults();
}

function renderResults() {
  const list = $('search-results');
  const tools = $('result-actions');
  if (!results) { list.replaceChildren(); tools.replaceChildren(); return; }
  const ready = new Set(tracks.map((track) => track.youtubeId).filter(Boolean));
  const busy = new Set(jobs.filter((job) => job.status !== 'sent').map((job) => job.youtubeId).filter(Boolean));
  const available = results.entries.filter((entry) => !ready.has(entry.id) && !busy.has(entry.id));
  const key = JSON.stringify([results.entries.map((entry) => entry.id), [...ready], [...busy], !!connected]);
  if (list.dataset.results !== key || !list.children.length) {
    list.dataset.results = key;
    list.replaceChildren(...results.entries.map((entry) => {
      const row = el('li', '', 'row result-row');
      const thumb = el('span', '', 'result-thumb');
      if (entry.thumbnail) {
        const image = el('img');
        image.alt = '';
        image.loading = 'lazy';
        image.referrerPolicy = 'no-referrer';
        image.src = entry.thumbnail;
        image.onerror = () => thumb.replaceChildren(icon('note'));
        thumb.append(image);
      } else thumb.append(icon('note'));
      const details = rowLabel(entry.title, [entry.channel, entry.duration ? formatTime(entry.duration) : ''].filter(Boolean).join(' · '));
      if (results.playlist && !ready.has(entry.id) && !busy.has(entry.id)) {
        const label = el('label', '', 'row check');
        const input = Object.assign(el('input'), { type: 'checkbox', checked: resultSelection.has(entry.id) });
        input.onchange = () => { if (input.checked) resultSelection.add(entry.id); else resultSelection.delete(entry.id); renderResults(); };
        label.append(input, thumb, details);
        row.append(label);
      } else row.append(thumb, details);
      if (ready.has(entry.id) || busy.has(entry.id)) row.append(el('small', ready.has(entry.id) ? '追加済み' : '依頼済み', 'trailing'));
      else {
        const add = button('', () => enqueue([entry]), 'icon-button');
        add.setAttribute('aria-label', `${entry.title}を追加`);
        add.append(icon('plus'));
        add.disabled = !connected;
        row.append(add);
      }
      return row;
    }));
  }
  tools.replaceChildren();
  if (!results.playlist || !available.length) return;
  const selection = available.filter((entry) => resultSelection.has(entry.id));
  const addSelected = button(`選択した${selection.length}曲を追加`, () => enqueue(selection), 'primary');
  addSelected.disabled = !connected || !selection.length;
  const all = button('すべて追加', () => enqueue(available), 'action');
  all.disabled = !connected;
  tools.append(addSelected, all);
}

function sizeText(value) {
  return value >= 1024 ** 2 ? `${(value / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(value / 1024))} KB`;
}

async function loadFolder({ announce = false } = {}) {
  if (!connected || folderLoading) return;
  folderLoading = true;
  if (announce) $('folder-status').textContent = '一覧を読み込んでいます…';
  renderFolder();
  try {
    folderEntries = await client.request('list');
    const ids = new Set(folderEntries.map((entry) => entry.id));
    for (const id of folderSelection) if (!ids.has(id)) folderSelection.delete(id);
    $('folder-status').textContent = folderEntries.length ? '' : '音楽フォルダに受け取れる曲はありません。';
  } catch (error) {
    $('folder-status').textContent = error.message;
    log(error.message);
  } finally {
    folderLoading = false;
    renderFolder();
  }
}

// The station copies each requested file before it answers, so large requests go in small batches.
const receiveBatch = 20;

async function receiveFolder(entries) {
  if (!entries.length || folderReceiving) return;
  folderReceiving = true;
  let count = 0;
  try {
    renderFolder();
    for (let start = 0; start < entries.length; start += receiveBatch) {
      const batch = entries.slice(start, start + receiveBatch);
      if (entries.length > receiveBatch) $('folder-status').textContent = `パソコンに依頼しています（${start}/${entries.length}曲）…`;
      const queued = await client.request('receive', { ids: batch.map((entry) => entry.id) });
      for (const job of queued) if (!jobs.some((item) => item.id === job.id)) jobs.push(job);
      for (const entry of batch) folderSelection.delete(entry.id);
      count += queued.length;
      renderJobs();
    }
    $('folder-status').textContent = count ? `${count}曲をパソコンに依頼しました。取得状況に進み具合が出ます。` : '選んだ曲はすでに依頼済みです。';
  } catch (error) {
    $('folder-status').textContent = count ? `${count}曲を依頼した後に中断しました。${error.message}` : error.message;
    throw error;
  } finally {
    folderReceiving = false;
    renderFolder();
  }
}

const folderLabel = (folder) => folder ? folder.split('/').join(' / ') : 'フォルダ直下';

function renderFolder() {
  const list = $('folder-files');
  const tools = $('folder-actions');
  $('folder-refresh').disabled = !connected || folderLoading;
  if (!connected || !folderEntries) { list.replaceChildren(); tools.replaceChildren(); return; }
  const saved = new Set(tracks.map((track) => track.originalName).filter(Boolean));
  const busy = new Set(jobs.filter((job) => job.status !== 'sent' && job.folderFileId).map((job) => job.folderFileId));
  const state = (entry) => busy.has(entry.id) ? '依頼済み' : saved.has(entry.name) ? '受け取り済み' : entry.sent ? '送信済み' : '';
  const available = folderEntries.filter((entry) => !state(entry));
  const groups = new Map();
  for (const entry of folderEntries) {
    if (!groups.has(entry.folder)) groups.set(entry.folder, []);
    groups.get(entry.folder).push(entry);
  }
  // With a few folders every list is open; a whole library starts folded and only opened folders build their rows.
  const isOpen = (folder) => folderOpen.get(folder) ?? groups.size <= 3;
  const key = JSON.stringify([folderEntries.map((entry) => [entry.id, state(entry)]), [...folderSelection],
    [...groups.keys()].filter(isOpen), folderReceiving]);
  if (list.dataset.files !== key || !list.children.length) {
    list.dataset.files = key;
    list.replaceChildren(...Array.from(groups, ([folder, files]) => {
      const group = el('details', '', 'folder-group');
      const waiting = files.filter((entry) => !state(entry));
      const summary = el('summary');
      summary.append(el('span', folderLabel(folder), 'folder-name'),
        el('span', waiting.length ? `${files.length}曲・未受け取り${waiting.length}曲` : `${files.length}曲`, 'trailing'));
      group.append(summary);
      group.open = isOpen(folder);
      group.ontoggle = () => {
        if (group.open === isOpen(folder)) return;
        folderOpen.set(folder, group.open);
        renderFolder();
      };
      if (!group.open) return group;
      const take = button(`このフォルダを受け取る（${waiting.length}曲）`, () => receiveFolder(waiting), 'action');
      take.disabled = !waiting.length || folderReceiving;
      const rows = el('ul', '', 'group');
      rows.append(...files.map((entry) => {
        const row = el('li', '', 'row result-row');
        const status = state(entry);
        const details = rowLabel(entry.name, [sizeText(entry.size), status].filter(Boolean).join(' · '));
        if (status === '依頼済み') {
          row.append(details);
          return row;
        }
        const label = el('label', '', 'row check');
        const input = Object.assign(el('input'), { type: 'checkbox', checked: folderSelection.has(entry.id) });
        input.onchange = () => { if (input.checked) folderSelection.add(entry.id); else folderSelection.delete(entry.id); renderFolder(); };
        label.append(input, details);
        const add = button('', () => receiveFolder([entry]), 'icon-button');
        add.setAttribute('aria-label', `${entry.name}を受け取る`);
        add.disabled = folderReceiving;
        add.append(icon('plus'));
        row.append(label, add);
        return row;
      }));
      group.append(take, rows);
      return group;
    }));
  }
  const selection = folderEntries.filter((entry) => folderSelection.has(entry.id) && state(entry) !== '依頼済み');
  const addSelected = button(`選択した${selection.length}曲を受け取る`, () => receiveFolder(selection), 'primary');
  addSelected.disabled = !selection.length || folderReceiving;
  const all = button(`すべて受け取る（未受け取り${available.length}曲）`, () => receiveFolder(available), 'action');
  all.disabled = !available.length || folderReceiving;
  tools.replaceChildren(addSelected, all);
}

$('folder-refresh').onclick = () => void loadFolder({ announce: true });

function renderJobs() {
  const rows = [...jobs].reverse().map((job) => {
    const progress = transfers.get(job.id);
    const captions = { waiting: '取得待ち', running: `パソコンで取得中 ${job.percent}%`, error: job.error || '取得に失敗しました。',
      ready: progress ? `転送中 ${progress.percent}%` : job.transferFailures ?
        `再試行待ち（${job.transferFailures}/3回失敗）` : '送信待ち', sent: job.skipped ? '完了（重複をスキップ）' : '完了' };
    const row = el('li', '', 'row station-row');
    row.dataset.job = job.id;
    row.append(rowLabel(job.title, captions[job.status]));
    if (['error', 'ready'].includes(job.status)) {
      for (const [action, text] of [['retry', '再試行'], ['remove', '削除']]) {
        const control = button(text, () => client.request(action, { id: job.id }));
        control.disabled = !connected;
        row.append(control);
      }
    }
    return row;
  });
  const list = $('jobs');
  const key = rows.map((row) => row.outerHTML).join('');
  if (list.dataset.jobs !== key) { list.dataset.jobs = key; list.replaceChildren(...rows); }
}

function renderPending() {
  $('pending-section').hidden = !pending.length;
  $('pending-list').replaceChildren(...pending.map((track) => {
    const row = el('li', '', 'row station-row');
    const label = rowLabel(track.title, `${Math.floor(track.savedBytes / track.size * 100)}% 保存済み。同じファイルで再開できます。`);
    row.append(label, button('削除', async () => {
      const result = await ask({ title: '途中の曲を削除しますか？', text: track.title, choices: actionConfirm });
      if (!result) return;
      await storage.deleteTracks([track.id]);
      await refreshLibrary();
    }));
    return row;
  }));
}

async function importFiles(files) {
  localAwake++;
  keepAwake();
  let added = 0;
  let skipped = 0;
  const errors = [];
  try {
    for (const file of files) {
      let writer;
      try {
        const info = storage.localMetadata(file);
        writer = await storage.beginImport(info, { allowDuplicate });
        if (writer.skipped) { skipped++; continue; }
        for (let offset = writer.offset; offset < file.size; offset += PART_SIZE) {
          const end = Math.min(file.size, offset + PART_SIZE);
          $('import-status').textContent = `${file.name} を保存中 ${Math.floor(end / file.size * 100)}%`;
          await writer.addPart(file.slice(offset, end, info.type));
        }
        await writer.finish();
        added++;
        try {
          const duration = await readAudioDuration(file.slice(0, file.size, info.type));
          if (duration) {
            await storage.updateTrack(writer.id, { duration });
            await waveformFor({ id: writer.id }, duration, file);
          }
        } catch (error) { log(`音声の長さまたは波形を確認できませんでした。 ${error.message}`); }
      } catch (error) {
        const message = storage.errorMessage(error);
        errors.push(message);
        log(message);
      } finally { writer?.close?.(); }
    }
  } finally {
    localAwake--;
    keepAwake();
    $('import-status').textContent = `追加 ${added}曲、スキップ ${skipped}曲。${errors.length ? ' ' + errors.join(' / ') : ''}`;
    await changedLibrary();
  }
}

for (const tab of $('library-tabs').children) {
  tab.onclick = () => {
    setPreference('mode', tab.dataset.library);
    selecting = false;
    selected.clear();
    renderLibrary();
  };
}
$('library-search').oninput = renderLibrary;
$('pair-form').onsubmit = (event) => {
  event.preventDefault();
  client.pair($('pair-code').value, $('device-name').value.trim());
};
function youtubeAddress(value) {
  const hostname = /^(?:https?:\/\/)?(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)(?:[/?#]|$)/i;
  if (!hostname.test(value)) return '';
  const url = /^https?:\/\//i.test(value) ? value : 'https://' + value;
  try {
    if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'].includes(new URL(url).hostname)) return url;
  } catch { /* treat other input as keywords */ }
  return '';
}

$('search-form').onsubmit = (event) => {
  event.preventDefault();
  const query = $('youtube-query').value.trim();
  const url = youtubeAddress(query);
  if (url) void search('resolve', { url });
  else if (query) void search('search', { query });
};
$('paste-url').onclick = async () => {
  try { $('youtube-query').value = (await navigator.clipboard.readText()).trim(); }
  catch { $('search-status').textContent = '入力欄を長押しして URL を貼り付けてください。'; }
  $('youtube-query').focus();
};
$('import-button').onclick = () => {
  choosingFiles = true;
  $('import-files').click();
};
$('import-files').oncancel = () => { choosingFiles = false; };
$('import-files').onchange = () => {
  const files = [...$('import-files').files];
  $('import-files').value = '';
  choosingFiles = false;
  if (files.length) void importFiles(files).catch(report);
};
$('skip-duplicates').checked = preferences.skipDuplicates;
$('skip-duplicates').onchange = () => setPreference('skipDuplicates', $('skip-duplicates').checked);
$('station-gap').onchange = async () => {
  try { await client.request('gap', { gap: $('station-gap').value }); }
  catch (error) { $('station-gap').value = gap; report(error); }
};
$('mini-open').onclick = () => openDetail('player');
for (const id of ['mini-toggle', 'play-toggle']) $(id).onclick = () => player.toggle();
for (const id of ['mini-next', 'next']) $(id).onclick = () => player.next();
$('previous').onclick = () => player.previous();
$('shuffle').onclick = () => { player.toggleShuffle(); showPlaybackStatus($('shuffle-state').textContent); };
$('repeat').onclick = () => { player.cycleRepeat(); showPlaybackStatus($('repeat-state').textContent); };
$('seek').oninput = () => { pendingSeek = true; $('played-time').textContent = formatTime($('seek').value); };
$('seek').onchange = () => { pendingSeek = false; player.seek($('seek').value); };
for (const id of ['player', 'cut']) {
  $(id + '-back').onclick = (event) => { event.preventDefault(); closeDetail(id); };
}
window.addEventListener('hashchange', () => { void route().catch(report); });
window.addEventListener('popstate', () => { void route().catch(report); });
navigator.storage?.persist?.().catch((error) => log(error.message));
watchForUpdates(() => (
  player.playing || player.loading || activeView === 'cut' ||
  choosingFiles || localAwake > 0 || client.receiving || storage.hasActiveImports() || client.pairing || renamingArtist
), log);

async function init() {
  await refreshLibrary();
  void storage.migrateArtwork(log).catch((error) => log(storage.errorMessage(error)));
  initialized = true;
  $('startup-status').hidden = true;
  await player.restore();
  await route();
  client.ensure();
}
void init().catch((error) => { $('startup-status').textContent = 'アプリを開けませんでした。'; report(error); });
