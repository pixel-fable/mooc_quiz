# Changelog

All notable changes to this project are recorded here.

## v1.1.0 — 2026-12-15

### Added

- New popup guard for “并发限制 / 请稍后再试” style rate-limit modals: text-based detection, leaf-button clicks, stacked-modal handling, stats and increasing backoff.
- New `testrun` one-time opt-in permits (ADR-0014): account, course, runId, expiry and action binding; default SafetyGate paths are unchanged.
- New `exam.mjs` port for exam reading, filling, submission confirmation and post-submit readback.
- Assignment integrity checkbox is an explicit `acceptIntegrity` opt-in.
- Public docs: architecture, validation record, responsible use, changelog, contributing and security policy.
- GitHub Actions workflow for the offline test suite.

### Changed

- Option text matching now prefers exact matches; fixes cases such as “on sale” vs “on sales”.
- Unit quiz test-run path is gated by the explicit one-time permit.
- No answer bank, exam bank or personal run evidence is included in the public repository. A minimal synthetic `answer_bank.json` supports tests and demos.

### Validation

- Offline: `npm --prefix quizauto run verify` passed; backend tests 10/10.
- Live test account: unit quizzes U2–U9 each once, all 100; exam submitted once; 8/8 assignments; one discussion reply with self-like.
- AI-independent answers agreed with the private bank on 145/160 questions; bank fallback corrected the other 15. See `docs/VALIDATION.md`.

## v1.0.0 — 2026-12-15

- First public source snapshot: engine, site adapter, browser runtime, capability registry and test harness.
