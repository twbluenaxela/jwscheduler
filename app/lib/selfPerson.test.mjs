import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { pickSelfPerson } from './selfPerson.mjs';

const people = [
  { id: 1, name: '王小明' },
  { id: 2, name: '陳大文' },
];

test('exact name match picks that one person', () => {
  assert.deepEqual(pickSelfPerson('陳大文', people), [{ id: 2, name: '陳大文' }]);
});

test('falls back to trimmed equality when the display name has stray spaces', () => {
  // Mirrors get_my_assignments: ' 王小明 ' still resolves to 王小明.
  assert.deepEqual(pickSelfPerson(' 王小明 ', people), [{ id: 1, name: '王小明' }]);
});

test('exact match wins over a trimmed match', () => {
  const roster = [{ id: 1, name: '王小明' }, { id: 2, name: ' 王小明 ' }];
  assert.deepEqual(pickSelfPerson('王小明', roster), [{ id: 1, name: '王小明' }]);
});

test('no match returns an empty list', () => {
  assert.deepEqual(pickSelfPerson('李不存在', people), []);
  assert.deepEqual(pickSelfPerson('', people), []);
  assert.deepEqual(pickSelfPerson(undefined, people), []);
});

test('duplicate names are ambiguous and return an empty list', () => {
  const roster = [{ id: 1, name: '王小明' }, { id: 2, name: '王小明' }];
  assert.deepEqual(pickSelfPerson('王小明', roster), []);
});

test('tolerates a missing roster', () => {
  assert.deepEqual(pickSelfPerson('王小明'), []);
  assert.deepEqual(pickSelfPerson('王小明', null), []);
});

test('/api/congregations/data scopes viewer people through pickSelfPerson', async () => {
  // Regression guard: the roster must never be returned to non-editors.
  const source = await readFile(new URL('../api/congregations/data/route.js', import.meta.url), 'utf8');
  assert.match(source, /pickSelfPerson\(user\.displayName, congregation\.people\)/);
  assert.match(source, /canEdit\(user\.role\)/);
});
