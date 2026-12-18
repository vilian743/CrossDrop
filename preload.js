const { contextBridge, ipcRenderer } = require("electron");

const allowedChannels = new Set([
    "get-device-public-identity",
    "get-device-identity",
    "test-private-keys",
    "sign-session-transcript",
    "verify-session-transcript",
    "generate-verification-code",
    "approve-encryption-session",
    "init-encryption-session",
    "encrypt-session-data",
    "decrypt-session-data",
    "get-server-url"
]);

contextBridge.exposeInMainWorld("crossDrop", {
    invoke(channel, ...args) {
        if (!allowedChannels.has(channel)) {
            return Promise.reject(
                new Error("Appel IPC non autorisé.")
            );
        }

        return ipcRenderer.invoke(channel, ...args);
    }
});