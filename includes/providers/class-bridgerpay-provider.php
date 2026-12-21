<?php
/**
 * BridgerPay (Checkout widget or BLOX card fields).
 *
 * Intent and confirm go to the shared first-sale routes (payment_provider_slug "bridgerpay"); the BLOX
 * charge-token has no shared route and keeps its own (api_routes()). Flow verified in
 * nexus-payment-gateways/docs/payment-plugin-bridgerpay-v0.1.md. On by default; an API environment without
 * these routes answers 404 at intent and the checkout moves to the next provider.
 *
 * @package Cellon\PaymentCollection
 */

namespace Cellon\PaymentCollection\Providers;

use Cellon\PaymentCollection\Site\Email_Texts;
use Cellon\PaymentCollection\Site\Site_Profile;

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

class Bridgerpay_Provider extends Abstract_Provider {

	const ORDER_ID = '/^[A-Za-z0-9_-]{1,128}$/';

	/**
	 * BLOX cardholder name per language, every Email_Texts key: [ label, message when it is empty ]. The card number,
	 * expiry and security code texts are Evervault_Provider::TEXTS, so both card forms read the same.
	 */
	const CARD_HOLDER = [
		'en'    => [ 'Name on card', 'Enter the name on your card' ],
		'no'    => [ 'Navn på kortet', 'Skriv inn navnet på kortet' ],
		'de'    => [ 'Name auf der Karte', 'Geben Sie den Namen auf der Karte ein' ],
		'fr'    => [ 'Nom sur la carte', 'Saisissez le nom figurant sur la carte' ],
		'es'    => [ 'Nombre en la tarjeta', 'Introduzca el nombre que figura en la tarjeta' ],
		'pt'    => [ 'Nome no cartão', 'Insira o nome que consta no cartão' ],
		'it'    => [ 'Nome sulla carta', 'Inserisci il nome sulla carta' ],
		'pl'    => [ 'Imię i nazwisko na karcie', 'Wpisz imię i nazwisko z karty' ],
		'nl'    => [ 'Naam op de kaart', 'Vul de naam op de kaart in' ],
		'id'    => [ 'Nama pada kartu', 'Masukkan nama pada kartu' ],
		'tr'    => [ 'Kart üzerindeki isim', 'Kart üzerindeki ismi girin' ],
		'ja'    => [ 'カード名義人', 'カード名義人を入力してください' ],
		'vi'    => [ 'Tên trên thẻ', 'Vui lòng nhập tên trên thẻ' ],
		'ko'    => [ '카드에 표시된 이름', '카드에 표시된 이름을 입력해 주세요' ],
		'sv'    => [ 'Namn på kortet', 'Ange namnet på kortet' ],
		'da'    => [ 'Navn på kortet', 'Indtast navnet på kortet' ],
		'fi'    => [ 'Nimi kortissa', 'Anna kortissa oleva nimi' ],
		'ar'    => [ 'الاسم على البطاقة', 'أدخل الاسم الموجود على البطاقة' ],
		'he'    => [ 'השם על הכרטיס', 'יש להזין את השם שעל הכרטיס' ],
		'zh'    => [ '持卡人姓名', '请输入持卡人姓名' ],
		'zh-TW' => [ '持卡人姓名', '請輸入持卡人姓名' ],
		'ru'    => [ 'Имя на карте', 'Введите имя, указанное на карте' ],
		'uk'    => [ 'Ім’я на картці', 'Введіть ім’я, вказане на картці' ],
		'cs'    => [ 'Jméno na kartě', 'Zadejte jméno uvedené na kartě' ],
		'el'    => [ 'Όνομα στην κάρτα', 'Εισαγάγετε το όνομα που αναγράφεται στην κάρτα' ],
		'hu'    => [ 'Név a kártyán', 'Adja meg a kártyán szereplő nevet' ],
		'ro'    => [ 'Numele de pe card', 'Introduceți numele de pe card' ],
		'hi'    => [ 'कार्ड पर नाम', 'कार्ड पर लिखा नाम दर्ज करें' ],
		'th'    => [ 'ชื่อบนบัตร', 'โปรดกรอกชื่อบนบัตร' ],
		'ms'    => [ 'Nama pada kad', 'Masukkan nama pada kad' ],
	];

	public function slug(): string {
		return 'bridgerpay';
	}

	public function label(): string {
		return 'BridgerPay';
	}

	public function operations(): array {
		return [ 'intent', 'confirm', 'charge_token' ];
	}

	protected function intent_fields(): array {
		return [
			// Session look and fields; the Vault allow-lists the keys again (422 on anything else).
			'bridgerpay_session' => [ 'type' => 'object' ],
			'bridgerpay_mode'    => [ 'type' => 'enum', 'values' => [ 'blox', 'checkout' ] ],
		];
	}

	protected function confirm_fields(): array {
		return [
			'order_id' => [ 'type' => 'string', 'required' => true, 'max' => 128, 'pattern' => self::ORDER_ID ],
		];
	}

	protected function charge_token_fields(): array {
		return [
			'order_id'          => [ 'type' => 'string', 'required' => true, 'max' => 128, 'pattern' => self::ORDER_ID ],
			'card_holder_name'  => [ 'type' => 'string', 'required' => true, 'max' => 120 ],
			// BLOX tokens, not card numbers: the card data stays in BridgerPay's iframes.
			'credit_card_token' => [ 'type' => 'string', 'required' => true, 'max' => 1024 ],
			'encrypted_cvv'     => [ 'type' => 'string', 'max' => 2048 ],
		];
	}

	/** BLOX token charge: the one BridgerPay step with no shared first-sale route. */
	public function api_routes(): array {
		return [
			'charge_token' => '/payment/bridgerpay/first-sale/payments/charge-token',
		];
	}

	/**
	 * Widget session look, the BLOX field labels / placeholders / messages, and the wallet slot. Mode: the account's
	 * checkout_mode. With BLOX, Google Pay / Apple Pay open on a wallet-only Checkout session in the page's
	 * wallet slot (the same element Stripe's and Solidgate's wallets use); 'wallet' => false turns it off.
	 */
	public function browser_options( array $env ): array {
		$page_id = (int) ( $env['page_id'] ?? 0 );
		$ids     = (array) ( $env['ids'] ?? [] );
		// BLOX draws only the inputs: the labels and the messages under them are the plugin's, in the page's language
		$language = Email_Texts::resolve( (string) ( $env['lang']['locale'] ?? '' ) );
		$texts    = Evervault_Provider::TEXTS[ $language ] ?? Evervault_Provider::TEXTS['en'];
		$holder   = self::CARD_HOLDER[ $language ] ?? self::CARD_HOLDER['en'];
		return [
			'wallet'            => true,
			'walletContainerId' => (string) ( $ids['wallets'] ?? '' ),
			// The Google Pay / Apple Pay button fills the slot's width, as tall as the PayPal button (55 px; iqpro 50 px)
			'walletButton'      => [ 'height' => ( (string) ( $env['site'] ?? '' ) === 'iqpro' ? 50 : 55 ), 'borderRadius' => 4 ],
			// alwaysVisibleInputs: the widget shows its own email input (the session carries the quiz
			// result's dummy address) once the API generation forwards bridgerpay_session to the Vault.
			'session' => [ 'singlePaymentMethod' => 'credit_card', 'theme' => 'light', 'payMode' => true, 'alwaysVisibleInputs' => [ 'email' => [ 'credit_card' ] ] ],
			'blox'    => [
				'labels'       => [ 'cardHolder' => $holder[0], 'cardNumber' => $texts['number'][0], 'cardExpiry' => $texts['expiry'][0], 'cardCvv' => $texts['cvc'][0] ],
				'errors'       => [ 'cardHolder' => $holder[1], 'cardNumber' => $texts['number'][1], 'cardExpiry' => $texts['expiry'][1], 'cardCvv' => $texts['cvc'][1] ],
				'placeholders' => [ 'cardNumber' => Site_Profile::acf( 'credit_card_placeholder', $page_id, $texts['number'][0] ), 'cardExpiry' => 'MM / YY', 'cardCvv' => 'CVC' ],
				'style'        => [ 'base' => [ 'font' => '16px montserratsemibold, sans-serif', 'color' => '#121212', '::placeholder' => [ 'color' => '#888888' ] ], 'invalid' => [ 'color' => '#eb1c26' ] ],
			],
		];
	}

	public function intent_reference( array $data ): ?string {
		return isset( $data['order_id'] ) && is_scalar( $data['order_id'] ) ? (string) $data['order_id'] : null;
	}

	public function confirm_reference( array $input ): ?string {
		return isset( $input['order_id'] ) && is_scalar( $input['order_id'] ) ? (string) $input['order_id'] : null;
	}
}
