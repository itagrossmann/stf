import { config } from '../config.js';

let storeInstance = null;

export async function getStore() {
  if (storeInstance) return storeInstance;
  if (config.databaseUrl) {
    const { PostgresStore } = await import('./postgresStore.js');
    storeInstance = new PostgresStore();
  } else {
    const { SqliteStore } = await import('./sqliteStore.js');
    storeInstance = new SqliteStore();
  }
  await storeInstance.init();
  return storeInstance;
}
