"use strict";

// Only the preview's layout changes. No media controls or edit history live here.
class PreviewZoom {
  constructor(byId, resize, deselect) {
    this.frame = byId("videoFrame");
    this.viewport = byId("cropViewport");
    this.toolbar = byId("previewZoom");
    this.level = byId("zoomLevel");
    this.plus = byId("zoomIn");
    this.minus = byId("zoomOut");
    this.fit = byId("zoomFit");
    this.hand = byId("panPreview");
    this.resize = resize;
    this.enabled = false;
    this.reset();

    this.plus.addEventListener("click", () => this.step(1));
    this.minus.addEventListener("click", () => this.step(-1));
    this.level.addEventListener("change", () => this.zoom());
    this.fit.addEventListener("click", () => {
      this.reset();
      this.resize();
    });
    this.hand.addEventListener("click", () => {
      this.handMode = !this.handMode;
      this.updateControls();
    });
    this.frame.addEventListener("wheel", (event) => {
      if (!this.enabled || this.drag || event.buttons || !event.deltaY) return;
      event.preventDefault();
      // Accumulate small trackpad deltas, but limit each wheel tick to one step.
      if (event.timeStamp - this.lastWheel > 200 || this.delta * event.deltaY < 0) this.delta = 0;
      this.lastWheel = event.timeStamp;
      this.delta += event.deltaMode ? Math.sign(event.deltaY) * 50 : event.deltaY;
      if (Math.abs(this.delta) < 40) return;
      this.step(-Math.sign(this.delta), event);
      this.delta = 0;
    }, { passive: false });

    this.frame.addEventListener("pointerdown", (event) => this.press(event), true);
    this.frame.addEventListener("pointermove", (event) => this.move(event));
    for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
      this.frame.addEventListener(type, (event) => {
        if (this.drag?.id === event.pointerId) this.stopDrag();
      });
    }
    this.frame.addEventListener("click", (event) => {
      // A browser can send a normal click after a captured pointer was dragged.
      if (this.moved) {
        event.preventDefault();
        event.stopPropagation();
      } else if (this.canPan && event.target === byId("shapeCanvas")) {
        deselect();
      }
    }, true);
  }

  reset() {
    this.stopDrag();
    this.level.value = "100";
    this.factor = 1;
    this.x = this.y = this.delta = 0;
    this.handMode = false;
    this.updateControls();
  }

  setEnabled(enabled, visible) {
    this.toolbar.hidden = !visible;
    this.enabled = enabled;
    if (!enabled) this.stopDrag();
    this.updateControls();
  }

  updateControls() {
    this.canPan = this.enabled && this.factor > 1;
    if (!this.canPan) this.handMode = false;
    this.level.disabled = !this.enabled;
    this.minus.disabled = !this.enabled || this.level.selectedIndex === 0;
    this.plus.disabled = !this.enabled || this.level.selectedIndex === this.level.length - 1;
    this.fit.disabled = !this.enabled || this.factor === 1;
    this.hand.disabled = !this.canPan;
    this.hand.setAttribute("aria-pressed", String(this.handMode));
    this.frame.classList.toggle("can-pan", this.canPan);
    this.frame.classList.toggle("pan-mode", this.handMode);
  }

  step(direction, event) {
    const index = this.level.selectedIndex + direction;
    if (index < 0 || index >= this.level.length) return;
    this.level.selectedIndex = index;
    this.zoom(event);
  }

  zoom(event) {
    this.stopDrag();
    const next = Number(this.level.value) / 100;
    // Store offsets as fractions of the full preview so resizing keeps the
    // same image point centered. A wheel gesture anchors the pointer instead.
    if (event && this.width && this.height) {
      const bounds = this.frame.getBoundingClientRect();
      const shift = this.factor / next - 1;
      this.x += (event.clientX - bounds.left - bounds.width / 2) * shift / this.width;
      this.y += (event.clientY - bounds.top - bounds.height / 2) * shift / this.height;
    }
    this.factor = next;
    this.updateControls();
    this.resize();
  }

  layout(box, cropping) {
    const fit = Math.min(this.frame.clientWidth / box.width, this.frame.clientHeight / box.height);
    const scale = fit * (cropping ? 1 : this.factor);
    this.width = box.width * scale;
    this.height = box.height * scale;
    this.viewport.style.width = this.width + "px";
    this.viewport.style.height = this.height + "px";
    if (cropping) {
      this.viewport.style.left = this.viewport.style.top = "50%";
    } else {
      this.place(this.x, this.y);
    }
    return scale;
  }

  place(x, y) {
    const limitX = Math.max(0, (this.width - this.frame.clientWidth) / (2 * this.width));
    const limitY = Math.max(0, (this.height - this.frame.clientHeight) / (2 * this.height));
    this.x = Math.max(-limitX, Math.min(limitX, x));
    this.y = Math.max(-limitY, Math.min(limitY, y));
    this.viewport.style.left = "calc(50% + " + this.x * this.width + "px)";
    this.viewport.style.top = "calc(50% + " + this.y * this.height + "px)";
  }

  press(event) {
    if (!event.isPrimary || event.button !== 0) return;
    this.moved = false;
    if (!this.canPan || event.target.closest("[data-shape]")) return;
    event.stopPropagation();
    event.preventDefault();
    event.target.setPointerCapture(event.pointerId);
    this.drag = { id: event.pointerId, left: event.clientX, top: event.clientY, x: this.x, y: this.y };
  }

  move(event) {
    if (this.drag?.id !== event.pointerId) return;
    const dx = event.clientX - this.drag.left, dy = event.clientY - this.drag.top;
    if (!this.moved && Math.hypot(dx, dy) < 4) return;
    this.moved = true;
    this.frame.classList.add("panning");
    this.place(this.drag.x + dx / this.width, this.drag.y + dy / this.height);
  }

  stopDrag() {
    this.drag = null;
    this.frame.classList.remove("panning");
  }
}
