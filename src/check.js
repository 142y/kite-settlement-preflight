import {createHash} from 'node:crypto';

export const networks = {
  testnet: {chainId: 2368, token: '0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A', decimals: 18, rpc: 'https://rpc-testnet.gokite.ai'},
  mainnet: {chainId: 2366, token: '0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e', decimals: 6, rpc: 'https://rpc.gokite.ai'}
};

export function isHexQuantity(value) {
  return typeof value === 'string' && /^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value);
}

export function isFinalityTag(value) {
  return value === 'safe' || value === 'finalized';
}

function quantity(value) {
  if (!isHexQuantity(value)) {
    throw new Error('RPC returned an invalid hex quantity');
  }
  return BigInt(value);
}

export async function checkSettlement(network, rpc, height, expectedSha256, expectedBlockHash) {
  const {chainId, token, decimals} = networks[network];
  if (height !== undefined && !isFinalityTag(height)) quantity(height);
  if (expectedSha256 !== undefined &&
      (typeof expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedSha256))) {
    throw new Error('Expected bytecode SHA-256 must contain 64 hex digits');
  }
  if (expectedBlockHash !== undefined) {
    if (typeof expectedBlockHash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(expectedBlockHash)) {
      throw new Error('Expected block hash must be 0x followed by 64 hex digits');
    }
    if (!isHexQuantity(height)) throw new Error('A saved block hash requires a numeric block height');
  }
  const actualChain = quantity(await rpc('eth_chainId', []));
  if (actualChain !== BigInt(chainId)) throw new Error(`Expected chain ${chainId}, received ${actualChain}`);
  let block = height;
  let blockHash;
  if (isFinalityTag(height) || expectedBlockHash !== undefined) {
    const header = await rpc('eth_getBlockByNumber', [height, false]);
    if (!isHexQuantity(header?.number)) throw new Error(`RPC returned no usable ${height} block height`);
    if (typeof header.hash !== 'string' || !/^0x[0-9a-f]{64}$/i.test(header.hash)) {
      throw new Error(`RPC returned no usable ${height} block hash`);
    }
    blockHash = header.hash.toLowerCase();
    if (expectedBlockHash !== undefined &&
        (BigInt(header.number) !== BigInt(height) || blockHash !== expectedBlockHash.toLowerCase())) {
      throw new Error(`Saved block does not match the provider header at ${height}`);
    }
    block = header.number;
  } else if (height === undefined) {
    block = await rpc('eth_blockNumber', []);
  }
  quantity(block);
  const code = await rpc('eth_getCode', [token, block]);
  if (code === '0x') {
    throw new Error(`No token bytecode at ${token} on ${network} at block ${block}. Check the address and deployment height.`);
  }
  if (typeof code !== 'string' || !/^0x(?:[0-9a-f]{2})+$/i.test(code)) {
    throw new Error(`Malformed eth_getCode result for ${token} at block ${block}: expected hex-encoded bytes`);
  }
  const bytecode = Buffer.from(code.slice(2), 'hex');
  const bytecodeSha256 = createHash('sha256').update(bytecode).digest('hex');
  if (expectedSha256 !== undefined && bytecodeSha256 !== expectedSha256.toLowerCase()) {
    throw new Error(`Bytecode SHA-256 mismatch on ${network} at block ${block}: expected ${expectedSha256}, received ${bytecodeSha256}`);
  }
  const result = await rpc('eth_call', [{to: token, data: '0x313ce567'}, block]);
  if (typeof result !== 'string' || !/^0x[0-9a-f]{64}$/i.test(result)) throw new Error('Malformed decimals() response');
  if (BigInt(result) !== BigInt(decimals)) throw new Error(`Expected ${decimals} decimals, received ${BigInt(result)}`);
  const report = {network, chainId, block, token, decimals, bytecodeBytes: bytecode.length, bytecodeSha256};
  if (blockHash) {
    const confirmed = await rpc('eth_getBlockByNumber', [block, false]);
    if (!isHexQuantity(confirmed?.number) || BigInt(confirmed.number) !== BigInt(block) ||
        typeof confirmed.hash !== 'string' || confirmed.hash.toLowerCase() !== blockHash) {
      throw new Error(`Could not confirm ${height} block ${block} after asset reads. Retry the check.`);
    }
    report.blockHash = blockHash;
    if (isFinalityTag(height)) report.blockTag = height;
  }
  return report;
}
