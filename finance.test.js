import test from 'node:test';import assert from 'node:assert/strict';import {calculate5050Split} from '../src/lib/finance.js';
test('50/50 split is calculated after operating and payment costs',()=>{assert.deepEqual(calculate5050Split('10000','2000','1000'),{grossSats:'10000',operatingCostSats:'2000',paymentFeeSats:'1000',netRevenueSats:'7000',ownerShareSats:'3500',userPoolShareSats:'3500'});});
test('odd satoshi remainder is assigned to user pool without loss',()=>{const x=calculate5050Split('5','0','0');assert.equal(x.ownerShareSats,'2');assert.equal(x.userPoolShareSats,'3');});
test('rejects costs greater than revenue',()=>assert.throws(()=>calculate5050Split('10','8','3')));
test('rejects invalid split',()=>assert.throws(()=>calculate5050Split('10','0','0',5000,4000)));
