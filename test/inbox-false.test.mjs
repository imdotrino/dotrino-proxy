import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import { startNode, makeNodeDir, connectIdentified, makeUser, freePort, sleep } from './fedHelpers.mjs';

// UNA CONEXIÓN DE CONSULTA NO ES UN BUZÓN (smoke:messenger-ladder, 2026-12-09). El iframe de
// identidad abre conexiones cortas con la llave del aparato para preguntarle cosas a la bóveda.
// Sin app, el proxio les entregaba lo que iba al messenger (y les vaciaba la cola): se daba por
// entregado y nadie lo veía. Con `inbox: false` no reciben nada por pubkey ni se les vacía la
// cola; lo que se manda a su token les llega igual.
describe('inbox: false', () => {
    let node, dir;
    beforeAll(async () => {
        dir = makeNodeDir('inbox-false');
        node = await startNode({ name: 'SOLO', dir, port: await freePort() });
    }, 60000);
    afterAll(async () => {
        await node?.stop();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    });

    it('no recibe por pubkey: lo de la app se encola y le llega a la app al conectarse', async () => {
        const phone = makeUser(); const pc = makeUser();
        const rpc = await connectIdentified(node.url, phone, { inbox: false });
        const sender = await connectIdentified(node.url, pc);
        const seen = () => [...rpc.recv, ...(rpc2?.recv || [])].filter((m) => m.type === 'message')
        let rpc2 = null

        sender.send({ to_publickey: phone.publickey, message: 'para-messenger', app: 'messenger', id: 'i1' });
        const r1 = await sender.waitFor((m) => m.type === 'message_sent' && m.id === 'i1');
        expect(r1.queued).toContain(phone.publickey);
        sender.send({ to_publickey: phone.publickey, message: 'sin-app', id: 'i2' });
        const r2 = await sender.waitFor((m) => m.type === 'message_sent' && m.id === 'i2');
        expect(r2.queued).toContain(phone.publickey);
        await sleep(300);
        expect(seen()).toEqual([]);

        // Otra consulta que se identifica NO vacía la cola.
        rpc2 = await connectIdentified(node.url, phone, { inbox: false });
        await sleep(300);
        expect(seen()).toEqual([]);

        // El messenger sí, y aunque haya consultas abiertas cuenta como el primero que recibe.
        const msgr = await connectIdentified(node.url, phone);
        const got = [];
        for (let k = 0; k < 2; k++) got.push((await msgr.waitFor((m) => m.type === 'message' && !got.includes(m.message))).message);
        expect(got.sort()).toEqual(['para-messenger', 'sin-app']);
        await rpc.close(); await rpc2.close(); await msgr.close(); await sender.close();
    });

    it('lo que va a su token le llega (por ahí le contesta la bóveda)', async () => {
        const phone = makeUser(); const vault = makeUser();
        const rpc = await connectIdentified(node.url, phone, { inbox: false });
        const v = await connectIdentified(node.url, vault);
        v.send({ to: rpc.token, message: 'respuesta', id: 't1' });
        const m = await rpc.waitFor((x) => x.type === 'message');
        expect(m.message).toBe('respuesta');
        await rpc.close(); await v.close();
    });
});
