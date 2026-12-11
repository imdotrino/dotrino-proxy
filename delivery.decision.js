'use strict';
// A QUÉ APP LE TOCA UN MENSAJE DIRIGIDO A UNA LLAVE. Varias apps de un aparato comparten la
// misma llave (la de la cuenta), así que el proxio separa por `app`: la que dijo el que manda
// y la que dijo cada conexión o cada timbre al registrarse. Esta función decide, para las tres
// cosas que hace el proxio con un mensaje por pubkey —entregarlo en vivo, vaciar la cola al
// identificarse y timbrar—, si esa conexión o ese timbre lo recibe. La usa server.js y la
// enseña @dotrino/decisions.
//
// Sin dependencias: es un objeto con la forma que @dotrino/decisions lee.

/**
 * @typedef {object} DeliverySituation
 * @property {'live' | 'queue' | 'ring'} use   qué hace el proxio con el mensaje
 * @property {string | null} msgApp             la app que dijo el que manda (null = no dijo)
 * @property {string | null} connApp            la app de la conexión o del timbre (null = no dijo)
 */

/**
 * @param {DeliverySituation} s
 * @returns {{ delivered: boolean }}
 */
function decideDelivery (s) {
    // EL TIMBRE `wake` ES LA BÓVEDA ALOJADA (una función que solo vive mientras trabaja): lo que va
    // a la bóveda la despierta. Lo que no dice app también, mientras haya emisores que no lo dicen.
    if (s.use === 'ring' && s.connApp === 'wake') return { delivered: s.msgApp === 'vault' || !s.msgApp };
    if (s.connApp === 'wake') return { delivered: false };   // `wake` es solo un timbre, no una conexión
    // SIN APP (dueño, 2026-12-11: «debemos detener ese no dice»): no timbra a ninguna app con
    // nombre —el messenger timbraba por pedidos a la bóveda y luego los tiraba—, y el proxio lo
    // apunta como error con remitente y destinatario (`[app-required]`) para arreglar al que manda.
    // Se sigue entregando a quien está conectado hasta que los emisores digan su app: rechazarlo hoy
    // dejaría a los agentes sin los secretos de la bóveda. MIGRACIÓN, caduca el 2027-01-15: desde
    // entonces lo que no dice app se rechaza (`app-required`) en vez de entregarse.
    if (!s.msgApp) return { delivered: s.use !== 'ring' || !s.connApp };
    // Con app: a la conexión que no dijo la suya (clientes viejos, agentes) o a la de esa app.
    return { delivered: !s.connApp || s.msgApp === s.connApp };
}

/**
 * Lo que llama server.js. `use` no cambia nada hoy: está para que una regla por uso
 * (p. ej. «sin app no timbra») se pueda escribir sin tocar a quien llama.
 * @param {'live' | 'queue' | 'ring'} use
 * @param {string | null | undefined} msgApp
 * @param {string | null | undefined} connApp
 * @returns {boolean}
 */
function deliversTo (use, msgApp, connApp) {
    return decideDelivery({ use, msgApp: msgApp || null, connApp: connApp || null }).delivered;
}

/** @param {string} es @param {string} en */
const L = (es, en) => ({ es, en });
const appLabels = { null: L('no dice', 'none'), vault: L('vault', 'vault'), messenger: L('messenger', 'messenger'), wake: L('wake (bóveda alojada)', 'wake (hosted vault)') };

module.exports = {
    id: 'proxy.delivery',
    concern: 'proxy.delivery',
    order: ['use', 'msgApp', 'connApp'],
    title: L('Mensaje por pubkey: a qué app le toca', 'Message by pubkey: which app gets it'),
    describe: L('Las apps de un aparato comparten la llave de la cuenta. Un mensaje que no dice app es un error del que manda: no timbra a ninguna app con nombre y el proxio lo apunta ([app-required]) con remitente y destinatario. Hasta el 2027-01-15 se sigue entregando en vivo y por la cola.',
        'The apps of a device share the account key. A message that names no app is a sender error: it rings no named app and the proxy logs it ([app-required]) with sender and recipient. Until 2027-01-15 it is still delivered live and from the queue.'),
    signals: [
        { pattern: String.raw`\bappMatches\b`, why: L('compara apps por su cuenta', 'compares apps on its own') },
    ],
    inputs: {
        use: {
            label: L('Qué hace el proxio', 'What the proxy does'), values: ['live', 'queue', 'ring'],
            valueLabels: { live: L('entrega en vivo', 'live delivery'), queue: L('vacía la cola', 'flushes the queue'), ring: L('timbra (FCM/APNs/Web Push)', 'rings (FCM/APNs/Web Push)') },
            source: 'server.js: sendByPubkey / flushOfflineFor / ringPush / deliverFederated',
        },
        msgApp: {
            label: L('App que dice el mensaje', 'App the message names'), values: [null, 'vault', 'messenger'], valueLabels: appLabels,
            source: L('`app` del que manda (sendByPubkey, sendSealed)', 'sender\'s `app` (sendByPubkey, sendSealed)'),
        },
        connApp: {
            label: L('App de la conexión o del timbre', 'App of the connection or ring'), values: [null, 'vault', 'messenger', 'wake'], valueLabels: appLabels,
            source: L('`app` del identify o del push-subscribe', '`app` of identify or push-subscribe'),
        },
    },
    outputs: {
        delivered: { label: L('Le llega', 'Gets it'), values: [true, false], valueLabels: { true: L('sí', 'yes'), false: L('no', 'no') } },
    },
    impossible: [{ use: 'live', connApp: 'wake' }, { use: 'queue', connApp: 'wake' }],   // `wake` solo existe como timbre
    decide: decideDelivery,
    deliversTo,
    decideDelivery,
};
