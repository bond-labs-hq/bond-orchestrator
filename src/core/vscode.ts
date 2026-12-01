import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Build the VS Code Dev Containers `attached-container` folder URI for a running container. */
export function attachedContainerUri(containerName: string, folder: string): string {
  const hex = Buffer.from(containerName, 'utf8').toString('hex');
  const cleanFolder = folder.startsWith('/') ? folder : `/${folder}`;
  return `vscode-remote://attached-container+${hex}${cleanFolder}`;
}

/** Platform-specific directory where VS Code Dev Containers stores per-container configs. */
export function vscodeNameConfigDir(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir()
): string {
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Code', 'User', 'globalStorage', 'ms-vscode-remote.remote-containers', 'nameConfigs');
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'Code', 'User', 'globalStorage', 'ms-vscode-remote.remote-containers', 'nameConfigs');
  }
  const cfgHome = env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(cfgHome, 'Code', 'User', 'globalStorage', 'ms-vscode-remote.remote-containers', 'nameConfigs');
}

/**
 * Ensure VS Code Dev Containers attaches as `runner` (matching the agents) instead of `root`,
 * so files edited in VS Code keep `runner` ownership. Preserves any existing `remoteUser`.
 */
export function ensureAttachedContainerRunnerConfig(
  containerName: string,
  dir: string = vscodeNameConfigDir()
): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(containerName)) {
    throw new Error(`Invalid container name '${containerName}'`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${containerName}.json`);
  let doc: Record<string, unknown> = {};
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        doc = parsed as Record<string, unknown>;
      }
    } catch {
      doc = {};
    }
  }
  if (!doc.remoteUser) {
    doc.remoteUser = 'runner';
    fs.writeFileSync(filePath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  }
  return filePath;
}
