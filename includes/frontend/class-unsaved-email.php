<?php
/**
 * Dummy-email checkouts: the typed address when the payment page left before it was saved.
 *
 * checkout.js saves the address (POST …/checkouts/<token>/email) once it knows the payment went through. When the
 * customer reloads or leaves before that, and the sale is recorded, the Core plugin sends them straight to the next
 * page and the address would be lost. So checkout.js keeps it in a cookie from Pay on ("<checkout token>|<email>", 2 h),
 * and this class saves it as the next page opens: before the Core plugin reads the quiz result (template_redirect, 10),
 * because the Offers page takes the customer's email from it.
 *
 * Payment_Orchestrator::collect_email() decides as for the browser: only the token's own order, only when it is paid.
 *
 * @package Cellon\PaymentCollection
 */

namespace Cellon\PaymentCollection\Frontend;

use Cellon\PaymentCollection\Checkout\Payment_Orchestrator;

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

final class Unsaved_Email {

	const COOKIE = 'cpc_unsaved_email';

	/** The pages after the payment page (keys of the Core plugin's page map). */
	const PAGES = [ 'CROSS_SELL_OFFER_PAGE', 'CUSTOMER_DETAILS_PAGE' ];

	/** @var Payment_Orchestrator */
	private $orchestrator;

	public function __construct( Payment_Orchestrator $orchestrator ) {
		$this->orchestrator = $orchestrator;
	}

	public function register(): void {
		add_action( 'template_redirect', [ $this, 'save' ], 1 );
	}

	public function save(): void {
		$kept = isset( $_COOKIE[ self::COOKIE ] ) && is_string( $_COOKIE[ self::COOKIE ] ) ? wp_unslash( $_COOKIE[ self::COOKIE ] ) : ''; // phpcs:ignore WordPress.Security.ValidatedSanitizedInput.InputNotSanitized -- checked by collect_email()
		if ( $kept === '' || ! self::after_payment_page() ) {
			return;
		}
		$parts = explode( '|', $kept, 2 );
		if ( ! preg_match( '/^[a-f0-9]{64}$/D', $parts[0] ) ) {
			self::forget();
			return;
		}
		$result = $this->orchestrator->collect_email( $parts[0], $parts[1] ?? '' );
		// Saved, or never possible (not an email, unknown checkout). Kept for the next page when the API did not answer
		if ( $result['status'] < 400 || in_array( $result['status'], [ 403, 410, 422 ], true ) ) {
			self::forget();
		}
	}

	/** The address is saved: nothing left to do for the next page. */
	public static function forget(): void {
		if ( isset( $_COOKIE[ self::COOKIE ] ) && ! headers_sent() ) {
			setcookie( self::COOKIE, '', [ 'expires' => 1, 'path' => '/', 'secure' => is_ssl(), 'samesite' => 'Lax' ] );
		}
		unset( $_COOKIE[ self::COOKIE ] );
	}

	private static function after_payment_page(): bool {
		$map = function_exists( 'cellonnexus' ) ? ( cellonnexus()->page_ids ?? [] ) : [];
		$ids = array_filter( array_map( 'intval', array_intersect_key( (array) $map, array_flip( self::PAGES ) ) ) );
		return $ids && is_page( array_values( $ids ) );
	}
}
