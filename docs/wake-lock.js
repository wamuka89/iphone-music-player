export class ScreenAwake {
  constructor(video, log) {
    Object.assign(this, { video, log });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.release();
      else void this.acquire();
    });
  }

  setActive(active) {
    if (this.active === active) return;
    this.active = active;
    if (active) void this.acquire();
    else this.release();
  }

  get visibleAndActive() {
    return this.active && !document.hidden;
  }

  async acquire() {
    if (!this.visibleAndActive || this.lock || this.requesting) return;
    this.requesting = true;
    try {
      if (!navigator.wakeLock) throw new Error('Screen Wake Lock を利用できません。');
      const lock = await navigator.wakeLock.request('screen');
      if (!this.visibleAndActive) {
        await lock.release();
        return;
      }
      if (lock.released) throw new Error('Screen Wake Lock が解除されました。');
      this.lock = lock;
      this.stopVideo();
      this.log('画面の消灯防止を開始しました。');
      lock.addEventListener('release', () => {
        if (this.lock !== lock) return;
        this.lock = null;
        void this.playFallback();
      }, { once: true });
    } catch (error) {
      if (this.visibleAndActive) {
        this.log(`画面の消灯防止：${error.message}`);
        void this.playFallback();
      }
    } finally {
      this.requesting = false;
    }
  }

  async playFallback() {
    if (!this.visibleAndActive || this.lock) return;
    try {
      this.clip ??= fetch(new URL('./wake-lock.mp4', import.meta.url)).then(async (response) => {
        if (!response.ok) throw new Error('予備の動画を読み込めません。');
        return URL.createObjectURL(await response.blob());
      }).catch((error) => {
        this.clip = null;
        throw error;
      });
      const url = await this.clip;
      if (!this.visibleAndActive || this.lock) return;
      if (this.video.src !== url) this.video.src = url;
      this.video.muted = true;
      await this.video.play();
      if (this.visibleAndActive && !this.lock) this.log('消灯防止用の動画を再生しました。');
    } catch (error) {
      if (this.visibleAndActive && !this.lock) this.log(`消灯防止用の動画を再生できません：${error.name}`);
    }
  }

  stopVideo() {
    if (!this.video.hasAttribute('src')) return;
    this.video.pause();
    this.video.removeAttribute('src');
    this.video.load();
  }

  release() {
    this.stopVideo();
    const lock = this.lock;
    this.lock = null;
    if (lock) void lock.release().catch((error) => this.log(error.message));
  }
}
