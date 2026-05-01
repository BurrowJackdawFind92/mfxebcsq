const shot = document.getElementById("shot");
const canvasWrap = document.getElementById("canvasWrap");
const out = document.getElementById("out");
const modeClickBtn = document.getElementById("modeClick");
const modeDragBtn = document.getElementById("modeDrag");
const clearBtn = document.getElementById("clearBtn");
const undoBtn = document.getElementById("undoBtn");
const copyBtn = document.getElementById("copyBtn");

let mode = "click";
let clickPoints = [];
let dragFrom = null;
let dragTo = null;
let captureRect = null;
let locatorConfig = null;

function clamp01(value) {
  return Math.max(0, Math.min(1, value));
}

function round4(value) {
  return Math.round(value * 10000) / 10000;
}

function drawMarkers() {
  canvasWrap.querySelectorAll(".marker").forEach((el) => el.remove());

  clickPoints.forEach((point, idx) => {
    const m = document.createElement("div");
    m.className = "marker";
    m.style.left = `${point.x * 100}%`;
    m.style.top = `${point.y * 100}%`;
    m.textContent = String(idx + 1);
    canvasWrap.appendChild(m);
  });

  if (dragFrom) {
    const from = document.createElement("div");
    from.className = "marker drag from";
    from.style.left = `${dragFrom.x * 100}%`;
    from.style.top = `${dragFrom.y * 100}%`;
    from.textContent = "A";
    canvasWrap.appendChild(from);
  }

  if (dragTo) {
    const to = document.createElement("div");
    to.className = "marker drag to";
    to.style.left = `${dragTo.x * 100}%`;
    to.style.top = `${dragTo.y * 100}%`;
    to.textContent = "B";
    canvasWrap.appendChild(to);
  }
}

function renderOutput() {
  const normalized =
    mode === "click"
      ? {
          challenge_type: "click",
          click_points: clickPoints
        }
      : {
          challenge_type: "drag",
          drag_from: dragFrom,
          drag_to: dragTo
        };

  const convertedForInspector = (() => {
    if (!captureRect) {
      return null;
    }

    if (mode === "click") {
      return {
        mode: "viewport",
        clicks: clickPoints.map((point) => ({
          x: Math.round(captureRect.x + point.x * captureRect.width),
          y: Math.round(captureRect.y + point.y * captureRect.height)
        }))
      };
    }

    return {
      mode: "viewport",
      drag: {
        from: dragFrom
          ? {
              x: Math.round(captureRect.x + dragFrom.x * captureRect.width),
              y: Math.round(captureRect.y + dragFrom.y * captureRect.height)
            }
          : null,
        to: dragTo
          ? {
              x: Math.round(captureRect.x + dragTo.x * captureRect.width),
              y: Math.round(captureRect.y + dragTo.y * captureRect.height)
            }
          : null
      }
    };
  })();

  const payload = {
    normalized,
    converted_for_inspector: convertedForInspector,
    locator_config: locatorConfig
  };

  out.textContent = JSON.stringify(payload, null, 2);
  drawMarkers();
}

function setMode(nextMode) {
  mode = nextMode;
  modeClickBtn.classList.toggle("active", mode === "click");
  modeDragBtn.classList.toggle("active", mode === "drag");
  renderOutput();
}

function pointerToNorm(event) {
  const rect = shot.getBoundingClientRect();
  const x = clamp01((event.clientX - rect.left) / rect.width);
  const y = clamp01((event.clientY - rect.top) / rect.height);
  return { x: round4(x), y: round4(y) };
}

shot.addEventListener("click", (event) => {
  const point = pointerToNorm(event);
  if (mode === "click") {
    clickPoints.push(point);
  } else if (!dragFrom) {
    dragFrom = point;
  } else {
    dragTo = point;
  }
  renderOutput();
});

modeClickBtn.addEventListener("click", () => setMode("click"));
modeDragBtn.addEventListener("click", () => setMode("drag"));

clearBtn.addEventListener("click", () => {
  clickPoints = [];
  dragFrom = null;
  dragTo = null;
  renderOutput();
});

undoBtn.addEventListener("click", () => {
  if (mode === "click") {
    clickPoints.pop();
  } else if (dragTo) {
    dragTo = null;
  } else if (dragFrom) {
    dragFrom = null;
  }
  renderOutput();
});

copyBtn.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(out.textContent || "{}");
    copyBtn.textContent = "Copied";
    setTimeout(() => {
      copyBtn.textContent = "Copy JSON";
    }, 1000);
  } catch {
    copyBtn.textContent = "Copy failed";
    setTimeout(() => {
      copyBtn.textContent = "Copy JSON";
    }, 1000);
  }
});

chrome.runtime.sendMessage({ type: "get-latest-capture" }, (response) => {
  const data = response?.data;
  if (!response?.ok || !data?.screenshotBase64) {
    out.textContent = "No capture found. Run flow from popup first.";
    return;
  }

  captureRect = data.rect || null;
  locatorConfig = data.locatorConfig || null;
  shot.src = data.screenshotBase64;
  renderOutput();
});
