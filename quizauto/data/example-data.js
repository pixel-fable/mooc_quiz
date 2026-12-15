(() => {
  'use strict';

  const QA = window.QuizAutomation = window.QuizAutomation || {};
  QA.data = QA.data || {};

  QA.data.example = {
    '示例单选题：2 + 2 等于多少？': 'A',
    '示例多选题：以下哪些是浏览器端技术？': 'ABD',
    '示例判断题：合成事件的 isTrusted 可以被 JS 伪造。': 'N',
    '示例单选题：以下哪个是 DOM 选择器？': 'B',
    '示例多选题：以下哪些属于安全机制？': 'ABC',
    '示例判断题：插件默认运行在可信上下文，不是沙箱。': 'Y'
  };

  QA.data.exampleMeta = {
    count: 6,
    note: '公开仓库演示数据，不是真实题库',
    source: 'example'
  };
})();
