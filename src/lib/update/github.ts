/**
 * GitHub Releases latest 查询。
 * 只读取公开信息，不需要 token；未认证 API 限流 60 次/小时，
 * 因此上层做了 lastCheckAt 缓存，避免频繁请求。
 */
import { APP_VERSION, APP_VERSION_CODE, compatibilityIssue } from '../version';
import type { UpdateInfo } from '../../types';

const DEFAULT_API = 'https://api.github.com/repos/mutonglook/readaloud/releases/latest';

interface GhAsset {
  name: string;
  browser_download_url: string;
  size: number;
}
interface GhRelease {
  tag_name: string;
  name?: string;
  body?: string;
  published_at: string;
  assets: GhAsset[];
}

export class UpdateSourceError extends Error {
  code: 'network' | 'version' | 'unknown';
  constructor(message: string, code: 'network' | 'version' | 'unknown' = 'unknown') {
    super(message);
    this.code = code;
  }
}

/** 从 tag 解析 versionCode：形如 v1.7.0，转成 170 */
function tagToCode(tag: string): number {
  const nums = tag.replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  return nums[0] * 10000 + nums[1] * 100 + (nums[2] ?? 0);
}

/** 探测客户端 versionCode 与新版本：服务端 tag 数值更大即认为有更新 */
function isNewerVersion(tag: string): boolean {
  const remote = tagToCode(tag);
  // 客户端用 APP_VERSION_CODE 作为主判据；tag 数值与版本名两种口径取更保守者
  const local = parseLocalCode();
  return remote > local && tag.replace(/^v/i, '') !== APP_VERSION;
}

function parseLocalCode(): number {
  // 1.7.0 -> 10700，和 tagToCode 同口径
  const nums = APP_VERSION.split('.').map((n) => parseInt(n, 10) || 0);
  return nums[0] * 10000 + nums[1] * 100 + (nums[2] ?? 0);
}

export async function checkLatest(sourceUrl?: string): Promise<UpdateInfo | null> {
  const url = sourceUrl && sourceUrl.trim() ? sourceUrl.trim() : DEFAULT_API;
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'tingshuge-app' },
      // 超时保护：10 秒，避免弱网下长时间挂起
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    throw new UpdateSourceError('网络连接失败，无法检查更新', 'network');
  }
  if (!res.ok) {
    throw new UpdateSourceError(`更新服务返回 ${res.status}`, res.status === 404 ? 'version' : 'network');
  }

  let rel: GhRelease;
  try {
    rel = (await res.json()) as GhRelease;
  } catch {
    throw new UpdateSourceError('更新信息格式错误', 'version');
  }

  const tag = (rel.tag_name || '').trim();
  if (!tag) throw new UpdateSourceError('更新信息缺少版本号', 'version');

  // 选 APK asset：优先 tingshuge.apk，其次任意 .apk
  const apk =
    rel.assets?.find((a) => a.name === 'tingshuge.apk') ||
    rel.assets?.find((a) => /\.apk$/i.test(a.name));
  if (!apk) throw new UpdateSourceError('新版本没有提供 APK 安装包', 'version');

  const version = tag.replace(/^v/i, '');
  const issue = compatibilityIssue(APP_VERSION, version);
  if (issue) {
    const info: UpdateInfo = {
      version,
      versionCode: tagToCode(tag),
      changelog: rel.body || '',
      downloadUrl: apk.browser_download_url,
      fileName: apk.name,
      size: apk.size || 0,
      publishedAt: rel.published_at,
      mandatory: true,
    };
    return info; // 让上层走「版本不兼容」分支提示
  }

  if (!isNewerVersion(tag)) return null;

  return {
    version,
    versionCode: tagToCode(tag),
    changelog: rel.body || '',
    downloadUrl: apk.browser_download_url,
    fileName: apk.name,
    size: apk.size || 0,
    publishedAt: rel.published_at,
    mandatory: false,
  };
}

export { APP_VERSION_CODE };
