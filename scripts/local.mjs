import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import concurrently from 'concurrently';
import EmbeddedPostgres from 'embedded-postgres';

const projectDir = fileURLToPath(new URL('../', import.meta.url));
const host = '127.0.0.1';
const user = 'resume';

async function findPort() {
  const listener = createServer().listen(0, host);
  await once(listener, 'listening');
  const { port } = listener.address();
  const closed = once(listener, 'close');
  listener.close();
  await closed;
  return port;
}

async function devPassword(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const passwordFile = join(directory, 'password');
  const password = randomBytes(32).toString('hex');
  try {
    await writeFile(passwordFile, password, { flag: 'wx', mode: 0o600 });
    return password;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return readFile(passwordFile, 'utf8');
  }
}

async function initializeIfNeeded(postgres, databaseDir) {
  try {
    await access(join(databaseDir, 'PG_VERSION'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await postgres.initialise();
  }
}

async function startDatabase(directory, password) {
  const port = await findPort();
  const databaseDir = join(directory, 'pgdata');
  let startupLog = '';
  let starting = true;
  const postgres = new EmbeddedPostgres({
    databaseDir,
    port,
    user,
    password,
    authMethod: 'scram-sha-256',
    initdbFlags: ['--encoding=UTF8', '--locale=C'],
    postgresFlags: ['-h', host, '-k', ''],
    onLog(message) {
      if (starting) startupLog = (startupLog + message).slice(-4_000);
    },
  });

  try {
    await initializeIfNeeded(postgres, databaseDir);
    await postgres.start();
  } catch (error) {
    throw new Error(`Could not start local PostgreSQL. ${startupLog.trim()}`, { cause: error });
  }
  starting = false;
  console.log(`Local PostgreSQL listening on ${host}:${port}`);
  return { postgres, url: `postgresql://${user}:${password}@${host}:${port}/postgres` };
}

async function run(command, args, env) {
  const child = spawn(command, args, { cwd: projectDir, env, stdio: 'inherit' });
  const [code, signal] = await once(child, 'exit');
  return code ?? (signal ? 1 : 0);
}

async function test() {
  const testBase = resolve(tmpdir());
  const directory = await mkdtemp(join(testBase, 'resume-parser-test-'));
  let database;
  try {
    database = await startDatabase(directory, randomBytes(32).toString('hex'));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OPENAI|VERCEL)_/i.test(name)));
    env.DATABASE_URL = database.url;
    env.QUEUE_MODE = 'local';
    const workerResult = await run(process.execPath, ['--test', 'tests/test_resume_worker.js'], env);
    const apiResult = await run('uv', ['run', '--locked', 'pytest'], env);
    return workerResult || apiResult;
  } finally {
    await database?.postgres.stop();
    if (dirname(directory) === testBase) {
      await rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
}

async function dev() {
  const env = { ...process.env, QUEUE_MODE: process.env.QUEUE_MODE || 'local' };
  let database;
  try {
    if (!env.DATABASE_URL) {
      const directory = join(projectDir, '.resume-local');
      database = await startDatabase(directory, await devPassword(directory));
      env.DATABASE_URL = database.url;
    }

    const commands = [
      { name: 'api', command: 'npm run dev --workspace @resume/api', env },
      { name: 'web', command: 'npm run dev --workspace @resume/web', env },
      { name: 'worker', command: 'npm run dev:worker --workspace @resume/api', env },
    ];
    await concurrently(commands, { cwd: projectDir, killOthersOn: ['success', 'failure'] }).result;
    return 0;
  } finally {
    await database?.postgres.stop();
  }
}

try {
  switch (process.argv[2]) {
    case 'dev':
      process.exitCode = await dev();
      break;
    case 'test':
      process.exitCode = await test();
      break;
    default:
      throw new Error('Expected dev or test.');
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'A development process exited.');
  process.exitCode = 1;
}
