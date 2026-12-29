import { chromium } from './playwright-import.mjs';
import { exerciseDatabase } from './fixtures/database-bridge.mjs';

const flows = {
  'docker-ai': ['./fixtures/sqlite-docker-ai-flow.mjs', 'verifyDockerAi'],
  ai: ['./fixtures/sqlite-ai-flow.mjs', 'verifySqliteAi'],
  structure: ['./fixtures/sqlite-structure-flow.mjs', 'verifySqliteStructure'],
  transfer: ['./fixtures/sqlite-transfer-flow.mjs', 'verifySqliteTransfer'],
  batch: ['./fixtures/sqlite-batch-flow.mjs', 'verifySqliteBatch'],
};

async function exercise(browser, flow) {
  const [module, name] = flows[flow];
  const verify = (await import(module))[name];
  await exerciseDatabase(browser, {
    test: 'sqlite_workspace_test::workspace', engine: 'SQLite', connectionId: 'local-test', database: 'main',
    flow, verify, setup: async run => {
      await run(`CREATE TABLE orders(id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, data BLOB, upper_name TEXT AS (upper(name)));
      INSERT INTO orders VALUES (9007199254740993, 'original', X'00ff');`);
    },
  });
}
const browser = await chromium.launch({ headless: true, executablePath: process.env.DB_STUDIO_CHROME });
try {
  const requested = process.argv.slice(2);
  for (const flow of requested.length ? requested : Object.keys(flows).filter(flow => flow !== 'docker-ai')) await exercise(browser, flow);
} finally {
  await browser.close();
}
