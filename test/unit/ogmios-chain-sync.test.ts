/**
 * OgmiosBackend.openChainSync + mapOgmiosBlock/mapOgmiosTx: the chain-sync factory is mocked and
 * its message handlers driven with fixture payloads (mapping, ordering, tip, skip and error paths).
 */

/** The one logger every module of this file gets. */
const log = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }));
vi.mock('@sap/cds', () => {
  const cdsMock = {
  log: vi.fn(() => log),
};
  return { default: cdsMock, ...cdsMock };
});

type Handlers = {
  rollForward: (r: { block: unknown; tip: unknown }, next: () => void) => Promise<void>;
  rollBackward: (r: { point: unknown; tip?: unknown }, next: () => void) => Promise<void>;
};
// Captured by the vi.mock factory below, which is hoisted above all
// statements — so the object itself must be hoisted too.
const captured: {
  handlers?: Handlers;
  opts?: { sequential?: boolean };
  points?: unknown[];
  inFlight?: number;
  contextError?: (err: Error) => void;
  contextClose?: (code: number, reason: Buffer) => void;
  socket: { readyState: number; OPEN: number; CLOSED: number; terminate: Mock; close: Mock };
  resume: Mock;
  shutdown: Mock;
} = vi.hoisted(() => ({
  socket: { readyState: 1, OPEN: 1, CLOSED: 3, terminate: vi.fn(), close: vi.fn() },
  resume: vi.fn(),
  shutdown: vi.fn(),
}));

vi.mock('@cardano-ogmios/client', () => ({
  // the frame guard wraps this on every openChainSync; these tests drive the message
  // handlers directly, so a plain parser is enough to stand in for it
  safeJSON: { parse: (raw: unknown) => JSON.parse(String(raw)) },
  createInteractionContext: vi.fn(async (
    onError: (err: Error) => void,
    onClose: (code: number, reason: Buffer) => void,
  ) => {
    captured.contextError = onError;
    captured.contextClose = onClose;
    return { socket: captured.socket };
  }),
  createLedgerStateQueryClient: vi.fn(),
  createTransactionSubmissionClient: vi.fn(),
  createChainSynchronizationClient: vi.fn(async (_ctx: unknown, handlers: Handlers, opts: { sequential?: boolean }) => {
    captured.handlers = handlers;
    captured.opts = opts;
    return {
      resume: captured.resume,
      shutdown: captured.shutdown,
    };
  }),
}));

import type { Mock } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createChainSynchronizationClient } from '@cardano-ogmios/client';
import { OgmiosBackend } from '../../srv/blockchain/backends/ogmios-backend';
import type { ChainSyncCallbacks, ChainPoint } from '../../srv/blockchain/backends/cardano-backend';
import type { BlockData, Transaction } from '../../srv/utils/types';
import { ProviderUnavailableError } from '../../srv/utils/errors';

const NETWORK = 'preview' as const;
const OGMIOS_URL = 'ws://localhost:1337';

/** Minimal Ogmios Praos block fixture (Conway era). */
function praosBlock(over: Record<string, unknown> = {}) {
  return {
    type: 'praos',
    era: 'conway',
    id: 'a'.repeat(64),
    ancestor: 'b'.repeat(64),
    height: 100,
    slot: 5000,
    size: { bytes: 1234 },
    issuer: { verificationKey: 'bf55661898d4b7c66caf7106c4e45caacd8f51265cf0dc61dabf6dd12fb5d952' },
    transactions: [
      {
        id: 'c'.repeat(64),
        spends: 'inputs',
        inputs: [{ transaction: { id: 'd'.repeat(64) }, index: 1 }],
        outputs: [
          {
            address: 'addr_test1xyz',
            value: { ada: { lovelace: 2_000_000n }, ['p'.repeat(56)]: { '746f6b656e': 5n } },
            datum: 'd87980',
          },
        ],
        fee: { ada: { lovelace: 170_000n } },
        metadata: { labels: { '721': { json: { name: 'nft' } } } },
      },
    ],
    ...over,
  };
}

/** Open a stream with recording callbacks and return everything needed to drive it. */
async function openStream(cbOverrides: Partial<ChainSyncCallbacks> = {}, timeoutMs = 5000) {
  const backend = new OgmiosBackend(NETWORK, timeoutMs, OGMIOS_URL);
  const rolled: { block: BlockData; txs: Transaction[]; tip?: ChainPoint }[] = [];
  const rolledBack: (ChainPoint | 'origin')[] = [];
  const errors: unknown[] = [];
  const callbacks: ChainSyncCallbacks = {
    rollForward: async (block, txs, tip) => { rolled.push({ block, txs, tip }); },
    rollBackward: async (point) => { rolledBack.push(point); },
    onError: async (err) => { errors.push(err); },
    ...cbOverrides,
  };
  const handle = await backend.openChainSync([{ slot: 4000, hash: 'e'.repeat(64) }], callbacks);
  return { backend, handle, rolled, rolledBack, errors };
}

describe('OgmiosBackend.openChainSync', () => {
  beforeEach(() => {
    captured.handlers = undefined;
    captured.opts = undefined;
    captured.points = undefined;
    captured.inFlight = undefined;
    captured.contextError = undefined;
    captured.contextClose = undefined;
    captured.socket.readyState = 1;
    captured.socket.terminate.mockClear();
    captured.socket.close.mockClear();
    captured.resume.mockReset().mockImplementation(async (points: unknown[], inFlight: number) => {
      captured.points = points;
      captured.inFlight = inFlight;
    });
    captured.shutdown.mockReset().mockResolvedValue(undefined);
    vi.mocked(createChainSynchronizationClient).mockClear();
  });

  it('resumes sequentially from the given intersection point with inFlight=1', async () => {
    await openStream();
    expect(captured.opts).toEqual({ sequential: true });
    expect(captured.points).toEqual([{ slot: 4000, id: 'e'.repeat(64) }]);
    expect(captured.inFlight).toBe(1);
  });

  it("resumes from ['origin'] when asked to sync from genesis", async () => {
    const backend = new OgmiosBackend(NETWORK, 5000, OGMIOS_URL);
    await backend.openChainSync('origin', { rollForward: async () => {}, rollBackward: async () => {} });
    expect(captured.points).toEqual(['origin']);
  });

  it('forwards every candidate intersection point, newest first', async () => {
    // The ladder is what lets the node intersect at the last common block after a
    // reorg we slept through, instead of failing the stream outright.
    const backend = new OgmiosBackend(NETWORK, 5000, OGMIOS_URL);
    await backend.openChainSync([
      { slot: 4000, hash: 'a'.repeat(64) },
      { slot: 3999, hash: 'b'.repeat(64) },
      { slot: 3996, hash: 'c'.repeat(64) },
    ], { rollForward: async () => {}, rollBackward: async () => {} });

    expect(captured.points).toEqual([
      { slot: 4000, id: 'a'.repeat(64) },
      { slot: 3999, id: 'b'.repeat(64) },
      { slot: 3996, id: 'c'.repeat(64) },
    ]);
  });

  describe('size and deposit of a transaction', () => {
    const mapped = async (over: Record<string, unknown>) => {
      const { rolled } = await openStream();
      const base = praosBlock().transactions[0];
      await captured.handlers!.rollForward(
        { block: praosBlock({ transactions: [{ ...base, ...over }] }), tip: { slot: 6000, id: 'f'.repeat(64), height: 120 } }, vi.fn());
      return rolled[0].txs[0];
    };
    const registration = { type: 'stakeCredentialRegistration', credential: 'ab'.repeat(28), from: 'verificationKey', deposit: { ada: { lovelace: 2_000_000n } } };

    it('has no size without the bytes, and their length with them', async () => {
      expect((await mapped({})).size).toBeNull();
      expect((await mapped({ cbor: '84a40081' })).size).toBe(4);
    });

    it('reports deposit 0 when nothing in it can move a deposit', async () => {
      expect((await mapped({})).deposit).toBe('0');
    });

    it('leaves the deposit open with a certificate or a proposal', async () => {
      expect((await mapped({ certificates: [registration] })).deposit).toBeNull();
      expect((await mapped({ proposals: [{}] })).deposit).toBeNull();
    });

    it('reports deposit 0 for a failed script phase, where no certificate applies', async () => {
      const failed = await mapped({ spends: 'collaterals', certificates: [registration], collaterals: [{ transaction: { id: 'd'.repeat(64) }, index: 1 }] });
      expect(failed.deposit).toBe('0');
    });

    it('carries certificates and withdrawals only when the script phase passed', async () => {
      const body = { certificates: [registration], withdrawals: { stake_test1uz4wh2a2h2a2h2a2h2a2h2a2h2a2h2a2h2a2h2a2h2a2h2s5lyzfk: { ada: { lovelace: 7n } } } };
      const applied = await mapped(body);
      expect(applied.certificates).toHaveLength(1);
      expect(applied.withdrawals).toEqual([{ stakeAddress: 'stake_test1uz4wh2a2h2a2h2a2h2a2h2a2h2a2h2a2h2a2h2a2h2a2h2s5lyzfk', amount: '7' }]);
      const failed = await mapped({ ...body, spends: 'collaterals', collaterals: [{ transaction: { id: 'd'.repeat(64) }, index: 1 }] });
      expect(failed.certificates).toEqual([]);
      expect(failed.withdrawals).toEqual([]);
    });

    it('carries the treasury donation', async () => {
      expect((await mapped({ treasury: { donation: { ada: { lovelace: 5_000_000n } } } })).treasuryDonation).toBe('5000000');
      expect((await mapped({})).treasuryDonation).toBeNull();
    });
  });

  it('maps a praos block to BlockData + Transactions and requests the next block', async () => {
    const { rolled } = await openStream();
    const next = vi.fn();
    await captured.handlers!.rollForward({ block: praosBlock(), tip: { slot: 6000, id: 'f'.repeat(64), height: 120 } }, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(rolled).toHaveLength(1);

    const { block, txs, tip } = rolled[0];
    expect(block).toMatchObject({
      hash: 'a'.repeat(64),
      height: 100,
      slot: 5000,
      slotLeader: 'pool1p0mrcmu9qn0x6nk4eunj0p8qy3tryv370a96u9su2l6jwkytnru', // blake2b-224 of the issuer key
      size: 1234,
      txCount: 1,
      fees: '170000', // sum of per-tx fees
    });
    expect(typeof block.time).toBe('number');
    expect(typeof block.epoch).toBe('number');
    expect(typeof block.epochSlot).toBe('number');

    expect(tip).toEqual({ slot: 6000, hash: 'f'.repeat(64), height: 120 });

    expect(txs).toHaveLength(1);
    const tx = txs[0];
    expect(tx).toMatchObject({
      hash: 'c'.repeat(64),
      blockHash: 'a'.repeat(64),
      blockHeight: 100,
      slot: 5000,
      index: 0,
      fee: '170000',
      deposit: '0',
    });
    // inputs are bare references — resolved later by the indexer (resolveInputs)
    expect(tx.inputs).toEqual([{ address: '', amount: [], txHash: 'd'.repeat(64), outputIndex: 1 }]);
    // outputs carry lovelace + native assets via convertOgmiosValue
    expect(tx.outputs[0].address).toBe('addr_test1xyz');
    expect(tx.outputs[0].amount).toEqual(expect.arrayContaining([
      { unit: 'lovelace', quantity: '2000000' },
      { unit: `${'p'.repeat(56)}746f6b656e`, quantity: '5' },
    ]));
    expect(tx.outputs[0].inlineDatum).toBe('d87980');
    expect(tx.outputs[0].referenceScriptHash).toBeNull();
    // metadata labels mapped
    expect(tx.metadata).toEqual([{ txHash: 'c'.repeat(64), label: '721', json: { name: 'nft' }, incomplete: true }]);
  });

  describe('metadata labels', () => {
    const mapped = async (labels: Record<string, { json?: unknown; cbor?: string }>) => {
      const { rolled } = await openStream();
      const base = praosBlock().transactions[0];
      await captured.handlers!.rollForward(
        { block: praosBlock({ transactions: [{ ...base, metadata: { labels } }] }), tip: 'origin' }, vi.fn());
      return rolled[0].txs[0].metadata;
    };
    const warnings = (): string[] => log.warn.mock.calls.map((c) => String(c[0]));
    // {"v": 1, "hash": h'c8c8'}: the JSON of Ogmios leaves the byte string out
    const withBytes = 'a26176016468617368' + '42c8c8';
    beforeEach(() => { log.warn.mockClear(); });

    it('reads a label from its CBOR, with the byte strings its JSON lacks', async () => {
      expect(await mapped({ '1155': { json: { v: 1 }, cbor: withBytes } })).toEqual([
        { txHash: 'c'.repeat(64), label: '1155', json: { v: 1, hash: '0xc8c8' } },
      ]);
      expect(warnings()).toEqual([]);
    });

    it('reads a label that has no JSON at all', async () => {
      expect(await mapped({ '7': { cbor: '42c8c8' } })).toEqual([{ txHash: 'c'.repeat(64), label: '7', json: '0xc8c8' }]);
    });

    it('marks a label without CBOR as incomplete and names the Ogmios flag once', async () => {
      expect(await mapped({ '1': { json: { v: 1 } }, '2': { json: 'two' } })).toEqual([
        { txHash: 'c'.repeat(64), label: '1', json: { v: 1 }, incomplete: true },
        { txHash: 'c'.repeat(64), label: '2', json: 'two', incomplete: true },
      ]);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain('--include-metadata-cbor');
    });

    it('keeps the JSON of Ogmios when the CBOR cannot be read', async () => {
      expect(await mapped({ '1': { json: { v: 1 }, cbor: 'f5' } })).toEqual([
        { txHash: 'c'.repeat(64), label: '1', json: { v: 1 }, incomplete: true },
      ]);
      expect(warnings()[0]).toContain('cannot be read from its CBOR');
    });
  });

  it('hashes an output reference script', async () => {
    const { rolled } = await openStream();
    const block = praosBlock();
    (block.transactions as Array<{ outputs: Array<Record<string, unknown>> }>)[0].outputs[0].script =
      { language: 'native', json: {}, cbor: '830301818200581cc1baff904af9856e688bd19fc0cdb723c34a3cef8e1caf42f8ef265d' };
    await captured.handlers!.rollForward({ block, tip: 'origin' }, vi.fn());

    expect(rolled[0].txs[0].outputs[0].referenceScriptHash).toBe('bfa7584bb6fca4ba58a9b7a5acb7ed046b0bfeab1c737651c447dc5c');
  });

  it('returns undefined metadata (not []) for metadata-less transactions', async () => {
    const { rolled } = await openStream();
    const block = praosBlock();
    delete (block.transactions as Array<Record<string, unknown>>)[0].metadata;
    await captured.handlers!.rollForward({ block, tip: 'origin' }, vi.fn());
    expect(rolled[0].txs[0].metadata).toBeUndefined();
  });

  it('maps collateral and reference declarations on a successful transaction', async () => {
    const { rolled } = await openStream();
    const block = praosBlock();
    const tx = (block.transactions as Array<Record<string, unknown>>)[0];
    tx.collaterals = [{ transaction: { id: '1'.repeat(64) }, index: 2 }];
    tx.references = [{ transaction: { id: '2'.repeat(64) }, index: 3 }];
    tx.collateralReturn = {
      address: 'addr_test1ignored',
      value: { ada: { lovelace: 1_000_000n } },
    };

    await captured.handlers!.rollForward({ block, tip: 'origin' }, vi.fn());

    expect(rolled[0].txs[0].inputs).toEqual([
      { address: '', amount: [], txHash: 'd'.repeat(64), outputIndex: 1 },
      { address: '', amount: [], txHash: '1'.repeat(64), outputIndex: 2, isCollateral: true },
      { address: '', amount: [], txHash: '2'.repeat(64), outputIndex: 3, isReference: true },
    ]);
    expect(rolled[0].txs[0].outputs).toHaveLength(1);
    expect(rolled[0].txs[0].outputs[0].isCollateral).toBe(false);
  });

  it('uses only consumed collaterals and collateral return when spends=collaterals', async () => {
    const { rolled } = await openStream();
    const block = praosBlock();
    const tx = (block.transactions as Array<Record<string, unknown>>)[0];
    tx.spends = 'collaterals';
    tx.collaterals = [{ transaction: { id: '1'.repeat(64) }, index: 2 }];
    tx.references = [{ transaction: { id: '2'.repeat(64) }, index: 3 }];
    tx.collateralReturn = {
      address: 'addr_test1return',
      value: { ada: { lovelace: 1_500_000n } },
      datumHash: '3'.repeat(64),
    };

    await captured.handlers!.rollForward({ block, tip: 'origin' }, vi.fn());

    const mapped = rolled[0].txs[0];
    // The declared regular input/output are phantom ledger effects on phase-2 failure.
    expect(mapped.inputs).toEqual([
      { address: '', amount: [], txHash: '1'.repeat(64), outputIndex: 2, isCollateral: true },
      { address: '', amount: [], txHash: '2'.repeat(64), outputIndex: 3, isReference: true },
    ]);
    expect(mapped.outputs).toEqual([expect.objectContaining({
      address: 'addr_test1return',
      amount: [{ unit: 'lovelace', quantity: '1500000' }],
      // Collateral return follows the one declared regular output in UTxO indexing.
      outputIndex: 1,
      dataHash: '3'.repeat(64),
      isCollateral: true,
    })]);
  });

  it('charges the declared total_collateral, not the body fee, when spends=collaterals', async () => {
    const { rolled } = await openStream();
    const block = praosBlock();
    const tx = (block.transactions as Array<Record<string, unknown>>)[0];
    tx.spends = 'collaterals';
    tx.collaterals = [{ transaction: { id: '1'.repeat(64) }, index: 2 }];
    tx.collateralReturn = { address: 'addr_test1return', value: { ada: { lovelace: 1_500_000n } } };
    tx.totalCollateral = { ada: { lovelace: 3_000_000n } };

    await captured.handlers!.rollForward({ block, tip: 'origin' }, vi.fn());

    const mapped = rolled[0].txs[0];
    // The ledger took the collateral; the body's 170_000 was never collected.
    expect(mapped.fee).toBe('3000000');
    expect(mapped.spendsCollaterals).toBe(true);
    expect(mapped.totalCollateral).toBe('3000000');
    expect(rolled[0].block.fees).toBe('3000000');
  });

  it('leaves the body fee for the indexer when a phase-2 failure declares no total_collateral', async () => {
    const { rolled } = await openStream();
    const block = praosBlock();
    const tx = (block.transactions as Array<Record<string, unknown>>)[0];
    tx.spends = 'collaterals';
    tx.collaterals = [{ transaction: { id: '1'.repeat(64) }, index: 2 }];

    await captured.handlers!.rollForward({ block, tip: 'origin' }, vi.fn());

    const mapped = rolled[0].txs[0];
    // Nothing better is known here — the collateral inputs are bare references at map time.
    expect(mapped.fee).toBe('170000');
    expect(mapped.spendsCollaterals).toBe(true);
    expect(mapped.totalCollateral).toBeNull();
  });

  it('keeps the declared fee on a successful transaction that only declares collateral', async () => {
    const { rolled } = await openStream();
    const block = praosBlock();
    const tx = (block.transactions as Array<Record<string, unknown>>)[0];
    tx.collaterals = [{ transaction: { id: '1'.repeat(64) }, index: 2 }];
    tx.totalCollateral = { ada: { lovelace: 3_000_000n } };

    await captured.handlers!.rollForward({ block, tip: 'origin' }, vi.fn());

    const mapped = rolled[0].txs[0];
    // Collateral is only declared here, never consumed — the fee is the fee.
    expect(mapped.fee).toBe('170000');
    expect(mapped.spendsCollaterals).toBe(false);
    expect(rolled[0].block.fees).toBe('170000');
  });

  it('passes tip=undefined when the node reports an origin tip', async () => {
    const { rolled } = await openStream();
    await captured.handlers!.rollForward({ block: praosBlock(), tip: 'origin' }, vi.fn());
    expect(rolled[0].tip).toBeUndefined();
  });

  it('skips non-praos (byron ebb/bft) blocks but still requests the next block', async () => {
    const { rolled } = await openStream();
    const next = vi.fn();
    await captured.handlers!.rollForward({ block: praosBlock({ type: 'ebb', transactions: undefined }), tip: 'origin' }, next);
    expect(rolled).toHaveLength(0);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it('maps rollBackward points and forwards origin as-is', async () => {
    const { rolledBack } = await openStream();
    const next = vi.fn();
    await captured.handlers!.rollBackward({ point: { slot: 4321, id: '9'.repeat(64) } }, next);
    await captured.handlers!.rollBackward({ point: 'origin' }, next);
    expect(rolledBack).toEqual([{ slot: 4321, hash: '9'.repeat(64) }, 'origin']);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it('routes a rollForward callback failure to onError WITHOUT requesting the next block (deterministic stop, no silent skip)', async () => {
    const { errors } = await openStream({
      rollForward: async () => { throw new Error('persist failed'); },
    });
    const next = vi.fn();
    await captured.handlers!.rollForward({ block: praosBlock(), tip: 'origin' }, next);
    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('persist failed');
    expect(next).not.toHaveBeenCalled();
  });

  it('routes a rollBackward callback failure to onError without advancing', async () => {
    const { errors } = await openStream({
      rollBackward: async () => { throw new Error('reorg failed'); },
    });
    const next = vi.fn();
    await captured.handlers!.rollBackward({ point: 'origin' }, next);
    expect(errors).toHaveLength(1);
    expect(next).not.toHaveBeenCalled();
  });

  it('routes an unexpected context error to onError and suppresses the following close duplicate', async () => {
    const { errors } = await openStream();
    captured.contextError!(new Error('socket exploded'));
    captured.contextClose!(1006, Buffer.from('abnormal closure'));
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(errors).toHaveLength(1);
    expect((errors[0] as Error).message).toBe('socket exploded');
  });

  it('routes an unexpected context close to onError', async () => {
    const { errors } = await openStream();
    captured.contextClose!(1006, Buffer.from('node restart'));
    await new Promise<void>(resolve => setImmediate(resolve));

    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({
      name: 'ChainSyncClosedError',
      statusCode: 503,
      message: expect.stringContaining('node restart'),
    });
    // still a ProviderUnavailableError for every caller that does not tell closes apart
    expect(errors[0]).toBeInstanceOf(ProviderUnavailableError);
  });

  it('cleans up the context when chain-sync client creation fails', async () => {
    vi.mocked(createChainSynchronizationClient).mockRejectedValueOnce(new Error('client open failed'));

    await expect(openStream()).rejects.toThrow('client open failed');
    expect(captured.socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('bounds a stalled resume and releases the socket', async () => {
    captured.resume.mockImplementationOnce(() => new Promise(() => undefined));

    await expect(openStream({}, 10)).rejects.toThrow(/timeout.*chainSync\/resume/i);
    expect(captured.shutdown).toHaveBeenCalledTimes(1);
    expect(captured.socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('close() shuts the chain-sync client down', async () => {
    const { handle, errors } = await openStream();
    await handle.close();
    // The library invokes this during shutdown; it must not look like an outage.
    captured.contextClose!(1000, Buffer.from('normal closure'));
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(captured.shutdown).toHaveBeenCalledTimes(1);
    expect(captured.socket.terminate).toHaveBeenCalledTimes(1);
    expect(errors).toEqual([]);
  });

  it('bounds a stalled close, force-releases the socket, and remains idempotent', async () => {
    const { handle } = await openStream({}, 10);
    captured.shutdown.mockImplementationOnce(() => new Promise(() => undefined));

    const first = handle.close();
    const second = handle.close();
    expect(second).toBe(first);
    await expect(first).rejects.toThrow(/timeout.*chainSync\/shutdown/i);
    expect(captured.shutdown).toHaveBeenCalledTimes(1);
    expect(captured.socket.terminate).toHaveBeenCalledTimes(1);
  });
});

describe('OgmiosBackend chain-sync — mint/burn field', () => {
  beforeEach(() => {
    captured.handlers = undefined;
    captured.opts = undefined;
  });

  const POLICY = 'p'.repeat(56);
  const NAME_HEX = '746f6b656e';

  it('maps the mint field with its sign preserved (negative = burn)', async () => {
    const { rolled } = await openStream();
    const block = praosBlock();
    const tx = (block.transactions as Array<Record<string, unknown>>)[0];
    tx.mint = { [POLICY]: { [NAME_HEX]: 1000n, '': -25n } };

    await captured.handlers!.rollForward({ block, tip: 'origin' }, vi.fn());

    expect(rolled[0].txs[0].mint).toEqual([
      { unit: `${POLICY}${NAME_HEX}`, quantity: '1000' },
      { unit: POLICY, quantity: '-25' },
    ]);
  });

  it('reports an empty mint (not undefined) for a transaction that mints nothing', async () => {
    const { rolled } = await openStream();

    await captured.handlers!.rollForward({ block: praosBlock(), tip: 'origin' }, vi.fn());

    // [] means "the source knows there was no mint" — undefined would make the indexer
    // fall back to the input/output delta, which chain-sync inputs cannot support
    expect(rolled[0].txs[0].mint).toEqual([]);
  });

  it('reports NO mint for a phase-2 failure — the declared mint is never applied', async () => {
    const { rolled } = await openStream();
    const block = praosBlock();
    const tx = (block.transactions as Array<Record<string, unknown>>)[0];
    tx.spends = 'collaterals';
    tx.mint = { [POLICY]: { [NAME_HEX]: 1000n } };

    await captured.handlers!.rollForward({ block, tip: 'origin' }, vi.fn());

    expect(rolled[0].txs[0].mint).toBeUndefined();
  });
});

describe('OgmiosBackend chain-sync — certificates and withdrawals (crawler.certificates)', () => {
  beforeEach(() => {
    captured.handlers = undefined;
    captured.opts = undefined;
  });

  const CRED = '9084d6174b028be3b346f5eb11e0a8bf889a7e464447f7973605c886';
  const DREP_HASH = 'bed9febc46ee63fa370bbc65446c067d61adcc46d8094e372694666b';
  const POOL = 'pool1knap9hldvhww0fjqew26sxkfjpj3c8tp8uuj7j3729lzqn9x70r';

  async function roll(certificates?: unknown[], withdrawals?: Record<string, unknown>) {
    const { rolled } = await openStream();
    const block = praosBlock();
    const tx = (block.transactions as Array<Record<string, unknown>>)[0];
    if (certificates) tx.certificates = certificates;
    if (withdrawals) tx.withdrawals = withdrawals;
    await captured.handlers!.rollForward({ block, tip: 'origin' }, vi.fn());
    return rolled[0].txs[0];
  }

  it('reports [] (known empty), never undefined, for a transaction without them', async () => {
    const tx = await roll();
    expect(tx.certificates).toEqual([]);
    expect(tx.withdrawals).toEqual([]);
  });

  it('re-encodes stake credentials as bech32 (preview → stake_test1…) and keeps the deposit', async () => {
    const tx = await roll([
      { type: 'stakeCredentialRegistration', credential: CRED, from: 'verificationKey', deposit: { ada: { lovelace: 2_000_000n } } },
      { type: 'stakeCredentialDeregistration', credential: CRED, from: 'verificationKey' },
    ]);
    expect(tx.certificates).toEqual([
      { certIndex: 0, kind: 'stake_registration', stakeAddress: expect.stringMatching(/^stake_test1/), deposit: '2000000' },
      { certIndex: 1, kind: 'stake_deregistration', stakeAddress: expect.stringMatching(/^stake_test1/), deposit: null },
    ]);
    // same credential → same reward account on both rows
    expect(tx.certificates![0].stakeAddress).toBe(tx.certificates![1].stakeAddress);
  });

  it('splits a Conway stake+vote delegation into pool_delegation + vote_delegation with ONE certIndex', async () => {
    const tx = await roll([
      {
        type: 'stakeDelegation', credential: CRED, from: 'verificationKey',
        stakePool: { id: POOL },
        delegateRepresentative: { type: 'registered', id: DREP_HASH, from: 'verificationKey' },
      },
    ]);
    expect(tx.certificates).toEqual([
      { certIndex: 0, kind: 'pool_delegation', stakeAddress: expect.stringMatching(/^stake_test1/), poolId: POOL },
      { certIndex: 0, kind: 'vote_delegation', stakeAddress: expect.stringMatching(/^stake_test1/), drepId: 'drep1y2ldnl4ugmhx873hpw7x23rvqe7krtwvgmvqjn3hy62xv6c8ashc0' },
    ]);
  });

  it('names the predefined DReps the way Koios does', async () => {
    const tx = await roll([
      { type: 'stakeDelegation', credential: CRED, from: 'verificationKey', delegateRepresentative: { type: 'abstain' } },
      { type: 'stakeDelegation', credential: CRED, from: 'script', delegateRepresentative: { type: 'noConfidence' } },
    ]);
    expect(tx.certificates!.map(c => c.drepId)).toEqual(['drep_always_abstain', 'drep_always_no_confidence']);
    // a script credential encodes to a different reward account than the key one
    expect(tx.certificates![0].stakeAddress).not.toBe(tx.certificates![1].stakeAddress);
  });

  it('maps pool and DRep lifecycle certificates, incl. the retirement epoch', async () => {
    const tx = await roll([
      { type: 'stakePoolRegistration', stakePool: { id: POOL, vrfVerificationKeyHash: 'x' } },
      { type: 'stakePoolRetirement', stakePool: { id: POOL, retirementEpoch: 321 } },
      { type: 'delegateRepresentativeRegistration', delegateRepresentative: { type: 'registered', id: DREP_HASH, from: 'script' }, deposit: { ada: { lovelace: 500_000_000n } } },
      { type: 'delegateRepresentativeUpdate', delegateRepresentative: { type: 'registered', id: DREP_HASH, from: 'verificationKey' } },
      { type: 'delegateRepresentativeRetirement', delegateRepresentative: { type: 'registered', id: DREP_HASH, from: 'verificationKey' }, deposit: { ada: { lovelace: 500_000_000n } } },
    ]);
    expect(tx.certificates).toEqual([
      { certIndex: 0, kind: 'pool_registration', poolId: POOL },
      { certIndex: 1, kind: 'pool_retirement', poolId: POOL, epoch: 321 },
      { certIndex: 2, kind: 'drep_registration', drepId: expect.stringMatching(/^drep1/), deposit: '500000000' },
      { certIndex: 3, kind: 'drep_update', drepId: 'drep1y2ldnl4ugmhx873hpw7x23rvqe7krtwvgmvqjn3hy62xv6c8ashc0' },
      { certIndex: 4, kind: 'drep_retirement', drepId: 'drep1y2ldnl4ugmhx873hpw7x23rvqe7krtwvgmvqjn3hy62xv6c8ashc0', deposit: '500000000' },
    ]);
    // script DRep (0x23 header) ≠ key DRep (0x22) for the same hash
    expect(tx.certificates![2].drepId).not.toBe(tx.certificates![3].drepId);
  });

  it('passes an unknown certificate type through as the raw kind instead of dropping it', async () => {
    const tx = await roll([
      { type: 'constitutionalCommitteeDelegation', member: {}, delegate: {} },
      { type: 'somethingNewFromTheNextEra', foo: 1 },
    ]);
    expect(tx.certificates).toEqual([
      { certIndex: 0, kind: 'committee_hot_auth' },
      { certIndex: 1, kind: 'somethingNewFromTheNextEra' },
    ]);
  });

  it('maps the withdrawals record (reward account → lovelace)', async () => {
    const tx = await roll(undefined, {
      stake_test1uqehkck0lajq8gr28t9uxnuvgcqrc6070x3k9r8048z8y5gssrtvn: { ada: { lovelace: 123_456n } },
    });
    expect(tx.withdrawals).toEqual([
      { stakeAddress: 'stake_test1uqehkck0lajq8gr28t9uxnuvgcqrc6070x3k9r8048z8y5gssrtvn', amount: '123456' },
    ]);
  });
});

describe('OgmiosBackend chain-sync — redeemers', () => {
  beforeEach(() => {
    captured.handlers = undefined;
    captured.opts = undefined;
  });

  const P1 = '1'.repeat(56), P2 = '2'.repeat(56);

  it('reports [] for a transaction without redeemers', async () => {
    const { rolled } = await openStream();
    await captured.handlers!.rollForward({ block: praosBlock(), tip: 'origin' }, vi.fn());
    expect(rolled[0].txs[0].redeemers).toEqual([]);
  });

  it('names the redeemed input (sorted inputs) and the minted policy (sorted policies)', async () => {
    const { rolled } = await openStream();
    const block = praosBlock();
    const tx = (block.transactions as Array<Record<string, unknown>>)[0];
    // body order differs from the ledger's sorted order the redeemer index points into
    tx.inputs = [
      { transaction: { id: 'f'.repeat(64) }, index: 0 },
      { transaction: { id: 'e'.repeat(64) }, index: 2 },
      { transaction: { id: 'e'.repeat(64) }, index: 1 },
    ];
    tx.mint = { [P2]: { '': 1n }, [P1]: { '': -1n } };
    tx.redeemers = [
      { validator: { purpose: 'spend', index: 1 }, redeemer: 'd87980', executionUnits: { memory: 1200n, cpu: 3400000n } },
      { validator: { purpose: 'mint', index: 1 }, redeemer: 'd87a80', executionUnits: { memory: 10, cpu: 20 } },
      { validator: { purpose: 'withdraw', index: 0 }, redeemer: '00', executionUnits: { memory: 1, cpu: 2 } },
    ];
    await captured.handlers!.rollForward({ block, tip: 'origin' }, vi.fn());
    expect(rolled[0].txs[0].redeemers).toEqual([
      { purpose: 'spend', index: 1, data: 'd87980', mem: '1200', steps: '3400000', txHash: 'e'.repeat(64), outputIndex: 2, policyId: null },
      { purpose: 'mint', index: 1, data: 'd87a80', mem: '10', steps: '20', txHash: null, outputIndex: null, policyId: P2 },
      { purpose: 'withdraw', index: 0, data: '00', mem: '1', steps: '2', txHash: null, outputIndex: null, policyId: null },
    ]);
  });
});

describe('OgmiosBackend chain-sync — witness datums', () => {
  beforeEach(() => {
    captured.handlers = undefined;
    captured.opts = undefined;
  });

  it('reports [] for a transaction without datums', async () => {
    const { rolled } = await openStream();
    await captured.handlers!.rollForward({ block: praosBlock(), tip: 'origin' }, vi.fn());
    expect(rolled[0].txs[0].datums).toEqual([]);
  });

  it('maps the datums record (hash -> CBOR hex) byte for byte, also on a phase-2 failure', async () => {
    const { rolled } = await openStream();
    const block = praosBlock();
    const tx = (block.transactions as Array<Record<string, unknown>>)[0];
    tx.datums = { ['1'.repeat(64)]: 'd8799f182aff', ['2'.repeat(64)]: '9f01ff' };
    tx.spends = 'collaterals';
    await captured.handlers!.rollForward({ block, tip: 'origin' }, vi.fn());
    expect(rolled[0].txs[0].datums).toEqual([
      { hash: '1'.repeat(64), cbor: 'd8799f182aff' },
      { hash: '2'.repeat(64), cbor: '9f01ff' },
    ]);
  });
});

describe('OgmiosBackend chain-sync — nested transactions', () => {
  // A block of a Dijkstra test network: one transaction with one nested in it.
  const read = () => JSON.parse(readFileSync(path.join(__dirname, '../fixtures/dijkstra-block-3736.json'), 'utf8'));
  const OUTER = 'cf01f821ff7619467c9de1792f2a97e0e30740362f692757f9e1ff9943f6595d';
  const NESTED = 'cce2489582f350134344de4d5b6a8420526645348e3ebf91369af98fe2285487';

  async function roll(block: unknown) {
    const { rolled } = await openStream();
    await captured.handlers!.rollForward({ block, tip: 'origin' }, vi.fn());
    return rolled[0];
  }

  it('returns a nested transaction as its own, after the one around it', async () => {
    const block = read();
    block.transactions.push({ ...block.transactions[0], id: 'e'.repeat(64), subTransactions: undefined });
    const { block: header, txs } = await roll(block);

    expect(header.txCount).toBe(2);
    expect(txs.map((t) => [t.hash, t.index, t.position, t.parentTxHash])).toEqual([
      [OUTER, 0, 0, undefined], [NESTED, 0, 1, OUTER], ['e'.repeat(64), 1, 2, undefined],
    ]);
    expect(txs[1]).toMatchObject({ fee: '0', deposit: '0', spendsCollaterals: false, blockHeight: 3736, slot: 78280, certificates: [], credits: [] });
    expect(txs[1].inputs).toEqual([expect.objectContaining({ txHash: 'f5467e2d3db514463d35304be73acb1415eb4573102450c25f1d2d258adcb496', outputIndex: 0 })]);
    expect(txs[1].outputs[0].amount).toContainEqual({ unit: 'lovelace', quantity: '7000000' });
  });

  it('keeps the fee, the guard redeemer and the block fees of the outer transaction', async () => {
    const { block, txs } = await roll(read());
    expect(txs[0].fee).toBe('1072159');
    expect(block.fees).toBe('1072159');
    expect(txs[0].redeemers!.map((r) => r.purpose)).toEqual(['spend', 'withdraw', 'withdraw', 'withdraw', 'guard']);
  });

  it('leaves nested transactions out when the script phase of the outer one failed', async () => {
    const block = read();
    block.transactions[0].spends = 'collaterals';
    const { block: header, txs } = await roll(block);
    expect(header.txCount).toBe(1);
    expect(txs.map((t) => t.hash)).toEqual([OUTER]);
  });

  it('maps payments into reward accounts, none after a failed script phase', async () => {
    const account = 'stake_test1uqm508u85x77376930v56pkrd5fzyvsk28dns8fcjl6d7gg6zrhrr';
    const block = read();
    block.transactions[0].credits = { [account]: { ada: { lovelace: 50000000 } } };
    expect((await roll(block)).txs[0].credits).toEqual([{ stakeAddress: account, amount: '50000000' }]);
    block.transactions[0].spends = 'collaterals';
    expect((await roll(block)).txs[0].credits).toEqual([]);
  });
});
