/* Cellon Payment Collection: Evervault gateway (Evervault UI Components: card form, Apple Pay, Google Pay).
 *
 * No payment logic here. The card is typed into Evervault's iframe, and Apple Pay / Google Pay are Evervault's own
 * buttons (not a processor's), so this file only ever holds Evervault ciphertext. On the page's Pay button, or when
 * the customer authorizes a wallet payment, it sends that once to this plugin (…/providers/evervault/pay). The server
 * makes ONE call to the API, which runs the whole payment on the processors of the Evervault account
 * (Evervault_Provider, Payment_Orchestrator::pay()). The answer is the outcome only:
 *   - paid: the checkout goes on to the next page;
 *   - an error whose data.stage says what failed: intent (nothing charged), payment (declined: data.code) or
 *     confirm (unknown: the checkout asks the server until it knows).
 * No timer limits the payment: the API may try several processors before it answers.
 *
 * 3D Secure (the card form's card and Google Pay's card branch; BACKEND-CONTRACTS.md E3), every Pay press:
 *   1. …/providers/evervault/3ds-session with the same card: "skipped" → step 3 without a session; "evervault" → keep
 *      its three_ds_session_id. Nothing is charged; a refusal is an intent failure.
 *   2. Only when its status is "action-required": the bank's window (evervault.ui.threeDSecure, a modal). Whatever it
 *      ends with (success, failure, error), step 3: the server decides.
 *   3. The payment with three_ds_session_id. PAYMENT_3DS_FAILED (402): the bank did not confirm, nothing charged
 *      ("Your bank did not confirm the payment"; the failover may try the next provider). A session the API cannot use
 *      (THREE_DS_NOT_FINISHED, THREE_DS_SESSION_EXPIRED / _MISMATCH / _NOT_FOUND): nothing charged, the form stays and
 *      the customer presses Pay again, which starts again from step 1 (decision "again", core.js).
 * One session per Pay press, never reused; the card is not read again in between, so the session's card is the one
 * charged. A wallet's token (Apple Pay; Google Pay with the card in Google Wallet) pays without this step: the wallet
 * authenticated it. Google Pay's card branch (the card itself, no CVC) takes it, after its sheet has closed.
 * Sandbox: 4242 4242 4242 4242 shows the bank's window; Evervault's 3DS page lists the other test cards.
 *
 * Keys: Team ID (gateway.teamId) and App ID (gateway.publicKey); wallets: the Evervault merchant (gateway.merchantId,
 * else options.wallets.merchantId).
 * Options (Evervault_Provider::browser_options): theme ("clean"), translations { number, expiry, cvc: { label,
 * placeholder, errors { invalid } } }, icons (true: the card brand's icon as the number is typed), threeDSecure (evervault.ui.threeDSecure options), wallets { containerId, merchantId, transaction
 * { amount (price × 100 in every currency: Evervault shows amount / 100, so ¥199 = 19900), currency, country }, locale, applePay {…}, googlePay {…} } (absent: no wallets).
 */
(function (window, document) {
    "use strict";

    var CP = window.CellonPC;
    var SLUG = "evervault";
    var EVERVAULT_JS = "https://js.evervault.com/v2";
    var STAGES = ["intent", "payment", "confirm"];

    function assign(target) {
        for (var i = 1; i < arguments.length; i++) {
            var source = arguments[i] || {};
            Object.keys(source).forEach(function (key) { target[key] = source[key]; });
        }
        return target;
    }

    /** The server's failure as the sequence reads it. Without a stage: a lost or unclear answer is checked first. */
    function payFailure(error) {
        var data = (error && error.data) || {};
        var status = error && error.status;
        var stage = STAGES.indexOf(data.stage) !== -1 ? data.stage
            : status === 402 ? "payment"
            : !status || status === 409 || status >= 500 ? "confirm"
            : "intent";
        return {
            gateway: SLUG,
            stage: stage,
            code: (error && error.code) || (status ? "http_" + status : "network_error"),
            declineCode: data.decline_code,
            message: (error && error.message) || "Payment failed",
            raw: error,
        };
    }

    /** { month, year } of an Evervault expiry, whichever way the component spells it. */
    function expiryOf(source) {
        var expiry = (source && source.expiry) || {};
        return {
            exp_month: Number(expiry.month != null ? expiry.month : source.expMonth),
            exp_year: Number(expiry.year != null ? expiry.year : source.expYear),
        };
    }

    /**
     * The payment's fields with the card's brand as card_brand ("jcb", "discover", "american-express"…): what Evervault
     * reads from the number, in lower case. A card of a local scheme only (mir, elo) has no brand but a local one. A
     * brand Evervault does not know leaves the key out: the payment never depends on it.
     */
    function withBrand(fields, card) {
        var brand = String((card && (card.brand || (card.localBrands || [])[0])) || "").toLowerCase();
        return /^[a-z][a-z0-9_-]{1,29}$/.test(brand) ? assign({}, fields, { card_brand: brand }) : fields;
    }

    /**
     * The payer's email the sheet collected (Google Pay emailRequired, Apple Pay requestPayerDetails), wherever the
     * component puts it: Google Pay's PaymentData has email, Apple Pay's contacts have emailAddress. "" = none.
     */
    function payerEmail(data) {
        var places = [
            data.email, data.emailAddress, data.payerEmail,
            data.billingContact && data.billingContact.emailAddress,
            data.shippingContact && data.shippingContact.emailAddress,
            data.billingAddress && data.billingAddress.email,
        ];
        for (var i = 0; i < places.length; i++) {
            var email = typeof places[i] === "string" ? places[i].trim() : "";
            if (email && CP.EMAIL_RE.test(email)) return email;
        }
        return "";
    }

    /**
     * Evervault's Apple Pay / Google Pay result (process's paymentMethod) → the payment's fields, per "Google Pay
     * through Evervault: funnel integration guide" v0.1 (BACKEND-CONTRACTS.md E2):
     *   - token branch (a network token and its cryptogram: Apple Pay; Google Pay with the card saved in Google
     *     Wallet): { wallet: { type, token_number, expiry_month, expiry_year, cryptogram, eci?, token_service_provider,
     *     card: { brand (lower case), last_four } } }; authenticated in the wallet, no 3DS.
     *   - card branch (Google Pay gave the card itself, no cryptogram: desktop browsers, phones without the card in
     *     Google Wallet): { card: { number, exp_month, exp_year }, wallet_type: "google_pay", card_brand? }; no CVC,
     *     3DS as the card form. Never the card inside wallet (the API refuses it: 422).
     * The payer's email from the sheet goes as customer_email, an initiate field the API takes (wallet has no email
     * key); an address typed on the page wins (startBody, core.js).
     * Resolves { branch: "token" | "card", fields } or null (nothing the API can charge).
     */
    function walletPayment(type, data) {
        if (!data) return null;
        var token = data.networkToken || data.token;
        var card = data.card || {};
        var fields;
        var branch;
        if (token && token.number && data.cryptogram) {
            var expiry = expiryOf(token);
            var wallet = {
                type: type,
                token_number: token.number,
                expiry_month: expiry.exp_month,
                expiry_year: expiry.exp_year,
                cryptogram: data.cryptogram,
            };
            if (data.eci != null && data.eci !== "") wallet.eci = String(data.eci);
            wallet.token_service_provider = token.tokenServiceProvider
                ? String(token.tokenServiceProvider)
                : (type === "apple_pay" ? "Apple" : "Google");
            var shown = {};
            if (card.brand) shown.brand = String(card.brand).toLowerCase();
            if (card.lastFour) shown.last_four = String(card.lastFour);
            if (shown.brand || shown.last_four) wallet.card = shown;
            branch = "token";
            fields = { wallet: wallet };
        } else if (type === "google_pay" && card.number) {
            branch = "card";
            fields = withBrand({ card: assign({ number: card.number }, expiryOf(card)), wallet_type: "google_pay" }, card);
        } else {
            return null;
        }
        var email = payerEmail(data);
        if (email) fields.customer_email = email;
        return { branch: branch, fields: fields };
    }

    function mount(ctx) {
        var gateway = ctx.gateway, host = ctx.host, api = ctx.api, events = ctx.events;
        var settings = ctx.options || {};

        if (!gateway.teamId || !gateway.publicKey) {
            return Promise.reject(CP.GatewayError("load", "missing_keys", "No Evervault Team ID / App ID for this account"));
        }

        return CP.loadScript(EVERVAULT_JS, { globalName: "Evervault" }).then(function (Evervault) {
            var evervault;
            try {
                evervault = new Evervault(gateway.teamId, gateway.publicKey);
            } catch (error) {
                throw CP.GatewayError("load", "sdk_init_failed", (error && error.message) || "Evervault could not start", error);
            }

            var live = true, busy = false, state = null, wallet = null, step = null;

            /* ------------------------------------------------------------ the payment */

            /** The one payment call. Resolves { paid: data } | { failure }. */
            function pay(fields) {
                return api.pay(fields).then(function (data) {
                    return { paid: data || {} };
                }, function (error) {
                    return { failure: payFailure(error) };
                });
            }

            /**
             * 3DS step 1: the session for this card (nothing charged). Resolves { sessionId (null = pay without one),
             * window } | { paid } (another tab paid meanwhile) | { failure }.
             */
            function startThreeDs(fields) {
                if (typeof api.threeDsSession !== "function") return Promise.resolve({ sessionId: null, window: false });
                return api.threeDsSession(fields).then(function (data) {
                    data = data || {};
                    if (data.paid) return { paid: data };
                    if (data.three_ds !== "evervault" || !data.three_ds_session_id) return { sessionId: null, window: false };
                    return { sessionId: String(data.three_ds_session_id), window: data.status === "action-required" };
                }, function (error) {
                    return { failure: payFailure(error) };
                });
            }

            /**
             * 3DS step 2: the bank's window for the session (Evervault's modal). Resolves with how it ended (success,
             * failure, error); the payment goes on either way and the server decides.
             */
            function threeDSecure(sessionId) {
                return new Promise(function (resolve) {
                    var ended = false;
                    function end(how) {
                        if (ended) return;
                        ended = true;
                        if (step) {
                            try { step.unmount(); } catch (e) { /* the component unmounts itself after success / failure */ }
                        }
                        step = null;
                        resolve(how);
                    }
                    try {
                        step = evervault.ui.threeDSecure(sessionId, settings.threeDSecure || {});
                        step.on("success", function () { end("success"); });
                        step.on("failure", function () { end("failure"); }); // wrong code, bank refused, window closed
                        step.on("error", function () { end("error"); });
                        step.mount(); // no selector: Evervault's modal
                    } catch (error) {
                        end("error");
                    }
                });
            }

            /**
             * The card form's payment, one Pay press: 3DS session → the bank's window when asked → the payment naming
             * the session (whatever the window ended with). Resolves like pay(), or { stopped } when the form was
             * removed meanwhile (nothing charged).
             */
            function payCard(fields) {
                return startThreeDs(fields).then(function (start) {
                    if (start.failure || start.paid) return start;
                    return (start.window ? threeDSecure(start.sessionId) : Promise.resolve()).then(function () {
                        if (!live) return { stopped: true };
                        return pay(start.sessionId ? assign({}, fields, { three_ds_session_id: start.sessionId }) : fields);
                    });
                });
            }

            /** The outcome on the page: paid → next page; else the failure goes to the checkout's failover. */
            function settle(outcome) {
                if (!live || outcome.stopped) return Promise.resolve();
                if (outcome.paid) {
                    events.succeeded({ gateway: SLUG, accountId: gateway.accountId, data: outcome.paid });
                    return Promise.resolve();
                }
                events.failed(outcome.failure);
                return Promise.resolve();
            }

            function release() {
                busy = false;
            }

            /**
             * The address in the page's email field at this Pay press (the field shows while the funnel has no real
             * email). ctx.checkout is the copy this mount got, before the customer typed (checkout.js hands the typed
             * address to the sequence only for the next mount), and core.js startBody sends its customerEmail as
             * customer_email with the 3DS session and the payment. So it is refreshed here, at every Pay: the card
             * form's, Google Pay's card branch and the wallet token alike (the typed address wins over a sheet's).
             */
            function takeTypedEmail() {
                var typed = ctx.page && typeof ctx.page.email === "function" ? String(ctx.page.email() || "").trim() : "";
                if (typed && CP.EMAIL_RE.test(typed) && ctx.checkout) ctx.checkout.customerEmail = typed;
            }

            /* --------------------------------------------------------------- card form */

            var themes = (evervault.ui && evervault.ui.themes) || {};
            var formOptions = { translations: settings.translations };
            if (typeof themes[settings.theme] === "function") formOptions.theme = themes[settings.theme]();
            // The detected card brand's icon in the number field (Evervault's icons: true, or { brand: icon URL })
            if (settings.icons != null) formOptions.icons = settings.icons;
            var form = evervault.ui.card(formOptions);
            var slot = document.createElement("div");
            slot.className = "cpc-evervault";
            slot.id = host.id + "-card";
            host.appendChild(slot);
            form.on("ready", function () { if (live) events.ready(); });
            form.on("change", function (payload) {
                state = payload && payload.detail ? payload.detail : payload;
            });
            form.mount("#" + slot.id);

            /** The card as the server takes it (ev: number and CVC), or null while the form is incomplete. */
            function encryptedCard() {
                var card = state && state.card;
                if (!card || !state.isComplete || !card.number || !card.cvc) return null;
                return assign({ number: card.number, cvc: card.cvc }, expiryOf(card));
            }

            function submit() {
                if (busy || !live) return Promise.resolve();
                var card = encryptedCard();
                if (!card) {
                    // Not a payment attempt: the form shows its fields' errors and the customer stays on it
                    if (typeof form.validate === "function") form.validate();
                    events.cancelled();
                    return Promise.resolve();
                }
                busy = true;
                events.processing();
                takeTypedEmail();
                // The Pay button stays disabled from the 3DS session until the payment's answer
                return payCard(withBrand({ card: card }, state.card)).then(settle).then(release, release);
            }

            /* ------------------------------------------------ Apple Pay / Google Pay */

            /**
             * Evervault's wallet buttons in the page's wallet container:
             * - Safari, and every browser on iPhone / iPad (they have Apple Pay themselves): Apple Pay.
             * - Other browsers (Chrome, Edge, Firefox…): Google Pay, and Apple Pay through Apple's own script, which
             *   Evervault loads. On a computer the customer scans a QR code and pays on their iPhone; on a phone (Android)
             *   Apple's script answers "unsupported" and only Google Pay shows. wallets.applePayOtherBrowsers false = Google
             *   Pay only there.
             * The container's data-wallets = how many buttons show (2: they get their own row, see checkout.css).
             * Without a merchant, a container, HTTPS or an available wallet the container stays empty.
             */
            function mountWallet() {
                var wallets = settings.wallets;
                var merchantId = gateway.merchantId || (wallets && wallets.merchantId);
                var container = wallets && wallets.containerId ? document.getElementById(wallets.containerId) : null;
                if (!container || !merchantId || !window.isSecureContext || !evervault.transactions || !evervault.ui) return null;

                // Apple's script also defines ApplePaySession in other browsers (marked isNotWebkit): that is not Safari's
                var nativeApple = !!window.ApplePaySession && !window.ApplePaySession.isNotWebkit;
                var types = nativeApple ? ["apple_pay"] : wallets.applePayOtherBrowsers === false ? ["google_pay"] : ["google_pay", "apple_pay"];
                var shown = [];

                function count() {
                    if (shown.length) container.setAttribute("data-wallets", String(shown.length));
                    else if (container.removeAttribute) container.removeAttribute("data-wallets");
                }

                var buttons = [];
                for (var i = 0; i < types.length; i++) {
                    var made = mountButton(types[i]);
                    if (made) buttons.push(made);
                }
                if (!buttons.length) return null;
                return {
                    destroy: function () {
                        for (var j = 0; j < buttons.length; j++) buttons[j]();
                    },
                };

                /** One wallet's button; returns its remove(), or null when it cannot be made. */
                function mountButton(type) {
                    var apple = type === "apple_pay";
                    var create = apple ? evervault.ui.applePay : evervault.ui.googlePay;
                    if (typeof create !== "function") return null;

                    var el = document.createElement("div");
                    el.className = "cellon-evervault__wallet cellon-evervault__wallet--" + (apple ? "apple" : "google");
                    el.id = host.id + "-wallet-" + (apple ? "apple" : "google");
                    var button = null, removed = false;

                    function remove() {
                        if (removed) return;
                        removed = true;
                        try { if (button) button.unmount(); } catch (e) { /* ignore */ }
                        if (el.parentNode) el.parentNode.removeChild(el);
                        var at = shown.indexOf(el);
                        if (at !== -1) {
                            shown.splice(at, 1);
                            count();
                        }
                    }

                    var options = assign({}, apple ? wallets.applePay : wallets.googlePay, {
                        locale: wallets.locale,
                        // The customer authorized the payment in the wallet's sheet
                        process: function (data, helpers) {
                            var fail = function (message) {
                                try { if (helpers && typeof helpers.fail === "function") helpers.fail({ message: message }); } catch (e) { /* ignore */ }
                            };
                            var payment = walletPayment(type, data);
                            if (!payment || busy || !live) {
                                fail("Your payment could not be processed.");
                                return Promise.resolve();
                            }
                            busy = true;
                            events.processing();
                            takeTypedEmail();
                            if (payment.branch === "card") {
                                // Google Pay's card branch: the bank's 3DS window cannot open while the sheet shows (the
                                // payment would hang), so the sheet closes now and the card is paid on the page like the
                                // card form's (3DS session → window when asked → payment); the outcome shows on the page
                                window.setTimeout(function () {
                                    payCard(payment.fields).then(settle).then(release, release);
                                }, 0);
                                return Promise.resolve();
                            }
                            // Token branch: authenticated in the wallet, no 3DS session; the sheet waits for the answer
                            return pay(payment.fields).then(function (outcome) {
                                if (outcome.failure) fail(outcome.failure.message);
                                // The sheet closes; the outcome goes on on the page (next page or the notice)
                                Promise.resolve().then(function () { return settle(outcome); }).then(release, release);
                            });
                        },
                    });

                    try {
                        var transaction = evervault.transactions.create(assign({}, wallets.transaction, { merchantId: merchantId }));
                        button = create.call(evervault.ui, transaction, options);
                    } catch (error) {
                        return null;
                    }
                    if (typeof button.on === "function") {
                        // This device, browser or account has no such wallet, or the button could not render
                        button.on("unavailable", remove);
                        button.on("error", function () { if (!busy) remove(); });
                    }

                    function attach() {
                        if (removed || !live) return;
                        container.appendChild(el);
                        shown.push(el);
                        count();
                        try {
                            // Apple Pay's mount is async (it loads Apple's script): a failure there leaves no empty button
                            var mounting = button.mount("#" + el.id);
                            if (mounting && typeof mounting.then === "function") mounting.then(null, remove);
                        } catch (e) {
                            remove();
                        }
                    }
                    if (apple && typeof button.availability === "function") {
                        Promise.resolve(button.availability()).then(function (availability) {
                            if (availability === "unsupported") remove();
                            else attach();
                        }, remove);
                    } else {
                        attach();
                    }
                    return remove;
                }
            }

            wallet = mountWallet();

            return {
                submit: submit,
                destroy: function () {
                    live = false;
                    if (wallet) wallet.destroy();
                    if (step) {
                        try { step.unmount(); } catch (e) { /* ignore */ }
                        step = null;
                    }
                    try { if (typeof form.unmount === "function") form.unmount(); } catch (e) { /* ignore */ }
                    while (host.firstChild) host.removeChild(host.firstChild);
                },
            };
        });
    }

    CP.registerGateway({
        slug: SLUG,
        mount: mount,
        // Evervault's card form has no button of its own: the page's Pay button submits it
        ownButton: false,
        email: "page",
        // Every Pay is a new payment with the address typed by then
        emailAtIntent: false,
        // The card stays in the form after a decline; the next Pay sends it again
        remountOnRetry: false,
        processingNotice: true,
    });
})(window, document);
