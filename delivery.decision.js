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
    // Sin app de un lado o del otro, le toca a cualquiera; con las dos, solo si es la misma.
    return { delivered: !s.msgApp || !s.connApp || s.msgApp === s.connApp };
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
const appLabels = { null: L('no dice', 'none'), vault: L('vault', 'vault'), messenger: L('messenger', 'messenger') };

module.exports = {
    id: 'proxy.delivery',
    concern: 'proxy.delivery',
    order: ['use', 'msgApp', 'connApp'],
    title: L('Mensaje por pubkey: a qué app le toca', 'Message by pubkey: which app gets it'),
    describe: L('Las apps de un aparato comparten la llave de la cuenta. Un mensaje que no dice app hoy le llega a todas y timbra a todas: el messenger timbra por avisos de la bóveda y luego los tira.',
        'The apps of a device share the account key. A message that names no app reaches all of them and rings all of them today: the messenger rings for vault notices and then drops them.'),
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
            label: L('App de la conexión o del timbre', 'App of the connection or ring'), values: [null, 'vault', 'messenger'], valueLabels: appLabels,
            source: L('`app` del identify o del push-subscribe', '`app` of identify or push-subscribe'),
        },
    },
    outputs: {
        delivered: { label: L('Le llega', 'Gets it'), values: [true, false], valueLabels: { true: L('sí', 'yes'), false: L('no', 'no') } },
    },
    impossible: [],
    decide: decideDelivery,
    deliversTo,
    decideDelivery,
};
