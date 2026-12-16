// --- Custom i18n: allow user to override UI language ---
(async function() {
  const { uiLanguage } = await chrome.storage.sync.get({ uiLanguage: '' });
  if (uiLanguage && /^[a-z]{2,3}([-_][A-Za-z]{2,4})?$/.test(uiLanguage)) {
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

// Default PaddleOCR init params (JSON string). Used whenever the option is empty.
// detMean/detStd (not mean/std) are the keys the det model reads for input
// normalization. Softer det_db_thresh (0.3) + box_thresh (0.6) and [0.5,0.5,0.5]
// normalization often fare better on horizontal Chinese text detection.
var PADDLE_OCR_DEFAULT_PARAMS = '{"det_db_thresh":0.3,"det_db_box_thresh":0.6,"detMean":[0.5, 0.5, 0.5],"detStd":[0.5, 0.5, 0.5],"det_db_unclip_ratio":1.5,"erode_size":1}';
var x=0;
var y=0;
var canvas;
var dataURLMap = {};
var serverURL = "https://local.basiccat.org:51043";

// Auto-translate state
var autoTranslating = false;
var autoObserver = null;
var autoMutationObserver = null;
var translatedSrcs = {};
var translatedBoxesMap = {}; // maps src URL -> {dataURL: ..., boxes: [...]} for click-to-inspect
var processingQueue = [];
var isProcessing = false;
var currentAutoImage = null;
var pickingWay = "1";
var useCanvas = true;
var renderTextInFrontend = false;
var renderTextCSS = 'text-align: center;\nborder-radius: 10%;';
var textRenderMode = 'dom'; // 'dom' | 'canvas' — front-end text rendering backend
var textRepairMode = 'white'; // 'white' | 'background' | 'none'
var minFontSize = 14;
var password = "";
var displayName = "";
var sourceLang = "auto";
var targetLang = "auto";
var useOpenAI = false;
var openaiURL = "https://api.deepseek.com/v1";
var openaiKey = "";
var openaiModel = "deepseek-v4-flash";
var openaiPrompt = "";
var openaiExtraParams = "";

// TTS state
var ttsUtterance = null;
var ttsSpeakingBtn = null;
var ttsVoicesLoaded = false;
var ttsVoicesPromise = null;
var ttsPlaybackMode = "source"; // "source", "target", "both"
var ttsSourceVoice = null;
var ttsTargetVoice = null;
var ttsContinuous = false; // continuous TTS across all boxes/images
var ttsGlobalQueue = []; // {source, target, img, boxIdx} objects for continuous read
var ttsQueueIdx = 0;
var ttsDialogList = null; // reference to the result list in current dialog
var ttsIsScreenCapture = false; // true when dialog is from screen/camera capture OCR
var ttsScreenBoxes = null; // boxes array for screen capture dialog
var ocrMethod = "paddleocr";
var useYOLODetection = false;
var useYOLOForJapanese = true;
var translationMode = "imagetrans";
var defaultPresetTranslation = "glm4flash";
var sendRequestsViaBackground = false;
var screenCaptureOverlayMode = false;
var addPinyinToSource = false;
var pinyinProLoaded = false;
var pinyinPendingRequests = {};
var addFuriganaToSource = false;
var furiganaLoaded = false;
var furiganaPendingRequests = {};
var xSpacing = 15;
var ySpacing = 15;
// Layout analysis: group the OCR lines into panels (speech balloons or
// paragraphs) before merging and order the blocks by reading order. The
// method is "heuristic" (panels estimated from line alignment and proximity,
// no model) or "ppdoclayout" (regions detected with PP-DocLayoutV3). When the
// layout analysis checkbox is off, lines are merged geometrically as before.
var layoutAnalysis = true;
var layoutAnalysisMethod = 'heuristic';
// Primary source, plus the GitHub Pages mirror as the fallback. Fetched and
// cached by the background worker, like the PaddleOCR models.
var LAYOUT_MODEL_URLS = [
    'https://modelscope.cn/models/chenmohan/web-sdk-pp-doclayoutv3/resolve/master/model-fp16.onnx',
    'https://chenmohan123.github.io/web-sdk-PP-DocLayoutV3/models/model-fp16.onnx'
];
var LAYOUT_FALLBACK_MODEL_URL = chrome.runtime.getURL('paddleocr/doclayout-model.onnx');
var saveTranslationResult = false;
var useTranslationCache = false;
var autoScroll = false;
var resultDialogHost = null; // shadow host wrapping the OCR result dialog (isolates it from page CSS)
var resultDialogEl = null; // the dialog element inside the shadow root, for annotateInDialog

async function saveTranslationResultToDB(originalDataURL, translatedDataURL, imgMap) {
  if (!saveTranslationResult) return;
  if (!originalDataURL || !translatedDataURL || !imgMap) return;
  try {
    let pageUrl = '';
    let pageTitle = '';
    try { pageUrl = window.location.href; } catch (e) { pageUrl = ''; }
    try { pageTitle = document.title; } catch (e) { pageTitle = ''; }
    chrome.runtime.sendMessage({
      action: "saveTranslationResult",
      originalDataURL: originalDataURL,
      translatedDataURL: translatedDataURL,
      imgMap: imgMap,
      sourceLang: sourceLang,
      targetLang: targetLang,
      pageUrl: pageUrl,
      pageTitle: pageTitle
    });
  } catch (e) {
    console.error('Failed to send translation result to background:', e);
  }
}

async function checkTranslationCache(originalDataURL) {
  if (!useTranslationCache) return null;
  if (!originalDataURL) return null;
  try {
    const response = await new Promise((resolve) => {
      let settled = false;
      // Chrome's sendMessage callback may never fire if the background service
      // worker is cold-starting or the message channel fails. Time out so we
      // never hang the translation queue.
      const timer = setTimeout(() => { if (!settled) { settled = true; resolve(null); } }, 2000);
      chrome.runtime.sendMessage({
        action: "getTranslationCache",
        originalDataURL: originalDataURL
      }, (response) => {
        if (!settled) { settled = true; clearTimeout(timer); resolve(response); }
      });
    });
    return response && response.cached ? response.cached : null;
  } catch (e) {
    console.error('Failed to check translation cache:', e);
    return null;
  }
}

function applyCachedTranslation(src, cached, checkData, img) {
  const boxes = cached.imgMap ? (cached.imgMap.boxes || []) : [];
  const translatedDataURL = cached.translatedImage;
  console.log(replaceImgSrc(src, translatedDataURL, checkData, img, boxes, cached.originalImage || translatedDataURL));
}
// --- End IndexedDB for translation results ---

// Look up the cached translation for a dataURL WITHOUT consulting the
// "use cached results" option (the reader always reuses cached results).
function getCacheAlways(dataURL) {
  return new Promise(function(resolve) {
    try {
      chrome.runtime.sendMessage({
        action: "getTranslationCacheAlways",
        originalDataURL: dataURL
      }, function(response) {
        resolve(response && response.cached ? response.cached : null);
      });
    } catch (e) {
      resolve(null);
    }
  });
}

// Fetch a single original image's dataURL from the background by its IndexedDB
// key. Images are pulled one at a time so no single message ever carries MBs of
// base64 data.
function getReaderImageByKeyData(key) {
  return new Promise(function(resolve) {
    try {
      chrome.runtime.sendMessage({ action: "getReaderImageByKey", key: key }, function(response) {
        console.log('[reader-cs] getReaderImageByKey(%s) -> dataURL length %d, ok=%s',
          key, response && response.dataURL ? response.dataURL.length : 0, response && String(response.ok));
        resolve(response && response.ok ? response.dataURL : null);
      });
    } catch (e) {
      console.error('[reader-cs] getReaderImageByKey threw:', e);
      resolve(null);
    }
  });
}

// Render a list of original-image dataURLs into <img> elements, then run the
// normal translation flow on each so that clicking an image opens the result
// dialog with TTS.
function renderReaderDataURLs(dataURLs) {
  if (!dataURLs || dataURLs.length === 0) return 0;
  // Prefer a dedicated container if the hosted page exposes one, else insert at
  // the top of the body so it doesn't disturb the page layout.
  var container = document.getElementById('imagetrans-reader') || document.body;
  for (var i = 0; i < dataURLs.length; i++) {
    var dataURL = dataURLs[i];
    if (!dataURL) continue;
    var img = document.createElement('img');
    img.src = dataURL;
    img.style.cssText = 'display:block;max-width:100%;height:auto;margin:0 auto 8px;';
    // Tag it so the auto-translate observer doesn't also try to process it.
    img.setAttribute('data-imagetrans-reader', '1');
    container.appendChild(img);
    // Reuse a cached translation when available (always, ignoring the option),
    // else run the normal flow.
    setTimeout(async function(im) {
      try {
        const cached = await getCacheAlways(im.src);
        if (cached && cached.translatedImage) {
          applyCachedTranslation(im.src, cached, true, im);
          return;
        }
      } catch (e) { /* fall through to normal translate */ }
      ajax(im.src, im, true, true);
    }, 50 * i, img);
  }
  return dataURLs.length;
}

// Fetch each key's image dataURL from the background, one at a time, to stay
// far under the message-size limit (which in Firefox is much smaller than
// Chrome's and silently drops oversized messages).
async function readerDataURLsFromKeys(keys) {
  const out = [];
  for (let i = 0; i < keys.length; i++) {
    const d = await getReaderImageByKeyData(keys[i]);
    if (d) out.push(d);
  }
  return out;
}

// Insert the reader's original images as <img> elements (run the normal
// translation flow on each). Accepts a list of IndexedDB keys (new path) or a
// list of dataURLs / storage.local fallback (old path).
async function injectReaderImages(count, payloadKeys) {
  console.log('[reader-cs] injectReaderImages received: count =', count,
    'payload is', Array.isArray(payloadKeys) ? 'array len ' + payloadKeys.length : String(payloadKeys),
    'first =', Array.isArray(payloadKeys) ? String(payloadKeys[0]).slice(0, 30) : 'n/a');
  let dataURLs = null;
  // Older callers pass the actual list of images; new callers pass keys.
  if (payloadKeys && Array.isArray(payloadKeys) && payloadKeys.length && !/^data:/.test(String(payloadKeys[0]))) {
    // Treat payload as keys -> fetch each image individually.
    dataURLs = await readerDataURLsFromKeys(payloadKeys);
  } else {
    // Already a list of dataURLs (old path), or nothing.
    dataURLs = payloadKeys || null;
  }
  if (!dataURLs) {
    try {
      const data = await new Promise(function(resolve) {
        chrome.storage.local.get('imagetrans_reader_images', resolve);
      });
      dataURLs = data && data.imagetrans_reader_images ? data.imagetrans_reader_images : [];
    } catch (e) {
      console.error('injectReaderImages: storage read failed', e);
    }
    // Clean up the temporary storage (message-payload path writes no storage).
    chrome.storage.local.remove('imagetrans_reader_images', function(){});
  }
  return renderReaderDataURLs(dataURLs);
}

// Self-init for the reader page. The background no longer push-messages the
// reader tab (Firefox silently fails to deliver a message to a fresh remote
// tab); instead the reader page's own content script PULLS the matching keys
// and then fetches each image, using only the content-script -> background
// message direction. The filter is read from our own URL (?imagetrans_filter=...).
async function readerSelfInit() {
  // Only run on the exact reader page (www.basiccat.org/reader.html), not on any
  // other page whose URL happens to contain the substring "reader.html".
  let url = null;
  try { url = new URL(window.location.href); } catch (e) { url = null; }
  if (!url) return;
  if (!/^www\.basiccat\.org$/i.test(url.hostname) || url.pathname !== '/reader.html') return;
  console.log('[reader-cs] reader self-init on', window.location.href);
  const filter = url.searchParams.get('imagetrans_filter') || '';
  let keys = [];
  try {
    const resp = await new Promise(function(resolve) {
      let settled = false;
      const timer = setTimeout(function(){ if(!settled){ settled=true; resolve(null); } }, 5000);
      chrome.runtime.sendMessage({ action: 'getReaderImagesForReader', filter: filter }, function(r) {
        if (!settled) { settled = true; clearTimeout(timer); resolve(r); }
      });
    });
    keys = (resp && resp.ok && Array.isArray(resp.keys)) ? resp.keys : [];
    console.log('[reader-cs] pulled %d keys for filter "%s"', keys.length, filter);
  } catch (e) {
    console.error('[reader-cs] reader self-init pull failed:', e);
  }
  if (keys.length === 0) return;
  // The script runs at document_start; ensure the DOM (body) exists before we
  // append images.
  if (!document.body) {
    await new Promise(function(resolve) {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', resolve, { once: true });
      } else {
        resolve();
      }
    });
  }
  const dataURLs = await readerDataURLsFromKeys(keys);
  renderReaderDataURLs(dataURLs);
}

// Run the reader self-init on every page load; it no-ops unless on reader.html.
readerSelfInit();

chrome.storage.sync.get({
    serverURL: serverURL,
    pickingWay: pickingWay,
    password: password,
    displayName: displayName,
    useCanvas: true,
    renderTextInFrontend: false,
    renderTextCSS: renderTextCSS,
    textRenderMode: 'dom',
    minFontSize: 14,
    sourceLang: sourceLang,
    targetLang: targetLang,
    useOpenAI: false,
    openaiURL: 'https://api.deepseek.com/v1',
    openaiKey: '',
    openaiModel: 'deepseek-v4-flash',
    openaiPrompt: '',
    openaiExtraParams: '{"thinking":{"type":"disabled"}}',
    ocrMethod: 'paddleocr',
    useYOLODetection: false,
    useYOLOForJapanese: true,
    paddleDetModel: 'small',
    paddleRecModel: 'tiny',
    paddleExecutionProvider: 'webgpu',
    paddleOCRParams: PADDLE_OCR_DEFAULT_PARAMS,
    translationMode: 'imagetrans',
    defaultPresetTranslation: defaultPresetTranslation,
    sendRequestsViaBackground: false,
    screenCaptureOverlay: false,
    addPinyinToSource: false,
    addFuriganaToSource: false,
    showFloatingButton: false,
    floatingBtnAction: 'translate',
    screenCaptureInstantOCR: false,
    ttsPlaybackMode: "source",
    ttsSourceVoice: "",
    ttsTargetVoice: "",
    ttsContinuous: false,
    xSpacing: 15,
    ySpacing: 15,
    layoutAnalysis: true,
    layoutAnalysisMethod: 'heuristic',
    saveTranslationResult: false,
    useTranslationCache: false,
    autoScroll: false,
    textRepairMode: 'white'
}, async function(items) {
    if (items.serverURL) {
        serverURL = items.serverURL;
    }
    if (items.pickingWay) {
        pickingWay = items.pickingWay;
    }
    if (items.password) {
        password = items.password;
    }
    if (items.displayName) {
        displayName = items.displayName;
    }
    if (items.sourceLang) {
        sourceLang = items.sourceLang;
    }
    if (items.targetLang) {
        targetLang = items.targetLang;
    }
    if (items.useCanvas != undefined) {
        useCanvas = items.useCanvas;
    }
    if (items.renderTextInFrontend != undefined) {
        renderTextInFrontend = items.renderTextInFrontend;
    }
    if (items.renderTextCSS != undefined) {
        renderTextCSS = items.renderTextCSS;
    }
    if (items.textRenderMode !== undefined) {
        textRenderMode = items.textRenderMode;
    }
    if (items.textRepairMode !== undefined) {
        textRepairMode = items.textRepairMode;
    }
    if (items.minFontSize != undefined) {
        minFontSize = items.minFontSize;
    }
    if (items.useOpenAI != undefined) {
        useOpenAI = items.useOpenAI;
        if (useOpenAI) {
            renderTextInFrontend = true;
        }
    }
    if (items.openaiURL) {
        openaiURL = items.openaiURL;
    }
    if (items.openaiKey) {
        openaiKey = items.openaiKey;
    }
    if (items.openaiModel) {
        openaiModel = items.openaiModel;
    }
    if (items.openaiPrompt) {
        openaiPrompt = items.openaiPrompt;
    }
    if (items.openaiExtraParams !== undefined) {
        openaiExtraParams = items.openaiExtraParams;
    }
    if (items.ocrMethod) {
        ocrMethod = items.ocrMethod;
    }
    if (items.useYOLODetection != undefined) {
        useYOLODetection = items.useYOLODetection;
    }
    if (items.useYOLOForJapanese != undefined) {
        useYOLOForJapanese = items.useYOLOForJapanese;
    }
    if (items.paddleDetModel) {
        paddleDetModel = items.paddleDetModel;
    }
    if (items.paddleRecModel) {
        paddleRecModel = items.paddleRecModel;
    }
    if (items.paddleExecutionProvider) {
        paddleExecutionProvider = items.paddleExecutionProvider;
    }
    if (items.paddleOCRParams !== undefined) {
        try {
            // Empty/blank stored value falls back to the default params so the
            // tuned defaults apply even for existing users who never set them.
            paddleOCRParams = JSON.parse(items.paddleOCRParams || PADDLE_OCR_DEFAULT_PARAMS) || {};
        } catch (e) {
            console.warn('[ImageTrans] Invalid paddleOCRParams JSON, ignored:', items.paddleOCRParams);
            paddleOCRParams = {};
        }
        paddleOCRParamsSig = JSON.stringify(paddleOCRParams);
    }
    if (items.translationMode) {
        translationMode = items.translationMode;
    }
    if (items.defaultPresetTranslation) {
        defaultPresetTranslation = items.defaultPresetTranslation;
    }
    if (items.xSpacing != undefined) {
        xSpacing = items.xSpacing;
    }
    if (items.ySpacing != undefined) {
        ySpacing = items.ySpacing;
    }
    if (items.layoutAnalysis != undefined) {
        layoutAnalysis = items.layoutAnalysis === true;
    }
    if (items.layoutAnalysisMethod) {
        layoutAnalysisMethod = items.layoutAnalysisMethod;
    }
    if (items.sendRequestsViaBackground != undefined) {
        sendRequestsViaBackground = items.sendRequestsViaBackground;
    }
    if (items.screenCaptureOverlay !== undefined) {
        screenCaptureOverlayMode = items.screenCaptureOverlay === true;
    }
    if (items.addPinyinToSource !== undefined) {
        addPinyinToSource = items.addPinyinToSource;
    }
    if (items.addFuriganaToSource !== undefined) {
        addFuriganaToSource = items.addFuriganaToSource;
    }
    if (items.showFloatingButton !== undefined) {
        showFloatingButton = items.showFloatingButton;
    }
    if (items.floatingBtnAction !== undefined) {
        floatingBtnAction = items.floatingBtnAction;
    }
    if (items.screenCaptureInstantOCR !== undefined) {
        screenCaptureInstantOCR = items.screenCaptureInstantOCR;
    }
    if (items.ttsPlaybackMode !== undefined) {
        ttsPlaybackMode = items.ttsPlaybackMode;
    }
    if (items.ttsSourceVoice !== undefined) {
        ttsSourceVoice = items.ttsSourceVoice;
    }
    if (items.ttsTargetVoice !== undefined) {
        ttsTargetVoice = items.ttsTargetVoice;
    }
    if (items.ttsContinuous !== undefined) {
        ttsContinuous = items.ttsContinuous;
    }
    if (items.saveTranslationResult !== undefined) {
        saveTranslationResult = items.saveTranslationResult;
    }
    if (items.useTranslationCache !== undefined) {
        useTranslationCache = items.useTranslationCache;
    }
    if (items.autoScroll !== undefined) {
        autoScroll = items.autoScroll;
    }
    if (showFloatingButton) {
        createFloatingButton();
        startFloatingBtnObserver();
    }
});

document.addEventListener("mousemove",function(e){
    mousemove(e);
})

chrome.runtime.onMessage.addListener(
  function(request, sender, sendResponse) {
    console.log(sender.tab ?
                "from a content script:" + sender.tab.url :
                "from the extension");

    // Messages from the extension background/pages use request.action.
    if (request && request.action === "injectReaderImages") {
      // The background passes the IndexedDB keys (request.keys); older callers
      // passed the images directly (request.images). injectReaderImages handles
      // both, fetching each image's dataURL on demand when given keys.
      injectReaderImages(request.count, request.keys || request.images).then(function(n) {
        sendResponse({ ok: true, injected: n });
      });
      return true;
    }

    var message =request.message;
    console.log(message);

    var coordinate = {x:x,y:y};
    if (pickingWay === "1"){
        coordinate.x = window.innerWidth/2;
        coordinate.y = window.innerHeight/2;
    }

    if (message == "hello"){
        sendResponse({farewell: "goodbye"});
    } else if (message=="translate"){
        document.body.classList.add("imagetrans-wait");
        var e=getImage(coordinate.x, coordinate.y, request.check);
        var src=getImageSrc(e);
        ajax(src,e,true,true);
    }else if (message == "translateWithMenu") {
        var e = getImageBySrc(request.info.srcUrl)
        ajax(request.info.srcUrl,e,true,true);
    }else if (message == "alterWithMenu") {
        console.log("alter")
        console.log(request.info)
        var e = getImageBySrc(request.info.srcUrl)
        alterLanguage(e);
    }else if (message == "getsrconly"){
        var e=getImage(coordinate.x,coordinate.y,request.check);
        var src=getImageSrc(e);
        setTimeout(function(){
          navigator.clipboard.writeText(src)
            .then(() => {
              console.log('Text copied to clipboard');
              alert(chrome.i18n.getMessage("alert_copied", src));
            })
            .catch(err => {
              // This can happen if the user denies clipboard permissions:
              console.error('Could not copy text: ', err);
              alert(err);
          });
        },500);
    }else if (message=="alterlanguage"){
        var e=getImage(coordinate.x,coordinate.y,request.check);
        alterLanguage(e);
    }else if (message == "getAutoTranslateState") {
        sendResponse({active: autoTranslating});
    }else if (message == "toggleAutoTranslate") {
        if (autoTranslating) {
            stopAutoTranslate();
        } else {
            startAutoTranslate();
        }
        sendResponse({active: autoTranslating});
    }else if (message == "startScreenCapture") {
        startScreenCapture();
    }else if (message == "startCameraCapture") {
        startCameraCapture();
    }

  }
);

console.log("loaded");

function fetchViaBackground(url, options) {
    return new Promise(function(resolve, reject) {
        chrome.runtime.sendMessage({
            action: 'proxyFetch',
            url: url,
            options: options
        }, function(response) {
            if (chrome.runtime.lastError) {
                reject(new Error(chrome.runtime.lastError.message));
                return;
            }
            if (response.error) {
                reject(new Error(response.error));
                return;
            }
            resolve(response);
        });
    });
}

async function doFetch(url, options) {
    if (sendRequestsViaBackground) {
        return fetchViaBackground(url, options);
    }
    try {
        const resp = await fetch(url, options);
        // A CSP/CORS/network block can surface as a rejected promise, or in some
        // Firefox paths resolve a synthetic response with no usable data. Fall
        // back to the background in either case so page CSP (e.g. an <meta>
        // default-src that excludes external hosts) can't silently break requests.
        if (!resp || (typeof resp.status === 'number' && resp.status === 0) || resp.type === 'error' || resp.type === 'opaqueredirect') {
            return fetchViaBackground(url, options);
        }
        let data;
        const contentType = resp.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
            data = await resp.json();
        } else {
            data = await resp.text();
        }
        return { ok: resp.ok, status: resp.status, data: data };
    } catch (e) {
        return fetchViaBackground(url, options);
    }
}

async function ajax(src,img,checkData,showOverlay){
    if (!(await ensureSetupDone())) {
        document.body.classList.remove("imagetrans-wait");
        if (autoTranslating) {
            stopAutoTranslate();
            var allImgs = document.getElementsByTagName("img");
            for (var oi = 0; oi < allImgs.length; oi++) {
                hideTranslatingOverlay(allImgs[oi]);
            }
        }
        return;
    }
    if (useOpenAI) {
        return ajaxOpenAI(src, img, checkData, showOverlay);
    }
    if (translationMode === "local") {
        if (sourceLang === "auto" || targetLang === "auto") {
            alert(chrome.i18n.getMessage("alert_set_langpair"));
            chrome.runtime.sendMessage("showOptions");
            document.body.classList.remove("imagetrans-wait");
            return;
        }
        return ajaxMyMemory(src, img, checkData, showOverlay);
    }
    let data = {src:src};
    if ((src.startsWith("blob:") || useCanvas || renderTextInFrontend) && img) {
        try {
            let dataURL;
            if (src in dataURLMap) {
                dataURL = dataURLMap[src];
            }else{
                dataURL = await getDataURLFromImg(img);
                dataURLMap[src] = dataURL;
            }
            data = {src:dataURL,saveToFile:"true"};
            // Check cache before sending to server
            const cached = await checkTranslationCache(dataURL);
            if (cached && cached.translatedImage) {
                document.body.classList.remove("imagetrans-wait");
                if (showOverlay && img) hideTranslatingOverlay(img);
                applyCachedTranslation(src, cached, checkData, img);
                return;
            }
        } catch (error) {
            console.log(error);
        }
    }
    if (showOverlay && img) {
        showTranslatingOverlay(img);
    }
    if (sourceLang != "auto") {
        data["sourceLang"] = sourceLang;
    }
    if (targetLang != "auto") {
        data["targetLang"] = targetLang;
    }
    if (!displayName) {
        displayName = "default";
    }
    data["displayName"] = displayName;
    data["password"] = password;
    data["headless"] = "true";
    if (renderTextInFrontend) {
        data["withoutImage"] = "true";
    }
    console.log(data);
    try {
        const post = async (url, payload) => {
            if (url.indexOf("https://service.basiccat.org:51043") != -1) {
              if (!sourceLang || !targetLang || sourceLang === "auto" || targetLang === "auto") {
                alert(chrome.i18n.getMessage("alert_set_langpair"));
                chrome.runtime.sendMessage("showOptions");
                document.body.classList.remove("imagetrans-wait");
                return;
              }
            }
            // Convert payload to application/x-www-form-urlencoded to match jQuery's default behavior
            const params = new URLSearchParams();
            for (const k in payload) {
                if (!Object.prototype.hasOwnProperty.call(payload, k)) continue;
                const v = payload[k];
                // Skip undefined/null to avoid sending "undefined" strings
                if (v === undefined || v === null) continue;
                params.append(k, v);
            }
            const resp = await doFetch(url + '/translate', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8'
                },
                body: params.toString(),
                cache: 'no-store'
            });
            if (!resp.ok) {
                throw new Error('Network response was not ok: ' + resp.status);
            }
            return resp.data;
        };

        try {
            const respData = await post(serverURL, data);
            console.log(respData);
            document.body.classList.remove("imagetrans-wait");
            if (!respData["imgMap"]) {
                alert(chrome.i18n.getMessage("alert_bad_result"));
            } else if (renderTextInFrontend && respData["imgMap"] && respData["imgMap"]["boxes"]) {
                var boxes = respData["imgMap"]["boxes"];
                renderTranslatedImage(data.src, boxes).then(translatedDataURL => {
                    console.log(replaceImgSrc(src, translatedDataURL, checkData, img, boxes, data.src));
                    saveTranslationResultToDB(data.src, translatedDataURL, respData["imgMap"]);
                });
            } else {
                var dataURL = "data:image/jpeg;base64," + respData["img"];
                var boxes = respData["imgMap"]["boxes"];
                console.log(replaceImgSrc(src, dataURL, checkData, img, boxes, data.src));
                saveTranslationResultToDB(data.src, dataURL, respData["imgMap"]);
            }
        } catch (err) {
            document.body.classList.remove("imagetrans-wait");
            console.log('Request failed:', err);
            if (serverURL === "https://local.basiccat.org:51043") {
                var usePublic = confirm(chrome.i18n.getMessage("confirm_failed_connect"));
                if (usePublic) {
                    serverURL = "https://service.basiccat.org:51043";
                    document.body.classList.add("imagetrans-wait");
                    try {
                        const respData = await post(serverURL, data);
                        console.log(respData);
                        document.body.classList.remove("imagetrans-wait");
                        if (!respData["img"]) {
                            alert(chrome.i18n.getMessage("alert_bad_result"));
                        } else if (renderTextInFrontend && respData["imgMap"] && respData["imgMap"]["boxes"]) {
                            var fbBoxes = respData["imgMap"]["boxes"];
                            var fbDataURL = "data:image/jpeg;base64," + respData["img"];
                            renderTranslatedImage(respData["img"], fbBoxes).then(translatedDataURL => {
                                console.log(replaceImgSrc(src, translatedDataURL, checkData, img, fbBoxes, fbDataURL));
                                saveTranslationResultToDB(respData["img"], translatedDataURL, respData["imgMap"]);
                            });
                        } else {
                            var fbDataURL = "data:image/jpeg;base64," + respData["img"];
                            var fbBoxes = respData["imgMap"]["boxes"];
                            console.log(replaceImgSrc(src, fbDataURL, checkData, img, fbBoxes, fbDataURL));
                            saveTranslationResultToDB(respData["img"], fbDataURL, respData["imgMap"]);
                        }
                    } catch (err2) {
                        document.body.classList.remove("imagetrans-wait");
                        alert(chrome.i18n.getMessage("alert_connect_failed"));
                    }
                } else {
                    if (sourceLang === "auto" || targetLang === "auto") {
                        alert(chrome.i18n.getMessage("alert_set_langpair"));
                        chrome.runtime.sendMessage("showOptions");
                        document.body.classList.remove("imagetrans-wait");
                        return;
                    }
                    await ajaxMyMemory(src, img, checkData, showOverlay);
                }
            } else {
                alert(chrome.i18n.getMessage("alert_connect_failed"));
            }
        }
    } catch (e) {
        document.body.classList.remove("imagetrans-wait");
        console.log(e);
    }
    if (showOverlay && img) {
        hideTranslatingOverlay(img);
    }
}

async function ajaxMyMemory(src, img, checkData, showOverlay) {
    console.log("Using PaddleOCR + MyMemory for translation");
    document.body.classList.add("imagetrans-wait");
    // Yield so the browser renders the wait cursor before OCR blocks the thread
    await yieldToBrowser();

    try {
        let dataURL;
        if (src in dataURLMap) {
            dataURL = dataURLMap[src];
        } else if (img) {
            dataURL = await getDataURLFromImg(img);
            dataURLMap[src] = dataURL;
        } else {
            throw new Error("Cannot get image data for OCR");
        }
        // Check cache before running OCR
        const cached = await checkTranslationCache(dataURL);
        if (cached && cached.translatedImage) {
            document.body.classList.remove("imagetrans-wait");
            if (showOverlay && img) hideTranslatingOverlay(img);
            applyCachedTranslation(src, cached, checkData, img);
            return;
        }
        if (showOverlay && img) {
            showTranslatingOverlay(img);
        }
        let boxes = await paddleOCR(dataURL, sourceLang);

        const sourceTexts = [];
        for (const box of boxes) {
            const sourceText = box.source || box.text || box.target || '';
            sourceTexts.push(sourceText);
        }

        if (sourceTexts.length === 0 || sourceTexts.every(function(t) { return !t; })) {
            document.body.classList.remove("imagetrans-wait");
            alert(chrome.i18n.getMessage("alert_no_text"));
            if (showOverlay && img) {
                hideTranslatingOverlay(img);
            }
            return;
        }

        if (defaultPresetTranslation === "original") {
            // Fill the recognized source text back so OCR results can be viewed in place.
            for (let i = 0; i < boxes.length; i++) {
                boxes[i].target = sourceTexts[i] || '';
            }
        } else if (defaultPresetTranslation === "blank") {
            // Skip translation entirely and leave the text regions empty.
            for (let i = 0; i < boxes.length; i++) {
                boxes[i].target = '';
            }
        } else if (defaultPresetTranslation === "glm4flash") {
            let reflowedTexts = sourceTexts.map(function(t) { return reflowText(sourceLang, t); });
            let translations;
            try {
                translations = await Promise.race([
                    translateUsingGlm4Flash(reflowedTexts),
                    new Promise(function(_, reject) {
                        setTimeout(function() { reject(new Error("glm4flash timeout")); }, 20000);
                    })
                ]);
            } catch (e) {
                console.warn("glm4flash translation timed out or failed, falling back to mymemory:", e);
                translations = null;
            }
            if (translations) {
                for (let i = 0; i < boxes.length && i < translations.length; i++) {
                    boxes[i].target = translations[i] || '';
                }
            } else {
                // Fallback to mymemory
                for (let i = 0; i < boxes.length; i++) {
                    if (sourceTexts[i]) {
                        boxes[i].target = await translateUsingMyMemory(sourceTexts[i]);
                    } else {
                        boxes[i].target = '';
                    }
                }
            }
        } else {
            for (let i = 0; i < boxes.length; i++) {
                if (sourceTexts[i]) {
                    boxes[i].target = await translateUsingMyMemory(sourceTexts[i]);
                } else {
                    boxes[i].target = '';
                }
            }
        }

        document.body.classList.remove("imagetrans-wait");

        const translatedDataURL = await renderTranslatedImage(dataURL, boxes);
        console.log(replaceImgSrc(src, translatedDataURL, checkData, img, boxes, dataURL));
        saveTranslationResultToDB(dataURL, translatedDataURL, {boxes: boxes});

    } catch (err) {
        document.body.classList.remove("imagetrans-wait");
        console.error('Translation failed:', err);
        alert(chrome.i18n.getMessage("alert_translation_failed", err.message));
    }
    if (showOverlay && img) {
        hideTranslatingOverlay(img);
    }
}

async function translateUsingMyMemory(source) {
    try {
        let sl = sourceLang === "auto" ? "ja" : sourceLang;
        let tl = targetLang === "auto" ? "en" : targetLang;
        source = reflowText(sl, source);
        let url = "https://api.mymemory.translated.net/get?";
        url = url + "q=" + encodeURIComponent(source);
        url = url + "&langpair=" + sl + "|" + tl;
        let resp = await fetchViaBackground(url);
        let o = resp.data;
        if (!resp.ok || !o || !o.responseData) {
            return "";
        }
        return o.responseData.translatedText;
    } catch (error) {
        console.error(error);
        return "";
    }
}

function translateUsingGlm4Flash(sourceTexts) {
    return new Promise(function(resolve, reject) {
        let tl = targetLang === "auto" ? "en" : targetLang;
        chrome.runtime.sendMessage({
            action: "translateViaGlm4Flash",
            texts: sourceTexts,
            targetLang: tl
        }, function(response) {
            if (response && response.texts) {
                resolve(response.texts);
            } else {
                var errMsg = "GLM-4-Flash translation failed: " + (response && response.error);
                console.error(errMsg);
                reject(new Error(errMsg));
            }
        });
    });
}

function reflowText(sourceLang, source) {
    if (sourceLang === "ja" || sourceLang === "zh") {
        return source.replace(/\n/g, "");
    }
    return source.replace(/\n/g, " ");
}

async function ajaxOpenAI(src, img, checkData, showOverlay) {
    console.log("Using OpenAI for translation");
    if (!openaiURL || !openaiKey) {
        alert(chrome.i18n.getMessage("alert_openai_not_configured"));
        document.body.classList.remove("imagetrans-wait");
        return;
    }
    document.body.classList.add("imagetrans-wait");
    // Yield so the browser renders the wait cursor before OCR blocks the thread
    await yieldToBrowser();

    try {
        // Step 1: Get image dataURL
        let dataURL;
        if (src in dataURLMap) {
            dataURL = dataURLMap[src];
        } else if (img) {
            dataURL = await getDataURLFromImg(img);
            dataURLMap[src] = dataURL;
        } else {
            throw new Error("Cannot get image data for OCR");
        }

        // Check cache before running OCR/translation
        const cached = await checkTranslationCache(dataURL);
        if (cached && cached.translatedImage) {
            document.body.classList.remove("imagetrans-wait");
            if (showOverlay && img) hideTranslatingOverlay(img);
            applyCachedTranslation(src, cached, checkData, img);
            return;
        }

        if (showOverlay && img) {
            showTranslatingOverlay(img);
        }

        // Step 2: OCR (text detection + coordinates)
        let boxes;
        if (ocrMethod === "paddleocr") {
            if (sourceLang === "auto") {
                alert(chrome.i18n.getMessage("alert_set_langpair"));
                chrome.runtime.sendMessage("showOptions");
                document.body.classList.remove("imagetrans-wait");
                if (showOverlay && img) {
                    hideTranslatingOverlay(img);
                }
                return;
            }
            boxes = await paddleOCR(dataURL, sourceLang);
        } else {
            const ocrData = {
                src: dataURL,
                saveToFile: "true",
                displayName: displayName || "default",
                password: password,
                withoutImage: "true",
                headless: "true"
            };
            if (sourceLang !== "auto") ocrData["sourceLang"] = sourceLang;
            if (targetLang !== "auto") ocrData["targetLang"] = targetLang;

            const ocrParams = new URLSearchParams();
            for (const k in ocrData) {
                if (ocrData[k] !== undefined && ocrData[k] !== null) {
                    ocrParams.append(k, ocrData[k]);
                }
            }

            const ocrResponse = await doFetch(serverURL + '/translate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
                body: ocrParams.toString(),
                cache: 'no-store'
            });

            if (!ocrResponse.ok) {
                throw new Error('ImageTrans OCR failed: HTTP ' + ocrResponse.status);
            }

            const ocrResult = ocrResponse.data;
            if (!ocrResult["imgMap"] || !ocrResult["imgMap"]["boxes"]) {
                throw new Error('ImageTrans did not return text boxes. Is it running correctly?');
            }

            boxes = ocrResult["imgMap"]["boxes"];
        }

        // Step 3: Extract source texts from boxes
        const sourceTexts = [];
        for (const box of boxes) {
            const sourceText = box.source || box.text || box.target || '';
            sourceTexts.push(sourceText);
        }

        if (sourceTexts.length === 0 || sourceTexts.every(function(t) { return !t; })) {
            document.body.classList.remove("imagetrans-wait");
            alert(chrome.i18n.getMessage("alert_no_text"));
            if (showOverlay && img) {
                hideTranslatingOverlay(img);
            }
            return;
        }

        // Step 4: Call OpenAI API for translation
        const actualTargetLang = targetLang === 'auto' ? 'English' : targetLang;
        let prompt = openaiPrompt
            .replace(/\{sourceLang\}/g, sourceLang)
            .replace(/\{targetLang\}/g, actualTargetLang)
            .replace(/\{texts\}/g, JSON.stringify(sourceTexts));

        const apiUrl = openaiURL.replace(/\/+$/, '') + '/chat/completions';

        const openaiResponse = await fetchViaBackground(apiUrl, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': 'Bearer ' + openaiKey
            },
            body: JSON.stringify(Object.assign({
                model: openaiModel,
                messages: [{ role: 'user', content: prompt }]
            }, parseOpenAIExtraParams()))
        });
        console.log(prompt);
        console.log(openaiResponse);
        if (!openaiResponse.ok) {
            const errText = typeof openaiResponse.data === 'string'
                ? openaiResponse.data
                : (openaiResponse.error || ('HTTP ' + openaiResponse.status));
            throw new Error('OpenAI API error HTTP ' + openaiResponse.status + ': ' + errText);
        }

        const openaiResult = openaiResponse.data;
        console.log(openaiResult);
        const content = openaiResult.choices[0].message.content;

        // Step 5: Parse translated texts
        let translatedTexts;
        try {
            translatedTexts = JSON.parse(content);
        } catch (e) {
            const match = content.match(/```(?:json)?\s*([\s\S]*?)```/);
            if (match) {
                translatedTexts = JSON.parse(match[1]);
            } else {
                throw new Error('Failed to parse translation response as JSON. Response: ' + content.substring(0, 200));
            }
        }

        if (!Array.isArray(translatedTexts)) {
            if (translatedTexts && translatedTexts.translations) {
                translatedTexts = translatedTexts.translations;
            } else if (translatedTexts && translatedTexts.texts) {
                translatedTexts = translatedTexts.texts;
            } else {
                throw new Error('Expected a JSON array of translated texts. Got: ' + content.substring(0, 200));
            }
        }

        // Step 6: Map translations back to boxes
        for (let i = 0; i < boxes.length && i < translatedTexts.length; i++) {
            boxes[i].target = translatedTexts[i];
        }

        document.body.classList.remove("imagetrans-wait");

        // Step 7: Render on canvas
        const translatedDataURL = await renderTranslatedImage(dataURL, boxes);
        console.log(replaceImgSrc(src, translatedDataURL, checkData, img, boxes, dataURL));
        saveTranslationResultToDB(dataURL, translatedDataURL, {boxes: boxes});

    } catch (err) {
        document.body.classList.remove("imagetrans-wait");
        console.error('Translation failed:', err);
        alert(chrome.i18n.getMessage("alert_translation_failed", err.message));
    }
    if (showOverlay && img) {
        hideTranslatingOverlay(img);
    }
}

function getDataURLFromImg(img) {
    // First try to get data URL directly from the already-loaded img element via canvas.
    // This works for same-origin images but fails on cross-origin (tainted canvas).
    try {
        var c = document.createElement("canvas");
        c.width = img.naturalWidth;
        c.height = img.naturalHeight;
        var ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        return Promise.resolve(c.toDataURL("image/webp", 0.8));
    } catch (e) {
        // Cross-origin — fall through to CORS reload
    }

    // Second try: reload via new Image() with crossOrigin to avoid canvas tainting.
    // The browser may serve it from cache, so this can still be fast.
    var src = img.src;
    if (src) {
        return new Promise(function(resolve, reject) {
            var reloaded = new Image();
            reloaded.crossOrigin = "anonymous";
            reloaded.onload = function() {
                try {
                    var c2 = document.createElement("canvas");
                    c2.width = reloaded.naturalWidth;
                    c2.height = reloaded.naturalHeight;
                    var ctx2 = c2.getContext('2d');
                    ctx2.drawImage(reloaded, 0, 0);
                    resolve(c2.toDataURL("image/webp", 0.8));
                } catch (e2) {
                    var rect = img.getBoundingClientRect();
                    resolve(captureImageViaFetch(src, rect));
                }
            };
            reloaded.onerror = function() {
                var rect = img.getBoundingClientRect();
                resolve(captureImageViaFetch(src, rect));
            };
            reloaded.src = src;
        });
    }

    // No src, fall back to fetch
    var rect = img.getBoundingClientRect();
    return captureImageViaFetch(img.src, rect);
};

// Hide/restore all translation overlays so a viewport screenshot doesn't include them.
function hideAllOverlays() {
    var overlays = document.querySelectorAll('.imagetrans-overlay');
    for (var i = 0; i < overlays.length; i++) {
        overlays[i].style.visibility = 'hidden';
    }
}
function restoreAllOverlays() {
    var overlays = document.querySelectorAll('.imagetrans-overlay');
    for (var i = 0; i < overlays.length; i++) {
        overlays[i].style.visibility = '';
    }
}

function compressToWebP(dataURL, quality) {
	quality = quality || 0.8;
	return new Promise((resolve, reject) => {
		const img = new Image();
		img.onload = function() {
			const c = document.createElement("canvas");
			c.width = img.naturalWidth;
			c.height = img.naturalHeight;
			const ctx = c.getContext('2d');
			ctx.drawImage(img, 0, 0);
			resolve(c.toDataURL("image/webp", quality));
		};
		img.onerror = reject;
		img.src = dataURL;
	});
}

function captureImageViaBackgroundDownload(src) {
    return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({action: "downloadImage", url: src}, (response) => {
            if (chrome.runtime.lastError) {
                reject(new Error("Background download failed: " + chrome.runtime.lastError.message));
                return;
            }
            if (!response || response.error) {
                reject(new Error("Background download failed: " + (response ? response.error : "no response")));
                return;
            }
            compressToWebP(response.dataURL, 0.8).then(resolve).catch(reject);
        });
    });
}

function captureImageViaFetch(src, rect) {
    return new Promise((resolve) => {
        chrome.runtime.sendMessage({action: "enableCORSForFetch"}, () => {
            fetch(src, {cache: 'force-cache'})
                .then(response => {
                    if (!response.ok) {
                        throw new Error('Fetch failed with status ' + response.status);
                    }
                    return response.blob();
                })
                .then(blob => {
                    return new Promise((resolve, reject) => {
                        const reader = new FileReader();
                        reader.onloadend = () => {
                            compressToWebP(reader.result, 0.8).then(resolve).catch(reject);
                        };
                        reader.onerror = function(e) {
                            reject(e);
                        };
                        reader.readAsDataURL(blob);
                    });
                })
                .catch(err => {
                    return captureImageViaBackgroundDownload(src);
                })
                .catch(err => {
                    return captureImageViaScreenshot(rect);
                })
                .then(resolve)
                .finally(() => {
                    chrome.runtime.sendMessage({action: "disableCORSForFetch"});
                });
        });
    });
}

function captureImageViaScreenshot(rect) {
    // Hide translation overlays before capturing, so a fixed-position overlay
    // doesn't get baked into the crop. Restore them after the screenshot returns.
    hideAllOverlays();
    return new Promise((resolve, reject) => {
        // Wait one frame so the browser repaints without the overlays.
        setTimeout(function() {
            try {
                chrome.runtime.sendMessage({action: "captureVisibleTab"}, (response) => {
                    restoreAllOverlays();
                    if (chrome.runtime.lastError) {
                        reject(new Error("Screenshot failed: " + chrome.runtime.lastError.message));
                        return;
                    }
                    if (!response || !response.dataURL) {
                        reject(new Error("Screenshot returned no dataURL"));
                        return;
                    }
                    var img = new Image();
                    img.onload = function() {
                        if (!canvas) {
                            canvas = document.createElement("canvas");
                        }
                        var scale = img.naturalWidth / window.innerWidth;
                        var sx = rect.left * scale;
                        var sy = rect.top * scale;
                        var sw = rect.width * scale;
                        var sh = rect.height * scale;
                        canvas.width = sw;
                        canvas.height = sh;
                        var ctx = canvas.getContext('2d');
                        ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
                        resolve(canvas.toDataURL("image/webp", 0.8));
                    };
                    img.onerror = function() {
                        reject(new Error("Failed to load screenshot image"));
                    };
                    img.src = response.dataURL;
                });
            } catch (e) {
                restoreAllOverlays();
                reject(e);
            }
        }, 50);
    });
}

function parseFontCSS(cssText) {
    const style = {
        fontFamily: 'sans-serif',
        fontWeight: '',
        fontStyle: '',
        color: '#000000',
        textAlign: 'left',
        textTransform: '',
        backgroundColor: '#FFFFFF',
        borderRadius: { value: 0, unit: 'px' },
        strokeColor: '#FFFFFF',
        strokeWidth: null,
        textShadows: []
    };
    if (!cssText) return style;
    const rules = cssText.split(';').map(s => s.trim()).filter(Boolean);
    for (const rule of rules) {
        const colonIdx = rule.indexOf(':');
        if (colonIdx === -1) continue;
        const prop = rule.substring(0, colonIdx).trim().toLowerCase();
        const val = rule.substring(colonIdx + 1).trim();
        switch (prop) {
            case 'font-family': style.fontFamily = val; break;
            case 'font-weight': style.fontWeight = val; break;
            case 'font-style': style.fontStyle = val; break;
            case 'color': style.color = val; break;
            case 'text-align': if (['left','center','right'].includes(val)) style.textAlign = val; break;
            case 'text-transform': if (['uppercase','lowercase','capitalize'].includes(val)) style.textTransform = val; break;
            case 'background-color': style.backgroundColor = val; break;
            case 'border-radius':
                if (val.endsWith('%')) {
                    const pct = parseFloat(val);
                    if (pct > 0) style.borderRadius = { value: pct, unit: '%' };
                } else {
                    const px = parseFloat(val);
                    if (px > 0) style.borderRadius = { value: px, unit: 'px' };
                }
                break;
            case '-webkit-text-stroke-color': style.strokeColor = val; break;
            case '-webkit-text-stroke-width': style.strokeWidth = parseFloat(val) || null; break;
            case 'text-shadow': style.textShadows = parseTextShadows(val); break;
        }
    }
    return style;
}

// Parse CSS `text-shadow` into an array of {dx, dy, blur, color}. Colors may
// appear before or after the offsets; comma separates multiple shadows.
function parseTextShadows(str) {
    const list = [];
    const parts = str.split(',').map(s => s.trim()).filter(Boolean);
    for (const part of parts) {
        // Split off the color (a token that is not a number or length unit).
        const tokens = part.split(/\s+/).filter(Boolean);
        let color = null;
        const nums = [];
        for (const tok of tokens) {
            if (color === null && /^[#a-zA-Z]/.test(tok) && isNaN(parseFloat(tok))) {
                color = tok;
            } else if (!isNaN(parseFloat(tok))) {
                nums.push(parseFloat(tok));
            } else if (color === null) {
                color = tok; // e.g. named color
            }
        }
        const dx = nums[0] || 0;
        const dy = nums[1] || 0;
        const blur = nums[2] || 0;
        list.push({ dx: dx, dy: dy, blur: blur, color: color || '#000000' });
    }
    return list;
}

function buildFontString(fontSize, style) {
    const parts = [];
    if (style.fontStyle) parts.push(style.fontStyle);
    if (style.fontWeight) parts.push(style.fontWeight);
    parts.push(`${fontSize}px`);
    parts.push(style.fontFamily);
    return parts.join(' ');
}

function applyTextTransform(text, transform) {
    switch (transform) {
        case 'uppercase': return text.toUpperCase();
        case 'lowercase': return text.toLowerCase();
        case 'capitalize': return text.replace(/\b\w/g, c => c.toUpperCase());
        default: return text;
    }
}

// Sample the ring just outside a text box to estimate the local background
// color. Gathers the four border strips of a region slightly larger than the
// box, then takes the per-channel median. Returns 'rgb(r,g,b)' or null when
// there is nothing meaningful to sample.
function detectBackgroundColor(img, box) {
    if (!img) return null;
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return null;
    const geo = box.geometry || {};
    const bx = Math.round(geo.X || geo.x || 0);
    const by = Math.round(geo.Y || geo.y || 0);
    const bw = Math.round(geo.width || 0);
    const bh = Math.round(geo.height || 0);
    if (bw <= 0 || bh <= 0) return null;

    // A sampling ring just outside the box (larger than a typical stroke so the
    // sampled band avoids the text glyphs themselves).
    const m = Math.max(4, Math.round(Math.min(bw, bh) * 0.15));
    const cw = Math.min(bw + 2 * m, w);
    const ch = Math.min(bh + 2 * m, h);
    if (cw <= 0 || ch <= 0) return null;

    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    // Source top-left, clamped so the sampling region stays on the image.
    const ox = Math.max(0, Math.min(bx - m, w - cw));
    const oy = Math.max(0, Math.min(by - m, h - ch));
    ctx.drawImage(img, ox, oy, cw, ch, 0, 0, cw, ch);
    let data;
    try { data = ctx.getImageData(0, 0, cw, ch).data; } catch (e) { return null; }

    // Box edges in sampling-canvas coordinates.
    const innerL = bx - ox;
    const innerR = innerL + bw;
    const innerT = by - oy;
    const innerB = innerT + bh;

    // Collect pixels from the 4 border strips (each 2px wide, corners excluded).
    const pixels = [];
    const collect = function(atX, atY) {
        if (atX < 0 || atX >= cw || atY < 0 || atY >= ch) return;
        const i = (atY * cw + atX) * 4;
        pixels.push(data[i], data[i + 1], data[i + 2]);
    };
    // Top strip
    for (let x = Math.max(0, innerL) + 1; x < Math.min(cw, innerR) - 1; x++) { collect(x, innerT - 1); collect(x, innerT - 2); }
    // Bottom strip
    for (let x = Math.max(0, innerL) + 1; x < Math.min(cw, innerR) - 1; x++) { collect(x, innerB); collect(x, innerB + 1); }
    // Left strip
    for (let y = Math.max(0, innerT) + 1; y < Math.min(ch, innerB) - 1; y++) { collect(innerL - 1, y); collect(innerL - 2, y); }
    // Right strip
    for (let y = Math.max(0, innerT) + 1; y < Math.min(ch, innerB) - 1; y++) { collect(innerR, y); collect(innerR + 1, y); }

    if (pixels.length === 0) return null;
    const r = medianChannel(pixels, 0);
    const g = medianChannel(pixels, 1);
    const b = medianChannel(pixels, 2);
    return 'rgb(' + r + ',' + g + ',' + b + ')';
}

// Per-channel median of a flattened [r,g,b, ...] pixel buffer.
function medianChannel(buffer, offset) {
    const vals = [];
    for (let i = offset; i < buffer.length; i += 3) vals.push(buffer[i]);
    vals.sort((a, b) => a - b);
    return vals[Math.floor(vals.length / 2)];
}

function fillRoundRect(ctx, x, y, w, h, borderRadius) {
    let r = borderRadius.value;
    if (borderRadius.unit === '%') {
        r = (Math.min(w, h) * r) / 100;
    }
    if (r <= 0) {
        ctx.fillRect(x, y, w, h);
        return;
    }
    r = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.arcTo(x + w, y, x + w, y + r, r);
    ctx.lineTo(x + w, y + h - r);
    ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
    ctx.lineTo(x + r, y + h);
    ctx.arcTo(x, y + h, x, y + h - r, r);
    ctx.lineTo(x, y + r);
    ctx.arcTo(x, y, x + r, y, r);
    ctx.closePath();
    ctx.fill();
}

async function renderTranslatedImage(base64Image, boxes) {
    // Canvas mode is the "safe" backend: it never picks up host-page styles, so
    // users who hit issues like gray text boxes on pages with aggressive CSS can
    // force it here. DOM mode (the default) is more capable (RTL bidi, vertical
    // text, full user CSS) and falls back to canvas only when unavailable/errors.
    if (textRenderMode === 'canvas') {
        return renderTranslatedImageCanvas(base64Image, boxes);
    }
    if (typeof htmlToImage === 'undefined' || !htmlToImage.toCanvas) {
        return renderTranslatedImageCanvas(base64Image, boxes);
    }
    try {
        return await renderTranslatedImageDOM(base64Image, boxes);
    } catch (e) {
        console.warn('[ImageTrans] DOM text rendering failed, falling back to canvas.', e);
        return renderTranslatedImageCanvas(base64Image, boxes);
    }
}

// Strong directional characters — the scripts that decide a line's direction.
// Digits, punctuation, spaces and emoji are direction-neutral and never vote.
function isRTLChar(cp) {
    return (cp >= 0x0590 && cp <= 0x05FF) || // Hebrew
           (cp >= 0x0600 && cp <= 0x08FF) || // Arabic + Arabic Supplement
           (cp >= 0xFB50 && cp <= 0xFDFF) || // Arabic Presentation Forms-A
           (cp >= 0xFE70 && cp <= 0xFEFF);   // Arabic Presentation Forms-B
}

function isLTRChar(ch) {
    return /[a-zA-ZÀ-˿Ͱ-ӿऀ-࿿Ḁ-῿⺀-�]/.test(ch);
}

// Detect text direction (RTL vs LTR) by majority of the strong directional
// characters, so one Latin word at the start of an Arabic sentence (a brand
// name, a URL, an untranslated term) can't flip the whole line. Used when the
// language pair doesn't tell us the direction (see getRenderedTextDirection).
function detectTextDirection(text) {
    let rtl = 0;
    let ltr = 0;
    for (const ch of text) {
        const cp = ch.codePointAt(0);
        if (isRTLChar(cp)) rtl++;
        else if (isLTRChar(ch)) ltr++;
    }
    return rtl > ltr ? 'rtl' : 'ltr';
}

// Languages written right-to-left. Knowing the language lets a box be laid out
// RTL even when its text has no strong direction of its own (digits,
// punctuation, a Latin brand name inside an Arabic line).
var RTL_LANGUAGES = ['ar', 'fa', 'he', 'ur', 'ps', 'sd', 'ug', 'yi', 'dv', 'ckb', 'prs', 'skr', 'bal'];

function isRTLLanguage(lang) {
    if (!lang) return false;
    // Tolerate regional variants like "ar-EG".
    return RTL_LANGUAGES.indexOf(String(lang).toLowerCase().split(/[-_]/)[0]) !== -1;
}

// Language of the text actually drawn in a box. ImageTrans' "original" preset
// fills target with the recognized source text, so an unchanged target means the
// source language is what gets rendered; otherwise it is the translation, i.e.
// the target language.
function getRenderedTextLang(box) {
    var srcText = box.source || box.text || '';
    if (srcText && box.target === srcText) return sourceLang;
    return targetLang;
}

// Direction to lay out a box's text. A right-to-left rendered language wins over
// content sniffing; otherwise the first strong character decides.
function getRenderedTextDirection(box, text) {
    if (isRTLLanguage(getRenderedTextLang(box))) return 'rtl';
    return detectTextDirection(text);
}

// Binary-search the largest font-size that fits the box without overflowing.
// Returns { fit, used } where fit is the largest size that fits the box and
// used is the size actually applied (which may be raised to `minimum`).
function fitBoxFontSize(el, upperBound, minimum) {
    const cw = el.clientWidth;
    const ch = el.clientHeight;
    const tol = 1;
    const min = (typeof minimum === 'number' && minimum > 0) ? minimum : 4;
    let lo = 4;
    let hi = Math.max(4, Math.min(upperBound || Math.min(ch, 200), 200));
    let best = lo;
    for (let i = 0; i < 12; i++) {
        const mid = (lo + hi) / 2;
        el.style.setProperty('font-size', mid + 'px', 'important');
        if (el.scrollWidth <= cw + tol && el.scrollHeight <= ch + tol) {
            best = mid;
            lo = mid;
        } else {
            hi = mid;
        }
        if (hi - lo < 0.5) break;
    }
    const fit = Math.floor(best);
    const used = Math.max(min, fit);
    el.style.setProperty('font-size', used + 'px', 'important');
    return { fit: fit, used: used };
}

function loadImageElement(base64Image) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error('Failed to load image for DOM rendering'));
        if (base64Image.startsWith("data:")) {
            img.src = base64Image;
        } else {
            img.src = 'data:image/jpeg;base64,' + base64Image;
        }
    });
}


// Render translated text by building a real DOM overlay and rasterizing it with
// html-to-image (SVG foreignObject -> native browser layout). This makes Arabic
// RTL bidi and CSS like writing-mode behave exactly as in a browser, and lets the
// user's renderTextCSS apply verbatim instead of being converted to canvas props.
//
// The base image is NOT placed inside the DOM: Safari cannot rasterize an <img>
// inside SVG foreignObject (it comes out blank), so the image is drawn directly
// on the result canvas and the rasterized text overlay is composited on top. The
// container passed to html-to-image therefore holds only the text boxes with a
// transparent background, letting the base image show through between them.
//
// html-to-image re-reads each node via getComputedStyle() and paints those
// computed values, so the host page's stylesheet can override the inline text
// styles below and turn the boxes gray. Marking every declaration !important
// makes the inline styles beat any page rule (including the page's own
// !important rules), so the captured image always shows black text on the
// intended background.
//
// `all: initial` itself must stay NON-important: html-to-image clones each node
// and re-applies the computed styles with non-important priority, and a leftover
// `all: initial !important` in the clone would override all of those re-applied
// values back to `initial` — blanking the text overlay. The explicit !important
// longhands below still win over page rules, which is what protects the boxes.
function importantCss(css) {
    return css.split(';').map(function(seg) {
        const s = seg.trim();
        if (!s) return '';
        if (/^all\s*:/i.test(s)) return s;
        if (/!\s*important\s*$/i.test(s)) return s;
        return s + ' !important';
    }).join(';');
}

async function renderTranslatedImageDOM(base64Image, boxes) {
    const img = await loadImageElement(base64Image);
    const natW = img.naturalWidth;
    const natH = img.naturalHeight;
    if (!natW || !natH) throw new Error('Invalid image dimensions');

    // The wrapper is positioned off-screen; the container (the node passed to
    // html-to-image) must sit at 0,0 in its own coordinates. html-to-image clones
    // the captured node into an SVG foreignObject, and an off-screen offset on
    // that node would be carried over, producing a transparent output image.
    const wrapper = document.createElement('div');
    wrapper.style.cssText = importantCss(
        'all:initial;display:block;position:fixed;left:-99999px;top:0;' +
        'width:' + natW + 'px;height:' + natH + 'px;'
    );

    // Text-only overlay; a transparent background lets the base image show
    // through where there is no text box when composited in the final canvas.
    const container = document.createElement('div');
    container.style.cssText = importantCss(
        'all:initial;display:block;position:relative;left:0;top:0;' +
        'width:' + natW + 'px;height:' + natH + 'px;' +
        'background-color:transparent;'
    );

    const clampBox = function(x, y, w, h) {
        x = Math.max(0, x);
        y = Math.max(0, y);
        w = Math.min(w, natW - x);
        h = Math.min(h, natH - y);
        return { x: x, y: y, w: w, h: h };
    };

    const userCssHasDirection = /(^|[;])\s*direction\s*:/.test(renderTextCSS);

    // Respect an explicit font-size in the user CSS as an upper bound; otherwise autofit freely.
    let userFontSize = null;
    const fontMatch = renderTextCSS.match(/font-size\s*:\s*([^;]+)/i);
    if (fontMatch) {
        const m = fontMatch[1].trim().match(/^([\d.]+)\s*(px|rem|em)?$/);
        if (m) {
            const n = parseFloat(m[1]);
            userFontSize = (m[2] === 'em' || m[2] === 'rem') ? n * 16 : n;
        }
    }

    // Base text styles first; the user's text CSS is appended last so it can
    // override any of them. overflow:hidden is kept so auto-fit text normally
    // clips at the box edge. When the minimum font size makes the text overflow,
    // the element is grown to the full text block and moved, so the background
    // paints over the whole overflow region too.
    // -webkit-text-fill-color is inherited and is NOT always reset by `all:
    // initial`; if a page sets it, the text would render gray even though
    // `color` is black, so it is pinned explicitly.
    const textBaseCSS =
        'all:initial;position:absolute;display:block;box-sizing:border-box;margin:0;padding:2px;' +
        'overflow:hidden;line-height:1.3;color:#000;-webkit-text-fill-color:#000;' +
        'background-color:#fff;font-family:sans-serif;';

    wrapper.appendChild(container);
    (document.body || document.documentElement).appendChild(wrapper);

    for (const box of boxes) {
        const geo = box.geometry || {};
        const bx = geo.X || geo.x || 0;
        const by = geo.Y || geo.y || 0;
        const bw = geo.width || geo.Width || 0;
        const bh = geo.height || geo.Height || 0;
        const targetText = box.target || '';
        if (bw <= 0 || bh <= 0 || !targetText) continue;

        const c = clampBox(bx, by, bw, bh);
        if (c.w <= 0 || c.h <= 0) continue;

        // Single layer: background + text live on one element. When the minimum
        // font size makes the text overflow, the element grows to cover the whole
        // text block (so the overflow region keeps the background) and then moves
        // so that block stays inside the image.
        const el = document.createElement('div');
        let elCSS = importantCss(
            textBaseCSS +
            'left:' + c.x + 'px;top:' + c.y + 'px;' +
            'width:' + c.w + 'px;height:' + c.h + 'px;' +
            renderTextCSS
        );
        if (textRepairMode === 'none') {
            // Don't paint a background over the original text; just overlay.
            elCSS += ';background-color:transparent!important;';
        } else if (textRepairMode === 'background') {
            const detected = detectBackgroundColor(img, box);
            if (detected) elCSS += ';background-color:' + detected + '!important;';
        }
        el.style.cssText = elCSS;
        if (!userCssHasDirection) {
            el.style.setProperty('direction', getRenderedTextDirection(box, targetText), 'important');
        }
        el.textContent = targetText;
        container.appendChild(el);
        const sized = fitBoxFontSize(el, userFontSize, minFontSize);
        if (sized.used > sized.fit) {
            // The minimum font size pushed the text above what the box can hold.
            // scrollWidth/Height give the full text extents. Grow the element to
            // those extents so the background paints over the overflow too, then
            // move it so the grown block stays inside the image. Because the box
            // grows, the original text underneath is still covered by the white
            // background even after the move.
            const textW = Math.min(el.scrollWidth, natW);
            const textH = Math.min(el.scrollHeight, natH);
            el.style.setProperty('width', textW + 'px', 'important');
            el.style.setProperty('height', textH + 'px', 'important');
            let nx = c.x;
            let ny = c.y;
            if (nx + textW > natW) nx = Math.max(0, natW - textW);
            if (ny + textH > natH) ny = Math.max(0, natH - textH);
            if (nx !== c.x) el.style.setProperty('left', nx + 'px', 'important');
            if (ny !== c.y) el.style.setProperty('top', ny + 'px', 'important');
        }
    }

    try {
        // Rasterize just the text overlay (transparent background).
        const overlayCanvas = await htmlToImage.toCanvas(container, {
            width: natW,
            height: natH,
            canvasWidth: natW,
            canvasHeight: natH,
            skipFonts: true,
            pixelRatio: 1
        });
        // Composite: draw the base image directly, then the text overlay on top.
        const out = document.createElement('canvas');
        out.width = natW;
        out.height = natH;
        const ctx = out.getContext('2d');
        ctx.drawImage(img, 0, 0, natW, natH);
        ctx.drawImage(overlayCanvas, 0, 0, natW, natH);
        return out.toDataURL('image/webp', 0.8);
    } finally {
        wrapper.remove();
    }
}

function renderTranslatedImageCanvas(base64Image, boxes) {
    console.log(renderTextCSS)
    const textStyle = parseFontCSS(renderTextCSS);
    console.log(textStyle)
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = function() {
            const c = document.createElement("canvas");
            c.width = img.naturalWidth;
            c.height = img.naturalHeight;
            const ctx = c.getContext('2d');

            ctx.drawImage(img, 0, 0);

            const clampBox = function(x, y, w, h) {
                x = Math.max(0, x);
                y = Math.max(0, y);
                w = Math.min(w, c.width - x);
                h = Math.min(h, c.height - y);
                return { x: x, y: y, w: w, h: h };
            };

            for (const box of boxes) {
                const geo = box.geometry || {};
                const bx = geo.X || geo.x || 0;
                const by = geo.Y || geo.y || 0;
                const bw = geo.width || geo.Width || 0;
                const bh = geo.height || geo.Height || 0;
                const targetText = box.target || '';
                if (bw <= 0 || bh <= 0 || !targetText) continue;

                const c2 = clampBox(bx, by, bw, bh);
                const displayText = applyTextTransform(targetText, textStyle.textTransform);

                const fontSize = calcFontSize(ctx, displayText, c2.w, c2.h, textStyle);
                ctx.font = buildFontString(fontSize, textStyle);

                // Lay out the wrapped text; when the minimum font size forces it
                // larger than the box, the text block (lines x widest line) is what
                // we draw over, so the background also fills the overflow region.
                const textLines = wrapLines(ctx, displayText, c2.w - 4);
                const lineHeight = fontSize * 1.3;
                const blockW = c2.w;
                const blockH = (textLines.length - 1) * lineHeight + fontSize;
                let bw2 = blockW;
                let bh2 = Math.max(c2.h, blockH);

                // Shift the whole block (background + text) so it stays inside the
                // image; start from the box origin, growing down, then clamp up.
                let tx = c2.x;
                let ty = c2.y;
                if (ty + bh2 > c.height) ty = Math.max(0, c.height - bh2);
                // Keep the widest line from running off the right/left edge.
                let maxLineW = 0;
                for (let li = 0; li < textLines.length; li++) {
                    const w = ctx.measureText(textLines[li]).width;
                    if (w > maxLineW) maxLineW = w;
                }
                if (maxLineW + 4 > c.width) {
                    maxLineW = c.width - 4;
                    bw2 = c.width;
                } else if (maxLineW + 4 > bw2) {
                    bw2 = maxLineW + 4;
                }
                if (textStyle.textAlign === 'center') {
                    const half = bw2 / 2;
                    if (tx + bw2 > c.width) tx = Math.max(0, c.width - bw2);
                    if (tx < 0) tx = 0;
                } else if (textStyle.textAlign === 'right') {
                    if (tx + bw2 > c.width) tx = Math.max(0, c.width - bw2);
                } else {
                    if (tx + bw2 > c.width) tx = Math.max(0, c.width - bw2);
                }

                // Cover the whole text block with the background, then draw text.
                // The fill color can be the user-configured background color, a
                // color matched to the local background, or nothing at all.
                let fillColor = textStyle.backgroundColor;
                if (textRepairMode === 'background') {
                    const detected = detectBackgroundColor(img, box);
                    if (detected) fillColor = detected;
                }
                if (textRepairMode !== 'none') {
                    ctx.fillStyle = fillColor;
                    fillRoundRect(ctx, tx, ty, bw2, bh2, textStyle.borderRadius);
                }

                ctx.fillStyle = textStyle.color;
                ctx.textBaseline = 'top';
                ctx.strokeStyle = textStyle.strokeColor;
                if (textStyle.strokeWidth !== null) {
                    ctx.lineWidth = textStyle.strokeWidth;
                }
                drawTextBox(ctx, displayText, tx, ty, bw2, bh2, fontSize, textStyle);
            }

            resolve(c.toDataURL('image/webp', 0.8));
        };
        img.onerror = function() {
            reject(new Error('Failed to load translated image'));
        };
        if (base64Image.startsWith("data:")) {
            img.src = base64Image;
        } else {        
            img.src = 'data:image/jpeg;base64,' + base64Image;
        }
    });
}

function calcFontSize(ctx, text, maxWidth, maxHeight, textStyle) {
    const padding = 2;
    const availWidth = maxWidth - padding * 2;
    const availHeight = maxHeight - padding * 2;
    if (availWidth <= 0 || availHeight <= 0) return 16;

    const lineHeightRatio = 1.3;
    let lo = 16;
    let hi = Math.min(availHeight, 200);

    // Binary search for the largest font size that fits
    let bestSize = lo;
    for (let i = 0; i < 15; i++) {
        const mid = (lo + hi) / 2;
        ctx.font = buildFontString(mid, textStyle);
        const lines = wrapLines(ctx, text, availWidth);
        const totalHeight = lines.length * mid * lineHeightRatio;
        if (totalHeight <= availHeight) {
            bestSize = mid;
            lo = mid;
        } else {
            hi = mid;
        }
        if (hi - lo < 1) break;
    }
    return Math.max((typeof minFontSize === 'number' && minFontSize > 0) ? minFontSize : 4, Math.floor(bestSize));
}

function isCJK(ch) {
    const cp = ch.codePointAt(0);
    return (cp >= 0x4E00 && cp <= 0x9FFF) ||   // CJK Unified Ideographs
           (cp >= 0x3400 && cp <= 0x4DBF) ||   // CJK Extension A
           (cp >= 0x3040 && cp <= 0x309F) ||   // Hiragana
           (cp >= 0x30A0 && cp <= 0x30FF) ||   // Katakana
           (cp >= 0xAC00 && cp <= 0xD7AF) ||   // Hangul
           (cp >= 0x3000 && cp <= 0x303F) ||   // CJK punctuation
           (cp >= 0xFF00 && cp <= 0xFFEF);     // Fullwidth forms
}

function tokenizeForWrap(text) {
    const tokens = [];
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (isCJK(ch)) {
            tokens.push(ch);
            i++;
        } else if (/\s/.test(ch)) {
            let space = '';
            while (i < text.length && /\s/.test(text[i])) {
                space += text[i];
                i++;
            }
            tokens.push(space);
        } else {
            let seq = '';
            while (i < text.length && !isCJK(text[i]) && !/\s/.test(text[i])) {
                seq += text[i];
                i++;
            }
            tokens.push(seq);
        }
    }
    return tokens;
}

function wrapLines(ctx, text, maxWidth) {
    const lines = [];
    const tokens = tokenizeForWrap(text);
    const hasSpaces = /\s/.test(text);
    let line = '';
    for (const token of tokens) {
        const testLine = line + token;
        if (ctx.measureText(testLine).width > maxWidth) {
            if (line.length > 0) {
                lines.push(line);
                line = hasSpaces ? token.trimStart() : token;
            } else {
                // Single token wider than maxWidth — force char split
                for (const ch of token) {
                    const chTest = line + ch;
                    if (ctx.measureText(chTest).width > maxWidth && line.length > 0) {
                        lines.push(line);
                        line = ch;
                    } else {
                        line = chTest;
                    }
                }
            }
        } else {
            line = testLine;
        }
    }
    if (line.length > 0) lines.push(line);
    return lines;
}

function drawTextBox(ctx, text, x, y, maxWidth, maxHeight, fontSize, textStyle) {
    const padding = 2;
    const availWidth = maxWidth - padding * 2;
    ctx.font = buildFontString(fontSize, textStyle);
    if (textStyle.strokeWidth === null) {
        ctx.lineWidth = Math.max(2, fontSize * 0.15);
    }
    const lineHeight = fontSize * 1.3;
    const lines = wrapLines(ctx, text, availWidth);
    let lineY = y + padding;
    for (let i = 0; i < lines.length; i++) {
        let lineX = x + padding;
        if (textStyle.textAlign === 'center') {
            lineX = x + maxWidth / 2;
            ctx.textAlign = 'center';
        } else if (textStyle.textAlign === 'right') {
            lineX = x + maxWidth - padding;
            ctx.textAlign = 'right';
        } else {
            ctx.textAlign = 'left';
        }
        // CSS `text-shadow` outlines are drawn as offset fills behind the text,
        // mirroring how the DOM renderer applies a multi-directional text-shadow.
        for (let si = 0; si < textStyle.textShadows.length; si++) {
            const s = textStyle.textShadows[si];
            ctx.save();
            if (s.blur > 0) {
                ctx.fillStyle = s.color;
                ctx.shadowColor = s.color;
                ctx.shadowBlur = s.blur;
                ctx.shadowOffsetX = s.dx;
                ctx.shadowOffsetY = s.dy;
                ctx.fillText(lines[i], lineX, lineY);
            } else {
                ctx.fillStyle = s.color;
                ctx.translate(s.dx, s.dy);
                ctx.fillText(lines[i], lineX, lineY);
            }
            ctx.restore();
        }
        ctx.strokeText(lines[i], lineX, lineY);
        ctx.fillStyle = textStyle.color;
        ctx.fillText(lines[i], lineX, lineY);
        lineY += lineHeight;
    }
}

function isSupportWebp(elem) {
    let _isSupportWebp = true;
  
    if (!!(elem.getContext && elem.getContext('2d'))) {
      // was able or not to get WebP representation
      _isSupportWebp = elem.toDataURL('image/webp').indexOf('data:image/webp') == 0;
    }
    else {
      // very old browser like IE 8, canvas not supported
      _isSupportWebp = false;
    }
    return _isSupportWebp;
}


function mousemove(event){
    var e = event || window.event;//为了兼容ie和火狐
    //console.log(e.clientX);
    //console.log(e.clientY);
    x = e.clientX;//鼠标所在的x坐标
    y = e.clientY;//鼠标所在的y坐标
};

// PaddleOCR page-context bridge
var paddleInjected = false;
var paddleInitDone = false;
var paddleCurrentModelKey = null;
var paddleInitResolver = null;
var paddlePendingRequests = {};
var ppocrv6_small_rec = chrome.runtime.getURL('paddleocr/rec.onnx');
var ppocrv6_small_dict = chrome.runtime.getURL('paddleocr/ppocrv6_dict.txt');
// Detection model choice: "small" (bundled, PP-OCRv6, accurate, the default)
// or "tiny" (downloaded from ModelScope on first use). Detection runs once per
// image, so keep the accurate small model by default. Language-specific det
// models (e.g. Japanese small, Arabic) keep their own.
var paddleDetModel = "small";
var PADDLE_DET_SMALL_URL = chrome.runtime.getURL('paddleocr/PP-OCRv6_det_small.onnx');
var PADDLE_DET_TINY_URL = 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.9.1/onnx/PP-OCRv6/det/PP-OCRv6_det_tiny.onnx';
// Recognition model choice for the default Chinese/English: "tiny" (downloaded
// from ModelScope on first use, fastest, the default) or "small" (bundled,
// paddleocr/rec.onnx, higher accuracy). Recognition runs per detected region,
// so tiny gives the biggest speedup. Language-specific rec models (e.g.
// Japanese, Arabic, Korean) keep their own model.
var paddleRecModel = "tiny";
// Inference engine for ONNX Runtime: "webgpu" (GPU, default, faster on phones) or "wasm" (CPU).
// Falls back to wasm automatically when WebGPU is unavailable.
var paddleExecutionProvider = "webgpu";
var PADDLE_REC_SMALL_URL = chrome.runtime.getURL('paddleocr/rec.onnx');
var PADDLE_REC_TINY_URL = 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.9.1/onnx/PP-OCRv6/rec/PP-OCRv6_rec_tiny.onnx';
// Extra PaddleOCR init params configured in options, e.g. {det_db_thresh:0.6, erode_size:2}.
// Stored as a JSON string; parsed on load. Included in the model key so changing
// them triggers a re-init.
var paddleOCRParams = {};
var paddleOCRParamsSig = '{}';
var PADDLE_MODEL_URLS = {
    defaultv5: {
        det: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/onnx/PP-OCRv5/det/ch_PP-OCRv5_mobile_det.onnx',
        rec: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/onnx/PP-OCRv5/rec/ch_PP-OCRv5_rec_mobile_infer.onnx',
        dict: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/paddle/PP-OCRv5/rec/ch_PP-OCRv5_rec_mobile_infer/ppocrv5_dict.txt'
    },
    japanese: {
        det: PADDLE_DET_SMALL_URL,
        rec: ppocrv6_small_rec,
        dict: ppocrv6_small_dict
    },
    arabic: {
        det: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/onnx/PP-OCRv4/det/Multilingual_PP-OCRv3_det_infer.onnx',
        rec: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/master/onnx/PP-OCRv5/rec/arabic_PP-OCRv5_rec_mobile.onnx',
        dict: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/master/paddle/PP-OCRv5/rec/arabic_PP-OCRv5_rec_mobile/ppocrv5_arabic_dict.txt'
    },
    korean: {
        rec: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/onnx/PP-OCRv5/rec/korean_PP-OCRv5_rec_mobile_infer.onnx',
        dict: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/paddle/PP-OCRv5/rec/korean_PP-OCRv5_rec_mobile_infer/ppocrv5_korean_dict.txt'
    },
    latin: {
        rec: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/onnx/PP-OCRv5/rec/latin_PP-OCRv5_rec_mobile_infer.onnx',
        dict: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/paddle/PP-OCRv5/rec/latin_PP-OCRv5_rec_mobile_infer/ppocrv5_latin_dict.txt'
    },
    eslav: {
        rec: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/onnx/PP-OCRv5/rec/eslav_PP-OCRv5_rec_mobile_infer.onnx',
        dict: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/paddle/PP-OCRv5/rec/eslav_PP-OCRv5_rec_mobile_infer/ppocrv5_eslav_dict.txt'
    },
    th:{
        rec: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/onnx/PP-OCRv5/rec/th_PP-OCRv5_rec_mobile_infer.onnx',
        dict: 'https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/v3.4.0/paddle/PP-OCRv5/rec/th_PP-OCRv5_rec_mobile_infer/ppocrv5_th_dict.txt'
    }
};

var PADDLE_LANG_TO_MODEL = {
    ja: 'japanese',
    ar: 'arabic',
    ko: 'korean',
    ru: 'eslav',
    th: 'th',
    fr: 'latin', it: 'latin', es: 'latin', pt: 'latin',
    id: 'latin', vi: 'latin', de: 'latin', nl: 'latin',
    tr: 'latin', pl: 'latin', sv: 'latin', da: 'latin',
    no: 'latin', fi: 'latin', hu: 'latin', cs: 'latin',
    ro: 'latin', bg: 'latin', el: 'latin', ms: 'latin'
};

// Short fingerprint of a string, used to fold the extra OCR params into the
// model key so changing them triggers a PaddleOCR re-init.
function hashString(str) {
    var hash = 0;
    for (var i = 0; i < str.length; i++) {
        hash = ((hash << 5) - hash) + str.charCodeAt(i);
        hash |= 0;
    }
    return (hash >>> 0).toString(36);
}

function getPaddleModelInfo(sourceLang) {
    var langKey = PADDLE_LANG_TO_MODEL[sourceLang] || 'default';
    var defaultDetUrl;
    if (paddleDetModel === 'small') {
        defaultDetUrl = PADDLE_DET_SMALL_URL;
    } else {
        defaultDetUrl = PADDLE_DET_TINY_URL;
    }
    var defaultRecUrl, defaultDicUrl;
    if (paddleRecModel === 'small') {
        defaultRecUrl = ppocrv6_small_rec;
        defaultDicUrl = ppocrv6_small_dict;
    } else {
        // Tiny rec.onnx is downloaded remotely; the dictionary stays bundled.
        defaultRecUrl = PADDLE_REC_TINY_URL;
        defaultDicUrl = chrome.runtime.getURL('paddleocr/tiny/ppocrv6_tiny_dict.txt');
    }
    // Include the det/rec models, execution provider and extra params in the key
    // so switching any of them (tiny/small, wasm/webgpu, or the extra OCR params)
    // re-initializes the pipeline.
    var modelKey = langKey + '_det_' + paddleDetModel + '_rec_' + paddleRecModel + '_ep_' + paddleExecutionProvider + '_p' + hashString(paddleOCRParamsSig);
    var modelInfo = PADDLE_MODEL_URLS[langKey];
    if (modelInfo) {
        return {
            modelKey: modelKey,
            // A language-specific det (e.g. Japanese keeps the bundled small,
            // Arabic has its own) is only kept with the tiny default; selecting
            // "small" uses the chosen det for every language.
            detUrl: paddleDetModel === 'small' ? defaultDetUrl : (modelInfo.det || defaultDetUrl),
            recUrl: modelInfo.rec,
            dicUrl: modelInfo.dict
        };
    }
    return {
        modelKey: modelKey,
        detUrl: defaultDetUrl,
        recUrl: defaultRecUrl,
        dicUrl: defaultDicUrl
    };
}

function loadGzippedLibrary(src) {
    return fetch(src)
        .then(function(response) {
            return response.body.pipeThrough(new DecompressionStream('gzip'));
        })
        .then(function(decompressedStream) {
            return new Response(decompressedStream).text();
        })
        .then(function(code) {
            return new Promise(function(resolve, reject) {
                var script = document.createElement('script');
                script.setAttribute('type', 'text/javascript');
                script.textContent = code;
                document.body.appendChild(script);
                console.log(src + ' loaded (gzip inline)');
                resolve(true);
            });
        });
}

function loadLibrary(src, type, id) {
    return new Promise(function(resolve, reject) {
        var scriptEle = document.createElement("script");
        scriptEle.setAttribute("type", type);
        scriptEle.setAttribute("src", src);
        if (id) scriptEle.id = id;
        document.body.appendChild(scriptEle);
        scriptEle.addEventListener("load", function() {
            console.log(src + " loaded");
            resolve(true);
        });
        scriptEle.addEventListener("error", function(ev) {
            console.log("Error on loading " + src, ev);
            reject(ev);
        });
    });
}

// Firefox keeps a gzipped copy of the (large) OpenCV bundle, whose network
// messages Firefox limits more tightly than Chrome does. The browser-detection
// branch below keeps the Chrome and Firefox repos' getImage.js identical.
var isFirefox = /Firefox\//i.test(navigator.userAgent);

// Resolve the stored "Inference Engine" option ('webgpu' | 'webgpu-force' |
// 'wasm') into the value page-ocr.js consumes. Firefox's WebGPU is unreliable,
// so the regular 'webgpu' option is downgraded to WASM there; 'webgpu-force'
// is left intact so users can always try WebGPU on any browser.
function effectiveExecutionProvider() {
    if (paddleExecutionProvider === 'webgpu' && isFirefox) return 'wasm';
    return paddleExecutionProvider;
}

// The OCR side runs in a sandboxed extension page (paddleocr/sandbox.html)
// embedded in a hidden iframe, so the host page's CSP — which on sites like
// MangaDex forbids WebAssembly and eval — no longer applies to it. Both the
// sandbox iframe and the page-injected fallback post to the page window, so one
// listener serves either transport.
var paddleSandboxFrame = null;
var paddleBridgeInstalled = false;

// OpenCV is ~10MB to load and parse, so this is generous. Falling back is always
// safe: worst case the stack lands in the main world, as it did before.
var PADDLE_SANDBOX_TIMEOUT = 20000;

function postToPaddle(message) {
    if (paddleSandboxFrame && paddleSandboxFrame.contentWindow) {
        paddleSandboxFrame.contentWindow.postMessage(message, '*');
    } else {
        window.postMessage(message, '*');
    }
}

// Messages from the sandbox iframe are dispatched on the page window as well, so
// accept its window alongside our own.
function isPaddleSource(source) {
    return source === window || (!!paddleSandboxFrame && source === paddleSandboxFrame.contentWindow);
}

// Reply to whoever asked: the sandbox iframe when the stack runs there, our own
// window when it was injected into the page.
function replyToPaddleSource(event, message) {
    var target = event.source;
    if (target && target.postMessage) {
        target.postMessage(message, '*');
    } else {
        window.postMessage(message, '*');
    }
}

// Loads the OCR stack in a sandboxed extension page, and resolves once that page
// reports its scripts have run. Rejects when the frame can't be created or
// loaded — for instance if the page's frame-src forbids it — so the caller can
// fall back to injecting into the page.
function injectPaddleSandbox() {
    return new Promise(function(resolve, reject) {
        var frame = document.createElement('iframe');
        frame.style.display = 'none';
        frame.setAttribute('aria-hidden', 'true');
        // The manifest's sandbox.pages entry is what gives this page its own
        // origin and the relaxed CSP; the element needs no sandbox attribute.
        frame.src = chrome.runtime.getURL('paddleocr/sandbox.html');

        var timer = setTimeout(function() {
            cleanup();
            reject(new Error('sandbox page timed out'));
        }, PADDLE_SANDBOX_TIMEOUT);

        function cleanup() {
            clearTimeout(timer);
            window.removeEventListener('message', onMessage);
            if (frame.parentNode) frame.parentNode.removeChild(frame);
        }

        function onMessage(event) {
            if (!frame.contentWindow || event.source !== frame.contentWindow) return;
            var data = event.data;
            if (!data || data.source !== 'imagetrans-extension') return;
            if (data.type === 'SANDBOX_READY') {
                clearTimeout(timer);
                window.removeEventListener('message', onMessage);
                paddleSandboxFrame = frame;
                console.log('[ImageTrans] PaddleOCR running in a sandboxed page', data.deps || '');
                resolve();
            } else if (data.type === 'SANDBOX_ERROR') {
                cleanup();
                reject(new Error(data.error || 'sandbox page failed to load'));
            }
        }

        window.addEventListener('message', onMessage);
        (document.body || document.documentElement).appendChild(frame);
    });
}

function paddleMessageListener(event) {
    if (!isPaddleSource(event.source)) return;
    var data = event.data;
    if (!data || data.source !== 'imagetrans-extension') return;

    if (data.type === 'PADDLE_INIT_RESULT') {
        if (data.success) {
            paddleInitDone = true;
            paddleCurrentModelKey = data.modelKey || 'default';
            if (paddleInitResolver) {
                paddleInitResolver.resolve(true);
                paddleInitResolver = null;
            }
        } else {
            if (paddleInitResolver) {
                paddleInitResolver.reject(new Error('PaddleOCR init failed: ' + data.error));
                paddleInitResolver = null;
            }
        }
    } else if (data.type === 'PADDLE_OCR_RESULT') {
        var pending = paddlePendingRequests[data.requestId];
        if (pending) {
            delete paddlePendingRequests[data.requestId];
            if (data.success) {
                if (pending.scale && pending.scale !== 1) {
                    data.boxes.forEach(function(box) {
                        box.geometry.X = Math.round(box.geometry.X / pending.scale);
                        box.geometry.Y = Math.round(box.geometry.Y / pending.scale);
                        box.geometry.width = Math.round(box.geometry.width / pending.scale);
                        box.geometry.height = Math.round(box.geometry.height / pending.scale);
                    });
                }
                console.log('OCR result for request ' + data.requestId, data.boxes);
                pending.resolve(data.boxes);
            } else {
                pending.reject(new Error(data.error));
            }
        }
    } else if (data.type === 'FETCH_MODEL') {
        // Forward model fetch request to background service worker
        // The SW handles caching (IndexedDB) and downloading
        chrome.runtime.sendMessage({action: 'fetchModel', url: data.url, urls: data.urls || [data.url]}).then(function(response) {
            replyToPaddleSource(event, {
                source: 'imagetrans-extension',
                type: 'FETCH_MODEL_RESULT',
                requestId: data.requestId,
                base64: response.ok ? response.base64 : null,
                error: response.error || null
            });
        }).catch(function(err) {
            replyToPaddleSource(event, {
                source: 'imagetrans-extension',
                type: 'FETCH_MODEL_RESULT',
                requestId: data.requestId,
                base64: null,
                error: err.message
            });
        });
    }
}

// Fallback for pages that can't host the sandbox iframe, and for the Firefox
// build: inject the stack into the page's main world, where the page's CSP
// applies.
function injectPaddleLibrariesIntoPage() {
    return Promise.all([
        isFirefox
            ? loadGzippedLibrary(chrome.runtime.getURL('paddleocr/opencv.js.gz'))
            : loadLibrary(chrome.runtime.getURL('paddleocr/opencv.js'), 'text/javascript'),
        loadLibrary(chrome.runtime.getURL('paddleocr/ort.min.js'), 'text/javascript')
    ]).then(function() {
        return loadLibrary(chrome.runtime.getURL('paddleocr/esearch-ocr/dist/esearch-ocr.umd.js'), 'text/javascript');
    }).then(function() {
        return loadLibrary(chrome.runtime.getURL('paddleocr/panelmerger.js'), 'text/javascript');
    }).then(function() {
        return loadLibrary(chrome.runtime.getURL('paddleocr/doclayout.js'), 'text/javascript');
    }).then(function() {
        return loadLibrary(chrome.runtime.getURL('paddleocr/page-ocr.js'), 'text/javascript');
    });
}

function injectPaddleLibraries() {
    if (paddleInjected) return Promise.resolve();
    paddleInjected = true;

    // Installed once and kept for the lifetime of the document, so a retry after
    // a failure doesn't add a second listener.
    if (!paddleBridgeInstalled) {
        paddleBridgeInstalled = true;
        window.addEventListener('message', paddleMessageListener);
    }

    return injectPaddleSandbox().catch(function(err) {
        console.warn('[ImageTrans] PaddleOCR sandbox unavailable (' + err.message + '); injecting into the page instead.');
        return injectPaddleLibrariesIntoPage();
    }).catch(function(err) {
        paddleInjected = false;
        throw err;
    });
}

function ensurePaddleModel(sourceLang) {
    var modelInfo = getPaddleModelInfo(sourceLang);
    console.log('[ImageTrans] PaddleOCR model:', modelInfo.modelKey, '| det:', modelInfo.detUrl, '| rec:', modelInfo.recUrl);
    if (paddleCurrentModelKey === modelInfo.modelKey && paddleInitDone) {
        return Promise.resolve();
    }
    // Read the dictionary here rather than letting the OCR side fetch it, since
    // a sandboxed page's unique origin may not be allowed to read extension
    // URLs. A null dicText just makes it fetch the URL itself, as before.
    return fetch(modelInfo.dicUrl).then(function(res) {
        return res.text();
    }).catch(function() {
        return null;
    }).then(function(dicText) {
        // Layout analysis options for the OCR side. layoutAnalysis on with
        // the heuristic method needs no model: panels are estimated from the
        // lines. With PP-DocLayoutV3 the model becomes available (listed
        // first, so the background worker falls back to the mirror / bundled
        // copy when one can't be fetched). Off: none of the URLs is offered
        // and nothing is downloaded.
        var layoutEnabled = layoutAnalysis === true;
        var useLayoutModel = layoutEnabled && layoutAnalysisMethod === 'ppdoclayout';
        var layoutModelUrls = useLayoutModel
            ? LAYOUT_MODEL_URLS.concat([LAYOUT_FALLBACK_MODEL_URL])
            : null;
        return new Promise(function(resolve, reject) {
            paddleInitResolver = {resolve: resolve, reject: reject};
            postToPaddle({
                source: 'imagetrans-extension',
                type: 'PADDLE_INIT',
                detPath: modelInfo.detUrl,
                recPath: modelInfo.recUrl,
                dicPath: modelInfo.dicUrl,
                dicText: dicText,
                modelKey: modelInfo.modelKey,
                wasmPath: chrome.runtime.getURL('paddleocr/'),
                executionProvider: effectiveExecutionProvider(),
                extraParams: paddleOCRParams,
                layoutOptions: layoutEnabled ? {
                    enabled: true,
                    method: layoutAnalysisMethod,
                    modelUrl: layoutModelUrls ? LAYOUT_MODEL_URLS[0] : null,
                    modelUrls: layoutModelUrls || [],
                    ortUrls: layoutModelUrls ? layoutOrtUrls() : []
                } : { enabled: false },
                requestId: 'init_' + modelInfo.modelKey
            });
        });
    });
}

// ONNX Runtime builds the layout worker (and a page-injected stack that has
// not loaded ORT yet) can import the layout model with. The bundled build
// matches the wasm files shipped in paddleocr/; the CDN builds are the
// fallbacks for the sandbox where the extension files can't be imported.
function layoutOrtUrls() {
    return [
        chrome.runtime.getURL('paddleocr/ort.min.js'),
        'https://registry.npmmirror.com/onnxruntime-web/1.25.1/files/dist/ort.min.js',
        'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.25.1/dist/ort.min.js'
    ];
}

function doPaddleOCRRequest(dataURL, sourceLang, scale) {
    return new Promise(function(resolve, reject) {
        var requestId = 'ocr_' + Date.now() + '_' + Math.random();
        paddlePendingRequests[requestId] = { resolve: resolve, reject: reject, scale: scale };
        var useYOLO = useYOLODetection || (useYOLOForJapanese && (sourceLang || 'auto') === 'ja');
        var msg = {
            source: 'imagetrans-extension',
            type: useYOLO ? 'PADDLE_OCR_YOLO' : 'PADDLE_OCR',
            imageDataURL: dataURL,
            sourceLang: sourceLang || 'auto',
            requestId: requestId,
            xSpacing: xSpacing,
            ySpacing: ySpacing,
            executionProvider: effectiveExecutionProvider()
        };
        if (useYOLO) {
            msg.yoloModelUrl = chrome.runtime.getURL('paddleocr/model.onnx');
        }
        postToPaddle(msg);
    });
}

function paddleOCR(imageDataURL, sourceLang) {
    return injectPaddleLibraries().then(function() {
        return ensurePaddleModel(sourceLang);
    }).then(function() {
        // Load original image to check dimensions before downscaling
        return new Promise(function(resolve, reject) {
            var img = new Image();
            img.onload = function() {
                resolve({ img: img, w: img.naturalWidth, h: img.naturalHeight });
            };
            img.onerror = function() { reject(new Error('Failed to load image for OCR')); };
            img.src = imageDataURL;
        });
    }).then(function(info) {
        var img = info.img;
        var w = info.w;
        var h = info.h;

        if (h / w <= 4) {
            // Normal case: downscale the whole image and OCR
            return downscaleDataURL(imageDataURL, 1500).then(function(result) {
                return doPaddleOCRRequest(result.dataURL, sourceLang, result.scale);
            });
        }

        // Tall image: crop into parts first, then downscale and OCR each part
        var partHeight = w * 4;
        var numParts = Math.ceil(h / partHeight);
        var promises = [];
        for (var i = 0; i < numParts; i++) {
            (function(partIndex) {
                var sy = partIndex * partHeight;
                var sh = Math.min(partHeight, h - sy);
                var c = document.createElement('canvas');
                c.width = w;
                c.height = sh;
                var ctx = c.getContext('2d');
                ctx.drawImage(img, 0, sy, w, sh, 0, 0, w, sh);
                var partDataURL = c.toDataURL('image/jpeg', 0.9);
                promises.push(
                    downscaleDataURL(partDataURL, 1500).then(function(result) {
                        return doPaddleOCRRequest(result.dataURL, sourceLang, result.scale).then(function(boxes) {
                            for (var j = 0; j < boxes.length; j++) {
                                boxes[j].geometry.Y += sy;
                            }
                            return boxes;
                        });
                    })
                );
            })(i);
        }
        return Promise.all(promises).then(function(results) {
            var allBoxes = [];
            for (var p = 0; p < results.length; p++) {
                allBoxes = allBoxes.concat(results[p]);
            }
            return allBoxes;
        });
    });
}

function downscaleDataURL(dataURL, maxDimension) {
    return new Promise(function(resolve) {
        var img = new Image();
        img.onload = function() {
            var w = img.naturalWidth;
            var h = img.naturalHeight;
            if (w <= maxDimension && h <= maxDimension) {
                resolve({ dataURL: dataURL, scale: 1 });
                return;
            }
            var ratio = Math.min(maxDimension / w, maxDimension / h);
            var canvas = document.createElement('canvas');
            canvas.width = Math.round(w * ratio);
            canvas.height = Math.round(h * ratio);
            var ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            resolve({ dataURL: canvas.toDataURL('image/jpeg', 0.9), scale: ratio });
        };
        img.onerror = function() { resolve({ dataURL: dataURL, scale: 1 }); };
        img.src = dataURL;
    });
}

var pinyinMessageListenerAdded = false;

function loadPinyinPro() {
    if (pinyinProLoaded) return Promise.resolve();

    if (!pinyinMessageListenerAdded) {
        pinyinMessageListenerAdded = true;
        window.addEventListener('message', function(event) {
            if (event.source !== window) return;
            var data = event.data;
            if (!data || data.source !== 'imagetrans-extension') return;
            if (data.type === 'PINYIN_ANNOTATE_RESULT') {
                var pending = pinyinPendingRequests[data.requestId];
                if (pending) {
                    delete pinyinPendingRequests[data.requestId];
                    pending.resolve(data.html);
                }
            }
        });
    }

    return loadLibrary(chrome.runtime.getURL('pinyin.js'), 'text/javascript').then(function() {
        return loadLibrary(chrome.runtime.getURL('pinyin-bridge.js'), 'text/javascript');
    }).then(function() {
        pinyinProLoaded = true;
    });
}

function annotatePinyinAsync(text) {
    if (!addPinyinToSource) return Promise.resolve(text);
    if (!/[一-鿿]/.test(text)) return Promise.resolve(text);
    return loadPinyinPro().then(function() {
        return new Promise(function(resolve) {
            var requestId = 'pinyin_' + Date.now() + '_' + Math.random();
            var timeout = setTimeout(function() {
                delete pinyinPendingRequests[requestId];
                resolve(text);
            }, 5000);
            pinyinPendingRequests[requestId] = {
                resolve: function(html) {
                    clearTimeout(timeout);
                    resolve(html);
                }
            };
            window.postMessage({
                source: 'imagetrans-extension',
                type: 'PINYIN_ANNOTATE',
                requestId: requestId,
                text: text
            }, '*');
        });
    });
}

var furiganaMessageListenerAdded = false;

function loadFurigana() {
    if (furiganaLoaded) return Promise.resolve();

    if (!furiganaMessageListenerAdded) {
        furiganaMessageListenerAdded = true;
        window.addEventListener('message', function(event) {
            if (event.source !== window) return;
            var data = event.data;
            if (!data || data.source !== 'imagetrans-extension') return;
            if (data.type === 'FURIGANA_ANNOTATE_RESULT') {
                var pending = furiganaPendingRequests[data.requestId];
                if (pending) {
                    delete furiganaPendingRequests[data.requestId];
                    pending.resolve(data.html);
                }
            }
        });
    }

    console.log('loadFurigana: loading kuroshiro libraries...');
    return loadLibrary(chrome.runtime.getURL('kuromoji/kuroshiro.min.js'), 'text/javascript').then(function() {
        return loadLibrary(chrome.runtime.getURL('kuromoji/kuroshiro-analyzer-kuromoji.min.js'), 'text/javascript');
    }).then(function() {
        return loadLibrary(chrome.runtime.getURL('furigana-bridge.js'), 'text/javascript');
    }).then(function() {
        furiganaLoaded = true;
        window.postMessage({
            source: 'imagetrans-extension',
            type: 'FURIGANA_INIT',
            dictPath: chrome.runtime.getURL('kuromoji/dict/')
        }, '*');
        console.log('loadFurigana: ready');
    });
}

function annotateFuriganaAsync(text) {
    if (!addFuriganaToSource) { console.log('furigana: addFuriganaToSource=' + addFuriganaToSource); return Promise.resolve(text); }
    if (!/[一-龯ぁ-ゖァ-ヺ]/.test(text)) { console.log('furigana: regex not matched'); return Promise.resolve(text); }
    console.log('furigana: loading for text: ' + text.substring(0, 30));
    return loadFurigana().then(function() {
        return new Promise(function(resolve) {
            var requestId = 'furigana_' + Date.now() + '_' + Math.random();
            var timeout = setTimeout(function() {
                delete furiganaPendingRequests[requestId];
                resolve(text);
            }, 10000);
            furiganaPendingRequests[requestId] = {
                resolve: function(html) {
                    clearTimeout(timeout);
                    resolve(html);
                }
            };
            window.postMessage({
                source: 'imagetrans-extension',
                type: 'FURIGANA_ANNOTATE',
                requestId: requestId,
                text: text
            }, '*');
        });
    }).catch(function(e) {
        console.warn('loadFurigana failed:', e);
        return text;
    });
}

function yieldToBrowser() {
    return new Promise(function(resolve) {
        setTimeout(resolve, 0);
    });
}

function alterLanguage(e){
    if (!e){
        return
    }
    console.log("alter");
    var src=e.src;
    var targetSrc="";
    var originalSrc="";
    if (e.hasAttribute("original-src")==true){
        originalSrc=e.getAttribute("original-src");
    }
    if (e.hasAttribute("target-src")==true){
        targetSrc=e.getAttribute("target-src");
    }
    if (src==targetSrc){
        e.src=originalSrc;
    }else if (src==originalSrc){
        e.src=targetSrc;
    }
}

//src1: original src, src2: dataURL
function replaceImgSrc(src1,src2,checkData,img,boxes,originalDataURL){
    if (!img) {
        img = getImageBySrc(src1,checkData)
    }
    if (img) {
        img.src=src2;
        img.setAttribute("original-src",src1)
        img.setAttribute("target-src",src2);
        translatedSrcs[src1] = true;
        // Store boxes for click-to-inspect feature
        if (boxes && boxes.length > 0) {
            translatedBoxesMap[src1] = {
                boxes: boxes,
                img: img
            };
            attachImageClickHandler(img);
        }
        return "success"
    }
    return "fail"
}

// Find a text box at the given natural-image coordinates
function findBoxAtPosition(boxes, x, y) {
    for (var i = 0; i < boxes.length; i++) {
        var box = boxes[i];
        var geo = box.geometry || {};
        var bx = geo.X || geo.x || 0;
        var by = geo.Y || geo.y || 0;
        var bw = geo.width || geo.Width || 0;
        var bh = geo.height || geo.Height || 0;
        if (x >= bx && x <= bx + bw && y >= by && y <= by + bh) {
            return box;
        }
    }
    return null;
}

// Attach click handler to a translated image for text region inspection
// Only marks the image; actual click handling is done via document-level capture listener
function attachImageClickHandler(img) {
    if (img.hasAttribute('data-imagetrans-click')) return;
    img.setAttribute('data-imagetrans-click', '1');
}

// Document-level capture-phase click listener — fires before any child/overlay elements
// so clicks on translated images are intercepted even when covered by other elements
document.addEventListener('click', function(e) {
    // Don't intercept clicks when a dialog or overlay is already open
    if (resultDialogHost) return;
    if (document.getElementById('imagetrans-sc-overlay-wrap')) return;

    for (var src in translatedBoxesMap) {
        if (!Object.prototype.hasOwnProperty.call(translatedBoxesMap, src)) continue;
        var entry = translatedBoxesMap[src];
        var img = entry.img;
        // Validate img is still in the DOM
        if (!img || !img.isConnected || !document.contains(img)) {
            // Try to re-find the image by src
            img = getImageBySrc(src, true);
            if (img) {
                entry.img = img;
            } else {
                continue;
            }
        }

        var rect = img.getBoundingClientRect();
        if (e.clientX < rect.left || e.clientX > rect.right ||
            e.clientY < rect.top || e.clientY > rect.bottom) continue;
        if (img.naturalWidth === 0 || img.naturalHeight === 0) continue;

        var boxes = entry.boxes;
        if (!boxes || !boxes.length) continue;

        var scaleX = img.naturalWidth / rect.width;
        var scaleY = img.naturalHeight / rect.height;
        var naturalX = (e.clientX - rect.left) * scaleX;
        var naturalY = (e.clientY - rect.top) * scaleY;

        var matchedBox = findBoxAtPosition(boxes, naturalX, naturalY);
        if (matchedBox) {
            e.stopPropagation();
            e.preventDefault();
            ttsIsScreenCapture = false;
            showResultDialog('', [matchedBox], null, true);
            annotateInDialog([matchedBox]);
            return;
        }
    }
}, true); // true = capture phase

function getImageBySrc(src1,checkData) {
    var imgs = document.getElementsByTagName("img");
    for (i = 0; i <= imgs.length-1; i++){
        var imgsrc = imgs[i].src;
        if (checkData) {
            if (imgs[i].hasAttribute("original-src")==true){
                imgsrc=imgs[i].getAttribute("original-src");
                //console.log("original-src: "+imgsrc);
            }
        }
        if (imgsrc === src1){
            return imgs[i];
        }
    }
    return undefined;
}


function getAllImageSrc(){
    var imgs = document.getElementsByTagName("img");
    var srcArray=[];
    for (i = 0; i <= imgs.length-1; i++){
        srcArray.push(imgs[i].src)
    }
    return srcArray;
}

function getImageSrc(e){
    if (e==null){
        return "";
    }else
    {
        if (e.hasAttribute("original-src")==true){
            return e.getAttribute("original-src");
        }else{
            return e.src;
        }
        
    }
}

function getImage(x,y,checkInDisPlay){
    var e = document.elementFromPoint(x,y);
    if (e==null){
        return null;
    }
    if (isImg(e)==true){
        return e;
    }
    else{
        var elements = document.elementsFromPoint(x,y);
        return getImageInside(elements,checkInDisPlay);
    }
}

function getImageInside(elements,checkInDisPlay){
    //console.log(elements);
    for (i = 0; i <= elements.length-1; i++){
        var innerElement =elements[i];

        if     (isImg(innerElement)==true){
            if (checkInDisPlay==true){
                //console.log("check indisplay");
                //console.log(new Date().getTime());
                if (inDisplay(innerElement)==true){
                    //console.log("image is in display");
                    return innerElement;
                }
            }else{
                return innerElement;
            }
        } else {
            if (innerElement.getElementsByTagName("img").length>1){
                var newElement = getImageInside(innerElement.getElementsByTagName("img"),checkInDisPlay);
                if     (newElement !=null && typeof(newElement)!="undefined"){
                    if (checkInDisPlay==true){
                        //console.log("check indisplay in else");
                        //console.log(new Date().getTime());
                        if (inDisplay(newElement)==true){
                            //console.log("image is in display");
                            return newElement;
                        }
                    }else{
                        return newElement;    
                    }
                }
            }
        }
    }
    return null;
}

function isImg(e){
    if (e.tagName.toLowerCase()=="img"){
        return true;
    }
    else
    {
        return false;
    }
}

function inDisplay(img){
    var top = img.offsetTop;
    var bottom = img.offsetTop+img.offsetHeight;
    var upBound = document.documentElement.scrollTop;
    if ( upBound>top && upBound<bottom){
        return true;
    }
    else
    {
        return false;
    }
}

// === Auto-translate ===

function startAutoTranslate() {
    if (autoTranslating) return;
    autoTranslating = true;

    autoObserver = new IntersectionObserver(function(entries) {
        for (var i = 0; i < entries.length; i++) {
            var entry = entries[i];
            if (entry.isIntersecting) {
                var img = entry.target;
                // Skip images that have already been translated
                if (img.hasAttribute("target-src")) {
                    hideTranslatingOverlay(img);
                    continue;
                }
                var src = getImageSrc(img);
                if (src && !translatedSrcs[src] && !isInQueue(img)) {
                    // If an image is already queued/being processed elsewhere, don't re-add it.
                    processingQueue.push(img);
                    if (img.isConnected && isInViewport(img)) {
                        showTranslatingOverlay(img, "overlay_waiting");
                    }
                    processQueue();
                } else if (translatedSrcs[src]) {
                    // Already translated → ensure no stale overlay remains.
                    hideTranslatingOverlay(img);
                }
            }
        }
    }, {rootMargin: '150px'});

    var imgs = document.getElementsByTagName('img');
    for (var i = 0; i < imgs.length; i++) {
        observeImage(imgs[i]);
    }

    // If auto-scroll is enabled, scroll to the next image; the observer translates it.
    if (autoScroll) {
        scrollToNextUntranslatedImage();
    }

    autoMutationObserver = new MutationObserver(function(mutations) {
        for (var i = 0; i < mutations.length; i++) {
            var mutation = mutations[i];
            if (mutation.type === 'childList') {
                var addedNodes = mutation.addedNodes;
                for (var j = 0; j < addedNodes.length; j++) {
                    var node = addedNodes[j];
                    if (node.nodeType !== 1) continue;
                    if (node.tagName === 'IMG') {
                        observeImage(node);
                    }
                    if (node.getElementsByTagName) {
                        var childImgs = node.getElementsByTagName('img');
                        for (var k = 0; k < childImgs.length; k++) {
                            observeImage(childImgs[k]);
                        }
                    }
                }
            } else if (mutation.type === 'attributes' && mutation.target.tagName === 'IMG') {
                // Lazy-loaded image whose src just changed – re-observe to force re-evaluation
                var img = mutation.target;
                if (img.hasAttribute("target-src")) continue;
                if (autoObserver && img.isConnected) {
                    autoObserver.unobserve(img);
                    autoObserver.observe(img);
                }
            }
        }
    });
    autoMutationObserver.observe(document.body, {childList: true, subtree: true, attributes: true, attributeFilter: ['src']});
}

function observeImage(img) {
    // Skip already translated images
    if (img.hasAttribute("target-src")) return;
    // Skip images injected by the cache "read" feature — it drives its own flow.
    if (img.hasAttribute("data-imagetrans-reader")) return;
    // Only skip images that are loaded AND confirmed small (likely icons).
    // Unloaded images (naturalWidth/Height === 0) must be observed to catch lazy loads.
    if (img.naturalWidth > 0 && img.naturalHeight > 0 && img.naturalWidth < 100 && img.naturalHeight < 100) return;
    if (autoObserver) autoObserver.observe(img);
}

function isInQueue(img) {
    for (var i = 0; i < processingQueue.length; i++) {
        if (processingQueue[i] === img) return true;
    }
    return false;
}

function stopAutoTranslate() {
    autoTranslating = false;
    if (autoObserver) {
        autoObserver.disconnect();
        autoObserver = null;
    }
    if (autoMutationObserver) {
        autoMutationObserver.disconnect();
        autoMutationObserver = null;
    }
    processingQueue = [];
    isProcessing = false;
    currentAutoImage = null;
}

function processQueue() {
    if (isProcessing || !autoTranslating) return;
    if (processingQueue.length === 0) {
        // Queue empty: when auto-scroll is on, scroll to find more images; the
        // observer translates them. Otherwise there's nothing left to do.
        if (autoScroll) {
            scrollToNextUntranslatedImage();
        }
        return;
    }
    isProcessing = true;

    var img = processingQueue.shift();
    var src = getImageSrc(img);

    if (!src || translatedSrcs[src]) {
        // Skip this image but make sure no "waiting" overlay is left hanging.
        hideTranslatingOverlay(img);
        isProcessing = false;
        processQueue();
        return;
    }

    translatedSrcs[src] = true;
    currentAutoImage = img;
    autoTranslateImage(img, src).finally(function() {
        isProcessing = false;
        currentAutoImage = null;
        // Always continue processing the queue, regardless of autoScroll, so
        // images already queued are never left hanging. When autoScroll is on
        // and the queue is empty, processQueue() advances the scroll instead.
        processQueue();
    });
}

function isInViewport(img) {
    var rect = img.getBoundingClientRect();
    return (
        rect.top < window.innerHeight &&
        rect.bottom > 0 &&
        rect.left < window.innerWidth &&
        rect.right > 0
    );
}

function autoTranslateImage(img, src) {
    return new Promise(function(resolve) {
        // Only report whether the image is currently visible; this is passed to
        // ajax() as showOverlay. Images that scrolled out of the viewport while
        // queued are processed silently.
        var origAlert = window.alert;
        var origConfirm = window.confirm;
        var langpairAlertMsg = chrome.i18n.getMessage("alert_set_langpair");
        window.alert = function(msg) {
            if (msg === langpairAlertMsg) {
                window.alert = origAlert;
                window.confirm = origConfirm;
                stopAutoTranslate();
                delete translatedSrcs[src];
                origAlert(msg);
                resolve();
                return;
            }
            console.log('[AutoTranslate]', msg);
        };
        window.confirm = function(msg) { console.log('[AutoTranslate]', msg); return false; };

        var savedBodyClass = document.body.className;

        // Always show a "translating" overlay for the image being auto-translated,
        // regardless of its current on-screen rect. On sites like lezhin the image's
        // bounding rect can be unreliable (large/tall images), so deciding based on
        // isInViewport would skip the overlay even for visible images. The overlay's
        // position follows the image via getBoundingClientRect, so off-screen images
        // simply don't show it visibly (harmless).
        var inView = img.isConnected && isInViewport(img);
        if (img.isConnected && !img.hasAttribute("target-src")) {
            showTranslatingOverlay(img, "overlay_translating");
        }

        var done = function() {
            window.alert = origAlert;
            window.confirm = origConfirm;
            document.body.className = savedBodyClass;
            hideTranslatingOverlay(img);
            resolve();
        };

        try {
            var promise = ajax(src, img, true, inView);
            if (promise && promise.then) {
                promise.then(done).catch(function(e) {
                    console.error('[AutoTranslate] Error:', e);
                    delete translatedSrcs[src];
                    done();
                });
            } else {
                done();
            }
        } catch (e) {
            console.error('[AutoTranslate] Error:', e);
            delete translatedSrcs[src];
            done();
        }
    });
}

// AutoScroll: after the current image finishes translating, scroll to the
// next untranslated image (preferring images below the current viewport),
// render it into view, then queue it for translation. This drives the loop
// deterministically in document order and does not rely on the observer.
function scrollToNextUntranslatedImage() {
    if (!autoScroll) return Promise.resolve(null);
    var imgs = document.getElementsByTagName('img');

    // Candidate images not yet translated / not already queued / not in progress.
    var candidates = [];
    for (var i = 0; i < imgs.length; i++) {
        var img = imgs[i];
        if (img.hasAttribute("target-src")) continue;
        if (isInQueue(img) || img === currentAutoImage) continue;
        if (img.naturalWidth > 0 && img.naturalHeight > 0 && img.naturalWidth < 100 && img.naturalHeight < 100) continue;
        if (!img.src) continue;
        candidates.push(img);
    }
    if (candidates.length === 0) return Promise.resolve(null);

    // Collect images below the current viewport (reading order). NEVER pick
    // images above (above viewport): auto-scroll should march forward only, and
    // images already in view are handled by the observer.
    var below = [];
    var vh = window.innerHeight;
    for (var j = 0; j < candidates.length; j++) {
        var box = candidates[j].getBoundingClientRect();
        if (box.top >= vh - 100) {
            below.push(candidates[j]);
        }
    }

    var pick = below[0] || null;
    if (pick) {
        // Scroll to the next image below the viewport; the observer translates it
        // when it enters view.
        try { pick.scrollIntoView({behavior: 'smooth', block: 'start'}); }
        catch (e) { pick.scrollIntoView(true); }
        return Promise.resolve(pick);
    }

    // No untranslated <img> below the viewport. This can happen on pages that
    // lazy-load <img> elements (they are only created in the DOM when scrolled
    // close). Keep scrolling down by one viewport to trigger lazy-loading; the
    // MutationObserver picks up the newly added <img> elements. Stop once at the
    // very bottom of the page.
    var atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 50;
    if (!atBottom) {
        try { window.scrollBy({top: window.innerHeight, behavior: 'smooth'}); }
        catch (e) { window.scrollBy(0, window.innerHeight); }
        // Wait for lazy-loaded <img> elements to be created, then continue.
        setTimeout(function() { if (autoTranslating && autoScroll) processQueue(); }, 800);
    }
    return Promise.resolve(null);
}

function showTranslatingOverlay(img, i18nKey) {
    i18nKey = i18nKey || "overlay_translating";
    hideTranslatingOverlay(img);
    var overlay = document.createElement('div');
    overlay.className = 'imagetrans-overlay';
    var spinner = document.createElement('div');
    spinner.className = 'imagetrans-spinner';
    var textDiv = document.createElement('div');
    textDiv.textContent = chrome.i18n.getMessage(i18nKey);
    overlay.appendChild(spinner);
    overlay.appendChild(textDiv);
    updateOverlayPosition(overlay, img);
    document.body.appendChild(overlay);
    img._imagetransOverlay = overlay;

    function tick() {
        if (!img._imagetransOverlay) return;
        updateOverlayPosition(overlay, img);
        overlay._imagetransRafId = requestAnimationFrame(tick);
    }
    overlay._imagetransRafId = requestAnimationFrame(tick);
}

function updateTranslatingOverlayText(img, i18nKey) {
    var overlay = img._imagetransOverlay;
    if (!overlay) return;
    var textDiv = overlay.querySelector('div:last-child');
    if (textDiv) {
        textDiv.textContent = chrome.i18n.getMessage(i18nKey);
    }
}

function updateOverlayPosition(overlay, img) {
    var rect = img.getBoundingClientRect();
    overlay.style.left = rect.left + 'px';
    overlay.style.top = rect.top + 'px';
    overlay.style.width = rect.width + 'px';
    overlay.style.height = rect.height + 'px';
}

function hideTranslatingOverlay(img) {
    if (img._imagetransOverlay) {
        var overlay = img._imagetransOverlay;
        if (overlay._imagetransRafId) {
            cancelAnimationFrame(overlay._imagetransRafId);
        }
        overlay.remove();
        img._imagetransOverlay = null;
    }
}

// === Screen Capture OCR ===

var screenCaptureActive = false;
var screenCaptureOverlay = null;
var screenCaptureSelection = null;
var screenCaptureToolbar = null;
var screenCaptureStartX = 0;
var screenCaptureStartY = 0;
var screenCaptureRect = null;
var screenCaptureServerFailed = false;
var screenCaptureInstantOCR = false;

// Camera capture state
var cameraActive = false;
var cameraShouldRestore = false;
var cameraStream = null;
var cameraVideo = null;
var cameraOverlay = null;
var cameraViewfinder = null;
var cameraSelect = null;
var cameraCaptureBtn = null;
var cameraCloseBtn = null;
var cameraRect = null;
var cameraHandles = [];
var cameraDragging = false;
var cameraResizing = false;
var cameraResizeCorner = null;
var cameraDragOffsetX = 0;
var cameraDragOffsetY = 0;
var cameraResizeAnchorX = 0;
var cameraResizeAnchorY = 0;
var cameraProcessingOverlay = null;

function startScreenCapture() {
    if (screenCaptureActive) return;
    screenCaptureActive = true;

    screenCaptureOverlay = document.createElement('div');
    screenCaptureOverlay.id = 'imagetrans-sc-overlay';
    screenCaptureOverlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:2147483646;cursor:crosshair;background:rgba(0,0,0,0.15);';

    screenCaptureSelection = document.createElement('div');
    screenCaptureSelection.id = 'imagetrans-sc-selection';
    screenCaptureSelection.style.cssText = 'position:fixed;border:2px dashed #4A90D9;background:transparent;display:none;z-index:2147483647;pointer-events:none;box-sizing:border-box;';

    document.body.appendChild(screenCaptureSelection);
    document.body.appendChild(screenCaptureOverlay);

    screenCaptureOverlay.addEventListener('mousedown', onScreenCaptureMouseDown);
    window.addEventListener('mousemove', onScreenCaptureMouseMove);
    window.addEventListener('mouseup', onScreenCaptureMouseUp);
    window.addEventListener('keydown', onScreenCaptureKeyDown);

    screenCaptureOverlay.addEventListener('touchstart', onScreenCaptureTouchStart, { passive: false });
    window.addEventListener('touchmove', onScreenCaptureTouchMove, { passive: false });
    window.addEventListener('touchend', onScreenCaptureTouchEnd);
    window.addEventListener('touchcancel', onScreenCaptureTouchEnd);
}

function onScreenCaptureMouseDown(e) {
    screenCaptureStartX = e.clientX;
    screenCaptureStartY = e.clientY;
    screenCaptureSelection.style.display = 'block';
    screenCaptureSelection.style.left = screenCaptureStartX + 'px';
    screenCaptureSelection.style.top = screenCaptureStartY + 'px';
    screenCaptureSelection.style.width = '0px';
    screenCaptureSelection.style.height = '0px';
    e.preventDefault();
    e.stopPropagation();
}

function onScreenCaptureMouseMove(e) {
    if (screenCaptureSelection.style.display === 'none') return;
    var x = Math.min(screenCaptureStartX, e.clientX);
    var y = Math.min(screenCaptureStartY, e.clientY);
    var w = Math.abs(e.clientX - screenCaptureStartX);
    var h = Math.abs(e.clientY - screenCaptureStartY);
    screenCaptureSelection.style.left = x + 'px';
    screenCaptureSelection.style.top = y + 'px';
    screenCaptureSelection.style.width = w + 'px';
    screenCaptureSelection.style.height = h + 'px';
}

function onScreenCaptureMouseUp(e) {
    var endX = e.clientX;
    var endY = e.clientY;

    var rect = {
        left: Math.min(screenCaptureStartX, endX),
        top: Math.min(screenCaptureStartY, endY),
        width: Math.abs(endX - screenCaptureStartX),
        height: Math.abs(endY - screenCaptureStartY)
    };

    cleanupScreenCaptureOverlay();

    if (rect.width < 10 || rect.height < 10) {
        cleanupScreenCaptureAll();
        return;
    }

    screenCaptureRect = rect;
    if (screenCaptureInstantOCR) {
        showSelectionToolbar(rect);
        doScreenOCR();
    } else {
        showSelectionToolbar(rect);
    }
}

function onScreenCaptureKeyDown(e) {
    if (e.key === 'Escape') {
        cleanupScreenCaptureAll();
    }
}

function onScreenCaptureTouchStart(e) {
    if (e.touches.length !== 1) return;
    var touch = e.touches[0];
    screenCaptureStartX = touch.clientX;
    screenCaptureStartY = touch.clientY;
    screenCaptureSelection.style.display = 'block';
    screenCaptureSelection.style.left = screenCaptureStartX + 'px';
    screenCaptureSelection.style.top = screenCaptureStartY + 'px';
    screenCaptureSelection.style.width = '0px';
    screenCaptureSelection.style.height = '0px';
    e.preventDefault();
    e.stopPropagation();
}

function onScreenCaptureTouchMove(e) {
    if (e.touches.length !== 1) return;
    if (screenCaptureSelection.style.display === 'none') return;
    var touch = e.touches[0];
    var x = Math.min(screenCaptureStartX, touch.clientX);
    var y = Math.min(screenCaptureStartY, touch.clientY);
    var w = Math.abs(touch.clientX - screenCaptureStartX);
    var h = Math.abs(touch.clientY - screenCaptureStartY);
    screenCaptureSelection.style.left = x + 'px';
    screenCaptureSelection.style.top = y + 'px';
    screenCaptureSelection.style.width = w + 'px';
    screenCaptureSelection.style.height = h + 'px';
    e.preventDefault();
}

function onScreenCaptureTouchEnd(e) {
    var touch = e.changedTouches[0];
    if (!touch) {
        cleanupScreenCaptureAll();
        return;
    }
    var endX = touch.clientX;
    var endY = touch.clientY;

    var rect = {
        left: Math.min(screenCaptureStartX, endX),
        top: Math.min(screenCaptureStartY, endY),
        width: Math.abs(endX - screenCaptureStartX),
        height: Math.abs(endY - screenCaptureStartY)
    };

    cleanupScreenCaptureOverlay();

    if (rect.width < 10 || rect.height < 10) {
        cleanupScreenCaptureAll();
        return;
    }

    screenCaptureRect = rect;
    if (screenCaptureInstantOCR) {
        showSelectionToolbar(rect);
        doScreenOCR();
    } else {
        showSelectionToolbar(rect);
    }
}

function cleanupScreenCaptureOverlay() {
    if (screenCaptureOverlay) {
        screenCaptureOverlay.remove();
        screenCaptureOverlay = null;
    }
    window.removeEventListener('mousemove', onScreenCaptureMouseMove);
    window.removeEventListener('mouseup', onScreenCaptureMouseUp);
    window.removeEventListener('keydown', onScreenCaptureKeyDown);
    window.removeEventListener('touchmove', onScreenCaptureTouchMove);
    window.removeEventListener('touchend', onScreenCaptureTouchEnd);
    window.removeEventListener('touchcancel', onScreenCaptureTouchEnd);
}

function showSelectionToolbar(rect) {
    screenCaptureSelection.style.display = 'block';
    screenCaptureSelection.style.left = rect.left + 'px';
    screenCaptureSelection.style.top = rect.top + 'px';
    screenCaptureSelection.style.width = rect.width + 'px';
    screenCaptureSelection.style.height = rect.height + 'px';
    screenCaptureSelection.style.pointerEvents = 'auto';
    screenCaptureSelection.style.cursor = 'move';

    // Add resize handles
    addResizeHandles(rect);

    // Drag support
    screenCaptureSelection.addEventListener('mousedown', onSelectionDragStart);
    screenCaptureSelection.addEventListener('touchstart', onSelectionDragTouchStart, { passive: false });

    // Create toolbar
    screenCaptureToolbar = document.createElement('div');
    screenCaptureToolbar.id = 'imagetrans-sc-toolbar';
    placeToolbar(rect);

    var toolbarMobile = window.innerWidth < 600;
    var tBtnPad = toolbarMobile ? '10px 18px' : '6px 16px';
    var tBtnFont = toolbarMobile ? '15px' : '14px';

    var btnOCR = document.createElement('button');
    btnOCR.textContent = chrome.i18n.getMessage("sc_recognize");
    btnOCR.style.cssText = 'padding:' + tBtnPad + ';background:#4A90D9;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:' + tBtnFont + ';box-shadow:0 2px 8px rgba(0,0,0,0.2);white-space:nowrap;touch-action:manipulation;';
    btnOCR.addEventListener('mousedown', function(e) { e.stopPropagation(); });
    btnOCR.addEventListener('touchstart', function(e) { e.stopPropagation(); });
    btnOCR.addEventListener('click', function(e) {
        e.stopPropagation();
        doScreenOCR();
    });

    var btnClose = document.createElement('button');
    btnClose.textContent = chrome.i18n.getMessage("sc_close");
    btnClose.style.cssText = 'padding:' + tBtnPad + ';background:#fff;color:#333;border:1px solid #ccc;border-radius:4px;cursor:pointer;font-size:' + tBtnFont + ';box-shadow:0 2px 8px rgba(0,0,0,0.2);white-space:nowrap;touch-action:manipulation;';
    btnClose.addEventListener('mousedown', function(e) { e.stopPropagation(); });
    btnClose.addEventListener('touchstart', function(e) { e.stopPropagation(); });
    btnClose.addEventListener('click', function(e) {
        e.stopPropagation();
        var overlayWrap = document.getElementById('imagetrans-sc-overlay-wrap');
        if (overlayWrap) {
            overlayWrap.remove();
        } else {
            cleanupScreenCaptureAll();
        }
    });

    screenCaptureToolbar.appendChild(btnOCR);
    screenCaptureToolbar.appendChild(btnClose);
    document.body.appendChild(screenCaptureToolbar);
}

// === Selection drag & resize ===

var screenCaptureDragging = false;
var screenCaptureResizing = false;
var screenCaptureResizeCorner = null; // 'nw', 'ne', 'sw', 'se'
var screenCaptureDragOffsetX = 0;
var screenCaptureDragOffsetY = 0;
var screenCaptureResizeAnchorX = 0;
var screenCaptureResizeAnchorY = 0;
var screenCaptureHandles = [];

function addResizeHandles(rect) {
    removeResizeHandles();
    var handleMobile = window.innerWidth < 600;
    var handleSize = handleMobile ? 16 : 8;
    var handleOffset = handleSize / 2;
    var corners = [
        { id: 'nw', left: rect.left - handleOffset, top: rect.top - handleOffset, cursor: 'nwse-resize' },
        { id: 'ne', left: rect.left + rect.width - handleOffset, top: rect.top - handleOffset, cursor: 'nesw-resize' },
        { id: 'sw', left: rect.left - handleOffset, top: rect.top + rect.height - handleOffset, cursor: 'nesw-resize' },
        { id: 'se', left: rect.left + rect.width - handleOffset, top: rect.top + rect.height - handleOffset, cursor: 'nwse-resize' }
    ];
    for (var i = 0; i < corners.length; i++) {
        var h = document.createElement('div');
        h.className = 'imagetrans-sc-handle';
        h.setAttribute('data-corner', corners[i].id);
        h.style.cssText = 'position:fixed;z-index:2147483648;width:' + handleSize + 'px;height:' + handleSize + 'px;background:#4A90D9;border:1px solid #fff;cursor:' + corners[i].cursor + ';left:' + corners[i].left + 'px;top:' + corners[i].top + 'px;';
        h.addEventListener('mousedown', function(e) {
            e.stopPropagation();
            e.preventDefault();
            onSelectionResizeStart(e);
        });
        h.addEventListener('touchstart', function(e) {
            e.stopPropagation();
            e.preventDefault();
            onSelectionResizeTouchStart(e);
        }, { passive: false });
        document.body.appendChild(h);
        screenCaptureHandles.push(h);
    }
}

function removeResizeHandles() {
    for (var i = 0; i < screenCaptureHandles.length; i++) {
        screenCaptureHandles[i].remove();
    }
    screenCaptureHandles = [];
}

function updateHandlePositions(rect) {
    var handleMobile = window.innerWidth < 600;
    var handleOffset = handleMobile ? 8 : 4;
    var corners = [
        { id: 'nw', left: rect.left - handleOffset, top: rect.top - handleOffset },
        { id: 'ne', left: rect.left + rect.width - handleOffset, top: rect.top - handleOffset },
        { id: 'sw', left: rect.left - handleOffset, top: rect.top + rect.height - handleOffset },
        { id: 'se', left: rect.left + rect.width - handleOffset, top: rect.top + rect.height - handleOffset }
    ];
    for (var i = 0; i < screenCaptureHandles.length; i++) {
        var handle = screenCaptureHandles[i];
        for (var j = 0; j < corners.length; j++) {
            if (handle.getAttribute('data-corner') === corners[j].id) {
                handle.style.left = corners[j].left + 'px';
                handle.style.top = corners[j].top + 'px';
                break;
            }
        }
    }
}

function placeToolbar(rect) {
    var toolbarTop = rect.top + rect.height + 8;
    if (toolbarTop + 42 > window.innerHeight) {
        toolbarTop = rect.top - 42;
    }
    // Keep toolbar within horizontal viewport
    var toolbarLeft = rect.left;
    if (toolbarLeft < 4) toolbarLeft = 4;
    screenCaptureToolbar.style.cssText = 'position:fixed;z-index:2147483647;left:' + toolbarLeft + 'px;top:' + toolbarTop + 'px;display:flex;gap:8px;';
    // Ensure toolbar doesn't overflow right edge on mobile
    if (window.innerWidth < 600 && toolbarLeft + 200 > window.innerWidth) {
        screenCaptureToolbar.style.left = Math.max(4, window.innerWidth - 210) + 'px';
    }
}

function applyRect(rect) {
    screenCaptureRect = rect;
    screenCaptureSelection.style.left = rect.left + 'px';
    screenCaptureSelection.style.top = rect.top + 'px';
    screenCaptureSelection.style.width = rect.width + 'px';
    screenCaptureSelection.style.height = rect.height + 'px';
    updateHandlePositions(rect);
    placeToolbar(rect);
}

function onSelectionDragStart(e) {
    if (screenCaptureResizing) return;
    screenCaptureDragging = true;
    screenCaptureDragOffsetX = e.clientX - screenCaptureRect.left;
    screenCaptureDragOffsetY = e.clientY - screenCaptureRect.top;
    window.addEventListener('mousemove', onSelectionDragMove);
    window.addEventListener('mouseup', onSelectionDragEnd);
    e.preventDefault();
}

function onSelectionDragMove(e) {
    if (!screenCaptureDragging) return;
    var newLeft = e.clientX - screenCaptureDragOffsetX;
    var newTop = e.clientY - screenCaptureDragOffsetY;
    applyRect({
        left: newLeft,
        top: newTop,
        width: screenCaptureRect.width,
        height: screenCaptureRect.height
    });
}

function onSelectionDragEnd(e) {
    screenCaptureDragging = false;
    window.removeEventListener('mousemove', onSelectionDragMove);
    window.removeEventListener('mouseup', onSelectionDragEnd);
}

function onSelectionResizeStart(e) {
    screenCaptureResizing = true;
    screenCaptureResizeCorner = e.target.getAttribute('data-corner');
    // Anchor is the opposite corner
    switch (screenCaptureResizeCorner) {
        case 'nw':
            screenCaptureResizeAnchorX = screenCaptureRect.left + screenCaptureRect.width;
            screenCaptureResizeAnchorY = screenCaptureRect.top + screenCaptureRect.height;
            break;
        case 'ne':
            screenCaptureResizeAnchorX = screenCaptureRect.left;
            screenCaptureResizeAnchorY = screenCaptureRect.top + screenCaptureRect.height;
            break;
        case 'sw':
            screenCaptureResizeAnchorX = screenCaptureRect.left + screenCaptureRect.width;
            screenCaptureResizeAnchorY = screenCaptureRect.top;
            break;
        case 'se':
            screenCaptureResizeAnchorX = screenCaptureRect.left;
            screenCaptureResizeAnchorY = screenCaptureRect.top;
            break;
    }
    window.addEventListener('mousemove', onSelectionResizeMove);
    window.addEventListener('mouseup', onSelectionResizeEnd);
}

function onSelectionResizeMove(e) {
    if (!screenCaptureResizing) return;
    var newLeft = Math.min(screenCaptureResizeAnchorX, e.clientX);
    var newTop = Math.min(screenCaptureResizeAnchorY, e.clientY);
    var newWidth = Math.abs(e.clientX - screenCaptureResizeAnchorX);
    var newHeight = Math.abs(e.clientY - screenCaptureResizeAnchorY);
    applyRect({ left: newLeft, top: newTop, width: newWidth, height: newHeight });
}

function onSelectionResizeEnd(e) {
    screenCaptureResizing = false;
    screenCaptureResizeCorner = null;
    window.removeEventListener('mousemove', onSelectionResizeMove);
    window.removeEventListener('mouseup', onSelectionResizeEnd);
    window.removeEventListener('touchmove', onSelectionResizeTouchMove);
    window.removeEventListener('touchend', onSelectionResizeTouchEnd);
    window.removeEventListener('touchcancel', onSelectionResizeTouchEnd);
}

// === Touch event handlers for drag & resize ===

function onSelectionDragTouchStart(e) {
    if (screenCaptureResizing) return;
    if (e.touches.length !== 1) return;
    var touch = e.touches[0];
    screenCaptureDragging = true;
    screenCaptureDragOffsetX = touch.clientX - screenCaptureRect.left;
    screenCaptureDragOffsetY = touch.clientY - screenCaptureRect.top;
    window.addEventListener('touchmove', onSelectionDragTouchMove, { passive: false });
    window.addEventListener('touchend', onSelectionDragTouchEnd);
    window.addEventListener('touchcancel', onSelectionDragTouchEnd);
    e.preventDefault();
    e.stopPropagation();
}

function onSelectionDragTouchMove(e) {
    if (!screenCaptureDragging) return;
    if (e.touches.length !== 1) return;
    var touch = e.touches[0];
    var newLeft = touch.clientX - screenCaptureDragOffsetX;
    var newTop = touch.clientY - screenCaptureDragOffsetY;
    applyRect({
        left: newLeft,
        top: newTop,
        width: screenCaptureRect.width,
        height: screenCaptureRect.height
    });
    e.preventDefault();
}

function onSelectionDragTouchEnd(e) {
    screenCaptureDragging = false;
    window.removeEventListener('touchmove', onSelectionDragTouchMove);
    window.removeEventListener('touchend', onSelectionDragTouchEnd);
    window.removeEventListener('touchcancel', onSelectionDragTouchEnd);
}

function onSelectionResizeTouchStart(e) {
    if (e.touches.length !== 1) return;
    screenCaptureResizing = true;
    screenCaptureResizeCorner = e.currentTarget.getAttribute('data-corner');
    // Anchor is the opposite corner
    switch (screenCaptureResizeCorner) {
        case 'nw':
            screenCaptureResizeAnchorX = screenCaptureRect.left + screenCaptureRect.width;
            screenCaptureResizeAnchorY = screenCaptureRect.top + screenCaptureRect.height;
            break;
        case 'ne':
            screenCaptureResizeAnchorX = screenCaptureRect.left;
            screenCaptureResizeAnchorY = screenCaptureRect.top + screenCaptureRect.height;
            break;
        case 'sw':
            screenCaptureResizeAnchorX = screenCaptureRect.left + screenCaptureRect.width;
            screenCaptureResizeAnchorY = screenCaptureRect.top;
            break;
        case 'se':
            screenCaptureResizeAnchorX = screenCaptureRect.left;
            screenCaptureResizeAnchorY = screenCaptureRect.top;
            break;
    }
    window.addEventListener('touchmove', onSelectionResizeTouchMove, { passive: false });
    window.addEventListener('touchend', onSelectionResizeTouchEnd);
    window.addEventListener('touchcancel', onSelectionResizeTouchEnd);
}

function onSelectionResizeTouchMove(e) {
    if (!screenCaptureResizing) return;
    if (e.touches.length !== 1) return;
    var touch = e.touches[0];
    var newLeft = Math.min(screenCaptureResizeAnchorX, touch.clientX);
    var newTop = Math.min(screenCaptureResizeAnchorY, touch.clientY);
    var newWidth = Math.abs(touch.clientX - screenCaptureResizeAnchorX);
    var newHeight = Math.abs(touch.clientY - screenCaptureResizeAnchorY);
    applyRect({ left: newLeft, top: newTop, width: newWidth, height: newHeight });
    e.preventDefault();
}

function onSelectionResizeTouchEnd(e) {
    screenCaptureResizing = false;
    screenCaptureResizeCorner = null;
    window.removeEventListener('touchmove', onSelectionResizeTouchMove);
    window.removeEventListener('touchend', onSelectionResizeTouchEnd);
    window.removeEventListener('touchcancel', onSelectionResizeTouchEnd);
}

function cleanupScreenCaptureAll() {
    screenCaptureActive = false;
    screenCaptureDragging = false;
    screenCaptureResizing = false;
    if (screenCaptureOverlay) {
        screenCaptureOverlay.remove();
        screenCaptureOverlay = null;
    }
    window.removeEventListener('mousemove', onScreenCaptureMouseMove);
    window.removeEventListener('mouseup', onScreenCaptureMouseUp);
    window.removeEventListener('keydown', onScreenCaptureKeyDown);
    window.removeEventListener('mousemove', onSelectionDragMove);
    window.removeEventListener('mouseup', onSelectionDragEnd);
    window.removeEventListener('mousemove', onSelectionResizeMove);
    window.removeEventListener('mouseup', onSelectionResizeEnd);
    window.removeEventListener('touchmove', onScreenCaptureTouchMove);
    window.removeEventListener('touchend', onScreenCaptureTouchEnd);
    window.removeEventListener('touchcancel', onScreenCaptureTouchEnd);
    window.removeEventListener('touchmove', onSelectionDragTouchMove);
    window.removeEventListener('touchend', onSelectionDragTouchEnd);
    window.removeEventListener('touchcancel', onSelectionDragTouchEnd);
    window.removeEventListener('touchmove', onSelectionResizeTouchMove);
    window.removeEventListener('touchend', onSelectionResizeTouchEnd);
    window.removeEventListener('touchcancel', onSelectionResizeTouchEnd);
    if (screenCaptureSelection) {
        screenCaptureSelection.remove();
        screenCaptureSelection = null;
    }
    if (screenCaptureToolbar) {
        screenCaptureToolbar.remove();
        screenCaptureToolbar = null;
    }
    removeResizeHandles();
    closeResultDialog();
    screenCaptureRect = null;
}

// ==================== Camera Capture ====================

function startCameraCapture() {
    if (cameraActive) return;
    cameraActive = true;

    // Create full-screen black overlay (bottom layer)
    cameraOverlay = document.createElement('div');
    cameraOverlay.id = 'imagetrans-camera-overlay';
    cameraOverlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:2147483643;background:#000;';
    document.body.appendChild(cameraOverlay);

    // Video element (above overlay, fills the screen)
    cameraVideo = document.createElement('video');
    cameraVideo.id = 'imagetrans-camera-video';
    cameraVideo.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:2147483644;object-fit:cover;';
    cameraVideo.setAttribute('playsinline', '');
    cameraVideo.setAttribute('autoplay', '');
    cameraVideo.setAttribute('muted', '');
    document.body.appendChild(cameraVideo);

    // Create viewfinder (above video, initially hidden)
    cameraViewfinder = document.createElement('div');
    cameraViewfinder.id = 'imagetrans-camera-viewfinder';
    cameraViewfinder.style.cssText = 'position:fixed;z-index:2147483645;border:2px dashed #fff;background:transparent;box-shadow:0 0 0 9999px rgba(0,0,0,0.5);pointer-events:auto;cursor:move;display:none;box-sizing:border-box;';
    cameraViewfinder.addEventListener('mousedown', onCameraViewfinderDragStart);
    cameraViewfinder.addEventListener('touchstart', onCameraViewfinderDragTouchStart, { passive: false });
    document.body.appendChild(cameraViewfinder);

    // Close button (top-right, topmost layer)
    cameraCloseBtn = document.createElement('button');
    cameraCloseBtn.textContent = '✕';
    cameraCloseBtn.style.cssText = 'position:fixed;top:12px;right:12px;z-index:2147483646;background:rgba(0,0,0,0.35);color:#fff;border:1px solid rgba(255,255,255,0.35);border-radius:50%;width:40px;height:40px;font-size:20px;cursor:pointer;display:flex;align-items:center;justify-content:center;line-height:1;touch-action:manipulation;';
    cameraCloseBtn.addEventListener('click', function(e) {
        e.stopPropagation();
        cleanupCameraAll();
    });
    document.body.appendChild(cameraCloseBtn);

    // Camera selector (top-left, topmost layer)
    cameraSelect = document.createElement('select');
    cameraSelect.style.cssText = 'position:fixed;top:12px;left:12px;z-index:2147483646;background:rgba(0,0,0,0.35);color:#fff;border:1px solid rgba(255,255,255,0.35);border-radius:4px;padding:6px 8px;font-size:14px;max-width:200px;cursor:pointer;';
    cameraSelect.addEventListener('change', function() {
        switchCamera(cameraSelect.value);
    });
    document.body.appendChild(cameraSelect);

    // Capture button (bottom center, topmost layer)
    cameraCaptureBtn = document.createElement('button');
    cameraCaptureBtn.textContent = chrome.i18n.getMessage('camera_capture_btn');
    cameraCaptureBtn.style.cssText = 'position:fixed;bottom:30px;left:50%;transform:translateX(-50%);z-index:2147483646;width:64px;height:64px;border-radius:50%;background:#fff;border:4px solid #ccc;cursor:pointer;display:flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;color:#333;box-shadow:0 2px 12px rgba(0,0,0,0.3);touch-action:manipulation;';
    cameraCaptureBtn.addEventListener('click', function(e) {
        e.stopPropagation();
        doCameraCapture();
    });
    document.body.appendChild(cameraCaptureBtn);

    // ESC key handler
    window.addEventListener('keydown', onCameraKeyDown);

    // Ask for camera permission first, then enumerate and start
    askForCameraPermission().then(function() {
        return enumerateCameras();
    }).then(function() {
        return startCameraStream(null);
    }).catch(function(err) {
        console.error('Camera capture failed:', err);
        alert(chrome.i18n.getMessage('camera_no_camera'));
        cleanupCameraAll();
    });
}

function enumerateCameras() {
    return navigator.mediaDevices.enumerateDevices().then(function(devices) {
        var videoDevices = devices.filter(function(d) { return d.kind === 'videoinput'; });
        // Clear existing options except the first placeholder
        while (cameraSelect.options.length > 0) {
            cameraSelect.remove(0);
        }
        if (videoDevices.length === 0) {
            var opt = document.createElement('option');
            opt.value = '';
            opt.textContent = chrome.i18n.getMessage('camera_no_camera');
            cameraSelect.appendChild(opt);
            cameraSelect.style.display = 'none';
        } else if (videoDevices.length === 1) {
            var opt = document.createElement('option');
            opt.value = videoDevices[0].deviceId;
            opt.textContent = videoDevices[0].label || 'Camera 1';
            cameraSelect.appendChild(opt);
            cameraSelect.style.display = ''; // visible but single option
        } else {
            for (var i = 0; i < videoDevices.length; i++) {
                var opt = document.createElement('option');
                opt.value = videoDevices[i].deviceId;
                opt.textContent = videoDevices[i].label || ('Camera ' + (i + 1));
                cameraSelect.appendChild(opt);
            }
            cameraSelect.style.display = '';
        }
    });
}

async function askForCameraPermission() {
    var stream;
    try {
        var constraints = { video: true, audio: false };
        stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (error) {
        console.log(error);
    }
    closeStream(stream);
}

function closeStream(stream) {
    try {
        if (stream) {
            stream.getTracks().forEach(function(track) { track.stop(); });
        }
    } catch (e) {
        console.error(e.message);
    }
}

function startCameraStream(deviceId) {
    if (cameraStream) {
        cameraStream.getTracks().forEach(function(t) { t.stop(); });
        cameraStream = null;
    }
    var constraints = {
        video: {
            width: { ideal: 1920 },
            height: { ideal: 1080 },
            facingMode: 'environment'
        },
        audio: false
    };
    if (deviceId) {
        constraints.video.deviceId = { exact: deviceId };
    }
    return navigator.mediaDevices.getUserMedia(constraints).then(function(stream) {
        cameraStream = stream;
        cameraVideo.srcObject = stream;
        return cameraVideo.play();
    }).then(function() {
        // Initialize viewfinder at center, ~60% of viewport
        var vw = window.innerWidth;
        var vh = window.innerHeight;
        var vfWidth = Math.round(vw * 0.6);
        var vfHeight = Math.round(vh * 0.6);
        var vfLeft = Math.round((vw - vfWidth) / 2);
        var vfTop = Math.round((vh - vfHeight) / 2);
        cameraRect = { left: vfLeft, top: vfTop, width: vfWidth, height: vfHeight };
        applyCameraRect(cameraRect);
        cameraViewfinder.style.display = 'block';
        addCameraResizeHandles();
    });
}

function switchCamera(deviceId) {
    startCameraStream(deviceId).catch(function(err) {
        console.error('Failed to switch camera:', err);
    });
}

// ----- Viewfinder drag & resize -----

function applyCameraRect(rect) {
    cameraRect = rect;
    cameraViewfinder.style.left = rect.left + 'px';
    cameraViewfinder.style.top = rect.top + 'px';
    cameraViewfinder.style.width = rect.width + 'px';
    cameraViewfinder.style.height = rect.height + 'px';
    updateCameraHandlePositions();
}

function addCameraResizeHandles() {
    removeCameraResizeHandles();
    var handleMobile = window.innerWidth < 600;
    var handleSize = handleMobile ? 16 : 8;
    var handleOffset = handleSize / 2;
    var r = cameraRect;
    var corners = [
        { id: 'nw', left: r.left - handleOffset, top: r.top - handleOffset, cursor: 'nwse-resize' },
        { id: 'ne', left: r.left + r.width - handleOffset, top: r.top - handleOffset, cursor: 'nesw-resize' },
        { id: 'sw', left: r.left - handleOffset, top: r.top + r.height - handleOffset, cursor: 'nesw-resize' },
        { id: 'se', left: r.left + r.width - handleOffset, top: r.top + r.height - handleOffset, cursor: 'nwse-resize' }
    ];
    for (var i = 0; i < corners.length; i++) {
        var h = document.createElement('div');
        h.className = 'imagetrans-camera-handle';
        h.setAttribute('data-corner', corners[i].id);
        h.style.cssText = 'position:fixed;z-index:2147483646;width:' + handleSize + 'px;height:' + handleSize + 'px;background:#fff;border:1px solid #333;border-radius:2px;cursor:' + corners[i].cursor + ';left:' + corners[i].left + 'px;top:' + corners[i].top + 'px;';
        h.addEventListener('mousedown', function(e) {
            e.stopPropagation();
            e.preventDefault();
            onCameraViewfinderResizeStart(e);
        });
        h.addEventListener('touchstart', function(e) {
            e.stopPropagation();
            e.preventDefault();
            onCameraViewfinderResizeTouchStart(e);
        }, { passive: false });
        document.body.appendChild(h);
        cameraHandles.push(h);
    }
}

function removeCameraResizeHandles() {
    for (var i = 0; i < cameraHandles.length; i++) {
        cameraHandles[i].remove();
    }
    cameraHandles = [];
}

function updateCameraHandlePositions() {
    var handleMobile = window.innerWidth < 600;
    var handleOffset = handleMobile ? 8 : 4;
    var r = cameraRect;
    if (!r) return;
    var corners = [
        { id: 'nw', left: r.left - handleOffset, top: r.top - handleOffset },
        { id: 'ne', left: r.left + r.width - handleOffset, top: r.top - handleOffset },
        { id: 'sw', left: r.left - handleOffset, top: r.top + r.height - handleOffset },
        { id: 'se', left: r.left + r.width - handleOffset, top: r.top + r.height - handleOffset }
    ];
    for (var i = 0; i < cameraHandles.length; i++) {
        var handle = cameraHandles[i];
        for (var j = 0; j < corners.length; j++) {
            if (handle.getAttribute('data-corner') === corners[j].id) {
                handle.style.left = corners[j].left + 'px';
                handle.style.top = corners[j].top + 'px';
                break;
            }
        }
    }
}

// -- Drag (mouse) --

function onCameraViewfinderDragStart(e) {
    if (cameraResizing) return;
    cameraDragging = true;
    cameraDragOffsetX = e.clientX - cameraRect.left;
    cameraDragOffsetY = e.clientY - cameraRect.top;
    window.addEventListener('mousemove', onCameraViewfinderDragMove);
    window.addEventListener('mouseup', onCameraViewfinderDragEnd);
    e.preventDefault();
}

function onCameraViewfinderDragMove(e) {
    if (!cameraDragging) return;
    var newLeft = Math.max(0, Math.min(window.innerWidth - cameraRect.width, e.clientX - cameraDragOffsetX));
    var newTop = Math.max(0, Math.min(window.innerHeight - cameraRect.height, e.clientY - cameraDragOffsetY));
    applyCameraRect({
        left: newLeft,
        top: newTop,
        width: cameraRect.width,
        height: cameraRect.height
    });
}

function onCameraViewfinderDragEnd(e) {
    cameraDragging = false;
    window.removeEventListener('mousemove', onCameraViewfinderDragMove);
    window.removeEventListener('mouseup', onCameraViewfinderDragEnd);
}

// -- Resize (mouse) --

function onCameraViewfinderResizeStart(e) {
    cameraResizing = true;
    cameraResizeCorner = e.target.getAttribute('data-corner');
    switch (cameraResizeCorner) {
        case 'nw':
            cameraResizeAnchorX = cameraRect.left + cameraRect.width;
            cameraResizeAnchorY = cameraRect.top + cameraRect.height;
            break;
        case 'ne':
            cameraResizeAnchorX = cameraRect.left;
            cameraResizeAnchorY = cameraRect.top + cameraRect.height;
            break;
        case 'sw':
            cameraResizeAnchorX = cameraRect.left + cameraRect.width;
            cameraResizeAnchorY = cameraRect.top;
            break;
        case 'se':
            cameraResizeAnchorX = cameraRect.left;
            cameraResizeAnchorY = cameraRect.top;
            break;
    }
    window.addEventListener('mousemove', onCameraViewfinderResizeMove);
    window.addEventListener('mouseup', onCameraViewfinderResizeEnd);
}

function onCameraViewfinderResizeMove(e) {
    if (!cameraResizing) return;
    var newLeft = Math.min(cameraResizeAnchorX, e.clientX);
    var newTop = Math.min(cameraResizeAnchorY, e.clientY);
    var newWidth = Math.abs(e.clientX - cameraResizeAnchorX);
    var newHeight = Math.abs(e.clientY - cameraResizeAnchorY);
    // Clamp to viewport
    newLeft = Math.max(0, newLeft);
    newTop = Math.max(0, newTop);
    if (newLeft + newWidth > window.innerWidth) newWidth = window.innerWidth - newLeft;
    if (newTop + newHeight > window.innerHeight) newHeight = window.innerHeight - newTop;
    if (newWidth < 20) { newWidth = 20; newLeft = cameraResizeAnchorX > e.clientX ? cameraResizeAnchorX - 20 : cameraResizeAnchorX; }
    if (newHeight < 20) { newHeight = 20; newTop = cameraResizeAnchorY > e.clientY ? cameraResizeAnchorY - 20 : cameraResizeAnchorY; }
    applyCameraRect({ left: newLeft, top: newTop, width: newWidth, height: newHeight });
}

function onCameraViewfinderResizeEnd(e) {
    cameraResizing = false;
    cameraResizeCorner = null;
    window.removeEventListener('mousemove', onCameraViewfinderResizeMove);
    window.removeEventListener('mouseup', onCameraViewfinderResizeEnd);
    window.removeEventListener('touchmove', onCameraViewfinderResizeTouchMove);
    window.removeEventListener('touchend', onCameraViewfinderResizeTouchEnd);
    window.removeEventListener('touchcancel', onCameraViewfinderResizeTouchEnd);
}

// -- Drag (touch) --

function onCameraViewfinderDragTouchStart(e) {
    if (cameraResizing) return;
    if (e.touches.length !== 1) return;
    var touch = e.touches[0];
    cameraDragging = true;
    cameraDragOffsetX = touch.clientX - cameraRect.left;
    cameraDragOffsetY = touch.clientY - cameraRect.top;
    window.addEventListener('touchmove', onCameraViewfinderDragTouchMove, { passive: false });
    window.addEventListener('touchend', onCameraViewfinderDragTouchEnd);
    window.addEventListener('touchcancel', onCameraViewfinderDragTouchEnd);
    e.preventDefault();
    e.stopPropagation();
}

function onCameraViewfinderDragTouchMove(e) {
    if (!cameraDragging) return;
    if (e.touches.length !== 1) return;
    var touch = e.touches[0];
    var newLeft = Math.max(0, Math.min(window.innerWidth - cameraRect.width, touch.clientX - cameraDragOffsetX));
    var newTop = Math.max(0, Math.min(window.innerHeight - cameraRect.height, touch.clientY - cameraDragOffsetY));
    applyCameraRect({
        left: newLeft,
        top: newTop,
        width: cameraRect.width,
        height: cameraRect.height
    });
    e.preventDefault();
}

function onCameraViewfinderDragTouchEnd(e) {
    cameraDragging = false;
    window.removeEventListener('touchmove', onCameraViewfinderDragTouchMove);
    window.removeEventListener('touchend', onCameraViewfinderDragTouchEnd);
    window.removeEventListener('touchcancel', onCameraViewfinderDragTouchEnd);
}

// -- Resize (touch) --

function onCameraViewfinderResizeTouchStart(e) {
    if (e.touches.length !== 1) return;
    cameraResizing = true;
    cameraResizeCorner = e.currentTarget.getAttribute('data-corner');
    switch (cameraResizeCorner) {
        case 'nw':
            cameraResizeAnchorX = cameraRect.left + cameraRect.width;
            cameraResizeAnchorY = cameraRect.top + cameraRect.height;
            break;
        case 'ne':
            cameraResizeAnchorX = cameraRect.left;
            cameraResizeAnchorY = cameraRect.top + cameraRect.height;
            break;
        case 'sw':
            cameraResizeAnchorX = cameraRect.left + cameraRect.width;
            cameraResizeAnchorY = cameraRect.top;
            break;
        case 'se':
            cameraResizeAnchorX = cameraRect.left;
            cameraResizeAnchorY = cameraRect.top;
            break;
    }
    window.addEventListener('touchmove', onCameraViewfinderResizeTouchMove, { passive: false });
    window.addEventListener('touchend', onCameraViewfinderResizeTouchEnd);
    window.addEventListener('touchcancel', onCameraViewfinderResizeTouchEnd);
}

function onCameraViewfinderResizeTouchMove(e) {
    if (!cameraResizing) return;
    if (e.touches.length !== 1) return;
    var touch = e.touches[0];
    var newLeft = Math.min(cameraResizeAnchorX, touch.clientX);
    var newTop = Math.min(cameraResizeAnchorY, touch.clientY);
    var newWidth = Math.abs(touch.clientX - cameraResizeAnchorX);
    var newHeight = Math.abs(touch.clientY - cameraResizeAnchorY);
    newLeft = Math.max(0, newLeft);
    newTop = Math.max(0, newTop);
    if (newLeft + newWidth > window.innerWidth) newWidth = window.innerWidth - newLeft;
    if (newTop + newHeight > window.innerHeight) newHeight = window.innerHeight - newTop;
    if (newWidth < 20) { newWidth = 20; newLeft = cameraResizeAnchorX > touch.clientX ? cameraResizeAnchorX - 20 : cameraResizeAnchorX; }
    if (newHeight < 20) { newHeight = 20; newTop = cameraResizeAnchorY > touch.clientY ? cameraResizeAnchorY - 20 : cameraResizeAnchorY; }
    applyCameraRect({ left: newLeft, top: newTop, width: newWidth, height: newHeight });
    e.preventDefault();
}

function onCameraViewfinderResizeTouchEnd(e) {
    cameraResizing = false;
    cameraResizeCorner = null;
    window.removeEventListener('touchmove', onCameraViewfinderResizeTouchMove);
    window.removeEventListener('touchend', onCameraViewfinderResizeTouchEnd);
    window.removeEventListener('touchcancel', onCameraViewfinderResizeTouchEnd);
}

// -- Keyboard --

function onCameraKeyDown(e) {
    if (e.key === 'Escape') {
        cleanupCameraAll();
    }
}

// -- Capture --

function doCameraCapture() {
    if (!cameraVideo || !cameraRect) return;

    var videoWidth = cameraVideo.videoWidth;
    var videoHeight = cameraVideo.videoHeight;
    if (!videoWidth || !videoHeight) return;

    // Calculate scale between displayed video and actual video resolution
    var displayWidth = window.innerWidth;
    var displayHeight = window.innerHeight;

    // The video is object-fit:cover, so we need to compute the rendered area
    var videoAspect = videoWidth / videoHeight;
    var displayAspect = displayWidth / displayHeight;
    var renderWidth, renderHeight, offsetX, offsetY;

    if (videoAspect > displayAspect) {
        // Video is wider → sides are cropped; height fills screen
        renderHeight = displayHeight;
        renderWidth = renderHeight * videoAspect;
        offsetX = (renderWidth - displayWidth) / 2;
        offsetY = 0;
    } else {
        // Video is taller → top/bottom are cropped; width fills screen
        renderWidth = displayWidth;
        renderHeight = renderWidth / videoAspect;
        offsetX = 0;
        offsetY = (renderHeight - displayHeight) / 2;
    }

    var scaleX = videoWidth / renderWidth;
    var scaleY = videoHeight / renderHeight;

    var sx = (cameraRect.left + offsetX) * scaleX;
    var sy = (cameraRect.top + offsetY) * scaleY;
    var sw = cameraRect.width * scaleX;
    var sh = cameraRect.height * scaleY;

    // Clamp to video bounds
    sx = Math.max(0, Math.min(videoWidth - 1, sx));
    sy = Math.max(0, Math.min(videoHeight - 1, sy));
    sw = Math.max(1, Math.min(videoWidth - sx, sw));
    sh = Math.max(1, Math.min(videoHeight - sy, sh));

    var canvas = document.createElement('canvas');
    canvas.width = sw;
    canvas.height = sh;
    var ctx = canvas.getContext('2d');
    ctx.drawImage(cameraVideo, sx, sy, sw, sh, 0, 0, sw, sh);
    var dataURL = canvas.toDataURL('image/jpeg', 0.9);

    // Show processing overlay first, then close the camera
    showCameraProcessing();
    cleanupCameraAll(true); // skip hiding processing overlay
    cameraShouldRestore = true;

    // Run the existing OCR pipeline
    processScreenOCR(dataURL);
}

// -- Processing overlay --

function showCameraProcessing() {
    if (cameraProcessingOverlay) return;
    cameraProcessingOverlay = document.createElement('div');
    cameraProcessingOverlay.id = 'imagetrans-camera-processing';
    cameraProcessingOverlay.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:2147483647;background:rgba(0,0,0,0.5);display:flex;flex-direction:column;align-items:center;justify-content:center;';
    var spinner = document.createElement('div');
    spinner.style.cssText = 'width:40px;height:40px;border:4px solid rgba(255,255,255,0.3);border-top:4px solid #fff;border-radius:50%;animation:imagetrans-spin 0.8s linear infinite;';
    var style = document.createElement('style');
    style.textContent = '@keyframes imagetrans-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }';
    cameraProcessingOverlay.appendChild(style);
    cameraProcessingOverlay.appendChild(spinner);
    var text = document.createElement('div');
    text.textContent = chrome.i18n.getMessage('sc_processing');
    text.style.cssText = 'color:#fff;font-size:16px;margin-top:16px;font-family:sans-serif;';
    cameraProcessingOverlay.appendChild(text);
    document.body.appendChild(cameraProcessingOverlay);
}

function hideCameraProcessing() {
    if (cameraProcessingOverlay) {
        cameraProcessingOverlay.remove();
        cameraProcessingOverlay = null;
    }
}

// -- Cleanup --

function cleanupCameraAll(skipProcessingOverlay) {
    cameraActive = false;
    cameraShouldRestore = false;
    cameraDragging = false;
    if (!skipProcessingOverlay) {
        hideCameraProcessing();
    }
    cameraResizing = false;
    cameraResizeCorner = null;

    if (cameraStream) {
        cameraStream.getTracks().forEach(function(t) { t.stop(); });
        cameraStream = null;
    }

    if (cameraVideo) {
        cameraVideo.pause();
        cameraVideo.srcObject = null;
        cameraVideo.remove();
        cameraVideo = null;
    }

    if (cameraOverlay) {
        cameraOverlay.remove();
        cameraOverlay = null;
    }

    if (cameraViewfinder) {
        cameraViewfinder.remove();
        cameraViewfinder = null;
    }

    if (cameraSelect) {
        cameraSelect.remove();
        cameraSelect = null;
    }

    if (cameraCaptureBtn) {
        cameraCaptureBtn.remove();
        cameraCaptureBtn = null;
    }

    if (cameraCloseBtn) {
        cameraCloseBtn.remove();
        cameraCloseBtn = null;
    }

    removeCameraResizeHandles();

    window.removeEventListener('keydown', onCameraKeyDown);
    window.removeEventListener('mousemove', onCameraViewfinderDragMove);
    window.removeEventListener('mouseup', onCameraViewfinderDragEnd);
    window.removeEventListener('mousemove', onCameraViewfinderResizeMove);
    window.removeEventListener('mouseup', onCameraViewfinderResizeEnd);
    window.removeEventListener('touchmove', onCameraViewfinderDragTouchMove);
    window.removeEventListener('touchend', onCameraViewfinderDragTouchEnd);
    window.removeEventListener('touchcancel', onCameraViewfinderDragTouchEnd);
    window.removeEventListener('touchmove', onCameraViewfinderResizeTouchMove);
    window.removeEventListener('touchend', onCameraViewfinderResizeTouchEnd);
    window.removeEventListener('touchcancel', onCameraViewfinderResizeTouchEnd);

    cameraRect = null;
}

// Fallback screen capture for Android/Kiwi Browser where chrome.tabs.captureVisibleTab
// is not supported. Two strategies, tried in order:
//   1. If the selected region overlaps an <img> element, fetch the image data
//      directly (reusing the existing captureImageViaFetch CORS-bypass pipeline),
//      then crop to the selection. This handles the common manga/comics use case.
//   2. Otherwise, use SVG foreignObject to render the visible viewport into a
//      canvas. This works for text-heavy pages but has limitations with
//      cross-origin resources and external stylesheets.
function tryCaptureViewportFallback(rect) {
    // Overall timeout (15s) to avoid hanging on mobile
    var timeoutMs = 15000;
    var fallbackPromise;

    // Strategy 1: Try to capture from an <img> element in the selected region
    var centerX = rect.left + rect.width / 2;
    var centerY = rect.top + rect.height / 2;

    var imgElement = findImgInRect(rect, centerX, centerY);

    if (imgElement) {
        fallbackPromise = captureFromImageElement(imgElement, rect);
    } else {
        // Strategy 2: No <img> found — use SVG foreignObject for text content
        fallbackPromise = captureViaSVGForeignObject(rect);
    }

    // Wrap with a timeout so we never hang
    return new Promise(function(resolve, reject) {
        var timer = setTimeout(function() {
            reject(new Error('Viewport capture timed out after ' + (timeoutMs / 1000) + 's'));
        }, timeoutMs);

        fallbackPromise.then(function(dataURL) {
            clearTimeout(timer);
            resolve(dataURL);
        }).catch(function(err) {
            clearTimeout(timer);
            reject(err);
        });
    });
}

// Walk up from the point to find an <img> element
function findImgInRect(rect, cx, cy) {
    // Check elements at the center point first
    var elements = document.elementsFromPoint(cx, cy);
    if (elements) {
        for (var i = 0; i < elements.length; i++) {
            if (elements[i].tagName && elements[i].tagName.toLowerCase() === 'img') {
                var imgRect = elements[i].getBoundingClientRect();
                if (rectsOverlap(rect, imgRect)) {
                    return elements[i];
                }
            }
        }
    }

    // Fallback: scan all images in the document for overlap
    var imgs = document.getElementsByTagName('img');
    var bestImg = null;
    var bestArea = 0;
    for (var j = 0; j < imgs.length; j++) {
        var r = imgs[j].getBoundingClientRect();
        if (rectsOverlap(rect, r)) {
            var overlapArea = overlapAmount(rect, r);
            if (overlapArea > bestArea) {
                bestArea = overlapArea;
                bestImg = imgs[j];
            }
        }
    }
    return bestImg;
}

function rectsOverlap(a, b) {
    return !(a.left >= b.right || a.right <= b.left || a.top >= b.bottom || a.bottom <= b.top);
}

function overlapAmount(a, b) {
    var xOverlap = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
    var yOverlap = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
    return xOverlap * yOverlap;
}

// Capture from an <img> element using the existing CORS-enabled pipeline
function captureFromImageElement(imgElement, rect) {
    return new Promise(function(resolve, reject) {
        var imgRect = imgElement.getBoundingClientRect();

        // Get the image data via the existing pipeline (handles CORS and WebP compression)
        getDataURLFromImg(imgElement).then(function(dataURL) {
            // Now crop the selected region from the image
            var img = new Image();
            img.onload = function() {
                // The image natural size vs displayed size
                var scaleX = img.naturalWidth / imgRect.width;
                var scaleY = img.naturalHeight / imgRect.height;

                // Selection offset relative to the image element
                var offsetX = rect.left - imgRect.left;
                var offsetY = rect.top - imgRect.top;

                var sx = Math.round(offsetX * scaleX);
                var sy = Math.round(offsetY * scaleY);
                var sw = Math.round(rect.width * scaleX);
                var sh = Math.round(rect.height * scaleY);

                // Clamp to image bounds
                sx = Math.max(0, sx);
                sy = Math.max(0, sy);
                sw = Math.min(img.naturalWidth - sx, sw);
                sh = Math.min(img.naturalHeight - sy, sh);

                if (sw <= 0 || sh <= 0) {
                    reject(new Error('Selection is outside the image bounds'));
                    return;
                }

                var c = document.createElement('canvas');
                c.width = sw;
                c.height = sh;
                var ctx = c.getContext('2d');
                ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
                resolve(c.toDataURL('image/jpeg', 0.9));
            };
            img.onerror = function() {
                reject(new Error('Failed to decode image data for cropping'));
            };
            img.src = dataURL;
        }).catch(function(err) {
            // Image fetch failed (CORS, network, etc.) — try SVG as last resort
            console.warn('Image element capture failed:', err.message);
            captureViaSVGForeignObject(rect).then(resolve).catch(reject);
        });
    });
}

// SVG foreignObject approach for text-heavy pages without images
function captureViaSVGForeignObject(rect) {
    return new Promise(function(resolve, reject) {
        try {
            // Collect accessible CSS rules for inline styling
            var styles = '';
            try {
                var styleSheets = document.styleSheets;
                for (var i = 0; i < styleSheets.length; i++) {
                    try {
                        var rules = styleSheets[i].cssRules || styleSheets[i].rules;
                        if (rules) {
                            for (var j = 0; j < rules.length; j++) {
                                var cssText = rules[j].cssText;
                                if (cssText) {
                                    styles += cssText + '\n';
                                }
                            }
                        }
                    } catch (e) {
                        // Cross-origin stylesheet — skip silently
                    }
                }
            } catch (e) {
                // Stylesheet access denied entirely
            }

            var svgNS = 'http://www.w3.org/2000/svg';
            var svg = document.createElementNS(svgNS, 'svg');
            svg.setAttribute('width', window.innerWidth);
            svg.setAttribute('height', window.innerHeight);

            var fo = document.createElementNS(svgNS, 'foreignObject');
            fo.setAttribute('width', '100%');
            fo.setAttribute('height', '100%');

            var wrapper = document.createElement('div');
            wrapper.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');

            if (styles) {
                var styleEl = document.createElement('style');
                styleEl.setAttribute('type', 'text/css');
                styleEl.textContent = styles;
                wrapper.appendChild(styleEl);
            }

            // Clone visible body content (shallow — images/canvases won't render)
            var bodyClone = document.body.cloneNode(true);
            var scripts = bodyClone.querySelectorAll('script');
            for (var s = 0; s < scripts.length; s++) {
                scripts[s].remove();
            }
            wrapper.appendChild(bodyClone);
            fo.appendChild(wrapper);
            svg.appendChild(fo);

            var svgData = new XMLSerializer().serializeToString(svg);
            var svgBlob = new Blob([svgData], { type: 'image/svg+xml;charset=utf-8' });
            var url = URL.createObjectURL(svgBlob);

            var img = new Image();
            img.onload = function() {
                URL.revokeObjectURL(url);
                var scale = img.naturalWidth / window.innerWidth;
                var sx = Math.round(rect.left * scale);
                var sy = Math.round(rect.top * scale);
                var sw = Math.round(rect.width * scale);
                var sh = Math.round(rect.height * scale);

                if (sw <= 0 || sh <= 0) {
                    reject(new Error('Invalid crop dimensions'));
                    return;
                }

                var c = document.createElement('canvas');
                c.width = sw;
                c.height = sh;
                var ctx = c.getContext('2d');
                ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
                resolve(c.toDataURL('image/jpeg', 0.9));
            };
            img.onerror = function() {
                URL.revokeObjectURL(url);
                reject(new Error('Viewport capture is not available on this browser.'));
            };
            img.src = url;
        } catch (e) {
            reject(e);
        }
    });
}

function doScreenOCR() {
    var rect = screenCaptureRect;
    if (screenCaptureToolbar) {
        var btns = screenCaptureToolbar.getElementsByTagName('button');
        if (btns.length > 0) {
            btns[0].textContent = chrome.i18n.getMessage("sc_processing");
            btns[0].disabled = true;
        }
    }

    // Delay to let overlay/highlight DOM removal render before capturing
    setTimeout(function() {
        doScreenCapture(rect);
    }, 200);
}

function doScreenCapture(rect) {
    chrome.runtime.sendMessage({action: "captureVisibleTab"}, function(response) {
        if (chrome.runtime.lastError || !response || !response.dataURL) {
            // Use the error from background's captureVisibleTab if available
            var errMsg = 'unknown error';
            if (chrome.runtime.lastError && chrome.runtime.lastError.message) {
                errMsg = chrome.runtime.lastError.message;
            } else if (response && response.error) {
                errMsg = response.error;
            }
            console.log('captureVisibleTab failed: ' + errMsg + '. Trying fallback...');
            // On Android/Kiwi Browser, captureVisibleTab is not supported.
            // Try a canvas-based fallback to capture the viewport.
            tryCaptureViewportFallback(rect).then(function(croppedDataURL) {
                processScreenOCR(croppedDataURL);
            }).catch(function(fallbackErr) {
                console.error('Viewport fallback also failed:', fallbackErr);
                alert(chrome.i18n.getMessage("sc_failed_capture", errMsg));
                resetToolbarButton();
            });
            return;
        }

        var img = new Image();
        img.onload = function() {
            var scale = img.naturalWidth / window.innerWidth;
            var sx = rect.left * scale;
            var sy = rect.top * scale;
            var sw = rect.width * scale;
            var sh = rect.height * scale;

            var c = document.createElement('canvas');
            c.width = sw;
            c.height = sh;
            var ctx = c.getContext('2d');
            ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
            var croppedDataURL = c.toDataURL('image/jpeg', 0.9);

            processScreenOCR(croppedDataURL);
        };
        img.onerror = function() {
            alert(chrome.i18n.getMessage("sc_failed_load"));
            resetToolbarButton();
        };
        img.src = response.dataURL;
    });
}

function resetToolbarButton() {
    if (screenCaptureToolbar) {
        var btns = screenCaptureToolbar.getElementsByTagName('button');
        if (btns.length > 0) {
            btns[0].textContent = chrome.i18n.getMessage("sc_recognize");
            btns[0].disabled = false;
        }
    }
}

function processScreenOCR(dataURL) {
    ensureSetupDone().then(function(ok) {
        if (!ok) {
            resetToolbarButton();
            hideCameraProcessing();
            return;
        }
        processScreenOCRInner(dataURL);
    });
}

function processScreenOCRInner(dataURL) {
    if (sourceLang === "auto" && (translationMode === "local" || screenCaptureServerFailed)) {
        alert(chrome.i18n.getMessage("alert_set_langpair"));
        chrome.runtime.sendMessage("showOptions");
        resetToolbarButton();
        return;
    }
    if (translationMode === "imagetrans" && !screenCaptureServerFailed) {
        processScreenOCRWithImageTrans(dataURL);
    } else {
        processScreenOCRWithPaddle(dataURL);
    }
}

function processScreenOCRWithImageTrans(dataURL) {
    var ocrData = {
        src: dataURL,
        saveToFile: "true",
        displayName: displayName || "default",
        password: password,
        withoutImage: "true"
    };
    if (sourceLang !== "auto") ocrData["sourceLang"] = sourceLang;
    if (targetLang !== "auto") ocrData["targetLang"] = targetLang;

    var ocrParams = new URLSearchParams();
    for (var k in ocrData) {
        if (ocrData[k] !== undefined && ocrData[k] !== null) {
            ocrParams.append(k, ocrData[k]);
        }
    }

    doFetch(serverURL + '/translate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
        body: ocrParams.toString(),
        cache: 'no-store'
    }).then(function(ocrResponse) {
        if (!ocrResponse.ok) {
            throw new Error('ImageTrans OCR failed: HTTP ' + ocrResponse.status);
        }
        return ocrResponse.data;
    }).then(function(ocrResult) {
        if (!ocrResult["imgMap"] || !ocrResult["imgMap"]["boxes"]) {
            throw new Error('ImageTrans did not return text boxes');
        }
        var boxes = ocrResult["imgMap"]["boxes"];
        var hasTranslations = boxes.some(function(b) {
            return b.target && b.target.trim();
        });
        if (hasTranslations) {
            displayResult(dataURL, boxes);
        } else {
            handleScreenOCRResult(dataURL, boxes);
        }
    }).catch(function(err) {
        console.log('ImageTrans screen OCR failed, falling back to PaddleOCR:', err.message);
        screenCaptureServerFailed = true;
        processScreenOCRWithPaddle(dataURL);
    });
}

function processScreenOCRWithPaddle(dataURL) {
    injectPaddleLibraries().then(function() {
        return ensurePaddleModel(sourceLang);
    }).then(function() {
        return paddleOCR(dataURL, sourceLang);
    }).then(function(boxes) {
        handleScreenOCRResult(dataURL, boxes);
    }).catch(function(err) {
        console.error('Screen OCR failed:', err);
        alert(chrome.i18n.getMessage("sc_ocr_failed", err.message));
        resetToolbarButton();
    });
}

function displayResult(dataURL, boxes) {
    console.log('displayResult: screenCaptureOverlayMode=' + screenCaptureOverlayMode + ', boxes.length=' + boxes.length);
    if (screenCaptureOverlayMode && boxes.length > 0) {
        showOverlayResult(dataURL, boxes);
    } else {
        ttsIsScreenCapture = true;
        showResultDialog(dataURL, boxes);
        annotateInDialog(boxes);
    }
}

function annotateInDialog(boxes) {
    if (!addPinyinToSource && !addFuriganaToSource) return;
    var dialog = resultDialogEl;
    if (!dialog) return;
    var sourceDivs = dialog.querySelectorAll('.imagetrans-source-text');
    for (var i = 0; i < boxes.length && i < sourceDivs.length; i++) {
        (function(idx, div) {
            var src = boxes[idx].source || boxes[idx].text || boxes[idx].target || '';
            // Try furigana first (for Japanese), then pinyin (for Chinese)
            if (addFuriganaToSource) {
                annotateFuriganaAsync(src).then(function(annotated) {
                    if (annotated !== src) {
                        div.innerHTML = annotated;
                    } else if (addPinyinToSource) {
                        annotatePinyinAsync(src).then(function(pinyinAnnotated) {
                            if (pinyinAnnotated !== src) {
                                div.innerHTML = pinyinAnnotated;
                            }
                        });
                    }
                });
            } else if (addPinyinToSource) {
                annotatePinyinAsync(src).then(function(annotated) {
                    if (annotated !== src) {
                        div.innerHTML = annotated;
                    }
                });
            }
        })(i, sourceDivs[i]);
    }
}

function handleScreenOCRResult(dataURL, boxes) {
    var sourceTexts = [];
    for (var i = 0; i < boxes.length; i++) {
        var t = boxes[i].source || boxes[i].text || boxes[i].target || '';
        sourceTexts.push(t);
    }

    if (sourceTexts.length === 0 || sourceTexts.every(function(t) { return !t; })) {
        showResultDialog(dataURL, [], chrome.i18n.getMessage("sc_no_text_detected"));
        return;
    }

    if (useOpenAI) {
        return translateScreenTextsViaOpenAI(sourceTexts).then(function(translations) {
            for (var j = 0; j < boxes.length && j < translations.length; j++) {
                boxes[j].target = translations[j];
            }
            displayResult(dataURL, boxes);
        });
    } else if (defaultPresetTranslation === "original") {
        // Fill the recognized source text back so OCR results can be viewed in place.
        for (var j = 0; j < boxes.length; j++) {
            boxes[j].target = sourceTexts[j] || '';
        }
        displayResult(dataURL, boxes);
    } else if (defaultPresetTranslation === "blank") {
        // Skip translation entirely and leave the text regions empty.
        for (var j = 0; j < boxes.length; j++) {
            boxes[j].target = '';
        }
        displayResult(dataURL, boxes);
    } else if (defaultPresetTranslation === "glm4flash") {
        var reflowedTexts = sourceTexts.map(function(t) { return reflowText(sourceLang, t); });
        return Promise.race([
            translateUsingGlm4Flash(reflowedTexts),
            new Promise(function(_, reject) {
                setTimeout(function() { reject(new Error("glm4flash timeout")); }, 10000);
            })
        ]).then(function(translations) {
            for (var j = 0; j < boxes.length && j < translations.length; j++) {
                boxes[j].target = translations[j] || '';
            }
            displayResult(dataURL, boxes);
        }).catch(function(e) {
            console.warn("glm4flash translation timed out or failed, falling back to mymemory:", e);
            return translateScreenTextsViaMyMemory(sourceTexts).then(function(translations) {
                for (var j = 0; j < boxes.length && j < translations.length; j++) {
                    boxes[j].target = translations[j];
                }
                displayResult(dataURL, boxes);
            });
        });
    } else {
        return translateScreenTextsViaMyMemory(sourceTexts).then(function(translations) {
            for (var j = 0; j < boxes.length && j < translations.length; j++) {
                boxes[j].target = translations[j];
            }
            displayResult(dataURL, boxes);
        });
    }
}

function translateScreenTextsViaMyMemory(sourceTexts) {
    var promises = [];
    for (var i = 0; i < sourceTexts.length; i++) {
        if (sourceTexts[i]) {
            promises.push(translateUsingMyMemory(sourceTexts[i]));
        } else {
            promises.push(Promise.resolve(''));
        }
    }
    return Promise.all(promises);
}

// Parse OpenAI extra params (a JSON object string) into a plain object.
// Returns {} when the field is empty or invalid, so request bodies stay unchanged.
function parseOpenAIExtraParams() {
    if (!openaiExtraParams) return {};
    try {
        var parsed = JSON.parse(openaiExtraParams);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (e) {
        console.error('Invalid openaiExtraParams JSON:', openaiExtraParams);
        return {};
    }
}

function translateScreenTextsViaOpenAI(sourceTexts) {
    var actualTargetLang = targetLang === 'auto' ? 'english' : targetLang;
    var prompt = openaiPrompt
        .replace(/\{sourceLang\}/g, sourceLang)
        .replace(/\{targetLang\}/g, actualTargetLang)
        .replace(/\{texts\}/g, JSON.stringify(sourceTexts));

    var apiUrl = openaiURL.replace(/\/+$/, '') + '/chat/completions';

    return fetchViaBackground(apiUrl, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'Authorization': 'Bearer ' + openaiKey
        },
        body: JSON.stringify(Object.assign({
            model: openaiModel,
            messages: [{ role: 'user', content: prompt }]
        }, parseOpenAIExtraParams()))
    }).then(function(resp) {
        if (!resp.ok) {
            var errText = typeof resp.data === 'string'
                ? resp.data
                : (resp.error || ('HTTP ' + resp.status));
            throw new Error('OpenAI API error HTTP ' + resp.status + ': ' + errText);
        }
        return resp.data;
    }).then(function(result) {
        var content = result.choices[0].message.content;
        var translatedTexts;
        try {
            translatedTexts = JSON.parse(content);
        } catch (e) {
            var match = content.match(/```(?:json)?\s*([\s\S]*?)```/);
            if (match) {
                translatedTexts = JSON.parse(match[1]);
            } else {
                throw new Error('Failed to parse translation response as JSON.');
            }
        }
        if (!Array.isArray(translatedTexts)) {
            if (translatedTexts && translatedTexts.translations) {
                translatedTexts = translatedTexts.translations;
            } else if (translatedTexts && translatedTexts.texts) {
                translatedTexts = translatedTexts.texts;
            } else {
                return sourceTexts.map(function() { return ''; });
            }
        }
        return translatedTexts;
    });
}

function showOverlayResult(dataURL, boxes) {
    var existingOverlay = document.getElementById('imagetrans-sc-overlay-wrap');
    if (existingOverlay) existingOverlay.remove();

    resetToolbarButton();

    renderTranslatedImage(dataURL, boxes).then(function(renderedDataURL) {
        var rect = screenCaptureRect;

        var wrap = document.createElement('div');
        wrap.id = 'imagetrans-sc-overlay-wrap';
        wrap.style.cssText = 'position:fixed;z-index:2147483647;';
        wrap.style.left = rect.left + 'px';
        wrap.style.top = rect.top + 'px';
        wrap.style.width = rect.width + 'px';
        wrap.style.height = rect.height + 'px';

        var img = document.createElement('img');
        img.src = renderedDataURL;
        img.style.cssText = 'width:100%;height:100%;display:block;';
        img.draggable = false;

        var closeBtn = document.createElement('button');
        closeBtn.textContent = '✕';
        closeBtn.style.cssText = 'position:absolute;top:2px;right:2px;z-index:1;background:rgba(0,0,0,0.55);color:#fff;border:none;border-radius:50%;width:22px;height:22px;font-size:13px;line-height:1;cursor:pointer;display:none;padding:0;';
        closeBtn.addEventListener('click', function(e) {
            e.stopPropagation();
            wrap.remove();
            if (cameraShouldRestore) {
                cameraShouldRestore = false;
                startCameraCapture();
            }
        });

        wrap.appendChild(img);
        wrap.appendChild(closeBtn);
        document.body.appendChild(wrap);

        wrap.addEventListener('mouseenter', function() { closeBtn.style.display = 'block'; });
        wrap.addEventListener('mouseleave', function() { closeBtn.style.display = 'none'; });

        var dragging = false;
        var dragStartX = 0;
        var dragStartY = 0;
        var wrapStartLeft = 0;
        var wrapStartTop = 0;

        wrap.addEventListener('mousedown', function(e) {
            if (e.target === closeBtn) return;
            dragging = true;
            dragStartX = e.clientX;
            dragStartY = e.clientY;
            wrapStartLeft = wrap.offsetLeft;
            wrapStartTop = wrap.offsetTop;
            wrap.style.cursor = 'grabbing';
            e.preventDefault();
        });
        document.addEventListener('mousemove', function(e) {
            if (!dragging) return;
            var dx = e.clientX - dragStartX;
            var dy = e.clientY - dragStartY;
            wrap.style.left = Math.max(0, Math.min(wrapStartLeft + dx, window.innerWidth - wrap.offsetWidth)) + 'px';
            wrap.style.top = Math.max(0, Math.min(wrapStartTop + dy, window.innerHeight - wrap.offsetHeight)) + 'px';
        });
        document.addEventListener('mouseup', function() {
            if (dragging) {
                dragging = false;
                wrap.style.cursor = 'grab';
            }
        });

        wrap.addEventListener('touchstart', function(e) {
            if (e.target === closeBtn) return;
            if (e.touches.length === 1) {
                dragging = true;
                dragStartX = e.touches[0].clientX;
                dragStartY = e.touches[0].clientY;
                wrapStartLeft = wrap.offsetLeft;
                wrapStartTop = wrap.offsetTop;
            }
        }, {passive: true});
        document.addEventListener('touchmove', function(e) {
            if (!dragging || e.touches.length !== 1) return;
            var dx = e.touches[0].clientX - dragStartX;
            var dy = e.touches[0].clientY - dragStartY;
            wrap.style.left = Math.max(0, Math.min(wrapStartLeft + dx, window.innerWidth - wrap.offsetWidth)) + 'px';
            wrap.style.top = Math.max(0, Math.min(wrapStartTop + dy, window.innerHeight - wrap.offsetHeight)) + 'px';
        }, {passive: true});
        document.addEventListener('touchend', function() {
            dragging = false;
        });

        wrap.style.cursor = 'grab';
    }).catch(function(err) {
        console.error('showOverlayResult render failed:', err);
        ttsIsScreenCapture = true;
        showResultDialog(dataURL, boxes);
    });
}

function getVoices() {
    if (!ttsVoicesPromise) {
        ttsVoicesPromise = new Promise(function(resolve) {
            var voices = speechSynthesis.getVoices();
            if (voices && voices.length) {
                ttsVoicesLoaded = true;
                resolve(voices);
            } else {
                speechSynthesis.addEventListener('voiceschanged', function() {
                    ttsVoicesLoaded = true;
                    resolve(speechSynthesis.getVoices());
                }, { once: true });
            }
        });
    }
    return ttsVoicesPromise;
}

function stopTTS(resetQueue) {
    speechSynthesis.cancel();
    ttsUtterance = null;
    if (resetQueue) {
        ttsGlobalQueue = [];
        ttsQueueIdx = 0;
    }
    if (ttsSpeakingBtn) {
        ttsSpeakingBtn.textContent = chrome.i18n.getMessage('sc_tts_speak');
        ttsSpeakingBtn.style.background = '#f0f0f0';
        ttsSpeakingBtn.style.color = '#666';
        ttsSpeakingBtn = null;
    }
}

function speakText(text, btn, voiceURI) {
    if (ttsSpeakingBtn === btn) {
        stopTTS();
        return;
    }
    stopTTS();
    if (ttsContinuous) {
        if (ttsIsScreenCapture) {
            buildScreenCaptureQueue();
        } else if (ttsGlobalQueue.length === 0) {
            buildTTSGlobalQueue();
        }
        var pos = findQueueIndexByText(text);
        if (pos >= 0) ttsQueueIdx = pos;
    }
    var utterance = new SpeechSynthesisUtterance(text);
    if (voiceURI) {
        getVoices().then(function(voices) {
            for (var i = 0; i < voices.length; i++) {
                if (voices[i].voiceURI === voiceURI) {
                    utterance.voice = voices[i];
                    break;
                }
            }
            speechSynthesis.speak(utterance);
        });
    } else {
        speechSynthesis.speak(utterance);
    }
    ttsUtterance = utterance;
    ttsSpeakingBtn = btn;
    btn.textContent = chrome.i18n.getMessage('sc_tts_stop');
    btn.style.background = '#4A90D9';
    btn.style.color = '#fff';
    utterance.onend = function() {
        if (ttsContinuous && ttsQueueIdx + 1 < ttsGlobalQueue.length) {
            speakQueueItem(++ttsQueueIdx);
        } else {
            stopTTS(true);
        }
    };
    utterance.onerror = function() { stopTTS(true); };
}

function speakBoth(sourceText, targetText, btn, sourceVoiceURI, targetVoiceURI) {
    if (ttsSpeakingBtn === btn) {
        stopTTS();
        return;
    }
    stopTTS();
    if (ttsContinuous) {
        if (ttsIsScreenCapture) {
            buildScreenCaptureQueue();
        } else if (ttsGlobalQueue.length === 0) {
            buildTTSGlobalQueue();
        }
        var pos = findQueueIndexByText(sourceText);
        if (pos >= 0) ttsQueueIdx = pos;
    }

    ttsSpeakingBtn = btn;
    btn.textContent = chrome.i18n.getMessage('sc_tts_stop');
    btn.style.background = '#4A90D9';
    btn.style.color = '#fff';

    function speakNext(texts, index) {
        if (index >= texts.length) {
            if (ttsContinuous && ttsQueueIdx + 1 < ttsGlobalQueue.length) {
                speakQueueItem(++ttsQueueIdx);
                return;
            }
            stopTTS(true);
            return;
        }
        var item = texts[index];
        var utterance = new SpeechSynthesisUtterance(item.text);
        if (item.voiceURI) {
            getVoices().then(function(voices) {
                for (var i = 0; i < voices.length; i++) {
                    if (voices[i].voiceURI === item.voiceURI) {
                        utterance.voice = voices[i];
                        break;
                    }
                }
                speechSynthesis.speak(utterance);
            });
        } else {
            speechSynthesis.speak(utterance);
        }
        ttsUtterance = utterance;
        utterance.onend = function() {
            if (ttsSpeakingBtn === btn) {
                speakNext(texts, index + 1);
            }
        };
        utterance.onerror = function() {
            stopTTS(true);
        };
    }

    var texts = [
        { text: sourceText, voiceURI: sourceVoiceURI },
        { text: targetText, voiceURI: targetVoiceURI }
    ];
    speakNext(texts, 0);
}

// Build a global queue of all translatable text items on the page,
// ordered by image position (top-to-bottom, left-to-right) then box index.
// Returns an array of {source, target, img, boxIdx} objects.
function buildTTSGlobalQueue() {
    ttsGlobalQueue = [];
    var imgEntries = [];
    for (var src in translatedBoxesMap) {
        if (!Object.prototype.hasOwnProperty.call(translatedBoxesMap, src)) continue;
        var entry = translatedBoxesMap[src];
        var img = entry.img;
        if (!img || !img.isConnected || !document.contains(img)) {
            img = getImageBySrc(src, true);
        }
        if (!img) continue;
        var rect = img.getBoundingClientRect();
        imgEntries.push({ src: src, img: img, rect: rect, entry: entry });
    }
    // Sort by vertical position, then horizontal
    imgEntries.sort(function(a, b) {
        if (Math.abs(a.rect.top - b.rect.top) < 20) {
            return a.rect.left - b.rect.left;
        }
        return a.rect.top - b.rect.top;
    });
    for (var i = 0; i < imgEntries.length; i++) {
        var boxes = imgEntries[i].entry.boxes;
        if (!boxes || !boxes.length) continue;
        var img = imgEntries[i].img;
        for (var j = 0; j < boxes.length; j++) {
            var source = boxes[j].source || boxes[j].text || boxes[j].target || '';
            var target = boxes[j].target || '';
            if (!source && !target) continue;
            ttsGlobalQueue.push({
                source: source,
                target: target,
                img: img,
                boxIdx: j
            });
        }
    }
}

// Build TTS queue from screen capture boxes (current dialog only)
function buildScreenCaptureQueue() {
    ttsGlobalQueue = [];
    var boxes = ttsScreenBoxes || [];
    for (var j = 0; j < boxes.length; j++) {
        var source = boxes[j].source || boxes[j].text || boxes[j].target || '';
        var target = boxes[j].target || '';
        if (!source && !target) continue;
        ttsGlobalQueue.push({
            source: source,
            target: target,
            img: null,
            boxIdx: j
        });
    }
}

// Update the result row texts in dialog to show current TTS item
function updateTtsDialogRow(item) {
    if (!ttsDialogList || ttsIsScreenCapture) return;
    var sourceSpans = ttsDialogList.querySelectorAll('.imagetrans-source-text');
    var targetDivs = ttsDialogList.querySelectorAll('.imagetrans-target-text');
    if (item.source) {
        for (var i = 0; i < sourceSpans.length; i++) {
            sourceSpans[i].textContent = item.source;
        }
    }
    if (item.target) {
        for (var i = 0; i < targetDivs.length; i++) {
            targetDivs[i].textContent = chrome.i18n.getMessage('sc_arrow') + item.target;
        }
    }
    // Also update ttsBtn data attributes and copyBtn data-text
    var ttsBtns = ttsDialogList.querySelectorAll('button');
    for (var j = 0; j < ttsBtns.length; j++) {
        var btn = ttsBtns[j];
        if (btn.hasAttribute('data-source')) {
            btn.setAttribute('data-source', item.source);
            btn.setAttribute('data-target', item.target);
        }
        if (btn.hasAttribute('data-text')) {
            btn.setAttribute('data-text', item.source);
        }
    }
}

// Find the queue index for a given text string (first match), -1 if not found
function findQueueIndexByText(text) {
    for (var i = 0; i < ttsGlobalQueue.length; i++) {
        if (ttsGlobalQueue[i].source === text || ttsGlobalQueue[i].target === text) {
            return i;
        }
    }
    return -1; // not found
}

// Speak one item from the global queue
function speakQueueItem(idx) {
    if (idx >= ttsGlobalQueue.length) {
        stopTTS(true);
        return;
    }
    var item = ttsGlobalQueue[idx];
    ttsQueueIdx = idx;

    // Update the dialog row to show current item's text
    updateTtsDialogRow(item);

    // Scroll the image into view if needed
    if (item.img && item.img.isConnected) {
        var rect = item.img.getBoundingClientRect();
        if (rect.bottom < 0 || rect.top > window.innerHeight) {
            item.img.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
    }

    var texts = [];
    if (ttsPlaybackMode === 'both') {
        texts = [
            { text: item.source, voiceURI: ttsSourceVoice },
            { text: item.target, voiceURI: ttsTargetVoice }
        ];
    } else if (ttsPlaybackMode === 'target') {
        texts = [{ text: item.target, voiceURI: ttsTargetVoice }];
    } else {
        texts = [{ text: item.source, voiceURI: ttsSourceVoice }];
    }

    function speakNext(texts, index) {
        if (index >= texts.length) {
            // Move to next queue item
            if (ttsQueueIdx + 1 < ttsGlobalQueue.length) {
                speakQueueItem(ttsQueueIdx + 1);
            } else {
                stopTTS(true);
            }
            return;
        }
        var txt = texts[index];
        var utterance = new SpeechSynthesisUtterance(txt.text);
        if (txt.voiceURI) {
            getVoices().then(function(voices) {
                for (var i = 0; i < voices.length; i++) {
                    if (voices[i].voiceURI === txt.voiceURI) {
                        utterance.voice = voices[i];
                        break;
                    }
                }
                speechSynthesis.speak(utterance);
            });
        } else {
            speechSynthesis.speak(utterance);
        }
        ttsUtterance = utterance;
        utterance.onend = function() {
            if (ttsSpeakingBtn) { // still speaking (not stopped)
                speakNext(texts, index + 1);
            }
        };
        utterance.onerror = function() {
            stopTTS(true);
        };
    }
    speakNext(texts, 0);
}

// Mount injected UI inside a Shadow DOM root so the page's stylesheet cannot
// style it. The host is a full-viewport fixed div whose own styles are reset
// with all:initial !important (safe here — unlike the image text overlay, this
// host is never rasterized by html-to-image), so even inherited properties like
// color and font come from their initial values instead of the page's body.
function createShadowHost() {
    var host = document.createElement('div');
    host.style.cssText =
        'all:initial !important;display:block !important;position:fixed !important;' +
        'left:0 !important;top:0 !important;width:100% !important;height:100% !important;' +
        'z-index:2147483647 !important;';
    var shadow = host.attachShadow({ mode: 'open' });
    document.documentElement.appendChild(host);
    return shadow;
}

// === First-run setup guide ===
// Shown before the first translation call so new users pick how the extension
// reaches ImageTrans instead of silently hitting a local server that isn't
// running.

var LOCAL_IMAGETRANS_SERVER_URL = "https://local.basiccat.org:51043";
var REMOTE_IMAGETRANS_SERVER_URL = "https://service.basiccat.org:51043";

var setupDone = false;
var setupDoneChecked = false;
var setupGuidePromise = null;
var setupGuideHost = null;
var setupGuideResolve = null;

var SETUP_LANGUAGE_KEYS = [
    ["lang_arabic", "ar"], ["lang_english", "en"], ["lang_chinese", "zh"],
    ["lang_japanese", "ja"], ["lang_korean", "ko"], ["lang_french", "fr"],
    ["lang_italian", "it"], ["lang_spanish", "es"], ["lang_russian", "ru"],
    ["lang_portuguese", "pt"], ["lang_indonesian", "id"], ["lang_vietnamese", "vi"],
    ["lang_thai", "th"], ["lang_malay", "ms"], ["lang_hindi", "hi"],
    ["lang_bengali", "bn"], ["lang_urdu", "ur"], ["lang_persian", "fa"],
    ["lang_turkish", "tr"], ["lang_german", "de"], ["lang_tamil", "ta"],
    ["lang_telugu", "te"], ["lang_marathi", "mr"], ["lang_gujarati", "gu"],
    ["lang_kannada", "kn"], ["lang_malayalam", "ml"], ["lang_punjabi", "pa"],
    ["lang_nepali", "ne"], ["lang_sinhala", "si"], ["lang_hebrew", "he"],
    ["lang_swahili", "sw"], ["lang_amharic", "am"], ["lang_hausa", "ha"],
    ["lang_yoruba", "yo"], ["lang_zulu", "zu"], ["lang_afrikaans", "af"],
    ["lang_dutch", "nl"], ["lang_polish", "pl"], ["lang_ukrainian", "uk"],
    ["lang_romanian", "ro"], ["lang_greek", "el"], ["lang_czech", "cs"],
    ["lang_swedish", "sv"], ["lang_danish", "da"], ["lang_norwegian", "no"],
    ["lang_finnish", "fi"], ["lang_hungarian", "hu"], ["lang_serbian", "sr"],
    ["lang_croatian", "hr"], ["lang_slovak", "sk"], ["lang_slovenian", "sl"],
    ["lang_bulgarian", "bg"], ["lang_macedonian", "mk"], ["lang_albanian", "sq"],
    ["lang_bosnian", "bs"], ["lang_lithuanian", "lt"], ["lang_latvian", "lv"],
    ["lang_estonian", "et"], ["lang_icelandic", "is"], ["lang_irish", "ga"],
    ["lang_welsh", "cy"], ["lang_catalan", "ca"], ["lang_galician", "gl"],
    ["lang_basque", "eu"], ["lang_maltese", "mt"], ["lang_azerbaijani", "az"],
    ["lang_kazakh", "kk"], ["lang_uzbek", "uz"], ["lang_kyrgyz", "ky"],
    ["lang_tajik", "tg"], ["lang_mongolian", "mn"], ["lang_armenian", "hy"],
    ["lang_georgian", "ka"], ["lang_khmer", "km"], ["lang_lao", "lo"],
    ["lang_burmese", "my"], ["lang_filipino", "tl"], ["lang_javanese", "jv"],
    ["lang_sundanese", "su"], ["lang_yiddish", "yi"], ["lang_pashto", "ps"],
    ["lang_kurdish", "ku"], ["lang_sindhi", "sd"], ["lang_uyghur", "ug"],
    ["lang_auto", "auto"]
];

function ensureSetupDone() {
    if (setupDoneChecked && setupDone) {
        return Promise.resolve(true);
    }
    if (setupGuidePromise) {
        return setupGuidePromise;
    }
    var readPromise;
    if (setupDoneChecked) {
        readPromise = Promise.resolve();
    } else {
        readPromise = new Promise(function(resolve) {
            try {
                chrome.storage.sync.get({ setupDone: false }, function(items) {
                    setupDone = !!(items && items.setupDone);
                    setupDoneChecked = true;
                    resolve();
                });
            } catch (e) {
                setupDoneChecked = true;
                resolve();
            }
        });
    }
    setupGuidePromise = readPromise.then(function() {
        if (setupDone) return true;
        return new Promise(function(resolve) {
            showSetupGuide(resolve);
        });
    }).then(function(result) {
        setupGuidePromise = null;
        return result;
    }, function() {
        setupGuidePromise = null;
        return false;
    });
    return setupGuidePromise;
}

function checkLocalServerAvailable(url) {
    return new Promise(function(resolve) {
        var settled = false;
        var timer = setTimeout(function() {
            if (!settled) {
                settled = true;
                resolve(false);
            }
        }, 5000);
        var done = function(ok) {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                resolve(ok);
            }
        };
        try {
            doFetch(url, { method: "GET", cache: "no-store" }).then(function(resp) {
                done(!!(resp && (resp.ok || (typeof resp.status === "number" && resp.status > 0))));
            }).catch(function() {
                done(false);
            });
        } catch (e) {
            done(false);
        }
    });
}

function closeSetupGuide() {
    if (setupGuideHost) {
        setupGuideHost.remove();
        setupGuideHost = null;
    }
    setupGuideResolve = null;
}

function showSetupGuide(resolve) {
    if (setupGuideHost) {
        resolve(false);
        return;
    }
    setupGuideResolve = resolve;

    var shadow = createShadowHost();
    setupGuideHost = shadow.host;

    var style = document.createElement('style');
    style.textContent =
        '* { box-sizing: border-box; }' +
        '.it-setup-backdrop { position: fixed; top: 0; left: 0; width: 100%; height: 100%; background: rgba(0,0,0,0.6); display: flex; align-items: center; justify-content: center; padding: 16px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }' +
        '.it-setup-card { position: relative; background: #fff; border-radius: 12px; padding: 24px; width: 100%; max-width: 520px; max-height: 88vh; overflow-y: auto; box-shadow: 0 8px 32px rgba(0,0,0,0.3); color: #2d3748; line-height: 1.5; font-size: 13px; text-align: left; }' +
        '.it-setup-card h2 { margin: 0 0 4px; font-size: 18px; font-weight: 700; color: #2d3748; padding: 0 28px 0 0; }' +
        '.it-setup-subtitle { margin: 0 0 18px; color: #718096; font-size: 13px; }' +
        '.it-setup-close { position: absolute; top: 12px; right: 12px; width: 28px; height: 28px; padding: 0; border: none; border-radius: 6px; background: transparent; color: #a0aec0; font-size: 18px; line-height: 1; cursor: pointer; }' +
        '.it-setup-close:hover { background: #f1f5f9; color: #4a5568; }' +
        '.it-setup-section { margin-bottom: 16px; }' +
        '.it-setup-label { font-size: 11px; font-weight: 700; color: #718096; text-transform: uppercase; letter-spacing: 0.04em; margin-bottom: 8px; }' +
        '.it-setup-options { display: flex; flex-direction: column; gap: 8px; }' +
        '.it-setup-option { display: flex; align-items: flex-start; gap: 10px; padding: 12px; border: 2px solid #e2e8f0; border-radius: 8px; cursor: pointer; background: #fff; transition: border-color 0.15s; margin: 0; }' +
        '.it-setup-option:hover { border-color: #4a6cf7; }' +
        '.it-setup-option.selected { border-color: #4a6cf7; background: rgba(74,108,247,0.05); }' +
        '.it-setup-option input[type="radio"] { accent-color: #4a6cf7; width: 16px; height: 16px; margin: 2px 0 0; flex-shrink: 0; }' +
        '.it-setup-option-content { min-width: 0; }' +
        '.it-setup-option-content strong { display: block; font-size: 14px; font-weight: 600; color: #2d3748; margin-bottom: 2px; }' +
        '.it-setup-option-content span { display: block; font-size: 12px; color: #718096; line-height: 1.45; }' +
        '.it-setup-url { margin-top: 8px; }' +
        '.it-setup-url input { width: 100%; padding: 8px 10px; border: 1px solid #e2e8f0; border-radius: 6px; font-size: 13px; color: #2d3748; background: #fff; outline: none; }' +
        '.it-setup-url input:focus { border-color: #4a6cf7; box-shadow: 0 0 0 3px rgba(74,108,247,0.12); }' +
        '.it-setup-row { display: flex; gap: 10px; align-items: center; }' +
        '.it-setup-row label { display: flex; flex: 1; align-items: center; gap: 6px; font-size: 12px; color: #718096; min-width: 0; margin: 0; }' +
        '.it-setup-row span { flex-shrink: 0; }' +
        '.it-setup-row select { flex: 1; min-width: 0; padding: 7px 8px; border: 1px solid #e2e8f0; border-radius: 6px; font-size: 13px; color: #2d3748; background: #fff; outline: none; }' +
        '.it-setup-row select:focus { border-color: #4a6cf7; box-shadow: 0 0 0 3px rgba(74,108,247,0.12); }' +
        '.it-setup-error { display: none; margin: 0 0 12px; padding: 10px 12px; border: 1px solid #fed7d7; background: #fff5f5; color: #c53030; border-radius: 6px; font-size: 12px; line-height: 1.45; }' +
        '.it-setup-warning { display: none; margin: 0 0 12px; padding: 10px 12px; border: 1px solid #fbd38d; background: #fffaf0; color: #975a16; border-radius: 6px; font-size: 12px; line-height: 1.45; }' +
        '.it-setup-confirm { width: 100%; padding: 11px 14px; border: none; border-radius: 8px; background: #4a6cf7; color: #fff; font-size: 15px; font-weight: 600; cursor: pointer; font-family: inherit; }' +
        '.it-setup-confirm:hover { background: #3b5de7; }' +
        '.it-setup-confirm:disabled { opacity: 0.6; cursor: default; }' +
        '@media (max-width: 600px) { .it-setup-card { padding: 18px 14px; } .it-setup-row { flex-direction: column; align-items: stretch; gap: 8px; } }';
    shadow.appendChild(style);

    var backdrop = document.createElement('div');
    backdrop.className = 'it-setup-backdrop';
    backdrop.addEventListener('click', function(e) { e.stopPropagation(); });
    shadow.appendChild(backdrop);

    var card = document.createElement('div');
    card.className = 'it-setup-card';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.addEventListener('click', function(e) { e.stopPropagation(); });
    backdrop.appendChild(card);

    function t(key) {
        var msg = chrome.i18n.getMessage(key);
        return msg || key;
    }
    function el(tag, cls, text) {
        var node = document.createElement(tag);
        if (cls) node.className = cls;
        if (text !== undefined && text !== null) node.textContent = text;
        return node;
    }
    function buildOption(name, value, title, desc, checked) {
        var label = el('label', 'it-setup-option' + (checked ? ' selected' : ''));
        var input = document.createElement('input');
        input.type = 'radio';
        input.name = name;
        input.value = value;
        input.checked = !!checked;
        var content = el('div', 'it-setup-option-content');
        content.appendChild(el('strong', '', title));
        content.appendChild(el('span', '', desc));
        label.appendChild(input);
        label.appendChild(content);
        return { label: label, input: input };
    }
    function finish(ok) {
        var cb = setupGuideResolve;
        closeSetupGuide();
        if (cb) cb(ok);
    }

    var closeBtn = el('button', 'it-setup-close', '✕');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', t('setup_guide_close'));
    closeBtn.addEventListener('click', function() { finish(false); });
    card.appendChild(closeBtn);

    card.appendChild(el('h2', '', t('setup_guide_title')));
    card.appendChild(el('p', 'it-setup-subtitle', t('setup_guide_subtitle')));

    // Translation method
    var currentMode = translationMode === 'local' ? 'local' : 'imagetrans';
    var modeSection = el('div', 'it-setup-section');
    modeSection.appendChild(el('div', 'it-setup-label', t('setup_guide_method')));
    var modeOptions = el('div', 'it-setup-options');
    var serverOpt = buildOption('imagetrans-setup-mode', 'imagetrans',
        t('setup_guide_mode_server'), t('setup_guide_mode_server_desc'), currentMode === 'imagetrans');
    var localOpt = buildOption('imagetrans-setup-mode', 'local',
        t('setup_guide_mode_local'), t('setup_guide_mode_local_desc'), currentMode === 'local');
    modeOptions.appendChild(serverOpt.label);
    modeOptions.appendChild(localOpt.label);
    modeSection.appendChild(modeOptions);
    card.appendChild(modeSection);

    // Server choice (local server by default, remote optional)
    var initialURL = serverURL || LOCAL_IMAGETRANS_SERVER_URL;
    var initialLocal = initialURL === LOCAL_IMAGETRANS_SERVER_URL;
    var serverSection = el('div', 'it-setup-section');
    serverSection.appendChild(el('div', 'it-setup-label', t('setup_guide_server')));
    var serverOptions = el('div', 'it-setup-options');
    var localServerOpt = buildOption('imagetrans-setup-server', 'local',
        t('setup_guide_server_local'),
        t('setup_guide_server_local_desc') + ' (' + LOCAL_IMAGETRANS_SERVER_URL + ')',
        initialLocal);
    var remoteServerOpt = buildOption('imagetrans-setup-server', 'remote',
        t('setup_guide_server_remote'), t('setup_guide_server_remote_desc'), !initialLocal);
    serverOptions.appendChild(localServerOpt.label);
    serverOptions.appendChild(remoteServerOpt.label);
    serverSection.appendChild(serverOptions);
    var remoteUrlWrap = el('div', 'it-setup-url');
    var remoteUrlInput = document.createElement('input');
    remoteUrlInput.type = 'text';
    remoteUrlInput.spellcheck = false;
    remoteUrlInput.value = initialLocal ? REMOTE_IMAGETRANS_SERVER_URL : initialURL;
    remoteUrlInput.setAttribute('aria-label', t('setup_guide_server_url'));
    remoteUrlWrap.appendChild(remoteUrlInput);
    serverSection.appendChild(remoteUrlWrap);
    card.appendChild(serverSection);

    // Languages (default to auto)
    var langSection = el('div', 'it-setup-section');
    langSection.appendChild(el('div', 'it-setup-label', t('setup_guide_languages')));
    var langRow = el('div', 'it-setup-row');
    var srcLabel = el('label', '');
    var srcSelect = document.createElement('select');
    var tgtLabel = el('label', '');
    var tgtSelect = document.createElement('select');
    SETUP_LANGUAGE_KEYS.forEach(function(pair) {
        var name = t(pair[0]);
        srcSelect.appendChild(new Option(name, pair[1]));
        tgtSelect.appendChild(new Option(name, pair[1]));
    });
    srcSelect.value = sourceLang || 'auto';
    if (srcSelect.value !== (sourceLang || 'auto')) srcSelect.value = 'auto';
    tgtSelect.value = targetLang || 'auto';
    if (tgtSelect.value !== (targetLang || 'auto')) tgtSelect.value = 'auto';
    srcLabel.appendChild(el('span', '', t('setup_guide_source_lang')));
    srcLabel.appendChild(srcSelect);
    tgtLabel.appendChild(el('span', '', t('setup_guide_target_lang')));
    tgtLabel.appendChild(tgtSelect);
    langRow.appendChild(srcLabel);
    langRow.appendChild(tgtLabel);
    langSection.appendChild(langRow);
    card.appendChild(langSection);

    // Image type (local PaddleOCR mode only)
    var currentContent = layoutAnalysis === false ? 'general' : 'comic';
    var contentSection = el('div', 'it-setup-section');
    contentSection.appendChild(el('div', 'it-setup-label', t('setup_guide_image_type')));
    var contentOptions = el('div', 'it-setup-options');
    var generalOpt = buildOption('imagetrans-setup-content', 'general',
        t('setup_guide_content_general'), t('setup_guide_content_general_desc'), currentContent === 'general');
    var comicOpt = buildOption('imagetrans-setup-content', 'comic',
        t('setup_guide_content_comic'), t('setup_guide_content_comic_desc'), currentContent === 'comic');
    contentOptions.appendChild(generalOpt.label);
    contentOptions.appendChild(comicOpt.label);
    contentSection.appendChild(contentOptions);
    card.appendChild(contentSection);

    var errorEl = el('div', 'it-setup-error', '');
    card.appendChild(errorEl);
    var warningEl = el('div', 'it-setup-warning', '');
    card.appendChild(warningEl);

    var confirmBtn = el('button', 'it-setup-confirm', t('setup_guide_confirm'));
    confirmBtn.type = 'button';
    card.appendChild(confirmBtn);

    function getChecked(name) {
        var input = card.querySelector('input[name="' + name + '"]:checked');
        return input ? input.value : null;
    }
    function updateOptionStyles(name) {
        var inputs = card.querySelectorAll('input[name="' + name + '"]');
        for (var i = 0; i < inputs.length; i++) {
            var label = inputs[i].closest('.it-setup-option');
            if (label) label.classList.toggle('selected', inputs[i].checked);
        }
    }
    var publicServerAcknowledged = false;
    function hideError() {
        errorEl.style.display = 'none';
    }
    function showError(msg) {
        warningEl.style.display = 'none';
        errorEl.textContent = msg;
        errorEl.style.display = 'block';
    }
    function hideWarning() {
        warningEl.style.display = 'none';
    }
    function showWarning(msg) {
        warningEl.textContent = msg;
        warningEl.style.display = 'block';
    }
    function hideMessages() {
        hideError();
        hideWarning();
        publicServerAcknowledged = false;
    }
    function updateUI() {
        var mode = getChecked('imagetrans-setup-mode') || 'imagetrans';
        var serverChoice = getChecked('imagetrans-setup-server') || 'local';
        serverSection.style.display = mode === 'imagetrans' ? '' : 'none';
        contentSection.style.display = mode === 'local' ? '' : 'none';
        remoteUrlWrap.style.display = (mode === 'imagetrans' && serverChoice === 'remote') ? '' : 'none';
        updateOptionStyles('imagetrans-setup-mode');
        updateOptionStyles('imagetrans-setup-server');
        updateOptionStyles('imagetrans-setup-content');
    }

    var radios = card.querySelectorAll('input[type="radio"]');
    for (var ri = 0; ri < radios.length; ri++) {
        radios[ri].addEventListener('change', function() {
            hideMessages();
            updateUI();
        });
    }
    srcSelect.addEventListener('change', hideMessages);
    tgtSelect.addEventListener('change', hideMessages);
    remoteUrlInput.addEventListener('input', hideMessages);
    updateUI();

    confirmBtn.addEventListener('click', function() {
        hideError();
        hideWarning();
        (async function() {
            var mode = getChecked('imagetrans-setup-mode') || 'imagetrans';
            var serverChoice = getChecked('imagetrans-setup-server') || 'local';
            var srcLang = srcSelect.value || 'auto';
            var tgtLang = tgtSelect.value || 'auto';
            var newServerURL = serverURL;

            if (mode === 'imagetrans') {
                if (serverChoice === 'local') {
                    newServerURL = LOCAL_IMAGETRANS_SERVER_URL;
                    confirmBtn.disabled = true;
                    confirmBtn.textContent = t('setup_guide_checking');
                    var available = await checkLocalServerAvailable(newServerURL);
                    confirmBtn.disabled = false;
                    confirmBtn.textContent = t('setup_guide_confirm');
                    if (!available) {
                        showError(t('setup_guide_error_local_server'));
                        return;
                    }
                } else {
                    var url = remoteUrlInput.value.trim();
                    if (!url) {
                        showError(t('setup_guide_error_remote_url'));
                        remoteUrlInput.focus();
                        return;
                    }
                    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
                    newServerURL = url;
                    if (srcLang === 'auto' || tgtLang === 'auto') {
                        showError(t('setup_guide_error_langpair_remote'));
                        return;
                    }
                    if (newServerURL.replace(/\/+$/, '') === REMOTE_IMAGETRANS_SERVER_URL && !publicServerAcknowledged) {
                        publicServerAcknowledged = true;
                        showWarning(t('setup_guide_public_server_notice'));
                        return;
                    }
                }
            } else if (srcLang === 'auto' || tgtLang === 'auto') {
                showError(t('setup_guide_error_langpair'));
                return;
            }

            setupDone = true;
            setupDoneChecked = true;
            translationMode = mode;
            sourceLang = srcLang;
            targetLang = tgtLang;
            var toSave = {
                setupDone: true,
                translationMode: mode,
                sourceLang: srcLang,
                targetLang: tgtLang
            };
            if (mode === 'imagetrans') {
                serverURL = newServerURL;
                toSave.serverURL = newServerURL;
            } else {
                var contentChoice = getChecked('imagetrans-setup-content') || 'general';
                layoutAnalysis = contentChoice === 'comic';
                toSave.layoutAnalysis = layoutAnalysis;
                paddleInitDone = false;
            }
            try {
                chrome.storage.sync.set(toSave);
            } catch (e) { /* settings still applied in this tab */ }
            finish(true);
        })();
    });
}

function closeResultDialog() {
    if (resultDialogHost) {
        resultDialogHost.remove();
        resultDialogHost = null;
    }
    resultDialogEl = null;
}

function showResultDialog(dataURL, boxes, message, hideThumbnail) {
    // Save screen capture boxes for TTS
    if (ttsIsScreenCapture) {
        ttsScreenBoxes = boxes;
    }

    closeResultDialog();

    // Hide camera processing overlay if camera is active
    hideCameraProcessing();

    resetToolbarButton();

    var backdrop = document.createElement('div');
    backdrop.id = 'imagetrans-sc-backdrop';
    backdrop.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;z-index:2147483647;background:rgba(0,0,0,0.3);';
    backdrop.addEventListener('click', function() {
        stopTTS(true);
        closeResultDialog();
        if (cameraShouldRestore) {
            cameraShouldRestore = false;
            startCameraCapture();
        }
    });

    var isMobile = window.innerWidth < 600;
    var dialog = document.createElement('div');
    dialog.id = 'imagetrans-sc-dialog';
    dialog.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);z-index:2147483648;background:#fff;border-radius:8px;box-shadow:0 4px 24px rgba(0,0,0,0.25);width:' + (isMobile ? 'calc(100vw - 16px)' : '520px') + ';max-width:520px;max-height:85vh;display:flex;flex-direction:column;font-family:sans-serif;';
    dialog.addEventListener('click', function(e) { e.stopPropagation(); });

    // Header
    var header = document.createElement('div');
    header.style.cssText = 'display:flex;justify-content:space-between;align-items:center;padding:' + (isMobile ? '14px 12px' : '12px 16px') + ';border-bottom:1px solid #eee;flex-shrink:0;';
    var title = document.createElement('span');
    title.textContent = chrome.i18n.getMessage("sc_title");
    title.style.cssText = 'font-size:' + (isMobile ? '15px' : '16px') + ';font-weight:600;color:#333;';
    var closeBtn = document.createElement('button');
    closeBtn.textContent = '✕';
    closeBtn.style.cssText = 'background:none;border:none;font-size:' + (isMobile ? '22px' : '18px') + ';cursor:pointer;color:#999;padding:' + (isMobile ? '4px' : '0') + ';line-height:1;min-width:32px;min-height:32px;';
    closeBtn.addEventListener('click', function() {
        stopTTS(true);
        closeResultDialog();
        if (cameraShouldRestore) {
            cameraShouldRestore = false;
            startCameraCapture();
        }
    });
    header.appendChild(title);
    header.appendChild(closeBtn);

    // Pinyin ruby styles
    var pinyinStyle = document.createElement('style');
    var rtSize = isMobile ? '14px' : '12px';
    pinyinStyle.textContent = '.imagetrans-source-text ruby { ruby-align: center; }' +
        '.imagetrans-source-text rt { font-size: ' + rtSize + '; color: #333; }' +
        '.imagetrans-source-text rp { display: none; }';
    header.appendChild(pinyinStyle);

    // Body
    var body = document.createElement('div');
    body.style.cssText = 'padding:' + (isMobile ? '12px' : '16px') + ';overflow-y:auto;flex:1;-webkit-overflow-scrolling:touch;';

    if (message) {
        var msgDiv = document.createElement('div');
        msgDiv.textContent = message;
        msgDiv.style.cssText = 'color:#666;text-align:center;padding:20px 0;';
        body.appendChild(msgDiv);
    } else if (boxes.length === 0) {
        var emptyDiv = document.createElement('div');
        emptyDiv.textContent = chrome.i18n.getMessage("sc_no_text");
        emptyDiv.style.cssText = 'color:#666;text-align:center;padding:20px 0;';
        body.appendChild(emptyDiv);
    } else {
        // Image thumbnail (skip when called from image click inspect)
        if (!hideThumbnail) {
            var thumbWrap = document.createElement('div');
            thumbWrap.style.cssText = 'text-align:center;margin-bottom:16px;';
            var thumb = document.createElement('img');
            thumb.src = dataURL;
            thumb.style.cssText = 'max-width:200px;max-height:120px;border-radius:4px;border:1px solid #eee;';
            thumbWrap.appendChild(thumb);
            body.appendChild(thumbWrap);
        }

        // TTS playback mode selector
        var ttsModeRow = document.createElement('div');
        ttsModeRow.style.cssText = 'display:flex;align-items:center;gap:6px;margin-bottom:8px;font-size:12px;color:#999;flex-wrap:wrap;';
        var ttsModeLabel = document.createElement('span');
        ttsModeLabel.textContent = chrome.i18n.getMessage('sc_tts_speak') + ':';
        var ttsModeSelect = document.createElement('select');
        ttsModeSelect.style.cssText = 'font-size:12px;padding:2px 4px;border:1px solid #ddd;border-radius:3px;color:#666;';
        var ttsModeOptions = [
            { value: 'source', label: chrome.i18n.getMessage('sc_tts_mode_source') },
            { value: 'target', label: chrome.i18n.getMessage('sc_tts_mode_target') },
            { value: 'both', label: chrome.i18n.getMessage('sc_tts_mode_both') }
        ];
        ttsModeOptions.forEach(function(opt) {
            var option = document.createElement('option');
            option.value = opt.value;
            option.textContent = opt.label;
            if (ttsPlaybackMode === opt.value) option.selected = true;
            ttsModeSelect.appendChild(option);
        });
        ttsModeSelect.addEventListener('change', function() {
            ttsPlaybackMode = ttsModeSelect.value;
            chrome.storage.sync.set({ ttsPlaybackMode: ttsPlaybackMode });
        });
        ttsModeRow.appendChild(ttsModeLabel);
        ttsModeRow.appendChild(ttsModeSelect);

        // Voice selectors for source and target
        function createVoiceSelect(defaultVoiceURI, storageKey) {
            var select = document.createElement('select');
            select.style.cssText = 'font-size:12px;padding:2px 4px;border:1px solid #ddd;border-radius:3px;max-width:200px;color:#666;';
            getVoices().then(function(voices) {
                voices.forEach(function(v) {
                    var opt = document.createElement('option');
                    opt.value = v.voiceURI;
                    opt.textContent = v.name + ' (' + v.lang + ')';
                    if (v.default && !defaultVoiceURI) opt.selected = true;
                    select.appendChild(opt);
                });
                if (defaultVoiceURI) {
                    var found = false;
                    for (var k = 0; k < select.options.length; k++) {
                        if (select.options[k].value === defaultVoiceURI) { found = true; break; }
                    }
                    if (found) select.value = defaultVoiceURI;
                }
            });
            select.addEventListener('change', function() {
                var data = {};
                if (storageKey === 'ttsSourceVoice') {
                    ttsSourceVoice = select.value;
                } else if (storageKey === 'ttsTargetVoice') {
                    ttsTargetVoice = select.value;
                }
                data[storageKey] = select.value;
                chrome.storage.sync.set(data);
            });
            return select;
        }

        var voiceRow = document.createElement('div');
        voiceRow.style.cssText = 'display:flex;align-items:center;gap:6px;margin-bottom:10px;font-size:12px;color:#999;flex-wrap:wrap;';
        var voiceLabelSrc = document.createElement('span');
        voiceLabelSrc.textContent = chrome.i18n.getMessage('sc_tts_voice_source') + ':';
        var ttsSourceVoiceSelect = createVoiceSelect(ttsSourceVoice, 'ttsSourceVoice');
        var voiceLabelTgt = document.createElement('span');
        voiceLabelTgt.textContent = chrome.i18n.getMessage('sc_tts_voice_target') + ':';
        var ttsTargetVoiceSelect = createVoiceSelect(ttsTargetVoice, 'ttsTargetVoice');
        voiceRow.appendChild(voiceLabelSrc);
        voiceRow.appendChild(ttsSourceVoiceSelect);
        voiceRow.appendChild(voiceLabelTgt);
        voiceRow.appendChild(ttsTargetVoiceSelect);

        // Continuous TTS checkbox
        var ttsContRow = document.createElement('div');
        ttsContRow.style.cssText = 'display:flex;align-items:center;gap:8px;margin-bottom:10px;font-size:12px;color:#999;';
        var ttsContCb = document.createElement('input');
        ttsContCb.type = 'checkbox';
        ttsContCb.id = 'imagetrans-tts-continuous';
        ttsContCb.style.cssText = 'width:14px;height:14px;margin:0;';
        ttsContCb.checked = ttsContinuous;
        var ttsContLabel = document.createElement('label');
        ttsContLabel.htmlFor = 'imagetrans-tts-continuous';
        ttsContLabel.textContent = chrome.i18n.getMessage('sc_tts_continuous');
        ttsContLabel.style.cssText = 'cursor:pointer;';
        ttsContCb.addEventListener('change', function() {
            ttsContinuous = ttsContCb.checked;
            chrome.storage.sync.set({ ttsContinuous: ttsContinuous });
        });
        ttsContRow.appendChild(ttsContCb);
        ttsContRow.appendChild(ttsContLabel);

        // Results list
        var list = document.createElement('div');
        ttsDialogList = list;
        list.style.cssText = 'display:flex;flex-direction:column;gap:12px;';
        for (var i = 0; i < boxes.length; i++) {
            var source = boxes[i].source || boxes[i].text || boxes[i].target || '';
            var target = boxes[i].target || '';
            if (!source && !target) continue;

            var row = document.createElement('div');
            row.style.cssText = 'border-left:3px solid #4A90D9;padding-left:10px;';

            var resultFontSource = isMobile ? '18px' : '16px';
            var resultFontTarget = isMobile ? '14px' : '13px';

            var sourceLine = document.createElement('div');
            sourceLine.style.cssText = 'display:flex;align-items:flex-start;gap:6px;margin-bottom:4px;';

            var sourceSpan = document.createElement('span');
            sourceSpan.textContent = source;
            sourceSpan.className = 'imagetrans-source-text';
            sourceSpan.style.cssText = 'font-size:' + resultFontSource + ';color:#333;line-height:1.4;word-break:break-word;flex:1;';

            var actionBtns = document.createElement('span');
            actionBtns.style.cssText = 'display:flex;gap:3px;flex-shrink:0;align-items:flex-start;';

            var btnStyle = 'padding:1px 5px;font-size:11px;border:1px solid #ddd;border-radius:3px;cursor:pointer;background:#f0f0f0;color:#666;white-space:nowrap;touch-action:manipulation;';

            var copyBtn = document.createElement('button');
            copyBtn.textContent = chrome.i18n.getMessage('sc_copy_text');
            copyBtn.style.cssText = btnStyle;
            copyBtn.setAttribute('data-text', source);
            copyBtn.addEventListener('click', function(e) {
                e.stopPropagation();
                var btn = e.target;
                var text = btn.getAttribute('data-text');
                navigator.clipboard.writeText(text).then(function() {
                    btn.textContent = chrome.i18n.getMessage('sc_copy_done');
                    setTimeout(function() { btn.textContent = chrome.i18n.getMessage('sc_copy_text'); }, 1500);
                });
            });

            var ttsBtn = document.createElement('button');
            ttsBtn.textContent = chrome.i18n.getMessage('sc_tts_speak');
            ttsBtn.style.cssText = btnStyle;
            ttsBtn.setAttribute('data-source', source);
            ttsBtn.setAttribute('data-target', target);
            ttsBtn.addEventListener('click', function(e) {
                e.stopPropagation();
                var btn = e.target;
                var sourceText = btn.getAttribute('data-source');
                var targetText = btn.getAttribute('data-target');
                var srcVoice = ttsSourceVoiceSelect ? ttsSourceVoiceSelect.value : null;
                var tgtVoice = ttsTargetVoiceSelect ? ttsTargetVoiceSelect.value : null;

                if (ttsPlaybackMode === 'both') {
                    speakBoth(sourceText, targetText, btn, srcVoice, tgtVoice);
                } else if (ttsPlaybackMode === 'target') {
                    speakText(targetText, btn, tgtVoice);
                } else {
                    speakText(sourceText, btn, srcVoice);
                }
            });

            actionBtns.appendChild(copyBtn);
            actionBtns.appendChild(ttsBtn);
            sourceLine.appendChild(sourceSpan);
            sourceLine.appendChild(actionBtns);

            var transDiv = document.createElement('div');
            transDiv.className = 'imagetrans-target-text';
            transDiv.textContent = chrome.i18n.getMessage('sc_arrow') + target;
            transDiv.style.cssText = 'font-size:' + resultFontTarget + ';color:#4A90D9;line-height:1.4;word-break:break-word;';

            row.appendChild(sourceLine);
            row.appendChild(transDiv);
            list.appendChild(row);
        }
        body.appendChild(list);

        // TTS options — collapsible, placed after the text list
        var ttsToggle = document.createElement('div');
        ttsToggle.textContent = chrome.i18n.getMessage('sc_tts_settings') + ' ⚙';
        ttsToggle.style.cssText = 'font-size:12px;color:#999;cursor:pointer;padding:4px 0;user-select:none;';
        ttsToggle.title = 'Click to expand TTS settings';

        var ttsPanel = document.createElement('div');
        ttsPanel.style.cssText = 'display:none;';
        ttsPanel.appendChild(ttsModeRow);
        ttsPanel.appendChild(voiceRow);
        ttsPanel.appendChild(ttsContRow);

        ttsToggle.addEventListener('click', function() {
            var expanded = ttsPanel.style.display !== 'none';
            ttsPanel.style.display = expanded ? 'none' : 'block';
            ttsToggle.textContent = chrome.i18n.getMessage('sc_tts_settings') + (expanded ? ' ⚙' : ' ▾');
        });

        var ttsDivider = document.createElement('div');
        ttsDivider.style.cssText = 'border-top:1px solid #eee;margin:10px 0 8px;';
        body.appendChild(ttsDivider);
        body.appendChild(ttsToggle);
        body.appendChild(ttsPanel);
    }

    // Footer
    var btnPad = isMobile ? '10px 14px' : '6px 16px';
    var btnFont = isMobile ? '15px' : '14px';
    var footer = document.createElement('div');
    footer.style.cssText = 'padding:' + (isMobile ? '12px 10px' : '12px 16px') + ';border-top:1px solid #eee;display:flex;justify-content:space-between;gap:6px;flex-shrink:0;flex-wrap:wrap;';
    var footerLeft = document.createElement('div');
    footerLeft.style.cssText = 'display:flex;gap:6px;';
    var footerRight = document.createElement('div');
    footerRight.style.cssText = 'display:flex;gap:6px;';

    var btnContinue = document.createElement('button');
    btnContinue.textContent = chrome.i18n.getMessage("sc_new_region");
    btnContinue.style.cssText = 'padding:' + btnPad + ';background:#5cb85c;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:' + btnFont + ';white-space:nowrap;touch-action:manipulation;';
    btnContinue.addEventListener('click', function() {
        stopTTS(true);
        closeResultDialog();
        if (cameraShouldRestore) {
            cameraShouldRestore = false;
            startCameraCapture();
            return;
        }
        if (cameraActive) {
            // Camera is still active, user can capture again
            return;
        }
        cleanupScreenCaptureAll();
        startScreenCapture();
    });

    var btnReOCR = document.createElement('button');
    btnReOCR.textContent = chrome.i18n.getMessage("sc_recognize");
    btnReOCR.style.cssText = 'padding:' + btnPad + ';background:#4A90D9;color:#fff;border:none;border-radius:4px;cursor:pointer;font-size:' + btnFont + ';white-space:nowrap;touch-action:manipulation;';
    btnReOCR.addEventListener('click', function() {
        stopTTS(true);
        closeResultDialog();
        if (cameraShouldRestore) {
            cameraShouldRestore = false;
            startCameraCapture();
            return;
        }
        if (cameraActive) {
            doCameraCapture();
        } else {
            doScreenOCR();
        }
    });

    var btnClose = document.createElement('button');
    btnClose.textContent = chrome.i18n.getMessage("sc_close");
    btnClose.style.cssText = 'padding:' + btnPad + ';background:#fff;color:#333;border:1px solid #ccc;border-radius:4px;cursor:pointer;font-size:' + btnFont + ';white-space:nowrap;touch-action:manipulation;';
    btnClose.addEventListener('click', function() {
        stopTTS(true);
        closeResultDialog();
        if (cameraShouldRestore) {
            cameraShouldRestore = false;
            startCameraCapture();
        }
    });

    footerLeft.appendChild(btnContinue);
    footerRight.appendChild(btnReOCR);
    footerRight.appendChild(btnClose);
    footer.appendChild(footerLeft);
    footer.appendChild(footerRight);

    dialog.appendChild(header);
    dialog.appendChild(body);
    dialog.appendChild(footer);

    var shadow = createShadowHost();
    resultDialogHost = shadow.host;
    resultDialogEl = dialog;
    shadow.appendChild(backdrop);
    shadow.appendChild(dialog);
}

// === Floating Translate Button ===

var floatingButton = null;
var floatingBtnDragging = false;
var floatingBtnStartX = 0;
var floatingBtnStartY = 0;
var floatingBtnOrigLeft = 0;
var floatingBtnOrigTop = 0;
var floatingBtnMoved = false;
var showFloatingButton = false;
var floatingBtnAction = 'translate';
var floatingBtnTitleKeys = {
    translate: 'popup_translate',
    popup: 'floating_btn_action_popup',
    screencapture: 'popup_screen_capture',
    autotranslate: 'floating_btn_action_autotranslate'
};

function updateFloatingButtonTitle(btn) {
    btn = btn || floatingButton;
    if (!btn) return;
    var key = floatingBtnTitleKeys[floatingBtnAction] || 'popup_translate';
    var title = chrome.i18n.getMessage(key);
    if (title) btn.title = title;
}

function createFloatingButton() {
    if (floatingButton && floatingButton.isConnected) return;

    chrome.storage.local.get({
        floatingBtnLeft: -1,
        floatingBtnTop: -1
    }, function(pos) {
        if (floatingButton && floatingButton.isConnected) return;

        var btn = document.createElement('div');
        btn.id = 'imagetrans-floating-btn';
        updateFloatingButtonTitle(btn);

        var btnSize = 44;
        var defaultLeft = window.innerWidth - btnSize - 20;
        var defaultTop = window.innerHeight - btnSize - 120;
        var left = pos.floatingBtnLeft >= 0 ? pos.floatingBtnLeft : defaultLeft;
        var top = pos.floatingBtnTop >= 0 ? pos.floatingBtnTop : defaultTop;

        // Clamp to viewport
        left = Math.max(0, Math.min(left, window.innerWidth - btnSize));
        top = Math.max(0, Math.min(top, window.innerHeight - btnSize));

        btn.style.cssText =
            'position:fixed;' +
            'z-index:2147483645;' +
            'width:' + btnSize + 'px;' +
            'height:' + btnSize + 'px;' +
            'left:' + left + 'px;' +
            'top:' + top + 'px;' +
            'border-radius:50%;' +
            'background:rgba(74,108,247,0.85);' +
            'color:#fff;' +
            'font-size:18px;' +
            'font-weight:700;' +
            'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;' +
            'display:flex;' +
            'align-items:center;' +
            'justify-content:center;' +
            'cursor:grab;' +
            'box-shadow:0 2px 10px rgba(0,0,0,0.3);' +
            'user-select:none;' +
            'touch-action:none;' +
            'transition:box-shadow 0.2s,background 0.2s;';

        btn.textContent = 'T';

        btn.addEventListener('mouseenter', function() {
            btn.style.boxShadow = '0 4px 16px rgba(0,0,0,0.4)';
            btn.style.background = 'rgba(59,93,231,0.9)';
        });
        btn.addEventListener('mouseleave', function() {
            if (!floatingBtnDragging) {
                btn.style.boxShadow = '0 2px 10px rgba(0,0,0,0.3)';
                btn.style.background = 'rgba(74,108,247,0.85)';
                btn.style.cursor = 'grab';
            }
        });

        // --- Mouse drag ---
        btn.addEventListener('mousedown', function(e) {
            if (e.button !== 0) return;
            floatingBtnDragging = true;
            floatingBtnMoved = false;
            floatingBtnStartX = e.clientX;
            floatingBtnStartY = e.clientY;
            floatingBtnOrigLeft = btn.offsetLeft;
            floatingBtnOrigTop = btn.offsetTop;
            btn.style.cursor = 'grabbing';
            btn.style.transition = 'none';
            e.preventDefault();
            e.stopPropagation();
        });

        // --- Touch drag ---
        btn.addEventListener('touchstart', function(e) {
            if (e.touches.length !== 1) return;
            floatingBtnDragging = true;
            floatingBtnMoved = false;
            floatingBtnStartX = e.touches[0].clientX;
            floatingBtnStartY = e.touches[0].clientY;
            floatingBtnOrigLeft = btn.offsetLeft;
            floatingBtnOrigTop = btn.offsetTop;
            btn.style.cursor = 'grabbing';
            btn.style.transition = 'none';
            e.preventDefault();
            e.stopPropagation();
        }, { passive: false });

        floatingButton = btn;
        if (!document.body) return;
        document.body.appendChild(btn);
    });
}

// Global move/up handlers on window to catch fast drags outside the button
window.addEventListener('mousemove', function(e) {
    if (!floatingBtnDragging || !floatingButton) return;
    var dx = e.clientX - floatingBtnStartX;
    var dy = e.clientY - floatingBtnStartY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        floatingBtnMoved = true;
    }
    var btnSize = floatingButton.offsetWidth || 44;
    var newLeft = floatingBtnOrigLeft + dx;
    var newTop = floatingBtnOrigTop + dy;
    newLeft = Math.max(0, Math.min(newLeft, window.innerWidth - btnSize));
    newTop = Math.max(0, Math.min(newTop, window.innerHeight - btnSize));
    floatingButton.style.left = newLeft + 'px';
    floatingButton.style.top = newTop + 'px';
});

window.addEventListener('mouseup', function(e) {
    if (!floatingBtnDragging || !floatingButton) return;
    floatingBtnDragging = false;
    floatingButton.style.cursor = 'grab';
    floatingButton.style.transition = 'box-shadow 0.2s,background 0.2s';

    // Save position
    chrome.storage.local.set({
        floatingBtnLeft: floatingButton.offsetLeft,
        floatingBtnTop: floatingButton.offsetTop
    });

    if (!floatingBtnMoved) {
        // It was a click — trigger the configured action
        dispatchFloatingButtonAction();
    }
});

window.addEventListener('touchmove', function(e) {
    if (!floatingBtnDragging || !floatingButton) return;
    if (e.touches.length !== 1) return;
    var dx = e.touches[0].clientX - floatingBtnStartX;
    var dy = e.touches[0].clientY - floatingBtnStartY;
    if (Math.abs(dx) > 3 || Math.abs(dy) > 3) {
        floatingBtnMoved = true;
    }
    var btnSize = floatingButton.offsetWidth || 44;
    var newLeft = floatingBtnOrigLeft + dx;
    var newTop = floatingBtnOrigTop + dy;
    newLeft = Math.max(0, Math.min(newLeft, window.innerWidth - btnSize));
    newTop = Math.max(0, Math.min(newTop, window.innerHeight - btnSize));
    floatingButton.style.left = newLeft + 'px';
    floatingButton.style.top = newTop + 'px';
    e.preventDefault();
}, { passive: false });

window.addEventListener('touchend', function(e) {
    if (!floatingBtnDragging || !floatingButton) return;
    floatingBtnDragging = false;
    floatingButton.style.cursor = 'grab';
    floatingButton.style.transition = 'box-shadow 0.2s,background 0.2s';

    chrome.storage.local.set({
        floatingBtnLeft: floatingButton.offsetLeft,
        floatingBtnTop: floatingButton.offsetTop
    });

    if (!floatingBtnMoved) {
        dispatchFloatingButtonAction();
    }
});

function doFloatingButtonTranslate() {
    document.body.classList.add('imagetrans-wait');
    var coordinate = {
        x: pickingWay === '1' ? window.innerWidth / 2 : x,
        y: pickingWay === '1' ? window.innerHeight / 2 : y
    };
    var e = getImage(coordinate.x, coordinate.y, false);
    var src = getImageSrc(e);
    ajax(src, e, true, true);
}

function dispatchFloatingButtonAction() {
    switch (floatingBtnAction) {
        case 'popup':
            chrome.runtime.sendMessage({ action: 'openPopup' }, function() {});
            break;
        case 'screencapture':
            startScreenCapture();
            break;
        case 'autotranslate':
            if (autoTranslating) {
                stopAutoTranslate();
            } else {
                startAutoTranslate();
            }
            break;
        default:
            doFloatingButtonTranslate();
            break;
    }
}

// Listen for storage changes to apply settings dynamically
chrome.storage.onChanged.addListener(function(changes, areaName) {
    if (areaName !== 'sync') return;

    if (changes.setupDone) {
        setupDone = changes.setupDone.newValue === true;
        setupDoneChecked = true;
    }
    if (changes.serverURL) serverURL = changes.serverURL.newValue;
    if (changes.pickingWay) pickingWay = changes.pickingWay.newValue;
    if (changes.password) password = changes.password.newValue;
    if (changes.displayName) displayName = changes.displayName.newValue;
    if (changes.useCanvas !== undefined) useCanvas = changes.useCanvas.newValue;
    if (changes.renderTextInFrontend !== undefined) renderTextInFrontend = changes.renderTextInFrontend.newValue;
    if (changes.renderTextCSS) renderTextCSS = changes.renderTextCSS.newValue;
    if (changes.textRenderMode !== undefined) textRenderMode = changes.textRenderMode.newValue;
    if (changes.textRepairMode !== undefined) textRepairMode = changes.textRepairMode.newValue;
    if (changes.minFontSize !== undefined) minFontSize = changes.minFontSize.newValue;
    if (changes.sourceLang) sourceLang = changes.sourceLang.newValue;
    if (changes.targetLang) targetLang = changes.targetLang.newValue;
    if (changes.useOpenAI !== undefined) {
        useOpenAI = changes.useOpenAI.newValue;
        if (useOpenAI) renderTextInFrontend = true;
    }
    if (changes.openaiURL) openaiURL = changes.openaiURL.newValue;
    if (changes.openaiKey) openaiKey = changes.openaiKey.newValue;
    if (changes.openaiModel) openaiModel = changes.openaiModel.newValue;
    if (changes.openaiPrompt) openaiPrompt = changes.openaiPrompt.newValue;
    if (changes.openaiExtraParams !== undefined) openaiExtraParams = changes.openaiExtraParams.newValue;
    if (changes.ocrMethod) ocrMethod = changes.ocrMethod.newValue;
    if (changes.useYOLODetection !== undefined) useYOLODetection = changes.useYOLODetection.newValue;
    if (changes.useYOLOForJapanese !== undefined) useYOLOForJapanese = changes.useYOLOForJapanese.newValue;
    if (changes.paddleDetModel) paddleDetModel = changes.paddleDetModel.newValue;
    if (changes.paddleRecModel) paddleRecModel = changes.paddleRecModel.newValue;
    if (changes.paddleOCRParams !== undefined) {
        try {
            paddleOCRParams = JSON.parse(changes.paddleOCRParams.newValue || PADDLE_OCR_DEFAULT_PARAMS) || {};
        } catch (e) {
            paddleOCRParams = {};
        }
        paddleOCRParamsSig = JSON.stringify(paddleOCRParams);
    }
    if (changes.translationMode) translationMode = changes.translationMode.newValue;
    if (changes.defaultPresetTranslation) defaultPresetTranslation = changes.defaultPresetTranslation.newValue;
    if (changes.sendRequestsViaBackground !== undefined) sendRequestsViaBackground = changes.sendRequestsViaBackground.newValue;
    if (changes.screenCaptureOverlay !== undefined) screenCaptureOverlayMode = changes.screenCaptureOverlay.newValue === true;
    if (changes.addPinyinToSource !== undefined) addPinyinToSource = changes.addPinyinToSource.newValue;
    if (changes.addFuriganaToSource !== undefined) addFuriganaToSource = changes.addFuriganaToSource.newValue;
    if (changes.xSpacing !== undefined) xSpacing = changes.xSpacing.newValue;
    if (changes.ySpacing !== undefined) ySpacing = changes.ySpacing.newValue;
    if (changes.layoutAnalysis !== undefined) layoutAnalysis = changes.layoutAnalysis.newValue === true;
    if (changes.layoutAnalysisMethod) layoutAnalysisMethod = changes.layoutAnalysisMethod.newValue;
    if (changes.layoutAnalysis !== undefined || changes.layoutAnalysisMethod !== undefined) {
        // Settings are baked into the OCR side's init options: re-init there
        // on the next OCR call (a no-op when nothing changed).
        paddleInitDone = false;
    }

    if (changes.showFloatingButton) {
        showFloatingButton = changes.showFloatingButton.newValue;
        if (showFloatingButton) {
            createFloatingButton();
            startFloatingBtnObserver();
        } else if (floatingButton) {
            floatingButton.remove();
            floatingButton = null;
            stopFloatingBtnObserver();
        }
    }

    if (changes.floatingBtnAction) {
        floatingBtnAction = changes.floatingBtnAction.newValue;
        updateFloatingButtonTitle(); // button already exists, update title in place
    }
});

// Re-create button if removed by SPA navigation (only active when floating button is enabled)
var floatingBtnObserver = null;

function startFloatingBtnObserver() {
    if (floatingBtnObserver) return;
    floatingBtnObserver = new MutationObserver(function() {
        if (!floatingButton || !floatingButton.isConnected || !document.contains(floatingButton)) {
            floatingButton = null;
            createFloatingButton();
        }
    });
    floatingBtnObserver.observe(document.documentElement, { childList: true, subtree: true });
}

function stopFloatingBtnObserver() {
    if (floatingBtnObserver) {
        floatingBtnObserver.disconnect();
        floatingBtnObserver = null;
    }
}
