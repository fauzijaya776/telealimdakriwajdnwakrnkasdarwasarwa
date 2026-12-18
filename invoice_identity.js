'use strict';

// The gateway has already issued a QR. Retry only the idempotent database
// write, never the provider's generate request. Do not display an unbound QR.
async function saveIdentity(Order, orderId, amount, pay) {
    const id = String(pay.txnId || '').trim();
    if (!id || !pay.qrString || Number(pay.amount) !== amount || pay.isSandbox ||
        (!id.startsWith('agp:') && pay.realOrderId !== orderId)) {
        throw Error('Identitas atau nominal QRIS tidak cocok.');
    }
    for (let attempt = 0; attempt < 3; attempt++) {
        let result;
        try {
            result = await Order.updateOne({ orderId, status:'PENDING', paymentGateway:'pakasir', amount,
                $or:[{ pakasirTxnId:null }, { pakasirTxnId:id }] },
            { $set:{ pakasirTxnId:id, fee:pay.fee, totalPaid:pay.totalBayar, depositId:pay.realOrderId } },
            { writeConcern:{ w:'majority' }, timeoutMS:5000 });
        } catch (err) {
            if (err.code === 11000 || attempt === 2) throw err;
            await new Promise(resolve => setTimeout(resolve, 150 * (attempt + 1)));
            continue;
        }
        if (result.matchedCount !== 1) throw Error('Pesanan sudah berubah.');
        return;
    }
}
module.exports = { saveIdentity };
