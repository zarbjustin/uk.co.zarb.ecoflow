'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const ts=require('typescript');
const root=path.resolve(__dirname,'..');

function duplicates(raw) {
  const found=[];
  const visit=node=>{
    if(ts.isObjectLiteralExpression(node)){
      const seen=new Set();
      for(const prop of node.properties){
        const key=prop.name.text;
        if(seen.has(key)) found.push(key);
        seen.add(key);
      }
    }
    ts.forEachChild(node,visit);
  };
  visit(ts.parseJsonText('check.json',raw));
  return found;
}
test('duplicate detection uses decoded keys per object including arrays',()=>{
  assert.deepEqual(duplicates('[{"ab":1,"a\\u0062":2},{"ab":3}]'),['ab']);
  assert.deepEqual(duplicates('{"x":{"a":1},"y":{"a":2}}'),[]);
});
test('first-party JSON cannot silently overwrite a key',()=>{
  const roots=new Set(['.homeycompose','disabled-drivers','docs','drivers','locales','settings','test','widgets',
    '.eslintrc.json','.homeychangelog.json','app.json','package.json','package-lock.json','tsconfig.json']);
  function scan(dir){
    for(const file of fs.readdirSync(dir,{withFileTypes:true})){
      if(dir===root&&!roots.has(file.name))continue;
      if(['node_modules','.git','.homeybuild','coverage','env.json','dist'].includes(file.name)) continue;
      const name=path.join(dir,file.name);
      if(file.isDirectory())scan(name);
      if(!file.isFile()||!file.name.endsWith('.json'))continue;
      const raw=fs.readFileSync(name,'utf8');
      const keys=duplicates(raw);
      assert.deepEqual(keys,[],path.relative(root,name)+' '+keys.join(','));
    }
  }
  scan(root);
});
function contract(value,key=''){
  if(typeof value==='string'){
    assert.ok(value.trim(),key);
    return (value.match(/__[\w.]+__|\{\{[^}]+\}\}|\[\[[^\]]+\]\]/g)||[]).sort();
  }
  assert.ok(value && typeof value==='object',key);
  return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,contract(v,key+'.'+k)]));
}
for(const file of fs.readdirSync(path.join(root,'locales')).filter(f=>f.endsWith('.json'))){
  test(file+' matches English keys and placeholders',()=>{
    const actual=contract(require('../locales/'+file));
    assert.deepEqual(actual,contract(require('../locales/en.json')));
  });
}
