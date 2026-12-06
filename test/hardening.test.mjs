import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import {
    startTestServer,
    stopTestServer,
    connectClient
} from './helpers.mjs';

// Endurecimiento previo a volver GLOBAL el espacio de nombres de tokens: mientras
// el token solo valía dentro de un proxy, adivinarlo o abanicar un mensaje costaba
// poco daño. Con federación, cada destino de un frame se convierte en tráfico
// hacia los peers, así que el coste de un frame tiene que estar acotado por diseño.
describe('endurecimiento: tope de fan-out y de tamaño de frame', () => {
    let url;
    const clients = [];

    beforeAll(async () => {
        ({ url } = await startTestServer());
    });

    afterAll(async () => {
        await stopTestServer();
    });

    afterEach(async () => {
        while (clients.length) {
            const c = clients.pop();
            try { await c.close(); } catch (_) { /* noop */ }
        }
    });

    async function connect() {
        const c = await connectClient(url);
        clients.push(c);
        return c;
    }

    describe('fan-out por mensaje', () => {
        it('acepta un mensaje con destinos dentro del tope', async () => {
            const a = await connect();
            const b = await connect();
            a.send({ to: [b.token], message: 'hola' });
            const got = await b.waitFor((m) => m.type === 'message');
            expect(got.message).toBe('hola');
        });

        it('rechaza un mensaje con más destinos que el tope', async () => {
            const a = await connect();
            // 65 destinos inventados: el tope por defecto es 64.
            const many = Array.from({ length: 65 }, (_, i) => `T${String(i).padStart(3, '0')}`);
            a.send({ to: many, message: 'spam', id: 'fanout-1' });
            const err = await a.waitFor((m) => m.type === 'error');
            expect(err.code).toBe('too-many-recipients');
            expect(err.id).toBe('fanout-1');
        });

        it('cuenta juntos los destinos por token y por publickey', async () => {
            const a = await connect();
            const tokens = Array.from({ length: 40 }, (_, i) => `T${String(i).padStart(3, '0')}`);
            const pubkeys = Array.from({ length: 40 }, (_, i) => `pk-${i}`);
            a.send({ to: tokens, to_publickey: pubkeys, message: 'spam' });
            const err = await a.waitFor((m) => m.type === 'error');
            expect(err.code).toBe('too-many-recipients');
        });

        it('no rechaza el caso normal de un solo destino por publickey', async () => {
            const a = await connect();
            a.send({ to_publickey: 'pk-desconocida', message: 'hola', id: 'pk-1' });
            const res = await a.waitFor((m) => m.type === 'message_sent' || m.type === 'error');
            expect(res.type).toBe('message_sent');
        });
    });

    describe('tamaño de frame', () => {
        it('corta la conexión ante un frame mayor que maxPayload', async () => {
            const a = await connect();
            const closed = new Promise((resolve) => a.ws.once('close', (code) => resolve(code)));
            // 2 MB de payload contra un tope de 1 MB.
            a.send({ to: ['ABCD'], message: 'x'.repeat(2 * 1024 * 1024) });
            const code = await closed;
            // `ws` cierra con 1009 (Message Too Big) al exceder maxPayload.
            expect(code).toBe(1009);
        });
    });

    // Fase 3 del transporte del perfil (2026-12-06): el proxio no da TURN y lleva como mucho una
    // parte de proxy-client (768 KB) más el sobre.
    describe('protocol 3: tope por mensaje y sin TURN', () => {
        it('reenvía un mensaje de una parte sellada (768 KB)', async () => {
            const a = await connect();
            const b = await connect();
            a.send({ to: [b.token], message: 'x'.repeat(768 * 1024) });
            const got = await b.waitFor((m) => m.type === 'message', { timeout: 5000 });
            expect(got.message.length).toBe(768 * 1024);
        });

        it('rechaza con too-big-for-relay lo que pasa de una parte más el sobre', async () => {
            const a = await connect();
            const b = await connect();
            a.send({ to: [b.token], message: 'x'.repeat(900 * 1024), id: 'big-1' });
            const err = await a.waitFor((m) => m.type === 'error', { timeout: 5000 });
            expect(err.code).toBe('too-big-for-relay');
            expect(err.id).toBe('big-1');
            expect(b.recv.some((m) => m.type === 'message')).toBe(false);
        });

        it('tampoco lo encola para una pubkey', async () => {
            const a = await connect();
            a.send({ to_publickey: ['pk-offline'], message: 'x'.repeat(900 * 1024), id: 'big-2' });
            const err = await a.waitFor((m) => m.type === 'error', { timeout: 5000 });
            expect(err.code).toBe('too-big-for-relay');
        });

        it('contesta turn-removed a turn-credentials', async () => {
            const a = await connect();
            a.send({ type: 'turn-credentials', data: { op: 'turn-credentials', publickey: 'x', ts: Date.now() }, signature: 'x', id: 'turn-1' });
            const err = await a.waitFor((m) => m.type === 'error');
            expect(err.code).toBe('turn-removed');
            expect(err.id).toBe('turn-1');
        });
    });
});
