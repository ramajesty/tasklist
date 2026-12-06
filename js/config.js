// Supabase の接続情報
// Supabase の「Project Settings → API Keys / Data API」で確認できる値を入れる。
// どちらも公開してよい値（データは「本人だけ読み書き可」の設定で守られる）。
// 空のままなら同期なし（この端末だけで使う）で動く。
export const SUPABASE_URL = 'https://hxiszyfziiphqawlhbfx.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_IeuNRqxatt846iGBdmE-Kw_wZ0LxOr7'; // anon キー、または sb_publishable_ で始まるキー

// プッシュ通知用の公開鍵（VAPID）。対になる秘密鍵は Supabase の Edge Function Secrets にだけ保存。
export const VAPID_PUBLIC_KEY = 'BAQhbao1IeLezWyN42ZzbD0XCyhlw-koxwfsUsDLTmxh1j7hrVXcBoA7Fo_hwMzWbA6lJkb-eDePH4jN_0vYgng';
