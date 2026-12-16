// Run the schema tests without a local Postgres (in-memory PGlite):
//   cd <repo root> && npx -y -p @electric-sql/pglite node supabase/tests/run-pglite.mjs
// Same order as run.sh: shims → migrations → 0N_*.sql tests. psql \\ lines are skipped.
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';
import { readFileSync, readdirSync } from 'node:fs';

function splitSql(sql){const out=[];let cur='',i=0,q=null,dq=null;while(i<sql.length){const c=sql[i],n=sql[i+1];
 if(!q&&!dq&&c==='-'&&n==='-'){const e=sql.indexOf('\n',i);i=e<0?sql.length:e;continue}
 if(!q&&!dq&&c==='/'&&n==='*'){const e=sql.indexOf('*/',i+2);i=e<0?sql.length:e+2;continue}
 if(!q&&c==='$'){const m=sql.slice(i).match(/^\$[A-Za-z0-9_]*\$/);if(m){if(dq===null){dq=m[0];cur+=m[0];i+=m[0].length;continue}else if(dq===m[0]){dq=null;cur+=m[0];i+=m[0].length;continue}}}
 if(!dq&&c==="'"){q=q?null:"'";}
 if(!q&&!dq&&c===';'){if(cur.trim())out.push(cur);cur='';i++;continue}
 cur+=c;i++}
 if(cur.trim())out.push(cur);return out}

const db = new PGlite({ extensions: { pgcrypto, uuid_ossp } });
const T='supabase/tests', M='supabase/migrations';
const run = async (f) => { try { for (const st of splitSql(readFileSync(f,'utf8'))) await db.exec(st); return true } catch(e){ console.log('FAILED', f, '-', e.message.slice(0,300)); return false } };
for (const f of ['00_supabase_shim.sql','00b_supabase_shim_extra.sql','00c_pre_raqimo_live_tables.sql']) if(!await run(`${T}/${f}`)) process.exit(1);
const extra = process.argv.slice(2);
for (const f of readdirSync(M).filter(f=>/^20[2-9][0-9]/.test(f) && f.endsWith('.sql') && !f.startsWith('20260908')).sort().concat(extra.map(x=>'../../'+x))) { const p = f.startsWith('../../')? f.slice(6): `${M}/${f}`; if(!await run(p)) process.exit(1); console.log('ok', f); }
for (const f of readdirSync(T).filter(f=>/^(0[1-9]|[1-9][0-9])_/.test(f)).sort().concat(process.env.EXTRA_TESTS? process.env.EXTRA_TESTS.split(','):[])) {
  try { for (const st of splitSql(readFileSync(f.includes('/')?f:`${T}/${f}`,'utf8').split('\n').filter(l=>!l.startsWith('\\')).join('\n'))) await db.exec(st); console.log('TEST', f, 'ok'); } catch(e){ console.log('TEST FAIL', f, e.message.slice(0,300)); process.exit(1) }
}
console.log('ALL GREEN');
