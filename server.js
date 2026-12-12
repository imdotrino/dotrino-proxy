require('dotenv').config();
const http = require('http');
const WebSocket = require('ws');
const tokenManager = require('./tokenManager');
const { createRateLimiter } = require('./rateLimiter');
const { createUsageStats } = require('./usageStats');
const usageStats = createUsageStats();
const crypto = require('crypto');

// Configuración
const PORT = parseInt(process.env.PORT || '') || 4001;

// Almacenar conexiones activas: token -> {ws, ip, channel, connectedAt}
/** @type {Map<string, import('./types/index.js').Connection>} */
const activeConnections = new Map();

// Almacenar pares de conexión que se han comunicado
// Formato: "token1:token2" (tokens ordenados alfabéticamente)
/** @type {Set<string>} */
const connectionPairs = new Set();

// Almacenar canales públicos: channel -> [{token, publishedAt}, ...]
/** @type {Map<string, import('./types/index.js').ChannelEntry[]>} */
const publicChannels = new Map();
const MAX_CHANNEL_ENTRIES = 100;
const CHANNEL_ENTRY_EXPIRY_MS = 20 * 60 * 1000; // 20 minutos

// Observadores read-only de un canal: channel -> Set<token>. Reciben los eventos
// joined/left/disconnected del canal SIN figurar como miembros (no aparecen en
// list()). Pensado para el lobby: ver altas/bajas de salas en vivo sin tener que
// publicarse como una sala fantasma. (No persistente: se limpia al desconectar.)
/** @type {Map<string, Set<string>>} */
const channelWatchers = new Map();

// ----- Identidad opt-in y cola offline ----------------------------------
//
// Un cliente puede llamar a `identify` enviando un sobre firmado
// `{ op:'identify', token, ts }`. Eso enlaza su pubkey ECDSA con la
// conexión actual. Una vez identificado, otros clientes pueden direccionar
// mensajes por pubkey usando `to_publickey: [pk]`. Si el destinatario está
// online, se entrega de inmediato; si no, el mensaje queda encolado hasta
// 24h y se entrega cuando el destinatario vuelva a identificarse.
//
// Estado en memoria (sin disco). Tope global para no crecer sin límite.

// Una pubkey puede estar identificada simultáneamente desde varias
// conexiones (multi-instancia: web + extensión, dos pestañas, móvil...);
// los mensajes online se hacen fan-out a todos los tokens activos.
// La cola offline sigue siendo 1 sola por pubkey: el primer cliente que
// identifique drena la cola completa y se borra (los demás no la verán).
/** @type {Map<string, Set<string>>} */
const pubkeyToTokens = new Map();   // publickey JWK string -> Set<token>
/** @type {Map<string, string>} */
const tokenToPubkey = new Map();    // token -> publickey JWK string (1:1)
/** @type {Map<string, Set<string>>} */
const tokenToExtraPubkeys = new Map(); // token -> Set<pubkey> (bindings DELEGADOS por cert, p.ej. la maestra M)

// Persistencia durable (SQLite nativo). Solo lo no-efímero: la cola offline y
// las push subscriptions. Los Maps en RAM son el working set; SQLite el
// respaldo (write-through). Los mapas token<->pubkey NO se persisten.
const persist = require('./persistence');
const DB_FILE = process.env.PROXY_DB_FILE || './proxy-data.db';
persist.init(DB_FILE);

const OFFLINE_TTL_MS = 24 * 60 * 60 * 1000;          // 1 día
const IDENTIFY_TS_TOLERANCE_MS = 5 * 60 * 1000;       // ±5 min

/**
 * PARA QUIÉN va este `identify`. Desde `@dotrino/proxy-client` 0.18 el sobre lleva `aud`
 * con la URL del proxio al que se conecta, y aquí se comprueba contra `PROXY_AUDIENCE`.
 *
 * TODAVÍA NO SE RECHAZA, y esto es una MIGRACIÓN con condición de cierre escrita, no un
 * repliegue indefinido: hay doce repos y varios daemons (bóvedas, agentes, nodos de
 * contenido) que se identifican contra este proxio, y algunos corren en máquinas que no
 * administra nadie de aquí. Rechazar de golpe es la forma exacta del apagón del 1-2 de
 * septiembre: el que llama reintenta para siempre y el que atiende no dice nada.
 *
 * Así que primero se MIDE: cada identify sin destinatario se cuenta y se dice en el log,
 * con la llave, para saber quién falta. Cuando el contador esté a cero un tiempo, se pone
 * `PROXY_AUDIENCE_ENFORCE=1` y pasa a rechazarse — y entonces este bloque se queda con la
 * comprobación y sin el contador.
 *
 * Fecha objetivo de cierre: **2026-10-01**. Si llega sin cerrarse, es que sobra el plazo,
 * no que haga falta más.
 */
const PROXY_AUDIENCE = String(process.env.PROXY_AUDIENCE || '').trim().replace(/\/+$/, '') || null;
const PROXY_AUDIENCE_ENFORCE = process.env.PROXY_AUDIENCE_ENFORCE === '1';
/** @type {Map<string, number>} */
const identifyWithoutAudience = new Map();   // pubkey → cuántas veces (para saber a quién le falta)

// --- Federación s2s (opcional): reenviar mensajes por pubkey a proxies peer. ---
// Apagada si PROXY_PEERS está vacío → el proxy se comporta EXACTAMENTE como antes.
//
// NO son `const`, y esa es la diferencia que hace que la bóveda mande también aquí.
// El proxio nunca la espera para arrancar (se necesita a sí mismo para hablar con
// ella), así que su configuración llega SIEMPRE tarde: con estas dos clavadas al
// construir, la única forma de federar era tenerlas además en el `.env` de cada VPS
// —o sea, mantener a mano en dos sitios justo lo que distingue a una máquina de
// otra—. Ahora la federación se levanta cuando llega el bundle (`applyFederationConfig`),
// y el `.env` deja de ser necesario para esto: si está, arranca antes; si no, arranca
// al primer bundle.
/** @param {unknown} v @returns {string[]} */
const parsePeerList = (v) => String(v || '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
/** @param {unknown} v @returns {string | null} */
const parsePublicUrl = (v) => String(v || '').trim().replace(/\/+$/, '') || null;
let PROXY_PEERS = parsePeerList(process.env.PROXY_PEERS);
let PROXY_PUBLIC_URL = parsePublicUrl(process.env.PROXY_PUBLIC_URL);
const HOME_TTL_MS = Number(process.env.PROXY_HOME_TTL_MS || 7 * 24 * 60 * 60 * 1000); // 7 días

// Identidad criptográfica de ESTE nodo (llave del vault) + registro de peers.
// Sustituye al secreto simétrico `PROXY_FEDERATION_TOKEN`: cada nodo firma lo que
// manda y el receptor verifica contra la pubkey pineada del emisor, así que un
// nodo no puede hablar en nombre de otro ni hace falta compartir un secreto.
const nodeIdentityLib = require('./nodeIdentity');
const { PeerRegistry } = require('./peers');
const { serviceDir } = require('./vaultSecrets');
// La identidad se carga en `initNodeIdentity()`, no aquí: leer el archivo del
// vault es asíncrono (viene cifrado en reposo y lo descifra su lib). Hasta que
// eso ocurra el nodo es "sin identidad", que es un estado que ya sabe manejar.
/** @type {import('./types/index.js').NodeIdentity | null} */
let nodeIdentity = null;
/** @type {Promise<import('./types/index.js').NodeIdentity | null> | null} */
let nodeIdentityReady = null;
const peerRegistry = new PeerRegistry({
    urls: PROXY_PEERS, identity: null, persist, log: (...a) => console.log(...a)
});
const s2sReplay = new nodeIdentityLib.ReplayWindow();

// Malla s2s: un WebSocket persistente por peer. Es el camino PRINCIPAL de la
// federación; `POST /federate` queda como reserva para cuando el enlace está
// caído (y para peers que aún no lo hablen).
const { Mesh } = require('./mesh');
const mesh = new Mesh({
    urls: PROXY_PEERS,
    identity: null,   // llega en `initNodeIdentity()`, antes de `mesh.start()`
    registry: peerRegistry,
    log: (...a) => console.log(...a),
    onDeliver: (payload) => {
        try {
            const { toPubkey, fromPubkey, message, queuedAt, expiresAt, ephemeral, quiet, app } = payload || {};
            if (typeof toPubkey !== 'string' || message === undefined) return;
            deliverFederated(toPubkey, wireBody.fromJson(message), fromPubkey || null, queuedAt, expiresAt, ephemeral === true, quiet === true, appOf(app))
                .catch((e) => console.warn('[mesh] federated delivery failed:', e.message));
        } catch (e) { console.warn('[mesh] federated delivery failed:', /** @type {Error} */ (e).message); }
    },
    // Un peer nos manda un mensaje dirigido a una INSTANCIA nuestra.
    onRelay: (payload, link) => {
        try {
            const r = deliverRelayed(payload, link);
            // La instancia ya no está aquí: se le dice al nodo que lo mandó, que se lo dice a
            // quien escribió (`message_sent.failed`). Sin esto el mensaje moría callado, y el
            // cliente no lo reenviaba a la cola por pubkey.
            if (r.failed && payload && payload.rid) {
                link.send('relay-failed', { rid: payload.rid, toInstance: payload.toInstance }, { retain: false });
            }
        }
        catch (e) { console.warn('[mesh] relay failed:', /** @type {Error} */ (e).message); }
    },
    // El nodo dueño dice que la instancia a la que relayamos ya no existe.
    onRelayFailed: (payload) => {
        try {
            const pending = pendingRelays.get(payload && payload.rid);
            if (!pending) return;
            clearTimeout(pending.timer);
            pendingRelays.delete(payload.rid);
            const response = { type: 'message_sent', sent: 0, total: 1, failed: [pending.toInstance] };
            applyMessageIds(response, pending.message);
            try { pending.ws.send(JSON.stringify(response)); } catch (_) {}
        } catch (e) { console.warn('[mesh] relay-failed failed:', /** @type {Error} */ (e).message); }
    },
    // Un peer nos avisa que una instancia suya, con la que teníamos par, se fue.
    onPeerGone: (payload) => {
        try { handleRemotePeerGone(payload); }
        catch (e) { console.warn('[mesh] peer-gone failed:', /** @type {Error} */ (e).message); }
    },
    // Un peer nos pide canjear una cita que emitimos NOSOTROS.
    onPairRedeem: (payload, link) => {
        try {
            const { rid, code } = payload || {};
            const r = pairingCodes.redeem(code);
            link.send('pair-result', r.error
                ? { rid, ok: false, code: r.code, error: r.error }
                : { rid, ok: true, instance: r.instance, publickey: r.pubkey || null },
            { retain: false });
        } catch (e) { console.warn('[mesh] pair-redeem failed:', /** @type {Error} */ (e).message); }
    },
    // Un peer opera sobre un canal del que NOSOTROS somos dueños.
    onChanOp: (payload, link) => {
        try { handleRemoteChannelOp(payload, link); }
        catch (e) { console.warn('[mesh] chan-op failed:', /** @type {Error} */ (e).message); }
    },
    // El nodo dueño contesta la operación de canal que le pedimos.
    onChanResult: (payload) => {
        try {
            const pending = pendingChanOps.get(payload && payload.rid);
            if (!pending) return;   // ya venció el timeout
            clearTimeout(pending.timer);
            pendingChanOps.delete(payload.rid);
            const response = { ...payload.frame };
            applyMessageIds(response, pending.message);
            try { pending.ws.send(JSON.stringify(response)); } catch (_) {}
        } catch (e) { console.warn('[mesh] chan-result failed:', /** @type {Error} */ (e).message); }
    },
    // Un peer nos reparte un anuncio de llave de cifrado. Se verifica igual que si
    // viniera de un cliente: la malla no da confianza, la firma sí.
    onEncPub: (payload) => {
        try {
            const { data, signature } = payload || {};
            storeEncPub(data, signature);
        } catch (e) { console.warn('[mesh] encpub failed:', /** @type {Error} */ (e).message); }
    },
    // El nodo dueño nos manda un evento de canal para una conexión nuestra.
    onChanEvent: (payload) => {
        try { deliverChannelEvent(payload); }
        catch (e) { console.warn('[mesh] chan-event failed:', /** @type {Error} */ (e).message); }
    },
    // Un candidato contesta el canje que le pedimos. Se ACUMULAN las respuestas
    // afirmativas: la decisión se toma con todas, nunca con la primera.
    onPairResult: (payload) => {
        try {
            const { rid } = payload || {};
            const pending = pendingRedeems.get(rid);
            if (!pending) return;   // ya se resolvió o venció el timeout
            pending.received++;
            if (payload.ok && payload.instance) {
                pending.replies.push({ instance: payload.instance, pubkey: payload.publickey || null });
            }
            // `resolve` se pone al crear el pendiente, antes de guardarlo en el mapa.
            if (pending.received >= pending.expected) /** @type {() => void} */ (pending.resolve)();
        } catch (e) { console.warn('[mesh] pair-result failed:', /** @type {Error} */ (e).message); }
    }
});

/**
 * Carga la identidad del nodo y se la reparte a quien firma con ella. Corre UNA
 * vez, al arrancar (`start()` la espera antes de escuchar), y por eso el registro
 * y la malla se construyen sin identidad y la reciben aquí.
 *
 * Es asíncrono porque el archivo del vault viene cifrado en reposo y lo descifra
 * su propia lib (ESM). No se hace en caliente: cambiar la identidad de un nodo
 * cambia su id, y eso es un reinicio, no un ajuste.
 */
async function initNodeIdentity() {
    if (nodeIdentityReady) return nodeIdentityReady;
    nodeIdentityReady = (async () => {
        try { nodeIdentity = await nodeIdentityLib.loadNodeIdentity(serviceDir()); }
        catch (e) { console.error('[fed] invalid node identity:', /** @type {Error} */ (e).message); nodeIdentity = null; }
        // Las instancias que emite este nodo llevan su id delante: es lo que las
        // hace únicas en todo el ecosistema y ruteables sin preguntarle a nadie.
        // El id se DERIVA de la llave del nodo, así que nadie puede usar el ajeno.
        tokenManager.setNodeId(nodeIdentity && nodeIdentity.nodeId);
        peerRegistry.setIdentity(nodeIdentity);
        mesh.setIdentity(nodeIdentity);
        return nodeIdentity;
    })();
    return nodeIdentityReady;
}

// ¿Ya se levantó la federación? Se arranca UNA vez, y puede ser en dos momentos
// distintos: al escuchar (si los peers venían del `.env`) o cuando llega la
// configuración de la bóveda (el caso normal desde que el `.env` no hace falta).
let federationStarted = false;
let pinsLoaded = false;

/**
 * Rehidrata los pineos de SQLite. Se hace AL ARRANCAR, aunque todavía no haya
 * peers configurados, y no dentro de `startFederation`: lo pineado no depende de
 * la lista —es quién ya conozco, no a quién busco— y un peer que nos llama
 * mientras esperamos a la bóveda tiene que poder entrar.
 *
 * Sin esto había una ventana real: el proxio que arranca sin `PROXY_PEERS` en su
 * `.env` (o sea, el caso normal ahora) rechazaba el enlace entrante del otro nodo
 * con «nodo entrante desconocido» hasta que llegara el bundle. El peer reintenta,
 * así que se arreglaba solo, pero era ruido con pinta de fallo de seguridad.
 */
function loadPeerPins() {
    if (pinsLoaded) return;
    pinsLoaded = true;
    const restored = peerRegistry.load();
    if (restored) console.log(`[fed] restored ${restored} pinned peer(s) from disk`);
}

/**
 * Levanta la federación con los peers que haya AHORA. Idempotente: llamarla de
 * nuevo no reconecta nada, solo sirve para el segundo momento posible (el bundle
 * de la bóveda llegando después de que el servidor ya escucha).
 *
 * @returns {boolean} si quedó andando
 */
function startFederation() {
    if (federationStarted) return true;
    if (!PROXY_PEERS.length) return false;
    console.log(`[fed] federation active with ${PROXY_PEERS.length} peer(s): ${PROXY_PEERS.join(', ')}`);
    if (!nodeIdentity) {
        // Sin identidad no se puede firmar ni verificar: la federación queda
        // inerte en vez de caer al secreto compartido de antes. Se dice fuerte
        // porque el síntoma (nada cruza) es idéntico a no tener peers.
        console.error('[fed] THIS NODE HAS NO IDENTITY (vault-service/service-identity.json is missing):');
        console.error('[fed] cannot sign or accept s2s frames. Enroll the node: node enroll-vault.js …');
        return false;
    }
    console.log(`[fed] node identity ready — id ${nodeIdentity.nodeId}`);
    loadPeerPins();
    peerRegistry.discoverAll().catch((e) => console.warn('[fed] initial discovery failed:', e.message));
    peerRegistry.startRefresh();
    mesh.start();
    federationStarted = true;
    return true;
}

/**
 * Re-lee del entorno lo que configura la federación, DESPUÉS de que la bóveda
 * volcó su bundle encima. Es lo que hace que `PROXY_PEERS`/`PROXY_PUBLIC_URL` ya
 * no tengan que estar en el `.env` de cada VPS.
 *
 * Por qué esto sí se re-aplica en caliente y casi nada más: la federación no es
 * el transporte. Levantar la malla más tarde no le cambia nada a un cliente
 * conectado —sigue mandando y recibiendo igual—, mientras que un `PORT` o un
 * `HOST` a mitad de vuelo sí serían otro servidor. Lo caro sería lo contrario:
 * quedarse sin federar hasta que alguien reinicie a mano.
 *
 * La lista puede además CAMBIAR (se suma o se quita un nodo): se ajusta la malla
 * en vez de reiniciar, y el peer que se va conserva su pineo, igual que hoy —
 * quitarlo de la lista no lo desconoce, para eso está `deletePeerNode`.
 */
function applyFederationConfig(log = console.log) {
    const publicUrl = parsePublicUrl(process.env.PROXY_PUBLIC_URL);
    if (publicUrl !== PROXY_PUBLIC_URL) {
        PROXY_PUBLIC_URL = publicUrl;
        // Se usa al responder `/node`, así que no hay nada que reiniciar: el
        // próximo peer que venga a pinearme ya lee la buena.
        log(`[fed] public URL from the vault: ${PROXY_PUBLIC_URL || '(none)'}`);
    }
    const peers = parsePeerList(process.env.PROXY_PEERS);
    if (peers.join(',') !== PROXY_PEERS.join(',')) {
        PROXY_PEERS = peers;
        peerRegistry.setUrls(peers);
        mesh.setUrls(peers);
        log(`[fed] peers from the vault: ${peers.length ? peers.join(', ') : '(none)'}`);
        if (federationStarted) peerRegistry.discoverAll().catch((e) => log('[fed] discovery failed: ' + e.message));
    }
    startFederation();
}

// Citas de emparejamiento: el código corto que ve un humano. Ver pairingCodes.js.
const { PairingCodes } = require('./pairingCodes');
const { ActaCache } = require('./actaCache');
/** Las últimas actas de cada cuenta (ver `actaCache.js`): una caché, no una fuente de verdad. */
const actaCache = new ActaCache();
const pairingCodes = new PairingCodes();

// Mensajes relayados a una instancia de otro nodo, esperando por si el dueño dice que ya
// no existe: rid -> { ws, message, toInstance, timer }. Si en 15 s no dice nada, llegó.
const wireBody = require('./body');
/** @type {Map<string, import('./types/index.js').PendingRelay>} */
const pendingRelays = new Map();
let relaySeq = 0;

// Canjes de cita esperando respuesta del nodo dueño: id -> {ws, message, timer}
/** @type {Map<string, import('./types/index.js').PendingRedeem>} */
const pendingRedeems = new Map();
let redeemSeq = 0;

// Instancias REMOTAS con las que alguna conexión local tiene par:
// instance remota -> pubkey del nodo dueño. Sirve para avisar la baja al nodo
// correcto cuando se corta de este lado, sin tener que recorrer la malla entera.
/** @type {Map<string, string>} */
const remoteInstances = new Map();

/**
 * Entrega un mensaje que un peer relayó hacia una instancia NUESTRA.
 * Es la contraparte del ruteo por prefijo: el nodo dueño es el único que puede
 * resolver la instancia, y también el que registra el par de este lado.
 */
/**
 * @param {any} payload  JSON de otro nodo
 * @param {import('./types/index.js').MeshReplyChannel} link
 * @returns {{ failed: true } | { delivered: true, failed?: undefined }}
 */
function deliverRelayed(payload, link) {
    const { toInstance, fromInstance, fromPubkey, message } = payload || {};
    if (typeof toInstance !== 'string' || message === undefined) return { failed: true };
    const conn = activeConnections.get(toInstance);
    if (!conn) return { failed: true };
    try {
        wireBody.sendMessage(conn.ws, { type: 'message', from: fromInstance || null, from_publickey: fromPubkey || null }, wireBody.fromJson(message));
    } catch (_) { return { failed: true }; }
    if (fromInstance) {
        connectionPairs.add(createPairKey(toInstance, fromInstance));
        const owner = ownerNodeOf(fromInstance);
        if (owner) remoteInstances.set(fromInstance, owner.pubkey);
    }
    return { delivered: true };
}

/**
 * Un peer avisa que una instancia SUYA se desconectó. Se notifica a las
 * conexiones locales que tenían par con ella y se limpia el par.
 *
 * Sin esto, un corte del otro lado dejaba fantasmas para siempre: la app seguía
 * mostrando al otro conectado, WebRTC no cerraba su peer y el lobby no liberaba
 * el asiento.
 */
/** @param {any} payload  JSON de otro nodo */
function handleRemotePeerGone(payload) {
    const gone = payload && payload.instance;
    if (typeof gone !== 'string') return;
    notifyPairedClients(gone);
    remoteInstances.delete(gone);
}

/**
 * Al cerrarse una conexión local, avisa a los nodos que tienen instancias
 * pareadas con ella. Un aviso por nodo, no uno por par.
 */
/**
 * @param {string} instance
 * @returns {number} a cuántos nodos se avisó
 */
function notifyRemotePeersOfDisconnect(instance) {
    if (!mesh.hasLinks()) return 0;
    /** @type {Set<string>} */
    const nodes = new Set();
    for (const pairKey of connectionPairs) {
        const [t1, t2] = pairKey.split(':');
        if (t1 !== instance && t2 !== instance) continue;
        const other = t1 === instance ? t2 : t1;
        const nodePubkey = remoteInstances.get(other);
        if (nodePubkey) nodes.add(nodePubkey);
    }
    for (const nodePubkey of nodes) {
        mesh.sendTo(nodePubkey, 'peer-gone', { instance });
    }
    return nodes.size;
}

/** ¿A qué nodo pertenece esta instancia? null = a este (o no se sabe). */
/**
 * @param {unknown} instance
 * @returns {import('./types/index.js').Peer | null}
 */
function ownerNodeOf(instance) {
    const L = nodeIdentityLib.NODE_ID_LEN;
    if (!nodeIdentity || typeof instance !== 'string' || instance.length <= L) return null;
    const id = instance.slice(0, L);
    if (id === nodeIdentity.nodeId) return null;   // es mía
    return peerRegistry.byNodeId(id);              // null si no conozco ese nodo
}

/**
 * ¿A qué nodo pertenece este CANAL?
 *
 * Un canal puede llevar delante el prefijo del nodo dueño: `P1/mesa-42`. Ese
 * nodo es el único que guarda su membresía, y los demás le pasan las operaciones
 * (publicar, listar, contar). Así un servicio vive siempre en el mismo proxio y
 * dos personas en nodos distintos SÍ se ven en la misma lista.
 *
 * La alternativa —que cada nodo pregunte a todos y mezcle— tiene dos problemas:
 * el coste de cada consulta crece con la malla, y cada nodo peer se entera de
 * quién está en qué canal aunque no tenga a nadie ahí. Con dueño, esa metadata
 * la ve un solo nodo: el que el propio servicio eligió.
 *
 * Un canal SIN prefijo es local, como siempre.
 * @returns {{owner:Object|null, local:boolean, known:boolean}}
 */
/**
 * @param {unknown} name
 * @returns {import('./types/index.js').ChannelHome}
 */
function channelOwnerOf(name) {
    const L = nodeIdentityLib.NODE_ID_LEN;
    if (typeof name !== 'string') return { owner: null, local: true, known: true };
    const sep = name.indexOf('/');
    if (sep !== L) return { owner: null, local: true, known: true };
    const id = name.slice(0, L);
    if (!nodeIdentityLib.isValidNodeId(id)) return { owner: null, local: true, known: true };
    if (nodeIdentity && id === nodeIdentity.nodeId) return { owner: null, local: true, known: true };
    const peer = peerRegistry.byNodeId(id);
    return peer ? { owner: peer, local: false, known: true } : { owner: null, local: false, known: false };
}

// Operaciones de canal esperando respuesta del nodo dueño: rid -> {ws, message, timer}
/** @type {Map<string, import('./types/index.js').PendingChanOp>} */
const pendingChanOps = new Map();
let chanOpSeq = 0;

/**
 * Manda una operación de canal al nodo dueño y contesta al cliente cuando llega
 * la respuesta. Si el enlace no está o el dueño no contesta, se responde error:
 * quedarse callado dejaría al cliente esperando para siempre.
 */
/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 * @param {import('./types/index.js').Peer} owner
 * @param {string} op
 * @param {Record<string, unknown>} payload
 * @returns {boolean}
 */
function forwardChannelOp(ws, message, owner, op, payload) {
    const rid = `c${++chanOpSeq}`;
    const timer = setTimeout(() => {
        const p = pendingChanOps.get(rid);
        if (!p) return;
        pendingChanOps.delete(rid);
        const e = { type: 'error', code: 'owner-timeout', error: `the channel owner node did not answer (${op})` };
        applyMessageIds(e, p.message);
        try { p.ws.send(JSON.stringify(e)); } catch (_) {}
    }, 6000);
    if (timer.unref) timer.unref();
    pendingChanOps.set(rid, { ws, message, timer });
    if (!mesh.sendTo(owner.pubkey, 'chan-op', { rid, op, ...payload }, { retain: false })) {
        clearTimeout(timer);
        pendingChanOps.delete(rid);
        const e = { type: 'error', code: 'no-owner-link', error: 'no link to the channel owner node' };
        applyMessageIds(e, message);
        try { ws.send(JSON.stringify(e)); } catch (_) {}
        return false;
    }
    return true;
}

/**
 * Somos el DUEÑO del canal y un peer nos pide operar sobre él en nombre de una
 * conexión suya. La instancia que nos pasa es direccionable desde cualquier
 * nodo, así que se guarda tal cual: para el resto de los miembros es un miembro
 * más, y escribirle funciona igual que si fuera local.
 */
/**
 * @param {any} payload  JSON de otro nodo
 * @param {import('./types/index.js').MeshReplyChannel} link
 */
function handleRemoteChannelOp(payload, link) {
    const { rid, op, channel, instance } = payload || {};
    const reply = (/** @type {Record<string, unknown>} */ frame) => link.send('chan-result', { rid, frame }, { retain: false });
    const timestamp = new Date().toISOString();

    if (op === 'publish') {
        if (typeof instance !== 'string') return reply({ type: 'error', code: 'no-instance', error: 'publish without an instance' });
        addToPublicChannel(channel, instance);
        notifyChannelMembersOfJoin(instance, channel);
        return reply({ type: 'published', channel, timestamp });
    }
    if (op === 'unpublish') {
        removeFromPublicChannel(channel, instance);
        notifyChannelMembersOfLeave(instance, channel);
        return reply({ type: 'unpublished', channel, timestamp });
    }
    if (op === 'watch') {
        let set = channelWatchers.get(channel);
        if (!set) { set = new Set(); channelWatchers.set(channel, set); }
        set.add(instance);
        const tokens = getChannelTokens(channel);
        return reply({ type: 'watched', channel, tokens, count: tokens.length, timestamp });
    }
    if (op === 'unwatch') {
        const set = channelWatchers.get(channel);
        if (set) { set.delete(instance); if (set.size === 0) channelWatchers.delete(channel); }
        return reply({ type: 'unwatched', channel, timestamp });
    }
    if (op === 'list') {
        const tokens = getChannelTokens(channel);
        return reply({ type: 'channel_list', channel, tokens, count: tokens.length, maxEntries: MAX_CHANNEL_ENTRIES, timestamp });
    }
    if (op === 'count') {
        const tokens = getChannelTokens(channel);
        return reply({ type: 'channel_count', channel, count: tokens.length, maxEntries: MAX_CHANNEL_ENTRIES, timestamp });
    }
    reply({ type: 'error', code: 'unknown-op', error: `unknown channel operation: ${op}` });
}

/** Entrega a una conexión local un frame de canal que mandó el nodo dueño. */
/** @param {any} payload  JSON de otro nodo */
function deliverChannelEvent(payload) {
    const { toInstance, frame } = payload || {};
    if (typeof toInstance !== 'string' || !frame) return;
    const conn = activeConnections.get(toInstance);
    if (!conn || conn.ws.readyState !== WebSocket.OPEN) return;
    try { conn.ws.send(JSON.stringify(frame)); } catch (_) {}
}

/**
 * Manda un frame de canal a un miembro, esté donde esté. Si la instancia es de
 * otro nodo, va por la malla. Es lo que hace que un miembro remoto se entere de
 * las altas y bajas: sin esto, el que está en otro proxio nunca recibía
 * `joined`/`left`/`disconnected` y se le quedaba la sala congelada.
 */
/**
 * @param {string} instance
 * @param {Record<string, unknown>} frame
 * @returns {boolean}
 */
function sendChannelFrameTo(instance, frame) {
    const conn = activeConnections.get(instance);
    if (conn && conn.ws.readyState === WebSocket.OPEN) {
        try { conn.ws.send(JSON.stringify(frame)); return true; } catch (_) { return false; }
    }
    const owner = ownerNodeOf(instance);
    if (!owner) return false;
    return mesh.sendTo(owner.pubkey, 'chan-event', { toInstance: instance, frame }, { retain: false });
}
// ----- directorio de llaves de CIFRADO ------------------------------------
//
// ESTE SERVIDOR ES UN BUZÓN, NO UNA AUTORIDAD. Guarda el anuncio firmado con el que una
// identidad dice «se me sella a esta llave» y se lo da a quien pregunte, entero: quien
// pregunta verifica la firma contra la pubkey a la que va a escribir. Si aquí se
// cambiara la llave por otra, el cliente lo nota y no manda nada — ni sellado ni en
// claro. Por eso se guarda el sobre completo y nunca solo la llave.
//
// Persistente a propósito: el destinatario de un mensaje encolado 24 h está, por
// definición, desconectado, y sin esto no se le podría sellar justo cuando más falta
// hace.
const ENCPUB_TTL_MS = Number(process.env.PROXY_ENCPUB_TTL_MS || 90 * 24 * 60 * 60 * 1000); // 90 días
const ENCPUB_AUD = 'dotrino:encpub';
// Tope de una consulta. Una sala pregunta por varios de golpe; nadie necesita barrer.
const MAX_ENCPUB_LOOKUP = Number(process.env.PROXY_MAX_ENCPUB_LOOKUP || 32);
// Tolerancia del `ts` del anuncio: el mismo criterio que `identify` (±5 min) pero solo
// por arriba. Un anuncio VIEJO es legítimo — el nodo que arranca rehidrata los suyos y
// la malla reparte los de los demás —; uno del futuro no.
const ENCPUB_FUTURE_TOLERANCE_MS = IDENTIFY_TS_TOLERANCE_MS;

/** pubkey -> { data, signature, ts }. Working set en RAM sobre la tabla. */
/** @type {Map<string, import('./types/index.js').EncPubEntry>} */
const encPubs = new Map();

/**
 * ¿Es un anuncio válido, y lo firmó quien dice? Misma verificación que hace el cliente,
 * porque un anuncio entra por dos puertas: un cliente suyo o un peer de la malla.
 */
/**
 * @param {any} data  el anuncio, sin validar
 * @param {unknown} signature
 * @returns {data is import('./types/index.js').EncPubStatement}
 */
function verifyEncPubStatement(data, signature) {
    if (!data || typeof signature !== 'string') return false;
    if (data.v !== 1 || data.op !== 'encpub' || data.aud !== ENCPUB_AUD) return false;
    if (typeof data.publickey !== 'string' || !data.publickey) return false;
    if (!Number.isFinite(data.ts) || data.ts > Date.now() + ENCPUB_FUTURE_TOLERANCE_MS) return false;
    if (typeof data.encpub !== 'string' || !data.encpub) return false;
    let encJwk;
    try { encJwk = JSON.parse(data.encpub); } catch (_) { return false; }
    // Se comprueba la FORMA de la llave anunciada: una llave rota no falla al guardarla,
    // falla mucho después y del lado del que intenta sellar.
    if (encJwk.kty !== 'EC' || encJwk.crv !== 'P-256' ||
        typeof encJwk.x !== 'string' || typeof encJwk.y !== 'string') return false;
    let pubJwk;
    try { pubJwk = JSON.parse(data.publickey); } catch (_) { return false; }
    return verifySignatureWithJWK(data, signature, pubJwk);
}

/**
 * Guarda un anuncio si es válido y más nuevo que el que había.
 * @returns {boolean} si quedó guardado (sirve para no reenviar por la malla lo repetido)
 */
/**
 * @param {unknown} data
 * @param {unknown} signature
 * @returns {boolean} si se guardó (es nuevo y vale)
 */
function storeEncPub(data, signature) {
    if (typeof signature !== 'string' || !verifyEncPubStatement(data, signature)) return false;
    const prev = encPubs.get(data.publickey);
    // NUNCA HACIA ATRÁS: sin esto, reenviar un anuncio viejo devolvería a alguien a una
    // llave que ya no usa, y sus mensajes se volverían ilegibles sin que nadie tocara nada.
    if (prev && prev.ts >= data.ts) return false;
    encPubs.set(data.publickey, { data, signature, ts: data.ts });
    try { persist.upsertEncPub(data.publickey, JSON.stringify(data), signature, data.ts, Date.now()); }
    catch (e) { console.warn('[encpub] could not persist announcement:', /** @type {Error} */ (e).message); }
    return true;
}

for (const row of persist.loadEncPubs(Date.now() - ENCPUB_TTL_MS)) {
    try {
        const data = JSON.parse(row.data);
        encPubs.set(row.pubkey, { data, signature: row.signature, ts: row.ts });
    } catch (_) { /* fila ilegible: se regenera con el próximo anuncio */ }
}

// "Soy el home de estas pubkeys" (identificaron acá). Set en RAM + respaldo SQLite.
const homePubkeys = new Set(persist.loadHomes(Date.now() - HOME_TTL_MS));
/** @param {string} pubkey */
function registerHome(pubkey) {
    homePubkeys.add(pubkey);
    try { persist.upsertHome(pubkey, Date.now()); } catch (_) {}
}
// ¿Este proxy es responsable de encolar para pubkey? (identificó acá, o está online acá, o
// es una bóveda que se despierta desde acá: esa puede dormir más que el TTL del home, y su
// registro es permanente — se quita solo cuando su URL contesta que ya no existe).
/** @param {string} pubkey @returns {boolean} */
function isHome(pubkey) { return homePubkeys.has(pubkey) || pubkeyToTokens.has(pubkey) || !!pushSubscriptions.get(pubkey)?.has(WAKE_APP); }

// Reenvía un mensaje por pubkey a todos los peers (fire-and-forget). El payload
// va opaco (cifrado E2E por el cliente); los proxies son tránsito ciego.
// El sobre va FIRMADO con la llave de este nodo: el receptor sabe quién se lo
// mandó sin que haya ningún secreto compartido de por medio. `ts` + `nonce`
// cierran el replay (una trama capturada no se puede reenviar indefinidamente).
/**
 * @param {string} toPubkey
 * @param {unknown} msgBody
 * @param {string | null} fromPubkey
 * @param {number} queuedAt
 * @param {number} expiresAt
 * @param {boolean} [ephemeral]
 * @param {boolean} [quiet]
 * @param {string | null} [app]
 */
function forwardToPeers(toPubkey, msgBody, fromPubkey, queuedAt, expiresAt, ephemeral = false, quiet = false, app = null) {
    if (!PROXY_PEERS.length) return;
    if (!nodeIdentity) return;  // sin identidad no se puede firmar → no se federa

    // Camino principal: la malla. Va ordenado por socket, con acuse y reenvío
    // tras reconectar, y funciona aunque el peer esté detrás de NAT.
    //
    // Se usa TAMBIÉN con el enlace caído, a propósito: el link guarda la trama y
    // la manda al reconectar. Preguntar `anyReady()` y caer al POST cuando el
    // peer estaba abajo era justo lo contrario de lo que hace falta — el POST
    // fallaba contra un peer muerto y la trama no quedaba en ningún buffer, así
    // que el mensaje solo existía en la cola local del emisor, donde el
    // destinatario (que vive en OTRO nodo) no lo iba a ver nunca.
    if (mesh.hasLinks()) {
        // Un efímero NO se guarda para reenviar: si el enlace está caído, para
        // cuando vuelva ya no sirve. Se intenta ahora o no se intenta.
        mesh.broadcastDeliver({ toPubkey, fromPubkey, message: msgBody, queuedAt, expiresAt, ephemeral, quiet, app }, { retain: !ephemeral });
        return;
    }

    // Reserva: POST firmado, para peers configurados sin enlace de malla.
    const body = {
        v: 1, op: 'deliver',
        from: nodeIdentity.pubkey,
        ts: Date.now(),
        nonce: nodeIdentityLib.newNonce(),
        toPubkey, fromPubkey, message: wireBody.toJson(msgBody), queuedAt, expiresAt, ephemeral, quiet, app
    };
    const payload = JSON.stringify({ body, signature: nodeIdentityLib.signBody(nodeIdentity, body) });
    for (const peer of PROXY_PEERS) {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 5000);
        fetch(`${peer}/federate`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: payload, signal: ctrl.signal
        }).catch(e => console.warn(`[fed] forward to ${peer} failed:`, e.message)).finally(() => clearTimeout(t));
    }
}

// Aplica un mensaje federado recibido de un peer: entrega a instancias locales,
// o encola SÓLO si este proxy es el home del destinatario. NO re-reenvía (sin loops).
/**
 * @param {string} toPubkey
 * @param {unknown} msgBody
 * @param {string | null} fromPubkey
 * @param {number | undefined} queuedAt
 * @param {number | undefined} expiresAt
 * @param {boolean} [ephemeral]
 * @param {boolean} [quiet]
 * @param {string | null} [app]
 * @returns {Promise<{ delivered: number } | { dropped: true } | { failed: true, code: string } | { queued: true }>}
 */
async function deliverFederated(toPubkey, msgBody, fromPubkey, queuedAt, expiresAt, ephemeral = false, quiet = false, app = null) {
    const set = pubkeyToTokens.get(toPubkey);
    let delivered = 0;
    if (set) {
        for (const tk of set) {
            const conn = activeConnections.get(tk);
            if (!conn || !deliversTo('live', app, conn.app)) continue;
            try {
                wireBody.sendMessage(conn.ws, { type: 'message', from: null, from_publickey: fromPubkey }, msgBody);
                delivered++;
            } catch (_) {}
        }
    }
    if (delivered > 0) {
        // EN VIVO TAMBIÉN TIMBRA (ver handlePubkeyAddressedMessage).
        if (!quiet && !ephemeral) ringPush(toPubkey, app, ringHint(msgBody));
        return { delivered };
    }
    // Efímero: o llegaba ahora o no llega. No se encola ni siendo el home.
    if (ephemeral) return { dropped: true };
    if (isHome(toPubkey)) {
        const bytes = bytesOfMessage(msgBody);
        try {
            await enqueueOffline(toPubkey, {
                from: null, fromPubkey, message: msgBody,
                queuedAt: queuedAt || Date.now(),
                expiresAt: expiresAt || (Date.now() + OFFLINE_TTL_MS), bytes, app
            });
        } catch (e) {
            console.error(`[queue] federated message could not be queued (${/** @type {NodeJS.ErrnoException} */ (e).code || 'error'}): ${/** @type {Error} */ (e).message}`);
            return { failed: true, code: /** @type {NodeJS.ErrnoException} */ (e).code || 'queue-unavailable' };
        }
        if (!quiet) ringPush(toPubkey, app, ringHint(msgBody));
        return { queued: true };
    }
    return { dropped: true };
}

// ----- Dónde viven los mensajes en tránsito ------------------------------
//
// Con `PROXY_CONTENT_URL`, el CUERPO de cada mensaje encolado va al dotrino-content de la
// cuenta del proxio (contentQueue.js) y aquí solo queda el índice. Sin ella, como siempre:
// el cuerpo en SQLite y en RAM. Es una elección del despliegue, no un repliegue: con la
// variable puesta y el node caído o ajeno, la cola NO acepta mensajes y lo dice.
const { createContentQueue } = require('./contentQueue');
const PROXY_CONTENT_URL = (process.env.PROXY_CONTENT_URL || '').trim();
const contentQueue = PROXY_CONTENT_URL
    ? createContentQueue({
        url: PROXY_CONTENT_URL,
        // La cuenta del proxio es la `iss` con la que se enroló: la misma huella con la
        // que el node de content estampa su `owner`.
        owner: async () => {
            if (!nodeIdentity || !nodeIdentity.iss) return null;
            const { pubkeyId } = await import('@dotrino/identity/capabilities');
            return pubkeyId(nodeIdentity.iss);
        }
    })
    : null;

// Los topes se miden sobre lo que ocupa la cola. En SQLite eso es disco y RAM de este
// proceso, y 1 MB por destinatario alcanza para texto. En el content caben imágenes: el
// node tiene su propia cuota (`--max-gb`) y aquí solo se acota que nadie la acapare.
const MAX_QUEUE_PER_PUBKEY = 200;                     // mensajes
// 64 MB: el pilar deja esperar mensajes de hasta 8 MB de archivo (~14 MB sellados), y así
// caben unos cuatro por destinatario.
const MAX_BYTES_PER_PUBKEY = contentQueue ? 64 * 1024 * 1024 : 1 * 1024 * 1024;
const MAX_TOTAL_QUEUE_BYTES = contentQueue ? 512 * 1024 * 1024 : 64 * 1024 * 1024;
let totalQueueBytes = 0;

// publickey -> array<QueuedMsg>. Cada QueuedMsg lleva su `id` de fila SQLite
// para poder borrarlo del disco al entregar/evictar, y `cid` si su cuerpo está en el
// content (entonces no lleva `message`). Se rehidrata al arrancar.
const offlineQueues = persist.loadOfflineQueue(Date.now());
for (const q of offlineQueues.values()) {
    for (const item of q) totalQueueBytes += item.bytes || 0;
}
if (offlineQueues.size) {
    console.log(`[persist] offline queue rehydrated: ${offlineQueues.size} pubkey(s), ${totalQueueBytes} bytes`);
}

/** @param {unknown} m @returns {number} */
function bytesOfMessage(m) {
    return wireBody.bodyBytes(m);
}

/**
 * Saca de la cuenta, del disco y del content lo que ya se entregó o se descartó.
 * @param {import('./types/index.js').QueuedItem[]} items
 * @returns {Promise<unknown>}
 */
function forgetQueued(items) {
    if (!items.length) return Promise.resolve();
    /** @type {number[]} */
    const ids = [];
    /** @type {Promise<void>[]} */
    const removing = [];
    for (const item of items) {
        totalQueueBytes -= item.bytes || 0;
        if (item.id != null) ids.push(item.id);
        if (item.cid && contentQueue) removing.push(contentQueue.remove(item.cid));
    }
    persist.deleteQueuedByIds(ids);
    return Promise.all(removing);
}

/** @param {string} pubkey */
function trimQueueByCaps(pubkey) {
    const q = offlineQueues.get(pubkey);
    if (!q) return;
    /** @type {import('./types/index.js').QueuedItem[]} */
    const dropped = [];
    // `shift()` no da undefined: el bucle mira el largo antes.
    while (q.length > MAX_QUEUE_PER_PUBKEY) dropped.push(/** @type {import('./types/index.js').QueuedItem} */ (q.shift()));
    let bytes = q.reduce((a, x) => a + (x.bytes || 0), 0);
    while (bytes > MAX_BYTES_PER_PUBKEY && q.length) {
        const d = /** @type {import('./types/index.js').QueuedItem} */ (q.shift());
        bytes -= d.bytes || 0;
        dropped.push(d);
    }
    forgetQueued(dropped);
    if (q.length === 0) offlineQueues.delete(pubkey);
}

function evictGloballyIfOverCap() {
    if (totalQueueBytes <= MAX_TOTAL_QUEUE_BYTES) return;
    // Encuentra entradas más viejas a través de todas las colas y descarta
    // hasta volver bajo el límite.
    while (totalQueueBytes > MAX_TOTAL_QUEUE_BYTES && dropOldestQueued('offline queue over its total cap')) { /* FIFO */ }
}

/**
 * Descarta el mensaje encolado más viejo de todas las colas (promesa de su borrado), o false si no queda ninguno.
 * @param {string} reason
 * @returns {Promise<unknown> | false}
 */
function dropOldestQueued(reason) {
    /** @type {string | null} */
    let oldestPk = null;
    let oldestTs = Infinity;
    for (const [pk, q] of offlineQueues) {
        if (q.length && q[0].queuedAt < oldestTs) { oldestTs = q[0].queuedAt; oldestPk = pk; }
    }
    if (!oldestPk) return false;
    // La cola de `oldestPk` existe y no está vacía: de ahí salió.
    const q = /** @type {import('./types/index.js').QueuedItem[]} */ (offlineQueues.get(oldestPk));
    const item = /** @type {import('./types/index.js').QueuedItem} */ (q.shift());
    if (q.length === 0) offlineQueues.delete(oldestPk);
    console.warn(`[queue] ${reason}: dropped the oldest queued message (${new Date(item.queuedAt).toISOString()})`);
    // Devuelve el borrado en el node, para que quien hace sitio pueda esperarlo.
    return forgetQueued([item]);
}

/**
 * Mete `items` en la cola de `pubkey` respetando el orden de llegada.
 * @param {string} pubkey
 * @param {import('./types/index.js').QueuedItem[]} items
 */
function placeQueued(pubkey, items) {
    if (!items.length) return;
    const q = offlineQueues.get(pubkey) || [];
    q.push(...items);
    q.sort((a, b) => a.queuedAt - b.queuedAt);
    offlineQueues.set(pubkey, q);
}

/**
 * Encola un mensaje para un destinatario desconectado. Con content, primero sube el
 * cuerpo y solo después lo anota: un mensaje anotado sin cuerpo no existe. Lanza con
 * `code` si no se pudo guardar, y quien llama se lo dice a quien lo mandó.
 * @param {string} recipientPubkey
 * @param {import('./types/index.js').QueuedItem} queued
 * @returns {Promise<void>}
 */
async function enqueueOffline(recipientPubkey, queued) {
    if (contentQueue) {
        // Disco en riesgo (el node contesta 507): se borra lo más viejo de la cola, en orden
        // de llegada, hasta que el nuevo quepa. Es la misma regla que el vencimiento y los
        // topes (dueño, 2026-10-15): lo en tránsito es temporal, y cede lo más antiguo.
        for (;;) {
            try { queued.cid = await contentQueue.put(recipientPubkey, queued.message, queued.expiresAt); break; }
            catch (e) {
                const freed = /** @type {NodeJS.ErrnoException} */ (e).code === 'queue-full' && dropOldestQueued('content node is out of space');
                if (!freed) throw e;
                await freed;
            }
        }
        delete queued.message;
    }
    // Persistir primero para obtener el id de fila; así un evict/flush posterior
    // puede borrarlo del disco.
    queued.id = persist.insertQueued(recipientPubkey, queued);
    placeQueued(recipientPubkey, [queued]);
    totalQueueBytes += queued.bytes || 0;
    trimQueueByCaps(recipientPubkey);
    evictGloballyIfOverCap();
}

/**
 * Entrega la cola de `pubkey` a esta conexión. Con `app`, solo lo que es para esa app (o lo
 * que no dijo para cuál); lo de las otras apps de la misma llave se queda esperando a su dueña.
 *
 * Lo que toca se RECLAMA antes del primer `await` (se saca de la cola): con el cuerpo en el
 * content, leerlo es asíncrono, y dos instancias de la misma app identificándose a la vez
 * se lo habrían entregado las dos. Lo que no se pudo entregar vuelve a la cola, en su orden.
 * @param {string} pubkey
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {string | null} [app]
 * @returns {Promise<number>} cuántos se entregaron
 */
async function flushOfflineFor(pubkey, ws, app = null) {
    const q = offlineQueues.get(pubkey);
    if (!q || q.length === 0) return 0;
    const now = Date.now();
    /** @type {import('./types/index.js').QueuedItem[]} */
    const mine = [];
    /** @type {import('./types/index.js').QueuedItem[]} */
    const keep = [];
    /** @type {import('./types/index.js').QueuedItem[]} */
    const expired = [];
    for (const item of q) {
        if (item.expiresAt < now) expired.push(item);
        else if (!deliversTo('queue', item.app, app)) keep.push(item);
        else mine.push(item);
    }
    if (keep.length) offlineQueues.set(pubkey, keep); else offlineQueues.delete(pubkey);
    forgetQueued(expired);

    let delivered = 0;
    /** @type {import('./types/index.js').QueuedItem[]} */
    const done = [];
    /** @type {import('./types/index.js').QueuedItem[]} */
    let back = [];
    for (let i = 0; i < mine.length; i++) {
        const item = mine[i];
        let message = item.message;
        if (item.cid) {
            if (!contentQueue) {
                console.error(`[queue] ${mine.length - i} queued message(s) live in a content node, but PROXY_CONTENT_URL is not set`);
                back = mine.slice(i);
                break;
            }
            try { message = await contentQueue.get(item.cid, pubkey); }
            catch (e) {
                if (/** @type {NodeJS.ErrnoException} */ (e).code === 'queue-gone' || /** @type {NodeJS.ErrnoException} */ (e).code === 'queue-corrupt') {
                    // No hay nada que entregar: se dice, y la fila se quita.
                    console.error(`[queue] a queued message was lost: ${/** @type {Error} */ (e).message}`);
                    done.push(item);
                    continue;
                }
                console.error(`[queue] cannot read queued messages now, they stay queued: ${/** @type {Error} */ (e).message}`);
                back = mine.slice(i);
                break;
            }
        }
        if (ws.readyState !== 1) { back = mine.slice(i); break; }
        try {
            wireBody.sendMessage(ws, {
                type: 'message',
                from: item.from,
                from_publickey: item.fromPubkey || null,
                queued: true,
                queued_at: new Date(item.queuedAt).toISOString()
            }, message);
        } catch (_) { back = mine.slice(i); break; }
        delivered++;
        done.push(item);
    }
    forgetQueued(done);
    placeQueued(pubkey, back);
    return delivered;
}

/** Quita de las colas lo que ya caducó. */
function cleanupOfflineQueues() {
    const now = Date.now();
    for (const [pk, q] of Array.from(offlineQueues.entries())) {
        let i = 0;
        while (i < q.length && q[i].expiresAt < now) i++;
        if (i > 0) forgetQueued(q.splice(0, i));
        if (q.length === 0) offlineQueues.delete(pk);
    }
    persist.deleteExpired(now);
}

/** @param {string} publickey @param {string} token */
function bindPubkey(publickey, token) {
    if (!pubkeyToTokens.has(publickey)) pubkeyToTokens.set(publickey, new Set());
    /** @type {Set<string>} */ (pubkeyToTokens.get(publickey)).add(token);
    tokenToPubkey.set(token, publickey);
}

/** @param {string} token */
function unbindPubkeyFromToken(token) {
    unbindExtraPubkeys(token);
    const pk = tokenToPubkey.get(token);
    if (!pk) return;
    tokenToPubkey.delete(token);
    const set = pubkeyToTokens.get(pk);
    if (set) {
        set.delete(token);
        if (set.size === 0) pubkeyToTokens.delete(pk);
    }
}

// "Una identidad": además de su pubkey D, una conexión puede quedar bound a la pubkey
// MAESTRA M si presenta un cert válido (D delegado por M). Así los mensajes dirigidos a
// M llegan a este dispositivo. La privada de M NUNCA interviene (el cert es offline-verificable).
/** @param {string} publickey @param {string} token */
function bindExtraPubkey(publickey, token) {
    if (!pubkeyToTokens.has(publickey)) pubkeyToTokens.set(publickey, new Set());
    /** @type {Set<string>} */ (pubkeyToTokens.get(publickey)).add(token);
    if (!tokenToExtraPubkeys.has(token)) tokenToExtraPubkeys.set(token, new Set());
    /** @type {Set<string>} */ (tokenToExtraPubkeys.get(token)).add(publickey);
}

/** @param {string} token */
function unbindExtraPubkeys(token) {
    const set = tokenToExtraPubkeys.get(token);
    if (!set) return;
    for (const pk of set) {
        const s = pubkeyToTokens.get(pk);
        if (s) { s.delete(token); if (s.size === 0) pubkeyToTokens.delete(pk); }
    }
    tokenToExtraPubkeys.delete(token);
}

// Verifica un cert de delegación (D delegado por M). Devuelve M (cert.iss) si es válido y
// delega EXACTAMENTE a `deviceJwkStr`, o null. Reusa la verificación de firma del proxy
// (mismo canónico que @dotrino/identity). NO chequea revocación: esa lista vive en el vault
// y el cert caduca solo (tope 30d) → un cert revocado-pero-vigente solo enrutaría a M hasta exp.
/**
 * @param {any} cert  el cert del cliente, sin validar
 * @param {string} deviceJwkStr
 * @returns {string | null} la llave que lo firmó (`iss`), o null si no vale
 */
function verifyDeviceCert(cert, deviceJwkStr) {
    if (!cert || typeof cert !== 'object') return null;
    const { v, iss, sub, scope, iat, exp, nonce, sig } = cert;
    if (v !== 1 || typeof iss !== 'string' || typeof sub !== 'string' || typeof sig !== 'string') return null;
    if (sub !== deviceJwkStr) return null;            // el cert es para ESTE dispositivo
    if (typeof iat !== 'number' || typeof exp !== 'number') return null;
    const now = Date.now();
    if (now > exp || now < iat - 5 * 60 * 1000) return null;   // vigente
    let issJwk; try { issJwk = JSON.parse(iss); } catch { return null; }
    if (!verifySignatureWithJWK({ v, iss, sub, scope, iat, exp, nonce }, sig, issJwk)) return null;  // firmado por M
    return iss;
}

/**
 * ¿El acta le deja sellar a esta llave? Sellar es un PERMISO de miembro (`sealer`); en las
 * actas viejas (v1/v2) era el campo `sealer`, que se traduce al leerlas. Es la misma regla
 * que `canSeal`/`sealersOf` de @dotrino/identity, escrita aquí porque el proxio no importa
 * el pilar — si alguna vez divergen, manda el pilar.
 */
/**
 * @param {import('./types/index.js').WireActa} acta
 * @param {unknown} pub
 * @returns {boolean}
 */
function canSeal(acta, pub) {
    if (/** @type {number} */ (acta.v) <= 2 && acta.sealer === pub) return true; // `v` ya comprobada por quien llama
    const m = (acta.members || []).find(x => x && x.pub === pub);
    if (!m || !Array.isArray(m.caps) || !m.caps.includes('sealer')) return false;
    // Una renuncia QUITA permisos y es unilateral: viaja dentro del acta y hay que restarla,
    // o una llave que ya se apartó seguiría valiendo aquí.
    for (const r of (acta.renounced || [])) {
        if (r && r.member === pub && Array.isArray(r.caps) && r.caps.includes('sealer')) return false;
    }
    return true;
}

// "Un perfil, muchas llaves": el ACTA DE PERFIL dice qué llaves son de la misma persona.
// Si el cliente la presenta al identificarse, este proxy la verifica (va firmada por quien
// la selló) y registra el token TAMBIÉN bajo el `profileId` → escribirle a la PERSONA llega
// a cualquiera de sus dispositivos, sin que ninguna llave privada intervenga.
//
// El proxy no decide nada de política: solo comprueba que el acta esté bien firmada y que
// quien se identifica sea miembro. Si mienten, lo peor que consiguen es enrutarse mensajes
// a sí mismos. Ver `dotrino-vault/docs/acta-de-perfil.md`.
// VERSIONES QUE SE LEEN. Esto exigía `v === 1` y el campo `sealer`, y los dos murieron:
// el acta va por la v5 y `sealer` se quitó al volverlo un PERMISO («SEAL es el master»).
// O sea que esta función llevaba versiones devolviendo `null` para TODA acta real y el
// proxio no ataba el `profileId` de nadie. No se notó porque la bóveda se identificaba con
// la maestra, que no pasa por aquí — y justamente eso es lo que se quiere dejar de hacer.
const ACTA_VERSIONS = [1, 2, 3, 4, 5];

/** Quién puede sellar según el acta: la misma regla que `sealersOf` de @dotrino/identity. */
/**
 * @param {import('./types/index.js').WireActa} acta
 * @returns {unknown[]}
 */
function sealersOf(acta) {
    const byCap = (acta.members || []).filter(m => m && canSeal(acta, m.pub)).map(m => /** @type {{ pub?: string }} */ (m).pub);
    if (/** @type {number} */ (acta.v) <= 2 && acta.sealer && !byCap.includes(/** @type {string} */ (acta.sealer))) return [acta.sealer, ...byCap];
    return byCap;
}

/**
 * ¿LA LLAVE DEL PERFIL RESPALDA A QUIEN SELLÓ ESTA ACTA? Es el caso de la segunda bóveda
 * (`Mode: join` en Lambda, `dotrino-vault/docs/replicas.md` §1.bis): el acta la sella su
 * llave, no la del perfil.
 *
 * El acta lleva dentro el último eslabón de su cadena de selladoras (`sealerLink`, ver
 * `checkSealerLink`/`verifySealerLink` de @dotrino/identity/acta). Si ese eslabón lo firmó la
 * llave del perfil y nombra a quien selló, el ancla es la misma que antes: nadie fabrica ese
 * eslabón sin la llave que da nombre al perfil. Lo que se comprueba, y es lo que el pilar
 * comprueba:
 *   1. el eslabón es del perfil del acta y lo firmó la llave del perfil;
 *   2. su firma es buena;
 *   3. dice lo mismo que el acta sobre quién sella, y es de esta acta o de una anterior;
 *   4. quien selló está entre sus selladoras.
 *
 * Lo que no resuelve, igual que el pilar: la frescura. Un eslabón viejo sigue nombrando a una
 * selladora retirada; quien tenga esa llave puede atarse este perfil hasta que el dueño la
 * quite y el eslabón nuevo circule. Lo peor que consigue es enrutarse mensajes a sí mismo.
 */
/**
 * @param {import('./types/index.js').WireActa} acta
 * @returns {boolean}
 */
function profileVouchesFor(acta) {
    const l = acta.sealerLink;
    if (!l || typeof l !== 'object' || l.v !== 1) return false;
    if (l.profileId !== acta.profileId || l.by !== acta.profileId) return false;
    if (typeof l.sig !== 'string' || !Number.isInteger(l.seq) || l.seq < 1) return false;
    if (!Array.isArray(l.sealers) || !l.sealers.includes(acta.sealedBy)) return false;
    if (acta.sealerChanged ? l.seq !== acta.seq : !(l.seq < /** @type {number} */ (acta.seq))) return false;
    const says = [...l.sealers].sort().join('|');
    if (says !== sealersOf(acta).sort().join('|')) return false;
    let byJwk; try { byJwk = JSON.parse(l.by); } catch { return false; }
    const { sig: _sig, ...body } = l;
    return verifySignatureWithJWK(body, l.sig, byJwk);
}

/**
 * @param {import('./types/index.js').WireActa} acta
 * @param {string} deviceJwkStr
 * @returns {string | null} el profileId
 */
function verifyActaMembership(acta, deviceJwkStr) {
    const profileId = verifyActaSeal(acta);
    if (!profileId) return null;
    // `verifyActaSeal` ya comprobó que `members` es un array.
    if (!/** @type {NonNullable<import('./types/index.js').WireActa['members']>} */ (acta.members).some(m => m && m.pub === deviceJwkStr)) return null;   // quien habla es miembro
    return profileId;
}

/**
 * ¿Es esta acta de la cuenta que dice ser? Lo mismo que `verifyActaMembership` sin mirar quién
 * la presenta: para la caché de actas (`actaCache.js`), que la guarda la traiga quien la traiga.
 * Devuelve el `profileId`, o `null`.
 * @param {import('./types/index.js').WireActa | null | undefined} acta
 * @returns {string | null}
 */
function verifyActaSeal(acta) {
    if (!acta || typeof acta !== 'object' || !ACTA_VERSIONS.includes(/** @type {number} */ (acta.v))) return null;
    const { profileId, sealer, sealedBy, members, sig } = acta;
    if (typeof profileId !== 'string' || typeof sealedBy !== 'string') return null;
    // `sealer` solo existe en las actas viejas (v1/v2). Si está, tiene que ser una string;
    // si no, quien selló lo dice `sealedBy` y punto.
    if (sealer !== undefined && typeof sealer !== 'string') return null;
    if (typeof sig !== 'string' || !Array.isArray(members)) return null;

    // LA FIRMA TIENE QUE PROBAR EL `profileId`, NO SOLO EL ACTA.
    //
    // `profileId` es un CAMPO: quien fabrica un acta lo escribe como quiera. Si solo se
    // comprueba «está firmada por quien dice y ese puede sellar», cualquiera se hace un
    // acta con el `profileId` de OTRO, se nombra sellador a sí mismo, la firma con su
    // llave — todo cuadra — y el proxio le ata el perfil de la víctima. Los mensajes
    // dirigidos a esa persona acaban en su token.
    //
    // Lo que de verdad ata un acta a su perfil es la CADENA: el génesis se autofirma con la
    // llave que da nombre al perfil, y cada acta la sella alguien que la anterior autorizó
    // (el filtro doble de `applyChanges`). El proxio recibe UNA acta suelta y no puede
    // recorrer eso, así que exige el único caso que se demuestra con lo que tiene delante:
    // que la haya sellado la llave del propio perfil.
    //
    // O la segunda bóveda (multivault): la sella otra llave, y lo que la ata al perfil es el
    // ESLABÓN que el acta lleva dentro, firmado por la llave del perfil y nombrándola
    // selladora (`profileVouchesFor`). Un eslabón firmado por otra selladora (dos saltos)
    // no se acepta: haría falta la cadena entera, y el proxio solo tiene esta acta.
    if (sealedBy !== profileId && !profileVouchesFor(acta)) return null;
    // Y además el acta tiene que decir que esa llave puede sellar (permiso menos renuncias):
    // si el dueño se lo quitó, no vale ni siendo la del perfil.
    if (!canSeal(acta, sealedBy)) return null;
    let sealerJwk; try { sealerJwk = JSON.parse(sealedBy); } catch { return null; }
    // El cuerpo firmado es el acta SIN `sig` y SIN `card` — tiene que coincidir exactamente
    // con `actaBody()` de @dotrino/identity/acta, que es quien la firma. La tarjeta va aparte
    // porque lleva su propia firma y se comparte sola.
    const { sig: _omit, card: _card, ...body } = acta;
    if (!verifySignatureWithJWK(body, sig, sealerJwk)) return null;     // firmada por quien dice
    return profileId;
}

// ----- Web Push ("timbre" para destinatarios offline) --------------------
//
// Cuando un mensaje cae a la cola offline, además de encolarlo enviamos un
// Web Push *sin contenido de usuario* ("ring") para que el Service Worker del
// destinatario despierte, reconecte al proxy y baje su cola cifrada. El push
// pasa por el push service del navegador (FCM en Android), que ve solo el
// metadato del timbre, nunca el contenido. NO usamos el SDK de Firebase: solo
// el Web Push Protocol estándar con VAPID. La subscription la controla la PWA
// (subscribe/unsubscribe firmados); aquí solo guardamos la copia que el
// servidor necesita para poder timbrar. Persiste en SQLite (ver persistence.js).
const webpush = require('web-push');
const { ringFcm, fcmEnabled } = require('./fcm');
const { ringApns, apnsEnabled, parseApnsSubscription } = require('./apns');

const VAPID_SUBJECT = process.env.VAPID_SUBJECT || 'mailto:admin@dotrino.com';

// Resolución de claves VAPID, en orden de prioridad:
//   1. .env (VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY) — control explícito.
//   2. Par persistido en SQLite (meta) de un arranque anterior.
//   3. Autogenerar una vez y persistir. Así el proxy es zero-config y las
//      claves se mantienen ESTABLES entre reinicios (regenerarlas invalidaría
//      todas las subscriptions existentes).
/** @returns {{ publicKey: string, privateKey: string, source: string }} */
function resolveVapidKeys() {
    const envPub = process.env.VAPID_PUBLIC_KEY || '';
    const envPriv = process.env.VAPID_PRIVATE_KEY || '';
    if (envPub && envPriv) {
        return { publicKey: envPub, privateKey: envPriv, source: '.env' };
    }
    const storedPub = persist.getMeta('vapid_public_key');
    const storedPriv = persist.getMeta('vapid_private_key');
    if (storedPub && storedPriv) {
        return { publicKey: storedPub, privateKey: storedPriv, source: 'sqlite' };
    }
    const gen = webpush.generateVAPIDKeys();
    persist.setMeta('vapid_public_key', gen.publicKey);
    persist.setMeta('vapid_private_key', gen.privateKey);
    return { publicKey: gen.publicKey, privateKey: gen.privateKey, source: 'autogenerado' };
}

const _vapid = resolveVapidKeys();
const VAPID_PUBLIC_KEY  = _vapid.publicKey;
const VAPID_PRIVATE_KEY = _vapid.privateKey;
const pushEnabled = !!(VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY);
if (pushEnabled) {
    webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
    console.log(`[push] Web Push enabled (VAPID ${_vapid.source}).`);
    console.log(fcmEnabled() ? '[push] FCM enabled (service account from FCM_SERVICE_ACCOUNT_B64).' : '[push] FCM off: no FCM_SERVICE_ACCOUNT_B64 (native app will not be rung).');
    console.log(apnsEnabled() ? '[push] APNs enabled (APNS_KEY_B64/APNS_KEY_ID/APNS_TEAM_ID).' : '[push] APNs off: no APNS_KEY_B64/APNS_KEY_ID/APNS_TEAM_ID (iOS apps will not be rung).');
} else {
    console.warn('[push] VAPID unavailable: push ringing is disabled (the offline queue keeps working).');
}

/**
 * EL TIMBRE ES DIRIGIDO A UNA APP (dueño, 2026-09-30: «el timbre, si bien no sabe el
 * contenido, sí debería ser dirigido»).
 *
 * En un teléfono varias apps hablan con la MISMA llave (el perfil del teléfono, CONVENCIONES
 * §16.2). Con una suscripción por llave, la última app en registrarse se llevaba todos los
 * timbres y la primera en conectarse vaciaba la cola de todas: messenger avisaba «tienes un
 * mensaje» con los pedidos de la bóveda y con cualquier ping, y al abrirlo no había nada.
 *
 * `app` es un dato de RUTEO, como la pubkey: dice a qué app va, nunca qué lleva.
 *   · quien envía lo marca (`message.app`), y el timbre suena solo en esa app;
 *   · quien se suscribe o se identifica dice qué app es, y baja solo lo suyo;
 *   · SIN app (clientes y emisores que aún no lo dicen) es «todas», que es lo que pasaba
 *     antes. No es un repliegue: es lo que significa no decir a quién va.
 */
const APP_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** @param {unknown} v @returns {string | null} */
const appOf = (v) => (typeof v === 'string' && APP_RE.test(v) ? v : null);
// ¿A qué app le toca? Lo decide `proxy.delivery` (delivery.decision.js), que enseña
// @dotrino/decisions caso por caso.
const { deliversTo } = require('./delivery.decision.js');

// publickey -> Map(app -> PushSubscription); app '' = no dijo cuál. En RAM, respaldado en
// SQLite (write-through). Rehidratado al arrancar.
const pushSubscriptions = persist.loadPushSubscriptions();
if (pushSubscriptions.size) {
    console.log(`[push] rehydrated ${[...pushSubscriptions.values()].reduce((n, m) => n + m.size, 0)} subscription(s) from SQLite`);
}

/** El código de cuenta de una suscripción: la cadena, null si no lo trae, undefined si no vale. */
/** @param {unknown} v @returns {string | null | undefined} */
const ringAccount = (v) => (v === undefined || v === null) ? null : (typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : undefined);

/** Lo que identifica al receptor de un timbre: el token nativo o el endpoint del navegador. */
/** @param {any} sub  la suscripción guardada (Web Push, FCM, APNs o vault) @returns {string | null} */
const subTarget = (sub) => (sub && (sub.token || sub.endpoint)) || null;

/**
 * @param {string} pubkey
 * @param {string | null} app
 * @param {import('./types/index.js').StoredSubscription} subscription
 */
function setPushSubscription(pubkey, app, subscription) {
    if (!pushSubscriptions.has(pubkey)) pushSubscriptions.set(pubkey, new Map());
    const subs = /** @type {Map<string, import('./types/index.js').StoredSubscription>} */ (pushSubscriptions.get(pubkey));
    // UN RECEPTOR, UNA SUSCRIPCIÓN. Si esta app se registró antes sin decir cuál era, esa fila
    // vieja («a todas») sigue con el mismo token y timbraría con lo de las demás apps: es
    // exactamente lo que se viene a quitar. La que dice su app la reemplaza.
    const target = subTarget(subscription);
    for (const [otherApp, other] of [...subs]) {
        if (otherApp !== (app || '') && target && subTarget(other) === target) {
            subs.delete(otherApp);
            persist.deletePushSubscription(pubkey, otherApp);
        }
    }
    subs.set(app || '', subscription);
    persist.upsertPushSubscription(pubkey, app || '', subscription);
}

// Sin `app` (undefined): todas las de esa llave. Con app: solo esa.
/**
 * @param {string} pubkey
 * @param {string | null} [app]  sin app: todas las de la llave
 */
function removePushSubscription(pubkey, app) {
    const subs = pushSubscriptions.get(pubkey);
    if (!subs) return;
    if (app === undefined) subs.clear(); else subs.delete(app || '');
    if (!subs.size) pushSubscriptions.delete(pubkey);
    persist.deletePushSubscription(pubkey, app);
}

// Las suscripciones de UN receptor (`target`) que cuelgan de una llave que ya no tiene.
// Con `app`, solo las de esa app: un mismo token puede estar suscrito por dos partes de la
// misma app con nombres distintos, y cada una dice lo suyo.
// @returns {number} cuántas se quitaron
/**
 * @param {string} target
 * @param {string | null | undefined} app
 * @param {Set<string>} keep
 * @returns {number}
 */
function prunePushSubscriptions(target, app, keep) {
    let removed = 0;
    for (const [pubkey, subs] of [...pushSubscriptions]) {
        if (keep.has(pubkey)) continue;
        for (const [rowApp, sub] of [...subs]) {
            if (app !== undefined && rowApp !== (app || '')) continue;
            if (subTarget(sub) !== target) continue;
            subs.delete(rowApp);
            persist.deletePushSubscription(pubkey, rowApp);
            removed++;
        }
        if (!subs.size) pushSubscriptions.delete(pubkey);
    }
    return removed;
}

/**
 * EL PORQUÉ DEL TIMBRE, para el aviso del NAVEGADOR (dueño, 2026-09-30: «es importante que se
 * sepa el porqué de la notificación»; «la aprobación no debe ser exclusiva del teléfono»). Si
 * lo que se encola es un aviso de la bóveda (`vault.admin.event`), se saca de su cuerpo lo
 * justo para decirlo:
 *
 *   · `ev: 'approval'` — hay un pedido: QUÉ se pide y QUIÉN (tipo, cajón, nombre e id).
 *   · `ev: 'updated'`  — algo SE ACTUALIZÓ (dueño, 2026-10-08): a qué versión y desde cuál, y
 *     QUÉ fue (`product`) y en qué aparato (nombre e id) — la bóveda, o un aparato de npm.
 *   · `ev: 'update-needs-root'` — hay versión nueva y NO se pudo instalar sola: hace falta
 *     hacerlo a mano en esa máquina. Mismos datos que `updated`.
 *
 * Es lo que este proxio ya ve —ese cuerpo va firmado, no sellado— y el Web Push viaja cifrado
 * hasta el navegador (RFC 8291): el servicio de push no lo lee. A FCM y APNs NO se manda: esos
 * sí los leen Google y Apple (ver `ringOne`).
 *
 * Es una pista para el aviso, no una decisión: quien aprueba lo hace en la consola, con el
 * pedido verificado contra la bóveda. Cualquier otro `ev` no da pista: timbre sin porqué.
 */
// EL ASUNTO SELLADO (`ring`, vaultd ≥ 0.190.0): la bóveda lo cifra a la llave del teléfono
// que aprueba, y aquí se pega al timbre TAL CUAL, también al de FCM/APNs. Google y Apple ven
// un sobre que no pueden abrir; el teléfono lo abre sin red y dice quién pide qué. Este
// servidor no lo lee ni lo entiende: solo comprueba la forma y el tamaño (FCM admite 4 KB).
const RING_SEALED_MAX = 2048;
/**
 * @param {any} m  el cuerpo del mensaje (JSON del emisor)
 * @returns {string | null}
 */
function sealedRing(m) {
    const r = m && m.ring;
    if (!r || typeof r !== 'object' || !r.wrap || !r.envelope || typeof r.wrap !== 'object' || typeof r.envelope !== 'object') return null;
    const s = JSON.stringify({ wrap: r.wrap, envelope: r.envelope });
    return s.length <= RING_SEALED_MAX ? s : null;
}

/**
 * @param {unknown} msgBody
 * @returns {import('./types/index.js').RingHint | null}
 */
function ringHint(msgBody) {
    /** @type {any} JSON del emisor: se mira campo a campo */
    let m = msgBody;
    if (typeof m === 'string') { try { m = JSON.parse(m); } catch (_) { return null; } }
    const b = m && m.type === 'vault.admin.event' ? m.body : null;
    if (!b) return null;
    const str = (/** @type {unknown} */ v, /** @type {number} */ n) => (typeof v === 'string' ? v.slice(0, n) : null);
    const sealed = sealedRing(m);
    const plus = sealed ? { sealed } : {};
    if (b.ev === 'approval') {
        return { ...plus, why: { ev: 'approval', kind: str(b.kind, 20) || 'read', ns: str(b.ns, 64), label: str(b.label, 64), deviceId: str(b.deviceId, 16) } };
    }
    if (b.ev === 'updated' || b.ev === 'update-needs-root') {
        return { ...plus, why: { ev: b.ev, version: str(b.version, 20), from: str(b.from, 20), product: str(b.product, 64), label: str(b.label, 64), deviceId: str(b.deviceId, 16) } };
    }
    if (b.ev === 'delivered') {
        return { ...plus, why: { ev: 'delivered', kind: str(b.kind, 20), ns: str(b.ns, 64), label: str(b.label, 64), deviceId: str(b.deviceId, 16) } };
    }
    return sealed ? plus : null;
}

// ----- Despertar a una bóveda que no vive conectada -----------------------
//
// Una bóveda en una función (AWS Lambda) solo existe mientras trabaja. Registra una URL
// (`push-subscribe` con `{ kind:'wake', url }`) y aquí se la llama cuando llega algo para su
// cuenta y no hay nadie suyo conectado. El mensaje ya quedó en la cola: al identificarse lo
// recibe. La URL lleva su propio secreto, así que no hace falta firmar el POST.
const WAKE_APP = 'wake';
/** Lo que tarda una bóveda en arrancar y conectarse: dentro de esta ventana no se repite. */
const WAKE_DEDUP_MS = 90_000;
/** @type {Map<string, number>} */
const wakingUntil = new Map();   // profileId -> ms hasta el que no se vuelve a llamar

const WAKE_CHANNEL_RE = /^[A-Za-z0-9._:-]{1,64}$/;

/**
 * @param {any} sub  lo que mandó el cliente, sin validar
 * @returns {import('./types/index.js').WakeSubscription | null}
 */
function parseWakeSubscription(sub) {
    if (!sub || sub.kind !== 'wake' || typeof sub.url !== 'string' || sub.url.length > 2048) return null;
    let u;
    try { u = new URL(sub.url); } catch (_) { return null; }
    const local = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
    // HTTPS siempre: la URL lleva el secreto. HTTP solo hacia esta misma máquina en pruebas.
    if (u.protocol !== 'https:' && !(local && u.protocol === 'http:' && process.env.NODE_ENV === 'test')) return null;
    if (sub.channel !== undefined && (typeof sub.channel !== 'string' || !WAKE_CHANNEL_RE.test(sub.channel))) return null;
    if (sub.self !== undefined && sub.self !== true) return null;
    // `self`: el timbre es de la LLAVE que firma, no de la cuenta. Lo usa una réplica que vive
    // en una función: no entra como la cuenta, se identifica con su llave, y es a esa llave a
    // la que le escribe un servicio cuando la bóveda no contesta. Un canal no tiene sentido ahí.
    if (sub.self && sub.channel) return null;
    return { kind: 'wake', url: u.toString(), ...(sub.channel ? { channel: sub.channel } : {}), ...(sub.self ? { self: true } : {}) };
}

/**
 * EL CANAL TAMBIÉN DESPIERTA. Quien entra con usuario y contraseña no conoce la llave de la
 * bóveda: la busca en su canal (`dotrino-vault-<código>`), y ese canal solo tiene a alguien
 * mientras la bóveda está conectada. Así que una bóveda que se despierta dice también su
 * canal, y listarlo vacío la llama.
 *
 * El canal no prueba nada (cualquiera puede decir uno), y por eso es un CONJUNTO: decir el
 * canal de otra cuenta solo hace que te despierten a ti cuando la buscan a ella; a ella la
 * siguen despertando igual.
 */
/**
 * @param {string} channel
 * @returns {Array<[string, import('./types/index.js').WakeSubscription]>}
 */
function wakesForChannel(channel) {
    /** @type {Array<[string, import('./types/index.js').WakeSubscription]>} */
    const out = [];
    for (const [pubkey, subs] of pushSubscriptions) {
        const w = subs.get(WAKE_APP);
        if (w && w.kind === 'wake' && w.channel === channel) out.push([pubkey, w]);
    }
    return out;
}

/**
 * @param {string} pubkey
 * @param {import('./types/index.js').WakeSubscription} sub
 */
function wakeVault(pubkey, sub) {
    // Conectada no se despierta: ya recibió el mensaje en vivo.
    if (pubkeyToTokens.get(pubkey)?.size) return;
    const now = Date.now();
    if ((wakingUntil.get(pubkey) || 0) > now) return;
    wakingUntil.set(pubkey, now + WAKE_DEDUP_MS);
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10_000);
    fetch(sub.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op: 'wake', ts: now }), signal: ctrl.signal })
        .then((r) => {
            // 403 también es «ya no está»: AWS contesta 403 a la URL de una función que se borró
            // (no 404), y la propia bóveda lo contesta cuando el secreto de la URL ya no es el
            // suyo. En los dos casos esa URL no despierta a nadie nunca más, y la bóveda viva
            // vuelve a registrar la buena en cada sesión. Antes se reintentaba para siempre:
            // el 2026-11-04 había cuatro pilas borradas sonando cada noche.
            if (r.status === 403 || r.status === 404 || r.status === 410) { removePushSubscription(pubkey, WAKE_APP); console.log(`[wake] the vault is gone (${r.status}): wake removed`); }
            else if (!r.ok) { wakingUntil.delete(pubkey); console.error(`[wake] the vault did not take the wake: HTTP ${r.status}`); }
            else console.log('[wake] vault woken');
        })
        .catch((e) => { wakingUntil.delete(pubkey); console.error('[wake] could not reach the vault:', e.message); })
        .finally(() => clearTimeout(t));
}

// Dispara el "timbre". Best-effort: si la subscription está muerta (404/410) la
// borramos; el mensaje ya quedó encolado de todos modos.
/**
 * @param {string} pubkey
 * @param {string | null | undefined} app
 * @param {import('./types/index.js').RingHint | null} [extra]
 */
function ringPush(pubkey, app, extra) {
    const subs = pushSubscriptions.get(pubkey);
    if (!subs) return;
    for (const [subApp, sub] of subs) {
        if (deliversTo('ring', app, subApp)) ringOne(pubkey, subApp, sub, extra);
    }
}

/**
 * Lo que lleva un timbre: nada del mensaje. `account` es el código que ESE aparato dio a esa cuenta
 * al suscribirse, para que sepa cuál de las suyas abrir.
 * @param {import('./types/index.js').StoredSubscription} sub
 * @param {import('./types/index.js').RingHint | null} [extra]
 */
function ringPayload(sub, extra) {
    const account = 'account' in sub ? sub.account : undefined;
    return { type: 'ring', ts: Date.now(), ...(extra || {}), ...(account ? { account } : {}) };
}

/**
 * @param {string} pubkey
 * @param {string} subApp
 * @param {import('./types/index.js').StoredSubscription} sub
 * @param {import('./types/index.js').RingHint | null} [extra]
 */
function ringOne(pubkey, subApp, sub, extra) {
    if (sub.kind === 'wake') return wakeVault(pubkey, sub);
    const ring = ringPayload(sub, extra);
    // Lo que sabe del pedido (`why`) SOLO viaja por Web Push, que va cifrado hasta el
    // navegador. FCM y APNs lo leen Google y Apple: a ellos, el timbre vacío de siempre, más
    // el asunto SELLADO al teléfono (`sealed`), que no pueden abrir.
    /** @type {Record<string, unknown>} */
    const bare = { ...ring }; delete bare.why;
    // App nativa (FCM): la suscripción es `{ kind:'fcm', token }`, no una PushSubscription.
    if (sub.kind === 'fcm') {
        ringFcm(sub.token, bare).then((r) => {
            if (r.gone) { removePushSubscription(pubkey, subApp); console.log('[push] fcm token gone: subscription removed'); }
            else if (!r.ok && !r.disabled) console.error('[push] fcm error:', r.status, r.body);
        }).catch((e) => console.error('[push] fcm error:', e.message));
        return;
    }
    if (sub.kind === 'apns') {
        ringApns(sub, bare).then((r) => {
            if (r.gone) { removePushSubscription(pubkey, subApp); console.log('[push] apns token gone: subscription removed'); }
            else if (!r.ok && !r.disabled) console.error('[push] apns error:', r.status, r.body);
        }).catch((e) => console.error('[push] apns error:', e.message));
        return;
    }
    if (!pushEnabled) return;
    const payload = JSON.stringify(ring);
    webpush.sendNotification(sub, payload, { TTL: OFFLINE_TTL_MS / 1000 })
        .catch((err) => {
            const code = err && err.statusCode;
            if (code === 404 || code === 410) {
                removePushSubscription(pubkey, subApp);
                console.log(`[push] expired subscription (${code}) deleted for a pubkey`);
            } else {
                console.error('[push] error sending the ring:', code || err.message);
            }
        });
}

// ----- Push programado (auto-recordatorios) ------------------------------
//
// Un usuario programa un push A SU PROPIA pubkey (one-shot por timestamp o
// recurrente por cron+tz). Como target == firmante, no hay vector de abuso:
// nadie programa pushes a terceros. Al vencer, disparamos el mismo `ringPush`.
// Política de catch-up: "descartar lo vencido" — si el server estuvo caído,
// los one-shot vencidos se borran sin disparar y los recurrentes avanzan al
// próximo futuro (no se dispara nada que venció mientras estábamos abajo).
const { CronExpressionParser } = require('cron-parser');
const SCHED_TICK_MS = Number(process.env.SCHED_TICK_MS) || 30 * 1000;

// Próximo disparo futuro (> from) de una expresión cron en una tz. null si inválida.
/**
 * @param {string} cron
 * @param {string | null | undefined} tz
 * @param {number} from
 * @returns {number | null}
 */
function cronNextFire(cron, tz, from) {
    try {
        const it = CronExpressionParser.parse(cron, { currentDate: new Date(from), tz: tz || 'UTC' });
        return it.next().toDate().getTime();
    } catch (e) {
        console.error('[sched] invalid cron:', cron, /** @type {Error} */ (e).message);
        return null;
    }
}

// Al arrancar: reconciliar jobs vencidos SIN disparar (descartar lo vencido).
function reconcileScheduledPushes() {
    const now = Date.now();
    const due = persist.loadDueScheduledPushes(now);
    for (const job of due) {
        if (job.cron) {
            const next = cronNextFire(job.cron, job.tz, now);
            if (next) persist.updateScheduledPushNextFire(job.id, next);
            else persist.deleteScheduledPush(job.id);
        } else {
            persist.deleteScheduledPush(job.id); // one-shot vencido → descartar
        }
    }
    if (due.length) console.log(`[sched] reconciled ${due.length} overdue job(s) at startup`);
}

// Tick del scheduler: dispara los jobs vencidos y reprograma/borra.
function runScheduledPushes() {
    const now = Date.now();
    let due;
    try { due = persist.loadDueScheduledPushes(now); } catch (e) { console.error('[sched] load error:', /** @type {Error} */ (e).message); return; }
    for (const job of due) {
        let extra;
        try { extra = job.payload ? JSON.parse(job.payload) : undefined; } catch (_) { extra = undefined; }
        // Suena en la app que lo programó; uno sin app (cliente viejo), en todas.
        ringPush(job.pubkey, job.app || null, extra);
        if (job.cron) {
            const next = cronNextFire(job.cron, job.tz, now);
            if (next) persist.updateScheduledPushNextFire(job.id, next);
            else persist.deleteScheduledPush(job.id);
        } else {
            persist.deleteScheduledPush(job.id);
        }
    }
}

// Función para ordenar tokens y crear clave de par
/** @param {string} token1 @param {string} token2 @returns {string} */
function createPairKey(token1, token2) {
    return token1 < token2 ? `${token1}:${token2}` : `${token2}:${token1}`;
}

// Agregar entrada a un canal público
/** @param {string} channel @param {string} token */
function addToPublicChannel(channel, token) {
    if (!publicChannels.has(channel)) {
        publicChannels.set(channel, []);
    }
    
    const entries = /** @type {import('./types/index.js').ChannelEntry[]} */ (publicChannels.get(channel)); // el `has` de arriba lo garantiza
    const now = Date.now();
    
    // Remover si ya existe para evitar duplicados
    const existingIndex = entries.findIndex(entry => entry.token === token);
    if (existingIndex !== -1) {
        entries.splice(existingIndex, 1);
    }
    
    // Agregar al final
    entries.push({ token, publishedAt: now });
    
    // Mantener solo los últimos MAX_CHANNEL_ENTRIES
    if (entries.length > MAX_CHANNEL_ENTRIES) {
        entries.shift(); // Remover el más antiguo
    }
}

// Remover entrada de un canal público
/** @param {string} channel @param {string} token */
function removeFromPublicChannel(channel, token) {
    if (!publicChannels.has(channel)) return;
    const entries = /** @type {import('./types/index.js').ChannelEntry[]} */ (publicChannels.get(channel)); // el `has` de arriba lo garantiza
    const validEntries = entries.filter(entry => entry.token !== token);
    
    if (validEntries.length === 0) {
        publicChannels.delete(channel);
    } else {
        publicChannels.set(channel, validEntries);
    }
}

// Remover entrada de todos los canales públicos
/** @param {string} token */
function removeFromAllPublicChannels(token) {
    for (const [channel, entries] of publicChannels) {
        const validEntries = entries.filter(entry => entry.token !== token);
        if (validEntries.length === 0) {
            publicChannels.delete(channel);
        } else if (validEntries.length !== entries.length) {
            publicChannels.set(channel, validEntries);
        }
    }
}

// Quitar un token de todos los canales que observaba (al desconectar).
/** @param {string} token */
function removeFromAllWatchers(token) {
    for (const [channel, set] of channelWatchers) {
        if (set.delete(token) && set.size === 0) channelWatchers.delete(channel);
    }
}

// Obtener tokens no expirados de un canal
/**
 * @param {string} channel
 * @returns {string[]} los tokens vigentes
 */
function getChannelTokens(channel) {
    if (!publicChannels.has(channel)) {
        return [];
    }
    
    const entries = /** @type {import('./types/index.js').ChannelEntry[]} */ (publicChannels.get(channel)); // el `has` de arriba lo garantiza
    const now = Date.now();
    
    // Filtrar entradas expiradas
    const validEntries = entries.filter(entry => 
        now - entry.publishedAt < CHANNEL_ENTRY_EXPIRY_MS
    );
    
    // Actualizar el canal con solo entradas válidas
    publicChannels.set(channel, validEntries);
    
    return validEntries.map(entry => entry.token);
}

// Limpiar entradas expiradas de todos los canales
function cleanupExpiredChannelEntries() {
    const now = Date.now();
    let totalRemoved = 0;
    
    for (const [channel, entries] of publicChannels) {
        const validEntries = entries.filter(entry => 
            now - entry.publishedAt < CHANNEL_ENTRY_EXPIRY_MS
        );
        
        const removed = entries.length - validEntries.length;
        if (removed > 0) {
            totalRemoved += removed;
            publicChannels.set(channel, validEntries);
        }
        
        // Eliminar canal si está vacío
        if (validEntries.length === 0) {
            publicChannels.delete(channel);
        }
    }
    
    if (totalRemoved > 0) {
        console.log(`[channels] cleanup: removed ${totalRemoved} expired entr${totalRemoved === 1 ? 'y' : 'ies'}`);
    }
}

// Notificar a clientes pareados sobre desconexión
// skipTokens: Set de tokens a excluir (ya notificados por broadcast de canal)
/**
 * @param {string} disconnectedToken
 * @param {Set<string>} [skipTokens]
 * @returns {number}
 */
function notifyPairedClients(disconnectedToken, skipTokens = new Set()) {
    /** @type {Set<string>} */
    const tokensToNotify = new Set();
    /** @type {string[]} */
    const pairsToRemove = [];

    // Buscar todos los pares que incluyen el token desconectado
    for (const pairKey of connectionPairs) {
        const [token1, token2] = pairKey.split(':');
        if (token1 === disconnectedToken || token2 === disconnectedToken) {
            const otherToken = token1 === disconnectedToken ? token2 : token1;
            pairsToRemove.push(pairKey);
            if (!skipTokens.has(otherToken)) {
                tokensToNotify.add(otherToken);
            }
        }
    }

    // Enviar notificación a cada cliente pareado no notificado aún
    for (const token of tokensToNotify) {
        const conn = activeConnections.get(token);
        if (conn && conn.ws.readyState === WebSocket.OPEN) {
            conn.ws.send(JSON.stringify({
                type: 'disconnected',
                token: disconnectedToken,
                timestamp: new Date().toISOString()
            }));
        }
    }

    // Limpiar todos los pares (incluso los ya notificados por canal)
    for (const pairKey of pairsToRemove) {
        connectionPairs.delete(pairKey);
    }

    return tokensToNotify.size;
}

// Notificar a los miembros existentes del canal que un token nuevo se publicó
// Notificar a los observadores read-only de un canal (channelWatchers). Reciben
// el mismo frame que los miembros (joined/left/disconnected) pero no figuran en
// la lista. `excludeToken` evita avisarle al propio sujeto del evento.
/**
 * @param {string} channelName
 * @param {Record<string, unknown>} frame
 * @param {string} excludeToken
 * @returns {number}
 */
function notifyWatchers(channelName, frame, excludeToken) {
    const set = channelWatchers.get(channelName);
    if (!set || set.size === 0) return 0;
    let notified = 0;
    for (const watcherToken of set) {
        if (watcherToken === excludeToken) continue;
        if (sendChannelFrameTo(watcherToken, frame)) notified++;
    }
    return notified;
}

/** @param {string} joiningToken @param {string} channelName @returns {number} */
function notifyChannelMembersOfJoin(joiningToken, channelName) {
    notifyWatchers(channelName, { type: 'joined', token: joiningToken, channel: channelName, timestamp: new Date().toISOString() }, joiningToken);
    const entries = publicChannels.get(channelName);
    if (!entries) return 0;

    const timestamp = new Date().toISOString();
    let notified = 0;

    for (const entry of entries) {
        if (entry.token === joiningToken) continue;
        // Puede ser un miembro de OTRO nodo: el frame sale por la malla.
        if (sendChannelFrameTo(entry.token, {
            type: 'joined', token: joiningToken, channel: channelName, timestamp
        })) notified++;
    }

    return notified;
}

// Notificar a los miembros restantes del canal que un token se despublicó
/** @param {string} leavingToken @param {string} channelName @returns {number} */
function notifyChannelMembersOfLeave(leavingToken, channelName) {
    notifyWatchers(channelName, { type: 'left', token: leavingToken, channel: channelName, timestamp: new Date().toISOString() }, leavingToken);
    const entries = publicChannels.get(channelName);
    if (!entries) return 0;

    const timestamp = new Date().toISOString();
    let notified = 0;

    for (const entry of entries) {
        if (entry.token === leavingToken) continue;
        if (sendChannelFrameTo(entry.token, {
            type: 'left', token: leavingToken, channel: channelName, timestamp
        })) notified++;
    }

    return notified;
}

// Notificar a los miembros de cada canal donde el token estaba publicado
// Devuelve el Set de tokens receptores notificados (para deduplicación con notifyPairedClients)
/** @param {string} disconnectedToken @returns {Set<string>} a quién se avisó */
function notifyChannelMembersOfDisconnect(disconnectedToken) {
    /** @type {Set<string>} */
    const notified = new Set();
    const timestamp = new Date().toISOString();

    for (const [channelName, entries] of publicChannels) {
        // ¿El token desconectado estaba publicado en este canal?
        const isInChannel = entries.some(entry => entry.token === disconnectedToken);
        if (!isInChannel) continue;

        // Observadores read-only del canal también deben enterarse de la baja.
        notifyWatchers(channelName, { type: 'disconnected', token: disconnectedToken, channel: channelName, timestamp }, disconnectedToken);

        // Notificar a cada miembro restante del canal
        for (const entry of entries) {
            if (entry.token === disconnectedToken) continue;

            if (sendChannelFrameTo(entry.token, {
                type: 'disconnected',
                token: disconnectedToken,
                channel: channelName,
                timestamp
            })) {
                notified.add(entry.token);
            }
        }
    }

    return notified;
}

// Remover par de conexión manualmente y notificar a ambas partes
/**
 * @param {string} token1
 * @param {string} token2
 */
function removeConnectionPair(token1, token2) {
    const pairKey = createPairKey(token1, token2);
    
    if (!connectionPairs.has(pairKey)) {
        return { success: false, code: 'not-paired', error: 'the tokens are not paired' };
    }
    
    // Remover el par
    connectionPairs.delete(pairKey);
    
    // Notificar a ambos clientes si están conectados
    const conn1 = activeConnections.get(token1);
    const conn2 = activeConnections.get(token2);
    
    if (conn1 && conn1.ws.readyState === WebSocket.OPEN) {
        conn1.ws.send(JSON.stringify({
            type: 'disconnected',
            token: token2,
            timestamp: new Date().toISOString()
        }));
    }
    
    if (conn2 && conn2.ws.readyState === WebSocket.OPEN) {
        conn2.ws.send(JSON.stringify({
            type: 'disconnected',
            token: token1,
            timestamp: new Date().toISOString()
        }));
    }
    
    return { success: true, pair: pairKey };
}

// Helper functions para manejar IDs de mensajes
/**
 * Extraer valores de ID de un objeto de mensaje
 * @param {import('./types/index.js').ClientMessage} message - El mensaje entrante
 * @returns {{ id: unknown, messageId: unknown }} Objeto con propiedades id y messageId (undefined si no están presentes)
 */
function extractMessageIds(message) {
    return {
        id: message.id,
        messageId: message.messageId
    };
}

/**
 * Aplicar campos ID de un mensaje a un objeto de respuesta
 * @template {Record<string, unknown>} R
 * @param {R} response - El objeto de respuesta a modificar
 * @param {import('./types/index.js').ClientMessage} message - El mensaje original
 * @returns {R} El objeto de respuesta modificado
 */
function applyMessageIds(response, message) {
    /** @type {Record<string, unknown>} */
    const r = response;
    if (message.id !== undefined) {
        r.id = message.id;
    }
    if (message.messageId !== undefined) {
        r.messageId = message.messageId;
    }
    return response;
}

/**
 * Emitir abuse_notice ante una violación de soft-limit.
 *
 * Para 'message' (mensaje regular): se notifica a cada destino válido en
 *   `originalMessage.to`, así el receptor puede penalizar localmente al emisor.
 * Para tipos especiales (publish/list/etc.): el "afectado" es el proxy, así
 *   que la notificación vuelve al propio emisor como aviso informativo.
 */
/**
 * @param {string} senderToken
 * @param {string} operation
 * @param {import('./types/index.js').ClientMessage | null | undefined} originalMessage
 */
function emitAbuseNotice(senderToken, operation, originalMessage) {
    const notice = {
        type: 'abuse_notice',
        from: senderToken,
        operation,
        severity: 'soft',
        timestamp: new Date().toISOString()
    };

    if (operation === 'message' && originalMessage && originalMessage.to) {
        const targets = Array.isArray(originalMessage.to) ? originalMessage.to : [originalMessage.to];
        for (const targetToken of targets) {
            if (targetToken === senderToken) continue;
            const targetConn = activeConnections.get(targetToken);
            if (targetConn && targetConn.ws.readyState === WebSocket.OPEN) {
                try { targetConn.ws.send(JSON.stringify(notice)); } catch (_) {}
            }
        }
        return;
    }

    // Tipos especiales: notice al propio emisor.
    const senderConn = activeConnections.get(senderToken);
    if (senderConn && senderConn.ws.readyState === WebSocket.OPEN) {
        try { senderConn.ws.send(JSON.stringify(notice)); } catch (_) {}
    }
}

/**
 * Validar formato de canal según nueva especificación
 * Formato esperado: {data: {name: "channelName", publickey: "pubkey", ...}, signature: "datasignature"}
 * @param {any} channelData - Objeto de canal a validar (JSON del cliente)
 * @returns {{ valid: true, channelName: string, code?: undefined, error?: undefined } | { valid: false, code: string, error: string, channelName?: undefined }} Resultado de validación
 */
function validateChannelFormat(channelData) {
    // Validar que el objeto no sea nulo
    if (!channelData || typeof channelData !== 'object') {
        return { valid: false, code: 'invalid-channel', error: 'invalid channel format: it must be an object' };
    }
    
    // Validar estructura básica
    if (!channelData.data || typeof channelData.data !== 'object') {
        return { valid: false, code: 'invalid-channel', error: 'invalid channel format: "data" is missing' };
    }
    
    if (!channelData.signature || typeof channelData.signature !== 'string') {
        return { valid: false, code: 'invalid-channel', error: 'invalid channel format: "signature" is missing or not a string' };
    }
    
    // Validar campos requeridos en data
    const data = channelData.data;
    if (!data.name || typeof data.name !== 'string') {
        return { valid: false, code: 'invalid-channel', error: 'invalid channel format: data.name is required and must be a string' };
    }
    
    if (!data.publickey || typeof data.publickey !== 'string') {
        return { valid: false, code: 'invalid-channel', error: 'invalid channel format: data.publickey is required and must be a string' };
    }
    
    // Validar longitud máxima de 1000 caracteres para el JSON completo
    const jsonString = JSON.stringify(channelData);
    if (jsonString.length > 1000) {
        return { valid: false, code: 'invalid-channel', error: `invalid channel format: over 1000 characters (${jsonString.length})` };
    }
    
    // Validar firma
    const signatureValid = validateSignature(channelData);
    
    if (!signatureValid) {
        return { valid: false, code: 'bad-signature', error: 'invalid signature' };
    }
    
    return { valid: true, channelName: data.name };
}

/**
 * Validar firma del canal
 * @param {any} channelData - Datos del canal (JSON del cliente)
 * @returns {boolean} true si la firma es válida
 */
function validateSignature(channelData) {
    try {
        const signature = channelData && channelData.signature;
        const data = channelData && channelData.data;
        const publicKeyStr = data && data.publickey;
        if (!signature || typeof signature !== 'string' || !signature.trim()) return false;
        if (!publicKeyStr || typeof publicKeyStr !== 'string' || !publicKeyStr.trim()) return false;
        let publicKeyJson;
        try { publicKeyJson = JSON.parse(publicKeyStr); } catch (_) { return false; }
        if (publicKeyJson.kty !== 'EC' || publicKeyJson.crv !== 'P-256') return false;
        // Verificación criptográfica REAL (sin fallbacks de "desarrollo").
        return verifySignatureWithJWK(data, signature, publicKeyJson);
    } catch (_) {
        return false;
    }
}

/**
 * Verificar firma usando clave pública JWK
 * @param {unknown} data - Datos a verificar
 * @param {unknown} signatureBase64 - Firma en base64
 * @param {any} publicKeyJwk - Clave pública en formato JWK (sin validar)
 * @returns {boolean} true si la firma es válida
 */
function verifySignatureWithJWK(data, signatureBase64, publicKeyJwk) {
    try {
        // ECDSA P-256, firma "raw" r||s de WebCrypto (ieee-p1363), sobre la
        // serialización canónica. ESTRICTO: cualquier error = firma inválida
        // (antes devolvía `true` en error → agujero de spoofing de identidad).
        if (!publicKeyJwk || publicKeyJwk.kty !== 'EC' || publicKeyJwk.crv !== 'P-256' ||
            !publicKeyJwk.x || !publicKeyJwk.y) return false;
        if (typeof signatureBase64 !== 'string' || signatureBase64.length < 10) return false;
        const keyObject = crypto.createPublicKey({
            key: { kty: 'EC', crv: 'P-256', x: publicKeyJwk.x, y: publicKeyJwk.y },
            format: 'jwk'
        });
        return crypto.verify(
            'sha256',
            Buffer.from(canonicalStringify(data), 'utf8'),
            { key: keyObject, dsaEncoding: 'ieee-p1363' },
            Buffer.from(signatureBase64, 'base64')
        );
    } catch (_) {
        return false;
    }
}

/**
 * Stringify object with sorted keys for canonical representation
 * @param {unknown} obj Object to stringify
 * @returns {string} Canonical JSON string
 */
function canonicalStringify(obj) {
    if (typeof obj !== 'object' || obj === null) {
        return JSON.stringify(obj);
    }
    
    if (Array.isArray(obj)) {
        return '[' + obj.map(item => canonicalStringify(item)).join(',') + ']';
    }
    
    // Object: sort keys
    const sortedKeys = Object.keys(obj).sort();
    const keyValuePairs = sortedKeys.map(key => {
        return JSON.stringify(key) + ':' + canonicalStringify(/** @type {Record<string, unknown>} */ (obj)[key]);
    });
    
    return '{' + keyValuePairs.join(',') + '}';
}

/**
 * Validación básica de firma (para desarrollo/fallback)
 * @param {any} channelData - Datos del canal (JSON del cliente)
 * @returns {boolean} true si pasa validación básica
 */
function validateSignatureBasic(channelData) {
    const signature = channelData.signature;
    const publicKey = channelData.data.publickey;
    
    // Validaciones básicas para desarrollo
    if (signature.startsWith('FALLBACK-') || signature.startsWith('MOCK-')) {
        return true;
    }
    
    // Verificar que no esté vacía
    if (!signature || signature.trim() === '') return false;
    if (!publicKey || publicKey.trim() === '') return false;
    
    // Verificar formato base64
    const base64Regex = /^[A-Za-z0-9+/]+={0,2}$/;
    if (!base64Regex.test(signature)) {
        // Podría ser JWK, verificar si es JSON
        try {
            JSON.parse(publicKey);
            // Es JWK, aceptar para desarrollo
            return true;
        } catch {
            return false;
        }
    }
    
    // Longitud mínima razonable
    if (signature.length < 10) {
        return false;
    }
    
    return true;
}

// Crear servidor HTTP básico (WebSocket upgrade + healthcheck + federación s2s)
/**
 * Verifica un sobre s2s: firmado por un peer PINEADO, fresco y no repetido.
 * Devuelve {ok:true, body, peer} o {ok:false, reason}.
 * @param {any} envelope  JSON de otro nodo, sin validar
 */
function verifyPeerEnvelope(envelope) {
    const body = envelope && envelope.body;
    const signature = envelope && envelope.signature;
    if (!body || !signature || body.v !== 1) return { ok: false, code: 'bad-envelope', reason: 'malformed s2s envelope' };
    const peer = peerRegistry.byNodePubkey(body.from);
    if (!peer) return { ok: false, code: 'unknown-peer', reason: 'unknown sender node (not pinned)' };
    if (!nodeIdentityLib.verifyBody(body, signature, peer.pubkey)) return { ok: false, code: 'bad-signature', reason: 'invalid s2s signature' };
    if (!s2sReplay.accept(body.nonce, body.ts)) return { ok: false, code: 'replayed', reason: 's2s frame replayed or outside the window' };
    return { ok: true, body, peer };
}

const server = http.createServer((req, res) => {
    if (req.url === '/health') {
        // CORS abierto: /health es una sonda pública (sin datos de usuario) que
        // los clientes consultan cross-origin (messenger.dotrino.com → proxy*).
        // Sin este header el fetch del health-check lo bloquea el navegador.
        res.writeHead(200, {
            'content-type': 'application/json',
            'access-control-allow-origin': '*'
        });
        // `queue`: dónde guarda este nodo los mensajes en tránsito. `content-unavailable`
        // quiere decir que está configurado para el content y ahora no puede encolar.
        const queue = contentQueue ? (contentQueue.state.ready === true ? 'content' : 'content-unavailable') : 'local';
        res.end(JSON.stringify({ ok: true, queue }));
        return;
    }
    /**
     * CUÁNTOS SE IDENTIFICAN TODAVÍA SIN DECIR PARA QUIÉN. Es el número que decide cuándo
     * se puede exigir el destinatario (`PROXY_AUDIENCE_ENFORCE=1`): mientras no sea cero,
     * exigirlo dejaría mudo a alguien. No lleva llaves ni datos de usuario, solo la cuenta.
     */
    if (req.url === '/audience-pending' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify({
            audience: PROXY_AUDIENCE,
            enforcing: PROXY_AUDIENCE_ENFORCE,
            clientsWithoutAudience: identifyWithoutAudience.size,
            identifiesWithoutAudience: [...identifyWithoutAudience.values()].reduce((a, b) => a + b, 0)
        }));
        return;
    }
    // Anuncio autofirmado de este nodo: quién soy (pubkey) y qué prefijo uso.
    // Es lo que un peer baja para pinearme. Público y sin datos de usuario.
    if (req.url === '/node' && req.method === 'GET') {
        const announcement = peerRegistry.selfAnnouncement(PROXY_PUBLIC_URL);
        if (!announcement) { res.writeHead(503, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ code: 'no-node-identity', error: 'node without identity (not enrolled in the vault)' })); return; }
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify(announcement));
        return;
    }
    // Diagnóstico de la malla: a quién tengo pineado. Sin datos de usuario (los
    // nodos y sus prefijos son públicos, se anuncian en /node). Existe porque el
    // fallo típico de la federación es asimétrico y silencioso: A tiene pineado a
    // B pero B no a A, y desde fuera parece que "a veces no llegan los mensajes".
    if (req.url === '/peers' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify({
            self: nodeIdentity ? { nodeId: nodeIdentity.nodeId, hint: nodeIdentity.hint } : null,
            configured: PROXY_PEERS,
            peers: peerRegistry.known().map((p) => ({ url: p.url, nodeId: p.nodeId })),
            mesh: mesh.stats(),
            // `null` = al día. Con valor, y sin leer logs, dice qué pasó con la
            // bóveda: `changed` se ve un instante (el proxio ya se está reiniciando
            // para tomarla) y `revoked` se queda puesto, porque de esa no se sale
            // sola — el proxio sigue transportando pero ya no lee configuración.
            // Si un `changed` se queda ahí, es que el supervisor NO lo relanzó.
            vault: vaultPending
        }));
        return;
    }
    // Federación: un peer nos reenvía un mensaje por pubkey. Lo entregamos a
    // instancias locales o lo encolamos si somos el home. NO re-reenviamos.
    if (req.url === '/federate' && req.method === 'POST') {
        /** @type {Buffer[]} */
        const chunks = [];
        let size = 0;
        req.on('data', c => { size += c.length; if (size > 2 * 1024 * 1024) { req.destroy(); } else chunks.push(c); });
        req.on('end', async () => {
            try {
                const envelope = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                // Sin firma válida de un peer PINEADO no se entrega nada: si no,
                // /federate sería un inyector abierto (cualquiera encolaría para
                // cualquier identidad con home acá). Antes esto lo guardaba un
                // secreto simétrico compartido, que no distinguía QUÉ nodo hablaba.
                const check = verifyPeerEnvelope(envelope);
                if (!check.ok) { res.writeHead(401, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ code: check.code, error: check.reason })); return; }
                const { toPubkey, fromPubkey, message, queuedAt, expiresAt, ephemeral, quiet, app } = check.body;
                if (typeof toPubkey !== 'string' || message === undefined) { res.writeHead(400); res.end(); return; }
                const r = await deliverFederated(toPubkey, wireBody.fromJson(message), fromPubkey || null, queuedAt, expiresAt, ephemeral === true, quiet === true, appOf(app));
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: true, ...r }));
            } catch (_) { res.writeHead(400); res.end(); }
        });
        req.on('error', () => { try { res.writeHead(400); res.end(); } catch (_) {} });
        return;
    }
    // Para cualquier otra ruta, 404 (el proxy es WebSocket; no expone HTTP).
    res.writeHead(404);
    res.end();
});

// Crear servidor WebSocket adjunto al servidor HTTP
// `maxPayload`: sin él, `ws` acepta frames de cualquier tamaño y una sola conexión
// anónima podía reservar cientos de MB antes de que el rate limiter llegara a verla
// (el límite se cobra DESPUÉS de recibir el frame entero). 1 MB es holgado para el
// tráfico real del ecosistema: el tope por destinatario de la cola offline ya es 1 MB
// (MAX_BYTES_PER_PUBKEY) y el túnel del ecosistema usa el mismo número.
const MAX_FRAME_BYTES = Number(process.env.PROXY_MAX_FRAME_BYTES || 1024 * 1024);
// Destinatarios máximos por mensaje (`to` + `to_publickey` sumados). El fan-out
// más grande del ecosistema real es una sala de canal, muy por debajo de 64.
const MAX_FANOUT_PER_MESSAGE = Number(process.env.PROXY_MAX_FANOUT || 64);
const wss = new WebSocket.Server({ server, maxPayload: MAX_FRAME_BYTES });
// LO MÁS QUE REENVÍA EL PROXIO EN UN MENSAJE: una parte de proxy-client (768 KB de bytes o 512 K
// caracteres sellados) más el sobre (dueño, 2026-12-06, docs/transporte-del-perfil.md de
// proxy-client). Lo que pasa de ahí va directo, por el TURN del perfil o por su buzón. Vale igual
// en vivo y en la cola, porque se mira antes de enrutar.
const RELAY_MAX_BODY_BYTES = 768 * 1024 + 64 * 1024;

// Rate limiter (puede ser noop si RATE_LIMIT_DISABLED=1)
let rateLimiter = createRateLimiter();

/** @type {ReturnType<typeof import('./vaultSecrets.js').startVaultSecrets> | null} */
let vaultSecretsHandle = null;
// Lo último que dijo la bóveda y que este proceso NO tiene aplicado. Se expone en
// `GET /peers` para que se vea sin leer logs. Con `changed` dura lo que tarda el
// reinicio; con `revoked` se queda, que es el caso en el que hay que hacer algo.
/** @type {{ reason?: string, since: string } | null} */
let vaultPending = null;

// El proxy es transporte puro (sin secretos en su core): arranca SIEMPRE con lo
// que tenga en el `.env`, y la configuración del vault se aplica cuando llega.
// No se la espera: el vault habla con sus servicios POR EL PROXY, así que un
// proxy bloqueado esperándolo esperaría a alguien que lo necesita escuchando.
//
// Eso —servir sin haber recibido nunca las variables— es LO ÚNICO que lo hace
// distinto del resto de agentes. Cuando la bóveda avisa de un cambio sí se
// reinicia como todos (`vaultSecrets.js`): rotar una llave no sirve de nada si el
// proceso sigue vivo con la vieja en memoria.
function startVaultSecretsLoop(log = console.log) {
    const { startVaultSecrets } = require('./vaultSecrets');
    vaultSecretsHandle = startVaultSecrets({
        log,
        // Para cuando corre esto, `vaultSecrets` ya volcó el bundle en
        // `process.env` pisando el `.env`. Acá sólo se re-aplica en caliente lo
        // que se puede re-aplicar.
        onSecrets: () => {
            // La federación también sale de la bóveda: si los peers vinieron ahí
            // (y no en el `.env`), esta llamada es la que la levanta.
            try { applyFederationConfig(log); } catch (e) { log('[fed] could not apply the vault config: ' + /** @type {Error} */ (e).message); }
            vaultPending = null;   // lo que acaba de llegar YA está aplicado
        },
        onPending: ({ reason, ts }) => {
            vaultPending = { reason, since: new Date(ts).toISOString() };
        }
    });
    if (vaultSecretsHandle.enabled) {
        log('[vault] proxy enrolled: waiting for the vault config (the transport is already running)');
    }
}

wss.on('connection', (/** @type {import('./types/index.js').ClientSocket} */ ws, req) => {
    // Conexión ENTRANTE de otro nodo (malla s2s): no es un cliente, no lleva
    // token ni cuenta para el rate limiter de usuarios. Se atiende aparte.
    if (Mesh.isMeshPath(req.url)) {
        mesh.handleInbound(ws);
        return;
    }

    // Obtener IP del cliente
    const clientIp = req.socket.remoteAddress || '0.0.0.0';

    // Rechazar conexiones desde IPs baneadas
    if (rateLimiter.isIpBanned(clientIp)) {
        const remaining = rateLimiter.banRemainingMs(clientIp);
        try {
            ws.send(JSON.stringify({
                type: 'error',
                error: 'IP banned',
                retry_after_ms: remaining,
                limit_level: 'hard',
                limit_type: 'ip_ban'
            }));
        } catch (_) {}
        ws.close(1008, 'IP banned');
        return;
    }

    // Asignar token corto al cliente
    const token = tokenManager.assignToken(ws, clientIp);
    
    // Almacenar la conexión
    activeConnections.set(token, {
        ws,
        ip: clientIp,
        channel: null,
        channelData: null,
        connectedAt: Date.now()
    });
    
    // Asociar el token con el WebSocket
    ws.token = token;
    // Latido del servidor: un cliente que murió sin cerrar (proceso matado, red
    // caída) deja el socket medio abierto y su token seguía publicado en los
    // canales hasta los 20 min de expiración. Con pong marcamos vivo; el barrido
    // de abajo termina al que no contestó y así `close` limpia sus canales ya.
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
    
    // Enviar información al cliente.
    // `instance` es el identificador de ESTA conexión, ya cualificado por nodo:
    // se puede direccionar desde cualquier proxio de la malla. `token` viaja con
    // el mismo valor porque es el nombre que usa hoy el cliente; lo que cambió es
    // el CONTENIDO (ya no es un código de 4 caracteres para leer en voz alta —
    // para eso está la cita de emparejamiento).
    ws.send(JSON.stringify({
        type: 'connected',
        instance: token,
        token: token,
        node: nodeIdentity ? nodeIdentity.nodeId : null,
        // Los nodos que este proxio conoce. Se manda porque hay descubrimientos
        // que son de TODO el ecosistema y no tienen dueño natural —la lista
        // pública de salas, por ejemplo—: sin esto, cada proxio tendría su propia
        // lista y quien está en uno no vería lo del otro. Con los ids, el cliente
        // pregunta en cada nodo y mezcla, sin que haya un nodo árbitro.
        // No filtra nada: los ids son públicos (van en cada instancia y en /peers).
        peers: peerRegistry.known().map((p) => p.nodeId),
        // QUÉ SABE HACER ESTE PROXIO, dicho de entrada (CONVENCIONES §14). Una
        // incompatibilidad de versiones se manifiesta como SILENCIO: el que llama
        // reintenta para siempre y el que atiende no sabe que le hablan. Con esto, un
        // cliente que necesita `enc-lookup` contra un proxio que no lo tiene lo dice al
        // instante y con su propio error, en vez de comerse el timeout.
        //
        // `protocol` es un entero y sube SOLO cuando cambia el cable; `speaks` dice lo
        // que además se entiende. 2 es el cable con el directorio de llaves de cifrado;
        // el 1 se sigue hablando entero, así que un cliente viejo no nota nada.
        //
        // 3 (2026-12-06): sin TURN y con tope por mensaje (RELAY_MAX_BODY_BYTES, `too-big-for-relay`).
        protocol: 3,
        speaks: [1, 2, 3],
        caps: ['channels', 'pubkey-routing', 'offline-queue', 'pairing-codes', 'push', 'push-prune', 'relay-cap', 'encpub', 'binary', 'wake', 'wake-self', 'acta-cache', 'ring-sealed'],
        timestamp: new Date().toISOString()
    }));
    
    usageStats.recordConnection(clientIp);
    // SIN LA IP. La dirección se usa para frenar el abuso (`usageStats`, `rateLimiter`) y
    // ahí caduca a los 30 días; escribirla ADEMÁS en el log la dejaba en un sitio donde su
    // vida la decide la rotación de pm2 y no una política, y donde nadie la mira nunca.
    // Para diagnosticar basta el token, que es efímero y no señala a una persona
    // (dueño, 2026-09-02, al escribir el mapa de flujos de datos).
    if (process.env.NODE_ENV !== 'test') console.log(`[proxy] client connected · token ${token} · ${activeConnections.size} active`);
    
    // Manejar mensajes recibidos
    ws.on('message', (data, isBinary) => {
        try {
            let message;
            if (isBinary) {
                // Trama binaria (body.js): la cabecera de siempre y el `message` en bytes.
                let frame;
                try { frame = wireBody.decodeFrame(data); }
                catch (e) {
                    ws.send(JSON.stringify({ type: 'error', code: /** @type {NodeJS.ErrnoException} */ (e).code || 'bad-frame', error: `could not process the message: ${/** @type {Error} */ (e).message}` }));
                    return;
                }
                message = { ...frame.header, message: Buffer.from(frame.body) };
            } else {
                message = JSON.parse(data.toString());
            }

            // Actualizar actividad del token
            tokenManager.updateTokenActivity(token);

            // Heartbeat de aplicación: el cliente manda `{type:'ping'}` cada ~20s y
            // espera respuesta; sin ella detecta una conexión half-open y reconecta.
            // Respondemos antes del rate-limit (keepalive gratis) y cortamos acá.
            if (message.type === 'ping') {
                try { ws.send(JSON.stringify({ type: 'pong' })); } catch (_) {}
                return;
            }

            // Rate limiting (per-token + per-type, dos niveles)
            const messageType = message.type || 'message';
            const rateCheck = rateLimiter.consume(token, clientIp, messageType);
            usageStats.recordMessage(clientIp, messageType);
            if (rateCheck.status === 'hard_limit') {
                usageStats.recordHardLimit(clientIp, messageType);
                const errorResponse = {
                    type: 'error',
                    error: `Hard rate limit exceeded for ${messageType}`,
                    retry_after_ms: rateCheck.retry_after_ms || 0,
                    limit_level: 'hard',
                    limit_type: rateCheck.limit_type,
                    operation: messageType
                };
                applyMessageIds(errorResponse, message);
                try { ws.send(JSON.stringify(errorResponse)); } catch (_) {}
                // Por defecto los bans están deshabilitados (RATE_LIMIT_BAN_DISABLED):
                // `banIp` es noop, no se cierra la conexión y solo se rechaza ESTE
                // mensaje (throttling "solo rechazo"). Si se habilitan los bans
                // (RATE_LIMIT_BAN_DISABLED=0), un hard-limit banea la IP y corta la
                // conexión: esto es lo que detiene un flood/DOS sostenido.
                rateLimiter.banIp(clientIp);
                if (rateLimiter.isIpBanned(clientIp)) {
                    try { ws.close(1008, 'rate limit'); } catch (_) {}
                }
                return;
            }
            if (rateCheck.status === 'soft_limit') {
                usageStats.recordSoftLimit(clientIp, messageType);
                emitAbuseNotice(token, messageType, message);
                // No return: el mensaje sigue procesándose
            }

            // Manejar mensajes de tipo especial (publish, unpublish, list, disconnect)
            if (message.type === 'publish') {
                handlePublishMessage(ws, message);
                return;
            } else if (message.type === 'unpublish') {
                handleUnpublishMessage(ws, message);
                return;
            } else if (message.type === 'list') {
                handleListMessage(ws, message);
                return;
            } else if (message.type === 'watch') {
                handleWatchMessage(ws, message);
                return;
            } else if (message.type === 'unwatch') {
                handleUnwatchMessage(ws, message);
                return;
            } else if (message.type === 'channel_count') {
                handleChannelCountMessage(ws, message);
                return;
            } else if (message.type === 'list_channels') {
                handleListChannelsMessage(ws, message);
                return;
            } else if (message.type === 'disconnect') {
                handleDisconnectMessage(ws, message);
                return;
            } else if (message.type === 'identify') {
                handleIdentifyMessage(ws, message);
                return;
            } else if (message.type === 'push-subscribe') {
                handlePushSubscribeMessage(ws, message);
                return;
            } else if (message.type === 'push-unsubscribe') {
                handlePushUnsubscribeMessage(ws, message);
                return;
            } else if (message.type === 'push-prune') {
                handlePushPruneMessage(ws, message);
                return;
            } else if (message.type === 'turn-credentials') {
                // El proxio ya no da TURN (2026-12-06, protocol 3): el TURN es del perfil, sale del
                // cajón `transport` de su bóveda (docs/transporte-del-perfil.md de proxy-client).
                // Se contesta con un error con código, no con silencio.
                const e = { type: 'error', code: 'turn-removed', error: 'this proxy does not give TURN credentials: TURN comes from your profile (the transport drawer of your vault)' };
                applyMessageIds(e, message);
                ws.send(JSON.stringify(e));
                return;
            } else if (message.type === 'push-config') {
                const response = {
                    type: 'push-config',
                    enabled: pushEnabled,
                    vapidPublicKey: pushEnabled ? VAPID_PUBLIC_KEY : null
                };
                applyMessageIds(response, message);
                ws.send(JSON.stringify(response));
                return;
            } else if (message.type === 'schedule-push') {
                handleSchedulePushMessage(ws, message);
                return;
            } else if (message.type === 'cancel-push') {
                handleCancelPushMessage(ws, message);
                return;
            } else if (message.type === 'list-pushes') {
                handleListPushesMessage(ws, message);
                return;
            } else if (message.type === 'pair-code') {
                handlePairCodeMessage(ws, message);
                return;
            } else if (message.type === 'pair-redeem') {
                handlePairRedeemMessage(ws, message);
                return;
            } else if (message.type === 'encpub') {
                handleEncPubMessage(ws, message);
                return;
            } else if (message.type === 'enc-lookup') {
                handleEncLookupMessage(ws, message);
                return;
            } else if (message.type === 'acta-put') {
                handleActaPutMessage(ws, message);
                return;
            } else if (message.type === 'acta-get') {
                handleActaGetMessage(ws, message);
                return;
            }
            
            // Mensaje regular (to + message) o (to_publickey + message)
            const hasTokenTo  = message.to        != null;
            const hasPubkeyTo = message.to_publickey != null;
            if ((!hasTokenTo && !hasPubkeyTo) || !message.message) {
                const errorResponse = {
                    type: 'error',
                    code: 'bad-message', error: 'invalid message format: it needs "to" or "to_publickey" and "message", or "type" for special operations'
                };
                applyMessageIds(errorResponse, message);
                ws.send(JSON.stringify(errorResponse));
                return;
            }

            // Tope de destinatarios por mensaje. El rate limiter cobra por FRAME
            // (un `consume` por mensaje recibido), así que sin tope un solo frame
            // permitido podía abanicarse a miles de destinos — y con federación
            // cada destino se convierte además en tráfico hacia los peers. Con
            // tope, el coste de un frame queda acotado por diseño.
            const fanOutCount = (Array.isArray(message.to) ? message.to.length : (hasTokenTo ? 1 : 0))
                + (Array.isArray(message.to_publickey) ? message.to_publickey.length : (hasPubkeyTo ? 1 : 0));
            if (fanOutCount > MAX_FANOUT_PER_MESSAGE) {
                const errorResponse = {
                    type: 'error',
                    code: 'too-many-recipients', error: `too many recipients in one message (${fanOutCount}); the maximum is ${MAX_FANOUT_PER_MESSAGE}`
                };
                applyMessageIds(errorResponse, message);
                ws.send(JSON.stringify(errorResponse));
                return;
            }

            const bodySize = bytesOfMessage(message.message);
            if (bodySize > RELAY_MAX_BODY_BYTES) {
                const errorResponse = {
                    type: 'error',
                    code: 'too-big-for-relay', error: `the message is ${bodySize} bytes; the proxy carries at most ${RELAY_MAX_BODY_BYTES} (768 KB plus the envelope): send it directly, over the TURN of your profile or through its mailbox`
                };
                applyMessageIds(errorResponse, message);
                ws.send(JSON.stringify(errorResponse));
                return;
            }

            // ----- Direccionamiento por publickey (entrega offline 24h) -----
            if (hasPubkeyTo) {
                const targetPubkeys = Array.isArray(message.to_publickey)
                    ? message.to_publickey
                    : [message.to_publickey];
                handlePubkeyAddressedMessage(ws, message, targetPubkeys)
                    .catch((e) => console.error('handlePubkeyAddressedMessage error:', e));
                if (!hasTokenTo) return; // si solo era pubkey-addressed, terminamos
            }

            if (!hasTokenTo) return;
            // Validar que 'to' sea un array
            const targetTokens = Array.isArray(message.to) ? message.to : [message.to];
            
            if (targetTokens.length === 0) {
                const errorResponse = {
                    type: 'error',
                    code: 'no-targets',
                    error: 'the "to" field must contain at least one target token'
                };
                
                // Incluir ID del mensaje original si existe
                applyMessageIds(errorResponse, message);
                
                ws.send(JSON.stringify(errorResponse));
                return;
            }
            
            // Verificar que el remitente no se incluya a sí mismo
            if (targetTokens.includes(token)) {
                const errorResponse = {
                    type: 'error',
                    error: 'No puedes enviarte mensajes a ti mismo'
                };
                
                // Incluir ID del mensaje original si existe
                applyMessageIds(errorResponse, message);
                
                ws.send(JSON.stringify(errorResponse));
                return;
            }
            
            // Enviar mensaje a cada destino
            let sentCount = 0;
            const failedTokens = [];
            
            for (const targetToken of targetTokens) {
                const targetConn = activeConnections.get(targetToken);

                if (!targetConn) {
                    // No está acá. ¿La instancia dice que es de OTRO nodo? Entonces
                    // se la mandamos por la malla en vez de declararla fallida.
                    // Esto es lo que antes no existía: un mensaje dirigido a una
                    // conexión de otro proxio moría acá mismo, en `failedTokens`.
                    const owner = ownerNodeOf(targetToken);
                    const rid = `r${++relaySeq}`;
                    if (owner && mesh.relayTo(owner.pubkey, {
                        toInstance: targetToken,
                        fromInstance: token,
                        fromPubkey: tokenToPubkey.get(token) || null,
                        message: message.message,
                        rid
                    })) {
                        const timer = setTimeout(() => pendingRelays.delete(rid), 15000);
                        if (timer.unref) timer.unref();
                        pendingRelays.set(rid, { ws, message, toInstance: targetToken, timer });
                        // El par se registra en los DOS nodos: acá con la instancia
                        // remota, y allá al entregar. Así la baja de cualquiera de
                        // los dos lados avisa al otro.
                        connectionPairs.add(createPairKey(token, targetToken));
                        remoteInstances.set(targetToken, owner.pubkey);
                        sentCount++;
                        continue;
                    }
                    failedTokens.push(targetToken);
                    continue;
                }

                // Enviar el mensaje al destinatario
                wireBody.sendMessage(targetConn.ws, { type: 'message', from: token }, message.message);

                // Registrar el par de conexión
                const pairKey = createPairKey(token, targetToken);
                connectionPairs.add(pairKey);

                sentCount++;
            }
            
            // Confirmación al remitente (solo si hay fallos)
            if (failedTokens.length > 0) {
                const response = {
                    type: 'message_sent',
                    sent: sentCount,
                    total: targetTokens.length,
                    failed: failedTokens
                };
                applyMessageIds(response, message);
                ws.send(JSON.stringify(response));
            }
            
        } catch (error) {
            console.error('[proxy] error processing message:', error);
            ws.send(JSON.stringify({
                type: 'error',
                code: 'bad-json', error: 'could not process the message: invalid JSON'
            }));
        }
    });
    

    // Manejar cierre de conexión
    ws.on('close', () => {
        if (token && activeConnections.has(token)) {
            // Notificar primero a miembros de canal (mensaje incluye 'channel'),
            // antes de removeFromAllPublicChannels para que aún estén las entradas.
            const notifiedByChannels = notifyChannelMembersOfDisconnect(token);

            // Avisar la baja a los nodos que tienen conexiones pareadas con esta
            // instancia. Se hace ANTES de borrar los pares, que es de donde sale
            // la lista de a quién avisar.
            notifyRemotePeersOfDisconnect(token);

            // Notificar a pares restantes (deduplicando contra los ya notificados por canal)
            const notifiedByPairs = notifyPairedClients(token, notifiedByChannels);

            // Remover de activeConnections
            activeConnections.delete(token);

            // Soltar binding pubkey<->token (los mensajes que lleguen ahora
            // por to_publickey caerán a la cola offline hasta que el cliente
            // se reconecte e identifique de nuevo).
            unbindPubkeyFromToken(token);

            // Soltar la cita de emparejamiento: un código que apunta a una
            // conexión muerta solo sirve para dar un error confuso al que lo teclea.
            pairingCodes.release(token);

            // Liberar token inmediatamente
            tokenManager.releaseToken(token);

            // Liberar el estado del rate limiter para este token
            rateLimiter.releaseToken(token);

            // Remover de todos los canales públicos inmediatamente
            removeFromAllPublicChannels(token);

            // Remover de los canales que observaba (read-only)
            removeFromAllWatchers(token);

            if (process.env.NODE_ENV !== 'test') console.log(`[proxy] client disconnected · token ${token} · notified ${notifiedByChannels.size} by channel + ${notifiedByPairs} by pair · ${activeConnections.size} active`);
        }
    });
    
    // Manejar errores en la conexión
    ws.on('error', (error) => {
        console.error(`[proxy] WebSocket error for token ${token}:`, error);
    });
});


// Las funciones que atienden cada tipo de mensaje viven aquí, FUERA de la conexión.
// Antes se creaban de nuevo con cada socket (22 funciones y su contexto, ~1,5 KB por
// bóveda conectada; medido el 2026-10-25), aunque son siempre las mismas. Reciben el
// `ws` de la conexión y leen de ahí su token: `ws.token` se asigna una vez al conectar
// y no cambia.
/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handlePublishMessage(ws, message) {
    const token = ws.token;
    const channelData = message.channel;
    
    // Validar formato del canal
    const validation = validateChannelFormat(channelData);
    if (!validation.valid) {
        const errorResponse = {
            type: 'error',
            code: validation.code, error: validation.error
        };
        
        // Incluir ID del mensaje original si existe
        applyMessageIds(errorResponse, message);
        
        ws.send(JSON.stringify(errorResponse));
        return;
    }
    
    const channelName = validation.channelName;

    // Canal de otro nodo: la membresía la guarda su dueño, así que le
    // mandamos la publicación con NUESTRA instancia (que es direccionable
    // desde cualquier nodo, así que los demás miembros pueden escribirnos).
    const home = channelOwnerOf(channelName);
    if (!home.local) {
        if (!home.known) {
            const e = { type: 'error', code: 'unknown-node', error: `unknown node for channel ${channelName}` };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        forwardChannelOp(ws, message, home.owner, 'publish', { channel: channelName, instance: token });
        const conn0 = activeConnections.get(token);
        if (conn0) { conn0.channel = channelName; conn0.channelData = channelData; conn0.remoteChannelOwner = home.owner.pubkey; }
        return;
    }

    // Actualizar canal del cliente
    const conn = activeConnections.get(token);
    if (conn) {
        conn.channel = channelName;
        conn.channelData = channelData; // Almacenar datos completos del canal
    }

    // Agregar a la lista pública del canal
    addToPublicChannel(channelName, token);

    // Notificar a los demás miembros del canal
    const notifiedJoin = notifyChannelMembersOfJoin(token, channelName);

    const response = {
        type: 'published',
        channel: channelName,
        data: channelData.data,
        timestamp: new Date().toISOString()
    };

    // Incluir ID del mensaje original si existe
    applyMessageIds(response, message);

    ws.send(JSON.stringify(response));

    if (process.env.NODE_ENV !== 'test') console.log(`[channels] ${token} published in ${channelName} · notified ${notifiedJoin} member(s)`);
}

/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handleUnpublishMessage(ws, message) {
    const token = ws.token;
    const channelData = message.channel;
    
    // Validar formato del canal
    const validation = validateChannelFormat(channelData);
    if (!validation.valid) {
        const errorResponse = {
            type: 'error',
            code: validation.code, error: validation.error
        };
        
        applyMessageIds(errorResponse, message);
        ws.send(JSON.stringify(errorResponse));
        return;
    }
    
    const channelName = validation.channelName;

    // Remover de la lista pública del canal
    removeFromPublicChannel(channelName, token);

    // Notificar a los miembros restantes del canal
    const notifiedLeave = notifyChannelMembersOfLeave(token, channelName);

    // Limpiar datos del canal en la conexión
    const conn = activeConnections.get(token);
    if (conn) {
        conn.channel = null;
        conn.channelData = null;
    }

    const response = {
        type: 'unpublished',
        channel: channelName,
        timestamp: new Date().toISOString()
    };

    applyMessageIds(response, message);
    ws.send(JSON.stringify(response));

    if (process.env.NODE_ENV !== 'test') console.log(`[channels] ${token} unpublished from ${channelName} · notified ${notifiedLeave} member(s)`);
}

/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handleListMessage(ws, message) {
    const token = ws.token;
    const channelData = message.channel;
    
    // Validar formato del canal
    const validation = validateChannelFormat(channelData);
    if (!validation.valid) {
        const errorResponse = {
            type: 'error',
            code: validation.code, error: validation.error
        };
        
        // Incluir ID del mensaje original si existe
        applyMessageIds(errorResponse, message);
        
        ws.send(JSON.stringify(errorResponse));
        return;
    }
    
    const channelName = validation.channelName;

    // ¿El canal es de otro nodo? La membresía la guarda su dueño.
    const home = channelOwnerOf(channelName);
    if (!home.local) {
        if (!home.known) {
            const e = { type: 'error', code: 'unknown-node', error: `unknown node for channel ${channelName}` };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        // El timbre de la bóveda vive donde ella lo registró, que puede ser este nodo.
        for (const [pubkey, w] of wakesForChannel(channelName)) wakeVault(pubkey, w);
        forwardChannelOp(ws, message, home.owner, 'list', { channel: channelName });
        return;
    }

    // Obtener tokens del canal (ya filtrados por expiración)
    const tokens = getChannelTokens(channelName);
    // Vacío y con una bóveda que se despierta detrás: se la llama y se dice, para que quien
    // lista espere unos segundos en vez de concluir que esa cuenta no existe.
    const waking = tokens.length === 0 ? wakesForChannel(channelName) : [];
    for (const [pubkey, w] of waking) wakeVault(pubkey, w);
    
    const response = {
        type: 'channel_list',
        channel: channelName,
        tokens: tokens,
        ...(waking.length ? { waking: true } : {}),
        count: tokens.length,
        maxEntries: MAX_CHANNEL_ENTRIES,
        timestamp: new Date().toISOString()
    };
    
    // Incluir ID del mensaje original si existe
    applyMessageIds(response, message);
    
    ws.send(JSON.stringify(response));
    
    if (process.env.NODE_ENV !== 'test') console.log(`[channels] ${token} listed ${channelName}: ${tokens.length} token(s)`);
}

// Observar un canal (read-only): registra interés en sus eventos joined/left/
// disconnected SIN publicarse como miembro. Devuelve la lista actual de tokens
// para que el cliente tenga el estado inicial + luego los eventos en vivo.
/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handleWatchMessage(ws, message) {
    const token = ws.token;
    const validation = validateChannelFormat(message.channel);
    if (!validation.valid) {
        const e = { type: 'error', code: validation.code, error: validation.error };
        applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
    }
    const channelName = validation.channelName;
    const home = channelOwnerOf(channelName);
    if (!home.local) {
        if (!home.known) {
            const e = { type: 'error', code: 'unknown-node', error: `unknown node for channel ${channelName}` };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        // El registro de observadores lo lleva el dueño, igual que la
        // membresía; los eventos vuelven por la malla (`chan-event`).
        forwardChannelOp(ws, message, home.owner, 'watch', { channel: channelName, instance: token });
        return;
    }
    let set = channelWatchers.get(channelName);
    if (!set) { set = new Set(); channelWatchers.set(channelName, set); }
    set.add(token);
    const tokens = getChannelTokens(channelName);
    const response = { type: 'watched', channel: channelName, tokens, count: tokens.length, timestamp: new Date().toISOString() };
    applyMessageIds(response, message);
    ws.send(JSON.stringify(response));
    if (process.env.NODE_ENV !== 'test') console.log(`[channels] ${token} watches ${channelName} (${tokens.length} token(s))`);
}

/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handleUnwatchMessage(ws, message) {
    const token = ws.token;
    const validation = validateChannelFormat(message.channel);
    if (!validation.valid) {
        const e = { type: 'error', code: validation.code, error: validation.error };
        applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
    }
    const channelName = validation.channelName;
    const set = channelWatchers.get(channelName);
    if (set) { set.delete(token); if (set.size === 0) channelWatchers.delete(channelName); }
    const response = { type: 'unwatched', channel: channelName, timestamp: new Date().toISOString() };
    applyMessageIds(response, message);
    ws.send(JSON.stringify(response));
}

/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handleListChannelsMessage(ws, message) {
    const prefix = (typeof message.prefix === 'string') ? message.prefix : null;
    const now = Date.now();
    const channels = [];

    for (const [name, entries] of publicChannels) {
        if (prefix && !name.startsWith(prefix)) continue;
        const validCount = entries.filter(e => now - e.publishedAt < CHANNEL_ENTRY_EXPIRY_MS).length;
        if (validCount > 0) {
            channels.push({ name, count: validCount });
        }
    }

    /** @type {Record<string, unknown>} */
    const response = {
        type: 'channels_list',
        channels,
        timestamp: new Date().toISOString()
    };

    if (prefix !== null) response.prefix = prefix;
    applyMessageIds(response, message);
    ws.send(JSON.stringify(response));
}

/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handleChannelCountMessage(ws, message) {
    const channelName = message.channel;

    if (typeof channelName !== 'string' || channelName.length === 0) {
        const errorResponse = {
            type: 'error',
            code: 'no-channel', error: 'channel is required (a non-empty string)'
        };
        applyMessageIds(errorResponse, message);
        ws.send(JSON.stringify(errorResponse));
        return;
    }

    const home = channelOwnerOf(channelName);
    if (!home.local) {
        if (!home.known) {
            const e = { type: 'error', code: 'unknown-node', error: `unknown node for channel ${channelName}` };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        forwardChannelOp(ws, message, home.owner, 'count', { channel: channelName });
        return;
    }

    const tokens = getChannelTokens(channelName);

    const response = {
        type: 'channel_count',
        channel: channelName,
        count: tokens.length,
        maxEntries: MAX_CHANNEL_ENTRIES,
        timestamp: new Date().toISOString()
    };

    applyMessageIds(response, message);
    ws.send(JSON.stringify(response));
}

/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handleDisconnectMessage(ws, message) {
    const token = ws.token;
    const targetToken = message.target;
    
    if (!targetToken || typeof targetToken !== 'string') {
        const errorResponse = {
            type: 'error',
            error: 'Token destino requerido (string)'
        };
        
        // Incluir ID del mensaje original si existe
        applyMessageIds(errorResponse, message);
        
        ws.send(JSON.stringify(errorResponse));
        return;
    }
    
    // Verificar que el token destino no sea el mismo
    if (targetToken === token) {
        const errorResponse = {
            type: 'error',
            code: 'self-disconnect',
            error: 'you cannot disconnect from yourself'
        };
        
        // Incluir ID del mensaje original si existe
        applyMessageIds(errorResponse, message);
        
        ws.send(JSON.stringify(errorResponse));
        return;
    }
    
    // Verificar que el token destino exista y esté conectado
    const targetConn = activeConnections.get(targetToken);
    if (!targetConn) {
        const errorResponse = {
            type: 'error',
            code: 'unknown-token', error: `target token ${targetToken} not found or not connected`
        };
        
        // Incluir ID del mensaje original si existe
        applyMessageIds(errorResponse, message);
        
        ws.send(JSON.stringify(errorResponse));
        return;
    }
    
    // Remover el par de conexión y notificar a ambas partes
    const result = removeConnectionPair(token, targetToken);
    
    if (result.success) {
        // Enviar confirmación al cliente que solicitó la desconexión
        const response = {
            type: 'disconnect_confirmation',
            target: targetToken,
            timestamp: new Date().toISOString()
        };
        
        // Incluir ID del mensaje original si existe
        applyMessageIds(response, message);
        
        ws.send(JSON.stringify(response));
        
        if (process.env.NODE_ENV !== 'test') console.log(`[proxy] ${token} manually disconnected from ${targetToken}`);
    } else {
        const errorResponse = {
            type: 'error',
            code: result.code,
            error: result.error
        };
        
        // Incluir ID del mensaje original si existe
        applyMessageIds(errorResponse, message);
        
        ws.send(JSON.stringify(errorResponse));
    }
}

// ----- identify y direccionamiento por pubkey -----------------------

/**
 * ANUNCIAR LA LLAVE DE CIFRADO DE ESTA IDENTIDAD.
 *
 * Dos condiciones, y las dos hacen falta:
 *   1. el anuncio va firmado por la pubkey de la que habla (eso lo ata a la identidad);
 *   2. esta conexión YA se identificó como esa pubkey.
 *
 * La segunda no añade seguridad criptográfica —la firma ya lo dice todo— pero sí
 * impide que un desconocido llene el directorio de anuncios de terceros que capturó
 * por ahí. Anunciar es para uno mismo.
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handleEncPubMessage(ws, message) {
    try {
        const data = message.data;
        const sig = message.signature;
        const ownPubkey = tokenToPubkey.get(ws.token);
        if (!ownPubkey) {
            const e = { type: 'error', error: 'encpub: identificate primero (identify)' };
            applyMessageIds(e, message);
            ws.send(JSON.stringify(e));
            return;
        }
        if (!data || data.publickey !== ownPubkey) {
            const e = { type: 'error', code: 'encpub-not-yours', error: 'encpub: the announcement does not belong to the identity of this connection' };
            applyMessageIds(e, message);
            ws.send(JSON.stringify(e));
            return;
        }
        if (!verifyEncPubStatement(data, sig)) {
            const e = { type: 'error', code: 'encpub-invalid', error: 'encpub: invalid or badly signed announcement' };
            applyMessageIds(e, message);
            ws.send(JSON.stringify(e));
            return;
        }
        const stored = storeEncPub(data, sig);
        // Se reparte SOLO lo que cambió: reenviar lo repetido haría que dos nodos se
        // devolvieran el mismo anuncio para siempre.
        if (stored) {
            try { mesh.broadcastEncPub({ data, signature: sig }); }
            catch (e) { console.warn('[encpub] mesh broadcast failed:', /** @type {Error} */ (e).message); }
        }
        const response = { type: 'encpub-announced', publickey: data.publickey, stored: stored };
        applyMessageIds(response, message);
        ws.send(JSON.stringify(response));
    } catch (e) {
        console.error('handleEncPubMessage error:', e);
        try {
            const err = { type: 'error', error: 'Error interno en encpub' };
            applyMessageIds(err, message);
            ws.send(JSON.stringify(err));
        } catch (_) {}
    }
}

/**
 * PREGUNTAR POR LA LLAVE DE CIFRADO DE OTRO. Se devuelve el anuncio TAL CUAL lo firmó
 * su dueño; el que pregunta lo verifica. Lo que no hay se dice en `missing`, para que
 * quien llama distinga «no la tiene nadie» de «se cayó la red» — son problemas
 * distintos: uno se arregla cuando el otro actualice, el otro esperando.
 */
/**
 * `acta-put {acta}`: guardar en la caché un acta de una cuenta. Vale la traiga quien la traiga
 * (la bóveda al cambiarla, un agente que se acaba de enterar): lo que decide es el sello, igual
 * que al identificarse. Contesta `acta-put {stored}`; `stored:false` es que ya la tenía o que
 * hay más nuevas, no un error.
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handleActaPutMessage(ws, message) {
    const reply = (/** @type {Record<string, unknown>} */ r) => { applyMessageIds(r, message); ws.send(JSON.stringify(r)); };
    const profileId = verifyActaSeal(message.acta);
    if (!profileId) return reply({ type: 'error', code: 'bad-acta', error: 'acta-put: the record is not sealed by its account' });
    reply({ type: 'acta-put', profileId, seq: message.acta.seq, stored: actaCache.put(profileId, message.acta) });
}

/**
 * `acta-get {profileId, sinceSeq?}`: las actas guardadas de esa cuenta más nuevas que
 * `sinceSeq`, de la más nueva a la más vieja. Lista vacía = no hay ninguna más nueva AQUÍ, no
 * que no exista: quien pregunta sigue con la bóveda.
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handleActaGetMessage(ws, message) {
    const reply = (/** @type {Record<string, unknown>} */ r) => { applyMessageIds(r, message); ws.send(JSON.stringify(r)); };
    if (typeof message.profileId !== 'string' || !message.profileId) return reply({ type: 'error', code: 'bad-input', error: 'acta-get: missing profileId' });
    const since = Number.isInteger(message.sinceSeq) ? message.sinceSeq : -1;
    reply({ type: 'acta-get', profileId: message.profileId, actas: actaCache.get(message.profileId, since) });
}

/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handleEncLookupMessage(ws, message) {
    try {
        const requested = Array.isArray(message.publickeys)
            ? message.publickeys
            : (typeof message.publickeys === 'string' ? [message.publickeys] : null);
        if (!requested || requested.length === 0) {
            const e = { type: 'error', code: 'bad-input', error: 'enc-lookup: missing publickeys' };
            applyMessageIds(e, message);
            ws.send(JSON.stringify(e));
            return;
        }
        if (requested.length > MAX_ENCPUB_LOOKUP) {
            const e = { type: 'error', code: 'too-many-keys', error: `enc-lookup: too many keys (${requested.length}); the maximum is ${MAX_ENCPUB_LOOKUP}` };
            applyMessageIds(e, message);
            ws.send(JSON.stringify(e));
            return;
        }
        const keys = [];
        const missing = [];
        for (const pk of requested) {
            const entry = typeof pk === 'string' ? encPubs.get(pk) : null;
            if (entry) keys.push({ data: entry.data, signature: entry.signature });
            else missing.push(pk);
        }
        const response = { type: 'enc-lookup', keys, missing, timestamp: new Date().toISOString() };
        applyMessageIds(response, message);
        ws.send(JSON.stringify(response));
    } catch (e) {
        console.error('handleEncLookupMessage error:', e);
        try {
            const err = { type: 'error', error: 'Error interno en enc-lookup' };
            applyMessageIds(err, message);
            ws.send(JSON.stringify(err));
        } catch (_) {}
    }
}

/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
async function handleIdentifyMessage(ws, message) {
    const token = ws.token;
    try {
        const data = message.data;
        const sig  = message.signature;
        if (!data || !sig || data.op !== 'identify' || !data.publickey || !data.token || !data.ts) {
            const errorResponse = {
                type: 'error',
                code: 'bad-format', error: 'invalid identify format (expected data:{op:"identify",publickey,token,ts}+signature)'
            };
            applyMessageIds(errorResponse, message);
            ws.send(JSON.stringify(errorResponse));
            return;
        }
        const skew = Math.abs(Date.now() - Number(data.ts));
        if (!Number.isFinite(skew) || skew > IDENTIFY_TS_TOLERANCE_MS) {
            const errorResponse = { type: 'error', code: 'stale', error: 'identify ts outside the ±5 min window' };
            applyMessageIds(errorResponse, message);
            ws.send(JSON.stringify(errorResponse));
            return;
        }
        if (data.token !== ws.token) {
            const errorResponse = { type: 'error', code: 'token-mismatch', error: 'identify.token does not match this connection' };
            applyMessageIds(errorResponse, message);
            ws.send(JSON.stringify(errorResponse));
            return;
        }
        // ¿VIENE DIRIGIDO A MÍ? (ver PROXY_AUDIENCE, arriba). Mientras dure la migración
        // se cuenta y se dice; con `PROXY_AUDIENCE_ENFORCE=1` se rechaza.
        const audOk = PROXY_AUDIENCE && typeof data.aud === 'string' &&
            data.aud.replace(/\/+$/, '') === PROXY_AUDIENCE;
        if (!audOk) {
            if (PROXY_AUDIENCE_ENFORCE) {
                const errorResponse = { type: 'error', code: 'wrong-audience', error: 'identify without an audience, or addressed to another proxy' };
                applyMessageIds(errorResponse, message);
                ws.send(JSON.stringify(errorResponse));
                return;
            }
            const n = (identifyWithoutAudience.get(data.publickey) || 0) + 1;
            identifyWithoutAudience.set(data.publickey, n);
            // Una línea por llave, no una por identify: reconectar es normal y no hace
            // falta repetirlo. Lo que se quiere saber es QUIÉN falta por actualizar.
            if (n === 1) {
                console.warn(`[proxy] identify without an audience (aud) from ${String(data.publickey).slice(0, 60)}… — client needs @dotrino/proxy-client >= 0.18`);
            }
        }
        let pubKeyJwk;
        try { pubKeyJwk = JSON.parse(data.publickey); }
        catch (_) {
            const errorResponse = { type: 'error', code: 'bad-publickey', error: 'identify.publickey must be a serialized JWK' };
            applyMessageIds(errorResponse, message);
            ws.send(JSON.stringify(errorResponse));
            return;
        }
        const ok = verifySignatureWithJWK(data, sig, pubKeyJwk);
        if (!ok) {
            const errorResponse = { type: 'error', code: 'bad-signature', error: 'invalid identify signature' };
            applyMessageIds(errorResponse, message);
            ws.send(JSON.stringify(errorResponse));
            return;
        }
        // Si este token estaba bound a OTRA pubkey, lo soltamos primero.
        const prevPub = tokenToPubkey.get(ws.token);
        if (prevPub && prevPub !== data.publickey) {
            const oldSet = pubkeyToTokens.get(prevPub);
            if (oldSet) {
                oldSet.delete(ws.token);
                if (oldSet.size === 0) pubkeyToTokens.delete(prevPub);
            }
        }
        // Una pubkey puede estar simultáneamente en varios tokens: añadimos
        // a la set en lugar de reemplazar. Solo el primero drena la cola
        // offline; las siguientes instancias no reciben nada antiguo.
        // SIN BUZÓN (`inbox: false`): una conexión de consulta, corta (el iframe de identidad
        // pidiéndole algo a la bóveda). Se identifica para que se sepa quién habla, pero no es
        // donde la app recibe: no se le entrega nada por pubkey ni se le vacía la cola. Sin esto
        // se tragaba lo que iba al messenger y lo daba por entregado (smoke:messenger-ladder,
        // 2026-12-09). Lo que le contesten va a su token, como siempre.
        const inbox = message.inbox !== false;
        const wasFirstInstance = !hasInboxToken(data.publickey, ws.token);
        bindPubkey(data.publickey, ws.token);
        // QUÉ APP ES (fuera de lo firmado: es ruteo, y quien tiene la llave ya puede leerlo
        // todo). Con app, baja SU parte de la cola aunque la llave ya estuviera conectada en
        // otra app del mismo aparato; sin app, como siempre: solo la primera instancia.
        const connApp = appOf(message.app);
        const selfConn = activeConnections.get(ws.token);
        if (selfConn) { selfConn.app = connApp; selfConn.inbox = inbox; }
        // Federación: este proxy queda registrado como "home" de esta pubkey
        // (persistente con TTL), para encolar sus mensajes federados offline.
        registerHome(data.publickey);

        // "Una identidad": si el cliente presenta un CERT que delega ESTA pubkey D desde
        // una maestra M, registramos el token TAMBIÉN bajo M → los mensajes a M llegan a
        // este dispositivo (sin la privada de M). Aditivo: sin cert, idéntico a antes.
        unbindExtraPubkeys(ws.token);
        let masterDelivered = 0;
        let masterBound = null;
        const master = verifyDeviceCert(message.cert, data.publickey);
        if (master && master !== data.publickey) {
            const masterWasFirst = !hasInboxToken(master, ws.token);
            bindExtraPubkey(master, ws.token);
            registerHome(master);
            masterBound = master;
            if (inbox && (masterWasFirst || connApp)) masterDelivered = await flushOfflineFor(master, ws, connApp);
        }

        // Acta de perfil: bindea también el `profileId` (la PERSONA), de modo que un
        // mensaje dirigido a ella llegue a cualquiera de sus dispositivos conectados.
        let profileBound = null;
        let profileDelivered = 0;
        const profileId = verifyActaMembership(message.acta, data.publickey);
        if (profileId) actaCache.put(profileId, message.acta);
        if (profileId && profileId !== data.publickey && profileId !== masterBound) {
            const profileWasFirst = !hasInboxToken(profileId, ws.token);
            bindExtraPubkey(profileId, ws.token);
            registerHome(profileId);
            profileBound = profileId;
            if (inbox && (profileWasFirst || connApp)) profileDelivered = await flushOfflineFor(profileId, ws, connApp);
        } else if (profileId) {
            profileBound = profileId;
        }

        const delivered = inbox && (wasFirstInstance || connApp) ? await flushOfflineFor(data.publickey, ws, connApp) : 0;
        const response = { type: 'identified', publickey: data.publickey, queued_delivered: delivered + masterDelivered + profileDelivered, master: masterBound, profile: profileBound };
        applyMessageIds(response, message);
        ws.send(JSON.stringify(response));
    } catch (e) {
        console.error('handleIdentifyMessage error:', e);
        try {
            const errorResponse = { type: 'error', error: 'Error interno en identify' };
            applyMessageIds(errorResponse, message);
            ws.send(JSON.stringify(errorResponse));
        } catch (_) {}
    }
}

// Registrar/actualizar la push subscription de una pubkey. El sobre va
// firmado por el vault (misma verificación que identify): la firma prueba
// que quien envía la subscription es dueño de esa pubkey.
//   data: { op:'push-subscribe', publickey, subscription, ts }
/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handlePushSubscribeMessage(ws, message) {
    const token = ws.token;
    try {
        const data = message.data;
        const sig  = message.signature;
        if (!data || !sig || data.op !== 'push-subscribe' || !data.publickey || !data.subscription || !data.ts) {
            const e = { type: 'error', code: 'bad-format', error: 'invalid push-subscribe format (expected data:{op:"push-subscribe",publickey,subscription,ts}+signature)' };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        const skew = Math.abs(Date.now() - Number(data.ts));
        if (!Number.isFinite(skew) || skew > IDENTIFY_TS_TOLERANCE_MS) {
            const e = { type: 'error', code: 'stale', error: 'push-subscribe ts outside the ±5 min window' };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        let pubKeyJwk;
        try { pubKeyJwk = JSON.parse(data.publickey); }
        catch (_) {
            const e = { type: 'error', code: 'bad-publickey', error: 'push-subscribe.publickey must be a serialized JWK' };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        if (!verifySignatureWithJWK(data, sig, pubKeyJwk)) {
            const e = { type: 'error', code: 'bad-signature', error: 'invalid push-subscribe signature' };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        // La subscription viaja como string JSON (sobre plano => firma canónica
        // idéntica entre cliente/vault/servidor). La parseamos para guardarla.
        let subscription = data.subscription;
        if (typeof subscription === 'string') {
            try { subscription = JSON.parse(subscription); }
            catch (_) {
                const e = { type: 'error', code: 'bad-subscription', error: 'push-subscribe.subscription is not valid JSON' };
                applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
            }
        }
        // Dos formas: la PushSubscription del navegador (endpoint + keys) o el token de
        // la app nativa (`{ kind:'fcm', token }` en Android, `{ kind:'apns', token, topic, env }`
        // en iOS). Cualquier otra cosa no es una suscripción.
        // EL TIMBRE DE UNA BÓVEDA QUE NO VIVE CONECTADA (`{ kind:'wake', url }`): lo firma su
        // llave de comunicación y el acta prueba que es de la cuenta, así que se guarda para
        // la CUENTA, que es a quien le escriben los servicios. Sin acta válida no hay timbre.
        const wake = parseWakeSubscription(subscription);
        if (wake) {
            const profileId = verifyActaMembership(message.acta, data.publickey);
            if (!profileId) {
                const e = { type: 'error', code: 'not-a-member', error: 'push-subscribe (wake): the record does not name this key' };
                applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
            }
            // Con `self` se guarda para quien firma (un miembro de esa cuenta); sin él, para
            // la cuenta. Las dos plazas son distintas: una réplica no le quita la suya a la bóveda.
            actaCache.put(profileId, message.acta);
            const owner = wake.self ? data.publickey : profileId;
            setPushSubscription(owner, WAKE_APP, wake);
            registerHome(owner);
            const response = { type: 'push-subscribed', publickey: owner, app: WAKE_APP };
            applyMessageIds(response, message);
            ws.send(JSON.stringify(response));
            return;
        }
        const isWeb = subscription && typeof subscription.endpoint === 'string';
        const isFcm = subscription && subscription.kind === 'fcm' && typeof subscription.token === 'string' && subscription.token.length > 20 && subscription.token.length < 4096;
        const apns = parseApnsSubscription(subscription);
        if (!isWeb && !isFcm && !apns) {
            const e = { type: 'error', error: 'push-subscribe.subscription: expected a PushSubscription, { kind:"fcm", token } or { kind:"apns", token, topic, env }' };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        // DE QUÉ CUENTA DEL APARATO ES (dueño, 2026-12-11: «la notificación debería abrir la cuenta
        // que recibe los mensajes»). Un teléfono con varias cuentas registra el mismo token en
        // todas, y el timbre no decía para cuál. Es un código que el aparato inventó: no dice
        // quién es a quien transporta el aviso, y vuelve tal cual en el timbre.
        const account = ringAccount(subscription.account);
        if (account === undefined) {
            const e = { type: 'error', code: 'bad-account', error: 'push-subscribe.subscription.account must be 1 to 64 letters, digits, "-" or "_"' };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        if (isFcm) subscription = { kind: 'fcm', token: subscription.token };
        if (apns) subscription = apns;
        if (account) subscription.account = account;
        // `data.app` va DENTRO de lo firmado: dice qué app de este aparato recibe el timbre.
        const subApp = appOf(data.app);
        setPushSubscription(data.publickey, subApp, subscription);
        const response = { type: 'push-subscribed', publickey: data.publickey, app: subApp };
        applyMessageIds(response, message);
        ws.send(JSON.stringify(response));
    } catch (e) {
        console.error('handlePushSubscribeMessage error:', e);
    }
}

// UN RECEPTOR DICE QUÉ LLAVES LE QUEDAN, y se quitan sus demás suscripciones.
//   { type:'push-prune', target, app?, keep:[publickey…] }
//
// Es la baja de una cuenta que el aparato YA NO TIENE: la quitó, y con ella la llave con
// la que firmaría un `push-unsubscribe`. Sin esto el teléfono seguía sonando con los
// pedidos de una cuenta borrada (dueño, 2026-10-12).
//
// No va firmado, y no puede: no queda llave. Lo que autoriza es conocer el `target` (el
// token de APNs/FCM o el endpoint de Web Push), que solo tienen ese aparato y este proxio.
// Y lo único que se consigue con él es dejar de timbrar a ESE receptor.
/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handlePushPruneMessage(ws, message) {
    try {
        const { target, keep } = message;
        if (typeof target !== 'string' || !target || !Array.isArray(keep) || keep.some((k) => typeof k !== 'string')) {
            const e = { type: 'error', code: 'bad-format', error: 'invalid push-prune format (expected target:string, keep:[publickey…], app?)' };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        const removed = prunePushSubscriptions(target, message.app === undefined ? undefined : appOf(message.app), new Set(keep));
        const response = { type: 'push-pruned', removed };
        applyMessageIds(response, message);
        ws.send(JSON.stringify(response));
    } catch (e) {
        console.error('handlePushPruneMessage error:', e);
        const err = { type: 'error', error: 'internal error in push-prune' };
        applyMessageIds(err, message);
        try { ws.send(JSON.stringify(err)); } catch (_) {}
    }
}

// Borrar la push subscription de una pubkey (la PWA desactiva notifs).
//   data: { op:'push-unsubscribe', publickey, ts }
/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handlePushUnsubscribeMessage(ws, message) {
    try {
        const data = message.data;
        const sig  = message.signature;
        if (!data || !sig || data.op !== 'push-unsubscribe' || !data.publickey || !data.ts) {
            const e = { type: 'error', code: 'bad-format', error: 'invalid push-unsubscribe format' };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        const skew = Math.abs(Date.now() - Number(data.ts));
        if (!Number.isFinite(skew) || skew > IDENTIFY_TS_TOLERANCE_MS) {
            const e = { type: 'error', code: 'stale', error: 'push-unsubscribe ts outside the ±5 min window' };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        let pubKeyJwk;
        try { pubKeyJwk = JSON.parse(data.publickey); }
        catch (_) {
            const e = { type: 'error', code: 'bad-publickey', error: 'push-unsubscribe.publickey must be a serialized JWK' };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        if (!verifySignatureWithJWK(data, sig, pubKeyJwk)) {
            const e = { type: 'error', code: 'bad-signature', error: 'invalid push-unsubscribe signature' };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        // Con `app`, solo la de esa app; sin ella (cliente viejo), todas las de la llave.
        removePushSubscription(data.publickey, data.app === undefined ? undefined : appOf(data.app));
        const response = { type: 'push-unsubscribed', publickey: data.publickey };
        applyMessageIds(response, message);
        ws.send(JSON.stringify(response));
    } catch (e) {
        console.error('handlePushUnsubscribeMessage error:', e);
    }
}

// Helper: valida sobre firmado por el vault y devuelve la pubkey (o null).
// Self-only: el target SIEMPRE es data.publickey (quien firma).
/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 * @param {string} op
 */
function verifySignedOp(ws, message, op) {
    const data = message.data;
    const sig  = message.signature;
    if (!data || !sig || data.op !== op || !data.publickey || !data.ts) {
        const e = { type: 'error', code: 'bad-format', error: `invalid ${op} format` };
        applyMessageIds(e, message); ws.send(JSON.stringify(e)); return null;
    }
    const skew = Math.abs(Date.now() - Number(data.ts));
    if (!Number.isFinite(skew) || skew > IDENTIFY_TS_TOLERANCE_MS) {
        const e = { type: 'error', code: 'stale', error: `${op} ts outside the ±5 min window` };
        applyMessageIds(e, message); ws.send(JSON.stringify(e)); return null;
    }
    let jwk;
    try { jwk = JSON.parse(data.publickey); }
    catch (_) {
        const e = { type: 'error', code: 'bad-publickey', error: `${op}.publickey must be a serialized JWK` };
        applyMessageIds(e, message); ws.send(JSON.stringify(e)); return null;
    }
    if (!verifySignatureWithJWK(data, sig, jwk)) {
        const e = { type: 'error', code: 'bad-signature', error: `invalid ${op} signature` };
        applyMessageIds(e, message); ws.send(JSON.stringify(e)); return null;
    }
    return data;
}

// Programar un push a la PROPIA pubkey. data.spec = JSON string con
// { fireAt?:ms (one-shot) | cron?:string + tz?:string, payload?:object }.
/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handleSchedulePushMessage(ws, message) {
    try {
        const data = verifySignedOp(ws, message, 'schedule-push');
        if (!data) return;
        let spec;
        try { spec = JSON.parse(data.spec); }
        catch (_) {
            const e = { type: 'error', code: 'bad-spec', error: 'schedule-push.spec is not valid JSON' };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        let nextFire;
        const cron = spec.cron || null;
        const tz = spec.tz || null;
        if (cron) {
            nextFire = cronNextFire(cron, tz, Date.now());
            if (!nextFire) {
                const e = { type: 'error', code: 'bad-cron', error: 'invalid cron' };
                applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
            }
        } else {
            nextFire = Number(spec.fireAt);
            if (!Number.isFinite(nextFire) || nextFire <= Date.now()) {
                const e = { type: 'error', code: 'bad-fireat', error: 'fireAt must be a future timestamp (ms)' };
                applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
            }
        }
        const payload = spec.payload ? JSON.stringify(spec.payload) : null;
        // `data.app` va DENTRO de lo firmado, como en push-subscribe: el timbre es dirigido. Sin app
        // no sonaría en ninguna app con nombre (delivery.decision.js): se rechaza aquí, a la vista.
        if (!appOf(data.app)) {
            const e = { type: 'error', code: 'app-required', error: 'schedule-push needs the app it rings (data.app, signed)' };
            applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
        }
        const jobId = persist.insertScheduledPush({ pubkey: data.publickey, app: appOf(data.app), payload, nextFire, cron, tz });
        const response = { type: 'push-scheduled', jobId, nextFire };
        applyMessageIds(response, message);
        ws.send(JSON.stringify(response));
    } catch (e) {
        console.error('handleSchedulePushMessage error:', e);
    }
}

// Cancelar un job propio. data.jobId.
/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handleCancelPushMessage(ws, message) {
    try {
        const data = verifySignedOp(ws, message, 'cancel-push');
        if (!data) return;
        const jobId = Number(data.jobId);
        const job = persist.getScheduledPush(jobId);
        // Self-only: solo podés cancelar tus propios jobs.
        if (job && job.pubkey === data.publickey) persist.deleteScheduledPush(jobId);
        const response = { type: 'push-canceled', jobId };
        applyMessageIds(response, message);
        ws.send(JSON.stringify(response));
    } catch (e) {
        console.error('handleCancelPushMessage error:', e);
    }
}

// Listar los jobs propios.
/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handleListPushesMessage(ws, message) {
    try {
        const data = verifySignedOp(ws, message, 'list-pushes');
        if (!data) return;
        const rows = persist.listScheduledPushesForPubkey(data.publickey);
        const jobs = rows.map(r => ({
            jobId: r.id,
            app: r.app || null,
            nextFire: r.next_fire,
            cron: r.cron || null,
            tz: r.tz || null,
            payload: r.payload ? JSON.parse(r.payload) : null
        }));
        const response = { type: 'push-list', jobs };
        applyMessageIds(response, message);
        ws.send(JSON.stringify(response));
    } catch (e) {
        console.error('handleListPushesMessage error:', e);
    }
}

// ----- citas de emparejamiento (el código corto que ve un humano) -----

/**
 * Emite (o renueva) la cita de ESTA conexión.
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handlePairCodeMessage(ws, message) {
    if (!nodeIdentity) {
        const e = { type: 'error', code: 'no-node-identity', error: 'this node cannot issue codes (it has no node identity)' };
        applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
    }
    const res = pairingCodes.create({
        instance: ws.token,
        pubkey: tokenToPubkey.get(ws.token) || null,
        hint: nodeIdentity.hint,
        ttlMs: message.ttlMs
    });
    if (!res) {
        const e = { type: 'error', code: 'code-failed', error: 'could not issue the code' };
        applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
    }
    const response = { type: 'pair-code', code: res.code, expiresAt: res.expiresAt, node: nodeIdentity.nodeId };
    applyMessageIds(response, message);
    ws.send(JSON.stringify(response));
}

/**
 * Canjea una cita y devuelve a quién apunta.
 *
 * Los 2 primeros caracteres del código son un FILTRO —los dos primeros del id
 * del nodo que lo emitió—, no un reclamo exclusivo: puede haber más de un
 * candidato. Se les pregunta a TODOS los que coincidan (en la práctica, uno)
 * y se exige que conteste que sí EXACTAMENTE UNO.
 *
 * Nunca se elige "el primero que conteste": ahí es donde un nodo hostil se
 * cuela a quedarse con emparejamientos ajenos. Si contestan dos, se rechaza y
 * se pide otro código — molesta, pero no entrega a nadie con quien no era.
 * Y como el filtro sale del id DERIVADO de la llave, un nodo no puede siquiera
 * figurar como candidato de un código que no le corresponde.
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 */
function handlePairRedeemMessage(ws, message) {
    const raw = message.code;
    const code = require('./pairingCodes').normalizeCode(raw);
    // Se valida la FORMA antes de mover nada por la malla: un código con
    // símbolos que este ecosistema no emite no puede existir en ningún nodo,
    // así que preguntarlo sería tráfico s2s regalado a quien mande basura.
    if (!code || code.length !== nodeIdentityLib.CODE_HINT_LEN + 4 || !require('./alphabet').isEmittable(code)) {
        const e = { type: 'pair-redeem', ok: false, code: 'invalid-code', error: 'invalid code' };
        applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
    }
    const hint = code.slice(0, nodeIdentityLib.CODE_HINT_LEN);

    const remotes = nodeIdentity ? peerRegistry.candidatesByHint(hint) : [];
    const isCandidate = !nodeIdentity || hint === nodeIdentity.hint;

    // Caso común y barato: solo yo puedo tenerlo.
    if (isCandidate && remotes.length === 0) {
        const r = pairingCodes.redeem(code);
        const response = r.error
            ? { type: 'pair-redeem', ok: false, code: r.code, error: r.error }
            : { type: 'pair-redeem', ok: true, instance: r.instance, publickey: r.pubkey || null };
        applyMessageIds(response, message);
        ws.send(JSON.stringify(response));
        return;
    }
    if (!isCandidate && remotes.length === 0) {
        const e = { type: 'pair-redeem', ok: false, code: 'unknown-code-node', error: 'no known node can hold that code' };
        applyMessageIds(e, message); ws.send(JSON.stringify(e)); return;
    }

    // Hay varios candidatos (o uno remoto): se pregunta a todos y se espera.
    const rid = `r${++redeemSeq}`;
    const local = isCandidate ? pairingCodes.redeem(code) : null;
    /** @type {import('./types/index.js').PendingRedeem} */
    const pending = {
        ws, message,
        expected: remotes.length,
        replies: local && !local.error ? [{ instance: /** @type {string} */ (local.instance), pubkey: /** @type {string | null} */ (local.pubkey) }] : [],
        received: 0,
        timer: null
    };
    const resolve = () => {
        if (!pendingRedeems.has(rid)) return;
        pendingRedeems.delete(rid);
        // El temporizador se arma justo después de crear `resolve`, antes de que nada pueda llamarla.
        clearTimeout(/** @type {NodeJS.Timeout} */ (pending.timer));
        let response;
        if (pending.replies.length === 1) {
            const r = pending.replies[0];
            response = { type: 'pair-redeem', ok: true, instance: r.instance, publickey: r.pubkey || null };
        } else if (pending.replies.length > 1) {
            // Colisión real o un nodo mintiendo. En los dos casos la respuesta
            // correcta es la misma: no adivinar.
            response = { type: 'pair-redeem', ok: false, code: 'ambiguous-code', error: 'ambiguous code: ask for a new one' };
            console.warn(`[pair] ambiguous code (${pending.replies.length} nodes claim it) — filter ${hint}`);
        } else {
            response = { type: 'pair-redeem', ok: false, code: 'invalid-code', error: 'invalid or already used code' };
        }
        applyMessageIds(response, pending.message);
        try { pending.ws.send(JSON.stringify(response)); } catch (_) {}
    };
    pending.resolve = resolve;
    const redeemTimer = setTimeout(resolve, 6000);
    pending.timer = redeemTimer;
    if (redeemTimer.unref) redeemTimer.unref();
    pendingRedeems.set(rid, pending);

    let sentCount = 0;
    for (const peer of remotes) {
        if (mesh.sendTo(peer.pubkey, 'pair-redeem', { rid, code }, { retain: false })) sentCount++;
    }
    pending.expected = sentCount;
    // Si ningún candidato remoto era alcanzable, se resuelve ya con lo local.
    if (sentCount === 0) resolve();
}

/**
 * El id corto de una llave (`AB12-CD34-EF56`), el mismo código con que se nombra una cuenta o un proxio.
 * @param {string} pubkey
 */
function keyIdOf(pubkey) {
    try { return nodeIdentityLib.deriveNodeId(pubkey).replace(/(.{4})(?=.)/g, '$1-'); }
    catch (_) { return 'bad-key'; }
}

/** Cada cuánto se repite el aviso `app-required` por remitente, destinatario y tipo. */
const APP_REQUIRED_EVERY_MS = 60 * 60 * 1000;
/** @type {Map<string, number>} */
const appRequiredAt = new Map();

/**
 * UN MENSAJE POR PUBKEY SIN APP es un error del que manda (dueño, 2026-12-11: «debemos detener ese
 * no dice, pero que sea error visible»). No timbra a ninguna app con nombre (delivery.decision.js);
 * aquí se dice quién lo mandó y a quién, en el log del proxio y al que manda (`warning`), para
 * arreglarlo en su sitio. El tipo solo se ve si viajó en claro; sellado, el proxio no lo sabe.
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {string | null} senderPubkey
 * @param {string[]} targets
 * @param {import('./types/index.js').ClientMessage} message
 */
function warnAppRequired(ws, senderPubkey, targets, message) {
    // El cuerpo llega como texto JSON (o bytes, sellado): el tipo solo se ve si viajó en claro.
    let body = /** @type {any} */ (message.message);
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { body = null; } }
    const msgType = (body && typeof body === 'object') ? (typeof body.type === 'string' ? body.type : (body.sealed ? 'sealed' : 'unknown')) : (Buffer.isBuffer(message.message) ? 'binary' : 'unknown');
    const conn = activeConnections.get(ws.token);
    const from = `${senderPubkey ? keyIdOf(senderPubkey) : 'no-identify'} (app ${conn?.app || 'none'}, token ${String(ws.token).slice(0, 12)})`;
    const to = (targets || []).filter((t) => typeof t === 'string').map(keyIdOf);
    const key = `${senderPubkey || ws.token}|${to.join(',')}|${msgType}`;
    const now = Date.now();
    if (now - (appRequiredAt.get(key) || 0) < APP_REQUIRED_EVERY_MS) return;
    appRequiredAt.set(key, now);
    if (appRequiredAt.size > 5000) for (const [k, t] of appRequiredAt) if (now - t >= APP_REQUIRED_EVERY_MS) appRequiredAt.delete(k);
    console.warn(`[app-required] ${from} → ${to.join(', ')}: message ${msgType} names no app; it rings no named app — fix the sender (pass { app })`);
    try { ws.send(JSON.stringify({ type: 'warning', code: 'app-required', message: `message ${msgType} to ${to.join(', ')} names no app: pass { app } (it rings no named app)`, to, msgType })); } catch (_) {}
}

/**
 * ¿Tiene esta llave alguna conexión que RECIBE (no las de `inbox: false`)? `except`: la que se
 * está identificando ahora, que todavía no cuenta.
 * @param {string} pubkey @param {string} [except]
 */
function hasInboxToken(pubkey, except) {
    const set = pubkeyToTokens.get(pubkey);
    if (!set) return false;
    for (const t of set) {
        if (t === except) continue;
        const c = activeConnections.get(t);
        if (c && c.inbox !== false) return true;
    }
    return false;
}

/**
 * @param {import('./types/index.js').ClientSocket} ws
 * @param {import('./types/index.js').ClientMessage} message
 * @param {string[]} targetPubkeys
 */
async function handlePubkeyAddressedMessage(ws, message, targetPubkeys) {
    const senderPubkey = tokenToPubkey.get(ws.token) || null;
    const now = Date.now();
    // Mensaje EFÍMERO: si el destinatario no está ahora, no vale la pena
    // guardarlo. La cola offline entrega hasta 24 h después, que es correcto
    // para un mensaje de chat y veneno para el tráfico de tiempo real: una
    // jugada de ajedrez o una oferta SDP entregadas mañana no solo son
    // inútiles, reinician negociaciones imposibles y muestran movimientos
    // fuera de contexto. Lo marca quien envía, que es el único que sabe si su
    // payload caduca.
    const ephemeral = message.ephemeral === true;
    // Mensaje CALLADO: se encola igual, pero no se toca el timbre push. Lo marca quien
    // envía para lo que puede esperar a que la otra punta abra sola (un aviso de que
    // algo cambió). Sin esto, cada aviso de la bóveda hacía sonar el teléfono con
    // «alguien pide tus claves», y al abrir no había ningún pedido.
    const quiet = message.quiet === true;
    // A QUÉ APP va (ruteo, ver `appOf` y delivery.decision.js).
    const app = appOf(message.app);
    if (!app) warnAppRequired(ws, senderPubkey, targetPubkeys, message);
    const expiresAt = now + OFFLINE_TTL_MS;
    /** @type {string[]} */
    const sentInline = [];
    /** @type {string[]} */
    const queued = [];
    /** @type {string[]} */
    const dropped = [];
    /** @type {string[]} */
    const failed = [];
    // Por qué no se pudo encolar (p. ej. `queue-unavailable`): sin esto, «no está y no
    // se pudo guardar» se veía igual que un destinatario inválido.
    /** @type {string | null} */
    let queueError = null;
    let totalDeliveries = 0;
    const queueFor = async (/** @type {string} */ pk) => {
        try {
            await enqueueOffline(pk, { from: ws.token, fromPubkey: senderPubkey, message: message.message, queuedAt: now, expiresAt, bytes: bytesOfMessage(message.message), app });
        } catch (e) {
            console.error(`[queue] message for an offline recipient could not be queued (${/** @type {NodeJS.ErrnoException} */ (e).code || 'error'}): ${/** @type {Error} */ (e).message}`);
            queueError = /** @type {NodeJS.ErrnoException} */ (e).code || 'queue-unavailable';
            failed.push(pk);
            return;
        }
        queued.push(pk);
        // Timbre push (sin contenido): despierta a la app destinataria
        // para que reconecte y baje su cola. Best-effort.
        if (!quiet) ringPush(pk, app, ringHint(message.message));
    };
    for (const pk of targetPubkeys) {
        if (!pk || typeof pk !== 'string') { failed.push(pk); continue; }
        // Self?
        if (senderPubkey && pk === senderPubkey) { failed.push(pk); continue; }
        const targetTokens = pubkeyToTokens.get(pk);  // Set or undefined
        // Filtrar tokens cuyo ws siga vivo (no debería haber zombies, pero por si acaso).
        const liveConns = [];
        if (targetTokens) {
            for (const t of targetTokens) {
                const conn = activeConnections.get(t);
                // Solo las conexiones de ESA app (o las que no dijeron cuál): si la app
                // destino no está abierta, el mensaje se encola para ella aunque otra app
                // del mismo aparato esté conectada.
                if (conn && conn.inbox !== false && deliversTo('live', app, conn.app)) liveConns.push({ token: t, conn });
            }
        }
        if (liveConns.length > 0) {
            let anySent = false;
            // Fan-out: una entrega por cada instancia activa de la pubkey.
            for (const { token: targetToken, conn } of liveConns) {
                try {
                    wireBody.sendMessage(conn.ws, { type: 'message', from: ws.token, from_publickey: senderPubkey }, message.message);
                    connectionPairs.add(createPairKey(ws.token, targetToken));
                    anySent = true;
                    totalDeliveries++;
                } catch (_) { /* skip esa instancia, intenta las demás */ }
            }
            if (anySent) {
                sentInline.push(pk);
                // EL TIMBRE SUENA SIEMPRE, también cuando se entrega en vivo, y la app
                // decide qué hace con él (dueño, 2026-10-16). Una conexión que el proxio
                // cree viva puede estar muerta: un teléfono que pasó a segundo plano tarda
                // hasta un minuto en caer por el latido, y lo que se le entrega ahí no lo
                // ve nadie — así no llegó un pedido de aprobación hasta cerrar y abrir la
                // app. Adivinar aquí si la app «está» es justo lo que fallaba. Solo no
                // suenan los callados (los marca quien envía) y los efímeros (tiempo real:
                // tarde no sirven).
                if (!quiet && !ephemeral) ringPush(pk, app, ringHint(message.message));
            } else failed.push(pk);
        } else if (PROXY_PEERS.length) {
            // Federación: no hay instancias locales → reenviar a la malla (un
            // peer puede tener al destinatario online, o ser su home y encolar).
            // ADEMÁS encolamos local como FALLBACK para no perder el mensaje si
            // el home aún no se conoce (la app dedup por `mid`). El receptor
            // federado, en cambio, solo encola si es home (evita acumular en
            // proxies intermedios).
            forwardToPeers(pk, message.message, senderPubkey, now, expiresAt, ephemeral, quiet, app);
            if (ephemeral) {
                // Se intenta la entrega en vivo por la malla, pero no se guarda
                // nada: si el destinatario no está, se perdió y punto.
                dropped.push(pk);
            } else {
                await queueFor(pk);
            }
        } else if (ephemeral) {
            // Sin federación y sin destinatario local: no hay a quién entregar.
            dropped.push(pk);
        } else {
            // Sin federación: comportamiento actual (cola offline 24h single-drain).
            await queueFor(pk);
        }
    }
    if (queued.length || failed.length || dropped.length) {
        /** @type {Record<string, unknown>} */
        const response = {
            type: 'message_sent',
            sent: sentInline.length,
            deliveries: totalDeliveries,  // entregas reales tras fan-out
            queued: queued,
            failed: failed
        };
        // `dropped` solo aparece con mensajes efímeros: dice "no se guardó",
        // que para la app NO es lo mismo que "falló" ni que "quedó encolado".
        if (dropped.length) response.dropped = dropped;
        if (queueError) response.code = queueError;
        applyMessageIds(response, message);
        try { ws.send(JSON.stringify(response)); } catch (_) {}
    }
}
// Handles de intervalos para poder limpiarlos en stop()
/** @type {ReturnType<typeof setInterval> | null} */
let channelCleanupInterval = null;
/** @type {ReturnType<typeof setInterval> | null} */
let livenessInterval = null;
const WS_LIVENESS_MS = 30 * 1000;

/** Termina los clientes que no contestaron el ping anterior y manda el siguiente. */
function sweepDeadClients() {
    for (const [, conn] of activeConnections) {
        const ws = conn.ws;
        if (ws.isAlive === false) { try { ws.terminate(); } catch (_) {} continue; }
        ws.isAlive = false;
        try { ws.ping(); } catch (_) {}
    }
}
/** @type {ReturnType<typeof setInterval> | null} */
let tokenCleanupInterval = null;
/** @type {ReturnType<typeof setInterval> | null} */
let offlineQueueInterval = null;
/** @type {ReturnType<typeof setInterval> | null} */
let scheduledPushInterval = null;

/**
 * Inicia el servidor en el puerto indicado.
 * @param {number} [port] Puerto a usar. 0 = puerto asignado por el OS. Default: PORT del entorno.
 * @returns {Promise<number>} Puerto efectivo en el que está escuchando.
 */
async function start(port = Number(PORT)) {
    // Antes de nada, la identidad: el id de nodo va delante de cada instancia que
    // se emita, así que tiene que estar puesto ANTES de aceptar la primera
    // conexión. Leerla es lo único asíncrono del arranque.
    await initNodeIdentity();
    // Dónde van los mensajes en tránsito: con PROXY_CONTENT_URL, al content de la cuenta de
    // este nodo. Se comprueba de quién es el node antes de guardarle nada (y cada minuto
    // mientras no cuadre: el node puede arrancar después que el proxio).
    if (contentQueue) contentQueue.start();
    else console.log('[queue] in-flight messages are stored locally (SQLite); set PROXY_CONTENT_URL to keep them in this account\'s content node');
    // Quién ya conozco, antes de aceptar nada: la federación puede tardar en
    // levantarse (la configura la bóveda), pero un peer ya pineado que llame
    // mientras tanto no tiene por qué rebotar.
    if (nodeIdentity) loadPeerPins();
    return new Promise((resolve, reject) => {
        channelCleanupInterval = setInterval(cleanupExpiredChannelEntries, 60 * 1000);
        livenessInterval = setInterval(sweepDeadClients, WS_LIVENESS_MS);
        tokenCleanupInterval = tokenManager.startCleanupInterval(5);
        pairingCodes.startCleanup();
        offlineQueueInterval = setInterval(cleanupOfflineQueues, 60 * 1000);
        // Push programado: descartar lo vencido al arrancar y luego tick periódico.
        reconcileScheduledPushes();
        scheduledPushInterval = setInterval(runScheduledPushes, SCHED_TICK_MS);
        // Federación: purgar registros de "home" vencidos (TTL) cada hora.
        setInterval(() => {
            try {
                const cutoff = Date.now() - HOME_TTL_MS;
                persist.deleteExpiredHomes(cutoff);
                homePubkeys.clear();
                for (const pk of persist.loadHomes(cutoff)) homePubkeys.add(pk);
            } catch (e) { console.warn('[fed] homes purge failed:', /** @type {Error} */ (e).message); }
            try {
                const cutoffEnc = Date.now() - ENCPUB_TTL_MS;
                persist.deleteExpiredEncPubs(cutoffEnc);
                encPubs.clear();
                for (const row of persist.loadEncPubs(cutoffEnc)) {
                    try { encPubs.set(row.pubkey, { data: JSON.parse(row.data), signature: row.signature, ts: row.ts }); }
                    catch (_) {}
                }
            } catch (e) { console.warn('[encpub] purge failed:', /** @type {Error} */ (e).message); }
        }, 60 * 60 * 1000).unref();
        startFederation();

        const onError = (/** @type {Error} */ err) => {
            server.removeListener('error', onError);
            reject(err);
        };
        server.on('error', onError);

        // HOST opcional: bindear a 127.0.0.1 detrás de nginx (no exponer el puerto
        // crudo). Sin HOST → todas las interfaces (comportamiento previo).
        const bindHost = process.env.HOST || undefined;
        server.listen(port, bindHost, () => {
            server.removeListener('error', onError);
            // Escuchando por TCP, `address()` es un AddressInfo.
            const actualPort = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
            if (process.env.NODE_ENV !== 'test') {
                console.log(`=========================================`);
                console.log(`🚀 WebSocket proxy started`);
                console.log(`📡 Port: ${actualPort}`);
                console.log(`🌐 URL: ws://localhost:${actualPort}/`);
                console.log(`📊 Active connections: 0`);
                console.log(`=========================================`);
                console.log(`⏰ ${new Date().toLocaleString()}`);
                console.log(`=========================================`);
                // Secretos del vault (TURN): DESPUÉS de escuchar — el transporte
                // nunca espera al vault; solo la feature. En tests no aplica.
                try { startVaultSecretsLoop(); } catch (e) { console.error('[vault] could not start loading secrets:', /** @type {Error} */ (e).message); }
            }
            resolve(actualPort);
        });
    });
}

/**
 * Detiene el servidor: limpia intervalos, cierra todas las conexiones y resetea el estado.
 * @returns {Promise<void>}
 */
function stop() {
    if (contentQueue) contentQueue.stop();
    if (channelCleanupInterval) {
        clearInterval(channelCleanupInterval);
        channelCleanupInterval = null;
    }
    if (livenessInterval) {
        clearInterval(livenessInterval);
        livenessInterval = null;
    }
    if (offlineQueueInterval) {
        clearInterval(offlineQueueInterval);
        offlineQueueInterval = null;
    }
    if (scheduledPushInterval) {
        clearInterval(scheduledPushInterval);
        scheduledPushInterval = null;
    }
    if (tokenCleanupInterval) {
        clearInterval(tokenCleanupInterval);
        tokenCleanupInterval = null;
    }
    peerRegistry.stopRefresh();
    pairingCodes.stopCleanup();
    mesh.stop();

    // Cerrar todas las conexiones de cliente
    for (const [, conn] of activeConnections) {
        try { conn.ws.terminate(); } catch (_) { /* noop */ }
    }
    activeConnections.clear();
    publicChannels.clear();
    connectionPairs.clear();

    // Resetear tokenManager
    for (const t of tokenManager.getAllActiveTokens()) {
        tokenManager.releaseToken(t);
    }

    // Reset rate limiter (drops in-memory state, allows tests to start fresh)
    if (rateLimiter && typeof rateLimiter.destroy === 'function') {
        rateLimiter.destroy();
    }
    rateLimiter = createRateLimiter();

    if (vaultSecretsHandle && 'stop' in vaultSecretsHandle && typeof vaultSecretsHandle.stop === 'function') vaultSecretsHandle.stop();
    vaultSecretsHandle = null;

    return new Promise((resolve) => {
        wss.close(() => {
            server.close(() => resolve());
        });
    });
}

// Auto-start solo cuando se ejecuta directamente (no cuando se importa desde tests)
if (require.main === module) {
    // §15: una vez al día, si sus pilares tienen versión nueva, lo dice en el log.
    require('./updateWatch').startUpdateWatch().catch((e) => console.error('[update] could not start the watch:', e.message));
    start().catch((err) => {
        if (err.code === 'EADDRINUSE') {
            console.error(`Error: port ${Number(PORT)} is already in use.`);
            console.error(`   Change the port in .env or free it.`);
        } else {
            console.error(`Error starting the server:`, err);
        }
        process.exit(1);
    });
}

/**
 * Reemplazar el rate limiter activo (utilidad para tests con configuración custom).
 */
/** @param {import('./types/index.js').RateLimiter} newLimiter */
function setRateLimiter(newLimiter) {
    if (rateLimiter && typeof rateLimiter.destroy === 'function') rateLimiter.destroy();
    rateLimiter = newLimiter;
}

function getRateLimiter() { return rateLimiter; }


// `applyFederationConfig` sale aquí porque es la costura
// por donde entra la configuración de la bóveda, y probarla de verdad exige poder
// llamarla con el servidor ya escuchando (que es justo cuando llega el bundle).
module.exports = { start, stop, server, wss, setRateLimiter, getRateLimiter, applyFederationConfig, verifyActaMembership, verifyActaSeal, canSeal, _ringHint: ringHint, _ringPayload: ringPayload, _actaCache: actaCache };

// Manejo de cierre limpio. Atendemos SIGINT (Ctrl+C) y SIGTERM: este último es
// el que manda `systemctl stop/restart`; sin handler, Node lo terminaba pero el
// servicio quedaba a la espera del TimeoutStopSec (~30-90s) — los deploys del CD
// (cc-deploy) reiniciaban lentísimo. Con SIGTERM atendido, el restart es inmediato.
let shuttingDown = false;
/** @param {string} signal */
function gracefulShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n=========================================');
    console.log(`Received signal ${signal}`);
    console.log(`Closing ${activeConnections.size} active connection(s)...`);

    // Avisar la baja a los peers ANTES de cerrar. Esto era imposible: la función
    // cerraba los sockets y llamaba a process.exit(0) en la línea siguiente, de
    // forma síncrona, así que nada asíncrono llegaba a salir. Como consecuencia,
    // en CADA deploy los peers seguían ruteando hacia un proceso muerto hasta
    // que se les caía el enlace por su cuenta.
    try { mesh.sayGoodbye(); } catch (_) {}

    // Cerrar todas las conexiones activas
    for (const [token, conn] of activeConnections) {
        conn.ws.close();
    }

    // Margen corto para que salgan los `bye` y los `close` por el cable. No es
    // "esperar a que todo termine": es no matar el proceso en el mismo tick.
    const grace = setTimeout(() => {
        try { mesh.stop(); } catch (_) {}
        console.log('Server closed cleanly');
        console.log('=========================================');
        process.exit(0);
    }, Number(process.env.PROXY_SHUTDOWN_GRACE_MS || 250));
    if (grace.unref) grace.unref();
}
process.on('SIGINT', () => gracefulShutdown('SIGINT (Ctrl+C)'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
