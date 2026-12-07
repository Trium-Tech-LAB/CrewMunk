# Crewmunk

[Lire en français](README.fr.md)

**Improve the app your team already uses.** With Crewmunk, the person who spots a problem can point to it on screen, try a change the team prepares with AI, and give the developer feedback on the exact version they tried.

## Can I keep both photos?

A teammate picks *Sommet* (mountain), then *Côte* (coast) in the team's sample gallery. **Before**, the second click clears the first choice. **After**, both photos stay selected and one button clears them together.

<p>
  <a href="docs/images/gallery-before.png"><img src="docs/images/gallery-before.png" width="360" align="top" alt="Before. Only Côte is selected. The circles next to Sommet and Forêt are empty."></a>
  <a href="docs/images/gallery-after.png"><img src="docs/images/gallery-after.png" width="360" align="top" alt="After. Sommet and Côte are both checked. A button below the photos resets the selection."></a>
</p>

The reset button comes from a second round of feedback in the exercise. A colleague tries the first fix and asks for a way to clear the photos using the keyboard. That request stays with the version they tested. The developer knows what to change, and the team can try the button and record which version it accepts before anyone merges the code.

Crewmunk is in development. These screenshots come from a local team exercise with hand-built gallery versions and no AI calls.

English is the primary language for the open-source release. The interface and public documentation will support at least English and French. When contributing code, write comments and docstrings in English.

## Run it locally

You need Node.js 24.22.1 (see `.nvmrc`), pnpm 10.33.0 and Git.

```sh
pnpm install
pnpm verify   # lint, typecheck, build and unit tests
```

To install the desktop app and try it alone on your computer, follow [Install and test](docs/INSTALL_AND_TEST.md).

## Repository layout

| Path | What it holds |
| --- | --- |
| `apps/api`, `apps/worker`, `apps/runner-broker` | The team server: API, background worker and the broker that runs AI tasks in isolation |
| `apps/web`, `apps/desktop` | The web interface and the desktop client (Tauri) |
| `packages/` | Shared domain, contracts, database schema, AI executors and Git integration |
| `infra/`, `operations/` | Self-hosting: VPS install, updates, backups, staging bootstrap |
| `quality/` | Integration and browser harnesses by milestone |
| `design/`, `site/` | Interface prototype and the project showcase |
| `integrations/agent-skills` | Skills that let team members work through Crewmunk from Claude or Codex |
| `docs/` | Install and test guides, README images |

Some code comments and documents cite design notes and run receipts (`implementation/…`, numbered root documents, commit SHAs) from the project's private development archive. Those references do not resolve in this repository.

## Contributing and security

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening an issue or a pull request. To report a vulnerability, follow [SECURITY.md](SECURITY.md) and do not open a public issue.

## License

Crewmunk is licensed under the [Apache License 2.0](LICENSE). Copyright 2026 Trium Tech. The fonts keep their own SIL Open Font License 1.1, and the desktop packages embed third-party programs under their own licenses. See [NOTICE](NOTICE).
