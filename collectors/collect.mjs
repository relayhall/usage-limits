// Run in the credential-owning runtime. Reads explicit files, never credential stores.
import {readFile} from 'node:fs/promises';
import {collect} from './adapters.mjs';
try{
  const [configPath,observationPath,previousPath]=process.argv.slice(2);
  if(!configPath||!observationPath)throw Error('Expected private registration and observation paths');
  const read=async p=>{const b=await readFile(p);if(b.length>1024*1024)throw Error('Input exceeds bound');return JSON.parse(b);};
  const result=collect(await read(configPath),await read(observationPath),previousPath?await read(previousPath):[]);
  process.stdout.write(JSON.stringify(result)+'\n');
}catch{process.stderr.write('Quota collection rejected; inspect local input schema. No input values logged.\n');process.exitCode=1;}
