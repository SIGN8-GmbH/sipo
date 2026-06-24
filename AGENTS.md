# Project Guidelines

Use this file as the single source of workspace instructions for AI agents in this monorepo.

## Architecture

- Read `ARCHITECTURE.md` before making cross-package changes.
- Monorepo layout:
	- `apps/remix`: main app (React Router + Hono server)
	- `apps/documentation`, `apps/docs`, `apps/openpage-api`: additional apps
	- `packages/lib`: core business logic
	- `packages/trpc`: tRPC API (v2)
	- `packages/api`: ts-rest API (v1)
	- `packages/prisma`: database layer
	- `packages/ui`: shared UI primitives/components
- Keep logic in the correct layer. Do not move server-only concerns into client/shared code.

## Build And Test

- `npm run dev` or `npm run dev:remix`: run app locally
- `npm run lint` / `npm run lint:fix`: lint checks
- `npm run format`: Prettier format
- `npm run test:e2e`: Playwright E2E tests
- `npm run test:dev -w @documenso/app-tests`: run E2E in dev mode
- `npm run test-ui:dev -w @documenso/app-tests`: run E2E with UI
- `npm run dx`: full dev bootstrap (Docker + migrate + seed)

Important:
- Do not run `npm run build` for routine validation unless explicitly requested.
- Prefer targeted checks (lint, focused tests, or package-level type checks).
- Node and npm requirements are defined in `package.json` engines (`node >=22`, `npm >=10.7`).

## Code Style

- Use TypeScript for all code.
- Prefer `type` over `interface`.
- Use functional/declarative patterns. Do not introduce classes.
- Use `const Name = () => {}` for components and helper functions.
- Use named exports for components.
- Use descriptive variable names with auxiliary verbs (`isLoading`, `hasError`).
- Directory names should be lowercase with dashes.
- Do not use one-line if statements.
- Do not add `use client` directives.
- Structure files as: exported component, subcomponents, helpers, static content, types.

## Error Handling And Validation

- Throw `AppError` for application-domain failures.
- On frontend catches, parse with `AppError.parseError(error)`.
- Use early returns and guard clauses.
- Use Zod for validation and `react-hook-form` for forms.
- Use error boundaries for unexpected errors.

## UI And Forms

- Use Shadcn UI, Radix, and Tailwind with a mobile-first approach.
- Use Lucide longhand icon names (for example `HomeIcon`).
- For forms, use `<Form>` and `<FormItem>` patterns and wrap controls in a `<fieldset disabled={isLoading}>` style flow.

## API Conventions (tRPC)

- Keep each route in its own file (for example `routers/teams/create-team.ts`).
- Keep associated route types in a sibling `*.types.ts` file.
- Name schemas as `Z[RouteName]RequestSchema` and `Z[RouteName]ResponseSchema`.
- OpenAPI metadata should only use GET and POST.
- Deconstruct route input on its own line.
- Prefer route names like `get`, `getMany`, `find`, `create`, `update`, `delete`.
- `create` request schema: ID and data at top level.
- `update` request schema: ID at top level and `data` nested.

## Remix And i18n

- In JSX, use `<Trans>string</Trans>` from `@lingui/react/macro`.
- In TypeScript, use the `t\`string\`` macro.
- Use `(params: Route.Params)` and `(loaderData: Route.LoaderData)` in route code.
- Return loader data directly instead of using `json()`.
- Use `superLoaderJson` for complex loader payloads (for example dates/decimals).

## Reference Files

- `ARCHITECTURE.md`: system boundaries and data flow
- `CODE_STYLE.md`: detailed style examples
- `README.md`: local setup and troubleshooting
