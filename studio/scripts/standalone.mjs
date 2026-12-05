// Retain Electrobun's complete production app before the release installer wrapper.
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
if (process.env.ELECTROBUN_BUILD_ENV !== 'dev' && process.env.ELECTROBUN_OS === 'macos') {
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
  // Licensing information travels inside the app.
  for (const file of ['LICENSE', 'THIRD_PARTY_NOTICES.md']) copyFileSync(new URL(`../../${file}`, import.meta.url), join(app, 'Contents/Resources', file));
  console.log(`Standalone production app retained: ${app}`);
}
