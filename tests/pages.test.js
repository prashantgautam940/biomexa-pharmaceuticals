// Every script written inside a page must at least parse: one stray quote stops the whole page,
// login button included.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const ROOT = path.join(__dirname, '..');
const pages = [ROOT, path.join(ROOT, 'products')].filter(fs.existsSync).flatMap(d => fs.readdirSync(d).filter(f => f.endsWith('.html')).map(f => path.join(d, f)));
for (const file of pages) test(`scripts parse: ${path.relative(ROOT, file)}`, () => {
  for (const [, attrs, code] of fs.readFileSync(file, 'utf8').matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/\bsrc=|type=["'](?!text\/javascript|application\/javascript)/i.test(attrs) || !code.trim()) continue;
    assert.doesNotThrow(() => new vm.Script(code, { filename: file }));
  }
});
for (const f of fs.readdirSync(path.join(ROOT, 'js')).filter(f => f.endsWith('.js'))) test(`script parses: js/${f}`, () => { new vm.Script(fs.readFileSync(path.join(ROOT, 'js', f), 'utf8')); });
