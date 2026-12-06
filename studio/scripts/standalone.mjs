// Electrobun postBuild hook: retain the complete production app before the release installer wrapper, add licensing
// information and, on macOS, sign the finished bundle. Nothing changes the app after this script.
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const licenses = ['LICENSE', 'THIRD_PARTY_NOTICES.md'];
const copyLicenses = (folder) => { for (const file of licenses) copyFileSync(new URL(`../../${file}`, import.meta.url), join(folder, file)); };

// Ad-hoc signature without a certificate: nested code first, then the bundle, which seals its resources and binds
// Info.plist. Re-sign Bun too: a preserved upstream signature can fail on the recipient macOS.
// Keep its existing runtime flags and JIT entitlements; do not add privileges.
// This is not Developer ID signing and not notarization.
function signMacApp(app) {
  const sign = (path) => execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none', path], { stdio: 'inherit' });
  const macos = join(app, 'Contents/MacOS');
  for (const file of readdirSync(macos).sort()) {
    if (file === 'launcher') continue;
    if (file === 'bun') execFileSync('codesign', ['--force', '--sign', '-', '--timestamp=none',
      '--preserve-metadata=entitlements,flags', join(macos, file)], { stdio: 'inherit' });
    else sign(join(macos, file));
  }
  sign(app);
  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', app], { stdio: 'inherit' });
}

const os = process.env.ELECTROBUN_OS;
if (process.env.ELECTROBUN_BUILD_ENV !== 'dev' && os === 'macos') {
  const build = process.env.ELECTROBUN_BUILD_DIR;
  if (!build) throw new Error('Missing Electrobun build directory');
  const apps = readdirSync(build).filter(name => name.endsWith('.app'));
  if (apps.length !== 1) throw new Error(`Expected one complete app in ${build}`);
  const source = join(build, apps[0]);
  if (!existsSync(join(source, 'Contents/Resources/app/bun/index.js'))) throw new Error('Missing production Host');
  const destination = resolve('build/standalone');
  mkdirSync(destination, { recursive: true });
  const app = join(destination, 'VoxSpindle Studio.app');
  rmSync(app, { recursive: true, force: true });
  cpSync(source, app, { recursive: true, dereference: false });
  // This payload is launched directly; installer-only helpers are not distributed.
  rmSync(join(app, 'Contents/Resources/uninstall'), { force: true });
  copyLicenses(join(app, 'Contents/Resources'));
  signMacApp(app);
  console.log(`Standalone production app retained and ad-hoc signed: ${app}`);
}

// Windows: the complete app folder (bin\ and Resources\) exists only before Electrobun replaces it with its
// self-extracting installer, so it is copied here. The result is a portable folder; nothing is installed.
if (process.env.ELECTROBUN_BUILD_ENV !== 'dev' && os === 'win') {
  const build = process.env.ELECTROBUN_BUILD_DIR;
  if (!build) throw new Error('Missing Electrobun build directory');
  const apps = readdirSync(build, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(build, entry.name, 'Resources/app/bun/index.js')));
  if (apps.length !== 1) {
    const listing = readdirSync(build, { recursive: true }).map(String).join('\n');
    mkdirSync(resolve('build'), { recursive: true });
    writeFileSync(resolve('build/postbuild-layout.txt'), listing);
    throw new Error(`Expected one complete app folder in ${build}`);
  }
  const destination = resolve('build/standalone');
  mkdirSync(destination, { recursive: true });
  const app = join(destination, 'VoxSpindle Studio');
  rmSync(app, { recursive: true, force: true });
  cpSync(join(build, apps[0].name), app, { recursive: true, dereference: false });
  // This folder is run directly; the installer's uninstaller is not distributed.
  rmSync(join(app, 'Resources/uninstall'), { force: true });
  copyLicenses(join(app, 'Resources'));
  console.log(`Standalone production app folder retained: ${app}`);
}
