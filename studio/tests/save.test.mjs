import assert from 'node:assert/strict';
import {test} from 'node:test';
import {flushSaves,registerSave,saveKeyOwner} from '../src/renderer/save.ts';
const key=(change={})=>({key:'s',metaKey:false,ctrlKey:false,altKey:false,shiftKey:false,isComposing:false,...change});
test('Save key ownership avoids native/renderer duplicates and preserves unrelated editing chords',()=>{
 assert.equal(saveKeyOwner(key({metaKey:true}),'MacIntel'),'native');
 assert.equal(saveKeyOwner(key({ctrlKey:true}),'MacIntel'),'renderer');
 assert.equal(saveKeyOwner(key({ctrlKey:true}),'Win32'),'native');
 assert.equal(saveKeyOwner(key({ctrlKey:true}),'Linux x86_64'),'renderer');
 for(const change of [{key:'z',ctrlKey:true},{shiftKey:true,ctrlKey:true},{altKey:true,ctrlKey:true},{isComposing:true,ctrlKey:true},{metaKey:true,ctrlKey:true}])assert.equal(saveKeyOwner(key(change),'MacIntel'),undefined);
});
test('Save flushes only the current scope, awaits edits and stops on validation refusal; unmount removes stale handlers',async()=>{
 const seen=[];let permit=false;
 const off=[registerSave('configuration',async()=>{await Promise.resolve();seen.push('service');return permit;}),registerSave('configuration',async()=>{seen.push('preset');return true;}),registerSave('workspace',async()=>{seen.push('character');return true;})];
 try{assert.equal(await flushSaves('configuration'),false);assert.deepEqual(seen,['service']);permit=true;seen.length=0;assert.equal(await flushSaves('configuration'),true);assert.deepEqual(seen,['service','preset']);seen.length=0;await flushSaves('workspace');assert.deepEqual(seen,['character']);}finally{off.forEach(fn=>fn());}
 seen.length=0;assert.equal(await flushSaves('configuration'),true);assert.deepEqual(seen,[]);
});
