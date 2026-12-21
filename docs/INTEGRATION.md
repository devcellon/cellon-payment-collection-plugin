# Integration and migration

Same plugin zip on all three sites. Nothing in the Core plugin (`quiz-funnel-core` / `Cellon-Nexus-Core`) changes. Each site's theme changes only where you swap the payment block for the shortcode, and this plugin makes none of those edits.

1. [Build and package](#1-build-and-package)
2. [Configure (server only)](#2-configure-server-only)
3. [Install on each site](#3-install-on-each-site)
4. [The shortcode](#4-the-shortcode)
5. [Where the quiz result comes from](#5-where-the-quiz-result-comes-from)
6. [Provider sequence: 1 → 2 → 3](#6-provider-sequence-1--2--3)
7. [Site behaviour carried over from the themes](#7-site-behaviour-carried-over-from-the-themes)
8. [Migration without duplicate handlers](#8-migration-without-duplicate-handlers)
9. [Per-site page map](#9-per-site-page-map)
10. [How a payment runs](#10-how-a-payment-runs)
11. [Hooks reference](#11-hooks-reference)

---

## 1. Build and package

```powershell
cd D:\Nexus_Vault_frontend\cellon-payment-collection
powershell -ExecutionPolicy Bypass -File tools\package.ps1        # → dist\cellon-payment-collection-1.1.0.zip
```

There is no build step: the browser code is the plain JavaScript in `assets\js` (README "Browser code"). Upload the same zip to every site. Never edit a copy on one site; change this folder and repackage.

## 2. Configure (server only)

### On / off: Settings → Payment Collection

The plugin's only own setting. The checkout runs when **both** hold:

1. the plugin is active on the site (network-activated counts), and
2. **Use the plugin checkout** is On on the ACF options page **Settings → Payment Collection** (needs Secure Custom Fields or ACF PRO; ACF free has no options pages).

Otherwise `cellon_payment_collection_enabled()` is false: templates run their old payment code, the shortcode renders nothing (admins see a note) and the legacy guards (§8) stay off. The switch is **Off after install** until an admin saves it On.

| Site | What the switch covers |
| --- | --- |
| iqpro (single site, WPML) | The whole site, or only the ticked **Languages** (none ticked = every language). |
| wwiqtest (multisite) | One switch per site of the network; ACF saves options per site. No language field without WPML. |
| wwpersonality (multisite + WPML) | One switch per site, each with its own WPML **Languages**. |

The page is language-neutral: ACF and ACFML normally save options-page values per WPML language (`options_ja`); this page saves one value (`cellon_payment_collection_enabled`, `cellon_payment_collection_languages`) whatever language the admin bar shows.

For themes:

```php
cellon_payment_collection_enabled();            // this site, current WPML language (call after init)
cellon_payment_collection_enabled( 'ja' );      // a given language
cellon_payment_collection_enabled_everywhere(); // every language: no page of the site still runs old payment code
```

Code override, e.g. an emergency kill switch in a mu-plugin: `add_filter( 'cellon_payment_collection_enabled', '__return_false' );` (arguments `$enabled, $language`, `$language` = `'*'` for every language).

The REST routes stay registered while the switch is off. They only serve checkout tokens a rendered page created, so a checkout opened before the switch went off can still finish.

### Everything else comes from quiz-funnel-core

Everything that is already configured in the **quiz-funnel-core** plugin is read from there, so it exists in one place only:

| What | Where it comes from |
| --- | --- |
| API URL | Core plugin settings: the selected environment (`cellonnexus_env`) and its URL (`cellonnexus_api_url_<env>`), with the Core plugin's own staging default. |
| API secret | Core plugin settings (`cellonnexus_api_secret`). Server-side only; never sent to the browser. |
| `x-host`, `ip_address`, User-Agent | The Core plugin's `Request_Helper`, so payment calls send exactly what its quiz-result calls send. The x-host is stored when the page renders and reused for every API call of that checkout (REST calls run outside the page's WPML language). |
| Redirect pages | The Core plugin's page map (`cellonnexus()->quiz->get_redirect_url()`, filter `quiz_funnel_redirect_page_ids`). See §4. |
| Provider keys | The API response for the quiz result (Stripe publishable key, PayPal client id, Solidgate merchant, BridgerPay key). |
| Languages | The template (§7). |

When the Core plugin is inactive or its secret is empty, the shortcode shows nothing to customers, and admins see a notice.

Rotate the API secret before production: it is in a source comment in all three Core plugins (SECURITY-FINDINGS S1).

The few switches that are not Core settings are code-only (`wp-config.php` or the theme's `functions.php`). Leave them out to get the defaults:

```php
define( 'CELLON_PAYMENT_SITE', 'wwiqtest' );        // iqpro | wwiqtest | wwpersonality; default: detected from the host
define( 'CELLON_PAYMENT_DEBUG', true );             // payment steps to the PHP error log (no tokens, card data or emails); staging only

// Only some providers (default: every registered provider; the API's list still decides per quiz result)
add_filter( 'cellon_payment_collection_enabled_providers', fn() => [ 'stripe', 'solidgate', 'paypal' ] );
// Retire old handlers (§8 step 4); default: none
add_filter( 'cellon_payment_collection_legacy_guards', fn() => [ 'paypal_checkout_api_payment' ] );
```

`CELLON_PAYMENT_SITE` is needed only on hosts whose name contains none of `iqpro`, `wwiqtest`, `personality`.

### API routes: always the shared first-sale routes

Every first-sale intent and confirm goes to the Nexus shared routes, for every gateway (Stripe, PayPal, Solidgate, BridgerPay, Evervault). There is no setting, and the plugin never calls the old per-gateway first-sale routes (`/payment/<gateway>/create-payment-intent`, PayPal's `create-order`, `/payment/<gateway>/first-sale/payments/confirm`):

- `POST /payment/first-sale/payments/initiate`
- `POST /payment/first-sale/payments/confirm`

The paths are relative to the Core plugin's API URL, which already ends in `/api/v1`. The body names the gateway in `payment_provider_slug` and the account in `payment_provider_detail_id` (a positive integer, or `null` for the site's generic account). Nexus checks the body against that gateway's schema; a key the schema does not list gets 422 `VALIDATION_ERROR`. It then checks the account:

| Answer | Meaning | At intent (nothing charged) | At confirm |
| --- | --- | --- | --- |
| 422 `INVALID_PAYMENT_ACCOUNT` | The account is not this gateway's. | Failed intent: the checkout moves on to the next provider. | Unclear outcome: the attempt is held, the page checks the quiz result, and the checkout takes no other payment unless the check finds the sale. |
| 409 `PAYMENT_ACCOUNT_INACTIVE` | The account was turned off since the page loaded. | Same as above. | Same as above. BridgerPay stops polling at once (a plain 409 still means "processing"). |
| 422, no code, "Payment provider not supported on this route" | Unknown slug. | Failed intent. | Rejected. |

These routes have no shared version and keep their own path: the cross sale (`/payment/cross-sale/payments/confirm`), the quiz-result check (`/questions/results`), BridgerPay BLOX (`/payment/bridgerpay/first-sale/payments/charge-token`) and Evervault 3D Secure (`/payment/first-sale/payments/3ds-session`).

> **Release warning.** The shared routes exist only on the Nexus branch `feature/evervault-bridgerpay-integration` (added 2026-11-03, IQTEST-1753). They are not on `main` or in any tag yet (the latest is v3.0.70). An API environment still on `main` answers 404 on them: the plugin then skips every provider without an error, and the page shows no payment method. The plugin has no fallback to the old routes, so point a site only at an API that runs this branch (staging did on 2026-12-01), and release that Nexus version before production uses the plugin.

## 3. Install on each site

Repeat these steps on iqpro, then wwiqtest, then wwpersonality, staging first:

1. **Plugins → Add New → Upload Plugin** → `cellon-payment-collection-1.1.0.zip` → Activate. quiz-funnel-core must be active and configured (it already is on all three sites).
2. **Settings → Payment Collection** → Use the plugin checkout: On (on WPML sites, tick languages to limit it) → Save. On a multisite network, repeat on each site that should use it. No admin notice from Cellon Payment Collection then means the Core plugin's API settings were found.
3. Add the language helper to the theme (§7) if the site has languages.
4. Exclude the payment and checkout pages from page caching and the CDN. Every render carries its own checkout token. The plugin also sends `DONOTCACHEPAGE` and no-cache headers.
5. Migrate page by page (§8, §9).

## 4. The shortcode

```php
<?php echo do_shortcode( '[cellon_payment_checkout flow="first-sale"]' ); ?>
<?php echo do_shortcode( '[cellon_payment_checkout flow="cross-sale" accept_label="…" skip_label="…"]' ); ?>
```

It renders the **inner** payment block the templates have today: the `.payment-methods` content. That is the wallet button and PayPal row, "Or Pay with Card", the card form with the price and the orange button, and `#paymentResponse`. It uses the themes' class names and ids, so `style.css` and `css/newpayment_popup.css` keep styling it.

The wrapper around it stays in the template, whichever layout the page uses:

- **Payment page**, Quiz Payment on all three sites: an always-open dialog, `.pmp > .modal-dialog > .modal-content > #IQpaymentModal`, with the close button back to checkout and `.modal-backdrop`.
- **Checkout page**, the templates that embed the payment: the inline `#iq-report` section the page's buttons scroll to.

| Attribute | Default | Meaning |
| --- | --- | --- |
| `flow` | `first-sale` | `first-sale`, or `cross-sale` (offer accept / skip; the API charges the first sale's saved method). |
| `direct` | `show` | `hide` drops the direct providers (PayPal). |
| `pay_label` | ACF `get_result_button__label` | Stripe / BLOX / Evervault pay button. Solidgate and PayPal render their own buttons. |
| `pay_class` | `orange-btn big float-right` | Classes of the pay button. |
| `processing_label` | ACF `processing` | Pay button text while paying. |
| `price` | `1` | Shows the price line in `.pprice`: `first_sale_price_label`, or `first_and_cross_sale_price_label` when `cross_sale_compulsory`. A site changes its markup with the `cellon_payment_collection_price_html` filter (§11). |
| `separator` | `Or Pay with Card` (translated, §7) | Line between the express row and the card form. |
| `card_reveal` | empty | Label of a button (`.credit-btn .btn-green`) that replaces the separator and opens the card form. The form (`#paymentFrm.cpc-card` with theme ids) stays closed until then; the express row hides while it is open, and shows again above the open form once a card payment failed (PayPal and the wallets stay offered next to the card form). The checkout pages of wwpersonality's JP / KO templates use it. |
| `card_back`, `card_back_icon` | empty | With `card_reveal`: text and image URL of the link (`.back-btn`) that closes the card form again. |
| `express_layout` | `row` | Wallets (Google Pay / Apple Pay) and PayPal. `row`: side by side, one per row when there is no room for two, a single button full width, two wallets each full width, one under the other, with PayPal under them. `stack`: every button a full-width row. The plugin lays this row out itself, whatever the theme's old `#gpay_btn` / `#paypal-button-container` CSS says. |
| `switch_on` | `soft` | Which declines move to the next provider (§6): `soft` only those another acquirer may approve. |
| `last_gateway` | `fail` | A decline on the last provider that would have moved on (§6) ends the checkout; `retry` keeps its form for another card (such a decline, or an API error after Pay). A card error the customer fixes on the form and a hard decline keep the form either way. |
| `max_switches` | empty | Switches after a **declined** payment. Empty: every card provider once (Stripe → BridgerPay → Solidgate), then `last_gateway` applies. `1`: one fallback only. A provider that fails to load is always skipped. |
| `switch_delay` | `1500` | ms the failed provider and its message stay visible before the next one mounts. |
| `theme_ids` | `1` | Use `#gpay_btn`, `#paypal-button-container` and `#paymentResponse`. Only the first checkout on a page gets them. |
| `locale`, `direction`, `solidgate_locale`, `payment_methods`, `email_error`, `collect_email` | | Language and email settings from the template (§7). |
| `class`, `accept_label`, `skip_label`, `show_skip` | | As named. |

When the shortcode is echoed from a template, call `cellon_payment_collection()->nocache();` before `get_header()`.

**Redirects** are not set on the shortcode. After a payment the customer goes to the API's `redirect_page` (`CROSS_SELL_OFFER_PAGE`, `CUSTOMER_DETAILS_PAGE`, `THANK_YOU_PAGE` …), resolved through the Core plugin's page map with `?qid=`, exactly as the Core plugin's own payment handlers do. A skipped or declined cross-sale goes to `CUSTOMER_DETAILS_PAGE`. A tag the map does not know reloads the checkout page, and the Core plugin's redirect controller forwards the customer. Where the page ids are set: on **wwiqtest** in the Core plugin's settings screen (the `qfc_redirect_*` options); on **iqpro** and **wwpersonality** in the Core plugin's code (363, 9989, the Offer Page template, 691, 370, 10), changeable with its `quiz_funnel_redirect_page_ids` filter. WPML gives each language its translated page.

## 5. Where the quiz result comes from

The plugin uses the installed **quiz-funnel-core** plugin, the same call the payment templates make:

```php
cellonnexus()->quiz->get_results( $qid );   // POST /questions/results
```

- **qid** is `?qid=`, or the session's quiz result.
- **Result storage:** the result is stored in `$_SESSION['quiz_result_data']`, as the templates do.
- **Calls per request:** one, shared by every shortcode on the page.
- **Fallbacks, in order:**
  1. `cellon_payment_checkout_context` filter: a theme returns the context array itself.
  2. The Core plugin call.
  3. `$_SESSION['quiz_result_data']`, only for the same qid.
  - `cellon_payment_collection_use_core_results` → `false` skips the Core plugin call.

From the result it takes:

| Field | Source |
| --- | --- |
| quiz result id, email, `payment_mode` | the quiz result |
| currency | `pricing_info.currency_code` |
| amount | `pricing_info.transactions.first_sale_first_split.amount`, else `first_sale.amount` |
| price labels | `pricing_info` |
| pricing fields | `$_SESSION['prc_id']`, `['mdid']`, `['ab_testing_price_category']` |
| A/B price plans | the categories of `pricing_info.price_list[*].ab_testing_price_category` |
| provider lists | `payment_provider_details` (sequence) and `direct_payment_provider_details` (or `fixed_payment_provider_details`), from the quiz result or `pricing_info` |

Without either provider list, the legacy `payment_gateways` names are used: SolidGate if listed, else Stripe.

### Pricing fields on every API call

Every first-sale intent, confirm, BLOX charge-token and the plugin's cross sale carry the same fields the Core
plugin's payment handlers send: `quiz_result_id`, `user_on_iqbooster`, `prc_id`, `pricing_discount: { mdid }`,
and `ab_testing_price_category` when a plan other than the default is chosen (key left out for `''`, as the Core
plugin does).

**Multi-plan pages** (wwiqtest `quiz-checkout-v3.php`: trial plan and "Regular price" plan from `price_list`):

- **Where the choice comes from:** when an intent starts, the browser reads the page's
  `input[name="ab_testing_price_category"]` (the template's hidden `#plan_type_field`; a radio group works too).
  `''` is the trial / default plan. Another selector: `priceCategoryField` in the checkout config.
- **What the server accepts:** `''` or a category of this quiz result's `price_list`. Anything else answers 422
  `Invalid payment data (ab_testing_price_category)` and never reaches the API.
- **Where it is kept:** on the checkout session, so the confirm, charge-token and cross sale name the same
  plan; the browser cannot change it on a confirm. It is also written to `$_SESSION['ab_testing_price_category']`,
  as the Core plugin's intent handlers do, so the Core plugin's cross sale, the customer email update
  (`PUT /customer/update-customer-email`, §7) and the Offers page price label use it.
- **Pages without the field** (iqpro): nothing is sent from the page; the session's category, if any, is used.
- **Timing per gateway:** Stripe (deferred) and PayPal create the intent on the Pay click, so the plan picked
  then is charged. Solidgate and BridgerPay create theirs when the form mounts: a plan switch afterwards needs
  the checkout to mount again. Stripe's card form and wallet sheet show `checkout.amount` from page load; a page
  that switches plans must also update that amount (not wired yet).

## 6. Provider sequence: 1 → 2 → 3

`payment_provider_details` is tried in `order`, lowest first. Only one provider is on screen at a time:

```
provider 1 ─ declined ─▶ provider 2 mounts in the same place ─ declined ─▶ provider 3 ─ declined ─▶ checkout ends with the message
     (a provider that cannot load is skipped: provider 1 ─ no load ─▶ provider 2 ─ no load ─▶ provider 3)
```

- **What moves to the next provider:** the SDK cannot load, the API refuses the intent, or the payment is declined with a decline another acquirer may approve (`switch_on="soft"`, the default; a declined Google Pay / Apple Pay payment counts like a card's). The customer re-enters the card on the next provider; the email typed in Stripe's field goes with it. Incomplete card fields are not a failure: the form marks them and the customer stays on it.
- **Which declines move on** (`CellonPC.decide` in `assets/js/core.js`, codes compared in lower case):
  - **Every gateway:** a restricted card and "call your bank" move on: `restricted_card` and `call_issuer` (Stripe), `4.03` and `3.05` (Solidgate), and the same codes in Evervault's `data.decline_code`, even when its `data.code` is `PAYMENT_HARD_DECLINED`. Adyen gives the page no reason (the API sends `PAYMENT_NOT_SUCCESSFUL` for both, so they move on too) and BridgerPay only a status, so there the rules below decide.
  - **Stripe:** only `do_not_honor`, `generic_decline`, `transaction_not_allowed`, `try_again_later`, `processing_error`. Every other Stripe decline stays on the same form ("Your payment was declined. Please check your card details or use another card."), e.g. `incorrect_cvc`, `invalid_number`, `expired_card`, `insufficient_funds`, `card_not_supported`.
  - **Adyen:** the result `Error`, and a `Refused` the API gives no reason for (`PAYMENT_NOT_SUCCESSFUL`, which the API also sends for a restricted card and "call your bank", or no answer within 8 s), also right after the bank's 3-D Secure page. Adyen tells the page only "Refused", so the page asks the API once why; wrong card data, not enough money, a failed 3-D Secure and a plain decline stay on the form, each with its own message, and a hard decline never moves on ([the table in contract A5](BACKEND-CONTRACTS.md)). `Cancelled` (the customer left the bank's page) stays. On the last gateway a `Refused` without a reason never ends the checkout: a fresh form stays with the same message as Stripe's.
  - **Solidgate, BridgerPay, Evervault:** every decline except the hard declines (stop) and the ones the customer fixes on the same form (`STOP` and `RETRY_SAME` in `core.js`), e.g. Solidgate `0.01` / `3.04`, BridgerPay `declined`, Evervault `PAYMENT_DECLINED`.
  - **Hard declines** (stolen, lost, fraud, do not try again; Evervault `PAYMENT_HARD_DECLINED` / `PAYMENT_BLOCKED`) never move on: the form stays with "Your payment was declined. Please contact your bank or use another card." and this checkout switches no more.
- **Every provider once** (`max_switches` empty, the default): a failed provider is never mounted again. After the last one the checkout ends with "Your payment could not be completed" (`last_gateway="fail"`), but only on a decline that would have moved on: a card error the customer fixes (e.g. Stripe `insufficient_funds`, `incorrect_cvc`) and a hard decline keep the last provider's form with their own message, as on every other provider, because another card may still pay. `max_switches="1"` restores the old single fallback; `last_gateway="retry"` keeps the last provider's form for another card, after a decline ("Your payment was declined…") and after an API error on Pay ("Your payment could not be processed…").
- **Silent or told:** a provider that fails while loading, before the customer pressed Pay, is skipped without a message. An intent made on Pay (Stripe, Evervault) that the API refuses is part of the customer's payment: the next provider mounts with "We couldn’t process your payment due to a temporary connection issue. Please try again." (message key `not_processed`, every language: no bank saw the card), never under a leftover "Processing…". A decline that moves on says "Your payment was not approved. Please try again or use another card." (`next_gateway`) instead.
- **The failed provider's message stays for 1.5 s** (`switch_delay`) before the next one mounts. This replaces the themes' "Do Not Honor → Solidgate" cookie and page reload.
- **Exception: the outcome is unclear.** If the provider took the payment but the API did not answer, the chain never switches. The server checks with the API first, so a customer is never charged twice. A confirm whose connection dropped is first sent again by itself (4 times in about 15 s; it only records the payment already made, on every gateway). Then the customer sees "We are checking the status of your payment. Please do not pay again." with no buttons while the page asks the server every 5 s. Paid: the next page. Not paid (the server says so only after the 90 s wait, `_unknown_grace_seconds`), or still unknown after that wait plus 60 s: the page reloads, so a new checkout starts (the Core plugin sends a customer whose sale the API recorded to the next page). The form is then open with "We could not confirm your payment. Please try again." (message key `pending`); the Pay button keeps its own text. It is the same on every gateway, and it stays until a payment is recorded. The payment is kept in the browser for a day (`localStorage`, `cpc_payment_pending:<quiz result id>`). When the customer reloads within the first 90 s, the form is open but still says "do not pay again", until the 90 s are over or the server says it was not paid; Pay sends nothing before that (next points). The cross-sale offer asks and reloads the same way, without that message.
- **The bank has not decided yet** (a confirm the API answers with 409, e.g. Adyen "Received" → `PAYMENT_PENDING`, or the code `processing`). First the wait above. Not recorded by then: the page reloads and the form is open again with that message, also when the customer reloads during the wait. While the form is open the page asks about it every 5 s (every 30 s after 10 minutes) and goes to the next page once it is recorded. When the customer pays again, it is asked once more before anything is sent (at most 4 s; no answer: the payment goes on); a form that pays without our server (Solidgate, BridgerPay's widget, Stripe once its intent exists) has only the background check. **If the bank approves the first payment after the second one was made, both are charged:** only the API can return one ([A4](BACKEND-CONTRACTS.md)).
- **No answer from Adyen** (the connection drops after Pay): Adyen's script sends the payment from the browser, so Adyen may have the money while the server knows nothing. It is never read as a refusal: no switch to Stripe. For 15 s the form and the wallet buttons are greyed out with "We are checking the status of your payment. Please do not pay again."; then the page reloads and the form is open with that message (above). **The new try uses the same Adyen session**, kept in the browser for 50 minutes, and is confirmed on the checkout that opened it. Adyen takes one payment per session (tested 2026-12-16): the first one never arrived or was refused = the second one pays; the first one was taken = Adyen refuses the second (422, `errorCode` `14_0422`), nothing more is charged, and the page says "do not pay again" while it asks for the sale. **That case needs Adyen's webhook at Nexus** ([A5b](BACKEND-CONTRACTS.md)): the page goes on by itself once the sale is recorded; without it the form stays open but a new payment is held for 10 minutes (filter `cellon_payment_collection_unanswered_wait_seconds`). Another gateway's form (Stripe, PayPal), or a session that is over, waits for the first payment for 90 s (`cellon_payment_collection_unknown_grace_seconds`) before a new one goes out; a form that pays without our server (Solidgate, BridgerPay's widget) has only the background check. If the webhook comes later than that and the customer has paid again there, both are charged. A clear error from Adyen's API (4xx, e.g. 422 for a card it does not take, or a 500 with `errorType` `configuration`, e.g. 907 for a card not supported in this country) is a decline, not this. Adyen says it hides such details on live ("500 Internal Error"): there these cards are checked like a lost answer.
- **The browser's PHP session changed, or the checkout is gone (410 `checkout_expired`).** A checkout belongs to the PHP session that rendered it. New payments and the cross sale need that session; the steps that finish a payment already opened (confirm, status, saving the email) need only the checkout's token, so a replaced or cleared `PHPSESSID` cookie never loses a paid sale. If the server really has no such checkout any more (2 hours, `cellon_payment_collection_session_ttl`), an Adyen payment stays open in the browser: the page reloads and asks with its new checkout, which finds the recorded sale.
- **Evervault** is one provider of the chain like the others. Its payment is one API call that tries the processors of the Evervault account (no time limit, [contract E](BACKEND-CONTRACTS.md)); its 402 is the decline after all of them, and `data.code` decides as above (`PAYMENT_HARD_DECLINED` / `PAYMENT_BLOCKED` stop, `PAYMENT_DECLINED_FUNDS` / `PAYMENT_3DS_FAILED` stay on the form, other declines move on). A 3D Secure session the API could not use (`THREE_DS_NOT_FINISHED`, `THREE_DS_SESSION_*`) is not a failure of the provider: nothing was charged, the form stays with "…Please press Pay again." and no switch is used. A lost answer or `PAYMENT_RESULT_UNKNOWN` is an unclear outcome as above ("We are checking…", then the next page or a reload).
- **Direct providers (PayPal)** from `direct_payment_provider_details` sit next to the wallet button and load on their own; a PayPal failure does not affect the card chain. PayPal leaves the page only when it cannot load (no client id, not eligible). Once the buyer clicked it, a failure keeps the button for another try: an order the API refuses ("Your payment could not be completed…"), a declined payment, or a closed PayPal window. A card failure never removes PayPal, so the customer can always switch between another card and PayPal (with `card_reveal`, the express row is hidden while the card form is open; it comes back with the back link, and by itself as soon as a card payment fails).
- **One payment at a time:** while one box processes, the others are locked, and the server refuses a second payment as well.

`switch_on="soft"` (default) switches on the declines above only. `switch_on="fixable"` also switches on card errors the customer could fix (CVC, number, funds …) and keeps hard declines (stolen, lost, fraud) on the same provider; `switch_on="all"` switches on every decline. Card networks discourage sending a hard-declined card to another acquirer, and a card error gets the same answer from every acquirer, so keep `soft` unless there is a reason.

## 7. Site behaviour carried over from the themes

The plugin ports what the themes' `stripe-new.js` / `stripe_new.js`, `solidgate.js` and `paypal-*.js` do per site. Site-wide parts (email collection, labels, `first_sale_fronted`, Chargeblast) are in `includes/site/class-site-profile.php` (filter `cellon_payment_collection_site_profile`). What differs per provider (its look, its event names, Solidgate's `PaymentPage` gtag) is in that provider's class in `includes/providers/` (`browser_options()`, `site_events()`; filter `cellon_payment_collection_adapter_options` for the options).

### Languages: decided by the template

The plugin has no language rules. The template passes them on the shortcode, and the plugin only applies them:

| Attribute | Used for | Default |
| --- | --- | --- |
| `locale` | Stripe Elements language (`ja`, `zh-HK`, `zh-TW` …) | `auto` (browser language) |
| `direction` | `rtl` puts the Stripe and Solidgate card fields right to left | `ltr` |
| `solidgate_locale` | Solidgate form language (`ar-SA`; its language is the part before `-`) | Solidgate's own |
| `payment_methods` | Stripe methods next to the card (`card,alipay`). Alipay also sends the customer-IP mandate. | `card` |
| `email_error` | Message when the collected email is invalid | ACF `email_collection_error_msg`, else the built-in message for the language (below) |
| `collect_email` | `0` turns email collection off on that page, `1` forces it on | `auto`: collect when the quiz result has no real email |

Keep each site's rules in one theme helper and call it from every payment template. These helpers reproduce what the old scripts did:

```php
// iqpro — functions.php (WPML)
function iq_payment_language_atts( array $quiz_result_data ): array {
	$lang = defined( 'ICL_LANGUAGE_CODE' ) ? ICL_LANGUAGE_CODE : 'en';
	$map  = [ 'aben' => 'en', 'zh-hans' => 'zh', 'zh-hant' => 'zh-TW' ];
	$cny  = strtolower( $quiz_result_data['pricing_info']['currency_code'] ?? '' ) === 'cny';
	return [
		'locale'          => $map[ $lang ] ?? $lang,
		'payment_methods' => $cny && in_array( $lang, [ 'zh-hans', 'zh-hant' ], true ) ? 'card,alipay' : 'card',
	];
}

// wwiqtest — functions.php (multisite, one blog per language; map from stripe_new.js)
function iq_payment_language_atts( array $quiz_result_data = [] ): array {
	$blog    = get_current_blog_id();
	$locales = [ 2 => 'no', 10 => 'no', 3 => 'de', 11 => 'de', 6 => 'fr', 12 => 'fr', 5 => 'es', 20 => 'es',
		7 => 'pt', 19 => 'pt', 8 => 'it', 14 => 'pl', 26 => 'nl', 27 => 'id', 21 => 'zh', 15 => 'sv',
		22 => 'zh-HK', 24 => 'zh-HK', 25 => 'tr', 28 => 'tr', 23 => 'ar', 13 => 'ja', 16 => 'ja', 17 => 'ko', 18 => 'ko' ];
	return [
		'locale'           => $locales[ $blog ] ?? 'auto',
		'direction'        => $blog === 23 ? 'rtl' : 'ltr',
		'solidgate_locale' => $blog === 23 ? 'ar-SA' : '',
	];
}

// wwpersonality — inc/cellon-payment-collection.php (with the switch, the checkout pages' card layout and the
// Quiz Payment price line: see §9)
function iq_payment_language_atts(): array {
	if ( in_array( get_current_blog_id(), [ 2, 3 ], true ) ) {
		return [ 'locale' => 'ja' ];
	}
	$language = defined( 'ICL_LANGUAGE_CODE' ) ? ICL_LANGUAGE_CODE : '';
	return [ 'locale' => $language === 'ko' ? 'ko' : 'auto' ];
}
```

In each payment template:

```php
<?php echo cellon_payment_collection()->render( [ 'flow' => 'first-sale' ] + iq_payment_language_atts( $quiz_result_data ) ); ?>
```

**Email field texts in every language.** The invalid-email message and the field's placeholder are built in (`includes/site/class-email-texts.php`) for: en, no, de, fr, es, pt, it, pl, nl, id, tr, ja, vi, ko, sv, da, fi, ar, he, zh (Simplified), zh-TW (Traditional, also zh-HK), ru, uk, cs, el, hu, ro, hi, th, ms. The 13 messages from iqpro's `stripe-new.js` are kept word for word.

The language is the template's `locale`; with `auto` or none, the page's WPML language, else the WordPress site language (each wwiqtest blog has its own). WPML and WordPress codes are understood (`zh-hans`, `zh_HK`, `nb_NO`, `aben`, the themes' `se` for Swedish …); an unknown language gets English.

A page's ACF field `email_collection_error_msg` still wins over the built-in text, and the template's `email_error` wins over both. To add or change a language without a template change: `cellon_payment_collection_email_texts` filter.

**Customer messages and the separator.** The checkout's messages (declined, processing, unavailable, expired …) and "Or Pay with Card" are built in (`includes/site/class-message-texts.php`) for: ja, ko, zh (Simplified), id, vi, th, ms, the iqpro languages; English is the plugin's own text. Other languages show English until added there; the language is found as for the email field. A site changes any message with the `cellon_payment_collection_messages` filter, the separator with the `separator` attribute.

All sites: the billing country comes from the theme's `getVisitorCountry()` (default US), because the card form hides the country field.

Other texts come from the page's ACF fields:

- pay button and Solidgate submit: `get_result_button__label`
- processing text: `processing`
- card placeholder: `credit_card_placeholder`
- success text: `payment_successful_message`

### Email collection (dummy email)

**Collected in every language, on every site,** whenever the quiz result has no real email: the email is empty or the dummy `…_dummy@cellon.ai`. A template can switch it off for its page with `collect_email="0"`.

| Site | Before | Now |
| --- | --- | --- |
| iqpro, wwpersonality | `is_email_position_ab_test()`, which already returns true for all languages | same result: all languages |
| wwiqtest | only the Japanese blog (`iq_feature('jap_site')`) | all blogs and languages |

When collecting:

- **Stripe and BridgerPay BLOX:** an email field shows above the card form. It is validated before paying, with the message in the page's language, and sent to Stripe as the billing email.
- **Solidgate:** its own form always shows its email field, also when the customer typed an address on an earlier gateway. Solidgate hides the field when the order has an email, so the typed address is not sent with the Solidgate intent. The plugin reads the address from Solidgate's success event on the server.
- **After the API records the sale:**
  1. The `user_email` cookie is set (2 h).
  2. `Chargeblast.identify(email)` runs.
  3. The address goes to this plugin's `POST /wp-json/cellon-payment/v1/checkouts/{token}/email`. The server calls
     `PUT /customer/update-customer-email` itself (`includes/api/class-customer-api.php`) with the same body the
     Core plugin's `submit_email` sends: `quiz_result_id`, `email`, `variant_type` (cookie `wp_ab_visitor_variant`)
     and, on multi-plan pages, `ab_testing_price_category` (as wwiqtest's Core). It also sets
     `$_SESSION['user_submitted_email']`, as that handler does. The plugin no longer calls `submit_email`.
  4. Once the API saved it: `dataLayer` gets `autoEvent / funnel / email_insert`, and `analytics.track('email_submitted')` fires.
  5. Then the redirect runs, waiting at most 2.5 s for steps 3–4. A failed update never blocks the redirect.
- **The customer leaves or reloads before that** (the page never heard that the payment went through, and the Core plugin
  sends a paid order to the next page): from Pay on the address is also kept in the cookie `cpc_unsaved_email`
  (`<checkout token>|<email>`, 2 h). When the offers or customer details page opens, the server saves it first
  (`includes/frontend/class-unsaved-email.php`), so the offers page already has the right address. The cookie is removed
  once the address is saved; if the API does not answer, the next of these pages tries again. Only the API call is made
  here: no `email_insert`, `email_submitted` or Chargeblast.

  The server takes the quiz result from the checkout session (not from the browser), accepts the call only on a
  paid first-sale checkout that collects the email (a checkout that does not know it is paid asks the API first), and
  does not call the API twice for the same address.
  Hooks: `cellon_payment_collection_customer_email_body`, `cellon_payment_collection_customer_email_route`.

### Events

| Event | iqpro | wwiqtest | wwpersonality |
| --- | --- | --- | --- |
| `dataLayer` `stripe_payment` / `solidgate_payment` after the sale | ✓ | ✓ | ✓ |
| `dataLayer` `paypal_payment` | – | ✓ | ✓ |
| `dataLayer` `stripe_payment_failed` / `solidgate_payment_failed` (once per session, `paymentFailedRecorded`) | ✓ | ✓ | ✓ |
| `dataLayer` `paypal_payment_failed` (once per session) | – | ✓ | ✓ |
| `dataLayer` `first_sale_fronted` once per quiz (`localStorage first_sale_fronted_<qid>`; Stripe adds `payment_intent_id`) | – | ✓ | – |
| `analytics.track('first_sale', { amount: first_sale_usd_price }, 'custom')` | Stripe, PayPal | all | all |
| `gtag('event', 'PaymentPage')` on Solidgate submit, blogs 10 and 20 | ✓ | ✓ | ✓ |
| `do_action('ab_testing_main_total', …)` on the server (Core plugin parity, skipped for `ab_utm_source = Emails`) | – | ✓ | ✓ |
| BridgerPay (new): `bridgerpay_payment`, `bridgerpay_payment_failed` | ✓ | ✓ | ✓ |
| Evervault (new): `evervault_payment`, `evervault_payment_failed` (once per session), `first_sale` with `first_sale_usd_price`, server `ab_testing_main_total` | ✓ | ✓ | ✓ |

The theme's `.preload` overlay shows while a payment is recorded and before the redirect, as before. After the sale the browser goes to the page for the API's `redirect_page` tag, using the Core plugin's page map with `?qid=`, just like the old handlers.

### Provider look

- **Stripe:**
  - Payment Element: wallets hidden inside it, country hidden, `tabs` layout on iqpro, card first.
  - Elements are created before the intent: `mode: payment` with the amount, `setupFutureUsage: off_session`. This needs the Stripe `public_key` in `payment_provider_details` and an amount. Without them (legacy `payment_gateways`), the intent is created when the form mounts.
  - Apple Pay / Google Pay: Express Checkout in `#gpay_btn`, buttons 50 px on iqpro and 55 px on the others, with each site's layout. The sheet asks for the payer's email (`emailRequired`); Stripe keeps it on the payment method, and the page's email field never replaces it on a wallet payment. The plugin does not send it to the Cellon API: Nexus reads it from the gateway later (cron).
  - The theme font and colours.
- **Solidgate:**
  - Form parameters and styles as in each site's `solidgate.js`: no cardholder field, CVV hidden, orange submit button.
  - Apple Pay and Google Pay in `#gpay_btn` (Solidgate shows each where the device has it), with the class `solid_gpay` while Solidgate is active; both: each the full width, one under the other.
- **PayPal:** blue button, 50 px on iqpro and 55 px on the others; `disable-funding=credit,card,paylater,venmo`; `vault=true`.
- **BridgerPay:**
  - Checkout widget: `credit_card` only, light theme, "Pay" button.
  - BLOX: the site font and the card placeholder. Field labels, and the message under an empty or wrong field, in the page's language (every email language; others English).
  - BLOX wallets in `#gpay_btn`: Apple Pay and Google Pay (BridgerPay shows each where the device has it), each the full width, one under the other. A BridgerPay session carries one wallet, so each button has its own wallet session (two intents besides the card's), opened after the card session, one after the other.
- **Evervault** (Evervault's own UI Components only, so any processor behind the Evervault account works unchanged):
  - Card form (`clean` theme) with the page's Pay button and email field; labels and placeholders in ja, ko and en (others English). Incomplete fields are marked by the form and are not a payment attempt.
  - Apple Pay where the browser has it, else Google Pay: Evervault's button in the wallet slot (`#gpay_btn`), black, as tall as the PayPal button (55 px; iqpro 50 px). Needs HTTPS and the Evervault merchant (provider list `merchant_id`, which the API sends; the `cellon_payment_collection_evervault_merchant_id` filter overrides it); Apple Pay also a domain registered with that merchant. Without them only the card form shows. A one-off payment for the first sale: the cross-sale and renewals are charged later by the backend with the saved payment method. The sheet asks for the payer's email (Google Pay `emailRequired`, Apple Pay `requestPayerDetails`); it goes with the payment as `wallet.email` for the gateway side only, never to the Cellon customer (Nexus collects it later by cron).
  - No payment logic in the browser: Pay (or the wallet sheet) sends the encrypted card or wallet token once to `…/providers/evervault/pay`; WordPress makes the one API call ([contract E](BACKEND-CONTRACTS.md)).
  - 3D Secure (card form): each Pay first asks the API for a 3DS session (`…/providers/evervault/3ds-session`, nothing charged). When the bank asks, its window opens as Evervault's modal over the page, then the payment names the session. While the API's 3DS switch is off, or before the route is deployed, the payment goes on without a session ([contract E3](BACKEND-CONTRACTS.md)). The modal must show above the payment dialog: check it on any page that adds a full-screen overlay. Apple Pay / Google Pay pay without this step. Test with Evervault's 3DS sandbox cards: `4242 4242 4242 4242` opens the window. Only the cards on Evervault's 3DS test list give a known answer in its sandbox.
- **Adyen** (Adyen Web v6 components, Adyen's Sessions flow; [contract A](BACKEND-CONTRACTS.md), the API on Nexus branch `IQTEST_1850_Adyen_integration`, not deployed yet):
  - Apple Pay / Google Pay buttons in the page's wallet container (the express row, next to PayPal, where Stripe's wallets show; a page without one gets them above the card form). The card form alone in Adyen's box (Adyen's Card component, no method list): card number, expiry and CVC only, **no cardholder name, no billing address**, no saved cards. A theme's list markers (iqpro's check marks) and Adyen's "All fields are required" line are switched off there. The page's Pay button pays the card. On dummy-email checkouts the page's email field is required for the card; a wallet gives the address of its sheet. Adyen's own labels and errors in the page language (Adyen ships ja, ko, zh and the European languages; id and vi come from the plugin, other languages English). Fields 48 px with the site's borders; inside Adyen's iframes only system fonts load.
  - Adyen Web is pinned (`Adyen_Provider::SDK_VERSION`, 6.50.0) and loaded with SRI hashes from the plugin's own copy (`assets/vendor/adyen/<version>/`, MIT licence), at the same time as the session; Adyen's CDN, which has the same files for every region but is slow far from Europe, is only asked when the copy cannot be loaded. To upgrade, put `adyen.js` and `adyen.css` of the new version into that folder and change the version and both hashes together (`curl -s <file> | openssl dgst -sha384 -binary | openssl base64 -A`).
  - The Adyen session opens when the form loads (the intent); the client key and environment come with it. The client key's **allowed origins** in Adyen's Customer Area must list each site exactly as the browser sends it, scheme included (e.g. `https://iqpro.ai`, staging, `https://iqpro.local`; `http://iqpro.local` does not cover the https page), or Adyen answers 403 to the session setup (a CORS error in the console), the form never starts and the chain skips Adyen.
  - No payment logic in the browser: Adyen Web pays with the session (3D Secure inside the form when the bank asks); its `sessionResult` goes to `…/providers/adyen/confirm` and Nexus reads the result from Adyen itself. After a refusal the same confirm is asked once for the reason, which decides between a fresh Adyen form (a new session) and the next card gateway; when the customer left the bank's 3-D Secure page it is always a fresh Adyen form. The bank's 3-D Secure page shows as a popup over the page, for the card form and for Apple Pay / Google Pay (Adyen draws it in the card form's box or in that wallet's slot; that box goes into the browser's top layer, and the bank's page fills it: Adyen's size "05", at most 500 × 720 and never larger than the screen; filter `cellon_payment_collection_adyen_challenge_window` for the card's size). A redirect comes back with `?sessionId=…&redirectResult=…` and is finished on the checkout that opened the session, in the same tab.
  - Filters: `cellon_payment_collection_adyen_methods` (default `scheme`, `applepay`, `googlepay`), `cellon_payment_collection_adyen_shopper_email` (default true), `cellon_payment_collection_adyen_reopen_on_email` (default false), `cellon_payment_collection_adyen_apple_pay_recurring` (Apple Pay's subscription texts and management page; default: the theme's `subscription-cancelation` page), `cellon_payment_collection_adyen_challenge_window`.

### Back from a Stripe redirect

Alipay and some bank 3DS pages leave the page and come back with `?payment_intent=…&redirect_status=…`. The checkout that created that intent confirms it with the API. A failed redirect shows "Payment failed" and the form again, like `stripe-new.js` did.

## 8. Migration without duplicate handlers

Per page:

**Step 1. Swap the block behind a switch, so rollback is one line.** Wrap the old `.payment-methods` block, from the express row to the end of `#paymentResponse`, **and** the template's payment `<script>` block. Keep the `.pmp` / modal wrapper or the `#iq-report` section, the `.preload` overlay, the price title, `sub_disclaimer_message` and the timers outside.

```php
<?php $cpc = function_exists( 'cellon_payment_collection_enabled' ) && cellon_payment_collection_enabled() && apply_filters( 'site_use_cellon_payment_collection', true ); ?>

<?php if ( $cpc ) : ?>
    <?php echo do_shortcode( '[cellon_payment_checkout flow="first-sale"]' ); ?>
<?php else : ?>
    … old .payment-methods block …
<?php endif; ?>

…

<?php if ( ! $cpc ) : ?>
    … old <script> block: STRIPE_PUBLISHABLE_KEY, PAYPAL_*, merchant_key, Stripe / Solidgate / PayPal SDK tags,
      stripe_new.js / stripe-new.js, solidgate.js, paypal-*.js, gpay settings …
<?php endif; ?>
```

The PHP above the markup that creates the Solidgate intent (`create_solidgate_intent`) and picks the gateway (`$show_stripe` / `$show_solidgate` / `$show_paypal`) must also go inside `if ( ! $cpc )`. Otherwise the page creates an unused Solidgate intent on every view. Keep `get_results()`; the shortcode reuses its session.

**Step 2. Test on staging.** Run Stripe and Solidgate test cards and a PayPal sandbox buyer. Check:

- success → the cross-sell page;
- a decline on provider 1 → provider 2 mounts;
- dummy-email collection on a Japanese page;
- the events, in GTM preview.

**Step 3. Remove the old block** once the page has run cleanly in production for a release.

**Step 4. Retire the old handlers** with the `cellon_payment_collection_legacy_guards` filter (§2), only after **every** page that used them is migrated:

| Guard | Retire when |
| --- | --- |
| `paypal_checkout_api_payment` | No page loads `paypal-checkout.js` / `paypal-subscription-checkout.js`. **First**: it forwards a browser-claimed `payment_status: "paid"`. |
| `stripe_payment_element_frm`, `stripe_payment_confirm` | No page loads `stripe-new.js` / `stripe_new.js`. |
| `solid_payment_sucess_frm` | No page loads `solidgate.js`. |
| `cross_sale_payment` | Every Offer Page uses `flow="cross-sale"`. |
| `/wp-json/paypal/v1/token` (iqpro) | iqpro's PayPal no longer uses `paypal-checkout.js`. As early as possible. |

`submit_email` (Core plugin) stays for the templates still on the old theme code (`google-pay.php`, `quiz-checkout-iq.php`, `new-checkout-payment.php`, the email form in `custom.js`). The plugin's checkout no longer uses it (§7).

**Step 5. Rotate the exposed credentials** ([SECURITY-FINDINGS.md](SECURITY-FINDINGS.md)).

Guards are active only while the plugin is On for **every** language of the site (`cellon_payment_collection_enabled_everywhere()`), because the old handlers have no language.

Rollback: **Settings → Payment Collection** → Off (per site; or untick a language). In code: `add_filter( 'site_use_cellon_payment_collection', '__return_false' );` in the theme, or `cellon_payment_collection_enabled` → false for the plugin. Either way the guards switch off with it.

## 9. Per-site page map

Line numbers are from the current files and shift as you edit.

### iqpro (`iqpro/theme/test_iq`)

| Page | Layout | Old payment markup | Old scripts | Shortcode |
| --- | --- | --- | --- | --- |
| `page-template/quiz-payment.php` (Quiz Payment, page 9989) | Payment page dialog (`.pmp` / `#IQpaymentModal`) | 200–252 | 279–430 | `flow="first-sale"` |
| `page-template/checkout-page-v2.php` (Checkout Page V2, aben; via Quiz Checkout) | Checkout page, inline | 556–611 | 786–909 | `flow="first-sale"` |
| `page-template/checkout-page-v2-jp.php` (Checkout Page V2, ja; via Quiz Checkout) | Checkout page, inline | 473–526 | 687–840 | `flow="first-sale"` |
| `page-template/offer.php` (Offer Page) | Cross sale | form 75–106 | 116–207 | `flow="cross-sale"` |
| `page-template/new-checkout-payment.php` (blog 20) | Legacy Tranzila / BlueSnap page | — | — | Not migrated. Retire the page. |

### wwiqtest (`wwiqtest/themes/test_iq`)

| Page | Layout | Old payment markup | Old scripts | Shortcode |
| --- | --- | --- | --- | --- |
| `page-template/quiz-payment.php` (Quiz Payment) | Payment page dialog | 269–346 | 360–567 | `flow="first-sale"` |
| `page-template/quiz-checkout-v2.php` (Quiz Checkout V2) | Checkout page, inline | 374–432 | 586–760 | `flow="first-sale"` |
| `page-template/quiz-checkout-v3.php` (Quiz Checkout V3) | Checkout page, inline, multi-plan | 600–692 / 697–756 | 913–1030 | `flow="first-sale"`; the plan picker's hidden `ab_testing_price_category` field is read on each intent (see section 5) |
| `page-template/quiz-checkout-jp.php` (Quiz Checkout JP) | Checkout page, inline | 527–615 | 875–1097 | `flow="first-sale"` |
| `page-template/quiz-checkout-abjap.php` (Quiz Checkout ABJAP) | Checkout page, inline | 782–851 | 1066–1180 | `flow="first-sale"` |
| `page-template/offer.php` (Offer Page) | Cross sale | form 161–226 | 254–367 | `flow="cross-sale"`, `show_skip="0"` when `cross_sale_compulsory` |

Migrate the checkout templates that are actually assigned to pages (Pages → Template column).

### wwpersonality (`wwpersonality/themes/test_iq`)

| Page | Layout | Old payment markup | Old scripts | Shortcode |
| --- | --- | --- | --- | --- |
| `template-parts/quiz-payment-gpay-applepay.php` (included by Quiz Payment; blog 1 en / ko, blogs 2–4) | Payment page dialog | Migrated | Migrated | `wwp_payment_checkout( [ 'separator' => 'Or Pay with Card' ] )`; price line "Total today: …" (en) / "총액: …" (ko) through `cellon_payment_collection_price_html` |
| `page-template/quiz-checkout-ko.php` (Quiz Checkout, WPML ko) | Checkout page, inline | Migrated | Migrated | `wwp_checkout_page_payment()`: `card_reveal` layout, Korean texts, no price next to the Pay button |
| `page-template/quiz-checkout-jp.php` (Quiz Checkout JP; blog 1 and blog 2) | Checkout page, inline | Migrated | Migrated | `wwp_checkout_page_payment()`: `card_reveal` layout, Japanese texts; Solidgate texts from the Quiz Payment page (9989), as before |
| `page-template/offer.php` (Offer Page) | Cross sale | form 83–116 | 123–221 | Not migrated: stays on the theme code. |

The theme's `inc/cellon-payment-collection.php` holds the switch (`wwp_payment_collection_active()`, `wwp_payment_collection_begin()` before `get_header()`), the language helper and these site settings. With the plugin off, every template runs its old code.

`quiz-checkout.php` (English) renders no payment: its `#paymentModal` popup is dead (its open button is commented out) and its button leads to Quiz Payment. `google-pay.php` and `braingym-quiz-payment.php` are assigned to no page locally and were not migrated.

## 10. How a payment runs

```
render    shortcode → quiz result (Core plugin get_results) → provider lists → site profile
          → checkout session stored server-side (token, context, x-host; 2 h) → markup + config

browser   provider 1 of the sequence mounts (and PayPal on its own)
 intent   POST /wp-json/cellon-payment/v1/checkouts/{token}/providers/{slug}/intent
          server: lock, provider listed for this quiz result, unclear earlier attempt settled first,
          body = server-side context + allow-listed provider fields → API POST /payment/first-sale/payments/initiate
 pay      the customer pays in the provider's SDK (Stripe, Solidgate form, PayPal approval, BridgerPay)
 confirm  POST …/providers/{slug}/confirm  → API POST /payment/first-sale/payments/confirm (PayPal: API captures) → paid
          → events, email (POST …/email → PUT /customer/update-customer-email), redirect to the API's redirect_page
 fail     next provider mounts in place (1 → 2 → 3), after 1.5 s
 unclear  never switch; POST …/status asks the API whether the sale was recorded
```

## 11. Hooks reference

| Hook | Type | Purpose |
| --- | --- | --- |
| `cellon_payment_collection_enabled` | filter | `( $enabled, $language )` override the Settings → Payment Collection switch (§2); `$language` `'*'` = every language. |
| `cellon_payment_checkout_context` | filter | Context array instead of the Core plugin result. |
| `cellon_payment_checkout_context_data` | filter | Adjust the context data (any source). |
| `cellon_payment_collection_use_core_results` | filter | `false` = do not call the Core plugin's `get_results()`. |
| `cellon_payment_collection_site_profile` | filter | Events, labels, email collection, provider environment per site (§7). |
| `cellon_payment_collection_adapter_options` | filter | Final browser options per provider, keyed by slug (each provider builds its own in `browser_options()`). |
| `cellon_payment_collection_stripe_email_element` | filter | `false` = Stripe uses the page's email field instead of its Contact Details Element. |
| `cellon_payment_collection_messages` | filter | Customer texts. |
| `cellon_payment_collection_price_html` | filter | `( $html, $label, $context )` markup of the price next to the pay button (post HTML). |
| `cellon_payment_collection_evervault_merchant_id` | filter | `( $merchant_id, $env )` Evervault merchant (`merchant_…`) for its Apple Pay / Google Pay. Default: the provider list's `merchant_id`. `''` = card form only. |
| `cellon_payment_collection_evervault_wallet_country` | filter | `( $country, $env )` country of the Apple Pay / Google Pay transaction (default: the checkout's). |
| `cellon_payment_collection_evervault_timeout` | filter | Seconds to wait for the API's answer to an Evervault payment; `0` (default) = until it answers. |
| `cellon_payment_collection_pay_lock_seconds` | filter | How long a one-call payment's checkout lock may look busy before it counts as left over from a killed PHP process (default 1800). Not a payment time limit. |
| `cellon_payment_collection_redirect_url` | filter | URL for a `redirect_page` tag. |
| `cellon_payment_collection_payment_succeeded` | action | `( $slug, $api_data, $context )` after the API recorded a sale. |
| `cellon_payment_collection_fire_ab_event` | filter | Fire `ab_testing_main_total`. |
| `cellon_payment_collection_provider_config` | action | Inspect or extend the provider lists. |
| `cellon_payment_collection_providers` | filter | Add or replace provider handlers (README "Adding a gateway"). |
| `cellon_payment_collection_payment_api` | filter | Swap the API adapter (a future API version). |
| `cellon_payment_collection_api_routes` | filter | The route map (`initiate`, `confirm`, `three_ds_session`, `cross_sale`, `quiz_result`). A provider's own step with no shared route (BridgerPay `charge_token`) comes from its `api_routes()`. |
| `cellon_payment_collection_enabled_providers`, `_legacy_guards`, `_api_timeout` | filter | Code-level switches (§2). The API URL, secret and headers have no hook here: they are the Core plugin's. |
| `cellon_payment_collection_api_headers` | filter | Headers of one API call (server only). |
| `cellon_payment_collection_is_paid`, `_unknown_grace_seconds`, `_max_intents` | filter | Status check, wait after an unclear outcome (90 s), intents per checkout (25). |
| `cellon_payment_collection_refusal_timeout_seconds` | filter | How long the API may take to say why Adyen refused a payment (8 s; the page itself waits 10 s). |
| `cellon_payment_collection_paypal_return_hosts`, `_same_origin` | filter | PayPal return hosts, REST origin check. |
