/* Cellon Payment Collection: Adyen gateway (Adyen Web v6 components, Adyen's Sessions flow).
 *
 * As the Nexus guide "Adyen checkout: funnel integration guide" (v0.1) describes it. When the form loads, Nexus opens an
 * Adyen session (…/providers/adyen/intent → the shared initiate). Adyen Web takes the payment in the page with it: the
 * card form in this box (number, expiry, CVC; no name, no address; the bank's 3-D Secure page as a popup over the page) and
 * the Apple Pay / Google Pay buttons in the page's wallet container, next to PayPal, where Stripe's wallets show (no
 * container: above the card form). The page never holds an Adyen API key and never claims a result: when Adyen Web
 * reports the payment completed, its sessionResult goes to …/providers/adyen/confirm and Nexus reads the result from
 * Adyen itself. If the browser closes first, Adyen's webhook records the sale.
 *
 * Pay: the page's Pay button submits the card (the card form has no pay button); a wallet button pays on its own.
 * Refused: Adyen tells the page only that, never why. Its sessionResult goes to the confirm as a question (refused: true)
 * and the API answers with the reason (data.code, contract A5; core.js decides). Wrong card data, not enough money, a
 * failed 3-D Secure and a plain decline show this form again (a new session) with what to do, a hard decline too and never
 * another provider. No reason (PAYMENT_NOT_SUCCESSFUL, or no answer within seconds) moves on to the next provider, as
 * Error does; on the last provider a fresh form stays. Cancelled (the bank's 3-D Secure page was left) always shows this
 * form again.
 *
 * No answer (the connection dropped after Pay) is not a refusal: Adyen may have taken the money. Adyen Web then calls
 * onError and right after it onPaymentFailed, with the same error and no resultCode; only the first counts. The page
 * keeps that payment (page.paymentSent, checkout.js) and the next try uses the same session: Adyen takes one payment per
 * session. If it took the first one, it refuses the second (422, errorCode 14_0422) and the page waits for the webhook;
 * if not (it never arrived, or was refused), the second one pays. Another provider's form waits for the webhook first.
 *
 * Email (dummy-email checkouts): for the card, the page's email field (checked before the card pays); for a wallet,
 * the address of its sheet. It goes to Adyen as shopperEmail when the customer pays (Visa and JCB want it for 3-D
 * Secure) and to the confirm as customer_email (Nexus saves it on the quiz result; the cross sale sends it to Adyen).
 * An address typed before the form loaded is on the session already (customer_email at the initiate).
 *
 * Back from a redirect (?sessionId=…&redirectResult=…): resume.body() finishes the session in Adyen Web with what this
 * tab saved when it opened it, and returns the confirm's fields. Without them (another tab or browser) the page cannot
 * tell: it waits for the webhook (outcome_unknown), never takes a new payment first.
 *
 * Options (Adyen_Provider::browser_options): sdk { version, integrity, url }, locale, translations, methods, card,
 * applePayRecurring, shopperEmail, reopenOnEmail, wallets { containerId }.
 */
(function (window, document) {
    "use strict";

    var CP = window.CellonPC;
    var SLUG = "adyen";
    var ENVIRONMENT = /^(test|live(-[a-z]{2,4})?)$/;
    var CLIENT_KEY = /^(test|live)_[A-Za-z0-9]{8,}$/;
    var WALLETS = ["applepay", "googlepay"];
    var SAVED = "cpc_adyen:";        // sessionStorage: what a redirect back needs, per session id
    var RESUME_WAIT_MS = 30000;      // Adyen Web's answer to a redirect's result

    function assign(target) {
        for (var i = 1; i < arguments.length; i++) {
            var source = arguments[i] || {};
            Object.keys(source).forEach(function (key) { target[key] = source[key]; });
        }
        return target;
    }

    function save(id, value) {
        try { window.sessionStorage.setItem(SAVED + id, JSON.stringify(value)); } catch (e) { /* private mode */ }
    }
    function saved(id) {
        try { return JSON.parse(window.sessionStorage.getItem(SAVED + id) || "null"); } catch (e) { return null; }
    }
    function forget(id) {
        try { window.sessionStorage.removeItem(SAVED + id); } catch (e) { /* ignore */ }
    }

    function loadFrom(base, sdk) {
        var integrity = sdk.integrity || {};
        return Promise.all([
            CP.loadScript(base + "adyen.js", { globalName: "AdyenWeb", integrity: integrity.js, timeoutMs: 20000 }),
            CP.loadStyle(base + "adyen.css", { integrity: integrity.css }),
        ]);
    }

    /**
     * Adyen Web (pinned version, SRI): the site's own copy (sdk.url). Adyen's CDN has the same files, but needs seconds
     * for them far from Europe, so it is only asked when the copy cannot be loaded.
     */
    function loadSdk(sdk, environment) {
        if (!sdk || !sdk.version) return Promise.reject(CP.GatewayError("load", "missing_sdk_version", "No Adyen Web version configured"));
        var cdn = "https://checkoutshopper-" + environment + ".cdn.adyen.com/checkoutshopper/sdk/" + sdk.version + "/";
        return (sdk.url ? loadFrom(sdk.url, sdk).catch(function () { return loadFrom(cdn, sdk); }) : loadFrom(cdn, sdk)).then(function (loaded) {
            var web = loaded[0];
            if (!web || typeof web.AdyenCheckout !== "function" || typeof web.Card !== "function") {
                throw CP.GatewayError("load", "sdk_missing_parts", "Adyen Web loaded without AdyenCheckout / Card");
            }
            return web;
        });
    }

    /** The checkout page without query and fragment: where Adyen sends the customer back (Nexus guide). */
    function returnUrl() {
        return window.location.origin + window.location.pathname;
    }

    /** The API's reasons for a refusal (data.code). Any other answer says no more than Adyen did. */
    var REASONS = ["payment_card_data_invalid", "payment_declined_funds", "payment_3ds_failed", "payment_declined", "payment_hard_declined", "payment_blocked"];

    /**
     * A failed result without a reason: the kind core.js decides on. A refusal right after the bank's own page (its 3-D
     * Secure challenge, or a redirect to it) moves on like any other, as it may be a wrong password or a do-not-honor;
     * where this form stays, it says the bank did not confirm.
     */
    function failedCode(resultCode, afterBank) {
        if (resultCode === "Cancelled") return "payment_3ds_failed"; // the bank's step was left: try again on this form
        if (resultCode === "Error") return "adyen_error";
        return afterBank ? "refused_after_bank" : "refused";
    }

    /** A failed result → { code, declineCode, message } for core.js, with the API's reason for a refusal; { paid } when it was paid after all. */
    function failedResult(api, accountId, sessionId, result, afterBank) {
        var resultCode = (result && result.resultCode) || "Refused";
        var failure = { code: failedCode(resultCode, afterBank), message: "Adyen: " + resultCode + (afterBank ? " after the bank's 3-D Secure page" : "") };
        if (resultCode !== "Refused" || !result || !result.sessionResult) return Promise.resolve(failure);
        return CP.refusalReason(api, { session_id: sessionId, session_result: result.sessionResult }, accountId).then(function (answer) {
            if (answer.paid) return { paid: answer.paid };
            var reason = String(answer.code || "").toLowerCase();
            if (REASONS.indexOf(reason) !== -1) failure.code = reason;
            failure.declineCode = answer.declineCode; // Adyen's refusalReasonCode ("24": wrong CVC): told, not decided on
            failure.message += " (" + (answer.code || "no answer") + (answer.declineCode ? ", " + answer.declineCode : "") + ")";
            return failure;
        });
    }

    /**
     * Adyen's API answered that it did not process the payment: a client error (422: a card it does not take), or a
     * server error it explains as the request's or the account's (HTTP 500, errorType "configuration", errorCode 907: a
     * card not supported for this country). Adyen Web keeps Adyen's answer in error.cause; without one (connection
     * lost, timeout) or with an internal error, nobody here knows.
     */
    function rejectedByApi(error) {
        var answer = (error && error.cause) || {};
        var status = Number(answer.status);
        if (status >= 500) return ["validation", "configuration", "security"].indexOf(answer.errorType) !== -1;
        return status >= 400 && status !== 408 && status !== 409 && status !== 429;
    }

    /** On a session used again: Adyen took its payment already ("The provided session identifier or data is invalid"). */
    function sessionSpent(error) {
        var answer = (error && error.cause) || {};
        return answer.errorCode === "14_0422" || /session identifier/i.test(String((error && error.message) || ""));
    }

    var BANK_PAGE = ".adyen-checkout__threeds2__challenge";
    var CARD_BANK = "cpc-adyen--bank";
    var WALLET_BANK = "cellon-adyen__wallet--bank";

    /**
     * Where Adyen drew the bank's 3-D Secure page, as a popup over the page (open) or back in place: the card form's
     * box (the page replaces the form) or a wallet's slot (in place of the button). The box goes into the browser's
     * top layer (popover), so no dialog, fixed header or clipping box of the page covers it, and the bank's iframe is
     * never moved (moving it would reload it). Without popover support the class alone makes it a fixed layer
     * (checkout.css).
     */
    function bankPopup(box, popupClass, open) {
        if (box.classList.contains(popupClass) === open) return;
        box.classList.toggle(popupClass, open);
        if (typeof box.showPopover !== "function") return;
        try {
            if (open) {
                box.setAttribute("popover", "manual");
                box.showPopover();
            } else {
                if (box.matches(":popover-open")) box.hidePopover();
                box.removeAttribute("popover");
            }
        } catch (e) { /* the class alone */ }
    }

    function validEmail(value) {
        var email = String(value || "").trim();
        return CP.EMAIL_RE.test(email) ? email : "";
    }

    /** "2026-12-18" → that day, 00:00 local time (Apple Pay's recurring dates). */
    function day(value) {
        var match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
        return match ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : null;
    }

    /** Apple Pay's recurring sheet: Nexus's amounts and dates, the site's texts (null without both). */
    function appleRecurring(plan, texts) {
        var start = plan && plan.regular && day(plan.regular.start_date);
        if (!start || !texts || !texts.managementURL) return null;
        var request = {
            paymentDescription: texts.paymentDescription || texts.regularLabel || "",
            managementURL: texts.managementURL,
            regularBilling: {
                label: texts.regularLabel || "",
                amount: String(plan.regular.amount),
                paymentTiming: "recurring",
                recurringPaymentStartDate: start,
                recurringPaymentIntervalUnit: plan.regular.interval_unit,
                recurringPaymentIntervalCount: Number(plan.regular.interval_count),
            },
        };
        if (texts.billingAgreement) request.billingAgreement = texts.billingAgreement;
        var trialStart = plan.trial && day(plan.trial.start_date);
        if (trialStart) {
            request.trialBilling = {
                label: texts.trialLabel || "",
                amount: String(plan.trial.amount),
                paymentTiming: "recurring",
                recurringPaymentStartDate: trialStart,
                recurringPaymentEndDate: start,
            };
        }
        return request;
    }

    function mount(ctx) {
        var page = ctx.page || {};
        var again = page.unansweredSession ? page.unansweredSession(SLUG) : null;
        if (!again) return open(ctx, null);
        return open(ctx, again).catch(function () {
            ctx.events.progress(); // ends here when the chain left Adyen meanwhile: that session may still be good
            // That session is over (Adyen keeps it for an hour): a new one, and the page waits for the first payment
            page.sessionEnded(SLUG);
            return open(ctx, null);
        });
    }

    /** again: { intent, rest } of a payment that got no answer: its session once more, on the checkout that opened it. */
    function open(ctx, again) {
        var gateway = ctx.gateway, host = ctx.host, events = ctx.events, page = ctx.page || {};
        var api = again ? CP.restClient(again.rest).forGateway(gateway, ctx.checkout) : ctx.api;
        var settings = ctx.options || {};
        var allowed = Array.isArray(settings.methods) && settings.methods.length ? settings.methods : ["scheme"].concat(WALLETS);

        var fields = { return_url: returnUrl() };
        if (settings.locale) fields.shopper_locale = settings.locale;

        // Beside the session request, not after it; a failure counts when loadSdk() asks for it below
        if (settings.sdk && settings.sdk.url) loadFrom(settings.sdk.url, settings.sdk).catch(function () { /* see loadSdk() */ });

        return (again ? Promise.resolve(again.intent) : api.intent(fields)).catch(function (error) { throw CP.atStage("intent", error); }).then(function (intent) {
            var session = intent && intent.session;
            var clientKey = (intent && intent.clientKey) || gateway.publicKey || "";
            var environment = String((intent && intent.environment) || "").toLowerCase();
            if (!session || !session.id || !session.sessionData) throw CP.GatewayError("intent", "missing_session", "The API opened no Adyen session");
            if (!CLIENT_KEY.test(clientKey)) throw CP.GatewayError("intent", "missing_client_key", "No Adyen client key for this account");
            if (!ENVIRONMENT.test(environment)) throw CP.GatewayError("intent", "missing_environment", "No Adyen environment for this account");
            var accountId = CP.cleanValue(intent.payment_provider_detail_id) || gateway.accountId;
            var locale = settings.locale || intent.shopperLocale || undefined;

            // What a redirect back needs (this tab only)
            var keep = {
                clientKey: clientKey,
                environment: environment,
                countryCode: intent.countryCode || null,
                locale: locale || null,
                email: validEmail(ctx.checkout && ctx.checkout.customerEmail),
            };
            save(session.id, keep);

            return loadSdk(settings.sdk, environment).then(function (web) {
                events.progress();
                var live = true, ready = false, paying = false, asking = false, bankShown = false, errorSeen = false;
                var walletEmail = "", payEmail = "";
                var card = null, wallets = [];

                // The payment goes to Adyen from this page: from sent() on Adyen may take the money (taken: it did).
                // answered(): it did not (refused, left, or still waiting for the bank), or the server has the result.
                // open: Adyen accepted a payment on this session, so an earlier one on it took nothing
                function sent(taken) { if (page.paymentSent) page.paymentSent(SLUG, session.id, payEmail, taken ? null : intent); }
                function answered(open) { if (page.paymentAnswered) page.paymentAnswered(open ? session.id : ""); }
                var giveUp = null; // a session used again that does not open: the new one takes over

                /** Adyen drew the bank's 3-D Secure page for this payment (in the card form or a wallet's slot). */
                function onActionHandled(data) {
                    if (!data || data.componentType !== "3DS2Challenge") return;
                    bankShown = true;
                    answered(true); // nothing is taken before the customer passed it: a reload may start over
                }

                // The bank's page (card form or wallet): a popup while the payment runs; shut once it ended (paid,
                // refused, left), until the next payment
                var bankDone = false, bankBoxes = [];
                function syncBank(target) {
                    bankPopup(target.box, target.popupClass, !bankDone && !!target.box.querySelector(BANK_PAGE));
                }
                function watchBank(box, popupClass) {
                    var target = { box: box, popupClass: popupClass, watch: null };
                    bankBoxes.push(target);
                    if (typeof MutationObserver === "function") {
                        target.watch = new MutationObserver(function () { syncBank(target); });
                        target.watch.observe(box, { childList: true, subtree: true });
                    }
                }
                function closeBank() {
                    bankDone = true;
                    bankBoxes.forEach(function (target) { bankPopup(target.box, target.popupClass, false); });
                }

                var slot = document.createElement("div");
                slot.className = "cpc-adyen";
                host.appendChild(slot);

                function markReady() {
                    if (ready) return;
                    ready = true;
                    if (live) events.ready();
                }

                function finished(data) {
                    forget(session.id);
                    events.succeeded({ gateway: SLUG, accountId: accountId, data: data });
                }

                var core = {
                    session: { id: session.id, sessionData: session.sessionData },
                    clientKey: clientKey,
                    environment: environment,
                    countryCode: intent.countryCode || undefined,
                    locale: locale,
                    translations: settings.translations,
                    allowPaymentMethods: allowed,
                    analytics: { enabled: false },

                    /** The customer pays (the card through the page's Pay button or Enter, or a wallet's sheet). */
                    beforeSubmit: function (data, component, actions) {
                        var type = data && data.paymentMethod && data.paymentMethod.type;
                        var wallet = WALLETS.indexOf(type) !== -1;
                        // Not while a payment is being checked (Enter in the card form, a wallet button), nor while the
                        // API is asked why the last one was refused
                        if (!live || paying || asking || (page.checking && page.checking())) return actions.reject();
                        // The card needs the page's address (dummy-email checkouts); Enter in the card form skips the
                        // page's Pay button, so it is checked here too
                        if (!wallet && page.emailOk && !page.emailOk()) return actions.reject();
                        payEmail = (wallet && walletEmail) || validEmail(page.email && page.email());
                        paying = true;
                        bankShown = false;
                        bankDone = false;
                        errorSeen = false;
                        events.processing();
                        if (payEmail) {
                            keep.email = payEmail;
                            save(session.id, keep);
                        }
                        var send = function () {
                            sent();
                            actions.resolve(payEmail && settings.shopperEmail !== false ? assign({}, data, { shopperEmail: payEmail }) : data);
                        };
                        // An earlier payment the bank had not decided: once more, is it recorded by now?
                        var asked = page.beforePay ? page.beforePay(SLUG) : null;
                        if (!asked) return send();
                        asked.then(function (pay) {
                            if (pay && live) return send();
                            paying = false;
                            actions.reject();
                        });
                    },

                    /** To the bank's own page (a 3-D Secure redirect): nothing is taken before the customer passed it. */
                    beforeRedirect: function (resolve) {
                        answered(true);
                        resolve();
                    },

                    /** Authorised, Received or Pending: Nexus decides from Adyen's own answer, not from resultCode. */
                    onPaymentCompleted: function (result) {
                        paying = false;
                        closeBank();
                        sent(true); // after the bank's page too
                        if (!result || !result.sessionResult) {
                            // Nothing to confirm with: Adyen's webhook records it; the checkout asks the server
                            events.failed({ stage: "confirm", code: "outcome_unknown", message: "Adyen gave no session result", raw: result });
                            return;
                        }
                        var body = { session_id: session.id, session_result: result.sessionResult };
                        if (payEmail) body.customer_email = payEmail;
                        // Confirmed even when this form was replaced meanwhile: the sale must be recorded
                        api.confirm(body, accountId).then(finished, function (error) {
                            // The server answered: it knows this payment. The confirm got lost (no connection, a
                            // server error, a checkout the server no longer has): still open
                            if (!CP.noAnswer(error)) answered();
                            events.failed(CP.toFailure(SLUG, CP.atStage("confirm", error), "confirm"));
                        });
                    },

                    /** Refused, Cancelled or Error: nothing was charged. */
                    onPaymentFailed: function (result) {
                        paying = false;
                        closeBank();
                        var afterBank = bankShown;
                        bankShown = false;
                        if (errorSeen) return; // the error onAdyenError already handled, not a refusal
                        var code = result && result.resultCode;
                        if (code) answered(true); else sent();
                        if (!live) return;
                        if (!code) {
                            events.failed({ stage: "payment", code: "outcome_unknown", message: "Adyen gave no result", raw: result });
                            return;
                        }
                        asking = true;
                        failedResult(api, accountId, session.id, result, afterBank).then(function (failure) {
                            asking = false;
                            if (failure.paid) return finished(failure.paid);
                            events.failed({ stage: "payment", code: failure.code, declineCode: failure.declineCode, message: failure.message, raw: result });
                        });
                    },

                    onActionHandled: onActionHandled,
                    onError: function (error) { onAdyenError(error, false); },
                };

                /** Adyen Web's errors: the card's and the session's (wallet false), or a wallet button's own. */
                function onAdyenError(error, wallet) {
                    if (!live || asking) return; // asking: that payment is over, its refusal is on its way
                    var name = error && error.name;
                    var message = (error && error.message) || "Adyen Web error";
                    if (paying) {
                        paying = false;
                        errorSeen = true;
                        closeBank();
                        // The customer left the bank's step, or Adyen's API rejected the payment: nothing charged, a
                        // fresh form. Anything else after paying started: Adyen may have charged, the checkout asks the
                        // server first. So it does when this session's earlier payment turns out to be taken
                        var taken = !!again && sessionSpent(error);
                        var code = name === "CANCEL" ? "payment_3ds_failed" : !taken && rejectedByApi(error) ? "refused" : "outcome_unknown";
                        if (code === "outcome_unknown") sent(taken); else answered();
                        events.failed({ stage: "payment", code: code, message: message, raw: error });
                        return;
                    }
                    if (name === "CANCEL") return events.cancelled(); // a wallet's sheet closed
                    // Before the card form showed: this provider cannot be used. A wallet that could not start: the
                    // card (and the other wallet) still work
                    if (ready || wallet) return;
                    if (giveUp) return giveUp(error);
                    events.failed({ stage: "load", code: "sdk_error", message: message, raw: error });
                }

                var starting = web.AdyenCheckout(core);
                if (again) starting = Promise.race([starting, new Promise(function (resolve, reject) { giveUp = reject; })]);
                return starting.catch(function (error) {
                    if (again) {
                        live = false;
                        if (slot.parentNode) slot.parentNode.removeChild(slot);
                    }
                    // A wrong client key, or this page's origin not allowed on it
                    throw CP.GatewayError("load", "sdk_init_failed", (error && error.message) || "Adyen Web could not start", error);
                }).then(function (checkout) {
                    giveUp = null;
                    events.progress();
                    var offered = ((checkout.paymentMethodsResponse && checkout.paymentMethodsResponse.paymentMethods) || [])
                        .filter(function (method) { return method && allowed.indexOf(method.type) !== -1; });
                    var types = offered.map(function (method) { return method.type; });
                    if (!types.length) throw CP.GatewayError("load", "no_payment_methods", "The Adyen session offers none of " + allowed.join(", "));

                    var googlePay = offered.filter(function (method) { return method.type === "googlepay"; })[0];
                    var walletError = function (error) { onAdyenError(error, true); };
                    var googlepay = {
                        emailRequired: true,
                        // The bank's page shows as a popup and fills its card ("05"; checkout.css sizes the card), as
                        // the card form's (Adyen_Provider)
                        challengeWindowSize: "05",
                        onError: walletError,
                        onAuthorized: function (data, actions) {
                            var event = data && data.authorizedEvent;
                            walletEmail = validEmail(event && event.email);
                            if (walletEmail && page.reportEmail) page.reportEmail(walletEmail);
                            actions.resolve();
                        },
                    };
                    if (googlePay && googlePay.configuration && (intent.google_pay_merchant_id || intent.merchant_display_name)) {
                        googlepay.configuration = assign({}, googlePay.configuration,
                            intent.google_pay_merchant_id ? { merchantId: intent.google_pay_merchant_id } : null,
                            intent.merchant_display_name ? { merchantName: intent.merchant_display_name } : null);
                    }
                    var applepay = {
                        requiredShippingContactFields: ["email"],
                        challengeWindowSize: "05",
                        onError: walletError,
                        onAuthorized: function (data, actions) {
                            var payment = data && data.authorizedEvent && data.authorizedEvent.payment;
                            walletEmail = validEmail(payment && payment.shippingContact && payment.shippingContact.emailAddress);
                            if (walletEmail && page.reportEmail) page.reportEmail(walletEmail);
                            actions.resolve();
                        },
                    };
                    if (intent.merchant_display_name) applepay.totalPriceLabel = intent.merchant_display_name;
                    var recurring = appleRecurring(intent.apple_pay_recurring, settings.applePayRecurring);
                    if (recurring) applepay.recurringPaymentRequest = recurring;

                    // The card form alone in this box: no method list, no "Card" row; the page's Pay button pays
                    if (types.indexOf("scheme") !== -1) {
                        card = new web.Card(checkout, assign({}, settings.card, {
                            showPayButton: false,
                            hasHolderName: false,
                            holderNameRequired: false,
                            onConfigSuccess: markReady,
                        }));
                        card.mount(slot);
                        // The bank's page replaces the card form in this box: a popup
                        watchBank(slot, CARD_BANK);
                    }

                    // Apple Pay / Google Pay: the page's wallet container (the express row, next to PayPal), else
                    // above the card form. A button shows only once its wallet answers it can pay on this device.
                    var walletTypes = WALLETS.filter(function (type) { return types.indexOf(type) !== -1 && typeof (type === "googlepay" ? web.GooglePay : web.ApplePay) === "function"; });
                    var walletHost = walletTypes.length && settings.wallets && settings.wallets.containerId ? document.getElementById(settings.wallets.containerId) : null;
                    var ownHost = false;
                    if (walletTypes.length && !walletHost) {
                        walletHost = document.createElement("div");
                        walletHost.className = "cpc-adyen__wallets";
                        host.insertBefore(walletHost, slot);
                        ownHost = true;
                    }
                    var count = function () {
                        var shown = wallets.filter(function (wallet) { return !!wallet.box.parentNode; }).length;
                        if (shown) walletHost.setAttribute("data-wallets", String(shown));
                        else walletHost.removeAttribute("data-wallets");
                    };
                    var checks = walletTypes.map(function (type) {
                        var wallet = {
                            type: type,
                            component: type === "googlepay" ? new web.GooglePay(checkout, googlepay) : new web.ApplePay(checkout, applepay),
                            box: document.createElement("div"),
                        };
                        wallet.box.className = "cellon-adyen__wallet cellon-adyen__wallet--" + type;
                        // The bank's page appears in this slot (Adyen mounts it where the button was): a popup
                        watchBank(wallet.box, WALLET_BANK);
                        wallets.push(wallet);
                        return Promise.resolve().then(function () { return wallet.component.isAvailable(); }).then(function () {
                            if (!live) return;
                            // Apple Pay first, whichever answers first
                            var after = wallets.slice(wallets.indexOf(wallet) + 1).filter(function (other) { return other.box.parentNode === walletHost; })[0];
                            walletHost.insertBefore(wallet.box, after ? after.box : null);
                            wallet.component.mount(wallet.box);
                            count();
                            return true;
                        }, function () { return false; }); // not on this device / browser
                    });
                    // No card form: ready once a wallet shows, else nothing to pay with here
                    if (!card) {
                        Promise.all(checks).then(function (shown) {
                            if (!live) return;
                            if (shown.indexOf(true) !== -1) return markReady();
                            events.failed({ stage: "load", code: "no_payment_methods", message: "No Adyen wallet can pay on this device" });
                        });
                    }

                    return {
                        submit: function () {
                            if (!live || paying) return;
                            if (!card) return events.cancelled();
                            if (!card.isValid) {
                                try { card.showValidation(); } catch (e) { /* ignore */ }
                                return events.cancelled();
                            }
                            card.submit();
                        },
                        destroy: function () {
                            live = false;
                            if (!paying) forget(session.id);
                            bankBoxes.forEach(function (target) {
                                if (target.watch) target.watch.disconnect();
                                bankPopup(target.box, target.popupClass, false);
                            });
                            if (card) {
                                try { card.unmount(); } catch (e) { /* ignore */ }
                            }
                            wallets.forEach(function (wallet) {
                                try { wallet.component.unmount(); } catch (e) { /* never mounted */ }
                                if (wallet.box.parentNode) wallet.box.parentNode.removeChild(wallet.box);
                            });
                            // The page's container goes back to the next gateway (Stripe puts its wallets there)
                            if (walletHost) {
                                if (ownHost) {
                                    if (walletHost.parentNode) walletHost.parentNode.removeChild(walletHost);
                                } else {
                                    walletHost.removeAttribute("data-wallets");
                                }
                            }
                        },
                    };
                });
            });
        });
    }

    /**
     * Back from a redirect: finish the session in Adyen Web (its result from the URL), then the confirm's fields.
     * Rejects with stage "payment" when Adyen refused it (nothing charged, the customer may pay again; the API is asked
     * why, as in the form) and with "outcome_unknown" when this tab cannot tell (the page waits for the server).
     */
    function resumeBody(reference, options, api) {
        var unknown = function (message) { return CP.GatewayError("confirm", "outcome_unknown", message); };
        var redirectResult = null;
        try { redirectResult = new URL(window.location.href).searchParams.get("redirectResult"); } catch (e) { /* none */ }
        var keep = saved(reference);
        if (!redirectResult || !keep || !CLIENT_KEY.test(keep.clientKey || "") || !ENVIRONMENT.test(keep.environment || "")) {
            return Promise.reject(unknown("This tab did not open Adyen session " + reference));
        }
        return loadSdk((options || {}).sdk, keep.environment).catch(function () {
            throw unknown("Adyen Web did not load");
        }).then(function (web) {
            return new Promise(function (resolve, reject) {
                var timer = setTimeout(function () { reject(unknown("Adyen Web did not answer")); }, RESUME_WAIT_MS);
                var end = function (fn, value) { clearTimeout(timer); fn(value); };
                web.AdyenCheckout({
                    session: { id: reference },
                    clientKey: keep.clientKey,
                    environment: keep.environment,
                    countryCode: keep.countryCode || undefined,
                    locale: keep.locale || undefined,
                    analytics: { enabled: false },
                    onPaymentCompleted: function (result) {
                        if (!result || !result.sessionResult) return end(reject, unknown("Adyen gave no session result"));
                        forget(reference);
                        var body = { session_id: reference, session_result: result.sessionResult };
                        if (keep.email) body.customer_email = keep.email;
                        end(resolve, body);
                    },
                    onPaymentFailed: function (result) {
                        forget(reference);
                        clearTimeout(timer);
                        // Back from the bank's page (a card or wallet redirects only for 3-D Secure)
                        failedResult(api, undefined, reference, result, true).then(function (failure) {
                            // Paid after all: the confirm that follows answers with the recorded sale
                            if (failure.paid) return resolve({ session_id: reference, session_result: result.sessionResult });
                            reject(CP.GatewayError("payment", failure.code, failure.message, result));
                        });
                    },
                    onError: function (error) {
                        end(reject, unknown((error && error.message) || "Adyen Web error"));
                    },
                }).then(function (checkout) {
                    checkout.submitDetails({ details: { redirectResult: redirectResult } });
                }, function (error) {
                    end(reject, unknown((error && error.message) || "Adyen Web could not start"));
                });
            });
        });
    }

    CP.registerGateway({
        slug: SLUG,
        mount: mount,
        // The page's Pay button submits the card; Apple Pay / Google Pay are Adyen's own buttons
        ownButton: false,
        // The card's address is the page's field; a wallet gives its own (Adyen asks the sheet for it)
        email: "page",
        // reopenOnEmail: a new address on the page opens a new session with it (the form reloads)
        emailAtIntent: function (options) { return !!(options && options.reopenOnEmail); },
        // A session payment that failed and stays here: a fresh form, with a new session, for the next try
        remountOnRetry: true,
        // Its script can hang: no step of the loading may take longer than this, then the next gateway loads (each
        // events.progress() starts the next step)
        loadStepMs: 10000,
        analytics: { referenceKey: "adyen_session_id" },
        // webhook: Adyen tells Nexus too, so a confirm that got lost is waited for, never paid again
        resume: { params: ["sessionId", "redirectResult"], body: resumeBody, webhook: true },
    });
})(window, document);
