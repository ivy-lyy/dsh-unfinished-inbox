// Build a publishable copy of the plugin.
// The source tree already uses the public package name; the release copy only
// flips `private` and strips dev-only scripts.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const sourceName = pkg.name;
const publicName = process.env.RELEASE_NAME || sourceName;
if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(publicName)) {
  throw new Error('RELEASE_NAME must be a safe npm package name');
}
if (publicName.startsWith('@local/')) {
  throw new Error('package.json must use the public package name, not a local @local alias');
}
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version)) {
  throw new Error('package.json version must be a valid semantic version');
}
const outRoot = path.join(root, 'release');
const folderName = `${publicName.replace(/^@[^/]+\//, '').replace(/[\\/]/g, '-')}-${pkg.version}`;
const outDir = path.resolve(outRoot, folderName);
if (path.dirname(outDir) !== outRoot) throw new Error('release directory escapes the release root');

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

for (const item of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'README.md', 'CHANGELOG.md', 'LICENSE', 'locale', 'docs']) {
  fs.cpSync(path.join(root, item), path.join(outDir, item), { recursive: true });
}

const releasePkg = structuredClone(pkg);
releasePkg.name = publicName;
releasePkg.private = false;
delete releasePkg.scripts;
fs.writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify(releasePkg, null, 2)}\n`);

const patchPath = path.join(outDir, 'cordis.patch.yml');
const patch = fs.readFileSync(patchPath, 'utf8');
const patchName = `name: '${sourceName}'`;
if (!patch.includes(patchName)) {
  throw new Error('cordis.patch.yml does not reference the package name');
}
if (sourceName !== publicName) {
  fs.writeFileSync(patchPath, patch.replace(patchName, `name: '${publicName}'`));
}

// The client module loader matches its id against the installed package name.
const clientPath = path.join(outDir, 'client.js');
const client = fs.readFileSync(clientPath, 'utf8');
const clientId = `id: '${sourceName}'`;
if (!client.includes(clientId)) throw new Error('client.js does not contain the package module id');
if (sourceName !== publicName) {
  fs.writeFileSync(clientPath, client.replace(clientId, `id: '${publicName}'`));
}

console.log(`release staged: ${outDir}`);
console.log(`public package: ${publicName}@${releasePkg.version}`);
