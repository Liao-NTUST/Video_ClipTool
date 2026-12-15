"use strict";

// Keep binary media out of edit snapshots. A duplicate layer needs its own
// playhead even though both instances refer to the same uploaded file.
class MediaLayers {
  constructor(container, report) {
    this.container = container;
    this.report = report;
    this.assets = new Map();
    this.nodes = new Map();
  }

  static async png(file) {
    const image = await createImageBitmap(file).catch(() => null);
    if (!image) throw new Error("無法開啟圖片，請使用 PNG、JPEG 或 WebP。");
    const canvas = document.createElement("canvas");
    try {
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext("2d").drawImage(image, 0, 0);
    } finally {
      image.close();
    }
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("無法轉換圖片，請試用較小的圖片。");
    return blob;
  }

  create(asset) {
    const node = document.createElement(asset.kind === "image" ? "img" : "video");
    node.assetId = asset.id;
    if (asset.kind === "video") {
      node.playsInline = true;
      node.muted = true;
      node.preload = "auto";
      for (const event of ["loadedmetadata", "seeked"]) {
        node.addEventListener(event, () => this.sync(node));
      }
    }
    node.addEventListener("error", () => {
      if (node.isConnected) this.report("無法預覽「" + asset.name + "」，請確認素材格式。", true);
    });
    node.src = asset.previewUrl;
    return node;
  }

  sync(node) {
    if (!node.isConnected || !node.readyState) return;
    if (!node.playing && !node.paused) node.pause();
    if (node.hidden || node.seeking) return;
    const target = Math.min(node.position, Math.max(0, node.duration - 0.001));
    if (Math.abs(node.currentTime - target) > (node.playing ? .10 : .001)) node.currentTime = target;
    if (node.playing && node.paused && !node.ended && !node.failed) {
      node.play().catch((error) => {
        if (error.name === "AbortError" || !node.isConnected) return;
        node.failed = true;
        this.report("子影片無法播放，請重新匯入素材。", true);
      });
    }
  }

  update(layers, time, playing) {
    for (const [index, node] of this.nodes) {
      if (layers[index]?.assetId === node.assetId) continue;
      if (node.tagName === "VIDEO") {
        node.pause();
        node.removeAttribute("src");
        node.load();
      }
      node.remove();
      this.nodes.delete(index);
    }
    let previous = null;
    layers.forEach((layer, index) => {
      if (!layer.assetId) return;
      let node = this.nodes.get(index);
      if (!node) {
        node = this.create(this.assets.get(layer.assetId));
        this.nodes.set(index, node);
        this.container.insertBefore(node, previous ? previous.nextSibling : this.container.firstChild);
      }
      previous = node;
      const key = [layer.x, layer.y, layer.width, layer.height, layer.opacity, layer.angle].join("/");
      if (key !== node.placement) {
        node.placement = key;
        Object.assign(node.style, {
          left: layer.x * 100 + "%", top: layer.y * 100 + "%",
          width: layer.width * 100 + "%", height: layer.height * 100 + "%",
          transform: "rotate(" + layer.angle + "deg)", opacity: layer.opacity,
        });
      }
      const hidden = time + 1e-7 < layer.start || time + 1e-7 >= layer.end;
      if (node.hidden !== hidden) node.hidden = hidden;
      if (layer.type === "video") {
        node.position = Math.max(0, time - layer.start);
        node.playing = playing && !hidden;
        this.sync(node);
      }
    });
  }
}

class JoinQueue {
  constructor(byId, formatTime) {
    this.formatTime = formatTime;
    this.panel = byId("joinPanel");
    this.list = byId("joinList");
    this.total = byId("joinDuration");
    this.items = [];
    byId("cancelJoin").addEventListener("click", () => this.clear());
    this.list.addEventListener("click", (event) => {
      const button = event.target.closest("button");
      if (!button || button.disabled) return;
      const index = Number(button.parentElement.parentElement.dataset.index);
      const action = button.dataset.action;
      const [item] = this.items.splice(index, 1);
      if (action !== "remove") this.items.splice(index + (action === "up" ? -1 : 1), 0, item);
      if (this.items.length < 2) this.clear();
      else this.render();
    });
  }

  clear() {
    this.items = [];
    this.panel.hidden = true;
    this.list.replaceChildren();
  }

  add(source, clips, duration) {
    if (!this.items.length) this.items.push({ ...source, main: true, duration });
    this.items.push(...clips);
    this.render();
    this.panel.scrollIntoView({ block: "nearest" });
  }

  update(duration, busy) {
    if (!this.items.length) return;
    const main = this.items.find(item => item.main);
    if (main.duration !== duration || busy !== this.busy) {
      main.duration = duration;
      this.busy = busy;
      this.render();
    }
  }

  render() {
    this.panel.hidden = false;
    this.total.textContent = this.items.length + " 段 · " +
      this.formatTime(this.items.reduce((sum, item) => sum + item.duration, 0));
    this.list.replaceChildren();
    this.items.forEach((item, index) => {
      const row = document.createElement("li");
      row.dataset.index = index;
      if (item.main) row.className = "main-clip";
      const name = document.createElement("span");
      name.className = "clip-name";
      name.textContent = (item.main ? "主影片 · " : "") + item.name;
      name.title = item.name;
      const length = document.createElement("span");
      length.className = "time";
      length.textContent = this.formatTime(item.duration);
      const actions = document.createElement("div");
      actions.className = "clip-actions";
      for (const [action, icon, label, disabled] of [["up", "↑", "往前移", !index],
        ["down", "↓", "往後移", index === this.items.length - 1], ["remove", "×", "從清單移除", item.main]]) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "mark-button";
        button.dataset.action = action;
        button.textContent = icon;
        button.disabled = Boolean(disabled || this.busy);
        button.title = action === "remove" && item.main ? "主影片需保留" : label;
        button.setAttribute("aria-label", item.name + " " + button.title);
        actions.append(button);
      }
      row.append(name, length, actions);
      this.list.append(row);
    });
  }
}
