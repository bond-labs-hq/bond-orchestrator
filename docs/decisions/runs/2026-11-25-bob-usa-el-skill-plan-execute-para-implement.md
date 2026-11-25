---
agent: "bob"
kind: "agy"
branch: "plan/ticket-pr-p4"
base: "main@63d2edb"
orchestrator: "claude/dev-claude-2"
started_at: "2026-11-25T13:55:20Z"
finished_at: "2026-11-25T14:02:33Z"
status: "reported"
commits:
  - "8e53548 feat(hub): support Azure DevOps hubs and relative hub.toml URLs"
decisions: []
---

## Request

**2026-11-25T13:55:20Z**

Usa el skill plan-execute para implementar SOLO la fase P4 del plan /home/jose/gitrepos/bond-hub/docs/plans/2026-11-25-bond-app-ticket-desde-pr.md (léelo entero: decisiones D2, D5 y D8, el 'Contexto añadido' sobre ismHUB y el Contexto verificado). No edites el fichero del plan: informa del progreso en tu respuesta. Trabajas en este worktree de bond-app (rama plan/ticket-pr-p4, base main con P1-P3 integradas). Primero: npm ci --ignore-scripts. Objetivo P4: el modo hub de bond-app funciona con hubs y repos de Azure Repos además de GitHub. (1) URLs relativas en hub.toml: un hub real (veltechai/NAVIS/ismHUB en Azure) declara repos así: [repos.graph-retrieval] url = "../navis-graph-retrieval-api-python", path = "repos/navis-graph-retrieval-api-python", base = "develop", link = "submodule". Resuélvelas contra la URL del remoto del hub como hace git con los submódulos (https://dev.azure.com/org/proj/_git/hub + ../x = https://dev.azure.com/org/proj/_git/x; en GitHub https://github.com/o/hub.git + ../x = https://github.com/o/x.git), en src/core/hub.ts / hub-session.ts. (2) hub-session.ts (mountRepos ~:145-183 y placeSubmodule) hoy salta todo repo cuya URL no sea de GitHub (validateGitHubUrl): acepta también Azure, clonando cada repo con runner-clone y el token de su host por stdin (orchestrator.repoAccessFor(url).token: GitHub token o PAT de Azure solo si el repo es de la misma organización; si no hay token, el repo queda como hueco reportado, no error). Nunca tokens en argv/env/imagen. (3) validación de tickets: hub_url (src/db/ticket-repo.ts normalizeLayout) acepta Azure (forma canónica dev.azure.com como repo_url); quita la negativa source_azure_hub de createTicketFromSource en src/core/orchestrator.ts (y su prueba en tests/unit/pr-source.test.ts pasa a esperar un ticket de hub). (4) entrega del hub (orchestrator.ts runHubDelivery ~:2228-2446 y assertHubPushTarget en delivery.ts) usa repoAccessFor por repo (push y openPullRequest de GitHub o Azure) en vez de this.github; analyzeHub y proposeUrls siguen funcionando para GitHub. (5) detección de hub de Azure en el alta: GET /api/v1/repos/devcontainer es solo GitHub (owner/repo); añade la vía para un repo de Azure (p. ej. parámetro url) usando AzureDevOpsClient.isHub (ya existe desde P1) — solo API, la UI la ajusta P5. Hubs de GitHub: comportamiento idéntico (pruebas de regresión). Pruebas unitarias con fetch falso y docker/hc falsos como las existentes (tests/unit/hub*.test.ts, azure-repos.test.ts); si es viable, integración del montaje con remotos git locales (npm run test:integration requiere Docker, hc en sesión propia vía tests/helpers/hc-sandbox.ts; nunca contra el core, máquinas o ventana de herdr-app del usuario; no ejecutes agentes reales de pago). No toques app/mods. Verifica con npm run typecheck && npm test. Entrada en CHANGELOG.md bajo '## Sin publicar'. Al terminar haz commit en tu rama con mensaje en inglés (Conventional Commits) y trailers 'Agent: agy' y 'Decision: 2026-11-25-prs-de-hub-en-github-y-azure-devops-llevando-el-modo-hub-a-azure', sin push. Responde con un resumen: ficheros, pruebas y resultados.

[memoria de decisiones] Si registras decisiones con bond, commitea los ficheros de docs/decisions/ en esta rama junto con tu trabajo: viajan con la rama y se revisan con el código. No escribas en el plan ni en docs/decisions/runs/.

## Report

Se ha completado la fase **P4** del plan `2026-11-25-bond-app-ticket-desde-pr` en la rama `plan/ticket-pr-p4` (sin editar el fichero del plan ni `app/mods`, y sin hacer push).

### Cambios realizados

1. **URLs relativas en `hub.toml` ([src/core/hub.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p4/src/core/hub.ts), [src/core/hub-session.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p4/src/core/hub-session.ts)):**
   - Añadido `resolveHubRepoUrl` y soporte en `parseHubToml(text, hubRemoteUrl)` y `HubSession.readHubToml(hubRemoteUrl)` (con fallback a `git remote get-url origin` del hub) para resolver `./` y `../` como `git submodule` tanto en Azure (`dev.azure.com` / `visualstudio.com`) como en GitHub.
   - `fixedGaps`, `repoNameFromUrl` y `setRepoUrlInHubToml` pasan a usar `validateRepoUrl` y `parseAzureRepoUrl`.

2. **Clonado multi-host por stdin ([src/core/hub-session.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p4/src/core/hub-session.ts), [src/core/orchestrator.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p4/src/core/orchestrator.ts)):**
   - `mountExisting`, `mountRepos`, `createHub` y `applyFixes` aceptan `TokenForRepo` (`string | ((url: string) => string | null | undefined)`).
   - `mountRepos` valida con `validateRepoUrl`, pasa el token de cada repo (`repoAccessFor(url, runId).token`) a `runner-clone` por stdin y deja los repos sin credencial (p. ej. otra organización de Azure) en `inaccessible` como hueco reportado (`repo_inaccessible`), sin lanzar error.

3. **Validación de tickets y origen desde PR ([src/db/ticket-repo.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p4/src/db/ticket-repo.ts), [src/core/orchestrator.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p4/src/core/orchestrator.ts)):**
   - `normalizeLayout` acepta `hub_url` de Azure Repos y la guarda en forma canónica `https://dev.azure.com/<org>/<project>/_git/<repo>`.
   - Eliminada la negativa `source_azure_hub` en `createTicketFromSource`; `startRun`, `analyzeHub`, `unblockHub` y `approveHubFixes` soportan hubs de Azure.

4. **Entrega del hub por repo ([src/core/delivery.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p4/src/core/delivery.ts), [src/core/orchestrator.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p4/src/core/orchestrator.ts)):**
   - `assertHubPushTarget` valida con `validateRepoUrl`.
   - `runHubDelivery` resuelve credenciales y cliente por repo mediante `repoAccessFor(t.url, runId)` para `pushBundle` (token por stdin) y `access.openPullRequest`.

5. **Detección de hub de Azure en el alta ([src/server/app.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p4/src/server/app.ts)):**
   - `GET /api/v1/repos/devcontainer` admite el parámetro `url` (Azure Repos mediante `AzureDevOpsClient.isHub` y GitHub) manteniendo `owner`/`repo` sin cambios.

6. **Documentación y pruebas:**
   - Entrada añadida en [CHANGELOG.md](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p4/CHANGELOG.md) bajo `## Sin publicar`.
   - Nuevas pruebas unitarias en [tests/unit/hub-azure.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p4/tests/unit/hub-azure.test.ts) y actualizada [tests/unit/pr-source.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p4/tests/unit/pr-source.test.ts).
   - Nueva prueba de integración con remotos locales y sandbox `hc` en [tests/integration/hub-azure-mount.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p4/tests/integration/hub-azure-mount.test.ts).

### Verificación

- `npm run typecheck`: limpio (código de salida `0`).
- `npm test`: **456/456** pruebas unitarias en verde (110 suites, 0 fallos, 0 omitidas).
- `node --test tests/integration/hub-azure-mount.test.ts`: **1/1** en verde (montaje de hub Azure formato `ismHUB` con `url = "../navis-graph-retrieval-api-python"` sobre remotos locales y contenedor `bond-app-runner:p5`).

### Commit

- Rama: `plan/ticket-pr-p4`
- Commit: `8e53548` — `feat(hub): support Azure DevOps hubs and relative hub.toml URLs` (con trailers `Agent: agy` y `Decision: 2026-11-25-prs-de-hub-en-github-y-azure-devops-llevando-el-modo-hub-a-azure`).

**Siguiente paso recomendado:** revisar el diff de `plan/ticket-pr-p4` y continuar con **P5** (PR de un hub: ramas de sus repos y PRs asociadas) o preparar la integración en `main`.
