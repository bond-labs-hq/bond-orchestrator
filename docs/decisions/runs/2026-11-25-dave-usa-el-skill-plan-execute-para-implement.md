---
agent: "dave"
kind: "agy"
branch: "plan/ticket-pr-p5"
base: "main@b8130b0"
orchestrator: "claude/dev-claude-2"
started_at: "2026-11-25T14:03:41Z"
finished_at: "2026-11-25T14:15:13Z"
status: "reported"
commits:
  - "49593d3 feat(hub): support hub PRs, hub discovery, local branch mounting, and sibling PR links"
decisions: []
---

## Request

**2026-11-25T14:03:41Z**

Usa el skill plan-execute para implementar SOLO la fase P5 del plan /home/jose/gitrepos/bond-hub/docs/plans/2026-11-25-bond-app-ticket-desde-pr.md (léelo entero; las decisiones clave son D4, D5, D6 y sobre todo D8, y el 'Contexto añadido' sobre ismHUB). No edites el fichero del plan: informa del progreso en tu respuesta. Trabajas en este worktree de bond-app (rama plan/ticket-pr-p5, base main con P1-P4 integradas: src/core/pr-source.ts, resolveSource/searchPullRequests/createTicketFromSource en src/core/orchestrator.ts, checkout de la rama de la PR en repo único (P2), alta 'Desde una PR' en app/mods/bond-board (P3), y modo hub con Azure y URLs relativas de hub.toml (P4: resolveHubRepoUrl en src/core/hub.ts, tokens por repo en src/core/hub-session.ts)). Primero: npm ci --ignore-scripts. Objetivo P5 (D8, solo con un hub existente): (A) PR del propio hub (repo con hub.toml, GitHub o Azure): el ticket es de hub (hub_url, hub_base = base de la PR, target_branch = rama de la PR). (B) PR de un repo que está en un hub: resolve devuelve 'hubs: [{url, name}]' con los hubs conocidos que listan ese repo (en Azure, repos de la organización que tienen hub.toml — usa listRepositories cacheado y isHub/lectura de hub.toml con caché de minutos, resolviendo URLs relativas con resolveHubRepoUrl; en GitHub, hubs entre favoritos y recientes); el alta los propone y el usuario elige uno; POST /tickets con source_pr_url + hub_url crea el ticket de hub con target_branch = rama de la PR y hub_base = base del hub (de hub.toml). Sin hub elegido o sin hubs, sigue siendo ticket de repo único como hoy. En ambos casos resolve devuelve también 'hub: {url, name, repos: [{name, url, branch_exists, pr_url}]}' (branch_exists: la rama existe en el remoto de ese repo; pr_url: PR abierta con esa rama como head en ese repo — GitHub findOpenPullRequestByHead / Azure findActivePullRequestByHead). (C) Montaje (D5): al montar el hub para un ticket con source_pr_url, en el hub y en cada repo donde origin/<rama> existe crea la rama local <rama> desde origin/<rama> (sin moverse de la base; los submódulos quedan como hoy), para que 'bond team <rama>' dentro del contenedor use la rama existente (bond usa la rama local si existe: git worktree add <path> <rama>); los repos sin la rama arrancan de su base como hoy. Nada de cambios en bond CLI. (D) Entrega del hub: push fast-forward (el PUSH_SCRIPT de P2 ya exige FF; no forzar nunca), PR existente enlazada (openPullRequest devuelve la abierta con created:false) o nueva en los repos que no tenían; repo_states del run con la PR de cada repo; el cuerpo de cada PR enlaza las URLs de las PRs hermanas (src/core/delivery.ts pullRequestBody, hoy solo nombres en 'Mismo ticket en:'). No subir punteros de submódulos. (E) UI del alta (app/mods/bond-board/main.js y model.js): al elegir una PR de hub, listar los repos del hub con su rama/PR asociada (o 'sin rama: base X'); al elegir la PR de un repo con hubs, un selector 'Hub' con los propuestos más 'Ninguno (solo este repo)'; el resumen lo refleja. Sin colores fijos, textos en español. Pruebas: unitarias con fetch/docker/hc falsos (tests/unit/pr-source.test.ts, hub-azure.test.ts como modelo), UI (tests/ui) y, si es viable, integración del montaje con remotos git locales (npm run test:integration: Docker, hc en sesión propia vía tests/helpers/hc-sandbox.ts; nunca contra el core, máquinas o ventana de herdr-app del usuario; nada de agentes reales de pago). Verifica con npm run typecheck && npm test && npm run test:ui. CHANGELOG.md bajo '## Sin publicar' y README (apartado 'Tickets desde una PR o rama remota'). Commit en tu rama con mensaje en inglés (Conventional Commits) y trailers 'Agent: agy', 'Decision: 2026-11-25-vertical-desde-una-pr-solo-con-un-hub-existente', 'Decision: 2026-11-25-hub-desde-pr-ramas-locales-desde-origin-en-cada-repo-sin-cambiar-bond' y 'Decision: 2026-11-25-prs-asociadas-de-un-hub-misma-rama-como-head-en-cada-repo', sin push. Responde con un resumen: ficheros, pruebas y resultados.

[memoria de decisiones] Si registras decisiones con bond, commitea los ficheros de docs/decisions/ en esta rama junto con tu trabajo: viajan con la rama y se revisan con el código. No escribas en el plan ni en docs/decisions/runs/.

## Report

Implementada la **fase P5** del plan `2026-11-25-bond-app-ticket-desde-pr` en la rama `plan/ticket-pr-p5` (commit `49593d3`, sin push y sin modificar el fichero del plan).

### Cambios realizados

- **Resolución y descubrimiento de hubs (A y B):**
  - [src/core/pr-source.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/src/core/pr-source.ts): añadidos `SourceHubRef`, `SourceHubRepoStatus`, `SourceHubInfo` y los campos opcionales `hubs` y `hub` en `SourceInfo`.
  - [src/runner/github-client.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/src/runner/github-client.ts) y [src/runner/azure-devops-client.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/src/runner/azure-devops-client.ts): añadido `getHubToml` para leer `hub.toml` en GitHub y Azure Repos.
  - [src/core/orchestrator.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/src/core/orchestrator.ts) y [src/server/app.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/src/server/app.ts): `resolveSource(url, hubUrl?)` (y `GET /api/v1/prs/resolve?url=…&hub_url=…`) devuelve `hub: { url, name, base, repos: [{ name, url, base, branch_exists, pr_url }] }` tanto para PRs de un hub (GitHub o Azure) como para PRs de un repo listado en hubs conocidos (`hubs: [{ url, name }]`), usando `azureReposCache` y caché de `hub.toml` de 5 minutos (en Azure sobre repos de la organización con `resolveHubRepoUrl`, en GitHub entre favoritos y recientes). `createTicketFromSource` acepta `source_pr_url` + `hub_url` creando el ticket de hub con `hub_base` de `hub.toml` y `target_branch` de la PR.
- **Montaje del hub (C, D5):**
  - [src/core/hub-session.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/src/core/hub-session.ts) y `startRun` en [src/core/orchestrator.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/src/core/orchestrator.ts): `mountExisting` y `mountRepos` reciben `targetBranch` cuando el ticket tiene `source_pr_url` y crean `git branch -f <rama> origin/<rama>` en el hub y en cada repo donde `origin/<rama>` existe (sin moverse de su base); los repos sin la rama permanecen en su base.
- **Entrega del hub (D, D6):**
  - [src/core/delivery.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/src/core/delivery.ts) y `deliverHub` en [src/core/orchestrator.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/src/core/orchestrator.ts): push fast-forward (sin reintentar `not fast-forward`, sin force y sin subir punteros de submódulos), pre-descubrimiento de PRs abiertas existentes (`findPullRequestByHead` en `repoAccessFor`) para enlazarlas con `created: false` y rellenar `repo_states`, y `pullRequestBody` formatea enlaces Markdown `[repo](url)` en `Mismo ticket en:`.
- **UI del alta (E):**
  - [app/mods/bond-board/main.js](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/app/mods/bond-board/main.js) y [app/mods/bond-board/model.js](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/app/mods/bond-board/model.js): eliminado el bloqueo a hubs de Azure en `resolvePr`, añadido el selector **Hub** (con «Ninguno (solo este repo)») cuando hay `hubs` propuestos, listado de repos del hub con su PR abierta / rama / `sin rama: base X`, y resumen actualizado sin colores fijos.
- **Documentación y pruebas:**
  - [CHANGELOG.md](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/CHANGELOG.md) y [README.md](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/README.md).
  - [tests/unit/pr-hub.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/tests/unit/pr-hub.test.ts), [tests/ui/brand.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/tests/ui/brand.test.ts), [tests/ui/mods.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/tests/ui/mods.test.ts) y [tests/integration/hub-pr-mount.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p5/tests/integration/hub-pr-mount.test.ts).

### Verificación

- `npm run typecheck`: OK (`tsc --noEmit` sin errores).
- `npm test`: **460/460** pasados (incluidas las nuevas pruebas de `tests/unit/pr-hub.test.ts`).
- `npm run test:ui`: **110/110** pasados (incluidas las nuevas pruebas en `tests/ui/brand.test.ts` y `tests/ui/mods.test.ts`).
- `node --test tests/integration/hub-pr-mount.test.ts`: **no pudo ejecutarse** hasta el montaje en contenedor porque el demonio Docker local tiene agotados los pools de subredes (`all predefined address pools have been fully subnetted`) con 29 redes/contenedores `bond-net-run-*` activos de otras sesiones que no se han tocado.

### Siguiente paso recomendado

Revisar el commit `49593d3` en `plan/ticket-pr-p5` y, cuando se liberen redes Docker en el host, ejecutar `node --test tests/integration/hub-pr-mount.test.ts` para validar el montaje en contenedor.
