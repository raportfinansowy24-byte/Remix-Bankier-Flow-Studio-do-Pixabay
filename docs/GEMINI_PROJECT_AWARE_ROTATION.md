# Gemini project-aware API key rotation

Gemini API rate limits are applied to the **Google Cloud project**, not to each API key individually. API keys from one project share the same quota.

## Railway variables

Keep the API keys in Railway only. For each API key variable, add the matching non-secret Google Cloud project ID:

| API key variable | Project ID variable |
|---|---|
| `GEMINI_API_KEY` | `GEMINI_PROJECT_ID` |
| `GEMINI_API_KEY_2` | `GEMINI_PROJECT_ID_2` |
| `GEMINI_API_KEY_3` | `GEMINI_PROJECT_ID_3` |
| `GEMINI_API_KEY_4` | `GEMINI_PROJECT_ID_4` |
| `GEMINI_API_KEY_5` | `GEMINI_PROJECT_ID_5` |
| `GEMINI_API_KEY_N` | `GEMINI_PROJECT_ID_N` |

Use the **Google Cloud project ID** associated with that key. Do not enter the account email, API key, display name, or project number.

Keys belonging to the same Google Cloud project must have the same project ID value. Keys belonging to distinct projects must have their own distinct IDs.

## Runtime behavior

- Quota cooldowns and RPM pacing are shared by keys mapped to the same project, model, and call scope.
- After a 429, the application skips other keys from the exhausted project and tries the next independent project.
- Authentication failures remain key-specific, so another key from the same project can still be tried.
- Search Grounding and standard generation maintain separate cooldown scopes.
- If a project ID is missing, the key remains available for backward compatibility but is isolated as an unmapped key. Startup logs warn that project-level quota sharing cannot be guaranteed until the matching `GEMINI_PROJECT_ID[_N]` variable is set.
- Structured error diagnostics inspect nested Google error details and log quota metric, quota ID, limit value, and retry delay when Google returns them. API key values are redacted.

## Verification

Run `bun run test:gemini-quota`. The regression test checks duplicate key removal, shared project cooldown, independent project failover, and nested quota-error metadata.

To audit active environment variables without printing raw keys (for example via `railway ssh`), run `bun run check:gemini-keys`. It compares SHA-256 fingerprints to flag duplicate key values and reports configured `GEMINI_PROJECT_ID[_N]` groups. Because the Gemini API does not expose the owning Google Cloud project ID from an API key, verify project ownership per Google account at `https://aistudio.google.com/apikey`.
