---
name: "2026-12-15-ejecucion-supervisor"
description: "Supervisor: agente persistente con control de la factoría Bond — supervisa tickets, ayuda si se cuelgan, informes de status; ambición: hacer todo lo que se hace desde la UI. Borrador para refinar."
created_at: "2026-12-15T00:00:00Z"
last_implementation_at: null
has_completed_all_phases: false
---

# Supervisor: agente de control de la factoría

## Source and revision

- Plan identifier: `2026-12-15-ejecucion-supervisor`
- Source: petición del usuario (2026-12-15), refinada en conversación: el supervisor es un **agente** (siempre el mismo; tipo configurable desde Ajustes: claude, pi, codex, agy o copilot) con **control de toda la factoría**; **no se crea un ticket para él**; un **botón nuevo junto a «Agentes»** da acceso al supervisor. Funcionalidades del primer acercamiento: supervisar los tickets, ayudar si alguno se cuelga, y entregar un informe-resumen del status de todo lo que se está trabajando (posible resumen por proyecto). Ambición: **hacer cualquier cosa que se hace desde la interfaz de Bond** (crear un ticket, etc.). Caso de uso original: dejar Bond desatendido unas horas (dormir) y que los tickets en marcha sigan orquestándose. Solo tickets «supervisables», activables al darlos de alta con **check marcado por defecto**.
- Reviewed revision: `6602a6c` (`main`, v0.7.4 publicado)
- Design baseline: [AGENTS.md](../../AGENTS.md), [orchestrator.ts](../../src/core/orchestrator.ts) (`reconcile`, `checkAgentWaiting`, `checkStuckAgents`, `nudgeRun`, `relaunchTarget`), [watchdog.ts](../../src/core/watchdog.ts), [loop.ts](../../src/core/loop.ts), [stuck.ts](../../src/core/stuck.ts), [hc-client.ts](../../src/runner/hc-client.ts); mods de bond-app (`bond-agents`, `bond-board`)
- Approval: **pendiente** — borrador para refinar el caso de uso antes de implementar.
- Refinamientos (conversación 2026-12-15): autonomía **configurable**; en interactivo, modo **YOLO** (autorizado explícitamente) ve y actúa sobre todo, sin YOLO solo informa y la persona autoriza cada acción; las operaciones **destructivas siempre se confirman**; la superficie de control empieza con **skill+API (curl)**.

## Goal

Un **agente supervisor** persistente en Bond: entidad propia (no un ticket/run), con botón en la UI junto a «Agentes», que supervisa la factoría, ayuda cuando un ticket se cuelga, entrega informes-resumen del status del trabajo y —ambición— capaz de hacer cualquier cosa que se hace desde la interfaz de Bond.

## Caso de uso (propuesta, a refinar)

1. José elige en Ajustes el agente del supervisor (p. ej. pi).
2. El botón nuevo de Bond junto a «Agentes» abre la sesión del supervisor (su espacio/terminal propio, como un agente, pero sin ticket).
3. «¿Cómo vamos?» → el supervisor lee el estado de la factoría (runs, tickets, equipos) y entrega un informe-resumen, posiblemente por proyecto (repo/hub).
4. Un ticket se cuelga (agente parado, terminal cerrado) → José se lo pide al supervisor → este nutre/relanza con handoff y explica qué hizo.
5. De noche (desatendido): si el modo vigilia está activado, el supervisor revisa periódicamente los runs **supervisables**, ayuda mecánicamente (relanzar terminales cerrados, reanudar tras reinicio) y deja un digest para la mañana.
6. Ambición: «crea un ticket para X» → el supervisor lo hace por API, igual que la UI.

## Qué es y qué no es

- **Es**: una sesión de agente persistente gestionada por Bond (identidad reanudable, «siempre el mismo»), con acceso a la API del orquestador (token) y a hc = superficie de control de la factoría; entrada propia en la UI; tipo de agente desde Ajustes.
- **No es**: un ticket/run (no sale en la lista de runs, no consume su presupuesto); no sustituye a los mecanismos deterministas (watchdog/reconcile/stuck/loop siguen como red de seguridad — el supervisor consume sus hallazgos); en v1 no tiene autonomía destructiva irrestricta de noche (guardas, abajo).

## Arquitectura

### Entidad supervisor
- Sesión de agente persistente en el host (máquina del orquestador), del tipo configurado en Ajustes (pi/claude/codex/agy/copilot) + modelo.
- Sesión propia e identidad persistente: las sesiones de los agentes viven en disco y se reanudan al reiniciar («siempre el mismo»).
- Un skill/AGENTS.md de supervisor que define su rol y las operaciones disponibles.
- Token del orquestador (`~/.bond-app/token`) + hc: superficie de control completa.

### UI (bond-app)
- Botón nuevo junto a «Agentes» → abre/ancla la sesión del supervisor (su espacio/terminal, reutilizando la infraestructura de hc, como los terminales de agente).
- Vista del supervisor: su sesión (chat/terminal) y, si procede, panel de status de la factoría y digest.
- Como mod (siguiendo «el core de la app es pequeño; el resto son mods»).

### Superficie de control («cualquier cosa que hace la UI»)
- La UI actúa vía la **API REST del orquestador** (+ hc para terminales). El supervisor, con token + hc, alcanza la misma superficie: crear/editar tickets, listar runs y su status, team-status, terminals, closed-agents, nudge, relaunch, cancel, pr/deliver, ajustes…
- Ergonomía (abierta): (a) un skill que documenta la API para el agente (curl), (b) un CLI pequeño (`bond supervisor …`), o (c) un **servidor MCP** que expone las operaciones como herramientas (los 5 agentes hablan herramientas de forma nativa). Propuesta: empezar por (a) y evolucionar a (c) si la ergonomía lo pide.
- Auditoría: registro de las acciones del supervisor (eventos `supervisor.*` + log de API).

### Ajustes
- Agente del supervisor (pi/claude/codex/agy/copilot) + modelo; el por defecto se configura al arranque de bond y se cambia en Ajustes.
- **Modo YOLO** (on/off, activación explícita): con él, en interactivo el supervisor ve y actúa sobre todo sin pedir aprobación por acción (todo auditado). Sin él, modo estándar: solo informa y cada acción requiere tu autorización.
- **Autonomía** (configurable): vigilia nocturna on/off + intervalo + topes. La acción autónoma se acota a los tickets **supervisables**.
- On/off global del supervisor.

### Flag `supervisable` (reposicionado)
- `Ticket.supervisable?: boolean`, default **true**; check en el form de alta (bond-board), marcado por defecto.
- Rol: acota la **acción autónoma** (la vigilia nocturna solo toca mecánicamente los tickets supervisables; el resto, informar/señalar). En **interactivo** manda el permiso: con YOLO actúa sobre todo; sin YOLO, informa y autorizas cada acción.

### Funcionalidades del primer acercamiento
1. **Supervisión**: lee el estado de la factoría (runs, tickets, equipos, hallazgos de stuck) e informa/señala.
2. **Ayuda cuando algo se cuelga**: nudge acotado, relanzar terminal cerrado con handoff, reanudar tras reinicio — reutiliza primitivas existentes (`relaunchTarget`, `nudgeRun`, `getClosedAgents`, `stuck.ts`).
3. **Informe-resumen**: status de todo lo que se está trabajando, agrupado por proyecto (repo/hub); en el chat del supervisor.

## Autorización (modo interactivo)

- **Modo estándar (por defecto)**: el supervisor **informa**; cada acción que quiere hacer queda como **propuesta pendiente** que apruebas o rechizas en la UI (cola de autorizaciones). Nada se ejecuta sin tu visto bueno.
- **Modo YOLO** (lo autorizas explícitamente en Ajustes): ve y **actúa sobre todo** sin pedir aprobación por acción; todo queda auditado (eventos `supervisor.*`).
- **Destructivas — siempre confirmar**: cancelar/terminar runs, borrar (ticket/run/rama), mergear/entregar PRs, cambiar presupuesto/timeout, parar un loop… **siempre** piden confirmación explícita, **aunque YOLO esté activo**. En modo autónomo (no hay nadie que confirme) **no se hacen**: se señalan para la mañana.

## Guardas (modo autónomo)

- Topes por run y por noche (relanzamientos, nudges) + backoff si una acción falla repetido.
- Nunca: cancelar/terminar (salvo aprobación explícita), mergear/entregar PRs, cambiar scope, gastar más del presupuesto, reiniciar timeouts/budgets.
- Operaciones destructivas: **siempre confirmar** (decidido); en modo autónomo no se ejecutan, se señalan para la mañana.
- Auditoría de toda acción; kill switch global (Ajustes).

## Fases

- **P0 — entidad + botón + superficie de control (supervisión de solo lectura)**: Ajustes (agente), sesión persistente (terminal/espacio hc), botón junto a Agentes en la UI, skill con la documentación de la API, informe de status interactivo. Aún no actúa.
- **P1 — ayuda interactiva + autorizaciones**: nudge/relanzar/reanudar a petición; cola de propuestas/autorizaciones (modo estándar) y modo YOLO; destructivas siempre con confirmación; auditoría y topes. Flag `supervisable` end-to-end (form de alta).
- **P2 — vigilia nocturna (autónoma)**: despertares periódicos con brief acotado sobre runs supervisables, acciones mecánicas con topes/backoff, digest de la mañana.
- **P3 — paridad total con la UI + pulido**: MCP/CLI si la ergonomía lo pide, informes como artefacto, modo de confirmación para destructivas, panel del supervisor.

## Preguntas abiertas (para refinar)

Resueltas en la conversación del 2026-12-15:
- ~~Autonomía~~ → **configurable** (Ajustes): interactivo siempre disponible; vigilia nocturna on/off + intervalo + topes.
- ~~Acceso interactivo~~ → **YOLO** (autorizado explícitamente): ve y actúa sobre todo; sin YOLO: informa y autorizas cada acción.
- ~~Superficie de control~~ → **skill + API (curl)** para empezar; MCP/CLI después si la ergonomía lo pide.
- ~~Destructivas~~ → **siempre confirmar** (aunque YOLO); en autónomo no se ejecutan, se señalan.

Resueltas también en la conversación del 2026-12-15:
- ~~Informes~~ → **en el chat del supervisor** (sin fichero aparte); «por proyecto» = agrupado por repo/hub.
- ~~Persistencia~~ → **identidad persistente** (el skill/AGENTS.md define el rol); sesión reanudada entre arranques.
- ~~Relación con el loop~~ → **complementario**: el loop orquesta dentro de un run (gru); el supervisor vela por todos desde fuera.
- ~~Agente por defecto~~ → **configurable al arranque de bond y en Ajustes**.
- ~~Lista de «destructivo»~~ → cancelar/terminar run, borrar (ticket/run/rama), merge/entregar PR, cambiar presupuesto/timeout, parar un loop.
- ~~UX de autorizaciones~~ → cola de propuestas en el panel del supervisor + aviso cuando haya alguna pendiente.

## Scope and exclusions

- **Incluye**: agente supervisor persistente (configurable en Ajustes), botón de UI junto a Agentes, superficie de control (API+hc+skill), supervisión/ayuda/informes interactivos, vigilia nocturna (P2, con guardas), flag `supervisable`, auditoría.
- **Excluye (v1)**: supervisor como ticket/run; sustituir los mecanismos deterministas; supervisar runs en otras máquinas; cambios en el loop; autonomía destructiva irrestricta sin auditoría/confirmación.
