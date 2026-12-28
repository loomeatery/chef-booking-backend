import test from 'node:test';
import assert from 'node:assert/strict';
import {creditTotals,startCredit,settleCredit,releaseCredit} from '../booking-credit.js';

test('credits conserve pre-tax price and card value, including sub-minimum charges',()=>{
  for(const amount of [1,50000,53951,53999,54000,64000,180000,200000]){
    const {credit,due,remaining,unused}=creditTotals(amount,180000,54000);
    assert.equal(credit+due+remaining,180000);
    assert.equal(credit+unused,amount);
    assert.ok(due===0||due>=50);
    assert.ok(Math.min(remaining,unused,credit)>=0);
  }
  assert.deepEqual(creditTotals(50000,180000,54000),{credit:50000,due:4000,remaining:126000,unused:0});
  assert.deepEqual(creditTotals(68000,180000,54000),{credit:68000,due:0,remaining:112000,unused:0});
});
test('bad inputs do not create checkout sessions',async()=>{
  const db={query:async()=>({rows:[]}),release(){}};
  for(const giftCode of ['bad','CHRIS-GIFT-001122334455']){
    await assert.rejects(startCredit({connect:async()=>db},{},{},{giftCode},1,180000,54000),/unavailable/);
  }
});
test('unverified events cannot release or charge a hold',async()=>{
  await releaseCredit(null,{status:'open'});
  const db={query:async sql=>{assert.doesNotMatch(sql,/^UPDATE/);return {rows:[{booking_id:1,due:4000,state:'held'}]}},release(){}};
  for(const diff of [{payment_status:'unpaid'},{amount_total:0},{currency:'eur'},{metadata:{booking_id:'2'}}]){
    await assert.rejects(settleCredit({connect:async()=>db},{id:'test',metadata:{booking_id:'1'},currency:'usd',amount_total:4000,status:'complete',payment_status:'paid',...diff}),/verified/);
  }
});
