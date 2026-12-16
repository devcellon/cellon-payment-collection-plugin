<?php
/**
 * Evervault: card form, Apple Pay and Google Pay from Evervault's own UI Components; the API runs the payment in one call.
 *
 * The card number and CVC are typed into Evervault's iframe and reach this site only as `ev:` ciphertext; Apple Pay
 * and Google Pay give Evervault's encrypted network token and cryptogram (or, Google Pay's card branch, the encrypted
 * card without a CVC). Nothing here names a processor: the Evervault account behind payment_provider_detail_id decides
 * which processors it uses and in which order, so a processor added to that account later needs no change here.
 *
 * The payment is ONE call (Payment_Orchestrator::pay(), Payment_Api::pay()); there is no confirm for Evervault:
 *   POST /payment/first-sale/payments/initiate  { payment_provider_slug: "evervault", payment_provider_detail_id,
 *        email, quiz_result_id, user_on_iqbooster, prc_id, pricing_discount [, customer_email], and one of:
 *          card [, three_ds_session_id]                              the card form (number, cvc, exp_month, exp_year)
 *          card + wallet_type: "google_pay" [, three_ds_session_id]  Google Pay's card branch (no cvc)
 *          wallet                                                    a wallet's token (Apple Pay; Google Pay token) }
 *   200 with redirect_page = paid and recorded (without it: outcome unknown)   402 = declined (data.code,
 *   data.decline_code; PAYMENT_3DS_FAILED: the bank did not confirm)   409 / 422 THREE_DS_*: the 3DS session cannot be
 *   used, start again   504 = outcome unknown (PAYMENT_RESULT_UNKNOWN: never pay again before it is checked)
 * The API tries the account's processors in turn, so the call has no time limit by default (pay_timeout()).
 * Wallet bodies: "Google Pay through Evervault: funnel integration guide" v0.1 (BACKEND-CONTRACTS.md E2).
 * card_brand (optional, with card only; also on the 3DS session): the brand Evervault read from the number (jcb, discover,
 * visa …), so the API knows it before it charges. A hint from the browser. A wallet's token has it in wallet.card.brand.
 * customer_email (Abstract_Provider::customer_email(); with the 3DS session and the payment alike): the address typed
 * in the page's email field at Pay, for the card form and the wallets, else the email from a wallet's sheet; none when
 * it equals `email` (the funnel already has it). wallet has no email key.
 *
 * 3D Secure (Three_Ds_Provider, BACKEND-CONTRACTS.md E3), for a card (the card form's, or Google Pay's card branch):
 * before the payment the browser asks for a 3DS session (POST /payment/first-sale/payments/3ds-session, same body).
 * "skipped" = pay without one; "evervault" = a session (tds_…), with the bank's window (evervault.ui.threeDSecure)
 * first when its status is "action-required"; the payment then names it. The API's switch decides whether 3DS runs, so
 * it never needs a release here. A wallet's token pays without this step (the wallet authenticated it).
 *
 * @package Cellon\PaymentCollection
 */

namespace Cellon\PaymentCollection\Providers;

use Cellon\PaymentCollection\Checkout\Checkout_Context;
use Cellon\PaymentCollection\Site\Email_Texts;

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

class Evervault_Provider extends Abstract_Provider implements One_Call_Provider, Three_Ds_Provider {

	/**
	 * Evervault ciphertext as the API validates it: ev:<version>[:<type>]:<iv>:<public key>:<ciphertext>:$. A
	 * digits-only value such as ev:4242…:$ is refused, so a plain card number never passes as encrypted.
	 */
	const CIPHERTEXT = '/^ev:(?![\d:]+\$\z)[A-Za-z0-9]{4}(?::[a-z]+)?(?::[A-Za-z0-9+\/]{12,}={0,2}){3,4}:\$\z/';

	const CIPHERTEXT_MAX = 4000;

	/**
	 * A wallet cryptogram Evervault left unencrypted (base64). The guide sends cryptograms as Evervault gives them
	 * (`ev:`); this is accepted too so that an Apple Pay payment never fails here on its format (passed on unchanged).
	 */
	const CRYPTOGRAM = '/^[A-Za-z0-9+\/]{8,200}={0,2}$/';

	const THREE_DS_SESSION = '/^tds_[A-Za-z0-9_-]{1,120}$/';

	const MERCHANT_ID = '/^merchant_[A-Za-z0-9_-]{1,64}$/';

	/** Card form placeholders, the same in every language. */
	const PLACEHOLDERS = [ 'number' => '1234 1234 1234 1234', 'expiry' => 'MM / YY', 'cvc' => 'CVC' ];

	/**
	 * Card form texts per language, every Email_Texts key: field => [ label, error when it is empty or wrong ]. Evervault
	 * draws the form and shows its own English text for any it does not get.
	 */
	const TEXTS = [
		'en'    => [ 'number' => [ 'Card number', 'Your card number is invalid' ], 'expiry' => [ 'Expiry', 'Your expiration date is invalid' ], 'cvc' => [ 'CVC', 'Your CVC is invalid' ] ],
		'no'    => [ 'number' => [ 'Kortnummer', 'Kortnummeret er ugyldig' ], 'expiry' => [ 'Utløpsdato', 'Utløpsdatoen er ugyldig' ], 'cvc' => [ 'Sikkerhetskode', 'Sikkerhetskoden er ugyldig' ] ],
		'de'    => [ 'number' => [ 'Kartennummer', 'Die Kartennummer ist ungültig' ], 'expiry' => [ 'Ablaufdatum', 'Das Ablaufdatum ist ungültig' ], 'cvc' => [ 'Sicherheitscode', 'Der Sicherheitscode ist ungültig' ] ],
		'fr'    => [ 'number' => [ 'Numéro de carte', 'Le numéro de carte est invalide' ], 'expiry' => [ 'Date d’expiration', 'La date d’expiration est invalide' ], 'cvc' => [ 'Code de sécurité', 'Le code de sécurité est invalide' ] ],
		'es'    => [ 'number' => [ 'Número de tarjeta', 'El número de tarjeta no es válido' ], 'expiry' => [ 'Fecha de caducidad', 'La fecha de caducidad no es válida' ], 'cvc' => [ 'Código de seguridad', 'El código de seguridad no es válido' ] ],
		'pt'    => [ 'number' => [ 'Número do cartão', 'O número do cartão é inválido' ], 'expiry' => [ 'Data de validade', 'A data de validade é inválida' ], 'cvc' => [ 'Código de segurança', 'O código de segurança é inválido' ] ],
		'it'    => [ 'number' => [ 'Numero della carta', 'Il numero della carta non è valido' ], 'expiry' => [ 'Data di scadenza', 'La data di scadenza non è valida' ], 'cvc' => [ 'Codice di sicurezza', 'Il codice di sicurezza non è valido' ] ],
		'pl'    => [ 'number' => [ 'Numer karty', 'Numer karty jest nieprawidłowy' ], 'expiry' => [ 'Data ważności', 'Data ważności jest nieprawidłowa' ], 'cvc' => [ 'Kod zabezpieczający', 'Kod zabezpieczający jest nieprawidłowy' ] ],
		'nl'    => [ 'number' => [ 'Kaartnummer', 'Het kaartnummer is ongeldig' ], 'expiry' => [ 'Vervaldatum', 'De vervaldatum is ongeldig' ], 'cvc' => [ 'Beveiligingscode', 'De beveiligingscode is ongeldig' ] ],
		'id'    => [ 'number' => [ 'Nomor kartu', 'Nomor kartu tidak valid' ], 'expiry' => [ 'Tanggal kedaluwarsa', 'Tanggal kedaluwarsa tidak valid' ], 'cvc' => [ 'Kode keamanan', 'Kode keamanan tidak valid' ] ],
		'tr'    => [ 'number' => [ 'Kart numarası', 'Kart numarası geçersiz' ], 'expiry' => [ 'Son kullanma tarihi', 'Son kullanma tarihi geçersiz' ], 'cvc' => [ 'Güvenlik kodu', 'Güvenlik kodu geçersiz' ] ],
		'ja'    => [ 'number' => [ 'カード番号', 'カード番号が正しくありません' ], 'expiry' => [ '有効期限', '有効期限が正しくありません' ], 'cvc' => [ 'セキュリティコード', 'セキュリティコードが正しくありません' ] ],
		'vi'    => [ 'number' => [ 'Số thẻ', 'Số thẻ không hợp lệ' ], 'expiry' => [ 'Ngày hết hạn', 'Ngày hết hạn không hợp lệ' ], 'cvc' => [ 'Mã bảo mật', 'Mã bảo mật không hợp lệ' ] ],
		'ko'    => [ 'number' => [ '카드 번호', '카드 번호가 올바르지 않습니다' ], 'expiry' => [ '유효기간', '유효기간이 올바르지 않습니다' ], 'cvc' => [ '보안 코드', '보안 코드가 올바르지 않습니다' ] ],
		'sv'    => [ 'number' => [ 'Kortnummer', 'Kortnumret är ogiltigt' ], 'expiry' => [ 'Utgångsdatum', 'Utgångsdatumet är ogiltigt' ], 'cvc' => [ 'Säkerhetskod', 'Säkerhetskoden är ogiltig' ] ],
		'da'    => [ 'number' => [ 'Kortnummer', 'Kortnummeret er ugyldigt' ], 'expiry' => [ 'Udløbsdato', 'Udløbsdatoen er ugyldig' ], 'cvc' => [ 'Sikkerhedskode', 'Sikkerhedskoden er ugyldig' ] ],
		'fi'    => [ 'number' => [ 'Kortin numero', 'Kortin numero on virheellinen' ], 'expiry' => [ 'Voimassaolopäivä', 'Voimassaolopäivä on virheellinen' ], 'cvc' => [ 'Turvakoodi', 'Turvakoodi on virheellinen' ] ],
		'ar'    => [ 'number' => [ 'رقم البطاقة', 'رقم البطاقة غير صالح' ], 'expiry' => [ 'تاريخ الانتهاء', 'تاريخ الانتهاء غير صالح' ], 'cvc' => [ 'رمز الأمان', 'رمز الأمان غير صالح' ] ],
		'he'    => [ 'number' => [ 'מספר כרטיס', 'מספר הכרטיס אינו תקין' ], 'expiry' => [ 'תוקף', 'תאריך התוקף אינו תקין' ], 'cvc' => [ 'קוד אבטחה', 'קוד האבטחה אינו תקין' ] ],
		'zh'    => [ 'number' => [ '卡号', '卡号不正确' ], 'expiry' => [ '有效期', '有效期不正确' ], 'cvc' => [ '安全码', '安全码不正确' ] ],
		'zh-TW' => [ 'number' => [ '卡號', '卡號不正確' ], 'expiry' => [ '到期日', '到期日不正確' ], 'cvc' => [ '安全碼', '安全碼不正確' ] ],
		'ru'    => [ 'number' => [ 'Номер карты', 'Неверный номер карты' ], 'expiry' => [ 'Срок действия', 'Неверный срок действия' ], 'cvc' => [ 'Код безопасности', 'Неверный код безопасности' ] ],
		'uk'    => [ 'number' => [ 'Номер картки', 'Неправильний номер картки' ], 'expiry' => [ 'Термін дії', 'Неправильний термін дії' ], 'cvc' => [ 'Код безпеки', 'Неправильний код безпеки' ] ],
		'cs'    => [ 'number' => [ 'Číslo karty', 'Číslo karty je neplatné' ], 'expiry' => [ 'Datum platnosti', 'Datum platnosti je neplatné' ], 'cvc' => [ 'Bezpečnostní kód', 'Bezpečnostní kód je neplatný' ] ],
		'el'    => [ 'number' => [ 'Αριθμός κάρτας', 'Ο αριθμός κάρτας δεν είναι έγκυρος' ], 'expiry' => [ 'Ημερομηνία λήξης', 'Η ημερομηνία λήξης δεν είναι έγκυρη' ], 'cvc' => [ 'Κωδικός ασφαλείας', 'Ο κωδικός ασφαλείας δεν είναι έγκυρος' ] ],
		'hu'    => [ 'number' => [ 'Kártyaszám', 'A kártyaszám érvénytelen' ], 'expiry' => [ 'Lejárati dátum', 'A lejárati dátum érvénytelen' ], 'cvc' => [ 'Biztonsági kód', 'A biztonsági kód érvénytelen' ] ],
		'ro'    => [ 'number' => [ 'Numărul cardului', 'Numărul cardului nu este valid' ], 'expiry' => [ 'Data expirării', 'Data expirării nu este validă' ], 'cvc' => [ 'Cod de securitate', 'Codul de securitate nu este valid' ] ],
		'hi'    => [ 'number' => [ 'कार्ड नंबर', 'कार्ड नंबर मान्य नहीं है' ], 'expiry' => [ 'समाप्ति तिथि', 'समाप्ति तिथि मान्य नहीं है' ], 'cvc' => [ 'सुरक्षा कोड', 'सुरक्षा कोड मान्य नहीं है' ] ],
		'th'    => [ 'number' => [ 'หมายเลขบัตร', 'หมายเลขบัตรไม่ถูกต้อง' ], 'expiry' => [ 'วันหมดอายุ', 'วันหมดอายุไม่ถูกต้อง' ], 'cvc' => [ 'รหัสความปลอดภัย', 'รหัสความปลอดภัยไม่ถูกต้อง' ] ],
		'ms'    => [ 'number' => [ 'Nombor kad', 'Nombor kad tidak sah' ], 'expiry' => [ 'Tarikh luput', 'Tarikh luput tidak sah' ], 'cvc' => [ 'Kod keselamatan', 'Kod keselamatan tidak sah' ] ],
	];

	public function slug(): string {
		return 'evervault';
	}

	public function label(): string {
		return 'Evervault';
	}

	/** The 3DS session (card form only, nothing charged), then the payment: the API runs it in that one call. */
	public function operations(): array {
		return [ 'three_ds_session', 'pay' ];
	}

	/** What the browser may send with its one payment call (the context fields come from the session). */
	protected function intent_fields(): array {
		return [
			'card'                => [ 'type' => 'evervault_card' ],
			// The brand Evervault read from the card number: jcb, discover, visa, american-express …
			'card_brand'          => [ 'type' => 'string', 'max' => 30, 'pattern' => '/^[a-z][a-z0-9_-]{1,29}$/' ],
			// Google Pay's card branch: the card Google Pay gave (it gives no CVC)
			'wallet_type'         => [ 'type' => 'enum', 'values' => [ 'google_pay' ] ],
			'wallet'              => [ 'type' => 'evervault_wallet' ],
			// The 3DS session this checkout started for this payment (three_ds_session())
			'three_ds_session_id' => [ 'type' => 'string', 'max' => 128, 'pattern' => self::THREE_DS_SESSION ],
		];
	}

	/**
	 * The one call's body: exactly one of card (the card form, or Google Pay's card branch with wallet_type) and wallet
	 * (a wallet's token). A card without CVC is Google Pay's only: wallet_type must say so.
	 */
	public function build_intent_body( Checkout_Context $context, array $input, ?int $account_id ) {
		$body = parent::build_intent_body( $context, $input, $account_id );
		if ( is_wp_error( $body ) ) {
			return $body;
		}
		if ( isset( $body['card'] ) === isset( $body['wallet'] ) ) {
			return $this->invalid( isset( $body['card'] ) ? 'wallet' : 'card', 'pay' );
		}
		if ( isset( $body['wallet_type'] ) && ! isset( $body['card'] ) ) {
			return $this->invalid( 'wallet_type', 'pay' );
		}
		if ( isset( $body['card'] ) && ! isset( $body['card']['cvc'] ) && ! isset( $body['wallet_type'] ) ) {
			return $this->invalid( 'card', 'pay' );
		}
		return $body;
	}

	/** No limit unless a site sets one: the API may try several processors before it answers. */
	public function pay_timeout(): int {
		/**
		 * Seconds WordPress waits for the API's answer to an Evervault payment. 0 (default) = until it answers.
		 *
		 * @param int $seconds
		 */
		return max( 0, (int) apply_filters( 'cellon_payment_collection_evervault_timeout', 0 ) );
	}

	/**
	 * 200 = paid: 3DS comes before the payment (three_ds_session()), never in its answer. A next_action is a step this
	 * plugin cannot run (nothing was charged).
	 *
	 * @return null|\WP_Error
	 */
	public function pay_action( array $data ) {
		if ( ! array_key_exists( 'next_action', $data ) || $data['next_action'] === null ) {
			return null;
		}
		return new \WP_Error( 'unsupported_next_action', __( 'Your payment could not be processed.', 'cellon-payment-collection' ), [ 'status' => 502 ] );
	}

	/**
	 * The 3ds-session body: the payment's own body (same price fields, same card), for a card only: the card form's,
	 * or Google Pay's card branch (card + wallet_type). A wallet's token was authenticated in the wallet.
	 */
	public function three_ds_body( Checkout_Context $context, array $input, ?int $account_id ) {
		unset( $input['three_ds_session_id'], $input['wallet'] );
		$body = $this->build_intent_body( $context, $input, $account_id );
		if ( is_wp_error( $body ) ) {
			return $body;
		}
		return isset( $body['card'] ) ? $body : $this->invalid( 'card', 'three_ds_session' );
	}

	/**
	 * Only a well-formed session (tds_…) is passed on; anything else counts as "skipped", and the payment goes on
	 * without a session (the API decides).
	 */
	public function three_ds_answer( array $data ): array {
		$session = is_string( $data['three_ds_session_id'] ?? null ) ? $data['three_ds_session_id'] : '';
		if ( ( $data['three_ds'] ?? '' ) === 'evervault' && preg_match( self::THREE_DS_SESSION, $session ) ) {
			$status = is_string( $data['status'] ?? null ) && preg_match( '/^[a-z-]{1,32}$/', $data['status'] ) ? $data['status'] : '';
			return [ 'three_ds' => 'evervault', 'three_ds_session_id' => $session, 'status' => $status ];
		}
		$reason = $data['reason'] ?? '';
		return [ 'three_ds' => 'skipped', 'reason' => is_string( $reason ) && preg_match( '/^[A-Z0-9_]{1,64}$/', $reason ) ? $reason : '' ];
	}

	/** The processor's reference of a paid answer, for analytics (first_sale_fronted). */
	public function intent_reference( array $data ): ?string {
		foreach ( [ 'transaction_id', 'payment_intent_id', 'charge_id', 'order_id' ] as $key ) {
			if ( isset( $data[ $key ] ) && is_scalar( $data[ $key ] ) && (string) $data[ $key ] !== '' ) {
				return (string) $data[ $key ];
			}
		}
		return null;
	}

	/**
	 * The card form's look and labels, and Evervault's Apple Pay / Google Pay: the page's wallet container, the amount
	 * (price × 100 in every currency, see wallet_amount()), and the Evervault merchant (the account's merchant_id from the provider list,
	 * or the cellon_payment_collection_evervault_merchant_id filter). Nothing secret: Team ID, App ID and merchant
	 * id are public.
	 */
	public function browser_options( array $env ): array {
		$lang     = (array) ( $env['lang'] ?? [] );
		$language = Email_Texts::resolve( (string) ( $lang['locale'] ?? '' ) );
		$texts    = self::TEXTS[ $language ] ?? self::TEXTS['en'];

		$translations = [];
		foreach ( self::PLACEHOLDERS as $field => $placeholder ) {
			$translations[ $field ] = [
				'label'       => $texts[ $field ][0],
				'placeholder' => $placeholder,
				'errors'      => [ 'invalid' => $texts[ $field ][1] ],
			];
		}
		$options = [
			'theme'        => 'clean',
			'translations' => $translations,
			// The detected card brand's icon (Visa, Mastercard…) in the number field as the customer types
			'icons'        => true,
			// Evervault's 3DS step: a modal over the page (options of evervault.ui.threeDSecure())
			'threeDSecure' => (object) [],
		];

		$ids     = (array) ( $env['ids'] ?? [] );
		$context = $env['context'] ?? null;
		$amount  = $context instanceof Checkout_Context ? self::wallet_amount( $context->amount, $context->currency ) : null;
		if ( ! empty( $ids['wallets'] ) && $amount !== null ) {
			// As tall as the PayPal button and Stripe's wallet next to it (55 px; iqpro 50 px)
			$size = [ 'width' => '100%', 'height' => ( (string) ( $env['site'] ?? '' ) === 'iqpro' ? 50 : 55 ) . 'px' ];
			/**
			 * Country of the Apple Pay / Google Pay transaction. Default: the checkout's country.
			 *
			 * @param string $country ISO 3166-1 alpha-2.
			 * @param array  $env
			 */
			$country = strtoupper( (string) apply_filters( 'cellon_payment_collection_evervault_wallet_country', (string) ( $env['country'] ?? '' ), $env ) );

			$options['wallets'] = [
				'containerId' => (string) $ids['wallets'],
				'merchantId'  => $this->merchant_id( $env ),
				'transaction' => [
					'amount'   => $amount,
					'currency' => $context->currency,
					'country'  => preg_match( '/^[A-Z]{2}$/', $country ) ? $country : 'US',
				],
				'locale'      => strlen( $language ) === 2 ? $language : 'en',
				// The sheet asks for the payer's email (as the themes' Stripe wallets did with emailRequired); it goes
				// with the payment as customer_email (an address typed on the page wins)
				'applePay'    => [ 'type' => 'plain', 'style' => 'black', 'borderRadius' => 4, 'size' => $size, 'requestPayerDetails' => [ 'email' ] ],
				'googlePay'   => [ 'type' => 'plain', 'color' => 'black', 'borderRadius' => 4, 'size' => $size, 'allowedAuthMethods' => [ 'PAN_ONLY', 'CRYPTOGRAM_3DS' ], 'emailRequired' => true ],
				/**
				 * Apple Pay next to Google Pay in browsers without their own Apple Pay (Chrome, Edge, Firefox on a
				 * computer): Apple's script shows a QR code and the customer pays on their iPhone. Safari and iPhone
				 * browsers always get Apple Pay; Android never shows it (Apple's script says unsupported there).
				 *
				 * @param bool  $enabled Default true.
				 * @param array $env
				 */
				'applePayOtherBrowsers' => (bool) apply_filters( 'cellon_payment_collection_evervault_apple_pay_other_browsers', true, $env ),
			];
		}
		return $options;
	}

	/** The Evervault merchant of this checkout's Evervault account (the provider list), else the filter's. */
	private function merchant_id( array $env ): string {
		$merchant = '';
		foreach ( (array) ( $env['entries'] ?? [] ) as $entry ) {
			if ( ( $entry['slug'] ?? '' ) === $this->slug() && ! empty( $entry['merchant_id'] ) ) {
				$merchant = (string) $entry['merchant_id'];
				break;
			}
		}
		/**
		 * Evervault merchant id (merchant_…) for Apple Pay / Google Pay. Default: the provider list's merchant_id.
		 * '' = no wallets.
		 *
		 * @param string $merchant
		 * @param array  $env
		 */
		$merchant = (string) apply_filters( 'cellon_payment_collection_evervault_merchant_id', $merchant, $env );
		return preg_match( self::MERCHANT_ID, $merchant ) ? $merchant : '';
	}

	/**
	 * The amount for evervault.transactions.create: the price × 100 in every currency (¥199 → 19900, $7.99 → 799).
	 * Evervault's Google Pay and Apple Pay always show amount / 100 with 2 decimals, whatever the currency
	 * (ui-components GooglePay: totalPrice = (amount/100).toFixed(2); js.evervault.com/v2 Apple Pay: the same), so
	 * sending yen as-is (199) showed ¥2 on the sheet. Display only: the initiate call sends no amount, Nexus charges
	 * its own price. 3-decimal currencies (KWD…) can only be shown to 2 decimals.
	 *
	 * @param mixed $amount Major units (e.g. 7.99, 199).
	 */
	private static function wallet_amount( $amount, string $currency ): ?int {
		if ( ! is_numeric( $amount ) || (float) $amount <= 0 || ! preg_match( '/^[A-Z]{3}$/', $currency ) ) {
			return null;
		}
		return (int) round( (float) $amount * 100 );
	}

	/* ------------------------------------------------------------ payment data */

	/**
	 * @param mixed               $value
	 * @param array<string,mixed> $spec
	 * @return mixed|null
	 */
	protected function clean( $value, array $spec ) {
		switch ( $spec['type'] ?? '' ) {
			case 'evervault_card':
				return self::card( $value );
			case 'evervault_wallet':
				return self::wallet( $value );
		}
		return parent::clean( $value, $spec );
	}

	/**
	 * A card exactly as the API accepts it: encrypted number, expiry month and year, and the encrypted CVC (the card
	 * form's; Google Pay's card branch has none, build_intent_body() then requires wallet_type). Anything else is
	 * refused (null), so a plain card number never reaches the API or a log.
	 *
	 * @param mixed $value
	 * @return array{number:string, cvc?:string, exp_month:int, exp_year:int}|null
	 */
	private static function card( $value ): ?array {
		if ( ! is_array( $value ) || ! self::encrypted( $value['number'] ?? null ) ) {
			return null;
		}
		$cvc = $value['cvc'] ?? null;
		if ( $cvc !== null && $cvc !== '' && ! self::encrypted( $cvc ) ) {
			return null;
		}
		$expiry = self::expiry( $value );
		if ( $expiry === null ) {
			return null;
		}
		$card = [ 'number' => $value['number'] ];
		if ( $cvc !== null && $cvc !== '' ) {
			$card['cvc'] = $cvc;
		}
		return $card + $expiry;
	}

	/**
	 * A wallet's token (guide v0.1 section 3: Google Pay's token branch; Apple Pay the same way, with type apple_pay):
	 *   { type: apple_pay | google_pay, token_number (ev:), expiry_month, expiry_year (4 digits), cryptogram,
	 *     eci (optional), token_service_provider (default "Apple" / "Google"),
	 *     card: { brand (lower case), last_four } (optional) }
	 * Google Pay's card branch is not a wallet: card + wallet_type (the API refuses a card inside wallet).
	 *
	 * @param mixed $value
	 * @return array<string,mixed>|null
	 */
	private static function wallet( $value ): ?array {
		if ( ! is_array( $value ) || ! in_array( $value['type'] ?? '', [ 'apple_pay', 'google_pay' ], true ) ) {
			return null;
		}
		$expiry = self::expiry( $value, 'expiry_month', 'expiry_year' );
		if ( $expiry === null || ! self::encrypted( $value['token_number'] ?? null ) ) {
			return null;
		}
		$cryptogram = $value['cryptogram'] ?? null;
		if ( ! self::encrypted( $cryptogram ) && ! ( is_string( $cryptogram ) && preg_match( self::CRYPTOGRAM, $cryptogram ) ) ) {
			return null;
		}
		$out = [
			'type'                   => $value['type'],
			'token_number'           => $value['token_number'],
			'expiry_month'           => $expiry['expiry_month'],
			// A token's year in 4 digits, as the guide's body has it
			'expiry_year'            => $expiry['expiry_year'] < 100 ? 2000 + $expiry['expiry_year'] : $expiry['expiry_year'],
			'cryptogram'             => $cryptogram,
		];
		// The guide's order: eci (left out when empty), then token_service_provider
		if ( isset( $value['eci'] ) && is_scalar( $value['eci'] ) && preg_match( '/^\d{1,2}$/', (string) $value['eci'] ) ) {
			$out['eci'] = (string) $value['eci'];
		}
		$out['token_service_provider'] = self::word( $value['token_service_provider'] ?? null, 20 ) ?? ( $value['type'] === 'apple_pay' ? 'Apple' : 'Google' );
		$card  = is_array( $value['card'] ?? null ) ? $value['card'] : [];
		$shown = [];
		$brand = self::word( $card['brand'] ?? null, 30 );
		if ( $brand !== null ) {
			$shown['brand'] = strtolower( $brand );
		}
		if ( isset( $card['last_four'] ) && is_scalar( $card['last_four'] ) && preg_match( '/^\d{4}$/', (string) $card['last_four'] ) ) {
			$shown['last_four'] = (string) $card['last_four'];
		}
		if ( $shown ) {
			$out['card'] = $shown;
		}
		return $out;
	}

	/** @param mixed $value */
	private static function encrypted( $value ): bool {
		return is_string( $value ) && strlen( $value ) <= self::CIPHERTEXT_MAX && preg_match( self::CIPHERTEXT, $value ) === 1;
	}

	/**
	 * @param array<string,mixed> $value Month and year (2 or 4 digits) under the given keys.
	 * @return array<string,int>|null [ $month_key => int, $year_key => int ]
	 */
	private static function expiry( array $value, string $month_key = 'exp_month', string $year_key = 'exp_year' ): ?array {
		$month = self::digits( $value[ $month_key ] ?? null );
		$year  = self::digits( $value[ $year_key ] ?? null );
		if ( $month === null || $month < 1 || $month > 12 || $year === null || ( $year > 99 && ( $year < 2000 || $year > 2100 ) ) ) {
			return null;
		}
		return [ $month_key => $month, $year_key => $year ];
	}

	/** @param mixed $value A non-negative whole number, as int or digit string. */
	private static function digits( $value ): ?int {
		if ( is_int( $value ) ) {
			return $value >= 0 ? $value : null;
		}
		return is_string( $value ) && $value !== '' && strlen( $value ) <= 4 && ctype_digit( $value ) ? (int) $value : null;
	}

	/** @param mixed $value A short label (brand, token service provider …), else null. */
	private static function word( $value, int $max ): ?string {
		return is_string( $value ) && preg_match( '/^[A-Za-z0-9 _.-]{1,' . $max . '}$/', $value ) ? $value : null;
	}
}
