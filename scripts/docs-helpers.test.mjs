import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sectionOf } from './docs-helpers.mjs';

test('sectionOf ends a section at the next same-level heading', () => {
  const doc = '## A\nalpha\n## B\nbeta\n';
  assert.equal(sectionOf(doc, '## A'), 'alpha\n');
});

test('sectionOf ends a section at a higher-level heading', () => {
  const doc = '# Top\n## A\nalpha\n# Next\nbeta\n';
  assert.equal(sectionOf(doc, '## A'), 'alpha\n');
});

test('sectionOf runs to the end of the document when no heading follows', () => {
  const doc = '## A\nalpha\nmore\n';
  assert.equal(sectionOf(doc, '## A'), 'alpha\nmore\n');
});

test('sectionOf keeps a deeper sub-heading inside the section', () => {
  const doc = '## A\nalpha\n### Sub\ndeep\n## B\nbeta\n';
  const section = sectionOf(doc, '## A');
  assert.equal(section, 'alpha\n### Sub\ndeep\n');
  assert.equal(section.includes('### Sub'), true);
});

test('sectionOf returns null for a missing heading', () => {
  assert.equal(sectionOf('## A\nalpha\n', '## Missing'), null);
});
