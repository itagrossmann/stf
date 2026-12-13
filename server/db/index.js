import { config } from '../config.js';
import { PostgresStore } from './postgresStore.js';
import { SqliteStore } from './sqliteStore.js';

let storeInstance = null;

export async function getStore() {
  if (storeInstance) return storeInstance;
  storeInstance = config.databaseUrl ? new PostgresStore() : new SqliteStore();
  await storeInstance.init();
  return storeInstance;
}
