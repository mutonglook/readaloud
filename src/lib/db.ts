import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { Book, BookMeta, ReadingProgress, SpeakBreakpoint } from '../types';

interface ReaderDB extends DBSchema {
  books: { key: string; value: Book };
  meta: { key: string; value: BookMeta };
  progress: { key: string; value: ReadingProgress };
  /** v1.8 新增：句级朗读断点，key 为 bookId；ReadingProgress 结构保持不变 */
  speakBreakpoints: { key: string; value: SpeakBreakpoint };
}

const DB_NAME = 'readaloud-db';
const DB_VERSION = 2;

let dbPromise: Promise<IDBPDatabase<ReaderDB>> | null = null;

function db() {
  if (!dbPromise) {
    dbPromise = openDB<ReaderDB>(DB_NAME, DB_VERSION, {
      upgrade(database) {
        if (!database.objectStoreNames.contains('books')) database.createObjectStore('books', { keyPath: 'id' });
        if (!database.objectStoreNames.contains('meta')) database.createObjectStore('meta', { keyPath: 'id' });
        if (!database.objectStoreNames.contains('progress')) database.createObjectStore('progress', { keyPath: 'bookId' });
        // v1.8：新增句级断点 store；老库升级到 version 2 时只补这一项，其他 store 原样保留
        if (!database.objectStoreNames.contains('speakBreakpoints')) {
          database.createObjectStore('speakBreakpoints', { keyPath: 'bookId' });
        }
      },
    });
  }
  return dbPromise;
}

export async function saveBook(book: Book): Promise<BookMeta> {
  const database = await db();
  const tx = database.transaction(['books', 'meta'], 'readwrite');
  await tx.objectStore('books').put(book);
  const meta: BookMeta = {
    id: book.id,
    title: book.title,
    author: book.author,
    format: book.format,
    cover: book.cover,
    chapterCount: book.chapters.length,
    totalChars: book.totalChars,
    addedAt: book.addedAt,
  };
  await tx.objectStore('meta').put(meta);
  await tx.done;
  return meta;
}

export async function getBook(id: string): Promise<Book | undefined> {
  return (await db()).get('books', id);
}

export async function listMeta(): Promise<BookMeta[]> {
  const all = await (await db()).getAll('meta');
  return all.sort((a, b) => (b.lastReadAt ?? b.addedAt) - (a.lastReadAt ?? a.addedAt));
}

export async function deleteBook(id: string): Promise<void> {
  const database = await db();
  const tx = database.transaction(['books', 'meta', 'progress', 'speakBreakpoints'], 'readwrite');
  await tx.objectStore('books').delete(id);
  await tx.objectStore('meta').delete(id);
  await tx.objectStore('progress').delete(id);
  // 级联清理朗读断点，避免删书后残留孤儿数据
  await tx.objectStore('speakBreakpoints').delete(id);
  await tx.done;
}

export async function touchMeta(id: string, patch: Partial<BookMeta>): Promise<void> {
  const database = await db();
  const tx = database.transaction('meta', 'readwrite');
  const cur = await tx.store.get(id);
  if (cur) await tx.store.put({ ...cur, ...patch });
  await tx.done;
}

export async function saveProgress(progress: ReadingProgress): Promise<void> {
  await (await db()).put('progress', progress);
}

export async function getProgress(bookId: string): Promise<ReadingProgress | undefined> {
  return (await db()).get('progress', bookId);
}

export async function listProgress(): Promise<ReadingProgress[]> {
  return (await db()).getAll('progress');
}

export async function putProgressBatch(items: ReadingProgress[]): Promise<void> {
  const database = await db();
  const tx = database.transaction('progress', 'readwrite');
  for (const item of items) await tx.store.put(item);
  await tx.done;
}

/* ---------------- v1.8：句级朗读断点 ---------------- */

/** 保存/覆盖某本书的句级朗读断点 */
export async function saveBreakpoint(bp: SpeakBreakpoint): Promise<void> {
  await (await db()).put('speakBreakpoints', bp);
}

/** 读取某本书的句级朗读断点；没有记录返回 undefined */
export async function getBreakpoint(bookId: string): Promise<SpeakBreakpoint | undefined> {
  return (await db()).get('speakBreakpoints', bookId);
}

/** 清除某本书的朗读断点 */
export async function clearBreakpoint(bookId: string): Promise<void> {
  await (await db()).delete('speakBreakpoints', bookId);
}

/** 统计占用空间，用于设置页展示 */
export async function estimateStorage(): Promise<{ usage: number; quota: number }> {
  if (!navigator.storage?.estimate) return { usage: 0, quota: 0 };
  const { usage = 0, quota = 0 } = await navigator.storage.estimate();
  return { usage, quota };
}
