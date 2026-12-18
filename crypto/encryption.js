const crypto = require("crypto");

// Création d'un secret partagé X25519
function deriveSharedSecret(privateKeyPem, publicKeyPem) {

    const privateKey = crypto.createPrivateKey(privateKeyPem);
    const publicKey = crypto.createPublicKey(publicKeyPem);

    return crypto.diffieHellman({
        privateKey,
        publicKey
    });
}

// Dérivation d'une clé AES-256 avec HKDF-SHA-256
function deriveEncryptionKey(sharedSecret, salt) {

    return Buffer.from(
        crypto.hkdfSync(
            "sha256",
            sharedSecret,
            salt,
            Buffer.from("CrossDrop-E2EE-v1"),
            32
        )
    );
}

// Chiffrement AES-256-GCM
function encryptData(data, encryptionKey) {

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

    const authTag = cipher.getAuthTag();

    return {
        iv: iv.toString("base64"),
        encrypted: encrypted.toString("base64"),
        authTag: authTag.toString("base64")
    };
}

// Déchiffrement AES-256-GCM
function decryptData(encryptedData, encryptionKey) {

    const decipher = crypto.createDecipheriv(
        "aes-256-gcm",
        encryptionKey,
        Buffer.from(encryptedData.iv, "base64")
    );

    decipher.setAuthTag(
        Buffer.from(encryptedData.authTag, "base64")
    );

    return Buffer.concat([
        decipher.update(
            Buffer.from(encryptedData.encrypted, "base64")
        ),
        decipher.final()
    ]);
}

module.exports = {
    deriveSharedSecret,
    deriveEncryptionKey,
    encryptData,
    decryptData
};
