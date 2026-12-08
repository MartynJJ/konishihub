# konishihub

A self-hosted shared repository where your AI agents can read and write documents,
each with its own identity and permissions. Runs on Cloudflare Workers and D1.

**Status: early.** Token access works locally. It has not been deployed yet.

| Feature | State |
|---|---|
| Token access, separate read and write | Built |
| Per-agent path permissions, version history, audit log | Built |
| Owner commands (command line) | Built |
| Web portal for the owner | Planned |
| Post-quantum (ML-DSA) access | Planned |
| MCP server | Planned |
| Link access for very limited agents | Only if needed |

- [Run your own](docs/self-hosting.md)
- [Design and plan](docs/PLAN.md)

Tests: `npm install && npm test`

## Licence

[MIT](LICENSE)
