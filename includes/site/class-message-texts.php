<?php
/**
 * The checkout's customer messages (decline, processing, unavailable …) and the "Or Pay with Card"
 * separator, per language. English is the plugin's own text (Shortcode::messages()); a language
 * missing here shows English.
 *
 * The language is found as for the email field (Email_Texts::resolve()): the template's `locale`
 * attribute, else the page's WPML language, else the WordPress site language.
 *
 * Sites change or add texts with the `cellon_payment_collection_messages` filter (all keys) or the
 * template's `separator` attribute.
 *
 * @package Cellon\PaymentCollection
 */

namespace Cellon\PaymentCollection\Site;

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

final class Message_Texts {

	/** language (an Email_Texts key) => message key => text. "separator" is the line above the card form. */
	const TEXTS = [
		'ja' => [
			'next_gateway' => 'お支払いが承認されませんでした。もう一度お試しいただくか、別のカードをご利用ください。',
			'not_processed' => '一時的な接続の問題により、お支払いを処理できませんでした。もう一度お試しください。',
			'retry_same'   => 'お支払いが承認されませんでした。カード情報をご確認いただくか、別のカードをご利用ください。',
			'three_ds_failed' => 'カード会社でお支払いの確認が完了しませんでした。もう一度お試しください。',
			'card_data'    => 'お支払いが承認されませんでした。カード情報をご確認のうえ、もう一度お試しください。',
			'other_card'   => 'お支払いが承認されませんでした。別のカードをご利用ください。',
			'again'        => 'お支払いは完了しておらず、請求もされていません。もう一度お支払いボタンを押してください。',
			'stop'         => 'お支払いが承認されませんでした。カード会社にお問い合わせいただくか、別のカードをご利用ください。',
			'verify'       => 'お支払い状況を確認しています。再度お支払いはしないでください。',
			'pending'      => 'お支払いを確認できませんでした。もう一度お支払いください。',
			'unavailable'  => '現在お支払いをご利用いただけません。しばらくしてから再度お試しください。',
			'failed'       => 'お支払いを完了できませんでした。後ほど再度お試しいただくか、サポートまでお問い合わせください。',
			'processing'   => 'お支払いを処理しています…しばらくお待ちください。',
			'busy'         => 'お支払いを処理中です。しばらくお待ちください。',
			'expired'      => 'このお支払い画面の有効期限が切れました。ページを再読み込みしてください。',
			'separator'    => 'またはカードで支払う',
		],
		'ko' => [
			'next_gateway' => '결제가 승인되지 않았습니다. 다시 시도하시거나 다른 카드를 사용해 주세요.',
			'not_processed' => '일시적인 연결 문제로 결제를 처리하지 못했습니다. 다시 시도해 주세요.',
			'retry_same'   => '결제가 거절되었습니다. 카드 정보를 확인하시거나 다른 카드를 사용해 주세요.',
			'three_ds_failed' => '카드사에서 결제를 확인하지 않았습니다. 다시 시도해 주세요.',
			'card_data'    => '결제가 거절되었습니다. 카드 정보를 확인하신 후 다시 시도해 주세요.',
			'other_card'   => '결제가 거절되었습니다. 다른 카드를 사용해 주세요.',
			'again'        => '결제가 완료되지 않았으며 요금이 청구되지 않았습니다. 결제 버튼을 다시 눌러 주세요.',
			'stop'         => '결제가 거절되었습니다. 카드사에 문의하시거나 다른 카드를 사용해 주세요.',
			'verify'       => '결제 상태를 확인하고 있습니다. 다시 결제하지 마세요.',
			'pending'      => '결제를 확인하지 못했습니다. 다시 결제해 주세요.',
			'unavailable'  => '지금은 결제를 이용할 수 없습니다. 잠시 후 다시 시도해 주세요.',
			'failed'       => '결제를 완료할 수 없습니다. 나중에 다시 시도하시거나 고객센터에 문의해 주세요.',
			'processing'   => '결제를 처리하고 있습니다… 잠시 기다려 주세요.',
			'busy'         => '결제를 처리하고 있습니다. 잠시 기다려 주세요.',
			'expired'      => '결제 화면이 만료되었습니다. 페이지를 새로고침해 주세요.',
			'separator'    => '또는 카드로 결제',
		],
		'zh' => [
			'next_gateway' => '您的付款未获批准。请重试或使用其他银行卡。',
			'not_processed' => '由于临时连接问题，我们无法处理您的付款。请重试。',
			'retry_same'   => '您的付款被拒绝。请检查银行卡信息或使用其他银行卡。',
			'three_ds_failed' => '您的银行未确认此付款。请重试。',
			'card_data'    => '您的付款被拒绝。请检查银行卡信息后重试。',
			'other_card'   => '您的付款被拒绝。请使用其他银行卡。',
			'again'        => '付款未完成，也未扣款。请再次点击付款按钮。',
			'stop'         => '您的付款被拒绝。请联系您的银行或使用其他银行卡。',
			'verify'       => '我们正在确认您的付款状态。请勿重复付款。',
			'pending'      => '我们无法确认您的付款。请重新付款。',
			'unavailable'  => '目前无法付款。请几分钟后再试。',
			'failed'       => '您的付款未能完成。请稍后再试或联系客服。',
			'processing'   => '正在处理您的付款…请稍候。',
			'busy'         => '正在处理付款，请稍候。',
			'expired'      => '此付款页面已过期。请刷新页面。',
			'separator'    => '或使用银行卡支付',
		],
		'id' => [
			'next_gateway' => 'Pembayaran Anda tidak disetujui. Silakan coba lagi atau gunakan kartu lain.',
			'not_processed' => 'Kami tidak dapat memproses pembayaran Anda karena terjadi masalah koneksi sementara. Silakan coba lagi.',
			'retry_same'   => 'Pembayaran Anda ditolak. Silakan periksa detail kartu Anda atau gunakan kartu lain.',
			'three_ds_failed' => 'Bank Anda tidak mengonfirmasi pembayaran. Silakan coba lagi.',
			'card_data'    => 'Pembayaran Anda ditolak. Silakan periksa detail kartu Anda lalu coba lagi.',
			'other_card'   => 'Pembayaran Anda ditolak. Silakan gunakan kartu lain.',
			'again'        => 'Pembayaran Anda belum selesai dan Anda tidak ditagih. Silakan tekan Bayar lagi.',
			'stop'         => 'Pembayaran Anda ditolak. Silakan hubungi bank Anda atau gunakan kartu lain.',
			'verify'       => 'Kami sedang memeriksa status pembayaran Anda. Jangan membayar lagi.',
			'pending'      => 'Kami tidak dapat mengonfirmasi pembayaran Anda. Silakan coba lagi.',
			'unavailable'  => 'Pembayaran saat ini tidak tersedia. Silakan coba lagi dalam beberapa menit.',
			'failed'       => 'Pembayaran Anda tidak dapat diselesaikan. Silakan coba lagi nanti atau hubungi dukungan.',
			'processing'   => 'Memproses pembayaran Anda… Mohon tunggu.',
			'busy'         => 'Pembayaran sedang diproses. Mohon tunggu.',
			'expired'      => 'Halaman pembayaran ini telah kedaluwarsa. Silakan muat ulang halaman.',
			'separator'    => 'Atau Bayar dengan Kartu',
		],
		'vi' => [
			'next_gateway' => 'Thanh toán của bạn không được chấp thuận. Vui lòng thử lại hoặc sử dụng thẻ khác.',
			'not_processed' => 'Chúng tôi không thể xử lý thanh toán của bạn do sự cố kết nối tạm thời. Vui lòng thử lại.',
			'retry_same'   => 'Thanh toán của bạn bị từ chối. Vui lòng kiểm tra thông tin thẻ hoặc sử dụng thẻ khác.',
			'three_ds_failed' => 'Ngân hàng của bạn chưa xác nhận thanh toán. Vui lòng thử lại.',
			'card_data'    => 'Thanh toán của bạn bị từ chối. Vui lòng kiểm tra thông tin thẻ rồi thử lại.',
			'other_card'   => 'Thanh toán của bạn bị từ chối. Vui lòng sử dụng thẻ khác.',
			'again'        => 'Thanh toán chưa hoàn tất và bạn chưa bị trừ tiền. Vui lòng nhấn Thanh toán lại.',
			'stop'         => 'Thanh toán của bạn bị từ chối. Vui lòng liên hệ ngân hàng hoặc sử dụng thẻ khác.',
			'verify'       => 'Chúng tôi đang kiểm tra trạng thái thanh toán. Vui lòng không thanh toán lại.',
			'pending'      => 'Chúng tôi không thể xác nhận thanh toán của bạn. Vui lòng thử lại.',
			'unavailable'  => 'Hiện không thể thanh toán. Vui lòng thử lại sau vài phút.',
			'failed'       => 'Không thể hoàn tất thanh toán. Vui lòng thử lại sau hoặc liên hệ bộ phận hỗ trợ.',
			'processing'   => 'Đang xử lý thanh toán… Vui lòng chờ.',
			'busy'         => 'Đang xử lý thanh toán. Vui lòng chờ.',
			'expired'      => 'Trang thanh toán đã hết hạn. Vui lòng tải lại trang.',
			'separator'    => 'Hoặc thanh toán bằng thẻ',
		],
		'th' => [
			'next_gateway' => 'การชำระเงินของคุณไม่ได้รับการอนุมัติ กรุณาลองอีกครั้งหรือใช้บัตรอื่น',
			'not_processed' => 'เราไม่สามารถดำเนินการชำระเงินของคุณได้เนื่องจากปัญหาการเชื่อมต่อชั่วคราว กรุณาลองอีกครั้ง',
			'retry_same'   => 'การชำระเงินของคุณถูกปฏิเสธ กรุณาตรวจสอบข้อมูลบัตรหรือใช้บัตรอื่น',
			'three_ds_failed' => 'ธนาคารของคุณไม่ได้ยืนยันการชำระเงิน กรุณาลองอีกครั้ง',
			'card_data'    => 'การชำระเงินของคุณถูกปฏิเสธ กรุณาตรวจสอบข้อมูลบัตรแล้วลองอีกครั้ง',
			'other_card'   => 'การชำระเงินของคุณถูกปฏิเสธ กรุณาใช้บัตรอื่น',
			'again'        => 'การชำระเงินยังไม่เสร็จสมบูรณ์และคุณยังไม่ถูกเรียกเก็บเงิน กรุณากดชำระเงินอีกครั้ง',
			'stop'         => 'การชำระเงินของคุณถูกปฏิเสธ กรุณาติดต่อธนาคารของคุณหรือใช้บัตรอื่น',
			'verify'       => 'เรากำลังตรวจสอบสถานะการชำระเงินของคุณ กรุณาอย่าชำระเงินซ้ำ',
			'pending'      => 'เราไม่สามารถยืนยันการชำระเงินของคุณได้ กรุณาลองอีกครั้ง',
			'unavailable'  => 'ขณะนี้ไม่สามารถชำระเงินได้ กรุณาลองใหม่อีกครั้งในอีกสักครู่',
			'failed'       => 'ไม่สามารถชำระเงินให้เสร็จสมบูรณ์ได้ กรุณาลองใหม่ภายหลังหรือติดต่อฝ่ายสนับสนุน',
			'processing'   => 'กำลังดำเนินการชำระเงิน… กรุณารอสักครู่',
			'busy'         => 'กำลังดำเนินการชำระเงิน กรุณารอสักครู่',
			'expired'      => 'หน้าชำระเงินนี้หมดอายุแล้ว กรุณาโหลดหน้าใหม่',
			'separator'    => 'หรือชำระด้วยบัตร',
		],
		'ms' => [
			'next_gateway' => 'Pembayaran anda tidak diluluskan. Sila cuba lagi atau gunakan kad lain.',
			'not_processed' => 'Kami tidak dapat memproses pembayaran anda kerana masalah sambungan sementara. Sila cuba lagi.',
			'retry_same'   => 'Pembayaran anda ditolak. Sila semak butiran kad anda atau gunakan kad lain.',
			'three_ds_failed' => 'Bank anda tidak mengesahkan pembayaran. Sila cuba lagi.',
			'card_data'    => 'Pembayaran anda ditolak. Sila semak butiran kad anda dan cuba lagi.',
			'other_card'   => 'Pembayaran anda ditolak. Sila gunakan kad lain.',
			'again'        => 'Pembayaran anda tidak selesai dan anda tidak dicaj. Sila tekan Bayar sekali lagi.',
			'stop'         => 'Pembayaran anda ditolak. Sila hubungi bank anda atau gunakan kad lain.',
			'verify'       => 'Kami sedang menyemak status pembayaran anda. Jangan bayar sekali lagi.',
			'pending'      => 'Kami tidak dapat mengesahkan pembayaran anda. Sila cuba lagi.',
			'unavailable'  => 'Pembayaran tidak tersedia buat masa ini. Sila cuba lagi dalam beberapa minit.',
			'failed'       => 'Pembayaran anda tidak dapat diselesaikan. Sila cuba lagi kemudian atau hubungi sokongan.',
			'processing'   => 'Memproses pembayaran anda… Sila tunggu.',
			'busy'         => 'Pembayaran sedang diproses. Sila tunggu.',
			'expired'      => 'Halaman pembayaran ini telah tamat tempoh. Sila muat semula halaman.',
			'separator'    => 'Atau Bayar dengan Kad',
		],
	];

	/**
	 * Texts of the page's language (empty for English and for languages not in TEXTS).
	 *
	 * @param string $locale The template's `locale` attribute ("ja", "zh", "auto", "").
	 * @return array<string,string>
	 */
	public static function for_locale( string $locale = '' ): array {
		return self::TEXTS[ Email_Texts::resolve( $locale ) ] ?? [];
	}
}
