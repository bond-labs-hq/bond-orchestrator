/**
 * jmanuelcorral/bond#92 (and jmanuelcorral/bond-app#3, issues from before the org): with a
 * small context window, pi's default auto-compaction (start with 16384 tokens free) comes
 * too late. One big tool result jumps over the threshold, and then the summary request,
 * sent to the same model, no longer fits.
 * The agent is then left idle without telling anyone (NAV-4588: flash-halogen at 131K stalled
 * at ~126K).
 *
 * bond writes `compaction.modelOverrides` on the machine through `bond models`. In a run, pi's
 * models.json comes from Ajustes (the stored credential), not from bond's config.toml. So
 * bond-app derives the same overrides from that models.json and merges them into the
 * container's ~/.pi/agent/settings.json. The formula is bond's `piCompactionFor`; keep the two
 * in step.
 */

/** Up to this contextWindow, compaction is tuned. */
export const PI_COMPACTION_MAX_CONTEXT = 200_000;
const PI_DEFAULT_RESERVE = 16_384;

export interface PiCompaction {
  reserveTokens: number;
  keepRecentTokens: number;
}

/** The tuning for a contextWindow, or null when it is large or unknown. */
export function piCompactionFor(context: unknown): PiCompaction | null {
  if (typeof context !== 'number' || !Number.isFinite(context) || context <= 0 || context > PI_COMPACTION_MAX_CONTEXT) return null;
  // Compact with 25 % free (never later than pi's default), but never past half the window.
  const reserveTokens = Math.min(Math.max(PI_DEFAULT_RESERVE, Math.ceil(context * 0.25)), Math.floor(context / 2));
  const keepRecentTokens = Math.min(20_000, Math.floor(context * 0.12));
  return { reserveTokens, keepRecentTokens };
}

/** `provider/model` → tuning for every small-window model in a pi models.json; {} if unreadable. */
export function piCompactionOverrides(modelsJson: string): Record<string, PiCompaction> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(modelsJson);
  } catch {
    return {};
  }
  const providers = (parsed as { providers?: unknown })?.providers;
  if (!providers || typeof providers !== 'object') return {};
  const out: Record<string, PiCompaction> = {};
  for (const [providerId, provider] of Object.entries(providers as Record<string, unknown>)) {
    const models = (provider as { models?: unknown })?.models;
    if (!Array.isArray(models)) continue;
    for (const m of models) {
      const id = (m as { id?: unknown })?.id;
      const value = piCompactionFor((m as { contextWindow?: unknown })?.contextWindow);
      if (typeof id === 'string' && value) out[`${providerId}/${id}`] = value;
    }
  }
  return out;
}

/**
 * Runs in the container (serialized, plain JS): merges the overrides read on stdin into
 * ~/.pi/agent/settings.json and keeps every other key. An entry already there wins (it was set
 * by hand or baked in the image). Prints how many it added.
 */
function piCompactionMergeInContainer() {
  const fs = require('node:fs');
  const path = require('node:path');
  const overrides: Record<string, unknown> = JSON.parse(fs.readFileSync(0, 'utf8'));
  // `node -e <script> <file>`: argv[1] is the settings.json to merge into.
  const file = process.argv[1] || path.join(process.env.HOME || '/home/runner', '.pi', 'agent', 'settings.json');
  let settings: any = {};
  try {
    settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    settings = {};
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) settings = {};
  const compaction = settings.compaction && typeof settings.compaction === 'object' ? settings.compaction : {};
  const current = compaction.modelOverrides && typeof compaction.modelOverrides === 'object' ? compaction.modelOverrides : {};
  let added = 0;
  for (const key of Object.keys(overrides)) {
    if (!(key in current)) {
      current[key] = overrides[key];
      added++;
    }
  }
  if (!added) {
    process.stdout.write('added=0\n');
    return;
  }
  compaction.modelOverrides = current;
  settings.compaction = compaction;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
  process.stdout.write('added=' + added + '\n');
}

/** The command that merges the overrides (JSON on stdin) into `settingsPath`, as runner. */
export function piCompactionCommand(settingsPath: string): string[] {
  return ['sh', '-c', 'set -eu; umask 077; exec node -e "$1" "$2"', 'bond-pi-compaction', `(${piCompactionMergeInContainer.toString()})()`, settingsPath];
}
