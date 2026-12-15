/**
 * packages/core/course.test.mjs —— 课程配置加载测试（离线，毫秒级）
 * 跑：node packages/core/course.test.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { normalizeCourse, loadCourse, listCourses, DEFAULT_POLICY } from './course.mjs';

let pass = 0, fail = 0;
const fails = [];
const eq = (l, a, e) => {
  const A = JSON.stringify(a), E = JSON.stringify(e);
  if (A === E) { pass++; console.log('  ✅ ' + l); }
  else { fail++; fails.push(l); console.log('  ❌ ' + l + '\n      实际 ' + A + '\n      期望 ' + E); }
};
const ok = (l, c, x) => {
  if (c) { pass++; console.log('  ✅ ' + l); }
  else { fail++; fails.push(l); console.log('  ❌ ' + l + ' ' + (x ?? '')); }
};

console.log('[1] 正常配置');
{
  const r = normalizeCourse({
    platform: 'icourse163',
    name: '测试课程',
    courseKey: 'JSSVC-1207554802',
    termId: '1488569457',
    policy: { pace: 2000, maxPerRun: 3 }
  });
  ok('校验通过', r.ok, JSON.stringify(r.errors));
  eq('baseUrl 由 courseKey+termId 算出', r.config.baseUrl,
     'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457');
  eq('policy 覆盖 pace', r.config.policy.pace, 2000);
  eq('policy 覆盖 maxPerRun', r.config.policy.maxPerRun, 3);
  eq('未指定的策略取默认', r.config.policy.submitQuiz, 'machine');
}

console.log('\n[2] 缺必填字段要报错，不许静默补默认');
{
  const r1 = normalizeCourse({ platform: 'x', termId: '1' });
  eq('缺 courseKey → 失败', r1.ok, false);
  ok('错误里点名 courseKey', (r1.errors || []).some(e => e.includes('courseKey')), r1.errors);

  const r2 = normalizeCourse({ courseKey: 'a', termId: 'b' });
  eq('缺 platform → 失败', r2.ok, false);

  const r3 = normalizeCourse({ platform: 'x', courseKey: 'a', termId: 'b' });
  eq('三件齐了 → 通过', r3.ok, true);
}

console.log('\n[3] 红线：单元测验必须人交');
{
  const r = normalizeCourse({
    platform: 'x', courseKey: 'a', termId: 'b',
    policy: { submitUnitQuiz: 'machine' }
  });
  eq('改成 machine → 被拒绝', r.ok, false);
  ok('错误说明是红线', (r.errors || []).some(e => e.includes('红线')), r.errors);
}

console.log('\n[4] 非法取值');
{
  eq('pace 为 0 → 失败', normalizeCourse({ platform: 'x', courseKey: 'a', termId: 'b', policy: { pace: 0 } }).ok, false);
  eq('submitQuiz 乱写 → 失败', normalizeCourse({ platform: 'x', courseKey: 'a', termId: 'b', policy: { submitQuiz: 'auto' } }).ok, false);
  eq('onUnknownType 乱写 → 失败', normalizeCourse({ platform: 'x', courseKey: 'a', termId: 'b', policy: { onUnknownType: 'ignore' } }).ok, false);
}

console.log('\n[5] 从真实文件加载 courses/oral-english.json');
{
  const r = loadCourse('oral-english');
  ok('加载成功', r.ok, JSON.stringify(r.errors));
  if (r.ok) {
    eq('课程号', r.config.courseKey, 'JSSVC-1207554802');
    eq('学期 id', r.config.termId, '1488569457');
    eq('提交策略：单元测验人交', r.config.policy.submitUnitQuiz, 'human');
    ok('baseUrl 与源码里写死的一致',
      r.config.baseUrl === 'https://www.icourse163.org/learn/JSSVC-1207554802?tid=1488569457',
      r.config.baseUrl);
  }
  const miss = loadCourse('__not_exist__');
  eq('不存在的课程 → 失败', miss.ok, false);
  ok('错误里带路径', (miss.errors || []).some(e => e.includes('courses')), miss.errors);
}

console.log('\n[6] 临时目录里的坏 json');
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'course-'));
  fs.writeFileSync(path.join(tmp, 'bad.json'), '{ 不是 json', 'utf8');
  fs.writeFileSync(path.join(tmp, 'good.json'), JSON.stringify({
    platform: 'x', courseKey: 'k', termId: 't'
  }), 'utf8');
  const b = loadCourse('bad', tmp);
  eq('坏 JSON → 失败', b.ok, false);
  ok('错误说明是 JSON', (b.errors || []).some(e => e.includes('JSON')), b.errors);
  const names = listCourses(tmp);
  ok('listCourses 列出 2 个', names.length === 2, JSON.stringify(names));
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log('\n[7] 默认值表');
{
  eq('默认 pace', DEFAULT_POLICY.pace, 1500);
  ok('默认 pace ≥ 1000ms（K8 红线）', DEFAULT_POLICY.pace >= 1000, DEFAULT_POLICY.pace);
  eq('默认 unit 策略', DEFAULT_POLICY.submitUnitQuiz, 'human');
  eq('默认未知题型策略', DEFAULT_POLICY.onUnknownType, 'strict');
}

console.log('\n===== 结果：' + pass + ' 通过 / ' + fail + ' 失败 =====');
if (fail) { console.log('失败项: ' + fails.join('; ')); process.exitCode = 1; }
else console.log('全部通过（配置从此真的生效）');
