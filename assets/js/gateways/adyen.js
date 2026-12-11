/* Cellon Payment Collection: Adyen gateway (Adyen Web v6 Card Component, Advanced flow).
 *
 * No payment logic here. The card is typed into Adyen's iframes (number, expiry, CVC; no name, no address), so this
 * file only ever holds Adyen's encrypted values. The page's Pay button submits the form; Adyen Web hands over the
 * payment data (onSubmit) and this file sends it once to this plugin (…/providers/adyen/pay). The server makes ONE
 * call to the API, which calls Adyen's /payments (Adyen_Provider, Payment_Orchestrator::pay()). The answer is:
 *   - paid: the checkout goes on to the next page;
 *   - an Adyen action (3D Secure 2): Adyen Web runs it, then its result goes to …/providers/adyen/confirm (the API's
 *     /payments/details), which answers the same way (paid, declined, unknown, or one more action);
 *   - an error whose data.stage says what failed: intent (nothing charged), payment (declined: data.code) or confirm
 *     (unknown: the checkout asks the server until it knows).
 *
 * 3D Secure 2 (native: in this page, never a new tab):
 *   - fingerprint (IdentifyShopper): a hidden frame next to the form; the customer sees nothing;
 *   - challenge (ChallengeShopper): the bank's window in a modal over the page, like Evervault's 3DS. Closing it ends
 *     this payment without a charge (Adyen authorises only on /payments/details), the form stays for another try;
 *   - redirect (RedirectShopper, Adyen's fallback): the bank's page, then back to this page with ?cpc_adyen=<reference>&
 *     redirectResult=…; checkout.js confirms it on the checkout that made it (resume below).
 * The card form is never replaced by these steps, so after a decline the customer corrects it or tries another card.
 *
 * Keys: the account's client key (gateway.publicKey, test_… or live_…; public) and environment (gateway.environment,
 * else options.environment, else from the key's prefix: test, or live = Europe; a live account elsewhere needs its
 * region, e.g. live-us). The SDK is pinned (options.sdk.version) with SRI hashes (options.sdk.integrity).
 * Options (Adyen_Provider::browser_options): sdk, environment, locale, countryCode, translations, card (Adyen Card
 * Component configuration: hasHolderName false, styles, placeholders, brands, challengeWindowSize).
 */
(function (window, document) {
    "use strict";

    var CP = window.CellonPC;
    var SLUG = "adyen";
    var STAGES = ["intent", "payment", "confirm"];
    var CDN = {
        test: "https://checkoutshopper-test.cdn.adyen.com/checkoutshopper/sdk/",
        live: "https://checkoutshopper-live.cdn.adyen.com/checkoutshopper/sdk/",
    };
    var RETURN_PARAMS = ["cpc_adyen", "redirectResult"];

    /**
     * Adyen refusalReasonCode → the decline kinds core.js decides on, for an API that sends Adyen's code (data.decline_code
     * "adyen_<code>") without its own kind. Hard declines stop; card data, funds and 3DS stay on the form; any other
     * refusal (2 Refused, 4 Acquirer Error, 9 Issuer Unavailable, 27 Do Not Honor …) may move to the next provider.
     */
    var REFUSALS = {
        "5": "payment_blocked",          // Blocked Card
        "14": "payment_hard_declined",   // Acquirer Fraud
        "20": "payment_hard_declined",   // FRAUD
        "22": "payment_hard_declined",   // FRAUD-CANCELLED
        "25": "payment_hard_declined",   // Restricted Card
        "26": "payment_hard_declined",   // Revocation Of Auth
        "31": "payment_hard_declined",   // Issuer Suspected Fraud
        "46": "payment_blocked",         // blocked by Adyen to prevent excessive retry fees
        "6": "expired_card",             // Expired Card
        "8": "invalid_number",           // Invalid Card Number
        "24": "incorrect_cvc",           // CVC Declined
        "12": "payment_declined_funds",  // Not enough balance
        "28": "payment_declined_funds",  // Withdrawal amount exceeded
        "29": "payment_declined_funds",  // Withdrawal count exceeded
        "11": "payment_3ds_failed",      // 3D Not Authenticated
        "38": "payment_3ds_failed",      // Authentication required
        "42": "payment_3ds_failed",      // 3DS Authentication Error
    };

    function assign(target) {
        for (var i = 1; i < arguments.length; i++) {
            var source = arguments[i] || {};
            Object.keys(source).forEach(function (key) { target[key] = source[key]; });
        }
        return target;
    }

    /** The decline kind of a 402: the API's own kind, refined (or supplied) by Adyen's refusal code. */
    function declineCode(data, code) {
        var kind = String(code || "").toLowerCase();
        var reason = String(data.decline_code || data.refusal_reason_code || "").replace(/^adyen_/i, "");
        if (REFUSALS[reason] && (!kind || kind === "payment_declined" || /^http_/.test(kind))) return REFUSALS[reason];
        return kind || "payment_declined";
    }

    /** The server's failure as the sequence reads it. Without a stage: a lost or unclear answer is checked first. */
    function payFailure(error) {
        var data = (error && error.data) || {};
        var status = error && error.status;
        var stage = STAGES.indexOf(data.stage) !== -1 ? data.stage
            : status === 402 ? "payment"
            : !status || status === 409 || status >= 500 ? "confirm"
            : "intent";
        var code = (error && error.code) || (status ? "http_" + status : "network_error");
        return {
            gateway: SLUG,
            stage: stage,
            code: stage === "payment" ? declineCode(data, code) : code,
            message: (error && error.message) || "Payment failed",
            raw: error,
        };
    }

    /** This page's address without an earlier return's parameters: where the bank sends the customer back. */
    function returnUrl() {
        try {
            var url = new URL(window.location.href);
            RETURN_PARAMS.forEach(function (key) { url.searchParams.delete(key); });
            url.hash = "";
            return url.toString();
        } catch (e) {
            return window.location.href.split("#")[0];
        }
    }

    function mount(ctx) {
        var gateway = ctx.gateway, host = ctx.host, api = ctx.api, events = ctx.events;
        var settings = ctx.options || {};
        var sdk = settings.sdk || {};
        var clientKey = gateway.publicKey;

        if (!clientKey || !/^(test|live)_[A-Za-z0-9]+$/.test(clientKey)) {
            return Promise.reject(CP.GatewayError("load", "missing_client_key", "No Adyen client key for this account"));
        }
        if (!sdk.version) {
            return Promise.reject(CP.GatewayError("load", "missing_sdk_version", "No Adyen Web version configured"));
        }
        var environment = gateway.environment || settings.environment || (clientKey.indexOf("test_") === 0 ? "test" : "live");
        var base = (environment === "test" ? CDN.test : CDN.live) + sdk.version + "/";
        var integrity = sdk.integrity || {};

        return Promise.all([
            CP.loadScript(base + "adyen.js", { globalName: "AdyenWeb", integrity: integrity.js, timeoutMs: 20000 }),
            CP.loadStyle(base + "adyen.css", { integrity: integrity.css }),
        ]).then(function (loaded) {
            var AdyenWeb = loaded[0];
            if (!AdyenWeb || typeof AdyenWeb.AdyenCheckout !== "function" || typeof AdyenWeb.Card !== "function") {
                throw CP.GatewayError("load", "sdk_missing_parts", "Adyen Web loaded without AdyenCheckout / Card");
            }

            var live = true, busy = false;
            var payment = null;  // the current Pay press: { settled, reference, action, element, confirming }
            var adyen = null, card = null, overlay = null;

            // The card form, and a hidden holder for the steps the customer does not see (3DS fingerprint, redirect)
            var slot = document.createElement("div");
            slot.className = "cpc-adyen";
            slot.id = host.id + "-card";
            host.appendChild(slot);
            var hidden = document.createElement("div");
            hidden.className = "cpc-adyen__action";
            hidden.setAttribute("aria-hidden", "true");
            host.appendChild(hidden);

            /* ------------------------------------------------------------ the outcome */

            /** The outcome of this Pay press, once: paid → next page; else the form is ready again and the failover decides. */
            function finish(current, outcome) {
                if (!current || current.settled) return;
                current.settled = true;
                closeAction(current);
                busy = false;
                if (!live) return;
                if (outcome.paid) {
                    events.succeeded({ gateway: SLUG, accountId: gateway.accountId, data: outcome.paid });
                    return;
                }
                try { if (card) card.setStatus("ready"); } catch (e) { /* ignore */ }
                if (outcome.cancelled) events.cancelled();
                else events.failed(outcome.failure);
            }

            /**
             * The server's answer to the payment or to its 3DS step's result, handed to Adyen Web (actions) and the page.
             * Adyen Web gets resolve({ resultCode, action }) only to run an action; a paid answer resolves "Authorised";
             * every failure is the page's (reject: Adyen Web shows nothing of its own).
             */
            function answer(current, actions, request) {
                return request.then(function (data) {
                    data = data || {};
                    if (!live || current.settled) return;
                    if (data.paid) {
                        try { actions.resolve({ resultCode: "Authorised" }); } catch (e) { /* ignore */ }
                        finish(current, { paid: data });
                        return;
                    }
                    if (data.adyen_action && data.adyen_action.type) {
                        if (data.reference) current.reference = String(data.reference);
                        current.action = data.adyen_action;
                        if (actions !== noActions) {
                            actions.resolve({ resultCode: data.result_code || "IdentifyShopper", action: data.adyen_action }); // → onAction
                        } else {
                            // Adyen Web gave this callback no actions (adyen-web issue #3004): make the step's element here
                            try {
                                showAction(adyen.createFromAction(data.adyen_action, { challengeWindowSize: (settings.card || {}).challengeWindowSize }));
                            } catch (error) {
                                finish(current, { failure: { gateway: SLUG, stage: "payment", code: "payment_3ds_failed", message: (error && error.message) || "3D Secure could not start" } });
                            }
                        }
                        return;
                    }
                    // A success without a sale or a step: the API may have charged; the server checks first
                    try { actions.reject(); } catch (e) { /* ignore */ }
                    finish(current, { failure: { gateway: SLUG, stage: "confirm", code: "outcome_unknown", message: "No payment outcome" } });
                }, function (error) {
                    if (!live || current.settled) return;
                    try { actions.reject(); } catch (e) { /* ignore */ }
                    finish(current, { failure: payFailure(error) });
                });
            }

            /* ------------------------------------------------------------ 3D Secure */

            function closeAction(current) {
                if (current && current.element) {
                    try { current.element.unmount(); } catch (e) { /* ignore */ }
                    current.element = null;
                }
                while (hidden.firstChild) hidden.removeChild(hidden.firstChild);
                if (overlay) {
                    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
                    overlay = null;
                    document.documentElement.classList.remove("cpc-adyen-3ds-open");
                }
            }

            /** The bank's window: a modal over the page with a close button (closing = no payment, the form stays). */
            function openOverlay(current) {
                closeAction(current);
                overlay = document.createElement("div");
                overlay.className = "cpc-adyen-3ds";
                overlay.setAttribute("role", "dialog");
                overlay.setAttribute("aria-modal", "true");
                var box = document.createElement("div");
                box.className = "cpc-adyen-3ds__box";
                var close = document.createElement("button");
                close.type = "button";
                close.className = "cpc-adyen-3ds__close";
                close.setAttribute("aria-label", "Close");
                close.innerHTML = "&times;";
                close.addEventListener("click", function () {
                    // Not while its result is on its way: that payment's answer decides
                    if (!current.confirming) finish(current, { cancelled: true });
                });
                var frame = document.createElement("div");
                frame.className = "cpc-adyen-3ds__frame";
                box.appendChild(close);
                box.appendChild(frame);
                overlay.appendChild(box);
                document.body.appendChild(overlay);
                document.documentElement.classList.add("cpc-adyen-3ds-open");
                return frame;
            }

            /** Adyen Web made the element of the action the API sent (onAction): show it where it belongs. */
            function showAction(element) {
                var current = payment;
                if (!current || current.settled || !live || !element) return;
                var action = current.action || {};
                // threeDS2 subtypes: "fingerprint" (no UI) and "challenge" (the bank's window); a redirect leaves the page
                var challenge = action.type === "threeDS2" && action.subtype !== "fingerprint";
                var target = challenge ? openOverlay(current) : hidden;
                if (!challenge) closeAction(current);
                current.element = element;
                try {
                    element.mount(target);
                } catch (error) {
                    finish(current, { failure: { gateway: SLUG, stage: "payment", code: "payment_3ds_failed", message: (error && error.message) || "3D Secure could not start" } });
                }
            }

            /* ------------------------------------------------------------ Adyen Web */

            function takeTypedEmail() {
                // As evervault.js: the address in the page's email field at this Pay press goes as customer_email
                var typed = ctx.page && typeof ctx.page.email === "function" ? String(ctx.page.email() || "").trim() : "";
                if (typed && CP.EMAIL_RE.test(typed) && ctx.checkout) ctx.checkout.customerEmail = typed;
            }

            var noActions = { resolve: function () {}, reject: function () {} };

            var coreOptions = {
                clientKey: clientKey,
                environment: environment,
                locale: settings.locale || "en-US",
                countryCode: settings.countryCode || "US",
                showPayButton: false,
                analytics: { enabled: false },
                // Payment: the encrypted card, the browser's data for 3DS, Adyen's risk data and where to come back
                onSubmit: function (state, component, actions) {
                    actions = actions || noActions;
                    var current = payment;
                    if (!current || current.settled || !live) return actions.reject();
                    var data = (state && state.data) || {};
                    var fields = {
                        payment_method: data.paymentMethod,
                        browser_info: data.browserInfo || (card && card.browserInfo),
                        return_url: returnUrl(),
                    };
                    if (data.riskData) fields.risk_data = data.riskData;
                    answer(current, actions, api.pay(fields));
                },
                // The 3DS step's result (fingerprint, challenge): to the API's /payments/details
                onAdditionalDetails: function (state, component, actions) {
                    actions = actions || noActions;
                    var current = payment;
                    if (!current || current.settled || !live || !current.reference) return actions.reject();
                    var data = (state && state.data) || {};
                    var fields = { reference: current.reference, details: data.details || {} };
                    if (data.paymentData) fields.payment_data = data.paymentData;
                    current.confirming = true;
                    answer(current, actions, api.confirm(fields, gateway.accountId)).then(function () { current.confirming = false; });
                },
                onAction: showAction,
                onError: function (error) {
                    // A 3DS step that cannot run: nothing was authorised (Adyen authorises on /payments/details only)
                    var current = payment;
                    if (current && !current.settled && current.action && !current.confirming) {
                        finish(current, { failure: { gateway: SLUG, stage: "payment", code: "payment_3ds_failed", message: (error && error.message) || "3D Secure failed" } });
                    }
                },
            };
            if (settings.translations) coreOptions.translations = settings.translations;

            return Promise.resolve().then(function () {
                return AdyenWeb.AdyenCheckout(coreOptions);
            }).catch(function (error) {
                throw CP.GatewayError("load", "sdk_init_failed", (error && error.message) || "Adyen Web could not start", error);
            }).then(function (checkout) {
                if (!live) return { destroy: function () {} };
                adyen = checkout;
                var ready = false;
                var cardOptions = assign({}, settings.card, {
                    hasHolderName: false,
                    holderNameRequired: false,
                    showPayButton: false,
                    // The secured fields are ready (client key and origin accepted): the form can take a card
                    onConfigSuccess: function () {
                        if (!ready && live) {
                            ready = true;
                            events.ready();
                        }
                    },
                });
                try {
                    card = new AdyenWeb.Card(checkout, cardOptions).mount(slot);
                } catch (error) {
                    throw CP.GatewayError("load", "card_mount_failed", (error && error.message) || "Adyen card form could not start", error);
                }

                function submit() {
                    if (busy || !live || !card) return Promise.resolve();
                    if (!card.isValid) {
                        // Not a payment attempt: the form marks its fields and the customer stays on it
                        try { card.showValidation(); } catch (e) { /* ignore */ }
                        events.cancelled();
                        return Promise.resolve();
                    }
                    busy = true;
                    events.processing();
                    takeTypedEmail();
                    payment = { settled: false, reference: null, action: null, element: null, confirming: false };
                    try {
                        card.submit(); // → onSubmit
                    } catch (error) {
                        finish(payment, { failure: { gateway: SLUG, stage: "intent", code: "submit_failed", message: (error && error.message) || "Adyen could not submit" } });
                    }
                    return Promise.resolve();
                }

                return {
                    submit: submit,
                    destroy: function () {
                        live = false;
                        closeAction(payment);
                        try { if (card) card.unmount(); } catch (e) { /* ignore */ }
                        card = null;
                        while (host.firstChild) host.removeChild(host.firstChild);
                    },
                };
            });
        });
    }

    CP.registerGateway({
        slug: SLUG,
        mount: mount,
        // Adyen's card form has no button of its own here: the page's Pay button submits it
        ownButton: false,
        email: "page",
        // Every Pay is a new payment with the address typed by then
        emailAtIntent: false,
        // The form is never replaced (3DS runs beside it): after a decline the customer corrects it or uses another card
        remountOnRetry: false,
        processingNotice: true,
        analytics: { referenceKey: "psp_reference" },
        // Back from the bank's page: ?cpc_adyen=<reference>&redirectResult=…
        resume: {
            params: RETURN_PARAMS,
            body: function (reference) {
                var result = "";
                try { result = new URL(window.location.href).searchParams.get("redirectResult") || ""; } catch (e) { /* ignore */ }
                return { reference: reference, details: { redirectResult: result } };
            },
        },
    });
})(window, document);
