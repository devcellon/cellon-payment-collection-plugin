<?php
/**
 * Adyen: Adyen Web v6 components on Adyen's Sessions flow, as the Nexus guide "Adyen checkout: funnel integration guide"
 * (v0.1, IQTEST-1850) describes it. The plugin never calls Adyen and holds no Adyen key: Nexus opens the session, Adyen
 * Web takes the payment in the page (the card with 3-D Secure, Apple Pay, Google Pay; no cardholder name) and Nexus
 * reads the result from Adyen itself.
 *
 *   intent   POST /payment/first-sale/payments/initiate { payment_provider_slug: "adyen", payment_provider_detail_id,
 *            email, quiz_result_id, user_on_iqbooster, prc_id, pricing_discount [, ab_testing_price_category]
 *            [, customer_email], return_url, [shopper_locale] }
 *              → { session { id, sessionData }, clientKey, environment, amount, countryCode, shopperLocale,
 *                  google_pay_merchant_id, merchant_display_name, payment_provider_detail_id, apple_pay_recurring }
 *              400 ADYEN_SUBSCRIPTION_ENGINE_REQUIRED / 404 PRICE_NOT_FOUND: the checkout moves to the next provider
 *   confirm  POST /payment/first-sale/payments/confirm { payment_provider_slug, payment_provider_detail_id,
 *            quiz_result_id, user_on_iqbooster, prc_id, pricing_discount [, ab_testing_price_category], session_id,
 *            session_result [, customer_email] }   (never email: Nexus refuses it with 422)
 *              → 200 { redirect_page, cross_sale, first_sale_usd_price }: paid and recorded
 *              409 PAYMENT_PENDING (Adyen has not finished: its webhook records it) or AMOUNT_MISMATCH,
 *              404 PAYMENT_NOT_SUCCESSFUL / PAYMENT_NOT_FOUND / INVALID_QUIZ_RESULT: the checkout asks /status, never
 *              pays again first (Payment_Orchestrator::settle(), core.js decide: a confirm error is "verify")
 *   refused  The same confirm after Adyen refused the payment (the browser adds refused: true, not sent on): data.code
 *            says why, PAYMENT_CARD_DATA_INVALID / PAYMENT_DECLINED_FUNDS / PAYMENT_3DS_FAILED / PAYMENT_DECLINED /
 *            PAYMENT_HARD_DECLINED / PAYMENT_BLOCKED, or PAYMENT_NOT_SUCCESSFUL: the next provider (adyen.js, contract A5).
 *            With data.decline_code / data.decline_reason: Adyen's refusalReasonCode and refusalReason
 *
 * The email (dummy-email checkouts): for a card, the address typed in the page's email field; for Apple Pay / Google
 * Pay, the address of the wallet's sheet. It goes with the intent when the page has it then, to Adyen as shopperEmail
 * when the customer pays (adyen.js) and with the confirm as customer_email: Nexus saves it on the quiz result and the
 * cross sale sends it to Adyen.
 *
 * A redirect (some 3-D Secure, wallets) comes back to return_url with ?sessionId=…&redirectResult=…: the checkout that
 * opened the session finishes it in Adyen Web and confirms it (redirect_return(), adyen.js resume, checkout.js).
 *
 * @package Cellon\PaymentCollection
 */

namespace Cellon\PaymentCollection\Providers;

use Cellon\PaymentCollection\Checkout\Checkout_Context;

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

class Adyen_Provider extends Abstract_Provider {

	/**
	 * Adyen Web version the page loads, with the SRI hashes of its files (the same files on every Adyen CDN region). The
	 * page gets them from this plugin, assets/vendor/adyen/<version>/: Adyen's CDN is slow far from Europe.
	 */
	const SDK_VERSION = '6.50.0';

	const SDK_INTEGRITY = [
		'js'  => 'sha384-XbFqKzudDhw+8t4xmTmiIww0eR50OLJdY/dfoYQWNCjP0gTfF5SXAtL0d4yyksTf',
		'css' => 'sha384-W9ao7/3YwByi7zD5s3TrezjobOhUUXydTfnzCSPynvloKMbSfQpf4KqAvcrBOtLo',
	];

	/** An Adyen session id ("CS…"). */
	const SESSION_ID = '/^[A-Za-z0-9_-]{6,128}$/';

	/** Adyen's opaque session values (sessionData, sessionResult): passed on as Adyen Web gave them. */
	const OPAQUE = '/^[A-Za-z0-9+\/=_.!*~:@$%-]+$/';

	const MAX_OPAQUE = 32768;

	/** Adyen Web environments: test, live (Europe) and the live regions (live-us, live-au, live-apse, live-in, live-nea). */
	const ENVIRONMENT = '/^(test|live(-[a-z]{2,4})?)$/';

	/** An Adyen client key (public): test_… or live_…. */
	const CLIENT_KEY = '/^(test|live)_[A-Za-z0-9]{8,128}$/';

	/** Payment methods the page shows unless the site says otherwise (Adyen paymentMethod types). */
	const METHODS = [ 'scheme', 'applepay', 'googlepay' ];

	/** Apple Pay's recurring interval units. */
	const INTERVAL_UNITS = [ 'minute', 'hour', 'day', 'month', 'year' ];

	/** The page template of the theme's "cancel your subscription" page (Apple Pay's managementURL). */
	const MANAGEMENT_TEMPLATE = 'page-template/subscription-cancelation.php';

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
			'cc.num.903'                             => 'Masukkan merek kartu yang didukung',
			'cc.num.904'                             => 'Jenis kartu ini tidak didukung',
			'cc.dat.914'                             => 'Kartu akan segera kedaluwarsa',
			'creditCard.expiryDate.contextualText'   => 'Di bagian depan kartu, format BB/TT',
			'creditCard.securityCode.contextualText.3digits' => '3 digit di bagian belakang kartu',
			'creditCard.securityCode.contextualText.4digits' => '4 digit di bagian depan kartu',
			'creditCard.encryptedCardNumber.aria.iframeTitle'   => 'Nomor kartu',
			'creditCard.encryptedExpiryDate.aria.iframeTitle'   => 'Tanggal kedaluwarsa',
			'creditCard.encryptedSecurityCode.aria.iframeTitle' => 'Kode keamanan',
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
			'cc.num.903'                             => 'Nhập thẻ thuộc thương hiệu được hỗ trợ',
			'cc.num.904'                             => 'Loại thẻ này không được hỗ trợ',
			'cc.dat.914'                             => 'Thẻ sắp hết hạn',
			'creditCard.expiryDate.contextualText'   => 'Ở mặt trước thẻ, định dạng MM/YY',
			'creditCard.securityCode.contextualText.3digits' => '3 chữ số ở mặt sau thẻ',
			'creditCard.securityCode.contextualText.4digits' => '4 chữ số ở mặt trước thẻ',
			'creditCard.encryptedCardNumber.aria.iframeTitle'   => 'Số thẻ',
			'creditCard.encryptedExpiryDate.aria.iframeTitle'   => 'Ngày hết hạn',
			'creditCard.encryptedSecurityCode.aria.iframeTitle' => 'Mã bảo mật',
		],
	];

	public function slug(): string {
		return 'adyen';
	}

	public function label(): string {
		return 'Adyen';
	}

	/** What the browser may send to open the session (the context fields come from the checkout session). */
	protected function intent_fields(): array {
		return [
			// The checkout page, without its query: Adyen sends the customer back there after a redirect
			'return_url'     => [ 'type' => 'adyen_return_url', 'required' => true ],
			// Adyen Web's language (and Adyen's own pages'); left out = the site's language at Nexus
			'shopper_locale' => [ 'type' => 'enum', 'values' => array_values( array_unique( self::LOCALES ) ) ],
		];
	}

	/** What the browser may send once Adyen Web reports the payment completed. */
	protected function confirm_fields(): array {
		return [
			'session_id'     => [ 'type' => 'adyen_session_id', 'required' => true ],
			'session_result' => [ 'type' => 'adyen_opaque', 'required' => true ],
		];
	}

	/**
	 * The confirm carries the customer's address too (the Nexus guide's customer_email: the card's typed address or the
	 * wallet's), on checkouts that collect the email only: elsewhere the quiz result's own address stays.
	 */
	public function build_confirm_body( Checkout_Context $context, array $input, ?int $account_id ) {
		$body = parent::build_confirm_body( $context, $input, $account_id );
		if ( is_wp_error( $body ) ) {
			return $body;
		}
		$email = self::real_email( $input['customer_email'] ?? '' );
		if ( $email !== '' && ! empty( $context->site['collect_email'] ) && strcasecmp( $email, $context->email ) !== 0 ) {
			$body['customer_email'] = $email;
		}
		return $body;
	}

	/** The Adyen session the intent opened: its confirm and a redirect back name it. */
	public function intent_reference( array $data ): ?string {
		$id = is_array( $data['session'] ?? null ) ? ( $data['session']['id'] ?? null ) : null;
		return is_string( $id ) && preg_match( self::SESSION_ID, $id ) ? $id : null;
	}

	public function confirm_reference( array $input ): ?string {
		$id = $input['session_id'] ?? null;
		return is_string( $id ) && preg_match( self::SESSION_ID, $id ) ? $id : null;
	}

	/**
	 * What Adyen Web needs, checked: the session, the client key and environment (public), the amount and country, the
	 * wallets' merchant names and Apple Pay's recurring amounts and dates.
	 */
	public function browser_intent_data( array $data ): array {
		$out     = [];
		$session = is_array( $data['session'] ?? null ) ? $data['session'] : [];
		$id      = $session['id'] ?? null;
		if ( is_string( $id ) && preg_match( self::SESSION_ID, $id ) && self::opaque( $session['sessionData'] ?? null ) ) {
			$out['session'] = [ 'id' => $id, 'sessionData' => $session['sessionData'] ];
		}
		$patterns = [
			'clientKey'              => self::CLIENT_KEY,
			'environment'            => self::ENVIRONMENT,
			'countryCode'            => '/^[A-Z]{2}$/',
			'shopperLocale'          => '/^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,4})?$/',
			'google_pay_merchant_id' => '/^[A-Za-z0-9_-]{1,64}$/',
		];
		foreach ( $patterns as $key => $pattern ) {
			if ( is_string( $data[ $key ] ?? null ) && preg_match( $pattern, $data[ $key ] ) ) {
				$out[ $key ] = $data[ $key ];
			}
		}
		$amount = $data['amount'] ?? null;
		if ( is_array( $amount ) && is_numeric( $amount['value'] ?? null ) && is_string( $amount['currency'] ?? null ) && preg_match( '/^[A-Z]{3}$/', $amount['currency'] ) ) {
			$out['amount'] = [ 'value' => (int) $amount['value'], 'currency' => $amount['currency'] ];
		}
		$name = is_string( $data['merchant_display_name'] ?? null ) ? trim( sanitize_text_field( $data['merchant_display_name'] ) ) : '';
		if ( $name !== '' && strlen( $name ) <= 100 ) {
			$out['merchant_display_name'] = $name;
		}
		$recurring = self::apple_pay_recurring( $data['apple_pay_recurring'] ?? null );
		if ( $recurring !== null ) {
			$out['apple_pay_recurring'] = $recurring;
		}
		$account = $data['payment_provider_detail_id'] ?? null;
		if ( is_scalar( $account ) && preg_match( '/^\d{1,10}$/', (string) $account ) ) {
			$out['payment_provider_detail_id'] = (string) $account;
		}
		return $out;
	}

	/** The wallet's or the typed address the confirm carried (the server saves it on the customer after the sale). */
	public function collected_email( array $input ): string {
		return self::real_email( $input['customer_email'] ?? '' );
	}

	/**
	 * Back from a redirect: ?sessionId=<session>&redirectResult=… (Adyen adds both to return_url). The page finishes
	 * the session in Adyen Web, then confirms it on the checkout that opened it. Without redirectResult: failed.
	 */
	public function redirect_return( array $query ): ?array {
		$id = is_string( $query['sessionId'] ?? null ) ? sanitize_text_field( wp_unslash( $query['sessionId'] ) ) : '';
		if ( ! preg_match( self::SESSION_ID, $id ) || ! array_key_exists( 'redirectResult', $query ) ) {
			return null;
		}
		$result = is_string( $query['redirectResult'] ) ? wp_unslash( $query['redirectResult'] ) : '';
		return $result !== '' ? [ 'reference' => $id, 'status' => 'returned' ] : [ 'status' => 'failed' ];
	}

	/**
	 * Adyen Web setup: SDK version and hashes, locale (and texts Adyen does not ship), the payment methods the page
	 * shows, the card form (no name, no address, the site's look), the wallet container, Apple Pay's subscription
	 * texts, and the email rules.
	 */
	public function browser_options( array $env ): array {
		$lang   = (array) ( $env['lang'] ?? [] );
		$locale = self::locale( (string) ( $lang['locale'] ?? '' ) );
		$ids    = (array) ( $env['ids'] ?? [] );

		/**
		 * Payment methods the page shows (Adyen types), among those the Adyen account has: the card (scheme), Apple Pay,
		 * Google Pay. The card form shows in Adyen's box; the wallets as buttons in the page's wallet container (the
		 * express row, next to PayPal), or above the card form when the page has none.
		 *
		 * @param string[] $methods
		 * @param array    $env
		 */
		$methods = array_values( array_filter( (array) apply_filters( 'cellon_payment_collection_adyen_methods', self::METHODS, $env ), static function ( $type ) {
			return is_string( $type ) && preg_match( '/^[a-z0-9_]{1,40}$/', $type );
		} ) );

		$card = [
			'hasHolderName'          => false,
			'holderNameRequired'     => false,
			'billingAddressRequired' => false,
			'showBrandIcon'          => true,
			// The bank's 3-D Secure page, shown as a popup (as the wallets'): '05' = the page fills the popup's card,
			// which checkout.css sizes (at most 500 × 720, never larger than the screen), so no part of it is cut off.
			// A fixed size ('02' = Adyen's default 390 × 400, '03' = 500 × 600) cuts off a taller bank page
			'challengeWindowSize'    => (string) apply_filters( 'cellon_payment_collection_adyen_challenge_window', '05', $env ),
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

		/**
		 * Apple Pay's subscription sheet (when the initiate returns apple_pay_recurring): the funnel's own texts, in the
		 * page's language, and the page where the customer manages the subscription. Nexus sends only amounts and dates.
		 *
		 * @param array $texts paymentDescription, billingAgreement, trialLabel, regularLabel, managementURL
		 * @param array $env
		 */
		$recurring = (array) apply_filters( 'cellon_payment_collection_adyen_apple_pay_recurring', [
			'paymentDescription' => __( 'Subscription', 'cellon-payment-collection' ),
			'billingAgreement'   => '',
			'trialLabel'         => __( 'Trial', 'cellon-payment-collection' ),
			'regularLabel'       => __( 'Subscription', 'cellon-payment-collection' ),
			'managementURL'      => self::management_url(),
		], $env );
		$texts = [];
		foreach ( [ 'paymentDescription', 'billingAgreement', 'trialLabel', 'regularLabel' ] as $key ) {
			$texts[ $key ] = is_string( $recurring[ $key ] ?? null ) ? sanitize_text_field( $recurring[ $key ] ) : '';
		}
		$texts['managementURL'] = is_string( $recurring['managementURL'] ?? null ) ? esc_url_raw( $recurring['managementURL'], [ 'https', 'http' ] ) : '';

		$options = [
			'sdk'               => [ 'version' => self::SDK_VERSION, 'integrity' => self::SDK_INTEGRITY, 'url' => CELLON_PC_URL . 'assets/vendor/adyen/' . self::SDK_VERSION . '/' ],
			'locale'            => $locale,
			'methods'           => $methods,
			'card'              => $card,
			'applePayRecurring' => $texts,
			/**
			 * Adyen gets the customer's address (typed for a card, the wallet's) as shopperEmail when they pay: Visa and
			 * JCB want it for 3-D Secure. false: only the session's address (customer_email at the initiate).
			 *
			 * @param bool  $send
			 * @param array $env
			 */
			'shopperEmail'      => (bool) apply_filters( 'cellon_payment_collection_adyen_shopper_email', true, $env ),
			/**
			 * true: a new address in the page's email field opens a new session with it (customer_email at the initiate,
			 * the way the Nexus guide gives Adyen the address); the card form reloads then.
			 *
			 * @param bool  $reopen
			 * @param array $env
			 */
			'reopenOnEmail'     => (bool) apply_filters( 'cellon_payment_collection_adyen_reopen_on_email', false, $env ),
		];
		if ( ! empty( $ids['wallets'] ) ) {
			$options['wallets'] = [ 'containerId' => (string) $ids['wallets'] ];
		}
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
			case 'adyen_return_url':
				return self::return_url( $value );
			case 'adyen_session_id':
				return is_string( $value ) && preg_match( self::SESSION_ID, $value ) ? $value : null;
			case 'adyen_opaque':
				return self::opaque( $value ) ? $value : null;
		}
		return parent::clean( $value, $spec );
	}

	/** @param mixed $value */
	private static function opaque( $value ): bool {
		return is_string( $value ) && $value !== '' && strlen( $value ) <= self::MAX_OPAQUE && preg_match( self::OPAQUE, $value ) === 1;
	}

	/**
	 * The checkout page the browser named: this site only (https on an https site), without query and fragment (the
	 * Nexus guide: "without the query string"; Adyen adds sessionId and redirectResult to it). null = not usable.
	 *
	 * @param mixed $url
	 */
	private static function return_url( $url ): ?string {
		if ( ! is_string( $url ) || $url === '' || strlen( $url ) > 900 ) {
			return null;
		}
		$parts = wp_parse_url( esc_url_raw( $url, [ 'https', 'http' ] ) );
		$site  = wp_parse_url( home_url() );
		if ( ! is_array( $parts ) || empty( $parts['host'] ) || isset( $parts['user'] ) || isset( $parts['pass'] )
			|| strcasecmp( $parts['host'], (string) ( $site['host'] ?? '' ) ) !== 0 ) {
			return null;
		}
		$scheme = strtolower( (string) ( $parts['scheme'] ?? '' ) );
		if ( $scheme !== 'https' && ( $scheme !== 'http' || is_ssl() ) ) {
			return null;
		}
		$port = isset( $parts['port'] ) ? ':' . (int) $parts['port'] : '';
		return $scheme . '://' . strtolower( $parts['host'] ) . $port . ( $parts['path'] ?? '/' );
	}

	/**
	 * Apple Pay's recurring amounts and dates as the initiate gives them (null when this sale starts no subscription):
	 * regular { amount, start_date, interval_unit, interval_count } and an optional trial { amount, start_date }.
	 *
	 * @param mixed $value
	 * @return array<string,array<string,mixed>>|null
	 */
	private static function apple_pay_recurring( $value ): ?array {
		if ( ! is_array( $value ) || ! is_array( $value['regular'] ?? null ) ) {
			return null;
		}
		$amount = static function ( $item ) {
			return is_scalar( $item ) && preg_match( '/^\d{1,9}(\.\d{1,3})?$/', (string) $item ) ? (string) $item : null;
		};
		$date   = static function ( $item ) {
			return is_string( $item ) && preg_match( '/^\d{4}-\d{2}-\d{2}$/', $item ) ? $item : null;
		};
		$regular = $value['regular'];
		$count   = $regular['interval_count'] ?? null;
		$out     = [
			'regular' => [
				'amount'         => $amount( $regular['amount'] ?? null ),
				'start_date'     => $date( $regular['start_date'] ?? null ),
				'interval_unit'  => in_array( $regular['interval_unit'] ?? null, self::INTERVAL_UNITS, true ) ? $regular['interval_unit'] : null,
				'interval_count' => is_numeric( $count ) && (int) $count >= 1 && (int) $count <= 1000 ? (int) $count : null,
			],
		];
		if ( in_array( null, $out['regular'], true ) ) {
			return null;
		}
		$trial = is_array( $value['trial'] ?? null ) ? $value['trial'] : [];
		if ( $amount( $trial['amount'] ?? null ) !== null && $date( $trial['start_date'] ?? null ) !== null ) {
			$out['trial'] = [ 'amount' => $amount( $trial['amount'] ), 'start_date' => $trial['start_date'] ];
		}
		return $out;
	}

	/** The theme's "cancel your subscription" page, else the home page. */
	private static function management_url(): string {
		$ids = get_posts( [
			'post_type'   => 'page',
			'post_status' => 'publish',
			'numberposts' => 1,
			'fields'      => 'ids',
			'meta_key'    => '_wp_page_template', // phpcs:ignore WordPress.DB.SlowDBQuery -- one page, on render
			'meta_value'  => self::MANAGEMENT_TEMPLATE, // phpcs:ignore WordPress.DB.SlowDBQuery
		] );
		$url = $ids ? get_permalink( (int) $ids[0] ) : false;
		return is_string( $url ) && $url !== '' ? $url : home_url( '/' );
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
