// Reference reads from public Koios for the live preview scripts. KOIOS_API_KEY is optional.

export interface RefBlock { hash: string; slot: number; height: number; txCount: number }

export function koiosUrl(network: string): string {
  return network === 'mainnet' ? 'https://api.koios.rest/api/v1' : `https://${network}.koios.rest/api/v1`;
}

async function koios<T>(network: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (process.env.KOIOS_API_KEY) headers.Authorization = `Bearer ${process.env.KOIOS_API_KEY}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${koiosUrl(network)}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`koios ${path} → ${res.status}`);
  return res.json() as Promise<T>;
}

export async function tipHeight(network: string): Promise<number> {
  const [tip] = await koios<Array<{ block_no: number }>>(network, '/tip');
  return Number(tip.block_no);
}

export async function blockAt(network: string, height: number): Promise<RefBlock> {
  const [b] = await koios<Array<{ hash: string; abs_slot: number; block_height: number; tx_count: number }>>(
    network, `/blocks?block_height=eq.${height}&select=hash,abs_slot,block_height,tx_count`);
  if (!b) throw new Error(`koios knows no block at height ${height}`);
  return { hash: b.hash, slot: Number(b.abs_slot), height: Number(b.block_height), txCount: Number(b.tx_count) };
}

/** Lovelace at the address; 0 for an address Koios has never seen. */
export async function lovelaceAt(network: string, address: string): Promise<bigint> {
  const rows = await koios<Array<{ balance?: string }>>(network, '/address_info', { _addresses: [address] });
  return BigInt(rows[0]?.balance ?? '0');
}
