import assert from 'node:assert/strict';
import test from 'node:test';
import { documentStatus, pdfUrl } from './engine-service.mjs';

test('PDF status identifies direct documents and keeps the viewer limitation actionable', () => {
  assert.equal(pdfUrl('https://example.org/report.pdf?download=1'), true);
  assert.equal(pdfUrl('https://example.org/report.html'), false);
  assert.deepEqual(documentStatus({documentInfo:{kind:'pdf',status:'loading',origin:'https://example.org'}}), {
    kind:'pdf', status:'loading', origin:'https://example.org', nextAction:'wait', reason:'browser_pdf_viewer',
  });
  assert.deepEqual(documentStatus({documentInfo:{kind:'pdf',status:'parse_failed',contentType:'application/pdf',origin:'https://example.org'}}), {
    kind:'pdf', status:'parse_failed', contentType:'application/pdf', origin:'https://example.org', nextAction:'download', reason:'browser_pdf_viewer',
  });
});
