import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('the actual Windows workflow checkout policy preserves pinned LF bytes without dirtying Git',()=>{
  const workflow=readFileSync(new URL('../.github/workflows/desktop-candidates.yml',import.meta.url),'utf8').replaceAll('\r\n','\n');
  const steps=[...workflow.matchAll(/- name: Configure canonical Windows native checkout\n        if: runner\.os == 'Windows'\n        run: \|\n((?:          [^\n]*\n)+)/g)];
  assert.equal(steps.length,2);assert.equal(steps[0][1],steps[1][1]);
  const root=mkdtempSync(path.join(os.tmpdir(),'reader native LF checkout '));
  try{
    const env={...Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('GIT_'))),GIT_CONFIG_GLOBAL:path.join(root,'global.gitconfig'),GIT_CONFIG_NOSYSTEM:'1'};
    const git=(args,cwd=root)=>execFileSync('git',args,{cwd,env,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:30000}).trim();
    writeFileSync(env.GIT_CONFIG_GLOBAL,'[core]\n autocrlf = true\n eol = crlf\n');
    const source=path.join(root,'original');mkdirSync(source);git(['init','-q',source]);
    writeFileSync(path.join(source,'.gitattributes'),'*.cpp text\n');const anchor='first pinned line\nsecond pinned line\n';writeFileSync(path.join(source,'probe.cpp'),anchor);
    git(['add','.'],source);git(['-c','user.name=Authored fixture','-c','user.email=authored@reader.invalid','commit','-qm','Authored pinned source'],source);
    git(['clone','--no-local',source,path.join(root,'control')]);const old=readFileSync(path.join(root,'control/probe.cpp'));assert(old.includes(Buffer.from('\r\n')));assert(!old.includes(Buffer.from(anchor)));
    const shell=process.platform==='win32'?path.join(process.env.ProgramFiles,'Git/bin/bash.exe'):'bash';execFileSync(shell,['-c',steps[0][1]],{cwd:root,env,stdio:'pipe',timeout:30000});
    git(['clone','--no-local',source,path.join(root,'fixed')]);assert.equal(readFileSync(path.join(root,'fixed/probe.cpp'),'utf8'),anchor);assert.equal(git(['status','--porcelain'],path.join(root,'fixed')),'');assert.equal(git(['rev-parse','HEAD'],path.join(root,'fixed')),git(['rev-parse','HEAD'],source));
  }finally{rmSync(root,{recursive:true,force:true});}
});
