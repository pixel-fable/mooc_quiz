"""从 PDF 文本里逐题找出填空答案的原句，生成核对表。"""
import re
from pathlib import Path

text = Path("festivals_pdf.txt").read_text(encoding="utf-8")
flat = re.sub(r"\s+", " ", text)

QUESTIONS = [
    (1, "Local ________ rowed boats", "residents"),
    (2, "Later people _________ Qu", "memorialize"),
    (3, "front door to __________ evil", "repel"),
    (4, "such as _________ for wrapping", "competitions"),
    (5, "They represent __________ and good will", "reunion"),
    (6, "The first day of the next _________ year", "lunar"),
    (7, "since the _______of Christ", "birth"),
    (8, "what are the ________ during the holiday", "traditions"),
    (9, "buy gifts for their __________ and friends", "relatives"),
    (10, "then ________ gifts with one or another", "exchange"),
]

print("=" * 78)
print("填空答案核对：答案是否真在 PDF 原文里")
print("=" * 78)

allok = True
for num, stub, ans in QUESTIONS:
    # 在原文里找答案周围 ±60 字符
    idx = flat.lower().find(ans.lower())
    ok = idx >= 0
    allok = allok and ok
    ctx = flat[max(0, idx - 70): idx + len(ans) + 70] if ok else "(未找到)"
    print(f"\n第 {num} 题  答案 = {ans}   {'✅ 原文命中' if ok else '❌ 未找到'}")
    print(f"   原文: ...{ctx}...")

print("\n" + "=" * 78)
print("结论：10 个填空的答案" + ("全部" if allok else "未全部") + "能在这一份 PDF 原文里找到")
print("=" * 78)
