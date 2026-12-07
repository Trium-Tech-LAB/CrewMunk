# Contributing to Crewmunk

Thank you for helping. Crewmunk is in development, so expect things to move; open an issue before starting a large change, so we can agree on the approach first.

## Reporting a problem

Open an issue with:

- the version or commit you used, your operating system and browser;
- the steps you took, what happened and what you expected;
- a screenshot or log if it helps, with synthetic data only: no credentials, tokens or personal data.

Security problems do not go in issues: see [SECURITY.md](SECURITY.md).

## Proposing a change

1. Set up the toolchain: Node.js 26.14.0 (see `.nvmrc`), pnpm 10.33.0 and Git, then `pnpm install`.
2. Branch from `main`: `feat/<topic>`, `fix/<bug>`, `docs/<topic>`, `refactor/<topic>` or `chore/<topic>`, in kebab-case.
3. Keep each commit to one logical change, with a [Conventional Commits](https://www.conventionalcommits.org/) message in English: `<type>: <imperative description>`, the body explaining why.
4. Add or update the tests that cover your change. Run `pnpm verify` (lint, typecheck, build and unit tests); it must pass.
5. Open a pull request against `main` that says what changes for the person using Crewmunk, and how you checked it. Another person reviews it before it is merged; nobody merges their own change unreviewed.

Write code, comments, docstrings and documentation in English. User-facing text goes through the interface translations (English and French at least): add both.

The harnesses under `quality/` qualify releases and pilot runs. Some of them read run receipts kept in the project's private archive, so they are not required for a contribution; `pnpm verify` is.

## License

By contributing, you agree that your contribution is licensed under the [Apache License 2.0](LICENSE), as stated in its section 5.
