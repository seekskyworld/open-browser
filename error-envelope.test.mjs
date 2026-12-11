import assert from 'node:assert/strict';
import test from 'node:test';
import { errorEnvelope, schemaErrorDetails } from './error-envelope.mjs';

test('parameter error details expose a safe path, reason and schema example', () => {
  const schema = {
    type: 'object', required: ['name'],
    properties: { name: { type: 'string', minLength: 1 } }, additionalProperties: false,
  };
  const details = schemaErrorDetails(schema, "data must have required property 'name'");
  assert.deepEqual(details, {
    path: '$', reason: "must have required property 'name'", example: { name: 'example' },
  });
  const envelope = errorEnvelope(Object.assign(new Error('invalid_params'), {
    code: 'invalid_params', details,
  }));
  assert.deepEqual(envelope.details, details);
  assert.equal('secret' in envelope.details, false);
});

test('invalid parameter details do not echo rejected values', () => {
  const envelope = errorEnvelope(Object.assign(new Error('invalid_params'), {
    code: 'invalid_params', details: {
      path: '$.password', reason: 'must be a string', example: { password: 'secret-value' },
    },
  }));
  assert.equal(envelope.details.path, '$.password');
  assert.equal(envelope.details.example.password, '[redacted]');
  assert.doesNotMatch(JSON.stringify(envelope), /secret-value|rejected-value/);
});
