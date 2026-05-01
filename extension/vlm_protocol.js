/* VLM protocol for hCaptcha auto-solver, ported from
 * Gpt-Agreement-Payment/CTF-pay/hcaptcha_auto_solver.py.
 *
 * Algorithm:
 *   1. Decode the captured challenge image.
 *   2. Detect candidate regions on the image:
 *      - "grid" mode: 3x3 hCaptcha tile grid -> G1..G9 (uses python's
 *        detect_label_grid heuristic: pick top 3 vertical/horizontal runs
 *        of non-white pixel density).
 *      - "object" mode: connected components (Sobel-ish edge map) -> O1..On
 *        (mirrors _build_object_candidates_generic).
 *      - "drag" mode: split visible canvas at midpoint, take top components
 *        on each side as S1..Sn (sources, right) and T1..Tk (targets,
 *        left). Mirrors solve_missing_pieces_drag at a conceptual level.
 *   3. Render an overlay PNG with rectangles + labels (palette matches the
 *      python overlay).
 *   4. POST a multimodal chat-completions request: original PNG + overlay
 *      PNG + candidate metadata JSON. System prompt is the Russian/Chinese
 *      instruction from python; response_format=json_object for OpenAI,
 *      reinforced JSON instruction for Claude.
 *   5. Parse {"action":"click","selected_ids":[...]} or
 *      {"action":"drag","source_id":"S1","target_id":"T2"} into a
 *      content.js-compatible action object using normalized 0..1 coords.
 *
 * Loaded by background.js via importScripts() and by popup.html via a
 * <script> tag. Exposes globals on self / globalThis.
 */

(function (root) {
  "use strict";

  const PALETTE = [
    [255, 99, 71],
    [0, 191, 255],
    [255, 215, 0],
    [50, 205, 50],
    [186, 85, 211],
    [255, 140, 0]
  ];

  const DEFAULT_TIMEOUT_MS = 45000;

  function paletteCss(idx) {
    const [r, g, b] = PALETTE[idx % PALETTE.length];
    return `rgb(${r}, ${g}, ${b})`;
  }

  /* ---------- Image decoding ---------- */

  async function dataUrlToImageData(dataUrl) {
    const blob = await (await fetch(dataUrl)).blob();
    const bitmap = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0);
    const imageData = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
    bitmap.close?.();
    return { imageData, width: bitmap.width, height: bitmap.height };
  }

  /* ---------- Visible canvas trim (port of extract_visible_canvas) ---------- */

  function rowMeans(imageData) {
    const { data, width, height } = imageData;
    const out = new Float32Array(height);
    for (let y = 0; y < height; y += 1) {
      let sum = 0;
      const rowStart = y * width * 4;
      for (let x = 0; x < width; x += 1) {
        const i = rowStart + x * 4;
        sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
      }
      out[y] = sum / width;
    }
    return out;
  }

  function trimVisibleYOffset(imageData) {
    const means = rowMeans(imageData);
    for (let y = 0; y < means.length; y += 1) {
      if (means[y] > 30) return y;
    }
    return 0;
  }

  /* ---------- Grid detection (port of detect_label_grid) ---------- */

  function nonwhiteMaskMeans(imageData, yOffset) {
    const { data, width, height } = imageData;
    const visHeight = height - yOffset;
    const colMean = new Float32Array(width);
    const rowMean = new Float32Array(visHeight);
    for (let y = 0; y < visHeight; y += 1) {
      const rowStart = (y + yOffset) * width * 4;
      let rowSum = 0;
      for (let x = 0; x < width; x += 1) {
        const i = rowStart + x * 4;
        const gray = (data[i] + data[i + 1] + data[i + 2]) / 3;
        const nw = gray < 245 ? 1 : 0;
        rowSum += nw;
        colMean[x] += nw;
      }
      rowMean[y] = rowSum / width;
    }
    for (let x = 0; x < width; x += 1) {
      colMean[x] = colMean[x] / Math.max(visHeight, 1);
    }
    return { colMean, rowMean, width, visHeight };
  }

  function runsAboveThreshold(arr, threshold) {
    const runs = [];
    let inRun = false;
    let start = 0;
    for (let i = 0; i < arr.length; i += 1) {
      if (arr[i] > threshold) {
        if (!inRun) {
          start = i;
          inRun = true;
        }
      } else if (inRun) {
        runs.push([start, i - 1]);
        inRun = false;
      }
    }
    if (inRun) runs.push([start, arr.length - 1]);
    return runs;
  }

  function pickTopRuns(arr, count, thresholds) {
    let lastLen = 0;
    for (const t of thresholds) {
      let runs = runsAboveThreshold(arr, t);
      runs = runs.slice().sort((a, b) => (b[1] - b[0]) - (a[1] - a[0])).slice(0, count);
      if (runs.length === count) {
        return runs.slice().sort((a, b) => a[0] - b[0]);
      }
      lastLen = runs.length;
    }
    throw new Error(`grid: only ${lastLen} runs (need ${count})`);
  }

  function runsAreBalanced(runs, minRatio = 0.6) {
    if (runs.length < 2) return false;
    const sizes = runs.map((r) => r[1] - r[0] + 1).sort((a, b) => a - b);
    if (sizes[0] <= 0) return false;
    return sizes[0] / sizes[sizes.length - 1] >= minRatio;
  }

  function detectGrid(imageData, yOffset) {
    const { colMean, rowMean } = nonwhiteMaskMeans(imageData, yOffset);
    const thresholds = [0.08, 0.05, 0.02];
    let cols, rows;
    try {
      cols = pickTopRuns(colMean, 3, thresholds);
      rows = pickTopRuns(rowMean, 3, thresholds);
    } catch {
      return null;
    }
    if (!runsAreBalanced(cols) || !runsAreBalanced(rows)) return null;
    const colWidthAvg = (cols.reduce((s, r) => s + (r[1] - r[0] + 1), 0)) / cols.length;
    const rowHeightAvg = (rows.reduce((s, r) => s + (r[1] - r[0] + 1), 0)) / rows.length;
    if (colWidthAvg < 30 || rowHeightAvg < 30) return null;
    return { cols, rows };
  }

  function buildGridCandidates(grid, imageData, yOffset) {
    const candidates = [];
    let idx = 1;
    for (const [y0, y1] of grid.rows) {
      for (const [x0, x1] of grid.cols) {
        const box = [Math.round(x0), Math.round(yOffset + y0), Math.round(x1 - x0 + 1), Math.round(y1 - y0 + 1)];
        candidates.push({
          id: `G${idx}`,
          kind: "grid",
          box,
          center: [(x0 + x1) / 2, yOffset + (y0 + y1) / 2]
        });
        idx += 1;
      }
    }
    return candidates;
  }

  /* ---------- Object detection fallback (simplified port of
     _build_object_candidates_generic). Uses a non-white mask + connected
     components in pure JS. ---------- */

  function nonwhiteMask(imageData, yOffset) {
    const { data, width, height } = imageData;
    const visHeight = height - yOffset;
    const mask = new Uint8Array(width * visHeight);
    for (let y = 0; y < visHeight; y += 1) {
      const rowStart = (y + yOffset) * width * 4;
      for (let x = 0; x < width; x += 1) {
        const i = rowStart + x * 4;
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const gray = (r + g + b) / 3;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        if (sat > 18 || gray < 235) {
          mask[y * width + x] = 1;
        }
      }
    }
    return { mask, width, height: visHeight };
  }

  function connectedComponents(mask, width, height) {
    const labels = new Int32Array(width * height);
    const stack = [];
    const components = [];
    let nextLabel = 0;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const idx = y * width + x;
        if (!mask[idx] || labels[idx]) continue;
        nextLabel += 1;
        labels[idx] = nextLabel;
        let area = 0;
        let minX = x;
        let minY = y;
        let maxX = x;
        let maxY = y;
        stack.length = 0;
        stack.push(idx);
        while (stack.length) {
          const i = stack.pop();
          area += 1;
          const cx = i % width;
          const cy = (i - cx) / width;
          if (cx < minX) minX = cx;
          if (cy < minY) minY = cy;
          if (cx > maxX) maxX = cx;
          if (cy > maxY) maxY = cy;
          if (cx > 0 && mask[i - 1] && !labels[i - 1]) {
            labels[i - 1] = nextLabel;
            stack.push(i - 1);
          }
          if (cx < width - 1 && mask[i + 1] && !labels[i + 1]) {
            labels[i + 1] = nextLabel;
            stack.push(i + 1);
          }
          if (cy > 0 && mask[i - width] && !labels[i - width]) {
            labels[i - width] = nextLabel;
            stack.push(i - width);
          }
          if (cy < height - 1 && mask[i + width] && !labels[i + width]) {
            labels[i + width] = nextLabel;
            stack.push(i + width);
          }
        }
        components.push({
          area,
          box: [minX, minY, maxX - minX + 1, maxY - minY + 1]
        });
      }
    }
    return components;
  }

  function buildObjectCandidates(imageData, yOffset) {
    const { mask, width, height } = nonwhiteMask(imageData, yOffset);
    let comps = connectedComponents(mask, width, height);
    comps = comps.filter((c) => {
      const [, , w, h] = c.box;
      if (c.area < 1200) return false;
      if (w < 40 || h < 40) return false;
      if (w >= width * 0.72 || h >= height * 0.72) return false;
      return true;
    });
    comps.sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0] || (b.box[2] * b.box[3]) - (a.box[2] * a.box[3]));
    comps = comps.slice(0, 12);
    return comps.map((c, idx) => {
      const [x, y, w, h] = c.box;
      return {
        id: `O${idx + 1}`,
        kind: "object",
        box: [x, yOffset + y, w, h],
        center: [x + w / 2, yOffset + y + h / 2]
      };
    });
  }

  /* ---------- Drag candidate detection: split visible canvas
     vertically; take connected components on each side. Right-half
     components -> sources S1..Sn, left-half -> targets T1..Tk. This
     matches the conceptual layout of hCaptcha jigsaw / "drag piece to
     fill hole" challenges. ---------- */

  function buildDragCandidates(imageData, yOffset) {
    const { mask, width, height } = nonwhiteMask(imageData, yOffset);
    const split = Math.floor(width / 2);
    const leftMask = new Uint8Array(split * height);
    const rightMask = new Uint8Array((width - split) * height);
    const rightWidth = width - split;
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const v = mask[y * width + x];
        if (!v) continue;
        if (x < split) leftMask[y * split + x] = 1;
        else rightMask[y * rightWidth + (x - split)] = 1;
      }
    }
    function pickComponents(side, sideMask, sideWidth, offsetX) {
      let comps = connectedComponents(sideMask, sideWidth, height);
      comps = comps.filter((c) => c.area >= 600 && c.box[2] >= 20 && c.box[3] >= 20);
      comps.sort((a, b) => b.area - a.area);
      comps = comps.slice(0, 6);
      const prefix = side === "right" ? "S" : "T";
      const kind = side === "right" ? "source" : "target";
      return comps.map((c, idx) => {
        const [x, y, w, h] = c.box;
        return {
          id: `${prefix}${idx + 1}`,
          kind,
          box: [x + offsetX, yOffset + y, w, h],
          center: [x + offsetX + w / 2, yOffset + y + h / 2]
        };
      });
    }
    const sources = pickComponents("right", rightMask, rightWidth, split);
    const targets = pickComponents("left", leftMask, split, 0);
    return { sources, targets, all: [...sources, ...targets] };
  }

  /* ---------- Mode classification ---------- */

  function detectChallengeMode(taskText) {
    return /drag|drop|jigsaw|puzzle|piece|missing piece|перетащ|перемест|пазл|кусок|неполн/i.test(
      String(taskText || "")
    )
      ? "drag"
      : "click";
  }

  /* ---------- Top-level candidate detection ---------- */

  function detectCandidates(imageData, taskText) {
    const yOffset = trimVisibleYOffset(imageData);
    const mode = detectChallengeMode(taskText);
    if (mode === "drag") {
      const drag = buildDragCandidates(imageData, yOffset);
      if (drag.sources.length >= 1 && drag.targets.length >= 1) {
        return { kind: "drag", candidates: drag.all, sources: drag.sources, targets: drag.targets, yOffset };
      }
      return { kind: "drag-fallback", candidates: [], yOffset };
    }
    const grid = detectGrid(imageData, yOffset);
    if (grid) {
      return { kind: "grid", candidates: buildGridCandidates(grid, imageData, yOffset), yOffset };
    }
    const objects = buildObjectCandidates(imageData, yOffset);
    if (objects.length >= 1) {
      return { kind: "object", candidates: objects, yOffset };
    }
    return { kind: "click-fallback", candidates: [], yOffset };
  }

  /* ---------- Overlay rendering ---------- */

  async function drawOverlay(originalDataUrl, candidates, title) {
    const blob = await (await fetch(originalDataUrl)).blob();
    const bitmap = await createImageBitmap(blob);
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close?.();

    if (title) {
      ctx.fillStyle = "rgb(0, 0, 0)";
      ctx.fillRect(0, 0, canvas.width, 18);
      ctx.fillStyle = "rgb(255, 255, 255)";
      ctx.font = "12px monospace";
      ctx.textBaseline = "top";
      ctx.fillText(String(title).slice(0, 100), 4, 3);
    }

    candidates.forEach((cand, idx) => {
      const color = paletteCss(idx);
      const [x, y, w, h] = cand.box;
      ctx.lineWidth = 3;
      ctx.strokeStyle = color;
      ctx.strokeRect(x + 1.5, y + 1.5, Math.max(1, w - 3), Math.max(1, h - 3));
      const label = cand.id;
      const tx = x + 3;
      const ty = Math.max(0, y - 14);
      const tw = 7 * Math.max(2, label.length) + 8;
      ctx.fillStyle = color;
      ctx.fillRect(tx - 2, ty - 1, tw, 13);
      ctx.fillStyle = "rgb(0, 0, 0)";
      ctx.font = "bold 11px monospace";
      ctx.textBaseline = "top";
      ctx.fillText(label, tx, ty);
    });

    const out = await canvas.convertToBlob({ type: "image/png" });
    return await blobToDataUrl(out);
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  /* ---------- Candidate metadata for VLM ---------- */

  function candidateMetadata(candidates, fullWidth, fullHeight) {
    return candidates.map((c) => {
      const [x, y, w, h] = c.box;
      const [cx, cy] = c.center;
      return {
        id: c.id,
        kind: c.kind,
        box: [Math.round(x), Math.round(y), Math.round(w), Math.round(h)],
        center: [+cx.toFixed(2), +cy.toFixed(2)],
        normalized_center: [
          +(cx / Math.max(fullWidth, 1)).toFixed(4),
          +(cy / Math.max(fullHeight, 1)).toFixed(4)
        ]
      };
    });
  }

  /* ---------- VLM request / response ---------- */

  function clickSystemPrompt() {
    return (
      "Ты решаешь задачи hCaptcha по изображению. " +
      "Пользователь даст тебе challenge prompt, оригинальное изображение, " +
      "изображение с пронумерованными кандидатами и метаданные кандидатов. " +
      "На основании только изображения и prompt реши, на какие кандидаты надо кликнуть. " +
      "Возвращай ТОЛЬКО JSON, без пояснений. " +
      'Структура: {"action":"click","selected_ids":["ID1","ID2"],"confidence":0.0,"reasoning":"..."}. ' +
      "Если задача про один правильный ответ — selected_ids всё равно массив с одним элементом. " +
      "Не возвращай координаты вне списка кандидатов."
    );
  }

  function dragSystemPrompt() {
    return (
      "Ты решаешь задачи hCaptcha по изображению. " +
      "На основании оригинала и изображения с пронумерованными кандидатами " +
      "реши, какой source перетащить на какой target. " +
      "Возвращай ТОЛЬКО JSON, без пояснений. " +
      'Структура: {"action":"drag","source_id":"S1","target_id":"T2","confidence":0.0,"reasoning":"..."}.'
    );
  }

  function clickUserText(prompt, candidateMeta, submitText) {
    return (
      `Prompt: ${prompt || ""}\n` +
      `Submit button text: ${submitText || ""}\n` +
      `Candidates JSON:\n${JSON.stringify(candidateMeta)}\n` +
      "Выведи selected_ids кандидатов, по которым надо кликнуть."
    );
  }

  function dragUserText(prompt, candidateMeta, submitText) {
    return (
      `Prompt: ${prompt || ""}\n` +
      `Submit button text: ${submitText || ""}\n` +
      `Candidates JSON:\n${JSON.stringify(candidateMeta)}\n` +
      "Выбери один source_id и один target_id."
    );
  }

  /* Returns parsed JSON. Tolerates:
     - {...}                                -> as-is
     - ```json {...} ```                    -> stripped
     - Bare array of strings ["G1","G3"]    -> {selected_ids: [...]}
     - Bare array of objects [{id:"G1"}, ..]-> {selected_ids: [ids extracted]}
     - Bare empty array []                  -> {selected_ids: []}
     - {selected_ids: [...]}                -> as-is */
  function extractJsonObject(text) {
    const raw = String(text || "").trim();
    if (!raw) throw new Error("Empty VLM response");
    const fence = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(raw);
    const candidate = fence ? fence[1].trim() : raw;

    function parseAny(s) {
      if (s.startsWith("{") && s.endsWith("}")) return JSON.parse(s);
      if (s.startsWith("[") && s.endsWith("]")) {
        const arr = JSON.parse(s);
        return arrayToDecision(arr);
      }
      throw new Error(`VLM response is not JSON: ${s.slice(0, 300)}`);
    }
    function arrayToDecision(arr) {
      const ids = [];
      for (const item of arr) {
        if (typeof item === "string") ids.push(item);
        else if (item && typeof item === "object") {
          if (typeof item.id === "string") ids.push(item.id);
          else if (typeof item.selected_id === "string") ids.push(item.selected_id);
        }
      }
      return { action: "click", selected_ids: ids, _bare_array_input: arr };
    }
    try {
      return parseAny(candidate);
    } catch {
      // Fallback: scan for innermost {...} or [...]
      const objStart = raw.indexOf("{");
      const objEnd = raw.lastIndexOf("}");
      if (objStart >= 0 && objEnd > objStart) {
        try { return JSON.parse(raw.slice(objStart, objEnd + 1)); } catch { /* fallthrough */ }
      }
      const arrStart = raw.indexOf("[");
      const arrEnd = raw.lastIndexOf("]");
      if (arrStart >= 0 && arrEnd > arrStart) {
        try { return arrayToDecision(JSON.parse(raw.slice(arrStart, arrEnd + 1))); } catch { /* fallthrough */ }
      }
      throw new Error(`VLM response is not JSON: ${raw.slice(0, 300)}`);
    }
  }

  function buildEndpoint(baseUrl) {
    const trimmed = String(baseUrl || "").trim();
    if (!trimmed) throw new Error("Base URL is empty");
    return trimmed.replace(/\/+$/, "") + "/chat/completions";
  }

  async function callChatCompletion({
    endpoint,
    apiKey,
    model,
    systemPrompt,
    userText,
    images,
    extraHeaders,
    timeoutMs
  }) {
    const isClaude = String(model || "").toLowerCase().includes("claude");
    let finalSystem = systemPrompt;
    if (isClaude) {
      finalSystem += "\n\nIMPORTANT: respond with ONLY a valid JSON object, no markdown, starting with { and ending with }.";
    }
    const userContent = [{ type: "text", text: userText }];
    for (const url of images) {
      userContent.push({
        type: "image_url",
        image_url: { url, detail: "high" }
      });
    }
    const payload = {
      model,
      temperature: 0,
      max_tokens: 1024,
      messages: [
        { role: "system", content: finalSystem },
        { role: "user", content: userContent }
      ]
    };
    if (!isClaude) payload.response_format = { type: "json_object" };

    const headers = Object.assign(
      {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      extraHeaders || {}
    );

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs || DEFAULT_TIMEOUT_MS);
    let resp;
    try {
      resp = await fetch(endpoint, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }

    const data = await resp.json().catch(() => null);
    if (!resp.ok) {
      throw new Error(data?.error?.message || `VLM failed: HTTP ${resp.status}`);
    }
    const message = data?.choices?.[0]?.message;
    if (!message) throw new Error("VLM response has no choices");
    const rawContent = message.content;
    let text;
    if (Array.isArray(rawContent)) {
      text = rawContent.map((c) => (c && typeof c === "object" ? c.text || "" : "")).join("");
    } else {
      text = String(rawContent || "");
    }
    try {
      console.info("[hcaptcha-bridge] vlm raw response:", text.slice(0, 500));
    } catch { /* console missing in some envs */ }
    const decision = extractJsonObject(text);
    decision._raw_text = text;
    return decision;
  }

  /* ---------- Top-level: askVLM ---------- */

  function buildClickActionFromDecision(decision, candidates, fullWidth, fullHeight) {
    let raw = decision.selected_ids;
    if (raw == null && Array.isArray(decision.points)) {
      // Some models echo the candidates as bare points; let direct-coords pass through.
      return {
        action: "click",
        points: decision.points,
        _decision: decision,
        _mode: "vlm_click_direct"
      };
    }
    if (raw == null) raw = [];
    if (typeof raw === "string") raw = [raw];
    if (!Array.isArray(raw)) {
      throw new Error(`selected_ids has invalid type: ${typeof raw}; raw=${JSON.stringify(decision).slice(0, 200)}`);
    }
    const candMap = new Map(candidates.map((c) => [String(c.id).trim().toUpperCase(), c]));
    const selected = [];
    for (const r of raw) {
      const cid = String(r || "").trim().toUpperCase();
      if (cid && candMap.has(cid) && !selected.includes(cid)) selected.push(cid);
    }
    if (!selected.length) {
      // Empty selected_ids: model says nothing matches. Return skip so
      // bgSolveOnce can press "Skip Challenge" instead of submitting wrong
      // answers. Keep diagnostic info in the action object.
      return {
        action: "skip",
        _decision: decision,
        _mode: "vlm_click_empty",
        _empty_selected_ids: true
      };
    }
    const points = selected.map((cid) => {
      const [cx, cy] = candMap.get(cid).center;
      return [cx / Math.max(fullWidth, 1), cy / Math.max(fullHeight, 1)];
    });
    return {
      action: "click",
      points,
      _selected_ids: selected,
      _decision: decision,
      _mode: "vlm_click"
    };
  }

  function buildDragActionFromDecision(decision, candidates, fullWidth, fullHeight) {
    const candMap = new Map(candidates.map((c) => [String(c.id).trim().toUpperCase(), c]));
    const sourceId = String(decision.source_id || "").trim().toUpperCase();
    const targetId = String(decision.target_id || "").trim().toUpperCase();
    if (!sourceId || !candMap.has(sourceId)) {
      throw new Error(`Invalid source_id from VLM: ${sourceId}`);
    }
    if (!targetId || !candMap.has(targetId)) {
      throw new Error(`Invalid target_id from VLM: ${targetId}`);
    }
    const src = candMap.get(sourceId).center;
    const dst = candMap.get(targetId).center;
    return {
      action: "drag",
      from: [src[0] / Math.max(fullWidth, 1), src[1] / Math.max(fullHeight, 1)],
      to: [dst[0] / Math.max(fullWidth, 1), dst[1] / Math.max(fullHeight, 1)],
      _source_id: sourceId,
      _target_id: targetId,
      _decision: decision,
      _mode: "vlm_drag"
    };
  }

  /* Direct fallback: no detection, ask the model for normalized 0..1
     coordinates exactly like the original bridge.zip logic. Used when
     candidate detection fails (e.g. weird challenge layout). */

  function fallbackSystemPrompt(mode) {
    if (mode === "drag") {
      return (
        "Ты решаешь hCaptcha drag-and-drop. Возвращай только JSON: " +
        '{"action":"drag","from":[x,y],"to":[x,y]} с координатами 0..1 относительно изображения.'
      );
    }
    return (
      "Ты решаешь hCaptcha click. Возвращай только JSON: " +
      '{"action":"click","points":[[x,y],...]} с координатами 0..1 относительно изображения.'
    );
  }

  async function askVLM(opts) {
    const { settings, taskText, screenshotDataUrl, submitText, providerHeaders } = opts;
    const apiKey = settings.apiKey;
    if (!apiKey) throw new Error("API key is empty");
    const endpoint = buildEndpoint(settings.baseUrl);
    const model = settings.model;

    const { imageData, width, height } = await dataUrlToImageData(screenshotDataUrl);
    const detection = detectCandidates(imageData, taskText);
    try {
      console.info("[hcaptcha-bridge] askVLM", {
        endpoint,
        model,
        taskText: String(taskText || "").slice(0, 200),
        imageSize: { width, height },
        detection: { kind: detection.kind, count: detection.candidates.length }
      });
    } catch { /* console missing */ }

    if (detection.kind === "grid" || detection.kind === "object") {
      const overlay = await drawOverlay(screenshotDataUrl, detection.candidates, "Click candidates");
      const meta = candidateMetadata(detection.candidates, width, height);
      const decision = await callChatCompletion({
        endpoint,
        apiKey,
        model,
        systemPrompt: clickSystemPrompt(),
        userText: clickUserText(taskText, meta, submitText),
        images: [screenshotDataUrl, overlay],
        extraHeaders: providerHeaders,
        timeoutMs: settings.timeoutMs
      });
      const action = buildClickActionFromDecision(decision, detection.candidates, width, height);
      action._candidate_meta = meta;
      action._detection_kind = detection.kind;
      return action;
    }

    if (detection.kind === "drag") {
      const overlay = await drawOverlay(screenshotDataUrl, detection.candidates, "Drag candidates");
      const meta = candidateMetadata(detection.candidates, width, height);
      const decision = await callChatCompletion({
        endpoint,
        apiKey,
        model,
        systemPrompt: dragSystemPrompt(),
        userText: dragUserText(taskText, meta, submitText),
        images: [screenshotDataUrl, overlay],
        extraHeaders: providerHeaders,
        timeoutMs: settings.timeoutMs
      });
      const action = buildDragActionFromDecision(decision, detection.candidates, width, height);
      action._candidate_meta = meta;
      action._detection_kind = "drag";
      return action;
    }

    /* Fallback: no candidates detected — direct coords mode. */
    const fallbackMode = detection.kind === "drag-fallback" ? "drag" : "click";
    const decision = await callChatCompletion({
      endpoint,
      apiKey,
      model,
      systemPrompt: fallbackSystemPrompt(fallbackMode),
      userText: `Prompt: ${taskText || ""}\nSubmit button text: ${submitText || ""}`,
      images: [screenshotDataUrl],
      extraHeaders: providerHeaders,
      timeoutMs: settings.timeoutMs
    });
    decision._mode = `fallback_${fallbackMode}`;
    decision._detection_kind = detection.kind;
    return decision;
  }

  root.VLMProtocol = {
    askVLM,
    detectCandidates,
    drawOverlay,
    candidateMetadata,
    extractJsonObject,
    buildEndpoint,
    detectChallengeMode,
    /* Exported for tests / advanced reuse. */
    _internals: {
      detectGrid,
      buildGridCandidates,
      buildObjectCandidates,
      buildDragCandidates,
      runsAboveThreshold,
      pickTopRuns,
      runsAreBalanced
    }
  };
})(typeof self !== "undefined" ? self : globalThis);
