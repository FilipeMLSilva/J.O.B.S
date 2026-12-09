// Test-only: the three stack defaults are gone from DEFAULT_AGENT_INFO, but the dropdown, drift and naming mechanics still serve any J.O.B.S
// default agent. The roster tests that exercise those mechanics import this file to get three stand-in defaults (before J.O.B.S Dev, like the old ones).
// The real list is asserted on its own (`REAL_DEFAULT_NAMES`, retiredDefaults.test.ts). Never imported by product code.

import { DEFAULT_AGENT_INFO } from './agents.js';

export const REAL_DEFAULT_NAMES: readonly string[] = DEFAULT_AGENT_INFO.map((d) => d.name);

const standIns = [
  { name: 'stack-a', description: 'Node or Next.js backend, any lockfile' },
  { name: 'stack-b', description: 'AWS infrastructure as code (Terraform or CDK): plans, never applies' },
  { name: 'stack-c', description: 'React Native app, iOS first' },
];
if (!DEFAULT_AGENT_INFO.some((d) => d.name === 'stack-a')) (DEFAULT_AGENT_INFO as { name: string; description: string }[]).unshift(...standIns);
