'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { saveIdentity } = require('../invoice_identity');
const pay = { txnId:'123', amount:100, qrString:'qr', realOrderId:'ALIM-1', fee:1, totalBayar:101 };

test('lost database acknowledgement retries only the same transaction ID', async () => {
    let attempts = 0;
    const Order = {updateOne:async (filter,update) => {
        assert.equal(filter.status,'PENDING');
        assert.equal(filter.orderId,'ALIM-1');
        assert.deepEqual(filter.$or,[{pakasirTxnId:null},{pakasirTxnId:'123'}]);
        assert.equal(update.$set.pakasirTxnId,'123');
        if (++attempts === 1) throw Error('connection reset');
        return { matchedCount:1, modifiedCount:0 };
    }};
    await saveIdentity(Order,'ALIM-1',100,pay);
    assert.equal(attempts,2);
});

test('unrelated, duplicate and conflicting QR identities cannot be displayed', async () => {
    let calls = 0;
    const Order = {updateOne:async () => {calls++;throw Object.assign(Error('duplicate'),{code:11000});}};
    for (const patch of [{amount:99},{txnId:''},{realOrderId:'other'},{isSandbox:true}]) {
        await assert.rejects(saveIdentity(Order,'ALIM-1',100,{...pay,...patch}));
    }
    assert.equal(calls,0);
    await assert.rejects(saveIdentity(Order,'ALIM-1',100,pay),{code:11000});
    assert.equal(calls,1);
    await assert.rejects(saveIdentity({updateOne:async()=>({matchedCount:0})},'ALIM-1',100,pay),/berubah/);
});
