"""把 D:\\Downloads 里所有 MOOC 文档 PDF 转成文本，供答题使用。

用法: python parse_docs.py [目录...]
默认扫描 D:\\Downloads，输出到 docs_text/
"""
import sys
from pathlib import Path

from pypdf import PdfReader

DIRS = [Path(p) for p in (sys.argv[1:] or [r"D:\Downloads"])]
OUT = Path(__file__).resolve().parent / "docs_text"
OUT.mkdir(exist_ok=True)

found = 0
for d in DIRS:
    if not d.exists():
        continue
    for pdf in sorted(d.glob("*.pdf")):
        name = pdf.stem
        out = OUT / f"{name}.txt"
        try:
            reader = PdfReader(str(pdf))
            parts = []
            for i, page in enumerate(reader.pages, 1):
                t = page.extract_text() or ""
                parts.append(f"===== PAGE {i} =====\n{t}")
            text = "\n\n".join(parts)
            out.write_text(text, encoding="utf-8")
            found += 1
            print(f"[OK] {pdf.name}  pages={len(reader.pages)}  chars={len(text)}  -> {out.name}")
        except Exception as e:
            print(f"[FAIL] {pdf.name}: {e}")

print(f"\n共处理 {found} 个 PDF，输出目录: {OUT}")
