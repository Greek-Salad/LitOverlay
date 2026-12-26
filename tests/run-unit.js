import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAnchors } from "./check-anchors.js";
import { adjustHex, bookUrl, chapterCandidates, formatVolume, getBookIdFromLocation, mix } from "../js/core/utils.js";
import { chapterNumbers, visibleLength, withCharCount } from "../tools/count-volume.js";
import { AudioController, audioTrackId, getSliderPercent, isPrimarySliderPointer } from "../js/reader/audio.js";
import {
  clearBookProgress,
  getLegacyLastChapter,
  loadAgeGate,
  loadReaderSettings,
  loadTheme,
  loadReadingProgress,
  reloadScrollPercent,
  saveAgeGateConfirmed,
  saveBookProgress,
  READER_FONTS,
  saveReaderSettings,
  STANDARD_THEMES
} from "../js/core/storage.js";
import { ChapterResolver, loadBookInfo, loadLibraryBooks } from "../js/data/books.js";

class MemoryStorage {
  constructor() {
    this.map = new Map();
  }

  getItem(key) {
    return this.map.has(key) ? this.map.get(key) : null;
  }

  setItem(key, value) {
    this.map.set(key, String(value));
  }

  removeItem(key) {
    this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }
}

globalThis.localStorage = new MemoryStorage();
globalThis.sessionStorage = new MemoryStorage();

assert.deepEqual(chapterCandidates(7), ["7.html", "07.html", "007.html", "0007.html"]);
assert.deepEqual(chapterCandidates(0), ["0.html", "00.html", "000.html", "0000.html"]);
assert.equal(bookUrl("hellfire"), "./book.html?id=hellfire");
assert.equal(bookUrl("train", 3), "./book.html?id=train&chapter=3");
assert.equal(getBookIdFromLocation({ search: "?id=digitalfever", pathname: "/book.html" }), "digitalfever");
assert.equal(getBookIdFromLocation({ search: "?id=train", pathname: "/book" }), "train");
assert.equal(getBookIdFromLocation({ search: "", pathname: "/book/mondschein" }), "mondschein");
assert.equal(mix("#000000", "#ffffff", 0.5), "#808080");
assert.equal(adjustHex("#202124", 0.15), "#46474a");
assert.equal(adjustHex("#ffffff", -0.15), "#d9d9d9");
const serveConfig = JSON.parse(readFileSync(new URL("../serve.json", import.meta.url), "utf8"));
assert.equal(serveConfig.cleanUrls, false);
assert.equal(serveConfig.directoryListing, false);
assert.deepEqual(serveConfig.rewrites, [{ source: "/", destination: "/index.html" }]);

const slider = { getBoundingClientRect: () => ({ left: 100, width: 200 }) };
assert.equal(getSliderPercent(slider, { clientX: 150 }), 0.25);
assert.equal(getSliderPercent(slider, { clientX: 20 }), 0);
assert.equal(getSliderPercent(slider, { clientX: 360 }), 1);
assert.equal(isPrimarySliderPointer({ button: 0 }), true);
assert.equal(isPrimarySliderPointer({ button: 2 }), false);
assert.deepEqual(STANDARD_THEMES.light, { bg: "#f7f8f4", text: "#242424" });
assert.equal(
  audioTrackId({ chapter: 15, src: ["media/audio/burial.mp3"] }, "./books/mondschein/media/audio/burial.mp3"),
  "15:./books/mondschein/media/audio/burial.mp3"
);

const OriginalAudio = globalThis.Audio;
globalThis.Audio = class {
  constructor(src) {
    this.src = src;
    this.paused = true;
    this.currentTime = 0;
    this.duration = Number.NaN;
    this.seekable = { length: 0 };
  }

  addEventListener() {}

  play() {
    this.paused = false;
    return Promise.resolve();
  }

  pause() {
    this.paused = true;
  }
};
const registerController = new AudioController({ bookId: "demo" });
const firstTrack = registerController.register({ chapter: 3, src: ["media/audio/theme.mp3"], title: "Artist — Theme" });
const secondTrack = registerController.register({ chapter: 3, src: ["media/audio/theme.mp3"], title: "Artist — Theme" });
assert.equal(firstTrack, secondTrack);
assert.equal(registerController.tracks.length, 1);
globalThis.Audio = OriginalAudio;

const seekEvents = [];
const fakeAudio = {
  paused: false,
  duration: 100,
  currentTime: 0,
  seekable: { length: 0 },
  pause() {
    seekEvents.push("pause");
    this.paused = true;
  },
  play() {
    seekEvents.push("play");
    this.paused = false;
    return Promise.resolve();
  }
};
const seekController = Object.create(AudioController.prototype);
let settleCalls = 0;
seekController.updateGlobalState = () => {};
seekController.setAudioCurrentTime = (audio, target) => {
  seekEvents.push(`set:${target}`);
  audio.currentTime = target;
};
seekController.canSeekTo = () => false;
seekController.settleSeek = async () => {
  settleCalls += 1;
  return settleCalls > 1;
};
seekController.ensureSeekableSource = async (track) => {
  seekEvents.push(`fallback-paused:${track.audio.paused}`);
};
const fakeTrack = {
  audio: fakeAudio,
  pendingSeekPercent: 0.75,
  visualSeekTime: null,
  resumeAfterSeek: false,
  seekVersion: 1
};
await seekController.seekTrack(fakeTrack);
assert.deepEqual(seekEvents, ["pause", "set:75", "fallback-paused:true", "set:75", "play"]);
assert.equal(fakeTrack.visualSeekTime, null);
assert.equal(fakeTrack.resumeAfterSeek, false);

const cancelSeekEvents = [];
const cancelAudio = {
  ...fakeAudio,
  paused: false,
  currentTime: 0,
  pause() {
    cancelSeekEvents.push("pause");
    this.paused = true;
  },
  play() {
    cancelSeekEvents.push("play");
    this.paused = false;
    return Promise.resolve();
  }
};
let cancelSettleCalls = 0;
const cancelSeekController = Object.create(AudioController.prototype);
cancelSeekController.updateGlobalState = () => {};
cancelSeekController.setAudioCurrentTime = (audio, target) => {
  cancelSeekEvents.push(`set:${target}`);
  audio.currentTime = target;
};
cancelSeekController.canSeekTo = () => false;
cancelSeekController.settleSeek = async () => {
  cancelSettleCalls += 1;
  return cancelSettleCalls > 1;
};
cancelSeekController.ensureSeekableSource = async (track) => {
  cancelSeekEvents.push(`fallback-paused:${track.audio.paused}`);
  track.resumeAfterSeek = false;
};
const cancelTrack = {
  audio: cancelAudio,
  pendingSeekPercent: 0.75,
  visualSeekTime: null,
  resumeAfterSeek: false,
  seekVersion: 1
};
await cancelSeekController.seekTrack(cancelTrack);
assert.deepEqual(cancelSeekEvents, ["pause", "set:75", "fallback-paused:true", "set:75"]);
assert.equal(cancelTrack.visualSeekTime, null);
assert.equal(cancelTrack.resumeAfterSeek, false);

localStorage.clear();
localStorage.setItem("readerSettings", JSON.stringify({ fontSize: 99, textWidth: 10, lineHeight: 9 }));
assert.deepEqual(loadReaderSettings().value, {
  fontFamily: "Lato",
  fontSize: 24,
  textWidth: 400,
  lineHeight: 2.4,
  lastChapter: 1
});
localStorage.setItem("readerSettings", JSON.stringify({
  fontFamily: "Antiqua",
  fontSize: 21,
  textWidth: 900,
  lineHeight: 1.8,
  lastChapter: 16,
  experimental: "keep"
}));
assert.equal(getLegacyLastChapter(loadReaderSettings().raw), 16);
assert.equal(getLegacyLastChapter({ lastChapter: 1 }), null);
saveReaderSettings({ fontSize: 20 });
assert.deepEqual(JSON.parse(localStorage.getItem("readerSettings")), {
  fontFamily: "Antiqua",
  fontSize: 20,
  textWidth: 900,
  lineHeight: 1.8,
  lastChapter: 16,
  experimental: "keep"
});

localStorage.setItem("readerSettings", JSON.stringify({ fontFamily: "NoSuchFont", fontSize: 18 }));
assert.equal(loadReaderSettings().value.fontFamily, "Lato", "Unknown font must fall back to the default one");
assert.equal(loadReaderSettings().value.fontSize, 18, "Other settings stay when the font falls back");
const readerSource = readFileSync(new URL("../js/reader.js", import.meta.url), "utf8");
const fontSelect = readerSource.slice(readerSource.indexOf("data-font-family>"), readerSource.indexOf("</select>", readerSource.indexOf("data-font-family>")));
assert.deepEqual([...fontSelect.matchAll(/<option value="([^"]+)"/g)].map((match) => match[1]), READER_FONTS, "READER_FONTS must match the font select");

localStorage.setItem("themePreset", JSON.stringify("light"));
localStorage.setItem("themeColors", JSON.stringify({ bg: "#ffffff", text: "#000000" }));
assert.deepEqual(loadTheme().value, {
  preset: "light",
  colors: STANDARD_THEMES.light
});
localStorage.setItem("themePreset", JSON.stringify("custom"));
localStorage.setItem("themeColors", JSON.stringify({ bg: "#123456", text: "#abcdef" }));
assert.deepEqual(loadTheme().value, {
  preset: "custom",
  colors: { bg: "#123456", text: "#abcdef" }
});
localStorage.setItem("themePreset", JSON.stringify("custom"));
localStorage.setItem("themeColors", JSON.stringify({ bg: "tomato", text: "#abc" }));
assert.deepEqual(loadTheme().value, {
  preset: "custom",
  colors: { bg: "#202124", text: "#abc" }
});

saveBookProgress("mondschein", { chapter: 12, scrollPercent: 47.4, timestamp: 123 });
assert.equal(reloadScrollPercent("mondschein", 12, { chapter: 12, scrollPercent: 80 }), 47, "Перезагрузка использует позицию своей вкладки");
assert.equal(reloadScrollPercent("mondschein", 13, { chapter: 12, scrollPercent: 80 }), 0, "Позиция другой главы не переносится");
assert.equal(reloadScrollPercent("other", 12, { chapter: 12, scrollPercent: 22 }), 22, "Старая закладка доступна без записи этой вкладки");
assert.deepEqual(loadReadingProgress().value.mondschein, {
  chapter: 12,
  scrollPercent: 47,
  timestamp: 123
});
clearBookProgress("mondschein");
assert.equal(reloadScrollPercent("mondschein", 12, loadReadingProgress().value.mondschein), 0);
localStorage.setItem("readingProgress", JSON.stringify({
  mondschein: { chapter: 16, scrollPercent: 105, timestamp: 456 },
  broken: { chapter: "nope", scrollPercent: 50, timestamp: 1 }
}));
assert.deepEqual(loadReadingProgress().value, {
  mondschein: { chapter: 16, scrollPercent: 100, timestamp: 456 }
});

localStorage.setItem("ageGateConfirmed", JSON.stringify(true));
localStorage.setItem("ageGateConfirmedTimestamp", JSON.stringify(Date.now()));
assert.equal(loadAgeGate().value.confirmed, true);
localStorage.setItem("ageGateConfirmedTimestamp", JSON.stringify(Date.now() - 25 * 60 * 60 * 1000));
assert.equal(loadAgeGate().value.confirmed, false);
saveAgeGateConfirmed();
assert.equal(JSON.parse(localStorage.getItem("ageGateConfirmed")), true);
assert.equal(Number.isFinite(JSON.parse(localStorage.getItem("ageGateConfirmedTimestamp"))), true);

const indexHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const bookHtml = readFileSync(new URL("../book.html", import.meta.url), "utf8");
for (const html of [indexHtml, bookHtml]) {
  assert.ok(html.includes('light: { bg: "#f7f8f4", text: "#242424" }'), "Expected early theme bootstrap to use remaster light colors");
  assert.ok(html.includes('safePreset === "custom"'), "Expected early theme bootstrap to treat custom colors separately");
}

const existing = new Set([
  "./books/demo/chapters/00.html",
  "./books/demo/chapters/7.html",
  "./books/demo/chapters/08.html"
]);

globalThis.fetch = async (url) => ({
  ok: existing.has(url),
  status: existing.has(url) ? 200 : 404,
  json: async () => ({}),
  text: async () => ""
});

const resolver = new ChapterResolver("demo", { totalChapters: 8, hasPreface: false });
await resolver.resolve();
assert.equal(resolver.getFile(0), "00.html");
assert.equal(resolver.getFile(7), "7.html");
assert.equal(resolver.getFile(8), "08.html");
assert.equal(resolver.chapters.length, 3);

// Соседи главы: undefined, пока номера между не проверены; пропуски в нумерации обходятся.
const gapExisting = new Set([
  "./books/gap/chapters/01.html",
  "./books/gap/chapters/02.html",
  "./books/gap/chapters/04.html",
  "./books/gap/chapters/05.html"
]);
globalThis.fetch = async (url) => ({
  ok: gapExisting.has(url),
  status: gapExisting.has(url) ? 200 : 404,
  json: async () => ({}),
  text: async () => ""
});
const gapResolver = new ChapterResolver("gap", { totalChapters: 6 });
await gapResolver.resolveNumber(4);
assert.deepEqual(gapResolver.getNeighbors(4), { prev: undefined, next: undefined }, "Unchecked neighbours must stay unknown");
assert.equal((await gapResolver.findNeighbor(4, -1))?.number, 2, "Absent chapter 3 must be skipped");
assert.equal(gapResolver.getNeighbors(4).prev?.number, 2);
assert.equal((await gapResolver.findNeighbor(4, 1))?.number, 5);
assert.equal(await gapResolver.findNeighbor(5, 1), null, "Chapter 6 is absent: no next chapter");
assert.equal(gapResolver.getNeighbors(5).next, null);
assert.equal(await gapResolver.findNeighbor(1, -1), null, "No preface: no previous chapter");
assert.equal(gapResolver.getNeighbors(1).prev, null);

const paddedExisting = new Set([
  "./books/padded/chapters/00.html",
  "./books/padded/chapters/01.html",
  "./books/padded/chapters/02.html"
]);
const paddedRequests = [];
globalThis.fetch = async (url) => {
  paddedRequests.push(url);
  return {
    ok: paddedExisting.has(url),
    status: paddedExisting.has(url) ? 200 : 404,
    json: async () => ({}),
    text: async () => ""
  };
};

const paddedResolver = new ChapterResolver("padded", { totalChapters: 2 });
await paddedResolver.resolve();
assert.equal(paddedResolver.getFile(1), "01.html");
assert.equal(paddedResolver.getFile(2), "02.html");
assert.ok(!paddedRequests.includes("./books/padded/chapters/1.html"));

const lazyExisting = new Set(["./books/lazy/chapters/15.html"]);
const lazyRequests = [];
globalThis.fetch = async (url, options = {}) => {
  lazyRequests.push({ url, method: options.method || "GET" });
  return {
    ok: lazyExisting.has(url),
    status: lazyExisting.has(url) ? 200 : 404,
    json: async () => ({}),
    text: async () => ""
  };
};

const lazyResolver = new ChapterResolver("lazy", { totalChapters: 40 });
const lazyChapter = await lazyResolver.resolveNumber(15);
assert.equal(lazyChapter.number, 15);
assert.deepEqual(lazyResolver.chapters.map((chapter) => chapter.number), [15]);
assert.equal(lazyResolver.resolvedAll, false);
assert.ok(lazyRequests.every((request) => request.url.includes("/15.html")));

const cachedExisting = new Set(["./books/cached/chapters/05.html"]);
let cachedTextFetches = 0;
globalThis.fetch = async (url, options = {}) => {
  const method = options.method || "GET";
  if (method === "GET" && url === "./books/cached/chapters/05.html") cachedTextFetches += 1;
  return {
    ok: cachedExisting.has(url),
    status: cachedExisting.has(url) ? 200 : 404,
    json: async () => ({}),
    text: async () => "<h2>Глава 5</h2><p>Текст</p>"
  };
};
const cachedResolver = new ChapterResolver("cached", { totalChapters: 5 });
await cachedResolver.resolveNumber(5);
const firstText = await cachedResolver.getChapterText(5);
const secondText = await cachedResolver.getChapterText(5);
assert.equal(firstText, secondText);
assert.equal(cachedTextFetches, 1, "Chapter text must be fetched once and served from cache afterwards");
await assert.rejects(() => cachedResolver.getChapterText(6), /Глава 6 не найдена/);

// Network failure must not mark chapters absent: a suspended mobile tab would
// otherwise permanently lose real chapters until a full page reload.
let networkUp = false;
const flakyExisting = new Set(["./books/flaky/chapters/07.html"]);
globalThis.fetch = async (url) => {
  if (!networkUp) throw new TypeError("Failed to fetch");
  return {
    ok: flakyExisting.has(url),
    status: flakyExisting.has(url) ? 200 : 404,
    json: async () => ({}),
    text: async () => "<h2>Глава 7</h2>"
  };
};
const flakyResolver = new ChapterResolver("flaky", { totalChapters: 7 });
await assert.rejects(() => flakyResolver.resolveNumber(7), /Failed to fetch/);
assert.equal(flakyResolver.absentNumbers.has(7), false, "Network failure must not mark chapter 7 absent");
networkUp = true;
const recovered = await flakyResolver.resolveNumber(7);
assert.equal(recovered?.number, 7, "Chapter must resolve once the network is back");

// Объём произведения: знаки с пробелами видимого текста и вывод в карточке.
assert.equal(formatVolume(456507), "456\u00a0507\u00a0зн., 11,41\u00a0а.л.");
assert.equal(formatVolume(28999), "28\u00a0999\u00a0зн., 0,72\u00a0а.л.");
assert.equal(visibleLength("<h2>Глава 1</h2>\n<p>Один  два\n три.</p>\n<p><br></p>"), 20, "Разметка, лишние пробелы и пустые абзацы не считаются");
assert.equal(visibleLength("<p>«Слово&nbsp;— слово&hellip;»</p>"), 16, "Сущности декодируются, неразрывный пробел считается");
assert.equal(visibleLength("<pre>«Initium!\nFinis!»</pre>"), 16, "Строки внутри <pre> — разрывы, а не пробелы");
assert.equal(visibleLength("<blockquote>Раз\n<br>два</blockquote>"), 6, "<br> — разрыв строки");
assert.equal(visibleLength("<p>Текст</p>\n<div class=\"chapter-publish-date\">27.10.2025</div>"), 5, "Служебная дата публикации не считается");
assert.equal(visibleLength("<p>ав\u00adтор\u200b</p>"), 5, "Невидимые символы не считаются");
assert.deepEqual(chapterNumbers({ totalChapters: 3, hasPreface: true }), [0, 1, 2, 3]);
assert.deepEqual(chapterNumbers({ totalChapters: 2 }), [1, 2]);
assert.equal(
  withCharCount('{\n    "id": "x",\n    "totalChapters": 3,\n    "hasMedia": false\n}', 42),
  '{\n    "id": "x",\n    "totalChapters": 3,\n    "charCount": 42,\n    "hasMedia": false\n}'
);
assert.equal(
  withCharCount('{\n  "totalChapters": 3,\n  "charCount": 7,\n  "tags": ["a", "b"]\n}', 9),
  '{\n  "totalChapters": 3,\n  "charCount": 9,\n  "tags": ["a", "b"]\n}'
);
assert.equal(JSON.parse(withCharCount('{\n  "id": "x",\n  "totalChapters": 3\n}', 5)).charCount, 5);

const catalogEntries = ["old", "missing", { id: "inline", tags: ["legacy"], published: false }, "broken", "offline", "draft", "new"];
const metadata = {
  "./books/index.json": { books: catalogEntries, lastUpdated: "2026-12-01" },
  "./books/old/info.json": { title: "Старая книга" },
  "./books/inline/info.json": { id: "alternate-id" },
  "./books/draft/info.json": { published: false },
  "./books/new/info.json": { published: true }
};
globalThis.fetch = async (url) => {
  if (url.includes("/offline/")) throw new TypeError("Network unavailable");
  if (url.includes("/broken/")) return new Response("{", { status: 200 });
  return Object.hasOwn(metadata, url) ? Response.json(metadata[url]) : new Response(null, { status: 404 });
};
const catalog = await loadLibraryBooks();
assert.equal(catalog.lastUpdated, "2026-12-01");
assert.deepEqual(catalog.books.map((book) => book.folderId), ["old", "inline", "new"]);
assert.deepEqual(catalog.books[1], { id: "alternate-id", folderId: "inline", tags: ["legacy"], published: true });
assert.equal((await loadBookInfo("draft")).published, false, "Прямая ссылка открывает метаданные скрытой книги");
metadata["./books/missing/info.json"] = { published: true };
assert.deepEqual((await loadLibraryBooks()).books.map((book) => book.folderId), ["old", "missing", "inline", "new"]);
delete metadata["./books/missing/info.json"];
metadata["./books/index.json"].books = ["missing", "draft"];
assert.deepEqual((await loadLibraryBooks()).books, []);
delete metadata["./books/index.json"];
await assert.rejects(loadLibraryBooks, /index\.json.*404/);

const anchorRoot = mkdtempSync(join(tmpdir(), "litoverlay-anchors-"));
try {
  const book = join(anchorRoot, "sample");
  const chapters = join(book, "chapters");
  mkdirSync(chapters, { recursive: true });
  writeFileSync(join(book, "hint-rules.json"), JSON.stringify({ hints: [{ chapter: 1, text: "маяк" }] }));
  writeFileSync(join(book, "media-rules.json"), JSON.stringify({ media: [{ chapter: 0, anchor: "предисловие" }] }));
  writeFileSync(join(chapters, "0000.html"), "<p>Короткое предисловие</p>");
  let file = join(chapters, "chapter.tmp");
  writeFileSync(file, "<p>На берегу маяк.</p>");
  for (const name of ["1.html", "01.html", "001.html", "0001.html"]) {
    const next = join(chapters, name);
    renameSync(file, next);
    file = next;
    assert.deepEqual(checkAnchors(anchorRoot), { problems: [], stats: { books: 1, hints: 1, media: 1, files: 0 } });
  }
  rmSync(file);
  const { problems } = checkAnchors(anchorRoot);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /файл главы не найден/);
} finally {
  rmSync(anchorRoot, { recursive: true, force: true });
}

console.log("Unit checks passed.");
