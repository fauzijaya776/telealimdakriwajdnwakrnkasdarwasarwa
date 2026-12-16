'use strict';

async function connectWithRetry(connect, signal) {
    const { setTimeout: wait } = require('node:timers/promises');
    let delay = 5000;
    while (!signal.aborted) {
        try {
            await connect();
            return;
        } catch (error) {
            console.error('[DB] Koneksi gagal, coba lagi dalam', delay / 1000, 'detik', error.name);
            try { await wait(delay, undefined, { signal }); }
            catch (err) { if (err.name !== 'AbortError') throw err; }
            delay = Math.min(30000, delay * 2);
        }
    }
}

// Serialize each conversation. When a batch fills the queue, slow the next
// getUpdates call instead of dropping incoming messages or creating unlimited work.
function createDispatcher(onError, limit = 10, capacity = 40) {
    const queued = [];
    const busy = new Set();
    let capacityWaiter;
    let wakePoll;
    let draining;
    let resolveDrain;
    function pump() {
        while (busy.size < limit) {
            const index = queued.findIndex(job => !busy.has(job.key));
            if (index < 0) break;
            const [job] = queued.splice(index, 1);
            busy.add(job.key);
            Promise.resolve().then(job.next)
                .catch(error => onError(error, job.ctx))
                .catch(error => console.error('[BOT] Handler error:', error.name))
                .finally(() => {
                    job.finish?.(true);
                    busy.delete(job.key);
                    if (busy.size + queued.length < capacity && wakePoll) {
                        wakePoll();
                        capacityWaiter = wakePoll = undefined;
                    }
                    pump();
                    if (!busy.size && !queued.length) resolveDrain?.();
                });
        }
    }
    return {
        dispatch(ctx, next, trackCompletion = false) {
            if (draining) return;
            const key = String(ctx.from?.id || ctx.chat?.id || 'channel');
            if (trackCompletion && busy.size + queued.length >= capacity) return;
            let finish;
            const done = trackCompletion && new Promise(resolve => { finish = resolve; });
            queued.push({ ctx, key, next, finish });
            pump();
            if (trackCompletion) return done;
            if (busy.size + queued.length >= capacity) {
                // Wake as soon as ANY slot opens, even when this buyer has a slow job.
                capacityWaiter ||= new Promise(resolve => { wakePoll = resolve; });
                return capacityWaiter;
            }
        },
        available: () => Math.max(1, capacity - busy.size - queued.length),
        stats: () => ({ active: busy.size, queued: queued.length }),
        drain() {
            if (!draining) draining = new Promise(resolve => { resolveDrain = resolve; });
            if (!busy.size && !queued.length) resolveDrain();
            return draining;
        },
    };
}

module.exports = { connectWithRetry, createDispatcher };
