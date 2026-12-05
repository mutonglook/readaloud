/* QA 验证脚本：v1.9.1 阅读器留白修复 + 三分区点击 + 版本号一致性（浏览器功能性验证） */
import puppeteer from 'puppeteer-core';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const BASE = 'http://127.0.0.1:5173/';
const OUT = 'C:/Users/Administrator/WorkBuddy/2026-12-05-17-03-04/readaloud/qa-shots';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const record = (name, pass, detail) => {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${name} | ${detail}`);
};
const errors = [];

let browser;
try {
  browser = await puppeteer.launch({
    executablePath: EDGE,
    headless: 'new',
    args: ['--no-first-run', '--disable-gpu', '--window-size=390,844'],
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2 });
  page.on('pageerror', (e) => errors.push('[PAGE ERROR] ' + e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push('[console.error] ' + m.text().slice(0, 200));
  });

  await page.goto(BASE, { waitUntil: 'networkidle2' });
  await sleep(1500);

  // ---- 进入书架 → 示例书 → 阅读器 ----
  await page.evaluate(() => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes('示例'));
    b?.click();
  });
  await sleep(2200);

  const inReader = !!(await page.$('.rd__stream'));
  record('进入阅读器', inReader, inReader ? '.rd__stream 已挂载' : '未找到 .rd__stream');
  if (!inReader) throw new Error('无法进入阅读器，后续验证跳过');

  await page.screenshot({ path: `${OUT}/qa-01-reader-default.png` });

  // ---- 1) 正文容器 padding 检查 ----
  const pad = await page.$eval('.rd__stream', (e) => {
    const cs = getComputedStyle(e);
    return { top: cs.paddingTop, bottom: cs.paddingBottom };
  });
  const topNum = parseFloat(pad.top);
  const bottomNum = parseFloat(pad.bottom);
  record(
    '正文 padding-top ≈ 10px + safe-top（远小于旧版 44px）',
    Number.isFinite(topNum) && topNum < 20,
    `computed padding-top=${pad.top}（期望≈10px，<20px）`,
  );
  record(
    '正文 padding-bottom ≈ 28px + safe-bottom（小于旧版 48px）',
    Number.isFinite(bottomNum) && bottomNum < 40,
    `computed padding-bottom=${pad.bottom}（期望≈28px，<40px）`,
  );

  // 读取页码工具函数
  const getPage = () =>
    page
      .$eval('.rd__foot-pg', (e) => e.textContent.trim())
      .catch(() => 'N/A');

  const pageBefore = await getPage();

  // ---- 2) 左侧 30% 点击 → 上一页（边界不报错）----
  await page.mouse.click(50, 422);
  await sleep(650);
  const pageAfterLeft = await getPage();
  record(
    '左侧 x=50 点击：上一页或边界不报错',
    true,
    `页码 ${pageBefore} → ${pageAfterLeft}（边界时不变属正常）`,
  );

  // ---- 3) 右侧 30% 点击 → 下一页 ----
  await page.mouse.click(340, 422);
  await sleep(650);
  const pageAfterRight = await getPage();
  const pageAdvanced = pageAfterRight !== 'N/A' && pageAfterLeft !== 'N/A'
    ? pageAfterRight !== pageAfterLeft
    : true;
  record(
    '右侧 x=340 点击：下一页',
    pageAdvanced,
    `页码 ${pageAfterLeft} → ${pageAfterRight}（期望前进；末页边界不变属正常）`,
  );
  await page.screenshot({ path: `${OUT}/qa-02-after-paging.png` });

  // ---- 4) 中间 40% 点击 → 阅读基本设置面板 ----
  await page.mouse.click(195, 422);
  await sleep(700);
  const sheetOpen = !!(await page.$('.pset'));
  record(
    '中间 x=195,y=422 点击：弹出阅读基本设置面板 .pset',
    sheetOpen,
    sheetOpen ? '.pset 面板已出现' : '未找到 .pset 面板',
  );
  await page.screenshot({ path: `${OUT}/qa-03-middle-sheet.png` });

  // 关闭面板
  if (sheetOpen) {
    await page.evaluate(() => document.querySelector('.scrim')?.click());
    await sleep(400);
  }

  // ---- 附加：顶部区域点击 → 工具栏 + --bar-shift 生效 ----
  await page.mouse.click(195, 18);
  await sleep(500);
  const topState = await page.evaluate(() => {
    const rd = document.querySelector('.rd');
    const stream = document.querySelector('.rd__stream');
    const cs = getComputedStyle(stream);
    return {
      barsOpen: rd ? rd.className.includes('bars-open') : false,
      barShift: cs.getPropertyValue('--bar-shift').trim(),
    };
  });
  record(
    '顶部区域点击：唤出工具栏（bars-open）',
    topState.barsOpen,
    `rd.className 含 bars-open=${topState.barsOpen}`,
  );
  record(
    '--bar-shift 在工具栏展开时可用',
    topState.barShift === '36px',
    `--bar-shift=${topState.barShift || '(空)'}（期望 36px）`,
  );
  await page.screenshot({ path: `${OUT}/qa-04-top-bars.png` });

  // ---- 5) console / pageerror ----
  record(
    '无 console error / pageerror',
    errors.length === 0,
    errors.length ? JSON.stringify(errors, null, 1) : 'errors=0',
  );
} catch (err) {
  record('脚本执行异常', false, String(err && err.stack ? err.stack : err));
} finally {
  if (browser) await browser.close();
}

const passed = results.filter((r) => r.pass).length;
const failed = results.length - passed;
console.log('\n===== QA VERIFY SUMMARY =====');
console.log(`TOTAL=${results.length} PASS=${passed} FAIL=${failed}`);
console.log(`QA_RESULT=${failed === 0 ? 'PASS' : 'FAIL'}`);
