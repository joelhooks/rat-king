import { omitted, tables } from "@rat-king/mailbox/replica";

export { beacon, contract } from "@rat-king/mailbox/replica";

export const standin = `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path'),{DatabaseSync}=require('node:sqlite');
const root=process.env.REPLICA_SCRATCH;
if(path.basename(process.argv[1])==='rclone'){
 const [op,src,dst]=process.argv.slice(4);
 if(process.env.FAIL_SOURCE && src.startsWith('source:'))process.exit(5);
 if(op==='lsf')process.exit(0);
 if(process.env.FAIL_TARGET && dst.startsWith('target:'))process.exit(5);
 const map=p=>path.isAbsolute(p)?p:path.join(root,p);
 if(!fs.existsSync(map(src)))process.exit(3);
 fs.mkdirSync(path.dirname(map(dst)),{recursive:true});
 fs.cpSync(map(src),map(dst),{recursive:op==='copy'});
}else{
 const [source,out,base,previous,opened]=process.argv.slice(2);
 const file=base?source:path.join(source,'state.json');
 const state=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{};
 const epoch=name=>/^e(0|[1-9][0-9]*)$/.test(name) && BigInt(name.slice(1))<2n**64n;
 const strange=!base && fs.readdirSync(source).some(name=>name!=='state.json' && name!=='retired.json' && !epoch(name));
 const n=base?Number(path.basename(source).slice(0,16)):state.mark||Number(process.env.SEED_MARK||1);
 fs.appendFileSync(path.join(root,'calls'),(base?'cut ':'whole ')+n+'\\n');
 const lap=new Int32Array(new SharedArrayBuffer(4));
 while(state.gate && !fs.existsSync(path.join(root,'gate')))Atomics.wait(lap,0,0,20);
 if(strange || state.fault==='decode' || (base && Number(previous.split(':')[1])+1!==n))process.exit(2);
 const db=new DatabaseSync(out);
 if(state.fault==='table')db.exec('CREATE TABLE unexpected(key TEXT PRIMARY KEY)');
 if(process.env.ISSUER){
 for(const table of ${JSON.stringify([...tables.ISSUER, ...omitted.ISSUER])})db.exec('CREATE TABLE '+table+'(key TEXT PRIMARY KEY,value TEXT)');
 for(let row=0;row<Number(process.env.ISSUER);row+=1)db.prepare('INSERT INTO names VALUES(?,?)').run(String(row),'x'.repeat(900_000));
 db.close();
 }else if(process.env.MAILBOX){
 for(const table of ${JSON.stringify(tables.MAILBOX)}){
 db.exec(table==='traffic'?'CREATE TABLE traffic(seq INTEGER PRIMARY KEY AUTOINCREMENT)':'CREATE TABLE '+table+'(key TEXT PRIMARY KEY,value TEXT)');}
 db.prepare("INSERT INTO metadata VALUES('recipient',?)").run(process.env.MAILBOX);db.close();
 }else{
 db.exec('CREATE TABLE tokens (issuer TEXT NOT NULL,jti TEXT NOT NULL,exp INTEGER NOT NULL,PRIMARY KEY(issuer,jti)); CREATE TABLE tokens_by_expiry (place INTEGER PRIMARY KEY,issuer TEXT NOT NULL,jti TEXT NOT NULL)');
 db.prepare('INSERT INTO tokens VALUES(?,?,?)').run('sample',state.value||String(n),100);db.close();}
 console.log(String(base?opened:state.epoch||1).padStart(16,'0')+':'+String(n).padStart(16,'0'));
}`;

export const harness = `import {reported,runFeed} from './feed.ts';
import {Effect} from 'effect';
import {NodeServices} from '@effect/platform-node';
await Effect.runPromise(runFeed(step=>Effect.sync(()=>{if(step===process.env.INTERRUPT)process.exit(77);}),process.env.RETRY||undefined).pipe(Effect.scoped,Effect.provide(NodeServices.layer),reported));`;

export const mark = (n: number, epoch = 1) =>
  `${String(epoch).padStart(16, "0")}:${String(n).padStart(16, "0")}`;

export const object = (n: number, from = n) =>
  `${String(from).padStart(16, "0")}-${String(n).padStart(16, "0")}.ltx`;
