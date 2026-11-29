import assert from 'node:assert/strict';
import test from 'node:test';
import {requireOwnedVolumeCommand} from './runtime-volume-command.mjs';

test('the volume diagnostic accepts only the captured device protocol and rejects wider disk operations',()=>{
  const owned='/dev/disk12';
  for(const args of [['info','-plist'],['detach',owned],['detach','-force',owned]])requireOwnedVolumeCommand('/usr/bin/hdiutil',args,owned);
  requireOwnedVolumeCommand('/usr/sbin/diskutil',['eject',owned],owned);
  for(const [file,args]of [
    ['/usr/sbin/diskutil',['eject','/dev/disk13']],
    ['/usr/sbin/diskutil',['eject','-force',owned]],
    ['/usr/sbin/diskutil',['unmountDisk',owned]],
    ['/usr/sbin/diskutil',['eraseDisk',owned]],
    ['/usr/bin/hdiutil',['detach','-force','/dev/disk13']],
    ['/usr/bin/hdiutil',['attach',owned]],
    ['/usr/bin/hdiutil',['info','-plist','extra']],
    ['/usr/bin/hdiutil',['detach',owned,'extra']],
    ['/bin/sh',['-c','authored unused command']],
  ])assert.throws(()=>requireOwnedVolumeCommand(file,args,owned));
  assert.throws(()=>requireOwnedVolumeCommand('/usr/sbin/diskutil',['eject','/'], '/'));
});
