/**
 * 云端更新编排器。
 * check → compare → prompt → download → install，统一进度与错误，
 * 所有阶段都通过 subscribe 推给 UI（useUpdate / UpdateSheet）。
 */
import type { UpdateSettings, UpdateInfo, UpdateState } from '../../types';
import { APP_VERSION, compareVersion, compatibilityIssue } from '../version';
import { checkLatest, UpdateSourceError } from './github';
import { ReadAloud, isNative } from '../tts/native';

type Listener = (state: UpdateState) => void;

const idle: UpdateState = { stage: 'idle', info: null, progress: 0, message: '' };

export class UpdateController {
  private state: UpdateState = { ...idle };
  private listeners = new Set<Listener>();
  private settings: UpdateSettings | null = null;
  private downloadListener: { remove: () => Promise<void> } | null = null;
  private busy = false;

  getState(): UpdateState {
    return this.state;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    fn(this.state);
    return () => this.listeners.delete(fn);
  }

  private emit(patch: Partial<UpdateState>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((fn) => fn(this.state));
  }

  applySettings(s: UpdateSettings) {
    this.settings = s;
  }

  /** 是否该自动检查：开关开启 + 距上次检查超过间隔 */
  shouldAutoCheck(): boolean {
    const s = this.settings;
    if (!s || !s.autoCheck) return false;
    const hours = Math.max(1, s.intervalHours || 24);
    const last = s.lastCheckAt ?? 0;
    return Date.now() - last >= hours * 3600 * 1000;
  }

  /** 标记已检查（由上层写入设置持久化） */
  markChecked(): number {
    const now = Date.now();
    if (this.settings) this.settings = { ...this.settings, lastCheckAt: now };
    return now;
  }

  /** 手动/自动检查最新版本 */
  async check(manual = false): Promise<UpdateInfo | null> {
    if (this.busy) return this.state.info;
    this.busy = true;
    this.emit({
      stage: 'checking',
      progress: 10,
      info: null,
      message: '正在检查新版本…',
      errorCode: undefined,
    });
    try {
      const info = await checkLatest(this.settings?.sourceUrl);
      this.markChecked();

      if (!info) {
        this.emit({ stage: 'up-to-date', progress: 100, message: `当前已是最新版本 v${APP_VERSION}` });
        this.busy = false;
        return null;
      }

      // 版本不匹配：主版本不同，给明确提示，不允许直接覆盖安装
      const issue = compatibilityIssue(APP_VERSION, info.version);
      if (issue) {
        this.emit({
          stage: 'unsupported',
          info,
          progress: 100,
          message: issue,
          errorCode: 'version',
        });
        this.busy = false;
        return info;
      }

      // 用户忽略过的版本不再提示（手动检查时仍然展示）
      if (!manual && this.settings?.ignoredVersion === info.version) {
        this.emit({ stage: 'up-to-date', progress: 100, message: `当前已是最新版本 v${APP_VERSION}` });
        this.busy = false;
        return null;
      }

      const cmp = compareVersion(info.version, APP_VERSION);
      if (cmp <= 0) {
        this.emit({ stage: 'up-to-date', progress: 100, message: `当前已是最新版本 v${APP_VERSION}` });
        this.busy = false;
        return null;
      }

      const sizeMb = info.size > 0 ? `（约 ${(info.size / 1048576).toFixed(1)} MB）` : '';
      this.emit({
        stage: 'available',
        info,
        progress: 100,
        message: `发现新版本 v${info.version}${sizeMb}`,
      });
      this.busy = false;
      return info;
    } catch (err) {
      const code = err instanceof UpdateSourceError ? err.code : 'unknown';
      const msg = err instanceof Error ? err.message : '检查更新失败';
      this.emit({
        stage: 'error',
        progress: 0,
        message: code === 'network' ? `${msg}，请检查网络后重试` : msg,
        errorCode: code,
      });
      this.busy = false;
      return null;
    }
  }

  /** 忽略当前版本，不再自动提示 */
  ignoreCurrent(): void {
    const v = this.state.info?.version;
    if (!v) return;
    if (this.settings) this.settings = { ...this.settings, ignoredVersion: v };
    this.emit({ stage: 'up-to-date', message: `已忽略 v${v} 的更新提示` });
  }

  /** 下载 APK，实时回传进度；非原生环境给出明确提示 */
  async download(): Promise<boolean> {
    const info = this.state.info;
    if (!info) return false;
    if (!isNative()) {
      this.emit({
        stage: 'error',
        errorCode: 'download',
        message: '当前是预览环境，无法下载安装包。请在手机 App 内操作。',
      });
      return false;
    }

    this.emit({ stage: 'downloading', progress: 0, message: '正在下载安装包…', errorCode: undefined });
    try {
      this.downloadListener = await ReadAloud.addListener('downloadProgress', (d) => {
        if (d.cancelled) {
          this.emit({ stage: 'available', progress: 0, message: '下载已取消' });
          return;
        }
        if (typeof d.progress === 'number') {
          this.emit({ stage: 'downloading', progress: d.progress, message: `下载中 ${d.progress}%` });
        }
      });

      const res = await ReadAloud.downloadApk({
        url: info.downloadUrl,
        fileName: info.fileName,
        wifiOnly: this.settings?.wifiOnly !== false,
      });
      this.lastDownloadPath = res.path;
      this.emit({
        stage: 'downloaded',
        progress: 100,
        message: `下载完成（${(res.size / 1048576).toFixed(1)} MB）`,
      });
      return true;
    } catch (err) {
      const raw = (err as Error).message || '下载失败';
      // 区分「取消」「非 WiFi」与真实中断，给出针对性提示
      const cancelled = /cancel|取消/i.test(raw);
      const noWifi = /WiFi/i.test(raw);
      this.emit({
        stage: cancelled ? 'available' : 'error',
        errorCode: 'download',
        progress: 0,
        message: cancelled
          ? '下载已取消'
          : noWifi
            ? raw
            : `${raw}，请检查网络后重试`,
      });
      return false;
    } finally {
      void this.downloadListener?.remove().catch(() => undefined);
      this.downloadListener = null;
    }
  }

  /** 取消下载 */
  async cancelDownload(): Promise<void> {
    if (this.state.stage !== 'downloading') return;
    try {
      await ReadAloud.cancelDownload();
      this.emit({ stage: 'available', progress: 0, message: '正在取消下载…' });
    } catch {
      // 取消失败不打断流程，等待下载回调
    }
  }

  /** 安装已下载的 APK；非原生环境无法安装 */
  async install(path?: string): Promise<boolean> {
    if (this.state.stage !== 'downloaded' && !path) {
      this.emit({ stage: 'error', errorCode: 'install', message: '请先下载安装包' });
      return false;
    }
    if (!isNative()) {
      this.emit({
        stage: 'error',
        errorCode: 'install',
        message: '当前是预览环境，无法安装 APK。请在手机 App 内操作。',
      });
      return false;
    }
    // path 由调用方从 download 结果透传；这里用事件缓存的地址兜底
    const target = path || this.lastDownloadPath;
    if (!target) {
      this.emit({ stage: 'error', errorCode: 'install', message: '找不到安装包，请重新下载' });
      return false;
    }
    this.emit({ stage: 'installing', progress: 95, message: '正在打开安装界面…' });
    try {
      await ReadAloud.installApk({ path: target });
      this.emit({ stage: 'installed', progress: 100, message: '已打开安装界面，请按提示完成安装' });
      return true;
    } catch (err) {
      this.emit({
        stage: 'error',
        errorCode: 'install',
        message: `${(err as Error).message || '安装失败'}，请检查是否允许安装未知来源应用`,
      });
      return false;
    }
  }

  private lastDownloadPath = '';

  /** 记住下载路径，供 install() 使用 */
  rememberDownloadPath(path: string) {
    this.lastDownloadPath = path;
  }

  /** 一键：检查 → 下载 → 安装（UI 可分别调用以展示各阶段） */
  async checkDownloadInstall(): Promise<void> {
    const info = await this.check(true);
    if (!info) return;
    if (this.state.stage === 'unsupported' || this.state.stage === 'error') return;
    const ok = await this.download();
    if (!ok) return;
    await this.install();
  }

  reset() {
    this.emit({ ...idle });
  }
}

export const updateController = new UpdateController();
