(() => {
  'use strict';

  const QA = window.QuizAutomation;
  if (!QA) throw new Error('QuizAutomation core is not loaded');

  QA.bootstrapPublic = options => {
    QA.openSetup(options || {});
    return QA.current;
  };

  if (window.QUIZ_AUTOMATION_AUTOSTART !== false) {
    QA.openSetup();
  }
})();
