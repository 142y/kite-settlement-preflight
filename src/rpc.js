export function createRpc(endpoint, timeoutMs = 10000) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647) {
    throw new RangeError('RPC timeout must be an integer from 1 to 2147483647 milliseconds');
  }
  const url = new URL(endpoint);
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('RPC URL requires HTTP or HTTPS');
  let sequence = 0;
  return async (method, params) => {
    const id = ++sequence;
    const signal = AbortSignal.timeout(timeoutMs);
    let body;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: JSON.stringify({jsonrpc: '2.0', id, method, params}),
        signal
      });
      if (!response.ok) {
        const status = `${method} returned HTTP ${response.status}`;
        const retryAfter = response.headers.get('retry-after');
        if ([429, 503].includes(response.status) && retryAfter) {
          if (/^[0-9]+$/.test(retryAfter)) throw new Error(`${status}; retry after ${retryAfter}s`);
          const date = new Date(retryAfter);
          if (Number.isFinite(date.getTime()) && date.toUTCString() === retryAfter) {
            throw new Error(`${status}; retry at ${retryAfter}`);
          }
        }
        throw new Error(status);
      }
      body = await response.json();
    } catch (error) {
      if (signal.aborted) throw new Error(`${method} timed out after ${timeoutMs} ms`, {cause: error});
      if (error instanceof SyntaxError) {
        throw new Error(`${method} returned invalid JSON. Check that KITE_RPC_URL points to a JSON-RPC endpoint.`);
      }
      if (error instanceof TypeError) {
        throw new Error(`Connection to the RPC provider failed during ${method}. Check KITE_RPC_URL and network connectivity.`, {cause: error});
      }
      throw error;
    }
    if (body?.jsonrpc !== '2.0' || body.id !== id || Object.hasOwn(body, 'error') === Object.hasOwn(body, 'result')) {
      throw new Error(`Invalid RPC reply for ${method}`);
    }
    if (Object.hasOwn(body, 'error')) {
      const error = body.error;
      if (!Number.isInteger(error?.code) || typeof error.message !== 'string') {
        throw new Error(`Invalid RPC reply for ${method}`);
      }
      const failure = `${method} returned RPC error ${error.code}`;
      if (['eth_getCode', 'eth_call'].includes(method) &&
          /missing trie node|historical state unavailable|state is not available/i.test(error.message)) {
        throw new Error(`${failure}: state unavailable at block ${params[1]}. Retry with an archive RPC endpoint.`);
      }
      throw new Error(failure);
    }
    return body.result;
  };
}
