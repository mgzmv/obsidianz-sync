"use strict";

const {
  Plugin,
  PluginSettingTab,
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
  syncSnippets: true,
  syncPlugins: true,
  showNotices: false,
  rootFolderId: "",
  lastSyncTime: 0,
  lastSyncSummary: "Ещё не синхронизировано",
  lastSyncLogs: [],
  syncedIndex: {},
};

function escapeDriveQuery(str) {
  return String(str).replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function guessMimeType(filePath) {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (lower.endsWith(".canvas") || lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".base") || lower.endsWith(".yaml") || lower.endsWith(".yml")) return "text/yaml; charset=utf-8";
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".js")) return "application/javascript; charset=utf-8";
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

function isAllowedConfigPath(normPath, configDir, settings) {
  const cfg = normalizePath(configDir || ".obsidian");
  if (settings.syncSnippets) {
    const snipPrefix = `${cfg}/snippets/`;
    if (normPath.startsWith(snipPrefix)) {
      const rest = normPath.slice(snipPrefix.length);
      if (rest && !rest.includes("/") && rest.toLowerCase().endsWith(".css")) {
        return true;
      }
    }
  }
  if (settings.syncPlugins) {
    const plugPrefix = `${cfg}/plugins/`;
    if (normPath.startsWith(plugPrefix)) {
      const rest = normPath.slice(plugPrefix.length);
      const parts = rest.split("/");
      // Sync ONLY lightweight custom obsidianz-* modules (exclude heavy store plugins like Excalidraw and data.json secrets)
      if (
        parts.length === 2 &&
        parts[0] &&
        parts[0].startsWith("obsidianz-") &&
        parts[0] !== PLUGIN_ID &&
        (parts[1] === "manifest.json" || parts[1] === "main.js" || parts[1] === "styles.css")
      ) {
        return true;
      }
    }
  }
  return false;
}

function isIgnoredPath(filePath, configDir = ".obsidian", settings = DEFAULT_SETTINGS) {
  const norm = normalizePath(filePath);
  if (!norm) return true;
  if (isAllowedConfigPath(norm, configDir, settings)) return false;
  if (norm.startsWith(".")) return true;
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

class ObsidianzSyncPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.accessToken = null;
    this.accessTokenExpiresAt = 0;
    this.isSyncing = false;
    this.pendingAutoSync = false;
    this.suppressEventsUntil = 0;
    this.inFlightPaths = new Set();
    this.debounceTimer = null;
    this.pollIntervalId = null;
    this.settingTab = null;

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

    this.registerObsidianProtocolHandler("obsidianz-sync", () => {
      this.runSync("bidirectional", true);
    });

    this.settingTab = new ObsidianzSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    const cfgDir = this.app.vault.configDir || ".obsidian";
    const onVaultChange = (file) => {
      if (!this.settings.autoSyncOnChange || !this.isConfigured()) return;
      if (Date.now() < this.suppressEventsUntil) return;
      if (
        file &&
        file.path &&
        (isIgnoredPath(file.path, cfgDir, this.settings) || this.inFlightPaths.has(file.path))
      ) {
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

    this.app.workspace.onLayoutReady(() => {
      if (this.isConfigured()) {
        this.runSync("bidirectional", false);
      }
    });
  }

  onunload() {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pollIntervalId) {
      clearInterval(this.pollIntervalId);
      this.pollIntervalId = null;
    }
  }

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

    new Notice(`Obsidianz Sync обновлён до версии ${remoteManifest.version}! Перезапуск...`);
    setTimeout(async () => {
      await this.app.plugins.disablePlugin(PLUGIN_ID);
      await this.app.plugins.enablePlugin(PLUGIN_ID);
    }, 300);
    return remoteManifest.version;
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
    const cfgDir = this.app.vault.configDir || ".obsidian";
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
        if (!vaultPath || isIgnoredPath(vaultPath, cfgDir, this.settings)) continue;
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
    const cfgDir = normalizePath(this.app.vault.configDir || ".obsidian");

    if (clean === cfgDir || clean.startsWith(`${cfgDir}/`)) {
      const parts = clean.split("/");
      let cur = "";
      for (const part of parts) {
        cur = cur ? `${cur}/${part}` : part;
        if (!(await this.app.vault.adapter.exists(cur))) {
          try {
            await this.app.vault.adapter.mkdir(cur);
          } catch {}
        }
      }
      return;
    }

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

  async readLocalEntryBinary(entry) {
    if (entry.cachedBuffer) return entry.cachedBuffer;
    if (entry.isConfig) {
      return await this.app.vault.adapter.readBinary(entry.path);
    }
    return await this.app.vault.readBinary(entry.file);
  }

  async writeLocalBinary(vaultPath, arrayBuffer) {
    const clean = normalizePath(vaultPath);
    const cfgDir = normalizePath(this.app.vault.configDir || ".obsidian");
    const slashIdx = clean.lastIndexOf("/");
    if (slashIdx > 0) {
      await this.ensureLocalFolder(clean.slice(0, slashIdx));
    }

    if (clean.startsWith(`${cfgDir}/`)) {
      await this.app.vault.adapter.writeBinary(clean, arrayBuffer);
      const st = await this.app.vault.adapter.stat(clean);
      if (clean.startsWith(`${cfgDir}/snippets/`) && this.app.customCss?.readSnippets) {
        try {
          await this.app.customCss.readSnippets();
        } catch {}
      }
      return { stat: { mtime: (st && st.mtime) || Date.now(), size: arrayBuffer.byteLength } };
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
    const cfgDir = normalizePath(this.app.vault.configDir || ".obsidian");
    if (clean.startsWith(`${cfgDir}/`)) {
      if (await this.app.vault.adapter.exists(clean)) {
        await this.app.vault.adapter.remove(clean);
      }
      return;
    }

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
    const cfgDir = normalizePath(this.app.vault.configDir || ".obsidian");
    const files = this.app.vault.getFiles();
    const localMap = new Map();
    const prevIndex = this.settings.syncedIndex || {};

    for (const file of files) {
      if (isIgnoredPath(file.path, cfgDir, this.settings)) continue;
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
        isConfig: false,
        path: file.path,
        sha256: hash,
        mtime: file.stat.mtime,
        size: file.stat.size,
        cachedBuffer: buf,
      });
    }

    const addAdapterFile = async (relPath) => {
      const norm = normalizePath(relPath);
      if (!isAllowedConfigPath(norm, cfgDir, this.settings)) return;
      const st = await this.app.vault.adapter.stat(norm);
      if (!st || st.type !== "file") return;
      const prev = prevIndex[norm];
      let hash = "";
      let buf = null;
      if (
        prev &&
        prev.sha256 &&
        prev.localMtime === st.mtime &&
        prev.localSize === st.size
      ) {
        hash = prev.sha256;
      } else {
        buf = await this.app.vault.adapter.readBinary(norm);
        hash = await sha256Hex(buf);
      }
      localMap.set(norm, {
        file: null,
        isConfig: true,
        path: norm,
        sha256: hash,
        mtime: st.mtime,
        size: st.size,
        cachedBuffer: buf,
      });
    };

    if (this.settings.syncSnippets) {
      const snipDir = `${cfgDir}/snippets`;
      if (await this.app.vault.adapter.exists(snipDir)) {
        const listed = await this.app.vault.adapter.list(snipDir);
        for (const f of listed.files || []) {
          await addAdapterFile(f);
        }
      }
    }

    if (this.settings.syncPlugins) {
      const plugDir = `${cfgDir}/plugins`;
      if (await this.app.vault.adapter.exists(plugDir)) {
        const listed = await this.app.vault.adapter.list(plugDir);
        for (const sub of listed.folders || []) {
          const subList = await this.app.vault.adapter.list(sub);
          for (const f of subList.files || []) {
            await addAdapterFile(f);
          }
        }
      }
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
      const cfgDir = normalizePath(this.app.vault.configDir || ".obsidian");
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
        if (isIgnoredPath(path, cfgDir, this.settings)) {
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
              const buf = await this.readLocalEntryBinary(local);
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
              const buf = await this.readLocalEntryBinary(local);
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
            // Config assets resolve by newest timestamp without creating conflict copies in .obsidian
            if (local.isConfig) {
              if (local.mtime >= remote.mtime) {
                const buf = await this.readLocalEntryBinary(local);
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
              } else {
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
              }
              continue;
            }

            const localBuf = await this.readLocalEntryBinary(local);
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

    containerEl.createEl("h2", { text: "Obsidianz — Google Drive Sync" });

    this.statusBoxEl = containerEl.createDiv({ cls: "obsidianz-status-box" });

    new Setting(containerEl)
      .setName("Синхронизация и обновление")
      .setDesc("Прямая связь с вашим Google Drive API и самообновление с GitHub без BRAT.")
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

    containerEl.createEl("h3", { text: "Что синхронизировать" });

    new Setting(containerEl)
      .setName("Синхронизировать CSS-сниппеты (.obsidian/snippets)")
      .setDesc("Автоматически передавать темы и фрагменты оформления (например, psp-xmb.css) на iPhone и другие ПК")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncSnippets).onChange(async (val) => {
          this.plugin.settings.syncSnippets = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Синхронизировать код установленных плагинов")
      .setDesc("Доставлять другие установленные плагины (без файлов секретов data.json) между ПК и iPhone без BRAT")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.syncPlugins).onChange(async (val) => {
          this.plugin.settings.syncPlugins = val;
          await this.plugin.saveSettings();
        })
      );

    containerEl.createEl("h3", { text: "Автоматизация" });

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
