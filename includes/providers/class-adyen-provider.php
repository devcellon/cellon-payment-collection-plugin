<?php
/**
 * Adyen: card form from Adyen Web (v6 Card Component, Advanced flow); the API calls Adyen's /payments and
 * /payments/details. BACKEND-CONTRACTS.md section A (proposed: the Nexus side is not built yet).
 *
 * The card number, expiry and CVC are typed into Adyen's iframes and reach this site only encrypted (Adyen client-side
 * encryption). The page shows no cardholder name and no billing address. The plugin never calls Adyen itself: no API
 * key, no merchant account here. The browser needs only the account's client key (the provider list's public_key, a
 * public value) and, for a live account outside Europe, its live region (environment).
 *
 *   pay      POST /payment/first-sale/payments/initiate  { payment_provider_slug: "adyen", payment_provider_detail_id,
 *            email, quiz_result_id, user_on_iqbooster, prc_id, pricing_discount [, customer_email], payment_method
 *            (Adyen's encrypted card, type "scheme"), browser_info, [risk_data,] origin, return_url }
 *              → Adyen POST /payments (channel Web, native 3DS2: authenticationData.threeDSRequestData.nativeThreeDS
 *                "preferred", shopperEmail, shopperIP, recurring set-up for the cross sale …: the API's part)
 *   confirm  POST /payment/first-sale/payments/confirm   { payment_provider_slug: "adyen", payment_provider_detail_id,
 *            quiz_result_id, user_on_iqbooster, prc_id, pricing_discount, details { threeDSResult | redirectResult },
 *            [payment_data] }   → Adyen POST /payments/details
 * Both answer the same way (Payment_Orchestrator):
 *   200 + redirect_page              paid and recorded
 *   200 + action (+ result_code)     3D Secure first (IdentifyShopper / ChallengeShopper in the page, RedirectShopper to
 *                                    the bank): nothing recorded yet; the browser runs it, then confirms
 *   402 data.code                    declined (Refused): the shared decline kinds PAYMENT_DECLINED, PAYMENT_DECLINED_FUNDS,
 *                                    PAYMENT_HARD_DECLINED, PAYMENT_BLOCKED, PAYMENT_3DS_FAILED; data.decline_code
 *                                    "adyen_<refusalReasonCode>", data.refusal_reason Adyen's text
 *   504 / 5xx / 200 without either   outcome unknown: the checkout asks the server until it knows, never pays again first
 *   other 4xx                        refused before Adyen ran it: nothing charged
 *
 * 3D Secure: the API asks Adyen for native 3DS2, so the bank's check runs inside the card box (Adyen Web's threeDS2
 * fingerprint / challenge). Adyen may still send the customer to the bank's page (action type "redirect"): it comes
 * back to return_url, which carries this payment's reference (RETURN_PARAM), and the checkout that made it confirms it
 * (redirect_return(), checkout.js resume).
 *
 * @package Cellon\PaymentCollection
 */

namespace Cellon\PaymentCollection\Providers;

use Cellon\PaymentCollection\Checkout\Checkout_Context;

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

class Adyen_Provider extends Abstract_Provider implements One_Call_Provider, Action_Provider {

	/** Adyen Web version the page loads, with the SRI hashes of its files (same files on the test and live CDN). */
	const SDK_VERSION = '6.50.0';

	const SDK_INTEGRITY = [
		'js'  => 'sha384-XbFqKzudDhw+8t4xmTmiIww0eR50OLJdY/dfoYQWNCjP0gTfF5SXAtL0d4yyksTf',
		'css' => 'sha384-W9ao7/3YwByi7zD5s3TrezjobOhUUXydTfnzCSPynvloKMbSfQpf4KqAvcrBOtLo',
	];

	/** Query key of return_url naming the payment: the page finds its checkout by it after a redirect. */
	const RETURN_PARAM = 'cpc_adyen';

	const REFERENCE = '/^[a-f0-9]{32}$/';

	/**
	 * Adyen client-side encryption output ("adyenjs_0_1_25$…", or a JWE "eyJ…"): long, from a fixed alphabet, never a
	 * plain number, so a card number or a raw test value ("test_4111…") is never passed on as encrypted.
	 */
	const ENCRYPTED = '/^[A-Za-z0-9+\/=_.$|:-]{32,8000}$/';

	/** Actions a card payment can ask for. Anything else is a step this plugin cannot run (nothing charged yet). */
	const ACTIONS = [ 'threeDS2', 'redirect' ];

	/** Largest action / details passed on, in bytes of JSON. */
	const MAX_ACTION_BYTES = 32768;

	/** Card brands the form accepts unless the site says otherwise (cellon_payment_collection_adyen_brands). */
	const BRANDS = [ 'visa', 'mc', 'amex', 'jcb', 'diners', 'discover' ];

	/** Page language → Adyen Web locale. Adyen ships these; others get English with TEXTS on top. */
	const LOCALES = [
		'en' => 'en-US', 'ja' => 'ja-JP', 'ko' => 'ko-KR', 'zh' => 'zh-CN', 'zh-hans' => 'zh-CN', 'zh-cn' => 'zh-CN',
		'zh-tw' => 'zh-TW', 'zh-hant' => 'zh-TW', 'zh-hk' => 'zh-TW', 'de' => 'de-DE', 'fr' => 'fr-FR', 'es' => 'es-ES',
		'it' => 'it-IT', 'nl' => 'nl-NL', 'pt' => 'pt-BR', 'pl' => 'pl-PL', 'ru' => 'ru-RU', 'sv' => 'sv-SE',
		'da' => 'da-DK', 'fi' => 'fi-FI', 'no' => 'no-NO', 'cs' => 'cs-CZ', 'el' => 'el-GR', 'hu' => 'hu-HU',
		'ro' => 'ro-RO', 'ar' => 'ar', 'id' => 'id-ID', 'vi' => 'vi-VN',
	];

	/** The card form's texts in the site languages Adyen does not ship (Adyen Web translation keys). */
	const TEXTS = [
		'id-ID' => [
			'creditCard.cardNumber.label'            => 'Nomor kartu',
			'creditCard.expiryDate.label'            => 'Tanggal kedaluwarsa',
			'creditCard.securityCode.label'          => 'Kode keamanan',
			'creditCard.securityCode.label.optional' => 'Kode keamanan (opsional)',
			'cc.num.900'                             => 'Masukkan nomor kartu',
			'cc.num.901'                             => 'Masukkan nomor kartu lengkap',
			'cc.num.902'                             => 'Masukkan nomor kartu yang valid',
			'cc.dat.910'                             => 'Masukkan tanggal kedaluwarsa (BB/TT)',
			'cc.dat.911'                             => 'Masukkan tanggal kedaluwarsa lengkap (BB/TT)',
			'cc.dat.912'                             => 'Masukkan tanggal kedaluwarsa yang valid (BB/TT)',
			'cc.dat.913'                             => 'Masukkan tanggal kedaluwarsa yang valid (BB/TT)',
			'cc.cvc.920'                             => 'Masukkan kode keamanan (3 digit di belakang kartu)',
			'cc.cvc.920.amex'                        => 'Masukkan kode keamanan (4 digit di depan kartu)',
			'cc.cvc.921'                             => 'Masukkan kode keamanan lengkap (3 digit di belakang kartu)',
			'cc.cvc.921.amex'                        => 'Masukkan kode keamanan lengkap (4 digit di depan kartu)',
		],
		'vi-VN' => [
			'creditCard.cardNumber.label'            => 'Số thẻ',
			'creditCard.expiryDate.label'            => 'Ngày hết hạn',
			'creditCard.securityCode.label'          => 'Mã bảo mật',
			'creditCard.securityCode.label.optional' => 'Mã bảo mật (không bắt buộc)',
			'cc.num.900'                             => 'Nhập số thẻ',
			'cc.num.901'                             => 'Nhập đầy đủ số thẻ',
			'cc.num.902'                             => 'Nhập số thẻ hợp lệ',
			'cc.dat.910'                             => 'Nhập ngày hết hạn (MM/YY)',
			'cc.dat.911'                             => 'Nhập đầy đủ ngày hết hạn (MM/YY)',
			'cc.dat.912'                             => 'Nhập ngày hết hạn hợp lệ (MM/YY)',
			'cc.dat.913'                             => 'Nhập ngày hết hạn hợp lệ (MM/YY)',
			'cc.cvc.920'                             => 'Nhập mã bảo mật (3 chữ số ở mặt sau thẻ)',
			'cc.cvc.920.amex'                        => 'Nhập mã bảo mật (4 chữ số ở mặt trước thẻ)',
			'cc.cvc.921'                             => 'Nhập đầy đủ mã bảo mật (3 chữ số ở mặt sau thẻ)',
			'cc.cvc.921.amex'                        => 'Nhập đầy đủ mã bảo mật (4 chữ số ở mặt trước thẻ)',
		],
	];

	public function slug(): string {
		return 'adyen';
	}

	public function label(): string {
		return 'Adyen';
	}

	/** The payment (/payments), then, after a 3D Secure step, its confirm (/payments/details). */
	public function operations(): array {
		return [ 'pay', 'confirm' ];
	}

	/** What the browser may send with the payment (the context fields come from the session). */
	protected function intent_fields(): array {
		return [
			'payment_method' => [ 'type' => 'adyen_payment_method', 'required' => true ],
			// Required by Adyen for 3D Secure 2 in a browser: without it the payment cannot be authenticated
			'browser_info'   => [ 'type' => 'adyen_browser_info', 'required' => true ],
			// Adyen's device fingerprint (risk module), when the SDK made one
			'risk_data'      => [ 'type' => 'adyen_risk_data' ],
		];
	}

	/** What the browser may send after a 3D Secure step: the payment's reference and the step's result. */
	protected function confirm_fields(): array {
		return [
			'reference'    => [ 'type' => 'string', 'required' => true, 'max' => 32, 'pattern' => self::REFERENCE ],
			'details'      => [ 'type' => 'adyen_details', 'required' => true ],
			'payment_data' => [ 'type' => 'string', 'max' => 20000, 'pattern' => '/^[A-Za-z0-9+\/=_.-]+$/' ],
		];
	}

	/**
	 * The payment: the encrypted card, the browser's data for 3D Secure, the page's origin (Adyen's 3DS2 runs in it)
	 * and return_url, the page the bank sends the customer back to, with this payment's reference.
	 */
	public function build_intent_body( Checkout_Context $context, array $input, ?int $account_id ) {
		$body = parent::build_intent_body( $context, $input, $account_id );
		if ( is_wp_error( $body ) ) {
			return $body;
		}
		$body['origin']     = self::origin();
		$body['return_url'] = $this->return_url( $input['return_url'] ?? '', bin2hex( random_bytes( 16 ) ) );
		return $body;
	}

	/** The reference is the API's business only through return_url: it is not sent on its own. */
	public function build_confirm_body( Checkout_Context $context, array $input, ?int $account_id ) {
		$body = parent::build_confirm_body( $context, $input, $account_id );
		if ( is_wp_error( $body ) ) {
			return $body;
		}
		unset( $body['reference'] );
		return $body;
	}

	public function pay_reference( array $body ): ?string {
		$query = (string) wp_parse_url( (string) ( $body['return_url'] ?? '' ), PHP_URL_QUERY );
		parse_str( $query, $args );
		$reference = $args[ self::RETURN_PARAM ] ?? '';
		return is_string( $reference ) && preg_match( self::REFERENCE, $reference ) ? $reference : null;
	}

	public function confirm_reference( array $input ): ?string {
		$reference = $input['reference'] ?? '';
		return is_string( $reference ) && preg_match( self::REFERENCE, $reference ) ? $reference : null;
	}

	/** Adyen answers in seconds; a 3D Secure step is the browser's, not this call's. */
	public function pay_timeout(): int {
		/**
		 * Seconds WordPress waits for the API's answer to an Adyen payment. 0 = until it answers.
		 *
		 * @param int $seconds
		 */
		return max( 0, (int) apply_filters( 'cellon_payment_collection_adyen_timeout', 0 ) );
	}

	/**
	 * A 3D Secure step Adyen asked for: the action goes to the browser as Adyen sent it, with its result code. Paid
	 * (redirect_page) or no action: null. An action this plugin cannot run: WP_Error (nothing charged).
	 *
	 * @return array<string,mixed>|null|\WP_Error
	 */
	public function pay_action( array $data ) {
		$action = $data['action'] ?? null;
		if ( $action === null || $action === [] || ! empty( $data['redirect_page'] ) ) {
			return null;
		}
		$json = is_array( $action ) ? wp_json_encode( $action ) : false;
		$type = is_array( $action ) && is_string( $action['type'] ?? null ) ? $action['type'] : '';
		if ( $json === false || strlen( $json ) > self::MAX_ACTION_BYTES || ! in_array( $type, self::ACTIONS, true ) ) {
			return new \WP_Error( 'unsupported_next_action', __( 'Your payment could not be processed.', 'cellon-payment-collection' ), [ 'status' => 502 ] );
		}
		if ( $type === 'redirect' ) {
			$url = is_string( $action['url'] ?? null ) ? $action['url'] : '';
			if ( wp_parse_url( $url, PHP_URL_SCHEME ) !== 'https' ) {
				return new \WP_Error( 'unsupported_next_action', __( 'Your payment could not be processed.', 'cellon-payment-collection' ), [ 'status' => 502 ] );
			}
		}
		$code = $data['result_code'] ?? ( $data['resultCode'] ?? '' );
		$code = is_string( $code ) && preg_match( '/^[A-Za-z]{1,40}$/', $code ) ? $code : ( $type === 'redirect' ? 'RedirectShopper' : 'IdentifyShopper' );
		return [ 'adyen_action' => $action, 'result_code' => $code ];
	}

	/** Adyen's pspReference of a paid answer, for analytics (first_sale_fronted). */
	public function intent_reference( array $data ): ?string {
		foreach ( [ 'psp_reference', 'pspReference', 'transaction_id', 'charge_id' ] as $key ) {
			if ( isset( $data[ $key ] ) && is_scalar( $data[ $key ] ) && (string) $data[ $key ] !== '' ) {
				return (string) $data[ $key ];
			}
		}
		return null;
	}

	/**
	 * Back from the bank's page: ?cpc_adyen=<reference>&redirectResult=… (Adyen appends redirectResult to return_url).
	 * Without redirectResult the return cannot be confirmed: failed.
	 */
	public function redirect_return( array $query ): ?array {
		$reference = isset( $query[ self::RETURN_PARAM ] ) ? sanitize_text_field( wp_unslash( (string) $query[ self::RETURN_PARAM ] ) ) : '';
		if ( ! preg_match( self::REFERENCE, $reference ) ) {
			return null;
		}
		$result = isset( $query['redirectResult'] ) ? (string) wp_unslash( (string) $query['redirectResult'] ) : '';
		return $result !== '' ? [ 'reference' => $reference, 'status' => 'returned' ] : [ 'status' => 'failed' ];
	}

	/**
	 * Adyen Web setup: SDK version and hashes, environment ('' = from the client key: test_… → test, live_… → live),
	 * locale and country, and the Card Component: no name, no address, the site's look, 3DS2 window size.
	 */
	public function browser_options( array $env ): array {
		$lang    = (array) ( $env['lang'] ?? [] );
		$locale  = self::locale( (string) ( $lang['locale'] ?? '' ) );
		$country = strtoupper( (string) ( $env['country'] ?? '' ) );

		/**
		 * Adyen Web environment: '' (default: test for a test_ client key, live for a live_ one) or a live region
		 * (live-us, live-au, live-apse, live-in, live-nea) for a live account outside Europe. The provider list's
		 * `environment` wins.
		 *
		 * @param string $environment
		 * @param array  $env
		 */
		$environment = (string) apply_filters( 'cellon_payment_collection_adyen_environment', '', $env );

		$card = [
			'hasHolderName'          => false,
			'holderNameRequired'     => false,
			'billingAddressRequired' => false,
			'showBrandIcon'          => true,
			'autoFocus'              => true,
			/**
			 * Card brands the form accepts (Adyen tx variants). Must be enabled on the Adyen merchant account.
			 *
			 * @param string[] $brands
			 * @param array    $env
			 */
			'brands'                 => array_values( (array) apply_filters( 'cellon_payment_collection_adyen_brands', self::BRANDS, $env ) ),
			// 390 × 400 px (Adyen's default); checkout.css narrows it on small screens
			'challengeWindowSize'    => (string) apply_filters( 'cellon_payment_collection_adyen_challenge_window', '02', $env ),
			'placeholders'           => [
				'cardNumber'              => '1234 1234 1234 1234',
				'expiryDate'              => 'MM/YY',
				'securityCodeThreeDigits' => '123',
				'securityCodeFourDigits'  => '1234',
			],
			// Inside Adyen's iframes: only system fonts load there
			'styles'                 => [
				'base'        => [ 'color' => '#121212', 'fontSize' => '16px', 'fontFamily' => 'Helvetica, Arial, sans-serif' ],
				'placeholder' => [ 'color' => '#888888' ],
				'error'       => [ 'color' => '#eb1c26' ],
			],
		];

		$options = [
			'sdk'         => [ 'version' => self::SDK_VERSION, 'integrity' => self::SDK_INTEGRITY ],
			'environment' => preg_match( '/^(test|live(-[a-z]{2,4})?)$/', $environment ) ? $environment : '',
			'locale'      => $locale,
			'countryCode' => preg_match( '/^[A-Z]{2}$/', $country ) ? $country : 'US',
			'card'        => $card,
		];
		if ( isset( self::TEXTS[ $locale ] ) ) {
			$options['translations'] = [ $locale => self::TEXTS[ $locale ] ];
		}
		return $options;
	}

	/* ------------------------------------------------------------ payment data */

	/**
	 * @param mixed               $value
	 * @param array<string,mixed> $spec
	 * @return mixed|null
	 */
	protected function clean( $value, array $spec ) {
		switch ( $spec['type'] ?? '' ) {
			case 'adyen_payment_method':
				return self::payment_method( $value );
			case 'adyen_browser_info':
				return self::browser_info( $value );
			case 'adyen_risk_data':
				return is_array( $value ) && is_string( $value['clientData'] ?? null ) && preg_match( '/^[A-Za-z0-9+\/=_-]{1,20000}$/', $value['clientData'] )
					? [ 'clientData' => $value['clientData'] ] : null;
			case 'adyen_details':
				return self::details( $value );
		}
		return parent::clean( $value, $spec );
	}

	/**
	 * The Card Component's paymentMethod as Adyen takes it: type "scheme", the encrypted number, expiry month and
	 * year, the encrypted CVC (absent for brands without one), the detected brand and Adyen's checkoutAttemptId.
	 * Nothing else: no holder name (the form has none), never a plain card value.
	 *
	 * @param mixed $value
	 * @return array<string,string>|null
	 */
	private static function payment_method( $value ): ?array {
		if ( ! is_array( $value ) || ( $value['type'] ?? '' ) !== 'scheme' ) {
			return null;
		}
		$out = [ 'type' => 'scheme' ];
		foreach ( [ 'encryptedCardNumber', 'encryptedExpiryMonth', 'encryptedExpiryYear' ] as $key ) {
			if ( ! self::encrypted( $value[ $key ] ?? null ) ) {
				return null;
			}
			$out[ $key ] = $value[ $key ];
		}
		$cvc = $value['encryptedSecurityCode'] ?? null;
		if ( $cvc !== null && $cvc !== '' ) {
			if ( ! self::encrypted( $cvc ) ) {
				return null;
			}
			$out['encryptedSecurityCode'] = $cvc;
		}
		if ( is_string( $value['brand'] ?? null ) && preg_match( '/^[a-z0-9_]{1,40}$/', $value['brand'] ) ) {
			$out['brand'] = $value['brand'];
		}
		if ( is_string( $value['checkoutAttemptId'] ?? null ) && preg_match( '/^[A-Za-z0-9_.:-]{1,300}$/', $value['checkoutAttemptId'] ) ) {
			$out['checkoutAttemptId'] = $value['checkoutAttemptId'];
		}
		return $out;
	}

	/** @param mixed $value */
	private static function encrypted( $value ): bool {
		return is_string( $value ) && preg_match( self::ENCRYPTED, $value ) === 1 && ! preg_match( '/^[\d\s]+$/', $value );
	}

	/**
	 * Adyen's browserInfo (state.data.browserInfo): every field Adyen needs for 3D Secure 2 in a browser.
	 *
	 * @param mixed $value
	 * @return array<string,mixed>|null
	 */
	private static function browser_info( $value ): ?array {
		if ( ! is_array( $value ) ) {
			return null;
		}
		$out = [];
		foreach ( [ 'acceptHeader' => 512, 'language' => 35, 'userAgent' => 1024 ] as $key => $max ) {
			$text = is_string( $value[ $key ] ?? null ) ? trim( sanitize_text_field( $value[ $key ] ) ) : '';
			if ( $text === '' || strlen( $text ) > $max ) {
				return null;
			}
			$out[ $key ] = $text;
		}
		foreach ( [ 'colorDepth' => [ 1, 64 ], 'screenHeight' => [ 0, 100000 ], 'screenWidth' => [ 0, 100000 ], 'timeZoneOffset' => [ -1440, 1440 ] ] as $key => $range ) {
			$number = $value[ $key ] ?? null;
			if ( ! is_numeric( $number ) || (int) $number != $number || (int) $number < $range[0] || (int) $number > $range[1] ) { // phpcs:ignore Universal.Operators.StrictComparisons -- 24 and "24" alike
				return null;
			}
			$out[ $key ] = (int) $number;
		}
		$out['javaEnabled'] = ! empty( $value['javaEnabled'] ) && $value['javaEnabled'] !== 'false';
		return $out;
	}

	/**
	 * The 3D Secure step's result (state.data.details of onAdditionalDetails, or the redirect's redirectResult): a few
	 * short named strings, passed on as Adyen gave them.
	 *
	 * @param mixed $value
	 * @return array<string,string>|null
	 */
	private static function details( $value ): ?array {
		if ( ! is_array( $value ) || ! $value || count( $value ) > 5 ) {
			return null;
		}
		$out = [];
		foreach ( $value as $key => $item ) {
			if ( ! is_string( $key ) || ! preg_match( '/^[A-Za-z0-9_]{1,40}$/', $key ) || ! is_string( $item ) || $item === '' || strlen( $item ) > 20000
				|| ! preg_match( '/^[A-Za-z0-9+\/=_.%~!*:@$-]+$/', $item ) ) { // redirectResult has "!", threeDSResult is base64
				return null;
			}
			$out[ $key ] = $item;
		}
		return $out;
	}

	/** This site's origin (scheme://host[:port]), where Adyen's 3DS2 runs: Adyen needs it without a path. */
	private static function origin(): string {
		$parts = wp_parse_url( home_url() );
		$port  = isset( $parts['port'] ) ? ':' . (int) $parts['port'] : '';
		return ( $parts['scheme'] ?? 'https' ) . '://' . ( $parts['host'] ?? '' ) . $port;
	}

	/**
	 * The page the bank sends the customer back to: the checkout page the browser named (this site only, https on an
	 * https site), else the home page, with this payment's reference and without an earlier return's parameters.
	 *
	 * @param mixed $url
	 */
	private function return_url( $url, string $reference ): string {
		$page = home_url( '/' );
		if ( is_string( $url ) && $url !== '' && strlen( $url ) <= 900 ) {
			$clean = esc_url_raw( $url, [ 'https', 'http' ] );
			$parts = wp_parse_url( $clean );
			$host  = (string) wp_parse_url( home_url(), PHP_URL_HOST );
			if ( is_array( $parts ) && ! empty( $parts['host'] ) && strcasecmp( $parts['host'], $host ) === 0 && ! isset( $parts['user'] ) && ! isset( $parts['pass'] )
				&& ( ( $parts['scheme'] ?? '' ) === 'https' || ! is_ssl() ) ) {
				$page = $clean;
			}
		}
		$page = remove_query_arg( [ self::RETURN_PARAM, 'redirectResult' ], $page );
		return add_query_arg( self::RETURN_PARAM, $reference, $page );
	}

	/** Adyen Web locale for the page language ('' = English). */
	private static function locale( string $language ): string {
		$key = strtolower( str_replace( '_', '-', $language ) );
		if ( isset( self::LOCALES[ $key ] ) ) {
			return self::LOCALES[ $key ];
		}
		$short = substr( $key, 0, 2 );
		return self::LOCALES[ $short ] ?? 'en-US';
	}
}
