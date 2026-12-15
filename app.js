"use strict";

(() => {
  const byId = (id) => document.getElementById(id);
  const video = byId("video");
  const frame = byId("videoFrame");
  const dialog = byId("exportDialog");
  const track = byId("timelineTrack");
  const dropZone = byId("dropZone");
  const startInput = byId("startTime");
  const endInput = byId("endTime");
  const viewport = byId("cropViewport");
  const colorPickerLayer = byId("colorPickerLayer");
  const shapeTiming = byId("shapeTiming");
  const undoStack = [];
  const redoStack = [];
  let selectedSegment = 0;
  let selectedCaption = -1;
  let selectedShape = -1;
  let pendingGesture = null;
  let dirtyCaption = false;
  let audioContext = null;
  let gainNode = null;
  let outputDuration = 0;
  const mediaControls = [
    "playBtn", "seekRange", "rotateLeft", "rotateRight", "flipH", "flipV",
    "muteBtn", "resetBtn", "startTime", "endTime", "setStart", "setEnd",
    "startRange", "endRange", "exportBtn", "undoBtn", "redoBtn", "splitBtn",
    "deleteSegmentBtn", "editCropBtn", "cropRatio", "cropX", "cropY", "volume", "fadeIn", "fadeOut",
    "captionKind", "captionText", "captionStart", "captionEnd", "addCaptionBtn",
    "updateCaptionBtn", "deleteCaptionBtn", "resolution", "quality", "compactPreset"
  ];
  let source = null;
  let edits = null;
  let importing = false;
  let activeExport = null;
  let playable = false;
  let animation = 0;
  let dragDepth = 0;
  let previewRequest = null;
  let triedPreviewProxy = false;
  let stopSampling = null;
  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  if (location.protocol === "file:") {
    for (const id of ["fileInput", "importBtn", "emptyImportBtn"]) byId(id).disabled = true;
    announce("請關閉此頁，並從資料夾雙擊『開啟硬剪.cmd』。", true);
    return;
  }

  const previewZoom = new PreviewZoom(byId, resizePreview, () => selectShape(-1));
  const mediaLayers = new MediaLayers(byId("mediaLayers"), announce);
  const joinQueue = new JoinQueue(byId, formatTime);

  const cropEditor = new CropEditor(byId, (crop) => {
    if (crop) {
      edit(() => { edits.crop = crop; });
      announce("已套用裁切框，可按復原還原。");
    } else {
      resizePreview();
      drawTime();
      refreshControls();
    }
  });

  const shapeCanvas = new ShapeCanvas(byId("shapeCanvas"), {
    onSelect: selectShape,
    onChange(index, shape, final) {
      edit(() => { edits.shapes[index] = shape; }, "moveShape");
      if (final) finishGesture();
    },
    onPolygon: addPolygon,
    onDraft(count) {
      byId("polygonHint").textContent = count < 3
        ? "在畫面點選至少三個頂點（已選 " + count + " 點）"
        : "已選 " + count + " 點，可點起點封閉圖形";
      byId("undoPoint").disabled = count === 0;
      byId("finishPolygon").disabled = count < 3;
    },
    onCancel() {
      refreshControls();
      announce("已取消繪製。");
    },
    onError(message) { announce(message, true); },
  });

  byId("editCropBtn").addEventListener("click", () => {
    if (!source || !playable || video.readyState < 2 || importing || activeExport || cropEditor.active) return;
    finishGesture();
    video.pause();
    const { width, height } = previewGeometry();
    cropEditor.open(edits.crop, width, height);
    if (window.matchMedia("(max-width: 800px)").matches) {
      frame.closest(".preview-panel")?.scrollIntoView({ block: "start" });
    }
  });

  function formatTime(value, precision = 2) {
    const unit = 10 ** precision;
    const ticks = Math.round(Math.max(0, value || 0) * unit);
    const seconds = Math.floor(ticks / unit);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    const pad = (n) => String(n).padStart(2, "0");
    const fraction = precision ? "." + String(ticks % unit).padStart(precision, "0") : "";
    return (hours ? hours + ":" : "") + pad(minutes) + ":" + pad(seconds % 60) + fraction;
  }

  function readTime(text) {
    const fields = text.trim().replace(",", ".").split(":");
    if (fields.length > 3 || !fields.every((field, index) =>
      (index === fields.length - 1 ? /^\d+(?:\.\d+)?$/ : /^\d+$/).test(field)
      && (index === 0 || Number(field) < 60))) return NaN;
    return fields.reduce((value, field) => value * 60 + Number(field), 0);
  }

  function announce(message, isError = false) {
    const status = byId("status");
    status.textContent = message;
    status.classList.toggle("is-error", isError);
  }

  async function request(url, options = {}) {
    let response;
    try {
      response = await fetch(url, { cache: "no-store", ...options });
    } catch (error) {
      if (error.name === "AbortError") throw error;
      throw new Error("無法連上本機剪輯服務，請確認啟動程式仍在執行。");
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "本機服務處理失敗（" + response.status + "）。");
    return data;
  }

  function editingPreview() {
    return cropEditor.active || shapeCanvas.drawing || !colorPickerLayer.hidden;
  }

  function refreshControls() {
    const busy = importing || Boolean(activeExport) || editingPreview();
    previewZoom.setEnabled(playable && !busy, Boolean(source) && !cropEditor.active);
    for (const id of ["joinInput", "addJoinBtn", "moreJoinBtn", "applyJoin", "cancelJoin"]) {
      byId(id).disabled = !source || busy;
    }
    joinQueue.update(outputDuration, busy);
    for (const id of mediaControls) byId(id).disabled = !source || busy;
    for (const id of ["playBtn", "seekRange", "setStart", "setEnd", "splitBtn", "editCropBtn"]) {
      byId(id).disabled ||= !playable;
    }
    byId("editCropBtn").disabled ||= video.readyState < 2;
    for (const id of ["muteBtn", "volume", "fadeIn", "fadeOut"]) {
      byId(id).disabled ||= !source?.hasAudio;
    }
    byId("undoBtn").disabled ||= !undoStack.length && !pendingGesture;
    byId("redoBtn").disabled ||= !redoStack.length || Boolean(pendingGesture);
    byId("deleteSegmentBtn").disabled ||= !edits || edits.segments.length < 2;
    for (const id of ["updateCaptionBtn", "deleteCaptionBtn"]) byId(id).disabled ||= selectedCaption < 0;
    if (edits && source) {
      const { width, height, box } = previewGeometry();
      byId("cropX").disabled ||= width - box.width < 1;
      byId("cropY").disabled ||= height - box.height < 1;
    }
    for (const list of ["segmentList", "captionList"]) {
      for (const button of byId(list).querySelectorAll("button")) button.disabled = busy;
    }
    byId("importBtn").disabled = busy;
    byId("emptyImportBtn").disabled = busy;
    byId("fileInput").disabled = busy;
    for (const tab of document.querySelectorAll('input[name="toolTab"]')) tab.disabled = editingPreview();
    for (const control of document.querySelectorAll("#shapeTools :is(button, input, select), #shapeTiming :is(button, input)")) {
      control.disabled = busy || !source || !playable;
    }
    byId("duplicateShape").disabled ||= selectedShape < 0;
    byId("deleteShape").disabled ||= selectedShape < 0;
    byId("pickShapeColor").disabled ||= selectedShape < 0 || video.readyState < 2;
    shapeTiming.hidden = !byId("tabShapes").checked || selectedShape < 0 || shapeCanvas.drawing;
    if (!shapeTiming.hidden) drawShapePlayhead(Editing.outputTime(edits.segments, video.currentTime));
    byId("polygonTools").hidden = !shapeCanvas.drawing;
    if (edits) drawShapes();
    dropZone.setAttribute("aria-busy", String(importing));
  }

  function snapshot() {
    return { source, position: video.currentTime, json: JSON.stringify(edits), selectedSegment, selectedCaption, selectedShape, outputDuration };
  }

  function record(before) {
    if (before.source === source && before.json === JSON.stringify(edits)) return;
    undoStack.push(before);
    if (undoStack.length > 100) undoStack.shift();
    redoStack.length = 0;
  }

  function finishGesture() {
    if (!pendingGesture) return;
    record(pendingGesture.before);
    pendingGesture = null;
    refreshControls();
  }

  function edit(action, gesture = null) {
    if (!source || importing || activeExport || cropEditor.active) return;
    if (pendingGesture && pendingGesture.key !== gesture) finishGesture();
    const before = pendingGesture?.before || snapshot();
    if (gesture) {
      // Every position in the drag uses its initial state. Returning the handle
      // also restores caption ends or fades temporarily clipped by a shorter edit.
      pendingGesture = { key: gesture, before };
      edits = JSON.parse(before.json);
      selectedSegment = before.selectedSegment;
      selectedCaption = before.selectedCaption;
      selectedShape = before.selectedShape;
    }
    action();
    if (gesture === "moveShape" || gesture === "shapeAngleRange") {
      renderShapeAngle(edits.shapes[selectedShape]);
      drawShapes();
      return;
    }
    if (!gesture) record(before);
    renderEdits();
  }

  function history(from, to) {
    if (!source || importing || activeExport || cropEditor.active) return;
    finishGesture();
    if (!from.length) return;
    video.pause();
    to.push(snapshot());
    const saved = from.pop();
    if (saved.source !== source) {
      applySource(saved.source, true);
      video.currentTime = saved.position;
    }
    edits = JSON.parse(saved.json);
    selectedSegment = saved.selectedSegment;
    selectedCaption = saved.selectedCaption;
    selectedShape = saved.selectedShape;
    dirtyCaption = false;
    renderEdits();
    fillCaptionForm();
  }

  function previewGeometry() {
    const sideways = edits.rotation % 180 !== 0;
    const width = sideways ? source.height : source.width;
    const height = sideways ? source.width : source.height;
    return { width, height, box: Editing.cropBox(width, height, edits.crop) };
  }

  function resizePreview() {
    if (!source || !edits || !frame.clientWidth || !frame.clientHeight) return;
    const geometry = previewGeometry();
    const { width, height } = geometry;
    const box = cropEditor.active ? { x: 0, y: 0, width, height } : geometry.box;
    const scale = previewZoom.layout(box, cropEditor.active);
    video.style.width = source.width * scale + "px";
    video.style.height = source.height * scale + "px";
    video.style.left = (width / 2 - box.x) * scale + "px";
    video.style.top = (height / 2 - box.y) * scale + "px";
    video.style.transform = "scale(" + (edits.hflip ? -1 : 1) + "," + (edits.vflip ? -1 : 1)
      + ") rotate(" + edits.rotation + "deg)";
    const shortSide = Math.min(box.width, box.height) * scale;
    byId("titleOverlay").style.fontSize = shortSide * 0.075 + "px";
    byId("subtitleOverlay").style.fontSize = shortSide * 0.052 + "px";
    viewport.style.setProperty("--cue-outline", shortSide * 0.003 + "px");
  }

  function pressed(id, value) {
    byId(id).setAttribute("aria-pressed", String(value));
  }

  function drawTransforms() {
    resizePreview();
    byId("rotationLabel").textContent = edits.rotation + "°";
    pressed("flipH", edits.hflip);
    pressed("flipV", edits.vflip);
    pressed("muteBtn", edits.mute);
    video.muted = edits.mute;
  }

  function drawTime() {
    const now = source ? clamp(video.currentTime || 0, 0, source.duration) : 0;
    byId("currentTime").textContent = formatTime(now);
    const seek = byId("seekRange");
    seek.value = String(now);
    seek.setAttribute("aria-valuetext", formatTime(now));
    const percent = source ? (100 * now / source.duration) + "%" : "0%";
    byId("playhead").style.left = percent;
    seek.style.setProperty("--progress", percent);
    if (!edits) return;
    const output = Editing.outputTime(edits.segments, now);
    byId("outputTime").textContent = formatTime(output);
    if (!shapeTiming.hidden) drawShapePlayhead(output);
    const gain = Editing.gainAt(edits, output, outputDuration);
    if (gainNode) gainNode.gain.value = gain;
    else video.volume = Math.min(1, gain);
    const inFilm = Editing.containing(edits.segments, now) !== -1;
    drawShapes(now, output, inFilm);
    for (const [kind, id] of [["title", "titleOverlay"], ["subtitle", "subtitleOverlay"]]) {
      const cue = !cropEditor.active && inFilm && edits.captions.find((item) => item.kind === kind && item.start <= output && output < item.end);
      const overlay = byId(id);
      const text = cue ? cue.text : "";
      if (overlay.textContent !== text) overlay.textContent = text;
      overlay.hidden = !cue;
    }
  }

  function drawSelection() {
    const { start, end } = edits.segments[selectedSegment];
    startInput.value = formatTime(start, 3);
    endInput.value = formatTime(end, 3);
    for (const [id, time] of [["startRange", start], ["endRange", end]]) {
      const handle = byId(id);
      handle.value = String(time);
      handle.setAttribute("aria-valuetext", formatTime(time, 3));
    }
    const selection = byId("selectedRegion");
    selection.style.left = (100 * start / source.duration) + "%";
    selection.style.width = (100 * (end - start) / source.duration) + "%";
    byId("selectionDuration").textContent = formatTime(outputDuration, 3);
    const regions = document.createDocumentFragment();
    const list = document.createDocumentFragment();
    edits.segments.forEach((part, index) => {
      const region = document.createElement("span");
      region.style.left = 100 * part.start / source.duration + "%";
      region.style.width = 100 * (part.end - part.start) / source.duration + "%";
      regions.append(region);
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.index = index;
      button.setAttribute("aria-pressed", String(index === selectedSegment));
      button.textContent = "片段 " + (index + 1) + " · " + formatTime(part.start) + " – " + formatTime(part.end);
      list.append(button);
    });
    byId("segmentRegions").replaceChildren(regions);
    byId("segmentList").replaceChildren(list);
  }

  function seekTo(value) {
    if (!playable || !Number.isFinite(value)) return;
    const duration = Number.isFinite(video.duration) ? video.duration : source.duration;
    const next = clamp(value, 0, Math.min(source.duration, duration));
    // Assigning currentTime starts a new seek even when a paused frame at this
    // position is already decoding. Let that frame arrive before painting it.
    if (Math.abs(video.currentTime - next) > 0.0001) video.currentTime = next;
    drawTime();
  }

  function fitTimeline() {
    const selected = edits.captions[selectedCaption];
    const shape = edits.shapes[selectedShape];
    const previousLength = pendingGesture?.before.outputDuration ?? outputDuration;
    const nextLength = Editing.duration(edits.segments);
    for (const item of edits.shapes) {
      if (item.start === 0 && item.end === previousLength) {
        item.end = item.type === "video" ? Math.min(nextLength, mediaLayers.assets.get(item.assetId).duration) : nextLength;
      }
    }
    Editing.fitToDuration(edits);
    selectedCaption = edits.captions.indexOf(selected);
    selectedShape = edits.shapes.indexOf(shape);
  }

  function setEdge(edge, value, fromText = false, gesture = null) {
    if (!source || !Number.isFinite(value)) return false;
    const part = edits.segments[selectedSegment];
    const gap = Math.min(0.01, part.end - part.start);
    const low = edge === "start" ? (edits.segments[selectedSegment - 1]?.end ?? 0) : part.start + gap;
    const high = edge === "end" ? (edits.segments[selectedSegment + 1]?.start ?? source.duration) : part.end - gap;
    if (fromText && (value < low - 0.00051 || value > high + 0.00051)) return false;
    video.pause();
    const next = clamp(value, low, high);
    edit(() => {
      edits.segments[selectedSegment][edge] = next;
      fitTimeline();
    }, gesture);
    seekTo(next);
    if (!dirtyCaption) fillCaptionForm();
    return true;
  }

  for (const [edge, input, id] of [["start", startInput, "startRange"], ["end", endInput, "endRange"]]) {
    const handle = byId(id);
    handle.addEventListener("input", () => setEdge(edge, Number(handle.value), false, id));
    handle.addEventListener("change", finishGesture);
    handle.addEventListener("blur", finishGesture);
    input.addEventListener("change", () => {
      if (!setEdge(edge, readTime(input.value), true)) {
        drawSelection();
        announce("請輸入有效的秒數或 分:秒。片段起點須早於終點，並與前後片段錯開。", true);
      }
    });
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") input.blur();
    });
  }

  for (const [id, edge] of [["setStart", "start"], ["setEnd", "end"]]) {
    byId(id).addEventListener("click", () => {
      if (!setEdge(edge, video.currentTime, true)) {
        announce(edge === "start" ? "起點必須早於目前終點。" : "終點必須晚於目前起點。", true);
      }
    });
  }

  function renderEdits() {
    outputDuration = Editing.duration(edits.segments);
    drawSelection();
    drawTransforms();
    drawTime();
    byId("cropRatio").value = edits.crop.ratio;
    byId("cropX").value = edits.crop.x;
    byId("cropY").value = edits.crop.y;
    byId("volume").value = edits.volume;
    byId("volumeValue").textContent = Math.round(edits.volume * 100) + "%";
    for (const id of ["fadeIn", "fadeOut"]) {
      byId(id).max = outputDuration;
      byId(id).value = +edits[id].toFixed(6);
    }
    byId("resolution").value = edits.resolution;
    byId("quality").value = edits.quality;
    drawCaptionList();
    renderShapeProperties();
    refreshControls();
  }

  function selectSegment(index, position = edits.segments[index].start) {
    finishGesture();
    selectedSegment = index;
    video.pause();
    seekTo(position);
    drawSelection();
    refreshControls();
    if (!dirtyCaption && selectedCaption < 0) fillCaptionForm();
  }

  byId("segmentList").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-index]");
    if (!button || button.disabled) return;
    selectSegment(Number(button.dataset.index));
    byId("segmentList").children[selectedSegment]?.focus({ preventScroll: true });
  });

  byId("splitBtn").addEventListener("click", () => {
    const position = video.currentTime;
    const index = Editing.containing(edits.segments, position);
    const part = edits.segments[index];
    if (!part || position - part.start < 0.01 || part.end - position < 0.01) {
      announce("請先把播放頭移到要分割的片段內，並與兩端留一點距離。", true);
      return;
    }
    video.pause();
    edit(() => {
      edits.segments.splice(index, 1, { start: part.start, end: position }, { start: position, end: part.end });
      selectedSegment = index + 1;
    });
    announce("已在 " + formatTime(position) + " 分割，目前選取右側片段。");
  });

  byId("deleteSegmentBtn").addEventListener("click", () => {
    if (edits.segments.length < 2) return;
    video.pause();
    const previousCount = edits.captions.length + edits.shapes.length;
    edit(() => {
      edits.segments.splice(selectedSegment, 1);
      selectedSegment = Math.min(selectedSegment, edits.segments.length - 1);
      fitTimeline();
    });
    seekTo(edits.segments[selectedSegment].start);
    dirtyCaption = false;
    fillCaptionForm();
    announce(previousCount > edits.captions.length + edits.shapes.length
      ? "已移除片段與超出成品長度的標註，可按復原還原。" : "已刪除片段，其餘片段會依序接合。");
  });

  byId("undoBtn").addEventListener("click", () => history(undoStack, redoStack));
  byId("redoBtn").addEventListener("click", () => history(redoStack, undoStack));

  byId("cropRatio").addEventListener("change", (event) => edit(() => {
    const ratio = event.target.value;
    if (edits.crop.rect) {
      const { width, height } = previewGeometry();
      edits.crop = Editing.framedCrop(ratio, Editing.fitCrop(edits.crop.rect, ratio, width, height));
    } else {
      edits.crop.ratio = ratio;
    }
  }));
  for (const id of ["cropX", "cropY", "volume"]) {
    const slider = byId(id);
    slider.addEventListener("input", () => {
      const value = Number(slider.value);
      edit(() => {
        if (id === "volume") edits.volume = value;
        else {
          const horizontal = id === "cropX";
          edits.crop[horizontal ? "x" : "y"] = value;
          const rect = edits.crop.rect;
          if (rect) {
            if (horizontal) rect.left = (1 - rect.width) * value;
            else rect.top = (1 - rect.height) * value;
          }
        }
      }, id);
    });
    slider.addEventListener("change", finishGesture);
    slider.addEventListener("blur", finishGesture);
  }
  for (const id of ["fadeIn", "fadeOut"]) {
    byId(id).addEventListener("change", (event) => {
      const value = event.target.valueAsNumber;
      if (!Number.isFinite(value) || value < 0 || value > outputDuration + 1e-7) {
        event.target.value = edits[id];
        announce("淡入或淡出秒數需介於 0 與成品長度之間。", true);
        return;
      }
      edit(() => { edits[id] = Math.min(value, outputDuration); });
    });
  }
  for (const id of ["resolution", "quality"]) {
    byId(id).addEventListener("change", (event) => edit(() => { edits[id] = event.target.value; }));
  }
  byId("compactPreset").addEventListener("click", () => {
    edit(() => { edits.resolution = "720p"; edits.quality = "compact"; });
    announce("已套用 720p 小檔案匯出設定。");
  });

  const shapeNames = { rect: "方形", ellipse: "圓形", triangle: "三角形", grid: "格線", polygon: "自訂多邊形", image: "圖片", video: "子影片" };
  const shapeList = byId("shapeList");
  const shapePicker = byId("shapeFill");
  const shapeOpacity = byId("shapeOpacity");
  const shapeAngle = byId("shapeAngle");
  const shapeAngleRange = byId("shapeAngleRange");
  const shapeSwatches = byId("shapeSwatches").querySelectorAll("button");

  function drawShapes(now = video.currentTime, output = Editing.outputTime(edits.segments, now),
                      inFilm = Editing.containing(edits.segments, now) >= 0) {
    const interactive = byId("tabShapes").checked && video.paused && playable &&
      !importing && !activeExport && !cropEditor.active && colorPickerLayer.hidden;
    const time = inFilm ? output : -1;
    mediaLayers.update(edits.shapes, time, !video.paused && !video.seeking && !video.ended);
    shapeCanvas.update(edits.shapes, selectedShape, time, interactive);
  }

  function drawShapePlayhead(output) {
    byId("shapePlayTime").textContent = formatTime(output, 3);
    byId("shapePlayhead").style.left = 100 * output / outputDuration + "%";
  }

  function renderShapeAngle(shape) {
    const angle = shape.angle ?? 0;
    shapeAngle.value = angle;
    shapeAngleRange.value = angle;
    shapeAngleRange.setAttribute("aria-valuetext", angle + "°");
  }

  function renderShapeProperties() {
    const shapes = edits.shapes;
    const shape = shapes[selectedShape];
    byId("shapeLayers").hidden = shapes.length === 0;
    byId("shapeProperties").hidden = !shape;
    byId("shapeHint").textContent = !shape
      ? "選擇圖片、影片或圖形疊在主畫面上。要前後接續播放，請用時間軸的「拼接影片」。"
      : shape.type === "polygon"
        ? "拖曳旋轉把手調整角度，雙擊多邊形可移動頂點。"
        : "拖曳圖形移動，拉動邊角縮放。拖曳旋轉把手時按住 Shift，可每次轉 15°。";
    const labels = shapes.map((item, i) => (i + 1) + " · " + shapeNames[item.type]);
    if (shapeList.options.length !== labels.length + 1 ||
        labels.some((label, i) => shapeList.options[i + 1].text !== label)) {
      shapeList.replaceChildren(new Option("選擇圖層", "-1"),
        ...labels.map((label, i) => new Option(label, String(i))));
    }
    shapeList.value = String(selectedShape);
    if (!shape) return;
    const asset = mediaLayers.assets.get(shape.assetId);
    byId("assetProperties").hidden = !asset;
    byId("shapeColorLabel").parentElement.hidden = Boolean(asset);
    byId("shapeSwatches").hidden = Boolean(asset);
    byId("shapeFullTime").textContent = shape.type === "video" ? "用完整片長" : "套用整支影片";
    if (asset) {
      byId("assetName").textContent = byId("assetName").title = asset.name;
      byId("assetInfo").textContent = asset.width + " × " + asset.height +
        (shape.type === "video" ? " · " + formatTime(asset.duration) + " · 靜音" : "");
      byId("shapeHint").textContent = shape.type === "video"
        ? "子影片從出現時間開始播放一次，保留主影片聲音。拖曳可移動、縮放和旋轉。"
        : "拖曳圖片可移動、縮放和旋轉。在預覽下方設定出現與消失時間。";
    }
    const grid = shape.type === "grid";
    byId("shapeColorLabel").textContent = grid ? "線色" : "填色";
    byId("gridDimensions").hidden = !grid;
    if (grid) {
      byId("shapeRows").value = shape.rows;
      byId("shapeCols").value = shape.cols;
    }
    shapePicker.value = shape.fill;
    byId("shapeHex").textContent = shape.fill.toUpperCase();
    for (const button of shapeSwatches) {
      button.setAttribute("aria-pressed", String(button.dataset.fill === shape.fill.toUpperCase()));
    }
    shapeOpacity.value = Math.round(shape.opacity * 100);
    byId("shapeOpacityLabel").textContent = shapeOpacity.value + "%";
    renderShapeAngle(shape);
    byId("shapeTimeName").textContent = labels[selectedShape];
    byId("shapeTimeColor").style.backgroundColor = shape.fill;
    byId("shapeTotalTime").textContent = formatTime(outputDuration, 3);
    const interval = byId("shapeInterval");
    interval.style.left = 100 * shape.start / outputDuration + "%";
    interval.style.right = 100 * (1 - shape.end / outputDuration) + "%";
    for (const [id, time] of [["shapeStart", shape.start], ["shapeEnd", shape.end]]) {
      const handle = byId(id + "Range");
      const formatted = formatTime(time, 3);
      byId(id).value = formatted;
      handle.max = String(outputDuration);
      handle.value = String(time);
      handle.setAttribute("aria-valuetext", formatted);
    }
  }

  function revealShape(shape) {
    video.pause();
    const time = Editing.outputTime(edits.segments, video.currentTime);
    if (!shapeCanvas.visible(shape, time) || Editing.containing(edits.segments, video.currentTime) < 0) {
      seekTo(Editing.sourceTime(edits.segments, shape.start));
    }
  }

  function selectShape(index) {
    finishGesture();
    selectedShape = index;
    if (index >= 0) revealShape(edits.shapes[index]);
    renderShapeProperties();
    refreshControls();
  }

  function insertShape(shape) {
    const index = edits.shapes.length;
    edit(() => {
      edits.shapes.push(shape);
      selectedShape = index;
    });
    revealShape(shape);
    byId("shapeCanvas").focus({ preventScroll: true });
  }

  function createShape(type, geometry) {
    const colors = ["#FFB15D", "#6CB4FF", "#4ED5AC", "#FF6459"];
    return {
      type, ...geometry, fill: type === "grid" ? "#FFFFFF" : colors[edits.shapes.length % colors.length],
      opacity: 1, angle: 0, start: 0, end: outputDuration,
    };
  }

  function fitAsset(asset, centerX = .5, centerY = .5, maxWidth = .48, maxHeight = .48) {
    const { box } = previewGeometry();
    const scale = Math.min(maxWidth * box.width / asset.width, maxHeight * box.height / asset.height);
    const width = asset.width * scale / box.width, height = asset.height * scale / box.height;
    return { width, height, x: clamp(centerX - width / 2, 0, 1 - width), y: clamp(centerY - height / 2, 0, 1 - height) };
  }

  function insertAsset(asset) {
    mediaLayers.assets.set(asset.id, asset);
    const layer = createShape(asset.kind, fitAsset(asset));
    layer.assetId = asset.id;
    layer.fill = asset.kind === "image" ? "#6CB4FF" : "#4ED5AC";
    const now = Editing.outputTime(edits.segments, video.currentTime);
    layer.start = now < outputDuration - .001 ? now : 0;
    if (asset.kind === "video") layer.end = Math.min(outputDuration, layer.start + asset.duration);
    insertShape(layer);
    if (window.matchMedia("(max-width: 700px)").matches) {
      frame.closest(".preview-panel").scrollIntoView({ block: "start" });
    }
    announce("已插入「" + asset.name + "」。可在預覽中拖曳調整位置與大小。");
  }

  byId("restoreAspect").addEventListener("click", () => {
    const layer = edits.shapes[selectedShape];
    const asset = mediaLayers.assets.get(layer.assetId);
    setShapeStyle(fitAsset(asset, layer.x + layer.width / 2, layer.y + layer.height / 2, layer.width, layer.height));
  });

  function addPolygon(points) {
    const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
    const x = Math.min(...xs), y = Math.min(...ys);
    const width = Math.max(...xs) - x, height = Math.max(...ys) - y;
    insertShape(createShape("polygon", {
      x, y, width, height,
      points: points.map((p) => ({ x: (p.x - x) / width, y: (p.y - y) / height })),
    }));
  }

  for (const tab of document.querySelectorAll('input[name="toolTab"]')) {
    tab.addEventListener("change", () => {
      finishGesture();
      byId("shapeTools").parentElement.scrollTop = 0;
      if (byId("tabShapes").checked) video.pause();
      refreshControls();
    });
  }
  for (const button of document.querySelectorAll(".shape-palette button")) {
    button.addEventListener("click", () => {
      video.pause();
      finishGesture();
      const type = button.dataset.shape;
      if (Editing.containing(edits.segments, video.currentTime) < 0) seekTo(edits.segments[0].start);
      if (type === "polygon") {
        drawShapes();
        shapeCanvas.startPolygon();
        refreshControls();
      } else {
        const { box } = previewGeometry();
        const side = Math.min(box.width, box.height) * 0.32;
        const grid = type === "grid";
        const width = grid ? 0.72 : side / box.width;
        const height = grid ? 0.72 : side / box.height;
        const offset = (edits.shapes.length % 4) * 0.045;
        const shape = createShape(type, {
          x: (1 - width) / 2 + offset, y: (1 - height) / 2 + offset, width, height,
        });
        if (grid) Object.assign(shape, { rows: 3, cols: 3 });
        insertShape(shape);
      }
      if (window.matchMedia("(max-width: 700px)").matches) {
        frame.closest(".preview-panel").scrollIntoView({ block: "start" });
      }
    });
  }
  byId("finishPolygon").addEventListener("click", () => shapeCanvas.endPolygon());
  byId("undoPoint").addEventListener("click", () => shapeCanvas.undoPoint());
  byId("cancelPolygon").addEventListener("click", () => shapeCanvas.cancelPolygon());
  shapeList.addEventListener("change", () => selectShape(Number(shapeList.value)));
  byId("deleteShape").addEventListener("click", () => {
    video.pause();
    edit(() => {
      edits.shapes.splice(selectedShape, 1);
      selectedShape = Math.min(selectedShape, edits.shapes.length - 1);
    });
  });
  byId("duplicateShape").addEventListener("click", () => {
    const { x, y, width, height, ...shape } = edits.shapes[selectedShape];
    const shift = (position, size) => position + size + 0.045 <= 1 ? position + 0.045 : Math.max(0, position - 0.045);
    insertShape({ ...shape, width, height, x: shift(x, width), y: shift(y, height) });
  });

  function setShapeStyle(changes, gesture) {
    revealShape(edits.shapes[selectedShape]);
    edit(() => Object.assign(edits.shapes[selectedShape], changes), gesture);
  }

  function setColorPicking(active) {
    if (active) {
      finishGesture();
      video.pause();
      byId("sampleSwatch").style.backgroundColor = "transparent";
      byId("sampleHex").textContent = "—";
    }
    colorPickerLayer.hidden = !active;
    byId("colorPickerTools").hidden = !active;
    refreshControls();
    const target = byId(active ? "cancelColorPicker" : "pickShapeColor");
    target.focus({ preventScroll: true });
    if (active) frame.closest(".preview-panel").scrollIntoView({ block: "nearest" });
  }

  const pixel = document.createElement("canvas");
  pixel.width = pixel.height = 1;
  const sampler = pixel.getContext("2d", { willReadFrequently: true });

  function sampleVideoColor(clientX, clientY) {
    if (video.seeking || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
    // The video box extends beyond the crop viewport. Use its full transformed
    // bounds, then undo the CSS flips and rotation in reverse order.
    const rect = video.getBoundingClientRect();
    const sideways = edits.rotation % 180 !== 0;
    const w = sideways ? video.videoHeight : video.videoWidth;
    const h = sideways ? video.videoWidth : video.videoHeight;
    const scale = Math.min(rect.width / w, rect.height / h);
    if (!scale) return null;
    let u = (clientX - rect.left - rect.width / 2) / (w * scale) + 0.5;
    let v = (clientY - rect.top - rect.height / 2) / (h * scale) + 0.5;
    if (edits.hflip) u = 1 - u;
    if (edits.vflip) v = 1 - v;
    if (edits.rotation === 90) [u, v] = [v, 1 - u];
    else if (edits.rotation === 180) [u, v] = [1 - u, 1 - v];
    else if (edits.rotation === 270) [u, v] = [1 - v, u];
    const x = clamp(Math.floor(u * video.videoWidth), 0, video.videoWidth - 1);
    const y = clamp(Math.floor(v * video.videoHeight), 0, video.videoHeight - 1);
    sampler.drawImage(video, x, y, 1, 1, 0, 0, 1, 1);
    const [r, g, b] = sampler.getImageData(0, 0, 1, 1).data;
    return "#" + [r, g, b].map((c) => c.toString(16).padStart(2, "0")).join("").toUpperCase();
  }

  function pickColor(event) {
    if (colorPickerLayer.hidden) return;
    let fill;
    try {
      fill = sampleVideoColor(event.clientX, event.clientY);
    } catch {
      setColorPicking(false);
      announce("無法讀取影片顏色，請改用自訂顏色。", true);
      return;
    }
    if (!fill) {
      if (event.type === "click") announce("正在載入畫面，請稍候再點一次。");
      return;
    }
    byId("sampleSwatch").style.backgroundColor = fill;
    byId("sampleHex").textContent = fill;
    if (event.type === "click") {
      setColorPicking(false);
      setShapeStyle({ fill });
      announce("已套用影片顏色 " + fill + "。");
    }
  }

  byId("pickShapeColor").addEventListener("click", () => setColorPicking(true));
  byId("cancelColorPicker").addEventListener("click", () => setColorPicking(false));
  colorPickerLayer.addEventListener("pointermove", pickColor);
  colorPickerLayer.addEventListener("click", pickColor);

  for (const swatch of shapeSwatches) {
    swatch.style.backgroundColor = swatch.dataset.fill;
    swatch.addEventListener("click", () => setShapeStyle({ fill: swatch.dataset.fill }));
  }
  for (const field of [shapePicker, shapeOpacity]) {
    field.addEventListener("input", () => {
      const changes = field === shapePicker ? { fill: field.value } : { opacity: field.valueAsNumber / 100 };
      setShapeStyle(changes, field.id);
    });
    field.addEventListener("change", finishGesture);
    field.addEventListener("blur", finishGesture);
  }
  function rotateShape(value, gesture = null) {
    if (!Number.isFinite(value)) {
      renderShapeAngle(edits.shapes[selectedShape]);
      announce("請輸入有效的旋轉角度。", true);
      return;
    }
    setShapeStyle({ angle: Editing.normalizeAngle(value) }, gesture);
  }
  for (const [id, delta] of [["shapeRotateLeft", -90], ["shapeRotateRight", 90]]) {
    byId(id).addEventListener("click", () => rotateShape((edits.shapes[selectedShape].angle ?? 0) + delta));
  }
  byId("shapeAngleReset").addEventListener("click", () => rotateShape(0));
  shapeAngle.addEventListener("keydown", (event) => {
    if (event.key === "Escape") renderShapeAngle(edits.shapes[selectedShape]);
    if (event.key === "Enter" || event.key === "Escape") shapeAngle.blur();
  });
  shapeAngle.addEventListener("change", () => rotateShape(shapeAngle.valueAsNumber));
  shapeAngleRange.addEventListener("input", () => rotateShape(shapeAngleRange.valueAsNumber, shapeAngleRange.id));
  shapeAngleRange.addEventListener("change", finishGesture);
  shapeAngleRange.addEventListener("blur", finishGesture);

  for (const [id, key] of [["shapeRows", "rows"], ["shapeCols", "cols"]]) {
    byId(id).addEventListener("change", (event) => {
      const value = event.target.valueAsNumber;
      if (!Number.isInteger(value) || value < 2 || value > 20) {
        announce("格線的行列數請輸入 2 到 20 的整數。", true);
        renderShapeProperties();
        return;
      }
      setShapeStyle({ [key]: value });
    });
  }
  function setShapeEdge(edge, time, gesture = null, atPlayhead = false) {
    const shape = edits.shapes[selectedShape];
    const start = edge === "start";
    const isVideo = shape.type === "video";
    const lastStart = isVideo ? outputDuration : shape.end;
    if (gesture) {
      // Keep the two handles ordered without moving the other endpoint.
      time = start ? Math.min(time, Math.max(0, lastStart - 0.001))
        : Math.max(time, Math.min(outputDuration, shape.start + 0.001));
    }
    if (!start && Math.abs(time - outputDuration) < 0.00051) time = outputDuration;
    if (!(time >= 0 && time <= outputDuration && (start ? time < lastStart - 1e-7 : time > shape.start + 1e-7))) {
      renderShapeProperties();
      announce("請使用成品範圍內的時間，出現時間須早於消失時間。", true);
      return;
    }
    video.pause();
    edit(() => {
      const item = edits.shapes[selectedShape];
      if (isVideo) {
        const duration = mediaLayers.assets.get(item.assetId).duration;
        if (start) {
          const length = item.end >= outputDuration - 1e-7 ? duration : item.end - item.start;
          item.end = Math.min(time + length, outputDuration);
        } else if (time > item.start + duration) {
          time = item.start + duration;
          announce("消失時間已限制在子影片的片尾。");
        }
      }
      item[edge] = time;
    }, gesture);
    if (atPlayhead) {
      announce("已將圖層" + (start ? "出現" : "消失") + "時間設為 " + formatTime(time, 3) + "。");
    } else {
      // The end is exclusive. Preview just inside the visible interval.
      const position = start ? time : Math.max(shape.start, time - 0.001);
      seekTo(Editing.sourceTime(edits.segments, position));
    }
  }

  for (const [edge, suffix] of [["start", "Start"], ["end", "End"]]) {
    const field = byId("shape" + suffix);
    const handle = byId(field.id + "Range");
    field.addEventListener("keydown", (event) => { if (event.key === "Enter") field.blur(); });
    field.addEventListener("change", () => setShapeEdge(edge, readTime(field.value)));
    handle.addEventListener("input", () => setShapeEdge(edge, handle.valueAsNumber, handle.id));
    handle.addEventListener("change", finishGesture);
    handle.addEventListener("blur", finishGesture);
    byId("shapeSet" + suffix).addEventListener("click", () => {
      video.pause();
      setShapeEdge(edge, Editing.outputTime(edits.segments, video.currentTime), null, true);
    });
  }
  byId("shapeTimeTrack").addEventListener("pointerdown", (event) => {
    if (event.target.closest("input") || byId("shapeStartRange").disabled || event.button !== 0) return;
    const rail = byId("shapeInterval").parentElement.getBoundingClientRect();
    const time = clamp((event.clientX - rail.left) / rail.width, 0, 1) * outputDuration;
    scrub(Editing.sourceTime(edits.segments, time));
  });
  byId("shapeFullTime").addEventListener("click", () => {
    const item = edits.shapes[selectedShape];
    if (item.type === "video") {
      const duration = mediaLayers.assets.get(item.assetId).duration;
      const start = Math.min(item.start, Math.max(0, outputDuration - duration));
      setShapeStyle({ start, end: Math.min(outputDuration, start + duration) });
    } else setShapeStyle({ start: 0, end: outputDuration });
  });

  function drawCaptionList() {
    const list = document.createDocumentFragment();
    edits.captions.forEach((cue, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.index = index;
      button.setAttribute("aria-pressed", String(index === selectedCaption));
      const label = cue.kind === "title" ? "標題" : "字幕";
      button.textContent = label + " · " + formatTime(cue.start) + " – " + formatTime(cue.end) + "　" + cue.text;
      list.append(button);
    });
    byId("captionList").replaceChildren(list);
  }

  function fillCaptionForm() {
    if (!edits) return;
    const cue = edits.captions[selectedCaption];
    // At the end of the film, suggest the final three seconds.
    let start = Editing.outputTime(edits.segments, video.currentTime || 0);
    if (start >= outputDuration - 0.01) start = Math.max(0, outputDuration - 3);
    byId("captionStart").value = formatTime(cue ? cue.start : start, 3);
    byId("captionEnd").value = formatTime(cue ? cue.end : Math.min(start + 3, outputDuration), 3);
    byId("captionText").value = cue ? cue.text : "";
    if (cue) byId("captionKind").value = cue.kind;
  }

  const captionFields = ["captionText", "captionKind", "captionStart", "captionEnd"];
  for (const id of captionFields) byId(id).addEventListener("input", () => { dirtyCaption = true; });
  byId("captionList").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-index]");
    if (!button || button.disabled) return;
    const index = Number(button.dataset.index);
    selectedCaption = selectedCaption === index ? -1 : index;
    video.pause();
    if (selectedCaption >= 0) seekTo(Editing.sourceTime(edits.segments, edits.captions[index].start));
    dirtyCaption = false;
    fillCaptionForm();
    drawCaptionList();
    refreshControls();
    byId("captionList").children[index]?.focus({ preventScroll: true });
  });

  function saveCaption(update) {
    const text = byId("captionText").value.trim();
    const kind = byId("captionKind").value;
    const start = readTime(byId("captionStart").value);
    const end = readTime(byId("captionEnd").value);
    if (!text) {
      announce("請先輸入要顯示的文字。", true);
      byId("captionText").focus();
      return;
    }
    if (!(start >= 0 && end > start && start < outputDuration && end <= outputDuration + 0.00051)) {
      announce("文字起訖須位於成品時間內，且終點要晚於起點。", true);
      return;
    }
    const cue = { text, kind, start, end: Math.min(end, outputDuration) };
    const overlaps = edits.captions.some((other, index) =>
      (!update || index !== selectedCaption) && other.kind === kind && other.start < cue.end && cue.start < other.end
    );
    if (overlaps) {
      announce("同類文字的時間重疊了。請調整起訖，或選取原有項目後更新。", true);
      return;
    }
    edit(() => {
      if (update) edits.captions[selectedCaption] = cue;
      else edits.captions.push(cue);
      edits.captions.sort((a, b) => a.start - b.start);
      selectedCaption = edits.captions.indexOf(cue);
    });
    dirtyCaption = false;
    fillCaptionForm();
    video.pause();
    seekTo(Editing.sourceTime(edits.segments, start));
    announce(update ? "已更新文字。" : "已加入文字。");
  }
  byId("addCaptionBtn").addEventListener("click", () => saveCaption(false));
  byId("updateCaptionBtn").addEventListener("click", () => { if (selectedCaption >= 0) saveCaption(true); });
  byId("deleteCaptionBtn").addEventListener("click", () => {
    if (selectedCaption < 0) return;
    edit(() => { edits.captions.splice(selectedCaption, 1); selectedCaption = -1; });
    dirtyCaption = false;
    fillCaptionForm();
    announce("已刪除文字。");
  });

  function applySource(media, preserveHistory = false) {
    previewZoom.reset();
    joinQueue.clear();
    previewRequest?.abort();
    previewRequest = null;
    triedPreviewProxy = false;
    stopSampling?.();
    byId("thumbnailStrip")?.replaceChildren();
    source = media;
    playable = false;
    edits = Editing.create(media.duration);
    if (!preserveHistory) {
      undoStack.length = redoStack.length = 0;
      mediaLayers.assets.clear();
    }
    selectedSegment = 0;
    selectedCaption = -1;
    selectedShape = -1;
    dirtyCaption = false;
    pendingGesture = null;
    byId("emptyState").hidden = true;
    viewport.hidden = false;
    video.hidden = false;
    byId("fileName").textContent = media.name;
    byId("fileName").title = media.name;
    byId("sourceInfo").textContent = [media.width + " × " + media.height,
      media.hasAudio ? "有音訊" : "無音訊"].join("  ·  ");
    byId("durationLabel").textContent = formatTime(media.duration);
    for (const id of ["seekRange", "startRange", "endRange"]) {
      byId(id).min = "0";
      byId(id).max = String(media.duration);
      byId(id).step = "0.001";
    }
    for (let i = 0; i < 5; i++) byId("tick" + i).textContent = formatTime(media.duration * i / 4, 0);
    video.src = media.previewUrl;
    video.load();
    byId("captionKind").value = "subtitle";
    renderEdits();
    fillCaptionForm();
  }

  async function uploadMedia(file, image = false) {
    if (!file.size) throw new Error("這個檔案是空的，請重新選擇素材。");
    const body = image ? await MediaLayers.png(file) : file;
    const media = await request(image ? "api/image" : "api/import", {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", "X-Filename": encodeURIComponent(file.name) },
      body
    });
    if (!media.id || !media.previewUrl || !media.width || !media.height || (!image && !(media.duration > 0))) {
      throw new Error("無法取得素材資訊，請重新選擇檔案。");
    }
    return media;
  }

  async function addMedia(input, kind) {
    const files = [...input.files];
    input.value = "";
    if (!files.length || !source || importing || activeExport || editingPreview()) return;
    finishGesture();
    video.pause();
    importing = true;
    refreshControls();
    try {
      const clips = [];
      for (const file of files) {
        announce("正在匯入「" + file.name + "」 " + (clips.length + 1) + " / " + files.length);
        clips.push(await uploadMedia(file, kind === "image"));
      }
      importing = false;
      if (kind === "join") {
        joinQueue.add(source, clips, outputDuration);
        announce("請確認播放順序，按「套用拼接」即可繼續剪輯。");
      } else {
        insertAsset(clips[0]);
      }
    } catch (error) {
      announce(error.message, true);
    } finally {
      importing = false;
      refreshControls();
    }
  }

  for (const [button, inputId, kind] of [["insertImage", "imageLayerInput", "image"],
    ["insertVideo", "videoLayerInput", "video"], ["addJoinBtn", "joinInput", "join"]]) {
    const input = byId(inputId);
    byId(button).addEventListener("click", () => input.click());
    input.addEventListener("change", () => addMedia(input, kind));
  }
  byId("moreJoinBtn").addEventListener("click", () => byId("joinInput").click());

  async function importFile(file) {
    if (!file || importing || activeExport || editingPreview()) return;
    importing = true;
    video.pause();
    refreshControls();
    announce("正在準備「" + file.name + "」的預覽…");
    try {
      const media = await uploadMedia(file);
      applySource(media);
      announce("已匯入「" + media.name + "」。");
    } catch (error) {
      announce(error.message, true);
    } finally {
      importing = false;
      byId("fileInput").value = "";
      refreshControls();
    }
  }

  for (const id of ["importBtn", "emptyImportBtn"]) {
    byId(id).addEventListener("click", () => byId("fileInput").click());
  }
  byId("fileInput").addEventListener("change", (event) => importFile(event.target.files[0]));
  const isFileDrag = (event) => Array.from(event.dataTransfer?.types || []).includes("Files");
  for (const type of ["dragover", "drop"]) {
    window.addEventListener(type, (event) => { if (isFileDrag(event)) event.preventDefault(); });
  }
  dropZone.addEventListener("dragenter", (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    dragDepth++;
    if (!importing && !activeExport && !editingPreview()) dropZone.classList.add("dragging");
  });
  dropZone.addEventListener("dragleave", () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dropZone.classList.remove("dragging");
  });
  dropZone.addEventListener("dragover", (event) => {
    if (!isFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = importing || activeExport || editingPreview() ? "none" : "copy";
  });
  dropZone.addEventListener("drop", (event) => {
    event.preventDefault();
    dropZone.classList.remove("dragging");
    dragDepth = 0;
    importFile(event.dataTransfer.files[0]);
  });

  video.addEventListener("loadedmetadata", () => {
    if (!source) return;
    playable = true;
    resizePreview();
    refreshControls();
    sampleThumbnails();
  });
  video.addEventListener("loadeddata", refreshControls);
  video.addEventListener("canplay", refreshControls);
  video.addEventListener("error", async () => {
    if (!source) return;
    playable = false;
    if (cropEditor.active) cropEditor.close(false);
    if (shapeCanvas.drawing) shapeCanvas.cancelPolygon();
    if (!colorPickerLayer.hidden) setColorPicking(false);
    refreshControls();
    if (!triedPreviewProxy) {
      triedPreviewProxy = true;
      const original = source;
      previewRequest = new AbortController();
      announce("正在本機轉換預覽格式…");
      try {
        const proxy = await request("api/preview/" + encodeURIComponent(source.id), {
          method: "POST", signal: previewRequest.signal
        });
        if (source !== original) return;
        if (proxy.previewUrl) {
          source.previewUrl = proxy.previewUrl;
          video.src = proxy.previewUrl;
          video.load();
          announce("已準備相容格式的預覽。");
          return;
        }
      } catch (error) {
        if (source !== original || error.name === "AbortError") return;
      }
    }
    announce("瀏覽器無法播放這個預覽。你仍可輸入剪輯時間並匯出影片。", true);
  });
  new ResizeObserver(resizePreview).observe(frame);

  // A separate decoder leaves the user's playhead in place while sampling.
  function sampleThumbnails() {
    const strip = byId("thumbnailStrip");
    stopSampling?.();
    if (!strip) return;
    const sample = document.createElement("video");
    const images = document.createDocumentFragment();
    const count = clamp(Math.round(track.clientWidth / 90), 4, 12);
    let index = 0;
    const deadline = setTimeout(stop, 25000);
    function stop() {
      clearTimeout(deadline);
      sample.onseeked = sample.onerror = sample.onloadedmetadata = null;
      sample.removeAttribute("src");
      sample.load();
      stopSampling = null;
    }
    function next() {
      if (!(sample.duration > 0) || !Number.isFinite(sample.duration)) return stop();
      sample.currentTime = sample.duration * (index + 0.5) / count;
    }
    sample.onloadedmetadata = next;
    sample.onerror = stop;
    sample.onseeked = () => {
      const thumb = document.createElement("canvas");
      thumb.width = 128;
      thumb.height = 72;
      const w = sample.videoWidth;
      const h = sample.videoHeight;
      const scale = Math.max(thumb.width / w, thumb.height / h);
      if (!Number.isFinite(scale)) return stop();
      const ctx = thumb.getContext("2d");
      if (!ctx) return stop();
      try {
        ctx.drawImage(sample, (thumb.width - w * scale) / 2, (thumb.height - h * scale) / 2, w * scale, h * scale);
      } catch {
        return stop();
      }
      images.append(thumb);
      if (++index < count) return next();
      strip.replaceChildren(images);
      stop();
    };
    stopSampling = stop;
    sample.preload = "auto";
    sample.muted = true;
    sample.src = source.previewUrl;
  }

  async function connectAudio() {
    if (!source.hasAudio) return;
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) return;
    if (!audioContext) {
      audioContext = new Audio();
      const input = audioContext.createMediaElementSource(video);
      gainNode = audioContext.createGain();
      input.connect(gainNode);
      gainNode.connect(audioContext.destination);
      video.volume = 1;
    }
    if (audioContext.state === "suspended") await audioContext.resume();
    drawTime();
  }

  async function togglePlay() {
    if (byId("playBtn").disabled) return;
    finishGesture();
    if (!video.paused) return video.pause();
    if (video.ended || Editing.containing(edits.segments, video.currentTime) < 0) {
      const next = edits.segments.find((part) => part.start > video.currentTime);
      seekTo((next || edits.segments[0]).start);
    }
    try {
      await connectAudio();
      if (editingPreview() || activeExport || importing) return;
      await video.play();
    } catch (error) {
      if (error.name !== "AbortError") announce("預覽無法播放，請再試一次。", true);
    }
  }

  function updatePlayButton() {
    const playing = !video.paused && !video.ended;
    const label = playing ? "暫停" : "播放保留片段";
    pressed("playBtn", playing);
    byId("playBtn").setAttribute("aria-label", label);
    byId("playBtn").title = label + "（空白鍵）";
  }
  function checkPlayback() {
    if (edits && !video.paused && !video.seeking && Editing.containing(edits.segments, video.currentTime) < 0) {
      const next = edits.segments.find((part) => part.start > video.currentTime);
      if (next) seekTo(next.start);
      else {
        video.pause();
        seekTo(edits.segments[edits.segments.length - 1].end);
      }
    }
    drawTime();
  }
  function animate() {
    checkPlayback();
    if (!video.paused && !video.ended) animation = requestAnimationFrame(animate);
  }
  video.addEventListener("play", () => {
    updatePlayButton();
    cancelAnimationFrame(animation);
    animate();
  });
  video.addEventListener("pause", () => {
    cancelAnimationFrame(animation);
    updatePlayButton();
    drawTime();
  });
  video.addEventListener("timeupdate", checkPlayback);
  video.addEventListener("ended", updatePlayButton);
  byId("playBtn").addEventListener("click", togglePlay);
  video.addEventListener("click", togglePlay);
  function scrub(position) {
    video.pause();
    const index = Editing.containing(edits.segments, position);
    if (index >= 0 && index !== selectedSegment) selectSegment(index, position);
    else seekTo(position);
    if (!dirtyCaption && selectedCaption < 0) fillCaptionForm();
  }
  byId("seekRange").addEventListener("input", (event) => {
    scrub(Number(event.target.value));
  });
  track.addEventListener("pointerdown", (event) => {
    if (event.target.closest("input,button") || byId("seekRange").disabled || event.button !== 0) return;
    const bounds = track.getBoundingClientRect();
    scrub(clamp(source.duration * (event.clientX - bounds.left) / bounds.width, 0, source.duration));
  });
  document.addEventListener("keydown", (event) => {
    if (!colorPickerLayer.hidden && event.key === "Escape") {
      event.preventDefault();
      setColorPicking(false);
      return;
    }
    if (editingPreview() || event.defaultPrevented) return;
    if ((event.ctrlKey || event.metaKey) && !event.altKey && !dialog.open &&
        !event.target.closest("textarea,input[type=text],input[type=number],[contenteditable=true]")) {
      const key = event.key.toLowerCase();
      if (key === "z" || key === "y") {
        event.preventDefault();
        if (key === "y" || event.shiftKey) history(redoStack, undoStack);
        else history(undoStack, redoStack);
        return;
      }
    }
    if (event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey ||
        event.target.closest("input,button,a,textarea,select,[contenteditable=true]") ||
        dialog.open || byId("playBtn").disabled) return;
    if (event.code === "Space") {
      event.preventDefault();
      togglePlay();
    }
  });

  for (const [id, degrees] of [["rotateLeft", -90], ["rotateRight", 90]]) {
    byId(id).addEventListener("click", () => {
      edit(() => {
        edits.rotation = (edits.rotation + degrees + 360) % 360;
        const rect = edits.crop.rect;
        if (!rect) return;
        // Mirrors act after rotation. With exactly one mirror the on-screen
        // motion of the selected source region turns in the opposite direction.
        const clockwise = (degrees > 0) === (edits.hflip === edits.vflip);
        const turned = {
          left: clockwise ? 1 - rect.top - rect.height : rect.top,
          top: clockwise ? rect.left : 1 - rect.left - rect.width,
          width: rect.height, height: rect.width,
        };
        const { width, height } = previewGeometry();
        edits.crop = Editing.framedCrop(edits.crop.ratio, Editing.fitCrop(turned, edits.crop.ratio, width, height));
      });
    });
  }
  for (const [id, key] of [["flipH", "hflip"], ["flipV", "vflip"], ["muteBtn", "mute"]]) {
    byId(id).addEventListener("click", () => {
      edit(() => {
        edits[key] = !edits[key];
        const rect = edits.crop.rect;
        if (!rect || key === "mute") return;
        if (key === "hflip") rect.left = Math.max(0, 1 - rect.width - rect.left);
        if (key === "vflip") rect.top = Math.max(0, 1 - rect.height - rect.top);
        edits.crop = Editing.framedCrop(edits.crop.ratio, rect);
      });
    });
  }
  byId("resetBtn").addEventListener("click", () => {
    video.pause();
    edit(() => {
      edits = Editing.create(source.duration);
      selectedSegment = 0;
      selectedCaption = -1;
      selectedShape = -1;
    });
    dirtyCaption = false;
    seekTo(0);
    fillCaptionForm();
    announce("已重設所有編輯與匯出設定，可按復原還原。");
  });

  function exportMessage(title, message) {
    byId("exportTitle").textContent = title;
    byId("exportMessage").textContent = message;
  }
  function finishExport(title, message) {
    activeExport = null;
    byId("cancelExport").hidden = true;
    byId("closeExport").hidden = false;
    exportMessage(title, message);
    refreshControls();
    byId("closeExport").focus();
  }
  function showProgress(ratio) {
    const percent = Math.round(clamp(Number(ratio) || 0, 0, 1) * 100);
    byId("exportProgress").max = 100;
    byId("exportProgress").value = percent;
    byId("exportPercent").textContent = percent + "%";
  }
  async function pollExport(task) {
    const path = "api/jobs/" + encodeURIComponent(task.job);
    let failures = 0;
    while (activeExport === task) {
      let data;
      try {
        data = await request(path);
      } catch (error) {
        if (++failures >= 5) throw error;
        await delay(1000 * failures);
        continue;
      }
      failures = 0;
      showProgress(data.progress);
      if (data.state === "done") {
        if (task.join) {
          if (!data.media?.previewUrl) throw new Error("無法載入拼接後的影片。");
          const before = snapshot();
          const { resolution, quality } = edits;
          activeExport = null;
          applySource(data.media, true);
          Object.assign(edits, { resolution, quality });
          record(before);
          renderEdits();
          dialog.close();
          frame.closest(".preview-panel").scrollIntoView({ block: "nearest" });
          announce("拼接完成，可繼續剪輯或匯出。按「復原」可回到拼接前。");
          return;
        }
        const savedPath = byId("savedPath");
        savedPath.textContent = data.savedPath || data.filename || task.filename;
        savedPath.hidden = !savedPath.textContent;
        showProgress(1);
        const bytes = data.sizeBytes;
        const size = Number.isFinite(bytes) && bytes > 0
          ? (bytes < 1000000 ? (bytes / 1000).toFixed(1) + " KB" : (bytes / 1000000).toFixed(1) + " MB")
          : "";
        finishExport("匯出完成", size ? "影片已儲存，大小 " + size + "。" : "影片已儲存到你選擇的位置。");
        return;
      }
      if (data.state === "cancelled") {
        finishExport(task.join ? "已取消拼接" : "已取消匯出", "可返回工作區繼續編輯。");
        return;
      }
      if (data.state === "error") throw new Error(data.error || "無法完成影片編碼。");
      await delay(450);
    }
  }
  async function processMovie(join) {
    if (!source || importing || activeExport) return;
    if (!join && joinQueue.items.length) {
      announce("還有待拼接的影片。請先套用拼接，或取消拼接後匯出主影片。");
      byId("joinPanel").scrollIntoView({ block: "center" });
      byId("applyJoin").focus({ preventScroll: true });
      return;
    }
    finishGesture();
    video.pause();
    const task = { job: null, join };
    activeExport = task;
    refreshControls();
    byId("savedPath").textContent = "";
    byId("savedPath").hidden = true;
    byId("exportProgressRow").hidden = true;
    byId("closeExport").hidden = true;
    byId("cancelExport").hidden = true;
    byId("cancelExport").disabled = true;
    showProgress(0);
    if (join) exportMessage("準備拼接", "正在準備影片與目前的編輯內容…");
    else exportMessage("選擇儲存位置", "請在 Windows 的另存新檔視窗選擇資料夾，並確認或修改檔名。若看不到視窗，可按 Alt + Tab 切換。");
    if (!dialog.open) dialog.showModal();
    try {
      const result = await request(join ? "api/join" : "api/export", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: source.id, order: join ? joinQueue.items.map(item => item.id) : undefined, start: edits.segments[0].start,
          end: edits.segments[edits.segments.length - 1].end, ...edits
        })
      });
      if (result.cancelled) {
        activeExport = null;
        refreshControls();
        dialog.close();
        byId("exportBtn").focus();
        announce("已取消匯出，剪輯設定已保留。");
        return;
      }
      if (!result.job) throw new Error("本機服務無法建立匯出工作。");
      task.job = result.job;
      task.filename = result.filename || "";
      if (join) exportMessage("正在拼接影片", "正在合併 " + joinQueue.items.length + " 段影片，完成後會自動載入預覽。");
      else exportMessage("正在匯出影片", task.filename ? "正在製作「" + task.filename + "」。" : "正在本機將選取片段轉成 MP4。");
      byId("cancelExport").textContent = join ? "取消拼接" : "取消匯出";
      byId("exportProgressRow").hidden = false;
      byId("cancelExport").hidden = false;
      byId("cancelExport").disabled = false;
      await pollExport(task);
    } catch (error) {
      finishExport(join ? "拼接失敗" : "匯出失敗", error.message);
    }
  }
  byId("exportBtn").addEventListener("click", () => processMovie(false));
  byId("applyJoin").addEventListener("click", () => processMovie(true));
  byId("cancelExport").addEventListener("click", async () => {
    const task = activeExport;
    if (!task?.job) return;
    byId("cancelExport").disabled = true;
    try {
      await request("api/jobs/" + encodeURIComponent(task.job) + "/cancel", { method: "POST" });
      if (activeExport === task) exportMessage(task.join ? "正在取消拼接" : "正在取消匯出", "正在結束這次編碼。");
    } catch (error) {
      if (activeExport !== task) return;
      byId("cancelExport").disabled = false;
      byId("exportMessage").textContent = error.message;
    }
  });
  byId("closeExport").addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", (event) => {
    if (activeExport) event.preventDefault();
  });
  updatePlayButton();
  refreshControls();
  const tabToken = crypto.randomUUID();
  const ping = () => fetch("api/ping/" + tabToken, { cache: "no-store" }).catch(() => {});
  ping();
  setInterval(ping, 20000);
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) navigator.sendBeacon("api/leave/" + tabToken);
  });
})();
