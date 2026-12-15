/**
 * packages/capabilities/definitions.mjs —— v1 能力定义清单
 *
 * 与 features/*.json 一一对应。状态必须诚实：
 *   - 已接站点端口：ported / verified
 *   - 只有设计：planned（不能拿设计当实现）
 */

const base = {
  layer: 'capability',
  inputs: ['task'],
  outputs: ['fsmState'],
  failure: ['retryable', 'wait', 'human', 'fatal'],
  canonical: true
};

export const DEFAULT_CAPABILITIES = [
  {
    ...base,
    id: 'quiz.attempt',
    title: '测验作答（随堂 / 单元共用流程）',
    steps: ['locate', 'read', 'answer', 'fill', 'submit', 'verify'],
    siteBindings: ['icourse163'],
    hosts: ['cdp'],
    safety: { permit: true, irreversible: true, actions: ['quiz.start', 'quiz.submit'] },
    evidence: { kind: ['dom', 'platform'], required: true },
    status: 'verified',
    runtime: ['cdp'],
    policy: ['pace', 'submitMode', 'quota']
  },
  {
    ...base,
    id: 'video.complete',
    title: '视频进度完成',
    steps: ['locate', 'play', 'verify'],
    siteBindings: ['icourse163'],
    hosts: ['cdp'],
    safety: { permit: false, irreversible: false, actions: [] },
    evidence: { kind: ['player'], required: true },
    status: 'verified',
    runtime: ['cdp'],
    policy: ['pace']
  },
  {
    ...base,
    id: 'video.watch',
    title: '视频观看并触发弹题（子 attempt）',
    steps: ['locate', 'play', 'observe', 'verify'],
    siteBindings: ['icourse163'],
    hosts: ['cdp'],
    safety: { permit: false, irreversible: false, actions: [] },
    evidence: { kind: ['player', 'popup'], required: true },
    status: 'planned',
    runtime: ['cdp'],
    policy: ['pace']
  },
  {
    ...base,
    id: 'interactive.question',
    title: '视频内弹题作答',
    steps: ['locate', 'read', 'answer', 'fill', 'submit', 'verify'],
    siteBindings: ['icourse163'],
    hosts: ['cdp'],
    safety: { permit: true, irreversible: true, actions: ['quiz.start', 'quiz.submit'] },
    evidence: { kind: ['dom', 'platform'], required: true },
    status: 'planned',
    runtime: ['cdp'],
    policy: ['submitMode', 'permit']
  },
  {
    ...base,
    id: 'doc.read',
    title: '文档下载 / 阅读',
    steps: ['locate', 'play', 'verify'],
    siteBindings: ['icourse163'],
    hosts: ['cdp', 'file'],
    safety: { permit: false, irreversible: false, actions: [] },
    evidence: { kind: ['file'], required: true },
    status: 'verified',
    runtime: ['cdp'],
    policy: ['pace']
  },
  {
    ...base,
    id: 'social.reply',
    title: '课堂讨论回复',
    steps: ['locate', 'publish', 'verify'],
    siteBindings: ['icourse163'],
    hosts: ['cdp'],
    safety: { permit: true, irreversible: true, actions: ['social.publish'] },
    evidence: { kind: ['dom', 'platform'], required: true },
    status: 'ported',
    runtime: ['cdp'],
    policy: ['live', 'permit', 'pace']
  },
  {
    ...base,
    id: 'social.review',
    title: '作业互评 / 自评',
    steps: ['locate', 'review', 'verify'],
    siteBindings: ['icourse163'],
    hosts: ['cdp', 'page'],
    safety: { permit: true, irreversible: true, actions: ['social.review'] },
    evidence: { kind: ['dom', 'platform'], required: true },
    status: 'ported',
    runtime: ['cdp', 'page'],
    policy: ['live', 'permit', 'pace', 'reviewMode']
  },
  {
    ...base,
    id: 'answer.lookup',
    title: '答案 source 链',
    steps: ['lookup'],
    siteBindings: ['*'],
    hosts: ['node'],
    safety: { permit: false, irreversible: false, actions: [] },
    evidence: { kind: ['answer'], required: false },
    status: 'ported',
    runtime: ['node', 'cdp'],
    policy: ['noAnswer']
  },
  {
    ...base,
    id: 'assignment.submit',
    title: '单元作业提交（书面 / 口头）',
    steps: ['locate', 'compose', 'submit', 'verify'],
    siteBindings: ['icourse163'],
    hosts: ['cdp'],
    safety: { permit: true, irreversible: true, actions: ['assignment.submit'] },
    evidence: { kind: ['dom', 'platform'], required: true },
    status: 'verified',
    runtime: ['cdp'],
    policy: ['live', 'permit', 'submitMode']
  },
  {
    ...base,
    id: 'media.harvest',
    title: '抓取 m3u8 / 媒体地址',
    steps: ['locate', 'observe', 'download'],
    siteBindings: ['icourse163'],
    hosts: ['extension', 'cdp'],
    safety: { permit: false, irreversible: false, actions: [] },
    evidence: { kind: ['file', 'url'], required: true },
    status: 'dry-run',
    runtime: ['extension', 'cdp'],
    policy: ['rateLimit']
  },
  {
    ...base,
    id: 'text.transcribe',
    title: '语音转写（faster-whisper）',
    steps: ['locate', 'run', 'verify'],
    siteBindings: ['*'],
    hosts: ['python'],
    safety: { permit: false, irreversible: false, actions: [] },
    evidence: { kind: ['file'], required: true },
    status: 'dry-run',
    runtime: ['python'],
    policy: ['rateLimit']
  },
  {
    ...base,
    id: 'text.ocr',
    title: '抽帧 OCR（Windows OCR）',
    steps: ['locate', 'run', 'verify'],
    siteBindings: ['*'],
    hosts: ['python', 'uia'],
    safety: { permit: false, irreversible: false, actions: [] },
    evidence: { kind: ['file'], required: true },
    status: 'dry-run',
    runtime: ['python', 'uia'],
    policy: ['rateLimit']
  },
  {
    ...base,
    id: 'text.translate',
    title: '页面 / 字幕翻译',
    steps: ['locate', 'run', 'verify'],
    siteBindings: ['*'],
    hosts: ['extension'],
    safety: { permit: false, irreversible: false, actions: [] },
    evidence: { kind: ['dom', 'file'], required: false },
    status: 'dry-run',
    runtime: ['extension'],
    policy: ['rateLimit']
  }
];
