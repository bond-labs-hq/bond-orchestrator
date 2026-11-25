import os from 'node:os';
import path from 'node:path';

export interface PathEnv {
  platform?: NodeJS.Platform;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

function resolveCtx(ctx: PathEnv = {}): { platform: NodeJS.Platform; homeDir: string; env: NodeJS.ProcessEnv } {
  return {
    platform: ctx.platform ?? process.platform,
    homeDir: ctx.homeDir ?? os.homedir(),
    env: ctx.env ?? process.env,
  };
}

/**
 * Default bond-app data directory (`~/.bond-app` on Linux/macOS, `%USERPROFILE%\.bond-app` on Windows).
 * Overridden by `BOND_APP_DATA_DIR`.
 */
export function defaultDataDir(ctx: PathEnv = {}): string {
  const { homeDir, env } = resolveCtx(ctx);
  if (env.BOND_APP_DATA_DIR) {
    return env.BOND_APP_DATA_DIR;
  }
  return path.join(homeDir, '.bond-app');
}

/**
 * Default herdr-app configuration directory.
 *
 * - Linux / macOS: `~/.config/herdr-app`
 * - Windows: `%APPDATA%\herdr-app` (unconfirmed from the Windows binary; `herdr-app` on Linux reports
 *   `~/.config/herdr-app (HERDR_APP_HOME picks another)`). If your Windows installation uses
 *   `%USERPROFILE%\.config\herdr-app`, set `HERDR_APP_HOME` or pass `--home`.
 */
export function defaultHerdrAppHome(ctx: PathEnv = {}): string {
  const { platform, homeDir, env } = resolveCtx(ctx);
  if (env.HERDR_APP_HOME) {
    return env.HERDR_APP_HOME;
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    return path.join(appData, 'herdr-app');
  }
  return path.join(homeDir, '.config', 'herdr-app');
}

/**
 * Directory where user-installed binaries (`herdr-app`, `herdr-core`, `hc`) are placed.
 * - Linux / macOS: `~/.local/bin`
 * - Windows: `%LOCALAPPDATA%\Programs\bond`
 */
export function defaultLocalBinDir(ctx: PathEnv = {}): string {
  const { platform, homeDir, env } = resolveCtx(ctx);
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    return path.join(localAppData, 'Programs', 'bond');
  }
  return path.join(homeDir, '.local', 'bin');
}

/**
 * Directory where the extracted `herdr-app` bundle is stored.
 * - Linux / macOS: `~/.local/share/herdr-app`
 * - Windows: `%LOCALAPPDATA%\Programs\bond\herdr-app`
 */
export function defaultHerdrAppInstallDir(ctx: PathEnv = {}): string {
  const { platform, homeDir, env } = resolveCtx(ctx);
  if (platform === 'win32') {
    return path.join(defaultLocalBinDir({ platform, homeDir, env }), 'herdr-app');
  }
  return path.join(homeDir, '.local', 'share', 'herdr-app');
}

/**
 * Base data directory used for the optional «bond» desktop launcher.
 * - Linux / macOS: `$XDG_DATA_HOME` if absolute, else `~/.local/share`
 * - Windows: `%APPDATA%` (parent of `Microsoft\Windows\Start Menu\Programs\bond.lnk`)
 */
export function defaultLauncherDataHome(ctx: PathEnv = {}): string {
  const { platform, homeDir, env } = resolveCtx(ctx);
  if (platform === 'win32') {
    return env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
  }
  const xdg = env.XDG_DATA_HOME;
  if (xdg && path.isAbsolute(xdg)) {
    return xdg;
  }
  return path.join(homeDir, '.local', 'share');
}

/**
 * Windows Start Menu Programs directory (`%APPDATA%\Microsoft\Windows\Start Menu\Programs`).
 */
export function windowsStartMenuProgramsDir(ctx: PathEnv = {}): string {
  const base = defaultLauncherDataHome({ ...ctx, platform: 'win32' });
  return path.join(base, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
}

/**
 * Windows Start Menu shortcut path (`%APPDATA%\Microsoft\Windows\Start Menu\Programs\bond.lnk`).
 */
export function windowsStartMenuShortcutPath(ctx: PathEnv = {}): string {
  return path.join(windowsStartMenuProgramsDir(ctx), 'bond.lnk');
}
