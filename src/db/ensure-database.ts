import pg from 'pg';

/**
 * Permet de partager une instance PostgreSQL existante (par exemple une base Render
 * déjà payée) sans mélanger les tables : DATABASE_URL pointe vers la base existante,
 * DATABASE_NAME nomme la base propre au moteur, créée si besoin sur la même instance.
 * Renvoie l'adresse de connexion à utiliser.
 */
export async function ensureDatabase(url: string, name?: string): Promise<string> {
  if (!name) return url;
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(name)) {
    throw new Error('DATABASE_NAME : lettres minuscules, chiffres et _ uniquement, en commençant par une lettre');
  }
  const target = new URL(url);
  if (target.pathname.replace(/^\//, '') === name) return url;

  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rowCount } = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (!rowCount) {
      try {
        await client.query(`CREATE DATABASE "${name}"`);
        console.info(`[moteur] base « ${name} » créée`);
      } catch (err) {
        // Deux instances qui démarrent en même temps : l'autre l'a créée.
        if ((err as { code?: string }).code !== '42P04') throw err;
      }
    }
  } finally {
    await client.end();
  }
  target.pathname = `/${name}`;
  return target.toString();
}
