import { connect, sleep } from '../packages/site-icourse163/cdp.mjs';
import { stemHash } from '../packages/core/stem.mjs';
import { readBank, writeBankAtomic } from '../packages/core/stemstore.mjs';

const cdp = await connect();
try {
  const info = await cdp.ev(`(() => {
    const b = [].slice.call(document.querySelectorAll('.u-questionItem'))[13];
    const lis = [].slice.call(b.querySelectorAll('li'));
    const d = lis.find(x => ((x.querySelector('.optionPos') || {}).innerText || '').trim().startsWith('D'));
    if (!d) return 'NO_D';
    const i = d.querySelector('input');
    (i || d.querySelector('label') || d).click();
    return JSON.stringify({
      stem: ((b.querySelector('.j-richTxt') || {}).innerText || '').replace(/\\s+/g, ' ').trim(),
      dText: (d.innerText || '').replace(/^[A-D][.、．]\\s*/, '').replace(/\\s+/g, ' ').trim()
    });
  })()`);
  const d = JSON.parse(String(info || '{}'));
  console.log('Q14 选 D:', d.dText);

  const bank = readBank('answer_bank.json');
  const h = stemHash(d.stem);
  bank._meta.stems[h] = d.dText;
  bank._meta.stem_meta[h] = { unit: 1, q: 14, source: 'media', at: new Date().toISOString() };
  bank.units['1'].items.find(x => x.q === 14).a = 'D';
  writeBankAtomic('answer_bank.json', bank);
  console.log('库已同步');
  await sleep(300);
} finally { cdp.close(); }
