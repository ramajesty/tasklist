// プッシュ通知を送る Supabase Edge Function
//   - 本文なしで呼ばれたとき（1分ごとの pg_cron）: push_due() が返す「今送るべき通知」を各端末へ送る
//   - { test: true } ＋ ログイン中のトークン: その人の端末すべてにテスト通知を送る（アプリの「テスト通知」ボタン）
//   - { check: true }: 暗号化処理が動くかの自己診断（送信はしない）
// 必要な秘密情報（Supabase の Edge Function Secrets）: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY
import webpush from 'npm:web-push@3.6.7';
import { createClient } from 'npm:@supabase/supabase-js@2.49.4';

const VAPID_SUBJECT = 'https://ramajesty.github.io/tasklist/';
webpush.setVapidDetails(VAPID_SUBJECT, Deno.env.get('VAPID_PUBLIC_KEY')!, Deno.env.get('VAPID_PRIVATE_KEY')!);

const sb = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
  auth: { persistSession: false, autoRefreshToken: false },
});

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8' } });

type Item = { out_user: string; out_kind: string; out_title: string; out_body: string; out_task: string | null };
type Sub = { endpoint: string; p256dh: string; auth: string };

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  try {
    const body = await req.json().catch(() => ({}));

    if (body.check) {
      const k = webpush.generateVAPIDKeys();
      const auth = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const d = webpush.generateRequestDetails(
        { endpoint: 'https://push.example.invalid/x', keys: { p256dh: k.publicKey, auth } }, 'check');
      return json({ ok: true, encryptedBytes: (d.body as Uint8Array).length });
    }

    let items: Item[];
    if (body.test) {
      const jwt = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
      const { data, error } = await sb.auth.getUser(jwt);
      if (error || !data.user) return json({ error: 'ログインが必要です' }, 401);
      items = [{ out_user: data.user.id, out_kind: 'test', out_title: 'テスト通知', out_body: 'この端末で通知を受け取れます 🎉', out_task: null }];
    } else {
      const { data, error } = await sb.rpc('push_due');
      if (error) throw error;
      items = data || [];
    }

    let sent = 0, failed = 0, removed = 0, devices = 0;
    const subsByUser = new Map<string, Sub[]>();
    for (const it of items) {
      let subs = subsByUser.get(it.out_user);
      if (!subs) {
        const { data, error } = await sb.from('push_subscriptions').select('endpoint,p256dh,auth').eq('user_id', it.out_user);
        if (error) throw error;
        subs = data as Sub[];
        subsByUser.set(it.out_user, subs);
        devices += subs.length;
      }
      const payload = JSON.stringify({
        title: it.out_title,
        body: it.out_body,
        tag: it.out_task ? `r-${it.out_task}` : it.out_kind,
        task: it.out_task,
      });
      for (const s of subs) {
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 6 * 3600 });
          sent++;
        } catch (e) {
          const code = (e as { statusCode?: number }).statusCode;
          if (code === 404 || code === 410) {
            // 端末側で通知をやめた・アプリを消した → 宛先を削除
            await sb.from('push_subscriptions').delete().eq('endpoint', s.endpoint);
            removed++;
          } else {
            failed++;
            console.error('push failed', code, (e as Error).message);
          }
        }
      }
    }
    return json({ items: items.length, devices, sent, failed, removed });
  } catch (e) {
    console.error(e);
    return json({ error: (e as Error)?.message || String(e) }, 500);
  }
});
