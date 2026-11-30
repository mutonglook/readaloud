/**
 * 统一版本来源。
 * 版本号从构建期注入（vite define），缺省回退到 package.json 的 1.8.0。
 * 所有 UI 显示与更新比较都从这里读，避免各处硬编码不一致。
 */
declare const __APP_VERSION__: string | undefined;

function injectedVersion(): string {
  try {
    if (typeof __APP_VERSION__ !== 'undefined' && __APP_VERSION__) return __APP_VERSION__;
  } catch {
    /* 非构建环境 */
  }
  return '1.8.0';
}

export const APP_VERSION = injectedVersion();

/** versionCode：每次发版 +1，用于与服务端做数值比较 */
export const APP_VERSION_CODE = 10;

/** 规范化版本号为数字数组：'1.7.0' -> [1,7,0] */
export function parseVersion(v: string): number[] {
  return (v || '')
    .trim()
    .replace(/^v/i, '')
    .split(/[.\-]/)
    .map((part) => {
      const n = parseInt(part, 10);
      return Number.isFinite(n) ? n : 0;
    });
}

/** 语义化版本比较：a > b 返回 1，a < b 返回 -1，相等 0 */
export function compareVersion(a: string, b: string): number {
  const aa = parseVersion(a);
  const bb = parseVersion(b);
  const len = Math.max(aa.length, bb.length);
  for (let i = 0; i < len; i++) {
    const x = aa[i] ?? 0;
    const y = bb[i] ?? 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

/** 兼容判断：主版本号相同才允许覆盖安装；返回原因，null 表示兼容 */
export function compatibilityIssue(current: string, target: string): string | null {
  const c = parseVersion(current);
  const t = parseVersion(target);
  if (c[0] !== t[0]) {
    return `新版本 ${target} 与主版本 ${current} 不兼容，需手动卸载后安装`;
  }
  return null;
}
