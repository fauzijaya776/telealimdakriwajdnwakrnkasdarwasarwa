'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createOrders } = require('../order_recovery');
const fs = require('node:fs');
const vm = require('node:vm');

function harness() {
    const state = { order: { orderId: 'A', status: 'PENDING', paymentGateway: 'pakasir', amount: 500,
        quantity: 1, productId: 'P', variantSlug: 'v', reservedItems: ['a'], customerInfo: { telegramUserId: '42' } },
        product: { variants: [{ slug: 'v', stock: ['b'], reserved_stock: ['a'] }] }, spent: 0 };
    let tail = Promise.resolve();
    const connection = { transaction(work) {
        const result = tail.then(async () => {
            const snapshot = structuredClone(state);
            const value = await work(snapshot);
            Object.assign(state, snapshot);
            return value;
        });
        tail = result.catch(() => {});
        return result;
    } };
    function model(key) {
        return { findOne: filter => ({ session: async session => {
            const row = session[key];
            if (key === 'order' && Object.entries(filter).some(([k,v]) => row[k] !== v)) return null;
            return { ...structuredClone(row), save: async function(options) {
                assert.equal(options.session, session);
                if (session.fail && key === 'order') throw Error('db failed');
                const copy = {...this};
                delete copy.save;
                session[key] = copy;
            } };
        } }) };
    }
    const Order = model('order');
    Order.findOneAndUpdate = async (filter, update) => {
        if (state.order.delivered || !filter.deliveryState.$in.includes(state.order.deliveryState)) return null;
        Object.assign(state.order, update.$set);
        return structuredClone(state.order);
    };
    Order.updateMany = async () => {};
    Order.find = filter => {
        const query = { sort: () => query, limit: () => query,
            lean: async () => state.order.deliveryState === filter.deliveryState ? [state.order] : [] };
        return query;
    };
    const User = { updateOne: async (_,update,{session}) => { session.spent += update.$inc.totalSpent; } };
    return { state, api: createOrders({ connection, Order, Product: model('product'), User }) };
}

test('unknown and pending status retain inventory, failed writes roll back expiry and a retry restores once', async () => {
    const { state, api } = harness();
    for (const status of [null,'pending','unknown','completed']) assert.equal(await api.release('A','pakasir',status), null);
    state.fail = true;
    await assert.rejects(api.release('A','pakasir','expired'));
    assert.equal(state.order.status,'PENDING');
    assert.deepEqual(state.product.variants[0].reserved_stock,['a']);
    state.fail = false;
    await Promise.all([api.release('A','pakasir','expired'),api.release('A','pakasir','expired')]);
    assert.deepEqual(state.product.variants[0].stock,['b','a']);
    assert.equal(state.order.status,'EXPIRED');
});

test('restart after paid commit recovers once, concurrent claims cannot repeat delivery', async () => {
    const {state, api} = harness();
    await Promise.all([api.settle('A','pakasir'), api.settle('A','pakasir'), api.release('A','pakasir','expired')]);
    assert.equal(state.spent,500);
    assert.equal(state.order.deliveryState,'READY');
    assert.deepEqual(state.product.variants[0].reserved_stock,[]);
    let sends = 0;
    const deliver = async order => { if (await api.claim(order.orderId)) sends++; };
    await Promise.all([api.recover(deliver),api.recover(deliver)]);
    assert.equal(sends,1);
    assert.equal(await api.claim('A',true),null);
    state.order.deliveryState = 'REVIEW';
    assert.equal(await api.claim('A'),null);
    assert.ok(await api.claim('A',true));
});

test('late payment takes fresh inventory or requests review when none remains', async () => {
    for (const stock of [[],['fresh']]) {
        const {state, api} = harness();
        await api.release('A','pakasir','expired');
        state.product.variants[0].stock = stock.slice();
        await api.settle('A','pakasir');
        assert.equal(state.order.status,'PAID');
        assert.equal(state.order.deliveryState,stock.length ? 'READY' : 'REVIEW');
        assert.deepEqual(state.order.reservedItems,stock);
        assert.deepEqual(state.product.variants[0].stock,[]);
    }
});

test('pending gets an independent first batch and status mismatches never release stock', async () => {
    const source = fs.readFileSync(require.resolve('../all'), 'utf8');
    const calls = [];
    const context = { invoiceIndexReady:true, console, paymentSessions: new Map(), terminal: require('../order_recovery').terminal,
        flagInvoiceProblem: async (id, missing) => calls.push([id, missing]),
        Order: { find: filter => ({
            select: () => ({ limit: () => ({ lean: async () => {
                assert.equal(filter.pakasirTxnId, null);
                assert.equal(filter.paymentReviewAt, null);
                return [{orderId:'interrupted'}];
            } }) }),
            sort: () => ({ limit: n => ({ lean: async () => {
            calls.push([filter.status,n]);
            return [{orderId:'x',pakasirTxnId:'tx',amount:500,status:'PENDING'}];
        } }) }) }), updateOne: async () => {} },
        qrisGw: { checkPaymentStatus: async () => ({status:'expired',amount:501}) },
        orderStore: { release: async () => calls.push('released') } };
    vm.runInNewContext(source.slice(source.indexOf('async function pakasirStatusOf'),source.indexOf('bot.action(/^cancel_payment_pakasir_')),context);
    await context.sweepPakasirOrders();
    assert.deepEqual(calls[0],['PENDING',25]);
    assert.equal(calls[1][1],5);
    assert.deepEqual(calls[2],['interrupted',true]);
    assert.equal(calls.length,3);
});

test('ambiguous duplicate hold cannot be released or delivered',async()=>{
    const {state,api}=harness();
    state.product.variants[0].reserved_stock=['a','a'];
    await assert.rejects(api.release('A','pakasir','expired'));
    await api.settle('A','pakasir');
    assert.equal(state.order.deliveryState,'REVIEW');
    assert.deepEqual(state.order.reservedItems,[]);
    assert.deepEqual(state.product.variants[0].stock,['b']);
});
