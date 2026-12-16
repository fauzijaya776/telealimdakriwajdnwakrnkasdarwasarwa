'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDispatcher, connectWithRetry } = require('../bot_runtime');

test('initial MongoDB failure retries and stops after connecting', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let attempts = 0;
    const task = connectWithRetry(async () => {
        attempts++;
        if (attempts < 2) throw Error('offline');
    }, new AbortController().signal);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(5000);
    await task;
    assert.equal(attempts, 2);
});

test('a slow buyer does not block another buyer, repeated messages stay ordered and drain on shutdown', async () => {
    const errors = [], events = [];
    const queue = createDispatcher(err => errors.push(err.message), 2, 3);
    const buyer = { from: { id: 1 } };
    let resume;
    queue.dispatch(buyer, () => new Promise(resolve => { resume = resolve; }));
    queue.dispatch(buyer, () => { events.push('second'); throw Error('simulated'); });
    const pressure = queue.dispatch({ from: { id: 2 } }, () => events.push('other'));
    assert.ok(pressure instanceof Promise);
    await pressure;
    assert.deepEqual(events, ['other']);
    resume();
    await queue.drain();
    assert.deepEqual(events, ['other','second']);
    assert.deepEqual(errors, ['simulated']);
    assert.deepEqual(queue.stats(), { active: 0, queued: 0 });
});

test('a full queue resumes intake on the first free slot even when the last buyer is blocked', async () => {
    const queue = createDispatcher(() => {}, 2, 3);
    let release;
    const blocked = { from: { id: 1 } };
    queue.dispatch(blocked, () => new Promise(resolve => { release = resolve; }));
    queue.dispatch({ from: { id: 2 } }, async () => {});
    const pressure = queue.dispatch(blocked, async () => {});
    await pressure;
    assert.equal(queue.available(), 1);
    release();
    await queue.drain();
    assert.equal(queue.available(), 3);
});
