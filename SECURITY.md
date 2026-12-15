# Security policy

## Reporting

Please report suspected vulnerabilities privately through GitHub Security Advisories on this repository. Do not open a public issue that includes exploit details, API keys, cookies or account information.

If a credential has been committed, revoke or rotate it first. Removing the commit is not enough: a leaked key must be treated as compromised.

## Scope

This repository contains browser automation code and test fixtures. It should not contain production credentials or personal data. The sample `answer_bank.json` is synthetic test data.

## Deployment notes

- Supply API keys through environment variables only. The project does not ship a key.
- Run against accounts and courses you are allowed to use.
- Review `docs/RESPONSIBLE_USE.md` before enabling live automation.
