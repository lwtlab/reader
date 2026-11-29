import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

test('media probe keeps the explicit native executor, exit status and config details inside encrypted-log transport',()=>{
  const root=mkdtempSync(path.join(os.tmpdir(),'reader runtime host '));
  try{
    const source=path.join(root,'source'),media=path.join(source,'apps/hear/apps/desktop/scripts');
    const config=path.join(source,'apps/hear/apps/desktop/.cache/ffmpeg-lgpl/ffmpeg-7.1.5/ffbuild');
    mkdirSync(media,{recursive:true});mkdirSync(config,{recursive:true});mkdirSync(path.join(source,'apps/reader/scripts'),{recursive:true});
    // Authored JS stands in for a native executable's script protocol, not real media output.
    writeFileSync(path.join(media,'build-ffmpeg-lgpl.sh'),`const fs=require('node:fs');if(process.argv[2]!=='--reader-media')process.exit(9);console.log('SYNTHETIC_PRIVATE_MEDIA');fs.writeFileSync('executor-ran','yes');process.exit(Number(process.env.PROBE_EXIT));`);
    writeFileSync(path.join(config,'config.log'),'SYNTHETIC_PRIVATE_CONFIG\n');
    writeFileSync(path.join(source,'apps/reader/scripts/reader-media-contract.mjs'),`import {readFileSync} from 'node:fs';export function verifyReaderMediaTools(){if(readFileSync('executor-ran','utf8')!=='yes')throw Error('executor missing');}`);
    // Resolve the public runner from this original checkout while the child cwd stays allowlisted.
    const probe=fileURLToPath(new URL('./runtime-host-probe.mjs',import.meta.url));
    const wrapper=fileURLToPath(new URL('./private-step.mjs',import.meta.url));
    for(const exit of [0,7]){
      const result=spawnSync(process.execPath,[wrapper,'media-probe','source',process.execPath,probe,'media'],{
        cwd:root,env:{...process.env,RUNNER_TEMP:root,READER_RUNTIME_BUILD_SHELL:process.execPath,PROBE_EXIT:String(exit)},encoding:'utf8',timeout:15000,
      });
      assert.equal(result.status,exit===0?0:1,result.stdout+result.stderr);
      assert.doesNotMatch(result.stdout+result.stderr,/SYNTHETIC_PRIVATE/);
    }
    const log=readFileSync(path.join(root,'reader-private-build.log'),'utf8');
    assert.match(log,/SYNTHETIC_PRIVATE_MEDIA/);assert.match(log,/SYNTHETIC_PRIVATE_CONFIG/);
  }finally{rmSync(root,{recursive:true,force:true});}
});
