---
agent: "kevin"
kind: "agy"
branch: "team/jira"
base: "main@c617e3a"
orchestrator: "claude/dev-claude-2"
started_at: "2026-11-24T11:58:50Z"
finished_at: ""
status: "sent"
commits: []
decisions: []
---

## Request

**2026-11-24T11:58:50Z**

Implementa la fase P2 del plan /home/jose/gitrepos/bond-hub/docs/plans/2026-11-24-bond-app-azure-jira.md («Jira Cloud como historia y API token para los agentes») en ESTE worktree (rama team/jira, base main c617e3a). Lee antes AGENTS.md, el plan y la decisión /home/jose/gitrepos/bond-hub/docs/decisions/2026-11-24-azure-repos-y-jira-cloud-con-pat-y-api-token-inyectables-en-los-agentes.md. No edites el plan ni nada de bond-hub.

Qué hacer (Jira Cloud, autenticación email + API token, nada de OAuth):
1. Credencial: tabla nueva jira_credential (id=1, site, email, token, agents_enabled, account_name, updated_at) con migración en src/db/database.ts; métodos en src/db/settings-repo.ts (set/get/summary/delete, el summary NUNCA devuelve el token). API GET/PUT/DELETE /api/v1/settings/jira en src/server/app.ts: PUT valida el sitio (https://<algo>.atlassian.net), comprueba la credencial con GET {site}/rest/api/3/myself (basic auth email:token) y guarda displayName; 400/409 claros si falla.
2. Cliente src/runner/jira-client.ts (fetch inyectable para tests): myself, issues asignados abiertos (POST /rest/api/3/search/jql con jql «assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC»), búsqueda por texto y proyecto, getIssue(key) → {key, summary, description como texto plano, url https://<site>/browse/KEY}. Conversor ADF (Atlassian Document Format) → texto plano con párrafos, listas, encabezados y bloques de código.
3. Tickets: issue_url acepta también https://<site>.atlassian.net/browse/KEY-123 (src/types.ts junto a validateGitHubIssueUrl/parseGitHubIssueUrl, y src/db/ticket-repo.ts ~61-62 issueTicketId → id tipo jira-key-123) sin romper GitHub. En src/core/orchestrator.ts (~2840-2870, donde hoy se lee la issue de GitHub al arrancar si story es null) añade el caso Jira con el mismo bloqueo invalid_issue_url / issue_inaccessible.
4. Agentes: en Orchestrator.agentEnvSources() (src/core/orchestrator.ts) devuelve {name: 'jira', vars: {JIRA_URL, JIRA_USERNAME, JIRA_API_TOKEN}} cuando hay credencial y agents_enabled. La base (prepareAgentEnv, agentEnvFile, viaCommandFor) ya existe: no la cambies.
5. Rutas para el alta: /api/v1/issues/assigned?provider=jira (hoy rechaza todo lo que no sea github) y /api/v1/issues/jira/search?q=&project=.
6. UI: en app/mods/bond-settings/main.js añade la sección «Jira» al diálogo de Ajustes (SECTIONS, entre GitHub e Imagen): sitio, email, API token (campo que nunca enseña el guardado), interruptor «Disponible para los agentes» activado por defecto con aviso del riesgo, estado «Conectado como <nombre> en <sitio>», Guardar y Quitar; marca ⚠ solo si hay credencial inválida (Jira es opcional). En app/mods/bond-board/main.js el hueco «Jira (después)» (~línea 1492, issueProvider) pasa a funcionar: lista los issues asignados de Jira y la búsqueda, y al elegir uno rellena la URL, el título y la historia (resumen + descripción). Ajusta app/mods/bond-board/model.js (listAssignedIssues, validación de URL de issue ~532-537) para aceptar Jira.
7. Docs: sección en README.md y entrada en CHANGELOG.md («## Sin publicar» → «### Novedades»).

NO toques: nada de Azure DevOps, la entrega/push/PR de GitHub (src/core/delivery.ts, src/runner/github-client.ts), runner/, Docker, ni la base de credenciales para agentes. Nunca imprimas ni registres tokens; los tests usan fetch falso, sin llamadas reales a Jira.

Tests: unitarios para el cliente (fetch falso), el conversor ADF, la API (el token nunca sale en ninguna respuesta), la URL y el id del ticket, la lectura de la historia al arrancar y agentEnvSources; de UI en tests/ui/mods.test.ts siguiendo el patrón existente (herdr-app check --print-spec) para la sección Jira de Ajustes y la opción Jira del alta.

Verificación: npm run typecheck && npm test && npm run test:ui, todo en verde. Al terminar, haz UN commit en tu rama (team/jira) con mensaje en inglés estilo conventional commit, con estas líneas al final:
Agent: agy
Decision: 2026-11-24-azure-repos-y-jira-cloud-con-pat-y-api-token-inyectables-en-los-agentes
SIN push. Termina con un informe corto: qué hiciste, ficheros, resultado de las pruebas y lo que no hayas podido hacer.

[memoria de decisiones] Si registras decisiones con bond, commitea los ficheros de docs/decisions/ en esta rama junto con tu trabajo: viajan con la rama y se revisan con el código. No escribas en el plan ni en docs/decisions/runs/.

## Report
