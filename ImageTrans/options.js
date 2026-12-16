const DEFAULT_OPENAI_PROMPT = `Translate the following texts from {sourceLang} to {targetLang}. Return ONLY a JSON array of translated strings in the same order (no markdown, no code fences).
Texts: {texts}`;

// Default PaddleOCR init params, matching getImage.js PADDLE_OCR_DEFAULT_PARAMS.
const PADDLE_OCR_DEFAULT_PARAMS = '{"det_db_thresh":0.3,"det_db_box_thresh":0.6,"detMean":[0.5, 0.5, 0.5],"detStd":[0.5, 0.5, 0.5],"det_db_unclip_ratio":1.5,"erode_size":1}';

// Default OpenAI extra params, merged into the chat/completions request body.
const DEFAULT_OPENAI_EXTRA_PARAMS = '{"thinking":{"type":"disabled"}}';

// --- Custom i18n: allow user to override UI language ---
// Guard the top-level chrome.i18n access. On some platforms (e.g. Edge on
// Android) chrome.i18n may be unavailable in extension pages; accessing it at
// script top level would throw and kill the whole page at load time.
function defaultGetMessage(key, subs) {
  try {
    if (typeof chrome !== 'undefined' && chrome.i18n && typeof chrome.i18n.getMessage === 'function') {
      const msg = chrome.i18n.getMessage(key, subs);
      if (msg) return msg;
    }
  } catch (e) {}
  return key;
}
let getMessage = defaultGetMessage;

async function initI18n() {
  let uiLanguage = '';
  try {
    const items = await chrome.storage.sync.get({ uiLanguage: '' });
    uiLanguage = items.uiLanguage;
  } catch (e) { /* storage unavailable; use browser default */ }
  if (uiLanguage) {
    try {
      const url = chrome.runtime.getURL('_locales/' + uiLanguage + '/messages.json');
      const resp = await fetch(url);
      const messages = await resp.json();
      getMessage = function(key, subs) {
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
        return defaultGetMessage(key, subs);
      };
    } catch(e) { /* fall back to browser default */ }
  }
}

let languageCodes;

function buildLanguageCodes() {
  languageCodes = [
    {name: getMessage("lang_arabic"), code:"ar"},
    {name: getMessage("lang_english"), code:"en"},
    {name: getMessage("lang_chinese"), code:"zh"},
    {name: getMessage("lang_japanese"), code:"ja"},
    {name: getMessage("lang_korean"), code:"ko"},
    {name: getMessage("lang_french"), code:"fr"},
    {name: getMessage("lang_italian"), code:"it"},
    {name: getMessage("lang_spanish"), code:"es"},
    {name: getMessage("lang_russian"), code:"ru"},
    {name: getMessage("lang_portuguese"), code:"pt"},
    {name: getMessage("lang_indonesian"), code:"id"},
    {name: getMessage("lang_vietnamese"), code:"vi"},
    {name: getMessage("lang_thai"), code:"th"},
    {name: getMessage("lang_malay"), code:"ms"},
    {name: getMessage("lang_hindi"), code:"hi"},
    {name: getMessage("lang_bengali"), code:"bn"},
    {name: getMessage("lang_urdu"), code:"ur"},
    {name: getMessage("lang_persian"), code:"fa"},
    {name: getMessage("lang_turkish"), code:"tr"},
    {name: getMessage("lang_german"), code:"de"},
    {name: getMessage("lang_tamil"), code:"ta"},
    {name: getMessage("lang_telugu"), code:"te"},
    {name: getMessage("lang_marathi"), code:"mr"},
    {name: getMessage("lang_gujarati"), code:"gu"},
    {name: getMessage("lang_kannada"), code:"kn"},
    {name: getMessage("lang_malayalam"), code:"ml"},
    {name: getMessage("lang_punjabi"), code:"pa"},
    {name: getMessage("lang_nepali"), code:"ne"},
    {name: getMessage("lang_sinhala"), code:"si"},
    {name: getMessage("lang_hebrew"), code:"he"},
    {name: getMessage("lang_swahili"), code:"sw"},
    {name: getMessage("lang_amharic"), code:"am"},
    {name: getMessage("lang_hausa"), code:"ha"},
    {name: getMessage("lang_yoruba"), code:"yo"},
    {name: getMessage("lang_zulu"), code:"zu"},
    {name: getMessage("lang_afrikaans"), code:"af"},
    {name: getMessage("lang_dutch"), code:"nl"},
    {name: getMessage("lang_polish"), code:"pl"},
    {name: getMessage("lang_ukrainian"), code:"uk"},
    {name: getMessage("lang_romanian"), code:"ro"},
    {name: getMessage("lang_greek"), code:"el"},
    {name: getMessage("lang_czech"), code:"cs"},
    {name: getMessage("lang_swedish"), code:"sv"},
    {name: getMessage("lang_danish"), code:"da"},
    {name: getMessage("lang_norwegian"), code:"no"},
    {name: getMessage("lang_finnish"), code:"fi"},
    {name: getMessage("lang_hungarian"), code:"hu"},
    {name: getMessage("lang_serbian"), code:"sr"},
    {name: getMessage("lang_croatian"), code:"hr"},
    {name: getMessage("lang_slovak"), code:"sk"},
    {name: getMessage("lang_slovenian"), code:"sl"},
    {name: getMessage("lang_bulgarian"), code:"bg"},
    {name: getMessage("lang_macedonian"), code:"mk"},
    {name: getMessage("lang_albanian"), code:"sq"},
    {name: getMessage("lang_bosnian"), code:"bs"},
    {name: getMessage("lang_lithuanian"), code:"lt"},
    {name: getMessage("lang_latvian"), code:"lv"},
    {name: getMessage("lang_estonian"), code:"et"},
    {name: getMessage("lang_icelandic"), code:"is"},
    {name: getMessage("lang_irish"), code:"ga"},
    {name: getMessage("lang_welsh"), code:"cy"},
    {name: getMessage("lang_catalan"), code:"ca"},
    {name: getMessage("lang_galician"), code:"gl"},
    {name: getMessage("lang_basque"), code:"eu"},
    {name: getMessage("lang_maltese"), code:"mt"},
    {name: getMessage("lang_azerbaijani"), code:"az"},
    {name: getMessage("lang_kazakh"), code:"kk"},
    {name: getMessage("lang_uzbek"), code:"uz"},
    {name: getMessage("lang_kyrgyz"), code:"ky"},
    {name: getMessage("lang_tajik"), code:"tg"},
    {name: getMessage("lang_mongolian"), code:"mn"},
    {name: getMessage("lang_armenian"), code:"hy"},
    {name: getMessage("lang_georgian"), code:"ka"},
    {name: getMessage("lang_khmer"), code:"km"},
    {name: getMessage("lang_lao"), code:"lo"},
    {name: getMessage("lang_burmese"), code:"my"},
    {name: getMessage("lang_filipino"), code:"tl"},
    {name: getMessage("lang_javanese"), code:"jv"},
    {name: getMessage("lang_sundanese"), code:"su"},
    {name: getMessage("lang_yiddish"), code:"yi"},
    {name: getMessage("lang_pashto"), code:"ps"},
    {name: getMessage("lang_kurdish"), code:"ku"},
    {name: getMessage("lang_sindhi"), code:"sd"},
    {name: getMessage("lang_uyghur"), code:"ug"},
    {name: getMessage("lang_auto"), code:"auto"}
  ];
}

function save() {
  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.sync) {
    alert('当前浏览器不支持扩展存储，无法保存设置。');
    return;
  }
  const URL = document.getElementById("serverURL").value;
  const pickingWay = document.getElementById("pickingWay").selectedOptions[0].value;
  const useCanvas = document.getElementById("useCanvas").checked;
  const useCORS = document.getElementById("useCORS").checked;
  const renderTextInFrontend = document.getElementById("renderTextInFrontend").checked;
  const screenCaptureOverlay = document.getElementById("screenCaptureOverlay").checked;
  const renderTextCSS = document.getElementById("renderTextCSS").value;
  const textRenderMode = document.getElementById("textRenderMode").value;
  const minFontSize = parseInt(document.getElementById("minFontSize").value) || 14;
  const imagetransInstanceDisplayName = document.getElementById("imagetransInstanceInput").value;
  const password = document.getElementById("imagetransPasswordInput").value;
  const sourceLang = document.getElementById("sourceLangSelect").selectedOptions[0].value;
  const targetLang = document.getElementById("targetLangSelect").selectedOptions[0].value;
  const useOpenAI = document.getElementById("useOpenAI").checked;
  const openaiURL = document.getElementById("openaiURL").value;
  const openaiKey = document.getElementById("openaiKey").value;
  const openaiModel = document.getElementById("openaiModel").value;
  const openaiPrompt = document.getElementById("openaiPrompt").value;
  const openaiExtraParams = document.getElementById("openaiExtraParams").value.trim();
  const ocrMethod = document.getElementById("ocrMethod").value;
  const translationMode = document.getElementById("translationMode").value;
  const defaultPresetTranslation = document.getElementById("defaultPresetTranslation").value;
  const useYOLODetection = document.getElementById("useYOLODetection").checked;
  const useYOLOForJapanese = document.getElementById("useYOLOForJapanese").checked;
  const paddleDetModel = document.getElementById("paddleDetModel").value;
  const paddleRecModel = document.getElementById("paddleRecModel").value;
  const paddleExecutionProvider = document.getElementById("paddleExecutionProvider").value;
  const paddleOCRParams = document.getElementById("paddleOCRParams").value.trim();
  const xSpacing = parseInt(document.getElementById("xSpacing").value) || 15;
  const ySpacing = parseInt(document.getElementById("ySpacing").value) || 15;
  const layoutAnalysis = document.getElementById("layoutAnalysis").checked;
  const layoutAnalysisMethod = document.getElementById("layoutAnalysisMethod").value;
  const sendRequestsViaBackground = document.getElementById("sendRequestsViaBackground").checked;
  const addPinyinToSource = document.getElementById("addPinyinToSource").checked;
  const addFuriganaToSource = document.getElementById("addFuriganaToSource").checked;
  const showFloatingButton = document.getElementById("showFloatingButton").checked;
  const floatingBtnAction = document.getElementById("floatingBtnAction").value;
  const screenCaptureInstantOCR = document.getElementById("screenCaptureInstantOCR").checked;
  const uiLanguage = document.getElementById("uiLanguage").value;
  const saveTranslationResult = document.getElementById("saveTranslationResult").checked;
  const useTranslationCache = document.getElementById("useTranslationCache").checked;
  const autoScroll = document.getElementById("autoScroll").checked;
  const textRepairMode = document.getElementById("textRepairMode").value;

  // PaddleOCR requires a specific language; "auto" is not supported.
  var usingPaddleOCR = translationMode === "local" || (useOpenAI && ocrMethod === "paddleocr");
  if (usingPaddleOCR && (sourceLang === "auto" || targetLang === "auto")) {
    alert(getMessage("options_langpair_hint"));
    return;
  }

  chrome.storage.sync.set({
    setupDone: true,
    serverURL: URL,
    pickingWay: pickingWay,
    useCanvas: useCanvas,
    useCORS: useCORS,
    renderTextInFrontend: renderTextInFrontend,
    screenCaptureOverlay: screenCaptureOverlay,
    renderTextCSS: renderTextCSS,
    textRenderMode: textRenderMode,
    minFontSize: minFontSize,
    displayName: imagetransInstanceDisplayName,
    password: password,
    sourceLang: sourceLang,
    targetLang: targetLang,
    useOpenAI: useOpenAI,
    openaiURL: openaiURL,
    openaiKey: openaiKey,
    openaiModel: openaiModel,
    openaiPrompt: openaiPrompt,
    openaiExtraParams: openaiExtraParams,
    ocrMethod: ocrMethod,
    translationMode: translationMode,
    defaultPresetTranslation: defaultPresetTranslation,
    useYOLODetection: useYOLODetection,
    useYOLOForJapanese: useYOLOForJapanese,
    paddleDetModel: paddleDetModel,
    paddleRecModel: paddleRecModel,
    paddleExecutionProvider: paddleExecutionProvider,
    paddleOCRParams: paddleOCRParams,
    sendRequestsViaBackground: sendRequestsViaBackground,
    addPinyinToSource: addPinyinToSource,
    addFuriganaToSource: addFuriganaToSource,
    showFloatingButton: showFloatingButton,
    floatingBtnAction: floatingBtnAction,
    screenCaptureInstantOCR: screenCaptureInstantOCR,
    xSpacing: xSpacing,
    ySpacing: ySpacing,
    layoutAnalysis: layoutAnalysis,
    layoutAnalysisMethod: layoutAnalysisMethod,
    uiLanguage: uiLanguage,
    saveTranslationResult: saveTranslationResult,
    useTranslationCache: useTranslationCache,
    autoScroll: autoScroll,
    textRepairMode: textRepairMode
  }, function() {
    alert(getMessage("alert_saved"));
    chrome.runtime.sendMessage({action: "updateCORSStatus", enabled: useCORS});
  });
}

function load() {
  chrome.storage.sync.get({
    serverURL: 'https://local.basiccat.org:51043',
    pickingWay: '1',
    useCanvas: true,
    useCORS: true,
    renderTextInFrontend: false,
    screenCaptureOverlay: false,
    renderTextCSS: 'text-align: center;\nborder-radius: 10%;',
    textRenderMode: 'dom',
    minFontSize: 14,
    displayName: "",
    password:"",
    sourceLang:"auto",
    targetLang:"auto",
    useOpenAI: false,
    openaiURL: 'https://api.deepseek.com/v1',
    openaiKey: '',
    openaiModel: 'deepseek-v4-flash',
    openaiPrompt: DEFAULT_OPENAI_PROMPT,
    openaiExtraParams: DEFAULT_OPENAI_EXTRA_PARAMS,
    ocrMethod: 'paddleocr',
    translationMode: 'imagetrans',
    defaultPresetTranslation: 'glm4flash',
    useYOLODetection: false,
    useYOLOForJapanese: true,
    paddleDetModel: 'small',
    paddleRecModel: 'tiny',
    paddleExecutionProvider: 'webgpu',
    paddleOCRParams: PADDLE_OCR_DEFAULT_PARAMS,
    xSpacing: 15,
    ySpacing: 15,
    layoutAnalysis: true,
    layoutAnalysisMethod: 'heuristic',
    sendRequestsViaBackground: false,
    addPinyinToSource: false,
    addFuriganaToSource: false,
    showFloatingButton: false,
    floatingBtnAction: 'translate',
    screenCaptureInstantOCR: false,
    uiLanguage: '',
    saveTranslationResult: false,
    useTranslationCache: false,
    autoScroll: false,
    textRepairMode: 'white'
  }, function(items) {
    if (items.serverURL) {
        document.getElementById("serverURL").value = items.serverURL;
    }else{
        document.getElementById("serverURL").value = 'https://local.basiccat.org:51043';
    }
    if (items.pickingWay) {
      if (items.pickingWay === "0") {
        document.getElementById("pickingWay").selectedIndex = 0;
      }else{
        document.getElementById("pickingWay").selectedIndex = 1;
      }
    }else{
      document.getElementById("pickingWay").selectedIndex = 1;
    }
    console.log(items);
    if (items.sourceLang) {
      let sourceSelect = document.getElementById("sourceLangSelect");
      setSelectedLang(sourceSelect, items.sourceLang);
    }
    if (items.targetLang) {
      let targetSelect = document.getElementById("targetLangSelect");
      setSelectedLang(targetSelect, items.targetLang);
    }
    document.getElementById("useCanvas").checked = items.useCanvas;
    document.getElementById("useCORS").checked = items.useCORS;
    document.getElementById("renderTextInFrontend").checked = items.renderTextInFrontend;
    document.getElementById("screenCaptureOverlay").checked = items.screenCaptureOverlay;
    document.getElementById("renderTextCSS").value = items.renderTextCSS || '';
    document.getElementById("textRenderMode").value = items.textRenderMode || 'dom';
    document.getElementById("minFontSize").value = items.minFontSize !== undefined ? items.minFontSize : 14;
    document.getElementById("imagetransInstanceInput").value = items.displayName;
    document.getElementById("imagetransPasswordInput").value = items.password;
    document.getElementById("useOpenAI").checked = items.useOpenAI;
    document.getElementById("openaiURL").value = items.openaiURL;
    document.getElementById("openaiKey").value = items.openaiKey;
    document.getElementById("openaiModel").value = items.openaiModel;
    document.getElementById("openaiPrompt").value = items.openaiPrompt;
    document.getElementById("openaiExtraParams").value = items.openaiExtraParams || '';
    if (items.ocrMethod) {
      document.getElementById("ocrMethod").value = items.ocrMethod;
    }
    if (items.translationMode) {
      document.getElementById("translationMode").value = items.translationMode;
    }
    if (items.defaultPresetTranslation) {
      document.getElementById("defaultPresetTranslation").value = items.defaultPresetTranslation;
    }
    document.getElementById("useYOLODetection").checked = items.useYOLODetection;
    document.getElementById("useYOLOForJapanese").checked = items.useYOLOForJapanese;
    if (items.paddleDetModel) {
      document.getElementById("paddleDetModel").value = items.paddleDetModel;
    }
    if (items.paddleRecModel) {
      document.getElementById("paddleRecModel").value = items.paddleRecModel;
    }
    document.getElementById("paddleOCRParams").value = items.paddleOCRParams || PADDLE_OCR_DEFAULT_PARAMS;
    document.getElementById("paddleExecutionProvider").value = items.paddleExecutionProvider || 'webgpu';
    document.getElementById("xSpacing").value = items.xSpacing;
    document.getElementById("ySpacing").value = items.ySpacing;
    document.getElementById("layoutAnalysis").checked = items.layoutAnalysis === true;
    document.getElementById("layoutAnalysisMethod").value = items.layoutAnalysisMethod || 'heuristic';
    if (items.uiLanguage) {
      document.getElementById("uiLanguage").value = items.uiLanguage;
    }
    document.getElementById("sendRequestsViaBackground").checked = items.sendRequestsViaBackground;
    document.getElementById("addPinyinToSource").checked = items.addPinyinToSource;
    document.getElementById("addFuriganaToSource").checked = items.addFuriganaToSource;
    document.getElementById("showFloatingButton").checked = items.showFloatingButton;
    document.getElementById("floatingBtnAction").value = items.floatingBtnAction || 'translate';
    document.getElementById("screenCaptureInstantOCR").checked = items.screenCaptureInstantOCR;
    document.getElementById("saveTranslationResult").checked = items.saveTranslationResult;
    document.getElementById("useTranslationCache").checked = items.useTranslationCache;
    document.getElementById("autoScroll").checked = items.autoScroll;
    document.getElementById("textRepairMode").value = items.textRepairMode || 'white';
    document.getElementById("ocrMethodSection").style.display = items.useOpenAI ? 'block' : 'none';
  });
}

function loadLanguageCodes(){
  let sourceSelect = document.getElementById("sourceLangSelect");
  let targetSelect = document.getElementById("targetLangSelect");
  languageCodes.forEach(lang => {
    let option1 = new Option(lang.name,lang.code);
    sourceSelect.appendChild(option1);
    let option2 = new Option(lang.name,lang.code);
    targetSelect.appendChild(option2);
  });
  setSelectedLang(sourceSelect,"auto");
  setSelectedLang(targetSelect,"auto");
}

function setSelectedLang(targetSelect,targetLang) {
  for (let index = 0; index < targetSelect.options.length; index++) {
    const option = targetSelect.options[index];
    console.log(option);
    if (option.value === targetLang) {
      targetSelect.selectedIndex = index;
      return;
    }
  }
}

function applyI18n() {
  document.title = getMessage("options_title");
  var elements = document.querySelectorAll('[data-i18n]');
  for (var i = 0; i < elements.length; i++) {
    var el = elements[i];
    var key = el.getAttribute('data-i18n');
    if (key) {
      if (el.tagName === 'TITLE') continue;
      el.textContent = getMessage(key);
    }
  }
}

window.onload = async function (){
  try { await initI18n(); } catch(e) { console.error(e); }
  buildLanguageCodes();
  applyI18n();
  loadLanguageCodes();
  try { load(); } catch(e) { console.error(e); }
  document.getElementById("saveButton").addEventListener("click",function(){
    save();
  })
  document.getElementById("viewCacheButton").addEventListener("click",function(){
    chrome.tabs.create({url: chrome.runtime.getURL("cache.html")});
  })
  document.getElementById("resetButton").addEventListener("click",function(){
    if (!confirm(getMessage("options_reset_confirm"))) return;
    chrome.storage.sync.clear(function(){
      chrome.runtime.sendMessage({action: "updateCORSStatus", enabled: true}, function(){});
      alert(getMessage("alert_reset_done"));
      window.location.reload();
    });
  })
  document.getElementById("publicServerButton").addEventListener("click",function(){
    document.getElementById("serverURL").value = "https://service.basiccat.org:51043";
  })
  document.getElementById("localServerButton").addEventListener("click",function(){
    document.getElementById("serverURL").value = "https://local.basiccat.org:51043";
  })
  document.getElementById("checkInstanceButton").addEventListener("click",function(){
    let serverURL = document.getElementById("serverURL").value;
    if (serverURL) {
      window.open(serverURL + "/list");
    }else{
      alert(getMessage("alert_server_url_not_set"));
      window.open("https://local.basiccat.org:51043/list");
    }
  })
  document.getElementById("useOpenAI").addEventListener("change",function(){
    if (this.checked) {
      document.getElementById("renderTextInFrontend").checked = true;
      document.getElementById("ocrMethodSection").style.display = 'block';
    } else {
      document.getElementById("ocrMethodSection").style.display = 'none';
    }
  })
  document.getElementById("cssPresetDefault").addEventListener("click",function(){
    document.getElementById("renderTextCSS").value = 'text-align: center;\nborder-radius: 10%;';
  })
  document.getElementById("cssPresetCenter").addEventListener("click",function(){
    document.getElementById("renderTextCSS").value = 'text-align: center;';
  })
  document.getElementById("cssPresetCenterBold").addEventListener("click",function(){
    document.getElementById("renderTextCSS").value = 'text-align: center;\nfont-weight: bold;';
  })
  document.getElementById("cssPresetRounded").addEventListener("click",function(){
    document.getElementById("renderTextCSS").value = 'text-align: center;\nborder-radius: 8px;';
  })
  document.getElementById("cssPresetUppercase").addEventListener("click",function(){
    document.getElementById("renderTextCSS").value = 'text-align: center;\ntext-transform: uppercase;';
  })
  document.getElementById("cssPresetRoundedUppercase").addEventListener("click",function(){
    document.getElementById("renderTextCSS").value = 'text-align: center;\nborder-radius: 8px;\ntext-transform: uppercase;';
  })
  document.getElementById("cssPresetVertical").addEventListener("click",function(){
    document.getElementById("renderTextCSS").value = 'writing-mode: vertical-rl;\ntext-align: start;';
  })
  document.getElementById("cssPresetRTL").addEventListener("click",function(){
    document.getElementById("renderTextCSS").value = 'direction: rtl;\ntext-align: start;';
  })
  document.getElementById("cssPresetStroke").addEventListener("click",function(){
    document.getElementById("renderTextCSS").value = 'text-align: center;\ncolor: #000000;\ntext-shadow: -1px 0 0 #FFFFFF, 1px 0 0 #FFFFFF, 0 -1px 0 #FFFFFF, 0 1px 0 #FFFFFF, -1px -1px 0 #FFFFFF, 1px -1px 0 #FFFFFF, -1px 1px 0 #FFFFFF, 1px 1px 0 #FFFFFF, -2px 0 0 #FFFFFF, 2px 0 0 #FFFFFF, 0 -2px 0 #FFFFFF, 0 2px 0 #FFFFFF, -2px -2px 0 #FFFFFF, 2px -2px 0 #FFFFFF, -2px 2px 0 #FFFFFF, 2px 2px 0 #FFFFFF, -3px 0 0 #FFFFFF, 3px 0 0 #FFFFFF, 0 -3px 0 #FFFFFF, 0 3px 0 #FFFFFF, -3px -3px 0 #FFFFFF, 3px -3px 0 #FFFFFF, -3px 3px 0 #FFFFFF, 3px 3px 0 #FFFFFF;';
  })
  document.getElementById("cssPresetVCenter").addEventListener("click",function(){
    document.getElementById("renderTextCSS").value = 'text-align: center;\nborder-radius: 10%;\ndisplay: flex;\nalign-items: center;\njustify-content: center;';
  })
}
