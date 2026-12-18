# Security Policy

## Reporting a vulnerability

Please report security issues **privately**. Do not open a public GitHub issue for a vulnerability.

- Preferred: open a private advisory at
  https://github.com/sociallensapi/sociallens-mcp/security/advisories/new
- Or email: support@sociallens.dev

Please include the affected version, steps to reproduce, and the impact. We aim to
acknowledge reports within 3 business days and to ship a fix or mitigation as the
severity warrants.

## Scope

This policy covers the `sociallens-mcp` npm package (the MCP server). This server
holds no secrets of its own: it reads the `SOCIALLENS_API_KEY` from the client's
environment and forwards requests to the SocialLens API over HTTPS. The API itself
is operated separately at https://sociallens.dev.

## Supported versions

The latest published `0.2.x` release receives security fixes.
