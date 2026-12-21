/* Cellon Payment Collection: browser core (window.CellonPC).
 *
 * Plain ES2017, no build step. Loaded before the gateway files and the page code (assets/js/checkout.js).
 *
 *   registerGateway(definition)   a gateway file (assets/js/gateways/<slug>.js) registers itself here
 *   gateway(slug)                 the registered definition, or null
 *   normalizeGateways(details)    the server's provider list → gateways that have a registered definition
 *   capability(def, name, …)      a definition's setting, resolved when it is a function
 *   restClient(base)              POST to this plugin's REST endpoints ({ meta, data } envelope)
 *   loadScript(src, options)      loads a provider SDK once per URL from the provider's own domain
 *   decide(failure)               failover decision for a failed attempt
 *   declineNotice(failure, …)     the message key of a decline after which the form stays
 *   noReason(failure)             a decline nobody gave a reason for: with no gateway left its form stays
 *   refusalReason(api, …)         why the provider refused a payment, when only the API can tell (Adyen)
 *   GatewayError, ApiError, atStage, toFailure
 *
 * A gateway definition:
 *
 *   CellonPC.registerGateway({
 *     slug: "example",                // payment_provider_slug the API sends
 *     mount: function (ctx) { … },    // async; resolves { submit?: fn, destroy: fn }
 *     ownButton: false,               // true: the provider renders its own pay button (else the page's Pay button)
 *     email: "page",                  // who collects the customer's email: "page" (the page's field),
 *                                     // "element" (a provider element: it reports it through ctx.page.reportEmail)
 *                                     // or "provider" (the provider's own form; the server reads it at confirm)
 *     emailAtIntent: false,           // the intent keeps the email it was created with: remount when it changes
 *     remountOnRetry: false,          // a declined intent cannot be paid again: mount a new one to retry
 *     intentOnClick: false,           // true: the provider's own button creates the intent when the buyer clicks it
 *                                     // (PayPal createOrder). An intent the API refuses then is a failed payment, not
 *                                     // a gateway that could not load: the button stays for another try
 *     processingNotice: true,         // the page shows its green "Processing your payment…" notice on Pay
 *     walletClass: "",                // class on the page's wallet container while this gateway is active
 *     analytics: { referenceKey: "" },// dataLayer first_sale_fronted gets { [referenceKey]: reference }
 *     resume: null,                   // back from a provider redirect: { params: [query keys], body: fn(reference, options, api) }
 *                                     // body returns the confirm's fields, or a promise of them; a GatewayError
 *                                     // "outcome_unknown" makes the page wait for the server (never a new payment);
 *                                     // webhook: true does so too when the confirm itself got no answer
 *   });
 *
 * Every setting except slug / mount may also be a function (options, gateway) returning the value, for
 * settings that depend on the site's options (Stripe collects the email only with its Contact Details Element).
 *
 * The mount context:
 *   gateway   { slug, providerId, accountId, publicKey, order, checkoutMode, teamId, merchantId }
 *   host      element to render into (removed after the gateway unmounts)
 *   options   this gateway's options from the server (site look, labels, wallet container …)
 *   checkout  { amount, currency, customerEmail }
 *   api       { intent(fields), confirm(fields, accountId), chargeToken(fields), pay(fields), threeDsSession(fields) }
 *             for this gateway; pay: a payment the API runs in one call (Evervault): resolves with the paid answer,
 *             rejects with data.stage intent | payment | confirm; threeDsSession: its 3D Secure session first
 *             ({ three_ds: "skipped" } | { three_ds: "evervault", three_ds_session_id, status }), nothing charged
 *   events    { ready, processing, succeeded(result), failed(failure), cancelled, accountChanged(gateway) }
 *   page      { email(), reportEmail(address), emailOk() }  emailOk: the page's email check with its message (true when
 *             the page asks for none), for a form that can submit without the page's Pay button;
 *             collectedEmail(address): the address the provider's own form was paid with (email: "provider");
 *             { paymentSent(provider, reference, email), paymentAnswered() } for a gateway whose SDK sends the payment to
 *             the provider itself: from paymentSent on the money may be taken, so without an answer the page (also after
 *             a reload) asks the server about it and shows no form to pay again;
 *             beforePay() for such a gateway, right before it sends a payment: null = pay, or a promise (true = pay, false =
 *             an earlier undecided payment is recorded by now: send nothing, the page moves on). Payments that start
 *             with api.intent / pay / threeDsSession / chargeToken after the form showed ask by themselves
 */
(function (window, document) {
    "use strict";

    var CP = window.CellonPC = window.CellonPC || {};
    var registry = {};

    CP.EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

    var DEFAULTS = {
        ownButton: false,
        email: "page",
        emailAtIntent: false,
        remountOnRetry: false,
        intentOnClick: false,
        processingNotice: true,
        walletClass: "",
        analytics: null,
        resume: null,
    };

    /* ------------------------------------------------------------------ registry */

    CP.registerGateway = function (definition) {
        var slug = definition && String(definition.slug || "").toLowerCase();
        if (!slug || typeof definition.mount !== "function") {
            if (window.console) console.error("Cellon Payment Collection: a gateway needs a slug and a mount function", definition);
            return;
        }
        var def = {};
        Object.keys(DEFAULTS).forEach(function (key) { def[key] = DEFAULTS[key]; });
        Object.keys(definition).forEach(function (key) { def[key] = definition[key]; });
        def.slug = slug;
        registry[slug] = def;
    };

    CP.gateway = function (slug) {
        return registry[String(slug || "").toLowerCase()] || null;
    };

    CP.gatewaySlugs = function () {
        return Object.keys(registry);
    };

    /** A definition's setting; functions get the gateway's options and config. */
    CP.capability = function (def, name, options, gateway) {
        if (!def) return DEFAULTS[name];
        var value = def[name];
        return typeof value === "function" && name !== "mount" ? value(options || {}, gateway || null) : value;
    };

    /* -------------------------------------------------------------------- errors */

    function GatewayError(stage, code, message, raw) {
        var error = new Error(message || code);
        error.name = "GatewayError";
        error.isGatewayError = true;
        error.stage = stage;
        error.code = code;
        error.raw = raw;
        return error;
    }

    function ApiError(message, status, code, data) {
        var error = new Error(message || "Request failed");
        error.name = "ApiError";
        error.isApiError = true;
        error.status = status || 0;
        error.code = code;
        error.data = data;
        return error;
    }

    CP.GatewayError = GatewayError;
    CP.ApiError = ApiError;

    /** Tags an API / network error with the step it happened at (intent vs confirm decide the failover). */
    CP.atStage = function (stage, error) {
        if (error && error.isGatewayError) return error;
        if (error && error.isApiError) return GatewayError(stage, error.code || "http_" + error.status, error.message, error);
        return GatewayError(stage, "request_failed", error && error.message ? error.message : String(error), error);
    };

    /**
     * The API refused the payment account before it ran the gateway (shared first-sale routes): turned off since the
     * page loaded (409 PAYMENT_ACCOUNT_INACTIVE) or not this gateway's (422 INVALID_PAYMENT_ACCOUNT). Read by code, never
     * by status: at a confirm it is an unclear outcome (verify), not "still processing".
     */
    CP.accountRefused = function (error) {
        var code = String((error && error.code) || "").toUpperCase();
        return code === "PAYMENT_ACCOUNT_INACTIVE" || code === "INVALID_PAYMENT_ACCOUNT";
    };

    /**
     * A request of ours that got no usable answer: no connection, a server error, or a server that no longer has the
     * checkout (410). What it was about stays open.
     */
    CP.noAnswer = function (error) {
        return !!(error && error.isApiError && (!error.status || error.status >= 500 || error.status === 410));
    };

    /**
     * The customer paid and nobody has decided it yet: the API's confirm says so (409, e.g. PAYMENT_PENDING) or the
     * provider does (code "processing"). Not refused: the bank may still approve it. Takes the error or its failure.
     */
    CP.stillPending = function (error) {
        if (error && error.code === "processing") return true;
        var answer = error && error.isApiError ? error : error && error.raw;
        return !!(answer && answer.isApiError && answer.status === 409 && !CP.accountRefused(answer));
    };

    CP.toFailure = function (slug, error, fallbackStage) {
        if (error && error.isGatewayError) {
            return { gateway: slug, stage: error.stage, code: error.code, message: error.message, raw: error.raw };
        }
        if (error && error.isApiError) {
            return { gateway: slug, stage: fallbackStage, code: error.code || "http_" + error.status, message: error.message, raw: error };
        }
        return { gateway: slug, stage: fallbackStage, code: "unknown_error", message: error && error.message ? error.message : String(error), raw: error };
    };

    /* ------------------------------------------------------------- provider list */

    // The API sends String(undefined) / String(null) for empty values
    CP.cleanValue = function (value) {
        return value == null || value === "" || value === "null" || value === "undefined" ? null : String(value);
    };

    /** The server's provider list → gateways with a registered definition, lowest order first. */
    CP.normalizeGateways = function (details) {
        if (!Array.isArray(details)) return [];
        return details
            .filter(function (detail) { return detail && detail.is_active !== false; })
            .map(function (detail, index) {
                var gateway = {
                    slug: String(detail.payment_provider_slug || "").toLowerCase(),
                    providerId: String(detail.payment_provider_id),
                    accountId: CP.cleanValue(detail.payment_provider_detail_id),
                    publicKey: CP.cleanValue(detail.public_key),
                    order: Number(CP.cleanValue(detail.order)) || index + 1,
                };
                if (detail.checkout_mode) gateway.checkoutMode = String(detail.checkout_mode);
                // Evervault: Team ID next to the App ID in publicKey, and the merchant its wallets use (all public)
                if (detail.team_id) gateway.teamId = String(detail.team_id);
                if (detail.merchant_id) gateway.merchantId = String(detail.merchant_id);
                return gateway;
            })
            .filter(function (gateway) { return !!registry[gateway.slug]; })
            .sort(function (a, b) { return a.order - b.order; });
    };

    /** API rule: payment_provider_detail_id is a positive integer, or null (the site's generic account). */
    CP.detailId = function (accountId) {
        var id = Number(accountId);
        return accountId != null && Number.isInteger(id) && id > 0 ? id : null;
    };

    /* --------------------------------------------------------------- REST client */

    /** POST to this plugin; unwraps the { meta, data } envelope, throws ApiError otherwise. */
    CP.post = function (url, body) {
        return fetch(url, {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify(body || {}),
        }).then(function (response) {
            return response.json().catch(function () { return null; }).then(function (json) {
                var meta = json && json.meta;
                if (!response.ok || !meta || meta.success === false) {
                    var message = (meta && meta.message) || response.statusText || "Request failed";
                    throw ApiError(message, response.status, json && json.data && json.data.code, json && json.data);
                }
                return json.data;
            });
        }, function (error) {
            throw ApiError(error && error.message ? error.message : "Network error", 0, "network_error");
        });
    };

    var CONFIRM_AGAIN_MS = [1000, 2000, 4000, 8000];

    /**
     * A confirm whose connection dropped is sent again by itself: the customer has paid in the provider's form, and the
     * confirm only records that same payment (the server answers one it recorded already with the same "paid"). The first
     * one may still be running there (409 payment_in_progress): asked again too. Any other answer is the answer.
     */
    function sendConfirm(send) {
        var lost = null, tries = 0;
        var go = function () {
            return send().catch(function (error) {
                var running = !!lost && error.status === 409 && error.code === "payment_in_progress";
                if (error.code !== "network_error" && !running) throw error;
                lost = lost || error;
                if (tries >= CONFIRM_AGAIN_MS.length) throw lost;
                return CP.wait(CONFIRM_AGAIN_MS[tries++]).then(go);
            });
        };
        return go();
    }

    /**
     * Endpoints of one checkout (…/checkouts/<token>). The server builds the API body from its own session;
     * the browser sends the gateway's fields, the account id and, with an intent, the typed address as
     * customer_email: the shared first-sale initiate binds the session (and its card token) to it, and the same
     * address is saved on the customer after payment — a mismatch breaks the cross sale ("Invalid token").
     */
    CP.restClient = function (base) {
        function provider(slug, step, body) {
            var send = function () { return CP.post(base + "/providers/" + encodeURIComponent(slug) + "/" + step, body); };
            return step === "confirm" ? sendConfirm(send) : send();
        }
        return {
            base: base,
            post: function (path, body) { return CP.post(base + path, body); },
            /** body: { unanswered: { provider, reference } } for a payment the provider never answered */
            status: function (body) { return CP.post(base + "/status", body || {}); },
            provider: provider,
            /** The api object a gateway's mount context gets. */
            forGateway: function (gateway, checkout) {
                var withAccount = function (fields, accountId) {
                    var body = {};
                    Object.keys(fields || {}).forEach(function (key) { body[key] = fields[key]; });
                    body.payment_provider_detail_id = CP.detailId(accountId === undefined ? gateway.accountId : accountId);
                    return body;
                };
                /** Body of a step that starts a payment: the fields, the account, the typed email and the plan. */
                var startBody = function (fields) {
                    var body = withAccount(fields);
                    if (checkout && checkout.customerEmail) body.customer_email = checkout.customerEmail;
                    // The plan picked on a multi-plan page ('' = default price); the server accepts only the
                    // quiz result's price_list categories and keeps it for the confirm and the cross sale
                    var category = checkout && typeof checkout.priceCategory === "function" ? checkout.priceCategory() : null;
                    if (typeof category === "string") body.ab_testing_price_category = category;
                    return body;
                };
                return {
                    intent: function (fields) { return provider(gateway.slug, "intent", startBody(fields)); },
                    /** A payment the API runs in one call (Evervault); no time limit on the answer */
                    pay: function (fields) { return provider(gateway.slug, "pay", startBody(fields)); },
                    /** 3D Secure before such a payment, with the same body: nothing is charged */
                    threeDsSession: function (fields) { return provider(gateway.slug, "3ds-session", startBody(fields)); },
                    confirm: function (fields, accountId) { return provider(gateway.slug, "confirm", withAccount(fields, accountId)); },
                    /** A payment the provider refused: the same confirm, for the reason in its answer. Sent once */
                    refused: function (fields, accountId) {
                        var body = withAccount(fields, accountId);
                        body.refused = true;
                        return CP.post(base + "/providers/" + encodeURIComponent(gateway.slug) + "/confirm", body);
                    },
                    chargeToken: function (fields, accountId) {
                        // The BLOX charge takes the intent's body (the session and its card token are bound
                        // to the customer_email the session was opened with)
                        var body = withAccount(fields, accountId);
                        if (checkout && checkout.customerEmail) body.customer_email = checkout.customerEmail;
                        return provider(gateway.slug, "charge-token", body);
                    },
                };
            },
        };
    };

    /* ------------------------------------------------------------- script loader */

    var pending = {};

    /**
     * Loads a provider SDK once per URL. `replace` (a RegExp) removes other scripts of the same SDK first
     * (PayPal allows one client id per page). `integrity`: the file's SRI hash (a pinned SDK version): the browser
     * refuses a file that differs, and the gateway is skipped as one that could not load.
     */
    CP.loadScript = function (src, opts) {
        opts = opts || {};
        var globalName = opts.globalName;
        var scripts = Array.prototype.slice.call(document.scripts);
        var existing = scripts.filter(function (script) { return script.src === src; })[0];
        if (window[globalName] && (existing || !opts.replace)) return Promise.resolve(window[globalName]);
        if (pending[src]) return pending[src];

        if (opts.replace) {
            scripts.filter(function (script) { return script.src !== src && opts.replace.test(script.src); })
                .forEach(function (script) { script.remove(); });
            try { delete window[globalName]; } catch (e) { window[globalName] = undefined; }
        }
        if (existing) existing.remove();

        pending[src] = new Promise(function (resolve, reject) {
            var script = document.createElement("script");
            var timer = setTimeout(function () { fail("sdk_timeout", src + " did not load in time"); }, opts.timeoutMs || 30000);
            function fail(code, message) {
                clearTimeout(timer);
                delete pending[src];
                script.remove();
                reject(GatewayError("load", code, message));
            }
            if (opts.integrity) {
                script.integrity = opts.integrity;
                script.crossOrigin = "anonymous";
            }
            script.src = src;
            script.async = true;
            script.onload = function () {
                clearTimeout(timer);
                delete pending[src];
                if (window[globalName]) resolve(window[globalName]);
                else fail("sdk_missing_global", src + " loaded without window." + globalName);
            };
            script.onerror = function () { fail("sdk_load_failed", src + " failed to load (blocked or offline)"); };
            document.head.appendChild(script);
        });
        return pending[src];
    };

    /** A provider stylesheet, once per URL (with its SRI hash when given). Resolves when loaded; never rejects. */
    CP.loadStyle = function (href, opts) {
        opts = opts || {};
        var links = Array.prototype.slice.call(document.querySelectorAll("link[rel=stylesheet]"));
        if (links.some(function (link) { return link.href === href; })) return Promise.resolve();
        if (pending[href]) return pending[href];
        pending[href] = new Promise(function (resolve) {
            var link = document.createElement("link");
            link.rel = "stylesheet";
            if (opts.integrity) {
                link.integrity = opts.integrity;
                link.crossOrigin = "anonymous";
            }
            link.href = href;
            link.onload = link.onerror = function () { delete pending[href]; resolve(); };
            document.head.appendChild(link);
        });
        return pending[href];
    };

    /* ---------------------------------------------------------- failover policy */

    function set(list) {
        var out = {};
        list.forEach(function (key) { out[key] = true; });
        return out;
    }

    /**
     * Hard declines: the issuer will never approve this card. Sending it to another gateway is card testing
     * in the networks' eyes and costs retry fees.
     */
    var STOP = set([
        // Stripe decline_code
        "stolen_card", "lost_card", "pickup_card", "fraudulent", "merchant_blacklist",
        "security_violation", "revocation_of_all_authorizations", "revocation_of_authorization",
        "stop_payment_order", "do_not_try_again", "invalid_account", "highest_risk_level",
        // Solidgate
        "0.03", "3.10", "3.11", "3.12", "4.01", "4.02", "4.04", "4.05", "4.06", "4.07", "4.09", "5.02", "5.08",
        // BridgerPay deposit status
        "declined_do_not_try_again",
        // Cellon API (Vault) decline kinds, e.g. Evervault after its processors
        "payment_blocked", "payment_hard_declined",
    ]);

    /** The customer can fix it on the same form (card data, funds, 3DS): another gateway gets the same answer. */
    var RETRY_SAME = set([
        // Stripe code / decline_code
        "validation_error", "incomplete_number", "incomplete_cvc", "incomplete_expiry",
        "incorrect_cvc", "invalid_cvc", "incorrect_number", "invalid_number", "invalid_expiry_month", "invalid_expiry_year",
        "expired_card", "incorrect_zip", "insufficient_funds", "card_velocity_exceeded", "withdrawal_count_limit_exceeded",
        "authentication_required", "payment_intent_authentication_failure",
        // Solidgate
        "2.06", "2.08", "2.09", "2.12", "2.15", "3.01", "3.02", "3.03", "3.06", "3.07", "3.09", "3.13", "4.08",
        "5.01", "7.01", "7.02", "7.05",
        // PayPal: the buyer chose a funding source the issuer declined
        "instrument_declined",
        // BridgerPay deposit status
        "declined_due_to_3d_auth_failure", "declined_due_to_funds",
        // Cellon API (Vault) decline kinds
        "payment_declined_funds", "payment_3ds_failed",
    ]);

    /**
     * Not a decline: the 3D Secure session could not be used (window not finished, expired, another price, unknown).
     * Nothing was charged; pressing Pay again starts a new session on the same form (Cellon API, Evervault 3DS).
     */
    var AGAIN = set([
        "three_ds_not_finished", "three_ds_session_mismatch", "three_ds_session_expired", "three_ds_session_not_found",
    ]);

    /**
     * Gateways whose declines move to the next gateway only for the codes listed here: another acquirer may approve
     * them. Any other decline of such a gateway that is not a hard decline (STOP) stays on the same form.
     */
    var NEXT_GATEWAY_ONLY = {
        // Stripe decline_code / code
        stripe: set(["do_not_honor", "generic_decline", "transaction_not_allowed", "try_again_later", "processing_error"]),
        // Adyen tells the page only "Refused"; the API is asked why (adyen.js, contract A5). "refused": it gave no reason
        // (PAYMENT_NOT_SUCCESSFUL, or no answer), also right after the bank's 3-D Secure page. A reason stays on the form
        adyen: set(["adyen_error", "refused", "refused_after_bank"]),
    };

    /** Declines that may as well be a wrong CVC as a do-not-honor: they never end the checkout on the last gateway. */
    var NO_REASON = {
        adyen: set(["refused", "refused_after_bank"]),
    };

    /** Declines with a message of their own, per gateway: what the customer should do is known. */
    var NOTICES = {
        adyen: {
            payment_card_data_invalid: "card_data",
            payment_declined_funds: "other_card", payment_hard_declined: "other_card", payment_blocked: "other_card",
        },
    };

    /** Declines that move to the next gateway whichever gateway reports them: restricted card, call your bank. */
    var NEXT_GATEWAY = set([
        // Stripe decline_code
        "restricted_card", "call_issuer",
        // Solidgate: 4.03 Restricted card, 3.05 Call your bank
        "4.03", "3.05",
    ]);

    /**
     * next_gateway | retry_same | stop | verify | again. NEXT_GATEWAY first; then a gateway in NEXT_GATEWAY_ONLY moves on for its listed codes
     * only. For the others, everything else at "payment" is a soft or processor decline (Solidgate 0.01 / 3.04 /
     * 5.xx, BridgerPay declined, Evervault PAYMENT_DECLINED): another acquirer may approve it. "again": the same form
     * stays and the customer presses Pay again (never another gateway).
     */
    CP.decide = function (failure) {
        // Nothing was charged yet: an SDK, key or intent problem always moves on (silently)
        if (failure.stage === "load") return "next_gateway";
        if (AGAIN[String(failure.code || "").toLowerCase()]) return "again";
        if (failure.stage === "intent") return /already exists/i.test(failure.message || "") ? "verify" : "next_gateway";
        // The provider took the money but the API did not record it (or we never saw its answer)
        if (failure.stage === "confirm") return "verify";

        var code = String(failure.code || "").toLowerCase();
        if (code === "outcome_unknown" || code === "processing" || code === "payment_result_unknown") return "verify";
        // declineCode: the processor's own code behind a general one (Evervault PAYMENT_HARD_DECLINED)
        if (NEXT_GATEWAY[code] || NEXT_GATEWAY[String(failure.declineCode || "").toLowerCase()]) return "next_gateway";
        if (STOP[code]) return "stop";
        var only = Object.prototype.hasOwnProperty.call(NEXT_GATEWAY_ONLY, failure.gateway) ? NEXT_GATEWAY_ONLY[failure.gateway] : null;
        if (only) return only[code] ? "next_gateway" : "retry_same";
        if (RETRY_SAME[code]) return "retry_same";
        return "next_gateway";
    };

    /** The message of a decline after which the form stays: its own, the bank did not confirm 3D Secure, or the decision's. */
    CP.declineNotice = function (failure, decision) {
        var code = String((failure && failure.code) || "").toLowerCase();
        var own = failure && Object.prototype.hasOwnProperty.call(NOTICES, failure.gateway) ? NOTICES[failure.gateway][code] : "";
        if (own) return own;
        if (decision === "stop") return "stop";
        return code === "payment_3ds_failed" || code === "refused_after_bank" ? "three_ds_failed" : "retry_same";
    };

    CP.noReason = function (failure) {
        var codes = Object.prototype.hasOwnProperty.call(NO_REASON, failure.gateway) ? NO_REASON[failure.gateway] : {};
        return failure.stage === "payment" && !!codes[String(failure.code || "").toLowerCase()];
    };

    var REFUSAL_WAIT_MS = 10000; // the server waits 8 s for the API (Payment_Orchestrator::refusal_timeout)

    /**
     * The provider refused the payment and the page knows no more: the API reads the result from the provider and says
     * why. → { code, declineCode } (data.code, data.decline_code: the provider's own number), { paid: data } when the
     * sale is recorded after all, or {} without an answer in time: the customer never waits long for a reason.
     */
    CP.refusalReason = function (api, fields, accountId) {
        return Promise.race([
            api.refused(fields, accountId).then(function (data) {
                return data && data.paid === true ? { paid: data } : {};
            }, function (error) {
                return { code: String((error && error.code) || ""), declineCode: (error && error.data && error.data.decline_code) || undefined };
            }),
            CP.wait(REFUSAL_WAIT_MS).then(function () { return {}; }),
        ]);
    };

    CP.defaultMessages = {
        next_gateway: "Your payment was not approved. Please try again or use another card.",
        not_processed: "We couldn’t process your payment due to a temporary connection issue. Please try again.",
        retry_same: "Your payment was declined. Please check your card details or use another card.",
        three_ds_failed: "Your bank did not confirm the payment. Please try again.",
        card_data: "Your payment was declined. Please check your card details and try again.",
        other_card: "Your payment was declined. Please use another card.",
        again: "Your payment was not completed and you were not charged. Please press Pay again.",
        stop: "Your payment was declined. Please contact your bank or use another card.",
        verify: "We are checking the status of your payment. Please do not pay again.",
        pending: "We could not confirm your payment. Please try again.",
    };

    CP.wait = function (ms) {
        return new Promise(function (resolve) { setTimeout(resolve, ms); });
    };
})(window, document);
