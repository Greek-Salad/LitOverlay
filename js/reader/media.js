import { normalizeSpaces, resolveMediaPath } from "../core/utils.js";

export class MediaInjector {
  constructor({ bookId, rules, audioController, reportWarning }) {
    this.bookId = bookId;
    this.rules = rules || [];
    this.audioController = audioController;
    this.reportWarning = reportWarning;
  }

  apply(chapterNumber, container) {
    const rules = this.rules.filter((rule) => Number(rule.chapter) === Number(chapterNumber));
    for (const rule of rules) {
      const target = this.findTarget(container, rule);
      if (!target) {
        this.reportWarning({
          type: "media",
          id: rule.id || rule.type,
          chapter: chapterNumber,
          anchor: rule.anchor
        });
        continue;
      }
      if (rule.type === "audio") {
        const launcher = this.createAudio(rule);
        if (launcher) this.insert(rule.position, target, launcher);
      } else {
        this.insertImages(rule, target, chapterNumber);
      }
    }
  }

  findTarget(container, rule) {
    const elements = Array.from(container.querySelectorAll("p, blockquote"));
    const exact = elements.find((element) => element.textContent.includes(rule.anchor));
    if (exact) return exact;
    const normalizedAnchor = normalizeSpaces(rule.anchor);
    return elements.find((element) => normalizeSpaces(element.textContent).includes(normalizedAnchor));
  }

  createAudio(rule) {
    const track = this.audioController.register(rule);
    return this.audioController.createLauncher(track);
  }

  insertImages(rule, target, chapterNumber) {
    const figure = document.createElement("figure");
    figure.className = "media-container media-figure";
    if (rule.width) figure.style.width = rule.width;
    const replacing = rule.position === "instead";
    const loads = [];
    figure.hidden = replacing;
    for (const [index, src] of (rule.src || []).entries()) {
      const resolvedSrc = resolveMediaPath(this.bookId, src);
      const img = document.createElement("img");
      img.className = "media-image";
      img.alt = rule.alt || rule.caption || `Иллюстрация ${index + 1}`;
      img.loading = replacing ? "eager" : "lazy";
      if (rule.width) img.style.width = rule.width;
      if (rule.height) img.style.height = rule.height;
      img.addEventListener("error", () => {
        this.reportWarning({
          type: "media-file",
          id: `${rule.id || rule.type || "media"}:${index}`,
          chapter: chapterNumber,
          anchor: rule.anchor,
          src: resolvedSrc
        });
      }, { once: true });
      if (replacing) {
        loads.push(new Promise((resolve, reject) => {
          img.addEventListener("load", resolve, { once: true });
          img.addEventListener("error", reject, { once: true });
        }));
      }
      img.src = resolvedSrc;
      figure.append(img);
    }
    if (rule.caption) {
      const caption = document.createElement("figcaption");
      caption.className = "media-caption";
      caption.textContent = rule.caption;
      figure.append(caption);
    }
    if (replacing && !figure.hasChildNodes()) return;
    this.insert(rule.position, target, figure);
    if (replacing) this.handleInstead(figure, target, rule, chapterNumber, loads);
  }

  async handleInstead(figure, target, rule, chapterNumber, loads) {
    target.dataset.mediaFallback = "true";
    const timer = window.setTimeout(() => {
      figure.remove();
      this.reportWarning({
        type: "media-timeout",
        id: rule.id || rule.type || "media",
        chapter: chapterNumber,
        anchor: rule.anchor,
        src: (rule.src || []).join(", ")
      });
    }, 10000);
    try {
      await Promise.all(loads);
      if (!figure.parentNode) return; // A timeout already discarded this replacement.
      figure.hidden = false;
      target.remove();
    } catch {
      figure.remove(); // The individual image reports the failed file. Keep the paragraph.
    } finally {
      window.clearTimeout(timer);
    }
  }

  insert(position, target, node) {
    if (position === "before" || position === "instead") {
      target.before(node);
    } else {
      target.after(node);
    }
  }
}
