import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import type pg from 'pg';

/**
 * Coffre des identifiants : chaque secret est chiffré en AES-256-GCM
 * avec la clé maîtresse du client (MASTER_KEY), jamais stocké en clair.
 */
export class Vault {
  private readonly key: Buffer;

  constructor(
    private readonly pool: pg.Pool,
    masterKeyHex: string,
  ) {
    if (!/^[0-9a-fA-F]{64}$/.test(masterKeyHex)) {
      throw new Error('La clé maîtresse doit contenir 64 caractères hexadécimaux');
    }
    this.key = Buffer.from(masterKeyHex, 'hex');
  }

  encrypt(data: Record<string, unknown>): { iv: Buffer; tag: Buffer; ciphertext: Buffer } {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    return { iv, tag: cipher.getAuthTag(), ciphertext };
  }

  decrypt(iv: Buffer, tag: Buffer, ciphertext: Buffer): Record<string, unknown> {
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    return JSON.parse(plain) as Record<string, unknown>;
  }

  async put(name: string, type: string, data: Record<string, unknown>): Promise<void> {
    const { iv, tag, ciphertext } = this.encrypt(data);
    await this.pool.query(
      `INSERT INTO credentials (name, type, iv, tag, ciphertext) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (name) DO UPDATE SET type = EXCLUDED.type, iv = EXCLUDED.iv, tag = EXCLUDED.tag,
         ciphertext = EXCLUDED.ciphertext, updated_at = now()`,
      [name, type, iv, tag, ciphertext],
    );
  }

  async get(name: string): Promise<{ type: string; data: Record<string, unknown> } | undefined> {
    const { rows } = await this.pool.query<{ type: string; iv: Buffer; tag: Buffer; ciphertext: Buffer }>(
      'SELECT type, iv, tag, ciphertext FROM credentials WHERE name = $1',
      [name],
    );
    if (!rows[0]) return undefined;
    return { type: rows[0].type, data: this.decrypt(rows[0].iv, rows[0].tag, rows[0].ciphertext) };
  }

  async list(): Promise<{ name: string; type: string; updated_at: Date }[]> {
    const { rows } = await this.pool.query('SELECT name, type, updated_at FROM credentials ORDER BY name');
    return rows;
  }

  async remove(name: string): Promise<boolean> {
    const res = await this.pool.query('DELETE FROM credentials WHERE name = $1', [name]);
    return (res.rowCount ?? 0) > 0;
  }
}
