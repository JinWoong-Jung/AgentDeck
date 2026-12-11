// Copies the built server and web UI into desktop/bundle so the app can run "This Mac" locally.
// Run `npm run build` at the repository root first.
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..', '..');
const out = path.resolve(__dirname, '..', 'bundle');
const need = [path.join(root, 'server', 'dist'), path.join(root, 'web', 'dist')];
for (const p of need) {
  if (!fs.existsSync(p)) {
    console.error(`missing ${p}\nrun \`npm run build\` in ${root} first`);
    process.exit(1);
  }
}
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'server'), { recursive: true });
fs.mkdirSync(path.join(out, 'web'), { recursive: true });
fs.cpSync(path.join(root, 'server', 'dist'), path.join(out, 'server', 'dist'), { recursive: true, filter: (s) => !s.endsWith('.map') });
fs.cpSync(path.join(root, 'web', 'dist'), path.join(out, 'web', 'dist'), { recursive: true });
// the server reads its version from here
const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ name: 'agentdeck-bundle', version: rootPkg.version, private: true }));
// the compiled server is ESM
fs.writeFileSync(path.join(out, 'server', 'package.json'), JSON.stringify({ type: 'module' }));
console.log('bundle ready:', out);
