// ================================
// FrameLab User Interface
// ================================

// ▼ Worker API
const WORKER_LIST_API = "https://framelab.narun091525-b98.workers.dev?mode=list";

// ▼ DOM elements
const imageInput = document.getElementById("imageInput");
const frameSelect = document.getElementById("frameSelect");
const frameOptions = document.getElementById("frameOptions");
const canvas = document.getElementById("canvas");
const ctx = canvas.getContext("2d");
const saveBtn = document.getElementById("saveBtn");
const resetBtn = document.getElementById("resetBtn");

// ▼ Image objects / frame data
let baseImage = null;
let frameImage = null;
let frames = [];
let selectedFrameUrl = "";
let frameLoadToken = 0;

// ▼ 外側透明領域のマスク
let frameOuterMask = null;
let frameMaskStatus = "none"; // "ready" / "ambiguous" / "none"

// ▼ Transform parameters
let scale = 1;
let minScale = 0.3;
let maxScale = 4;
let offsetX = 0;
let offsetY = 0;

// ================================
// ▼ Fetch frame list from Worker
// ================================
async function loadFrames() {
  try {
    const res = await fetch(WORKER_LIST_API, { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const data = await res.json();
    if (!data.success || !data.data || !Array.isArray(data.data.frames)) {
      throw new Error("フレーム一覧の形式が正しくありません。");
    }

    frames = data.data.frames.filter(frame => frame && frame.url);
    renderFrameOptions();

    // 画像が先に選択されていた場合も、最初のフレームを自動適用
    if (baseImage && !selectedFrameUrl && frames.length > 0) {
      selectFrame(frames[0].url);
    }
  } catch (err) {
    console.error("フレーム一覧取得エラー:", err);
    frames = [];
    renderFrameOptions();
  }
}

// ================================
// ▼ Frame thumbnails
// ================================
function renderFrameOptions() {
  frameOptions.replaceChildren();
  frameSelect.innerHTML = '<option value="">未選択</option>';

  frames.forEach((frame) => {
    const name = frame.displayName || frame.filename || "名称未設定";

    const option = document.createElement("option");
    option.value = frame.url;
    option.textContent = name;
    frameSelect.appendChild(option);

    const button = document.createElement("button");
    button.type = "button";
    button.className = "frame-option";
    button.setAttribute("aria-pressed", String(frame.url === selectedFrameUrl));
    button.setAttribute("aria-label", name);

    const image = document.createElement("img");
    image.src = frame.url;
    image.alt = "";
    image.loading = "lazy";
    image.crossOrigin = "anonymous";

    const caption = document.createElement("span");
    caption.textContent = name;

    button.append(image, caption);
    button.addEventListener("click", () => selectFrame(frame.url));
    frameOptions.appendChild(button);
  });
}

function updateSelectedFrameUI() {
  frameSelect.value = selectedFrameUrl;
  frameOptions.querySelectorAll(".frame-option").forEach((button, index) => {
    const frame = frames[index];
    button.setAttribute("aria-pressed", String(Boolean(frame && frame.url === selectedFrameUrl)));
  });
}

// ================================
// ▼ Detect outer transparent area
// ================================
// 画像の外周につながっている透明部分だけを検出します。
// 三日月型など、内側との境界が曖昧な場合は加工せず、写真のはみ出しを許容します。
function buildOuterTransparentMask(image) {
  const w = image.naturalWidth;
  const h = image.naturalHeight;
  if (!w || !h) return { status: "none", canvas: null };

  const source = document.createElement("canvas");
  source.width = w;
  source.height = h;

  const sourceCtx = source.getContext("2d", { willReadFrequently: true });
  sourceCtx.drawImage(image, 0, 0, w, h);

  let pixels;
  try {
    pixels = sourceCtx.getImageData(0, 0, w, h).data;
  } catch (error) {
    console.warn("フレームの透明領域を判定できないため、通常表示にします。", error);
    return { status: "ambiguous", canvas: null };
  }

  // 四隅に不透明な画素がある場合、黒・白などの背景が画像自体に
  // 描かれている可能性が高いため、背景を壊さないよう加工しない。
  const cornerSamples = [
    [0, 0], [w - 1, 0], [0, h - 1], [w - 1, h - 1]
  ];
  let opaqueCorners = 0;
  for (const [x, y] of cornerSamples) {
    if (pixels[(y * w + x) * 4 + 3] > 16) opaqueCorners++;
  }
  if (opaqueCorners >= 2) {
    return { status: "none", canvas: null };
  }

  // フレーム本体の不透明画素の外接範囲を取得。
  // 白・黒などの色ではなく、PNGのアルファ値だけを使う。
  let minX = w;
  let minY = h;
  let maxX = -1;
  let maxY = -1;
  const alphaThreshold = 16;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (pixels[(y * w + x) * 4 + 3] > alphaThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX <= minX || maxY <= minY) {
    return { status: "ambiguous", canvas: null };
  }

  const boxW = maxX - minX + 1;
  const boxH = maxY - minY + 1;
  const aspect = Math.min(boxW, boxH) / Math.max(boxW, boxH);

  // 円形・円弧として扱える程度に縦横比が近いものだけ対象にする。
  // それ以外は誤切り抜きを避けて元の表示を維持。
  if (aspect < 0.78) {
    return { status: "ambiguous", canvas: null };
  }

  const centerX = (minX + maxX) / 2;
  const centerY = (minY + maxY) / 2;
  const radiusX = boxW / 2;
  const radiusY = boxH / 2;

  // 画像の端で切れている円弧や、装飾の小さな欠けを補うため、
  // 外接範囲から円を推定する。少し余裕を持たせて枠の下を削りにくくする。
  const radius = Math.min(radiusX, radiusY) * 1.015;
  const normalizedRadius = radius / (Math.min(w, h) / 2);

  // 極端に小さい／大きい円は推定ミスの可能性があるため対象外
  if (normalizedRadius < 0.55 || normalizedRadius > 1.08) {
    return { status: "ambiguous", canvas: null };
  }

  const mask = document.createElement("canvas");
  mask.width = w;
  mask.height = h;
  const maskCtx = mask.getContext("2d");
  const maskData = maskCtx.createImageData(w, h);

  // 円の外側だけ白くする（白=写真を消す）。
  // 円弧が途切れていても、推定した円を一周させて補完する。
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - centerX;
      const dy = y - centerY;
      if (dx * dx + dy * dy > radius * radius) {
        const k = (y * w + x) * 4;
        maskData.data[k] = 255;
        maskData.data[k + 1] = 255;
        maskData.data[k + 2] = 255;
        maskData.data[k + 3] = 255;
      }
    }
  }

  maskCtx.putImageData(maskData, 0, 0);
  return { status: "ready", canvas: mask };
}

// 写真だけを一時キャンバスに描き、外側透明領域を除去してから合成する。
// 保存時の白背景まで消してしまわないよう、destination-outは写真レイヤー内だけで使う。
function drawPhotoWithOuterMask(targetCtx, targetWidth, targetHeight, image, x, y, width, height) {
  if (!frameOuterMask || frameMaskStatus !== "ready") {
    targetCtx.drawImage(image, x, y, width, height);
    return;
  }

  const photoLayer = document.createElement("canvas");
  photoLayer.width = targetWidth;
  photoLayer.height = targetHeight;
  const photoCtx = photoLayer.getContext("2d");

  photoCtx.drawImage(image, x, y, width, height);
  photoCtx.globalCompositeOperation = "destination-out";
  photoCtx.drawImage(frameOuterMask, 0, 0, targetWidth, targetHeight);
  photoCtx.globalCompositeOperation = "source-over";

  targetCtx.drawImage(photoLayer, 0, 0);
}

function selectFrame(url) {
  selectedFrameUrl = url || "";
  frameImage = null;
  frameOuterMask = null;
  frameMaskStatus = "none";
  const token = ++frameLoadToken;
  updateSelectedFrameUI();

  if (!url) {
    redraw();
    return;
  }

  const nextImage = new Image();
  nextImage.crossOrigin = "anonymous";
  nextImage.onload = () => {
    if (token !== frameLoadToken) return;

    frameImage = nextImage;
    const result = buildOuterTransparentMask(nextImage);
    frameMaskStatus = result.status;
    frameOuterMask = result.canvas;

    if (frameMaskStatus === "ambiguous") {
      console.info("このフレームは透明領域の内外を判別できないため、通常表示にします。");
    }

    redraw();
  };

  nextImage.onerror = () => {
    if (token !== frameLoadToken) return;
    console.error("フレーム画像を読み込めませんでした:", url);
    frameImage = null;
    frameOuterMask = null;
    frameMaskStatus = "none";
    selectedFrameUrl = "";
    updateSelectedFrameUI();
    redraw();
  };

  const separator = url.includes("?") ? "&" : "?";
  nextImage.src = `${url}${separator}t=${Date.now()}`;
}

// ================================
// ▼ Canvas resizing
// ================================
function resizeCanvas() {
  const size = canvas.clientWidth;
  if (!size) return;
  if (canvas.width === size && canvas.height === size) return;

  canvas.width = size;
  canvas.height = size;
  redraw();
}

window.addEventListener("DOMContentLoaded", () => {
  loadFrames();
  requestAnimationFrame(resizeCanvas);

  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("line")) {
    document.getElementById("lineGuide").style.display = "block";
  }
});

window.addEventListener("resize", resizeCanvas);

// ================================
// ▼ Load baseImage
// ================================
imageInput.addEventListener("change", (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onerror = () => alert("画像を読み込めませんでした。");
  reader.onload = () => {
    const nextImage = new Image();
    nextImage.onload = () => {
      baseImage = nextImage;

      const cw = canvas.width;
      const ch = canvas.height;
      const iw = baseImage.width;
      const ih = baseImage.height;

      const fitScale = Math.min(cw / iw, ch / ih);
      scale = fitScale;
      minScale = fitScale * 0.3;
      offsetX = cw / 2 - (iw * scale) / 2;
      offsetY = ch / 2 - (ih * scale) / 2;

      // 選択済みフレームがなければ、最初の登録フレームを自動適用
      if (!selectedFrameUrl && frames.length > 0) {
        selectFrame(frames[0].url);
      } else {
        redraw();
      }
    };
    nextImage.onerror = () => alert("画像を読み込めませんでした。");
    nextImage.src = reader.result;
  };
  reader.readAsDataURL(file);
});

// ================================
// ▼ Pinch distance / center
// ================================
function getDistance(touches) {
  const dx = touches[0].clientX - touches[1].clientX;
  const dy = touches[0].clientY - touches[1].clientY;
  return Math.sqrt(dx * dx + dy * dy);
}

function getCenter(touches) {
  return {
    x: (touches[0].clientX + touches[1].clientX) / 2,
    y: (touches[0].clientY + touches[1].clientY) / 2
  };
}

let isDragging = false;
let lastX = null;
let lastY = null;
let lastDist = null;

// ================================
// ▼ Touch: drag / pinch zoom
// ================================
canvas.addEventListener("touchstart", (e) => {
  const rect = canvas.getBoundingClientRect();

  if (e.touches.length === 1) {
    isDragging = true;
    lastX = e.touches[0].clientX - rect.left;
    lastY = e.touches[0].clientY - rect.top;
  } else if (e.touches.length === 2) {
    isDragging = false;
    lastDist = getDistance(e.touches);
  }
}, { passive: true });

canvas.addEventListener("touchmove", (e) => {
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();

  if (e.touches.length === 2) {
    const dist = getDistance(e.touches);
    const center = getCenter(e.touches);
    const cx = center.x - rect.left;
    const cy = center.y - rect.top;

    if (lastDist === null) lastDist = dist;
    const oldScale = scale;
    const delta = (dist - lastDist) * 0.004;
    scale = Math.max(minScale, Math.min(maxScale, scale + delta));

    const zoomRatio = scale / oldScale;
    offsetX = cx - (cx - offsetX) * zoomRatio;
    offsetY = cy - (cy - offsetY) * zoomRatio;

    lastDist = dist;
    redraw();
    return;
  }

  if (e.touches.length === 1 && isDragging) {
    const x = e.touches[0].clientX - rect.left;
    const y = e.touches[0].clientY - rect.top;
    offsetX += x - lastX;
    offsetY += y - lastY;
    lastX = x;
    lastY = y;
    redraw();
  }
}, { passive: false });

canvas.addEventListener("touchend", (e) => {
  if (e.touches.length === 1) {
    const rect = canvas.getBoundingClientRect();
    lastX = e.touches[0].clientX - rect.left;
    lastY = e.touches[0].clientY - rect.top;
    isDragging = true;
  } else {
    isDragging = false;
    lastX = null;
    lastY = null;
  }
  lastDist = null;
});

// ================================
// ▼ PC: Drag move
// ================================
canvas.addEventListener("mousedown", (e) => {
  if (e.button !== 0) return;
  const rect = canvas.getBoundingClientRect();
  isDragging = true;
  lastX = e.clientX - rect.left;
  lastY = e.clientY - rect.top;
});

canvas.addEventListener("mousemove", (e) => {
  if (!isDragging) return;
  const rect = canvas.getBoundingClientRect();
  const x = e.clientX - rect.left;
  const y = e.clientY - rect.top;

  offsetX += x - lastX;
  offsetY += y - lastY;
  lastX = x;
  lastY = y;
  redraw();
});

window.addEventListener("mouseup", () => { isDragging = false; });
canvas.addEventListener("mouseleave", () => { isDragging = false; });

// ================================
// ▼ PC: Wheel zoom
// ================================
canvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const mx = e.clientX - rect.left;
  const my = e.clientY - rect.top;

  const oldScale = scale;
  const delta = e.deltaY > 0 ? -0.05 : 0.05;
  scale = Math.max(minScale, Math.min(maxScale, scale + delta));
  const zoomRatio = scale / oldScale;

  offsetX = mx - (mx - offsetX) * zoomRatio;
  offsetY = my - (my - offsetY) * zoomRatio;
  redraw();
}, { passive: false });

// ================================
// ▼ Drawing process
// ================================
function redraw() {
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  if (baseImage) {
    const drawW = baseImage.width * scale;
    const drawH = baseImage.height * scale;
    drawPhotoWithOuterMask(
      ctx, canvas.width, canvas.height,
      baseImage, offsetX, offsetY, drawW, drawH
    );
  }

  if (frameImage && frameImage.complete && frameImage.naturalWidth > 0) {
    ctx.drawImage(frameImage, 0, 0, canvas.width, canvas.height);
  }
}

// ================================
// ▼ High-resolution save（Safari＝表示のみ）
// ================================
function saveHighRes() {
  if (!baseImage) {
    alert("画像が選択されていません。");
    return;
  }

  const scaleFactor = 3;
  const saveCanvas = document.createElement("canvas");
  saveCanvas.width = canvas.width * scaleFactor;
  saveCanvas.height = canvas.height * scaleFactor;
  const sctx = saveCanvas.getContext("2d");

  // 既存仕様を維持：保存画像の背景は白
  sctx.fillStyle = "#ffffff";
  sctx.fillRect(0, 0, saveCanvas.width, saveCanvas.height);

  const drawW = baseImage.width * scale * scaleFactor;
  const drawH = baseImage.height * scale * scaleFactor;
  const x = offsetX * scaleFactor;
  const y = offsetY * scaleFactor;

  drawPhotoWithOuterMask(
    sctx, saveCanvas.width, saveCanvas.height,
    baseImage, x, y, drawW, drawH
  );

  if (frameImage && frameImage.complete && frameImage.naturalWidth > 0) {
    sctx.drawImage(frameImage, 0, 0, saveCanvas.width, saveCanvas.height);
  }

  const now = new Date();
  const filename =
    `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}` +
    `${String(now.getDate()).padStart(2, "0")}_` +
    `${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}` +
    `${String(now.getSeconds()).padStart(2, "0")}.png`;

  const ua = navigator.userAgent;
  const isSafari = /^((?!chrome|android).)*safari/i.test(ua);

  if (isSafari) {
    saveCanvas.toBlob((blob) => {
      if (!blob) {
        alert("画像を保存できませんでした。");
        return;
      }
      const blobURL = URL.createObjectURL(blob);
      window.location.href = blobURL;
      alert("Safariでは画像が表示されます。表示された画像を長押しして保存してください。");
    }, "image/png");
    return;
  }

  saveCanvas.toBlob((blob) => {
    if (!blob) {
      alert("画像を保存できませんでした。");
      return;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, "image/png");
}

// ================================
// ▼ Full reset
// ================================
resetBtn.addEventListener("click", () => {
  baseImage = null;
  frameImage = null;
  frameOuterMask = null;
  frameMaskStatus = "none";
  selectedFrameUrl = "";
  frameLoadToken++;

  scale = 1;
  minScale = 0.3;
  offsetX = 0;
  offsetY = 0;

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  imageInput.value = "";
  frameSelect.value = "";
  updateSelectedFrameUI();
});

// ================================
// ▼ Save button
// ================================
saveBtn.addEventListener("click", saveHighRes);
