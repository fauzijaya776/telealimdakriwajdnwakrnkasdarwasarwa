'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const historyHandler = require('../purchase_history');
test('history paginates grouped paid orders for the requesting user and bounds message size', async () => {
    let pipeline, output;
    const handler = historyHandler({ aggregate: async p => {
        pipeline = p;
        return [{ totals: [{ orders: 99, groups: 23 }], items: Array.from({length:10}, () =>
            ({ _id: { product: '📦'.repeat(200), variant: '_*' }, quantity: 3 })) }];
    } }, { button: {callback: (text,data) => data}, inlineKeyboard: rows => rows });
    await handler({ from: { id: 42 }, match: ['history_page_2','2'],
        callbackQuery: { data: 'history_page_2' }, answerCbQuery: async () => {},
        editMessageText: async (msg, buttons) => { output = { msg, buttons }; } });
    assert.deepEqual(pipeline[0].$match, { 'customerInfo.telegramUserId':'42', status:'PAID' });
    assert.equal(pipeline.at(-1).$facet.items[1].$skip, 10);
    assert.match(output.msg, /Halaman 2\/3/);
    assert.match(output.msg, /Total transaksi berhasil: 99/);
    assert.ok(output.msg.length < 4096);
    assert.deepEqual(output.buttons, [['history_page_1','history_page_3']]);
});
