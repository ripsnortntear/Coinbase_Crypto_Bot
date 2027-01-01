"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.AlphaTrendStrategy = void 0;
const base_strategy_1 = require("./base-strategy");
const technicalindicators_1 = require("technicalindicators");
/**
 * AlphaTrendStrategy:
 * Open-source, non-repainting multi-indicator trend + momentum + ATR volatility strategy.
 * - Entry: Fast EMA > Slow EMA, MACD histogram positive & rising, RSI in 45..68, ATR% >= 0.35 (chop filter).
 * - Exit: Dynamic ATR-scaled Take-Profit (enforcing >= 2.0% Coinbase Fee Shield) with optional trailing TP,
 *         or dynamic ATR-capped Stop-Loss, or bearish EMA/MACD flip when above the 2.0% Fee Shield.
 */
class AlphaTrendStrategy extends base_strategy_1.BaseStrategy {
    config;
    inPosition = false;
    entryPrice = 0;
    dynamicTpPct = 3.5;
    dynamicSlPct = 5.0;
    trailingArmed = false;
    peakPrice = 0;
    lastBuyErrorTime = 0;
    lastStopLossTime = 0;
    lastSlCooldownLogTime = 0;
    lastGuardLogTime = 0;
    lowCashPaused = false;
    isPlacingOrder = false;
    constructor(bot, account, exchangeManager) {
        super(bot, account, exchangeManager);
        const raw = JSON.parse(bot.config_json || "{}");
        this.config = {
            fastEma: Number(raw.fastEma || 9),
            slowEma: Number(raw.slowEma || 21),
            rsiPeriod: Number(raw.rsiPeriod || 14),
            atrPeriod: Number(raw.atrPeriod || 14),
            atrTpMultiplier: Number(raw.atrTpMultiplier || 2.5),
            atrSlMultiplier: Number(raw.atrSlMultiplier || 1.5),
            timeframe: raw.timeframe || "1h",
            orderAmount: Number(raw.orderAmount || bot.allocated_capital || 10),
            takeProfitPercentage: Math.max(2.0, Number(raw.takeProfitPercentage ?? raw.takeProfitPercent ?? 3.5)),
            trailingTakeProfitPercentage: raw.trailingTakeProfitPercentage != null ? Number(raw.trailingTakeProfitPercentage) : 0.5,
            stopLossPercentage: Math.max(2.0, Number(raw.stopLossPercentage ?? raw.stopLossPercent ?? raw.stopLoss ?? 5.0)),
        };
        this.dynamicTpPct = this.config.takeProfitPercentage;
        this.dynamicSlPct = this.config.stopLossPercentage;
    }
    async initialize() {
        const pos = this.hydratePositionFromDb();
        this.inPosition = pos.inPosition;
        this.entryPrice = pos.entryPrice;
        this.log("info", `⚡ Alpha Trend Strategy initialized on ${this.config.timeframe}. EMA(${this.config.fastEma}/${this.config.slowEma}) + MACD + RSI(${this.config.rsiPeriod}) + ATR(${this.config.atrPeriod}) | TP +${this.config.takeProfitPercentage}%, SL -${this.config.stopLossPercentage}%${this.inPosition ? ` | Hydrated open position @ $${this.entryPrice.toFixed(4)}` : ""}`);
    }
    async onTick(ticker) {
        if (this.isPlacingOrder)
            return;
        const pos = this.hydratePositionFromDb();
        this.inPosition = pos.inPosition;
        this.entryPrice = pos.entryPrice;
        if (!this.inPosition || this.entryPrice <= 0) {
            this.trailingArmed = false;
            this.peakPrice = 0;
            return;
        }
        const pnlPct = ((ticker.last - this.entryPrice) / this.entryPrice) * 100;
        const tpPct = Math.max(2.0, this.dynamicTpPct || this.config.takeProfitPercentage);
        const tpTarget = this.entryPrice * (1 + tpPct / 100);
        const minFeeShield = this.entryPrice * 1.02;
        const trailPct = this.config.trailingTakeProfitPercentage || 0;
        let shouldTakeProfit = false;
        if (trailPct > 0) {
            if (!this.trailingArmed && ticker.last >= tpTarget) {
                this.trailingArmed = true;
                this.peakPrice = ticker.last;
                this.log("info", `🎯 Alpha Trend Trailing TP ARMED at $${ticker.last.toFixed(4)} (Target: +${tpPct.toFixed(2)}%, Trail: ${trailPct}%)`);
            }
            if (this.trailingArmed) {
                if (ticker.last > this.peakPrice)
                    this.peakPrice = ticker.last;
                const trailStop = Math.max(tpTarget, this.peakPrice * (1 - trailPct / 100));
                if (ticker.last <= trailStop) {
                    if (ticker.last >= minFeeShield) {
                        shouldTakeProfit = true;
                    }
                    else {
                        this.trailingArmed = false;
                        this.peakPrice = 0;
                        this.log("info", `Alpha Trend Trailing TP disarmed: price $${ticker.last.toFixed(4)} fell below 2.0% fee shield`);
                    }
                }
            }
        }
        else if (ticker.last >= tpTarget && ticker.last >= minFeeShield) {
            shouldTakeProfit = true;
        }
        if (shouldTakeProfit) {
            this.isPlacingOrder = true;
            try {
                this.log("info", `⚡ Alpha Trend Take-Profit hit (+${pnlPct.toFixed(2)}%) at $${ticker.last.toFixed(4)}`);
                await this.closePosition(ticker.last);
                this.trailingArmed = false;
                this.peakPrice = 0;
            }
            finally {
                this.isPlacingOrder = false;
            }
            return;
        }
        const slPct = Math.max(2.0, this.dynamicSlPct || this.config.stopLossPercentage);
        if (pnlPct <= -slPct) {
            this.isPlacingOrder = true;
            try {
                this.log("warn", `Alpha Trend Stop-Loss hit (${pnlPct.toFixed(2)}% <= -${slPct.toFixed(2)}%) at $${ticker.last.toFixed(4)} — cooling down 60m.`);
                this.lastStopLossTime = Date.now();
                await this.closePosition(ticker.last);
                this.trailingArmed = false;
                this.peakPrice = 0;
            }
            finally {
                this.isPlacingOrder = false;
            }
        }
    }
    async onCandle(candles) {
        if (this.isPlacingOrder)
            return;
        if (candles.length < Math.max(35, this.config.slowEma + 14))
            return;
        const closes = candles.map((c) => c.close);
        const highs = candles.map((c) => c.high);
        const lows = candles.map((c) => c.low);
        const fastEmas = technicalindicators_1.EMA.calculate({ values: closes, period: this.config.fastEma });
        const slowEmas = technicalindicators_1.EMA.calculate({ values: closes, period: this.config.slowEma });
        const rsis = technicalindicators_1.RSI.calculate({ values: closes, period: this.config.rsiPeriod });
        const macds = technicalindicators_1.MACD.calculate({
            values: closes,
            fastPeriod: 12,
            slowPeriod: 26,
            signalPeriod: 9,
            SimpleMAOscillator: false,
            SimpleMASignal: false,
        });
        const atrs = technicalindicators_1.ATR.calculate({ high: highs, low: lows, close: closes, period: this.config.atrPeriod });
        if (fastEmas.length < 2 || slowEmas.length < 2 || rsis.length < 2 || macds.length < 2 || atrs.length < 1) {
            return;
        }
        const curFast = fastEmas[fastEmas.length - 1];
        const curSlow = slowEmas[slowEmas.length - 1];
        const curRsi = rsis[rsis.length - 1];
        const curMacd = macds[macds.length - 1];
        const prevMacd = macds[macds.length - 2];
        const curAtr = atrs[atrs.length - 1];
        const lastPrice = closes[closes.length - 1];
        if (lastPrice <= 0)
            return;
        const atrPct = (curAtr / lastPrice) * 100;
        const macdHist = Number(curMacd.histogram ?? 0);
        const prevMacdHist = Number(prevMacd.histogram ?? 0);
        const nowTs = Date.now();
        // Entry: Bullish EMA alignment + rising positive MACD + healthy RSI (45..68) + non-choppy ATR (>= 0.35%)
        const bullishTrend = curFast > curSlow && lastPrice > curSlow;
        const bullishMomentum = macdHist > 0 && macdHist >= prevMacdHist && curRsi >= 45 && curRsi <= 68;
        const sufficientVolatility = atrPct >= 0.35;
        if (!this.inPosition && bullishTrend && bullishMomentum && sufficientVolatility && nowTs - this.lastBuyErrorTime > 300000) {
            if (nowTs - this.lastStopLossTime < 3600000) {
                if (nowTs - this.lastSlCooldownLogTime > 300000) {
                    this.lastSlCooldownLogTime = nowTs;
                    const minsLeft = Math.ceil((3600000 - (nowTs - this.lastStopLossTime)) / 60000);
                    this.log("info", `Alpha Trend BUY paused: post-stop-loss cooldown (${minsLeft}m remaining).`);
                }
                return;
            }
            const guard = this.canEnterBuy();
            if (!guard.allowed) {
                if (nowTs - this.lastGuardLogTime > 300000) {
                    this.lastGuardLogTime = nowTs;
                    this.log("warn", `🛡️ Alpha Trend BUY paused by Guard: ${guard.reason}`);
                }
                return;
            }
            const expGuard = await this.checkExposureCap();
            if (!expGuard.allowed) {
                if (nowTs - this.lastGuardLogTime > 300000) {
                    this.lastGuardLogTime = nowTs;
                    this.log("warn", `🛡️ Alpha Trend BUY paused by Exposure Cap: ${expGuard.reason}`);
                }
                return;
            }
            this.isPlacingOrder = true;
            try {
                const cashCheck = await this.hasSufficientCash(this.config.orderAmount);
                if (!cashCheck.ok) {
                    this.lastBuyErrorTime = nowTs;
                    if (!this.lowCashPaused) {
                        this.lowCashPaused = true;
                        this.log("warn", `Alpha Trend BUY auto-paused: need $${this.config.orderAmount.toFixed(2)} free USD/USDC (have $${cashCheck.availableUsd.toFixed(2)}). Will auto-resume when funds are available.`);
                    }
                    return;
                }
                this.lowCashPaused = false;
                if (!this.isBotActive())
                    return;
                // Calculate dynamic ATR-based TP & SL (always respecting >= 2.0% Fee Shield)
                this.dynamicTpPct = Math.min(10.0, Math.max(this.config.takeProfitPercentage, Number((atrPct * this.config.atrTpMultiplier).toFixed(2))));
                this.dynamicSlPct = Math.max(2.0, Math.min(this.config.stopLossPercentage, Number((atrPct * this.config.atrSlMultiplier).toFixed(2))));
                const amount = Number((this.config.orderAmount / lastPrice).toFixed(5));
                if (amount > 0) {
                    this.log("info", `⚡ Alpha Trend BUY Signal @ $${lastPrice.toFixed(4)} (EMA ${curFast.toFixed(2)}>${curSlow.toFixed(2)}, RSI ${curRsi.toFixed(1)}, ATR ${atrPct.toFixed(2)}% → TP +${this.dynamicTpPct}%, SL -${this.dynamicSlPct}%)`);
                    await this.placeOrder("buy", "market", lastPrice, amount, true);
                    this.inPosition = true;
                    this.entryPrice = lastPrice;
                    this.trailingArmed = false;
                    this.peakPrice = 0;
                }
            }
            catch (err) {
                if (!this.isBotActive())
                    return;
                this.lastBuyErrorTime = Date.now();
                this.log("error", `Failed executing Alpha Trend BUY (cooling down 5m): ${err.message}`);
            }
            finally {
                this.isPlacingOrder = false;
            }
            return;
        }
        // Bearish trend flip exit — only when above the 2.0% Fee Shield
        if (this.inPosition && this.entryPrice > 0 && curFast < curSlow && macdHist < 0) {
            const pnlPct = ((lastPrice - this.entryPrice) / this.entryPrice) * 100;
            if (pnlPct >= 2.0) {
                this.isPlacingOrder = true;
                try {
                    this.log("info", `⚡ Alpha Trend bearish flip exit (+${pnlPct.toFixed(2)}%) @ $${lastPrice.toFixed(4)}`);
                    await this.closePosition(lastPrice);
                    this.trailingArmed = false;
                    this.peakPrice = 0;
                }
                finally {
                    this.isPlacingOrder = false;
                }
            }
        }
    }
    async closePosition(currentPrice) {
        const lastSell = this.db
            .prepare("SELECT MAX(timestamp) as lastSellTime FROM trades WHERE bot_id = ? AND side = 'sell'")
            .get(this.bot.id);
        const activeBuys = lastSell && lastSell.lastSellTime
            ? this.db
                .prepare("SELECT price, amount, cost FROM trades WHERE bot_id = ? AND side = 'buy' AND timestamp > ?")
                .all(this.bot.id, lastSell.lastSellTime)
            : this.db
                .prepare("SELECT price, amount, cost FROM trades WHERE bot_id = ? AND side = 'buy'")
                .all(this.bot.id);
        let totalAmount = 0;
        let totalCost = 0;
        for (const b of activeBuys) {
            totalAmount += b.amount;
            totalCost += b.cost;
        }
        totalAmount = Math.max(0, Number(totalAmount.toFixed(6)));
        const avgEntry = totalAmount > 0 ? totalCost / totalAmount : currentPrice;
        if (totalAmount <= 0.00005) {
            this.inPosition = false;
            this.entryPrice = 0;
            return;
        }
        const baseAsset = this.bot.symbol.split("/")[0];
        let sellAmount = totalAmount;
        if (this.account.is_paper === 0) {
            try {
                const balances = await this.exchangeManager.fetchBalances(this.account, true);
                const freeBase = Number(balances[baseAsset]?.free || 0);
                if (freeBase < 0.00005) {
                    this.inPosition = false;
                    this.entryPrice = 0;
                    return;
                }
                sellAmount = Math.floor(Math.min(totalAmount, freeBase * 0.995) * 100000) / 100000;
            }
            catch { }
        }
        if (sellAmount * currentPrice < 1.0) {
            this.inPosition = false;
            this.entryPrice = 0;
            return;
        }
        try {
            const order = await this.placeOrder("sell", "market", currentPrice, sellAmount, true);
            const execPrice = order.price || currentPrice;
            const feeRate = order.type === "limit" ? 0.005 : 0.009;
            const grossPnl = (execPrice - avgEntry) * sellAmount;
            const roundTripFee = avgEntry * sellAmount * 0.009 + execPrice * sellAmount * feeRate;
            const pnl = Number((grossPnl - roundTripFee).toFixed(4));
            const isWin = pnl > 0 ? 1 : 0;
            this.db.prepare(`
        UPDATE trading_bots
        SET realized_pnl = realized_pnl + ?,
            total_trades = total_trades + 1,
            winning_trades = winning_trades + ?,
            updated_at = datetime('now')
        WHERE id = ?
      `).run(pnl, isWin, this.bot.id);
            if (order && order.id) {
                this.db.prepare("UPDATE trades SET realized_pnl = ? WHERE order_id = ?").run(pnl, order.id);
            }
            this.inPosition = false;
            this.entryPrice = 0;
        }
        catch (err) {
            if (!this.isBotActive())
                return;
            this.log("error", `Failed closing Alpha Trend position: ${err.message}`);
        }
    }
}
exports.AlphaTrendStrategy = AlphaTrendStrategy;
