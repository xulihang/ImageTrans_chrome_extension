
// --- IndexedDB cache for remote OCR models ---
const MODEL_CACHE_DB_NAME = 'ImageTransModelCache';
const MODEL_CACHE_STORE = 'models';
const DB_VERSION = 1;

function openModelCacheDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(MODEL_CACHE_DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(MODEL_CACHE_STORE)) {
        db.createObjectStore(MODEL_CACHE_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function getCachedModel(url) {
  const db = await openModelCacheDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MODEL_CACHE_STORE, 'readonly');
    const store = tx.objectStore(MODEL_CACHE_STORE);
    const req = store.get(url);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function cacheModel(url, arrayBuffer) {
  const db = await openModelCacheDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(MODEL_CACHE_STORE, 'readwrite');
    const store = tx.objectStore(MODEL_CACHE_STORE);
    store.put(arrayBuffer, url);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function fetchAndCacheModel(url) {
  // Check cache first
  const cached = await getCachedModel(url);
  if (cached) {
    console.log('Model cache hit:', url);
    return cached;
  }
  console.log('Model cache miss, downloading:', url);
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error('Failed to fetch model: ' + url + ' (status ' + resp.status + ')');
  }
  const arrayBuffer = await resp.arrayBuffer();
  await cacheModel(url, arrayBuffer);
  console.log('Model cached:', url, '(' + (arrayBuffer.byteLength / 1024 / 1024).toFixed(2) + ' MB)');
  return arrayBuffer;
}
// --- End IndexedDB cache ---

// --- IndexedDB for storing translation results ---
const TRANSLATION_DB_NAME = 'ImageTransResults';
const TRANSLATION_STORE = 'translations';
const TRANSLATION_DB_VERSION = 2;

// Normalize a page URL or title for case-insensitive substring matching. For a
// URL, strip the protocol and trailing slash so e.g. "lezhin.com" matches
// "https://lezhin.com/...".
function normalizeField(str) {
  if (!str) return '';
  let s = String(str).toLowerCase().trim();
  s = s.replace(/^(https?:\/\/)+/, '');
  s = s.replace(/\/+$/, '');
  return s;
}

function openTranslationDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(TRANSLATION_DB_NAME, TRANSLATION_DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      const tx = event.target.transaction;
      if (!db.objectStoreNames.contains(TRANSLATION_STORE)) {
        db.createObjectStore(TRANSLATION_STORE);
      }
      const store = tx.objectStore(TRANSLATION_STORE);
      // Add indexes for page URL / title filtering (v2).
      if (!store.indexNames.contains('pageUrl')) {
        store.createIndex('pageUrl', 'pageUrlNorm');
      }
      if (!store.indexNames.contains('pageTitle')) {
        store.createIndex('pageTitle', 'pageTitleNorm');
      }
      // Backfill normalized fields for pre-existing records (v1 -> v2 upgrade).
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = function(ev) {
        const cursor = ev.target.result;
        if (cursor) {
          const rec = cursor.value;
          if (rec && (rec.pageUrlNorm === undefined || rec.pageTitleNorm === undefined)) {
            rec.pageUrlNorm = normalizeField(rec.pageUrl);
            rec.pageTitleNorm = normalizeField(rec.pageTitle);
            cursor.update(rec);
          }
          cursor.continue();
        }
      };
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function computeImageHash(dataURL) {
  const commaIdx = dataURL.indexOf(',');
  const base64Data = commaIdx >= 0 ? dataURL.substring(commaIdx + 1) : dataURL;
  const encoder = new TextEncoder();
  const data = encoder.encode(base64Data);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  const hashHex = hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
  return hashHex;
}

async function saveTranslationResult(originalDataURL, translatedDataURL, imgMap, sourceLang, targetLang, pageUrl, pageTitle) {
  if (!originalDataURL || !translatedDataURL || !imgMap) return;
  try {
    const db = await openTranslationDB();
    const hash = await computeImageHash(originalDataURL);
    const record = {
      originalImage: originalDataURL,
      translatedImage: translatedDataURL,
      imgMap: imgMap,
      timestamp: Date.now(),
      sourceLang: sourceLang,
      targetLang: targetLang,
      pageUrl: pageUrl || '',
      pageTitle: pageTitle || '',
      pageUrlNorm: normalizeField(pageUrl),
      pageTitleNorm: normalizeField(pageTitle)
    };
    return new Promise((resolve, reject) => {
      const tx = db.transaction(TRANSLATION_STORE, 'readwrite');
      const store = tx.objectStore(TRANSLATION_STORE);
      store.put(record, hash);
      tx.oncomplete = () => {
        console.log('Translation result saved to IndexedDB, key:', hash);
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    });
  } catch (e) {
    console.error('Failed to save translation result to IndexedDB:', e);
  }
}

async function getTranslationCache(originalDataURL) {
  if (!originalDataURL) return null;
  try {
    const db = await openTranslationDB();
    const hash = await computeImageHash(originalDataURL);
    return new Promise((resolve, reject) => {
      const tx = db.transaction(TRANSLATION_STORE, 'readonly');
      const store = tx.objectStore(TRANSLATION_STORE);
      const req = store.get(hash);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  } catch (e) {
    console.error('Failed to get translation cache:', e);
    return null;
  }
}

async function listTranslationCache(filter) {
  const db = await openTranslationDB();
  const normFilter = filter ? normalizeField(filter) : '';
  const matches = function(rec) {
    if (!normFilter) return true;
    return ((rec.pageUrlNorm || '') + ' ' + (rec.pageTitleNorm || '')).indexOf(normFilter) !== -1;
  };
  return new Promise((resolve, reject) => {
    const results = [];
    const tx = db.transaction(TRANSLATION_STORE, 'readonly');
    const store = tx.objectStore(TRANSLATION_STORE);
    const req = store.openCursor();
    req.onsuccess = (event) => {
      const cursor = event.target.result;
      if (cursor) {
        if (matches(cursor.value)) {
          results.push({ key: cursor.primaryKey, record: cursor.value });
        }
        cursor.continue();
      } else {
        resolve(results);
      }
    };
    req.onerror = () => reject(req.error);
  });
}

// Return the IndexedDB keys of records matching the given filter, ordered by
// translation time (oldest first). Used by the reader feature. Only the small
// keys are sent to the reader page; each image's dataURL is fetched on demand
// via the getReaderImageByKey message so a single message never carries MBs of
// base64 data (Chrome tolerates it, Firefox drops oversized messages).
async function getReaderImageKeys(filter) {
  const entries = await listTranslationCache(filter);
  const withOrig = entries
    .map(function(e) { return e.record; })
    .filter(function(rec) { return rec && rec.originalImage; });
  withOrig.sort(function(a, b) { return (a.timestamp || 0) - (b.timestamp || 0); });
  const keys = [];
  for (const rec of withOrig) {
    const hash = rec.originalImage ? await computeImageHash(rec.originalImage) : null;
    if (hash) keys.push(hash);
  }
  return keys;
}

// Fetch the original-image dataURL for a single cache key (used by the reader
// page's content script, one image at a time to stay far under Firefox's
// message-size limit).
async function getReaderImageByKey(key) {
  if (!key) return null;
  const db = await openTranslationDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TRANSLATION_STORE, 'readonly');
    const store = tx.objectStore(TRANSLATION_STORE);
    const req = store.get(key);
    req.onsuccess = () => {
      const rec = req.result;
      resolve(rec && rec.originalImage ? rec.originalImage : null);
    };
    req.onerror = () => reject(req.error);
  });
}

async function deleteTranslationCache(key) {
  const db = await openTranslationDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TRANSLATION_STORE, 'readwrite');
    const store = tx.objectStore(TRANSLATION_STORE);
    store.delete(key);
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}

async function clearTranslationCache() {
  const db = await openTranslationDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(TRANSLATION_STORE, 'readwrite');
    const store = tx.objectStore(TRANSLATION_STORE);
    store.clear();
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => reject(tx.error);
  });
}
// --- End IndexedDB for translation results ---

// --- Custom i18n: allow user to override UI language ---
(async function() {
  const { uiLanguage } = await chrome.storage.sync.get({ uiLanguage: '' });
  if (uiLanguage) {
    try {
      const url = chrome.runtime.getURL('_locales/' + uiLanguage + '/messages.json');
      const resp = await fetch(url);
      const messages = await resp.json();
      const original = chrome.i18n.getMessage.bind(chrome.i18n);
      chrome.i18n.getMessage = function(key, subs) {
        if (messages[key]) {
          const msg = messages[key];
          let text = msg.message;
          if (subs !== undefined && subs !== null && msg.placeholders) {
            const subsArr = Array.isArray(subs) ? subs : [subs];
            for (const [name, def] of Object.entries(msg.placeholders)) {
              const m = def.content.match(/^\$(\d+)$/);
              if (m) {
                const val = subsArr[parseInt(m[1]) - 1];
                if (val !== undefined) {
                  text = text.replace(new RegExp('\\$' + name.toUpperCase() + '\\$', 'g'), function() { return val; });
                }
              }
            }
          }
          return text;
        }
        return original(key, subs);
      };
    } catch(e) { /* fall back to browser default */ }
  }
})();

// 使用declarativeNetRequest API处理跨域请求，相关规则在cors_rules.json中定义

let fetchCount = 0;
let useCORS = true;

// 初始化时加载用户的CORS设置（不主动启用，等fetch时再开）
chrome.storage.sync.get({ useCORS: true }, function(items) {
  useCORS = items.useCORS;
});

// 更新CORS规则状态的函数
function updateCORSStatus(enabled) {
  console.log(`更新CORS状态: ${enabled ? '启用' : '禁用'}`);
  if (enabled) {
    chrome.declarativeNetRequest.updateEnabledRulesets({
      enableRulesetIds: ['cors_rules']
    });
  } else {
    chrome.declarativeNetRequest.updateEnabledRulesets({
      disableRulesetIds: ['cors_rules']
    });
  }
}

// 监听来自options页面和content script的消息
chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "updateCORSStatus") {
    useCORS = request.enabled;
    if (!useCORS) {
      updateCORSStatus(false);
    }
    sendResponse();
  } else if (request.action === "enableCORSForFetch") {
    fetchCount++;
    if (fetchCount === 1 && useCORS) {
      updateCORSStatus(true);
    }
    sendResponse();
  } else if (request.action === "disableCORSForFetch") {
    fetchCount = Math.max(0, fetchCount - 1);
    if (fetchCount === 0 && useCORS) {
      updateCORSStatus(false);
    }
    sendResponse();
  } else if (request.action === "proxyFetch") {
    (async () => {
      try {
        const resp = await fetch(request.url, request.options);
        let data;
        const contentType = resp.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          data = await resp.json();
        } else {
          data = await resp.text();
        }
        sendResponse({ ok: resp.ok, status: resp.status, data: data });
      } catch (err) {
        sendResponse({ ok: false, status: 0, data: null, error: err.message });
      }
    })();
    return true;
  } else if (request.action === "translateViaGlm4Flash") {
    (async () => {
      try {
        const resp = await fetch("http://service.basiccat.org:5000/translate/batch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ texts: request.texts, target_lang: request.targetLang })
        });
        if (!resp.ok) {
          sendResponse({ error: "GLM-4-Flash API error: HTTP " + resp.status });
          return;
        }
        const data = await resp.json();
        const translations = data.results.map(function(r) { return r.translated; });
        sendResponse({ texts: translations });
      } catch (err) {
        sendResponse({ error: err.message });
      }
    })();
    return true; // async sendResponse
  } else if (request.action === "downloadImage") {
    (async () => {
      try {
        const resp = await fetch(request.url);
        if (!resp.ok) {
          sendResponse({ error: "Download failed with status " + resp.status });
          return;
        }
        const blob = await resp.blob();
        const reader = new FileReader();
        reader.onloadend = () => {
          sendResponse({ dataURL: reader.result });
        };
        reader.onerror = () => {
          sendResponse({ error: "FileReader failed" });
        };
        reader.readAsDataURL(blob);
      } catch (err) {
        sendResponse({ error: err.message });
      }
    })();
    return true; // async sendResponse
  } else if (request.action === "fetchModel") {
    (async () => {
      try {
        // request.urls: candidate URLs in order of preference, each tried
        // until one is available (typed arrays can't cross the message
        // channel, hence the array copy); request.url: a single URL.
        const urls = request.urls && request.urls.length ? request.urls : [request.url];
        let arrayBuffer = null;
        let lastError = null;
        for (const url of urls) {
          if (!url) continue;
          try {
            arrayBuffer = await fetchAndCacheModel(url);
            break;
          } catch (err) {
            lastError = err;
            console.warn('Model fetch failed:', url, err && err.message);
          }
        }
        if (!arrayBuffer) {
          throw lastError || new Error('Failed to fetch model');
        }
        // Convert to base64 for reliable transfer through postMessage chain
        // (ArrayBuffer can be problematic across SW -> content script -> page)
        const bytes = new Uint8Array(arrayBuffer);
        let binary = '';
        for (let i = 0; i < bytes.byteLength; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        const base64 = btoa(binary);
        sendResponse({ ok: true, base64: base64 });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true; // async sendResponse
  } else if (request.action === "captureVisibleTab") {
    chrome.tabs.captureVisibleTab(null, {format: "png"}, (dataURL) => {
      if (chrome.runtime.lastError) {
        sendResponse({error: chrome.runtime.lastError.message});
      } else {
        sendResponse({dataURL: dataURL});
      }
    });
    return true; // keep sendResponse valid for async callback
  } else if (request.action === "saveTranslationResult") {
    saveTranslationResult(
      request.originalDataURL,
      request.translatedDataURL,
      request.imgMap,
      request.sourceLang,
      request.targetLang,
      request.pageUrl,
      request.pageTitle
    );
    sendResponse({ ok: true });
  } else if (request.action === "getTranslationCache") {
    (async () => {
      const cached = await getTranslationCache(request.originalDataURL);
      sendResponse({ cached: cached });
    })();
    return true; // async sendResponse
  } else if (request.action === "getTranslationCacheAlways") {
    // Same as getTranslationCache but ignores the "use cache" option switch;
    // used by the cache "read" feature which always wants to reuse cached results.
    (async () => {
      const cached = await getTranslationCache(request.originalDataURL);
      sendResponse({ cached: cached });
    })();
    return true; // async sendResponse
  } else if (request.action === "listTranslationCache") {
    (async () => {
      try {
        const entries = await listTranslationCache(request.filter);
        sendResponse({ ok: true, entries: entries });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  } else if (request.action === "deleteTranslationCache") {
    (async () => {
      try {
        await deleteTranslationCache(request.key);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  } else if (request.action === "clearTranslationCache") {
    (async () => {
      try {
        await clearTranslationCache();
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  } else if (request.action === "openPopup") {
    if (typeof chrome.action !== 'undefined' && typeof chrome.action.openPopup === 'function') {
      try {
        const p = chrome.action.openPopup();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch (e) { /* unsupported platform or no trusted user gesture — user can open via toolbar icon */ }
    }
    sendResponse({ ok: true });
  } else if (request === "showOptions") {
    // On Android, chrome.runtime.openOptionsPage can silently fail, so open the
    // options page in a new tab directly.
    if (!/Android/i.test(navigator.userAgent) && typeof chrome.runtime.openOptionsPage === 'function') {
      chrome.runtime.openOptionsPage();
    } else {
      chrome.tabs.create({ url: chrome.runtime.getURL('options.html') });
    }
  } else if (request.action === "openReader") {
    (async () => {
      try {
        console.log('[reader] openReader called, filter =', request.filter || '');
        const filter = request.filter || '';
        // Pass the filter to the reader content script via a URL query param.
        // The reader page's own content script then PULLS the keys from the
        // background (see getReaderImagesForReader) and fetches each image on
        // demand. We deliberately do NOT chrome.tabs.sendMessage the reader tab:
        // Firefox fails (silently, no callback) to deliver a message to a
        // freshly-created remote tab even when the content script is loaded,
        // while the content-script->background direction works reliably.
        const url = 'https://www.basiccat.org/reader.html?imagetrans_filter=' +
          encodeURIComponent(filter);
        let tab = await chrome.tabs.create({ url: url });
        console.log('[reader] reader tab created id =', tab.id, 'status =', tab.status);
        let attempts = 0;
        while (tab.status !== 'complete' && attempts < 50) {
          await new Promise(r => setTimeout(r, 200));
          attempts++;
          tab = await chrome.tabs.get(tab.id);
        }
        console.log('[reader] reader tab settled status =', tab.status, 'after', attempts, 'waits');
        const keys = await getReaderImageKeys(filter);
        console.log('[reader] matched %d keys', keys.length);
        sendResponse({ ok: true, count: keys.length });
      } catch (err) {
        console.error('[reader] openReader error:', err.message, err.stack);
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  } else if (request.action === "getReaderImagesForReader") {
    // Called by the reader page's own content script to PULL the matching keys
    // (filter comes from the reader URL query param). Same direction as every
    // other content-script -> background message, which works in Firefox.
    (async () => {
      try {
        const keys = await getReaderImageKeys(request.filter || '');
        console.log('[reader] getReaderImagesForReader -> %d keys', keys.length);
        sendResponse({ ok: true, keys: keys });
      } catch (err) {
        console.error('[reader] getReaderImagesForReader error:', err.message);
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  } else if (request.action === "getReaderImageByKey") {
    (async () => {
      try {
        console.log('[reader] getReaderImageByKey key =', request.key);
        const dataURL = await getReaderImageByKey(request.key);
        console.log('[reader] getReaderImageByKey found dataURL length =', dataURL ? dataURL.length : 0);
        sendResponse({ ok: true, dataURL: dataURL });
      } catch (err) {
        console.error('[reader] getReaderImageByKey error:', err.message);
        sendResponse({ ok: false, error: err.message });
      }
    })();
    return true;
  }
});

// 扩展安装时输出日志
chrome.runtime.onInstalled.addListener(() => {
  console.log('ImageTrans扩展已安装或更新');
  let parent = chrome.contextMenus.create({
    "id": "imagetrans-menu",
    "title": chrome.i18n.getMessage("ctxmenu_parent"),
    "contexts": ["image"]
  });
  chrome.contextMenus.create({
    "title": chrome.i18n.getMessage("ctxmenu_translate"),
    "parentId": parent,
    "id": "translate",
    "contexts": ["image"]
  });
  chrome.contextMenus.create({
    "title": chrome.i18n.getMessage("ctxmenu_alter"),
    "parentId": parent,
    "id": "alter",
    "contexts": ["image"]
  });
});

chrome.contextMenus.onClicked.addListener(function (info, tab) {
  let message = info.menuItemId+"WithMenu";
  chrome.tabs.sendMessage(tab.id, {message:message,info:info}, function(response) {

  });
});

// Listen for keyboard shortcut commands
chrome.commands.onCommand.addListener(function(command) {
  if (command === "screen-capture-ocr") {
    chrome.tabs.query({active: true, currentWindow: true}, function(tabs) {
      if (tabs.length > 0) {
        chrome.tabs.sendMessage(tabs[0].id, {message: "startScreenCapture"});
      }
    });
  }
});
