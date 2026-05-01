let latestCapture = null;

const BG_AUTO_CLICK_KEY = "bridge_autoclick_enabled";
const BG_REFRESH_COMPLETION_KEY = "bridge_refresh_completion_enabled";
const BG_TASK_KEY = "bridge_task_selector";
const BG_IMAGE_KEY = "bridge_image_selector";
const BG_API_KEY = "bridge_openrouter_api_key";
const BG_MODEL_KEY = "bridge_openrouter_model";
const BG_PROVIDER_KEY = "bridge_provider";
const BG_BASE_URL_KEY = "bridge_base_url";
const BG_DEFAULT_TASK = "#prompt-question > span";
const BG_DEFAULT_IMAGE = "body > div > div.challenge-container > div > div > canvas";

const BG_PROVIDER_DEFAULTS = {
  openai:     { baseUrl: "https://api.openai.com/v1",     model: "gpt-4o" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1",  model: "google/gemini-2.5-flash" },
  custom:     { baseUrl: "",                                model: "" }
};
const BG_DEFAULT_PROVIDER = "openai";
const BG_DEFAULT_MODEL = BG_PROVIDER_DEFAULTS[BG_DEFAULT_PROVIDER].model;

function bgProviderDefaults(provider) {
  return BG_PROVIDER_DEFAULTS[provider] || BG_PROVIDER_DEFAULTS[BG_DEFAULT_PROVIDER];
}

function bgResolveEndpoint(settings) {
  const provider = settings[BG_PROVIDER_KEY] || BG_DEFAULT_PROVIDER;
  const base = (settings[BG_BASE_URL_KEY] || "").trim() || bgProviderDefaults(provider).baseUrl;
  if (!base) throw new Error("Base URL is empty (configure provider in popup)");
  return { provider, endpoint: base.replace(/\/+$/, "") + "/chat/completions" };
}
let backgroundSolveActive = false;
let backgroundSolveRunId = 0;

async function cropDataUrl(dataUrl, rect) {
  const source = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const canvas = new OffscreenCanvas(rect.width, rect.height);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(
    source,
    rect.left,
    rect.top,
    rect.width,
    rect.height,
    0,
    0,
    rect.width,
    rect.height
  );
  const blob = await canvas.convertToBlob({ type: "image/png" });
  const b64 = await blobToBase64(blob);
  return `data:image/png;base64,${b64}`;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function captureChallengeFromTab(tab, rect) {
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  return cropDataUrl(dataUrl, rect);
}

function sendToTabWithInjection(tabId, message) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, async (resp) => {
      if (!chrome.runtime.lastError) {
        resolve(resp || { ok: false, error: "No response from content script" });
        return;
      }

      const err = chrome.runtime.lastError.message || "Unknown messaging error";
      if (!/Receiving end does not exist/i.test(err)) {
        resolve({ ok: false, error: err });
        return;
      }

      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ["content.js"]
        });

        chrome.tabs.sendMessage(tabId, message, (retryResp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(retryResp || { ok: false, error: "No response after reinject" });
        });
      } catch (injectError) {
        resolve({ ok: false, error: `Inject failed: ${String(injectError)}` });
      }
    });
  });
}

function openReviewWindow() {
  return chrome.windows.create({
    url: chrome.runtime.getURL("review.html"),
    type: "popup",
    width: 560,
    height: 860
  });
}

function sendToFrameWithInjection(tabId, frameId, message) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, { frameId }, async (resp) => {
      if (!chrome.runtime.lastError) {
        resolve(resp || { ok: false, error: "No response" });
        return;
      }

      const err = chrome.runtime.lastError.message || "Unknown messaging error";
      if (!/Receiving end does not exist/i.test(err)) {
        resolve({ ok: false, error: err });
        return;
      }

      try {
        await chrome.scripting.executeScript({
          target: { tabId, frameIds: [frameId] },
          files: ["content.js"]
        });

        chrome.tabs.sendMessage(tabId, message, { frameId }, (retryResp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
            return;
          }
          resolve(retryResp || { ok: false, error: "No response after reinject" });
        });
      } catch (injectError) {
        resolve({ ok: false, error: `Inject failed: ${String(injectError)}` });
      }
    });
  });
}

async function findSelectorInAllFrames(tabId, selector) {
  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  const probes = await Promise.all(
    frames.map(async (frame) => {
      const response = await sendToFrameWithInjection(tabId, frame.frameId, {
        type: "probe-selector",
        selector
      });

      return {
        frameId: frame.frameId,
        frameUrl: frame.url,
        response
      };
    })
  );

  const direct = probes.find((p) => p.response?.ok && p.response?.found && p.response?.clickViewport);
  if (direct) {
    return {
      frameId: direct.frameId,
      frameUrl: direct.frameUrl,
      selector,
      globalRect: direct.response.globalRect,
      clickViewport: direct.response.clickViewport
    };
  }

  const fallback = probes.find((p) => p.response?.ok && p.response?.found && p.response?.localRect);
  if (!fallback) {
    return null;
  }

  const host = await sendToFrameWithInjection(tabId, 0, {
    type: "find-iframe-rect-by-url",
    frameUrl: fallback.frameUrl
  });

  if (!host?.ok || !host?.found || !host?.rect) {
    return {
      frameId: fallback.frameId,
      frameUrl: fallback.frameUrl,
      selector,
      globalRect: null,
      clickViewport: null
    };
  }

  const local = fallback.response.localRect;
  const globalRect = {
    left: Math.round(host.rect.left + local.left),
    top: Math.round(host.rect.top + local.top),
    width: Math.round(local.width),
    height: Math.round(local.height)
  };

  return {
    frameId: fallback.frameId,
    frameUrl: fallback.frameUrl,
    selector,
    globalRect,
    clickViewport: {
      x: Math.round(globalRect.left + globalRect.width / 2),
      y: Math.round(globalRect.top + globalRect.height / 2)
    }
  };
}

async function findThreeSelectors(tabId, selectors) {
  const checkbox = await findSelectorInAllFrames(tabId, selectors.checkboxSelector);
  const task = await findSelectorInAllFrames(tabId, selectors.taskSelector);
  const image = await findSelectorInAllFrames(tabId, selectors.imageSelector);

  const result = {
    tabId,
    foundAt: Date.now(),
    checkbox,
    task,
    image
  };

  await chrome.storage.local.set({ bridge_selector_coords: result });
  return result;
}

const frameStorage = new Map();

function getBridgeFrameKey(tabId, frameId) {
  return `${tabId}:${frameId}`;
}

function upsertBridgeFrame(tabId, frameId, data) {
  const key = getBridgeFrameKey(tabId, frameId);
  frameStorage.set(key, { tabId, frameId, ...data, updatedAt: Date.now() });
}

function getBridgeFrame(tabId, frameId) {
  return frameStorage.get(getBridgeFrameKey(tabId, frameId));
}

function getBridgeFrameSnapshot(tabId) {
  return Array.from(frameStorage.values()).filter((f) => f.tabId === tabId);
}

function bgDelay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bgDetectChallengeType(taskText) {
  return /drag|drop|jigsaw|puzzle|piece|перетащ|перемест|пазл|кусок/i.test(taskText || "") ? "dragndrop" : "click";
}

function bgExtractJsonBlock(text) {
  const trimmed = String(text || "").trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) return trimmed;
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) return trimmed.slice(first, last + 1);
  throw new Error("Model response does not contain JSON");
}

async function bgLoadPrompt(challengeType, taskText) {
  const fileName = challengeType === "dragndrop" ? "dragndrop.txt" : "click.txt";
  const response = await fetch(chrome.runtime.getURL(`prompts/${fileName}`));
  if (!response.ok) throw new Error(`Prompt load failed: ${response.status}`);
  return (await response.text()).replaceAll("[TASK TEXT]", taskText || "");
}

async function bgAskModel(settings, taskText, screenshotBase64) {
  const apiKey = settings[BG_API_KEY] || "";
  if (!apiKey) throw new Error("API key is empty");
  const { provider, endpoint } = bgResolveEndpoint(settings);
  const model = settings[BG_MODEL_KEY] || bgProviderDefaults(provider).model;
  const challengeType = bgDetectChallengeType(taskText);
  const prompt = await bgLoadPrompt(challengeType, taskText);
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
      messages: [{ role: "user", content: [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: screenshotBase64 } }] }]
    })
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error?.message || `${provider} failed: ${response.status}`);
  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error("Empty model response");
  return JSON.parse(bgExtractJsonBlock(content));
}

async function bgCaptureChallenge(tabId, settings) {
  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  let taskFound = false;
  let instructionText = "";
  let imageFrameId = null;
  let imageRect = null;
  let imageY = -9999;
  const taskSelector = settings[BG_TASK_KEY] || BG_DEFAULT_TASK;
  const imageSelector = settings[BG_IMAGE_KEY] || BG_DEFAULT_IMAGE;
  for (const frame of frames) {
    const taskResp = await sendToFrameWithInjection(tabId, frame.frameId, { type: "probe-selector", selector: taskSelector });
    if (taskResp?.ok && taskResp.found) {
      taskFound = true;
      if (taskResp.text) instructionText = taskResp.text;
    }
    const imgResp = await sendToFrameWithInjection(tabId, frame.frameId, { type: "probe-selector", selector: imageSelector });
    if (imgResp?.found && imgResp.localRect) {
      const top = imgResp.localRect.top;
      if (top > imageY && top > -9000) {
        imageRect = imgResp.localRect;
        imageFrameId = frame.frameId;
        imageY = top;
      }
    }
  }
  let screenshotBase64 = "";
  if (imageFrameId !== null && imageY > -9000) {
    const capResp = await sendToFrameWithInjection(tabId, imageFrameId, { type: "capture-element", selector: imageSelector });
    if (capResp?.ok && capResp.dataUrl) screenshotBase64 = capResp.dataUrl;
  }
  return { ok: true, taskFound, instructionText, imageFrameId, imageRect, imageY, screenshotBase64 };
}

async function bgDetectControls(tabId, preferredFrameId) {
  const frames = await chrome.webNavigation.getAllFrames({ tabId });
  const orderedFrames = [...frames].sort((a, b) => a.frameId === preferredFrameId ? -1 : b.frameId === preferredFrameId ? 1 : 0);
  for (const frame of orderedFrames) {
    const response = await sendToFrameWithInjection(tabId, frame.frameId, { type: "detect-challenge-controls" });
    if (response?.ok && (response.submitButtons?.length || response.refresh?.found || response.error?.visible || response.check?.found)) {
      return { ok: true, frameId: frame.frameId, controls: response };
    }
  }
  return { ok: true, frameId: null, controls: null };
}

async function bgClickControl(tabId, controlsResult, control) {
  if (controlsResult?.frameId === null || controlsResult?.frameId === undefined) return { ok: false, error: "No frameId" };
  return sendToFrameWithInjection(tabId, controlsResult.frameId, { type: "click-challenge-control", control });
}

async function bgHandleControls(tabId, capResp, controls, settings) {
  const state = controls?.controls;
  if (!state) return controls;
  if (state.error?.visible) return { ...controls, waitAfterError: true };
  if (state.hasVerify) {
    const clickResp = await bgClickControl(tabId, controls, "verify");
    if (!clickResp?.ok) return { ...controls, actionClickError: clickResp?.error || "error" };
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await bgDelay(300);
      const latest = await bgDetectControls(tabId, capResp.imageFrameId);
      const latestState = latest?.controls;
      if (latestState?.error?.visible) return { ...latest, waitAfterError: true };
    }

    for (let attempt = 0; attempt < 24; attempt += 1) {
      await bgDelay(700);
      const latest = await bgDetectControls(tabId, capResp.imageFrameId);
      const latestState = latest?.controls;
      if (settings[BG_REFRESH_COMPLETION_KEY]) {
        if (!latestState?.refresh?.found || !latestState?.refresh?.visible) return { ...latest, verified: true };
      } else if (latestState?.check?.display === "block") {
        return { ...latest, verified: true };
      }
      if (latestState?.error?.visible) return { ...latest, waitAfterError: true };
    }
    return { ...controls, verificationTimeout: true };
  }
  if (state.hasNext) {
    const clickResp = await bgClickControl(tabId, controls, "next");
    if (!clickResp?.ok) return { ...controls, actionClickError: clickResp?.error || "error" };
    await bgDelay(500);
    return { ...controls, nextClicked: true };
  }
  if (state.hasSkip) {
    await bgClickControl(tabId, controls, "refresh");
    return { ...controls, refreshedBecauseSkipVisible: true };
  }
  return controls;
}

async function bgSolveOnce(tabId) {
  if (backgroundSolveActive) return;
  backgroundSolveActive = true;
  const runId = ++backgroundSolveRunId;
  try {
    const settings = await chrome.storage.local.get([BG_AUTO_CLICK_KEY, BG_REFRESH_COMPLETION_KEY, BG_TASK_KEY, BG_IMAGE_KEY, BG_API_KEY, BG_MODEL_KEY, BG_PROVIDER_KEY, BG_BASE_URL_KEY]);
    if (!settings[BG_AUTO_CLICK_KEY]) return;
    await chrome.storage.local.set({ bridge_bg_status: "waiting_challenge" });
    let capResp = null;
    for (let attempt = 0; attempt < 24; attempt += 1) {
      if (runId !== backgroundSolveRunId) return;
      if (attempt > 0) await bgDelay(500);
      capResp = await bgCaptureChallenge(tabId, settings);
      await chrome.storage.local.set({
        bridge_bg_status: `waiting_challenge attempt=${attempt + 1} task=${!!capResp.taskFound} image=${!!capResp.screenshotBase64}`
      });
      if (capResp.taskFound && capResp.screenshotBase64) break;
    }
    if (runId !== backgroundSolveRunId || !capResp.taskFound || !capResp.screenshotBase64) return;
    await chrome.storage.local.set({ bridge_latest_capture: capResp, bridge_bg_status: "asking_model" });
    const action = await bgAskModel(settings, capResp.instructionText, capResp.screenshotBase64);
    if (runId !== backgroundSolveRunId) return;
    const clickResp = await sendToFrameWithInjection(tabId, capResp.imageFrameId, { type: "execute-captcha-action", selector: settings[BG_IMAGE_KEY] || BG_DEFAULT_IMAGE, action });
    await chrome.storage.local.set({ bridge_latest_action_click: clickResp, bridge_bg_status: "clicked" });
    if (!clickResp?.ok) return;
    await bgDelay(600);
    const controls = await bgDetectControls(tabId, capResp.imageFrameId);
    const finalControls = await bgHandleControls(tabId, capResp, controls, settings);
    await chrome.storage.local.set({ bridge_latest_controls: finalControls });
    if (finalControls?.nextClicked || finalControls?.waitAfterError || finalControls?.refreshedBecauseSkipVisible) {
      backgroundSolveActive = false;
      await bgDelay(1200);
      bgSolveOnce(tabId);
    }
  } catch (error) {
    await chrome.storage.local.set({ bridge_bg_status: `error: ${error.message || String(error)}` });
  } finally {
    if (runId === backgroundSolveRunId) backgroundSolveActive = false;
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "bridge-autoclick-checkbox-clicked") {
    const tabId = sender?.tab?.id;
    if (tabId) {
      chrome.storage.local.set({ bridge_bg_status: "checkbox_clicked" });
      bgSolveOnce(tabId);
    }
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "bridge-frame-mouse") {
    const tabId = sender?.tab?.id;
    const frameId = sender?.frameId ?? 0;
    upsertBridgeFrame(tabId, frameId, {
      mouse: message.payload || null
    });
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "get-bridge-frame-snapshot") {
    const tabId = Number(message.tabId);
    const frames = getBridgeFrameSnapshot(tabId);
    const activeMouse = frames.find((f) => f.mouse)?.mouse || null;
    sendResponse({ ok: true, frames, activeMouse });
    return;
  }

  if (message?.type === "bridge-frame-rect") {
    const tabId = sender?.tab?.id;
    const frameId = sender?.frameId ?? 0;
    upsertBridgeFrame(tabId, frameId, {
      frameMeta: message.payload
    });
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "get-bridge-frame-rect") {
    const tabId = Number(message.tabId);
    const frameId = Number(message.frameId);
    const frame = getBridgeFrame(tabId, frameId);
    sendResponse({ ok: true, frameMeta: frame?.frameMeta || null });
    return;
  }
  if (message?.type === "capture-hcaptcha") {
    const tabId = sender?.tab?.id;
    if (!tabId) {
      sendResponse({ ok: false, error: "No tab id" });
      return;
    }

    chrome.tabs.captureVisibleTab(undefined, { format: "png" }, async (dataUrl) => {
      try {
        const cropped = await cropDataUrl(dataUrl, message.rect);
        sendResponse({ ok: true, screenshotBase64: cropped });
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
    });

    return true;
  }

  if (message?.type === "capture-open-review") {
    const tab = sender?.tab;
    if (!tab?.id) {
      sendResponse({ ok: false, error: "No sender tab" });
      return;
    }

    (async () => {
      try {
        const screenshotBase64 = await captureChallengeFromTab(tab, message.rect);
        latestCapture = {
          screenshotBase64,
          rect: message.rect,
          instructionText: message.instructionText || "",
          locatorConfig: message.locatorConfig || null,
          sourceTabId: tab.id,
          sourceTabUrl: tab.url || "",
          capturedAt: Date.now()
        };
        await openReviewWindow();
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
    })();

    return true;
  }

  if (message?.type === "get-latest-capture") {
    sendResponse({ ok: true, data: latestCapture });
    return;
  }

  if (message?.type === "start-human-loop") {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const activeTab = tabs[0];
      if (!activeTab?.id) {
        sendResponse({ ok: false, error: "No active tab" });
        return;
      }

      sendToTabWithInjection(activeTab.id, {
        type: "start-human-loop",
        config: message.config || {}
      }).then((resp) => sendResponse(resp));
    });

    return true;
  }

  if (message?.type === "auto-click-selector") {
    console.log("[background] auto-click-selector received", message);
    const tabId = message.tabId;
    if (!tabId) {
      sendResponse({ ok: false, error: "No tabId" });
      return;
    }

    if (!message.selector) {
      sendResponse({ ok: false, error: "No selector" });
      return;
    }

    sendToFrameWithInjection(tabId, message.frameId, {
      type: "auto-click-selector",
      selector: message.selector
    }).then((resp) => {
      console.log("[background] auto-click response from frame:", resp);
      sendResponse(resp);
    });

    return true;
  }

  if (message?.type === "execute-captcha-action") {
    const tabId = message.tabId;
    const frameId = message.frameId;
    if (!tabId) {
      sendResponse({ ok: false, error: "No tabId" });
      return;
    }

    if (frameId === null || frameId === undefined) {
      sendResponse({ ok: false, error: "No frameId" });
      return;
    }

    sendToFrameWithInjection(tabId, frameId, {
      type: "execute-captcha-action",
      selector: message.selector,
      action: message.action
    }).then((resp) => sendResponse(resp));

    return true;
  }

  if (message?.type === "detect-challenge-controls") {
    const tabId = message.tabId;
    if (!tabId) {
      sendResponse({ ok: false, error: "No tabId" });
      return;
    }

    (async () => {
      try {
        const frames = await chrome.webNavigation.getAllFrames({ tabId });
        const preferredFrameId = message.frameId;
        const orderedFrames = [...frames].sort((a, b) => {
          if (a.frameId === preferredFrameId) return -1;
          if (b.frameId === preferredFrameId) return 1;
          return 0;
        });

        const checks = [];
        for (const frame of orderedFrames) {
          const response = await sendToFrameWithInjection(tabId, frame.frameId, {
            type: "detect-challenge-controls"
          });

          checks.push({
            frameId: frame.frameId,
            frameUrl: frame.url,
            response
          });
        }

        const hit = checks.find((check) => {
          const response = check.response;
          return response?.ok && (
            response.submitButtons?.length ||
            response.refresh?.found ||
            response.error?.visible ||
            response.check?.found
          );
        });

        sendResponse({
          ok: true,
          frameId: hit?.frameId ?? null,
          frameUrl: hit?.frameUrl ?? "",
          controls: hit?.response || null,
          checks
        });
      } catch (error) {
        sendResponse({ ok: false, error: String(error) });
      }
    })();

    return true;
  }

  if (message?.type === "click-challenge-control") {
    const tabId = message.tabId;
    const frameId = message.frameId;
    if (!tabId) {
      sendResponse({ ok: false, error: "No tabId" });
      return;
    }

    if (frameId === null || frameId === undefined) {
      sendResponse({ ok: false, error: "No frameId" });
      return;
    }

    sendToFrameWithInjection(tabId, frameId, {
      type: "click-challenge-control",
      control: message.control
    }).then((resp) => sendResponse(resp));

    return true;
  }

  if (message?.type === "find-three-selectors") {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const activeTab = tabs[0];
      if (!activeTab?.id) {
        sendResponse({ ok: false, error: "No active tab" });
        return;
      }

      (async () => {
        try {
          const data = await findThreeSelectors(activeTab.id, message.selectors || {});
          sendResponse({ ok: true, data });
        } catch (error) {
          sendResponse({ ok: false, error: String(error) });
        }
      })();
    });

    return true;
  }

  if (message?.type === "find-checkbox-frame") {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const activeTab = tabs[0];
      if (!activeTab?.id) {
        sendResponse({ ok: false, error: "No active tab" });
        return;
      }

      (async () => {
        try {
          const frames = await chrome.webNavigation.getAllFrames({ tabId: activeTab.id });
          for (const frame of frames) {
            const resp = await sendToFrameWithInjection(activeTab.id, frame.frameId, {
              type: "probe-selector",
              selector: message.selector
            });

            if (resp?.ok && resp.found) {
              sendResponse({
                ok: true,
                found: true,
                frameId: frame.frameId,
                frameUrl: frame.url,
                selector: message.selector,
                globalRect: resp.globalRect,
                clickViewport: resp.clickViewport
              });
              return;
            }
          }
          sendResponse({ ok: true, found: false });
        } catch (error) {
          sendResponse({ ok: false, error: String(error) });
        }
      })();
    });

    return true;
  }

  if (message?.type === "capture-challenge") {
    console.log("[background] capture-challenge received");
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const activeTab = tabs[0];
      if (!activeTab?.id) {
        sendResponse({ ok: false, error: "No active tab" });
        return;
      }

      (async () => {
        try {
          const frames = await chrome.webNavigation.getAllFrames({ tabId: activeTab.id });
          let taskFound = false;
          let taskText = "";
          let imageFrameId = null;
          let imageRect = null;
          let imageY = -9999;

          for (const frame of frames) {
            const resp = await sendToFrameWithInjection(activeTab.id, frame.frameId, {
              type: "probe-selector",
              selector: message.selectors.taskSelector
            });

            if (resp?.ok && resp.found) {
              taskFound = true;
              if (resp.text) {
                taskText = resp.text;
              }
            }

            const imgResp = await sendToFrameWithInjection(activeTab.id, frame.frameId, {
              type: "probe-selector",
              selector: message.selectors.imageSelector
            });

            if (imgResp?.found && imgResp.localRect) {
              const top = imgResp.localRect.top;
              if (top > imageY && top > -9000) {
                imageRect = imgResp.localRect;
                imageFrameId = frame.frameId;
                imageY = top;
              }
            }
          }

          console.log("[bg] FINAL: imageFrameId:", imageFrameId, "imageRect:", JSON.stringify(imageRect));

          let screenshotBase64 = "";
          let savedPath = "";
          let captureError = "";
          if (imageFrameId !== null && imageY > -9000) {
            console.log("[bg] Capturing element via html2canvas...");
            
            const capResp = await sendToFrameWithInjection(activeTab.id, imageFrameId, {
              type: "capture-element",
              selector: message.selectors.imageSelector
            });
            
              if (capResp?.ok && capResp.dataUrl) {
                screenshotBase64 = capResp.dataUrl;
                imageRect = { ...imageRect, captureWidth: capResp.width, captureHeight: capResp.height };
                console.log("[bg] Element captured, len:", screenshotBase64?.length);
              } else {
              captureError = capResp?.error || "capture-element returned no dataUrl";
              console.error("[bg] capture failed:", capResp?.error);
            }
          }

          const capture = {
            instructionText: taskText,
            taskFound,
            imageFrameId,
            imageY,
            imageRect,
            screenshotBase64,
            savedPath,
            captureError,
            capturedAt: Date.now()
          };

          await chrome.storage.local.set({ bridge_latest_capture: capture });

          console.log("[background] CAPTURED!");
          console.log("[background] Task text:", taskText);
          console.log("[background] Image Y:", imageY);
          console.log("[background] Has screenshot:", !!screenshotBase64);

          sendResponse({ ok: true, ...capture });
        } catch (error) {
          sendResponse({ ok: false, error: String(error) });
        }
      })();
    });

    return true;
  }
});
