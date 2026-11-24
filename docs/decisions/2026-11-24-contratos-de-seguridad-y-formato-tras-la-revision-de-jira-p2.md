---
id: "2026-11-24-contratos-de-seguridad-y-formato-tras-la-revision-de-jira-p2"
title: "Contratos de seguridad y formato tras la revisión de Jira P2"
status: "accepted"
date: "2026-11-24"
decided_by: "agent:pi"
accepted_by: "«corrige en esta rama (team/jira, este worktree) los 8 hallazgos de tu revisión… bloquea con issue_inaccessible: jira_site_mismatch… redirect: 'manual'… id del ticket de Jira con el sitio: jira-<sitio>-<key>… conserva el token… tope razonable (p. ej. 200 issues)»"
accepted_via: "user"
supersedes: ""
superseded_by: ""
links:
  - "plan: /home/jose/gitrepos/bond-hub/docs/plans/2026-11-24-bond-app-azure-jira.md#p2"
  - "run: bond-app team/jira @ 02be05b"
  - "branch: team/jira"
  - "head: 02be05b"
---


## Decision

Revisión P2: (1) el API token de Jira nunca viaja a un sitio distinto del configurado: startRun bloquea con «issue_inaccessible: jira_site_mismatch» si el sitio de la URL del issue difiere del guardado (normalizado) y JiraClient.call rechaza hosts que no sean https://<sitio>.atlassian.net; (2) el cliente usa redirect: 'manual' y trata 3xx como error; (3) el id del ticket de Jira incluye el tenant: jira-<sitio>-<key>; (4) PUT /api/v1/settings/jira con token vacío conserva el guardado; (5) la búsqueda JQL paginada se topa en 200 issues y las claves KEY-123 buscan por key además de texto.

## Consequences

Tickets antiguos enlazados a un issue de otro sitio quedan blocked hasta reconfigurar o desenlazar; cambian los ids derivados jira-* (documentado en README/CHANGELOG). follow-up: nada pendiente en P2 más allá de la prueba real con un issue del sitio del usuario.
