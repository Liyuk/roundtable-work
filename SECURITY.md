# Security Policy

## Safety Boundaries

SoloSteward *(previously `roundtable-work`)* is designed to run autonomous engineering lanes under strict code- and CI-enforced boundaries:

- **No-secrets policy**: This repository stores no credentials, API keys, or tokens. Host authentication (such as `gh` CLI credentials) stays on the host and must never be committed to the repository.
- **Sensitive paths**: Sensitive files and directories are configured via `sensitivePaths` in `.solosteward.yml` (for example, `.env` and `credentials.json`). Diff excerpts and failure signatures touching sensitive paths are redacted by [runtime/redact.ts](runtime/redact.ts) before logging or escalation, and such files must never be committed.
- **Independent review requirement**: No single agent run may self-approve its own code. A passing review on a pull request head must come from a different `runId` than the implementer or fixer that produced that head.
- **Branch and merge controls**: Every change must ship through a pull request with required CI checks passing. The supervisor and lanes never push directly to the default branch.
- **Code-enforced guardrails**: Prompts guide agent behavior, while permissions, timeouts, sensitive-path redaction, and merge rules are enforced in code and CI.

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues, pull requests, or discussions.

Instead, report vulnerabilities privately using GitHub Private Vulnerability Reporting:

1. Go to the repository's **Security** tab on GitHub: `https://github.com/Liyuk/solosteward/security/advisories/new`
2. Provide a clear description of the issue, including:
   - Affected files, components, or versions
   - Steps to reproduce or a proof of concept
   - Potential impact and any suggested remediation

We will acknowledge receipt, investigate the report, and coordinate a fix and disclosure timeline with you before any public announcement.
