'use strict';

const terminal = new Set(['expired', 'canceled', 'cancelled', 'failed']);
const lateStatuses = ['EXPIRED', 'CANCELLED', 'FAILED'];

function createOrders({ connection, Product, Order, User }) {
    // The stock move, sale, accounting and delivery intent must commit together.
    async function settle(orderId, gateway, details) {
        return connection.transaction(async session => {
            const order = await Order.findOne({ orderId, paymentGateway: gateway }).session(session);
            if (!order || order.status === 'PAID') return null;
            const late = lateStatuses.includes(order.status);
            if (order.status !== 'PENDING' && !late) return null;
            const product = await Product.findOne({ id: order.productId }).session(session);
            const variant = product?.variants.find(v => v.slug === order.variantSlug);
            const items = late ? variant?.stock.slice(0, order.quantity) : order.reservedItems;
            const valid = variant && order.quantity > 0 && items?.length === order.quantity &&
                new Set(items).size === items.length && items.every(item => late
                    ? !variant.reserved_stock.includes(item) && variant.stock.indexOf(item) === variant.stock.lastIndexOf(item)
                    : variant.reserved_stock.indexOf(item) >= 0 &&
                      variant.reserved_stock.indexOf(item) === variant.reserved_stock.lastIndexOf(item) && !variant.stock.includes(item));
            if (valid) {
                if (late) variant.stock.splice(0, order.quantity);
                else variant.reserved_stock = variant.reserved_stock.filter(item => !items.includes(item));
                await product.save({ session });
            }
            order.reservedItems = valid ? items : [];
            order.latePaid = late;
            order.status = 'PAID';
            order.paidAt = new Date();
            order.expiresAt = undefined;
            order.deliveryState = valid ? 'READY' : 'REVIEW';
            if (details) order.paymentDetails = details;
            await order.save({ session });
            if (order.customerInfo?.telegramUserId) {
                await User.updateOne({ id: order.customerInfo.telegramUserId },
                    { $inc: { totalSpent: order.amount } }, { session });
            }
            return order;
        });
    }

    async function release(orderId, gateway, status) {
        if (!terminal.has(status)) return null;
        return connection.transaction(async session => {
            const order = await Order.findOne({ orderId, paymentGateway: gateway, status: 'PENDING' }).session(session);
            if (!order) return null;
            const product = await Product.findOne({ id: order.productId }).session(session);
            const variant = product?.variants.find(v => v.slug === order.variantSlug);
            const items = order.reservedItems;
            if (!variant || !items?.length || items.length !== order.quantity || new Set(items).size !== items.length ||
                items.some(item => !variant.reserved_stock.includes(item) || variant.stock.includes(item) ||
                    variant.reserved_stock.indexOf(item) !== variant.reserved_stock.lastIndexOf(item))) {
                throw Error('Reservasi tidak cocok: ' + orderId);
            }
            variant.reserved_stock = variant.reserved_stock.filter(item => !items.includes(item));
            variant.stock.push(...items);
            order.status = status === 'expired' ? 'EXPIRED' : status === 'failed' ? 'FAILED' : 'CANCELLED';
            if (order.status === 'CANCELLED') order.cancelledAt = new Date();
            order.expiresAt = new Date(Date.now() + 26 * 3600000);
            await product.save({ session });
            await order.save({ session });
            return order;
        });
    }

    async function claim(orderId, manual = false) {
        const states = manual ? ['READY', 'REVIEW', null] : ['READY'];
        return Order.findOneAndUpdate({
            orderId, status: 'PAID', delivered: { $ne: true },
            deliveryState: { $in: states }, 'reservedItems.0': { $exists: true },
        }, { $set: { deliveryState: 'SENDING', deliveryStartedAt: new Date() },
            $unset: { reviewNotifiedAt: 1 } }, { new: true });
    }

    async function recover(deliver, notify) {
        // Old paid orders and interrupted sends may already have reached Telegram.
        await Order.updateMany({ status: 'PAID', delivered: { $ne: true },
            $or: [{ deliveryState: null }, { deliveryState: 'SENDING',
                deliveryStartedAt: { $lt: new Date(Date.now() - 5 * 60000) } }] },
        { $set: { deliveryState: 'REVIEW' } });
        const ready = await Order.find({ status: 'PAID', delivered: { $ne: true },
            deliveryState: 'READY' }).sort({ paidAt: 1 }).limit(20).lean();
        for (const order of ready) await deliver(order, order.paymentGateway === 'dana' ? 'DANA' : 'QRIS');
        const reviews = await Order.find({ status: 'PAID', delivered: { $ne: true },
            deliveryState: 'REVIEW', reviewNotifiedAt: null }).limit(10).lean();
        for (const order of reviews) {
            if (await notify(order)) await Order.updateOne({ _id: order._id, deliveryState: 'REVIEW' },
                { $set: { reviewNotifiedAt: new Date() } });
        }
    }
    return { settle, release, claim, recover };
}

module.exports = { createOrders, terminal };
