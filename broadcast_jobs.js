'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: wait } = require('node:timers/promises');

// MongoDB holds the recipient snapshot and uploaded image independently of local disk.
// Claim each send before Telegram I/O. A crash after acceptance cannot safely be retried.
module.exports = function createBroadcastJobs({ collection, send, signal, delay, report }) {
    const leaseMs = 180000;
    const lease = () => new Date(Date.now() + leaseMs);
    const running = new Set();

    async function run(job, progress) {
        const filter = { _id: job._id, worker: job.worker };
        async function save(changes) {
            const result = await collection().updateOne(filter, { $set: { ...changes, leaseUntil: lease() } });
            if (!result.matchedCount) throw Error('Broadcast lease lost');
        }
        const timer = setInterval(() => save({}).catch(() => {}), leaseMs / 3);
        timer.unref();
        try {
            const result = job.result;
            if (job.sending) {
                result.uncertain++;
                await save({ sending: false, result });
            }
            const photo = job.image ? { source: Buffer.isBuffer(job.image) ? job.image : Buffer.from(job.image.buffer), filename: 'broadcast.jpg' } : job.photo;
            for (let i = job.next; i < job.users.length; i++) {
                if (signal.aborted) {
                    await collection().updateOne(filter, { $set: { leaseUntil: new Date(0), worker: null } });
                    return null;
                }
                await save({ next: i + 1, sending: true });
                const outcome = await send(job.users[i], job, photo);
                if (outcome.ok) result.success++;
                else if (outcome.blocked) result.blocked++;
                else result.failed++;
                await save({ result, sending: false });
                if (progress && (i + 1) % 50 === 0) await progress(i + 1, result).catch(() => {});
                if (i + 1 < job.users.length) await wait(delay);
            }
            await collection().deleteOne(filter);
            if (job.statusChat) await report(job, result).catch(() => {});
            return result;
        } finally {
            clearInterval(timer);
        }
    }
    function track(job, progress) {
        const task = run(job, progress).finally(() => running.delete(task));
        running.add(task);
        return task;
    }
    async function start(payload, progress) {
        const job = { ...payload, _id: randomUUID(), worker: randomUUID(), next: 0, sending: false, leaseUntil: lease() };
        await collection().insertOne(job);
        return track(job, progress);
    }
    async function resume() {
        if (signal.aborted || running.size) return;
        const job = await collection().findOneAndUpdate({ leaseUntil: { $lte: new Date() } },
            { $set: { worker: randomUUID(), leaseUntil: lease() } },
            { returnDocument: 'after', includeResultMetadata: false });
        if (job) await track(job);
    }
    return { start, resume, drain: () => Promise.allSettled(running) };
};
