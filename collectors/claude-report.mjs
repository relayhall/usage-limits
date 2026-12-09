// Run in the credential-owning runtime: node claude-report.mjs <registration.json> <claude executable> [args...]
// Prints ONE sanitized rh.usage-quota/1 snapshot for that registration on stdout, read from the installed
// Claude Code's own get_usage answer (args default to CLAUDE_USAGE_ARGS). The child sees the caller's
// CLAUDE_CONFIG_DIR and no other Claude or Anthropic variable. Nothing is posted here: sending the snapshot
// with the harness Connector's telemetry:write credential is the private reporter's job. No input value,
// child output or identity is logged on failure.
import {readFile} from 'node:fs/promises';
import {collectClaudeRegistration,CLAUDE_USAGE_ARGS} from './claude-runtime.mjs';
try{
  const [registrationPath,command,...args]=process.argv.slice(2);
  if(!registrationPath||!command)throw Error('Expected a private registration path and the Claude executable');
  const b=await readFile(registrationPath);if(b.length>16384)throw Error('Input exceeds bound');
  const s=await collectClaudeRegistration(JSON.parse(b),{command,args:args.length?args:CLAUDE_USAGE_ARGS});
  process.stdout.write(JSON.stringify(s)+'\n');
}catch{process.stderr.write('Claude quota read refused or unavailable. No input values logged.\n');process.exitCode=1;}
