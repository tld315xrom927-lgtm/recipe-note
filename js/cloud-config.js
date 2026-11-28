/* Googleログイン（Googleドライブに保存）の設定
   clientId：Google Cloud で作った「OAuth クライアントID（ウェブアプリケーション）」。公開して大丈夫な値です（秘密の値ではありません）。 */
window.RN_GOOGLE = {
  clientId: '477708633134-7eo7sa13pf16pkubjp280t94me9tf4oq.apps.googleusercontent.com',
};

/* 以前の「合言葉」方式（Supabase）の接続先。以前のデータを取り込むためだけに残しています（ふだんは使いません）。 */
window.RN_CLOUD_CONFIG = {
  url: 'https://ykmsbifbxjqmidbkvirf.supabase.co',
  anonKey: 'sb_publishable_NMybsAz9gJZ0hTLq8C0qVA_G15lPoYB',
};
