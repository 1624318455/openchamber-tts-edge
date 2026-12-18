import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const oc = pkg.openchamber;
const errors = [];
const ok = [];

function expect(condition, label) {
  if (condition) ok.push(label);
  else errors.push(label);
}

expect(Boolean(pkg.version && /^\d+\.\d+\.\d+$/.test(pkg.version)), 'semver version');
expect(oc?.apiVersion === 1, 'apiVersion 1');
expect(Boolean(oc?.contributes?.panel?.entry), 'panel entry declared');
expect(existsSync(path.join(root, oc?.contributes?.panel?.entry || '')), 'panel/index.html exists');
expect(existsSync(path.join(root, 'panel', 'main.js')), 'panel/main.js built');
expect(existsSync(path.join(root, 'background', 'main.js')), 'background/main.js built');
expect(existsSync(path.join(root, 'status', 'main.js')), 'status/main.js built');
expect(existsSync(path.join(root, oc?.contributes?.service?.entry || '')), 'service/main.js built');
const html = existsSync(path.join(root, 'panel', 'index.html')) ? readFileSync(path.join(root, 'panel', 'index.html'), 'utf8') : '';
expect(/<script\s+src=["']\.\/main\.js["']/.test(html), 'panel HTML loads ./main.js');
const service = existsSync(path.join(root, 'service', 'main.js')) ? readFileSync(path.join(root, 'service', 'main.js'), 'utf8') : '';
expect(!/from\s+["']\.\.\/edge-worker\.txt["']/.test(service), 'service bundle is self-contained');
expect(/127\.0\.0\.1/.test(service), 'service binds loopback only');
expect(oc?.contributes?.actions?.filter((a) => a.where === 'message').length === 2, 'speak + stop message actions declared');
expect(oc?.contributes?.actions?.every((a) => a.mode === 'background'), 'actions run in background without opening panel');
expect(Boolean(oc?.contributes?.sessionEvents?.events?.includes('turn-finished') && oc?.contributes?.sessionEvents?.content), 'sessionEvents with content declared');
expect(Boolean(oc?.contributes?.statusSection?.entry), 'status section declared');
for (const file of ['src/edge-pool.txt', 'src/edge-pool-client.js', 'src/text-split.js', 'src/audio-cache.js', 'src/playback.js']) {
  expect(existsSync(path.join(root, file)), `${file} present`);
}
expect(/op: ?['"]speak['"]|op === ['"]warm['"]/.test(readFileSync(path.join(root, 'src/edge-pool.txt'), 'utf8')), 'pool worker line protocol present');
expect(/createAudioCache|createPlayback|createEdgeSynth/.test(service), 'service uses pool + cache + progressive playback');

for (const item of ok) console.log(`PASS  ${item}`);
for (const item of errors) console.log(`FAIL  ${item}`);
if (errors.length) process.exit(1);
console.log(`\n${ok.length} checks passed.`);
