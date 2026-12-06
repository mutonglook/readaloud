import type { SpeakRequest, SpeakResult, TtsEngine } from './engine';
import { TtsError } from './engine';

/** 默认准备阶段超时（毫秒），覆盖 fetch + play() 调用，不限制实际播放时长 */
const DEFAULT_TIMEOUT_MS = 8000;

export interface OnlineConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  voice: string;
  /** 准备阶段超时（毫秒）。0 / 缺省回退到 8000 */
  timeoutMs?: number;
}

/**
 * 在线 AI 语音：OpenAI 兼容的 /v1/audio/speech 接口。
 * 兼容 OpenAI、硅基流动、火山/智谱等提供同协议的网关。
 *
 * v1.8：
 * - 所有网络/HTTP/播放失败统一抛 `TtsError`，由 controller 侧降级状态机分类处理；
 * - `timeoutMs` 只覆盖「取音频 + audio.play() 开始播放」的准备阶段，
 *   一旦播放真正开始就撤掉定时器，实际朗读多久都不受限制；
 * - `stop()` 属于主动取消，正在 pending 的 speak 仍按契约 resolve('cancelled')。
 */
export class OnlineTtsEngine implements TtsEngine {
  readonly kind = 'online' as const;
  private audio: HTMLAudioElement | null = null;
  private currentUrl: string | null = null;
  private prefetched = new Map<string, Blob>();
  private abort: AbortController | null = null;
  /** stop() 时主动取消 pending 的 speak（避免等待永远不来的 onpause） */
  private cancelPending: (() => void) | null = null;
  private stopping = false;

  constructor(private config: OnlineConfig) {}

  updateConfig(config: OnlineConfig) {
    this.config = config;
    this.prefetched.clear();
  }

  async prepare(): Promise<void> {
    if (!this.config.apiKey) throw new TtsError('请先在设置中填写在线语音的 API Key', 'auth');
    if (!this.config.baseUrl) throw new TtsError('请先在设置中填写在线语音接口地址', 'auth');
  }

  /** 预取下一句，减少句间停顿；预取失败绝不打断主流程 */
  async prefetch(text: string, rate = 1): Promise<void> {
    // 预取必须带上与 speak 相同的语速：fetchAudio 会把 rate 写进请求 body 的 speed，
    // 若预取固定用 1，用户语速≠1 时 speak 命中缓存就会拿到错误语速的音频。
    const key = this.cacheKey(text, rate);
    if (this.prefetched.has(key)) return;
    try {
      const blob = await this.fetchAudio(text, rate);
      this.prefetched.set(key, blob);
      // 只留最近 4 条，避免占用内存
      if (this.prefetched.size > 4) {
        const first = this.prefetched.keys().next().value;
        if (first) this.prefetched.delete(first);
      }
    } catch {
      /* 预取失败不打断主流程 */
    }
  }

  async speak(req: SpeakRequest): Promise<SpeakResult> {
    const controller = new AbortController();
    this.abort = controller;
    this.stopping = false;
    const configured = this.config.timeoutMs;
    const timeoutMs = typeof configured === 'number' && configured > 0 ? configured : DEFAULT_TIMEOUT_MS;

    return new Promise<SpeakResult>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (this.abort === controller) this.abort = null;
        if (this.cancelPending) this.cancelPending = null;
      };

      const dropAudio = () => {
        if (this.audio) {
          try {
            this.audio.pause();
            this.audio.src = '';
          } catch {
            /* 忽略已卸载的 audio 元素 */
          }
          this.audio = null;
        }
        this.revoke();
      };

      const done = (r: SpeakResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(r);
      };

      const fail = (err: TtsError) => {
        if (settled) return;
        settled = true;
        cleanup();
        dropAudio();
        reject(err);
      };

      // 失败时由 controller 直接取消，避免等待 audio 事件
      this.cancelPending = () => done('cancelled');

      timer = setTimeout(() => {
        controller.abort();
        fail(new TtsError('在线语音请求超时', 'timeout'));
      }, timeoutMs);

      const start = async () => {
        try {
          const key = this.cacheKey(req.text, req.rate);
          let blob = this.prefetched.get(key);
          if (!blob) blob = await this.fetchAudio(req.text, req.rate, controller.signal);
          else this.prefetched.delete(key);
          if (settled) return; // 已被 stop() 或超时取消

          const url = URL.createObjectURL(blob);
          this.currentUrl = url;
          const audio = new Audio(url);
          this.audio = audio;

          audio.onended = () => done('done');
          audio.onerror = () => {
            if (this.stopping) done('cancelled');
            else fail(new TtsError('在线音频播放失败', 'playback'));
          };
          audio.onpause = () => {
            if (this.stopping && audio.currentTime === 0) done('cancelled');
          };

          try {
            await audio.play();
          } catch (err) {
            if (this.stopping) {
              done('cancelled');
              return;
            }
            const detail = err instanceof Error ? err.message : String(err);
            fail(new TtsError(`在线音频播放失败：${detail}`.slice(0, 120), 'playback'));
            return;
          }

          // 播放已真正开始：撤掉准备阶段超时，实际朗读时长不设上限
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
        } catch (err) {
          if (settled) return;
          if (err instanceof TtsError) fail(err);
          else fail(new TtsError('在线语音请求失败，请检查网络', 'network'));
        }
      };

      void start();
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.abort?.abort();
    this.abort = null;
    // 先让 pending 的 speak 以 cancelled 结束，再停音频
    const cancel = this.cancelPending;
    if (cancel) cancel();
    if (this.audio) {
      try {
        this.audio.pause();
        this.audio.src = '';
      } catch {
        /* 忽略已卸载的 audio 元素 */
      }
      this.audio = null;
    }
    this.revoke();
  }

  dispose(): void {
    void this.stop();
    this.prefetched.clear();
  }

  private revoke() {
    if (this.currentUrl) {
      URL.revokeObjectURL(this.currentUrl);
      this.currentUrl = null;
    }
  }

  private cacheKey(text: string, rate: number) {
    return `${this.config.voice}|${this.config.model}|${rate}|${text}`;
  }

  private endpoint(): string {
    const base = this.config.baseUrl.trim().replace(/\/+$/, '');
    if (/\/audio\/speech$/.test(base)) return base;
    if (/\/v1$/.test(base)) return `${base}/audio/speech`;
    return `${base}/v1/audio/speech`;
  }

  private async fetchAudio(text: string, rate = 1, externalSignal?: AbortSignal): Promise<Blob> {
    let controller: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let signal = externalSignal;
    if (!signal) {
      controller = new AbortController();
      signal = controller.signal;
      const ms = typeof this.config.timeoutMs === 'number' && this.config.timeoutMs > 0
        ? this.config.timeoutMs
        : DEFAULT_TIMEOUT_MS;
      timer = setTimeout(() => controller?.abort(), ms);
    }

    try {
      let res: Response;
      try {
        res = await fetch(this.endpoint(), {
          method: 'POST',
          signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.config.apiKey}`,
          },
          body: JSON.stringify({
            model: this.config.model || 'tts-1',
            input: text,
            voice: this.config.voice || 'alloy',
            speed: Math.min(2, Math.max(0.5, rate)),
            response_format: 'mp3',
          }),
        });
      } catch (err) {
        const aborted = signal.aborted;
        const name = err instanceof Error ? err.name : '';
        if (aborted && name === 'AbortError') throw new TtsError('在线语音请求超时', 'timeout');
        if (aborted && !externalSignal) throw new TtsError('在线语音请求超时', 'timeout');
        throw new TtsError('在线语音请求失败，请检查网络', 'network');
      }

      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        if (res.status === 401 || res.status === 403) {
          throw new TtsError('在线语音鉴权失败，请检查 API Key', 'auth');
        }
        if (res.status >= 500) {
          throw new TtsError(`在线语音服务返回 ${res.status}`, 'http5xx');
        }
        throw new TtsError(`在线语音接口返回 ${res.status}：${detail.slice(0, 120)}`, 'http4xx');
      }

      try {
        return await res.blob();
      } catch (err) {
        throw new TtsError('在线语音音频读取失败', 'network');
      }
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
}
