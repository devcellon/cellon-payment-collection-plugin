<?php
/**
 * The Cellon payment API as this plugin calls it: the Nexus shared first-sale routes, for every gateway.
 *
 *   intent  (create_intent)            POST /payment/first-sale/payments/initiate
 *   confirm                            POST /payment/first-sale/payments/confirm
 *   pay     (one call, Evervault)      POST /payment/first-sale/payments/initiate, with the provider's time limit
 *   three_ds_session (Evervault)       POST /payment/first-sale/payments/3ds-session
 *
 * Every body carries `payment_provider_slug` and `payment_provider_detail_id` (a positive integer, or null for the
 * site's generic account). Nexus picks the gateway from the slug, checks the body against that gateway's schema
 * (422 VALIDATION_ERROR on a key it does not list), checks the account (422 INVALID_PAYMENT_ACCOUNT: not this
 * gateway's; 409 PAYMENT_ACCOUNT_INACTIVE: turned off) and then runs the gateway's own handler.
 * Payment_Orchestrator reads the two account codes.
 *
 * Steps with no shared route keep their own:
 *   cross sale                         POST /payment/cross-sale/payments/confirm
 *   quiz-result check                  POST /questions/results
 *   BridgerPay BLOX token charge       the provider's api_routes()['charge_token']
 *
 * The old per-gateway first-sale routes (/payment/<gateway>/create-payment-intent, …/first-sale/payments/confirm,
 * PayPal's create-order) are never called. The shared routes exist from the Nexus branch
 * feature/evervault-bridgerpay-integration on: an API without them answers 404 at intent, the checkout skips every
 * provider and the page shows no payment method.
 *
 * @package Cellon\PaymentCollection
 */

namespace Cellon\PaymentCollection\Api;

use Cellon\PaymentCollection\Logger;

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

class Common_Payment_Api implements Payment_Api {

	/** Keys of the first-sale routes that the cross-sale route rejects (Joi). */
	const FIRST_SALE_ONLY_KEYS = [ 'payment_provider_slug', 'payment_provider_detail_id', 'customer_email' ];

	/** @var Http_Transport */
	private $http;

	/** @var array<string,string> */
	private $routes;

	/** @var array<string,array<string,string>> Per provider slug: routes of its steps that have no shared route. */
	private $provider_routes;

	/**
	 * @param array<string,array<string,string>> $provider_routes Provider_Registry::api_routes().
	 */
	public function __construct( Http_Transport $http, array $provider_routes = [] ) {
		$this->http            = $http;
		$this->routes          = array_merge( self::routes(), (array) apply_filters( 'cellon_payment_collection_api_routes', self::routes() ) );
		$this->provider_routes = $provider_routes;
	}

	/**
	 * Paths relative to the API base URL (…/api/v1).
	 *
	 * @return array<string,string>
	 */
	public static function routes(): array {
		return [
			'initiate'         => '/payment/first-sale/payments/initiate',
			'confirm'          => '/payment/first-sale/payments/confirm',
			'three_ds_session' => '/payment/first-sale/payments/3ds-session',
			'cross_sale'       => '/payment/cross-sale/payments/confirm',
			'quiz_result'      => '/questions/results',
		];
	}

	public function name(): string {
		return 'common';
	}

	public function supports( string $provider, string $operation ): bool {
		switch ( $operation ) {
			case 'intent':
			case 'pay':
				return $this->route( 'initiate' ) !== '';
			case 'confirm':
			case 'three_ds_session':
				return $this->route( $operation ) !== '';
			case 'charge_token':
				return (string) ( $this->provider_routes[ $provider ]['charge_token'] ?? '' ) !== '';
		}
		return false;
	}

	public function create_intent( string $provider, array $body ): Api_Response {
		return $this->first_sale( 'initiate', $provider, $body );
	}

	public function confirm( string $provider, array $body, ?int $timeout = null ): Api_Response {
		return $this->first_sale( 'confirm', $provider, $body, $timeout );
	}

	public function pay( string $provider, array $body, int $timeout ): Api_Response {
		return $this->first_sale( 'initiate', $provider, $body, $timeout );
	}

	/** Nothing is charged here, so the usual time limit. */
	public function three_ds_session( string $provider, array $body ): Api_Response {
		return $this->first_sale( 'three_ds_session', $provider, $body );
	}

	/** BridgerPay BLOX: no shared route. Its own route takes the intent's keys (slug, account, customer_email). */
	public function charge_token( string $provider, array $body ): Api_Response {
		if ( ! $this->supports( $provider, 'charge_token' ) ) {
			return self::unavailable();
		}
		$body['payment_provider_slug'] = $provider;
		return $this->http->post( (string) $this->provider_routes[ $provider ]['charge_token'], $body );
	}

	public function confirm_cross_sale( array $body ): Api_Response {
		return $this->http->post( $this->route( 'cross_sale' ), array_diff_key( $body, array_flip( self::FIRST_SALE_ONLY_KEYS ) ) );
	}

	public function fetch_quiz_result( array $body ): Api_Response {
		return $this->http->post( $this->route( 'quiz_result' ), $body );
	}

	/**
	 * One shared first-sale route, with the gateway named in the body.
	 *
	 * card_brand (Evervault) is optional: an API that does not list the key yet refuses the body before it does anything
	 * (422 "card_brand is not allowed"), so the same body goes once more without it and the customer can still pay.
	 *
	 * @param array<string,mixed> $body
	 * @param int|null            $timeout See Http_Transport::post().
	 */
	private function first_sale( string $route, string $provider, array $body, ?int $timeout = null ): Api_Response {
		$path = $this->route( $route );
		if ( $path === '' ) {
			return self::unavailable();
		}
		$body['payment_provider_slug'] = $provider;
		$response                      = $this->http->post( $path, $body, $timeout );
		if ( isset( $body['card_brand'] ) && $response->status === 422 && strpos( $response->message, 'card_brand' ) !== false ) {
			Logger::log( 'card_brand.not_accepted', [ 'slug' => $provider, 'route' => $route ] );
			unset( $body['card_brand'] );
			$response = $this->http->post( $path, $body, $timeout );
		}
		return $response;
	}

	private function route( string $name ): string {
		return (string) ( $this->routes[ $name ] ?? '' );
	}

	private static function unavailable(): Api_Response {
		return Api_Response::local_error( 404, __( 'This payment method is not available.', 'cellon-payment-collection' ), 'route_not_available' );
	}
}
