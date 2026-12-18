"use strict";

const io = require("socket.io-client");
const Peer = require("simple-peer");
const { ipcRenderer } = require("electron");
const crypto = require("crypto");
const JSZip = require("jszip");

// ======================================================
// CONFIGURATION
// ======================================================

const SERVER_URL = "https://crossdrop-server.onrender.com";
const CHUNK_SIZE = 16 * 1024;
const MAX_BUFFER_SIZE = 1024 * 1024;
const MAX_FILE_SIZE = 4 * 1024 * 1024 * 1024;

let socket = null;
let peer = null;
let currentRoom = null;
let serverOnline = false;
let localRole = null;

let remoteIdentity = null;
let localIdentity = null;

let localCryptoApproved = false;
let remoteCryptoApproved = false;
let cryptoInitializationStarted = false;

let incomingFile = null;
let selectedFiles = [];
let selectedFolder = false;
let transferInProgress = false;

let handshakeState = createEmptyHandshake();

// ======================================================
// ETAT CRYPTOGRAPHIQUE
// ======================================================

function createEmptyHandshake() {
    return {
        sessionId: null,
        salt: null,
        nonce: null,
        transcript: null,
        remoteSignatureVerified: false,
        localSignatureSent: false,
        verificationCode: null,
        confirmed: false
    };
}

function resetHandshake() {
    handshakeState = createEmptyHandshake();

    localCryptoApproved = false;
    remoteCryptoApproved = false;
    cryptoInitializationStarted = false;

    if (confirmCryptoBtn) {
        confirmCryptoBtn.disabled = false;
    }

    if (rejectCryptoBtn) {
        rejectCryptoBtn.disabled = false;
    }

    if (cryptoApproval) {
        cryptoApproval.hidden = true;
    }

    if (verificationCodeDisplay) {
        verificationCodeDisplay.textContent = "------";
    }

    if (cryptoApprovalStatus) {
        cryptoApprovalStatus.textContent = "";
    }
}

// ======================================================
// ELEMENTS HTML
// ======================================================

const sendBtn = document.getElementById("sendBtn");
const joinBtn = document.getElementById("joinBtn");
const roomCode = document.getElementById("roomCode");
const roomDisplay = document.getElementById("roomDisplay");
const status = document.getElementById("status");
const themeToggle = document.getElementById("themeToggle");

const fileInput = document.getElementById("fileInput");
const folderInput = document.getElementById("folderInput");
const fileArea = document.getElementById("fileArea");
const sendFileBtn = document.getElementById("sendFileBtn");

const transferProgress = document.getElementById("transferProgress");
const progressLabel = document.getElementById("progressLabel");
const progressPercent = document.getElementById("progressPercent");
const progressBar = document.getElementById("progressBar");
const progressDetails = document.getElementById("progressDetails");

const cryptoApproval = document.getElementById("crypto-approval");
const confirmCryptoBtn = document.getElementById("confirm-crypto-btn");
const rejectCryptoBtn = document.getElementById("reject-crypto-btn");
const cryptoApprovalStatus = document.getElementById("crypto-approval-status");

const verificationCodeDisplay = document.getElementById(
    "verification-code-display"
);

const requiredElements = [
    sendBtn,
    joinBtn,
    roomCode,
    roomDisplay,
    status,
    themeToggle,
    fileInput,
    folderInput,
    fileArea,
    sendFileBtn,
    transferProgress,
    progressLabel,
    progressPercent,
    progressBar,
    progressDetails,
    cryptoApproval,
    confirmCryptoBtn,
    rejectCryptoBtn,
    cryptoApprovalStatus,
    verificationCodeDisplay
];

if (requiredElements.some(element => !element)) {
    console.error("CrossDrop : certains éléments HTML sont introuvables.");
    throw new Error("Structure HTML incomplète.");
}

// ======================================================
// UTILITAIRES
// ======================================================

function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) {
        return "0 Ko";
    }

    if (bytes < 1024 * 1024) {
        return (bytes / 1024).toFixed(1) + " Ko";
    }

    return (bytes / (1024 * 1024)).toFixed(2) + " Mo";
}

function updateProgress(label, transferred, total) {
    const percent = total > 0
        ? Math.min(100, Math.floor((transferred / total) * 100))
        : 100;

    transferProgress.hidden = false;
    progressLabel.textContent = label;
    progressPercent.textContent = percent + " %";
    progressBar.style.width = percent + "%";

    progressDetails.textContent =
        formatBytes(transferred) + " / " + formatBytes(total);
}

function bytesToBase64(bytes) {
    let binary = "";
    const blockSize = 0x8000;

    for (let i = 0; i < bytes.length; i += blockSize) {
        binary += String.fromCharCode(
            ...bytes.subarray(i, i + blockSize)
        );
    }

    return btoa(binary);
}

function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);

    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }

    return bytes;
}

function sanitizeFilename(name) {
    return String(name || "fichier")
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
        .replace(/^\.+$/, "fichier")
        .slice(0, 240);
}

function fingerprintForIdentity(identity) {
    return crypto
        .createHash("sha256")
        .update(
            identity.ed25519PublicKey +
            identity.x25519PublicKey
        )
        .digest("hex");
}

function sendPlainMessage(message, targetPeer = peer) {
    if (!targetPeer || !targetPeer.connected) {
        throw new Error("Connexion WebRTC indisponible.");
    }

    targetPeer.send(JSON.stringify(message));
}

function resetIncomingFile() {
    incomingFile = null;
}

// ======================================================
// IDENTITE DE L'APPAREIL
// ======================================================

async function loadLocalIdentity() {
    const identity = await ipcRenderer.invoke(
        "get-device-public-identity"
    );

    if (
        !identity ||
        typeof identity.ed25519PublicKey !== "string" ||
        typeof identity.x25519PublicKey !== "string" ||
        typeof identity.fingerprint !== "string"
    ) {
        throw new Error("Identité locale invalide.");
    }

    const calculatedFingerprint = fingerprintForIdentity(identity);

    if (
        calculatedFingerprint.toLowerCase() !==
        identity.fingerprint.toLowerCase()
    ) {
        throw new Error("Empreinte de l'identité locale incohérente.");
    }

    localIdentity = identity;

    return identity;
}

function validateRemoteIdentity(identity) {
    if (
        !identity ||
        typeof identity.ed25519PublicKey !== "string" ||
        typeof identity.x25519PublicKey !== "string" ||
        typeof identity.fingerprint !== "string"
    ) {
        throw new Error("Identité distante invalide.");
    }

    const calculatedFingerprint = fingerprintForIdentity(identity);

    if (
        calculatedFingerprint.toLowerCase() !==
        identity.fingerprint.toLowerCase()
    ) {
        throw new Error("Empreinte distante invalide.");
    }

    return true;
}

// ======================================================
// TEST DES CLES
// ======================================================

async function testDeviceIdentity() {
    try {
        const identity = await loadLocalIdentity();

        console.log("IDENTITE CROSSDROP :");
        console.log("Ed25519 :", identity.ed25519PublicKey);
        console.log("X25519 :", identity.x25519PublicKey);
        console.log("Empreinte :", identity.fingerprint);

    } catch (error) {
        console.error("ERREUR IDENTITE :", error);
    }
}

async function testPrivateKeys() {
    try {
        const result = await ipcRenderer.invoke("test-private-keys");
        console.log("TEST DES CLES PRIVEES :", result);

    } catch (error) {
        console.error("TEST DES CLES IMPOSSIBLE :", error);
    }
}

// ======================================================
// CODE DE VERIFICATION
// ======================================================

async function displayVerificationCode() {

    if (!handshakeState.transcript) {
        throw new Error("Transcript introuvable.");
    }

    const result = await ipcRenderer.invoke(
        "generate-verification-code",
        handshakeState.transcript
    );

    if (
        !result ||
        !result.success ||
        !/^\d{6}$/.test(String(result.code))
    ) {
        throw new Error(
            "Impossible de générer le code de vérification."
        );
    }

    handshakeState.verificationCode = String(result.code);

    // Affichage directement dans la fenêtre de vérification.
    verificationCodeDisplay.textContent =
        handshakeState.verificationCode;

    console.log("CODE DE VERIFICATION GENERE.");

}

// ======================================================
// APPROBATION CRYPTOGRAPHIQUE
// ======================================================

function showCryptoApproval() {

    if (
        !handshakeState.transcript ||
        !handshakeState.remoteSignatureVerified ||
        !handshakeState.localSignatureSent ||
        !handshakeState.verificationCode
    ) {
        return;
    }

    // Le code est déjà affiché dans son emplacement dédié.
    cryptoApproval.hidden = false;

    cryptoApprovalStatus.textContent =
        "Compare les codes sur les deux appareils avant de confirmer.";

    confirmCryptoBtn.disabled = false;
    rejectCryptoBtn.disabled = false;
}

async function confirmCryptoConnection() {

    if (
        !handshakeState.verificationCode ||
        !handshakeState.transcript ||
        !handshakeState.remoteSignatureVerified ||
        !handshakeState.localSignatureSent
    ) {
        alert("La vérification cryptographique n'est pas terminée.");
        return;
    }

    if (localCryptoApproved) {
        return;
    }

    try {

        localCryptoApproved = true;

        confirmCryptoBtn.disabled = true;

        sendPlainMessage({
            type: "crypto-approval",
            sessionId: handshakeState.sessionId,
            transcript: handshakeState.transcript
        });

        cryptoApprovalStatus.textContent =
            "✓ Ta confirmation est enregistrée. En attente de l'autre appareil.";

        await updateCryptoApprovalStatus();

    } catch (error) {

        localCryptoApproved = false;

        confirmCryptoBtn.disabled = false;

        cryptoApprovalStatus.textContent =
            "Impossible d'envoyer la confirmation.";

        console.error(
            "ERREUR CONFIRMATION :",
            error
        );
    }
}

function rejectCryptoConnection() {

    try {
        if (peer && peer.connected) {
            sendPlainMessage({
                type: "crypto-rejection",
                sessionId: handshakeState.sessionId,
                transcript: handshakeState.transcript
            });
        }
    } catch (error) {
        console.error("Erreur d'envoi du refus :", error);
    }

    handshakeState.confirmed = false;
    localCryptoApproved = false;
    remoteCryptoApproved = false;
    cryptoInitializationStarted = false;

    cryptoApproval.hidden = true;

    verificationCodeDisplay.textContent = "------";

    cryptoApprovalStatus.textContent =
        "Connexion refusée. Aucun transfert ne sera autorisé.";

    roomDisplay.textContent = "Connexion cryptographique refusée.";
}

async function updateCryptoApprovalStatus() {

    if (!localCryptoApproved || !remoteCryptoApproved) {

        cryptoApprovalStatus.textContent = localCryptoApproved
            ? "Ta confirmation est enregistrée. En attente de l'autre appareil."
            : "En attente de confirmation.";

        return;
    }

    if (cryptoInitializationStarted || handshakeState.confirmed) {
        return;
    }

    cryptoInitializationStarted = true;

    try {

        if (!remoteIdentity || !handshakeState.sessionId) {
            throw new Error("Informations de session manquantes.");
        }

        // L'approbation locale est enregistrée dans le processus principal.
        const approvalResult = await ipcRenderer.invoke(
            "approve-encryption-session",
            handshakeState.sessionId
        );

        if (!approvalResult || !approvalResult.success) {
            throw new Error("Approbation locale impossible.");
        }

        // Le secret partagé est dérivé et conservé dans le processus principal.
        const encryptionResult = await ipcRenderer.invoke(
            "init-encryption-session",
            {
                sessionId: handshakeState.sessionId,
                remotePublicKey: remoteIdentity.x25519PublicKey,
                salt: handshakeState.salt
            }
        );

        if (!encryptionResult || !encryptionResult.success) {
            throw new Error("Initialisation du chiffrement impossible.");
        }

        handshakeState.confirmed = true;

        cryptoApprovalStatus.textContent =
            "Les deux appareils ont confirmé. Session de chiffrement initialisée.";

        roomDisplay.textContent =
            "🔒 Session sécurisée initialisée. Transfert autorisé.";

        console.log("SESSION AES-256-GCM INITIALISEE.");

    } catch (error) {

        handshakeState.confirmed = false;
        cryptoInitializationStarted = false;

        cryptoApprovalStatus.textContent =
            "Erreur pendant l'initialisation du chiffrement.";

        console.error("ERREUR INITIALISATION CRYPTO :", error);
    }
}

confirmCryptoBtn.addEventListener("click", confirmCryptoConnection);
rejectCryptoBtn.addEventListener("click", rejectCryptoConnection);

// ======================================================
// CHIFFREMENT DES MESSAGES
// ======================================================

async function sendSecureMessage(payload, targetPeer = peer) {

    if (!handshakeState.confirmed) {
        throw new Error("La session cryptographique n'est pas confirmée.");
    }

    if (!targetPeer || !targetPeer.connected) {
        throw new Error("Connexion WebRTC indisponible.");
    }

    const plaintext = JSON.stringify(payload);

    const content = bytesToBase64(
        new TextEncoder().encode(plaintext)
    );

    const result = await ipcRenderer.invoke(
        "encrypt-session-data",
        {
            sessionId: handshakeState.sessionId,
            content
        }
    );

    if (!result || !result.success || !result.encryptedData) {
        throw new Error("Échec du chiffrement du message.");
    }

    await waitForBuffer(targetPeer);

    targetPeer.send(JSON.stringify({
        type: "secure",
        sessionId: handshakeState.sessionId,
        encryptedData: result.encryptedData
    }));
}

async function decryptSecureMessage(message) {

    if (!handshakeState.confirmed) {
        throw new Error("Message chiffré reçu avant confirmation.");
    }

    if (message.sessionId !== handshakeState.sessionId) {
        throw new Error("Identifiant de session incorrect.");
    }

    const result = await ipcRenderer.invoke(
        "decrypt-session-data",
        {
            sessionId: handshakeState.sessionId,
            encryptedData: message.encryptedData
        }
    );

    if (!result || !result.success) {
        throw new Error("Échec du déchiffrement.");
    }

    if (typeof result.content !== "string") {
        throw new Error("Réponse de déchiffrement invalide.");
    }

    const decoded = new TextDecoder().decode(
        base64ToBytes(result.content)
    );

    return JSON.parse(decoded);
}

// ======================================================
// THEME
// ======================================================

function applyTheme(isDark) {

    document.body.classList.toggle("dark-mode", isDark);

    themeToggle.textContent = isDark
        ? "☀️ Mode clair"
        : "🌙 Mode sombre";

    themeToggle.setAttribute("aria-pressed", String(isDark));
}

const savedTheme = localStorage.getItem("crossdrop-theme");

applyTheme(savedTheme === "dark");

themeToggle.addEventListener("click", () => {

    const isDark = !document.body.classList.contains("dark-mode");

    applyTheme(isDark);

    localStorage.setItem(
        "crossdrop-theme",
        isDark ? "dark" : "light"
    );
});

// ======================================================
// SELECTION DES FICHIERS
// ======================================================

const pickerOverlay = document.createElement("button");

pickerOverlay.type = "button";
pickerOverlay.className = "file-picker-overlay";

pickerOverlay.setAttribute(
    "aria-label",
    "Choisir des fichiers ou un dossier"
);

fileArea.appendChild(pickerOverlay);

const fileInfo = document.createElement("p");

fileInfo.className = "file-selection-info";
fileInfo.textContent = "Aucun fichier sélectionné";

fileArea.appendChild(fileInfo);

let selectionModal = null;
let selectionEscapeHandler = null;

function closeSelectionModal() {

    if (selectionModal) {
        selectionModal.remove();
        selectionModal = null;
    }

    if (selectionEscapeHandler) {

        document.removeEventListener(
            "keydown",
            selectionEscapeHandler
        );

        selectionEscapeHandler = null;
    }
}

function openSelectionModal() {

    closeSelectionModal();

    const modal = document.createElement("div");

    modal.className = "selection-modal";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");

    const card = document.createElement("div");

    card.className = "selection-modal-card";

    const title = document.createElement("h2");

    title.textContent = "Que souhaites-tu sélectionner ?";

    const description = document.createElement("p");

    description.textContent =
        "Choisis ce que tu veux envoyer avec CrossDrop.";

    const options = document.createElement("div");

    options.className = "selection-modal-options";

    function createOption(icon, name, detail, action) {

        const button = document.createElement("button");

        button.type = "button";
        button.className = "selection-option";

        const iconElement = document.createElement("span");

        iconElement.className = "selection-option-icon";
        iconElement.textContent = icon;

        const textContainer = document.createElement("span");

        const optionTitle = document.createElement("span");

        optionTitle.className = "selection-option-title";
        optionTitle.textContent = name;

        const optionDescription = document.createElement("span");

        optionDescription.className = "selection-option-description";
        optionDescription.textContent = detail;

        textContainer.append(optionTitle, optionDescription);

        button.append(iconElement, textContainer);

        button.addEventListener("click", () => {

            closeSelectionModal();

            action();
        });

        return button;
    }

    options.append(
        createOption(
            "📄",
            "Des fichiers",
            "Sélectionner un ou plusieurs fichiers",
            () => fileInput.click()
        ),
        createOption(
            "📁",
            "Un dossier",
            "Envoyer un dossier complet",
            () => folderInput.click()
        )
    );

    const cancelButton = document.createElement("button");

    cancelButton.type = "button";
    cancelButton.className = "selection-modal-cancel";
    cancelButton.textContent = "Annuler";

    cancelButton.addEventListener("click", closeSelectionModal);

    card.append(title, description, options, cancelButton);

    modal.appendChild(card);

    modal.addEventListener("click", event => {

        if (event.target === modal) {
            closeSelectionModal();
        }
    });

    selectionEscapeHandler = event => {

        if (event.key === "Escape") {
            closeSelectionModal();
        }
    };

    document.addEventListener("keydown", selectionEscapeHandler);

    document.body.appendChild(modal);

    selectionModal = modal;
}

pickerOverlay.addEventListener("click", () => {

    if (!transferInProgress) {
        openSelectionModal();
    }
});

function displaySelectedFiles(files, isFolder) {

    selectedFiles = Array.from(files);
    selectedFolder = isFolder;

    if (selectedFiles.length === 0) {

        fileInfo.textContent = "Aucun fichier sélectionné";

        return;
    }

    const totalSize = selectedFiles.reduce(
        (total, file) => total + file.size,
        0
    );

    fileInfo.textContent =
        selectedFiles.length + " fichier(s) sélectionné(s) • " +
        formatBytes(totalSize) +
        (isFolder ? " • Dossier à compresser en ZIP" : "");
}

fileInput.addEventListener("change", () => {

    displaySelectedFiles(fileInput.files, false);

    folderInput.value = "";
});

folderInput.addEventListener("change", () => {

    displaySelectedFiles(folderInput.files, true);

    fileInput.value = "";
});

// ======================================================
// GLISSER-DEPOSER
// ======================================================

function readDroppedEntry(entry, rootFiles) {

    return new Promise((resolve, reject) => {

        if (entry.isFile) {

            entry.file(file => {

                file.crossdropRelativePath =
                    entry.fullPath.replace(/^\/+/, "");

                rootFiles.push(file);

                resolve();

            }, reject);

            return;
        }

        if (entry.isDirectory) {

            const reader = entry.createReader();

            function readAllEntries() {

                reader.readEntries(async entries => {

                    if (entries.length === 0) {

                        resolve();

                        return;
                    }

                    try {

                        for (const child of entries) {
                            await readDroppedEntry(child, rootFiles);
                        }

                        readAllEntries();

                    } catch (error) {

                        reject(error);
                    }

                }, reject);
            }

            readAllEntries();

            return;
        }

        resolve();
    });
}

fileArea.addEventListener("dragover", event => {

    event.preventDefault();

    if (!transferInProgress) {
        fileArea.classList.add("drag-over");
    }
});

fileArea.addEventListener("dragleave", event => {

    if (!fileArea.contains(event.relatedTarget)) {
        fileArea.classList.remove("drag-over");
    }
});

fileArea.addEventListener("drop", async event => {

    event.preventDefault();

    fileArea.classList.remove("drag-over");

    if (transferInProgress) return;

    const items = Array.from(event.dataTransfer.items || []);

    const entries = items
        .map(item => item.webkitGetAsEntry?.())
        .filter(Boolean);

    if (entries.length === 0) {

        displaySelectedFiles(event.dataTransfer.files, false);

        return;
    }

    try {

        const droppedFiles = [];

        const containsFolder = entries.some(
            entry => entry.isDirectory
        );

        for (const entry of entries) {
            await readDroppedEntry(entry, droppedFiles);
        }

        displaySelectedFiles(droppedFiles, containsFolder);

    } catch (error) {

        console.error("Erreur glisser-déposer :", error);

        alert("Impossible de lire le fichier ou le dossier déposé.");
    }
});

// ======================================================
// SOCKET.IO
// ======================================================

socket = io(SERVER_URL);

console.log("SERVEUR CROSSDROP :", SERVER_URL);

socket.on("connect", () => {

    serverOnline = true;

    status.textContent = "🟢 Serveur en ligne";

    console.log("CONNECTE AU SERVEUR");
});

socket.on("disconnect", () => {

    serverOnline = false;

    status.textContent = "🔴 Serveur hors ligne";

    if (peer) {

        peer.destroy();

        peer = null;
    }

    remoteIdentity = null;

    resetIncomingFile();

    resetHandshake();

    console.log("SERVEUR DECONNECTE");
});

socket.on("connect_error", error => {

    serverOnline = false;

    status.textContent = "🔴 Serveur inaccessible";

    console.error("ERREUR SERVEUR :", error);
});

// ======================================================
// CREATION PEER WEBRTC
// ======================================================

function createPeer(initiator) {

    if (peer) {

        peer.destroy();

        peer = null;
    }

    resetHandshake();

    resetIncomingFile();

    remoteIdentity = null;

    localRole = initiator ? "A" : "B";

    console.log("CREATION PEER :", localRole);

    const newPeer = new Peer({

        initiator,

        trickle: true,

        config: {

            iceServers: [
                { urls: "stun:stun.l.google.com:19302" },
                { urls: "stun:stun.cloudflare.com:3478" }
            ]
        }
    });

    peer = newPeer;

    setupPeer(newPeer);
}

// ======================================================
// HANDSHAKE : INITIATION PAR A
// ======================================================

async function startCryptoHandshake(currentPeer) {

    if (
        currentPeer !== peer ||
        !currentPeer.connected ||
        localRole !== "A" ||
        !remoteIdentity ||
        handshakeState.localSignatureSent
    ) {
        return;
    }

    try {

        const identity = await loadLocalIdentity();

        const sessionId = currentRoom;

        const saltBytes = crypto.randomBytes(32);

        const nonceBytes = crypto.randomBytes(32);

        const salt = saltBytes.toString("base64");

        const nonce = nonceBytes.toString("base64");

        const transcript = [
            "CrossDrop-E2EE-Handshake-v1",
            sessionId,
            salt,
            identity.ed25519PublicKey,
            identity.x25519PublicKey,
            remoteIdentity.ed25519PublicKey,
            remoteIdentity.x25519PublicKey,
            nonce
        ].join("|");

        const result = await ipcRenderer.invoke(
            "sign-session-transcript",
            transcript
        );

        if (!result || !result.success || !result.signature) {
            throw new Error("Signature locale impossible.");
        }

        handshakeState.sessionId = sessionId;

        handshakeState.salt = salt;

        handshakeState.nonce = nonce;

        handshakeState.transcript = transcript;

        handshakeState.localSignatureSent = true;

        sendPlainMessage({

            type: "crypto-handshake-init",

            sessionId,

            salt,

            nonce,

            transcript,

            signature: result.signature,

            identity

        }, currentPeer);

        console.log("TRANSCRIPT SIGNE ET ENVOYE.");

    } catch (error) {

        console.error("ERREUR HANDSHAKE :", error);

        roomDisplay.textContent = "Erreur pendant le handshake.";
    }
}

// ======================================================
// VERIFICATION SIGNATURE DISTANTE
// ======================================================

async function verifyRemoteSignature(transcript, signature) {

    if (!remoteIdentity) {
        throw new Error("Identité distante absente.");
    }

    const result = await ipcRenderer.invoke(
        "verify-session-transcript",
        {
            transcript,
            signature,
            remotePublicKey: remoteIdentity.ed25519PublicKey
        }
    );

    if (!result || result.valid !== true) {
        throw new Error("Signature distante invalide.");
    }

    return true;
}

// ======================================================
// TRAITEMENT DU HANDSHAKE
// ======================================================

async function handleHandshakeInit(message, currentPeer) {

    if (
        localRole !== "B" ||
        !remoteIdentity ||
        !message.identity ||
        message.sessionId !== currentRoom
    ) {
        throw new Error("Handshake inattendu.");
    }

    validateRemoteIdentity(message.identity);

    if (
        message.identity.ed25519PublicKey !==
            remoteIdentity.ed25519PublicKey ||
        message.identity.x25519PublicKey !==
            remoteIdentity.x25519PublicKey ||
        message.identity.fingerprint !==
            remoteIdentity.fingerprint
    ) {
        throw new Error("Identité incohérente dans le handshake.");
    }

    if (
        typeof message.salt !== "string" ||
        typeof message.nonce !== "string" ||
        typeof message.transcript !== "string" ||
        typeof message.signature !== "string"
    ) {
        throw new Error("Paramètres du handshake invalides.");
    }

    const saltBytes = base64ToBytes(message.salt);

    const nonceBytes = base64ToBytes(message.nonce);

    if (saltBytes.length !== 32 || nonceBytes.length !== 32) {
        throw new Error("Taille de salt ou nonce incorrecte.");
    }

    const identity = await loadLocalIdentity();

    const expectedTranscript = [
        "CrossDrop-E2EE-Handshake-v1",
        message.sessionId,
        message.salt,
        message.identity.ed25519PublicKey,
        message.identity.x25519PublicKey,
        identity.ed25519PublicKey,
        identity.x25519PublicKey,
        message.nonce
    ].join("|");

    if (expectedTranscript !== message.transcript) {
        throw new Error("Transcript différent : échange refusé.");
    }

    await verifyRemoteSignature(
        message.transcript,
        message.signature
    );

    handshakeState.sessionId = message.sessionId;

    handshakeState.salt = message.salt;

    handshakeState.nonce = message.nonce;

    handshakeState.transcript = message.transcript;

    handshakeState.remoteSignatureVerified = true;

    const response = await ipcRenderer.invoke(
        "sign-session-transcript",
        message.transcript
    );

    if (!response || !response.success || !response.signature) {
        throw new Error("Signature de B impossible.");
    }

    sendPlainMessage({

        type: "crypto-handshake-response",

        sessionId: message.sessionId,

        signature: response.signature

    }, currentPeer);

    handshakeState.localSignatureSent = true;

    await displayVerificationCode();

    showCryptoApproval();

    roomDisplay.textContent =
        "Signatures vérifiées. Compare maintenant les codes de sécurité.";
}

async function handleHandshakeResponse(message) {

    if (
        localRole !== "A" ||
        !remoteIdentity ||
        message.sessionId !== handshakeState.sessionId ||
        !handshakeState.transcript
    ) {
        throw new Error("Réponse cryptographique inattendue.");
    }

    await verifyRemoteSignature(
        handshakeState.transcript,
        message.signature
    );

    handshakeState.remoteSignatureVerified = true;

    await displayVerificationCode();

    showCryptoApproval();

    roomDisplay.textContent =
        "Signatures vérifiées. Compare maintenant les codes de sécurité.";
}

// ======================================================
// APPROBATIONS DISTANTES
// ======================================================

async function handleCryptoApproval(message) {

    if (
        message.sessionId !== handshakeState.sessionId ||
        message.transcript !== handshakeState.transcript ||
        !handshakeState.remoteSignatureVerified ||
        !handshakeState.localSignatureSent
    ) {
        throw new Error("Confirmation distante invalide.");
    }

    remoteCryptoApproved = true;

    console.log("CONFIRMATION DE L'AUTRE APPAREIL RECUE.");

    await updateCryptoApprovalStatus();
}

function handleCryptoRejection(message) {

    if (message.sessionId !== handshakeState.sessionId) {
        return;
    }

    handshakeState.confirmed = false;

    localCryptoApproved = false;

    remoteCryptoApproved = false;

    cryptoInitializationStarted = false;

    cryptoApproval.hidden = true;

    verificationCodeDisplay.textContent = "------";

    cryptoApprovalStatus.textContent =
        "L'autre appareil a refusé la connexion.";

    roomDisplay.textContent = "Connexion refusée.";
}

// ======================================================
// TRAITEMENT DES MESSAGES DE FICHIERS
// ======================================================

function handleFileStart(message) {

    if (
        typeof message.name !== "string" ||
        !Number.isSafeInteger(message.size) ||
        message.size < 0 ||
        message.size > MAX_FILE_SIZE
    ) {
        throw new Error("Métadonnées de fichier invalides.");
    }

    incomingFile = {

        name: sanitizeFilename(message.name),

        size: message.size,

        chunks: [],

        received: 0
    };

    updateProgress(
        "📥 Réception : " + incomingFile.name,
        0,
        incomingFile.size
    );

    roomDisplay.textContent =
        "📥 Réception : " + incomingFile.name;
}

function handleFileChunk(message) {

    if (!incomingFile) {
        throw new Error("Chunk reçu sans fichier en cours.");
    }

    if (typeof message.content !== "string") {
        throw new Error("Chunk invalide.");
    }

    const bytes = base64ToBytes(message.content);

    if (
        incomingFile.received + bytes.length >
        incomingFile.size
    ) {
        throw new Error("Taille reçue supérieure à la taille annoncée.");
    }

    incomingFile.chunks.push(bytes);

    incomingFile.received += bytes.length;

    updateProgress(
        "📥 Réception : " + incomingFile.name,
        incomingFile.received,
        incomingFile.size
    );
}

function handleFileEnd() {

    if (!incomingFile) {
        throw new Error("Fin de fichier inattendue.");
    }

    if (incomingFile.received !== incomingFile.size) {
        throw new Error("Le fichier reçu est incomplet.");
    }

    const blob = new Blob(incomingFile.chunks);

    const url = URL.createObjectURL(blob);

    const link = document.createElement("a");

    link.href = url;

    link.download = incomingFile.name;

    document.body.appendChild(link);

    link.click();

    link.remove();

    setTimeout(() => URL.revokeObjectURL(url), 10000);

    updateProgress(
        "✅ Réception terminée !",
        incomingFile.size,
        incomingFile.size
    );

    roomDisplay.textContent =
        "✅ Fichier reçu : " + incomingFile.name;

    incomingFile = null;
}

async function handleSecurePayload(message) {

    const payload = await decryptSecureMessage(message);

    switch (payload.type) {

        case "file-start":
            handleFileStart(payload);
            break;

        case "file-chunk":
            handleFileChunk(payload);
            break;

        case "file-end":
            handleFileEnd();
            break;

        default:
            console.warn("Message sécurisé inconnu :", payload.type);
    }
}

// ======================================================
// CONFIGURATION DU PEER
// ======================================================

function setupPeer(currentPeer) {

    currentPeer.on("signal", signal => {

        if (currentPeer !== peer || !currentRoom) return;

        socket.emit("signal", {
            room: currentRoom,
            signal
        });
    });

    currentPeer.on("connect", async () => {

        if (currentPeer !== peer) return;

        roomDisplay.textContent =
            "✅ Connexion WebRTC établie. Vérification des identités...";

        try {

            const identity = await loadLocalIdentity();

            if (
                currentPeer !== peer ||
                !currentPeer.connected
            ) {
                return;
            }

            sendPlainMessage({

                type: "identity-hello",

                identity: {

                    ed25519PublicKey: identity.ed25519PublicKey,

                    x25519PublicKey: identity.x25519PublicKey,

                    fingerprint: identity.fingerprint
                }

            }, currentPeer);

            console.log("IDENTITE PUBLIQUE ENVOYEE.");

        } catch (error) {

            console.error("ERREUR ENVOI IDENTITE :", error);

            roomDisplay.textContent = "Erreur d'identité.";
        }
    });

    currentPeer.on("data", async data => {

        if (currentPeer !== peer) return;

        try {

            const text = typeof data === "string"
                ? data
                : new TextDecoder().decode(data);

            const message = JSON.parse(text);

            // Les messages de transfert doivent toujours être chiffrés.
            if (message.type === "secure") {

                await handleSecurePayload(message);

                return;
            }

            switch (message.type) {

                case "identity-hello": {

                    validateRemoteIdentity(message.identity);

                    if (remoteIdentity) {

                        if (
                            remoteIdentity.fingerprint !==
                            message.identity.fingerprint
                        ) {
                            throw new Error(
                                "L'identité distante a changé."
                            );
                        }
                    }

                    remoteIdentity = message.identity;

                    console.log(
                        "IDENTITE DISTANTE :",
                        remoteIdentity.fingerprint
                    );

                    if (localRole === "A") {
                        await startCryptoHandshake(currentPeer);
                    }

                    roomDisplay.textContent =
                        "Identité distante reçue. Vérification cryptographique...";

                    break;
                }

                case "crypto-handshake-init":

                    await handleHandshakeInit(message, currentPeer);

                    break;

                case "crypto-handshake-response":

                    await handleHandshakeResponse(message);

                    break;

                case "crypto-approval":

                    await handleCryptoApproval(message);

                    break;

                case "crypto-rejection":

                    handleCryptoRejection(message);

                    break;

                default:

                    console.warn(
                        "Message non reconnu ou non chiffré ignoré :",
                        message.type
                    );
            }

        } catch (error) {

            console.error("ERREUR RECEPTION :", error);

            roomDisplay.textContent =
                "❌ Erreur de communication : " + error.message;
        }
    });

    currentPeer.on("error", error => {

        console.error("PEER ERROR :", error);

        roomDisplay.textContent =
            "❌ Erreur de connexion WebRTC.";
    });

    currentPeer.on("close", () => {

        if (currentPeer !== peer) return;

        peer = null;

        remoteIdentity = null;

        resetIncomingFile();

        resetHandshake();

        roomDisplay.textContent = "⚠️ Connexion fermée.";
    });
}

// ======================================================
// CREATION ET REJOINTURE DE SESSION
// ======================================================

sendBtn.addEventListener("click", () => {

    if (!serverOnline) {

        roomDisplay.textContent = "❌ Serveur hors ligne.";

        return;
    }

    if (peer) {

        peer.destroy();

        peer = null;
    }

    resetHandshake();

    resetIncomingFile();

    currentRoom = crypto.randomBytes(6)
        .toString("hex")
        .toUpperCase();

    remoteIdentity = null;

    roomDisplay.textContent =
        "✅ Session créée. Code : " + currentRoom;

    socket.emit("join-room", currentRoom);
});

function joinSession() {

    if (!serverOnline) {

        roomDisplay.textContent = "❌ Serveur hors ligne.";

        return;
    }

    const code = roomCode.value.trim().toUpperCase();

    if (!/^[A-F0-9]{12}$/.test(code)) {

        alert("Entre un code de session valide de 12 caractères.");

        return;
    }

    if (peer) {

        peer.destroy();

        peer = null;
    }

    resetHandshake();

    resetIncomingFile();

    currentRoom = code;

    remoteIdentity = null;

    roomDisplay.textContent =
        "⏳ Connexion à la session : " + currentRoom;

    socket.emit("join-room", currentRoom);

    createPeer(false);
}

joinBtn.addEventListener("click", joinSession);

roomCode.addEventListener("keydown", event => {

    if (event.key === "Enter") {
        joinSession();
    }
});

socket.on("peer-joined", () => {

    console.log("PEER JOINED");

    if (peer) return;

    createPeer(true);
});

socket.on("signal", signal => {

    if (!peer) return;

    try {

        peer.signal(signal);

    } catch (error) {

        console.error("ERREUR SIGNAL :", error);
    }
});

// ======================================================
// GESTION DU BUFFER WEBRTC
// ======================================================

async function waitForBuffer(currentPeer) {

    while (
        currentPeer === peer &&
        currentPeer.connected &&
        currentPeer._channel &&
        currentPeer._channel.bufferedAmount > MAX_BUFFER_SIZE
    ) {

        await new Promise(resolve => setTimeout(resolve, 50));
    }

    if (
        currentPeer !== peer ||
        !currentPeer.connected
    ) {
        throw new Error("Connexion interrompue.");
    }
}

// ======================================================
// ENVOI D'UN FICHIER
// ======================================================

async function sendOneFile(file, currentPeer) {

    if (!handshakeState.confirmed) {

        throw new Error(
            "Les deux appareils doivent confirmer le code de sécurité."
        );
    }

    if (!file || typeof file.slice !== "function") {

        throw new Error("Fichier invalide.");
    }

    console.log("DEBUT ENVOI :", file.name);

    updateProgress("📤 Envoi : " + file.name, 0, file.size);

    await sendSecureMessage({

        type: "file-start",

        name: sanitizeFilename(file.name),

        size: file.size

    }, currentPeer);

    for (let offset = 0; offset < file.size; offset += CHUNK_SIZE) {

        const chunk = file.slice(offset, offset + CHUNK_SIZE);

        const buffer = await chunk.arrayBuffer();

        const bytes = new Uint8Array(buffer);

        await sendSecureMessage({

            type: "file-chunk",

            content: bytesToBase64(bytes)

        }, currentPeer);

        updateProgress(
            "📤 Envoi : " + file.name,
            Math.min(offset + bytes.length, file.size),
            file.size
        );
    }

    await sendSecureMessage({

        type: "file-end"

    }, currentPeer);

    console.log("FICHIER ENVOYE :", file.name);
}

// ======================================================
// COMPRESSION D'UN DOSSIER
// ======================================================

async function createFolderZip(files) {

    if (!files.length) {
        throw new Error("Le dossier est vide.");
    }

    const zip = new JSZip();

    const firstPath =
        files[0].crossdropRelativePath ||
        files[0].webkitRelativePath ||
        "";

    const folderName =
        firstPath.split("/")[0] || "Dossier_CrossDrop";

    for (const file of files) {

        let relativePath =
            file.crossdropRelativePath ||
            file.webkitRelativePath ||
            file.name;

        if (relativePath.startsWith(folderName + "/")) {

            relativePath = relativePath.substring(
                folderName.length + 1
            );
        }

        relativePath = relativePath
            .split("/")
            .filter(part => part && part !== "." && part !== "..")
            .join("/");

        if (!relativePath) {
            relativePath = sanitizeFilename(file.name);
        }

        zip.file(relativePath, file);
    }

    const zipBlob = await zip.generateAsync(
        {
            type: "blob",
            compression: "DEFLATE",
            compressionOptions: { level: 3 }
        },
        metadata => {

            updateProgress(
                "📦 Compression du dossier...",
                Math.floor(metadata.percent),
                100
            );
        }
    );

    return new File(
        [zipBlob],
        sanitizeFilename(folderName) + ".zip",
        { type: "application/zip" }
    );
}

// ======================================================
// ENVOI DE LA SELECTION
// ======================================================

sendFileBtn.addEventListener("click", async () => {

    if (transferInProgress) return;

    if (!peer || !peer.connected) {

        alert("Connexion WebRTC non établie.");

        return;
    }

    if (!handshakeState.confirmed) {

        alert(
            "Les deux appareils doivent d'abord confirmer le code de sécurité."
        );

        return;
    }

    if (selectedFiles.length === 0) {

        alert("Sélectionne des fichiers ou un dossier.");

        return;
    }

    const currentPeer = peer;

    transferInProgress = true;

    sendFileBtn.disabled = true;

    sendFileBtn.textContent = "Envoi en cours...";

    try {

        let filesToSend;

        if (selectedFolder) {

            const zipFile = await createFolderZip(selectedFiles);

            filesToSend = [zipFile];

        } else {

            filesToSend = [...selectedFiles];
        }

        for (const file of filesToSend) {

            await sendOneFile(file, currentPeer);
        }

        const totalSize = filesToSend.reduce(
            (total, file) => total + file.size,
            0
        );

        updateProgress("✅ Envoi terminé !", totalSize, totalSize);

        roomDisplay.textContent =
            "✅ Envoi terminé : " + filesToSend.length + " fichier(s).";

        alert("✅ Envoi terminé !");

        selectedFiles = [];

        selectedFolder = false;

        fileInput.value = "";

        folderInput.value = "";

        fileInfo.textContent = "Aucun fichier sélectionné";

    } catch (error) {

        console.error("ERREUR ENVOI :", error);

        alert(
            "❌ Erreur pendant l'envoi : " +
            (error.message || "Erreur inconnue")
        );

    } finally {

        transferInProgress = false;

        sendFileBtn.disabled = false;

        sendFileBtn.textContent = "Envoyer le fichier";
    }
});

// ======================================================
// DEMARRAGE
// ======================================================

(async function initializeCrossDrop() {

    try {

        await loadLocalIdentity();

        console.log("IDENTITE LOCALE CHARGEE.");

        await testPrivateKeys();

    } catch (error) {

        console.error("INITIALISATION CROSSDROP :", error);

        roomDisplay.textContent =
            "⚠️ Impossible de charger l'identité cryptographique.";
    }

})();