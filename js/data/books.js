import {
  chapterCandidates,
  fetchJson,
  fetchText,
  sanitizeTrustedHtml,
  urlExists
} from "../core/utils.js";

export function needsAgeGate(book) {
  const rating = Number(book?.ageRating ?? 0);
  return book?.showAgeGate === true || rating >= 18;
}

export async function loadLibraryBooks() {
  const index = await fetchJson("./books/index.json");
  const entries = Array.isArray(index.books) ? index.books : [];
  const results = await Promise.allSettled(entries.map(async (entry) => {
    if (typeof entry === "string") return loadBookInfo(entry);
    // В старых индексах часть метаданных находится в самой записи книги.
    const info = await loadBookInfo(entry.id);
    return { ...entry, ...info };
  }));
  const books = results
    .filter((result) => result.status === "fulfilled" && result.value.published)
    .map((result) => result.value);
  return { lastUpdated: index.lastUpdated ?? null, books };
}

export async function loadBookInfo(bookId) {
  const info = await fetchJson(`./books/${bookId}/info.json`);
  if (!info || typeof info !== "object" || Array.isArray(info)) {
    throw new Error(`Некорректные метаданные книги «${bookId}»`);
  }
  return { ...info, id: info.id || bookId, folderId: bookId, published: info.published !== false };
}

export async function loadMediaRules(bookId) {
  const data = await fetchJson(`./books/${bookId}/media-rules.json`, { media: [] });
  return Array.isArray(data.media) ? data.media : [];
}

export async function loadHintRules(bookId) {
  const data = await fetchJson(`./books/${bookId}/hint-rules.json`, { hints: [] });
  return Array.isArray(data.hints) ? data.hints : [];
}

export class ChapterResolver {
  constructor(bookId, info) {
    this.bookId = bookId;
    this.info = info;
    this.chapters = [];
    this.fileByNumber = new Map();
    this.titleByNumber = new Map();
    this.absentNumbers = new Set();
    this.resolvePromises = new Map();
    this.textCache = new Map();
    this.preferredChapterWidth = null;
    this.resolvedAll = false;
  }

  async resolve(options = {}) {
    const max = this.getMaxChapterNumber();
    const numbers = [0];
    for (let number = 1; number <= max; number += 1) numbers.push(number);
    const warmup = [0, 1].filter((number) => number <= max || number === 0);
    for (const number of warmup) {
      await this.resolveNumber(number);
    }
    options.onBatch?.(this.chapters);
    const rest = numbers.filter((number) => !warmup.includes(number));
    await this.resolveInBatches(rest, options);
    this.resolvedAll = true;
    return this.chapters;
  }

  async resolveInBatches(numbers, options = {}) {
    const batchSize = Math.max(1, Number.parseInt(options.batchSize ?? 8, 10) || 8);
    for (let index = 0; index < numbers.length; index += batchSize) {
      const batch = numbers.slice(index, index + batchSize);
      await Promise.all(batch.map((number) => this.resolveNumber(number)));
      options.onBatch?.(this.chapters);
    }
  }

  getMaxChapterNumber() {
    return Math.max(1, Number.parseInt(this.info.totalChapters ?? 1, 10) || 1);
  }

  async resolveNumber(number) {
    const normalized = Number.parseInt(String(number), 10);
    if (!Number.isInteger(normalized) || normalized < 0) return null;
    if (this.fileByNumber.has(normalized)) return this.getChapter(normalized);
    if (this.absentNumbers.has(normalized)) return null;
    if (this.resolvePromises.has(normalized)) return this.resolvePromises.get(normalized);
    const promise = this.findFile(normalized).then((file) => {
      this.resolvePromises.delete(normalized);
      if (!file) {
        this.absentNumbers.add(normalized);
        return null;
      }
      return this.addChapter(normalized, file);
    }, (error) => {
      // Network failure: forget the attempt entirely so a later call retries,
      // and never mark the chapter as absent — we simply do not know yet.
      this.resolvePromises.delete(normalized);
      throw error;
    });
    this.resolvePromises.set(normalized, promise);
    return promise;
  }

  async resolveFirstAvailable() {
    const preface = await this.resolveNumber(0);
    if (preface) return preface;
    const max = this.getMaxChapterNumber();
    for (let number = 1; number <= max; number += 1) {
      const chapter = await this.resolveNumber(number);
      if (chapter) return chapter;
    }
    return null;
  }

  addChapter(number, file) {
    if (this.fileByNumber.has(number)) return this.getChapter(number);
    const chapter = {
      number,
      file,
      title: this.titleByNumber.get(number) || (number === 0 ? "Предисловие" : `Глава ${number}`)
    };
    this.chapters.push(chapter);
    this.chapters.sort((left, right) => left.number - right.number);
    this.fileByNumber.set(number, file);
    this.titleByNumber.set(number, chapter.title);
    return chapter;
  }

  getChapter(number) {
    return this.chapters.find((chapter) => chapter.number === number) || null;
  }

  async findFile(number) {
    for (const candidate of this.orderedCandidates(number)) {
      const path = this.pathFor(candidate);
      if (await urlExists(path)) {
        this.rememberCandidatePattern(number, candidate);
        return candidate;
      }
    }
    return null;
  }

  orderedCandidates(number) {
    const candidates = chapterCandidates(number);
    if (!this.preferredChapterWidth) return candidates;
    return [...candidates].sort((left, right) => {
      const leftMatch = this.candidateWidth(left) === this.preferredChapterWidth ? 0 : 1;
      const rightMatch = this.candidateWidth(right) === this.preferredChapterWidth ? 0 : 1;
      return leftMatch - rightMatch;
    });
  }

  rememberCandidatePattern(number, candidate) {
    if (Number(number) >= 10) return;
    this.preferredChapterWidth = this.candidateWidth(candidate);
  }

  candidateWidth(candidate) {
    return String(candidate).replace(/\.html$/i, "").length;
  }

  pathFor(file) {
    return `./books/${this.bookId}/chapters/${file}`;
  }

  has(number) {
    return this.fileByNumber.has(number);
  }

  getFile(number) {
    return this.fileByNumber.get(number);
  }

  getFirstChapterNumber() {
    return this.chapters[0]?.number ?? 1;
  }

  getLastChapterNumber() {
    return this.chapters[this.chapters.length - 1]?.number ?? 1;
  }

  getNearest(number) {
    if (this.has(number)) return number;
    if (number === 0 && this.has(1)) return 1;
    const available = this.chapters.map((chapter) => chapter.number);
    if (!available.length) return 1;
    return available.reduce((best, current) => Math.abs(current - number) < Math.abs(best - number) ? current : best, available[0]);
  }

  getAdjacent(number) {
    const index = this.chapters.findIndex((chapter) => chapter.number === number);
    return {
      prev: index > 0 ? this.chapters[index - 1] : null,
      next: index >= 0 && index < this.chapters.length - 1 ? this.chapters[index + 1] : null
    };
  }

  // Соседи по уже проверенным номерам: глава; null — соседа точно нет;
  // undefined — между ним и текущей главой есть непроверенные номера.
  getNeighbors(number) {
    const max = this.getMaxChapterNumber();
    const find = (step) => {
      for (let candidate = number + step; candidate >= 0 && candidate <= max; candidate += step) {
        if (this.fileByNumber.has(candidate)) return this.getChapter(candidate);
        if (!this.absentNumbers.has(candidate)) return undefined;
      }
      return null;
    };
    return { prev: find(-1), next: find(1) };
  }

  // Ближайшая существующая глава в сторону step (−1 или +1); номера по пути проверяются.
  async findNeighbor(number, step) {
    const max = this.getMaxChapterNumber();
    for (let candidate = number + step; candidate >= 0 && candidate <= max; candidate += step) {
      const chapter = await this.resolveNumber(candidate);
      if (chapter) return chapter;
    }
    return null;
  }

  getChapterText(number) {
    const file = this.getFile(number);
    if (!file) return Promise.reject(new Error(`Глава ${number} не найдена`));
    if (!this.textCache.has(number)) {
      const promise = fetchText(this.pathFor(file)).catch((error) => {
        this.textCache.delete(number);
        throw error;
      });
      this.textCache.set(number, promise);
    }
    return this.textCache.get(number);
  }

  async loadTitle(number) {
    const file = this.getFile(number);
    if (!file) return null;
    const html = await this.getChapterText(number);
    const doc = new DOMParser().parseFromString(html, "text/html");
    const title = doc.querySelector("h1, h2")?.textContent?.trim();
    const fallback = number === 0 ? "Предисловие" : `Глава ${number}`;
    const resolved = title || fallback;
    this.titleByNumber.set(number, resolved);
    const chapter = this.chapters.find((item) => item.number === number);
    if (chapter) chapter.title = resolved;
    return resolved;
  }

  async loadChapterHtml(number) {
    const html = await this.getChapterText(number);
    return sanitizeTrustedHtml(html);
  }
}
