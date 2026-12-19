"""Image helpers: validate, downscale and re-encode camera frames before they
are handed to the local vision model. Nothing is ever written to disk."""
from __future__ import annotations

import base64
import binascii
import io
import re
from typing import Any

from PIL import Image, ImageOps

from . import config

DATA_URL_RE = re.compile(r"^data:(image/[a-zA-Z0-9.+-]+);base64,(.+)$", re.DOTALL)


class ImageError(ValueError):
    pass


def normalize_image_data_url(data_url: str, max_edge: int | None = None) -> tuple[str, dict[str, Any]]:
    """Return (jpeg_data_url, meta). Accepts a data URL or raw base64."""
    if not isinstance(data_url, str) or not data_url.strip():
        raise ImageError("图片数据为空")
    s = data_url.strip()
    m = DATA_URL_RE.match(s)
    if m:
        b64 = m.group(2)
    elif s.startswith("data:"):
        raise ImageError("只支持 base64 编码的图片")
    else:
        b64 = s
    b64 = re.sub(r"\s+", "", b64)
    try:
        raw = base64.b64decode(b64, validate=False)
    except (binascii.Error, ValueError) as e:
        raise ImageError("图片 base64 解码失败") from e
    if not raw:
        raise ImageError("图片数据为空")
    if len(raw) > config.MAX_IMAGE_BYTES:
        raise ImageError(f"图片过大（最大 {config.MAX_IMAGE_BYTES // (1024 * 1024)} MB）")

    max_edge = max_edge or config.MAX_IMAGE_EDGE
    try:
        with Image.open(io.BytesIO(raw)) as im:
            im = ImageOps.exif_transpose(im)
            if im.mode in ("RGBA", "LA", "P"):
                rgba = im.convert("RGBA")
                bg = Image.new("RGB", rgba.size, (20, 16, 28))
                bg.paste(rgba, mask=rgba.split()[-1])
                im = bg
            else:
                im = im.convert("RGB")
            w, h = im.size
            if max(w, h) > max_edge:
                scale = max_edge / float(max(w, h))
                im = im.resize((max(1, int(w * scale)), max(1, int(h * scale))), Image.LANCZOS)
            out = io.BytesIO()
            im.save(out, format="JPEG", quality=84, optimize=True)
            jpeg = out.getvalue()
            width, height = im.size
    except ImageError:
        raise
    except Exception as e:  # noqa: BLE001
        raise ImageError(f"无法识别的图片: {e}") from e

    if len(jpeg) > config.MAX_IMAGE_BYTES:
        raise ImageError("压缩后的图片仍然过大")
    encoded = base64.b64encode(jpeg).decode("ascii")
    return f"data:image/jpeg;base64,{encoded}", {
        "width": width,
        "height": height,
        "bytes": len(jpeg),
    }
