// HTTP requests and CLI stdin arrive as byte streams. Check the byte count
// before decoding so split UTF-8 characters and per-endpoint limits are preserved.
export async function readBodyText(input, limit) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of input) {
    bytes += chunk.length;
    if (bytes > limit) throw Object.assign(new Error('request_too_large'), {code: 'request_too_large'});
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes).toString('utf8');
}
