// PAL-056: what waits for a review is private text, and is kept no longer than it can be used.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PendingReviews } from '../broker/pending-reviews.ts';
import { workbenchFixture, skipWithoutHelper } from './fixtures/workbench.ts';

test('PAL-056 thousands of abandoned reviews stay within their count and bytes, and expire', () => {
  let clock = 1000; const gone = new Set<string>(), kept = new PendingReviews<{ session: string; prompt: string }>({ entries: 40, bytes: 100_000 }, 'It expired.', value => gone.has(value.session) ? 'Its conversation is gone.' : '');
  kept.now = () => clock; const measured = () => kept.bytes;
  for (let i = 0; i < 5000; i++) { kept.add('t' + i, { session: 's' + i % 3, prompt: 'x'.repeat(i % 2 ? 100 : 9000) }, clock + 600); assert.ok(kept.size <= 40 && measured() <= 100_000); }
  assert.throws(() => kept.take('t0'), /It expired/); assert.equal(kept.take('t4999').prompt.length, 100); assert.throws(() => kept.take('t4999'), /It expired/, 'once');
  assert.throws(() => kept.take('never'), /It expired/); assert.throws(() => kept.take(undefined), /It expired/); assert.throws(() => kept.add('big', { session: 's0', prompt: 'x'.repeat(200_000) }, clock + 600), /too large/);
  gone.add('s1'); const before = kept.size; kept.sweep(); assert.ok(kept.size < before); assert.throws(() => kept.take('t4999'), /It expired/);
  kept.add('mine', { session: 's1', prompt: 'x' }, clock + 600); assert.throws(() => kept.take('mine'), /conversation is gone/);
  clock += 601; kept.sweep(); assert.equal(kept.size, 0); assert.equal(measured(), 0);
});

test('PAL-056 a recipe preview goes with its conversation, its configuration or its recipe', { skip: skipWithoutHelper }, async t => {
  const f = await workbenchFixture(t), { session } = await f.session(), { session: other } = await f.session(null as any), core = f.core, previews = core.workflows.previews;
  const saved = await core.rpc('recipes.save', { expectedRevision: '0', name: 'Count', description: 'Counts', inputs: [], instructions: 'Count the canary-prompt.', expectedOutput: 'A count.', permissions: { nativeAccess: [], description: 'Reads.' }, runtime: { maxSeconds: 60, maxTurns: 1 } });
  const prepare = async (id = session.id) => (await core.rpc('recipes.prepare', { sessionId: id, recipeId: saved.id, inputs: {} })).token, draft = (previewToken: string) => core.rpc('recipes.createDraft', { previewToken, reviewed: true });
  let token = await prepare(); await core.rpc('session.configure', { id: session.id, model: 'text-tools:latest' }).catch(() => core.updateSession(session.id, { model: 'text-tools:latest' }));
  assert.equal(previews.size, 0, 'dropped when it changed, not when it is used'); await assert.rejects(draft(token), /configuration changed/);
  token = await prepare(); await core.rpc('recipes.save', { ...saved, expectedRevision: saved.revision, instructions: 'Count something else.' }); assert.equal(previews.size, 0); await assert.rejects(draft(token), /Recipe changed/);
  token = await prepare(other.id); const review = await core.rpc('results.reviewVerification', { sessionId: other.id, name: 'check', args: {}, reviewed: true }); assert.equal(previews.size, 1); assert.equal(core.workflows.verificationReviews.size, 1);
  await core.rpc('session.delete', { id: other.id, confirmed: true }); assert.equal(previews.size, 0); assert.equal(core.workflows.verificationReviews.size, 0); assert.ok(review.token); await assert.rejects(draft(token), /expired/);
  // Nothing is needed for an abandoned one to go: time alone does it.
  token = await prepare(); previews.now = () => Date.now() + 11 * 60_000; core.changed(); assert.equal(previews.size, 0); await assert.rejects(draft(token), /expired/);
});
