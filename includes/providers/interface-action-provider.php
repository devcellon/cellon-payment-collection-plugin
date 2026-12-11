<?php
/**
 * A one-call provider (One_Call_Provider) whose payment may stop half-way for an action the provider's browser SDK
 * runs, e.g. Adyen: 3D Secure 2 in the page (fingerprint, challenge) or a redirect to the bank and back.
 *
 *   1. pay: the API answers paid, declined, unknown, or with an action (One_Call_Provider::pay_action()). Nothing is
 *      recorded yet with an action: the attempt waits as "charged".
 *   2. The browser SDK runs the action, then sends its result to confirm (the API's /payments/details), naming the
 *      payment's reference (Provider::confirm_reference()). The confirm is answered exactly like pay: paid, declined,
 *      unknown, or one more action.
 *   3. A redirect comes back to the page with the reference in the URL (Provider::redirect_return()); the checkout that
 *      made the payment is found by it, so pay_reference() is remembered before the API is called.
 *
 * @package Cellon\PaymentCollection
 */

namespace Cellon\PaymentCollection\Providers;

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

interface Action_Provider {

	/**
	 * The reference of this payment, chosen before the API call, that its confirm and its redirect return name.
	 * null = the payment has none (it can then neither be confirmed by reference nor resumed after a redirect).
	 *
	 * @param array<string,mixed> $body The payment's API body (build_intent_body()).
	 */
	public function pay_reference( array $body ): ?string;
}
