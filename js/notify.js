// プッシュ通知（Web Push）
//   - この端末を通知の宛先として登録／解除
//   - 朝のまとめ通知の設定（サーバーの notify_settings）
//   - テスト通知
// 実際の送信はサーバー（Supabase の send-push 関数）が行うので、アプリを閉じていても届く。
import { SUPABASE_URL, SUPABASE_KEY, VAPID_PUBLIC_KEY } from './config.js';
import { client, getUser } from './sync.js';

const FUNCTION_URL = `${SUPABASE_URL}/functions/v1/send-push`;

const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

// 'ok' | 'ios-browser'（iPhoneのSafariで開いている） | 'unsupported'
export function support() {
  if (!VAPID_PUBLIC_KEY) return 'unsupported';
  if (isIos() && !isStandalone()) return 'ios-browser';
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) return 'unsupported';
  return 'ok';
}

export const permission = () => (('Notification' in window) ? Notification.permission : 'default');

function b64ToBytes(b64) {
  const pad = '='.repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua) || isIos()) return 'iPad';
  if (/Android/.test(ua)) return 'Android';
  const browser = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'ブラウザ';
  const os = /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : '';
  return `${os} ${browser}`.trim();
}

async function registration() {
  return navigator.serviceWorker.ready;
}

export async function currentSubscription() {
  if (support() !== 'ok') return null;
  return (await registration()).pushManager.getSubscription();
}

async function saveSubscription(sub) {
  const c = client();
  const user = await getUser();
  if (!c || !user) throw new Error('同期にログインしてください');
  const j = sub.toJSON();
  const { error } = await c.from('push_subscriptions').upsert({
    endpoint: j.endpoint, user_id: user.id, p256dh: j.keys.p256dh, auth: j.keys.auth, device: deviceName(),
  });
  if (error) throw new Error(error.code === 'PGRST205' ? 'サーバー側の準備（notify.sql の実行）がまだです' : error.message);
}

// この端末で通知を受け取る（ボタンを押した直後に呼ぶこと：許可ダイアログはタップ操作からしか出せない）
export async function enable() {
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    throw new Error(perm === 'denied'
      ? '通知が許可されていません。端末（ブラウザ）の設定でこのアプリの通知を許可してください。'
      : '通知の許可がキャンセルされました');
  }
  const reg = await registration();
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(VAPID_PUBLIC_KEY) });
  await saveSubscription(sub);
}

export async function disable() {
  const sub = await currentSubscription();
  if (!sub) return;
  const c = client();
  if (c && (await getUser())) await c.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
  await sub.unsubscribe();
}

// 起動時: 通知オンの端末なら、宛先をサーバーに登録し直す（ログインし直した場合など）
export async function refresh() {
  try {
    if (support() !== 'ok' || permission() !== 'granted') return;
    const sub = await currentSubscription();
    if (sub && (await getUser())) await saveSubscription(sub);
  } catch (err) {
    console.warn('notify refresh', err);
  }
}

const DEFAULT_SETTINGS = { digest: true, digest_time: '08:00', skip_offdays: false };

export async function getSettings() {
  const c = client();
  const user = await getUser();
  if (!c || !user) return null;
  const { data, error } = await c.from('notify_settings').select('digest,digest_time,skip_offdays').eq('user_id', user.id).maybeSingle();
  if (error) throw new Error(error.code === 'PGRST205' ? 'サーバー側の準備（notify.sql の実行）がまだです' : error.message);
  if (!data) return { ...DEFAULT_SETTINGS, saved: false };
  return { ...data, digest_time: String(data.digest_time).slice(0, 5), saved: true };
}

export async function saveSettings(s) {
  const c = client();
  const user = await getUser();
  if (!c || !user) throw new Error('同期にログインしてください');
  const { error } = await c.from('notify_settings').upsert({
    user_id: user.id, digest: !!s.digest, digest_time: s.digest_time || '08:00', skip_offdays: !!s.skip_offdays,
    updated_at: new Date().toISOString(),
  });
  if (error) throw new Error(error.message);
}

// 自分の端末すべてにテスト通知を送る。送れた件数を返す
export async function sendTest() {
  const c = client();
  const { data } = await c.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('同期にログインしてください');
  const res = await fetch(FUNCTION_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', apikey: SUPABASE_KEY, Authorization: `Bearer ${token}` },
    body: JSON.stringify({ test: true }),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 404) throw new Error('サーバー側の準備（send-push 関数）がまだです');
  if (!res.ok) throw new Error(body.error || body.message || `エラー（${res.status}）`);
  return body;
}
