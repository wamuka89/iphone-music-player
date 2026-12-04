export function watchForUpdates(isBusy, log) {
  const workers = navigator.serviceWorker;
  if (!workers) return;

  let controller = workers.controller;
  let pending = false;
  let reloadTimer;
  let reloading = false;
  let registration;
  let updating = false;

  function reloadWhenIdle(delay = 0) {
    if (!pending || reloading || document.hidden || reloadTimer !== undefined) return;
    reloadTimer = setTimeout(() => {
      reloadTimer = undefined;
      if (document.hidden) return;
      if (isBusy() || document.querySelector('dialog[open]')) {
        reloadWhenIdle(500);
        return;
      }
      reloading = true;
      location.reload();
    }, delay);
  }

  async function checkForUpdates() {
    if (!registration || updating) return;
    updating = true;
    try { await registration.update(); }
    catch (error) { if (navigator.onLine) log('Service Workerの更新確認：' + error.message); }
    finally { updating = false; }
  }

  workers.addEventListener('controllerchange', () => {
    const next = workers.controller;
    if (!next || next === controller) return;
    // The first worker claim follows an online page load.
    if (controller) pending = true;
    controller = next;
    reloadWhenIdle();
  });

  function resume() {
    if (document.hidden) return;
    reloadWhenIdle();
    void checkForUpdates();
  }
  document.addEventListener('visibilitychange', resume);
  window.addEventListener('pageshow', (event) => { if (event.persisted) resume(); });

  workers.register('./sw.js').then((value) => {
    registration = value;
    void checkForUpdates();
    return workers.ready;
  }).then(() => log('オフライン起動の準備ができました。'))
    .catch((error) => log('Service Worker：' + error.message));
}
