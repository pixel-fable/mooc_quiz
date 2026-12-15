#!/usr/bin/env node
/**
 * make_snippet.mjs —— 生成一段「贴进浏览器控制台就能用」的答题脚本。
 *
 * 为什么用这个而不是 auto_quiz.mjs：
 *   这件事的本质是「读 20 条答案 → 点 20 下 → 点提交」。
 *   不需要调试端口、不需要独立 profile、不需要 Node 常驻。
 *   参考的两个外部项目（jsaq、quiz_auto_runner）本质也都是"贴进页面跑"。
 *
 * 用法：
 *   node make_snippet.mjs 5                    # 打印到屏幕
 *   node make_snippet.mjs 5 --out s.js         # 写成文件（自己用 UTF-8 写，绕开 PowerShell 重定向的编码坑）
 *   node make_snippet.mjs 5 | Set-Clipboard    # 直接进剪贴板
 *
 * 拿到脚本后：
 *   1. 浏览器打开该单元答题页
 *   2. F12 → Console → 粘贴 → 回车
 *   3. 它只填不交，并打印每题核对结果
 *   4. 确认无误后，由人工在 Console 里手动敲：__QUIZ.submit()
 *
 * 安全标注（IL-02 / ADR-0002 / ADR-0007 §8）：
 *   - 生成的 __QUIZ.submit() 只供人工在 DevTools 手动调用；
 *     任何自动化流程（--auto、脚本、定时任务）都禁止调用 submit()。
 *   - --auto 只自动执行 run()（填写），绝不自动调用 submit()。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const unit = argv.find((a) => /^\d+$/.test(a));
const auto = argv.includes('--auto');
const outAt = argv.indexOf('--out');
const outFile = outAt >= 0 ? argv[outAt + 1] : null;

if (!unit) {
  console.error('用法: node make_snippet.mjs <单元号> [--auto] [--out 文件名]');
  process.exit(1);
}

const bank = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'answer_bank.json'), 'utf8').replace(/^\uFEFF/, '')
);
const u = bank.units[unit];
if (!u) {
  console.error(`answer_bank.json 里没有 Unit ${unit}`);
  process.exit(1);
}
if (!u.items || !u.items.length) {
  console.error(`Unit ${unit} 没有题目`);
  process.exit(1);
}

const items = u.items.map((it) => ({ no: it.q, type: it.type, a: String(it.a) }));

const snippet = `(() => {
  const ITEMS = ${JSON.stringify(items)};

  const norm = (s) => String(s == null ? '' : s).replace(/\\s+/g, ' ').trim();
  const items = () => [].slice.call(document.querySelectorAll('.u-questionItem'));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const typeOf = (el) => {
    if (el.querySelector('textarea.inputtxt, .j-textarea, textarea')) return 'blank';
    const c = el.querySelector('.qacate');
    const t = c ? norm(c.textContent) : '';
    if (t.indexOf('\\u5224\\u65ad') >= 0) return 'judge';
    if (t.indexOf('\\u5355\\u9009') >= 0) return 'choice';
    if (t.indexOf('\\u7a7a') >= 0) return 'blank';
    const n = el.querySelectorAll('ul.choices li').length;
    return n === 2 ? 'judge' : (n > 2 ? 'choice' : 'blank');
  };

  const options = (el) => [].slice.call(el.querySelectorAll('ul.choices li')).map((li) => {
    const p = li.querySelector('.optionPos');
    const m = p ? norm(p.textContent).match(/[A-H]/) : null;
    const inp = li.querySelector('input[type=radio],input[type=checkbox]');
    return {
      li, letter: m ? m[0] : '', checked: !!(inp && inp.checked), input: inp,
      correct: !!li.querySelector('.u-icon-correct'),
      wrong: !!li.querySelector('.u-icon-wrong')
    };
  }).filter((o) => o.letter);

  const inputOf = (el) => el.querySelector('textarea.inputtxt') || el.querySelector('textarea') ||
    el.querySelector('input[type=text]');

  const run = async () => {
    const els = items();
    if (!els.length) return console.error('[MQ] 当前页面没有题目，先打开答题页');
    if (els.length !== ITEMS.length) {
      return console.error('[MQ] 题数不符：页面 ' + els.length + ' 题，题库 ' + ITEMS.length + ' 题 —— 拒绝填涂');
    }
    const rows = [];
    for (let i = 0; i < ITEMS.length; i++) {
      const want = ITEMS[i], el = els[i], type = typeOf(el);
      if (type !== want.type) {
        rows.push('Q' + want.no + ' 题型不符（页面 ' + type + ' / 题库 ' + want.type + '）—— 已中止');
        return console.error('[MQ] 中止：\\n' + rows.join('\\n'));
      }
      if (type === 'blank') {
        const inp = inputOf(el);
        if (!inp) { rows.push('Q' + want.no + ' 找不到输入框'); continue; }
        inp.focus(); inp.value = want.a;
        ['input', 'change', 'keyup', 'blur'].forEach((ev) => inp.dispatchEvent(new Event(ev, { bubbles: true })));
        rows.push('Q' + want.no + ' 填 ' + want.a + (inp.value === want.a ? '  OK' : '  不符'));
      } else {
        let w = want.a.toUpperCase();
        if (type === 'judge') w = w === 'T' ? 'A' : 'B';
        const opts = options(el);
        let t = type === 'judge' ? opts.find((o) => (w === 'A' ? o.correct : o.wrong)) : null;
        if (!t) t = opts.find((o) => o.letter === w);
        if (!t) { rows.push('Q' + want.no + ' 找不到选项 ' + w); continue; }
        const label = t.li.querySelector('label') || t.li;
        if (!t.checked) {
          label.click();
          await sleep(100);
          if (t.input && !t.input.checked) t.input.click();
        }
        await sleep(60);
        const now = options(el).filter((o) => o.checked).map((o) => o.letter).join('');
        rows.push('Q' + want.no + ' 选 ' + w + ' → ' + (now === t.letter ? 'OK' : '实际 ' + now));
      }
      await sleep(120);
    }
    console.table(rows.map((r) => ({ 结果: r })));
    const bad = rows.filter((r) => r.indexOf('OK') < 0);
    if (bad.length) {
      console.warn('[MQ] 有 ' + bad.length + ' 题没核对上，先别提交：');
      bad.forEach((b) => console.warn('  ' + b));
    } else {
      console.log('%c[MQ] 全部 ' + rows.length + ' 题核对一致。确认无误后由人工在 DevTools 手动执行：__QUIZ.submit()',
        'color:#059669;font-weight:700');
    }
  };

  // 安全标注（IL-02 / ADR-0002）：__QUIZ.submit() 只供人工在 DevTools 手动调用，
  // 自动化流程禁止调用 submit()；本片段没有任何自动提交路径。--auto 只自动执行 run()（填写）。
  window.__QUIZ = {
    fill: run,
    submit() {
      const b = document.querySelector('a.j-submitBtn, .j-submitBtn');
      if (!b) return console.error('[MQ] 找不到提交按钮');
      b.scrollIntoView({ block: 'center' });
      b.click();
      console.log('[MQ] 已点提交，如有确认框请自行点确定');
    },
    score() {
      const t = document.querySelector('.j-totalScore');
      console.log(t ? '[MQ] 得分：' + norm(t.textContent) : '[MQ] 还没到成绩页');
    }
  };

  console.log('%c[MQ] Unit ${unit} 已就绪：' + ITEMS.length + ' 题。执行 __QUIZ.fill() 开始填（只填不交；__QUIZ.submit() 仅限人工在 DevTools 手动调用）',
    'color:#2563eb;font-weight:700');
  ${auto ? 'run();' : ''}
})();`;

if (outFile) {
  fs.writeFileSync(path.resolve(outFile), snippet + '\n', 'utf8');
  console.error('已写入 ' + path.resolve(outFile) + '（' + snippet.length + ' 字符）');
} else {
  process.stdout.write(snippet + '\n');
}
