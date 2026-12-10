import test from 'node:test';
import assert from 'node:assert/strict';
import {voucherAmount,voucherDate,PAYMENT_METHODS} from './src/invoice-voucher-math.mjs';

test('voucher amounts are positive exact fixed-scale strings, without conversion or rounding',()=>{
 for(const [input,currency,amount] of [['12.5','AED','12.50'],['12.5','OMR','12.500'],['٠١٢٫٥٠١','OMR','12.501'],['۱۲٫۵','AED','12.50'],['0.01','AED','0.01'],['0.001','OMR','0.001'],['9999999','OMR','9999999.000'],[' 00001.20 ','AED','1.20']])assert.deepEqual(voucherAmount(input,currency),{amount,scale:currency==='OMR'?3:2,error:null});
 assert.equal(voucherAmount('9007199.123','OMR').amount,'9007199.123');
 assert.equal(voucherAmount('12.501','AED').error,'precision');
 assert.equal(voucherAmount('12.501','OMR').amount,'12.501');
});
test('voucher rejects incomplete, zero, signed, grouped, exponent, overflow and overprecision values',()=>{
 for(const input of ['', ' ', '0','0.000','-1','+1','1e2','1,000','١٬٠٠٠','.5','5.','1..2','NaN','Infinity','10000000','9999999.001','1.0000','1'.repeat(129),null,undefined,12,{},[]])assert.notEqual(voucherAmount(input,'OMR').error,null,String(input));
 for(const currency of ['USD','omr','AED ',null,'__proto__'])assert.equal(voucherAmount('1',currency).error,'currency');
 assert.doesNotThrow(()=>JSON.stringify(voucherAmount('١٫١٢٣','OMR')));
});
test('voucher draft dates require actual bounded calendar dates and supported methods are explicit',()=>{
 for(const date of ['2000-01-01','2024-02-29','2026-12-10','2099-12-31'])assert.equal(voucherDate(date),true,date);
 for(const date of ['',null,2026,'2026-02-29','2026-02-30','1999-12-31','2100-01-01','2026-12-10T00:00:00Z','2026-13-01'])assert.equal(voucherDate(date),false,String(date));
 assert.deepEqual(PAYMENT_METHODS.map(m=>m[0]),['cash','bank-transfer','cheque','other']);
});
