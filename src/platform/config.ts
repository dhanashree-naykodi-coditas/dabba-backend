export interface Config {
  env: 'local';
  databaseUrl: string;
  sessionSecret: string;
  /** Fixed sign-in code for demos. Only ever honoured when env is 'local'. */
  fixedTestCode?: string;
}

/** Fails closed: refuses to start unless DABBA_ENV is explicitly 'local'. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (env.DABBA_ENV !== 'local') {
    throw new Error("DABBA_ENV must be set to 'local'. No other environment is approved yet (DEC-046).");
  }
  return {
    env: 'local',
    databaseUrl: env.DATABASE_URL ?? 'postgres://dabba@localhost:54329/dabba_dev',
    sessionSecret: env.SESSION_SECRET ?? 'local-only-not-a-secret',
    fixedTestCode: env.FIXED_TEST_CODE,
  };
}
