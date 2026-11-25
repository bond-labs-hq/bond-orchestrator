---
agent: "stuart"
kind: "agy"
branch: "plan/ticket-pr-p3"
base: "main@4aa9436"
orchestrator: "claude/dev-claude-2"
started_at: "2026-11-25T12:29:21Z"
finished_at: "2026-11-25T12:44:38Z"
status: "reported"
commits:
  - "6f8cde3 feat(ui): add 'Desde una PR' flow to new ticket dialog"
decisions: []
---

## Request

**2026-11-25T12:29:21Z**

Usa el skill plan-execute para implementar SOLO la fase P3 del plan /home/jose/gitrepos/bond-hub/docs/plans/2026-11-25-bond-app-ticket-desde-pr.md (léelo entero, incluida la sección de P1 y el README de bond-app, apartado 'Tickets desde una PR o rama remota', que documenta la API ya hecha). No edites el fichero del plan: informa del progreso en tu respuesta. Trabajas en este worktree de bond-app (rama plan/ticket-pr-p3, base main con P1 integrada en 4aa9436). Primero: npm ci --ignore-scripts. Objetivo P3: en el diálogo 'Nuevo ticket' (app/mods/bond-board/main.js: createWhat/createWhere/createWho/createSummary/renderCreate/create, y model.js: validateNewTicket, createTicket, launchSummary; cliente HTTP en app/mods/bond-board/api.js) añadir al principio un selector 'De cero' | 'Desde una PR'. 'De cero' queda exactamente como hoy. 'Desde una PR': campo de búsqueda con debounce contra GET /api/v1/prs/search?q=&repo= (lista con estados de carga/error/vacío y chip de host GitHub/Azure, reutilizando los patrones de suggestReposSoon, createIssueRow, hostBadge) y opción de pegar la URL de una PR o rama (GET /api/v1/prs/resolve?url=). Al elegir: resolve; si is_fork o state != open, se muestra deshabilitada con el motivo; si vale, rellena título e historia (editables) y fija repo, rama y base (no editables), y el resumen dice 'PR #n · rama X → base' (o 'rama X → base' sin PR); is_hub se muestra como 'hub'. Al crear se envía source_pr_url (más title, story, agent y opciones) en POST /tickets; mapear los errores source_* / github_* / azure_* a texto en español. Sin colores fijos (tema, markColor/stateColor), textos en español. No toques src/ (es P2, otro agente). Pruebas: tests/ui (spec de herdr-app check, ver tests/ui/mods.test.ts) y tests/ui/brand.test.ts para validateNewTicket. Verifica con npm run typecheck && npm test && npm run test:ui. Entrada en CHANGELOG.md bajo '## Sin publicar'. Al terminar haz commit en tu rama con mensaje en inglés (Conventional Commits) y trailers 'Agent: agy' y 'Decision: 2026-11-25-busqueda-de-prs-github-involves-me-u-owner-repo-azure-por-proyecto-o-repo-y-url-pegada', sin push. Responde con un resumen: ficheros, pruebas y resultados.

[memoria de decisiones] Si registras decisiones con bond, commitea los ficheros de docs/decisions/ en esta rama junto con tu trabajo: viajan con la rama y se revisan con el código. No escribas en el plan ni en docs/decisions/runs/.

## Report

Implementada la **fase P3** del plan [2026-11-25-bond-app-ticket-desde-pr.md](file:///home/jose/gitrepos/bond-hub/docs/plans/2026-11-25-bond-app-ticket-desde-pr.md) en la rama `plan/ticket-pr-p3` (commit `6f8cde3`, sin push y sin editar el fichero del plan ni `src/`).

### Progreso del plan (reportado)
- **P3**: implementado y verificado (`npm run typecheck`, `npm test`, `npm run test:ui` en verde); pendiente de revisión.

### Cambios realizados
- [app/mods/bond-board/model.js](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p3/app/mods/bond-board/model.js):
  - `validateNewTicket`: soporta `kind: "pr"` / `source_pr_url` (sin exigir `repo_url`, `repos`, `hub_url` ni `base_branch`, conservando `title`, `story`, `agent`, `model`, `bondify`, `docker`, `team_engine` cuando `is_hub`, `budget_usd`, `timeout_minutes` y `verify_commands`).
  - `launchSummary`: añade `· rama <target_branch> → <base_branch>` en tickets con `source_pr_url` manteniendo intacto el resumen de tickets de cero.
  - Nuevos helpers `searchPullRequests`, `resolvePullRequest`, `parsePrSearchInput` y `formatSourceError` (mapeo a español de errores `source_*`, `github_*`, `azure_*` y `ticket_invalid`).
- [app/mods/bond-board/main.js](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p3/app/mods/bond-board/main.js):
  - `renderCreate`: selector inicial **De cero** | **Desde una PR** (`kind-scratch` | `kind-pr`). «De cero» conserva el flujo actual.
  - `createWhat` / `searchPrsSoon` / `resolvePr` / `createPrRow`: buscador con debounce contra `GET /api/v1/prs/search?q=&repo=`, botón **Usar URL** (y Enter) para pegar una URL de PR o rama (`GET /api/v1/prs/resolve?url=`), estados de carga/error/vacío, botón **Abrir Ajustes** cuando falta configurar GitHub/Azure, chip de host (`hostBadge`) y deshabilitación con motivo para PRs de fork o cerradas/mergeadas. Al elegir una PR válida rellena `Título` e `Historia` (editables).
  - `createWhere` / `createWho`: en modo PR muestra repo (con insignia `hub` si `is_hub`) y `head → base` fijos (no editables), y habilita «Motor de equipo» en Opciones cuando `is_hub`.
  - `createSummary` / `create`: resumen `PR #n · rama X → base` (o `rama X → base` sin PR) con `hub` si aplica; envía `source_pr_url` en `POST /tickets` y traduce errores a español.
  - *(Sin cambios en `app/mods/bond-board/api.js` para mantener la copia idéntica exigida entre los mods `bond-*`.)*
- [tests/ui/brand.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p3/tests/ui/brand.test.ts): pruebas para `validateNewTicket` con `source_pr_url`, `launchSummary`, `parsePrSearchInput`, `formatSourceError`, `searchPullRequests` y `resolvePullRequest`.
- [tests/ui/mods.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p3/tests/ui/mods.test.ts): nueva especificación `herdr-app check --print-spec` para «Desde una PR» (selector, lista con chips y fork deshabilitado, PR elegida con repo/rama fijos y resumen, rama sin PR y `hub`).
- [CHANGELOG.md](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p3/CHANGELOG.md): entrada bajo `## Sin publicar`.

### Verificación
- `npm run typecheck`: OK (código de salida 0).
- `npm test`: **446/446** pruebas en verde (`108` suites, `0` fallos).
- `npm run test:ui`: **110/110** pruebas en verde (`15` suites, `0` fallos).

### Siguiente paso
Revisar el commit `6f8cde3` en `plan/ticket-pr-p3` (y, si quieres probarlo en `herdr-app`, instalar con `npm run app:install`).
