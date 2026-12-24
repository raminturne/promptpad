# -*- coding: utf-8 -*-
"""Builds the Microsoft Store icons from the app icon. Run from the repo root:

    python tools/make-store-assets.py

    build/appx/   everything the MSIX package shows: Start, taskbar, tiles
    build/store/  the logos uploaded by hand to the Store listing

Without build/appx, electron-builder packages its own blank placeholders, which
is what version 4.4.0 shipped to the Store.
"""
import os

from PIL import Image, ImageChops, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BUILD = os.path.join(ROOT, 'build')
APPX = os.path.join(BUILD, 'appx')
STORE = os.path.join(BUILD, 'store')
os.makedirs(APPX, exist_ok=True)
os.makedirs(STORE, exist_ok=True)

master = Image.open(os.path.join(BUILD, 'icon-1024.png')).convert('RGBA')
BG = master.getpixel((512, 40))[:3]                       # the plate colour
print('plate colour #%02x%02x%02x' % BG)


def mark_from_master():
    """The light monogram alone, on transparency."""
    lum = master.convert('L')
    lo = lum.getpixel((512, 40))
    hi = max(lum.getextrema())
    alpha = lum.point(lambda v: max(0, min(255, int((v - lo) * 255 / (hi - lo)))))
    alpha = ImageChops.multiply(alpha, master.getchannel('A'))
    colour = max(master.convert('RGB').getcolors(1 << 20), key=lambda c: sum(c[1]) * (c[0] > 500))[1]
    mark = Image.new('RGBA', master.size, colour + (0,))
    mark.putalpha(alpha)
    return mark.crop(alpha.point(lambda v: 255 if v > 40 else 0).getbbox())


MARK = mark_from_master()


def plated(size):
    """The icon as drawn (rounded plate, clear corners), using the hand-sized
    source where one exists so small taskbar sizes stay crisp."""
    exact = os.path.join(BUILD, 'icon-src', 'icon-%d.png' % size)
    if os.path.exists(exact):
        return Image.open(exact).convert('RGBA')
    return master.resize((size, size), Image.LANCZOS)


def tile(w, h, mark_height):
    """A full-bleed tile: plate colour edge to edge, monogram centred."""
    s = 4                                                  # supersample
    img = Image.new('RGBA', (w * s, h * s), BG + (255,))
    mh = int(h * s * mark_height)
    mw = int(MARK.width * mh / MARK.height)
    mark = MARK.resize((mw, mh), Image.LANCZOS)
    img.alpha_composite(mark, ((w * s - mw) // 2, (h * s - mh) // 2))
    return img.resize((w, h), Image.LANCZOS)


def save(img, folder, name):
    img.save(os.path.join(folder, name), optimize=True)


# ---- package assets -------------------------------------------------------
for scale, factor in (('', 1), ('.scale-125', 1.25), ('.scale-150', 1.5), ('.scale-200', 2), ('.scale-400', 4)):
    px = lambda v: int(round(v * factor))
    save(plated(px(44)), APPX, 'Square44x44Logo%s.png' % scale)
    save(plated(px(50)), APPX, 'StoreLogo%s.png' % scale)
    save(tile(px(150), px(150), 0.52), APPX, 'Square150x150Logo%s.png' % scale)
    save(tile(px(71), px(71), 0.60), APPX, 'SmallTile%s.png' % scale)
    if factor <= 2:
        save(tile(px(310), px(150), 0.56), APPX, 'Wide310x150Logo%s.png' % scale)
        save(tile(px(310), px(310), 0.46), APPX, 'LargeTile%s.png' % scale)
# Taskbar, Start list and file dialogs ask for these exact sizes; "unplated"
# keeps Windows from putting a coloured square behind the icon.
for size in (16, 20, 24, 30, 32, 36, 40, 48, 60, 64, 72, 80, 96, 256):
    img = plated(size)
    for form in ('', '_altform-unplated', '_altform-lightunplated'):
        save(img, APPX, 'Square44x44Logo.targetsize-%d%s.png' % (size, form))

# ---- listing logos (uploaded in Partner Center) -----------------------------


def title_font(size):
    for name in ('segoeuib.ttf', 'arialbd.ttf'):
        try:
            return ImageFont.truetype(os.path.join(os.environ.get('WINDIR', 'C:/Windows'), 'Fonts', name), size)
        except OSError:
            continue
    return ImageFont.load_default()


def poster(w, h, mark_height, mark_y, title_y, title_size):
    img = Image.new('RGBA', (w, h), BG + (255,))
    mh = int(h * mark_height)
    mw = int(MARK.width * mh / MARK.height)
    img.alpha_composite(MARK.resize((mw, mh), Image.LANCZOS), ((w - mw) // 2, int(h * mark_y)))
    draw = ImageDraw.Draw(img)
    font = title_font(title_size)
    box = draw.textbbox((0, 0), 'PromptPad AI', font=font)
    draw.text(((w - (box[2] - box[0])) // 2, int(h * title_y)), 'PromptPad AI', font=font, fill=(240, 241, 234, 255))
    return img


save(tile(300, 300, 0.56), STORE, 'app-tile-300.png')
save(poster(1080, 1080, 0.44, 0.17, 0.72, 104), STORE, 'box-art-1080.png')
save(poster(720, 1080, 0.30, 0.28, 0.66, 76), STORE, 'poster-720x1080.png')

print('appx:', len(os.listdir(APPX)), 'files · store:', sorted(os.listdir(STORE)))
