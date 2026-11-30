import type { TtsFallbackReason, TtsSettings } from '../../types';
import { TtsError, type TtsErrorCode } from './engine';

/** 在线可用性探测结果的缓存 key（R4-7 P2 预留，本次不写缓存） */
export const ONLINE_PROBE_CACHE_KEY = 'readaloud-online-probe';

/** AbortError 的名称在浏览器与 WebView 里统一为 AbortError */
const isAbortError = (err: unknown): boolean =>
  err instanceof Error && (err.name === 'AbortError' || /timeout/i.test(err.message));

/**
 * 把任意异常归一为降级原因。
 * 与 `TtsError.code` 一一对应；未知异常按 network 处理（宁可降级不可卡死）。
 */
export function reasonOf(err: unknown): TtsFallbackReason {
  if (err instanceof TtsError) {
    const code: TtsErrorCode = err.code;
    switch (code) {
      case 'timeout':
      case 'network':
      case 'auth':
      case 'http4xx':
      case 'http5xx':
      case 'playback':
      case 'no-voice':
        return code;
      default:
        return 'network';
    }
  }
  if (isAbortError(err)) return 'timeout';
  return 'network';
}

/** 唯一的降级提示文案来源，禁止 UI / controller 散落字符串 */
export function fallbackMessage(reason: TtsFallbackReason): string {
  switch (reason) {
    case 'timeout':
      return '已切回离线朗读（请求超时）';
    case 'auth':
      return '已切回离线朗读（在线鉴权失败）';
    case 'http4xx':
      return '已切回离线朗读（在线服务拒绝请求）';
    case 'http5xx':
      return '已切回离线朗读（在线服务暂时不可用）';
    case 'playback':
      return '已切回离线朗读（在线音频播放失败）';
    case 'no-voice':
      return '已切回离线朗读（在线音色不可用）';
    case 'network':
    default:
      return '已切回离线朗读（网络不可用）';
  }
}

/** 在线配置有效性：BaseUrl 与 Key 都必须非空 */
export function isOnlineConfigValid(t: TtsSettings): boolean {
  return (
    typeof t.onlineBaseUrl === 'string' &&
    t.onlineBaseUrl.trim().length > 0 &&
    typeof t.onlineApiKey === 'string' &&
    t.onlineApiKey.trim().length > 0
  );
}

/**
 * R4-7 预留接口：轻量探测在线音源可用性。
 * 本次（v1.8.0）不实现真实探测与 UI，固定返回 false，保证默认离线链路零请求。
 */
export async function probeOnline(_t: TtsSettings): Promise<boolean> {
  void _t;
  return false;
}
