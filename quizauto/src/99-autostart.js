(() => {
  'use strict';

  const QA = window.QuizAutomation;
  if (!QA) throw new Error('QuizAutomation core is not loaded');

  QA.bootstrap = options => {
    if (!QA.data || !QA.data.legacyExam1000) {
      throw new Error('legacyExam1000 data module is not loaded');
    }
    const base = {
      preset: window.QUIZ_AUTOMATION_PRESET || 'fast',
      adapter: 'legacyExam',
      data: QA.data.legacyExam1000,
      hud: true
    };
    return QA.start(Object.assign(base, options || {}));
  };

  QA.startCurrent = QA.bootstrap;

  if (window.QUIZ_AUTOMATION_AUTOSTART !== false) {
    const options = window.QUIZ_AUTOMATION_OPTIONS || {};
    QA.bootstrap(options);
  }
})();
