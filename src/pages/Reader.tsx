import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Book, PageMode, SpeakPosition, ThemeId } from '../types';
import { useLibrary } from '../store/useLibrary';
import { useSettings } from '../store/useSettings';
import { splitSentences } from '../lib/splitter';
import { chapterPercent } from '../lib/tts/queue';
import { speechController } from '../lib/tts/controller';
import { setImmersive, setDarkStatusIcons } from '../lib/tts/native';
import { FONT_PACKS, SYSTEM_FONTS, resolveFontStack } from '../lib/fonts';
import { usePlayerState } from '../hooks/usePlayerState';
import {
  IconBack,
  IconCollapse,
  IconExpand,
  IconHeadphone,
  IconList,
  IconMoon,
  IconMore,
  IconNext,
  IconPause,
  IconPlay,
  IconPrev,
  IconSun,
  IconType,
} from '../components/Icons';

interface ReaderProps {
  bookId: string;
  onBack: () => void;
  onOpenSettings: () => void;
  onToast: (msg: string) => void;
}

const THEMES: { id: ThemeId; label: string; bg: string; fg: string }[] = [
  { id: 'white', label: '白', bg: '#ffffff', fg: '#262626' },
  { id: 'paper', label: '纸', bg: '#f6f0e3', fg: '#36322a' },
  { id: 'eye', label: '绿', bg: '#cde6cd', fg: '#26382a' },
  { id: 'parchment', label: '黄', bg: '#e9dcc3', fg: '#42331f' },
  { id: 'night', label: '夜', bg: '#121211', fg: '#9d9890' },
];

const PAGE_MODES: { id: PageMode; label: string }[] = [
  { id: 'simulate', label: '仿真' },
  { id: 'cover', label: '覆盖' },
  { id: 'slide', label: '平移' },
  { id: 'none', label: '无动画' },
  { id: 'flow', label: '滚动' },
];

type FlipMode = 'cover' | 'simulate';

/** 一次翻页动画的运行时状态，全部放在 ref 里，拖动时 60fps 不碰 React state */
interface FlipRun {
  layer: HTMLElement;
  shade: HTMLElement;
  mode: FlipMode;
  dir: 1 | -1;
  target: number;
  origin: number;
  /** 动画一开始就把真身切到目标页（仿真前翻 / 覆盖后翻） */
  commitAtStart: boolean;
  settled: boolean;
}

export function Reader({ bookId, onBack, onOpenSettings, onToast }: ReaderProps) {
  const { loadBook, saveReading, loadBreakpoint, progress } = useLibrary();
  const { reader, setReader, tts } = useSettings();
  const player = usePlayerState();

  const [book, setBook] = useState<Book | null>(null);
  const [chapterIndex, setChapterIndex] = useState(0);
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [barsOpen, setBarsOpen] = useState(false);
  const [tocOpen, setTocOpen] = useState(false);
  const [tocAsc, setTocAsc] = useState(true);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [listenOpen, setListenOpen] = useState(false);
  /** 听书模式：仅开启后，双击正文句子才会从该处朗读；默认关闭 */
  const [listenMode, setListenMode] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [fontStack, setFontStack] = useState(SYSTEM_FONTS[0].stack);
  const [restored, setRestored] = useState(false);
  /** flow 模式下当前可见段落，供页脚百分比与重排锚点使用 */
  const [flowPara, setFlowPara] = useState(0);
  // 掌阅页脚右侧是「时间 · 页码 · 百分比」，这里每半分钟走一次
  const [clock, setClock] = useState(() => new Date());

  useEffect(() => {
    const id = setInterval(() => setClock(new Date()), 30000);
    return () => clearInterval(id);
  }, []);

  // 卸载时清掉未落库的进度定时器，避免离开阅读页后还在写
  useEffect(() => () => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (scrollPersistTimer.current) clearTimeout(scrollPersistTimer.current);
  }, []);

  // 沉浸式状态栏：夜间背景要用浅色图标，浅色背景用深色图标
  useEffect(() => {
    void setDarkStatusIcons(reader.theme !== 'night');
  }, [reader.theme]);

  const streamRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  /** 顶栏节点：即使处于隐藏位移状态，也能量出真实高度，用于识别顶部点击热区 */
  const topRef = useRef<HTMLDivElement>(null);
  const typeBlockRef = useRef<HTMLDivElement>(null);
  const activeSpanRef = useRef<HTMLSpanElement | null>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const swiped = useRef(false);
  const lastTheme = useRef<ThemeId>(reader.theme === 'night' ? 'paper' : reader.theme);
  const flipHostRef = useRef<HTMLDivElement>(null);
  const flipRef = useRef<FlipRun | null>(null);
  const dragRef = useRef<{ p: number } | null>(null);
  /** 双击点读：记录上次点击的句子与时间，避免重复触发；300ms 内同一句二次点击才算双击 */
  const lastTapRef = useRef<{ pi: number; si: number; t: number } | null>(null);
  const scrollPersistTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flow = reader.pageMode === 'flow';
  const flipMode: FlipMode | null =
    reader.pageMode === 'simulate' ? 'simulate' : reader.pageMode === 'cover' ? 'cover' : null;

  /* ---------------------------- 字体注册 ---------------------------- */
  useEffect(() => {
    let alive = true;
    void resolveFontStack(reader.fontFamily, reader.customFont, reader.fontPack).then((stack) => {
      if (alive) setFontStack(stack);
    });
    return () => {
      alive = false;
    };
  }, [reader.fontFamily, reader.customFont, reader.fontPack]);

  /* ---------------------------- 载入书籍 ---------------------------- */
  useEffect(() => {
    let alive = true;
    void (async () => {
      const b = await loadBook(bookId);
      if (!alive || !b) return;
      setBook(b);
      const p = progress[bookId];
      setChapterIndex(p ? Math.min(p.chapterIndex, b.chapters.length - 1) : 0);
      speechController.applySettings(tts);
      // v1.8：句级朗读断点决定「继续听」的起点；阅读进度仍是段落级、只前进
      const bp = await loadBreakpoint(bookId);
      const startPos: SpeakPosition = bp
        ? {
            chapterIndex: Math.min(bp.position.chapterIndex, b.chapters.length - 1),
            paragraphIndex: bp.position.paragraphIndex,
            sentenceIndex: bp.position.sentenceIndex,
          }
        : {
            chapterIndex: p?.chapterIndex ?? 0,
            paragraphIndex: p?.paragraphIndex ?? 0,
            sentenceIndex: 0,
          };
      await speechController.locate(b, startPos);
    })();
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookId]);

  useEffect(() => {
    speechController.applySettings(tts);
  }, [tts]);

  const chapter = book?.chapters[chapterIndex];

  const sentences = useMemo(() => {
    if (!chapter) return [];
    return chapter.paragraphs.map((p) => splitSentences(p));
  }, [chapter]);

  /* ---------------------------- 分页测量 ---------------------------- */
  const measure = useCallback(() => {
    const el = streamRef.current;
    if (!el) return 1;
    if (flow) {
      setPages(1);
      return 1;
    }
    const w = window.innerWidth;
    // 多栏流里每栏恰好一屏宽，左内边距为 pad，故总宽 = 页数 × W - pad
    const n = Math.max(1, Math.round((el.scrollWidth + reader.padding) / w));
    setPages(n);
    return n;
  }, [flow, reader.padding]);

  /** 以「当前高亮句 → 当前段落 [data-p]」为锚点，算出它落在哪一页 */
  const pageOfAnchor = useCallback((n: number): number => {
    const st = streamRef.current;
    if (!st) return 0;
    const span = activeSpanRef.current;
    const para = span?.closest<HTMLElement>('[data-p]') ?? st.querySelector<HTMLElement>(`[data-p="${flowPara}"]`);
    const el = span ?? para;
    if (!el) return 0;
    const left = el.getBoundingClientRect().left - st.getBoundingClientRect().left;
    return Math.max(0, Math.min(n - 1, Math.floor(left / window.innerWidth)));
  }, [flowPara]);

  // 章节 / 排版参数 / 字体异步就绪后重新分页，并以当前高亮句或当前段落为锚点重算 page
  useEffect(() => {
    if (!chapter) return;
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        const n = measure();
        setPage((p) => {
          if (!restored) {
            // 首次进入：定位到上次读到的段落所在页
            const pi = progress[bookId]?.paragraphIndex ?? 0;
            if (!pi || flow) return 0;
            const el = streamRef.current?.querySelector<HTMLElement>(`[data-p="${pi}"]`);
            const st = streamRef.current;
            if (!el || !st) return 0;
            const left = el.getBoundingClientRect().left - st.getBoundingClientRect().left;
            return Math.max(0, Math.min(n - 1, Math.floor(left / window.innerWidth)));
          }
          // 重排：有高亮句就跟它；否则保持当前页只做越界收敛，
          // 不能因为 flowPara 初值为 0 就把用户从第 5 页拽回第 1 页
          if (flow || !activeSpanRef.current) return Math.min(p, n - 1);
          return pageOfAnchor(n);
        });
        if (!restored) setRestored(true);
      });
    });
    return () => {
      cancelAnimationFrame(raf1);
      cancelAnimationFrame(raf2);
    };
    // progress 只读首入定位，不进依赖避免保存后反复重排
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    chapter,
    reader.fontSize,
    reader.lineHeight,
    reader.padding,
    reader.paragraphGap,
    reader.weight,
    reader.pageMode,
    fontStack,
    measure,
    restored,
    flow,
    flowPara,
    pageOfAnchor,
  ]);

  // 视口变化（旋转 / 键盘）与容器尺寸变化（字体异步就绪）都要重排
  useEffect(() => {
    const onResize = () => measure();
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && streamRef.current) {
      ro = new ResizeObserver(() => measure());
      ro.observe(streamRef.current);
    }
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
      ro?.disconnect();
    };
  }, [measure]);

  /* ---------------------------- 进度保存 ---------------------------- */
  const currentParagraph = useCallback(() => {
    const st = streamRef.current;
    if (!st) return 0;
    const w = window.innerWidth;
    const stLeft = st.getBoundingClientRect().left;
    const paras = Array.from(st.querySelectorAll<HTMLElement>('[data-p]'));
    if (flow) {
      const anchor = st.getBoundingClientRect().top + 120;
      let pi = 0;
      for (const el of paras) {
        if (el.getBoundingClientRect().top <= anchor) pi = Number(el.dataset.p ?? 0);
        else break;
      }
      setFlowPara((prev) => (prev === pi ? prev : pi));
      return pi;
    }
    let pi = 0;
    for (const el of paras) {
      const pageOf = Math.floor((el.getBoundingClientRect().left - stLeft) / w);
      if (pageOf <= page) pi = Number(el.dataset.p ?? 0);
      else break;
    }
    return pi;
  }, [page, flow]);

  /** 目标页上的第一个段落下标，用于翻页后写进度 */
  const paragraphAtPage = useCallback((target: number): number => {
    const st = streamRef.current;
    if (!st) return 0;
    const w = window.innerWidth;
    const stLeft = st.getBoundingClientRect().left;
    let pi = 0;
    for (const el of Array.from(st.querySelectorAll<HTMLElement>('[data-p]'))) {
      const pageOf = Math.floor((el.getBoundingClientRect().left - stLeft) / w);
      if (pageOf <= target) pi = Number(el.dataset.p ?? 0);
      else break;
    }
    return pi;
  }, []);

  const persist = useCallback(
    (ci: number, pi: number) => {
      if (!book) return;
      const paraCount = book.chapters[ci]?.paragraphs.length ?? 1;
      // 与书架卡片同源：统一用 queue.ts 的 chapterPercent，误差归零
      const percent = chapterPercent(ci, pi, paraCount, book.chapters.length);
      void saveReading({ bookId, chapterIndex: ci, paragraphIndex: pi, percent, updatedAt: Date.now() });
    },
    [book, bookId, saveReading],
  );

  /**
   * 「只前进」保护：听书换章 / 点读回退不得覆盖用户最后一次阅读位置。
   * 只在用户主动翻页 / 切章 / 返回 / flow 主动滚动时调用。
   */
  const persistForward = useCallback(
    (ci: number, pi: number) => {
      if (!book) return;
      const prev = useLibrary.getState().progress[bookId];
      if (prev) {
        if (ci < prev.chapterIndex) return;
        if (ci === prev.chapterIndex && pi < prev.paragraphIndex) return;
      }
      persist(ci, pi);
    },
    [book, bookId, persist],
  );

  /* ---------------------------- 翻页 ---------------------------- */
  const showHint = (msg: string) => {
    setHint(msg);
    if (hintTimer.current) clearTimeout(hintTimer.current);
    hintTimer.current = setTimeout(() => setHint(null), 1400);
  };

  const jumpChapter = useCallback(
    async (idx: number) => {
      if (!book || idx < 0 || idx >= book.chapters.length) return;
      setChapterIndex(idx);
      setRestored(true);
      setPage(0);
      setTocOpen(false);
      // 用户主动切章才写进度；高亮归位首句
      persistForward(idx, 0);
      if (player.playing) await speechController.jumpToChapter(idx, 0);
      else await speechController.locate(book, { chapterIndex: idx, paragraphIndex: 0, sentenceIndex: 0 });
    },
    [book, player.playing, persistForward],
  );

  /* ---------------------------- 翻页动画 ---------------------------- */

  /** 收掉正在进行的动画层 */
  const killFlip = useCallback(() => {
    const f = flipRef.current;
    if (!f) return;
    f.settled = true;
    f.layer.remove();
    flipRef.current = null;
  }, []);

  /**
   * 造一层翻页动画。
   *
   * 关键点：动画层是 cloneNode 出来的真实 DOM，不走 React。
   * 长章节有上千个 span，靠 React 复制一遍会掉帧，原生克隆只要几毫秒。
   */
  const buildFlip = useCallback(
    (mode: FlipMode, dir: 1 | -1, target: number, origin: number): FlipRun | null => {
      const host = flipHostRef.current;
      const stream = streamRef.current;
      const stage = stageRef.current;
      if (!host || !stream || !stage) return null;
      killFlip();

      // 覆盖：前翻时动画层是「新页」从右侧进来；后翻时是「旧页」往右退出
      // 仿真：前翻时动画层是「旧页」被翻走；后翻时是「新页」从左侧翻回来
      const commitAtStart = mode === 'cover' ? dir < 0 : dir > 0;
      const shownPage = mode === 'cover' ? (dir > 0 ? target : origin) : dir > 0 ? origin : target;

      const layer = document.createElement('div');
      layer.className = `rd__flip rd__flip--${mode === 'cover' ? 'cover' : 'sim'}`;

      const clone = stream.cloneNode(true) as HTMLElement;
      clone.style.setProperty('--pg', String(shownPage));
      clone.style.setProperty('--turn', '0ms');
      clone.removeAttribute('data-live');
      layer.appendChild(clone);

      // 页脚要跟着页走，否则翻动过程中底部是空的
      const foot = stage.querySelector('.rd__foot');
      if (foot) {
        const f = foot.cloneNode(true) as HTMLElement;
        f.style.opacity = '1';
        layer.appendChild(f);
      }

      const shade = document.createElement('div');
      shade.className = 'rd__flip__shade';
      layer.appendChild(shade);

      if (mode === 'simulate') {
        layer.style.transform = `rotateY(${dir > 0 ? 0 : -180}deg)`;
      } else {
        layer.style.transform = `translate3d(${dir > 0 ? 100 : 0}%, 0, 0)`;
      }

      host.appendChild(layer);

      const run: FlipRun = { layer, shade, mode, dir, target, origin, commitAtStart, settled: false };
      flipRef.current = run;
      if (commitAtStart) setPage(target);
      return run;
    },
    [killFlip],
  );

  /** 拖动过程中按进度摆姿势 */
  const paintFlip = useCallback((run: FlipRun, p: number) => {
    const t = Math.max(0, Math.min(1, p));
    if (run.mode === 'cover') {
      const x = run.dir > 0 ? (1 - t) * 100 : t * 100;
      run.layer.style.transform = `translate3d(${x}%, 0, 0)`;
    } else {
      const angle = run.dir > 0 ? -t * 180 : -180 + t * 180;
      run.layer.style.transform = `rotateY(${angle}deg)`;
      run.shade.style.setProperty('--sp', String(Math.sin(t * Math.PI)));
    }
  }, []);

  /** 松手后决定翻过去还是弹回来 */
  const finishFlip = useCallback(
    (commit: boolean) => {
      const run = flipRef.current;
      if (!run || run.settled) return;
      run.settled = true;

      // 先读一次布局，把当前姿势提交掉，否则 transition 不会触发
      void run.layer.offsetWidth;
      run.layer.style.transition = 'transform 320ms cubic-bezier(.28,.72,.3,1)';

      if (run.mode === 'cover') {
        const x = commit ? (run.dir > 0 ? 0 : 100) : run.dir > 0 ? 100 : 0;
        run.layer.style.transform = `translate3d(${x}%, 0, 0)`;
      } else {
        const angle = commit ? (run.dir > 0 ? -180 : 0) : run.dir > 0 ? 0 : -180;
        run.layer.style.transform = `rotateY(${angle}deg)`;
        run.shade.style.setProperty('--sp', '0');
      }

      const settle = () => {
        run.layer.remove();
        if (flipRef.current === run) flipRef.current = null;
        if (commit) {
          if (!run.commitAtStart) setPage(run.target);
        } else if (run.commitAtStart) {
          // 中途放弃要把真身退回去
          setPage(run.origin);
        }
      };
      run.layer.addEventListener('transitionend', settle, { once: true });
      window.setTimeout(() => {
        if (run.layer.isConnected) settle();
      }, 340);
    },
    [],
  );

  const nextPage = useCallback(() => {
    if (flow) return;
    // 动画中再次翻页：先收掉旧动画层，杜绝残影 / 双页叠加
    if (flipRef.current) killFlip();
    if (page < pages - 1) {
      persistForward(chapterIndex, paragraphAtPage(page + 1));
      if (flipMode) {
        const run = buildFlip(flipMode, 1, page + 1, page);
        if (run) {
          finishFlip(true);
          return;
        }
      }
      setPage((p) => p + 1);
      return;
    }
    if (book && chapterIndex + 1 < book.chapters.length) void jumpChapter(chapterIndex + 1);
    else showHint('已经是最后一页');
  }, [flow, page, pages, book, chapterIndex, jumpChapter, flipMode, buildFlip, finishFlip, killFlip, persistForward, paragraphAtPage]);

  const prevPage = useCallback(() => {
    if (flow) return;
    if (flipRef.current) killFlip();
    if (page > 0) {
      persistForward(chapterIndex, paragraphAtPage(page - 1));
      if (flipMode) {
        const run = buildFlip(flipMode, -1, page - 1, page);
        if (run) {
          finishFlip(true);
          return;
        }
      }
      setPage((p) => p - 1);
      return;
    }
    if (chapterIndex > 0) void jumpChapter(chapterIndex - 1);
    else showHint('已经是第一页');
  }, [flow, page, chapterIndex, jumpChapter, flipMode, buildFlip, finishFlip, killFlip, persistForward, paragraphAtPage]);

  /* ---------------------------- 点击分区 ---------------------------- */
  /**
   * 掌阅式三分区点击：
   * - 顶部状态栏/隐藏顶栏区域：显示工具栏（保留原入口，便于返回/目录等）
   * - 左侧 30%：上一页（仅分页模式）
   * - 右侧 30%：下一页（仅分页模式）
   * - 中间 40%：弹出「阅读基本设置」面板；flow 模式无左右翻页，点任意非顶部区域都弹设置
   */
  const onStageClick = (e: React.MouseEvent) => {
    if (swiped.current) {
      swiped.current = false;
      return;
    }
    if (barsOpen) {
      setBarsOpen(false);
      return;
    }
    if (tocOpen || sheetOpen || listenOpen) return;

    // 顶栏即使隐藏也保有真实高度，命中该区域优先显示工具栏，不弹设置
    const topHeight = topRef.current?.getBoundingClientRect().height ?? 44;
    if (e.clientY <= topHeight) {
      setBarsOpen(true);
      return;
    }

    const w = window.innerWidth;
    const x = e.clientX;
    if (!flow) {
      if (x < w * 0.3) {
        prevPage();
        return;
      }
      if (x > w * 0.7) {
        nextPage();
        return;
      }
    }
    // 中间 40%（flow 模式为除顶部外全部区域）→ 阅读基本设置面板
    openSheet('all');
  };

  const onTouchStart = (e: React.TouchEvent) => {
    if (e.touches.length !== 1) return;
    const t = e.touches[0];
    touchStart.current = { x: t.clientX, y: t.clientY };
    dragRef.current = null;
  };

  // 仿真 / 覆盖模式：手指按住拖动，纸页跟着手指走
  const onTouchMove = (e: React.TouchEvent) => {
    if (!flipMode || flow) return;
    const s = touchStart.current;
    if (!s) return;
    const t = e.touches[0];
    const dx = t.clientX - s.x;
    const dy = t.clientY - s.y;

    if (!dragRef.current) {
      // 先判方向，避免上下滑动误触发翻页
      if (Math.abs(dx) < 14 || Math.abs(dx) < Math.abs(dy) * 1.2) return;
      const dir: 1 | -1 = dx < 0 ? 1 : -1;
      const target = page + dir;
      if (target < 0 || target >= pages) return;
      const run = buildFlip(flipMode, dir, target, page);
      if (!run) return;
      dragRef.current = { p: 0 };
    }

    const run = flipRef.current;
    if (!run) return;
    const p = Math.min(1, Math.abs(dx) / Math.max(1, window.innerWidth));
    dragRef.current.p = p;
    paintFlip(run, p);
  };

  const onTouchEnd = (e: React.TouchEvent) => {
    const s = touchStart.current;
    touchStart.current = null;
    const drag = dragRef.current;
    dragRef.current = null;
    if (!s) return;

    const t = e.changedTouches[0];
    const dx = t.clientX - s.x;
    const dy = t.clientY - s.y;

    if (drag && flipRef.current) {
      swiped.current = true;
      const p = drag.p;
      finishFlip(p > 0.28 || Math.abs(dx) > window.innerWidth * 0.24);
      // 标志延长到 320ms 动画结束之后，避免动画尾部的 click 误触工具栏
      setTimeout(() => (swiped.current = false), 400);
      return;
    }

    if (flow) return;
    if (Math.abs(dx) > 46 && Math.abs(dx) > Math.abs(dy) * 1.3) {
      swiped.current = true;
      if (dx < 0) nextPage();
      else prevPage();
      setTimeout(() => (swiped.current = false), 380);
    }
  };

  /* ---------------------------- 朗读 ---------------------------- */
  const isSpeakingHere = (player.playing || player.preparing) && player.bookId === bookId;
  const activePara = player.chapterIndex === chapterIndex ? player.paragraphIndex : -1;
  const activeSentence = player.chapterIndex === chapterIndex ? player.sentenceIndex : -1;

  // 朗读推进 → 翻到对应页
  useEffect(() => {
    if (flow || !isSpeakingHere) return;
    const el = activeSpanRef.current;
    const st = streamRef.current;
    if (!el || !st) return;
    const left = el.getBoundingClientRect().left - st.getBoundingClientRect().left;
    const target = Math.floor(left / window.innerWidth);
    if (target >= 0 && target < pages && target !== page) setPage(target);
  }, [activePara, activeSentence, isSpeakingHere, flow, pages, page]);

  // flow 模式：高亮句滚动到视口中央
  useEffect(() => {
    if (!flow || !isSpeakingHere) return;
    activeSpanRef.current?.scrollIntoView({ block: 'center' });
  }, [activePara, activeSentence, isSpeakingHere, flow]);

  // 朗读换章同步视图，高亮归位首句
  useEffect(() => {
    if (player.chapterIndex !== chapterIndex && player.bookId === bookId && isSpeakingHere) {
      activeSpanRef.current = null;
      setChapterIndex(player.chapterIndex);
      setPage(0);
    }
  }, [player.chapterIndex, player.bookId, bookId, isSpeakingHere, chapterIndex]);

  /* ---------------------------- 句子交互 ---------------------------- */
  /**
   * 双击点读：仅在「听书模式开启」时生效。
   * 单击不朗读（只交由外层处理翻页），双击同一句在 300ms 内才从该句朗读。
   * 触发后清空计时，避免第三次连点被当成新的一次双击而重复起播。
   */
  const handleSentenceTap = (pi: number, si: number) => {
    if (!book || !listenMode) return;
    const now = Date.now();
    const last = lastTapRef.current;
    if (last && last.pi === pi && last.si === si && now - last.t <= 300) {
      lastTapRef.current = null; // 消费掉，防止连点重复触发
      navigator.vibrate?.(8);
      void speechController
        .seekTo({ chapterIndex, paragraphIndex: pi, sentenceIndex: si })
        .then(() => setListenOpen(true))
        .catch((err) => onToast((err as Error).message));
      return;
    }
    lastTapRef.current = { pi, si, t: now };
  };

  /** 切换听书模式：开启后提示双击句子起读；关闭则暂停朗读 */
  const toggleListenMode = () => {
    const next = !listenMode;
    setListenMode(next);
    lastTapRef.current = null;
    if (next) {
      setHint('听书已开启：双击正文任意一句，从该处朗读');
    } else {
      void speechController.pause();
      setListenOpen(false);
    }
  };

  /* ---------------------------- 夜间 / 全屏 ---------------------------- */
  const toggleNight = () => {
    if (reader.theme === 'night') setReader({ theme: lastTheme.current });
    else {
      lastTheme.current = reader.theme;
      setReader({ theme: 'night' });
    }
  };

  const toggleImmersive = () => {
    const next = !reader.immersive;
    void setImmersive(next).then(() => setReader({ immersive: next }));
  };

  const handleBack = async () => {
    await speechController.pause();
    persistForward(chapterIndex, currentParagraph());
    onBack();
  };

  const openSheet = (from: 'type' | 'all') => {
    setSheetOpen(true);
    if (from === 'type') {
      requestAnimationFrame(() => {
        typeBlockRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      });
    }
  };

  if (!book || !chapter) {
    return (
      <div className="rd" data-theme={reader.theme}>
        <div className="rd__stage" style={{ display: 'grid', placeItems: 'center' }}>
          <div className="spinner" />
        </div>
      </div>
    );
  }

  // 与 persist / 书架卡片同源的章内百分比（flow 用当前段，翻页用当前页估算段）
  const viewPara = flow
    ? flowPara
    : Math.min(chapter.paragraphs.length - 1, Math.floor(((page + 1) / Math.max(1, pages)) * chapter.paragraphs.length));
  const chapterPct = chapterPercent(chapterIndex, Math.max(0, viewPara), chapter.paragraphs.length, book.chapters.length);
  const dim = (1 - reader.brightness) * 0.72;
  const clockText = `${String(clock.getHours()).padStart(2, '0')}:${String(clock.getMinutes()).padStart(2, '0')}`;
  const tocList = tocAsc ? book.chapters.map((c, i) => ({ c, i })) : book.chapters.map((c, i) => ({ c, i })).reverse();

  return (
    <div
      className={`rd${barsOpen ? ' bars-open' : ''}`}
      data-theme={reader.theme}
      style={
        {
          '--fs': `${reader.fontSize}px`,
          '--lh': String(reader.lineHeight),
          '--pad': `${reader.padding}px`,
          '--rd-font': fontStack,
          '--fw': String(reader.weight),
          '--pgap': `${reader.paragraphGap}em`,
          '--pg': page,
          '--dim': String(dim),
          '--turn': reader.pageMode === 'slide' ? '300ms' : '0ms',
        } as React.CSSProperties
      }
    >
      <div
        ref={stageRef}
        className="rd__stage"
        onClick={onStageClick}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
      >
        <div
          ref={streamRef}
          className={`rd__stream${reader.pageMode === 'none' ? ' rd__stream--none' : ''}${
            flow ? ' rd__stream--flow' : ''
          }`}
          onScroll={() => {
            if (!flow) return;
            currentParagraph();
            // 朗读跟随滚动不写进度；只有用户主动滚动才落库
            if (isSpeakingHere) return;
            if (scrollPersistTimer.current) clearTimeout(scrollPersistTimer.current);
            scrollPersistTimer.current = setTimeout(() => {
              scrollPersistTimer.current = null;
              persistForward(chapterIndex, currentParagraph());
            }, 500);
          }}
        >
          <h2 className="rd__h">{chapter.title}</h2>
          <div className="rd__text">
            {chapter.paragraphs.map((_, pi) => (
              <p key={pi} data-p={pi}>
                {sentences[pi]?.map((s, si) => {
                  // 只有真正在朗读时才高亮，否则一进书第一句就是亮的不合理
                  const active = isSpeakingHere && pi === activePara && si === activeSentence;
                  return (
                    <span
                      key={si}
                      ref={active ? activeSpanRef : undefined}
                      className={`sentence${active ? ' current' : ''}${listenMode ? ' listenable' : ''}`}
                      onClick={(e) => {
                        // 听书模式下句子点击专用于双击点读，阻止冒泡到翻页/设置；
                        // 非听书模式下放行冒泡，中间区域单击才能弹出阅读基本设置面板。
                        if (listenMode) e.stopPropagation();
                        handleSentenceTap(pi, si);
                      }}
                    >
                      {s}
                    </span>
                  );
                })}
              </p>
            ))}
          </div>
          <div className="rd__end">
            {chapterIndex + 1 >= book.chapters.length ? '— 全书完 —' : '— 本章完 —'}
          </div>
        </div>

        {/* 页脚：章节 + 时间/页码，掌阅的这一行一直显示在正文下方 */}
        {!flow && (
          <div className="rd__foot">
            <span className="rd__foot-ch">{chapter.title}</span>
            <span className="rd__foot-pg">
              {clockText}
              <em>·</em>
              {page + 1}/{pages}
              <em>·</em>
              {chapterPct}%
            </span>
          </div>
        )}

        {hint && <div className="rd__hint">{hint}</div>}
        {/* 翻页动画层，DOM 由 JS 直接克隆进来，React 不管这块 */}
        <div ref={flipHostRef} className="rd__flip-host" />
        <div className="rd__dim" />
      </div>

      {/* 顶栏 */}
      <div ref={topRef} className="rd__top">
        <button className="icon-btn" onClick={handleBack} aria-label="返回书架">
          <IconBack />
        </button>
        <div className="rd__bname">{book.title}</div>
        <button className="icon-btn" onClick={() => openSheet('all')} aria-label="更多">
          <IconMore />
        </button>
      </div>

      {/* 底栏 */}
      <div className="rd__bottom">
        <div className="rd__prog-top">
          <span>
            第 {chapterIndex + 1} 章 · {chapter.title}
          </span>
          <span>
            {flow ? `${chapterPct}%` : `${page + 1}/${pages} · ${chapterPct}%`}
          </span>
        </div>
        <div className="rd__prog">
          <button
            className="icon-btn"
            style={{ width: 30, height: 30 }}
            onClick={() => void jumpChapter(chapterIndex - 1)}
            disabled={chapterIndex === 0}
            aria-label="上一章"
          >
            <IconPrev size={15} />
          </button>
          <input
            type="range"
            min={1}
            max={book.chapters.length}
            value={chapterIndex + 1}
            onChange={(e) => void jumpChapter(Number(e.target.value) - 1)}
            aria-label="章节进度"
          />
          <button
            className="icon-btn"
            style={{ width: 30, height: 30 }}
            onClick={() => void jumpChapter(chapterIndex + 1)}
            disabled={chapterIndex + 1 >= book.chapters.length}
            aria-label="下一章"
          >
            <IconNext size={15} />
          </button>
        </div>

        <div className="rd__tools">
          <button className="rd__tool" onClick={() => setTocOpen(true)}>
            <IconList size={20} />
            目录
          </button>
          <button className={`rd__tool${reader.theme === 'night' ? ' on' : ''}`} onClick={toggleNight}>
            {reader.theme === 'night' ? <IconSun size={20} /> : <IconMoon size={20} />}
            夜间
          </button>
          <button
            className={`rd__tool${listenMode ? ' on' : ''}`}
            aria-pressed={listenMode}
            onClick={toggleListenMode}
          >
            <IconHeadphone size={20} />
            听书
          </button>
          <button className="rd__tool" onClick={() => openSheet('type')}>
            <IconType size={20} />
            字体
          </button>
          <button className="rd__tool" onClick={() => openSheet('all')}>
            <IconMore size={20} />
            设置
          </button>
        </div>
      </div>

      {/* 阅读设置面板 */}
      {sheetOpen && (
        <>
          <div className="scrim" onClick={() => setSheetOpen(false)} />
          <div className="pset">
            <div className="pset__grip" />
            <div className="pset__row" style={{ borderBottom: 0, minHeight: 30 }}>
              <span style={{ fontSize: 12.5, color: 'var(--rd-sub)' }}>阅读设置</span>
              <button style={{ fontSize: 12.5, color: 'var(--rd-accent)' }} onClick={onOpenSettings}>
                更多设置 ›
              </button>
            </div>

            <div className="pset__row">
              <span className="pset__lab">背景</span>
              <div className="swatches">
                {THEMES.map((t) => (
                  <button
                    key={t.id}
                    className={`swatch${reader.theme === t.id ? ' on' : ''}`}
                    style={{ background: t.bg, color: t.fg }}
                    onClick={() => setReader({ theme: t.id })}
                    aria-label={t.label}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="pset__row">
              <span className="pset__lab">亮度</span>
              <input
                style={{ flex: 1, marginLeft: 16 }}
                type="range"
                min={0.4}
                max={1}
                step={0.02}
                value={reader.brightness}
                onChange={(e) => setReader({ brightness: Number(e.target.value) })}
              />
            </div>

            <div ref={typeBlockRef} className="pset__row">
              <span className="pset__lab">字号</span>
              <div className="stepper">
                <button
                  onClick={() => setReader({ fontSize: Math.max(14, reader.fontSize - 1) })}
                  disabled={reader.fontSize <= 14}
                >
                  A-
                </button>
                <span>{reader.fontSize}</span>
                <button
                  onClick={() => setReader({ fontSize: Math.min(30, reader.fontSize + 1) })}
                  disabled={reader.fontSize >= 30}
                >
                  A+
                </button>
              </div>
            </div>

            <div className="pset__row">
              <span className="pset__lab">行距</span>
              <input
                style={{ flex: 1, marginLeft: 16 }}
                type="range"
                min={1.3}
                max={2.6}
                step={0.05}
                value={reader.lineHeight}
                onChange={(e) => setReader({ lineHeight: Number(e.target.value) })}
              />
              <span className="pset__val">{reader.lineHeight.toFixed(2)}</span>
            </div>

            <div className="pset__row">
              <span className="pset__lab">段距</span>
              <input
                style={{ flex: 1, marginLeft: 16 }}
                type="range"
                min={0}
                max={1.6}
                step={0.05}
                value={reader.paragraphGap}
                onChange={(e) => setReader({ paragraphGap: Number(e.target.value) })}
              />
              <span className="pset__val">{reader.paragraphGap.toFixed(2)}</span>
            </div>

            <div className="pset__row">
              <span className="pset__lab">页边距</span>
              <input
                style={{ flex: 1, marginLeft: 16 }}
                type="range"
                min={12}
                max={40}
                step={1}
                value={reader.padding}
                onChange={(e) => setReader({ padding: Number(e.target.value) })}
              />
              <span className="pset__val">{reader.padding}</span>
            </div>

            <div className="pset__row">
              <span className="pset__lab">字重</span>
              <div className="segmented" style={{ width: 190 }}>
                {[
                  { v: 400, l: '常规' },
                  { v: 500, l: '中等' },
                  { v: 600, l: '加粗' },
                ].map((w) => (
                  <button
                    key={w.v}
                    className={reader.weight === w.v ? 'active' : ''}
                    onClick={() => setReader({ weight: w.v })}
                  >
                    {w.l}
                  </button>
                ))}
              </div>
            </div>

            <div className="pset__row">
              <span className="pset__lab">字体</span>
              <div className="segmented" style={{ flex: 1, marginLeft: 12 }}>
                {SYSTEM_FONTS.map((f) => (
                  <button
                    key={f.id}
                    className={reader.fontFamily === f.id ? 'active' : ''}
                    onClick={() => setReader({ fontFamily: f.id, customFont: undefined, fontPack: undefined })}
                    style={{ fontFamily: f.stack }}
                  >
                    {f.label}
                  </button>
                ))}
              </div>
            </div>

            <button
              className="pset__fontmore"
              onClick={() => {
                setSheetOpen(false);
                onOpenSettings();
              }}
            >
              <span>
                更多字体
                {reader.fontFamily === 'pack' &&
                  `　当前：${FONT_PACKS.find((p) => p.id === reader.fontPack)?.name ?? '开源字体'}`}
              </span>
              <em>{FONT_PACKS.length} 款开源字体 ›</em>
            </button>

            <div className="pset__row">
              <span className="pset__lab">翻页</span>
              <div className="segmented" style={{ width: 220 }}>
                {PAGE_MODES.map((m) => (
                  <button
                    key={m.id}
                    className={reader.pageMode === m.id ? 'active' : ''}
                    onClick={() => setReader({ pageMode: m.id })}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="pset__row">
              <span className="pset__lab">全屏显示</span>
              <button
                className={`switch${reader.immersive ? ' on' : ''}`}
                onClick={toggleImmersive}
                aria-label="全屏显示"
              >
                <i />
              </button>
            </div>

            <button
              className="ghost-btn"
              style={{ marginTop: 10 }}
              onClick={() => {
                setSheetOpen(false);
                onOpenSettings();
              }}
            >
              {reader.immersive ? <IconCollapse size={15} /> : <IconExpand size={15} />}
              听书与语音引擎设置
            </button>
          </div>
        </>
      )}

      {/* 目录 */}
      {tocOpen && (
        <>
          <div className="scrim" onClick={() => setTocOpen(false)} />
          <div className="toc">
            <div className="toc__head">
              <span className="toc__title">目录</span>
              <span style={{ fontSize: 12, color: 'var(--rd-sub)' }}>共 {book.chapters.length} 章</span>
            </div>
            <div className="toc__tabs">
              <button className="toc__tab on">目录</button>
              <button className="toc__tab" onClick={() => setTocAsc((v) => !v)}>
                {tocAsc ? '正序' : '倒序'}
              </button>
            </div>
            <div className="toc__body">
              {tocList.map(({ c, i }) => (
                <button
                  key={c.id}
                  className={`toc__item${i === chapterIndex ? ' active' : ''}`}
                  onClick={() => void jumpChapter(i)}
                >
                  <span className="toc__idx">{i + 1}</span>
                  <span>{c.title}</span>
                </button>
              ))}
            </div>
          </div>
        </>
      )}

      {/* 听书面板 */}
      {listenOpen && (
        <>
          <div className="scrim" onClick={() => setListenOpen(false)} />
          <div className="listen">
            <div className="listen__badge">
              <IconHeadphone size={12} />
              {player.channel === 'online'
                ? '在线增强 · 仅前台'
                : player.mode === 'native'
                  ? '离线朗读 · 可后台'
                  : '离线语音'}
            </div>
            <div className="listen__text">{player.currentText || '准备中…'}</div>
            <div className="listen__ctrls">
              <button
                className="listen__btn"
                onClick={() => void speechController.prevSentence()}
                aria-label="上一句"
              >
                <IconPrev size={20} />
              </button>
              <button
                className="listen__btn main"
                onClick={() => void speechController.toggle()}
                aria-label={player.playing ? '暂停' : '继续'}
              >
                {player.playing ? <IconPause size={24} /> : <IconPlay size={24} />}
              </button>
              <button
                className="listen__btn"
                onClick={() => void speechController.nextSentence()}
                aria-label="下一句"
              >
                <IconNext size={20} />
              </button>
            </div>
            <div className="listen__bar">
              <i style={{ width: `${chapterPct}%` }} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 12 }}>
              <button style={{ fontSize: 12.5, color: 'var(--rd-sub)' }} onClick={() => setListenOpen(false)}>
                收起，继续看
              </button>
              <button style={{ fontSize: 12.5, color: 'var(--rd-accent)' }} onClick={onOpenSettings}>
                音色与语速 ›
              </button>
            </div>
            {player.error && <div className="listen__err">⚠︎ {player.error}</div>}
          </div>
        </>
      )}
    </div>
  );
}
