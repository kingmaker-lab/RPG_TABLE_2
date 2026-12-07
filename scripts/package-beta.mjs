import {readFile, readdir, writeFile, mkdir} from 'node:fs/promises';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';

// Convert the official Vite output into one module for Cloudflare API upload.
const built = resolve('.cloudflare/output/v1/workers/default');
const bundled=(await readFile(resolve(built,'bundle/index.js'),'utf8')).replace(/^\/\/# sourceMappingURL=.*$/m,'');
assert.match(bundled,/workerEntry as default/);
assert.match(bundled,/\bGameRoom\b/);
const game= bundled.replace(/workerEntry as default/,'arcaneBeta as default');
const html=await readFile(resolve(built,'assets/index.html'),'utf8');
const entries=[['/',['text/html; charset=utf-8',html]],['/index.html',['text/html; charset=utf-8',html]]];
for(const asset of await readdir(resolve(built,'assets/assets'))){
 assert.match(asset,/^index-[\w-]+\.(js|css)$/);
 const type=asset.endsWith('.js')?'application/javascript; charset=utf-8':'text/css; charset=utf-8';
 entries.push(['/assets/'+asset,[type,await readFile(resolve(built,'assets/assets',asset),'utf8')]]);
}
assert.equal(entries.length,4,'Expected only HTML, CSS and JS');
const wrapper=`
const arcaneAssets=new Map(${JSON.stringify(entries)});
const arcaneHeaders={
 'X-Content-Type-Options':'nosniff',
 'Referrer-Policy':'no-referrer',
 'X-Frame-Options':'DENY',
 'Permissions-Policy':'camera=(), microphone=(), geolocation=()',
 'X-Robots-Tag':'noindex, nofollow',
 'Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src 'self' wss://arcane-table.wolfpackworkshop.workers.dev; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'",
};
const arcaneBeta={async fetch(req,env,ctx){
 const u=new URL(req.url);
 if(u.pathname.startsWith('/api/')) return workerEntry.fetch(req,env,ctx);
 if(req.method!=='GET'&&req.method!=='HEAD'){
   return new Response('Method Not Allowed',{status:405,headers:{...arcaneHeaders,Allow:'GET, HEAD','Cache-Control':'no-store'}});
 }
 const item=arcaneAssets.get(u.pathname);
 if(!item)return new Response(req.method==='HEAD'?null:'Not Found',{status:404,headers:{...arcaneHeaders,'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}});
 const [kind,body]=item;
 return new Response(req.method==='HEAD'?null:body,{headers:{...arcaneHeaders,'Content-Type':kind,'Cache-Control':u.pathname.startsWith('/assets/')?'public, max-age=31536000, immutable':'no-store'}});
}};
`;
await mkdir('dist',{recursive:true});
await writeFile('dist/arcane-table-beta.mjs',game+'\n'+wrapper);
