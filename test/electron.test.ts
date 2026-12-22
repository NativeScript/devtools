import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inCaretRange } from '../src/cli/electron.ts';

test('accepts Electron versions in the caret range', () => {
  assert.equal(inCaretRange('45.0.0', '^45.0.0'), true);
  assert.equal(inCaretRange('45.5.2', '^45.0.0'), true);
  assert.equal(inCaretRange('45.6.0-beta.1', '^45.5.0'), true);
});

test('rejects Electron versions outside the caret range', () => {
  assert.equal(inCaretRange('44.9.9', '^45.0.0'), false);
  assert.equal(inCaretRange('46.0.0', '^45.0.0'), false);
  assert.equal(inCaretRange('45.4.9', '^45.5.0'), false);
});

test('does not judge ranges it does not understand', () => {
  assert.equal(inCaretRange('46.0.0', '>=45'), true);
});
