export interface Config {
  databaseUrl: string;
  port: number;
  apiKey?: string;
  masterKey?: string;
  workerConcurrency: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL est obligatoire');
  const masterKey = env.MASTER_KEY?.trim() || undefined;
  if (masterKey && !/^[0-9a-fA-F]{64}$/.test(masterKey)) {
    throw new Error('MASTER_KEY doit contenir 64 caractères hexadécimaux (32 octets)');
  }
  return {
    databaseUrl,
    port: Number(env.PORT ?? 3000),
    apiKey: env.API_KEY?.trim() || undefined,
    masterKey,
    workerConcurrency: Math.max(1, Number(env.WORKER_CONCURRENCY ?? 4)),
  };
}
