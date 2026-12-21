/* Cellon Payment Collection: provider sequence (CellonPC.Sequence).
 *
 * Mounts the providers of one box one at a time, lowest order first, and moves to the next one in the
 * same place (no page reload) when the failover policy says so:
 *   - a provider that fails to load (SDK, key, intent / API error) is skipped silently and does not count
 *     as a switch; its start ends there, and it is never skipped while the customer pays with its wallet button;
 *   - a declined payment moves to the next provider at most `maxDeclineSwitches` times (default 1); after
 *     that the customer stays on the current provider (`lastGatewayDecline` "retry") or the box ends ("fail");
 *     only a decline that would move on ends it: a card error the customer fixes on the form and a hard
 *     decline keep the form on the last provider too;
 *   - an unclear outcome asks the server (`verifyPayment`) before anything else, every `verifyPollMs` until it knows
 *     (the API may still be running the payment); not paid, or still unknown after `verifyMaxMs`, goes to
 *     `onVerifyEnd` (the checkout page reloads);
 *   - a 3D Secure session the API could not use (decision "again": nothing charged, not a decline) keeps the same
 *     provider and asks the customer to press Pay again; it never counts as a switch;
 *   - a gateway with `intentOnClick` (PayPal) creates its intent when the buyer clicks its button: an intent the API
 *     refuses then counts as a failure after Pay, so on the box's last gateway the button stays for another try
 *     instead of the box ending (only a gateway that cannot load leaves quietly).
 *
 * The sequence knows no gateway by name: each gateway's behaviour comes from its registered definition
 * (CellonPC.registerGateway). Plain ES2017.
 *
 * State (getState()): status idle | loading | ready | processing | verify | succeeded | failed,
 * gateways, activeIndex, active, def (definition of the active gateway), needsPayButton, attempts,
 * notice { decision, failure, message }, result, canSwitch.
 */
(function (window, document) {
    "use strict";

    var CP = window.CellonPC;
    var BUSY = ["processing", "verify", "succeeded"];
    var INTENT_STEP_MS = 12000; // a loadStepMs gateway's intent: above the server's own 10 s to reach the API

    function assign(target) {
        for (var i = 1; i < arguments.length; i++) {
            var source = arguments[i] || {};
            Object.keys(source).forEach(function (key) { target[key] = source[key]; });
        }
        return target;
    }

    /**
     * @param {object} opts
     *   gateways            normalized gateways (CellonPC.normalizeGateways)
     *   rest                CellonPC.restClient(…) of the checkout
     *   checkout            { amount, currency, customerEmail }
     *   options             { <slug>: options for that gateway }
     *   page                { email(), reportEmail(address) } handed to every gateway
     *   messages            customer texts per decision
     *   maxDeclineSwitches  default 1
     *   switchOn            soft | fixable | all (default soft): which declines move on
     *   lastGatewayDecline  retry (default) | fail
     *   switchDelayMs       pause with the notice before the next provider mounts (default 0)
     *   readyTimeoutMs      a provider not ready by then failed to load (default 30000, the same for every gateway)
     *                       A gateway with `loadStepMs` (Adyen) is left sooner: no step of its loading (script, session,
     *                       form) may take longer than that, so one that hangs goes soon and a slow one keeps its time
     *   emailRemountDelayMs (default 400)
     *   verifyPayment(attempt) → Promise<true | false | null>
     *   verifyPollMs        pause between two status checks after an unclear outcome (default 5000)
     *   verifyMaxMs         stop asking after this long when the server still cannot tell (default 150000)
     *   onVerifyEnd(paid, attempt)  paid false (not paid) or null (still unknown after verifyMaxMs); without it a
     *                       payment that was not made mounts the same gateway again
     *   onSuccess(result), onAttemptFailed(attempt), onExhausted(attempts)
     */
    function Sequence(opts) {
        this.opts = opts;
        this.listeners = [];
        this.container = null;
        this.host = null;
        this.mounted = null;
        this.mountId = 0;
        this.readyTimer = null;
        this.emailTimer = null;
        this.declineSwitches = 0;
        this.ended = false;
        this.mountedEmail = undefined;
        this.accountReloads = {};
        this.state = this.derive({
            status: "idle",
            gateways: opts.gateways || [],
            activeIndex: 0,
            attempts: [],
            notice: null,
            result: null,
            canSwitch: true,
        });
    }

    Sequence.prototype.getState = function () {
        return this.state;
    };

    Sequence.prototype.subscribe = function (listener) {
        var listeners = this.listeners;
        listeners.push(listener);
        return function () {
            var index = listeners.indexOf(listener);
            if (index !== -1) listeners.splice(index, 1);
        };
    };

    Sequence.prototype.optionsFor = function (gateway) {
        var all = this.opts.options || {};
        return (gateway && all[gateway.slug]) || {};
    };

    Sequence.prototype.derive = function (state) {
        var active = state.gateways[state.activeIndex] || null;
        var def = active ? CP.gateway(active.slug) : null;
        var ownButton = def ? CP.capability(def, "ownButton", this.optionsFor(active), active) : false;
        return assign({}, state, { active: active, def: def, needsPayButton: !!def && !ownButton });
    };

    Sequence.prototype.set = function (patch) {
        this.state = this.derive(assign({}, this.state, patch));
        this.listeners.slice().forEach(function (listener) { listener(); });
    };

    /** Latest checkout data / callbacks; read at the next mount or event. */
    Sequence.prototype.setOptions = function (options) {
        this.opts = assign({}, this.opts, options);
        if (options.checkout) this.scheduleEmailRemount();
    };

    Sequence.prototype.capability = function (name) {
        var active = this.state.active;
        return active ? CP.capability(this.state.def, name, this.optionsFor(active), active) : undefined;
    };

    /** The mounted gateway keeps the email of its intent and the page's address changed since. */
    Sequence.prototype.emailStale = function () {
        if (!this.capability("emailAtIntent")) return false;
        var now = (this.opts.checkout && this.opts.checkout.customerEmail) || undefined;
        return now !== (this.mountedEmail || undefined);
    };

    Sequence.prototype.scheduleEmailRemount = function () {
        var self = this;
        clearTimeout(this.emailTimer);
        if (this.ended || !this.container || !this.emailStale()) return;
        if (this.state.status !== "ready" && this.state.status !== "loading") return;
        this.emailTimer = setTimeout(function () {
            if (self.ended || !self.emailStale()) return;
            if (self.state.status !== "ready" && self.state.status !== "loading") return;
            self.mount(self.state.activeIndex);
        }, this.opts.emailRemountDelayMs == null ? 400 : this.opts.emailRemountDelayMs);
    };

    Sequence.prototype.attach = function (container) {
        this.container = container;
        if (this.state.status !== "succeeded" && !this.ended) this.mount(this.state.activeIndex);
    };

    Sequence.prototype.detach = function () {
        this.mountId++;
        this.unmount();
        this.container = null;
    };

    Sequence.prototype.submit = function () {
        var self = this;
        if (this.state.status !== "ready" || !this.mounted || !this.mounted.submit) return Promise.resolve();
        // The address changed after this intent: pay on a new one with it, never with the old address
        if (this.emailStale()) {
            clearTimeout(this.emailTimer);
            return this.mount(this.state.activeIndex);
        }
        this.set({ notice: null });
        return Promise.resolve().then(function () { return self.mounted.submit(); });
    };

    /** Mount the current gateway again with a new intent (after "verify" said not paid, or a stuck form). */
    Sequence.prototype.retry = function () {
        if (this.state.status === "succeeded" || this.state.status === "processing") return;
        this.ended = false;
        this.mount(this.state.activeIndex);
    };

    Sequence.prototype.unmount = function () {
        clearTimeout(this.readyTimer);
        clearTimeout(this.emailTimer);
        try {
            if (this.mounted) this.mounted.destroy();
        } catch (e) {
            // a provider SDK that throws on destroy must not block the next gateway
        }
        this.mounted = null;
        if (this.host) this.host.remove();
        this.host = null;
    };

    Sequence.prototype.mount = function (index, notice) {
        var self = this;
        if (notice === undefined) notice = this.state.notice;
        this.unmount();
        var id = ++this.mountId;
        var gateway = this.state.gateways[index];

        if (!gateway) {
            this.set({ status: "failed", activeIndex: Math.max(0, Math.min(index, this.state.gateways.length - 1)), notice: notice });
            if (this.opts.onExhausted) this.opts.onExhausted(this.state.attempts);
            return Promise.resolve();
        }
        if (!this.container) {
            this.set({ status: "idle", activeIndex: index, notice: notice });
            return Promise.resolve();
        }
        this.set({ status: "loading", activeIndex: index, notice: notice });

        var def = CP.gateway(gateway.slug);
        if (!def) {
            return this.fail(id, { gateway: gateway.slug, stage: "load", code: "no_gateway", message: "No gateway registered for " + gateway.slug });
        }
        var checkout = assign({}, this.opts.checkout);
        var emailAtMount = checkout.customerEmail || undefined;
        this.mountedEmail = emailAtMount;
        var emailAtIntent = CP.capability(def, "emailAtIntent", this.optionsFor(gateway), gateway);

        // Each mount gets its own element: a late SDK callback can never write into the next gateway
        var host = document.createElement("div");
        host.id = "cellon-pay-" + gateway.slug + "-" + id;
        this.container.appendChild(host);
        this.host = host;

        var live = function () { return id === self.mountId; };
        /** Ends the start of a gateway the chain left while it loaded: no next step of it runs behind the next form. */
        var goOn = function () {
            if (!live()) throw CP.GatewayError("load", "left", gateway.slug + " was left while it loaded");
        };
        // A wallet button may show before the form, and the customer pays with it. A form that does not load never ends
        // that payment (another gateway would charge again): it counts once the payment is over without a sale
        var formShown = false, missed = null;
        var notLoaded = function (failure) {
            if (live() && !formShown && BUSY.indexOf(self.state.status) !== -1) missed = failure;
            else return self.fail(id, failure);
        };
        var paymentOver = function () {
            if (!live() || formShown || self.state.status !== "ready") return;
            if (missed) return self.fail(id, missed);
            // The form is still on its way: no Pay button without it, and its time goes on (a failed payment stopped it)
            self.set({ status: "loading" });
            limit(stepMs);
        };
        var stepMs = CP.capability(def, "loadStepMs", this.optionsFor(gateway), gateway) || Infinity;
        var giveUpAt = Date.now() + (this.opts.readyTimeoutMs || 30000);
        /** The form has this long from now, never longer than what is left of its whole time. */
        var limit = function (ms) {
            clearTimeout(self.readyTimer);
            self.readyTimer = setTimeout(function () {
                notLoaded({ gateway: gateway.slug, stage: "load", code: "ready_timeout", message: gateway.slug + " was not ready in time" });
            }, Math.max(0, Math.min(ms, giveUpAt - Date.now())));
        };
        /** The next step of the loading starts now; without loadStepMs only the whole time counts. */
        var step = function (ms) {
            if (live() && self.state.status === "loading") limit(ms);
        };
        step(stepMs);

        var api = this.opts.rest.forGateway(gateway, checkout);
        var sendIntent = api.intent;
        api.intent = function (fields, accountId) {
            step(Math.max(stepMs, INTENT_STEP_MS));
            return sendIntent(fields, accountId).then(function (intent) {
                goOn();
                step(stepMs);
                return intent;
            });
        };

        var events = {
            /**
             * A step of the loading is done (the SDK's script, its start), the form is not there yet. It throws once the
             * chain left this gateway: call it only inside mount's promise chain.
             */
            progress: function () { goOn(); step(stepMs); },
            ready: function () {
                if (!live()) return;
                formShown = true;
                clearTimeout(self.readyTimer);
                if (self.state.status === "loading") self.set({ status: "ready" });
            },
            processing: function () {
                if (live()) self.set({ status: "processing", notice: null });
            },
            succeeded: function (paid) {
                if (!live()) return;
                clearTimeout(self.readyTimer);
                var result = paid;
                // The address the provider stored with this intent
                if (emailAtIntent && emailAtMount && !paid.customerEmail) result = assign({}, paid, { customerEmail: emailAtMount });
                self.set({ status: "succeeded", result: result, notice: null });
                if (self.opts.onSuccess) self.opts.onSuccess(result);
            },
            failed: function (failure) {
                failure = assign({ gateway: gateway.slug }, failure);
                if (failure.stage === "load") return notLoaded(failure);
                self.fail(id, failure);
                paymentOver();
            },
            cancelled: function () {
                // A sheet closed while its payment is being checked, or after the sale: nothing is over
                if (!live() || self.state.status === "verify" || self.state.status === "succeeded") return;
                self.set({ status: "ready" });
                paymentOver();
            },
            accountChanged: function (next) {
                if (live()) self.reloadAccount(id, index, next);
            },
        };

        var ctx = {
            gateway: gateway,
            host: host,
            options: this.optionsFor(gateway),
            checkout: checkout,
            api: api,
            events: events,
            page: this.opts.page || { email: function () { return ""; }, reportEmail: function () {}, emailOk: function () { return true; } },
        };

        return Promise.resolve()
            .then(function () { return def.mount(ctx); })
            .then(function (mounted) {
                if (!live()) {
                    // replaced while loading (failover, detach)
                    try { if (mounted) mounted.destroy(); } catch (e) { /* ignore */ }
                    return;
                }
                self.mounted = mounted || { destroy: function () {} };
            })
            .catch(function (error) {
                return notLoaded(CP.toFailure(gateway.slug, error, "load"));
            });
    };

    Sequence.prototype.fail = function (id, failure) {
        var self = this;
        if (id !== this.mountId || this.state.status === "succeeded") return Promise.resolve();
        clearTimeout(this.readyTimer);

        var gateways = this.state.gateways;
        var activeIndex = this.state.activeIndex;
        var gateway = gateways[activeIndex];
        var decision = CP.decide(failure);
        // The customer pressed Pay: an intent made then (Stripe) failing is part of their payment. So is an order made
        // by the provider's own button on the buyer's click (PayPal), which starts before "processing": it is never a
        // gateway that could not load, so its box does not end and the button stays on the page
        var intentOnClick = failure.stage === "intent" && !!this.capability("intentOnClick");
        var paying = this.state.status === "processing" || intentOnClick;
        if (failure.stage === "payment") {
            var switchOn = this.opts.switchOn || "soft";
            if ((decision === "retry_same" && switchOn !== "soft") || (decision === "stop" && switchOn === "all")) decision = "next_gateway";
        }

        // Another gateway may still be tried (switch budget left, no hard decline before)
        var maxSwitches = this.opts.maxDeclineSwitches == null ? 1 : this.opts.maxDeclineSwitches;
        var canMoveOn = this.state.canSwitch && activeIndex + 1 < gateways.length && this.declineSwitches < maxSwitches;
        // A decline that moves on (switch_on) with no provider left to move to
        var noneLeft = false;
        if (decision === "next_gateway" && failure.stage === "payment") {
            if (canMoveOn) this.declineSwitches++;
            else {
                decision = "retry_same";
                noneLeft = true;
            }
        }
        // Pay on the last gateway could not start (API / network error, nothing charged): with "retry" its form
        // stays for another try instead of the box ending
        if (decision === "next_gateway" && failure.stage === "intent" && paying && activeIndex + 1 >= gateways.length &&
            this.opts.lastGatewayDecline === "retry") decision = "retry_same";
        // Nothing left to try: the box ends instead of mounting the same gateway again. Only a decline that would have
        // moved on ends it. A card error the customer fixes on the form (CVC, number, funds …) and a hard decline keep
        // the form on the last provider as on any other: another card may still pay. So does a decline without a reason
        // (Adyen's "Refused"): it may be such a card error
        var exhausted = this.opts.lastGatewayDecline === "fail" && failure.stage === "payment" && noneLeft && !CP.noReason(failure);
        if (exhausted) decision = "stop";

        var attempt = {
            gateway: failure.gateway,
            accountId: gateway ? gateway.accountId : null,
            order: gateway ? gateway.order : activeIndex + 1,
            failure: failure,
            decision: decision,
            at: Date.now(),
        };
        var attempts = this.state.attempts.concat([attempt]);
        if (this.opts.onAttemptFailed) this.opts.onAttemptFailed(attempt);
        var messages = this.opts.messages || {};
        var notice = function (kind) {
            return { decision: kind, failure: failure, message: messages[kind] || CP.defaultMessages[kind] || "" };
        };

        if (decision === "again") {
            // Not a decline and nothing was charged (a 3D Secure session the API could not use): the same form stays
            // and the next Pay starts over, never on another gateway
            this.set({ attempts: attempts });
            return this.stay(id, notice("again"));
        }

        if (exhausted) {
            this.ended = true;
            this.unmount();
            this.set({ attempts: attempts, status: "failed", canSwitch: false, notice: notice("stop") });
            if (this.opts.onExhausted) this.opts.onExhausted(attempts);
            return Promise.resolve();
        }

        if (decision === "next_gateway") {
            // Before the customer pressed Pay (SDK / key / intent problem) the switch is silent; after it they are
            // told to enter the card again in the next form (no "processing…" left over a fresh form)
            var silent = (failure.stage === "load" || failure.stage === "intent") && !paying;
            var delay = silent ? 0 : this.opts.switchDelayMs || 0;
            // "Not approved" only for a decline: a payment that could not start was seen by no bank
            var told = notice(failure.stage === "payment" ? "next_gateway" : "not_processed");
            var next = function () {
                if (id !== self.mountId) return; // detached, retried or replaced meanwhile
                return self.mount(activeIndex + 1, silent ? self.state.notice : told);
            };
            if (delay > 0) {
                this.set({ attempts: attempts, status: "processing", notice: told });
                return CP.wait(delay).then(next);
            }
            this.set({ attempts: attempts });
            return next() || Promise.resolve();
        }
        if (decision === "stop") {
            this.set({ attempts: attempts, canSwitch: false });
            return this.stay(id, notice(CP.declineNotice(failure, "stop")));
        }
        if (decision === "retry_same") {
            this.set({ attempts: attempts });
            // Pay that could not start is not a decline: "could not be processed, enter the card again"; a button that
            // makes its own order (PayPal) has no card to re-enter: "could not be completed", the button stays
            if (intentOnClick) return this.stay(id, notice("failed"));
            return this.stay(id, notice(failure.stage === "intent" ? "not_processed" : CP.declineNotice(failure)));
        }

        // verify: the customer has nothing to press; the server is asked every verifyPollMs until it knows
        this.set({ attempts: attempts, status: "verify", notice: notice("verify") });
        if (!this.opts.verifyPayment) return Promise.resolve();
        var until = Date.now() + (this.opts.verifyMaxMs || 150000);
        var ask = function () {
            return self.opts.verifyPayment(attempt).catch(function () { return null; }).then(function (paid) {
                if (id !== self.mountId || self.state.status !== "verify") return;
                if (paid === true) {
                    var result = { gateway: failure.gateway, accountId: attempt.accountId, data: null };
                    self.set({ status: "succeeded", result: result, notice: null });
                    if (self.opts.onSuccess) self.opts.onSuccess(result);
                    return;
                }
                if (paid !== false && Date.now() < until) return CP.wait(self.opts.verifyPollMs || 5000).then(ask);
                // Not paid, or still unknown after verifyMaxMs: the page takes over (it reloads); without that hook a
                // payment that was not made mounts the same gateway again, never silently another one
                if (self.opts.onVerifyEnd) return self.opts.onVerifyEnd(paid === false ? false : null, attempt);
                if (paid === false) return self.mount(activeIndex, notice("retry_same"));
            });
        };
        return ask();
    };

    Sequence.prototype.stay = function (id, notice) {
        if (this.capability("remountOnRetry") || !this.mounted || id !== this.mountId) {
            return this.mount(this.state.activeIndex, notice);
        }
        this.set({ status: "ready", notice: notice });
        return Promise.resolve();
    };

    /** The API used another account than the loaded SDK: reload the same gateway once with the new key. */
    Sequence.prototype.reloadAccount = function (id, index, next) {
        if (this.accountReloads[index]) {
            this.fail(id, { gateway: next.slug, stage: "load", code: "account_changed_again", message: "Payment account changed twice" });
            return;
        }
        this.accountReloads[index] = true;
        this.set({ gateways: this.state.gateways.map(function (gateway, i) { return i === index ? next : gateway; }) });
        this.mount(index);
    };

    Sequence.BUSY = BUSY;
    CP.Sequence = Sequence;
})(window, document);
