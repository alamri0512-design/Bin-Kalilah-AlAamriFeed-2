import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {verifyPreviewDist} from './verify-preview-dist.mjs';

const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const release=path.join(root,'release-review');
const site=path.join(release,'site');
const artifact='aegis-preview-review.tgz';
const runtime=['package.json','package-lock.json','server.mjs','cost.mjs','background-store.mjs','integration/telemetry.mjs','integration/feed-scope.mjs','integration/audit-command.mjs','integration/RUNBOOK-AR.md'];

async function packagePreview() {
  if (process.argv[2] && path.resolve(process.argv[2])!==site) throw new Error('Only the verified preview build is eligible');
  const files=await verifyPreviewDist(site);
  const work=await mkdtemp(path.join(release,'.assembly-'));
  const preview=path.join(work,'aegis-preview');
  const tar=path.join(work,artifact);
  try {
    for (const [source,target] of [...runtime.map(name=>[path.join(root,name),path.join(preview,name)]),...files.map(name=>[path.join(site,name),path.join(preview,'dist',name)])]) {
      if (!(await lstat(source)).isFile()) throw new Error('Unexpected runtime artifact input');
      await mkdir(path.dirname(target),{recursive:true});await copyFile(source,target);
    }
    await writeFile(path.join(preview,'RUN-PREVIEW.txt'),'AEGIS COMMAND — PRIVATE PREVIEW REVIEW ONLY\nNode 22.23.4; run npm ci --omit=dev, then npm run preview. Local loopback only.\nDo not serve dist as a static-only public site: the Node server gates private chunks.\nNo production deploy, credentials, account or data migration is configured.\n');
    const result=spawnSync('tar',['--sort=name','--mtime=@0','--owner=0','--group=0','--numeric-owner','--mode=u+rwX,go-rwx','-czf',tar,'-C',work,'aegis-preview'],{encoding:'utf8'});
    if(result.error||result.status!==0)throw new Error('Preview archive could not be created');
    const sha=createHash('sha256').update(await readFile(tar)).digest('hex');
    await writeFile(path.join(work,`${artifact}.sha256`),`${sha}  ${artifact}\n`,{mode:0o600});
    await rename(tar,path.join(release,artifact));
    await rename(path.join(work,`${artifact}.sha256`),path.join(release,`${artifact}.sha256`));
    console.log('Built private preview archive and SHA-256 checksum. No deployment was run.');
  } finally {await rm(work,{recursive:true,force:true});}
}

try {await packagePreview();}
catch(error){console.error(error.message);process.exitCode=1;}
