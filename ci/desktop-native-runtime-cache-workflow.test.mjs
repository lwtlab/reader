import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
const yaml = readFileSync(new URL('../.github/workflows/desktop-candidates.yml', import.meta.url), 'utf8');
const build = yaml.split('\n  build:\n')[1].split(/\n  [a-z][a-z-]*:\n/)[0];
function step(name) {
  const start = build.indexOf(`      - name: ${name}\n`);
  assert(start >= 0, `Missing production step ${name}`);
  const end = build.indexOf('\n      - ', start + 1);
  return build.slice(start, end < 0 ? build.length : end);
}

test('cache uses exact native-only keys and saves solely after a trusted receipt', () => {
  const restore = step('Restore exact native runtime cache'), save = step('Save verified native runtime cache');
  assert.match(restore, /uses: actions\/cache\/restore@v4/); assert.match(save, /uses: actions\/cache\/save@v4/);
  for (const block of [restore, save]) {
    assert.match(block, /path: \$\{\{ runner.temp \}\}\/reader-native-cache\n/);
    assert.match(block, /key: reader-native-runtime-v1-\$\{\{ matrix.id \}\}-\$\{\{ steps.native-cache-key.outputs.generation \}\}-\$\{\{ steps.native-cache-key.outputs.key \}\}/);
    assert.doesNotMatch(block, /restore-keys|enableCrossOsArchive/);
    assert.doesNotMatch(block.match(/path: ([^\n]+)/)[1], /source\/|node_modules|\.llama-build|\.tts-build|\.components|\.native\b/);
  }
  assert.match(save, /native-cache-receipt-upload.outcome == 'success'.*github.ref == 'refs\/heads\/main'/);
  assert.match(step('Upload native runtime cache receipt'), /path:.*\/native-runtime-receipt.json/);
  assert.match(step('Upload native runtime cache receipt'), /retention-days: 90/);
});

test('provenance verification and private import have separate credential scopes', () => {
  for (const name of ['Verify trusted native runtime producer', 'Bind trusted native runtime producer']) assert.match(step(name), /GITHUB_TOKEN:/);
  for (const name of ['Compute native runtime cache identity', 'Import verified native runtime', 'Prepare complete locked core runtime', 'Export native runtime bytes', 'Audit exported native runtime bytes']) assert.doesNotMatch(step(name), /GITHUB_TOKEN:|PRIVATE_SOURCE_SSH_KEY|secrets\./);
  assert.match(step('Import verified native runtime'), /native-cache-trust.outputs.status == 'TRUSTED'/);
  assert.match(step('Import verified native runtime'), /--trusted-main-writer .*reader-native-trust.json/);
  assert.match(step('Import verified native runtime'), /--result .*reader-native-restore-result.json/);
  assert.match(step('Import verified native runtime'), /desktop-native-runtime-cache.mjs result/);
});

test('a hit skips native compilation while preparation and candidate acceptance remain', () => {
  for (const name of ['Build Reader media tools on Unix', 'Build Reader media tools on Windows']) assert.match(step(name), /native-cache-import.outputs.hit != 'true'/);
  const prepare = step('Prepare complete locked core runtime');
  assert.match(prepare, /if: inputs.include_runtime\n/); assert.match(prepare, /--native-runtime .*--native-identity/);
  assert.match(prepare, /prepare-desktop-runtime.mjs.*--jobs 3/);
  assert.match(step('Build unsigned candidates without publishing'), /--publish never/);
  assert.match(step('Encrypt unqualified build checkpoint'), /ci\/retain-candidate.mjs seal/);
});

test('old source remains an ordinary build; rejected cache is never continued as a hit', () => {
  assert.match(step('Compute native runtime cache identity'), /supported=false/);
  assert.match(step('Restore exact native runtime cache'), /continue-on-error: true/);
  for (const name of ['Verify trusted native runtime producer', 'Import verified native runtime', 'Export native runtime bytes', 'Audit exported native runtime bytes', 'Produce native runtime cache receipt']) assert.doesNotMatch(step(name), /continue-on-error|\|\| true/);
  assert.doesNotMatch(step('Compute native runtime cache identity'), /\|\| true/);
});

test('component-only validation cannot emit an application candidate or checkpoint', () => {
  assert.match(yaml, /runtime_only:\n(?:[^\n]*\n)*?        default: false\n/);
  const first = build.indexOf('      - name: Link reviewed host tests'), last = build.indexOf('      - name: Encrypt private build logs');
  for (const block of build.slice(first, last).split(/\n      - /)) assert.match(block, /if: \$\{\{ !inputs.runtime_only/, block.split('\n')[0]);
  assert.match(step('Encrypt private build logs'), /if: always\(\)/);
  assert.match(step('Verify approved upgrade baseline'), /!inputs.runtime_only/);
  assert.match(step('Complete runtime-only verification'), /if: inputs.runtime_only/);
  assert.match(step('Validate immutable source revision'), /Runtime-only validation requires include_runtime/);
});

test('actual preparation, export and audit precede receipt, save and application packaging', () => {
  const names = ['Compute native runtime cache identity', 'Restore exact native runtime cache', 'Verify trusted native runtime producer', 'Import verified native runtime', 'Build Reader media tools on Unix', 'Prepare complete locked core runtime', 'Bind trusted native runtime producer', 'Export native runtime bytes', 'Audit exported native runtime bytes', 'Produce native runtime cache receipt', 'Upload native runtime cache receipt', 'Save verified native runtime cache', 'Build unsigned candidates without publishing'];
  const positions = names.map(name => build.indexOf(`      - name: ${name}\n`));
  assert(positions.every((p, i) => p >= 0 && (!i || p > positions[i - 1])));
  assert.match(step('Audit exported native runtime bytes'), /private-step.mjs native-cache-audit source/);
  assert.match(step('Audit exported native runtime bytes'), /--decoded .*reader-native-cache.native/);
});

test('cheap identity fails before private dependency installation without bypassing complete runtime or native gates', () => {
  const ordered = [
    'Verify frozen source inputs and original notice bytes before native tools',
    'Initialize pinned local speech source',
    'Install fixed native CMake on Unix',
    'Install Linux media build tools',
    'Install macOS media build tools',
    'Compute native runtime cache identity',
    'Install private application dependencies',
    'Test complete runtime preparation contracts',
    'Verify actual host notices decoder before native compilation',
    'Check Windows native compiler privacy before runtime compilation',
    'Check pinned Windows ASR overlay before media compilation',
    'Restore exact native runtime cache',
    'Import verified native runtime',
    'Build Reader media tools on Unix',
    'Prepare complete locked core runtime',
  ];
  const positions = ordered.map(name => build.indexOf(`      - name: ${name}\n`));
  assert(positions.every((position, i) => position >= 0 && (!i || position > positions[i - 1])));
  const msys = build.indexOf('      - uses: msys2/setup-msys2@v2');
  assert(msys >= 0 && msys < positions[5]);
  const install = step('Install private application dependencies');
  assert.doesNotMatch(install, /\n        if:/);
  assert.match(install, /install.sh --frozen-lockfile/);
  assert.match(step('Compute native runtime cache identity'), /ci\/private-step.mjs native-cache-identity source/);
  assert.doesNotMatch(step('Compute native runtime cache identity'), /continue-on-error|\|\| true/);
  assert.match(step('Prepare complete locked core runtime'), /if: inputs.include_runtime\n/);
  for (const name of ['Test complete runtime preparation contracts', 'Verify actual host notices decoder before native compilation', 'Check Windows native compiler privacy before runtime compilation', 'Check pinned Windows ASR overlay before media compilation']) {
    assert.match(step(name), /ci\/private-step.mjs/);
    assert.doesNotMatch(step(name), /native-cache-import.outputs.hit|runtime_only|continue-on-error/);
  }
});
