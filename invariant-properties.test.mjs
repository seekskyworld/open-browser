import assert from 'node:assert/strict';
import test from 'node:test';
import { operationDiagnostic } from './diagnostics.mjs';
import { durableOutcome, durableReceipt } from './receipt-store.mjs';
import { observationDelta } from './page-observation.mjs';
import { errorEnvelope } from './error-envelope.mjs';
import { WorkspaceScheduler } from './scheduler.mjs';

// Deterministic generators keep this suite reproducible without adding a test
// dependency. Each generated case is still independent of browser timing.
function generator(seed = 0x6d2b79f5) {
  let state = seed >>> 0;
  return {
    next() {
      state = Math.imul(state ^ state >>> 15, 1 | state);
      state ^= state + Math.imul(state ^ state >>> 7, 61 | state);
      return ((state ^ state >>> 14) >>> 0) / 0x100000000;
    },
    int(max) { return Math.floor(this.next() * max); },
    pick(values) { return values[this.int(values.length)]; },
  };
}

const roles = ['button', 'textbox', 'checkbox', 'menuitem', 'slider', 'treeitem'];
const stateKeys = ['checked', 'pressed', 'expanded', 'selected', 'valueNow', 'valueMin', 'valueMax',
  'level', 'positionInSet', 'setSize', 'orientation'];
const errorCodes = ['stale_ref', 'stale_document', 'target_obscured', 'invalid_params', 'timeout', undefined];
const operationStates = ['queued', 'running', 'failed', 'completed', 'cancelled', 'outcome_unknown', 'unknown'];

function randomText(random, length = random.int(700)) {
  return Array.from({length}, (_, index) => {
    const words = ['alpha', 'MASKED_SECRET', '按钮', 'value', String(index)];
    return words[random.int(words.length)];
  }).join(' ');
}

function randomElement(random, index) {
  const element = {ref: `r-${index}`, role: random.pick(roles), name: `name-${random.int(8)}`};
  for (const key of stateKeys) {
    if (random.next() < 0.35) element[key] = key === 'orientation'
      ? random.pick(['horizontal', 'vertical'])
      : random.next() < 0.5;
  }
  return element;
}

function randomObservation(random) {
  return {
    documentId: `doc-${random.int(4)}`,
    text: randomText(random, random.int(120)),
    elements: Array.from({length: random.int(30)}, (_, index) => randomElement(random, index)),
  };
}

test('observationDelta is identity-stable and only reports state changes for live refs', () => {
  const random = generator();
  for (let index = 0; index < 300; index++) {
    const observation = randomObservation(random);
    assert.deepEqual(observationDelta(observation, observation), {
      textChanged: false,
      added: [],
      removed: [],
    });

    const before = randomObservation(random);
    const after = structuredClone(before);
    after.text += ' changed';
    if (after.elements[0]) {
      after.elements[0].checked = !Boolean(after.elements[0].checked);
      after.elements[0].unrelated = 'must be ignored';
    }
    const delta = observationDelta(before, after);
    assert.equal(delta.textChanged, true);
    assert.ok(delta.text.includes('changed'));
    assert.equal(delta.changed?.length ?? 0, after.elements[0] ? 1 : 0);
    assert.deepEqual(delta.added, []);
    assert.deepEqual(delta.removed, []);
    if (delta.changed?.[0]) assert.equal(delta.changed[0].unrelated, 'must be ignored');
  }
});

test('observationDelta keeps duplicate role/name matching stable', () => {
  const random = generator(0x0badf00d);
  for (let index = 0; index < 300; index++) {
    const before = {documentId: 'doc', text: '', elements: Array.from({length: random.int(40)}, (_, i) => ({
      ref: `before-${i}`, role: random.pick(roles), name: `shared-${random.int(5)}`,
    }))};
    const after = {documentId: 'doc', text: '', elements: Array.from({length: random.int(40)}, (_, i) => ({
      ref: `after-${i}`, role: random.pick(roles), name: `shared-${random.int(5)}`,
    }))};
    const expectedRemoved = before.elements.map(({role, name}) => ({role, name}));
    const expectedAdded = [];
    for (const {role, name} of after.elements) {
      const match = expectedRemoved.findIndex(item => item.role === role && item.name === name);
      if (match < 0) expectedAdded.push({role, name});
      else expectedRemoved.splice(match, 1);
    }
    const delta = observationDelta(before, after);
    assert.deepEqual(delta.added, expectedAdded);
    assert.deepEqual(delta.removed, expectedRemoved);
  }
});

test('observationDelta keeps role/name boundaries exact when text contains separators', () => {
  const before = {documentId: 'doc', text: '', elements: [
    {ref: 'a', role: 'button\u0000menu', name: 'item'},
    {ref: 'b', role: 'button', name: 'menu\u0000item'},
  ]};
  const after = {documentId: 'doc', text: '', elements: [
    {ref: 'c', role: 'button\u0000menu', name: 'item'},
  ]};
  assert.deepEqual(observationDelta(before, after).added, []);
  assert.deepEqual(observationDelta(before, after).removed, [
    {role: 'button', name: 'menu\u0000item'},
  ]);
});

test('durableOutcome is bounded and uses only the durable outcome schema', () => {
  const random = generator(0x12345678);
  const allowed = new Set(['after']);
  const afterAllowed = new Set(['documentId', 'verifiedAt', 'textChanged', 'text', 'changed', 'added', 'removed']);
  const elementAllowed = new Set(['ref', 'role', 'name', ...stateKeys]);
  for (let index = 0; index < 160; index++) {
    const output = durableOutcome({after: {
      documentId: randomText(random, 900),
      verifiedAt: randomText(random, 900),
      textChanged: random.next() > 0.5,
      text: randomText(random, 3000),
      changed: Array.from({length: 150}, (_, i) => ({...randomElement(random, i), password: randomText(random, 30)})),
      added: Array.from({length: 150}, (_, i) => randomElement(random, i)),
      removed: Array.from({length: 150}, (_, i) => randomElement(random, i)),
      credential: 'MUST_NOT_BE_COPIED',
    }});
    assert.ok(output);
    assert.ok(JSON.stringify(output).length <= 16_384);
    assert.deepEqual(Object.keys(output), [...allowed]);
    assert.ok(Object.keys(output.after).every(key => afterAllowed.has(key)));
    for (const key of ['changed', 'added', 'removed']) {
      assert.ok(output.after[key].length <= 64);
      for (const element of output.after[key]) {
        assert.ok(Object.keys(element).every(name => elementAllowed.has(name)));
        assert.ok(!Object.hasOwn(element, 'password'));
        for (const value of Object.values(element)) {
          if (typeof value === 'string') assert.ok(value.length <= 512);
        }
      }
    }
    assert.ok(!JSON.stringify(output).includes('MUST_NOT_BE_COPIED'));
  }
});

test('durableReceipt preserves idempotency fields while bounding nested outcomes', () => {
  const random = generator(0xdecafbad);
  for (let index = 0; index < 100; index++) {
    const receipt = {
      operationId: `op-${index}`,
      pageId: `page-${random.int(5)}`,
      state: random.pick(operationStates),
      completedSteps: random.int(50),
      outcome: {after: {text: randomText(random, 5000), added: Array.from({length: 100}, (_, i) => randomElement(random, i))}},
      secretInput: 'SHOULD_NOT_PERSIST',
    };
    const output = durableReceipt(receipt);
    assert.equal(output.operationId, receipt.operationId);
    assert.equal(output.state, receipt.state);
    assert.ok(!Object.hasOwn(output, 'secretInput'));
    assert.ok(JSON.stringify(output).length <= 16_384);
  }
  const scoped = durableReceipt({
    operationId: 'op-scope', state: 'completed', completedSteps: 1, scopeStatus: 'scope_changed', scopeChanged: true,
  });
  assert.equal(scoped.scopeStatus, 'scope_changed');
  assert.equal(scoped.scopeChanged, true);
});

test('operationDiagnostic is total and outcome_unknown always requires site verification', () => {
  const random = generator(0x31415926);
  const validCategories = new Set(['verification', 'obscured', 'timeout', 'control_changed', 'cancelled', 'uncertain', 'budget', 'stale_target', 'navigation', 'target', 'permission', 'input', 'browser', 'page', 'service_restarted', 'completed', 'pending', 'interrupted']);
  for (let index = 0; index < 400; index++) {
    const receipt = {state: random.pick(operationStates), error: random.pick(errorCodes), completedSteps: random.int(8)};
    const output = operationDiagnostic(receipt, random.next() > 0.5);
    assert.ok(operationStates.includes(output.state));
    assert.ok(validCategories.has(output.category));
    assert.equal(typeof output.nextAction, 'string');
    assert.equal(typeof output.dispatchRecorded, 'boolean');
    if (receipt.state === 'outcome_unknown') {
      assert.equal(output.category, 'uncertain');
      assert.equal(output.nextAction, 'check_site_result');
    }
  }
});

test('error envelopes keep untrusted diagnostic fields bounded and secrets out of examples', () => {
  const random = generator(0xabcdef01);
  for (let index = 0; index < 200; index++) {
    const error = Object.assign(new Error('user password token should not be copied'), {
      code: 'invalid_params',
      details: {
        path: `${randomText(random, 400)} password token`,
        reason: randomText(random, 600),
        example: {password: 'password=top-secret', token: 'token=secret', safe: 'example'},
      },
    });
    const output = errorEnvelope(error);
    assert.equal(output.code, 'invalid_params');
    assert.ok(output.details.path.length <= 180);
    assert.ok(output.details.reason.length <= 240);
    assert.equal(output.details.example.password, '[redacted]');
    assert.equal(output.details.example.token, '[redacted]');
    assert.equal(output.details.example.safe, 'example');
    assert.ok(!JSON.stringify(output).includes('top-secret'));
  }
});

test('workspace scheduler preserves per-workspace FIFO under bounded concurrency', async () => {
  const scheduler = new WorkspaceScheduler(3);
  const random = generator(0x51ced);
  const seen = new Map();
  let active = 0;
  let peak = 0;
  const jobs = Array.from({length: 240}, (_, index) => {
    const workspace = `workspace-${random.int(7)}`;
    const queue = seen.get(workspace) || [];
    queue.push(index);
    seen.set(workspace, queue);
    return scheduler.run(workspace, async () => {
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
    }, new AbortController().signal, performance.now());
  });
  await Promise.all(jobs);
  assert.ok(peak <= 3);
  for (const indexes of seen.values()) {
    assert.deepEqual(indexes, [...indexes].sort((a, b) => a - b));
  }
  assert.equal(scheduler.snapshot(0).active, 0);
});
