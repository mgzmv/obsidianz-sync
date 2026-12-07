"use strict";

const {
  Plugin,
  PluginSettingTab,
  Modal,
  Setting,
  Notice,
  requestUrl,
  normalizePath,
  TFile,
} = require("obsidian");

const FOLDER_MIME = "application/vnd.google-apps.folder";
const PLUGIN_ID = "obsidianz-sync";
const GITHUB_RAW_BASE = "https://raw.githubusercontent.com/mgzmv/obsidianz-sync/main";

const DEFAULT_SETTINGS = {
  clientId: "",
  clientSecret: "",
  refreshToken: "",
  autoSyncOnChange: true,
  autoSyncDelaySec: 10,
  autoPollEnabled: true,
  autoPollMinutes: 2,
  showNotices: false,
  hdrezkaDomain: "https://hdrezka.name",
  moviesFolder: "Кинотека/Фильмы",
  pspTheme: true,
  rootFolderId: "",
  lastSyncTime: 0,
  lastSyncSummary: "Ещё не синхронизировано",
  lastSyncLogs: [],
  syncedIndex: {},
};

const HDREZKA_TYPE_MAP = {
  films: "Фильм",
  series: "Сериал",
  cartoons: "Мультфильм",
  animation: "Аниме",
};

const HDREZKA_GENRE_MAP = {
  fiction: "Фантастика",
  action: "Боевик",
  drama: "Драма",
  comedy: "Комедия",
  thriller: "Триллер",
  horror: "Ужасы",
  detective: "Детектив",
  adventures: "Приключения",
  fantasy: "Фэнтези",
  melodrama: "Мелодрама",
  biographical: "Биография",
  historical: "История",
  crime: "Криминал",
  military: "Военный",
  family: "Семейный",
  musical: "Мюзикл",
  sport: "Спорт",
  western: "Вестерн",
  documentary: "Документальный",
  foreign: "Зарубежный",
  russian: "Русский",
  cognitive: "Познавательный",
  erotic: "Эротика",
  kids: "Детский",
  standup: "Стендап",
  short: "Короткометражка",
};

function escapeDriveQuery(str) {
  return String(str).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function sanitizeFileName(name) {
  return String(name)
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function yamlQuote(val) {
  const s = String(val ?? "").replace(/\r?\n/g, " ").trim();
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function todayIsoDate() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function guessMimeType(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (lower.endsWith(".canvas") || lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".base") || lower.endsWith(".yaml") || lower.endsWith(".yml")) return "text/yaml; charset=utf-8";
  if (lower.endsWith(".txt") || lower.endsWith(".csv")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".mp3")) return "audio/mpeg";
  if (lower.endsWith(".m4a")) return "audio/mp4";
  if (lower.endsWith(".wav")) return "audio/wav";
  if (lower.endsWith(".mp4")) return "video/mp4";
  return "application/octet-stream";
}

function isIgnoredPath(filePath) {
  const norm = normalizePath(filePath);
  if (!norm || norm.startsWith(".")) return true;
  const parts = norm.split("/");
  for (const part of parts) {
    if (!part || part.startsWith(".")) return true;
    const low = part.toLowerCase();
    if (low === "thumbs.db" || low === "desktop.ini" || low === ".ds_store") return true;
  }
  return false;
}

async function sha256Hex(arrayBuffer) {
  const buf = arrayBuffer || new ArrayBuffer(0);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

async function computeVaultKey(vaultName) {
  const enc = new TextEncoder().encode(vaultName);
  const hash = await sha256Hex(enc.buffer);
  const asciiPrefix = vaultName.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 20) || "vault";
  return `${asciiPrefix}_${hash.slice(0, 12)}`;
}

function encodePathProps(vaultPath) {
  const encoder = new TextEncoder();
  const props = {};
  let chunk = "";
  let chunkBytes = 0;
  let idx = 0;

  for (const ch of vaultPath) {
    const chLen = encoder.encode(ch).byteLength;
    if (chunkBytes + chLen > 90) {
      props[`p${idx}`] = chunk;
      idx++;
      chunk = ch;
      chunkBytes = chLen;
    } else {
      chunk += ch;
      chunkBytes += chLen;
    }
  }
  if (chunk.length > 0 || idx === 0) {
    props[`p${idx}`] = chunk;
    idx++;
  }
  props.pc = String(idx);
  return props;
}

function decodePathProps(appProps) {
  if (!appProps) return null;
  const count = parseInt(appProps.pc || "0", 10);
  if (!count || count <= 0) return null;
  let out = "";
  for (let i = 0; i < count; i++) {
    if (typeof appProps[`p${i}`] !== "string") return null;
    out += appProps[`p${i}`];
  }
  return normalizePath(out);
}

function buildMultipartBody(metadataObj, fileArrayBuffer, fileMimeType) {
  const boundary =
    "obsidianz_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 10);
  const encoder = new TextEncoder();
  const headerPart = encoder.encode(
    `--${boundary}\r\n` +
      `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadataObj)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${fileMimeType}\r\n\r\n`
  );
  const fileBytes = new Uint8Array(fileArrayBuffer || new ArrayBuffer(0));
  const footerPart = encoder.encode(`\r\n--${boundary}--\r\n`);

  const combined = new Uint8Array(
    headerPart.byteLength + fileBytes.byteLength + footerPart.byteLength
  );
  combined.set(headerPart, 0);
  combined.set(fileBytes, headerPart.byteLength);
  combined.set(footerPart, headerPart.byteLength + fileBytes.byteLength);

  return {
    boundary,
    bodyBuffer: combined.buffer,
  };
}

function formatConflictPath(originalPath) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(
    now.getHours()
  )}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  const slashIdx = originalPath.lastIndexOf("/");
  const dir = slashIdx >= 0 ? originalPath.slice(0, slashIdx + 1) : "";
  const filename = slashIdx >= 0 ? originalPath.slice(slashIdx + 1) : originalPath;
  const dotIdx = filename.lastIndexOf(".");
  if (dotIdx > 0) {
    return `${dir}${filename.slice(0, dotIdx)} (конфликт ${stamp})${filename.slice(dotIdx)}`;
  }
  return `${dir}${filename} (конфликт ${stamp})`;
}

function formatTimeShort(ts) {
  if (!ts) return "—";
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// --- HDRezka Live Search & Metadata Helpers ---
function parseHdrezkaAjaxHtml(html, baseDomain) {
  const doc = new DOMParser().parseFromString(html || "", "text/html");
  const links = Array.from(doc.querySelectorAll("ul.b-search__section_list li a"));
  const results = [];

  for (const a of links) {
    let href = a.getAttribute("href") || "";
    if (!href) continue;
    if (href.startsWith("/")) {
      href = baseDomain.replace(/\/+$/, "") + href;
    }

    const entyEl = a.querySelector(".enty");
    const title = entyEl ? entyEl.textContent.trim() : "";
    if (!title) continue;

    const ratingEl = a.querySelector(".rating i");
    const ratingTitle = (ratingEl && ratingEl.getAttribute("title")) || "";
    const ratingVal = ratingEl ? parseFloat(ratingEl.textContent.trim()) : NaN;
    // Keep rating from search dropdown ONLY if HDRezka explicitly marked it as IMDb
    const imdbFromSearch =
      !isNaN(ratingVal) && /imdb/i.test(ratingTitle) ? ratingVal : null;

    // Extract text outside .enty and .rating, e.g. " (Interstellar, 2014)"
    const clone = a.cloneNode(true);
    const cEnty = clone.querySelector(".enty");
    if (cEnty) cEnty.remove();
    const cRating = clone.querySelector(".rating");
    if (cRating) cRating.remove();
    const extraText = clone.textContent.trim();

    let year = null;
    let origTitle = "";
    const parenMatch = extraText.match(/^\((.*)\)$/);
    const inner = parenMatch ? parenMatch[1].trim() : extraText.replace(/^[(\s]+|[)\s]+$/g, "");

    if (inner) {
      const yearMatch = inner.match(/\b(19\d{2}|20\d{2})\b/);
      if (yearMatch) {
        year = parseInt(yearMatch[1], 10);
      }
      const parts = inner
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const nonMetaParts = parts.filter(
        (p) =>
          !/^(19\d{2}|20\d{2})(\s*-\s*.*)?$/.test(p) &&
          !/^(сериал|мультфильм|аниме|фильм|тв|шоу)$/i.test(p)
      );
      if (nonMetaParts.length > 0) {
        origTitle = nonMetaParts.join(", ");
      }
    }

    // Parse category and genre from URL path: /films/fiction/2259-...
    let type = "Фильм";
    let genre = "";
    try {
      const u = new URL(href);
      const segs = u.pathname.split("/").filter(Boolean);
      if (segs.length >= 1 && HDREZKA_TYPE_MAP[segs[0]]) {
        type = HDREZKA_TYPE_MAP[segs[0]];
      }
      if (segs.length >= 2 && HDREZKA_GENRE_MAP[segs[1]]) {
        genre = HDREZKA_GENRE_MAP[segs[1]];
      }
    } catch {}

    results.push({
      title,
      origTitle,
      year,
      type,
      genre,
      imdbRating: imdbFromSearch,
      hdrezkaUrl: href,
      rawMeta: inner,
    });
  }

  return results;
}

class AddMovieModal extends Modal {
  constructor(app, plugin) {
    super(app);
    this.plugin = plugin;
    this.results = [];
    this.selected = null;
    this.myRating = 8;
    this.status = "Просмотрено";
    this.watchedDate = todayIsoDate();
    this.reviewText = "";
    this.searchTimer = null;
  }

  onOpen() {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("obsidianz-movie-modal");

    contentEl.createEl("h2", { text: "🎬 Добавить фильм или сериал (HDRezka)" });

    const searchRow = contentEl.createDiv({ cls: "obsidianz-search-row" });
    const searchInput = searchRow.createEl("input", {
      type: "text",
      cls: "obsidianz-search-input",
      placeholder: "Введите название (например: Интерстеллар, Джентльмены)...",
    });

    const searchBtn = searchRow.createEl("button", { text: "Найти" });

    const resultsContainer = contentEl.createDiv({ cls: "obsidianz-results-list" });
    resultsContainer.style.display = "none";

    const formSection = contentEl.createDiv({ cls: "obsidianz-form-section" });
    formSection.style.display = "none";

    const selectedHeader = formSection.createEl("div", {
      cls: "obsidianz-status-box",
    });

    // Status selector
    let statusDropdown = null;
    new Setting(formSection).setName("Статус").addDropdown((dd) => {
      statusDropdown = dd;
      dd.addOption("Просмотрено", "✅ Просмотрено");
      dd.addOption("Любимое", "🏆 Любимое");
      dd.addOption("Смотрю", "▶️ Смотрю сейчас");
      dd.addOption("Хочу посмотреть", "🎯 Хочу посмотреть");
      dd.addOption("Брошено", "⏹ Брошено");
      dd.setValue(this.status);
      dd.onChange((val) => {
        this.status = val;
        if (val === "Хочу посмотреть") {
          this.myRating = null;
          renderRatingButtons();
        } else if (this.myRating === null) {
          this.myRating = 8;
          renderRatingButtons();
        }
      });
    });

    // 1..10 Rating quick buttons
    formSection.createEl("div", {
      text: "Моя оценка:",
      attr: { style: "font-weight: 600; margin-top: 8px;" },
    });
    const ratingGrid = formSection.createDiv({ cls: "obsidianz-rating-grid" });

    const renderRatingButtons = () => {
      ratingGrid.empty();
      const noneBtn = ratingGrid.createEl("button", {
        text: "Без оценки",
        cls: "obsidianz-rating-btn" + (this.myRating === null ? " is-active" : ""),
      });
      noneBtn.onclick = () => {
        this.myRating = null;
        renderRatingButtons();
      };

      for (let r = 1; r <= 10; r++) {
        const b = ratingGrid.createEl("button", {
          text: String(r),
          cls: "obsidianz-rating-btn" + (this.myRating === r ? " is-active" : ""),
        });
        b.onclick = () => {
          this.myRating = r;
          renderRatingButtons();
        };
      }
    };
    renderRatingButtons();

    // Watched date
    new Setting(formSection).setName("Дата просмотра").addText((txt) => {
      txt.inputEl.type = "date";
      txt.setValue(this.watchedDate);
      txt.onChange((v) => {
        this.watchedDate = v || todayIsoDate();
      });
    });

    // Personal review
    formSection.createEl("div", {
      text: "Мои впечатления / заметка (необязательно):",
      attr: { style: "font-weight: 600; margin-top: 6px;" },
    });
    const reviewArea = formSection.createEl("textarea", {
      cls: "obsidianz-review-area",
      placeholder: "Чем запомнился фильм, с кем смотрел, любимый момент...",
    });
    reviewArea.addEventListener("input", () => {
      this.reviewText = reviewArea.value;
    });

    const saveBtn = formSection.createEl("button", {
      text: "✅ Сохранить в Кинотеку",
      cls: "mod-cta",
      attr: { style: "width: 100%; padding: 10px; font-size: 1em;" },
    });

    const selectMovie = (item, rowEl) => {
      this.selected = item;
      Array.from(resultsContainer.querySelectorAll(".obsidianz-result-item")).forEach((el) =>
        el.removeClass("is-selected")
      );
      rowEl.addClass("is-selected");

      selectedHeader.empty();
      selectedHeader.createEl("div", {
        text: `${item.title} ${item.year ? `(${item.year})` : ""}`,
        attr: { style: "font-weight: 700; font-size: 1.05em;" },
      });
      selectedHeader.createEl("div", {
        text: [
          item.type,
          item.genre,
          item.origTitle,
          item.imdbRating ? `IMDb ${item.imdbRating}` : "",
        ]
          .filter(Boolean)
          .join(" • "),
        attr: { style: "color: var(--text-muted); font-size: 0.88em; margin-top: 2px;" },
      });
      formSection.style.display = "block";
    };

    const runSearch = async () => {
      const q = searchInput.value.trim();
      if (q.length < 2) return;
      searchBtn.disabled = true;
      searchBtn.textContent = "Поиск...";
      resultsContainer.style.display = "block";
      resultsContainer.empty();
      resultsContainer.createDiv({
        text: "Ищем на HDRezka...",
        attr: { style: "padding: 12px; color: var(--text-muted);" },
      });

      try {
        const items = await this.plugin.searchHdrezka(q);
        resultsContainer.empty();
        if (!items.length) {
          resultsContainer.createDiv({
            text: "Ничего не найдено. Попробуйте уточнить название.",
            attr: { style: "padding: 12px; color: var(--text-muted);" },
          });
          return;
        }

        items.forEach((item, idx) => {
          const row = resultsContainer.createDiv({ cls: "obsidianz-result-item" });
          const left = row.createDiv();
          left.createDiv({ cls: "obsidianz-result-title", text: item.title });
          left.createDiv({
            cls: "obsidianz-result-sub",
            text: [item.type, item.genre, item.origTitle, item.year]
              .filter(Boolean)
              .join(" • "),
          });
          if (item.imdbRating) {
            row.createSpan({ cls: "obsidianz-kp-badge", text: `IMDb ${item.imdbRating}` });
          }
          row.onclick = () => selectMovie(item, row);
          if (idx === 0) {
            selectMovie(item, row);
          }
        });
      } catch (err) {
        resultsContainer.empty();
        resultsContainer.createDiv({
          text: `Ошибка поиска HDRezka: ${err.message || err}`,
          attr: { style: "padding: 12px; color: var(--color-red);" },
        });
      } finally {
        searchBtn.disabled = false;
        searchBtn.textContent = "Найти";
      }
    };

    searchBtn.onclick = runSearch;
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        runSearch();
      }
    });
    searchInput.addEventListener("input", () => {
      if (this.searchTimer) clearTimeout(this.searchTimer);
      if (searchInput.value.trim().length >= 3) {
        this.searchTimer = setTimeout(runSearch, 450);
      }
    });

    saveBtn.onclick = async () => {
      if (!this.selected) return;
      saveBtn.disabled = true;
      saveBtn.textContent = "Подтягиваем постер и описание...";
      try {
        const file = await this.plugin.createMovieCardFromItem(this.selected, {
          status: this.status,
          myRating: this.myRating,
          watchedDate: this.watchedDate,
          review: this.reviewText,
          openAfter: true,
        });
        new Notice(`🎬 Добавлено в Кинотеку: ${file.basename}`);
        this.close();
      } catch (err) {
        new Notice(`Ошибка сохранения: ${err.message || err}`, 6000);
        saveBtn.disabled = false;
        saveBtn.textContent = "✅ Сохранить в Кинотеку";
      }
    };

    setTimeout(() => searchInput.focus(), 50);
  }

  onClose() {
    if (this.searchTimer) clearTimeout(this.searchTimer);
    this.contentEl.empty();
  }
}

class ObsidianzSyncPlugin extends Plugin {
  async onload() {
    await this.loadSettings();
    this.applyPspTheme();

    this.accessToken = null;
    this.accessTokenExpiresAt = 0;
    this.isSyncing = false;
    this.pendingAutoSync = false;
    this.suppressEventsUntil = 0;
    this.inFlightPaths = new Set();
    this.debounceTimer = null;
    this.pollIntervalId = null;
    this.settingTab = null;

    this.movieRibbonEl = this.addRibbonIcon(
      "clapperboard",
      "Кинотека: Добавить фильм / сериал из HDRezka",
      () => {
        new AddMovieModal(this.app, this).open();
      }
    );

    this.ribbonEl = this.addRibbonIcon(
      "refresh-cw",
      "Obsidianz: Синхронизировать с Google Drive",
      async () => {
        await this.runSync("bidirectional", true);
      }
    );

    this.statusBarEl = this.addStatusBarItem();
    this.updateStatusBar("idle");

    this.addCommand({
      id: "add-movie",
      name: "🎬 Добавить фильм или сериал в Кинотеку (поиск HDRezka)",
      hotkeys: [{ modifiers: ["Mod", "Shift"], key: "m" }],
      callback: () => {
        new AddMovieModal(this.app, this).open();
      },
    });

    this.registerObsidianProtocolHandler("obsidianz-add-movie", () => {
      new AddMovieModal(this.app, this).open();
    });

    this.registerObsidianProtocolHandler("obsidianz-sync", () => {
      this.runSync("bidirectional", true);
    });

    this.addCommand({
      id: "sync",
      name: "Синхронизировать сейчас (Двусторонняя синхронизация)",
      callback: async () => {
        await this.runSync("bidirectional", true);
      },
    });

    this.addCommand({
      id: "pull",
      name: "Скачать изменения из Google Drive (Pull)",
      callback: async () => {
        await this.runSync("pull", true);
      },
    });

    this.addCommand({
      id: "push",
      name: "Отправить изменения в Google Drive (Push)",
      callback: async () => {
        await this.runSync("push", true);
      },
    });

    this.addCommand({
      id: "rescan",
      name: "Сбросить локальный кэш индекса и синхронизировать",
      callback: async () => {
        this.settings.syncedIndex = {};
        await this.saveSettings();
        await this.runSync("bidirectional", true);
      },
    });

    this.settingTab = new ObsidianzSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    const onVaultChange = (file) => {
      if (!this.settings.autoSyncOnChange || !this.isConfigured()) return;
      if (Date.now() < this.suppressEventsUntil) return;
      if (file && file.path && (isIgnoredPath(file.path) || this.inFlightPaths.has(file.path))) {
        return;
      }
      this.scheduleDebouncedSync();
    };

    this.registerEvent(this.app.vault.on("create", onVaultChange));
    this.registerEvent(this.app.vault.on("modify", onVaultChange));
    this.registerEvent(this.app.vault.on("delete", onVaultChange));
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        if (!this.settings.autoSyncOnChange || !this.isConfigured()) return;
        if (Date.now() < this.suppressEventsUntil) return;
        if (
          (file && this.inFlightPaths.has(file.path)) ||
          (oldPath && this.inFlightPaths.has(oldPath))
        ) {
          return;
        }
        this.scheduleDebouncedSync();
      })
    );

    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible" && this.isConfigured()) {
        if (Date.now() - (this.settings.lastSyncTime || 0) > 20_000) {
          this.runSync("bidirectional", false);
        }
      }
    });

    this.setupPolling();

    const injectBaseButtons = () => {
      const toolbars = document.querySelectorAll(".bases-toolbar");
      toolbars.forEach((tb) => {
        if (tb.querySelector(".obsidianz-hdrezka-toolbar-btn")) return;
        const leafEl = tb.closest(".workspace-leaf-content");
        const embedEl = tb.closest(".internal-embed");
        const titleText =
          (leafEl?.querySelector(".view-header-title")?.textContent || "") +
          " " +
          (embedEl?.getAttribute("src") || "");
        if (
          titleText.toLowerCase().includes("кино") ||
          titleText.toLowerCase().includes("фильм") ||
          titleText.toLowerCase().includes("movie")
        ) {
          const btn = document.createElement("div");
          btn.className = "bases-toolbar-item obsidianz-hdrezka-toolbar-btn";
          btn.textContent = "🎬 + HDRezka";
          btn.title = "Найти и добавить фильм или сериал из HDRezka";
          btn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            new AddMovieModal(this.app, this).open();
          });
          tb.appendChild(btn);
        }
      });
    };

    this.registerEvent(this.app.workspace.on("layout-change", () => setTimeout(injectBaseButtons, 150)));
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => setTimeout(injectBaseButtons, 150)));
    this.registerInterval(window.setInterval(injectBaseButtons, 2000));

    this.app.workspace.onLayoutReady(() => {
      setTimeout(injectBaseButtons, 300);
      if (this.isConfigured()) {
        this.runSync("bidirectional", false);
      }
    });
  }

  onunload() {
    document.body.classList.remove("obsidianz-psp-theme");
    document
      .querySelectorAll(".obsidianz-hdrezka-toolbar-btn")
      .forEach((el) => el.remove());
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pollIntervalId) {
      clearInterval(this.pollIntervalId);
      this.pollIntervalId = null;
    }
  }

  // --- HDRezka Movie Search & Note Builder ---
  async searchHdrezka(query) {
    const domain = (this.settings.hdrezkaDomain || "https://hdrezka.name")
      .trim()
      .replace(/\/+$/, "");
    const res = await requestUrl({
      url: `${domain}/engine/ajax/search.php`,
      method: "POST",
      contentType: "application/x-www-form-urlencoded; charset=UTF-8",
      headers: {
        "X-Requested-With": "XMLHttpRequest",
      },
      body: new URLSearchParams({ q: query.trim() }).toString(),
      throw: false,
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status} от ${domain}`);
    }
    return parseHdrezkaAjaxHtml(res.text || "", domain);
  }

  async enrichMovieMetadata(item) {
    let poster = "";
    let cast = "";
    let imdbId = "";
    let imdbRating = item.imdbRating || null;
    let director = "";
    let runtime = "";
    let synopsis = "";

    const primaryLookup = (item.origTitle || item.title || "")
      .split("/")[0]
      .trim();

    const imdbTask = (async () => {
      if (!primaryLookup) return;
      const slug = encodeURIComponent(primaryLookup.toLowerCase());
      const res = await requestUrl({
        url: `https://v3.sg.media-imdb.com/suggestion/x/${slug}.json`,
        method: "GET",
        throw: false,
      });
      if (res.status >= 200 && res.status < 300 && res.json && Array.isArray(res.json.d)) {
        const candidates = res.json.d.filter((d) => d && d.id && d.id.startsWith("tt"));
        let best = null;
        if (item.year) {
          best =
            candidates.find((d) => Number(d.y) === Number(item.year)) ||
            candidates.find((d) => Math.abs(Number(d.y || 0) - Number(item.year)) <= 1);
        }
        if (!best && candidates.length > 0) {
          best = candidates[0];
        }
        if (best) {
          if (best.i && best.i.imageUrl) {
            poster = best.i.imageUrl.replace(/\._V1_.*\.jpg$/i, "._V1_QL85_UX600_.jpg");
          }
          cast = best.s || "";
          imdbId = best.id || "";
        }
      }

      // Fetch official IMDb rating, director, and runtime via Cinemeta IMDb catalog
      if (imdbId) {
        const mediaKind = item.type === "Сериал" ? "series" : "movie";
        const tryKinds = mediaKind === "series" ? ["series", "movie"] : ["movie", "series"];
        for (const kind of tryKinds) {
          const metaRes = await requestUrl({
            url: `https://v3-cinemeta.strem.io/meta/${kind}/${encodeURIComponent(imdbId)}.json`,
            method: "GET",
            throw: false,
          });
          if (metaRes.status === 200 && metaRes.json && metaRes.json.meta) {
            const m = metaRes.json.meta;
            if (m.imdbRating && !isNaN(parseFloat(m.imdbRating))) {
              imdbRating = parseFloat(m.imdbRating);
            }
            if (Array.isArray(m.director) && m.director.length > 0) {
              director = m.director.join(", ");
            }
            if (m.runtime) {
              runtime = String(m.runtime).replace(/\s*min$/i, " мин");
            }
            break;
          }
        }
      }
    })();

    const wikiTask = (async () => {
      const q = `${item.title} ${item.year || ""} ${
        item.type === "Сериал" ? "сериал" : item.type === "Мультфильм" ? "мультфильм" : "фильм"
      }`.trim();
      const url =
        `https://ru.wikipedia.org/w/api.php?action=query&generator=search` +
        `&gsrsearch=${encodeURIComponent(q)}&gsrlimit=1` +
        `&prop=pageimages|extracts&piprop=thumbnail&pithumbsize=600` +
        `&exintro=1&explaintext=1&format=json&origin=*`;
      const res = await requestUrl({ url, method: "GET", throw: false });
      if (res.status >= 200 && res.status < 300 && res.json && res.json.query && res.json.query.pages) {
        const pages = Object.values(res.json.query.pages);
        if (pages.length > 0 && pages[0]) {
          const p = pages[0];
          if (p.extract) {
            synopsis = p.extract.trim().split(/\n+/).slice(0, 2).join("\n\n");
          }
          if (!poster && p.thumbnail && p.thumbnail.source) {
            poster = p.thumbnail.source;
          }
        }
      }
    })();

    await Promise.allSettled([imdbTask, wikiTask]);
    return { poster, cast, imdbId, imdbRating, director, runtime, synopsis };
  }

  async createMovieCardFromItem(item, opts = {}) {
    const status = opts.status || "Просмотрено";
    const myRating =
      opts.myRating !== undefined ? opts.myRating : status === "Хочу посмотреть" ? null : null;
    const watchedDate =
      status === "Хочу посмотреть" ? "" : opts.watchedDate || todayIsoDate();
    const review = (opts.review || "").trim();

    const extra = await this.enrichMovieMetadata(item);
    const folder = normalizePath(this.settings.moviesFolder || "Кинотека/Фильмы");
    await this.ensureLocalFolder(folder);

    const safeBase = sanitizeFileName(
      `${item.title}${item.year ? ` (${item.year})` : ""}`
    );
    const filePath = normalizePath(`${folder}/${safeBase}.md`);

    const yamlLines = [
      "---",
      `title: ${yamlQuote(item.title)}`,
      `original_title: ${yamlQuote(item.origTitle || "")}`,
      `type: ${yamlQuote(item.type || "Фильм")}`,
      `genre: ${yamlQuote(item.genre || "")}`,
      item.year ? `year: ${item.year}` : `year: `,
      `director: ${yamlQuote(extra.director || "")}`,
      `runtime: ${yamlQuote(extra.runtime || "")}`,
      `status: ${yamlQuote(status)}`,
      myRating !== null && myRating !== "" ? `my_rating: ${Number(myRating)}` : `my_rating: `,
      extra.imdbRating !== null && extra.imdbRating !== undefined
        ? `imdb_rating: ${Number(extra.imdbRating)}`
        : `imdb_rating: `,
      watchedDate ? `watched_date: ${watchedDate}` : `watched_date: `,
      `poster: ${yamlQuote(extra.poster || "")}`,
      `hdrezka_url: ${yamlQuote(item.hdrezkaUrl || "")}`,
      `cast: ${yamlQuote(extra.cast || "")}`,
      "tags:",
      "  - кино",
      `  - ${(item.type || "фильм").toLowerCase()}`,
      "---",
    ];

    const badges = [
      item.type ? `**${item.type}**` : "",
      item.genre ? item.genre : "",
      item.year ? `${item.year}` : "",
      extra.runtime ? extra.runtime : "",
      extra.imdbRating ? `IMDb: **${extra.imdbRating}**` : "",
      myRating !== null && myRating !== "" ? `Моя оценка: **⭐ ${myRating}/10**` : "",
    ]
      .filter(Boolean)
      .join(" • ");

    const bodyLines = [
      "",
      `# ${item.title}${item.year ? ` (${item.year})` : ""}`,
      "",
      badges,
      "",
      item.hdrezkaUrl ? `▶️ **[Смотреть на HDRezka](${item.hdrezkaUrl})**` : "",
      extra.director ? `\n**Режиссёр:** ${extra.director}` : "",
      extra.cast ? `\n**В ролях:** ${extra.cast}` : "",
      extra.poster ? `\n![Постер|240](${extra.poster})` : "",
      "",
    ];

    if (extra.synopsis) {
      bodyLines.push("> [!abstract] Описание");
      for (const line of extra.synopsis.split("\n")) {
        bodyLines.push(`> ${line}`);
      }
      bodyLines.push("");
    }

    bodyLines.push("## 💬 Мои впечатления");
    bodyLines.push("");
    bodyLines.push(review || "_Добавьте сюда свои мысли после просмотра..._");
    bodyLines.push("");

    const fullContent = yamlLines.join("\n") + bodyLines.join("\n");

    let targetFile = this.app.vault.getAbstractFileByPath(filePath);
    if (targetFile && targetFile instanceof TFile) {
      await this.app.vault.modify(targetFile, fullContent);
    } else {
      targetFile = await this.app.vault.create(filePath, fullContent);
    }

    if (opts.openAfter && targetFile instanceof TFile) {
      const leaf = this.app.workspace.getLeaf(false);
      if (leaf) await leaf.openFile(targetFile);
    }

    return targetFile;
  }

  // CLI helper so Antigravity can add movies by search query in 1 call
  async addMovieByQuery(query, opts = {}) {
    const items = await this.searchHdrezka(query);
    if (!items.length) {
      throw new Error(`На HDRezka не найдено: ${query}`);
    }
    const chosen = opts.year
      ? items.find((i) => Number(i.year) === Number(opts.year)) || items[0]
      : items[0];
    const file = await this.createMovieCardFromItem(chosen, opts);
    return { path: file.path, chosen };
  }

  // --- Built-in Self-Updater from GitHub (No BRAT needed!) ---
  async selfUpdateFromGitHub() {
    const bust = `?t=${Date.now()}`;
    const manRes = await requestUrl({
      url: `${GITHUB_RAW_BASE}/manifest.json${bust}`,
      method: "GET",
      throw: false,
    });
    if (manRes.status !== 200 || !manRes.text) {
      throw new Error(`Не удалось проверить версию на GitHub (HTTP ${manRes.status})`);
    }
    const remoteManifest = JSON.parse(manRes.text);
    const [jsRes, cssRes] = await Promise.all([
      requestUrl({ url: `${GITHUB_RAW_BASE}/main.js${bust}`, method: "GET", throw: false }),
      requestUrl({ url: `${GITHUB_RAW_BASE}/styles.css${bust}`, method: "GET", throw: false }),
    ]);
    if (jsRes.status !== 200 || !jsRes.text) {
      throw new Error(`Не удалось скачать main.js (HTTP ${jsRes.status})`);
    }

    const pluginDir = normalizePath(`${this.app.vault.configDir}/plugins/${PLUGIN_ID}`);
    await this.app.vault.adapter.write(`${pluginDir}/manifest.json`, manRes.text);
    await this.app.vault.adapter.write(`${pluginDir}/main.js`, jsRes.text);
    if (cssRes.status === 200 && cssRes.text) {
      await this.app.vault.adapter.write(`${pluginDir}/styles.css`, cssRes.text);
    }

    new Notice(`Obsidianz обновлён до версии ${remoteManifest.version}! Перезапуск...`);
    setTimeout(async () => {
      await this.app.plugins.disablePlugin(PLUGIN_ID);
      await this.app.plugins.enablePlugin(PLUGIN_ID);
    }, 300);
    return remoteManifest.version;
  }

  // --- Sync Configuration & Helpers ---
  applyPspTheme() {
    if (this.settings.pspTheme) {
      document.body.classList.add("obsidianz-psp-theme");
    } else {
      document.body.classList.remove("obsidianz-psp-theme");
    }
  }

  isConfigured() {
    return Boolean(
      this.settings.clientId.trim() &&
        this.settings.clientSecret.trim() &&
        this.settings.refreshToken.trim()
    );
  }

  setupPolling() {
    if (this.pollIntervalId) {
      clearInterval(this.pollIntervalId);
      this.pollIntervalId = null;
    }
    if (this.settings.autoPollEnabled && this.settings.autoPollMinutes > 0) {
      const ms = Math.max(1, Number(this.settings.autoPollMinutes)) * 60_000;
      this.pollIntervalId = setInterval(() => {
        if (this.isConfigured() && !this.isSyncing && document.visibilityState === "visible") {
          this.runSync("bidirectional", false);
        }
      }, ms);
      this.register(() => {
        if (this.pollIntervalId) clearInterval(this.pollIntervalId);
      });
    }
  }

  scheduleDebouncedSync() {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    const delayMs = Math.max(3, Number(this.settings.autoSyncDelaySec) || 10) * 1000;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.runSync("bidirectional", false);
    }, delayMs);
  }

  updateStatusBar(state, detail = "") {
    if (!this.statusBarEl) return;
    if (state === "syncing") {
      this.statusBarEl.setText(`Obsidianz: ↻ ${detail || "синхронизация..."}`);
    } else if (state === "error") {
      this.statusBarEl.setText(`Obsidianz: ⚠ ошибка`);
    } else if (this.settings.lastSyncTime) {
      this.statusBarEl.setText(`Obsidianz: ✓ ${formatTimeShort(this.settings.lastSyncTime)}`);
    } else {
      this.statusBarEl.setText("Obsidianz: ожидание");
    }
  }

  async loadSettings() {
    const loaded = await this.loadData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, loaded || {});
    if (!this.settings.syncedIndex || typeof this.settings.syncedIndex !== "object") {
      this.settings.syncedIndex = {};
    }
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }

  async getAccessToken(forceRefresh = false) {
    if (
      !forceRefresh &&
      this.accessToken &&
      Date.now() < this.accessTokenExpiresAt - 60_000
    ) {
      return this.accessToken;
    }

    const body = new URLSearchParams({
      client_id: this.settings.clientId.trim(),
      client_secret: this.settings.clientSecret.trim(),
      refresh_token: this.settings.refreshToken.trim(),
      grant_type: "refresh_token",
    }).toString();

    const res = await requestUrl({
      url: "https://oauth2.googleapis.com/token",
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      body,
      throw: false,
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Ошибка OAuth Google (HTTP ${res.status}): ${res.text}`);
    }

    const data = res.json;
    if (!data || !data.access_token) {
      throw new Error("Google OAuth не вернул access_token");
    }

    this.accessToken = data.access_token;
    this.accessTokenExpiresAt = Date.now() + (Number(data.expires_in) || 3600) * 1000;
    return this.accessToken;
  }

  async driveRequest(options, retryOn401 = true) {
    const token = await this.getAccessToken(false);
    const headers = Object.assign({}, options.headers || {}, {
      Authorization: `Bearer ${token}`,
    });

    const res = await requestUrl({
      url: options.url,
      method: options.method || "GET",
      headers,
      contentType: options.contentType,
      body: options.body,
      throw: false,
    });

    if (res.status === 401 && retryOn401) {
      const freshToken = await this.getAccessToken(true);
      headers.Authorization = `Bearer ${freshToken}`;
      return this.driveRequest({ ...options, headers }, false);
    }

    if (res.status < 200 || res.status >= 300) {
      throw new Error(
        `Google Drive API HTTP ${res.status} (${options.method || "GET"}): ${res.text}`
      );
    }

    return res;
  }

  async ensureVaultRootFolder(vaultName, vaultKey) {
    if (this.settings.rootFolderId) {
      try {
        const check = await this.driveRequest({
          url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(
            this.settings.rootFolderId
          )}?fields=id,name,trashed`,
        });
        if (check.json && check.json.id && !check.json.trashed) {
          return check.json.id;
        }
      } catch {
        this.settings.rootFolderId = "";
      }
    }

    const q =
      `mimeType='${FOLDER_MIME}' and trashed=false and ` +
      `appProperties has { key='ozRole' and value='root' } and ` +
      `appProperties has { key='ozv' and value='${escapeDriveQuery(vaultKey)}' }`;

    const listRes = await this.driveRequest({
      url:
        `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}` +
        `&fields=${encodeURIComponent("files(id,name,createdTime)")}` +
        `&orderBy=createdTime&pageSize=10`,
    });

    const found = (listRes.json && listRes.json.files) || [];
    if (found.length > 0) {
      this.settings.rootFolderId = found[0].id;
      await this.saveSettings();
      return found[0].id;
    }

    const createRes = await this.driveRequest({
      url: "https://www.googleapis.com/drive/v3/files?fields=id",
      method: "POST",
      contentType: "application/json; charset=UTF-8",
      body: JSON.stringify({
        name: `Obsidianz - ${vaultName}`,
        mimeType: FOLDER_MIME,
        appProperties: {
          ozRole: "root",
          ozv: vaultKey,
        },
      }),
    });

    this.settings.rootFolderId = createRes.json.id;
    await this.saveSettings();
    return createRes.json.id;
  }

  async loadRemoteFoldersMap(vaultKey, rootId) {
    const folderMap = new Map();
    folderMap.set("", rootId);

    const q =
      `mimeType='${FOLDER_MIME}' and trashed=false and ` +
      `appProperties has { key='ozRole' and value='dir' } and ` +
      `appProperties has { key='ozv' and value='${escapeDriveQuery(vaultKey)}' }`;

    let pageToken = "";
    do {
      const url =
        `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}` +
        `&fields=${encodeURIComponent("nextPageToken,files(id,name,appProperties)")}` +
        `&pageSize=1000` +
        (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");

      const res = await this.driveRequest({ url });
      const files = (res.json && res.json.files) || [];
      for (const f of files) {
        const p = decodePathProps(f.appProperties);
        if (p && !folderMap.has(p)) {
          folderMap.set(p, f.id);
        }
      }
      pageToken = (res.json && res.json.nextPageToken) || "";
    } while (pageToken);

    return folderMap;
  }

  async ensureRemoteFolder(folderPath, vaultKey, folderMap) {
    const clean = folderPath ? normalizePath(folderPath) : "";
    if (!clean || clean === ".") return folderMap.get("");
    if (folderMap.has(clean)) return folderMap.get(clean);

    const slashIdx = clean.lastIndexOf("/");
    const parentPath = slashIdx >= 0 ? clean.slice(0, slashIdx) : "";
    const folderName = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
    const parentId = await this.ensureRemoteFolder(parentPath, vaultKey, folderMap);

    const createRes = await this.driveRequest({
      url: "https://www.googleapis.com/drive/v3/files?fields=id",
      method: "POST",
      contentType: "application/json; charset=UTF-8",
      body: JSON.stringify({
        name: folderName,
        mimeType: FOLDER_MIME,
        parents: [parentId],
        appProperties: Object.assign(
          {
            ozRole: "dir",
            ozv: vaultKey,
          },
          encodePathProps(clean)
        ),
      }),
    });

    const newId = createRes.json.id;
    folderMap.set(clean, newId);
    return newId;
  }

  async listAllRemoteFiles(vaultKey) {
    const q =
      `mimeType!='${FOLDER_MIME}' and trashed=false and ` +
      `appProperties has { key='ozRole' and value='file' } and ` +
      `appProperties has { key='ozv' and value='${escapeDriveQuery(vaultKey)}' }`;

    const byPath = new Map();
    const duplicatesToTrash = [];
    let pageToken = "";

    do {
      const url =
        `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}` +
        `&fields=${encodeURIComponent(
          "nextPageToken,files(id,name,size,modifiedTime,appProperties)"
        )}` +
        `&pageSize=1000` +
        (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");

      const res = await this.driveRequest({ url });
      const files = (res.json && res.json.files) || [];
      for (const f of files) {
        const vaultPath = decodePathProps(f.appProperties);
        if (!vaultPath || isIgnoredPath(vaultPath)) continue;
        const mtime =
          Number(f.appProperties && f.appProperties.m) ||
          Date.parse(f.modifiedTime || "") ||
          0;
        const entry = {
          id: f.id,
          path: vaultPath,
          sha256: (f.appProperties && f.appProperties.h) || "",
          mtime,
          size: Number(f.size || 0),
        };
        const prev = byPath.get(vaultPath);
        if (!prev) {
          byPath.set(vaultPath, entry);
        } else if (entry.mtime >= prev.mtime) {
          duplicatesToTrash.push(prev.id);
          byPath.set(vaultPath, entry);
        } else {
          duplicatesToTrash.push(entry.id);
        }
      }
      pageToken = (res.json && res.json.nextPageToken) || "";
    } while (pageToken);

    for (const dupId of duplicatesToTrash) {
      try {
        await this.trashRemoteFile(dupId);
      } catch {}
    }

    return byPath;
  }

  async uploadFileToDrive({
    vaultPath,
    arrayBuffer,
    sha256,
    mtime,
    existingDriveId,
    vaultKey,
    folderMap,
  }) {
    const slashIdx = vaultPath.lastIndexOf("/");
    const folderPath = slashIdx >= 0 ? vaultPath.slice(0, slashIdx) : "";
    const fileName = slashIdx >= 0 ? vaultPath.slice(slashIdx + 1) : vaultPath;
    const parentId = await this.ensureRemoteFolder(folderPath, vaultKey, folderMap);
    const mimeType = guessMimeType(vaultPath);

    const appProperties = Object.assign(
      {
        ozRole: "file",
        ozv: vaultKey,
        h: sha256,
        m: String(mtime || Date.now()),
      },
      encodePathProps(vaultPath)
    );

    if (existingDriveId) {
      const { boundary, bodyBuffer } = buildMultipartBody(
        { name: fileName, appProperties },
        arrayBuffer,
        mimeType
      );
      try {
        const res = await this.driveRequest({
          url: `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(
            existingDriveId
          )}?uploadType=multipart&fields=id`,
          method: "PATCH",
          contentType: `multipart/related; boundary=${boundary}`,
          body: bodyBuffer,
        });
        return res.json.id;
      } catch (err) {
        if (!String(err.message || "").includes("404")) throw err;
      }
    }

    const { boundary, bodyBuffer } = buildMultipartBody(
      {
        name: fileName,
        parents: [parentId],
        appProperties,
      },
      arrayBuffer,
      mimeType
    );

    const res = await this.driveRequest({
      url: "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id",
      method: "POST",
      contentType: `multipart/related; boundary=${boundary}`,
      body: bodyBuffer,
    });
    return res.json.id;
  }

  async downloadFileFromDrive(driveId) {
    const res = await this.driveRequest({
      url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveId)}?alt=media`,
      method: "GET",
    });
    return res.arrayBuffer || new ArrayBuffer(0);
  }

  async trashRemoteFile(driveId) {
    await this.driveRequest({
      url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(driveId)}?fields=id`,
      method: "PATCH",
      contentType: "application/json; charset=UTF-8",
      body: JSON.stringify({ trashed: true }),
    });
  }

  async ensureLocalFolder(folderPath) {
    const clean = folderPath ? normalizePath(folderPath) : "";
    if (!clean || clean === ".") return;
    const parts = clean.split("/");
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      const existing = this.app.vault.getAbstractFileByPath(cur);
      if (!existing) {
        try {
          await this.app.vault.createFolder(cur);
        } catch {}
      }
    }
  }

  async writeLocalBinary(vaultPath, arrayBuffer) {
    const clean = normalizePath(vaultPath);
    const slashIdx = clean.lastIndexOf("/");
    if (slashIdx > 0) {
      await this.ensureLocalFolder(clean.slice(0, slashIdx));
    }

    this.inFlightPaths.add(clean);
    this.suppressEventsUntil = Date.now() + 2500;
    try {
      const existing = this.app.vault.getAbstractFileByPath(clean);
      if (existing && existing instanceof TFile) {
        await this.app.vault.modifyBinary(existing, arrayBuffer);
        return existing;
      } else {
        return await this.app.vault.createBinary(clean, arrayBuffer);
      }
    } finally {
      setTimeout(() => this.inFlightPaths.delete(clean), 2500);
    }
  }

  async trashLocalFile(vaultPath) {
    const clean = normalizePath(vaultPath);
    const existing = this.app.vault.getAbstractFileByPath(clean);
    if (existing && existing instanceof TFile) {
      this.inFlightPaths.add(clean);
      this.suppressEventsUntil = Date.now() + 2500;
      try {
        await this.app.vault.trash(existing, false);
      } finally {
        setTimeout(() => this.inFlightPaths.delete(clean), 2500);
      }
    }
  }

  async scanLocalVault() {
    const files = this.app.vault.getFiles();
    const localMap = new Map();
    const prevIndex = this.settings.syncedIndex || {};

    for (const file of files) {
      if (isIgnoredPath(file.path)) continue;
      const prev = prevIndex[file.path];
      let hash = "";
      let buf = null;

      if (
        prev &&
        prev.sha256 &&
        prev.localMtime === file.stat.mtime &&
        prev.localSize === file.stat.size
      ) {
        hash = prev.sha256;
      } else {
        buf = await this.app.vault.readBinary(file);
        hash = await sha256Hex(buf);
      }

      localMap.set(file.path, {
        file,
        path: file.path,
        sha256: hash,
        mtime: file.stat.mtime,
        size: file.stat.size,
        cachedBuffer: buf,
      });
    }

    return localMap;
  }

  async runSync(mode = "bidirectional", manual = false) {
    if (!this.isConfigured()) {
      if (manual) {
        new Notice(
          "Obsidianz: сначала заполните Client ID, Client Secret и Refresh Token в настройках."
        );
      }
      return { ok: false, reason: "not_configured" };
    }

    if (this.isSyncing) {
      this.pendingAutoSync = true;
      if (manual) new Notice("Obsidianz: синхронизация уже выполняется...");
      return { ok: false, reason: "already_syncing" };
    }

    this.isSyncing = true;
    this.pendingAutoSync = false;
    if (this.ribbonEl) this.ribbonEl.addClass("obsidianz-spinning");
    this.updateStatusBar("syncing");

    const stats = {
      mode,
      uploaded: 0,
      downloaded: 0,
      deletedRemote: 0,
      deletedLocal: 0,
      conflicts: 0,
      errors: [],
    };
    const logs = [];
    const log = (msg) => {
      logs.push(`[${formatTimeShort(Date.now())}] ${msg}`);
    };

    try {
      const vaultName = this.app.vault.getName();
      const vaultKey = await computeVaultKey(vaultName);
      const rootId = await this.ensureVaultRootFolder(vaultName, vaultKey);

      const [localMap, remoteMap, folderMap] = await Promise.all([
        this.scanLocalVault(),
        this.listAllRemoteFiles(vaultKey),
        this.loadRemoteFoldersMap(vaultKey, rootId),
      ]);

      const syncedIndex = Object.assign({}, this.settings.syncedIndex || {});
      const allPaths = new Set([
        ...localMap.keys(),
        ...remoteMap.keys(),
        ...Object.keys(syncedIndex),
      ]);

      const sortedPaths = Array.from(allPaths).sort();

      for (const path of sortedPaths) {
        if (isIgnoredPath(path)) {
          delete syncedIndex[path];
          continue;
        }

        const local = localMap.get(path) || null;
        const remote = remoteMap.get(path) || null;
        const base = syncedIndex[path] || null;

        try {
          if (local && remote && local.sha256 === remote.sha256) {
            syncedIndex[path] = {
              driveId: remote.id,
              sha256: local.sha256,
              localMtime: local.mtime,
              localSize: local.size,
            };
            continue;
          }

          if (local && !remote) {
            const wasPreviouslySynced = Boolean(base && base.sha256);
            const localUnchangedSinceSync = wasPreviouslySynced && local.sha256 === base.sha256;

            if (wasPreviouslySynced && localUnchangedSinceSync) {
              if (mode !== "push") {
                await this.trashLocalFile(path);
                delete syncedIndex[path];
                stats.deletedLocal++;
                log(`Удалено локально (удалено в облаке): ${path}`);
              }
            } else if (mode !== "pull") {
              const buf = local.cachedBuffer || (await this.app.vault.readBinary(local.file));
              const driveId = await this.uploadFileToDrive({
                vaultPath: path,
                arrayBuffer: buf,
                sha256: local.sha256,
                mtime: local.mtime,
                existingDriveId: null,
                vaultKey,
                folderMap,
              });
              syncedIndex[path] = {
                driveId,
                sha256: local.sha256,
                localMtime: local.mtime,
                localSize: local.size,
              };
              stats.uploaded++;
              log(`Загружено в Google Drive: ${path}`);
            }
            continue;
          }

          if (!local && remote) {
            const wasPreviouslySynced = Boolean(base && base.sha256);
            const remoteUnchangedSinceSync = wasPreviouslySynced && remote.sha256 === base.sha256;

            if (wasPreviouslySynced && remoteUnchangedSinceSync) {
              if (mode !== "pull") {
                await this.trashRemoteFile(remote.id);
                delete syncedIndex[path];
                stats.deletedRemote++;
                log(`Удалено в корзину Google Drive: ${path}`);
              }
            } else if (mode !== "push") {
              const buf = await this.downloadFileFromDrive(remote.id);
              const hash = remote.sha256 || (await sha256Hex(buf));
              const written = await this.writeLocalBinary(path, buf);
              syncedIndex[path] = {
                driveId: remote.id,
                sha256: hash,
                localMtime: written ? written.stat.mtime : Date.now(),
                localSize: buf.byteLength,
              };
              stats.downloaded++;
              log(`Скачано из Google Drive: ${path}`);
            }
            continue;
          }

          if (!local && !remote) {
            delete syncedIndex[path];
            continue;
          }

          const localChanged = !base || local.sha256 !== base.sha256;
          const remoteChanged = !base || remote.sha256 !== base.sha256;

          if (localChanged && !remoteChanged) {
            if (mode !== "pull") {
              const buf = local.cachedBuffer || (await this.app.vault.readBinary(local.file));
              const driveId = await this.uploadFileToDrive({
                vaultPath: path,
                arrayBuffer: buf,
                sha256: local.sha256,
                mtime: local.mtime,
                existingDriveId: remote.id,
                vaultKey,
                folderMap,
              });
              syncedIndex[path] = {
                driveId,
                sha256: local.sha256,
                localMtime: local.mtime,
                localSize: local.size,
              };
              stats.uploaded++;
              log(`Обновлено в Google Drive: ${path}`);
            }
          } else if (!localChanged && remoteChanged) {
            if (mode !== "push") {
              const buf = await this.downloadFileFromDrive(remote.id);
              const hash = remote.sha256 || (await sha256Hex(buf));
              const written = await this.writeLocalBinary(path, buf);
              syncedIndex[path] = {
                driveId: remote.id,
                sha256: hash,
                localMtime: written ? written.stat.mtime : Date.now(),
                localSize: buf.byteLength,
              };
              stats.downloaded++;
              log(`Обновлено с Google Drive: ${path}`);
            }
          } else {
            if (mode === "pull") continue;
            const localBuf = local.cachedBuffer || (await this.app.vault.readBinary(local.file));
            const remoteBuf = await this.downloadFileFromDrive(remote.id);
            const conflictPath = formatConflictPath(path);

            if (local.mtime >= remote.mtime) {
              const cFile = await this.writeLocalBinary(conflictPath, remoteBuf);
              const cHash = remote.sha256 || (await sha256Hex(remoteBuf));
              const cDriveId = await this.uploadFileToDrive({
                vaultPath: conflictPath,
                arrayBuffer: remoteBuf,
                sha256: cHash,
                mtime: remote.mtime,
                existingDriveId: null,
                vaultKey,
                folderMap,
              });
              syncedIndex[conflictPath] = {
                driveId: cDriveId,
                sha256: cHash,
                localMtime: cFile ? cFile.stat.mtime : Date.now(),
                localSize: remoteBuf.byteLength,
              };

              const mainDriveId = await this.uploadFileToDrive({
                vaultPath: path,
                arrayBuffer: localBuf,
                sha256: local.sha256,
                mtime: local.mtime,
                existingDriveId: remote.id,
                vaultKey,
                folderMap,
              });
              syncedIndex[path] = {
                driveId: mainDriveId,
                sha256: local.sha256,
                localMtime: local.mtime,
                localSize: local.size,
              };
            } else {
              const cFile = await this.writeLocalBinary(conflictPath, localBuf);
              const cDriveId = await this.uploadFileToDrive({
                vaultPath: conflictPath,
                arrayBuffer: localBuf,
                sha256: local.sha256,
                mtime: local.mtime,
                existingDriveId: null,
                vaultKey,
                folderMap,
              });
              syncedIndex[conflictPath] = {
                driveId: cDriveId,
                sha256: local.sha256,
                localMtime: cFile ? cFile.stat.mtime : Date.now(),
                localSize: localBuf.byteLength,
              };

              const written = await this.writeLocalBinary(path, remoteBuf);
              const rHash = remote.sha256 || (await sha256Hex(remoteBuf));
              syncedIndex[path] = {
                driveId: remote.id,
                sha256: rHash,
                localMtime: written ? written.stat.mtime : Date.now(),
                localSize: remoteBuf.byteLength,
              };
            }
            stats.conflicts++;
            log(`Конфликт версий сохранён без потерь: ${conflictPath}`);
          }
        } catch (fileErr) {
          const msg = `${path}: ${fileErr.message || fileErr}`;
          stats.errors.push(msg);
          log(`ОШИБКА ${msg}`);
          console.error("[Obsidianz Sync]", msg, fileErr);
        }
      }

      this.settings.syncedIndex = syncedIndex;
      this.settings.lastSyncTime = Date.now();
      const totalChanges =
        stats.uploaded +
        stats.downloaded +
        stats.deletedRemote +
        stats.deletedLocal +
        stats.conflicts;

      this.settings.lastSyncSummary =
        stats.errors.length > 0
          ? `Завершено с ошибками (${stats.errors.length})`
          : totalChanges === 0
          ? `Актуально (изменений нет) — ${formatTimeShort(this.settings.lastSyncTime)}`
          : `↑${stats.uploaded} ↓${stats.downloaded} 🗑${
              stats.deletedRemote + stats.deletedLocal
            } — ${formatTimeShort(this.settings.lastSyncTime)}`;

      if (logs.length === 0) {
        log("Синхронизация завершена: все файлы актуальны.");
      }
      this.settings.lastSyncLogs = logs.concat(this.settings.lastSyncLogs || []).slice(0, 40);
      await this.saveSettings();

      this.updateStatusBar(stats.errors.length > 0 ? "error" : "idle");
      if (this.settingTab && this.settingTab.refreshStatusBox) {
        this.settingTab.refreshStatusBox();
      }

      if (manual || (this.settings.showNotices && totalChanges > 0)) {
        new Notice(`Obsidianz: ${this.settings.lastSyncSummary}`);
      }

      return { ok: stats.errors.length === 0, stats };
    } catch (err) {
      const errMsg = err.message || String(err);
      this.settings.lastSyncSummary = `Ошибка: ${errMsg}`;
      log(`КРИТИЧЕСКАЯ ОШИБКА: ${errMsg}`);
      this.settings.lastSyncLogs = logs.concat(this.settings.lastSyncLogs || []).slice(0, 40);
      await this.saveSettings();
      this.updateStatusBar("error");
      if (this.settingTab && this.settingTab.refreshStatusBox) {
        this.settingTab.refreshStatusBox();
      }
      console.error("[Obsidianz Sync Fatal]", err);
      if (manual) {
        new Notice(`Obsidianz ошибка: ${errMsg}`, 7000);
      }
      return { ok: false, error: errMsg, stats };
    } finally {
      this.isSyncing = false;
      if (this.ribbonEl) this.ribbonEl.removeClass("obsidianz-spinning");
      if (this.pendingAutoSync) {
        this.pendingAutoSync = false;
        this.scheduleDebouncedSync();
      }
    }
  }
}

class ObsidianzSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
    this.statusBoxEl = null;
    this.logBoxEl = null;
  }

  refreshStatusBox() {
    if (!this.statusBoxEl) return;
    this.statusBoxEl.empty();
    const hasErr = (this.plugin.settings.lastSyncSummary || "").startsWith("Ошибка");
    const title = this.statusBoxEl.createEl("div", {
      cls: hasErr ? "obsidianz-status-err" : "obsidianz-status-ok",
      text: `Статус: ${this.plugin.settings.lastSyncSummary}`,
    });
    title.style.marginBottom = "4px";
    this.statusBoxEl.createEl("div", {
      text: `Версия: ${this.plugin.manifest.version} • Хранилище: ${this.app.vault.getName()} • Файлов в индексе: ${
        Object.keys(this.plugin.settings.syncedIndex || {}).length
      }`,
    });

    if (this.logBoxEl) {
      this.logBoxEl.setText(
        (this.plugin.settings.lastSyncLogs || []).join("\n") || "Журнал пуст."
      );
    }
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    containerEl.createEl("h2", { text: "Obsidianz — Google Drive Sync & Кинотека" });

    this.statusBoxEl = containerEl.createDiv({ cls: "obsidianz-status-box" });

    new Setting(containerEl)
      .setName("Синхронизация и обновление")
      .setDesc("Прямая связь с вашим Google Drive и обновление плагина с GitHub без BRAT.")
      .addButton((btn) =>
        btn
          .setButtonText("Синхронизировать сейчас")
          .setCta()
          .onClick(async () => {
            btn.setDisabled(true);
            btn.setButtonText("Синхронизация...");
            try {
              await this.plugin.runSync("bidirectional", true);
            } finally {
              btn.setDisabled(false);
              btn.setButtonText("Синхронизировать сейчас");
              this.refreshStatusBox();
            }
          })
      )
      .addButton((btn) =>
        btn.setButtonText("🔄 Обновить плагин").onClick(async () => {
          btn.setDisabled(true);
          btn.setButtonText("Проверка...");
          try {
            await this.plugin.selfUpdateFromGitHub();
          } catch (e) {
            new Notice(`Ошибка обновления: ${e.message || e}`, 6000);
            btn.setDisabled(false);
            btn.setButtonText("🔄 Обновить плагин");
          }
        })
      );

    containerEl.createEl("h3", { text: "🎬 Кинотека (Поиск HDRezka)" });

    new Setting(containerEl)
      .setName("Быстрое добавление фильма")
      .setDesc("Открыть окно живого поиска по HDRezka с автоподгрузкой постера и описания")
      .addButton((btn) =>
        btn.setButtonText("🎬 Добавить фильм").onClick(() => {
          new AddMovieModal(this.app, this.plugin).open();
        })
      );

    new Setting(containerEl)
      .setName("Зеркало HDRezka")
      .setDesc("Рабочий адрес сайта (по умолчанию https://hdrezka.name)")
      .addText((text) =>
        text
          .setPlaceholder("https://hdrezka.name")
          .setValue(this.plugin.settings.hdrezkaDomain)
          .onChange(async (val) => {
            this.plugin.settings.hdrezkaDomain = val.trim() || "https://hdrezka.name";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Папка для карточек фильмов")
      .setDesc("Куда сохранять добавленные фильмы и сериалы")
      .addText((text) =>
        text
          .setPlaceholder("Кинотека/Фильмы")
          .setValue(this.plugin.settings.moviesFolder)
          .onChange(async (val) => {
            this.plugin.settings.moviesFolder = val.trim() || "Кинотека/Фильмы";
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("🎮 Тема оформления Sony PSP (XMB Dark)")
      .setDesc("Глубокий тёмно-синий фон XMB с неоновыми волнами, глянцевыми карточками и подсветкой в стиле PSP (работает на ПК и iPhone)")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.pspTheme).onChange(async (val) => {
          this.plugin.settings.pspTheme = val;
          this.plugin.applyPspTheme();
          await this.plugin.saveSettings();
        })
      );

    containerEl.createEl("h3", { text: "Ключи Google Cloud OAuth 2.0 (Obsidianz)" });

    new Setting(containerEl)
      .setName("Client ID")
      .setDesc("Ваш OAuth 2.0 Client ID из Google Cloud Console")
      .addText((text) =>
        text
          .setPlaceholder("xxx.apps.googleusercontent.com")
          .setValue(this.plugin.settings.clientId)
          .onChange(async (value) => {
            this.plugin.settings.clientId = value.trim();
            this.plugin.accessToken = null;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("Client Secret")
      .setDesc("Ваш OAuth 2.0 Client Secret")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("Ваш Client Secret")
          .setValue(this.plugin.settings.clientSecret)
          .onChange(async (value) => {
            this.plugin.settings.clientSecret = value.trim();
            this.plugin.accessToken = null;
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Refresh Token")
      .setDesc("Бессрочный токен доступа к папке приложения (scope: drive.file)")
      .addText((text) => {
        text.inputEl.type = "password";
        text
          .setPlaceholder("Ваш Refresh Token")
          .setValue(this.plugin.settings.refreshToken)
          .onChange(async (value) => {
            this.plugin.settings.refreshToken = value.trim();
            this.plugin.accessToken = null;
            await this.plugin.saveSettings();
          });
      });

    containerEl.createEl("h3", { text: "Автоматизация синхронизации" });

    new Setting(containerEl)
      .setName("Автосинхронизация при изменении заметок")
      .setDesc("Автоматически отправлять правки после завершения редактирования")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoSyncOnChange).onChange(async (val) => {
          this.plugin.settings.autoSyncOnChange = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Задержка после правок (сек)")
      .setDesc("Пауза перед отправкой (по умолчанию 10 сек)")
      .addText((text) =>
        text.setValue(String(this.plugin.settings.autoSyncDelaySec)).onChange(async (val) => {
          const n = parseInt(val, 10);
          if (!isNaN(n) && n >= 3) {
            this.plugin.settings.autoSyncDelaySec = n;
            await this.plugin.saveSettings();
          }
        })
      );

    new Setting(containerEl)
      .setName("Фоновая проверка новых заметок с других устройств")
      .setDesc("Автоматически проверять изменения из Google Drive, пока открыт Obsidian")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoPollEnabled).onChange(async (val) => {
          this.plugin.settings.autoPollEnabled = val;
          await this.plugin.saveSettings();
          this.plugin.setupPolling();
        })
      );

    new Setting(containerEl)
      .setName("Интервал фоновой проверки (мин)")
      .setDesc("Как часто проверять новые заметки (по умолчанию 2 минуты)")
      .addText((text) =>
        text.setValue(String(this.plugin.settings.autoPollMinutes)).onChange(async (val) => {
          const n = parseInt(val, 10);
          if (!isNaN(n) && n >= 1) {
            this.plugin.settings.autoPollMinutes = n;
            await this.plugin.saveSettings();
            this.plugin.setupPolling();
          }
        })
      );

    new Setting(containerEl)
      .setName("Всплывающие уведомления при фоновой синхронизации")
      .setDesc("Показывать уведомление, когда в фоне скачались или загрузились файлы")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.showNotices).onChange(async (val) => {
          this.plugin.settings.showNotices = val;
          await this.plugin.saveSettings();
        })
      );

    containerEl.createEl("h3", { text: "Журнал последних операций" });
    this.logBoxEl = containerEl.createDiv({ cls: "obsidianz-log-list" });
    this.refreshStatusBox();
  }
}

module.exports = ObsidianzSyncPlugin;
