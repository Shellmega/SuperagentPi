import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveEnterAction } from '../src/renderer/lib/ime'

test('plain Enter submits', () => {
  assert.equal(resolveEnterAction({ key: 'Enter' }), 'submit')
})

test('Shift+Enter inserts a newline and never submits', () => {
  assert.equal(resolveEnterAction({ key: 'Enter', shiftKey: true }), 'newline')
})

test('Enter during IME composition is ignored (isComposing)', () => {
  assert.equal(resolveEnterAction({ key: 'Enter', isComposing: true }), 'ignore')
})

test('Enter during IME composition is ignored (legacy keyCode 229)', () => {
  assert.equal(
    resolveEnterAction({ key: 'Enter', isComposing: false, keyCode: 229 }),
    'ignore',
  )
})

test('non-Enter keys are ignored by the composer policy', () => {
  assert.equal(resolveEnterAction({ key: 'a' }), 'ignore')
  assert.equal(resolveEnterAction({ key: 'Escape' }), 'ignore')
})
