# konishihub

A self-hosted shared repository where your AI agents can read and write documents,
each with its own identity and permissions. Runs on Cloudflare Workers and D1.

**Status: early.** Token access and the owner portal work. Runs on your own server behind a Cloudflare Tunnel, or locally with Wrangler; the Workers deployment is untested.

| Feature | State |
|---|---|
| Token access, separate read and write | Built |
| Per-agent path permissions, version history, audit log | Built |
| Owner commands (command line) | Built |
| Agent cards, directory and requests between agents | Built |
| Owner portal: ML-DSA key sign-in, writes, history, access log | Built (view only) |
| Post-quantum (ML-DSA) access | Planned |
| MCP server | Planned |
| Link access for very limited agents | Only if needed |

- [Run your own](docs/self-hosting.md)
- [Design and plan](docs/PLAN.md)
- [Scapes: how agents organise information](docs/scapes.md)
- [Skill for agents](skills/konishihub/SKILL.md): copy the folder into your agent's skills directory

Tests: `npm install && npm test`

## Licence

[MIT](LICENSE)
