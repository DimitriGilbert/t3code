# Profiles: per-person history on a shared environment

T3 Code implementation plan — 2026-11-28. Worktree: `/home/didi/workspace/t3code` (branch `ddev`).

## Context

T3 Code assumes one human per environment. Multiple clients already connect to one instance
simultaneously (desktop + phone + browser share one server state), but all history is merged. This
adds **profiles**: a human label chosen when a pairing link is minted, inherited by the session,
stamped onto threads and projects at creation, and used to **filter history server-side**. Goal is
collaboration hygiene (clean per-person history), not privacy: everything except history stays
shared, profile-less records stay visible to everyone, and **no authorization semantics change**
(metadata has no authorization role, per `docs/internals/04_environment-auth.md`).

Locked decisions:

- Profile chosen at pairing-link mint time; sessions inherit it from the grant and cannot change it
  (anti-impersonation).
- Profile-less threads/projects visible to all.
- Server-side filtering (each client only receives its own profile's history over the wire).
- Projects get the same treatment.

## Semantics

- Session profile may be null (all-seeing). For a session holding profile `P`, a row is visible iff
  `row.profile IS NULL OR row.profile = P`.
- **Container rule for projects**: a project is also visible if it has ≥ 1 visible thread, so your
  threads in a teammate's project keep their grouping. `project.removed` items always pass through.
- **"Show all"** toggle (reverse state): history RPCs accept `profileScope: "all"` (default
  `"mine"`); server clamps — profile-less sessions are never filtered. Thread detail
  (`subscribeThread`) is **never** filtered; any session can still open a thread by id.
- Profiles are immutable after creation (same rule as `linkOrigin`,
  `packages/contracts/src/orchestrationV2.ts:125`).
- MCP-created, scheduled-task, agent-created threads/projects: no profile → visible to all.
- Projects are deduplicated by directory path (`ProjectCommands.requireWorkspaceAvailable`), so two
  people adding the same repo share one project record; the profile marks who added it.

## Implementation

### 1. Contracts (`packages/contracts`)

- `ProfileName` schema in `baseSchemas.ts`: `TrimmedNonEmptyString` + new max-length filter
  (nothing reusable exists for length; ~1–40 chars).
- `auth.ts`: `AuthCreatePairingCredentialInput.profile?`; `AuthPairingLink`, `AuthClientSession`,
  `AuthSessionState` gain `profile?` (the who-am-I response is how clients learn their profile,
  `EnvironmentAuth.getSessionState`); `AuthAccessSnapshot` gains `profiles: string[]` (registry list
  for the mint picker).
- `orchestrationV2.ts`: add `profile?: ProfileName` to `OrchestrationV2AppThread` +
  `OrchestrationV2ThreadShell` (rides snapshots like `createdBy` does today);
  `OrchestrationV2SubscribeShellInput`, `OrchestrationV2SearchThreadsInput`,
  `OrchestrationV2GetOlderSettledThreadsInput`, archived-snapshot input gain
  `profileScope?: "mine" | "all"`.
- `project.ts`: `ProjectCreatePayload.profile?`, `OrchestrationProjectShell.profile?`.

### 2. Persistence (one migration, pattern: `116_ForkHistoryMembership.ts`)

- `auth_profiles` registry: `(name TEXT PRIMARY KEY, created_at TEXT NOT NULL)` — written
  `INSERT OR IGNORE` at pairing mint; no rename/delete (yagni).
- `ALTER TABLE auth_pairing_links / auth_sessions ADD COLUMN profile TEXT` (nullable per-session
  attribute precedent: `proof_key_thumbprint`).
- `ALTER TABLE orchestration_v2_projection_threads / projection_projects ADD COLUMN profile TEXT`.
  No backfill — NULL = shared.

### 3. Auth issuance paths (all get an explicit decision)

Funnel: `SessionStore.issue` (`apps/server/src/auth/SessionStore.ts:727`) → row; `VerifiedSession` +
`AuthenticatedSession` gain `profile?`, read from the row in `SessionStore.verify` →
`authenticateToken` mapping.

| Path                                                                                                     | Profile                                                                                    |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Pairing mint (`POST /api/auth/pairing-token`, `t3 auth pairing create --profile`, `AuthPairingLinks.ts`) | input, stored on link + registry                                                           |
| `/oauth/token` exchange (`EnvironmentAuth.ts:1143`)                                                      | **from the grant** — grant overrides client, same as `label` today; redeemer cannot choose |
| Browser cookie (`createBrowserSession`)                                                                  | inherits grant                                                                             |
| Desktop bootstrap                                                                                        | NULL (owner, all-seeing)                                                                   |
| `t3 auth session issue`                                                                                  | `--profile` flag, default NULL                                                             |
| T3 Connect devices                                                                                       | NULL (initially)                                                                           |
| Dev token + children                                                                                     | NULL                                                                                       |
| MCP (`mcp-client`)                                                                                       | n/a — separate audience                                                                    |

Renew-in-place and peer-link extend keep the same row → profile survives automatically. Re-pair
from a new link re-chooses — correct.

### 4. Stamping at creation

- **Threads**: ws launchThread/messages handlers (`ws.ts:2457`, `:2291`) pass
  `currentSession.profile` into `ThreadMessageIntake` → `ThreadLaunchService.launch` →
  `thread.create` payload (server-only field, like `linkOrigin`); projection writer
  (`ProjectionStore.ts:2564` upsert) writes the column from payload on `thread.created`
  (payload_json carries it on every later event, so the conflict-update is naturally consistent).
- **Projects**: `projects.mutate` handler (`ws.ts:3448`) + HTTP twin + `projects.createNew` pass
  principal profile → `ProjectService.create` → `project.create` payload → `ProjectStoreV2.apply`
  writes the column; `meta-updated` upsert must not touch the column. Dedup by path already returns
  the existing (shared) project to the second adder — desired.

### 5. Server-side filtering

One helper (e.g. `ProfileVisibility` service taking session profile + scope) reused everywhere:

- **SQL read paths** — add `AND (profile IS NULL OR profile = ?)`: shell snapshot builders
  (`ProjectionStore.selectShellThreadRows`, `listActiveShellIndex`), `listOlderSettledThreads`,
  `ThreadSearch` (`search`, `searchThreads`, `searchOlderSettled`), archived snapshot. Same for
  projects (`projects.listShells` + HTTP `projects.snapshot`).
- **Live shell tail** (`subscribeOrchestrationV2Shell`, `ws.ts:1372`): extend the existing
  per-subscription predicate pattern (`shouldPublishShellApplicationEvent`,
  `ShellStream.ts:535`) — check the event payload's thread/project profile. Project rule needs the
  container check: per-subscription in-memory set of "projects sent", seeded from snapshot; on a
  passing `thread.updated` whose project isn't in the set, refetch the shell
  (`projectService.getShell`) and emit `project.updated` before it (sequence = triggering event's;
  replay stays consistent because visibility is deterministic). `project.updated` items filtered by
  the rule (visible OR has-visible-threads, one `EXISTS` query — project events are rare).
- **Projects on snapshots**: filter by the same rule; the HTTP fallback snapshot
  (`orchestration-v2/http.ts:99`) shares the builder.
- `projects.mutate` responses keep returning full project rows (how a second person attaches to an
  existing shared project).
- Unfiltered (explicit): `subscribeThread`, guest links, MCP, all workspace RPCs.

### 6. Clients

- `client-runtime`: `sessionStateAtom` exposes profile; shell subscription input wires
  `profileScope` from a persisted per-environment view atom; auth state reducer carries `profile` +
  `profiles` through the existing `subscribeAuthAccess` events (`client-runtime/src/state/auth.ts`).
- **Web**: sidebar "All profiles" toggle (resubscribes; search/older-settled/archived pass the same
  flag — palette follows); profile badge in the toggle/rows when viewing all (field already in
  shells); Sharing & access (`AuthorizedClientsSettings.tsx`): profile input with datalist of
  `AuthAccessSnapshot.profiles` on the mint dialog, profile shown on link + session rows. Desktop:
  same web bundle, nothing extra.
- **Mobile**: same client-runtime; toggle + profile display in sidebar, mint/profile display where
  Sharing & access surfaces exist.
- **i18n**: wrap new copy (`gt`/`msg` per `docs/internals/14_i18n.md`), run `vp run i18n:generate`
  in `apps/web` + `apps/mobile`.

### 7. Docs (small, per docs rules)

- Glossary: one "Profile" row.
- `04_environment-auth.md`: short paragraph — profiles are issuance-time metadata, filtering is
  hygiene, not authorization; full-scope still equals shell; by-id access still works.
- `SECURITY.md` "Intended, not vulnerabilities": one bullet — server omitting other profiles'
  history rows is organizational filtering, not an access boundary.

**Explicitly unchanged**: terminals, checkpoints, settings, approvals, workflows, guest links,
scope model, `RpcAuthorization`. No evals (no model-facing text).

## Verification

1. Server tests at the lowest failing layer: profile filter on snapshot/older-settled/search/archived
   SQL; grant→session profile inheritance + renewal preservation + no-redeemer-override; stamping
   through the launch path; container-rule + piggyback in the shell stream (extend existing
   ProjectionStore/ThreadSearch/auth test files; drain effects per `15_testing.md`, no sleeps).
2. `vp run test:perf:v2-wire` (shell sync changed; per-client wire should shrink for profiled
   sessions).
3. Integrated pass in `test-t3-app`: two browsers paired with different profiles on a seeded dev
   server — mint links, create threads/projects on each, verify isolated sidebars + pickers,
   container grouping for cross-profile threads in a shared directory, "All profiles" toggle
   round-trip, Sharing & access columns.
4. `vp run check:changed` before push. Single PR (one problem), `feat(...)`: profiles — per-person
   history on a shared environment.
