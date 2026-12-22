let db = null; // SQLite database instance
let SQL = null; // sql.js module
let fileHandle = null; // File Handle for File System Access API
let isDirty = false; // Whether there are unsaved changes
window.getIsDirty = () => isDirty;
let pendingCSVData = []; // Temporary storage of CSV parse results
let pendingCSVBuffer = null; // CSV binary data
let currentActiveTag = null; // Currently selected category (tag)
let currentDisplayedTotal = 0; // For count up
let collapsedBlocks = new Set(); // Remember IDs of collapsed blocks
let totalAnimationId = null; // ID to prevent multiple animation triggers
let draftTimer = null; // Timer for draft autosave
let dirtyVersion = 0; // Incremented on every edit to detect changes made while a draft save is in flight
let statusTimeoutId = null; // Timer ID for status bar notification
let isSwitchingFile = false; // Set while another file replaces the open one so old fields do not write into it
let keepStoredDraft = false; // The user chose to keep the stored backup; only a newer backup may replace it
let isSaving = false; // Flag to prevent multiple execution of save processing
let lastSavedPasswordHash = ""; // Retain password hash (Avoid keeping plaintext)
let preDetailActiveElement = null; // Focused element just before opening detail modal
let originalDetailName = ""; // Family and given name as shown when the detail modal opened
let originalDetailDataSnapshot = null; // Snapshot to detect 'no changes' in Detail Modal

const isMac =
  (navigator.userAgentData && navigator.userAgentData.platform === "macOS") ||
  navigator.platform.toUpperCase().indexOf("MAC") >= 0 ||
  navigator.userAgent.toUpperCase().indexOf("MAC") >= 0;

const HASHTAG_RE = /[#＃][^\s　,、。\.・()（）「」]+/g;

function safeLocalStorageGet(key) {
  try {
    return localStorage.getItem(key);
  } catch (e) {
    return null;
  }
}

function safeLocalStorageSet(key, value) {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch (e) {
    return false;
  }
}

function stripHashtags(text) {
  return String(text || "")
    .replace(HASHTAG_RE, "")
    .replace(/[\s　]+/g, " ")
    .trim();
}

function extractHashtags(text) {
  return String(text || "").match(HASHTAG_RE) || [];
}

function isJapaneseUi() {
  const lang =
    document.documentElement.lang ||
    safeLocalStorageGet("app_lang") ||
    (navigator.language || "en").split("-")[0];
  return String(lang).toLowerCase().startsWith("ja");
}

function composeDisplayName(familyName, givenName) {
  const family = (familyName || "").trim();
  const given = (givenName || "").trim();
  if (isJapaneseUi()) {
    return [family, given].filter(Boolean).join(" ").trim();
  }
  return [given, family].filter(Boolean).join(" ").trim();
}

function splitDisplayName(name) {
  const cleaned = stripHashtags(name);
  const parts = cleaned.split(/[\s　]+/).filter(Boolean);
  if (parts.length === 0) return { family: "", given: "" };
  if (parts.length === 1) return { family: parts[0], given: "" };
  if (isJapaneseUi()) {
    return { family: parts[0], given: parts.slice(1).join(" ") };
  }
  return {
    family: parts[parts.length - 1],
    given: parts.slice(0, -1).join(" "),
  };
}

function normalizeBirthdayForInput(value) {
  if (!value) return "";
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  if (/^\d{8}$/.test(s)) {
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  }
  const iso = s.match(/^(\d{4}-\d{2}-\d{2})[T\s]/);
  if (iso) return iso[1];
  return "";
}

// Accept only a plain records table with integer ids
function isPeopleDatabase(database) {
  if (!database) return false;
  try {
    const table = database.exec(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'records'",
    );
    const res = database.exec("PRAGMA table_info(records)");
    if (!table.length || !res || !res.length || !res[0].values) return false;
    const columns = res[0].values.map((col) => col[1]);
    const required = ["id", "parent_id", "memo", "created_at", "sort_order"];
    if (!required.every((name) => columns.includes(name))) return false;
    const unsafe = database.exec(
      "SELECT 1 FROM records WHERE typeof(id) <> 'integer' OR typeof(parent_id) NOT IN ('integer', 'null') LIMIT 1",
    );
    return unsafe.length === 0;
  } catch (e) {
    return false;
  }
}

function sanitizeCsvCell(value) {
  let cell = String(value || "");
  // Formula injection: keep a leading + / - only for values that are purely phone-like
  if (/^[=@\t\r]/.test(cell) || (/^[+\-]/.test(cell) && !/^[+\-][\d\s().-]+$/.test(cell))) {
    cell = "'" + cell;
  }
  return `"${cell.replace(/"/g, '""')}"`;
}

function unescapeVCardValue(value) {
  return String(value || "")
    .replace(/\\\\/g, "\u0000")
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\u0000/g, "\\");
}

function decodeQuotedPrintable(str, charset = "utf-8") {
  const packed = String(str || "")
    .replace(/=\r?\n/g, "")
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
  const bytes = Uint8Array.from(packed, (c) => c.charCodeAt(0));
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch (e) {
    return new TextDecoder("utf-8").decode(bytes); // Unknown charset name
  }
}

// Files from older phones and mail apps are not always UTF-8
function decodeVCardFile(buffer) {
  const decode = (charset) => new TextDecoder(charset, { fatal: true }).decode(buffer);
  try {
    return decode("utf-8");
  } catch (e) {}
  const western = new TextDecoder("windows-1252").decode(buffer);
  const declared = western.match(/;CHARSET="?([\w-]+)/i);
  if (declared && !/^utf-?8$/i.test(declared[1])) {
    try {
      return decode(declared[1]);
    } catch (e) {}
  }
  try {
    const japanese = decode("shift_jis");
    // Accented Western text can pass as Shift_JIS, but not as kana or a run of kanji
    if (isJapaneseUi() || /[\u3040-\u30ff]|[\u4e00-\u9fff]{2}/.test(japanese)) return japanese;
  } catch (e) {}
  return western;
}

let customRoleDict = []; // Custom role dictionary array

// --- Scroll Lock Control (Layout Shift Prevention) ---
function lockScroll() {
  document.body.style.overflow = "hidden";
}

// Helper function to calculate SHA-256 hash
async function sha256(message) {
  if (typeof message !== 'string' || message.length === 0) return "";
  const msgBuffer = new TextEncoder().encode(message);
  const hashBuffer = await crypto.subtle.digest('SHA-256', msgBuffer);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  return hashHex;
}

function unlockScroll() {
  document.body.style.overflow = "";
}

// --- Helper to completely lock background UI ---
function toggleMainUI(disabled) {
  const els = [
    document.getElementById("app-ui"),
    document.getElementById("toc-container"),
    document.querySelector("header"),
  ];
  els.forEach((el) => {
    if (el) {
      if (disabled) el.setAttribute("inert", "");
      else el.removeAttribute("inert");
    }
  });
}

// --- Settings Dropdown Menu Management ---
window.toggleSettingsMenu = function (event) {
  if (event) event.stopPropagation();
  const menu = document.getElementById("settings-dropdown");
  if (menu) menu.classList.toggle("hidden");
};

window.closeSettingsMenu = function () {
  const menu = document.getElementById("settings-dropdown");
  if (menu && !menu.classList.contains("hidden")) {
    menu.classList.add("hidden");
  }
};

document.addEventListener("click", (event) => {
  const menu = document.getElementById("settings-dropdown");
  const btn = document.getElementById("settings-menu-btn");
  if (menu && !menu.classList.contains("hidden") && btn && !menu.contains(event.target) && !btn.contains(event.target)) {
    window.closeSettingsMenu();
  }
});

// --- Settings Save Utility (SQLite based) ---
function getDbSetting(key, defaultValue = null) {
  if (!db) return defaultValue;
  let stmt;
  try {
    stmt = db.prepare("SELECT value FROM settings WHERE key = ?");
    stmt.bind([key]);
    if (stmt.step()) {
      return stmt.get()[0];
    }
  } catch (e) {
    console.error("Setting read error:", e);
  } finally {
    if (stmt) stmt.free();
  }
  return defaultValue;
}

function setDbSetting(key, value, markDirty = true) {
  if (!db) return;
  try {
    db.run("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", [
      key,
      value,
    ]);
    if (markDirty) setDirty(true);
  } catch (e) {
    console.error("Setting write error:", e);
  }
}

// --- Auto Backup (IndexedDB) Logic ---
const DB_NAME = "GrindPeopleDB";
const STORE_NAME = "drafts";

function openDB() {
  return new Promise((resolve, reject) => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = (e) => {
        const idb = e.target.result;
        if (!idb.objectStoreNames.contains(STORE_NAME)) {
          idb.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    } catch (e) {
      console.warn(
        "IndexedDBがブロックされています。ドラフト自動保存は無効化されます。",
      );
      reject(e);
    }
  });
}

// The draft belongs to the first tab; a tab opened later never writes, offers or clears it
async function saveDraft(uints) {
  if (hasAlerted) return;
  const idb = await openDB();
  const tx = idb.transaction(STORE_NAME, "readwrite");
  keepStoredDraft = false;
  tx.objectStore(STORE_NAME).put(uints, "latest_draft");
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function loadDraft() {
  if (hasAlerted) return null;
  try {
    const idb = await openDB();
    const tx = idb.transaction(STORE_NAME, "readonly");
    const request = tx.objectStore(STORE_NAME).get("latest_draft");
    return new Promise((resolve) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    });
  } catch (e) {
    return null;
  }
}

async function clearDraft() {
  if (hasAlerted || keepStoredDraft) return;
  try {
    const idb = await openDB();
    const tx = idb.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete("latest_draft");
  } catch (e) {
    console.error("Draft clear failed", e);
  }
}

// Set unsaved state (isDirty) and update UI badge
function setDirty(state) {
  isDirty = state;
  if (state) dirtyVersion++;
  const badge = document.getElementById("dirty-badge");
  if (badge) {
    if (state) {
      badge.classList.remove("hidden");
      badge.classList.add("flex");
    } else {
      badge.classList.add("hidden");
      badge.classList.remove("flex");
    }
  }

  // Reflect tab title and filename badge
  const fileName =
    fileHandle && fileHandle.name ? fileHandle.name : window._t('filename.unsaved');
  const titleBase = `${fileName} - People`;
  document.title = state ? `* ${titleBase}` : titleBase;
  const filenameBadge = document.getElementById("current-filename");
  if (filenameBadge) {
    filenameBadge.textContent = fileName;
    filenameBadge.classList.remove("hidden");
  }

  // Execute auto-backup (30-second debounce: executed when typing settles to prevent freezing during typing by db.export())
  if (state && db) {
    if (draftTimer) {
      clearTimeout(draftTimer);
    }
    const timerId = setTimeout(async () => {
      // Version of the data captured in this snapshot
      const snapshotVersion = dirtyVersion;
      try {
        if (!isDirty || isSaving) return; // [Add] Abort autosave if manual save (isSaving) is in progress

        let data = db.export();
        const password = document.getElementById("file-password").value;
        if (password) {
          data = await encryptData(data, password);
        }

        if (!isDirty) return; // [Add] Discard if manually saved during asynchronous processing

        await saveDraft(data);

        // Edits made during encryption/saving are not in this snapshot; a newer timer
        // is already scheduled for them, so keep the dirty badge visible.
        if (dirtyVersion !== snapshotVersion) return;

        // [Gold-Rank Polish] Micro-interaction on auto-save completion
        const badge = document.getElementById("dirty-badge");
        if (badge) {
          const dot = badge.querySelector("span");
          if (dot) {
            // Briefly flash green to provide a sense of security
            dot.classList.replace("bg-amber-500", "bg-emerald-400");
            dot.classList.replace(
              "shadow-[0_0_8px_var(--color-amber-500)]",
              "shadow-[0_0_8px_var(--color-emerald-400)]",
            );
            // The badge stays: only the backup is saved, not the file
            setTimeout(() => {
              dot.classList.replace("bg-emerald-400", "bg-amber-500");
              dot.classList.replace(
                "shadow-[0_0_8px_var(--color-emerald-400)]",
                "shadow-[0_0_8px_var(--color-amber-500)]",
              );
            }, 800);
          }
        }
      } catch (e) {
        console.error("Draft save failed", e);
        // Show a warning toast if backup fails due to quota limit
        showToast(window._t("error.backup_fail"), "⚠️", "warning");
      } finally {
        // Release timer after save completion (do not clobber a newer timer scheduled meanwhile)
        if (draftTimer === timerId) draftTimer = null;
      }
    }, 30000); // Extended from 10 to 30 seconds to reduce blocking during typing
    draftTimer = timerId;
  } else if (!state) {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    // Keep retaining snapshot in IndexedDB without calling clearDraft()
  }
}

async function flushDraftNow() {
  if (draftTimer) {
    clearTimeout(draftTimer);
    draftTimer = null;
  }
  if (!isDirty || !db) return true;
  if (isSaving) return false;
  try {
    let data = db.export();
    const password = document.getElementById("file-password").value;
    if (password) {
      data = await encryptData(data, password);
    }
    await saveDraft(data);
    return true;
  } catch (e) {
    console.error("Draft save failed", e);
    return false;
  }
}

// --- Common Utilities ---
window.focusAndSelectAll = function (el) {
  if (!el) return;
  el.focus();
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
    el.select();
  } else if (
    typeof window.getSelection !== "undefined" &&
    typeof document.createRange !== "undefined"
  ) {
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }
};

function extractRecordTags(memoStr, fieldTagsStr) {
  // 💡 Prevent crash when SQLite passes a numeric value
  const safeMemo = String(memoStr || "");
  const safeTags = String(fieldTagsStr || "");
  
  const memoTags = (safeMemo.match(/[#＃][^\s　,、。\.・()（）「」#＃]+/g) || []).map(t => t.replace(/^[#＃]/, ""));
  const fieldTags = safeTags.split(/[,、\s]+/).map(t => t.trim().replace(/^[#＃]/, "")).filter(Boolean);
  return [...new Set([...memoTags, ...fieldTags])];
}

function getMergedTags(memo, itemTags, org, orgTags) {
  return [
    ...new Set([
      ...extractRecordTags(memo, itemTags),
      ...extractRecordTags(org, orgTags)
    ]),
  ];
}

function escapeHtml(unsafe) {
  return (unsafe ?? "")
    .toString()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function getLocalTimeFormatted(date = new Date(), format = "default") {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  const sec = String(date.getSeconds()).padStart(2, "0");
  
  if (format === "suffix") {
    return `${yyyy}${mm}${dd}_${hh}${min}${sec}`;
  } else if (format === "dateOnly") {
    return `${yyyy}-${mm}-${dd} 00:00:00`;
  }
  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${sec}`;
}

// Secure password input prompt (Promise wrapper)
function requestPasswordPrompt(message) {
  return new Promise((resolve) => {
    const modal = document.getElementById("password-prompt-modal");
    const msgEl = document.getElementById("password-prompt-message");
    const input = document.getElementById("password-prompt-input");
    const btnSubmit = document.getElementById("password-prompt-submit");
    const btnCancel = document.getElementById("password-prompt-cancel");

    msgEl.textContent = message;
    input.value = "";
    modal.classList.remove("hidden");
    modal.classList.add("flex");
    toggleMainUI(true);
    lockScroll();
    setTimeout(() => input.focus(), 100);

    const cleanup = () => {
      modal.classList.add("hidden");
      modal.classList.remove("flex");
      // Skip unlocking background if other modals or palettes are open
      if (
        !isCommandPaletteOpen &&
        document.getElementById("csv-mapping-modal").classList.contains("hidden") &&
        document.getElementById("export-modal").classList.contains("hidden") &&
        document.getElementById("role-dict-editor-modal").classList.contains("hidden") &&
        document.getElementById("contact-detail-modal").classList.contains("hidden")
      ) {
        toggleMainUI(false);
        unlockScroll();
      }
      btnSubmit.removeEventListener("click", onSubmit);
      btnCancel.removeEventListener("click", onCancel);
      input.removeEventListener("keydown", onKeyDown);
    };
    const onSubmit = () => {
      const pwd = input.value;
      input.value = ""; // Erase password from DOM
      cleanup();
      resolve(pwd);
    };
    const onCancel = () => {
      input.value = ""; // Erase password from DOM
      cleanup();
      resolve(null);
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      } else if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        onSubmit();
      }
    };

    btnSubmit.addEventListener("click", onSubmit);
    btnCancel.addEventListener("click", onCancel);
    input.addEventListener("keydown", onKeyDown);
  });
}

// Secure generic prompt/confirm/notification dialogs (Alternative to native prompt/confirm/alert)
let pendingGenericDialog = null;

window.requestCustomPrompt = function (
  title,
  message,
  defaultValue = "",
  mode = "prompt",
) {
  return new Promise((resolve) => {
    // A newer dialog replaces the open one, which resolves as cancelled
    if (pendingGenericDialog) pendingGenericDialog();
    const modal = document.getElementById("generic-dialog-modal");
    const titleEl = document.getElementById("generic-dialog-title");
    const msgEl = document.getElementById("generic-dialog-message");
    const input = document.getElementById("generic-dialog-input");
    const btnSubmit = document.getElementById("generic-dialog-submit");
    const btnCancel = document.getElementById("generic-dialog-cancel");

    titleEl.textContent = title;
    msgEl.innerHTML = escapeHtml(message).replace(/\n/g, "<br>");

    // UI toggle based on mode
    if (mode === "prompt") {
      input.classList.remove("hidden");
      input.value = defaultValue;
      btnCancel.classList.remove("hidden");
    } else if (mode === "confirm") {
      input.classList.add("hidden");
      btnCancel.classList.remove("hidden");
    } else if (mode === "alert") {
      input.classList.add("hidden");
      btnCancel.classList.add("hidden"); // Hide cancel button during alerts
    }

    modal.classList.remove("hidden");
    modal.classList.add("flex");
    toggleMainUI(true);
    lockScroll();

    if (mode === "prompt") {
      setTimeout(() => {
        input.focus();
        input.select();
      }, 100);
    } else {
      // A confirm starts on Cancel so a stray Enter cannot confirm
      setTimeout(() => (mode === "confirm" ? btnCancel : btnSubmit).focus(), 100);
    }

    const cleanup = () => {
      pendingGenericDialog = null;
      modal.classList.add("hidden");
      modal.classList.remove("flex");
      // Skip unlocking background if other modals or palettes are open
      if (
        !isCommandPaletteOpen &&
        document.getElementById("csv-mapping-modal").classList.contains("hidden") &&
        document.getElementById("export-modal").classList.contains("hidden") &&
        document.getElementById("role-dict-editor-modal").classList.contains("hidden") &&
        document.getElementById("contact-detail-modal").classList.contains("hidden")
      ) {
        toggleMainUI(false);
        unlockScroll();
      }

      // Add event listener cleanup
      btnSubmit.onclick = null;
      btnCancel.onclick = null;
      input.onkeydown = null;
      btnSubmit.onkeydown = null;
      btnCancel.onkeydown = null;
    };

    pendingGenericDialog = () => {
      cleanup();
      resolve(mode === "prompt" ? null : false);
    };

    btnSubmit.onclick = () => {
      cleanup();
      resolve(mode === "prompt" ? input.value : true);
    };
    btnCancel.onclick = () => {
      cleanup();
      resolve(mode === "prompt" ? null : false);
    };
    const onKeyDown = (e) => {
      if (e.key === "Enter" && !e.isComposing && e.target === input) {
        e.preventDefault();
        btnSubmit.click();
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation(); // Otherwise the same key also answers the next dialog
        if (mode !== "alert") btnCancel.click();
        else btnSubmit.click();
      }
    };
    input.onkeydown = onKeyDown;
    btnSubmit.onkeydown = onKeyDown;
    btnCancel.onkeydown = onKeyDown;
  });
};

// Shared dialog API: appAlert, appConfirm and appPrompt return Promises
function appAlert(message, title = window._t("alert.title")) {
  return window.requestCustomPrompt(title, message, "", "alert");
}

function appConfirm(message, title = window._t("confirm.title")) {
  return window.requestCustomPrompt(title, message, "", "confirm");
}

function appPrompt(
  message,
  defaultValue = "",
  { type = "text", title = window._t("prompt.input_title") } = {},
) {
  if (type === "password") return requestPasswordPrompt(message);
  return window.requestCustomPrompt(title, message, defaultValue, "prompt");
}

function handlePlainTextPaste(event) {
  event.preventDefault();
  const text = (event.clipboardData || window.clipboardData).getData(
    "text/plain",
  );
  let cleanText = text.replace(/[\r\n\t]+/g, " ").trim();

  // Automatically format cleverly (Remove prefixes like TEL:)
  if (event.target.getAttribute("data-field") === "contact_info") {
    cleanText = cleanText
      .replace(/^(?:(?:TEL|FAX|E-?mail|Mail)(?:\s*[:：]\s*|\s+)|電話[\s:：]*)/i, "")
      .trim(); // Keep intentional internal spaces (e.g., " / ")
  }

  let success = false;
  try {
    // 💡 Note: execCommand is deprecated, but it's the optimal solution to preserve Undo (Ctrl+Z) history.
    // If deprecated in future browsers, the Selection API fallback after catch below will be executed.
    success = document.execCommand("insertText", false, cleanText);
  } catch (e) {}

  if (!success) {
    const selection = window.getSelection();
    if (!selection.rangeCount) return;
    selection.deleteFromDocument();

    const textNode = document.createTextNode(cleanText);
    const range = selection.getRangeAt(0);
    range.insertNode(textNode);
    range.setStartAfter(textNode);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);

    event.target.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

// --- Feature: Smart Paste (Signature Parser) ---
function parseSignatureData(text) {
  // Bounded lengths keep the scan linear on very long runs without an @
  const emailMatch = text.match(
    /([a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,255}\.[a-zA-Z]{2,})/,
  );
  // JP (090-1234-5678), NANP, and intl (+81 ...) — avoid requiring too many digit groups
  // Prefer a labeled number, and ignore the postal mark so 〒100-0001 is not taken as the phone
  const labeledPhone = text.match(
    /(?:TEL|Phone|電話|Mobile|携帯)[\s:：]*(\+?\d[\d\s().-]{6,}\d)/i,
  );
  const phoneMatch =
    labeledPhone ||
    text
      .replace(/〒\s*\d{3}-?\d{4}/g, "")
      .match(/(?:(?:FAX)[\s:：]*)?(\+?\d[\d\s().-]{6,}\d)/i);

  if (!emailMatch && !phoneMatch) return null;

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  let name = lines[0] || "";
  let email = emailMatch ? emailMatch[1] : "";
  let phone = phoneMatch ? phoneMatch[1].replace(/\s+/g, " ").trim() : "";

  if (name.includes(":") || name.includes("：")) {
    name = name.split(/[:：]/)[1].trim();
  }

  let contactInfo = email;
  if (phone && !email) contactInfo = phone;
  else if (phone && email) contactInfo = `${email} / ${phone}`;

  let role = "";
  const roleKeywords = [
    "部",
    "長",
    "課",
    "班",
    "代表",
    "役員",
    "主任",
    "係長",
    "マネージャー",
    "担当",
    "役職",
    "CEO",
    "CTO",
    "CFO",
    "COO",
    "VP",
    "Manager",
    "Director",
    "Lead",
    "Engineer",
    "Designer",
    "President",
    "Founder",
    "Consultant",
  ];
  const isAddressLine = (l) => /〒/.test(l) || (/\d/.test(l) && /[都道府県市区町村]/.test(l));
  // ASCII keywords match whole words so "Engineering" is not an "Engineer"
  const hasKeyword = (l, kw) =>
    /^[A-Za-z]+$/.test(kw) ? new RegExp(`\\b${kw}\\b`).test(l) : l.includes(kw);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (
      line !== name &&
      (!email || !line.includes(email)) &&
      !(phone && line.includes(phone)) &&
      !isAddressLine(line)
    ) {
      if (roleKeywords.some((kw) => hasKeyword(line, kw))) {
        role = line;
        break;
      }
    }
  }

  return { name, contactInfo, role };
}

function handleSmartPaste(event) {
  const text = (event.clipboardData || window.clipboardData).getData(
    "text/plain",
  );
  if (!text || !text.includes("\n")) return; // Fallback to normal paste processing if not multiple lines

  // Bypass smart parsing for vCard data and let the global vCard importer handle it
  if (text.toUpperCase().includes("BEGIN:VCARD") && text.toUpperCase().includes("END:VCARD")) {
    return;
  }

  const parsed = parseSignatureData(text);
  if (parsed) {
    event.preventDefault();
    const form = event.target.closest("form");
    if (form) {
      const memoInput = form.querySelector(".item-memo");
      const contactInput = form.querySelector(".item-contact");
      const roleInput = form.querySelector(".item-role");

      if (memoInput) memoInput.value = parsed.name;
      if (contactInput) contactInput.value = parsed.contactInfo;
      if (roleInput && parsed.role && !roleInput.value) roleInput.value = parsed.role;

      // ★ Automatically submit (press Enter) after parsing is complete
      setTimeout(() => {
        form.requestSubmit();
        showToast(window._t("toast.smart_paste"), "✨");
      }, 50);
    }
  }
}

// --- Feature: Global Smart Paste (Triggers anywhere on screen) ---
document.addEventListener("paste", async (e) => {
  const activeEl = document.activeElement;
  const isInputFocused = activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.isContentEditable);

  const text = (e.clipboardData || window.clipboardData).getData('text/plain');
  if (!text) return;

  // Prevent client-side DoS (OOM crash) by skipping parsing for huge pastes over 1MB
  if (text.length > 1024 * 1024) {
    if (!isInputFocused) {
      showToast(window._t("error.file_too_large_5"), "⚠️", "warning");
    }
    return; // Bypass heavy parsing and let normal browser paste handle massive data
  }

  // 1. Detection of vCard format data (Global: prioritized wherever pasted)
  if (text.toUpperCase().includes("BEGIN:VCARD") && text.toUpperCase().includes("END:VCARD")) {
    e.preventDefault();
    const contacts = parseVCardText(text);
    if (contacts.length > 0) {
      const isConfirmed = await confirmVCardImport(contacts);
      if (isConfirmed) executeVCardImport(contacts);
    } else {
      showToast(window._t("error.vcard_parse"), "⚠️", "error");
    }
    return;
  }

  // 2. Signature data (When pasting outside input fields)
  if (!isInputFocused && text.includes("\n")) {
    const parsed = parseSignatureData(text);

    if (parsed) {
      e.preventDefault();

      // Get ID of topmost block, if none, add directly to root
      let parentId = null;
      if (db) {
        let stmt;
        try {
          stmt = db.prepare("SELECT id FROM records WHERE parent_id IS NULL ORDER BY sort_order ASC, id DESC LIMIT 1");
          if (stmt.step()) parentId = stmt.get()[0];
        } catch(e) {} finally { if (stmt) stmt.free(); }
      }

      // If uncategorized, automatically create a new block or add to an existing one
      if (!parentId && db) {
        const localTime = getLocalTimeFormatted();
        db.run("INSERT INTO records (memo, contact_info, tags, created_at) VALUES (?, ?, ?, ?)", ["Pasted Contacts", null, null, localTime]);
        parentId = db.exec("SELECT last_insert_rowid()")[0]?.values?.[0]?.[0];
      }

      if (parentId) {
        insertRecord(parentId, parsed.name, parsed.contactInfo, null, parsed.role, null);
        renderData(parentId);
        showToast(window._t("toast.smart_paste"), "✨");
        window.scrollTo({ top: 0, behavior: "smooth" });
      }
    }
  }
});

// --- Encryption Logic (Web Crypto API) ---
const MAGIC_BYTES = new TextEncoder().encode("GRINDEN2"); // Latest spec (600k iterations)
const MAGIC_BYTES_LEGACY = new TextEncoder().encode("GRINDENC"); // Past spec (100k iterations)

// File passwords are NFC-normalized, so the same text typed on another device gives the same key
const MIN_FILE_PASSWORD_LENGTH = 8;

function normalizePassword(password) {
  return String(password || "").normalize("NFC");
}

// Files saved before normalization may use the password exactly as it was typed (composed or decomposed)
function passwordCandidates(password) {
  const typed = String(password || "");
  return [...new Set([typed.normalize("NFC"), typed, typed.normalize("NFD")])];
}

async function deriveKey(password, salt, iterations = 600000) {
  const enc = new TextEncoder();
  const keyMaterial = await window.crypto.subtle.importKey(
    "raw",
    enc.encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveKey"],
  );
  return window.crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: salt, iterations: iterations, hash: "SHA-256" },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

async function encryptData(data, rawPassword) {
  const password = normalizePassword(rawPassword);
  const salt = window.crypto.getRandomValues(new Uint8Array(16));
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  // Use OWASP-recommended 600k iterations for new encryption
  const key = await deriveKey(password, salt, 600000);
  const encrypted = await window.crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv },
    key,
    data,
  );

  const result = new Uint8Array(
    MAGIC_BYTES.length + salt.length + iv.length + encrypted.byteLength,
  );
  result.set(MAGIC_BYTES, 0);
  result.set(salt, MAGIC_BYTES.length);
  result.set(iv, MAGIC_BYTES.length + salt.length);
  result.set(
    new Uint8Array(encrypted),
    MAGIC_BYTES.length + salt.length + iv.length,
  );
  return result;
}

// Open with a typed password, including files saved before normalization
async function decryptData(encryptedData, password) {
  let lastError = null;
  for (const candidate of passwordCandidates(password)) {
    try {
      return await decryptWithExactPassword(encryptedData, candidate);
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError;
}

async function decryptWithExactPassword(encryptedData, password) {
  const magic = encryptedData.slice(0, 8);
  const magicStr = new TextDecoder().decode(magic);
  const isEncryptedV2 = magicStr === "GRINDEN2";
  const isEncryptedLegacy = magicStr === "GRINDENC";
  if (!isEncryptedV2 && !isEncryptedLegacy) return encryptedData; // Return unencrypted files as is

  const salt = encryptedData.slice(8, 24);
  const iv = encryptedData.slice(24, 36);
  const data = encryptedData.slice(36);

  try {
    if (isEncryptedV2) {
      const key = await deriveKey(password, salt, 600000);
      const decrypted = await window.crypto.subtle.decrypt(
        { name: "AES-GCM", iv: iv },
        key,
        data,
      );
      return new Uint8Array(decrypted);
    } else {
      // Legacy (100k iteration spec)
      const legacyKey = await deriveKey(password, salt, 100000);
      const decrypted = await window.crypto.subtle.decrypt(
        { name: "AES-GCM", iv: iv },
        legacyKey,
        data,
      );
      return new Uint8Array(decrypted);
    }
  } catch (e) {
    throw new Error(window._t("error.decrypt_fail"));
  }
}
// --------------------------------------

// Ensure database backward compatibility (schema migration)
// Remove legacy localStorage settings once a saved file holds them
function clearMigratedSettings() {
  try {
    for (const key of db.copiedLegacySettings || []) localStorage.removeItem(key);
    db.copiedLegacySettings = [];
  } catch (e) {
    // Blocked site data must not make a finished save look failed
  }
}

function migrateDatabase() {
  if (!db) return;
  try {
    const res = db.exec("PRAGMA table_info(records)");

    // Safety measure: Skip migration if table info cannot be retrieved
    if (!res || res.length === 0 || !res[0].values) {
      console.warn("Table info is missing or corrupted. Skipping migration.");
      return;
    }

    if (res.length > 0 && res[0].values) {
      const columns = res[0].values.map((col) => col[1]);
      if (!columns.includes("role")) {
        db.run("ALTER TABLE records ADD COLUMN role TEXT");
        setDirty(true);
      }
      if (!columns.includes("contact_info")) {
        db.run("ALTER TABLE records ADD COLUMN contact_info TEXT");
        setDirty(true);
      }
      if (!columns.includes("tags")) {
        db.run("ALTER TABLE records ADD COLUMN tags TEXT");
        setDirty(true);
      }
    }
    // Create template table
    db.run(`
      CREATE TABLE IF NOT EXISTS templates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT,
        data TEXT
      );
    `);
    // Create settings table
    db.run(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT
      );
    `);

    // ★ Universal Contact Field Table (EAV Pattern)
    db.run(`
      CREATE TABLE IF NOT EXISTS contact_fields (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        record_id INTEGER NOT NULL,
        field_key TEXT NOT NULL,
        field_value TEXT,
        field_type TEXT DEFAULT 'other',
        sort_order INTEGER DEFAULT 0,
        UNIQUE(record_id, field_key, field_type, sort_order)
      );
    `);
    db.run(
      `CREATE INDEX IF NOT EXISTS idx_cf_record ON contact_fields(record_id)`,
    );
    db.run(
      `CREATE INDEX IF NOT EXISTS idx_cf_key ON contact_fields(field_key)`,
    );

    // Automatic migration of existing data to contact_fields
    try {
      let migratedFieldCount = 0;
      const migrated = getDbSetting("contact_fields_migrated");
      if (!migrated) {
        db.run("BEGIN TRANSACTION;");
        let migrateStmt = null;
        let insertFieldStmt = null;
        try {
          migrateStmt = db.prepare(
            "SELECT id, memo, contact_info, role FROM records WHERE parent_id IS NOT NULL",
          );
          insertFieldStmt = db.prepare(
            "INSERT OR IGNORE INTO contact_fields (record_id, field_key, field_value, field_type, sort_order) VALUES (?, ?, ?, ?, ?)",
          );
          while (migrateStmt.step()) {
            const [id, memo, contactInfo, role] = migrateStmt.get();
            // 💡 Prevent TypeError crash if saved as numeric type (Integer)
            const safeContactInfo = contactInfo ? String(contactInfo) : "";
            if (safeContactInfo && safeContactInfo.trim()) {
              const ci = safeContactInfo.trim();
              if (ci.includes("@")) {
                migratedFieldCount++;
              insertFieldStmt.run([id, "email", ci, "work", 0]);
              } else {
                migratedFieldCount++;
              insertFieldStmt.run([id, "phone", ci, "mobile", 0]);
              }
            }
            const safeRole = role ? String(role) : "";
            if (safeRole && safeRole.trim()) {
              migratedFieldCount++;
              insertFieldStmt.run([id, "job_title", safeRole.trim(), "other", 0]);
            }
          }
          db.run("COMMIT;");
        } catch (e) {
          db.run("ROLLBACK;");
          throw e;
        } finally {
          if (migrateStmt) migrateStmt.free();
          if (insertFieldStmt) insertFieldStmt.free();
        }
        // A fresh empty file has nothing to migrate and must not start out unsaved
        setDbSetting("contact_fields_migrated", "true", migratedFieldCount > 0);
      }
    } catch (e) {
      console.warn("contact_fields migration skipped", e);
    }

    // 🎯 Gold-Rank: Seamless migration from existing localStorage to SQLite
    try {
      const keysToMigrate = ["customRoleDict", "roleDict"];
      let checkStmt, insertStmt;
      try {
        checkStmt = db.prepare("SELECT 1 FROM settings WHERE key = ?");
        insertStmt = db.prepare(
          "INSERT INTO settings (key, value) VALUES (?, ?)",
        );

        for (const key of keysToMigrate) {
          const oldVal = localStorage.getItem(key);
          if (oldVal !== null && oldVal !== undefined) {
            checkStmt.bind([key]);
            const exists = checkStmt.step();
            checkStmt.reset();

            if (!exists) {
              insertStmt.run([key, oldVal]);
              // Keep the localStorage copy until a file save (clearMigratedSettings), so nothing is lost
              db.copiedLegacySettings = [...(db.copiedLegacySettings || []), key];
            }
          }
        }
      } finally {
        if (checkStmt) checkStmt.free();
        if (insertStmt) insertStmt.free();
      }
    } catch (e) {
      console.warn("Skipped running the migration", e);
    }
  } catch (e) {
    console.error("Migration error:", e);
  }
}

// --- Universal Contact Hub: Platform Mapping Definitions ---
const PLATFORM_MAPS = {
  google_csv: {
    "Given Name": { key: "given_name" },
    "Family Name": { key: "family_name" },
    "Additional Name": { key: "middle_name" },
    "Name Prefix": { key: "name_prefix" },
    "Name Suffix": { key: "name_suffix" },
    Nickname: { key: "nickname" },
    "Given Name Yomi": { key: "given_name_yomi" },
    "Family Name Yomi": { key: "family_name_yomi" },
    "Organization 1 - Name": { key: "company" },
    "Organization 1 - Department": { key: "department" },
    "Organization 1 - Title": { key: "job_title" },
    "E-mail 1 - Value": { key: "email", type: "work", order: 0 },
    "E-mail 2 - Value": { key: "email", type: "home", order: 1 },
    "E-mail 3 - Value": { key: "email", type: "other", order: 2 },
    "Phone 1 - Value": { key: "phone", type: "mobile", order: 0 },
    "Phone 2 - Value": { key: "phone", type: "work", order: 1 },
    "Phone 3 - Value": { key: "phone", type: "home", order: 2 },
    "Address 1 - Street": { key: "addr_street", type: "work" },
    "Address 1 - City": { key: "addr_city", type: "work" },
    "Address 1 - Region": { key: "addr_region", type: "work" },
    "Address 1 - Postal Code": { key: "addr_postal", type: "work" },
    "Address 1 - Country": { key: "addr_country", type: "work" },
    "Address 2 - Street": { key: "addr_street", type: "home" },
    "Address 2 - City": { key: "addr_city", type: "home" },
    "Address 2 - Region": { key: "addr_region", type: "home" },
    "Address 2 - Postal Code": { key: "addr_postal", type: "home" },
    "Address 2 - Country": { key: "addr_country", type: "home" },
    Birthday: { key: "birthday" },
    Notes: { key: "note" },
    "Website 1 - Value": { key: "url" },
  },
  outlook_csv: {
    "First Name": { key: "given_name" },
    "Last Name": { key: "family_name" },
    "Middle Name": { key: "middle_name" },
    Title: { key: "name_prefix" },
    Suffix: { key: "name_suffix" },
    Nickname: { key: "nickname" },
    Company: { key: "company" },
    Department: { key: "department" },
    "Job Title": { key: "job_title" },
    "E-mail Address": { key: "email", type: "work", order: 0 },
    "E-mail 2 Address": { key: "email", type: "home", order: 1 },
    "E-mail 3 Address": { key: "email", type: "other", order: 2 },
    "Mobile Phone": { key: "phone", type: "mobile", order: 0 },
    "Business Phone": { key: "phone", type: "work", order: 1 },
    "Home Phone": { key: "phone", type: "home", order: 2 },
    "Business Fax": { key: "phone", type: "fax_work", order: 3 },
    "Home Fax": { key: "phone", type: "fax_home", order: 4 },
    "Company Main Phone": { key: "phone", type: "main", order: 5 },
    "Business Street": { key: "addr_street", type: "work" },
    "Business City": { key: "addr_city", type: "work" },
    "Business State": { key: "addr_region", type: "work" },
    "Business Postal Code": { key: "addr_postal", type: "work" },
    "Business Country/Region": { key: "addr_country", type: "work" },
    "Home Street": { key: "addr_street", type: "home" },
    "Home City": { key: "addr_city", type: "home" },
    "Home State": { key: "addr_region", type: "home" },
    "Home Postal Code": { key: "addr_postal", type: "home" },
    "Home Country/Region": { key: "addr_country", type: "home" },
    Birthday: { key: "birthday" },
    Anniversary: { key: "anniversary" },
    Notes: { key: "note" },
    "Web Page": { key: "url" },
  },
};

// --- contact_fields CRUD Utility ---
function getContactFields(recordId) {
  if (!db) return [];
  const fields = [];
  let stmt;
  try {
    stmt = db.prepare(
      "SELECT id, field_key, field_value, field_type, sort_order FROM contact_fields WHERE record_id = ? ORDER BY sort_order ASC, id ASC",
    );
    stmt.bind([recordId]);
    while (stmt.step()) {
      const [fId, k, v, t, o] = stmt.get();
      fields.push({
        id: fId,
        field_key: k,
        field_value: v,
        field_type: t,
        sort_order: o,
      });
    }
  } catch (e) {
    console.error("getContactFields:", e);
  } finally {
    if (stmt) stmt.free();
  }
  return fields;
}

function setContactField(
  recordId,
  fieldKey,
  fieldValue,
  fieldType = "other",
  sortOrder = 0,
) {
  // 💡 Prevent crash if unexpected types like numbers are passed
  const safeVal = fieldValue !== null && fieldValue !== undefined ? String(fieldValue) : "";
  if (!db || !safeVal.trim()) return;
  
  // Errors are not caught here: the caller's transaction must roll back, never commit a partial contact
  db.run(
    "INSERT OR REPLACE INTO contact_fields (record_id, field_key, field_value, field_type, sort_order) VALUES (?, ?, ?, ?, ?)",
    [recordId, fieldKey, safeVal.trim(), fieldType, sortOrder],
  );
}

// Update, remove or add one field; `current` is the row shown to the user, if any
function replaceContactField(recordId, current, fieldKey, value, fieldType = "other", sortOrder = 0) {
  const val = String(value ?? "").trim();
  if (!current) setContactField(recordId, fieldKey, val, fieldType, sortOrder);
  else if (!val) db.run("DELETE FROM contact_fields WHERE id = ?", [current.id]);
  else if (val !== current.field_value) {
    db.run("UPDATE contact_fields SET field_value = ? WHERE id = ?", [val, current.id]);
  }
}

// Smart Paste writes "email / phone"; split it unless a kind repeats, then keep the whole value
function splitContactInfo(contactInfo) {
  const whole = String(contactInfo || "").trim();
  if (!whole) return [];
  const toPart = (value) => ({ key: value.includes("@") ? "email" : "phone", value });
  const parts = whole
    .split(/\s+\/\s+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .map(toPart);
  const kinds = new Set(parts.map((x) => x.key));
  return parts.length > 1 && kinds.size === parts.length ? parts : [toPart(whole)];
}

// Groups the app creates for imports are not companies
function getGroupCompany(groupName) {
  const name = stripHashtags(groupName);
  return ["vCard Import", "CSV Import", "vCardインポート", "CSVインポート", "Pasted Contacts"].includes(name)
    ? ""
    : name;
}

const isAddressField = (field) => field.field_key.startsWith("addr_");

// Contacts can hold several addresses; group their parts by type and number
function getContactAddresses(fields) {
  const addresses = new Map();
  fields.filter(isAddressField).forEach((f) => {
    const type = f.field_type || "home";
    const order = f.sort_order ?? 0;
    const id = `${type}\0${order}`;
    if (!addresses.has(id)) addresses.set(id, { type, order, parts: {} });
    addresses.get(id).parts[f.field_key] = f;
  });
  return [...addresses.values()];
}

// The one address the details dialog shows: the first home address, else the first address
function getMainAddress(fields) {
  const addresses = getContactAddresses(fields);
  return (
    addresses.find((a) => a.type === "home") ||
    addresses[0] || { type: "home", order: 0, parts: {} }
  );
}

// Family and given name for exports: the name fields, else the display name split
function getExportName(fields, memo) {
  const get = (key) => stripHashtags(fields.find((f) => f.field_key === key)?.field_value);
  const family = get("family_name");
  const given = get("given_name");
  return family || given ? { family, given } : splitDisplayName(memo);
}

// Emails or phones for exports; the list value is used only when no field holds that kind
function getExportContacts(fields, key, contactInfo) {
  const found = fields.filter((f) => f.field_key === key && f.field_value);
  if (found.length) return found.map((f) => ({ value: f.field_value, type: f.field_type || "other" }));
  return splitContactInfo(contactInfo)
    .filter((part) => part.key === key)
    .map((part) => ({ value: part.value, type: key === "email" ? "work" : "mobile" }));
}

// vCard Parser: vCard text -> Record array
function splitVCardValue(value) {
  const parts = [];
  let cur = "";
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "\\" && i + 1 < value.length) {
      cur += ch + value[i + 1];
      i++;
    } else if (ch === ";") {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts.map((part) => unescapeVCardValue(part));
}

function parseVCardText(text) {
  const contacts = [];
  const cards = text
    .split(/BEGIN:VCARD/i)
    .filter((c) => c.trim() !== "")
    .map((c) => "BEGIN:VCARD" + c);
  for (const card of cards) {
    if (!card.match(/BEGIN:VCARD/i)) continue;
    const contact = { fields: [], displayName: "", org: "", tags: [] };

    // 💡 Fix: Prevent catastrophic backtracking by unfolding lines first, then purging with a simpler regex
    const unfolded = card.replace(/\r?\n[ \t]/g, "");
    const photoRemovedCard = unfolded.replace(/^PHOTO[^:\r\n]*:.*\r?\n?/gmi, "");
    const rawLines = photoRemovedCard.split(/\r?\n/);
    const lines = [];
    for (let i = 0; i < rawLines.length; i++) {
      let line = rawLines[i];
      // A Quoted-Printable value continues on the next line after a trailing "="
      if (/^[^:]*QUOTED-PRINTABLE/i.test(line)) {
        while (line.endsWith("=") && i + 1 < rawLines.length) {
          line = line.slice(0, -1) + rawLines[++i];
        }
      }
      lines.push(line);
    }
    for (const line of lines) {
      if (!line || line.match(/^(BEGIN|END|VERSION):/i)) continue;
      const colonIdx = line.indexOf(":");
      if (colonIdx < 0) continue;
      const left = line.substring(0, colonIdx);
      let value = line.substring(colonIdx + 1).trim();
      if (!value) continue;
      const parts = left.split(";");
      // Apple and Google prefix properties with a group name (item1.EMAIL)
      const propName = parts[0].replace(/^[A-Za-z0-9-]+\./, "").toUpperCase();
      const params = parts.slice(1).map((p) => p.toUpperCase());
      const typeParam = params.find((p) => p.startsWith("TYPE="));
      const typeVal = typeParam
        ? typeParam.replace("TYPE=", "").toLowerCase().split(",")[0]
        : "other";
      const isQp = params.some(
        (p) =>
          p === "ENCODING=QUOTED-PRINTABLE" ||
          p.includes("QUOTED-PRINTABLE"),
      );
      if (isQp) {
        const charset = params.find((p) => p.startsWith("CHARSET="));
        value = decodeQuotedPrintable(value, charset ? charset.slice(8).replace(/"/g, "") : "utf-8");
      }
      // N, ORG and ADR are split on unescaped semicolons before unescaping each part
      const rawValue = value;
      if (propName !== "NOTE") value = unescapeVCardValue(value);
      switch (propName) {
        case "FN":
          contact.displayName = value;
          break;
        case "N": {
          const np = splitVCardValue(rawValue);
          if (np[0])
            contact.fields.push({
              key: "family_name",
              value: stripHashtags(np[0]),
              type: "other",
            });
          if (np[1])
            contact.fields.push({
              key: "given_name",
              value: stripHashtags(np[1]),
              type: "other",
            });
          if (np[2])
            contact.fields.push({
              key: "middle_name",
              value: np[2],
              type: "other",
            });
          if (np[3])
            contact.fields.push({
              key: "name_prefix",
              value: np[3],
              type: "other",
            });
          if (np[4])
            contact.fields.push({
              key: "name_suffix",
              value: np[4],
              type: "other",
            });
          break;
        }
        case "NICKNAME":
          contact.fields.push({ key: "nickname", value, type: "other" });
          break;
        case "ORG": {
          const op = splitVCardValue(rawValue);
          contact.org = op[0] || "";
          if (op[0])
            contact.fields.push({
              key: "company",
              value: op[0],
              type: "other",
            });
          if (op[1])
            contact.fields.push({
              key: "department",
              value: op[1],
              type: "other",
            });
          break;
        }
        case "TITLE":
          contact.fields.push({ key: "job_title", value, type: "other" });
          break;
        case "TEL": {
          let pt = "other";
          const tl = params.join(",").toLowerCase();
          // FAX before WORK/HOME so TYPE=FAX,WORK is not misclassified as work voice
          if (tl.includes("fax"))
            pt = tl.includes("home") ? "fax_home" : "fax_work";
          else if (tl.includes("cell") || tl.includes("mobile")) pt = "mobile";
          else if (tl.includes("work")) pt = "work";
          else if (tl.includes("home")) pt = "home";
          contact.fields.push({ key: "phone", value: value.replace(/^tel:/i, ""), type: pt });
          break;
        }
        case "EMAIL": {
          let et = "other";
          const el = params.join(",").toLowerCase();
          if (el.includes("work")) et = "work";
          else if (el.includes("home")) et = "home";
          contact.fields.push({ key: "email", value, type: et });
          break;
        }
        case "ADR": {
          const ap = splitVCardValue(rawValue);
          // TYPE may list several values (pref,WORK) or be a bare vCard 2.1 parameter (WORK)
          const adrTypes = params
            .flatMap((p) => p.replace(/^TYPE=/, "").split(","))
            .map((t) => t.toLowerCase());
          const at = adrTypes.includes("work") ? "work" : "home";
          const addrParts = [
            // P.O. box and building have no field of their own
            ["addr_street", [ap[0], ap[2], ap[1]].filter(Boolean).join(" ")],
            ["addr_city", ap[3]],
            ["addr_region", ap[4]],
            ["addr_postal", ap[5]],
            ["addr_country", ap[6]],
          ].filter(([, v]) => v);
          if (addrParts.length) {
            // Number addresses per type so each part stays with its own address
            contact.addrCount = contact.addrCount || {};
            const sortOrder = contact.addrCount[at] || 0;
            contact.addrCount[at] = sortOrder + 1;
            for (const [key, v] of addrParts)
              contact.fields.push({ key, value: v, type: at, sortOrder });
          }
          break;
        }
        case "BDAY": {
          let bday = value;
          if (bday.length === 8 && /^\d{8}$/.test(bday)) {
            bday = `${bday.substring(0,4)}-${bday.substring(4,6)}-${bday.substring(6,8)}`;
          }
          // Apple writes a birthday without a year as 1604
          const omittedYear = params.find((p) => p.startsWith("X-APPLE-OMIT-YEAR="))?.slice(18);
          if (omittedYear && bday.startsWith(`${omittedYear}-`)) {
            bday = `--${bday.slice(omittedYear.length + 1)}`;
          }
          contact.fields.push({ key: "birthday", value: bday, type: "other" });
          break;
        }
        case "NOTE": {
          contact.fields.push({
            key: "note",
            value: unescapeVCardValue(value),
            type: "other",
          });
          break;
        }
        case "ANNIVERSARY":
        case "X-ANNIVERSARY":
          contact.fields.push({ key: "anniversary", value, type: "other" });
          break;
        case "CATEGORIES":
          contact.tags.push(
            ...rawValue
              .replace(/\\,/g, "\u0001")
              .split(",")
              .map((tag) => unescapeVCardValue(tag).replace(/^[#＃]|[\s　,、\u0001]+/g, ""))
              .filter(Boolean),
          );
          break;
        case "URL":
          contact.fields.push({ key: "url", value, type: typeVal });
          break;
        case "X-PHONETIC-LAST-NAME":
          contact.fields.push({
            key: "family_name_yomi",
            value,
            type: "other",
          });
          break;
        case "X-PHONETIC-FIRST-NAME":
          contact.fields.push({ key: "given_name_yomi", value, type: "other" });
          break;
        case "X-SOCIALPROFILE": {
          const st = params.join(",").toLowerCase();
          if (st.includes("twitter") || st.match(/(?:^|,)type=x(?:,|$)/i))
            contact.fields.push({ key: "social_x", value, type: "other" });
          else if (st.includes("facebook"))
            contact.fields.push({
              key: "social_facebook",
              value,
              type: "other",
            });
          else if (st.includes("instagram"))
            contact.fields.push({
              key: "social_instagram",
              value,
              type: "other",
            });
          else if (st.includes("line"))
            contact.fields.push({ key: "social_line", value, type: "other" });
          else contact.fields.push({ key: "url", value, type: "social" });
          break;
        }
      }
    }

    if (!contact.displayName) {
      const fName =
        contact.fields.find((f) => f.key === "family_name")?.value || "";
      const gName =
        contact.fields.find((f) => f.key === "given_name")?.value || "";
      contact.displayName = `${fName} ${gName}`.replace(/\s+/g, " ").trim();
    }

    if (contact.displayName || contact.fields.length > 0)
      contacts.push(contact);
  }
  return contacts;
}

// Show the first names, so garbled text is noticed before the import
function confirmVCardImport(contacts) {
  const names = contacts.slice(0, 3).map((c) => c.displayName || window._t("label.unnamed"));
  if (contacts.length > 3) names.push("…");
  return appConfirm(
    `${window._t("confirm.import_vcard_desc", contacts.length)}\n\n${names.join("\n")}`,
    window._t("confirm.import_vcard_title"),
  );
}

// Execute vCard import
async function importVCardFile(file) {
  if (!file) return;

  // Block files larger than 50MB to prevent out-of-memory (OOM) crashes
  if (file.size > 52428800) {
    await appAlert(window._t("error.file_too_large_50"), window._t("error.fatal_title"));
    return;
  }

  // File size safety measure (Changed to 20MB to avoid false positives with photo vCards)
  if (file.size > 20971520) {
    const isConfirmed = await appConfirm(window._t("error.file_too_large_20"), window._t("error.warning_title"));
    if (!isConfirmed) {
      return;
    }
  }
  if (!db) return;
  const buffer = await file.arrayBuffer();
  const contacts = parseVCardText(decodeVCardFile(buffer));
  if (contacts.length === 0) {
    showToast(window._t("error.vcard_parse"), "⚠️", "error");
    return;
  }
  const isConfirmed = await confirmVCardImport(contacts);
  if (!isConfirmed) return;

  executeVCardImport(contacts);
}

function executeVCardImport(contacts) {
  db.run("BEGIN TRANSACTION;");
  let checkStmt = null;
  let importedCount = 0;
  let skipCount = 0;
  try {
    checkStmt = db.prepare(
      "SELECT id FROM records WHERE memo = ? AND IFNULL(contact_info, '') = IFNULL(?, '')",
    );
    // Two people may share a name: without an email or phone, only the same details make a duplicate
    const signature = (values) => JSON.stringify([...new Set(values)].sort());
    const isDuplicate = (name, contactInfo, contact) => {
      const ids = [];
      try {
        checkStmt.bind([name, contactInfo]);
        while (checkStmt.step()) ids.push(checkStmt.get()[0]);
      } finally {
        checkStmt.reset();
      }
      if (contactInfo) return ids.length > 0;
      const incoming = signature(contact.fields.map((f) => `${f.key}:${String(f.value).trim()}`));
      return ids.some(
        (id) =>
          signature(getContactFields(id).map((f) => `${f.field_key}:${f.field_value}`)) === incoming,
      );
    };
    // Group by organization
    const orgMap = new Map();
    contacts.forEach((c) => {
      const org = c.org || window._t("label.vcard_import");
      // Comparison key: Absorb fluctuations by removing all spaces, NFKC normalizing, and lowercasing
      const orgKey = org
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[\s　]+/g, "");
      if (!orgMap.has(orgKey)) {
        orgMap.set(orgKey, { displayName: org, members: [] });
      }
      orgMap.get(orgKey).members.push(c);
    });

    for (const [, data] of orgMap) {
      const orgName = data.displayName;
      const members = data.members;
      // Create the parent block lazily so that no empty block remains when all members are duplicates
      let parentId = null;

      for (const contact of members) {
        const name = contact.displayName || "";
        const phoneField = contact.fields.find((f) => f.key === "phone");
        const emailField = contact.fields.find((f) => f.key === "email");
        const titleField = contact.fields.find((f) => f.key === "job_title");
        const contactInfo = emailField?.value || phoneField?.value || null;
        const role = titleField?.value || null;

        // Duplicate check
        if (isDuplicate(name, contactInfo, contact)) {
          skipCount++;
          continue;
        }

        if (!parentId) {
          db.run("INSERT INTO records (memo, contact_info) VALUES (?, ?)", [
            orgName,
            null,
          ]);
          const pRes = db.exec("SELECT last_insert_rowid()");
          parentId = pRes[0]?.values?.[0]?.[0];
          if (!parentId) throw new Error("Failed to get parent ID");
        }

        db.run(
          "INSERT INTO records (parent_id, memo, contact_info, role, tags) VALUES (?, ?, ?, ?, ?)",
          [parentId, name, contactInfo, role, [...new Set(contact.tags)].join(", ") || null],
        );
        const cRes = db.exec("SELECT last_insert_rowid()");
        const childId = cRes[0]?.values?.[0]?.[0];
        if (!childId) throw new Error("子IDの取得に失敗しました");
        importedCount++;

        // Save all fields to contact_fields
        const counters = {};
        for (const f of contact.fields) {
          const counterKey = f.key;
          counters[counterKey] = counters[counterKey] || 0;
          setContactField(
            childId,
            f.key,
            f.value,
            f.type,
            f.sortOrder ?? counters[counterKey],
          );
          counters[counterKey]++;
        }
      }
      if (parentId) collapsedBlocks.add(parentId);
    }
    db.run("COMMIT;");
    // Nothing was added when every contact was a duplicate, so keep the clean state
    if (importedCount > 0) {
      setDirty(true);
      currentActiveTag = null;
    }
    showToast(
      window._t("toast.import", importedCount) +
        (skipCount > 0 ? window._t("toast.skipped_dup", skipCount) : ""),
      '<span class="text-emerald-400">✨</span>',
    );
  } catch (err) {
    db.run("ROLLBACK;");
    showToast(window._t("error.vcard_import"), "⚠️", "error");
    console.error(err);
  } finally {
    if (checkStmt) checkStmt.free();
  }
  renderData();
}

// 1. Initialization of WebAssembly SQLite engine
async function initSQLite() {
  try {
    if (typeof initSqlJs === "undefined") {
      throw new Error(
        window._t("error.sqljs_missing"),
      );
    }

    // Fetch WASM manually as ArrayBuffer to bypass incorrect MIME type warnings (e.g. from local servers)
    const wasmResponse = await fetch("./assets/sql-wasm.wasm");
    const wasmBinary = await wasmResponse.arrayBuffer();
    SQL = await initSqlJs({ wasmBinary });

    let initialData = null;
    const draft = await loadDraft();
    if (draft) {
      const isConfirmed = await appConfirm(window._t("confirm.restore_draft_desc"), window._t("confirm.restore_draft_title"));
      if (isConfirmed) {
        initialData = draft;
        let Uints = draft;
        const magic = Uints.slice(0, 8);
        const magicStr = new TextDecoder().decode(magic);
        const isEncrypted = magicStr === "GRINDENC" || magicStr === "GRINDEN2";

        if (isEncrypted) {
          let password = document.getElementById("file-password").value;
          let success = false;
          let attempt = 0;
          const encryptedOriginal = Uints; // Backup original
          while (!success) {
            try {
              Uints = await decryptData(encryptedOriginal, password);
              success = true;
              if (password) {
                password = normalizePassword(password);
                document.getElementById("file-password").value = password;
                lastSavedPasswordHash = await sha256(password);
              }
            } catch (err) {
              const msg =
                attempt > 0
                  ? window._t("prompt.pw_wrong")
                  : window._t("prompt.pw_backup");
              password = await appPrompt(msg, "", { type: "password" });
              if (password === null) {
                await appAlert(window._t("alert.cancel_startup_desc"), window._t("alert.cancel_startup_title"));
                document.getElementById("app-ui")?.classList.add("hidden");
                const errorScreen =
                  document.getElementById("fatal-error-screen");
                if (errorScreen) {
                  errorScreen.querySelector("h2").textContent = window._t("error.security_stop_title");
                  errorScreen.querySelector("p").innerHTML = window._t("error.security_stop_desc");
                  errorScreen.classList.remove("hidden");
                  errorScreen.classList.add("flex");
                }
                const cancelErr = new Error("User canceled decryption");
                cancelErr.userCanceled = true;
                throw cancelErr;
              }
              attempt++;
            }
          }
        }
        initialData = Uints;
      } else if (!hasAlerted) {
        if (await appConfirm(window._t("confirm.discard_draft_desc"), window._t("confirm.discard_draft_title"))) {
          await clearDraft();
        } else if (!hasAlerted) {
          keepStoredDraft = true;
          await appAlert(window._t("alert.draft_kept"));
        }
      }
    }

    if (initialData) {
      try {
        db = new SQL.Database(initialData);
        migrateDatabase();
        setDirty(true);

        showToast(
          window._t("toast.restored"),
          '<span class="text-amber-400">↺</span>',
        );
      } catch (dbError) {
        console.error("Failed to restore the draft.", dbError);
        await appAlert(window._t("error.draft_corrupted"), window._t("error.fatal_title"));
        keepStoredDraft = true; // Never delete a backup that could not be read
        db = new SQL.Database();
        db.run(`
          CREATE TABLE IF NOT EXISTS records (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            parent_id INTEGER,
            memo TEXT,
            contact_info TEXT,
            role TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            sort_order INTEGER DEFAULT 0,
            tags TEXT
          );
        `);
        migrateDatabase();
      }
    } else {
      db = new SQL.Database();
      db.run(`
        CREATE TABLE IF NOT EXISTS records (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          parent_id INTEGER,
          memo TEXT,
          contact_info TEXT,
          role TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          sort_order INTEGER DEFAULT 0,
          tags TEXT
        );
      `);
      migrateDatabase();
      showToast(window._t("toast.sqlite_ready"), '<span class="text-emerald-400">●</span>');
    }

    // Hide SQLite engine loading indicator
    hideStatus();

    // Read settings in DB and reflect in UI
    loadSettingsFromDb();

    document.getElementById("app-ui").classList.remove("hidden");

    renderData();

    // Processing when file is double-clicked from OS as a PWA
    handleLaunchFiles();
  } catch (err) {
    // Security stop screen is already shown; do not overwrite it with the generic fatal message
    if (err && err.userCanceled) {
      const statusEl = document.getElementById("status");
      if (statusEl) statusEl.style.display = "none";
      hideStatus();
      return;
    }
    showToast(window._t("error.sqlite_fail"), "<span>⚠️</span>", "error");
    console.error(err);
    const statusEl = document.getElementById("status");
    if (statusEl) statusEl.style.display = "none";
    const errorScreen = document.getElementById("fatal-error-screen");
    if (errorScreen) {
      const errorMsgEl = errorScreen.querySelector("p");
      if (errorMsgEl)
        errorMsgEl.innerHTML = window._t("error.sqlite_fatal");
      errorScreen.classList.remove("hidden");
      errorScreen.classList.add("flex");
    }
    // Hide loading indicator even on error
    hideStatus();
  }
}

// Processing when a .people file is double-clicked on the OS (File Handling API)
function handleLaunchFiles() {
  if ("launchQueue" in window) {
    window.launchQueue.setConsumer(async (launchParams) => {
      if (!launchParams.files || launchParams.files.length === 0) return;

      if (isDirty) {
        const isConfirmed = await appConfirm(window._t("confirm.discard_changes"), window._t("confirm.title"));
        if (!isConfirmed) {
          return;
        }
      }

      const handle = launchParams.files[0];
      const lowerName = handle.name.toLowerCase();
      if (lowerName.endsWith(".vcf")) {
        const file = await handle.getFile();
        await importVCardFile(file);
      } else if (lowerName.endsWith(".csv")) {
        const file = await handle.getFile();
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(file);
        const csvInput = document.getElementById("csv-input");
        if (csvInput) {
          csvInput.files = dataTransfer.files;
          csvInput.dispatchEvent(new Event("change", { bubbles: true }));
        }
      } else {
        await processFileHandle(handle);
      }
    });
  }
}

// Function to hide status display after a few seconds
function hideStatus() {
  if (statusTimeoutId) clearTimeout(statusTimeoutId);

  statusTimeoutId = setTimeout(() => {
    const statusEl = document.getElementById("status");
    if (statusEl) {
      statusEl.classList.remove("opacity-100", "translate-y-0");
      statusEl.classList.add("opacity-0", "-translate-y-4");
      statusEl.style.pointerEvents = "none";
    }
  }, 3000);
}

// Toast: one dark pill at the top center; a new toast replaces the old one
let toastTimeoutId = null;
function showToast(message, iconHtml = "✅", type = "normal") {
  let toast = document.getElementById("app-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "app-toast";
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");
    document.body.appendChild(toast);
  }
  if (toastTimeoutId) clearTimeout(toastTimeoutId);

  const tint =
    type === "error"
      ? "text-red-400"
      : type === "warning"
        ? "text-amber-400"
        : "";
  toast.innerHTML = `<span class="${tint}">${iconHtml}</span> <span class="break-all line-clamp-2">${message}</span>`;
  toast.className =
    "fixed inset-x-0 top-4 sm:top-8 z-[9999] mx-auto flex w-max max-w-[90vw] items-center gap-2 rounded-full border border-slate-800/50 bg-slate-900 px-5 py-2.5 text-xs font-medium text-white shadow-xl pointer-events-none animate-toast-in";

  toastTimeoutId = setTimeout(() => {
    toast.classList.replace("animate-toast-in", "animate-toast-out");
    toastTimeoutId = setTimeout(() => toast.remove(), 300);
  }, 3000);
}

// 2. Add block or item
function addBlock() {
  const memoInput = document.getElementById("new-block-memo");
  const trimmedMemo = memoInput.value.trim();
  if (!trimmedMemo) return;

  let defaultTag = null;
  if (currentActiveTag) {
    defaultTag = currentActiveTag.replace(/^[#＃]/, ""); // Save after removing #
  }

  const localTime = getLocalTimeFormatted();

  db.run("BEGIN TRANSACTION;");
  try {
    db.run(
      "INSERT INTO records (memo, contact_info, tags, created_at) VALUES (?, ?, ?, ?)",
      [trimmedMemo, null, defaultTag, localTime],
    );
    const res = db.exec("SELECT last_insert_rowid()");
    const newId = res[0]?.values?.[0]?.[0];

    if (!newId) throw new Error("IDの取得に失敗しました");

    db.run("COMMIT;");
    memoInput.value = "";
    setDirty(true);
    renderData(newId);
  } catch (e) {
    db.run("ROLLBACK;");
    console.error(e);
  }
}

function addItem(parentId, memo, contactInfo, dateStr, roleStr) {
  const safeMemo = (memo || "").trim();
  if (!safeMemo && !contactInfo) return;

  if (dateStr) {
    const today = new Date();
    const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    if (dateStr > todayStr) {
      showToast(
        window._t("toast.future_date"),
        '<span class="text-amber-400">⚠️</span>',
        "warning",
      );
    }
  }

  let defaultTag = null;
  if (currentActiveTag) {
    defaultTag = currentActiveTag.replace(/^[#＃]/, "");
  }

  insertRecord(parentId, safeMemo, contactInfo, dateStr, roleStr, defaultTag);

  renderData(parentId);
}

function insertRecord(
  parentId,
  memo,
  contactInfo,
  dateStr = null,
  roleStr = null,
  tags = null,
) {
  let nextSortOrder = 0;
  if (parentId) {
    let orderStmt;
    try {
      orderStmt = db.prepare("SELECT IFNULL(MAX(sort_order), -1) + 1 FROM records WHERE parent_id = ?");
      orderStmt.bind([parentId]);
      if (orderStmt.step()) nextSortOrder = orderStmt.get()[0];
    } catch (e) {
    } finally {
      if (orderStmt) orderStmt.free();
    }
  }

  const createdAt = dateStr ? (dateStr + " 00:00:00") : getLocalTimeFormatted();
  const query =
    "INSERT INTO records (parent_id, memo, contact_info, role, tags, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)";
  const params = [parentId, memo, contactInfo, roleStr, tags, nextSortOrder, createdAt];

  let stmt;
  try {
    stmt = db.prepare(query);
    stmt.run(params);
  } finally {
    if (stmt) stmt.free();
  }
  setDirty(true);
}

// [Feature 1] Extract past memo history and register it to Datalist
function renderMemoSuggestions() {
  if (!db) return;
  const datalist = document.getElementById("memo-suggestions");
  if (!datalist) return;

  try {
    // Get deduplicated past memos that are not parent blocks (parent_id IS NOT NULL) in recently used order
    // Adopt safe writing style in SQLite (GROUP BY + MAX)
    const res = db.exec(
      "SELECT memo FROM records WHERE parent_id IS NOT NULL AND memo != '' GROUP BY memo ORDER BY MAX(id) DESC LIMIT 100",
    );
    datalist.innerHTML = "";
    if (res.length > 0) {
      res[0].values.forEach(([memo]) => {
        const option = document.createElement("option");
        option.value = memo;
        datalist.appendChild(option);
      });
    }
  } catch (e) {
    console.error("Failed to render memo suggestions:", e);
  }
}

// [Feature 2] Automatically infer and fill past subjects based on entered memo
function autoSuggestRole(memoInput) {
  if (!db) return;
  const memo = memoInput.value.trim();
  if (!memo) return;

  const form = memoInput.closest("form");
  const roleInput = form.querySelector(".item-role");

  // Respect and do not overwrite if the user has already manually entered a role
  if (roleInput.value.trim() !== "") return;

  let stmt;
  try {
    // Search for only 1 latest 'role' used with the 'same memo' from past details
    stmt = db.prepare(
      "SELECT role FROM records WHERE parent_id IS NOT NULL AND memo = ? AND role IS NOT NULL AND role != '' ORDER BY id DESC LIMIT 1",
    );
    stmt.bind([memo]);

    if (stmt.step()) {
      const role = stmt.get()[0];
      if (role) {
        roleInput.value = role; // Auto-fill role

        // Reflect immediately in DB and set unsaved (isDirty) flag
        const itemId = roleInput.getAttribute("data-id");
        if (itemId) {
          updateRecord(itemId, 'role', role, roleInput);
        }

        // (Bonus) Micro-interaction: briefly change color so user notices auto-fill
        roleInput.classList.add(
          "!bg-primary-100",
          "!text-primary-hover",
          "transition-colors",
        );
        setTimeout(
          () =>
            roleInput.classList.remove(
              "!bg-primary-100", "!text-primary-hover",
            ),
          1000,
        );
      }
    }
  } catch (e) {
    console.error("Auto suggest role failed:", e);
  } finally {
    if (stmt) stmt.free();
  }
}

// --- In-Place Edit Feature ---
// Callers pass textContent: innerText is empty while content-visibility skips an off-screen block
function updateRecord(id, field, newValue, element) {
  if (!db || isSwitchingFile) return;

  // SQL Injection prevention using whitelist
  const allowedFields = ["contact_info", "memo", "role", "created_at", "tags"];
  if (!allowedFields.includes(field)) {
    console.error("Invalid field name");
    return;
  }
  // Additional multi-layered defense against SQL injection
  if (!/^[a-z_]+$/.test(field)) {
    console.error("Illegal field format");
    return;
  }

  // ★ Safely stringify (with null/undefined fallback) before sanitizing
  let val = String(newValue ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  if (field === "contact_info" && val === "") {
    val = null;
  }

  if (field === "memo") {
    // 💡 Removed: Destroying underlying structured name data (N) by editing the display name (FN) on the list
    // Remove clearing logic to protect data, as it causes destructive data loss.
  }

  // Check for changes (do nothing if content hasn't changed)
  let oldValForEAV = null;
  let checkStmt;
  try {
    checkStmt = db.prepare(`SELECT ${field} FROM records WHERE id = ?`);
    checkStmt.bind([id]);
    if (checkStmt.step()) {
      const currentVal = checkStmt.get()[0];
      if (currentVal == val) {
        // Use == to allow type differences (like "100" and 100)
        return; // No changes
      }
      oldValForEAV = currentVal; // 💡 Safely backup the value before modification
    }
  } finally {
    if (checkStmt) checkStmt.free();
  }

  // The record and its contact fields change together or not at all
  db.run("BEGIN TRANSACTION;");
  try {
    let stmt;
    try {
      stmt = db.prepare(`UPDATE records SET ${field} = ? WHERE id = ?`);
      stmt.run([val, id]);
    } finally {
      if (stmt) stmt.free();
    }

    // Complete synchronization with EAV table (contact_fields)
    if (field === "role") {
      // Later titles are not shown in the list; keep them
      const title = getContactFields(id).find((x) => x.field_key === "job_title");
      replaceContactField(id, title, "job_title", val);
    } else if (field === "contact_info") {
      // The list may show only one of several contacts, so change only what it showed
      const newParts = splitContactInfo(val);
      for (const old of splitContactInfo(oldValForEAV)) {
        const shown = getContactFields(id).find(
          (x) => x.field_key === old.key && String(x.field_value).trim() === old.value,
        );
        if (!shown) continue;
        const index = newParts.findIndex((x) => x.key === old.key);
        replaceContactField(id, shown, old.key, index === -1 ? "" : newParts.splice(index, 1)[0].value);
      }
      for (const part of newParts) {
        const same = getContactFields(id).filter((x) => x.field_key === part.key);
        if (same.some((x) => String(x.field_value).trim() === part.value)) continue;
        // Put it first, so it stays the main contact
        const order = same.length ? Math.min(...same.map((x) => x.sort_order ?? 0)) - 1 : 0;
        setContactField(id, part.key, part.value, part.key === "email" ? "work" : "mobile", order);
      }
    }
    db.run("COMMIT;");
  } catch (e) {
    db.run("ROLLBACK;");
    console.error("Failed to update record:", e);
    showToast(window._t("error.record_save_fail"), "⚠️", "error");
    renderData();
    return;
  }

  // ★ Automatic cleanup of ghost rows (details where name, contact, and role are all empty)
  let checkGhostStmt;
  try {
    checkGhostStmt = db.prepare(
      "SELECT parent_id, memo, contact_info, role FROM records WHERE id = ?",
    );
    checkGhostStmt.bind([id]);
    if (checkGhostStmt.step()) {
      const [pId, m, cInfo, r] = checkGhostStmt.get();
      if (
        pId !== null &&
        (!m || m.trim() === "") &&
        (!cInfo || cInfo.trim() === "") &&
        (!r || r.trim() === "")
      ) {
        // 💡 Fix: Check if detail data (address, memo, etc.) exists behind the scenes and skip deletion if it does
        let hasDetails = false;
        let detailStmt;
        try {
          detailStmt = db.prepare("SELECT 1 FROM contact_fields WHERE record_id = ? LIMIT 1");
          detailStmt.bind([id]);
          if (detailStmt.step()) hasDetails = true;
        } catch (e) {
        } finally {
          if (detailStmt) detailStmt.free();
        }

        if (!hasDetails) {
          // Safely complete the current blur event or focus move by delegating asynchronously, then restore focus
          const editedDb = db;
          setTimeout(async () => {
            if (db !== editedDb) return; // Another file was opened; its row has the same id
            const parentIdForFocus = pId;
            await deleteRecord(id, true);

            // Move focus to the new entry field of the block instead of the deleted row
            requestAnimationFrame(() => {
              const newFocusTarget = document.querySelector(`#block-form-${parentIdForFocus} .item-memo`);
              if (newFocusTarget) {
                newFocusTarget.focus();
              }
            });
          }, 10);
          return;
        }
      }
    }
  } catch (e) {
  } finally {
    if (checkGhostStmt) checkGhostStmt.free();
  }

  setDirty(true);

  // Magic to track and restore focus movement by Tab key etc.
  const activeEl = document.activeElement;
  let focusSelector = null;

  if (activeEl) {
    if (
      typeof activeEl.hasAttribute === "function" &&
      activeEl.hasAttribute("data-field") &&
      activeEl.hasAttribute("data-id")
    ) {
      const field = activeEl.getAttribute("data-field");
      const focusId = activeEl.getAttribute("data-id");
      focusSelector = `[data-id="${focusId}"][data-field="${field}"]`;
    } else if (activeEl.classList.contains("item-memo")) {
      const form = activeEl.closest("form");
      if (form) focusSelector = `#${form.id} .item-memo`;
    } else if (activeEl.classList.contains("item-contact")) {
      const form = activeEl.closest("form");
      if (form) focusSelector = `#${form.id} .item-contact`;
    } else if (
      activeEl.hasAttribute("data-field") &&
      activeEl.getAttribute("data-field") === "role"
    ) {
      const focusId = activeEl.getAttribute("data-id");
      focusSelector = `input[data-id="${focusId}"][data-field="role"]`;
    } else if (
      activeEl.hasAttribute("data-field") &&
      activeEl.getAttribute("data-field") === "tags"
    ) {
      const focusId = activeEl.getAttribute("data-id");
      focusSelector = `input[data-id="${focusId}"][data-field="tags"]`;
    } else if (activeEl.classList.contains("item-role")) {
      const form = activeEl.closest("form");
      if (form) focusSelector = `#${form.id} .item-role`;
    }
  }

  // ★ Recalculate and redraw only when contact or date changes
  if (field === "contact_info" || field === "memo" || field === "role") {
    if (element && element.textContent !== val) {
      element.innerText = val !== null ? val : "";
    }
  } else if (field === "tags" || (field === "memo" && /[#＃]/.test(val))) {
    // Redraw to immediately reflect UI when tags change
    // Delay redraw to not obstruct click events of other buttons
    setTimeout(() => {
      // Skip redrawing if focus has moved to another input field so as not to interrupt typing
      const activeEl = document.activeElement;
      const isTypingElsewhere =
        activeEl &&
        (activeEl.tagName === "INPUT" ||
          activeEl.hasAttribute("contenteditable"));

      // ★ Redraw immediately only when not typing (Prevent DOM rebuild during typing to avoid conflicts)
      if (!isTypingElsewhere) {
        renderData();
        if (focusSelector) {
          requestAnimationFrame(() => {
            try {
              const target = document.querySelector(focusSelector);
              if (target) {
                target.focus();
                if (
                  typeof target.setSelectionRange === "function" &&
                  target.value !== undefined
                ) {
                  const len = target.value.length;
                  target.setSelectionRange(len, len);
                } else if (target.hasAttribute("contenteditable")) {
                  const range = document.createRange();
                  const sel = window.getSelection();
                  range.selectNodeContents(target);
                  range.collapse(false);
                  sel.removeAllRanges();
                  sel.addRange(range);
                }
              }
            } catch (e) {}
          });
        }
      } else {
        updateTagUIOnly();
      }
    }, 100);
  } else {
    // Since memo or role changes already rewrite the text on screen (innerText / value),
    // Saving to DB (UPDATE) and setDirty(true) is sufficient. Skip DOM rebuild to avoid interrupting ultra-fast typing.
    if (field === "memo" && element && element.tagName === "H2") {
      const tocItem = document.querySelector(`.toc-item[href="#block-${id}"]`);
      if (tocItem) {
        // 💡 Fix: Eliminate hardcoding and use i18n translation system
        tocItem.textContent = val || window._t("label.unnamed");
        tocItem.title = val || window._t("label.unnamed");
      }
    }
  }

  // ★ If DOM text becomes completely empty, clear garbage tags to let empty pseudo-class work
  if ((field === "memo" || field === "contact_info") && element) {
    if (val === "" || val === null) {
      element.innerHTML = "";
    }
  }
}

// --- Recalculate and update only tag UI (to prevent typing interference) ---
function updateTagUIOnly() {
  if (!db) return;
  const res = db.exec("SELECT id, parent_id, memo, tags FROM records ORDER BY sort_order ASC, id ASC");
  let records = [];
  if (res.length > 0 && res[0].values) {
    records = res[0].values.map(([id, parent_id, memo, tags]) => ({
      id, parent_id, memo, tags, children: []
    }));
  }
  const recordMap = records.reduce((acc, r) => { acc[r.id] = r; return acc; }, {});
  const tree = [];
  records.forEach((record) => {
    if (record.parent_id && recordMap[record.parent_id]) recordMap[record.parent_id].children.push(record);
    else tree.push(record);
  });

  let tagTotals = Object.create(null);
  tree.forEach((block) => {
    const blockTags = extractRecordTags(block.memo, block.tags).map(t => "#" + t);

    if (block.children.length === 0) {
      blockTags.forEach((tag) => {
        if (!tagTotals[tag]) tagTotals[tag] = { count: 0, items: [] };
      });
    } else {
      block.children.forEach((item) => {
        const itemTags = extractRecordTags(item.memo, item.tags).map(t => "#" + t);
        const allTags = [...new Set([...blockTags, ...itemTags])];

        allTags.forEach((tag) => {
          if (!tagTotals[tag]) tagTotals[tag] = { count: 0, items: [] };
          tagTotals[tag].count += 1;
        });
      });
    }
  });

  updateCategoryFiltersUI(tagTotals);

  const tagDatalist = document.getElementById("tag-suggestions");
  if (tagDatalist) {
    tagDatalist.innerHTML = "";
    topTags(tagTotals).forEach(([tag]) => {
      const option = document.createElement("option");
      option.value = tag.replace(/^[#＃]/, "");
      tagDatalist.appendChild(option);
    });
  }
}

// Hacker-like count-up effect
function animateTotal(newTotal) {
  const el = document.getElementById("grand-total-num");
  if (!el) return;

  const start = currentDisplayedTotal;
  
  // Skip unnecessary animation loop if there are no changes
  if (start === newTotal) {
    el.textContent = newTotal.toLocaleString("ja-JP");
    return;
  }

  // Cancel any already running animations (Prevent rendering rampage / CPU spike)
  if (totalAnimationId !== null) {
    cancelAnimationFrame(totalAnimationId);
  }

  const duration = 500;
  const startTime = performance.now();

  function update(currentTime) {
    const progress = Math.min((currentTime - startTime) / duration, 1);
    const ease = 1 - Math.pow(1 - progress, 3); // easeOutCubic
    const current = Math.floor(start + (newTotal - start) * ease);
    el.textContent = current.toLocaleString("ja-JP");
    currentDisplayedTotal = current;
    if (progress < 1) {
      totalAnimationId = requestAnimationFrame(update);
    } else {
      el.textContent = newTotal.toLocaleString("ja-JP");
      currentDisplayedTotal = newTotal;
      totalAnimationId = null; // Reset on completion
    }
  }
  totalAnimationId = requestAnimationFrame(update);
}

// Toggle block collapse (Accordion)
function toggleBlock(id) {
  if (collapsedBlocks.has(id)) {
    collapsedBlocks.delete(id);
  } else {
    collapsedBlocks.add(id);
  }
  const bodyEl = document.getElementById(`block-body-${id}`);
  const iconEl = document.getElementById(`block-icon-${id}`);
  if (bodyEl && iconEl) {
    if (collapsedBlocks.has(id)) {
      bodyEl.style.maxHeight = bodyEl.scrollHeight + "px";
      bodyEl.offsetHeight; // Force reflow to enable transitions
      bodyEl.style.maxHeight = "0px";
      bodyEl.style.opacity = "0";
      iconEl.style.transform = "rotate(-90deg)";
    } else {
      bodyEl.style.maxHeight = bodyEl.scrollHeight + 500 + "px";
      bodyEl.style.opacity = "1";
      iconEl.style.transform = "rotate(0deg)";
      setTimeout(() => {
        if (!collapsedBlocks.has(id)) {
          bodyEl.style.maxHeight = "99999px";
        }
      }, 300);
    }
  }
}

// --- Expand All / Collapse All ---
function toggleAllBlocks(collapse) {
  if (!db) return;

  if (collapse) {
    // Get all parent block IDs from DB and reliably collapse them all
    let stmt;
    try {
      stmt = db.prepare("SELECT id FROM records WHERE parent_id IS NULL");
      while (stmt.step()) {
        collapsedBlocks.add(stmt.get()[0]);
      }
    } finally {
      if (stmt) stmt.free();
    }
  } else {
    // Empty the set and expand all
    collapsedBlocks.clear();
  }

  // ✅ Use View Transition API to toggle smoothly and simultaneously
  if (document.startViewTransition) {
    document.startViewTransition(() => renderData());
  } else {
    renderData();
  }
}

// --- Category (Tag) Filter Control ---
function setCategoryFilter(tag) {
  currentActiveTag = tag;

  // Return scroll position to top when filter is applied to prevent getting lost
  window.scrollTo({ top: 0, behavior: "instant" });

  if (document.startViewTransition) {
    document.startViewTransition(() => renderData());
  } else {
    renderData();
  }
}

// Largest tags first, capped so thousands of tags never stall the page; the active tag always stays
const TAG_LIMIT = 100;
function topTags(tagTotals, activeTag = null) {
  const sorted = Object.entries(tagTotals).sort((a, b) => b[1].count - a[1].count);
  const top = sorted.slice(0, TAG_LIMIT);
  const active = sorted.slice(TAG_LIMIT).find(([tag]) => tag === activeTag);
  return active ? [...top, active] : top;
}

function updateCategoryFiltersUI(tagTotals) {
  const container = document.getElementById("category-filters");
  if (!container) return;

  // Remember scroll position
  const currentScrollLeft = container.scrollLeft;

  container.innerHTML = ""; // Clear existing content

  // Generate 'Show All' button
  const allBtn = document.createElement("button");
  allBtn.id = "filter-btn-all";
  allBtn.textContent = window._t("filter.all");
  allBtn.className =
    currentActiveTag === null
      ? "snap-start px-4 py-1.5 rounded-full text-xs font-bold transition-colors shadow-sm shrink-0 bg-slate-800 text-white border border-slate-800"
      : "snap-start px-4 py-1.5 rounded-full text-xs font-bold transition-colors shadow-sm shrink-0 bg-slate-100 text-slate-600 border border-slate-200 hover:bg-slate-200";
  allBtn.onclick = () => setCategoryFilter(null);
  container.appendChild(allBtn);

  // Sort tags by number of people and generate pills (buttons)
  topTags(tagTotals, currentActiveTag)
    .forEach(([tag, data]) => {
      const isSelected = currentActiveTag === tag;
      const btn = document.createElement("button");
      btn.className = `snap-start px-3 py-1.5 rounded-full text-xs font-bold transition-all shrink-0 flex items-center gap-1.5 ${isSelected ? "bg-primary text-white border border-primary shadow-md scale-105" : "bg-white text-slate-600 border border-slate-200 hover:bg-slate-50"}`;

      btn.innerHTML = `<span class="truncate max-w-[120px] sm:max-w-[200px]">${escapeHtml(tag)}</span> <span class="${isSelected ? "text-white/80" : "text-slate-400"} font-normal text-[10px] ml-1">${data.count}</span>`;
      btn.onclick = () => setCategoryFilter(tag);
      container.appendChild(btn);
    });

  // Restore scroll position right after rendering
  requestAnimationFrame(() => {
    container.scrollLeft = currentScrollLeft;
  });
}

// 3. Render block structure
function renderData(focusBlockId = null) {
  if (!db) return;
  const container = document.getElementById("blocks-container");

  const res = db.exec(
    "SELECT id, parent_id, memo, contact_info, created_at, role, tags FROM records ORDER BY sort_order ASC, id ASC",
  );

  // Array to store records (continue processing to render empty state if empty)
  let records = [];
  if (res.length > 0 && res[0].values) {
    records = res[0].values.map(
      ([id, parent_id, memo, contactInfo, created_at, role, tags]) => {
        const text = (v) => (v === null || v === undefined ? null : String(v));
        return {
          id: Number(id),
          parent_id: parent_id === null ? null : Number(parent_id),
          memo: text(memo),
          contact_info: text(contactInfo),
          created_at: text(created_at),
          role: text(role),
          tags: text(tags),
          children: [],
        };
      },
    );
  }

  const recordMap = records.reduce((acc, record) => {
    acc[record.id] = record;
    return acc;
  }, {});

  const tree = [];
  records.forEach((record) => {
    if (record.parent_id && recordMap[record.parent_id]) {
      recordMap[record.parent_id].children.push(record);
    } else {
      tree.push(record);
    }
  });

  // For tag aggregation (Extract from all data beforehand)
  let tagTotals = Object.create(null);
  tree.forEach((block) => {
    const blockTags = extractRecordTags(block.memo, block.tags).map(t => "#" + t);

    if (block.children.length === 0) {
      blockTags.forEach((tag) => {
        if (!tagTotals[tag]) tagTotals[tag] = { count: 0, items: [] };
      });
    } else {
      block.children.forEach((item) => {
        const itemTags = extractRecordTags(item.memo, item.tags).map(t => "#" + t);
        const allTags = [...new Set([...blockTags, ...itemTags])];

        allTags.forEach((tag) => {
          if (!tagTotals[tag]) tagTotals[tag] = { count: 0, items: [] };
          tagTotals[tag].count += 1;
          tagTotals[tag].items.push({
            id: item.id,
            date: item.created_at,
            memo: item.memo,
            name: item.memo,
            org: block.memo,
            role: item.role,
            contact_info: item.contact_info,
            item_tags: item.tags,
            org_tags: block.tags,
          });
        });
      });
    }
  });

  // Update category tab UI at the top of the screen
  updateCategoryFiltersUI(tagTotals);

  const tagDatalist = document.getElementById("tag-suggestions");
  if (tagDatalist) {
    tagDatalist.innerHTML = "";
    topTags(tagTotals).forEach(([tag]) => {
      const option = document.createElement("option");
      option.value = tag.replace(/^[#＃]/, ""); // Suggest without # during input
      tagDatalist.appendChild(option);
    });
  }

  // Apply filtering by category (tag)
  const filteredTree = [];
  tree.forEach((block) => {
    if (!currentActiveTag) {
      filteredTree.push(block);
    } else {
      const activeTagRaw = currentActiveTag.replace(/^[#＃]/, "");

      // Does the parent block itself contain tags
      const blockAllTags = extractRecordTags(block.memo, block.tags);
      const blockHasTag = blockAllTags.includes(activeTagRaw);

      if (blockHasTag) {
        // Show all child elements if parent has a tag
        filteredTree.push(block);
      } else {
        // If there is someone with a tag among child elements, keep only that person
        const filteredChildren = block.children.filter((item) => {
          const itemAllTags = extractRecordTags(item.memo, item.tags);
          return itemAllTags.includes(activeTagRaw);
        });
        if (filteredChildren.length > 0) {
          filteredTree.push({ ...block, children: filteredChildren });
        }
      }
    }
  });

  // Sort parent blocks in descending ID order so 'newest is on top'
  filteredTree.sort((a, b) => b.id - a.id);

  // Update display of total headcount label
  const totalLabelEl = document.getElementById("grand-total-label");
  if (totalLabelEl) {
    totalLabelEl.textContent = currentActiveTag
      ? window._t("label.filtered_by", currentActiveTag)
      : window._t("label.total_contacts");
  }

  // Build left side TOC (Table of Contents)
  const tocContainer = document.getElementById("toc-container");
  const tocList = document.getElementById("toc-list");
  if (tocContainer && tocList) {
    const prevScrollTop = tocContainer.scrollTop; // Remember scroll position
    tocList.innerHTML = "";

    filteredTree.forEach((block) => {
      const a = document.createElement("a");
      a.href = `#block-${block.id}`;
      a.className =
        "toc-item block px-2 py-1 hover:text-slate-900 hover:bg-slate-100 rounded truncate transition-colors text-slate-500 cursor-pointer text-sm font-medium";
      a.textContent = block.memo || window._t("label.unnamed");
      a.title = block.memo || window._t("label.unnamed");
      a.onclick = (e) => {
        e.preventDefault();

        // ★ Collapse all blocks except the clicked one (Exclusive control for a filter-like focus mode)
        let stmt;
        try {
          stmt = db.prepare("SELECT id FROM records WHERE parent_id IS NULL");
          while (stmt.step()) {
            const pid = stmt.get()[0];
            if (pid === block.id) {
              collapsedBlocks.delete(pid); // Expand target
            } else {
              collapsedBlocks.add(pid); // Collapse everything else
            }
          }
        } finally {
          if (stmt) stmt.free();
        }

        const applyScroll = () => {
          // 💡 Wait briefly for DOM collapsing to settle, and scroll once simply
          setTimeout(() => {
            const targetEl = document.getElementById(`block-${block.id}`);
            if (targetEl) {
              targetEl.scrollIntoView({ behavior: "smooth", block: "start" });
            }
          }, 150);
        };

        // Redraw to reflect state
        if (document.startViewTransition) {
          document.startViewTransition(() => {
            renderData();
            applyScroll();
          });
        } else {
          renderData();
          applyScroll();
        }
      };
      tocList.appendChild(a);
    });

    // Restore scroll position after rendering
    requestAnimationFrame(() => {
      tocContainer.scrollTop = prevScrollTop;
      // Reapply if search filter is being input
      const tocFilter = document.getElementById("toc-filter");
      if (tocFilter && tocFilter.value) {
        applyTocFilter(tocFilter.value);
      }
    });
  }

  // Simple diff update of block elements (Prevent AutoAnimate flicker)
  const existingBlocks = Array.from(container.children);
  const existingBlockMap = new Map();
  existingBlocks.forEach((el) => {
    if (el.id.startsWith("block-")) {
      const id = parseInt(el.id.replace("block-", ""), 10);
      existingBlockMap.set(id, el);
    } else if (el.id === "empty-state") {
      el.remove();
    }
  });

  const blockControls = document.getElementById("block-controls");

  if (filteredTree.length === 0) {
    // Hide controls when no data
    if (blockControls) {
      blockControls.classList.add("hidden");
      blockControls.classList.remove("flex");
    }

    const isFilterActive = currentActiveTag !== null;

    // ✅ Automatically detect File System Access API support
    const isFsaSupported = "showSaveFilePicker" in window;
    const browserNoticeHtml = isFsaSupported
      ? `<div class="mt-8 flex flex-col items-center gap-1 text-[11px] text-slate-400">
           <p class="font-bold flex items-center gap-1">
             <svg class="w-3.5 h-3.5"><use href="#icon-sparkles"></use></svg> ${window._t("empty.browser_rec_title")}
           </p>
           <p class="opacity-80">${window._t("empty.browser_rec_desc")}</p>
         </div>`
      : `<div class="mt-8 flex flex-col items-center gap-1.5 text-[11px] text-amber-700 bg-amber-50 px-4 py-2.5 rounded-xl border border-amber-200">
           <p class="font-bold flex items-center gap-1 text-xs">
             ${window._t("empty.browser_warn_title")}
           </p>
           <p class="opacity-90 max-w-[260px] leading-relaxed">${window._t("empty.browser_warn_desc")}</p>
         </div>`;

    container.innerHTML = `
      <div id="empty-state" class="flex flex-col items-center justify-center py-24 sm:py-32 text-center relative overflow-hidden rounded-3xl border border-slate-200/50 bg-slate-50/50 backdrop-blur-xl shadow-inner transition-all animate-fade-in group">
        <div class="absolute inset-0 bg-[url('data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSI4IiBoZWlnaHQ9IjgiPgo8cmVjdCB3aWR0aD0iOCIgaGVpZ2h0PSI4IiBmaWxsPSIjZmZmIiBmaWxsLW9wYWNpdHk9IjAiLz4KPHBhdGggZD0iTTAgMEw4IDhaTTAgOEw4IDBaIiBzdHJva2U9IiMzMzMiIHN0cm9rZS1vcGFjaXR5PSIwLjA1IiBzdHJva2Utd2lkdGg9IjEiLz4KPC9zdmc+')] opacity-50"></div>
        <div class="relative z-10 flex flex-col items-center px-4">
          <div class="w-24 h-24 mb-6 rounded-full bg-primary/10 flex items-center justify-center ring-8 ring-primary/5 animate-float group-hover:scale-110 transition-transform duration-500">
            <svg class="w-10 h-10 text-primary drop-shadow-md"><use href="${isFilterActive ? "#icon-search" : "#icon-users"}"></use></svg>
          </div>
          <h2 class="text-2xl font-extrabold text-slate-900 tracking-tight mb-2">${isFilterActive ? window._t("empty.title_filtered") : window._t("empty.title_welcome")}</h2>
          <p class="text-slate-500 max-w-sm leading-relaxed mb-8">${isFilterActive ? window._t("empty.desc_filtered") : window._t("empty.desc_welcome")}</p>
          ${
            !isFilterActive
              ? `
          <button onclick="document.getElementById('new-block-memo').focus()" class="bg-slate-900 text-white px-6 py-2.5 rounded-full text-sm font-bold shadow-xl shadow-slate-900/20 hover:shadow-2xl hover:-translate-y-0.5 transition-all active:scale-95 flex items-center gap-2">
            <span class="text-xl leading-none font-light">+</span> ${window._t("empty.btn_new")}
          </button>
          ${browserNoticeHtml}
          `
              : ""
          }
        </div>
      </div>
    `;
    existingBlockMap.forEach((el) => el.remove());

    let mobileTagContainer = document.getElementById("mobile-tag-container");
    if (mobileTagContainer) mobileTagContainer.remove();

    animateTotal(0);
    renderMemoSuggestions();
    return;
  }

  // Show controls when there is data (but hide them during active filters as blocks are forced open)
  if (blockControls) {
    if (currentActiveTag) {
      blockControls.classList.add("hidden");
      blockControls.classList.remove("flex");
    } else {
      blockControls.classList.remove("hidden");
      blockControls.classList.add("flex");
    }
  }

  let currentDomIndex = 0;
  let grandTotal = 0;

  filteredTree.forEach((block) => {
    block.children.forEach((item) => {
      grandTotal += 1;
    });

    // Reuse existing DOM if present, otherwise create new
    let blockEl = existingBlockMap.get(block.id);
    blockEl = updateOrCreateBlockElement(block, blockEl);
    existingBlockMap.delete(block.id);

    // Correct DOM position if element order differs
    if (container.children[currentDomIndex] !== blockEl) {
      container.insertBefore(
        blockEl,
        container.children[currentDomIndex] || null,
      );
    }
    currentDomIndex++;
  });

  // Delete old blocks that no longer exist
  existingBlockMap.forEach((el) => el.remove());

  // Generate tag list at bottom of left TOC
  if (tocContainer && Object.keys(tagTotals).length > 0) {
    const tagDivider = document.createElement("div");
    tagDivider.className =
      "mt-8 font-bold text-slate-400 mb-2 px-2 uppercase text-[10px] tracking-widest flex items-center gap-1";
    tagDivider.innerHTML = `<svg class="w-3 h-3"><use href="#icon-folder"></use></svg> PROJECTS`;
    if (tocList) tocList.appendChild(tagDivider);

    // Display tags sorted by number of people
    Object.entries(tagTotals)
      .sort((a, b) => b[1].count - a[1].count)
      .forEach(([tag, data]) => {
        const a = document.createElement("div");
        a.className =
          "group px-2 py-1.5 hover:bg-slate-100 rounded transition-colors flex justify-between items-center";
        a.innerHTML = `
          <div class="flex items-center gap-2 overflow-hidden flex-1 cursor-pointer">
            <span class="text-sm font-medium text-slate-600 group-hover:text-primary transition-colors truncate" title="${window._t("title.click_list")}">${escapeHtml(tag)}</span>
            <span class="text-[10px] tabular-nums tracking-tight font-bold text-slate-400 bg-slate-100 px-1.5 py-0.5 rounded group-hover:bg-white transition-colors">${data.count} ${window._t("unit.people")}</span>
          </div>
          <button class="export-btn opacity-0 group-hover:opacity-100 text-slate-400 hover:text-primary transition-opacity ml-2 shrink-0 p-1" title="${window._t("title.export_vcard")}">
            <svg class="w-4 h-4"><use href="#icon-download"></use></svg>
          </button>
        `;
        a.querySelector("div").onclick = (e) => {
          e.preventDefault();
          // ★ Apply filter directly to the main screen instead of opening a modal
          setCategoryFilter(tag);
        };
        a.querySelector(".export-btn").onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          exportTagVCard(tag, data.items);
        };
        if (tocList) tocList.appendChild(a);
      });
  }

  // Regenerate tag display area for mobile (removing existing ones if any)
  const mainContainer = document.getElementById("blocks-container");

  let prevMobileTagScroll = 0;
  const existingMobileGrid = document.querySelector("#mobile-tag-container .grid");
  if (existingMobileGrid) {
    prevMobileTagScroll = existingMobileGrid.scrollTop;
  }

  let mobileTagContainer = document.getElementById("mobile-tag-container");
  if (mobileTagContainer) mobileTagContainer.remove();

  if (Object.keys(tagTotals).length > 0 && currentActiveTag === null) {
    mobileTagContainer = document.createElement("div");
    mobileTagContainer.id = "mobile-tag-container";
    mobileTagContainer.className =
      "xl:hidden mt-12 mb-8 bg-white p-6 rounded-xl border border-slate-200 shadow-sm";
    mobileTagContainer.innerHTML = `<h3 class="text-xs font-bold text-slate-400 mb-4 tracking-widest flex items-center gap-1"><svg class="w-4 h-4"><use href="#icon-folder"></use></svg> PROJECTS (TAGS)</h3>`;

    const grid = document.createElement("div");
    grid.className =
      "grid grid-cols-2 gap-3 max-h-[40vh] overflow-y-auto overscroll-contain pr-1";

    Object.entries(tagTotals)
      .sort((a, b) => b[1].count - a[1].count)
      .forEach(([tag, data]) => {
        const btn = document.createElement("div");
        btn.className =
          "text-left p-3 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-100 transition-colors flex flex-col gap-1 relative group cursor-pointer";
        btn.innerHTML = `
          <span class="text-sm font-bold text-slate-700 truncate pr-6">${escapeHtml(tag)}</span>
          <span class="text-xs tabular-nums tracking-tight text-slate-500">${data.count} ${window._t("unit.people")}</span>
          <button class="export-btn absolute -top-1 -right-1 text-slate-300 hover:text-primary transition-colors p-3" title="${window._t("title.export_vcard")}">
            <svg class="w-4 h-4"><use href="#icon-download"></use></svg>
          </button>
        `;
        // ★ Main screen filter instead of modal
        btn.onclick = () => setCategoryFilter(tag);
        btn.querySelector(".export-btn").onclick = (e) => {
          e.stopPropagation();
          exportTagVCard(tag, data.items);
        };
        grid.appendChild(btn);
      });

    mobileTagContainer.appendChild(grid);
    // Insert at the very 'top' so it can be accessed without scrolling on mobile
    mainContainer.insertBefore(mobileTagContainer, mainContainer.firstChild);

    if (prevMobileTagScroll > 0) {
      requestAnimationFrame(() => {
        const newGrid = document.querySelector("#mobile-tag-container .grid");
        if (newGrid) newGrid.scrollTop = prevMobileTagScroll;
      });
    }
  }

  // Update number animation
  animateTotal(Math.round(grandTotal));

  renderMemoSuggestions();

  if (focusBlockId) {
    const targetInput = document.querySelector(
      `#block-form-${focusBlockId} .item-memo`,
    );
    if (targetInput) {
      targetInput.focus({ preventScroll: true });
      targetInput.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }

  // --- TOC (Table of Contents) Auto-Highlight (Scrollspy) ---
  if (!window.tocObserver) {
    // 💡 Initialize instance only once and reuse to save memory
    window.tocObserver = new IntersectionObserver(
      (entries) => {
        // If multiple elements intersect simultaneously, process only the last one (most recently entered screen)
        const intersectingEntries = entries.filter((e) => e.isIntersecting);
        if (intersectingEntries.length === 0) return;
        const targetEntry =
          intersectingEntries[intersectingEntries.length - 1];

        // Look ONLY for currently active (colored) elements to reset (Super lightweight)
        document.querySelectorAll(".toc-item.text-primary").forEach((el) => {
          el.classList.remove(
            "text-primary",
            "bg-primary-50",
            "font-bold",
          );
          el.classList.add(
            "text-slate-500",
            "font-medium",
          );
        });
        const activeToc = document.querySelector(
          `.toc-item[href="#${targetEntry.target.id}"]`,
        );
        if (activeToc) {
          activeToc.classList.remove(
            "text-slate-500",
            "font-medium",
          );
          activeToc.classList.add(
            "text-primary",
            "bg-primary-50",
            "font-bold",
          );
          const tocContainer = document.getElementById("toc-container");
          const tocFilter = document.getElementById("toc-filter");
          const isFiltering = tocFilter && tocFilter.value.trim() !== "";

          if (tocContainer && !tocContainer.matches(":hover") && !isFiltering) {
            // scrollIntoView interferes with full-page scrolling and causes stuttering, so scroll safely using relative position within the container
            const scrollPos =
              activeToc.offsetTop -
              tocContainer.clientHeight / 2 +
              activeToc.clientHeight / 2;
            tocContainer.scrollTo({
              top: scrollPos,
              behavior: "smooth",
            });
          }
        }
      },
      { rootMargin: "-20% 0px -60% 0px" },
    );
  } else {
    // Disconnect existing observer, but keep instance to re-register targets
    window.tocObserver.disconnect();
  }

  // Safely observe only block elements (.group/block)
  document.querySelectorAll(".group\\/block").forEach((block) => {
    window.tocObserver.observe(block);
  });
}

function updateOrCreateBlockElement(block, existingEl = null) {
  const blockEl = existingEl || document.createElement("div");
  if (!existingEl) {
    blockEl.id = `block-${block.id}`; // For TOC anchor
    blockEl.className = "group/block relative scroll-mt-36 sm:scroll-mt-48";
    // Magic to skip rendering off-screen elements and maintain 60fps even with tens of thousands of items
    blockEl.style.contentVisibility = "auto";
    blockEl.style.containIntrinsicSize = "auto 150px";
  }

  const blockTotal = block.children.length;

  let itemsHtml = "";
  block.children.forEach((item) => {
    const avatarSvg = generateAvatarSVG(item.memo || "", item.id);
    const avatarHtml = `<div class="w-8 h-8 rounded-full overflow-hidden shrink-0 mr-3 shadow-sm border border-white/20 hidden sm:block">${avatarSvg}</div>`;
    const roleStr = item.role || "";

    let roleDisp = `<input type="text" data-id="${item.id}" data-field="role" list="role-suggestions" value="${escapeHtml(roleStr)}" placeholder="${escapeHtml(window._t("placeholder.role"))}" spellcheck="false" autocomplete="off" 
onfocus="this.dataset.old = this.value; this.value = ''; this.dataset.cleared = 'false'; if(typeof this.showPicker === 'function') this.showPicker();" 
oninput="setDirty(true); this.dataset.cleared = (this.value === '') ? 'true' : 'false';" 
onkeydown="if(event.key==='Backspace' || event.key==='Delete') this.dataset.cleared='true'; if(event.key==='Enter' && !event.isComposing){event.preventDefault();window.focusAndSelectAll(this.closest('.group\\\\/item').querySelector('[data-field=\\'memo\\']'));}" 
onblur="if(this.value === '' && this.dataset.cleared !== 'true') this.value = this.dataset.old; updateRecord(${item.id}, 'role', this.value, this);" 
class="text-base sm:text-xs text-slate-600 bg-slate-100 border border-slate-200 px-1.5 py-0.5 rounded mr-2 outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary focus:bg-white cursor-text transition-colors hover:bg-slate-200 w-22 sm:w-32 shrink-0 max-sm:flex-[1_1_88px] max-sm:max-w-34 max-md:order-4 sm:max-md:ml-11 text-center placeholder-slate-400 [&::-webkit-calendar-picker-indicator]:hidden!">`;

    itemsHtml += `
      <div class="flex justify-between items-center max-md:flex-wrap max-md:gap-y-1.5 max-md:after:order-3 max-md:after:basis-full px-4 sm:px-8 py-3.5 border-b border-slate-50 group/item hover:bg-slate-50/80 transition-colors">
        <div class="flex items-center flex-1 min-w-0 max-md:contents">
          ${avatarHtml}
          ${roleDisp}
            <span data-id="${item.id}" data-field="memo" contenteditable="true" spellcheck="false" oninput="if(this.innerText.trim() === '' || this.innerHTML === '<br>') this.innerHTML = ''; setDirty(true);" onpaste="handlePlainTextPaste(event)" ondrop="event.preventDefault();" onkeydown="if(event.key==='Enter' && !event.isComposing){event.preventDefault();window.focusAndSelectAll(this.closest('.group\\\\/item').querySelector('[data-field=\\'contact_info\\']'));}" onblur="updateRecord(${item.id}, 'memo', this.textContent, this)" class="select-text text-slate-700 font-medium block min-w-0 flex-1 max-md:order-1 max-md:pl-0 truncate outline-none focus:bg-primary-50 focus:ring-2 focus:ring-primary/25 px-1 rounded cursor-text transition-colors empty:inline-block empty:min-w-16 empty:bg-slate-100 empty:before:text-slate-400 empty:before:text-xs empty:before:font-normal empty:before:pointer-events-none empty:focus:before:opacity-50" data-empty-text="✎ ${escapeHtml(window._t('placeholder.enter_name'))}">${escapeHtml(item.memo)}</span>
        </div>
        <div class="flex items-center md:space-x-4 ml-auto shrink-0 min-w-0 max-md:contents">
          <!-- ★ This is the contact display field for existing members -->
          <span data-id="${item.id}" data-field="contact_info" contenteditable="true" inputmode="email" autocapitalize="off" spellcheck="false" oninput="if(this.innerText.trim() === '' || this.innerHTML === '<br>') this.innerHTML = ''; setDirty(true);" onpaste="handlePlainTextPaste(event)" ondrop="event.preventDefault();" onkeydown="if(event.key==='Enter' && !event.isComposing){event.preventDefault();this.blur();}" onblur="updateRecord(${item.id}, 'contact_info', this.textContent, this)" class="select-text font-mono text-base sm:text-sm tracking-tight text-slate-600 outline-none focus:bg-primary-50 focus:ring-2 focus:ring-primary/25 px-1 rounded cursor-text transition-colors block truncate max-w-[62%] md:max-w-[220px] max-md:order-2 max-md:min-w-0 max-md:pr-0 empty:inline-block empty:min-w-20 empty:bg-slate-100 empty:before:text-slate-300 empty:before:text-xs empty:before:font-sans empty:before:pointer-events-none empty:focus:before:opacity-50" data-empty-text="✎ ${escapeHtml(window._t('placeholder.tel_email_short'))}">${escapeHtml(item.contact_info || "")}</span>
          <div class="flex items-center space-x-1 max-md:order-5 max-md:ml-auto max-md:-mr-2 md:opacity-0 md:group-hover/item:opacity-100 focus-within:opacity-100 transition-opacity">
            <!-- ★ Expanded touch target (p-2) -->
            <button tabindex="-1" onclick="shareContact(${item.id})" aria-label="${window._t("aria.share")}" class="text-slate-300 hover:text-primary focus:outline-none focus:ring-2 focus:ring-primary/30 rounded p-2 transition-colors" title="${window._t("title.share_vcard")}">
              <svg class="w-4 h-4"><use href="#icon-share"></use></svg>
            </button>
            <button tabindex="-1" onclick="showContactDetail(${item.id})" aria-label="${window._t("aria.detail")}" class="text-slate-300 hover:text-primary focus:outline-none focus:ring-2 focus:ring-primary/30 rounded p-2 transition-colors" title="${window._t("title.edit_detail")}">
              <svg class="w-4 h-4"><use href="#icon-pencil"></use></svg>
            </button>
            <button tabindex="-1" onclick="duplicateRecord(${item.id})" aria-label="${window._t("aria.duplicate")}" class="text-slate-300 hover:text-primary focus:outline-none focus:ring-2 focus:ring-primary/30 rounded p-2 transition-colors" title="${window._t("title.duplicate")}">
              <svg class="w-4 h-4"><use href="#icon-copy"></use></svg>
            </button>
            <!-- ★ Expanded delete button to make it easier to tap -->
            <button tabindex="-1" onclick="deleteRecord(${item.id})" aria-label="${window._t("aria.delete")}" class="text-slate-300 hover:text-red-500 focus:outline-none focus:ring-2 focus:ring-red-200 rounded transition-colors text-2xl leading-none px-2 py-1 -mt-0.5" title="${window._t("title.delete")}">&times;</button>
          </div>
        </div>
      </div>
    `;
  });

  // ★ Force blocks to expand while filter is applied to avoid confusing users
  const isCollapsed = collapsedBlocks.has(block.id) && !currentActiveTag;
  const maxH = isCollapsed ? "0px" : "99999px";
  const op = isCollapsed ? "0" : "1";
  const iconRotation = isCollapsed ? "rotate(-90deg)" : "rotate(0deg)";

  blockEl.innerHTML = `
    <div class="bg-white rounded-xl shadow-sm border border-slate-200 overflow-hidden transition-all hover:border-slate-300 hover:shadow-md">

    <!-- ★ Removed sticky-related classes that caused layout breakage, restoring the original safe flow -->
    <div onclick="toggleBlock(${block.id})" class="bg-slate-50/50 px-4 sm:px-8 py-5 border-b border-slate-100 flex justify-between items-start max-sm:flex-wrap max-sm:items-center max-sm:gap-y-1 max-sm:after:order-3 max-sm:after:basis-full transition-colors cursor-pointer select-none group/header hover:bg-slate-100">

      <div class="flex flex-col overflow-hidden w-full max-sm:contents">
        <div class="flex items-center gap-3 max-sm:order-1 max-sm:flex-1 max-sm:min-w-0">
          <svg id="block-icon-${block.id}" class="w-5 h-5 text-slate-400 transition-transform duration-200 shrink-0" style="transform: ${iconRotation};"><use href="#icon-chevron-down"></use></svg>
          <!-- ★ Prevent iOS focus bug using select-text -->
          <h2 data-id="${block.id}" data-field="memo" contenteditable="true" spellcheck="false" oninput="if(this.innerText.trim() === '' || this.innerHTML === '<br>') this.innerHTML = ''; setDirty(true);" onpaste="handlePlainTextPaste(event)" ondrop="event.preventDefault();" onclick="event.stopPropagation()" onkeydown="if(event.key==='Enter' && !event.isComposing){event.preventDefault(); const form = document.getElementById('block-form-${block.id}'); if(form){ window.focusAndSelectAll(form.querySelector('.item-memo')); } else { this.blur(); } }" onblur="updateRecord(${block.id}, 'memo', this.textContent, this)" class="select-text text-xl font-extrabold text-slate-900 tracking-tight outline-none focus:bg-white focus:ring-2 focus:ring-primary/30 px-1 rounded cursor-text truncate transition-colors empty:inline-block empty:min-w-24 empty:bg-slate-200 empty:before:text-slate-400 empty:before:text-sm empty:before:font-normal empty:before:pointer-events-none empty:focus:before:opacity-50" data-empty-text="✎ ${escapeHtml(window._t('placeholder.group_name'))}">${escapeHtml(block.memo)}</h2>
        </div>

        <!-- ★ Dedicated tag input field -->
        <div class="flex items-center gap-1.5 sm:mt-1.5 sm:ml-8 max-sm:order-4 max-sm:min-w-0 max-sm:grow max-sm:basis-[calc(100%-190px)] max-sm:pl-1 opacity-60 hover:opacity-100 focus-within:opacity-100 transition-opacity" onclick="event.stopPropagation()">
          <svg class="w-3.5 h-3.5 text-slate-400 shrink-0"><use href="#icon-tag"></use></svg>
          <input type="text" data-id="${block.id}" data-field="tags" list="tag-suggestions" spellcheck="false" autocomplete="off" value="${escapeHtml(block.tags || "")}" placeholder="${escapeHtml(window._t("placeholder.add_tag"))}" onclick="if(typeof this.showPicker === 'function') this.showPicker();" oninput="setDirty(true)" onblur="updateRecord(${block.id}, 'tags', this.value, this)" onkeydown="if(event.key==='Enter' && !event.isComposing){event.preventDefault();this.blur();}" class="bg-transparent border-0 focus:ring-0 p-0 text-base sm:text-xs text-slate-500 placeholder-slate-300 w-full outline-none font-medium">
        </div>
      </div>
      <div class="flex items-center shrink-0 max-sm:contents">
        <div class="font-bold tabular-nums tracking-tight text-slate-900 text-lg max-sm:order-2 max-sm:ml-2"><span id="block-total-${block.id}">${blockTotal}</span> <span class="text-slate-400 text-sm font-sans">${window._t("unit.people")}</span></div>
        <div class="flex items-center sm:pl-2 sm:border-l border-slate-200/50 max-sm:order-5 max-sm:-mr-2 sm:ml-4 shrink-0 h-10 sm:h-8 gap-1">
          <!-- ★ Safely integrated Template Save button here without overflowing -->
          <button onclick="event.stopPropagation(); saveTemplate(${block.id})" aria-label="${window._t("aria.save_tpl")}" class="w-10 h-10 sm:w-8 sm:h-8 flex items-center justify-center rounded text-slate-300 hover:bg-primary/10 hover:text-primary hover:shadow-[0_0_10px_rgba(15,98,254,0.2)] md:opacity-0 md:group-hover/block:opacity-100 focus:opacity-100 focus:outline-none focus:ring-2 focus:ring-primary/20 transition-all cursor-pointer" title="${window._t("title.save_tpl")}">
            <svg class="w-5 h-5"><use href="#icon-squares-plus"></use></svg>
          </button>
          <button onclick="event.stopPropagation(); sortBlockByDate(${block.id})" aria-label="${window._t("aria.sort")}" class="w-10 h-10 sm:w-8 sm:h-8 flex items-center justify-center rounded text-slate-300 hover:bg-slate-200 hover:text-slate-600 md:opacity-0 md:group-hover/block:opacity-100 focus:opacity-100 focus:outline-none focus:ring-2 focus:ring-slate-300 transition-all cursor-pointer" title="${window._t("title.sort_oldest")}">
            <svg class="w-4 h-4"><use href="#icon-sort"></use></svg>
          </button>
          <button onclick="event.stopPropagation(); shareBlock(${block.id})" aria-label="${window._t("aria.share_group")}" class="w-10 h-10 sm:w-8 sm:h-8 flex items-center justify-center rounded text-slate-300 hover:bg-primary/10 hover:text-primary md:opacity-0 md:group-hover/block:opacity-100 focus:opacity-100 focus:outline-none focus:ring-2 focus:ring-primary/20 transition-all cursor-pointer" title="${window._t("title.share_group")}">
            <svg class="w-5 h-5"><use href="#icon-share"></use></svg>
          </button>
          <button onclick="event.stopPropagation(); deleteRecord(${block.id})" aria-label="${window._t("aria.delete_block")}" class="w-10 h-10 sm:w-8 sm:h-8 flex items-center justify-center rounded text-slate-300 hover:bg-red-50 hover:text-red-500 md:opacity-0 md:group-hover/block:opacity-100 focus:opacity-100 focus:outline-none focus:ring-2 focus:ring-red-200 transition-all cursor-pointer" title="${window._t("title.delete_block")}">
            <svg class="w-5 h-5"><use href="#icon-trash"></use></svg>
          </button>
        </div>
      </div>
    </div>
    <div id="block-body-${block.id}" class="transition-all duration-300 ease-in-out overflow-hidden" style="max-height: ${maxH}; opacity: ${op};">
      <div class="">${itemsHtml}</div>
      <div class="px-4 sm:px-8 py-4 bg-white transition-colors">
      <form id="block-form-${block.id}" class="flex flex-wrap sm:flex-nowrap items-center gap-2 sm:gap-3 px-3 py-2 -mx-3 rounded-md transition-all focus-within:bg-slate-50 focus-within:ring-1 focus-within:ring-slate-200" onsubmit="event.preventDefault(); addItem(
        ${block.id},
        this.querySelector('.item-memo').value,
        this.querySelector('.item-contact').value,
        null,
        this.querySelector('.item-role').value
      );">
        <span class="text-primary text-xl leading-none font-light hidden sm:inline">+</span>

        <div class="flex items-center gap-2 sm:gap-3 w-full sm:w-auto">
          <button type="submit" aria-label="${window._t("btn.add_member")}" class="text-primary bg-primary/10 hover:bg-primary/20 rounded-full w-10 h-10 flex items-center justify-center text-2xl leading-none font-light sm:hidden transition-colors outline-none focus:ring-2 focus:ring-primary/50 shrink-0">+</button>
          <input type="text" placeholder="${escapeHtml(window._t("placeholder.role"))}" value="" list="role-suggestions" spellcheck="false" autocomplete="off" 
onfocus="this.dataset.old = this.value; this.value = ''; this.dataset.cleared = 'false'; if(typeof this.showPicker === 'function') this.showPicker();" 
oninput="setDirty(true); this.dataset.cleared = (this.value === '') ? 'true' : 'false';" 
onkeydown="if(event.key==='Backspace' || event.key==='Delete') this.dataset.cleared='true'; if(event.key==='Enter'){ if(event.isComposing) { return; } event.preventDefault();this.closest('form').querySelector('.item-memo').focus();}" 
onblur="if(this.value === '' && this.dataset.cleared !== 'true') this.value = this.dataset.old;" 
class="item-role [&::-webkit-calendar-picker-indicator]:hidden! bg-transparent border-0 focus:ring-0 p-0 text-slate-600 placeholder-slate-400 w-24 sm:w-32 shrink-0 text-base sm:text-sm outline-none text-center min-w-0">
        </div>

        <div class="flex items-center gap-2 sm:gap-3 w-full sm:w-auto sm:flex-1 pl-6 mt-2 sm:mt-0 min-w-0 border-l border-slate-200/50 sm:pl-3 relative group/paste">
          <!-- ★ Restrict onfocus scrolling to PC to prevent Jank -->
          <input type="text" placeholder="${escapeHtml(window._t("placeholder.add_name"))}" list="memo-suggestions" spellcheck="false" autocomplete="off" onpaste="handleSmartPaste(event)" oninput="setDirty(true)" onclick="if(typeof this.showPicker === 'function') this.showPicker();" onblur="autoSuggestRole(this)" onfocus="if(window.matchMedia('(min-width: 769px)').matches) { setTimeout(() => this.closest('form').scrollIntoView({ behavior: 'smooth', block: 'center' }), 300); }" onkeydown="if(event.key==='Enter'){ if(event.isComposing) { return; } event.preventDefault();this.closest('form').querySelector('.item-contact').focus();}" class="item-memo bg-transparent border-0 focus:ring-0 p-0 text-slate-900 placeholder-slate-400 flex-1 text-base sm:text-sm font-medium outline-none min-w-0">
          <svg class="w-4 h-4 text-primary absolute right-0 top-1/2 -translate-y-1/2 opacity-0 group-hover/paste:opacity-30 pointer-events-none transition-opacity" title="${window._t("title.smart_paste_help")}"><use href="#icon-sparkles"></use></svg>

          <!-- ★ This is the missing new contact input field (item-contact)! -->
          <input type="text" inputmode="email" placeholder="${escapeHtml(window._t("placeholder.tel_email"))}" spellcheck="false" autocomplete="off" class="item-contact bg-transparent border-0 focus:ring-0 p-0 text-right font-mono text-slate-600 placeholder-slate-400 w-32 sm:w-48 shrink-0 text-base sm:text-sm outline-none min-w-0" oninput="setDirty(true)" onfocus="if(window.matchMedia('(min-width: 769px)').matches) { setTimeout(() => this.closest('form').scrollIntoView({ behavior: 'smooth', block: 'center' }), 300); }" onkeydown="if(event.isComposing){ return; } if((event.key==='Enter') || (event.key==='Tab' && !event.shiftKey)){ const form = this.closest('form'); if(form.querySelector('.item-memo').value.trim() || this.value.trim()){ event.preventDefault(); form.dispatchEvent(new Event('submit', {cancelable: true, bubbles: true})); } }">
        </div>
        <button type="submit" class="hidden">${window._t("btn.add")}</button>
      </form>
      </div>
    </div>
  `;
  return blockEl;
}

// --- Template (1-Shot Generation) Feature ---
async function saveTemplate(blockId) {
  if (!db) return;

  // Get block title
  let blockMemo = window._t("label.unnamed");
  let blockStmt;
  try {
    blockStmt = db.prepare("SELECT memo FROM records WHERE id = ?");
    blockStmt.bind([blockId]);
    if (blockStmt.step()) {
      blockMemo = blockStmt.get()[0] || window._t("label.unnamed");
    } else {
      return;
    }
  } finally {
    if (blockStmt) blockStmt.free();
  }

  // Get composition of child elements (details)
  let items = [];
  let itemsStmt;
  try {
    itemsStmt = db.prepare(
      "SELECT id, memo, role, contact_info, tags FROM records WHERE parent_id = ? ORDER BY sort_order ASC, id ASC",
    );
    itemsStmt.bind([blockId]);
    while (itemsStmt.step()) {
      const row = itemsStmt.get();
      items.push({
        memo: row[1],
        role: row[2],
        contact_info: row[3],
        tags: row[4],
        fields: getContactFields(row[0]),
      });
    }
  } finally {
    if (itemsStmt) itemsStmt.free();
  }

  let tplName = await appPrompt(window._t("prompt.save_tpl_desc"), window._t("prompt.save_tpl_default", blockMemo), { title: window._t("prompt.save_tpl_title") });
  if (!tplName) return;

  let stmt;
  try {
    stmt = db.prepare("INSERT INTO templates (name, data) VALUES (?, ?)");
    stmt.run([tplName, JSON.stringify(items)]);
  } finally {
    if (stmt) stmt.free();
  }
  setDirty(true);
  showToast(window._t("toast.tpl_saved", escapeHtml(tplName)), "✨");
}

function insertTemplate(templateId) {
  if (!db) return;

  let tplName = "";
  let rawData = "[]";
  let stmt;
  try {
    stmt = db.prepare("SELECT name, data FROM templates WHERE id = ?");
    stmt.bind([templateId]);
    if (!stmt.step()) return;
    const row = stmt.get();
    tplName = row[0];
    rawData = row[1];
  } finally {
    if (stmt) stmt.free();
  }

  let tplData = [];
  try {
    tplData = JSON.parse(rawData || "[]");
  } catch (e) {
    showToast(
      window._t("error.tpl_load"),
      "⚠️",
      "error",
    );
    return;
  }

  // Prevent crash (TypeError) in case the parse result is an object, etc. instead of an array
  if (!Array.isArray(tplData)) {
    showToast(
      window._t("error.tpl_corrupted"),
      "⚠️",
      "error",
    );
    return;
  }

  let defaultTag = null;
  if (currentActiveTag) {
    defaultTag = currentActiveTag.replace(/^[#＃]/, "");
  }

  const localTime = getLocalTimeFormatted();
  db.run("BEGIN TRANSACTION;"); // 🔴 Start Transaction
  try {
    // Create new parent block
    db.run(
      "INSERT INTO records (memo, contact_info, tags, created_at) VALUES (?, ?, ?, ?)",
      [tplName, null, defaultTag, localTime],
    );
    const parentRes = db.exec("SELECT last_insert_rowid()");
    const parentId = parentRes[0]?.values?.[0]?.[0];
    if (!parentId) throw new Error("IDの取得に失敗しました");

    // Get today's date (for child element's created_at)
    const dateStr = getLocalTimeFormatted(new Date(), "dateOnly");

    // Expand child elements and INSERT at once
    let insertStmt = null;
    let insertFieldStmt = null;
    try {
      insertStmt = db.prepare(
        "INSERT INTO records (parent_id, memo, contact_info, role, created_at, tags) VALUES (?, ?, ?, ?, ?, ?)",
      );
      insertFieldStmt = db.prepare(
        "INSERT INTO contact_fields (record_id, field_key, field_value, field_type, sort_order) VALUES (?, ?, ?, ?, ?)",
      );
      for (let item of tplData) {
        insertStmt.run([
          parentId,
          item.memo,
          item.contact_info,
          item.role,
          dateStr,
          item.tags || null,
        ]);
        const childRes = db.exec("SELECT last_insert_rowid()");
        const childId = childRes[0]?.values?.[0]?.[0];
        if (!childId) continue;

        if (item.fields && Array.isArray(item.fields)) {
          for (let f of item.fields) {
            insertFieldStmt.run([
              childId,
              f.field_key,
              f.field_value,
              f.field_type || "other",
              f.sort_order || 0,
            ]);
          }
        }
      }
    } finally {
      if (insertStmt) insertStmt.free();
      if (insertFieldStmt) insertFieldStmt.free();
    }

    db.run("COMMIT;"); // 🔴 Commit only if all succeed
    setDirty(true);
    renderData(parentId);
  } catch (e) {
    db.run("ROLLBACK;"); // 🔴 Revert on failure
    console.error("Template insertion failed:", e);
    showToast(window._t("error.tpl_insert_fail"), "⚠️", "error");
  }
}

// 3.5 Delete data (Execute DELETE statement)
async function deleteRecord(id, force = false) {
  if (!db) return;

  // Determine if block or member and count children
  let isParent = false;
  let childCount = 0;
  let pStmt = null;
  let cStmt = null;
  try {
    pStmt = db.prepare("SELECT parent_id FROM records WHERE id = ?");
    pStmt.bind([id]);
    if (pStmt.step() && pStmt.get()[0] === null) {
      isParent = true;
      cStmt = db.prepare("SELECT COUNT(*) FROM records WHERE parent_id = ?");
      cStmt.bind([id]);
      if (cStmt.step()) childCount = cStmt.get()[0];
    }
  } catch (e) {
  } finally {
    if (pStmt) pStmt.free();
    if (cStmt) cStmt.free();
  }

  if (!force) {
    const msg =
      isParent && childCount > 0
        ? window._t("confirm.delete_group", childCount)
        : window._t("confirm.delete_record");

    const isConfirmed = await appConfirm(msg, window._t("confirm.title"));
    if (!isConfirmed) return;
  }

  db.run("BEGIN TRANSACTION;"); // 🔴 Start Transaction
  try {
    // Delete related data
    db.run(
      "DELETE FROM contact_fields WHERE record_id = ? OR record_id IN (SELECT id FROM records WHERE parent_id = ?)",
      [id, id]
    );
    // Delete main data
    db.run("DELETE FROM records WHERE id = ? OR parent_id = ?", [id, id]);

    db.run("COMMIT;"); // 🔴 Commit only if both succeed
  } catch (e) {
    db.run("ROLLBACK;"); // 🔴 Prevent data loss on failure
    console.error("Failed to delete record:", e);
    showToast(window._t("error.delete_fail"), "⚠️", "error");
    return;
  }

  // Cleanup zombie states
  collapsedBlocks.delete(id);

  setDirty(true);
  renderData();
}

// Manually sort details in block by date
async function sortBlockByDate(blockId) {
  if (!db) return;
  const isConfirmed = await appConfirm(window._t("confirm.sort_desc"), window._t("confirm.sort_title"));
  if (!isConfirmed) return;

  let stmt;
  let items = [];
  try {
    stmt = db.prepare("SELECT id, created_at FROM records WHERE parent_id = ?");
    stmt.bind([blockId]);
    while (stmt.step()) {
      const [id, created_at] = stmt.get();
      items.push({ id, created_at: created_at || "" });
    }
  } finally {
    if (stmt) stmt.free();
  }

  items.sort((a, b) => {
    if (a.created_at < b.created_at) return -1;
    if (a.created_at > b.created_at) return 1;
    return a.id - b.id; // Maintain original order if dates are the same
  });

  let updateStmt;
  try {
    db.run("BEGIN TRANSACTION;");
    updateStmt = db.prepare("UPDATE records SET sort_order = ? WHERE id = ?");
    items.forEach((item, index) => {
      updateStmt.run([index, item.id]);
    });
    db.run("COMMIT;");
    setDirty(true);
    renderData();
    showToast(window._t("toast.sorted"), "🧹");
  } catch (e) {
    db.run("ROLLBACK;");
    console.error("Failed to reorder", e);
    showToast(window._t("error.sort_fail"), "⚠️", "error");
  } finally {
    if (updateStmt) updateStmt.free();
  }
}

// 3.6 Duplicate detail
function duplicateRecord(id) {
  if (!db) return;

  db.run("BEGIN TRANSACTION;"); // Start transaction
  let stmt;
  let insertStmt;
  let fieldsStmt;
  let insertFieldStmt;
  try {
    stmt = db.prepare(
      "SELECT parent_id, memo, contact_info, role, created_at, sort_order, tags FROM records WHERE id = ?"
    );
    stmt.bind([id]);
    if (stmt.step()) {
      const [parent_id, memo, contact_info, role, created_at, sort_order, tags] = stmt.get();

      insertStmt = db.prepare(
        "INSERT INTO records (parent_id, memo, contact_info, role, created_at, sort_order, tags) VALUES (?, ?, ?, ?, ?, ?, ?)"
      );
      insertStmt.run([parent_id, memo, contact_info, role, created_at, sort_order, tags]);

      const res = db.exec("SELECT last_insert_rowid()");
      const newId = res[0]?.values?.[0]?.[0];

      if (!newId) {
        throw new Error("複製先IDの取得に失敗しました");
      }

      // Copy of contact_fields
      fieldsStmt = db.prepare(
        "SELECT field_key, field_value, field_type, sort_order FROM contact_fields WHERE record_id = ?"
      );
      fieldsStmt.bind([id]);
      insertFieldStmt = db.prepare(
        "INSERT INTO contact_fields (record_id, field_key, field_value, field_type, sort_order) VALUES (?, ?, ?, ?, ?)"
      );
      while (fieldsStmt.step()) {
        const [fKey, fVal, fType, fSort] = fieldsStmt.get();
        insertFieldStmt.run([newId, fKey, fVal, fType, fSort]);
      }

      db.run("COMMIT;"); // Commit only on success
      setDirty(true);
      renderData();

      showToast(window._t("toast.duplicated"), '<span class="text-emerald-400">📋</span>');

      requestAnimationFrame(() => {
        const newMemoEl = document.querySelector(`span[data-id="${newId}"][data-field="memo"]`);
        if (newMemoEl) {
          newMemoEl.scrollIntoView({ behavior: "smooth", block: "center" });
          newMemoEl.focus();
          window.getSelection().selectAllChildren(newMemoEl);
        }
      });
    } else {
      db.run("ROLLBACK;");
    }
  } catch (e) {
    db.run("ROLLBACK;");
    console.error("Duplicate failed:", e);
    showToast(window._t("error.duplicate_fail"), "⚠️", "error");
  } finally {
    if (stmt) stmt.free();
    if (insertStmt) insertStmt.free();
    if (fieldsStmt) fieldsStmt.free();
    if (insertFieldStmt) insertFieldStmt.free();
  }
}

// 4. [Core] Save using File System Access API
// Text typed into an add row or the new-block field but not added yet is not in the saved file
function keepPendingEntryUnsaved() {
  const pending = Array.from(
    document.querySelectorAll(
      "#new-block-memo, #blocks-container .item-memo, #blocks-container .item-contact",
    ),
  ).some((el) => el.value.trim() !== "");
  if (!pending) return;
  setDirty(true);
  showToast(window._t("toast.pending_entry"), "⚠️", "warning");
}

// Commit the field being edited to the open file before another file replaces it
function commitActiveEdit() {
  const el = document.activeElement;
  if (el && el.hasAttribute("data-field") && typeof el.blur === "function") el.blur();
}

// Size and time of the open file as this tab last read or wrote it
let knownFileState = null;

async function rememberFileState(handle, file = null) {
  try {
    const current = file || (await handle.getFile());
    knownFileState = { handle, size: current.size, lastModified: current.lastModified };
  } catch (e) {
    knownFileState = null;
  }
}

// Ask before replacing changes that another app, tab or synced device made to the open file
async function confirmFileUnchanged(handle) {
  if (!knownFileState || knownFileState.handle !== handle) return true;
  let current;
  try {
    current = await handle.getFile();
  } catch (e) {
    return true; // Missing or unreadable: the write below reports it
  }
  if (
    current.size === knownFileState.size &&
    current.lastModified === knownFileState.lastModified
  ) {
    return true;
  }
  return appConfirm(window._t("confirm.changed_elsewhere", handle.name));
}

async function savePeopleFile(isSaveAs = false) {
  if (!db) return;
  if (isSaving) return;
  isSaving = true;
  let targetFileHandle = fileHandle; // Another file may be opened while a dialog waits

  // Cancel pending autosave in the background if manual save is triggered
  if (draftTimer) {
    clearTimeout(draftTimer);
    draftTimer = null;
  }

  let activeSelector = null;
  const activeEl = document.activeElement;
  if (
    activeEl &&
    typeof activeEl.blur === "function" &&
    activeEl.tagName !== "BODY" &&
    activeEl.id !== "cmd-input"
  ) {
    if (
      typeof activeEl.hasAttribute === "function" &&
      activeEl.hasAttribute("data-id") &&
      activeEl.hasAttribute("data-field")
    ) {
      activeSelector = `[data-id="${activeEl.getAttribute("data-id")}"][data-field="${activeEl.getAttribute("data-field")}"]`;
    } else if (activeEl.classList.contains("item-memo")) {
      const form = activeEl.closest("form");
      if (form) activeSelector = `#${form.id} .item-memo`;
    } else if (activeEl.classList.contains("item-contact")) {
      const form = activeEl.closest("form");
      if (form) activeSelector = `#${form.id} .item-contact`;
    } else if (
      activeEl.hasAttribute("data-field") &&
      activeEl.getAttribute("data-field") === "role"
    ) {
      const id = activeEl.getAttribute("data-id");
      activeSelector = `input[data-id="${id}"][data-field="role"]`;
    } else if (
      activeEl.hasAttribute("data-field") &&
      activeEl.getAttribute("data-field") === "tags"
    ) {
      const id = activeEl.getAttribute("data-id");
      activeSelector = `input[data-id="${id}"][data-field="tags"]`;
    } else if (activeEl.classList.contains("item-role")) {
      const form = activeEl.closest("form");
      if (form) activeSelector = `#${form.id} .item-role`;
    } else if (activeEl.id) {
      activeSelector = `#${activeEl.id}`;
    }
    activeEl.blur(); // Commit value to DB
  }

  try {
    db.run("VACUUM");
    let data = db.export();
    const versionAtExport = dirtyVersion;
    const currentPassword = normalizePassword(document.getElementById("file-password").value);
    const currentPasswordHash = await sha256(currentPassword);

    if (lastSavedPasswordHash !== "" && currentPassword === "") {
      const isConfirmed = await appConfirm(window._t("alert.pw_empty_desc"), window._t("alert.pw_empty_title"));
      if (!isConfirmed) {
        isSaving = false;
        return;
      }
    }

    if (currentPassword !== "" && currentPasswordHash !== lastSavedPasswordHash) {
      if (currentPassword.length < MIN_FILE_PASSWORD_LENGTH) {
        await appAlert(window._t("error.pw_too_short", MIN_FILE_PASSWORD_LENGTH), window._t("error.warning_title"));
        isSaving = false;
        return;
      }
      const confirmPw = await appPrompt(window._t("prompt.pw_new"), "", { type: "password" });
      if (confirmPw === null) {
        isSaving = false;
        return;
      }
      if (normalizePassword(confirmPw) !== currentPassword) {
        showToast(
          window._t("error.pw_mismatch"),
          "⚠️",
          "error",
        );
        isSaving = false;
        return;
      }
    }

    if (currentPassword) {
      data = await encryptData(data, currentPassword);
    }

    const showSaveSuccessFeedback = () => {
      const saveBtn = document.getElementById("btn-save");
      if (saveBtn) {
        const iconSvg = saveBtn.querySelector("svg");
        if (iconSvg && !iconSvg.hasAttribute("data-animating")) {
          iconSvg.setAttribute("data-animating", "true");
          const originalUse = `<use href="#icon-save"></use>`;
          iconSvg.innerHTML = `<use href="#icon-check"></use>`;
          iconSvg.classList.add("text-emerald-500", "scale-125", "drop-shadow-[0_0_8px_rgba(16,185,129,0.8)]");
          saveBtn.classList.add("ring-2", "ring-emerald-500/40", "bg-emerald-50", "shadow-[0_0_15px_rgba(16,185,129,0.3)]");

          setTimeout(() => {
            iconSvg.innerHTML = originalUse;
            iconSvg.classList.remove("text-emerald-500", "scale-125", "drop-shadow-[0_0_8px_rgba(16,185,129,0.8)]");
            saveBtn.classList.remove(
              "ring-2",
              "ring-emerald-500/40",
              "bg-emerald-50",
              "shadow-[0_0_15px_rgba(16,185,129,0.3)]"
            );
            iconSvg.removeAttribute("data-animating");
          }, 1500);
        }
      }
    };

    if (isSaveAs || !targetFileHandle || targetFileHandle.isDummy) {
      if ("showSaveFilePicker" in window) {
        try {
          targetFileHandle = await window.showSaveFilePicker({
            suggestedName:
              targetFileHandle && targetFileHandle.name
                ? targetFileHandle.name
                : "Contacts.people",
            types: [
              {
                description: "People Database",
                accept: { "application/x-sqlite3": [".people"] },
              },
            ],
          });
          fileHandle = targetFileHandle;
        } catch (err) {
          console.log("Save cancelled.", err);
          return;
        }
      } else {
        const blob = new Blob([data], { type: "application/x-sqlite3" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download =
          targetFileHandle && targetFileHandle.name ? targetFileHandle.name : "Contacts.people";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 1000);

        showToast(
          window._t("toast.downloaded", escapeHtml(a.download)),
          '<span class="text-emerald-400">💾</span>',
        );
        // The browser does not report a cancelled download, so keep the backup until the user confirms
        if (
          dirtyVersion === versionAtExport &&
          (await appConfirm(window._t("confirm.mark_downloaded_saved")))
        ) {
          setDirty(false);
          await clearDraft();
          clearMigratedSettings();
          lastSavedPasswordHash = currentPasswordHash;
          keepPendingEntryUnsaved();
        }
        showSaveSuccessFeedback();
        return;
      }
    }

    if (targetFileHandle && !targetFileHandle.isDummy) {
      try {
        const permission = await targetFileHandle.queryPermission({
          mode: "readwrite",
        });
        if (permission !== "granted") {
          const request = await targetFileHandle.requestPermission({
            mode: "readwrite",
          });
          if (request !== "granted") {
            throw new Error(window._t("error.write_denied"));
          }
        }
      } catch (e) {
        await appAlert(window._t("error.write_permission"), window._t("error.fatal_title"));
        return;
      }
    }

    if (!(await confirmFileUnchanged(targetFileHandle))) return;

    const writable = await targetFileHandle.createWritable();
    await writable.write(data);
    await writable.close();
    await rememberFileState(targetFileHandle);
    clearMigratedSettings();
    // Edits made while saving are not in the file; keep them marked as unsaved
    if (dirtyVersion === versionAtExport) {
      setDirty(false);
      await clearDraft();
    }

    showToast(
      window._t("toast.saved_to", escapeHtml(targetFileHandle.name)),
      '<span class="text-emerald-400">💾</span>',
    );
    keepPendingEntryUnsaved();
    showSaveSuccessFeedback();
    lastSavedPasswordHash = currentPasswordHash;
  } catch (err) {
    console.error("Save failed:", err);
    showToast(window._t("error.save_fail"), "⚠️", "error");
  } finally {
    isSaving = false;
    // A cancelled save cleared the draft timer; schedule it again while changes remain
    if (isDirty && !draftTimer) setDirty(true);
    if (activeSelector) {
      requestAnimationFrame(() => {
        try {
          const el = document.querySelector(activeSelector);
          if (el) {
            el.focus({ preventScroll: true });
            if (el.hasAttribute("contenteditable")) {
              const range = document.createRange();
              const sel = window.getSelection();
              range.selectNodeContents(el);
              range.collapse(false);
              sel.removeAllRanges();
              sel.addRange(range);
            }
          }
        } catch (e) {}
      });
    }
  }
}

// 5. [Core] Common logic for file reading
async function processFileHandle(handle) {
  // The save in progress still uses the open file's password and unsaved state
  if (isSaving) {
    showToast(window._t("toast.wait_for_save"), "⚠️", "warning");
    return;
  }
  commitActiveEdit();
  const statusEl = document.getElementById("status");
  if (statusEl) {
    statusEl.innerHTML = `<svg class="w-3 h-3 text-white animate-spin" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path></svg><span data-i18n="status.loading_file">${window._t("status.loading_file")}</span>`;
    statusEl.className =
      "flex w-max items-center gap-2 bg-slate-900/90 backdrop-blur-sm text-white px-5 py-2.5 rounded-full text-xs font-medium shadow-xl transition-all duration-300 translate-y-0 opacity-100 pointer-events-auto";
  }

  await new Promise((resolve) =>
    requestAnimationFrame(() => setTimeout(resolve, 0)),
  );

  try {
    const file = await handle.getFile();

    // Prevent OOM crash caused by massive files
    if (file.size > 50 * 1024 * 1024) {
      await appAlert(window._t("error.file_too_large_50"), window._t("error.fatal_title"));
      hideStatus();
      return;
    }

    const arrayBuffer = await file.arrayBuffer();
    let Uints = new Uint8Array(arrayBuffer);

    const magic = Uints.slice(0, 8);
    const magicStr = new TextDecoder().decode(magic);
    const isEncrypted = magicStr === "GRINDENC" || magicStr === "GRINDEN2";

    // Applied to the page only after the file proves valid, so a bad file cannot change the password state
    let openedPassword = "";
    if (isEncrypted) {
      let password = document.getElementById("file-password").value;
      let success = false;
      let attempt = 0;
      const encryptedOriginal = Uints; // Backup original
      while (!success) {
        try {
          Uints = await decryptData(encryptedOriginal, password);
          success = true;
          openedPassword = normalizePassword(password);
        } catch (err) {
          const msg =
            attempt > 0
              ? window._t("prompt.pw_wrong")
              : window._t("prompt.pw_desc");
          password = await appPrompt(msg, "", { type: "password" });
          if (password === null) {
            hideStatus();
            return; // Cancel and abort processing
          }
          attempt++;
        }
      }
    }

    let newDb;
    try {
      newDb = new SQL.Database(Uints);
    } catch (e) {
      throw new Error("Invalid SQLite database file.");
    }

    if (!isPeopleDatabase(newDb)) {
      try {
        newDb.close();
      } catch (e) {}
      showToast(window._t("error.invalid_people_file"), "⚠️", "error");
      hideStatus();
      return;
    }

    const previousDb = db;
    db = newDb;
    try {
      migrateDatabase();
      loadSettingsFromDb(); // Reflect file-specific settings to UI
    } catch (migrateErr) {
      db = previousDb;
      if (previousDb) loadSettingsFromDb();
      try {
        newDb.close();
      } catch (e) {}
      throw migrateErr;
    }
    if (previousDb) {
      try {
        previousDb.close();
      } catch (e) {}
    }

    // Block ids repeat across files: drop the old elements so nothing typed in them reaches the new file
    isSwitchingFile = true;
    try {
      document.querySelectorAll('#blocks-container > [id^="block-"]').forEach((el) => el.remove());
      const newBlockInput = document.getElementById("new-block-memo");
      if (newBlockInput) newBlockInput.value = "";
    } finally {
      isSwitchingFile = false;
    }

    // 🎯 Completely reset global state on file switch to prevent data corruption
    collapsedBlocks.clear();
    currentActiveTag = null;
    currentDisplayedTotal = 0;

    document.getElementById("file-password").value = openedPassword;
    lastSavedPasswordHash = openedPassword ? await sha256(openedPassword) : "";

    // Set handle before UI update to reflect correct filename
    fileHandle = handle;
    rememberFileState(handle, file);
    setDirty(false);
    await clearDraft();

    showToast(
      window._t("toast.file_loaded", escapeHtml(file.name)),
      '<span class="text-primary-100">📂</span>',
    );

    renderData();
    hideStatus();
  } catch (err) {
    console.log("Open cancelled or failed.", err);
    const msg =
      err && err.message === "Invalid SQLite database file."
        ? window._t("error.invalid_people_file")
        : window._t("error.file_load_fail");
    showToast(msg, "⚠️", "error");
    hideStatus();
  }
}

// 5.1 Load using File System Access API from the 'Open' button
async function loadPeopleFile() {
  commitActiveEdit();
  if (isDirty) {
    const isConfirmed = await appConfirm(window._t("confirm.discard_changes"), window._t("confirm.title"));
    if (!isConfirmed) {
      return;
    }
  }

  if ("showOpenFilePicker" in window) {
    try {
      const [handle] = await window.showOpenFilePicker({
        types: [
          {
            description: "People Database",
            accept: {
              "application/x-sqlite3": [".people"],
            },
          },
        ],
        multiple: false,
      });
      await processFileHandle(handle);
    } catch (err) {
      console.log("Open picker cancelled.", err);
    }
  } else {
    // Fallback for Safari / Firefox etc. (Using input type="file")
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".people,*/*";
    input.style.display = "none"; // 💡 Keep it invisible on screen

    input.onchange = async (e) => {
      const file = e.target.files[0];
      document.body.removeChild(input); // 💡 Remove from DOM when processing is complete
      if (!file) return;

      // Create dummy handle and pass to common process
      const dummyHandle = {
        getFile: async () => file,
        name: file.name,
        isDummy: true,
      };
      await processFileHandle(dummyHandle);
    };

    // 💡 Must be added to DOM before clicking, otherwise Safari ignores it
    document.body.appendChild(input);
    input.click();
  }
}

// Export Modal Control
function showExportModal() {
  const modal = document.getElementById("export-modal");

  // Display current extraction target period in modal
  const infoEl = document.getElementById("export-period-info");
  if (infoEl) {
    let periodText = currentActiveTag
      ? window._t("export.period_tag", escapeHtml(currentActiveTag))
      : window._t("export.period_all");
    infoEl.innerHTML = window._t("export.period_info", periodText);
  }

  const lastFormat = safeLocalStorageGet("lastExportFormat");
  if (lastFormat) {
    const selectEl = document.getElementById("export-format");
    if (selectEl && selectEl.querySelector(`option[value="${lastFormat}"]`)) {
      selectEl.value = lastFormat;
    }
  }

  modal.classList.remove("hidden");
  modal.classList.add("flex");
  lockScroll();
  toggleMainUI(true);
}

function closeExportModal() {
  const modal = document.getElementById("export-modal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
  unlockScroll();
  toggleMainUI(false);
}

function executeExport() {
  const format = document.getElementById("export-format").value;
  safeLocalStorageSet("lastExportFormat", format);
  closeExportModal();
  exportCSV(format);
}

// 6. CSV Export
function exportCSV(format = "vcard") {
  if (!db) return;

  if (format === "vcard") {
    exportVCard();
  } else if (format === "google_csv") {
    exportPlatformCSV("google");
  } else if (format === "outlook_csv") {
    exportPlatformCSV("outlook");
  } else if (format === "qrcoder_csv") {
    exportQRCoderCSV();
  } else {
    showToast(
      window._t("error.unsupported_format"),
      "⚠️",
      "error",
    );
  }
}

// --- Shared Cleansing Logic for vCard Generation ---
function generateVCardData(items) {
  let vcardData = "";
  items.forEach((item) => {
    const rawName = item.name || "";
    const role = item.role || "";
    const contactInfo = item.contact_info || "";
    const org = item.org || "";

    // Remove hashtags (like #Organizer) from names and organizations
    let cleanName = stripHashtags(rawName);
    let cleanOrg = getGroupCompany(org);
    let cleanRole = role || "";
    let cleanContact = contactInfo || "";

    // Remove newlines from all values to prevent vCard format corruption
    cleanName = cleanName.replace(/[\r\n]+/g, " ").replace(/([;,])/g, "\\$1");
    cleanOrg = cleanOrg.replace(/[\r\n]+/g, " ").replace(/([;,])/g, "\\$1");
    cleanRole = cleanRole.replace(/[\r\n]+/g, " ").replace(/([;,])/g, "\\$1");
    cleanContact = cleanContact
      .replace(/[\r\n]+/g, " ")
      .replace(/([;,])/g, "\\$1");

    if (!cleanName) {
      if (cleanOrg) {
        cleanName = window._t("export.member_of", cleanOrg);
      } else {
        cleanName = window._t("export.unnamed");
      }
    }

    // Merge tags from both fields and output
    const allTags = getMergedTags(rawName, item.item_tags, org, item.org_tags);

    const fields = item.fields || [];
    let fName = "",
      gName = "",
      mName = "",
      prefix = "",
      suffix = "";
    let fYomi = "",
      gYomi = "",
      nickname = "",
      company = "",
      dept = "";

    fields.forEach((f) => {
      if (!f.field_value) return;
      let v =
        f.field_key !== "note"
          ? String(f.field_value).replace(/[\r\n]+/g, " ")
          : f.field_value;
      if (
        f.field_key === "family_name" ||
        f.field_key === "given_name" ||
        f.field_key === "middle_name"
      ) {
        v = stripHashtags(v);
      }
      if (f.field_key !== "note") {
        v = v.replace(/([;,])/g, "\\$1");
      }
      if (f.field_key === "family_name") fName = v;
      if (f.field_key === "given_name") gName = v;
      if (f.field_key === "middle_name") mName = v;
      if (f.field_key === "name_prefix") prefix = v;
      if (f.field_key === "name_suffix") suffix = v;
      if (f.field_key === "family_name_yomi") fYomi = v;
      if (f.field_key === "given_name_yomi") gYomi = v;
      if (f.field_key === "nickname") nickname = v;
      if (f.field_key === "company") company = v;
      if (f.field_key === "department") dept = v;
    });

    const nProp =
      fName || gName
        ? `${fName};${gName};${mName};${prefix};${suffix}`
        : `${cleanName};;;;`;

    const finalOrg = company || cleanOrg;

    vcardData += "BEGIN:VCARD\r\n";
    vcardData += "VERSION:3.0\r\n";
    vcardData += `FN:${cleanName}\r\n`;
    vcardData += `N:${nProp}\r\n`;

    // Append REV property to allow smart merging/updating on host OS (ISO 8601 format)
    let revDate = new Date(); // Fallback to current time
    if (item.created_at) {
      // Parse local SQLite time string to Date object
      const dtStr = item.created_at.replace(' ', 'T'); 
      const parsed = new Date(dtStr);
      if (!isNaN(parsed.getTime())) revDate = parsed;
    }
    vcardData += `REV:${revDate.toISOString()}\r\n`;

    if (fYomi || gYomi) {
      vcardData += `X-PHONETIC-FIRST-NAME:${gYomi}\r\n`;
      vcardData += `X-PHONETIC-LAST-NAME:${fYomi}\r\n`;
    }
    if (nickname) vcardData += `NICKNAME:${nickname}\r\n`;
    const orgLine = (finalOrg || dept) ? `${finalOrg || ""}${dept ? ";" + dept : ""}` : cleanOrg;
    if (orgLine) vcardData += `ORG:${orgLine}\r\n`;
    if (cleanRole) vcardData += `TITLE:${cleanRole}\r\n`;

    // ★ Magic to automatically group OS contacts
    if (allTags.length > 0) {
      vcardData += `CATEGORIES:${allTags.join(",")}\r\n`;
    }

    let wroteEmail = false;
    let wrotePhone = false;
    if (fields.length > 0) {
      const addresses = {};
      fields.forEach((f) => {
        if (!f.field_value) return;
        // Force cast to string to prevent .replace() crash when SQLite returns a numeric type
        let v = String(f.field_value);
        if (f.field_key !== "note") {
          v = v.replace(/[\r\n]+/g, " ");
          if (f.field_key !== "url") {
            v = v.replace(/([;,])/g, "\\$1");
          }
        }
        const t = (f.field_type || "other").toUpperCase();

        switch (f.field_key) {
          case "email":
            vcardData += `EMAIL;TYPE=INTERNET,${t}:${v}\r\n`;
            wroteEmail = true;
            break;
          case "phone":
            let telType = t === "OTHER" ? "VOICE" : "CELL";
            if (t === "WORK") telType = "WORK";
            else if (t === "HOME") telType = "HOME";
            else if (t === "FAX_WORK") telType = "FAX,WORK";
            else if (t === "FAX_HOME") telType = "FAX,HOME";
            else if (t === "MAIN") telType = "MAIN";
            vcardData += `TEL;TYPE=${telType}:${v}\r\n`;
            wrotePhone = true;
            break;
          case "url":
            vcardData += `URL:${v}\r\n`;
            break;
          case "note":
            const escapedV = v
              .replace(/\\/g, "\\\\")
              .replace(/,/g, "\\,")
              .replace(/;/g, "\\;")
              .replace(/\r?\n/g, "\\n");
            vcardData += `NOTE:${escapedV}\r\n`;
            break;
          case "birthday":
            const yearless = v.match(/^--(\d{2})-?(\d{2})$/);
            vcardData += yearless
              ? `BDAY;X-APPLE-OMIT-YEAR=1604:1604-${yearless[1]}-${yearless[2]}\r\n`
              : `BDAY:${v}\r\n`;
            break;
          case "anniversary":
            vcardData += `X-ANNIVERSARY:${v}\r\n`;
            break;
          case "job_title":
            // The first title is the role written above
            if (v !== cleanRole) vcardData += `TITLE:${v}\r\n`;
            break;
          case "social_x":
          case "social_facebook":
          case "social_instagram":
          case "social_line":
            let socialType = f.field_key.replace("social_", "");
            if (socialType === "x") socialType = "twitter";
            vcardData += `X-SOCIALPROFILE;type=${socialType}:${v}\r\n`;
            break;
          default:
            if (f.field_key.startsWith("addr_")) {
              const addrType = f.field_type || "home";
              const order = f.sort_order ?? 0;
              const bucketKey = `${addrType}\0${order}`;
              if (!addresses[bucketKey]) {
                addresses[bucketKey] = { type: addrType, parts: {} };
              }
              addresses[bucketKey].parts[f.field_key] = v;
            }
            break;
        }
      });
      Object.values(addresses).forEach(({ type, parts: a }) => {
        const street = a.addr_street || "";
        const city = a.addr_city || "";
        const region = a.addr_region || "";
        const postal = a.addr_postal || "";
        const country = a.addr_country || "";
        const adrType = String(type).toUpperCase() === "WORK" ? "WORK" : "HOME";
        if (street || city || region || postal || country) {
          vcardData += `ADR;TYPE=${adrType}:;;${street};${city};${region};${postal};${country}\r\n`;
        }
      });
    }

    // contact_info fallback when detail fields lack email/phone (e.g. only job_title exists)
    if (cleanContact) {
      const parts = String(contactInfo || "")
        .split(/\s+\/\s+/)
        .map((p) => p.trim())
        .filter(Boolean);
      const fallbackParts = parts.length ? parts : [String(contactInfo).trim()];
      fallbackParts.forEach((part) => {
        const v = part.replace(/[\r\n]+/g, " ").replace(/([;,])/g, "\\$1");
        if (part.includes("@")) {
          if (!wroteEmail) {
            vcardData += `EMAIL;TYPE=INTERNET:${v}\r\n`;
            wroteEmail = true;
          }
        } else if (part && !wrotePhone) {
          vcardData += `TEL;TYPE=CELL:${v}\r\n`;
          wrotePhone = true;
        }
      });
    }

    vcardData += "END:VCARD\r\n";
  });
  return vcardData;
}

function triggerVCardDownload(vcardData, filenameBase) {
  const blob = new Blob([vcardData], {
    type: "text/vcard;charset=utf-8;",
  });
  const url = URL.createObjectURL(blob);
  const dateSuffix = getLocalTimeFormatted(new Date(), "suffix");
  const a = document.createElement("a");
  a.href = url;
  a.download = `${filenameBase}_${dateSuffix}.vcf`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// 6.5 Export all to vCard
function exportVCard() {
  if (!db) return;

  // c.id, memo=Name, role=Role, contact_info=Phone/Email, parent.memo=Company/Team Name, Tag info
  let query = `SELECT c.id AS id, c.memo AS name, c.role AS role, c.contact_info AS contact_info, p.memo AS organization, c.tags AS item_tags, p.tags AS org_tags, c.created_at AS created_at FROM records c JOIN records p ON c.parent_id = p.id WHERE c.parent_id IS NOT NULL ORDER BY c.sort_order ASC, c.id ASC`;

  const values = [];
  let exportStmt;
  try {
    exportStmt = db.prepare(query);
    while (exportStmt.step()) {
      values.push(exportStmt.get());
    }
  } finally {
    if (exportStmt) exportStmt.free();
  }

  if (values.length === 0) {
    showToast(window._t("toast.no_export_data"), "⚠️", "warning");
    return;
  }

  const items = values.map((row) => ({
    id: row[0],
    name: row[1],
    role: row[2],
    contact_info: row[3],
    org: row[4],
    item_tags: row[5],
    org_tags: row[6],
    created_at: row[7],
    fields: getContactFields(row[0]),
  }));

  let filteredItems = items;
  if (currentActiveTag) {
    const activeTagRaw = currentActiveTag.replace(/^[#＃]/, "");
    filteredItems = items.filter((item) => {
      const allTags = getMergedTags(item.name, item.item_tags, item.org, item.org_tags);
      return allTags.includes(activeTagRaw);
    });
  }

  if (filteredItems.length === 0) {
    showToast(window._t("toast.no_export_data"), "⚠️", "warning");
    return;
  }

  const vcardData = generateVCardData(filteredItems);
  triggerVCardDownload(vcardData, "contacts_all");
}

// Export members with specific tags only
async function exportTagVCard(tag, dataItems) {
  if (!dataItems || dataItems.length === 0) return;
  const isConfirmed = await appConfirm(window._t("confirm.export_tag_desc", [tag, dataItems.length]), window._t("confirm.export_tag_title"));
  if (!isConfirmed) return;

  // Attach detail fields to each item
  const enrichedItems = dataItems.map((item) => ({
    ...item,
    fields: getContactFields(item.id),
  }));

  const vcardData = generateVCardData(enrichedItems);
  // 💡 Remove leading # and replace remaining forbidden characters with _ for a clean filename (e.g., contacts_Business.vcf)
  const safeTag = tag.replace(/^[#＃]/, "").replace(/[\\/:*?"<>|\r\n]/g, "_");
  triggerVCardDownload(vcardData, `contacts_${safeTag}`);
}

// --- CSV Export for QR Coder (vCard format) ---
function exportQRCoderCSV() {
  if (!db) return;
  // Required/Optional headers for QR Coder vCard type
  const headers = ["Name", "Memo", "Tags", "Last Name", "First Name", "Company", "Phone", "Email", "Address"];
  const rows = [headers];

  let stmt;
  try {
    stmt = db.prepare(
      "SELECT c.id, c.memo, p.memo, c.role, c.contact_info, c.tags, p.tags FROM records c JOIN records p ON c.parent_id = p.id WHERE c.parent_id IS NOT NULL ORDER BY c.sort_order ASC, c.id ASC",
    );
    while (stmt.step()) {
      const [id, memo, org, role, contact, itemTags, orgTags] = stmt.get();

      if (currentActiveTag) {
        const activeTagRaw = currentActiveTag.replace(/^[#＃]/, "");
        const allTags = getMergedTags(memo, itemTags, org, orgTags);

        if (!allTags.includes(activeTagRaw)) continue;
      }

      const fields = getContactFields(id);

      const name = getExportName(fields, memo);
      const company = fields.find((f) => f.field_key === "company")?.field_value || getGroupCompany(org);
      const phones = getExportContacts(fields, "phone", contact);
      const phone = phones.find((p) => !p.type.startsWith("fax"))?.value || "";
      const email = getExportContacts(fields, "email", contact)[0]?.value || "";
      const mainAddress = getMainAddress(fields).parts;
      const address = ["addr_postal", "addr_region", "addr_city", "addr_street", "addr_country"]
        .map((key) => mainAddress[key]?.field_value)
        .filter(Boolean)
        .join(" ");

      // Unify logic with vCard output to ensure inline hashtags are never missed
      const allTags = getMergedTags(memo, itemTags, org, orgTags);
      const finalTags = allTags.join(", ");

      const row = [
        memo ? memo.replace(/[#＃][^\s　,、。\.・()（）「」]+/g, "").trim() : "", // Name
        role || "", // Memo
        finalTags, // Tags
        name.family,
        name.given,
        company,
        phone,
        email,
        address
      ];
      rows.push(row);
    }
  } finally {
    if (stmt) stmt.free();
  }

  if (rows.length <= 1) {
    showToast(window._t("toast.no_export_data"), "⚠️", "warning");
    return;
  }

  const csv = rows
    .map((r) => r.map((v) => sanitizeCsvCell(v)).join(","))
    .join("\r\n");

  let baseName = "qrcoder_vcard";
  if (currentActiveTag) {
    const safeTag = currentActiveTag.replace(/^[#＃]/, "").replace(/[\\/:*?"<>|\r\n]/g, "_");
    baseName += `_${safeTag}`;
  }
  downloadCSVFile(csv, baseName);
  showToast(
    window._t("toast.qrcoder_csv", rows.length - 1),
    '<span class="text-emerald-400">✔</span>',
  );
}

// 7. CSV Import
async function importCSV(event) {
  const file = event.target.files[0];
  const inputElement = event.target; // Backup synchronously
  if (!file) return;

  // Warn and prevent crash if exceeding 5MB (5 * 1024 * 1024 bytes)
  if (file.size > 5242880) {
    await appAlert(window._t("error.file_too_large_5"), window._t("error.fatal_title"));
    inputElement.value = "";
    return;
  }

  const reader = new FileReader();
  reader.onload = function (e) {
    pendingCSVBuffer = e.target.result; // Save ArrayBuffer
    showCSVModal();
    inputElement.value = "";
  };
  reader.onerror = function () {
    showToast(
      window._t("error.file_read_fail"),
      "⚠️",
      "error",
    );
    inputElement.value = "";
  };
  reader.readAsArrayBuffer(file); // Read as ArrayBuffer
}

// Show CSV mapping modal
function showCSVModal() {
  const modal = document.getElementById("csv-mapping-modal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  lockScroll();
  toggleMainUI(true);
  updateCSVPreview(); // Initial rendering of preview and mapping

  setTimeout(() => {
    const firstInput = document.getElementById("map-date");
    if (firstInput) firstInput.focus();
  }, 100);
}

// Update CSV preview and mapping (also called when character encoding changes)
function updateCSVPreview() {
  if (!pendingCSVBuffer) return;

  const encoding = document.getElementById("csv-encoding").value;
  const previewBody = document.getElementById("csv-preview-body");

  try {
    const decoder = new TextDecoder(encoding, { fatal: true });
    const text = decoder.decode(pendingCSVBuffer);

    pendingCSVData = []; // Update global variable
    let currentLine = [];
    let inQuotes = false;
    let cellStart = 0;
    let hasEscapedQuote = false;

    const extractCSVCell = (str, start, end, hasEscaped) => {
      let cell = str.substring(start, end);
      if (cell.length >= 2 && cell.startsWith('"') && cell.endsWith('"')) {
        cell = cell.substring(1, cell.length - 1);
      }
      if (hasEscaped) {
        cell = cell.replace(/""/g, '"');
      }
      return cell;
    };

    if (text.length > 0 && text.charCodeAt(0) === 0xfeff) {
      cellStart = 1;
    }

    for (let i = cellStart; i < text.length; i++) {
      const char = text[i];
      const nextChar = text[i + 1];

      if (char === '"' && nextChar === '"') {
        hasEscapedQuote = true;
        i++; // Skip escaped quotes
      } else if (char === '"') {
        inQuotes = !inQuotes;
      } else if (char === "," && !inQuotes) {
        currentLine.push(extractCSVCell(text, cellStart, i, hasEscapedQuote));
        cellStart = i + 1;
        hasEscapedQuote = false;
      } else if ((char === "\n" || char === "\r") && !inQuotes) {
        let lineEnd = i;
        if (char === "\r" && nextChar === "\n") i++; // Support for \r\n

        currentLine.push(
          extractCSVCell(text, cellStart, lineEnd, hasEscapedQuote),
        );
        pendingCSVData.push(currentLine);
        currentLine = [];
        cellStart = i + 1;
        hasEscapedQuote = false;
      }
    }

    // Push last cell
    if (cellStart <= text.length) {
      currentLine.push(
        extractCSVCell(text, cellStart, text.length, hasEscapedQuote),
      );
      pendingCSVData.push(currentLine);
    }

    // Ignore empty line at end
    if (
      pendingCSVData.length > 0 &&
      pendingCSVData[pendingCSVData.length - 1].length === 1 &&
      pendingCSVData[pendingCSVData.length - 1][0].trim() === ""
    ) {
      pendingCSVData.pop();
    }

    // Automatically detect if it's a QR Coder history CSV
    if (pendingCSVData.length > 0) {
      const headers = pendingCSVData[0].map(h => String(h || "").trim());
      const isQrHistory = headers.includes("QR ID") && headers.includes("Data Content");
      if (isQrHistory) {
        const dataRows = pendingCSVData.slice(1);
        closeCSVModal(); // Evacuate data first before closing mapping modal
        executeQRCoderHistoryImport(dataRows, headers);
        return;
      }
    }

  } catch (e) {
    pendingCSVData = []; // Clear data on error
    const unselectedHtml = `<option value="-1">${window._t("label.unselected")}</option>`;
    document.getElementById("map-date").innerHTML = unselectedHtml;
    if (document.getElementById("map-role"))
      document.getElementById("map-role").innerHTML = unselectedHtml;
    document.getElementById("map-memo").innerHTML = unselectedHtml;
    document.getElementById("map-contact").innerHTML = unselectedHtml;
    const previewHead = document.getElementById("csv-preview-head");
    if (previewHead) previewHead.innerHTML = "";
    previewBody.innerHTML = `<tr><td colspan="99" class="p-4 text-center text-red-500">${window._t("error.decode_fail", escapeHtml(encoding))}</td></tr>`;
    return;
  }

  // --- UI Update ---
  const mapDate = document.getElementById("map-date");
  const mapRole = document.getElementById("map-role");
  const mapMemo = document.getElementById("map-memo");
  const mapContact = document.getElementById("map-contact");

  const maxCols = Math.min(
    50,
    pendingCSVData.reduce((max, row) => Math.max(max, row.length), 0),
  );
  const firstRow = pendingCSVData.length > 0 ? pendingCSVData[0] : [];

  let optionsHtml = `<option value="-1">${window._t("label.unselected")}</option>`;
  for (let i = 0; i < maxCols; i++) {
    const sample =
      firstRow[i] !== undefined ? firstRow[i].substring(0, 15) : "";
    optionsHtml += `<option value="${i}">${window._t("label.column")} ${i + 1} (${escapeHtml(sample)})</option>`;
  }

  const oldVals = {
    date: mapDate.value,
    role: mapRole ? mapRole.value : "-1",
    memo: mapMemo.value,
    contact: mapContact.value,
  };
  mapDate.innerHTML = optionsHtml;
  if (mapRole) mapRole.innerHTML = optionsHtml;
  mapMemo.innerHTML = optionsHtml;
  mapContact.innerHTML = optionsHtml;
  mapDate.value = oldVals.date;
  if (mapRole) mapRole.value = oldVals.role;
  mapMemo.value = oldVals.memo;
  mapContact.value = oldVals.contact;

  // Date and role are optional, so do not arbitrarily assign them even if there are many columns
  if (mapMemo.selectedIndex < 1 && maxCols >= 1) mapMemo.value = "0"; // Column 1 is typically the name
  if (mapContact.selectedIndex < 1 && maxCols >= 2) mapContact.value = "1"; // Set column 2 to contact

  renderCSVPreview();
}

function renderCSVPreview() {
  const previewHead = document.getElementById("csv-preview-head");
  const previewBody = document.getElementById("csv-preview-body");
  if (!previewHead || !previewBody || pendingCSVData.length === 0) return;

  const mapDate = parseInt(document.getElementById("map-date").value, 10);
  const mapRole = document.getElementById("map-role")
    ? parseInt(document.getElementById("map-role").value, 10)
    : -1;
  const mapMemo = parseInt(document.getElementById("map-memo").value, 10);
  const mapContact = parseInt(document.getElementById("map-contact").value, 10);

  const maxCols = Math.min(
    50,
    pendingCSVData.reduce((max, row) => Math.max(max, row.length), 0),
  );

  // Build header
  let thHtml = `<th class="px-3 py-2 w-8 text-center border-r border-gray-200">${window._t("label.row")}</th>`;
  for (let i = 0; i < maxCols; i++) {
    let label = "";
    let badgeClass = "bg-slate-200 text-slate-500";
    if (i === mapDate) {
      label = window._t("label.date");
      badgeClass = "bg-primary-100 text-primary-hover";
    } else if (i === mapRole) {
      label = window._t("label.role_title");
      badgeClass = "bg-primary-100 text-primary-hover";
    } else if (i === mapMemo) {
      label = window._t("label.memo");
      badgeClass = "bg-primary-100 text-primary-hover";
    } else if (i === mapContact) {
      label = window._t("label.contact");
      badgeClass = "bg-primary-100 text-primary-hover";
    }

    if (label) {
      thHtml += `<th class="px-3 py-2"><span class="px-2 py-0.5 rounded text-[10px] font-bold ${badgeClass}">${label}</span></th>`;
    } else {
      thHtml += `<th class="px-3 py-2"><span class="px-2 py-0.5 rounded text-[10px] font-medium ${badgeClass}">${window._t("label.column")} ${i + 1}</span></th>`;
    }
  }
  previewHead.innerHTML = `<tr>${thHtml}</tr>`;

  // Build preview (Perform HTML escape for safety)
  previewBody.innerHTML = "";
  const skipRowsInput = document.getElementById("csv-skip-rows");
  const skipRows = skipRowsInput
    ? Math.max(0, parseInt(skipRowsInput.value, 10) || 0)
    : 0;
  const previewRows = pendingCSVData.slice(skipRows, skipRows + 4); // Preview the first 4 lines taking skipped lines into account
  previewRows.forEach((row, rowIndex) => {
    const tr = document.createElement("tr");
    tr.className = rowIndex === 0 ? "bg-slate-50" : "bg-white";
    let tdHtml = `<td class="px-3 py-2 font-bold text-slate-400 border-r border-slate-200 w-8 text-center">${skipRows + rowIndex + 1}</td>`;
    for (let i = 0; i < maxCols; i++) {
      const val = row[i] !== undefined ? row[i] : "";
      // Truncate excessively long strings and allow checking the full text via title attribute
      const displayVal = val.length > 20 ? val.substring(0, 20) + "..." : val;

      // Highlight mapped columns
      let highlightClass = "";
      if (i === mapDate || i === mapRole || i === mapMemo || i === mapContact) {
        highlightClass = "text-slate-900 font-medium bg-slate-50/50";
      }

      tdHtml += `<td class="px-3 py-2 ${highlightClass}" title="${escapeHtml(val)}">
             <div class="truncate max-w-[150px]">${escapeHtml(displayVal)}</div>
           </td>`;
    }
    tr.innerHTML = tdHtml;
    previewBody.appendChild(tr);
  });
}

function closeCSVModal() {
  const modal = document.getElementById("csv-mapping-modal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
  unlockScroll();
  toggleMainUI(false);
  pendingCSVData = [];
  pendingCSVBuffer = null;
}

async function executeCSVImport() {
  const mapDate = parseInt(document.getElementById("map-date").value, 10);
  const mapRoleEl = document.getElementById("map-role");
  const mapRole = mapRoleEl ? parseInt(mapRoleEl.value, 10) : -1;
  const mapMemo = parseInt(document.getElementById("map-memo").value, 10);
  const mapContact = parseInt(document.getElementById("map-contact").value, 10);
  const skipRows =
    parseInt(document.getElementById("csv-skip-rows").value, 10) || 0;

  if (mapMemo === -1 && mapContact === -1) {
    showToast(
      window._t("error.select_column"),
      "⚠️",
      "warning",
    );
    return;
  }

  // Save pendingCSVData aside since closing the modal clears it
  const dataToImport = [...pendingCSVData];

  closeCSVModal();

  let successCount = 0;
  let skipCount = 0;
  let insertStmt = null;
  let checkStmt = null;

  const startIndex = Math.max(0, skipRows);
  const MAX_IMPORT_ROWS = 3000;
  const rowsToProcess = dataToImport.length - startIndex;

  if (rowsToProcess > MAX_IMPORT_ROWS) {
    await appAlert(window._t("alert.too_many_rows", [rowsToProcess, MAX_IMPORT_ROWS]), window._t("error.warning_title"));
  }
  const endIndex = Math.min(
    dataToImport.length,
    startIndex + MAX_IMPORT_ROWS,
  );

  db.run("BEGIN TRANSACTION;");
  try {
    db.run("INSERT INTO records (memo, contact_info) VALUES (?, ?)", [
      window._t("label.csv_import"),
      null,
    ]);
    const parentRes = db.exec("SELECT last_insert_rowid()");
    const parentId = parentRes[0]?.values?.[0]?.[0];
    if (!parentId) throw new Error("親IDの取得に失敗しました");

    try {
      insertStmt = db.prepare(
        "INSERT INTO records (parent_id, memo, contact_info, created_at, role) VALUES (?, ?, ?, ?, ?)",
      );
      checkStmt = db.prepare(
        // Two people may share a name: without an email or phone, the role must match too
        "SELECT 1 FROM records WHERE memo = ?1 AND IFNULL(contact_info, '') = ?2 AND (?2 <> '' OR IFNULL(role, '') = ?3) LIMIT 1",
      );
    } catch (e) {
      console.warn("Failed to prepare the import SQL", e);
    }

    for (let i = startIndex; i < endIndex; i++) {
      const cols = dataToImport[i];
      if (cols.length === 0 || cols.every((c) => c === undefined || c === null || !c.toString().trim())) continue;

      const dateStr =
        mapDate !== -1 && cols[mapDate] !== undefined
          ? cols[mapDate].trim()
          : "";
      const roleStr =
        mapRole !== -1 && cols[mapRole] !== undefined
          ? cols[mapRole].trim()
          : "";
      const memo =
        mapMemo !== -1 && cols[mapMemo] !== undefined
          ? cols[mapMemo].trim()
          : "";
      const contactInfo =
        mapContact !== -1 && cols[mapContact] !== undefined
          ? cols[mapContact].trim()
          : "";

      // OK if either Name (memo) or Contact Info (contactInfo) is filled
      if (memo !== "" || contactInfo !== "") {
        if (checkStmt) {
          checkStmt.bind([memo, contactInfo, roleStr]);
          if (checkStmt.step()) {
            checkStmt.reset();
            skipCount++;
            continue; // Skip because it's a duplicate!
          }
          checkStmt.reset();
        }

        let parsedDate = new Date(dateStr);
        // 💡 Fix: Extract only the date part to prevent Safari from crashing on timestamped data
        const dateMatch = dateStr ? dateStr.trim().match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/) : null;
        if (dateMatch) {
          parsedDate = new Date(
            parseInt(dateMatch[1], 10),
            parseInt(dateMatch[2], 10) - 1,
            parseInt(dateMatch[3], 10),
          );
        }

        let finalDateStr = "";
        if (dateStr && !isNaN(parsedDate.getTime())) {
          // Manually stringify in local time to prevent date shift caused by timezones
          finalDateStr = getLocalTimeFormatted(parsedDate, "dateOnly");
        } else {
          finalDateStr = getLocalTimeFormatted(new Date(), "dateOnly");
        }

        if (insertStmt) {
          try {
            insertStmt.run([
              parentId,
              memo,
              contactInfo,
              finalDateStr,
              roleStr,
            ]);
            successCount++;
          } catch (e) {
            console.warn(e);
          }
        }
      }
    }

    if (successCount === 0) {
      db.run("DELETE FROM records WHERE id = ?", [parentId]);
    }

    db.run("COMMIT;");

    // Nothing was added when every row was a duplicate, so keep the clean state
    if (successCount > 0) {
      setDirty(true);

      // Keep imported blocks collapsed initially (for better readability)
      collapsedBlocks.add(parentId);

      // Clear filters to prevent imported data from disappearing
      currentActiveTag = null;
    }

    const msg =
      window._t("toast.import", successCount) +
      (skipCount > 0 ? window._t("toast.skipped_dup", skipCount) : "");
    showToast(msg, '<span class="text-emerald-400">✨</span>');
  } catch (err) {
    db.run("ROLLBACK;");
    showToast(window._t("error.import_fail"), "⚠️", "error");
    console.error(err);
  } finally {
    if (insertStmt) insertStmt.free();
    if (checkStmt) checkStmt.free();
  }
  renderData();
}

// --- Merge processing for QR Coder history CSV ---
async function executeQRCoderHistoryImport(data, headers) {
  const isConfirmed = await appConfirm(window._t("confirm.qr_history_import", data.length), window._t("confirm.title"));
  if (!isConfirmed) {
    pendingCSVData = [];
    pendingCSVBuffer = null;
    return;
  }

  const idxName = headers.indexOf("Name");
  const idxType = headers.indexOf("Type");
  const idxDate = headers.indexOf("Created At");
  const idxContent = headers.indexOf("Data Content");
  const idxTags = headers.indexOf("Tags");

  if (idxName === -1) {
    showToast(window._t("error.import_fail"), "⚠️", "error");
    return;
  }

  let matchCount = 0;
  db.run("BEGIN TRANSACTION;");
  let findStmt = null;

  try {
    // Search for exact name match (Comparing base names without spaces/hashtags is safer, but directly comparing with memo here for speed)
    findStmt = db.prepare("SELECT id, tags FROM records WHERE parent_id IS NOT NULL AND memo = ?");

    for (const row of data) {
      const name = row[idxName];
      if (!name) continue;

      findStmt.bind([name]);
      const matches = [];
      while (findStmt.step()) {
        matches.push(findStmt.get());
      }
      findStmt.reset();

      if (matches.length > 0) {
        const parsedDate = row[idxDate] ? new Date(row[idxDate]) : null;
        const date = parsedDate && !isNaN(parsedDate) ? parsedDate.toLocaleDateString() : '';
        const type = row[idxType] || 'QR';
        const content = row[idxContent] || '';
        const historyText = `[QR Coder: ${type}] ${date} - ${content}`;
        const additionalTags = row[idxTags] ? row[idxTags].split(',').map(t => t.trim()).filter(Boolean) : [];

        for (const match of matches) {
          const recId = match[0];
          const existingTags = match[1] ? match[1].split(/[,、\s]+/).map(t => t.trim()).filter(Boolean) : [];

          // Append history to memo
          const fields = getContactFields(recId);
          const existingNote = fields.find(f => f.field_key === "note");
          let newNoteText = historyText;

          if (existingNote && existingNote.field_value) {
            if (fields.some((f) => f.field_key === "note" && String(f.field_value).includes(historyText))) continue;
            newNoteText = existingNote.field_value + "\n\n" + historyText;
          }

          replaceContactField(recId, existingNote, "note", newNoteText);

          // Merge tags (change tag names depending on language)
          const exportTag = window._t("tag.qr_exported");
          const mergedTags = [...new Set([...existingTags, ...additionalTags, exportTag])];
          db.run("UPDATE records SET tags = ? WHERE id = ?", [mergedTags.join(', '), recId]);

          matchCount++;
        }
      }
    }
    db.run("COMMIT;");
    if (matchCount > 0) setDirty(true);
    showToast(window._t("toast.qr_history_merged", matchCount), '✨');
    renderData();
  } catch (err) {
    db.run("ROLLBACK;");
    console.error(err);
    showToast(window._t("error.import_fail"), "⚠️", "error");
  } finally {
    if (findStmt) findStmt.free();
    pendingCSVData = [];
    pendingCSVBuffer = null;
  }
}

// 8. Prompt copy feature for AI integration (BYO-AI approach)
function copyAIPrompt() {
  const promptText = window._t("prompt.ai_format");

  navigator.clipboard
    .writeText(promptText)
    .then(() => {
      showToast(window._t("toast.prompt_copied"), "📋");
    })
    .catch((err) => {
      console.error("Failed to copy", err);
    });
}

// 8.5 Feature to copy data list in Markdown format
function copyAsMarkdown() {
  if (!db) return;
  const res = db.exec(
    "SELECT c.memo, p.memo, c.role, c.contact_info, c.tags, p.tags FROM records c JOIN records p ON c.parent_id = p.id WHERE c.parent_id IS NOT NULL ORDER BY c.sort_order ASC, c.id ASC",
  );
  if (res.length === 0) {
    showToast(window._t("toast.no_copy_data"), "⚠️", "warning");
    return;
  }

  let md = window._t("export.md_title");
  let count = 0;
  res[0].values.forEach(([name, org, role, contact, itemTags, orgTags]) => {
    if (currentActiveTag) {
      const activeTagRaw = currentActiveTag.replace(/^[#＃]/, "");
      const allTags = getMergedTags(name, itemTags, org, orgTags);

      if (!allTags.includes(activeTagRaw)) return;
    }

    const safeOrg = org || window._t("export.unnamed");
    md += `- **${name || window._t("export.unnamed")}** (${safeOrg} / ${role || window._t("label.no_role")}) - ${contact || window._t("label.no_contact")}\n`;
    count++;
  });

  if (count === 0) {
    showToast(window._t("toast.no_copy_data"), "⚠️", "warning");
    return;
  }

  navigator.clipboard
    .writeText(md)
    .then(() => {
      showToast(window._t("toast.md_copied"), "📋");
    })
    .catch((err) => console.error("Failed to copy", err));
}

// --- Contact Detail Edit Modal ---
const DETAIL_FIELD_MAP = {
  "detail-family-name": "family_name",
  "detail-given-name": "given_name",
  "detail-family-yomi": "family_name_yomi",
  "detail-given-yomi": "given_name_yomi",
  "detail-nickname": "nickname",
  "detail-company": "company",
  "detail-department": "department",
  "detail-job-title": "job_title",
  "detail-addr-postal": "addr_postal",
  "detail-addr-region": "addr_region",
  "detail-addr-city": "addr_city",
  "detail-addr-street": "addr_street",
  "detail-addr-country": "addr_country",
  "detail-social-line": "social_line",
  "detail-social-x": "social_x",
  "detail-social-ig": "social_instagram",
  "detail-url": "url",
  "detail-birthday": "birthday",
  "detail-note": "note",
};

// The stored field a dialog input shows. The rest of the contact is kept as it is on save
function findDetailField(fields, fieldKey) {
  return fieldKey.startsWith("addr_")
    ? getMainAddress(fields).parts[fieldKey]
    : fields.find((f) => f.field_key === fieldKey);
}

function showContactDetail(recordId) {
  preDetailActiveElement = document.activeElement;
  const modal = document.getElementById("contact-detail-modal");
  document.getElementById("detail-record-id").value = recordId;

  // Show name in title
  let name = "";
  let stmt;
  try {
    stmt = db.prepare("SELECT memo FROM records WHERE id = ?");
    stmt.bind([recordId]);
    if (stmt.step()) name = stmt.get()[0] || "";
  } finally {
    if (stmt) stmt.free();
  }
  document.getElementById("detail-modal-title").textContent =
    name || window._t("detail.title");

  let orgName = "";
  let pStmt;
  try {
    pStmt = db.prepare(
      "SELECT p.memo FROM records c JOIN records p ON c.parent_id = p.id WHERE c.id = ?",
    );
    pStmt.bind([recordId]);
    if (pStmt.step()) orgName = pStmt.get()[0] || "";
  } catch (e) {
  } finally {
    if (pStmt) pStmt.free();
  }

  const companyInput = document.getElementById("detail-company");
  if (companyInput) {
    companyInput.placeholder = orgName ? window._t("placeholder.auto_org", orgName) : window._t("placeholder.company");
  }

  const fields = getContactFields(recordId);

  for (const [elId, fieldKey] of Object.entries(DETAIL_FIELD_MAP)) {
    const el = document.getElementById(elId);
    if (!el) continue;
    const f = findDetailField(fields, fieldKey);
    if (fieldKey === "birthday") {
      const raw = f?.field_value || "";
      const normalized = normalizeBirthdayForInput(raw);
      el.value = normalized;
      if (raw && !normalized) el.dataset.preserveValue = raw;
      else delete el.dataset.preserveValue;
      continue;
    }
    el.value = f?.field_value || "";
  }

  // Get main data from records table (entered in the list)
  let mainContactInfo = "";
  let mainRole = "";
  let stmtSync;
  try {
    stmtSync = db.prepare(
      "SELECT contact_info, role FROM records WHERE id = ?",
    );
    stmtSync.bind([recordId]);
    if (stmtSync.step()) {
      const row = stmtSync.get();
      mainContactInfo = row[0] || "";
      mainRole = row[1] || "";
    }
  } finally {
    if (stmtSync) stmtSync.free();
  }

  // Sync role/job title
  const roleEl = document.getElementById("detail-job-title");
  if (!roleEl.value && mainRole) {
    roleEl.value = mainRole;
  }

  const fNameEl = document.getElementById("detail-family-name");
  const gNameEl = document.getElementById("detail-given-name");

  // Auto-split only if both names empty; strip hashtags; respect UI language order
  if (!fNameEl.value && !gNameEl.value && name) {
    const split = splitDisplayName(name);
    fNameEl.value = split.family;
    gNameEl.value = split.given;
  }

  // Construct multiple lines for phone number
  const phonesContainer = document.getElementById("detail-phones");
  phonesContainer.innerHTML = "";
  const phones = fields.filter((f) => f.field_key === "phone");
  const emails = fields.filter((f) => f.field_key === "email");

  // Contact Sync (If no detail data exists, auto-categorize and set main data)
  if (phones.length === 0 && emails.length === 0 && mainContactInfo) {
    // Split and import 'Email / Phone' format of Smart Paste
    const parts = mainContactInfo.split(/\s+\/\s+/);
    parts.forEach(part => {
      const cleanPart = part.trim();
      if (cleanPart.includes("@")) {
        emails.push({ field_value: cleanPart, field_type: "work" });
      } else if (cleanPart) {
        phones.push({ field_value: cleanPart, field_type: "mobile" });
      }
    });
  }

  if (phones.length === 0)
    addDetailPhoneRow("", "mobile", false); // At least 1 line
  else phones.forEach((p) => addDetailPhoneRow(p.field_value, p.field_type, false));

  // Construct multiple lines for email
  const emailsContainer = document.getElementById("detail-emails");
  emailsContainer.innerHTML = "";
  if (emails.length === 0) addDetailEmailRow("", "work", false);
  else emails.forEach((e) => addDetailEmailRow(e.field_value, e.field_type, false));

  modal.classList.remove("hidden");
  modal.classList.add("flex");
  lockScroll();
  toggleMainUI(true);

  setTimeout(() => {
    const firstInput = document.getElementById("detail-family-name");
    if (firstInput) firstInput.focus();
  }, 100);

  originalDetailDataSnapshot = JSON.stringify(getDetailFormData());
  originalDetailName = [fNameEl.value.trim(), gNameEl.value.trim()].join("\n");
}

function getDetailFormData() {
  const data = [];
  const elements = document.querySelectorAll("#contact-detail-modal input, #contact-detail-modal select, #contact-detail-modal textarea");
  for (const el of elements) {
    data.push(el.value);
  }
  return data;
}

function hasUnsavedDetail() {
  const modal = document.getElementById("contact-detail-modal");
  return (
    !!modal &&
    !modal.classList.contains("hidden") &&
    !!originalDetailDataSnapshot &&
    originalDetailDataSnapshot !== JSON.stringify(getDetailFormData())
  );
}

async function closeContactDetail(checkChanges = true) {
  if (checkChanges) {
    const currentDataSnapshot = JSON.stringify(getDetailFormData());
    if (originalDetailDataSnapshot && originalDetailDataSnapshot !== currentDataSnapshot) {
      const isConfirmed = await appConfirm(window._t("alert.unsaved_changes"), window._t("confirm.title"));
      if (!isConfirmed) return; // Do not close if canceled
    }
  }

  const modal = document.getElementById("contact-detail-modal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
  unlockScroll();
  toggleMainUI(false);
  if (preDetailActiveElement) {
    preDetailActiveElement.focus();
    preDetailActiveElement = null;
  }
}

function addDetailPhoneRow(value = "", type = "mobile", autoFocus = true) {
  const container = document.getElementById("detail-phones");
  const row = document.createElement("div");
  row.className = "flex items-center gap-2";
  const safeType = [
    "mobile",
    "work",
    "home",
    "fax_work",
    "fax_home",
    "other",
  ].includes(type)
    ? type
    : "other";
  row.innerHTML = `
    <select class="detail-phone-type bg-slate-50 border border-slate-200 text-slate-700 rounded px-2 py-1.5 text-base sm:text-xs outline-none w-28 sm:w-24 shrink-0">
      <option value="mobile" ${safeType === "mobile" ? "selected" : ""}>${window._t("opt.mobile")}</option>
      <option value="work" ${safeType === "work" ? "selected" : ""}>${window._t("opt.work")}</option>
      <option value="home" ${safeType === "home" ? "selected" : ""}>${window._t("opt.home")}</option>
      <option value="fax_work" ${safeType === "fax_work" ? "selected" : ""}>${window._t("opt.fax_work")}</option>
      <option value="fax_home" ${safeType === "fax_home" ? "selected" : ""}>${window._t("opt.fax_home")}</option>
      <option value="other" ${safeType === "other" ? "selected" : ""}>${window._t("opt.other")}</option>
    </select>
    <input type="tel" autocomplete="off" value="${escapeHtml(value)}" placeholder="${window._t("placeholder.phone_sample")}" class="detail-phone-value flex-1 bg-slate-50 border border-slate-200 text-slate-900 rounded px-2.5 py-1.5 text-base sm:text-sm outline-none focus:border-primary">
    <button type="button" onclick="this.parentElement.remove()" class="text-slate-300 hover:text-red-500 text-lg leading-none cursor-pointer">&times;</button>
  `;
  container.appendChild(row);

  if (autoFocus) {
    requestAnimationFrame(() => {
      row.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      const input = row.querySelector('input');
      if (input) input.focus();
    });
  }
}

function addDetailEmailRow(value = "", type = "work", autoFocus = true) {
  const container = document.getElementById("detail-emails");
  const row = document.createElement("div");
  row.className = "flex items-center gap-2";
  row.innerHTML = `
    <select class="detail-email-type bg-slate-50 border border-slate-200 text-slate-700 rounded px-2 py-1.5 text-base sm:text-xs outline-none w-24 sm:w-20 shrink-0">
      <option value="work" ${type === "work" ? "selected" : ""}>${window._t("opt.work2")}</option>
      <option value="home" ${type === "home" ? "selected" : ""}>${window._t("opt.personal")}</option>
      <option value="other" ${type === "other" ? "selected" : ""}>${window._t("opt.other")}</option>
    </select>
    <input type="email" autocomplete="off" value="${escapeHtml(value)}" placeholder="${window._t("placeholder.email_sample")}" class="detail-email-value flex-1 bg-slate-50 border border-slate-200 text-slate-900 rounded px-2.5 py-1.5 text-base sm:text-sm outline-none focus:border-primary">
    <button type="button" onclick="this.parentElement.remove()" class="text-slate-300 hover:text-red-500 text-lg leading-none cursor-pointer">&times;</button>
  `;
  container.appendChild(row);

  if (autoFocus) {
    requestAnimationFrame(() => {
      row.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      const input = row.querySelector('input');
      if (input) input.focus();
    });
  }
}

let isSavingDetail = false;

function saveContactDetail() {
  if (isSavingDetail) return;

  // 🎯 Add: Blur any currently focused element to commit and restore its value
  const activeEl = document.activeElement;
  if (activeEl && typeof activeEl.blur === 'function' && activeEl.closest('#contact-detail-modal')) {
    activeEl.blur();
  }

  const currentDataSnapshot = JSON.stringify(getDetailFormData());
  if (originalDetailDataSnapshot === currentDataSnapshot) {
    closeContactDetail();
    return;
  }

  isSavingDetail = true;
  db.run("BEGIN TRANSACTION;"); // 🔴 Start Transaction

  try {

    const recordId = parseInt(
      document.getElementById("detail-record-id").value,
      10,
    );
    if (!recordId || !db) throw new Error("Invalid ID or DB");

    // Change only the fields the dialog showed; second notes, titles, URLs and addresses stay
    const before = getContactFields(recordId);
    const mainAddress = getMainAddress(before);
    for (const [elId, fieldKey] of Object.entries(DETAIL_FIELD_MAP)) {
      const el = document.getElementById(elId);
      if (!el) continue;
      let val = el.value?.trim();
      if (fieldKey === "birthday" && !val && el.dataset.preserveValue) {
        val = el.dataset.preserveValue;
      }
      const shown = findDetailField(before, fieldKey);
      if (fieldKey.startsWith("addr_")) {
        replaceContactField(recordId, shown, fieldKey, val, mainAddress.type, mainAddress.order);
      } else {
        replaceContactField(recordId, shown, fieldKey, val);
      }
    }

    db.run("DELETE FROM contact_fields WHERE record_id = ? AND field_key IN ('phone', 'email')", [
      recordId,
    ]);

    // Save phone number
    const phoneRows = document.querySelectorAll("#detail-phones > div");
    phoneRows.forEach((row, i) => {
      const val = row.querySelector(".detail-phone-value")?.value?.trim();
      const type = row.querySelector(".detail-phone-type")?.value || "mobile";
      if (val) setContactField(recordId, "phone", val, type, i);
    });

    // Save email
    const emailRows = document.querySelectorAll("#detail-emails > div");
    emailRows.forEach((row, i) => {
      const val = row.querySelector(".detail-email-value")?.value?.trim();
      const type = row.querySelector(".detail-email-type")?.value || "work";
      if (val) setContactField(recordId, "email", val, type, i);
    });

    // Update records.contact_info too (Sync main contact info)
    const firstPhone = document
      .querySelector("#detail-phones .detail-phone-value")
      ?.value?.trim();
    const firstEmail = document
      .querySelector("#detail-emails .detail-email-value")
      ?.value?.trim();
    const mainContact = firstEmail || firstPhone || null;
    db.run("UPDATE records SET contact_info = ? WHERE id = ?", [mainContact, recordId]);

    // Sync records.role as well
    const jobTitle = document.getElementById("detail-job-title")?.value?.trim();
    db.run("UPDATE records SET role = ? WHERE id = ?", [jobTitle || null, recordId]);

    // Sync display name; keep inline hashtags from the previous memo
    const familyName =
      document.getElementById("detail-family-name")?.value?.trim() || "";
    const givenName =
      document.getElementById("detail-given-name")?.value?.trim() || "";
    let previousMemo = "";
    let memoStmt;
    try {
      memoStmt = db.prepare("SELECT memo FROM records WHERE id = ?");
      memoStmt.bind([recordId]);
      if (memoStmt.step()) previousMemo = memoStmt.get()[0] || "";
    } finally {
      if (memoStmt) memoStmt.free();
    }
    const baseName = composeDisplayName(familyName, givenName);
    const keptTags = extractHashtags(previousMemo);
    // The list may hold a newer display name than the name fields; rebuild it only when they were edited
    const isNameEdited = [familyName, givenName].join("\n") !== originalDetailName;
    const fullName = isNameEdited
      ? [baseName, ...keptTags].filter(Boolean).join(" ").trim()
      : previousMemo;
    db.run("UPDATE records SET memo = ? WHERE id = ?", [fullName || null, recordId]);

    db.run("COMMIT;"); // 🔴 Commit only if all succeed
    setDirty(true);
    closeContactDetail(false);
    renderData();
    showToast(window._t("toast.detail_saved"), '<span class="text-emerald-400">✔</span>');

  } catch (e) {
    db.run("ROLLBACK;"); // 🔴 Revert to original state on failure
    console.error("Failed to save contact details:", e);
    showToast(window._t("error.detail_save_fail"), "⚠️", "error");
  } finally {
    isSavingDetail = false;
  }
}

// --- vcf File Input Handler ---
function handleVCFInput(event) {
  const file = event.target.files[0];
  if (!file) return;
  importVCardFile(file);
  event.target.value = "";
}

// --- CSV Export for General Platforms (Google/Outlook) ---
function exportPlatformCSV(platform) {
  if (!db) return;
  const isGoogle = platform === "google";
  const map = isGoogle ? PLATFORM_MAPS.google_csv : PLATFORM_MAPS.outlook_csv;
  const headers = Object.keys(map);
  const rows = [headers];

  let stmt;
  try {
    stmt = db.prepare(
      "SELECT c.id, c.memo, p.memo, c.role, c.contact_info, c.tags, p.tags FROM records c JOIN records p ON c.parent_id = p.id WHERE c.parent_id IS NOT NULL ORDER BY c.sort_order ASC, c.id ASC",
    );
    while (stmt.step()) {
      const [id, memo, org, role, contact, itemTags, orgTags] = stmt.get();

      if (currentActiveTag) {
        const activeTagRaw = currentActiveTag.replace(/^[#＃]/, "");
        const allTags = getMergedTags(memo, itemTags, org, orgTags);

        if (!allTags.includes(activeTagRaw)) continue;
      }

      const fields = getContactFields(id);
      const name = getExportName(fields, memo);
      const isFax = (type) => type.startsWith("fax");
      // Give each contact the column of its own type first, then an empty column. Outlook names its
      // columns, so a fax number never goes into a voice column there
      const assign = (key, contacts) => {
        const columns = headers.filter((h) => map[h].key === key);
        const values = {};
        const rest = contacts.filter((c) => {
          const column = columns.find((h) => map[h].type === c.type && !values[h]);
          if (column) values[column] = c.value;
          return !column;
        });
        rest.forEach((c) => {
          const column = columns.find(
            (h) => !values[h] && (isGoogle || isFax(map[h].type) === isFax(c.type)),
          );
          if (column) values[column] = c.value;
        });
        return values;
      };
      const contactValues = {
        ...assign("email", getExportContacts(fields, "email", contact)),
        ...assign("phone", getExportContacts(fields, "phone", contact)),
      };
      // An address is one unit: never fill one column set from two addresses
      const addresses = getContactAddresses(fields);
      const addressOf = {};
      ["work", "home"].forEach((type) => {
        const index = addresses.findIndex((x) => x.type === type);
        if (index !== -1) addressOf[type] = addresses.splice(index, 1)[0];
      });
      if (isGoogle) {
        ["work", "home"].forEach((type) => {
          if (!addressOf[type]) addressOf[type] = addresses.shift();
        });
      }
      const valuesOf = (key) =>
        fields.filter((f) => f.field_key === key && f.field_value).map((f) => String(f.field_value));

      const row = headers.map((h) => {
        const { key, type } = map[h];
        if (key === "email" || key === "phone") return contactValues[h] || "";
        if (key.startsWith("addr_")) return addressOf[type]?.parts[key]?.field_value || "";
        if (key === "family_name") return name.family;
        if (key === "given_name") return name.given;
        if (key === "note") return valuesOf(key).join("\n\n");
        const value = valuesOf(key)[0] || "";
        if (key === "company") return value || getGroupCompany(org);
        if (key === "job_title") return value || role || "";
        // Outlook cannot read a birthday without a year
        if (key === "birthday" && !isGoogle && value.startsWith("--")) return "";
        return value;
      });
      if (row.some((v) => v)) rows.push(row);
    }
  } finally {
    if (stmt) stmt.free();
  }

  if (rows.length <= 1) {
    showToast(window._t("toast.no_export_data"), "⚠️", "warning");
    return;
  }
  const csv = rows
    .map((r) => r.map((v) => sanitizeCsvCell(v)).join(","))
    .join("\r\n");
  let baseName = isGoogle ? "google_contacts" : "outlook_contacts";
  if (currentActiveTag) {
    const safeTag = currentActiveTag.replace(/^[#＃]/, "").replace(/[\\/:*?"<>|\r\n]/g, "_");
    baseName += `_${safeTag}`;
  }
  downloadCSVFile(csv, baseName);
  showToast(
    window._t(isGoogle ? "toast.google_csv" : "toast.outlook_csv", rows.length - 1),
    '<span class="text-emerald-400">✔</span>',
  );
}

// Common CSV download function
function downloadCSVFile(csvText, filenameBase) {
  const bom = new Uint8Array([0xef, 0xbb, 0xbf]);
  const blob = new Blob([bom, csvText], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const ds = getLocalTimeFormatted(new Date(), "suffix");
  const a = document.createElement("a");
  a.href = url;
  a.download = `${filenameBase}_${ds}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// 9. PWA Install Prompt Control
let deferredPrompt;
window.addEventListener("beforeinstallprompt", (e) => {
  // Cancel browser's default unobtrusive install notification
  e.preventDefault();
  // Retain event
  deferredPrompt = e;

  // Show custom install button
  const installBtn = document.getElementById("install-button");
  if (installBtn) {
    installBtn.classList.remove("hidden");
    // Use onclick instead of addEventListener to prevent multiple registrations
    installBtn.onclick = async () => {
      installBtn.classList.add("hidden");
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      console.log(window._t("log.install_result", outcome));
      deferredPrompt = null;
    };
  }
});

window.addEventListener("appinstalled", () => {
  const installBtn = document.getElementById("install-button");
  if (installBtn) installBtn.classList.add("hidden");
  console.log(window._t("log.installed"));
});

// --- Command Palette Control ---
let isCommandPaletteOpen = false;
let selectedCommandIndex = 0;
let prePaletteActiveElement = null; // 🎯 Gold-Rank: Focused element right before opening the palette

function getBaseCommands() {
  return [
    {
      id: "save",
      icon: '<svg class="w-5 h-5"><use href="#icon-save"></use></svg>',
      title: window._t("cmd.save"),
      shortcut: isMac ? "⌘S" : "Ctrl+S",
      action: () => savePeopleFile(),
    },
    {
      id: "open",
      icon: '<svg class="w-5 h-5"><use href="#icon-folder"></use></svg>',
      title: window._t("cmd.open"),
      shortcut: isMac ? "⌘O" : "Ctrl+O",
      action: () => loadPeopleFile(),
    },
    {
      id: "saveas",
      icon: '<svg class="w-5 h-5"><use href="#icon-copy"></use></svg>',
      title: window._t("cmd.save_as"),
      shortcut: isMac ? "⇧⌘S" : "Ctrl+Shift+S",
      action: () => savePeopleFile(true),
    },
    {
      id: "new",
      icon: '<svg class="w-5 h-5"><use href="#icon-sparkles"></use></svg>',
      title: window._t("cmd.new"),
      shortcut: isMac ? "⌥N" : "Alt+N",
      action: () => document.getElementById("new-block-memo").focus(),
    },
    {
      id: "export",
      icon: '<svg class="w-5 h-5"><use href="#icon-download"></use></svg>',
      title: window._t("cmd.export_all"),
      action: () => exportVCard(),
    },
    {
      id: "copy_prompt",
      icon: '<svg class="w-5 h-5"><use href="#icon-bot"></use></svg>',
      title: window._t("cmd.copy_prompt"),
      action: () => copyAIPrompt(),
    },
    {
      id: "markdown",
      icon: '<svg class="w-5 h-5"><use href="#icon-copy"></use></svg>',
      title: window._t("cmd.copy_md"),
      action: copyAsMarkdown,
    },
    {
      id: "expandall",
      icon: '<svg class="w-5 h-5"><use href="#icon-chevron-down"></use></svg>',
      title: window._t("cmd.expand_all"),
      action: () => toggleAllBlocks(false),
    },
    {
      id: "collapseall",
      icon: '<svg class="w-5 h-5" style="transform: rotate(-90deg)"><use href="#icon-chevron-down"></use></svg>',
      title: window._t("cmd.collapse_all"),
      action: () => toggleAllBlocks(true),
    },
    {
      id: "import_vcf",
      icon: '<svg class="w-5 h-5"><use href="#icon-import"></use></svg>',
      title: window._t("cmd.import_vcf"),
      action: () => document.getElementById("vcf-input").click(),
    },
    {
      id: "import_csv",
      icon: '<svg class="w-5 h-5"><use href="#icon-import"></use></svg>',
      title: window._t("cmd.import_csv"),
      action: () => document.getElementById("csv-input").click(),
    },
    {
      id: "export_google",
      icon: '<svg class="w-5 h-5"><use href="#icon-export"></use></svg>',
      title: window._t("cmd.export_google"),
      action: () => exportPlatformCSV("google"),
    },
    {
      id: "export_outlook",
      icon: '<svg class="w-5 h-5"><use href="#icon-export"></use></svg>',
      title: window._t("cmd.export_outlook"),
      action: () => exportPlatformCSV("outlook"),
    },
    {
      id: "export_qrcoder",
      icon: '<svg class="w-5 h-5"><use href="#icon-export"></use></svg>',
      title: window._t("cmd.export_qrcoder"),
      action: () => exportCSV("qrcoder_csv"),
    },
    {
      id: "export_vcard",
      icon: '<svg class="w-5 h-5"><use href="#icon-export"></use></svg>',
      title: window._t("cmd.export_vcard"),
      action: () => exportVCard(),
    },
    {
      id: "edit_dict",
      icon: '<svg class="w-5 h-5"><use href="#icon-pencil"></use></svg>',
      title: window._t("dict_edit.title"),
      action: () => showRoleDictEditor(),
    },
  ];
}

function toggleCommandPalette() {
  const palette = document.getElementById("cmd-palette");
  const input = document.getElementById("cmd-input");

  if (!isCommandPaletteOpen) {
    // 🎯 Remember the focused element at the exact moment of opening
    prePaletteActiveElement = document.activeElement;
  }

  isCommandPaletteOpen = !isCommandPaletteOpen;
  if (isCommandPaletteOpen) {
    palette.classList.remove("hidden");
    palette.classList.add("flex");
    lockScroll();
    toggleMainUI(true);
    input.value = "";
    selectedCommandIndex = 0;
    renderCommandList();

    setTimeout(() => input.focus(), 50);
  } else {
    palette.classList.add("hidden");
    palette.classList.remove("flex");
    unlockScroll();
    toggleMainUI(false);
    if (prePaletteActiveElement) {
      prePaletteActiveElement.focus();
      prePaletteActiveElement = null;
    }
  }
}

function getDynamicCommands() {
  let dynamicCommands = [...getBaseCommands()];
  if (db) {
    try {
      const res = db.exec("SELECT id, name FROM templates ORDER BY id DESC");
      if (res.length > 0) {
        res[0].values.forEach((row) => {
          // Insert command
          dynamicCommands.push({
            id: `tpl_insert_${row[0]}`,
            icon: '<svg class="w-5 h-5"><use href="#icon-sparkles"></use></svg>',
            title: window._t("cmd.insert_tpl", escapeHtml(row[1])),
            action: () => insertTemplate(row[0]),
          });
          // Add delete command
          dynamicCommands.push({
            id: `tpl_delete_${row[0]}`,
            icon: '<svg class="w-5 h-5 text-red-400"><use href="#icon-trash"></use></svg>',
            title: `<span class="text-slate-400">${window._t("cmd.delete_tpl", escapeHtml(row[1]))}</span>`,
            keepOpen: true, // Setting to not close palette
            action: async () => {
              if (
                await appConfirm(window._t("confirm.delete_tpl_desc", row[1]), window._t("confirm.delete_tpl_title"))
              ) {
                db.run("DELETE FROM templates WHERE id = ?", [row[0]]);
                setDirty(true);
                // Prevent index overflow
                selectedCommandIndex = Math.max(0, selectedCommandIndex - 1);
                // Redraw only the list to reflect updates without closing the palette
                renderCommandList(document.getElementById("cmd-input").value);
              }
            },
          });
        });
      }
    } catch (e) {}
  }
  return dynamicCommands;
}

function getFilteredCommands(query) {
  // Hiragana and katakana match each other
  const normalize = (text) =>
    String(text || "")
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[ぁ-ゖ]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60));
  const terms = normalize(query)
    .split(/[\s　]+/)
    .filter(Boolean);

  const dynamicCommands = getDynamicCommands();
  let matchedCommands = dynamicCommands.filter((c) => {
    const targetText = normalize(c.title) + " " + normalize(c.id);
    return terms.every((term) => targetText.includes(term));
  });

  const templates = [];
  const commands = [];
  matchedCommands.forEach(c => {
    if (c.id.startsWith("tpl_")) templates.push(c);
    else commands.push(c);
  });

  const contacts = [];

  if (terms.length > 0 && db) {
    let stmt;
    try {
      // Remove WHERE condition and fetch all records with parents
      stmt = db.prepare(
        `SELECT c.id, c.memo, p.memo, p.id, c.contact_info, c.role, c.tags, (SELECT group_concat(field_value, ' ') FROM contact_fields WHERE record_id = c.id) FROM records c JOIN records p ON c.parent_id = p.id WHERE c.parent_id IS NOT NULL`,
      );
      while (stmt.step()) {
        const [id, name, org, , contact, role, tags, details] = stmt.get();
        const targetText = normalize((name || "") + " " + (contact || "") + " " + (org || "") + " " + (role || "") + " " + (tags || "") + " " + (details || ""));

        // Match against fully normalized text on the JS side
        if (terms.every((term) => targetText.includes(term))) {
          const safeName = name || window._t("label.unnamed");

          // Only change the appearance of the badge based on contact type (list consolidated into 1 line)
          let badgeText = window._t("aria.detail") || "Detail";
          let badgeClass = "bg-primary/10 text-primary border-primary/20";
          let iconHtml = '<svg class="w-5 h-5 text-primary"><use href="#icon-user"></use></svg>';

          if (contact && contact.includes('@')) {
            badgeText = "Email";
            badgeClass = "bg-primary/10 text-primary border-primary/20";
            iconHtml = '<svg class="w-5 h-5 text-primary"><use href="#icon-envelope"></use></svg>';
          } else if (contact && contact.trim() !== "") {
            badgeText = "Call";
            badgeClass = "bg-primary/10 text-primary border-primary/20";
            iconHtml = '<svg class="w-5 h-5 text-primary"><use href="#icon-phone"></use></svg>';
          }

          // Contact actions (Add only 1 row per person)
          contacts.push({
            id: `detail_${id}`,
            icon: iconHtml,
            title: `<span class="text-slate-700 font-bold">${escapeHtml(safeName)}</span> <span class="text-xs text-slate-400 ml-2">(${escapeHtml(org)})</span>`,
            badge: badgeText,
            badgeClass: badgeClass,
            keepOpen: false,
            action: () => {
              showContactDetail(id); // Always open details
            },
          });

          if (contacts.length > 30) break; // Cap at 30 items if there are too many
        }
      }
    } catch (e) {
      console.error("Search command failed:", e);
    } finally {
      if (stmt) stmt.free();
    }
  }

  contacts.forEach(c => c.category = "contacts");
  templates.forEach(c => c.category = "templates");
  commands.forEach(c => c.category = "commands");

  return [...contacts, ...templates, ...commands];
}

function renderCommandList(query = "") {
  const list = document.getElementById("cmd-list");
  list.innerHTML = "";

  const filtered = getFilteredCommands(query);

  if (filtered.length === 0 && query.trim() !== "") {
    list.innerHTML = `<div class="px-4 py-8 text-center text-slate-400 text-sm">${window._t("cmd.no_results", escapeHtml(query))}</div>`;
    return;
  }

  if (selectedCommandIndex >= filtered.length) selectedCommandIndex = 0;

  let currentCategory = null;

  filtered.forEach((cmd, i) => {
    // Dynamically and reliably determine category from object properties or ID (Safety mechanism)
    let cat = cmd.category;
    if (!cat) {
      if (cmd.id.startsWith("detail_") || cmd.id.startsWith("mail_") || cmd.id.startsWith("tel_")) cat = "contacts";
      else if (cmd.id.startsWith("tpl_")) cat = "templates";
      else cat = "commands";
    }

    // Insert heading if category changes
    if (cat !== currentCategory) {
      currentCategory = cat;
      let catTitle = "";
      if (currentCategory === "contacts") catTitle = window._t("cmd.section_contacts") || "Contacts";
      else if (currentCategory === "templates") catTitle = window._t("cmd.section_templates") || "Templates";
      else if (currentCategory === "commands") catTitle = window._t("cmd.section_commands") || "Commands";
      if (!catTitle || catTitle.startsWith("cmd.section_")) catTitle = currentCategory.toUpperCase(); // Fallback

      const header = document.createElement("div");
      header.className = "block px-3 py-1 mt-3 mb-1 text-[10px] font-bold text-slate-500 uppercase tracking-widest border-b border-slate-200/50";
      header.textContent = catTitle;
      list.appendChild(header);
    }

    const div = document.createElement("div");
    const isSelected = i === selectedCommandIndex;
    div.className = `command-item px-4 py-3 my-1 flex justify-between items-center rounded-md cursor-pointer transition-colors ${isSelected ? "bg-primary-50 text-primary" : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"}`;

    // If there is a search query, highlight matched parts (Ensuring HTML tags are not broken)
    let displayTitle = cmd.title;
    if (query.trim().length > 0) {
      const terms = query.normalize("NFKC").trim().split(/[\s　]+/);
      terms.forEach(term => {
        try {
          const regex = new RegExp(`(${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})(?![^<]{0,150}>|[^&]{0,15};)`, "gi");
          displayTitle = displayTitle.replace(regex, `<mark class="bg-primary/20 text-primary rounded px-0.5">$1</mark>`);
        } catch (e) {
          // Skip highlighting and prevent crashes if regex compilation errors occur
          console.warn("Highlight regex error ignored:", e);
        }
      });
    }

    let innerHtml = `<div class="flex items-center gap-3 min-w-0 flex-1"><span class="text-xl shrink-0">${cmd.icon}</span><span class="font-medium tracking-wide truncate flex-1">${displayTitle}</span></div>`;

    // Container for badges and shortcuts on the right
    if (cmd.shortcut || cmd.badge) {
      innerHtml += `<div class="flex items-center gap-2 shrink-0 pl-2">`;
      if (cmd.badge) {
        innerHtml += `<span class="text-[10px] font-bold px-2 py-0.5 rounded border ${cmd.badgeClass || 'bg-slate-100 text-slate-500 border-slate-200'}">${cmd.badge}</span>`;
      }
      if (cmd.shortcut) {
        innerHtml += `<kbd class="font-mono text-[10px] bg-white border border-slate-200 px-1.5 py-0.5 rounded shadow-sm ${isSelected ? "text-primary border-primary/20" : "text-slate-400"}">${cmd.shortcut}</kbd>`;
      }
      innerHtml += `</div>`;
    }
    div.innerHTML = innerHtml;

    div.onclick = () => {
      if (!cmd.keepOpen) {
        toggleCommandPalette();
      }
      cmd.action();
    };

    // Sync selection index the moment mouse hovers, and redraw (Only toggle classes to prevent flicker)
    div.onmouseenter = () => {
      if (selectedCommandIndex !== i) {
        selectedCommandIndex = i;
        // Deselect existing selection
        list.querySelectorAll('.command-item').forEach(child => {
          child.className = child.className.replace("bg-primary-50 text-primary", "text-slate-600 hover:bg-slate-100 hover:text-slate-900");
        });
        // Set current hover element as selected
        div.className = div.className.replace("text-slate-600 hover:bg-slate-100 hover:text-slate-900", "bg-primary-50 text-primary");
      }
    };

    list.appendChild(div);

    if (isSelected) {
      setTimeout(() => div.scrollIntoView({ block: "nearest" }), 0);
    }
  });
}

function isAnyModalOpen() {
  return [
    "csv-mapping-modal",
    "export-modal",
    "contact-detail-modal",
    "password-prompt-modal",
    "role-dict-editor-modal",
    "generic-dialog-modal",
  ].some((id) => !document.getElementById(id).classList.contains("hidden"));
}

document.addEventListener("keydown", (e) => {
  const key = e.key?.toLowerCase();
  if (!key) return; // Ignore special events where key info cannot be obtained

  if (hasAlerted) {
    const isAppShortcut =
      ((e.metaKey || e.ctrlKey) && ["k", "s", "o", "ｋ", "ｓ", "ｏ"].includes(key)) ||
      (e.altKey && e.code === "KeyN");
    if (isAppShortcut) {
      e.preventDefault();
      return;
    }
  }

  if ((e.metaKey || e.ctrlKey) && key === "k") {
    e.preventDefault();
    if (isAnyModalOpen()) return;

    toggleCommandPalette();
    return;
  }

  // Create new block (Option+N / Alt+N)
  if (
    e.altKey &&
    !e.metaKey &&
    !e.ctrlKey &&
    (key === "n" || key === "ｎ" || e.code === "KeyN")
  ) {
    e.preventDefault();
    document.getElementById("new-block-memo").focus();
    return;
  }

  // Overwrite Save (Cmd+S / Ctrl+S) & Save as Copy (Cmd+Shift+S / Ctrl+Shift+S)
  if (
    (e.metaKey || e.ctrlKey) &&
    (key === "s" || key === "ｓ" || e.code === "KeyS")
  ) {
    e.preventDefault();
    if (isAnyModalOpen()) return;
    if (e.shiftKey) {
      savePeopleFile(true); // Save As
    } else {
      savePeopleFile(); // Save
    }
    return;
  }

  // Open file (Cmd+O / Ctrl+O)
  if (
    (e.metaKey || e.ctrlKey) &&
    (key === "o" || key === "ｏ" || e.code === "KeyO")
  ) {
    e.preventDefault();
    if (isAnyModalOpen()) return;
    loadPeopleFile();
    return;
  }

  if (e.key === "Escape") {
    if (e.isComposing) return;

    const dropOverlay = document.getElementById("drop-overlay");
    if (dropOverlay && !dropOverlay.classList.contains("hidden")) {
      dropOverlay.classList.add("hidden");
      dropOverlay.classList.remove("flex");
      dragCounter = 0;
      return;
    }

    const genericModal = document.getElementById("generic-dialog-modal");
    if (genericModal && !genericModal.classList.contains("hidden")) {
      e.preventDefault();
      const btnCancel = document.getElementById("generic-dialog-cancel");
      const btnSubmit = document.getElementById("generic-dialog-submit");
      if (btnCancel && !btnCancel.classList.contains("hidden")) btnCancel.click();
      else if (btnSubmit) btnSubmit.click();
      return;
    }

    const pwModal = document.getElementById("password-prompt-modal");
    if (pwModal && !pwModal.classList.contains("hidden")) {
      e.preventDefault();
      document.getElementById("password-prompt-cancel")?.click();
      return;
    }

    // Close settings menu
    window.closeSettingsMenu();

    // Close modals or palettes if they are open
    if (isCommandPaletteOpen) {
      const input = document.getElementById("cmd-input");
      if (input && input.value !== "") {
        input.value = "";
        renderCommandList("");
        return;
      }
      toggleCommandPalette();
      return;
    }
    if (
      !document.getElementById("csv-mapping-modal").classList.contains("hidden")
    ) {
      closeCSVModal();
      return;
    }
    if (!document.getElementById("export-modal").classList.contains("hidden")) {
      closeExportModal();
      return;
    }
    if (
      !document
        .getElementById("role-dict-editor-modal")
        .classList.contains("hidden")
    ) {
      closeRoleDictEditor();
      return;
    }
    if (
      !document
        .getElementById("contact-detail-modal")
        .classList.contains("hidden")
    ) {
      closeContactDetail();
      return;
    }
  }

  if (isCommandPaletteOpen) {
    const input = document.getElementById("cmd-input");

    const filtered = getFilteredCommands(input.value);

    // ✅ Prevent NaN crash when result is 0
    if (
      filtered.length === 0 &&
      (e.key === "ArrowDown" ||
        e.key === "ArrowUp" ||
        e.key === "Enter" ||
        e.key === "Tab")
    ) {
      if (e.key === "Tab") e.preventDefault();
      return;
    }

    // Override Tab key behavior and assign to up/down movement
    if (e.key === "Tab") {
      e.preventDefault(); // Prevent focus movement
      if (e.shiftKey) {
        selectedCommandIndex =
          (selectedCommandIndex - 1 + filtered.length) % filtered.length;
      } else {
        selectedCommandIndex = (selectedCommandIndex + 1) % filtered.length;
      }
      renderCommandList(input.value);
      return;
    }

    if (e.key === "ArrowDown") {
      e.preventDefault();
      selectedCommandIndex = (selectedCommandIndex + 1) % filtered.length;
      renderCommandList(input.value);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      selectedCommandIndex =
        (selectedCommandIndex - 1 + filtered.length) % filtered.length;
      renderCommandList(input.value);
    } else if (
      e.key === "Enter" &&
      !e.isComposing &&
      filtered[selectedCommandIndex]
    ) {
      e.preventDefault();
      const cmd = filtered[selectedCommandIndex];
      if (!cmd.keepOpen) {
        toggleCommandPalette();
      }
      cmd.action();
    }
  }
});

// --- TOC (Table of Contents) Filter Feature ---
function applyTocFilter(query) {
  const q = query.toLowerCase();
  const tocItems = document.querySelectorAll("#toc-list a.toc-item");
  const tagElements = document.querySelectorAll(
    "#toc-list div.group, #toc-list div.mt-8",
  ); // Tag list and separator

  tocItems.forEach((item) => {
    const text = item.textContent.toLowerCase();
    const isVisible = text.includes(q);
    item.style.display = isVisible ? "block" : "none";
  });

  // Hide tag list area during search input to reduce noise
  tagElements.forEach((el) => {
    el.style.display = q === "" ? "" : "none";
  });
}

document.addEventListener("DOMContentLoaded", () => {
  const tocFilter = document.getElementById("toc-filter");
  if (tocFilter) {
    tocFilter.addEventListener("input", (e) => {
      applyTocFilter(e.target.value);
    });
  }
});

// --- Prevent Data Conflict from Multi-tab Launch ---
let hasAlerted = false;

// Resolves once the UI language is loaded, so the multi-tab warning is not a raw key
let resolveLanguageReady;
const languageReady = new Promise((resolve) => {
  resolveLanguageReady = resolve;
});

if (typeof BroadcastChannel !== "undefined") {
  const bc = new BroadcastChannel("grindpeople_app_channel");

  bc.onmessage = async (e) => {
    if (e.data === "ping") {
      // A locked tab stays silent so a third tab cannot lock the original one
      if (!hasAlerted) bc.postMessage("pong");
    } else if (e.data === "pong") {
      // If I am the tab that was opened later
      if (!hasAlerted) {
        hasAlerted = true;
        await languageReady;
        await appAlert(window._t("alert.multi_tab"), window._t("error.warning_title"));
        document.body.style.opacity = "0.5";
        document.body.style.pointerEvents = "none";
        // inert also blocks keyboard focus
        document.body.inert = true;
      }
    }
  };
  bc.postMessage("ping");
}

let cmdSearchTimeout = null;
document.getElementById("cmd-input")?.addEventListener("input", (e) => {
  clearTimeout(cmdSearchTimeout);
  cmdSearchTimeout = setTimeout(() => {
    selectedCommandIndex = 0;
    renderCommandList(e.target.value);
  }, 100);
});

// --- Password Display Toggle ---
function togglePasswordVisibility() {
  const pwInput = document.getElementById("file-password");
  const iconOpen = document.getElementById("icon-eye-open");
  const iconClosed = document.getElementById("icon-eye-closed");
  if (pwInput.type === "password") {
    pwInput.type = "text";
    iconOpen.classList.remove("hidden");
    iconClosed.classList.add("hidden");
  } else {
    pwInput.type = "password";
    iconOpen.classList.add("hidden");
    iconClosed.classList.remove("hidden");
  }
}

function togglePasswordPromptVisibility() {
  const p = document.getElementById('password-prompt-input');
  const s = document.getElementById('icon-prompt-eye');
  if (p && s) {
    if (p.type === 'password') {
      p.type = 'text';
      s.setAttribute('href', '#icon-eye');
    } else {
      p.type = 'password';
      s.setAttribute('href', '#icon-eye-slash');
    }
  }
}

// --- Role Suggestion (Autocomplete) Feature ---
const roleDictionaries = {
  custom: [], // User-defined dictionary
  none: [],
  get business() {
    return [
      window._t("role.biz.president"),
      window._t("role.biz.director"),
      window._t("role.biz.manager"),
      window._t("role.biz.section_chief"),
      window._t("role.biz.team_leader"),
      window._t("role.biz.sales"),
      window._t("role.biz.engineer"),
      window._t("role.biz.designer"),
    ];
  },
  get community() {
    return [
      window._t("role.com.representative"),
      window._t("role.com.organizer"),
      window._t("role.com.member"),
      window._t("role.com.advanced"),
      window._t("role.com.intermediate"),
      window._t("role.com.beginner"),
      window._t("role.com.coach"),
      window._t("role.com.visitor"),
    ];
  },
};

function changeRoleDict() {
  const select = document.getElementById("dict-select");
  const dictKey = select.value;
  setDbSetting("roleDict", dictKey);
  renderRoleSuggestions(dictKey);
}

function renderRoleSuggestions(dictKey) {
  const datalist = document.getElementById("role-suggestions");
  if (!datalist) return;
  datalist.innerHTML = "";

  const dict = roleDictionaries[dictKey] || [];
  const fragment = document.createDocumentFragment();
  dict.forEach((account) => {
    const option = document.createElement("option");
    option.value = account;
    fragment.appendChild(option);
  });
  datalist.appendChild(fragment);
}

function loadCustomDict() {
  const savedDict = getDbSetting("customRoleDict");

  // Initial setting key for default dictionary
  const defaultKeys = [
    "role.biz.president", "role.biz.director", "role.biz.manager", "role.biz.section_chief",
    "role.biz.team_leader", "role.biz.sales", "role.biz.engineer", "role.biz.designer"
  ];

  // Migration map to convert existing plaintext data into translation keys
  const roleTranslationMap = {
    "代表取締役": "role.biz.president", "CEO / President": "role.biz.president",
    "取締役": "role.biz.director", "Director": "role.biz.director",
    "部長": "role.biz.manager", "General Manager": "role.biz.manager",
    "課長": "role.biz.section_chief", "Manager": "role.biz.section_chief",
    "マネージャー": "role.biz.team_leader", "Team Leader": "role.biz.team_leader",
    "営業": "role.biz.sales", "Sales": "role.biz.sales",
    "エンジニア": "role.biz.engineer", "Engineer": "role.biz.engineer",
    "デザイナー": "role.biz.designer", "Designer": "role.biz.designer",
    "代表": "role.com.representative", "Representative": "role.com.representative",
    "幹事": "role.com.organizer", "Organizer": "role.com.organizer",
    "メンバー": "role.com.member", "Member": "role.com.member",
    "上級": "role.com.advanced", "Advanced": "role.com.advanced",
    "中級": "role.com.intermediate", "Intermediate": "role.com.intermediate",
    "初級": "role.com.beginner", "Beginner": "role.com.beginner",
    "コーチ": "role.com.coach", "Coach": "role.com.coach",
    "ビジター": "role.com.visitor", "Visitor": "role.com.visitor"
  };

  if (savedDict) {
    try {
      const parsed = JSON.parse(savedDict);
      if (Array.isArray(parsed)) {
        // Migrate from old format (array of strings) to new format (array of objects)
        if (parsed.length > 0 && typeof parsed[0] === "string") {
          customRoleDict = parsed.filter((name) => typeof name === "string").map((name) => {
            const mappedName = roleTranslationMap[name] || name;
            return { name: mappedName, hidden: false };
          });
        } else {
          customRoleDict = parsed.filter((item) => item && typeof item.name === "string").map((item) => {
            if (roleTranslationMap[item.name]) item.name = roleTranslationMap[item.name];
            return item;
          });
        }
      } else {
        throw new Error("Invalid format"); // Throw to catch block and set default values
      }
    } catch (e) {
      // Overwrite with default if parsing fails
      customRoleDict = defaultKeys.map((name) => ({ name, hidden: false }));
    }
  } else {
    // Set business list as default on first launch
    customRoleDict = defaultKeys.map((name) => ({ name, hidden: false }));
  }

  // Prevent error even if customRoleDict accidentally becomes undefined
  roleDictionaries.custom = (customRoleDict || [])
    .filter((i) => i && !i.hidden)
    .map((i) => i.name.startsWith("role.") ? window._t(i.name) : i.name);
}

function saveCustomDict() {
  setDbSetting("customRoleDict", JSON.stringify(customRoleDict));
  roleDictionaries.custom = customRoleDict
    .filter((i) => !i.hidden)
    .map((i) => i.name.startsWith("role.") ? window._t(i.name) : i.name);
  // If current selection is custom, instantly update datalist
  if (document.getElementById("dict-select").value === "custom") {
    renderRoleSuggestions("custom");
  }
  return true;
}

// --- Custom Role Dictionary Editor ---
let draggedItemIndex = null;

function showRoleDictEditor() {
  const modal = document.getElementById("role-dict-editor-modal");
  modal.classList.remove("hidden");
  modal.classList.add("flex");
  lockScroll();
  toggleMainUI(true);
  renderCustomDictEditor();

  document.getElementById("add-custom-dict-form").onsubmit = (e) => {
    e.preventDefault();
    const input = document.getElementById("new-custom-role");
    const newRoleName = input.value.trim();
    if (newRoleName) {
      const existing = customRoleDict.find((item) => item.name === newRoleName);
      if (existing) {
        existing.hidden = false; // Reshow if exists
      } else {
        customRoleDict.push({ name: newRoleName, hidden: false });
      }
      renderCustomDictEditor();
    }
    input.value = "";
    input.focus();
  };
}

function closeRoleDictEditor() {
  const modal = document.getElementById("role-dict-editor-modal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
  unlockScroll();
  toggleMainUI(false);
  // Revert to original state if closed without saving changes
  loadCustomDict();
}

function saveCustomDictAndClose() {
  if (!saveCustomDict()) return; // Do not close on failure

  const modal = document.getElementById("role-dict-editor-modal");
  modal.classList.add("hidden");
  modal.classList.remove("flex");
  unlockScroll();
  toggleMainUI(false);
}

function renderCustomDictEditor() {
  const list = document.getElementById("custom-dict-list");
  list.innerHTML = "";
  customRoleDict.forEach((item, index) => {
    const li = document.createElement("li");
    li.dataset.index = index;
    li.draggable = true;
    li.className = `flex items-center justify-between p-3 bg-slate-50 border border-slate-200 rounded-md cursor-grab active:cursor-grabbing active:bg-slate-100 transition-opacity ${item.hidden ? "opacity-50" : "opacity-100"}`;

    const icon = item.hidden ? "icon-eye-slash" : "icon-eye";
    const title = item.hidden ? window._t("dict.show") : window._t("dict.hide");
    const textClass = item.hidden
      ? "text-slate-400 line-through"
      : "text-slate-700";

    const displayName = item.name.startsWith("role.") ? window._t(item.name) : item.name;

    li.innerHTML = `
      <div class="flex items-center gap-3 min-w-0 flex-1">
        <!-- Drag handle for PC -->
        <svg class="hidden sm:block w-5 h-5 text-slate-400 shrink-0"><use href="#icon-drag"></use></svg>
        <span class="font-medium ${textClass} truncate">${escapeHtml(displayName)}</span>
      </div>
      <div class="flex items-center gap-1 shrink-0">
        <!-- Mobile Up/Down navigation buttons -->
        <div class="flex flex-col sm:hidden mr-2">
          <button type="button" onclick="event.stopPropagation(); moveCustomDictItem(${index}, -1)" class="text-slate-400 hover:text-slate-700 px-1 py-0.5 leading-none ${index === 0 ? "opacity-30 cursor-not-allowed" : ""}" ${index === 0 ? "disabled" : ""}>▲</button>
          <button type="button" onclick="event.stopPropagation(); moveCustomDictItem(${index}, 1)" class="text-slate-400 hover:text-slate-700 px-1 py-0.5 leading-none ${index === customRoleDict.length - 1 ? "opacity-30 cursor-not-allowed" : ""}" ${index === customRoleDict.length - 1 ? "disabled" : ""}>▼</button>
        </div>
        <!-- Show/Hide Toggle -->
        <button onclick="toggleCustomRoleHidden(${index})" class="text-slate-400 hover:text-slate-600 transition-colors shrink-0" title="${title}">
          <svg class="w-5 h-5"><use href="#${icon}"></use></svg>
        </button>
        <!-- Delete Button -->
        <button onclick="deleteCustomDictItem(${index})" class="text-slate-300 hover:text-red-500 transition-colors shrink-0 ml-1" title="${window._t("btn.delete_completely")}">
          <svg class="w-5 h-5"><use href="#icon-trash"></use></svg>
        </button>
      </div>
    `;
    // Drag and Drop events
    li.addEventListener("dragstart", (e) => {
      draggedItemIndex = index;
      // Essential code to enable drag and drop in Firefox
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", index);
      }
      setTimeout(() => e.target.classList.add("opacity-30"), 0);
    });
    li.addEventListener("dragover", (e) => e.preventDefault());
    li.addEventListener("drop", (e) => {
      e.preventDefault();
      if (typeof draggedItemIndex !== "number" || draggedItemIndex === null)
        return;

      let droppedOnIndex = index;
      if (draggedItemIndex === droppedOnIndex) return;

      const [reorderedItem] = customRoleDict.splice(draggedItemIndex, 1);
      customRoleDict.splice(droppedOnIndex, 0, reorderedItem);
      draggedItemIndex = null;
      renderCustomDictEditor();
    });
    li.addEventListener("dragend", (e) => {
      e.target.classList.remove("opacity-30");
      draggedItemIndex = null;
    });
    list.appendChild(li);
  });
}

// Custom role sorting function for mobile taps
function moveCustomDictItem(index, direction) {
  if (index + direction < 0 || index + direction >= customRoleDict.length)
    return;
  const item = customRoleDict.splice(index, 1)[0];
  customRoleDict.splice(index + direction, 0, item);
  renderCustomDictEditor();
}

async function deleteCustomDictItem(index) {
  const isConfirmed = await appConfirm(window._t("confirm.delete_dict_desc", customRoleDict[index].name), window._t("confirm.delete_dict_title"));
  if (isConfirmed) {
    customRoleDict.splice(index, 1);
    renderCustomDictEditor();
  }
}

function toggleCustomRoleHidden(index) {
  if (customRoleDict[index]) {
    customRoleDict[index].hidden = !customRoleDict[index].hidden;
    renderCustomDictEditor();
  }
}

function setAllCustomRolesHidden(isHidden) {
  customRoleDict.forEach((item) => {
    item.hidden = isHidden;
  });
  renderCustomDictEditor();
}

if (!window.isSecureContext) {
  document.addEventListener("DOMContentLoaded", async () => {
    await window.I18n.init(safeLocalStorageGet('app_lang') || navigator.language.split('-')[0]);
    resolveLanguageReady();
    await appAlert(window._t("alert.http_desc"), window._t("alert.http_title"));
    showToast(
      window._t("error.http_required"),
      '<span class="text-red-400">⚠️</span>',
      "warning",
    );
    hideStatus();
  });
} else {
  // Initialize language after DOM and all CDN scripts finish loading, then start SQLite
  document.addEventListener("DOMContentLoaded", async () => {
    // Get saved language or browser language
    const savedLang = safeLocalStorageGet('app_lang') || navigator.language.split('-')[0];

    // Sync UI language selection dropdown
    const langSelect = document.getElementById("lang-select");
    if (langSelect) {
      langSelect.value = savedLang === 'ja' ? 'ja' : 'en';
    }

    // Load language file asynchronously (Wait until completion)
    await window.I18n.init(savedLang);
    resolveLanguageReady();

    initSQLite();
  });
}

// Processing when user switches language in settings etc.
async function changeLanguage(langCode) {
  safeLocalStorageSet('app_lang', langCode);
  document.documentElement.lang = langCode;
  await window.I18n.init(langCode); // Load new language file and automatically translate HTML

  // Re-resolve translation keys in custom dictionary with latest language and update suggest array
  if (typeof customRoleDict !== 'undefined') {
    roleDictionaries.custom = customRoleDict
      .filter((i) => !i.hidden)
      .map((i) => i.name.startsWith("role.") ? window._t(i.name) : i.name);

    // Redraw if dictionary edit modal is open
    const modal = document.getElementById("role-dict-editor-modal");
    if (modal && !modal.classList.contains("hidden")) {
      renderCustomDictEditor();
    }
  }

  renderData(); // Redraw main list etc.

  // Re-evaluate currently selected dictionary and update suggest UI (<datalist>)
  const dictSelect = document.getElementById("dict-select");
  if (dictSelect) {
    renderRoleSuggestions(dictSelect.value);
  }

  // 🎯 Add: Re-sync page title (app.title) and filename display with the latest language
  setDirty(isDirty);
}

// --- Read file-specific settings and reflect in UI ---
function loadSettingsFromDb() {
  loadCustomDict();
  const savedDict = getDbSetting("roleDict", "custom");
  const dictSelect = document.getElementById("dict-select");
  if (dictSelect) dictSelect.value = savedDict;
  renderRoleSuggestions(savedDict);
}

// Warning on page leave (Prevent unsaved data)
window.addEventListener("beforeunload", (e) => {
  if (isDirty || hasUnsavedDetail()) {
    e.preventDefault();
    e.returnValue = window._t("alert.unsaved_changes");
    return window._t("alert.unsaved_changes");
  }
});

// --- File Loading via Drag & Drop ---
const dropOverlay = document.getElementById("drop-overlay");
let dragCounter = 0;

// Global function to cancel/reset drag and drop overlay
window.hideDropOverlay = function() {
  const overlay = document.getElementById("drop-overlay");
  if (overlay) {
    overlay.classList.add("hidden");
    overlay.classList.remove("flex");
  }
  dragCounter = 0; // Correctly reset script-scoped variable
};

// Function to safely determine if file drag (to avoid Safari errors)
function hasFiles(e) {
  if (!e.dataTransfer || !e.dataTransfer.types) return false;
  for (let i = 0; i < e.dataTransfer.types.length; i++) {
    if (e.dataTransfer.types[i] === "Files") return true;
  }
  return false;
}

// 1. Cancel default behavior (Prevent misfiring on Safari by targeting document)
document.addEventListener("dragover", (e) => {
  if (hasFiles(e)) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }
});
document.addEventListener("drop", (e) => {
  if (hasFiles(e)) {
    e.preventDefault();
  }
});

// 2. Processing when file enters window (Counter method)
document.addEventListener("dragenter", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  if (dragCounter === 0) {
    dropOverlay.classList.remove("hidden");
    dropOverlay.classList.add("flex");
  }
  dragCounter++;
});

// 3. Processing when file leaves window (Counter method)
document.addEventListener("dragleave", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragCounter--;
  if (dragCounter <= 0) {
    dragCounter = 0; // Reset just in case
    dropOverlay.classList.add("hidden");
    dropOverlay.classList.remove("flex");
  }
});

dropOverlay.addEventListener("dragover", (e) => {
  if (hasFiles(e)) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  }
});
dropOverlay.addEventListener("dragenter", (e) => {
  if (hasFiles(e)) e.preventDefault();
});
dropOverlay.addEventListener("dragleave", (e) => {
  if (hasFiles(e)) e.preventDefault();
});

// 4. Processing when dropped
document.addEventListener("drop", async (e) => {
  if (!hasFiles(e)) return;

  // Reset counter and overlay
  dragCounter = 0;
  dropOverlay.classList.add("hidden");
  dropOverlay.classList.remove("flex");

  let file = null;
  let handle = null;

  if (e.dataTransfer.items && e.dataTransfer.items.length > 0) {
    for (let i = 0; i < e.dataTransfer.items.length; i++) {
      const item = e.dataTransfer.items[i];
      if (item.kind === "file") {
        file = item.getAsFile();
        if (item.getAsFileSystemHandle) {
          try {
            handle = await item.getAsFileSystemHandle();
          } catch (err) {
            console.warn(
              "ファイルハンドルの取得に失敗しました。フォールバックします:",
              err,
            );
          }
        }
        break;
      }
    }
  } else if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
    file = e.dataTransfer.files[0];
  }

  if (!file) return;

  const extName = file.name.toLowerCase();
  const isSupported =
    extName.endsWith(".people") ||
    extName.endsWith(".vcf") ||
    extName.endsWith(".csv");
  if (!isSupported) {
    showToast(window._t("error.unsupported_drop"), "⚠️", "error");
    return;
  }

  // Only reset UI when we will actually import a supported file
  if (isCommandPaletteOpen) toggleCommandPalette();
  // Ask before closing a detail form with unsaved input, and stop if the user declines
  const detailModal = document.getElementById("contact-detail-modal");
  if (detailModal && !detailModal.classList.contains("hidden")) {
    await closeContactDetail(true);
    if (!detailModal.classList.contains("hidden")) return;
  }
  const closeIfOpen = (id, close) => {
    const el = document.getElementById(id);
    if (el && !el.classList.contains("hidden")) close();
  };
  closeIfOpen("csv-mapping-modal", closeCSVModal);
  closeIfOpen("export-modal", closeExportModal);
  closeIfOpen("role-dict-editor-modal", closeRoleDictEditor);

  if (extName.endsWith(".people")) {
    if (isDirty) {
      const isConfirmed = await appConfirm(window._t("confirm.discard_changes"), window._t("confirm.title"));
      if (!isConfirmed) {
        return;
      }
    }
    if (handle && handle.kind === "file") {
      await processFileHandle(handle);
    } else {
      const dummyHandle = {
        getFile: async () => file,
        name: file.name,
        isDummy: true,
      };
      await processFileHandle(dummyHandle);
    }
  } else if (extName.endsWith(".vcf")) {
    await importVCardFile(file);
  } else if (extName.endsWith(".csv")) {
    const csvInput = document.getElementById("csv-input");
    if (csvInput) {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);
      csvInput.files = dataTransfer.files;
      csvInput.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }
});

// Detect OS and optimize UI display of shortcut keys
const shortcutEl = document.getElementById("cmd-shortcut-key");
if (shortcutEl) {
  shortcutEl.textContent = isMac ? "⌘K" : "Ctrl+K";
}

const btnSaveTooltip = document.getElementById("btn-save");
if (btnSaveTooltip) btnSaveTooltip.title = `${window._t("btn.save")} (${isMac ? "⌘S" : "Ctrl+S"})`;

const btnOpenTooltip = document.querySelector(
  'button[onclick="loadPeopleFile()"]',
);
if (btnOpenTooltip) btnOpenTooltip.title = `${window._t("btn.open")} (${isMac ? "⌘O" : "Ctrl+O"})`;

// --- Last Resort: Force backup on tab close / background transition ---
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    // 1. Force commit (Blur) focused inline edits to reflect in DB
    const activeEl = document.activeElement;
    if (activeEl && typeof activeEl.blur === "function" && activeEl.tagName !== "BODY" && activeEl.id !== "cmd-input" && !activeEl.closest("#contact-detail-modal")) {
      activeEl.blur();
    }

    // 2. Leave an open details dialog alone: switching tabs must not save it or close it

    // 3. Emergency backup of committed latest DB to IndexedDB (Fail-safe)
    if (isDirty && db && !hasAlerted) {
      try {
        // [Add] Strictly prohibit plaintext backup if a password is set
        const currentPassword = document.getElementById("file-password").value;
        if (currentPassword) {
          console.warn(
            window._t("log.emergency_backup_skip"),
          );
          return;
        }

        // Simple size check (estimated by SQLite page count etc.)
        const pageSizeRes = db.exec("PRAGMA page_size");
        const pageCountRes = db.exec("PRAGMA page_count");
        if (pageSizeRes.length && pageCountRes.length) {
          const sizeBytes =
            pageSizeRes[0].values[0][0] * pageCountRes[0].values[0][0];
          if (sizeBytes > 5 * 1024 * 1024) {
            console.warn(
              "DBが大きすぎるため、終了時のバックアップをスキップします",
            );
            return;
          }
        }

        const data = db.export();

        // [Security Fix 3] Race Condition kill countermeasure on tab close
        // Since waiting for asynchronous encryption (encryptData) causes the browser to kill the process and lose data,
        // Only for emergency fallback on exit, issue an immediate asynchronous write request to the sandboxed IndexedDB (best effort).
        const tx = indexedDB.open(DB_NAME, 1);
        tx.onsuccess = (e) => {
          const idb = e.target.result;
          const store = idb
            .transaction(STORE_NAME, "readwrite")
            .objectStore(STORE_NAME);
          store.put(data, "latest_draft");
        };
        tx.onerror = (e) => {
          console.warn(window._t("log.emergency_backup_denied"));
        };
      } catch (e) {
        console.error("Emergency save error", e);
      }
    }
  }
});

// --- Feature: SVG Avatar Generation ---
function generateAvatarSVG(name, id = 0) {
  const colors = [
    "#ef4444",
    "#f97316",
    "#f59e0b",
    "#84cc16",
    "#22c55e",
    "#10b981",
    "#14b8a6",
    "#06b6d4",
    "#0ea5e9",
    "#3b82f6",
    "#6366f1",
    "#8b5cf6",
    "#a855f7",
    "#d946ef",
    "#ec4899",
    "#f43f5e",
  ];
  let hash = id > 0 ? id * 2654435761 : 0;
  const safeName = name || "?";
  for (let i = 0; i < safeName.length; i++) {
    hash = safeName.charCodeAt(i) + ((hash << 5) - hash);
  }
  const bgColor = colors[Math.abs(hash) % colors.length];
  // Use Array.from to support surrogate pairs like Emoji
  const chars = Array.from(safeName.trim());
  const initial = chars.length > 0 ? chars[0].toUpperCase() : "?";

  return `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg">
    <rect width="100" height="100" fill="${bgColor}"/>
    <text x="50" y="54" font-family="sans-serif" font-weight="bold" font-size="44" fill="#ffffff" text-anchor="middle" dominant-baseline="middle">${escapeHtml(initial)}</text>
  </svg>`;
}

// --- Feature: Contact Sharing using Web Share API ---
async function shareContact(id) {
  if (!db) return;
  let stmt;
  let parentStmt;
  try {
    stmt = db.prepare(
      "SELECT parent_id, memo, contact_info, role, created_at, tags FROM records WHERE id = ?",
    );
    stmt.bind([id]);
    if (!stmt.step()) return;
    const row = stmt.get();

    const [parent_id, memo, contact_info, role, , tags] = row;
    let orgName = "";
    let orgTags = "";
    if (parent_id) {
      parentStmt = db.prepare("SELECT memo, tags FROM records WHERE id = ?");
      parentStmt.bind([parent_id]);
      if (parentStmt.step()) {
        const pRow = parentStmt.get();
        orgName = pRow[0] || "";
        orgTags = pRow[1] || "";
      }
    }

    const item = {
      id: id,
      name: memo || window._t("label.unnamed"),
      org: orgName,
      role: role,
      contact_info: contact_info,
      fields: getContactFields(id),
      item_tags: tags,
      org_tags: orgTags,
    };

    const vcardData = generateVCardData([item]);
    const fileName = `${(memo || "contact").replace(/[\\/:*?"<>|]/g, "_")}.vcf`;
    // Use "text/plain" MIME type to prevent DOMException crash on some Android Web Share APIs
    const file = new File([vcardData], fileName, { type: "text/plain" });

    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({
          files: [file],
          title: memo || window._t("label.unnamed"),
        });
        showToast(window._t("toast.contact_shared"), "✨");
      } catch (err) {
        if (err.name !== "AbortError") {
          console.error("Share failed:", err);
          triggerVCardDownload(vcardData, fileName.replace(".vcf", ""));
        }
      }
    } else {
      triggerVCardDownload(vcardData, fileName.replace(".vcf", ""));
    }
  } finally {
    if (stmt) stmt.free();
    if (parentStmt) parentStmt.free();
  }
}

// Detect Enter key press in detail modal, save instantly and close
document.getElementById("contact-detail-modal")?.addEventListener("keydown", (e) => {
  if (!e.isComposing) {
    // Save regardless of focus position on Cmd (Mac) or Ctrl (Windows) + Enter
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      saveContactDetail();
    }
    // Solo Enter saves only when focused on INPUT element (so as not to block newlines in TEXTAREA)
    else if (e.key === "Enter" && e.target.tagName === "INPUT") {
      e.preventDefault();
      saveContactDetail();
    }
  }
});

async function shareBlock(blockId) {
  if (!db) return;
  let blockStmt;
  let itemsStmt;
  try {
    blockStmt = db.prepare("SELECT memo, tags FROM records WHERE id = ?");
    blockStmt.bind([blockId]);
    if (!blockStmt.step()) return;
    const pRow = blockStmt.get();
    const blockMemo = pRow[0] || window._t("label.unnamed");
    const blockTags = pRow[1] || "";

    itemsStmt = db.prepare(
      "SELECT id, memo, contact_info, role, created_at, tags FROM records WHERE parent_id = ? ORDER BY sort_order ASC, id ASC",
    );
    itemsStmt.bind([blockId]);
    const dataItems = [];
    while (itemsStmt.step()) {
      const row = itemsStmt.get();
      dataItems.push({
        id: row[0],
        name: row[1] || window._t("label.unnamed"),
        org: blockMemo,
        role: row[3],
        contact_info: row[2],
        fields: getContactFields(row[0]),
        item_tags: row[5],
        org_tags: blockTags,
      });
    }

    if (dataItems.length === 0) {
      showToast(window._t("toast.no_share_data"), "⚠️", "warning");
      return;
    }

    const vcardData = generateVCardData(dataItems);
    const fileName = `${blockMemo.replace(/[\\/:*?"<>|]/g, "_")}.vcf`;
    // Use "text/plain" MIME type to prevent DOMException crash on some Android Web Share APIs
    const file = new File([vcardData], fileName, { type: "text/plain" });

    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({
          files: [file],
          title: blockMemo,
        });
        showToast(window._t("toast.group_shared"), "✨");
      } catch (err) {
        if (err.name !== "AbortError") {
          console.error("Share failed:", err);
          triggerVCardDownload(vcardData, fileName.replace(".vcf", ""));
        }
      }
    } else {
      triggerVCardDownload(vcardData, fileName.replace(".vcf", ""));
    }
  } finally {
    if (blockStmt) blockStmt.free();
    if (itemsStmt) itemsStmt.free();
  }
}

// Service Worker: an update waits until the user chooses to reload
function showUpdateToast() {
  if (document.getElementById("update-toast")) return;
  const toast = document.createElement("div");
  toast.id = "update-toast";
  toast.setAttribute("role", "status");
  toast.className =
    "fixed inset-x-0 bottom-6 z-[9999] mx-auto flex w-max max-w-[90vw] items-center gap-3 rounded-full border border-slate-800/50 bg-slate-900/95 py-2 pr-2 pl-5 text-xs font-medium text-white shadow-xl backdrop-blur-sm";
  const label = document.createElement("span");
  label.textContent = `✨ ${window._t("update.ready")}`;
  const apply = document.createElement("button");
  apply.type = "button";
  apply.className = "rounded-full bg-white px-3 py-1.5 font-semibold text-slate-900 hover:bg-slate-200";
  apply.textContent = window._t("update.apply");
  apply.addEventListener("click", applyAppUpdate);
  const later = document.createElement("button");
  later.type = "button";
  later.className = "rounded-full px-2 py-1 text-slate-400 hover:text-white";
  later.setAttribute("aria-label", window._t("update.later"));
  later.textContent = "×";
  later.addEventListener("click", () => toast.remove());
  toast.append(label, apply, later);
  document.body.appendChild(toast);
}

// Activate the waiting worker only after the draft is safe, then reload once it controls the page
async function applyAppUpdate() {
  if (hasUnsavedDetail()) {
    await closeContactDetail(true);
    if (hasUnsavedDetail()) return;
  }
  if (isDirty && !(await flushDraftNow())) {
    showToast(window._t("update.save_first"), "⚠️", "warning");
    return;
  }
  const registration = await navigator.serviceWorker.getRegistration();
  if (registration && registration.waiting) {
    navigator.serviceWorker.addEventListener(
      "controllerchange",
      () => {
        isDirty = false;
        location.reload();
      },
      { once: true },
    );
    registration.waiting.postMessage("SKIP_WAITING");
  } else {
    isDirty = false;
    location.reload();
  }
}

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").then(
      (registration) => {
        // An update may have finished installing during an earlier visit
        if (registration.waiting && navigator.serviceWorker.controller) showUpdateToast();
        registration.addEventListener("updatefound", () => {
          const worker = registration.installing;
          worker.addEventListener("statechange", () => {
            // Installed while an old worker controls the page: this is an update
            if (worker.state === "installed" && navigator.serviceWorker.controller) showUpdateToast();
          });
        });
      },
      (err) => console.error("ServiceWorker registration failed:", err),
    );
  });
}
