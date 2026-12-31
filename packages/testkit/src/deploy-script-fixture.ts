import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, expect } from "vitest";

export const repoRoot = path.resolve(import.meta.dirname, "../../..");
const temporaryDirectories: string[] = [];

type ScriptResult = {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};
const runningScripts = new Set<{ pid: number; result: Promise<ScriptResult> }>();
function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}
export async function waitForFile(file: string) {
  const deadline = Date.now() + 10_000;
  while (!existsSync(file)) {
    if (Date.now() >= deadline) throw new Error("Fixture command did not reach its ready gate");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
afterEach(async () => {
  for (const running of runningScripts) signalGroup(running.pid, "SIGKILL");
  for (const running of runningScripts) await running.result;
  runningScripts.clear();
  for (const directory of temporaryDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

export function write(file: string, content: string, mode?: number) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  if (mode) chmodSync(file, mode);
}
export function git(cwd: string, ...args: string[]) {
  return execFileSync("/usr/bin/git", args, { cwd, encoding: "utf8" }).trim();
}
function commit(cwd: string, message: string) {
  write(path.join(cwd, "revision.txt"), `${message}\n`);
  git(cwd, "add", "revision.txt");
  git(
    cwd,
    "-c",
    "user.name=Example",
    "-c",
    "user.email=example@example.test",
    "commit",
    "-qm",
    message,
  );
  return git(cwd, "rev-parse", "HEAD");
}

type ImageRecord = {
  Id: string;
  RepoTags: string[];
  RepoDigests: string[];
  Config: { Labels: Record<string, string> };
};
type ContainerRecord = {
  Id: string;
  Name: string;
  Image: string;
  Config: { Image: string; Labels: Record<string, string> };
  State: { Status: string; Running?: boolean; ExitCode?: number };
  Mounts: { Type: string; Name: string; Destination: string; Source: string; RW: boolean }[];
};
type DockerState = {
  daemonId: string;
  dockerRoot: string;
  context: string;
  endpoint: string;
  initialRevision: string;
  config: {
    name: string;
    services: Record<
      string,
      {
        image: string;
        build?: { context: string };
        profiles?: string[];
        environment?: Record<string, string>;
        command?: string[];
      }
    >;
  };
  images: Record<string, ImageRecord>;
  containers: Record<string, ContainerRecord>;
  builders: Record<
    string,
    { name: string; node: string; image: string; cid: string; volume: string }
  >;
  volumes: Record<string, { Name: string; Driver: string; Labels: null; Mountpoint: string }>;
  readyAttempts: number;
  builds: number;
  pulls: number;
  lastBuiltId: string | null;
  ups: number;
  prunes: number;
  bootstraps: number;
  removed: string[];
  activeProfiles: string[];
  failedBuild?: boolean;
};
export type ServiceImage = { service: string; id: string; ref: string };
export type DeploymentRecord = {
  version: number;
  owner: { id: string; appDir: string; project: string; daemonId: string; endpoint: string };
  builder: { name: string; node: string; containerId: string; volume: string; imageId: string };
  images: { ref: string; id: string }[];
  healthy: null | { revision: string; services: ServiceImage[]; previous: ServiceImage[] };
};

const dockerStub = String.raw`#!/usr/bin/env node
const fs = require('node:fs');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const input = process.argv.slice(2);
const file = process.env.DOCKER_STATE;
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
fs.appendFileSync(process.env.COMMAND_LOG, 'docker ' + input.join(' ') + '\n');
fs.appendFileSync(process.env.DOCKER_ARGUMENTS_LOG, Buffer.from(input.length+'\0'+input.join('\0')+'\0'));
fs.appendFileSync(process.env.COMPOSE_SELECTORS_LOG, JSON.stringify({project:process.env.COMPOSE_PROJECT_NAME ?? null, profiles:process.env.COMPOSE_PROFILES ?? null})+'\n');
function save() { fs.writeFileSync(file, JSON.stringify(state)); }
function out(x) { save(); fs.writeFileSync(1, (typeof x === 'string' ? x : JSON.stringify(x)) + '\n'); process.exit(0); }
function fail(message, code = 1) { save(); if (message) fs.writeFileSync(2, message + '\n'); process.exit(code); }
let args = [...input];
while (args[0] === '--host' || args[0] === '-H' || args[0] === '--context') {
 const option = args.shift(), value = args.shift();
 if (option !== '--context' && value !== state.endpoint) fail('wrong endpoint');
 if (option === '--context' && value !== state.context) fail('wrong context');
}
const key = args.join(' ');
if (process.env.HOLD_COMMAND_MATCH && key.includes(process.env.HOLD_COMMAND_MATCH)) { fs.writeFileSync(process.env.HOLD_READY, 'ready'); while (!fs.existsSync(process.env.HOLD_RELEASE)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }
if (process.env.FAIL_DOCKER_MATCH && key.includes(process.env.FAIL_DOCKER_MATCH)) fail('injected Docker failure');
if (state.writerStopAttempted && process.env.FAIL_DRAIN_INVENTORY && args[0]==='container' && args[1]==='ls') fail('writer inventory failed');
if (state.writerStopAttempted && process.env.BAD_DRAIN_INSPECT && args[0]==='container' && args[1]==='inspect') out([]);
if (state.writerStopAttempted && process.env.INVALID_DRAIN_WRITER_STATE && state.containers['9'.repeat(64)]) state.containers['9'.repeat(64)].State.Status='unknown';
if (key === 'context show') out(process.env.CONTEXT_SHOW || state.context);
if (args[0] === 'context' && args[1] === 'inspect' && args.length === 3) {
 if (process.env.BAD_CONTEXT_JSON) out(process.env.BAD_CONTEXT_JSON);
 out([{Name:state.context, Endpoints:{docker:{Host:process.env.CONTEXT_ENDPOINT ?? state.endpoint}}}]);
}
if (key === "info --format {{json .}}") {
 if (process.env.BAD_INFO_JSON) out(process.env.BAD_INFO_JSON);
 out({ID:(process.env.DAEMON_ID_AFTER_BUILD && state.builds > 0) ? process.env.DAEMON_ID_AFTER_BUILD : process.env.DAEMON_ID || state.daemonId, DockerRootDir:process.env.DOCKER_ROOT ?? state.dockerRoot, ServerVersion:'27.5.1'});
}
if (key === 'buildx version') out(process.env.BUILDX_VERSION || 'github.com/docker/buildx v0.20.1 example');
if (key === "buildx ls --format {{json .Builder}}") {
 if (process.env.BAD_BUILDERS_JSON) out(process.env.BAD_BUILDERS_JSON);
 const list = Object.values(state.builders).map(b => ({Name:b.name, Driver:process.env.BUILDER_DRIVER || 'docker-container', Nodes:[{Name:b.node, Endpoint:process.env.BUILDER_ENDPOINT || state.endpoint, DriverOpts:{'default-load':'true', image:b.image}}]}));
 out(list.map(x=>JSON.stringify(x)).join('\n'));
}
if (args[0] === 'buildx' && args[1] === 'create') {
 const nameIndex=args.indexOf('--name'), nodeIndex=args.indexOf('--node'), driverIndex=args.indexOf('--driver');
 if (nameIndex < 0 || nodeIndex < 0 || driverIndex < 0 || args[driverIndex+1] !== 'docker-container' || args.includes('--use')) fail('unsupported builder create shape', 2);
 const name=args[nameIndex+1], node=args[nodeIndex+1];
 const opts=args.filter((v,i)=>args[i-1] === '--driver-opt');
 const imageOpt=opts.find(x=>x.startsWith('image='));
 if (!opts.includes('default-load=true') || !imageOpt || !/moby\/buildkit.*@sha256:[0-9a-f]{64}$/.test(imageOpt.slice(6))) fail('unpinned builder image',2);
 if (args.at(-1) !== state.endpoint || state.builders[name]) fail('builder collision');
 const cid='e'.repeat(64), volume='buildx_buildkit_'+node+'_state';
 state.builders[name]={name,node,image:imageOpt.slice(6),cid,volume};
 state.images['sha256:'+'f'.repeat(64)]={Id:'sha256:'+'f'.repeat(64),RepoTags:[],RepoDigests:[imageOpt.slice(6)],Config:{Labels:{}}};
 state.containers[cid]={Id:cid,Name:'/buildx_buildkit_'+node,Image:'sha256:'+'f'.repeat(64),Config:{Image:imageOpt.slice(6),Labels:{}},State:{Status:'running'},Mounts:[{Type:'volume',Name:volume,Destination:'/var/lib/buildkit',Source:'/var/lib/docker/volumes/'+volume+'/_data',RW:true}]};
 state.volumes[volume]={Name:volume,Driver:'local',Labels:null,Mountpoint:'/var/lib/docker/volumes/'+volume+'/_data'};
 out(name);
}
if (args[0] === 'buildx' && args[1] === 'inspect' && args.includes('--bootstrap')) {
 const name=args.find((v,i)=>i>1&&!v.startsWith('-'));
 if (!name || !state.builders[name]) fail('unknown builder');
 if (process.env.FAIL_BOOTSTRAP) fail('bootstrap failed');
 state.bootstraps++;
 out('Name: '+name+'\nDriver: docker-container\n');
}
if (args[0] === 'buildx' && args[1] === 'prune') {
 const index=args.indexOf('--builder'), name=args[index+1];
 if (index<0 || !state.builders[name] || !args.includes('--all') || !args.includes('--force') || !args.includes('until=24h') || args.length !== 8) fail('unsupported builder prune shape',2);
 state.prunes++;
 out('Total: 0B');
}
if (key === "image ls --no-trunc --format {{json .}}" || key === "image ls --all --no-trunc --format {{json .}}") {
 if (process.env.BAD_IMAGES_JSON) out(process.env.BAD_IMAGES_JSON);
 const rows=[]; for(const image of Object.values(state.images)) { for (const ref of image.RepoTags) { const split=ref.lastIndexOf(':');rows.push({Repository:ref.slice(0,split),Tag:ref.slice(split+1),ID:image.Id}); } if(!image.RepoTags.length) rows.push({Repository:'<none>',Tag:'<none>',ID:image.Id}); } out(rows.map(x=>JSON.stringify(x)).join('\n'));
}
if (key === "container ls --all --no-trunc --format {{json .}}") {
 if (process.env.BAD_CONTAINERS_JSON) out(process.env.BAD_CONTAINERS_JSON);
 out(Object.values(state.containers).map(c=>JSON.stringify({ID:c.Id,Names:c.Name.replace(/^\//,''),Image:c.Config.Image,State:c.State.Status,Labels:Object.entries(c.Config.Labels || {}).map(([k,v])=>k+'='+v).join(',')})).join('\n'));
}
if (args[0] === 'container' && args[1] === 'inspect' && args.length>=3) {
 if (process.env.BAD_CONTAINER_INSPECT_JSON) out(process.env.BAD_CONTAINER_INSPECT_JSON);
 const found=args.slice(2).map(id=>Object.values(state.containers).find(c=>c.Id===id || c.Name.replace(/^\//,'')===id));
 if (found.some(x=>!x)) fail('container not found');
 out(found);
}
if (key === "volume ls --format {{json .}}") {
 if (process.env.BAD_VOLUMES_JSON) out(process.env.BAD_VOLUMES_JSON);
 out(Object.values(state.volumes).map(v=>JSON.stringify({Name:v.Name,Driver:v.Driver,Labels:''})).join('\n'));
}
if (args[0] === 'volume' && args[1] === 'inspect' && args.length>=3) {
 if (process.env.BAD_VOLUME_INSPECT_JSON) out(process.env.BAD_VOLUME_INSPECT_JSON);
 const found=args.slice(2).map(name=>state.volumes[name]);
 if (found.some(x=>!x)) fail('volume not found');
 out(found);
}
if (args[0] === 'image' && args[1] === 'inspect' && args.length>=3) {
 if (process.env.BAD_IMAGE_INSPECT_JSON) out(process.env.BAD_IMAGE_INSPECT_JSON);
 const found=args.slice(2).map(ref=>Object.values(state.images).find(im=>im.Id===ref || im.RepoTags.includes(ref)));
 if (found.some(x=>!x)) fail('image not found');
 out(found);
}
if (args[0] === 'container' && args[1] === 'stop') {
 if(args[2]!=='--time' || args.length!==5 || !state.containers[args[4]]) fail('invalid writer stop shape');
 const service=state.containers[args[4]].Config.Labels['com.docker.compose.service'];
 if(args[3] !== (service==='worker' ? '420' : '120')) fail('insufficient writer stop budget');
 if(process.env.FAIL_OLD_WRITER_STOP) fail('old writer stop failed');
 if(!process.env.OLD_WRITER_STOP_NOOP) for(const id of args.slice(4)) state.containers[id].State={Status:'exited',Running:false,ExitCode:0};
 if(process.env.REPLACE_DRAIN_WRITER) {
  const old=state.containers['9'.repeat(64)], id='b'.repeat(64);
  state.containers[id]={...old,Id:id,Name:'/example-prod-replacement-1',State:{Status:'running',Running:true}};
 }
 out('');
}
if (args[0] === 'image' && args[1] === 'tag' && args.length===4) {
 const image=state.images[args[2]];
 if (!image) fail('image not found');
 for (const old of Object.values(state.images)) old.RepoTags=old.RepoTags.filter(ref=>ref!==args[3]);
 image.RepoTags.push(args[3]);
 out('');
}
if (args[0] === 'image' && args[1] === 'rm' && args.length===3) {
 const ref=args[2], image=Object.values(state.images).find(im=>im.RepoTags.includes(ref));
 if (!image) fail('image reference not found');
 image.RepoTags=image.RepoTags.filter(x=>x!==ref);state.removed.push(ref);
  if (process.env.FAIL_AFTER_IMAGE_RM) fail('image removal acknowledgement failed');
 out(ref);
}
if (args[0] === 'compose') {
 let i=1, project=null, files=[], profiles=null;
 while (i<args.length) {
  if (args[i]==='--env-file' || args[i]==='-f' || args[i]==='--file' || args[i]==='-p' || args[i]==='--project-name' || args[i]==='--profile') {
   const flag=args[i++],value=args[i++];
   if (value === undefined) fail('missing Compose option value',2);
   if (flag==='-f'||flag==='--file') files.push(value);
   if (flag==='-p'||flag==='--project-name') project=value;
   if (flag==='--profile') { profiles ??= []; profiles.push(value); }
  } else break;
 }
 const op=args[i++], tail=args.slice(i);
 if (files[0] === '-' && project === 'coginebot-env-preparation' && op === 'config') {
  const text=fs.readFileSync(0,'utf8'); const dotenv=fs.readFileSync(args[args.indexOf('--env-file')+1],'utf8');
  if(text.includes('COGINEBOT_RUNTIME_PASSWORD_REQUIRED') && !require('node:util').parseEnv(dotenv).POSTGRES_APP_PASSWORD?.trim()) fail('COGINEBOT_RUNTIME_PASSWORD_REQUIRED');
  out('');
 }
 if (op==='build' && tail.length===1 && tail[0]==='--help' && files.length===0) out(process.env.COMPOSE_BUILD_HELP || 'Usage: docker compose build\n --builder string Set builder');
 if (op==='pull' && tail.length===1 && tail[0]==='--help' && files.length===0) out(process.env.COMPOSE_PULL_HELP || 'Usage: docker compose pull\n --ignore-buildable Skip buildable images\n --policy string Pull policy');
 if (files[0] !== 'infra/compose/docker-compose.prod.yml') fail('unexpected Compose file',2);
 const revision=cp.execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
 const envFile=Object.fromEntries(fs.readFileSync('.env','utf8').split('\n').flatMap(line=>{const match=/^(COMPOSE_PROJECT_NAME|COMPOSE_PROFILES)=(.*)$/.exec(line);return match?[[match[1],match[2]]]:[]}));
 const activeProfiles=profiles !== null ? profiles.filter(Boolean) : (process.env.COMPOSE_PROFILES ?? envFile.COMPOSE_PROFILES)?.split(',').map(s=>s.trim()).filter(Boolean) ?? state.activeProfiles;
 const config=JSON.parse(JSON.stringify(state.config));
 for (const [service,value] of Object.entries(config.services)) if (value.profiles && !activeProfiles.some(p=>p==='*' || value.profiles.includes(p))) delete config.services[service];
 if (process.env.TARGET_REMOVE_SCHEDULER && revision !== state.initialRevision) delete config.services.scheduler;
 if (process.env.TARGET_RENAME_SCHEDULER && revision !== state.initialRevision) { config.services.archiver=config.services.scheduler; delete config.services.scheduler; }
 if (process.env.TARGET_PROJECT && revision !== state.initialRevision) config.name=process.env.TARGET_PROJECT;
 if (process.env.TARGET_IMAGE_REF && revision !== state.initialRevision) config.services.api.image=process.env.TARGET_IMAGE_REF;
 if ((state.failedBuild || state.failedRollout) && revision === state.initialRevision) {
  if (process.env.ROLLBACK_PROJECT) config.name=process.env.ROLLBACK_PROJECT;
  if (process.env.ROLLBACK_ADD_SERVICE) config.services.extra={image:'postgres:16'};
  if (process.env.ROLLBACK_REMOVE_SERVICE) delete config.services.web;
  if (process.env.ROLLBACK_RENAME_SERVICE) { config.services.worker=config.services.web; delete config.services.web; }
  if (process.env.ROLLBACK_OWNER_CREDENTIAL) config.services.api.environment.DATABASE_MIGRATION_URL='postgres://owner:owner-secret@database/app';
  if (process.env.ROLLBACK_DIFFERENT_URL) config.services.api.environment.DATABASE_URL='postgres://other:other-secret@database/app';
  if (process.env.ROLLBACK_INLINE_MIGRATION) config.services.api.command=['sh','-c','pnpm --filter @rakazo/db exec prisma migrate deploy && pnpm start'];
  if (process.env.ROLLBACK_LISTENER_ONLY) config.services.web.environment={REALTIME_DATABASE_URL:'postgres://listener:other-secret@database/app'};
 }
 if (envFile.COMPOSE_PROJECT_NAME) config.name=envFile.COMPOSE_PROJECT_NAME;
 if (process.env.COMPOSE_PROJECT_NAME) config.name=process.env.COMPOSE_PROJECT_NAME;
 if (project) config.name=project;
 if (op==='build' && tail.length===1 && tail[0]==='--help') out(process.env.COMPOSE_BUILD_HELP || 'Usage: docker compose build\n --builder string Set builder');
 if (op==='config' && tail.length===2 && tail[0]==='--format' && tail[1]==='json') {
  if(process.env.BAD_CONFIG_JSON) out(process.env.BAD_CONFIG_JSON);
  out(config);
 }
 if (op==='config' && tail.length===1 && tail[0]==='--quiet') out('');
 if (op==='exec' && tail[0]==='-T' && tail[1]==='api' && tail[2]==='node' && tail[3]==='-e' && tail.length===5) {
  state.readyAttempts++;
  if (process.env.FAIL_READY || state.readyAttempts<=Number(process.env.READY_RECOVER_AFTER || 0)) fail('readiness unavailable');
  out('');
 }
 if (op==='pull' && tail.join(' ')==='--ignore-buildable --policy missing') {
  if (process.env.FAIL_PULL) fail('dependency pull failed');
  for (const [service,value] of Object.entries(config.services)) {
   if(value.build) continue;
   if(!Object.values(state.images).some(image=>image.RepoTags.includes(value.image))) {
    const id=service==='postgres' ? 'sha256:'+'c'.repeat(64) : 'sha256:'+crypto.createHash('sha256').update(value.image).digest('hex');
    state.images[id]={Id:id,RepoTags:[value.image],RepoDigests:[],Config:{Labels:{}}};
   }
  }
  state.pulls++;out('');
 }
 if (op==='build') {
  if (!(tail.length===0 || (tail.length===2 && tail[0]==='--builder' && state.builders[tail[1]]))) fail('unsupported build shape',2);
  if (process.env.FAIL_BUILD) { state.failedBuild=true; fail('build failed'); }
  const imageId=process.env.BUILD_IMAGE_ID || 'sha256:'+crypto.createHash('sha256').update(revision).digest('hex');
  if (!/^sha256:[0-9a-f]{64}$/.test(imageId)) fail('invalid fixture build identity',2);
  const refs=[...new Set(Object.values(config.services).filter(x=>x.build).map(x=>x.image))];
  for (const old of Object.values(state.images)) old.RepoTags=old.RepoTags.filter(ref=>!refs.includes(ref));
  const existing=state.images[imageId];
  state.images[imageId]={Id:imageId,RepoTags:[...new Set([...(existing?.RepoTags || []),...refs])],RepoDigests:existing?.RepoDigests || [],Config:{Labels:{}}};
  state.builds++;state.lastBuiltId=imageId;out('');
 }
 if (op==='stop') {
  const names=tail.slice(tail.indexOf('--timeout')+2);
  if(names.includes('worker') ? names.length!==1 || tail[0]!=='--timeout' || tail[1]!=='420' : tail[0]!=='--timeout' || tail[1]!=='120') fail('invalid runtime stop budget');
  if (process.env.FAIL_WRITER_STOP && tail.at(-1)!=='migrate') fail('writer stop failed');
  if (process.env.FAIL_MIGRATION_STOP && tail.at(-1)==='migrate') fail('migration stop failed');
  for (const c of Object.values(state.containers)) if(c.Config.Labels['com.docker.compose.project']===config.name && tail.includes(c.Config.Labels['com.docker.compose.service']) && !(process.env.COMPOSE_WORKER_STOP_NOOP && c.Config.Labels['com.docker.compose.service']==='worker')) c.State={Status:'exited',Running:false,ExitCode:c.State.ExitCode ?? 0};
  state.writerStopAttempted=true;
  out('');
 }
 if (op==='run') {
  const verification=tail.slice(tail.indexOf('db:row-security')).join(' ');
  if (!['db:row-security verify','db:row-security verify --plan-rollback','db:row-security verify --shared-chat-rollback','db:row-security verify --t3-control-rollback','db:row-security verify --member-tools-rollback'].includes(verification)) fail('unexpected maintenance command');
  if (files.at(-1)?.endsWith('/rollback.json') && tail.includes(process.env.FAIL_PREVIOUS_WRITER)) fail('incompatible row policies');
  if (process.env.FAIL_DATABASE_VERIFY) fail('database verification failed');
  if (tail.at(-1)==='--plan-rollback') {
    if (process.env.FAIL_COMPUTER_ROLLBACK) fail('computer operation still unsettled');
    out('rollback-writers=' + (process.env.ROLLBACK_WRITERS || 'standard'));
  }
  out('');
 }
 if (op==='up') {
  const canonical=tail.includes('--exit-code-from');
  const requested=tail.filter(x=>Object.hasOwn(config.services,x));
  if(canonical && process.env.REQUIRE_WORKER_STOP && Object.values(state.containers).some(c=>c.Config.Labels['com.docker.compose.project']===config.name && c.Config.Labels['com.docker.compose.service']==='worker' && !['created','exited','dead'].includes(c.State.Status))) fail('worker is still writing before migration');
  if(canonical && process.env.REQUIRE_RETIRED_STOP && Object.values(state.containers).some(c=>c.Config.Labels['com.docker.compose.project']===config.name && c.Config.Labels['com.docker.compose.service']==='scheduler' && !['created','exited','dead'].includes(c.State.Status))) fail('retired writer is active');
  if(canonical && process.env.REQUIRE_EXTRA_STOP && Object.values(state.containers).some(c=>c.Config.Labels['com.docker.compose.service']==='scheduler' && c.State.Status==='running')) fail('old extra writer is running');
  if(canonical && process.env.MIGRATION_MISSING_CONTAINER) out('');
  const rollback=files.at(-1)?.endsWith('/rollback.json') || tail.includes('--build');
  if (process.env.FAIL_UP && !rollback && !canonical && requested.includes('api')) { state.failedRollout=true; fail('up failed'); }
  if(canonical && process.env.FAIL_MIGRATION) fail('migration failed');
  if (process.env.FAIL_ROLLBACK_UP && rollback) fail('rollback up failed');
  if (process.env.RETAG_BEFORE_UP && !rollback) {
   for(const value of Object.values(config.services)) {
    for (const old of Object.values(state.images)) old.RepoTags=old.RepoTags.filter(ref=>ref!==value.image);
    state.images['sha256:'+'a'.repeat(64)].RepoTags.push(value.image);
   }
  }
  let services=config.services;
  if (files.length>1) {
   const override=JSON.parse(fs.readFileSync(files.at(-1),'utf8'));
   services=Object.fromEntries(Object.entries(config.services).map(([name,value])=>[name,{...value,...override.services[name]}]));
  }
  for (const [name,value] of Object.entries(services)) {
   if(requested.length && !requested.includes(name)) continue;
   if (value.profiles && !activeProfiles.some(p=>p==='*' || value.profiles.includes(p))) continue;
   const image=Object.values(state.images).find(im=>im.Id===value.image || im.RepoTags.includes(value.image));
   if (!image) fail('up image missing for '+name);
   let container=Object.values(state.containers).find(c=>c.Config.Labels['com.docker.compose.project']===config.name && c.Config.Labels['com.docker.compose.service']===name);
   if (!container) {
    const cid=crypto.createHash('sha256').update(config.name+'/'+name).digest('hex');
    container={Id:cid,Name:'/'+config.name+'-'+name+'-1',Config:{Labels:{'com.docker.compose.project':config.name,'com.docker.compose.service':name}},State:{Status:'running'},Mounts:[]};
    state.containers[cid]=container;
   }
   container.Image=(process.env.UP_IMAGE_MISMATCH && !rollback && name==='api') ? 'sha256:'+'a'.repeat(64) : (process.env.ROLLBACK_IMAGE_MISMATCH && rollback && name==='api') ? 'sha256:'+'c'.repeat(64) : image.Id;container.Config.Image=value.image;
   container.State=canonical ? {Status:process.env.MIGRATION_STAYS_RUNNING ? 'running' : 'exited',Running:Boolean(process.env.MIGRATION_STAYS_RUNNING),ExitCode:Number(process.env.MIGRATION_EXIT_CODE || 0)} : {Status:'running',Running:true,ExitCode:0};
   if(canonical && process.env.MIGRATION_WRONG_IMAGE) container.Image='sha256:'+'a'.repeat(64);
  }
  if (!canonical && (!requested.length || requested.includes('api'))) state.ups++;out('');
 }
 fail('unsupported Compose shape: '+key,2);
}
fail('unsupported Docker shape: '+key,2);
`;

export function fixture() {
  return createFixture(realpathSync(mkdtempSync(path.join(os.tmpdir(), "rakazo-deploy-"))));
}

function createFixture(root: string) {
  temporaryDirectories.push(root);
  const upstream = path.join(root, "upstream");
  const checkout = path.join(root, "checkout with spaces");
  const bin = path.join(root, "bin");
  mkdirSync(upstream);
  git(upstream, "init", "-q", "-b", "main");
  const first = commit(upstream, "first");
  git(root, "clone", "-q", upstream, checkout);
  write(path.join(checkout, ".env"), "RAKAZO_HOST=app.example.test\n");
  const dockerRoot = path.join(root, "Docker storage with spaces");
  mkdirSync(dockerRoot);
  const stateFile = path.join(root, "docker-state.json");
  const log = path.join(root, "commands.log");
  const argvLog = path.join(root, "docker-arguments.log");
  const eventsLog = path.join(root, "events.log");
  const composeSelectorsLog = path.join(root, "compose-selectors.log");
  const firstImage = `sha256:${"a".repeat(64)}`;
  const databaseImage = `sha256:${"c".repeat(64)}`;
  const project = "example-prod";
  const serviceImages: Record<string, string> = {
    api: firstImage,
    web: firstImage,
    postgres: databaseImage,
    worker: firstImage,
  };
  const images: Record<string, ImageRecord> = {
    [firstImage]: {
      Id: firstImage,
      RepoTags: ["example/app:local"],
      RepoDigests: [],
      Config: { Labels: {} },
    },
    [databaseImage]: {
      Id: databaseImage,
      RepoTags: ["postgres:16"],
      RepoDigests: [],
      Config: { Labels: {} },
    },
  };
  const containers = Object.fromEntries(
    Object.entries(serviceImages).map(([service, image], index) => {
      const id = String(index + 1).repeat(64);
      return [
        id,
        {
          Id: id,
          Name: `/${project}-${service}-1`,
          Image: image,
          Config: {
            Image: service === "postgres" ? "postgres:16" : "example/app:local",
            Labels: {
              "com.docker.compose.project": project,
              "com.docker.compose.service": service,
            },
          },
          State: { Status: "running" },
          Mounts: [],
        },
      ];
    }),
  );
  const initial: DockerState = {
    daemonId: "d".repeat(64),
    dockerRoot,
    context: "default",
    endpoint: "unix:///var/run/docker.sock",
    initialRevision: first,
    config: {
      name: project,
      services: {
        api: {
          image: "example/app:local",
          build: { context: "../.." },
          environment: { DATABASE_URL: "postgres://runtime:fixture-secret@database/app" },
        },
        web: { image: "example/app:local", build: { context: "../.." } },
        postgres: { image: "postgres:16" },
        worker: {
          image: "example/app:local",
          build: { context: "../.." },
          environment: { DATABASE_URL: "postgres://runtime:fixture-secret@database/app" },
        },
        migrate: {
          image: "example/app:local",
          build: { context: "../.." },
          environment: { DATABASE_URL: "postgres://runtime:fixture-secret@database/app" },
        },
      },
    },
    images,
    containers,
    builders: {},
    volumes: {},
    readyAttempts: 0,
    builds: 0,
    pulls: 0,
    lastBuiltId: null,
    ups: 0,
    prunes: 0,
    bootstraps: 0,
    removed: [],
    activeProfiles: [],
  };
  write(stateFile, JSON.stringify(initial));
  // The extensionless stubs use require even when TMPDIR is inside an ESM project.
  write(path.join(bin, "package.json"), '{"type":"commonjs"}\n');
  // Model only the two Compose selectors commonly removed by sudo env_reset.
  write(
    path.join(bin, "sudo"),
    '#!/bin/bash\nunset COMPOSE_PROJECT_NAME COMPOSE_PROFILES\nexec "$@"\n',
    0o755,
  );
  write(
    path.join(bin, "timeout"),
    '#!/bin/bash\nprintf "%s\\0" "$@" >> "$TIMEOUT_LOG"\nprintf "\\0" >> "$TIMEOUT_LOG"\nwhile [[ "$1" == --* ]]; do shift; done\nshift\nexec "$@"\n',
    0o755,
  );
  write(path.join(bin, "docker"), dockerStub, 0o755);
  write(
    path.join(bin, "git"),
    '#!/bin/bash\nif [[ "$1" == fetch || "$1" == reset ]]; then printf "git %s\\n" "$*" >> "$EVENTS_LOG"; fi\nexec /usr/bin/git "$@"\n',
    0o755,
  );
  write(
    path.join(bin, "curl"),
    `#!/bin/bash\necho "curl \${*: -1}" >> "$COMMAND_LOG"\n[[ -z "\${FAIL_HEALTH:-}" ]]\n`,
    0o755,
  );
  write(path.join(bin, "flock"), `#!/bin/bash\n[[ -z "\${LOCK_HELD:-}" ]]\n`, 0o755);
  write(
    path.join(bin, "df"),
    `#!/usr/bin/env node
const fs = require('node:fs');
const state = JSON.parse(fs.readFileSync(process.env.DOCKER_STATE, 'utf8'));
const args = process.argv.slice(2), p = args.at(-1);
fs.appendFileSync(process.env.EVENTS_LOG, 'df ' + JSON.stringify(args) + '\\n');
if (process.env.FAIL_DF || (process.env.FAIL_DF_PATH && p.includes(process.env.FAIL_DF_PATH))) process.exit(1);
if (process.env.DF_RAW !== undefined) { fs.writeFileSync(1, process.env.DF_RAW); process.exit(0); }
const isDocker = p === state.dockerRoot;
const value = isDocker ? process.env.DOCKER_FREE_KB : process.env.APP_FREE_KB;
const reads = process.env.FREE_KB ?? '52428800';
const free = value === undefined ? reads : value;
const after = isDocker ? process.env.DOCKER_FREE_AFTER_PRUNE : process.env.APP_FREE_AFTER_PRUNE;
const afterBootstrap = isDocker ? process.env.DOCKER_FREE_AFTER_BOOTSTRAP : process.env.APP_FREE_AFTER_BOOTSTRAP;
const afterPull = isDocker ? process.env.DOCKER_FREE_AFTER_PULL : process.env.APP_FREE_AFTER_PULL;
const available = state.pulls && afterPull !== undefined ? afterPull : state.prunes && after !== undefined ? after : state.bootstraps && afterBootstrap !== undefined ? afterBootstrap : free;
console.log('Filesystem 1024-blocks Used Available Capacity Mounted on');
console.log('/dev/fake 104857600 0 ' + available + ' 0% /');
`,
    0o755,
  );
  write(
    path.join(bin, "mv"),
    `#!/usr/bin/env node
const fs=require('node:fs'), cp=require('node:child_process'), path=require('node:path');
const args=process.argv.slice(2), target=args.at(-1), source=args.at(-2);
if (process.env.FAIL_LEGACY_PUBLISH && path.basename(target)==='.last-deployed-revision') process.exit(1);
if (path.basename(target)==='state.json') {
 const candidate=JSON.parse(fs.readFileSync(source,'utf8'));
 const old=fs.existsSync(target) ? JSON.parse(fs.readFileSync(target,'utf8')) : null;
 if (process.env.FAIL_FIRST_STATE_PUBLISH && !old) process.exit(1);
 if (process.env.FAIL_LEDGER_PUBLISH && old && candidate.images.length > old.images.length) process.exit(1);
 if (process.env.FAIL_LEDGER_SHRINK_PUBLISH && old && candidate.images.length < old.images.length) { fs.appendFileSync(process.env.EVENTS_LOG,'state ledger shrink publication failed\\n'); process.exit(1); }
 if (process.env.FAIL_HEALTHY_PUBLISH && candidate.healthy && (!old || candidate.healthy.revision !== old.healthy?.revision)) process.exit(1);
}
const priorRevision=path.basename(target)==='state.json' && fs.existsSync(target) ? JSON.parse(fs.readFileSync(target,'utf8')).healthy?.revision : null;
const result=cp.spawnSync('/bin/mv',args,{stdio:'inherit'});
if (process.env.FAIL_AFTER_HEALTHY_PUBLISH && path.basename(target)==='state.json' && result.status===0) { const committed=JSON.parse(fs.readFileSync(target,'utf8')); if(committed.healthy && committed.healthy.revision!==priorRevision) process.exit(1); }
process.exit(result.status ?? 1);
`,
    0o755,
  );
  const holdReady = path.join(root, "command-ready"),
    holdRelease = path.join(root, "command-release");
  const env = {
    PATH: [bin, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    HOME: root,
    COMMAND_LOG: log,
    DOCKER_ARGUMENTS_LOG: argvLog,
    COMPOSE_SELECTORS_LOG: composeSelectorsLog,
    EVENTS_LOG: eventsLog,
    DOCKER_STATE: stateFile,
    HOLD_READY: holdReady,
    HOLD_RELEASE: holdRelease,
    TIMEOUT_LOG: path.join(root, "timeouts.log"),
    RAKAZO_DEPLOY_DIR: checkout,
    RAKAZO_DEPLOY_HEALTH_INTERVAL: "0",
  };
  const state = (): DockerState => JSON.parse(readFileSync(stateFile, "utf8"));
  const update = (change: (value: DockerState) => void) => {
    const value = state();
    change(value);
    write(stateFile, JSON.stringify(value));
  };
  const dockerArguments = (): string[][] => {
    if (!existsSync(argvLog)) return [];
    const raw = readFileSync(argvLog, "utf8");
    if (raw.length === 0) return [];
    const words = raw.split("\0");
    let offset = 0;
    const commands: string[][] = [];
    while (offset < words.length - 1) {
      const countText = words[offset++]!;
      expect(countText).toMatch(/^[1-9][0-9]*$/);
      const count = Number(countText);
      expect(Number.isSafeInteger(count) && count <= words.length - offset - 1).toBe(true);
      const command = words.slice(offset, offset + count);
      offset += count;
      commands.push(command);
    }
    expect(offset).toBe(words.length - 1);
    expect(words[offset]).toBe("");
    return commands;
  };
  const stateDirectory = path.join(checkout, ".git", "coginebot-deploy");
  const recordPath = path.join(stateDirectory, "state.json");
  return {
    root,
    upstream,
    checkout,
    bin,
    first,
    firstImage,
    databaseImage,
    dockerRoot,
    project,
    stateDirectory,
    recordPath,
    state,
    update,
    env,
    holdReady,
    holdRelease,
    next: (message = "next") => commit(upstream, message),
    run(overrides: Record<string, string> = {}) {
      const result = spawnSync("/bin/bash", [path.join(repoRoot, "infra/compose/deploy-main.sh")], {
        cwd: root,
        env: { ...env, ...overrides },
        encoding: "utf8",
        timeout: 20_000,
      });
      expect(result.error).toBeUndefined();
      return result;
    },
    start(overrides: Record<string, string> = {}) {
      const child = spawn("/bin/bash", [path.join(repoRoot, "infra/compose/deploy-main.sh")], {
        cwd: root,
        env: { ...env, ...overrides },
        detached: true,
      });
      if (!child.pid) throw new Error("Fixture child did not start");
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      const result = new Promise<ScriptResult>((resolve, reject) => {
        const deadline = setTimeout(() => signalGroup(child.pid!, "SIGKILL"), 20_000);
        child.on("error", reject);
        child.on("close", (status, signal) => {
          clearTimeout(deadline);
          resolve({ status, signal, stdout, stderr });
        });
      });
      const running = { pid: child.pid, result };
      runningScripts.add(running);
      return running;
    },
    commands: (): string[] =>
      existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : [],
    events: (): string[] =>
      existsSync(eventsLog)
        ? readFileSync(eventsLog, "utf8").trim().split("\n").filter(Boolean)
        : [],
    dockerArguments,
    cliSelectors: (): { project: string | null; profiles: string | null }[] =>
      existsSync(composeSelectorsLog)
        ? readFileSync(composeSelectorsLog, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
    composeArguments: (op: string) =>
      dockerArguments().filter((args) => composeOperation(args)[0] === op),
    record: (): DeploymentRecord => JSON.parse(readFileSync(recordPath, "utf8")),
    readyAttempts: () => state().readyAttempts,
    clearLogs() {
      for (const file of [log, argvLog, eventsLog, env.TIMEOUT_LOG, composeSelectorsLog])
        write(file, "");
      update((s) => {
        s.readyAttempts = 0;
      });
    },
    timeouts: () =>
      existsSync(env.TIMEOUT_LOG)
        ? readFileSync(env.TIMEOUT_LOG, "utf8").replaceAll("\0", " ")
        : "",
    head: () => git(checkout, "rev-parse", "HEAD"),
    deployed: () =>
      existsSync(path.join(checkout, ".last-deployed-revision"))
        ? readFileSync(path.join(checkout, ".last-deployed-revision"), "utf8").trim()
        : undefined,
  };
}

export function assertNoUnsafeCleanup(deploy: ReturnType<typeof fixture>) {
  for (const raw of deploy.dockerArguments()) {
    const args = dockerOperation(raw);
    expect(args).not.toContain("--use");
    expect(args).not.toContain("system");
    expect(args).not.toContain("--force-rm");
    expect(args).not.toContain("-v");
    expect(args.slice(0, 2)).not.toEqual(["builder", "prune"]);
    expect(args.slice(0, 2)).not.toEqual(["image", "prune"]);
    expect(args.slice(0, 2)).not.toEqual(["volume", "rm"]);
    const compose = composeOperation(raw);
    if (compose[0] === "build" && !compose.includes("--help")) {
      expect(compose[1]).toBe("--builder");
      expect(compose[2]).toMatch(/^coginebot-deploy-[a-f0-9]{32}$/);
    }
    if (compose[0] === "up") {
      expect(compose).toContain("--no-build");
      expect(compose[compose.indexOf("--pull") + 1]).toBe("never");
      expect(
        raw.some((arg) => arg.endsWith("/forward.json") || arg.endsWith("/rollback.json")),
      ).toBe(true);
    }
    if (args[0] === "image" && args[1] === "rm") {
      expect(args).toHaveLength(3);
      expect(args[2]).toMatch(/^coginebot-deploy-[a-f0-9]{32}:[a-f0-9]{64}$/);
    }
  }
}

export function dockerOperation(args: string[]) {
  return args[0] === "--host" || args[0] === "--context" ? args.slice(2) : args;
}
export function composeOperation(args: string[]) {
  const command = dockerOperation(args);
  let index = 1;
  while (
    ["--env-file", "-f", "--file", "-p", "--project-name", "--profile"].includes(
      command[index] || "",
    )
  )
    index += 2;
  return command[0] === "compose" ? command.slice(index) : [];
}
export function prime(deploy: ReturnType<typeof fixture>) {
  const result = deploy.run();
  expect(result.status, result.stderr).toBe(0);
  deploy.clearLogs();
  return deploy.record();
}

// The deployment owner is derived from the absolute checkout path. Each file
// keeps one successful setup and restores a private copy to that same path.
// afterEach removes the working tree, including the Git repos and Docker state.
let preparedRoot: string | undefined;
let prepared: ReturnType<typeof fixture> | undefined;

afterAll(() => {
  if (preparedRoot) rmSync(preparedRoot, { recursive: true, force: true });
});

export function deployedFixture() {
  preparedRoot ??= realpathSync(mkdtempSync(path.join(os.tmpdir(), "rakazo-prepared-")));
  const root = path.join(preparedRoot, "work");
  const snapshot = path.join(preparedRoot, "snapshot");
  if (existsSync(root)) throw new Error("The prepared deployment is already in use");
  if (!prepared) {
    mkdirSync(root);
    const deploy = createFixture(root);
    prime(deploy);
    // The script checks exact file and directory modes, including the private state directory.
    execFileSync("/bin/cp", ["-pR", root, snapshot]);
    Object.freeze(deploy.env);
    prepared = Object.freeze(deploy);
  } else {
    temporaryDirectories.push(root);
    execFileSync("/bin/cp", ["-pR", snapshot, root]);
  }
  return prepared;
}

export function expectAdmissionFailure(
  deploy: ReturnType<typeof fixture>,
  result: ReturnType<ReturnType<typeof fixture>["run"]>,
) {
  expect(result.status, result.stderr).not.toBe(0);
  expect(
    deploy.events().some((line) => line.startsWith("git fetch") || line.startsWith("git reset")),
  ).toBe(false);
  expect(
    deploy
      .dockerArguments()
      .some((args) => composeOperation(args)[0] === "build" && !args.includes("--help")),
  ).toBe(false);
  expect(deploy.head()).toBe(deploy.first);
  expect(deploy.deployed()).toBeUndefined();
  assertNoUnsafeCleanup(deploy);
}
export function imageMutations(deploy: ReturnType<typeof fixture>) {
  return deploy
    .dockerArguments()
    .map(dockerOperation)
    .filter((args) => args[0] === "image" && ["tag", "rm"].includes(args[1] || ""));
}
