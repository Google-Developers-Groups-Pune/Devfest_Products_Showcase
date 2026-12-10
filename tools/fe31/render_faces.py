"""FE-31: renders one short animation per guard expression from the Microsoft Fluent 3D
emoji (MIT licence). Output: animated WebP with a transparent background, played once,
ending on a still face. Usage: python3 render_faces.py <png folder> <output folder>"""
import math
import sys
from pathlib import Path

from PIL import Image

SOURCES = {
    'NEUTRAL': 'neutral_face.png',
    'BORED': 'yawning_face.png',
    'UNIMPRESSED': 'unamused_face.png',
    'CURIOUS': 'face_with_raised_eyebrow.png',
    'IMPRESSED': 'star-struck.png',
    'SHOCKED': 'face_screaming_in_fear.png',
    'SALUTE': 'saluting_face.png',
}
SIZE = 192          # canvas, px: about 2x the row's face size
FACE = 156          # face size at rest, px: leaves room to move inside the canvas
FRAMES = 24
FRAME_MS = 40       # 24 frames x 40 ms = about 1 second


def ease_out(t):
    return 1 - (1 - t) ** 3


def damp(t):
    return (1 - t) ** 2


# Each motion maps t in [0, 1] to (scale, rotation in degrees, dx, dy). Every one ends at rest.
MOTIONS = {
    # A small calm breath.
    'NEUTRAL': lambda t: (1 + 0.04 * math.sin(t * math.pi), 0, 0, 0),
    # Slow droop to one side and back, like a yawn.
    'BORED': lambda t: (1 - 0.06 * math.sin(t * math.pi), -10 * math.sin(t * math.pi), 0, 8 * math.sin(t * math.pi)),
    # A slow head shake: no.
    'UNIMPRESSED': lambda t: (1, 0, 14 * math.sin(t * math.pi * 3) * damp(t), 0),
    # A curious head tilt that settles back.
    'CURIOUS': lambda t: (1 + 0.05 * math.sin(t * math.pi), 14 * math.sin(t * math.pi * 1.5) * damp(t), 0, 0),
    # A big happy bounce.
    'IMPRESSED': lambda t: (0.6 + 0.4 * ease_out(t) + 0.15 * math.sin(t * math.pi * 3) * damp(t), 0, 0, -18 * abs(math.sin(t * math.pi * 2)) * damp(t)),
    # A sharp jolt and fast shake.
    'SHOCKED': lambda t: (1 + 0.18 * damp(t), 0, 10 * math.sin(t * math.pi * 8) * damp(t), -10 * damp(t)),
    # Stands to attention: rises, small tilt, still.
    'SALUTE': lambda t: (0.85 + 0.15 * ease_out(t), 8 * math.sin(t * math.pi * 2) * damp(t), 0, 14 * (1 - ease_out(t))),
}


def frame(face, scale, angle, dx, dy):
    size = max(1, round(FACE * scale))
    img = face.resize((size, size), Image.LANCZOS).rotate(angle, resample=Image.BICUBIC, expand=True)
    # Drawn on a larger canvas first, so a face that moves past the edge is cut cleanly.
    big = Image.new('RGBA', (SIZE * 2, SIZE * 2), (0, 0, 0, 0))
    big.alpha_composite(img, (round(SIZE - img.width / 2 + dx), round(SIZE - img.height / 2 + dy)))
    return big.crop((SIZE // 2, SIZE // 2, SIZE // 2 + SIZE, SIZE // 2 + SIZE))


def main(src, out):
    out.mkdir(parents=True, exist_ok=True)
    total = 0
    for expression, name in SOURCES.items():
        face = Image.open(src / name).convert('RGBA')
        frames = [frame(face, *MOTIONS[expression](i / (FRAMES - 1))) for i in range(FRAMES)]
        path = out / f'{expression.lower()}.webp'
        # loop=1: play once and stay on the last (still) frame.
        frames[0].save(path, save_all=True, append_images=frames[1:], duration=FRAME_MS, loop=1, quality=75, method=4, lossless=False)
        size = path.stat().st_size
        total += size
        print(f'{path.name}: {size / 1024:.1f} KB')
    print(f'total: {total / 1024:.1f} KB')


if __name__ == '__main__':
    main(Path(sys.argv[1]), Path(sys.argv[2]))
