# -*- coding: utf-8 -*-
"""For every root-level file, count how many times it is referenced elsewhere
(excluding _归档/_回收站/node_modules/_ref). Files with 0 references AND a
debris-ish extension are candidates for archiving."""
import os
import re
import subprocess

ROOT = "."
SKIP_DIRS = {"_归档", "_回收站", "node_modules", "_ref", ".git", "captures", "shots", "docs_text"}

files = [f for f in os.listdir(ROOT) if os.path.isfile(f)]

# build a text corpus of all source/doc files (not the files themselves)
corpus = []
for dirpath, dirnames, filenames in os.walk(ROOT):
    dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
    for fn in filenames:
        if not fn.endswith((".md", ".mjs", ".js", ".cjs", ".json", ".py", ".ps1", ".txt", ".yml", ".yaml")):
            continue
        p = os.path.join(dirpath, fn)
        if os.path.abspath(p) == os.path.abspath(fn):
            continue
        try:
            corpus.append(open(p, encoding="utf-8", errors="ignore").read())
        except OSError:
            pass

blob = "\n".join(corpus)

DEBRIS = (".log", ".err", ".png", ".crx", ".zip", ".mp3", ".jsonl")
rows = []
for f in sorted(files):
    n = blob.count(f)
    ext = os.path.splitext(f)[1].lower()
    rows.append((f, n, ext, ext in DEBRIS))

print(f"{'文件':<34}{'引用':>5}  {'类型':<8} 判定")
print("-" * 66)
archive, keep = [], []
for f, n, ext, debris in rows:
    verdict = ""
    if n == 0 and debris:
        verdict = "🗑 建议归档"
        archive.append(f)
    elif n == 0:
        verdict = "? 无引用"
    else:
        verdict = f"保留({n})"
        keep.append(f)
    print(f"{f:<34}{n:>5}  {ext or '-':<8} {verdict}")

print()
print(f"建议归档 {len(archive)} 个：")
for f in archive:
    print("   -", f, f"({round(os.path.getsize(f)/1024,1)} KB)")
