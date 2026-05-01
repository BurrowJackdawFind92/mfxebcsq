const frameMeta = {
  href: location.href,
  origin: location.origin,
  pathname: location.pathname
};

const AUTO_CLICK_KEY = "bridge_autoclick_enabled";
const CHECKBOX_SELECTOR_KEY = "bridge_checkbox_selector";
const DEFAULT_CHECKBOX_SELECTOR = "#checkbox";
let autoClickTimer = null;
let autoClickDeadline = 0;
let autoClickDone = false;

async function captureElementScreenshot(selector) {
  const el = document.querySelector(selector);
  if (!el) return { ok: false, error: "Element not found" };
  
  try {
    const canvas = await html2canvas(el, {
      useCORS: true,
      allowTaint: true,
      backgroundColor: null
    });
    return new Promise((resolve) => {
      canvas.toBlob(blob => {
        if (!blob) {
          resolve({ ok: true, dataUrl: canvas.toDataURL("image/png"), width: canvas.width, height: canvas.height });
          return;
        }
        const reader = new FileReader();
        reader.onloadend = () => resolve({ ok: true, dataUrl: reader.result, width: canvas.width, height: canvas.height });
        reader.onerror = () => resolve({ ok: false, error: "read error" });
        reader.readAsDataURL(blob);
      }, "image/png");
    });
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

function pushFrameMeta() {
  chrome.runtime.sendMessage({ type: "bridge-frame-rect", payload: frameMeta });
}

try {
  pushFrameMeta();
} catch {}

function getRect(el) {
  const r = el.getBoundingClientRect();
  return {
    x: Math.max(0, Math.floor(r.left)),
    y: Math.max(0, Math.floor(r.top)),
    width: Math.floor(r.width),
    height: Math.floor(r.height)
  };
}

function getGlobalRect(el) {
  const local = el.getBoundingClientRect();
  let left = local.left;
  let top = local.top;
  const width = local.width;
  const height = local.height;

  try {
    let win = window;
    while (win !== win.top) {
      const frameEl = win.frameElement;
      if (!frameEl) {
        return null;
      }
      const r = frameEl.getBoundingClientRect();
      left += r.left;
      top += r.top;
      win = win.parent;
    }
  } catch {
    return null;
  }

  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(width),
    height: Math.round(height)
  };
}

function findIframeRectByUrl(frameUrl) {
  if (window !== window.top) {
    return { ok: false, error: "Not top frame" };
  }

  const target = `${frameUrl || ""}`.trim();
  if (!target) {
    return { ok: false, error: "frameUrl is required" };
  }

  const iframes = [...document.querySelectorAll("iframe")];
  const exact = iframes.find((iframe) => (iframe.getAttribute("src") || "") === target);
  const soft = exact || iframes.find((iframe) => {
    const src = iframe.getAttribute("src") || "";
    return src.includes(target) || target.includes(src);
  });

  if (!soft) {
    return { ok: false, found: false };
  }

  const r = soft.getBoundingClientRect();
  return {
    ok: true,
    found: true,
    rect: {
      left: Math.round(r.left),
      top: Math.round(r.top),
      width: Math.round(r.width),
      height: Math.round(r.height)
    }
  };
}

function cropImageFromDataUrl(dataUrl, rect) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = rect.width;
      canvas.height = rect.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, rect.left, rect.top, rect.width, rect.height, 0, 0, rect.width, rect.height);
      canvas.toBlob(blob => {
        if (!blob) {
          reject(new Error("Failed to create blob"));
          return;
        }
        const reader = new FileReader();
        reader.onloadend = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      }, "image/png");
    };
    img.onerror = reject;
    img.src = dataUrl;
  });
}

function probeSelector(selector) {
  const query = `${selector || ""}`.trim();
  if (!query) {
    return { ok: false, error: "Selector is required" };
  }

  let el = null;
  try {
    el = document.querySelector(query);
  } catch (error) {
    return { ok: false, error: `Invalid selector: ${String(error)}` };
  }

  if (!el) {
    return { ok: true, found: false, selector: query, frameUrl: location.href };
  }

  const globalRect = getGlobalRect(el);
  return {
    ok: true,
    found: true,
    selector: query,
    frameUrl: location.href,
    localRect: {
      left: Math.round(el.getBoundingClientRect().left),
      top: Math.round(el.getBoundingClientRect().top),
      width: Math.round(el.getBoundingClientRect().width),
      height: Math.round(el.getBoundingClientRect().height)
    },
    globalRect,
    clickViewport: globalRect
      ? {
          x: Math.round(globalRect.left + globalRect.width / 2),
          y: Math.round(globalRect.top + globalRect.height / 2)
        }
      : null,
    text: el.textContent?.trim() || ""
  };
}

function dispatchMouseSequence(target, x, y, sequence) {
  for (const type of sequence) {
    target.dispatchEvent(
      new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: x,
        clientY: y,
        button: 0,
        buttons: type.includes("up") || type === "click" ? 0 : 1
      })
    );
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clickElementCenter(el) {
  const rect = el.getBoundingClientRect();
  const clickX = rect.left + rect.width / 2;
  const clickY = rect.top + rect.height / 2;
  dispatchMouseSequence(el, clickX, clickY, ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]);
}

function clickSelectorCenter(selector) {
  const el = document.querySelector(selector);
  if (!el) return { ok: false, error: "Element not found" };

  clickElementCenter(el);
  return { ok: true, clicked: true };
}

function normalizeModelCoordinate(value, axisSize) {
  const number = Number(value);
  if (!Number.isFinite(number)) return { value: 0, mode: "invalid" };
  if (number >= 0 && number <= 1) return { value: number, mode: "normalized" };
  if (number > 1 && number <= 1000) return { value: number / 1000, mode: "thousandths" };
  return { value: number / Math.max(Number(axisSize) || 1, 1), mode: "pixels" };
}

function pointToClient(rect, point, el) {
  const raw = { x: Number(point[0]), y: Number(point[1]) };
  const normalizedX = normalizeModelCoordinate(point[0], Number(el?.width) || rect.width);
  const normalizedY = normalizeModelCoordinate(point[1], Number(el?.height) || rect.height);
  let x = normalizedX.value;
  let y = normalizedY.value;
  x = Math.min(Math.max(x, 0), 1);
  y = Math.min(Math.max(y, 0), 1);
  const localX = Math.round(x * rect.width);
  const localY = Math.round(y * rect.height);
  return {
    x: Math.round(rect.left + localX),
    y: Math.round(rect.top + localY),
    localX,
    localY,
    raw,
    normalized: { x, y },
    mode: `${normalizedX.mode},${normalizedY.mode}`
  };
}

function targetAtPoint(fallback, point) {
  return document.elementFromPoint(point.x, point.y) || fallback;
}

async function executeCaptchaAction(selector, action) {
  const el = document.querySelector(selector);
  if (!el) return { ok: false, error: "Captcha image element not found" };

  const rect = el.getBoundingClientRect();
  if (!rect.width || !rect.height) return { ok: false, error: "Captcha image has empty rect" };

  if (action?.action === "skip") {
    return { ok: true, skipped: true };
  }

  if (action?.action === "drag") {
    const from = pointToClient(rect, action.from || [], el);
    const to = pointToClient(rect, action.to || [], el);
    const startTarget = targetAtPoint(el, from);
    dispatchMouseSequence(startTarget, from.x, from.y, ["pointerdown", "mousedown"]);
    await sleep(500);
    dispatchMouseSequence(startTarget, Math.round((from.x + to.x) / 2), Math.round((from.y + to.y) / 2), ["mousemove"]);
    await sleep(500);
    dispatchMouseSequence(targetAtPoint(el, to), to.x, to.y, ["mousemove", "pointerup", "mouseup"]);
    return { ok: true, action: "drag", from, to, rect: rectToPlain(rect), elementSize: getElementPixelSize(el), coordinateMode: `${from.mode}->${to.mode}` };
  }

  const points = Array.isArray(action?.points) ? action.points : [];
  if (!points.length) return { ok: false, error: "No click points returned by model" };

  const clicked = [];
  for (const point of points) {
    const client = pointToClient(rect, point, el);
    dispatchMouseSequence(targetAtPoint(el, client), client.x, client.y, ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]);
    clicked.push(client);
    await sleep(500);
  }

  return { ok: true, action: "click", clicked, rect: rectToPlain(rect), elementSize: getElementPixelSize(el), coordinateMode: clicked.map((point) => point.mode).join(",") };
}

function rectToPlain(rect) {
  return {
    left: Math.round(rect.left),
    top: Math.round(rect.top),
    width: Math.round(rect.width),
    height: Math.round(rect.height)
  };
}

function getElementPixelSize(el) {
  return {
    width: Number(el?.width) || 0,
    height: Number(el?.height) || 0
  };
}

function detectChallengeControls() {
  const submitButtons = [...document.querySelectorAll("div.interface-challenge > div.button-submit.button")].map((el) => ({
    ariaLabel: el.getAttribute("aria-label") || "",
    title: el.getAttribute("title") || "",
    text: el.textContent?.trim() || "",
    visible: !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length)
  }));
  const refreshButton = document.querySelector("div.refresh.button");
  const errorEl = document.querySelector("div.display-error");
  const checkEl = document.querySelector("div.check");

  return {
    ok: true,
    submitButtons,
    hasSkip: submitButtons.some((button) => button.ariaLabel === "Skip Challenge" || button.ariaLabel.startsWith("Skip Challenge,")),
    hasVerify: submitButtons.some((button) => button.ariaLabel === "Verify Answers" || button.ariaLabel.startsWith("Verify Answers,")),
    hasNext: submitButtons.some((button) => button.ariaLabel === "Next Challenge" || button.ariaLabel.startsWith("Next Challenge,")),
    refresh: refreshButton
      ? {
          found: true,
          ariaLabel: refreshButton.getAttribute("aria-label") || "",
          text: refreshButton.textContent?.trim() || "",
          visible: !!(refreshButton.offsetWidth || refreshButton.offsetHeight || refreshButton.getClientRects().length)
        }
      : { found: false },
    error: errorEl
      ? {
          found: true,
          ariaHidden: errorEl.getAttribute("aria-hidden"),
          visible: errorEl.getAttribute("aria-hidden") === "false",
          text: errorEl.textContent?.trim() || ""
        }
      : { found: false, visible: false },
    check: checkEl
      ? {
          found: true,
          display: (checkEl.style.display || "").trim().toLowerCase(),
          style: checkEl.getAttribute("style") || "",
          visible: isVisible(checkEl)
        }
      : { found: false, display: "", visible: false }
  };
}

function isVisible(el) {
  return !!(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
}

function clickChallengeControl(control) {
  if (control === "refresh") {
    const refreshButton = document.querySelector("div.refresh.button");
    if (!isVisible(refreshButton)) return { ok: false, error: "Refresh button not found" };
    clickElementCenter(refreshButton);
    return { ok: true, clicked: "refresh" };
  }

  const labels = {
    skip: "Skip Challenge",
    verify: "Verify Answers",
    next: "Next Challenge"
  };
  const label = labels[control];
  if (!label) return { ok: false, error: "Unknown control" };

  const button = [...document.querySelectorAll("div.interface-challenge > div.button-submit.button")]
    .find((el) => {
      if (!isVisible(el)) return false;
      const ariaLabel = el.getAttribute("aria-label") || "";
      const title = el.getAttribute("title") || "";
      return ariaLabel === label || ariaLabel.startsWith(`${label},`) || title === label || title.startsWith(`${label},`);
    });
  if (!button) return { ok: false, error: `${label} button not found` };

  clickElementCenter(button);
  return { ok: true, clicked: control };
}

function stopStoredAutoClick() {
  if (autoClickTimer) {
    clearInterval(autoClickTimer);
    autoClickTimer = null;
  }
}

function startStoredAutoClick(selector) {
  stopStoredAutoClick();
  autoClickDone = false;
  autoClickDeadline = Date.now() + 30000;

  autoClickTimer = setInterval(() => {
    if (autoClickDone || Date.now() > autoClickDeadline) {
      stopStoredAutoClick();
      return;
    }

    let result = { ok: false };
    try {
      result = clickSelectorCenter(selector || DEFAULT_CHECKBOX_SELECTOR);
    } catch {
      result = { ok: false };
    }
    if (result.ok) {
      autoClickDone = true;
      stopStoredAutoClick();
      chrome.runtime.sendMessage({ type: "bridge-autoclick-checkbox-clicked" });
    }
  }, 1000);
}

function refreshStoredAutoClick() {
  chrome.storage.local.get([AUTO_CLICK_KEY, CHECKBOX_SELECTOR_KEY], (result) => {
    if (chrome.runtime.lastError) return;
    if (result[AUTO_CLICK_KEY]) {
      startStoredAutoClick(result[CHECKBOX_SELECTOR_KEY] || DEFAULT_CHECKBOX_SELECTOR);
    } else {
      stopStoredAutoClick();
    }
  });
}

function listHcaptchaFrames(config = {}) {
  const urlFilter = `${config?.iframeUrlContains || ""}`.trim().toLowerCase();
  return [...document.querySelectorAll("iframe")].filter((iframe) => {
    const src = iframe.getAttribute("src") || "";
    const title = iframe.getAttribute("title") || "";
    if (urlFilter) {
      return src.toLowerCase().includes(urlFilter);
    }
    return /hcaptcha/i.test(src) || /hcaptcha/i.test(title);
  });
}

function resolveFrameFilter(config = {}, phase = "challenge") {
  if (phase === "checkbox") {
    return config?.checkbox?.frameUrlContains || config?.iframeUrlContains || "";
  }
  return (
    config?.image?.frameUrlContains ||
    config?.task?.frameUrlContains ||
    config?.iframeUrlContains ||
    ""
  );
}

function getFrameKind(iframe) {
  const src = `${iframe.getAttribute("src") || ""}`.toLowerCase();
  const title = `${iframe.getAttribute("title") || ""}`.toLowerCase();
  const text = `${src} ${title}`;
  if (text.includes("checkbox") || text.includes("anchor")) {
    return "checkbox";
  }
  if (text.includes("challenge") || text.includes("main content") || text.includes("captcha challenge")) {
    return "challenge";
  }
  const rect = iframe.getBoundingClientRect();
  if (rect.width > 300 && rect.height > 250) {
    return "challenge";
  }
  return "unknown";
}

function findCheckboxFrame(config = {}) {
  const frames = listHcaptchaFrames({ iframeUrlContains: resolveFrameFilter(config, "checkbox") });
  return frames.find((frame) => getFrameKind(frame) === "checkbox") || null;
}

function findChallengeFrame(config = {}) {
  const frames = listHcaptchaFrames({ iframeUrlContains: resolveFrameFilter(config, "challenge") });
  return frames.find((frame) => getFrameKind(frame) === "challenge") || null;
}

function toast(message, timeout = 3800) {
  const box = document.createElement("div");
  box.textContent = message;
  box.style.position = "fixed";
  box.style.bottom = "24px";
  box.style.right = "24px";
  box.style.zIndex = "2147483647";
  box.style.maxWidth = "420px";
  box.style.padding = "10px 14px";
  box.style.borderRadius = "10px";
  box.style.background = "rgba(16,18,24,.92)";
  box.style.color = "#fff";
  box.style.fontSize = "13px";
  box.style.fontFamily = "Segoe UI, Tahoma, sans-serif";
  box.style.boxShadow = "0 8px 26px rgba(0,0,0,.24)";
  document.body.appendChild(box);
  setTimeout(() => box.remove(), timeout);
}

function waitForChallengeFrame(config = {}, timeoutMs = 20000, intervalMs = 350) {
  return new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const frame = findChallengeFrame(config);
      if (frame) {
        clearInterval(timer);
        resolve(frame);
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        clearInterval(timer);
        resolve(null);
      }
    }, intervalMs);
  });
}

function getInstructionTextNear(frame) {
  if (!frame) {
    return "";
  }
  const parent = frame.closest("div") || document.body;
  const nearbyText = (parent.innerText || "").trim().slice(0, 400);
  return nearbyText;
}

async function runHumanLoop(config = {}) {
  const checkbox = findCheckboxFrame(config);
  const challengeNow = findChallengeFrame(config);

  if (!checkbox && !challengeNow) {
    return { ok: false, error: "hCaptcha not detected on current page" };
  }

  if (checkbox && !challengeNow) {
    checkbox.scrollIntoView({ block: "center", inline: "center", behavior: "smooth" });
    toast("hCaptcha detected. Click the checkbox manually; challenge capture will start automatically.");
  }

  const challengeFrame = challengeNow || (await waitForChallengeFrame(config));
  if (!challengeFrame) {
    return { ok: false, error: "Challenge frame did not appear (timeout 20s)" };
  }

  const challengeRect = getRect(challengeFrame);
  const instructionText = getInstructionTextNear(challengeFrame);

  return new Promise((resolve) => {
    chrome.runtime.sendMessage(
      {
        type: "capture-open-review",
        rect: challengeRect,
        instructionText,
        locatorConfig: config
      },
      (response) => {
      if (!response) {
        resolve({ ok: false, error: "No response from extension" });
        return;
      }

      if (response.ok) {
        toast("Challenge captured. Review window opened.");
      }
      resolve(response);
    }
    );
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "probe-selector") {
    sendResponse(probeSelector(message.selector));
    return;
  }

  if (message?.type === "find-iframe-rect-by-url") {
    sendResponse(findIframeRectByUrl(message.frameUrl));
    return;
  }

  if (message?.type === "get-frame-rect") {
    if (window === window.top) {
      const frames = [...document.querySelectorAll("iframe")];
      const iframe = frames.find(f => f.src === message.frameUrl || f.src.includes(message.frameUrl));
      if (iframe) {
        const r = iframe.getBoundingClientRect();
        sendResponse({ ok: true, rect: { left: r.left, top: r.top, width: r.width, height: r.height } });
        return;
      }
    }
    sendResponse({ ok: false, found: false });
    return;
  }

  if (message?.type === "crop-image") {
    cropImageFromDataUrl(message.dataUrl, message.rect).then(cropped => {
      sendResponse({ ok: true, dataUrl: cropped });
    }).catch(err => {
      sendResponse({ ok: false, error: String(err) });
    });
    return true;
  }

  if (message?.type === "capture-element") {
    captureElementScreenshot(message.selector).then(result => {
      sendResponse(result);
    });
    return true;
  }

  if (message?.type === "auto-click-selector") {
    const selector = message.selector;
    if (!selector) {
      sendResponse({ ok: false, error: "No selector" });
      return;
    }

    console.log("[auto-click] Searching for selector:", selector);
    try {
      sendResponse(clickSelectorCenter(selector));
    } catch (error) {
      sendResponse({ ok: false, error: String(error) });
    }
    return;
  }

  if (message?.type === "execute-captcha-action") {
    try {
      executeCaptchaAction(message.selector, message.action).then(sendResponse);
    } catch (error) {
      sendResponse({ ok: false, error: String(error) });
    }
    return true;
  }

  if (message?.type === "detect-challenge-controls") {
    try {
      sendResponse(detectChallengeControls());
    } catch (error) {
      sendResponse({ ok: false, error: String(error) });
    }
    return;
  }

  if (message?.type === "click-challenge-control") {
    try {
      sendResponse(clickChallengeControl(message.control));
    } catch (error) {
      sendResponse({ ok: false, error: String(error) });
    }
    return;
  }

  if (message?.type !== "start-human-loop") {
    return;
  }

  runHumanLoop(message.config || {}).then(sendResponse);
  return true;
});

let lastMousePushAt = 0;
let mouseState = {
  clientX: 0,
  clientY: 0,
  pageX: 0,
  pageY: 0,
  updatedAt: Date.now(),
  frameHref: location.href,
  frameOrigin: location.origin
};

function currentMouseState() {
  return { ...mouseState };
}

window.addEventListener(
  "mousemove",
  (event) => {
    mouseState = {
      clientX: Math.round(event.clientX),
      clientY: Math.round(event.clientY),
      pageX: Math.round(event.pageX),
      pageY: Math.round(event.pageY),
      updatedAt: Date.now(),
      frameHref: location.href,
      frameOrigin: location.origin
    };

    const now = Date.now();
    if (now - lastMousePushAt >= 90) {
      lastMousePushAt = now;
      chrome.runtime.sendMessage({ type: "bridge-frame-mouse", payload: currentMouseState() });
    }
  },
  { passive: true }
);

refreshStoredAutoClick();
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes[AUTO_CLICK_KEY] || changes[CHECKBOX_SELECTOR_KEY]) {
    refreshStoredAutoClick();
  }
});
