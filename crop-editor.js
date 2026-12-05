"use strict";

// All interaction uses normalized coordinates on the complete, oriented image.
// The opposite edge or corner stays fixed when a handle is dragged.
function dragCropRect(r, handle, dx, dy, imageWidth, imageHeight, locked) {
  const clamp = (v, low, high) => Math.max(low, Math.min(high, v));
  if (!handle) {
    return { ...r, left: clamp(r.left + dx, 0, 1 - r.width), top: clamp(r.top + dy, 0, 1 - r.height) };
  }
  const sx = handle.includes("w") ? -1 : Number(handle.includes("e"));
  const sy = handle.includes("n") ? -1 : Number(handle.includes("s"));
  const anchorX = r.left + r.width * (1 - sx) / 2;
  const anchorY = r.top + r.height * (1 - sy) / 2;
  const room = (anchor, sign) => sign < 0 ? anchor : sign > 0 ? 1 - anchor : 2 * Math.min(anchor, 1 - anchor);
  const maxW = room(anchorX, sx), maxH = room(anchorY, sy);
  let w = r.width, h = r.height;
  if (locked) {
    const pixelW = r.width * imageWidth, pixelH = r.height * imageHeight;
    let change;
    if (sx && sy) {
      // Project the pointer onto the diagonal so horizontal and vertical drags
      // both resize smoothly, including portrait and ultrawide sources.
      change = (sx * dx * imageWidth * pixelW + sy * dy * imageHeight * pixelH) /
        (pixelW * pixelW + pixelH * pixelH);
    } else {
      change = sx ? sx * dx / r.width : sy * dy / r.height;
    }
    const limit = Math.min(maxW / r.width, maxH / r.height);
    const minimum = Math.min(limit, Math.max(2 / pixelW, 2 / pixelH));
    const scale = clamp(1 + change, minimum, limit);
    w *= scale;
    h *= scale;
  } else {
    if (sx) w = clamp(r.width + dx * sx, Math.min(2 / imageWidth, maxW), maxW);
    if (sy) h = clamp(r.height + dy * sy, Math.min(2 / imageHeight, maxH), maxH);
  }
  return {
    left: clamp(anchorX - w * (1 - sx) / 2, 0, 1 - w),
    top: clamp(anchorY - h * (1 - sy) / 2, 0, 1 - h),
    width: Math.min(1, w), height: Math.min(1, h),
  };
}

class CropEditor {
  constructor(byId, onModeChange) {
    this.layer = byId("cropEditorLayer");
    this.selection = byId("cropSelection");
    this.toolbar = byId("cropEditorToolbar");
    this.preset = byId("draftCropRatio");
    this.label = byId("cropSizeLabel");
    this.opener = byId("editCropBtn");
    this.onModeChange = onModeChange;
    this.active = false;
    this.drag = null;

    this.preset.addEventListener("change", () => {
      this.ratio = this.preset.value;
      this.rect = Editing.fitCrop(this.rect, this.ratio, this.width, this.height);
      this.paint();
    });
    byId("resetCropBtn").addEventListener("click", () => {
      this.rect = Editing.cropRect(this.width, this.height, { ratio: this.ratio, x: .5, y: .5 });
      this.paint();
    });
    byId("applyCropBtn").addEventListener("click", () => this.close(true));
    byId("cancelCropBtn").addEventListener("click", () => this.close(false));
    document.addEventListener("keydown", (event) => {
      if (this.active && event.key === "Escape") {
        event.preventDefault();
        this.close(false);
      }
    });
    this.selection.addEventListener("keydown", (event) => {
      const steps = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      const step = steps[event.key];
      if (!this.active || !step || event.ctrlKey || event.altKey || event.metaKey) return;
      event.preventDefault();
      const stride = event.shiftKey ? 10 : 1;
      // A corner can be adjusted one source pixel at a time with either axis.
      const handle = this.handleOf(event.target);
      if (this.ratio !== "free" && handle.length === 2) {
        const vertical = handle[0], horizontal = handle[1];
        const dx = step[0] * stride / this.width, dy = step[1] * stride / this.height;
        const aspect = this.rect.width / this.rect.height;
        const sign = (vertical === "s" ? 1 : -1) * (horizontal === "e" ? 1 : -1);
        this.change(this.rect, handle, dx || dy * aspect * sign, dy || dx / aspect * sign);
      } else {
        this.change(this.rect, handle, step[0] * stride / this.width, step[1] * stride / this.height);
      }
    });
    this.selection.addEventListener("pointerdown", (event) => {
      if (!this.active || this.drag || event.button !== 0) return;
      event.preventDefault();
      const handle = event.target.closest("[data-handle]");
      (handle || this.selection).focus({ preventScroll: true });
      this.drag = {
        id: event.pointerId, handle: this.handleOf(event.target), initial: this.rect,
        x: event.clientX, y: event.clientY, bounds: this.layer.getBoundingClientRect(),
      };
      this.selection.setPointerCapture(event.pointerId);
    });
    this.selection.addEventListener("pointermove", (event) => this.track(event));
    this.selection.addEventListener("pointerup", (event) => {
      if (this.drag?.id !== event.pointerId) return;
      this.track(event);
      this.stopDrag();
    });
    const interrupted = (event) => {
      if (this.drag?.id !== event.pointerId) return;
      this.rect = this.drag.initial;
      this.stopDrag();
      this.paint();
    };
    this.selection.addEventListener("pointercancel", interrupted);
    this.selection.addEventListener("lostpointercapture", interrupted);
    new ResizeObserver(() => {
      if (!this.drag) return;
      const bounds = this.layer.getBoundingClientRect();
      if (Math.abs(bounds.width - this.drag.bounds.width) > .5 || Math.abs(bounds.height - this.drag.bounds.height) > .5) {
        this.stopDrag();
      }
    }).observe(this.layer);
  }

  handleOf(element) {
    return element.closest("[data-handle]")?.dataset.handle || "";
  }

  open(crop, width, height) {
    this.width = width;
    this.height = height;
    this.ratio = crop.ratio;
    this.rect = Editing.cropRect(width, height, crop);
    this.initialRatio = this.ratio;
    this.initialRect = this.rect;
    this.active = true;
    this.layer.hidden = this.toolbar.hidden = false;
    this.preset.value = this.ratio;
    this.onModeChange(null);
    this.paint();
    this.selection.focus();
  }

  close(apply) {
    if (!this.active) return;
    const changed = this.ratio !== this.initialRatio ||
      Object.keys(this.rect).some((key) => Math.abs(this.rect[key] - this.initialRect[key]) > 1e-10);
    const value = apply && changed ? Editing.framedCrop(this.ratio, this.rect) : null;
    this.stopDrag();
    this.active = false;
    this.layer.hidden = this.toolbar.hidden = true;
    this.onModeChange(value);
    this.opener.focus({ preventScroll: true });
  }

  change(initial, handle, dx, dy) {
    this.rect = dragCropRect(initial, handle, dx, dy, this.width, this.height, this.ratio !== "free");
    this.paint();
  }

  track(event) {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.id) return;
    this.change(drag.initial, drag.handle, (event.clientX - drag.x) / drag.bounds.width,
      (event.clientY - drag.y) / drag.bounds.height);
  }

  stopDrag() {
    if (!this.drag) return;
    const id = this.drag.id;
    this.drag = null;
    if (this.selection.hasPointerCapture(id)) this.selection.releasePointerCapture(id);
  }

  paint() {
    for (const [key, value] of Object.entries(this.rect)) this.selection.style[key] = (value * 100) + "%";
    const pixels = Editing.cropPixels(this.width, this.height, this.rect);
    this.label.textContent = pixels.width + " × " + pixels.height + " px";
  }
}
