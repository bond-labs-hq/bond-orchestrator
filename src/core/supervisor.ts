/**
 * Plan 2026-12-15-ejecucion-supervisor P0: la sesión persistente del supervisor.
 *
 * Es un agente del HOST (la máquina del orquestador, NO un contenedor de run): un terminal
 * hc con nombre estable ('supervisor') cuyo cwd es <dataDir>/supervisor, donde el
 * orquestador escribe su AGENTS.md (el skill de control, supervisor-skill.ts). La
 * identidad es reanudable: el mismo terminal por nombre, el mismo directorio de trabajo
 * (las sesiones del agente viven ahí en disco) y entre reinicios del orquestador la
 * sesión se reencuentra por nombre — «siempre el mismo».
 *
 * En P0 el supervisor solo supervisa: la API no ofrece aquí ninguna operación de acción.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { SettingsRepository } from '../db/settings-repo.ts';
import type { HcClient } from '../runner/hc-client.ts';
import { SUPPORTED_AGENTS, type SupportedAgent, type SupervisorSessionState, type SupervisorSettings } from '../types.ts';
import { SUPERVISOR_FIRST_MESSAGE, supervisorSkillMarkdown } from './supervisor-skill.ts';

/** El nombre estable del terminal hc del supervisor (hc acepta [a-z0-9_-]). */
export const SUPERVISOR_TERMINAL_NAME = 'supervisor';

/** Error de configuración del supervisor: la API lo responde 400 { error }. */
export class SupervisorConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SupervisorConfigError';
  }
}

export interface SupervisorManagerOptions {
  settingsRepo: SettingsRepository;
  hcClient: HcClient;
  /** Directorio de datos de bond-app (~/.bond-app): vive el token y el directorio del supervisor. */
  dataDir: string;
  /** URL local de la API (http://host:puerto), para el AGENTS.md del skill. */
  apiBase: string;
}

/**
 * El argv del agente del supervisor: interactivo (la persona lo ve y lo guía desde Bond),
 * sin los flags de «sin vigilancia» de un run. El modelo solo lo respeta pi (el patrón
 * de agentCommandFor: el resto de agentes no reciben --model en este repo).
 */
export function supervisorAgentArgv(agent: SupportedAgent, model: string | null): string[] {
  if (agent === 'pi') {
    return model ? ['pi', '--model', model] : ['pi'];
  }
  // agy y copilot esperan el primer mensaje tras `-i` (un `-i` pelado los hace salir).
  if (agent === 'agy' || agent === 'copilot') {
    return [agent, '-i', SUPERVISOR_FIRST_MESSAGE];
  }
  return [agent];
}

export class SupervisorManager {
  private settingsRepo: SettingsRepository;
  private hcClient: HcClient;
  private dataDir: string;
  private apiBase: string;
  /** Hay un start en vuelo (GET /session lo reporta como 'starting'). */
  private starting = false;

  constructor(opts: SupervisorManagerOptions) {
    this.settingsRepo = opts.settingsRepo;
    this.hcClient = opts.hcClient;
    this.dataDir = opts.dataDir;
    this.apiBase = opts.apiBase;
  }

  /** El directorio de trabajo del supervisor: su AGENTS.md y sus sesiones viven aquí. */
  get workDir(): string {
    return path.join(this.dataDir, 'supervisor');
  }

  /** Dónde vive el token de la API (0600, del mismo usuario). */
  get tokenPath(): string {
    return path.join(this.dataDir, 'token');
  }

  settings(): SupervisorSettings {
    return this.settingsRepo.getSupervisorSettings();
  }

  /**
   * Escribe el skill (AGENTS.md) en el directorio de trabajo, con la URL de la API actual.
   * El fichero lleva 0600 explícito (chmod tras escribir: writeFileSync solo aplica el
   * mode al crearlo, y si ya existía no lo habría endurecido).
   */
  private ensureWorkDir(): void {
    fs.mkdirSync(this.workDir, { recursive: true, mode: 0o700 });
    const agentsPath = path.join(this.workDir, 'AGENTS.md');
    fs.writeFileSync(agentsPath, supervisorSkillMarkdown(this.apiBase, this.tokenPath), { mode: 0o600 });
    fs.chmodSync(agentsPath, 0o600);
  }

  /** El terminal hc vivo llamado 'supervisor', si lo hay. */
  private async findLiveTerminal(): Promise<{ address: string } | null> {
    const terminals = await this.hcClient.listTerminals();
    const live = terminals.find((t) => t.name === SUPERVISOR_TERMINAL_NAME && t.state === 'live');
    return live ? { address: live.address } : null;
  }

  private storedStartedAt(): string | null {
    return this.settingsRepo.getSetting('supervisor_started_at') || null;
  }

  private storedError(): string | null {
    return this.settingsRepo.getSetting('supervisor_error') || null;
  }

  /**
   * El estado de la sesión, derivado de hc (terminal vivo por nombre) y de lo persistido
   * (startedAt, error). Un arranque en vuelo se reporta 'starting'.
   */
  async sessionState(): Promise<SupervisorSessionState> {
    if (this.starting) {
      return { status: 'starting', terminal: null, startedAt: this.storedStartedAt(), error: null };
    }
    try {
      const live = await this.findLiveTerminal();
      if (live) {
        return { status: 'running', terminal: live.address, startedAt: this.storedStartedAt(), error: null };
      }
    } catch (err) {
      return { status: 'error', terminal: null, startedAt: this.storedStartedAt(), error: (err as Error).message };
    }
    const storedError = this.storedError();
    // El startedAt persistido se conserva aunque el terminal ya no esté vivo (no se pierde
    // al mirar el estado con la sesión muerta).
    return { status: storedError ? 'error' : 'stopped', terminal: null, startedAt: this.storedStartedAt(), error: storedError };
  }

  /**
   * Arranca o reanuda la sesión (idempotente): si el terminal 'supervisor' ya está vivo,
   * se devuelve tal cual; si no, se crea uno nuevo en el host con el agente y el modelo
   * configurados. Un fallo de hc queda registrado como estado 'error' (no lanza).
   */
  async start(): Promise<SupervisorSessionState> {
    // Guarda de carrera: si hay un start en vuelo, devolver el estado 'starting' sin crear
    // otro terminal (la idempotencia del contrato no puede depender de la suerte del host).
    if (this.starting) {
      return { status: 'starting', terminal: null, startedAt: this.storedStartedAt(), error: null };
    }
    const settings = this.settings();
    if (!settings.enabled) {
      throw new SupervisorConfigError('El supervisor está desactivado: actívalo en Ajustes → Supervisor antes de arrancarlo');
    }
    if (!settings.agent) {
      throw new SupervisorConfigError(`El supervisor no tiene agente configurado: elige uno en Ajustes → Supervisor (${SUPPORTED_AGENTS.join(', ')})`);
    }
    this.starting = true;
    try {
      const live = await this.findLiveTerminal();
      if (live) {
        // Ya está: reanudar es no hacer nada (identidad reanudable, «siempre el mismo»).
        return { status: 'running', terminal: live.address, startedAt: this.storedStartedAt(), error: null };
      }
      this.ensureWorkDir();
      const argv = supervisorAgentArgv(settings.agent, settings.model);
      const address = await this.hcClient.startTerminal(null, argv, this.workDir, SUPERVISOR_TERMINAL_NAME);
      const now = new Date().toISOString();
      this.settingsRepo.setSetting('supervisor_started_at', now);
      this.settingsRepo.setSetting('supervisor_error', '');
      return { status: 'running', terminal: address, startedAt: now, error: null };
    } catch (err) {
      const message = (err as Error).message || 'Fallo al arrancar la sesión del supervisor';
      this.settingsRepo.setSetting('supervisor_error', message);
      // startedAt null a propósito: el persistido (si hay) es de una corrida anterior
      // muerta; reportarlo aquí sería un dato viejo en la respuesta de un arranque fallido.
      return { status: 'error', terminal: null, startedAt: null, error: message };
    } finally {
      this.starting = false;
    }
  }
}