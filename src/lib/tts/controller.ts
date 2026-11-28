import type { Book, SpeakPosition, TtsSettings } from '../../types';
import type { SpeakResult, TtsEngine } from './engine';
import { WebSpeechEngine } from './webSpeech';
import { ReadAloud, isNative } from './native';
import { buildChapterQueue, positionToIndex, type Utterance } from './queue';

export interface PlayerState {
  bookId: string | null;
  playing: boolean;
  preparing: boolean;
  chapterIndex: number;
  paragraphIndex: number;
  sentenceIndex: number;
  currentText: string;
  chapterTitle: string;
  /** 当前模式：原生后台朗读 / 浏览器内置（v1.7 起朗读完全离线） */
  mode: 'native' | 'web';
  error: string | null;
}

type Listener = (state: PlayerState) => void;
type SentenceListener = (u: Utterance) => void;
type ChapterEndListener = (chapterIndex: number) => void;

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
  error: null,
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class SpeechController {
  private state: PlayerState = { ...initialState };
  private listeners = new Set<Listener>();
  private sentenceListeners = new Set<SentenceListener>();
  private chapterEndListeners = new Set<ChapterEndListener>();

  private book: Book | null = null;
  private queue: Utterance[] = [];
  private index = 0;

  private webEngine = new WebSpeechEngine();
  private settings: TtsSettings | null = null;

  /** 递增令牌：每次 stop/pause/seek 都让旧循环作废 */
  private token = 0;

  private nativeReady = false;
  private nativeBound = false;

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
    this.emit({ mode: this.pickMode() });
  }

  private pickMode(): PlayerState['mode'] {
    // v1.7 起朗读完全离线：原生壳用系统 TTS，浏览器用 Web Speech，均不经过网络。
    return isNative() && this.nativeReady ? 'native' : 'web';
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
    this.emit({ mode: this.pickMode() });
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
      });
      this.emitSentence(u);
    });

    await ReadAloud.addListener('state', (d) => {
      this.playing = d.playing; // eslint-disable-line
      this.emit({ playing: d.playing });
    });

    await ReadAloud.addListener('finished', () => {
      void this.advanceChapterFromNative();
    });

    await ReadAloud.addListener('error', (d) => {
      this.emit({ error: d.message, playing: false });
    });
  }

  private playing = false;

  // ---------------- 播放控制 ----------------

  async start(book: Book, pos: SpeakPosition) {
    this.book = book;
    this.token++;
    await this.warmup();
    await this.loadChapter(pos.chapterIndex, pos);

    if (this.state.mode === 'native') {
      await this.playNative();
    } else {
      this.playing = true;
      this.emit({ playing: true });
      void this.loop(this.token);
    }
  }

  /** 仅定位不播放（切换书籍、点章节） */
  async locate(book: Book, pos: SpeakPosition) {
    this.book = book;
    this.token++;
    await this.haltEngines();
    await this.loadChapter(pos.chapterIndex, pos);
    this.emit({ playing: false });
  }

  async play() {
    if (!this.book || this.playing) return;
    if (this.state.mode === 'native') {
      await this.playNative();
      return;
    }
    this.playing = true;
    this.emit({ playing: true, error: null });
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
      });
      this.playing = true;
      this.emit({ playing: true, error: null });
    } catch (err) {
      this.emit({ error: (err as Error).message, playing: false });
    }
  }

  async pause() {
    this.token++;
    this.playing = false;
    if (this.state.mode === 'native') {
      await ReadAloud.pause().catch(() => undefined);
    } else {
      await this.haltEngines();
    }
    this.emit({ playing: false });
  }

  async toggle() {
    if (this.playing) await this.pause();
    else await this.play();
  }

  async stop() {
    this.token++;
    this.playing = false;
    await this.haltEngines();
    if (this.state.mode === 'native') await ReadAloud.stop().catch(() => undefined);
    this.emit({ playing: false, currentText: '' });
  }

  private async haltEngines() {
    await this.webEngine.stop().catch(() => undefined);
  }

  async nextSentence() {
    if (this.state.mode === 'native') {
      await ReadAloud.next().catch(() => undefined);
      const s = await ReadAloud.getState().catch(() => null);
      if (s) this.index = s.index;
      return;
    }
    this.token++;
    const wasPlaying = this.playing;
    await this.haltEngines();
    this.index = Math.min(this.index + 1, this.queue.length - 1);
    this.publishIndex();
    if (wasPlaying) await this.play();
  }

  async prevSentence() {
    if (this.state.mode === 'native') {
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
    const wasPlaying = this.playing;
    this.token++;
    await this.haltEngines();
    await this.loadChapter(chapterIndex, { chapterIndex, paragraphIndex, sentenceIndex: 0 });
    if (wasPlaying) await this.play();
  }

  // ---------------- 内部 ----------------

  private async loadChapter(chapterIndex: number, pos: SpeakPosition) {
    if (!this.book) return;
    this.emit({ preparing: true });
    this.queue = buildChapterQueue(this.book, chapterIndex);
    this.index = positionToIndex(this.queue, pos);
    const title = this.book.chapters[chapterIndex]?.title ?? '';
    this.emit({
      bookId: this.book.id,
      chapterIndex,
      paragraphIndex: pos.paragraphIndex,
      sentenceIndex: pos.sentenceIndex,
      chapterTitle: title,
      currentText: this.queue[this.index]?.text ?? '',
      preparing: false,
    });

    if (this.state.mode === 'native' && this.queue.length) {
      await ReadAloud.loadQueue({
        queue: this.queue.map((u) => u.text),
        startIndex: this.index,
        title: this.book.title,
        subtitle: title,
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
    });
    this.emitSentence(u);
  }

  private async loop(token: number) {
    while (this.playing && token === this.token) {
      const u = this.queue[this.index];
      if (!u) {
        const advanced = await this.advanceChapterFromJs(token);
        if (!advanced) {
          this.playing = false;
          this.emit({ playing: false, currentText: '' });
        }
        return;
      }

      this.emitSentence(u);
      this.emit({ currentText: u.text, paragraphIndex: u.paragraphIndex, sentenceIndex: u.sentenceIndex });

      const engine = this.pickEngine();
      if (!engine) {
        this.playing = false;
        this.emit({ playing: false, error: '没有可用的语音引擎' });
        return;
      }

      let result: SpeakResult = 'done';
      try {
        result = await engine.speak({
          text: u.text,
          rate: this.settings?.rate ?? 1,
          pitch: this.settings?.pitch ?? 1,
          voice: this.currentVoice(),
        });
      } catch (err) {
        this.playing = false;
        this.emit({ playing: false, error: (err as Error).message || '语音朗读失败' });
        return;
      }

      if (token !== this.token || !this.playing || result === 'cancelled') return;

      const prevParagraph = u.paragraphIndex;
      this.index++;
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
    // v1.7 起 JS 循环只走浏览器内置离线语音；原生朗读由 playNative 处理。
    return this.webEngine;
  }

  /** 一章读完，自动接下一章 */
  private async advanceChapterFromJs(token: number): Promise<boolean> {
    if (!this.book) return false;
    const next = this.state.chapterIndex + 1;
    this.chapterEndListeners.forEach((fn) => fn(this.state.chapterIndex));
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

  /** 设置页试听：用当前离线引擎念一小段，不进入播放队列 */
  async preview(text: string): Promise<void> {
    await this.warmup();
    const s = this.settings;

    // 离线朗读：原生壳里必须交给系统 TTS 服务念。
    // WebView 没有 speechSynthesis，之前这一步落在 Web Speech 上，必然报「当前环境不支持语音朗读」。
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
  }

  private async advanceChapterFromNative() {
    if (!this.book) return;
    const next = this.state.chapterIndex + 1;
    this.chapterEndListeners.forEach((fn) => fn(this.state.chapterIndex));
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
