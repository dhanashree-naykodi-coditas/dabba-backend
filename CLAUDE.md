# dabba-backend (Level 3)

Backend for Dabba: one TypeScript on Node application, modules M1 to M8 inside it (TD-01, TD-03). Specs, requirements and tests live in the project docs (`../../modules/`, `../../architecture/`), not here. Local development only (DEC-046): fake data, no real money, no providers.

## Commands
- `powershell scripts/db.ps1 start` / `stop`: project-owned PostgreSQL 17 (port 54329, data in `.pgdata`, git-ignored). First time: `initdb`, then create `dabba_dev` and `dabba_test`.
- `npm run migrate` (needs `DABBA_ENV=local`), `npm run seed`, `npm test`, `npm run typecheck`.

## Structure
- `src/platform/`: config (fails closed unless `DABBA_ENV=local`), db, injectable clock, outbox and handled-event rule (M1-FR-021), ports with local stand-ins (message sink, assignment resolver).
- `src/m1/`: one file per concern. Operations take a `Ctx`; refusals throw `Refused(code)`.
- `migrations/NNN_*.sql`: forward-only, one schema per module. `test/`: vitest against `dabba_test`, schema rebuilt per test.

## Conventions
- Money in whole minor units, time in UTC, append-only records enforced by triggers, default deny, no hidden parameter defaults.
- Provider-facing code stays behind an interface in `src/platform/ports.ts`.
