import http from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import * as webpush from 'web-push';

const trustedProvider = endpoint => {
    try {
        const url = new URL(endpoint);
        return url.protocol === 'https:' && !url.username && !url.password && (!url.port || url.port === '443') && /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9.-]+\.notify\.windows\.com|web\.push\.apple\.com)$/i.test(url.hostname);
    } catch { return false; }
};

export function createPushRelay({ token, send = (subscription, payload, options) => webpush.sendNotification(subscription, payload, options) }) {
    if (!token || token.length < 32) throw new Error('PUSH_RELAY_TOKEN debe tener al menos 32 caracteres.');
    const digest = value => createHash('sha256').update(value).digest();
    const expected = digest(`Bearer ${token}`);
    return http.createServer(async (request, response) => {
        const reply = (status, data) => { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(data)); };
        if (request.method === 'GET' && request.url === '/health') { reply(200, { ok: true }); return; }
        if (request.method !== 'POST' || request.url !== '/push') { reply(404, { error: 'Ruta no encontrada' }); return; }
        if (!timingSafeEqual(digest(request.headers.authorization || ''), expected)) { reply(401, { error: 'No autorizado' }); request.resume(); return; }
        try {
            const chunks = []; let length = 0;
            for await (const chunk of request) {
                length += chunk.length;
                if (length > 1048576) { reply(413, { error: 'Solicitud demasiado grande' }); return; }
                chunks.push(chunk);
            }
            const { subscriptions, notification } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!Array.isArray(subscriptions) || !subscriptions.length || subscriptions.length > 500 || !notification || typeof notification.body !== 'string' || typeof notification.title !== 'string') { reply(400, { error: 'Solicitud inválida' }); return; }
            if (subscriptions.some(s => !s || !trustedProvider(s.endpoint) || !s.keys?.auth || !s.keys?.p256dh)) { reply(400, { error: 'Suscripción inválida' }); return; }
            const payload = JSON.stringify({ title: notification.title.slice(0, 120), body: notification.body.slice(0, 1000), tag: String(notification.tag || 'piscina-alert').slice(0, 160), url: './index.html' });
            const topic = createHash('sha256').update(String(notification.tag || payload)).digest('base64url').slice(0, 32);
            const expired = []; let sent = 0; let failed = 0;
            // Limit concurrent network work while notifying all subscribed devices.
            for (let offset = 0; offset < subscriptions.length; offset += 10) {
                await Promise.all(subscriptions.slice(offset, offset + 10).map(async subscription => {
                    try { await send(subscription, payload, { TTL: 300, urgency: 'high', topic, timeout: 8000 }); sent++; }
                    catch (error) { if ([404, 410].includes(error.statusCode)) expired.push(subscription.endpoint); else failed++; }
                }));
            }
            reply(200, { sent, failed, expired });
        } catch { reply(400, { error: 'No se pudo procesar la solicitud' }); }
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT, PUSH_RELAY_TOKEN } = process.env;
    if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY || !VAPID_SUBJECT) throw new Error('Configura VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY y VAPID_SUBJECT.');
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    const server = createPushRelay({ token: PUSH_RELAY_TOKEN });
    server.requestTimeout = 30000;
    server.headersTimeout = 10000;
    server.listen(Number(process.env.PORT || 8080), '0.0.0.0', () => console.log('Relay de notificaciones listo.'));
}
