'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const create = require('../broadcast_jobs');

test('restart resumes remaining recipients once even with two competing workers', async () => {
    const sent = [];
    let job, report;
    const collection = () => ({
        insertOne: async value => { job = structuredClone(value); },
        updateOne: async (filter, update) => {
            if (job?.worker !== filter.worker) return { matchedCount: 0 };
            Object.assign(job,structuredClone(update.$set));
            return { matchedCount: 1 };
        },
        findOneAndUpdate: async (filter,update) => {
            if (!job || job.leaseUntil > filter.leaseUntil.$lte) return null;
            Object.assign(job,update.$set);
            return structuredClone(job);
        },
        deleteOne: async filter => { if (job.worker === filter.worker) job = null; },
    });
    const make = () => create({collection, delay: 0, signal: new AbortController().signal,
        report: async (_,result) => { report = result; },
        send: async id => {
            sent.push(id);
            if (id === 'b') throw Error('crash after send');
            return {ok:true};
        } });
    await assert.rejects(make().start({ users:['a','b','c'], statusChat:42, result:{success:0,uncertain:0} }));
    assert.equal(job.next,2);
    job.leaseUntil = new Date(0);
    await Promise.all([make().resume(),make().resume()]);
    assert.deepEqual(sent,['a','b','c']);
    assert.equal(job,null);
    assert.equal(report.uncertain,1);
    assert.equal(report.success,2);
});

test('broadcast sends only the uploaded image bytes from a sliced Buffer', async () => {
    const image = Buffer.from('prefixJPEGsuffix').subarray(6, 10);
    let sent;
    const jobs = create({
        collection: () => ({ insertOne: async () => {}, updateOne: async () => ({ matchedCount: 1 }), deleteOne: async () => {} }),
        signal: new AbortController().signal,
        send: async (_, job, photo) => { sent = photo.source; return { ok: true }; }
    });
    await jobs.start({ users: ['a'], image, result: { success: 0 } });
    assert.deepEqual(sent, Buffer.from('JPEG'));
});
