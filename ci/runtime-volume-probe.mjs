import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {requireOwnedVolumeCommand} from './runtime-volume-command.mjs';

// Manual diagnostic only; all output belongs inside private-step's encrypted log.
assert.equal(process.platform,'darwin');
const {boundedStorageVolume,fillBoundedVolume,readMacStoragePlist,captureMacStorageIdentity,detachOwnedMacStorageImage}=await import(pathToFileURL(path.resolve('apps/reader/scripts/desktop-storage-volume.mjs')));
let failed=false;
for(let attempt=1;attempt<=3;attempt++){
  // Match smoke-desktop-package's actual host filesystem and temporary root.
  const root=mkdtempSync(path.join(os.tmpdir(),'reader-owned-apfs-diagnostic-'));
  const volume=boundedStorageVolume(root);let detached=false,cleanupAttempted=false,stage='open';
  try{
    await volume.open();
    stage='identity';const image=realpathSync.native(path.join(root,'storage.dmg'));
    const inventory=readMacStoragePlist(execFileSync('/usr/bin/hdiutil',['info','-plist'],{encoding:'utf8',timeout:10000}),'inventory');
    const selected=inventory.images.filter(row=>{try{return realpathSync.native(row['image-path'])===image;}catch{return false;}});assert.equal(selected.length,1);
    const device=selected[0]['system-entities'].find(e=>/^\/dev\/disk\d+$/.test(e['dev-entry']))?.['dev-entry'];assert(device);
    const identity=captureMacStorageIdentity({hostRoot:root,image,directory:volume.directory,device,marker:volume.marker});
    stage='capacity';const release=await fillBoundedVolume(volume.directory,volume.marker,volume.hostRoot);release();
    writeFileSync(path.join(volume.directory,'authored-restored.txt'),'Authored capacity diagnostic; no user data.');
    const execute=async(file,args,options)=>{
      requireOwnedVolumeCommand(file,args,device);
      try{return execFileSync(file,args,{...options,encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:8*1024*1024}).trim();}
      catch(error){
        if(args[0]==='detach'||args[0]==='eject'){
          const text=String(error.stderr??'');
          console.log(JSON.stringify({kind:'owned-detach-error-classification',attempt,operation:args[0],force:args.includes('-force'),exit:Number.isInteger(error.status)?error.status:null,busy:/busy|in use/i.test(text),permission:/permission|not permitted/i.test(text),notFound:/not found|no such|not attached/i.test(text)}));
          // Inspect handles only below this freshly created bounded volume.
          const {spawnSync}=await import('node:child_process');
          const handles=spawnSync('/usr/sbin/lsof',['-Fpcn','+D',volume.directory],{encoding:'utf8',timeout:10000,maxBuffer:1024*1024});
          console.log(JSON.stringify({kind:'owned-volume-handles',attempt,exit:handles.status,processRecords:(handles.stdout??'').split('\n').filter(l=>/^p\d+$/.test(l)).length}));
        }
        throw Object.assign(new Error('Owned hdiutil diagnostic command failed'),{code:error.status,signal:error.signal,killed:error.killed});
      }
    };
    stage='detach';cleanupAttempted=true;await detachOwnedMacStorageImage(identity,{execute});detached=true;
    console.log(JSON.stringify({kind:'owned-apfs-control',attempt,status:'PASS'}));
  }catch(error){failed=true;console.log(JSON.stringify({kind:'owned-apfs-control',attempt,status:'FAIL',stage,message:String(error.message??'Unknown diagnostic failure').slice(0,400)}));}
  finally{
    // The original guard still requires actual image absence and mount release.
    if(!cleanupAttempted||detached){try{await volume.cleanup();detached=true;}catch{failed=true;}}
    if(detached)rmSync(root,{recursive:true,force:true});
  }
  if(failed)break;
}
if(failed)process.exitCode=1;
