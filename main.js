"use strict";

const {
    app,
    BrowserWindow,
    ipcMain,
    dialog,
    safeStorage
} = require("electron");

const { autoUpdater } = require("electron-updater");

const path = require("path");
const fs = require("fs");
const dgram = require("dgram");
const crypto = require("crypto");
const { fileURLToPath } = require("url");

const { startServer, stopServer } = require("./server/signaling");

// ======================================================
// CONFIGURATION
// ======================================================

const DISCOVERY_PORT = 41234;
const SERVER_PORT = 3000;
const DISCOVERY_TIMEOUT = 3000;

const MAX_SESSION_KEYS = 100;
const MAX_CONTENT_SIZE = 24 * 1024 * 1024;

const sessionKeys = new Map();
const sessionApprovals = new Map();

let discovery = null;
let announceInterval = null;

let isHost = false;
let serverUrl = null;
let networkInitialization = null;

let shuttingDown = false;
let mainWindow = null;
let rendererPath = null;

// ======================================================
// CHEMIN DU RENDERER
// ======================================================

function resolveRendererPath() {
    const possiblePaths = [
        path.join(__dirname, "render", "index.html"),
        path.join(__dirname, "renderer", "index.html")
    ];

    for (const candidate of possiblePaths) {
        if (fs.existsSync(candidate)) {
            return path.resolve(candidate);
        }
    }

    console.error("FICHIER HTML INTROUVABLE.");

    console.error("Dossier du projet :", __dirname);

    for (const candidate of possiblePaths) {
        console.error("Chemin vérifié :", candidate);
    }

    throw new Error(
        "Impossible de trouver index.html dans render/ ou renderer/."
    );
}

// ======================================================
// VALIDATION
// ======================================================

function validateSessionId(sessionId) {
    if (
        typeof sessionId !== "string" ||
        !/^[a-fA-F0-9]{12,128}$/.test(sessionId)
    ) {
        throw new Error("Identifiant de session invalide.");
    }
}

function validateBase64(value, name, maxLength = MAX_CONTENT_SIZE) {
    if (typeof value !== "string") {
        throw new Error(`${name} invalide.`);
    }

    if (value.length > Math.ceil(maxLength * 4 / 3) + 4) {
        throw new Error(`${name} trop volumineux.`);
    }

    if (value.length === 0) {
        return Buffer.alloc(0);
    }

    if (
        value.length % 4 !== 0 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
    ) {
        throw new Error(`${name} : encodage Base64 invalide.`);
    }

    const buffer = Buffer.from(value, "base64");

    if (buffer.toString("base64") !== value) {
        throw new Error(`${name} : encodage Base64 non canonique.`);
    }

    if (buffer.length > maxLength) {
        throw new Error(`${name} trop volumineux.`);
    }

    return buffer;
}

function validateSender(event) {
    const frame = event.senderFrame;

    if (!frame) {
        throw new Error("Émetteur IPC introuvable.");
    }

    let actualPath;

    try {
        const url = new URL(frame.url);

        if (url.protocol !== "file:") {
            throw new Error("Protocole non autorisé.");
        }

        actualPath = path.resolve(fileURLToPath(url));

    } catch {
        throw new Error("Origine IPC invalide.");
    }

    const expectedPath = path.resolve(
        rendererPath || resolveRendererPath()
    );

    const actual = process.platform === "win32"
        ? actualPath.toLowerCase()
        : actualPath;

    const expected = process.platform === "win32"
        ? expectedPath.toLowerCase()
        : expectedPath;

    if (actual !== expected) {
        throw new Error("Page IPC non autorisée.");
    }
}

function registerHandler(channel, handler) {
    ipcMain.handle(channel, async (event, ...args) => {
        validateSender(event);

        try {
            return await handler(...args);

        } catch (error) {
            console.error(
                `Erreur IPC (${channel}) :`,
                error
            );

            return {
                success: false,
                error: error.message || "Erreur interne."
            };
        }
    });
}

// ======================================================
// IDENTITE CRYPTOGRAPHIQUE
// ======================================================

function getIdentityPath() {
    return path.join(
        app.getPath("userData"),
        "device-identity.json"
    );
}

async function getOrCreateDeviceIdentity() {
    if (!await safeStorage.isAsyncEncryptionAvailable()) {
        throw new Error(
            "Le stockage sécurisé n'est pas disponible sur cet appareil."
        );
    }

    const identityPath = getIdentityPath();

    if (fs.existsSync(identityPath)) {
        const saved = JSON.parse(
            fs.readFileSync(identityPath, "utf8")
        );

        if (
            !saved.ed25519PublicKey ||
            !saved.x25519PublicKey ||
            !saved.encryptedPrivateKeys ||
            !saved.fingerprint
        ) {
            throw new Error(
                "Identité cryptographique corrompue."
            );
        }

        const edPublic = crypto.createPublicKey(
            saved.ed25519PublicKey
        );

        const xPublic = crypto.createPublicKey(
            saved.x25519PublicKey
        );

        if (
            edPublic.asymmetricKeyType !== "ed25519" ||
            xPublic.asymmetricKeyType !== "x25519"
        ) {
            throw new Error(
                "Types de clés cryptographiques invalides."
            );
        }

        const fingerprint = crypto
            .createHash("sha256")
            .update(
                saved.ed25519PublicKey +
                saved.x25519PublicKey
            )
            .digest("hex");

        if (fingerprint !== saved.fingerprint) {
            throw new Error(
                "Empreinte de l'identité invalide."
            );
        }

        return {
            ed25519PublicKey: saved.ed25519PublicKey,
            x25519PublicKey: saved.x25519PublicKey,
            fingerprint: saved.fingerprint
        };
    }

    const ed25519 = crypto.generateKeyPairSync(
        "ed25519",
        {
            publicKeyEncoding: {
                type: "spki",
                format: "pem"
            },
            privateKeyEncoding: {
                type: "pkcs8",
                format: "pem"
            }
        }
    );

    const x25519 = crypto.generateKeyPairSync(
        "x25519",
        {
            publicKeyEncoding: {
                type: "spki",
                format: "pem"
            },
            privateKeyEncoding: {
                type: "pkcs8",
                format: "pem"
            }
        }
    );

    const privateKeys = JSON.stringify({
        ed25519PrivateKey: ed25519.privateKey,
        x25519PrivateKey: x25519.privateKey
    });

    const encryptedPrivateKeys =
        await safeStorage.encryptStringAsync(privateKeys);

    const fingerprint = crypto
        .createHash("sha256")
        .update(ed25519.publicKey + x25519.publicKey)
        .digest("hex");

    const identity = {
        ed25519PublicKey: ed25519.publicKey,
        x25519PublicKey: x25519.publicKey,
        encryptedPrivateKeys: encryptedPrivateKeys.toString("base64"),
        fingerprint
    };

    fs.mkdirSync(path.dirname(identityPath), {
        recursive: true
    });

    fs.writeFileSync(
        identityPath,
        JSON.stringify(identity, null, 2),
        { mode: 0o600 }
    );

    return {
        ed25519PublicKey: identity.ed25519PublicKey,
        x25519PublicKey: identity.x25519PublicKey,
        fingerprint: identity.fingerprint
    };
}

// ======================================================
// RECUPERATION DES CLES PRIVEES
// ======================================================

async function getDevicePrivateKeys() {
    const identityPath = getIdentityPath();

    if (!fs.existsSync(identityPath)) {
        throw new Error(
            "Identité cryptographique introuvable."
        );
    }

    const saved = JSON.parse(
        fs.readFileSync(identityPath, "utf8")
    );

    if (!saved.encryptedPrivateKeys) {
        throw new Error(
            "Clés privées chiffrées introuvables."
        );
    }

    const encryptedPrivateKeys = Buffer.from(
        saved.encryptedPrivateKeys,
        "base64"
    );

    if (encryptedPrivateKeys.length === 0) {
        throw new Error(
            "Données cryptographiques vides."
        );
    }

    // Déchiffrement via Electron SafeStorage.
    const result = await safeStorage.decryptStringAsync(
        encryptedPrivateKeys
    );

    let decryptedText;

    // Cas 1 : Electron renvoie directement une chaîne.
    if (typeof result === "string") {
        decryptedText = result;
    }

    // Cas 2 : Electron renvoie un Buffer.
    else if (Buffer.isBuffer(result)) {
        decryptedText = result.toString("utf8");
    }

    // Cas 3 : Electron renvoie un objet.
    else if (result && typeof result === "object") {

        // Les clés sont déjà présentes dans l'objet.
        if (
            typeof result.ed25519PrivateKey === "string" &&
            typeof result.x25519PrivateKey === "string"
        ) {
            return result;
        }

        // Certains wrappers utilisent result.
        else if (typeof result.result === "string") {
            decryptedText = result.result;
        }

        // Certains wrappers utilisent data.
        else if (typeof result.data === "string") {
            decryptedText = result.data;
        }

        // Certains wrappers utilisent value.
        else if (typeof result.value === "string") {
            decryptedText = result.value;
        }

        // Certains wrappers renvoient un Buffer dans result.
        else if (Buffer.isBuffer(result.result)) {
            decryptedText = result.result.toString("utf8");
        }

        else {
            console.error(
                "Format SafeStorage inconnu. Propriétés reçues :",
                Object.keys(result)
            );

            throw new Error(
                "Format de données déchiffrées non reconnu."
            );
        }
    }

    else {
        throw new Error(
            "Résultat SafeStorage invalide."
        );
    }

    let privateKeys;

    try {
        privateKeys = JSON.parse(decryptedText);
    } catch (error) {
        console.error(
            "Impossible de parser les clés privées :",
            error.message
        );

        throw new Error(
            "Les données déchiffrées ne contiennent pas un JSON valide."
        );
    }

    if (
        !privateKeys ||
        typeof privateKeys.ed25519PrivateKey !== "string" ||
        typeof privateKeys.x25519PrivateKey !== "string"
    ) {
        throw new Error(
            "Les clés privées sont absentes ou invalides."
        );
    }

    // Vérification des types de clés.
    const ed25519 = crypto.createPrivateKey(
        privateKeys.ed25519PrivateKey
    );

    const x25519 = crypto.createPrivateKey(
        privateKeys.x25519PrivateKey
    );

    if (
        ed25519.asymmetricKeyType !== "ed25519" ||
        x25519.asymmetricKeyType !== "x25519"
    ) {
        throw new Error(
            "Les types de clés cryptographiques sont incorrects."
        );
    }

    return privateKeys;
}

// ======================================================
// SIGNATURES ED25519
// ======================================================

async function signSessionData(data) {
    if (
        typeof data !== "string" ||
        data.length === 0 ||
        data.length > 8192
    ) {
        throw new Error("Données de signature invalides.");
    }

    const privateKeys = await getDevicePrivateKeys();

    const privateKey = crypto.createPrivateKey(
        privateKeys.ed25519PrivateKey
    );

    return crypto.sign(
        null,
        Buffer.from(data, "utf8"),
        privateKey
    ).toString("base64");
}

function verifySessionSignature(
    data,
    signature,
    remotePublicKey
) {
    try {
        if (
            typeof data !== "string" ||
            typeof signature !== "string" ||
            typeof remotePublicKey !== "string"
        ) {
            return false;
        }

        const publicKey = crypto.createPublicKey(
            remotePublicKey
        );

        if (publicKey.asymmetricKeyType !== "ed25519") {
            return false;
        }

        const signatureBuffer = validateBase64(
            signature,
            "Signature",
            64
        );

        if (signatureBuffer.length !== 64) {
            return false;
        }

        return crypto.verify(
            null,
            Buffer.from(data, "utf8"),
            publicKey,
            signatureBuffer
        );

    } catch (error) {
        console.error("Erreur signature :", error);
        return false;
    }
}

// ======================================================
// CODE SAS
// ======================================================

function generateVerificationCode(transcript) {
    if (
        typeof transcript !== "string" ||
        transcript.length === 0 ||
        transcript.length > 8192
    ) {
        throw new Error("Transcript invalide.");
    }

    const hash = crypto
        .createHash("sha256")
        .update(transcript, "utf8")
        .digest();

    const number = hash.readUInt32BE(0) % 1000000;

    return number.toString().padStart(6, "0");
}

// ======================================================
// DERIVATION X25519 + HKDF
// ======================================================

async function deriveSessionKey(remotePublicKey, salt) {
    const privateKeys = await getDevicePrivateKeys();

    const privateKey = crypto.createPrivateKey(
        privateKeys.x25519PrivateKey
    );

    const publicKey = crypto.createPublicKey(
        remotePublicKey
    );

    if (publicKey.asymmetricKeyType !== "x25519") {
        throw new Error(
            "Clé publique distante X25519 invalide."
        );
    }

    if (!Buffer.isBuffer(salt) || salt.length !== 32) {
        throw new Error("Salt invalide.");
    }

    const sharedSecret = crypto.diffieHellman({
        privateKey,
        publicKey
    });

    try {
        return Buffer.from(
            crypto.hkdfSync(
                "sha256",
                sharedSecret,
                salt,
                Buffer.from("CrossDrop-E2EE-v1"),
                32
            )
        );

    } finally {
        sharedSecret.fill(0);
    }
}

// ======================================================
// AES-256-GCM
// ======================================================

function encryptSessionData(data, encryptionKey) {
    if (!Buffer.isBuffer(data)) {
        throw new Error("Données à chiffrer invalides.");
    }

    const iv = crypto.randomBytes(12);

    const cipher = crypto.createCipheriv(
        "aes-256-gcm",
        encryptionKey,
        iv
    );

    const encrypted = Buffer.concat([
        cipher.update(data),
        cipher.final()
    ]);

    return {
        iv: iv.toString("base64"),
        encrypted: encrypted.toString("base64"),
        authTag: cipher.getAuthTag().toString("base64")
    };
}

function decryptSessionData(encryptedData, encryptionKey) {
    if (
        !encryptedData ||
        typeof encryptedData.iv !== "string" ||
        typeof encryptedData.encrypted !== "string" ||
        typeof encryptedData.authTag !== "string"
    ) {
        throw new Error("Données chiffrées invalides.");
    }

    const iv = validateBase64(
        encryptedData.iv,
        "IV",
        12
    );

    const authTag = validateBase64(
        encryptedData.authTag,
        "Authentication tag",
        16
    );

    const encrypted = validateBase64(
        encryptedData.encrypted,
        "Données chiffrées",
        MAX_CONTENT_SIZE
    );

    if (
        iv.length !== 12 ||
        authTag.length !== 16
    ) {
        throw new Error(
            "Paramètres AES-GCM invalides."
        );
    }

    const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        encryptionKey,
        iv
    );

    decipher.setAuthTag(authTag);

    return Buffer.concat([
        decipher.update(encrypted),
        decipher.final()
    ]);
}

// ======================================================
// NETTOYAGE SESSION
// ======================================================

function clearSession(sessionId) {
    const key = sessionKeys.get(sessionId);

    if (key) {
        key.fill(0);
        sessionKeys.delete(sessionId);
    }

    sessionApprovals.delete(sessionId);
}

function clearAllSessions() {
    for (const sessionId of [...sessionKeys.keys()]) {
        clearSession(sessionId);
    }

    sessionKeys.clear();
    sessionApprovals.clear();
}

// ======================================================
// IPC : IDENTITE
// ======================================================

registerHandler(
    "get-device-public-identity",
    async () => getOrCreateDeviceIdentity()
);

registerHandler(
    "get-device-identity",
    async () => getOrCreateDeviceIdentity()
);

registerHandler(
    "test-private-keys",
    async () => {
        const keys = await getDevicePrivateKeys();

        return {
            success: true,
            hasEd25519: !!keys.ed25519PrivateKey,
            hasX25519: !!keys.x25519PrivateKey
        };
    }
);

// ======================================================
// IPC : SIGNATURES
// ======================================================

registerHandler(
    "sign-session-transcript",
    async transcript => ({
        success: true,
        signature: await signSessionData(transcript)
    })
);

registerHandler(
    "verify-session-transcript",
    async data => {
        const {
            transcript,
            signature,
            remotePublicKey
        } = data || {};

        if (
            typeof transcript !== "string" ||
            transcript.length === 0 ||
            transcript.length > 8192 ||
            typeof signature !== "string" ||
            typeof remotePublicKey !== "string"
        ) {
            throw new Error(
                "Données de vérification invalides."
            );
        }

        return {
            success: true,
            valid: verifySessionSignature(
                transcript,
                signature,
                remotePublicKey
            )
        };
    }
);

// ======================================================
// IPC : SAS
// ======================================================

registerHandler(
    "generate-verification-code",
    async transcript => ({
        success: true,
        code: generateVerificationCode(transcript)
    })
);

// ======================================================
// IPC : APPROBATION LOCALE
// ======================================================

registerHandler(
    "approve-encryption-session",
    async sessionId => {
        validateSessionId(sessionId);

        if (
            !sessionApprovals.has(sessionId) &&
            sessionApprovals.size >= MAX_SESSION_KEYS
        ) {
            throw new Error(
                "Trop de sessions actives."
            );
        }

        // Cette approbation reflète une action du renderer.
        // Elle ne prouve PAS à elle seule l'approbation distante.
        sessionApprovals.set(sessionId, true);

        return { success: true };
    }
);

// ======================================================
// IPC : INITIALISATION AES
// ======================================================

registerHandler(
    "init-encryption-session",
    async data => {
        const {
            sessionId,
            remotePublicKey,
            salt
        } = data || {};

        validateSessionId(sessionId);

        if (sessionApprovals.get(sessionId) !== true) {
            throw new Error(
                "Session non approuvée localement."
            );
        }

        if (
            typeof remotePublicKey !== "string" ||
            typeof salt !== "string"
        ) {
            throw new Error(
                "Paramètres cryptographiques invalides."
            );
        }

        const saltBuffer = validateBase64(
            salt,
            "Salt",
            32
        );

        if (saltBuffer.length !== 32) {
            throw new Error("Salt invalide.");
        }

        if (
            !sessionKeys.has(sessionId) &&
            sessionKeys.size >= MAX_SESSION_KEYS
        ) {
            throw new Error(
                "Nombre maximal de sessions atteint."
            );
        }

        const encryptionKey = await deriveSessionKey(
            remotePublicKey,
            saltBuffer
        );

        const previousKey = sessionKeys.get(sessionId);

        if (previousKey) {
            previousKey.fill(0);
        }

        sessionKeys.set(sessionId, encryptionKey);

        return { success: true };
    }
);

// ======================================================
// IPC : CHIFFREMENT
// ======================================================

registerHandler(
    "encrypt-session-data",
    async data => {
        const {
            sessionId,
            content
        } = data || {};

        validateSessionId(sessionId);

        const encryptionKey = sessionKeys.get(sessionId);

        if (!encryptionKey) {
            throw new Error(
                "Clé de session introuvable."
            );
        }

        const buffer = validateBase64(
            content,
            "Contenu",
            MAX_CONTENT_SIZE
        );

        const encryptedData = encryptSessionData(
            buffer,
            encryptionKey
        );

        return {
            success: true,
            encryptedData
        };
    }
);

// ======================================================
// IPC : DECHIFFREMENT
// ======================================================

registerHandler(
    "decrypt-session-data",
    async data => {
        const {
            sessionId,
            encryptedData
        } = data || {};

        validateSessionId(sessionId);

        const encryptionKey = sessionKeys.get(sessionId);

        if (!encryptionKey) {
            throw new Error(
                "Clé de session introuvable."
            );
        }

        const decryptedData = decryptSessionData(
            encryptedData,
            encryptionKey
        );

        return {
            success: true,
            content: decryptedData.toString("base64")
        };
    }
);

// ======================================================
// RESEAU LOCAL : DECOUVERTE UDP
// ======================================================

function startDiscovery() {
    if (discovery) {
        return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
        const socket = dgram.createSocket({
            type: "udp4",
            reuseAddr: true
        });

        let settled = false;

        discovery = socket;

        socket.on("error", error => {
            console.error(
                "Erreur découverte UDP :",
                error
            );

            if (!settled) {
                settled = true;
                discovery = null;

                try {
                    socket.close();
                } catch {}

                reject(error);
            }
        });

        socket.bind(DISCOVERY_PORT, "0.0.0.0", () => {
            if (settled) return;

            settled = true;

            socket.setBroadcast(true);

            console.log(
                "RECHERCHE DES SERVEURS CROSSDROP..."
            );

            resolve();
        });
    });
}

function announceServer() {
    if (!discovery || !isHost) {
        return;
    }

    discovery.send(
        Buffer.from("CROSSDROP_SERVER"),
        DISCOVERY_PORT,
        "255.255.255.255",
        error => {
            if (error) {
                console.error(
                    "Erreur annonce serveur :",
                    error
                );
            }
        }
    );
}

function findServer(timeoutMs) {
    return new Promise(resolve => {
        if (!discovery) {
            resolve(null);
            return;
        }

        let finished = false;

        const finish = result => {
            if (finished) return;

            finished = true;

            clearTimeout(timeout);

            discovery?.removeListener(
                "message",
                onMessage
            );

            resolve(result);
        };

        const onMessage = (message, info) => {
            if (
                message.toString() !== "CROSSDROP_SERVER"
            ) {
                return;
            }

            finish(
                `http://${info.address}:${SERVER_PORT}`
            );
        };

        const timeout = setTimeout(
            () => finish(null),
            timeoutMs
        );

        discovery.on("message", onMessage);
    });
}

// ======================================================
// INITIALISATION RESEAU
// ======================================================

async function initializeNetworkInternal() {
    await startDiscovery();

    const existingServer = await findServer(
        DISCOVERY_TIMEOUT
    );

    if (existingServer) {
        isHost = false;
        serverUrl = existingServer;

        console.log(
            "CROSSDROP : MODE CLIENT",
            serverUrl
        );

        return serverUrl;
    }

    await startServer();

    isHost = true;

    serverUrl = `http://127.0.0.1:${SERVER_PORT}`;

    console.log("CROSSDROP : MODE SERVEUR");

    announceServer();

    announceInterval = setInterval(
        announceServer,
        2000
    );

    return serverUrl;
}

function initializeNetwork() {
    if (serverUrl) {
        return Promise.resolve(serverUrl);
    }

    if (networkInitialization) {
        return networkInitialization;
    }

    networkInitialization = initializeNetworkInternal()
        .catch(error => {
            console.error(
                "Erreur initialisation réseau :",
                error
            );

            serverUrl = null;

            throw error;
        })
        .finally(() => {
            networkInitialization = null;
        });

    return networkInitialization;
}

registerHandler(
    "get-server-url",
    async () => initializeNetwork()
);

// ======================================================
// FENETRE ELECTRON
// ======================================================

function createWindow() {
    rendererPath = resolveRendererPath();

    console.log(
        "Chargement de l'interface :",
        rendererPath
    );

    mainWindow = new BrowserWindow({
        width: 1100,
        height: 750,
        minWidth: 700,
        minHeight: 550,
        title: "CrossDrop",
        autoHideMenuBar: true,

        webPreferences: {
            // Configuration provisoire pour ton app.js actuel.
            // À remplacer lors de la migration vers preload.js.
            nodeIntegration: true,
            contextIsolation: false,
            sandbox: false
        }
    });

    mainWindow.webContents.on(
        "did-fail-load",
        (event, code, description, validatedURL) => {
            console.error(
                "Erreur de chargement :",
                code,
                description,
                validatedURL
            );
        }
    );

    mainWindow.loadFile(rendererPath).catch(error => {
        console.error(
            "Impossible de charger l'interface :",
            error
        );
    });

    mainWindow.on("closed", () => {
        mainWindow = null;

        clearAllSessions();
    });
}

// ======================================================
// MISES A JOUR
// ======================================================

autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = true;

function setupAutoUpdates() {
    if (!app.isPackaged) {
        return;
    }

    autoUpdater.on(
        "checking-for-update",
        () => {
            console.log(
                "Recherche de mises à jour..."
            );
        }
    );

    autoUpdater.on(
        "update-available",
        async info => {
            try {
                const result = await dialog.showMessageBox({
                    type: "info",
                    title: "Mise à jour disponible",
                    message: `Une nouvelle version de CrossDrop (${info.version}) est disponible.`,
                    detail: "Souhaites-tu la télécharger maintenant ?",
                    buttons: [
                        "Télécharger",
                        "Plus tard"
                    ],
                    defaultId: 0,
                    cancelId: 1
                });

                if (result.response === 0) {
                    await autoUpdater.downloadUpdate();
                }

            } catch (error) {
                console.error(
                    "Erreur mise à jour :",
                    error
                );
            }
        }
    );

    autoUpdater.on(
        "update-not-available",
        () => {
            console.log(
                "CrossDrop est déjà à jour."
            );
        }
    );

    autoUpdater.on(
        "update-downloaded",
        async info => {
            try {
                const result = await dialog.showMessageBox({
                    type: "info",
                    title: "Mise à jour prête",
                    message: `CrossDrop ${info.version} est prêt à être installé.`,
                    detail: "L'application va redémarrer pour installer la mise à jour.",
                    buttons: [
                        "Installer maintenant",
                        "Plus tard"
                    ],
                    defaultId: 0,
                    cancelId: 1
                });

                if (result.response === 0) {
                    autoUpdater.quitAndInstall();
                }

            } catch (error) {
                console.error(
                    "Erreur installation mise à jour :",
                    error
                );
            }
        }
    );

    autoUpdater.on("error", error => {
        console.error(
            "Erreur de mise à jour :",
            error
        );
    });

    autoUpdater.checkForUpdates().catch(error => {
        console.error(
            "Erreur vérification mises à jour :",
            error
        );
    });
}

// ======================================================
// FERMETURE PROPRE
// ======================================================

function closeDiscovery() {
    clearInterval(announceInterval);
    announceInterval = null;

    if (discovery) {
        const socket = discovery;
        discovery = null;

        try {
            socket.close();
        } catch (error) {
            console.error(
                "Erreur fermeture UDP :",
                error
            );
        }
    }
}

app.whenReady().then(async () => {
    try {
        await getOrCreateDeviceIdentity();

        console.log(
            "IDENTITE CRYPTOGRAPHIQUE PRETE."
        );

    } catch (error) {
        console.error(
            "Erreur identité cryptographique :",
            error
        );
    }

    try {
        createWindow();
    } catch (error) {
        console.error(
            "Erreur création fenêtre :",
            error
        );

        app.quit();
        return;
    }

    setupAutoUpdates();
});

app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
        app.quit();
    }
});

app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
        try {
            createWindow();
        } catch (error) {
            console.error(
                "Erreur recréation fenêtre :",
                error
            );
        }
    }
});

app.on("before-quit", event => {
    if (shuttingDown) {
        return;
    }

    event.preventDefault();

    shuttingDown = true;

    closeDiscovery();
    clearAllSessions();

    Promise.resolve()
        .then(() => stopServer())
        .catch(error => {
            console.error(
                "Erreur arrêt serveur :",
                error
            );
        })
        .finally(() => {
            app.quit();
        });
});