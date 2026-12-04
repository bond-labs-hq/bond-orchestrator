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
 * Bond's home (`~/.config/bond-app` on Linux, macOS and Windows), where it keeps its settings,
 * layouts and mods. Overridden by `HERDR_APP_HOME` (Bond keeps upstream's variable name).
 */
export function defaultAppHome(ctx: PathEnv = {}): string {
  const { homeDir, env } = resolveCtx(ctx);
  if (env.HERDR_APP_HOME) {
    return env.HERDR_APP_HOME;
  }
  return path.join(homeDir, '.config', 'bond-app');
}

/**
 * The herdr-app home versions up to 0.3.30 installed the layout, mods and themes into
 * (`~/.config/herdr-app`): `setup` and `uninstall` remove those copies from it.
 */
export function legacyHerdrAppHome(ctx: PathEnv = {}): string {
  const { homeDir } = resolveCtx(ctx);
  return path.join(homeDir, '.config', 'herdr-app');
}

/**
 * Directory where user-installed binaries (`bond-app` link, `herdr-core`, `hc`) are placed.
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
 * Where Bond is installed, as its own installers do (bond-app's distribution/install.*):
 * - Linux: `$XDG_DATA_HOME/bond-app` (absolute), else `~/.local/share/bond-app`
 * - macOS: `~/Applications/Bond.app`
 * - Windows: `%LOCALAPPDATA%\Programs\bond-app`
 */
export function defaultAppInstallDir(ctx: PathEnv = {}): string {
  const { platform, homeDir, env } = resolveCtx(ctx);
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');
    return path.join(localAppData, 'Programs', 'bond-app');
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Applications', 'Bond.app');
  }
  const xdg = env.XDG_DATA_HOME;
  return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(homeDir, '.local', 'share'), 'bond-app');
}

/** Bond's executable inside its install dir (`bond-app`, `bond-app.exe`, `Bond.app/Contents/MacOS/Bond`). */
export function appExecutableIn(installDir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return path.join(installDir, 'bond-app.exe');
  if (platform === 'darwin') return path.join(installDir, 'Contents', 'MacOS', 'Bond');
  return path.join(installDir, 'bond-app');
}

/**
 * Base data directory of the «bond» desktop launcher older versions could install (removed by
 * `setup` and `uninstall`).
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
