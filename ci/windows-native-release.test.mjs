import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const available=process.platform!=='win32'&&['cmake','ninja'].every(file=>spawnSync(file,['--version'],{stdio:'ignore'}).status===0);
test('a real multi-config probe uses Release while retaining the real compiler check', {skip:!available},()=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'reader multi config probe '));
  try{
    const project=path.join(root,'project'),probe=path.join(project,'probe');mkdirSync(probe,{recursive:true});
    writeFileSync(path.join(project,'CMakeLists.txt'),'cmake_minimum_required(VERSION 3.21)\nproject(control LANGUAGES CXX)\ntry_compile(accepted PROJECT authored SOURCE_DIR "${CMAKE_CURRENT_SOURCE_DIR}/probe" BINARY_DIR "${CMAKE_CURRENT_BINARY_DIR}/probe-build" OUTPUT_VARIABLE detail)\nif(NOT accepted)\n message(FATAL_ERROR "${detail}")\nendif()\n');
    writeFileSync(path.join(probe,'CMakeLists.txt'),'cmake_minimum_required(VERSION 3.21)\nproject(authored LANGUAGES CXX)\nadd_executable(authored probe.cpp)\n');
    writeFileSync(path.join(probe,'probe.cpp'),'#ifndef NDEBUG\n#error Authored negative control: probe must use Release\n#endif\nint main(){return 0;}\n');
    const env={...process.env};delete env.CMAKE_TOOLCHAIN_FILE;
    const control=spawnSync('cmake',['-G','Ninja Multi-Config','-S',project,'-B',path.join(root,'control'),'-DCMAKE_BUILD_TYPE=Release'],{env,encoding:'utf8',timeout:60000});
    assert.notEqual(control.status,0);assert.match(control.stdout+control.stderr,/Authored negative control/);
    const fixed=spawnSync('cmake',['-G','Ninja Multi-Config','-S',project,'-B',path.join(root,'fixed'),'-DCMAKE_BUILD_TYPE=Release'],{env:{...env,CMAKE_TOOLCHAIN_FILE:fileURLToPath(new URL('./windows-native-release.cmake',import.meta.url))},encoding:'utf8',timeout:60000});
    assert.equal(fixed.status,0,fixed.stdout+fixed.stderr);
  }finally{rmSync(root,{recursive:true,force:true});}
});
