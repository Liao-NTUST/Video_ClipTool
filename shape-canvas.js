"use strict";

// The SVG covers the finished crop. Keep image coordinates independent of zoom.
class ShapeCanvas {
  constructor(svg, callbacks) {
    this.svg = svg;
    this.callbacks = callbacks;
    this.shapes = [];
    this.selected = -1;
    this.interactive = false;
    this.vertices = false;
    this.draft = null;
    this.drag = null;
    svg.tabIndex = -1;
    svg.addEventListener("pointerdown", (event) => this.press(event));
    svg.addEventListener("pointermove", (event) => this.move(event));
    svg.addEventListener("pointerup", (event) => this.release(event));
    for (const eventName of ["pointercancel", "lostpointercapture"]) {
      svg.addEventListener(eventName, (event) => {
        if (this.drag?.id === event.pointerId) this.abortDrag();
      });
    }
    svg.addEventListener("keydown", (event) => this.key(event));
    document.addEventListener("keydown", (event) => {
      if (!this.interactive || event.key !== "Escape") return;
      if (this.drag) this.abortDrag();
      else if (this.drawing) this.cancelPolygon();
      else if (this.vertices) {
        this.vertices = false;
        this.paint();
      } else return;
      event.preventDefault();
    });
    new ResizeObserver(() => this.paint()).observe(svg);
  }

  get drawing() {
    return this.draft !== null;
  }

  update(shapes, index, outputTime, interactive) {
    if (index !== this.selected || !interactive) this.vertices = false;
    this.shapes = shapes;
    this.selected = index;
    this.time = outputTime;
    this.interactive = interactive;
    this.svg.style.pointerEvents = interactive ? "auto" : "none";
    this.svg.tabIndex = interactive ? 0 : -1;
    if (!interactive && this.drag) this.stopDrag();
    if (!interactive && this.drawing) this.cancelPolygon();
    // Playback only needs a repaint on entering or leaving a timed overlay.
    const visible = shapes.map((item) => this.visible(item) ? item : null);
    const signature = JSON.stringify([visible, index, interactive]);
    if (signature !== this.signature) {
      this.signature = signature;
      this.paint();
    }
  }

  visible(shape, time = this.time) {
    // A seek through multiple trimmed segments can land just shy of an edge.
    const position = time + 1e-7;
    return position >= shape.start && position < shape.end;
  }

  startPolygon() {
    this.draft = [];
    this.vertices = false;
    this.lastTap = null;
    this.callbacks.onDraft(0);
    this.paint();
    this.svg.focus({ preventScroll: true });
  }

  undoPoint() {
    if (!this.drawing) return;
    this.draft.pop();
    this.lastTap = null;
    this.callbacks.onDraft(this.draft.length);
    this.paint();
    this.svg.focus({ preventScroll: true });
  }

  cancelPolygon() {
    if (!this.drawing) return;
    this.draft = null;
    this.lastTap = null;
    this.callbacks.onCancel();
    this.paint();
  }

  endPolygon() {
    if (!this.drawing) return false;
    if (!this.validPolygon(this.draft)) {
      this.callbacks.onError?.("請至少標出三個不在同一直線上的頂點。");
      return false;
    }
    const points = this.draft;
    this.draft = null;
    this.lastTap = null;
    this.callbacks.onPolygon(points);
    this.paint();
    return true;
  }

  validPolygon(points) {
    if (points.length < 3) return false;
    const a = points[0];
    const b = points.find((point) => point.x !== a.x || point.y !== a.y);
    return b && points.some((p) => Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) > 1e-9);
  }

  press(event) {
    if (!this.interactive || this.drag || event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    this.svg.focus({ preventScroll: true });
    const bounds = this.svg.getBoundingClientRect();
    const x = event.clientX - bounds.left;
    const y = event.clientY - bounds.top;
    const last = this.lastTap;
    const twice = last && event.timeStamp - last.time < 450 && Math.hypot(x - last.x, y - last.y) < 7;
    this.lastTap = { x, y, time: event.timeStamp };
    if (this.drawing) {
      const first = this.draft[0];
      const close = first && Math.hypot(first.x * bounds.width - x, first.y * bounds.height - y) < 12;
      if (this.draft.length >= 3 && (close || twice)) this.endPolygon();
      else if (!twice) {
        this.draft.push({ x: this.clamp(x / bounds.width), y: this.clamp(y / bounds.height) });
        this.callbacks.onDraft(this.draft.length);
        this.paint();
      }
      return;
    }
    const target = event.target.closest("[data-shape]");
    if (!target) {
      this.callbacks.onSelect(-1);
      return;
    }
    const index = Number(target.dataset.shape);
    const shape = this.shapes[index];
    if (index !== this.selected) this.callbacks.onSelect(index);
    if (twice && last.index === index && shape.type === "polygon" && !target.dataset.handle) {
      this.vertices = !this.vertices;
      this.lastTap = null;
      this.paint();
      return;
    }
    this.lastTap.index = index;
    this.drag = {
      index, shape, bounds, x: event.clientX, y: event.clientY, id: event.pointerId,
      handle: target.dataset.handle || "", vertex: target.dataset.vertex, side: target.dataset.side,
    };
    this.svg.setPointerCapture(event.pointerId);
  }

  clamp(value, max = 1) {
    return Math.max(0, Math.min(max, value));
  }

  translated(shape, dx, dy) {
    return { ...shape, x: this.clamp(shape.x + dx, 1 - shape.width), y: this.clamp(shape.y + dy, 1 - shape.height) };
  }

  rotated(drag, event) {
    const { shape, bounds } = drag;
    const cx = bounds.left + (shape.x + shape.width / 2) * bounds.width;
    const cy = bounds.top + (shape.y + shape.height / 2) * bounds.height;
    if (Math.hypot(event.clientX - cx, event.clientY - cy) < 1) return drag.changed || shape;
    const from = Math.atan2(drag.y - cy, drag.x - cx);
    const to = Math.atan2(event.clientY - cy, event.clientX - cx);
    const angle = (shape.angle || 0) + (to - from) * 180 / Math.PI;
    return { ...shape, angle: Editing.normalizeAngle(event.shiftKey ? Math.round(angle / 15) * 15 : angle) };
  }

  // Rotation must be in pixels. The two normalized axes have different scales.
  rotateVector(x, y, angle, bounds) {
    const radians = angle * Math.PI / 180;
    const c = Math.cos(radians), s = Math.sin(radians);
    return {
      x: x * c - y * s * bounds.height / bounds.width,
      y: y * c + x * s * bounds.width / bounds.height,
    };
  }

  // Edit in local coordinates, then rotate the center displacement to keep
  // the opposite handle or the untouched polygon vertices stationary.
  adjusted(drag, dx, dy) {
    const { shape, bounds } = drag;
    const edit = drag.vertex === undefined ? this.resized : this.moveVertex;
    if (!shape.angle) return edit.call(this, drag, dx, dy);
    const local = this.rotateVector(dx, dy, -shape.angle, bounds);
    const candidate = (amount) => {
      const box = edit.call(this, drag, local.x * amount, local.y * amount);
      const dw = (box.width - shape.width) / 2, dh = (box.height - shape.height) / 2;
      const shift = this.rotateVector(box.x - shape.x + dw, box.y - shape.y + dh, shape.angle, bounds);
      const x = shape.x + shift.x - dw, y = shape.y + shift.y - dh;
      if (x < -1e-9 || y < -1e-9 || x + box.width > 1 + 1e-9 || y + box.height > 1 + 1e-9) return null;
      return { ...box, x: this.clamp(x, 1 - box.width), y: this.clamp(y, 1 - box.height) };
    };
    const full = candidate(1);
    if (full) return full;
    // Only the unrotated box is constrained. Stop at its first frame edge.
    let low = 0, high = 1, result = shape;
    for (let i = 0; i < 16; i++) {
      const mid = (low + high) / 2;
      const box = candidate(mid);
      if (box) { low = mid; result = box; }
      else high = mid;
    }
    return result;
  }

  resized(drag, dx, dy) {
    const { shape, handle, bounds } = drag;
    const minWidth = Math.min(shape.width, 12 / bounds.width);
    const minHeight = Math.min(shape.height, 12 / bounds.height);
    let { x, y } = shape;
    let right = x + shape.width;
    let bottom = y + shape.height;
    const lower = shape.angle ? -Infinity : 0;
    const upper = shape.angle ? Infinity : 1;
    if (handle.includes("w")) x = Math.max(lower, Math.min(x + dx, right - minWidth));
    if (handle.includes("n")) y = Math.max(lower, Math.min(y + dy, bottom - minHeight));
    if (handle.includes("e")) right = Math.max(x + minWidth, Math.min(upper, right + dx));
    if (handle.includes("s")) bottom = Math.max(y + minHeight, Math.min(upper, bottom + dy));
    return { ...shape, x, y, width: right - x, height: bottom - y };
  }

  moveVertex(drag, dx, dy) {
    const { shape, vertex } = drag;
    const points = shape.points.map((p) => ({ x: shape.x + p.x * shape.width, y: shape.y + p.y * shape.height }));
    const point = points[vertex];
    point.x = shape.angle ? point.x + dx : this.clamp(point.x + dx);
    point.y = shape.angle ? point.y + dy : this.clamp(point.y + dy);
    if (!this.validPolygon(points)) return shape;
    const xs = points.map((p) => p.x), ys = points.map((p) => p.y);
    const x = Math.min(...xs), y = Math.min(...ys);
    const width = Math.max(...xs) - x, height = Math.max(...ys) - y;
    return { ...shape, x, y, width, height, points: points.map((p) => ({ x: (p.x - x) / width, y: (p.y - y) / height })) };
  }

  move(event, final = false) {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.id) return;
    const dx = (event.clientX - drag.x) / drag.bounds.width;
    const dy = (event.clientY - drag.y) / drag.bounds.height;
    if (!drag.changed && dx === 0 && dy === 0) return;
    this.lastTap = null;
    if (drag.handle === "rotate") drag.changed = this.rotated(drag, event);
    else if (drag.vertex !== undefined || drag.handle) drag.changed = this.adjusted(drag, dx, dy);
    else drag.changed = this.translated(drag.shape, dx, dy);
    this.callbacks.onChange(drag.index, drag.changed, final);
  }

  release(event) {
    const drag = this.drag;
    if (!drag || drag.id !== event.pointerId) return;
    this.move(event, true);
    this.stopDrag();
  }

  abortDrag() {
    const drag = this.drag;
    this.stopDrag();
    if (drag.changed) this.callbacks.onChange(drag.index, drag.shape, true);
  }

  stopDrag() {
    const { id, handle } = this.drag;
    this.drag = null;
    if (this.svg.hasPointerCapture(id)) this.svg.releasePointerCapture(id);
    if (handle === "rotate") this.paint();
  }

  key(event) {
    if (!this.interactive || this.drag || event.ctrlKey || event.metaKey || event.altKey) return;
    if (this.drawing) {
      if (event.key === "Enter") this.endPolygon();
      else if (event.key === "Backspace") this.undoPoint();
      else return;
    } else {
      const shape = this.shapes[this.selected];
      if (!shape || !this.visible(shape)) return;
      const step = event.shiftKey ? 10 : 1;
      const directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      const direction = directions[event.key];
      if (direction) {
        const dx = direction[0] * step / this.svg.clientWidth;
        const dy = direction[1] * step / this.svg.clientHeight;
        this.callbacks.onChange(this.selected, this.translated(shape, dx, dy), true);
      } else if (shape.type === "polygon" && event.key === "Enter") {
        this.vertices = !this.vertices;
        this.paint();
      } else return;
    }
    event.preventDefault();
  }

  element(parent, name, attributes) {
    const node = document.createElementNS("http://www.w3.org/2000/svg", name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    parent.append(node);
    return node;
  }

  paintShape(parent, shape, index, width, height) {
    const x = shape.x * width, y = shape.y * height;
    const w = shape.width * width, h = shape.height * height;
    const angle = shape.angle || 0;
    const transform = "rotate(" + angle + " " + (x + w / 2) + " " + (y + h / 2) + ")";
    const common = { fill: shape.fill, opacity: shape.opacity, "data-shape": index, transform };
    if (this.interactive) common.cursor = "move";
    if (shape.assetId) {
      // The image or muted video plays below this transparent hit area.
      this.element(parent, "rect", { ...common, x, y, width: w, height: h, fill: "transparent" });
    } else if (shape.type === "grid") {
      const grid = this.element(parent, "g", common);
      const line = Math.min(Math.min(width, height) * 0.005, w / shape.cols, h / shape.rows);
      this.element(grid, "rect", { x, y, width: w, height: h, fill: "transparent" });
      for (let i = 0; i <= shape.cols; i++) {
        const left = x + this.clamp(i * w / shape.cols - line / 2, w - line);
        this.element(grid, "rect", { x: left, y, width: line, height: h });
      }
      for (let i = 0; i <= shape.rows; i++) {
        const top = y + this.clamp(i * h / shape.rows - line / 2, h - line);
        this.element(grid, "rect", { x, y: top, width: w, height: line });
      }
    } else if (shape.type === "ellipse") {
      this.element(parent, "ellipse", { ...common, cx: x + w / 2, cy: y + h / 2, rx: w / 2, ry: h / 2 });
    } else if (shape.type === "rect") {
      this.element(parent, "rect", { ...common, x, y, width: w, height: h });
    } else {
      const points = shape.type === "triangle" ? [{ x: .5, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }] : shape.points;
      this.element(parent, "polygon", { ...common, points: points.map((p) => (x + p.x * w) + "," + (y + p.y * h)).join(" ") });
    }
    if (index !== this.selected || !this.interactive || this.drawing) return;
    const controls = this.element(parent, "g", { "data-shape": index, transform });
    this.rotationHandle(controls, x + w / 2, y + h / 2, w, h, angle, width, height);
    if (this.vertices && shape.type === "polygon") {
      shape.points.forEach((p, i) => {
        this.handle(controls, x + p.x * w, y + p.y * h, { "data-vertex": i, cursor: "move" });
      });
      return controls;
    }
    this.element(controls, "rect", {
      x, y, width: w, height: h, stroke: "#fff", "stroke-dasharray": "5 3", fill: "none", "pointer-events": "none",
    });
    // Keep the middle of very small objects available for moving them.
    const radius = Math.min(10, Math.min(w, h) / 3);
    const directions = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
    for (const [i, handle] of directions.entries()) {
      if (handle.length === 1 && (handle === "n" || handle === "s" ? w : h) < 4 * radius) continue;
      const hx = handle.includes("w") ? x : handle.includes("e") ? x + w : x + w / 2;
      const hy = handle.includes("n") ? y : handle.includes("s") ? y + h : y + h / 2;
      const cursor = directions[(i + Math.round(angle / 45)) % 8] + "-resize";
      this.handle(controls, hx, hy, { "data-handle": handle, cursor }, radius);
    }
    return controls;
  }

  rotationHandle(parent, cx, cy, w, h, angle, width, height) {
    // Prefer above the top edge. Use another edge or an inset for full-frame shapes.
    const sides = [[0, -1], [0, 1], [1, 0], [-1, 0]];
    const positions = [30, -30].flatMap((gap) => sides.map(([sx, sy]) => {
      const x = sx * (w / 2 + gap), y = sy * (h / 2 + gap);
      const offset = this.rotateVector(x, y, angle, { width: 1, height: 1 });
      const visible = cx + offset.x >= 12 && cx + offset.x <= width - 12
        && cy + offset.y >= 12 && cy + offset.y <= height - 12;
      return { x: cx + x, y: cy + y, startX: cx + sx * w / 2, startY: cy + sy * h / 2, visible };
    }));
    const rotating = this.drag?.handle === "rotate";
    const side = rotating ? this.drag.side : Math.max(0, positions.findIndex((position) => position.visible));
    const { x, y, startX, startY } = positions[side];
    this.element(parent, "line", { x1: startX, y1: startY, x2: x, y2: y, stroke: "#fff", "pointer-events": "none" });
    const knob = this.element(parent, "g", {
      "data-shape": this.selected, "data-handle": "rotate", "data-side": side,
      transform: "translate(" + x + " " + y + ")", cursor: rotating ? "grabbing" : "grab",
    });
    this.element(knob, "title", {}).textContent = "拖曳旋轉，按住 Shift 以 15° 為單位";
    this.element(knob, "circle", { r: 14, fill: "transparent" });
    this.element(knob, "circle", { r: 10, fill: "#ffbc7e", stroke: "#182130", "stroke-width": 1.5 });
    this.element(knob, "path", {
      d: "M 4 -2 A 4.5 4.5 0 1 0 4 2 M 4 -5 V -1.5 H .5", fill: "none", stroke: "#182130",
      "stroke-width": 1.6, "stroke-linecap": "round", "stroke-linejoin": "round",
    });
  }

  handle(parent, cx, cy, attrs, radius = 10) {
    const group = this.element(parent, "g", { "data-shape": this.selected, ...attrs });
    this.element(group, "circle", { cx, cy, r: radius, fill: "transparent" });
    this.element(group, "circle", { cx, cy, r: Math.min(4, radius), fill: "#fff", stroke: "#182130", "stroke-width": 1.5 });
  }

  paint() {
    const { width, height } = this.svg.getBoundingClientRect();
    if (!width || !height) return;
    const scene = document.createDocumentFragment();
    let handles;
    const paintLayer = (shape, index) => {
      if (!this.visible(shape)) return;
      const overlay = this.paintShape(scene, shape, index, width, height);
      if (overlay) handles = overlay;
    };
    this.shapes.forEach((shape, index) => { if (shape.assetId) paintLayer(shape, index); });
    this.shapes.forEach((shape, index) => { if (!shape.assetId) paintLayer(shape, index); });
    if (handles) scene.append(handles);
    if (this.drawing) {
      const points = this.draft.map((p) => p.x * width + "," + p.y * height).join(" ");
      this.element(scene, "polyline", { points, stroke: "#ffbc7e", fill: "#ffbc7e", "fill-opacity": .18, "stroke-width": 2 });
      this.draft.forEach((p, i) => {
        this.element(scene, "circle", {
          cx: p.x * width, cy: p.y * height, r: i ? 4 : 6, fill: i ? "white" : "#ffbc7e", stroke: "#182130",
        });
      });
    }
    this.svg.style.cursor = this.drawing ? "crosshair" : "default";
    this.svg.replaceChildren(scene);
  }
}
