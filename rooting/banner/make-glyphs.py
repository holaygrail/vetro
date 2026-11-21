#!/usr/bin/env python3
"""Pre-render the letters for the Home banner clock (payload/AdBannerService.glyphs).

AdBannerService draws the banner on the TV (white text on black) by copying these pre-rendered letters, so the TV
needs no font engine. Run after changing fonts, sizes or characters (Pillow 10, deterministic output):

    docker run --rm -v "$PWD/rooting":/r -w /r/banner python:3.12-slim sh -c 'apt-get -qq update &&
      apt-get -qq install -y libfribidi0 && pip -q install pillow==10.4.0 &&
      python make-glyphs.py ../payload/AdBannerService.glyphs && chown 1000:1000 ../payload/AdBannerService.glyphs'

(libfribidi0 enables Pillow's raqm layout, which applies the font's kerning; without it there is none.)

Fonts: Inter 4.1 (SIL Open Font License 1.1, fonts/OFL.txt), https://github.com/rsms/inter

File format (gzip, little endian):
  "BGL1", u8 styles; per style: u8 id, i16 line ascent (unused), u16 glyphs;
    per glyph: u16 codepoint, f32 advance, i16 left, i16 top, u16 width, u16 height, width*height alpha bytes
    (left/top: offset of the bitmap from the pen position at the top of the line, Pillow anchor "la")
  u32 kerning pairs; per pair: u8 style, u16 first, u16 second, f32 extra advance
"""
import gzip
import io
import struct
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont, features

HERE = Path(__file__).resolve().parent
TEXT = "".join(chr(c) for c in range(32, 127)) + "äöüÄÖÜß°·–"
DIGITS = "0123456789"
# id, font file, pixel size, characters (big styles only need digits)
STYLES = [
    ("T", "InterDisplay-Light.ttf", 190, DIGITS + ":"),   # time
    ("B", "InterDisplay-Light.ttf", 150, DIGITS + "°-"),  # current temperature
    ("D", "Inter-Regular.ttf", 46, TEXT),                 # date
    ("C", "Inter-Regular.ttf", 44, TEXT),                 # weather condition
    ("S", "Inter-Regular.ttf", 32, TEXT),                 # small lines
]


def main(out):
    if not features.check("raqm"):
        sys.exit("Pillow without raqm (install libfribidi0): kerning would be lost")
    buf = io.BytesIO()
    buf.write(b"BGL1" + struct.pack("<B", len(STYLES)))
    kern = []
    for sid, file, size, chars in STYLES:
        font = ImageFont.truetype(str(HERE / "fonts" / file), size)
        ascent = font.getmetrics()[0]
        buf.write(struct.pack("<BhH", ord(sid), ascent, len(chars)))
        for ch in chars:
            adv = font.getlength(ch)
            l, t, r, b = font.getbbox(ch, anchor="la")
            w, h = max(0, r - l), max(0, b - t)
            data = b""
            if w and h:
                img = Image.new("L", (w, h), 0)
                ImageDraw.Draw(img).text((-l, -t), ch, font=font, fill=255, anchor="la")
                data = img.tobytes()
            buf.write(struct.pack("<HfhhHH", ord(ch), adv, l, t, w, h) + data)
        for a in chars:
            la = font.getlength(a)
            for b2 in chars:
                d = font.getlength(a + b2) - la - font.getlength(b2)
                if abs(d) >= 0.25:
                    kern.append((ord(sid), ord(a), ord(b2), d))
    buf.write(struct.pack("<I", len(kern)))
    for k in kern:
        buf.write(struct.pack("<BHHf", *k))
    with open(out, "wb") as f:
        with gzip.GzipFile(fileobj=f, mode="wb", filename="", mtime=0) as g:
            g.write(buf.getvalue())
    print("wrote %s: %d styles, %d kerning pairs, %d bytes" % (out, len(STYLES), len(kern), Path(out).stat().st_size))


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "AdBannerService.glyphs")
