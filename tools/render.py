# Renders site/og.png (1200x630) and site/apple-touch-icon.png (180x180) with Edge via Playwright.
#   python tools/render.py
import pathlib
from playwright.sync_api import sync_playwright
from PIL import Image

T = pathlib.Path(__file__).resolve().parent
SITE = T.parent / "site"
with sync_playwright() as p:
    b = p.chromium.launch(channel="msedge")
    pg = b.new_page(viewport={"width": 1200, "height": 630})
    pg.goto((T / "og.html").as_uri()); pg.wait_for_timeout(2500)
    pg.screenshot(path=str(SITE / "og.png"))
    pg = b.new_page(viewport={"width": 512, "height": 512})
    pg.goto((T / "icon.html").as_uri()); pg.wait_for_timeout(500)
    tmp = T / "icon512.png"; pg.screenshot(path=str(tmp))
    b.close()
Image.open(tmp).convert("RGB").resize((180, 180), Image.LANCZOS).save(SITE / "apple-touch-icon.png")
tmp.unlink()
Image.open(SITE / "og.png").convert("RGB").save(SITE / "og.png", optimize=True)
print("og.png", (SITE / "og.png").stat().st_size, "apple-touch-icon.png", (SITE / "apple-touch-icon.png").stat().st_size)
