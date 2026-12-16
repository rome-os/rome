# Writes build/icon.ico, the Windows app's icon, which its tray icon also shows:
# the Mac icon's figure on a white rounded tile, so it reads on a light or a
# dark taskbar. Run with Python 3 and Pillow after the figure changes:
#   python3 packages/desktop/scripts/generate-windows-icon.py
from pathlib import Path

from PIL import Image, ImageDraw

BUILD = Path(__file__).resolve().parent.parent / "build"
FIGURE = BUILD / "AppIcon.icon" / "Assets" / "monitor.png"
SIZE = 1024
# The tile leaves a thin margin, as Windows icons do, and its outline keeps it
# apart from a light taskbar.
MARGIN = 40
RADIUS = 200
OUTLINE = 12
FIGURE_SCALE = 0.72
# Every size Windows asks an icon for, from the notification area's 16 to
# the Start menu's 256.
SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]


def tile() -> Image.Image:
    image = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)
    box = (MARGIN, MARGIN, SIZE - 1 - MARGIN, SIZE - 1 - MARGIN)
    draw.rounded_rectangle(box, radius=RADIUS, fill=(0, 0, 0, 40))
    inner = tuple(v + OUTLINE if i < 2 else v - OUTLINE for i, v in enumerate(box))
    draw.rounded_rectangle(inner, radius=RADIUS - OUTLINE, fill=(255, 255, 255, 255))

    figure = Image.open(FIGURE).convert("RGBA")
    figure = figure.crop(figure.getbbox())
    side = round((SIZE - 2 * MARGIN) * FIGURE_SCALE)
    scale = side / max(figure.size)
    figure = figure.resize(
        (round(figure.width * scale), round(figure.height * scale)), Image.Resampling.LANCZOS
    )
    image.alpha_composite(
        figure, ((SIZE - figure.width) // 2, (SIZE - figure.height) // 2)
    )
    return image


def main() -> None:
    image = tile()
    image.save(BUILD / "icon.ico", sizes=[(size, size) for size in SIZES])


if __name__ == "__main__":
    main()
