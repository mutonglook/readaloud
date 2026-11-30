/** 一本书解析后的统一结构：TXT 与 EPUB 都归一到 chapters[].paragraphs[] */
export interface Chapter {
  /** 章节稳定 id，用于进度定位 */
  id: string;
  title: string;
  paragraphs: string[];
}

/** 支持的电子书格式：纯文本系与 EPUB/PDF */
export type BookFormat = 'txt' | 'epub' | 'html' | 'md' | 'docx' | 'fb2' | 'pdf';

export interface Book {
  id: string;
  title: string;
  author: string;
  format: BookFormat;
  /** 封面 dataURL，可缺省 */
  cover?: string;
  chapters: Chapter[];
  totalChars: number;
  addedAt: number;
}

/** 书架列表用的轻量索引，不加载正文 */
export interface BookMeta {
  id: string;
  title: string;
  author: string;
  format: BookFormat;
  cover?: string;
  chapterCount: number;
  totalChars: number;
  addedAt: number;
  lastReadAt?: number;
}

export interface ReadingProgress {
  bookId: string;
  chapterIndex: number;
  paragraphIndex: number;
  /** 章内百分比，用于快速跳转定位 */
  percent: number;
  updatedAt: number;
}

export type ThemeId = 'white' | 'paper' | 'eye' | 'parchment' | 'night';

/**
 * 阅读字体：
 * - serif / sans / kai / fangsong 走系统字体栈
 * - pack 走内置的 10 款开源字体包（按需下载）
 * - custom 走用户自己导入的字体文件
 */
export type FontId = 'serif' | 'sans' | 'kai' | 'fangsong' | 'pack' | 'custom';

/**
 * 翻页方式：
 * - slide    平移（整页横向滑动）
 * - cover    覆盖（新页从右侧压过来，旧页不动）
 * - simulate 仿真（旧页绕左侧书脊做 3D 翻转，露出新页）
 * - none     无动画
 * - flow     上下滚动
 */
export type PageMode = 'slide' | 'cover' | 'simulate' | 'none' | 'flow';

export interface ReaderSettings {
  theme: ThemeId;
  fontSize: number;
  lineHeight: number;
  /** 段间距，单位 em */
  paragraphGap: number;
  /** 字重 */
  weight: number;
  fontFamily: FontId;
  /** fontFamily === 'custom' 时使用的字体名 */
  customFont?: string;
  /** fontFamily === 'pack' 时使用的开源字体包 id */
  fontPack?: string;
  /** 左右页边距，单位 px */
  padding: number;
  /** 翻页方式 */
  pageMode: PageMode;
  /** 屏幕亮度 0.4 ~ 1 */
  brightness: number;
  /** 朗读高亮跟随滚动 */
  autoScroll: boolean;
  /** 沉浸式全屏：隐藏状态栏与导航栏 */
  immersive: boolean;
}

/** 书架视图：网格 / 列表 */
export type ShelfView = 'grid' | 'list';

/**
 * 朗读模式。
 * - `offline`：默认，行为与 v1.7.1 完全一致，零网络语音请求。
 * - `native`：legacy 别名，等价于 `offline`（老数据迁移时归一）。
 * - `online`：前台在线音色增强，失败自动降级离线。
 * - `auto`：与 online 同策略，供未来自动探测使用（P2）。
 */
export type TtsProvider = 'offline' | 'native' | 'online' | 'auto';

/** 会话实际播放通道（controller 内部决策结果） */
export type TtsChannel = 'native' | 'web' | 'online';

/** 在线失败原因，与 `TtsError.code` 一一对应 */
export type TtsFallbackReason =
  | 'network'
  | 'timeout'
  | 'auth'
  | 'http4xx'
  | 'http5xx'
  | 'playback'
  | 'no-voice';

/** 会话降级状态机快照 */
export interface FallbackState {
  /** 当前是否已降级到离线 */
  active: boolean;
  /** 最近一次降级原因 */
  reason: TtsFallbackReason | null;
  /** 本次会话在线失败累计次数 */
  count: number;
  /** 达阈值后本次会话锁定离线，不再尝试在线 */
  sessionLocked: boolean;
}

export interface TtsSettings {
  provider: TtsProvider;
  /** 指定系统语音引擎包名，空 = 系统当前默认引擎 */
  nativeEngine: string;
  /** 离线音色 id，空 = 系统默认 */
  nativeVoice: string;
  rate: number;
  pitch: number;
  /** 在线语音字段：OpenAI 兼容 /v1/audio/speech，用户自配 Key（v1.8 重新暴露） */
  onlineBaseUrl: string;
  onlineApiKey: string;
  onlineModel: string;
  onlineVoice: string;
  /** 每段朗读间隔，毫秒 */
  gapMs: number;
  /** 句内标点停顿强度 0.6 ~ 1.6，越大停顿越明显（自然度） */
  pauseScale: number;
  /** 段落之间的额外停顿，毫秒 */
  paragraphGapMs: number;
  /** 优先选用本地离线音色，避免系统返回需联网的音色 */
  preferLocalVoice: boolean;
  /** 朗读时保持屏幕常亮（后台朗读按需持有 WakeLock） */
  keepAwake: boolean;
  // —— v1.8.0 新增（旧数据由 migrate 补齐默认值）——
  /** 在线失败是否自动降级离线，默认 true */
  onlineFallback: boolean;
  /** 在线请求超时（毫秒），覆盖 fetch + play 准备阶段，默认 8000 */
  onlineTimeoutMs: number;
  /** 连续失败阈值，达到后本次会话锁定离线，默认 2 */
  onlineRetryLimit: number;
}

/** provider 归一：legacy `native` / undefined 一律视为 `offline` */
export function resolveProvider(provider: TtsProvider | string | undefined | null): 'offline' | 'online' | 'auto' {
  if (provider === 'online' || provider === 'auto') return provider;
  return 'offline';
}

/** 云端更新配置 */
export interface UpdateSettings {
  /** 是否自动检查更新 */
  autoCheck: boolean;
  /** 自动检查间隔（小时） */
  intervalHours: number;
  /** 仅 WiFi 下下载 */
  wifiOnly: boolean;
  /** 上次检查时间（毫秒时间戳） */
  lastCheckAt?: number;
  /** 用户忽略的版本，不再重复提示 */
  ignoredVersion?: string;
  /** 自定义更新源（GitHub releases API 地址），空 = 默认仓库 */
  sourceUrl: string;
}

/** 发现的新版本信息 */
export interface UpdateInfo {
  version: string;
  versionCode: number;
  changelog: string;
  downloadUrl: string;
  fileName: string;
  size: number;
  publishedAt: string;
  /** 是否需要强制更新（主版本不兼容） */
  mandatory: boolean;
}

/** 更新流程阶段 */
export type UpdateStage =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'installing'
  | 'installed'
  | 'error'
  | 'up-to-date'
  | 'unsupported';

export interface UpdateState {
  stage: UpdateStage;
  info: UpdateInfo | null;
  /** 0 ~ 100，检查/下载/安装通用进度 */
  progress: number;
  /** 阶段说明文字 */
  message: string;
  /** 错误码，便于分类提示 */
  errorCode?: 'network' | 'download' | 'install' | 'version' | 'unknown';
}

/** 云同步：目前只做 WebDAV 协议（坚果云 / 群晖 / Nextcloud 都支持） */
export interface SyncSettings {
  /** none = 关闭 */
  provider: 'none' | 'webdav';
  /** WebDAV 根地址，如 https://dav.jianguoyun.com/dav/ */
  url: string;
  account: string;
  password: string;
  /** 是否在每次读完一章后自动上传 */
  auto: boolean;
  /** 上次同步时间 */
  lastSyncAt?: number;
}

/** 朗读位置：章节 + 段落 + 句（唯一定位键，禁止退化为段落级） */
export interface SpeakPosition {
  chapterIndex: number;
  paragraphIndex: number;
  sentenceIndex: number;
}

/** 句级朗读断点，持久化到 IndexedDB（key = bookId） */
export interface SpeakBreakpoint {
  bookId: string;
  position: SpeakPosition;
  updatedAt: number;
}
