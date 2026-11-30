import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { ReaderSettings, SyncSettings, TtsSettings, UpdateSettings } from '../types';

interface SettingsState {
  reader: ReaderSettings;
  tts: TtsSettings;
  sync: SyncSettings;
  update: UpdateSettings;
  setReader: (patch: Partial<ReaderSettings>) => void;
  setTts: (patch: Partial<TtsSettings>) => void;
  setSync: (patch: Partial<SyncSettings>) => void;
  setUpdate: (patch: Partial<UpdateSettings>) => void;
  reset: () => void;
}

export const defaultReader: ReaderSettings = {
  theme: 'paper',
  fontSize: 18,
  lineHeight: 1.85,
  paragraphGap: 0.7,
  weight: 400,
  fontFamily: 'serif',
  padding: 22,
  pageMode: 'simulate',
  brightness: 1,
  autoScroll: true,
  immersive: false,
};

export const defaultTts: TtsSettings = {
  provider: 'offline',
  nativeEngine: '',
  nativeVoice: '',
  rate: 1,
  pitch: 1,
  onlineBaseUrl: 'https://api.openai.com/v1',
  onlineApiKey: '',
  onlineModel: 'tts-1',
  onlineVoice: 'alloy',
  preferLocalVoice: true,
  keepAwake: true,
  onlineFallback: true,
  onlineTimeoutMs: 8000,
  onlineRetryLimit: 2,
};

export const defaultSync: SyncSettings = {
  provider: 'none',
  url: 'https://dav.jianguoyun.com/dav/',
  account: '',
  password: '',
  auto: false,
};

export const defaultUpdate: UpdateSettings = {
  autoCheck: true,
  intervalHours: 24,
  wifiOnly: true,
  sourceUrl: '',
};

export const useSettings = create<SettingsState>()(
  persist(
    (set) => ({
      reader: defaultReader,
      tts: defaultTts,
      sync: defaultSync,
      update: defaultUpdate,
      setReader: (patch) => set((s) => ({ reader: { ...s.reader, ...patch } })),
      setTts: (patch) => set((s) => ({ tts: { ...s.tts, ...patch } })),
      setSync: (patch) => set((s) => ({ sync: { ...s.sync, ...patch } })),
      setUpdate: (patch) => set((s) => ({ update: { ...s.update, ...patch } })),
      reset: () => set({ reader: defaultReader, tts: defaultTts, sync: defaultSync, update: defaultUpdate }),
    }),
    {
      name: 'readaloud-settings',
      version: 7,
      // 逐版本补齐缺失字段，避免读出来是 undefined：
      // v1 只有 serif/sans，v2 加了沉浸式，v3 加了字体/翻页，
      // v4 去掉 Edge、加了云同步与字体包，v5 加了完全离线语音配置与云端更新配置，
      // v6（1.8.0）恢复在线可选：native→offline、edge→offline、无效在线配置回落 offline、补 3 个新字段
      // v7（1.9.0）移除句间/段落/标点停顿配置，清理旧持久化的残留字段
      migrate: (persisted, version) => {
        const state = persisted as Partial<SettingsState> | undefined;
        if (!state) return undefined as unknown as SettingsState;
        const tts = { ...defaultTts, ...(state.tts ?? {}) } as TtsSettings & {
          edgeVoice?: string;
          gapMs?: number;
          pauseScale?: number;
          paragraphGapMs?: number;
        };
        // v7：删除已下线的停顿配置项，避免旧数据残留
        delete tts.gapMs;
        delete tts.pauseScale;
        delete tts.paragraphGapMs;
        const rawProvider = String(tts.provider ?? '');
        // Edge 引擎已移除；native 是 legacy 别名 —— 二者都归一为 offline
        if (rawProvider === 'edge' || rawProvider === 'native' || rawProvider === '') {
          tts.provider = 'offline';
        } else if (rawProvider === 'online' || rawProvider === 'auto') {
          // v1.7 的「无条件 online→native」改为：合法在线配置保留，缺 Key / 地址才回落
          const hasKey = typeof tts.onlineApiKey === 'string' && tts.onlineApiKey.trim().length > 0;
          const hasUrl = typeof tts.onlineBaseUrl === 'string' && tts.onlineBaseUrl.trim().length > 0;
          if (!hasKey || !hasUrl) tts.provider = 'offline';
          else tts.provider = rawProvider as 'online' | 'auto';
        } else {
          tts.provider = 'offline';
        }
        delete tts.edgeVoice;
        // 新字段兜底：老数据里即便显式写了 undefined 也要补默认值
        tts.onlineFallback = tts.onlineFallback !== false;
        tts.onlineTimeoutMs =
          Number.isFinite(tts.onlineTimeoutMs) && tts.onlineTimeoutMs > 0 ? tts.onlineTimeoutMs : 8000;
        tts.onlineRetryLimit =
          Number.isFinite(tts.onlineRetryLimit) && tts.onlineRetryLimit > 0 ? tts.onlineRetryLimit : 2;
        return {
          ...state,
          reader: { ...defaultReader, ...(state.reader ?? {}) },
          tts,
          sync: { ...defaultSync, ...(state.sync ?? {}) },
          update: { ...defaultUpdate, ...(state.update ?? {}) },
        } as SettingsState;
      },
    },
  ),
);
