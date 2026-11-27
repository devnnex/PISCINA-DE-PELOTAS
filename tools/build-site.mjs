import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const files = ['index.html', 'app.js', 'style.css', 'sw.js', 'manifest.webmanifest', 'images/logo.png', 'sound/alarm.mp3'];
const hash = createHash('sha256');
for (const name of files) hash.update(name).update(fs.readFileSync(path.join(root, name)));
const version = hash.digest('hex').slice(0, 20);
const output = path.join(root, 'dist');
fs.mkdirSync(output, { recursive: true });
for (const name of files) {
    const source = fs.readFileSync(path.join(root, name));
    const destination = path.join(output, name);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, /\.(html|js|css|webmanifest)$/.test(name) ? source.toString('utf8').replaceAll('__PISCINA_APP_VERSION__', version) : source);
}
fs.writeFileSync(path.join(output, 'version.json'), JSON.stringify({ version }));
fs.writeFileSync(path.join(output, '.nojekyll'), '');
console.log(`Web preparada: ${version}`);
