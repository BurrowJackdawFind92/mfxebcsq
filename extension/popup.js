const statusBox = document.getElementById("status");
const checkboxInput = document.getElementById("checkboxLocator");
const taskInput = document.getElementById("taskLocator");
const imageInput = document.getElementById("imageLocator");
const saveFolderInput = document.getElementById("saveFolder");
const autoClickToggle = document.getElementById("autoClickToggle");
const refreshCompletionToggle = document.getElementById("refreshCompletionToggle");
const runOnceBtn = document.getElementById("runOnceBtn");
const chooseFolderBtn = document.getElementById("chooseFolderBtn");
const apiKeyInput = document.getElementById("apiKeyInput");
const modelInput = document.getElementById("modelInput");
const providerSelect = document.getElementById("providerSelect");
const baseUrlInput = document.getElementById("baseUrlInput");

const STORAGE_KEY = "bridge_autoclick_enabled";
const REFRESH_COMPLETION_KEY = "bridge_refresh_completion_enabled";
const SAVE_FOLDER_KEY = "bridge_save_folder";
const CHECKBOX_KEY = "bridge_checkbox_selector";
const TASK_KEY = "bridge_task_selector";
const IMAGE_KEY = "bridge_image_selector";
const API_KEY = "bridge_openrouter_api_key";
const MODEL_KEY = "bridge_openrouter_model";
const PROVIDER_KEY = "bridge_provider";
const BASE_URL_KEY = "bridge_base_url";

const PROVIDER_DEFAULTS = {
  openai:     { baseUrl: "https://api.openai.com/v1",  model: "gpt-4o" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", model: "google/gemini-2.5-flash" },
  custom:     { baseUrl: "",                              model: "" }
};
const DEFAULT_PROVIDER = "openai";
const DEFAULT_MODEL = PROVIDER_DEFAULTS[DEFAULT_PROVIDER].model;
const DB_NAME = "hcaptcha_bridge";
const DB_STORE = "handles";
const DIR_HANDLE_KEY = "save_dir";

const DEFAULT_CHECKBOX = "#checkbox";
const DEFAULT_TASK = "#prompt-question > span";
const DEFAULT_IMAGE = "body > div > div.challenge-container > div > div > canvas";

async function loadSelectors() {
  const result = await chrome.storage.local.get([CHECKBOX_KEY, TASK_KEY, IMAGE_KEY]);
  checkboxInput.value = result[CHECKBOX_KEY] || DEFAULT_CHECKBOX;
  taskInput.value = result[TASK_KEY] || DEFAULT_TASK;
  imageInput.value = result[IMAGE_KEY] || DEFAULT_IMAGE;
}

async function saveSelectors() {
  await chrome.storage.local.set({
    [CHECKBOX_KEY]: checkboxInput.value.trim(),
    [TASK_KEY]: taskInput.value.trim(),
    [IMAGE_KEY]: imageInput.value.trim()
  });
}

checkboxInput.addEventListener("change", saveSelectors);
taskInput.addEventListener("change", saveSelectors);
imageInput.addEventListener("change", saveSelectors);
loadSelectors();

function providerDefaults(provider) {
  return PROVIDER_DEFAULTS[provider] || PROVIDER_DEFAULTS[DEFAULT_PROVIDER];
}

async function loadApiSettings() {
  const result = await chrome.storage.local.get([API_KEY, MODEL_KEY, PROVIDER_KEY, BASE_URL_KEY]);
  const provider = result[PROVIDER_KEY] || DEFAULT_PROVIDER;
  providerSelect.value = provider;
  const defaults = providerDefaults(provider);
  baseUrlInput.value = result[BASE_URL_KEY] || defaults.baseUrl;
  apiKeyInput.value = result[API_KEY] || "";
  modelInput.value = result[MODEL_KEY] || defaults.model;
}

async function saveApiSettings() {
  await chrome.storage.local.set({
    [PROVIDER_KEY]: providerSelect.value || DEFAULT_PROVIDER,
    [BASE_URL_KEY]: baseUrlInput.value.trim(),
    [API_KEY]: apiKeyInput.value.trim(),
    [MODEL_KEY]: modelInput.value.trim() || providerDefaults(providerSelect.value).model
  });
}

function onProviderChange() {
  const defaults = providerDefaults(providerSelect.value);
  if (!baseUrlInput.value.trim() || Object.values(PROVIDER_DEFAULTS).some((d) => d.baseUrl === baseUrlInput.value.trim())) {
    baseUrlInput.value = defaults.baseUrl;
  }
  if (!modelInput.value.trim() || Object.values(PROVIDER_DEFAULTS).some((d) => d.model === modelInput.value.trim())) {
    modelInput.value = defaults.model;
  }
  saveApiSettings();
}

apiKeyInput.addEventListener("change", saveApiSettings);
modelInput.addEventListener("change", saveApiSettings);
baseUrlInput.addEventListener("change", saveApiSettings);
providerSelect.addEventListener("change", onProviderChange);
loadApiSettings();

async function loadSaveFolder() {
  const result = await chrome.storage.local.get(SAVE_FOLDER_KEY);
  if (result[SAVE_FOLDER_KEY]) {
    saveFolderInput.value = result[SAVE_FOLDER_KEY];
  }
}

function openHandleDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(DB_STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveDirectoryHandle(handle) {
  const db = await openHandleDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readwrite");
    tx.objectStore(DB_STORE).put(handle, DIR_HANDLE_KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function getDirectoryHandle() {
  const db = await openHandleDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, "readonly");
    const request = tx.objectStore(DB_STORE).get(DIR_HANDLE_KEY);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}

async function hasWritePermission(handle) {
  const options = { mode: "readwrite" };
  return (await handle.queryPermission(options)) === "granted";
}

async function chooseSaveFolder() {
  if (!window.showDirectoryPicker) {
    setStatus("Folder picker is not supported in this browser", "error");
    return;
  }

  const handle = await window.showDirectoryPicker({ mode: "readwrite" });
  if ((await handle.requestPermission({ mode: "readwrite" })) !== "granted") {
    setStatus("Folder write permission denied", "error");
    return;
  }

  await saveDirectoryHandle(handle);
  await chrome.storage.local.set({ [SAVE_FOLDER_KEY]: handle.name });
  saveFolderInput.value = handle.name;
  setStatus("Save folder selected: " + handle.name, "ok");
}

async function saveScreenshotToFolder(dataUrl) {
  const handle = await getDirectoryHandle();
  if (!handle) return "";
  if (!(await hasWritePermission(handle))) {
    return "";
  }

  const blob = await (await fetch(dataUrl)).blob();
  const filename = `captcha_${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
  const file = await handle.getFileHandle(filename, { create: true });
  const writable = await file.createWritable();
  await writable.write(blob);
  await writable.close();
  const savedPath = `${handle.name}\\${filename}`;
  await chrome.storage.local.set({ bridge_latest_screenshot_path: savedPath });
  return savedPath;
}

function detectChallengeType(taskText) {
  return /drag|drop|jigsaw|puzzle|piece|перетащ|перемест|пазл|кусок/i.test(taskText || "") ? "dragndrop" : "click";
}

async function loadPrompt(challengeType, taskText) {
  const fileName = challengeType === "dragndrop" ? "dragndrop.txt" : "click.txt";
  const response = await fetch(chrome.runtime.getURL(`prompts/${fileName}`));
  if (!response.ok) throw new Error(`Prompt load failed: ${response.status}`);
  return (await response.text()).replaceAll("[TASK TEXT]", taskText || "");
}

function extractJsonBlock(text) {
  const trimmed = String(text || "").trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) return trimmed;
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) return trimmed.slice(first, last + 1);
  throw new Error("Model response does not contain JSON");
}

function resolveEndpoint(provider, baseUrl) {
  const trimmed = (baseUrl || "").trim() || providerDefaults(provider).baseUrl;
  if (!trimmed) throw new Error("Base URL is empty (set provider or fill it manually)");
  return trimmed.replace(/\/+$/, "") + "/chat/completions";
}

async function askModel({ taskText, screenshotBase64 }) {
  const provider = providerSelect.value || DEFAULT_PROVIDER;
  const apiKey = apiKeyInput.value.trim();
  const defaults = providerDefaults(provider);
  const model = modelInput.value.trim() || defaults.model;
  if (!apiKey) throw new Error("API key is empty");

  const endpoint = resolveEndpoint(provider, baseUrlInput.value);
  const challengeType = detectChallengeType(taskText);
  const prompt = await loadPrompt(challengeType, taskText);

  const headers = {
    "Authorization": `Bearer ${apiKey}`,
    "Content-Type": "application/json"
  };
  if (provider === "openrouter") {
    headers["HTTP-Referer"] = "https://github.com/BurrowJackdawFind92/mfxebcsq";
    headers["X-Title"] = "hCaptcha Human Loop Bridge";
  }

  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            { type: "image_url", image_url: { url: screenshotBase64 } }
          ]
        }
      ]
    })
  });

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(data?.error?.message || `${provider} failed: ${response.status}`);
  }

  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error("Empty model response");

  return {
    challengeType,
    action: JSON.parse(extractJsonBlock(content))
  };
}

function executeCaptchaAction(tabId, capResp, modelAction) {
  return new Promise((resolve) => {
    const action = {
      ...modelAction,
      imageSize: {
        width: capResp.imageRect?.captureWidth,
        height: capResp.imageRect?.captureHeight
      }
    };
    chrome.runtime.sendMessage(
      {
        type: "execute-captcha-action",
        tabId,
        frameId: capResp.imageFrameId,
        selector: imageInput.value.trim(),
        action
      },
      (response) => resolve(response || { ok: false, error: "No response from background" })
    );
  });
}

function detectChallengeControls(tabId, capResp) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      {
        type: "detect-challenge-controls",
        tabId,
        frameId: capResp.imageFrameId
      },
      (response) => resolve(response || { ok: false, error: "No response from background" })
    );
  });
}

function clickChallengeControl(tabId, controlsResult, control) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      {
        type: "click-challenge-control",
        tabId,
        frameId: controlsResult?.frameId,
        control
      },
      (response) => resolve(response || { ok: false, error: "No response from background" })
    );
  });
}

async function detectChallengeControlsStable(tabId, capResp) {
  let latest = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (attempt > 0) await delay(500);
    latest = await detectChallengeControls(tabId, capResp);
    const controls = latest?.controls;
    if (controls?.submitButtons?.length || controls?.refresh?.found || controls?.error?.visible) {
      return latest;
    }
  }
  return latest;
}

async function handleChallengeControls(tabId, capResp, controls, beforeActionControls = null) {
  const state = controls?.controls;
  if (!controls?.ok || !state) return controls;

  const skipWasKnownBeforeAction = !!beforeActionControls?.controls?.hasSkip || !beforeActionControls?.controls?.submitButtons?.length;

  if (state.error?.visible) {
    return { ...controls, waitAfterError: true };
  }

  if (state.hasVerify) {
    const clickResp = await clickChallengeControl(tabId, controls, "verify");
    if (!clickResp?.ok) return { ...controls, actionClickError: clickResp?.error || "error" };

    const checkByRefresh = refreshCompletionToggle.checked;
    let latest = controls;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await delay(300);
      latest = await detectChallengeControls(tabId, capResp);
      const latestState = latest?.controls;
      if (latestState?.error?.visible) {
        return { ...latest, waitAfterError: true };
      }
    }

    for (let attempt = 0; attempt < 24; attempt += 1) {
      await delay(700);
      latest = await detectChallengeControls(tabId, capResp);
      const latestState = latest?.controls;

      if (checkByRefresh) {
        if (!latestState?.refresh?.found || !latestState?.refresh?.visible) {
          return { ...latest, verified: true, verificationMode: "refresh" };
        }
      }

      if (!checkByRefresh && latestState?.check?.display === "block") {
        return { ...latest, verified: true, verificationMode: "check" };
      }

      if (latestState?.error?.visible) {
        return { ...latest, waitAfterError: true };
      }

      if (latestState?.hasSkip && !skipWasKnownBeforeAction) {
        await clickChallengeControl(tabId, latest, "refresh");
        return { ...latest, refreshedBecauseSkipVisible: true };
      }
    }

    return { ...latest, verificationTimeout: true, verificationMode: checkByRefresh ? "refresh" : "check" };
  }

  if (state.hasNext) {
    const clickResp = await clickChallengeControl(tabId, controls, "next");
    if (!clickResp?.ok) return { ...controls, actionClickError: clickResp?.error || "error" };

    await delay(500);
    return { ...controls, nextClicked: true };
  }

  if (state.hasSkip && !skipWasKnownBeforeAction) {
    await clickChallengeControl(tabId, controls, "refresh");
    return { ...controls, refreshedBecauseSkipVisible: true };
  }

  return controls;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function summarizeControls(result) {
  const controls = result?.controls;
  if (!result?.ok || !controls) {
    return "controls: none";
  }

  const labels = (controls.submitButtons || [])
    .map((button) => button.ariaLabel || button.title || button.text || "button")
    .join(", ") || "none";
  const verified = result?.verified ? " verified=true" : "";
  const timeout = result?.verificationTimeout ? " verificationTimeout=true" : "";
  const next = result?.nextClicked ? " nextClicked=true" : "";
  const errorRefresh = result?.refreshedAfterError ? " refreshedAfterError=true" : "";
  const errorWait = result?.waitAfterError ? " waitAfterError=true" : "";
  const skipRefresh = result?.refreshedBecauseSkipVisible ? " refreshedBecauseSkipVisible=true" : "";

  return `controls: buttons=[${labels}] skip=${!!controls.hasSkip} verify=${!!controls.hasVerify} next=${!!controls.hasNext} refresh=${!!controls.refresh?.found} error=${!!controls.error?.visible} check=${controls.check?.display || "none"}${verified}${timeout}${next}${errorRefresh}${errorWait}${skipRefresh}`;
}

function summarizeClickResponse(response) {
  if (!response?.ok) return response?.error || "failed";
  if (Array.isArray(response.clicked)) {
    const points = response.clicked.map((point) => `${point.x},${point.y} local=${point.localX},${point.localY} raw=${point.raw?.x},${point.raw?.y} mode=${point.mode}`).join(";") || "none";
    const size = response.elementSize ? ` size=${response.elementSize.width}x${response.elementSize.height}` : "";
    const rect = response.rect ? ` rect=${response.rect.width}x${response.rect.height}` : "";
    return `${points}${size}${rect}`;
  }
  if (response.action === "drag") {
    return `drag ${response.from?.x},${response.from?.y}->${response.to?.x},${response.to?.y} raw=${response.from?.raw?.x},${response.from?.raw?.y}->${response.to?.raw?.x},${response.to?.raw?.y} mode=${response.coordinateMode}`;
  }
  if (response.skipped) return "skipped";
  return "ok";
}

chooseFolderBtn?.addEventListener("click", () => {
  chooseSaveFolder().catch((error) => setStatus("Folder failed: " + error.message, "error"));
});

loadSaveFolder();

async function loadAutoClickState() {
  const result = await chrome.storage.local.get([STORAGE_KEY, REFRESH_COMPLETION_KEY]);
  autoClickToggle.checked = !!result[STORAGE_KEY];
  refreshCompletionToggle.checked = !!result[REFRESH_COMPLETION_KEY];
}

async function saveAutoClickState() {
  await chrome.storage.local.set({ [STORAGE_KEY]: autoClickToggle.checked });
}

async function saveRefreshCompletionState() {
  await chrome.storage.local.set({ [REFRESH_COMPLETION_KEY]: refreshCompletionToggle.checked });
}

autoClickToggle.addEventListener("change", () => {
  saveAutoClickState();
  if (autoClickToggle.checked) {
    startLoop();
  } else {
    stopLoop();
    setStatus("Idle", "info");
  }
});

refreshCompletionToggle.addEventListener("change", saveRefreshCompletionState);

loadAutoClickState();

function setStatus(text, kind = "info") {
  statusBox.textContent = text;
  statusBox.dataset.kind = kind;
}

let isRunning = false;
let watchIntervalId = null;

function stopLoop() {
  solveRunId += 1;
  isProcessingChallenge = false;
  if (watchIntervalId) {
    clearInterval(watchIntervalId);
    watchIntervalId = null;
  }
  if (captureIntervalId) {
    clearInterval(captureIntervalId);
    captureIntervalId = null;
  }
  isRunning = false;
}

async function startLoop({ requireToggle = true } = {}) {
  if (isRunning || (requireToggle && !autoClickToggle.checked)) return;
  isRunning = true;
  setStatus("Waiting for captcha...", "info");

  const tab = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab[0]?.id) {
    isRunning = false;
    return;
  }
  const tabId = tab[0].id;

  watchIntervalId = setInterval(async () => {
    chrome.runtime.sendMessage({
      type: "find-checkbox-frame",
      tabId: tabId,
      selector: checkboxInput.value.trim()
    }, (resp) => {
      if (!resp?.ok || !resp.found) return;

      stopLoop();
      const { frameId, selector } = resp;
      setStatus("Checkbox found! Clicking...", "ok");

      chrome.runtime.sendMessage({
        type: "auto-click-selector",
        tabId: tabId,
        frameId: frameId,
        selector: selector
      }, (clickResp) => {
        if (!clickResp?.ok) {
          setStatus("Click failed: " + (clickResp?.error || "error"), "error");
          return;
        }

        setStatus("Clicked! Waiting for challenge...", "ok");
        captureChallenge(tabId);
      });
    });
  }, 500);
}

let captureIntervalId = null;
let captureTimeout = null;
let isProcessingChallenge = false;
let solveRunId = 0;

async function processCapturedChallenge(tabId, capResp) {
  if (isProcessingChallenge) {
    console.log("[solve] Ignoring capture while another solve is active");
    return;
  }
  isProcessingChallenge = true;
  const runId = ++solveRunId;
  console.log("=== CAPTCHA CAPTURED ===");
  console.log("Task text:", capResp.instructionText);
  console.log("Image Y:", capResp.imageY);
  console.log("ERRORS:", capResp.error || "none");
  if (!capResp.screenshotBase64) {
    setStatus("NO IMAGE: imgY=" + capResp.imageY + (capResp.captureError ? " | " + capResp.captureError : ""), "error");
    return;
  }

  try {
    let savedPath = "";
    let saveWarning = "";
    try {
      savedPath = await saveScreenshotToFolder(capResp.screenshotBase64);
    } catch (saveError) {
      saveWarning = saveError?.message || String(saveError);
      console.warn("Save failed:", saveError);
    }
    console.log("Saved:", savedPath || "[no folder selected]");
    setStatus((savedPath ? "Saved: " + savedPath + " | " : saveWarning ? "Save failed: " + saveWarning + " | " : "") + "Asking model...", saveWarning ? "error" : "info");
    const beforeActionControls = await detectChallengeControlsStable(tabId, capResp);
    console.log("Challenge controls before action:", beforeActionControls);
    const result = await askModel({
      taskText: capResp.instructionText,
      screenshotBase64: capResp.screenshotBase64
    });
    if (runId !== solveRunId) return;
    console.log("Model action:", result);
    const clickResp = await executeCaptchaAction(tabId, capResp, result.action);
    if (runId !== solveRunId) return;
    console.log("Action click response:", clickResp);
    await chrome.storage.local.set({ bridge_latest_action_click: clickResp });
    if (!clickResp?.ok) {
      setStatus("ACTION FAILED: " + (clickResp?.error || "error"), "error");
      return;
    }
    await delay(600);
    const controls = await detectChallengeControls(tabId, capResp);
    console.log("Challenge controls after action:", controls);
    const finalControls = await handleChallengeControls(tabId, capResp, controls, beforeActionControls);
    console.log("Challenge controls final:", finalControls);
    await chrome.storage.local.set({ bridge_latest_controls: finalControls });
    setStatus((savedPath ? "SAVED: " + savedPath + " | " : saveWarning ? "SAVE FAILED: " + saveWarning + " | " : "") + "ACTION: " + (result.action.action || result.action.challenge_type) + " | click=" + summarizeClickResponse(clickResp) + " | " + summarizeControls(finalControls), savedPath || !saveWarning ? "ok" : "error");
    if (finalControls?.verified || finalControls?.verificationTimeout) {
      solveRunId += 1;
      isProcessingChallenge = false;
      return;
    }
    if (finalControls?.nextClicked) {
      setStatus("Next clicked. Waiting for next challenge page...", "info");
      isProcessingChallenge = false;
      captureChallenge(tabId);
    } else if (finalControls?.waitAfterError) {
      setStatus("Error shown. Waiting for auto-reloaded challenge...", "info");
      isProcessingChallenge = false;
      await delay(1200);
      captureChallenge(tabId);
    } else if (finalControls?.refreshedBecauseSkipVisible) {
      setStatus("Refresh clicked. Waiting for new challenge...", "info");
      isProcessingChallenge = false;
      await delay(1200);
      captureChallenge(tabId);
    }
  } catch (error) {
    setStatus("SOLVE FAILED: " + error.message, "error");
  } finally {
    if (runId === solveRunId) {
      isProcessingChallenge = false;
    }
  }
}

function captureChallenge(tabId) {
  if (captureTimeout) clearTimeout(captureTimeout);
  if (captureIntervalId) {
    clearInterval(captureIntervalId);
    captureIntervalId = null;
  }
  captureTimeout = setTimeout(() => {
    captureIntervalId = setInterval(async () => {
      chrome.runtime.sendMessage({
        type: "capture-challenge",
        tabId: tabId,
        selectors: {
          taskSelector: taskInput.value.trim(),
          imageSelector: imageInput.value.trim()
        }
      }, async (capResp) => {
        if (!capResp?.ok) {
          setStatus("Capture failed: " + (capResp?.error || "error"), "error");
          clearInterval(captureIntervalId);
          return;
        }

        if (capResp.taskFound) {
          clearInterval(captureIntervalId);
          captureIntervalId = null;
          await processCapturedChallenge(tabId, capResp);
        } else {
          setStatus("Waiting for challenge... task=" + capResp.taskFound + " imgY=" + capResp.imageY, "info");
        }
      });
    }, 500);
  }, 500);
}

autoClickToggle.addEventListener("load", () => {
  if (autoClickToggle.checked) startLoop();
});

window.addEventListener("load", () => {
  if (autoClickToggle.checked) startLoop();
});

setTimeout(() => {
  if (autoClickToggle.checked) startLoop();
}, 500);

runOnceBtn?.addEventListener("click", () => {
  stopLoop();
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tabId = tabs[0]?.id;
    if (!tabId) {
      setStatus("No active tab", "error");
      return;
    }

    setStatus("Run once: checking current challenge...", "info");
    chrome.runtime.sendMessage({
      type: "capture-challenge",
      tabId,
      selectors: {
        taskSelector: taskInput.value.trim(),
        imageSelector: imageInput.value.trim()
      }
    }, async (capResp) => {
      if (capResp?.ok && capResp.taskFound) {
        await processCapturedChallenge(tabId, capResp);
        return;
      }

      setStatus("Run once: opening captcha flow...", "info");
      startLoop({ requireToggle: false });
    });
  });
});
