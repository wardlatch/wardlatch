# Builds wardlatch-site.zip from ./site for a Cloudflare Pages "Upload assets" deploy.
# Run `npm run config:prod` in chain/ first, so site/js/config.js has no local-fork network.
#   python tools/make_zip.py
import os, sys, zipfile, pathlib

root = pathlib.Path(__file__).resolve().parent.parent
site = root / "site"
out = root / "wardlatch-site.zip"
cfg = (site / "js" / "config.js").read_text(encoding="utf-8")
if "127.0.0.1" in cfg:
    sys.exit("site/js/config.js still has the local fork network: run `npm run config:prod` in chain/ first")
if out.exists():
    out.unlink()
n = 0
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for p in sorted(site.rglob("*")):
        if p.is_file():
            z.write(p, p.relative_to(site).as_posix())
            n += 1
print(f"{out} ({n} files, {out.stat().st_size} bytes)")
