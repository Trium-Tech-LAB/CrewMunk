# CrewMunk skills for Claude and Codex

Two skills let team members keep their own AI tool and still work through CrewMunk.
They contain instructions only: no MCP server, no CrewMunk token, no network call
([D35, D39, D49](../../implementation/DECISIONS.md)). The direction and the pilot protocol
are in [Local AI tools](../../implementation/LOCAL_AI_TOOLS.md).

| Skill | For | What it does |
| --- | --- | --- |
| [`crewmunk-request-brief`](crewmunk-request-brief/SKILL.md) | Developers in Claude Code or Codex (terminal, IDE, desktop, cloud) | Reads a request brief safely, sets the branch and commit conventions, delivers a draft pull request that CrewMunk tracks |
| [`crewmunk-request-proposal`](crewmunk-request-proposal/SKILL.md) | Product managers and designers in Claude, Claude Design, Codex or another tool | Turns a prototype or idea into a request proposal to paste into the CrewMunk workshop |

## Install

Copy each skill folder to the tool's skills directory.

| Tool | Personal | One repository |
| --- | --- | --- |
| Claude Code | `~/.claude/skills/` | `.claude/skills/` |
| Codex | `~/.agents/skills/` | `.agents/skills/` |

In the Claude apps, upload the skill folder as a ZIP in the capabilities settings where custom
skills are offered.

```bash
cp -R integrations/agent-skills/crewmunk-request-* ~/.claude/skills/
```

```bash
mkdir -p ~/.agents/skills && cp -R integrations/agent-skills/crewmunk-request-* ~/.agents/skills/
```

## Pilot status

CrewMunk has no export button yet. During the pilot the brief is written by hand from the
request, following the format in `crewmunk-request-brief`. Criterion numbers are positions in
the exported revision until CrewMunk stores stable criterion ids (LT1).
