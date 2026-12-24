import test from 'node:test';
import assert from 'node:assert/strict';
import { fnv1a, PacketParser } from './protocol.js';

function packet(jpeg, prediction, checksum=fnv1a(jpeg)) {
  const json=Buffer.from(JSON.stringify(prediction));
  const head=Buffer.alloc(8), tail=Buffer.alloc(8);
  head.write('ICUP'); head.writeUInt32LE(jpeg.length,4);
  tail.writeUInt32LE(checksum,0); tail.writeUInt32LE(json.length,4);
  return Buffer.concat([head,jpeg,tail,json]);
}
test('FNV-1a known vector',()=>{
  assert.equal(fnv1a(Buffer.from('hello')),0x4f9f2cab);
});
test('fragmented and combined packets',()=>{
  const jpeg=Buffer.from([255,216,255,217]), packets=[];
  const parser=new PacketParser((j,p)=>packets.push([j,p]));
  const data=Buffer.concat([Buffer.from('noise'),packet(jpeg,{face:true}),packet(jpeg,{face:false})]);
  for(const byte of data) parser.push(Buffer.from([byte]));
  assert.equal(packets.length,2);
  assert.deepEqual(packets[0],[jpeg,{face:true}]);
  assert.equal(packets[1][1].face,false);
});
test('checksum errors do not publish',()=>{
  const errors=[];
  const parser=new PacketParser(()=>assert.fail('unexpected packet'),e=>errors.push(e));
  parser.push(packet(Buffer.from([255,216,255,217]),{},0));
  assert.equal(errors.length,1);
});
