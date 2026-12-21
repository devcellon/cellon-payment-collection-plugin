# Backend contracts the plugin depends on

This lists what the Cellon API must provide, or change, for each flow. It covers what the plugin sends, what it expects back, and what is missing. No route here was invented: each one is used by the Core plugin today or documented in `nexus-payment-gateways`. Where a better route would help, it is marked **Proposal**.

Status key: **Ready** = the plugin can run it against the routes it calls (R below). **Needed** = the plugin is built for it but depends on the API change. **Proposal** = no contract exists; the plugin does not run it.

---

## R. Routes: always the shared first-sale routes (since 2026-12-01)

Every first-sale intent and confirm, for every gateway, goes to the two shared routes the backend team asked for. There is no setting, and the plugin no longer calls the old per-gateway first-sale routes.

| Step | Route | Body |
| --- | --- | --- |
| Intent / order / session | `POST /payment/first-sale/payments/initiate` | the gateway's intent fields + `payment_provider_slug` + `payment_provider_detail_id` (+ `customer_email` when the customer typed one) |
| Confirm | `POST /payment/first-sale/payments/confirm` | the gateway's confirm fields + `payment_provider_slug` + `payment_provider_detail_id`; never `email` or `customer_email` |

Nexus picks the gateway from `payment_provider_slug`, checks the body against that gateway's Joi schema (a key it does not list: 422 `VALIDATION_ERROR`), checks the account, then runs the gateway's old handler, so success answers are those of the per-gateway routes. `payment_provider_detail_id` is a positive integer, or `null` for the site's generic account.

Allowed keys besides `payment_provider_slug` and `payment_provider_detail_id` (\* = required), and what the plugin sends:

| Gateway | initiate | confirm |
| --- | --- | --- |
| stripe | `email`\*, `quiz_result_id`\*, `user_on_iqbooster`\*, `prc_id`, `pricing_discount`, `payment_method_type`, `ab_testing_price_category`, `customer_email`. Plugin: the context fields, `payment_method_type` | `payment_intent_id`\*, `quiz_result_id`\*, `user_on_iqbooster`\*, `prc_id`, `pricing_discount`, `ab_testing_price_category` |
| solidgate | same as stripe. Plugin: the context fields | `payment_obj`\* (object) + the stripe confirm keys without `payment_intent_id` |
| paypal | `email`\*, `quiz_result_id`\*, `customer_email`; any other key passes. Plugin: the context fields, `payment_method_type: "paypal"`, `return_url`, `cancel_url` | `quiz_result_id`\* and optional `user_on_iqbooster`, `prc_id`, `pricing_discount`, `ab_testing_price_category`, `charge_id`, `item_price`, `payment_method_id`, `payment_status`, `paypal_customer_email`, `paypal_order_id`, `payment_method`, `paypal_customer_id` (P1) |
| bridgerpay | same as stripe, plus `bridgerpay_session` (object) and `bridgerpay_mode` (`checkout` / `blox`) | `order_id`\* + the stripe confirm keys without `payment_intent_id` |
| evervault | same as stripe, plus `card`\* (`ev:` ciphertext), `previous_payment_intent_id`, `three_ds_session_id`. The plugin pays in this one call (E) | exactly one of `payment_intent_id` / `order_id`; `card` only with `order_id`; the stripe confirm keys. Not used by the plugin |

Account answers, sent before the gateway's handler runs, read by `data.code`:

| Answer | At intent (nothing charged) | At confirm |
| --- | --- | --- |
| 422 `INVALID_PAYMENT_ACCOUNT` (not this gateway's account) | A failed intent: the checkout moves on to the next provider, as for any intent the API refuses. | An unclear outcome: the provider may already hold the money and nothing was recorded. The attempt is **held**: the page checks the quiz result (`/status`), and this checkout takes no other payment unless that check finds the sale. |
| 409 `PAYMENT_ACCOUNT_INACTIVE` (turned off; "please reload the page") | Same. | Same. Not BridgerPay's "still processing" 409: the browser stops polling at once. |
| 422, no code, "Payment provider not supported on this route" | A failed intent. | Rejected (checked before the next payment). |

The same account check runs on `/payment/first-sale/payments/3ds-session` (Evervault) and on the one-call Evervault initiate, where nothing has been charged yet: both are handled as a failed intent.

**No shared version; these keep their own route:** cross sale `/payment/cross-sale/payments/confirm` (X), `/questions/results` (C2), BridgerPay BLOX `/payment/bridgerpay/first-sale/payments/charge-token` (B), Evervault 3DS `/payment/first-sale/payments/3ds-session` (E3).

**Release.** The shared routes exist only on the Nexus branch `feature/evervault-bridgerpay-integration` (added 2026-11-03, IQTEST-1753), not on `main` or in any tag yet (latest v3.0.70). An API on `main` answers 404: the plugin skips every provider and the page shows no payment method. The plugin has no fallback to the old routes. **Request:** release this Nexus version to every environment the sites use before they run the plugin. Staging served the shared routes on 2026-12-01.

---

## C. Checkout configuration

### C1. Provider lists on the quiz result: Needed (confirm field names and meaning)

The plugin reads these from `quiz_result_data` (POST `/questions/results`) or its `pricing_info`. A theme can also pass them through the context hook.

| Field | Meaning the plugin applies |
| --- | --- |
| `payment_provider_details[]` | Automatic fallback chain. |
| `direct_payment_provider_details[]` | Providers shown on their own and loaded independently (PayPal). `fixed_payment_provider_details` is accepted as an alias: the name the `nexus-payment-gateways` docs use for the same list. |
| entry `payment_provider_slug` | `stripe` · `solidgate` · `paypal` · `bridgerpay` · `evervault`. Any other slug is skipped. |
| entry `payment_provider_detail_id` | Account id (positive integer), or `null` = the site's generic account. |
| entry `public_key` | Stripe publishable key / PayPal client id / Solidgate merchant / BridgerPay checkout key / Evervault App ID. **PayPal and Evervault need it here**, because their SDKs load before any order exists. |
| entry `team_id` | Evervault only: the Team ID its SDK needs next to the App ID. |
| entry `merchant_id` | Evervault only (E1, **sent by the API since 2026-11-26**): the site's Evervault merchant (`merchant_…`, Nexus `evervault_merchant_id`) for Apple Pay / Google Pay. `evervault_merchant_id` is accepted too. |
| entry `order` | **Lower number = tried first**; ties keep the array order; entries without an order go after the ordered ones. *Please confirm this is the intended meaning.* |
| entry `is_active` | `false` = dropped. |
| entry `checkout_mode` | BridgerPay only: `blox` or `checkout`. |

None of the three themes reads these fields today; they use the legacy `payment_gateways` names. Until the quiz result carries the new lists, the plugin falls back to `payment_gateways` (SolidGate if listed, else Stripe; no PayPal, since there is no client id).

### C2. Payment status check: Ready (heuristic); Proposal for a dedicated route

After an unclear confirm, the plugin asks `POST /questions/results`. It treats `redirect_page` beyond `INITIAL_PAYMENT_PAGE` (cross-sale: beyond `CROSS_SELL_OFFER_PAGE`) as paid.

**Proposal:** `POST /payment/first-sale/payments/status { quiz_result_id }` → `{ status: "paid" | "pending" | "not_paid", payment_provider_slug }`, so "pending" and "not paid" can be told apart. Adopting it means one method in the API adapter (`fetch_quiz_result` / `check_paid`).

### C3. Machine-readable error codes: Needed (gaps G3 / B4 in nexus-payment-gateways)

"First sale transaction already exists" and BridgerPay declines are recognised by message text. Please return `data.code` (`FIRST_SALE_EXISTS`, decline codes). The plugin already passes `data.code` through.

---

## P. PayPal

### P1. Confirm must capture or verify on every site: Needed (blocking for PayPal)

`POST /payment/first-sale/payments/confirm` with `payment_provider_slug: "paypal"` (R). The plugin sends:

```json
{ "payment_provider_slug": "paypal", "payment_provider_detail_id": 12,
  "quiz_result_id": 123, "user_on_iqbooster": false, "prc_id": "", "pricing_discount": { "mdid": "" },
  "ab_testing_price_category": "…(when set)", "paypal_order_id": "5O190127TN364715T",
  "payment_method": "paypal", "payment_status": "paid", "charge_id": "", "item_price": 0,
  "paypal_customer_email": "", "payment_method_id": "", "paypal_customer_id": "" }
```

The browser sends only the approved order id. Everything after `paypal_order_id` is a server-side constant of the reference integration, never browser input.

Required behaviour:

1. **The API captures the order** with its own PayPal credentials. If the order is already captured, it reads the capture with `GET /v2/checkout/orders/{id}`. It does this for **every** site. Today, per `nexus-payment-gateways`, it captures only on `paypalVaultSites`; other sites expect the browser to capture.
2. The API decides paid from PayPal's answer: order `COMPLETED`, capture `COMPLETED`, amount and currency equal to the quiz result's price, and the order created for this quiz result.
3. The API **ignores or rejects** a `payment_status` field. Today the Core plugin's `paypal_checkout_api_payment` handler hard-codes `'payment_status' => 'paid'` and forwards browser-supplied `charge_id`, `payment_method_id` (vault id), `paypal_customer_id` and `paypal_customer_email`. With server capture, the API takes those from the capture response.
4. Vault for later charges (subscriptions / cross sale): the themes request `store_in_vault: ON_SUCCESS`. Create-order (P2) must set it when the site needs it, and the vault id is read from the capture.
5. Decline (`INSTRUMENT_DECLINED`, …) → 4xx with a message; success → the usual confirm data (`redirect_page`, `first_sale_usd_price`, `cross_sale_usd_price`).

Until P1 is live on a site, the effect is: the customer approves in PayPal, the confirm fails, nothing is captured (an approved but uncaptured order moves no money), and the plugin shows "checking", then reloads the page so the customer can pay again. Keep PayPal unchecked in Settings on a site until P1 is deployed for it.

### P2. Create order: Ready (route exists), please confirm fields

`POST /payment/first-sale/payments/initiate` with `payment_provider_slug: "paypal"` (R; it runs the create-order handler), with `email`, `quiz_result_id`, the pricing fields, `payment_method_type: "paypal"`, `return_url` and `cancel_url` (always on the site's own host).

Expected response: `order_id`, `public_key` (client id of the account used), `payment_provider_detail_id`. When the order is created on another account than the page loaded, the browser reloads the PayPal SDK once with the new `public_key`.

---

## S. Stripe: Ready

| Step | Route | Fields |
| --- | --- | --- |
| Intent | `POST /payment/first-sale/payments/initiate`, `payment_provider_slug: "stripe"` | `email`, `quiz_result_id`, pricing fields, `payment_method_type: ["card"]` |
| Expected back | | `client_secret`, `public_key`, `payment_provider_detail_id` (`payment_intent_id` optional) |
| Confirm | `POST /payment/first-sale/payments/confirm`, `payment_provider_slug: "stripe"` | `payment_intent_id` |

Requests to the backend:

- The API should check that the PaymentIntent's metadata names the same quiz result before recording it. The plugin already only confirms intents its own checkout created.
- **G1:** accept `payment_provider_detail_id` at confirm, or remember intent → account, so an admin switch between intent and confirm cannot leave a charge unrecorded.

## G. Solidgate: Ready, with one request

| Step | Route | Fields |
| --- | --- | --- |
| Intent | `POST /payment/first-sale/payments/initiate`, `payment_provider_slug: "solidgate"` | context fields |
| Expected back | | `merchantId`, `signature`, `paymentIntent`, `payment_provider_detail_id` |
| Confirm | `POST /payment/first-sale/payments/confirm`, `payment_provider_slug: "solidgate"` | `payment_obj` (Solidgate's success event, as today) |

**Request:** the API must read the order status from Solidgate (`/api/v1/status` by `order_id`) and must not treat `payment_obj` as proof of payment. Please confirm it does.

## X. Cross sale: Ready

`POST /payment/cross-sale/payments/confirm` with `quiz_result_id`, `user_on_iqbooster`, `prc_id`, `pricing_discount`, `ab_testing_price_category`, the same body the Core plugin sends. The charge runs on the first sale's saved method. There is no shared cross-sale route, so the plugin keeps this one.

---

## B. BridgerPay: Needed (routes exist on the Nexus branch `feature/evervault-bridgerpay-integration`, not on `main`)

The flow is documented and was verified against local Nexus in `nexus-payment-gateways/docs/payment-plugin-bridgerpay-v0.1.md`:

- Intent: `POST /payment/first-sale/payments/initiate`, `payment_provider_slug: "bridgerpay"`, with `bridgerpay_session` / `bridgerpay_mode` (R).
- Confirm: `POST /payment/first-sale/payments/confirm`, `payment_provider_slug: "bridgerpay"`: 409 while processing; the browser polls. A 409 with `data.code` `PAYMENT_ACCOUNT_INACTIVE` is not "processing": polling stops and the page checks the quiz result (R).
- `POST /payment/bridgerpay/first-sale/payments/charge-token`: BLOX. No shared version; the plugin keeps this route.

The per-gateway `/payment/bridgerpay/create-payment-intent` and `/payment/bridgerpay/first-sale/payments/confirm` no longer exist on that branch.

BridgerPay is **on** by default and takes its place in `payment_provider_details` like any other provider. On an API environment without these routes, the 404 at intent moves the checkout silently to the next provider.

Requests to the backend:

- Deploy the branch with the shared routes to the environments the sites use (R).
- Send BridgerPay entries (with `checkout_mode` and `public_key`) in `payment_provider_details`.

Open points B1–B5 are in the BridgerPay document. B2, a top-level 3DS redirect that leaves the page, needs a return handler, which is not built.

---

## E. Evervault: card and merchant id Ready; wallet payments (E2) and 3DS (E3) built, waiting for the API deploy

Evervault's own UI Components collect the payment: its card form, and its Apple Pay and Google Pay buttons (not a processor's wallet), so WordPress and the API only ever see Evervault ciphertext. Nothing in the plugin names a processor: the Evervault account decides which processors it uses and in which order, so processors added to that account later need no plugin change.

**One call (2026-11-26).** The browser sends the payment data once to the plugin (`POST …/checkouts/{token}/providers/evervault/pay`). WordPress makes one API call and answers the browser with the outcome. There is no confirm and no Stripe.js:

| | |
| --- | --- |
| Route | `POST /payment/first-sale/payments/initiate` (R): the per-gateway `/payment/evervault/*` routes are not used |
| Body | `payment_provider_slug: "evervault"`, `payment_provider_detail_id`, `email`, `quiz_result_id`, `user_on_iqbooster`, `prc_id`, `pricing_discount` (+ `ab_testing_price_category`, `customer_email` when set) and **one** of `card` / `card` + `wallet_type` / `wallet` (+ `three_ds_session_id` after 3DS, E3) |
| `card` | `{ number, cvc, exp_month, exp_year }`: number and CVC `ev:` ciphertext only (Nexus's own pattern), expiry month 1–12 and a 2- or 4-digit year; other keys are dropped before the call. Without `cvc` only with `wallet_type: "google_pay"` (E2) |
| `card_brand` | **Needs the backend (2026-12-16).** Optional, top level, with `card` only, on the payment **and** on `3ds-session`: the brand Evervault read from the number, lower case: `visa`, `mastercard`, `american-express` (Google Pay may say `amex`), `diners-club`, `discover`, `jcb`, `unionpay`, `maestro`, `rupay`, `elo`, `mir` … Pattern `^[a-z][a-z0-9_-]{1,29}$`; left out when Evervault does not know the card. It comes from the browser: a hint, not a proof. Until the schemas list it, the API answers 422 "card_brand is not allowed" and the plugin sends the same body once more without it. A wallet's token keeps `wallet.card.brand` |
| 200 | Paid: the confirm's answer (`redirect_page`, `cross_sale` …, plus `psp_name`, `processor_payment_provider_detail_id`). **A 200 without `redirect_page` is an unknown outcome**: the plugin answers the browser 504 `PAYMENT_RESULT_UNKNOWN` and checks the quiz result before anything else (guide v0.1 section 4) |
| 402 | Declined on every processor the API tried: `data.code` decides the failover (`PAYMENT_HARD_DECLINED` / `PAYMENT_BLOCKED` = stop; `PAYMENT_DECLINED_FUNDS` / `PAYMENT_3DS_FAILED` = the customer fixes it on the same form; others = next gateway), `data.decline_code` is passed on |
| 504 | `PAYMENT_RESULT_UNKNOWN`: never paid again before the quiz result was checked (the next Pay is held, the browser asks `/status`) |

**No time limit.** The API tries the account's processors in turn, so WordPress waits for the answer without a limit: cURL without timeout (WordPress itself cannot go below 1 s), `set_time_limit(0)`, and the request keeps going when the browser leaves (`ignore_user_abort`), so the outcome is recorded either way. The checkout stays locked meanwhile (30 min safety margin for a killed PHP process; released at once when the API answers, and at shutdown after a fatal error). The browser has no timer either: when its answer is lost (network, proxy), it asks `/status` every 5 s until the server knows. Proxies in front of WordPress or Nexus (Cloudflare 100 s, nginx `proxy_read_timeout`) can still cut a very long answer; the outcome is then read through `/status`. Optional limit: filter `cellon_payment_collection_evervault_timeout` (seconds, default 0).

Requests to the backend:

- **E1: `merchant_id` on `evervault` entries: done (2026-11-26).** The API sends it (`merchant_0353e9725a51` on the staging account), and the Evervault wallet button shows in the wallet slot next to PayPal. The `cellon_payment_collection_evervault_merchant_id` filter can still override it. Apple Pay also needs each domain registered with that Evervault merchant (and Evervault's `/.well-known/apple-developer-merchantid-domain-association` file served on it). Google Pay needs no registration. Both need HTTPS.
- **E2: wallet payments. Built in the plugin to the backend's "Google Pay through Evervault: funnel integration guide" v0.1 (2026-12-02); the API side is on the developer's local Nexus only (`feature/evervault-bridgerpay-integration`), not on staging or dev yet.** Evervault's `process(paymentMethod)` gives one of two results, and the plugin sends the matching body. Until the deploy, staging refuses both (422), nothing is charged, and the checkout moves on like a failed intent.
  - **Token branch** (a network token and its cryptogram: Apple Pay; Google Pay on Android with the card saved in Google Wallet). One initiate, no 3DS (the wallet authenticated the customer); the wallet sheet waits for the answer:

    ```json
    "wallet": {
      "type": "google_pay | apple_pay",
      "token_number": "ev:…",
      "expiry_month": 12,
      "expiry_year": 2028,
      "cryptogram": "ev:…",
      "eci": "02",
      "token_service_provider": "Google",
      "card": { "brand": "visa", "last_four": "1111" }
    }
    ```

    From Evervault: `token_number` = `token.number` (Apple Pay: `networkToken.number`), expiry = `token.expiry` (the year sent with 4 digits), `cryptogram`, `eci` (left out when empty), `token_service_provider` = `token.tokenServiceProvider`, else `"Google"` (Apple Pay: `"Apple"`), `card.brand` in lower case, `card.last_four` = `card.lastFour` (`card` left out when Evervault gives neither).
  - **Card branch** (Google Pay gave the card itself, no cryptogram: desktop and iPhone browsers, phones without the card in Google Wallet). `"card": { "number": "ev:…", "exp_month", "exp_year" }` plus `"wallet_type": "google_pay"`, **no CVC**, never inside `wallet` (guide section 6: 422). The Google Pay sheet closes first (the 3DS window cannot open over it); then, on the page, the same three steps as the card form (E3): `3ds-session` → the bank's window when `action-required` → initiate with `three_ds_session_id`.
  - **No confirm** for either branch: the initiate charges and records the sale. Same answers as the card (200 with `redirect_page` / 402 / 504 / `THREE_DS_*` / 422).
  - **Apple Pay: needs the backend to confirm.** The guide covers Google Pay only. Apple Pay always gives a token and a cryptogram, so the plugin sends the token-branch body with `type: "apple_pay"` and `token_service_provider` from Evervault, else `"Apple"`. If Nexus wants something else for Apple Pay, tell us.
  - **`email`:** the payer's email from the wallet's sheet (Google Pay `emailRequired`, Apple Pay `requestPayerDetails: ["email"]`). The guide's `wallet` has no email key, so the plugin sends it as the initiate's top-level **`customer_email`** (both branches, and on `3ds-session`), the field the shared initiate already takes. An address typed on the page wins, and it is left out when it equals `email`. Nexus treats it like any `customer_email`: the session is bound to it and it is saved on the customer after payment. If Nexus wants the wallet's email elsewhere, tell us.
  - **Cryptogram:** sent as Evervault gives it, never decrypted or changed: `ev:` ciphertext; an unencrypted base64 value is also passed on unchanged so that an Apple Pay payment never fails on the plugin's side because of its format.

  **Later charges without the customer (cross-sale, second split, renewals) are the backend's.** The page only takes the first sale. Save the wallet's payment method exactly as for an Evervault card today: the processor's saved method (`payment_method_id` + `gateway_customer_id`), set up for off-session use. The Offer page's cross-sale, the second split and every renewal then charge it as they charge a card. What the wallets give:
  - **Google Pay** in desktop and iPhone browsers gives the card itself (card branch), kept like the card form's card (no CVC). Android with the card in Google Wallet gives a token + cryptogram (token branch).
  - **Apple Pay** gives a token + cryptogram (token branch). The page asks for a one-off payment (no recurring payment request), so Apple returns a device token (DPAN), not a merchant token (MPAN). Whether a processor accepts a DPAN for later merchant-initiated charges is that processor's rule.
  - **Cryptogram:** it is for this payment only and is never stored. Later charges use the token number and expiry with the processor's stored-credential reference of this first charge.
- **E3: Evervault 3D Secure. Built in the plugin to "Evervault 3D Secure: funnel integration" v0.1 (2026-11-26); the API route is not on staging yet** (`3ds-session` answered 404 on 2026-11-26). For the card form, every Pay press:
  1. **Start 3D Secure.** `POST /payment/first-sale/payments/3ds-session` with the **same body** as the payment (`three_ds_profiling_id` is not sent yet). Nothing is charged.
     - `"three_ds": "skipped"` (any `reason`): the payment goes on without a session.
     - `"three_ds": "evervault"`: the plugin keeps `three_ds_session_id` with the checkout.
     - Refused (422 `VALIDATION_ERROR`, `PRICE_NOT_AVAILABLE`, `PAYMENT_ACCOUNT_REQUIRED` …): nothing charged; the card chain moves on (intent failure).
     - **No route (404 without `data.code`):** the plugin counts it as skipped (`ROUTE_NOT_AVAILABLE`), so card payments keep working until the route is deployed. The API's `EVERVAULT_3DS_ENABLED` switch decides everything else; it never needs a plugin release.
  2. **The bank's window**, only when `status` is `"action-required"`: `evervault.ui.threeDSecure(session_id)`, a modal, with the same Evervault instance as the card form. Whatever it ends with (success, failure, error), step 3: the server decides.
  3. **The charge.** `POST /payment/first-sale/payments/initiate` with the same body plus `three_ds_session_id`.
     - 402 `PAYMENT_3DS_FAILED`: the bank did not confirm (nothing charged). The customer sees "Your bank did not confirm the payment. Please try again." With `switch_on` `"soft"` (the default) the customer presses Pay again, which starts a new session; with `"fixable"` or `"all"` the next card gateway may try (rule 6: not a hard decline).
     - 409 `THREE_DS_NOT_FINISHED`, 422 `THREE_DS_SESSION_EXPIRED` / `_MISMATCH` / `_NOT_FOUND`: nothing charged and not a decline. The same form stays with "Your payment was not completed and you were not charged. Please press Pay again."; the next Pay starts again from step 1 with a new session. No automatic restart (one session per Pay press), never another gateway, and it does not use up a gateway switch (`CellonPC.decide` → `"again"`).
     - 504 `PAYMENT_RESULT_UNKNOWN`: never paid again automatically; the page asks the plugin's `/status` until it knows.

  **Sandbox test cards** (Evervault's 3DS page; any future expiry and CVC): `4242 4242 4242 4242` shows the bank's window; `4111 1101 1663 8870` pays with no window; `4111 1117 3897 3695` gives `PAYMENT_3DS_FAILED`. Only the cards on Evervault's 3DS test list give a known answer in its sandbox. A processor's sandbox may refuse another provider's test card.

  **Rules the plugin enforces:**
  - Pay stays disabled from step 1 until step 3 answers.
  - The card is read once, so the session's card is the one charged.
  - On the server, a payment may name only the session this checkout started last, for the same body (card, price fields, account), and only once. Anything else gets 422 `three_ds_session_mismatch` before any API call.
  - A wallet's token (Apple Pay; Google Pay token branch) skips the 3DS step: the wallet authenticated the payment. Google Pay's card branch takes it, after the sheet has closed (E2).
  - A `next_action` in a payment's answer is no longer used and is refused as "not available".

---

## A. Adyen: Sessions flow, as the Nexus guide v0.1 describes it (built in the plugin 2026-12-11)

The API is the backend's "Adyen checkout: funnel integration guide" v0.1 (IQTEST-1850, Nexus / Vault branch `IQTEST_1850_Adyen_integration`, not deployed yet). The plugin follows it: Adyen Web v6 (the Card, Apple Pay and Google Pay components) takes the payment in the page with a session Nexus opens. The plugin has no Adyen API key and no merchant account. This section lists what the plugin sends, and what it needs that the guide does not say yet (A7).

- **A1. Provider list entry.** `payment_provider_slug: "adyen"`, `payment_provider_detail_id`, `public_key` = the account's client key (the initiate's `clientKey` wins). The client key's **allowed origins** must list every site origin (`https://iqpro.ai`, staging, `https://iqpro.local` for local tests).
- **A2. Initiate, when the Adyen form loads** (R). The shared fields (`email`, `quiz_result_id`, `user_on_iqbooster`, `prc_id`, `pricing_discount`, `ab_testing_price_category` when set), `customer_email` when the page's email field already holds an address, **`return_url`** = the checkout page without query and fragment, **`shopper_locale`** = the page's Adyen locale (`ja-JP`, `en-US` …). The browser gets only `session { id, sessionData }`, `clientKey`, `environment`, `amount`, `countryCode`, `shopperLocale`, `google_pay_merchant_id`, `merchant_display_name`, `payment_provider_detail_id` and `apple_pay_recurring`. Any error: nothing charged, the chain moves on silently.
- **A3. The payment is Adyen Web's.** Apple Pay / Google Pay buttons on top, the card form below (**no cardholder name, no address**, no saved cards), paid with the page's Pay button. When the customer pays, Adyen gets **`shopperEmail`** = the typed address (card) or the wallet sheet's address (Adyen Web `beforeSubmit`; filter `cellon_payment_collection_adyen_shopper_email`).
- **A4. Confirm, from `onPaymentCompleted`** (R). `session_id`, `session_result`, the shared confirm fields (never `email`) and **`customer_email`**: the typed address for a card, the wallet's for Apple Pay / Google Pay; on dummy-email checkouts only. 200: the next page. Any error (409 `PAYMENT_PENDING` / `AMOUNT_MISMATCH`, 404 `PAYMENT_NOT_SUCCESSFUL` / `PAYMENT_NOT_FOUND`, timeout): the page asks the status (the quiz result) until it is paid or `verifyMaxMs` has passed, never a second payment first. After a 409 (not decided yet) the form then opens again with a message while the page keeps asking, so the customer may pay a second time. **Needed from Nexus:** when a payment is approved for an order that is already paid (the `AUTHORISATION` webhook of the first session), return the extra one. The plugin cannot see it.
- **A5. Refused, Cancelled, Error** (`onPaymentFailed`). Adyen gives the page no reason (Adyen Web passes on only `resultCode`, `sessionResult` …). After a `Refused` the page sends the confirm of A4 once, with that result's `session_id` and `session_result` (no `customer_email`), and reads the reason in the error's **`data.code`** (R):

  | `data.code` | Next gateway? | The page says |
  |---|---|---|
  | `PAYMENT_NOT_SUCCESSFUL` | yes | the next form, "Your payment was not approved. Please try again or use another card." (`next_gateway`) |
  | `PAYMENT_CARD_DATA_INVALID` | no | "Your payment was declined. Please check your card details and try again." (message key `card_data`) |
  | `PAYMENT_DECLINED_FUNDS` | no | "Your payment was declined. Please use another card." (`other_card`) |
  | `PAYMENT_3DS_FAILED` | no | "Your bank did not confirm the payment. Please try again." (`three_ds_failed`) |
  | `PAYMENT_HARD_DECLINED`, `PAYMENT_BLOCKED` | never, also not after a later refusal on this page | "Your payment was declined. Please use another card." (`other_card`) |
  | `PAYMENT_DECLINED` (reason not known) | no | "Your payment was declined. Please check your card details or use another card." (`retry_same`) |

  The error also carries **`data.decline_code`** (Adyen's `refusalReasonCode`, e.g. `"24"`) and **`data.decline_reason`** (its `refusalReason`, e.g. `"CVC Declined"`). Only `data.code` decides. The plugin passes `decline_code` to the page, as for Evervault, and writes both to its log (debug on); the words never go to the page ("FRAUD" is not for the customer). What the dev API answered on 2026-12-17 (HTTP 404 each time):

  | `data.code` | Adyen's `decline_code` and `decline_reason` |
  |---|---|
  | `PAYMENT_NOT_SUCCESSFUL` | 2 Refused, 3 Referral (call your bank), 9 Issuer Unavailable, 10 Not supported, 15 Cancelled, 16 Shopper Cancelled, 18 Pin tries exceeded, 23 Transaction Not Permitted, 25 Restricted Card, 27 Declined Non Generic, 32 AVS Declined |
  | `PAYMENT_CARD_DATA_INVALID` | 6 Expired Card, 8 Invalid Card Number, 24 CVC Declined |
  | `PAYMENT_DECLINED_FUNDS` | 12 Not enough balance, 28 Withdrawal amount exceeded, 29 Withdrawal count exceeded |
  | `PAYMENT_3DS_FAILED` | 11 3D Not Authenticated, 38 Authentication required, 39 RReq not received from DS, 42 3DS Authentication Error |
  | `PAYMENT_HARD_DECLINED` | 5 Blocked Card, 26 Revocation Of Auth, 31 Issuer Suspected Fraud, 46 Blocked by Adyen to prevent excessive retry fees |
  | `PAYMENT_BLOCKED` | 14 Acquirer Fraud, 20 FRAUD |
  | `PAYMENT_DECLINED` | none of these |

  2, 11 and 24 came from real test cards, the others from Adyen's test method (the card holder name; the live form has no such field).

  "No" keeps a fresh Adyen form (a new session). Any other code, an error, or no answer within 8 s (filter `cellon_payment_collection_refusal_timeout_seconds`; measured 2026-12-17: 1.3 s as a rule, up to 4.8 s) counts as `PAYMENT_NOT_SUCCESSFUL`. The question never holds up the next payment, whatever its answer. `Error` moves to the next card gateway without asking. The same holds after the bank's own 3-D Secure page (its challenge in the form or a wallet's slot, or a redirect back from it). With no gateway left a `Refused` without a reason keeps a fresh form (a new session) with "Your payment was declined. Please check your card details or use another card.", or "Your bank did not confirm the payment" after the bank's page. `Cancelled` (the bank's step was left) always stays on a fresh form with that second message.
- **A5b. No answer** (the connection drops after Pay, Adyen's server fails, or the confirm gets no answer). Adyen Web calls `onError` and then `onPaymentFailed` with the same error and no `resultCode`: not a refusal, Adyen may have taken the money. The page names the session to `/status` (`unanswered { provider, reference }`), the attempt becomes `unanswered` and that checkout takes no other payment (the page opens a new one, but tries Adyen again on the same session and confirms it here, see INTEGRATION §6). **The plugin relies on the `AUTHORISATION` webhook here:** Nexus must record the sale from it without our confirm (it does: the quiz result moved to `CROSS_SELL_OFFER_PAGE` 65 s after the payment on 2026-12-15). **It did not for three test orders on 2026-12-16** (quiz results 97108, 97110, 97114: Adyen answered `Authorised`, no confirm was sent, still `INITIAL_PAYMENT_PAGE` 6 to 20 minutes later), although 97084 was recorded after 62 s the same day: these customers have paid and get nothing. A second try on the same session is refused by Adyen, so it charges nothing. On another gateway the customer may pay again after 90 s, so a webhook that comes later can mean a second charge, which Nexus must return (A4). Nothing after 10 minutes: the payment counts as never made.
- **A6. Redirect** (some 3-D Secure, wallets): back to `return_url?sessionId=…&redirectResult=…`. The page finishes the session in Adyen Web with what the same tab saved when it opened it, then confirms as A4 on the checkout that opened it. Another tab or browser cannot: it waits for the webhook through the status check.
- **A7. Open with the backend** (the guide does not say):
  1. The `/sessions` request with `authenticationData.threeDSRequestData.nativeThreeDS: "preferred"`, so 3-D Secure stays in the page instead of the bank's page.
  2. Does Adyen use the `shopperEmail` sent at payment time instead of the session's (the placeholder, when the address was typed after the form loaded)? If not, the filter `cellon_payment_collection_adyen_reopen_on_email` (true) opens a new session with `customer_email` whenever the typed address changes (the card form reloads).
  3. `allowedPaymentMethods` on the session (the plugin also limits Adyen Web to `scheme`, `applepay`, `googlepay`: filter `cellon_payment_collection_adyen_methods`).
  4. `storePaymentMethodMode: "enabled"` (not `askForConsent`: no "save card" box), `shopperReference`, `recurringProcessingModel`; the stored card must be ready for the cross sale a few seconds after the first sale.
  5. `apple_pay_recurring` amounts: Apple Pay wants major units ("4.99" for USD); the guide's example is JPY, where both are the same.
  6. The session's lifetime (Adyen's default is 1 hour): a form opened earlier fails on Pay after that.
  7. The refusal reasons of A5 on live: on dev since 2026-12-17. Where the API still answers `PAYMENT_NOT_SUCCESSFUL` to everything, every Adyen refusal moves to the next gateway, also a wrong CVC, an expired card or a stolen one.
- **A8. Testing.** Adyen test cards on a test merchant account, the test client key's allowed origins with `https://iqpro.local`. Apple Pay needs a public HTTPS domain registered in Adyen with Adyen's file at `/.well-known/apple-developer-merchantid-domain-association` (a deploy on each live domain).

---

## Out of scope: BlueSnap, Tranzila

Not required now. Neither has a working flow on the sites today:

- their AJAX actions are registered nowhere;
- their JS files are missing;
- nothing records their sales in the API.

Entries with these slugs are skipped and never run. Their hard-coded credentials are still listed in SECURITY-FINDINGS.md, for rotation.

---

## O. Other flows not in the plugin yet

- **Subscription intent** (`/create-intent`, `setupFutureUsage: off_session` on the old Stripe pages): the API decides `setup_future_usage` on the intent it creates. When the API sets it, the site must pass `stripe.deferred.setupFutureUsage` only if it uses the deferred card form.
- **Stripe redirect methods** (`return_url` flows): not used by the current pages (cards and wallets only).
- **Split payments:** the API decides the charged amount; the plugin only shows `first_sale_first_split.amount` to Stripe's deferred form.
