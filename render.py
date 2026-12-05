"""Translate workbench edits into FFmpeg filters and timed text."""
import math


def segments_for(settings, duration):
    requested = settings.get("segments")
    if requested is None:
        requested = [{"start": settings.get("start", 0), "end": settings.get("end", duration)}]
    if not requested:
        raise ValueError("請至少保留一個片段。")
    ranges = []
    for segment in requested:
        start, end = float(segment["start"]), float(segment["end"])
        if not (math.isfinite(start) and math.isfinite(end) and 0 <= start < end <= duration + 0.001):
            raise ValueError("片段的開始與結束時間超出影片範圍。")
        end = min(duration, end)
        if start >= end or (ranges and start < ranges[-1][1] - 0.000001):
            raise ValueError("片段必須依照時間排列，且不能重疊。")
        if ranges and abs(ranges[-1][1] - start) < 0.000001:
            ranges[-1] = (ranges[-1][0], end)
        else:
            ranges.append((start, end))
    return ranges


def even(size):
    return max(2, 2 * round(size / 2))


def normalize_crop_rect(rect):
    """Validate fractions in the rotated display frame and absorb edge roundoff."""
    if not isinstance(rect, dict):
        raise ValueError("無法讀取手動裁切框。")
    epsilon = 1e-9
    fractions = {}
    for name in ("left", "top", "width", "height"):
        value = rect.get(name)
        if type(value) not in (int, float) or not -epsilon <= value <= 1 + epsilon:
            raise ValueError("裁切框的位置與大小必須位於畫面內。")
        fractions[name] = max(0.0, min(1.0, value))
    for origin, size in (("left", "width"), ("top", "height")):
        room = 1.0 - fractions[origin]
        if fractions[size] > room + epsilon:
            raise ValueError("裁切框超出畫面邊界。")
        fractions[size] = min(room, fractions[size])
        if fractions[size] <= 0:
            raise ValueError("裁切框必須有寬度與高度。")
    return fractions


def video_filters(media, settings):
    rotations = {0: [], 90: ["transpose=clock"], 180: ["hflip", "vflip"], 270: ["transpose=cclock"]}
    rotation = settings.get("rotation", 0)
    if rotation not in rotations:
        raise ValueError("旋轉角度必須是 0、90、180 或 270 度。")
    # Input autorotation has already happened. Normalize anamorphic video to
    # the same square display pixels used by the browser for positioning.
    width, height = even(media["width"]), even(media["height"])
    filters = [f"scale={width}:{height}", "setsar=1", *rotations[rotation]]
    for name in ("hflip", "vflip"):
        if settings.get(name):
            filters.append(name)
    if rotation in (90, 270):
        width, height = height, width
    crop = settings.get("crop", {})
    aspect = crop.get("ratio", "original")
    if crop.get("rect") is not None:
        rect = normalize_crop_rect(crop["rect"])
        # YUV420 needs even dimensions. Clamp the origin after rounding so a
        # selection against the bottom or right edge stays inside the frame.
        w = min(width, max(2, 2 * math.floor(width * rect["width"] / 2 + 0.5)))
        h = min(height, max(2, 2 * math.floor(height * rect["height"] / 2 + 0.5)))
        x = min(width - w, math.floor(width * rect["left"] + 0.5))
        y = min(height - h, math.floor(height * rect["top"] + 0.5))
    elif aspect not in ("original", "free"):
        ratios = {"16:9": 16/9, "9:16": 9/16, "1:1": 1, "4:3": 4/3}
        target = ratios[aspect]
        w = min(width, even(height * target))
        h = min(height, even(width / target))
        x = round((width - w) * crop.get("x", 0.5))
        y = round((height - h) * crop.get("y", 0.5))
    else:
        w, h, x, y = width, height, 0, 0
    if (w, h) != (width, height):
        filters.append(f"crop={w}:{h}:{x}:{y}:exact=1")
        width, height = w, h
    resolution = settings.get("resolution", "original")
    factor = 1.0
    if settings.get("proxy"):
        factor = min(1, 960 / max(width, height))
    elif resolution != "original":
        factor = min(1, {"1080p": 1080, "720p": 720, "480p": 480}[resolution] / min(width, height))
    if factor < 1:
        width, height = even(width * factor), even(height * factor)
        filters.extend([f"scale={width}:{height}", "setsar=1"])
    return filters, width, height


def audio_filters(settings, duration):
    filters = []
    volume = settings.get("volume", 1)
    if volume != 1:
        filters.append(f"volume={float(volume):.6f}")
    fade_in = min(duration, settings.get("fadeIn", 0))
    fade_out = min(duration, settings.get("fadeOut", 0))
    if fade_in > 0:
        filters.append(f"afade=t=in:st=0:d={fade_in:.6f}")
    if fade_out > 0:
        filters.append(f"afade=t=out:st={duration - fade_out:.6f}:d={fade_out:.6f}")
    return filters


def ass_time(seconds):
    centiseconds = max(0, round(100 * seconds))
    minutes, centiseconds = divmod(centiseconds, 6000)
    hours, minutes = divmod(minutes, 60)
    seconds, centiseconds = divmod(centiseconds, 100)
    return f"{hours}:{minutes:02}:{seconds:02}.{centiseconds:02}"


def write_captions(path, captions, offset, duration, width, height):
    events = []
    for cue in captions:
        start = max(0, cue["start"] - offset)
        end = min(duration, cue["end"] - offset)
        if start >= end:
            continue
        # WORD JOINER prevents literal backslashes starting ASS commands
        # such as \N, while leaving them visually intact.
        literal = cue["text"].replace("\\", "\\\u2060").replace("{", r"\{").replace("}", r"\}")
        literal = r"\N".join(literal.splitlines())
        events.append(f"Dialogue: 0,{ass_time(start)},{ass_time(end)},{cue['kind']},,0,0,0,,{literal}")
    if not events:
        return False
    side = min(width, height)
    margin = round(width * 0.06)
    outline = max(0.5, side * 0.003)
    lines = [
        "[Script Info]", "ScriptType: v4.00+", "WrapStyle: 0", "ScaledBorderAndShadow: yes",
        f"PlayResX: {width}", f"PlayResY: {height}", "", "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, "
        "Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, "
        "Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    ]
    for kind, scale, align, vertical in (("title", 0.075, 8, 0.07), ("subtitle", 0.052, 2, 0.06)):
        lines.append(
            f"Style: {kind},Microsoft JhengHei,{side * scale:.2f},&H00FFFFFF,&H00FFFFFF,&H00101010,"
            f"&H00101010,-1,0,0,0,100,100,0,0,1,{outline:.2f},0,{align},{margin},{margin},"
            f"{round(height * vertical)},1"
        )
    lines.extend(["", "[Events]", "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text", *events])
    path.write_text("\n".join(lines) + "\n", encoding="utf-8-sig")
    return True
