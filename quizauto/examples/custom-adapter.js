(() => {
  'use strict';

  const QA = window.QuizAutomation;
  if (!QA) throw new Error('Load quiz-automation.js first');

  /*
   * 大多数“题干/选项/下一题”结构只需要覆盖选择器。
   * 如果你的站点 DOM 差异不大，优先用 LegacyExamAdapter，而不是从零写适配器。
   */
  QA.registerAdapter('mySite', options => new QA.LegacyExamAdapter({
    question: ['.exam-question'],
    title: ['.stem', '.content'],
    options: ['.choices'],
    option: ['.choice'],
    type: ['.question-type'],
    toolbar: ['.exam-actions'],
    next: ['.next', 'button'],
    modal: ['.modal', '.dialog', '[role="dialog"]']
  }));

  const engine = QA.start({
    preset: 'balanced',
    adapter: 'mySite',
    data: {
      '示例题干': 'A',
      '示例多选题': 'ABD',
      '示例判断题': 'Y'
    },
    hud: true,
    config: {
      maxQuestions: 100,
      noSubmit: true
    }
  });

  window.myQuizEngine = engine;
})();
