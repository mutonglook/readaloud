import type { Book, SpeakPosition } from '../../types';
import { splitSentences } from '../splitter';

/** 朗读队列中的一条：可唯一定位到某句 */
export interface Utterance extends SpeakPosition {
  text: string;
}

/** 把一章拆成句子队列 */
export function buildChapterQueue(book: Book, chapterIndex: number): Utterance[] {
  const chapter = book.chapters[chapterIndex];
  if (!chapter) return [];
  const list: Utterance[] = [];
  chapter.paragraphs.forEach((para, paragraphIndex) => {
    splitSentences(para).forEach((text, sentenceIndex) => {
      list.push({ chapterIndex, paragraphIndex, sentenceIndex, text });
    });
  });
  return list;
}

export function positionToIndex(queue: Utterance[], pos: SpeakPosition): number {
  const idx = queue.findIndex(
    (u) =>
      u.chapterIndex === pos.chapterIndex &&
      u.paragraphIndex === pos.paragraphIndex &&
      u.sentenceIndex === pos.sentenceIndex,
  );
  return idx < 0 ? 0 : idx;
}

/** positionToIndex 的逆运算：从队列下标取句级三元组，越界返回 null */
export function indexToPosition(queue: Utterance[], index: number): SpeakPosition | null {
  const u = queue[index];
  if (!u) return null;
  return { chapterIndex: u.chapterIndex, paragraphIndex: u.paragraphIndex, sentenceIndex: u.sentenceIndex };
}

export function samePosition(a: SpeakPosition | null, b: SpeakPosition | null): boolean {
  if (!a || !b) return false;
  return (
    a.chapterIndex === b.chapterIndex && a.paragraphIndex === b.paragraphIndex && a.sentenceIndex === b.sentenceIndex
  );
}

/** 章节进度百分比，用于书架卡片与跳转 */
export function chapterPercent(chapterIndex: number, paragraphIndex: number, totalParagraphs: number, totalChapters: number): number {
  if (totalChapters <= 0) return 0;
  // 边界：读到最后一章的最后一段即视为全书读完。
  // 原公式 inChapter = (totalParagraphs-1)/totalParagraphs < 1，导致末段只能到 93% 而非 100%。
  if (chapterIndex === totalChapters - 1 && totalParagraphs > 0 && paragraphIndex >= totalParagraphs - 1) {
    return 100;
  }
  const inChapter = totalParagraphs > 0 ? Math.min(paragraphIndex / totalParagraphs, 1) : 0;
  return Math.min(100, Math.round(((chapterIndex + inChapter) / totalChapters) * 100));
}
