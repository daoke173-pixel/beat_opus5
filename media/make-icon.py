#!/usr/bin/env python3
"""media/icon.png (256x256) を生成する補助スクリプト。

Marketplace 用アイコンをリポジトリにバイナリで置く代わりに、
再生成可能な形でスクリプト化しておく。

実行: python3 media/make-icon.py
"""
import math
import os

from PIL import Image, ImageDraw

SIZE = 256
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "icon.png")

BG_TOP = (18, 24, 43)
BG_BOTTOM = (10, 13, 26)
ACCENT = (110, 190, 255)
ACCENT_DIM = (72, 132, 200)
CORE = (168, 226, 255)


def rounded_gradient() -> Image.Image:
    img = Image.new("RGB", (SIZE, SIZE))
    d = ImageDraw.Draw(img)
    for y in range(SIZE):
        t = y / (SIZE - 1)
        d.line(
            [(0, y), (SIZE, y)],
            fill=tuple(round(a + (b - a) * t) for a, b in zip(BG_TOP, BG_BOTTOM)),
        )
    mask = Image.new("L", (SIZE, SIZE), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, SIZE - 1, SIZE - 1], radius=52, fill=255)
    out = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    out.paste(img, (0, 0), mask)
    return out


def main() -> None:
    img = rounded_gradient()
    d = ImageDraw.Draw(img)
    cx = cy = SIZE / 2

    # 外周 (8体) と内周 (4体) のエージェントノード
    rings = [(92.0, 8, 12.0, ACCENT, 3), (52.0, 4, 8.5, ACCENT_DIM, 2)]
    nodes = []
    for radius, count, dot, color, width in rings:
        for i in range(count):
            ang = -math.pi / 2 + (2 * math.pi * i / count)
            x = cx + radius * math.cos(ang)
            y = cy + radius * math.sin(ang)
            nodes.append((x, y, dot, color))
            d.line([(cx, cy), (x, y)], fill=color, width=width)

    for x, y, dot, color in nodes:
        d.ellipse([x - dot, y - dot, x + dot, y + dot], fill=color)

    # 中央コア
    d.ellipse([cx - 30, cy - 30, cx + 30, cy + 30], fill=ACCENT_DIM)
    d.ellipse([cx - 22, cy - 22, cx + 22, cy + 22], fill=CORE)

    img.resize((128, 128), Image.LANCZOS).resize((SIZE, SIZE), Image.LANCZOS).save(OUT)
    print(f"wrote {OUT}")


if __name__ == "__main__":
    main()
