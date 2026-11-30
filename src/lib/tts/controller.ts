import type { Book, FallbackState, SpeakBreakpoint, SpeakPosition, TtsChannel, TtsSettings } from '../../types';
import { resolveProvider } from '../../types';
import { saveBreakpoint } from '../db';
import type { SpeakResult, TtsEngine } from './engine';
import { WebSpeechEngine } from './webSpeech';
import { OnlineTtsEngine } from './online';
import { reasonOf, fallbackMessage, isOnlineConfigValid } from './fallback';
import { ReadAloud, isNative } from './native';
import { buildChapterQueue, positionToIndex, indexToPosition, type Utterance } from './queue';

export interface PlayerState {
  bookId: string | null;
  playing: boolean;
  preparing: boolean;
  chapterIndex: number;
  paragraphIndex: number;
  sentenceIndex: number;
  currentText: string;
  chapterTitle: string;
  /** 【兼容保留】宿主通道，旧 UI 判断不变：原生后台朗读 / 浏览器内置 */
  mode: 'native' | 'web';
  /** 【v1.8 新增】当前实际播放通道 */
  channel: TtsChannel;
  /** 【v1.8 新增】当前句是否在线音色 */
  onlineActive: boolean;
  /** 【v1.8 新增】降级状态 */
  fallback: FallbackState;
  error: string | null;
}

type Listener = (state: PlayerState) => void;
type SentenceListener = (u: Utterance) => void;
type ChapterEndListener = (chapterIndex: number) => void;
type NoticeListener = (msg: string) => void;

const emptyFallback = (): FallbackState => ({ active: false, reason: null, count: 0, sessionLocked: false });

const initialState: PlayerState = {
  bookId: null,
  playing: false,
  preparing: false,
  chapterIndex: 0,
  paragraphIndex: 0,
  sentenceIndex: 0,
  currentText: '',
  chapterTitle: '',
  mode: 'web',
  channel: 'web',
  onlineActive: false,
  fallback: emptyFallback(),
  error: null,
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * 朗读调度器（单例）。
 *
 * v1.8 核心约束：
 * - 默认 `provider='offline'` 时，`selectChannel()` 只返回 native / web，
 *   离线路径一行不改、零网络语音请求。
 * - 在线只在「前台 + 配置有效 + 未锁定」时启用；失败采用**会话级通道切换**，
 *   当前句 index 不变交给离线续读，绝不逐句混播。
 * - 句级定位统一走 `positionToIndex()` / `indexToPosition()` / 原生 `seek({index})`。
 */
export class SpeechController {
  private state: PlayerState = { ...initialState, fallback: emptyFallback() };
  private listeners = new Set<Listener>();
  private sentenceListeners = new Set<SentenceListener>();
  private chapterEndListeners = new Set<ChapterEndListener>();
  private noticeListeners = new Set<NoticeListener>();

  private book: Book | null = null;
  private queue: Utterance[] = [];
  private index = 0;

  private webEngine = new WebSpeechEngine();
  private onlineEngine: OnlineTtsEngine | null = null;
  private settings: TtsSettings | null = null;

  /** 递增令牌：每次 stop/pause/seek 都让旧循环作废 */
  private token = 0;
  private nativeReady = false;
  private nativeBound = false;
  private playing = false;

  /** 前台/后台感知；后台一律离线 */
  private foreground = true;
  /** 本次会话是否因降级/后台交接而强制离线（避免自动抢回在线） */
  private sessionOffline = false;
  private backgroundLocked = false;
  private fallback: FallbackState = emptyFallback();

  /** 当前会话断点快照 + 1s 节流写入 */
  private breakpoint: SpeakBreakpoint | null = null;
  private lastFlushAt = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  getState(): PlayerState {
    return this.state;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }

  onSentence(fn: SentenceListener): () => void {
    this.sentenceListeners.add(fn);
    return () => this.sentenceListeners.delete(fn);
  }

  onChapterEnd(fn: ChapterEndListener): () => void {
    this.chapterEndListeners.add(fn);
    return () => this.chapterEndListeners.delete(fn);
  }

  /** 一次性提示（降级、后台命令被拒等），UI 用它弹 toast */
  onNotice(fn: NoticeListener): () => void {
    this.noticeListeners.add(fn);
    return () => this.noticeListeners.delete(fn);
  }

  private notify(msg: string) {
    this.noticeListeners.forEach((fn) => fn(msg));
  }

  private emit(patch: Partial<PlayerState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn(this.state));
  }

  private emitSentence(u: Utterance) {
    this.sentenceListeners.forEach((fn) => fn(u));
  }

  // ---------------- 引擎与设置 ----------------

  applySettings(settings: TtsSettings) {
    this.settings = settings;
    if (isOnlineConfigValid(settings)) {
      const cfg = {
        baseUrl: settings.onlineBaseUrl,
        apiKey: settings.onlineApiKey,
        model: settings.onlineModel || 'tts-1',
        voice: settings.onlineVoice || 'alloy',
        timeoutMs: settings.onlineTimeoutMs,
      };
      if (this.onlineEngine) this.onlineEngine.updateConfig(cfg);
      else this.onlineEngine = new OnlineTtsEngine(cfg);
    }
    this.emit({ channel: this.selectChannel(), mode: this.pickMode() });
  }

  private pickMode(): PlayerState['mode'] {
    // 兼容旧 UI：宿主通道只反映原生/浏览器，与在线增强无关
    return isNative() && this.nativeReady ? 'native' : 'web';
  }

  private offlineChannel(): TtsChannel {
    return isNative() && this.nativeReady ? 'native' : 'web';
  }

  /**
   * 通道决策。会话级，不是逐句级。
   * 任何一条不满足就回离线；离线分支与 v1.7.1 完全等价。
   */
  selectChannel(): TtsChannel {
    const provider = resolveProvider(this.settings?.provider);
    const offline = this.offlineChannel();
    if (provider === 'offline') return offline;
    if (!this.foreground || this.backgroundLocked) return offline;
    if (this.sessionOffline || this.fallback.sessionLocked) return offline;
    if (!this.settings || !isOnlineConfigValid(this.settings)) return offline;
    if (!this.onlineEngine) return offline;
    return 'online';
  }

  /** 用户主动重播 / 点读 / 主动切章才恢复在线机会；自动切章不调用 */
  private resetForUserAction() {
    if (!this.sessionOffline && !this.backgroundLocked && !this.fallback.sessionLocked) return;
    this.sessionOffline = false;
    this.backgroundLocked = false;
    this.fallback = emptyFallback();
    this.emit({ fallback: { ...this.fallback } });
  }

  /**
   * 预热原生 TTS，缩短首句延迟。
   * 仅在原生环境且尚未就绪时初始化，避免重复唤醒后台服务。
   */
  async warmup(): Promise<void> {
    if (isNative() && !this.nativeReady) {
      try {
        const res = await ReadAloud.initialize();
        this.nativeReady = res.available;
        if (this.nativeReady) await this.bindNativeEvents();
      } catch {
        this.nativeReady = false;
      }
    }
    this.emit({ mode: this.pickMode(), channel: this.selectChannel() });
  }

  private async bindNativeEvents() {
    if (this.nativeBound) return;
    this.nativeBound = true;

    await ReadAloud.addListener('progress', (d) => {
      const u = this.queue[d.index];
      if (!u) return;
      this.index = d.index;
      this.emit({
        paragraphIndex: u.paragraphIndex,
        sentenceIndex: u.sentenceIndex,
        currentText: u.text,
        onlineActive: false,
      });
      this.emitSentence(u);
      this.flushBreakpoint(false);
    });

    await ReadAloud.addListener('state', (d) => {
      this.playing = d.playing;
      this.emit({ playing: d.playing });
    });

    await ReadAloud.addListener('finished', () => {
      void this.advanceChapterFromNative();
    });

    await ReadAloud.addListener('error', (d) => {
      this.emit({ error: d.message, playing: false });
    });

    // v1.8：Android 12+ 后台启动前台服务被拒，给出可感知提示
    await ReadAloud.addListener('commandRejected', (d) => {
      // 提示与「重试」入口由 App.tsx 直接订阅 native.ts 的同名事件处理
      this.emit({ error: d?.reason || '后台启动朗读被系统拦截' });
    });
  }

  private async haltEngines() {
    await this.webEngine.stop().catch(() => undefined);
    if (this.onlineEngine) await this.onlineEngine.stop().catch(() => undefined);
  }

  // ---------------- 播放控制 ----------------

  async start(book: Book, pos: SpeakPosition) {
    this.book = book;
    this.resetForUserAction();
    this.token++;
    await this.haltEngines();
    await this.warmup();
    await this.loadChapter(pos.chapterIndex, pos);

    if (this.selectChannel() === 'native') {
      await this.playNative();
    } else {
      this.playing = true;
      this.emit({
        playing: true,
        onlineActive: this.selectChannel() === 'online',
        channel: this.selectChannel(),
      });
      void this.loop(this.token);
    }
  }

  /** 仅定位不播放（切换书籍、点章节），不会写断点 */
  async locate(book: Book, pos: SpeakPosition) {
    this.book = book;
    this.token++;
    await this.haltEngines();
    await this.loadChapter(pos.chapterIndex, pos);
    this.playing = false;
    this.emit({ playing: false, onlineActive: false });
  }

  async play() {
    if (!this.book || this.playing) return;
    this.resetForUserAction();
    const ch = this.selectChannel();
    if (ch === 'native') {
      await this.playNative();
      return;
    }
    this.playing = true;
    this.emit({ playing: true, error: null, channel: ch, onlineActive: ch === 'online' });
    this.token++;
    void this.loop(this.token);
  }

  private async playNative() {
    try {
      if (!this.settings) return;
      this.token++;
      await ReadAloud.play({
        rate: this.settings.rate,
        pitch: this.settings.pitch,
        voice: this.settings.nativeVoice || undefined,
        engine: this.settings.nativeEngine || undefined,
        keepAwake: this.settings.keepAwake !== false,
        pauseScale: this.settings.pauseScale ?? 1,
        paragraphGapMs: this.settings.paragraphGapMs ?? 320,
      });
      this.playing = true;
      this.emit({ playing: true, error: null, onlineActive: false, channel: 'native' });
    } catch (err) {
      this.emit({ error: (err as Error).message, playing: false });
    }
  }

  async pause() {
    this.token++;
    this.playing = false;
    if (this.state.channel === 'native' && this.state.mode === 'native') {
      await ReadAloud.pause().catch(() => undefined);
    } else {
      await this.haltEngines();
    }
    this.emit({ playing: false, onlineActive: false });
    this.flushBreakpoint(true);
  }

  async toggle() {
    if (this.playing) await this.pause();
    else await this.play();
  }

  async stop() {
    this.token++;
    this.playing = false;
    await this.haltEngines();
    if (this.state.mode === 'native' || this.state.channel === 'native') {
      await ReadAloud.stop().catch(() => undefined);
    }
    this.emit({ playing: false, currentText: '', onlineActive: false });
    this.flushBreakpoint(true);
  }

  async nextSentence() {
    if (this.state.channel === 'native' && this.state.mode === 'native') {
      await ReadAloud.next().catch(() => undefined);
      const s = await ReadAloud.getState().catch(() => null);
      if (s) this.index = s.index;
      return;
    }
    this.token++;
    const wasPlaying = this.playing;
    await this.haltEngines();
    this.index = Math.min(this.index + 1, Math.max(0, this.queue.length - 1));
    this.publishIndex();
    if (wasPlaying) await this.play();
  }

  async prevSentence() {
    if (this.state.channel === 'native' && this.state.mode === 'native') {
      await ReadAloud.prev().catch(() => undefined);
      const s = await ReadAloud.getState().catch(() => null);
      if (s) this.index = s.index;
      return;
    }
    this.token++;
    const wasPlaying = this.playing;
    await this.haltEngines();
    this.index = Math.max(this.index - 1, 0);
    this.publishIndex();
    if (wasPlaying) await this.play();
  }

  async nextChapter() {
    if (!this.book) return;
    const next = this.state.chapterIndex + 1;
    if (next >= this.book.chapters.length) return;
    await this.jumpToChapter(next, 0);
  }

  async prevChapter() {
    if (!this.book) return;
    const prev = this.state.chapterIndex - 1;
    if (prev < 0) return;
    await this.jumpToChapter(prev, 0);
  }

  async jumpToChapter(chapterIndex: number, paragraphIndex = 0) {
    if (!this.book) return;
    this.resetForUserAction();
    const wasPlaying = this.playing;
    this.token++;
    await this.haltEngines();
    await this.loadChapter(chapterIndex, { chapterIndex, paragraphIndex, sentenceIndex: 0 });
    if (wasPlaying) await this.play();
  }

  /**
   * 句级点读定位：构造的 SpeakPosition 三元组是唯一定位键。
   * 未播放则自动开始，播放中无缝切句；跨章先 loadChapter。
   */
  async seekTo(pos: SpeakPosition): Promise<void> {
    if (!this.book) return;
    this.resetForUserAction();
    this.token++;
    await this.haltEngines();
    await this.warmup();

    const chapterChanged = pos.chapterIndex !== this.state.chapterIndex;
    if (chapterChanged) {
      await this.loadChapter(pos.chapterIndex, pos);
    } else {
      this.index = Math.min(Math.max(0, positionToIndex(this.queue, pos)), Math.max(0, this.queue.length - 1));
      const u = this.queue[this.index];
      this.emit({
        chapterIndex: pos.chapterIndex,
        paragraphIndex: u?.paragraphIndex ?? pos.paragraphIndex,
        sentenceIndex: u?.sentenceIndex ?? pos.sentenceIndex,
        currentText: u?.text ?? '',
        onlineActive: false,
      });
      if (u) this.emitSentence(u);
      this.flushBreakpoint(false);
    }

    const ch = this.selectChannel();
    if (ch === 'native') {
      if (!chapterChanged) await ReadAloud.seek({ index: this.index }).catch(() => undefined);
      // 未播则 start、在播则让原生服务从该句重新发声
      await this.playNative();
      return;
    }

    this.playing = true;
    this.emit({ playing: true, error: null, channel: ch, onlineActive: ch === 'online' });
    void this.loop(this.token);
  }

  // ---------------- 前后台 / 断点 ----------------

  setAppForeground(active: boolean): void {
    this.foreground = active;
    if (!active) {
      void this.onBackground();
      return;
    }
    // 回前台不自动抢回在线：backgroundLocked 由用户主动重播/点读解除
    this.emit({ channel: this.selectChannel() });
  }

  /** 在线音频走 WebView，锁屏后不可靠：交给原生离线服务从当前句接管 */
  async onBackground(): Promise<void> {
    const wasOnline = this.state.channel === 'online' || this.state.onlineActive;
    if (!wasOnline) {
      this.flushBreakpoint(true);
      return;
    }

    this.backgroundLocked = true;
    this.sessionOffline = true;
    await this.onlineEngine?.stop().catch(() => undefined);
    this.emit({ onlineActive: false });

    if (isNative() && this.nativeReady) {
      // 同章重新投递队列并定位到当前句，再交给原生服务续读
      const pos = indexToPosition(this.queue, this.index) ?? {
        chapterIndex: this.state.chapterIndex,
        paragraphIndex: 0,
        sentenceIndex: 0,
      };
      await this.loadChapter(pos.chapterIndex, pos);
      await this.playNative();
    } else {
      // 浏览器：退回 Web Speech，前台页面仍在时可继续，锁屏由系统自行挂起
      this.token++;
      if (this.playing) void this.loop(this.token);
    }
    this.emit({ channel: this.selectChannel() });
    this.flushBreakpoint(true);
  }

  /** 当前会话的句级断点快照（未开始朗读时返回 null） */
  getBreakpoint(): SpeakBreakpoint | null {
    return this.breakpoint ? { ...this.breakpoint, position: { ...this.breakpoint.position } } : null;
  }

  /**
   * 写句级断点。默认 1s 节流；pause/stop/切后台/读完 force 立即落盘。
   * 节流期间安排一次尾调用，保证最后一次位置不丢。
   */
  private flushBreakpoint(force = false): void {
    if (!this.book) return;
    const now = Date.now();
    if (!force && now - this.lastFlushAt < 1000) {
      if (!this.flushTimer) {
        const delay = Math.max(0, 1000 - (now - this.lastFlushAt));
        this.flushTimer = setTimeout(() => {
          this.flushTimer = null;
          this.flushBreakpoint(true);
        }, delay);
      }
      return;
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const u = this.queue[this.index];
    if (!u) return;
    this.lastFlushAt = now;
    const bp: SpeakBreakpoint = {
      bookId: this.book.id,
      position: { chapterIndex: u.chapterIndex, paragraphIndex: u.paragraphIndex, sentenceIndex: u.sentenceIndex },
      updatedAt: now,
    };
    this.breakpoint = bp;
    void saveBreakpoint(bp).catch(() => undefined);
  }

  /** 在线失败 → 会话级切离线，从当前句续读，index 不变 */
  private async handleOnlineFailure(err: unknown, token: number): Promise<void> {
    const reason = reasonOf(err);
    const count = this.fallback.count + 1;
    const limit = this.settings?.onlineRetryLimit ?? 2;
    this.fallback = { active: true, reason, count, sessionLocked: count >= limit };
    this.sessionOffline = true;

    const msg = fallbackMessage(reason);
    this.emit({ fallback: { ...this.fallback }, error: msg, onlineActive: false });
    this.notify(msg);

    await this.onlineEngine?.stop().catch(() => undefined);

    if (!this.settings?.onlineFallback) {
      // 用户关闭自动降级：暂停，提示手动处理
      this.token++;
      this.playing = false;
      this.emit({ playing: false, channel: this.offlineChannel() });
      return;
    }

    if (token !== this.token) return;
    const ch = this.offlineChannel();
    this.emit({ channel: ch, mode: this.pickMode() });

    // 当前句交给离线通道继续；index 不变，进度不回退
    if (ch === 'native') {
      const pos = indexToPosition(this.queue, this.index) ?? {
        chapterIndex: this.state.chapterIndex,
        paragraphIndex: 0,
        sentenceIndex: 0,
      };
      await this.loadChapter(pos.chapterIndex, pos);
      if (token !== this.token) return;
      await this.playNative();
    } else {
      void this.loop(this.token);
    }
  }

  // ---------------- 内部 ----------------

  private async loadChapter(chapterIndex: number, pos: SpeakPosition) {
    if (!this.book) return;
    this.emit({ preparing: true });
    this.queue = buildChapterQueue(this.book, chapterIndex);
    this.index = positionToIndex(this.queue, pos);
    const title = this.book.chapters[chapterIndex]?.title ?? '';

    // 每段首句在队列中的下标，原生据此在段首追加段落停顿
    const paragraphStarts: number[] = [];
    let currentPara = -1;
    this.queue.forEach((u, i) => {
      if (u.paragraphIndex !== currentPara) {
        paragraphStarts.push(i);
        currentPara = u.paragraphIndex;
      }
    });

    this.emit({
      bookId: this.book.id,
      chapterIndex,
      paragraphIndex: pos.paragraphIndex,
      sentenceIndex: pos.sentenceIndex,
      chapterTitle: title,
      currentText: this.queue[this.index]?.text ?? '',
      preparing: false,
      onlineActive: false,
      channel: this.selectChannel(),
    });

    if (this.state.mode === 'native' && this.queue.length) {
      await ReadAloud.loadQueue({
        queue: this.queue.map((u) => u.text),
        startIndex: this.index,
        title: this.book.title,
        subtitle: title,
        paragraphStarts,
      }).catch((err) => this.emit({ error: (err as Error).message }));
    }
  }

  private publishIndex() {
    const u = this.queue[this.index];
    if (!u) return;
    this.emit({
      paragraphIndex: u.paragraphIndex,
      sentenceIndex: u.sentenceIndex,
      currentText: u.text,
      onlineActive: false,
    });
    this.emitSentence(u);
    this.flushBreakpoint(false);
  }

  private async loop(token: number) {
    while (this.playing && token === this.token) {
      const u = this.queue[this.index];
      if (!u) {
        const advanced = await this.advanceChapterFromJs(token);
        if (!advanced) {
          this.playing = false;
          this.emit({ playing: false, currentText: '' });
          this.flushBreakpoint(true);
        }
        return;
      }

      this.emitSentence(u);
      const engine = this.pickEngine();
      const usingOnline = !!this.onlineEngine && engine === this.onlineEngine;
      this.emit({
        currentText: u.text,
        paragraphIndex: u.paragraphIndex,
        sentenceIndex: u.sentenceIndex,
        onlineActive: usingOnline,
        channel: usingOnline ? 'online' : this.offlineChannel(),
      });
      if (!engine) {
        this.playing = false;
        this.emit({ playing: false, error: '没有可用的语音引擎' });
        return;
      }

      let result: SpeakResult = 'done';
      try {
        if (usingOnline) await engine.prepare();
        result = await engine.speak({
          text: u.text,
          rate: this.settings?.rate ?? 1,
          pitch: this.settings?.pitch ?? 1,
          voice: usingOnline
            ? this.settings?.onlineVoice || undefined
            : this.currentVoice(),
        });
        if (usingOnline) {
          // 预取下一句，失败被引擎内部吞掉，不影响主流程
          const next = this.queue[this.index + 1];
          if (next && this.onlineEngine) void this.onlineEngine.prefetch(next.text);
        }
      } catch (err) {
        if (usingOnline) {
          await this.handleOnlineFailure(err, token);
          return;
        }
        this.playing = false;
        this.emit({ playing: false, error: (err as Error).message || '语音朗读失败' });
        return;
      }

      if (token !== this.token || !this.playing || result === 'cancelled') return;

      const prevParagraph = u.paragraphIndex;
      this.index++;
      this.flushBreakpoint(false);
      if (this.index >= this.queue.length) {
        await this.advanceChapterFromJs(token);
        return;
      }
      // 段落切换时给更长的自然停顿，句内用较短间隔
      const nextU = this.queue[this.index];
      const crossParagraph = nextU && nextU.paragraphIndex !== prevParagraph;
      const gap = crossParagraph
        ? Math.max(this.settings?.gapMs ?? 180, this.settings?.paragraphGapMs ?? 320)
        : (this.settings?.gapMs ?? 0);
      if (gap) await sleep(gap);
    }
  }

  /** 当前引擎该用哪个离线音色 */
  private currentVoice(): string | undefined {
    return this.settings?.nativeVoice || undefined;
  }

  private pickEngine(): TtsEngine | null {
    const ch = this.selectChannel();
    if (ch === 'online' && this.onlineEngine) return this.onlineEngine;
    // 离线路径：JS 循环只走浏览器内置离线语音；原生朗读由 playNative 处理
    return this.webEngine;
  }

  /** 一章读完，自动接下一章（不恢复在线，避免抖动） */
  private async advanceChapterFromJs(token: number): Promise<boolean> {
    if (!this.book) return false;
    const next = this.state.chapterIndex + 1;
    this.chapterEndListeners.forEach((fn) => fn(this.state.chapterIndex));
    this.flushBreakpoint(true);
    if (next >= this.book.chapters.length) return false;

    this.queue = buildChapterQueue(this.book, next);
    this.index = 0;
    const title = this.book.chapters[next].title;
    this.emit({ chapterIndex: next, chapterTitle: title, paragraphIndex: 0, sentenceIndex: 0 });
    if (this.playing && token === this.token) {
      if (this.settings?.gapMs) await sleep(Math.max(600, this.settings.gapMs));
    }
    return true;
  }

  /** 设置页试听：优先在线音色，失败则回退离线，不进入播放队列 */
  async preview(text: string): Promise<void> {
    await this.warmup();
    const s = this.settings;

    if (this.selectChannel() === 'online' && this.onlineEngine) {
      try {
        await this.onlineEngine.prepare();
        await this.onlineEngine.speak({
          text,
          rate: s?.rate ?? 1,
          pitch: s?.pitch ?? 1,
          voice: s?.onlineVoice || undefined,
        });
        return;
      } catch (err) {
        const reason = reasonOf(err);
        this.notify(fallbackMessage(reason));
        await this.onlineEngine.stop().catch(() => undefined);
      }
    }

    // 离线朗读：原生壳里必须交给系统 TTS 服务念；
    // WebView 没有 speechSynthesis，之前落 Web Speech 必然报「当前环境不支持语音朗读」。
    if (isNative() && this.nativeReady) {
      await ReadAloud.preview({
        text,
        rate: s?.rate ?? 1,
        pitch: s?.pitch ?? 1,
        voice: s?.nativeVoice || undefined,
        engine: s?.nativeEngine || undefined,
      });
      return;
    }

    await this.webEngine.prepare();
    await this.webEngine.speak({
      text,
      rate: s?.rate ?? 1,
      pitch: s?.pitch ?? 1,
      voice: s?.nativeVoice || undefined,
    });
  }

  /** 从后台返回时，把原生服务的真实状态同步回 UI */
  async syncFromNative(): Promise<void> {
    if (this.state.mode !== 'native') return;
    const s = await ReadAloud.getState().catch(() => null);
    if (!s) return;
    this.playing = s.playing;
    this.index = s.index;
    this.emit({ playing: s.playing });
    this.publishIndex();
    this.flushBreakpoint(false);
  }

  private async advanceChapterFromNative() {
    if (!this.book) return;
    const next = this.state.chapterIndex + 1;
    this.chapterEndListeners.forEach((fn) => fn(this.state.chapterIndex));
    this.flushBreakpoint(true);
    if (next >= this.book.chapters.length) {
      this.playing = false;
      this.emit({ playing: false });
      return;
    }
    await this.loadChapter(next, { chapterIndex: next, paragraphIndex: 0, sentenceIndex: 0 });
    await this.playNative();
  }
}

export const speechController = new SpeechController();
