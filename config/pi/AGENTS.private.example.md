# Private Pi overlay example

Keep workplace-specific MCP notes outside Kitto's managed block in `$PI_CODING_AGENT_DIR/AGENTS.md` (normally `~/.pi/agent/AGENTS.md`). Do not put private endpoints in `config/pi/AGENTS.md`.

Add notes like these outside the managed block:

```markdown
<!-- kitto:start -->
Kitto-managed instructions remain unchanged here.
<!-- kitto:end -->

## Private workplace MCP notes

- `atlassian`: company wiki and Jira via `https://wiki.example.internal/mcp/`.
- `gitlab`: code review and CI via `https://gitlab.example.internal/mcp/`.
- Check `/mcp` before using these private tools; live connection status decides availability.
```

Keep credentials in environment variables or the operator's private MCP configuration. Do not commit real workplace URLs or tokens.
