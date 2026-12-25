'use strict';
// Catalogue evidence, never a driver registration. ES61 is a proposed host
// prefix pending independent identity and firmware evidence. The schema
// establishes field names only. There is no network, pairing or Energy path.
const profile=Object.freeze({
  product:'STREAM 3000',prefixCandidate:'ES61',revision:'26160a94eff37ae0fc319e8716dce0df2020477d',
  readOnly:Object.freeze([3,11,0x1001,0x1004,0x020c,0x020e,0x2400]),
});
function qualify(sample){
  const pending=[];
  if(sample?.product!==profile.product||sample?.host!==true||sample?.expansion!==false)pending.push('host');
  if(sample?.prefix!==profile.prefixCandidate||sample?.identityVerified!==true)pending.push('identity');
  if(sample?.role!=='main'||sample?.sameGroup!==true||sample?.sameFirmware!==true)pending.push('route');
  if(sample?.serialBeforeAfter!==true||sample?.distinctEndpoint!==true)pending.push('endpoint');
  if(!profile.readOnly.every(offset=>sample?.verifiedFields?.[offset]===true))pending.push('fields');
  if(sample?.matchedNativeCharge!==true||sample?.matchedNativeDischarge!==true||sample?.matchedNativeIdle!==true)pending.push('direction');
  return {pending,profileOnly:true,admitted:false};
}
module.exports={profile,qualify};
