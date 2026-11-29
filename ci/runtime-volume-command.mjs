import assert from 'node:assert/strict';

// The caller captures this device from the original bounded-volume ownership guard.
// This adapter permits that guard's exact protocol, never arbitrary disk commands.
export function requireOwnedVolumeCommand(file,args,device){
  assert.match(device,/^\/dev\/disk\d+$/);
  const allowed=file==='/usr/bin/hdiutil'
    ? [['info','-plist'],['detach',device],['detach','-force',device]]
    : file==='/usr/sbin/diskutil' ? [['eject',device]] : [];
  assert(allowed.some(candidate=>JSON.stringify(candidate)===JSON.stringify(args)),'Unsupported owned-volume diagnostic command');
}
