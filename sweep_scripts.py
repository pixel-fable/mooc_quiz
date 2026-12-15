# -*- coding: utf-8 -*-
"""Final sweep: my own one-off maintenance scripts must not live in the repo root.

Keep in root: only project runtime tools.
Move to tools/  : scripts that are still useful periodically.
Move to _归档/一次性脚本/: scripts that already did their job.
"""
import io
import os
import shutil
import time

ONE_OFF = [
    "add_repos.py", "add_variants.py", "add_aliases.py", "fix_aliases.py",
    "dedupe.py", "clean_root.py", "patch_session_outputs.cjs",
    "upgrade_repo_entries.py", "fix_repo_entries.py", "gen_bank.py",
    "gen_stem_bank.py", "gen_u2_card.py", "gen_u4_card.py", "gen_u10.py",
    "gen_final_card.py", "gen_option_card.py", "merge_card.py", "diff_card.py",
    "update_scores.py", "append_note.py", "bank_stat.py", "show_u10_q.py",
    "show_options.py", "q_counts.py", "check_aliases.py",
]
TO_TOOLS = ["check_aliases.py", "bank_stat.py"]

STAMP = time.strftime("%Y-%m-%d %H:%M")
LEDGER = []


def mv(src, dst_dir, reason):
    if not os.path.exists(src):
        return
    os.makedirs(dst_dir, exist_ok=True)
    dst = os.path.join(dst_dir, os.path.basename(src))
    if os.path.exists(dst):
        base, ext = os.path.splitext(os.path.basename(src))
        dst = os.path.join(dst_dir, f"{base}_{int(time.time())}{ext}")
    shutil.move(src, dst)
    LEDGER.append(f'| `{os.path.basename(src)}` | `{dst.replace(os.sep, "/")}` | '
                  f'`git mv "{dst.replace(os.sep, "/")}" "{src.replace(os.sep, "/")}"` | {reason} |')


for f in ONE_OFF:
    if f in TO_TOOLS:
        mv(f, "tools", "可复用：定期校验用")
    else:
        mv(f, r"_归档\一次性脚本", "本次整理的一次性脚本，已执行完毕")

if LEDGER:
    with io.open(r"_归档\归档台账.md", "a", encoding="utf-8") as f:
        f.write(f"\n\n### 一次性脚本归位（{STAMP}）\n\n| 原名 | 新位置 | 复原命令 | 原因 |\n|---|---|---|---|\n")
        f.write("\n".join(LEDGER) + "\n")

print(f"移动 {len(LEDGER)} 个")
print("根目录剩余文件:", len([f for f in os.listdir('.') if os.path.isfile(f)]))
