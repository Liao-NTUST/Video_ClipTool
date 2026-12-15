"use strict";

const Editing = (() => {
  const clamp = (value, low, high) => Math.max(low, Math.min(high, value));

  function normalizeAngle(value) {
    return ((Math.round((value % 360) * 10) + 3600) % 3600) / 10;
  }

  function create(duration) {
    return {
      segments: [{ start: 0, end: duration }], rotation: 0, hflip: false, vflip: false,
      crop: { ratio: "original", x: 0.5, y: 0.5 }, mute: false, volume: 1,
      fadeIn: 0, fadeOut: 0, captions: [], shapes: [], resolution: "original", quality: "high",
    };
  }

  function duration(segments) {
    return segments.reduce((total, part) => total + (part.end - part.start), 0);
  }

  function outputTime(segments, sourceTime) {
    let total = 0;
    for (const part of segments) {
      if (sourceTime <= part.start) break;
      total += Math.min(sourceTime, part.end) - part.start;
      if (sourceTime < part.end) break;
    }
    return total;
  }

  function sourceTime(segments, output) {
    for (const part of segments) {
      const length = part.end - part.start;
      // An exact cut belongs to the next clip, even after decimal subtraction.
      if (output < length - 1e-7) return part.start + Math.max(0, output);
      output -= length;
    }
    return segments[segments.length - 1].end;
  }

  function containing(segments, sourceTime) {
    return segments.findIndex((part) => part.start <= sourceTime && sourceTime < part.end);
  }

  function fitToDuration(edits) {
    const length = duration(edits.segments);
    edits.fadeIn = Math.min(edits.fadeIn, length);
    edits.fadeOut = Math.min(edits.fadeOut, length);
    for (const key of ["captions", "shapes"]) {
      edits[key] = edits[key].filter((cue) => cue.start < length - 1e-7);
      for (const cue of edits[key]) cue.end = Math.min(cue.end, length);
    }
  }

  function gainAt(edits, position, length) {
    const fadeIn = edits.fadeIn ? clamp(position / edits.fadeIn, 0, 1) : 1;
    const fadeOut = edits.fadeOut ? clamp((length - position) / edits.fadeOut, 0, 1) : 1;
    return edits.mute ? 0 : edits.volume * fadeIn * fadeOut;
  }

  function cropRect(width, height, crop) {
    if (crop.rect) return { ...crop.rect };
    let aspect = 1;
    if (crop.ratio !== "original" && crop.ratio !== "free") {
      const [horizontal, vertical] = crop.ratio.split(":").map(Number);
      aspect = horizontal / vertical * height / width;
    }
    const w = Math.min(1, aspect);
    const h = Math.min(1, 1 / aspect);
    return { left: (1 - w) * crop.x, top: (1 - h) * crop.y, width: w, height: h };
  }

  function cropPixels(width, height, rect) {
    const even = (n) => Math.max(2, 2 * Math.round(n / 2));
    // The encoder first normalizes integer source dimensions with Python's
    // ties-to-even rule (641 -> 640, 643 -> 644). Manual crop sizes round up on ties.
    const sourceEven = (n) => n % 4 === 1 ? Math.max(2, n - 1) : even(n);
    const sourceWidth = sourceEven(width), sourceHeight = sourceEven(height);
    const w = Math.min(sourceWidth, even(sourceWidth * rect.width));
    const h = Math.min(sourceHeight, even(sourceHeight * rect.height));
    return {
      sourceWidth, sourceHeight, width: w, height: h,
      x: Math.min(sourceWidth - w, Math.round(sourceWidth * rect.left)),
      y: Math.min(sourceHeight - h, Math.round(sourceHeight * rect.top)),
    };
  }

  function cropBox(width, height, crop) {
    const r = cropRect(width, height, crop);
    if (crop.rect) {
      const pixels = cropPixels(width, height, r);
      return {
        x: pixels.x * width / pixels.sourceWidth, y: pixels.y * height / pixels.sourceHeight,
        width: pixels.width * width / pixels.sourceWidth, height: pixels.height * height / pixels.sourceHeight,
      };
    }
    return {
      width: width * r.width, height: height * r.height,
      x: width * r.left, y: height * r.top,
    };
  }

  function framedCrop(ratio, rect) {
    const width = Math.min(1, rect.width), height = Math.min(1, rect.height);
    const left = clamp(rect.left, 0, 1 - width), top = clamp(rect.top, 0, 1 - height);
    return {
      ratio, rect: { left, top, width, height },
      x: width < 1 ? left / (1 - width) : 0.5,
      y: height < 1 ? top / (1 - height) : 0.5,
    };
  }

  // Retain the selection's area and center when its aspect lock changes.
  function fitCrop(rect, ratio, width, height) {
    if (ratio === "free") return { ...rect };
    const full = cropRect(width, height, { ratio, x: .5, y: .5 });
    const zoom = Math.min(1, Math.sqrt(rect.width * rect.height / (full.width * full.height)));
    const w = full.width * zoom, h = full.height * zoom;
    return {
      left: clamp(rect.left + (rect.width - w) / 2, 0, 1 - w),
      top: clamp(rect.top + (rect.height - h) / 2, 0, 1 - h),
      width: w, height: h,
    };
  }

  return { create, duration, outputTime, sourceTime, containing, fitToDuration, gainAt, cropBox, cropRect, cropPixels, framedCrop, fitCrop, normalizeAngle };
})();
