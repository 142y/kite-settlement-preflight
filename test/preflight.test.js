import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {spawn, spawnSync} from 'node:child_process';
import {checkSettlement} from '../src/check.js';

const decimals = '0x' + '12'.padStart(64, '0');
const blockHash = '0x' + 'ab'.repeat(32);
const results = {eth_chainId: '0x940', eth_blockNumber: '0xab', eth_getBlockByNumber: {number: '0xaa', hash: blockHash}, eth_getCode: '0x6000', eth_call: decimals};

for (const [method, value, message] of [
  ['eth_chainId', '0x93e', /Expected chain/],
  ['eth_blockNumber', '0x00', /invalid hex/],
  ['eth_getCode', '0x', /No token bytecode .* on testnet at block 0xab/],
  ['eth_getCode', '0x123', /Malformed eth_getCode result/],
  ['eth_getCode', null, /Malformed eth_getCode result/],
  ['eth_call', '0x12', /Malformed/],
  ['eth_call', '0x' + '6'.padStart(64, '0'), /Expected 18/]
]) {
  test(`rejects ${method} returning ${value}`, async () => {
    await assert.rejects(checkSettlement('testnet', key => key === method ? value : results[key]), message);
  });
}

for (const [input, height] of [
  [undefined, undefined], ['safe', '0xaa'], ['finalized', '0xaa'], ['0x0', '0x0'], ['0x1506209', '0x1506209'],
  ['0', '0x0'], ['171', '0xab'], ['9007199254740993', '0x20000000000001']
]) {
  test(`CLI reads the token at ${input ?? 'the current height'} over HTTP`, async t => {
    const calls = [];
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const {method, params, id} = JSON.parse(Buffer.concat(chunks));
      calls.push([method, params]);
      res.end(JSON.stringify({id, jsonrpc: '2.0', result: results[method]}));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const child = spawn(process.execPath, input === undefined ? ['src/cli.js'] : ['src/cli.js', 'testnet', input], {
      env: {...process.env, KITE_EXPECTED_BYTECODE_SHA256: 'f3df0a62b10f205b0f29768aa3d69e777154caaa179f64aabb0a4899c666b017', KITE_RPC_URL: 'http://127.0.0.1:' + server.address().port}
    });
    let output = '';
    child.stdout.on('data', chunk => output += chunk);
    const [status] = await once(child, 'close');
    assert.equal(status, 0);
    const token = '0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A';
    const tagged = ['safe', 'finalized'].includes(input);
    assert.deepEqual(JSON.parse(output), {network:'testnet', chainId:2368, ...(tagged ? {blockHash, blockTag: input} : {}), block:height ?? '0xab', token, decimals:18, bytecodeBytes:2,
      bytecodeSha256:'f3df0a62b10f205b0f29768aa3d69e777154caaa179f64aabb0a4899c666b017'});
    assert.deepEqual(calls, [
      ['eth_chainId', []], ...(height === undefined ? [['eth_blockNumber', []]] : []),
      ...(['safe', 'finalized'].includes(input) ? [['eth_getBlockByNumber', [input, false]]] : []),
      ['eth_getCode', [token, height ?? '0xab']],
      ['eth_call', [{to:token, data:'0x313ce567'}, height ?? '0xab']],
      ...(tagged ? [['eth_getBlockByNumber', [height, false]]] : [])
    ]);
  });
}

test('invalid historical height is rejected before an RPC request', async () => {
  for (const height of ['', '-1', '0x00', 'latest', '0xgg']) {
    await assert.rejects(checkSettlement('testnet', () => assert.fail('unexpected RPC'), height), /hex quantity/);
  }
});

test('fingerprints raw bytecode independently of hex case and code length', async () => {
  const report = code => checkSettlement('testnet', method => method === 'eth_getCode' ? code : results[method]);
  const first = await report('0x60ab');
  const same = await report('0x60AB');
  const changed = await report('0x60ac');
  assert.equal(first.bytecodeSha256, same.bytecodeSha256);
  assert.equal(first.bytecodeBytes, changed.bytecodeBytes);
  assert.notEqual(first.bytecodeSha256, changed.bytecodeSha256);
});

test('compares configured fingerprints against the observed code', async () => {
  const rpc = method => results[method];
  const observed = await checkSettlement('testnet', rpc);
  assert.deepEqual(await checkSettlement('testnet', rpc, undefined, observed.bytecodeSha256.toUpperCase()), observed);
  await assert.rejects(checkSettlement('testnet', rpc, undefined, '0'.repeat(64)), /mismatch on testnet at block 0xab/);
});

test('malformed expected fingerprint fails before any RPC requests', async () => {
  for (const pin of ['', '0x' + 'a'.repeat(64), 'z'.repeat(64)]) {
    await assert.rejects(checkSettlement('testnet', () => assert.fail('unexpected RPC'), undefined, pin), /64 hex digits/);
  }
  const child = spawnSync(process.execPath, ['src/cli.js'], {
    env: {...process.env, KITE_EXPECTED_BYTECODE_SHA256: 'bad', KITE_RPC_URL: 'http://127.0.0.1:1'},
    encoding: 'utf8'
  });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /64 hex digits/);
  assert.equal(child.stdout, '');
});

test('CLI rejects ambiguous and fractional block numbers', () => {
  for (const input of ['01', '1.5', '-10', '1e3']) {
    const child = spawnSync(process.execPath, ['src/cli.js', 'testnet', input], {encoding: 'utf8'});
    assert.equal(child.status, 2);
    assert.match(child.stderr, /Usage/);
  }
});

test('reports a code mismatch before querying decimals on the unexpected contract', async () => {
  const methods = [];
  const rpc = method => {
    methods.push(method);
    if (method === 'eth_call') throw new Error('decimals() unavailable');
    return results[method];
  };
  await assert.rejects(checkSettlement('testnet', rpc, '0xab', '0'.repeat(64)), /SHA-256 mismatch/);
  assert.deepEqual(methods, ['eth_chainId', 'eth_getCode']);
});

test('both help flags print usage before loading RPC configuration', () => {
  for (const flag of ['--help', '-h']) {
    const result = spawnSync(process.execPath, ['src/cli.js', flag], {
      encoding: 'utf8', env: {...process.env, KITE_RPC_URL: 'invalid URL'},
    });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /KITE_EXPECTED_BYTECODE_SHA256/);
    assert.match(result.stdout, /decimal-or-hex-block-height/);
  }
});

test('unavailable finality data fails before asset reads', async () => {
  for (const header of [null, {}, {number: '0x00'}]) {
    const rpc = method => {
      if (method === 'eth_chainId') return results.eth_chainId;
      assert.equal(method, 'eth_getBlockByNumber');
      return header;
    };
    await assert.rejects(checkSettlement('testnet', rpc, 'finalized'), /no usable finalized block/);
  }
});

test('rejects a tagged report when the resolved height changes hash or disappears', async () => {
  for (const changed of [null, {number: '0xaa', hash: '0x' + 'cd'.repeat(32)}]) {
    const rpc = (method, params) => method === 'eth_getBlockByNumber' && params[0] === '0xaa'
      ? changed : results[method];
    await assert.rejects(checkSettlement('testnet', rpc, 'safe'), /Could not confirm safe block/);
  }
});

test('replays a saved block and confirms its header after asset reads', async () => {
  const calls = [];
  const rpc = (method, params) => { calls.push([method, params]); return results[method]; };
  const report = await checkSettlement('testnet', rpc, '0xaa', undefined, blockHash.toUpperCase());
  assert.equal(report.blockHash, blockHash);
  assert.equal(report.blockTag, undefined);
  assert.deepEqual(calls.filter(([method]) => method === 'eth_getBlockByNumber'),
    Array(2).fill(['eth_getBlockByNumber', ['0xaa', false]]));
});

test('refuses a different saved height or hash before reading assets', async () => {
  for (const [height, hash] of [['0xab', blockHash], ['0xaa', '0x' + '01'.repeat(32)]]) {
    const rpc = method => {
      assert.ok(['eth_chainId', 'eth_getBlockByNumber'].includes(method));
      return results[method];
    };
    await assert.rejects(checkSettlement('testnet', rpc, height, undefined, hash), /Saved block does not match/);
  }
});

test('requires a numeric height and a complete hash before replay', async () => {
  const rpc = () => assert.fail('unexpected RPC');
  for (const height of [undefined, 'safe']) {
    await assert.rejects(checkSettlement('testnet', rpc, height, undefined, blockHash), /numeric block height/);
  }
  await assert.rejects(checkSettlement('testnet', rpc, '0xaa', undefined, '0x12'), /64 hex digits/);
});

test('CLI selects the network endpoint and honors a per-run override', async t => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const {id} = JSON.parse(Buffer.concat(chunks));
    requests.push(req.url);
    res.end(JSON.stringify({jsonrpc: '2.0', id, result: '0x0'}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  const env = {...process.env, KITE_TESTNET_RPC_URL: url + '/test', KITE_MAINNET_RPC_URL: url + '/main'};
  delete env.KITE_RPC_URL;
  for (const [network, override] of [['mainnet', false], ['testnet', false], ['testnet', true]]) {
    const child = spawn(process.execPath, ['src/cli.js', network], {
      env: override ? {...env, KITE_RPC_URL: url + '/override'} : env
    });
    assert.equal((await once(child, 'close'))[0], 1);
  }
  assert.deepEqual(requests, ['/main', '/test', '/override']);
});
