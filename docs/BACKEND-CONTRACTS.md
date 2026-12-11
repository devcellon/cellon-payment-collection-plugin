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

## A. Adyen: built in the plugin (2026-12-11), API side to build. Proposed contract: change it with the backend

**Choice: Adyen Web v6 Card Component, Advanced flow** (Nexus calls `/payments` and `/payments/details`). Not Drop-in: it draws its own list of methods and its own Pay button, which would duplicate the page's wallets / PayPal row and cannot take part in the card chain (one provider's form in the box, the next one on a decline). Not the Sessions flow: the browser would pay Adyen directly, Nexus would learn the outcome only from a webhook (no synchronous `redirect_page`, no refusal reason for the decline rules). With the Advanced flow every payment goes through WordPress and Nexus, like Evervault, and the answer says paid / declined (with the reason) / 3DS step at once.

The page collects **card number, expiry and CVC only: no cardholder name, no billing address**. The card reaches WordPress and Nexus only as Adyen's client-side-encrypted values; the plugin refuses anything that looks like a plain card value. The plugin has no Adyen API key and no merchant account: only the client key.

- **A1. Provider list entry.** `payment_provider_slug: "adyen"`, `payment_provider_detail_id`, **`public_key` = the account's client key** (`test_…` / `live_…`), optional **`environment`**: `test`, `live` (Europe), or the live region `live-us` / `live-au` / `live-apse` / `live-in` / `live-nea`. Without it: `test` for a `test_` key, `live` for a `live_` key. In Adyen's Customer Area the client key's **allowed origins** must list every site origin (`https://iqpro.ai`, staging, `https://iqpro.local` for local tests).
- **A2. Payment.** `POST /payment/first-sale/payments/initiate` (R):

  | Field | |
  | --- | --- |
  | `payment_provider_slug`, `payment_provider_detail_id`, `email`, `quiz_result_id`, `user_on_iqbooster`, `prc_id`, `pricing_discount` (+ `ab_testing_price_category`, `customer_email` when set) | as for every gateway |
  | `payment_method` | Adyen's `paymentMethod` as the Card Component gives it: `{ type: "scheme", encryptedCardNumber, encryptedExpiryMonth, encryptedExpiryYear, encryptedSecurityCode?, brand?, checkoutAttemptId? }`. Pass it to `/payments` unchanged |
  | `browser_info` | Adyen's `browserInfo` (acceptHeader, colorDepth, language, javaEnabled, screenHeight, screenWidth, userAgent, timeZoneOffset): required for 3DS2 in a browser |
  | `risk_data` | `{ clientData }`, Adyen's device fingerprint, when the SDK made one: send it as `riskData` |
  | `origin` | the page's origin (`https://iqpro.ai`): Adyen's 3DS2 runs in it; must be exact, no path |
  | `return_url` | the checkout page, with `cpc_adyen=<reference>` (the plugin's): where the bank sends the customer back. Send it unchanged as `returnUrl` |

  What only Nexus adds to `/payments` (Checkout API **v69 or later**, which Adyen Web v6 requires): `merchantAccount`, `amount` (its own price, minor units), `reference` (its merchant reference), `channel: "Web"`, `shopperInteraction: "Ecommerce"`, `authenticationData.threeDSRequestData.nativeThreeDS: "preferred"` (3DS2 in the page; without it every 3DS goes through a redirect), `shopperIP` (the `x-forwarded-for` / `ip_address` header), **`shopperEmail`**: `customer_email` when present, else `email` unless it is the funnel's dummy address (Visa needs an email or a phone for 3DS2), `shopperReference` (stable per customer) with `storePaymentMethod: true` and `recurringProcessingModel` (`Subscription` for renewals; see A5), and an `Idempotency-Key` header per attempt.

  Answers:

  | Adyen `resultCode` | Answer to WordPress |
  | --- | --- |
  | `Authorised` | **200 with `redirect_page`** after recording the sale; please add `psp_reference`. A 200 without `redirect_page` is an unknown outcome for the plugin (504 to the browser, then it checks the quiz result) |
  | `IdentifyShopper`, `ChallengeShopper`, `RedirectShopper` | **200 with `action`** = Adyen's `action` object unchanged, and `result_code`. Nothing recorded yet. Keep Adyen's `pspReference` / your reference with the quiz result so A3 can find it |
  | `Refused` | **402**: `data.code` = one of the shared decline kinds (A6), `data.decline_code` = `adyen_<refusalReasonCode>`, `data.refusal_reason` = Adyen's text |
  | `Cancelled` | 402 `PAYMENT_DECLINED` |
  | `Error`, `Pending`, `Received`, timeout | **504 `PAYMENT_RESULT_UNKNOWN`**: the plugin never lets the customer pay again before the quiz result says not paid; settle it from the webhook (A5) |
  | refused before Adyen ran (validation, account …) | 4xx as today (nothing charged; the chain moves on) |

- **A3. Result of the 3DS step.** `POST /payment/first-sale/payments/confirm` (R) with `payment_provider_slug`, `payment_provider_detail_id`, `quiz_result_id`, `user_on_iqbooster`, `prc_id`, `pricing_discount` and **`details`** = Adyen's `details` unchanged (`{ threeDSResult }` from the page, or `{ redirectResult }` after a redirect), plus `payment_data` when Adyen's action had `paymentData`. Nexus calls `/payments/details` with them and answers **exactly as A2**: paid (200 + `redirect_page`), one more action (a fingerprint can be followed by a challenge), 402 with the decline kind, or 504. After this step the plugin treats **every** answer other than paid, an action or a 402 as unknown (the customer already authenticated, so it never lets them pay again before the quiz result is checked).
- **A4. 3D Secure, who does what.** The plugin runs Adyen's actions with Adyen Web: the fingerprint in a hidden frame, the challenge in a modal over the page; a `redirect` action leaves the page and comes back to `return_url` with `redirectResult` added by Adyen, and the plugin sends it in A3. A customer who closes the challenge modal makes no further call: the payment stays unauthorised at Adyen and expires (nothing charged), and the form stays for another try. Nexus decides whether 3DS is asked for (Adyen's dynamic 3DS rules in the Customer Area, or `authenticationData.attemptAuthentication`).
- **A5. Cross sale, second split, renewals, webhooks: the backend's.** The page takes only the first sale. Store the card for later merchant-initiated charges: `shopperReference` + `storePaymentMethod: true` + `recurringProcessingModel` on the first `/payments`, and keep `additionalData.tokenization.storedPaymentMethodId` from the authorised answer (or the `RECURRING_CONTRACT` webhook). The Offer page's cross sale (`/payment/cross-sale/payments/confirm`) then charges that stored method (`shopperInteraction: "ContAuth"`). Subscribe to the `AUTHORISATION` webhook (HMAC-verified) to settle answers that were unknown (A2 `Pending` / timeout) so the plugin's status check finds the sale.
- **A6. Decline kinds** (`data.code` on a 402, as for Evervault; `CellonPC.decide` acts on them). Proposed mapping of Adyen's `refusalReasonCode`; the plugin applies the same mapping itself when `data.code` is only the generic `PAYMENT_DECLINED` and `decline_code` is `adyen_<code>`:

  | `data.code` | Adyen refusalReasonCode | The page does |
  | --- | --- | --- |
  | `PAYMENT_HARD_DECLINED` | 14 Acquirer Fraud, 20 FRAUD, 22 FRAUD-CANCELLED, 25 Restricted Card, 26 Revocation Of Auth, 31 Issuer Suspected Fraud | stop: "contact your bank or use another card", no other gateway |
  | `PAYMENT_BLOCKED` | 5 Blocked Card, 46 blocked to prevent excessive retry fees | stop |
  | `PAYMENT_DECLINED_FUNDS` | 12 Not enough balance, 28 / 29 withdrawal amount / count exceeded | same form |
  | `PAYMENT_3DS_FAILED` | 11 3D Not Authenticated, 38 Authentication required, 42 3DS Authentication Error | same form, "Your bank did not confirm the payment" |
  | `PAYMENT_DECLINED` + `decline_code` `adyen_6` / `adyen_8` / `adyen_24` | Expired Card, Invalid Card Number, CVC Declined | same form (the customer fixes the card) |
  | `PAYMENT_DECLINED` | everything else (2 Refused, 4 Acquirer Error, 9 Issuer Unavailable, 27 Declined Non Generic …) | next card gateway, if any |

- **A7. Testing.** Adyen test cards (Adyen's "Test card numbers" page, 3D Secure 2 section) on a test merchant account and a `test_` client key whose allowed origins include `https://iqpro.local`. Until the API serves the slug, a quiz result that lists `adyen` makes the payment fail as an intent (nothing charged) and the chain moves on.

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
