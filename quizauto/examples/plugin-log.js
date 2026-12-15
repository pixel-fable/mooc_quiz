(() => {
  'use strict';

  const QA = window.QuizAutomation;
  if (!QA || !QA.current) throw new Error('Start an engine first');

  let questionStartedAt = 0;
  let answered = 0;
  let skipped = 0;

  QA.current.use({
    name: 'timing-report',
    install(engine) {
      engine.on('question', ctx => {
        questionStartedAt = Date.now();
        console.log('[plugin] question', ctx.step, ctx.question.text.slice(0, 40));
      });

      engine.on('answer', ctx => {
        answered++;
        console.log('[plugin] answered', ctx.option.text, 'after', Date.now() - questionStartedAt, 'ms');
      });

      engine.on('noMatch', () => {
        skipped++;
      });

      engine.on('stop', ctx => {
        console.table({
          answered: answered,
          skipped: skipped,
          reason: ctx.reason,
          report: engine.status()
        });
      });
    }
  });
})();
