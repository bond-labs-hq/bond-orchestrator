---
agent: "kevin"
kind: "agy"
branch: "plan/ticket-pr-p2"
base: "main@4aa9436"
orchestrator: "claude/dev-claude-2"
started_at: "2026-11-25T12:29:20Z"
finished_at: "2026-11-25T12:44:38Z"
status: "reported"
commits:
  - "bcf0a63 feat(orchestrator): run and deliver on existing PR branch via fast-forward"
decisions: []
---

## Request

**2026-11-25T12:29:20Z**

Usa el skill plan-execute para implementar SOLO la fase P2 del plan /home/jose/gitrepos/bond-hub/docs/plans/2026-11-25-bond-app-ticket-desde-pr.md (léelo entero, incluidas las decisiones D1 y D4 y el Contexto verificado). No edites el fichero del plan: informa del progreso en tu respuesta. Trabajas en este worktree de bond-app (rama plan/ticket-pr-p2, base main con P1 ya integrada en 4aa9436: src/core/pr-source.ts, tickets.source_pr_url, createTicketFromSource). Primero: npm ci --ignore-scripts. Objetivo P2: un ticket con source_pr_url arranca con checkout de la rama existente (git checkout -B <target_branch> origin/<target_branch>, sin fallar por 'Remote branch already exists' y sin partir de la base) en src/core/orchestrator.ts (startRun, ~líneas 3283-3325 originales); la entrega (PUSH_SCRIPT en src/core/delivery.ts) hace fetch de origin/<rama> y exige fast-forward, sin force; si la rama remota avanzó falla con mensaje claro sin perder el bundle; el prompt del agente dice que trabaja sobre la PR (url, título, descripción); la PR existente queda enlazada (openPullRequest ya devuelve la existente con created:false). Tickets de cero: comportamiento idéntico (prueba de regresión). Barreras de push intactas (nunca la base). Solo repo único: el modo hub es P5, no lo toques. No toques app/mods (eso es P3, otro agente). Pruebas unitarias y, si es viable sin red, de integración (npm run test:integration requiere Docker, hc en sesión propia vía tests/helpers/hc-sandbox.ts e imagen bond-app-runner; nunca contra el core, máquinas o ventana de herdr-app del usuario; no ejecutes agentes reales de pago). Verifica con npm run typecheck && npm test. Entrada en CHANGELOG.md bajo '## Sin publicar'. Al terminar haz commit en tu rama con mensaje en inglés (Conventional Commits) y trailers 'Agent: agy' y 'Decision: 2026-11-25-checkout-de-la-rama-remota-al-arrancar-y-entrega-solo-por-fast-forward', sin push. Responde con un resumen: ficheros, pruebas y resultados.

[memoria de decisiones] Si registras decisiones con bond, commitea los ficheros de docs/decisions/ en esta rama junto con tu trabajo: viajan con la rama y se revisan con el código. No escribas en el plan ni en docs/decisions/runs/.

## Report

Implementada la fase **P2** del plan `2026-11-25-bond-app-ticket-desde-pr` en la rama `plan/ticket-pr-p2` (sin editar el fichero del plan, sin tocar `app/mods` ni el modo hub, y sin hacer push).

### Cambios realizados

- **[src/core/orchestrator.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p2/src/core/orchestrator.ts)**:
  - En `internalStartRun` ([líneas 3482-3511](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p2/src/core/orchestrator.ts#L3482-L3511)): cuando `ticket.source_pr_url` está presente, omite la comprobación N4 de rechazo por rama remota existente y ejecuta `git checkout -B <target_branch> origin/<target_branch>` en lugar de partir de `origin/<base_branch>`. Los tickets sin `source_pr_url` conservan exactamente el flujo anterior.
  - En `initialPromptFor`, usado por `agentCommandFor` y `promptArgvFor` ([líneas 3674-3745](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p2/src/core/orchestrator.ts#L3674-L3745)): cuando `ticket.source_pr_url` está presente, antepone al prompt del agente el contexto de la PR (URL, título y rama) o rama existente, junto con la historia/descripción y el encargo (`prompt`). Para tickets de cero mantiene el formato previo.
  - En `pushBundle` y `shouldRetryPush` ([líneas 1687-1696](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p2/src/core/orchestrator.ts#L1687-L1696), [líneas 2398-2400](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p2/src/core/orchestrator.ts#L2398-L2400)): traduce `PUSH_EXIT.nonFastForward` a un error claro que conserva el bundle (`bundle preserved at ...`) y no reintenta el push, bloqueando el run con el motivo.
- **[src/core/delivery.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p2/src/core/delivery.ts)**:
  - Añadido `PUSH_EXIT.nonFastForward` (`9`) ([línea 147](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p2/src/core/delivery.ts#L147)).
  - En `PUSH_SCRIPT` ([líneas 188-200](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p2/src/core/delivery.ts#L188-L200)): comprueba con `git ls-remote --exit-code --heads` si `refs/heads/$branch` existe en el remoto; si existe, hace `fetch` a `refs/heads/_bond_remote` y exige `git merge-base --is-ancestor refs/heads/_bond_remote refs/heads/$branch` antes del `push` (sin `--force`). Si la rama remota avanzó, sale con `PUSH_EXIT.nonFastForward` sin borrar el bundle. `assertPushTarget` sigue impidiendo empujar a `base_branch`.
- **[tests/unit/pr-delivery.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p2/tests/unit/pr-delivery.test.ts)**:
  - 5 pruebas unitarias cubriendo: checkout de `origin/<target_branch>` con `source_pr_url`, regresión de tickets de cero (N4 y `origin/<base_branch>`), ejecución real de `PUSH_SCRIPT` contra un repo bare local (fast-forward OK vs avance remoto → `nonFastForward` sin borrar bundle), `deliverRun` bloqueado sin reintentos y enlace de PR existente (`run.pr_opened` con `created: false`), barrera `assertPushTarget`, y prompt del agente.
- **[tests/integration/git-branch-clone.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p2/tests/integration/git-branch-clone.test.ts)**:
  - Añadido caso de integración sin red (`checks out origin/<target_branch> (with PR commits) when source_pr_url is set (P2, D4)`).
- **[CHANGELOG.md](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p2/CHANGELOG.md)**:
  - Actualizada la sección `## Sin publicar` con la entrega de P2.

### Verificación

- `npm run typecheck`: **OK** (0 errores).
- `npm test`: **451/451 pasan** (109 suites, 0 fallos, incluidas las 5 nuevas pruebas en [tests/unit/pr-delivery.test.ts](file:///home/jose/.herdr/worktrees/bond-app-41153f8/plan-ticket-pr-p2/tests/unit/pr-delivery.test.ts)).
- Integración Docker (`node --test tests/integration/git-branch-clone.test.ts`): **bloqueada por el entorno Docker del host** (`all predefined address pools have been fully subnetted` al crear redes bridge porque ya hay 28 redes `bond-net-*` previas en el daemon). No se han eliminado redes ajenas.

### Commit

- `bcf0a63` en `plan/ticket-pr-p2`: `feat(orchestrator): run and deliver on existing PR branch via fast-forward` con trailers `Agent: agy` y `Decision: 2026-11-25-checkout-de-la-rama-remota-al-arrancar-y-entrega-solo-por-fast-forward` (sin push).

### Siguiente paso recomendado

Liberar las redes bridge huérfanas de Docker en el host cuando corresponda y re-ejecutar `node --test tests/integration/git-branch-clone.test.ts` para verificar el caso de integración en contenedor antes de integrar `plan/ticket-pr-p2`.
