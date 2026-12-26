/**
 * Every package the server code loads must be in "dependencies". One that is only
 * in "devDependencies" works here and in CI, but a server installed with
 * `npm ci --omit=dev` stops at start (sqlite3 did that).
 */
const fs = require('fs');
const path = require('path');
const { builtinModules } = require('module');

const ROOT = path.join(__dirname, '../..');
const { dependencies } = require('../../package.json');
const SKIP = new Set(['node_modules', 'tests', 'coverage', 'data', 'logs']);

function jsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith('.') || SKIP.has(entry.name)) return [];
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return jsFiles(full);
    return entry.name.endsWith('.js') && entry.name !== 'jest.config.js' ? [full] : [];
  });
}

test('every package loaded outside tests is a runtime dependency', () => {
  const files = jsFiles(ROOT);
  const missing = [];
  let seen = 0;
  for (const file of files) {
    for (const [, name] of fs.readFileSync(file, 'utf8').matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (name.startsWith('.') || name.startsWith('node:') || builtinModules.includes(name)) continue;
      seen += 1;
      const pkg = name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/');
      if (!dependencies[pkg]) missing.push(`${path.relative(ROOT, file)}: ${pkg}`);
    }
  }
  expect(seen).toBeGreaterThan(10); // the scan really found the server code
  expect(missing).toEqual([]);
});
