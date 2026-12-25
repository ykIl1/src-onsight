const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const defaults = require('../engine/crates/si-core/src/exclusions.json');
const settings = require('../package.json').contributes.configuration.properties;
const mod = {};
const bundle = buildSync({ entryPoints: [require.resolve('../src/indexExclusions.ts')],
  platform: 'node', bundle: true, write: false, format: 'cjs' });
new Function('module', bundle.outputFiles[0].text)(mod);
const { indexExclusions } = mod.exports;

test('editor and native defaults agree; lists remain editable per folder', () => {
  for (const [key, value] of Object.entries({
    excludeDirectories: defaults.directories,
    excludeFileSuffixes: defaults.fileSuffixes,
    excludeGeneratedFonts: defaults.generatedFonts,
  })) {
    const setting = settings['source-onsight.index.' + key];
    assert.equal(setting.scope, 'resource');
    assert.deepEqual(setting.default, value);
  }
  const normal = indexExclusions();
  const empty = indexExclusions([], [], false);
  for (const name of [
    ...defaults.directories.map(d => `a/${d.toUpperCase()}/b.c`),
    ...defaults.fileSuffixes.map(s => `file${s.toUpperCase()}`),
    'lv_font_24.c', 'font16.inc', 'foo_font.h'
  ]) {
    assert.equal(normal.ignores(name), true, name);
    assert.equal(empty.ignores(name), false, name);
  }
  assert.equal(indexExclusions([], []).ignores('font16.inc'), true);
  for (const name of ['mod_gui_font_universal.c', 'fontawesome_helpers.c', 'fonts_test/a.c', 'a.xml.c']) {
    assert.equal(normal.ignores(name), false, name);
  }
});

test('directory boundaries, root paths, literal suffixes and invalid rules', () => {
  const custom = indexExclusions(['**/TEST/**', './tmp', 'SDK\\Vendor/**', 'test', '', '.', '..', '**', '/'],
    ['inc', '*.INC', '.generated.c', '**/*_auto.h', 'c++', '', '*', '.'], false);
  assert.deepEqual(custom.options, { directories: ['test'], paths: ['tmp', 'sdk/vendor'],
    fileSuffixes: ['.inc', '.generated.c', '_auto.h', '.c++'], generatedFonts: false });
  for (const name of ['TEST/file.c', 'src/test/a.h', 'TMP/a.c', 'sdk\\vendor\\src\\a.h',
    'example.INC', 'a.generated.c', 'a_AUTO.h', 'a.c++']) {
    assert.equal(custom.ignores(name), true, name);
  }
  for (const name of ['zinc', 'tests/file.c', 'src/tmp/a.h', 'src/sdk/vendor/a.h', 'sdk/vendor_2/a.h',
    'example.inc/a.c', 'build/a.c', 'lv_font_8.c', 'a.xml', 'a.c']) {
    assert.equal(custom.ignores(name), false, name);
  }
});
