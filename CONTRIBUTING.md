# Contributing

Thanks for taking a look at the project. Bug reports, docs fixes, fixture improvements and site-adapter fixes are welcome.

## Development

```powershell
cd quizauto
npm ci
npm run verify
cd ..
npm run backend:test
```

Node.js 22 or newer is expected. `npm run verify` runs typecheck, the test suite and the browser bundle build. The live browser tests are not part of CI; they need Edge on CDP 9222 and a logged-in account.

## Before you open a pull request

- Add or update a test when behavior changes. For DOM / selector fixes, add a fixture assertion so the same bug is caught offline next time.
- Do not commit API keys, cookies, account details, real answer banks, exam banks, screenshots or raw run artifacts. Use synthetic fixtures.
- Changes that affect SafetyGate, automatic starts or submissions need an ADR in `docs/` and must keep the default path fail-closed.
- Keep the capability registry (`features/*.json`) consistent when you add a capability or change its status.
- Run the two test commands above before requesting review.

By contributing you agree that your changes are licensed under the MIT License, and that you have the right to submit the code.
