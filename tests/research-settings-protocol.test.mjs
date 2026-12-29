import test from 'node:test';import assert from 'node:assert/strict';import {createHash} from 'node:crypto';
import {parseResearchFields,parseResearchChanges,researchPatchJson,parseResearchSettingsRequest,parseResearchSettingsReport,parseResearchSettingsResult} from '../host/research-settings-protocol.mjs';import {validateResult} from '../host/observation-protocol.mjs';import {researchFixture,begin,save,identity,report} from './fixtures/research-settings.mjs';
test('strict field origins, exact patches and static malformed request errors refuse coercion',()=>{
 for(const [origin,value] of [['default','automatic'],['declared-null','automatic'],['default','required'],['declared-null','required'],['declared','required'],['declared','disabled']])assert.deepEqual(parseResearchFields({research_policy:{origin,value}}),{research_policy:{origin,value}});
 for(const bad of [{research_policy:{origin:'declared',value:'automatic'}},{research_policy:{origin:'default',value:'disabled'}},{research_policy:{origin:'declared-null',value:'disabled'}},{research_policy:{origin:'declared',value:null}},{research_policy:{origin:'declared',value:'Required'}},[]])assert.throws(()=>parseResearchFields(bad));
 for(const bad of [{},{research_policy:{action:'set',value:null}},{research_policy:{action:'set',value:true}},{research_policy:{action:'set',value:'automatic'}},{research_policy:{action:'clear',value:'required'}},{research_policy:{action:'set',value:'disabled'},other:{action:'clear'}}])assert.throws(()=>parseResearchChanges(bad));
 const circular={action:'retained'};circular.PRIVATE_CANARY=circular;for(const q of [circular,{action:'retained',PRIVATE_CANARY:1n},{action:'save',...identity,reference:'a'.repeat(64),changes:{research_policy:{action:'set',value:'x'.repeat(17000)}}}])assert.throws(()=>parseResearchSettingsRequest(q),e=>e.message==='Research settings response refused');
});
test('all three independent canonical vectors preserve decoded JSON equivalence and distinguish set/clear',()=>{
 const expected={required:'e0ca44d696bb617585970e734cabdc5d89288816044d426d170ed0600d11fb58',disabled:'ade05bb2ed444e73e778e9bf25f15ad8a54b7665cbfa03d3c36312d76a939214',clear:'9f54ed0a40d2370c3f16ae62cf0e226d0717515aff6e6a881fecd0909c568857'};
 for(const value of Object.keys(expected)){const patch={research_policy:value==='clear'?{action:'clear'}:{value,action:'set'}},raw=researchPatchJson(patch),prefix='urn:remarkable-buddies:research-settings-patch:v1:';assert.equal(Buffer.byteLength(raw),value==='clear'?38:55);assert.equal(createHash('sha256').update(prefix+raw).digest('hex'),expected[value]);assert.equal(researchPatchJson(JSON.parse(JSON.stringify(patch).replace('required','req\\u0075ired'))),raw);}
});
test('public and private phase matrices reject restart claims, extra intent, bad origin and mismatched identity',async()=>{
 const f=researchFixture(),reference=await begin(f),value=await save(f,reference),context={action:'save',...identity,reference};assert.equal(parseResearchSettingsResult(value,context,validateResult),value);
 for(const mutate of [v=>v.research_settings.report.runtime_activation='restart-required',v=>v.research_settings.current.research_policy.origin='default',v=>v.research_settings.intent={},v=>v.observation.boot_id='99999999-9999-4999-8999-999999999999']){const bad=structuredClone(value);mutate(bad);assert.throws(()=>parseResearchSettingsResult(bad,context,validateResult));}
 for(const r of [report('inspect','read-only',null),{...report('status','unresolved'),disk_readback_verified:true},{...report('apply','unknown',null,'conflict')},{...report('inspect','read-only',null,'unavailable'),runtime_activation:'restart-required'}])assert.throws(()=>parseResearchSettingsReport(r,r.operation));f.research.invalidate();
});
test('clear verifies the reporting Buddy version default without setting a value',async()=>{
 const f=researchFixture();
 f.researchState.document.research_policy='required';
 f.researchState.onPrepare=r=>{
  if(r.outcome==='prepared')r.data.after.research_policy.value='automatic';
  return r;
 };
 f.researchState.onApply=r=>{
  if(r.outcome==='verified')r.data.current.research_policy.value='automatic';
  return r;
 };
 const reference=await begin(f);
 const result=await save(f,reference,'clear');
 assert.equal(result.research_settings.state,'verified');
 assert.deepEqual(result.research_settings.current.research_policy,{origin:'default',value:'automatic'});
 assert.equal(Object.hasOwn(f.researchState.document,'research_policy'),false);
 f.research.invalidate();
});
