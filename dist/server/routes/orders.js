"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.createOrdersRouter = createOrdersRouter;
const express_1 = require("express");
const crypto_1 = __importDefault(require("crypto"));
const database_1 = require("../../db/database");
const daily_rotator_1 = require("../../engine/daily-rotator");
function createOrdersRouter(exchangeManager) {
    const router = (0, express_1.Router)();
    const db = (0, database_1.getDatabase)();
    // List recent orders
    router.get("/", (req, res) => {
        try {
            const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50));
            const status = req.query.status;
            let sql = `
        SELECT o.*, b.name as bot_name, e.name as exchange_name
        FROM orders o
        LEFT JOIN trading_bots b ON o.bot_id = b.id
        LEFT JOIN exchange_accounts e ON o.exchange_account_id = e.id
      `;
            const params = [];
            if (status) {
                sql += " WHERE o.status = ?";
                params.push(status);
            }
            sql += " ORDER BY o.created_at DESC LIMIT ?";
            params.push(limit);
            const orders = db.prepare(sql).all(...params);
            res.json({ ok: true, data: orders });
        }
        catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });
    // List executed trades
    router.get("/trades", (req, res) => {
        try {
            const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 50));
            const trades = db.prepare(`
        SELECT t.*, b.name as bot_name
        FROM trades t
        LEFT JOIN trading_bots b ON t.bot_id = b.id
        ORDER BY t.timestamp DESC LIMIT ?
      `).all(limit);
            res.json({ ok: true, data: trades });
        }
        catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });
    // Place manual order
    router.post("/manual", async (req, res) => {
        try {
            const { exchange_account_id, symbol, side, type, price, amount } = req.body;
            if (!exchange_account_id || !symbol || !side || !type || !amount) {
                return res.status(400).json({ ok: false, error: "Missing required order parameters" });
            }
            if (side !== "buy" && side !== "sell") {
                return res.status(400).json({ ok: false, error: "Order side must be 'buy' or 'sell'" });
            }
            if (type !== "market" && type !== "limit") {
                return res.status(400).json({ ok: false, error: "Order type must be 'market' or 'limit'" });
            }
            const account = db.prepare("SELECT * FROM exchange_accounts WHERE id = ?").get(exchange_account_id);
            if (!account)
                return res.status(404).json({ ok: false, error: "Exchange account not found" });
            let numPrice = Number(price) || 0;
            const numAmount = Number(amount);
            if (!Number.isFinite(numAmount) || numAmount <= 0) {
                return res.status(400).json({ ok: false, error: "Order amount must be a positive number" });
            }
            if (type === "limit" && (!Number.isFinite(numPrice) || numPrice <= 0)) {
                return res.status(400).json({ ok: false, error: "Limit order price must be a positive number" });
            }
            if (type === "market" && numPrice <= 0) {
                try {
                    const ticker = await exchangeManager.fetchTicker(symbol.toUpperCase(), account.exchange_id);
                    if (ticker?.last > 0)
                        numPrice = ticker.last;
                }
                catch { }
            }
            const order = await exchangeManager.createOrder(account, {
                bot_id: null,
                symbol: symbol.toUpperCase(),
                side,
                type,
                price: numPrice,
                amount: numAmount,
            });
            db.prepare(`
        INSERT INTO system_logs (level, symbol, message, timestamp)
        VALUES ('trade', ?, ?, ?)
      `).run(symbol, `Manual ${side.toUpperCase()} ${type.toUpperCase()}: ${numAmount} @ $${numPrice.toFixed(2)}`, new Date().toISOString());
            // If a manual sell liquidated the coin (< $1.00 remaining on exchange), reconcile bot DB positions
            // and trigger pending-rotation cleanup for queued bots on that symbol.
            if (side === "sell") {
                try {
                    const upperSymbol = symbol.toUpperCase();
                    const baseAsset = upperSymbol.split("/")[0];
                    const execPrice = order.price || numPrice;
                    let shouldReconcile = account.is_paper === 1;
                    if (account.is_paper === 0) {
                        const balances = await exchangeManager.fetchBalances(account, true);
                        const remainingBase = Number(balances[baseAsset]?.total ?? balances[baseAsset]?.free ?? 0);
                        const remainingUsd = execPrice > 0 ? remainingBase * execPrice : 0;
                        shouldReconcile = remainingBase <= 0.00005 || (execPrice > 0 && remainingUsd < 1.0);
                    }
                    if (shouldReconcile) {
                        const matchingBots = db
                            .prepare("SELECT id, name FROM trading_bots WHERE exchange_account_id = ? AND symbol = ?")
                            .all(account.id, upperSymbol);
                        const rotator = daily_rotator_1.DailyRotator.getInstance();
                        for (const bot of matchingBots) {
                            const lastSell = db
                                .prepare("SELECT MAX(timestamp) as ts FROM trades WHERE bot_id = ? AND side = 'sell'")
                                .get(bot.id);
                            const buys = lastSell?.ts
                                ? db
                                    .prepare("SELECT amount FROM trades WHERE bot_id = ? AND side = 'buy' AND timestamp > ?")
                                    .all(bot.id, lastSell.ts)
                                : db
                                    .prepare("SELECT amount FROM trades WHERE bot_id = ? AND side = 'buy'")
                                    .all(bot.id);
                            const dbOpenQty = buys.reduce((s, r) => s + Number(r.amount || 0), 0);
                            if (dbOpenQty > 0.00005) {
                                db.prepare(`
                  INSERT INTO trades (
                    id, bot_id, symbol, side, price, amount, cost, fee, realized_pnl, is_paper, timestamp
                  ) VALUES (?, ?, ?, 'sell', ?, ?, ?, 0, 0, ?, ?)
                `).run(`manual-reconcile-${crypto_1.default.randomUUID()}`, bot.id, upperSymbol, execPrice, dbOpenQty, dbOpenQty * execPrice, account.is_paper, new Date().toISOString());
                            }
                            if (rotator?.isPendingRotation(bot.id)) {
                                setTimeout(() => {
                                    rotator.onBotClosedPosition(bot.id).catch(() => { });
                                }, 500);
                            }
                        }
                    }
                }
                catch (recErr) {
                    console.warn("[OrdersRouter] Manual sell reconciliation notice:", recErr.message);
                }
            }
            res.json({ ok: true, data: order });
        }
        catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });
    // Cancel order
    router.post("/:id/cancel", async (req, res) => {
        try {
            const id = String(req.params.id);
            const order = db.prepare("SELECT * FROM orders WHERE id = ?").get(id);
            if (!order)
                return res.status(404).json({ ok: false, error: "Order not found" });
            const account = db.prepare("SELECT * FROM exchange_accounts WHERE id = ?").get(order.exchange_account_id);
            if (!account)
                return res.status(404).json({ ok: false, error: "Associated exchange account not found" });
            const success = await exchangeManager.cancelOrder(order, account);
            if (!success) {
                return res.status(400).json({ ok: false, error: "Failed to cancel order" });
            }
            res.json({ ok: true, message: "Order canceled successfully" });
        }
        catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });
    return router;
}
