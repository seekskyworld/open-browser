// Error details are deliberately small, static and schema-derived. Never copy
// the rejected value into an error response because it may contain credentials.
const maxPath = 180;
const maxReason = 240;

function text(value, max) {
  return typeof value === 'string' && value.length <= max ? value : undefined;
}

function exampleValue(schema, depth = 0) {
  if (!schema || depth > 4) return undefined;
  if (schema.const !== undefined) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (Array.isArray(schema.oneOf) && schema.oneOf.length) return exampleValue(schema.oneOf[0], depth + 1);
  if (Array.isArray(schema.anyOf) && schema.anyOf.length) return exampleValue(schema.anyOf[0], depth + 1);
  if (schema.type === 'object') {
    const result = {};
    for (const key of schema.required ?? []) {
      const value = exampleValue(schema.properties?.[key], depth + 1);
      if (value !== undefined) result[key] = value;
    }
    return result;
  }
  if (schema.type === 'array') {
    const item = exampleValue(schema.items, depth + 1);
    return schema.minItems ? (item === undefined ? [] : [item]) : [];
  }
  if (schema.type === 'string') {
    if (schema.format === 'uri') return 'https://example.org';
    if (schema.pattern?.startsWith('^[a-zA-Z]')) return 'example';
    return 'example';
  }
  if (schema.type === 'integer' || schema.type === 'number') return schema.minimum ?? 0;
  if (schema.type === 'boolean') return false;
  return undefined;
}

function safeExample(value, depth = 0) {
  if (depth > 4 || value === null || typeof value === 'boolean' || typeof value === 'number') return value;
  if (typeof value === 'string') {
    if (/password|passwd|token|secret|credential|authorization|cookie/i.test(value)) return '[redacted]';
    if (/^https?:\/\/example\.org(?:\/|$)/u.test(value)) return value;
    return value === 'example' ? value : 'example';
  }
  if (Array.isArray(value)) return value.slice(0, 8).map(item => safeExample(item, depth + 1));
  if (typeof value === 'object') {
    const result = {};
    for (const key of Object.keys(value).slice(0, 16)) {
      const safeKey = text(key, 80);
      if (safeKey) result[safeKey] = safeExample(value[key], depth + 1);
    }
    return result;
  }
  return undefined;
}

export function parameterDetails(path, reason, schema) {
  const safePath = text(path, maxPath) || '$';
  const safeReason = text(reason, maxReason) || 'parameters do not match the API contract';
  const example = exampleValue(schema);
  return { path: safePath, reason: safeReason, ...(example !== undefined && { example }) };
}

export function schemaErrorDetails(schema, message) {
  const first = String(message || '').split(/,\s*(?=data(?:[.[]|\s))/u)[0];
  const match = /^data((?:\.[^ ]+|\[[^\]]+\])*)\s+(.+)$/u.exec(first);
  return parameterDetails(match ? ('$' + match[1]) : '$', match?.[2] || 'parameters do not match the API contract', schema);
}

export function errorDetails(error) {
  const details = error?.details;
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const result = parameterDetails(details.path, details.reason);
  if (Object.hasOwn(details, 'example')) result.example = safeExample(details.example);
  return result;
}

export function errorEnvelope(error, fallbackCode = 'operation_failed') {
  const code = typeof error?.code === 'string' ? error.code : fallbackCode;
  const message = typeof error?.message === 'string' && error.message ? error.message : code;
  const details = errorDetails(error) || (code === 'invalid_params'
    ? parameterDetails('$', 'parameters do not match the API contract', { type: 'object' })
    : undefined);
  return { code, message, ...(details && { details }), ...(error?.nextAction && { nextAction: error.nextAction }) };
}

export function invalidParams(reason, path = '$', schema) {
  return Object.assign(new Error('invalid_params'), {
    code: 'invalid_params',
    details: parameterDetails(path, reason, schema),
  });
}
