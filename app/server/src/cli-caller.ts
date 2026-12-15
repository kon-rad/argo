import { setDatabaseUrl } from './db.js';
import { OrgError } from './org.js';

/** The agent's connection: the RLS role, with its name in the `org.agent` startup option every policy reads. */
export function agentDatabaseUrl(base: string, agent: string): string {
  const url = new URL(base);
  url.searchParams.set('options', `-c org.agent=${agent}`);
  return url.toString();
}

export function identityName(env: NodeJS.ProcessEnv = process.env): string {
  const name = env.ORG_AGENT?.trim();
  if (!name) throw new OrgError('ORG_AGENT is not set; the dispatcher sets it, the owner uses their own org name (ORG_OWNER)');
  return name;
}

/** Select the RLS connection for an agent when configured and return the caller's agent name. */
export function selectAgentConnection(env: { ORG_AGENT?: string; SB_ORG_DB_URL?: string }): string | undefined {
  const agent = env.ORG_AGENT?.trim() || undefined;
  if (agent && env.SB_ORG_DB_URL) setDatabaseUrl(agentDatabaseUrl(env.SB_ORG_DB_URL, agent));
  return agent;
}
