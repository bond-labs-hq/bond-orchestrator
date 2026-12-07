/**
 * Bond's launcher entry and icon on Linux, as Bond's own `install.sh` writes them: without a
 * `bond-app.desktop` whose `StartupWMClass` matches the window's app id (`bond-app`), Plasma and
 * GNOME show a generic icon for the window and Bond has no entry in the app menu.
 */
import fs from 'node:fs';
import path from 'node:path';

import type { CommandOutput } from './doctor.ts';

export interface LinuxLauncherPaths {
  desktop: string;
  icon: string;
}

export function linuxLauncherPaths(xdgDataHome: string): LinuxLauncherPaths {
  return {
    desktop: path.join(xdgDataHome, 'applications', 'bond-app.desktop'),
    icon: path.join(xdgDataHome, 'icons', 'hicolor', 'scalable', 'apps', 'bond-app.svg'),
  };
}

/** The same entry `install.sh` writes. */
export function linuxDesktopEntry(bondAppBin: string): string {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Bond',
    'Comment=Terminals and coding agents that keep running',
    `Exec=${bondAppBin}`,
    'Icon=bond-app',
    'Terminal=false',
    'Categories=Development;',
    'StartupWMClass=bond-app',
    '',
  ].join('\n');
}

export type LinuxLauncherResult =
  | { status: 'written'; paths: LinuxLauncherPaths }
  | { status: 'present'; paths: LinuxLauncherPaths }
  | { status: 'no-icon'; iconSource: string };

/**
 * Write the entry and copy the icon from Bond's install folder (`bond-app.svg` in its archive).
 * With `force` false (Bond was already installed) they're only written when one is missing,
 * so an entry the user edited stays; a fresh install of Bond rewrites both, as `install.sh` does.
 */
export async function installLinuxLauncher(params: {
  xdgDataHome: string;
  appInstallDir: string;
  bondAppBin: string;
  force: boolean;
  runCommand: (cmd: string, args: string[], timeoutMs?: number) => Promise<CommandOutput>;
}): Promise<LinuxLauncherResult> {
  const { xdgDataHome, appInstallDir, bondAppBin, force, runCommand } = params;
  const paths = linuxLauncherPaths(xdgDataHome);
  if (!force && fs.existsSync(paths.desktop) && fs.existsSync(paths.icon)) {
    return { status: 'present', paths };
  }
  const iconSource = path.join(appInstallDir, 'bond-app.svg');
  if (!fs.existsSync(iconSource)) return { status: 'no-icon', iconSource };

  fs.mkdirSync(path.dirname(paths.desktop), { recursive: true });
  fs.mkdirSync(path.dirname(paths.icon), { recursive: true });
  fs.copyFileSync(iconSource, paths.icon);
  fs.writeFileSync(paths.desktop, linuxDesktopEntry(bondAppBin));

  // Best effort, as in install.sh: the menu and the icon theme pick the new files up.
  await runCommand('update-desktop-database', [path.dirname(paths.desktop)], 10_000);
  const hicolor = path.join(xdgDataHome, 'icons', 'hicolor');
  if (fs.existsSync(path.join(hicolor, 'icon-theme.cache'))) {
    await runCommand('gtk-update-icon-cache', ['-f', '-t', hicolor], 10_000);
  }
  // Plasma remembers a missing icon until it is told the theme changed.
  await runCommand(
    'dbus-send',
    ['--session', '--type=signal', '/KIconLoader', 'org.kde.KIconLoader.iconChanged', 'int32:0'],
    10_000,
  );
  return { status: 'written', paths };
}
