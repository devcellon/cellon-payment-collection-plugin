/* Cellon Payment Collection: page code for [cellon_payment_checkout].
 *
 * Uses the plugin's own browser core (assets/js/core.js, sequence.js) and the gateway files
 * (assets/js/gateways/*.js), which register themselves. Nothing here names a gateway: what differs per
 * gateway (who collects the email, its pay button, the processing notice, the wallet container class,
 * analytics, a redirect return) comes from its registered definition, and the per-site event names and
 * options come from the server.
 *
 * Provider 1 is mounted; after a declined payment provider 2 mounts in the same place. A provider that
 * fails to load is skipped silently. Every payment call goes to this plugin's REST endpoints; the browser
 * never talks to the Cellon API, never holds its token and never claims a payment result.
 *
 * Plain ES2017, not transpiled. Events on the wrapper (bubble):
 *   cellon:payment:mounted, cellon:payment:success (cancelable: preventDefault() keeps the page),
 *   cellon:payment:attempt-failed, cellon:payment:exhausted
 */
(function () {
    "use strict";

    var CP = window.CellonPC;
    var settings = window.cellonPaymentCollection || {};
    var messages = settings.messages || {};
    var SHOWN = ["ready", "processing", "verify", "succeeded"]; // a gateway's form is on the page
    var PENDING_KEEP_MS = 86400000; // an undecided payment is remembered for a day
    var PENDING_ASK_MS = 4000;      // how long Pay waits for the last question about it
    var SESSION_MS = 3000000;       // a provider's session is used again for 50 minutes (Adyen keeps it for an hour)
    var SESSION_CHECK_MS = 15000;   // and after a lost answer the customer can try again on it this soon
    var EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

    function emit(el, name, detail) {
        var event = new CustomEvent("cellon:payment:" + name, { bubbles: true, cancelable: true, detail: detail });
        el.dispatchEvent(event);
        return event;
    }

    function post(url, body) {
        return CP.post(url, body);
    }

    /* ------------------------------------------------------------ site analytics */

    function push(event, extra) {
        if (!event) return;
        window.dataLayer = window.dataLayer || [];
        var item = { event: event };
        if (extra) for (var key in extra) if (Object.prototype.hasOwnProperty.call(extra, key)) item[key] = extra[key];
        window.dataLayer.push(item);
    }

    function storage(kind, key, value) {
        try {
            var store = window[kind];
            if (value === undefined) return store.getItem(key);
            store.setItem(key, value);
        } catch (e) { /* private mode */ }
        return null;
    }

    /** Event names per gateway come from the server (each PHP provider declares its own per site). */
    function siteEvents(site, quizResultId) {
        var events = (site && site.events) || {};
        var of = function (slug) { return (events.gateways || {})[slug] || {}; };
        return {
            success: function (slug, data) {
                push(of(slug).success);
                if (events.first_sale_fronted && quizResultId) {
                    var key = "first_sale_fronted_" + quizResultId;
                    if (!storage("localStorage", key)) {
                        var def = CP.gateway(slug);
                        var referenceKey = def && def.analytics && def.analytics.referenceKey;
                        var extra = null;
                        if (referenceKey && data && data.reference) {
                            extra = {};
                            extra[referenceKey] = data.reference;
                        }
                        push("first_sale_fronted", extra);
                        storage("localStorage", key, "1");
                    }
                }
                if (of(slug).first_sale && data && data.first_sale_usd_price) {
                    try {
                        if (window.analytics && typeof window.analytics.track === "function") {
                            window.analytics.track("first_sale", { amount: parseFloat(data.first_sale_usd_price) || 0 }, "custom");
                        }
                    } catch (e) { /* analytics must never break the checkout */ }
                }
            },
            failed: function (slug) {
                var name = of(slug).failed;
                if (name && !storage("sessionStorage", "paymentFailedRecorded")) {
                    push(name);
                    storage("sessionStorage", "paymentFailedRecorded", "true");
                }
            },
            submitted: function (slug) {
                var name = of(slug).submit_gtag;
                if (name && typeof window.gtag === "function") {
                    window.gtag("event", name, { event_category: name });
                }
            },
        };
    }

    /**
     * The typed address, kept from Pay until it is saved. The page saves it once it knows the payment went through; when
     * the customer leaves or reloads before that, the server saves it as it opens the next page (Unsaved_Email, which
     * also removes this cookie).
     */
    function keepEmail(site, client, email) {
        var token = (/\/checkouts\/([a-f0-9]{64})$/.exec((client && client.base) || "") || [])[1];
        if (!site.collectEmail || !token || !EMAIL_RE.test(email || "")) return;
        document.cookie = "cpc_unsaved_email=" + encodeURIComponent(token + "|" + email) + "; max-age=7200; path=/; samesite=lax" +
            (window.location.protocol === "https:" ? "; secure" : "");
    }

    /* Dummy-email checkouts, after the first sale: this plugin's POST …/checkouts/<token>/email saves the address
     * on the customer (PUT /customer/update-customer-email, as the Core plugin's submit_email did), with the
     * themes' cookie / Chargeblast before the call and the GTM / analytics events once it is saved. */
    function submitCollectedEmail(site, client, email) {
        if (!email || !EMAIL_RE.test(email) || !client) return Promise.resolve();
        keepEmail(site, client, email);
        document.cookie = "user_email=" + encodeURIComponent(email) + "; expires=" + new Date(Date.now() + 2 * 60 * 60 * 1000).toUTCString() + "; path=/";
        if (site.events && site.events.chargeblast && typeof window.Chargeblast !== "undefined") {
            try { window.Chargeblast.identify(email); } catch (e) { /* ignore */ }
        }
        var request = client.post("/email", { email: email })
            .then(function () {
                push("autoEvent", { eventCategory: "funnel", eventAction: "email_insert", type: { email: email } });
                try { if (window.analytics) window.analytics.track("email_submitted", {}, "click"); } catch (e) { /* ignore */ }
            })
            .catch(function () { /* the payment is recorded; the email update is best effort, as before */ });
        // Do not hold the redirect longer than 2.5 s
        return Promise.race([request, new Promise(function (resolve) { setTimeout(resolve, 2500); })]);
    }

    function preloader(site, show) {
        if (!site || !site.preloader || !window.jQuery) return;
        var $ = window.jQuery;
        var el = $(site.preloader);
        if (!el.length) return;
        if (show) { el.find(".loader-text").hide(); el.fadeIn("fast"); }
        else { el.fadeOut(1000); el.find(".loader-text").show(); }
    }

    /* ---------------------------------------------------------------- first sale */

    function mountFirstSale(root, config) {
        var site = config.site || {};
        var labels = site.labels || {};
        var ids = site.ids || {};
        var response = document.getElementById(ids.response) || root.querySelector(".cpc-response");
        var analytics = siteEvents(site, config.quizResultId);

        function say(text, kind) {
            if (!response) return;
            pendingShown = false;
            // Nothing else to say while an earlier payment is not confirmed: the page says what to do about it, one thing
            // at a time. Wait while it is being checked, then try again
            if (!text && pending && !done && !paying()) {
                var wait = holdLeft() > 0;
                pendingShown = true;
                text = wait ? messages.verify || CP.defaultMessages.verify : messages.pending || CP.defaultMessages.pending;
                kind = wait ? "success" : "error";
            }
            response.innerHTML = text ? '<p class="wpf_form_notices wpf_form_notice_' + (kind || "error") + '"></p>' : "";
            if (text) response.firstChild.textContent = text;
        }

        if (!CP || !CP.Sequence) {
            if (window.console) console.error("Cellon Payment Collection: browser core missing (assets/js/core.js, sequence.js)");
            say(messages.unavailable);
            return;
        }

        var rest = CP.restClient(config.rest);
        var options = config.options || {};
        var policy = config.policy || {};
        var units = [];
        var done = false;
        var lastStatus = null;

        function chainUnit() {
            return units.filter(function (unit) { return !unit.isDirect; })[0] || null;
        }
        function activeOf(unit) {
            var state = unit && unit.checkout.getState();
            return state && state.active ? state : null;
        }
        /** page | element | provider: who collects the email for the card chain's active gateway. */
        function emailMode() {
            var state = activeOf(chainUnit());
            if (!state) return "page";
            return CP.capability(state.def, "email", options[state.active.slug], state.active) || "page";
        }

        // ---- email collection (dummy email): the active gateway decides who asks for it
        var emailWrap = root.querySelector("[data-cpc-email]");
        var emailInput = emailWrap ? emailWrap.querySelector("input") : null;
        var reportedEmail = "";   // last address a provider element reported (Stripe Contact Details)
        var copiedEmail = "";     // last reported address copied into the page's email field

        function typedEmail() {
            if (emailMode() === "element") return reportedEmail.trim();
            return emailInput ? emailInput.value.trim() : "";
        }
        function emailOk(showError) {
            var mode = emailMode();
            if (mode === "provider") return true;
            if (mode === "element") {
                // The element validates an empty / incomplete address itself on submit; a typed invalid one stops here
                var typed = typedEmail();
                if (typed && !EMAIL_RE.test(typed)) { if (showError) say(labels.email_error); return false; }
                return true;
            }
            if (!emailInput || emailWrap.hidden) return true;
            var ok = EMAIL_RE.test(typedEmail());
            if (!ok && showError) { say(labels.email_error); emailInput.focus(); }
            return ok;
        }
        function liveCheck(value) {
            if (value === "" || EMAIL_RE.test(value.trim())) say("");
            else say(labels.email_error);
        }
        if (emailInput) {
            emailInput.addEventListener("input", function () { liveCheck(emailInput.value); });
        }

        // ---- a payment a gateway's SDK sent to the provider itself (Adyen Web): until its answer came, the provider may
        // have taken the money and the server knows nothing. Kept in this browser for this quiz result, with the checkout
        // that opened it: after a reload it is one more payment the form waits for (pending, below)
        var sentKey = config.quizResultId ? "cpc_payment_sent:" + config.quizResultId : "";
        var sent = null;
        function stored(key) {
            try { return key ? JSON.parse(window.localStorage.getItem(key) || "null") : null; } catch (e) { return null; }
        }
        function store(key, value) {
            try {
                if (!key) return;
                if (value) window.localStorage.setItem(key, JSON.stringify(value));
                else window.localStorage.removeItem(key);
            } catch (e) { /* private mode: this page view still knows */ }
        }
        function readSent() {
            sent = stored(sentKey);
            return sent && sent.rest && sent.provider && sent.reference ? sent : null;
        }
        function keepSent(value) {
            sent = value;
            store(sentKey, value);
        }
        /** The status question about it; the server then answers "not paid" only once its webhook had time to land. */
        function askAbout(payment) {
            return payment ? { unanswered: { provider: payment.provider, reference: payment.reference } } : {};
        }

        // ---- a payment that was not confirmed, on any gateway: the provider has not decided it yet (CP.stillPending,
        // e.g. Adyen "Received"), or its answer got lost. The wait for it ends after a while and the form comes back.
        // Kept in this browser too, so the form never comes back without a word: the page says to try again and the Pay
        // button too, it goes on by itself once that payment is recorded, and it asks about it once more before another
        // payment starts. The form itself is never closed for it.
        // hold: its answer got lost, so the money may be taken already. Until config.holdMs since that payment (time for
        // its sale to be recorded) the page says to wait, and another payment starts only after that.
        // again: the provider's session of that payment (Adyen). The provider takes one payment per session, so its own
        // form may try again on it at once, without that wait; every other form waits. taken: the provider has the money
        // (it said so, or it refused a second payment on the session): the wait is config.unansweredMs
        var pendingKey = config.quizResultId ? "cpc_payment_pending:" + config.quizResultId : "";
        var pending = null;
        var pendingClient = null;
        var watching = false;
        var holdMs = config.holdMs == null ? 90000 : config.holdMs;
        var openedAt = Date.now();
        var pendingShown = false; // the notice on the page is about that payment
        var holdTimer = 0;
        var repeat = null;        // that payment, while its provider's form uses its session again
        function repeatable(slug) {
            return !!(pending && pending.again && pending.provider === slug && Date.now() - pending.opened < SESSION_MS);
        }
        /** How long another payment on this gateway still waits (default: the card chain's gateway on the page). */
        function holdLeft(slug) {
            if (!pending || !pending.hold) return 0;
            if (!slug) {
                var state = chainUnit() && chainUnit().checkout.getState();
                var first = state && state.active ? state.active : CP.normalizeGateways(config.chain)[0];
                slug = first ? first.slug : "";
            }
            return repeatable(slug) ? 0 : pending.at + (pending.taken ? config.unansweredMs || 660000 : holdMs) - Date.now();
        }
        function keepPending(value) {
            pending = value;
            pendingClient = value ? CP.restClient(value.rest) : null;
            store(pendingKey, value);
            pendingChanged();
        }
        /** Wait or try again: the notice follows, now and once the wait is over. */
        function pendingChanged() {
            clearTimeout(holdTimer);
            if (holdLeft() > 0) holdTimer = setTimeout(pendingChanged, holdLeft() + 50);
            if (done) return;
            if (pendingShown && !paying()) say("");
        }
        /** The checkout a gateway's payment belongs to: this page's, or the one that opened the session used again. */
        function clientOf(slug) {
            return repeat && repeat.provider === slug ? CP.restClient(repeat.rest) : rest;
        }
        function readPending() {
            var value = stored(pendingKey);
            if (value) keepPending(value.rest && value.provider && Date.now() - value.at < PENDING_KEEP_MS ? value : null);
            return pending;
        }
        /** A payment of this page is running or being checked. */
        function paying() {
            return units.some(function (unit) { return CP.Sequence.BUSY.indexOf(unit.checkout.getState().status) !== -1; });
        }
        /**
         * Is it recorded by now? The paid answer, else null. The checkout that opened it is asked; once the server no
         * longer has that one, this page's own, which finds the recorded sale of the same quiz result too.
         */
        function askPending() {
            var client = pendingClient, payment = pending;
            return client.status(askAbout(payment.reference ? payment : null)).then(function (data) {
                if (data && data.paid === true) return { client: client, data: data };
                // The checkout that opened it knows it was not paid (this page's own knows nothing of it): no more waiting
                if (data && data.paid === false && client !== rest && pending === payment && payment.hold) {
                    payment.hold = false;
                    keepPending(payment);
                }
                return null;
            }, function (error) {
                if (!error || error.status !== 410 || client === rest) return null;
                pendingClient = rest;
                return askPending();
            });
        }
        function pendingPaid(found) {
            units.forEach(function (unit) { unit.box.setAttribute("data-locked", ""); }); // nothing to press while the page leaves
            succeed({ gateway: pending.provider, accountId: null, data: found.data }, found.client);
        }
        function watchPending() {
            if (!pending || watching) return;
            watching = true;
            var since = Date.now();
            var next = function () {
                CP.wait(Date.now() - since < 600000 ? 5000 : 30000).then(function () {
                    if (done || !pending) return;
                    if (paying()) return next(); // the new payment ends first
                    askPending().then(function (found) {
                        if (done || !pending) return;
                        if (found && !paying()) return pendingPaid(found);
                        next();
                    });
                });
            };
            next();
        }
        /**
         * Before a payment starts. null: nothing to ask, pay. Else a promise: true = pay, false = the earlier payment is
         * recorded by now and the page moves on. A slow or missing answer never holds the customer up; only right after a
         * payment without an answer is it asked on, until its webhook had time (config.holdMs since that payment).
         */
        function beforePay(slug) {
            if (done) return Promise.resolve(false);
            if (!pending) return null;
            var held = holdLeft(slug) > 0;
            if (held) say(messages.verify || CP.defaultMessages.verify, "success");
            var ask = function () {
                return Promise.race([askPending(), CP.wait(PENDING_ASK_MS)]).then(function (found) {
                    if (found && !done) pendingPaid(found);
                    if (done) return false;
                    if (holdLeft(slug) > 0) return CP.wait(Math.min(5000, holdLeft(slug))).then(ask);
                    if (held) say(site.processingNotice === false ? "" : messages.processing, "success");
                    return true;
                });
            };
            return ask();
        }
        /** The REST client of one box: a payment that starts at the server (not the intent a form loads with) asks first. */
        function payingRest(loading) {
            var client = Object.create(rest);
            client.forGateway = function (gateway, checkout) {
                var api = rest.forGateway(gateway, checkout);
                ["intent", "pay", "threeDsSession", "chargeToken"].forEach(function (step) {
                    var send = api[step];
                    api[step] = function (fields, accountId) {
                        var asked = loading() ? null : beforePay(gateway.slug);
                        if (!asked) return send(fields, accountId);
                        return asked.then(function (pay) { return pay ? send(fields, accountId) : new Promise(function () {}); }); // the page leaves
                    };
                });
                return api;
            };
            return client;
        }

        /** Handed to every gateway's mount context. */
        var page = {
            email: typedEmail,
            beforePay: beforePay,
            // session: the intent's answer, when its session can be used again; null: the provider has the money
            paymentSent: function (provider, reference, email, session) {
                var client = clientOf(provider);
                keepEmail(site, client, email);
                keepSent({ rest: client.base, provider: provider, reference: reference, email: email || "", at: Date.now(), again: session || undefined, taken: session === null, opened: client === rest ? openedAt : repeat.opened });
            },
            // reference: the provider accepted a new payment on this session, so the earlier one on it took nothing
            paymentAnswered: function (reference) {
                keepSent(null);
                if (reference && pending && pending.reference === reference) keepPending(null);
            },
            /** { intent, rest } of a payment without an answer whose session this gateway's form uses again, else null. */
            unansweredSession: function (provider) {
                repeat = repeatable(provider) ? pending : null;
                return repeat && { intent: repeat.again, rest: repeat.rest };
            },
            sessionEnded: function () {
                repeat = null;
                if (pending) keepPending(Object.assign({}, pending, { again: undefined }));
            },
            // A payment is being checked ("do not pay again"): a form that can submit on its own sends nothing now
            checking: function () { return units.some(function (unit) { return unit.checkout.getState().status === "verify"; }); },
            // The page's email check (with its error message), for a gateway whose form can submit without the
            // page's Pay button (Adyen Drop-in: Enter in the card form)
            emailOk: function () { return emailOk(true); },
            reportEmail: function (address) {
                // A field that just opened reports itself empty: not typing, the notice above it stays (the switch message)
                var changed = (address || "") !== reportedEmail;
                reportedEmail = address || "";
                var trimmed = reportedEmail.trim();
                // The next gateway gets the same address: the page's field shows it filled in, and the next
                // intent carries it as customer_email (the shared initiate binds the session's card token to it)
                if (emailInput && (emailInput.value === "" || emailInput.value === copiedEmail)) {
                    emailInput.value = trimmed;
                    copiedEmail = trimmed;
                }
                var chain = chainUnit();
                if (chain && EMAIL_RE.test(trimmed)) chain.checkout.setOptions({ checkout: checkoutInput(trimmed) });
                if (changed) liveCheck(reportedEmail);
            },
            // The address a provider's own form was paid with (Solidgate): it replaces one typed on an earlier gateway,
            // also when the customer leaves before the sale is confirmed
            collectedEmail: function (address) {
                if (!EMAIL_RE.test(address || "")) return;
                if (emailInput) emailInput.value = address;
                keepEmail(site, rest, address);
            },
        };

        function checkoutInput(customerEmail) {
            var input = {
                currency: config.checkout && config.checkout.currency ? config.checkout.currency : undefined,
                amount: config.checkout && config.checkout.amount ? Number(config.checkout.amount) : undefined,
                priceCategory: priceCategory,
            };
            if (customerEmail) input.customerEmail = customerEmail;
            return input;
        }

        /**
         * The plan the buyer picked on a multi-plan page, read when an intent starts: the page's
         * ab_testing_price_category field (wwiqtest quiz-checkout-v3: hidden #plan_type_field, '' for the
         * trial plan, a price_list category such as "regular" otherwise; a radio group works too).
         * null when the page has no such field: the server then keeps the plan the checkout was rendered with.
         */
        function priceCategory() {
            var fields;
            try {
                fields = document.querySelectorAll(config.priceCategoryField || 'input[name="ab_testing_price_category"]');
            } catch (e) {
                return null;
            }
            for (var i = 0; i < fields.length; i++) {
                var field = fields[i];
                if (field.type === "radio" || field.type === "checkbox") {
                    if (field.checked) return String(field.value || "");
                    continue;
                }
                return String(field.value || "");
            }
            return null;
        }

        function verifyPayment(attempt) {
            return clientOf(attempt.gateway).status(askAbout(sent)).then(function (data) {
                lastStatus = data;
                if (data && data.paid === true) return true;
                // No answer from the provider: its webhook had its time, or its session can be used again. The page
                // reloads, the form is back, and the page asks on
                if (sent && Date.now() - sent.at > (sent.again ? Math.min(SESSION_CHECK_MS, holdMs) : holdMs)) return verifyEnded(null);
                if (data && data.paid === false) return false;
                return null;
            }, function (error) {
                // The server no longer has this checkout: asking on tells nothing. The page reloads now (the Core plugin
                // sends a recorded sale on to the next page) and the new checkout asks about the payment
                if (sent && error && error.status === 410) verifyEnded(null);
                throw error;
            });
        }

        // One payment at a time: while one box processes or verifies, the others are locked (the server enforces it too)
        function syncLocks() {
            var busy = null;
            units.forEach(function (unit) {
                if (CP.Sequence.BUSY.indexOf(unit.checkout.getState().status) !== -1) busy = unit;
            });
            units.forEach(function (unit) {
                var locked = !!busy && busy !== unit;
                unit.box.toggleAttribute("data-locked", locked);
                unit.box.setAttribute("aria-disabled", locked ? "true" : "false");
            });
            syncLayout();
        }

        // Express row (wallets + direct providers) and the "Or Pay with Card" line only when something shows there
        var express = root.querySelector(".cpc-express");
        var wallets = ids.wallets ? document.getElementById(ids.wallets) : null;
        var line = root.querySelector(".cpc-line");
        var walletClass = "";

        // card_reveal: the card form opens with its own button and closes with its back link; the express row
        // hides while it is open, until a card payment fails: then PayPal and the wallets show again above the
        // card form, so the customer can pay another way without finding the back link. Slides as the themes'
        // checkout pages did when jQuery is there.
        var reveal = root.querySelector(".cpc-reveal");
        var card = root.querySelector(".cpc-card");
        var cardOpen = false;
        var cardFailed = false;
        function slide(el, show) {
            var $ = window.jQuery;
            if ($ && $.fn && $.fn.slideDown) {
                $(el).stop(true, true); // runs a pending slide's callback first
                if (show) {
                    el.hidden = false;
                    $(el).hide().slideDown(300);
                } else {
                    $(el).slideUp(300, function () { el.hidden = true; });
                }
                return;
            }
            el.hidden = !show;
            el.style.display = show ? "block" : "none"; // beats a theme rule that keeps #paymentFrm closed
        }
        function openCard(open) {
            if (open === cardOpen) return;
            cardOpen = open;
            slide(card, open);
            slide(reveal, !open);
            syncLayout();
        }
        if (reveal && card) {
            reveal.querySelector("button").addEventListener("click", function () { openCard(true); });
            var back = card.querySelector(".cpc-back");
            if (back) {
                back.addEventListener("click", function () { openCard(false); });
                back.addEventListener("keydown", function (event) {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    openCard(false);
                });
            }
        }

        function syncLayout() {
            var walletShown = !!(wallets && !wallets.hidden && wallets.children.length);
            var directShown = !!root.querySelector(".cpc-box--direct:not([hidden])");
            if (wallets) wallets.style.display = walletShown ? "" : "none";
            if (express) {
                express.hidden = (cardOpen && !cardFailed) || (!walletShown && !directShown);
                express.classList.toggle("cpc-express--single", !(walletShown && directShown));
            }
            var chainBox = root.querySelector(".cpc-box--chain");
            if (line) line.hidden = (express ? express.hidden : true) || !chainBox || chainBox.hidden;

            var state = activeOf(chainUnit());
            var mounted = !!state && SHOWN.indexOf(state.status) !== -1;
            // The page's field is for gateways that use it, and only once their form has mounted (a provider
            // that is still loading, or fails to load, shows no empty field)
            if (emailWrap) emailWrap.hidden = !state || !mounted || emailMode() !== "page";
            // The active gateway's class on the wallet container (Solidgate: #gpay_btn.solid_gpay)
            if (wallets) {
                var next = state ? CP.capability(state.def, "walletClass", options[state.active.slug], state.active) || "" : "";
                if (next !== walletClass) {
                    if (walletClass) wallets.classList.remove(walletClass);
                    if (next) wallets.classList.add(next);
                    walletClass = next;
                }
            }
        }
        if (wallets && window.MutationObserver) new MutationObserver(syncLayout).observe(wallets, { childList: true, attributes: true, attributeFilter: ["hidden", "data-wallets"] });

        /** client: REST client of the checkout that was paid (a redirect return confirms on its own checkout). */
        function succeed(result, client) {
            if (done) return;
            done = true;
            keepSent(null);
            keepPending(null);
            var data = (result && result.data) || {};
            var slug = (result && result.gateway) || data.gateway || "";
            var url = data.redirect_url || (lastStatus && lastStatus.redirect_url) || config.successUrl;
            analytics.success(slug, data);
            say(data.message || labels.success, "success");
            preloader(site, true);
            var email = data.collected_email || (EMAIL_RE.test(typedEmail()) ? typedEmail() : "");
            var next = site.collectEmail && email ? submitCollectedEmail(site, client || rest, email) : Promise.resolve();
            next.then(function () {
                var event = emit(root, "success", result);
                if (!event.defaultPrevented && url) window.location.href = url;
            });
        }

        /**
         * An unclear payment the server then found not paid (or still could not tell after config.verifyMaxMs): the
         * page reloads. A new checkout starts, and the Core plugin sends a customer whose sale the API recorded on
         * to the next page.
         */
        function verifyEnded(paid) {
            if (done) return;
            done = true;
            // The form comes back with "try again" (pending). Still unknown: the page asks on after the reload
            if (paid === false && sent) keepPending(sent);
            if (paid === false) {
                keepSent(null);
                if (pending) keepPending(Object.assign({}, pending, { hold: false, again: undefined }));
            }
            var event = emit(root, "verify-end", { paid: paid });
            if (!event.defaultPrevented) window.location.reload();
        }

        function mountBox(box, details, isDirect) {
            var gateways = CP.normalizeGateways(details);
            var el = function (name) { return box.querySelector(".cpc-" + name); };
            var host = el("host"), pay = el("pay"), actions = el("actions");
            var payText = pay ? pay.querySelector(".cpc-pay__label") : null;
            var payLabel = payText ? payText.textContent : "";
            var previous = { status: "idle", slug: "", notice: "" };
            var notLoaded = false; // no card gateway could load: the button reloads the page

            if (!gateways.length) {
                box.hidden = true;
                return null;
            }

            var checkout = new CP.Sequence({
                gateways: gateways,
                rest: payingRest(function () { return checkout.getState().status === "loading"; }),
                checkout: checkoutInput(),
                options: options,
                page: page,
                messages: messages,
                maxDeclineSwitches: isDirect ? 0 : (policy.maxDeclineSwitches == null ? 1 : policy.maxDeclineSwitches),
                switchOn: policy.switchOn,
                lastGatewayDecline: isDirect ? "retry" : policy.lastGatewayDecline,
                switchDelayMs: policy.switchDelayMs,
                verifyPayment: verifyPayment,
                verifyMaxMs: config.verifyMaxMs,
                onVerifyEnd: verifyEnded,
                onSuccess: function (result) { succeed(result, clientOf(result.gateway)); },
                onAttemptFailed: function (attempt) {
                    var stage = attempt && attempt.failure && attempt.failure.stage;
                    // Only real payment failures count for analytics (not a provider that could not load)
                    if (stage === "payment" || stage === "confirm") analytics.failed(attempt.gateway);
                    // (one the gateway reported as sent is kept already)
                    if (attempt.decision === "verify" && stage !== "intent" && !sent) {
                        keepPending({ rest: clientOf(attempt.gateway).base, provider: attempt.gateway, email: EMAIL_RE.test(typedEmail()) ? typedEmail() : "", at: Date.now(), hold: !CP.stillPending(attempt.failure) });
                    }
                    preloader(site, false);
                    emit(root, "attempt-failed", { box: isDirect ? "direct" : "chain", attempt: attempt });
                },
                onExhausted: function (attempts) {
                    // The last gateway's own payment failed. One that did not load leaves the button that reloads the
                    // page, also when a gateway before it declined
                    var last = attempts.length ? attempts[attempts.length - 1].failure : null;
                    var paid = !!last && (last.stage === "payment" || last.stage === "confirm");
                    if (isDirect) {
                        // A direct provider that cannot load (no client id, not eligible) leaves quietly
                        if (!attempts.some(function (a) { return a.failure && a.failure.stage !== "load" && a.failure.stage !== "intent"; })) box.hidden = true;
                    } else if (paid) {
                        say(messages.failed);
                        // Every card gateway is used up: no empty card frame under "Or Pay with Card" (the
                        // notice lives outside the box; wallets / PayPal above stay)
                        box.hidden = true;
                    } else {
                        // Not one could load (connection, blocked scripts) and nothing was paid: never a page without
                        // anything to press. The button reloads the page, and PayPal shows beside the open card form
                        notLoaded = true;
                        cardFailed = true;
                        render();
                        if (!paying()) say(messages.unavailable); // (PayPal is being paid: what it says stays)
                    }
                    syncLayout();
                    emit(root, "exhausted", { box: isDirect ? "direct" : "chain", attempts: attempts });
                },
            });

            function render() {
                var state = checkout.getState();
                var slug = state.active ? state.active.slug : "";
                box.setAttribute("data-status", state.status);
                box.setAttribute("data-gateway", slug);

                var text = state.notice && state.notice.message;
                if (text && text !== previous.notice) say(text, state.notice.decision === "verify" ? "success" : "error");
                // A card payment the customer started failed (declined, could not be processed): show the other ways
                // to pay again. Not while its outcome is being checked ("do not pay again")
                if (!isDirect && text && state.notice.decision !== "verify") cardFailed = true;
                // (also the "processing" line, when the customer closed the wallet's sheet or the form loads again)
                if (!text && (previous.notice || previous.status === "processing") && (state.status === "ready" || state.status === "loading")) say("");

                if (state.status === "processing" && previous.status !== "processing") {
                    analytics.submitted(slug);
                    keepEmail(site, rest, typedEmail());
                    // The pay button shows the short processing label; the green notice line the full
                    // "Processing your payment… Please wait." (not for a gateway that shows its own state)
                    if (state.active && CP.capability(state.def, "processingNotice", options[slug], state.active) !== false && !(state.notice && state.notice.message)) {
                        say(site.processingNotice === false ? "" : messages.processing, "success");
                    }
                }
                if (state.status === "failed" || (state.status === "ready" && previous.status === "processing")) preloader(site, false);

                pay.hidden = !notLoaded && !(state.needsPayButton && (state.status === "ready" || state.status === "processing"));
                pay.disabled = !notLoaded && state.status !== "ready";
                // Two texts only: the page's Pay text and the processing text (both the site's ACF)
                if (payText) payText.textContent = state.status === "processing" ? labels.processing || payLabel : payLabel;
                actions.hidden = pay.hidden;
                if (state.status === "failed" && isDirect) box.hidden = true;

                var moved = !isDirect && !!previous.slug && previous.slug !== slug;
                previous = { status: state.status, slug: slug, notice: text || "" };
                if (moved && pending) pendingChanged(); // another gateway: its own wait for the earlier payment
                syncLocks();
            }

            pay.addEventListener("click", function () {
                // The whole page: the browser would join a new request for a script to the one that hangs
                if (notLoaded) return window.location.reload();
                if (!emailOk(true)) return;
                checkout.submit();
            });
            if (emailInput && !isDirect) {
                // Gateways created with an email keep it: give the typed one to the sequence on blur
                emailInput.addEventListener("blur", function () {
                    if (emailMode() === "page" && EMAIL_RE.test(typedEmail())) checkout.setOptions({ checkout: checkoutInput(typedEmail()) });
                });
            }
            checkout.subscribe(render);
            render();
            checkout.attach(host);
            box.cellonCheckout = checkout;
            return { box: box, checkout: checkout, gateways: gateways, isDirect: isDirect };
        }

        /** The card gateways of the chain at these places from this one (0: itself, 1: the next …). */
        function chainPart(slug, from, to) {
            var slugs = CP.normalizeGateways(config.chain).map(function (gateway) { return gateway.slug; });
            var at = slugs.indexOf(slug);
            return at === -1 ? [] : config.chain.filter(function (detail) {
                var place = slugs.indexOf(String(detail.payment_provider_slug || "").toLowerCase()) - at;
                return place >= from && place <= to;
            });
        }

        function mountAll() {
            Array.prototype.forEach.call(root.querySelectorAll("[data-cpc-box]"), function (box) {
                var isDirect = box.getAttribute("data-cpc-box") === "direct";
                var details = config.chain || [];
                if (isDirect) {
                    try { details = JSON.parse(box.getAttribute("data-cpc-details") || "[]"); } catch (e) { details = []; }
                }
                var unit = mountBox(box, details, isDirect);
                if (unit) units.push(unit);
            });
            syncLayout();
            watchPending();
            root.cellonCheckouts = units.map(function (unit) { return unit.checkout; });
            emit(root, "mounted", { gateways: units.map(function (unit) { return unit.gateways; }) });
        }

        // ---- back from a provider redirect (3DS, Alipay): confirm it on the checkout that created it
        readPending();
        var resume = config.resume;
        var resumeDef = resume && resume.provider ? CP.gateway(resume.provider) : null;
        function cleanUrl() {
            var params = (resumeDef && resumeDef.resume && resumeDef.resume.params) || [];
            try {
                var url = new URL(window.location.href);
                params.forEach(function (key) { url.searchParams.delete(key); });
                window.history.replaceState({}, document.title, url.toString());
            } catch (e) { /* ignore */ }
        }
        if (resume && resume.rest && resume.status !== "failed" && resumeDef && resumeDef.resume) {
            say(messages.processing, "success");
            preloader(site, true);
            var resumeClient = CP.restClient(resume.rest);
            var resumeAccount = resume.account != null ? String(resume.account) : null;
            // The gateway's confirm fields, or a promise of them (Adyen finishes its session in Adyen Web first)
            Promise.resolve().then(function () {
                return resumeDef.resume.body(resume.reference, options[resume.provider] || {}, resumeClient.forGateway({ slug: resume.provider, accountId: resumeAccount }, {}));
            }).then(function (body) {
                var resumeBody = body || {};
                // The account the payment was made on (the server's record of it)
                if (resume.account != null && resumeBody.payment_provider_detail_id === undefined) resumeBody.payment_provider_detail_id = CP.detailId(resume.account);
                return resumeClient.provider(resume.provider, "confirm", resumeBody);
            }).then(function (data) {
                // Only a recorded sale ends the checkout here (never, e.g., one more provider step)
                if (!data || data.paid !== true) throw CP.ApiError(messages.not_processed || CP.defaultMessages.not_processed, 0, "not_paid", data);
                succeed({ gateway: resume.provider, accountId: resumeAccount, data: data }, resumeClient);
            }).catch(function (error) {
                cleanUrl();
                var unclear = error && error.isGatewayError && error.code === "outcome_unknown";
                // The confirm got lost, or this tab cannot tell (Adyen: it did not open the session) and the provider's
                // webhook records the sale: the form with the notice about it, the page asks about that payment
                var byWebhook = !!resumeDef.resume.webhook;
                if ((CP.noAnswer(error) && (byWebhook || error.code !== "not_paid")) || (unclear && byWebhook)) {
                    preloader(site, false);
                    keepPending({ rest: resume.rest, provider: resume.provider, reference: byWebhook ? resume.reference : undefined, email: "", at: Date.now(), hold: true });
                    say("");
                    return mountAll();
                }
                // The same on a gateway without that webhook: never a new payment first, the server is asked until it knows
                if (unclear) {
                    keepPending({ rest: resume.rest, provider: resume.provider, email: "", at: Date.now(), hold: true });
                    say(messages.verify || CP.defaultMessages.verify, "success");
                    var until = Date.now() + (config.verifyMaxMs || 150000);
                    var ask = function () {
                        return resumeClient.status().catch(function () { return null; }).then(function (data) {
                            if (data && data.paid === true) return succeed({ gateway: resume.provider, accountId: resumeAccount, data: data }, resumeClient);
                            if (Date.now() < until) return CP.wait(5000).then(ask);
                            verifyEnded(null);
                        });
                    };
                    return ask();
                }
                preloader(site, false);
                analytics.failed(resume.provider);
                // Not decided yet: the form with that message, and the page goes on by itself once it is recorded
                var undecided = CP.stillPending(error);
                if (undecided) keepPending({ rest: resume.rest, provider: resume.provider, email: "", at: Date.now() });
                // A decline the gateway reports itself (Adyen: refused after the bank's page): the customer may pay again,
                // on the next gateway when it is one that moves on and there is one (max_switches 0: never). Else on this
                // gateway's form, not an earlier one's; a hard decline goes to no other gateway after it either
                var declined = error && error.isGatewayError && error.stage === "payment" ? { gateway: resume.provider, stage: "payment", code: error.code } : null;
                var decision = declined ? CP.decide(declined) : "";
                var notice = declined ? CP.declineNotice(declined, decision) : "";
                var later = decision === "next_gateway" && policy.maxDeclineSwitches !== 0 ? chainPart(resume.provider, 1, Infinity) : [];
                if (later.length) notice = "next_gateway";
                else if (declined) later = chainPart(resume.provider, 0, decision === "stop" ? 0 : Infinity);
                if (later.length) config.chain = later;
                say(undecided ? "" : notice ? messages[notice] || CP.defaultMessages[notice] : error && error.message);
                mountAll();
            });
            return;
        }
        var unanswered = readSent();
        if (unanswered) {
            keepSent(null);
            keepPending(Object.assign({ hold: true }, unanswered));
        }
        if (resume && resume.status === "failed") {
            cleanUrl();
            say(labels.redirect_failed || "Payment failed");
        } else if (pending) {
            if (emailInput && !emailInput.value && pending.email) emailInput.value = pending.email; // saved on the customer once it is paid
            say("");
        }
        mountAll();
    }

    /* ---------------------------------------------------------------- cross sale */

    function mountCrossSale(root, config) {
        var site = config.site || {};
        var notice = root.querySelector(".cpc-notice");
        var buttons = root.querySelectorAll("button");
        var running = false;

        function setBusy(busy, status) {
            running = busy;
            root.setAttribute("data-status", status);
            Array.prototype.forEach.call(buttons, function (button) { button.disabled = busy; });
        }
        function say(text) {
            notice.hidden = !text;
            notice.textContent = text || "";
        }
        function go(url, detail) {
            var event = emit(root, "success", detail);
            if (!event.defaultPrevented && url) window.location.href = url;
        }

        function send(action) {
            if (running) return;
            setBusy(true, "processing");
            say(action === "accept" ? messages.processing : "");
            if (action === "accept") preloader(site, true);
            post(config.rest + "/cross-sale", { action: action }).then(function (data) {
                setBusy(true, "succeeded");
                go(data && data.redirect_url, { action: action, data: data });
            }).catch(function (error) {
                var status = error && error.status;
                var data = (error && error.data) || {};
                // Declined by the API: move on without the offer, like the old offer page did
                if (data.redirect_url) {
                    say(error.message);
                    go(data.redirect_url, { action: action, declined: true, data: data });
                    return;
                }
                // Unclear (network, timeout, another payment running): never resend; check the status first, then
                // reload the page when it was not paid or still cannot be told (the Core plugin sends a paid one on)
                if (!status || status === 409 || status >= 500) {
                    setBusy(true, "verify");
                    say(messages.verify);
                    var until = Date.now() + (config.verifyMaxMs || 150000);
                    var reload = function (paid) {
                        var event = emit(root, "verify-end", { action: action, paid: paid });
                        if (!event.defaultPrevented) window.location.reload();
                    };
                    var check = function () {
                        post(config.rest + "/status", {}).then(function (state) {
                            if (state && state.paid === true) return go(state.redirect_url, { action: action, data: state });
                            if (state && state.paid === false) return reload(false);
                            if (Date.now() >= until) return reload(null);
                            setTimeout(check, 5000);
                        }).catch(function () {
                            if (Date.now() >= until) return reload(null);
                            setTimeout(check, 5000);
                        });
                    };
                    setTimeout(check, 3000);
                    return;
                }
                preloader(site, false);
                setBusy(false, "failed");
                say(error && error.message);
            });
        }

        var accept = root.querySelector(".cpc-accept");
        var skip = root.querySelector(".cpc-skip");
        if (accept) accept.addEventListener("click", function () { send("accept"); });
        if (skip) skip.addEventListener("click", function () { send("skip"); });
        emit(root, "mounted", { flow: "cross-sale" });
    }

    /* ---------------------------------------------------------------------- init */

    function init() {
        Array.prototype.forEach.call(document.querySelectorAll("[data-cpc-checkout]"), function (root) {
            if (root.getAttribute("data-cpc-mounted")) return;
            root.setAttribute("data-cpc-mounted", "1");
            var config;
            try {
                config = JSON.parse(root.getAttribute("data-cpc-checkout"));
            } catch (error) {
                if (window.console) console.error("Cellon Payment Collection: invalid data-cpc-checkout", error);
                return;
            }
            if (config.flow === "cross-sale") mountCrossSale(root, config);
            else mountFirstSale(root, config);
        });
    }

    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
    else init();
    window.cellonPaymentCollectionMount = init; // checkouts inserted later (AJAX-loaded steps)
})();
