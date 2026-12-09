import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

const [assetDir, notesFile, mode] = process.argv.slice(2);
if (!assetDir || !notesFile || (mode && mode !== '--mac-only')) {
  throw new Error('Usage: node scripts/desktop-release-manifest.mjs ASSET_DIR RELEASE_NOTES.md [--mac-only]');
}

const { version } = JSON.parse(
  await readFile(new URL('../desktop/src-tauri/tauri.conf.json', import.meta.url), 'utf8'),
);
const notes = (await readFile(notesFile, 'utf8')).trim();
if (!notes) throw new Error('Release notes are empty');

const assets = {
  'darwin-aarch64': 'Rootlore.app.tar.gz',
  // --mac-only: the macOS-only release in desktop/README.md, used until the Windows release is approved
  ...(mode ? {} : { 'windows-x86_64': `Rootlore_${version}_x64-setup.exe` }),
};
const platforms = {};
for (const [platform, asset] of Object.entries(assets)) {
  const binary = await stat(join(assetDir, asset));
  if (!binary.isFile() || !binary.size) throw new Error(`Missing or empty installer: ${asset}`);
  const signature = (await readFile(join(assetDir, `${asset}.sig`), 'utf8')).trim();
  if (!signature) throw new Error(`Empty updater signature: ${asset}.sig`);
  platforms[platform] = {
    signature,
    url: `https://github.com/tanakaisworking/rootlore/releases/download/v${version}/${asset}`,
  };
}

console.log(JSON.stringify({ version, notes, platforms }, null, 2));
