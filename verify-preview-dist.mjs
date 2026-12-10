import {lstat, readdir, readFile, realpath} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {approvedVoiceParts} from '../integration/customer-baked-voice.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const BUNDLE = /^assets\/(?:index|owner-workspace|invoice-workspace|invoice-portal|studio-portal|background-library|studio-workspace|customer-help|trash-2)-[\w-]+\.(?:js|css)$/;
const MEDIA = {
  spatial:new Set(['feed','feed-small']),
  glass:new Set(['landscape','portrait','ruminant','ruminant-small','poultry','poultry-small','camel','camel-small']),
  editorial:new Set(['overland','overland-small','dhofar','dhofar-small','swaihan','swaihan-small']),
};
const WB = /^media\/fonts\/(?:noto-kufi-arabic-arabic-wght-normal|ibm-plex-sans-arabic-arabic-(?:400|500|600|700)-normal|manrope-latin-wght-normal)\.woff2$/;
const FONT_NOTES = /^media\/fonts\/(?:(?:noto-kufi-arabic|ibm-plex-sans-arabic|manrope)-OFL\.txt|font-provenance\.json)$/;

function allowed(file) {
  if (file==='index.html'||file==='media/brand/company-seal.webp'||BUNDLE.test(file)||WB.test(file)||FONT_NOTES.test(file)||/^media\/(?:grain-field|overland-road)\.jpg$/.test(file)) return true;
  const target=/^media\/(spatial|glass|editorial)\/([a-z-]+)\.webp$/.exec(file);
  return Boolean(target&&MEDIA[target[1]].has(target[2]));
}

export async function verifyPreviewDist(directory) {
  if (typeof directory!=='string'||!directory.length) throw new Error('Expected preview build directory');
  const base=path.resolve(directory);
  if (!(await lstat(base)).isDirectory() || await realpath(base)!==base) throw new Error('Build root must be a real directory');
  const files=[];
  const manifest=JSON.parse(await readFile(path.join(root,'src/approved-voice-manifest.json'),'utf8'));
  const generatedAudio=new Set();
  for (const language of ['ar','en']) for (const [id, entry] of Object.entries(manifest[language]??{})) {
    const parts=approvedVoiceParts(manifest,id,language,entry?.text);
    if (parts?.length!==1 || parts[0].path!==entry.path) throw new Error('Invalid approved audio entry');
    generatedAudio.add(entry.path.slice(1));
  }
  async function walk(relative='') {
    for (const file of await readdir(path.join(base,relative))) {
      const name=relative?`${relative}/${file}`:file;
      const stat=await lstat(path.join(base,name));
      if (stat.isDirectory()) {
        if (!['assets','media','media/brand','media/fonts','media/spatial','media/glass','media/editorial','media/assistant-voice'].includes(name)) throw new Error('Unexpected build directory');
        await walk(name);
      } else {
        if (!stat.isFile()||stat.size<1||stat.size>5_000_000||(!allowed(name)&&!generatedAudio.has(name))) throw new Error('Unexpected build file');
        files.push(name);
      }
    }
  }
  await walk();
  if ([...generatedAudio].some(name=>!files.includes(name))) throw new Error('Missing approved audio file');
  for (const pattern of [/^index\.html$/, /^assets\/index-[\w-]+\.js$/, /^assets\/index-[\w-]+\.css$/, /^assets\/owner-workspace-[\w-]+\.js$/, /^assets\/invoice-workspace-[\w-]+\.js$/, /^assets\/invoice-portal-[\w-]+\.js$/]) {
    if (files.filter(file=>pattern.test(file)).length!==1) throw new Error('Missing or ambiguous preview asset');
  }
  const index=await readFile(path.join(base,'index.html'),'utf8');
  if (!index.includes('name="robots"')||!index.includes('noindex')||/https?:\/\//i.test(index)) throw new Error('Preview index requirements not met');
  for (const required of files.filter(file=>/^assets\/index-/.test(file))) {
    if (!index.includes(`"/${required}"`)) throw new Error('Build index does not reference generated entry');
  }
  for (const file of files.filter(file=>file==='index.html'||BUNDLE.test(file))) {
    const publicCode=await readFile(path.join(base,file),'utf8');
    if (/^assets\/index-.*\.js$/.test(file) && (publicCode.includes('data-invoice-workspace')||publicCode.includes('invoice-print-root'))) throw new Error('Invoice implementation in public JavaScript');
    if (/^assets\/index-.*\.js$/.test(file) && publicCode.includes('data-studio-workspace')) throw new Error('Studio implementation in public JavaScript');
    if (/\b(?:flour|pasta|macaroni|spaghetti|yemen|khareef)\b|الدقيق|معكرونة|مكرونة|اليمن/u.test(publicCode.toLowerCase())) throw new Error('Product or geographic scope outside the feed preview');
  }
  return files.sort();
}

if (process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  try {console.log(`Preview release check: ${(await verifyPreviewDist(process.argv[2]??path.join(root,'release-review/site'))).length} expected files; no publish.`);}
  catch (error) {console.error(`Preview release check failed: ${error.message}`);process.exitCode=1;}
}
