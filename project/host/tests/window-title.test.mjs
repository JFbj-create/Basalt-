import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync} from 'node:fs';
import {resolve, join} from 'node:path';
import { formatWindowTitle } from '../src/lib/app-version.ts';

const root = resolve(import.meta.dirname, '..');
const read = (p) => readFileSync(resolve(root, p), 'utf8');

test('formatWindowTitle shows app and engine versions cleanly', () => {
  assert.equal(formatWindowTitle(null, null), 'Basalt');
  assert.equal(formatWindowTitle('0.2.23', null), 'Basalt v0.2.23');
  assert.equal(formatWindowTitle('0.2.23', 'Not installed'), 'Basalt v0.2.23');
  assert.equal(formatWindowTitle('0.2.23', '0.1.70'), 'Basalt v0.2.23 · Engine 0.1.70');
});

test('the static HTML shell starts with Basalt and only App.tsx syncs document.title', () => {
  assert.match(read('index.html'), /<title>Basalt<\/title>/);
  assert.match(read('../desktop/src-tauri/src/main.rs'), /WebviewWindowBuilder::new\(app, "main"[^\n]*\.title\("Basalt"\)/);
  assert.match(read('../desktop/src-tauri/src/main.rs'), /DwmSetWindowAttribute/);
  const hits = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(name) && /document\.title\s*=/.test(readFileSync(full, 'utf8'))) hits.push(full.replace(/\\/g, '/'));
    }
  };
  walk(resolve(root, 'src'));
  assert.equal(hits.length, 1);
  assert.match(hits[0], /src\/app\/App\.tsx$/);
});
