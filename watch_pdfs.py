"""自动监控 Downloads 目录，把新出现的 MOOC PDF 立刻解析成文本。

用法: python watch_pdfs.py
每 5 秒扫一次 D:\\Downloads，发现新 PDF 就解析到 docs_text/
"""
import time
from pathlib import Path

from pypdf import PdfReader

SRC = Path(r"D:\Downloads")
OUT = Path(__file__).resolve().parent / "docs_text"
OUT.mkdir(exist_ok=True)
seen = set()
for f in OUT.glob("*.txt"):
    seen.add(f.stem)

print("watching", SRC, "->", OUT, flush=True)

while True:
    try:
        for pdf in sorted(SRC.glob("*.pdf")):
            name = pdf.stem
            if name in seen:
                continue
            try:
                reader = PdfReader(str(pdf))
                parts = []
                for i, page in enumerate(reader.pages, 1):
                    parts.append(f"===== PAGE {i} =====\n{page.extract_text() or ''}")
                text = "\n\n".join(parts)
                (OUT / f"{name}.txt").write_text(text, encoding="utf-8")
                seen.add(name)
                print(f"[NEW] {pdf.name}  pages={len(reader.pages)} chars={len(text)}", flush=True)
            except Exception as e:
                print(f"[FAIL] {pdf.name}: {e}", flush=True)
                seen.add(name)
        time.sleep(5)
    except KeyboardInterrupt:
        print("stopped")
        break
    except Exception as e:
        print("loop error:", e, flush=True)
        time.sleep(5)
