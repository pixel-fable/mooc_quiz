/**
 * tools/exp.mjs —— 单变量实验台账（控制变量用）
 *
 * 一次提交只改一道题，改之前记账、改之后记分。
 * 因为 answer_bank 是按题号位置组织的，"上一次到底改了哪题"最容易记混，
 * 所以每次改动必须留一条可回滚的记录。
 *
 * 用法：
 *   node tools/exp.mjs list
 *   node tools/exp.mjs flip 6 9 lovely --why "numbers.wav 171.41s: towns with lovely names"
 *   node tools/exp.mjs mark 3 100          # 第 3 条实验提交后得分
 *   node tools/exp.mjs revert 3            # 回滚第 3 条（会把库改回 from）
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const BANK = path.join(ROOT, 'answer_bank.json');
const LEDGER = path.join(ROOT, 'artifacts', 'experiments.json');

const cmd = process.argv[2];
const load = () => fs.existsSync(LEDGER) ? JSON.parse(fs.readFileSync(LEDGER, 'utf8')) : [];
const save = rows => fs.writeFileSync(LEDGER, JSON.stringify(rows, null, 2), 'utf8');
const bank = () => JSON.parse(fs.readFileSync(BANK, 'utf8'));

function itemIndex(unit, q) {
  const items = bank().units[String(unit)].items;
  const i = items.findIndex(x => Number(x.q) === Number(q));
  if (i < 0) throw new Error(`U${unit} 没有 Q${q}`);
  return i;
}

if (cmd === 'list') {
  const rows = load();
  if (!rows.length) { console.log('（还没有实验记录）'); process.exit(0); }
  for (const r of rows) {
    console.log(`#${r.id} U${r.unit} Q${r.q}  ${r.from} → ${r.to}  ` +
      `${r.result == null ? '[未交]' : '得分 ' + r.result}  ${r.why || ''}`);
  }
} else if (cmd === 'flip') {
  const [unit, q, to] = process.argv.slice(3, 6);
  const wi = process.argv.indexOf('--why');
  const why = wi > 0 ? process.argv[wi + 1] : '';
  const i = itemIndex(unit, q);
  const rows = load();
  const b = bank();
  const from = b.units[String(unit)].items[i].a;
  if (from === to) { console.log(`U${unit} Q${q} 本来就是 ${to}，无需改`); process.exit(0); }
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  fs.copyFileSync(BANK, path.join(ROOT, `answer_bank.json.bak-${stamp}`));
  b.units[String(unit)].items[i].a = to;
  fs.writeFileSync(BANK, JSON.stringify(b, null, 2) + '\n', 'utf8');
  const id = (rows.at(-1)?.id || 0) + 1;
  rows.push({ id, at: new Date().toLocaleString('sv'), unit: Number(unit), q: Number(q), from, to, why, result: null, bak: `answer_bank.json.bak-${stamp}` });
  save(rows);
  console.log(`#${id} 已改 U${unit} Q${q}: ${from} → ${to}`);
} else if (cmd === 'mark') {
  const [id, score] = process.argv.slice(3, 5);
  const rows = load();
  const r = rows.find(x => String(x.id) === String(id));
  if (!r) { console.log('没有这条记录'); process.exit(1); }
  r.result = Number(score);
  save(rows);
  console.log(`#${r.id} 记分 ${score}`);
} else if (cmd === 'revert') {
  const [id] = process.argv.slice(3, 4);
  const rows = load();
  const r = rows.find(x => String(x.id) === String(id));
  if (!r) { console.log('没有这条记录'); process.exit(1); }
  const i = itemIndex(r.unit, r.q);
  const b = bank();
  b.units[String(r.unit)].items[i].a = r.from;
  fs.writeFileSync(BANK, JSON.stringify(b, null, 2) + '\n', 'utf8');
  console.log(`#${r.id} 已回滚 U${r.unit} Q${r.q} → ${r.from}`);
} else {
  console.log('用法: node tools/exp.mjs list | flip <unit> <q> <to> [--why "..."] | mark <id> <score> | revert <id>');
}
