import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const marker = '// BEGIN GENERATED WEB PUSH CRYPTO';
const result = await build({
    entryPoints: [path.join(root, 'tools/apps-script-push-crypto.mjs')],
    bundle: true, write: false, format: 'iife', globalName: 'PiscinaPushCrypto',
    platform: 'browser', target: 'es2020', minify: true, legalComments: 'inline'
});
const file = path.join(root, 'code.gs');
const original = fs.readFileSync(file, 'utf8');
const main = original.split(marker)[0].trimEnd();
const licenses = ['curves', 'ciphers', 'hashes'].map(name => `@noble/${name}\n${fs.readFileSync(path.join(root, 'node_modules/@noble', name, 'LICENSE'), 'utf8').replaceAll('\r\n', '\n').trim()}`).join('\n\n');
const generated = `${marker}\n// Bundled from tools/apps-script-push-crypto.mjs. Rebuild: npm run build:push\n/*\n${licenses}\n*/\n${result.outputFiles[0].text.trim()}\n// END GENERATED WEB PUSH CRYPTO\n`;
const output = `${main}\n\n${generated}`;
if (process.argv.includes('--check')) {
    if (output.replaceAll('\r\n', '\n') !== original.replaceAll('\r\n', '\n')) throw new Error('code.gs necesita regenerarse: npm run build:push');
    console.log('El código de Web Push está actualizado.');
} else { fs.writeFileSync(file, output); console.log('Web Push integrado en code.gs.'); }
