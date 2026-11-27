"""Генерирует иконки расширения: сжатая волна (compressor) на тёмной плашке."""
from PIL import Image, ImageDraw
import os

OUT = os.path.join(os.path.dirname(__file__), '..', 'icons')
S = 1024  # суперсэмплинг, потом вниз


def rounded_mask(size, radius):
    m = Image.new('L', (size, size), 0)
    d = ImageDraw.Draw(m)
    d.rounded_rectangle([0, 0, size, size], radius=radius, fill=255)
    return m


def main():
    img = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # фон: вертикальный градиент в скруглённом квадрате
    r = int(S * 0.21)
    top, bot = (30, 37, 54), (18, 22, 33)
    grad = Image.new('RGBA', (S, S), (0, 0, 0, 0))
    gd = ImageDraw.Draw(grad)
    for y in range(S):
        t = y / S
        c = tuple(int(top[i] + (bot[i] - top[i]) * t) for i in range(3)) + (255,)
        gd.line([(0, y), (S, y)], fill=c)
    mask = rounded_mask(S, r)
    img.paste(grad, (0, 0), mask)

    mid = S // 2

    # осевая линия
    d.line([(int(S * 0.09), mid), (int(S * 0.91), mid)], fill=(255, 255, 255, 60), width=int(S * 0.014))

    # порог: вертикальная пунктирная линия (accent)
    accent = (86, 156, 255, 255)
    x_t = int(S * 0.545)
    for y in range(int(S * 0.14), int(S * 0.86), int(S * 0.055)):
        d.line([(x_t, y), (x_t, y + int(S * 0.03))], fill=accent, width=int(S * 0.012))

    # громкая волна слева: широкие пики
    lw = int(S * 0.036)
    big = [(int(S * 0.10), mid),
           (int(S * 0.16), mid - int(S * 0.26)),
           (int(S * 0.22), mid + int(S * 0.24)),
           (int(S * 0.28), mid - int(S * 0.17)),
           (int(S * 0.34), mid + int(S * 0.13)),
           (int(S * 0.40), mid - int(S * 0.08)),
           (int(S * 0.46), mid + int(S * 0.05)),
           (x_t - int(S * 0.045), mid - int(S * 0.03))]
    d.line(big, fill=(255, 255, 255, 255), width=lw, joint='curve')

    # сжатая волна справа: пики ровные и мелкие
    small = [(x_t + int(S * 0.045), mid + int(S * 0.02)),
             (int(S * 0.65), mid - int(S * 0.06)),
             (int(S * 0.72), mid + int(S * 0.055)),
             (int(S * 0.79), mid - int(S * 0.048)),
             (int(S * 0.86), mid + int(S * 0.04)),
             (int(S * 0.91), mid)]
    d.line(small, fill=(255, 255, 255, 255), width=lw, joint='curve')

    # точки на концах волн — как «вход/выход»
    for (x, y) in (big[0], small[-1]):
        rr = int(S * 0.032)
        d.ellipse([x - rr, y - rr, x + rr, y + rr], fill=accent)

    img = img.resize((128, 128), Image.LANCZOS)
    img.save(os.path.join(OUT, 'icon128.png'))
    for sz in (48, 32, 16):
        img.resize((sz, sz), Image.LANCZOS).save(os.path.join(OUT, f'icon{sz}.png'))
    print('icons ok:', os.listdir(OUT))


if __name__ == '__main__':
    main()
