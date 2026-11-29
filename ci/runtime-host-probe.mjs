import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {mkdtempSync,readFileSync,writeFileSync,rmSync,existsSync,readdirSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

// Diagnostic output is consumed only through private-step's encrypted log boundary.
const mode=process.argv[2];
assert(['cmake','media'].includes(mode));
if(mode==='cmake'){
  const {nativeCmakeEnvironment}=await import(pathToFileURL(path.resolve('apps/reader/scripts/native-build-privacy.mjs')));
  const root=mkdtempSync(path.join(os.tmpdir(),'reader cmake host probe ')),build=path.join(root,'build');
  const exe=path.join(build,process.platform==='win32'?'Release/probe.exe':'probe');
  const run=(command,args)=>execFileSync(command,args,{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:120000});
  try{
    writeFileSync(path.join(root,'probe.cpp'),'#include <stdio.h>\nint main(){puts(__FILE__);}\n');
    writeFileSync(path.join(root,'CMakeLists.txt'),'cmake_minimum_required(VERSION 3.28)\nproject(probe LANGUAGES CXX)\nadd_executable(probe "${CMAKE_CURRENT_SOURCE_DIR}/probe.cpp")\nif(MSVC)\n target_compile_options(probe PRIVATE /FC)\nendif()\n');
    const compile=flags=>{run('cmake',['-S',root,'-B',build,'-DCMAKE_BUILD_TYPE=Release',`-DCMAKE_CXX_FLAGS=${flags}`]);run('cmake',['--build',build,'--config','Release']);return run(exe,[]).replaceAll('\\','/').trim();};
    console.log(run('cmake',['--version']));
    const control=compile('');assert(control.includes(path.basename(root)),'Negative control must expose the authored source path');
    const flags=nativeCmakeEnvironment(root).CXXFLAGS,maps=flags.match(/"-ffile-prefix-map=[^"]*"/g)??[],base=maps.reduce((v,f)=>v.replace(f,''),flags);
    const results={};
    for(const [label,options]of [['original',flags],['reversed',[base,...maps.toReversed()].join(' ')],['symmetric',[base,...maps.toReversed(),...maps].join(' ')]]){
      const output=compile(options);results[label]={reader:output.startsWith('/build/reader/'),host:output.startsWith('/build/host/'),sourceRetained:output.includes(path.basename(root)),sha256:createHash('sha256').update(output).digest('hex')};
      console.log(JSON.stringify({label,output,flags:options}));
    }
    console.log(JSON.stringify({results,compilerCache:readFileSync(path.join(build,'CMakeCache.txt'),'utf8').split('\n').filter(l=>/^CMAKE_CXX_COMPILER:|^CMAKE_GENERATOR:/.test(l))}));
    assert(results.original.reader,'Original production mapping must satisfy the contract');
  }finally{rmSync(root,{recursive:true,force:true});}
}else{
  const shell=process.env.READER_RUNTIME_BUILD_SHELL;
  assert(shell&&path.isAbsolute(shell),'Use the explicit native MSYS2 shell');
  const work=path.resolve('apps/hear/apps/desktop/.cache/ffmpeg-lgpl');
  const owned=mkdtempSync(path.join(os.tmpdir(),'reader staged media probe '));
  try{
    execFileSync(shell,['apps/hear/apps/desktop/scripts/build-ffmpeg-lgpl.sh','--reader-media'],{stdio:'inherit',timeout:25*60*1000});
    const {verifyReaderMediaTools}=await import(pathToFileURL(path.resolve('apps/reader/scripts/reader-media-contract.mjs')));
    verifyReaderMediaTools(path.join(work,'dist/bin'));
    if(process.env.READER_RUNTIME_OBJDUMP){
      assert(path.isAbsolute(process.env.READER_RUNTIME_OBJDUMP));
      for(const file of readdirSync(path.join(work,'dist/bin')).filter(name=>/\.(dll|exe)$/i.test(name))){
        const text=execFileSync(process.env.READER_RUNTIME_OBJDUMP,['-p',path.join(work,'dist/bin',file)],{encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:15_000,maxBuffer:64*1024*1024});
        console.log(JSON.stringify({file,imports:[...text.matchAll(/^\s*DLL Name:\s+([^\r\n]+)/gm)].map(match=>match[1].trim())}));
      }
    }
    const staged=path.join(owned,'tools');
    execFileSync(process.execPath,['apps/hear/apps/desktop/scripts/stage-ffmpeg.mjs','--with-ffprobe','--output',staged],{stdio:'inherit',timeout:120_000});
    // A compiler shell can accidentally satisfy missing DLLs through its PATH.
    verifyReaderMediaTools(staged,(file,args,options)=>execFileSync(file,args,{
      ...options,encoding:'utf8',stdio:['ignore','pipe','pipe'],env:{...(options?.env??process.env),PATH:'',Path:''},
    }));
  }catch(error){
    for(const relative of ['configure.log','ffmpeg-7.1.5/ffbuild/config.log','lame-configure.log','lame-make.log']){
      const file=path.join(work,relative);
      if(existsSync(file))console.log(`PRIVATE ${relative}\n`+readFileSync(file,'utf8').split(/\r?\n/).slice(-160).join('\n'));
    }
    throw error;
  }finally{rmSync(owned,{recursive:true,force:true});}
}
